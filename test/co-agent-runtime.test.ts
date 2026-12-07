import type {
  CoAgentHandle,
  CoAgentResult,
  InboxStore,
  SpawnCoAgentParams,
  WaitSnapshot,
} from "@hacooke/pi-co-agent";
import { describe, expect, it } from "vitest";
import { type CoAgentClient } from "../src/workflows/co-agent/client.js";
import { coAgentOrchestratorKey, coAgentSpawnName } from "../src/workflows/co-agent/naming.js";
import {
  CO_AGENT_WAIT_SLICE_MS,
  coAgentAllowedTools,
  coAgentReminderMessage,
  coAgentReportReminderBudget,
  runCoAgentNode,
  shouldCloseWorker,
  workflowStatusBridgePath,
  type CoAgentRuntimeOptions,
  type CoAgentRuntimeStore,
} from "../src/workflows/co-agent/runtime.js";
import { coAgent } from "../src/workflows/definition.js";
import { CancelledError, TimeoutError } from "../src/workflows/errors.js";
import type {
  CoAgentAttemptRecord,
  CoAgentBeginLaunchRequest,
  CoAgentCloseRequest,
  CoAgentCompleteLaunchRequest,
  CoAgentReportRecord,
  CoAgentReportReminderRequest,
  CoAgentReportRequest,
  CoAgentReportResult,
} from "../src/workflows/store.js";
import {
  CO_AGENT_COMMS_TOOLS,
  CO_AGENT_REPORT_SCHEMA,
  CO_AGENT_RESULT_SCHEMA,
  type CoAgentNodeDefinition,
  type CoAgentNodeResult,
  type WorkflowNodeContext,
  type WorkflowUpdateInput,
} from "../src/workflows/types.js";
import { createTestInboxStore, resultErr, resultOk } from "./co-agent-helpers.js";
import { makeTempDir } from "./helpers.js";

const RUN_ID = "run-1";
const NODE_ID = "review";
const ATTEMPT_ID = "attempt-1";
const RUN_KEY = coAgentOrchestratorKey(RUN_ID);
/** Logical spawn name, and the prefixed terminal/inbox key the fake returns. */
const SPAWN_NAME = coAgentSpawnName({ runId: RUN_ID, nodeId: NODE_ID, attemptId: ATTEMPT_ID });
const CHILD_KEY = `co-agent-${SPAWN_NAME}`.slice(0, 32);

/** Minimal node context: the runtime only reads `validate` inputs from it. */
function nodeContext(signal: AbortSignal): WorkflowNodeContext {
  return {
    input: null,
    outputs: {},
    results: {},
    state: { runId: RUN_ID, status: "running" } as WorkflowNodeContext["state"],
    signal,
  };
}

function makeNode(overrides: Partial<CoAgentNodeDefinition> = {}): CoAgentNodeDefinition {
  return coAgent({
    role: "reviewer",
    skills: ["reviewer"],
    prompt: () => "Review the change",
    projectCwd: "/repo",
    model: "provider/model",
    thinking: "low",
    ...overrides,
  });
}

function attemptRecord(
  request: { attemptId: string; terminalName: string; orchestratorKey?: string },
  overrides: Partial<CoAgentAttemptRecord> = {},
): CoAgentAttemptRecord {
  return {
    attemptId: request.attemptId,
    runId: RUN_ID,
    nodeId: NODE_ID,
    terminalName: request.terminalName,
    orchestratorKey: request.orchestratorKey ?? RUN_KEY,
    launchStatus: "launching",
    reminderCount: 0,
    updatedAt: 0,
    ...overrides,
  };
}

type StoreCalls = {
  begin: CoAgentBeginLaunchRequest[];
  complete: CoAgentCompleteLaunchRequest[];
  reports: CoAgentReportRequest[];
  reminders: CoAgentReportReminderRequest[];
  closes: CoAgentCloseRequest[];
};

/**
 * Narrow runtime store fake: records every durable co-agent write and keeps the
 * one non-closed row a real store would expose to `findCoAgentAttempt` (closed
 * rows are excluded, which is what the durable settled read depends on).
 */
