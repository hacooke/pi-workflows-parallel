import { createHash } from "node:crypto";

/**
 * Durable co-agent attempt vocabulary.
 *
 * Both allowed value sets are pinned by the `co_agent_attempts` CHECK
 * constraints in `schema.ts`, and three layers read them: the engine store that
 * writes the row, the server projection that reads it, and the client view that
 * renders it. They live here because `src/state` is the only Pi-independent
 * module all three may import, so a change reaches the schema, the store, and
 * the viewer together instead of drifting between copies.
 */

/** Versioned schema id of a terminal-run co-agent cleanup result (HCO-155). */
export const CO_AGENT_RUN_CLEANUP_SCHEMA = "pi-workflows.co-agent-run-cleanup.v1";

/** Launch status a co-agent attempt row may record. */
export const CO_AGENT_ATTEMPT_LAUNCH_STATUSES = [
  "launching",
  "launched",
  "adopted",
  "closed",
  "ambiguous",
] as const;

export type CoAgentAttemptLaunchStatus = (typeof CO_AGENT_ATTEMPT_LAUNCH_STATUSES)[number];

/**
 * Terminal report state a co-agent attempt row may record. A worker's
 * non-terminal reports (`working`, `blocked`, `paused`) travel as progress
 * updates and never reach this column.
 */
export const CO_AGENT_ATTEMPT_REPORT_STATES = [
  "completed",
  "failed",
  "aborted",
  "cancelled",
] as const;

export type CoAgentAttemptReportState = (typeof CO_AGENT_ATTEMPT_REPORT_STATES)[number];

/** Capture failure codes stored on a child session segment. */
export const CO_AGENT_CAPTURE_FAILURE_CODES = [
  "spool_missing",
  "spool_unreadable",
  "spool_corrupt",
  "sequence_gap",
  "data_too_large",
  "event_too_large",
  "import_failed",
] as const;

export type CoAgentCaptureFailureCode = (typeof CO_AGENT_CAPTURE_FAILURE_CODES)[number];

/** Guard for a persisted child session capture failure code. */
export function isCoAgentCaptureFailureCode(value: unknown): value is CoAgentCaptureFailureCode {
  return (CO_AGENT_CAPTURE_FAILURE_CODES as readonly unknown[]).includes(value);
}

/** Maximum length of one persisted co-agent session key (HCO-110). */
export const CO_AGENT_SESSION_KEY_MAX_LENGTH = 128;

/**
 * Validate one static co-agent `sessionKey`: a stable role key that names one
 * persistent child Pi session per run. It is a workflow-owned identifier, not a
 * path segment, so separators, traversal names, control characters, whitespace,
 * and overlong values are rejected before any row or child session exists.
 */
