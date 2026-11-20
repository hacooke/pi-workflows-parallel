import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import coAgentStatusBridge, {
  CO_AGENT_STATUS_FILE_ENV,
  CO_AGENT_STATUS_SCHEMA,
  TERMINAL_CO_AGENT_STATES,
  type CoAgentStatusReport,
} from "../src/herdr/co-agent-bridge.js";
import {
  coAgentStatusFilePath,
  readCoAgentStatus,
  waitForCompletion,
} from "../src/herdr/co-agent-adapter.js";

let tempDir: string;

beforeAll(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "co-agent-status-"));
});

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("co-agent status bridge", () => {
  function loadBridgeTool(): (id: string, params: unknown) => Promise<unknown> {
    let execute: ((id: string, params: unknown) => Promise<unknown>) | undefined;
    const fakePi = {
      registerTool(spec: { execute: (id: string, params: unknown) => Promise<unknown> }) {
        execute = spec.execute;
      },
    };
    coAgentStatusBridge(fakePi as never);
    if (execute === undefined) throw new Error("bridge did not register a tool");
    return execute;
  }

  it("registers the workflow_status tool and writes validated reports", async () => {
    const execute = loadBridgeTool();
    const statusFile = path.join(tempDir, "report.json");
    process.env[CO_AGENT_STATUS_FILE_ENV] = statusFile;
    try {
      await execute("id-1", { state: "working", message: "reading files" });
      const report = readCoAgentStatus(statusFile);
      expect(report?.schema).toBe(CO_AGENT_STATUS_SCHEMA);
      expect(report?.state).toBe("working");
      expect(report?.message).toBe("reading files");
      expect(typeof report?.reportedAtMs).toBe("number");
    } finally {
      delete process.env[CO_AGENT_STATUS_FILE_ENV];
    }
  });

  it("rejects empty states and unfinished terminal states without a message", async () => {
    const execute = loadBridgeTool();
    const statusFile = path.join(tempDir, "rejected.json");
    process.env[CO_AGENT_STATUS_FILE_ENV] = statusFile;
    try {
      await expect(execute("id-1", { state: "" })).rejects.toThrow("non-empty 'state'");
      await expect(execute("id-1", { state: "completed" })).rejects.toThrow(
        "state 'completed' requires a summary 'message'",
      );
      expect(fs.existsSync(statusFile)).toBe(false);
    } finally {
      delete process.env[CO_AGENT_STATUS_FILE_ENV];
    }
  });

  it("fails outside a supervised co-agent", async () => {
    const execute = loadBridgeTool();
    delete process.env[CO_AGENT_STATUS_FILE_ENV];
    await expect(execute("id-1", { state: "working" })).rejects.toThrow(
      "outside a supervised co-agent",
    );
  });
});

describe("readCoAgentStatus", () => {
  it("ignores missing, malformed, and wrong-schema files", () => {
    expect(readCoAgentStatus(path.join(tempDir, "missing.json"))).toBeUndefined();
    const malformed = path.join(tempDir, "malformed.json");
    fs.writeFileSync(malformed, "{not json");
    expect(readCoAgentStatus(malformed)).toBeUndefined();
    const wrongSchema = path.join(tempDir, "wrong.json");
    fs.writeFileSync(wrongSchema, JSON.stringify({ schema: "other", state: "completed" }));
    expect(readCoAgentStatus(wrongSchema)).toBeUndefined();
  });
});

describe("coAgentStatusFilePath", () => {
  it("produces a stable sanitized path per attempt", () => {
    const first = coAgentStatusFilePath("20261119T112233445Z-wf-abc", "node/id", "a1");
    const second = coAgentStatusFilePath("20261119T112233445Z-wf-abc", "node/id", "a1");
    expect(first).toBe(second);
    expect(first.startsWith(os.tmpdir())).toBe(true);
    expect(first).not.toMatch(/[^A-Za-z0-9._/-]/);
  });
});