function createFakeStore(
  options: {
    existing?: CoAgentAttemptRecord;
    completeError?: string;
    closeError?: string;
  } = {},
) {
  const calls: StoreCalls = { begin: [], complete: [], reports: [], reminders: [], closes: [] };
  let row: CoAgentAttemptRecord | undefined = options.existing;
  const store: CoAgentRuntimeStore = {
    beginCoAgentLaunch: (_runId, request) => {
      calls.begin.push(request);
      row = attemptRecord(request);
      return row;
    },
    completeCoAgentLaunch: (_runId, request) => {
      calls.complete.push(request);
      if (options.completeError !== undefined) throw new Error(options.completeError);
      row = attemptRecord(request, {
        launchStatus: "launched",
        backendId: request.backendId,
        ...(request.inboxKey === undefined ? {} : { inboxKey: request.inboxKey }),
      });
      return row;
    },
    recordCoAgentReport: (_runId, request): CoAgentReportResult => {
      calls.reports.push(request);
      const report: CoAgentReportRecord = {
        attemptId: request.attemptId,
        reportId: request.reportId,
        state: request.state,
        message: request.message,
        ...(request.data === undefined ? {} : { data: request.data }),
        recordedAt: 0,
      };
      if (row !== undefined) row = { ...row, report };
      return { accepted: true, report };
    },
    recordCoAgentReportReminder: (_runId, request) => {
      calls.reminders.push(request);
      if (row !== undefined) row = { ...row, reminderCount: request.reminderNumber };
      return row ?? attemptRecord({ attemptId: request.attemptId, terminalName: CHILD_KEY });
    },
    closeCoAgentAttempt: (_runId, request) => {
      calls.closes.push(request);
      if (options.closeError !== undefined) throw new Error(options.closeError);
      const closed =
        row ?? attemptRecord({ attemptId: request.attemptId, terminalName: CHILD_KEY });
      row = undefined;
      return { ...closed, launchStatus: "closed" };
    },
    findCoAgentAttempt: () => row,
  };
  return { store, calls };
}

type ClientCalls = {
  spawns: SpawnCoAgentParams[];
  messages: Parameters<CoAgentClient["message"]>[0][];
  closes: Array<{ backendId: string; inboxKey?: string }>;
  interrupts: string[];
  waits: Array<{ backendId: string; timeoutMs?: number }>;
};

type ScriptedClientOptions = {
  spawn?: CoAgentResult<CoAgentHandle>;
  /** Throw from `spawn` instead of returning a typed failure. */
  spawnThrow?: string;
  /** Throw from `resolveStateRoot` (child env prep) before the launch row. */
  stateRootThrow?: string;
  snapshots?: WaitSnapshot[];
  /** Make the next `wait` return a typed failure instead of a snapshot. */
  waitError?: string;
  closeError?: string;
  messageError?: string;
  /** Runs before each wait returns; lets a test deliver a report first. */
  onWait?: (count: number, inbox: InboxStore) => void | Promise<void>;
};

const TIMEOUT_SNAPSHOT: WaitSnapshot = {
  kind: "timeout",
  timedOut: true,
  interruptedByUser: false,
};

function idleSnapshot(overrides: Partial<WaitSnapshot> = {}): WaitSnapshot {
  return {
    kind: "success",
    timedOut: false,
    interruptedByUser: false,
    state: "live",
    agentStatus: "idle",
    ...overrides,
  };
}

/**
 * Fake transport: a real `InboxStore` on a temp directory for inbox mail, with
 * scripted waits and a recording spawn/message/close/interrupt surface.
 */
async function createScriptedClient(options: ScriptedClientOptions = {}) {
  const inbox: InboxStore = await createTestInboxStore("co-agent-runtime-inbox");
  const calls: ClientCalls = { spawns: [], messages: [], closes: [], interrupts: [], waits: [] };
  const snapshots = [...(options.snapshots ?? [])];
  let waitCount = 0;
  const client: CoAgentClient = {
    spawn: async (params) => {
      calls.spawns.push(params);
      if (options.spawnThrow !== undefined) throw new Error(options.spawnThrow);
      return (options.spawn ?? {
        ok: true,
        value: {
          backendId: "be-1",
          terminalName: CHILD_KEY,
          inboxKey: CHILD_KEY,
          status: "running",
        },
      }) as CoAgentResult<CoAgentHandle>;
    },
    message: async (params) => {
      calls.messages.push(params);
      return options.messageError === undefined
        ? resultOk("inbox")
        : resultErr(options.messageError);
    },
    wait: async (backendId, waitOptions) => {
      waitCount += 1;
      calls.waits.push({
        backendId,
        ...(waitOptions?.timeoutMs === undefined ? {} : { timeoutMs: waitOptions.timeoutMs }),
      });
      await options.onWait?.(waitCount, inbox);
      if (options.waitError !== undefined) return resultErr(options.waitError);
      return resultOk(snapshots.shift() ?? TIMEOUT_SNAPSHOT);
    },
    close: async (backendId, closeOptions) => {
      calls.closes.push({
        backendId,
        ...(closeOptions?.inboxKey === undefined ? {} : { inboxKey: closeOptions.inboxKey }),
      });
      if (options.closeError !== undefined) return resultErr(options.closeError);
      return resultOk({ identity: { backendId, status: "killed" }, content: undefined });
    },
    interrupt: async (backendId) => {
      calls.interrupts.push(backendId);
      return resultOk(undefined);
    },
    getTerminal: async () => resultErr("not used"),
    list: async () => resultOk([]),
    listChildren: async () => resultOk([]),
    ensureInbox: async (key) => {
      await inbox.ensureInbox(key);
      return resultOk({ key });
    },
    receive: async (key) => resultOk(await inbox.drain(key)),
    ack: async (key, ids) => {
      await inbox.ack(key, ids);
      return resultOk(undefined);
    },
    resolveStateRoot: async () => {
      if (options.stateRootThrow !== undefined) throw new Error(options.stateRootThrow);
      return inbox.rootDir;
    },
    resolveBackend: () => "herdr",
  };
  return { client, calls, inbox };
}

