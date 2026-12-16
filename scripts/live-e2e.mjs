#!/usr/bin/env node

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { isExpectedWorkflowAbort, workflowAbortAttempt } from "./live-e2e-abort.mjs";
export { isExpectedWorkflowAbort } from "./live-e2e-abort.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEMP_PREFIX = "pi-workflows-live-e2e-";
const PROCESS_TIMEOUT_MS = 10 * 60 * 1_000;
const RPC_TIMEOUT_MS = 30_000;
const RUNTIME_TIMEOUT_MS = 90_000;
const MODEL_TIMEOUT_MS = 10 * 60 * 1_000;
const DIAGNOSTIC_CHARS = 12_000;
export const STAGE_TIMEOUTS = Object.freeze({
  abortRecoveryMs: 30_000,
  endpointCloseMs: 10_000,
  modelIdleMs: 180_000,
  piStopGraceMs: 3_000,
  preflightAuthCheckMs: 60_000,
  preflightRpcMs: 30_000,
  processKillGraceMs: 3_000,
  retentionClearMs: 75_000,
  sessionCaptureMs: 60_000,
});
const STAGE_TIMEOUT = Symbol("live-e2e-stage-timeout");

export function parseArgs(argv) {
  const options = {
    keep: false,
    model: undefined,
    maxOutputTokens: undefined,
    piEntry: path.join(
      REPO_ROOT,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "cli.js",
    ),
    profile: undefined,
    provider: undefined,
    runtimeOnly: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === "--keep") options.keep = true;
    else if (argument === "--runtime-only") options.runtimeOnly = true;
    else if (
      ["--model", "--pi-entry", "--profile", "--provider", "--max-output-tokens"].includes(argument)
    ) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`${argument} requires a value`);
      }
      index += 1;
      if (argument === "--model") options.model = value;
      else if (argument === "--max-output-tokens") {
        const tokens = Number(value);
        if (!Number.isSafeInteger(tokens) || tokens <= 0)
          throw new Error("--max-output-tokens must be a positive safe integer");
        options.maxOutputTokens = tokens;
      } else if (argument === "--pi-entry") options.piEntry = path.resolve(value);
      else if (argument === "--profile") options.profile = path.resolve(value);
      else options.provider = value;
    } else if (argument === "--help" || argument === "-h") {
      return { ...options, help: true };
    } else {
      throw new Error(`Unknown option: ${argument}`);
    }
  }

  const hasProvider = options.provider !== undefined;
  const hasModel = options.model !== undefined;
  if (hasProvider !== hasModel) {
    throw new Error("A real-model run requires both --provider and --model");
  }
  if (options.runtimeOnly && (hasProvider || options.profile !== undefined)) {
    throw new Error("--runtime-only cannot be combined with provider, model, or profile options");
  }
  if (!hasProvider) options.runtimeOnly = true;
  if (
    options.maxOutputTokens !== undefined &&
    (options.runtimeOnly || options.profile !== undefined)
  ) {
    throw new Error("--max-output-tokens requires a real model and the isolated generated profile");
  }
  return options;
}

export async function configureModelBudget(profile, options) {
  if (options.maxOutputTokens === undefined) return;
  // OpenRouter reserves credit against max_tokens. Override only the output
  // allowance of the exact built-in model, never its endpoint, API, or auth.
  await fs.writeFile(
    path.join(profile, "models.json"),
    JSON.stringify({
      providers: {
        [options.provider]: {
          modelOverrides: { [options.model]: { maxTokens: options.maxOutputTokens } },
        },
      },
    }),
    { flag: "wx" },
  );
}

export function assertSafeTempRoot(root, temporaryDirectory = os.tmpdir()) {
  const resolvedRoot = path.resolve(root);
  const resolvedTemporaryDirectory = path.resolve(temporaryDirectory);
  if (
    path.dirname(resolvedRoot) !== resolvedTemporaryDirectory ||
    !path.basename(resolvedRoot).startsWith(TEMP_PREFIX)
  ) {
    throw new Error(`Refusing unsafe live E2E cleanup path: ${resolvedRoot}`);
  }
  return resolvedRoot;
}

export async function removeTemporaryRoot(root, temporaryDirectory = os.tmpdir()) {
  const safeRoot = assertSafeTempRoot(root, temporaryDirectory);
  const stat = await fs.lstat(safeRoot);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Refusing non-directory live E2E cleanup path: ${safeRoot}`);
  }
  await fs.rm(safeRoot, { recursive: true, force: false, maxRetries: 2, retryDelay: 100 });
}

export async function withTemporaryRoot(operation, options = {}) {
  const temporaryDirectory = path.resolve(options.temporaryDirectory ?? os.tmpdir());
  const root = await fs.mkdtemp(path.join(temporaryDirectory, TEMP_PREFIX));
  try {
    return await operation(root);
  } finally {
    if (options.keep === true) console.log(`Live E2E files kept at ${root}`);
    else await removeTemporaryRoot(root, temporaryDirectory);
  }
}

function usage() {
  return `Usage:
  npm run test:e2e:live -- --runtime-only
  npm run test:e2e:live -- --provider PROVIDER --model MODEL [--profile ABSOLUTE_PATH]

Options:
  --runtime-only       Run the installed package, widget, server, pause/resume, and piw checks without a model call.
  --provider NAME      Exact built-in Pi provider for the optional real-model phase.
  --model ID           Exact model id for the optional real-model phase.
  --profile PATH       Dedicated Pi agent directory that already contains subscription authentication.
  --max-output-tokens N  Explicit provider output allowance; requires the generated profile. Uses only a built-in model budget override.
  --pi-entry PATH      Base Pi cli.js entry point. Defaults to the repository-pinned Pi dependency.
  --keep               Keep the guarded temporary root for diagnosis.
`;
}

function stage(message) {
  process.stdout.write(`[live-e2e] ${message}\n`);
}

function tail(text, length = DIAGNOSTIC_CHARS) {
  return text.length <= length ? text : text.slice(-length);
}

function delay(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export async function raceWithTimeout(promise, timeoutMs, makeError) {
  let timer;
  const guarded = Promise.resolve(promise);
  guarded.catch(() => {});
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try {
        reject(typeof makeError === "function" ? makeError() : makeError);
      } catch (error) {
        reject(error);
      }
    }, timeoutMs);
  });
  try {
    return await Promise.race([guarded, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function safeDiagnostic(callback) {
  if (typeof callback !== "function") return undefined;
  try {
    return callback();
  } catch (error) {
    return `diagnostic failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function rpcDiagnostic(rpc) {
  return safeDiagnostic(() => rpc?.diagnostic?.());
}

function boundedJson(value) {
  try {
    return tail(JSON.stringify(value) ?? String(value), 2_000);
  } catch {
    return tail(String(value), 2_000);
  }
}

function timeoutMessage(stageName, timeoutMs, description, details = {}) {
  const lines = [
    `[live-e2e] stage "${stageName}" timed out after ${timeoutMs} ms waiting for ${description}`,
  ];
  if (details.lastError instanceof Error) {
    lines.push(`last error: ${details.lastError.message}`);
  } else if (details.lastError !== undefined) {
    lines.push(`last error: ${String(details.lastError)}`);
  }
  if (details.observation !== undefined) {
    lines.push(`last observation: ${boundedJson(details.observation)}`);
  }
  for (const diagnostic of [details.diagnostic, details.extraDiagnostic]) {
    if (typeof diagnostic === "string" && diagnostic.length > 0) {
      lines.push(tail(diagnostic, DIAGNOSTIC_CHARS));
    }
  }
  return lines.join("\n");
}

function stageTimeoutError(stageName, timeoutMs, description, details = {}) {
  return Object.assign(new Error(timeoutMessage(stageName, timeoutMs, description, details)), {
    [STAGE_TIMEOUT]: true,
  });
}

function isChildRunning(child) {
  return child.exitCode == null && child.signalCode == null;
}

function waitForChildExit(child, timeoutMs) {
  if (!isChildRunning(child)) return Promise.resolve(true);
  return new Promise((resolve) => {
    let timer;
    const onClose = () => {
      clearTimeout(timer);
      resolve(true);
    };
    timer = setTimeout(() => {
      child.off?.("close", onClose);
      resolve(false);
    }, timeoutMs);
    child.once?.("close", onClose);
  });
}

function cleanEnvironment(environment) {
  return Object.fromEntries(
    Object.entries(environment).filter((entry) => typeof entry[1] === "string"),
  );
}

function sanitize(text, context) {
  return text
    .replaceAll(context.root, "<live-e2e-root>")
    .replaceAll(context.profile ?? "\u0000", "<profile>");
}

export async function runProcess(executable, args, options = {}) {
  const timeoutMs = options.timeoutMs ?? PROCESS_TIMEOUT_MS;
  const killGraceMs = options.killGraceMs ?? STAGE_TIMEOUTS.processKillGraceMs;
  const closeGraceMs = options.closeGraceMs ?? STAGE_TIMEOUTS.processKillGraceMs;
  if (options.stage !== undefined) {
    stage(`${options.stage}: waiting up to ${timeoutMs} ms for ${executable} ${args.join(" ")}`);
  }
  const child = spawn(executable, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  options.children?.add(child);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk.toString("utf8");
  });

  let timedOut = false;
  let spawnError;
  let result;
  let timer;
  let killTimer;
  let closeTimer;
  try {
    result = await new Promise((resolve) => {
      let done = false;
      const finish = (value) => {
        if (done) return;
        done = true;
        resolve(value);
      };
      child.once("error", (error) => {
        spawnError = error;
        finish({ code: null, signal: null });
      });
      child.once("close", (code, signal) => finish({ code, signal }));
      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGTERM");
        } catch {
          // The child may already have exited.
        }
        killTimer = setTimeout(() => {
          if (isChildRunning(child)) {
            try {
              child.kill("SIGKILL");
            } catch {
              // The child may already have exited.
            }
          }
          closeTimer = setTimeout(() => {
            // A descendant can keep stdout/stderr pipes open after the process is gone.
            child.stdout?.destroy?.();
            child.stderr?.destroy?.();
            child.stdin?.destroy?.();
            finish({ code: child.exitCode, signal: child.signalCode });
          }, closeGraceMs);
        }, killGraceMs);
      }, timeoutMs);
    });
  } finally {
    clearTimeout(timer);
    clearTimeout(killTimer);
    clearTimeout(closeTimer);
    if (timedOut && isChildRunning(child)) {
      try {
        child.kill("SIGKILL");
      } catch {
        // The child may already have exited.
      }
    }
    options.children?.delete(child);
  }
  if (spawnError !== undefined) throw spawnError;

  if (timedOut || result.code !== 0) {
    const basis = timedOut
      ? `timed out after ${timeoutMs} ms`
      : `exited with code ${String(result.code)} and signal ${String(result.signal)}`;
    const reason = options.stage === undefined ? basis : `stage "${options.stage}" ${basis}`;
    throw new Error(
      `${executable} ${args.join(" ")} ${reason}\nstdout:\n${tail(stdout)}\nstderr:\n${tail(stderr)}`,
    );
  }
  return { stdout, stderr };
}

