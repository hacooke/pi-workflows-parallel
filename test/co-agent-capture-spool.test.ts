import { statSync, truncateSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CO_AGENT_CAPTURE_DATA_MAX_BYTES,
  CO_AGENT_CAPTURE_FAILURE_MESSAGE_MAX_BYTES,
  CO_AGENT_CAPTURE_LINE_MAX_BYTES,
  CO_AGENT_CAPTURE_SPOOL_READ_MAX_BYTES,
  CO_AGENT_CAPTURE_SPOOL_SCHEMA,
  boundedCoAgentCaptureFailureMessage,
  deriveCoAgentAttemptEntryLinks,
  encodeCoAgentCaptureBatch,
  encodeCoAgentCaptureFailure,
  parseCoAgentCaptureSpool,
  readCoAgentCaptureSpoolBytes,
  readCoAgentCaptureSpoolFile,
  validateCoAgentCaptureBatch,
  type CoAgentCaptureBatch,
} from "../src/workflows/co-agent/capture.js";
import {
  CO_AGENT_CAPTURE_SPOOL_EXTENSION,
  coAgentCaptureSpoolPath,
  coAgentSessionSpoolFile,
} from "../src/workflows/co-agent/session.js";
import type { WorkflowSessionEventType } from "../src/workflows/types.js";

const NOW = "2026-12-12T10:00:00.000Z";
const tempDirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "piw-capture-spool-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

function entry(seq: number, id = `entry-${seq}`, role = "assistant") {
  return {
    seq,
    at: NOW,
    entry: { id, type: "message", message: { role, content: `body-${seq}` } },
  };
}

function event(
  seq: number,
  type: WorkflowSessionEventType = "turn_started",
  payload: Record<string, unknown> = { turnIndex: 1 },
) {
  return { seq, at: NOW, turnId: "t1", type, payload };
}

function batch(seq: number, overrides: Partial<CoAgentCaptureBatch> = {}): CoAgentCaptureBatch {
  return {
    schema: CO_AGENT_CAPTURE_SPOOL_SCHEMA,
    seq,
    at: NOW,
    entries: [entry(seq)],
    events: [event(seq, "turn_started", { turnIndex: seq })],
    ...overrides,
  };
}

function encodeLines(batches: CoAgentCaptureBatch[]): string {
  return batches
    .map((item) => {
      const encoded = encodeCoAgentCaptureBatch(item);
      if (!encoded.ok) throw new Error(encoded.message);
      return encoded.line;
    })
    .join("");
}

