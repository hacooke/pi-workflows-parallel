/**
 * Input and report contracts for the built-in `build` workflow.
 *
 * The rules live in the shared scoped-change modules; this file keeps the
 * public build names, labels, and error wording stable.
 */

import {
  DEFAULT_MAX_REPAIR_ROUNDS,
  DEFAULT_NODE_TIMEOUT_MINUTES,
  MAX_MAX_REPAIR_ROUNDS,
  MAX_NODE_TIMEOUT_MINUTES,
  SCOPED_APPROVAL_MODES,
  SCOPED_AUTHORITY_FIELDS,
  SCOPED_NON_BLANK_TEXT_PATTERN,
  SCOPED_RELATIVE_PATH_PATTERN,
  firstLine,
  nonEmptyText,
  parseApprovalModeFor,
  parseAuthorityFor,
  parseChangedPath,
  parseExtensionsFor,
  parseProjectCwdFor,
  parseReportWorkerExtensionsFor,
  parseReportWorkerModelFor,
  parseScopedInputCore,
  parseWorkerModelFor,
  record,
  type ScopedApprovalMode,
  type ScopedAuthority,
  type ScopedAuthorityField,
  type ScopedCoreInput,
} from "./scoped-change/contract.js";
import {
  SCOPED_FINDING_SEVERITIES,
  SCOPED_REVIEW_VERDICTS,
  parseCheckFor,
  parseCommitFor,
  parseDecisionFor,
  parseFindingFor,
  parseImplementationFor,
  parsePlanFor,
  parseRepairsFor,
  parseReportBaseFor,
  parseReviewFor,
  parseRoundsFor,
  parseVerificationFor,
  type ScopedCheck,
  type ScopedCommit,
  type ScopedDecision,
  type ScopedFinding,
  type ScopedFindingSeverity,
  type ScopedImplementation,
  type ScopedPlan,
  type ScopedReview,
  type ScopedReviewVerdict,
  type ScopedVerification,
  type ScopedWorkerExtensions,
  type ScopedWorkerModel,
} from "./scoped-change/reports.js";

export {
  DEFAULT_MAX_REPAIR_ROUNDS,
  DEFAULT_NODE_TIMEOUT_MINUTES,
  MAX_MAX_REPAIR_ROUNDS,
  MAX_NODE_TIMEOUT_MINUTES,
  firstLine,
  nonEmptyText,
  parseChangedPath,
  record,
};

export const BUILD_REPORT_SCHEMA = "pi-workflows.build-report.v1";

export const BUILD_AUTHORITY_FIELDS = SCOPED_AUTHORITY_FIELDS;
export type BuildAuthorityField = ScopedAuthorityField;
export type BuildAuthority = ScopedAuthority;

export const BUILD_RELATIVE_PATH_PATTERN = SCOPED_RELATIVE_PATH_PATTERN;
export const BUILD_NON_BLANK_TEXT_PATTERN = SCOPED_NON_BLANK_TEXT_PATTERN;

export const BUILD_APPROVAL_MODES = SCOPED_APPROVAL_MODES;
export type BuildApprovalMode = ScopedApprovalMode;

export function parseBuildWorkerModel(value: unknown, label = "build model"): string {
  return parseWorkerModelFor(value, label);
}

export function parseBuildExtensions(value: unknown): string[] {
  return parseExtensionsFor(value, "build");
}

export function parseReportWorkerModel(value: unknown, label: string): string | null {
  return parseReportWorkerModelFor(value, label, parseWorkerModelFor);
}

export function parseReportWorkerExtensions(value: unknown, label: string): string[] {
  return parseReportWorkerExtensionsFor(value, label);
}

export type BuildInput = ScopedCoreInput;

export type BuildPlan = ScopedPlan;
export type BuildImplementation = ScopedImplementation;
export type BuildCheck = ScopedCheck;
export type BuildVerification = ScopedVerification;

export const BUILD_FINDING_SEVERITIES = SCOPED_FINDING_SEVERITIES;
export type BuildFindingSeverity = ScopedFindingSeverity;
export type BuildFinding = ScopedFinding;

export const BUILD_REVIEW_VERDICTS = SCOPED_REVIEW_VERDICTS;
export type BuildReviewVerdict = ScopedReviewVerdict;
export type BuildReview = ScopedReview;

export type BuildCommit = ScopedCommit;
export type BuildDecision = ScopedDecision;

