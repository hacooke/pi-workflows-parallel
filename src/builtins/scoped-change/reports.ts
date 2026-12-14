/**
 * Shared report schemas, types, and parsers for the scoped-change built-in
 * workflows. Each parser takes the workflow label so the build and ui-build
 * contracts keep their own named errors while sharing every rule.
 */

import {
  MAX_MAX_REPAIR_ROUNDS,
  SCOPED_NON_BLANK_TEXT_PATTERN,
  SCOPED_RELATIVE_PATH_PATTERN,
  booleanValue,
  exactKeys,
  integerInRange,
  nonEmptyText,
  parseApprovalModeFor,
  parseAuthorityFor,
  parseChangedPath,
  parseReportWorkerExtensionsFor,
  parseReportWorkerModelFor,
  record,
  type ScopedApprovalMode,
  type ScopedAuthority,
} from "./contract.js";

export const SCOPED_FINDING_SEVERITIES = ["error", "warning", "info"] as const;
export type ScopedFindingSeverity = (typeof SCOPED_FINDING_SEVERITIES)[number];

export const SCOPED_REVIEW_VERDICTS = ["approve", "changes_requested"] as const;
export type ScopedReviewVerdict = (typeof SCOPED_REVIEW_VERDICTS)[number];

export type ScopedPlan = {
  summary: string;
  steps: string[];
  files: string[];
  tests: string[];
  risks: string[];
};

export type ScopedImplementation = {
  summary: string;
  changedFiles: string[];
  notes: string[];
};

export type ScopedCheck = {
  command: string;
  exitCode: number;
  summary: string;
};

export type ScopedVerification = {
  passed: boolean;
  commands: ScopedCheck[];
  notes: string[];
};

export type ScopedFinding = {
  path: string;
  severity: ScopedFindingSeverity;
  summary: string;
};

export type ScopedReview = {
  verdict: ScopedReviewVerdict;
  summary: string;
  findings: ScopedFinding[];
};

export type ScopedCommit = {
  committed: boolean;
  adopted: boolean;
  revision?: string;
  reason?: string;
};

export type ScopedDecision = {
  choice: string;
  provenance?: "human" | "timeout";
  input?: Record<string, string>;
};

export type ScopedWorkerModel = string | null;
export type ScopedWorkerExtensions = string[];

/**
 * Report schemas are the contract the child `workflow_status` tool enforces, so
 * every rule the authored validator applies must be expressible here.
 */
export const TEXT_SCHEMA = {
  type: "string",
  minLength: 1,
  pattern: SCOPED_NON_BLANK_TEXT_PATTERN,
} as const;

export const PATH_SCHEMA = {
  type: "string",
  minLength: 1,
  pattern: SCOPED_RELATIVE_PATH_PATTERN,
} as const;

/** One `if`/`then` conditional schema node. */
export function conditional(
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

export const PLAN_SCHEMA = {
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

export const IMPLEMENTATION_SCHEMA = {
  type: "object",
  properties: {
    summary: TEXT_SCHEMA,
    changedFiles: { type: "array", items: PATH_SCHEMA },
    notes: { type: "array", items: TEXT_SCHEMA },
  },
  required: ["summary", "changedFiles", "notes"],
  additionalProperties: false,
} as const;

export const CHECK_SCHEMA = {
  type: "object",
  properties: {
    command: TEXT_SCHEMA,
    exitCode: { type: "integer" },
    summary: TEXT_SCHEMA,
  },
  required: ["command", "exitCode", "summary"],
  additionalProperties: false,
} as const;

export const VERIFICATION_SCHEMA = {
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

export const FINDING_SCHEMA = {
  type: "object",
  properties: {
    path: PATH_SCHEMA,
    severity: { type: "string", enum: [...SCOPED_FINDING_SEVERITIES] },
    summary: TEXT_SCHEMA,
  },
  required: ["path", "severity", "summary"],
  additionalProperties: false,
} as const;

/** Conditional rules shared by every review contract with verdict/findings. */
export const SCOPED_REVIEW_CONDITIONALS = [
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
];

export const REVIEW_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: [...SCOPED_REVIEW_VERDICTS] },
    summary: TEXT_SCHEMA,
    findings: { type: "array", items: FINDING_SCHEMA },
  },
  required: ["verdict", "summary", "findings"],
  additionalProperties: false,
  allOf: SCOPED_REVIEW_CONDITIONALS,
} as const;