function reportBody(state: string, message: string, data?: unknown): string {
  return JSON.stringify({
    schema: CO_AGENT_REPORT_SCHEMA,
    state,
    message,
    ...(data === undefined ? {} : { data }),
  });
}

/** Deliver one worker message to the run inbox from the spawned child. */
async function deliver(
  inbox: InboxStore,
  body: string,
  options: { type?: "report" | "steer"; taskId?: string } = {},
) {
  const taskId = options.taskId ?? CHILD_KEY;
  await inbox.send(RUN_KEY, {
    from: taskId,
    fromKey: taskId,
    type: options.type ?? "report",
    body,
    taskId,
  });
}

type Scenario = {
  inbox: InboxStore;
  client: CoAgentClient;
  calls: ClientCalls;
  store: CoAgentRuntimeStore;
  storeCalls: StoreCalls;
  updates: Array<{ update: WorkflowUpdateInput; idempotencyKey?: string }>;
  controller: AbortController;
  node: CoAgentNodeDefinition;
};

async function scenario(
  options: {
    scripted?: ScriptedClientOptions;
    existing?: CoAgentAttemptRecord;
    node?: Partial<CoAgentNodeDefinition>;
    completeError?: string;
    closeError?: string;
  } = {},
): Promise<Scenario> {
  const scripted = await createScriptedClient(options.scripted);
  const fakeStore = createFakeStore({
    ...(options.existing === undefined ? {} : { existing: options.existing }),
    ...(options.completeError === undefined ? {} : { completeError: options.completeError }),
    ...(options.closeError === undefined ? {} : { closeError: options.closeError }),
  });
  return {
    inbox: scripted.inbox,
    client: scripted.client,
    calls: scripted.calls,
    store: fakeStore.store,
    storeCalls: fakeStore.calls,
    updates: [],
    controller: new AbortController(),
    node: makeNode(options.node),
  };
}

function run(
  state: Scenario,
  options: Partial<CoAgentRuntimeOptions> = {},
): Promise<CoAgentNodeResult> {
  return runCoAgentNode(
    state.node,
    nodeContext(state.controller.signal),
    RUN_ID,
    NODE_ID,
    ATTEMPT_ID,
    state.controller.signal,
    async (update, idempotencyKey) => {
      state.updates.push({
        update,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      });
    },
    { store: state.store, client: state.client, ...options },
  );
}

/** First rejection message, for assertions that need the full text. */
async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the co-agent node to fail");
}

