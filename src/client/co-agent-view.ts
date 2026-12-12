/**
 * Projection of a co-agent node attempt for the widget and the bounded session
 * view (HCO-71).
 *
 * The projection has no state of its own. Every field comes from one of the
 * three durable records the runtime already writes:
 *
 * - the `co_agent_attempts` row: terminal name, launch status, accepted report,
 *   reminder count and time;
 * - the node's latest `progress` update: the worker's node status, and the
 *   forward-ready `agentStatus`/`turn` fields no publisher sets yet;
 * - the run result: whether the node settled while its attempt row stayed open
 *   on a recorded worker, which means the worker was retained.
 *
 * Terminal text is never read, and no viewer-only copy of the state exists, so a
 * resumed run and the widget always agree with the durable rows.
 */
import {
  coAgentDisplayLabel,
  type CoAgentAttemptLaunchStatus,
  type CoAgentAttemptReportState,
} from "../state/co-agent.js";

/** Durable launch status of one co-agent attempt, as stored on its row. */
export type CoAgentLaunchStatus = CoAgentAttemptLaunchStatus;

/** Terminal report state recorded on the attempt row. */
export type CoAgentReportState = CoAgentAttemptReportState;

/**
 * Worker state the viewer shows. An accepted report decides it first; a durable
 * `closed`/`ambiguous` launch status next; otherwise the latest published
 * progress status does, and a node with no attempt row is `pending`.
 */
export type CoAgentWorkerState =
  | "pending"
  | "running"
  | "blocked"
  | "waiting"
  | "completed"
  | "failed"
  | "aborted"
  | "cancelled"
  | "closed"
  | "ambiguous";

/**
 * Worker facts the runtime publishes in its `progress` update.
 *
 * `status` is the single mapping source: the runtime projects it from the
 * worker's report state (`coAgentProgressStatus`), so the viewer reads it as-is
 * and never re-derives it from a phase.
 *
 * `agentStatus` and `turn` are forward-ready and deferred. `PROGRESS_FIELDS` in
 * `src/workflows/updates.ts` rejects both, and the runtime's progress write never
 * sets them, so a durable row cannot carry them yet and the projection always
 * reads `null`. They stay in the shape so a later publisher does not change this
 * contract; nothing here may claim the widget shows backend agent status today.
 */
export type CoAgentProgressFacts = {
  /** Node status the runtime projected from the worker's report state. */
  status?: "running" | "blocked" | "waiting";
  /** Backend agent status. Deferred: no publisher exists (see the type comment). */
  agentStatus?: string;
  /** Worker turn number. Deferred: no publisher exists (see the type comment). */
  turn?: number;
};

/** Accepted terminal report recorded on the attempt row. */
export type CoAgentReportFacts = {
  state: CoAgentReportState;
  /** Report body; `null` when the stored payload is missing or unreadable. */
  message: string | null;
  reportedAt: number;
};

/** Immutable facts one attempt row contributes to the view. */
export type CoAgentAttemptFacts = {
  terminalName: string;
  launchStatus: CoAgentLaunchStatus;
  report?: CoAgentReportFacts;
  reminderCount: number;
  lastReminderAt?: number;
};

/**
 * One co-agent node as the viewer shows it. `null` everywhere a durable record
 * has nothing to say keeps the projection honest: an absent attempt row is
 * `pending`, not a guessed worker.
 */
export type CoAgentNodeView = {
  /** Display label: authored role, then node id, then a neutral default. */
  role: string;
  terminalName: string | null;
  workerState: CoAgentWorkerState;
  agentStatus: string | null;
  turn: number | null;
  /** Latest accepted terminal report, when the attempt recorded one. */
  report: { state: CoAgentReportState; message: string | null; at: string } | null;
  /** Bounded missing-report reminders, when any were sent. */
  reminders: { count: number; lastAt: string | null } | null;
  launchStatus: CoAgentLaunchStatus | null;
  /** The node settled while its attempt row stayed open on a recorded worker. */
  retained: boolean;
};

