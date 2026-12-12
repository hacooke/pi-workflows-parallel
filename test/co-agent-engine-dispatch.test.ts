import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { CoAgentHandle, InboxStore, TerminalInfo, WaitSnapshot } from "@hacooke/pi-co-agent";
import { beforeAll, describe, expect, it } from "vitest";
import type { CoAgentClient } from "../src/workflows/co-agent/client.js";
import { coAgentOrchestratorKey } from "../src/workflows/co-agent/naming.js";
import { coAgent, defineWorkflow } from "../src/workflows/definition.js";
import { WorkflowEngine } from "../src/workflows/engine.js";
import { RUN_STATE_SCHEMA, WorkflowRunStore } from "../src/workflows/store.js";
import { executionTransition } from "../src/workflows/transitions.js";
import {
  CO_AGENT_REPORT_SCHEMA,
  CO_AGENT_RESULT_SCHEMA,
  type WorkflowRunState,
  type WorkflowUpdateRecord,
} from "../src/workflows/types.js";
import { createTestInboxStore, resultErr, resultOk } from "./co-agent-helpers.js";
import { makeStateDatabasePath, makeTempDir, ScriptedExecutor } from "./helpers.js";

/** Real worker directory: a resolved path is re-validated for existence. */
let projectDir: string;

beforeAll(async () => {
  projectDir = await makeTempDir("co-agent-dispatch-project");
  mkdirSync(path.join(projectDir, "skills", "reviewer"), { recursive: true });
  writeFileSync(path.join(projectDir, "skills", "reviewer", "SKILL.md"), "# reviewer\n");
});

const RUN_ID = "run-co-agent-dispatch";

/**
 * Engine dispatch of a co-agent node with a fake transport: the engine, the
 * durable store, the attempt row, the report commit, and retention all run for
 * real. No herdr terminal, no backend command, no model.
 */
async function scriptedClient(options: {
  onWait: (wait: number, send: Send) => Promise<WaitSnapshot>;
  /** Wait hangs until the caller aborts, like a real backend wait. */
  waitUntilAbort?: boolean;
  /** Cleanup latency, so an un-awaited cleanup is observable. */
  cleanupDelayMs?: number;
}) {
  const inbox: InboxStore = await createTestInboxStore("co-agent-engine-inbox");
  const calls = {
    spawns: 0,
    spawnNames: [] as string[],
    interrupts: [] as string[],
    closes: [] as string[],
    purged: [] as string[],
  };
  // Backend truth for the run-end liveness probe: spawned workers stay live.
  const terminals = new Map<string, TerminalInfo>();
  let waits = 0;
  let childKey = "";
  const send: Send = async (body, type) => {
    await inbox.send(coAgentOrchestratorKey(RUN_ID), {
      from: childKey,
      fromKey: childKey,
      type,
      body,
      taskId: childKey,
    });
  };
  const client: CoAgentClient = {
    spawn: async (params) => {
      calls.spawns += 1;
      calls.spawnNames.push(params.name);
      childKey = `co-agent-${params.name}`.slice(0, 32);
      terminals.set("be-1", { address: "be-1", name: childKey, state: "live" });
      return resultOk<CoAgentHandle>({
        backendId: "be-1",
        terminalName: childKey,
        inboxKey: childKey,
        status: "running",
      });
    },
    message: async () => resultErr("not used"),
    wait: async (_backendId, waitOptions) => {
      waits += 1;
      if (options.waitUntilAbort === true) {
        return resultOk(await waitForAbort(waitOptions?.signal));
      }
      return resultOk(await options.onWait(waits, send));
    },
    close: async (backendId) => {
      calls.closes.push(backendId);
      terminals.delete(backendId);
      await delay(options.cleanupDelayMs);
      return resultOk({ identity: { backendId, status: "killed" }, content: undefined });
    },
    interrupt: async (backendId) => {
      calls.interrupts.push(backendId);
      await delay(options.cleanupDelayMs);
      return resultOk(undefined);
    },
    getTerminal: async (backendId) => {
      const terminal = terminals.get(backendId);
      return terminal === undefined
        ? resultErr(`unknown terminal: ${backendId}`)
        : resultOk(terminal);
    },
    list: async () => resultOk([...terminals.values()]),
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
    purgeInbox: async (key) => {
      calls.purged.push(key);
      await inbox.purge(key);
      return resultOk(undefined);
    },
    resolveStateRoot: async () => inbox.rootDir,
    resolveBackend: () => "herdr",
  };
  return { client, calls };
}