describe("runCoAgentNode spawn", () => {
  it("launches the child with the full contract and records the launch", async () => {
    const state = await scenario({ node: { backendOptions: { space: "sp1" } } });
    await deliver(state.inbox, reportBody("completed", "looks good"));

    const result = await run(state);

    expect(state.storeCalls.begin).toEqual([
      {
        attemptId: ATTEMPT_ID,
        nodeId: NODE_ID,
        terminalName: SPAWN_NAME,
        orchestratorKey: RUN_KEY,
      },
    ]);
    expect(state.storeCalls.complete).toEqual([
      { attemptId: ATTEMPT_ID, backendId: "be-1", terminalName: CHILD_KEY, inboxKey: CHILD_KEY },
    ]);
    expect(state.calls.spawns[0]).toEqual({
      name: SPAWN_NAME,
      prompt: "Review the change",
      skills: ["reviewer"],
      directory: "/repo",
      allowedTools: ["read", "write", "edit", "bash", ...CO_AGENT_COMMS_TOOLS],
      extensions: [workflowStatusBridgePath()],
      noDefaultExtensions: true,
      reportToolNames: ["workflow_status"],
      parentKey: RUN_KEY,
      piBinary: "pi",
      env: { PI_CO_AGENT_STATE_DIR: state.inbox.rootDir, PI_CO_AGENT_BACKEND: "herdr" },
      model: "provider/model",
      thinking: "low",
      backendOptions: { space: "sp1" },
    });
    expect(result).toEqual({
      schema: CO_AGENT_RESULT_SCHEMA,
      state: "completed",
      message: "looks good",
      worker: { backendId: "be-1", terminalName: CHILD_KEY },
    });
    // The default retention closes the worker and the attempt.
    expect(state.calls.interrupts).toEqual(["be-1"]);
    expect(state.calls.closes).toEqual([{ backendId: "be-1", inboxKey: CHILD_KEY }]);
    expect(state.storeCalls.closes).toEqual([{ attemptId: ATTEMPT_ID }]);
  });

  it("blocks instead of spawning when a durable attempt already exists", async () => {
    const state = await scenario({
      existing: attemptRecord(
        { attemptId: "attempt-0", terminalName: "abc123-review" },
        { launchStatus: "launched", backendId: "be-0" },
      ),
    });

    const error = await rejection(run(state));
    expect(error.message).toMatch(/already has durable worker state from an earlier attempt/);
    expect(error.message).toContain("attempt-0");
    expect(error.message).toContain("launch status launched");
    expect(state.calls.spawns).toEqual([]);
    expect(state.storeCalls.begin).toEqual([]);
  });

  it("names this attempt when the existing row is the same attempt", async () => {
    const state = await scenario({
      existing: attemptRecord(
        { attemptId: ATTEMPT_ID, terminalName: "abc123-review" },
        { launchStatus: "launching" },
      ),
    });

    const error = await rejection(run(state));
    expect(error.message).toMatch(/already has durable worker state from this attempt/);
    expect(state.calls.spawns).toEqual([]);
  });

  it("fails clearly and closes the launch row when the spawn fails", async () => {
    const state = await scenario({ scripted: { spawn: resultErr("backend is down") } });

    await expect(run(state)).rejects.toThrow(/could not start: backend is down/);
    expect(state.storeCalls.closes).toEqual([
      {
        attemptId: ATTEMPT_ID,
        error: "Co-agent worker for node review could not start: backend is down",
      },
    ]);
    expect(state.storeCalls.complete).toEqual([]);
  });
});

describe("runCoAgentNode terminal reports", () => {
  it("validates report data and returns the durable node result", async () => {
    const state = await scenario({ node: { validate: (data) => ({ wrapped: data }) } });
    await deliver(state.inbox, reportBody("completed", "done", { count: 2 }));

    const result = await run(state);
    expect(result).toEqual({
      schema: CO_AGENT_RESULT_SCHEMA,
      state: "completed",
      message: "done",
      data: { wrapped: { count: 2 } },
      worker: { backendId: "be-1", terminalName: CHILD_KEY },
    });
    // The validator runs before the commit, so the stored report already holds
    // the validated/transformed data rather than the raw worker payload.
    expect(state.storeCalls.reports[0]).toMatchObject({
      reportId: expect.any(String),
      state: "completed",
      message: "done",
      data: { wrapped: { count: 2 } },
    });
  });

  it("fails the node when completed data breaks the validator", async () => {
    const state = await scenario({
      node: {
        validate: () => {
          throw new Error("count must be positive");
        },
      },
    });
    await deliver(state.inbox, reportBody("completed", "done", { count: -1 }));

    await expect(run(state)).rejects.toThrow(/count must be positive/);
    // Nothing was accepted and the rejected message was acked, so it cannot
    // redeliver; the node fails with the validator message.
    expect(state.storeCalls.reports).toEqual([]);
    await expect(state.inbox.pendingCount(RUN_KEY)).resolves.toBe(0);
    expect(state.calls.interrupts).toEqual(["be-1"]);
    expect(state.storeCalls.closes).toEqual([
      { attemptId: ATTEMPT_ID, error: expect.stringMatching(/rejected: count must be positive/) },
    ]);
  });

  it("fails the node on a failed report", async () => {
    const state = await scenario();
    await deliver(state.inbox, reportBody("failed", "tests are red"));

    await expect(run(state)).rejects.toThrow(/reported failed: tests are red/);
    expect(state.storeCalls.reports[0]).toMatchObject({
      state: "failed",
      message: "tests are red",
    });
    expect(state.storeCalls.closes).toEqual([{ attemptId: ATTEMPT_ID, error: "tests are red" }]);
  });

  it("follows the cancellation path on a cancelled report", async () => {
    const state = await scenario();
    await deliver(state.inbox, reportBody("cancelled", "user stopped it"));

    await expect(run(state)).rejects.toBeInstanceOf(CancelledError);
    expect(state.storeCalls.closes).toEqual([{ attemptId: ATTEMPT_ID, error: "user stopped it" }]);
  });

  it("keeps the worker when retention is always", async () => {
    const state = await scenario({ node: { workerRetention: "always" } });
    await deliver(state.inbox, reportBody("completed", "done"));

    await run(state);
    expect(state.calls.closes).toEqual([]);
    expect(state.calls.interrupts).toEqual([]);
    expect(state.storeCalls.closes).toEqual([]);
  });

  it("keeps a failed worker when retention is on-failure", async () => {
    const state = await scenario({ node: { workerRetention: "on-failure" } });
    await deliver(state.inbox, reportBody("failed", "broken"));

    await expect(run(state)).rejects.toThrow(/reported failed/);
    expect(state.calls.closes).toEqual([]);
    expect(state.storeCalls.closes).toEqual([]);
  });
});