export function assertCoAgentSessionKey(value: unknown, label = "sessionKey"): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Co-agent ${label} must be a non-empty string`);
  }
  if (value.length > CO_AGENT_SESSION_KEY_MAX_LENGTH) {
    throw new Error(
      `Co-agent ${label} must be at most ${CO_AGENT_SESSION_KEY_MAX_LENGTH} characters: ${JSON.stringify(value)}`,
    );
  }
  if (
    value === "." ||
    value === ".." ||
    value.includes("/") ||
    value.includes("\\") ||
    value.includes("\u0000") ||
    hasControlCharacters(value) ||
    /\s/u.test(value)
  ) {
    throw new Error(
      `Co-agent ${label} must be one safe key without whitespace, path separators, control characters, or '.'/'..': ${JSON.stringify(value)}`,
    );
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(value)) {
    throw new Error(
      `Co-agent ${label} must contain only alphanumeric characters, '-', '_', and '.' and start with an alphanumeric character: ${JSON.stringify(value)}`,
    );
  }
  return value;
}

/** Guard for one valid co-agent session key. */
export function isCoAgentSessionKey(value: unknown): value is string {
  try {
    assertCoAgentSessionKey(value);
    return true;
  } catch {
    return false;
  }
}

function shellQuoteArgument(value: string): string {
  if (/^[A-Za-z0-9_./:@%+=,-]+$/u.test(value)) return value;
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Shared operator resume command for a recorded child Pi session file. */
export function coAgentSessionResumeCommand(sessionFile: string): string {
  return `pi --session ${shellQuoteArgument(sessionFile)}`;
}

function hasControlCharacters(value: string): boolean {
  return [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 32 || (code >= 127 && code <= 159);
  });
}

/** Neutral label used when a co-agent node has neither a role nor a node id. */
export const CO_AGENT_DEFAULT_LABEL = "co-agent";

/**
 * Display label of one co-agent node: authored `role`, then node id, then the
 * neutral default. A role is a label only, never a capability or a skill name,
 * and this fallback keeps the viewer, the widget, and the progress projection
 * from rendering an empty or `undefined` label.
 */
export function coAgentDisplayLabel(role: string | undefined, nodeId: string | undefined): string {
  if (role !== undefined && role.trim().length > 0) return role;
  if (nodeId !== undefined && nodeId.trim().length > 0) return nodeId;
  return CO_AGENT_DEFAULT_LABEL;
}

/** True when `value` is a launch status the attempt table accepts. */
export function isCoAgentAttemptLaunchStatus(value: unknown): value is CoAgentAttemptLaunchStatus {
  return (CO_AGENT_ATTEMPT_LAUNCH_STATUSES as readonly unknown[]).includes(value);
}

/** True when `value` is a terminal report state the attempt table accepts. */
export function isCoAgentAttemptReportState(value: unknown): value is CoAgentAttemptReportState {
  return (CO_AGENT_ATTEMPT_REPORT_STATES as readonly unknown[]).includes(value);
}

/** Hex characters of the attempt hash kept in a worker terminal name. */
export const CO_AGENT_NAME_HASH_LENGTH = 8;

/**
 * Deterministic attempt hash token, from the durable attempt identity only.
 *
 * This is the token recovery and the operator surface search a terminal name
 * for. It lives with the durable vocabulary so the workflow naming layer, the
 * runtime, and the server's operator checks all compare one value instead of
 * recomputing an identity from different inputs.
 */
export function coAgentAttemptToken(input: {
  runId: string;
  nodeId: string;
  attemptId: string;
}): string {
  return createHash("sha256")
    .update(`${input.runId}\u0000${input.nodeId}\u0000${input.attemptId}`)
    .digest("hex")
    .slice(0, CO_AGENT_NAME_HASH_LENGTH);
}

/**
 * Attempt hash recorded in a worker terminal name, recomputed only when the
 * stored name carries no token. A persisted name is authoritative: it was
 * returned by the backend and must never be recomputed from a different input.
 */
export function coAgentAttemptHash(row: {
  runId: string;
  nodeId: string;
  attemptId: string;
  terminalName: string;
}): string {
  const token = /(?:^|[^0-9a-f])([0-9a-f]{8})(?:[^0-9a-f]|$)/.exec(row.terminalName);
  if (token?.[1] !== undefined) return token[1];
  return coAgentAttemptToken(row);
}

/**
 * True when a backend terminal name belongs to this attempt: either it is the
 * exact persisted spawn name, or it carries the attempt's hash token. The
 * operator adopt command refuses an identity that does not match this rule, so
 * a live worker can never be bound to another attempt or another run by name.
 */
export function coAgentTerminalMatchesAttempt(
  row: { runId: string; nodeId: string; attemptId: string; terminalName: string },
  terminalName: string,
): boolean {
  if (terminalName.length === 0) return false;
  if (terminalName.toLowerCase() === row.terminalName.toLowerCase()) return true;
  return terminalName.toLowerCase().includes(coAgentAttemptHash(row));
}

/** Prefix `pi-co-agent` gives every managed worker terminal name. */
export const CO_AGENT_TERMINAL_NAME_PREFIX = "co-agent-";

/**
 * Inbox key a backend terminal reports under, from its address and its current
 * name. `pi-co-agent` owns this rule (a prefixed name is its own key, any other
 * terminal is `inbox-<address>`, and the key is sanitized), and a parity test
 * pins this copy to `coAgentInboxKeyOf`, so the server can derive the key it
 * records without opening the transport state root or trusting a caller.
 */
export function coAgentInboxKeyFromTerminal(input: {
  backendId: string;
  terminalName?: string | undefined;
}): string {
  const name = input.terminalName ?? "";
  const raw = name.startsWith(CO_AGENT_TERMINAL_NAME_PREFIX) ? name : `inbox-${input.backendId}`;
  const sanitized = raw.replace(/[^a-zA-Z0-9._-]/g, "-");
  /* istanbul ignore if -- the `inbox-` prefix or the counted prefix makes an empty, `.` or `..` key impossible */
  if (sanitized.length === 0 || sanitized === "." || sanitized === "..") {
    throw new Error(`Invalid co-agent inbox key: ${JSON.stringify(raw)}`);
  }
  return sanitized;
}

/**
 * Inbox key one attempt row records for the worker an operator adopts.
 *
 * A row that already records this backend id keeps its recorded key. A worker
 * resolves its inbox key once, from the name it was spawned under, so a worker
 * renamed afterwards still drains the mailbox recorded for it; runtime recovery
 * prefers the recorded key for the same reason. Only a row with no key for this
 * worker derives one from the observed terminal name.
 */
export function coAgentAdoptedInboxKey(input: {
  backendId: string;
  terminalName?: string | undefined;
  recordedBackendId?: string | null | undefined;
  recordedInboxKey?: string | null | undefined;
}): string {
  const recordedInboxKey = input.recordedInboxKey;
  if (
    input.recordedBackendId !== undefined &&
    input.recordedBackendId !== null &&
    input.recordedBackendId === input.backendId &&
    recordedInboxKey !== undefined &&
    recordedInboxKey !== null &&
    recordedInboxKey.length > 0
  ) {
    return recordedInboxKey;
  }
  return coAgentInboxKeyFromTerminal(input);
}

/** The runner that still holds one run's lease, as the operator rules read it. */
export type CoAgentRunClaim = { ownerId: string; expiresAt: number | null };

/**
 * The live lease owner of a run, or `null` while nothing holds it.
 *
 * Claim acquisition already tolerates an expired lease: a runner may take a run
 * whose recorded owner stopped heartbeating. The operator surface reads the
 * same condition through this one predicate, because a runner that crashes
 * mid-node leaves `owner_id` set with an expired `expires_at` and only a clean
 * release clears the columns. An owner recorded without an expiry is still a
 * claim: nothing proves that runner gone. The store re-applies this before it
 * writes, so an expired lease can never be mistaken for a live one in either
 * layer.
 */
export function coAgentRunClaim(
  lease: { ownerId?: unknown; expiresAt?: unknown },
  now: number = Date.now(),
): CoAgentRunClaim | null {
  if (typeof lease.ownerId !== "string" || lease.ownerId.length === 0) return null;
  if (typeof lease.expiresAt !== "number" || !Number.isFinite(lease.expiresAt)) {
    return { ownerId: lease.ownerId, expiresAt: null };
  }
  if (lease.expiresAt <= now) return null;
  return { ownerId: lease.ownerId, expiresAt: lease.expiresAt };
}

/**
 * True when a worker proof was observed before the attempt row's last recorded
 * transition, so it describes an older state than the row it would settle. A
 * replayed probe or a saved shell-history command must never authorise a write.
 */
export function coAgentProofIsStale(observedAt: string, rowUpdatedAt: number): boolean {
  const observed = Date.parse(observedAt);
  if (!Number.isFinite(observed)) return true;
  return observed < rowUpdatedAt;
}

/** One refusal phrase naming the live owner and when its lease ends. */
function describeClaim(claim: CoAgentRunClaim): string {
  return claim.expiresAt === null
    ? `is still claimed by ${claim.ownerId}, whose lease records no expiry`
    : `is still claimed by ${claim.ownerId} until ${new Date(claim.expiresAt).toISOString()}`;
}

/**
 * Both transport scopes the operator recovery evidence must consult. A spawn
 * record is written after the terminal exists, so the child scope alone can be
 * empty while the worker is live; only a complete answer from both scopes
 * proves that no live worker exists.
 */
export const CO_AGENT_RECOVERY_SCOPES = ["children", "co-agents"] as const;

export type CoAgentRecoveryScope = (typeof CO_AGENT_RECOVERY_SCOPES)[number];

/** One terminal the operator observed before retrying a dead attempt. */
export type CoAgentWorkerProofCandidate = {
  backendId: string;
  terminalName: string | null;
  /** Backend-reported state; only `finished` or `killed` is provably gone. */
  state: string;
};

/**
 * Evidence the operator client collected before retrying an attempt. The
 * operator path cannot open the transport state root itself, so the client
 * records this proof and the server re-applies the safety rule to it: no
 * candidate may be live, and no candidate may carry a state that the backend
 * did not prove gone.
 */
export type CoAgentWorkerProof = {
  checkedScopes: CoAgentRecoveryScope[];
  candidates: CoAgentWorkerProofCandidate[];
  observedAt: string;
};

/** True when a backend state proves the terminal can never report again. */
export function isCoAgentTerminalProvablyGone(state: string): boolean {
  return state === "finished" || state === "killed";
}

/**
 * Operator surface for retained, ambiguous, and closed co-agent attempts
 * (HCO-80).
 *
 * These receipts are the read and write contract shared by the server, the
 * public client, and the CLI. They live here with the attempt vocabulary for
 * the same reason: `src/state` is the one Pi-independent module every layer may
 * import, so the safety rule that decides whether an attempt may be closed is
 * written once instead of being re-derived by each caller.
 *
 * The operator surface reads the durable row and writes only safe row state:
 * it marks an attempt `closed` so it stops blocking the run's participant
 * inbox, binds a proven live worker to the named attempt (`adopted`), or
 * settles a proved-dead attempt (`closed`) so the next resume creates a fresh
 * attempt. Killing, interrupting, and spawning stay with the runtime and the
 * terminal backend.
 */

/** Receipt schema for one run's co-agent attempt list. */
export const CO_AGENT_ATTEMPT_LIST_SCHEMA = "pi-workflows.co-agent-attempts.v1" as const;

/** Receipt schema for one operator close of a co-agent attempt. */
export const CO_AGENT_CLOSE_RECEIPT_SCHEMA = "pi-workflows.co-agent-close-receipt.v1" as const;

/** Run statuses an attempt row can be read under. */
export const CO_AGENT_RUN_STATUSES = [
  "running",
  "waiting",
  "completed",
  "failed",
  "timed_out",
  "cancelled",
] as const;

export type CoAgentRunStatus = (typeof CO_AGENT_RUN_STATUSES)[number];

/** True when a run status means the run will not execute another node. */
export function isTerminalCoAgentRunStatus(value: CoAgentRunStatus): boolean {
  return (
    value === "completed" || value === "failed" || value === "timed_out" || value === "cancelled"
  );
}

/** True when `value` is a run status the operator receipt accepts. */
export function isCoAgentRunStatus(value: unknown): value is CoAgentRunStatus {
  return (CO_AGENT_RUN_STATUSES as readonly unknown[]).includes(value);
}

/**
 * One attempt row as the operator sees it. The first block is the durable row;
 * the second is the safety verdict, so a caller never has to re-derive it from
 * the launch status and the run status.
 */
export type CoAgentAttemptSummary = {
  attemptId: string;
  nodeId: string;
  launchStatus: CoAgentAttemptLaunchStatus;
  terminalName: string;
  /** Per-run participant inbox key, used to inspect worker terminals. */
  orchestratorKey: string;
  backendId: string | null;
  reportState: CoAgentAttemptReportState | null;
  /** Persistent role session key shared across attempts, when authored (HCO-110). */
  sessionKey: string | null;
  /** Deterministic Pi session id of this attempt's child worker, when recorded. */
  sessionId: string | null;
  /** Absolute Pi session directory of this attempt's child worker. */
  sessionDir: string | null;
  /** Absolute Pi session file, once the child reported it. */
  sessionFile: string | null;
  /** Metadata-only availability of the recorded session file on this read. */
  sessionFileAvailable: boolean;
  /** Exact Pi resume command for the recorded session file, when known. */
  sessionResumeCommand: string | null;
  reminderCount: number;
  lastReminderAt: string | null;
  error: string | null;
  spawnedAt: string | null;
  updatedAt: string;
  /**
   * The run is terminal and terminal-run cleanup could not settle this attempt,
   * so its row is still open on a recorded worker.
   */
  retained: boolean;
  /** The runtime could not disprove several matching workers, so it adopted none. */
  ambiguous: boolean;
  /** The row is already closed and can no longer block the run inbox. */
  closed: boolean;
  /** An operator close would be recorded. */
  closable: boolean;
  /** Why an operator close is refused; `null` when it is allowed or already closed. */
  closeRefusal: string | null;
};

/**
 * Durable facts one attempt row contributes; the store record and the receipt
 * agree. A row does not carry its run's status, so the list receipt supplies
 * that once for every row instead of asking each caller for a field it would
 * overwrite.
 */
export type CoAgentAttemptRowInput = {
  runId: string;
  attemptId: string;
  nodeId: string;
  launchStatus: CoAgentAttemptLaunchStatus;
  terminalName: string;
  orchestratorKey: string;
  backendId?: string | undefined;
  reportState?: CoAgentAttemptReportState | undefined;
  /** Persistent role session key shared across attempts, when authored (HCO-110). */
  sessionKey?: string | null | undefined;
  /** Child Pi session identity recorded on the row (HCO-99). */
  sessionId?: string | undefined;
  sessionDir?: string | undefined;
  sessionFile?: string | undefined;
  reminderCount: number;
  lastReminderAt?: number | undefined;
  error?: string | undefined;
  spawnedAt?: number | undefined;
  updatedAt: number;
};

/** One row read against the run status and the caller's file availability probe. */
export type CoAgentAttemptSummaryInput = CoAgentAttemptRowInput & {
  runStatus: CoAgentRunStatus;
  /** Derived metadata-only session-file availability; defaults false when absent. */
  sessionFileAvailable?: boolean | undefined;
};

/** One run's co-agent attempts, with the run-inbox consequence of the open ones. */
export type CoAgentAttemptList = {
  schema: typeof CO_AGENT_ATTEMPT_LIST_SCHEMA;
  runId: string;
  runStatus: CoAgentRunStatus;
  /** Non-closed attempt rows; zero means the run inbox is not blocked by a row. */
  openAttemptCount: number;
  /** True when the run is terminal and no open row is left to keep its inbox. */
  purgeUnblocked: boolean;
  attempts: CoAgentAttemptSummary[];
};

/** Receipt for one operator close. */
export type CoAgentCloseReceipt = {
  schema: typeof CO_AGENT_CLOSE_RECEIPT_SCHEMA;
  runId: string;
  nodeId: string;
  attemptId: string;
  /** Launch status the row holds after the call: always `closed`. */
  launchStatus: CoAgentAttemptLaunchStatus;
  /** The row was already closed, so this call wrote nothing. */
  alreadyClosed: boolean;
  /** Reason recorded on the row; `null` when the row was already closed. */
  reason: string | null;
  /** Worker identity, for closing the worker in its own terminal backend. */
  terminalName: string;
  backendId: string | null;
  /**
   * The run's durable participant inbox key. Operator close only reports the
   * key (the operator client uses it to purge that inbox after the last open
   * row is closed); server terminal cleanup and cancellation reconciliation may
   * use it with their lazy-loaded transport.
   */
  orchestratorKey: string;
  openAttemptCount: number;
  purgeUnblocked: boolean;
};

/** Schema of the operator-close output: the server receipt plus the local purge. */
export const CO_AGENT_CLOSE_OUTPUT_SCHEMA = "pi-workflows.co-agent-close-output.v1" as const;

/**
 * Outcome of the inbox purge the operator client runs after a close. `skipped`
 * always carries the reason, because an operator must not read a silent skip as
 * a purge.
 */
export type CoAgentInboxPurgeOutcome =
  | { status: "purged"; inboxKey: string }
  | { status: "skipped"; inboxKey: string | null; reason: string }
  | { status: "failed"; inboxKey: string; error: string };

/** What `pi-workflows co-agent close` prints: the durable receipt then the purge. */
export type CoAgentCloseOutput = {
  schema: typeof CO_AGENT_CLOSE_OUTPUT_SCHEMA;
  receipt: CoAgentCloseReceipt;
  purge: CoAgentInboxPurgeOutcome;
};

/** Receipt schema for one operator adoption of a proven live worker. */
export const CO_AGENT_ADOPT_RECEIPT_SCHEMA = "pi-workflows.co-agent-adopt-receipt.v1" as const;

/** Receipt schema for one explicit operator retry of a dead attempt. */
export const CO_AGENT_RETRY_RECEIPT_SCHEMA = "pi-workflows.co-agent-retry-receipt.v1" as const;

/** Schema of the operator-retry output: the durable receipt plus the local purge. */
export const CO_AGENT_RETRY_OUTPUT_SCHEMA = "pi-workflows.co-agent-retry-output.v1" as const;

/**
 * Receipt for one operator adopt (HCO-95). It names the exact worker that was
 * bound to the attempt and the status the row held before, so the operator can
 * undo nothing blindly and audit what the server accepted.
 */
export type CoAgentAdoptReceipt = {
  schema: typeof CO_AGENT_ADOPT_RECEIPT_SCHEMA;
  runId: string;
  nodeId: string;
  attemptId: string;
  /** Launch status after the call: `adopted` unless the same identity was already bound. */
  launchStatus: CoAgentAttemptLaunchStatus;
  previousLaunchStatus: CoAgentAttemptLaunchStatus;
  /** The row already recorded this exact worker, so this call wrote nothing. */
  alreadyAdopted: boolean;
  terminalName: string;
  backendId: string;
  inboxKey: string;
  /** The operator client observed the terminal in this state; adopt requires `live`. */
  observedState: "live";
  observedAt: string;
  orchestratorKey: string;
  openAttemptCount: number;
  purgeUnblocked: boolean;
};

/**
 * Receipt for one operator retry. The row is settled as `closed`, so the next
 * resume of the node creates a fresh attempt; no worker is spawned or killed
 * here, and the proof records what the operator checked first.
 */
export type CoAgentRetryReceipt = {
  schema: typeof CO_AGENT_RETRY_RECEIPT_SCHEMA;
  runId: string;
  nodeId: string;
  attemptId: string;
  launchStatus: "closed";
  previousLaunchStatus: CoAgentAttemptLaunchStatus;
  /** The row was already closed, so this call wrote nothing. */
  alreadySettled: boolean;
  reason: string | null;
  /**
   * The failure the row recorded before the retry. A retry settles a dead row,
   * so the diagnostic that blocked the node stays readable even when the
   * operator supplied their own reason.
   */
  previousError: string | null;
  terminalName: string;
  backendId: string | null;
  orchestratorKey: string;
  openAttemptCount: number;
  purgeUnblocked: boolean;
  workerProof: CoAgentWorkerProof;
};

/** What `pi-workflows co-agent retry` prints: the durable receipt then the purge. */
export type CoAgentRetryOutput = {
  schema: typeof CO_AGENT_RETRY_OUTPUT_SCHEMA;
  receipt: CoAgentRetryReceipt;
  purge: CoAgentInboxPurgeOutcome;
};

/**
 * Operator adopt rule (HCO-95).
 *
 * Allowed: a `launching`, `ambiguous`, or `closed` row whose stored report is
 * absent and whose named terminal is live and carries this attempt's identity.
 * The operator is choosing the worker the runtime could not disambiguate, so
 * the row records that exact backend id and becomes `adopted`. A `launched` or
 * `adopted` row that already records the observed backend id is a reported
 * no-op: it keeps its launch status, because a confirmed runtime spawn is never
 * relabelled as an operator adoption.
 *
 * Refused: a live run claim, a terminal that is not live, a name that does not
 * match the stored name or attempt hash, an attempt that already holds an
 * accepted report, a confirmed worker other than the observed one, a different
 * worker than one already bound to the row, and a backend id already recorded by
 * another attempt. Every refusal names the conflict; none adopts blindly and
 * none kills or duplicates a worker.
 */
export function coAgentAdoptRefusal(input: {
  runId: string;
  nodeId: string;
  attemptId: string;
  launchStatus: CoAgentAttemptLaunchStatus;
  storedTerminalName: string;
  storedBackendId?: string | null;
  hasReport: boolean;
  observedBackendId: string;
  observedTerminalName: string;
  observedState: string;
  claim?: CoAgentRunClaim | null;
  otherAttemptId?: string | null;
}): string | null {
  const identity = `Co-agent attempt ${input.attemptId} on run ${input.runId} node ${input.nodeId}`;
  if (input.claim !== undefined && input.claim !== null) {
    return (
      `${identity} ${describeClaim(input.claim)}; the operator adopt never overrides a live run claim. ` +
      `Stop that runner, or wait until its lease expires, then repeat the command.`
    );
  }
  if (input.observedState !== "live") {
    return (
      `${identity} cannot adopt backend ${input.observedBackendId}: the terminal reports state ` +
      `${input.observedState || "unknown"}, not live. Inspect it in the terminal backend and close the row instead.`
    );
  }
  if (
    !coAgentTerminalMatchesAttempt(
      {
        runId: input.runId,
        nodeId: input.nodeId,
        attemptId: input.attemptId,
        terminalName: input.storedTerminalName,
      },
      input.observedTerminalName,
    )
  ) {
    return (
      `${identity} cannot adopt backend ${input.observedBackendId} as terminal ` +
      `${input.observedTerminalName || "unknown"}: it does not match the stored terminal ` +
      `${input.storedTerminalName} or attempt hash ${coAgentAttemptHash({
        runId: input.runId,
        nodeId: input.nodeId,
        attemptId: input.attemptId,
        terminalName: input.storedTerminalName,
      })}. Adopting it could bind another run's worker; nothing was written.`
    );
  }
  if (input.hasReport) {
    return (
      `${identity} already holds an accepted report, so there is no worker to adopt. ` +
      `The recorded report is the result; retry the run to give the node a fresh attempt.`
    );
  }
  const storedBackendId =
    input.storedBackendId === undefined || input.storedBackendId === null
      ? null
      : input.storedBackendId;
  const sameRecordedWorker =
    storedBackendId !== null && storedBackendId === input.observedBackendId;
  if (
    (input.launchStatus === "launched" || input.launchStatus === "adopted") &&
    !sameRecordedWorker
  ) {
    return (
      `${identity} already records a confirmed worker as launch status ${input.launchStatus} ` +
      `(backend ${storedBackendId ?? "unknown"}), so it cannot adopt backend ${input.observedBackendId}. ` +
      `Adopt binds only a launching, ambiguous, or closed row that records no live worker; ` +
      `one attempt owns one worker, so nothing was written. Inspect the recorded worker instead, ` +
      `or close it in its terminal backend and close the row first.`
    );
  }
  if (storedBackendId !== null && !sameRecordedWorker) {
    return (
      `${identity} already records backend ${storedBackendId} as launch status ` +
      `${input.launchStatus}. It cannot adopt backend ${input.observedBackendId}: one attempt owns one worker, ` +
      `so rebinding a different identity could duplicate or orphan the recorded worker. Nothing was written.`
    );
  }
  if (input.otherAttemptId !== undefined && input.otherAttemptId !== null) {
    return (
      `${identity} cannot adopt backend ${input.observedBackendId}: attempt ` +
      `${input.otherAttemptId} already records that worker. Cross-attempt adoption could make two runs ` +
      `wait on one terminal, so nothing was written.`
    );
  }
  return null;
}

