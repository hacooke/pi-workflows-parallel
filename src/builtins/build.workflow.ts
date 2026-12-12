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

import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  action,
  coAgent,
  compute,
  defineWorkflow,
  idempotentEffect,
} from "../workflows/definition.js";
import {
  choice,
  defineHumanChoices,
  humanDecision,
  humanDecisionEdge,
  textInput,
} from "../workflows/human-decision.js";
import type {
  DecisionPresentation,
  HumanDecisionResponse,
  WorkflowActionContext,
  WorkflowNodeContext,
} from "../workflows/types.js";
import {
  BUILD_FINDING_SEVERITIES,
  BUILD_NON_BLANK_TEXT_PATTERN,
  BUILD_RELATIVE_PATH_PATTERN,
  BUILD_REPORT_SCHEMA,
  BUILD_REVIEW_VERDICTS,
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
  record,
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

const execFileAsync = promisify(execFile);

const COMMIT_MARKER = "Pi-Build-Run: ";

const PLAN_NODE = "plan";
const IMPLEMENT_NODE = "implement";
const VERIFY_NODE = "verify";
const REVIEW_NODE = "review";
const PLAN_GATE = "approvePlan";
const REVIEW_GATE = "humanReview";

/**
 * Report schemas are the contract the child `workflow_status` tool enforces, so
 * every rule the authored validator applies must be expressible here. One
 * shared source per constraint: the same pattern and enum lists the parsers
 * use, so a report the tool accepts is never rejected after the ack.
 */
const TEXT_SCHEMA = {
  type: "string",
  minLength: 1,
  pattern: BUILD_NON_BLANK_TEXT_PATTERN,
} as const;

const PATH_SCHEMA = {
  type: "string",
  minLength: 1,
  pattern: BUILD_RELATIVE_PATH_PATTERN,
} as const;

/**
 * One `if`/`then` conditional schema node. Built from entries so the authored
 * object is never a thenable.
 */
function conditional(
  condition: Record<string, unknown>,
  consequence: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries([
    ["type", "object"],
    ["if", condition],
    // `then` is the JSON Schema keyword, not a thenable property of this object.
    // oxlint-disable-next-line unicorn/no-thenable
    ["then", consequence],
  ]);
}

const PLAN_SCHEMA = {
  type: "object",
  properties: {
    summary: TEXT_SCHEMA,
    steps: { type: "array", items: TEXT_SCHEMA, minItems: 1 },
    files: { type: "array", items: TEXT_SCHEMA },
    tests: { type: "array", items: TEXT_SCHEMA },
    risks: { type: "array", items: TEXT_SCHEMA },
  },
  required: ["summary", "steps", "files", "tests", "risks"],
  additionalProperties: false,
} as const;

const IMPLEMENTATION_SCHEMA = {
  type: "object",
  properties: {
    summary: TEXT_SCHEMA,
    changedFiles: { type: "array", items: PATH_SCHEMA },
    notes: { type: "array", items: TEXT_SCHEMA },
  },
  required: ["summary", "changedFiles", "notes"],
  additionalProperties: false,
} as const;

const CHECK_SCHEMA = {
  type: "object",
  properties: {
    command: TEXT_SCHEMA,
    exitCode: { type: "integer" },
    summary: TEXT_SCHEMA,
  },
  required: ["command", "exitCode", "summary"],
  additionalProperties: false,
} as const;

/**
 * `passed: true` requires at least one command, expressed as a conditional so
 * the child tool rejects it. The companion rule "a passing report cannot carry a
 * non-zero exit code" compares two fields across the object and array, which this
 * JSON Schema subset cannot express; `parseBuildVerification` keeps that one
 * check, and the tester prompt states it.
 */
const VERIFICATION_SCHEMA = {
  type: "object",
  properties: {
    passed: { type: "boolean" },
    commands: { type: "array", items: CHECK_SCHEMA, minItems: 1 },
    notes: { type: "array", items: TEXT_SCHEMA },
  },
  required: ["passed", "commands", "notes"],
  additionalProperties: false,
  allOf: [
    conditional(
      {
        type: "object",
        properties: { passed: { type: "boolean", enum: [true] } },
        required: ["passed"],
      },
      {
        type: "object",
        properties: { commands: { type: "array", minItems: 1 } },
        required: ["commands"],
      },
    ),
  ],
} as const;

const FINDING_SCHEMA = {
  type: "object",
  properties: {
    path: PATH_SCHEMA,
    severity: { type: "string", enum: [...BUILD_FINDING_SEVERITIES] },
    summary: TEXT_SCHEMA,
  },
  required: ["path", "severity", "summary"],
  additionalProperties: false,
} as const;

const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: [...BUILD_REVIEW_VERDICTS] },
    summary: TEXT_SCHEMA,
    findings: { type: "array", items: FINDING_SCHEMA },
  },
  required: ["verdict", "summary", "findings"],
  additionalProperties: false,
  allOf: [
    conditional(
      {
        type: "object",
        properties: { verdict: { type: "string", enum: ["changes_requested"] } },
        required: ["verdict"],
      },
      {
        type: "object",
        properties: { findings: { type: "array", minItems: 1 } },
        required: ["findings"],
      },
    ),
    conditional(
      {
        type: "object",
        properties: { verdict: { type: "string", enum: ["approve"] } },
        required: ["verdict"],
      },
      {
        type: "object",
        properties: {
          findings: {
            type: "array",
            items: {
              type: "object",
              properties: {
                severity: { type: "string", enum: ["warning", "info"] },
              },
              required: ["severity"],
            },
          },
        },
        required: ["findings"],
      },
    ),
  ],
} as const;

