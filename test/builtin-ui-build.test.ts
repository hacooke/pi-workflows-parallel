import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { builtinWorkflowCatalog } from "../src/builtins/catalog.js";
import { BUILTIN_WORKFLOW_METADATA } from "../src/builtins/metadata.js";
import {
  UI_BUILD_ARTIFACT_CSP,
  UI_BUILD_ARTIFACT_MEDIA_TYPE,
  buildDesignArtifactManifest,
  defaultUiBuildArtifactRoot,
  designArtifactPath,
  parseDesignerReport,
  parseUxReview,
} from "../src/builtins/ui-build-artifact.js";
import {
  UI_BUILD_REPORT_SCHEMA,
  parseUiBuildAccepted,
  parseUiBuildBlocked,
  parseUiBuildInput,
  parseUiBuildStopped,
  parseUiBuildUnaccepted,
  validateDesignerReportForInput,
  type UiBuildAccepted,
  type UiBuildBlocked,
  type UiBuildInput,
  type UiBuildUnaccepted,
} from "../src/builtins/ui-build-contract.js";
import uiBuildWorkflow from "../src/builtins/ui-build.workflow.js";
import type { CoAgentClient } from "../src/workflows/co-agent/client.js";
import { coAgentReportDataIssues } from "../src/workflows/co-agent/report-schema.js";
import { compileWorkflowDefinition } from "../src/workflows/composition.js";
import { normalizeDecisionPresentation } from "../src/workflows/decision-presentation.js";
import { compute, defineWorkflow, includeWorkflow } from "../src/workflows/definition.js";
import { WorkflowEngine } from "../src/workflows/engine.js";
import { validateWorkflowDefinition } from "../src/workflows/graph.js";
import { HumanDecisionStore } from "../src/workflows/human-decision.js";
import { createDefinitionSnapshot, WorkflowRunStore } from "../src/workflows/store.js";
import {
  CO_AGENT_RESULT_SCHEMA,
  type CoAgentNodeDefinition,
  type CoAgentNodeResult,
  type ComputeNodeDefinition,
  type FunctionActionNodeDefinition,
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
    state: { steps: [], runId: "ui-test-run" } as unknown as WorkflowRunState,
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
  summary: "Redesign the settings screen",
  steps: ["Read the settings screen", "Add accessible toggles", "Cover the behaviour with a test"],
  files: ["src/settings.tsx", "test/settings.test.ts"],
  tests: ["npm test -- settings"],
  risks: ["A caller passes a custom label"],
};

const implementation = {
  summary: "Redesigned the settings screen with keyboard-accessible toggles",
  changedFiles: ["src/settings.tsx", "test/settings.test.ts"],
  notes: ["npm test -- settings passed"],
};

const verification = {
  passed: true,
  commands: [{ command: "npm test -- settings", exitCode: 0, summary: "settings tests passed" }],
  notes: [],
};

const failingVerification = {
  passed: false,
  commands: [{ command: "npm test -- settings", exitCode: 1, summary: "one failing test" }],
  notes: [],
};

const review = {
  verdict: "approve" as const,
  summary: "The change is focused and tested",
  findings: [],
};

const changesReview = {
  verdict: "changes_requested" as const,
  summary: "Needs one more test",
  findings: [{ path: "src/settings.tsx", severity: "warning" as const, summary: "Missing case" }],
};

const uxReview = {
  verdict: "approve" as const,
  summary: "The UI follows the design plan",
  findings: [],
};

const uxChangesReview = {
  verdict: "changes_requested" as const,
  summary: "Focus styling is missing",
  findings: [
    {
      area: "usability" as const,
      severity: "error" as const,
      summary: "The save button has no visible focus ring",
      path: "src/settings.tsx",
    },
  ],
};

const proposedOptions = [
  {
    id: "material",
    name: "Material",
    description: "Elevated surfaces and strong hierarchy",
    sampleSections: ["Option A: Material"],
  },
  {
    id: "liquid-glass",
    name: "Liquid Glass",
    description: "Translucent layered surfaces",
    sampleSections: ["Option B: Liquid Glass"],
  },
];

function designerReport(mode: "detected" | "proposed" | "selected" | "assumed", name: string) {
  return {
    summary: "A compact settings screen",
    designLanguage: {
      mode,
      name,
      evidence: mode === "detected" ? ["src/theme.ts"] : [],
      rationale: "Matches the repository's existing design language.",
    },
    options: mode === "proposed" || mode === "assumed" ? proposedOptions : [],
    screens: [
      {
        id: "settings",
        name: "Settings",
        purpose: "Edit account preferences",
        states: ["default", "saving"],
        files: ["src/settings.tsx"],
      },
    ],
    components: [
      {
        id: "toggle-row",
        name: "Toggle row",
        purpose: "One labelled preference",
        states: ["off", "on"],
        files: ["src/settings.tsx"],
      },
    ],
    tokens: {
      colors: [{ name: "surface", value: "#ffffff" }],
      typography: [{ name: "body", value: "16px/1.5 system-ui" }],
      spacing: [{ name: "sm", value: "8px" }],
      radius: [{ name: "md", value: "8px" }],
      motion: [{ name: "fast", value: "120ms ease-out" }],
    },
    accessibility: {
      contrast: ["Body text meets 4.5:1 contrast"],
      focus: ["Visible focus ring"],
      keyboard: ["Every toggle is reachable by keyboard"],
      semantic: ["Use labelled controls"],
      responsive: ["Layout stacks under 480px"],
    },
    assumptions: ["The existing theme module is the source of truth"],
    risks: ["The settings route is not covered by component tests"],
  };
}

const compliantHtml = `<!DOCTYPE html>
<html>
<head>
${UI_BUILD_ARTIFACT_CSP}
<title>Design plan</title>
<style>body { color: #111; background: #fff; }</style>
</head>
<body><main><section><h1>Settings</h1><p>Every preference is reachable by keyboard.</p><button type="button">Save</button></section></main></body>
</html>
`;

function manifestFixture(
  overrides: {
    round?: number;
    mode?: "detected" | "selected" | "assumed" | "proposed";
    name?: string;
  } = {},
) {
  const round = overrides.round ?? 1;
  const mode = overrides.mode ?? "selected";
  const name = overrides.name ?? "material";
  return buildDesignArtifactManifest({
    runId: "run-1",
    round,
    file: {
      path: `/abs/artifacts/run-1/design-plan-r${round}.html`,
      fileName: `design-plan-r${round}.html`,
      round,
      bytes: 321,
      sha256: "a".repeat(64),
      mediaType: UI_BUILD_ARTIFACT_MEDIA_TYPE,
      generatedAt: "2026-01-01T00:00:00.000Z",
    },
    report: parseDesignerReport(designerReport(mode, name)),
  });
}

function inputFields(artifactDir: string, overrides: Partial<UiBuildInput> = {}): UiBuildInput {
  return {
    task: "Redesign the settings screen",
    projectCwd: "/absolute/path/to/repository",
    baseBranch: "main",
    scope: "Only the settings screen and its test",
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
    artifactDir,
    ...overrides,
  };
}

function acceptedReport(overrides: Partial<UiBuildAccepted> = {}): UiBuildAccepted {
  return {
    schema: UI_BUILD_REPORT_SCHEMA,
    status: "accepted",
    approvalMode: "human",
    accepted: true,
    acceptedBy: "human",
    workerModel: null,
    workerExtensions: [],
    task: "Redesign the settings screen",
    projectCwd: "/absolute/path/to/repository",
    baseBranch: "main",
    scope: "Only the settings screen and its test",
    authority: {
      commit: false,
      push: false,
      openPullRequest: false,
      merge: false,
      release: false,
      deploy: false,
    },
    plan,
    designArtifact: manifestFixture(),
    implementation,
    verification,
    review,
    uxReview,
    designDecision: { choice: "approve", provenance: "human" },
    decision: { choice: "accept", provenance: "human" },
    commit: { committed: false, adopted: false, reason: "authority.commit is false" },
    rounds: { plan: 1, designer: 1, implement: 1, verify: 1, review: 1, uxReview: 1 },
    ...overrides,
  };
}

function blockedReport(overrides: Partial<UiBuildBlocked> = {}): UiBuildBlocked {
  return {
    schema: UI_BUILD_REPORT_SCHEMA,
    status: "blocked",
    approvalMode: "human",
    reason: "design-blocked",
    workerModel: null,
    workerExtensions: [],
    task: "Redesign the settings screen",
    projectCwd: "/absolute/path/to/repository",
    baseBranch: "main",
    scope: "Only the settings screen and its test",
    authority: {
      commit: false,
      push: false,
      openPullRequest: false,
      merge: false,
      release: false,
      deploy: false,
    },
    repairs: {
      limit: 2,
      planReplans: 0,
      designRounds: 3,
      verificationFailures: 0,
      reviewFailures: 0,
      uxReviewFailures: 0,
      humanChangeRounds: 0,
    },
    blocker: "ui-build repair limit is 2; 3 design round(s) exhausted it.",
    rounds: { plan: 1, designer: 3, implement: 0, verify: 0, review: 0, uxReview: 0 },
    ...overrides,
  };
}