export type CoAgentNodeViewInput = {
  /** Authored role from the definition snapshot. */
  role?: string | undefined;
  /** Node id, used as the display label when no role was authored. */
  nodeId?: string | undefined;
  /** Latest attempt row for the node, closed ones included. */
  attempt?: CoAgentAttemptFacts | undefined;
  /** Latest progress update the attempt published. */
  progress?: CoAgentProgressFacts | undefined;
  /** Whether the run recorded a result for the node. */
  settled?: boolean | undefined;
};

/**
 * Build one node's co-agent view. A node with no attempt row renders `pending`;
 * an accepted terminal report wins over everything, a durable `closed` or
 * `ambiguous` launch status wins over progress because it ends the attempt, and
 * otherwise the newest progress status wins over the launch status.
 */
export function coAgentNodeView(input: CoAgentNodeViewInput): CoAgentNodeView {
  const { role, nodeId, attempt, progress, settled } = input;
  return {
    role: coAgentDisplayLabel(role, nodeId),
    terminalName: attempt?.terminalName ?? null,
    workerState: workerStateOf(attempt, progress),
    agentStatus: progress?.agentStatus ?? null,
    turn: progress?.turn ?? null,
    report:
      attempt?.report === undefined
        ? null
        : {
            state: attempt.report.state,
            message: attempt.report.message,
            at: instant(attempt.report.reportedAt),
          },
    reminders:
      attempt === undefined || attempt.reminderCount <= 0
        ? null
        : {
            count: attempt.reminderCount,
            lastAt: attempt.lastReminderAt === undefined ? null : instant(attempt.lastReminderAt),
          },
    launchStatus: attempt?.launchStatus ?? null,
    retained: retainedOf(attempt, settled),
  };
}

/**
 * Read the co-agent worker facts out of one `progress` update payload. Anything
 * the runtime did not publish, or published with the wrong type, stays unknown:
 * the viewer never invents a status, a turn, or an agent status.
 */
export function coAgentProgressFacts(data: unknown): CoAgentProgressFacts | undefined {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  const record = data as Record<string, unknown>;
  const facts: CoAgentProgressFacts = {};
  if (isProgressStatus(record.status)) facts.status = record.status;
  if (typeof record.agentStatus === "string" && record.agentStatus.length > 0) {
    facts.agentStatus = record.agentStatus;
  }
  if (typeof record.turn === "number" && Number.isInteger(record.turn) && record.turn >= 0) {
    facts.turn = record.turn;
  }
  return Object.keys(facts).length === 0 ? undefined : facts;
}

function workerStateOf(
  attempt: CoAgentAttemptFacts | undefined,
  progress: CoAgentProgressFacts | undefined,
): CoAgentWorkerState {
  // The first accepted terminal report is the newest durable fact about the node.
  if (attempt?.report !== undefined) return attempt.report.state;
  // A closed or ambiguous launch ends the attempt: `stop()` closes the row after
  // the last progress commit, so any progress left behind is stale by
  // construction and must not reopen the worker.
  if (attempt?.launchStatus === "closed" || attempt?.launchStatus === "ambiguous") {
    return attempt.launchStatus;
  }
  // A live attempt: the runtime publishes the node status in the same progress row.
  if (progress?.status !== undefined) return progress.status;
  if (attempt === undefined) return "pending";
  if (attempt.launchStatus === "launched" || attempt.launchStatus === "adopted") return "running";
  return "pending";
}

/**
 * A settled node kept its worker only when its attempt row stayed open on a
 * recorded worker. An open `launching` or `ambiguous` row records no confirmed
 * worker, so it never claims one was retained.
 */
function retainedOf(
  attempt: CoAgentAttemptFacts | undefined,
  settled: boolean | undefined,
): boolean {
  if (settled !== true || attempt === undefined) return false;
  return attempt.launchStatus === "launched" || attempt.launchStatus === "adopted";
}

function isProgressStatus(value: unknown): value is "running" | "blocked" | "waiting" {
  return value === "running" || value === "blocked" || value === "waiting";
}

function instant(milliseconds: number): string {
  return new Date(milliseconds).toISOString();
}