/** Deliver one worker message to the run inbox. */
type Send = (body: string, type: "report" | "steer") => Promise<unknown>;

/** Resolve with an aborted snapshot when the caller's signal fires. */
function waitForAbort(signal: AbortSignal | undefined): Promise<WaitSnapshot> {
  const aborted: WaitSnapshot = {
    kind: "aborted",
    timedOut: false,
    interruptedByUser: false,
    aborted: true,
  };
  if (signal === undefined) return new Promise(() => undefined);
  if (signal.aborted) return Promise.resolve(aborted);
  return new Promise((resolve) => {
    signal.addEventListener("abort", () => resolve(aborted), { once: true });
  });
}

function delay(ms: number | undefined): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms ?? 0));
}

function report(state: string, message: string): string {
  return JSON.stringify({ schema: CO_AGENT_REPORT_SCHEMA, state, message });
}

function idle(): WaitSnapshot {
  return {
    kind: "success",
    timedOut: false,
    interruptedByUser: false,
    state: "live",
    agentStatus: "idle",
  };
}

describe("WorkflowEngine co-agent dispatch", () => {
  it("runs a co-agent node through the runtime without a real backend", async () => {
    const harness = await scriptedClient({
      onWait: async (wait, send) => {
        if (wait === 1) {
          await send(report("working", "reading the diff"), "steer");
          return { kind: "timeout", timedOut: true, interruptedByUser: false };
        }
        await send(report("completed", "diff reviewed"), "report");
        return idle();
      },
    });
    const store = new WorkflowRunStore(await makeStateDatabasePath("pi-workflows-co-agent"));
    const engine = new WorkflowEngine({
      executor: new ScriptedExecutor(),
      store,
      coAgent: { client: harness.client, waitSliceMs: 100 },
    });
    const workflow = defineWorkflow({
      name: "co-agent-run",
      startAt: "review",
      nodes: {
        review: coAgent({
          role: "reviewer",
          skills: ["skills/reviewer"],
          prompt: ({ input }) => `Review ${JSON.stringify(input)}`,
          projectCwd: projectDir,
          reportData: "none",
        }),
      },
      edges: [],
    });

    const result = await engine.run(workflow, { task: "T-1" }, { runId: RUN_ID });

    expect(result.state.status).toBe("completed");
    expect(result.state.steps.map((step) => step.outcome)).toEqual(["ok"]);
    expect(result.state.outputs.review).toMatchObject({
      schema: CO_AGENT_RESULT_SCHEMA,
      state: "completed",
      message: "diff reviewed",
      worker: { backendId: "be-1", terminalName: expect.stringMatching(/^co-agent-/) },
    });
    const progress = (result.state.updates ?? []).filter(
      (update): update is WorkflowUpdateRecord => update.type === "progress",
    );
    expect(progress).toHaveLength(1);
    expect(progress[0]?.key).toBe("co-agent:review");
    expect(progress[0]?.data ?? {}).toMatchObject({ status: "running", phase: "working" });

    // Closed attempts leave the recovery query (that is what keeps resume
    // unblocked); the trace is the audit record.
    expect(store.findCoAgentAttempt(RUN_ID, "review")).toBeUndefined();
    const events = (store.readRun(RUN_ID, { includeTrace: true })?.traceEvents ?? [])
      .filter((event) => event.type.startsWith("co_agent_"))
      .map((event) => event.type);
    expect(events).toEqual([
      "co_agent_launch_requested",
      "co_agent_launched",
      "co_agent_report",
      "co_agent_closed",
    ]);
    expect(harness.calls.spawns).toBe(1);
    expect(harness.calls.interrupts).toHaveLength(1);
    expect(harness.calls.closes).toHaveLength(1);
    // Terminal run with no retained worker: the run inbox is purged.
    expect(harness.calls.purged).toEqual([coAgentOrchestratorKey(RUN_ID)]);
    expect(store.findOpenCoAgentAttempts(RUN_ID)).toEqual([]);
    // The decision is part of the terminal record, not a discarded return value.
    const finished = (store.readRun(RUN_ID, { includeTrace: true })?.traceEvents ?? []).find(
      (event) => event.type === "run_completed",
    );
    expect(finished?.payload).toMatchObject({
      status: "completed",
      coAgentInbox: { schema: "pi-workflows.co-agent-run-cleanup.v1", purged: true, retained: [] },
    });
  });

  it("records a failed co-agent node as a node failure", async () => {
    const harness = await scriptedClient({
      onWait: async () => ({
        kind: "fault",
        timedOut: true,
        interruptedByUser: false,
        error: "worker never answered",
      }),
    });
    const store = new WorkflowRunStore(await makeStateDatabasePath("pi-workflows-co-agent-failed"));
    const engine = new WorkflowEngine({
      executor: new ScriptedExecutor(),
      store,
      coAgent: { client: harness.client, waitSliceMs: 100 },
    });
    const workflow = defineWorkflow({
      name: "co-agent-failure",
      startAt: "review",
      nodes: {
        review: coAgent({
          role: "reviewer",
          prompt: () => "Review",
          projectCwd: projectDir,
          reportData: "none",
        }),
      },
      edges: [],
    });

    const result = await engine.run(workflow, {}, { runId: `${RUN_ID}-failed` });

    expect(result.state.status).toBe("failed");
    const step = result.state.steps.at(-1);
    expect(step?.outcome).toBe("failed");
    expect(step?.error).toMatch(/failed in the backend: worker never answered/);
    expect(store.findCoAgentAttempt(`${RUN_ID}-failed`, "review")).toBeUndefined();
  });
});

