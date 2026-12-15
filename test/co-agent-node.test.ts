import { describe, expect, it } from "vitest";
import { stripAnsi } from "../src/render/ansi.js";
import { renderGraphLines } from "../src/render/graph-render.js";
import { canonicalJson } from "../src/state/json.js";
import { compileWorkflowDefinition } from "../src/workflows/composition.js";
import { coAgent, compute, defineWorkflow, includeWorkflow } from "../src/workflows/definition.js";
import { WorkflowEngine } from "../src/workflows/engine.js";
import {
  RUN_STATE_SCHEMA,
  createDefinitionSnapshot,
  WorkflowRunStore,
} from "../src/workflows/store.js";
import { executionTransition } from "../src/workflows/transitions.js";
import type {
  CoAgentNodeDefinition,
  WorkflowNodeContext,
  CoAgentNodeResult,
  CoAgentReport,
  WorkflowDefinitionSnapshot,
  WorkflowRunState,
} from "../src/workflows/types.js";
import {
  CO_AGENT_NON_TERMINAL_REPORT_STATES,
  CO_AGENT_REPORT_SCHEMA,
  CO_AGENT_REPORT_STATES,
  CO_AGENT_RESULT_SCHEMA,
  CO_AGENT_TERMINAL_REPORT_STATES,
  isCoAgentTerminalReportState,
} from "../src/workflows/types.js";
import { createFailingClient } from "./co-agent-helpers.js";
import { makeStateDatabasePath, makeTempDir, ScriptedExecutor } from "./helpers.js";

function childWithCoAgent() {
  return defineWorkflow({
    name: "co-agent-child",
    startAt: "review",
    exits: { done: { from: "review", validate: (value: unknown) => value } },
    nodes: {
      review: coAgent({
        role: "reviewer",
        sessionKey: "review",
        skills: ["reviewer"],
        prompt: ({ input }) => `Review ${JSON.stringify(input)}`,
        projectCwd: "/repo",
        allowedTools: ["read", "bash"],
        model: "openai/gpt-5",
        thinking: "high",
        timeoutMs: 120_000,
        reportSchema: { type: "object" },
        validate: (data) => data,
        onMissingReport: "remind",
        maxReportReminders: 2,
        workerRetention: "on-failure",
        recovery: "idempotent",
        backendOptions: { worker: { bare: true } },
      }),
    },
    edges: [],
  });
}

function parentOf(child: ReturnType<typeof childWithCoAgent>) {
  return defineWorkflow({
    name: "co-agent-parent",
    startAt: "start",
    nodes: { start: compute({ run: () => ({ task: "review" }) }) },
    includes: { child: includeWorkflow(child) },
    edges: [{ from: "start", to: "child" }],
  });
}

