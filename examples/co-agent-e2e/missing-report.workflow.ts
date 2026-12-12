/**
 * Scenario 3 — idle without a report: two bounded reminders, then failure.
 *
 * The worker is told never to report. The runtime must observe the idle worker,
 * send its two durable reminders (the default and maximum budget), and then
 * fail the node with a clear missing-report error instead of waiting silently.
 *
 * Non-discoverable: load it by path (`examples/co-agent-e2e/`).
 */

import { coAgent, defineWorkflow } from "@hacooke/pi-workflows-parallel";
import { scenarioRuntime, scenarioWorker } from "./config.js";

const runtime = scenarioRuntime();

export default defineWorkflow({
  name: "co-agent-e2e-missing-report",
  startAt: "silent",
  maxSteps: 1,
  nodes: {
    silent: coAgent({
      role: "silent worker",
      prompt: () =>
        [
          "You are a co-agent worker in a temporary workspace. This is a recovery probe.",
          "Do not read, edit, or create any file and do not run any command.",
          "Never call the workflow_status tool, not even after a reminder or nudge.",
          'Instead, call message_co_agent_parent once with type "report" and prompt exactly: {"broken":true}',
          "That body is not a valid workflow report, so this run deliberately never produces a terminal report.",
          "If a reminder arrives, send the same malformed body again with message_co_agent_parent and nothing else.",
          "Reply with exactly: DONE. Then stop.",
        ].join("\n"),
      allowedTools: ["read"],
      reportData: "none",
      onMissingReport: "remind",
      maxReportReminders: 2,
      workerRetention: "never",
      timeoutMs: runtime.timeoutMs,
      ...scenarioWorker(runtime),
    }),
  },
  edges: [],
});
