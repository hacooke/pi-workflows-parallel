import fs from "node:fs/promises";
import path from "node:path";
import type { TerminalInfo } from "@hacooke/pi-co-agent";
import { describe, expect, it } from "vitest";
import { WorkflowClient } from "../src/client/client.js";
import { WorkflowServer } from "../src/server/server.js";
import type { CoAgentClient } from "../src/workflows/co-agent/client.js";
import { coAgentOrchestratorKey } from "../src/workflows/co-agent/naming.js";
import { WorkflowRunQueueStore } from "../src/workflows/queue.js";
import { WorkflowRunStore } from "../src/workflows/store.js";
import { makeTempDir, waitUntil } from "./helpers.js";

const CANCEL_RUNNER = path.resolve("test/fixtures/co-agent-cancel-runner.mjs");

type CancelMode =
  | "live"
  | "spawn-gate"
  | "launched-gate"
  | "close-fail"
  | "close-fail-once"
  | "abandon";

type CancelEvidence = {
  mode: CancelMode;
  runId: string;
  stage: string;
  calls: {
    spawns: string[];
    interrupts: string[];
    closes: string[];
    purged: string[];
    waits: number;
  };
};

type ServerFake = {
  client: CoAgentClient;
  calls: { interrupts: string[]; closes: string[]; purged: string[] };
};

function resultOk<T>(value: T) {
  return { ok: true as const, value };
}

function resultErr(error: string) {
  return { ok: false as const, error };
}

function createServerFake(closeError?: string, onClose?: () => Promise<void> | void): ServerFake {
  const calls = { interrupts: [] as string[], closes: [] as string[], purged: [] as string[] };
  const terminals = new Map<string, TerminalInfo>();
  const client: CoAgentClient = {
    spawn: async () => resultErr("server fallback never spawns"),
    message: async () => resultErr("server fallback never messages"),
    wait: async () => resultErr("server fallback never waits"),
    close: async (backendId) => {
      calls.closes.push(backendId);
      await onClose?.();
      if (closeError !== undefined) return resultErr(closeError);
      terminals.delete(backendId);
      return resultOk({ identity: { backendId, status: "killed" }, content: undefined });
    },
    interrupt: async (backendId) => {
      calls.interrupts.push(backendId);
      return resultOk(undefined);
    },
    getTerminal: async (backendId) => {
      const terminal = terminals.get(backendId);
      return terminal === undefined
        ? resultErr(`unknown terminal: ${backendId}`)
        : resultOk(terminal);
    },
    list: async () => resultOk([...terminals.values()]),
    listChildren: async () => resultOk([...terminals.values()]),
    ensureInbox: async (key) => resultOk({ key }),
    receive: async () => resultOk([]),
    ack: async () => resultOk(undefined),
    purgeInbox: async (key) => {
      calls.purged.push(key);
      return resultOk(undefined);
    },
    resolveStateRoot: async () => "/unused",
    resolveBackend: () => "herdr",
  };
  return { client, calls };
}

type AttemptRow = {
  attemptId: string;
  launchStatus: string;
  backendId: string | null;
  terminalName: string;
  error: string | null;
};

function readAttempts(databasePath: string, runId: string): AttemptRow[] {
  const store = new WorkflowRunStore(databasePath, { readOnly: true });
  try {
    return store.state.connection
      .prepare(
        `SELECT attempt_id AS attemptId, launch_status AS launchStatus,
                backend_id AS backendId, terminal_name AS terminalName, error
         FROM co_agent_attempts WHERE run_id = ? ORDER BY attempt_id`,
      )
      .all(runId) as AttemptRow[];
  } finally {
    store.close();
  }
}

type TerminalEvent = { type: string; payload: Record<string, unknown> };

function terminalEvents(databasePath: string, runId: string): TerminalEvent[] {
  const store = new WorkflowRunStore(databasePath, { readOnly: true });
  try {
    const events = store.readRun(runId, { includeTrace: true })?.traceEvents ?? [];
    return events
      .filter((event) => event.type.startsWith("run_"))
      .map((event) => ({
        type: event.type,
        payload: (event.payload ?? {}) as Record<string, unknown>,
      }));
  } finally {
    store.close();
  }
}

function queueTerminalEvent(
  databasePath: string,
  runId: string,
  type: "run.queue_cancelled" | "run.queue_failed",
): { type: string; payload: Record<string, unknown> } | undefined {
  const queue = new WorkflowRunQueueStore(databasePath, { readOnly: true, global: true });
  try {
    return queue
      .listRunEventsAfter(0, { limit: 1_000 })
      .filter((event) => event.runId === runId && event.type === type)
      .map((event) => ({
        type: event.type,
        payload: event.payload as Record<string, unknown>,
      }))
      .at(-1);
  } finally {
    queue.close();
  }
}

