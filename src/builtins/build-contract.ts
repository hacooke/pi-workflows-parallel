/**
 * Input and report contracts for the built-in `build` workflow.
 *
 * The workflow runs four isolated co-agent workers (planner, implementer,
 * tester, reviewer) in one existing project directory. `approvalMode: "human"`
 * (the default) keeps two verified-human gates and an optional scoped local
 * commit. `approvalMode: "none"` removes both human gates, never commits, and
 * completes with an explicitly unaccepted candidate result. V1 is
 * deliberately local: it never pushes, opens a pull request, merges, releases,
 * or deploys, and it never creates, switches, or removes a worktree or branch.
 */

import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import { coAgentExtensionShapeIssues } from "../workflows/co-agent/extensions.js";
import { CO_AGENT_MODEL_SHAPE, coAgentModelViolation } from "../workflows/co-agent/model.js";
import { hasParentSegment } from "../workflows/path-rules.js";

export const BUILD_REPORT_SCHEMA = "pi-workflows.build-report.v1";

export const BUILD_AUTHORITY_FIELDS = [
  "commit",
  "push",
  "openPullRequest",
  "merge",
  "release",
  "deploy",
] as const;

export type BuildAuthorityField = (typeof BUILD_AUTHORITY_FIELDS)[number];

export type BuildAuthority = Record<BuildAuthorityField, boolean>;

const UNSUPPORTED_AUTHORITY: Record<Exclude<BuildAuthorityField, "commit">, string> = {
  push: "push",
  openPullRequest: "open pull requests",
  merge: "merge",
  release: "release",
  deploy: "deploy",
};

export const DEFAULT_MAX_REPAIR_ROUNDS = 2;
export const MAX_MAX_REPAIR_ROUNDS = 5;
export const DEFAULT_NODE_TIMEOUT_MINUTES = 30;
export const MAX_NODE_TIMEOUT_MINUTES = 480;

/**
 * Repository-relative path pattern shared by the parser and every report
 * schema, so the child `workflow_status` tool rejects the same paths the
 * authored validator rejects: no absolute form, no `..` segment, and not
 * whitespace only.
 */
export const BUILD_RELATIVE_PATH_PATTERN = String.raw`^(?=.*\S)(?![A-Za-z]:[\\/])(?![\\/])(?!\.\.(?:[\\/]|$))(?!.*[\\/]\.\.(?:[\\/]|$))[\s\S]+$`;

/** Text that must contain a non-whitespace character, matching `nonEmptyText`. */
export const BUILD_NON_BLANK_TEXT_PATTERN = String.raw`\S`;

/**
 * One requested worker model. An empty, malformed, or whitespace-carrying value
 * fails at start: a worker that falls back to its own default model is exactly
 * the failure this field exists to prevent, so a near miss is never coerced. The
 * shape is the engine's own `co-agent.model` rule, so the value a run accepts,
 * the value a worker spawns on, and the durable `workerModel` cannot disagree.
 */
export function parseBuildWorkerModel(value: unknown, label = "build model"): string {
  if (typeof value !== "string" || coAgentModelViolation(value) !== undefined) {
    throw new Error(`${label} must be ${CO_AGENT_MODEL_SHAPE}`);
  }
  return value;
}

/**
 * The extension paths every worker of this run must load, in authored order.
 *
 * The rule is the engine's own `co-agent.extensions` shape rule, not a copy, so
 * the value a build run accepts and the value a co-agent node accepts cannot
 * disagree about an empty entry, a `..` segment, a duplicate, or a non-string.
 * Existence, file-versus-directory, and the resolved absolute path are checked
 * again by the node runtime before each worker's launch intent, so a path that
 * disappears between start and launch still spawns nothing.
 *
 * Omitted means no workflow-specific extension: every worker loads the bridge
 * and the server environment allowlist only.
 */
export function parseBuildExtensions(value: unknown): string[] {
  if (value === undefined) return [];
  const firstIssue = coAgentExtensionShapeIssues(value)[0];
  if (firstIssue !== undefined) throw new Error(`build ${firstIssue}`);
  return [...(value as string[])];
}

/**
 * The durable report spelling. `null` is meaningful: each worker resolved its
 * own default model, which is what a run that omits `model` still does.
 */
