/**
 * Scenario 9 — two child Pi sessions captured, isolated, and resumable (HCO-102).
 *
 * Two sequential co-agent nodes run in one workspace. Each reports a distinct
 * token that also appears in its prompt, so the captured child conversation and
 * the resumed Pi session both prove which child produced it. The live scenario
 * runner additionally resumes each recorded session outside the workflow and
 * renders each child conversation through the built `piw` viewer.
 *
 * Non-discoverable: load it by path (`examples/co-agent-e2e/`).
 */

import { coAgent, defineWorkflow } from "@hacooke/pi-workflows-parallel";
import { reportDataObject, scenarioRuntime, scenarioWorker } from "./config.js";

const runtime = scenarioRuntime();
const worker = scenarioWorker(runtime);

const CHILD_REPORT_SCHEMA = {
  type: "object",
  properties: { token: { type: "string", minLength: 1 } },
  required: ["token"],
  additionalProperties: false,
};

function childPrompt(token: string): string {
  return [
    "You are a co-agent worker in a temporary workspace. This is a child-session capture probe.",
    `Your token is ${token}.`,
    "Do not read, edit, or create any file and do not run any command.",
    "",
    `Report with workflow_status: state "completed", message "${token} done", data {"token":"${token}"} (a JSON object, not a string).`,
  ].join("\n");
}

function childValidator(expectedToken: string) {
  return (data: unknown): { token: string } => {
    const record = reportDataObject(data, "the child-session report") as { token?: unknown };
    if (record.token !== expectedToken) {
      throw new Error(`the report token must be ${expectedToken}`);
    }
    return { token: expectedToken };
  };
}

export default defineWorkflow({
  name: "co-agent-e2e-child-sessions",
  startAt: "first",
  maxSteps: 2,
  nodes: {
    first: coAgent({
      role: "first child session",
      prompt: () => childPrompt("CHILD-SESSION-TOKEN-ALPHA"),
      allowedTools: ["read"],
      reportSchema: CHILD_REPORT_SCHEMA,
      validate: childValidator("CHILD-SESSION-TOKEN-ALPHA"),
      workerRetention: "never",
      timeoutMs: runtime.timeoutMs,
      ...worker,
    }),
    second: coAgent({
      role: "second child session",
      prompt: () => childPrompt("CHILD-SESSION-TOKEN-BETA"),
      allowedTools: ["read"],
      reportSchema: CHILD_REPORT_SCHEMA,
      validate: childValidator("CHILD-SESSION-TOKEN-BETA"),
      workerRetention: "never",
      timeoutMs: runtime.timeoutMs,
      ...worker,
    }),
  },
  edges: [{ from: "first", to: "second" }],
});
