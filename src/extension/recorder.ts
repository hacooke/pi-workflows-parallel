import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  SESSION_BINDING_SCHEMA,
  SESSION_CAPTURE_SCHEMA,
  SESSION_EVENT_MAX_BYTES,
  SESSION_EVENT_SCHEMA,
  encodeSessionSegmentKey,
} from "../workflows/store.js";
import type {
  AgentStepContract,
  ConversationRange,
  WorkflowSessionBinding,
  WorkflowSessionCapture,
  WorkflowSessionCaptureFailure,
  WorkflowSessionEntryEnvelope,
  WorkflowSessionEventRecord,
  WorkflowSessionOwner,
  WorkflowSessionSegmentRef,
} from "../workflows/types.js";
import {
  claimRecordedEntry,
  SessionEventShaper,
  type PendingMessageFinished,
  type ShapedSessionEvent,
} from "./session-event-shaper.js";
import type {
  MessageEndEventLike,
  MessageStartEventLike,
  MessageUpdateEventLike,
  ToolExecutionEndEventLike,
  ToolExecutionStartEventLike,
  ToolExecutionUpdateEventLike,
  TurnEndEventLike,
  TurnStartEventLike,
} from "./session-events.js";

const FLUSH_INTERVAL_MS = 25;
const FINISH_TURN_TIMEOUT_MS = 30_000;
const FLUSH_MAX_RECORDS = 256;
const FLUSH_MAX_BYTES = 256 * 1024;
const QUEUE_MAX_RECORDS = 8_192;
const QUEUE_MAX_BYTES = 16 * 1024 * 1024;

type OwnerEpoch = { owner: WorkflowSessionOwner; afterEntryId: string | null };
type QueuedEvent = { record: WorkflowSessionEventRecord; bytes: number };
type RecordedEntry = { id: string; entry: Record<string, unknown>; claimed: boolean };

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function workflowMessageIdOfEntry(entry: Record<string, unknown>): string | undefined {
  const details = entry.details;
  if (typeof details !== "object" || details === null || Array.isArray(details)) return undefined;
  const workflowMessageId = (details as { workflowMessageId?: unknown }).workflowMessageId;
  return typeof workflowMessageId === "string" && workflowMessageId.length > 0
    ? workflowMessageId
    : undefined;
}

function isOperatorUserEntry(entry: Record<string, unknown>): boolean {
  if (entry.type === "custom_message") return false;
  if (entry.role === "user") return true;
  const message = entry.message;
  return (
    typeof message === "object" &&
    message !== null &&
    (message as { role?: unknown }).role === "user"
  );
}

export type SessionRecordingStore = {
  hasSessionBinding(runId: string): Promise<boolean>;
  writeSessionBinding(
    runId: string,
    binding: WorkflowSessionBinding,
    attemptId?: string,
  ): Promise<void>;
  writeSessionCapture(
    runId: string,
    capture: WorkflowSessionCapture,
    attemptId?: string,
  ): Promise<void>;
  appendSessionEntry(
    runId: string,
    record: WorkflowSessionEntryEnvelope,
    segmentKey?: string,
  ): Promise<number>;
  appendSessionEventBatch(
    runId: string,
    events: WorkflowSessionEventRecord[],
    attemptId?: string,
  ): Promise<void>;
  sessionCounts(
    runId: string,
    attemptId?: string,
  ): Promise<{ eventCount: number; entryCount: number; lastEventSeq: number }>;
};

/** Records settled Pi entries and normalized temporal events through the workflow server. */
export class SessionRecorder {
  private readonly store: SessionRecordingStore;
  private readonly runId: string;
  private readonly segmentRef: WorkflowSessionSegmentRef;
  /** Encoded capture segment key; undefined is the primary origin segment. */
  private segmentKey: string | undefined;
  private cursor: string | null = null;
  private readonly recorded: string[] = [];
  private readonly unclaimedEntries: RecordedEntry[] = [];
  private bound = false;
  private acceptingEntries = true;
  private acceptingEvents = true;
  private entryChain: Promise<unknown> = Promise.resolve();
  private stopPromise: Promise<void> | null = null;

