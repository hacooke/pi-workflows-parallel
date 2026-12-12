import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { workflowStatePath } from "../../src/state/database.js";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const CLI_ENTRY = path.join(REPO_ROOT, "src", "viewer", "cli.ts");
const INDEX = JSON.stringify(path.join(REPO_ROOT, "src", "workflows", "index.ts"));

/**
 * The validate command is a dry run: it must work with no workflow server, no
 * durable state, and no Pi session, and it must leave them that way.
 */
describe("workflow validate end to end", () => {
  let homeDir: string;
  let projectDir: string;
  let validPath: string;
  let invalidPath: string;

  const environment = (): Record<string, string> => ({
    ...(process.env as Record<string, string>),
    HOME: homeDir,
    PI_CODING_AGENT_DIR: homeDir,
    NO_COLOR: "1",
  });

  const validate = async (
    ref: string,
  ): Promise<{ code: number; stdout: string; stderr: string }> => {
    try {
      const { stdout, stderr } = await execFileAsync(
        process.execPath,
        ["--import", "tsx", CLI_ENTRY, "workflow", "validate", ref],
        // The CLI runs from the repository so `--import tsx` resolves there; the
        // validated ref is absolute, so the project directory is irrelevant.
        { cwd: REPO_ROOT, env: environment() },
      );
      return { code: 0, stdout, stderr };
    } catch (error) {
      const failure = error as { code?: number; stdout?: string; stderr?: string };
      return {
        code: failure.code ?? -1,
        stdout: failure.stdout ?? "",
        stderr: failure.stderr ?? "",
      };
    }
  };

  /** Any file the validator could have written, keyed by content digest. */
  const stateSnapshot = (): Record<string, string> => {
    const root = path.dirname(workflowStatePath(homeDir));
    if (!fs.existsSync(root)) return {};
    const snapshot: Record<string, string> = {};
    for (const entry of fs.readdirSync(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const filePath = path.join(entry.parentPath, entry.name);
      snapshot[path.relative(root, filePath)] = createHash("sha256")
        .update(fs.readFileSync(filePath))
        .digest("hex");
    }
    return snapshot;
  };

  beforeAll(async () => {
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), "pw-validate-e2e-home-"));
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "pw-validate-e2e-project-"));
    validPath = path.join(projectDir, "valid.workflow.ts");
    fs.writeFileSync(
      validPath,
      `import { compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "e2e-valid",
  startAt: "one",
  input: (value) => {
    if (typeof value !== "object" || value === null || typeof value.task !== "string") {
      throw new Error("input.task must be a string");
    }
    return value;
  },
  nodes: { one: compute({ run: () => 1 }) },
  edges: [],
});
`,
    );
    invalidPath = path.join(projectDir, "invalid.workflow.ts");
    fs.writeFileSync(
      invalidPath,
      `import { compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "e2e-invalid",
  startAt: "one",
  nodes: { one: compute({ run: () => 1 }), orphan: compute({ run: () => 2 }) },
  edges: [],
});
`,
    );
  });

  afterAll(() => {
    fs.rmSync(projectDir, { force: true, recursive: true });
    fs.rmSync(homeDir, { force: true, recursive: true });
  });

  it("leaves durable state untouched for a valid and an invalid workflow", async () => {
    expect(fs.existsSync(workflowStatePath(homeDir))).toBe(false);
    const before = stateSnapshot();

    const valid = await validate(validPath);
    expect(valid.code).toBe(0);
    expect(valid.stdout).toContain('Workflow "e2e-valid" is valid.');
    expect(valid.stdout).toContain("input: not provided");

    const invalid = await validate(invalidPath);
    expect(invalid.code).toBe(1);
    expect(invalid.stdout).toContain('error [unreachableNode] at node "orphan"');

    const unknown = await validate(path.join(projectDir, "absent.workflow.ts"));
    expect(unknown.code).toBe(2);

    expect(stateSnapshot()).toEqual(before);
    expect(fs.existsSync(workflowStatePath(homeDir))).toBe(false);
  }, 120_000);

  it("runs twice with identical output", async () => {
    const first = await validate(validPath);
    const second = await validate(validPath);
    expect(first.code).toBe(0);
    expect(second.stdout).toBe(first.stdout);
    expect(second.code).toBe(first.code);
  }, 120_000);
});
