import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BUILD_REPORT_SCHEMA,
  firstLine,
  parseBuildAccepted,
  parseBuildAuthority,
  parseBuildCommit,
  parseBuildImplementation,
  parseBuildInput,
  parseBuildPlan,
  parseBuildReview,
  parseBuildStopped,
  parseBuildVerification,
  type BuildAccepted,
  type BuildReview,
} from "../src/builtins/build-contract.js";
import buildWorkflow from "../src/builtins/build.workflow.js";
import { builtinWorkflowCatalog } from "../src/builtins/catalog.js";
import { BUILTIN_WORKFLOW_METADATA } from "../src/builtins/metadata.js";
import type { CoAgentClient } from "../src/workflows/co-agent/client.js";
import { WorkflowEngine } from "../src/workflows/engine.js";
import { validateWorkflowDefinition } from "../src/workflows/graph.js";
import { HumanDecisionStore } from "../src/workflows/human-decision.js";
import { WorkflowRunStore } from "../src/workflows/store.js";
import {
  CO_AGENT_RESULT_SCHEMA,
  type ActionNodeDefinition,
  type CoAgentNodeDefinition,
  type CoAgentNodeResult,
  type ComputeNodeDefinition,
  type WorkflowActionContext,
  type WorkflowNodeContext,
  type WorkflowRunState,
  type WorkflowStepRecord,
} from "../src/workflows/types.js";
import { humanRequest, submitCheckpoint } from "./checkpoint-helpers.js";
import { createScenarioClient, type ScenarioWorkerAction } from "./co-agent-helpers.js";
import { makeStateDatabasePath, makeTempDir, ScriptedExecutor } from "./helpers.js";

const root = path.resolve(import.meta.dirname, "..");

function context(overrides: Partial<WorkflowNodeContext> = {}): WorkflowNodeContext {
  return {
    input: undefined,
    outputs: {},
    results: {},
    state: {} as WorkflowRunState,
    signal: new AbortController().signal,
    ...overrides,
  };
}

function step(nodeId: string, outcome: WorkflowStepRecord["outcome"] = "ok"): WorkflowStepRecord {
  return {
    attemptId: `attempt-${nodeId}-${Math.random()}`,
    nodeId,
    nodeType: "compute",
    outcome,
    startedAt: "2026-12-12T00:00:00.000Z",
    finishedAt: "2026-12-12T00:00:01.000Z",
    prompt: null,
    output: undefined,
  };
}

function report(data: unknown): CoAgentNodeResult {
  return {
    schema: CO_AGENT_RESULT_SCHEMA,
    state: "completed",
    message: "worker completed",
    data,
    worker: { backendId: "be-1", terminalName: "co-agent-1" },
  };
}

const plan = {
  summary: "Reject the empty value",
  steps: ["Read the parser", "Reject the empty value", "Add a focused test"],
  files: ["src/parser.ts", "test/parser.test.ts"],
  tests: ["npm test -- parser"],
  risks: ["Another caller passes an empty value"],
};

const implementation = {
  summary: "Rejected the empty value and covered it with one test",
  changedFiles: ["src/parser.ts", "test/parser.test.ts"],
  notes: ["npm test -- parser passed"],
};

const verification = {
  passed: true,
  commands: [{ command: "npm test -- parser", exitCode: 0, summary: "parser tests passed" }],
  notes: [],
};

const review: BuildReview = {
  verdict: "approve",
  summary: "The change is focused and tested",
  findings: [],
};

function acceptedReport(overrides: Partial<BuildAccepted> = {}): BuildAccepted {
  return {
    schema: BUILD_REPORT_SCHEMA,
    status: "accepted",
    task: "Reject the empty value",
    projectCwd: "/absolute/path/to/repository",
    baseBranch: "main",
    scope: "Only the parser and its test",
    authority: parseBuildAuthority(undefined),
    plan,
    implementation,
    verification,
    review,
    decision: { choice: "accept", provenance: "human" },
    commit: { committed: false, adopted: false, reason: "authority.commit is false" },
    rounds: { plan: 1, implement: 1, verify: 1, review: 1 },
    ...overrides,
  };
}

