import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkflowClient } from "../src/client/client.js";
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

/** A workflow whose input parser rejects asynchronously, like a real async parser. */
async function writeAsyncInputWorkflow(cwd: string): Promise<string> {
  const workflowPath = path.join(cwd, "async-input.workflow.ts");
  await writeFile(
    workflowPath,
    `import { compute, defineWorkflow } from ${JSON.stringify(path.resolve("src/workflows/index.ts"))};
export default defineWorkflow({
  name: "async-input",
  startAt: "work",
  input: async (value: unknown) => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (typeof value !== "object" || value === null) {
      throw new Error("async-input must be an object");
    }
    return value;
  },
  nodes: { work: compute({ run: () => ({ ok: true }) }) },
  edges: [],
});
`,
  );
  return workflowPath;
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

  it("awaits an async input parser before returning the launch result", async () => {
    const cwd = await tempProjectDir();
    const workflowPath = await writeAsyncInputWorkflow(cwd);
    // Without the await the parser rejection floats past this frame and the
    // launch resolves, so the assertion fails rather than the process crashing.
    await expect(
      resolveWorkflowLaunch({
        schema: "pi-workflows.resolve-request.v1",
        cwd,
        workflowRef: workflowPath,
        input: "not-an-object",
      }),
    ).rejects.toThrow("async-input must be an object");
    await expect(
      resolveWorkflowLaunch({
        schema: "pi-workflows.resolve-request.v1",
        cwd,
        workflowRef: workflowPath,
        input: { ok: true },
      }),
    ).resolves.toMatchObject({ workflowName: "async-input" });
  });

  it("rejects an invalid workflow through the shared preflight", async () => {
    const cwd = await tempProjectDir();
    const workflowPath = path.join(cwd, "broken-graph.workflow.ts");
    await writeFile(
      workflowPath,
      `import { compute, defineWorkflow } from ${JSON.stringify(path.resolve("src/workflows/index.ts"))};
export default defineWorkflow({
  name: "broken-graph",
  startAt: "one",
  nodes: { one: compute({ run: () => 1 }), orphan: compute({ run: () => 2 }) },
  edges: [],
});
`,
    );
    // Start runs the same resolve, compile, and graph validation as validate.
    await expect(
      resolveWorkflowLaunch({
        schema: "pi-workflows.resolve-request.v1",
        cwd,
        workflowRef: workflowPath,
      }),
    ).rejects.toThrow(/Workflow has unreachable nodes: orphan/);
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

describe("client.resolveWorkflow input pass-through", () => {
  it("forwards input so the definition rejects it before a run is queued", async () => {
    const cwd = await tempProjectDir();
    const client = new WorkflowClient({ databasePath: path.join(cwd, "state.sqlite") });
    // A dropped input field in the resolver request leaves this resolver call
    // unvalidated, which resolves instead of rejecting with the definition error.
    await expect(
      client.resolveWorkflow({
        cwd,
        workflowRef: "plain-summary",
        input: { source: "body" },
      }),
    ).rejects.toThrow("plain-summary purpose must be a non-empty string");
    await expect(
      client.resolveWorkflow({
        cwd,
        workflowRef: "plain-summary",
        input: { purpose: "client check", source: "body", maxChars: 200 },
      }),
    ).resolves.toMatchObject({ workflowName: "plain-summary" });
  }, 60_000);
});