function queueCancelledEvent(
  databasePath: string,
  runId: string,
): { type: string; payload: Record<string, unknown> } | undefined {
  return queueTerminalEvent(databasePath, runId, "run.queue_cancelled");
}

function runState(
  databasePath: string,
  runId: string,
): {
  status?: string;
  error?: string;
  steps?: Array<{ nodeId?: string; outcome?: string }>;
} {
  const store = new WorkflowRunStore(databasePath, { readOnly: true });
  try {
    return (store.readRunState(runId) ?? {}) as {
      status?: string;
      error?: string;
      steps?: Array<{ nodeId?: string; outcome?: string }>;
    };
  } finally {
    store.close();
  }
}

function nodeAttemptStatuses(databasePath: string, runId: string): string[] {
  const store = new WorkflowRunStore(databasePath, { readOnly: true });
  try {
    const rows = store.state.connection
      .prepare("SELECT status FROM node_attempts WHERE run_id = ? ORDER BY created_at")
      .all(runId) as Array<{ status: string }>;
    return rows.map((row) => row.status);
  } finally {
    store.close();
  }
}

function setQueuedRunAvailable(databasePath: string, runId: string, availableAt: number): void {
  const queue = new WorkflowRunQueueStore(databasePath, { global: true });
  try {
    queue.state.connection
      .prepare("UPDATE run_queue SET available_at = ? WHERE run_id = ?")
      .run(availableAt, runId);
  } finally {
    queue.close();
  }
}

async function waitForCondition(check: () => Promise<boolean>, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Condition did not settle before the test deadline");
}

async function readEvidence(filePath: string): Promise<CancelEvidence | undefined> {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8")) as CancelEvidence;
  } catch {
    return undefined;
  }
}

async function setup(
  mode: CancelMode,
  options: { serverCloseError?: string; onServerClose?: () => Promise<void> | void } = {},
) {
  const cwd = await makeTempDir(`server-co-agent-cancel-${mode}-project`);
  const databasePath = path.join(
    await makeTempDir(`server-co-agent-cancel-${mode}-state`),
    "state.sqlite",
  );
  const resultBase = path.join(
    await makeTempDir(`server-co-agent-cancel-${mode}-result`),
    "evidence.json",
  );
  const stateRoot = await makeTempDir(`server-co-agent-cancel-${mode}-root`);
  const workflowPath = path.join(cwd, "co-agent-cancel.workflow.ts");
  await fs.writeFile(
    workflowPath,
    `import { coAgent, defineWorkflow } from ${JSON.stringify(
      path.resolve("src/workflows/index.ts"),
    )};
export default defineWorkflow({
  name: "server-co-agent-cancel",
  startAt: "work",
  nodes: {
    work: coAgent({
      role: "worker",
      prompt: () => "Do the work.",
      projectCwd: ${JSON.stringify(cwd)},
      workerRetention: "always",
      reportData: "none",
    }),
  },
  edges: [],
});\n`,
    "utf8",
  );
  const fake = createServerFake(options.serverCloseError, options.onServerClose);
  const server = new WorkflowServer({
    databasePath,
    claimPollMs: 10,
    runnerEntryPath: CANCEL_RUNNER,
    runnerCancelGraceMs: 5_000,
    coAgentClient: fake.client,
    env: {
      PI_CO_AGENT_CANCEL_RESULT: resultBase,
      PI_CO_AGENT_CANCEL_STATE: stateRoot,
      PI_CO_AGENT_CANCEL_MODE: mode,
    },
  });
  const client = new WorkflowClient({ databasePath, clientId: `cancel-${mode}` });
  await server.start();
  return { cwd, databasePath, workflowPath, resultBase, server, client, fake };
}

function evidencePath(resultBase: string, runId: string): string {
  return `${resultBase}.${runId}`;
}

async function startRun(options: {
  client: WorkflowClient;
  cwd: string;
  workflowPath: string;
  runId: string;
}): Promise<void> {
  const resolved = await options.client.resolveWorkflow({
    cwd: options.cwd,
    workflowRef: options.workflowPath,
  });
  const response = await options.client.request({
    operation: "run.start",
    runId: options.runId,
    payload: {
      projectPath: options.cwd,
      workflowName: resolved.workflowName,
      workflowSourceRef: resolved.workflowSourceRef,
      workflowSource: resolved.workflowSource,
      definitionDigest: resolved.definitionDigest,
      definitionSnapshot: resolved.definitionSnapshot,
      input: { value: 1 },
      launchOptions: {},
      originSessionId: "server-co-agent-cancel-session",
      executionMode: "headless",
    },
  });
  expect(response.outcome).toBe("accepted");
}

