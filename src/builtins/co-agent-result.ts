/**
 * Shared parsing for the built-in co-agent workflows.
 *
 * Both built-ins take one `task` string and read the same durable co-agent
 * node result, so that contract lives here instead of being copied into each
 * example. Workflow-specific validators (such as the reviewed example's
 * finding shape) stay with the workflow that declares them.
 *
 * Requires the co-agent node runtime (HCO-74). The node contract and this
 * parser ship first; nothing here spawns a worker or receives a report.
 */

import {
  CO_AGENT_RESULT_SCHEMA,
  CO_AGENT_TERMINAL_REPORT_STATES,
  type CoAgentNodeResult,
  type CoAgentTerminalReportState,
} from "../workflows/types.js";

/** Public input shared by the co-agent built-ins. */
export type CoAgentTaskInput = {
  task: string;
};

export function record(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

export function nonEmptyText(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

export function terminalState(value: unknown, label: string): CoAgentTerminalReportState {
  if (
    typeof value !== "string" ||
    !(CO_AGENT_TERMINAL_REPORT_STATES as readonly string[]).includes(value)
  ) {
    throw new Error(
      `${label} must be one of ${CO_AGENT_TERMINAL_REPORT_STATES.join(", ")}, received ${JSON.stringify(value)}`,
    );
  }
  return value as CoAgentTerminalReportState;
}

/**
 * Successful co-agent output is only produced by a `completed` report, so a
 * published result that carries any other terminal state is a defect.
 */
export function completedState(value: unknown, label: string): "completed" {
  if (value !== "completed") {
    throw new Error(`${label} must be completed, received ${JSON.stringify(value)}`);
  }
  return "completed";
}

/** Task-only input parser; every other field is rejected, not ignored. */
export function parseCoAgentTaskInput(value: unknown, workflow: string): CoAgentTaskInput {
  const input = record(value, `${workflow} input`);
  const unknownKeys = Object.keys(input).filter((key) => key !== "task");
  if (unknownKeys.length > 0) {
    throw new Error(
      `${workflow} input does not accept ${unknownKeys.join(", ")}; put all scope, authority, and constraints in task`,
    );
  }
  return { task: nonEmptyText(input.task, `${workflow} task`) };
}

/** Validates the accepted report a finish or collect node reads from `outputs`. */
export function readCoAgentReport(value: unknown, nodeId: string): CoAgentNodeResult {
  const report = record(value, `${nodeId} co-agent result`);
  if (report.schema !== CO_AGENT_RESULT_SCHEMA) {
    throw new Error(`${nodeId} co-agent result has an unexpected schema`);
  }
  const worker = record(report.worker, `${nodeId} co-agent result worker`);
  if (
    typeof worker.backendId !== "string" ||
    worker.backendId.trim().length === 0 ||
    typeof worker.terminalName !== "string" ||
    worker.terminalName.trim().length === 0
  ) {
    throw new Error(`${nodeId} co-agent result worker identity is incomplete`);
  }
  return {
    schema: CO_AGENT_RESULT_SCHEMA,
    state: terminalState(report.state, `${nodeId} co-agent result state`),
    message: nonEmptyText(report.message, `${nodeId} co-agent result message`),
    ...(report.data !== undefined ? { data: report.data } : {}),
    worker: { backendId: worker.backendId, terminalName: worker.terminalName },
  };
}
