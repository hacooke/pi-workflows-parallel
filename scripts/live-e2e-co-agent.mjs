#!/usr/bin/env node

/**
 * Focused live end-to-end run for the co-agent node.
 *
 * This is the manual real-transport validation for HCO-72. It drives the real
 * workflow engine, the real durable SQLite attempt store, the real
 * `pi-co-agent` client, the real configured backend (herdr by default), and a
 * real spawned Pi child with a real model. Nothing is faked: only the prompt is
 * constrained so the child's behaviour is predictable.
 *
 * Covered, one phase each:
 * 1. spawn + working progress + validated terminal report on `completed`;
 * 2. a worker that stays idle without a report: one bounded reminder, then a
 *    clear missing-report failure;
 * 3. cancellation mid-turn: interrupt + close, the attempt row closes, and the
 *    terminal is gone;
 * 4. runner park (the runner stops without a terminal event) and resume: the
 *    run stays resumable, and the resumed run completes through a fresh worker.
 *
 * Non-destructive by construction: every worker runs in a temp directory, every
 * prompt is read-only, and every terminal this script spawns is closed before
 * it exits. The co-agent inbox state root is a temp directory, so no user
 * co-agent state is touched.
 *
 * The four phases above are the transport probes. The interactive scenario
 * suite (HCO-84) runs the same style of live check per scenario:
 *
 *   node scripts/live-e2e-co-agent.mjs --model PROVIDER/MODEL --scenario all
 *   node scripts/live-e2e-co-agent.mjs --model PROVIDER/MODEL --scenario plan-devs-review,report-contract
 *
 * Scenario workflows live in `examples/co-agent-e2e/` and are non-discoverable.
 * The scenario code is shared with the automated fake-transport test.
 *
 * Usage:
 *   npm run test:e2e:live:co-agent -- --model google/gemini-3.6-flash
 *   node scripts/live-e2e-co-agent.mjs --model PROVIDER/MODEL [--keep]
 *   node scripts/live-e2e-co-agent.mjs --model PROVIDER/MODEL --scenario all
 *   node scripts/live-e2e-co-agent.mjs --list-scenarios
 */

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
  SCENARIOS,
  SCENARIO_DIR,
  parseScenarioSelection,
  runScenarios,
  runnableScenarioNames,
  waitUntil,
  workersFromTrace as scenarioWorkersFromTrace,
} from "./co-agent-e2e-scenarios.mjs";

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEMP_PREFIX = "pi-workflows-co-agent-live-";
const NODE_TIMEOUT_MS = 10 * 60_000;
const DIAGNOSTIC_CHARS = 8_000;
const RUNNER_SCRIPT = path.join(REPO_ROOT, "scripts", "co-agent-e2e-runner.mjs");
const CLI_ENTRY = path.join(REPO_ROOT, "dist", "viewer", "cli.js");

export function parseArgs(argv) {
  const options = {
    keep: false,
    model: undefined,
    help: false,
    sharedPi: false,
    listScenarios: false,
    piw: undefined,
    scenarios: [],
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--keep") options.keep = true;
    else if (argument === "--shared-pi") options.sharedPi = true;
    else if (argument === "--help" || argument === "-h") options.help = true;
    else if (argument === "--list-scenarios") options.listScenarios = true;
    else if (argument === "--scenario") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error("--scenario needs a value: all, or a comma-separated list of names");
      }
      options.scenarios.push(parseScenarioSelection(value));
      index += 1;
    } else if (argument === "--piw") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error("--piw requires an absolute or relative path to the piw binary");
      }
      options.piw = path.resolve(value);
      index += 1;
    } else if (argument === "--model") {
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
  if (!options.help && !options.listScenarios && options.model === undefined) {
    throw new Error("A real-model run requires --model provider/model");
  }
  return options;
}

function scenarioListText() {
  const lines = ["Scenarios (run one with --scenario <name>, all with --scenario all):"];
  for (const [name, scenario] of Object.entries(SCENARIOS)) {
    const state =
      typeof scenario.run === "function" ? "runnable" : `blocked by ${scenario.blockedBy}`;
    lines.push(`  ${name} — ${scenario.description} [${state}]`);
  }
  return `${lines.join("\n")}\n`;
}

function usage() {
  return `Usage:
  npm run test:e2e:live:co-agent -- --model google/gemini-3.6-flash
  npm run test:e2e:live:co-agent -- --model PROVIDER/MODEL --scenario all

Options:
  --model PROVIDER/MODEL  Exact Pi provider and model id for the spawned worker.
  --scenario VALUE        Run interactive scenarios instead of the transport
                          phases. VALUE is \`all\` or a comma-separated list of
                          names (see --list-scenarios). Repeatable.
  --list-scenarios        Print the scenario names, descriptions, and blockers.
  --keep                  Keep the guarded temporary root for diagnosis.
  --shared-pi             Let the child inherit the terminal backend's real Pi
                          profile. Needed when provider auth lives there (for
                          example an OAuth or gateway provider). The default is
                          an isolated profile under the temporary root.
  --piw PATH              Built piw binary for the child-sessions scenario
                          (default: PIW_BINARY or tui/target/release/piw).
  --help                  Show this text.

This script spawns real co-agent terminals through the configured pi-co-agent
backend. Every prompt is read-only and every terminal it creates is closed.
Requires an authenticated Pi child (for example GEMINI_API_KEY in the terminal
backend's environment) and a live herdr core.`;
}