export function parseReportWorkerModel(value: unknown, label: string): string | null {
  if (value === null) return null;
  if (value === undefined) {
    throw new Error(`${label} workerModel must be ${CO_AGENT_MODEL_SHAPE} or null`);
  }
  return parseBuildWorkerModel(value, `${label} workerModel`);
}

/**
 * The durable extension spelling: the run's own list, and `[]` when it authored
 * none. The shared extension rule decides what a usable entry is, so a report
 * cannot record an entry the start would have rejected.
 */
export function parseReportWorkerExtensions(value: unknown, label: string): string[] {
  if (value === undefined) {
    throw new Error(`${label} workerExtensions must be an array of filesystem paths`);
  }
  const firstIssue = coAgentExtensionShapeIssues(value)[0];
  if (firstIssue !== undefined) {
    // The shared rule names its own field `extensions`; this durable field is
    // `workerExtensions`, so one rename makes the message name what a reader of
    // the report actually sees. The rule itself is unchanged.
    throw new Error(`${label} ${firstIssue.replace(/^extensions/u, "workerExtensions")}`);
  }
  return [...(value as string[])];
}

/**
 * Who approves the result. `human` keeps both protected gates; `none` removes
 * them and finishes as an unaccepted candidate.
 */
export const BUILD_APPROVAL_MODES = ["human", "none"] as const;
export type BuildApprovalMode = (typeof BUILD_APPROVAL_MODES)[number];

export type BuildInput = {
  task: string;
  projectCwd: string;
  baseBranch: string;
  scope: string;
  authority: BuildAuthority;
  approvalMode: BuildApprovalMode;
  requirePlanApproval: boolean;
  maxRepairRounds: number;
  nodeTimeoutMinutes: number;
  /**
   * Exact model every worker of this run must use. Omitted means each worker
   * resolves its own default, which is the behaviour every earlier run had.
   */
  model?: string;
  /**
   * Extension paths every worker of this run must load. Empty means each worker
   * loads the bridge and the server environment allowlist only.
   */
  extensions: string[];
};

export type BuildPlan = {
  summary: string;
  steps: string[];
  files: string[];
  tests: string[];
  risks: string[];
};

export type BuildImplementation = {
  summary: string;
  changedFiles: string[];
  notes: string[];
};

export type BuildCheck = {
  command: string;
  exitCode: number;
  summary: string;
};

export type BuildVerification = {
  passed: boolean;
  commands: BuildCheck[];
  notes: string[];
};

export const BUILD_FINDING_SEVERITIES = ["error", "warning", "info"] as const;
export type BuildFindingSeverity = (typeof BUILD_FINDING_SEVERITIES)[number];

export type BuildFinding = {
  path: string;
  severity: BuildFindingSeverity;
  summary: string;
};

export const BUILD_REVIEW_VERDICTS = ["approve", "changes_requested"] as const;
export type BuildReviewVerdict = (typeof BUILD_REVIEW_VERDICTS)[number];

export type BuildReview = {
  verdict: BuildReviewVerdict;
  summary: string;
  findings: BuildFinding[];
};

export type BuildCommit = {
  committed: boolean;
  adopted: boolean;
  revision?: string;
  reason?: string;
};

export type BuildDecision = {
  choice: string;
  provenance?: "human" | "timeout";
  input?: Record<string, string>;
};

export type BuildRounds = {
  plan: number;
  implement: number;
  verify: number;
  review: number;
};

/**
 * The worker model a report is evidence from. `null` records that the run
 * requested no model, so each worker resolved its own default; it is not an
 * unknown value.
 */
export type BuildWorkerModel = string | null;

/**
 * The extensions a report is evidence from: the run's own `extensions` input in
 * authored order. An empty array records that the run supplied none, so every
 * worker loaded the bridge and the server environment allowlist only.
 */
export type BuildWorkerExtensions = string[];

export type BuildAccepted = {
  schema: typeof BUILD_REPORT_SCHEMA;
  status: "accepted";
  approvalMode: "human";
  accepted: true;
  acceptedBy: "human";
  workerModel: BuildWorkerModel;
  workerExtensions: BuildWorkerExtensions;
  task: string;
  projectCwd: string;
  baseBranch: string;
  scope: string;
  authority: BuildAuthority;
  plan: BuildPlan;
  implementation: BuildImplementation;
  verification: BuildVerification;
  review: BuildReview;
  planDecision?: BuildDecision;
  decision: BuildDecision;
  commit: BuildCommit;
  rounds: BuildRounds;
};