/**
 * Operator retry rule (HCO-95).
 *
 * A retry settles the dead attempt row; the next resume creates a fresh node
 * attempt and a fresh deterministic worker. It is allowed only for a
 * `launching`, `ambiguous`, or `closed` row on an unclaimed run, with no
 * accepted report, and only when both transport scopes answered and every
 * matching candidate is provably gone. A live, unknown, or unreadable worker
 * refuses instead: the operator must adopt or close that worker first.
 */
export function coAgentRetryRefusal(input: {
  runId: string;
  nodeId: string;
  attemptId: string;
  launchStatus: CoAgentAttemptLaunchStatus;
  hasReport: boolean;
  /** The row's last recorded transition; a proof observed before it is stale. */
  updatedAt?: number;
  claim?: CoAgentRunClaim | null;
  proof: CoAgentWorkerProof;
}): string | null {
  const identity = `Co-agent attempt ${input.attemptId} on run ${input.runId} node ${input.nodeId}`;
  if (input.claim !== undefined && input.claim !== null) {
    return (
      `${identity} ${describeClaim(input.claim)}; the operator retry never overrides a live run claim. ` +
      `Stop that runner, or wait until its lease expires, then repeat the command.`
    );
  }
  if (
    input.updatedAt !== undefined &&
    coAgentProofIsStale(input.proof.observedAt, input.updatedAt)
  ) {
    return (
      `${identity} cannot retry: the worker proof was observed at ${input.proof.observedAt}, before this row was ` +
      `last recorded at ${new Date(input.updatedAt).toISOString()}. A proof older than the row is replayed or stale ` +
      `and does not describe the state it would settle; collect the evidence again. Nothing was written.`
    );
  }
  if (input.hasReport && input.launchStatus !== "closed") {
    return (
      `${identity} already holds an accepted report, so nothing needs a retry. ` +
      `Resume the run to replay that report, or retry the run once it is terminal.`
    );
  }
  if (input.launchStatus === "launched" || input.launchStatus === "adopted") {
    return (
      `${identity} records a confirmed worker (launch status ${input.launchStatus}). ` +
      `Retry only settles a dead row; inspect that worker, adopt it when live, or close it in the terminal backend and close the row first.`
    );
  }
  const scopes = new Set(input.proof.checkedScopes);
  for (const scope of CO_AGENT_RECOVERY_SCOPES) {
    if (!scopes.has(scope)) {
      return (
        `${identity} cannot prove that no live worker exists: the ${scope} scope was not checked. ` +
        `Nothing was written; retry only after both transport scopes answer.`
      );
    }
  }
  for (const candidate of input.proof.candidates) {
    if (candidate.state === "live") {
      return (
        `${identity} cannot retry: terminal ${candidate.terminalName ?? "unknown"} ` +
        `(backend ${candidate.backendId}) is live. Adopt that worker, or close it in the terminal backend first; ` +
        `nothing was written and no worker was killed.`
      );
    }
    if (!isCoAgentTerminalProvablyGone(candidate.state)) {
      return (
        `${identity} cannot retry: terminal ${candidate.terminalName ?? "unknown"} ` +
        `(backend ${candidate.backendId}) reports state ${candidate.state || "unknown"}, which does not prove it is gone. ` +
        `Nothing was written; inspect that terminal in the backend first.`
      );
    }
  }
  return null;
}

