/**
 * Child-side workflow bridge tests.
 *
 * The tool is exercised through a fake Pi extension API, but delivery is real:
 * a temp-dir `InboxStore` and a fake pi-co-agent backend, so the assertions are
 * about an actual durable report landing in the parent inbox (external
 * participant and terminal parent paths).
 */

import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  ackCoAgentMessages,
  getInboxStore,
  initCoAgentApi,
  receiveCoAgentMessages,
  registerBackendClass,
  type CoAgentBackend,
  type CoAgentHandle,
  type CoAgentResult,
  type CoAgentWaitResult,
  type InboxMessage,
  type SpawnParams,
  type TerminalInfo,
} from "@hacooke/pi-co-agent";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import coAgentWorkflowBridge, {
  buildCoAgentReport,
  reportCoAgentSessionIdentity,
  workflowStatusToolText,
  WORKFLOW_STATUS_TOOL_NAME,
} from "../src/extension/co-agent-bridge.js";
import { canonicalJson } from "../src/state/json.js";
import {
  CO_AGENT_MESSAGE_ONLY_SCHEMA_ENV_VALUE,
  CO_AGENT_REPORT_SCHEMA_ENV,
} from "../src/workflows/co-agent/report-schema.js";
import {
  coAgentSessionIdentity,
  CO_AGENT_SESSION_DIR_ENV,
  parseCoAgentSessionIdentity,
} from "../src/workflows/co-agent/session.js";
import {
  CO_AGENT_COMMS_TOOLS,
  CO_AGENT_REPORT_DATA_MAX_BYTES,
  CO_AGENT_REPORT_MESSAGE_MAX_BYTES,
  CO_AGENT_REPORT_SCHEMA,
  CO_AGENT_REPORT_STATES,
} from "../src/workflows/types.js";
import { MAX_UPDATE_DATA_BYTES } from "../src/workflows/updates.js";

const ORCHESTRATOR_KEY = "pi-workflows-run-r1";
const CHILD_ADDRESS = "t-self";
const CHILD_KEY = "co-agent-child";
const TERMINAL_PARENT_ADDRESS = "t-parent";

type ToolExecute = (
  toolCallId: string,
  params: { state: string; message?: string; data?: unknown },
) => Promise<{ content: { type: string; text: string }[]; isError?: boolean | undefined }>;

type Delivery = { backendId: string; prompt: string };

/** Mutable fake backend state, shared with the registered backend class. */
const fake: {
  selfAddress: string | undefined;
  names: Map<string, string>;
  prompts: Delivery[];
  sendPromptError: string | undefined;
} = {
  selfAddress: CHILD_ADDRESS,
  names: new Map([[CHILD_ADDRESS, CHILD_KEY]]),
  prompts: [],
  sendPromptError: undefined,
};

function ok<T>(value: T): CoAgentResult<T> {
  return { ok: true, value };
}

function fail<T>(error: string): CoAgentResult<T> {
  return { ok: false, error };
}

/** Backend that only supplies self identity and terminal lookup. */
class FakeBackend implements CoAgentBackend {
  readonly kind = "fake-bridge";

  getSelfTerminalId(): string | undefined {
    return fake.selfAddress;
  }

  spawn(_params: SpawnParams): Promise<CoAgentResult<CoAgentHandle>> {
    return Promise.resolve(fail("spawn is not used by the child bridge"));
  }

  sendPrompt(handle: CoAgentHandle, prompt: string): Promise<CoAgentResult<void>> {
    fake.prompts.push({ backendId: handle.backendId, prompt });
    if (fake.sendPromptError !== undefined) return Promise.resolve(fail(fake.sendPromptError));
    return Promise.resolve(ok(undefined));
  }

  read(): Promise<CoAgentResult<string>> {
    return Promise.resolve(fail("read is not used by the child bridge"));
  }

  getIdentity(handle: CoAgentHandle): Promise<CoAgentResult<CoAgentHandle>> {
    return Promise.resolve(ok({ backendId: handle.backendId, status: "running" }));
  }

  getTerminal(handle: CoAgentHandle): Promise<CoAgentResult<TerminalInfo>> {
    const name = fake.names.get(handle.backendId);
    return Promise.resolve(
      ok({ address: handle.backendId, state: "live", ...(name === undefined ? {} : { name }) }),
    );
  }

  waitFor(): Promise<CoAgentWaitResult> {
    return Promise.resolve({ outcome: "timeout" });
  }

  interrupt(): Promise<CoAgentResult<void>> {
    return Promise.resolve(ok(undefined));
  }

  kill(): Promise<CoAgentResult<void>> {
    return Promise.resolve(ok(undefined));
  }

  listTerminals(): Promise<CoAgentResult<TerminalInfo[]>> {
    return Promise.resolve(ok([]));
  }
}

let stateDir: string;
let store: Awaited<ReturnType<typeof getInboxStore>>;

/** Minimal registered tool spec, as the bridge hands it to Pi. */
type ToolSpec = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: ToolExecute;
};

type SessionStartHandler = (
  event: { type: "session_start"; reason: string },
  ctx: { sessionManager: { getSessionId(): string; getSessionFile(): string | undefined } },
) => Promise<unknown> | unknown;

let capturedSessionStart: SessionStartHandler | undefined;