export type BuildPlanChoice = "continue" | "replan" | "stop";
export type BuildReviewChoice = "accept" | "changes" | "stop";

const planChoices = defineHumanChoices({
  continue: choice({ label: "Continue with this plan" }),
  replan: choice({
    label: "Replan",
    input: textInput({
      name: "instructions",
      prompt: "What should the plan change?",
      minLength: 1,
      maxLength: 4_000,
    }),
  }),
  stop: choice({ label: "Stop without implementing" }),
});

const reviewChoices = defineHumanChoices({
  accept: choice({ label: "Accept the reviewed change" }),
  changes: choice({
    label: "Request changes",
    input: textInput({
      name: "instructions",
      prompt: "What should change?",
      minLength: 1,
      maxLength: 4_000,
    }),
  }),
  stop: choice({ label: "Stop without keeping more work" }),
});

function buildInput(context: WorkflowNodeContext): BuildInput {
  return context.input as BuildInput;
}

/** Validated data from one completed co-agent node. */
function reportData(context: WorkflowNodeContext, nodeId: string): unknown {
  const report = record(context.outputs[nodeId], `${nodeId} co-agent result`);
  if (report.state !== "completed") {
    throw new Error(`${nodeId} co-agent result state must be completed`);
  }
  if (report.data === undefined) {
    throw new Error(`${nodeId} co-agent result has no report data`);
  }
  return report.data;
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

function visitCount(context: WorkflowNodeContext, nodeId: string): number {
  return context.state.steps.filter((step) => step.nodeId === nodeId).length;
}

function roundCounts(context: WorkflowNodeContext): BuildRounds {
  return {
    plan: visitCount(context, PLAN_NODE),
    implement: visitCount(context, IMPLEMENT_NODE),
    verify: visitCount(context, VERIFY_NODE),
    review: visitCount(context, REVIEW_NODE),
  };
}

/** Structured `data` of one completed co-agent step record, when it has any. */
function completedData(output: unknown): unknown {
  if (output === null || typeof output !== "object" || Array.isArray(output)) return undefined;
  const result = output as Record<string, unknown>;
  if (result.state !== "completed") return undefined;
  return result.data;
}

/**
 * How many recorded steps of one node produced a report that matches a failure
 * predicate.
 *
 * The repair bound counts outcomes, not node visits: a passing verification or
 * an approving review never consumes a repair, and a person's `changes` answer
 * consumes one review round. Data that no longer parses cannot be counted and
 * is skipped; such a step could not have been accepted in the first place.
 */
function failureCount<T>(
  context: WorkflowNodeContext,
  nodeId: string,
  parse: (value: unknown) => T,
  isFailure: (value: T) => boolean,
): number {
  let count = 0;
  for (const step of context.state.steps) {
    if (step.nodeId !== nodeId) continue;
    const data = completedData(step.output);
    if (data === undefined) continue;
    try {
      if (isFailure(parse(data))) count += 1;
    } catch {
      continue;
    }
  }
  return count;
}

function countHumanChangeRounds(context: WorkflowNodeContext): number {
  return context.state.steps.filter((step) => {
    if (step.nodeId !== REVIEW_GATE) return false;
    const response = step.output as { choice?: unknown } | null;
    return response !== null && typeof response === "object" && response.choice === "changes";
  }).length;
}

/**
 * Person replan requests, oldest first.
 *
 * The count is what bounds the plan gate; the instructions are what a
 * `plan-blocked` report can quote, so the blocker names the plan changes that
 * were actually asked for instead of restating a visit count.
 */
function planReplanRequests(context: WorkflowNodeContext): string[] {
  const requests: string[] = [];
  for (const step of context.state.steps) {
    if (step.nodeId !== PLAN_GATE) continue;
    const response = step.output as
      | { choice?: unknown; input?: { instructions?: unknown } }
      | null
      | undefined;
    if (response === null || typeof response !== "object" || response.choice !== "replan") {
      continue;
    }
    const instructions = response.input?.instructions;
    requests.push(
      typeof instructions === "string" && instructions.trim().length > 0
        ? instructions.trim()
        : "no instructions were recorded for this replan request",
    );
  }
  return requests;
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
    humanChangeRounds: countHumanChangeRounds(context),
  };
}