/**
 * Operator close rule (HCO-80).
 *
 * Allowed:
 *
 * - the row is already closed: the close is a reported no-op, not a silent one;
 * - the run is terminal: the row is a leftover terminal-run cleanup could not
 *   settle, and no node will read it again;
 * - the row is `ambiguous`: the runtime adopted and killed nothing, so the row
 *   is evidence that only blocks a later attempt.
 *
 * Refused: a row whose launch was confirmed while its run is still executing.
 * That worker may be live and its node may still accept a report into the same
 * attempt, so an operator close would silently disable a working node. The
 * operator must settle the run first; a lost claim or another live writer is
 * refused separately by the store, which never overrides a run claim.
 */
export function coAgentCloseRefusal(input: {
  runId: string;
  nodeId: string;
  attemptId: string;
  runStatus: CoAgentRunStatus;
  launchStatus: CoAgentAttemptLaunchStatus;
  terminalName: string;
  backendId?: string | undefined;
}): string | null {
  if (isTerminalCoAgentRunStatus(input.runStatus)) return null;
  if (input.launchStatus === "ambiguous") return null;
  if (input.launchStatus === "closed") return null;
  return (
    `Co-agent attempt ${input.attemptId} on run ${input.runId} node ${input.nodeId} still belongs to a running workflow ` +
    `(run status ${input.runStatus}, launch status ${input.launchStatus}, terminal ${input.terminalName}, ` +
    `backend ${input.backendId ?? "unknown"}). Closing it would disable a node that may still accept a report. ` +
    `Close that worker in its terminal backend if it is dead, or finish or cancel the run, then close the attempt.`
  );
}

