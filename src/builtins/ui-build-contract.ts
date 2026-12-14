/**
 * Input and report contracts for the built-in `ui-build` workflow.
 *
 * The shared eleven scoped-change fields keep the build workflow's semantics;
 * `ui-build` adds an optional `designLanguage` and an artifact root that must
 * stay outside the repository. The run report carries the design artifact
 * manifest and both review results, never the HTML itself.
 */

import path from "node:path";
import { hasParentSegment } from "../workflows/path-rules.js";
import {
  SCOPED_APPROVAL_MODES,
  SCOPED_AUTHORITY_FIELDS,
  nonEmptyText,
  parseApprovalModeFor,
  parseAuthorityFor,
  parseExtensionsFor,
  parseProjectCwdFor,
  parseReportWorkerExtensionsFor,
  parseReportWorkerModelFor,
  parseScopedInputCore,
  parseWorkerModelFor,
  record,
  type AuthorityMessageOptions,
  type ScopedApprovalMode,
  type ScopedAuthority,
  type ScopedAuthorityField,
  type ScopedCoreInput,
} from "./scoped-change/contract.js";
import {
  parseCommitFor,
  parseDecisionFor,
  parseImplementationFor,
  parsePlanFor,
  parseRepairsFor,
  parseReportBaseFor,
  parseReviewFor,
  parseRoundsFor,
  parseVerificationFor,
  type ScopedCommit,
  type ScopedDecision,
  type ScopedImplementation,
  type ScopedPlan,
  type ScopedReview,
  type ScopedVerification,
  type ScopedWorkerExtensions,
  type ScopedWorkerModel,
} from "./scoped-change/reports.js";
import {
  assertArtifactDirOutsideProject,
  defaultUiBuildArtifactRoot,
  parseDesignArtifactManifest,
  parseDesignerReport,
  parseUxReview,
  type DesignArtifactManifest,
  type DesignerReport,
  type UxReview,
} from "./ui-build-artifact.js";

export const UI_BUILD_REPORT_SCHEMA = "pi-workflows.ui-build-report.v1";

export const UI_BUILD_AUTHORITY_FIELDS = SCOPED_AUTHORITY_FIELDS;
export type UiBuildAuthorityField = ScopedAuthorityField;
export type UiBuildAuthority = ScopedAuthority;
export const UI_BUILD_APPROVAL_MODES = SCOPED_APPROVAL_MODES;
export type UiBuildApprovalMode = ScopedApprovalMode;

export const UI_BUILD_INPUT_FIELDS = [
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
  "designLanguage",
  "artifactDir",
] as const;

const uiBuildAuthorityOptions: AuthorityMessageOptions = {
  label: "ui-build",
  unsupportedMessage: (field, description) =>
    `ui-build authority.${field} is not available in this version: it does not ${description}. Set authority.${field} to false. Start a separate authorized step for that action.`,
};

export function parseUiBuildWorkerModel(value: unknown, label = "ui-build model"): string {
  return parseWorkerModelFor(value, label);
}

export function parseUiBuildExtensions(value: unknown): string[] {
  return parseExtensionsFor(value, "ui-build");
}

export type UiBuildInput = ScopedCoreInput & {
  designLanguage?: string;
  artifactDir: string;
};

function parseUiBuildArtifactDir(value: unknown, projectCwd: string): string {
  if (value === undefined) {
    const defaultRoot = defaultUiBuildArtifactRoot();
    try {
      return assertArtifactDirOutsideProject(defaultRoot, projectCwd);
    } catch (error) {
      throw new Error(`ui-build ${errorMessage(error)}`);
    }
  }
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error("ui-build artifactDir must be an absolute path");
  }
  const text = value.trim();
  if (!path.isAbsolute(text)) {
    throw new Error("ui-build artifactDir must be an absolute path");
  }
  if (hasParentSegment(text)) {
    throw new Error("ui-build artifactDir must not contain a '..' segment");
  }
  try {
    return assertArtifactDirOutsideProject(text, projectCwd);
  } catch (error) {
    throw new Error(`ui-build ${errorMessage(error)}`);
  }
}

export function parseUiBuildInput(value: unknown): UiBuildInput {
  const core = parseScopedInputCore(value, {
    label: "ui-build",
    allowedKeys: UI_BUILD_INPUT_FIELDS,
    authority: uiBuildAuthorityOptions,
  });
  const input = record(value, "ui-build input");
  const designLanguage =
    input.designLanguage === undefined
      ? undefined
      : nonEmptyText(input.designLanguage, "ui-build designLanguage");
  const artifactDir = parseUiBuildArtifactDir(input.artifactDir, core.projectCwd);
  return {
    ...core,
    ...(designLanguage === undefined ? {} : { designLanguage }),
    artifactDir,
  };
}

