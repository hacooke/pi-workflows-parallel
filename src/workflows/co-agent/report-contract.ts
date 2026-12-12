/**
 * The co-agent report contract, in its three states.
 *
 * Every co-agent node declares one of:
 *
 * - a typed report: a non-null `reportSchema` validated by the bridge and the
 *   engine;
 * - a message-only report: the explicit `reportSchema: null` opt-out, or its
 *   authoring spelling `reportData: "none"`. Any `data` is rejected;
 * - nothing, which is an invalid definition. There is no silent fallback.
 *
 * The helper lives here, next to the JSON Schema subset, because the authoring
 * validator, the definition snapshot, the child bridge, and the runtime must all
 * read the same contract. It imports nothing from Pi, TypeBox, or the transport,
 * so the bridge can load it inside a worker.
 */

import type { CoAgentReportSchemaDocument, CoAgentReportSchemaNode } from "./report-schema.js";

/** Authoring spelling of the message-only opt-out. */
export const CO_AGENT_MESSAGE_ONLY_REPORT_DATA = "none";

/** A node's report contract, after the two opt-out spellings are normalised. */
export type CoAgentReportContract =
  | { mode: "typed"; schema: CoAgentReportSchemaDocument }
  | { mode: "message-only" }
  | { mode: "undeclared" };

type ReportContractFields = {
  reportSchema?: unknown;
  reportData?: unknown;
};

/**
 * Read the durable report contract of a node. `reportSchema: null` and
 * `reportData: "none"` are the same message-only contract; an authored typed
 * schema wins only when no opt-out spelling is present, and definition
 * validation rejects that contradictory combination.
 */
export function coAgentReportContract(node: ReportContractFields): CoAgentReportContract {
  if (node.reportSchema === null) return { mode: "message-only" };
  if (typeof node.reportSchema === "object" && node.reportSchema !== null) {
    return { mode: "typed", schema: node.reportSchema as CoAgentReportSchemaDocument };
  }
  if (node.reportData === CO_AGENT_MESSAGE_ONLY_REPORT_DATA) return { mode: "message-only" };
  return { mode: "undeclared" };
}

/** Definition-time problems of the two authored opt-out spellings. */
export function coAgentReportOptOutIssues(node: ReportContractFields): string[] {
  const issues: string[] = [];
  if (node.reportData !== undefined && node.reportData !== CO_AGENT_MESSAGE_ONLY_REPORT_DATA) {
    issues.push(
      `reportData must be ${JSON.stringify(CO_AGENT_MESSAGE_ONLY_REPORT_DATA)} when provided (or omit it and declare reportSchema)`,
    );
  }
  if (
    node.reportData === CO_AGENT_MESSAGE_ONLY_REPORT_DATA &&
    typeof node.reportSchema === "object" &&
    node.reportSchema !== null
  ) {
    issues.push(
      'reportData "none" conflicts with a non-null reportSchema; declare one report contract',
    );
  }
  return issues;
}

/**
 * Model-facing error for `data` on a message-only node. It names the opt-out so
 * the worker can correct the call instead of guessing why the report was
 * refused.
 */
export function coAgentMessageOnlyDataError(): string {
  return [
    'workflow_status data is not accepted: this step declares a message-only report (reportSchema: null, authoring spelling reportData: "none"). Nothing was reported.',
    "Remove the data field and call workflow_status again with the state and message.",
  ].join("\n");
}

/**
 * Model-facing error for `data` when the child environment carried no report
 * contract at all. The node is invalid, so the bridge fails closed instead of
 * accepting data the runner will reject.
 */
export function coAgentMissingReportSchemaDataError(): string {
  return [
    "workflow_status data is not accepted: this step declares no report contract. Nothing was reported.",
    'The workflow node must declare reportSchema (a JSON Schema) or opt out explicitly with reportSchema: null (reportData: "none") for a message-only report.',
  ].join("\n");
}

/** Typed schema a node must carry, or `undefined` for any other contract. */
export function coAgentTypedReportSchema(
  node: ReportContractFields,
): CoAgentReportSchemaNode | undefined {
  const contract = coAgentReportContract(node);
  return contract.mode === "typed"
    ? (contract.schema as unknown as CoAgentReportSchemaNode)
    : undefined;
}