describe("co-agent node composition", () => {
  it("carries the whole contract through an include mount", () => {
    const child = childWithCoAgent();
    const compiled = compileWorkflowDefinition(parentOf(child));
    const mounted = compiled.nodes["child/review"] as CoAgentNodeDefinition;
    expect(mounted.nodeType).toBe("co-agent");
    expect(mounted.role).toBe("reviewer");
    expect(mounted.sessionKey).toBe("review");
    expect(mounted.skills).toEqual(["reviewer"]);
    expect(mounted.projectCwd).toBe("/repo");
    expect(mounted.allowedTools).toEqual(["read", "bash"]);
    expect(mounted.model).toBe("openai/gpt-5");
    expect(mounted.thinking).toBe("high");
    expect(mounted.timeoutMs).toBe(120_000);
    expect(mounted.onMissingReport).toBe("remind");
    expect(mounted.maxReportReminders).toBe(2);
    expect(mounted.workerRetention).toBe("on-failure");
    expect(mounted.recovery).toBe("idempotent");
    expect(mounted.backendOptions).toEqual({ worker: { bare: true } });
    expect(mounted.prompt).toBeTypeOf("function");
    expect(mounted.validate).toBeTypeOf("function");
  });

  it("copies mutable contract values instead of aliasing the child", () => {
    const child = childWithCoAgent();
    const compiled = compileWorkflowDefinition(parentOf(child));
    const authored = child.nodes.review as CoAgentNodeDefinition;
    authored.allowedTools?.push("write");
    authored.skills?.push("extra");
    if (authored.backendOptions) authored.backendOptions.other = { socket: "x" };
    const nested = authored.backendOptions?.worker as { bare: boolean; extra?: string };
    nested.extra = "nested";
    const mounted = compiled.nodes["child/review"] as CoAgentNodeDefinition;
    expect(mounted.allowedTools).toEqual(["read", "bash"]);
    expect(mounted.skills).toEqual(["reviewer"]);
    expect(mounted.backendOptions).toEqual({ worker: { bare: true } });
  });

  it("projects the co-agent contract into the definition snapshot", () => {
    const compiled = compileWorkflowDefinition(parentOf(childWithCoAgent()));
    const snapshot = createDefinitionSnapshot(compiled);
    expect(snapshot.nodes["child/review"]).toEqual({
      nodeType: "co-agent",
      mountPath: ["child"],
      localNodeId: "review",
      timeoutMs: 120_000,
      role: "reviewer",
      sessionKey: "review",
      projectCwd: "/repo",
      skills: ["reviewer"],
      reportSchema: { type: "object" },
      allowedTools: ["read", "bash"],
      model: "openai/gpt-5",
      thinking: "high",
      workerRetention: "on-failure",
      recovery: "idempotent",
      onMissingReport: "remind",
      maxReportReminders: 2,
    });
  });

  it("rejects an invalid persistent sessionKey at definition time", () => {
    for (const sessionKey of ["", ".", "..", "a/b", "has space"]) {
      expect(() =>
        coAgent({
          role: "reviewer",
          sessionKey,
          prompt: () => "review",
          projectCwd: "/repo",
          reportData: "none",
        }),
      ).toThrow(/sessionKey/u);
    }
  });

  it("reports a clear compose error for non-clonable backendOptions", () => {
    const child = childWithCoAgent();
    // Bypass `coAgent()` validation the way a hand-edited definition can.
    (child.nodes.review as CoAgentNodeDefinition).backendOptions = {
      worker: () => undefined,
    };
    expect(() => compileWorkflowDefinition(parentOf(child))).toThrow(
      /Cannot compose co-agent backendOptions/,
    );
  });

  it("marks a dynamic projectCwd in the snapshot and omits the path", () => {
    const resolveProjectCwd = () => "/repo";
    const workflow = defineWorkflow({
      name: "co-agent-dynamic-project",
      startAt: "review",
      nodes: {
        review: coAgent({
          role: "reviewer",
          prompt: () => "review",
          projectCwd: resolveProjectCwd,
          reportData: "none",
        }),
      },
      edges: [],
    });
    const snapshot = createDefinitionSnapshot(workflow);
    expect(snapshot.nodes.review).toEqual({
      nodeType: "co-agent",
      role: "reviewer",
      projectCwdDynamic: true,
      reportSchema: null,
    });
    // Definition digests hash this snapshot, so it must stay plain JSON with no
    // path, no function, and a stable key order.
    expect(canonicalJson(snapshot)).not.toContain('"projectCwd":');
  });

  it("marks a dynamic model in the snapshot and omits the value", () => {
    const resolveModel = () => "openai/gpt-5";
    const workflow = defineWorkflow({
      name: "co-agent-dynamic-model",
      startAt: "review",
      nodes: {
        review: coAgent({
          role: "reviewer",
          prompt: () => "review",
          projectCwd: "/repo",
          model: resolveModel,
          reportData: "none",
        }),
      },
      edges: [],
    });
    const snapshot = createDefinitionSnapshot(workflow);
    expect(snapshot.nodes.review).toEqual({
      nodeType: "co-agent",
      role: "reviewer",
      projectCwd: "/repo",
      modelDynamic: true,
      reportSchema: null,
    });
    // A model derived from a run input is never pinned durably: the snapshot
    // stays JSON-stable and the same definition digests the same.
    expect(canonicalJson(snapshot)).not.toContain('"model":');
  });

  it("projects a model resolver through the include scope", async () => {
    const child = defineWorkflow({
      name: "co-agent-dynamic-model-child",
      startAt: "review",
      exits: { done: { from: "review", validate: (value: unknown) => value } },
      nodes: {
        review: coAgent({
          role: "reviewer",
          prompt: () => "Review",
          projectCwd: "/repo",
          model: (context) => (context.input as { model: string }).model,
          reportData: "none",
        }),
      },
      edges: [],
    });
    const parent = defineWorkflow({
      name: "co-agent-dynamic-model-parent",
      startAt: "start",
      nodes: { start: compute({ run: () => ({ model: "deepseek/deepseek-v4-flash" }) }) },
      includes: { child: includeWorkflow(child) },
      edges: [{ from: "start", to: "child" }],
    });
    const compiled = compileWorkflowDefinition(parent);
    const mounted = compiled.nodes["child/review"] as CoAgentNodeDefinition;
    expect(typeof mounted.model).toBe("function");
    const resolve = mounted.model as (
      context: WorkflowNodeContext,
    ) => string | undefined | Promise<string | undefined>;
    const state = {
      schema: RUN_STATE_SCHEMA,
      traceSeq: 1,
      runId: "run-dynamic-model",
      workflowName: parent.name,
      startedAt: "2026-12-07T00:00:00.000Z",
      updatedAt: "2026-12-07T00:00:00.000Z",
      status: "running",
      input: {},
      outputs: {},
      results: {},
      steps: [
        {
          attemptId: "attempt-entry",
          nodeId: "child",
          nodeType: "compute",
          outcome: "ok",
          startedAt: "2026-12-07T00:00:00.000Z",
          finishedAt: "2026-12-07T00:00:00.000Z",
          prompt: null,
          output: {
            schema: "pi-workflows.include-entry.v1",
            input: { model: "deepseek/deepseek-v4-flash" },
          },
        },
      ],
    } as unknown as WorkflowRunState;
    const context: WorkflowNodeContext = {
      input: { model: "openai/gpt-5.6-luna" },
      outputs: {},
      results: {},
      state,
      signal: new AbortController().signal,
    };
    // The mounted resolver reads the included workflow's own input, never the
    // parent's, exactly like `projectCwd` and `prompt`.
    expect(await resolve(context)).toBe("deepseek/deepseek-v4-flash");
  });

  it("projects a projectCwd resolver through the include scope", async () => {
    const child = defineWorkflow({
      name: "co-agent-dynamic-child",
      startAt: "review",
      exits: { done: { from: "review", validate: (value: unknown) => value } },
      nodes: {
        review: coAgent({
          role: "reviewer",
          prompt: () => "Review",
          projectCwd: (context) => (context.input as { dir: string }).dir,
          reportData: "none",
        }),
      },
      edges: [],
    });
    const parent = defineWorkflow({
      name: "co-agent-dynamic-parent",
      startAt: "start",
      nodes: { start: compute({ run: () => ({ dir: "/child/dir" }) }) },
      includes: { child: includeWorkflow(child) },
      edges: [{ from: "start", to: "child" }],
    });
    const compiled = compileWorkflowDefinition(parent);
    const mounted = compiled.nodes["child/review"] as CoAgentNodeDefinition;
    expect(typeof mounted.projectCwd).toBe("function");
    const resolve = mounted.projectCwd as (
      context: WorkflowNodeContext,
    ) => string | Promise<string>;
    const state = {
      schema: RUN_STATE_SCHEMA,
      traceSeq: 1,
      runId: "run-dynamic-project",
      workflowName: parent.name,
      startedAt: "2026-12-07T00:00:00.000Z",
      updatedAt: "2026-12-07T00:00:00.000Z",
      status: "running",
      input: {},
      outputs: {},
      results: {},
      steps: [
        {
          attemptId: "attempt-entry",
          nodeId: "child",
          nodeType: "compute",
          outcome: "ok",
          startedAt: "2026-12-07T00:00:00.000Z",
          finishedAt: "2026-12-07T00:00:00.000Z",
          prompt: null,
          output: { schema: "pi-workflows.include-entry.v1", input: { dir: "/mapped/dir" } },
        },
      ],
    } as unknown as WorkflowRunState;
    const context: WorkflowNodeContext = {
      input: { dir: "/parent/dir" },
      outputs: {},
      results: {},
      state,
      signal: new AbortController().signal,
    };
    expect(await resolve(context)).toBe("/mapped/dir");
  });

  it("keeps spawn-only and resolver values out of the snapshot", () => {
    const workflow = defineWorkflow({
      name: "co-agent-snapshot-minimal",
      startAt: "review",
      nodes: {
        review: coAgent({
          role: "reviewer",
          prompt: () => "review",
          projectCwd: "/repo",
          reportData: "none",
          timeoutMs: () => 1_000,
          backendOptions: { worker: { bare: true } },
        }),
      },
      edges: [],
    });
    const snapshot = createDefinitionSnapshot(workflow);
    expect(snapshot.nodes.review).toEqual({
      nodeType: "co-agent",
      role: "reviewer",
      projectCwd: "/repo",
      reportSchema: null,
    });
  });

  it("omits an unauthored role and keeps every skill path separate", () => {
    const workflow = defineWorkflow({
      name: "co-agent-no-role",
      startAt: "review",
      nodes: {
        review: coAgent({
          prompt: () => "review",
          projectCwd: "/repo",
          skills: ["skills/a", "skills/b"],
          reportData: "none",
        }),
      },
      edges: [],
    });
    const snapshot = createDefinitionSnapshot(workflow);
    const review = snapshot.nodes.review;
    expect(review).not.toHaveProperty("role");
    expect(review?.skills).toEqual(["skills/a", "skills/b"]);
    expect(review?.reportSchema).toBeNull();
  });
});

