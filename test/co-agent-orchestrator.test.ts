import os from "node:os";
import path from "node:path";
import type { InboxMessage } from "@hacooke/pi-co-agent";
import { describe, expect, it } from "vitest";
import type { JsonValue } from "../src/state/json.js";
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
  type CoAgentSettledReason,
  type CoAgentTerminalCommitRequest,
} from "../src/workflows/co-agent/orchestrator.js";
import {
  coAgentSessionIdentity,
  coAgentSessionIdentityBody,
  type CoAgentSessionIdentityReport,
} from "../src/workflows/co-agent/session.js";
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

/** Identity this run's worker would report, with the exact file it writes. */
function sessionIdentity(): CoAgentSessionIdentityReport {
  const identity = coAgentSessionIdentity({
    runId: RUN_ID,
    nodeId: "review",
    attemptId: "attempt-1",
    root: path.join(os.tmpdir(), "piw-orchestrator-sessions"),
  });
  return { ...identity, sessionFile: path.join(identity.sessionDir, "child.jsonl") };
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
    purgeInbox: unexpected,
    resolveStateRoot: unexpected,
    resolveBackend: () => "herdr",
    ...overrides,
  };
}

type Recorder = {
  progress: CoAgentProgressUpdate[];
  terminals: CoAgentTerminalCommitRequest[];
  identities: CoAgentSessionIdentityReport[];
  acked: string[][];
};