  private nextEventSeq = 1;
  private readonly defaultOwner: WorkflowSessionOwner;
  private currentOwner: WorkflowSessionOwner;
  private readonly epochs: OwnerEpoch[] = [];
  private readonly workflowMessageOwners = new Map<string, WorkflowSessionOwner>();
  private finishPromise: Promise<void> | null = null;
  private resolveFinish: (() => void) | null = null;
  private finishTimer: NodeJS.Timeout | null = null;
  private readonly shaper = new SessionEventShaper<WorkflowSessionOwner>();
  private readonly pendingQueued = new WeakMap<
    PendingMessageFinished<WorkflowSessionOwner>,
    QueuedEvent
  >();

  private eventQueue: QueuedEvent[] = [];
  private outstandingRecords = 0;
  private outstandingBytes = 0;
  private flushTimer: NodeJS.Timeout | null = null;
  private flushPromise: Promise<void> | null = null;
  private captureFailure: WorkflowSessionCaptureFailure | null = null;

  constructor(
    store: SessionRecordingStore,
    runId: string,
    segment: WorkflowSessionSegmentRef = { kind: "origin" },
  ) {
    this.store = store;
    this.runId = runId;
    this.segmentRef = segment;
    this.segmentKey = encodeSessionSegmentKey(segment);
    this.defaultOwner =
      segment.kind === "postWorkflow" ? { kind: "postWorkflow" } : { kind: "operator" };
    this.currentOwner = this.defaultOwner;
  }

  async bind(ctx: ExtensionContext): Promise<void> {
    if (this.bound) {
      return;
    }
    this.bound = true;
    this.cursor = ctx.sessionManager.getLeafId();
    const sessionFile = ctx.sessionManager.getSessionFile();
    // An existing binding belongs to an earlier origin capture tenure.
    if (
      this.segmentRef.kind === "origin" &&
      this.segmentRef.captureKey === undefined &&
      (await this.store.hasSessionBinding(this.runId))
    ) {
      this.segmentKey = encodeSessionSegmentKey({
        kind: "origin",
        captureKey: randomUUID(),
      });
    }
    await this.store.writeSessionBinding(
      this.runId,
      {
        schema: SESSION_BINDING_SCHEMA,
        runId: this.runId,
        piSessionId: ctx.sessionManager.getSessionId(),
        ...(sessionFile !== undefined ? { piSessionFile: sessionFile } : {}),
        cwd: ctx.cwd,
        boundAt: new Date().toISOString(),
      },
      this.segmentKey,
    );
    await this.store.writeSessionCapture(
      this.runId,
      {
        schema: SESSION_CAPTURE_SCHEMA,
        eventSchema: SESSION_EVENT_SCHEMA,
        status: "recording",
        eventCount: 0,
        entryCount: 0,
        lastEventSeq: 0,
      },
      this.segmentKey,
    );
  }

  /** Set the owner and record a boundary at the current Pi branch leaf. */
  setOwner(owner: WorkflowSessionOwner, ctx?: ExtensionContext, workflowMessageId?: string): void {
    this.currentOwner = owner;
    if (workflowMessageId !== undefined) {
      this.workflowMessageOwners.set(workflowMessageId, owner);
    }
    this.epochs.push({
      owner,
      afterEntryId: ctx === undefined ? null : ctx.sessionManager.getLeafId(),
    });
  }

  /** Fix the owner before the executor delivers an agent-step prompt. */
  beginAttempt(
    contract: AgentStepContract,
    ctx?: ExtensionContext,
    workflowMessageId?: string,
  ): void {
    this.setOwner(
      { kind: "step", nodeId: contract.nodeId, attemptId: contract.attemptId },
      ctx,
      workflowMessageId,
    );
  }

  /** Record the post-workflow supervisor turn that belongs to no workflow step. */
  beginPostWorkflow(ctx?: ExtensionContext, workflowMessageId?: string): void {
    this.setOwner({ kind: "postWorkflow" }, ctx, workflowMessageId);
  }