describe("co-agent durable contract", () => {
  it("exports the report and result schema ids and states", () => {
    expect(CO_AGENT_REPORT_SCHEMA).toBe("pi-workflows.co-agent-report.v1");
    expect(CO_AGENT_RESULT_SCHEMA).toBe("pi-workflows.co-agent-result.v1");
    expect(
      [...CO_AGENT_TERMINAL_REPORT_STATES, ...CO_AGENT_NON_TERMINAL_REPORT_STATES].sort(),
    ).toEqual([...CO_AGENT_REPORT_STATES].sort());
    for (const state of CO_AGENT_TERMINAL_REPORT_STATES) {
      expect(isCoAgentTerminalReportState(state)).toBe(true);
    }
    for (const state of CO_AGENT_NON_TERMINAL_REPORT_STATES) {
      expect(isCoAgentTerminalReportState(state)).toBe(false);
    }
    const progress: CoAgentReport = { schema: CO_AGENT_REPORT_SCHEMA, state: "working" };
    const terminal: CoAgentReport = {
      schema: CO_AGENT_REPORT_SCHEMA,
      state: "completed",
      message: "done",
      data: { ok: true },
    };
    const result: CoAgentNodeResult = {
      schema: CO_AGENT_RESULT_SCHEMA,
      state: "completed",
      message: "done",
      worker: { backendId: "herdr", terminalName: "co-agent-1" },
    };
    expect(progress.message).toBeUndefined();
    expect(terminal.message).toBe("done");
    expect(result.worker.terminalName).toBe("co-agent-1");
  });
});