describe("co-agent capture spool format", () => {
  it("encodes and parses contiguous multi-batch JSONL", () => {
    const lines = encodeLines([batch(1), batch(2)]);
    const parsed = parseCoAgentCaptureSpool(lines, NOW);
    expect(parsed).toEqual({
      ok: true,
      batches: [batch(1), batch(2)],
      tornTail: false,
      validBytes: Buffer.byteLength(lines, "utf8"),
    });
  });

  it("rejects unknown fields, event types, and incremental deltas", () => {
    expect(validateCoAgentCaptureBatch({ ...batch(1), owner: { kind: "step" } })).toMatchObject({
      ok: false,
      code: "spool_corrupt",
    });
    expect(
      validateCoAgentCaptureBatch(batch(1, { events: [event(1, "unknown_type" as never)] })),
    ).toMatchObject({ ok: false, code: "spool_corrupt" });
    expect(
      validateCoAgentCaptureBatch(
        batch(1, {
          events: [
            event(1, "assistant_event", {
              type: "text_delta",
              contentIndex: 0,
              delta: "x",
            }),
          ],
        }),
      ),
    ).toMatchObject({ ok: false, code: "spool_corrupt" });
    expect(validateCoAgentCaptureBatch(batch(1, { entries: [], events: [] }))).toMatchObject({
      ok: false,
      code: "spool_corrupt",
    });
  });

  it("enforces the 1 MiB line and 64 KiB item data bounds", () => {
    const largePayload = {
      seq: 1,
      at: NOW,
      type: "tool_execution_finished",
      payload: { toolName: "read", result: "x".repeat(CO_AGENT_CAPTURE_DATA_MAX_BYTES) },
    };
    expect(
      validateCoAgentCaptureBatch(batch(1, { events: [largePayload as never] })),
    ).toMatchObject({ ok: false, code: "data_too_large" });
    const largeEntry = {
      seq: 1,
      at: NOW,
      entry: { id: "big", content: "x".repeat(CO_AGENT_CAPTURE_DATA_MAX_BYTES) },
    };
    expect(
      validateCoAgentCaptureBatch(batch(1, { entries: [largeEntry], events: [] })),
    ).toMatchObject({ ok: false, code: "data_too_large" });

    // Many individually valid events make a batch line exceed 1 MiB.
    const many = Array.from({ length: 40 }, (_, index) =>
      event(index + 1, "assistant_event", {
        type: "text_end",
        contentIndex: 0,
        content: "x".repeat(30 * 1024),
      }),
    );
    expect(validateCoAgentCaptureBatch(batch(1, { entries: [], events: many }))).toMatchObject({
      ok: true,
    });
    expect(encodeCoAgentCaptureBatch(batch(1, { entries: [], events: many }))).toMatchObject({
      ok: false,
      code: "event_too_large",
    });
  });

  it("drops a torn trailing line and rejects corrupt or gapped complete lines", () => {
    const first = encodeLines([batch(1)]);
    const torn = parseCoAgentCaptureSpool(`${first}{"schema":"partial`, NOW);
    expect(torn).toMatchObject({ ok: true, batches: [batch(1)], tornTail: true });
    expect(torn.validBytes).toBe(Buffer.byteLength(first, "utf8"));

    const corrupt = parseCoAgentCaptureSpool(`${first}not-json\n`, NOW);
    expect(corrupt).toMatchObject({
      ok: false,
      batches: [batch(1)],
      failure: { code: "spool_corrupt" },
    });
    expect(corrupt.tornTail).toBe(false);
    expect(corrupt.validBytes).toBe(Buffer.byteLength(first, "utf8"));

    const gap = parseCoAgentCaptureSpool(`${first}${encodeLines([batch(3)])}`, NOW);
    expect(gap).toMatchObject({
      ok: false,
      batches: [batch(1)],
      failure: { code: "sequence_gap" },
    });

    const entryGap = parseCoAgentCaptureSpool(
      `${encodeLines([batch(1, { entries: [entry(2)], events: [] })])}`,
      NOW,
    );
    expect(entryGap).toMatchObject({
      ok: false,
      batches: [],
      failure: { code: "sequence_gap" },
    });
    const eventGap = parseCoAgentCaptureSpool(
      `${encodeLines([batch(1, { entries: [], events: [event(2)] })])}`,
      NOW,
    );
    expect(eventGap).toMatchObject({
      ok: false,
      batches: [],
      failure: { code: "sequence_gap" },
    });
  });

  it("reads a terminal failure marker bounded and maps missing/unreadable files", async () => {
    const first = encodeLines([batch(1)]);
    const marker = encodeCoAgentCaptureFailure({
      code: "data_too_large",
      message: "x".repeat(CO_AGENT_CAPTURE_FAILURE_MESSAGE_MAX_BYTES * 2),
      at: NOW,
    });
    const failed = parseCoAgentCaptureSpool(`${first}${marker}`, NOW);
    expect(failed).toMatchObject({
      ok: false,
      batches: [batch(1)],
      failure: { code: "data_too_large", failedAt: NOW },
    });
    if (!failed.ok) {
      expect(Buffer.byteLength(failed.failure.message, "utf8")).toBeLessThanOrEqual(
        CO_AGENT_CAPTURE_FAILURE_MESSAGE_MAX_BYTES,
      );
    }
    expect(
      Buffer.byteLength(
        boundedCoAgentCaptureFailureMessage(
          "y".repeat(CO_AGENT_CAPTURE_FAILURE_MESSAGE_MAX_BYTES * 2),
        ),
      ),
    ).toBeLessThanOrEqual(CO_AGENT_CAPTURE_FAILURE_MESSAGE_MAX_BYTES);
    const multibyte = boundedCoAgentCaptureFailureMessage(
      "😀".repeat(CO_AGENT_CAPTURE_FAILURE_MESSAGE_MAX_BYTES),
    );
    expect(Buffer.byteLength(multibyte, "utf8")).toBeLessThanOrEqual(
      CO_AGENT_CAPTURE_FAILURE_MESSAGE_MAX_BYTES,
    );
    expect(multibyte.endsWith("...")).toBe(true);
    expect(multibyte).not.toContain("\uFFFD");

    const dir = await tempDir();
    const missing = readCoAgentCaptureSpoolFile(path.join(dir, "missing.jsonl"), NOW);
    expect(missing).toMatchObject({ ok: false, failure: { code: "spool_missing" } });

    const unreadablePath = path.join(dir, "dir.jsonl");
    await writeFile(path.join(dir, "placeholder"), "");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(unreadablePath);
    const unreadable = readCoAgentCaptureSpoolFile(unreadablePath, NOW);
    expect(unreadable).toMatchObject({ ok: false, failure: { code: "spool_unreadable" } });
  });

  it("resolves contained spool paths and overlong lines fail bounded", () => {
    const dir = path.resolve("/tmp/piw-spool-path-test");
    expect(coAgentCaptureSpoolPath({ spoolDir: dir, sessionId: "session-1" })).toBe(
      path.join(dir, `session-1${CO_AGENT_CAPTURE_SPOOL_EXTENSION}`),
    );
    expect(
      coAgentSessionSpoolFile({ sessionId: "session-1", sessionDir: "/tmp/piw-session" }),
    ).toBe(path.join("/tmp/piw-session", "capture", "session-1.jsonl"));
    expect(() => coAgentCaptureSpoolPath({ spoolDir: "relative", sessionId: "ok" })).toThrow();
    expect(() => coAgentCaptureSpoolPath({ spoolDir: dir, sessionId: "bad id" })).toThrow();

    const oversized = `${"x".repeat(CO_AGENT_CAPTURE_LINE_MAX_BYTES)}\n`;
    expect(parseCoAgentCaptureSpool(oversized, NOW)).toMatchObject({
      ok: false,
      failure: { code: "event_too_large" },
    });
  });

  it("derives attempt links from nested or direct role fields", () => {
    expect(
      deriveCoAgentAttemptEntryLinks([
        { entryId: "p", entry: { message: { role: "user" } } },
        { entryId: "tool", entry: { role: "toolResult" } },
        { entryId: "r1", entry: { message: { role: "assistant" } } },
        { entryId: "r2", entry: { role: "assistant" } },
      ]),
    ).toEqual({ first: "p", last: "r2", prompt: "p", response: "r2" });
    expect(deriveCoAgentAttemptEntryLinks([])).toEqual({});
  });

  it("bounds reads of an oversized spool, keeps its valid prefix, and never mutates it", async () => {
    const dir = await tempDir();
    const file = path.join(dir, "huge.jsonl");
    const valid = encodeLines([batch(1)]);
    await writeFile(file, valid, "utf8");
    truncateSync(file, CO_AGENT_CAPTURE_SPOOL_READ_MAX_BYTES + 1024);
    const before = statSync(file).size;

    const bytes = readCoAgentCaptureSpoolBytes(file);
    expect(bytes.ok).toBe(true);
    if (bytes.ok) {
      expect(bytes.truncated).toBe(true);
      expect(bytes.bytes.length).toBeLessThanOrEqual(CO_AGENT_CAPTURE_SPOOL_READ_MAX_BYTES);
    }
    const result = readCoAgentCaptureSpoolFile(file, NOW);
    expect(result).toMatchObject({
      ok: false,
      batches: [batch(1)],
      failure: { code: "event_too_large" },
    });
    if (!result.ok) {
      expect(Buffer.byteLength(result.failure.message, "utf8")).toBeLessThanOrEqual(
        CO_AGENT_CAPTURE_FAILURE_MESSAGE_MAX_BYTES,
      );
    }
    expect(statSync(file).size).toBe(before);
  });

  it("redacts raw field names, event types, and marker text from failures", () => {
    const secret = "SECRET-CONTENT-MARKER";
    const unknownField = validateCoAgentCaptureBatch({
      ...batch(1),
      [secret]: true,
    });
    expect(unknownField).toMatchObject({ ok: false, code: "spool_corrupt" });
    if (!unknownField.ok) {
      expect(unknownField.message).not.toContain(secret);
      expect(unknownField.message.length).toBeLessThanOrEqual(
        CO_AGENT_CAPTURE_FAILURE_MESSAGE_MAX_BYTES,
      );
    }
    const unknownEvent = validateCoAgentCaptureBatch(
      batch(1, { events: [event(1, secret as never)] }),
    );
    expect(unknownEvent).toMatchObject({ ok: false, code: "spool_corrupt" });
    if (!unknownEvent.ok) expect(unknownEvent.message).not.toContain(secret);

    const marker = encodeCoAgentCaptureFailure({
      code: "spool_corrupt",
      message: `raw ${secret}`,
      at: NOW,
    });
    const parsed = parseCoAgentCaptureSpool(marker, NOW);
    expect(parsed).toMatchObject({ ok: false, failure: { code: "spool_corrupt", failedAt: NOW } });
    if (!parsed.ok) expect(parsed.failure.message).not.toContain(secret);
  });
});
