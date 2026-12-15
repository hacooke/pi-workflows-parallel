import {
  accessSync,
  chmodSync,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

/**
 * Filesystem boundary for workflow-owned child Pi session state (HCO-102).
 *
 * Pi owns every child session file. Workflow code only validates its lexical
 * location, derives the capture spool path beside it, records metadata, and
 * creates or removes workflow-owned directories and capture spool files.
 * Nothing in this module opens, reads, truncates, rewrites, or deletes a Pi
 * session file.
 */

/** Child environment variable naming the worker's Pi session directory. */
export const CO_AGENT_SESSION_DIR_ENV = "PI_WORKFLOWS_CO_AGENT_SESSION_DIR";

/** Child environment variable naming the conversation capture spool directory. */
export const CO_AGENT_SESSION_SPOOL_ENV = "PI_WORKFLOWS_CO_AGENT_SESSION_SPOOL";

/** Subdirectory of the transport state root that holds child sessions. */
export const CO_AGENT_SESSION_ROOT_DIRNAME = "co-agent-sessions";

/** Subdirectory of one attempt's session directory reserved for capture. */
export const CO_AGENT_SESSION_SPOOL_DIRNAME = "capture";

/** Extension of the per-session capture spool file. */
export const CO_AGENT_CAPTURE_SPOOL_EXTENSION = ".jsonl";

/** Prefix of every workflow child session id. */
export const CO_AGENT_SESSION_ID_PREFIX = "piw-co-agent-";

/** Upper bound on a reported session id; Pi ids are far shorter. */
export const CO_AGENT_SESSION_ID_MAX_LENGTH = 128;

/** Upper bound on a reported session path. */
export const CO_AGENT_SESSION_PATH_MAX_LENGTH = 4096;

/** Default bound for bounded operator diagnostics. */
export const CO_AGENT_DIAGNOSTIC_MAX_BYTES = 4096;

/** Pi's own session-id rule, re-checked before any identity reaches a launch. */
const PI_SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

/** Replace control characters so a diagnostic stays one safe line. */
export function sanitizeCoAgentText(value: string): string {
  let sanitized = "";
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    sanitized += code < 32 || (code >= 127 && code <= 159) ? " " : character;
  }
  return sanitized;
}

