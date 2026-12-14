/**
 * Built-in `build`: plan, implement, test, and review one scoped change with
 * isolated co-agent workers, then stop at a verified-human decision or finish
 * as an unaccepted candidate.
 *
 * The graph is one ordinary workflow run. It uses no group, swarm, or fan-out:
 * every worker runs alone in the same existing project directory, one after
 * another. Several runs can build at the same time when each one is pointed at
 * a different directory, such as its own worktree.
 *
 * `approvalMode: "human"` is the default and keeps both protected human gates.
 * `approvalMode: "none"` removes them: the independent agent review still runs,
 * but the run finishes through the `unaccepted` exit with `accepted: false`,
 * `acceptedBy: null`, and no commit. Removing a person from the loop does not
 * remove code review.
 *
 * V1 is local. It never creates a branch or worktree, and it never pushes,
 * opens a pull request, merges, releases, or deploys. The only publication it
 * performs is a local commit, and only when `authority.commit` is true and a
 * person accepted the reviewed change. Those limits are rejected at start
 * rather than silently ignored.
 */

import {
  action,
  coAgent,
  compute,
  defineWorkflow,
  idempotentEffect,
} from "../workflows/definition.js";
import { humanDecision, humanDecisionEdge } from "../workflows/human-decision.js";
import type {
  DecisionPresentation,
  WorkflowActionContext,
  WorkflowNodeContext,
} from "../workflows/types.js";
import {
  BUILD_REPORT_SCHEMA,
  firstLine,
  parseBuildAccepted,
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
  type BuildAuthority,
  type BuildBlocked,
  type BuildBlockedReason,
  type BuildDecision,
  type BuildEvidence,
  type BuildImplementation,
  type BuildInput,
  type BuildPlan,
  type BuildRepairs,
  type BuildReview,
  type BuildRounds,
  type BuildStopped,
  type BuildStoppedReason,
  type BuildUnaccepted,
  type BuildVerification,
} from "./build-contract.js";
import {
  scopedPlanChoices,
  scopedReviewChoices,
  type ScopedPlanChoice,
  type ScopedReviewChoice,
} from "./scoped-change/gates.js";
import { captureRepositoryBaseline, commitAcceptedChangeFor } from "./scoped-change/git.js";
import {
  implementerPromptFor,
  plannerPromptFor,
  reviewerPromptFor,
  testerPromptFor,
} from "./scoped-change/prompts.js";
import {
  decisionFromFor,
  failureCount,
  humanChoiceCount,
  humanChoiceInputs,
  reportData,
  responseInputText,
  roundCountsFor,
} from "./scoped-change/repair.js";
import {
  IMPLEMENTATION_SCHEMA,
  PLAN_SCHEMA,
  REVIEW_SCHEMA,
  VERIFICATION_SCHEMA,
} from "./scoped-change/reports.js";

const COMMIT_MARKER = "Pi-Build-Run: ";

const PLAN_NODE = "plan";
const IMPLEMENT_NODE = "implement";
const VERIFY_NODE = "verify";
const REVIEW_NODE = "review";
const PLAN_GATE = "approvePlan";
const REVIEW_GATE = "humanReview";

export type BuildPlanChoice = ScopedPlanChoice;
export type BuildReviewChoice = ScopedReviewChoice;

const planChoices = scopedPlanChoices;
const reviewChoices = scopedReviewChoices;

function buildInput(context: WorkflowNodeContext): BuildInput {
  return context.input as BuildInput;
}

function planOutput(context: WorkflowNodeContext): BuildPlan | undefined {
  return context.outputs[PLAN_NODE] === undefined
    ? undefined
    : parseBuildPlan(reportData(context, PLAN_NODE));
}

function implementationOutput(context: WorkflowNodeContext): BuildImplementation | undefined {
  return context.outputs[IMPLEMENT_NODE] === undefined
    ? undefined
    : parseBuildImplementation(reportData(context, IMPLEMENT_NODE));
}