export class RpcSession {
  constructor(child, context) {
    this.child = child;
    this.context = context;
    this.events = [];
    this.pending = new Map();
    this.stderr = "";
    this.stdoutBuffer = "";
    this.parseError = undefined;
    this.exited = false;
    this.exitError = undefined;
    child.stdout.on("data", (chunk) => this.onStdout(chunk));
    child.stderr.on("data", (chunk) => {
      this.stderr += chunk.toString("utf8");
    });
    child.once("close", (code, signal) => {
      this.exited = true;
      const error = new Error(
        `Pi RPC exited with code ${String(code)} and signal ${String(signal)}\n${this.diagnostic()}`,
      );
      this.exitError = error;
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(error);
      }
      this.pending.clear();
    });
  }

  onStdout(chunk) {
    this.stdoutBuffer += chunk.toString("utf8");
    for (;;) {
      const newline = this.stdoutBuffer.indexOf("\n");
      if (newline < 0) return;
      let line = this.stdoutBuffer.slice(0, newline);
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line.length === 0) continue;
      let message;
      try {
        message = JSON.parse(line);
      } catch (error) {
        this.parseError = new Error(`Pi RPC emitted invalid JSONL: ${String(error)}`);
        continue;
      }
      if (message.type === "response" && typeof message.id === "string") {
        const pending = this.pending.get(message.id);
        if (pending !== undefined) {
          this.pending.delete(message.id);
          clearTimeout(pending.timer);
          if (message.success === true) pending.resolve(message.data);
          else pending.reject(new Error(message.error ?? `Pi RPC ${message.command} failed`));
        }
      } else {
        this.events.push(message);
      }
    }
  }

  async request(type, fields = {}, timeoutMs = RPC_TIMEOUT_MS, options = {}) {
    if (this.exited) throw new Error(`Pi RPC is not running\n${this.diagnostic()}`);
    if (this.parseError !== undefined) throw this.parseError;
    const id = `live-e2e-${randomUUID()}`;
    let entry;
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        const label =
          options.stage === undefined
            ? `Pi RPC ${type}`
            : `[live-e2e] stage "${options.stage}" RPC ${type}`;
        reject(new Error(`${label} timed out after ${timeoutMs} ms\n${this.diagnostic()}`));
      }, timeoutMs);
      entry = { reject, resolve, timer };
      this.pending.set(id, entry);
    });
    try {
      this.child.stdin.write(`${JSON.stringify({ id, type, ...fields })}\n`);
    } catch (error) {
      if (this.pending.delete(id)) clearTimeout(entry.timer);
      entry.reject(error);
    }
    return await response;
  }

  diagnostic() {
    const eventTail = this.events
      .slice(-20)
      .map((event) => JSON.stringify(event))
      .join("\n");
    return sanitize(
      `Pi stderr tail:\n${tail(this.stderr)}\nPi event tail:\n${tail(eventTail)}`,
      this.context,
    );
  }

  acceptedModelAborts = new Set();
  expectedModelAbort;

  async assertHealthy() {
    if (this.exitError !== undefined) throw this.exitError;
    const failure = this.events.find((event) => event.type === "extension_error");
    if (failure !== undefined) {
      throw new Error(
        `Pi reported an extension error: ${JSON.stringify(failure)}\n${this.diagnostic()}`,
      );
    }
    if (this.parseError !== undefined) throw this.parseError;
    const modelFailures = this.events.filter(
      (event) =>
        event.type === "message_end" &&
        event.message?.role === "assistant" &&
        event.message.stopReason === "error" &&
        !this.acceptedModelAborts.has(event),
    );
    for (const modelFailure of modelFailures) {
      if (await this.expectedModelAbort?.(modelFailure)) {
        this.acceptedModelAborts.add(modelFailure);
      } else {
        throw new Error(
          `Pi model request failed: ${modelFailure.message.errorMessage ?? "No error detail"}\n${this.diagnostic()}`,
        );
      }
    }
  }

  async stop() {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Pi RPC stopped"));
    }
    this.pending.clear();
    if (!isChildRunning(this.child)) return;
    try {
      this.child.stdin?.end?.();
    } catch {
      // The stdin pipe may already be closed.
    }
    this.child.kill?.("SIGTERM");
    const closed = await waitForChildExit(this.child, STAGE_TIMEOUTS.piStopGraceMs);
    if (!closed && isChildRunning(this.child)) {
      this.child.kill?.("SIGKILL");
      await waitForChildExit(this.child, STAGE_TIMEOUTS.processKillGraceMs);
    }
  }
}