function stage(message) {
  process.stdout.write(`[live-co-agent] ${message}\n`);
}

function tail(text, length = DIAGNOSTIC_CHARS) {
  return text.length <= length ? text : text.slice(-length);
}

export function assertTempRoot(root, temporaryDirectory = os.tmpdir()) {
  const resolvedRoot = path.resolve(root);
  if (
    path.dirname(resolvedRoot) !== path.resolve(temporaryDirectory) ||
    !path.basename(resolvedRoot).startsWith(TEMP_PREFIX)
  ) {
    throw new Error(`Refusing unsafe co-agent live E2E path: ${resolvedRoot}`);
  }
  return resolvedRoot;
}

async function removeTempRoot(root) {
  const safeRoot = assertTempRoot(root);
  const stat = await fs.lstat(safeRoot);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Refusing non-directory co-agent live E2E cleanup path: ${safeRoot}`);
  }
  await fs.rm(safeRoot, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 });
}

/**
 * The spawned child inherits the terminal daemon's environment, so the user's
 * global Pi config, packages, and default model would leak into the run. The
 * runtime's `piBinary` seam lets the live harness point the child at a wrapper
 * instead: it sets an isolated `PI_CODING_AGENT_DIR`, so the child loads only
 * the extensions passed on its command line and uses the exact `--model` from
 * the run. Nothing outside the temporary root is written.
 */
async function isolatedPiWrapper(root) {
  const profile = path.join(root, "pi-profile");
  await fs.mkdir(profile, { recursive: true });
  const wrapper = path.join(root, "co-agent-live-pi");
  const script = [
    "#!/bin/sh",
    "# Isolated Pi profile for the co-agent live E2E.",
    `PI_CODING_AGENT_DIR='${profile.replaceAll("'", "'\\''")}'`,
    "export PI_CODING_AGENT_DIR",
    'exec pi "$@"',
    "",
  ].join("\n");
  await fs.writeFile(wrapper, script, { mode: 0o755 });
  return wrapper;
}

async function runPhase(name, operation) {
  stage(`${name}: start`);
  const started = Date.now();
  const details = await operation();
  stage(`${name}: PASS (${Math.round((Date.now() - started) / 1000)}s)`);
  return details;
}

function reportPrompt() {
  return [
    "You are a co-agent worker in a temporary directory. This is a transport test: do not read, edit, or create any file and run no mutating command.",
    "",
    'Step 1: call the workflow_status tool with state "working" and message "starting".',
    'Step 2: call the workflow_status tool with state "completed", message "live report ok", and data {"checked":["spawn","progress","report"]}.',
    "",
    "Then stop. Do not call any other tool.",
  ].join("\n");
}

function missingReportPrompt() {
  return [
    "You are a co-agent worker in a temporary directory. This is a transport test.",
    "",
    "Do not call the workflow_status tool at all, and do not call it even if you are reminded or nudged later.",
    "Reply with exactly: DONE. Then stop.",
  ].join("\n");
}

function longTaskPrompt() {
  return [
    "You are a co-agent worker in a temporary directory. This is a transport test: do not read, edit, or create any file.",
    "",
    'Call the workflow_status tool with state "working" and message "started".',
    "Then run the bash command: sleep 120",
    'After it finishes, call the workflow_status tool with state "completed" and message "long task done".',
  ].join("\n");
}

function resumePrompt() {
  return [
    "You are a co-agent worker in a temporary directory. This is a transport test: do not read, edit, or create any file.",
    "",
    'Call the workflow_status tool with state "working" and message "resuming".',
    "Then run the bash command: sleep 20",
    'After it finishes, call the workflow_status tool with state "completed", message "resumed ok", and data {"resumed":true}.',
  ].join("\n");
}

/**
 * Validate the accepted report data before it becomes the node result. This is
 * the live proof that `validate` runs before the report commit.
 */
function validateReportData(data) {
  assert.ok(data !== null && typeof data === "object", "the report must carry structured data");
  assert.deepEqual(
    data.checked,
    ["spawn", "progress", "report"],
    `unexpected report data: ${JSON.stringify(data)}`,
  );
  return data;
}

/** The live harness runs only co-agent and compute nodes. */
function unimplementedExecutor() {
  return {
    preservesActiveTimeBudget: false,
    async runAgentStep() {
      throw new Error("this live harness only runs co-agent and compute nodes");
    },
  };
}

function workflowDefinitions(modules, options) {
  const { coAgent, compute, defineWorkflow } = modules;
  const base = { projectCwd: options.cwd, model: options.model, thinking: "low" };
  return {
    report: defineWorkflow({
      contractId: "pi-workflows.live-co-agent-report.v1",
      name: "live-co-agent-report",
      startAt: "work",
      maxSteps: 2,
      nodes: {
        work: coAgent({
          role: "live transport worker",
          prompt: reportPrompt,
          allowedTools: ["read"],
          reportSchema: {
            type: "object",
            properties: { checked: { type: "array", items: { type: "string" } } },
            required: ["checked"],
            additionalProperties: false,
          },
          validate: validateReportData,
          workerRetention: "never",
          timeoutMs: NODE_TIMEOUT_MS,
          ...base,
        }),
        finish: compute({ run: ({ outputs }) => outputs.work }),
      },
      edges: [{ from: "work", to: "finish" }],
    }),
    reminder: defineWorkflow({
      contractId: "pi-workflows.live-co-agent-reminder.v1",
      name: "live-co-agent-reminder",
      startAt: "work",
      maxSteps: 1,
      nodes: {
        work: coAgent({
          role: "live worker without a report",
          prompt: missingReportPrompt,
          allowedTools: ["read"],
          reportData: "none",
          onMissingReport: "remind",
          // One reminder in the live run: the automated suite covers the
          // default two-then-fail budget without spending extra model turns.
          maxReportReminders: 1,
          workerRetention: "never",
          timeoutMs: NODE_TIMEOUT_MS,
          ...base,
        }),
      },
      edges: [],
    }),
    cancel: defineWorkflow({
      contractId: "pi-workflows.live-co-agent-cancel.v1",
      name: "live-co-agent-cancel",
      startAt: "work",
      maxSteps: 1,
      nodes: {
        work: coAgent({
          role: "live cancellable worker",
          prompt: longTaskPrompt,
          allowedTools: ["read", "bash"],
          reportData: "none",
          workerRetention: "never",
          timeoutMs: NODE_TIMEOUT_MS,
          ...base,
        }),
      },
      edges: [],
    }),
    resume: defineWorkflow({
      contractId: "pi-workflows.live-co-agent-resume.v1",
      name: "live-co-agent-resume",
      startAt: "work",
      maxSteps: 1,
      nodes: {
        work: coAgent({
          role: "live resumable worker",
          prompt: resumePrompt,
          allowedTools: ["read", "bash"],
          reportSchema: {
            type: "object",
            properties: { resumed: { type: "boolean" } },
            required: ["resumed"],
            additionalProperties: false,
          },
          workerRetention: "never",
          timeoutMs: NODE_TIMEOUT_MS,
          ...base,
        }),
      },
      edges: [],
    }),
  };
}

/**
 * The built layout is what ships and what the installed package runs, so the
 * live run imports `dist`. A missing build is a clear error.
 */
async function importLiveModules() {
  const entry = path.join(REPO_ROOT, "dist", "workflows", "index.js");
  try {
    await fs.access(entry);
  } catch {
    throw new Error(`Built runtime is missing at ${entry}; run npm run build first`);
  }
  const workflows = await import(pathToFileURL(entry).href);
  const clientModule = await import(
    pathToFileURL(path.join(REPO_ROOT, "dist", "workflows", "co-agent", "client.js")).href
  );
  return {
    WorkflowEngine: workflows.WorkflowEngine,
    WorkflowRunStore: workflows.WorkflowRunStore,
    coAgent: workflows.coAgent,
    compute: workflows.compute,
    defineWorkflow: workflows.defineWorkflow,
    loadWorkflowFile: workflows.loadWorkflowFile,
    createCoAgentClient: clientModule.createCoAgentClient,
  };
}

/**
 * Poll the durable trace until the run recorded a launched worker, then run
 * `action` and stop polling. The runtime commits its own transitions, so a
 * trace poll is the only honest signal that the worker exists.
 */
function watchForLaunch(store, runId, action) {
  const timer = setInterval(() => {
    if (workersFromTrace(store, runId).length === 0) return;
    clearInterval(timer);
    action();
  }, 250);
  return timer;
}

/** Backend ids the run's call requests and launches recorded. */
function workersFromTrace(store, runId) {
  const events = store.readRun(runId, { includeTrace: true })?.traceEvents ?? [];
  return events
    .filter((event) => event.type === "co_agent_launched")
    .map((event) => event.payload?.backendId)
    .filter((backendId) => typeof backendId === "string");
}

/**
 * Wait for the runtime's own cancellation cleanup to land durably.
 *
 * The engine bounds how long it waits for an aborted co-agent dispatch
 * (`ABORT_CLEANUP_GRACE_MS`), so a real backend's interrupt plus close can
 * finish after `engine.run()` already returned the terminal run state. The
 * harness still requires the durable `co_agent_closed` event and the closed
 * attempt row; it only stops assuming the close is instantaneous, and it
 * reports how far behind the run state the cleanup was.
 */
async function waitForDurableClose(store, runId, nodeId, timeoutMs = 60_000) {
  const started = Date.now();
  for (;;) {
    const closed = traceTypes(store, runId).includes("co_agent_closed");
    const open = store.findCoAgentAttempt(runId, nodeId);
    if (closed && open === undefined) return Date.now() - started;
    if (Date.now() - started > timeoutMs) {
      throw new Error(
        `worker cleanup for ${runId} did not land within ${timeoutMs}ms ` +
          `(co_agent_closed=${closed}, attemptOpen=${open !== undefined})`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

function traceTypes(store, runId) {
  return (store.readRun(runId, { includeTrace: true })?.traceEvents ?? []).map(
    (event) => event.type,
  );
}

/**
 * Assert every worker this phase spawned is no longer live. A finished or
 * already-removed terminal is fine; a live one is a leaked worker.
 */
async function assertNoLiveWorkers(client, phaseName, backendIds) {
  for (const backendId of backendIds) {
    const info = await client.getTerminal(backendId);
    if (!info.ok) continue;
    assert.notEqual(
      info.value.state,
      "live",
      `${phaseName}: terminal ${backendId} (${info.value.name ?? "unnamed"}) is still live`,
    );
  }
}

/** Run id one scenario uses; unique per scenario so stores and traces never mix. */
export function scenarioRunId(key) {
  return `co-agent-e2e-${key}`;
}

/**
 * Durable state path one scenario writes. The retained-worker scenario uses the
 * state database the shipped operator CLI reads (`$HOME/.pi/agent/workflows`), so
 * `pi-workflows co-agent list/close` sees the same rows; every other scenario
 * gets its own file.
 */
export function scenarioStorePath(root, key) {
  return key === "retained-worker" || key === "child-sessions"
    ? path.join(root, "home", ".pi", "agent", "workflows", "state.sqlite")
    : path.join(root, "scenarios", `${key}.db`);
}

/** Record every worker a store's runs launched, for best-effort cleanup. */
function harvestWorkers(store, spawned) {
  let runs;
  try {
    runs = store.listRuns({ includeTrace: true });
  } catch {
    return;
  }
  for (const run of runs) {
    for (const event of run.traceEvents ?? []) {
      const backendId = event.payload?.backendId;
      if (event.type === "co_agent_launched" && typeof backendId === "string") {
        spawned.add(backendId);
      }
    }
  }
}

/** Load the workflow definition a scenario needs, by path, through the loader. */
async function loadScenarioWorkflow(modules, key) {
  const scenario = SCENARIOS[key];
  if (scenario === undefined || typeof scenario.file !== "string") {
    throw new Error(`Scenario ${JSON.stringify(key)} has no workflow file`);
  }
  return await modules.loadWorkflowFile(path.join(SCENARIO_DIR, scenario.file));
}

function providerModelParts(exactModel) {
  const slash = exactModel.indexOf("/");
  if (slash <= 0 || slash === exactModel.length - 1) {
    throw new Error(`Expected an exact provider/model value, saw ${exactModel}`);
  }
  return { provider: exactModel.slice(0, slash), modelId: exactModel.slice(slash + 1) };
}

/** Run one short RPC exchange against a real Pi process and close it. */
async function withPiRpc(binary, args, cwd, operation) {
  const child = spawn(binary, args, {
    cwd,
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let stdoutBuffer = "";
  let stderr = "";
  let nextId = 0;
  const pending = new Map();
  child.stdout.on("data", (chunk) => {
    stdoutBuffer += chunk.toString("utf8");
    for (;;) {
      const newline = stdoutBuffer.indexOf("\n");
      if (newline < 0) return;
      const line = stdoutBuffer.slice(0, newline).trim();
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      if (line.length === 0) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      if (message.type === "response" && typeof message.id === "string") {
        const waiter = pending.get(message.id);
        if (waiter !== undefined) {
          pending.delete(message.id);
          clearTimeout(waiter.timer);
          if (message.success === true) waiter.resolve(message.data);
          else waiter.reject(new Error(message.error ?? `Pi RPC ${message.command} failed`));
        }
      }
    }
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });
  const request = (type, fields = {}, timeoutMs = 30_000) => {
    const id = `live-co-agent-child-${++nextId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Pi RPC ${type} timed out: ${tail(stderr)}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin.write(`${JSON.stringify({ id, type, ...fields })}\n`);
    });
  };
  try {
    return await operation({ request, stderr: () => stderr });
  } finally {
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("Pi RPC stopped"));
    }
    pending.clear();
    child.stdin.end();
    child.kill("SIGTERM");
    const closed = await Promise.race([
      once(child, "close").then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 3_000)),
    ]);
    if (!closed && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
}