export function parseUiBuildProjectCwd(value: unknown): string {
  return parseProjectCwdFor(value, "ui-build");
}

export function parseUiBuildAuthority(value: unknown): UiBuildAuthority {
  return parseAuthorityFor(value, uiBuildAuthorityOptions);
}

export function parseUiBuildApprovalMode(value: unknown): UiBuildApprovalMode {
  return parseApprovalModeFor(value, "ui-build");
}

export function parseReportWorkerModel(value: unknown, label: string): string | null {
  return parseReportWorkerModelFor(value, label, parseWorkerModelFor);
}

export function parseReportWorkerExtensions(value: unknown, label: string): string[] {
  return parseReportWorkerExtensionsFor(value, label);
}

export type UiBuildRounds = {
  plan: number;
  designer: number;
  implement: number;
  verify: number;
  review: number;
  uxReview: number;
};

export type UiBuildRepairs = {
  limit: number;
  planReplans: number;
  designRounds: number;
  verificationFailures: number;
  reviewFailures: number;
  uxReviewFailures: number;
  humanChangeRounds: number;
};

export const UI_BUILD_BLOCKED_REASONS = [
  "plan-blocked",
  "design-blocked",
  "verification-blocked",
  "review-blocked",
  "ux-review-blocked",
] as const;
export type UiBuildBlockedReason = (typeof UI_BUILD_BLOCKED_REASONS)[number];

export const UI_BUILD_STOPPED_REASONS = [
  "plan-stopped",
  "design-stopped",
  "review-stopped",
] as const;
export type UiBuildStoppedReason = (typeof UI_BUILD_STOPPED_REASONS)[number];

export function isUiBuildBlockedReason(value: unknown): value is UiBuildBlockedReason {
  return (
    typeof value === "string" && (UI_BUILD_BLOCKED_REASONS as readonly string[]).includes(value)
  );
}

export function isUiBuildStoppedReason(value: unknown): value is UiBuildStoppedReason {
  return (
    typeof value === "string" && (UI_BUILD_STOPPED_REASONS as readonly string[]).includes(value)
  );
}

export type UiBuildPlan = ScopedPlan;
export type UiBuildImplementation = ScopedImplementation;
export type UiBuildVerification = ScopedVerification;
export type UiBuildReview = ScopedReview;
export type UiBuildCommit = ScopedCommit;
export type UiBuildDecision = ScopedDecision;
export type UiBuildWorkerModel = ScopedWorkerModel;
export type UiBuildWorkerExtensions = ScopedWorkerExtensions;

export type UiBuildEvidence = {
  plan?: UiBuildPlan;
  designArtifact?: DesignArtifactManifest;
  implementation?: UiBuildImplementation;
  verification?: UiBuildVerification;
  review?: UiBuildReview;
  uxReview?: UxReview;
};

export type UiBuildAccepted = {
  schema: typeof UI_BUILD_REPORT_SCHEMA;
  status: "accepted";
  approvalMode: "human";
  accepted: true;
  acceptedBy: "human";
  workerModel: UiBuildWorkerModel;
  workerExtensions: UiBuildWorkerExtensions;
  task: string;
  projectCwd: string;
  baseBranch: string;
  scope: string;
  authority: UiBuildAuthority;
  plan: UiBuildPlan;
  designArtifact: DesignArtifactManifest;
  implementation: UiBuildImplementation;
  verification: UiBuildVerification;
  review: UiBuildReview;
  uxReview: UxReview;
  planDecision?: UiBuildDecision;
  designDecision: UiBuildDecision;
  decision: UiBuildDecision;
  commit: UiBuildCommit;
  rounds: UiBuildRounds;
};

export type UiBuildUnaccepted = {
  schema: typeof UI_BUILD_REPORT_SCHEMA;
  status: "unaccepted";
  approvalMode: "none";
  accepted: false;
  acceptedBy: null;
  note: string;
  workerModel: UiBuildWorkerModel;
  workerExtensions: UiBuildWorkerExtensions;
  task: string;
  projectCwd: string;
  baseBranch: string;
  scope: string;
  authority: UiBuildAuthority;
  plan: UiBuildPlan;
  designArtifact: DesignArtifactManifest;
  implementation: UiBuildImplementation;
  verification: UiBuildVerification;
  review: UiBuildReview;
  uxReview: UxReview;
  commit: UiBuildCommit;
  rounds: UiBuildRounds;
};