  /** Record an operator or follow-up turn that belongs to no workflow step. */
  beginOperatorTurn(ctx?: ExtensionContext, workflowMessageId?: string): void {
    this.setOwner({ kind: "operator" }, ctx, workflowMessageId);
  }

  /** Release ownership of the turn that Pi has fully settled. */
  settleAttempt(ctx?: ExtensionContext): void {
    this.currentOwner = { kind: "operator" };
    this.epochs.push({
      owner: this.currentOwner,
      afterEntryId: ctx === undefined ? null : ctx.sessionManager.getLeafId(),
    });
  }

  handleTurnStart(event: TurnStartEventLike, _ctx?: ExtensionContext): void {
    const shaped = this.shaper.startTurn(this.currentOwner, event);
    if (shaped) this.enqueueShaped(shaped);
  }

  async handleTurnEnd(event: TurnEndEventLike, ctx: ExtensionContext): Promise<void> {
    if (!this.shaper.hasActiveTurn) {
      return;
    }
    try {
      await this.synchronize(ctx);
      const finished = this.shaper.finishTurn(event);
      if (finished) this.enqueueShaped(finished);
    } catch (error) {
      this.shaper.clearTurn();
      this.failCapture("entry_write_failed", failureMessage(error));
    }
    this.shaper.clearTurn();
    if (this.finishPromise) {
      await this.stop();
    }
  }

  async handleMessageStart(event: MessageStartEventLike, ctx: ExtensionContext): Promise<void> {
    if (!this.shaper.hasActiveTurn) {
      return;
    }
    await this.synchronize(ctx);
    const shaped = this.shaper.startMessage(event);
    if (shaped) this.enqueueShaped(shaped);
  }

  handleMessageUpdate(event: MessageUpdateEventLike): void {
    const shaped = this.shaper.updateMessage(event);
    if (shaped) this.enqueueShaped(shaped);
  }

  handleMessageEnd(event: MessageEndEventLike): void {
    const pending = this.shaper.endMessage(event);
    if (!pending) {
      return;
    }
    // Pi appends the final session entry after message_end handlers return.
    // Keep this record and every later event queued until a documented hook
    // with synchronized session state can attach the exact entry id.
    this.clearFlushTimer();
    const queued = this.enqueueShaped(pending.event, new Date().toISOString(), true);
    if (queued) {
      this.pendingQueued.set(pending, queued);
      this.clearFlushTimer();
    }
  }

  handleToolStart(event: ToolExecutionStartEventLike): void {
    const shaped = this.shaper.toolStart(event);
    if (shaped) this.enqueueShaped(shaped);
  }

  handleToolUpdate(_event: ToolExecutionUpdateEventLike): void {
    // Incremental tool progress is transient. The recorder stores the settled
    // tool result and the surrounding lifecycle facts.
  }

  handleToolEnd(event: ToolExecutionEndEventLike): void {
    const shaped = this.shaper.toolEnd(event);
    if (shaped) this.enqueueShaped(shaped);
  }