/** Register the bridge against a fake Pi API and return its tool spec. */
function bridgeSpec(): ToolSpec {
  let captured: ToolSpec | undefined;
  const pi = {
    registerTool(spec: ToolSpec) {
      captured = spec;
    },
    on(event: string, handler: SessionStartHandler) {
      if (event === "session_start") capturedSessionStart = handler;
    },
  } as unknown as ExtensionAPI;
  coAgentWorkflowBridge(pi);
  if (!captured) throw new Error("the bridge did not register workflow_status");
  return captured;
}

/** Register the bridge and return the session_start handler it installed. */
function bridgeSessionStart(): SessionStartHandler {
  bridgeSpec();
  if (capturedSessionStart === undefined) {
    throw new Error("the bridge did not register a session_start handler");
  }
  return capturedSessionStart;
}

/** Register the bridge against a fake Pi API and return its tool executor. */
function bridgeTool(): ToolExecute {
  const spec = bridgeSpec();
  expect(spec.name).toBe(WORKFLOW_STATUS_TOOL_NAME);
  return spec.execute;
}

async function writeSpawnRecord(meta: { parentKey?: string; parent?: string }): Promise<void> {
  await store.setMeta(CHILD_KEY, { ...meta, spawnedAt: Date.now() });
}

/** Drain the orchestrator inbox (the durable parent) and ack it. */
async function drainParent(): Promise<InboxMessage[]> {
  const received = await receiveCoAgentMessages(ORCHESTRATOR_KEY);
  if (!received.ok) throw new Error(received.error);
  await ackCoAgentMessages(
    ORCHESTRATOR_KEY,
    received.value.map((message) => message.id),
  );
  return received.value;
}

beforeAll(async () => {
  stateDir = await mkdtemp(path.join(os.tmpdir(), "piw-co-agent-bridge-"));
  registerBackendClass("fake-bridge", FakeBackend);
  initCoAgentApi({ backend: "fake-bridge", stateDir });
  store = await getInboxStore();
  await store.ensureInbox(CHILD_KEY);
  await store.ensureInbox(ORCHESTRATOR_KEY);
  await writeSpawnRecord({ parentKey: ORCHESTRATOR_KEY });
});

afterAll(async () => {
  await rm(stateDir, { recursive: true, force: true });
});

beforeEach(async () => {
  fake.selfAddress = CHILD_ADDRESS;
  fake.prompts = [];
  fake.sendPromptError = undefined;
  delete process.env[CO_AGENT_REPORT_SCHEMA_ENV];
  await writeSpawnRecord({ parentKey: ORCHESTRATOR_KEY });
  await drainParent();
});

describe("report bounds", () => {
  it("reuses the workflow update data bound", () => {
    expect(CO_AGENT_REPORT_DATA_MAX_BYTES).toBe(MAX_UPDATE_DATA_BYTES);
  });
});

describe("workflow_status registration", () => {
  it("registers the tool name the runtime allowlist lists", () => {
    expect(WORKFLOW_STATUS_TOOL_NAME).toBe(CO_AGENT_COMMS_TOOLS[0]);
    expect(CO_AGENT_COMMS_TOOLS).toContain(WORKFLOW_STATUS_TOOL_NAME);
    expect(bridgeSpec().name).toBe(CO_AGENT_COMMS_TOOLS[0]);
  });

  it("exposes the state enum as a plain string enum for strict providers", () => {
    const parameters = bridgeSpec().parameters as {
      properties: Record<string, Record<string, unknown>>;
    };
    const state = parameters.properties.state ?? {};
    expect(state.type).toBe("string");
    expect(state.enum).toEqual([...CO_AGENT_REPORT_STATES]);
    // A property-level anyOf of `const` strings is what strict
    // OpenAI-compatible endpoints reject, so the schema must not use one.
    const serialised = JSON.stringify(parameters);
    expect(serialised).not.toContain("anyOf");
    expect(serialised).not.toContain('"const"');
  });
});