export type BuildStoppedReason = "plan-stopped" | "review-stopped";

/**
 * Why an unfinished run stopped short. `plan-blocked` is the plan gate's own
 * bound: the person kept asking for a new plan, so the run reports the bound it
 * reached instead of spending the step budget with no report at all.
 */
export const BUILD_BLOCKED_REASONS = [
  "plan-blocked",
  "verification-blocked",
  "review-blocked",
] as const;

export type BuildBlockedReason = (typeof BUILD_BLOCKED_REASONS)[number];

export function isBuildBlockedReason(value: unknown): value is BuildBlockedReason {
  return typeof value === "string" && (BUILD_BLOCKED_REASONS as readonly string[]).includes(value);
}

/**
 * Repair accounting for one report: the declared bound and the rounds that
 * consumed it. Counts are failures and person-requested rounds, not node
 * visits; a passing verification or an approving review never consumes one.
 * The plan gate's replan rounds share the same bound, so a run that keeps
 * asking for a new plan stops at the same limit instead of the step budget.
 */
export type BuildRepairs = {
  limit: number;
  planReplans: number;
  verificationFailures: number;
  reviewFailures: number;
  humanChangeRounds: number;
};

/** Evidence one unfinished report keeps from whatever steps already ran. */
export type BuildEvidence = {
  plan?: BuildPlan;
  implementation?: BuildImplementation;
  verification?: BuildVerification;
  review?: BuildReview;
};

/**
 * A finished `approvalMode: "none"` run: independently reviewed work that no
 * person accepted. `accepted: false` and `acceptedBy: null` are the point of
 * this status, so no consumer can read it as human-accepted work.
 */
export type BuildUnaccepted = {
  schema: typeof BUILD_REPORT_SCHEMA;
  status: "unaccepted";
  approvalMode: "none";
  accepted: false;
  acceptedBy: null;
  /**
   * Durable prose that states the review basis. An independent reviewing agent
   * approved this change; no person accepted it, and nothing may be committed
   * or merged on that review alone.
   */
  note: string;
  workerModel: BuildWorkerModel;
  workerExtensions: BuildWorkerExtensions;
  task: string;
  projectCwd: string;
  baseBranch: string;
  scope: string;
  authority: BuildAuthority;
  plan: BuildPlan;
  implementation: BuildImplementation;
  verification: BuildVerification;
  review: BuildReview;
  commit: BuildCommit;
  rounds: BuildRounds;
};

export type BuildStopped = {
  schema: typeof BUILD_REPORT_SCHEMA;
  status: "stopped";
  approvalMode: BuildApprovalMode;
  reason: BuildStoppedReason;
  workerModel: BuildWorkerModel;
  workerExtensions: BuildWorkerExtensions;
  task: string;
  projectCwd: string;
  baseBranch: string;
  scope: string;
  authority: BuildAuthority;
  decision: BuildDecision;
  rounds: BuildRounds;
} & BuildEvidence;

export type BuildBlocked = {
  schema: typeof BUILD_REPORT_SCHEMA;
  status: "blocked";
  approvalMode: BuildApprovalMode;
  reason: BuildBlockedReason;
  workerModel: BuildWorkerModel;
  workerExtensions: BuildWorkerExtensions;
  task: string;
  projectCwd: string;
  baseBranch: string;
  scope: string;
  authority: BuildAuthority;
  repairs: BuildRepairs;
  /** Human-readable reason the bound was exhausted, naming the failures. */
  blocker: string;
  rounds: BuildRounds;
} & BuildEvidence;

export function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

export function nonEmptyText(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function exactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown !== undefined) {
    throw new Error(`${label} does not accept ${unknown}`);
  }
}

function booleanValue(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${label} must be a boolean`);
  return value;
}

function optionalBoolean(value: unknown, label: string, fallback: boolean): boolean {
  return value === undefined ? fallback : booleanValue(value, label);
}

function integerInRange(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer from ${min} through ${max}`);
  }
  return value;
}

function textList(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value.map((item, index) => nonEmptyText(item, `${label}[${index}]`));
}

/** Repository-relative path with no `..` segment and no absolute form. */
export function parseChangedPath(value: unknown, label: string): string {
  const text = nonEmptyText(value, label);
  if (path.isAbsolute(text) || /^[A-Za-z]:[\\/]/u.test(text)) {
    throw new Error(`${label} must be relative to the project directory, received ${text}`);
  }
  if (hasParentSegment(text)) {
    throw new Error(`${label} must not contain a '..' segment, received ${text}`);
  }
  return text;
}

