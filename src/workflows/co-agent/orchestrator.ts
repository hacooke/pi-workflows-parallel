import type { InboxMessage } from "@hacooke/pi-co-agent";
import type { JsonValue } from "../../state/json.js";
import type { CoAgentReportRecord, CoAgentReportResult } from "../store.js";
import type { CoAgentTerminalReportState } from "../types.js";
import type { CoAgentClient } from "./client.js";
import { coAgentOrchestratorKey } from "./naming.js";
import {
  coAgentProgressStatus,
  parseCoAgentReport,
  parseCoAgentReportBody,
  type CoAgentProgressStatus,
  type CoAgentReportParseResult,
  type CoAgentReportRejectReason,
  type ParsedCoAgentProgressReport,
  type ParsedCoAgentTerminalReport,
} from "./report.js";
import { parseCoAgentSessionIdentity, type CoAgentSessionIdentityReport } from "./session.js";

/**
 * Per-run orchestrator inbox: the durable report channel between a workflow
 * runner and the workers it spawned.
 *
 * One inbox per run (`pi-workflows-run-<runId>`), not per attempt: a resumed
 * run reuses the key, so a report from an adopted worker is found without a
 * cross-attempt map, and parallel co-agent nodes stay distinguishable by the
 * message `taskId` (the child's own inbox key).
 *
 * Ordering is mandatory: drain → commit → ack. A commit failure (for example
 * `ClaimLostError`) leaves the whole batch unacked, so the lease expires and
 * the next runner redelivers it. Both progress and terminal writes are
 * idempotent: progress by message id, terminal by the store's first-report-wins
 * record.
 */

/** A committed progress update; `idempotencyKey` is the inbox message id. */
export type CoAgentProgressUpdate = {
  idempotencyKey: string;
  childKey: string;
  status: CoAgentProgressStatus;
  report: ParsedCoAgentProgressReport;
};

/** Store request for the first accepted terminal report of one attempt. */
export type CoAgentTerminalCommitRequest = {
  attemptId: string;
  reportId: string;
  state: CoAgentTerminalReportState;
  message: string;
  data?: JsonValue;
};

/**
 * The co-agent report write surface of `WorkflowRunStore`. A runner-backed
 * store answers through the runner protocol, so a commit may be asynchronous;
 * the orchestrator awaits it before acking.
 */
export type CoAgentReportStore = {
  recordCoAgentReport(
    request: CoAgentTerminalCommitRequest,
  ): CoAgentReportResult | Promise<CoAgentReportResult>;
};

/** The first accepted terminal report of one child in this drain batch. */
export type CoAgentAcceptedReport = {
  messageId: string;
  childKey: string;
  report: ParsedCoAgentTerminalReport;
  record: CoAgentReportRecord;
};

/** Why a message was acknowledged without committing anything. */
export type CoAgentStaleReason =
  | "unknown-child"
  | "released"
  | "attempt-closed"
  | "already-reported";

/** A child state that must reject every later write. */
export type CoAgentSettledReason = Extract<
  CoAgentStaleReason,
  "attempt-closed" | "already-reported"
>;

/**
 * One acknowledged and ignored message. The ids alone are not enough for the
 * runner to emit the plan's diagnostic event, so the child and the reason
 * travel with it.
 */
export type CoAgentStaleMessage = {
  messageId: string;
  /** Child the run no longer owns, when the sender is known at all. */
  childKey?: string;
  taskId?: string;
  fromKey?: string;
  reason: CoAgentStaleReason;
};

