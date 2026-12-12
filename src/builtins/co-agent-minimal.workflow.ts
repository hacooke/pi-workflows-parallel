/**
 * Minimal co-agent workflow: one worker, one terminal report.
 *
 * This is the smallest complete use of the co-agent node contract:
 * 1. one worker starts in the run's project directory, or in the optional
 *    explicit `projectCwd` the caller passes, with no skill;
 * 2. the worker completes the task in the prompt and sends a terminal report
 *    through the `workflow_status` tool;
 * 3. the finish node returns the accepted report state and message.
 *
 * The report is deliberately message-only (`reportData: "none"`): this example
 * teaches the smallest contract, and a message-only node rejects report `data`
 * instead of accepting an untyped payload.
 * The node keeps the worker when the attempt fails so the work can be
 * inspected, and removes it on success. A missing terminal report follows the
 * default reminder policy: the worker is nudged, then the node fails clearly.
 *
 * Requires the co-agent node runtime (HCO-74). The contract, this definition,
 * and its skill ship ahead of that runtime, which is why a start currently
 * fails with a clear runtime-not-available error. Do not claim the built-in is
 * usable until HCO-74 lands.
 */

import { statSync } from "node:fs";
import path from "node:path";
import { coAgent, compute, defineWorkflow } from "../workflows/definition.js";
import { hasParentSegment } from "../workflows/path-rules.js";
import type { WorkflowNodeContext } from "../workflows/types.js";
import {
  completedState,
  nonEmptyText,
  readCoAgentReport,
  record,
  type CoAgentTaskInput,
} from "./co-agent-result.js";

const WORK_NODE = "work";
const FINISH_NODE = "finish";

/**
 * Public input: one task, plus an optional worker directory.
 *
 * `projectCwd` is the only way to point the worker at another checkout, such
 * as a worktree created for this task. Omission means the run's project
 * directory, which is the process directory of the Pi that owns the run.
 */
export type CoAgentMinimalInput = CoAgentTaskInput & { projectCwd?: string };

export type CoAgentMinimalResult = {
  state: "completed";
  message: string;
  data?: unknown;
};

export function parseCoAgentMinimalInput(value: unknown): CoAgentMinimalInput {
  const input = record(value, "co-agent-minimal input");
  const unknownKeys = Object.keys(input).filter((key) => key !== "task" && key !== "projectCwd");
  if (unknownKeys.length > 0) {
    throw new Error(
      `co-agent-minimal input does not accept ${unknownKeys.join(", ")}; put all scope, authority, and constraints in task`,
    );
  }
  const task = nonEmptyText(input.task, "co-agent-minimal task");
  const projectCwd = parseProjectCwd(input.projectCwd);
  return { task, ...(projectCwd === undefined ? {} : { projectCwd }) };
}

/** Optional absolute existing worker directory; every other field is rejected. */
function parseProjectCwd(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const fail: (violation: string) => never = (violation) => {
    throw new Error(`co-agent-minimal projectCwd ${describe(value)} ${violation}`);
  };
  if (typeof value !== "string" || value.trim().length === 0) fail("must be a non-empty string");
  if (!path.isAbsolute(value)) fail("must be an absolute path");
  if (hasParentSegment(value)) {
    fail("must not contain a '..' segment");
  }
  const stats = statSync(value, { throwIfNoEntry: false });
  if (stats === undefined) fail("does not exist");
  if (!stats.isDirectory()) fail("is not a directory");
  return value;
}

function describe(value: unknown): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

/** Worker directory for one attempt: the explicit input, else the run project directory. */
function workerProjectCwd(context: WorkflowNodeContext): string {
  const input = context.input as CoAgentMinimalInput;
  return input.projectCwd ?? process.cwd();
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
    "You are the worker for a pi-workflows co-agent node.",
    `You work alone in this project directory: ${workerProjectCwd(context)}`,
    "",
    "Task:",
    input.task,
    "",
    "Complete the task, then stop. Do not ask the workflow a question when the task and the repository already answer it.",
    "",
    "Reporting contract:",
    '- Use the workflow_status tool while you work, with state "working", or "blocked" when you need a decision.',
    '- Finish with exactly one terminal report: state "completed" with a message that names what changed and which checks you ran, or state "failed" with the reason you could not complete the task.',
    "- This step is message-only: put the outcome in the message. The workflow_status tool rejects any data field.",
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
      // Explicit message-only report contract: there is no sensible typed shape
      // for an arbitrary task, and an omitted schema is invalid.
      reportData: "none",
      // Resolved per attempt: the caller can point the worker at a worktree
      // through the optional input, and omission keeps the run's project
      // directory. The runtime re-validates the value before it records the
      // launch intent, so a missing or non-directory path fails clearly.
      projectCwd: workerProjectCwd,
      workerRetention: "on-failure",
    }),
    [FINISH_NODE]: compute({ run: finishNodeRun }),
  },
  edges: [{ from: WORK_NODE, to: FINISH_NODE }],
});

export default coAgentMinimalWorkflow;