describe("built-in build registration", () => {
  it("is a discoverable built-in at revision 1 with one metadata entry", () => {
    expect(builtinWorkflowCatalog.get("build")).toMatchObject({
      id: "build",
      revision: "1",
      discoverable: true,
    });
    expect(builtinWorkflowCatalog.get("build")?.definition).toBe(buildWorkflow);
    expect(BUILTIN_WORKFLOW_METADATA).toContainEqual({ id: "build", revision: "1" });
  });

  it("validates its graph and uses no group, swarm, or fan-out node", () => {
    expect(() => validateWorkflowDefinition(buildWorkflow)).not.toThrow();
    expect(new Set(Object.values(buildWorkflow.nodes).map((node) => node.nodeType))).toEqual(
      new Set(["co-agent", "compute", "checkpoint", "action"]),
    );
    expect(buildWorkflow.name).toBe("build");
    expect(buildWorkflow.exits).toHaveProperty("accepted");
    expect(buildWorkflow.exits).toHaveProperty("stopped");
  });

  it("runs every worker in the same dynamic project directory with a report schema", () => {
    const directory = "/absolute/path/to/repository";
    for (const nodeId of ["plan", "implement", "verify", "review"]) {
      const node = buildWorkflow.nodes[nodeId] as CoAgentNodeDefinition;
      expect(node.nodeType, nodeId).toBe("co-agent");
      expect(typeof node.projectCwd, nodeId).toBe("function");
      expect(node.reportSchema, nodeId).toBeDefined();
      expect(node.validate, nodeId).toBeDefined();
      expect(node.workerRetention, nodeId).toBe("on-failure");
      expect(node.skills, nodeId).toBeUndefined();
      const resolve = node.projectCwd as (context: WorkflowNodeContext) => string;
      expect(resolve(context({ input: { projectCwd: directory } }))).toBe(directory);
    }
    const implement = buildWorkflow.nodes.implement as CoAgentNodeDefinition;
    expect(implement.allowedTools).toEqual(["read", "write", "edit", "bash", "grep", "find", "ls"]);
    const verify = buildWorkflow.nodes.verify as CoAgentNodeDefinition;
    expect(verify.allowedTools).not.toContain("write");
    expect(verify.allowedTools).not.toContain("edit");
    const reviewer = buildWorkflow.nodes.review as CoAgentNodeDefinition;
    expect(reviewer.allowedTools).not.toContain("write");
    expect(reviewer.onMissingReport).toBe("fail");
  });
});

describe("build input", () => {
  it("applies safe defaults and rejects every unsupported authority", async () => {
    const directory = await makeTempDir("build-input");
    const parsed = parseBuildInput({
      task: "  Reject the empty value.  ",
      projectCwd: directory,
      baseBranch: "main",
      scope: "Only src/parser.ts and test/parser.test.ts",
    });
    expect(parsed).toEqual({
      task: "Reject the empty value.",
      projectCwd: directory,
      baseBranch: "main",
      scope: "Only src/parser.ts and test/parser.test.ts",
      authority: {
        commit: false,
        push: false,
        openPullRequest: false,
        merge: false,
        release: false,
        deploy: false,
      },
      requirePlanApproval: true,
      maxRepairRounds: 2,
      nodeTimeoutMinutes: 30,
    });
    expect(parseBuildAuthority({ commit: true }).commit).toBe(true);
    for (const field of ["push", "openPullRequest", "merge", "release", "deploy"] as const) {
      expect(() => parseBuildAuthority({ [field]: true })).toThrow(/build v1 does not/u);
    }
    expect(() => parseBuildAuthority({ commit: "yes" })).toThrow(/must be a boolean/u);
    expect(() => parseBuildAuthority({ unknown: true })).toThrow(/does not accept unknown/u);
  });

  it("rejects a relative or missing directory and unknown input fields", async () => {
    const directory = await makeTempDir("build-input-dir");
    const base = {
      task: "Do the work",
      projectCwd: directory,
      baseBranch: "main",
      scope: "One file",
    };
    expect(() => parseBuildInput({ ...base, projectCwd: "relative/path" })).toThrow(
      /must be an absolute path/u,
    );
    expect(() => parseBuildInput({ ...base, projectCwd: `${directory}/missing` })).toThrow(
      /does not exist/u,
    );
    expect(() => parseBuildInput({ ...base, projectCwd: `${directory}/../x` })).toThrow(
      /'\.\.' segment/u,
    );
    expect(() => parseBuildInput({ ...base, extra: true })).toThrow(/does not accept extra/u);
    expect(() => parseBuildInput({ ...base, baseBranch: " " })).toThrow(
      /baseBranch must be a non-empty string/u,
    );
    expect(() => parseBuildInput({ ...base, maxRepairRounds: 6 })).toThrow(/from 0 through 5/u);
    expect(() => parseBuildInput({ ...base, nodeTimeoutMinutes: 0 })).toThrow(
      /from 1 through 480/u,
    );
    expect(() => parseBuildInput({ ...base, requirePlanApproval: "yes" })).toThrow(
      /must be a boolean/u,
    );
  });

  it("normalizes the first line for titles and commit subjects", () => {
    expect(firstLine("\n  Fix the parser  \nsecond line")).toBe("Fix the parser");
    expect(firstLine("   ")).toBe("");
  });
});