/** Absolute existing directory, with no `..` segment. */
export function parseBuildProjectCwd(value: unknown): string {
  const text = nonEmptyText(value, "build projectCwd");
  if (!path.isAbsolute(text)) throw new Error("build projectCwd must be an absolute path");
  if (hasParentSegment(text)) {
    throw new Error("build projectCwd must not contain a '..' segment");
  }
  const stats = statSync(text, { throwIfNoEntry: false });
  if (stats === undefined) throw new Error("build projectCwd does not exist");
  if (!stats.isDirectory()) throw new Error("build projectCwd is not a directory");
  return text;
}

/** Trimmed stdout of one read-only git command, or undefined when it failed. */
function gitQuery(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 10_000,
    }).trim();
  } catch {
    return undefined;
  }
}

/**
 * Reject a directory the run cannot honestly plan, review, or commit against.
 * The reviewer compares the working tree with `baseBranch`, so both the work
 * tree and the ref must exist before any worker starts: a typo must fail at
 * start instead of silently weakening the review.
 */
function assertGitRepository(projectCwd: string, baseBranch: string): void {
  const workTree = gitQuery(projectCwd, ["rev-parse", "--is-inside-work-tree"]);
  if (workTree !== "true") {
    throw new Error(
      "build projectCwd must be inside a git work tree; run the build in the repository checkout or its worktree",
    );
  }
  if (
    gitQuery(projectCwd, ["rev-parse", "--verify", "--quiet", `${baseBranch}^{commit}`]) ===
    undefined
  ) {
    throw new Error(
      `build baseBranch must resolve to a commit in projectCwd, received ${JSON.stringify(baseBranch)}`,
    );
  }
}

export function parseBuildAuthority(value: unknown): BuildAuthority {
  const authority = value === undefined ? {} : record(value, "build authority");
  exactKeys(authority, BUILD_AUTHORITY_FIELDS, "build authority");
  const parsed = Object.fromEntries(
    BUILD_AUTHORITY_FIELDS.map((field) => [
      field,
      optionalBoolean(authority[field], `build authority ${field}`, false),
    ]),
  ) as BuildAuthority;
  for (const [field, description] of Object.entries(UNSUPPORTED_AUTHORITY)) {
    if (parsed[field as keyof typeof UNSUPPORTED_AUTHORITY]) {
      throw new Error(
        `build v1 does not ${description}; set authority.${field} to false. Start a separate authorized step for that action.`,
      );
    }
  }
  return parsed;
}

export function parseBuildApprovalMode(value: unknown): BuildApprovalMode {
  if (value === undefined) return "human";
  if (typeof value !== "string" || !(BUILD_APPROVAL_MODES as readonly string[]).includes(value)) {
    throw new Error(`build approvalMode must be one of ${BUILD_APPROVAL_MODES.join(", ")}`);
  }
  return value as BuildApprovalMode;
}