export type UiBuildStopped = {
  schema: typeof UI_BUILD_REPORT_SCHEMA;
  status: "stopped";
  approvalMode: UiBuildApprovalMode;
  reason: UiBuildStoppedReason;
  workerModel: UiBuildWorkerModel;
  workerExtensions: UiBuildWorkerExtensions;
  task: string;
  projectCwd: string;
  baseBranch: string;
  scope: string;
  authority: UiBuildAuthority;
  decision: UiBuildDecision;
  rounds: UiBuildRounds;
} & UiBuildEvidence;

export type UiBuildBlocked = {
  schema: typeof UI_BUILD_REPORT_SCHEMA;
  status: "blocked";
  approvalMode: UiBuildApprovalMode;
  reason: UiBuildBlockedReason;
  workerModel: UiBuildWorkerModel;
  workerExtensions: UiBuildWorkerExtensions;
  task: string;
  projectCwd: string;
  baseBranch: string;
  scope: string;
  authority: UiBuildAuthority;
  repairs: UiBuildRepairs;
  blocker: string;
  rounds: UiBuildRounds;
} & UiBuildEvidence;

export function parseUiBuildPlan(value: unknown): UiBuildPlan {
  return parsePlanFor(value, "ui-build");
}

export function parseUiBuildImplementation(value: unknown): UiBuildImplementation {
  return parseImplementationFor(value, "ui-build");
}

export function parseUiBuildVerification(value: unknown): UiBuildVerification {
  return parseVerificationFor(value, "ui-build");
}

export function parseUiBuildReview(value: unknown): UiBuildReview {
  return parseReviewFor(value, "ui-build");
}

export function parseUiBuildUxReview(value: unknown): UxReview {
  return parseUxReview(value);
}

export const parseUiBuildUXReview = parseUiBuildUxReview;

export function parseUiBuildCommit(value: unknown): UiBuildCommit {
  return parseCommitFor(value, "ui-build");
}

export function parseUiBuildDecision(value: unknown, label = "ui-build decision"): UiBuildDecision {
  return parseDecisionFor(value, label);
}

export function parseUiBuildRounds(value: unknown): UiBuildRounds {
  return parseRoundsFor(value, "ui-build", [
    "plan",
    "designer",
    "implement",
    "verify",
    "review",
    "uxReview",
  ]);
}

export function parseUiBuildRepairs(value: unknown): UiBuildRepairs {
  return parseRepairsFor(value, "ui-build", [
    "planReplans",
    "designRounds",
    "verificationFailures",
    "reviewFailures",
    "uxReviewFailures",
    "humanChangeRounds",
  ]);
}

function parseUiBuildReportBase(value: Record<string, unknown>) {
  return parseReportBaseFor<UiBuildRounds>(value, "ui-build", {
    parseRounds: parseUiBuildRounds,
    parseModel: parseWorkerModelFor,
    authorityOptions: uiBuildAuthorityOptions,
  });
}