/**
 * One receipt-to-decision mapping for both human gates.
 *
 * The durable checkpoint output is the answer; the run receipt adds provenance
 * only when that receipt belongs to this gate, so a later gate can never
 * relabel an earlier decision.
 */
function decisionFrom(context: WorkflowNodeContext, nodeId: string, label: string): BuildDecision {
  const response = context.outputs[nodeId] as HumanDecisionResponse | undefined;
  if (response === undefined || typeof response.choice !== "string") {
    throw new Error(`build ${label} decision is missing`);
  }
  const receipt = context.state.humanDecision;
  const provenance = receipt?.nodeId === nodeId ? receipt.provenance : undefined;
  return {
    choice: response.choice,
    ...(provenance === undefined ? {} : { provenance }),
    ...(response.input === undefined ? {} : { input: { ...response.input } }),
  };
}

/** Human instructions recorded for one gate, when the choice carried text. */
function responseInstructions(context: WorkflowNodeContext, nodeId: string): string | undefined {
  const response = context.outputs[nodeId] as HumanDecisionResponse | undefined;
  const value = response?.input?.instructions;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function authoritySummary(authority: BuildAuthority): string {
  return `commit=${authority.commit}; push=${authority.push}; openPullRequest=${authority.openPullRequest}; merge=${authority.merge}; release=${authority.release}; deploy=${authority.deploy}`;
}

function projectCwd(context: WorkflowNodeContext): string {
  return buildInput(context).projectCwd;
}

/**
 * Shared worker rules. Every worker runs alone in the run's project directory
 * and never performs the workflow-owned publication step.
 */
function workerRules(context: WorkflowNodeContext): string[] {
  const input = buildInput(context);
  return [
    `You work alone in this existing project directory: ${input.projectCwd}`,
    `Base branch for comparison: ${input.baseBranch}`,
    `Task: ${input.task}`,
    `Scope: ${input.scope}`,
    `Authority for this run: ${authoritySummary(input.authority)}`,
    "The workflow owns publication. Do not run git commit, push, merge, release, or deploy commands, and do not switch branches or create worktrees.",
    "Do not start or control another workflow. Do not touch repositories outside the scope above.",
  ];
}

const REPORT_RULES = [
  "Reporting contract:",
  '- Use the workflow_status tool while you work, with state "working", or "blocked" when a decision is genuinely required.',
  '- Finish with exactly one terminal report: state "completed" with a message and the data object described below, or state "failed" with the reason you could not complete the step.',
  "- A chat reply, an idle pause, or stopping without a report is not a result.",
  "- Do not call workflow_status again after a terminal report.",
];

function plannerPrompt(context: WorkflowNodeContext): string {
  const input = buildInput(context);
  const previousPlan = planOutput(context);
  const instructions = responseInstructions(context, "approvePlan");
  return [
    "You are the planner for one scoped build.",
    ...workerRules(context),
    "",
    "Read the repository before planning. Do not create, modify, delete, or move a file. Your tools are read-only except for search, so they cannot edit; keep it that way and do not work around them.",
    "Produce a concrete plan that another worker can implement without guessing.",
    "",
    ...(previousPlan === undefined
      ? []
      : [
          "Your previous plan:",
          JSON.stringify(previousPlan),
          ...(instructions === undefined
            ? []
            : ["The person answering the plan gate asked for these exact changes:", instructions]),
          "",
        ]),
    ...REPORT_RULES,
    "Report every file you expect to change and every test the verifier should run.",
    "When the repository has no test tooling, name that fallback in tests instead of leaving the list empty: a command that can actually run here, for example node --experimental-strip-types -e '<runtime assertion>' against the changed code, or a direct runtime assertion, and say in risks that no configured check command exists. Never name a command the repository cannot run, and never leave tests empty when the change is verifiable.",
    `The run title is: build: ${firstLine(input.task)}`,
  ].join("\n");
}

function implementerPrompt(context: WorkflowNodeContext): string {
  const input = buildInput(context);
  const plan = planOutput(context);
  const verification = verificationOutput(context);
  const review = reviewOutput(context);
  const instructions = responseInstructions(context, "humanReview");
  // The plan is called approved only when a person actually approved it at the
  // plan gate. An `approvalMode: "none"` run never has one.
  const planLabel =
    input.approvalMode === "none" || !input.requirePlanApproval
      ? "The planner's plan (no person approved it; it is the planner worker's report):"
      : "Approved plan:";
  return [
    "You are the implementer for one scoped build.",
    ...workerRules(context),
    "",
    "Implement the plan in this directory. Edit only files the task needs, keep the change focused, and run the checks you can run while you work.",
    "Collect the full set of files this run changed, including files changed in an earlier round. Do not leave unreported edits behind.",
    "",
    ...(plan === undefined ? [] : [planLabel, JSON.stringify(plan), ""]),
    ...(verification === undefined || verification.passed
      ? []
      : [
          "The previous verification failed. Fix these exact results:",
          JSON.stringify(verification),
          "",
        ]),
    ...(review === undefined || review.verdict === "approve"
      ? []
      : ["The previous review requested changes:", JSON.stringify(review), ""]),
    ...(instructions === undefined
      ? []
      : ["The person reviewing the change requested this:", instructions, ""]),
    ...REPORT_RULES,
    "Do not claim a check you did not run. The tester verifies independently.",
    `The run title is: build: ${firstLine(input.task)}`,
  ].join("\n");
}

function testerPrompt(context: WorkflowNodeContext): string {
  const input = buildInput(context);
  const plan = planOutput(context);
  const implementation = implementationOutput(context);
  return [
    "You are the independent tester for one scoped build.",
    ...workerRules(context),
    "",
    "Verify the current working tree against the plan and the task. You may run repository checks, tests, and read-only git inspection.",
    "Your tools include bash only so you can run tests and inspect the tree; the allowlist cannot restrict bash to read-only commands, so this is prompt-only enforcement.",
    "Editing is forbidden in this step: never use bash, or any other tool, to create, modify, delete, or move a file. Do not fix failures yourself. Do not install new dependencies, change git state, or run publication commands.",
    "Run the plan's tests that apply to this change, plus the repository's own relevant check command. Record the exact command and its exit code.",
    "No-tooling fallback: when the repository has no test tooling — no test runner, no package.json test script, and no configured check command — do not invent a command that cannot run. Verify the change with a command that actually runs and exits 0, for example node --experimental-strip-types -e '<runtime assertion>' against the changed code, or a direct runtime assertion.",
    "State plainly in notes which form of verification you used and why the repository had no check command to run.",
    "Never list a command whose exit code was non-zero in a passed:true report: the workflow refuses a passing report that carries a non-zero exit. If a probe you tried exited non-zero, either report passed false with that real exit code or leave the probe out of commands and explain in notes why it was not a valid check.",
    "",
    ...(plan === undefined ? [] : ["Plan under test:", JSON.stringify(plan), ""]),
    ...(implementation === undefined
      ? []
      : ["Implementer report:", JSON.stringify(implementation), ""]),
    ...REPORT_RULES,
    "Set passed to true only when every command you report exited 0 and the plan's tests were actually exercised. Use passed false with the real failing exit codes otherwise.",
    `The run title is: build: ${firstLine(input.task)}`,
  ].join("\n");
}

function reviewerPrompt(context: WorkflowNodeContext): string {
  const input = buildInput(context);
  const plan = planOutput(context);
  const implementation = implementationOutput(context);
  const verification = verificationOutput(context);
  return [
    "You are the reviewer for one scoped build. Review only; do not edit files.",
    ...workerRules(context),
    "",
    `Review the working tree against ${input.baseBranch}, the plan, and the task. Use read-only git inspection, for example git diff ${input.baseBranch}.`,
    "Your tools include bash only so you can inspect the diff and run checks; the allowlist cannot restrict bash to read-only commands, so this is prompt-only enforcement.",
    "Editing is forbidden in this step: never use bash, or any other tool, to create, modify, delete, or move a file.",
    "Check correctness, scope, tests, and risks. Report concrete findings with a repository-relative path.",
    "Use severity error for a defect that must block acceptance, warning for a real concern that does not block, and info for context.",
    "Approve only when there is no error finding and the change is ready for a person to accept.",
    "",
    ...(plan === undefined ? [] : ["Plan:", JSON.stringify(plan), ""]),
    ...(implementation === undefined
      ? []
      : ["Implementer report:", JSON.stringify(implementation), ""]),
    ...(verification === undefined ? [] : ["Verification:", JSON.stringify(verification), ""]),
    ...REPORT_RULES,
    'Use verdict "changes_requested" with at least one finding whenever an error finding remains.',
    "Every finding path is repository-relative, with no absolute form and no '..' segment.",
    `The run title is: build: ${firstLine(input.task)}`,
  ].join("\n");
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

/** Find this run's own commit near the head, so a retried attempt adopts it. */
async function findRunCommit(
  cwd: string,
  marker: string,
  signal: AbortSignal,
): Promise<string | undefined> {
  const revision = await git(
    cwd,
    ["log", "-1", "--format=%H", "--fixed-strings", `--grep=${marker}`],
    signal,
  ).catch(() => "");
  return revision.length === 0 ? undefined : revision;
}

/** Run one git command in the project directory and return trimmed stdout. */
async function git(cwd: string, args: string[], signal: AbortSignal): Promise<string> {
  const result = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 2_000_000,
    timeout: 60_000,
    signal,
  });
  return result.stdout.trim();
}