describe("runCoAgentNode progress", () => {
  it("publishes one idempotent progress update per non-terminal report", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [idleSnapshot()],
        onWait: async (_count, inbox) => await deliver(inbox, reportBody("completed", "done")),
      },
    });
    await deliver(state.inbox, reportBody("working", "reading files"), { type: "steer" });
    await deliver(state.inbox, reportBody("blocked", "need a decision"), { type: "steer" });
    await deliver(state.inbox, reportBody("paused", "waiting for a reply"), { type: "steer" });

    await run(state);

    expect(state.updates.map((entry) => (entry.update.data as { status: string }).status)).toEqual([
      "running",
      "blocked",
      "waiting",
    ]);
    expect(state.updates[0]?.update).toEqual({
      type: "progress",
      key: "co-agent:review",
      data: {
        schema: "pi-workflows.progress.v1",
        status: "running",
        label: "reviewer",
        phase: "working",
      },
    });
    expect(state.updates.every((entry) => entry.idempotencyKey !== undefined)).toBe(true);
  });

  it("publishes nothing for stale plain-text chat", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [idleSnapshot(), idleSnapshot()],
        onWait: async (count, inbox) => {
          if (count === 2) await deliver(inbox, reportBody("completed", "done"));
        },
      },
    });
    await deliver(state.inbox, "just chatting", { type: "steer" });

    const result = await run(state);
    expect(result.state).toBe("completed");
    expect(state.updates).toEqual([]);
  });
});

describe("runCoAgentNode missing report", () => {
  it("reminds a live idle worker and completes on the next report", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [idleSnapshot(), idleSnapshot()],
        onWait: async (count, inbox) => {
          if (count === 2) await deliver(inbox, reportBody("completed", "done"));
        },
      },
    });

    const result = await run(state);
    expect(result.state).toBe("completed");
    expect(state.storeCalls.reminders).toHaveLength(1);
    expect(state.storeCalls.reminders[0]).toMatchObject({
      attemptId: ATTEMPT_ID,
      reminderNumber: 1,
    });
    expect(state.storeCalls.reminders[0]?.message).toContain("workflow_status");
    expect(state.calls.messages).toEqual([
      {
        backendId: "be-1",
        prompt: coAgentReminderMessage(1, 2),
        type: "steer",
        taskId: CHILD_KEY,
        requireInbox: true,
      },
    ]);
  });

  it("fails after the reminder budget is exhausted", async () => {
    const state = await scenario({
      node: { maxReportReminders: 1 },
      scripted: { snapshots: [idleSnapshot(), idleSnapshot()] },
    });

    const error = await rejection(run(state));
    expect(error.message).toMatch(/stopped without a final report/);
    expect(error.message).toContain("1 reminder sent");
    expect(state.storeCalls.reminders).toHaveLength(1);
  });

  it("sends no reminder when onMissingReport is fail", async () => {
    const state = await scenario({
      node: { onMissingReport: "fail" },
      scripted: { snapshots: [idleSnapshot()] },
    });

    await expect(run(state)).rejects.toThrow(/no reminder was configured/);
    expect(state.calls.messages).toEqual([]);
    expect(state.storeCalls.reminders).toEqual([]);
  });

  it("sends no reminder when maxReportReminders is zero", async () => {
    const state = await scenario({
      node: { maxReportReminders: 0 },
      scripted: { snapshots: [idleSnapshot()] },
    });

    await expect(run(state)).rejects.toThrow(/no reminder was configured/);
    expect(state.calls.messages).toEqual([]);
  });

  it("fails when the worker is gone without a report", async () => {
    const state = await scenario({
      scripted: { snapshots: [idleSnapshot({ state: "finished", agentStatus: "done" })] },
    });

    await expect(run(state)).rejects.toThrow(/is finished and sent no final report/);
    expect(state.calls.messages).toEqual([]);
  });

  it("fails when the reminder cannot be delivered", async () => {
    const state = await scenario({
      scripted: { snapshots: [idleSnapshot()], messageError: "no inbox" },
    });

    await expect(run(state)).rejects.toThrow(/could not be reminded: no inbox/);
  });
});

