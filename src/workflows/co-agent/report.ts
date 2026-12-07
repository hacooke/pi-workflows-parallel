import { canonicalJson, parseJson, type JsonValue } from "../../state/json.js";
import { CO_AGENT_REPORT_DATA_MAX_BYTES, CO_AGENT_REPORT_MESSAGE_MAX_BYTES } from "../store.js";
import {
  CO_AGENT_REPORT_SCHEMA,
  CO_AGENT_REPORT_STATES,
  isCoAgentTerminalReportState,
  type CoAgentNonTerminalReportState,
  type CoAgentProgressReport,
  type CoAgentReportState,
  type CoAgentTerminalReport,
} from "../types.js";

/**
 * Parser for the worker→workflow report channel (`pi-workflows.co-agent-report.v1`).
 *
 * The wire body is untrusted JSON written by a worker, so every field is
 * re-validated here: the engine never trusts the child for size or shape. A
 * valid report is exactly a HCO-66 report with JSON `data`, so downstream
 * commits can use the store's report primitives without a second cast.
 */

/** Top-level fields the report schema allows. */
export const CO_AGENT_REPORT_FIELDS = ["schema", "state", "message", "data"] as const;

/** Why a body was rejected. Stable values; the text is diagnostic only. */
export type CoAgentReportRejectReason =
  | "malformed-json"
  | "not-an-object"
  | "unknown-field"
  | "unknown-schema"
  | "unknown-state"
  | "invalid-message"
  | "message-too-large"
  | "invalid-data"
  | "data-too-large";

/** A progress report whose `data` is known-valid JSON. */
export type ParsedCoAgentProgressReport = Omit<CoAgentProgressReport, "data"> & {
  data?: JsonValue;
};

/** A terminal report whose `data` is known-valid JSON. */
export type ParsedCoAgentTerminalReport = Omit<CoAgentTerminalReport, "data"> & {
  data?: JsonValue;
};

/** The accepted report plus the kind a runner must branch on. */
export type CoAgentReportParseResult =
  | { ok: true; kind: "terminal"; report: ParsedCoAgentTerminalReport }
  | { ok: true; kind: "progress"; report: ParsedCoAgentProgressReport }
  | { ok: false; reason: CoAgentReportRejectReason; error: string };

/** Node status projection of a non-terminal report state. */
export type CoAgentProgressStatus = "running" | "blocked" | "waiting";

/** Parse and validate one inbox message body as a co-agent report. */
export function parseCoAgentReport(body: string): CoAgentReportParseResult {
  let value: unknown;
  try {
    value = JSON.parse(body) as unknown;
  } catch {
    return reject("malformed-json", "Co-agent report body is not valid JSON");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return reject("not-an-object", "Co-agent report body must be a JSON object");
  }
  const record = value as Record<string, unknown>;
  for (const field of Object.keys(record)) {
    if (!(CO_AGENT_REPORT_FIELDS as readonly string[]).includes(field)) {
      return reject("unknown-field", `Co-agent report has unknown field: ${field}`);
    }
  }
  if (record.schema !== CO_AGENT_REPORT_SCHEMA) {
    return reject("unknown-schema", `Co-agent report schema must be ${CO_AGENT_REPORT_SCHEMA}`);
  }
  const state = record.state;
  if (typeof state !== "string" || !isCoAgentReportState(state)) {
    return reject("unknown-state", "Co-agent report state is invalid");
  }

  const message = record.message;
  if (message !== undefined) {
    if (typeof message !== "string") {
      return reject("invalid-message", "Co-agent report message must be a string");
    }
    if (byteLength(message) > CO_AGENT_REPORT_MESSAGE_MAX_BYTES) {
      return reject(
        "message-too-large",
        `Co-agent report message must be at most ${CO_AGENT_REPORT_MESSAGE_MAX_BYTES} bytes`,
      );
    }
  }

  const data = normalizeReportData(record.data);
  if (!data.ok) return reject(data.reason, data.error);

  if (isCoAgentTerminalReportState(state)) {
    if (typeof message !== "string" || message.trim().length === 0) {
      return reject("invalid-message", "Co-agent terminal report requires a non-empty message");
    }
    return {
      ok: true,
      kind: "terminal",
      report: {
        schema: CO_AGENT_REPORT_SCHEMA,
        state,
        message,
        ...(data.data === undefined ? {} : { data: data.data }),
      },
    };
  }
  return {
    ok: true,
    kind: "progress",
    report: {
      schema: CO_AGENT_REPORT_SCHEMA,
      state,
      ...(message === undefined ? {} : { message }),
      ...(data.data === undefined ? {} : { data: data.data }),
    },
  };
}

/** Status projection a progress report publishes to the node. */
export function coAgentProgressStatus(state: CoAgentNonTerminalReportState): CoAgentProgressStatus {
  switch (state) {
    case "working":
      return "running";
    case "blocked":
      return "blocked";
    case "paused":
      return "waiting";
  }
}

function isCoAgentReportState(value: string): value is CoAgentReportState {
  return (CO_AGENT_REPORT_STATES as readonly string[]).includes(value);
}

type ReportDataResult =
  | { ok: true; data?: JsonValue }
  | { ok: false; reason: CoAgentReportRejectReason; error: string };

/** Validate report `data` as bounded JSON; `undefined` means "no data". */
function normalizeReportData(input: unknown): ReportDataResult {
  if (input === undefined) return { ok: true };
  let canonical: string;
  try {
    canonical = canonicalJson(input);
  } catch (error) {
    return {
      ok: false,
      reason: "invalid-data",
      error: `Co-agent report data must be JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (byteLength(canonical) > CO_AGENT_REPORT_DATA_MAX_BYTES) {
    return {
      ok: false,
      reason: "data-too-large",
      error: `Co-agent report data must be at most ${CO_AGENT_REPORT_DATA_MAX_BYTES} bytes`,
    };
  }
  return { ok: true, data: parseJson(canonical) };
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

function reject(
  reason: CoAgentReportRejectReason,
  error: string,
): Extract<CoAgentReportParseResult, { ok: false }> {
  return { ok: false, reason, error };
}
