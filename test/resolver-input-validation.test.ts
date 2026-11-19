import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveWorkflowLaunch } from "../src/server/resolver-entry.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

async function tempProjectDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "resolver-input-"));
  tempDirs.push(dir);
  return dir;
}

describe("resolveWorkflowLaunch input validation", () => {
  it("rejects a JSON-encoded string input before a run is created", async () => {
    const cwd = await tempProjectDir();
    await expect(
      resolveWorkflowLaunch({
        schema: "pi-workflows.resolve-request.v1",
        cwd,
        workflowRef: "plain-summary",
        input: JSON.stringify({ purpose: "test", source: "body", maxChars: 200 }),
      }),
    ).rejects.toThrow("plain-summary input must be an object");
  });

  it("rejects an object missing required input fields", async () => {
    const cwd = await tempProjectDir();
    await expect(
      resolveWorkflowLaunch({
        schema: "pi-workflows.resolve-request.v1",
        cwd,
        workflowRef: "plain-summary",
        input: { source: "body" },
      }),
    ).rejects.toThrow("plain-summary purpose must be a non-empty string");
  });

  it("accepts input that satisfies the definition", async () => {
    const cwd = await tempProjectDir();
    const resolved = await resolveWorkflowLaunch({
      schema: "pi-workflows.resolve-request.v1",
      cwd,
      workflowRef: "plain-summary",
      input: { purpose: "test", source: "body", maxChars: 200 },
    });
    expect(resolved.schema).toBe("pi-workflows.resolved-launch.v1");
    expect(resolved.workflowName).toBe("plain-summary");
  });

  it("does not validate when the launch request carries no input", async () => {
    const cwd = await tempProjectDir();
    const resolved = await resolveWorkflowLaunch({
      schema: "pi-workflows.resolve-request.v1",
      cwd,
      workflowRef: "plain-summary",
    });
    expect(resolved.schema).toBe("pi-workflows.resolved-launch.v1");
  });
});
