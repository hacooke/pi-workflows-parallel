/**
 * Scenario 7 — nested coordinator: one workflow co-agent spawns its own workers.
 *
 * The workflow's co-agent is a coordinator. It runs
 * `nested-coordinator-worker.mjs` with its `bash` tool; that script uses the real
 * `pi-co-agent` API to spawn two trivial workers, waits for them, verifies the
 * files they wrote, closes them, and writes one JSON summary. The coordinator
 * reports that summary, which proves nested spawning works under a workflow
 * worker without a second workflow run.
 *
 * Non-discoverable: load it by path (`examples/co-agent-e2e/`).
 */

import { coAgent, defineWorkflow } from "@hacooke/pi-workflows-parallel";
import { reportDataObject, scenarioRuntime, scenarioWorker } from "./config.js";

const runtime = scenarioRuntime();
const HELPER = new URL("./nested-coordinator-worker.mjs", import.meta.url).pathname;

const COORDINATOR_REPORT_SCHEMA = {
  type: "object",
  properties: {
    workers: { type: "array", items: { type: "string", minLength: 1 }, minItems: 2, maxItems: 2 },
    files: { type: "array", items: { type: "string", minLength: 1 }, minItems: 2, maxItems: 2 },
  },
  required: ["workers", "files"],
  additionalProperties: false,
};

function coordinatorPrompt(): string {
  const command = [
    `node ${JSON.stringify(HELPER)}`,
    "--workers 2",
    `--pi-binary ${JSON.stringify(runtime.piBinary)}`,
    ...(runtime.model === undefined ? [] : [`--model ${JSON.stringify(runtime.model)}`]),
    `--directory ${JSON.stringify(runtime.workspace)}`,
    `--out ${JSON.stringify(`${runtime.workspace}/nested.json`)}`,
  ].join(" ");
  return [
    "You are a coordinator co-agent in a temporary workspace.",
    "Run exactly this command once with the bash tool and wait for it to finish:",
    command,
    "",
    "It writes nested.json in the workspace and prints the same JSON.",
    "Read nested.json, then report with workflow_status:",
    'state "completed", message "nested workers finished", data <the exact JSON object from nested.json (a JSON object, not a string)>',
    "Use the parsed object as data, not a string. Do not spawn anything else yourself.",
  ].join("\n");
}

function nestedValidator(data: unknown): { workers: string[]; files: string[] } {
  const record = reportDataObject(data, "the coordinator report") as {
    workers?: unknown;
    files?: unknown;
  };
  if (
    !Array.isArray(record?.workers) ||
    record.workers.length !== 2 ||
    !record.workers.every((item) => typeof item === "string" && item.length > 0)
  ) {
    throw new Error("the coordinator report must name exactly two nested workers");
  }
  if (
    !Array.isArray(record.files) ||
    record.files.length !== 2 ||
    !record.files.every((item) => typeof item === "string" && item.length > 0)
  ) {
    throw new Error("the coordinator report must name exactly two nested files");
  }
  return { workers: record.workers as string[], files: record.files as string[] };
}

export default defineWorkflow({
  name: "co-agent-e2e-nested-coordinator",
  startAt: "coordinate",
  maxSteps: 1,
  nodes: {
    coordinate: coAgent({
      role: "nested coordinator",
      prompt: coordinatorPrompt,
      allowedTools: ["read", "bash"],
      reportSchema: COORDINATOR_REPORT_SCHEMA,
      validate: nestedValidator,
      workerRetention: "never",
      timeoutMs: runtime.timeoutMs,
      ...scenarioWorker(runtime),
    }),
  },
  edges: [],
});