  /** Flush new entries on the current branch into the bundle. */
  record(ctx: ExtensionContext): Promise<RecordedEntry[]> {
    if (!this.bound || !this.acceptingEntries) {
      return Promise.resolve([]);
    }
    const task = this.entryChain.then(async () => {
      const branch = ctx.sessionManager.getBranch() as unknown as Array<
        Record<string, unknown> & { id: string }
      >;
      let startIndex = 0;
      if (this.cursor !== null) {
        const cursorIndex = branch.findIndex((entry) => entry.id === this.cursor);
        if (cursorIndex === -1) {
          this.cursor = branch.at(-1)?.id ?? this.cursor;
          return [];
        }
        startIndex = cursorIndex + 1;
      }
      const epochPositions: Array<{ owner: WorkflowSessionOwner; index: number }> = [];
      for (const epoch of this.epochs) {
        if (epoch.afterEntryId === null) {
          epochPositions.push({ owner: epoch.owner, index: -1 });
          continue;
        }
        const index = branch.findIndex((entry) => entry.id === epoch.afterEntryId);
        if (index !== -1) epochPositions.push({ owner: epoch.owner, index });
      }
      // Only entries inside this recorder's workflow-message ranges belong here.
      // A shared session can hold several runs whose turns interleave on the same
      // branch; another run's workflow message starts a foreign range that this
      // recorder advances past without writing into its own segment.
      let ownedRange = this.segmentRef.kind !== "postWorkflow";
      let sawOwnedMessage = false;
      // A foreign workflow message opens another run's range. An operator user
      // entry inside that range belongs to the foreign run, so it must not flip
      // this recorder back into writing; only an owned message range does.
      let foreignRange = false;
      for (let index = startIndex - 1; index >= 0; index -= 1) {
        const previous = branch[index];
        if (previous === undefined) continue;
        const messageId = workflowMessageIdOfEntry(previous);
        if (messageId !== undefined) {
          ownedRange = this.workflowMessageOwners.has(messageId);
          foreignRange = !ownedRange;
          if (ownedRange) sawOwnedMessage = true;
          break;
        }
      }
      const appended: RecordedEntry[] = [];
      for (let index = startIndex; index < branch.length; index += 1) {
        const entry = branch[index];
        if (entry === undefined) continue;
        const messageId = workflowMessageIdOfEntry(entry);
        if (messageId !== undefined) {
          ownedRange = this.workflowMessageOwners.has(messageId);
          foreignRange = !ownedRange;
          if (ownedRange) sawOwnedMessage = true;
        } else if (
          !foreignRange &&
          isOperatorUserEntry(entry) &&
          (this.segmentRef.kind !== "postWorkflow" || sawOwnedMessage)
        ) {
          ownedRange = true;
        }
        if (!ownedRange) {
          this.cursor = entry.id;
          continue;
        }
        const owner = this.ownerForEntry(entry, index, epochPositions);
        await this.store.appendSessionEntry(this.runId, { entry, owner }, this.segmentKey);
        const recorded = { id: entry.id, entry, claimed: false };
        appended.push(recorded);
        this.unclaimedEntries.push(recorded);
        this.recorded.push(entry.id);
        this.cursor = entry.id;
      }
      this.pruneEpochs(branch);
      return appended;
    });
    this.entryChain = task.catch((error: unknown) => {
      this.failCapture("entry_write_failed", failureMessage(error));
    });
    return task;
  }

  /** Record durable entries, then release deferred message-end events in order. */
  async synchronize(ctx: ExtensionContext): Promise<void> {
    if (this.shaper.pendingMessageEnds().length === 0) {
      return;
    }
    await this.record(ctx);
    const settled = this.shaper.settlePendingMessageEnds(
      (role, message) => claimRecordedEntry(this.unclaimedEntries, role, message)?.id,
    );
    for (const pending of settled) {
      const queued = this.pendingQueued.get(pending);
      if (!queued) continue;
      const bytes = Buffer.byteLength(JSON.stringify(queued.record), "utf8") + 1;
      this.outstandingBytes += bytes - queued.bytes;
      queued.bytes = bytes;
    }
    if (this.eventQueue.length >= FLUSH_MAX_RECORDS || this.queuedBytes() >= FLUSH_MAX_BYTES) {
      this.startFlush();
    } else {
      this.scheduleFlush();
    }
  }

  /**
   * Finalize immediately when no Pi turn is active. Otherwise wait for
   * `turn_end`, which is the last documented lifecycle boundary needed to
   * include the workflow tool result and any following assistant output.
   */
  async finish(): Promise<void> {
    if (this.stopPromise || !this.shaper.hasActiveTurn) {
      return await this.stop();
    }
    if (!this.finishPromise) {
      this.finishPromise = new Promise<void>((resolve) => {
        this.resolveFinish = resolve;
      });
      this.finishTimer = setTimeout(() => {
        this.failCapture(
          "turn_settle_timeout",
          `active Pi turn did not finish within ${FINISH_TURN_TIMEOUT_MS}ms`,
        );
        void this.stop();
      }, FINISH_TURN_TIMEOUT_MS);
      this.finishTimer.unref?.();
    }
    return await this.finishPromise;
  }

