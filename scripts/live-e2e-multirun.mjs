#!/usr/bin/env node
/**
 * Live multi-run E2E: several interactive workflows owned by one Pi session.
 *
 * This drives the real package-owned workflow server, its real runner child
 * processes, the real SQLite state, the configured pi-co-agent backend, and one
 * real Pi child per workflow. Every worker writes only inside a guarded
 * temporary workspace and every terminal is closed before the script exits.
 *
 * It proves:
 * - three co-agent workflows of one origin session are visible together;
 * - pausing and resuming one run does not disturb the others;
 * - each run reaches its own worker and accepted report;
 * - cancelling one run leaves the completed runs untouched;
 * - session projection returns runs, currentRunId, and activeRunCount.
 *
 * Usage:
 *   node scripts/live-e2e-multirun.mjs --model PROVIDER/MODEL
 *   node scripts/live-e2e-multirun.mjs --model PROVIDER/MODEL --keep
 *
 * Requires a built `dist/`, a live terminal backend, and an authenticated
 * worker model. The default backend is herdr.
 */

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEMP_PREFIX = "pi-workflows-live-multirun-";
const SESSION = "live-multirun-session";

function usage() {
  return `Usage: node scripts/live-e2e-multirun.mjs --model PROVIDER/MODEL [--keep]

Options:
  --model PROVIDER/MODEL  Exact provider and model for spawned workers.
  --keep                  Keep the guarded temporary root for diagnosis.
  --help                  Show this text.
`;
}

function parseArgs(argv) {
  const options = { model: undefined, keep: false, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") options.help = true;
    else if (argument === "--keep") options.keep = true;
    else if (argument === "--model") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error("--model requires an exact provider/model value");
      }
      if (!/^[^/\s]+\/[^\s]+$/.test(value)) {
        throw new Error(`--model must be an exact provider/model id, received ${value}`);
      }
      options.model = value;
      index += 1;
    } else {
      throw new Error(`Unknown option: ${argument}`);
    }
  }
  if (!options.help && options.model === undefined) {
    throw new Error("A real-model run requires --model provider/model");
  }
  return options;
}

function assertTempRoot(root, temporaryDirectory = os.tmpdir()) {
  const resolved = path.resolve(root);
  if (
    path.dirname(resolved) !== path.resolve(temporaryDirectory) ||
    !path.basename(resolved).startsWith(TEMP_PREFIX)
  ) {
    throw new Error(`Refusing unsafe live multirun path: ${resolved}`);
  }
  return resolved;
}

function dist(relative) {
  return pathToFileURL(path.join(REPO, "dist", relative)).href;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(label, predicate, timeoutMs = 300_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(500);
  }
  throw new Error(`timeout waiting for ${label}`);
}

function stage(message) {
  process.stdout.write(`[live-multirun] ${message}\n`);
}