export function parseBuildInput(value: unknown): BuildInput {
  const input = record(value, "build input");
  exactKeys(
    input,
    [
      "task",
      "projectCwd",
      "baseBranch",
      "scope",
      "authority",
      "approvalMode",
      "requirePlanApproval",
      "maxRepairRounds",
      "nodeTimeoutMinutes",
      "model",
      "extensions",
    ],
    "build input",
  );
  // Parsed before anything expensive so a near miss fails at start, not after a
  // worker has already spawned on the wrong model.
  const model = input.model === undefined ? undefined : parseBuildWorkerModel(input.model);
  // Shape-checked here with the shared co-agent rule; the node runtime resolves
  // and probes every path again before each worker's launch intent.
  const extensions = parseBuildExtensions(input.extensions);
  const approvalMode = parseBuildApprovalMode(input.approvalMode);
  // Validate the field before it can be short-circuited by the mode, so a
  // malformed value is rejected instead of silently coerced to false.
  const requestedPlanApproval =
    input.requirePlanApproval === undefined
      ? undefined
      : booleanValue(input.requirePlanApproval, "build requirePlanApproval");
  if (approvalMode === "none" && requestedPlanApproval === true) {
    throw new Error(
      "build approvalMode none has no human plan gate; set requirePlanApproval to false or omit it. Use approvalMode human to keep the plan gate.",
    );
  }
  const planApproval = approvalMode === "none" ? false : (requestedPlanApproval ?? true);
  const maxRepairRounds =
    input.maxRepairRounds === undefined
      ? DEFAULT_MAX_REPAIR_ROUNDS
      : integerInRange(input.maxRepairRounds, "build maxRepairRounds", 0, MAX_MAX_REPAIR_ROUNDS);
  const nodeTimeoutMinutes =
    input.nodeTimeoutMinutes === undefined
      ? DEFAULT_NODE_TIMEOUT_MINUTES
      : integerInRange(
          input.nodeTimeoutMinutes,
          "build nodeTimeoutMinutes",
          1,
          MAX_NODE_TIMEOUT_MINUTES,
        );
  const projectCwd = parseBuildProjectCwd(input.projectCwd);
  const baseBranch = nonEmptyText(input.baseBranch, "build baseBranch");
  assertGitRepository(projectCwd, baseBranch);
  const authority = parseBuildAuthority(input.authority);
  if (approvalMode === "none" && authority.commit) {
    throw new Error(
      "build approvalMode none never commits: no person accepted the work. Set authority.commit to false, or use approvalMode human for a local commit after the acceptance gate.",
    );
  }
  return {
    task: nonEmptyText(input.task, "build task"),
    projectCwd,
    baseBranch,
    scope: nonEmptyText(input.scope, "build scope"),
    authority,
    approvalMode,
    requirePlanApproval: planApproval,
    maxRepairRounds,
    nodeTimeoutMinutes,
    ...(model === undefined ? {} : { model }),
    extensions,
  };
}

/** First non-empty line, used for run titles and commit subjects. */
export function firstLine(value: string): string {
  const line = value
    .split(/\r?\n/u)
    .map((item) => item.trim())
    .find((item) => item.length > 0);
  return line ?? value.trim();
}

export function parseBuildPlan(value: unknown): BuildPlan {
  const plan = record(value, "build plan");
  exactKeys(plan, ["summary", "steps", "files", "tests", "risks"], "build plan");
  const steps = textList(plan.steps, "build plan steps");
  if (steps.length === 0) throw new Error("build plan steps must contain at least one step");
  return {
    summary: nonEmptyText(plan.summary, "build plan summary"),
    steps,
    files: textList(plan.files, "build plan files"),
    tests: textList(plan.tests, "build plan tests"),
    risks: textList(plan.risks, "build plan risks"),
  };
}

export function parseBuildImplementation(value: unknown): BuildImplementation {
  const implementation = record(value, "build implementation");
  exactKeys(implementation, ["summary", "changedFiles", "notes"], "build implementation");
  const changedFiles = textList(implementation.changedFiles, "build implementation changedFiles");
  return {
    summary: nonEmptyText(implementation.summary, "build implementation summary"),
    changedFiles: changedFiles.map((file, index) =>
      parseChangedPath(file, `build implementation changedFiles[${index}]`),
    ),
    notes: textList(implementation.notes, "build implementation notes"),
  };
}

export function parseBuildCheck(value: unknown, index: number): BuildCheck {
  const label = `build verification commands[${index}]`;
  const check = record(value, label);
  exactKeys(check, ["command", "exitCode", "summary"], label);
  if (!Number.isInteger(check.exitCode)) {
    throw new Error(`${label} exitCode must be an integer`);
  }
  return {
    command: nonEmptyText(check.command, `${label} command`),
    exitCode: check.exitCode as number,
    summary: nonEmptyText(check.summary, `${label} summary`),
  };
}

export function parseBuildVerification(value: unknown): BuildVerification {
  const verification = record(value, "build verification");
  exactKeys(verification, ["passed", "commands", "notes"], "build verification");
  if (!Array.isArray(verification.commands)) {
    throw new Error("build verification commands must be an array");
  }
  const commands = verification.commands.map(parseBuildCheck);
  const passed = booleanValue(verification.passed, "build verification passed");
  if (passed && commands.length === 0) {
    throw new Error("build verification cannot pass without at least one command");
  }
  const failed = commands.filter((check) => check.exitCode !== 0);
  if (passed && failed.length > 0) {
    throw new Error(
      `build verification cannot pass while ${failed
        .map((check) => `${JSON.stringify(check.command)} exited ${check.exitCode}`)
        .join(", ")}`,
    );
  }
  return {
    passed,
    commands,
    notes: textList(verification.notes, "build verification notes"),
  };
}

