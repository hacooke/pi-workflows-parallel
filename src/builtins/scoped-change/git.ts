/** Shared git baseline, reported-path, and local commit mechanics. */

import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { HumanDecisionResponse, WorkflowActionContext } from "../../workflows/types.js";
import { firstLine, record, type ScopedCommitInput } from "./contract.js";
import { reportData } from "./repair.js";

const execFileAsync = promisify(execFile);

/** Run one git command in the project directory and return trimmed stdout. */
export async function git(cwd: string, args: string[], signal: AbortSignal): Promise<string> {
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
export async function gitPaths(
  cwd: string,
  args: string[],
  signal: AbortSignal,
): Promise<string[]> {
  const result = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 2_000_000,
    timeout: 60_000,
    signal,
  });
  return result.stdout.split("\u0000").filter((entry) => entry.length > 0);
}

/** Find this run's own commit near the head, so a retried attempt adopts it. */
export async function findRunCommit(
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

export type RepositoryBaseline = { head: string; branch: string };

export function parseRepositoryBaseline(value: unknown, label: string): RepositoryBaseline {
  const baseline = record(value, `${label} repository baseline`);
  const head = baseline.head;
  const branch = baseline.branch;
  if (typeof head !== "string" || head.trim().length === 0) {
    throw new Error(`${label} repository baseline head must be a non-empty string`);
  }
  if (typeof branch !== "string" || branch.trim().length === 0) {
    throw new Error(`${label} repository baseline branch must be a non-empty string`);
  }
  return { head: head.trim(), branch: branch.trim() };
}

export async function captureRepositoryBaseline(
  cwd: string,
  signal: AbortSignal,
): Promise<RepositoryBaseline> {
  return {
    head: await git(cwd, ["rev-parse", "HEAD"], signal),
    branch: await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], signal),
  };
}

export type ReportedPaths = {
  files: string[];
  directories: string[];
  missing: string[];
};

export async function classifyReportedPaths(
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
    const tracked = await gitPaths(cwd, ["ls-files", "-z", "--", file], signal).catch(() => []);
    if (tracked.length === 0) missing.push(file);
    else files.push(file);
  }
  return { files, directories, missing };
}

export type CommitReportedChangeOptions = {
  cwd: string;
  signal: AbortSignal;
  marker: string;
  subject: string;
  scope: string;
  scopeLabel: string;
  summary: string;
  reported: readonly string[];
  baseline: RepositoryBaseline;
};

/**
 * Commit exactly the reported set or nothing, after re-checking the baseline,
 * the index, and the staged set. A retried attempt adopts its own marker commit.
 */
export async function commitReportedChange(options: CommitReportedChangeOptions): Promise<unknown> {
  const { cwd, signal, marker } = options;
  const existing = await findRunCommit(cwd, marker, signal);
  if (existing !== undefined) {
    return { committed: true, adopted: true, revision: existing };
  }
  const baseline = options.baseline;
  const head = await git(cwd, ["rev-parse", "HEAD"], signal);
  const branch = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"], signal);
  if (head !== baseline.head || branch !== baseline.branch) {
    return {
      committed: false,
      adopted: false,
      reason: `refusing to commit: HEAD moved from ${baseline.head} (${baseline.branch}) to ${head} (${branch}) before the workflow commit, so a worker changed git history`,
    };
  }
  if (options.reported.length === 0) {
    return {
      committed: false,
      adopted: false,
      reason: "implementation reported no changed files to commit",
    };
  }
  const reported = await classifyReportedPaths(cwd, options.reported, signal);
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
  const preStaged = await gitPaths(cwd, ["diff", "--cached", "--name-only", "-z"], signal);
  if (preStaged.length > 0) {
    return {
      committed: false,
      adopted: false,
      reason: `refusing to commit: the git index already has staged changes (${preStaged.join(", ")}), which are not part of the reviewed change. Unstage them or commit them separately.`,
    };
  }
  const prefix = await git(cwd, ["rev-parse", "--show-prefix"], signal);
  const expected = reported.files.map((file) => `${prefix}${file}`).sort();
  await git(cwd, ["add", "--", ...reported.files], signal);
  const staged = (await gitPaths(cwd, ["diff", "--cached", "--name-only", "-z"], signal)).sort();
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
    await git(cwd, ["reset", "-q", "HEAD", "--", ...reported.files], signal).catch(() => "");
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
      options.subject,
      "-m",
      `${options.summary}\n\n${marker}\n${options.scopeLabel}: ${options.scope}`,
    ],
    signal,
  );
  return {
    committed: true,
    adopted: false,
    revision: await git(cwd, ["rev-parse", "HEAD"], signal),
    ...(skipped.length === 0
      ? {}
      : { reason: `skipped reported path(s) that no longer exist: ${skipped.join(", ")}` }),
  };
}

export function assertCommitAuthorizedFor(
  context: WorkflowActionContext,
  options: { label: string; gateNodeId: string },
): void {
  const input = context.input as ScopedCommitInput;
  if (input.approvalMode !== "human") {
    throw new Error(
      `${options.label} commit action requires approvalMode human: approvalMode none never commits unaccepted work`,
    );
  }
  if (!input.authority.commit) {
    throw new Error(`${options.label} commit action requires authority.commit true`);
  }
  const response = context.outputs[options.gateNodeId] as HumanDecisionResponse | undefined;
  if (response?.choice !== "accept") {
    throw new Error(
      `${options.label} commit action requires a recorded human accept decision at the review gate`,
    );
  }
}

export async function commitAcceptedChangeFor(
  context: WorkflowActionContext,
  options: {
    label: string;
    gateNodeId: string;
    implementationNodeId: string;
    markerPrefix: string;
    subjectPrefix: string;
    scopeLabel: string;
    parseImplementation: (value: unknown) => { summary: string; changedFiles: string[] };
  },
): Promise<unknown> {
  const input = context.input as ScopedCommitInput;
  assertCommitAuthorizedFor(context, {
    label: options.label,
    gateNodeId: options.gateNodeId,
  });
  const implementation = options.parseImplementation(
    reportData(context, options.implementationNodeId),
  );
  const marker = `${options.markerPrefix}${context.state.runId}`;
  return await commitReportedChange({
    cwd: input.projectCwd,
    signal: context.signal,
    marker,
    subject: `${options.subjectPrefix}${firstLine(input.task)}`,
    scope: input.scope,
    scopeLabel: options.scopeLabel,
    summary: implementation.summary,
    reported: implementation.changedFiles,
    baseline: parseRepositoryBaseline(context.outputs.baseline, options.label),
  });
}
