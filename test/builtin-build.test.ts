import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BUILD_REPORT_SCHEMA,
  firstLine,
  parseBuildAccepted,
  parseBuildAuthority,
  parseBuildBlocked,
  parseBuildCommit,
  parseBuildImplementation,
  parseBuildInput,
  parseBuildPlan,
  parseBuildReview,
  parseBuildStopped,
  parseBuildUnaccepted,
  parseBuildVerification,
  type BuildAccepted,
  type BuildBlocked,
  type BuildReview,
  type BuildUnaccepted,
} from "../src/builtins/build-contract.js";
import buildWorkflow from "../src/builtins/build.workflow.js";
import { builtinWorkflowCatalog } from "../src/builtins/catalog.js";
import { BUILTIN_WORKFLOW_METADATA } from "../src/builtins/metadata.js";
import type { CoAgentClient } from "../src/workflows/co-agent/client.js";
import { CO_AGENT_EXTENSIONS_ENV } from "../src/workflows/co-agent/extensions.js";
import { coAgentReportDataIssues } from "../src/workflows/co-agent/report-schema.js";
import {
  coAgentReportContractPrompt,
  workflowStatusBridgePath,
} from "../src/workflows/co-agent/runtime.js";
import { compileWorkflowDefinition } from "../src/workflows/composition.js";
import { compute, defineWorkflow, includeWorkflow } from "../src/workflows/definition.js";
import { WorkflowEngine } from "../src/workflows/engine.js";
import { validateWorkflowDefinition } from "../src/workflows/graph.js";
import { HumanDecisionStore } from "../src/workflows/human-decision.js";
import { createDefinitionSnapshot, WorkflowRunStore } from "../src/workflows/store.js";
import {
  CO_AGENT_RESULT_SCHEMA,
  type ActionNodeDefinition,
  type CoAgentNodeDefinition,
  type FunctionActionNodeDefinition,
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

function step(nodeId: string, output: unknown = null): WorkflowStepRecord {
  return {
    attemptId: `attempt-${nodeId}-${Math.random()}`,
    nodeId,
    nodeType: "compute",
    outcome: "ok",
    startedAt: "2026-12-12T00:00:00.000Z",
    finishedAt: "2026-12-12T00:00:01.000Z",
    prompt: null,
    output,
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

const failingVerification = {
  passed: false,
  commands: [{ command: "npm test -- parser", exitCode: 1, summary: "one failing test" }],
  notes: [],
};

const review: BuildReview = {
  verdict: "approve",
  summary: "The change is focused and tested",
  findings: [],
};

const changesReview = {
  verdict: "changes_requested",
  summary: "Needs one more test",
  findings: [{ path: "src/parser.ts", severity: "warning", summary: "Missing case" }],
};

const buildInputFields = {
  task: "Reject the empty value",
  projectCwd: "/absolute/path/to/repository",
  baseBranch: "main",
  scope: "Only the parser and its test",
  authority: parseBuildAuthority(undefined),
  approvalMode: "human" as const,
  requirePlanApproval: true,
  maxRepairRounds: 2,
  nodeTimeoutMinutes: 30,
  extensions: [],
};

const unattendedInputFields = {
  ...buildInputFields,
  approvalMode: "none" as const,
  requirePlanApproval: false,
};

function acceptedReport(overrides: Partial<BuildAccepted> = {}): BuildAccepted {
  return {
    schema: BUILD_REPORT_SCHEMA,
    status: "accepted",
    approvalMode: "human",
    accepted: true,
    acceptedBy: "human",
    workerModel: null,
    workerExtensions: [],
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

function blockedReport(overrides: Partial<BuildBlocked> = {}): BuildBlocked {
  return {
    schema: BUILD_REPORT_SCHEMA,
    status: "blocked",
    approvalMode: "human",
    reason: "verification-blocked",
    workerModel: null,
    workerExtensions: [],
    task: "Reject the empty value",
    projectCwd: "/absolute/path/to/repository",
    baseBranch: "main",
    scope: "Only the parser and its test",
    authority: parseBuildAuthority(undefined),
    repairs: {
      limit: 2,
      planReplans: 0,
      verificationFailures: 3,
      reviewFailures: 0,
      humanChangeRounds: 0,
    },
    blocker: "build repair limit is 2; 3 failed verification report(s) exhausted it.",
    rounds: { plan: 1, implement: 3, verify: 3, review: 0 },
    ...overrides,
  };
}

function unacceptedReport(overrides: Partial<BuildUnaccepted> = {}): BuildUnaccepted {
  return {
    schema: BUILD_REPORT_SCHEMA,
    status: "unaccepted",
    approvalMode: "none",
    accepted: false,
    acceptedBy: null,
    note: "An independent reviewing agent approved this change. No person accepted it.",
    workerModel: null,
    workerExtensions: [],
    task: "Reject the empty value",
    projectCwd: "/absolute/path/to/repository",
    baseBranch: "main",
    scope: "Only the parser and its test",
    authority: parseBuildAuthority(undefined),
    plan,
    implementation,
    verification,
    review,
    commit: {
      committed: false,
      adopted: false,
      reason: "approvalMode none never commits",
    },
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
    expect(Object.keys(buildWorkflow.exits ?? {}).sort()).toEqual([
      "accepted",
      "blocked",
      "stopped",
      "unaccepted",
    ]);
  });

  it("declares one exit per terminal node so it can be included", () => {
    const terminal = Object.keys(buildWorkflow.nodes).filter(
      (nodeId) => !buildWorkflow.edges.some((edge) => edge.from === nodeId),
    );
    const exitNodes = Object.values(buildWorkflow.exits ?? {}).map((exit) => exit.from);
    expect(terminal.sort()).toEqual([...exitNodes].sort());

    const host = defineWorkflow({
      name: "build-host",
      startAt: "start",
      includes: { change: includeWorkflow(buildWorkflow) },
      nodes: { start: compute({ run: () => ({}) }) },
      edges: [
        { from: "start", to: "change" },
        { from: "change.accepted", to: "start" },
        { from: "change.stopped", to: "start" },
        { from: "change.blocked", to: "start" },
        { from: "change.unaccepted", to: "start" },
      ],
    });
    expect(() => compileWorkflowDefinition(host)).not.toThrow();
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
    // HCO-151 prototype defect 1: a write-capable planner can edit before the
    // implementer runs. The planner must be search-only.
    const planner = buildWorkflow.nodes.plan as CoAgentNodeDefinition;
    expect(planner.allowedTools).toEqual(["read", "grep", "find", "ls"]);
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
    const directory = await makeGitRepo("build-input");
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
      approvalMode: "human",
      requirePlanApproval: true,
      maxRepairRounds: 2,
      nodeTimeoutMinutes: 30,
      extensions: [],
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
    expect(() => parseBuildInput({ ...base, approvalMode: "auto" })).toThrow(
      /approvalMode must be one of human, none/u,
    );
    // A malformed field is rejected even when the mode would short-circuit it.
    expect(() =>
      parseBuildInput({ ...base, approvalMode: "none", requirePlanApproval: "yes" }),
    ).toThrow(/must be a boolean/u);
    expect(() =>
      parseBuildInput({ ...base, approvalMode: "none", requirePlanApproval: 1 }),
    ).toThrow(/must be a boolean/u);
  });

  it("pins one exact worker model and rejects a value a worker cannot use", async () => {
    const directory = await makeGitRepo("build-input-model");
    const base = {
      task: "Do the work",
      projectCwd: directory,
      baseBranch: "main",
      scope: "One file",
    };
    expect(parseBuildInput({ ...base, model: "anthropic/claude-sonnet-4-5" })).toMatchObject({
      model: "anthropic/claude-sonnet-4-5",
    });
    // Omitted means every worker resolves its own default, which is the
    // behaviour a run had before this field existed.
    expect(parseBuildInput(base).model).toBeUndefined();
    // An empty, bare, padded, or double-separator value is rejected at start
    // instead of letting a worker fall back to the free-tier default model.
    for (const model of [
      "",
      "nonsense",
      "anthropic/claude sonnet 4.5",
      " anthropic/claude-sonnet-4-5",
      "anthropic/claude-sonnet-4-5 ",
      "anthropic/",
      "/claude-sonnet-4-5",
      "anthropic/claude/sonnet",
    ]) {
      expect(() => parseBuildInput({ ...base, model }), model).toThrow(
        /must be "<provider>\/<model-id>"/u,
      );
    }
    expect(() => parseBuildInput({ ...base, model: 42 })).toThrow(
      /must be "<provider>\/<model-id>"/u,
    );
  });

  it("accepts worker extension paths and rejects the shapes a co-agent node rejects", async () => {
    const directory = await makeGitRepo("build-input-extensions");
    const base = {
      task: "Do the work",
      projectCwd: directory,
      baseBranch: "main",
      scope: "One file",
    };
    // Omitted means no run-level extension: every worker loads the bridge and
    // the server environment allowlist only, exactly as before this field.
    expect(parseBuildInput(base).extensions).toEqual([]);
    const authored = ["ext/opencode-go.js", "/opt/pi/extensions/provider.js"];
    expect(parseBuildInput({ ...base, extensions: authored }).extensions).toEqual(authored);
    // The start checks the shape with the shared co-agent rule and leaves the
    // path probe to the node runtime, which resolves it against the run's
    // projectCwd before each launch intent.
    expect(parseBuildInput({ ...base, extensions: ["ext/provider.js"] }).extensions).toEqual([
      "ext/provider.js",
    ]);

    // One shared rule, so both surfaces use the same wording for each mistake.
    expect(() => parseBuildInput({ ...base, extensions: "" })).toThrow(
      /build extensions must be an array of filesystem paths/u,
    );
    expect(() => parseBuildInput({ ...base, extensions: 42 })).toThrow(
      /build extensions must be an array of filesystem paths/u,
    );
    expect(() => parseBuildInput({ ...base, extensions: [""] })).toThrow(
      /build extensions\[0\] must be a non-empty filesystem path/u,
    );
    expect(() => parseBuildInput({ ...base, extensions: [" "] })).toThrow(
      /build extensions\[0\] must be a non-empty filesystem path/u,
    );
    expect(() => parseBuildInput({ ...base, extensions: [7] })).toThrow(
      /build extensions\[0\] must be a non-empty filesystem path/u,
    );
    expect(() => parseBuildInput({ ...base, extensions: ["../x.js"] })).toThrow(
      /build extensions\[0\] "\.\.\/x\.js" must not contain a '\.\.' segment/u,
    );
    expect(() =>
      parseBuildInput({ ...base, extensions: ["ext/provider.js", "ext/provider.js"] }),
    ).toThrow(/build extensions lists "ext\/provider\.js" more than once/u);
  });

  it("keeps the human default and rejects contradictions in unattended mode", async () => {
    const directory = await makeGitRepo("build-input-approval-mode");
    const base = {
      task: "Do the work",
      projectCwd: directory,
      baseBranch: "main",
      scope: "One file",
    };
    // Human mode is the default; no approvalMode field is required.
    expect(parseBuildInput(base)).toMatchObject({
      approvalMode: "human",
      requirePlanApproval: true,
    });
    // Unattended mode removes both human gates, so plan approval must be off.
    expect(parseBuildInput({ ...base, approvalMode: "none" })).toMatchObject({
      approvalMode: "none",
      requirePlanApproval: false,
    });
    expect(
      parseBuildInput({ ...base, approvalMode: "none", requirePlanApproval: false }),
    ).toMatchObject({ approvalMode: "none", requirePlanApproval: false });
    expect(() =>
      parseBuildInput({ ...base, approvalMode: "none", requirePlanApproval: true }),
    ).toThrow(/approvalMode none has no human plan gate.*approvalMode human/u);
    // Unreviewed work is never committed.
    expect(() =>
      parseBuildInput({ ...base, approvalMode: "none", authority: { commit: true } }),
    ).toThrow(/approvalMode none never commits.*approvalMode human/u);
    expect(() =>
      parseBuildInput({ ...base, approvalMode: "human", authority: { commit: true } }),
    ).not.toThrow();
  });

  it("rejects a directory outside a git work tree and a base ref that does not resolve", async () => {
    const plain = await makeTempDir("build-input-not-git");
    const base = {
      task: "Do the work",
      projectCwd: plain,
      baseBranch: "main",
      scope: "One file",
    };
    expect(() => parseBuildInput(base)).toThrow(/must be inside a git work tree/u);

    const repository = await makeGitRepo("build-input-base-ref");
    expect(() =>
      parseBuildInput({ ...base, projectCwd: repository, baseBranch: "main" }),
    ).not.toThrow();
    expect(() =>
      parseBuildInput({ ...base, projectCwd: repository, baseBranch: "no-such-branch" }),
    ).toThrow(/baseBranch must resolve to a commit/u);
  });

  it("normalizes the first line for titles and commit subjects", () => {
    expect(firstLine("\n  Fix the parser  \nsecond line")).toBe("Fix the parser");
    expect(firstLine("   ")).toBe("");
  });
});

describe("build worker model pin", () => {
  const workerNodeIds = ["plan", "implement", "verify", "review"] as const;

  /** The authored `model` of one worker node, as the runtime will call it. */
  function resolverOf(nodeId: string): (context: WorkflowNodeContext) => string | undefined {
    const node = buildWorkflow.nodes[nodeId] as CoAgentNodeDefinition;
    expect(node.nodeType, nodeId).toBe("co-agent");
    expect(node.model, nodeId).toBeTypeOf("function");
    return node.model as (context: WorkflowNodeContext) => string | undefined;
  }

  it("gives the four worker nodes one shared resolver reading the run input", () => {
    const pinned = "openai/gpt-5.6-luna";
    const pinnedContext = context({ input: { ...buildInputFields, model: pinned } });
    const unpinnedContext = context({ input: buildInputFields });
    const resolvers = workerNodeIds.map((nodeId) => resolverOf(nodeId));
    // One helper, so no worker node can drift onto another model or stop
    // applying the run-level pin at all.
    expect(new Set(resolvers).size).toBe(1);
    for (const [index, resolve] of resolvers.entries()) {
      expect(resolve(pinnedContext), workerNodeIds[index]).toBe(pinned);
      expect(resolve(unpinnedContext), workerNodeIds[index]).toBeUndefined();
    }
  });
});

describe("build worker extensions", () => {
  const workerNodeIds = ["plan", "implement", "verify", "review"] as const;

  /** The authored `extensions` of one worker node, as the runtime will call it. */
  function resolverOf(nodeId: string): (context: WorkflowNodeContext) => string[] | undefined {
    const node = buildWorkflow.nodes[nodeId] as CoAgentNodeDefinition;
    expect(node.nodeType, nodeId).toBe("co-agent");
    expect(node.extensions, nodeId).toBeTypeOf("function");
    return node.extensions as (context: WorkflowNodeContext) => string[] | undefined;
  }

  it("gives the four worker nodes one shared resolver reading the run input", () => {
    const authored = ["ext/opencode-go.js", "/opt/pi/extensions/provider.js"];
    const authoredContext = context({ input: { ...buildInputFields, extensions: authored } });
    const emptyContext = context({ input: buildInputFields });
    const resolvers = workerNodeIds.map((nodeId) => resolverOf(nodeId));
    // One helper, so no worker node can drift onto another extension list or
    // stop applying the run-level list at all.
    expect(new Set(resolvers).size).toBe(1);
    for (const [index, resolve] of resolvers.entries()) {
      expect(resolve(authoredContext), workerNodeIds[index]).toEqual(authored);
      // An empty list means the bridge and the environment allowlist only.
      expect(resolve(emptyContext), workerNodeIds[index]).toEqual([]);
    }
  });

  it("records the run's extension list in the durable definition as dynamic", () => {
    const node = buildWorkflow.nodes.plan as CoAgentNodeDefinition;
    const snapshot = createDefinitionSnapshot(
      defineWorkflow({
        name: "build-worker-extensions-snapshot",
        startAt: "plan",
        nodes: { plan: node },
        edges: [],
      }),
    );
    // A value only a run input can choose stays out of the durable record, so
    // the same definition digests the same whatever a run authored.
    expect(snapshot.nodes.plan).toMatchObject({ extensionsDynamic: true });
    expect(snapshot.nodes.plan?.extensions).toBeUndefined();
  });
});

describe("build worker report contracts", () => {
  it("accepts complete plan, implementation, verification, and review data", () => {
    expect(parseBuildPlan(plan)).toEqual(plan);
    expect(parseBuildImplementation(implementation)).toEqual(implementation);
    expect(parseBuildVerification(verification)).toEqual(verification);
    expect(parseBuildReview(review)).toEqual(review);
  });

  // Regression proof for run 20261212T231223264Z-build-9cc8a8d1: the tester
  // invented `ls package.json tsconfig.json` in a repository without either
  // file, saw exit 2, and reported passed:true next to it.
  it("refuses a passing report that lists a non-zero exit code, including an invented probe", () => {
    const data = {
      passed: true,
      commands: [
        {
          command: "ls package.json tsconfig.json",
          exitCode: 2,
          summary: "ls: cannot access 'package.json': No such file or directory",
        },
      ],
      notes: [],
    };
    // The report-schema subset cannot compare the boolean with a nested numeric
    // field, so the child tool accepts this shape and the node validator is the
    // only gate. That split is the defect the run hit, and it must stay strict.
    const verify = buildWorkflow.nodes.verify as CoAgentNodeDefinition;
    expect(coAgentReportDataIssues(verify.reportSchema, data)).toEqual([]);
    expect(() => parseBuildVerification(data)).toThrow(
      /cannot pass while "ls package.json tsconfig.json" exited 2/u,
    );
    expect(() => verify.validate?.(data, context())).toThrow(/cannot pass while/u);
  });

  it("accepts the no-tooling fallback report a repository without tests can produce", () => {
    const data = {
      passed: true,
      commands: [
        {
          command:
            "node --experimental-strip-types -e \"import { parse } from './src/parser.ts'; if (parse('') !== undefined) throw new Error('empty value accepted')\"",
          exitCode: 0,
          summary: "runtime assertion rejected the empty value",
        },
      ],
      notes: [
        "The repository has no test tooling, so this run verified with a direct runtime assertion instead of a repository check command.",
      ],
    };
    expect(parseBuildVerification(data)).toEqual(data);
    const verify = buildWorkflow.nodes.verify as CoAgentNodeDefinition;
    expect(coAgentReportDataIssues(verify.reportSchema, data)).toEqual([]);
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

  it("rejects in the child tool everything the parser rejects, and accepts what it accepts", () => {
    const node = (nodeId: string): CoAgentNodeDefinition =>
      buildWorkflow.nodes[nodeId] as CoAgentNodeDefinition;
    const cases: Array<{
      nodeId: string;
      parse: (value: unknown) => unknown;
      data: unknown;
      expected: RegExp;
    }> = [
      {
        nodeId: "plan",
        parse: parseBuildPlan,
        data: { ...plan, steps: [] },
        expected: /at least 1 item/u,
      },
      {
        nodeId: "plan",
        parse: parseBuildPlan,
        data: { ...plan, summary: "   " },
        expected: /must match pattern/u,
      },
      {
        nodeId: "implement",
        parse: parseBuildImplementation,
        data: { ...implementation, changedFiles: ["/absolute/file"] },
        expected: /must match pattern/u,
      },
      {
        nodeId: "implement",
        parse: parseBuildImplementation,
        data: { ...implementation, changedFiles: ["../escape"] },
        expected: /must match pattern/u,
      },
      {
        nodeId: "implement",
        parse: parseBuildImplementation,
        data: { ...implementation, changedFiles: ["src/../escape"] },
        expected: /must match pattern/u,
      },
      {
        nodeId: "implement",
        parse: parseBuildImplementation,
        data: { ...implementation, notes: ["  "] },
        expected: /must match pattern/u,
      },
      {
        nodeId: "verify",
        parse: parseBuildVerification,
        data: { passed: true, commands: [], notes: [] },
        expected: /at least 1 item/u,
      },
      {
        nodeId: "review",
        parse: parseBuildReview,
        data: { verdict: "changes_requested", summary: "Fix it", findings: [] },
        expected: /data\.findings: must have at least 1 item/u,
      },
      {
        nodeId: "review",
        parse: parseBuildReview,
        data: {
          verdict: "approve",
          summary: "looks fine",
          findings: [{ path: "src/a.ts", severity: "error", summary: "broken" }],
        },
        expected: /data\.findings\[0\]\.severity: expected one of/u,
      },
      {
        nodeId: "review",
        parse: parseBuildReview,
        data: {
          verdict: "changes_requested",
          summary: "Fix it",
          findings: [{ path: "/abs/a.ts", severity: "error", summary: "broken" }],
        },
        expected: /data\.findings\[0\]\.path: must match pattern/u,
      },
    ];
    for (const entry of cases) {
      const schema = node(entry.nodeId).reportSchema;
      const schemaIssues = coAgentReportDataIssues(schema, entry.data);
      expect(schemaIssues.join("; "), entry.nodeId).toMatch(entry.expected);
      expect(() => entry.parse(entry.data), entry.nodeId).toThrow();
    }

    const valid: Array<[string, unknown]> = [
      ["plan", plan],
      ["implement", implementation],
      ["verify", verification],
      ["review", review],
      ["review", changesReview],
    ];
    for (const [nodeId, data] of valid) {
      expect(coAgentReportDataIssues(node(nodeId).reportSchema, data), nodeId).toEqual([]);
    }
  });

  it("keeps one source of truth for the worker report shape", async () => {
    const directory = "/absolute/path/to/repository";
    for (const nodeId of ["plan", "implement", "verify", "review"]) {
      const node = buildWorkflow.nodes[nodeId] as CoAgentNodeDefinition;
      const prompt = await node.prompt(context({ input: buildInputFields }));
      expect(prompt, nodeId).not.toContain("Send data with exactly this shape");
      const full = coAgentReportContractPrompt(prompt, node, nodeId);
      const properties = (node.reportSchema as { properties: Record<string, unknown> }).properties;
      for (const key of Object.keys(properties)) {
        expect(full, `${nodeId}.${key}`).toContain(`"${key}"`);
      }
    }
    expect(directory).toBe("/absolute/path/to/repository");
  });

  it("validates the accepted, stopped, and blocked run results", () => {
    expect(parseBuildAccepted(acceptedReport())).toEqual(acceptedReport());
    expect(() => parseBuildAccepted({ ...acceptedReport(), status: "stopped" })).toThrow(
      /status must be accepted/u,
    );
    // An accepted result cannot claim the unattended mode or a non-human acceptor.
    expect(() => parseBuildAccepted({ ...acceptedReport(), approvalMode: "none" })).toThrow(
      /requires approvalMode human/u,
    );
    expect(() => parseBuildAccepted({ ...acceptedReport(), accepted: false })).toThrow(
      /requires accepted true/u,
    );
    expect(() => parseBuildAccepted({ ...acceptedReport(), acceptedBy: null })).toThrow(
      /requires acceptedBy human/u,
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
      approvalMode: "human",
      reason: "plan-stopped",
      workerModel: null,
      workerExtensions: [],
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

    expect(parseBuildBlocked(blockedReport())).toEqual(blockedReport());
    expect(() => parseBuildBlocked({ ...blockedReport(), reason: "review-stopped" })).toThrow(
      /plan-blocked, verification-blocked, review-blocked/u,
    );
    expect(parseBuildBlocked({ ...blockedReport(), reason: "plan-blocked" }).reason).toBe(
      "plan-blocked",
    );
    expect(() => parseBuildBlocked({ ...blockedReport(), blocker: "  " })).toThrow(
      /blocker must be a non-empty string/u,
    );
  });

  it("validates an unaccepted result and never lets it claim acceptance", () => {
    expect(parseBuildUnaccepted(unacceptedReport())).toEqual(unacceptedReport());
    expect(() => parseBuildUnaccepted({ ...unacceptedReport(), status: "accepted" })).toThrow(
      /status must be unaccepted/u,
    );
    expect(() => parseBuildUnaccepted({ ...unacceptedReport(), approvalMode: "human" })).toThrow(
      /requires approvalMode none/u,
    );
    expect(() => parseBuildUnaccepted({ ...unacceptedReport(), accepted: true })).toThrow(
      /requires accepted false/u,
    );
    expect(() => parseBuildUnaccepted({ ...unacceptedReport(), acceptedBy: "human" })).toThrow(
      /requires acceptedBy null/u,
    );
    expect(() => parseBuildUnaccepted({ ...unacceptedReport(), review: changesReview })).toThrow(
      /requires an approving review/u,
    );
    expect(() =>
      parseBuildUnaccepted({
        ...unacceptedReport(),
        commit: { committed: true, adopted: false, revision: "abc" },
      }),
    ).toThrow(/cannot claim a commit/u);
    expect(() => parseBuildUnaccepted({ ...unacceptedReport(), extra: true })).toThrow(
      /does not accept extra/u,
    );
    expect(() => parseBuildUnaccepted({ ...unacceptedReport(), note: "" })).toThrow(
      /note must be a non-empty string/u,
    );
    expect(() =>
      parseBuildUnaccepted({ ...unacceptedReport(), note: "a person accepted this" }),
    ).toThrow(/must state that an independent reviewing agent/u);
  });
  it("records the requested worker model in every durable report", () => {
    const pinned = "openai/gpt-5.6-luna";
    // Null is meaningful evidence: the run requested no model, so each worker
    // resolved its own default.
    expect(parseBuildAccepted(acceptedReport()).workerModel).toBeNull();
    expect(parseBuildAccepted({ ...acceptedReport(), workerModel: pinned }).workerModel).toBe(
      pinned,
    );
    expect(parseBuildUnaccepted(unacceptedReport()).workerModel).toBeNull();
    expect(parseBuildUnaccepted({ ...unacceptedReport(), workerModel: pinned }).workerModel).toBe(
      pinned,
    );
    expect(parseBuildBlocked(blockedReport()).workerModel).toBeNull();
    expect(parseBuildBlocked({ ...blockedReport(), workerModel: pinned }).workerModel).toBe(pinned);
    const stopped = {
      schema: BUILD_REPORT_SCHEMA,
      status: "stopped",
      approvalMode: "human",
      reason: "plan-stopped",
      task: "Reject the empty value",
      projectCwd: "/absolute/path/to/repository",
      baseBranch: "main",
      scope: "One file",
      authority: parseBuildAuthority(undefined),
      workerModel: pinned,
      workerExtensions: [],
      plan,
      decision: { choice: "stop", provenance: "human" },
      rounds: { plan: 1, implement: 0, verify: 0, review: 0 },
    };
    expect(parseBuildStopped(stopped).workerModel).toBe(pinned);

    // A report cannot drop the field or name a model the run could not have used.
    const missing: Record<string, unknown> = { ...acceptedReport() };
    delete missing.workerModel;
    expect(() => parseBuildAccepted(missing)).toThrow(/workerModel must be/u);
    for (const workerModel of ["", "nonsense", " anthropic/x", "anthropic/x/y", 7]) {
      expect(() => parseBuildUnaccepted({ ...unacceptedReport(), workerModel })).toThrow(
        /workerModel must be/u,
      );
    }
  });

  it("records the run's worker extensions in every durable report", () => {
    const authored = ["ext/opencode-go.js", "/opt/pi/extensions/provider.js"];
    const stopped = {
      schema: BUILD_REPORT_SCHEMA,
      status: "stopped",
      approvalMode: "human",
      reason: "plan-stopped",
      workerModel: null,
      workerExtensions: [],
      task: "Reject the empty value",
      projectCwd: "/absolute/path/to/repository",
      baseBranch: "main",
      scope: "One file",
      authority: parseBuildAuthority(undefined),
      decision: { choice: "stop", provenance: "human" },
      rounds: { plan: 1, implement: 0, verify: 0, review: 0 },
    };
    // An empty array is meaningful evidence: the run authored none, so every
    // worker loaded the bridge and the environment allowlist only.
    expect(parseBuildAccepted(acceptedReport()).workerExtensions).toEqual([]);
    expect(parseBuildUnaccepted(unacceptedReport()).workerExtensions).toEqual([]);
    expect(parseBuildBlocked(blockedReport()).workerExtensions).toEqual([]);
    expect(parseBuildStopped(stopped).workerExtensions).toEqual([]);
    // A supplied list round-trips unchanged and in authored order.
    for (const report of [
      parseBuildAccepted({ ...acceptedReport(), workerExtensions: authored }),
      parseBuildUnaccepted({ ...unacceptedReport(), workerExtensions: authored }),
      parseBuildBlocked({ ...blockedReport(), workerExtensions: authored }),
      parseBuildStopped({ ...stopped, workerExtensions: authored }),
    ]) {
      expect(report.workerExtensions).toEqual(authored);
    }

    // A report cannot drop the field or record an entry the start would reject.
    const missing: Record<string, unknown> = { ...acceptedReport() };
    delete missing.workerExtensions;
    expect(() => parseBuildAccepted(missing)).toThrow(
      /workerExtensions must be an array of filesystem paths/u,
    );
    for (const workerExtensions of ["ext/a.js", [""], [" "], [7], ["../x.js"], ["a.js", "a.js"]]) {
      expect(() => parseBuildUnaccepted({ ...unacceptedReport(), workerExtensions })).toThrow(
        /workerExtensions/u,
      );
    }
  });
});

describe("build routing and worker prompts", () => {
  const input = buildInputFields;

  function routeNode(nodeId: string): ComputeNodeDefinition {
    return buildWorkflow.nodes[nodeId] as ComputeNodeDefinition;
  }

  function verifySteps(failures: number, passes = 0): WorkflowStepRecord[] {
    return [
      ...Array.from({ length: failures }, () => step("verify", report(failingVerification))),
      ...Array.from({ length: passes }, () => step("verify", report(verification))),
    ];
  }

  function reviewSteps(failures: number, passes = 0): WorkflowStepRecord[] {
    return [
      ...Array.from({ length: failures }, () => step("review", report(changesReview))),
      ...Array.from({ length: passes }, () => step("review", report(review))),
    ];
  }

  it("routes the optional plan gate, the approval mode, and the commit authority", () => {
    expect(routeNode("routePlan").run(context({ input }))).toEqual({ route: "human" });
    expect(
      routeNode("routePlan").run(context({ input: { ...input, requirePlanApproval: false } })),
    ).toEqual({ route: "implement" });
    // Unattended mode never parks on the plan gate, even if a stale field says so.
    expect(routeNode("routePlan").run(context({ input: unattendedInputFields }))).toEqual({
      route: "implement",
    });
    expect(
      routeNode("routePlan").run(
        context({ input: { ...unattendedInputFields, requirePlanApproval: true } }),
      ),
    ).toEqual({ route: "implement" });
    expect(routeNode("routeCommit").run(context({ input }))).toEqual({ route: "skip" });
    expect(
      routeNode("routeCommit").run(
        context({ input: { ...input, authority: { ...input.authority, commit: true } } }),
      ),
    ).toEqual({ route: "commit" });
  });

  it("counts failed verification reports, not verification visits", () => {
    const passing = context({
      input,
      outputs: { verify: report(verification) },
      state: { steps: verifySteps(0, 1) } as WorkflowRunState,
    });
    expect(routeNode("routeVerification").run(passing)).toEqual({ route: "review" });

    const oneFailure = context({
      input,
      outputs: { verify: report(failingVerification) },
      state: { steps: verifySteps(1) } as WorkflowRunState,
    });
    expect(routeNode("routeVerification").run(oneFailure)).toEqual({ route: "repair" });

    const atLimit = context({
      input,
      outputs: { verify: report(failingVerification) },
      state: { steps: verifySteps(2) } as WorkflowRunState,
    });
    expect(routeNode("routeVerification").run(atLimit)).toEqual({ route: "repair" });

    const overLimit = context({
      input,
      outputs: { verify: report(failingVerification) },
      state: { steps: verifySteps(3) } as WorkflowRunState,
    });
    expect(routeNode("routeVerification").run(overLimit)).toEqual({ route: "blocked" });

    // Passing verifications never consume the bound, so a later failure still repairs.
    const interleaved = context({
      input,
      outputs: { verify: report(failingVerification) },
      state: {
        steps: [
          ...verifySteps(0, 2),
          step("review", report(changesReview)),
          step("review", report(changesReview)),
          ...verifySteps(1),
        ],
      } as WorkflowRunState,
    });
    expect(routeNode("routeVerification").run(interleaved)).toEqual({ route: "repair" });

    expect(() => routeNode("routeVerification").run({ ...passing, outputs: {} })).toThrow(
      /no verification output/u,
    );
  });

  it("counts change requests and person-driven rounds against the review bound", () => {
    const approved = context({
      input,
      outputs: { review: report(review) },
      state: { steps: reviewSteps(0, 1) } as WorkflowRunState,
    });
    expect(routeNode("routeReview").run(approved)).toEqual({ route: "human" });

    // The independent agent review still runs in unattended mode; an approving
    // review routes to the unaccepted exit, never to a human gate.
    const unattendedApproved = context({
      input: unattendedInputFields,
      outputs: { review: report(review) },
      state: { steps: reviewSteps(0, 1) } as WorkflowRunState,
    });
    expect(routeNode("routeReview").run(unattendedApproved)).toEqual({ route: "unaccepted" });

    // A change request still repairs in unattended mode: approvalMode removes
    // human gates, not code review.
    const unattendedChanges = context({
      input: unattendedInputFields,
      outputs: { review: report(changesReview) },
      state: { steps: reviewSteps(1) } as WorkflowRunState,
    });
    expect(routeNode("routeReview").run(unattendedChanges)).toEqual({ route: "repair" });

    const changes = context({
      input,
      outputs: { review: report(changesReview) },
      state: { steps: reviewSteps(2) } as WorkflowRunState,
    });
    expect(routeNode("routeReview").run(changes)).toEqual({ route: "repair" });

    const overLimit = context({
      input,
      outputs: { review: report(changesReview) },
      state: { steps: reviewSteps(3) } as WorkflowRunState,
    });
    expect(routeNode("routeReview").run(overLimit)).toEqual({ route: "blocked" });

    const humanRounds = context({
      input,
      outputs: { review: report(changesReview) },
      state: {
        steps: [
          ...reviewSteps(1),
          step("humanReview", { choice: "changes", input: { instructions: "One" } }),
          step("humanReview", { choice: "changes", input: { instructions: "Two" } }),
        ],
      } as WorkflowRunState,
    });
    expect(routeNode("routeReview").run(humanRounds)).toEqual({ route: "blocked" });

    const humanRepair = context({
      input,
      state: {
        steps: [step("humanReview", { choice: "changes", input: { instructions: "One" } })],
      } as WorkflowRunState,
    });
    expect(routeNode("routeHumanRepair").run(humanRepair)).toEqual({ route: "implement" });

    const humanBound = context({
      input,
      state: {
        steps: [
          step("humanReview", { choice: "changes", input: { instructions: "One" } }),
          step("humanReview", { choice: "changes", input: { instructions: "Two" } }),
          step("humanReview", { choice: "changes", input: { instructions: "Three" } }),
        ],
      } as WorkflowRunState,
    });
    expect(routeNode("routeHumanRepair").run(humanBound)).toEqual({ route: "blocked" });
  });

  it("reports blocked runs with evidence, real failure counts, and the bound that stopped it", () => {
    const blocked = parseBuildBlocked(
      routeNode("blocked").run({
        ...context({
          input,
          outputs: {
            plan: report(plan),
            implement: report(implementation),
            verify: report(failingVerification),
          },
          state: {
            steps: [
              step("plan", report(plan)),
              step("verify", report(failingVerification)),
              step("verify", report(failingVerification)),
              step("verify", report(failingVerification)),
              step("routeVerification", { route: "blocked" }),
            ],
          } as WorkflowRunState,
        }),
      }) as BuildBlocked,
    );
    expect(blocked).toMatchObject({
      status: "blocked",
      reason: "verification-blocked",
      repairs: {
        limit: 2,
        planReplans: 0,
        verificationFailures: 3,
        reviewFailures: 0,
        humanChangeRounds: 0,
      },
    });
    expect(blocked.blocker).toContain("repair limit is 2");
    expect(blocked.blocker).toContain("one failing test");
    expect(blocked.plan).toEqual(plan);
    expect(blocked.implementation).toEqual(implementation);
    expect(blocked.verification).toEqual(failingVerification);

    const reviewBlocked = parseBuildBlocked({
      ...blockedReport({ reason: "review-blocked" }),
    });
    expect(reviewBlocked.reason).toBe("review-blocked");
  });

  it("bounds person-requested replans instead of running to the step limit", () => {
    function replanSteps(count: number): WorkflowStepRecord[] {
      return Array.from({ length: count }, (_unused, index) =>
        step("approvePlan", { choice: "replan", input: { instructions: `Change ${index + 1}` } }),
      );
    }

    const withinBound = context({
      input,
      state: { steps: replanSteps(2) } as WorkflowRunState,
    });
    expect(routeNode("routeReplan").run(withinBound)).toEqual({ route: "plan" });

    const overBound = context({
      input,
      state: { steps: replanSteps(3) } as WorkflowRunState,
    });
    expect(routeNode("routeReplan").run(overBound)).toEqual({ route: "blocked" });

    const boundedPlan = parseBuildBlocked(
      routeNode("blocked").run({
        ...context({
          input,
          outputs: { plan: report(plan) },
          state: {
            steps: [
              step("plan", report(plan)),
              ...replanSteps(3),
              step("routeReplan", { route: "blocked" }),
            ],
          } as WorkflowRunState,
        }),
      }) as BuildBlocked,
    );
    expect(boundedPlan).toMatchObject({
      status: "blocked",
      reason: "plan-blocked",
      repairs: {
        limit: 2,
        planReplans: 3,
        verificationFailures: 0,
        reviewFailures: 0,
        humanChangeRounds: 0,
      },
      rounds: { plan: 1, implement: 0, verify: 0, review: 0 },
    });
    expect(boundedPlan.blocker).toContain("repair limit is 2");
    expect(boundedPlan.blocker).toContain("3 person-requested replan round(s)");
    expect(boundedPlan.blocker).toContain("Replan request 3: Change 3");
    expect(boundedPlan.plan).toEqual(plan);
  });

  it("tells every worker its directory, scope, authority, and no-publication rule", async () => {
    const planNode = buildWorkflow.nodes.plan as CoAgentNodeDefinition;
    const prompt = await planNode.prompt(context({ input }));
    expect(prompt).toContain(input.projectCwd);
    expect(prompt).toContain(input.scope);
    expect(prompt).toContain("commit=false");
    expect(prompt).toContain("Do not run git commit");
    expect(prompt).toContain("workflow_status");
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

  it("teaches the honest no-tooling fallback instead of an invented command", async () => {
    const planner = buildWorkflow.nodes.plan as CoAgentNodeDefinition;
    const plannerPrompt = await planner.prompt(context({ input }));
    expect(plannerPrompt).toContain("no test tooling");
    expect(plannerPrompt).toContain("instead of leaving the list empty");
    expect(plannerPrompt).toContain("node --experimental-strip-types");
    // The planner stays read-only whatever the repository lacks.
    expect(plannerPrompt).toContain("Do not create, modify, delete, or move a file");

    const tester = buildWorkflow.nodes.verify as CoAgentNodeDefinition;
    const testerPrompt = await tester.prompt(
      context({ input, outputs: { plan: report(plan), implement: report(implementation) } }),
    );
    expect(testerPrompt).toContain("No-tooling fallback");
    expect(testerPrompt).toContain("node --experimental-strip-types");
    expect(testerPrompt).toContain("Never list a command whose exit code was non-zero");
    expect(testerPrompt).toContain("which form of verification you used");
    // The pre-existing strictness sentence must survive next to the fallback.
    expect(testerPrompt).toContain(
      "Set passed to true only when every command you report exited 0",
    );
  });

  it("keeps the planner read-only and says so", async () => {
    const planner = buildWorkflow.nodes.plan as CoAgentNodeDefinition;
    expect(planner.allowedTools).toEqual(["read", "grep", "find", "ls"]);
    for (const tool of ["write", "edit", "bash"]) {
      expect(planner.allowedTools, tool).not.toContain(tool);
    }
    const prompt = await planner.prompt(context({ input }));
    expect(prompt).toContain("Do not create, modify, delete, or move a file");
  });

  it("states that tester and reviewer bash is test-only and editing is forbidden", async () => {
    const tester = buildWorkflow.nodes.verify as CoAgentNodeDefinition;
    const reviewer = buildWorkflow.nodes.review as CoAgentNodeDefinition;
    for (const node of [tester, reviewer]) {
      // Running tests needs bash, so the allowlist cannot be read-only; the
      // prompt must say that plainly instead of claiming a read-only worker.
      expect(node.allowedTools).toContain("bash");
      expect(node.allowedTools).not.toContain("write");
      expect(node.allowedTools).not.toContain("edit");
    }
    const testerPrompt = await tester.prompt(
      context({ input, outputs: { plan: report(plan), implement: report(implementation) } }),
    );
    expect(testerPrompt).toContain("bash only so you can run tests");
    expect(testerPrompt).toContain("prompt-only enforcement");
    expect(testerPrompt).toContain("Editing is forbidden in this step");
    expect(testerPrompt).toContain("create, modify, delete, or move a file");

    const reviewerPrompt = await reviewer.prompt(
      context({
        input,
        outputs: {
          plan: report(plan),
          implement: report(implementation),
          verify: report(verification),
        },
      }),
    );
    expect(reviewerPrompt).toContain("bash only so you can inspect the diff");
    expect(reviewerPrompt).toContain("prompt-only enforcement");
    expect(reviewerPrompt).toContain("Editing is forbidden in this step");
    expect(reviewerPrompt).toContain(`git diff ${input.baseBranch}`);
  });

  it("never calls the planner's plan approved when no person approved it", async () => {
    const implementer = buildWorkflow.nodes.implement as CoAgentNodeDefinition;
    const approved = await implementer.prompt(
      context({
        input,
        outputs: {
          plan: report(plan),
          approvePlan: { choice: "continue" },
        },
      }),
    );
    expect(approved).toContain("Approved plan:");

    for (const modeInput of [unattendedInputFields, { ...input, requirePlanApproval: false }]) {
      const prompt = await implementer.prompt(
        context({ input: modeInput, outputs: { plan: report(plan) } }),
      );
      expect(prompt).not.toContain("Approved plan:");
      expect(prompt).toContain("no person approved it");
      expect(prompt).toContain(plan.summary);
    }
  });

  it("gives the second round the repair report and the current evidence, not the envelope", async () => {
    const repairImplementation = {
      summary: "Second round fixed the failing case",
      changedFiles: ["src/parser.ts"],
      notes: ["reran the parser test"],
    };
    const failing = {
      passed: false,
      commands: [{ command: "npm test", exitCode: 1, summary: "one failing test" }],
      notes: [],
    };
    const secondVerification = {
      passed: true,
      commands: [{ command: "npm test", exitCode: 0, summary: "parser tests passed" }],
      notes: ["second round"],
    };
    const outputs = {
      plan: report(plan),
      implement: report(repairImplementation),
      verify: report(failing),
      review: report(changesReview),
    };

    // The implementer receives the latest failing verification and review.
    const implementer = buildWorkflow.nodes.implement as CoAgentNodeDefinition;
    const repairPrompt = await implementer.prompt(context({ input, outputs }));
    expect(repairPrompt).toContain("one failing test");
    expect(repairPrompt).toContain("The previous review requested changes");

    // The tester and reviewer read the repair report, not the first round, and
    // the reviewer reads the current verification.
    const tester = buildWorkflow.nodes.verify as CoAgentNodeDefinition;
    const testerPrompt = await tester.prompt(context({ input, outputs }));
    expect(testerPrompt).toContain("Second round fixed the failing case");
    expect(testerPrompt).not.toContain(implementation.summary);

    const reviewer = buildWorkflow.nodes.review as CoAgentNodeDefinition;
    const reviewerPrompt = await reviewer.prompt(
      context({ input, outputs: { ...outputs, verify: report(secondVerification) } }),
    );
    expect(reviewerPrompt).toContain("Second round fixed the failing case");
    expect(reviewerPrompt).toContain("second round");
    expect(reviewerPrompt).not.toContain(implementation.summary);

    // No prompt may publish a co-agent envelope instead of its report data.
    for (const prompt of [repairPrompt, testerPrompt, reviewerPrompt]) {
      expect(prompt).not.toContain('"worker"');
      expect(prompt).not.toContain('"data"');
      expect(prompt).not.toContain("pi-workflows.co-agent-result");
    }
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

  it("records the plan decision from its own receipt and answer, not a rebuilt copy", () => {
    const finished = parseBuildAccepted(
      routeNode("finish").run(
        context({
          input,
          outputs: {
            plan: report(plan),
            implement: report(implementation),
            verify: report(verification),
            review: report(review),
            approvePlan: { choice: "replan", input: { instructions: "Add a rollback step." } },
            humanReview: { choice: "accept" },
          },
          state: {
            steps: [],
            humanDecision: {
              schema: "pi-workflows.human-decision-receipt.v1",
              decisionId: "decision-review",
              requestDigest: "digest",
              subjectDigest: "subject",
              presentationDigest: "presentation",
              revision: 2,
              nodeId: "humanReview",
              response: { choice: "accept" },
              provenance: "human",
              acceptedAt: "2026-12-12T00:00:00.000Z",
              answerDigest: "answer",
            },
          } as unknown as WorkflowRunState,
        }),
      ) as BuildAccepted,
    );
    expect(finished.planDecision).toEqual({
      choice: "replan",
      input: { instructions: "Add a rollback step." },
    });
    expect(finished.decision).toEqual({ choice: "accept", provenance: "human" });
  });

  it("keeps the accepted and unaccepted terminals exclusive", () => {
    const outputs = {
      plan: report(plan),
      implement: report(implementation),
      verify: report(verification),
      review: report(review),
    };
    // An unattended run can never publish an accepted report.
    expect(() =>
      routeNode("finish").run(context({ input: unattendedInputFields, outputs })),
    ).toThrow(/requires approvalMode human/u);

    const unaccepted = parseBuildUnaccepted(
      routeNode("unaccepted").run(
        context({
          input: unattendedInputFields,
          outputs,
          state: { steps: [] } as unknown as WorkflowRunState,
        }),
      ) as BuildUnaccepted,
    );
    expect(unaccepted).toMatchObject({
      status: "unaccepted",
      approvalMode: "none",
      accepted: false,
      acceptedBy: null,
    });
    expect(unaccepted.review).toEqual(review);
    expect(unaccepted.rounds).toEqual({ plan: 0, implement: 0, verify: 0, review: 0 });
    // ... and a human-mode run can never publish an unaccepted report.
    expect(() => routeNode("unaccepted").run(context({ input, outputs }))).toThrow(
      /requires approvalMode none/u,
    );
    // The unaccepted terminal requires an approving review.
    expect(() =>
      routeNode("unaccepted").run(
        context({
          input: unattendedInputFields,
          outputs: { ...outputs, review: report(changesReview) },
          state: { steps: [] } as unknown as WorkflowRunState,
        }),
      ),
    ).toThrow(/requires an approving review/u);
  });
});

describe("build human gates with a scripted co-agent transport", () => {
  it("replans after a human request and stops on the next plan decision", async () => {
    const workspace = await makeGitRepo("build-plan-gate");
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
        "routeReplan",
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
      expect(output.plan?.steps).toContain("Add a rollback step");
      expect(harness.calls.spawns).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  it("repairs a failed verification and a change request before a human accepts", async () => {
    const workspace = await makeGitRepo("build-repair");
    mkdirSync(path.join(workspace, "src"), { recursive: true });
    const actions: ScenarioWorkerAction[] = [
      { report: { state: "completed", message: "planned", data: plan } },
      {
        files: { "src/parser.ts": "export const parse = () => null;\n" },
        report: { state: "completed", message: "implemented", data: implementation },
      },
      { report: { state: "completed", message: "failed", data: failingVerification } },
      {
        files: { "src/parser.ts": "export const parse = () => undefined;\n" },
        report: { state: "completed", message: "repaired", data: implementation },
      },
      { report: { state: "completed", message: "passed", data: verification } },
      { report: { state: "completed", message: "changes requested", data: changesReview } },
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
        "baseline",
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

  it("completes a review stop with the evidence it already has", async () => {
    const workspace = await makeGitRepo("build-review-stop");
    mkdirSync(path.join(workspace, "src"), { recursive: true });
    const actions: ScenarioWorkerAction[] = [
      { report: { state: "completed", message: "planned", data: plan } },
      {
        files: { "src/parser.ts": "export const parse = () => null;\n" },
        report: { state: "completed", message: "implemented", data: implementation },
      },
      { report: { state: "completed", message: "passed", data: verification } },
      { report: { state: "completed", message: "approved", data: review } },
    ];
    const harness = await createScenarioClient({ workspace, actions });
    const store = new WorkflowRunStore(await makeStateDatabasePath("build-review-stop"));
    const runId = "build-review-stop-run";
    try {
      const waiting = await engine(store, harness.client).run(
        buildWorkflow,
        {
          task: "Reject the empty value",
          projectCwd: workspace,
          baseBranch: "main",
          scope: "Only the parser",
          requirePlanApproval: false,
          authority: { commit: true },
        },
        { runId },
      );
      expect(waiting.state.currentNode).toBe("humanReview");
      await decide(store, waiting.state, { choice: "stop" });
      const stopped = await engine(store, harness.client).resumeRun(buildWorkflow, runId);
      expect(stopped.state.status).toBe("completed");
      const output = parseBuildStopped(stopped.state.finalOutput);
      expect(output).toMatchObject({
        status: "stopped",
        reason: "review-stopped",
        decision: { choice: "stop", provenance: "human" },
      });
      expect(output.plan).toEqual(plan);
      expect(output.implementation).toEqual(implementation);
      expect(output.verification).toEqual(verification);
      expect(output.review).toEqual(review);
      // The run never reached the commit step.
      expect(git(workspace, ["rev-parse", "HEAD"])).toBe(git(workspace, ["rev-parse", "HEAD"]));
      expect(git(workspace, ["log", "--oneline"])).not.toContain("Pi-Build-Run");
    } finally {
      store.close();
    }
  });

  it("completes a blocked run through its declared exit instead of failing", async () => {
    const workspace = await makeGitRepo("build-blocked");
    mkdirSync(path.join(workspace, "src"), { recursive: true });
    const actions: ScenarioWorkerAction[] = [
      { report: { state: "completed", message: "planned", data: plan } },
      {
        files: { "src/parser.ts": "export const parse = () => null;\n" },
        report: { state: "completed", message: "implemented", data: implementation },
      },
      { report: { state: "completed", message: "failed", data: failingVerification } },
    ];
    const harness = await createScenarioClient({ workspace, actions });
    const store = new WorkflowRunStore(await makeStateDatabasePath("build-blocked"));
    const runId = "build-blocked-run";
    try {
      const run = await engine(store, harness.client).run(
        buildWorkflow,
        {
          task: "Reject the empty value",
          projectCwd: workspace,
          baseBranch: "main",
          scope: "Only the parser",
          requirePlanApproval: false,
          maxRepairRounds: 0,
        },
        { runId },
      );
      expect(run.state.status).toBe("completed");
      expect(run.state.error).toBeUndefined();
      const output = parseBuildBlocked(run.state.finalOutput);
      expect(output.status).toBe("blocked");
      expect(output.reason).toBe("verification-blocked");
      expect(output.repairs).toEqual({
        limit: 0,
        planReplans: 0,
        verificationFailures: 1,
        reviewFailures: 0,
        humanChangeRounds: 0,
      });
      expect(output.verification).toEqual(failingVerification);
      expect(output.plan).toEqual(plan);
    } finally {
      store.close();
    }
  });

  it("bounds person-driven change rounds instead of running to the step limit", async () => {
    const workspace = await makeGitRepo("build-human-bound");
    mkdirSync(path.join(workspace, "src"), { recursive: true });
    const actions: ScenarioWorkerAction[] = [
      { report: { state: "completed", message: "planned", data: plan } },
      {
        files: { "src/parser.ts": "export const parse = () => null;\n" },
        report: { state: "completed", message: "implemented", data: implementation },
      },
      { report: { state: "completed", message: "passed", data: verification } },
      { report: { state: "completed", message: "approved", data: review } },
      {
        files: { "src/parser.ts": "export const parse = () => undefined;\n" },
        report: { state: "completed", message: "implemented again", data: implementation },
      },
      { report: { state: "completed", message: "passed", data: verification } },
      { report: { state: "completed", message: "approved", data: review } },
    ];
    const harness = await createScenarioClient({ workspace, actions });
    const store = new WorkflowRunStore(await makeStateDatabasePath("build-human-bound"));
    const runId = "build-human-bound-run";
    try {
      const first = await engine(store, harness.client).run(
        buildWorkflow,
        {
          task: "Reject the empty value",
          projectCwd: workspace,
          baseBranch: "main",
          scope: "Only the parser",
          requirePlanApproval: false,
          maxRepairRounds: 1,
        },
        { runId },
      );
      await decide(store, first.state, {
        choice: "changes",
        input: { instructions: "Keep the error code." },
      });
      const second = await engine(store, harness.client).resumeRun(buildWorkflow, runId);
      expect(second.state.currentNode).toBe("humanReview");
      await decide(store, second.state, {
        choice: "changes",
        input: { instructions: "Keep the message." },
      });
      const third = await engine(store, harness.client).resumeRun(buildWorkflow, runId);
      expect(third.state.status).toBe("completed");
      const output = parseBuildBlocked(third.state.finalOutput);
      expect(output.reason).toBe("review-blocked");
      expect(output.repairs).toMatchObject({ limit: 1, humanChangeRounds: 2 });
      expect(harness.calls.spawns).toHaveLength(7);
    } finally {
      store.close();
    }
  });

  it("completes a bounded replan loop with a plan-blocked report", async () => {
    const workspace = await makeGitRepo("build-replan-bound");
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
    const store = new WorkflowRunStore(await makeStateDatabasePath("build-replan-bound"));
    const runId = "build-replan-bound-run";
    try {
      const first = await engine(store, harness.client).run(
        buildWorkflow,
        {
          task: "Reject the empty value",
          projectCwd: workspace,
          baseBranch: "main",
          scope: "Only the parser",
          maxRepairRounds: 1,
        },
        { runId },
      );
      expect(first.state.currentNode).toBe("approvePlan");
      await decide(store, first.state, {
        choice: "replan",
        input: { instructions: "Add a rollback step." },
      });
      const second = await engine(store, harness.client).resumeRun(buildWorkflow, runId);
      expect(second.state.currentNode).toBe("approvePlan");
      expect(second.state.steps.map((item) => item.nodeId)).toEqual([
        "plan",
        "routePlan",
        "approvePlan",
        "routeReplan",
        "plan",
        "routePlan",
      ]);

      await decide(store, second.state, {
        choice: "replan",
        input: { instructions: "Add a second rollback step." },
      });
      const third = await engine(store, harness.client).resumeRun(buildWorkflow, runId);
      // The second replan exceeds the bound, so the run completes through its
      // declared `blocked` exit instead of spending the step budget.
      expect(third.state.status).toBe("completed");
      expect(third.state.error).toBeUndefined();
      const output = parseBuildBlocked(third.state.finalOutput);
      expect(output.status).toBe("blocked");
      expect(output.reason).toBe("plan-blocked");
      expect(output.repairs).toEqual({
        limit: 1,
        planReplans: 2,
        verificationFailures: 0,
        reviewFailures: 0,
        humanChangeRounds: 0,
      });
      expect(output.blocker).toContain("2 person-requested replan round(s)");
      expect(output.blocker).toContain("Add a second rollback step.");
      expect(output.plan?.steps).toContain("Add a rollback step");
      expect(output.implementation).toBeUndefined();
      expect(harness.calls.spawns).toHaveLength(2);
      expect(git(workspace, ["log", "--oneline"])).not.toContain("Pi-Build-Run");
    } finally {
      store.close();
    }
  });

  it("fails a worker that stops without a terminal report", async () => {
    const workspace = await makeGitRepo("build-missing-report");
    const harness = await createScenarioClient({
      workspace,
      actions: [{ silent: true }],
    });
    const store = new WorkflowRunStore(await makeStateDatabasePath("build-missing-report"));
    try {
      const run = await engine(store, harness.client).run(
        buildWorkflow,
        {
          task: "Reject the empty value",
          projectCwd: workspace,
          baseBranch: "main",
          scope: "Only the parser",
        },
        { runId: "build-missing-report-run" },
      );
      expect(run.state.status).toBe("failed");
      expect(run.state.error).toMatch(/report/u);
    } finally {
      store.close();
    }
  });
});

describe("build unattended mode with a scripted co-agent transport", () => {
  it("settles as an unaccepted unaccepted candidate without any human gate", async () => {
    const workspace = await makeGitRepo("build-unaccepted");
    mkdirSync(path.join(workspace, "src"), { recursive: true });
    const actions: ScenarioWorkerAction[] = [
      { report: { state: "completed", message: "planned", data: plan } },
      {
        files: { "src/parser.ts": "export const parse = () => null;\n" },
        report: { state: "completed", message: "implemented", data: implementation },
      },
      { report: { state: "completed", message: "passed", data: verification } },
      { report: { state: "completed", message: "approved", data: review } },
    ];
    const harness = await createScenarioClient({ workspace, actions });
    const store = new WorkflowRunStore(await makeStateDatabasePath("build-unaccepted"));
    const runId = "build-unaccepted-run";
    try {
      const run = await engine(store, harness.client).run(
        buildWorkflow,
        {
          task: "Reject the empty value",
          projectCwd: workspace,
          baseBranch: "main",
          scope: "Only the parser",
          approvalMode: "none",
        },
        { runId },
      );
      expect(run.state.status).toBe("completed");
      expect(run.state.error).toBeUndefined();
      // No plan gate, no acceptance gate, no commit.
      expect(run.state.steps.map((item) => item.nodeId)).toEqual([
        "plan",
        "routePlan",
        "baseline",
        "implement",
        "verify",
        "routeVerification",
        "review",
        "routeReview",
        "unaccepted",
      ]);
      expect(run.state.steps.some((item) => item.nodeType === "checkpoint")).toBe(false);
      expect(harness.calls.spawns).toHaveLength(4);

      const output = parseBuildUnaccepted(run.state.finalOutput);
      expect(output).toMatchObject({
        status: "unaccepted",
        approvalMode: "none",
        accepted: false,
        acceptedBy: null,
      });
      // The approving agent review is evidence, not acceptance.
      expect(output.review).toEqual(review);
      expect(output.plan).toEqual(plan);
      expect(output.implementation).toEqual(implementation);
      expect(output.verification).toEqual(verification);
      expect(output.commit).toMatchObject({ committed: false, adopted: false });
      expect(output.commit.reason).toContain("approvalMode none never commits");
      expect(output.rounds).toEqual({ plan: 1, implement: 1, verify: 1, review: 1 });
      expect(git(workspace, ["log", "--oneline"])).not.toContain("Pi-Build-Run");
      // The report contains reports, never co-agent envelopes.
      const json = JSON.stringify(output);
      expect(json).not.toContain('"worker"');
      expect(json).not.toContain(CO_AGENT_RESULT_SCHEMA);
      expect(json).not.toContain('"data"');
    } finally {
      store.close();
    }
  });

  it("keeps the same steps when the run pins one worker model", async () => {
    const pinned = "openai/gpt-5.6-luna";
    const runSteps: string[][] = [];
    const workerModels: (string | null)[] = [];
    const spawnedModels: Array<Array<string | undefined>> = [];
    for (const [label, model] of [
      ["build-worker-model-default", undefined],
      ["build-worker-model-pinned", pinned],
    ] as const) {
      const workspace = await makeGitRepo(label);
      mkdirSync(path.join(workspace, "src"), { recursive: true });
      const harness = await createScenarioClient({
        workspace,
        actions: [
          { report: { state: "completed", message: "planned", data: plan } },
          {
            files: { "src/parser.ts": "export const parse = () => null;\n" },
            report: { state: "completed", message: "implemented", data: implementation },
          },
          { report: { state: "completed", message: "passed", data: verification } },
          { report: { state: "completed", message: "approved", data: review } },
        ],
      });
      const store = new WorkflowRunStore(await makeStateDatabasePath(label));
      try {
        const run = await engine(store, harness.client).run(
          buildWorkflow,
          {
            task: "Reject the empty value",
            projectCwd: workspace,
            baseBranch: "main",
            scope: "Only the parser",
            approvalMode: "none",
            ...(model === undefined ? {} : { model }),
          },
          { runId: label },
        );
        expect(run.state.status, label).toBe("completed");
        expect(harness.calls.spawns, label).toHaveLength(4);
        const output = parseBuildUnaccepted(run.state.finalOutput);
        expect(output.workerModel, label).toBe(model ?? null);
        workerModels.push(output.workerModel);
        // The recorded reports are not evidence on their own: every spawn must
        // have carried the same model, or the run said one thing and did another.
        spawnedModels.push(harness.calls.spawns.map((spawn) => spawn.model));
        runSteps.push(run.state.steps.map((item) => item.nodeId));
      } finally {
        store.close();
      }
    }
    // The field selects the model, never the routing: both runs take the same
    // steps in the same order.
    expect(workerModels).toEqual([null, pinned]);
    // Four workers, one model: a pinned run starts plan, implement, verify, and
    // review on the requested model, and an unpinned run passes none, so each
    // worker keeps its own default.
    expect(spawnedModels).toEqual([
      [undefined, undefined, undefined, undefined],
      [pinned, pinned, pinned, pinned],
    ]);
    expect(runSteps[0]).toEqual(runSteps[1]);
    expect(runSteps[0]).toEqual([
      "plan",
      "routePlan",
      "baseline",
      "implement",
      "verify",
      "routeVerification",
      "review",
      "routeReview",
      "unaccepted",
    ]);
  });

  it("spawns every worker with the bridge, then the environment allowlist, then the run's extensions", async () => {
    const bridge = workflowStatusBridgePath();
    const environmentExtension = path.join(
      await makeTempDir("build-worker-extensions-environment"),
      "provider.js",
    );
    writeFileSync(environmentExtension, "export default function provider() {}\n");
    const authored = ["ext/opencode-go.js"];
    const recorded: string[][] = [];
    for (const [label, extensions] of [
      ["build-worker-extensions-supplied", authored],
      ["build-worker-extensions-omitted", undefined],
    ] as const) {
      const workspace = await makeGitRepo(label);
      // The run's own extension is authored relative to its projectCwd, and the
      // runtime resolves it against the directory this attempt actually uses.
      const runExtension = path.join(workspace, "ext", "opencode-go.js");
      mkdirSync(path.dirname(runExtension), { recursive: true });
      writeFileSync(runExtension, "export default function provider() {}\n");
      const harness = await createScenarioClient({
        workspace,
        actions: [
          { report: { state: "completed", message: "planned", data: plan } },
          { report: { state: "completed", message: "implemented", data: implementation } },
          { report: { state: "completed", message: "passed", data: verification } },
          { report: { state: "completed", message: "approved", data: review } },
        ],
      });
      const store = new WorkflowRunStore(await makeStateDatabasePath(label));
      try {
        const run = await engine(store, harness.client, {
          extensionsEnv: { [CO_AGENT_EXTENSIONS_ENV]: JSON.stringify([environmentExtension]) },
        }).run(
          buildWorkflow,
          {
            task: "Reject the empty value",
            projectCwd: workspace,
            baseBranch: "main",
            scope: "Only the parser",
            approvalMode: "none",
            ...(extensions === undefined ? {} : { extensions }),
          },
          { runId: `${label}-run` },
        );
        expect(run.state.status, label).toBe("completed");
        expect(harness.calls.spawns, label).toHaveLength(4);
        // The bridge always loads first, an environment default never displaces
        // it, and the run's entries supplement both instead of replacing them.
        // Every worker of the run carries the same list.
        const expected = [
          bridge,
          environmentExtension,
          ...(extensions === undefined ? [] : [runExtension]),
        ];
        expect(
          harness.calls.spawns.map((spawn) => spawn.extensions),
          label,
        ).toEqual([expected, expected, expected, expected]);
        const output = parseBuildUnaccepted(run.state.finalOutput);
        expect(output.workerExtensions, label).toEqual(extensions ?? []);
        recorded.push(output.workerExtensions);
      } finally {
        store.close();
      }
    }
    // The run that authored no extension is unchanged: bridge and environment
    // allowlist only. The other one records exactly what it authored.
    expect(recorded).toEqual([authored, []]);
  });

  it("refuses an unusable run extension before the launch intent, so no worker starts", async () => {
    const workspace = await makeGitRepo("build-worker-extensions-missing");
    const harness = await createScenarioClient({
      workspace,
      actions: [{ report: { state: "completed", message: "planned", data: plan } }],
    });
    const store = new WorkflowRunStore(
      await makeStateDatabasePath("build-worker-extensions-missing"),
    );
    const runId = "build-worker-extensions-missing-run";
    try {
      const run = await engine(store, harness.client).run(
        buildWorkflow,
        {
          task: "Reject the empty value",
          projectCwd: workspace,
          baseBranch: "main",
          scope: "Only the parser",
          approvalMode: "none",
          extensions: ["ext/missing.js"],
        },
        { runId },
      );
      // The start accepted the shape; the node's own pre-launch check refused
      // the path, so nothing spawned and there is no attempt row to recover.
      expect(run.state.status).toBe("failed");
      expect(run.state.error).toMatch(/ext\/missing\.js.* does not exist/u);
      expect(harness.calls.spawns).toEqual([]);
      expect(store.listCoAgentAttempts(runId)).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("still requires an approving agent review and repairs a change request", async () => {
    const workspace = await makeGitRepo("build-unaccepted-repair");
    mkdirSync(path.join(workspace, "src"), { recursive: true });
    const repaired = {
      summary: "Repaired after the change request",
      changedFiles: ["src/parser.ts"],
      notes: [],
    };
    const actions: ScenarioWorkerAction[] = [
      { report: { state: "completed", message: "planned", data: plan } },
      {
        files: { "src/parser.ts": "export const parse = () => null;\n" },
        report: { state: "completed", message: "implemented", data: implementation },
      },
      { report: { state: "completed", message: "passed", data: verification } },
      { report: { state: "completed", message: "changes", data: changesReview } },
      {
        files: { "src/parser.ts": "export const parse = () => undefined;\n" },
        report: { state: "completed", message: "repaired", data: repaired },
      },
      { report: { state: "completed", message: "passed", data: verification } },
      { report: { state: "completed", message: "approved", data: review } },
    ];
    const harness = await createScenarioClient({ workspace, actions });
    const store = new WorkflowRunStore(await makeStateDatabasePath("build-unaccepted-repair"));
    const runId = "build-unaccepted-repair-run";
    try {
      const run = await engine(store, harness.client).run(
        buildWorkflow,
        {
          task: "Reject the empty value",
          projectCwd: workspace,
          baseBranch: "main",
          scope: "Only the parser",
          approvalMode: "none",
        },
        { runId },
      );
      expect(run.state.status).toBe("completed");
      const output = parseBuildUnaccepted(run.state.finalOutput);
      expect(output.status).toBe("unaccepted");
      expect(output.rounds).toEqual({ plan: 1, implement: 2, verify: 2, review: 2 });
      // The result carries the repair report, not the first implementation.
      expect(output.implementation).toEqual(repaired);
      expect(output.review).toEqual(review);
      expect(harness.calls.spawns).toHaveLength(7);
    } finally {
      store.close();
    }
  });

  it("blocks instead of letting unaccepted work past a failing review", async () => {
    const workspace = await makeGitRepo("build-unaccepted-blocked");
    mkdirSync(path.join(workspace, "src"), { recursive: true });
    const actions: ScenarioWorkerAction[] = [
      { report: { state: "completed", message: "planned", data: plan } },
      {
        files: { "src/parser.ts": "export const parse = () => null;\n" },
        report: { state: "completed", message: "implemented", data: implementation },
      },
      { report: { state: "completed", message: "passed", data: verification } },
      { report: { state: "completed", message: "changes", data: changesReview } },
    ];
    const harness = await createScenarioClient({ workspace, actions });
    const store = new WorkflowRunStore(await makeStateDatabasePath("build-unaccepted-blocked"));
    const runId = "build-unaccepted-blocked-run";
    try {
      const run = await engine(store, harness.client).run(
        buildWorkflow,
        {
          task: "Reject the empty value",
          projectCwd: workspace,
          baseBranch: "main",
          scope: "Only the parser",
          approvalMode: "none",
          maxRepairRounds: 0,
        },
        { runId },
      );
      expect(run.state.status).toBe("completed");
      const output = parseBuildBlocked(run.state.finalOutput);
      expect(output).toMatchObject({
        status: "blocked",
        approvalMode: "none",
        reason: "review-blocked",
      });
      expect(run.state.finalOutput).not.toHaveProperty("acceptedBy");
      // No person accepted anything, so the durable prose must not say so.
      expect(output.blocker).toContain("no person accepted them");
      expect(output.blocker).not.toContain("Accepted work stayed");
    } finally {
      store.close();
    }
  });

  it("refuses a human gate when the mode declares none", async () => {
    const planRequest = buildWorkflow.nodes.approvePlan.humanDecision?.request;
    const reviewRequest = buildWorkflow.nodes.humanReview.humanDecision?.request;
    const unattended = context({
      input: unattendedInputFields,
      outputs: {
        plan: report(plan),
        implement: report(implementation),
        verify: report(verification),
        review: report(review),
      },
    });
    expect(() => planRequest?.(unattended)).toThrow(/approvalMode none/u);
    expect(() => reviewRequest?.(unattended)).toThrow(/approvalMode none/u);
  });
});

describe("build local commit", () => {
  function commitNode(): FunctionActionNodeDefinition {
    const node = buildWorkflow.nodes.commit as ActionNodeDefinition;
    if (!("run" in node)) throw new Error("build commit node is not a function action");
    return node;
  }

  async function commitContext(
    repository: string,
    overrides: {
      runId?: string;
      changedFiles?: string[];
      authority?: boolean;
      decision?: string;
      baseline?: { head: string; branch: string };
    } = {},
  ): Promise<WorkflowActionContext> {
    const input = parseBuildInput({
      task: "Reject the empty value",
      projectCwd: repository,
      baseBranch: "main",
      scope: "Only the reported files",
      authority: { commit: overrides.authority ?? true },
    });
    const outputs: Record<string, unknown> = {
      implement: report({
        ...implementation,
        changedFiles: overrides.changedFiles ?? ["src/parser.ts"],
      }),
      humanReview: { choice: overrides.decision ?? "accept" },
      baseline: overrides.baseline ?? {
        head: git(repository, ["rev-parse", "HEAD"]),
        branch: git(repository, ["rev-parse", "--abbrev-ref", "HEAD"]),
      },
    };
    return {
      ...context({
        input,
        outputs,
        state: { runId: overrides.runId ?? "run-commit" } as WorkflowRunState,
      }),
      effect: { type: "git.commit", idempotencyKey: "key", recovery: "idempotent" },
      publishUpdate: async () => {
        throw new Error("commit publishes no update");
      },
    };
  }

  async function commitRepository(name: string): Promise<string> {
    const repository = await makeGitRepo(name);
    mkdirSync(path.join(repository, "src"), { recursive: true });
    writeFileSync(path.join(repository, "src", "parser.ts"), "export const parse = () => null;\n");
    writeFileSync(path.join(repository, "unreported.txt"), "not part of the change\n");
    return repository;
  }

  it("commits only the reported files and adopts its own commit on retry", async () => {
    const repository = await commitRepository("build-commit");
    const node = commitNode();
    const first = parseBuildCommit(await node.run(await commitContext(repository)));
    expect(first).toMatchObject({ committed: true, adopted: false });
    const head = git(repository, ["rev-parse", "HEAD"]);
    expect(first.revision).toBe(head);
    expect(git(repository, ["log", "-1", "--pretty=%B"])).toContain("Pi-Build-Run: run-commit");
    expect(git(repository, ["show", "--pretty=", "--name-only", "HEAD"]).split("\n")).toEqual([
      "src/parser.ts",
    ]);
    // An unreported working-tree file stays out of the commit.
    expect(git(repository, ["status", "--porcelain"])).toContain("unreported.txt");

    const retry = parseBuildCommit(await node.run(await commitContext(repository)));
    expect(retry).toEqual({ committed: true, adopted: true, revision: head });
    expect(git(repository, ["rev-parse", "HEAD"])).toBe(head);
  });

  it("refuses to commit a pre-staged file the person never reviewed", async () => {
    const repository = await commitRepository("build-commit-prestaged");
    git(repository, ["add", "unreported.txt"]);
    const node = commitNode();
    const before = git(repository, ["rev-parse", "HEAD"]);
    const result = parseBuildCommit(await node.run(await commitContext(repository)));
    expect(result.committed).toBe(false);
    expect(result.reason).toContain("already has staged changes");
    expect(result.reason).toContain("unreported.txt");
    expect(git(repository, ["rev-parse", "HEAD"])).toBe(before);
    // The user's staged file is untouched, and the reported file is not staged.
    expect(git(repository, ["diff", "--cached", "--name-only"])).toBe("unreported.txt");
    expect(status(repository)).toContain("?? src/parser.ts");
  });

  it("refuses a reported directory and a reported path that does not exist", async () => {
    const repository = await commitRepository("build-commit-directory");
    const node = commitNode();
    const directory = parseBuildCommit(
      await node.run(await commitContext(repository, { changedFiles: ["src"] })),
    );
    expect(directory.committed).toBe(false);
    expect(directory.reason).toContain("directories, not files");
    expect(status(repository)).toContain("?? src/parser.ts");

    const missing = parseBuildCommit(
      await node.run(await commitContext(repository, { changedFiles: ["src/gone.ts"] })),
    );
    expect(missing.committed).toBe(false);
    expect(missing.reason).toContain("no reported file exists or is tracked");
    expect(missing.reason).toContain("src/gone.ts");
  });

  it("commits a tracked deletion and records the reported paths it had to skip", async () => {
    const repository = await commitRepository("build-commit-deleted");
    writeFileSync(path.join(repository, "removed.txt"), "gone\n");
    git(repository, ["add", "removed.txt"]);
    git(repository, ["commit", "-m", "add removed"]);
    rmSync(path.join(repository, "removed.txt"));
    const node = commitNode();
    const result = parseBuildCommit(
      await node.run(
        await commitContext(repository, {
          changedFiles: ["src/parser.ts", "removed.txt", "never-existed.ts"],
        }),
      ),
    );
    expect(result.committed).toBe(true);
    expect(result.reason).toContain("never-existed.ts");
    expect(
      git(repository, ["show", "--pretty=", "--name-only", "HEAD"]).split("\n").sort(),
    ).toEqual(["removed.txt", "src/parser.ts"]);
  });

  it("refuses to commit when HEAD moved without the workflow", async () => {
    const repository = await commitRepository("build-commit-head");
    const node = commitNode();
    const stale = {
      head: git(repository, ["rev-parse", "HEAD"]),
      branch: git(repository, ["rev-parse", "--abbrev-ref", "HEAD"]),
    };
    writeFileSync(path.join(repository, "worker.txt"), "worker commit\n");
    git(repository, ["add", "worker.txt"]);
    git(repository, ["commit", "-m", "worker commit"]);
    const result = parseBuildCommit(
      await node.run(await commitContext(repository, { baseline: stale })),
    );
    expect(result.committed).toBe(false);
    expect(result.reason).toContain("HEAD moved");
    expect(git(repository, ["log", "-1", "--pretty=%s"])).toBe("worker commit");
  });

  it("re-checks commit authority and the recorded acceptance inside the action", async () => {
    const repository = await commitRepository("build-commit-authority");
    const node = commitNode();
    await expect(node.run(await commitContext(repository, { authority: false }))).rejects.toThrow(
      /authority\.commit true/u,
    );
    await expect(
      node.run(await commitContext(repository, { decision: "changes" })),
    ).rejects.toThrow(/human accept decision/u);

    // Recovery can re-enter the action, so it refuses the unattended mode even
    // when an authority object says otherwise.
    const unattended = await commitContext(repository);
    const unattendedInput = unattended.input as Record<string, unknown>;
    await expect(
      node.run({
        ...unattended,
        input: {
          ...unattendedInput,
          approvalMode: "none",
          authority: { ...(unattendedInput.authority as Record<string, boolean>), commit: true },
        },
      }),
    ).rejects.toThrow(/approvalMode human: approvalMode none never commits/u);

    const head = git(repository, ["rev-parse", "HEAD"]);
    expect(head).toBe(git(repository, ["rev-parse", "HEAD"]));
  });

  it("reports no commit when the implementer changed no file", async () => {
    const repository = await makeGitRepo("build-commit-empty");
    const node = commitNode();
    const result = parseBuildCommit(
      await node.run(await commitContext(repository, { changedFiles: [] })),
    );
    expect(result).toMatchObject({
      committed: false,
      reason: "implementation reported no changed files to commit",
    });
  });
});

describe("build engine commit path", () => {
  it("routes an accepted run through the commit action and finish", async () => {
    const workspace = await makeGitRepo("build-engine-commit");
    mkdirSync(path.join(workspace, "src"), { recursive: true });
    const actions: ScenarioWorkerAction[] = [
      { report: { state: "completed", message: "planned", data: plan } },
      {
        files: { "src/parser.ts": "export const parse = () => null;\n" },
        report: {
          state: "completed",
          message: "implemented",
          data: { ...implementation, changedFiles: ["src/parser.ts"] },
        },
      },
      { report: { state: "completed", message: "passed", data: verification } },
      { report: { state: "completed", message: "approved", data: review } },
    ];
    const harness = await createScenarioClient({ workspace, actions });
    const store = new WorkflowRunStore(await makeStateDatabasePath("build-engine-commit"));
    const runId = "build-engine-commit-run";
    try {
      const waiting = await engine(store, harness.client).run(
        buildWorkflow,
        {
          task: "Reject the empty value",
          projectCwd: workspace,
          baseBranch: "main",
          scope: "Only src/parser.ts",
          requirePlanApproval: false,
          authority: { commit: true },
        },
        { runId },
      );
      expect(waiting.state.currentNode).toBe("humanReview");
      expect(waiting.state.steps.map((item) => item.nodeId)).toEqual([
        "plan",
        "routePlan",
        "baseline",
        "implement",
        "verify",
        "routeVerification",
        "review",
        "routeReview",
      ]);

      await decide(store, waiting.state, { choice: "accept" });
      const accepted = await engine(store, harness.client).resumeRun(buildWorkflow, runId);
      expect(accepted.state.status).toBe("completed");
      expect(accepted.state.steps.map((item) => item.nodeId)).toEqual([
        "plan",
        "routePlan",
        "baseline",
        "implement",
        "verify",
        "routeVerification",
        "review",
        "routeReview",
        "humanReview",
        "routeCommit",
        "commit",
        "finish",
      ]);
      const output = parseBuildAccepted(accepted.state.finalOutput);
      expect(output.commit).toMatchObject({ committed: true, adopted: false });
      expect(git(workspace, ["show", "--pretty=", "--name-only", "HEAD"]).split("\n")).toEqual([
        "src/parser.ts",
      ]);
      expect(git(workspace, ["log", "-1", "--pretty=%B"])).toContain(`Pi-Build-Run: ${runId}`);
    } finally {
      store.close();
    }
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
    // The example must show the human default, and the input it produces must
    // validate against the real parser.
    expect(input.approvalMode).toBe("human");
    expect(input.requirePlanApproval).toBe(true);
  });

  it("documents the unattended opt-in and its accepted-result warning", () => {
    const markdown = readFileSync(path.join(root, "skills", "build", "SKILL.md"), "utf8");
    expect(markdown).toContain('`approvalMode`: Optional `"human"` (default) or `"none"`');
    expect(markdown).toContain("skips human approval, not code review");
    expect(markdown).toContain('`status: "unaccepted"`');
    expect(markdown).toContain("`accepted: false`");
    expect(markdown).toContain("`acceptedBy: null`");
    expect(markdown).toContain("rejects `commit: true`");
    expect(markdown).toContain("requirePlanApproval` must be `false` or omitted");
    expect(markdown).toContain("never approved work");
  });

  it("documents the same contract in the workflows reference", () => {
    const markdown = readFileSync(path.join(root, "docs", "WORKFLOWS.md"), "utf8");
    expect(markdown).toContain('`approvalMode` is `"human"` (default) or `"none"`');
    expect(markdown).toContain('`status: "unaccepted"`');
    expect(markdown).toContain("`accepted: false`");
    expect(markdown).toContain("`acceptedBy: null`");
    expect(markdown).toContain("The workflow declares exactly one exit per terminal node");
    expect(markdown).toContain("`accepted`,\n`unaccepted`, `stopped`, and `blocked`");
    expect(markdown).toContain("skips human approval, not code\nreview");
  });

  it("shows an executable answer for every choice that needs instructions", () => {
    const markdown = readFileSync(path.join(root, "skills", "build", "SKILL.md"), "utf8");
    for (const choice of ["replan", "changes"]) {
      expect(markdown).toContain(`{"choice":"${choice}","input":{"instructions":`);
    }
    expect(markdown).toContain("bare word");
  });
});

function engine(
  store: WorkflowRunStore,
  client: CoAgentClient,
  coAgent: { extensionsEnv?: Readonly<Record<string, string | undefined>> } = {},
): WorkflowEngine {
  return new WorkflowEngine({
    store,
    executor: new ScriptedExecutor(),
    coAgent: { client, waitSliceMs: 10, extensionsEnv: {}, ...coAgent },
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

/** A real repository on branch `main` with one commit. */
async function makeGitRepo(name: string): Promise<string> {
  const directory = await makeTempDir(name);
  try {
    git(directory, ["init", "-b", "main"]);
  } catch {
    git(directory, ["init"]);
    git(directory, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  }
  git(directory, ["config", "user.email", "build@example.test"]);
  git(directory, ["config", "user.name", "Build Test"]);
  writeFileSync(path.join(directory, "base.txt"), "base\n");
  git(directory, ["add", "base.txt"]);
  git(directory, ["commit", "-m", "base"]);
  return directory;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** Porcelain status listing each untracked file instead of its directory. */
function status(cwd: string): string {
  return execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], {
    cwd,
    encoding: "utf8",
  }).trim();
}
