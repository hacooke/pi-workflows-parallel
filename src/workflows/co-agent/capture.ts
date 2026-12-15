import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";
import { sanitizeCoAgentText } from "../../state/co-agent-files.js";
import {
  isCoAgentCaptureFailureCode,
  type CoAgentCaptureFailureCode,
} from "../../state/co-agent.js";
import { canonicalJson } from "../../state/json.js";
import { isSessionEventType } from "../../state/schema.js";
import type { WorkflowSessionCaptureFailure, WorkflowSessionEventType } from "../types.js";

/** Versioned schema id of one child capture batch line. */
export const CO_AGENT_CAPTURE_SPOOL_SCHEMA = "pi-workflows.co-agent-capture-batch.v1";
/** Versioned schema id of a terminal child capture failure marker line. */
export const CO_AGENT_CAPTURE_FAILURE_SCHEMA = "pi-workflows.co-agent-capture-failure.v1";

/** Upper bound on one spool line or one encoded event. */
export const CO_AGENT_CAPTURE_LINE_MAX_BYTES = 1024 * 1024;
/** Upper bound on one captured entry or event payload. */
export const CO_AGENT_CAPTURE_DATA_MAX_BYTES = 64 * 1024;
/** Upper bound on a stored capture failure message. */
export const CO_AGENT_CAPTURE_FAILURE_MESSAGE_MAX_BYTES = 4096;
/** Upper bound on bytes read from one capture spool before reporting failure. */
export const CO_AGENT_CAPTURE_SPOOL_READ_MAX_BYTES = 16 * 1024 * 1024;

const CAPTURE_BATCH_FIELDS = ["schema", "seq", "at", "entries", "events"] as const;
const CAPTURE_ENTRY_FIELDS = ["seq", "at", "entry"] as const;
const CAPTURE_EVENT_FIELDS = [
  "seq",
  "at",
  "turnId",
  "messageId",
  "toolCallId",
  "type",
  "payload",
] as const;
const CAPTURE_FAILURE_FIELDS = ["schema", "code", "message", "at"] as const;
const DELTA_EVENT_TYPES = ["text_delta", "thinking_delta", "toolcall_delta"] as const;

export type CoAgentCaptureEntry = {
  seq: number;
  at: string;
  entry: Record<string, unknown>;
};

export type CoAgentCaptureEvent = {
  seq: number;
  at: string;
  turnId?: string;
  messageId?: string;
  toolCallId?: string;
  type: WorkflowSessionEventType;
  payload: Record<string, unknown>;
};

export type CoAgentCaptureBatch = {
  schema: typeof CO_AGENT_CAPTURE_SPOOL_SCHEMA;
  seq: number;
  at: string;
  entries: CoAgentCaptureEntry[];
  events: CoAgentCaptureEvent[];
};

export type CoAgentCaptureIssue = {
  code: CoAgentCaptureFailureCode;
  message: string;
};

export type CoAgentCaptureBatchValidation =
  | { ok: true; batch: CoAgentCaptureBatch }
  | ({ ok: false } & CoAgentCaptureIssue);

export type CoAgentCaptureEncodeResult =
  | { ok: true; line: string; bytes: number }
  | ({ ok: false } & CoAgentCaptureIssue);

export type CoAgentCaptureSpoolResult =
  | {
      ok: true;
      batches: CoAgentCaptureBatch[];
      tornTail: boolean;
      validBytes: number;
    }
  | {
      ok: false;
      batches: CoAgentCaptureBatch[];
      tornTail: boolean;
      validBytes: number;
      failure: WorkflowSessionCaptureFailure;
    };

/** One entry link source, verbatim Pi entry plus its id. */
export type CoAgentCaptureLinkEntry = {
  entryId: string;
  entry: Record<string, unknown>;
};

