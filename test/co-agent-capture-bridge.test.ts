import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CO_AGENT_CAPTURE_FAILURE_MESSAGE_MAX_BYTES,
  CO_AGENT_CAPTURE_SPOOL_READ_MAX_BYTES,
  CO_AGENT_CAPTURE_SPOOL_SCHEMA,
  encodeCoAgentCaptureBatch,
  parseCoAgentCaptureSpool,
  type CoAgentCaptureBatch,
} from "../src/workflows/co-agent/capture.js";
import { CO_AGENT_REPORT_SCHEMA_ENV } from "../src/workflows/co-agent/report-schema.js";
import { CO_AGENT_SESSION_SPOOL_ENV } from "../src/workflows/co-agent/session.js";

const transport = vi.hoisted(() => ({
  getSelfSpawnRecordWithRetry: vi.fn(),
  messageCoAgentParent: vi.fn(),
  sendCoAgentMessage: vi.fn(),
}));

vi.mock("@hacooke/pi-co-agent", () => transport);

const { createCoAgentCapture } = await import("../src/extension/co-agent-capture.js");
const { default: coAgentWorkflowBridge } = await import("../src/extension/co-agent-bridge.js");

const SESSION_ID = "piw-co-agent-0123456789abcdef0123456789abcdef";
const savedEnv = new Map<string, string | undefined>();
const tempDirs: string[] = [];

type Context = {
  sessionManager: {
    getSessionId(): string;
    getSessionFile(): string | undefined;
    getLeafId(): string | null;
    getBranch(): Array<Record<string, unknown> & { id: string }>;
  };
};

type Handler = (event: unknown, ctx: Context) => unknown;

function fakePi() {
  const handlers = new Map<string, Handler[]>();
  let tool:
    | {
        name: string;
        execute: (
          toolCallId: string,
          params: { state: string; message?: string },
        ) => Promise<unknown>;
      }
    | undefined;
  const pi = {
    on(event: string, handler: Handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerTool(spec: typeof tool) {
      tool = spec;
    },
  } as unknown as ExtensionAPI;
  const emit = (event: string, payload: unknown, ctx: Context): void => {
    for (const handler of handlers.get(event) ?? []) handler(payload, ctx);
  };
  return { pi, handlers, emit, tool: () => tool };
}

function context(branch: Array<Record<string, unknown> & { id: string }>): Context {
  return {
    sessionManager: {
      getSessionId: () => SESSION_ID,
      getSessionFile: () => undefined,
      getLeafId: () => branch.at(-1)?.id ?? null,
      getBranch: () => branch,
    },
  };
}

async function tempSpool(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "piw-capture-bridge-"));
  tempDirs.push(dir);
  return dir;
}

function readBatches(spoolDir: string): CoAgentCaptureBatch[] {
  const actual = path.join(spoolDir, `${SESSION_ID}.jsonl`);
  const parsed = parseCoAgentCaptureSpool(readFileSync(actual));
  if (!parsed.ok) throw new Error(parsed.failure.message);
  return parsed.batches;
}

beforeEach(() => {
  for (const key of [
    CO_AGENT_SESSION_SPOOL_ENV,
    CO_AGENT_REPORT_SCHEMA_ENV,
    "PI_WORKFLOWS_CO_AGENT_SESSION_DIR",
  ]) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  transport.getSelfSpawnRecordWithRetry.mockReset();
  transport.messageCoAgentParent.mockReset();
  transport.sendCoAgentMessage.mockReset();
});