/** A single co-agent node workflow, with optional node overrides. */
function oneNodeCoAgentWorkflow(
  name: string,
  overrides: Partial<Parameters<typeof coAgent>[0]> = {},
) {
  return defineWorkflow({
    name,
    startAt: "review",
    nodes: {
      review: coAgent({
        role: "reviewer",
        prompt: () => "Review",
        projectCwd: projectDir,
        ...(overrides.reportSchema === undefined && overrides.reportData === undefined
          ? { reportData: "none" as const }
          : {}),
        ...overrides,
      }),
    },
    edges: [],
  });
}

/** Cancel the run from inside the first worker wait, like a live cancel. */
async function cancelOnWait(_wait: number, _send: Send): Promise<WaitSnapshot> {
  cancelRequest?.();
  return idle();
}

let cancelRequest: (() => void) | undefined;

/** A one-node co-agent workflow whose worker wait cancels the run. */
function cancelWorkflow(name: string, engine: WorkflowEngine) {
  cancelRequest = () => engine.cancel();
  return defineWorkflow({
    name,
    startAt: "review",
    nodes: {
      review: coAgent({
        role: "reviewer",
        prompt: () => "Review",
        projectCwd: projectDir,
        reportData: "none",
      }),
    },
    edges: [],
  });
}

/** Durable trace event types recorded for one run. */
function traceTypes(store: WorkflowRunStore, runId: string): string[] {
  return (store.readRun(runId, { includeTrace: true })?.traceEvents ?? []).map(
    (event) => event.type,
  );
}

/** Poll until `predicate` holds; fail the test after a bounded wait. */
async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("timed out waiting for a condition");
    await delay(50);
  }
}