/** Build one attempt summary from the durable row and its run status. */
export function coAgentAttemptSummary(input: CoAgentAttemptSummaryInput): CoAgentAttemptSummary {
  const backendId = input.backendId ?? null;
  const closed = input.launchStatus === "closed";
  const closeRefusal = coAgentCloseRefusal({
    runId: input.runId,
    nodeId: input.nodeId,
    attemptId: input.attemptId,
    runStatus: input.runStatus,
    launchStatus: input.launchStatus,
    terminalName: input.terminalName,
    ...(backendId === null ? {} : { backendId }),
  });
  return {
    attemptId: input.attemptId,
    nodeId: input.nodeId,
    launchStatus: input.launchStatus,
    terminalName: input.terminalName,
    orchestratorKey: input.orchestratorKey,
    backendId,
    reportState: input.reportState ?? null,
    sessionKey: input.sessionKey ?? null,
    sessionId: input.sessionId ?? null,
    sessionDir: input.sessionDir ?? null,
    sessionFile: input.sessionFile ?? null,
    sessionFileAvailable: input.sessionFile !== undefined && input.sessionFileAvailable === true,
    sessionResumeCommand:
      input.sessionFile === undefined ? null : coAgentSessionResumeCommand(input.sessionFile),
    reminderCount: input.reminderCount,
    lastReminderAt: instant(input.lastReminderAt),
    error: input.error ?? null,
    spawnedAt: instant(input.spawnedAt),
    updatedAt: new Date(input.updatedAt).toISOString(),
    retained:
      isTerminalCoAgentRunStatus(input.runStatus) &&
      !closed &&
      !isUnconfirmedWorker(input.launchStatus),
    ambiguous: input.launchStatus === "ambiguous",
    closed,
    closable: !closed && closeRefusal === null,
    closeRefusal,
  };
}