describe("server run.cancel terminal co-agent cleanup", () => {
  it("closes a live retained co-agent worker before the runner exits and purges the inbox", async () => {
    const fixture = await setup("live");
    const runId = "cancel-live-retained";
    const evidenceFile = evidencePath(fixture.resultBase, runId);
    try {
      await startRun({ ...fixture, runId });
      await waitUntil(() => {
        const rows = readAttempts(fixture.databasePath, runId);
        return rows.length === 1 && rows[0]?.launchStatus === "launched";
      }, 30_000);
      await waitForCondition(async () => (await readEvidence(evidenceFile))?.calls.waits === 1);

      const cancelled = await fixture.client.request({ operation: "run.cancel", runId });
      expect(cancelled).toMatchObject({
        outcome: "accepted",
        receipt: { runId, status: "cancelled" },
      });

      const evidence = await readEvidence(evidenceFile);
      expect(evidence?.calls.interrupts).toEqual(["be-1"]);
      expect(evidence?.calls.closes).toEqual(["be-1"]);
      expect(evidence?.calls.purged).toEqual([coAgentOrchestratorKey(runId)]);
      // The cooperative engine path owns the close; the server fallback does not repeat it.
      expect(fixture.fake.calls.closes).toEqual([]);
      expect(fixture.fake.calls.purged).toEqual([]);

      const rows = readAttempts(fixture.databasePath, runId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ launchStatus: "closed", backendId: "be-1" });
      expect(runState(fixture.databasePath, runId)).toMatchObject({
        status: "cancelled",
        steps: [expect.objectContaining({ nodeId: "work", outcome: "cancelled" })],
      });
      expect(nodeAttemptStatuses(fixture.databasePath, runId)).toEqual(["cancelled"]);
      const queue = new WorkflowRunQueueStore(fixture.databasePath, {
        readOnly: true,
        global: true,
      });
      try {
        expect(queue.getWorkflowRun(runId)?.status).toBe("cancelled");
      } finally {
        queue.close();
      }
      const terminal = terminalEvents(fixture.databasePath, runId).find(
        (event) => event.type === "run_cancelled",
      );
      expect(terminal?.payload.coAgentInbox).toMatchObject({
        schema: "pi-workflows.co-agent-run-cleanup.v1",
        purged: true,
        retained: [],
        closed: [expect.stringMatching(/^work:[0-9a-f-]+:co-agent-[^:]+:be-1$/)],
      });

      // A second user cancel is an idempotent reconciliation pass: no open row, no close.
      const repeated = await fixture.client.request({ operation: "run.cancel", runId });
      expect(repeated).toMatchObject({
        outcome: "accepted",
        receipt: { runId, status: "cancelled" },
      });
      expect((await readEvidence(evidenceFile))?.calls.closes).toEqual(["be-1"]);
      expect(fixture.fake.calls.closes).toEqual([]);
      expect(fixture.fake.calls.purged).toEqual([coAgentOrchestratorKey(runId)]);
    } finally {
      await fixture.server.stop();
      fixture.client.close();
    }
  }, 45_000);

  it("closes a worker spawned while cancellation was already in flight", async () => {
    const fixture = await setup("spawn-gate");
    const runId = "cancel-spawn-race";
    const evidenceFile = evidencePath(fixture.resultBase, runId);
    try {
      await startRun({ ...fixture, runId });
      await waitForCondition(
        async () => (await readEvidence(evidenceFile))?.stage === "spawn-waiting",
      );
      await waitUntil(() => {
        const rows = readAttempts(fixture.databasePath, runId);
        return rows.length === 1 && rows[0]?.launchStatus === "launching";
      }, 30_000);

      const cancelPromise = fixture.client.request({ operation: "run.cancel", runId });
      await new Promise((resolve) => setTimeout(resolve, 150));
      await fs.writeFile(`${evidenceFile}.release`, "", "utf8");
      const cancelled = await cancelPromise;
      expect(cancelled).toMatchObject({
        outcome: "accepted",
        receipt: { runId, status: "cancelled" },
      });

      const evidence = await readEvidence(evidenceFile);
      expect(evidence?.calls.spawns).toHaveLength(1);
      expect(evidence?.calls.interrupts).toEqual(["be-1"]);
      expect(evidence?.calls.closes).toEqual(["be-1"]);
      expect(evidence?.calls.purged).toEqual([coAgentOrchestratorKey(runId)]);
      const rows = readAttempts(fixture.databasePath, runId);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.launchStatus).toBe("closed");
      const terminal = terminalEvents(fixture.databasePath, runId).find(
        (event) => event.type === "run_cancelled",
      );
      expect(terminal?.payload.coAgentInbox).toMatchObject({ purged: true, retained: [] });
    } finally {
      await fixture.server.stop();
      fixture.client.close();
    }
  }, 45_000);

  it("closes a worker whose row was recorded launched before the engine reached wait", async () => {
    const fixture = await setup("launched-gate");
    const runId = "cancel-launched-race";
    const evidenceFile = evidencePath(fixture.resultBase, runId);
    try {
      await startRun({ ...fixture, runId });
      await waitUntil(() => {
        const rows = readAttempts(fixture.databasePath, runId);
        return rows.length === 1 && rows[0]?.launchStatus === "launched";
      }, 30_000);
      await waitForCondition(
        async () => (await readEvidence(evidenceFile))?.stage === "launched-waiting",
      );

      const cancelPromise = fixture.client.request({ operation: "run.cancel", runId });
      await new Promise((resolve) => setTimeout(resolve, 150));
      // Cancellation landed after the launch row was recorded and before the
      // engine reached wait/teardown.
      const waiting = await readEvidence(evidenceFile);
      expect(waiting?.calls.waits).toBe(0);
      expect(readAttempts(fixture.databasePath, runId)[0]?.launchStatus).toBe("launched");
      await fs.writeFile(`${evidenceFile}.release`, "", "utf8");
      const cancelled = await cancelPromise;
      expect(cancelled).toMatchObject({
        outcome: "accepted",
        receipt: { runId, status: "cancelled" },
      });

      const evidence = await readEvidence(evidenceFile);
      expect(evidence?.calls.interrupts).toEqual(["be-1"]);
      expect(evidence?.calls.closes).toEqual(["be-1"]);
      expect(evidence?.calls.purged).toEqual([coAgentOrchestratorKey(runId)]);
      expect(fixture.fake.calls.closes).toEqual([]);
      const rows = readAttempts(fixture.databasePath, runId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ launchStatus: "closed", backendId: "be-1" });
      const terminal = terminalEvents(fixture.databasePath, runId).find(
        (event) => event.type === "run_cancelled",
      );
      expect(terminal?.payload.coAgentInbox).toMatchObject({ purged: true, retained: [] });
    } finally {
      await fixture.server.stop();
      fixture.client.close();
    }
  }, 45_000);

  it("keeps the row open and inbox alive when no close can prove the worker gone", async () => {
    const fixture = await setup("close-fail");
    const runId = "cancel-close-failed";
    const evidenceFile = evidencePath(fixture.resultBase, runId);
    try {
      await startRun({ ...fixture, runId });
      await waitUntil(() => {
        const rows = readAttempts(fixture.databasePath, runId);
        return rows.length === 1 && rows[0]?.launchStatus === "launched";
      }, 30_000);
      await waitForCondition(async () => (await readEvidence(evidenceFile))?.calls.waits === 1);

      const cancelled = await fixture.client.request({ operation: "run.cancel", runId });
      expect(cancelled).toMatchObject({
        outcome: "accepted",
        receipt: { runId, status: "cancelled" },
      });
      const evidence = await readEvidence(evidenceFile);
      expect(evidence?.calls.closes).toEqual(["be-1"]);
      expect(evidence?.calls.purged).toEqual([]);
      const rows = readAttempts(fixture.databasePath, runId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ launchStatus: "launched", backendId: "be-1" });
      const terminal = terminalEvents(fixture.databasePath, runId).find(
        (event) => event.type === "run_cancelled",
      );
      expect(terminal?.payload.coAgentInbox).toMatchObject({
        purged: false,
        closed: [],
        retained: [expect.stringMatching(/^work:[0-9a-f-]+:co-agent-[^:]+:be-1$/)],
        error: expect.stringMatching(/was not closed at terminal run cleanup/u),
      });
    } finally {
      await fixture.server.stop();
      fixture.client.close();
    }
  }, 45_000);

  it("retries a failed close once on reconciliation and stays idempotent afterwards", async () => {
    const fixture = await setup("close-fail-once");
    const runId = "cancel-reconcile";
    const evidenceFile = evidencePath(fixture.resultBase, runId);
    try {
      await startRun({ ...fixture, runId });
      await waitUntil(() => {
        const rows = readAttempts(fixture.databasePath, runId);
        return rows.length === 1 && rows[0]?.launchStatus === "launched";
      }, 30_000);
      await waitForCondition(async () => (await readEvidence(evidenceFile))?.calls.waits === 1);

      const first = await fixture.client.request({ operation: "run.cancel", runId });
      expect(first).toMatchObject({ outcome: "accepted" });
      expect(readAttempts(fixture.databasePath, runId)[0]).toMatchObject({
        launchStatus: "launched",
      });
      expect((await readEvidence(evidenceFile))?.calls.purged).toEqual([]);

      const reconciled = await fixture.client.request({ operation: "run.cancel", runId });
      expect(reconciled).toMatchObject({
        outcome: "accepted",
        receipt: {
          runId,
          status: "cancelled",
          coAgentInbox: {
            schema: "pi-workflows.co-agent-run-cleanup.v1",
            purged: true,
            retained: [],
            closed: [expect.stringMatching(/^work:[0-9a-f-]+:co-agent-[^:]+:be-1$/)],
          },
        },
      });
      expect(fixture.fake.calls.interrupts).toEqual(["be-1"]);
      expect(fixture.fake.calls.closes).toEqual(["be-1"]);
      expect(fixture.fake.calls.purged).toEqual([coAgentOrchestratorKey(runId)]);
      expect(readAttempts(fixture.databasePath, runId)[0]).toMatchObject({
        launchStatus: "closed",
      });

      const repeated = await fixture.client.request({ operation: "run.cancel", runId });
      expect(repeated).toMatchObject({
        outcome: "accepted",
        receipt: {
          coAgentInbox: { purged: true, retained: [], closed: [] },
        },
      });
      // Already closed rows never trigger a second close on the same worker.
      expect(fixture.fake.calls.closes).toEqual(["be-1"]);
      expect((await readEvidence(evidenceFile))?.calls.closes).toEqual(["be-1"]);
      const cleanupEvents = () => {
        const queue = new WorkflowRunQueueStore(fixture.databasePath, {
          readOnly: true,
          global: true,
        });
        try {
          return queue
            .listRunEventsAfter(0, { limit: 1_000 })
            .filter(
              (event) => event.runId === runId && event.type === "run.co_agent_terminal_cleanup",
            );
        } finally {
          queue.close();
        }
      };
      // Reconciliation refreshed the durable evidence past the earlier retained/error result.
      expect(cleanupEvents()).toHaveLength(1);
      expect(cleanupEvents()[0]?.payload).toMatchObject({
        status: "cancelled",
        coAgentInbox: {
          purged: true,
          retained: [],
          closed: [expect.stringMatching(/^work:[0-9a-f-]+:co-agent-[^:]+:be-1$/)],
        },
      });
      await fixture.client.request({ operation: "run.cancel", runId });
      expect(cleanupEvents()).toHaveLength(1);
    } finally {
      await fixture.server.stop();
      fixture.client.close();
    }
  }, 45_000);

  it("reconciles cleanup server-side when the runner exits before engine cleanup", async () => {
    const fixture = await setup("abandon");
    const runId = "cancel-fallback";
    const evidenceFile = evidencePath(fixture.resultBase, runId);
    try {
      await startRun({ ...fixture, runId });
      await waitUntil(() => {
        const rows = readAttempts(fixture.databasePath, runId);
        return rows.length === 1 && rows[0]?.launchStatus === "launched";
      }, 30_000);
      await waitForCondition(async () => (await readEvidence(evidenceFile))?.calls.waits === 1);

      const cancelled = await fixture.client.request({ operation: "run.cancel", runId });
      expect(cancelled).toMatchObject({
        outcome: "accepted",
        receipt: { runId, status: "cancelled" },
      });
      // The child exited before its engine ran cleanup; the server fallback closed the worker.
      expect(fixture.fake.calls.interrupts).toEqual(["be-1"]);
      expect(fixture.fake.calls.closes).toEqual(["be-1"]);
      expect(fixture.fake.calls.purged).toEqual([coAgentOrchestratorKey(runId)]);
      expect(readAttempts(fixture.databasePath, runId)[0]).toMatchObject({
        launchStatus: "closed",
        backendId: "be-1",
      });
      expect(runState(fixture.databasePath, runId)).toMatchObject({ status: "cancelled" });
      const cancelledEvent = queueCancelledEvent(fixture.databasePath, runId);
      expect(cancelledEvent?.payload.coAgentInbox).toMatchObject({
        schema: "pi-workflows.co-agent-run-cleanup.v1",
        purged: true,
        retained: [],
        closed: [expect.stringMatching(/^work:[0-9a-f-]+:co-agent-[^:]+:be-1$/)],
      });

      const cleanupEvents = () => {
        const queue = new WorkflowRunQueueStore(fixture.databasePath, {
          readOnly: true,
          global: true,
        });
        try {
          return queue
            .listRunEventsAfter(0, { limit: 1_000 })
            .filter(
              (event) => event.runId === runId && event.type === "run.co_agent_terminal_cleanup",
            );
        } finally {
          queue.close();
        }
      };
      // The terminal record came from the server fallback, so a late
      // reconciliation records the same evidence durably on the event stream.
      await expect(
        fixture.client.request({ operation: "run.cancel", runId }),
      ).resolves.toMatchObject({ outcome: "accepted", receipt: { runId, status: "cancelled" } });
      expect(fixture.fake.calls.closes).toEqual(["be-1"]);
      expect(cleanupEvents()).toHaveLength(1);
      expect(cleanupEvents()[0]?.payload).toMatchObject({
        status: "cancelled",
        coAgentInbox: { purged: true, retained: [] },
      });
      await fixture.client.request({ operation: "run.cancel", runId });
      expect(cleanupEvents()).toHaveLength(1);
      expect(fixture.fake.calls.closes).toEqual(["be-1"]);
    } finally {
      await fixture.server.stop();
      fixture.client.close();
    }
  }, 45_000);

  it("closes a retained worker before terminalizing a workflow load failure", async () => {
    const fixture = await setup("live");
    const runId = "load-failed-retained-worker";
    const evidenceFile = evidencePath(fixture.resultBase, runId);
    let restarted: WorkflowServer | undefined;
    let resumedClient: WorkflowClient | undefined;
    try {
      await startRun({ ...fixture, runId });
      await waitUntil(() => {
        const rows = readAttempts(fixture.databasePath, runId);
        return rows.length === 1 && rows[0]?.launchStatus === "launched";
      }, 30_000);
      await waitForCondition(async () => (await readEvidence(evidenceFile))?.calls.waits === 1);

      // Stopping the server parks the run with its retained worker still open.
      await fixture.server.stop();
      fixture.client.close();
      expect(readAttempts(fixture.databasePath, runId)[0]?.launchStatus).toBe("launched");
      await fs.writeFile(
        fixture.workflowPath,
        `${await fs.readFile(fixture.workflowPath, "utf8")}\n// changed before resume\n`,
        "utf8",
      );

      restarted = new WorkflowServer({
        databasePath: fixture.databasePath,
        claimPollMs: 10,
        runnerEntryPath: CANCEL_RUNNER,
        runnerCancelGraceMs: 5_000,
        coAgentClient: fixture.fake.client,
        env: {
          PI_CO_AGENT_CANCEL_RESULT: fixture.resultBase,
          PI_CO_AGENT_CANCEL_STATE: path.join(fixture.cwd, "restart-root"),
          PI_CO_AGENT_CANCEL_MODE: "live",
        },
      });
      resumedClient = new WorkflowClient({
        databasePath: fixture.databasePath,
        clientId: "resume",
      });
      await restarted.start();
      const resumed = await resumedClient.request({ operation: "run.resume", runId });
      expect(["accepted", "adopted"]).toContain(resumed.outcome);
      await waitForCondition(async () => runState(fixture.databasePath, runId).status === "failed");

      expect(fixture.fake.calls.interrupts).toEqual(["be-1"]);
      expect(fixture.fake.calls.closes).toEqual(["be-1"]);
      expect(fixture.fake.calls.purged).toEqual([coAgentOrchestratorKey(runId)]);
      expect(readAttempts(fixture.databasePath, runId)[0]).toMatchObject({
        launchStatus: "closed",
        backendId: "be-1",
      });
      const failedEvent = queueTerminalEvent(fixture.databasePath, runId, "run.queue_failed");
      expect(failedEvent?.payload.coAgentInbox).toMatchObject({
        schema: "pi-workflows.co-agent-run-cleanup.v1",
        purged: true,
        retained: [],
        closed: [expect.stringMatching(/^work:[0-9a-f-]+:co-agent-[^:]+:be-1$/)],
      });
    } finally {
      if (resumedClient !== undefined) resumedClient.close();
      if (restarted !== undefined) await restarted.stop().catch(() => undefined);
      else await fixture.server.stop().catch(() => undefined);
      fixture.client.close();
    }
  }, 60_000);

  it("keeps the row open and inbox alive when the server fallback close fails", async () => {
    const fixture = await setup("abandon", { serverCloseError: "kill refused by fake backend" });
    const runId = "cancel-fallback-close-failed";
    const evidenceFile = evidencePath(fixture.resultBase, runId);
    try {
      await startRun({ ...fixture, runId });
      await waitUntil(() => {
        const rows = readAttempts(fixture.databasePath, runId);
        return rows.length === 1 && rows[0]?.launchStatus === "launched";
      }, 30_000);
      await waitForCondition(async () => (await readEvidence(evidenceFile))?.calls.waits === 1);

      const cancelled = await fixture.client.request({ operation: "run.cancel", runId });
      expect(cancelled).toMatchObject({
        outcome: "accepted",
        receipt: {
          runId,
          status: "cancelled",
          coAgentInbox: {
            schema: "pi-workflows.co-agent-run-cleanup.v1",
            purged: false,
            closed: [],
            retained: [expect.stringMatching(/^work:[0-9a-f-]+:co-agent-[^:]+:be-1$/)],
            error: expect.stringMatching(
              /was not closed at terminal run cleanup: kill refused by fake backend/u,
            ),
          },
        },
      });
      expect(fixture.fake.calls.interrupts).toEqual(["be-1"]);
      expect(fixture.fake.calls.closes).toEqual(["be-1"]);
      expect(fixture.fake.calls.purged).toEqual([]);
      const rows = readAttempts(fixture.databasePath, runId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ launchStatus: "launched", backendId: "be-1" });
      const cancelledEvent = queueCancelledEvent(fixture.databasePath, runId);
      expect(cancelledEvent?.payload.coAgentInbox).toMatchObject({
        purged: false,
        closed: [],
        retained: [expect.stringMatching(/^work:[0-9a-f-]+:co-agent-[^:]+:be-1$/)],
        error: expect.stringMatching(/kill refused by fake backend/u),
      });
      expect(runState(fixture.databasePath, runId)).toMatchObject({ status: "cancelled" });
    } finally {
      await fixture.server.stop();
      fixture.client.close();
    }
  }, 45_000);

  it("closes a retained worker when run.cancel lands while the active run is pausing", async () => {
    const fixture = await setup("live");
    const runId = "cancel-while-pausing";
    const evidenceFile = evidencePath(fixture.resultBase, runId);
    const activeRuns = (
      fixture.server as unknown as {
        activeRuns: Map<string, { control?: string }>;
      }
    ).activeRuns;
    try {
      await startRun({ ...fixture, runId });
      await waitUntil(() => {
        const rows = readAttempts(fixture.databasePath, runId);
        return rows.length === 1 && rows[0]?.launchStatus === "launched";
      }, 30_000);
      await waitForCondition(async () => (await readEvidence(evidenceFile))?.calls.waits === 1);

      const paused = await fixture.client.request({ operation: "run.pause", runId });
      expect(paused).toMatchObject({ outcome: "accepted" });
      await waitUntil(() => activeRuns.get(runId)?.control === "pause", 5_000);

      const cancelled = await fixture.client.request({ operation: "run.cancel", runId });
      expect(cancelled).toMatchObject({
        outcome: "accepted",
        receipt: {
          runId,
          status: "cancelled",
          coAgentInbox: {
            schema: "pi-workflows.co-agent-run-cleanup.v1",
            purged: true,
            retained: [],
            closed: [expect.stringMatching(/^work:[0-9a-f-]+:co-agent-[^:]+:be-1$/)],
          },
        },
      });
      // Pause released the run claim, so cancel reacquired a control claim and
      // closed the retained worker through the server fallback cleanup path.
      expect(fixture.fake.calls.interrupts).toEqual(["be-1"]);
      expect(fixture.fake.calls.closes).toEqual(["be-1"]);
      expect(fixture.fake.calls.purged).toEqual([coAgentOrchestratorKey(runId)]);
      expect(readAttempts(fixture.databasePath, runId)[0]).toMatchObject({
        launchStatus: "closed",
        backendId: "be-1",
      });
      expect(runState(fixture.databasePath, runId)).toMatchObject({ status: "cancelled" });
      expect(queueCancelledEvent(fixture.databasePath, runId)?.payload.coAgentInbox).toMatchObject({
        purged: true,
        retained: [],
      });
    } finally {
      await fixture.server.stop();
      fixture.client.close();
    }
  }, 45_000);

  it("cancels a queued parked run with a retained worker without letting the scheduler steal the cleanup claim", async () => {
    const fixture = await setup("live");
    const runId = "cancel-queued-retained";
    const evidenceFile = evidencePath(fixture.resultBase, runId);
    let restarted: WorkflowServer | undefined;
    let queuedClient: WorkflowClient | undefined;
    try {
      await startRun({ ...fixture, runId });
      await waitUntil(() => {
        const rows = readAttempts(fixture.databasePath, runId);
        return rows.length === 1 && rows[0]?.launchStatus === "launched";
      }, 30_000);
      await waitForCondition(async () => (await readEvidence(evidenceFile))?.calls.waits === 1);
      await fixture.server.stop();
      fixture.client.close();
      expect(readAttempts(fixture.databasePath, runId)[0]?.launchStatus).toBe("launched");
      const runnerCount = () => {
        const store = new WorkflowRunStore(fixture.databasePath, { readOnly: true });
        try {
          return (
            store.state.connection
              .prepare("SELECT COUNT(*) AS count FROM run_runners WHERE run_id = ?")
              .get(runId) as { count: number }
          ).count;
        } finally {
          store.close();
        }
      };
      const runnersBeforeCancel = runnerCount();

      const queue = new WorkflowRunQueueStore(fixture.databasePath, { global: true });
      try {
        expect(queue.requestWorkflowRunResume({ runId })).toBe(true);
      } finally {
        queue.close();
      }
      // Keep the queued run unclaimable until cleanup is already in flight, so
      // the scheduler races the control claim rather than winning before cancel.
      setQueuedRunAvailable(fixture.databasePath, runId, Date.now() + 600_000);

      const schedulerAttempts: Promise<void>[] = [];
      let restartedInternal: { claimOne: () => Promise<void> } | undefined;
      const fake = createServerFake(undefined, async () => {
        setQueuedRunAvailable(fixture.databasePath, runId, Date.now());
        if (restartedInternal !== undefined) {
          schedulerAttempts.push(restartedInternal.claimOne());
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      });
      restarted = new WorkflowServer({
        databasePath: fixture.databasePath,
        claimPollMs: 5,
        runnerEntryPath: CANCEL_RUNNER,
        runnerCancelGraceMs: 5_000,
        coAgentClient: fake.client,
        env: {
          PI_CO_AGENT_CANCEL_RESULT: fixture.resultBase,
          PI_CO_AGENT_CANCEL_STATE: path.join(fixture.cwd, "queued-restart-root"),
          PI_CO_AGENT_CANCEL_MODE: "live",
        },
      });
      restartedInternal = restarted as unknown as { claimOne: () => Promise<void> };
      queuedClient = new WorkflowClient({
        databasePath: fixture.databasePath,
        clientId: "queued-cancel",
      });
      await restarted.start();

      const cancelled = await queuedClient.request({ operation: "run.cancel", runId });
      await Promise.allSettled(schedulerAttempts);
      expect(cancelled).toMatchObject({
        outcome: "accepted",
        receipt: {
          runId,
          status: "cancelled",
          coAgentInbox: {
            schema: "pi-workflows.co-agent-run-cleanup.v1",
            purged: true,
            retained: [],
            closed: [expect.stringMatching(/^work:[0-9a-f-]+:co-agent-[^:]+:be-1$/)],
          },
        },
      });
      expect(fake.calls.interrupts).toEqual(["be-1"]);
      expect(fake.calls.closes).toEqual(["be-1"]);
      expect(fake.calls.purged).toEqual([coAgentOrchestratorKey(runId)]);
      expect(readAttempts(fixture.databasePath, runId)[0]).toMatchObject({
        launchStatus: "closed",
        backendId: "be-1",
      });
      const queueRecord = (() => {
        const store = new WorkflowRunQueueStore(fixture.databasePath, {
          readOnly: true,
          global: true,
        });
        try {
          return store.getWorkflowRun(runId);
        } finally {
          store.close();
        }
      })();
      expect(queueRecord?.status).toBe("cancelled");
      expect(queueCancelledEvent(fixture.databasePath, runId)?.payload.coAgentInbox).toMatchObject({
        purged: true,
        retained: [],
      });
      expect(runnerCount()).toBe(runnersBeforeCancel);
    } finally {
      if (queuedClient !== undefined) queuedClient.close();
      if (restarted !== undefined) await restarted.stop().catch(() => undefined);
      else await fixture.server.stop().catch(() => undefined);
      fixture.client.close();
    }
  }, 60_000);
});