/** Binding whose commits record into `recorder`; the first terminal wins. */
function recordingChild(
  key: string,
  recorder: Recorder,
  options: {
    commitProgress?: (update: CoAgentProgressUpdate) => void | Promise<void>;
    commitTerminal?: (request: CoAgentTerminalCommitRequest) => CoAgentReportResult;
    prepareTerminal?: (data: JsonValue | undefined) => unknown | Promise<unknown>;
    commitIdentity?: (identity: CoAgentSessionIdentityReport) => void | Promise<void>;
    settledReason?: () =>
      | CoAgentSettledReason
      | undefined
      | Promise<CoAgentSettledReason | undefined>;
  } = {},
): CoAgentChildBinding {
  return {
    key,
    attemptId: `attempt-${key}`,
    ...(options.prepareTerminal === undefined ? {} : { prepareTerminal: options.prepareTerminal }),
    settledReason: options.settledReason ?? (() => undefined),
    commitIdentity:
      options.commitIdentity ??
      ((identity) => {
        recorder.identities.push(identity);
      }),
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
  return { progress: [], terminals: [], identities: [], acked: [] };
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
    expect(result.stale).toEqual([
      { messageId: "m-old", taskId: "co-agent-child-gone", reason: "unknown-child" },
    ]);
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
    expect(result.stale).toEqual([{ messageId: "m-1", taskId: "co-agent-a", reason: "released" }]);
  });

  it("reopens a released child when it is registered again", async () => {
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
    orchestrator.releaseChild("co-agent-a");

    // A retried attempt re-registers the same key: its mail is writable again.
    orchestrator.registerChild(recordingChild("co-agent-a", recorder));
    const result = await orchestrator.drain();
    expect(result.stale).toEqual([]);
    expect(result.progress).toEqual(["m-1"]);
    expect(recorder.progress.map((update) => update.childKey)).toEqual(["co-agent-a"]);
  });

  it("reopens a settled child when it is registered again", async () => {
    const recorder = newRecorder();
    const report = inboxMessage({
      id: "report-1",
      type: "report",
      body: terminalBody("completed", "first"),
      taskId: "co-agent-a",
    });
    const progress = inboxMessage({
      id: "m-2",
      body: progressBody("working"),
      taskId: "co-agent-a",
    });
    let batch = [report, progress];
    const client = stubClient({
      receive: async () => resultOk(batch),
      ack: async () => resultOk(undefined),
    });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    orchestrator.registerChild(recordingChild("co-agent-a", recorder));
    const first = await orchestrator.drain();
    expect(first.terminals).toHaveLength(1);
    expect(first.stale).toEqual([
      {
        messageId: "m-2",
        childKey: "co-agent-a",
        taskId: "co-agent-a",
        reason: "already-reported",
      },
    ]);

    // Registration is what declares a child writable: the cached settled state
    // belongs to the previous binding and must not suppress the new attempt.
    orchestrator.registerChild(recordingChild("co-agent-a", recorder));
    batch = [progress];
    const second = await orchestrator.drain();
    expect(second.stale).toEqual([]);
    expect(second.progress).toEqual(["m-2"]);
    expect(recorder.progress.map((update) => update.idempotencyKey)).toEqual(["m-2"]);
  });

  it("commits a session identity a registered worker reports once", async () => {
    const recorder = newRecorder();
    const identity = sessionIdentity();
    const batch = [
      inboxMessage({
        id: "identity-1",
        type: "control",
        body: coAgentSessionIdentityBody(identity),
        taskId: "co-agent-a",
      }),
      // A redelivery of the same report is a second message id; the store is
      // idempotent, and both are acknowledged.
      inboxMessage({
        id: "identity-2",
        type: "control",
        body: coAgentSessionIdentityBody(identity),
        taskId: "co-agent-a",
      }),
    ];
    const orchestrator = new CoAgentOrchestrator({
      client: stubClient({
        receive: async () => resultOk(batch),
        ack: async () => resultOk(undefined),
      }),
      runId: RUN_ID,
    });
    orchestrator.setSessionDir(identity.sessionDir);
    orchestrator.registerChild(recordingChild("co-agent-a", recorder));

    const result = await orchestrator.drain();

    expect(result.identities).toEqual(["identity-1", "identity-2"]);
    expect(result.stale).toEqual([]);
    expect(recorder.identities).toEqual([identity, identity]);
  });

  it("holds an identity that arrives before its worker is registered", async () => {
    const recorder = newRecorder();
    const identity = sessionIdentity();
    const orchestrator = new CoAgentOrchestrator({
      client: stubClient({
        receive: async () =>
          resultOk([
            inboxMessage({
              id: "identity-1",
              type: "control",
              body: coAgentSessionIdentityBody(identity),
              taskId: "co-agent-late",
            }),
          ]),
        ack: async () => resultOk(undefined),
      }),
      runId: RUN_ID,
    });
    orchestrator.setSessionDir(identity.sessionDir);

    const first = await orchestrator.drain();

    // Acknowledged so the inbox cannot grow, held so registration can still
    // record it, and never recorded as a lost message.
    expect(first.acked).toEqual(["identity-1"]);
    expect(first.stale).toEqual([]);
    expect(first.identities).toEqual([]);
    // Nothing to settle while the child is unregistered: the entry is kept.
    await orchestrator.settlePendingIdentities();
    expect(recorder.identities).toEqual([]);

    orchestrator.registerChild(recordingChild("co-agent-late", recorder));
    await orchestrator.settlePendingIdentities();
    expect(recorder.identities).toEqual([identity]);
    // Settling twice writes nothing.
    await orchestrator.settlePendingIdentities();
    expect(recorder.identities).toEqual([identity]);
  });

  it("does not hold an identity for another directory and reports it stale", async () => {
    const identity = sessionIdentity();
    const orchestrator = new CoAgentOrchestrator({
      client: stubClient({
        receive: async () =>
          resultOk([
            inboxMessage({
              id: "identity-1",
              type: "control",
              body: coAgentSessionIdentityBody(identity),
              taskId: "co-agent-stranger",
            }),
          ]),
        ack: async () => resultOk(undefined),
      }),
      runId: RUN_ID,
    });
    // The run records session identities under a different directory.
    orchestrator.setSessionDir(path.join(identity.sessionDir, "elsewhere"));

    const result = await orchestrator.drain();

    expect(result.stale).toEqual([
      expect.objectContaining({ messageId: "identity-1", reason: "unknown-child" }),
    ]);
    expect(result.identities).toEqual([]);
    const recorder = newRecorder();
    orchestrator.registerChild(recordingChild("co-agent-stranger", recorder));
    await orchestrator.settlePendingIdentities();
    expect(recorder.identities).toEqual([]);
  });

  it("rejects a malformed identity body without committing it", async () => {
    const recorder = newRecorder();
    const identity = sessionIdentity();
    const orchestrator = new CoAgentOrchestrator({
      client: stubClient({
        receive: async () =>
          resultOk([
            inboxMessage({
              id: "identity-1",
              type: "control",
              body: JSON.stringify({
                schema: "pi-workflows.co-agent-session-identity.v1",
                sessionId: "bad id",
                sessionDir: identity.sessionDir,
              }),
              taskId: "co-agent-a",
            }),
          ]),
        ack: async () => resultOk(undefined),
      }),
      runId: RUN_ID,
    });
    orchestrator.setSessionDir(identity.sessionDir);
    orchestrator.registerChild(recordingChild("co-agent-a", recorder));

    const result = await orchestrator.drain();

    expect(result.malformed).toEqual([
      { messageId: "identity-1", reason: "invalid-session-identity" },
    ]);
    expect(result.identities).toEqual([]);
    expect(recorder.identities).toEqual([]);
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
          // JSON-looking, so neither may fall back to the plain-text path.
          inboxMessage({ id: "m-1", body: "{not json", taskId: "co-agent-a" }),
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
    expect(result.stale).toEqual([]);
    expect(result.acked).toEqual(["report-1", "report-2"]);
    // The gate settles the child on the first accepted terminal, so the second
    // terminal is never written: the store would reject it anyway.
    expect(recorder.terminals.map((request) => request.reportId)).toEqual(["report-1"]);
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

  it("does not ack when the terminal commit fails with a lost claim", async () => {
    const acked: string[][] = [];
    const client = stubClient({
      receive: async () =>
        resultOk([
          inboxMessage({
            id: "report-1",
            type: "report",
            body: terminalBody("completed", "done"),
            taskId: "co-agent-a",
          }),
        ]),
      ack: async (_key, ids) => {
        acked.push(ids);
        return resultOk(undefined);
      },
    });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    orchestrator.registerChild(
      recordingChild("co-agent-a", newRecorder(), {
        commitTerminal: () => {
          throw new ClaimLostError(RUN_ID, "ownerChanged");
        },
      }),
    );
    await expect(orchestrator.drain()).rejects.toBeInstanceOf(ClaimLostError);
    expect(acked).toEqual([]);
  });

  it("acks progress that arrives after an accepted terminal in the same batch", async () => {
    const recorder = newRecorder();
    const client = stubClient({
      receive: async () =>
        resultOk([
          inboxMessage({
            id: "report-1",
            type: "report",
            body: terminalBody("completed", "done"),
            taskId: "co-agent-a",
          }),
          inboxMessage({ id: "m-2", body: progressBody("working"), taskId: "co-agent-a" }),
        ]),
      ack: async (_key, ids) => {
        recorder.acked.push(ids);
        return resultOk(undefined);
      },
    });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    orchestrator.registerChild(recordingChild("co-agent-a", recorder));

    const result = await orchestrator.drain();
    expect(result.terminals.map((accepted) => accepted.messageId)).toEqual(["report-1"]);
    expect(result.progress).toEqual([]);
    expect(result.stale).toEqual([
      {
        messageId: "m-2",
        childKey: "co-agent-a",
        taskId: "co-agent-a",
        reason: "already-reported",
      },
    ]);
    expect(result.acked).toEqual(["report-1", "m-2"]);
    expect(recorder.progress).toEqual([]);
  });

  it("acks progress for a child that reported before this runner started", async () => {
    // The earlier runner accepted the report and its ack failed, so the lease
    // expired. A restarted runner has no in-memory history: the durable settled
    // read is what stops the redelivered progress from being committed.
    const recorder = newRecorder();
    const client = stubClient({
      receive: async () =>
        resultOk([
          inboxMessage({ id: "m-1", body: progressBody("working"), taskId: "co-agent-a" }),
        ]),
      ack: async (_key, ids) => {
        recorder.acked.push(ids);
        return resultOk(undefined);
      },
    });
    let storeReads = 0;
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    orchestrator.registerChild(
      recordingChild("co-agent-a", recorder, {
        settledReason: () => {
          storeReads += 1;
          return "already-reported";
        },
      }),
    );

    const result = await orchestrator.drain();
    expect(result.progress).toEqual([]);
    expect(result.stale).toEqual([
      {
        messageId: "m-1",
        childKey: "co-agent-a",
        taskId: "co-agent-a",
        reason: "already-reported",
      },
    ]);
    expect(result.acked).toEqual(["m-1"]);
    expect(recorder.progress).toEqual([]);
    expect(storeReads).toBe(1);

    // The settled check is cached for the process, not re-read per message.
    await orchestrator.drain();
    expect(storeReads).toBe(1);
  });

  it("acks messages for a closed attempt as stale, never as duplicates", async () => {
    const recorder = newRecorder();
    const client = stubClient({
      receive: async () =>
        resultOk([
          inboxMessage({
            id: "report-1",
            type: "report",
            body: terminalBody("completed", "late"),
            taskId: "co-agent-a",
          }),
          inboxMessage({ id: "m-2", body: progressBody("working"), taskId: "co-agent-a" }),
          inboxMessage({
            id: "report-3",
            type: "report",
            body: terminalBody("failed", "later still"),
            taskId: "co-agent-a",
          }),
        ]),
      ack: async (_key, ids) => {
        recorder.acked.push(ids);
        return resultOk(undefined);
      },
    });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    orchestrator.registerChild(
      recordingChild("co-agent-a", recorder, {
        commitTerminal: () => ({ accepted: false, reason: "closed" }),
      }),
    );

    const result = await orchestrator.drain();
    expect(result.terminals).toEqual([]);
    expect(result.duplicates).toEqual([]);
    expect(result.progress).toEqual([]);
    expect(result.stale).toEqual([
      {
        messageId: "report-1",
        childKey: "co-agent-a",
        taskId: "co-agent-a",
        reason: "attempt-closed",
      },
      { messageId: "m-2", childKey: "co-agent-a", taskId: "co-agent-a", reason: "attempt-closed" },
      {
        messageId: "report-3",
        childKey: "co-agent-a",
        taskId: "co-agent-a",
        reason: "attempt-closed",
      },
    ]);
    expect(result.acked).toEqual(["report-1", "m-2", "report-3"]);
    expect(recorder.progress).toEqual([]);
  });

  it("keeps the strict parser for message kinds that carry no report", async () => {
    const recorder = newRecorder();
    const client = stubClient({
      receive: async () =>
        resultOk([
          inboxMessage({ id: "m-1", type: "task", body: "plain task text", taskId: "co-agent-a" }),
        ]),
      ack: async () => resultOk(undefined),
    });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    orchestrator.registerChild(recordingChild("co-agent-a", recorder));

    const result = await orchestrator.drain();
    expect(result.malformed).toEqual([{ messageId: "m-1", reason: "malformed-json" }]);
    expect(result.progress).toEqual([]);
    expect(result.terminals).toEqual([]);
  });

  it("acks a plain-text steer without publishing progress", async () => {
    const recorder = newRecorder();
    const client = stubClient({
      receive: async () =>
        resultOk([
          inboxMessage({
            id: "m-1",
            type: "steer",
            body: "which branch should I use?",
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
    expect(result.malformed).toEqual([{ messageId: "m-1", reason: "unsupported-text" }]);
    expect(result.progress).toEqual([]);
    expect(result.terminals).toEqual([]);
    expect(result.acked).toEqual(["m-1"]);
    expect(recorder.progress).toEqual([]);
  });

  it("accepts a plain-text report from the generic parent tool", async () => {
    const recorder = newRecorder();
    const client = stubClient({
      receive: async () =>
        resultOk([
          inboxMessage({
            id: "report-1",
            type: "report",
            body: "  Reviewed the change; nothing to fix.  ",
            taskId: "co-agent-a",
          }),
        ]),
      ack: async () => resultOk(undefined),
    });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    orchestrator.registerChild(recordingChild("co-agent-a", recorder));

    const result = await orchestrator.drain();
    expect(result.malformed).toEqual([]);
    expect(result.terminals).toHaveLength(1);
    expect(result.terminals[0]?.report).toEqual({
      schema: CO_AGENT_REPORT_SCHEMA,
      state: "completed",
      message: "Reviewed the change; nothing to fix.",
    });
    expect(recorder.terminals[0]).toMatchObject({
      state: "completed",
      message: "Reviewed the change; nothing to fix.",
    });
    expect(recorder.terminals[0]?.data).toBeUndefined();
  });

  it("rejects an empty plain-text report but acks it", async () => {
    const recorder = newRecorder();
    const client = stubClient({
      receive: async () =>
        resultOk([
          inboxMessage({ id: "report-1", type: "report", body: "   ", taskId: "co-agent-a" }),
        ]),
      ack: async (_key, ids) => {
        recorder.acked.push(ids);
        return resultOk(undefined);
      },
    });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    orchestrator.registerChild(recordingChild("co-agent-a", recorder));

    const result = await orchestrator.drain();
    expect(result.malformed).toEqual([{ messageId: "report-1", reason: "invalid-message" }]);
    expect(result.terminals).toEqual([]);
    expect(result.acked).toEqual(["report-1"]);
    expect(recorder.terminals).toEqual([]);
  });

  it("adopts the inbox key the client returns", async () => {
    const keys: string[] = [];
    const client = stubClient({
      ensureInbox: async () => resultOk({ key: "pi-workflows-run-run-1-sanitised" }),
      receive: async (key) => {
        keys.push(key);
        return resultOk([]);
      },
      ack: async () => resultOk(undefined),
    });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    await expect(orchestrator.ensureInbox()).resolves.toBe("pi-workflows-run-run-1-sanitised");
    expect(orchestrator.key).toBe("pi-workflows-run-run-1-sanitised");
    await orchestrator.drain();
    expect(keys).toEqual(["pi-workflows-run-run-1-sanitised"]);
  });

  it("builds a child binding over the store's report write", async () => {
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
      settledReason: () => undefined,
    });
    expect(binding.settledReason?.()).toBeUndefined();
    const commit = await binding.commitTerminal({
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

    await store.send(runA.key, {
      from: "co-agent-child-a",
      fromKey: "co-agent-child-a",
      type: "steer",
      body: progressBody("working", "a is working"),
      taskId: "co-agent-child-a",
    });
    await store.send(runB.key, {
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

describe("CoAgentOrchestrator terminal validation", () => {
  it("commits the validated data the prepare hook returns before acking", async () => {
    const recorder = newRecorder();
    const client = stubClient({
      receive: async () =>
        resultOk([
          inboxMessage({
            id: "report-1",
            type: "report",
            body: terminalBody("completed", "done", { raw: true }),
            taskId: "co-agent-a",
          }),
        ]),
      ack: async (_key, ids) => {
        recorder.acked.push(ids);
        return resultOk(undefined);
      },
    });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    orchestrator.registerChild(
      recordingChild("co-agent-a", recorder, {
        prepareTerminal: (data) => ({ validated: data }),
      }),
    );

    const result = await orchestrator.drain();
    expect(recorder.terminals).toEqual([
      {
        attemptId: "attempt-co-agent-a",
        reportId: "report-1",
        state: "completed",
        message: "done",
        data: { validated: { raw: true } },
      },
    ]);
    expect(result.terminals).toHaveLength(1);
    expect(result.rejected).toEqual([]);
    expect(result.acked).toEqual(["report-1"]);
  });

  it("acks a validator-rejected report without committing it", async () => {
    const recorder = newRecorder();
    const client = stubClient({
      receive: async () =>
        resultOk([
          inboxMessage({
            id: "report-1",
            type: "report",
            body: terminalBody("completed", "done", { count: -1 }),
            taskId: "co-agent-a",
          }),
        ]),
      ack: async (_key, ids) => {
        recorder.acked.push(ids);
        return resultOk(undefined);
      },
    });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    orchestrator.registerChild(
      recordingChild("co-agent-a", recorder, {
        prepareTerminal: () => {
          throw new Error("count must be positive");
        },
      }),
    );

    const result = await orchestrator.drain();
    expect(recorder.terminals).toEqual([]);
    expect(result.terminals).toEqual([]);
    expect(result.rejected).toEqual([
      { messageId: "report-1", childKey: "co-agent-a", error: "count must be positive" },
    ]);
    // Acked so the rejected report cannot redeliver forever.
    expect(result.acked).toEqual(["report-1"]);
  });

  it("does not run the validator for a non-completed terminal report", async () => {
    const recorder = newRecorder();
    const client = stubClient({
      receive: async () =>
        resultOk([
          inboxMessage({
            id: "report-1",
            type: "report",
            body: terminalBody("failed", "tests are red"),
            taskId: "co-agent-a",
          }),
        ]),
      ack: async (_key, ids) => {
        recorder.acked.push(ids);
        return resultOk(undefined);
      },
    });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    let validated = 0;
    orchestrator.registerChild(
      recordingChild("co-agent-a", recorder, {
        prepareTerminal: (data) => {
          validated += 1;
          return data;
        },
      }),
    );

    const result = await orchestrator.drain();
    expect(validated).toBe(0);
    expect(result.terminals).toHaveLength(1);
    expect(recorder.terminals[0]).toMatchObject({ state: "failed", message: "tests are red" });
  });

  it("awaits an asynchronous durable settled read", async () => {
    const recorder = newRecorder();
    const client = stubClient({
      receive: async () =>
        resultOk([
          inboxMessage({ id: "m-1", body: progressBody("working"), taskId: "co-agent-a" }),
        ]),
      ack: async (_key, ids) => {
        recorder.acked.push(ids);
        return resultOk(undefined);
      },
    });
    const orchestrator = new CoAgentOrchestrator({ client, runId: RUN_ID });
    orchestrator.registerChild(
      recordingChild("co-agent-a", recorder, {
        settledReason: async () => "already-reported" as const,
      }),
    );

    const result = await orchestrator.drain();
    expect(result.progress).toEqual([]);
    expect(result.stale).toEqual([
      {
        messageId: "m-1",
        childKey: "co-agent-a",
        taskId: "co-agent-a",
        reason: "already-reported",
      },
    ]);
    expect(result.acked).toEqual(["m-1"]);
  });
});