async function resumeChildSessionLive(input, options) {
  const { provider, modelId } = providerModelParts(options.model);
  const binary = options.piBinary ?? "pi";
  const args = [
    "--mode",
    "rpc",
    "--session",
    input.sessionFile,
    "--session-dir",
    input.sessionDir,
    "--provider",
    provider,
    "--model",
    modelId,
    "--no-extensions",
    "--no-skills",
    "--no-themes",
    "--no-prompt-templates",
    "--no-context-files",
  ];
  return await withPiRpc(binary, args, options.workspace, async ({ request }) => {
    const state = await request("get_state");
    const entriesData = await request("get_entries");
    assert.equal(state.sessionId, input.sessionId, "resumed Pi session changed its session id");
    assert.equal(
      state.sessionFile,
      input.sessionFile,
      "resumed Pi session changed its session file",
    );
    assert.ok(
      Array.isArray(entriesData.entries) && entriesData.entries.length > 0,
      "resumed Pi session has no conversation entries",
    );
    return {
      sessionId: state.sessionId,
      sessionFile: state.sessionFile,
      sessionDir: input.sessionDir,
      entries: entriesData.entries.length,
    };
  });
}

/**
 * The scenario engine runs directly rather than through the server queue, so a
 * completed run has no run_queue row. The shipped server view reads runs
 * through that queue; add the terminal row the server would normally own.
 */
