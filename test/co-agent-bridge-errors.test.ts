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
}));

vi.mock("@hacooke/pi-co-agent", () => transport);

const { default: coAgentWorkflowBridge } = await import("../src/extension/co-agent-bridge.js");

/** Register the bridge against a fake Pi API and return its tool executor. */
function bridgeTool(): ToolExecute {
  let captured: ToolExecute | undefined;
  const pi = {
    registerTool(spec: { name: string; execute: ToolExecute }) {
      captured = spec.execute;
    },
  } as unknown as ExtensionAPI;
  coAgentWorkflowBridge(pi);
  if (!captured) throw new Error("the bridge did not register workflow_status");
  return captured;
}

beforeEach(() => {
  transport.getSelfSpawnRecordWithRetry.mockReset();
  transport.messageCoAgentParent.mockReset();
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