/** Everything one drain produced; diagnostic data only, never a result path. */
export type CoAgentDrainResult = {
  /** Messages leased by this drain. */
  received: number;
  /** Message ids acknowledged after their effect committed. */
  acked: string[];
  /** Messages acked and ignored because the child is gone or already settled. */
  stale: CoAgentStaleMessage[];
  /** Message ids whose body was not a valid report (acked and ignored). */
  malformed: Array<{ messageId: string; reason: CoAgentReportRejectReason }>;
  /** Progress message ids committed, or already committed earlier in-process. */
  progress: string[];
  /** Terminal reports accepted in this batch, one per child. */
  terminals: CoAgentAcceptedReport[];
  /** Session identity message ids committed to their attempt rows (HCO-99). */
  identities: string[];
  /**
   * Terminal reports whose data the child's validator rejected. Nothing was
   * committed; the message is acked so it cannot redeliver, and the runner
   * fails the node with `error`.
   */
  rejected: CoAgentRejectedReport[];
  /**
   * Terminal report ids ignored because the child already had an accepted
   * report. A closed attempt is not a duplicate: it reaches `stale` with
   * `reason: "attempt-closed"`.
   */
  duplicates: string[];
  /** Set when the commits succeeded but the batch ack failed (it redelivers). */
  ackError?: string;
};

/** One terminal report whose data the validator rejected before any commit. */
export type CoAgentRejectedReport = {
  messageId: string;
  childKey: string;
  /** Validator message; the runner turns it into the node failure. */
  error: string;
};

/** One worker this run owns, and where its reports are committed. */
export type CoAgentChildBinding = {
  /** Durable inbox key of the child (its spawn handle's `inboxKey`). */
  key: string;
  attemptId: string;
  /** Commit a progress update. Throwing aborts the batch without acking. */
  commitProgress: (update: CoAgentProgressUpdate) => void | Promise<void>;
  /** Commit the first accepted terminal report of this attempt. */
  commitTerminal: (
    request: CoAgentTerminalCommitRequest,
  ) => CoAgentReportResult | Promise<CoAgentReportResult>;
  /**
   * Commit the child Pi session identity this worker reported once its session
   * existed (HCO-99). Omitted by a binding that records no session identity, in
   * which case the report is acknowledged and ignored.
   */
  commitIdentity?: (identity: CoAgentSessionIdentityReport) => void | Promise<void>;
  /**
   * Validate and transform a `completed` report's data **before** the terminal
   * commit and ack. This is the ordering the workflow contract requires: a
   * report the node validator rejects must never be durably accepted. Throwing
   * rejects the report: nothing is committed, the message is acked so it cannot
   * redeliver, and the rejection reaches `CoAgentDrainResult.rejected`. The
   * returned value is what the store records as the accepted report data.
   * Omitted for children with no validator.
   */
  prepareTerminal?: (data: JsonValue | undefined) => unknown | Promise<unknown>;
  /**
   * Durable read of the attempt's settled state, consulted once per drain
   * before any commit. Required: `commitProgress` has no settled result of its
   * own, so only this read can stop a resumed runner from committing progress
   * for an attempt that already reported or was closed. It must return the
   * store's `"already-reported"` / `"attempt-closed"` state, or `undefined` when
   * the attempt can still accept writes. A runner-backed store answers through
   * the runner protocol, so the read may be asynchronous.
   */
  settledReason: () => CoAgentSettledReason | undefined | Promise<CoAgentSettledReason | undefined>;
};

export type CoAgentOrchestratorOptions = {
  client: CoAgentClient;
  runId: string;
};

/** A drain or inbox call failed; the runner decides whether to retry. */
export class CoAgentInboxError extends Error {
  override readonly name = "CoAgentInboxError";

  constructor(
    readonly inboxKey: string,
    message: string,
  ) {
    super(message);
  }
}

/** Build a child binding that commits reports into a `WorkflowRunStore`. */
export function coAgentChildBinding(options: {
  key: string;
  attemptId: string;
  store: CoAgentReportStore;
  commitProgress: (update: CoAgentProgressUpdate) => void | Promise<void>;
  prepareTerminal?: (data: JsonValue | undefined) => unknown | Promise<unknown>;
  commitIdentity?: (identity: CoAgentSessionIdentityReport) => void | Promise<void>;
  settledReason: () => CoAgentSettledReason | undefined | Promise<CoAgentSettledReason | undefined>;
}): CoAgentChildBinding {
  return {
    key: options.key,
    attemptId: options.attemptId,
    commitProgress: options.commitProgress,
    commitTerminal: (request) => options.store.recordCoAgentReport(request),
    ...(options.prepareTerminal === undefined ? {} : { prepareTerminal: options.prepareTerminal }),
    ...(options.commitIdentity === undefined ? {} : { commitIdentity: options.commitIdentity }),
    settledReason: options.settledReason,
  };
}