function readObservation(options) {
  if (typeof options.observe !== "function") return undefined;
  try {
    return options.observe();
  } catch (error) {
    return { observationError: error instanceof Error ? error.message : String(error) };
  }
}

export async function waitFor(description, check, options) {
  const stageName = options.stage ?? description;
  const timeoutMs = options.timeoutMs;
  const intervalMs = options.intervalMs ?? 100;
  const deadline = Date.now() + timeoutMs;
  let lastError;
  let observation;
  const makeError = () =>
    stageTimeoutError(stageName, timeoutMs, description, {
      lastError,
      observation,
      diagnostic: rpcDiagnostic(options.rpc),
      extraDiagnostic: safeDiagnostic(options.diagnostic),
    });
  stage(`${stageName}: waiting up to ${timeoutMs} ms for ${description}`);
  while (Date.now() < deadline) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    if (typeof options.rpc?.assertHealthy === "function") {
      await raceWithTimeout(
        Promise.resolve().then(() => options.rpc.assertHealthy()),
        remaining,
        makeError,
      );
    }
    const checkRemaining = deadline - Date.now();
    if (checkRemaining <= 0) break;
    try {
      const result = await raceWithTimeout(
        Promise.resolve().then(check),
        checkRemaining,
        makeError,
      );
      if (result !== false && result !== undefined && result !== null) {
        observation = readObservation(options) ?? observation;
        return result;
      }
    } catch (error) {
      if (error?.[STAGE_TIMEOUT] === true) throw error;
      lastError = error;
      if (Date.now() >= deadline) break;
    }
    observation = readObservation(options) ?? observation;
    const sleepRemaining = deadline - Date.now();
    if (sleepRemaining <= 0) break;
    await delay(Math.min(intervalMs, sleepRemaining));
  }
  throw makeError();
}