function unacceptedReport(overrides: Partial<UiBuildUnaccepted> = {}): UiBuildUnaccepted {
  return {
    schema: UI_BUILD_REPORT_SCHEMA,
    status: "unaccepted",
    approvalMode: "none",
    accepted: false,
    acceptedBy: null,
    note: "An independent reviewing agent approved this change. No person accepted it.",
    workerModel: null,
    workerExtensions: [],
    task: "Redesign the settings screen",
    projectCwd: "/absolute/path/to/repository",
    baseBranch: "main",
    scope: "Only the settings screen and its test",
    authority: {
      commit: false,
      push: false,
      openPullRequest: false,
      merge: false,
      release: false,
      deploy: false,
    },
    plan,
    designArtifact: manifestFixture({ mode: "assumed", name: "material" }),
    implementation,
    verification,
    review,
    uxReview,
    commit: { committed: false, adopted: false, reason: "approvalMode none never commits" },
    rounds: { plan: 1, designer: 1, implement: 1, verify: 1, review: 1, uxReview: 1 },
    ...overrides,
  };
}

describe("built-in ui-build registration", () => {
  it("is a discoverable built-in at revision 1 with one metadata entry", () => {
    expect(builtinWorkflowCatalog.get("ui-build")).toMatchObject({
      id: "ui-build",
      revision: "1",
      discoverable: true,
    });
    expect(builtinWorkflowCatalog.get("ui-build")?.definition).toBe(uiBuildWorkflow);
    expect(BUILTIN_WORKFLOW_METADATA).toContainEqual({ id: "ui-build", revision: "1" });
    expect(builtinWorkflowCatalog.get("build")?.revision).toBe("1");
  });

  it("validates its graph, contract, node types, and one exit per terminal node", () => {
    expect(() => validateWorkflowDefinition(uiBuildWorkflow)).not.toThrow();
    expect(new Set(Object.values(uiBuildWorkflow.nodes).map((node) => node.nodeType))).toEqual(
      new Set(["co-agent", "compute", "checkpoint", "action"]),
    );
    expect(uiBuildWorkflow.name).toBe("ui-build");
    expect(uiBuildWorkflow.contractId).toBe("pi-workflows.ui-build.v1");
    expect(uiBuildWorkflow.maxSteps).toBe(200);
    expect(Object.keys(uiBuildWorkflow.exits ?? {}).sort()).toEqual([
      "accepted",
      "blocked",
      "stopped",
      "unaccepted",
    ]);
    const terminal = Object.keys(uiBuildWorkflow.nodes).filter(
      (nodeId) => !uiBuildWorkflow.edges.some((edge) => edge.from === nodeId),
    );
    expect(terminal.sort()).toEqual(
      Object.values(uiBuildWorkflow.exits ?? {})
        .map((exit) => exit.from)
        .sort(),
    );
    const host = defineWorkflow({
      name: "ui-build-host",
      startAt: "start",
      includes: { change: includeWorkflow(uiBuildWorkflow) },
      nodes: { start: compute({ run: () => ({}) }) },
      edges: [
        { from: "start", to: "change" },
        { from: "change.accepted", to: "start" },
        { from: "change.unaccepted", to: "start" },
        { from: "change.stopped", to: "start" },
        { from: "change.blocked", to: "start" },
      ],
    });
    expect(() => compileWorkflowDefinition(host)).not.toThrow();
  });

  it("pins all six workers to shared dynamic cwd, model, extension, and timeout resolvers", () => {
    const workerIds = ["plan", "designer", "implement", "verify", "review", "uxReview"];
    const input = inputFields("/abs/artifacts", {
      model: "openai/gpt-5.6-luna",
      extensions: ["ext/a.js"],
    });
    const pinned = context({ input });
    const unpinned = context({ input: inputFields("/abs/artifacts") });
    const cwdResolvers = new Set<unknown>();
    const modelResolvers = new Set<unknown>();
    const extensionResolvers = new Set<unknown>();
    const timeoutResolvers = new Set<unknown>();
    for (const nodeId of workerIds) {
      const node = uiBuildWorkflow.nodes[nodeId] as CoAgentNodeDefinition;
      expect(node.nodeType, nodeId).toBe("co-agent");
      expect(node.reportSchema, nodeId).toBeDefined();
      expect(node.validate, nodeId).toBeDefined();
      expect(node.skills, nodeId).toBeUndefined();
      expect(node.workerRetention, nodeId).toBe("on-failure");
      expect(typeof node.projectCwd, nodeId).toBe("function");
      expect(typeof node.model, nodeId).toBe("function");
      expect(typeof node.extensions, nodeId).toBe("function");
      expect(typeof node.timeoutMs, nodeId).toBe("function");
      cwdResolvers.add(node.projectCwd);
      modelResolvers.add(node.model);
      extensionResolvers.add(node.extensions);
      timeoutResolvers.add(node.timeoutMs);
      expect((node.projectCwd as (c: WorkflowNodeContext) => string)(pinned)).toBe(
        input.projectCwd,
      );
      expect((node.model as (c: WorkflowNodeContext) => string | undefined)(pinned)).toBe(
        "openai/gpt-5.6-luna",
      );
      expect(
        (node.model as (c: WorkflowNodeContext) => string | undefined)(unpinned),
      ).toBeUndefined();
      expect((node.extensions as (c: WorkflowNodeContext) => string[])(pinned)).toEqual([
        "ext/a.js",
      ]);
      expect((node.extensions as (c: WorkflowNodeContext) => string[])(unpinned)).toEqual([]);
      expect((node.timeoutMs as (c: WorkflowNodeContext) => number)(pinned)).toBe(30 * 60_000);
    }
    expect(cwdResolvers.size).toBe(1);
    expect(modelResolvers.size).toBe(1);
    expect(extensionResolvers.size).toBe(1);
    expect(timeoutResolvers.size).toBe(1);
    const planner = uiBuildWorkflow.nodes.plan as CoAgentNodeDefinition;
    expect(planner.allowedTools).toEqual(["read", "grep", "find", "ls"]);
    const designer = uiBuildWorkflow.nodes.designer as CoAgentNodeDefinition;
    expect(designer.allowedTools).toEqual(["read", "write", "grep", "find", "ls"]);
    const implementer = uiBuildWorkflow.nodes.implement as CoAgentNodeDefinition;
    expect(implementer.allowedTools).toEqual([
      "read",
      "write",
      "edit",
      "bash",
      "grep",
      "find",
      "ls",
    ]);
    for (const nodeId of ["verify", "review", "uxReview"]) {
      const node = uiBuildWorkflow.nodes[nodeId] as CoAgentNodeDefinition;
      expect(node.allowedTools, nodeId).toEqual(["read", "bash", "grep", "find", "ls"]);
    }
    const dynamicSnapshot = createDefinitionSnapshot(
      defineWorkflow({
        name: "ui-build-worker-snapshot",
        startAt: "designer",
        nodes: { designer },
        edges: [],
      }),
    );
    expect(dynamicSnapshot.nodes.designer).toMatchObject({
      extensionsDynamic: true,
      projectCwdDynamic: true,
      modelDynamic: true,
    });
  });
});