/** Per-run inbox orchestration for the co-agent node runtime. */
export class CoAgentOrchestrator {
  private readonly client: CoAgentClient;
  private readonly children = new Map<string, CoAgentChildBinding>();
  private readonly released = new Set<string>();
  /**
   * Children whose attempt can no longer accept a write. Once a terminal report
   * is accepted (or the store reports the attempt closed) every later message
   * from that child is acked stale instead of committed, in this batch and for
   * the rest of the process.
   */
  private readonly settled = new Map<string, CoAgentSettledReason>();
  /**
   * Write-saving cache, not the duplicate guarantee: the store is idempotent by
   * message id, so a redelivery after a lost ack is a no-op either way.
   */
  private readonly handledProgress = new Set<string>();
  /**
   * Session identities that arrived before their child was registered, keyed by
   * the child's inbox key. Bounded by the run's worker count: one entry per
   * child, cleared as soon as the runtime registers it.
   */
  private readonly pendingIdentities = new Map<string, CoAgentSessionIdentityReport>();
  /** Session directory of this run's children; `undefined` disables buffering. */
  private sessionDir: string | undefined;
  private keyValue: string;

  constructor(options: CoAgentOrchestratorOptions) {
    this.client = options.client;
    this.keyValue = coAgentOrchestratorKey(options.runId);
  }

  /** Durable participant key shared by every worker of this run. */
  get key(): string {
    return this.keyValue;
  }

  /**
   * Register a worker whose reports this run consumes. Registration declares
   * the child writable again, so it clears the settled and released caches: a
   * re-registered key (a retried attempt, or a child re-adopted after resume)
   * must not keep rejecting its writes through the previous binding's state.
   */
  registerChild(binding: CoAgentChildBinding): void {
    this.settled.delete(binding.key);
    this.released.delete(binding.key);
    this.children.set(binding.key, binding);
  }

  /**
   * Declare the session directory every child of this run reports under
   * (HCO-99). Set before the first spawn, so an identity that arrives before its
   * worker is registered can be recognised as this run's and held.
   */
  setSessionDir(dir: string): void {
    this.sessionDir = dir;
  }

  /**
   * Commit identities that arrived before their child was registered. The
   * runtime calls this once after registration; a binding that records no
   * identity drops its held entry instead of keeping it forever.
   */
  async settlePendingIdentities(): Promise<void> {
    if (this.pendingIdentities.size === 0) return;
    // Deleting the current entry while iterating a Map is defined, so no copy.
    for (const [key, identity] of this.pendingIdentities) {
      const binding = this.children.get(key);
      if (binding === undefined) continue;
      this.pendingIdentities.delete(key);
      await binding.commitIdentity?.(identity);
    }
  }

  /** Stop consuming a worker's reports; its mail becomes stale and is acked. */
  releaseChild(key: string): boolean {
    this.released.add(key);
    return this.children.delete(key);
  }

  /** Whether this run currently owns `key`. */
  ownsChild(key: string): boolean {
    return this.children.has(key);
  }

  /** Inbox keys this run currently owns, in registration order. */
  childKeys(): string[] {
    return [...this.children.keys()];
  }