export function parsePlanFor(value: unknown, label: string): ScopedPlan {
  const plan = record(value, `${label} plan`);
  exactKeys(plan, ["summary", "steps", "files", "tests", "risks"], `${label} plan`);
  const steps = textListFor(plan.steps, `${label} plan steps`);
  if (steps.length === 0) {
    throw new Error(`${label} plan steps must contain at least one step`);
  }
  return {
    summary: nonEmptyText(plan.summary, `${label} plan summary`),
    steps,
    files: textListFor(plan.files, `${label} plan files`),
    tests: textListFor(plan.tests, `${label} plan tests`),
    risks: textListFor(plan.risks, `${label} plan risks`),
  };
}

export function parseImplementationFor(value: unknown, label: string): ScopedImplementation {
  const implementation = record(value, `${label} implementation`);
  exactKeys(implementation, ["summary", "changedFiles", "notes"], `${label} implementation`);
  const changedFiles = textListFor(
    implementation.changedFiles,
    `${label} implementation changedFiles`,
  );
  return {
    summary: nonEmptyText(implementation.summary, `${label} implementation summary`),
    changedFiles: changedFiles.map((file, index) =>
      parseChangedPath(file, `${label} implementation changedFiles[${index}]`),
    ),
    notes: textListFor(implementation.notes, `${label} implementation notes`),
  };
}

export function parseCheckFor(value: unknown, index: number, label: string): ScopedCheck {
  const checkLabel = `${label} verification commands[${index}]`;
  const check = record(value, checkLabel);
  exactKeys(check, ["command", "exitCode", "summary"], checkLabel);
  if (!Number.isInteger(check.exitCode)) {
    throw new Error(`${checkLabel} exitCode must be an integer`);
  }
  return {
    command: nonEmptyText(check.command, `${checkLabel} command`),
    exitCode: check.exitCode as number,
    summary: nonEmptyText(check.summary, `${checkLabel} summary`),
  };
}

export function parseVerificationFor(value: unknown, label: string): ScopedVerification {
  const verification = record(value, `${label} verification`);
  exactKeys(verification, ["passed", "commands", "notes"], `${label} verification`);
  if (!Array.isArray(verification.commands)) {
    throw new Error(`${label} verification commands must be an array`);
  }
  const commands = verification.commands.map((item, index) => parseCheckFor(item, index, label));
  const passed = booleanValue(verification.passed, `${label} verification passed`);
  if (passed && commands.length === 0) {
    throw new Error(`${label} verification cannot pass without at least one command`);
  }
  const failed = commands.filter((check) => check.exitCode !== 0);
  if (passed && failed.length > 0) {
    throw new Error(
      `${label} verification cannot pass while ${failed
        .map((check) => `${JSON.stringify(check.command)} exited ${check.exitCode}`)
        .join(", ")}`,
    );
  }
  return {
    passed,
    commands,
    notes: textListFor(verification.notes, `${label} verification notes`),
  };
}

export function parseFindingFor(value: unknown, index: number, label: string): ScopedFinding {
  const findingLabel = `${label} review findings[${index}]`;
  const finding = record(value, findingLabel);
  exactKeys(finding, ["path", "severity", "summary"], findingLabel);
  const severity = finding.severity;
  if (
    typeof severity !== "string" ||
    !(SCOPED_FINDING_SEVERITIES as readonly string[]).includes(severity)
  ) {
    throw new Error(
      `${findingLabel} severity must be one of ${SCOPED_FINDING_SEVERITIES.join(", ")}`,
    );
  }
  return {
    path: parseChangedPath(finding.path, `${findingLabel} path`),
    severity: severity as ScopedFindingSeverity,
    summary: nonEmptyText(finding.summary, `${findingLabel} summary`),
  };
}

export function parseReviewFor(value: unknown, label: string): ScopedReview {
  const review = record(value, `${label} review`);
  exactKeys(review, ["verdict", "summary", "findings"], `${label} review`);
  const verdict = review.verdict;
  if (
    typeof verdict !== "string" ||
    !(SCOPED_REVIEW_VERDICTS as readonly string[]).includes(verdict)
  ) {
    throw new Error(`${label} review verdict must be one of ${SCOPED_REVIEW_VERDICTS.join(", ")}`);
  }
  if (!Array.isArray(review.findings)) {
    throw new Error(`${label} review findings must be an array`);
  }
  const findings = review.findings.map((item, index) => parseFindingFor(item, index, label));
  if (verdict === "approve" && findings.some((finding) => finding.severity === "error")) {
    throw new Error(`${label} review cannot approve while it reports an error finding`);
  }
  if (verdict === "changes_requested" && findings.length === 0) {
    throw new Error(`${label} review changes_requested requires at least one finding`);
  }
  return {
    verdict: verdict as ScopedReviewVerdict,
    summary: nonEmptyText(review.summary, `${label} review summary`),
    findings,
  };
}