describe("runCoAgentNode wait and cancellation", () => {
  it("keeps waiting through timeout slices and fails on a backend fault", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [
          TIMEOUT_SNAPSHOT,
          {
            kind: "fault",
            timedOut: true,
            interruptedByUser: false,
            error: "backend disconnected",
          },
        ],
      },
    });

    await expect(run(state)).rejects.toThrow(/failed in the backend: backend disconnected/);
    expect(state.calls.waits).toHaveLength(2);
    expect(state.calls.waits[0]?.timeoutMs).toBe(CO_AGENT_WAIT_SLICE_MS);
    expect(state.storeCalls.closes).toEqual([
      { attemptId: ATTEMPT_ID, error: expect.stringMatching(/backend disconnected/) },
    ]);
  });

  it("treats an interrupted wait as a pause and re-waits", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [
          { kind: "interrupted", timedOut: false, interruptedByUser: true },
          idleSnapshot(),
        ],
        onWait: async (count, inbox) => {
          if (count === 2) await deliver(inbox, reportBody("completed", "done"));
        },
      },
    });

    await expect(run(state)).resolves.toMatchObject({ state: "completed" });
    expect(state.calls.waits).toHaveLength(2);
  });

  it("treats an aborted wait snapshot without a set signal as a cancellation", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [{ kind: "aborted", timedOut: false, interruptedByUser: false, aborted: true }],
      },
    });

    await expect(run(state)).rejects.toBeInstanceOf(CancelledError);
    expect(state.calls.interrupts).toEqual(["be-1"]);
    expect(state.calls.closes).toHaveLength(1);
  });

  it("interrupts and closes on a cancelled signal", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [{ kind: "aborted", timedOut: false, interruptedByUser: false, aborted: true }],
        onWait: () => state.controller.abort(new CancelledError("run cancelled")),
      },
      node: { workerRetention: "on-success" },
    });

    const error = await rejection(run(state));
    expect(error).toBeInstanceOf(CancelledError);
    expect(error.message).toContain("run cancelled");
    expect(state.calls.interrupts).toEqual(["be-1"]);
    expect(state.calls.closes).toHaveLength(1);
    expect(state.storeCalls.closes).toEqual([{ attemptId: ATTEMPT_ID, error: "run cancelled" }]);
  });

  it("records a timeout outcome and keeps the worker under on-failure retention", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [{ kind: "aborted", timedOut: false, interruptedByUser: false, aborted: true }],
        onWait: () => state.controller.abort(new TimeoutError(120_000)),
      },
      node: { workerRetention: "on-failure" },
    });

    await expect(run(state)).rejects.toBeInstanceOf(TimeoutError);
    expect(state.calls.closes).toEqual([]);
    expect(state.storeCalls.closes).toEqual([]);
  });

  it("closes the worker on timeout when retention is never", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [{ kind: "aborted", timedOut: false, interruptedByUser: false, aborted: true }],
        onWait: () => state.controller.abort(new TimeoutError(120_000)),
      },
    });

    await expect(run(state)).rejects.toBeInstanceOf(TimeoutError);
    expect(state.calls.interrupts).toEqual(["be-1"]);
    expect(state.calls.closes).toHaveLength(1);
    expect(state.storeCalls.closes).toEqual([
      { attemptId: ATTEMPT_ID, error: "Timed out after 120000ms" },
    ]);
  });
});