describe("ui-build input contract", () => {
  it("applies safe defaults and rejects every unsupported authority with the v1 wording", async () => {
    const directory = await makeGitRepo("ui-input-defaults");
    const artifactDir = path.join(await makeTempDir("ui-input-artifacts"), "root");
    const parsed = parseUiBuildInput({
      task: "  Redesign the settings screen.  ",
      projectCwd: directory,
      baseBranch: "main",
      scope: "Only the settings screen",
      artifactDir,
    });
    expect(parsed).toEqual({
      task: "Redesign the settings screen.",
      projectCwd: directory,
      baseBranch: "main",
      scope: "Only the settings screen",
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
      artifactDir,
    });
    expect(
      parseUiBuildInput({
        task: "x",
        projectCwd: directory,
        baseBranch: "main",
        scope: "x",
      }).artifactDir,
    ).toBe(defaultUiBuildArtifactRoot());
    expect(
      parseUiBuildInput({
        task: "x",
        projectCwd: directory,
        baseBranch: "main",
        scope: "x",
        designLanguage: "  material  ",
      }).designLanguage,
    ).toBe("material");
    for (const field of ["push", "openPullRequest", "merge", "release", "deploy"] as const) {
      expect(() =>
        parseUiBuildInput({
          task: "x",
          projectCwd: directory,
          baseBranch: "main",
          scope: "x",
          authority: { [field]: true },
        }),
      ).toThrow(/not available in this version/u);
    }
    expect(
      parseUiBuildInput({
        task: "x",
        projectCwd: directory,
        baseBranch: "main",
        scope: "x",
        authority: { commit: true },
      }).authority.commit,
    ).toBe(true);
  });

  it("rejects contradictions, bad fields, non-git directories, and invalid artifact roots", async () => {
    const directory = await makeGitRepo("ui-input-reject");
    const base = {
      task: "Redesign the settings screen",
      projectCwd: directory,
      baseBranch: "main",
      scope: "Only the settings screen",
    };
    expect(() => parseUiBuildInput({ ...base, extra: true })).toThrow(/does not accept extra/u);
    expect(() => parseUiBuildInput({ ...base, designLanguage: "  " })).toThrow(
      /designLanguage must be a non-empty string/u,
    );
    expect(() =>
      parseUiBuildInput({ ...base, approvalMode: "none", requirePlanApproval: true }),
    ).toThrow(/approvalMode none has no human plan gate/u);
    expect(() =>
      parseUiBuildInput({ ...base, approvalMode: "none", authority: { commit: true } }),
    ).toThrow(/approvalMode none never commits/u);
    expect(() => parseUiBuildInput({ ...base, artifactDir: "relative/artifacts" })).toThrow(
      /artifactDir must be an absolute path/u,
    );
    expect(() => parseUiBuildInput({ ...base, artifactDir: "/tmp/../escape" })).toThrow(
      /artifactDir must not contain a '\.\.' segment/u,
    );
    expect(() =>
      parseUiBuildInput({ ...base, artifactDir: path.join(directory, "artifacts") }),
    ).toThrow(/artifactDir must not be inside or equal to projectCwd/u);
    expect(() => parseUiBuildInput({ ...base, artifactDir: directory })).toThrow(
      /artifactDir must not be inside or equal to projectCwd/u,
    );
    const linkParent = await makeTempDir("ui-input-link-artifacts");
    const link = path.join(linkParent, "link");
    const { symlinkSync } = await import("node:fs");
    symlinkSync(directory, link);
    expect(() => parseUiBuildInput({ ...base, artifactDir: link })).toThrow(
      /artifactDir must not be inside or equal to projectCwd/u,
    );
    expect(() => parseUiBuildInput({ ...base, baseBranch: "no-such-branch" })).toThrow(
      /ui-build baseBranch must resolve to a commit/u,
    );
    const plain = await makeTempDir("ui-input-not-git");
    expect(() => parseUiBuildInput({ ...base, projectCwd: plain })).toThrow(
      /ui-build projectCwd must be inside a git work tree/u,
    );
    expect(() => parseUiBuildInput({ ...base, maxRepairRounds: 6 })).toThrow(/from 0 through 5/u);
    expect(() => parseUiBuildInput({ ...base, nodeTimeoutMinutes: 0 })).toThrow(
      /from 1 through 480/u,
    );
    expect(() => parseUiBuildInput({ ...base, model: "nonsense" })).toThrow(
      /ui-build model must be/u,
    );
    expect(() => parseUiBuildInput({ ...base, extensions: ["../x.js"] })).toThrow(
      /ui-build extensions\[0\].*'\.\.' segment/u,
    );
  });

  it("enforces the design-language cross-field rules", () => {
    const humanInput = inputFields("/abs/artifacts");
    const noneInput = inputFields("/abs/artifacts", {
      approvalMode: "none",
      requirePlanApproval: false,
    });
    const selected = designerReport("selected", "material");
    expect(
      validateDesignerReportForInput(selected, {
        input: inputFields("/abs/artifacts", { designLanguage: "material" }),
      }),
    ).toEqual(selected);
    expect(
      validateDesignerReportForInput(designerReport("selected", "liquid-glass"), {
        input: humanInput,
        latestDesignGate: { choice: "choose", input: { designLanguage: "liquid-glass" } },
      }),
    ).toMatchObject({ designLanguage: { mode: "selected", name: "liquid-glass" } });
    expect(() => validateDesignerReportForInput(selected, { input: humanInput })).toThrow(
      /mode selected requires a supplied designLanguage or a design gate choose/u,
    );
    expect(() =>
      validateDesignerReportForInput(designerReport("selected", "material"), {
        input: inputFields("/abs/artifacts", { designLanguage: "liquid-glass" }),
      }),
    ).toThrow(/name must equal the selected design language/u);
    expect(() =>
      validateDesignerReportForInput(designerReport("selected", "material"), { input: noneInput }),
    ).toThrow(/requires a supplied designLanguage or a design gate choose/u);
    const assumed = designerReport("assumed", "material");
    expect(validateDesignerReportForInput(assumed, { input: noneInput })).toEqual(assumed);
    expect(() =>
      validateDesignerReportForInput(designerReport("assumed", "unknown"), { input: noneInput }),
    ).toThrow(/assumed designLanguage name must match one offered option/u);
    expect(() => validateDesignerReportForInput(assumed, { input: humanInput })).toThrow(
      /mode assumed is only allowed in approvalMode none/u,
    );
    expect(() =>
      validateDesignerReportForInput(designerReport("proposed", "material"), { input: noneInput }),
    ).toThrow(/mode must be assumed in approvalMode none/u);
    expect(
      validateDesignerReportForInput(designerReport("proposed", "material"), { input: humanInput }),
    ).toMatchObject({ designLanguage: { mode: "proposed" } });
    expect(
      validateDesignerReportForInput(designerReport("detected", "repo-theme"), {
        input: humanInput,
      }),
    ).toMatchObject({ designLanguage: { mode: "detected" } });
    expect(
      validateDesignerReportForInput(designerReport("selected", "material"), {
        input: noneInput,
        latestDesignGate: "material",
      }),
    ).toMatchObject({ designLanguage: { mode: "selected", name: "material" } });
  });
});

describe("ui-build report contracts", () => {
  it("validates the four exit results and their contradictions", () => {
    expect(parseUiBuildAccepted(acceptedReport())).toEqual(acceptedReport());
    expect(() => parseUiBuildAccepted({ ...acceptedReport(), status: "stopped" })).toThrow(
      /status must be accepted/u,
    );
    expect(() => parseUiBuildAccepted({ ...acceptedReport(), approvalMode: "none" })).toThrow(
      /requires approvalMode human/u,
    );
    expect(() => parseUiBuildAccepted({ ...acceptedReport(), accepted: false })).toThrow(
      /requires accepted true/u,
    );
    expect(() => parseUiBuildAccepted({ ...acceptedReport(), acceptedBy: null })).toThrow(
      /requires acceptedBy human/u,
    );
    expect(() => parseUiBuildAccepted({ ...acceptedReport(), review: changesReview })).toThrow(
      /requires an approving review/u,
    );
    expect(() => parseUiBuildAccepted({ ...acceptedReport(), uxReview: uxChangesReview })).toThrow(
      /requires an approving uxReview/u,
    );
    expect(() =>
      parseUiBuildAccepted({
        ...acceptedReport(),
        designDecision: { choice: "changeDesign" },
      }),
    ).toThrow(/designDecision must be approve/u);
    expect(() => parseUiBuildAccepted(acceptedReport({ decision: { choice: "stop" } }))).toThrow(
      /decision must be accept/u,
    );
    expect(() => parseUiBuildAccepted({ ...acceptedReport(), extra: true })).toThrow(
      /does not accept extra/u,
    );
    expect(() => parseUiBuildAccepted({ ...acceptedReport(), workerModel: "nonsense" })).toThrow(
      /workerModel must be/u,
    );
    expect(() =>
      parseUiBuildAccepted({ ...acceptedReport(), workerExtensions: ["../x.js"] }),
    ).toThrow(/workerExtensions/u);

    expect(parseUiBuildUnaccepted(unacceptedReport())).toEqual(unacceptedReport());
    expect(() => parseUiBuildUnaccepted({ ...unacceptedReport(), status: "accepted" })).toThrow(
      /status must be unaccepted/u,
    );
    expect(() => parseUiBuildUnaccepted({ ...unacceptedReport(), approvalMode: "human" })).toThrow(
      /requires approvalMode none/u,
    );
    expect(() => parseUiBuildUnaccepted({ ...unacceptedReport(), accepted: true })).toThrow(
      /requires accepted false/u,
    );
    expect(() => parseUiBuildUnaccepted({ ...unacceptedReport(), acceptedBy: "human" })).toThrow(
      /requires acceptedBy null/u,
    );
    expect(() =>
      parseUiBuildUnaccepted({ ...unacceptedReport(), note: "a person accepted this" }),
    ).toThrow(/must state that an independent reviewing agent/u);
    expect(() => parseUiBuildUnaccepted({ ...unacceptedReport(), review: changesReview })).toThrow(
      /requires an approving review/u,
    );
    expect(() =>
      parseUiBuildUnaccepted({ ...unacceptedReport(), uxReview: uxChangesReview }),
    ).toThrow(/requires an approving uxReview/u);
    expect(() =>
      parseUiBuildUnaccepted({
        ...unacceptedReport(),
        designArtifact: manifestFixture({ mode: "proposed", name: "Material" }),
      }),
    ).toThrow(/requires designLanguage mode assumed or selected/u);
    expect(() =>
      parseUiBuildUnaccepted({
        ...unacceptedReport(),
        commit: { committed: true, adopted: false, revision: "abc" },
      }),
    ).toThrow(/cannot claim a commit/u);

    const stopped = {
      schema: UI_BUILD_REPORT_SCHEMA,
      status: "stopped",
      approvalMode: "human",
      reason: "design-stopped",
      workerModel: null,
      workerExtensions: [],
      task: "Redesign the settings screen",
      projectCwd: "/absolute/path/to/repository",
      baseBranch: "main",
      scope: "Only the settings screen",
      authority: acceptedReport().authority,
      plan,
      designArtifact: manifestFixture(),
      decision: { choice: "stop", provenance: "human" },
      rounds: { plan: 1, designer: 1, implement: 0, verify: 0, review: 0, uxReview: 0 },
    };
    expect(parseUiBuildStopped(stopped)).toEqual(stopped);
    expect(() => parseUiBuildStopped({ ...stopped, reason: "gave-up" })).toThrow(
      /plan-stopped, design-stopped, review-stopped/u,
    );

    expect(parseUiBuildBlocked(blockedReport())).toEqual(blockedReport());
    expect(() => parseUiBuildBlocked({ ...blockedReport(), reason: "review-stopped" })).toThrow(
      /plan-blocked, design-blocked, verification-blocked, review-blocked, ux-review-blocked/u,
    );
    expect(() => parseUiBuildBlocked({ ...blockedReport(), blocker: " " })).toThrow(
      /blocker must be a non-empty string/u,
    );
  });

  it("keeps worker report shape parity between the child schema and parser", () => {
    const designerNode = uiBuildWorkflow.nodes.designer as CoAgentNodeDefinition;
    const uxNode = uiBuildWorkflow.nodes.uxReview as CoAgentNodeDefinition;
    const validDesigner = designerReport("detected", "repo-theme");
    expect(coAgentReportDataIssues(designerNode.reportSchema, validDesigner)).toEqual([]);
    expect(designerNode.validate?.(validDesigner, context())).toEqual(validDesigner);
    expect(coAgentReportDataIssues(uxNode.reportSchema, uxReview)).toEqual([]);
    expect(uxNode.validate?.(uxReview, context())).toEqual(uxReview);

    const badDesigner = { ...validDesigner, summary: "<main>html</main>" };
    expect(coAgentReportDataIssues(designerNode.reportSchema, badDesigner).join("; ")).toMatch(
      /pattern/u,
    );
    expect(() => designerNode.validate?.(badDesigner, context())).toThrow(/raw HTML/u);
    const badUx = {
      verdict: "approve",
      summary: "ok",
      findings: [{ area: "usability", severity: "error", summary: "broken" }],
    };
    expect(coAgentReportDataIssues(uxNode.reportSchema, badUx).join("; ")).toMatch(
      /expected one of/u,
    );
    expect(() => uxNode.validate?.(badUx, context())).toThrow(/cannot approve/u);
    const embeddedHtml = {
      verdict: "approve",
      summary: "<b>ok</b>",
      findings: [],
    };
    expect(coAgentReportDataIssues(uxNode.reportSchema, embeddedHtml).join("; ")).toMatch(
      /pattern/u,
    );
    expect(() => uxNode.validate?.(embeddedHtml, context())).toThrow(/raw HTML/u);
    expect(parseUxReview(uxReview)).toEqual(uxReview);

    // Every worker prompt asks for the typed report contract with no duplicate
    // shape copy outside the schema.
    for (const nodeId of ["plan", "designer", "implement", "verify", "review", "uxReview"]) {
      const node = uiBuildWorkflow.nodes[nodeId] as CoAgentNodeDefinition;
      expect(node.reportSchema, nodeId).toBeDefined();
      expect(node.reportExample, nodeId).toBeDefined();
      expect(coAgentReportDataIssues(node.reportSchema, node.reportExample), nodeId).toEqual([]);
    }
    expect(root).toBeTruthy();
  });
});