export function parseBuildFinding(value: unknown, index: number): BuildFinding {
  const label = `build review findings[${index}]`;
  const finding = record(value, label);
  exactKeys(finding, ["path", "severity", "summary"], label);
  const severity = finding.severity;
  if (
    typeof severity !== "string" ||
    !(BUILD_FINDING_SEVERITIES as readonly string[]).includes(severity)
  ) {
    throw new Error(`${label} severity must be one of ${BUILD_FINDING_SEVERITIES.join(", ")}`);
  }
  return {
    path: parseChangedPath(finding.path, `${label} path`),
    severity: severity as BuildFindingSeverity,
    summary: nonEmptyText(finding.summary, `${label} summary`),
  };
}

export function parseBuildReview(value: unknown): BuildReview {
  const review = record(value, "build review");
  exactKeys(review, ["verdict", "summary", "findings"], "build review");
  const verdict = review.verdict;
  if (
    typeof verdict !== "string" ||
    !(BUILD_REVIEW_VERDICTS as readonly string[]).includes(verdict)
  ) {
    throw new Error(`build review verdict must be one of ${BUILD_REVIEW_VERDICTS.join(", ")}`);
  }
  if (!Array.isArray(review.findings)) throw new Error("build review findings must be an array");
  const findings = review.findings.map(parseBuildFinding);
  if (verdict === "approve" && findings.some((finding) => finding.severity === "error")) {
    throw new Error("build review cannot approve while it reports an error finding");
  }
  if (verdict === "changes_requested" && findings.length === 0) {
    throw new Error("build review changes_requested requires at least one finding");
  }
  return {
    verdict: verdict as BuildReviewVerdict,
    summary: nonEmptyText(review.summary, "build review summary"),
    findings,
  };
}

export function parseBuildCommit(value: unknown): BuildCommit {
  const commit = record(value, "build commit");
  exactKeys(commit, ["committed", "adopted", "revision", "reason"], "build commit");
  const committed = booleanValue(commit.committed, "build commit committed");
  const adopted = booleanValue(commit.adopted, "build commit adopted");
  const revision =
    commit.revision === undefined
      ? undefined
      : nonEmptyText(commit.revision, "build commit revision");
  const reason =
    commit.reason === undefined ? undefined : nonEmptyText(commit.reason, "build commit reason");
  if (committed && revision === undefined) {
    throw new Error("build commit committed requires a revision");
  }
  if (!committed && reason === undefined) {
    throw new Error("build commit not committed requires a reason");
  }
  return {
    committed,
    adopted,
    ...(revision === undefined ? {} : { revision }),
    ...(reason === undefined ? {} : { reason }),
  };
}

export function parseBuildDecision(value: unknown, label = "build decision"): BuildDecision {
  const decision = record(value, label);
  exactKeys(decision, ["choice", "provenance", "input"], label);
  const provenance = decision.provenance;
  if (provenance !== undefined && provenance !== "human" && provenance !== "timeout") {
    throw new Error(`${label} provenance must be human or timeout`);
  }
  let input: Record<string, string> | undefined;
  if (decision.input !== undefined) {
    const rawInput = record(decision.input, `${label} input`);
    input = Object.fromEntries(
      Object.entries(rawInput).map(([key, item]) => [
        key,
        nonEmptyText(item, `${label} input ${key}`),
      ]),
    );
  }
  return {
    choice: nonEmptyText(decision.choice, `${label} choice`),
    ...(provenance === undefined ? {} : { provenance }),
    ...(input === undefined ? {} : { input }),
  };
}

export function parseBuildRounds(value: unknown): BuildRounds {
  const rounds = record(value, "build rounds");
  exactKeys(rounds, ["plan", "implement", "verify", "review"], "build rounds");
  return {
    plan: integerInRange(rounds.plan, "build rounds plan", 0, 1_000_000),
    implement: integerInRange(rounds.implement, "build rounds implement", 0, 1_000_000),
    verify: integerInRange(rounds.verify, "build rounds verify", 0, 1_000_000),
    review: integerInRange(rounds.review, "build rounds review", 0, 1_000_000),
  };
}

