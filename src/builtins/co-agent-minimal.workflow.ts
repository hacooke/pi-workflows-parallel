/**
 * Minimal co-agent workflow: one worker, one terminal report.
 *
 * This is the smallest complete use of the co-agent node contract:
 * 1. one worker starts in the run's project directory with no skill;
 * 2. the worker completes the task in the prompt and sends a terminal report
 *    through the `workflow_status` tool;
 * 3. the finish node returns the accepted report state, message, and data.
 *
 * The node keeps the worker when the attempt fails so the work can be
 * inspected, and removes it on success. A missing terminal report follows the
 * default reminder policy: the worker is nudged, then the node fails clearly.
 *
 * Requires the co-agent node runtime (HCO-74). The contract, this definition,
 * and its skill ship ahead of that runtime, which is why a start currently
 * fails with a clear runtime-not-available error. Do not claim the built-in is
 * usable until HCO-74 lands.
 */

import { coAgent, compute, defineWorkflow } from "../workflows/definition.js";
import type { WorkflowNodeContext } from "../workflows/types.js";
import {
  completedState,
  nonEmptyText,
  parseCoAgentTaskInput,
  readCoAgentReport,
  record,
  type CoAgentTaskInput,
} from "./co-agent-result.js";

const WORK_NODE = "work";
const FINISH_NODE = "finish";

export type CoAgentMinimalInput = CoAgentTaskInput;

export type CoAgentMinimalResult = {
  state: "completed";
  message: string;
  data?: unknown;
};

export function parseCoAgentMinimalInput(value: unknown): CoAgentMinimalInput {
  return parseCoAgentTaskInput(value, "co-agent-minimal");
}

/** Validates the accepted report that the finish node publishes. */
export function parseCoAgentMinimalResult(value: unknown): CoAgentMinimalResult {
  const result = record(value, "co-agent-minimal result");
  return {
    state: completedState(result.state, "co-agent-minimal result state"),
    message: nonEmptyText(result.message, "co-agent-minimal result message"),
    ...(result.data !== undefined ? { data: result.data } : {}),
  };
}

function workerPrompt(context: WorkflowNodeContext): string {
  const input = context.input as CoAgentMinimalInput;
  return [
    "You are the worker for a pi-workflows co-agent node. You work alone in this project directory.",
    "",
    "Task:",
    input.task,
    "",
    "Complete the task, then stop. Do not ask the workflow a question when the task and the repository already answer it.",
    "",
    "Reporting contract:",
    '- Use the workflow_status tool while you work, with state "working", or "blocked" when you need a decision.',
    '- Finish with exactly one terminal report: state "completed" with a message that names what changed and which checks you ran, or state "failed" with the reason you could not complete the task.',
    "- Put reusable structured output in the report data field when the task asks for it.",
    "- The workflow completes only on that terminal report. A chat reply, an idle pause, or stopping without a report is not a result.",
    "- Do not call workflow_status again after a terminal report.",
  ].join("\n");
}

function finishNodeRun(context: WorkflowNodeContext): CoAgentMinimalResult {
  const report = readCoAgentReport(context.outputs[WORK_NODE], WORK_NODE);
  return {
    state: completedState(report.state, `${WORK_NODE} co-agent result state`),
    message: report.message,
    ...(report.data !== undefined ? { data: report.data } : {}),
  };
}

export const coAgentMinimalWorkflow = defineWorkflow({
  source: import.meta.url,
  contractId: "pi-workflows.co-agent-minimal.v1",
  name: "co-agent-minimal",
  input: parseCoAgentMinimalInput,
  title: "minimal co-agent",
  startAt: WORK_NODE,
  maxSteps: 2,
  exits: {
    completed: {
      from: FINISH_NODE,
      validate: parseCoAgentMinimalResult,
    },
  },
  nodes: {
    // No `skills`: the prompt in this workflow is the worker instruction, so
    // the built-in starts on a checkout without any packaged worker skill.
    [WORK_NODE]: coAgent({
      role: "worker",
      prompt: workerPrompt,
      // `projectCwd` is a static contract field, so this module captures the
      // process cwd at import. The runtime spawns the supervised runner in the
      // run's project directory; the skill therefore tells the model the worker
      // runs in the workflow project path and must not name another directory.
      projectCwd: process.cwd(),
      workerRetention: "on-failure",
    }),
    [FINISH_NODE]: compute({ run: finishNodeRun }),
  },
  edges: [{ from: WORK_NODE, to: FINISH_NODE }],
});

export default coAgentMinimalWorkflow;