  async stop(): Promise<void> {
    if (this.stopPromise) {
      return await this.stopPromise;
    }
    if (this.shaper.hasActiveTurn) {
      this.failCapture(
        "turn_interrupted",
        "session capture stopped before the active Pi turn finished",
      );
    }
    this.acceptingEntries = false;
    this.acceptingEvents = false;
    // If Pi closes before another synchronized hook, preserve the message-end
    // receipts as explicitly unsettled rather than hanging finalization.
    this.shaper.settlePendingMessageEnds(() => undefined);
    this.clearFlushTimer();
    this.stopPromise = (async () => {
      try {
        await this.flushAllEvents();
        await this.entryChain;
        const counts = await this.store.sessionCounts(this.runId, this.segmentKey);
        await this.store.writeSessionCapture(
          this.runId,
          {
            schema: SESSION_CAPTURE_SCHEMA,
            eventSchema: SESSION_EVENT_SCHEMA,
            status: this.captureFailure ? "failed" : "complete",
            ...counts,
            ...(this.captureFailure ? { failure: this.captureFailure } : {}),
          },
          this.segmentKey,
        );
      } catch (error) {
        // Capture is observational. A finalization failure must never reject
        // the workflow's terminal persistence hook.
        this.failCapture("capture_finalize_failed", failureMessage(error));
        try {
          const counts = await this.store.sessionCounts(this.runId, this.segmentKey);
          await this.store.writeSessionCapture(
            this.runId,
            {
              schema: SESSION_CAPTURE_SCHEMA,
              eventSchema: SESSION_EVENT_SCHEMA,
              status: "failed",
              ...counts,
              failure: this.captureFailure ?? {
                failedAt: new Date().toISOString(),
                code: "capture_finalize_failed",
                message: failureMessage(error),
              },
            },
            this.segmentKey,
          );
        } catch {
          // The viewer will report the missing/invalid capture file.
        }
      } finally {
        if (this.finishTimer) {
          clearTimeout(this.finishTimer);
          this.finishTimer = null;
        }
        this.resolveFinish?.();
        this.resolveFinish = null;
      }
    })();
    return await this.stopPromise;
  }

  mark(): number {
    return this.recorded.length;
  }

  rangeSince(mark: number): ConversationRange | undefined {
    if (this.recorded.length <= mark) {
      return undefined;
    }
    return {
      firstEntryId: this.recorded[mark] as string,
      lastEntryId: this.recorded.at(-1) as string,
    };
  }

  private ownerForEntry(
    entry: Record<string, unknown>,
    entryIndex: number,
    epochPositions: Array<{ owner: WorkflowSessionOwner; index: number }>,
  ): WorkflowSessionOwner {
    const workflowMessageId = workflowMessageIdOfEntry(entry);
    if (workflowMessageId !== undefined) {
      const mapped = this.workflowMessageOwners.get(workflowMessageId);
      if (mapped !== undefined) return mapped;
    }
    let resolved = this.defaultOwner;
    for (const epoch of epochPositions) {
      if (epoch.index < entryIndex) resolved = epoch.owner;
    }
    return resolved;
  }

  private pruneEpochs(branch: Array<Record<string, unknown> & { id: string }>): void {
    const ids = new Set(branch.map((entry) => entry.id));
    for (let index = this.epochs.length - 1; index >= 0; index -= 1) {
      const epoch = this.epochs[index];
      if (epoch !== undefined && epoch.afterEntryId !== null && !ids.has(epoch.afterEntryId)) {
        this.epochs.splice(index, 1);
      }
    }
  }