function parseUiBuildEvidence(value: Record<string, unknown>): UiBuildEvidence {
  return {
    ...(value.plan === undefined ? {} : { plan: parseUiBuildPlan(value.plan) }),
    ...(value.designArtifact === undefined
      ? {}
      : { designArtifact: parseDesignArtifactManifest(value.designArtifact) }),
    ...(value.implementation === undefined
      ? {}
      : { implementation: parseUiBuildImplementation(value.implementation) }),
    ...(value.verification === undefined
      ? {}
      : { verification: parseUiBuildVerification(value.verification) }),
    ...(value.review === undefined ? {} : { review: parseUiBuildReview(value.review) }),
    ...(value.uxReview === undefined ? {} : { uxReview: parseUiBuildUxReview(value.uxReview) }),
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
  "designArtifact",
  "implementation",
  "verification",
  "review",
  "uxReview",
  "rounds",
] as const;

function exactKeysOrThrow(
  report: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const unknown = Object.keys(report).find((key) => !allowed.includes(key));
  if (unknown !== undefined) throw new Error(`${label} does not accept ${unknown}`);
}

export function parseUiBuildAccepted(value: unknown): UiBuildAccepted {
  const label = "ui-build accepted result";
  const report = record(value, label);
  exactKeysOrThrow(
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
      "designArtifact",
      "implementation",
      "verification",
      "review",
      "uxReview",
      "planDecision",
      "designDecision",
      "decision",
      "commit",
      "rounds",
    ],
    label,
  );
  if (report.schema !== UI_BUILD_REPORT_SCHEMA) {
    throw new Error(`${label} schema must be ${UI_BUILD_REPORT_SCHEMA}`);
  }
  if (report.status !== "accepted") throw new Error(`${label} status must be accepted`);
  const base = parseUiBuildReportBase(report);
  if (base.approvalMode !== "human") {
    throw new Error(`${label} requires approvalMode human; use the unaccepted result`);
  }
  if (report.accepted !== true) throw new Error(`${label} requires accepted true`);
  if (report.acceptedBy !== "human") throw new Error(`${label} requires acceptedBy human`);
  const review = parseUiBuildReview(report.review);
  if (review.verdict !== "approve") {
    throw new Error(`${label} requires an approving review`);
  }
  const uxReview = parseUiBuildUxReview(report.uxReview);
  if (uxReview.verdict !== "approve") {
    throw new Error(`${label} requires an approving uxReview`);
  }
  const designDecision = parseUiBuildDecision(report.designDecision, "ui-build design decision");
  if (designDecision.choice !== "approve") {
    throw new Error(`${label} designDecision must be approve`);
  }
  const decision = parseUiBuildDecision(report.decision);
  if (decision.choice !== "accept") {
    throw new Error(`${label} decision must be accept`);
  }
  return {
    schema: UI_BUILD_REPORT_SCHEMA,
    status: "accepted",
    ...base,
    approvalMode: "human",
    accepted: true,
    acceptedBy: "human",
    plan: parseUiBuildPlan(report.plan),
    designArtifact: parseDesignArtifactManifest(report.designArtifact),
    implementation: parseUiBuildImplementation(report.implementation),
    verification: parseUiBuildVerification(report.verification),
    review,
    uxReview,
    ...(report.planDecision === undefined
      ? {}
      : { planDecision: parseUiBuildDecision(report.planDecision, "ui-build plan decision") }),
    designDecision,
    decision,
    commit: parseUiBuildCommit(report.commit),
  };
}

export function parseUiBuildUnaccepted(value: unknown): UiBuildUnaccepted {
  const label = "ui-build unaccepted result";
  const report = record(value, label);
  exactKeysOrThrow(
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
      "designArtifact",
      "implementation",
      "verification",
      "review",
      "uxReview",
      "commit",
      "rounds",
    ],
    label,
  );
  if (report.schema !== UI_BUILD_REPORT_SCHEMA) {
    throw new Error(`${label} schema must be ${UI_BUILD_REPORT_SCHEMA}`);
  }
  if (report.status !== "unaccepted") throw new Error(`${label} status must be unaccepted`);
  const note = nonEmptyText(report.note, `${label} note`);
  if (!note.includes("independent")) {
    throw new Error(
      `${label} note must state that an independent reviewing agent approved the change and no person accepted it`,
    );
  }
  const base = parseUiBuildReportBase(report);
  if (base.approvalMode !== "none") throw new Error(`${label} requires approvalMode none`);
  if (report.accepted !== false) {
    throw new Error(`${label} requires accepted false: no person accepted it`);
  }
  if (report.acceptedBy !== null) {
    throw new Error(`${label} requires acceptedBy null: no person accepted it`);
  }
  const review = parseUiBuildReview(report.review);
  if (review.verdict !== "approve") throw new Error(`${label} requires an approving review`);
  const uxReview = parseUiBuildUxReview(report.uxReview);
  if (uxReview.verdict !== "approve") {
    throw new Error(`${label} requires an approving uxReview`);
  }
  const designArtifact = parseDesignArtifactManifest(report.designArtifact);
  if (
    designArtifact.designLanguage.mode !== "assumed" &&
    designArtifact.designLanguage.mode !== "selected"
  ) {
    throw new Error(
      `${label} requires designLanguage mode assumed or selected when no person chose a language`,
    );
  }
  const commit = parseUiBuildCommit(report.commit);
  if (commit.committed) throw new Error(`${label} cannot claim a commit`);
  return {
    schema: UI_BUILD_REPORT_SCHEMA,
    status: "unaccepted",
    ...base,
    approvalMode: "none",
    accepted: false,
    acceptedBy: null,
    note,
    plan: parseUiBuildPlan(report.plan),
    designArtifact,
    implementation: parseUiBuildImplementation(report.implementation),
    verification: parseUiBuildVerification(report.verification),
    review,
    uxReview,
    commit,
  };
}