  /**
   * Create the run inbox. Call before spawning, so a child's first report can
   * never race the mailbox creation.
   */
  async ensureInbox(): Promise<string> {
    const requested = this.keyValue;
    const result = await this.client.ensureInbox(requested);
    if (!result.ok) {
      throw new CoAgentInboxError(requested, `ensure inbox failed: ${result.error}`);
    }
    // pi-co-agent owns inbox-key sanitisation, so its key is authoritative:
    // adopting it keeps receive/ack on the real mailbox if the rules change.
    this.keyValue = result.value.key;
    return this.keyValue;
  }

  /**
   * Drain, commit, then ack the run inbox. Returns after the ack attempt;
   * a commit failure propagates without acking any message in the batch.
   */
  async drain(): Promise<CoAgentDrainResult> {
    const received = await this.receive();
    const result: CoAgentDrainResult = {
      received: received.length,
      acked: [],
      stale: [],
      malformed: [],
      progress: [],
      terminals: [],
      identities: [],
      rejected: [],
      duplicates: [],
    };
    const ackIds: string[] = [];
    /** Children whose durable settled check already ran in this batch. */
    const checked = new Set<string>();
    for (const message of received) {
      if (message.type === "control") {
        // A control body is a read receipt or a session identity report. Only a
        // body that declares the identity schema is inspected; everything else
        // stays transport noise and is acked silently, never a report.
        const identity = parseCoAgentSessionIdentity(message.body);
        if (identity.kind === "other") {
          ackIds.push(message.id);
          continue;
        }
        if (identity.kind === "invalid") {
          result.malformed.push({ messageId: message.id, reason: "invalid-session-identity" });
          ackIds.push(message.id);
          continue;
        }
        const identityRoute = this.route(message);
        if (!("binding" in identityRoute)) {
          const candidate = message.taskId ?? message.fromKey;
          // A child can report its session before the runtime finishes
          // registering it. That identity names this run's session directory, so
          // hold it for the registration instead of recording it as lost; the
          // message is acknowledged either way so the inbox cannot grow.
          if (
            identityRoute.reason === "unknown-child" &&
            candidate !== undefined &&
            this.sessionDir !== undefined &&
            identity.identity.sessionDir === this.sessionDir
          ) {
            this.pendingIdentities.set(candidate, identity.identity);
          } else {
            result.stale.push(staleMessage(message, identityRoute.reason));
          }
          ackIds.push(message.id);
          continue;
        }
        const identityBinding = identityRoute.binding;
        const identitySettled = await this.settledReason(identityBinding, checked);
        if (identitySettled !== undefined) {
          result.stale.push(staleMessage(message, identitySettled, identityBinding.key));
          ackIds.push(message.id);
          continue;
        }
        // Commit before the ack, exactly like a report: a failed write leaves
        // the message leased so the next drain records it.
        await identityBinding.commitIdentity?.(identity.identity);
        result.identities.push(message.id);
        ackIds.push(message.id);
        continue;
      }
      const route = this.route(message);
      if (!("binding" in route)) {
        // A closed, released, or superseded attempt: record the diagnostic,
        // then ack so the inbox cannot grow forever.
        result.stale.push(staleMessage(message, route.reason));
        ackIds.push(message.id);
        continue;
      }
      const binding = route.binding;
      const settled = await this.settledReason(binding, checked);
      if (settled !== undefined) {
        // The store already holds this attempt's terminal answer: a later
        // terminal is a duplicate, anything else is stale progress.
        if (settled === "already-reported" && message.type === "report") {
          result.duplicates.push(message.id);
        } else {
          result.stale.push(staleMessage(message, settled, binding.key));
        }
        ackIds.push(message.id);
        continue;
      }
      const parsed = parseBody(message);
      if (!parsed.ok) {
        result.malformed.push({ messageId: message.id, reason: parsed.reason });
        ackIds.push(message.id);
        continue;
      }
      if (parsed.kind === "progress") {
        if (!this.handledProgress.has(message.id)) {
          await binding.commitProgress({
            idempotencyKey: message.id,
            childKey: binding.key,
            status: coAgentProgressStatus(parsed.report.state),
            report: parsed.report,
          });
          this.handledProgress.add(message.id);
        }
        result.progress.push(message.id);
        ackIds.push(message.id);
        continue;
      }
      // Validate before the commit: a report the node validator rejects must
      // never become the durable accepted report. The message is still acked,
      // so a bad report cannot redeliver forever; the runner fails the node.
      let data: JsonValue | undefined = parsed.report.data;
      if (binding.prepareTerminal !== undefined && parsed.report.state === "completed") {
        try {
          const prepared = await binding.prepareTerminal(data);
          data = prepared === undefined ? undefined : (prepared as JsonValue);
        } catch (error) {
          result.rejected.push({
            messageId: message.id,
            childKey: binding.key,
            error: error instanceof Error ? error.message : String(error),
          });
          ackIds.push(message.id);
          continue;
        }
      }
      const commit = await binding.commitTerminal({
        attemptId: binding.attemptId,
        reportId: message.id,
        state: parsed.report.state,
        message: parsed.report.message,
        ...(data === undefined ? {} : { data }),
      });
      if (commit.accepted) {
        this.settled.set(binding.key, "already-reported");
        result.terminals.push({
          messageId: message.id,
          childKey: binding.key,
          report: parsed.report,
          record: commit.report,
        });
      } else if (commit.reason === "duplicate") {
        this.settled.set(binding.key, "already-reported");
        result.duplicates.push(message.id);
      } else {
        this.settled.set(binding.key, "attempt-closed");
        result.stale.push(staleMessage(message, "attempt-closed", binding.key));
      }
      ackIds.push(message.id);
    }

    const ack = await this.client.ack(this.key, ackIds);
    if (ack.ok) result.acked = ackIds;
    else result.ackError = ack.error;
    return result;
  }

