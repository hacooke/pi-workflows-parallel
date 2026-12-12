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
 * The operator surface never controls a worker. It reads the durable row and,
 * when it is safe, marks that row `closed` so the run's participant inbox is no
 * longer blocked by it. Killing, interrupting, or adopting a worker stays with
 * the runtime and the terminal backend.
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
  backendId: string | null;
  reportState: CoAgentAttemptReportState | null;
  reminderCount: number;
  lastReminderAt: string | null;
  error: string | null;
  spawnedAt: string | null;
  updatedAt: string;
  /** The run is terminal and left this attempt open on a recorded worker. */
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
  backendId?: string | undefined;
  reportState?: CoAgentAttemptReportState | undefined;
  reminderCount: number;
  lastReminderAt?: number | undefined;
  error?: string | undefined;
  spawnedAt?: number | undefined;
  updatedAt: number;
};

/** One row read against the run status the caller resolved. */
export type CoAgentAttemptSummaryInput = CoAgentAttemptRowInput & {
  runStatus: CoAgentRunStatus;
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
   * The run's durable participant inbox key. The server never opens the
   * transport state root, so it only reports the key; the operator client uses
   * it to purge that inbox after the last open row is closed.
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

/**
 * Operator close rule (HCO-80).
 *
 * Allowed:
 *
 * - the row is already closed: the close is a reported no-op, not a silent one;
 * - the run is terminal: the row is a retained worker or a leftover of a
 *   settled node, and no node will read it again;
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
    backendId,
    reportState: input.reportState ?? null,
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
  attempts: CoAgentAttemptRowInput[];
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

function isCoAgentAttemptSummary(value: unknown): value is CoAgentAttemptSummary {
  if (!isRecord(value)) return false;
  return (
    typeof value.attemptId === "string" &&
    typeof value.nodeId === "string" &&
    isCoAgentAttemptLaunchStatus(value.launchStatus) &&
    typeof value.terminalName === "string" &&
    (value.backendId === null || typeof value.backendId === "string") &&
    (value.reportState === null || isCoAgentAttemptReportState(value.reportState)) &&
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