export function parseUiBuildStopped(value: unknown): UiBuildStopped {
  const label = "ui-build stopped result";
  const report = record(value, label);
  exactKeysOrThrow(report, [...UNFINISHED_REPORT_KEYS, "decision"], label);
  if (report.schema !== UI_BUILD_REPORT_SCHEMA) {
    throw new Error(`${label} schema must be ${UI_BUILD_REPORT_SCHEMA}`);
  }
  if (report.status !== "stopped") throw new Error(`${label} status must be stopped`);
  if (!isUiBuildStoppedReason(report.reason)) {
    throw new Error(`${label} reason must be one of ${UI_BUILD_STOPPED_REASONS.join(", ")}`);
  }
  return {
    schema: UI_BUILD_REPORT_SCHEMA,
    status: "stopped",
    reason: report.reason,
    ...parseUiBuildReportBase(report),
    decision: parseUiBuildDecision(report.decision),
    ...parseUiBuildEvidence(report),
  };
}

export function parseUiBuildBlocked(value: unknown): UiBuildBlocked {
  const label = "ui-build blocked result";
  const report = record(value, label);
  exactKeysOrThrow(report, [...UNFINISHED_REPORT_KEYS, "repairs", "blocker"], label);
  if (report.schema !== UI_BUILD_REPORT_SCHEMA) {
    throw new Error(`${label} schema must be ${UI_BUILD_REPORT_SCHEMA}`);
  }
  if (report.status !== "blocked") throw new Error(`${label} status must be blocked`);
  if (!isUiBuildBlockedReason(report.reason)) {
    throw new Error(`${label} reason must be one of ${UI_BUILD_BLOCKED_REASONS.join(", ")}`);
  }
  return {
    schema: UI_BUILD_REPORT_SCHEMA,
    status: "blocked",
    reason: report.reason,
    ...parseUiBuildReportBase(report),
    repairs: parseUiBuildRepairs(report.repairs),
    blocker: nonEmptyText(report.blocker, `${label} blocker`),
    ...parseUiBuildEvidence(report),
  };
}

export type LatestDesignGateResponse = {
  choice?: unknown;
  input?: Record<string, unknown>;
};

export type ValidateDesignerReportOptions = {
  input: Pick<UiBuildInput, "approvalMode" | "designLanguage">;
  latestDesignGate?: LatestDesignGateResponse | string | undefined;
};

/**
 * Enforce the cross-field design-language rules a JSON schema cannot see:
 * a run input or human `choose` answer selects the language; unattended runs
 * without one record an assumed option; human runs without a detected language
 * offer at least two options, and never an assumed one.
 */
export function validateDesignerReportForInput(
  value: unknown,
  options: ValidateDesignerReportOptions,
): DesignerReport {
  const report = parseDesignerReport(value);
  const label = "ui-build designer report";
  let selected: string | undefined;
  if (typeof options.latestDesignGate === "string") {
    selected = nonEmptyText(options.latestDesignGate, `${label} selected design language`);
  } else if (
    options.latestDesignGate !== undefined &&
    options.latestDesignGate.choice === "choose" &&
    typeof options.latestDesignGate.input?.designLanguage === "string"
  ) {
    selected = nonEmptyText(
      options.latestDesignGate.input.designLanguage,
      `${label} selected design language`,
    );
  }
  selected ??= options.input.designLanguage;
  if (selected !== undefined) {
    if (report.designLanguage.mode !== "selected") {
      throw new Error(
        `${label} mode must be selected when a designLanguage is supplied or chosen, received ${report.designLanguage.mode}`,
      );
    }
    if (report.designLanguage.name !== selected) {
      throw new Error(
        `${label} name must equal the selected design language ${JSON.stringify(selected)}, received ${JSON.stringify(report.designLanguage.name)}`,
      );
    }
    if (report.options.length !== 0) {
      throw new Error(`${label} options must be empty when a designLanguage is selected`);
    }
    return report;
  }
  if (report.designLanguage.mode === "selected") {
    throw new Error(
      `${label} mode selected requires a supplied designLanguage or a design gate choose answer`,
    );
  }
  if (options.input.approvalMode === "none") {
    if (report.designLanguage.mode !== "assumed") {
      throw new Error(
        `${label} mode must be assumed in approvalMode none when no language is selected, received ${report.designLanguage.mode}`,
      );
    }
    const offered = report.options.some(
      (option) =>
        option.id === report.designLanguage.name || option.name === report.designLanguage.name,
    );
    if (!offered) {
      throw new Error(
        `${label} assumed designLanguage name must match one offered option id or name`,
      );
    }
    return report;
  }
  if (report.designLanguage.mode === "assumed") {
    throw new Error(`${label} mode assumed is only allowed in approvalMode none`);
  }
  return report;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
