import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";
import { join } from "node:path";
import {
  CO_AGENT_CAPTURE_SPOOL_EXTENSION,
  CO_AGENT_SESSION_DIR_ENV,
  CO_AGENT_SESSION_ID_MAX_LENGTH,
  CO_AGENT_SESSION_ID_PREFIX,
  CO_AGENT_SESSION_PATH_MAX_LENGTH,
  CO_AGENT_SESSION_ROOT_DIRNAME,
  CO_AGENT_SESSION_SPOOL_DIRNAME,
  CO_AGENT_SESSION_SPOOL_ENV,
  assertCoAgentSessionId,
  assertCoAgentSessionPath,
  boundedCoAgentText,
  coAgentCaptureSpoolPath,
  coAgentSessionFileAvailable,
  coAgentSessionSpoolDir,
  coAgentSessionSpoolFile,
  ensureCoAgentPrivateDir,
  purgeCoAgentCaptureSpool,
  sessionFileContainmentError,
} from "../../state/co-agent-files.js";
import { assertCoAgentSessionKey } from "../../state/co-agent.js";
import { canonicalJson } from "../../state/json.js";

export {
  CO_AGENT_CAPTURE_SPOOL_EXTENSION,
  CO_AGENT_SESSION_DIR_ENV,
  CO_AGENT_SESSION_ID_MAX_LENGTH,
  CO_AGENT_SESSION_ID_PREFIX,
  CO_AGENT_SESSION_PATH_MAX_LENGTH,
  CO_AGENT_SESSION_ROOT_DIRNAME,
  CO_AGENT_SESSION_SPOOL_DIRNAME,
  CO_AGENT_SESSION_SPOOL_ENV,
  assertCoAgentSessionId,
  assertCoAgentSessionPath,
  coAgentCaptureSpoolPath,
  coAgentSessionFileAvailable,
  coAgentSessionSpoolDir,
  coAgentSessionSpoolFile,
  ensureCoAgentPrivateDir,
  purgeCoAgentCaptureSpool,
  sessionFileContainmentError,
};

/**
 * Deterministic child Pi session identity for one co-agent attempt (HCO-99).
 *
 * Every spawned worker gets its own Pi session, stored inside a workflow-owned
 * session root instead of the user's real Pi session directory. The identity is
 * derived from the durable attempt identity (`runId + nodeId + attemptId`), so:
 *
 * - one attempt always resolves to the same session id and directory, which is
 *   what makes a retry resume the same child conversation;
 * - two attempts, nodes, or runs can never resolve to the same session id;
 * - a resumed runner recomputes the exact identity the launch row recorded.
 *
 * Pi owns the resulting session file. Workflow code records its identity,
 * derives the resume command, captures events through the child spool, and
 * reads the workflow database; it never modifies a Pi session file.
 */

/** Versioned schema id of the worker→runner session identity report. */
export const CO_AGENT_SESSION_IDENTITY_SCHEMA = "pi-workflows.co-agent-session-identity.v1";

/** Hex characters of the deterministic attempt digest kept in a session id. */
export const CO_AGENT_SESSION_HASH_LENGTH = 32;

/** Fields a session identity report may carry. */
export const CO_AGENT_SESSION_IDENTITY_FIELDS = [
  "schema",
  "sessionId",
  "sessionDir",
  "sessionFile",
] as const;

/** Deterministic Pi session identity of one co-agent attempt. */
export type CoAgentSessionIdentity = {
  sessionId: string;
  /** Absolute directory the child's Pi session file lives in. */
  sessionDir: string;
};

/** Report a child sends once its Pi session exists. */
export type CoAgentSessionIdentityReport = CoAgentSessionIdentity & {
  /** Absolute Pi session file, when the child runs a persisted session. */
  sessionFile?: string;
};

/** Durable identity of one attempt, as the runtime derives it before spawn. */
export type CoAgentSessionInput = {
  runId: string;
  nodeId: string;
  attemptId: string;
};

/** Durable identity of one persistent role session before spawn (HCO-110). */
export type CoAgentPersistentSessionInput = {
  runId: string;
  sessionKey: string;
};