describe("ui-build routing, prompts, and presentations", () => {
  const artifactDir = "/abs/artifacts";
  const input = inputFields(artifactDir);
  const unattendedInput = inputFields(artifactDir, {
    approvalMode: "none",
    requirePlanApproval: false,
  });

  function routeNode(nodeId: string): ComputeNodeDefinition {
    return uiBuildWorkflow.nodes[nodeId] as ComputeNodeDefinition;
  }

  function manifestOutput(manifest = manifestFixture()) {
    return { validateDesignArtifact: { ok: true, manifest } };
  }

  it("routes plan, design, review, UX, human repair, and commit paths", () => {
    expect(routeNode("routePlan").run(context({ input }))).toEqual({ route: "human" });
    expect(
      routeNode("routePlan").run(context({ input: { ...input, requirePlanApproval: false } })),
    ).toEqual({ route: "design" });
    expect(routeNode("routePlan").run(context({ input: unattendedInput }))).toEqual({
      route: "design",
    });
    expect(routeNode("routeCommit").run(context({ input }))).toEqual({ route: "skip" });
    expect(
      routeNode("routeCommit").run(
        context({ input: { ...input, authority: { ...input.authority, commit: true } } }),
      ),
    ).toEqual({ route: "commit" });

    expect(
      routeNode("routeDesignArtifact").run(coBuildContext({ input, outputs: manifestOutput() })),
    ).toEqual({ route: "gate" });
    expect(
      routeNode("routeDesignArtifact").run(
        coBuildContext({ input: unattendedInput, outputs: manifestOutput() }),
      ),
    ).toEqual({ route: "baseline" });
    expect(
      routeNode("routeDesignArtifact").run(
        coBuildContext({
          input,
          outputs: { validateDesignArtifact: { ok: false, errors: ["bad"] } },
          state: {
            steps: [step("validateDesignArtifact", { ok: false, errors: ["bad"] })],
          } as WorkflowRunState,
        }),
      ),
    ).toEqual({ route: "repair" });
    expect(
      routeNode("routeDesignArtifact").run(
        coBuildContext({
          input: { ...input, maxRepairRounds: 0 },
          outputs: { validateDesignArtifact: { ok: false, errors: ["bad"] } },
          state: {
            steps: [step("validateDesignArtifact", { ok: false, errors: ["bad"] })],
          } as WorkflowRunState,
        }),
      ),
    ).toEqual({ route: "blocked" });
    expect(
      routeNode("routeDesignGate").run(
        coBuildContext({ input, outputs: { approveDesign: { choice: "approve" } } }),
      ),
    ).toEqual({ route: "baseline" });
    expect(
      routeNode("routeDesignGate").run(
        coBuildContext({ input, outputs: { approveDesign: { choice: "stop" } } }),
      ),
    ).toEqual({ route: "stopped" });
    expect(
      routeNode("routeDesignGate").run(
        coBuildContext({
          input: { ...input, maxRepairRounds: 1 },
          outputs: { approveDesign: { choice: "changeDesign", input: { instructions: "x" } } },
          state: {
            steps: [
              step("approveDesign", { choice: "choose", input: { designLanguage: "m" } }),
              step("approveDesign", {
                choice: "changeDesign",
                input: { instructions: "x" },
              }),
            ],
          } as WorkflowRunState,
        }),
      ),
    ).toEqual({ route: "blocked" });
    expect(
      routeNode("routeDesignGate").run(
        coBuildContext({
          input,
          outputs: { approveDesign: { choice: "choose", input: { designLanguage: "m" } } },
          state: {
            steps: [step("approveDesign", { choice: "choose", input: { designLanguage: "m" } })],
          } as WorkflowRunState,
        }),
      ),
    ).toEqual({ route: "designer" });
    expect(() => routeNode("routeDesignGate").run(context({ input, outputs: {} }))).toThrow(
      /no design gate output/u,
    );

    expect(
      routeNode("routeVerification").run(
        coBuildContext({ input, outputs: { verify: report(verification) } }),
      ),
    ).toEqual({ route: "review" });
    expect(
      routeNode("routeVerification").run(
        coBuildContext({
          input: { ...input, maxRepairRounds: 0 },
          outputs: { verify: report(failingVerification) },
          state: { steps: [step("verify", report(failingVerification))] } as WorkflowRunState,
        }),
      ),
    ).toEqual({ route: "blocked" });
    expect(
      routeNode("routeReview").run(coBuildContext({ input, outputs: { review: report(review) } })),
    ).toEqual({ route: "uxReview" });
    expect(
      routeNode("routeReview").run(
        coBuildContext({
          input: { ...input, maxRepairRounds: 0 },
          outputs: { review: report(changesReview) },
          state: { steps: [step("review", report(changesReview))] } as WorkflowRunState,
        }),
      ),
    ).toEqual({ route: "blocked" });
    // The review loop shares the run bound with human change rounds, like
    // build's review loop and ui-build's own ux-review loop.
    const reviewWithHumanChanges = coBuildContext({
      input: { ...input, maxRepairRounds: 1 },
      outputs: { review: report(changesReview) },
      state: {
        steps: [
          step("review", report(changesReview)),
          step("humanReview", { choice: "changes", input: { instructions: "One" } }),
          step("humanReview", { choice: "changes", input: { instructions: "Two" } }),
        ],
      } as WorkflowRunState,
    });
    expect(routeNode("routeReview").run(reviewWithHumanChanges)).toEqual({ route: "blocked" });
    expect(
      routeNode("routeUxReview").run(
        coBuildContext({ input, outputs: { uxReview: report(uxReview) } }),
      ),
    ).toEqual({ route: "human" });
    expect(
      routeNode("routeUxReview").run(
        coBuildContext({ input: unattendedInput, outputs: { uxReview: report(uxReview) } }),
      ),
    ).toEqual({ route: "unaccepted" });
    expect(
      routeNode("routeUxReview").run(
        coBuildContext({
          input: { ...input, maxRepairRounds: 0 },
          outputs: { uxReview: report(uxChangesReview) },
          state: { steps: [step("uxReview", report(uxChangesReview))] } as WorkflowRunState,
        }),
      ),
    ).toEqual({ route: "blocked" });
    const uxWithHumanChanges = coBuildContext({
      input: { ...input, maxRepairRounds: 1 },
      outputs: { uxReview: report(uxChangesReview) },
      state: {
        steps: [
          step("uxReview", report(uxChangesReview)),
          step("humanReview", { choice: "changes", input: { instructions: "One" } }),
          step("humanReview", { choice: "changes", input: { instructions: "Two" } }),
        ],
      } as WorkflowRunState,
    });
    expect(routeNode("routeUxReview").run(uxWithHumanChanges)).toEqual({ route: "blocked" });
    expect(
      routeNode("routeHumanRepair").run(
        coBuildContext({
          input: { ...input, maxRepairRounds: 1 },
          state: {
            steps: [step("humanReview", { choice: "changes", input: { instructions: "One" } })],
          } as WorkflowRunState,
        }),
      ),
    ).toEqual({ route: "implement" });
    expect(
      routeNode("routeHumanRepair").run(
        coBuildContext({
          input: { ...input, maxRepairRounds: 1 },
          state: {
            steps: [
              step("humanReview", { choice: "changes", input: { instructions: "One" } }),
              step("humanReview", { choice: "changes", input: { instructions: "Two" } }),
            ],
          } as WorkflowRunState,
        }),
      ),
    ).toEqual({ route: "blocked" });
    expect(
      routeNode("routeReplan").run(
        coBuildContext({
          input: { ...input, maxRepairRounds: 1 },
          state: {
            steps: [
              step("approvePlan", { choice: "replan", input: { instructions: "One" } }),
              step("approvePlan", { choice: "replan", input: { instructions: "Two" } }),
            ],
          } as WorkflowRunState,
        }),
      ),
    ).toEqual({ route: "blocked" });
  });

  it("builds blocked and stopped reports with real counters, quoted failures, and evidence", () => {
    const manifest = manifestFixture();
    const blocked = parseUiBuildBlocked(
      routeNode("blocked").run(
        coBuildContext({
          input: { ...input, maxRepairRounds: 1 },
          outputs: {
            plan: report(plan),
            validateDesignArtifact: {
              ok: false,
              errors: ["design-plan-r1.html:1:1: <script> is not allowed"],
            },
            implement: report(implementation),
          },
          state: {
            steps: [
              step("plan", report(plan)),
              step("validateDesignArtifact", {
                ok: false,
                errors: ["design-plan-r1.html:1:1: <script> is not allowed"],
              }),
              step("approveDesign", { choice: "choose", input: { designLanguage: "material" } }),
              step("routeDesignGate", { route: "blocked" }),
            ],
          } as WorkflowRunState,
        }),
      ) as UiBuildBlocked,
    );
    expect(blocked).toMatchObject({
      status: "blocked",
      reason: "design-blocked",
      repairs: { limit: 1, designRounds: 2 },
    });
    expect(blocked.blocker).toContain("ui-build repair limit is 1");
    expect(blocked.blocker).toContain("<script> is not allowed");
    expect(blocked.blocker).toContain("Design language choice: material");
    expect(blocked.plan).toEqual(plan);
    expect(blocked.implementation).toEqual(implementation);

    const uxBlocked = parseUiBuildBlocked(
      routeNode("blocked").run(
        coBuildContext({
          input: { ...input, maxRepairRounds: 0 },
          outputs: {
            plan: report(plan),
            validateDesignArtifact: { ok: true, manifest },
            uxReview: report(uxChangesReview),
          },
          state: {
            steps: [
              step("uxReview", report(uxChangesReview)),
              step("routeUxReview", { route: "blocked" }),
            ],
          } as WorkflowRunState,
        }),
      ) as UiBuildBlocked,
    );
    expect(uxBlocked.reason).toBe("ux-review-blocked");
    expect(uxBlocked.blocker).toContain("no visible focus ring");
    expect(uxBlocked.designArtifact).toEqual(manifest);
    expect(uxBlocked.uxReview).toEqual(uxChangesReview);

    const stopped = parseUiBuildStopped(
      routeNode("stopped").run(
        coBuildContext({
          input,
          outputs: {
            plan: report(plan),
            validateDesignArtifact: { ok: true, manifest },
            approveDesign: { choice: "stop" },
          },
          state: {
            steps: [step("approveDesign", { choice: "stop" })],
          } as WorkflowRunState,
        }),
      ),
    );
    expect(stopped).toMatchObject({
      status: "stopped",
      reason: "design-stopped",
      decision: { choice: "stop" },
    });
    expect(stopped.designArtifact).toEqual(manifest);

    const reviewStopped = parseUiBuildStopped(
      routeNode("stopped").run(
        coBuildContext({
          input,
          outputs: {
            plan: report(plan),
            validateDesignArtifact: { ok: true, manifest },
            implement: report(implementation),
            verify: report(verification),
            review: report(review),
            uxReview: report(uxReview),
            humanReview: { choice: "stop" },
          },
        }),
      ),
    );
    expect(reviewStopped.reason).toBe("review-stopped");
    expect(reviewStopped.uxReview).toEqual(uxReview);
  });

  it("gives every worker the shared rules and design context, and keeps read-only prompts explicit", () => {
    const manifest = manifestFixture();
    const baseOutputs = {
      plan: report(plan),
      validateDesignArtifact: { ok: true, manifest },
      implement: report(implementation),
      verify: report(failingVerification),
      review: report(changesReview),
      uxReview: report(uxChangesReview),
      humanReview: { choice: "changes", input: { instructions: "Keep the error code." } },
    };
    const promptContext = coBuildContext({ input, outputs: baseOutputs });
    const detail = context({ input, outputs: baseOutputs });
    for (const nodeId of ["plan", "designer", "implement", "verify", "review", "uxReview"]) {
      const node = uiBuildWorkflow.nodes[nodeId] as CoAgentNodeDefinition;
      const prompt = node.prompt(detail);
      const text = typeof prompt === "string" ? prompt : "";
      expect(text, nodeId).toContain(input.projectCwd);
      expect(text, nodeId).toContain(input.scope);
      expect(text, nodeId).toContain("commit=false");
      expect(text, nodeId).toContain("Do not run git commit");
      expect(text, nodeId).toContain("workflow_status");
      expect(text, nodeId).not.toContain("herdr");
    }

    const designerPrompt = (uiBuildWorkflow.nodes.designer as CoAgentNodeDefinition).prompt(detail);
    expect(designerPrompt).toContain(designArtifactPath(artifactDir, "ui-test-run", 1));
    expect(designerPrompt).toContain(UI_BUILD_ARTIFACT_CSP);
    expect(designerPrompt).toContain("5242880");
    expect(designerPrompt).toContain("no scripts, no external URLs");
    expect(designerPrompt).toContain("Do not create, modify, delete, or move any file");
    expect(designerPrompt).toContain("at least two distinct design-language options");
    const failingDesigner = (uiBuildWorkflow.nodes.designer as CoAgentNodeDefinition).prompt(
      coBuildContext({
        input,
        outputs: {
          designer: report(designerReport("proposed", "material")),
          approveDesign: {
            choice: "changeDesign",
            input: { instructions: "Add a mobile section." },
          },
          validateDesignArtifact: { ok: false, errors: ["design-plan-r1.html:1:1: missing CSP"] },
        },
        state: {
          runId: "ui-test-run",
          steps: [step("designer", report(designerReport("proposed", "material")))],
        } as WorkflowRunState,
      }),
    );
    expect(failingDesigner).toContain(designArtifactPath(artifactDir, "ui-test-run", 2));
    expect(failingDesigner).toContain("Add a mobile section.");
    expect(failingDesigner).toContain("design-plan-r1.html:1:1: missing CSP");
    const unattendedDesigner = (uiBuildWorkflow.nodes.designer as CoAgentNodeDefinition).prompt(
      context({ input: unattendedInput, outputs: {} }),
    );
    expect(unattendedDesigner).toContain('mode "assumed"');
    const selectedDesigner = (uiBuildWorkflow.nodes.designer as CoAgentNodeDefinition).prompt(
      context({ input: { ...input, designLanguage: "material" }, outputs: {} }),
    );
    expect(selectedDesigner).toContain('The selected design language is "material"');

    const implementerPrompt = (uiBuildWorkflow.nodes.implement as CoAgentNodeDefinition).prompt(
      detail,
    );
    expect(implementerPrompt).toContain(manifest.path);
    expect(implementerPrompt).toContain(manifest.sha256);
    expect(implementerPrompt).toContain("material (selected)");
    expect(implementerPrompt).toContain("The previous UX review requested changes");
    expect(implementerPrompt).toContain("Keep the error code.");
    expect(implementerPrompt).toContain("full set of files");
    expect(implementerPrompt).not.toContain('"worker"');
    expect(implementerPrompt).not.toContain('"data"');

    const testerPrompt = (uiBuildWorkflow.nodes.verify as CoAgentNodeDefinition).prompt(detail);
    expect(testerPrompt).toContain("No-tooling fallback");
    expect(testerPrompt).toContain("bash only so you can run tests");
    expect(testerPrompt).toContain("prompt-only enforcement");
    expect(testerPrompt).toContain("Editing is forbidden in this step");
    expect(testerPrompt).toContain(manifest.path);

    const reviewerPrompt = (uiBuildWorkflow.nodes.review as CoAgentNodeDefinition).prompt(detail);
    expect(reviewerPrompt).toContain(`git diff ${input.baseBranch}`);
    expect(reviewerPrompt).toContain("Editing is forbidden in this step");
    expect(reviewerPrompt).toContain(manifest.path);

    const uxPrompt = (uiBuildWorkflow.nodes.uxReview as CoAgentNodeDefinition).prompt(detail);
    expect(uxPrompt).toContain("No browser or screenshot tool is available");
    expect(uxPrompt).toContain("bash only so you can inspect");
    expect(uxPrompt).toContain("prompt-only enforcement");
    expect(uxPrompt).toContain("Editing is forbidden in this step");
    expect(uxPrompt).toContain(
      "usability|visual-quality|design-language-adherence|ui-plan-adherence",
    );
    expect(uxPrompt).toContain(manifest.path);
    expect(uxPrompt).toContain(manifest.sha256);
    expect(uxPrompt).toContain("Implementer report:");
    expect(uxPrompt).toContain("Review:");
    expect(uxPrompt).not.toContain('"worker"');

    const plannerPrompt = (uiBuildWorkflow.nodes.plan as CoAgentNodeDefinition).prompt(detail);
    expect(plannerPrompt).toContain("Do not create, modify, delete, or move a file");
    expect(plannerPrompt).toContain("no test tooling");
    expect(plannerPrompt).toContain("ui-build:");
    expect(promptContext.outputs).toBe(baseOutputs);
  });

  it("tells an unattended designer to record an assumed language, matching the validator", () => {
    const noneInput = inputFields("/abs/artifacts", {
      approvalMode: "none",
      requirePlanApproval: false,
    });
    const prompt = String(
      (uiBuildWorkflow.nodes.designer as CoAgentNodeDefinition).prompt(
        coBuildContext({
          input: noneInput,
          outputs: { plan: report(plan) },
        }),
      ),
    );
    // The none-mode prompt must ask for the one mode the validator and the
    // unaccepted parser accept, so a real designer cannot be rejected every round.
    expect(prompt).toContain('always record mode "assumed"');
    expect(prompt).not.toContain('record mode "detected"');
    const assumed = designerReport("assumed", "material");
    expect(validateDesignerReportForInput(assumed, { input: noneInput })).toEqual(assumed);
    expect(() =>
      validateDesignerReportForInput(designerReport("detected", "material"), { input: noneInput }),
    ).toThrow(/mode must be assumed in approvalMode none/u);
  });

  it("presents the design and acceptance gates as inert text without HTML and enforces protected gates", async () => {
    const manifest = manifestFixture();
    const detail = context({
      input,
      outputs: {
        plan: report(plan),
        validateDesignArtifact: { ok: true, manifest },
        implement: report(implementation),
        verify: report(verification),
        review: report(review),
        uxReview: report(uxReview),
      },
    });
    const designGate = uiBuildWorkflow.nodes.approveDesign;
    expect(designGate.nodeType).toBe("checkpoint");
    expect(Object.keys(designGate.humanDecision?.choices ?? {})).toEqual([
      "approve",
      "choose",
      "changeDesign",
      "stop",
    ]);
    expect(designGate.humanDecision?.choices.choose?.input).toMatchObject({
      kind: "text",
      name: "designLanguage",
    });
    expect(designGate.humanDecision?.choices.changeDesign?.input).toMatchObject({
      kind: "text",
      name: "instructions",
    });
    const designRequest = await designGate.humanDecision?.request(detail);
    expect(designRequest).toMatchObject({ title: "Approve the design plan" });
    const presentation = normalizeDecisionPresentation(designRequest?.presentation);
    expect(JSON.stringify(presentation)).toContain(manifest.path);
    expect(JSON.stringify(presentation)).toContain(manifest.sha256.slice(0, 16));
    expect(JSON.stringify(presentation)).toContain("material");
    expect(JSON.stringify(presentation)).toContain("Bytes");
    expect(JSON.stringify(presentation)).toContain("Contrast");
    expect(JSON.stringify(presentation)).not.toContain("<!DOCTYPE");
    expect(JSON.stringify(presentation)).not.toContain("<main");
    expect(JSON.stringify(designRequest?.subject)).not.toContain("<!DOCTYPE");

    const planRequest = await uiBuildWorkflow.nodes.approvePlan.humanDecision?.request(
      context({ input, outputs: { plan: report(plan) } }),
    );
    expect(planRequest).toMatchObject({ title: "Approve the ui-build plan" });
    expect(() => normalizeDecisionPresentation(planRequest?.presentation)).not.toThrow();

    const reviewGate = uiBuildWorkflow.nodes.humanReview;
    const reviewRequest = await reviewGate.humanDecision?.request(detail);
    expect(reviewRequest).toMatchObject({ title: "Accept the reviewed ui-build" });
    expect(JSON.stringify(reviewRequest?.presentation)).toContain(manifest.path);
    expect(JSON.stringify(reviewRequest?.presentation)).not.toContain("<main");
    expect(() => normalizeDecisionPresentation(reviewRequest?.presentation)).not.toThrow();

    expect(() =>
      uiBuildWorkflow.nodes.approvePlan.humanDecision?.request(
        context({ input: unattendedInput, outputs: { plan: report(plan) } }),
      ),
    ).toThrow(/ui-build plan gate requires approvalMode human/u);
    expect(() =>
      designGate.humanDecision?.request(
        context({
          input: unattendedInput,
          outputs: { validateDesignArtifact: { ok: true, manifest } },
        }),
      ),
    ).toThrow(/ui-build design gate requires approvalMode human/u);
    expect(() =>
      reviewGate.humanDecision?.request(context({ input: unattendedInput, outputs: {} })),
    ).toThrow(/ui-build review gate requires approvalMode human/u);
  });
});

