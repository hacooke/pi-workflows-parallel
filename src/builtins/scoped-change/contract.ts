/**
 * Shared input primitives for the scoped-change built-in workflows (`build`
 * and `ui-build`).
 *
 * Every rule here is parameterized by the workflow label so each workflow can
 * keep its own named errors while both share one parser, one authority shape,
 * and one model/extension contract.
 */

import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import { coAgentExtensionShapeIssues } from "../../workflows/co-agent/extensions.js";
import { CO_AGENT_MODEL_SHAPE, coAgentModelViolation } from "../../workflows/co-agent/model.js";
import { hasParentSegment } from "../../workflows/path-rules.js";

export const SCOPED_AUTHORITY_FIELDS = [
  "commit",
  "push",
  "openPullRequest",
  "merge",
  "release",
  "deploy",
] as const;

export type ScopedAuthorityField = (typeof SCOPED_AUTHORITY_FIELDS)[number];

export type ScopedAuthority = Record<ScopedAuthorityField, boolean>;

export const SCOPED_UNSUPPORTED_AUTHORITY: Record<
  Exclude<ScopedAuthorityField, "commit">,
  string
> = {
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
export const SCOPED_RELATIVE_PATH_PATTERN = String.raw`^(?=.*\S)(?![A-Za-z]:[\\/])(?![\\/])(?!\.\.(?:[\\/]|$))(?!.*[\\/]\.\.(?:[\\/]|$))[\s\S]+$`;

/** Text that must contain a non-whitespace character, matching `nonEmptyText`. */
export const SCOPED_NON_BLANK_TEXT_PATTERN = String.raw`\S`;

export const SCOPED_APPROVAL_MODES = ["human", "none"] as const;
export type ScopedApprovalMode = (typeof SCOPED_APPROVAL_MODES)[number];

export type AuthorityMessageOptions = {
  label: string;
  unsupportedMessage?: (
    field: Exclude<ScopedAuthorityField, "commit">,
    description: string,
  ) => string;
};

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

export function exactKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown !== undefined) {
    throw new Error(`${label} does not accept ${unknown}`);
  }
}

export function booleanValue(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new Error(`${label} must be a boolean`);
  return value;
}

export function optionalBoolean(value: unknown, label: string, fallback: boolean): boolean {
  return value === undefined ? fallback : booleanValue(value, label);
}

