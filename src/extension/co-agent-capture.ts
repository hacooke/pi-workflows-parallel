import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  CO_AGENT_SESSION_SPOOL_ENV,
  coAgentCaptureSpoolPath,
  ensureCoAgentPrivateDir,
} from "../state/co-agent-files.js";
import type { CoAgentCaptureFailureCode } from "../state/co-agent.js";
import { canonicalJson } from "../state/json.js";
import {
  CO_AGENT_CAPTURE_DATA_MAX_BYTES,
  CO_AGENT_CAPTURE_SPOOL_READ_MAX_BYTES,
  CO_AGENT_CAPTURE_SPOOL_SCHEMA,
  readCoAgentCaptureSpoolBytes,
  encodeCoAgentCaptureBatch,
  encodeCoAgentCaptureFailure,
  parseCoAgentCaptureSpool,
  type CoAgentCaptureBatch,
  type CoAgentCaptureEntry,
  type CoAgentCaptureEvent,
} from "../workflows/co-agent/capture.js";
import {
  claimRecordedEntry,
  SessionEventShaper,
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

type CaptureContext = {
  sessionManager: {
    getSessionId(): string;
    getLeafId(): string | null;
    getBranch(): Array<Record<string, unknown> & { id: string }>;
  };
};

type PendingRecordedEntry = { id: string; entry: Record<string, unknown>; claimed: boolean };

const OPEN_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

function chmodPrivateFd(fd: number): void {
  if (process.platform !== "win32") fchmodSync(fd, 0o600);
}

function failureText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Child-side conversation capture for one co-agent worker (HCO-100).
 *
 * It shapes the same lifecycle events as the origin recorder, captures settled
 * Pi entries from the child branch, and appends bounded JSONL batches to the
 * workflow-owned spool file named by `PI_WORKFLOWS_CO_AGENT_SESSION_SPOOL`.
 * Every failure is contained: capture never throws into a Pi hook or report.
 */
export class CoAgentCaptureSession {
  private readonly spoolDir: string;
  private readonly shaper = new SessionEventShaper<null>();
  private spoolPath: string | undefined;
  private context: CaptureContext | undefined;
  private cursor: string | null = null;
  private bound = false;
  private closed = false;
  private failed = false;
  private fd: number | undefined;
  private nextBatchSeq = 1;
  private nextEntrySeq = 1;
  private nextEventSeq = 1;
  private readonly recordedEntryIds = new Set<string>();
  private readonly unclaimed: PendingRecordedEntry[] = [];
  private pendingEntries: CoAgentCaptureEntry[] = [];
  private pendingEvents: CoAgentCaptureEvent[] = [];

  constructor(spoolDir: string) {
    this.spoolDir = spoolDir;
  }

  bind(ctx: ExtensionContext): void {
    if (this.bound || this.closed) return;
    this.bound = true;
    this.context = ctx as unknown as CaptureContext;
    try {
      const sessionId = this.context.sessionManager.getSessionId();
      const spoolPath = coAgentCaptureSpoolPath({ spoolDir: this.spoolDir, sessionId });
      this.spoolPath = spoolPath;
      ensureCoAgentPrivateDir(dirname(spoolPath), "capture spool directory");
      this.loadExisting(spoolPath);
      this.cursor = this.context.sessionManager.getLeafId();
    } catch (error) {
      this.fail("spool_unreadable", failureText(error), false);
    }
  }

  turnStart(event: TurnStartEventLike): void {
    this.queueShaped(this.shaper.startTurn(null, event));
  }

  turnEnd(event: TurnEndEventLike, ctx: ExtensionContext): void {
    this.context = ctx as unknown as CaptureContext;
    this.queueShaped(this.shaper.finishTurn(event));
    this.flush(ctx);
  }

  messageStart(event: MessageStartEventLike, ctx: ExtensionContext): void {
    this.context = ctx as unknown as CaptureContext;
    this.synchronize(ctx);
    this.queueShaped(this.shaper.startMessage(event));
  }

  messageUpdate(event: MessageUpdateEventLike): void {
    this.queueShaped(this.shaper.updateMessage(event));
  }

  messageEnd(event: MessageEndEventLike): void {
    const pending = this.shaper.endMessage(event);
    if (pending) this.queueShaped(pending.event);
  }

  toolStart(event: ToolExecutionStartEventLike): void {
    this.queueShaped(this.shaper.toolStart(event));
  }

  toolUpdate(_event: ToolExecutionUpdateEventLike): void {
    // Incremental tool progress is transient, like the origin recorder.
  }

  toolEnd(event: ToolExecutionEndEventLike): void {
    this.queueShaped(this.shaper.toolEnd(event));
  }

  /** Capture newly settled entries and settle pending message-end receipts. */
  synchronize(ctx?: ExtensionContext): void {
    if (!this.bound || this.failed || this.closed) return;
    if (ctx !== undefined) this.context = ctx as unknown as CaptureContext;
    if (this.context === undefined) return;
    this.recordEntries(this.context);
    this.shaper.settlePendingMessageEnds(
      (role, message) => claimRecordedEntry(this.unclaimed, role, message)?.id,
    );
  }

  /** Synchronize and flush all pending capture data synchronously. */
  flush(ctx?: ExtensionContext): void {
    if (!this.bound || this.failed || this.closed) return;
    if (ctx !== undefined || this.context !== undefined) {
      this.synchronize(ctx);
    }
    if (this.pendingEntries.length === 0 && this.pendingEvents.length === 0) return;
    this.writePending();
  }

  shutdown(ctx?: ExtensionContext): void {
    if (this.closed) return;
    this.flush(ctx);
    this.closed = true;
    this.closeFd();
  }

  private loadExisting(spoolPath: string): void {
    const read = readCoAgentCaptureSpoolBytes(spoolPath);
    if (!read.ok) {
      if (read.reason !== "missing") {
        this.fail("spool_unreadable", read.message, false);
        return;
      }
    } else {
      if (read.truncated) {
        // Oversized spool: fail without truncating or mutating it.
        this.fail(
          "event_too_large",
          `capture spool exceeded ${CO_AGENT_CAPTURE_SPOOL_READ_MAX_BYTES} bytes`,
          false,
        );
        return;
      }
      const parsed = parseCoAgentCaptureSpool(read.bytes);
      if (!parsed.ok) {
        this.fail(parsed.failure.code as CoAgentCaptureFailureCode, parsed.failure.message, false);
        return;
      }
      if (parsed.validBytes < read.bytes.length) {
        const truncateFd = openSync(spoolPath, fsConstants.O_RDWR | OPEN_NOFOLLOW, 0o600);
        try {
          chmodPrivateFd(truncateFd);
          ftruncateSync(truncateFd, parsed.validBytes);
        } finally {
          closeSync(truncateFd);
        }
      }
      for (const batch of parsed.batches) {
        for (const entry of batch.entries) {
          this.recordedEntryIds.add(entry.entry.id as string);
        }
      }
      this.shaper.resumeAfter(parsed.batches.flatMap((batch) => batch.events));
      const lastBatch = parsed.batches.at(-1);
      this.nextBatchSeq = (lastBatch?.seq ?? 0) + 1;
      this.nextEntrySeq = this.lastSequence(parsed.batches, "entries") + 1;
      this.nextEventSeq = this.lastSequence(parsed.batches, "events") + 1;
    }
    const fd = openSync(
      spoolPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | OPEN_NOFOLLOW,
      0o600,
    );
    chmodPrivateFd(fd);
    this.fd = fd;
  }

  private lastSequence(
    batches: readonly CoAgentCaptureBatch[],
    field: "entries" | "events",
  ): number {
    for (let index = batches.length - 1; index >= 0; index -= 1) {
      const item = batches[index]?.[field].at(-1);
      if (item !== undefined) return item.seq;
    }
    return 0;
  }

  private recordEntries(ctx: CaptureContext): void {
    const branch = ctx.sessionManager.getBranch();
    let startIndex = 0;
    if (this.cursor !== null) {
      const cursorIndex = branch.findIndex((entry) => entry.id === this.cursor);
      if (cursorIndex === -1) {
        this.cursor = branch.at(-1)?.id ?? this.cursor;
        return;
      }
      startIndex = cursorIndex + 1;
    }
    for (let index = startIndex; index < branch.length; index += 1) {
      const entry = branch[index];
      if (entry === undefined) continue;
      this.cursor = entry.id;
      if (this.recordedEntryIds.has(entry.id)) continue;
      let bytes: number;
      try {
        bytes = Buffer.byteLength(canonicalJson(entry), "utf8");
      } catch {
        this.fail("spool_corrupt", "capture entry is not JSON-encodable");
        return;
      }
      if (bytes > CO_AGENT_CAPTURE_DATA_MAX_BYTES) {
        this.fail(
          "data_too_large",
          `capture entry exceeded ${CO_AGENT_CAPTURE_DATA_MAX_BYTES} bytes`,
        );
        return;
      }
      const seq = this.nextEntrySeq;
      this.nextEntrySeq += 1;
      const at = new Date().toISOString();
      this.pendingEntries.push({ seq, at, entry });
      this.recordedEntryIds.add(entry.id);
      this.unclaimed.push({ id: entry.id, entry, claimed: false });
    }
  }

  private queueShaped(shaped: ShapedSessionEvent<null> | null): void {
    if (!shaped || !this.bound || this.failed || this.closed) return;
    const seq = this.nextEventSeq;
    this.nextEventSeq += 1;
    this.pendingEvents.push({
      seq,
      at: new Date().toISOString(),
      ...(shaped.turnId.length === 0 ? {} : { turnId: shaped.turnId }),
      ...(shaped.messageId === undefined ? {} : { messageId: shaped.messageId }),
      ...(shaped.toolCallId === undefined ? {} : { toolCallId: shaped.toolCallId }),
      type: shaped.type,
      payload: shaped.payload,
    });
  }

  private writePending(): void {
    const entries = this.pendingEntries;
    const events = this.pendingEvents;
    this.pendingEntries = [];
    this.pendingEvents = [];
    let current: CoAgentCaptureBatch = {
      schema: CO_AGENT_CAPTURE_SPOOL_SCHEMA,
      seq: this.nextBatchSeq,
      at: new Date().toISOString(),
      entries: [],
      events: [],
    };
    const hasItems = (): boolean => current.entries.length > 0 || current.events.length > 0;
    const finalize = (): boolean => {
      if (!hasItems()) return true;
      const encoded = encodeCoAgentCaptureBatch(current);
      if (!encoded.ok) {
        this.fail(encoded.code, encoded.message);
        return false;
      }
      if (!this.writeLine(encoded.line)) return false;
      current = {
        schema: CO_AGENT_CAPTURE_SPOOL_SCHEMA,
        seq: current.seq + 1,
        at: new Date().toISOString(),
        entries: [],
        events: [],
      };
      this.nextBatchSeq = current.seq;
      return true;
    };
    const appendEntry = (entry: CoAgentCaptureEntry): boolean => {
      const candidate = { ...current, entries: [...current.entries, entry] };
      const encoded = encodeCoAgentCaptureBatch(candidate);
      if (encoded.ok) {
        current = candidate;
        return true;
      }
      if (!hasItems()) {
        this.fail(encoded.code, encoded.message);
        return false;
      }
      if (!finalize()) return false;
      return appendEntry(entry);
    };
    const appendEvent = (event: CoAgentCaptureEvent): boolean => {
      const candidate = { ...current, events: [...current.events, event] };
      const encoded = encodeCoAgentCaptureBatch(candidate);
      if (encoded.ok) {
        current = candidate;
        return true;
      }
      if (!hasItems()) {
        this.fail(encoded.code, encoded.message);
        return false;
      }
      if (!finalize()) return false;
      return appendEvent(event);
    };
    for (const entry of entries) {
      if (!appendEntry(entry)) return;
    }
    for (const event of events) {
      if (!appendEvent(event)) return;
    }
    finalize();
  }

  private writeLine(line: string): boolean {
    if (this.fd === undefined) {
      if (this.spoolPath === undefined) return false;
      try {
        this.fd = openSync(
          this.spoolPath,
          fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | OPEN_NOFOLLOW,
          0o600,
        );
        chmodPrivateFd(this.fd);
      } catch (error) {
        this.fail(
          "import_failed",
          `capture spool could not be opened: ${failureText(error)}`,
          false,
        );
        return false;
      }
    }
    try {
      const buffer = Buffer.from(line, "utf8");
      let offset = 0;
      while (offset < buffer.length) {
        offset += writeSync(this.fd, buffer, offset, buffer.length - offset);
      }
      fsyncSync(this.fd);
      return true;
    } catch (error) {
      this.fail("import_failed", `capture spool write failed: ${failureText(error)}`, false);
      return false;
    }
  }

  private fail(code: CoAgentCaptureFailureCode, message: string, writeMarker = true): void {
    if (this.failed) return;
    this.failed = true;
    this.pendingEntries = [];
    this.pendingEvents = [];
    if (!writeMarker || this.spoolPath === undefined) return;
    try {
      const line = encodeCoAgentCaptureFailure({ code, message });
      if (this.fd === undefined) {
        this.fd = openSync(
          this.spoolPath,
          fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | OPEN_NOFOLLOW,
          0o600,
        );
        chmodPrivateFd(this.fd);
      }
      const buffer = Buffer.from(line, "utf8");
      let offset = 0;
      while (offset < buffer.length) {
        offset += writeSync(this.fd, buffer, offset, buffer.length - offset);
      }
      fsyncSync(this.fd);
    } catch {
      // A failed spool write cannot report further; import observes the spool.
    }
  }

  private closeFd(): void {
    if (this.fd === undefined) return;
    try {
      closeSync(this.fd);
    } catch {
      // Closing a capture fd is observational.
    }
    this.fd = undefined;
  }
}

/** Bridge-facing capture controller; `flush` is a safe no-op when disabled. */
export type CoAgentCaptureController = {
  readonly enabled: boolean;
  flush(): void;
};

/**
 * Register child capture hooks for the co-agent bridge. If the spawn did not
 * provide `PI_WORKFLOWS_CO_AGENT_SESSION_SPOOL`, capture is a complete no-op.
 */
export function createCoAgentCapture(
  pi: ExtensionAPI,
  env: Readonly<Record<string, string | undefined>> = process.env,
): CoAgentCaptureController {
  const spoolDir = env[CO_AGENT_SESSION_SPOOL_ENV]?.trim();
  if (spoolDir === undefined || spoolDir.length === 0) {
    return { enabled: false, flush: () => undefined };
  }
  const session = new CoAgentCaptureSession(spoolDir);
  const safe = (action: () => void): void => {
    try {
      action();
    } catch {
      // Capture is observational and must never break a Pi hook.
    }
  };
  pi.on("session_start", (_event, ctx) => safe(() => session.bind(ctx)));
  pi.on("turn_start", (event, _ctx) => safe(() => session.turnStart(event)));
  pi.on("turn_end", (event, ctx) => safe(() => session.turnEnd(event, ctx)));
  pi.on("message_start", (event, ctx) => safe(() => session.messageStart(event, ctx)));
  pi.on("message_update", (event) => safe(() => session.messageUpdate(event)));
  pi.on("message_end", (event) => safe(() => session.messageEnd(event)));
  pi.on("tool_execution_start", (event) => safe(() => session.toolStart(event)));
  pi.on("tool_execution_update", (event) => safe(() => session.toolUpdate(event)));
  pi.on("tool_execution_end", (event) => safe(() => session.toolEnd(event)));
  pi.on("agent_start", (_event, ctx) => safe(() => session.synchronize(ctx)));
  pi.on("agent_settled", (_event, ctx) => safe(() => session.flush(ctx)));
  pi.on("session_shutdown", (_event, ctx) => safe(() => session.shutdown(ctx)));
  return {
    enabled: true,
    flush: () => safe(() => session.flush()),
  };
}