describe("ui-build human gates with a scripted co-agent transport", () => {
  it("accepts after a design approval, a UX change repair, and a local commit", async () => {
    const workspace = await makeGitRepo("ui-build-flow");
    mkdirSync(path.join(workspace, "src"), { recursive: true });
    const artifactParent = await makeTempDir("ui-build-flow-artifacts");
    const artifactDir = path.join(artifactParent, "artifacts");
    const runId = "ui-build-flow-run";
    const roundOne = designArtifactPath(artifactDir, runId, 1);
    const actions: ScenarioWorkerAction[] = [
      { report: { state: "completed", message: "planned", data: plan } },
      {
        files: { [path.relative(workspace, roundOne)]: compliantHtml },
        report: {
          state: "completed",
          message: "designed",
          data: designerReport("selected", "material"),
        },
      },
      {
        files: { "src/settings.tsx": "export const settings = () => 'v1';\n" },
        report: {
          state: "completed",
          message: "implemented",
          data: { ...implementation, changedFiles: ["src/settings.tsx"] },
        },
      },
      { report: { state: "completed", message: "passed", data: verification } },
      { report: { state: "completed", message: "approved", data: review } },
      { report: { state: "completed", message: "ux changes", data: uxChangesReview } },
      {
        files: { "src/settings.tsx": "export const settings = () => 'v2';\n" },
        report: {
          state: "completed",
          message: "repaired",
          data: { ...implementation, changedFiles: ["src/settings.tsx"] },
        },
      },
      { report: { state: "completed", message: "passed", data: verification } },
      { report: { state: "completed", message: "approved", data: review } },
      { report: { state: "completed", message: "ux approved", data: uxReview } },
    ];
    const harness = await createScenarioClient({ workspace, actions });
    const store = new WorkflowRunStore(await makeStateDatabasePath("ui-build-flow"));
    try {
      const waiting = await engine(store, harness.client).run(
        uiBuildWorkflow,
        {
          task: "Redesign the settings screen",
          projectCwd: workspace,
          baseBranch: "main",
          scope: "Only src/settings.tsx",
          requirePlanApproval: false,
          designLanguage: "material",
          artifactDir,
          authority: { commit: true },
        },
        { runId },
      );
      expect(waiting.state.status).toBe("waiting");
      expect(waiting.state.currentNode).toBe("approveDesign");
      expect(readFileSync(roundOne, "utf8")).toBe(compliantHtml);
      expect(harness.calls.spawns).toHaveLength(2);
      expect(harness.calls.spawns[1]?.prompt).toContain(roundOne);
      expect(harness.calls.spawns[1]?.prompt).toContain(UI_BUILD_ARTIFACT_CSP);

      await decide(store, waiting.state, { choice: "approve" });
      const reviewWaiting = await engine(store, harness.client).resumeRun(uiBuildWorkflow, runId);
      expect(reviewWaiting.state.status).toBe("waiting");
      expect(reviewWaiting.state.currentNode).toBe("humanReview");
      expect(harness.calls.spawns).toHaveLength(10);
      expect(harness.calls.spawns[6]?.prompt).toContain("The previous UX review requested changes");
      expect(harness.calls.spawns[9]?.prompt).toContain(designArtifactPath(artifactDir, runId, 1));

      await decide(store, reviewWaiting.state, { choice: "accept" });
      const accepted = await engine(store, harness.client).resumeRun(uiBuildWorkflow, runId);
      expect(accepted.state.status).toBe("completed");
      expect(accepted.state.error).toBeUndefined();
      expect(accepted.state.steps.map((item) => item.nodeId)).toEqual([
        "plan",
        "routePlan",
        "prepareArtifact",
        "designer",
        "validateDesignArtifact",
        "routeDesignArtifact",
        "approveDesign",
        "routeDesignGate",
        "baseline",
        "implement",
        "verify",
        "routeVerification",
        "review",
        "routeReview",
        "uxReview",
        "routeUxReview",
        "implement",
        "verify",
        "routeVerification",
        "review",
        "routeReview",
        "uxReview",
        "routeUxReview",
        "humanReview",
        "routeCommit",
        "commit",
        "finish",
      ]);
      const output = parseUiBuildAccepted(accepted.state.finalOutput);
      expect(output).toMatchObject({
        status: "accepted",
        approvalMode: "human",
        accepted: true,
        acceptedBy: "human",
        designDecision: { choice: "approve" },
        decision: { choice: "accept", provenance: "human" },
        rounds: { plan: 1, designer: 1, implement: 2, verify: 2, review: 2, uxReview: 2 },
      });
      expect(output.designArtifact.path).toBe(roundOne);
      expect(output.uxReview).toEqual(uxReview);
      expect(output.commit).toMatchObject({ committed: true, adopted: false });
      expect(git(workspace, ["show", "--pretty=", "--name-only", "HEAD"]).split("\n")).toEqual([
        "src/settings.tsx",
      ]);
      expect(git(workspace, ["log", "-1", "--pretty=%B"])).toContain(`Pi-UI-Build-Run: ${runId}`);
      expect(git(workspace, ["log", "-1", "--pretty=%s"])).toBe(
        "ui-build: Redesign the settings screen",
      );
      expect(readFileSync(roundOne, "utf8")).toBe(compliantHtml);
    } finally {
      store.close();
    }
  });

  it("handles design choose/changeDesign and exhausts the design bound", async () => {
    const workspace = await makeGitRepo("ui-build-design-gate");
    const artifactParent = await makeTempDir("ui-build-design-gate-artifacts");
    const artifactDir = path.join(artifactParent, "artifacts");
    const runId = "ui-build-design-gate-run";
    const roundOne = designArtifactPath(artifactDir, runId, 1);
    const roundTwo = designArtifactPath(artifactDir, runId, 2);
    const actions: ScenarioWorkerAction[] = [
      { report: { state: "completed", message: "planned", data: plan } },
      {
        files: { [path.relative(workspace, roundOne)]: compliantHtml },
        report: {
          state: "completed",
          message: "proposed",
          data: designerReport("proposed", "Material"),
        },
      },
      {
        files: { [path.relative(workspace, roundTwo)]: compliantHtml },
        report: {
          state: "completed",
          message: "chosen",
          data: designerReport("selected", "liquid-glass"),
        },
      },
    ];
    const harness = await createScenarioClient({ workspace, actions });
    const store = new WorkflowRunStore(await makeStateDatabasePath("ui-build-design-gate"));
    try {
      const first = await engine(store, harness.client).run(
        uiBuildWorkflow,
        {
          task: "Redesign the settings screen",
          projectCwd: workspace,
          baseBranch: "main",
          scope: "Only src/settings.tsx",
          requirePlanApproval: false,
          maxRepairRounds: 1,
          artifactDir,
        },
        { runId },
      );
      expect(first.state.currentNode).toBe("approveDesign");
      const request = humanRequest(store, first.state);
      expect(JSON.stringify(request.presentation)).toContain("material: Material");
      expect(JSON.stringify(request.presentation)).toContain("liquid-glass: Liquid Glass");

      await decide(store, first.state, {
        choice: "choose",
        input: { designLanguage: "liquid-glass" },
      });
      const second = await engine(store, harness.client).resumeRun(uiBuildWorkflow, runId);
      expect(second.state.currentNode).toBe("approveDesign");
      expect(harness.calls.spawns).toHaveLength(3);
      expect(harness.calls.spawns[2]?.prompt).toContain(roundTwo);
      expect(harness.calls.spawns[2]?.prompt).toContain(
        'selected design language is "liquid-glass"',
      );
      expect(harness.calls.spawns[2]?.prompt).toContain(
        "Previous validated design artifact manifest",
      );
      expect(readFileSync(roundOne, "utf8")).toBe(compliantHtml);
      expect(readFileSync(roundTwo, "utf8")).toBe(compliantHtml);

      await decide(store, second.state, {
        choice: "changeDesign",
        input: { instructions: "Show a compact mobile layout too." },
      });
      const blocked = await engine(store, harness.client).resumeRun(uiBuildWorkflow, runId);
      expect(blocked.state.status).toBe("completed");
      const output = parseUiBuildBlocked(blocked.state.finalOutput);
      expect(output).toMatchObject({
        status: "blocked",
        reason: "design-blocked",
        repairs: { limit: 1, designRounds: 2 },
      });
      expect(output.blocker).toContain("Design change request: Show a compact mobile layout too.");
      expect(output.designArtifact?.path).toBe(roundTwo);
      expect(harness.calls.spawns).toHaveLength(3);
    } finally {
      store.close();
    }
  });

  it("routes an invalid design artifact back to the designer and blocks at the bound", async () => {
    const workspace = await makeGitRepo("ui-build-invalid-artifact");
    const artifactParent = await makeTempDir("ui-build-invalid-artifact-root");
    const artifactDir = path.join(artifactParent, "artifacts");
    const runId = "ui-build-invalid-artifact-run";
    const roundOne = designArtifactPath(artifactDir, runId, 1);
    const invalid = compliantHtml.replace(UI_BUILD_ARTIFACT_CSP, "");
    const harness = await createScenarioClient({
      workspace,
      actions: [
        { report: { state: "completed", message: "planned", data: plan } },
        {
          files: { [path.relative(workspace, roundOne)]: invalid },
          report: {
            state: "completed",
            message: "designed",
            data: designerReport("detected", "repo-theme"),
          },
        },
      ],
    });
    const store = new WorkflowRunStore(await makeStateDatabasePath("ui-build-invalid-artifact"));
    try {
      const run = await engine(store, harness.client).run(
        uiBuildWorkflow,
        {
          task: "Redesign the settings screen",
          projectCwd: workspace,
          baseBranch: "main",
          scope: "Only src/settings.tsx",
          requirePlanApproval: false,
          maxRepairRounds: 0,
          artifactDir,
        },
        { runId },
      );
      expect(run.state.status).toBe("completed");
      const output = parseUiBuildBlocked(run.state.finalOutput);
      expect(output).toMatchObject({
        status: "blocked",
        reason: "design-blocked",
        repairs: { limit: 0, designRounds: 1 },
      });
      expect(output.blocker).toContain("Content-Security-Policy meta tag is missing");
      expect(output.blocker).toContain("Design validation failure 1");
      expect(output.designArtifact).toBeUndefined();
      expect(harness.calls.spawns).toHaveLength(2);
    } finally {
      store.close();
    }
  });

  it("bounds person-requested replans and completes a plan-blocked report", async () => {
    const workspace = await makeGitRepo("ui-build-plan-bound");
    const artifactDir = path.join(await makeTempDir("ui-build-plan-artifacts"), "root");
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
    const store = new WorkflowRunStore(await makeStateDatabasePath("ui-build-plan-bound"));
    const runId = "ui-build-plan-bound-run";
    try {
      const first = await engine(store, harness.client).run(
        uiBuildWorkflow,
        {
          task: "Redesign the settings screen",
          projectCwd: workspace,
          baseBranch: "main",
          scope: "Only src/settings.tsx",
          maxRepairRounds: 1,
          artifactDir,
        },
        { runId },
      );
      expect(first.state.currentNode).toBe("approvePlan");
      await decide(store, first.state, {
        choice: "replan",
        input: { instructions: "Add a rollback step." },
      });
      const second = await engine(store, harness.client).resumeRun(uiBuildWorkflow, runId);
      expect(second.state.currentNode).toBe("approvePlan");
      await decide(store, second.state, {
        choice: "replan",
        input: { instructions: "Add a second rollback step." },
      });
      const third = await engine(store, harness.client).resumeRun(uiBuildWorkflow, runId);
      expect(third.state.status).toBe("completed");
      const output = parseUiBuildBlocked(third.state.finalOutput);
      expect(output).toMatchObject({
        status: "blocked",
        reason: "plan-blocked",
        repairs: { limit: 1, planReplans: 2, designRounds: 0 },
      });
      expect(output.blocker).toContain("Add a second rollback step.");
      expect(output.plan?.steps).toContain("Add a rollback step");
      expect(output.implementation).toBeUndefined();
      expect(harness.calls.spawns).toHaveLength(2);
      expect(git(workspace, ["log", "--oneline"])).not.toContain("Pi-UI-Build-Run");
    } finally {
      store.close();
    }
  });

  it("completes a design stop without implementation", async () => {
    const workspace = await makeGitRepo("ui-build-design-stop");
    const artifactParent = await makeTempDir("ui-build-design-stop-artifacts");
    const artifactDir = path.join(artifactParent, "artifacts");
    const runId = "ui-build-design-stop-run";
    const roundOne = designArtifactPath(artifactDir, runId, 1);
    const harness = await createScenarioClient({
      workspace,
      actions: [
        { report: { state: "completed", message: "planned", data: plan } },
        {
          files: { [path.relative(workspace, roundOne)]: compliantHtml },
          report: {
            state: "completed",
            message: "designed",
            data: designerReport("detected", "repo-theme"),
          },
        },
      ],
    });
    const store = new WorkflowRunStore(await makeStateDatabasePath("ui-build-design-stop"));
    try {
      const waiting = await engine(store, harness.client).run(
        uiBuildWorkflow,
        {
          task: "Redesign the settings screen",
          projectCwd: workspace,
          baseBranch: "main",
          scope: "Only src/settings.tsx",
          requirePlanApproval: false,
          artifactDir,
        },
        { runId },
      );
      expect(waiting.state.currentNode).toBe("approveDesign");
      await decide(store, waiting.state, { choice: "stop" });
      const stopped = await engine(store, harness.client).resumeRun(uiBuildWorkflow, runId);
      const output = parseUiBuildStopped(stopped.state.finalOutput);
      expect(output).toMatchObject({
        status: "stopped",
        reason: "design-stopped",
        decision: { choice: "stop", provenance: "human" },
      });
      expect(output.designArtifact?.path).toBe(roundOne);
      expect(output.implementation).toBeUndefined();
      expect(harness.calls.spawns).toHaveLength(2);
    } finally {
      store.close();
    }
  });
});

