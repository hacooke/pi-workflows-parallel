/**
 * Serialisable report contract for a co-agent node: one small bounded JSON
 * Schema subset, one validator, shared by the child bridge and the engine.
 *
 * The schema subset itself lives in `../bounded-json-schema.ts` so human review
 * checkpoints use the exact same allowlist, bounds, and data checks.
 */

import { canonicalJson } from "../../state/json.js";
import {
  BOUNDED_JSON_SCHEMA_MAX_BYTES,
  BOUNDED_JSON_SCHEMA_TYPES,
  boundedJsonDataIssues,
  boundedJsonSchemaIssues,
  isPlainJsonObject,
  type BoundedJsonSchemaDocument,
  type BoundedJsonSchemaNode,
  type BoundedJsonSchemaType,
} from "../bounded-json-schema.js";

export { isPlainJsonObject } from "../bounded-json-schema.js";

export const CO_AGENT_REPORT_SCHEMA_ENV = "PI_WORKFLOWS_CO_AGENT_REPORT_SCHEMA";
export const CO_AGENT_MESSAGE_ONLY_SCHEMA_MARKER = "message-only";
export const CO_AGENT_MESSAGE_ONLY_SCHEMA_ENV_VALUE = JSON.stringify(
  CO_AGENT_MESSAGE_ONLY_SCHEMA_MARKER,
);

export const CO_AGENT_REPORT_SCHEMA_MAX_BYTES = BOUNDED_JSON_SCHEMA_MAX_BYTES;
export const CO_AGENT_REPORT_SCHEMA_TYPES = BOUNDED_JSON_SCHEMA_TYPES;

export type CoAgentReportSchemaType = BoundedJsonSchemaType;
export type CoAgentReportSchemaNode = BoundedJsonSchemaNode;
export type CoAgentReportSchemaDocument = BoundedJsonSchemaDocument;

/**
 * Validate a schema document and return every problem it has, or an empty list
 * when it is a supported subset document within the bounds.
 */
export function coAgentReportSchemaIssues(schema: unknown): string[] {
  if (!isPlainJsonObject(schema)) return ["must be a plain JSON Schema object"];
  return boundedJsonSchemaIssues(schema, "reportSchema");
}

export function coAgentReportSchemaEnvValue(schema: CoAgentReportSchemaDocument): string {
  const text = canonicalJson(schema);
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > CO_AGENT_REPORT_SCHEMA_MAX_BYTES) {
    throw new Error(
      `Co-agent reportSchema is ${bytes} bytes; the limit is ${CO_AGENT_REPORT_SCHEMA_MAX_BYTES}`,
    );
  }
  return text;
}

export type CoAgentReportSchemaEnvResult =
  | { ok: true; mode: "typed"; schema: CoAgentReportSchemaNode }
  | { ok: true; mode: "message-only" }
  | { ok: true; mode: "undeclared" }
  | { ok: false; error: string };

export function readCoAgentReportSchemaEnv(
  value: string | undefined,
): CoAgentReportSchemaEnvResult {
  if (value === undefined) return { ok: true, mode: "undeclared" };
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes > CO_AGENT_REPORT_SCHEMA_MAX_BYTES) {
    return {
      ok: false,
      error: `${CO_AGENT_REPORT_SCHEMA_ENV} is ${bytes} bytes; the limit is ${CO_AGENT_REPORT_SCHEMA_MAX_BYTES}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch (error) {
    return {
      ok: false,
      error: `${CO_AGENT_REPORT_SCHEMA_ENV} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (parsed === CO_AGENT_MESSAGE_ONLY_SCHEMA_MARKER) {
    return { ok: true, mode: "message-only" };
  }
  const issues = coAgentReportSchemaIssues(parsed);
  if (issues.length > 0) {
    return {
      ok: false,
      error: `${CO_AGENT_REPORT_SCHEMA_ENV} is not a supported schema: ${issues.join("; ")}`,
    };
  }
  return { ok: true, mode: "typed", schema: parsed as CoAgentReportSchemaNode };
}

export function coAgentReportDataIssues(schema: unknown, data: unknown): string[] {
  if (!isPlainJsonObject(schema)) return ["reportSchema is not a JSON Schema object"];
  return boundedJsonDataIssues(schema, data, "data");
}

export function coAgentReportDataError(issues: readonly string[]): string {
  const lines = issues.map((issue) => `- ${issue}`).join("\n");
  return [
    "workflow_status data does not match this step's reportSchema. Nothing was reported.",
    "Fix every path below, then call workflow_status again:",
    lines,
  ].join("\n");
}

export function coAgentReportDataMissingError(schema: CoAgentReportSchemaNode): string {
  const required = schema.required ?? [];
  const lines =
    required.length === 0
      ? [
          "the schema declares no required fields, so any object is accepted but an object is still required",
        ]
      : required.map((name) => `- data.${name}: required property is missing`);
  return [
    "workflow_status data is required for a completed report but was not provided. Nothing was reported.",
    "Fix every path below, then call workflow_status again:",
    ...lines,
  ].join("\n");
}

const CO_AGENT_PLACEHOLDER_TERMINAL_MESSAGES: ReadonlySet<string> = new Set([
  "placeholder",
  "todo",
  "tbd",
  "n/a",
  "test",
  "fixme",
  "xxx",
  "message",
]);

export function normalizeCoAgentTerminalMessage(message: string): string {
  const collapsed = message.trim().toLowerCase().replace(/\s+/gu, " ");
  let unwrapped = collapsed;
  if (collapsed.length >= 2 && collapsed.startsWith("<") && collapsed.endsWith(">")) {
    unwrapped = collapsed.slice(1, -1);
  } else {
    for (const quote of ['"', "'"]) {
      if (collapsed.length >= 2 && collapsed.startsWith(quote) && collapsed.endsWith(quote)) {
        unwrapped = collapsed.slice(1, -1);
        break;
      }
    }
  }
  return unwrapped.replace(/\s+/gu, " ").trim();
}

export function coAgentTerminalMessageIsPlaceholder(message: string): boolean {
  const normalized = normalizeCoAgentTerminalMessage(message);
  return normalized.length === 0 || CO_AGENT_PLACEHOLDER_TERMINAL_MESSAGES.has(normalized);
}

export function coAgentPlaceholderTerminalMessageError(state: string): string {
  return [
    `workflow_status state "${state}" message is an obvious placeholder, not an outcome description. Nothing was reported.`,
    "Describe what actually happened, then call workflow_status again in the same turn.",
  ].join("\n");
}

export function coAgentFailedResultDataError(): string {
  return [
    'workflow_status state "failed" cannot carry data that satisfies this step\'s result contract. Nothing was reported.',
    'Resend as state "completed" with the same data, or resend state "failed" with a real failure message and no result payload. Then call workflow_status again in the same turn.',
  ].join("\n");
}