function verificationOutput(context: WorkflowNodeContext): BuildVerification | undefined {
  return context.outputs[VERIFY_NODE] === undefined
    ? undefined
    : parseBuildVerification(reportData(context, VERIFY_NODE));
}

function reviewOutput(context: WorkflowNodeContext): BuildReview | undefined {
  return context.outputs[REVIEW_NODE] === undefined
    ? undefined
    : parseBuildReview(reportData(context, REVIEW_NODE));
}

function roundCounts(context: WorkflowNodeContext): BuildRounds {
  return roundCountsFor(context, {
    plan: PLAN_NODE,
    implement: IMPLEMENT_NODE,
    verify: VERIFY_NODE,
    review: REVIEW_NODE,
  });
}

/** Person replan requests, oldest first. */
function planReplanRequests(context: WorkflowNodeContext): string[] {
  return humanChoiceInputs(
    context,
    PLAN_GATE,
    "replan",
    "instructions",
    "no instructions were recorded for this replan request",
  );
}

/**
 * The declared bound and the rounds that consumed it.
 *
 * Every loop shares the bound, and a person-driven round is either a review
 * round or a plan round, so the count a blocker names is the count that stopped
 * the run.
 */
function repairCounts(context: WorkflowNodeContext): BuildRepairs {
  return {
    limit: buildInput(context).maxRepairRounds,
    planReplans: planReplanRequests(context).length,
    verificationFailures: failureCount(
      context,
      VERIFY_NODE,
      parseBuildVerification,
      (verification) => !verification.passed,
    ),
    reviewFailures: failureCount(
      context,
      REVIEW_NODE,
      parseBuildReview,
      (review) => review.verdict === "changes_requested",
    ),
    humanChangeRounds: humanChoiceCount(context, REVIEW_GATE, ["changes"]),
  };
}

function decisionFrom(context: WorkflowNodeContext, nodeId: string, label: string): BuildDecision {
  return decisionFromFor(context, nodeId, "build", label);
}

function responseInstructions(context: WorkflowNodeContext, nodeId: string): string | undefined {
  return responseInputText(context, nodeId, "instructions");
}

function projectCwd(context: WorkflowNodeContext): string {
  return buildInput(context).projectCwd;
}

function plannerPrompt(context: WorkflowNodeContext): string {
  return plannerPromptFor({
    label: "build",
    input: buildInput(context),
    previousPlan: planOutput(context),
    instructions: responseInstructions(context, "approvePlan"),
  });
}

function implementerPlanLabel(input: BuildInput): string {
  return input.approvalMode === "none" || !input.requirePlanApproval
    ? "The planner's plan (no person approved it; it is the planner worker's report):"
    : "Approved plan:";
}

function implementerPrompt(context: WorkflowNodeContext): string {
  const plan = planOutput(context);
  const verification = verificationOutput(context);
  const review = reviewOutput(context);
  return implementerPromptFor({
    label: "build",
    input: buildInput(context),
    plan,
    planLabel: implementerPlanLabel(buildInput(context)),
    verification,
    verificationPassed: verification?.passed,
    review,
    reviewApproved: review?.verdict === "approve",
    instructions: responseInstructions(context, "humanReview"),
  });
}

function testerPrompt(context: WorkflowNodeContext): string {
  return testerPromptFor({
    label: "build",
    input: buildInput(context),
    plan: planOutput(context),
    implementation: implementationOutput(context),
  });
}

function reviewerPrompt(context: WorkflowNodeContext): string {
  return reviewerPromptFor({
    label: "build",
    input: buildInput(context),
    plan: planOutput(context),
    implementation: implementationOutput(context),
    verification: verificationOutput(context),
  });
}