/** Attempt link targets derived from that attempt's entry range. */
export type CoAgentAttemptEntryLinks = {
  first?: string;
  last?: string;
  prompt?: string;
  response?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function byteLength(value: unknown): number {
  return Buffer.byteLength(canonicalJson(value), "utf8");
}

function boundedText(value: string): string {
  const sanitized = sanitizeCoAgentText(value);
  const buffer = Buffer.from(sanitized, "utf8");
  if (buffer.length <= CO_AGENT_CAPTURE_FAILURE_MESSAGE_MAX_BYTES) {
    return sanitized;
  }
  let end = CO_AGENT_CAPTURE_FAILURE_MESSAGE_MAX_BYTES - 3;
  // Drop any partial UTF-8 sequence cut by the byte budget.
  while (end > 0 && ((buffer[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return `${buffer.subarray(0, end).toString("utf8")}...`;
}

/** Bound a capture failure message to the persisted 4 KiB contract. */
export function boundedCoAgentCaptureFailureMessage(message: string): string {
  return boundedText(message);
}

function unknownField(
  record: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): string | undefined {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) return `${label} has an unknown field`;
  }
  return undefined;
}

function validTimestamp(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && Number.isFinite(Date.parse(value));
}

function validPositiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 1;
}

function validateEntry(
  value: unknown,
  expectedSeq?: number,
): CoAgentCaptureIssue | CoAgentCaptureEntry {
  if (!isRecord(value))
    return { code: "spool_corrupt", message: "capture entry must be an object" };
  const unknown = unknownField(value, CAPTURE_ENTRY_FIELDS, "capture entry");
  if (unknown !== undefined) return { code: "spool_corrupt", message: unknown };
  if (!validPositiveInteger(value.seq)) {
    return { code: "spool_corrupt", message: "capture entry seq must be a positive integer" };
  }
  if (expectedSeq !== undefined && value.seq !== expectedSeq) {
    return {
      code: "sequence_gap",
      message: `expected capture entry seq ${expectedSeq}, got ${value.seq}`,
    };
  }
  if (!validTimestamp(value.at)) {
    return { code: "spool_corrupt", message: "capture entry at must be an ISO timestamp" };
  }
  if (!isRecord(value.entry) || typeof value.entry.id !== "string" || value.entry.id.length === 0) {
    return { code: "spool_corrupt", message: "capture entry must contain an entry with an id" };
  }
  if (byteLength(value.entry) > CO_AGENT_CAPTURE_DATA_MAX_BYTES) {
    return {
      code: "data_too_large",
      message: `capture entry exceeded ${CO_AGENT_CAPTURE_DATA_MAX_BYTES} bytes`,
    };
  }
  return {
    seq: value.seq,
    at: value.at,
    entry: value.entry,
  };
}

function validateOptionalText(
  record: Record<string, unknown>,
  field: string,
): CoAgentCaptureIssue | undefined {
  if (record[field] === undefined) return undefined;
  if (typeof record[field] !== "string" || (record[field] as string).length === 0) {
    return { code: "spool_corrupt", message: `capture event ${field} must be a non-empty string` };
  }
  return undefined;
}

function validateEventType(value: unknown, payload: unknown): CoAgentCaptureIssue | undefined {
  if (typeof value !== "string" || !isSessionEventType(value)) {
    return { code: "spool_corrupt", message: "unknown capture event type" };
  }
  if (
    value === "assistant_event" &&
    isRecord(payload) &&
    DELTA_EVENT_TYPES.includes(payload.type as (typeof DELTA_EVENT_TYPES)[number])
  ) {
    return {
      code: "spool_corrupt",
      message: "incremental assistant delta events are not durable capture facts",
    };
  }
  return undefined;
}

function validateEvent(
  value: unknown,
  expectedSeq?: number,
): CoAgentCaptureIssue | CoAgentCaptureEvent {
  if (!isRecord(value))
    return { code: "spool_corrupt", message: "capture event must be an object" };
  const unknown = unknownField(value, CAPTURE_EVENT_FIELDS, "capture event");
  if (unknown !== undefined) return { code: "spool_corrupt", message: unknown };
  if (!validPositiveInteger(value.seq)) {
    return { code: "spool_corrupt", message: "capture event seq must be a positive integer" };
  }
  if (expectedSeq !== undefined && value.seq !== expectedSeq) {
    return {
      code: "sequence_gap",
      message: `expected capture event seq ${expectedSeq}, got ${value.seq}`,
    };
  }
  if (!validTimestamp(value.at)) {
    return { code: "spool_corrupt", message: "capture event at must be an ISO timestamp" };
  }
  for (const field of ["turnId", "messageId", "toolCallId"]) {
    const issue = validateOptionalText(value, field);
    if (issue !== undefined) return issue;
  }
  if (!isRecord(value.payload)) {
    return { code: "spool_corrupt", message: "capture event payload must be an object" };
  }
  const typeIssue = validateEventType(value.type, value.payload);
  if (typeIssue !== undefined) return typeIssue;
  if (byteLength(value.payload) > CO_AGENT_CAPTURE_DATA_MAX_BYTES) {
    return {
      code: "data_too_large",
      message: `capture event payload exceeded ${CO_AGENT_CAPTURE_DATA_MAX_BYTES} bytes`,
    };
  }
  return {
    seq: value.seq,
    at: value.at,
    ...(value.turnId === undefined ? {} : { turnId: value.turnId as string }),
    ...(value.messageId === undefined ? {} : { messageId: value.messageId as string }),
    ...(value.toolCallId === undefined ? {} : { toolCallId: value.toolCallId as string }),
    type: value.type as WorkflowSessionEventType,
    payload: value.payload,
  };
}

function validateEntryList(value: unknown): CoAgentCaptureIssue | CoAgentCaptureEntry[] {
  if (!Array.isArray(value)) {
    return { code: "spool_corrupt", message: "capture batch entries must be an array" };
  }
  const entries: CoAgentCaptureEntry[] = [];
  let expected: number | undefined;
  for (const item of value) {
    const result = validateEntry(item, expected);
    if ("code" in result) return result;
    entries.push(result);
    expected = result.seq + 1;
  }
  return entries;
}

function validateEventList(value: unknown): CoAgentCaptureIssue | CoAgentCaptureEvent[] {
  if (!Array.isArray(value)) {
    return { code: "spool_corrupt", message: "capture batch events must be an array" };
  }
  const events: CoAgentCaptureEvent[] = [];
  let expected: number | undefined;
  for (const item of value) {
    const result = validateEvent(item, expected);
    if ("code" in result) return result;
    events.push(result);
    expected = result.seq + 1;
  }
  return events;
}

/** Validate one batch object strictly: fields, types, timestamps, and bounds. */
export function validateCoAgentCaptureBatch(value: unknown): CoAgentCaptureBatchValidation {
  if (!isRecord(value))
    return { ok: false, code: "spool_corrupt", message: "capture batch must be an object" };
  if (value.schema !== CO_AGENT_CAPTURE_SPOOL_SCHEMA) {
    return { ok: false, code: "spool_corrupt", message: "unknown capture batch schema" };
  }
  const unknown = unknownField(value, CAPTURE_BATCH_FIELDS, "capture batch");
  if (unknown !== undefined) return { ok: false, code: "spool_corrupt", message: unknown };
  if (!validPositiveInteger(value.seq)) {
    return {
      ok: false,
      code: "spool_corrupt",
      message: "capture batch seq must be a positive integer",
    };
  }
  if (!validTimestamp(value.at)) {
    return {
      ok: false,
      code: "spool_corrupt",
      message: "capture batch at must be an ISO timestamp",
    };
  }
  const entries = validateEntryList(value.entries);
  if ("code" in entries) return { ok: false, ...entries };
  const events = validateEventList(value.events);
  if ("code" in events) return { ok: false, ...events };
  if (entries.length === 0 && events.length === 0) {
    return { ok: false, code: "spool_corrupt", message: "capture batch is empty" };
  }
  return {
    ok: true,
    batch: {
      schema: CO_AGENT_CAPTURE_SPOOL_SCHEMA,
      seq: value.seq,
      at: value.at,
      entries,
      events,
    },
  };
}

/** Encode one batch as a canonical JSONL line bounded to 1 MiB. */
export function encodeCoAgentCaptureBatch(batch: unknown): CoAgentCaptureEncodeResult {
  const validated = validateCoAgentCaptureBatch(batch);
  if (!validated.ok) return validated;
  const line = `${canonicalJson(validated.batch)}\n`;
  const bytes = Buffer.byteLength(line, "utf8");
  if (bytes > CO_AGENT_CAPTURE_LINE_MAX_BYTES) {
    return {
      ok: false,
      code: "event_too_large",
      message: `capture batch exceeded ${CO_AGENT_CAPTURE_LINE_MAX_BYTES} bytes`,
    };
  }
  return { ok: true, line, bytes };
}

/** Encode a terminal failure marker line, bounded so it can always be written. */
export function encodeCoAgentCaptureFailure(input: {
  code: CoAgentCaptureFailureCode;
  message: string;
  at?: string;
}): string {
  const code = isCoAgentCaptureFailureCode(input.code) ? input.code : "spool_corrupt";
  const line = `${canonicalJson({
    schema: CO_AGENT_CAPTURE_FAILURE_SCHEMA,
    code,
    message: boundedText(input.message),
    at: input.at ?? new Date().toISOString(),
  })}\n`;
  return line;
}

function failureResult(
  batches: CoAgentCaptureBatch[],
  validBytes: number,
  tornTail: boolean,
  issue: CoAgentCaptureIssue,
  now: string,
): CoAgentCaptureSpoolResult {
  return {
    ok: false,
    batches,
    tornTail,
    validBytes,
    failure: {
      failedAt: now,
      code: issue.code,
      message: boundedText(issue.message),
    },
  };
}

function parseFailureMarker(
  value: Record<string, unknown>,
): { code: CoAgentCaptureFailureCode; message: string; at?: string } | undefined {
  if (value.schema !== CO_AGENT_CAPTURE_FAILURE_SCHEMA) return undefined;
  const unknown = unknownField(value, CAPTURE_FAILURE_FIELDS, "capture failure");
  if (unknown !== undefined) return undefined;
  if (!isCoAgentCaptureFailureCode(value.code) || typeof value.message !== "string")
    return undefined;
  return {
    code: value.code,
    // Marker text is child-supplied and may echo content; keep only code and time.
    message: boundedText(`child capture failed with ${value.code}`),
    ...(validTimestamp(value.at) ? { at: value.at } : {}),
  };
}

/** Parse one JSONL spool body, keeping the valid prefix and bounding failures. */
export function parseCoAgentCaptureSpool(
  content: string | Buffer,
  now: string = new Date().toISOString(),
): CoAgentCaptureSpoolResult {
  const buffer = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
  const batches: CoAgentCaptureBatch[] = [];
  let nextBatch = 1;
  let nextEntry = 1;
  let nextEvent = 1;
  let offset = 0;
  let lineNumber = 0;
  let tornTail = false;
  while (offset < buffer.length) {
    const newline = buffer.indexOf(0x0a, offset);
    if (newline === -1) {
      tornTail = true;
      break;
    }
    const lineBuffer = buffer.subarray(offset, newline);
    lineNumber += 1;
    if (lineBuffer.length + 1 > CO_AGENT_CAPTURE_LINE_MAX_BYTES) {
      return failureResult(
        batches,
        offset,
        false,
        {
          code: "event_too_large",
          message: `capture line exceeded ${CO_AGENT_CAPTURE_LINE_MAX_BYTES} bytes`,
        },
        now,
      );
    }
    if (lineBuffer.length === 0) {
      return failureResult(
        batches,
        offset,
        false,
        { code: "spool_corrupt", message: `capture spool line ${lineNumber} is empty` },
        now,
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(lineBuffer.toString("utf8")) as unknown;
    } catch {
      return failureResult(
        batches,
        offset,
        false,
        { code: "spool_corrupt", message: `capture spool line ${lineNumber} is not valid JSON` },
        now,
      );
    }
    if (isRecord(parsed)) {
      const marker = parseFailureMarker(parsed);
      if (marker !== undefined) {
        return failureResult(
          batches,
          offset,
          false,
          { code: marker.code, message: marker.message },
          marker.at ?? now,
        );
      }
    }
    const validated = validateCoAgentCaptureBatch(parsed);
    if (!validated.ok) {
      return failureResult(
        batches,
        offset,
        false,
        { code: validated.code, message: validated.message },
        now,
      );
    }
    const batch = validated.batch;
    if (batch.seq !== nextBatch) {
      return failureResult(
        batches,
        offset,
        false,
        {
          code: "sequence_gap",
          message: `expected capture batch seq ${nextBatch}, got ${batch.seq}`,
        },
        now,
      );
    }
    const firstEntry = batch.entries[0]?.seq;
    if (firstEntry !== undefined && firstEntry !== nextEntry) {
      return failureResult(
        batches,
        offset,
        false,
        {
          code: "sequence_gap",
          message: `expected capture entry seq ${nextEntry}, got ${firstEntry}`,
        },
        now,
      );
    }
    const firstEvent = batch.events[0]?.seq;
    if (firstEvent !== undefined && firstEvent !== nextEvent) {
      return failureResult(
        batches,
        offset,
        false,
        {
          code: "sequence_gap",
          message: `expected capture event seq ${nextEvent}, got ${firstEvent}`,
        },
        now,
      );
    }
    batches.push(batch);
    nextBatch += 1;
    if (batch.entries.length > 0) nextEntry = (batch.entries.at(-1)?.seq ?? 0) + 1;
    if (batch.events.length > 0) nextEvent = (batch.events.at(-1)?.seq ?? 0) + 1;
    offset = newline + 1;
  }
  return { ok: true, batches, tornTail, validBytes: offset };
}

/** Bounded spool bytes read result, shared by import and the child capture loader. */
export type CoAgentCaptureSpoolBytes =
  | { ok: true; bytes: Buffer; truncated: boolean }
  | { ok: false; reason: "missing" | "unreadable"; message: string };

/**
 * Read at most `CO_AGENT_CAPTURE_SPOOL_READ_MAX_BYTES` from one spool file
 * without following symlinks or reading non-regular files. A larger file keeps
 * its bounded prefix and reports `truncated` so callers can fail capture
 * without truncating or mutating the existing spool.
 */
export function readCoAgentCaptureSpoolBytes(filePath: string): CoAgentCaptureSpoolBytes {
  let expectedSize: number;
  try {
    const stats = lstatSync(filePath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      return {
        ok: false,
        reason: "unreadable",
        message: boundedText(`capture spool is not a regular file: ${filePath}`),
      };
    }
    expectedSize = stats.size;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return {
        ok: false,
        reason: "missing",
        message: boundedText(`capture spool is missing: ${filePath}`),
      };
    }
    return {
      ok: false,
      reason: "unreadable",
      message: boundedText(
        `capture spool is unreadable: ${error instanceof Error ? error.message : String(error)}`,
      ),
    };
  }
  let fd: number;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (error) {
    return {
      ok: false,
      reason: "unreadable",
      message: boundedText(
        `capture spool is unreadable: ${error instanceof Error ? error.message : String(error)}`,
      ),
    };
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) {
      return {
        ok: false,
        reason: "unreadable",
        message: boundedText(`capture spool is not a regular file: ${filePath}`),
      };
    }
    const size = opened.size;
    const limit = Math.min(Math.max(size, expectedSize), CO_AGENT_CAPTURE_SPOOL_READ_MAX_BYTES);
    const buffer = Buffer.alloc(limit);
    let offset = 0;
    while (offset < limit) {
      const read = readSync(fd, buffer, offset, limit - offset, offset);
      if (read <= 0) break;
      offset += read;
    }
    return {
      ok: true,
      bytes: buffer.subarray(0, offset),
      truncated: size > CO_AGENT_CAPTURE_SPOOL_READ_MAX_BYTES,
    };
  } catch (error) {
    return {
      ok: false,
      reason: "unreadable",
      message: boundedText(
        `capture spool is unreadable: ${error instanceof Error ? error.message : String(error)}`,
      ),
    };
  } finally {
    closeSync(fd);
  }
}

/** Read and parse a spool file, mapping filesystem failures to capture failures. */
export function readCoAgentCaptureSpoolFile(
  filePath: string,
  now: string = new Date().toISOString(),
): CoAgentCaptureSpoolResult {
  const read = readCoAgentCaptureSpoolBytes(filePath);
  if (!read.ok) {
    return failureResult(
      [],
      0,
      false,
      {
        code: read.reason === "missing" ? "spool_missing" : "spool_unreadable",
        message: read.message,
      },
      now,
    );
  }
  const parsed = parseCoAgentCaptureSpool(read.bytes, now);
  if (!read.truncated) return parsed;
  return failureResult(
    parsed.batches,
    parsed.validBytes,
    parsed.tornTail,
    {
      code: "event_too_large",
      message: `capture spool exceeded ${CO_AGENT_CAPTURE_SPOOL_READ_MAX_BYTES} bytes`,
    },
    now,
  );
}

/** Role of one captured Pi entry, from `entry.message.role` or `entry.role`. */
export function coAgentCaptureEntryRole(entry: Record<string, unknown>): string | undefined {
  const message = entry.message;
  if (isRecord(message) && typeof message.role === "string" && message.role.length > 0) {
    return message.role;
  }
  return typeof entry.role === "string" && entry.role.length > 0 ? entry.role : undefined;
}

/** Derive prompt/response/first/last links for one attempt's imported entry range. */
export function deriveCoAgentAttemptEntryLinks(
  entries: readonly CoAgentCaptureLinkEntry[],
): CoAgentAttemptEntryLinks {
  const links: CoAgentAttemptEntryLinks = {};
  if (entries.length === 0) return links;
  const first = entries[0]?.entryId;
  const last = entries.at(-1)?.entryId;
  if (first !== undefined) links.first = first;
  if (last !== undefined) links.last = last;
  for (const item of entries) {
    if (coAgentCaptureEntryRole(item.entry) === "user") {
      links.prompt = item.entryId;
      break;
    }
  }
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const item = entries[index];
    if (item !== undefined && coAgentCaptureEntryRole(item.entry) === "assistant") {
      links.response = item.entryId;
      break;
    }
  }
  return links;
}