describe("waitForCompletion", () => {
  const terminal = "tZ";

  afterEach(() => {
    delete process.env.FAKE_HC_STATE;
  });

  function writeReport(state: string, message?: string): string {
    const statusFile = path.join(tempDir, `status-${state}-${Math.random()}.json`);
    const report: CoAgentStatusReport = {
      schema: CO_AGENT_STATUS_SCHEMA,
      state,
      ...(message === undefined ? {} : { message }),
      reportedAtMs: Date.now(),
    };
    fs.writeFileSync(statusFile, JSON.stringify(report));
    return statusFile;
  }

  function installFakeHc(terminalState: string, exitCode: number | null): void {
    const stateFile = path.join(tempDir, `hc-${Math.random()}.json`);
    fs.writeFileSync(
      stateFile,
      JSON.stringify({ terminals: [{ address: terminal, state: terminalState, exit_code: exitCode }] }),
    );
    const script = path.join(tempDir, "hc");
    fs.writeFileSync(
      script,
      `#!/bin/sh\ncat "$FAKE_HC_STATE"\n`,
      { mode: 0o755 },
    );
    process.env.FAKE_HC_STATE = stateFile;
    process.env.PATH = `${tempDir}:${process.env.PATH}`;
  }

  it("resolves success only on a completed report", async () => {
    installFakeHc("live", null);
    const statusFile = writeReport("completed", "all done");
    const result = await waitForCompletion(terminal, 5000, statusFile);
    expect(result.success).toBe(true);
    expect(result.status).toBe("completed");
    expect(result.message).toBe("all done");
  });

  it("fails on a failed report", async () => {
    installFakeHc("live", null);
    const statusFile = writeReport("failed", "could not read the file");
    const result = await waitForCompletion(terminal, 5000, statusFile);
    expect(result.success).toBe(false);
    expect(result.status).toBe("failed");
    expect(result.error).toContain("reported state 'failed'");
  });

  it("treats a killed terminal as cancelled", async () => {
    installFakeHc("killed", null);
    const result = await waitForCompletion(terminal, 5000, undefined);
    expect(result.success).toBe(false);
    expect(result.status).toBe("cancelled");
  });

  it("fails when the terminal exits without a completed report", async () => {
    installFakeHc("finished", 0);
    const result = await waitForCompletion(terminal, 5000, undefined);
    expect(result.success).toBe(false);
    expect(result.status).toBe("failed");
    expect(result.error).toContain("without reporting completed status");
  });

  it("times out when the worker stays silent", async () => {
    installFakeHc("live", null);
    const result = await waitForCompletion(terminal, 1200, undefined);
    expect(result.success).toBe(false);
    expect(result.status).toBe("timeout");
  });

  it("keeps polling while the worker reports working state", async () => {
    installFakeHc("live", null);
    const statusFile = path.join(tempDir, "working-then-done.json");
    fs.writeFileSync(
      statusFile,
      JSON.stringify({ schema: CO_AGENT_STATUS_SCHEMA, state: "working", reportedAtMs: Date.now() }),
    );
    const pending = waitForCompletion(terminal, 6000, statusFile);
    await new Promise((resolve) => setTimeout(resolve, 700));
    fs.writeFileSync(
      statusFile,
      JSON.stringify({
        schema: CO_AGENT_STATUS_SCHEMA,
        state: "completed",
        message: "done now",
        reportedAtMs: Date.now(),
      }),
    );
    const result = await pending;
    expect(result.success).toBe(true);
    expect(result.message).toBe("done now");
  });
});

describe("terminal co-agent states", () => {
  it("treats completed, failed, cancelled, and aborted as terminal", () => {
    for (const state of ["completed", "failed", "cancelled", "aborted"]) {
      expect(TERMINAL_CO_AGENT_STATES.has(state)).toBe(true);
    }
    expect(TERMINAL_CO_AGENT_STATES.has("working")).toBe(false);
  });
});
