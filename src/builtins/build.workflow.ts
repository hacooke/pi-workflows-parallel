/**
 * Built-in `build`: plan, implement, test, and review one scoped change with
 * isolated co-agent workers, then stop at a verified-human decision.
 *
 * The graph is one ordinary workflow run. It uses no group, swarm, or fan-out:
 * every worker runs alone in the same existing project directory, one after
 * another. Several runs can build at the same time when each one is pointed at
 * a different directory, such as its own worktree.
 *
 * V1 is local. It never creates a branch or worktree, and it never pushes,
 * opens a pull request, merges, releases, or deploys. The only publication it
 * performs is a local commit, and only when `authority.commit` is true and a
 * person accepted the reviewed change. Those limits are rejected at start
 * rather than silently ignored.
 */

import { execFile } from "node:child_process";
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
  BUILD_REPORT_SCHEMA,
  firstLine,
  parseBuildAccepted,
  parseBuildCommit,
  parseBuildImplementation,
  parseBuildInput,
  parseBuildPlan,
  parseBuildReview,
  parseBuildStopped,
  parseBuildVerification,
  record,
  type BuildAccepted,
  type BuildAuthority,
  type BuildDecision,
  type BuildImplementation,
  type BuildInput,
  type BuildPlan,
  type BuildReview,
  type BuildRounds,
  type BuildStopped,
  type BuildVerification,
} from "./build-contract.js";

const execFileAsync = promisify(execFile);

const COMMIT_MARKER = "Pi-Build-Run: ";

const PLAN_NODE = "plan";
const IMPLEMENT_NODE = "implement";
const VERIFY_NODE = "verify";
const REVIEW_NODE = "review";

const PLAN_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string", minLength: 1 },
    steps: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1 },
    files: { type: "array", items: { type: "string", minLength: 1 } },
    tests: { type: "array", items: { type: "string", minLength: 1 } },
    risks: { type: "array", items: { type: "string", minLength: 1 } },
  },
  required: ["summary", "steps", "files", "tests", "risks"],
  additionalProperties: false,
} as const;

const IMPLEMENTATION_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string", minLength: 1 },
    changedFiles: { type: "array", items: { type: "string", minLength: 1 } },
    notes: { type: "array", items: { type: "string", minLength: 1 } },
  },
  required: ["summary", "changedFiles", "notes"],
  additionalProperties: false,
} as const;

const CHECK_SCHEMA = {
  type: "object",
  properties: {
    command: { type: "string", minLength: 1 },
    exitCode: { type: "integer" },
    summary: { type: "string", minLength: 1 },
  },
  required: ["command", "exitCode", "summary"],
  additionalProperties: false,
} as const;

const VERIFICATION_SCHEMA = {
  type: "object",
  properties: {
    passed: { type: "boolean" },
    commands: { type: "array", items: CHECK_SCHEMA, minItems: 1 },
    notes: { type: "array", items: { type: "string", minLength: 1 } },
  },
  required: ["passed", "commands", "notes"],
  additionalProperties: false,
} as const;

const FINDING_SCHEMA = {
  type: "object",
  properties: {
    path: { type: "string", minLength: 1 },
    severity: { type: "string", enum: ["error", "warning", "info"] },
    summary: { type: "string", minLength: 1 },
  },
  required: ["path", "severity", "summary"],
  additionalProperties: false,
} as const;

const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["approve", "changes_requested"] },
    summary: { type: "string", minLength: 1 },
    findings: { type: "array", items: FINDING_SCHEMA },
  },
  required: ["verdict", "summary", "findings"],
  additionalProperties: false,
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

function decisionFromState(context: WorkflowNodeContext): BuildDecision {
  const receipt = context.state.humanDecision;
  if (receipt === undefined) throw new Error("build human decision receipt is missing");
  return {
    choice: receipt.response.choice,
    provenance: receipt.provenance,
    ...(receipt.response.input === undefined ? {} : { input: { ...receipt.response.input } }),
  };
}