function planPresentation(context: WorkflowNodeContext): DecisionPresentation {
  const input = buildInput(context);
  const plan = planOutput(context);
  if (plan === undefined) throw new Error("build plan presentation has no plan");
  return {
    schema: "pi-workflows.decision-presentation.v1",
    summary: plan.summary,
    blocks: [
      { kind: "section", title: "Task" },
      { kind: "paragraph", text: input.task },
      { kind: "section", title: "Scope" },
      { kind: "paragraph", text: input.scope },
      { kind: "section", title: "Steps" },
      { kind: "bullets", items: plan.steps },
      ...(plan.files.length === 0
        ? []
        : [
            { kind: "section" as const, title: "Files" },
            { kind: "bullets" as const, items: plan.files },
          ]),
      ...(plan.tests.length === 0
        ? []
        : [
            { kind: "section" as const, title: "Tests" },
            { kind: "bullets" as const, items: plan.tests },
          ]),
      ...(plan.risks.length === 0
        ? []
        : [
            { kind: "section" as const, title: "Risks" },
            { kind: "bullets" as const, items: plan.risks },
          ]),
      { kind: "section", title: "Run settings" },
      {
        kind: "fields",
        items: [
          { label: "Project directory", value: input.projectCwd },
          { label: "Base branch", value: input.baseBranch },
          { label: "Repair and replan rounds", value: String(input.maxRepairRounds) },
          {
            label: "Commit",
            value: input.authority.commit ? "authorized after acceptance" : "not authorized",
          },
        ],
      },
    ],
  };
}

function reviewPresentation(context: WorkflowNodeContext): DecisionPresentation {
  const input = buildInput(context);
  const plan = planOutput(context);
  const implementation = implementationOutput(context);
  const verification = verificationOutput(context);
  const review = reviewOutput(context);
  return {
    schema: "pi-workflows.decision-presentation.v1",
    summary: review?.summary ?? "Review the verified change.",
    blocks: [
      { kind: "section", title: "Task" },
      { kind: "paragraph", text: input.task },
      ...(plan === undefined
        ? []
        : [
            { kind: "section" as const, title: "Plan" },
            { kind: "paragraph" as const, text: plan.summary },
          ]),
      ...(implementation === undefined
        ? []
        : [
            { kind: "section" as const, title: "Implementation" },
            { kind: "paragraph" as const, text: implementation.summary },
            ...(implementation.changedFiles.length === 0
              ? []
              : [
                  { kind: "section" as const, title: "Changed files" },
                  { kind: "bullets" as const, items: implementation.changedFiles },
                ]),
          ]),
      ...(verification === undefined
        ? []
        : [
            { kind: "section" as const, title: "Verification" },
            {
              kind: "fields" as const,
              items: [
                { label: "Passed", value: String(verification.passed) },
                { label: "Commands", value: String(verification.commands.length) },
              ],
            },
            ...(verification.notes.length === 0
              ? []
              : [{ kind: "bullets" as const, items: verification.notes }]),
          ]),
      ...(review === undefined || review.findings.length === 0
        ? []
        : [
            { kind: "section" as const, title: "Review findings" },
            {
              kind: "bullets" as const,
              items: review.findings.map(
                (finding) => `${finding.severity}: ${finding.path}: ${finding.summary}`,
              ),
            },
          ]),
      { kind: "section", title: "Publication" },
      {
        kind: "fields",
        items: [
          { label: "Project directory", value: input.projectCwd },
          { label: "Base branch", value: input.baseBranch },
          { label: "Commit on accept", value: input.authority.commit ? "yes, local only" : "no" },
          {
            label: "Push, pull request, merge, release, deploy",
            value: "not available in this version",
          },
        ],
      },
    ],
  };
}

/**
 * Approval-mode helpers. One predicate per human gate, so the graph and the
 * prompts cannot disagree about whether a person is in the loop.
 */
function humanGates(context: WorkflowNodeContext): boolean {
  return buildInput(context).approvalMode === "human";
}

