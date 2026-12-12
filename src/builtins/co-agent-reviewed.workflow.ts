/**
 * Second co-agent example: a validated report, a missing-report policy, and a
 * failure branch.
 *
 * Compared with `co-agent-minimal`, this workflow shows the rest of the
 * contract a real author needs:
 * - `validate` checks the worker's structured `data` before it becomes output;
 * - `onMissingReport: "fail"` refuses to nudge a worker that stops silently;
 * - a switch on `$result.outcome` routes a failed or timed-out worker to a
 *   node that fails the run with the worker's own error.
 *
 * This built-in is deliberately non-discoverable: `workflow list` does not
 * show it and no name resolution reaches it. Start it by its explicit ref
 * `builtin:co-agent-reviewed`. It keeps a catalog entry and revision because
 * it is the reference example the skill and the future contract docs point at,
 * not an operator-facing workflow.
 *
 * Requires the co-agent node runtime (HCO-74), like `co-agent-minimal`. Do not
 * claim either built-in is usable until that runtime lands.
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
const COLLECT_NODE = "collect";
const REJECT_NODE = "reject";

const SEVERITIES = ["error", "warning", "info"] as const;
export type CoAgentReviewSeverity = (typeof SEVERITIES)[number];

/**
 * Child-side contract for a completed review. `validate` remains the engine-side
 * guard, but the worker must see the same shape in `workflow_status` so a bad
 * report is rejected as a tool error it can correct, not accepted and failed
 * later by the runner.
 */
const REVIEW_REPORT_SCHEMA = {
  type: "object",
  properties: {
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          path: { type: "string", minLength: 1 },
          severity: { type: "string", enum: [...SEVERITIES] },
          summary: { type: "string", minLength: 1 },
        },
        required: ["path", "severity", "summary"],
        additionalProperties: false,
      },
    },
  },
  required: ["findings"],
  additionalProperties: false,
};

export type CoAgentReviewFinding = {
  path: string;
  severity: CoAgentReviewSeverity;
  summary: string;
};

export type CoAgentReviewData = {
  findings: CoAgentReviewFinding[];
};

export type CoAgentReviewedInput = CoAgentTaskInput;

export type CoAgentReviewedResult = {
  state: "completed";
  message: string;
  findings: CoAgentReviewFinding[];
};

export function parseCoAgentReviewedInput(value: unknown): CoAgentReviewedInput {
  return parseCoAgentTaskInput(value, "co-agent-reviewed");
}

/**
 * `validate` for the worker's report data. A completed review without findings
 * data is rejected here, before the node output is published.
 */
export function parseCoAgentReviewData(value: unknown): CoAgentReviewData {
  const data = record(value, "co-agent-reviewed report data");
  if (!Object.hasOwn(data, "findings")) {
    throw new Error("co-agent-reviewed report data requires a findings array");
  }
  if (!Array.isArray(data.findings)) {
    throw new Error("co-agent-reviewed report data findings must be an array");
  }
  return {
    findings: data.findings.map((item, index) => {
      const finding = record(item, `co-agent-reviewed finding ${index}`);
      const severity = finding.severity;
      if (typeof severity !== "string" || !(SEVERITIES as readonly string[]).includes(severity)) {
        throw new Error(
          `co-agent-reviewed finding ${index} severity must be one of ${SEVERITIES.join(", ")}`,
        );
      }
      return {
        path: nonEmptyText(finding.path, `co-agent-reviewed finding ${index} path`),
        severity: severity as CoAgentReviewSeverity,
        summary: nonEmptyText(finding.summary, `co-agent-reviewed finding ${index} summary`),
      };
    }),
  };
}

/** Validates the final output the collect node publishes. */
export function parseCoAgentReviewedResult(value: unknown): CoAgentReviewedResult {
  const result = record(value, "co-agent-reviewed result");
  return {
    state: completedState(result.state, "co-agent-reviewed result state"),
    message: nonEmptyText(result.message, "co-agent-reviewed result message"),
    findings: parseCoAgentReviewData({ findings: result.findings }).findings,
  };
}

function workerPrompt(context: WorkflowNodeContext): string {
  const input = context.input as CoAgentReviewedInput;
  return [
    "You are the reviewer worker for a pi-workflows co-agent node. You work alone in this project directory.",
    "",
    "Task:",
    input.task,
    "",
    "Review only. Do not edit files, run mutating commands, commit, push, or change remote state unless the task explicitly authorizes it.",
    "",
    "Reporting contract:",
    '- Use the workflow_status tool while you work, with state "working", or "blocked" when you need a decision.',
    "- Finish with exactly one terminal report.",
    '- For state "completed", send data as a JSON object with this exact shape: {"findings": [{"path": "relative/or/absolute/path", "severity": "error|warning|info", "summary": "what is wrong and where"}]}. Send an empty findings array only when the review found nothing.',
    '- For state "failed", send the reason you could not complete the review.',
    "- A completed report without findings data fails validation, so build the data before you report.",
    "- The workflow completes only on that terminal report. Stopping without a report fails the node and leaves the worker for inspection.",
    "- Do not call workflow_status again after a terminal report.",
  ].join("\n");
}

function collectReview(context: WorkflowNodeContext): CoAgentReviewedResult {
  const report = readCoAgentReport(context.outputs[WORK_NODE], WORK_NODE);
  if (report.data === undefined) {
    throw new Error(`${WORK_NODE} co-agent result has no report data to validate`);
  }
  return {
    state: completedState(report.state, `${WORK_NODE} co-agent result state`),
    message: report.message,
    findings: parseCoAgentReviewData(report.data).findings,
  };
}

function rejectReview(context: WorkflowNodeContext): never {
  const result = context.results[WORK_NODE];
  const outcome = result?.outcome ?? "unknown";
  const detail = result?.error === undefined ? "" : `: ${result.error}`;
  throw new Error(`co-agent-reviewed worker did not complete (${outcome})${detail}`);
}

export const coAgentReviewedWorkflow = defineWorkflow({
  source: import.meta.url,
  contractId: "pi-workflows.co-agent-reviewed.v1",
  name: "co-agent-reviewed",
  input: parseCoAgentReviewedInput,
  title: "reviewed co-agent",
  startAt: WORK_NODE,
  maxSteps: 2,
  exits: {
    completed: {
      from: COLLECT_NODE,
      validate: parseCoAgentReviewedResult,
    },
  },
  nodes: {
    [WORK_NODE]: coAgent({
      role: "reviewer",
      prompt: workerPrompt,
      // Static contract field captured at import, same as the minimal example:
      // the worker runs in the workflow project path, not another repository.
      projectCwd: process.cwd(),
      allowedTools: ["read", "bash"],
      reportSchema: REVIEW_REPORT_SCHEMA,
      reportExample: { findings: [] },
      validate: parseCoAgentReviewData,
      // A review that stops silently is not a useful partial result, so fail
      // instead of spending reminder turns. `maxReportReminders` is invalid
      // with this policy.
      onMissingReport: "fail",
      workerRetention: "on-failure",
    }),
    [COLLECT_NODE]: compute({ run: collectReview }),
    [REJECT_NODE]: compute({ run: rejectReview }),
  },
  edges: [
    {
      from: WORK_NODE,
      switch: {
        on: "$result.outcome",
        cases: { ok: COLLECT_NODE, failed: REJECT_NODE, timed_out: REJECT_NODE },
      },
    },
  ],
});

export default coAgentReviewedWorkflow;