/** Upper bound on bytes read while probing the first line of a session file. */
export const CO_AGENT_SESSION_FILE_PROBE_MAX_BYTES = 1024 * 1024;

/** Parse outcome of one control-message body. */
export type CoAgentSessionIdentityParse =
  | { kind: "other" }
  | { kind: "invalid"; error: string }
  | { kind: "identity"; identity: CoAgentSessionIdentityReport };

/**
 * Deterministic session id: a fixed prefix plus the first 32 hex characters of
 * the SHA-256 of the durable attempt identity.
 */
export function coAgentSessionId(input: CoAgentSessionInput): string {
  const digest = createHash("sha256")
    .update(`${input.runId}\u0000${input.nodeId}\u0000${input.attemptId}`)
    .digest("hex")
    .slice(0, CO_AGENT_SESSION_HASH_LENGTH);
  const sessionId = `${CO_AGENT_SESSION_ID_PREFIX}${digest}`;
  assertCoAgentSessionId(sessionId, "derived child session id");
  return sessionId;
}

/**
 * Deterministic Pi session id of one persistent role session (`runId +
 * sessionKey`). The hash input is canonical JSON with a domain tag, so it can
 * never collide with the HCO-99 attempt identity even when the raw fields look
 * alike.
 */
export function coAgentPersistentSessionId(input: CoAgentPersistentSessionInput): string {
  const sessionKey = assertCoAgentSessionKey(input.sessionKey, "session key");
  const digest = createHash("sha256")
    .update(canonicalJson(["co-agent-persistent-session", input.runId, sessionKey]))
    .digest("hex")
    .slice(0, CO_AGENT_SESSION_HASH_LENGTH);
  const sessionId = `${CO_AGENT_SESSION_ID_PREFIX}${digest}`;
  assertCoAgentSessionId(sessionId, "derived persistent child session id");
  return sessionId;
}

/**
 * Deterministic identity of one persistent role session under a session root.
 * It shares the run directory with attempt sessions, so one run's child
 * sessions remain one removable tree, while its id never equals an attempt id.
 */
export function coAgentPersistentSessionIdentity(
  input: CoAgentPersistentSessionInput & { root: string },
): CoAgentSessionIdentity {
  const runSegment = assertCoAgentSessionSegment(input.runId, "run id");
  return {
    sessionId: coAgentPersistentSessionId(input),
    sessionDir: join(assertCoAgentSessionPath(input.root, "session root"), runSegment),
  };
}

/**
 * Resolve the session root: an explicit value, then the environment, then a
 * directory inside the transport state root. The result is always absolute and
 * can never escape itself through a `..` segment.
 */
