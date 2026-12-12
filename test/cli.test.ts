import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CLIENT_PROTOCOL_SCHEMA, clientSocketPath } from "../src/client/protocol.js";
import { readServerLock, serverLockPath, writeServerLock } from "../src/server/lock.js";
import { processStartIdentity } from "../src/server/processes.js";
import { canonicalJson } from "../src/state/json.js";
import { main, parseCliArgs } from "../src/viewer/cli.js";
import { makeTempDir, waitUntil } from "./helpers.js";

describe("pi-workflows CLI", () => {
  it("parses the fixed-database viewer contract", () => {
    expect(parseCliArgs(["view", "run-1", "--once"])).toEqual({
      command: "view",
      runId: "run-1",
      once: true,
      json: false,
    });
    expect(parseCliArgs(["runs"])).toEqual({ command: "runs", once: false, json: false });
  });

  it("does not accept old storage path options", () => {
    expect(() => parseCliArgs(["runs", "--dir", "/tmp/runs"])).toThrow(/Unknown argument/);
    expect(() =>
      parseCliArgs(["resource-managers", "--resource-manager-dir", "/tmp/resource-managers"]),
    ).toThrow(/Unknown argument/);
  });

  it("parses state maintenance commands", () => {
    expect(parseCliArgs(["state", "verify"])).toEqual({
      command: "state",
      stateAction: "verify",
      once: false,
      json: false,
    });
    expect(parseCliArgs(["state", "backup", "/tmp/state-backup.sqlite"])).toMatchObject({
      command: "state",
      stateAction: "backup",
      backupDestination: "/tmp/state-backup.sqlite",
    });
    expect(
      parseCliArgs([
        "state",
        "prune",
        "--before",
        "2026-08-01T00:00:00Z",
        "--backup",
        "/tmp/state.sqlite",
        "--apply",
      ]),
    ).toMatchObject({
      stateAction: "prune",
      pruneBefore: "2026-08-01T00:00:00Z",
      backupDestination: "/tmp/state.sqlite",
      pruneApply: true,
    });
    expect(() => parseCliArgs(["state", "prune", "--before", "2026-08-01T00:00:00Z"])).toThrow(
      /exactly one/,
    );
  });

  it("parses resource manager and server commands", () => {
    expect(parseCliArgs(["resource-manager", "jobs", "one"])).toMatchObject({
      command: "resource-manager",
      resourceManagerName: "jobs",
      resourceKey: "one",
    });
    expect(parseCliArgs(["server", "run", "--", "--model", "test"])).toEqual({
      command: "server",
      serverAction: "run",
      once: false,
      json: false,
      piArgs: ["--model", "test"],
    });
    expect(() => parseCliArgs(["server", "run", "--project", "/tmp/project"])).toThrow(
      /global server/,
    );
  });

  it("rejects a relative prune backup path", async () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(
        await main([
          "state",
          "prune",
          "--before",
          "2026-08-01T00:00:00Z",
          "--backup",
          "relative.sqlite",
          "--apply",
        ]),
      ).toBe(1);
      expect(stderr).toHaveBeenCalledWith(expect.stringMatching(/absolute/));
    } finally {
      stderr.mockRestore();
    }
  });

  it("prints help", async () => {
    expect(await main(["--help"])).toBe(0);
  });

  it("rejects unknown commands", async () => {
    expect(await main(["unknown"])).toBe(2);
  });
});