function responseChoice(context: WorkflowNodeContext, nodeId: string): string {
  const response = context.outputs[nodeId] as HumanDecisionResponse | undefined;
  if (response === undefined || typeof response.choice !== "string") {
    throw new Error(`build ${nodeId} response is missing`);
  }
  return response.choice;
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
    "Read the repository before planning. Do not edit files.",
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
    'Send data with exactly this shape: {"summary": "what the change is", "steps": ["ordered step"], "files": ["repository-relative path"], "tests": ["exact command or check"], "risks": ["known risk or open question"]}.',
    "Report every file you expect to change and every test the verifier should run.",
    `The run title is: build: ${firstLine(input.task)}`,
  ].join("\n");
}

function implementerPrompt(context: WorkflowNodeContext): string {
  const input = buildInput(context);
  const plan = planOutput(context);
  const verification = verificationOutput(context);
  const review = reviewOutput(context);
  const instructions = responseInstructions(context, "humanReview");
  return [
    "You are the implementer for one scoped build.",
    ...workerRules(context),
    "",
    "Implement the plan in this directory. Edit only files the task needs, keep the change focused, and run the checks you can run while you work.",
    "Collect the full set of files this run changed, including files changed in an earlier round. Do not leave unreported edits behind.",
    "",
    ...(plan === undefined ? [] : ["Approved plan:", JSON.stringify(plan), ""]),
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
    'Send data with exactly this shape: {"summary": "what changed", "changedFiles": ["repository-relative path"], "notes": ["verification or repair note"]}.',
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
    "Do not edit source files. Do not fix failures yourself. Do not install new dependencies, change git state, or run publication commands.",
    "Run the plan's tests that apply to this change, plus the repository's own relevant check command. Record the exact command and its exit code.",
    "",
    ...(plan === undefined ? [] : ["Plan under test:", JSON.stringify(plan), ""]),
    ...(implementation === undefined
      ? []
      : ["Implementer report:", JSON.stringify(implementation), ""]),
    ...REPORT_RULES,
    'Send data with exactly this shape: {"passed": true, "commands": [{"command": "exact command", "exitCode": 0, "summary": "what it proved"}], "notes": ["coverage gap or residual risk"]}.',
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
    'Send data with exactly this shape: {"verdict": "approve", "summary": "review outcome", "findings": [{"path": "repository-relative path", "severity": "error|warning|info", "summary": "what is wrong and where"}]}.',
    'Use verdict "changes_requested" whenever an error finding remains. Send an empty findings array only when the review found nothing.',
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
          { label: "Repair rounds", value: String(input.maxRepairRounds) },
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

function routePlan(context: WorkflowNodeContext): { route: "human" | "implement" } {
  return { route: buildInput(context).requirePlanApproval ? "human" : "implement" };
}

function routeVerification(context: WorkflowNodeContext): {
  route: "review" | "repair" | "blocked";
} {
  const verification = verificationOutput(context);
  if (verification === undefined) throw new Error("build has no verification output to route");
  if (verification.passed) return { route: "review" };
  return visitCount(context, VERIFY_NODE) >= buildInput(context).maxRepairRounds + 1
    ? { route: "blocked" }
    : { route: "repair" };
}

function routeReview(context: WorkflowNodeContext): {
  route: "human" | "repair" | "blocked";
} {
  const review = reviewOutput(context);
  if (review === undefined) throw new Error("build has no review output to route");
  if (review.verdict === "approve") return { route: "human" };
  return visitCount(context, REVIEW_NODE) >= buildInput(context).maxRepairRounds + 1
    ? { route: "blocked" }
    : { route: "repair" };
}

function routeCommit(context: WorkflowNodeContext): { route: "commit" | "skip" } {
  return { route: buildInput(context).authority.commit ? "commit" : "skip" };
}

function verificationBlocker(context: WorkflowNodeContext): never {
  const verification = verificationOutput(context);
  const input = buildInput(context);
  const failures = (verification?.commands ?? [])
    .filter((check) => check.exitCode !== 0)
    .map((check) => `${check.command} exited ${check.exitCode}: ${check.summary}`);
  throw new Error(
    [
      `build stopped after ${visitCount(context, VERIFY_NODE)} verification round(s), above the repair limit of ${input.maxRepairRounds}.`,
      "Accepted work stayed in the working tree and was not committed.",
      ...(failures.length === 0
        ? ["The tester reported failure without a failing command."]
        : failures),
    ].join(" "),
  );
}

function reviewBlocker(context: WorkflowNodeContext): never {
  const review = reviewOutput(context);
  const input = buildInput(context);
  const errors = (review?.findings ?? [])
    .filter((finding) => finding.severity === "error")
    .map((finding) => `${finding.path}: ${finding.summary}`);
  throw new Error(
    [
      `build stopped after ${visitCount(context, REVIEW_NODE)} review round(s), above the repair limit of ${input.maxRepairRounds}.`,
      "Accepted work stayed in the working tree and was not committed.",
      ...(errors.length === 0
        ? ["The reviewer requested changes without an error finding."]
        : errors),
    ].join(" "),
  );
}

function stoppedPlan(context: WorkflowNodeContext): BuildStopped {
  const input = buildInput(context);
  const plan = planOutput(context);
  return {
    schema: BUILD_REPORT_SCHEMA,
    status: "stopped",
    reason: "plan-stopped",
    task: input.task,
    projectCwd: input.projectCwd,
    baseBranch: input.baseBranch,
    scope: input.scope,
    authority: input.authority,
    ...(plan === undefined ? {} : { plan }),
    decision: decisionFromState(context),
    rounds: roundCounts(context),
  };
}

function stoppedReview(context: WorkflowNodeContext): BuildStopped {
  const input = buildInput(context);
  const plan = planOutput(context);
  return {
    schema: BUILD_REPORT_SCHEMA,
    status: "stopped",
    reason: "review-stopped",
    task: input.task,
    projectCwd: input.projectCwd,
    baseBranch: input.baseBranch,
    scope: input.scope,
    authority: input.authority,
    ...(plan === undefined ? {} : { plan }),
    decision: decisionFromState(context),
    rounds: roundCounts(context),
  };
}

function finish(context: WorkflowNodeContext): BuildAccepted {
  const input = buildInput(context);
  const plan = planOutput(context);
  const implementation = implementationOutput(context);
  const verification = verificationOutput(context);
  const review = reviewOutput(context);
  if (plan === undefined) throw new Error("build finished without a plan");
  if (implementation === undefined) throw new Error("build finished without an implementation");
  if (verification === undefined) throw new Error("build finished without verification");
  if (review === undefined) throw new Error("build finished without a review");
  const planDecision =
    input.requirePlanApproval && context.outputs.approvePlan !== undefined
      ? ({
          choice: responseChoice(context, "approvePlan"),
          provenance: "human" as const,
        } satisfies BuildDecision)
      : undefined;
  return {
    schema: BUILD_REPORT_SCHEMA,
    status: "accepted",
    task: input.task,
    projectCwd: input.projectCwd,
    baseBranch: input.baseBranch,
    scope: input.scope,
    authority: input.authority,
    plan,
    implementation,
    verification,
    review,
    ...(planDecision === undefined ? {} : { planDecision }),
    decision: decisionFromState(context),
    commit:
      context.outputs.commit === undefined
        ? {
            committed: false,
            adopted: false,
            reason: "authority.commit is false; the accepted change stays in the working tree",
          }
        : parseBuildCommit(context.outputs.commit),
    rounds: roundCounts(context),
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

/**
 * Optional local commit, only after a verified human accepted the change.
 *
 * The effect is idempotent because the run marker in the commit body is a
 * read-back receipt: a retried attempt that finds its own marker adopts the
 * existing commit instead of committing twice.
 */
async function commitAcceptedChange(context: WorkflowActionContext): Promise<unknown> {
  const input = buildInput(context);
  const implementation = parseBuildImplementation(reportData(context, IMPLEMENT_NODE));
  const marker = `${COMMIT_MARKER}${context.state.runId}`;
  const cwd = input.projectCwd;
  const existing = await findRunCommit(cwd, marker, context.signal);
  if (existing !== undefined) {
    return { committed: true, adopted: true, revision: existing };
  }
  if (implementation.changedFiles.length === 0) {
    return {
      committed: false,
      adopted: false,
      reason: "implementation reported no changed files to commit",
    };
  }
  await git(cwd, ["add", "--", ...implementation.changedFiles], context.signal);
  const staged = await git(cwd, ["diff", "--cached", "--name-only"], context.signal);
  if (staged.length === 0) {
    return {
      committed: false,
      adopted: false,
      reason: "the reported files had no staged changes to commit",
    };
  }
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
    stopped: { from: "stoppedReview", validate: parseBuildStopped },
  },
  nodes: {
    [PLAN_NODE]: coAgent({
      role: "planner",
      prompt: plannerPrompt,
      projectCwd: workerProjectCwd,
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
    approvePlan: humanDecision({
      audience: "operator",
      choices: planChoices,
      request: (context) => ({
        title: "Approve the build plan",
        subject: {
          task: buildInput(context).task,
          projectCwd: buildInput(context).projectCwd,
          baseBranch: buildInput(context).baseBranch,
          scope: buildInput(context).scope,
          plan: planOutput(context),
        },
        presentation: planPresentation(context),
      }),
    }),
    [IMPLEMENT_NODE]: coAgent({
      role: "implementer",
      prompt: implementerPrompt,
      projectCwd: workerProjectCwd,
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
      request: (context) => ({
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
      }),
    }),
    routeCommit: compute({ run: routeCommit }),
    commit: action({
      effect: idempotentEffect("git.commit"),
      run: commitAcceptedChange,
    }),
    verificationBlocked: compute({ run: verificationBlocker }),
    reviewBlocked: compute({ run: reviewBlocker }),
    finish: compute({ run: finish }),
    stoppedPlan: compute({ run: stoppedPlan }),
    stoppedReview: compute({ run: stoppedReview }),
  },
  edges: [
    { from: PLAN_NODE, to: "routePlan" },
    {
      from: "routePlan",
      switch: { on: "$.route", cases: { human: "approvePlan", implement: IMPLEMENT_NODE } },
    },
    humanDecisionEdge({
      from: "approvePlan",
      choices: planChoices,
      cases: { continue: IMPLEMENT_NODE, replan: PLAN_NODE, stop: "stoppedPlan" },
    }),
    { from: IMPLEMENT_NODE, to: VERIFY_NODE },
    { from: VERIFY_NODE, to: "routeVerification" },
    {
      from: "routeVerification",
      switch: {
        on: "$.route",
        cases: { review: REVIEW_NODE, repair: IMPLEMENT_NODE, blocked: "verificationBlocked" },
      },
    },
    { from: REVIEW_NODE, to: "routeReview" },
    {
      from: "routeReview",
      switch: {
        on: "$.route",
        cases: { human: "humanReview", repair: IMPLEMENT_NODE, blocked: "reviewBlocked" },
      },
    },
    humanDecisionEdge({
      from: "humanReview",
      choices: reviewChoices,
      cases: { accept: "routeCommit", changes: IMPLEMENT_NODE, stop: "stoppedReview" },
    }),
    { from: "routeCommit", switch: { on: "$.route", cases: { commit: "commit", skip: "finish" } } },
    { from: "commit", to: "finish" },
  ],
});

export default buildWorkflow;
