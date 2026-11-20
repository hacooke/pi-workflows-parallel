/**
 * Minimal extension loaded into a co-agent worker's Pi process.
 *
 * Registers the `workflow_status` tool the co-agent uses to report progress
 * and completion. The report is written to the status file named by
 * PI_WORKFLOWS_CO_AGENT_STATUS_FILE; the supervising adapter polls that file.
 * A file is used instead of a pipe because the worker runs inside a Herdr
 * terminal whose stdio belongs to the terminal, not to the adapter.
 *
 * The tool exists so the worker never needs its terminal screen read
 * (`hc read`) to learn what it did.
 */
import fs from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export const CO_AGENT_STATUS_SCHEMA = "pi-workflows.co-agent-status.v1";

export type CoAgentStatusReport = {
  schema: typeof CO_AGENT_STATUS_SCHEMA;
  state: string;
  message?: string;
  reportedAtMs: number;
};

export const CoAgentStatusParameters = Type.Object({
  state: Type.String({
    description:
      "Report state: 'working' while the task is in progress, 'completed' when the task is done, or 'failed' when it cannot continue",
  }),
  message: Type.Optional(
    Type.String({
      description:
        "Short human-readable summary for the current state; required for completed and failed reports",
    }),
  ),
});

/** The environment variable naming the status file. */
export const CO_AGENT_STATUS_FILE_ENV = "PI_WORKFLOWS_CO_AGENT_STATUS_FILE";

/** States that end the co-agent attempt. */
export const TERMINAL_CO_AGENT_STATES = new Set(["completed", "failed", "cancelled", "aborted"]);

export function writeCoAgentStatus(filePath: string, report: CoAgentStatusReport): void {
  fs.writeFileSync(filePath, `${JSON.stringify(report)}\n`, { encoding: "utf8" });
}

export default function coAgentStatusBridge(pi: ExtensionAPI): void {
  pi.registerTool({
    name: "workflow_status",
    label: "Workflow status",
    description: [
      "Report co-agent progress or completion to the supervising workflow.",
      "Call it with state 'working' whenever you reach a meaningful milestone,",
      "then exactly once with state 'completed' (task done) or 'failed'",
      "(cannot continue) together with a short summary message.",
      "Do not call it again after a completed or failed report.",
    ].join(" "),
    parameters: CoAgentStatusParameters,
    async execute(_toolCallId, rawParams) {
      const params = rawParams as { state: unknown; message?: unknown };
      const state = typeof params.state === "string" ? params.state.trim() : "";
      if (state.length === 0) {
        throw new Error("workflow_status requires a non-empty 'state' string");
      }
      const message =
        typeof params.message === "string" && params.message.trim().length > 0
          ? params.message.trim()
          : undefined;
      if ((state === "completed" || state === "failed") && message === undefined) {
        throw new Error(`workflow_status state '${state}' requires a summary 'message'`);
      }
      const filePath = process.env[CO_AGENT_STATUS_FILE_ENV];
      if (filePath === undefined || filePath.length === 0) {
        throw new Error("workflow_status is unavailable outside a supervised co-agent");
      }
      writeCoAgentStatus(filePath, {
        schema: CO_AGENT_STATUS_SCHEMA,
        state,
        ...(message === undefined ? {} : { message }),
        reportedAtMs: Date.now(),
      });
      return {
        content: [
          {
            type: "text",
            text:
              state === "working"
                ? "Progress reported; continue the task."
                : "Status reported; the workflow takes over from here.",
          },
        ],
        details: {},
      };
    },
  });
}