  private enqueueShaped(
    event: ShapedSessionEvent<WorkflowSessionOwner>,
    at: string = new Date().toISOString(),
    deferFlush = false,
  ): QueuedEvent | null {
    if (!this.bound || !this.acceptingEvents || this.captureFailure) {
      return null;
    }
    const record: WorkflowSessionEventRecord = {
      seq: this.nextEventSeq,
      at,
      owner: event.scope,
      turnId: event.turnId,
      ...(event.messageId === undefined ? {} : { messageId: event.messageId }),
      ...(event.toolCallId === undefined ? {} : { toolCallId: event.toolCallId }),
      type: event.type,
      payload: event.payload,
    };
    const bytes = Buffer.byteLength(JSON.stringify(record), "utf8") + 1;
    const externalizable =
      event.type === "tool_execution_started" ||
      event.type === "tool_execution_finished" ||
      (event.type === "assistant_event" && event.payload.type === "toolcall_end");
    if (bytes > SESSION_EVENT_MAX_BYTES && !externalizable) {
      this.failCapture(
        "event_too_large",
        `session event exceeded ${SESSION_EVENT_MAX_BYTES} bytes`,
      );
      return null;
    }
    if (
      this.outstandingRecords + 1 > QUEUE_MAX_RECORDS ||
      this.outstandingBytes + bytes > QUEUE_MAX_BYTES
    ) {
      this.failCapture("event_queue_overflow", "session event queue limit exceeded");
      return null;
    }
    this.nextEventSeq += 1;
    const queued = { record, bytes };
    this.eventQueue.push(queued);
    this.outstandingRecords += 1;
    this.outstandingBytes += bytes;
    if (!deferFlush) {
      if (this.eventQueue.length >= FLUSH_MAX_RECORDS || this.queuedBytes() >= FLUSH_MAX_BYTES) {
        this.startFlush();
      } else {
        this.scheduleFlush();
      }
    }
    return queued;
  }

  private queuedBytes(): number {
    return this.eventQueue.reduce((sum, queued) => sum + queued.bytes, 0);
  }

  private scheduleFlush(): void {
    if (this.shaper.pendingMessageEnds().length > 0 || this.flushTimer || this.flushPromise) {
      return;
    }
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.startFlush();
    }, FLUSH_INTERVAL_MS);
    this.flushTimer.unref?.();
  }

  private startFlush(): void {
    if (
      this.shaper.pendingMessageEnds().length > 0 ||
      this.flushPromise ||
      this.eventQueue.length === 0
    ) {
      return;
    }
    this.clearFlushTimer();
    const batch: QueuedEvent[] = [];
    let bytes = 0;
    while (this.eventQueue.length > 0 && batch.length < FLUSH_MAX_RECORDS) {
      const next = this.eventQueue[0] as QueuedEvent;
      if (batch.length > 0 && bytes + next.bytes > FLUSH_MAX_BYTES) {
        break;
      }
      batch.push(this.eventQueue.shift() as QueuedEvent);
      bytes += next.bytes;
    }
    this.flushPromise = this.store
      .appendSessionEventBatch(
        this.runId,
        batch.map((queued) => queued.record),
        this.segmentKey,
      )
      .catch((error: unknown) => {
        const message = failureMessage(error);
        this.failCapture(
          message.includes(`exceeded ${SESSION_EVENT_MAX_BYTES} bytes`)
            ? "event_too_large"
            : "event_write_failed",
          message,
        );
        for (const queued of this.eventQueue.splice(0)) {
          this.outstandingRecords -= 1;
          this.outstandingBytes -= queued.bytes;
        }
      })
      .finally(() => {
        for (const queued of batch) {
          this.outstandingRecords -= 1;
          this.outstandingBytes -= queued.bytes;
        }
        this.flushPromise = null;
        if (this.eventQueue.length > 0 && this.captureFailure?.code !== "event_write_failed") {
          this.startFlush();
        }
      });
  }

  private async flushAllEvents(): Promise<void> {
    this.clearFlushTimer();
    while (this.eventQueue.length > 0 || this.flushPromise) {
      if (!this.flushPromise) {
        this.startFlush();
      }
      await this.flushPromise;
    }
  }

  private clearFlushTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private failCapture(code: string, message: string): void {
    if (this.captureFailure) {
      return;
    }
    this.captureFailure = {
      failedAt: new Date().toISOString(),
      code,
      message,
    };
    this.acceptingEvents = false;
  }
}