/** NUL-separated git output as a list, for paths that may contain spaces. */
async function gitPaths(cwd: string, args: string[], signal: AbortSignal): Promise<string[]> {
  const result = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 2_000_000,
    timeout: 60_000,
    signal,
  });
  return result.stdout.split("\u0000").filter((entry) => entry.length > 0);
}

/**
 * The pre-workflow HEAD and branch.
 *
 * A worker has `bash`, so "no git write by workers" cannot be a prompt-only
 * rule. Recording HEAD before the first edit lets the commit step refuse a
 * history that moved without the workflow moving it.
 */
type RepositoryBaseline = { head: string; branch: string };

function parseBaseline(value: unknown): RepositoryBaseline {
  const baseline = record(value, "build repository baseline");
  const head = baseline.head;
  const branch = baseline.branch;
  if (typeof head !== "string" || head.trim().length === 0) {
    throw new Error("build repository baseline head must be a non-empty string");
  }
  if (typeof branch !== "string" || branch.trim().length === 0) {
    throw new Error("build repository baseline branch must be a non-empty string");
  }
  return { head: head.trim(), branch: branch.trim() };
}

async function repositoryBaseline(context: WorkflowNodeContext): Promise<RepositoryBaseline> {
  const cwd = projectCwd(context);
  return {
    head: await git(cwd, ["rev-parse", "HEAD"], context.signal),
    branch: await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], context.signal),
  };
}