/**
 * Whether the run's participant inbox may be purged: the run is terminal and no
 * open attempt row is left. The list receipt, the close receipt, and the
 * operator purge gate all read this one definition.
 */
export function coAgentPurgeUnblocked(
  runStatus: CoAgentRunStatus,
  openAttemptCount: number,
): boolean {
  return isTerminalCoAgentRunStatus(runStatus) && openAttemptCount === 0;
}

/** Build one run's attempt list receipt. */
export function coAgentAttemptList(input: {
  runId: string;
  runStatus: CoAgentRunStatus;
  attempts: Array<CoAgentAttemptRowInput & { sessionFileAvailable?: boolean | undefined }>;
}): CoAgentAttemptList {
  const attempts = input.attempts.map((attempt) =>
    coAgentAttemptSummary({ ...attempt, runStatus: input.runStatus }),
  );
  const openAttemptCount = attempts.filter((attempt) => !attempt.closed).length;
  return {
    schema: CO_AGENT_ATTEMPT_LIST_SCHEMA,
    runId: input.runId,
    runStatus: input.runStatus,
    openAttemptCount,
    purgeUnblocked: coAgentPurgeUnblocked(input.runStatus, openAttemptCount),
    attempts,
  };
}

/** True when a launch status never recorded a confirmed worker. */
function isUnconfirmedWorker(status: CoAgentAttemptLaunchStatus): boolean {
  return status === "launching" || status === "closed" || status === "ambiguous";
}