async function writeCoAgentWorkflow(root, workspace, model) {
  const workflowPath = path.join(root, "live-multirun.workflow.mjs");
  await fs.writeFile(
    workflowPath,
    `import { coAgent, defineWorkflow } from ${JSON.stringify(dist("workflows/index.js"))};
const workspace = process.env.PI_CO_AGENT_E2E_WORKSPACE;
const model = process.env.PI_CO_AGENT_E2E_MODEL;
export default defineWorkflow({
  name: "live-multirun",
  startAt: "work",
  maxSteps: 1,
  nodes: {
    work: coAgent({
      role: "live multirun worker",
      prompt: ({ input }) => {
        const tag = input.tag;
        return [
          "You are a live multi-run worker in a temporary workspace.",
          "Do exactly one write: create " + tag + ".txt containing exactly one line: " + tag,
          "Do not read or edit any other file and run no command.",
          "",
          "Then call workflow_status with:",
          "state \\"completed\\", message \\"" + tag + " done\\", data {\\"tag\\":\\"" + tag + "\\",\\"file\\":\\"" + tag + ".txt\\"}",
        ].join("\\n");
      },
      projectCwd: workspace,
      allowedTools: ["write"],
      model,
      thinking: "low",
      timeoutMs: 240000,
      workerRetention: "never",
      validate: (data) => {
        if (data === null || typeof data !== "object") throw new Error("report must be an object");
        if (typeof data.tag !== "string" || data.file !== data.tag + ".txt") {
          throw new Error("report must carry matching tag/file");
        }
        return { tag: data.tag, file: data.file };
      },
    }),
  },
  edges: [],
});
`,
    "utf8",
  );
  return workflowPath;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(usage());
    return;
  }

  const root = assertTempRoot(await fs.mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX)));
  const workspace = path.join(root, "workspace");
  const stateDir = path.join(root, "state");
  await fs.mkdir(workspace, { recursive: true });
  await fs.mkdir(stateDir, { recursive: true });

  process.env.PI_CO_AGENT_STATE_DIR = path.join(root, "co-agent-state");
  process.env.PI_CO_AGENT_BACKEND ??= "herdr";
  process.env.PI_CO_AGENT_E2E_MODEL = options.model;
  process.env.PI_CO_AGENT_E2E_WORKSPACE = workspace;

  const workflowPath = await writeCoAgentWorkflow(root, workspace, options.model);
  const { WorkflowServer } = await import(dist("server/server.js"));
  const { WorkflowClient } = await import(dist("client/client.js"));
  const { isWorkflowSessionView } = await import(dist("client/view.js"));

  const databasePath = path.join(stateDir, "state.sqlite");
  const server = new WorkflowServer({
    databasePath,
    claimPollMs: 20,
    maxRunners: 4,
    onLog: (line) => stage(`server: ${line}`),
  });
  const client = new WorkflowClient({ databasePath, clientId: "live-multirun" });
  let latestView = null;
  let snapshots = 0;
  let unsubscribe = null;
  let failed = false;

  async function startRun(runId, tag) {
    const resolved = await client.resolveWorkflow({ cwd: workspace, workflowRef: workflowPath });
    const response = await client.request({
      operation: "run.start",
      runId,
      payload: {
        projectPath: workspace,
        workflowName: resolved.workflowName,
        workflowSourceRef: resolved.workflowSourceRef,
        workflowSource: resolved.workflowSource,
        definitionDigest: resolved.definitionDigest,
        definitionSnapshot: resolved.definitionSnapshot,
        input: { tag },
        launchOptions: {},
        originSessionId: SESSION,
        executionMode: "interactive",
      },
    });
    assert.equal(response.outcome, "accepted", `run.start ${runId}: ${JSON.stringify(response)}`);
    stage(`started ${runId}`);
  }

  async function statusOf(runId) {
    const view = await client.getRun(runId);
    return view?.queue.status;
  }

  async function waitStatus(runId, statuses, timeoutMs = 300_000) {
    return await waitFor(
      `${runId} ${statuses.join("|")}`,
      async () => {
        const status = await statusOf(runId);
        return statuses.includes(status) ? status : undefined;
      },
      timeoutMs,
    );
  }

  try {
    await server.start();
    unsubscribe = await client.watchSession(SESSION, (event) => {
      if (event.event !== "session_snapshot") return;
      if (isWorkflowSessionView(event.payload)) {
        latestView = event.payload;
        snapshots += 1;
      }
    });

    stage(`model=${options.model} backend=${process.env.PI_CO_AGENT_BACKEND}`);

    const pauseRun = "live-multirun-pause";
    await startRun(pauseRun, "pause");
    const paused = await client.request({ operation: "run.pause", runId: pauseRun });
    assert.equal(paused.outcome, "accepted", `run.pause: ${JSON.stringify(paused)}`);
    stage(`paused ${pauseRun}`);

    await startRun("live-multirun-a", "alpha");
    await startRun("live-multirun-b", "beta");

    const peak = await waitFor(
      "three carried runs",
      async () => {
        if (latestView === null) return undefined;
        const ids = new Set(latestView.runs.map((run) => run.runId));
        return ids.has(pauseRun) && ids.has("live-multirun-a") && ids.has("live-multirun-b")
          ? latestView
          : undefined;
      },
      60_000,
    );
    assert.equal(
      peak.activeRunCount,
      3,
      `activeRunCount ${peak.activeRunCount} runs=${peak.runs.length}`,
    );
    assert.ok(peak.currentRunId !== null, "currentRunId must be set");
    stage(
      `session peak active=${peak.activeRunCount} current=${peak.currentRunId} runs=${peak.runs
        .map((run) => run.runId)
        .join(",")}`,
    );

    const resumed = await client.request({ operation: "run.resume", runId: pauseRun });
    assert.equal(resumed.outcome, "accepted", `run.resume: ${JSON.stringify(resumed)}`);
    stage(`resumed ${pauseRun}`);

    await Promise.all([
      waitStatus(pauseRun, ["done", "failed", "cancelled"]),
      waitStatus("live-multirun-a", ["done", "failed", "cancelled"]),
      waitStatus("live-multirun-b", ["done", "failed", "cancelled"]),
    ]);

    for (const [runId, tag] of [
      [pauseRun, "pause"],
      ["live-multirun-a", "alpha"],
      ["live-multirun-b", "beta"],
    ]) {
      const view = await client.getRun(runId);
      assert.equal(view?.state.status, "completed", `${runId} state ${view?.state.status}`);
      const attempts = await client.listCoAgentAttempts(runId);
      assert.equal(attempts.attempts.length, 1, `${runId} attempts ${attempts.attempts.length}`);
      const attempt = attempts.attempts[0];
      assert.equal(attempt.reportState, "completed", `${runId} report ${attempt.reportState}`);
      assert.ok(attempt.terminalName, `${runId} terminal missing`);
      assert.ok(attempt.backendId, `${runId} backend id missing`);
      const file = await fs.readFile(path.join(workspace, `${tag}.txt`), "utf8");
      assert.equal(file.trim(), tag, `${runId} file content ${JSON.stringify(file)}`);
      stage(`${runId}: ${attempt.terminalName} report=${attempt.reportState} file=${tag}.txt`);
    }

    const terminals = new Set();
    for (const runId of [pauseRun, "live-multirun-a", "live-multirun-b"]) {
      const attempts = await client.listCoAgentAttempts(runId);
      terminals.add(attempts.attempts[0].terminalName);
    }
    assert.equal(terminals.size, 3, `expected 3 distinct workers, saw ${[...terminals].join(",")}`);
    stage(`distinct workers=${[...terminals].join(",")}`);

    const cancelRun = "live-multirun-cancel";
    await startRun(cancelRun, "cancel");
    await waitStatus(cancelRun, ["running", "starting"], 60_000);
    const cancelled = await client.request({ operation: "run.cancel", runId: cancelRun });
    assert.equal(cancelled.outcome, "accepted", `run.cancel: ${JSON.stringify(cancelled)}`);
    const final = await waitStatus(cancelRun, ["cancelled", "failed", "done"], 120_000);
    assert.notEqual(final, "done", `${cancelRun} unexpectedly completed`);
    stage(`cancelled ${cancelRun} status=${final}`);

    const survivors = await Promise.all(
      [pauseRun, "live-multirun-a", "live-multirun-b"].map((runId) => statusOf(runId)),
    );
    assert.deepEqual(survivors, ["done", "done", "done"], `survivors ${survivors.join(",")}`);
    stage(`survivors=${survivors.join(",")}`);

    stage(`PASS model=${options.model} snapshots=${snapshots}`);
  } catch (error) {
    failed = true;
    stage(`FAILED: ${String(error)}`);
    if (!options.keep) stage(`kept ${root} for diagnosis`);
    process.exitCode = 1;
  } finally {
    try {
      await unsubscribe?.();
    } catch {
      // best effort
    }
    await client.close();
    await server.stop();
    if (options.keep || failed) stage(`root=${root}`);
    else await fs.rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`[live-multirun] FAILED: ${String(error)}\n`);
    process.exitCode = 1;
  });
}