describe("WorkflowEngine co-agent cleanup", () => {
  it("awaits interrupt, close, and the closed attempt row on node timeout", async () => {
    const cleanupDelayMs = 250;
    const harness = await scriptedClient({
      onWait: async () => idle(),
      waitUntilAbort: true,
      cleanupDelayMs,
    });
    const store = new WorkflowRunStore(
      await makeStateDatabasePath("pi-workflows-co-agent-timeout"),
    );
    const engine = new WorkflowEngine({
      executor: new ScriptedExecutor(),
      store,
      coAgent: { client: harness.client, waitSliceMs: 50 },
    });
    const workflow = defineWorkflow({
      name: "co-agent-timeout",
      startAt: "review",
      nodes: {
        review: coAgent({
          role: "reviewer",
          prompt: () => "Review",
          projectCwd: projectDir,
          reportData: "none",
          timeoutMs: 50,
        }),
      },
      edges: [],
    });
    const runId = `${RUN_ID}-timeout`;

    const result = await engine.run(workflow, {}, { runId });

    expect(result.state.status).toBe("timed_out");
    // The engine joined the runtime's cleanup before going terminal: without
    // the dispatch grace await these assertions race a 250 ms background
    // cleanup and the row would still be open.
    expect(harness.calls.interrupts).toHaveLength(1);
    expect(harness.calls.closes).toHaveLength(1);
    expect(store.findCoAgentAttempt(runId, "review")).toBeUndefined();
    const events = (store.readRun(runId, { includeTrace: true })?.traceEvents ?? [])
      .filter((event) => event.type.startsWith("co_agent_"))
      .map((event) => event.type);
    expect(events).toEqual(["co_agent_launch_requested", "co_agent_launched", "co_agent_closed"]);
  });

  it("waits for a co-agent teardown that outlasts the shell cleanup grace", async () => {
    // interrupt + close each take 1.3 s, so the full teardown needs ~2.6 s:
    // more than the 2 s shell escalation bound, and inside the co-agent grace.
    const harness = await scriptedClient({ onWait: cancelOnWait, cleanupDelayMs: 1_300 });
    const store = new WorkflowRunStore(
      await makeStateDatabasePath("pi-workflows-co-agent-slow-close"),
    );
    let engine: WorkflowEngine | undefined;
    engine = new WorkflowEngine({
      executor: new ScriptedExecutor(),
      store,
      coAgent: { client: harness.client, waitSliceMs: 50 },
    });
    const workflow = cancelWorkflow("co-agent-slow-close", engine);
    const runId = `${RUN_ID}-slow-close`;

    const result = await engine.run(workflow, {}, { runId });

    expect(result.state.status).toBe("cancelled");
    // The run went terminal only after interrupt, close, and the closed row.
    expect(harness.calls.interrupts).toEqual(["be-1"]);
    expect(harness.calls.closes).toEqual(["be-1"]);
    expect(store.findCoAgentAttempt(runId, "review")).toBeUndefined();
    const types = traceTypes(store, runId);
    expect(types).toContain("co_agent_closed");
    expect(types).not.toContain("co_agent_cleanup_incomplete");
  }, 30_000);

  it("records an incomplete cleanup instead of pretending the worker closed", async () => {
    const harness = await scriptedClient({ onWait: cancelOnWait, cleanupDelayMs: 400 });
    const store = new WorkflowRunStore(
      await makeStateDatabasePath("pi-workflows-co-agent-cleanup-grace"),
    );
    let engine: WorkflowEngine | undefined;
    engine = new WorkflowEngine({
      executor: new ScriptedExecutor(),
      store,
      coAgentAbortCleanupGraceMs: 25,
      coAgent: { client: harness.client, waitSliceMs: 50 },
    });
    const workflow = cancelWorkflow("co-agent-cleanup-grace", engine);
    const runId = `${RUN_ID}-cleanup-grace`;

    const result = await engine.run(workflow, {}, { runId });

    expect(result.state.status).toBe("cancelled");
    // The grace expired before the backend teardown finished, so the engine
    // must not claim the worker closed: the row is still open and the durable
    // trace records the incomplete cleanup.
    expect(store.findCoAgentAttempt(runId, "review")).toBeDefined();
    const duringReturn = traceTypes(store, runId);
    expect(duringReturn).toContain("co_agent_cleanup_incomplete");
    expect(duringReturn).not.toContain("co_agent_closed");

    // The teardown still finishes on its own and closes the row; the recorded
    // fact stays as the evidence that it outran the grace.
    await waitFor(() => store.findCoAgentAttempt(runId, "review") === undefined);
    expect(traceTypes(store, runId)).toContain("co_agent_closed");
  }, 30_000);

  it("resumes a parked co-agent attempt as a fresh attempt once its row closed", async () => {
    let engine: WorkflowEngine | undefined;
    const harness = await scriptedClient({
      onWait: async (wait, send) => {
        if (wait === 1) {
          engine?.park();
          return idle();
        }
        await send(report("completed", "resumed work"), "report");
        return idle();
      },
    });
    const store = new WorkflowRunStore(await makeStateDatabasePath("pi-workflows-co-agent-park"));
    engine = new WorkflowEngine({
      executor: new ScriptedExecutor(),
      store,
      coAgent: { client: harness.client, waitSliceMs: 50 },
    });
    const workflow = oneNodeCoAgentWorkflow("co-agent-park");

    const parked = await engine.run(workflow, {}, { runId: RUN_ID });

    expect(parked.state.status).toBe("running");
    // Park's cleanup closed the worker and the row: nothing is left to adopt.
    expect(store.findCoAgentAttempt(RUN_ID, "review")).toBeUndefined();
    const parkedAttemptId = (await store.readRunState(RUN_ID))?.currentAttemptId;
    expect(parkedAttemptId).toBeDefined();

    const resumed = new WorkflowEngine({
      executor: new ScriptedExecutor(),
      store,
      coAgent: { client: harness.client, waitSliceMs: 50 },
    });
    const result = await resumed.resumeRun(workflow, RUN_ID);

    expect(result.state.status).toBe("completed");
    // One worker per attempt, and the fresh attempt gets its own worker name.
    expect(harness.calls.spawns).toBe(2);
    expect(harness.calls.spawnNames).toHaveLength(2);
    expect(harness.calls.spawnNames[1]).not.toBe(harness.calls.spawnNames[0]);
    expect(result.state.steps.at(-1)?.attemptId).not.toBe(parkedAttemptId);
    expect(
      traceTypes(store, RUN_ID).filter((type) => type === "co_agent_launch_requested"),
    ).toHaveLength(2);
  }, 30_000);

  it("replays a closed attempt's accepted report instead of spawning a duplicate", async () => {
    const harness = await scriptedClient({ onWait: async () => idle() });
    const store = new WorkflowRunStore(await makeStateDatabasePath("pi-workflows-co-agent-replay"));
    const workflow = oneNodeCoAgentWorkflow("co-agent-replay", {
      reportSchema: { type: "object" },
    });
    const runId = `${RUN_ID}-replay`;
    const attemptId = "attempt-reported-before-crash";
    const now = new Date().toISOString();
    const state: WorkflowRunState = {
      schema: RUN_STATE_SCHEMA,
      traceSeq: 0,
      runId,
      workflowName: workflow.name,
      startedAt: now,
      updatedAt: now,
      status: "running",
      input: {},
      outputs: {},
      results: {},
      steps: [],
      updates: [],
    };
    await store.initializeRun(workflow, state);
    state.currentNode = "review";
    state.currentAttemptId = attemptId;
    state.currentNodeStartedAt = now;
    await store.commitTransition(
      runId,
      executionTransition(state, {
        scope: "node",
        type: "node_started",
        nodeId: "review",
        attemptId,
        payload: { nodeType: "co-agent" },
      }),
    );
    // The runner died after the report commit and the close, before the step.
    await store.beginCoAgentLaunch(runId, {
      attemptId,
      nodeId: "review",
      terminalName: "co-agent-reported-review",
      orchestratorKey: coAgentOrchestratorKey(runId),
    });
    await store.completeCoAgentLaunch(runId, {
      attemptId,
      backendId: "be-1",
      terminalName: "co-agent-reported-review",
      inboxKey: "co-agent-reported-review",
    });
    await store.recordCoAgentReport(runId, {
      attemptId,
      reportId: "report-1",
      state: "completed",
      message: "already reported",
      data: { ok: 1 },
    });
    await store.closeCoAgentAttempt(runId, { attemptId });

    const result = await new WorkflowEngine({
      executor: new ScriptedExecutor(),
      store,
      coAgent: { client: harness.client, waitSliceMs: 50 },
    }).resumeRun(workflow, runId);

    expect(result.state.status).toBe("completed");
    // The accepted report is the answer: no second worker for work already done.
    expect(harness.calls.spawns).toBe(0);
    expect(result.state.steps.at(-1)?.attemptId).toBe(attemptId);
    expect(result.state.outputs.review).toMatchObject({
      state: "completed",
      message: "already reported",
      data: { ok: 1 },
    });
  }, 30_000);

  it("adopts the open worker of a parked attempt instead of spawning a second one", async () => {
    let engine: WorkflowEngine | undefined;
    const harness = await scriptedClient({
      onWait: async (wait, send) => {
        if (wait === 1) {
          engine?.park();
          return idle();
        }
        await send(report("completed", "adopted work"), "report");
        return idle();
      },
    });
    const store = new WorkflowRunStore(await makeStateDatabasePath("pi-workflows-co-agent-adopt"));
    engine = new WorkflowEngine({
      executor: new ScriptedExecutor(),
      store,
      coAgent: { client: harness.client, waitSliceMs: 50 },
    });
    const workflow = oneNodeCoAgentWorkflow("co-agent-adopt", { workerRetention: "always" });

    const parked = await engine.run(workflow, {}, { runId: RUN_ID });

    expect(parked.state.status).toBe("running");
    // Retention kept the worker, so its row is still open and adoptable.
    expect(store.findCoAgentAttempt(RUN_ID, "review")?.backendId).toBe("be-1");
    const parkedAttemptId = (await store.readRunState(RUN_ID))?.currentAttemptId;

    const resumed = new WorkflowEngine({
      executor: new ScriptedExecutor(),
      store,
      coAgent: { client: harness.client, waitSliceMs: 50 },
    });
    const result = await resumed.resumeRun(workflow, RUN_ID);

    expect(result.state.status).toBe("completed");
    // Adoption, not a relaunch: the same worker, the same attempt.
    expect(harness.calls.spawns).toBe(1);
    expect(harness.calls.interrupts).toEqual([]);
    expect(result.state.steps.at(-1)?.attemptId).toBe(parkedAttemptId);
    expect(
      traceTypes(store, RUN_ID).filter((type) => type === "co_agent_launch_requested"),
    ).toHaveLength(1);
  }, 30_000);

  it("keeps the run inbox and the row when a worker is retained", async () => {
    const harness = await scriptedClient({
      onWait: async (_wait, send) => {
        await send(report("completed", "kept for inspection"), "report");
        return idle();
      },
    });
    const store = new WorkflowRunStore(
      await makeStateDatabasePath("pi-workflows-co-agent-retained"),
    );
    const engine = new WorkflowEngine({
      executor: new ScriptedExecutor(),
      store,
      coAgent: { client: harness.client, waitSliceMs: 50 },
    });
    const workflow = defineWorkflow({
      name: "co-agent-retained",
      startAt: "review",
      nodes: {
        review: coAgent({
          role: "reviewer",
          prompt: () => "Review",
          projectCwd: projectDir,
          reportData: "none",
          workerRetention: "always",
        }),
      },
      edges: [],
    });
    // The dispatch harness sends reports to the module run key, so reuse it.
    const runId = RUN_ID;

    const result = await engine.run(workflow, {}, { runId });

    expect(result.state.status).toBe("completed");
    expect(harness.calls.closes).toEqual([]);
    // A retained worker can still report, so its mailbox and row survive the
    // terminal run; the operator decides when to clean up.
    expect(harness.calls.purged).toEqual([]);
    expect(store.findOpenCoAgentAttempts(runId).map((row) => row.nodeId)).toEqual(["review"]);
    // A retained worker blocks the purge visibly: the terminal event names it.
    const finished = (store.readRun(runId, { includeTrace: true })?.traceEvents ?? []).find(
      (event) => event.type === "run_completed",
    );
    const cleanup = finished?.payload.coAgentInbox as
      | { purged: boolean; retained: string[] }
      | undefined;
    expect(cleanup?.purged).toBe(false);
    // "node:attempt:terminal:backend" names exactly which worker blocked it.
    expect(cleanup?.retained).toEqual([
      expect.stringMatching(/^review:[0-9a-f-]+:co-agent-[0-9a-f]{8}-review:be-1$/),
    ]);
  });
});
