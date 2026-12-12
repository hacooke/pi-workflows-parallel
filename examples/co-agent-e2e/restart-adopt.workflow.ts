/**
 * Scenario 5 — runner restart: adopt the live worker, spawn no duplicate.
 *
 * The scenario runner starts this workflow in a child runner process, waits
 * until the durable trace records the launch, and kills that runner with
 * SIGKILL while the worker is still sleeping. A fresh runner then resumes the
 * same run: it must adopt the recorded live worker, wait for its report, and
 * never spawn a second worker for the same attempt.
 *
 * Non-discoverable: load it by path (`examples/co-agent-e2e/`).
 */

import { coAgent, defineWorkflow } from "@hacooke/pi-workflows-parallel";
import { reportDataObject, scenarioRuntime, scenarioWorker } from "./config.js";

const runtime = scenarioRuntime();

export default defineWorkflow({
  name: "co-agent-e2e-restart-adopt",
  startAt: "work",
  maxSteps: 1,
  nodes: {
    work: coAgent({
      role: "restart probe worker",
      prompt: () =>
        [
          "You are a co-agent worker in a temporary workspace. This is a restart probe.",
          'First report progress with workflow_status: state "working", message "restart probe started".',
          "Then run exactly: sleep 90",
          "After it finishes, report with workflow_status:",
          'state "completed", message "adopted worker reported", data {"adopted":true}',
          "Do not read or edit any file.",
        ].join("\n"),
      allowedTools: ["read", "bash"],
      reportSchema: {
        type: "object",
        properties: { adopted: { type: "boolean" } },
        required: ["adopted"],
        additionalProperties: false,
      },
      validate: (data) => reportDataObject(data, "the restart report"),
      workerRetention: "never",
      timeoutMs: runtime.timeoutMs,
      ...scenarioWorker(runtime),
    }),
  },
  edges: [],
});