async function ensureServerRunQueueRow(databasePath, runId) {
  const { default: Database } = await import("better-sqlite3");
  const database = new Database(databasePath);
  try {
    if (database.prepare("SELECT 1 FROM run_queue WHERE run_id = ?").get(runId) !== undefined) {
      return;
    }
    const run = database
      .prepare(
        `SELECT r.status, r.created_at AS createdAt, r.updated_at AS updatedAt,
                r.finished_at AS finishedAt, b.origin_session_id AS originSessionId
           FROM runs r LEFT JOIN run_bindings b ON b.run_id = r.run_id
          WHERE r.run_id = ?`,
      )
      .get(runId);
    if (run === undefined) throw new Error(`Workflow run not found for piw snapshot: ${runId}`);
    if (run.originSessionId === null) {
      database
        .prepare(
          `INSERT INTO run_bindings(run_id, origin_session_id, execution_mode, created_at)
           VALUES (?, ?, 'headless', ?)`,
        )
        .run(runId, runId, run.createdAt);
      run.originSessionId = runId;
    }
    const status =
      run.status === "completed"
        ? "done"
        : run.status === "failed" || run.status === "timed_out"
          ? "failed"
          : run.status === "cancelled"
            ? "cancelled"
            : "done";
    const finishedAt = run.finishedAt ?? run.updatedAt;
    database
      .prepare(
        `INSERT INTO run_queue(
           run_id, status, available_at, origin_session_id, created_at, updated_at,
           started_at, finished_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        runId,
        status,
        finishedAt,
        run.originSessionId ?? null,
        run.createdAt,
        run.updatedAt,
        run.createdAt,
        finishedAt,
      );
  } finally {
    database.close();
  }
}

async function piwChildSnapshotLive(input, options) {
  const home = path.join(options.root, "home");
  const env = { ...process.env, HOME: home };
  const socketPath = path.join(home, ".pi", "agent", "workflows", "server", "server.sock");
  try {
    await fs.access(options.piwBinary);
  } catch {
    throw new Error(
      `Built piw binary is missing at ${options.piwBinary}; run cargo build --manifest-path tui/Cargo.toml --release`,
    );
  }
  await ensureServerRunQueueRow(scenarioStorePath(options.root, "child-sessions"), input.runId);
  await execFileAsync(process.execPath, [CLI_ENTRY, "server", "start"], {
    cwd: options.workspace,
    env,
    maxBuffer: 16 * 1024 * 1024,
  });
  const args = [input.runId, "--once", "--conversation", input.segmentKey];
  const { stdout } = await execFileAsync(options.piwBinary, args, {
    cwd: options.workspace,
    env: { ...env, PIW_SOCKET: socketPath, PIW_NO_AUTOSTART: "1" },
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}

/**
 * The live scenario context: real engine, real store, real transport, a killed
 * runner child for the restart scenario, and the shipped CLI for the operator
 * scenario. The scenario module only sees these seams.
 */
function createScenarioContext(options) {
  const { root, workspace, modules, client, spawned, engineOptions, stage: log } = options;
  const definitions = new Map();

  async function workflow(key) {
    if (!definitions.has(key)) definitions.set(key, await loadScenarioWorkflow(modules, key));
    return definitions.get(key);
  }

  function openStore(key) {
    const storePath = scenarioStorePath(root, key);
    const store = new modules.WorkflowRunStore(storePath);
    const close = store.close.bind(store);
    store.close = () => {
      harvestWorkers(store, spawned);
      close();
    };
    return store;
  }

  async function runOperatorCli(args) {
    const cliEnv = { ...process.env, HOME: path.join(root, "home") };
    try {
      const { stdout } = await execFileAsync(process.execPath, [CLI_ENTRY, ...args], {
        cwd: workspace,
        env: cliEnv,
        maxBuffer: 16 * 1024 * 1024,
      });
      const trimmed = stdout.trim();
      return trimmed === "" ? null : JSON.parse(trimmed);
    } catch (error) {
      const stderr = typeof error?.stderr === "string" ? error.stderr.trim() : "";
      throw new Error(
        `pi-workflows ${args.join(" ")} failed: ${tail(stderr === "" ? String(error) : stderr)}`,
      );
    }
  }

  return {
    stage: log,
    workspace,
    modules,
    client,
    runId: scenarioRunId,
    workflow,
    openStore,
    engineOptions,
    runner: {
      async crash(key) {
        const runId = scenarioRunId(key);
        const storePath = scenarioStorePath(root, key);
        const workflowFile = path.join(SCENARIO_DIR, SCENARIOS[key].file);
        await fs.mkdir(path.dirname(storePath), { recursive: true });
        const child = spawn(
          process.execPath,
          [RUNNER_SCRIPT, "--workflow", workflowFile, "--run-id", runId, "--database", storePath],
          { cwd: workspace, env: process.env, stdio: ["ignore", "ignore", "pipe"] },
        );
        let stderr = "";
        child.stderr.on("data", (chunk) => {
          if (stderr.length < DIAGNOSTIC_CHARS) stderr += String(chunk);
        });
        const probe = new modules.WorkflowRunStore(storePath);
        try {
          await waitUntil(() => scenarioWorkersFromTrace(probe, runId).length > 0, {
            timeoutMs: 5 * 60_000,
            intervalMs: 150,
            label: `${key}: co-agent launch in the child runner`,
          });
          const launchedWorkers = scenarioWorkersFromTrace(probe, runId).length;
          harvestWorkers(probe, spawned);
          log(`${key}: killing the runner after ${launchedWorkers} launched worker(s)`);
          return { launchedWorkers };
        } finally {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGKILL");
            await once(child, "exit").catch(() => undefined);
          }
          probe.close();
          if (stderr.trim() !== "") log(`${key}: runner stderr: ${tail(stderr)}`);
        }
      },
      async resume(key) {
        const runId = scenarioRunId(key);
        const store = openStore(key);
        try {
          const engine = new modules.WorkflowEngine(engineOptions(store));
          return await engine.resumeRun(await workflow(key), runId);
        } finally {
          store.close();
        }
      },
    },
    operator: {
      async list(runId, listOptions = {}) {
        return await runOperatorCli([
          "co-agent",
          "list",
          runId,
          ...(listOptions.open === false ? [] : ["--open"]),
          "--json",
        ]);
      },
      async close(runId, nodeId) {
        return await runOperatorCli(["co-agent", "close", runId, nodeId, "--json"]);
      },
    },
    async resumeChildSession(input) {
      return await resumeChildSessionLive(input, {
        model: options.model,
        piBinary: options.piBinary,
        workspace,
      });
    },
    async piwChildSnapshot(input) {
      return await piwChildSnapshotLive(input, {
        root,
        workspace,
        piwBinary: options.piwBinary,
      });
    },
  };
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (options.listScenarios) {
    process.stdout.write(scenarioListText());
    return;
  }

  const root = assertTempRoot(await fs.mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX)));
  const workspace = path.join(root, "workspace");
  await fs.mkdir(workspace, { recursive: true });
  // Isolate the co-agent inbox and attempt state: no user state is written.
  process.env.PI_CO_AGENT_STATE_DIR = path.join(root, "co-agent-state");
  process.env.PI_CO_AGENT_BACKEND ??= "herdr";

  const modules = await importLiveModules();
  const { WorkflowEngine, WorkflowRunStore, createCoAgentClient } = modules;
  const client = createCoAgentClient();
  const backend = client.resolveBackend();
  const stateRoot = await client.resolveStateRoot();
  const workflows = workflowDefinitions(modules, { ...options, cwd: workspace });
  // Default: an isolated child profile, so the live run cannot depend on the
  // user's global Pi config. `--shared-pi` is for providers whose auth lives in
  // that profile (OAuth or a local gateway), where isolation has no auth at all.
  const piBinary = options.sharedPi ? undefined : await isolatedPiWrapper(root);
  const piwBinary =
    options.piw ??
    process.env.PIW_BINARY ??
    path.join(REPO_ROOT, "tui", "target", "release", "piw");
  stage(
    `backend=${backend} stateRoot=${stateRoot} model=${options.model} pi=${piBinary ?? "shared"} piw=${piwBinary}`,
  );
  if (backend !== "herdr") stage(`warning: backend ${backend} is not the reference herdr backend`);

  /**
   * Backend ids the durable trace recorded, so cleanup and assertions never
   * guess. The co-agent runtime commits its own transitions, which bypass the
   * engine's `onEvent` hook, so the stored trace is the source of truth.
   */
  const spawned = new Set();
  const workersOf = (store, runId) => {
    const ids = workersFromTrace(store, runId);
    for (const id of ids) spawned.add(id);
    return ids;
  };
  const engineOptions = (store, extra = {}) => ({
    executor: unimplementedExecutor(),
    maxSteps: 2,
    store,
    coAgent: {
      client,
      waitSliceMs: 5_000,
      ...(piBinary === undefined ? {} : { piBinary }),
    },
    ...(extra.onEvent === undefined ? {} : { onEvent: extra.onEvent }),
  });

  const stories = [];
  try {
    if (options.scenarios.length > 0) {
      const names = [...new Set(options.scenarios.flat())];
      // Scenario workflows read their runtime from these values at load time, so
      // one command runs one scenario against the same real backend and model.
      process.env.PI_CO_AGENT_E2E_WORKSPACE = workspace;
      process.env.PI_CO_AGENT_E2E_MODEL = options.model;
      process.env.PI_CO_AGENT_E2E_THINKING = "low";
      process.env.PI_CO_AGENT_E2E_TIMEOUT_MS = String(NODE_TIMEOUT_MS);
      process.env.PI_CO_AGENT_E2E_TIMEOUT_RUN_MS = String(60_000);
      process.env.PI_CO_AGENT_E2E_PI_BINARY = piBinary ?? "pi";
      await fs.mkdir(path.join(root, "home"), { recursive: true });
      await fs.mkdir(path.join(root, "scenarios"), { recursive: true });

      const context = createScenarioContext({
        root,
        workspace,
        modules,
        client,
        spawned,
        engineOptions,
        stage,
        model: options.model,
        piBinary,
        piwBinary,
      });
      stage(`scenarios=${names.join(",")} model=${options.model}`);
      const results = await runScenarios(names, context);
      const failed = results.filter((result) => result.passed === false);
      if (failed.length > 0) {
        throw new Error(
          `${failed.length} of ${results.length} scenario(s) failed: ${failed
            .map((result) => result.name)
            .join(", ")}`,
        );
      }
      stage(
        `ALL SCENARIOS PASSED model=${options.model} backend=${backend} scenarios=${results.length}`,
      );
      for (const result of results) {
        stage(`  ${result.name}: ${JSON.stringify(result.facts ?? {}).slice(0, 600)}`);
      }
      return;
    }

    // ---------------------------------------------------------------- phase 1
    stories.push(
      await runPhase("spawn + working progress + validated report", async () => {
        const runId = "co-agent-live-report";
        const store = new WorkflowRunStore(path.join(root, "report.db"));
        const events = [];
        const engine = new WorkflowEngine(
          engineOptions(store, { onEvent: (event) => events.push(event) }),
        );

        const result = await engine.run(workflows.report, { task: "live-report" }, { runId });
        const output = result.state.outputs.work;
        const types = traceTypes(store, runId);
        const progressUpdates = (result.state.updates ?? []).filter(
          (update) => update.type === "progress",
        );
        const progressEvents = events.filter(
          (event) => event.type === "update_published" && event.payload?.type === "progress",
        );

        assert.equal(
          result.state.status,
          "completed",
          `report phase status was ${result.state.status}: ${tail(JSON.stringify(result.state.steps))}`,
        );
        assert.equal(result.state.steps.at(-1)?.outcome, "ok");
        assert.equal(
          output?.state,
          "completed",
          `unexpected worker report: ${JSON.stringify(output)}`,
        );
        assert.equal(
          output?.message,
          "live report ok",
          "the accepted report message did not round-trip",
        );
        assert.deepEqual(output?.data, { checked: ["spawn", "progress", "report"] });
        assert.ok(
          types.includes("co_agent_launch_requested"),
          "no durable launch intent was recorded",
        );
        assert.ok(types.includes("co_agent_report"), "no durable report was recorded");
        assert.ok(
          types.includes("co_agent_closed"),
          "the worker was not closed after the accepted report",
        );
        assert.ok(progressUpdates.length >= 1, "no progress update was projected");
        assert.ok(progressEvents.length >= 1, "no progress update trace event was observed");
        assert.equal(
          store.findCoAgentAttempt(runId, "work"),
          undefined,
          "the attempt row stayed open",
        );
        const workers = workersOf(store, runId);
        assert.ok(workers.length >= 1, "no worker was recorded in the durable trace");
        await assertNoLiveWorkers(client, "report", workers);
        return { phase: "report", runId, worker: output?.worker, progress: progressUpdates.length };
      }),
    );

    // ---------------------------------------------------------------- phase 2
    stories.push(
      await runPhase("idle without report: bounded reminder then failure", async () => {
        const runId = "co-agent-live-reminder";
        const store = new WorkflowRunStore(path.join(root, "reminder.db"));
        const engine = new WorkflowEngine(engineOptions(store));

        const result = await engine.run(workflows.reminder, {}, { runId });
        const step = result.state.steps.at(-1);
        const types = traceTypes(store, runId);
        const reminders = types.filter((type) => type === "co_agent_report_reminder").length;

        assert.equal(
          result.state.status,
          "failed",
          `expected a failed run, got ${result.state.status}`,
        );
        assert.match(
          String(step?.error),
          /stopped without a final report/,
          `missing-report failure text was not used: ${String(step?.error)}`,
        );
        assert.match(
          String(step?.error),
          /1 reminder sent/,
          "the bounded reminder count is not reported",
        );
        assert.equal(reminders, 1, `expected one durable reminder trace event, saw ${reminders}`);
        assert.equal(
          store.findCoAgentAttempt(runId, "work"),
          undefined,
          "the attempt row stayed open",
        );
        await assertNoLiveWorkers(client, "reminder", workersOf(store, runId));
        return { phase: "reminder", runId, reminders };
      }),
    );

    // ---------------------------------------------------------------- phase 3
    stories.push(
      await runPhase("cancellation cleanup", async () => {
        const runId = "co-agent-live-cancel";
        const store = new WorkflowRunStore(path.join(root, "cancel.db"));
        let cancelTimer;
        let engine;
        engine = new WorkflowEngine(
          engineOptions(store, {
            onEvent: (event) => {
              if (event.type === "node_started") {
                // Cancel once the live worker exists and has started its turn.
                cancelTimer = watchForLaunch(store, runId, () => engine.cancel());
              }
            },
          }),
        );

        const result = await engine.run(workflows.cancel, {}, { runId });
        clearTimeout(cancelTimer);
        const cleanupWaitMs = await waitForDurableClose(store, runId, "work");
        if (cleanupWaitMs > 0) {
          stage(
            `cancel: worker interrupt + close landed ${cleanupWaitMs}ms after the run reported cancelled`,
          );
        }
        const types = traceTypes(store, runId);

        assert.equal(
          result.state.status,
          "cancelled",
          `expected a cancelled run, got ${result.state.status}`,
        );
        assert.ok(types.includes("co_agent_closed"), "the cancelled worker was not closed durably");
        assert.equal(
          store.findCoAgentAttempt(runId, "work"),
          undefined,
          "the attempt row stayed open",
        );
        await assertNoLiveWorkers(client, "cancel", workersOf(store, runId));
        return { phase: "cancel", runId, cleanupWaitMs };
      }),
    );

    // ---------------------------------------------------------------- phase 4
    stories.push(
      await runPhase("runner park then resume", async () => {
        const runId = "co-agent-live-resume";
        const store = new WorkflowRunStore(path.join(root, "resume.db"));
        let launchWatch;
        let parkTimer;
        let parked;
        parked = new WorkflowEngine(
          engineOptions(store, {
            onEvent: (event) => {
              if (event.type === "node_started") {
                // Park once the live worker exists and has started its turn.
                // The runtime commits `co_agent_launched` itself, bypassing
                // `onEvent`, so the durable trace is the only honest signal.
                launchWatch = watchForLaunch(store, runId, () => {
                  clearInterval(launchWatch);
                  parkTimer = setTimeout(() => parked.park(), 4_000);
                });
              }
            },
          }),
        );

        const interrupted = await parked.run(workflows.resume, {}, { runId });
        clearInterval(launchWatch);
        clearTimeout(parkTimer);
        const parkCleanupWaitMs = await waitForDurableClose(store, runId, "work");
        if (parkCleanupWaitMs > 0) {
          stage(
            `park: worker interrupt + close landed ${parkCleanupWaitMs}ms after the parked run returned`,
          );
        }
        assert.equal(
          interrupted.state.status,
          "running",
          `a parked run must stay resumable, got ${interrupted.state.status}`,
        );
        assert.equal(
          store.findCoAgentAttempt(runId, "work"),
          undefined,
          "park did not close the interrupted attempt",
        );
        await assertNoLiveWorkers(client, "park", workersOf(store, runId));

        const resumed = new WorkflowEngine(engineOptions(store));
        const result = await resumed.resumeRun(workflows.resume, runId);
        const launches = traceTypes(store, runId).filter(
          (type) => type === "co_agent_launch_requested",
        ).length;

        assert.equal(
          result.state.status,
          "completed",
          `resumed run status was ${result.state.status}`,
        );
        assert.equal(launches, 2, `expected one launch per attempt, saw ${launches}`);
        assert.deepEqual(result.state.outputs.work?.data, { resumed: true });
        await assertNoLiveWorkers(client, "resume", workersOf(store, runId));
        store.close();
        return { phase: "resume", runId, launches };
      }),
    );

    stage(`ALL PHASES PASSED model=${options.model} backend=${backend}`);
    for (const story of stories) stage(`  ${story.phase}: ${JSON.stringify(story)}`);
  } finally {
    // Best effort: never leave a terminal this run spawned behind.
    for (const backendId of spawned) {
      try {
        const closed = await client.close(backendId);
        if (!closed.ok)
          stage(`cleanup: terminal ${backendId} could not be closed: ${closed.error}`);
      } catch (error) {
        stage(`cleanup: terminal ${backendId} close threw: ${String(error)}`);
      }
    }
    // The operator scenario starts the shipped workflow server on the temporary
    // HOME; stop it before the temp root goes away.
    if (
      options.scenarios.flat().includes("retained-worker") ||
      options.scenarios.flat().includes("child-sessions")
    ) {
      try {
        await execFileAsync(process.execPath, [CLI_ENTRY, "server", "stop"], {
          cwd: workspace,
          env: { ...process.env, HOME: path.join(root, "home") },
          maxBuffer: 4 * 1024 * 1024,
        });
      } catch (error) {
        // A server that never started has nothing to stop; that is not a leak.
        if (!String(error).includes("ENOENT")) {
          stage(`cleanup: workflow server stop failed: ${tail(String(error))}`);
        }
      }
    }
    if (options.keep) stage(`kept ${root}`);
    else {
      try {
        await removeTempRoot(root);
      } catch (error) {
        stage(`cleanup: temp root ${root} was not removed: ${String(error)}`);
      }
    }
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    process.stderr.write(`[live-co-agent] FAILED: ${message}\n`);
    process.exitCode = 1;
  });
}