/** A reported path that may be committed: a regular file or a tracked path. */
type ReportedPaths = {
  files: string[];
  directories: string[];
  missing: string[];
};

async function classifyReportedPaths(
  cwd: string,
  reported: readonly string[],
  signal: AbortSignal,
): Promise<ReportedPaths> {
  const files: string[] = [];
  const directories: string[] = [];
  const missing: string[] = [];
  for (const file of [...new Set(reported)].sort()) {
    const stats = statSync(path.join(cwd, file), { throwIfNoEntry: false });
    if (stats?.isDirectory() === true) {
      directories.push(file);
      continue;
    }
    if (stats?.isFile() === true) {
      files.push(file);
      continue;
    }
    // A path that is gone may still be a tracked deletion, which is a real
    // part of the change; anything else cannot be committed.
    const tracked = await gitPaths(cwd, ["ls-files", "-z", "--", file], signal).catch(() => []);
    if (tracked.length === 0) missing.push(file);
    else files.push(file);
  }
  return { files, directories, missing };
}

/**
 * Commit preconditions the graph route alone cannot guarantee.
 *
 * Recovery may re-enter the action, so the authority flag and the recorded
 * human acceptance are re-read here instead of being assumed from the edge that
 * routed to this node.
 */
function assertCommitAuthorized(context: WorkflowActionContext): void {
  if (buildInput(context).approvalMode !== "human") {
    throw new Error(
      "build commit action requires approvalMode human: approvalMode none never commits unaccepted work",
    );
  }
  if (!buildInput(context).authority.commit) {
    throw new Error("build commit action requires authority.commit true");
  }
  const response = context.outputs[REVIEW_GATE] as HumanDecisionResponse | undefined;
  if (response?.choice !== "accept") {
    throw new Error(
      "build commit action requires a recorded human accept decision at the review gate",
    );
  }
}