describe("workflow_status report validation", () => {
  it("builds a terminal report", () => {
    const result = buildCoAgentReport({ state: "completed", message: "all done", data: { ok: 1 } });
    expect(result).toEqual({
      ok: true,
      messageType: "report",
      report: {
        schema: CO_AGENT_REPORT_SCHEMA,
        state: "completed",
        message: "all done",
        data: { ok: 1 },
      },
    });
  });

  it("builds a progress report with an optional message", () => {
    expect(buildCoAgentReport({ state: "working" })).toEqual({
      ok: true,
      messageType: "steer",
      report: { schema: CO_AGENT_REPORT_SCHEMA, state: "working" },
    });
    expect(buildCoAgentReport({ state: "paused", message: "waiting for input" })).toEqual({
      ok: true,
      messageType: "steer",
      report: { schema: CO_AGENT_REPORT_SCHEMA, state: "paused", message: "waiting for input" },
    });
  });

  it("rejects non-object input", () => {
    for (const input of [null, 42, ["completed"]]) {
      expect(buildCoAgentReport(input)).toEqual({
        ok: false,
        error: "workflow_status needs an object with a state.",
      });
    }
  });

  it("rejects an unknown state", () => {
    expect(buildCoAgentReport({ state: "running" })).toEqual({
      ok: false,
      error: `Unknown workflow_status state "running". Use one of: working, blocked, paused, completed, failed, cancelled, aborted.`,
    });
    expect(buildCoAgentReport({})).toMatchObject({ ok: false });
  });

  it("rejects a non-string message", () => {
    expect(buildCoAgentReport({ state: "working", message: 7 })).toEqual({
      ok: false,
      error: "workflow_status message must be a string.",
    });
  });

  it("rejects a terminal state without a message", () => {
    for (const state of ["completed", "failed", "cancelled", "aborted"]) {
      expect(buildCoAgentReport({ state })).toEqual({
        ok: false,
        error: `workflow_status state "${state}" needs a non-empty message describing the outcome.`,
      });
      expect(buildCoAgentReport({ state, message: "   " })).toMatchObject({ ok: false });
    }
  });

  it("rejects an oversized message", () => {
    const result = buildCoAgentReport({
      state: "completed",
      message: "x".repeat(CO_AGENT_REPORT_MESSAGE_MAX_BYTES + 1),
    });
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.error).toContain("message is 4097 bytes");
  });

  it("rejects oversized data", () => {
    const result = buildCoAgentReport({
      state: "completed",
      message: "done",
      data: { blob: "x".repeat(CO_AGENT_REPORT_DATA_MAX_BYTES) },
    });
    expect(result).toMatchObject({ ok: false });
    if (!result.ok) expect(result.error).toContain(CO_AGENT_REPORT_DATA_MAX_BYTES.toString());
  });

  it("normalizes a JSON-encoded object in data", () => {
    const result = buildCoAgentReport({
      state: "completed",
      message: "done",
      data: '  {"checked":["spawn","progress","report"]}  ',
    });
    expect(result).toEqual({
      ok: true,
      messageType: "report",
      report: {
        schema: CO_AGENT_REPORT_SCHEMA,
        state: "completed",
        message: "done",
        data: { checked: ["spawn", "progress", "report"] },
      },
    });
  });

  it("normalizes a JSON-encoded array in data", () => {
    const result = buildCoAgentReport({
      state: "completed",
      message: "done",
      data: '[{"id":1},{"id":2}]',
    });
    expect(result).toMatchObject({ ok: true, report: { data: [{ id: 1 }, { id: 2 }] } });
  });

  it("keeps data that is already an object or array unchanged", () => {
    for (const data of [{ ok: 1 }, [{ ok: 1 }]]) {
      expect(buildCoAgentReport({ state: "completed", message: "done", data })).toMatchObject({
        ok: true,
        report: { data },
      });
    }
  });

  it("does not coerce a JSON scalar, plain text, or invalid JSON in data", () => {
    for (const data of ['"just a string"', "42", "true", "null", "{", "[1,2", "plain summary"]) {
      expect(buildCoAgentReport({ state: "completed", message: "done", data })).toMatchObject({
        ok: true,
        report: { data },
      });
    }
  });

  it("rejects data that is not plain JSON", () => {
    expect(
      buildCoAgentReport({ state: "completed", message: "done", data: { total: Number.NaN } }),
    ).toEqual({
      ok: false,
      error: "workflow_status data must be plain JSON (no functions, BigInt, or cycles).",
    });
  });

  it("rejects BigInt, class instances, and cycles in data", () => {
    class Box {
      readonly size = 1;
    }
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    for (const data of [
      { total: 1n },
      new Box(),
      { nested: new Box() },
      cycle,
      { list: [cycle] },
    ]) {
      expect(buildCoAgentReport({ state: "completed", message: "done", data })).toEqual({
        ok: false,
        error: "workflow_status data must be plain JSON (no functions, BigInt, or cycles).",
      });
    }
  });

  it("accepts a message and data exactly at the limit", () => {
    const message = "x".repeat(CO_AGENT_REPORT_MESSAGE_MAX_BYTES);
    expect(Buffer.byteLength(message, "utf8")).toBe(CO_AGENT_REPORT_MESSAGE_MAX_BYTES);
    expect(buildCoAgentReport({ state: "completed", message })).toMatchObject({ ok: true });

    const emptyEnvelope = Buffer.byteLength(canonicalJson({ blob: "" }), "utf8");
    const data = { blob: "x".repeat(CO_AGENT_REPORT_DATA_MAX_BYTES - emptyEnvelope) };
    expect(Buffer.byteLength(canonicalJson(data), "utf8")).toBe(CO_AGENT_REPORT_DATA_MAX_BYTES);
    expect(buildCoAgentReport({ state: "completed", message: "done", data })).toMatchObject({
      ok: true,
    });

    expect(
      buildCoAgentReport({ state: "completed", message: "done", data: { blob: `${data.blob}x` } }),
    ).toMatchObject({ ok: false });
  });

  it("omits a progress message that trims to empty", () => {
    for (const message of ["", "   ", "\n\t"]) {
      expect(buildCoAgentReport({ state: "working", message })).toEqual({
        ok: true,
        messageType: "steer",
        report: { schema: CO_AGENT_REPORT_SCHEMA, state: "working" },
      });
    }
  });
});

