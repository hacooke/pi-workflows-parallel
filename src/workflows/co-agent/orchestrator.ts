import type { InboxMessage } from "@hacooke/pi-co-agent";
import type { JsonValue } from "../../state/json.js";
import type { CoAgentReportRecord, CoAgentReportResult } from "../store.js";
import type { CoAgentTerminalReportState } from "../types.js";
import type { CoAgentClient } from "./client.js";
import { coAgentOrchestratorKey } from "./naming.js";
import {
  coAgentProgressStatus,
  parseCoAgentReport,
  type CoAgentProgressStatus,
  type CoAgentReportRejectReason,
  type ParsedCoAgentProgressReport,
  type ParsedCoAgentTerminalReport,
} from "./report.js";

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

/** The co-agent report write surface of `WorkflowRunStore`. */
export type CoAgentReportStore = {
  recordCoAgentReport(request: CoAgentTerminalCommitRequest): CoAgentReportResult;
};

/** The first accepted terminal report of one child in this drain batch. */
export type CoAgentAcceptedReport = {
  messageId: string;
  childKey: string;
  report: ParsedCoAgentTerminalReport;
  record: CoAgentReportRecord;
};

/** Everything one drain produced; diagnostic data only, never a result path. */
export type CoAgentDrainResult = {
  /** Messages leased by this drain. */
  received: number;
  /** Message ids acknowledged after their effect committed. */
  acked: string[];
  /** Message ids from a child this run no longer owns (acked and ignored). */
  stale: string[];
  /** Message ids whose body was not a valid report (acked and ignored). */
  malformed: Array<{ messageId: string; reason: CoAgentReportRejectReason }>;
  /** Progress message ids committed, or already committed earlier in-process. */
  progress: string[];
  /** Terminal reports accepted in this batch, one per child. */
  terminals: CoAgentAcceptedReport[];
  /** Message ids ignored because the attempt already has an accepted report. */
  duplicates: string[];
  /** Set when the commits succeeded but the batch ack failed (it redelivers). */
  ackError?: string;
};

/** One worker this run owns, and where its reports are committed. */
export type CoAgentChildBinding = {
  /** Durable inbox key of the child (its spawn handle's `inboxKey`). */
  key: string;
  attemptId: string;
  /** Commit a progress update. Throwing aborts the batch without acking. */
  commitProgress: (update: CoAgentProgressUpdate) => void | Promise<void>;
  /** Commit the first accepted terminal report of this attempt. */
  commitTerminal: (request: CoAgentTerminalCommitRequest) => CoAgentReportResult;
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
}): CoAgentChildBinding {
  return {
    key: options.key,
    attemptId: options.attemptId,
    commitProgress: options.commitProgress,
    commitTerminal: (request) => options.store.recordCoAgentReport(request),
  };
}

/** Per-run inbox orchestration for the co-agent node runtime. */
export class CoAgentOrchestrator {
  /** Durable participant key shared by every worker of this run. */
  readonly key: string;
  private readonly client: CoAgentClient;
  private readonly children = new Map<string, CoAgentChildBinding>();
  private readonly handledProgress = new Set<string>();

  constructor(options: CoAgentOrchestratorOptions) {
    this.client = options.client;
    this.key = coAgentOrchestratorKey(options.runId);
  }

  /** Register a worker whose reports this run consumes. */
  registerChild(binding: CoAgentChildBinding): void {
    this.children.set(binding.key, binding);
  }

  /** Stop consuming a worker's reports; its mail becomes stale and is acked. */
  releaseChild(key: string): boolean {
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
    const result = await this.client.ensureInbox(this.key);
    if (!result.ok) {
      throw new CoAgentInboxError(this.key, `ensure inbox failed: ${result.error}`);
    }
    return result.value.key;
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
      duplicates: [],
    };
    const ackIds: string[] = [];
    for (const message of received) {
      if (message.type === "control") {
        // Read receipts are transport noise: ack silently, never a report.
        ackIds.push(message.id);
        continue;
      }
      const binding = this.route(message);
      if (binding === undefined) {
        // A closed or superseded attempt: record the diagnostic, then ack so
        // the inbox cannot grow forever.
        result.stale.push(message.id);
        ackIds.push(message.id);
        continue;
      }
      const parsed = parseCoAgentReport(message.body);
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
      const commit = binding.commitTerminal({
        attemptId: binding.attemptId,
        reportId: message.id,
        state: parsed.report.state,
        message: parsed.report.message,
        ...(parsed.report.data === undefined ? {} : { data: parsed.report.data }),
      });
      if (commit.accepted) {
        result.terminals.push({
          messageId: message.id,
          childKey: binding.key,
          report: parsed.report,
          record: commit.report,
        });
      } else {
        result.duplicates.push(message.id);
      }
      ackIds.push(message.id);
    }

    const ack = await this.client.ack(this.key, ackIds);
    if (ack.ok) result.acked = ackIds;
    else result.ackError = ack.error;
    return result;
  }

  private async receive(): Promise<InboxMessage[]> {
    const result = await this.client.receive(this.key);
    if (!result.ok) {
      throw new CoAgentInboxError(this.key, `receive failed: ${result.error}`);
    }
    return result.value;
  }

  /** Route by task id first (the child's own key), then by the sender key. */
  private route(message: InboxMessage): CoAgentChildBinding | undefined {
    const candidate = message.taskId ?? message.fromKey;
    return candidate === undefined ? undefined : this.children.get(candidate);
  }
}