describe("co-agent node rendering", () => {
  it("renders the co-agent badge and glyph", () => {
    const snapshot: WorkflowDefinitionSnapshot = {
      schema: "pi-workflows.definition-snapshot.v1",
      name: "co-agent-view",
      startAt: "review",
      nodes: { review: { nodeType: "co-agent" } },
      edges: [],
    };
    const text = renderGraphLines(
      {
        state: {
          schema: "pi-workflows.run-state.v1",
          traceSeq: 1,
          runId: "run-co-agent",
          workflowName: snapshot.name,
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          status: "running",
          input: {},
          outputs: {},
          results: {},
          steps: [],
        },
        snapshot,
      },
      -1,
      new Date(),
      { nodeStyle: "box" },
    )
      .map(stripAnsi)
      .join("\n");
    expect(text).toContain("◉ co-agent");
    expect(text).toContain("· queued");
  });
});

describe("co-agent node execution", () => {
  it("fails the node when the co-agent transport cannot spawn", async () => {
    const store = new WorkflowRunStore(await makeStateDatabasePath("co-agent-runtime"));
    try {
      const projectCwd = await makeTempDir("co-agent-runtime-project");
      const engine = new WorkflowEngine({
        store,
        executor: new ScriptedExecutor(),
        coAgent: { client: createFailingClient("backend is down") },
      });
      const workflow = defineWorkflow({
        name: "co-agent-runtime",
        startAt: "review",
        nodes: {
          review: coAgent({
            role: "reviewer",
            prompt: () => "Review",
            // A static worker directory must exist before any run row is
            // created, so this fixture uses a real one.
            projectCwd,
            reportData: "none",
          }),
        },
        edges: [],
      });
      const { runId, state } = await engine.run(workflow, {});
      expect(state.status).toBe("failed");
      expect(state.error).toMatch(/ensure inbox failed: backend is down/);
      expect(state.steps[0]?.nodeType).toBe("co-agent");
      expect(state.steps[0]?.outcome).toBe("failed");
      // The run inbox is created before any launch intent: a transport that
      // cannot even provide a mailbox never records a possible worker.
      const events = (store.readRun(runId, { includeTrace: true })?.traceEvents ?? [])
        .filter((event) => event.type.startsWith("co_agent_"))
        .map((event) => event.type);
      expect(events).toEqual([]);
      expect(store.findCoAgentAttempt(runId, "review")).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it("keeps a parked co-agent attempt id on resume", async () => {
    const store = new WorkflowRunStore(await makeStateDatabasePath("co-agent-resume"));
    try {
      const projectCwd = await makeTempDir("co-agent-resume-project");
      const workflow = defineWorkflow({
        name: "co-agent-resume",
        startAt: "review",
        nodes: {
          review: coAgent({
            role: "reviewer",
            prompt: () => "Review",
            projectCwd,
            reportData: "none",
          }),
        },
        edges: [],
      });
      const runId = "run-co-agent-resume";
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
      state.currentAttemptId = "attempt-co-agent";
      state.currentNodeStartedAt = now;
      await store.commitTransition(
        runId,
        executionTransition(state, {
          scope: "node",
          type: "node_started",
          nodeId: "review",
          attemptId: "attempt-co-agent",
          payload: { nodeType: "co-agent" },
        }),
      );
      const result = await new WorkflowEngine({
        store,
        executor: new ScriptedExecutor(),
        coAgent: { client: createFailingClient("backend is down") },
      }).resumeRun(workflow, runId);
      expect(result.state.status).toBe("failed");
      const events = store.readRun(runId, { includeTrace: true })?.traceEvents ?? [];
      expect(events.find((event) => event.type === "run_resumed")?.payload).toMatchObject({
        resumeAt: "review",
        resumedAttemptId: "attempt-co-agent",
      });
    } finally {
      store.close();
    }
  });
});