function instant(milliseconds: number | undefined): string | null {
  return milliseconds === undefined ? null : new Date(milliseconds).toISOString();
}

/**
 * Client-side receipt checks. The public client validates what the server
 * returns before the CLI renders it, exactly like the run-view check: a
 * renamed or truncated field must fail loudly instead of printing a half-empty
 * attempt that an operator would read as fact.
 */
export function isCoAgentAttemptList(value: unknown, runId?: string): value is CoAgentAttemptList {
  if (!isRecord(value)) return false;
  return (
    value.schema === CO_AGENT_ATTEMPT_LIST_SCHEMA &&
    typeof value.runId === "string" &&
    (runId === undefined || value.runId === runId) &&
    isCoAgentRunStatus(value.runStatus) &&
    isNonNegativeInteger(value.openAttemptCount) &&
    typeof value.purgeUnblocked === "boolean" &&
    Array.isArray(value.attempts) &&
    value.attempts.every(isCoAgentAttemptSummary)
  );
}

/**
 * Validate a close receipt against the request that asked for it. The identity
 * check is not decoration: a well-typed receipt for another run, node, or
 * attempt would print a worker identity the operator did not close.
 */
export function isCoAgentCloseReceipt(
  value: unknown,
  expected: { runId?: string; nodeId?: string; attemptId?: string } = {},
): value is CoAgentCloseReceipt {
  if (!isRecord(value)) return false;
  const identityMatches =
    (expected.runId === undefined || value.runId === expected.runId) &&
    (expected.nodeId === undefined || value.nodeId === expected.nodeId) &&
    (expected.attemptId === undefined || value.attemptId === expected.attemptId);
  return (
    value.schema === CO_AGENT_CLOSE_RECEIPT_SCHEMA &&
    identityMatches &&
    typeof value.runId === "string" &&
    typeof value.nodeId === "string" &&
    typeof value.attemptId === "string" &&
    isCoAgentAttemptLaunchStatus(value.launchStatus) &&
    typeof value.alreadyClosed === "boolean" &&
    (value.reason === null || typeof value.reason === "string") &&
    typeof value.terminalName === "string" &&
    (value.backendId === null || typeof value.backendId === "string") &&
    typeof value.orchestratorKey === "string" &&
    value.orchestratorKey.length > 0 &&
    isNonNegativeInteger(value.openAttemptCount) &&
    typeof value.purgeUnblocked === "boolean"
  );
}

/**
 * Validate an adopt receipt against the request that asked for it. A receipt
 * for another run, node, attempt, or backend would print a worker the operator
 * did not adopt.
 */