export function coAgentSessionRoot(input: {
  /** Explicit override; the runtime option wins over the environment. */
  configured?: string | undefined;
  /** Root the resolved `pi-co-agent` state lives under. */
  stateRoot: string;
  /** Environment to read the configured root from; defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
}): string {
  const source = input.env ?? process.env;
  const explicit = input.configured?.trim();
  const fromEnv = source[CO_AGENT_SESSION_DIR_ENV]?.trim();
  const chosen =
    explicit !== undefined && explicit.length > 0
      ? explicit
      : fromEnv !== undefined && fromEnv.length > 0
        ? fromEnv
        : join(input.stateRoot, CO_AGENT_SESSION_ROOT_DIRNAME);
  return assertCoAgentSessionPath(chosen, "session root");
}

/**
 * Deterministic identity of one attempt under a session root. The run id is one
 * directory level, so two runs can never share session files even when their
 * derived ids collide by accident, and a whole run's child sessions are one
 * removable directory.
 */
export function coAgentSessionIdentity(
  input: CoAgentSessionInput & { root: string },
): CoAgentSessionIdentity {
  const runSegment = assertCoAgentSessionSegment(input.runId, "run id");
  return {
    sessionId: coAgentSessionId(input),
    sessionDir: join(assertCoAgentSessionPath(input.root, "session root"), runSegment),
  };
}

/** Child Pi CLI arguments that pin the session directory and id. */
export function coAgentSessionPiArgs(identity: CoAgentSessionIdentity): string[] {
  return ["--session-dir", identity.sessionDir, "--session-id", identity.sessionId];
}

/**
 * Child Pi CLI arguments for one spawn. A first attempt pins the deterministic
 * session directory and id; a later persistent attempt resumes the recorded
 * session file with `--session <file>` while keeping the same session directory.
 */
export function coAgentSessionResumePiArgs(input: {
  sessionId: string;
  sessionDir: string;
  sessionFile?: string | undefined;
}): string[] {
  const sessionId = assertCoAgentSessionId(input.sessionId);
  const sessionDir = assertCoAgentSessionPath(input.sessionDir, "session dir");
  if (input.sessionFile === undefined) {
    return coAgentSessionPiArgs({ sessionId, sessionDir });
  }
  const sessionFile = assertCoAgentSessionPath(input.sessionFile, "session file");
  const containment = sessionFileContainmentError(sessionDir, sessionFile);
  if (containment !== undefined) throw new Error(containment);
  return ["--session", sessionFile, "--session-dir", sessionDir];
}

/**
 * Probe a saved Pi session file before a later attempt resumes it. Returns
 * `undefined` when the file is an absolute contained regular non-empty file
 * whose first line parses as a JSON object, otherwise a bounded reason naming
 * the missing or corrupt fact. Nothing here creates or repairs a session.
 */
export function coAgentSessionFileIssue(
  sessionFile: string,
  sessionDir?: string,
): string | undefined {
  let file: string;
  try {
    file = assertCoAgentSessionPath(sessionFile, "session file");
  } catch (error) {
    return boundedCoAgentText(
      `invalid session file path: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (sessionDir !== undefined) {
    let dir: string;
    try {
      dir = assertCoAgentSessionPath(sessionDir, "session dir");
    } catch (error) {
      return boundedCoAgentText(
        `invalid session directory: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const containment = sessionFileContainmentError(dir, file);
    if (containment !== undefined) return boundedCoAgentText(containment);
  }
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return boundedCoAgentText(`session file is missing: ${file}`);
    const detail = error instanceof Error ? error.message : String(error);
    return boundedCoAgentText(`session file is unreadable: ${detail}`);
  }
  if (stat.isSymbolicLink()) {
    return boundedCoAgentText(`session file must not be a symlink: ${file}`);
  }
  if (!stat.isFile()) return boundedCoAgentText(`session file is not a regular file: ${file}`);
  if (stat.size <= 0) return boundedCoAgentText(`session file is empty: ${file}`);
  const firstLine = readFirstLineBounded(file);
  if (!firstLine.ok)
    return boundedCoAgentText(`session file is corrupt: ${firstLine.error}: ${file}`);
  let parsed: unknown;
  try {
    parsed = JSON.parse(firstLine.line) as unknown;
  } catch {
    return boundedCoAgentText(`session file is corrupt: first line is not valid JSON: ${file}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return boundedCoAgentText(`session file is corrupt: first line is not a JSON object: ${file}`);
  }
  return undefined;
}

type FirstLineRead = { ok: true; line: string } | { ok: false; error: string };

/** Read up to the first newline, bounded so a corrupt huge line cannot exhaust memory. */
function readFirstLineBounded(file: string): FirstLineRead {
  let fd: number;
  try {
    fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    return {
      ok: false,
      error: `cannot open: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) {
      return { ok: false, error: "not a regular file" };
    }
    const size = opened.size;
    const limit = Math.min(size, CO_AGENT_SESSION_FILE_PROBE_MAX_BYTES);
    const buffer = Buffer.alloc(limit);
    let offset = 0;
    while (offset < limit) {
      const read = readSync(fd, buffer, offset, limit - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    const chunk = buffer.subarray(0, offset);
    const newline = chunk.indexOf(0x0a);
    const line = (newline === -1 ? chunk : chunk.subarray(0, newline)).toString("utf8");
    if (newline === -1 && size > CO_AGENT_SESSION_FILE_PROBE_MAX_BYTES) {
      return { ok: false, error: "first line exceeds the probe bound" };
    }
    if (line.trim().length === 0) return { ok: false, error: "first line is empty" };
    return { ok: true, line };
  } catch (error) {
    return {
      ok: false,
      error: `cannot read: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * Child environment entries carrying the session identity. The directory and
 * spool are what a capture bridge needs; the id is repeated so a child can
 * confirm what it was spawned as without parsing its own argv.
 */
export function coAgentSessionEnv(identity: CoAgentSessionIdentity): Record<string, string> {
  return {
    [CO_AGENT_SESSION_DIR_ENV]: identity.sessionDir,
    [CO_AGENT_SESSION_SPOOL_ENV]: coAgentSessionSpoolDir(identity),
  };
}

/**
 * One bounded control-message body a child sends once its Pi session exists.
 * Canonical JSON, so a redelivery of the same report is byte-identical.
 */
export function coAgentSessionIdentityBody(report: CoAgentSessionIdentityReport): string {
  const identity = normalizeSessionIdentity(report);
  if (!identity.ok) throw new Error(identity.error);
  return canonicalJson({
    schema: CO_AGENT_SESSION_IDENTITY_SCHEMA,
    ...identity.value,
  });
}

/**
 * Parse one control-message body.
 *
 * `other` means "not a session identity report": a read receipt, a chat line,
 * or any other JSON control payload, which the runner keeps acknowledging
 * silently. A body that declares this schema is validated strictly, so a broken
 * identity report is a visible diagnostic instead of a silent drop.
 */
export function parseCoAgentSessionIdentity(body: string): CoAgentSessionIdentityParse {
  let value: unknown;
  try {
    value = JSON.parse(body) as unknown;
  } catch {
    return { kind: "other" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { kind: "other" };
  const record = value as Record<string, unknown>;
  if (record.schema !== CO_AGENT_SESSION_IDENTITY_SCHEMA) return { kind: "other" };
  for (const field of Object.keys(record)) {
    if (!(CO_AGENT_SESSION_IDENTITY_FIELDS as readonly string[]).includes(field)) {
      return { kind: "invalid", error: "Co-agent session identity has an unknown field" };
    }
  }
  const identity = normalizeSessionIdentity({
    sessionId: record.sessionId as string,
    sessionDir: record.sessionDir as string,
    ...(record.sessionFile === undefined ? {} : { sessionFile: record.sessionFile as string }),
  });
  return identity.ok
    ? { kind: "identity", identity: identity.value }
    : { kind: "invalid", error: identity.error };
}

type NormalizedIdentity =
  | { ok: true; value: CoAgentSessionIdentityReport }
  | { ok: false; error: string };

/**
 * Validate one identity report: a Pi-valid session id, an absolute session
 * directory, and a session file that stays inside that directory. Every
 * failure names the exact rule, so a bad report is never guessed at.
 */
export function normalizeSessionIdentity(input: {
  sessionId: string;
  sessionDir: string;
  sessionFile?: string | undefined;
}): NormalizedIdentity {
  let sessionId: string;
  let sessionDir: string;
  try {
    sessionId = assertCoAgentSessionId(input.sessionId);
    sessionDir = assertCoAgentSessionPath(input.sessionDir, "session dir");
    if (input.sessionFile === undefined) return { ok: true, value: { sessionId, sessionDir } };
    const sessionFile = assertCoAgentSessionPath(input.sessionFile, "session file");
    const containment = sessionFileContainmentError(sessionDir, sessionFile);
    if (containment !== undefined) return { ok: false, error: containment };
    return { ok: true, value: { sessionId, sessionDir, sessionFile } };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/** One directory-name segment derived from a run id. */
function assertCoAgentSessionSegment(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Co-agent ${label} must be a non-empty string`);
  }
  if (
    value === "." ||
    value === ".." ||
    value.includes("/") ||
    value.includes("\\") ||
    value.includes("\u0000")
  ) {
    throw new Error(
      `Co-agent ${label} cannot be used as a session directory segment: ${JSON.stringify(value)}`,
    );
  }
  return value;
}
