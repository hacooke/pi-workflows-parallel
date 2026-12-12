/**
 * Scenario 6 — retained worker, then the terminal run closes it (HCO-155).
 *
 * `workerRetention: "always"` keeps the accepted worker alive for the rest of
 * the run. The terminal run then owns it: cleanup interrupts and closes the
 * worker, closes its attempt row, and purges the participant inbox with no
 * operator action. The scenario runner then uses the shipped operator surface
 * against the same state database:
 *
 *   pi-workflows co-agent list <runId> --open --json
 *   pi-workflows co-agent close <runId> work --json
 *
 * `list --open` must show no attempt, and `close` must report the idempotent
 * `alreadyClosed` no-op. Retention never leaves a worker of a finished run.
 *
 * Non-discoverable: load it by path (`examples/co-agent-e2e/`).
 */

import { coAgent, defineWorkflow } from "@hacooke/pi-workflows-parallel";
import { reportDataObject, scenarioRuntime, scenarioWorker } from "./config.js";

const runtime = scenarioRuntime();

export default defineWorkflow({
  name: "co-agent-e2e-retained-worker",
  startAt: "work",
  maxSteps: 1,
  nodes: {
    work: coAgent({
      role: "retained worker",
      prompt: () =>
        [
          "You are a co-agent worker in a temporary workspace. This is a retention probe.",
          'First report progress with workflow_status: state "working", message "retention probe started".',
          'Then report with workflow_status: state "completed", message "retained worker reported", data {"retained":true}',
          "Do not read, edit, or create any file and do not run any command.",
          "After the report, stay idle. Do not start new work.",
        ].join("\n"),
      allowedTools: ["read"],
      reportSchema: {
        type: "object",
        properties: { retained: { type: "boolean" } },
        required: ["retained"],
        additionalProperties: false,
      },
      validate: (data) => reportDataObject(data, "the retention report"),
      workerRetention: "always",
      timeoutMs: runtime.timeoutMs,
      ...scenarioWorker(runtime),
    }),
  },
  edges: [],
});