describe("co-agent runtime helpers", () => {
  it("resolves the child bridge from the source checkout", () => {
    expect(workflowStatusBridgePath().endsWith("extension/co-agent-bridge.ts")).toBe(true);
  });

  it("refuses to guess when the built bridge is missing", async () => {
    const root = await makeTempDir("co-agent-bridge-layout");
    const runtimeUrl = new URL(`file://${root}/workflows/co-agent/runtime.js`);
    await expect(async () => workflowStatusBridgePath(runtimeUrl.href)).rejects.toThrow(
      /bridge extension is missing/,
    );
  });

  it("unions the comms tools with the node allowlist", () => {
    expect(coAgentAllowedTools(makeNode())).toEqual([
      "read",
      "write",
      "edit",
      "bash",
      ...CO_AGENT_COMMS_TOOLS,
    ]);
    expect(coAgentAllowedTools(makeNode({ allowedTools: ["read", "workflow_status"] }))).toEqual([
      "read",
      "workflow_status",
      "message_co_agent_parent",
      "drain_inbox",
    ]);
  });

  it("bounds the reminder budget to the contract maximum", () => {
    expect(coAgentReportReminderBudget(makeNode())).toBe(2);
    expect(coAgentReportReminderBudget(makeNode({ maxReportReminders: 1 }))).toBe(1);
    expect(coAgentReportReminderBudget(makeNode({ maxReportReminders: 0 }))).toBe(0);
    expect(coAgentReportReminderBudget(makeNode({ onMissingReport: "fail" }))).toBe(0);
  });

  it("applies every retention mode", () => {
    const outcomes = ["completed", "failed", "aborted", "cancelled", "timed_out"] as const;
    expect(outcomes.map((outcome) => shouldCloseWorker("never", outcome))).toEqual(
      outcomes.map(() => true),
    );
    expect(outcomes.map((outcome) => shouldCloseWorker("always", outcome))).toEqual(
      outcomes.map(() => false),
    );
    expect(outcomes.map((outcome) => shouldCloseWorker("on-success", outcome))).toEqual([
      false,
      true,
      true,
      true,
      true,
    ]);
    expect(outcomes.map((outcome) => shouldCloseWorker("on-failure", outcome))).toEqual([
      true,
      false,
      false,
      false,
      false,
    ]);
  });
});

describe("runCoAgentNode launch hardening", () => {
  it("records no launch intent when child env preparation throws", async () => {
    const state = await scenario({ scripted: { stateRootThrow: "state root unavailable" } });

    await expect(run(state)).rejects.toThrow(/state root unavailable/);
    expect(state.storeCalls.begin).toEqual([]);
    expect(state.storeCalls.closes).toEqual([]);
    expect(state.calls.spawns).toEqual([]);
  });

  it("records no launch intent when the bridge path cannot be resolved", async () => {
    const state = await scenario();

    await expect(
      run(state, {
        bridgePath: () => {
          throw new Error("bridge extension is missing");
        },
      }),
    ).rejects.toThrow(/bridge extension is missing/);
    expect(state.storeCalls.begin).toEqual([]);
    expect(state.calls.spawns).toEqual([]);
  });

  it("keeps the launch error when closing the row also fails", async () => {
    const state = await scenario({
      scripted: { spawnThrow: "transport exploded" },
      closeError: "store unavailable",
    });

    // The launch error is the error worth reporting; a failed row close must
    // not hide it (the open row then stays a clear blocker).
    await expect(run(state)).rejects.toThrow(/transport exploded/);
    expect(state.storeCalls.closes).toEqual([
      { attemptId: ATTEMPT_ID, error: "transport exploded" },
    ]);
  });

  it("closes the launch row when client.spawn throws", async () => {
    const state = await scenario({ scripted: { spawnThrow: "transport exploded" } });

    await expect(run(state)).rejects.toThrow(/transport exploded/);
    expect(state.storeCalls.complete).toEqual([]);
    expect(state.storeCalls.closes).toEqual([
      { attemptId: ATTEMPT_ID, error: "transport exploded" },
    ]);
    // No worker identity was returned, so there is nothing to interrupt.
    expect(state.calls.interrupts).toEqual([]);
  });

  it("discards a spawned worker when the launch identity cannot be recorded", async () => {
    const state = await scenario({ completeError: "claim lost during launch" });

    await expect(run(state)).rejects.toThrow(/claim lost during launch/);
    expect(state.calls.interrupts).toEqual(["be-1"]);
    expect(state.calls.closes).toEqual([{ backendId: "be-1", inboxKey: CHILD_KEY }]);
    expect(state.storeCalls.closes).toEqual([
      { attemptId: ATTEMPT_ID, error: "claim lost during launch" },
    ]);
  });

  it("fails a spawn handle without a durable inbox identity and discards it", async () => {
    const state = await scenario({
      scripted: {
        spawn: resultOk({ backendId: "be-1", terminalName: CHILD_KEY, status: "running" }),
      },
    });

    await expect(run(state)).rejects.toThrow(/no durable terminal\/inbox identity/);
    expect(state.storeCalls.complete).toEqual([]);
    expect(state.calls.closes).toEqual([{ backendId: "be-1" }]);
    expect(state.storeCalls.closes).toEqual([
      {
        attemptId: ATTEMPT_ID,
        error: expect.stringMatching(/no durable terminal\/inbox identity/),
      },
    ]);
  });
});