export type BuildRounds = {
  plan: number;
  implement: number;
  verify: number;
  review: number;
};

export type BuildWorkerModel = ScopedWorkerModel;
export type BuildWorkerExtensions = ScopedWorkerExtensions;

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

export const BUILD_BLOCKED_REASONS = [
  "plan-blocked",
  "verification-blocked",
  "review-blocked",
] as const;

export type BuildBlockedReason = (typeof BUILD_BLOCKED_REASONS)[number];

export function isBuildBlockedReason(value: unknown): value is BuildBlockedReason {
  return typeof value === "string" && (BUILD_BLOCKED_REASONS as readonly string[]).includes(value);
}

export type BuildRepairs = {
  limit: number;
  planReplans: number;
  verificationFailures: number;
  reviewFailures: number;
  humanChangeRounds: number;
};

export type BuildEvidence = {
  plan?: BuildPlan;
  implementation?: BuildImplementation;
  verification?: BuildVerification;
  review?: BuildReview;
};

export type BuildUnaccepted = {
  schema: typeof BUILD_REPORT_SCHEMA;
  status: "unaccepted";
  approvalMode: "none";
  accepted: false;
  acceptedBy: null;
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
  blocker: string;
  rounds: BuildRounds;
} & BuildEvidence;

export function parseBuildProjectCwd(value: unknown): string {
  return parseProjectCwdFor(value, "build");
}

export function parseBuildAuthority(value: unknown): BuildAuthority {
  return parseAuthorityFor(value, { label: "build" });
}

export function parseBuildApprovalMode(value: unknown): BuildApprovalMode {
  return parseApprovalModeFor(value, "build");
}

export function parseBuildInput(value: unknown): BuildInput {
  return parseScopedInputCore(value, {
    label: "build",
    allowedKeys: [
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
  });
}

export function parseBuildPlan(value: unknown): BuildPlan {
  return parsePlanFor(value, "build");
}

export function parseBuildImplementation(value: unknown): BuildImplementation {
  return parseImplementationFor(value, "build");
}

export function parseBuildCheck(value: unknown, index: number): BuildCheck {
  return parseCheckFor(value, index, "build");
}

export function parseBuildVerification(value: unknown): BuildVerification {
  return parseVerificationFor(value, "build");
}

export function parseBuildFinding(value: unknown, index: number): BuildFinding {
  return parseFindingFor(value, index, "build");
}

export function parseBuildReview(value: unknown): BuildReview {
  return parseReviewFor(value, "build");
}

export function parseBuildCommit(value: unknown): BuildCommit {
  return parseCommitFor(value, "build");
}

export function parseBuildDecision(value: unknown, label = "build decision"): BuildDecision {
  return parseDecisionFor(value, label);
}

export function parseBuildRounds(value: unknown): BuildRounds {
  return parseRoundsFor(value, "build", ["plan", "implement", "verify", "review"]);
}

function parseReportBase(value: Record<string, unknown>) {
  return parseReportBaseFor<BuildRounds>(value, "build", {
    parseRounds: parseBuildRounds,
    parseModel: parseBuildWorkerModel,
  });
}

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
  const keys = [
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
  ];
  const unknown = Object.keys(report).find((key) => !keys.includes(key));
  if (unknown !== undefined) throw new Error(`build accepted result does not accept ${unknown}`);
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

export function parseBuildUnaccepted(value: unknown): BuildUnaccepted {
  const report = record(value, "build unaccepted result");
  const keys = [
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
  ];
  const unknown = Object.keys(report).find((key) => !keys.includes(key));
  if (unknown !== undefined) throw new Error(`build unaccepted result does not accept ${unknown}`);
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
  return parseRepairsFor(value, "build", [
    "planReplans",
    "verificationFailures",
    "reviewFailures",
    "humanChangeRounds",
  ]);
}

export function parseBuildStopped(value: unknown): BuildStopped {
  const report = record(value, "build stopped result");
  const keys = [...UNFINISHED_REPORT_KEYS, "decision"];
  const unknown = Object.keys(report).find((key) => !keys.includes(key));
  if (unknown !== undefined) throw new Error(`build stopped result does not accept ${unknown}`);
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
  const keys = [...UNFINISHED_REPORT_KEYS, "repairs", "blocker"];
  const unknown = Object.keys(report).find((key) => !keys.includes(key));
  if (unknown !== undefined) throw new Error(`build blocked result does not accept ${unknown}`);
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