/**
 * Optional local commit, only after a verified human accepted the change.
 *
 * The commit is exactly the reported set or nothing:
 *
 * - a reported path that is a directory is refused, because `git add` on a
 *   directory stages work nobody reviewed;
 * - a dirty index is refused, because committing the index would include it;
 * - the staged set is compared with the reported set before the commit, and a
 *   mismatch unstages this step and refuses;
 * - HEAD and the branch must still be where the workflow left them, so a worker
 *   that committed or switched branches is visible instead of silently kept.
 *
 * The effect is idempotent because the run marker in the commit body is a
 * read-back receipt: a retried attempt that finds its own marker adopts the
 * existing commit instead of committing twice.
 */
async function commitAcceptedChange(context: WorkflowActionContext): Promise<unknown> {
  const input = buildInput(context);
  assertCommitAuthorized(context);
  const implementation = parseBuildImplementation(reportData(context, IMPLEMENT_NODE));
  const marker = `${COMMIT_MARKER}${context.state.runId}`;
  const cwd = input.projectCwd;
  const existing = await findRunCommit(cwd, marker, context.signal);
  if (existing !== undefined) {
    return { committed: true, adopted: true, revision: existing };
  }
  const baseline = parseBaseline(context.outputs.baseline);
  const head = await git(cwd, ["rev-parse", "HEAD"], context.signal);
  const branch = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], context.signal);
  if (head !== baseline.head || branch !== baseline.branch) {
    return {
      committed: false,
      adopted: false,
      reason: `refusing to commit: HEAD moved from ${baseline.head} (${baseline.branch}) to ${head} (${branch}) before the workflow commit, so a worker changed git history`,
    };
  }
  if (implementation.changedFiles.length === 0) {
    return {
      committed: false,
      adopted: false,
      reason: "implementation reported no changed files to commit",
    };
  }
  const reported = await classifyReportedPaths(cwd, implementation.changedFiles, context.signal);
  if (reported.directories.length > 0) {
    return {
      committed: false,
      adopted: false,
      reason: `refusing to commit: reported path(s) are directories, not files: ${reported.directories.join(", ")}. Report each changed file.`,
    };
  }
  if (reported.files.length === 0) {
    return {
      committed: false,
      adopted: false,
      reason: `refusing to commit: no reported file exists or is tracked: ${reported.missing.join(", ")}`,
    };
  }
  const preStaged = await gitPaths(cwd, ["diff", "--cached", "--name-only", "-z"], context.signal);
  if (preStaged.length > 0) {
    return {
      committed: false,
      adopted: false,
      reason: `refusing to commit: the git index already has staged changes (${preStaged.join(", ")}), which are not part of the reviewed change. Unstage them or commit them separately.`,
    };
  }
  const prefix = await git(cwd, ["rev-parse", "--show-prefix"], context.signal);
  const expected = reported.files.map((file) => `${prefix}${file}`).sort();
  await git(cwd, ["add", "--", ...reported.files], context.signal);
  const staged = (
    await gitPaths(cwd, ["diff", "--cached", "--name-only", "-z"], context.signal)
  ).sort();
  if (staged.length === 0) {
    return {
      committed: false,
      adopted: false,
      reason: "the reported files had no staged changes to commit",
    };
  }
  const unexpected = staged.filter((file) => !expected.includes(file));
  const absent = expected.filter((file) => !staged.includes(file));
  if (unexpected.length > 0 || absent.length > 0) {
    // The index was clean before this step, so restoring it is exact.
    await git(cwd, ["reset", "-q", "HEAD", "--", ...reported.files], context.signal).catch(
      () => "",
    );
    return {
      committed: false,
      adopted: false,
      reason: `refusing to commit: the staged set differs from the reported files (extra: ${unexpected.join(", ") || "none"}; not staged: ${absent.join(", ") || "none"})`,
    };
  }
  const skipped = reported.missing;
  await git(
    cwd,
    [
      "commit",
      "-m",
      `build: ${firstLine(input.task)}`,
      "-m",
      `${implementation.summary}\n\n${marker}\nBuild scope: ${input.scope}`,
    ],
    context.signal,
  );
  return {
    committed: true,
    adopted: false,
    revision: await git(cwd, ["rev-parse", "HEAD"], context.signal),
    ...(skipped.length === 0
      ? {}
      : { reason: `skipped reported path(s) that no longer exist: ${skipped.join(", ")}` }),
  };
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