  /**
   * Durable settled state of a child, cached in memory for the process and read
   * at most once per batch. This is what makes a resumed runner reject progress
   * for an attempt whose report another runner already accepted.
   */
  private async settledReason(
    binding: CoAgentChildBinding,
    checked: Set<string>,
  ): Promise<CoAgentSettledReason | undefined> {
    const known = this.settled.get(binding.key);
    if (known !== undefined) return known;
    if (checked.has(binding.key)) return undefined;
    checked.add(binding.key);
    const reason = await binding.settledReason();
    if (reason !== undefined) this.settled.set(binding.key, reason);
    return reason;
  }

  private async receive(): Promise<InboxMessage[]> {
    const result = await this.client.receive(this.key);
    if (!result.ok) {
      throw new CoAgentInboxError(this.key, `receive failed: ${result.error}`);
    }
    return result.value;
  }

  /**
   * Route by task id first (the child's own key), then by the sender key. A
   * miss is reported as the reason the message is stale.
   */
  private route(
    message: InboxMessage,
  ): { binding: CoAgentChildBinding } | { reason: "unknown-child" | "released" } {
    const candidate = message.taskId ?? message.fromKey;
    const binding = candidate === undefined ? undefined : this.children.get(candidate);
    if (binding !== undefined) return { binding };
    return {
      reason:
        candidate !== undefined && this.released.has(candidate) ? "released" : "unknown-child",
    };
  }
}

/** Parse one message body. Plain-text fallback is for `report` only; a
 * `steer` must be a schema report and otherwise rejects as unsupported-text. */
function parseBody(message: InboxMessage): CoAgentReportParseResult {
  if (message.type === "report" || message.type === "steer") {
    return parseCoAgentReportBody(message.type, message.body);
  }
  return parseCoAgentReport(message.body);
}

function staleMessage(
  message: InboxMessage,
  reason: CoAgentStaleReason,
  childKey?: string,
): CoAgentStaleMessage {
  return {
    messageId: message.id,
    ...(childKey === undefined ? {} : { childKey }),
    ...(message.taskId === undefined ? {} : { taskId: message.taskId }),
    ...(message.fromKey === undefined ? {} : { fromKey: message.fromKey }),
    reason,
  };
}