describe("runCoAgentNode report validation and routing", () => {
  it("rejects a validator result that is not JSON", async () => {
    const state = await scenario({ node: { validate: () => () => undefined } });
    await deliver(state.inbox, reportBody("completed", "done", { count: 1 }));

    await expect(run(state)).rejects.toThrow(/validate must return JSON/);
    expect(state.storeCalls.reports).toEqual([]);
    await expect(state.inbox.pendingCount(RUN_KEY)).resolves.toBe(0);
  });

  it("completes a node from a plain-text report", async () => {
    const state = await scenario();
    await deliver(state.inbox, "  reviewed the diff by hand  ");

    const result = await run(state);
    expect(result).toMatchObject({ state: "completed", message: "reviewed the diff by hand" });
    expect(state.storeCalls.reports[0]).toMatchObject({
      state: "completed",
      message: "reviewed the diff by hand",
    });
  });

  it("ignores a report addressed by another child key instead of adopting it", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [TIMEOUT_SNAPSHOT, idleSnapshot()],
        onWait: async (count, inbox) => {
          if (count === 2) await deliver(inbox, reportBody("completed", "real child done"));
        },
      },
    });
    await deliver(state.inbox, reportBody("completed", "stray child done"), {
      taskId: "co-agent-other",
    });

    const result = await run(state);
    expect(result.message).toBe("real child done");
    expect(state.storeCalls.reports).toEqual([
      expect.objectContaining({ state: "completed", message: "real child done" }),
    ]);
  });

  it("keeps a completed worker under on-success retention", async () => {
    const state = await scenario({ node: { workerRetention: "on-success" } });
    await deliver(state.inbox, reportBody("completed", "done"));

    await run(state);
    expect(state.calls.closes).toEqual([]);
    expect(state.storeCalls.closes).toEqual([]);
  });

  it("reads the durable settled state during every drain", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [TIMEOUT_SNAPSHOT],
        onWait: async (_count, inbox) => await deliver(inbox, reportBody("completed", "done")),
      },
    });
    let reads = 0;
    const find = state.store.findCoAgentAttempt;
    state.store.findCoAgentAttempt = (runId, nodeId) => {
      reads += 1;
      return find(runId, nodeId);
    };

    await run(state);
    // One preflight read plus at least one in-drain durable read.
    expect(reads).toBeGreaterThanOrEqual(2);
  });
});

describe("runCoAgentNode wait failures and reminder gating", () => {
  it("fails the node when the wait itself errors", async () => {
    const state = await scenario({ scripted: { waitError: "backend unavailable" } });

    await expect(run(state)).rejects.toThrow(/could not be waited for: backend unavailable/);
    expect(state.storeCalls.closes).toEqual([
      { attemptId: ATTEMPT_ID, error: expect.stringMatching(/backend unavailable/) },
    ]);
  });

  it("reports an unknown backend fault when the wait carries no error text", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [{ kind: "fault", timedOut: true, interruptedByUser: false }],
      },
    });

    await expect(run(state)).rejects.toThrow(/failed in the backend: unknown backend fault/);
  });

  it("does not steer a worker whose agent status is still working", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [idleSnapshot({ agentStatus: "working" }), idleSnapshot()],
        onWait: async (count, inbox) => {
          if (count === 2) await deliver(inbox, reportBody("completed", "done"));
        },
      },
    });

    const result = await run(state);
    expect(result.state).toBe("completed");
    expect(state.calls.messages).toEqual([]);
    expect(state.storeCalls.reminders).toEqual([]);
  });

  it("suppresses the reminder when the signal aborts at the idle boundary", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [idleSnapshot()],
        onWait: () => state.controller.abort(new CancelledError("run cancelled")),
      },
    });

    await expect(run(state)).rejects.toBeInstanceOf(CancelledError);
    expect(state.calls.messages).toEqual([]);
    expect(state.storeCalls.reminders).toEqual([]);
  });
});
