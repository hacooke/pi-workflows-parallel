import type { CoAgentHandle, InboxStore, TerminalInfo, WaitSnapshot } from "@hacooke/pi-co-agent";
import { describe, expect, it } from "vitest";
import type { CoAgentClient } from "../src/workflows/co-agent/client.js";
import { coAgentOrchestratorKey } from "../src/workflows/co-agent/naming.js";
import { coAgent, defineWorkflow } from "../src/workflows/definition.js";
import { WorkflowEngine } from "../src/workflows/engine.js";
import { WorkflowRunStore } from "../src/workflows/store.js";
import {
  CO_AGENT_REPORT_SCHEMA,
  CO_AGENT_RESULT_SCHEMA,
  type WorkflowUpdateRecord,
} from "../src/workflows/types.js";
import { createTestInboxStore, resultErr, resultOk } from "./co-agent-helpers.js";
import { makeStateDatabasePath, ScriptedExecutor } from "./helpers.js";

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
          skills: ["reviewer"],
          prompt: ({ input }) => `Review ${JSON.stringify(input)}`,
          projectCwd: "/repo",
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
        review: coAgent({ role: "reviewer", prompt: () => "Review", projectCwd: "/repo" }),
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
          projectCwd: "/repo",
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
          projectCwd: "/repo",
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