describe("build worker report contracts", () => {
  it("accepts complete plan, implementation, verification, and review data", () => {
    expect(parseBuildPlan(plan)).toEqual(plan);
    expect(parseBuildImplementation(implementation)).toEqual(implementation);
    expect(parseBuildVerification(verification)).toEqual(verification);
    expect(parseBuildReview(review)).toEqual(review);
  });

  it("rejects shapes and contradictions the workflow would otherwise trust", () => {
    expect(() => parseBuildPlan({ ...plan, steps: [] })).toThrow(/at least one step/u);
    expect(() => parseBuildPlan({ ...plan, extra: true })).toThrow(/does not accept extra/u);
    expect(() =>
      parseBuildImplementation({ ...implementation, changedFiles: ["../escape"] }),
    ).toThrow(/'\.\.' segment/u);
    expect(() =>
      parseBuildImplementation({ ...implementation, changedFiles: ["/absolute/file"] }),
    ).toThrow(/must be relative/u);
    expect(() => parseBuildVerification({ passed: true, commands: [], notes: [] })).toThrow(
      /cannot pass without at least one command/u,
    );
    expect(() =>
      parseBuildVerification({
        passed: true,
        commands: [{ command: "npm test", exitCode: 1, summary: "failed" }],
        notes: [],
      }),
    ).toThrow(/cannot pass while/u);
    expect(() =>
      parseBuildReview({
        verdict: "approve",
        summary: "looks fine",
        findings: [{ path: "src/a.ts", severity: "error", summary: "broken" }],
      }),
    ).toThrow(/cannot approve/u);
    expect(() => parseBuildReview({ ...review, verdict: "merge" })).toThrow(
      /verdict must be one of/u,
    );
    expect(() =>
      parseBuildReview({ verdict: "changes_requested", summary: "Fix it", findings: [] }),
    ).toThrow(/requires at least one finding/u);
  });

  it("validates the accepted and stopped run results", () => {
    expect(parseBuildAccepted(acceptedReport())).toEqual(acceptedReport());
    expect(() => parseBuildAccepted({ ...acceptedReport(), status: "stopped" })).toThrow(
      /status must be accepted/u,
    );
    expect(() =>
      parseBuildAccepted({
        ...acceptedReport(),
        commit: { committed: true, adopted: false },
      }),
    ).toThrow(/requires a revision/u);
    expect(() => parseBuildCommit({ committed: false, adopted: false })).toThrow(
      /requires a reason/u,
    );

    const stopped = {
      schema: BUILD_REPORT_SCHEMA,
      status: "stopped",
      reason: "plan-stopped",
      task: "Reject the empty value",
      projectCwd: "/absolute/path/to/repository",
      baseBranch: "main",
      scope: "One file",
      authority: parseBuildAuthority(undefined),
      plan,
      decision: { choice: "stop", provenance: "human" },
      rounds: { plan: 1, implement: 0, verify: 0, review: 0 },
    };
    expect(parseBuildStopped(stopped)).toEqual(stopped);
    expect(() => parseBuildStopped({ ...stopped, reason: "gave-up" })).toThrow(
      /plan-stopped or review-stopped/u,
    );
  });
});