function parseReportBase(value: Record<string, unknown>): {
  task: string;
  projectCwd: string;
  baseBranch: string;
  scope: string;
  authority: BuildAuthority;
  approvalMode: BuildApprovalMode;
  workerModel: BuildWorkerModel;
  workerExtensions: BuildWorkerExtensions;
  rounds: BuildRounds;
} {
  if (value.approvalMode === undefined) {
    throw new Error("build report approvalMode is required");
  }
  return {
    task: nonEmptyText(value.task, "build report task"),
    projectCwd: nonEmptyText(value.projectCwd, "build report projectCwd"),
    baseBranch: nonEmptyText(value.baseBranch, "build report baseBranch"),
    scope: nonEmptyText(value.scope, "build report scope"),
    authority: parseBuildAuthority(value.authority),
    approvalMode: parseBuildApprovalMode(value.approvalMode),
    workerModel: parseReportWorkerModel(value.workerModel, "build report"),
    workerExtensions: parseReportWorkerExtensions(value.workerExtensions, "build report"),
    rounds: parseBuildRounds(value.rounds),
  };
}

/** Whatever evidence an unfinished run left behind, parsed when present. */
function parseReportEvidence(value: Record<string, unknown>): BuildEvidence {
  return {
    ...(value.plan === undefined ? {} : { plan: parseBuildPlan(value.plan) }),
    ...(value.implementation === undefined
      ? {}
      : { implementation: parseBuildImplementation(value.implementation) }),
    ...(value.verification === undefined
      ? {}
      : { verification: parseBuildVerification(value.verification) }),
    ...(value.review === undefined ? {} : { review: parseBuildReview(value.review) }),
  };
}

/** Shared report fields of the two unfinished statuses. */
const UNFINISHED_REPORT_KEYS = [
  "schema",
  "status",
  "approvalMode",
  "reason",
  "task",
  "projectCwd",
  "baseBranch",
  "scope",
  "authority",
  "workerModel",
  "workerExtensions",
  "plan",
  "implementation",
  "verification",
  "review",
  "rounds",
] as const;

export function parseBuildAccepted(value: unknown): BuildAccepted {
  const report = record(value, "build accepted result");
  exactKeys(
    report,
    [
      "schema",
      "status",
      "approvalMode",
      "accepted",
      "acceptedBy",
      "workerModel",
      "workerExtensions",
      "task",
      "projectCwd",
      "baseBranch",
      "scope",
      "authority",
      "plan",
      "implementation",
      "verification",
      "review",
      "planDecision",
      "decision",
      "commit",
      "rounds",
    ],
    "build accepted result",
  );
  if (report.schema !== BUILD_REPORT_SCHEMA) {
    throw new Error(`build accepted result schema must be ${BUILD_REPORT_SCHEMA}`);
  }
  if (report.status !== "accepted") {
    throw new Error("build accepted result status must be accepted");
  }
  const base = parseReportBase(report);
  if (base.approvalMode !== "human") {
    throw new Error("build accepted result requires approvalMode human; use the unaccepted result");
  }
  if (report.accepted !== true) {
    throw new Error("build accepted result requires accepted true");
  }
  if (report.acceptedBy !== "human") {
    throw new Error("build accepted result requires acceptedBy human");
  }
  return {
    schema: BUILD_REPORT_SCHEMA,
    status: "accepted",
    ...base,
    approvalMode: "human",
    accepted: true,
    acceptedBy: "human",
    plan: parseBuildPlan(report.plan),
    implementation: parseBuildImplementation(report.implementation),
    verification: parseBuildVerification(report.verification),
    review: parseBuildReview(report.review),
    ...(report.planDecision === undefined
      ? {}
      : { planDecision: parseBuildDecision(report.planDecision, "build plan decision") }),
    decision: parseBuildDecision(report.decision),
    commit: parseBuildCommit(report.commit),
  };
}

/**
 * The `approvalMode: "none"` terminal result. It carries the reviewing worker's
 * report as evidence and never claims that a person accepted anything.
 */