/** Bound one diagnostic to the persisted 4 KiB contract after sanitizing it. */
export function boundedCoAgentText(
  value: string,
  maxBytes = CO_AGENT_DIAGNOSTIC_MAX_BYTES,
): string {
  const sanitized = sanitizeCoAgentText(value);
  const buffer = Buffer.from(sanitized, "utf8");
  if (buffer.length <= maxBytes) return sanitized;
  let end = Math.max(0, maxBytes - 3);
  while (end > 0 && ((buffer[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return `${buffer.subarray(0, end).toString("utf8")}...`;
}

/** Throw unless `value` is a session id Pi would accept. */
export function assertCoAgentSessionId(value: unknown, label = "session id"): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Co-agent ${label} must be a non-empty string`);
  }
  if (value.length > CO_AGENT_SESSION_ID_MAX_LENGTH) {
    throw new Error(
      `Co-agent ${label} must be at most ${CO_AGENT_SESSION_ID_MAX_LENGTH} characters: ${JSON.stringify(value)}`,
    );
  }
  if (!PI_SESSION_ID_PATTERN.test(value)) {
    throw new Error(
      `Co-agent ${label} must contain only alphanumeric characters, "-", "_", and "." and start and end with an alphanumeric character: ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/** Throw unless `value` is an absolute, normalized, `..`-free path. */
export function assertCoAgentSessionPath(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`Co-agent ${label} must be a non-empty absolute path`);
  }
  const trimmed = value.trim();
  if (trimmed.length > CO_AGENT_SESSION_PATH_MAX_LENGTH) {
    throw new Error(
      `Co-agent ${label} must be at most ${CO_AGENT_SESSION_PATH_MAX_LENGTH} characters`,
    );
  }
  if (trimmed.includes("\u0000")) {
    throw new Error(`Co-agent ${label} must not contain a null byte`);
  }
  if (!isAbsolute(trimmed)) {
    throw new Error(`Co-agent ${label} must be an absolute path: ${JSON.stringify(trimmed)}`);
  }
  if (hasParentSegment(trimmed)) {
    throw new Error(
      `Co-agent ${label} must not contain a '..' segment: ${JSON.stringify(trimmed)}`,
    );
  }
  return resolve(trimmed);
}

/**
 * Why `sessionFile` must not be stored under `sessionDir`, or `undefined` when
 * it may. This is lexical containment only; it never inspects the Pi file.
 */
export function sessionFileContainmentError(
  sessionDir: string,
  sessionFile: string,
): string | undefined {
  const from = resolve(sessionDir);
  const to = resolve(sessionFile);
  const rel = relative(from, to);
  if (rel.length === 0) {
    return `Co-agent session file ${JSON.stringify(sessionFile)} must be a file inside session dir ${JSON.stringify(sessionDir)}, not the directory itself`;
  }
  if (rel.startsWith("..") || isAbsolute(rel)) {
    return `Co-agent session file ${JSON.stringify(sessionFile)} is outside session dir ${JSON.stringify(sessionDir)}; the workflow only records sessions it owns`;
  }
  return undefined;
}

/** Capture spool directory of one attempt (HCO-99/HCO-100). */
export function coAgentSessionSpoolDir(identity: { sessionDir: string }): string {
  return join(
    assertCoAgentSessionPath(identity.sessionDir, "session dir"),
    CO_AGENT_SESSION_SPOOL_DIRNAME,
  );
}

/**
 * Resolve one session's capture spool file: always
 * `<spoolDir>/<sessionId>.jsonl`, with both inputs validated and contained so
 * a session id or directory can never escape the workflow-owned capture tree.
 */
export function coAgentCaptureSpoolPath(input: { spoolDir: string; sessionId: string }): string {
  const spoolDir = assertCoAgentSessionPath(input.spoolDir, "capture spool directory");
  const sessionId = assertCoAgentSessionId(input.sessionId);
  const file = join(spoolDir, `${sessionId}${CO_AGENT_CAPTURE_SPOOL_EXTENSION}`);
  const containment = sessionFileContainmentError(spoolDir, file);
  if (containment !== undefined) {
    throw new Error(
      `Co-agent capture spool file ${JSON.stringify(file)} escapes spool directory ${JSON.stringify(spoolDir)}`,
    );
  }
  return file;
}

/** Capture spool file of one attempt, under its workflow-owned session directory. */
export function coAgentSessionSpoolFile(identity: {
  sessionId: string;
  sessionDir: string;
}): string {
  const sessionDir = assertCoAgentSessionPath(identity.sessionDir, "session dir");
  const sessionId = assertCoAgentSessionId(identity.sessionId);
  return coAgentCaptureSpoolPath({ spoolDir: coAgentSessionSpoolDir({ sessionDir }), sessionId });
}

/**
 * Metadata-only availability probe for a recorded Pi session file. It never
 * opens or reads the file: missing, deleted, unreadable, symlinked, non-regular,
 * empty, invalid, or lexically uncontained paths are unavailable.
 */
export function coAgentSessionFileAvailable(
  sessionFile: string | null | undefined,
  sessionDir?: string | null,
): boolean {
  if (typeof sessionFile !== "string" || sessionFile.trim().length === 0) return false;
  let file: string;
  try {
    file = assertCoAgentSessionPath(sessionFile, "session file");
    if (sessionDir !== undefined && sessionDir !== null) {
      const dir = assertCoAgentSessionPath(sessionDir, "session dir");
      if (sessionFileContainmentError(dir, file) !== undefined) return false;
    }
    const stats = lstatSync(file);
    if (stats.isSymbolicLink() || !stats.isFile() || stats.size <= 0) return false;
    accessSync(file, fsConstants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Create or chmod one workflow-owned private directory to 0700. Symlinked and
 * non-directory targets are refused. Chmod failures are explicit errors on
 * platforms that support POSIX modes.
 */
export function ensureCoAgentPrivateDir(directory: string, label = "workflow directory"): string {
  const resolved = assertCoAgentSessionPath(directory, label);
  assertNotSymlink(resolved, label);
  if (process.platform !== "win32" && parentIsSymlink(resolved)) {
    throw new Error(`Co-agent ${label} parent must not be a symlink: ${JSON.stringify(resolved)}`);
  }
  const existing = lstatIfPresent(resolved);
  if (existing !== undefined && !existing.isDirectory()) {
    throw new Error(`Co-agent ${label} is not a directory: ${JSON.stringify(resolved)}`);
  }
  if (existing === undefined) {
    mkdirSync(resolved, { recursive: true, mode: 0o700 });
  }
  const created = lstatIfPresent(resolved);
  if (created === undefined || !created.isDirectory()) {
    throw new Error(`Co-agent ${label} is not a directory: ${JSON.stringify(resolved)}`);
  }
  if (process.platform !== "win32") chmodSync(resolved, 0o700);
  return resolved;
}

/** Outcome of one safe capture spool purge. */
export type CoAgentCaptureSpoolPurge = {
  removedFile: boolean;
  removedDir: boolean;
};

/**
 * Remove only `<sessionDir>/capture/<sessionId>.jsonl` and then the capture
 * directory only when it is empty. Refuses lexical escapes and symlinked
 * directories or files. It never touches any Pi session file or sibling.
 */
export function purgeCoAgentCaptureSpool(input: {
  sessionDir: string;
  sessionId: string;
}): CoAgentCaptureSpoolPurge {
  const sessionDir = assertCoAgentSessionPath(input.sessionDir, "session dir");
  const sessionId = assertCoAgentSessionId(input.sessionId);
  const captureDir = coAgentSessionSpoolDir({ sessionDir });
  if (sessionFileContainmentError(sessionDir, captureDir) !== undefined) {
    throw new Error(
      `Co-agent capture directory ${JSON.stringify(captureDir)} escapes session dir ${JSON.stringify(sessionDir)}`,
    );
  }
  const spoolFile = coAgentCaptureSpoolPath({ spoolDir: captureDir, sessionId });
  const sessionStats = lstatIfPresent(sessionDir);
  if (sessionStats === undefined) return { removedFile: false, removedDir: false };
  if (sessionStats.isSymbolicLink() || !sessionStats.isDirectory()) {
    throw new Error(
      `Co-agent session dir must be a real directory before spool purge: ${JSON.stringify(sessionDir)}`,
    );
  }
  const captureStats = lstatIfPresent(captureDir);
  if (captureStats === undefined) return { removedFile: false, removedDir: false };
  if (captureStats.isSymbolicLink() || !captureStats.isDirectory()) {
    throw new Error(
      `Co-agent capture dir must be a real directory before spool purge: ${JSON.stringify(captureDir)}`,
    );
  }
  let removedFile = false;
  const fileStats = lstatIfPresent(spoolFile);
  if (fileStats !== undefined) {
    if (fileStats.isSymbolicLink() || !fileStats.isFile()) {
      throw new Error(
        `Co-agent capture spool must be a regular file before purge: ${JSON.stringify(spoolFile)}`,
      );
    }
    unlinkSync(spoolFile);
    removedFile = true;
  }
  let removedDir = false;
  try {
    rmdirSync(captureDir);
    removedDir = true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOTEMPTY" && code !== "EEXIST" && code !== "ENOENT") throw error;
  }
  return { removedFile, removedDir };
}

function lstatIfPresent(filePath: string): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function assertNotSymlink(filePath: string, label: string): void {
  const stats = lstatIfPresent(filePath);
  if (stats?.isSymbolicLink() === true) {
    throw new Error(`Co-agent ${label} must not be a symlink: ${JSON.stringify(filePath)}`);
  }
}

function parentIsSymlink(filePath: string): boolean {
  const parent = dirname(filePath);
  if (parent === filePath) return false;
  try {
    const stats = lstatSync(parent);
    return stats.isSymbolicLink();
  } catch {
    return false;
  }
}

function hasParentSegment(value: string): boolean {
  return value.split(/[/\\]/).includes("..");
}