describe("build routing and worker prompts", () => {
  const input = {
    task: "Reject the empty value",
    projectCwd: "/absolute/path/to/repository",
    baseBranch: "main",
    scope: "Only the parser and its test",
    authority: parseBuildAuthority(undefined),
    requirePlanApproval: true,
    maxRepairRounds: 2,
    nodeTimeoutMinutes: 30,
  };

  function routeNode(nodeId: string): ComputeNodeDefinition {
    return buildWorkflow.nodes[nodeId] as ComputeNodeDefinition;
  }

  it("routes the optional plan gate and the commit authority", () => {
    expect(routeNode("routePlan").run(context({ input }))).toEqual({ route: "human" });
    expect(
      routeNode("routePlan").run(context({ input: { ...input, requirePlanApproval: false } })),
    ).toEqual({ route: "implement" });
    expect(routeNode("routeCommit").run(context({ input }))).toEqual({ route: "skip" });
    expect(
      routeNode("routeCommit").run(
        context({ input: { ...input, authority: { ...input.authority, commit: true } } }),
      ),
    ).toEqual({ route: "commit" });
  });

  it("routes passing verification to review and failing verification to repair or a blocker", () => {
    const base = context({
      input,
      outputs: { verify: report(verification) },
      state: { steps: [step("verify")] } as WorkflowRunState,
    });
    expect(routeNode("routeVerification").run(base)).toEqual({ route: "review" });

    const failing = {
      passed: false,
      commands: [{ command: "npm test", exitCode: 1, summary: "one failing test" }],
      notes: [],
    };
    expect(
      routeNode("routeVerification").run({
        ...base,
        outputs: { verify: report(failing) },
      }),
    ).toEqual({ route: "repair" });
    expect(
      routeNode("routeVerification").run({
        ...base,
        outputs: { verify: report(failing) },
        state: { steps: [step("verify"), step("verify"), step("verify")] } as WorkflowRunState,
      }),
    ).toEqual({ route: "blocked" });
    expect(() => routeNode("routeVerification").run({ ...base, outputs: {} })).toThrow(
      /no verification output/u,
    );
  });

  it("routes review approval to the human gate and repeated change requests to a blocker", () => {
    const base = context({
      input,
      outputs: { review: report(review) },
      state: { steps: [step("review")] } as WorkflowRunState,
    });
    expect(routeNode("routeReview").run(base)).toEqual({ route: "human" });

    const changes = {
      verdict: "changes_requested",
      summary: "Needs one more test",
      findings: [{ path: "src/parser.ts", severity: "warning", summary: "Missing case" }],
    };
    expect(routeNode("routeReview").run({ ...base, outputs: { review: report(changes) } })).toEqual(
      { route: "repair" },
    );
    expect(
      routeNode("routeReview").run({
        ...base,
        outputs: { review: report(changes) },
        state: { steps: [step("review"), step("review"), step("review")] } as WorkflowRunState,
      }),
    ).toEqual({ route: "blocked" });
  });

  it("tells every worker its directory, scope, authority, and no-publication rule", async () => {
    const planNode = buildWorkflow.nodes.plan as CoAgentNodeDefinition;
    const prompt = await planNode.prompt(context({ input }));
    expect(prompt).toContain(input.projectCwd);
    expect(prompt).toContain(input.scope);
    expect(prompt).toContain("commit=false");
    expect(prompt).toContain("Do not run git commit");
    expect(prompt).toContain("workflow_status");
    expect(prompt).toContain('"summary"');
    expect(prompt).toContain('"steps"');
    expect(prompt.toLowerCase()).not.toContain("herdr");

    const replan = await planNode.prompt(
      context({
        input,
        outputs: {
          plan: report(plan),
          approvePlan: { choice: "replan", input: { instructions: "Add a rollback step." } },
        },
      }),
    );
    expect(replan).toContain("Reject the empty value");
    expect(replan).toContain("Add a rollback step.");

    const implementNode = buildWorkflow.nodes.implement as CoAgentNodeDefinition;
    const repair = await implementNode.prompt(
      context({
        input,
        outputs: {
          plan: report(plan),
          verify: report({
            passed: false,
            commands: [{ command: "npm test", exitCode: 1, summary: "one failing test" }],
            notes: [],
          }),
          review: report({
            verdict: "changes_requested",
            summary: "Needs work",
            findings: [{ path: "src/parser.ts", severity: "error", summary: "Broken case" }],
          }),
          humanReview: { choice: "changes", input: { instructions: "Keep the error code." } },
        },
      }),
    );
    expect(repair).toContain("one failing test");
    expect(repair).toContain("Broken case");
    expect(repair).toContain("Keep the error code.");
    expect(repair).toContain("full set of files");
  });

  it("shows the plan and the review evidence at the two human gates", async () => {
    const planRequest = buildWorkflow.nodes.approvePlan;
    expect(planRequest.nodeType).toBe("checkpoint");
    const planContext = context({ input, outputs: { plan: report(plan) } });
    const planPrompt = await planRequest.humanDecision?.request(planContext);
    expect(planPrompt).toMatchObject({ title: "Approve the build plan" });
    expect(JSON.stringify(planPrompt)).toContain("Add a focused test");

    const reviewRequest = buildWorkflow.nodes.humanReview;
    const reviewContext = context({
      input,
      outputs: {
        plan: report(plan),
        implement: report(implementation),
        verify: report(verification),
        review: report({
          verdict: "approve",
          summary: "Ready",
          findings: [{ path: "src/parser.ts", severity: "warning", summary: "Consider docs" }],
        }),
      },
    });
    const reviewPrompt = await reviewRequest.humanDecision?.request(reviewContext);
    expect(reviewPrompt).toMatchObject({ title: "Accept the reviewed build" });
    expect(JSON.stringify(reviewPrompt)).toContain("Consider docs");
  });
});