describe("workflow_status delivery", () => {
  it("reports a terminal completion with data to an external parent", async () => {
    const key = CO_AGENT_REPORT_SCHEMA_ENV;
    const previous = process.env[key];
    process.env[key] = canonicalJson({ type: "object" });
    try {
      const execute = bridgeTool();
      const result = await execute("call-1", {
        state: "completed",
        message: "review finished",
        data: { findings: [{ id: 1 }] },
      });
      expect(result.isError).toBeUndefined();
      expect(result.content[0]?.text).toBe(
        `Reported "completed" to ${ORCHESTRATOR_KEY} (durably via the parent inbox).`,
      );
      const messages = await drainParent();
      expect(messages).toHaveLength(1);
      const message = messages[0];
      expect(message?.type).toBe("report");
      expect(message?.taskId).toBe(CHILD_KEY);
      expect(message?.from).toBe(CHILD_ADDRESS);
      expect(message?.fromKey).toBe(CHILD_KEY);
      expect(JSON.parse(message?.body ?? "")).toEqual({
        schema: CO_AGENT_REPORT_SCHEMA,
        state: "completed",
        message: "review finished",
        data: { findings: [{ id: 1 }] },
      });
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  });

  it("reports progress as a steer message without a message field", async () => {
    const execute = bridgeTool();
    const result = await execute("call-2", { state: "working" });
    expect(result.isError).toBeUndefined();
    const messages = await drainParent();
    expect(messages).toHaveLength(1);
    expect(messages[0]?.type).toBe("steer");
    expect(JSON.parse(messages[0]?.body ?? "")).toEqual({
      schema: CO_AGENT_REPORT_SCHEMA,
      state: "working",
    });
  });

  it("delivers into a terminal parent when the record has no parent key", async () => {
    await writeSpawnRecord({ parent: TERMINAL_PARENT_ADDRESS });
    const execute = bridgeTool();
    const result = await execute("call-3", { state: "failed", message: "could not build" });
    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toBe(
      `Reported "failed" to ${TERMINAL_PARENT_ADDRESS} (directly into the parent terminal).`,
    );
    expect(fake.prompts).toHaveLength(1);
    // Direct injection prepends a sender envelope; the report body follows it.
    const prompt = fake.prompts[0]?.prompt ?? "";
    expect(JSON.parse(prompt.slice(prompt.indexOf("{")))).toEqual({
      schema: CO_AGENT_REPORT_SCHEMA,
      state: "failed",
      message: "could not build",
    });
  });

  it("rejects malformed reports before touching the transport", async () => {
    const execute = bridgeTool();
    const result = await execute("call-4", { state: "completed" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("needs a non-empty message");
    expect(await drainParent()).toHaveLength(0);
    expect(fake.prompts).toHaveLength(0);
  });

  it("fails clearly when there is no spawn record", async () => {
    fake.selfAddress = undefined;
    const execute = bridgeTool();
    const result = await execute("call-5", { state: "completed", message: "done" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("needs a co-agent spawn record");
    expect(await drainParent()).toHaveLength(0);
  });

  it("prefers the parent key over a terminal parent address", async () => {
    await writeSpawnRecord({ parentKey: ORCHESTRATOR_KEY, parent: TERMINAL_PARENT_ADDRESS });
    const execute = bridgeTool();
    const result = await execute("call-7", { state: "completed", message: "done" });
    expect(result.isError).toBeUndefined();
    expect(result.content[0]?.text).toBe(
      `Reported "completed" to ${ORCHESTRATOR_KEY} (durably via the parent inbox).`,
    );
    expect(fake.prompts).toHaveLength(0);
    expect(await drainParent()).toHaveLength(1);
  });

  it("fails clearly when the parent transport refuses the report", async () => {
    await writeSpawnRecord({ parent: TERMINAL_PARENT_ADDRESS });
    fake.sendPromptError = "terminal is gone";
    const execute = bridgeTool();
    const result = await execute("call-8", { state: "failed", message: "could not build" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe(
      `workflow_status could not deliver the "failed" report to ${TERMINAL_PARENT_ADDRESS}: terminal is gone`,
    );
  });

  it("fails clearly when the spawn record names no parent", async () => {
    await writeSpawnRecord({});
    const execute = bridgeTool();
    const result = await execute("call-6", { state: "completed", message: "done" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("no parent");
    expect(await drainParent()).toHaveLength(0);
  });
});

describe("workflow_status report schema enforcement", () => {
  /** Report contract the runner serialises into the child environment. */
  const REPORT_SCHEMA = {
    type: "object",
    properties: {
      summary: { type: "string", minLength: 1 },
      findings: { type: "array", items: { type: "object" } },
    },
    required: ["summary"],
    additionalProperties: false,
  };

  async function withSchema(value: string | undefined, body: () => Promise<void>): Promise<void> {
    const key = CO_AGENT_REPORT_SCHEMA_ENV;
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    try {
      await body();
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }

  it("delivers data that satisfies the node schema", async () => {
    await withSchema(canonicalJson(REPORT_SCHEMA), async () => {
      const execute = bridgeTool();
      const result = await execute("call-schema-1", {
        state: "completed",
        message: "reviewed",
        data: { summary: "one finding", findings: [{ path: "a.ts" }] },
      });
      expect(result.isError).toBeUndefined();
      const messages = await drainParent();
      expect(messages).toHaveLength(1);
      expect(JSON.parse(messages[0]?.body ?? "")).toMatchObject({
        state: "completed",
        data: { summary: "one finding", findings: [{ path: "a.ts" }] },
      });
    });
  });

  it("rejects invalid data with every failing path and sends nothing", async () => {
    await withSchema(canonicalJson(REPORT_SCHEMA), async () => {
      const execute = bridgeTool();
      const result = await execute("call-schema-2", {
        state: "completed",
        message: "reviewed",
        data: { findings: "none", extra: true },
      });
      expect(result.isError).toBe(true);
      const text = result.content[0]?.text ?? "";
      expect(text).toContain("data.summary: required property is missing");
      expect(text).toContain("data.findings: expected array, got string");
      expect(text).toContain("data.extra: property is not allowed");
      expect(text).toContain("call workflow_status again");
      // Nothing was sent, so nothing can be acked or committed by the runner.
      expect(await drainParent()).toHaveLength(0);
      expect(fake.prompts).toHaveLength(0);
    });
  });

  it("allows a progress payload outside the completed report schema", async () => {
    await withSchema(canonicalJson(REPORT_SCHEMA), async () => {
      const execute = bridgeTool();
      const result = await execute("call-schema-3", {
        state: "working",
        data: { completed: 2, total: 5 },
      });
      expect(result.isError).toBeUndefined();
      expect(await drainParent()).toHaveLength(1);
    });
  });

  it("lets the model correct the data and report again", async () => {
    await withSchema(canonicalJson(REPORT_SCHEMA), async () => {
      const execute = bridgeTool();
      const rejected = await execute("call-schema-4", {
        state: "completed",
        message: "reviewed",
        data: { summary: 7 },
      });
      expect(rejected.isError).toBe(true);
      expect(await drainParent()).toHaveLength(0);

      const accepted = await execute("call-schema-5", {
        state: "completed",
        message: "reviewed",
        data: { summary: "fixed the summary" },
      });
      expect(accepted.isError).toBeUndefined();
      const messages = await drainParent();
      expect(messages).toHaveLength(1);
      expect(JSON.parse(messages[0]?.body ?? "")).toMatchObject({
        state: "completed",
        data: { summary: "fixed the summary" },
      });
    });
  });

  it("rejects a typed completed report without data and names required fields, sending nothing", async () => {
    // Regression test for HCO-152: a typed completed report that omits data
    // must be refused at source by the child bridge instead of being sent,
    // acked, and then rejected by the runner after the run already spent worker time.
    await withSchema(canonicalJson(REPORT_SCHEMA), async () => {
      const execute = bridgeTool();
      const result = await execute("call-schema-missing-data", {
        state: "completed",
        message: "done",
        // No data field - this is the bug case
      });
      expect(result.isError).toBe(true);
      const text = result.content[0]?.text ?? "";
      expect(text).toContain(
        "workflow_status data is required for a completed report but was not provided",
      );
      expect(text).toContain("- data.summary: required property is missing");
      expect(text).toContain("call workflow_status again");
      // Nothing was sent, so the runner never acks a report it will reject.
      expect(await drainParent()).toHaveLength(0);
      expect(fake.prompts).toHaveLength(0);
    });
  });

  it("accepts a typed completed report with valid data", async () => {
    await withSchema(canonicalJson(REPORT_SCHEMA), async () => {
      const execute = bridgeTool();
      const result = await execute("call-schema-valid-data", {
        state: "completed",
        message: "reviewed",
        data: { summary: "all good", findings: [{ path: "a.ts", severity: "low" }] },
      });
      expect(result.isError).toBeUndefined();
      const messages = await drainParent();
      expect(messages).toHaveLength(1);
      expect(JSON.parse(messages[0]?.body ?? "")).toMatchObject({
        state: "completed",
        data: { summary: "all good", findings: [{ path: "a.ts", severity: "low" }] },
      });
    });
  });

  it("rejects a typed completed report with invalid data with named path issues", async () => {
    await withSchema(canonicalJson(REPORT_SCHEMA), async () => {
      const execute = bridgeTool();
      const result = await execute("call-schema-invalid-data", {
        state: "completed",
        message: "reviewed",
        data: { findings: "none", extra: true },
      });
      expect(result.isError).toBe(true);
      const text = result.content[0]?.text ?? "";
      expect(text).toContain("data.summary: required property is missing");
      expect(text).toContain("data.findings: expected array, got string");
      expect(text).toContain("data.extra: property is not allowed");
      expect(text).toContain("call workflow_status again");
      expect(await drainParent()).toHaveLength(0);
      expect(fake.prompts).toHaveLength(0);
    });
  });

  it("accepts a message-only completed report without data", async () => {
    await withSchema(CO_AGENT_MESSAGE_ONLY_SCHEMA_ENV_VALUE, async () => {
      const execute = bridgeTool();
      const result = await execute("call-message-only-no-data", {
        state: "completed",
        message: "finished",
      });
      expect(result.isError).toBeUndefined();
      expect(await drainParent()).toHaveLength(1);
    });
  });

  it("rejects data on a message-only node", async () => {
    await withSchema(CO_AGENT_MESSAGE_ONLY_SCHEMA_ENV_VALUE, async () => {
      const execute = bridgeTool();
      const result = await execute("call-message-only-with-data", {
        state: "completed",
        message: "finished",
        data: { anything: true },
      });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("message-only report");
      expect(await drainParent()).toHaveLength(0);
      expect(fake.prompts).toHaveLength(0);
    });
  });

  it("accepts an undeclared completed report without data", async () => {
    await withSchema(undefined, async () => {
      const execute = bridgeTool();
      const result = await execute("call-undeclared-no-data", {
        state: "completed",
        message: "finished",
      });
      expect(result.isError).toBeUndefined();
      expect(await drainParent()).toHaveLength(1);
    });
  });

  it("rejects data on an undeclared node", async () => {
    await withSchema(undefined, async () => {
      const execute = bridgeTool();
      const result = await execute("call-undeclared-with-data", {
        state: "completed",
        message: "finished",
        data: { anything: [1, 2, 3] },
      });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("declares no report contract");
      expect(await drainParent()).toHaveLength(0);
    });
  });

  it("accepts a typed progress report with data on every non-terminal state", async () => {
    await withSchema(canonicalJson(REPORT_SCHEMA), async () => {
      const execute = bridgeTool();
      const result = await execute("call-schema-working-no-data", {
        state: "working",
        data: { progress: 50 },
      });
      expect(result.isError).toBeUndefined();
      expect(await drainParent()).toHaveLength(1);
    });
  });

  it("accepts a typed failed report without data", async () => {
    await withSchema(canonicalJson(REPORT_SCHEMA), async () => {
      const execute = bridgeTool();
      const result = await execute("call-schema-failed-no-data", {
        state: "failed",
        message: "it broke",
      });
      expect(result.isError).toBeUndefined();
      expect(await drainParent()).toHaveLength(1);
    });
  });

  it("refuses to guess when the environment value is unusable", async () => {
    await withSchema("{not json", async () => {
      const execute = bridgeTool();
      const result = await execute("call-schema-6", {
        state: "completed",
        message: "done",
        data: { summary: "ok" },
      });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain(
        `workflow_status cannot check this step's report schema: ${CO_AGENT_REPORT_SCHEMA_ENV} is not valid JSON`,
      );
      expect(await drainParent()).toHaveLength(0);
    });
  });

  it("fails closed when no contract is serialised", async () => {
    // An undeclared node is invalid at definition time. If a hand-built child
    // still runs, the bridge must not accept data the runner would reject.
    await withSchema(undefined, async () => {
      const execute = bridgeTool();
      const result = await execute("call-schema-7", {
        state: "completed",
        message: "done",
        data: { anything: [1, 2, 3] },
      });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("declares no report contract");
      expect(await drainParent()).toHaveLength(0);
    });
  });

  it("accepts a message-only report without data", async () => {
    await withSchema(CO_AGENT_MESSAGE_ONLY_SCHEMA_ENV_VALUE, async () => {
      const execute = bridgeTool();
      const result = await execute("call-message-only-1", {
        state: "completed",
        message: "finished",
      });
      expect(result.isError).toBeUndefined();
      expect(await drainParent()).toHaveLength(1);
    });
  });

  it("treats null data as data on a message-only node, not as absence", async () => {
    await withSchema(CO_AGENT_MESSAGE_ONLY_SCHEMA_ENV_VALUE, async () => {
      const execute = bridgeTool();
      // Only an omitted `data` is absence; `null` is a value the node accepts
      // no payload for, and the engine refuses the same payload on replay.
      const result = await execute("call-message-only-null", {
        state: "completed",
        message: "finished",
        data: null,
      });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("message-only report");
      expect(await drainParent()).toHaveLength(0);
    });
  });

  it("advertises structured data only when the step declares a typed schema", async () => {
    const typed = workflowStatusToolText({
      [CO_AGENT_REPORT_SCHEMA_ENV]: canonicalJson(REPORT_SCHEMA),
    });
    expect(typed.description).toContain("pass structured results as `data`");
    expect(typed.dataDescription).toContain("Structured result");

    const messageOnly = workflowStatusToolText({
      [CO_AGENT_REPORT_SCHEMA_ENV]: CO_AGENT_MESSAGE_ONLY_SCHEMA_ENV_VALUE,
    });
    // The tool must not advertise a field its own check rejects.
    expect(messageOnly.description).not.toContain("pass structured results");
    expect(messageOnly.description).toContain("message-only report");
    expect(messageOnly.dataDescription).toContain("Not accepted");

    const undeclared = workflowStatusToolText({});
    expect(undeclared.description).not.toContain("pass structured results");
    expect(undeclared.description).toContain("declares no report data contract");
    expect(undeclared.dataDescription).toContain("Not accepted");

    // A present but unreadable contract is not an absent one: the tool must say
    // the schema needs fixing instead of claiming no contract was declared.
    const unreadable = workflowStatusToolText({ [CO_AGENT_REPORT_SCHEMA_ENV]: "{not json" });
    expect(unreadable.description).not.toContain("pass structured results");
    expect(unreadable.description).not.toContain("declares no report data contract");
    expect(unreadable.description).toContain("could not be read");
    expect(unreadable.description).toContain("is not valid JSON");
    expect(unreadable.dataDescription).toContain("could not be read");
  });

  it("registers the description that matches this process's report contract", async () => {
    await withSchema(CO_AGENT_MESSAGE_ONLY_SCHEMA_ENV_VALUE, async () => {
      expect(bridgeSpec().description).toContain("message-only report");
      expect(bridgeSpec().description).not.toContain("pass structured results");
    });
    await withSchema(canonicalJson(REPORT_SCHEMA), async () => {
      expect(bridgeSpec().description).toContain("pass structured results as `data`");
    });
  });

  it("rejects any data on a message-only node and names the opt-out", async () => {
    await withSchema(CO_AGENT_MESSAGE_ONLY_SCHEMA_ENV_VALUE, async () => {
      const execute = bridgeTool();
      for (const state of ["working", "completed"]) {
        const result = await execute(`call-message-only-${state}`, {
          state,
          ...(state === "completed" ? { message: "finished" } : {}),
          data: { anything: true },
        });
        expect(result.isError).toBe(true);
        expect(result.content[0]?.text).toContain("message-only report");
        expect(result.content[0]?.text).toContain('reportData: "none"');
      }
      expect(await drainParent()).toHaveLength(0);
      expect(fake.prompts).toHaveLength(0);
    });
  });
});

describe("workflow_status terminal report guards", () => {
  const REPORT_SCHEMA = {
    type: "object",
    properties: {
      summary: { type: "string", minLength: 1 },
      findings: { type: "array", items: { type: "object" } },
    },
    required: ["summary"],
    additionalProperties: false,
  };

  async function withSchema(value: string | undefined, body: () => Promise<void>): Promise<void> {
    const key = CO_AGENT_REPORT_SCHEMA_ENV;
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    try {
      await body();
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
  }

  it("refuses a placeholder message for every terminal state and sends nothing", async () => {
    await withSchema(undefined, async () => {
      const execute = bridgeTool();
      const placeholders = [
        "placeholder",
        "  TODO  ",
        "tbd",
        "n/a",
        "test",
        "fixme",
        "xxx",
        "message",
        "<message>",
        '"placeholder"',
      ];
      for (const state of ["completed", "failed", "aborted", "cancelled"]) {
        for (const message of placeholders) {
          const result = await execute(`call-placeholder-${state}-${message}`, { state, message });
          expect(result.isError, `${state} ${message}`).toBe(true);
          const text = result.content[0]?.text ?? "";
          expect(text).toContain(
            `workflow_status state "${state}" message is an obvious placeholder`,
          );
          expect(text).toContain("Nothing was reported.");
          expect(text).toContain("call workflow_status again in the same turn");
          expect(await drainParent(), `${state} ${message}`).toHaveLength(0);
          expect(fake.prompts, `${state} ${message}`).toHaveLength(0);
        }
      }
    });
  });

  it("refuses an empty or whitespace-only terminal message for every state and sends nothing", async () => {
    await withSchema(undefined, async () => {
      const execute = bridgeTool();
      for (const state of ["completed", "failed", "aborted", "cancelled"]) {
        for (const message of ["", "   \n\t "]) {
          const result = await execute(`call-empty-${state}`, { state, message });
          expect(result.isError).toBe(true);
          expect(result.content[0]?.text).toContain(
            `workflow_status state "${state}" needs a non-empty message`,
          );
          expect(await drainParent()).toHaveLength(0);
          expect(fake.prompts).toHaveLength(0);
        }
      }
    });
  });

  it("refuses a completed report with a placeholder message and sends nothing", async () => {
    await withSchema(canonicalJson(REPORT_SCHEMA), async () => {
      const execute = bridgeTool();
      const result = await execute("call-completed-placeholder", {
        state: "completed",
        message: "placeholder",
        data: { summary: "all done" },
      });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("is an obvious placeholder");
      expect(await drainParent()).toHaveLength(0);
      expect(fake.prompts).toHaveLength(0);
    });
  });

  it("refuses a failed report whose data satisfies the typed result schema", async () => {
    await withSchema(canonicalJson(REPORT_SCHEMA), async () => {
      const execute = bridgeTool();
      const result = await execute("call-failed-valid-data", {
        state: "failed",
        message: "planning stopped",
        data: { summary: "the complete plan" },
      });
      expect(result.isError).toBe(true);
      const text = result.content[0]?.text ?? "";
      expect(text).toContain("satisfies this step's result contract");
      expect(text).toContain('state "completed"');
      expect(text).toContain('state "failed" with a real failure message and no result payload');
      expect(text).toContain("Nothing was reported.");
      expect(text).toContain("call workflow_status again in the same turn");
      expect(await drainParent()).toHaveLength(0);
      expect(fake.prompts).toHaveLength(0);
    });
  });

  it("sends a failed report with non-conforming diagnostics data", async () => {
    await withSchema(canonicalJson(REPORT_SCHEMA), async () => {
      const execute = bridgeTool();
      const data = { summary: 7, diagnostics: ["planner timed out"] };
      const result = await execute("call-failed-diagnostics", {
        state: "failed",
        message: "planner timed out before producing a plan",
        data,
      });
      expect(result.isError).toBeUndefined();
      const messages = await drainParent();
      expect(messages).toHaveLength(1);
      expect(JSON.parse(messages[0]?.body ?? "")).toEqual({
        schema: CO_AGENT_REPORT_SCHEMA,
        state: "failed",
        message: "planner timed out before producing a plan",
        data,
      });
    });
  });

  it("sends a failed report with no data", async () => {
    await withSchema(canonicalJson(REPORT_SCHEMA), async () => {
      const execute = bridgeTool();
      const result = await execute("call-failed-no-data", {
        state: "failed",
        message: "planner timed out before producing a plan",
      });
      expect(result.isError).toBeUndefined();
      const messages = await drainParent();
      expect(messages).toHaveLength(1);
      expect(JSON.parse(messages[0]?.body ?? "")).toEqual({
        schema: CO_AGENT_REPORT_SCHEMA,
        state: "failed",
        message: "planner timed out before producing a plan",
      });
    });
  });

  it("lets a refused failed report be corrected to completed with one parent message", async () => {
    await withSchema(canonicalJson(REPORT_SCHEMA), async () => {
      const execute = bridgeTool();
      const data = { summary: "the complete plan", findings: [{ path: "a.ts" }] };
      const refused = await execute("call-failed-corrected", {
        state: "failed",
        message: "planning failed",
        data,
      });
      expect(refused.isError).toBe(true);
      expect(refused.content[0]?.text).toContain('state "completed"');
      expect(await drainParent()).toHaveLength(0);

      const accepted = await execute("call-completed-corrected", {
        state: "completed",
        message: "plan ready",
        data,
      });
      expect(accepted.isError).toBeUndefined();
      const messages = await drainParent();
      expect(messages).toHaveLength(1);
      expect(JSON.parse(messages[0]?.body ?? "")).toEqual({
        schema: CO_AGENT_REPORT_SCHEMA,
        state: "completed",
        message: "plan ready",
        data,
      });
    });
  });
});

describe("child session identity report", () => {
  const sessionDir = path.join(os.tmpdir(), "piw-co-agent-bridge-sessions", "run-1");
  const sessionFile = path.join(sessionDir, "2026-12-12T10-00-00-000Z_child.jsonl");
  const sessionId = coAgentSessionIdentity({
    runId: "run-1",
    nodeId: "fixer",
    attemptId: "attempt-1",
    root: path.dirname(sessionDir),
  }).sessionId;

  function context(): {
    sessionManager: { getSessionId(): string; getSessionFile(): string | undefined };
  } {
    return {
      sessionManager: { getSessionId: () => sessionId, getSessionFile: () => sessionFile },
    };
  }

  it("reports the worker's Pi session over the durable inbox on session start", async () => {
    const outcome = await reportCoAgentSessionIdentity(context(), {
      [CO_AGENT_SESSION_DIR_ENV]: sessionDir,
    });
    expect(outcome).toEqual({
      status: "reported",
      parentKey: ORCHESTRATOR_KEY,
      sessionId,
    });

    const messages = await drainParent();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      type: "control",
      taskId: CHILD_KEY,
      fromKey: CHILD_KEY,
    });
    // A control message: the runner records identity and never treats it as a
    // report, so it cannot complete the node.
    expect(parseCoAgentSessionIdentity(messages[0]?.body ?? "")).toEqual({
      kind: "identity",
      identity: { sessionId, sessionDir, sessionFile },
    });
  });

  it("installs a deferred session_start handler that never throws into the worker", async () => {
    const handler = bridgeSessionStart();
    // The handler defers the report so `pi-co-agent`'s own session_start
    // handler can initialise the transport API first.
    expect(handler({ type: "session_start", reason: "startup" }, context())).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Without the workflow session directory nothing is sent, and a second
    // start is harmless.
    expect(handler({ type: "session_start", reason: "startup" }, context())).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await drainParent()).toHaveLength(0);
  });

  it("skips a worker the workflow did not spawn into a session directory", async () => {
    expect(await reportCoAgentSessionIdentity(context(), {})).toEqual({
      status: "skipped",
      reason: expect.stringContaining(CO_AGENT_SESSION_DIR_ENV),
    });
    expect(await drainParent()).toHaveLength(0);
  });

  it("skips a worker with no spawn record and never guesses a parent", async () => {
    fake.selfAddress = undefined;
    expect(
      await reportCoAgentSessionIdentity(context(), { [CO_AGENT_SESSION_DIR_ENV]: sessionDir }),
    ).toEqual({ status: "skipped", reason: expect.stringContaining("spawn record") });
    expect(await drainParent()).toHaveLength(0);
  });

  it("reports a parent without a participant inbox as skipped", async () => {
    await writeSpawnRecord({ parent: TERMINAL_PARENT_ADDRESS });
    expect(
      await reportCoAgentSessionIdentity(context(), { [CO_AGENT_SESSION_DIR_ENV]: sessionDir }),
    ).toEqual({ status: "skipped", reason: expect.stringContaining("parent inbox") });
    expect(await drainParent()).toHaveLength(0);
  });

  it("refuses to report a session file outside the workflow session directory", async () => {
    const outcome = await reportCoAgentSessionIdentity(
      {
        sessionManager: {
          getSessionId: () => sessionId,
          getSessionFile: () => path.join(os.tmpdir(), "user-session.jsonl"),
        },
      },
      { [CO_AGENT_SESSION_DIR_ENV]: sessionDir },
    );
    expect(outcome).toEqual({
      status: "failed",
      retryable: false,
      reason: expect.stringContaining("outside"),
    });
    expect(await drainParent()).toHaveLength(0);
  });
});