export function parseBuildUnaccepted(value: unknown): BuildUnaccepted {
  const report = record(value, "build unaccepted result");
  exactKeys(
    report,
    [
      "schema",
      "status",
      "approvalMode",
      "accepted",
      "acceptedBy",
      "note",
      "workerModel",
      "workerExtensions",
      "task",
      "projectCwd",
      "baseBranch",
      "scope",
      "authority",
      "plan",
      "implementation",
      "verification",
      "review",
      "commit",
      "rounds",
    ],
    "build unaccepted result",
  );
  if (report.schema !== BUILD_REPORT_SCHEMA) {
    throw new Error(`build unaccepted result schema must be ${BUILD_REPORT_SCHEMA}`);
  }
  if (report.status !== "unaccepted") {
    throw new Error("build unaccepted result status must be unaccepted");
  }
  const note = nonEmptyText(report.note, "build unaccepted result note");
  if (!note.includes("independent")) {
    throw new Error(
      "build unaccepted result note must state that an independent reviewing agent approved the change and no person accepted it",
    );
  }
  const base = parseReportBase(report);
  if (base.approvalMode !== "none") {
    throw new Error("build unaccepted result requires approvalMode none");
  }
  if (report.accepted !== false) {
    throw new Error("build unaccepted result requires accepted false: no person accepted it");
  }
  if (report.acceptedBy !== null) {
    throw new Error("build unaccepted result requires acceptedBy null: no person accepted it");
  }
  const review = parseBuildReview(report.review);
  if (review.verdict !== "approve") {
    throw new Error("build unaccepted result requires an approving review");
  }
  const commit = parseBuildCommit(report.commit);
  if (commit.committed) {
    throw new Error("build unaccepted result cannot claim a commit");
  }
  return {
    schema: BUILD_REPORT_SCHEMA,
    status: "unaccepted",
    ...base,
    approvalMode: "none",
    accepted: false,
    acceptedBy: null,
    note,
    plan: parseBuildPlan(report.plan),
    implementation: parseBuildImplementation(report.implementation),
    verification: parseBuildVerification(report.verification),
    review,
    commit,
  };
}

export function parseBuildRepairs(value: unknown): BuildRepairs {
  const repairs = record(value, "build repairs");
  exactKeys(
    repairs,
    ["limit", "planReplans", "verificationFailures", "reviewFailures", "humanChangeRounds"],
    "build repairs",
  );
  return {
    limit: integerInRange(repairs.limit, "build repairs limit", 0, MAX_MAX_REPAIR_ROUNDS),
    planReplans: integerInRange(repairs.planReplans, "build repairs planReplans", 0, 1_000_000),
    verificationFailures: integerInRange(
      repairs.verificationFailures,
      "build repairs verificationFailures",
      0,
      1_000_000,
    ),
    reviewFailures: integerInRange(
      repairs.reviewFailures,
      "build repairs reviewFailures",
      0,
      1_000_000,
    ),
    humanChangeRounds: integerInRange(
      repairs.humanChangeRounds,
      "build repairs humanChangeRounds",
      0,
      1_000_000,
    ),
  };
}

export function parseBuildStopped(value: unknown): BuildStopped {
  const report = record(value, "build stopped result");
  exactKeys(report, [...UNFINISHED_REPORT_KEYS, "decision"], "build stopped result");
  if (report.schema !== BUILD_REPORT_SCHEMA) {
    throw new Error(`build stopped result schema must be ${BUILD_REPORT_SCHEMA}`);
  }
  if (report.status !== "stopped") {
    throw new Error("build stopped result status must be stopped");
  }
  if (report.reason !== "plan-stopped" && report.reason !== "review-stopped") {
    throw new Error("build stopped result reason must be plan-stopped or review-stopped");
  }
  return {
    schema: BUILD_REPORT_SCHEMA,
    status: "stopped",
    reason: report.reason,
    ...parseReportBase(report),
    decision: parseBuildDecision(report.decision),
    ...parseReportEvidence(report),
  };
}

export function parseBuildBlocked(value: unknown): BuildBlocked {
  const report = record(value, "build blocked result");
  exactKeys(report, [...UNFINISHED_REPORT_KEYS, "repairs", "blocker"], "build blocked result");
  if (report.schema !== BUILD_REPORT_SCHEMA) {
    throw new Error(`build blocked result schema must be ${BUILD_REPORT_SCHEMA}`);
  }
  if (report.status !== "blocked") {
    throw new Error("build blocked result status must be blocked");
  }
  if (!isBuildBlockedReason(report.reason)) {
    throw new Error(
      `build blocked result reason must be one of ${BUILD_BLOCKED_REASONS.join(", ")}`,
    );
  }
  return {
    schema: BUILD_REPORT_SCHEMA,
    status: "blocked",
    reason: report.reason,
    ...parseReportBase(report),
    repairs: parseBuildRepairs(report.repairs),
    blocker: nonEmptyText(report.blocker, "build blocked result blocker"),
    ...parseReportEvidence(report),
  };
}