describe("build human gates with a scripted co-agent transport", () => {
  it("replans after a human request and stops on the next plan decision", async () => {
    const workspace = await makeTempDir("build-plan-gate");
    const harness = await createScenarioClient({
      workspace,
      actions: [
        { report: { state: "completed", message: "planned", data: plan } },
        {
          report: {
            state: "completed",
            message: "replanned",
            data: { ...plan, steps: [...plan.steps, "Add a rollback step"] },
          },
        },
      ],
    });
    const store = new WorkflowRunStore(await makeStateDatabasePath("build-plan-gate"));
    const runId = "build-plan-gate-run";
    try {
      const start = await engine(store, harness.client).run(
        buildWorkflow,
        {
          task: "Reject the empty value",
          projectCwd: workspace,
          baseBranch: "main",
          scope: "Only the parser",
        },
        { runId },
      );
      expect(start.state.status).toBe("waiting");
      expect(start.state.steps.map((item) => item.nodeId)).toEqual(["plan", "routePlan"]);

      await decide(store, start.state, {
        choice: "replan",
        input: { instructions: "Add a rollback step." },
      });
      const replanned = await engine(store, harness.client).resumeRun(buildWorkflow, runId);
      expect(replanned.state.status).toBe("waiting");
      expect(replanned.state.steps.map((item) => item.nodeId)).toEqual([
        "plan",
        "routePlan",
        "approvePlan",
        "plan",
        "routePlan",
      ]);

      await decide(store, replanned.state, { choice: "stop" });
      const stopped = await engine(store, harness.client).resumeRun(buildWorkflow, runId);
      expect(stopped.state.status).toBe("completed");
      const output = parseBuildStopped(stopped.state.finalOutput);
      expect(output.status).toBe("stopped");
      expect(output.reason).toBe("plan-stopped");
      expect(output.rounds).toEqual({ plan: 2, implement: 0, verify: 0, review: 0 });
      expect(harness.calls.spawns).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  it("repairs a failed verification and a change request before a human accepts", async () => {
    const workspace = await makeTempDir("build-repair");
    mkdirSync(path.join(workspace, "src"), { recursive: true });
    const failing = {
      passed: false,
      commands: [{ command: "npm test -- parser", exitCode: 1, summary: "one failing test" }],
      notes: [],
    };
    const changes = {
      verdict: "changes_requested",
      summary: "Handle the empty value in the other caller",
      findings: [{ path: "src/parser.ts", severity: "warning", summary: "One caller is missed" }],
    };
    const actions: ScenarioWorkerAction[] = [
      { report: { state: "completed", message: "planned", data: plan } },
      {
        files: { "src/parser.ts": "export const parse = () => null;\n" },
        report: { state: "completed", message: "implemented", data: implementation },
      },
      { report: { state: "completed", message: "failed", data: failing } },
      {
        files: { "src/parser.ts": "export const parse = () => undefined;\n" },
        report: { state: "completed", message: "repaired", data: implementation },
      },
      { report: { state: "completed", message: "passed", data: verification } },
      { report: { state: "completed", message: "changes requested", data: changes } },
      {
        files: { "src/parser.ts": "export const parse = () => null;\n" },
        report: { state: "completed", message: "review repair", data: implementation },
      },
      { report: { state: "completed", message: "passed again", data: verification } },
      { report: { state: "completed", message: "approved", data: review } },
    ];
    const harness = await createScenarioClient({ workspace, actions });
    const store = new WorkflowRunStore(await makeStateDatabasePath("build-repair"));
    const runId = "build-repair-run";
    try {
      const waiting = await engine(store, harness.client).run(
        buildWorkflow,
        {
          task: "Reject the empty value",
          projectCwd: workspace,
          baseBranch: "main",
          scope: "Only the parser",
          requirePlanApproval: false,
        },
        { runId },
      );
      expect(waiting.state.status).toBe("waiting");
      expect(harness.calls.spawns).toHaveLength(9);
      expect(waiting.state.steps.at(-1)?.nodeId).toBe("routeReview");

      await decide(store, waiting.state, { choice: "accept" });
      const accepted = await engine(store, harness.client).resumeRun(buildWorkflow, runId);
      expect(accepted.state.status).toBe("completed");
      const output = parseBuildAccepted(accepted.state.finalOutput);
      expect(output.status).toBe("accepted");
      expect(output.rounds).toEqual({ plan: 1, implement: 3, verify: 3, review: 2 });
      expect(output.commit).toMatchObject({
        committed: false,
        reason: /authority\.commit is false/u,
      });
      expect(output.verification.passed).toBe(true);
      expect(output.review.verdict).toBe("approve");
      expect(output.decision).toEqual({ choice: "accept", provenance: "human" });
      expect(accepted.state.steps.map((item) => item.nodeId)).toEqual([
        "plan",
        "routePlan",
        "implement",
        "verify",
        "routeVerification",
        "implement",
        "verify",
        "routeVerification",
        "review",
        "routeReview",
        "implement",
        "verify",
        "routeVerification",
        "review",
        "routeReview",
        "humanReview",
        "routeCommit",
        "finish",
      ]);
    } finally {
      store.close();
    }
  });
});

describe("build local commit", () => {
  it("commits only the reported files and adopts its own commit on retry", async () => {
    const repository = await makeTempDir("build-commit");
    git(repository, ["init"]);
    git(repository, ["config", "user.email", "build@example.test"]);
    git(repository, ["config", "user.name", "Build Test"]);
    writeFileSync(path.join(repository, "base.txt"), "base\n");
    git(repository, ["add", "base.txt"]);
    git(repository, ["commit", "-m", "base"]);
    mkdirSync(path.join(repository, "src"), { recursive: true });
    writeFileSync(path.join(repository, "src", "parser.ts"), "export const parse = () => null;\n");
    writeFileSync(path.join(repository, "unreported.txt"), "not part of the change\n");

    const node = buildWorkflow.nodes.commit as ActionNodeDefinition;
    if (!("run" in node)) throw new Error("build commit node is not a function action");
    const input = parseBuildInput({
      task: "Reject the empty value",
      projectCwd: repository,
      baseBranch: "main",
      scope: "Only src/parser.ts",
      authority: { commit: true },
    });
    const actionContext = (runId: string): WorkflowActionContext => ({
      ...context({
        input,
        outputs: {
          implement: report({
            ...implementation,
            changedFiles: ["src/parser.ts"],
          }),
        },
        state: { runId } as WorkflowRunState,
      }),
      effect: { type: "git.commit", idempotencyKey: "key", recovery: "idempotent" },
      publishUpdate: async () => {
        throw new Error("commit publishes no update");
      },
    });

    const first = parseBuildCommit(await node.run(actionContext("run-commit")));
    expect(first).toMatchObject({ committed: true, adopted: false });
    const head = git(repository, ["rev-parse", "HEAD"]);
    expect(first.revision).toBe(head);
    expect(git(repository, ["log", "-1", "--pretty=%B"])).toContain("Pi-Build-Run: run-commit");
    expect(git(repository, ["show", "--pretty=", "--name-only", "HEAD"]).split("\n")).toEqual([
      "src/parser.ts",
    ]);
    // An unreported working-tree file stays out of the commit.
    expect(git(repository, ["status", "--porcelain"])).toContain("unreported.txt");

    const retry = parseBuildCommit(await node.run(actionContext("run-commit")));
    expect(retry).toEqual({ committed: true, adopted: true, revision: head });
    expect(git(repository, ["rev-parse", "HEAD"])).toBe(head);
  });

  it("reports no commit when the implementer changed no file", async () => {
    const repository = await makeTempDir("build-commit-empty");
    git(repository, ["init"]);
    const node = buildWorkflow.nodes.commit as ActionNodeDefinition;
    if (!("run" in node)) throw new Error("build commit node is not a function action");
    const input = parseBuildInput({
      task: "Do nothing",
      projectCwd: repository,
      baseBranch: "main",
      scope: "Nothing",
      authority: { commit: true },
    });
    const result = parseBuildCommit(
      await node.run({
        ...context({
          input,
          outputs: { implement: report({ ...implementation, changedFiles: [] }) },
          state: { runId: "run-empty" } as WorkflowRunState,
        }),
        effect: { type: "git.commit", idempotencyKey: "key", recovery: "idempotent" },
        publishUpdate: async () => {
          throw new Error("commit publishes no update");
        },
      }),
    );
    expect(result).toMatchObject({
      committed: false,
      reason: "implementation reported no changed files to commit",
    });
  });
});

describe("build skill", () => {
  it("ships one parseable start contract for the built-in workflow", () => {
    const markdown = readFileSync(path.join(root, "skills", "build", "SKILL.md"), "utf8");
    expect(markdown).toContain("## Start the workflow");
    expect(markdown.toLowerCase()).toContain("build the complete input");
    const match = /```json\n([\s\S]*?)\n```/u.exec(markdown);
    if (match?.[1] === undefined) throw new Error("build skill has no JSON example");
    const example = JSON.parse(match[1]) as {
      action?: unknown;
      workflow?: unknown;
      input?: Record<string, unknown>;
    };
    expect(example.action).toBe("start");
    expect(example.workflow).toBe("build");
    const input = example.input ?? {};
    expect(path.isAbsolute(String(input.projectCwd))).toBe(true);
    expect(input.baseBranch).toBeTypeOf("string");
    expect(input.scope).toBeTypeOf("string");
    expect(input.authority).toMatchObject({
      commit: false,
      push: false,
      openPullRequest: false,
      merge: false,
      release: false,
      deploy: false,
    });
  });
});

function engine(store: WorkflowRunStore, client: CoAgentClient): WorkflowEngine {
  return new WorkflowEngine({
    store,
    executor: new ScriptedExecutor(),
    coAgent: { client, waitSliceMs: 10 },
  });
}

type DecisionResponse = { choice: string; input?: Record<string, string> };

async function decide(
  store: WorkflowRunStore,
  state: WorkflowRunState,
  response: DecisionResponse,
): Promise<void> {
  const request = humanRequest(store, state);
  const idempotencyKey = `event-${request.decisionId}`;
  await new HumanDecisionStore(store.databasePath, { state: store.state }).accept(request, {
    decisionId: request.decisionId,
    requestDigest: request.requestDigest,
    choice: response.choice,
    ...(response.input === undefined ? {} : { input: response.input }),
    source: { channel: "pi", actorId: "person", eventId: idempotencyKey },
    idempotencyKey,
  });
  submitCheckpoint(store, state, {
    choice: response.choice,
    ...(response.input === undefined ? {} : { input: response.input }),
  });
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}
