import type { InboxMessage } from "@hacooke/pi-co-agent";
import { describe, expect, it } from "vitest";
import {
  createCoAgentClient,
  resetCoAgentClient,
  type CoAgentClient,
} from "../src/workflows/co-agent/client.js";
import { coAgentOrchestratorKey } from "../src/workflows/co-agent/naming.js";
import {
  CoAgentInboxError,
  CoAgentOrchestrator,
  coAgentChildBinding,
  type CoAgentChildBinding,
  type CoAgentProgressUpdate,
  type CoAgentTerminalCommitRequest,
} from "../src/workflows/co-agent/orchestrator.js";
import { ClaimLostError } from "../src/workflows/errors.js";
import type { CoAgentReportRecord, CoAgentReportResult } from "../src/workflows/store.js";
import { CO_AGENT_REPORT_SCHEMA } from "../src/workflows/types.js";
import {
  createFakeBackend,
  createTestInboxStore,
  resultErr,
  resultOk,
} from "./co-agent-helpers.js";

const RUN_ID = "run-1";
const RUN_KEY = coAgentOrchestratorKey(RUN_ID);

function progressBody(state: string, message?: string): string {
  return JSON.stringify({
    schema: CO_AGENT_REPORT_SCHEMA,
    state,
    ...(message === undefined ? {} : { message }),
  });
}

function terminalBody(state: string, message: string, data?: unknown): string {
  return JSON.stringify({
    schema: CO_AGENT_REPORT_SCHEMA,
    state,
    message,
    ...(data === undefined ? {} : { data }),
  });
}

function inboxMessage(fields: Partial<InboxMessage> & { id: string; body: string }): InboxMessage {
  return {
    seq: 1,
    from: "co-agent-child-a",
    to: RUN_KEY,
    at: "2026-12-07T19:00:00.000Z",
    type: "steer",
    ...fields,
  };
}

function reportRecord(attemptId: string, message: string): CoAgentReportRecord {
  return { attemptId, reportId: "report-1", state: "completed", message, recordedAt: 0 };
}

/** Client stub with per-call recording; every unused method throws. */
function stubClient(overrides: Partial<CoAgentClient>): CoAgentClient {
  const unexpected = async (): Promise<never> => {
    throw new Error("unexpected client call");
  };
  return {
    spawn: unexpected,
    message: unexpected,
    wait: unexpected,
    close: unexpected,
    interrupt: unexpected,
    getTerminal: unexpected,
    list: unexpected,
    listChildren: unexpected,
    ensureInbox: unexpected,
    receive: unexpected,
    ack: unexpected,
    send: unexpected,
    messageParent: unexpected,
    resolveStateRoot: unexpected,
    ...overrides,
  };
}

type Recorder = {
  progress: CoAgentProgressUpdate[];
  terminals: CoAgentTerminalCommitRequest[];
  acked: string[][];
};

/** Binding whose commits record into `recorder`; the first terminal wins. */
function recordingChild(
  key: string,
  recorder: Recorder,
  options: {
    commitProgress?: (update: CoAgentProgressUpdate) => void | Promise<void>;
    commitTerminal?: (request: CoAgentTerminalCommitRequest) => CoAgentReportResult;
  } = {},
): CoAgentChildBinding {
  return {
    key,
    attemptId: `attempt-${key}`,
    commitProgress:
      options.commitProgress ??
      ((update) => {
        recorder.progress.push(update);
      }),
    commitTerminal:
      options.commitTerminal ??
      ((request) => {
        recorder.terminals.push(request);
        if (recorder.terminals.length > 1) {
          return {
            accepted: false,
            reason: "duplicate",
            report: reportRecord(request.attemptId, "first"),
          };
        }
        return { accepted: true, report: reportRecord(request.attemptId, request.message) };
      }),
  };
}

function newRecorder(): Recorder {
  return { progress: [], terminals: [], acked: [] };
}

