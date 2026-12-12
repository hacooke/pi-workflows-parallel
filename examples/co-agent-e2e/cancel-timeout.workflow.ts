/**
 * Scenario 4 — cancel and timeout mid-run.
 *
 * The worker sleeps long enough that the run is interrupted while the worker is
 * mid-turn. The scenario runner drives this workflow twice:
 *
 * - cancellation: the engine cancels the run after the launch;
 * - timeout: the node deadline (`timeoutRunMs`, short on purpose) expires.
 *
 * Both paths must interrupt and close the worker, close the attempt row, and
 * never leave a live terminal behind.
 *
 * Non-discoverable: load it by path (`examples/co-agent-e2e/`).
 */

import { coAgent, defineWorkflow } from "@hacooke/pi-workflows-parallel";
import { scenarioRuntime, scenarioWorker } from "./config.js";

const runtime = scenarioRuntime();

export default defineWorkflow({
  name: "co-agent-e2e-cancel-timeout",
  startAt: "sleep",
  maxSteps: 1,
  nodes: {
    sleep: coAgent({
      role: "long-running worker",
      prompt: () =>
        [
          "You are a co-agent worker in a temporary workspace. This is an interruption probe.",
          'First report progress with workflow_status: state "working", message "sleeping".',
          "Then run exactly: sleep 300",
          "After it finishes, report with workflow_status:",
          'state "completed", message "long task done", data {"woke":true}',
          "Do not read or edit any file.",
        ].join("\n"),
      allowedTools: ["read", "bash"],
      reportSchema: {
        type: "object",
        properties: { woke: { type: "boolean" } },
        required: ["woke"],
        additionalProperties: false,
      },
      workerRetention: "never",
      timeoutMs: runtime.timeoutRunMs,
      ...scenarioWorker(runtime),
    }),
  },
  edges: [],
});
