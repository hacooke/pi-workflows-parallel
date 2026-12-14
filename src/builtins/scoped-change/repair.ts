/** Shared repair accounting and report helpers for scoped-change workflows. */

import type {
  HumanDecisionResponse,
  WorkflowNodeContext,
  WorkflowStepRecord,
} from "../../workflows/types.js";
import { record } from "./contract.js";
import type { ScopedDecision } from "./reports.js";

/** Validated structured data from one completed co-agent node. */
export function reportData(context: WorkflowNodeContext, nodeId: string): unknown {
  const report = record(context.outputs[nodeId], `${nodeId} co-agent result`);
  if (report.state !== "completed") {
    throw new Error(`${nodeId} co-agent result state must be completed`);
  }
  if (report.data === undefined) {
    throw new Error(`${nodeId} co-agent result has no report data`);
  }
  return report.data;
}

export function visitCount(context: WorkflowNodeContext, nodeId: string): number {
  return context.state.steps.filter((step) => step.nodeId === nodeId).length;
}

/** Structured `data` of one completed co-agent step record, when it has any. */
export function completedData(output: unknown): unknown {
  if (output === null || typeof output !== "object" || Array.isArray(output)) return undefined;
  const result = output as Record<string, unknown>;
  if (result.state !== "completed") return undefined;
  return result.data;
}

/** How many recorded steps of one node produced a report matching a failure predicate. */
export function failureCount<T>(
  context: WorkflowNodeContext,
  nodeId: string,
  parse: (value: unknown) => T,
  isFailure: (value: T) => boolean,
): number {
  let count = 0;
  for (const step of context.state.steps) {
    if (step.nodeId !== nodeId) continue;
    const data = completedData(step.output);
    if (data === undefined) continue;
    try {
      if (isFailure(parse(data))) count += 1;
    } catch {
      continue;
    }
  }
  return count;
}

/** Count recorded responses of one node that chose the given option. */
export function humanChoiceCount(
  context: WorkflowNodeContext,
  nodeId: string,
  choices: readonly string[],
): number {
  return context.state.steps.filter((step) => {
    if (step.nodeId !== nodeId) return false;
    const response = step.output as { choice?: unknown } | null;
    return (
      response !== null &&
      typeof response === "object" &&
      typeof response.choice === "string" &&
      choices.includes(response.choice)
    );
  }).length;
}

/** Recorded requests that carried one choice, oldest first, quoting their input. */
export function humanChoiceInputs(
  context: WorkflowNodeContext,
  nodeId: string,
  choice: string,
  inputKey: string,
  fallback: string,
): string[] {
  const requests: string[] = [];
  for (const step of context.state.steps) {
    if (step.nodeId !== nodeId) continue;
    const response = step.output as
      | { choice?: unknown; input?: Record<string, unknown> }
      | null
      | undefined;
    if (response === null || typeof response !== "object" || response.choice !== choice) {
      continue;
    }
    const value = response.input?.[inputKey];
    requests.push(typeof value === "string" && value.trim().length > 0 ? value.trim() : fallback);
  }
  return requests;
}

/** One receipt-to-decision mapping for every protected human gate. */
export function decisionFromFor(
  context: WorkflowNodeContext,
  nodeId: string,
  workflowLabel: string,
  gateLabel: string,
): ScopedDecision {
  const response = context.outputs[nodeId] as HumanDecisionResponse | undefined;
  if (response === undefined || typeof response.choice !== "string") {
    throw new Error(`${workflowLabel} ${gateLabel} decision is missing`);
  }
  const receipt = context.state.humanDecision;
  const provenance = receipt?.nodeId === nodeId ? receipt.provenance : undefined;
  return {
    choice: response.choice,
    ...(provenance === undefined ? {} : { provenance }),
    ...(response.input === undefined ? {} : { input: { ...response.input } }),
  };
}

/** Human instructions recorded for one gate output, when the choice carried text. */
export function responseInputText(
  context: WorkflowNodeContext,
  nodeId: string,
  key: string,
): string | undefined {
  const response = context.outputs[nodeId] as HumanDecisionResponse | undefined;
  const value = response?.input?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** Visit counts for a workflow's round fields. */
export function roundCountsFor<const TField extends string>(
  context: WorkflowNodeContext,
  nodeIds: Record<TField, string>,
): Record<TField, number> {
  return Object.fromEntries(
    Object.entries<string>(nodeIds).map(([field, nodeId]) => [field, visitCount(context, nodeId)]),
  ) as Record<TField, number>;
}

/** Steps of one node, newest first. */
export function stepsOf(context: WorkflowNodeContext, nodeId: string): WorkflowStepRecord[] {
  return [...context.state.steps].reverse().filter((step) => step.nodeId === nodeId);
}