describe("ui-build unattended mode with a scripted co-agent transport", () => {
  it("skips all gates, records an assumed language, and finishes unaccepted without a commit", async () => {
    const workspace = await makeGitRepo("ui-build-unaccepted");
    mkdirSync(path.join(workspace, "src"), { recursive: true });
    const artifactParent = await makeTempDir("ui-build-unaccepted-artifacts");
    const artifactDir = path.join(artifactParent, "artifacts");
    const runId = "ui-build-unaccepted-run";
    const roundOne = designArtifactPath(artifactDir, runId, 1);
    const actions: ScenarioWorkerAction[] = [
      { report: { state: "completed", message: "planned", data: plan } },
      {
        files: { [path.relative(workspace, roundOne)]: compliantHtml },
        report: {
          state: "completed",
          message: "assumed",
          data: designerReport("assumed", "material"),
        },
      },
      {
        files: { "src/settings.tsx": "export const settings = () => 'v1';\n" },
        report: {
          state: "completed",
          message: "implemented",
          data: { ...implementation, changedFiles: ["src/settings.tsx"] },
        },
      },
      { report: { state: "completed", message: "passed", data: verification } },
      { report: { state: "completed", message: "approved", data: review } },
      { report: { state: "completed", message: "ux approved", data: uxReview } },
    ];
    const harness = await createScenarioClient({ workspace, actions });
    const store = new WorkflowRunStore(await makeStateDatabasePath("ui-build-unaccepted"));
    try {
      const run = await engine(store, harness.client).run(
        uiBuildWorkflow,
        {
          task: "Redesign the settings screen",
          projectCwd: workspace,
          baseBranch: "main",
          scope: "Only src/settings.tsx",
          approvalMode: "none",
          artifactDir,
        },
        { runId },
      );
      expect(run.state.status).toBe("completed");
      expect(run.state.error).toBeUndefined();
      expect(run.state.steps.some((item) => item.nodeType === "checkpoint")).toBe(false);
      expect(run.state.steps.map((item) => item.nodeId)).toEqual([
        "plan",
        "routePlan",
        "prepareArtifact",
        "designer",
        "validateDesignArtifact",
        "routeDesignArtifact",
        "baseline",
        "implement",
        "verify",
        "routeVerification",
        "review",
        "routeReview",
        "uxReview",
        "routeUxReview",
        "unaccepted",
      ]);
      expect(harness.calls.spawns).toHaveLength(6);
      const output = parseUiBuildUnaccepted(run.state.finalOutput);
      expect(output).toMatchObject({
        status: "unaccepted",
        approvalMode: "none",
        accepted: false,
        acceptedBy: null,
        rounds: { plan: 1, designer: 1, implement: 1, verify: 1, review: 1, uxReview: 1 },
      });
      expect(output.designArtifact.designLanguage.mode).toBe("assumed");
      expect(output.designArtifact.designLanguage.name).toBe("material");
      expect(output.review).toEqual(review);
      expect(output.uxReview).toEqual(uxReview);
      expect(output.commit).toMatchObject({ committed: false, adopted: false });
      expect(output.commit.reason).toContain("approvalMode none never commits");
      expect(git(workspace, ["log", "--oneline"])).not.toContain("Pi-UI-Build-Run");
      const json = JSON.stringify(output);
      expect(json).not.toContain('"worker"');
      expect(json).not.toContain(CO_AGENT_RESULT_SCHEMA);
      expect(json).not.toContain('"data"');
      expect(json).not.toContain("<!DOCTYPE");
    } finally {
      store.close();
    }
  });
});

