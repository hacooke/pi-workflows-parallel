/**
 * Child-side bridge failure paths.
 *
 * The transport is mocked here because these branches are only reachable when
 * good pi-co-agent module state is missing: the uninitialised-API throw (a
 * worker spawned with `bareHarness` that loads this bridge alone) and a
 * transport throw during delivery. The real-store suite covers the durable
 * paths; this suite pins the user-visible recovery text.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";

type ToolExecute = (
  toolCallId: string,
  params: { state: string; message?: string },
) => Promise<{ content: { type: string; text: string }[]; isError?: boolean | undefined }>;

const transport = vi.hoisted(() => ({
  getSelfSpawnRecordWithRetry: vi.fn(),
  messageCoAgentParent: vi.fn(),
  sendCoAgentMessage: vi.fn(),
}));

vi.mock("@hacooke/pi-co-agent", () => transport);

const {
  default: coAgentWorkflowBridge,
  reportCoAgentSessionIdentity,
  reportCoAgentSessionIdentityWithRetry,
} = await import("../src/extension/co-agent-bridge.js");
const { CO_AGENT_SESSION_DIR_ENV } = await import("../src/workflows/co-agent/session.js");
const { CO_AGENT_REPORT_SCHEMA_ENV } = await import("../src/workflows/co-agent/report-schema.js");

/** Register the bridge against a fake Pi API and return its tool executor. */
function bridgeTool(): ToolExecute {
  let captured: ToolExecute | undefined;
  const pi = {
    registerTool(spec: { name: string; execute: ToolExecute }) {
      captured = spec.execute;
    },
    on() {
      return () => undefined;
    },
  } as unknown as ExtensionAPI;
  coAgentWorkflowBridge(pi);
  if (!captured) throw new Error("the bridge did not register workflow_status");
  return captured;
}

beforeEach(() => {
  transport.getSelfSpawnRecordWithRetry.mockReset();
  transport.messageCoAgentParent.mockReset();
  transport.sendCoAgentMessage.mockReset();
  delete process.env[CO_AGENT_REPORT_SCHEMA_ENV];
});

describe("workflow_status transport failures", () => {
  it("fails clearly when the co-agent API was never initialised", async () => {
    transport.getSelfSpawnRecordWithRetry.mockRejectedValue(
      new Error("coAgentApi not initialized. Call initCoAgentApi() first."),
    );
    const result = await bridgeTool()("call-1", { state: "completed", message: "done" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe(
      "workflow_status could not read the co-agent spawn record: coAgentApi not initialized. Call initCoAgentApi() first.",
    );
    expect(transport.messageCoAgentParent).not.toHaveBeenCalled();
  });

  it("fails clearly when the delivery throw is not an Error", async () => {
    transport.getSelfSpawnRecordWithRetry.mockResolvedValue({
      key: "child",
      meta: { parentKey: "pi-workflows-run-r1" },
    });
    transport.messageCoAgentParent.mockRejectedValue("socket closed");
    const result = await bridgeTool()("call-2", { state: "completed", message: "done" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toBe(
      'workflow_status could not deliver the "completed" report to pi-workflows-run-r1: the co-agent transport threw: socket closed',
    );
  });
});

describe("session identity transport failures", () => {
  const env = { [CO_AGENT_SESSION_DIR_ENV]: "/tmp/piw-co-agent-sessions/run-1" };
  const ctx = {
    sessionManager: {
      getSessionId: () => "piw-co-agent-0123456789abcdef",
      getSessionFile: () => "/tmp/piw-co-agent-sessions/run-1/child.jsonl",
    },
  };

  it("returns a typed failure instead of throwing when delivery fails", async () => {
    transport.getSelfSpawnRecordWithRetry.mockResolvedValue({
      key: "co-agent-child",
      meta: { parentKey: "pi-workflows-run-r1" },
    });
    transport.sendCoAgentMessage.mockResolvedValue({
      ok: false,
      error: "inbox send failed: EACCES",
    });
    await expect(reportCoAgentSessionIdentity(ctx, env)).resolves.toEqual({
      status: "failed",
      retryable: false,
      reason: "inbox send failed: EACCES",
    });
  });

  it("returns a typed failure when the transport throws", async () => {
    transport.getSelfSpawnRecordWithRetry.mockResolvedValue({
      key: "co-agent-child",
      meta: { parentKey: "pi-workflows-run-r1" },
    });
    transport.sendCoAgentMessage.mockRejectedValue("socket closed");
    await expect(reportCoAgentSessionIdentity(ctx, env)).resolves.toEqual({
      status: "failed",
      retryable: false,
      reason: "the co-agent transport threw: socket closed",
    });
  });

  it("returns a typed failure when the spawn record read fails", async () => {
    transport.getSelfSpawnRecordWithRetry.mockRejectedValue(
      new Error("coAgentApi not initialized. Call initCoAgentApi() first."),
    );
    await expect(reportCoAgentSessionIdentity(ctx, env)).resolves.toEqual({
      status: "failed",
      retryable: true,
      reason:
        "the co-agent spawn record could not be read: coAgentApi not initialized. Call initCoAgentApi() first.",
    });
    expect(transport.sendCoAgentMessage).not.toHaveBeenCalled();
  });

  it("retries only the failure a later attempt can fix", async () => {
    transport.getSelfSpawnRecordWithRetry
      .mockRejectedValueOnce(new Error("coAgentApi not initialized. Call initCoAgentApi() first."))
      .mockResolvedValue({ key: "co-agent-child", meta: { parentKey: "pi-workflows-run-r1" } });
    transport.sendCoAgentMessage.mockResolvedValue({ ok: true, value: "inbox" });
    await expect(reportCoAgentSessionIdentityWithRetry(ctx, env)).resolves.toEqual({
      status: "reported",
      parentKey: "pi-workflows-run-r1",
      sessionId: "piw-co-agent-0123456789abcdef",
    });
    expect(transport.getSelfSpawnRecordWithRetry).toHaveBeenCalledTimes(2);

    // A transport failure is not retried: the worker keeps working and only the
    // session file stays unknown.
    transport.getSelfSpawnRecordWithRetry.mockReset();
    transport.getSelfSpawnRecordWithRetry.mockResolvedValue({
      key: "co-agent-child",
      meta: { parentKey: "pi-workflows-run-r1" },
    });
    transport.sendCoAgentMessage.mockReset();
    transport.sendCoAgentMessage.mockResolvedValue({ ok: false, error: "inbox send failed: EIO" });
    await expect(reportCoAgentSessionIdentityWithRetry(ctx, env)).resolves.toMatchObject({
      status: "failed",
      retryable: false,
    });
    expect(transport.sendCoAgentMessage).toHaveBeenCalledTimes(1);
  });
});
