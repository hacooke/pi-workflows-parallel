import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { assertCoAgentSessionKey } from "../../state/co-agent.js";
import { canonicalJson } from "../../state/json.js";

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
 * The identity reaches the child through the existing `pi-co-agent` spawn
 * parameters only: `piArgs` carries `--session-dir`/`--session-id` and `env`
 * carries the same directory plus the capture spool path HCO-100 will write to.
 * Nothing here imports Pi, TypeBox, or a transport, so the child bridge and the
 * runner can both load it through a managed install.
 */

/** Child environment variable naming the worker's Pi session directory. */
export const CO_AGENT_SESSION_DIR_ENV = "PI_WORKFLOWS_CO_AGENT_SESSION_DIR";

/**
 * Child environment variable naming the conversation capture spool directory.
 * HCO-99 only passes it; HCO-100 owns writing events into it.
 */
export const CO_AGENT_SESSION_SPOOL_ENV = "PI_WORKFLOWS_CO_AGENT_SESSION_SPOOL";

/** Versioned schema id of the worker→runner session identity report. */
export const CO_AGENT_SESSION_IDENTITY_SCHEMA = "pi-workflows.co-agent-session-identity.v1";

/** Prefix of every workflow child session id. */
export const CO_AGENT_SESSION_ID_PREFIX = "piw-co-agent-";

/** Hex characters of the deterministic attempt digest kept in a session id. */
export const CO_AGENT_SESSION_HASH_LENGTH = 32;

/** Subdirectory of the transport state root that holds child sessions. */
export const CO_AGENT_SESSION_ROOT_DIRNAME = "co-agent-sessions";

/** Subdirectory of one attempt's session directory reserved for capture. */
export const CO_AGENT_SESSION_SPOOL_DIRNAME = "capture";

/** Upper bound on a reported session id; Pi ids are far shorter. */
export const CO_AGENT_SESSION_ID_MAX_LENGTH = 128;

/** Upper bound on a reported session path. */
export const CO_AGENT_SESSION_PATH_MAX_LENGTH = 4096;

/** Fields a session identity report may carry. */
export const CO_AGENT_SESSION_IDENTITY_FIELDS = [
  "schema",
  "sessionId",
  "sessionDir",
  "sessionFile",
] as const;

/**
 * Pi's own session-id rule. Re-checked here so a derivation mistake fails at
 * launch, with a workflow error naming the node, instead of killing the child
 * process after the launch row was already recorded.
 */
const PI_SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;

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

/** Extension of the per-session capture spool file. */
export const CO_AGENT_CAPTURE_SPOOL_EXTENSION = ".jsonl";

/** Capture spool directory of one attempt (HCO-99/HCO-100). */
export function coAgentSessionSpoolDir(identity: CoAgentSessionIdentity): string {
  return join(
    assertCoAgentSessionPath(identity.sessionDir, "session dir"),
    CO_AGENT_SESSION_SPOOL_DIRNAME,
  );
}

/**
 * Resolve one session's capture spool file from its spool directory: always
 * `<spoolDir>/<sessionId>.jsonl`, with both inputs validated and contained so a
 * session id or directory can never escape the workflow-owned capture tree.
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
export function coAgentSessionSpoolFile(identity: CoAgentSessionIdentity): string {
  const sessionDir = assertCoAgentSessionPath(identity.sessionDir, "session dir");
  const sessionId = assertCoAgentSessionId(identity.sessionId);
  return coAgentCaptureSpoolPath({
    spoolDir: coAgentSessionSpoolDir({ sessionId, sessionDir }),
    sessionId,
  });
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
    return `invalid session file path: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (sessionDir !== undefined) {
    let dir: string;
    try {
      dir = assertCoAgentSessionPath(sessionDir, "session dir");
    } catch (error) {
      return `invalid session directory: ${error instanceof Error ? error.message : String(error)}`;
    }
    const containment = sessionFileContainmentError(dir, file);
    if (containment !== undefined) return containment;
  }
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return `session file is missing: ${file}`;
    const detail = error instanceof Error ? error.message : String(error);
    return `session file is unreadable: ${detail}`;
  }
  if (!stat.isFile()) return `session file is not a regular file: ${file}`;
  if (stat.size <= 0) return `session file is empty: ${file}`;
  const firstLine = readFirstLineBounded(file);
  if (!firstLine.ok) return `session file is corrupt: ${firstLine.error}: ${file}`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(firstLine.line) as unknown;
  } catch {
    return `session file is corrupt: first line is not valid JSON: ${file}`;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return `session file is corrupt: first line is not a JSON object: ${file}`;
  }
  return undefined;
}

type FirstLineRead = { ok: true; line: string } | { ok: false; error: string };

/** Read up to the first newline, bounded so a corrupt huge line cannot exhaust memory. */
function readFirstLineBounded(file: string): FirstLineRead {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch (error) {
    return {
      ok: false,
      error: `cannot open: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  try {
    const size = fstatSync(fd).size;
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
      return { kind: "invalid", error: `Co-agent session identity has unknown field: ${field}` };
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

/**
 * Why `sessionFile` must not be stored under `sessionDir`, or `undefined` when
 * it may. A child's own session file is what HCO-100 captures and what a resume
 * opens, so a path outside the workflow-owned directory is refused instead of
 * recorded and acted on later.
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

function hasParentSegment(value: string): boolean {
  return value.split(/[/\\]/).includes("..");
}