describe("ui-build local commit action", () => {
  function commitNode(): FunctionActionNodeDefinition {
    const node = uiBuildWorkflow.nodes.commit;
    if (node.nodeType !== "action" || !("run" in node)) {
      throw new Error("ui-build commit node is not a function action");
    }
    return node;
  }

  async function commitRepository(name: string): Promise<string> {
    const repository = await makeGitRepo(name);
    mkdirSync(path.join(repository, "src"), { recursive: true });
    writeFileSync(path.join(repository, "src", "settings.tsx"), "export const settings = 1;\n");
    writeFileSync(path.join(repository, "unreported.txt"), "not part of the change\n");
    return repository;
  }

  async function commitContext(
    repository: string,
    overrides: {
      runId?: string;
      changedFiles?: string[];
      authority?: boolean;
      decision?: string;
      baseline?: { head: string; branch: string };
      artifactDir?: string;
    } = {},
  ): Promise<Parameters<FunctionActionNodeDefinition["run"]>[0]> {
    const artifactDir =
      overrides.artifactDir ?? path.join(await makeTempDir("ui-commit-artifacts"), "root");
    const input = parseUiBuildInput({
      task: "Redesign the settings screen",
      projectCwd: repository,
      baseBranch: "main",
      scope: "Only the reported files",
      authority: { commit: overrides.authority ?? true },
      artifactDir,
    });
    return {
      ...context({
        input,
        outputs: {
          implement: report({
            ...implementation,
            changedFiles: overrides.changedFiles ?? ["src/settings.tsx"],
          }),
          humanReview: { choice: overrides.decision ?? "accept" },
          baseline: overrides.baseline ?? {
            head: git(repository, ["rev-parse", "HEAD"]),
            branch: git(repository, ["rev-parse", "--abbrev-ref", "HEAD"]),
          },
        },
        state: { runId: overrides.runId ?? "ui-commit-run" } as WorkflowRunState,
      }),
      effect: { type: "git.commit", idempotencyKey: "key", recovery: "idempotent" },
      publishUpdate: async () => {
        throw new Error("commit publishes no update");
      },
    } as Parameters<FunctionActionNodeDefinition["run"]>[0];
  }

  it("commits only reported files with the ui-build marker and adopts on retry", async () => {
    const repository = await commitRepository("ui-commit");
    const artifactDir = path.join(await makeTempDir("ui-commit-outside"), "artifacts");
    const artifactPath = designArtifactPath(artifactDir, "ui-commit-run", 1);
    mkdirSync(path.dirname(artifactPath), { recursive: true });
    writeFileSync(artifactPath, compliantHtml);
    const node = commitNode();
    const first = await node.run(await commitContext(repository, { artifactDir }));
    expect(first).toMatchObject({ committed: true, adopted: false });
    expect(git(repository, ["show", "--pretty=", "--name-only", "HEAD"]).split("\n")).toEqual([
      "src/settings.tsx",
    ]);
    expect(git(repository, ["log", "-1", "--pretty=%B"])).toContain(
      "Pi-UI-Build-Run: ui-commit-run",
    );
    expect(git(repository, ["log", "-1", "--pretty=%B"])).toContain(
      "UI build scope: Only the reported files",
    );
    expect(git(repository, ["log", "-1", "--pretty=%s"])).toBe(
      "ui-build: Redesign the settings screen",
    );
    expect(git(repository, ["status", "--porcelain"])).toContain("unreported.txt");
    expect(readFileSync(artifactPath, "utf8")).toBe(compliantHtml);

    const head = git(repository, ["rev-parse", "HEAD"]);
    const retry = await node.run(await commitContext(repository, { artifactDir }));
    expect(retry).toEqual({ committed: true, adopted: true, revision: head });
    expect(git(repository, ["rev-parse", "HEAD"])).toBe(head);
  });

  it("refuses pre-staged files, directories, missing paths, moved HEAD, and missing authority", async () => {
    const repository = await commitRepository("ui-commit-refuse");
    const node = commitNode();
    git(repository, ["add", "unreported.txt"]);
    const preStaged = await node.run(await commitContext(repository));
    expect(preStaged).toMatchObject({ committed: false });
    expect((preStaged as { reason: string }).reason).toContain("already has staged changes");
    expect(git(repository, ["diff", "--cached", "--name-only"])).toBe("unreported.txt");
    git(repository, ["reset", "-q", "HEAD"]);

    const directory = await node.run(await commitContext(repository, { changedFiles: ["src"] }));
    expect((directory as { reason: string }).reason).toContain("directories, not files");
    const missing = await node.run(
      await commitContext(repository, { changedFiles: ["src/gone.tsx"] }),
    );
    expect((missing as { reason: string }).reason).toContain(
      "no reported file exists or is tracked",
    );

    const stale = {
      head: git(repository, ["rev-parse", "HEAD"]),
      branch: git(repository, ["rev-parse", "--abbrev-ref", "HEAD"]),
    };
    writeFileSync(path.join(repository, "worker.txt"), "worker\n");
    git(repository, ["add", "worker.txt"]);
    git(repository, ["commit", "-m", "worker commit"]);
    const moved = await node.run(await commitContext(repository, { baseline: stale }));
    expect((moved as { reason: string }).reason).toContain("HEAD moved");

    await expect(node.run(await commitContext(repository, { authority: false }))).rejects.toThrow(
      /ui-build commit action requires authority\.commit true/u,
    );
    await expect(
      node.run(await commitContext(repository, { decision: "changes" })),
    ).rejects.toThrow(/recorded human accept decision/u);
    const unattended = await commitContext(repository);
    await expect(
      node.run({
        ...unattended,
        input: {
          ...(unattended.input as Record<string, unknown>),
          approvalMode: "none",
          authority: {
            commit: true,
            push: false,
            openPullRequest: false,
            merge: false,
            release: false,
            deploy: false,
          },
        },
      }),
    ).rejects.toThrow(/approvalMode human: approvalMode none never commits/u);
  });

  it("reports no commit when the implementer changed no file", async () => {
    const repository = await makeGitRepo("ui-commit-empty");
    const result = await commitNode().run(await commitContext(repository, { changedFiles: [] }));
    expect(result).toMatchObject({
      committed: false,
      reason: "implementation reported no changed files to commit",
    });
  });
});

function coBuildContext(overrides: Partial<WorkflowNodeContext> = {}): WorkflowNodeContext {
  return context(overrides);
}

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

async function decide(
  store: WorkflowRunStore,
  state: WorkflowRunState,
  response: { choice: string; input?: Record<string, string> },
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

async function makeGitRepo(name: string): Promise<string> {
  const directory = await makeTempDir(name);
  try {
    git(directory, ["init", "-b", "main"]);
  } catch {
    git(directory, ["init"]);
    git(directory, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  }
  git(directory, ["config", "user.email", "ui-build@example.test"]);
  git(directory, ["config", "user.name", "UI Build Test"]);
  writeFileSync(path.join(directory, "base.txt"), "base\n");
  git(directory, ["add", "base.txt"]);
  git(directory, ["commit", "-m", "base"]);
  return directory;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

// Keep upload paths relative to the working tree under test.
void UI_BUILD_ARTIFACT_MEDIA_TYPE;
void UI_BUILD_ARTIFACT_CSP;
