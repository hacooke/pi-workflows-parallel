#!/usr/bin/env node

/**
 * One throwaway workflow runner for the co-agent restart scenario (HCO-84).
 *
 * `scripts/live-e2e-co-agent.mjs` starts this process, waits until the durable
 * trace records the co-agent launch, and then kills the process with SIGKILL.
 * The worker terminal lives in the terminal backend, not in this process, so a
 * fresh runner can adopt it.
 *
 * It writes nothing except the run state through the real store, and it uses the
 * real `pi-co-agent` client exactly like the workflow server runner does.
 *
 * Usage:
 *   node co-agent-e2e-runner.mjs --workflow <path> --run-id <id> --database <path>
 */

import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseArgs(argv) {
  const options = { workflow: undefined, runId: undefined, database: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`${argument} requires a value`);
    index += 1;
    if (argument === "--workflow") options.workflow = path.resolve(value);
    else if (argument === "--run-id") options.runId = value;
    else if (argument === "--database") options.database = path.resolve(value);
    else throw new Error(`Unknown option: ${argument}`);
  }
  if (options.workflow === undefined || options.runId === undefined) {
    throw new Error("--workflow and --run-id are required");
  }
  return options;
}

function unimplementedExecutor() {
  return {
    preservesActiveTimeBudget: false,
    async runAgentStep() {
      throw new Error("the co-agent restart runner only runs co-agent and compute nodes");
    },
  };
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  const workflows = await import(
    pathToFileURL(path.join(REPO_ROOT, "dist", "workflows", "index.js")).href
  );
  const clientModule = await import(
    pathToFileURL(path.join(REPO_ROOT, "dist", "workflows", "co-agent", "client.js")).href
  );
  const workflow = await workflows.loadWorkflowFile(options.workflow);
  const store = new workflows.WorkflowRunStore(options.database);
  const piBinary = process.env.PI_CO_AGENT_E2E_PI_BINARY;
  try {
    const engine = new workflows.WorkflowEngine({
      executor: unimplementedExecutor(),
      store,
      maxSteps: 8,
      coAgent: {
        client: clientModule.createCoAgentClient(),
        waitSliceMs: 5_000,
        ...(piBinary === undefined || piBinary === "" ? {} : { piBinary }),
      },
    });
    const result = await engine.run(workflow, {}, { runId: options.runId });
    process.stdout.write(`${JSON.stringify({ status: result.state.status })}\n`);
  } finally {
    store.close();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`[co-agent-e2e-runner] FAILED: ${String(error)}\n`);
    process.exitCode = 1;
  });
}