export function isCoAgentAdoptReceipt(
  value: unknown,
  expected: {
    runId?: string;
    nodeId?: string;
    attemptId?: string;
    backendId?: string;
  } = {},
): value is CoAgentAdoptReceipt {
  if (!isRecord(value)) return false;
  const identityMatches =
    (expected.runId === undefined || value.runId === expected.runId) &&
    (expected.nodeId === undefined || value.nodeId === expected.nodeId) &&
    (expected.attemptId === undefined || value.attemptId === expected.attemptId) &&
    (expected.backendId === undefined || value.backendId === expected.backendId);
  return (
    value.schema === CO_AGENT_ADOPT_RECEIPT_SCHEMA &&
    identityMatches &&
    typeof value.runId === "string" &&
    typeof value.nodeId === "string" &&
    typeof value.attemptId === "string" &&
    isCoAgentAttemptLaunchStatus(value.launchStatus) &&
    isCoAgentAttemptLaunchStatus(value.previousLaunchStatus) &&
    typeof value.alreadyAdopted === "boolean" &&
    typeof value.terminalName === "string" &&
    typeof value.backendId === "string" &&
    value.backendId.length > 0 &&
    typeof value.inboxKey === "string" &&
    value.inboxKey.length > 0 &&
    value.observedState === "live" &&
    typeof value.observedAt === "string" &&
    typeof value.orchestratorKey === "string" &&
    value.orchestratorKey.length > 0 &&
    isNonNegativeInteger(value.openAttemptCount) &&
    typeof value.purgeUnblocked === "boolean"
  );
}

/** Validate a retry receipt, including the worker proof it was based on. */
export function isCoAgentRetryReceipt(
  value: unknown,
  expected: { runId?: string; nodeId?: string; attemptId?: string } = {},
): value is CoAgentRetryReceipt {
  if (!isRecord(value)) return false;
  const identityMatches =
    (expected.runId === undefined || value.runId === expected.runId) &&
    (expected.nodeId === undefined || value.nodeId === expected.nodeId) &&
    (expected.attemptId === undefined || value.attemptId === expected.attemptId);
  return (
    value.schema === CO_AGENT_RETRY_RECEIPT_SCHEMA &&
    identityMatches &&
    typeof value.runId === "string" &&
    typeof value.nodeId === "string" &&
    typeof value.attemptId === "string" &&
    value.launchStatus === "closed" &&
    isCoAgentAttemptLaunchStatus(value.previousLaunchStatus) &&
    typeof value.alreadySettled === "boolean" &&
    (value.reason === null || typeof value.reason === "string") &&
    (value.previousError === null || typeof value.previousError === "string") &&
    typeof value.terminalName === "string" &&
    (value.backendId === null || typeof value.backendId === "string") &&
    typeof value.orchestratorKey === "string" &&
    value.orchestratorKey.length > 0 &&
    isNonNegativeInteger(value.openAttemptCount) &&
    typeof value.purgeUnblocked === "boolean" &&
    isCoAgentWorkerProof(value.workerProof)
  );
}

/** Validate the transport evidence a retry receipt carries. */
export function isCoAgentWorkerProof(value: unknown): value is CoAgentWorkerProof {
  if (!isRecord(value)) return false;
  return (
    Array.isArray(value.checkedScopes) &&
    value.checkedScopes.every((scope) =>
      (CO_AGENT_RECOVERY_SCOPES as readonly unknown[]).includes(scope),
    ) &&
    typeof value.observedAt === "string" &&
    Array.isArray(value.candidates) &&
    value.candidates.every(isCoAgentWorkerProofCandidate)
  );
}

/** Validate one candidate in the retry proof. */
export function isCoAgentWorkerProofCandidate(
  value: unknown,
): value is CoAgentWorkerProofCandidate {
  if (!isRecord(value)) return false;
  return (
    typeof value.backendId === "string" &&
    value.backendId.length > 0 &&
    (value.terminalName === null || typeof value.terminalName === "string") &&
    typeof value.state === "string"
  );
}

function isCoAgentAttemptSummary(value: unknown): value is CoAgentAttemptSummary {
  if (!isRecord(value)) return false;
  return (
    typeof value.attemptId === "string" &&
    typeof value.nodeId === "string" &&
    isCoAgentAttemptLaunchStatus(value.launchStatus) &&
    typeof value.terminalName === "string" &&
    typeof value.orchestratorKey === "string" &&
    value.orchestratorKey.length > 0 &&
    (value.backendId === null || typeof value.backendId === "string") &&
    (value.reportState === null || isCoAgentAttemptReportState(value.reportState)) &&
    (value.sessionKey === null || typeof value.sessionKey === "string") &&
    (value.sessionId === null || typeof value.sessionId === "string") &&
    (value.sessionDir === null || typeof value.sessionDir === "string") &&
    (value.sessionFile === null || typeof value.sessionFile === "string") &&
    typeof value.sessionFileAvailable === "boolean" &&
    (value.sessionResumeCommand === null || typeof value.sessionResumeCommand === "string") &&
    isNonNegativeInteger(value.reminderCount) &&
    (value.lastReminderAt === null || typeof value.lastReminderAt === "string") &&
    (value.error === null || typeof value.error === "string") &&
    (value.spawnedAt === null || typeof value.spawnedAt === "string") &&
    typeof value.updatedAt === "string" &&
    typeof value.retained === "boolean" &&
    typeof value.ambiguous === "boolean" &&
    typeof value.closed === "boolean" &&
    typeof value.closable === "boolean" &&
    (value.closeRefusal === null || typeof value.closeRefusal === "string")
  );
}

function isNonNegativeInteger(value: unknown): boolean {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