afterEach(async () => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("child co-agent capture hooks", () => {
  it("captures settled entries and normalized events without token deltas", async () => {
    const spoolDir = await tempSpool();
    const { pi, emit } = fakePi();
    const controller = createCoAgentCapture(pi, { [CO_AGENT_SESSION_SPOOL_ENV]: spoolDir });
    expect(controller.enabled).toBe(true);
    const branch: Array<Record<string, unknown> & { id: string }> = [];
    const ctx = context(branch);
    emit("session_start", { type: "session_start" }, ctx);

    branch.push({
      id: "user-entry",
      message: { role: "user", content: "hello", timestamp: 1 },
    });
    emit("turn_start", { turnIndex: 1 }, ctx);
    const assistant = { id: "assistant-message", role: "assistant", timestamp: 2 };
    emit("message_start", { message: assistant }, ctx);
    emit(
      "message_update",
      { message: assistant, assistantMessageEvent: { type: "start", partial: assistant } },
      ctx,
    );
    emit(
      "message_update",
      {
        message: assistant,
        assistantMessageEvent: {
          type: "text_delta",
          contentIndex: 0,
          delta: "secret",
          partial: assistant,
        },
      },
      ctx,
    );
    emit(
      "message_update",
      {
        message: assistant,
        assistantMessageEvent: {
          type: "text_end",
          contentIndex: 0,
          content: "done",
          partial: assistant,
        },
      },
      ctx,
    );
    emit(
      "message_update",
      {
        message: assistant,
        assistantMessageEvent: {
          type: "toolcall_end",
          contentIndex: 1,
          toolCall: { id: "tool-1", name: "read" },
          partial: assistant,
        },
      },
      ctx,
    );
    emit("message_end", { message: assistant }, ctx);
    emit(
      "tool_execution_start",
      { toolCallId: "tool-1", toolName: "read", args: { path: "a" } },
      ctx,
    );
    emit("tool_execution_update", { toolCallId: "tool-1", partialResult: "ignored" }, ctx);
    emit(
      "tool_execution_end",
      { toolCallId: "tool-1", toolName: "read", result: { text: "ok" }, isError: false },
      ctx,
    );
    branch.push({ id: "assistant-entry", message: assistant });
    emit("turn_end", { turnIndex: 1, message: assistant }, ctx);
    // Repeated synchronized hooks never duplicate entries or events.
    emit("agent_start", {}, ctx);
    emit("agent_settled", {}, ctx);

    const [first] = readBatches(spoolDir);
    expect(first?.schema).toBe(CO_AGENT_CAPTURE_SPOOL_SCHEMA);
    expect(first?.entries.map((item) => item.entry.id)).toEqual(["user-entry", "assistant-entry"]);
    expect(first?.events.map((item) => item.type)).toEqual([
      "turn_started",
      "message_started",
      "assistant_event",
      "assistant_event",
      "assistant_event",
      "message_finished",
      "tool_execution_started",
      "tool_execution_finished",
      "turn_finished",
    ]);
    expect(
      first?.events.some(
        (item) =>
          item.type === "assistant_event" &&
          ["text_delta", "thinking_delta", "toolcall_delta"].includes(String(item.payload.type)),
      ),
    ).toBe(false);
    expect(first?.events.find((item) => item.type === "message_finished")?.payload).toEqual({
      role: "assistant",
      settled: true,
      entryId: "assistant-entry",
    });
    expect(first?.events.at(-1)?.payload).toMatchObject({
      messageId: "m1",
      toolCallIds: ["tool-1"],
    });

    // A second turn lands in a second contiguous batch.
    branch.push({ id: "user-2", message: { role: "user", content: "again", timestamp: 3 } });
    emit("turn_start", { turnIndex: 2 }, ctx);
    const secondMessage = { id: "assistant-2", role: "assistant", timestamp: 4 };
    emit("message_start", { message: secondMessage }, ctx);
    emit("message_end", { message: secondMessage }, ctx);
    branch.push({ id: "assistant-entry-2", message: secondMessage });
    emit("turn_end", { turnIndex: 2, message: secondMessage }, ctx);
    emit("session_shutdown", {}, ctx);

    const batches = readBatches(spoolDir);
    expect(batches.map((item) => item.seq)).toEqual([1, 2]);
    const entrySeqs = batches.flatMap((item) => item.entries.map((entry) => entry.seq));
    const eventSeqs = batches.flatMap((item) => item.events.map((event) => event.seq));
    expect(entrySeqs).toEqual([1, 2, 3, 4]);
    expect(eventSeqs).toEqual(eventSeqs.map((_, index) => index + 1));
  });

  it("is a complete no-op when the spool environment is absent or blank", async () => {
    const { pi, handlers, emit } = fakePi();
    const controller = createCoAgentCapture(pi, { [CO_AGENT_SESSION_SPOOL_ENV]: "   " });
    expect(controller.enabled).toBe(false);
    expect(handlers.size).toBe(0);
    expect(() => controller.flush()).not.toThrow();
    expect(() => emit("turn_start", { turnIndex: 1 }, context([]))).not.toThrow();
  });

  it("contains spool errors in hooks and flush", async () => {
    const dir = await tempSpool();
    const blocker = path.join(dir, "not-a-directory");
    await writeFile(blocker, "x");
    const { pi, emit } = fakePi();
    const controller = createCoAgentCapture(pi, { [CO_AGENT_SESSION_SPOOL_ENV]: blocker });
    const branch: Array<Record<string, unknown> & { id: string }> = [];
    const ctx = context(branch);
    expect(() => emit("session_start", {}, ctx)).not.toThrow();
    expect(() => emit("turn_start", { turnIndex: 1 }, ctx)).not.toThrow();
    branch.push({ id: "entry", message: { role: "assistant", timestamp: 1 } });
    expect(() => emit("turn_end", { turnIndex: 1, message: {} }, ctx)).not.toThrow();
    expect(() => controller.flush()).not.toThrow();
  });

  it("resumes correlation ids past the valid spool prefix", async () => {
    const spoolDir = await tempSpool();
    const prefix: CoAgentCaptureBatch = {
      schema: CO_AGENT_CAPTURE_SPOOL_SCHEMA,
      seq: 1,
      at: "2026-12-12T10:00:00.000Z",
      entries: [],
      events: [
        {
          seq: 1,
          at: "2026-12-12T10:00:00.000Z",
          turnId: "t1",
          type: "turn_started",
          payload: { turnIndex: 1 },
        },
        {
          seq: 2,
          at: "2026-12-12T10:00:00.000Z",
          turnId: "t1",
          messageId: "m1",
          type: "message_started",
          payload: { role: "assistant" },
        },
        {
          seq: 3,
          at: "2026-12-12T10:00:00.000Z",
          turnId: "t1",
          messageId: "m1",
          type: "assistant_event",
          payload: { type: "text_end", contentIndex: 0, content: "old" },
        },
        {
          seq: 4,
          at: "2026-12-12T10:00:00.000Z",
          turnId: "t1",
          messageId: "m1",
          type: "message_finished",
          payload: { role: "assistant", settled: true },
        },
        {
          seq: 5,
          at: "2026-12-12T10:00:00.000Z",
          turnId: "t1",
          type: "turn_finished",
          payload: { turnIndex: 1, stopReason: "completed" },
        },
      ],
    };
    const encoded = encodeCoAgentCaptureBatch(prefix);
    if (!encoded.ok) throw new Error(encoded.message);
    await writeFile(path.join(spoolDir, `${SESSION_ID}.jsonl`), encoded.line);

    const { pi, emit } = fakePi();
    createCoAgentCapture(pi, { [CO_AGENT_SESSION_SPOOL_ENV]: spoolDir });
    const branch: Array<Record<string, unknown> & { id: string }> = [];
    const ctx = context(branch);
    emit("session_start", {}, ctx);
    branch.push({ id: "user-2", message: { role: "user", content: "next", timestamp: 3 } });
    emit("turn_start", { turnIndex: 2 }, ctx);
    const message = { id: "assistant-2", role: "assistant", timestamp: 4 };
    emit("message_start", { message }, ctx);
    emit(
      "message_update",
      {
        message,
        assistantMessageEvent: {
          type: "text_end",
          contentIndex: 0,
          content: "new",
          partial: message,
        },
      },
      ctx,
    );
    emit("message_end", { message }, ctx);
    branch.push({ id: "assistant-entry-2", message });
    emit("turn_end", { turnIndex: 2, message }, ctx);
    emit("session_shutdown", {}, ctx);

    const batches = readBatches(spoolDir);
    const resumed = batches.slice(1).flatMap((item) => item.events);
    expect(resumed.map((item) => item.turnId)).toEqual(["t2", "t2", "t2", "t2", "t2"]);
    expect(resumed.map((item) => item.messageId)).toEqual([undefined, "m2", "m2", "m2", undefined]);
  });

  it("drops a torn tail, resumes sequence numbers, and skips already recorded entries", async () => {
    const spoolDir = await tempSpool();
    const file = path.join(spoolDir, `${SESSION_ID}.jsonl`);
    const existing: CoAgentCaptureBatch = {
      schema: CO_AGENT_CAPTURE_SPOOL_SCHEMA,
      seq: 1,
      at: "2026-12-12T10:00:00.000Z",
      entries: [
        {
          seq: 1,
          at: "2026-12-12T10:00:00.000Z",
          entry: { id: "old-entry", message: { role: "user", content: "old" } },
        },
      ],
      events: [
        {
          seq: 1,
          at: "2026-12-12T10:00:00.000Z",
          turnId: "t1",
          type: "turn_started",
          payload: { turnIndex: 1 },
        },
      ],
    };
    const encoded = encodeCoAgentCaptureBatch(existing);
    if (!encoded.ok) throw new Error(encoded.message);
    await writeFile(file, `${encoded.line}{"schema":"torn`);
    const { pi, emit } = fakePi();
    createCoAgentCapture(pi, { [CO_AGENT_SESSION_SPOOL_ENV]: spoolDir });
    const branch: Array<Record<string, unknown> & { id: string }> = [];
    const ctx = context(branch);
    emit("session_start", {}, ctx);
    // Replaying an already spooled entry id must not duplicate it.
    branch.push({ id: "old-entry", message: { role: "user", content: "old" } });
    emit("turn_start", { turnIndex: 2 }, ctx);
    const message = { id: "new-message", role: "assistant", timestamp: 2 };
    emit("message_start", { message }, ctx);
    emit("message_end", { message }, ctx);
    branch.push({ id: "new-entry", message });
    emit("turn_end", { turnIndex: 2, message }, ctx);

    const batches = readBatches(spoolDir);
    expect(batches.map((item) => item.seq)).toEqual([1, 2]);
    expect(batches[1]?.entries.map((item) => item.seq)).toEqual([2]);
    expect(batches[1]?.entries.map((item) => item.entry.id)).toEqual(["new-entry"]);
    expect(batches[1]?.events[0]?.seq).toBe(2);
  });

  it("captures large entries as a bounded failure marker without throwing", async () => {
    const spoolDir = await tempSpool();
    const { pi, emit } = fakePi();
    createCoAgentCapture(pi, { [CO_AGENT_SESSION_SPOOL_ENV]: spoolDir });
    const branch: Array<Record<string, unknown> & { id: string }> = [];
    const ctx = context(branch);
    emit("session_start", {}, ctx);
    emit("turn_start", { turnIndex: 1 }, ctx);
    branch.push({
      id: "huge-entry",
      message: { role: "assistant", content: "x".repeat(70 * 1024) },
    });
    expect(() => emit("turn_end", { turnIndex: 1, message: {} }, ctx)).not.toThrow();
    const file = path.join(spoolDir, `${SESSION_ID}.jsonl`);
    const parsed = parseCoAgentCaptureSpool(readFileSync(file));
    expect(parsed).toMatchObject({ ok: false, failure: { code: "data_too_large" } });
  });
});

describe("child capture privacy and permissions", () => {
  const POSIX = process.platform !== "win32";

  it("creates the capture directory 0700 and spool files 0600, including failure markers", async () => {
    const root = await tempSpool();
    const spoolDir = path.join(root, "capture");
    const { pi, emit } = fakePi();
    createCoAgentCapture(pi, { [CO_AGENT_SESSION_SPOOL_ENV]: spoolDir });
    const branch: Array<Record<string, unknown> & { id: string }> = [];
    const ctx = context(branch);
    emit("session_start", {}, ctx);
    emit("turn_start", { turnIndex: 1 }, ctx);
    branch.push({ id: "entry", message: { role: "assistant", timestamp: 1 } });
    emit("turn_end", { turnIndex: 1, message: {} }, ctx);
    emit("session_shutdown", {}, ctx);
    const spool = path.join(spoolDir, `${SESSION_ID}.jsonl`);
    expect(existsSync(spool)).toBe(true);
    if (POSIX) {
      expect(lstatSync(spoolDir).mode & 0o777).toBe(0o700);
      expect(lstatSync(spool).mode & 0o777).toBe(0o600);
    }

    const failureRoot = await tempSpool();
    const failureDir = path.join(failureRoot, "capture");
    const failing = fakePi();
    createCoAgentCapture(failing.pi, { [CO_AGENT_SESSION_SPOOL_ENV]: failureDir });
    const failingBranch: Array<Record<string, unknown> & { id: string }> = [];
    const failingCtx = context(failingBranch);
    failing.emit("session_start", {}, failingCtx);
    failing.emit("turn_start", { turnIndex: 1 }, failingCtx);
    failingBranch.push({
      id: "huge",
      message: { role: "assistant", content: "x".repeat(70 * 1024) },
    });
    failing.emit("turn_end", { turnIndex: 1, message: {} }, failingCtx);
    failing.emit("session_shutdown", {}, failingCtx);
    const marker = path.join(failureDir, `${SESSION_ID}.jsonl`);
    expect(existsSync(marker)).toBe(true);
    if (POSIX) expect(lstatSync(marker).mode & 0o777).toBe(0o600);
    const parsed = parseCoAgentCaptureSpool(readFileSync(marker));
    expect(parsed).toMatchObject({ ok: false, failure: { code: "data_too_large" } });
    if (!parsed.ok) {
      expect(Buffer.byteLength(parsed.failure.message, "utf8")).toBeLessThanOrEqual(
        CO_AGENT_CAPTURE_FAILURE_MESSAGE_MAX_BYTES,
      );
    }
  });

  it("repairs an existing spool mode to 0600 before resuming capture", async () => {
    const spoolDir = await tempSpool();
    const spool = path.join(spoolDir, `${SESSION_ID}.jsonl`);
    await writeFile(spool, "", "utf8");
    if (POSIX) chmodSync(spool, 0o644);
    const { pi, emit } = fakePi();
    createCoAgentCapture(pi, { [CO_AGENT_SESSION_SPOOL_ENV]: spoolDir });
    const branch: Array<Record<string, unknown> & { id: string }> = [];
    const ctx = context(branch);
    emit("session_start", {}, ctx);
    emit("session_shutdown", {}, ctx);
    if (POSIX) expect(lstatSync(spool).mode & 0o777).toBe(0o600);
  });

  it("fails capture on an oversized existing spool without truncating or mutating it", async () => {
    const spoolDir = await tempSpool();
    const spool = path.join(spoolDir, `${SESSION_ID}.jsonl`);
    writeFileSync(spool, "", "utf8");
    truncateSync(spool, CO_AGENT_CAPTURE_SPOOL_READ_MAX_BYTES + 32);
    const beforeSize = lstatSync(spool).size;
    const { pi, emit } = fakePi();
    createCoAgentCapture(pi, { [CO_AGENT_SESSION_SPOOL_ENV]: spoolDir });
    const branch: Array<Record<string, unknown> & { id: string }> = [];
    const ctx = context(branch);
    emit("session_start", {}, ctx);
    emit("turn_start", { turnIndex: 1 }, ctx);
    branch.push({ id: "entry", message: { role: "assistant" } });
    emit("turn_end", { turnIndex: 1, message: {} }, ctx);
    emit("session_shutdown", {}, ctx);
    expect(lstatSync(spool).size).toBe(beforeSize);
    expect(readFileSync(spool).length).toBe(beforeSize);
  });

  it("refuses a symlinked capture spool without changing its target", async () => {
    const root = await tempSpool();
    const spoolDir = path.join(root, "capture");
    mkdirSync(spoolDir, { recursive: true, mode: 0o700 });
    const target = path.join(root, "pi-session.jsonl");
    await writeFile(target, '{"type":"session","id":"s1"}\n', "utf8");
    const spool = path.join(spoolDir, `${SESSION_ID}.jsonl`);
    symlinkSync(target, spool);
    const before = readFileSync(target, "utf8");

    const { pi, emit } = fakePi();
    createCoAgentCapture(pi, { [CO_AGENT_SESSION_SPOOL_ENV]: spoolDir });
    const branch: Array<Record<string, unknown> & { id: string }> = [];
    const ctx = context(branch);
    emit("session_start", {}, ctx);
    emit("turn_start", { turnIndex: 1 }, ctx);
    branch.push({ id: "entry", message: { role: "assistant" } });
    emit("turn_end", { turnIndex: 1, message: {} }, ctx);
    emit("session_shutdown", {}, ctx);

    expect(lstatSync(spool).isSymbolicLink()).toBe(true);
    expect(readFileSync(target, "utf8")).toBe(before);
  });
});

describe("bridge flush before terminal report", () => {
  it("flushes captured data before workflow_status delivers the report", async () => {
    const spoolDir = await tempSpool();
    process.env[CO_AGENT_SESSION_SPOOL_ENV] = spoolDir;
    const { pi, emit, tool } = fakePi();
    coAgentWorkflowBridge(pi);
    const branch: Array<Record<string, unknown> & { id: string }> = [];
    const ctx = context(branch);
    emit("session_start", { type: "session_start" }, ctx);
    emit("turn_start", { turnIndex: 1 }, ctx);
    const message = { id: "assistant-message", role: "assistant", timestamp: 2 };
    emit("message_start", { message }, ctx);
    emit("message_end", { message }, ctx);
    branch.push({ id: "assistant-entry", message });

    transport.getSelfSpawnRecordWithRetry.mockResolvedValue({
      key: "child-key",
      meta: { parentKey: "pi-workflows-run-r1" },
    });
    let capturedBeforeDelivery = false;
    transport.messageCoAgentParent.mockImplementation(async () => {
      const batches = readBatches(spoolDir);
      capturedBeforeDelivery =
        batches.length > 0 &&
        batches[0]?.entries.some((entry) => entry.entry.id === "assistant-entry") === true;
      return { ok: true, value: "inbox" };
    });
    const execute = tool()?.execute;
    if (!execute) throw new Error("workflow_status was not registered");
    const result = await execute("call-1", { state: "completed", message: "done" });
    expect(result).toMatchObject({
      content: [{ type: "text", text: expect.stringContaining("Reported") }],
    });
    expect(capturedBeforeDelivery).toBe(true);
    expect(existsSync(path.join(spoolDir, `${SESSION_ID}.jsonl`))).toBe(true);
  });
});