describe("CoAgentOrchestrator", () => {
  it("owns the per-run key and ensures that inbox", async () => {
    const ensured: string[] = [];
    const client = stubClient({
      ensureInbox: async (key) => {
        ensured.push(key);
        return resultOk({ key });
      },
    });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    expect(orchestrator.key).toBe(RUN_KEY);
    await expect(orchestrator.ensureInbox()).resolves.toBe(RUN_KEY);
    expect(ensured).toEqual([RUN_KEY]);
  });

  it("surfaces an inbox creation failure with the key", async () => {
    const client = stubClient({ ensureInbox: async () => resultErr("disk full") });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    await expect(orchestrator.ensureInbox()).rejects.toThrow(CoAgentInboxError);
    await expect(orchestrator.ensureInbox()).rejects.toThrow(/ensure inbox failed: disk full/);
  });

  it("surfaces a receive failure with the key", async () => {
    const client = stubClient({ receive: async () => resultErr("store unavailable") });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    await expect(orchestrator.drain()).rejects.toThrow(/receive failed: store unavailable/);
  });

  it("routes by task id first and by sender key second", async () => {
    const recorder = newRecorder();
    const client = stubClient({
      receive: async () =>
        resultOk([
          inboxMessage({
            id: "m-1",
            body: progressBody("working"),
            fromKey: "co-agent-child-b",
            taskId: "co-agent-child-a",
          }),
          inboxMessage({
            id: "m-2",
            body: progressBody("paused"),
            fromKey: "co-agent-child-b",
          }),
        ]),
      ack: async (key, ids) => {
        recorder.acked.push(ids);
        return resultOk(undefined);
      },
    });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    orchestrator.registerChild(recordingChild("co-agent-child-a", recorder));
    orchestrator.registerChild(recordingChild("co-agent-child-b", recorder));

    const result = await orchestrator.drain();
    expect(result.progress).toEqual(["m-1", "m-2"]);
    expect(result.stale).toEqual([]);
    expect(recorder.progress.map((update) => update.childKey)).toEqual([
      "co-agent-child-a",
      "co-agent-child-b",
    ]);
    expect(recorder.progress.map((update) => update.status)).toEqual(["running", "waiting"]);
    expect(result.acked).toEqual(["m-1", "m-2"]);
  });

  it("acks stale messages after recording them", async () => {
    const recorder = newRecorder();
    const client = stubClient({
      receive: async () =>
        resultOk([
          inboxMessage({
            id: "m-old",
            body: progressBody("working"),
            taskId: "co-agent-child-gone",
          }),
        ]),
      ack: async (_key, ids) => {
        recorder.acked.push(ids);
        return resultOk(undefined);
      },
    });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    orchestrator.registerChild(recordingChild("co-agent-child-a", recorder));
    const result = await orchestrator.drain();
    expect(result.stale).toEqual(["m-old"]);
    expect(result.progress).toEqual([]);
    expect(result.acked).toEqual(["m-old"]);
    expect(recorder.progress).toEqual([]);
  });

  it("treats a released child's mail as stale", async () => {
    const recorder = newRecorder();
    const client = stubClient({
      receive: async () =>
        resultOk([
          inboxMessage({ id: "m-1", body: progressBody("working"), taskId: "co-agent-a" }),
        ]),
      ack: async () => resultOk(undefined),
    });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    orchestrator.registerChild(recordingChild("co-agent-a", recorder));
    expect(orchestrator.ownsChild("co-agent-a")).toBe(true);
    expect(orchestrator.childKeys()).toEqual(["co-agent-a"]);
    expect(orchestrator.releaseChild("co-agent-a")).toBe(true);
    expect(orchestrator.releaseChild("co-agent-a")).toBe(false);
    const result = await orchestrator.drain();
    expect(result.stale).toEqual(["m-1"]);
  });

  it("acks control receipts silently and never commits them", async () => {
    const recorder = newRecorder();
    const client = stubClient({
      receive: async () =>
        resultOk([
          inboxMessage({ id: "receipt-1", type: "control", body: "acked", taskId: "co-agent-a" }),
        ]),
      ack: async (_key, ids) => {
        recorder.acked.push(ids);
        return resultOk(undefined);
      },
    });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    orchestrator.registerChild(recordingChild("co-agent-a", recorder));
    const result = await orchestrator.drain();
    expect(result.acked).toEqual(["receipt-1"]);
    expect(result.progress).toEqual([]);
    expect(result.malformed).toEqual([]);
    expect(recorder.progress).toEqual([]);
  });

  it("rejects malformed report bodies but acks them", async () => {
    const recorder = newRecorder();
    const client = stubClient({
      receive: async () =>
        resultOk([
          inboxMessage({ id: "m-1", body: "not json", taskId: "co-agent-a" }),
          inboxMessage({ id: "m-2", body: progressBody("done"), taskId: "co-agent-a" }),
        ]),
      ack: async () => resultOk(undefined),
    });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    orchestrator.registerChild(recordingChild("co-agent-a", recorder));
    const result = await orchestrator.drain();
    expect(result.malformed).toEqual([
      { messageId: "m-1", reason: "malformed-json" },
      { messageId: "m-2", reason: "unknown-state" },
    ]);
    expect(result.acked).toEqual(["m-1", "m-2"]);
  });

  it("drains, then commits, then acks", async () => {
    const events: string[] = [];
    const client = stubClient({
      receive: async () => {
        events.push("receive");
        return resultOk([
          inboxMessage({ id: "m-1", body: progressBody("working"), taskId: "co-agent-a" }),
        ]);
      },
      ack: async (_key, ids) => {
        events.push(`ack:${ids.join(",")}`);
        return resultOk(undefined);
      },
    });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    orchestrator.registerChild(
      recordingChild("co-agent-a", newRecorder(), {
        commitProgress: () => {
          events.push("commit");
        },
      }),
    );
    await orchestrator.drain();
    expect(events).toEqual(["receive", "commit", "ack:m-1"]);
  });

  it("does not ack when the commit fails with a lost claim", async () => {
    const acked: string[][] = [];
    const client = stubClient({
      receive: async () =>
        resultOk([
          inboxMessage({ id: "m-1", body: progressBody("working"), taskId: "co-agent-a" }),
        ]),
      ack: async (_key, ids) => {
        acked.push(ids);
        return resultOk(undefined);
      },
    });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    orchestrator.registerChild(
      recordingChild("co-agent-a", newRecorder(), {
        commitProgress: () => {
          throw new ClaimLostError(RUN_ID, "ownerChanged");
        },
      }),
    );
    await expect(orchestrator.drain()).rejects.toBeInstanceOf(ClaimLostError);
    expect(acked).toEqual([]);
  });

  it("commits the first terminal report and acks later duplicates", async () => {
    const recorder = newRecorder();
    const client = stubClient({
      receive: async () =>
        resultOk([
          inboxMessage({
            id: "report-1",
            type: "report",
            body: terminalBody("completed", "done", { files: 2 }),
            taskId: "co-agent-a",
          }),
          inboxMessage({
            id: "report-2",
            type: "report",
            body: terminalBody("failed", "second"),
            taskId: "co-agent-a",
          }),
        ]),
      ack: async (_key, ids) => {
        recorder.acked.push(ids);
        return resultOk(undefined);
      },
    });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    orchestrator.registerChild(recordingChild("co-agent-a", recorder));

    const result = await orchestrator.drain();
    expect(result.terminals).toHaveLength(1);
    expect(result.terminals[0]).toMatchObject({
      messageId: "report-1",
      childKey: "co-agent-a",
      report: { state: "completed", message: "done", data: { files: 2 } },
    });
    expect(result.duplicates).toEqual(["report-2"]);
    expect(result.acked).toEqual(["report-1", "report-2"]);
    expect(recorder.terminals.map((request) => request.reportId)).toEqual(["report-1", "report-2"]);
    expect(recorder.terminals[0]).toMatchObject({
      attemptId: "attempt-co-agent-a",
      state: "completed",
      message: "done",
      data: { files: 2 },
    });
  });

  it("commits a redelivered progress message only once per runner", async () => {
    const recorder = newRecorder();
    const message = inboxMessage({
      id: "m-1",
      body: progressBody("working"),
      taskId: "co-agent-a",
    });
    const client = stubClient({
      // Every drain sees the same id: the lease expired before the ack landed.
      receive: async () => resultOk([message]),
      ack: async () => resultOk(undefined),
    });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    orchestrator.registerChild(recordingChild("co-agent-a", recorder));

    const first = await orchestrator.drain();
    const second = await orchestrator.drain();
    expect(first.progress).toEqual(["m-1"]);
    expect(second.progress).toEqual(["m-1"]);
    expect(second.acked).toEqual(["m-1"]);
    expect(recorder.progress).toHaveLength(1);
    expect(recorder.progress[0]?.idempotencyKey).toBe("m-1");
  });

  it("reports an ack failure without losing the committed progress", async () => {
    const recorder = newRecorder();
    const client = stubClient({
      receive: async () =>
        resultOk([
          inboxMessage({ id: "m-1", body: progressBody("working"), taskId: "co-agent-a" }),
        ]),
      ack: async () => resultErr("ack store unavailable"),
    });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    orchestrator.registerChild(recordingChild("co-agent-a", recorder));
    const result = await orchestrator.drain();
    expect(result.ackError).toBe("ack store unavailable");
    expect(result.acked).toEqual([]);
    expect(recorder.progress.map((update) => update.idempotencyKey)).toEqual(["m-1"]);
  });

  it("reports an ack failure without throwing away the commit", async () => {
    const recorder = newRecorder();
    const client = stubClient({
      receive: async () =>
        resultOk([
          inboxMessage({ id: "m-1", body: progressBody("blocked"), taskId: "co-agent-a" }),
        ]),
      ack: async () => resultErr("ack failed"),
    });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    orchestrator.registerChild(recordingChild("co-agent-a", recorder));
    const result = await orchestrator.drain();
    expect(result.ackError).toBe("ack failed");
    expect(result.acked).toEqual([]);
    expect(recorder.progress.map((update) => update.status)).toEqual(["blocked"]);
  });

  it("builds a child binding over the store's report write", () => {
    const requests: CoAgentTerminalCommitRequest[] = [];
    const binding = coAgentChildBinding({
      key: "co-agent-a",
      attemptId: "attempt-a",
      store: {
        recordCoAgentReport: (request) => {
          requests.push(request);
          return { accepted: true, report: reportRecord(request.attemptId, request.message) };
        },
      },
      commitProgress: () => undefined,
    });
    const commit = binding.commitTerminal({
      attemptId: "attempt-a",
      reportId: "report-1",
      state: "failed",
      message: "broken",
    });
    expect(commit.accepted).toBe(true);
    expect(requests).toEqual([
      { attemptId: "attempt-a", reportId: "report-1", state: "failed", message: "broken" },
    ]);
  });

  it("isolates concurrent runs through their own orchestrator keys", async () => {
    const store = await createTestInboxStore("co-agent-concurrent-runs");
    const backend = createFakeBackend();
    const client = createCoAgentClient({
      api: { backend, inboxStore: store },
      config: { backend: "herdr", stateDir: store.rootDir },
    });
    resetCoAgentClient();

    const runA = new CoAgentOrchestrator({ client, runId: "run-a" });
    const runB = new CoAgentOrchestrator({ client, runId: "run-b" });
    await Promise.all([runA.ensureInbox(), runB.ensureInbox()]);

    const recorderA = newRecorder();
    const recorderB = newRecorder();
    runA.registerChild(recordingChild("co-agent-child-a", recorderA));
    runB.registerChild(recordingChild("co-agent-child-b", recorderB));

    await client.send({
      toKey: runA.key,
      from: "co-agent-child-a",
      fromKey: "co-agent-child-a",
      type: "steer",
      body: progressBody("working", "a is working"),
      taskId: "co-agent-child-a",
    });
    await client.send({
      toKey: runB.key,
      from: "co-agent-child-b",
      fromKey: "co-agent-child-b",
      type: "report",
      body: terminalBody("completed", "b is done"),
      taskId: "co-agent-child-b",
    });

    const [drainedA, drainedB] = await Promise.all([runA.drain(), runB.drain()]);
    expect(drainedA.received).toBe(1);
    expect(drainedA.progress).toHaveLength(1);
    expect(drainedA.terminals).toEqual([]);
    expect(drainedB.received).toBe(1);
    expect(drainedB.progress).toEqual([]);
    expect(drainedB.terminals).toHaveLength(1);
    expect(recorderA.progress.map((update) => update.childKey)).toEqual(["co-agent-child-a"]);
    expect(recorderB.terminals[0]?.reportId).toBe(drainedB.terminals[0]?.messageId);

    await expect(store.pendingCount(runA.key)).resolves.toBe(0);
    await expect(store.pendingCount(runB.key)).resolves.toBe(0);
    await expect(client.receive(runA.key)).resolves.toEqual({ ok: true, value: [] });
  });
});