function requireObject(value, description) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${description} must be an object`);
  }
  return value;
}

function requireAccepted(response, description) {
  const value = requireObject(response, description);
  if (value.outcome !== "accepted" && value.outcome !== "adopted") {
    throw new Error(`${description} was not accepted: ${JSON.stringify(value)}`);
  }
  return value;
}

function extensionUiEvents(rpc, start = 0) {
  return rpc.events.slice(start).filter((event) => event.type === "extension_ui_request");
}

export function hasWorkflowUiState(rpc, workflowName, status, start = 0) {
  const events = extensionUiEvents(rpc, start);
  const statusSeen = events.some(
    (event) =>
      event.method === "setStatus" &&
      event.statusKey === "pi-workflows" &&
      typeof event.statusText === "string" &&
      // A run with a current or waiting node appends its id after the status
      // bracket and may append a " · stale" marker; the suite asserts the run
      // identity and status, not the focus or stale suffix.
      (event.statusText === `${workflowName} [${status}]` ||
        event.statusText.startsWith(`${workflowName} [${status}] `)),
  );
  const widgetSeen = events.some(
    (event) =>
      event.method === "setWidget" &&
      event.widgetKey === "pi-workflows" &&
      Array.isArray(event.widgetLines) &&
      event.widgetLines.join("\n").includes(workflowName) &&
      event.widgetLines.join("\n").toLowerCase().includes(status),
  );
  return statusSeen && widgetSeen;
}

function hasWorkflowUiClear(rpc, start = 0) {
  const events = extensionUiEvents(rpc, start);
  const statusCleared = events.some(
    (event) =>
      event.method === "setStatus" &&
      event.statusKey === "pi-workflows" &&
      !("statusText" in event),
  );
  const widgetCleared = events.some(
    (event) =>
      event.method === "setWidget" &&
      event.widgetKey === "pi-workflows" &&
      !("widgetLines" in event),
  );
  return statusCleared && widgetCleared;
}

async function rpcRequest(rpc, type, fields, timeoutMs, stageName, description) {
  const wanted = description ?? `Pi RPC ${type}`;
  stage(`${stageName}: waiting up to ${timeoutMs} ms for ${wanted}`);
  const makeError = () =>
    stageTimeoutError(stageName, timeoutMs, wanted, { diagnostic: rpcDiagnostic(rpc) });
  const request = Promise.resolve().then(() =>
    rpc.request(type, fields, timeoutMs, { stage: stageName }),
  );
  return await raceWithTimeout(request, timeoutMs, makeError);
}

async function clientRequest(client, request, timeoutMs, stageName, description) {
  stage(`${stageName}: waiting up to ${timeoutMs} ms for ${description}`);
  return await raceWithTimeout(
    Promise.resolve().then(() => client.request(request)),
    timeoutMs,
    () => stageTimeoutError(stageName, timeoutMs, description),
  );
}

async function assertRpcHealthy(rpc, timeoutMs, stageName) {
  stage(`${stageName}: waiting up to ${timeoutMs} ms for Pi health check`);
  await raceWithTimeout(
    Promise.resolve().then(() => rpc.assertHealthy()),
    timeoutMs,
    () =>
      stageTimeoutError(stageName, timeoutMs, "Pi health check", {
        diagnostic: rpcDiagnostic(rpc),
      }),
  );
}

function assertExactModel(state, provider, model, expectedApi) {
  const selected = requireObject(requireObject(state, "Pi state").model, "Pi selected model");
  if (selected.provider !== provider || selected.id !== model || selected.api !== expectedApi) {
    throw new Error(
      `Pi model fallback detected: requested ${provider}/${model} (${expectedApi}), observed ${String(selected.provider)}/${String(selected.id)} (${String(selected.api)})`,
    );
  }
}

function validateProfile(profile) {
  if (profile === undefined) return Promise.resolve();
  return fs.stat(profile).then(async (stat) => {
    if (!stat.isDirectory()) throw new Error(`Pi test profile is not a directory: ${profile}`);
    const modelsPath = path.join(profile, "models.json");
    try {
      await fs.access(modelsPath);
      throw new Error(`The dedicated test profile must not contain custom models: ${modelsPath}`);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    let settings;
    try {
      settings = JSON.parse(await fs.readFile(path.join(profile, "settings.json"), "utf8"));
    } catch (error) {
      if (error?.code === "ENOENT") return;
      throw error;
    }
    const record = requireObject(settings, "Pi test profile settings");
    for (const key of ["packages", "extensions", "skills", "promptTemplates", "themes"]) {
      const value = record[key];
      if (Array.isArray(value) && value.length > 0) {
        throw new Error(`The dedicated Pi test profile has unrelated ${key}`);
      }
    }
  });
}

async function findRun(client, workflowName, timeoutMs = 30_000, rpc, stageName) {
  let lastObserved;
  return await waitFor(
    `server run ${workflowName}`,
    async () => {
      const response = requireAccepted(
        await client.request({ operation: "run.list", payload: { limit: 20 } }),
        "run list",
      );
      if (!Array.isArray(response.receipt)) return false;
      lastObserved = {
        runCount: response.receipt.length,
        workflows: response.receipt.slice(0, 10).map((run) => run.workflowName),
      };
      return response.receipt.find((run) => run.workflowName === workflowName) ?? false;
    },
    {
      timeoutMs,
      rpc,
      stage: stageName ?? `run lookup: ${workflowName}`,
      observe: () => lastObserved,
    },
  );
}

async function waitForRunDisplay(client, runId, status, timeoutMs, rpc, stageName) {
  let lastObserved;
  return await waitFor(
    `workflow ${runId} to become ${status}`,
    async () => {
      const view = await client.getRun(runId);
      lastObserved = {
        status: view?.display?.status ?? null,
        activity: view?.display?.activity ?? null,
      };
      return view?.display?.status === status ? view : false;
    },
    {
      rpc,
      timeoutMs,
      stage: stageName ?? `run display: ${runId} ${status}`,
      observe: () => lastObserved,
    },
  );
}

async function waitForPiIdle(rpc, timeoutMs = 30_000, stageName = "Pi idle") {
  let lastObserved;
  return await waitFor(
    "Pi to become idle",
    async () => {
      const state = requireObject(
        await rpc.request("get_state", {}, timeoutMs, { stage: stageName }),
        "Pi state",
      );
      lastObserved = {
        isStreaming: state.isStreaming,
        pendingMessageCount: state.pendingMessageCount,
      };
      return state.isStreaming === false && state.pendingMessageCount === 0;
    },
    { rpc, timeoutMs, stage: stageName, observe: () => lastObserved },
  );
}

export async function verifyExpectedModelAbort(
  rpc,
  client,
  event,
  runId,
  timeouts = STAGE_TIMEOUTS,
) {
  const bounds = { ...STAGE_TIMEOUTS, ...timeouts };
  const entries = await rpcRequest(
    rpc,
    "get_entries",
    {},
    bounds.abortRecoveryMs,
    "model abort: session entries",
    "Pi entries for abort verification",
  );
  if (workflowAbortAttempt(event, entries?.entries, runId) === undefined) return false;
  try {
    // Cancellation can reach Pi before the runner records the timeout outcome.
    return await waitFor(
      "the exact aborted attempt's durable timeout",
      async () => {
        const view = await client.getRun(runId);
        return isExpectedWorkflowAbort(event, entries?.entries, view?.state, runId);
      },
      {
        timeoutMs: bounds.abortRecoveryMs,
        stage: "model abort: durable timeout",
        diagnostic: () => rpcDiagnostic(rpc) ?? "",
      },
    );
  } catch (error) {
    if (error?.[STAGE_TIMEOUT] === true) throw error;
    return false;
  }
}

async function waitForCompletedSessionCapture(client, runId, rpc, timeoutMs = 30_000, stageName) {
  let lastObserved;
  return await waitFor(
    `the completed workflow session capture for ${runId}`,
    async () => {
      const view = await client.getRun(runId);
      lastObserved = {
        capture: view?.session?.capture?.status ?? null,
        integrity: view?.session?.integrity?.status ?? null,
      };
      return view?.session?.capture?.status === "complete" &&
        view.session.integrity?.status === "complete"
        ? view
        : false;
    },
    {
      rpc,
      timeoutMs,
      stage: stageName ?? `session capture: ${runId}`,
      observe: () => lastObserved,
    },
  );
}

function assertOneFrame(output, workflowName, status) {
  const normalized = output.toLowerCase();
  if (!output.includes(workflowName) || !normalized.includes(status)) {
    throw new Error(
      `piw one-frame output did not show ${workflowName} as ${status}:\n${tail(output)}`,
    );
  }
}

async function installCandidate(context) {
  stage(`install: packing the npm package (timeout ${PROCESS_TIMEOUT_MS} ms)`);
  await fs.mkdir(context.packs, { recursive: true });
  const packed = await runProcess(
    process.platform === "win32" ? "npm.cmd" : "npm",
    ["pack", "--silent", "--pack-destination", context.packs],
    { ...context.processOptions(REPO_ROOT), stage: "install: npm pack candidate" },
  );
  const archiveName = packed.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.endsWith(".tgz"))
    .at(-1);
  if (archiveName === undefined) throw new Error(`npm pack returned no archive: ${packed.stdout}`);
  const archivePath = path.join(context.packs, path.basename(archiveName));

  stage(
    `install: installing the packed package into an isolated consumer (timeout ${PROCESS_TIMEOUT_MS} ms)`,
  );
  await fs.mkdir(context.consumer, { recursive: true });
  await fs.writeFile(
    path.join(context.consumer, "package.json"),
    `${JSON.stringify({ name: "pi-workflows-live-e2e-consumer", private: true, version: "0.0.0" }, null, 2)}\n`,
  );
  await runProcess(
    process.platform === "win32" ? "npm.cmd" : "npm",
    ["install", "--legacy-peer-deps", "--omit=dev", "--no-audit", "--no-fund", archivePath],
    { ...context.processOptions(context.consumer), stage: "install: npm install candidate" },
  );
  const candidate = path.join(
    context.consumer,
    "node_modules",
    "@hacooke",
    "pi-workflows-parallel",
  );
  await fs.access(path.join(candidate, "dist", "extension", "index.js"));
  await fs.access(path.join(candidate, "dist", "client", "index.js"));

  stage(
    `install: installing the candidate package through base Pi (timeout ${PROCESS_TIMEOUT_MS} ms)`,
  );
  await runProcess(
    process.execPath,
    [context.options.piEntry, "install", candidate, "--local", "--approve"],
    { ...context.processOptions(context.project), stage: "install: base Pi install candidate" },
  );
  return candidate;
}

async function buildPiw(context) {
  stage(`build: installing the piw candidate (timeout ${PROCESS_TIMEOUT_MS} ms)`);
  await runProcess(
    "cargo",
    [
      "install",
      "--path",
      path.join(REPO_ROOT, "tui"),
      "--root",
      context.piwRoot,
      "--locked",
      "--force",
    ],
    {
      ...context.processOptions(REPO_ROOT, { CARGO_TARGET_DIR: context.cargoTarget }),
      stage: "build: cargo install piw",
    },
  );
  const binary = path.join(
    context.piwRoot,
    "bin",
    process.platform === "win32" ? "piw.exe" : "piw",
  );
  await fs.access(binary);
  return binary;
}

async function createIncompatibleState(candidate, databasePath) {
  stage("creating an incompatible state fixture before Pi starts");
  const stateModule = await import(
    `${pathToFileURL(path.join(candidate, "dist", "state", "database.js")).href}?fixture=${Date.now()}`
  );
  const state = new stateModule.StateDatabase({ filePath: databasePath });
  try {
    state.connection
      .prepare("UPDATE schema_meta SET app_version = ? WHERE id = 1")
      .run("live-e2e-incompatible");
  } finally {
    state.close();
  }
}

async function moveIncompatibleState(databasePath) {
  const backupDirectory = path.join(path.dirname(databasePath), "incompatible-live-e2e");
  await fs.mkdir(backupDirectory);
  for (const suffix of ["", "-wal", "-shm"]) {
    const source = `${databasePath}${suffix}`;
    try {
      await fs.rename(source, path.join(backupDirectory, `state.sqlite${suffix}`));
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
}

function hasServerUnavailableNotice(rpc) {
  return extensionUiEvents(rpc).some(
    (event) =>
      event.method === "notify" &&
      event.notifyType === "warning" &&
      typeof event.message === "string" &&
      event.message.startsWith("Workflow server is unavailable:"),
  );
}

async function waitForSessionCoordinator(client, sessionId, rpc) {
  let coordinatorPresent = false;
  const watchTimeoutMs = STAGE_TIMEOUTS.preflightRpcMs;
  const unsubscribe = await raceWithTimeout(
    Promise.resolve().then(() =>
      client.watchSession(sessionId, (event) => {
        if (
          event.event === "session_snapshot" &&
          typeof event.payload?.coordinatorEpoch === "string"
        ) {
          coordinatorPresent = true;
        }
      }),
    ),
    watchTimeoutMs,
    () =>
      stageTimeoutError(
        "runtime: existing Pi session coordinator reconnect",
        watchTimeoutMs,
        "watch session subscription",
        { diagnostic: rpcDiagnostic(rpc) },
      ),
  );
  try {
    await waitFor(
      "the existing Pi session to reconnect to the workflow server",
      () => {
        return coordinatorPresent;
      },
      {
        rpc,
        timeoutMs: 30_000,
        stage: "runtime: existing Pi session coordinator reconnect",
        observe: () => ({ coordinatorPresent }),
      },
    );
  } finally {
    await raceWithTimeout(
      Promise.resolve().then(() => unsubscribe()),
      STAGE_TIMEOUTS.endpointCloseMs,
      () =>
        stageTimeoutError(
          "cleanup: end session watch",
          STAGE_TIMEOUTS.endpointCloseMs,
          "session watch unsubscribe",
          { diagnostic: rpcDiagnostic(rpc) },
        ),
    ).catch(() => undefined);
  }
  const notices = extensionUiEvents(rpc).filter(
    (event) =>
      event.method === "notify" &&
      typeof event.message === "string" &&
      event.message.startsWith("Workflow server is unavailable:"),
  );
  if (notices.length !== 1) {
    throw new Error(`Expected one server-unavailable notice, observed ${notices.length}`);
  }
}

async function startPi(context) {
  const args = [
    context.options.piEntry,
    "--mode",
    "rpc",
    "--session-id",
    context.sessionId,
    "--session-dir",
    context.sessions,
    "--name",
    "Pi Workflows installed live E2E",
    "--no-skills",
    "--no-themes",
    "--no-prompt-templates",
    "--no-context-files",
    ...(context.options.runtimeOnly ? ["--no-builtin-tools"] : ["--tools", "bash,read,workflow"]),
    "--offline",
    "--approve",
  ];
  if (context.options.runtimeOnly) {
    args.push("--provider", "runtime-fixture", "--model", "runtime-fixture");
  } else {
    args.push("--provider", context.options.provider, "--model", context.options.model);
  }
  const child = spawn(process.execPath, args, {
    cwd: context.project,
    env: context.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  context.children.add(child);
  const rpc = new RpcSession(child, context);
  await waitFor(
    "base Pi RPC startup",
    async () =>
      await rpc.request("get_state", {}, 30_000, { stage: "startup: base Pi RPC get_state" }),
    { rpc, timeoutMs: 30_000, stage: "startup: base Pi RPC get_state" },
  );
  return rpc;
}

export async function assertPackageIsolation(rpc, candidate, timeouts = STAGE_TIMEOUTS) {
  const bounds = { ...STAGE_TIMEOUTS, ...timeouts };
  const data = requireObject(
    await rpcRequest(
      rpc,
      "get_commands",
      {},
      bounds.preflightRpcMs,
      "startup: installed candidate commands",
      "Pi commands response",
    ),
    "Pi commands response",
  );
  if (!Array.isArray(data.commands)) throw new Error("Pi commands response has no command list");
  const commandPath = (command) => command.path ?? command.sourceInfo?.path;
  for (const required of ["workflow", "resource-manager", "piw"]) {
    const command = data.commands.find((item) => item.name === required);
    if (command === undefined || command.source !== "extension") {
      throw new Error(`Installed candidate did not register /${required}`);
    }
    const sourcePath = commandPath(command);
    if (
      typeof sourcePath !== "string" ||
      !path.resolve(sourcePath).startsWith(`${candidate}${path.sep}`)
    ) {
      throw new Error(
        `/${required} did not load from the installed candidate: ${JSON.stringify(command)}`,
      );
    }
  }
  const unrelated = data.commands.filter((command) => {
    if (command.source !== "extension") return true;
    // Pi 1.0 and later ship built-in extensions, such as llama.cpp and MCP. They
    // belong to base Pi, so they do not break isolation from user resources.
    if (command.sourceInfo?.source === "builtin") return false;
    const sourcePath = commandPath(command);
    if (typeof sourcePath === "string" && sourcePath.startsWith("<inline:")) return false;
    return (
      typeof sourcePath !== "string" ||
      !path.resolve(sourcePath).startsWith(`${candidate}${path.sep}`)
    );
  });
  if (unrelated.length > 0) {
    throw new Error(`Base Pi loaded unrelated resources: ${JSON.stringify(unrelated)}`);
  }
}

async function runRuntimeWorkflow(context, rpc, client, piwBinary) {
  const workflowName = "live-runtime-e2e";
  stage("running the model-free workflow through Pi");
  const runningEvents = rpc.events.length;
  await rpcRequest(
    rpc,
    "prompt",
    { message: `/workflow ${workflowName}` },
    RPC_TIMEOUT_MS,
    "runtime: workflow start prompt",
    "Pi workflow start prompt response",
  );
  await waitFor(
    "the running Pi workflow widget and status",
    () => hasWorkflowUiState(rpc, workflowName, "running", runningEvents),
    { rpc, timeoutMs: 30_000, stage: "runtime: running widget and status" },
  );
  const run = await findRun(
    client,
    workflowName,
    RPC_TIMEOUT_MS,
    rpc,
    "runtime: server run lookup",
  );
  const runId = run.runId;

  const pauseEvents = rpc.events.length;
  await rpcRequest(
    rpc,
    "prompt",
    { message: "/workflow pause" },
    RPC_TIMEOUT_MS,
    "runtime: pause prompt",
    "Pi pause prompt response",
  );
  await waitFor(
    "the paused Pi workflow widget and status",
    () => hasWorkflowUiState(rpc, workflowName, "paused", pauseEvents),
    { rpc, timeoutMs: 30_000, stage: "runtime: paused widget and status" },
  );
  await waitForRunDisplay(client, runId, "paused", 30_000, rpc, "runtime: paused run display");
  let lastServerStatus;
  await waitFor(
    "a parked run with no active worker",
    async () => {
      const response = requireAccepted(
        await client.request({ operation: "server.status" }),
        "server status",
      );
      const receipt = requireObject(response.receipt, "server status receipt");
      lastServerStatus = {
        activeRunners: receipt.activeRunners,
        parkedRuns: receipt.parkedRuns,
      };
      return receipt.activeRunners === 0 && receipt.parkedRuns === 1 ? receipt : false;
    },
    {
      rpc,
      timeoutMs: 30_000,
      stage: "runtime: parked run with no active worker",
      observe: () => lastServerStatus,
    },
  );

  const pausedFrame = await runProcess(piwBinary, [runId, "--once"], {
    ...context.processOptions(context.project),
    stage: "runtime: paused piw frame",
  });
  assertOneFrame(pausedFrame.stdout, workflowName, "paused");

  const resumeEvents = rpc.events.length;
  await rpcRequest(
    rpc,
    "prompt",
    { message: "/workflow resume" },
    RPC_TIMEOUT_MS,
    "runtime: resume prompt",
    "Pi resume prompt response",
  );
  await waitFor(
    "the resumed Pi workflow widget and status",
    () => hasWorkflowUiState(rpc, workflowName, "running", resumeEvents),
    { rpc, timeoutMs: 30_000, stage: "runtime: resumed widget and status" },
  );
  const completed = await waitForRunDisplay(
    client,
    runId,
    "completed",
    RUNTIME_TIMEOUT_MS,
    rpc,
    "runtime: completed run display",
  );
  const state = requireObject(completed.state, "runtime workflow state");
  if (!isDeepStrictEqual(state.finalOutput, { smoke: "runtime-passed" })) {
    throw new Error(
      `Runtime workflow returned the wrong output: ${JSON.stringify(state.finalOutput)}`,
    );
  }
  await waitFor(
    "the completed Pi workflow widget and status",
    () => hasWorkflowUiState(rpc, workflowName, "completed", resumeEvents),
    { rpc, timeoutMs: 30_000, stage: "runtime: completed widget and status" },
  );
  if (!context.options.runtimeOnly) {
    await waitForPiIdle(rpc, STAGE_TIMEOUTS.modelIdleMs, "post-runtime: Pi idle after workflow");
    await waitForCompletedSessionCapture(
      client,
      runId,
      rpc,
      STAGE_TIMEOUTS.sessionCaptureMs,
      "post-runtime: completed workflow session capture",
    );
  }
  await delay(2_000);
  if (hasWorkflowUiClear(rpc, resumeEvents)) {
    throw new Error("Pi cleared the completed workflow before its retention interval");
  }
  await waitFor(
    "Pi to clear the retained workflow widget and status",
    () => hasWorkflowUiClear(rpc, resumeEvents),
    {
      rpc,
      timeoutMs: STAGE_TIMEOUTS.retentionClearMs,
      stage: "runtime: retained workflow widget clear",
    },
  );

  const completedFrame = await runProcess(piwBinary, [runId, "--once"], {
    ...context.processOptions(context.project),
    stage: "runtime: completed piw frame",
  });
  assertOneFrame(completedFrame.stdout, workflowName, "completed");
  await assertRpcHealthy(rpc, RPC_TIMEOUT_MS, "runtime: Pi health check");
  return runId;
}

export async function preflightModel(context, rpc, timeouts = STAGE_TIMEOUTS) {
  const bounds = { ...STAGE_TIMEOUTS, ...timeouts };
  stage(
    `preflight: pi auth check for ${context.options.provider}/${context.options.model} (timeout ${bounds.preflightAuthCheckMs} ms)`,
  );
  const auth = await runProcess(
    process.execPath,
    [
      context.options.piEntry,
      "auth",
      "check",
      "--provider",
      context.options.provider,
      "--model",
      context.options.model,
      "--json",
    ],
    {
      ...context.processOptions(context.project),
      stage: "preflight: pi auth check",
      timeoutMs: bounds.preflightAuthCheckMs,
    },
  );
  const authStatus = requireObject(JSON.parse(auth.stdout), "Pi authentication status");
  if (authStatus.status !== "ready") {
    throw new Error(`Pi authentication is not ready: ${JSON.stringify(authStatus)}`);
  }

  const available = requireObject(
    await rpcRequest(
      rpc,
      "get_available_models",
      {},
      bounds.preflightRpcMs,
      "preflight: get_available_models",
    ),
    "Pi available models",
  );
  if (!Array.isArray(available.models)) throw new Error("Pi returned no available model list");
  const model = available.models.find(
    (candidate) =>
      candidate.provider === context.options.provider && candidate.id === context.options.model,
  );
  if (model === undefined || typeof model.api !== "string") {
    throw new Error(
      `Pi does not expose the exact built-in model ${context.options.provider}/${context.options.model}`,
    );
  }
  if (
    context.options.provider === "openai-codex" &&
    context.options.model === "gpt-5.6-luna" &&
    model.api !== "openai-codex-responses"
  ) {
    throw new Error(`openai-codex/gpt-5.6-luna resolved to unexpected API ${model.api}`);
  }
  if (
    context.options.provider === "openai" &&
    context.options.model === "gpt-5.6-luna" &&
    model.api !== "openai-responses"
  ) {
    throw new Error(`openai/gpt-5.6-luna resolved to unexpected API ${model.api}`);
  }
  if (
    context.options.maxOutputTokens !== undefined &&
    model.maxTokens !== context.options.maxOutputTokens
  ) {
    throw new Error(
      `The exact model did not adopt its requested output allowance: ${model.maxTokens}`,
    );
  }
  const state = await rpcRequest(
    rpc,
    "get_state",
    {},
    bounds.preflightRpcMs,
    "preflight: get_state",
    "Pi selected model verification",
  );
  assertExactModel(state, context.options.provider, context.options.model, model.api);
  return model.api;
}

async function runModelWorkflow(context, rpc, client, api) {
  const workflowName = "live-model-e2e";
  stage(
    `running the real-model workflow through ${context.options.provider}/${context.options.model}`,
  );
  await rpcRequest(
    rpc,
    "prompt",
    { message: "Reply READY without using tools." },
    STAGE_TIMEOUTS.preflightRpcMs,
    "provider: READY prompt",
    "Pi READY prompt response",
  );
  await waitForPiIdle(rpc, STAGE_TIMEOUTS.modelIdleMs, "provider: READY idle");
  await rpcRequest(
    rpc,
    "prompt",
    {
      message: `Use the workflow tool to start ${workflowName} exactly once with this input: ${JSON.stringify({ directory: context.project })}. This is a workflow handoff and timeout-recovery test. After the start call, end your reply. Do not run commands or submit a step before its workflow message arrives.`,
    },
    STAGE_TIMEOUTS.preflightRpcMs,
    "provider: workflow start prompt",
    "Pi workflow start prompt response",
  );
  const run = await findRun(
    client,
    workflowName,
    STAGE_TIMEOUTS.modelIdleMs,
    rpc,
    "provider: workflow run lookup",
  );
  rpc.expectedModelAbort = async (event) =>
    await verifyExpectedModelAbort(rpc, client, event, run.runId);
  let lastActiveDisplay;
  const active = await waitFor(
    "the live model's running workflow display",
    async () => {
      const view = await client.getRun(run.runId);
      lastActiveDisplay = {
        status: view?.display?.status ?? null,
        activity: view?.display?.activity ?? null,
      };
      return view?.display?.activity === "origin_turn" ? view : false;
    },
    {
      rpc,
      timeoutMs: STAGE_TIMEOUTS.modelIdleMs,
      stage: "provider: running workflow display",
      observe: () => lastActiveDisplay,
    },
  );
  if (
    active.display.status !== "running" ||
    !active.display.controls.includes("submit") ||
    !active.display.controls.includes("update")
  ) {
    throw new Error(
      `Active workflow display or response controls are incorrect: ${JSON.stringify(active.display)}`,
    );
  }
  const completed = await waitForRunDisplay(
    client,
    run.runId,
    "completed",
    MODEL_TIMEOUT_MS,
    rpc,
    "provider: workflow completion display",
  );
  const state = requireObject(completed.state, "model workflow state");
  const expected = {
    smoke: "model-passed",
    nonce: "pi-workflows-live-e2e",
    timeoutRecovered: true,
    controlRoutes: ["work", "recover", "complete"],
  };
  if (!isDeepStrictEqual(state.finalOutput, expected)) {
    throw new Error(
      `Model workflow returned the wrong output: ${JSON.stringify(state.finalOutput)}`,
    );
  }
  const expectedSteps = [
    ["prepare", "ok"],
    ["observe", "ok"],
    ["decide", "ok"],
    ["work", "timed_out"],
    ["workResult", "ok"],
    ["observe", "ok"],
    ["decide", "ok"],
    ["recover", "ok"],
    ["observe", "ok"],
    ["decide", "ok"],
    ["finish", "ok"],
  ];
  if (
    !Array.isArray(state.steps) ||
    !isDeepStrictEqual(
      state.steps.map((step) => [step.nodeId, step.outcome]),
      expectedSteps,
    )
  ) {
    throw new Error(
      `Model workflow did not complete the exact control-loop sequence: ${JSON.stringify(state.steps)}`,
    );
  }
  const step = requireObject(
    state.steps.find((candidate) => candidate.nodeId === "decide"),
    "model workflow decision step",
  );
  if (typeof step.attemptId !== "string" || step.outcome !== "ok") {
    throw new Error(`Model workflow decision was not accepted: ${JSON.stringify(step)}`);
  }
  if (run.restartNumber !== 0 || run.parentRunId !== null) {
    throw new Error(`Model workflow unexpectedly restarted: ${JSON.stringify(run)}`);
  }

  await waitForPiIdle(rpc, STAGE_TIMEOUTS.modelIdleMs, "post-workflow: Pi idle after workflow");
  await waitForCompletedSessionCapture(
    client,
    run.runId,
    rpc,
    STAGE_TIMEOUTS.sessionCaptureMs,
    "post-workflow: completed workflow session capture",
  );

  const entriesData = requireObject(
    await rpcRequest(
      rpc,
      "get_entries",
      {},
      STAGE_TIMEOUTS.preflightRpcMs,
      "post-workflow: session entries",
      "Pi entries response",
    ),
    "Pi entries response",
  );
  if (!Array.isArray(entriesData.entries)) throw new Error("Pi returned no session entries");
  const starts = entriesData.entries.flatMap((entry) =>
    entry.message?.role === "assistant" && Array.isArray(entry.message.content)
      ? entry.message.content.filter(
          (item) =>
            item.type === "toolCall" &&
            item.name === "workflow" &&
            item.arguments?.action === "start" &&
            item.arguments?.workflow === workflowName,
        )
      : [],
  );
  if (starts.length !== 1)
    throw new Error(`Expected one model workflow start call, observed ${starts.length}`);
  const deliveries = entriesData.entries.filter(
    (entry) =>
      entry.type === "custom_message" &&
      entry.customType === "pi-workflows-step" &&
      entry.details?.contract?.runId === run.runId,
  );
  const uniqueDeliveries = [];
  const deliveredRequests = new Map();
  for (const delivery of deliveries) {
    const deliveryDetails = requireObject(delivery.details, "workflow step delivery");
    if (typeof deliveryDetails.requestId !== "string") {
      throw new Error(`Workflow delivery has no request ID: ${JSON.stringify(deliveryDetails)}`);
    }
    const existing = deliveredRequests.get(deliveryDetails.requestId);
    if (
      existing !== undefined &&
      existing.details?.contract?.nodeId !== deliveryDetails.contract?.nodeId
    ) {
      throw new Error(
        `Workflow request was delivered for different nodes: ${deliveryDetails.requestId}`,
      );
    }
    if (existing === undefined) {
      deliveredRequests.set(deliveryDetails.requestId, delivery);
      uniqueDeliveries.push(delivery);
    }
  }
  if (uniqueDeliveries.length !== 5) {
    throw new Error(
      `Expected five durable workflow step requests, observed ${uniqueDeliveries.length}`,
    );
  }
  if (
    !isDeepStrictEqual(
      uniqueDeliveries.map((entry) => entry.details?.contract?.nodeId),
      ["decide", "work", "decide", "recover", "decide"],
    )
  )
    throw new Error("Model workflow delivery order does not match control-loop recovery");
  const details = requireObject(uniqueDeliveries[0].details, "workflow step delivery");
  if (typeof details.requestId !== "string" || details.contract?.attemptId !== step.attemptId) {
    throw new Error(
      `Workflow delivery does not match the accepted attempt: ${JSON.stringify(details)}`,
    );
  }
  const costUsd = entriesData.entries.reduce((total, entry) => {
    const value = entry?.message?.usage?.cost?.total;
    return typeof value === "number" && Number.isFinite(value) && value >= 0
      ? total + value
      : total;
  }, 0);
  assertExactModel(
    await rpcRequest(
      rpc,
      "get_state",
      {},
      STAGE_TIMEOUTS.preflightRpcMs,
      "post-workflow: final Pi state",
      "Pi final selected model verification",
    ),
    context.options.provider,
    context.options.model,
    api,
  );
  await assertRpcHealthy(rpc, STAGE_TIMEOUTS.preflightRpcMs, "post-workflow: Pi health check");
  return { costUsd, runId: run.runId };
}

async function waitForEndpointClosed(endpoint) {
  await waitFor(
    "the workflow server endpoint to close",
    () =>
      new Promise((resolve) => {
        const socket = net.createConnection(endpoint);
        socket.once("connect", () => {
          socket.destroy();
          resolve(false);
        });
        socket.once("error", () => {
          socket.destroy();
          resolve(true);
        });
      }),
    {
      timeoutMs: STAGE_TIMEOUTS.endpointCloseMs,
      stage: "cleanup: workflow server endpoint close",
    },
  );
}

export async function stopChildren(children, options = {}) {
  const stopGraceMs = options.stopGraceMs ?? 500;
  const killGraceMs = options.killGraceMs ?? STAGE_TIMEOUTS.processKillGraceMs;
  const list = [...children];
  for (const child of list) {
    if (isChildRunning(child)) child.kill("SIGTERM");
  }
  await Promise.all(
    list.filter(isChildRunning).map((child) => waitForChildExit(child, stopGraceMs)),
  );
  const remaining = list.filter(isChildRunning);
  for (const child of remaining) child.kill("SIGKILL");
  await Promise.all(remaining.map((child) => waitForChildExit(child, killGraceMs)));
  children.clear();
}

async function settleCleanup(context, label, action) {
  try {
    await action();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stage(`cleanup issue (${label}): ${tail(sanitize(message, context), 2_000)}`);
  }
}

async function execute(root, options) {
  assertSafeTempRoot(root);
  const profile = options.profile ?? path.join(root, "agent");
  await validateProfile(options.profile);
  const context = {
    cargoTarget: path.join(root, "cargo-target"),
    children: new Set(),
    consumer: path.join(root, "consumer"),
    home: path.join(root, "home"),
    npmCache: path.join(root, "npm-cache"),
    options,
    packs: path.join(root, "packs"),
    piwRoot: path.join(root, "piw"),
    profile,
    project: path.join(root, "project"),
    root,
    sessionId: randomUUID(),
    sessions: path.join(root, "sessions"),
    temporary: path.join(root, "tmp"),
    xdgCache: path.join(root, "xdg-cache"),
    xdgConfig: path.join(root, "xdg-config"),
    xdgData: path.join(root, "xdg-data"),
  };
  await Promise.all(
    [
      context.home,
      context.profile,
      context.project,
      context.sessions,
      context.temporary,
      context.xdgCache,
      context.xdgConfig,
      context.xdgData,
      path.join(context.project, ".pi", "workflows"),
    ].map(async (directory) => await fs.mkdir(directory, { recursive: true })),
  );
  await configureModelBudget(context.profile, options);
  const operatorHome = os.homedir();
  context.env = cleanEnvironment({
    ...process.env,
    CARGO_HOME: process.env.CARGO_HOME ?? path.join(operatorHome, ".cargo"),
    CI: "1",
    HOME: context.home,
    NO_COLOR: "1",
    PATH: process.env.PATH,
    PI_CODING_AGENT_DIR: context.profile,
    PI_CODING_AGENT_SESSION_DIR: context.sessions,
    PI_OFFLINE: "1",
    RUSTUP_HOME: process.env.RUSTUP_HOME ?? path.join(operatorHome, ".rustup"),
    TMPDIR: context.temporary,
    XDG_CACHE_HOME: context.xdgCache,
    XDG_CONFIG_HOME: context.xdgConfig,
    XDG_DATA_HOME: context.xdgData,
    npm_config_cache: context.npmCache,
  });
  context.processOptions = (cwd, extraEnvironment = {}) => ({
    children: context.children,
    cwd,
    env: cleanEnvironment({ ...context.env, ...extraEnvironment }),
    timeoutMs: PROCESS_TIMEOUT_MS,
  });

  await Promise.all([
    fs.copyFile(
      path.join(REPO_ROOT, "test", "fixtures", "live-e2e", "runtime.workflow.ts"),
      path.join(context.project, ".pi", "workflows", "live-runtime-e2e.workflow.ts"),
    ),
    fs.copyFile(
      path.join(REPO_ROOT, "test", "fixtures", "live-e2e", "model.workflow.ts"),
      path.join(context.project, ".pi", "workflows", "live-model-e2e.workflow.ts"),
    ),
  ]);

  let rpc;
  let client;
  let fixtureServer;
  try {
    if (options.runtimeOnly) {
      fixtureServer = http.createServer((request, response) => {
        request.resume();
        request.on("end", () => {
          response.writeHead(200, { "Content-Type": "text/event-stream" });
          const chunk = (delta, finishReason) => ({
            id: "runtime-fixture",
            object: "chat.completion.chunk",
            created: 0,
            model: "runtime-fixture",
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          });
          response.write(
            `data: ${JSON.stringify(chunk({ role: "assistant", content: "The runtime check completed. No further work is needed." }, null))}\n\n`,
          );
          response.end(`data: ${JSON.stringify(chunk({}, "stop"))}\n\ndata: [DONE]\n\n`);
        });
      });
      await new Promise((resolve) => fixtureServer.listen(0, "127.0.0.1", resolve));
      await fs.writeFile(
        path.join(context.profile, "models.json"),
        JSON.stringify({
          providers: {
            "runtime-fixture": {
              baseUrl: `http://127.0.0.1:${fixtureServer.address().port}/v1`,
              api: "openai-completions",
              apiKey: "fixture-not-a-credential",
              compat: { supportsDeveloperRole: false, supportsReasoningEffort: false },
              models: [{ id: "runtime-fixture" }],
            },
          },
        }),
      );
    }
    await fs.access(options.piEntry);
    const candidate = await installCandidate(context);
    const piwBinary = await buildPiw(context);
    context.env.PATH = `${path.join(context.consumer, "node_modules", ".bin")}${path.delimiter}${path.dirname(piwBinary)}${path.delimiter}${context.env.PATH}`;

    const packageJson = JSON.parse(await fs.readFile(path.join(candidate, "package.json"), "utf8"));
    const piVersion = (
      await runProcess(process.execPath, [options.piEntry, "--version"], {
        ...context.processOptions(context.project),
        stage: "startup: package Pi version",
      })
    ).stdout.trim();
    const rustVersion = (
      await runProcess("rustc", ["--version"], {
        ...context.processOptions(context.project),
        stage: "startup: rustc version",
      })
    ).stdout.trim();

    const databasePath = path.join(context.home, ".pi", "agent", "workflows", "state.sqlite");
    await createIncompatibleState(candidate, databasePath);
    rpc = await startPi(context);
    await assertPackageIsolation(rpc, candidate);
    await waitFor(
      "the initial incompatible-state server failure",
      () => hasServerUnavailableNotice(rpc),
      {
        rpc,
        timeoutMs: 30_000,
        stage: "startup: initial incompatible-state server failure",
      },
    );
    await moveIncompatibleState(databasePath);

    const clientModule = await import(
      `${pathToFileURL(path.join(candidate, "dist", "client", "index.js")).href}?live=${Date.now()}`
    );
    client = new clientModule.WorkflowClient({
      clientId: `live-e2e-${randomUUID()}`,
      databasePath,
      env: context.env,
    });
    stage(`startup: workflow client connection (timeout ${RPC_TIMEOUT_MS} ms)`);
    await raceWithTimeout(
      Promise.resolve().then(() => client.ensureAvailable()),
      RPC_TIMEOUT_MS,
      () =>
        stageTimeoutError(
          "startup: workflow client connection",
          RPC_TIMEOUT_MS,
          "client ensureAvailable",
        ),
    );
    await waitForSessionCoordinator(client, context.sessionId, rpc);

    const runtimeRunId = await runRuntimeWorkflow(context, rpc, client, piwBinary);
    let modelRunId;
    let modelCostUsd;
    let api;
    if (!options.runtimeOnly) {
      api = await preflightModel(context, rpc);
      const modelResult = await runModelWorkflow(context, rpc, client, api);
      modelRunId = modelResult.runId;
      modelCostUsd = modelResult.costUsd;
    }

    const serverStatus = requireAccepted(
      await clientRequest(
        client,
        { operation: "server.status" },
        RPC_TIMEOUT_MS,
        "final: server status",
        "final server status response",
      ),
      "final server status",
    );
    const serverReceipt = requireObject(serverStatus.receipt, "final server status receipt");
    if (serverReceipt.lifecycleContradictions !== 0 || serverReceipt.ambiguousEffects !== 0) {
      throw new Error(`Server ended with unsafe state: ${JSON.stringify(serverReceipt)}`);
    }
    await assertRpcHealthy(rpc, RPC_TIMEOUT_MS, "final: Pi health check");
    process.stdout.write(
      `${JSON.stringify({
        api: api ?? null,
        mode: options.runtimeOnly ? "runtime-only" : "real-model",
        model: options.model ?? null,
        modelCostUsd: modelCostUsd ?? null,
        modelMaxOutputTokens: options.maxOutputTokens ?? null,
        modelRunId: modelRunId ?? null,
        packageVersion: packageJson.version,
        piVersion,
        provider: options.provider ?? null,
        result: "passed",
        runtimeRunId,
        rustVersion,
      })}\n`,
    );
  } catch (error) {
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    throw new Error(sanitize(message, context));
  } finally {
    if (rpc !== undefined) {
      await settleCleanup(context, "Pi RPC stop", async () => {
        await raceWithTimeout(
          rpc.stop(),
          STAGE_TIMEOUTS.piStopGraceMs + STAGE_TIMEOUTS.processKillGraceMs + 5_000,
          () =>
            stageTimeoutError(
              "cleanup: Pi RPC stop",
              STAGE_TIMEOUTS.piStopGraceMs + STAGE_TIMEOUTS.processKillGraceMs + 5_000,
              "Pi RPC stop",
            ),
        );
      });
    }
    if (client !== undefined) {
      const endpoint = client.endpoint;
      await settleCleanup(context, "server stop", async () => {
        await raceWithTimeout(
          Promise.resolve().then(() => client.request({ operation: "server.stop" })),
          STAGE_TIMEOUTS.endpointCloseMs,
          () =>
            stageTimeoutError(
              "cleanup: server stop request",
              STAGE_TIMEOUTS.endpointCloseMs,
              "server stop request",
            ),
        );
      });
      await settleCleanup(context, "client close", async () => {
        await raceWithTimeout(
          Promise.resolve().then(() => client.close()),
          STAGE_TIMEOUTS.endpointCloseMs,
          () =>
            stageTimeoutError(
              "cleanup: client close",
              STAGE_TIMEOUTS.endpointCloseMs,
              "workflow client close",
            ),
        );
      });
      await settleCleanup(context, "endpoint close", async () => {
        await waitForEndpointClosed(endpoint);
      });
    }
    await settleCleanup(context, "child process stop", async () => {
      await stopChildren(context.children);
    });
    if (fixtureServer !== undefined) {
      await settleCleanup(context, "fixture server close", async () => {
        fixtureServer.closeAllConnections?.();
        await raceWithTimeout(
          new Promise((resolve) => fixtureServer.close(() => resolve())),
          STAGE_TIMEOUTS.endpointCloseMs,
          () =>
            stageTimeoutError(
              "cleanup: fixture server close",
              STAGE_TIMEOUTS.endpointCloseMs,
              "fixture server close",
            ),
        );
      });
    }
  }
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help === true) {
    process.stdout.write(usage());
    return;
  }
  await withTemporaryRoot(async (root) => await execute(root, options), { keep: options.keep });
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