/**
 * A protected gate in `approvalMode: "none"` would be a contradiction, so a
 * recovered or reused graph fails loudly instead of parking a personless run.
 */
function assertHumanGate(context: WorkflowNodeContext, gate: "plan" | "review"): void {
  if (!humanGates(context)) {
    throw new Error(
      `build ${gate} gate requires approvalMode human; approvalMode none declares no human gates`,
    );
  }
}

function routePlan(context: WorkflowNodeContext): { route: "human" | "implement" } {
  const input = buildInput(context);
  return {
    route: input.approvalMode === "human" && input.requirePlanApproval ? "human" : "implement",
  };
}

function routeVerification(context: WorkflowNodeContext): {
  route: "review" | "repair" | "blocked";
} {
  const verification = verificationOutput(context);
  if (verification === undefined) throw new Error("build has no verification output to route");
  if (verification.passed) return { route: "review" };
  const repairs = repairCounts(context);
  return repairs.verificationFailures > repairs.limit ? { route: "blocked" } : { route: "repair" };
}

function routeReview(context: WorkflowNodeContext): {
  route: "human" | "unaccepted" | "repair" | "blocked";
} {
  const review = reviewOutput(context);
  if (review === undefined) throw new Error("build has no review output to route");
  if (review.verdict === "approve") return { route: humanGates(context) ? "human" : "unaccepted" };
  const repairs = repairCounts(context);
  return repairs.reviewFailures + repairs.humanChangeRounds > repairs.limit
    ? { route: "blocked" }
    : { route: "repair" };
}

/**
 * A person's `changes` answer starts another repair round, so it is bounded by
 * the same review limit. Without this check a gate that keeps approving could
 * cycle until the step budget aborts the run with no report at all.
 */
function routeHumanRepair(context: WorkflowNodeContext): {
  route: "implement" | "blocked";
} {
  const repairs = repairCounts(context);
  return repairs.humanChangeRounds > repairs.limit ? { route: "blocked" } : { route: "implement" };
}

/**
 * A person's `replan` answer starts another planner round, so it is bounded by
 * the same limit as each repair loop. Without this check a gate that keeps
 * asking for a new plan could cycle until the step budget aborts the run with no
 * report at all.
 */
function routeReplan(context: WorkflowNodeContext): { route: "plan" | "blocked" } {
  const repairs = repairCounts(context);
  return repairs.planReplans > repairs.limit ? { route: "blocked" } : { route: "plan" };
}

function routeCommit(context: WorkflowNodeContext): { route: "commit" | "skip" } {
  return { route: buildInput(context).authority.commit ? "commit" : "skip" };
}

/** Evidence an unfinished run still has, so nothing already accepted is lost. */
function reportEvidence(context: WorkflowNodeContext): BuildEvidence {
  const plan = planOutput(context);
  const implementation = implementationOutput(context);
  const verification = verificationOutput(context);
  const review = reviewOutput(context);
  return {
    ...(plan === undefined ? {} : { plan }),
    ...(implementation === undefined ? {} : { implementation }),
    ...(verification === undefined ? {} : { verification }),
    ...(review === undefined ? {} : { review }),
  };
}

/**
 * The worker model every attempt of this run must use, in one place.
 *
 * A run that omits `model` requests nothing, so each worker resolves its own
 * default; the reports record that as `null` instead of an invented identity.
 * This resolver is the only source of the requested model, so the four worker
 * nodes and every report cannot drift apart.
 */
const workerModel = (context: WorkflowNodeContext): string | undefined => buildInput(context).model;

/**
 * The extensions every attempt of this run must load, in one place.
 *
 * The list supplements, and never replaces, what the co-agent runtime already
 * gives every worker: the workflow bridge first, then the server environment
 * allowlist `PI_WORKFLOWS_CO_AGENT_EXTENSIONS`, then these entries. An empty list
 * means the worker loads the bridge and the environment allowlist only. The
 * values are shape-checked at start by `parseBuildExtensions` and, for this
 * run's resolver `projectCwd`, resolved and probed again before each launch
 * intent, so a bad path spawns no worker and leaves no attempt row. This
 * resolver is the only source of the run's extensions, so the four worker nodes
 * and every report cannot drift apart.
 */