export function parseCommitFor(value: unknown, label: string): ScopedCommit {
  const commit = record(value, `${label} commit`);
  exactKeys(commit, ["committed", "adopted", "revision", "reason"], `${label} commit`);
  const committed = booleanValue(commit.committed, `${label} commit committed`);
  const adopted = booleanValue(commit.adopted, `${label} commit adopted`);
  const revision =
    commit.revision === undefined
      ? undefined
      : nonEmptyText(commit.revision, `${label} commit revision`);
  const reason =
    commit.reason === undefined ? undefined : nonEmptyText(commit.reason, `${label} commit reason`);
  if (committed && revision === undefined) {
    throw new Error(`${label} commit committed requires a revision`);
  }
  if (!committed && reason === undefined) {
    throw new Error(`${label} commit not committed requires a reason`);
  }
  return {
    committed,
    adopted,
    ...(revision === undefined ? {} : { revision }),
    ...(reason === undefined ? {} : { reason }),
  };
}

export function parseDecisionFor(value: unknown, label = "build decision"): ScopedDecision {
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

export function parseRoundsFor<const TField extends string>(
  value: unknown,
  label: string,
  fields: readonly TField[],
): Record<TField, number> {
  const rounds = record(value, `${label} rounds`);
  exactKeys(rounds, fields, `${label} rounds`);
  return Object.fromEntries(
    fields.map((field) => [
      field,
      integerInRange(rounds[field], `${label} rounds ${field}`, 0, 1_000_000),
    ]),
  ) as Record<TField, number>;
}

export function parseRepairsFor<const TCounter extends string>(
  value: unknown,
  label: string,
  counters: readonly TCounter[],
): { limit: number } & Record<TCounter, number> {
  const repairs = record(value, `${label} repairs`);
  exactKeys(repairs, ["limit", ...counters], `${label} repairs`);
  const limit = integerInRange(repairs.limit, `${label} repairs limit`, 0, MAX_MAX_REPAIR_ROUNDS);
  const parsed = Object.fromEntries(
    counters.map((counter) => [
      counter,
      integerInRange(repairs[counter], `${label} repairs ${counter}`, 0, 1_000_000),
    ]),
  ) as Record<TCounter, number>;
  return { limit, ...parsed };
}

export type ScopedReportBase<TRounds> = {
  task: string;
  projectCwd: string;
  baseBranch: string;
  scope: string;
  authority: ScopedAuthority;
  approvalMode: ScopedApprovalMode;
  workerModel: ScopedWorkerModel;
  workerExtensions: ScopedWorkerExtensions;
  rounds: TRounds;
};

export function parseReportBaseFor<TRounds>(
  value: Record<string, unknown>,
  label: string,
  options: {
    parseRounds: (value: unknown) => TRounds;
    parseModel: (value: unknown, label: string) => string;
    authorityOptions?: Parameters<typeof parseAuthorityFor>[1];
  },
): ScopedReportBase<TRounds> {
  if (value.approvalMode === undefined) {
    throw new Error(`${label} report approvalMode is required`);
  }
  return {
    task: nonEmptyText(value.task, `${label} report task`),
    projectCwd: nonEmptyText(value.projectCwd, `${label} report projectCwd`),
    baseBranch: nonEmptyText(value.baseBranch, `${label} report baseBranch`),
    scope: nonEmptyText(value.scope, `${label} report scope`),
    authority: parseAuthorityFor(value.authority, options.authorityOptions ?? { label }),
    approvalMode: parseApprovalModeFor(value.approvalMode, label),
    workerModel: parseReportWorkerModelFor(
      value.workerModel,
      `${label} report`,
      options.parseModel,
    ),
    workerExtensions: parseReportWorkerExtensionsFor(value.workerExtensions, `${label} report`),
    rounds: options.parseRounds(value.rounds),
  };
}

export function textListFor(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value.map((item, index) => nonEmptyText(item, `${label}[${index}]`));
}