describe("pi-workflows workflow validate", () => {
  const INDEX = JSON.stringify(path.resolve("src/workflows/index.ts"));

  async function validateProject(): Promise<{ cwd: string; valid: string; invalid: string }> {
    const cwd = await makeTempDir("pw-cli-validate");
    const valid = path.join(cwd, "valid.workflow.ts");
    await fs.promises.writeFile(
      valid,
      `import { compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "cli-valid",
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
    const invalid = path.join(cwd, "invalid.workflow.ts");
    await fs.promises.writeFile(
      invalid,
      `import { compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "cli-invalid",
  startAt: "one",
  nodes: { one: compute({ run: () => 1 }), orphan: compute({ run: () => 2 }) },
  edges: [],
});
`,
    );
    return { cwd, valid, invalid };
  }

  async function run(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      stdout.push(String(chunk));
      return true;
    });
    const err = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      stderr.push(String(chunk));
      return true;
    });
    try {
      const code = await main(argv);
      return { code, stdout: stdout.join(""), stderr: stderr.join("") };
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  }

  it("parses the validate command", () => {
    expect(parseCliArgs(["workflow", "validate", "./mine.workflow.ts"])).toEqual({
      command: "workflow",
      workflowAction: "validate",
      workflowRef: "./mine.workflow.ts",
      once: false,
      json: false,
    });
    expect(
      parseCliArgs(["workflow", "validate", "monitor", "--input-json", '{"task":"x"}', "--json"]),
    ).toMatchObject({ workflowRef: "monitor", inputJson: '{"task":"x"}', json: true });
    expect(() => parseCliArgs(["workflow"])).toThrow(/validate/);
    expect(() => parseCliArgs(["workflow", "start", "monitor"])).toThrow(/validate/);
    expect(() => parseCliArgs(["workflow", "validate"])).toThrow(/one path or workflow ref/);
    expect(() => parseCliArgs(["runs", "--input-json", "{}"])).toThrow(/workflow validate/);
    expect(() => parseCliArgs(["runs", "--json"])).toThrow(/--json is available only/);
    // Resolution always uses the working directory and this command changes
    // nothing, so flags from other commands must be rejected instead of
    // silently validate the wrong tree.
    expect(() => parseCliArgs(["workflow", "validate", "monitor", "--project", "/repo"])).toThrow(
      /workflow validate resolves refs from the working directory and does not accept --project/,
    );
    expect(() =>
      parseCliArgs(["workflow", "validate", "monitor", "--before", "2026-01-01T00:00:00Z"]),
    ).toThrow(/does not accept --before/);
    expect(() =>
      parseCliArgs(["workflow", "validate", "monitor", "--backup", "/tmp/backup.sqlite"]),
    ).toThrow(/does not accept --backup/);
    expect(() => parseCliArgs(["workflow", "validate", "monitor", "--apply"])).toThrow(
      /does not accept --apply/,
    );
    expect(() => parseCliArgs(["workflow", "validate", "monitor", "--dry-run"])).toThrow(
      /does not accept --dry-run/,
    );
    // `--once` is a viewer flag. Validate already prints one report and exits,
    // so accepting it would silently ignore an argument the caller passed.
    expect(() => parseCliArgs(["workflow", "validate", "monitor", "--once"])).toThrow(
      /workflow validate does not accept --once/,
    );
  });

  it("rejects --once with exit 2 instead of ignoring it", async () => {
    const rejected = await run(["workflow", "validate", "monitor", "--once"]);
    expect(rejected.code).toBe(2);
    expect(rejected.stdout).toBe("");
    expect(rejected.stderr).toContain("workflow validate does not accept --once");
  });

  it("prints the complete human report and exits 0 for a valid workflow", async () => {
    const project = await validateProject();
    const first = await run(["workflow", "validate", project.valid]);
    expect(first.code).toBe(0);
    expect(first.stderr).toBe("");
    expect(first.stdout).toBe(
      [
        'Workflow "cli-valid" is valid.',
        `ref: ${project.valid}`,
        "workflow: cli-valid (1 node, 0 edges, 0 mounted workflows)",
        "startAt: one",
        `path: ${project.valid}`,
        "input: not provided",
        "",
      ].join("\n"),
    );
    // A second run is byte-identical: validation has no state to change.
    expect((await run(["workflow", "validate", project.valid])).stdout).toBe(first.stdout);
  });

  it("prints one JSON result and exits 1 for an invalid workflow", async () => {
    const project = await validateProject();
    const result = await run(["workflow", "validate", project.invalid, "--json"]);
    expect(result.code).toBe(1);
    const parsed = JSON.parse(result.stdout) as {
      schema: string;
      ok: boolean;
      diagnostics: Array<{ code: string; nodeId?: string }>;
    };
    expect(parsed.schema).toBe("pi-workflows.workflow-validation.v1");
    expect(parsed.ok).toBe(false);
    expect(parsed.diagnostics).toEqual([
      expect.objectContaining({ code: "unreachableNode", nodeId: "orphan" }),
    ]);
    const human = await run(["workflow", "validate", project.invalid]);
    expect(human.code).toBe(1);
    expect(human.stdout).toContain('error [unreachableNode] at node "orphan"');
  });

  it("reports an included file's own authoring code and mounted node id", async () => {
    const project = await validateProject();
    await fs.promises.writeFile(
      path.join(project.cwd, "broken-child.workflow.ts"),
      `import { compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "broken-child",
  startAt: "1bad",
  nodes: { "1bad": compute({ run: () => 1 }) },
  exits: { done: { from: "1bad" } },
  edges: [],
});
`,
    );
    const parentPath = path.join(project.cwd, "broken-parent.workflow.ts");
    await fs.promises.writeFile(
      parentPath,
      `import { compute, defineWorkflow, includeWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "broken-parent",
  startAt: "seed",
  nodes: { seed: compute({ run: () => 1 }) },
  includes: { child: includeWorkflow({ workflow: "./broken-child.workflow.ts" }) },
  edges: [{ from: "seed", to: "child" }],
});
`,
    );
    const result = await run(["workflow", "validate", parentPath, "--json"]);
    expect(result.code).toBe(1);
    const parsed = JSON.parse(result.stdout) as {
      ok: boolean;
      diagnostics: Array<{ code: string; nodeId?: string; field?: string }>;
    };
    expect(parsed.ok).toBe(false);
    // The child resolved and is broken, so the fault is not an unresolvable include.
    expect(parsed.diagnostics).toEqual([
      expect.objectContaining({ code: "invalidNodeField", nodeId: "child/1bad", field: "id" }),
    ]);
  });

  it("validates --input-json inline and from a file", async () => {
    const project = await validateProject();
    expect(
      (await run(["workflow", "validate", project.valid, "--input-json", '{"task":"x"}'])).code,
    ).toBe(0);
    const rejected = await run([
      "workflow",
      "validate",
      project.valid,
      "--input-json",
      '{"task":1}',
    ]);
    expect(rejected.code).toBe(1);
    expect(rejected.stdout).toContain("input: rejected by the declared parser");

    const inputPath = path.join(project.cwd, "input.json");
    await fs.promises.writeFile(inputPath, '{"task":"from-file"}');
    const fromFile = await run([
      "workflow",
      "validate",
      project.valid,
      "--input-json",
      `@${inputPath}`,
    ]);
    expect(fromFile.code).toBe(0);
    expect(fromFile.stdout).toContain("input: validated against the declared parser");
  });

  it("exits 2 for usage errors", async () => {
    const project = await validateProject();
    const unknownRef = await run([
      "workflow",
      "validate",
      path.join(project.cwd, "absent.workflow.ts"),
    ]);
    expect(unknownRef.code).toBe(2);
    expect(unknownRef.stdout).toContain("workflowRefUnknown");

    const missingFile = await run([
      "workflow",
      "validate",
      project.valid,
      "--input-json",
      "@/tmp/definitely-absent-workflow-input.json",
    ]);
    expect(missingFile.code).toBe(2);
    expect(missingFile.stderr).toContain("Cannot read workflow input file");

    const badJson = await run(["workflow", "validate", project.valid, "--input-json", "{oops"]);
    expect(badJson.code).toBe(2);
    expect(badJson.stderr).toContain("--input-json is not valid JSON");

    // A broken include ref is an invalid workflow, not a caller mistake.
    const includePath = path.join(project.cwd, "broken-include.workflow.ts");
    await fs.promises.writeFile(
      includePath,
      `import { compute, defineWorkflow, includeWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "broken-include",
  startAt: "seed",
  nodes: { seed: compute({ run: () => 1 }) },
  includes: { child: includeWorkflow({ workflow: "./absent.workflow.ts" }) },
  edges: [{ from: "seed", to: "child" }],
});
`,
    );
    const brokenInclude = await run(["workflow", "validate", includePath]);
    expect(brokenInclude.code).toBe(1);
    expect(brokenInclude.stdout).toContain("workflowIncludeUnresolvable");
  });
});

/**
 * A server from another package version answers every request with its own version, so
 * no client request reaches it. These tests use a stub server that reports a different
 * version and a lock file that names it, which is the state an upgrade creates.
 */
const STUB_HELLO = canonicalJson({
  schema: CLIENT_PROTOCOL_SCHEMA,
  type: "hello",
  connectionId: "stub",
  packageVersion: "0.0.0-stub",
});

const STUB_SERVER = `
const net = require("node:net");
const frame = ${JSON.stringify(STUB_HELLO)};
const server = net.createServer((socket) => {
  socket.write(frame + "\\n");
});
server.listen(process.env.PIW_STUB_SOCKET, () => process.stdout.write("ready\\n"));
`;

describe("pi-workflows CLI server recovery", () => {
  async function startMismatchedServer(
    home: string,
  ): Promise<{ child: ChildProcess; databasePath: string }> {
    const databasePath = path.join(home, ".pi", "agent", "workflows", "state.sqlite");
    const socketPath = clientSocketPath(databasePath);
    fs.mkdirSync(path.dirname(socketPath), { recursive: true });
    const child = spawn(process.execPath, ["-e", STUB_SERVER], {
      env: { ...process.env, PIW_STUB_SOCKET: socketPath },
      stdio: ["ignore", "pipe", "ignore"],
    });
    await new Promise((resolve, reject) => {
      child.stdout?.once("data", resolve);
      child.once("error", reject);
    });
    const startIdentity = processStartIdentity(child.pid as number);
    writeServerLock(serverLockPath(databasePath), {
      pid: child.pid as number,
      startIdentity: startIdentity as string,
      serverId: "server-stub",
    });
    return { child, databasePath };
  }

  async function withHome<T>(home: string, run: () => Promise<T>): Promise<T> {
    const previous = process.env.HOME;
    process.env.HOME = home;
    try {
      return await run();
    } finally {
      if (previous === undefined) delete process.env.HOME;
      else process.env.HOME = previous;
    }
  }

  it(
    "stops the recorded server when the running server is from another version",
    { timeout: 30_000 },
    async () => {
      const home = await makeTempDir("pw-cli-mismatch");
      const { child } = await startMismatchedServer(home);
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        expect(await withHome(home, () => main(["server", "stop"]))).toBe(0);
        expect(stdout).toHaveBeenCalledWith(expect.stringContaining('"stoppedPid"'));
        expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`PID ${child.pid}`));
        await waitUntil(() => processStartIdentity(child.pid as number) === undefined);
      } finally {
        stdout.mockRestore();
        stderr.mockRestore();
        child.kill("SIGKILL");
      }
    },
  );

  it(
    "reports a server from another version on status and leaves it running",
    { timeout: 30_000 },
    async () => {
      const home = await makeTempDir("pw-cli-status");
      const { child } = await startMismatchedServer(home);
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        expect(await withHome(home, () => main(["server", "status"]))).toBe(1);
        expect(stderr).toHaveBeenCalledWith(expect.stringContaining("version mismatch"));
        expect(stderr).toHaveBeenCalledWith(
          expect.stringContaining('Run "pi-workflows server stop" and retry'),
        );
        expect(processStartIdentity(child.pid as number)).toBeDefined();
      } finally {
        stderr.mockRestore();
        child.kill("SIGKILL");
      }
    },
  );

  it(
    "starts a matching server after stopping one from another version",
    { timeout: 60_000 },
    async () => {
      const home = await makeTempDir("pw-cli-restart");
      const { child, databasePath } = await startMismatchedServer(home);
      const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        expect(await withHome(home, () => main(["server", "start"]))).toBe(0);
        expect(stderr).toHaveBeenCalledWith(expect.stringContaining(`PID ${child.pid}`));
        const record = readServerLock(serverLockPath(databasePath));
        expect(record).toBeDefined();
        expect(record?.pid).not.toBe(child.pid);
        expect(await withHome(home, () => main(["server", "stop"]))).toBe(0);
        await waitUntil(() => processStartIdentity(record?.pid as number) === undefined);
      } finally {
        stdout.mockRestore();
        stderr.mockRestore();
        child.kill("SIGKILL");
      }
    },
  );
});