const workerExtensions = (context: WorkflowNodeContext): string[] => {
  const extensions = buildInput(context).extensions;
  // A run started before this input existed stores an input without it, and the
  // resume path never re-parses stored input. Fail with the reset instruction
  // instead of publishing `undefined` or silently reinterpreting old state.
  if (extensions === undefined) {
    throw new Error(
      "this build run predates the extensions input, so its stored input has no extension list; start a new run instead of resuming it",
    );
  }
  return extensions;
};

function reportBase(context: WorkflowNodeContext): {
  schema: typeof BUILD_REPORT_SCHEMA;
  task: string;
  projectCwd: string;
  baseBranch: string;
  scope: string;
  authority: BuildAuthority;
  approvalMode: BuildInput["approvalMode"];
  workerModel: string | null;
  workerExtensions: string[];
  rounds: BuildRounds;
} {
  const input = buildInput(context);
  return {
    schema: BUILD_REPORT_SCHEMA,
    task: input.task,
    projectCwd: input.projectCwd,
    baseBranch: input.baseBranch,
    scope: input.scope,
    authority: input.authority,
    approvalMode: input.approvalMode,
    workerModel: workerModel(context) ?? null,
    workerExtensions: workerExtensions(context),
    rounds: roundCounts(context),
  };
}

/** The gate a stop came from. A review stop is the only stop after that gate. */
function stoppingGate(context: WorkflowNodeContext): string {
  return context.outputs[REVIEW_GATE] === undefined ? PLAN_GATE : REVIEW_GATE;
}

/**
 * One stopped report for both gates: same evidence, same decision mapping, only
 * the reason differs.
 */
function stoppedReport(context: WorkflowNodeContext): BuildStopped {
  const gate = stoppingGate(context);
  const reason: BuildStoppedReason = gate === REVIEW_GATE ? "review-stopped" : "plan-stopped";
  return {
    ...reportBase(context),
    status: "stopped",
    reason,
    decision: decisionFrom(context, gate, gate === REVIEW_GATE ? "review" : "plan"),
    ...reportEvidence(context),
  };
}

/** The route that gave up, so the reason names what actually exhausted. */
function blockedRoute(context: WorkflowNodeContext): string {
  const routes = new Set(["routeReplan", "routeVerification", "routeReview", "routeHumanRepair"]);
  const last = [...context.state.steps].reverse().find((step) => routes.has(step.nodeId));
  return last?.nodeId ?? "";
}

/**
 * One blocked report for every bounded loop. It carries every piece of evidence
 * the run already produced and the real round counts, so the report says what
 * happened instead of restating a visit count as a repair count.
 */
function blockedReport(context: WorkflowNodeContext): BuildBlocked {
  const route = blockedRoute(context);
  const reason: BuildBlockedReason =
    route === "routeReplan"
      ? "plan-blocked"
      : route === "routeVerification"
        ? "verification-blocked"
        : "review-blocked";
  const repairs = repairCounts(context);
  const verification = verificationOutput(context);
  const review = reviewOutput(context);
  const detail =
    reason === "plan-blocked"
      ? planReplanRequests(context).map(
          (instructions, index) => `Replan request ${index + 1}: ${instructions}`,
        )
      : reason === "verification-blocked"
        ? (verification?.commands ?? [])
            .filter((check) => check.exitCode !== 0)
            .map((check) => `${check.command} exited ${check.exitCode}: ${check.summary}`)
        : (review?.findings ?? [])
            .filter((finding) => finding.severity === "error")
            .map((finding) => `${finding.path}: ${finding.summary}`);
  const counts =
    reason === "plan-blocked"
      ? `${repairs.planReplans} person-requested replan round(s)`
      : reason === "verification-blocked"
        ? `${repairs.verificationFailures} failed verification report(s)`
        : `${repairs.reviewFailures} changes_requested review(s) and ${repairs.humanChangeRounds} person-requested change round(s)`;
  return {
    ...reportBase(context),
    status: "blocked",
    reason,
    repairs,
    blocker: [
      `build repair limit is ${repairs.limit}; ${counts} exhausted it.`,
      reason === "plan-blocked"
        ? "No implementation started from an unapproved plan, so nothing was committed."
        : humanGates(context)
          ? "Accepted work stayed in the working tree and was not committed."
          : "The reviewed changes stayed in the working tree and were not committed; no person accepted them.",
      ...(detail.length === 0
        ? ["The report that exhausted the bound named no specific failure."]
        : detail),
    ].join(" "),
    ...reportEvidence(context),
  };
}