export function integerInRange(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer from ${min} through ${max}`);
  }
  return value;
}

export function textList(value: unknown, label: string): string[] {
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

/** First non-empty line, used for run titles and commit subjects. */
export function firstLine(value: string): string {
  const line = value
    .split(/\r?\n/u)
    .map((item) => item.trim())
    .find((item) => item.length > 0);
  return line ?? value.trim();
}

/**
 * One requested worker model. An empty, malformed, or whitespace-carrying value
 * fails at start: a worker that falls back to its own default model is exactly
 * the failure this field exists to prevent, so a near miss is never coerced.
 */
export function parseWorkerModelFor(value: unknown, label: string): string {
  if (typeof value !== "string" || coAgentModelViolation(value) !== undefined) {
    throw new Error(`${label} must be ${CO_AGENT_MODEL_SHAPE}`);
  }
  return value;
}

/** The extension paths every worker of this run must load, in authored order. */
export function parseExtensionsFor(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  const firstIssue = coAgentExtensionShapeIssues(value)[0];
  if (firstIssue !== undefined) throw new Error(`${label} ${firstIssue}`);
  return [...(value as string[])];
}

/** The durable report spelling of the worker model. */
export function parseReportWorkerModelFor(
  value: unknown,
  label: string,
  parseModel: (value: unknown, label: string) => string,
): string | null {
  if (value === null) return null;
  if (value === undefined) {
    throw new Error(`${label} workerModel must be ${CO_AGENT_MODEL_SHAPE} or null`);
  }
  return parseModel(value, `${label} workerModel`);
}

/** The durable report spelling of the run's worker extensions. */
export function parseReportWorkerExtensionsFor(value: unknown, label: string): string[] {
  if (value === undefined) {
    throw new Error(`${label} workerExtensions must be an array of filesystem paths`);
  }
  const firstIssue = coAgentExtensionShapeIssues(value)[0];
  if (firstIssue !== undefined) {
    throw new Error(`${label} ${firstIssue.replace(/^extensions/u, "workerExtensions")}`);
  }
  return [...(value as string[])];
}

/** Absolute existing directory, with no `..` segment. */
export function parseProjectCwdFor(value: unknown, label: string): string {
  const text = nonEmptyText(value, `${label} projectCwd`);
  if (!path.isAbsolute(text)) throw new Error(`${label} projectCwd must be an absolute path`);
  if (hasParentSegment(text)) {
    throw new Error(`${label} projectCwd must not contain a '..' segment`);
  }
  const stats = statSync(text, { throwIfNoEntry: false });
  if (stats === undefined) throw new Error(`${label} projectCwd does not exist`);
  if (!stats.isDirectory()) throw new Error(`${label} projectCwd is not a directory`);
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

export function assertGitRepositoryFor(
  projectCwd: string,
  baseBranch: string,
  label: string,
): void {
  const workTree = gitQuery(projectCwd, ["rev-parse", "--is-inside-work-tree"]);
  if (workTree !== "true") {
    throw new Error(
      `${label} projectCwd must be inside a git work tree; run the ${label} in the repository checkout or its worktree`,
    );
  }
  if (
    gitQuery(projectCwd, ["rev-parse", "--verify", "--quiet", `${baseBranch}^{commit}`]) ===
    undefined
  ) {
    throw new Error(
      `${label} baseBranch must resolve to a commit in projectCwd, received ${JSON.stringify(baseBranch)}`,
    );
  }
}

export function parseAuthorityFor(
  value: unknown,
  options: AuthorityMessageOptions,
): ScopedAuthority {
  const { label } = options;
  const authority = value === undefined ? {} : record(value, `${label} authority`);
  exactKeys(authority, SCOPED_AUTHORITY_FIELDS, `${label} authority`);
  const parsed = Object.fromEntries(
    SCOPED_AUTHORITY_FIELDS.map((field) => [
      field,
      optionalBoolean(authority[field], `${label} authority ${field}`, false),
    ]),
  ) as ScopedAuthority;
  for (const [field, description] of Object.entries(SCOPED_UNSUPPORTED_AUTHORITY)) {
    const key = field as Exclude<ScopedAuthorityField, "commit">;
    if (!parsed[key]) continue;
    throw new Error(
      options.unsupportedMessage === undefined
        ? `${label} v1 does not ${description}; set authority.${key} to false. Start a separate authorized step for that action.`
        : options.unsupportedMessage(key, description),
    );
  }
  return parsed;
}

export function parseApprovalModeFor(value: unknown, label: string): ScopedApprovalMode {
  if (value === undefined) return "human";
  if (typeof value !== "string" || !(SCOPED_APPROVAL_MODES as readonly string[]).includes(value)) {
    throw new Error(`${label} approvalMode must be one of ${SCOPED_APPROVAL_MODES.join(", ")}`);
  }
  return value as ScopedApprovalMode;
}

export type ScopedCoreInput = {
  task: string;
  projectCwd: string;
  baseBranch: string;
  scope: string;
  authority: ScopedAuthority;
  approvalMode: ScopedApprovalMode;
  requirePlanApproval: boolean;
  maxRepairRounds: number;
  nodeTimeoutMinutes: number;
  model?: string;
  extensions: string[];
};

/**
 * Parse the eleven fields every scoped-change workflow shares. Extra workflow
 * fields are allowed by key here and validated by the caller after the shared
 * project directory has been resolved.
 */
export function parseScopedInputCore(
  value: unknown,
  options: {
    label: string;
    allowedKeys: readonly string[];
    authority?: AuthorityMessageOptions;
  },
): ScopedCoreInput {
  const { label } = options;
  const input = record(value, `${label} input`);
  exactKeys(input, options.allowedKeys, `${label} input`);
  const model =
    input.model === undefined ? undefined : parseWorkerModelFor(input.model, `${label} model`);
  const extensions = parseExtensionsFor(input.extensions, label);
  const approvalMode = parseApprovalModeFor(input.approvalMode, label);
  const requestedPlanApproval =
    input.requirePlanApproval === undefined
      ? undefined
      : booleanValue(input.requirePlanApproval, `${label} requirePlanApproval`);
  if (approvalMode === "none" && requestedPlanApproval === true) {
    throw new Error(
      `${label} approvalMode none has no human plan gate; set requirePlanApproval to false or omit it. Use approvalMode human to keep the plan gate.`,
    );
  }
  const planApproval = approvalMode === "none" ? false : (requestedPlanApproval ?? true);
  const maxRepairRounds =
    input.maxRepairRounds === undefined
      ? DEFAULT_MAX_REPAIR_ROUNDS
      : integerInRange(input.maxRepairRounds, `${label} maxRepairRounds`, 0, MAX_MAX_REPAIR_ROUNDS);
  const nodeTimeoutMinutes =
    input.nodeTimeoutMinutes === undefined
      ? DEFAULT_NODE_TIMEOUT_MINUTES
      : integerInRange(
          input.nodeTimeoutMinutes,
          `${label} nodeTimeoutMinutes`,
          1,
          MAX_NODE_TIMEOUT_MINUTES,
        );
  const projectCwd = parseProjectCwdFor(input.projectCwd, label);
  const baseBranch = nonEmptyText(input.baseBranch, `${label} baseBranch`);
  assertGitRepositoryFor(projectCwd, baseBranch, label);
  const authority = parseAuthorityFor(input.authority, options.authority ?? { label });
  if (approvalMode === "none" && authority.commit) {
    throw new Error(
      `${label} approvalMode none never commits: no person accepted the work. Set authority.commit to false, or use approvalMode human for a local commit after the acceptance gate.`,
    );
  }
  return {
    task: nonEmptyText(input.task, `${label} task`),
    projectCwd,
    baseBranch,
    scope: nonEmptyText(input.scope, `${label} scope`),
    authority,
    approvalMode,
    requirePlanApproval: planApproval,
    maxRepairRounds,
    nodeTimeoutMinutes,
    ...(model === undefined ? {} : { model }),
    extensions,
  };
}

export type ScopedPromptInput = Pick<
  ScopedCoreInput,
  "task" | "projectCwd" | "baseBranch" | "scope" | "authority"
>;

export type ScopedCommitInput = Pick<
  ScopedCoreInput,
  "task" | "projectCwd" | "scope" | "approvalMode" | "authority"
>;
