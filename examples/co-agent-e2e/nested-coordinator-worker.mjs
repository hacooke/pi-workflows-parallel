#!/usr/bin/env node

/**
 * Nested coordinator helper for scenario 7 (HCO-84).
 *
 * A workflow co-agent worker runs this script with its `bash` tool. The script
 * is the coordinator's own spawning code: it uses the real `pi-co-agent` API to
 * start two trivial child workers, waits for each to stop working, verifies the
 * file each child wrote, and closes every terminal it opened.
 *
 * It inherits the worker's `PI_CO_AGENT_STATE_DIR` and `PI_CO_AGENT_BACKEND`, so
 * nested spawns use the scenario's temporary transport state root.
 *
 * Writes one JSON object to `--out`:
 *   { "workers": ["co-agent-nested-e2e-1", "co-agent-nested-e2e-2"],
 *     "files": ["nested-worker-1.txt", "nested-worker-2.txt"] }
 *
 * Usage:
 *   node nested-coordinator-worker.mjs --workers 2 --out nested.json \
 *     [--pi-binary pi] [--model provider/model] [--directory DIR]
 */

import fs from "node:fs/promises";
import path from "node:path";
import {
  closeCoAgentTask,
  initCoAgentApi,
  spawnCoAgentTask,
  waitForCoAgent,
} from "@hacooke/pi-co-agent";

const DEFAULT_TIMEOUT_MS = 10 * 60_000;

function parseArgs(argv) {
  const options = {
    workers: 2,
    out: "nested.json",
    piBinary: "pi",
    model: undefined,
    directory: process.cwd(),
    timeoutMs: DEFAULT_TIMEOUT_MS,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`${argument} requires a value`);
    index += 1;
    if (argument === "--workers") options.workers = Number(value);
    else if (argument === "--out") options.out = path.resolve(value);
    else if (argument === "--pi-binary") options.piBinary = value;
    else if (argument === "--model") options.model = value;
    else if (argument === "--directory") options.directory = path.resolve(value);
    else if (argument === "--timeout-ms") options.timeoutMs = Number(value);
    else throw new Error(`Unknown option: ${argument}`);
  }
  if (!Number.isSafeInteger(options.workers) || options.workers < 1) {
    throw new Error("--workers must be a positive integer");
  }
  return options;
}

function childPrompt(file) {
  return [
    "You are a trivial nested worker in a temporary workspace.",
    `Create ${file} containing exactly one line: nested worker done.`,
    "Do not read or edit any other file and do not run any command.",
    "Then stop. Do not message anyone.",
  ].join("\n");
}

async function waitUntilStopped(backendId, deadline) {
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`nested worker ${backendId} did not stop in time`);
    const waited = await waitForCoAgent(backendId, { timeoutMs: Math.min(remaining, 30_000) });
    if (!waited.ok) throw new Error(`nested wait failed for ${backendId}: ${waited.error}`);
    if (!waited.value.timedOut) return waited.value;
  }
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  initCoAgentApi();
  const deadline = Date.now() + options.timeoutMs;
  const spawned = [];
  try {
    for (let index = 1; index <= options.workers; index += 1) {
      const spawnedWorker = await spawnCoAgentTask({
        name: `nested-e2e-${index}`,
        prompt: childPrompt(`nested-worker-${index}.txt`),
        directory: options.directory,
        allowedTools: ["write"],
        noDefaultExtensions: true,
        bareHarness: true,
        piBinary: options.piBinary,
        ...(options.model === undefined ? {} : { model: options.model }),
      });
      if (!spawnedWorker.ok) {
        throw new Error(`nested worker ${index} could not start: ${spawnedWorker.error}`);
      }
      spawned.push(spawnedWorker.value);
    }

    for (const worker of spawned) {
      await waitUntilStopped(worker.backendId, deadline);
    }

    const files = [];
    for (let index = 1; index <= options.workers; index += 1) {
      const file = `nested-worker-${index}.txt`;
      await fs.access(path.join(options.directory, file));
      files.push(file);
    }
    const result = {
      workers: spawned.map((worker) => worker.terminalName ?? worker.backendId),
      files,
    };
    await fs.writeFile(options.out, `${JSON.stringify(result, null, 2)}\n`);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    for (const worker of spawned) {
      const closed = await closeCoAgentTask({
        backendId: worker.backendId,
        ...(worker.inboxKey === undefined ? {} : { inboxKey: worker.inboxKey }),
      });
      if (!closed.ok) process.stderr.write(`nested close failed: ${closed.error}\n`);
    }
  }
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === new URL(`file://${process.argv[1]}`).href
) {
  main().catch((error) => {
    process.stderr.write(`[nested-coordinator] FAILED: ${String(error)}\n`);
    process.exitCode = 1;
  });
}