function finish(context: WorkflowNodeContext): BuildAccepted {
  const input = buildInput(context);
  if (input.approvalMode !== "human") {
    throw new Error("build accepted result requires approvalMode human; use the unaccepted result");
  }
  const plan = planOutput(context);
  const implementation = implementationOutput(context);
  const verification = verificationOutput(context);
  const review = reviewOutput(context);
  if (plan === undefined) throw new Error("build finished without a plan");
  if (implementation === undefined) throw new Error("build finished without an implementation");
  if (verification === undefined) throw new Error("build finished without verification");
  if (review === undefined) throw new Error("build finished without a review");
  const planDecision =
    input.requirePlanApproval && context.outputs[PLAN_GATE] !== undefined
      ? decisionFrom(context, PLAN_GATE, "plan")
      : undefined;
  return {
    status: "accepted",
    ...reportBase(context),
    approvalMode: "human",
    accepted: true,
    acceptedBy: "human",
    plan,
    implementation,
    verification,
    review,
    ...(planDecision === undefined ? {} : { planDecision }),
    decision: decisionFrom(context, REVIEW_GATE, "review"),
    commit:
      context.outputs.commit === undefined
        ? {
            committed: false,
            adopted: false,
            reason: "authority.commit is false; the accepted change stays in the working tree",
          }
        : parseBuildCommit(context.outputs.commit),
  };
}

/**
 * The `approvalMode: "none"` terminal result.
 *
 * It is the reviewed change and nothing more: no person accepted it, so it
 * carries `accepted: false`, `acceptedBy: null`, and a commit outcome that says
 * why nothing was committed. An approving agent review is evidence for a person
 * to read later, not acceptance.
 */
function unacceptedReport(context: WorkflowNodeContext): BuildUnaccepted {
  const input = buildInput(context);
  if (input.approvalMode !== "none") {
    throw new Error("build unaccepted result requires approvalMode none");
  }
  const plan = planOutput(context);
  const implementation = implementationOutput(context);
  const verification = verificationOutput(context);
  const review = reviewOutput(context);
  if (plan === undefined) throw new Error("build unaccepted result has no plan");
  if (implementation === undefined) {
    throw new Error("build unaccepted result has no implementation");
  }
  if (verification === undefined) throw new Error("build unaccepted result has no verification");
  if (review === undefined) throw new Error("build unaccepted result has no review");
  if (review.verdict !== "approve") {
    throw new Error("build unaccepted result requires an approving review");
  }
  return {
    status: "unaccepted",
    ...reportBase(context),
    approvalMode: "none",
    accepted: false,
    acceptedBy: null,
    note: "An independent reviewing agent approved this change against the plan and the verification evidence. No person accepted it: it is unaccepted work, it was not committed, and nothing may be merged on this review alone.",
    plan,
    implementation,
    verification,
    review,
    commit: {
      committed: false,
      adopted: false,
      reason:
        "approvalMode none never commits: no person accepted the work, so the reviewed change stays in the working tree",
    },
  };
}

async function repositoryBaseline(context: WorkflowNodeContext) {
  return await captureRepositoryBaseline(projectCwd(context), context.signal);
}

async function commitAcceptedChange(context: WorkflowActionContext): Promise<unknown> {
  return await commitAcceptedChangeFor(context, {
    label: "build",
    gateNodeId: REVIEW_GATE,
    implementationNodeId: IMPLEMENT_NODE,
    markerPrefix: COMMIT_MARKER,
    subjectPrefix: "build: ",
    scopeLabel: "Build scope",
    parseImplementation: parseBuildImplementation,
  });
}

/** Every worker uses this resolver, so one run is bound to one directory. */
const workerProjectCwd = (context: WorkflowNodeContext): string => projectCwd(context);

const workerTimeout = (context: WorkflowNodeContext): number =>
  buildInput(context).nodeTimeoutMinutes * 60_000;

export const buildWorkflow = defineWorkflow({
  source: import.meta.url,
  contractId: "pi-workflows.build.v1",
  name: "build",
  input: parseBuildInput,
  title: ({ input }) => `build: ${firstLine((input as BuildInput).task)}`,
  startAt: PLAN_NODE,
  maxSteps: 60,
  exits: {
    accepted: { from: "finish", validate: parseBuildAccepted },
    stopped: { from: "stopped", validate: parseBuildStopped },
    blocked: { from: "blocked", validate: parseBuildBlocked },
    unaccepted: { from: "unaccepted", validate: parseBuildUnaccepted },
  },
  nodes: {
    [PLAN_NODE]: coAgent({
      role: "planner",
      prompt: plannerPrompt,
      projectCwd: workerProjectCwd,
      model: workerModel,
      extensions: workerExtensions,
      allowedTools: ["read", "grep", "find", "ls"],
      reportSchema: PLAN_SCHEMA,
      reportExample: {
        summary: "Add the requested input validation",
        steps: ["Read the parser", "Reject the empty value", "Add a focused test"],
        files: ["src/parser.ts", "test/parser.test.ts"],
        tests: ["npm test -- parser"],
        risks: ["The parser has another caller"],
      },
      validate: parseBuildPlan,
      timeoutMs: workerTimeout,
      statusDetail: "planning",
      workerRetention: "on-failure",
    }),
    routePlan: compute({ run: routePlan }),
    routeReplan: compute({ run: routeReplan }),
    baseline: compute({ run: repositoryBaseline }),
    approvePlan: humanDecision({
      audience: "operator",
      choices: planChoices,
      request: (context) => {
        assertHumanGate(context, "plan");
        return {
          title: "Approve the build plan",
          subject: {
            task: buildInput(context).task,
            projectCwd: buildInput(context).projectCwd,
            baseBranch: buildInput(context).baseBranch,
            scope: buildInput(context).scope,
            plan: planOutput(context),
          },
          presentation: planPresentation(context),
        };
      },
    }),
    [IMPLEMENT_NODE]: coAgent({
      role: "implementer",
      prompt: implementerPrompt,
      projectCwd: workerProjectCwd,
      model: workerModel,
      extensions: workerExtensions,
      allowedTools: ["read", "write", "edit", "bash", "grep", "find", "ls"],
      reportSchema: IMPLEMENTATION_SCHEMA,
      reportExample: {
        summary: "Rejected the empty value and covered it with one test",
        changedFiles: ["src/parser.ts", "test/parser.test.ts"],
        notes: ["npm test -- parser passed"],
      },
      validate: parseBuildImplementation,
      timeoutMs: workerTimeout,
      statusDetail: "implementing",
      workerRetention: "on-failure",
    }),
    [VERIFY_NODE]: coAgent({
      role: "tester",
      prompt: testerPrompt,
      projectCwd: workerProjectCwd,
      model: workerModel,
      extensions: workerExtensions,
      allowedTools: ["read", "bash", "grep", "find", "ls"],
      reportSchema: VERIFICATION_SCHEMA,
      reportExample: {
        passed: true,
        commands: [{ command: "npm test -- parser", exitCode: 0, summary: "parser tests passed" }],
        notes: [],
      },
      validate: parseBuildVerification,
      timeoutMs: workerTimeout,
      statusDetail: "verifying",
      workerRetention: "on-failure",
    }),
    routeVerification: compute({ run: routeVerification }),
    [REVIEW_NODE]: coAgent({
      role: "reviewer",
      prompt: reviewerPrompt,
      projectCwd: workerProjectCwd,
      model: workerModel,
      extensions: workerExtensions,
      allowedTools: ["read", "bash", "grep", "find", "ls"],
      reportSchema: REVIEW_SCHEMA,
      reportExample: {
        verdict: "approve",
        summary: "The change is focused and the reported test covers it",
        findings: [],
      },
      validate: parseBuildReview,
      timeoutMs: workerTimeout,
      statusDetail: "reviewing",
      onMissingReport: "fail",
      workerRetention: "on-failure",
    }),
    routeReview: compute({ run: routeReview }),
    humanReview: humanDecision({
      audience: "operator",
      choices: reviewChoices,
      request: (context) => {
        assertHumanGate(context, "review");
        return {
          title: "Accept the reviewed build",
          subject: {
            task: buildInput(context).task,
            projectCwd: buildInput(context).projectCwd,
            plan: planOutput(context),
            implementation: implementationOutput(context),
            verification: verificationOutput(context),
            review: reviewOutput(context),
            authority: buildInput(context).authority,
          },
          presentation: reviewPresentation(context),
        };
      },
    }),
    routeCommit: compute({ run: routeCommit }),
    commit: action({
      effect: idempotentEffect("git.commit"),
      run: commitAcceptedChange,
    }),
    routeHumanRepair: compute({ run: routeHumanRepair }),
    finish: compute({ run: finish }),
    unaccepted: compute({ run: unacceptedReport }),
    stopped: compute({ run: stoppedReport }),
    blocked: compute({ run: blockedReport }),
  },
  edges: [
    { from: PLAN_NODE, to: "routePlan" },
    {
      from: "routePlan",
      switch: { on: "$.route", cases: { human: "approvePlan", implement: "baseline" } },
    },
    humanDecisionEdge({
      from: "approvePlan",
      choices: planChoices,
      cases: { continue: "baseline", replan: "routeReplan", stop: "stopped" },
    }),
    {
      from: "routeReplan",
      switch: { on: "$.route", cases: { plan: PLAN_NODE, blocked: "blocked" } },
    },
    { from: "baseline", to: IMPLEMENT_NODE },
    { from: IMPLEMENT_NODE, to: VERIFY_NODE },
    { from: VERIFY_NODE, to: "routeVerification" },
    {
      from: "routeVerification",
      switch: {
        on: "$.route",
        cases: { review: REVIEW_NODE, repair: IMPLEMENT_NODE, blocked: "blocked" },
      },
    },
    { from: REVIEW_NODE, to: "routeReview" },
    {
      from: "routeReview",
      switch: {
        on: "$.route",
        cases: {
          human: "humanReview",
          unaccepted: "unaccepted",
          repair: IMPLEMENT_NODE,
          blocked: "blocked",
        },
      },
    },
    humanDecisionEdge({
      from: "humanReview",
      choices: reviewChoices,
      cases: { accept: "routeCommit", changes: "routeHumanRepair", stop: "stopped" },
    }),
    {
      from: "routeHumanRepair",
      switch: { on: "$.route", cases: { implement: IMPLEMENT_NODE, blocked: "blocked" } },
    },
    { from: "routeCommit", switch: { on: "$.route", cases: { commit: "commit", skip: "finish" } } },
    { from: "commit", to: "finish" },
  ],
});

export default buildWorkflow;
