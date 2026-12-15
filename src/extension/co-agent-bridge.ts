/**
 * Child-side workflow bridge extension.
 *
 * A co-agent worker reports its lifecycle to the workflow runner through the
 * `workflow_status` tool. The transport is the pi-co-agent durable inbox: the
 * tool validates the report at the source, then sends it to the parent the
 * spawn record names — a terminal address or an external participant key such
 * as `pi-workflows-run-<runId>`.
 *
 * This extension is loaded explicitly into the child (`extensions: [path]`), so
 * it stays self-contained: no status file, no pointer file, no wrapper script,
 * and no workflow-runtime import. The only shared code is the Pi-independent
 * report contract in `src/workflows/types.ts` and the pure JSON Schema subset
 * validator in `src/workflows/co-agent/report-schema.ts`. Neither imports Pi,
 * TypeBox, or any transport, so a managed install can load them here.
 *
 * It is also never registered in the origin session: `workflow_status` has no
 * meaning outside a spawned worker, and a duplicate registration would let the
 * parent "report" to itself.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  getSelfSpawnRecordWithRetry,
  messageCoAgentParent,
  sendCoAgentMessage,
} from "@hacooke/pi-co-agent";
import { Type } from "typebox";
import { canonicalJson } from "../state/json.js";
import {
  coAgentMessageOnlyDataError,
  coAgentMissingReportSchemaDataError,
} from "../workflows/co-agent/report-contract.js";
import {
  CO_AGENT_REPORT_SCHEMA_ENV,
  coAgentFailedResultDataError,
  coAgentPlaceholderTerminalMessageError,
  coAgentReportDataError,
  coAgentReportDataIssues,
  coAgentReportDataMissingError,
  coAgentTerminalMessageIsPlaceholder,
  readCoAgentReportSchemaEnv,
} from "../workflows/co-agent/report-schema.js";
import {
  CO_AGENT_SESSION_DIR_ENV,
  coAgentSessionIdentityBody,
} from "../workflows/co-agent/session.js";
import {
  CO_AGENT_COMMS_TOOLS,
  CO_AGENT_REPORT_DATA_MAX_BYTES,
  CO_AGENT_REPORT_MESSAGE_MAX_BYTES,
  CO_AGENT_REPORT_SCHEMA,
  CO_AGENT_REPORT_STATES,
  isCoAgentTerminalReportState,
  type CoAgentReport,
  type CoAgentReportMessageType,
} from "../workflows/types.js";
import { createCoAgentCapture } from "./co-agent-capture.js";

/** Model-facing tool name. Also listed in `CO_AGENT_COMMS_TOOLS`. */
export const WORKFLOW_STATUS_TOOL_NAME = CO_AGENT_COMMS_TOOLS[0];

/**
 * Validation outcome. The bridge owns the source-side checks so a malformed
 * report never reaches the runner; the runner validates again and never trusts
 * the child for shape or size.
 */
export type CoAgentReportValidation =
  | { ok: true; report: CoAgentReport; messageType: CoAgentReportMessageType }
  | { ok: false; error: string };

/**
 * Validate one `workflow_status` call and build the wire report.
 *
 * Checks: known state, string message, bounded message size, non-empty and
 * non-placeholder message for terminal states, plain JSON `data`, and bounded
 * `data` size. A message that trims to empty is omitted, because the durable
 * store rejects an empty message for every state: the bridge must never accept
 * a report the runner cannot record.
 */
export function buildCoAgentReport(input: unknown): CoAgentReportValidation {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return invalid("workflow_status needs an object with a state.");
  }
  const fields = input as Record<string, unknown>;
  const state = fields.state;
  if (!isCoAgentReportState(state)) {
    return invalid(
      `Unknown workflow_status state ${describeValue(state)}. Use one of: ${CO_AGENT_REPORT_STATES.join(", ")}.`,
    );
  }
  const message = fields.message;
  if (message !== undefined && typeof message !== "string") {
    return invalid("workflow_status message must be a string.");
  }
  if (message !== undefined) {
    const bytes = utf8Length(message);
    if (bytes > CO_AGENT_REPORT_MESSAGE_MAX_BYTES) {
      return invalid(
        `workflow_status message is ${bytes} bytes; the limit is ${CO_AGENT_REPORT_MESSAGE_MAX_BYTES}. Summarise it.`,
      );
    }
  }
  const data = normalizeCoAgentReportData(fields.data);
  if (data !== undefined) {
    const size = jsonByteLength(data);
    if (size === undefined) {
      return invalid("workflow_status data must be plain JSON (no functions, BigInt, or cycles).");
    }
    if (size > CO_AGENT_REPORT_DATA_MAX_BYTES) {
      return invalid(
        `workflow_status data is ${size} bytes; the limit is ${CO_AGENT_REPORT_DATA_MAX_BYTES}. Send a summary instead.`,
      );
    }
  }
  const dataField = data === undefined ? {} : { data };
  if (isCoAgentTerminalReportState(state)) {
    if (message === undefined || message.trim().length === 0) {
      return invalid(
        `workflow_status state "${state}" needs a non-empty message describing the outcome.`,
      );
    }
    if (coAgentTerminalMessageIsPlaceholder(message)) {
      return invalid(coAgentPlaceholderTerminalMessageError(state));
    }
    const report: CoAgentReport = {
      schema: CO_AGENT_REPORT_SCHEMA,
      state,
      message,
      ...dataField,
    };
    return { ok: true, report, messageType: "report" };
  }
  const progressMessage = message === undefined || message.trim().length === 0 ? {} : { message };
  const report: CoAgentReport = {
    schema: CO_AGENT_REPORT_SCHEMA,
    state,
    ...progressMessage,
    ...dataField,
  };
  return { ok: true, report, messageType: "steer" };
}

/** Bounded retry attempts for one identity report. */
const CO_AGENT_SESSION_IDENTITY_ATTEMPTS = 3;

/** Delay between attempts, long enough for a sibling extension to initialise. */
const CO_AGENT_SESSION_IDENTITY_RETRY_MS = 100;

/**
 * Report the session identity, retrying only the failures another attempt can
 * fix. A worker sends at most this many identity messages, and every duplicate
 * is idempotent at the attempt row.
 */
export async function reportCoAgentSessionIdentityWithRetry(
  ctx: CoAgentSessionIdentitySource,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<CoAgentSessionIdentityOutcome> {
  let outcome = await reportCoAgentSessionIdentity(ctx, env);
  for (let attempt = 1; attempt < CO_AGENT_SESSION_IDENTITY_ATTEMPTS; attempt += 1) {
    if (outcome.status !== "failed" || !outcome.retryable) return outcome;
    await new Promise((resolve) => setTimeout(resolve, CO_AGENT_SESSION_IDENTITY_RETRY_MS));
    outcome = await reportCoAgentSessionIdentity(ctx, env);
  }
  return outcome;
}

/**
 * Model-facing text of the registered tool, derived from the step's report
 * contract. A message-only or undeclared step rejects `data` in every state, so
 * the tool must not advertise a structured result that it will refuse. The
 * runner serialises that contract into this process environment before the
 * worker starts, so one registration reads the one mode it runs under.
 */
export function workflowStatusToolText(
  env: Readonly<Record<string, string | undefined>> = process.env,
): { description: string; dataDescription: string } {
  const read = readCoAgentReportSchemaEnv(env[CO_AGENT_REPORT_SCHEMA_ENV]);
  const lines = [
    "Report this workflow step's state to the parent workflow runner.",
    "Use it for progress (`working`, `blocked`, `paused`) and for the final outcome (`completed`, `failed`, `cancelled`, `aborted`).",
  ];
  if (read.ok && read.mode === "typed") {
    lines.push(
      "Terminal states need a non-empty message; pass structured results as `data`.",
      "Invalid `data` is rejected before it is sent, with every failing path named so you can retry.",
    );
  } else if (read.ok && read.mode === "message-only") {
    lines.push(
      "Terminal states need a non-empty message. This step declares a message-only report, so any `data` field is rejected.",
    );
  } else if (read.ok) {
    lines.push(
      "Terminal states need a non-empty message. This step declares no report data contract, so any `data` field is rejected.",
    );
  } else {
    // A present but unreadable contract is not the same as no contract: nothing
    // this tool sends is accepted until the node's schema is fixed.
    lines.push(
      `No report is accepted: this step's report contract could not be read (${read.error}), so the node's schema needs fixing before any report can be sent.`,
    );
  }
  lines.push(
    "The final report is the only completion signal: finishing your turn without a terminal report leaves the workflow waiting.",
  );
  return {
    description: lines.join(" "),
    dataDescription:
      read.ok && read.mode === "typed"
        ? `Structured result for the node validator (plain JSON, max ${CO_AGENT_REPORT_DATA_MAX_BYTES} bytes)`
        : read.ok
          ? "Not accepted: this step declares no typed report data contract"
          : "Not accepted: this step's report schema could not be read",
  };
}

/**
 * Session facts a worker reports once its Pi session exists (HCO-99).
 *
 * Only the fields the bridge reads are named, so a test can supply a minimal
 * session manager and the runtime never depends on Pi types here.
 */
export type CoAgentSessionIdentitySource = {
  sessionManager: {
    getSessionId(): string;
    getSessionFile(): string | undefined;
    getSessionDir?(): string;
  };
};

/** One identity report attempt, as the worker observed it. */
export type CoAgentSessionIdentityOutcome =
  | { status: "skipped"; reason: string }
  | {
      status: "failed";
      reason: string;
      /** Another attempt may succeed, e.g. while the transport API initialises. */
      retryable: boolean;
    }
  | { status: "reported"; parentKey: string; sessionId: string };

/**
 * Report this worker's Pi session id, directory, and file to the workflow
 * runner over the durable inbox.
 *
 * The report is a `control` message carrying `pi-workflows.co-agent-session-identity.v1`,
 * so it is not a report and cannot complete the node. The spawn's `parentKey` is
 * the run's participant inbox; a worker spawned by a plain terminal has none,
 * and a node spawned outside this runtime sends no session directory. Both cases
 * skip the report instead of failing the turn: identity capture is additive, and
 * the launch row already holds the deterministic session id and directory.
 *
 * It never throws. A transport or spawn-record failure is returned as `failed`
 * so a caller can log it, because a missing identity report must not break the
 * worker's real work.
 */
export async function reportCoAgentSessionIdentity(
  ctx: CoAgentSessionIdentitySource,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<CoAgentSessionIdentityOutcome> {
  const configuredDir = env[CO_AGENT_SESSION_DIR_ENV]?.trim();
  if (configuredDir === undefined || configuredDir.length === 0) {
    return {
      status: "skipped",
      reason: `this worker was not spawned with ${CO_AGENT_SESSION_DIR_ENV}, so the workflow did not claim its Pi session`,
    };
  }
  let spawned: Awaited<ReturnType<typeof getSelfSpawnRecordWithRetry>>;
  try {
    spawned = await getSelfSpawnRecordWithRetry();
  } catch (error) {
    return {
      status: "failed",
      // The one bounded retry the caller makes covers the load-order race with
      // the transport extension's own initialisation.
      retryable: true,
      reason: `the co-agent spawn record could not be read: ${describeError(error)}`,
    };
  }
  if (spawned === undefined) {
    return {
      status: "skipped",
      reason:
        "this terminal has no co-agent spawn record, so no workflow runner is waiting for its identity",
    };
  }
  const parentKey = spawned.meta.parentKey;
  if (parentKey === undefined || parentKey.length === 0) {
    return {
      status: "skipped",
      reason: "the co-agent spawn record names no participant parent inbox",
    };
  }
  const sessionId = ctx.sessionManager.getSessionId();
  const sessionDir = ctx.sessionManager.getSessionDir?.() ?? configuredDir;
  const sessionFile = ctx.sessionManager.getSessionFile();
  let body: string;
  try {
    body = coAgentSessionIdentityBody({
      sessionId,
      sessionDir,
      ...(sessionFile === undefined ? {} : { sessionFile }),
    });
  } catch (error) {
    return { status: "failed", retryable: false, reason: describeError(error) };
  }
  try {
    const sent = await sendCoAgentMessage({
      toKey: parentKey,
      from: spawned.key,
      fromKey: spawned.key,
      type: "control",
      body,
      taskId: spawned.key,
    });
    if (!sent.ok) return { status: "failed", retryable: false, reason: sent.error };
  } catch (error) {
    return {
      status: "failed",
      retryable: false,
      reason: `the co-agent transport threw: ${describeError(error)}`,
    };
  }
  return { status: "reported", parentKey, sessionId };
}

/**
 * Register the `workflow_status` tool. Pi calls a default-exported extension
 * function once per session.
 */
export default function coAgentWorkflowBridge(pi: ExtensionAPI): void {
  const capture = createCoAgentCapture(pi);
  const text = workflowStatusToolText();
  // Identity first: this runs on every session start, including a resumed
  // child session, so the runner learns the exact file the worker writes.
  pi.on("session_start", (_event, ctx) => {
    // Deferred one task: `pi-co-agent` initialises its API from its own
    // session_start handler, and extension load order is not ours to assume.
    // Identity capture is additive, so a failure is never surfaced to the
    // worker; `reportCoAgentSessionIdentity` returns the outcome instead.
    setTimeout(() => {
      void reportCoAgentSessionIdentityWithRetry(ctx);
    }, 0);
  });
  pi.registerTool({
    name: WORKFLOW_STATUS_TOOL_NAME,
    label: "Workflow Status",
    description: text.description,
    parameters: Type.Object({
      // A plain string enum, not a union of literals: strict OpenAI-compatible
      // providers reject a property-level `anyOf` of `const` strings.
      state: Type.String({
        enum: [...CO_AGENT_REPORT_STATES],
        description:
          "working/blocked/paused publish progress; completed/failed/cancelled/aborted finish the node",
      }),
      message: Type.Optional(
        Type.String({
          description: `Outcome summary; required for terminal states (max ${CO_AGENT_REPORT_MESSAGE_MAX_BYTES} bytes)`,
        }),
      ),
      data: Type.Optional(
        Type.Unknown({
          description: text.dataDescription,
        }),
      ),
    }),
    async execute(_toolCallId, params) {
      const validation = buildCoAgentReport(params);
      if (!validation.ok) return failure(validation.error);
      const contract = checkReportSchema(validation.report);
      if (contract !== undefined) return failure(contract);
      const spawnRecord = await readSpawnRecord();
      if (!spawnRecord.ok) return failure(spawnRecord.error);
      if (spawnRecord.value === undefined) {
        return failure(
          "workflow_status needs a co-agent spawn record: only a workflow-spawned worker can report. Without a report the workflow keeps waiting.",
        );
      }
      const { key: taskId, meta } = spawnRecord.value;
      const parent = meta.parentKey ?? meta.parent;
      if (parent === undefined) {
        return failure(
          "workflow_status found a spawn record with no parent, so the report has nowhere to go.",
        );
      }
      // Flush settled child capture before the terminal report gets to the
      // runner, so the runner sees the finished turn before it closes the worker.
      capture.flush();
      const sent = await sendReport({
        prompt: canonicalJson(validation.report),
        type: validation.messageType,
        taskId,
      });
      if (!sent.ok) {
        return failure(
          `workflow_status could not deliver the "${validation.report.state}" report to ${parent}: ${sent.error}`,
        );
      }
      const delivery =
        sent.value === "inbox"
          ? "durably via the parent inbox"
          : "directly into the parent terminal";
      return {
        content: [
          {
            type: "text",
            text: `Reported "${validation.report.state}" to ${parent} (${delivery}).`,
          },
        ],
        details: undefined,
      };
    },
  });
}

type ToolResult<T> = { ok: true; value: T } | { ok: false; error: string };

/**
 * Enforce the node's serialisable report contract at the source.
 *
 * The runner serialises the node's report contract into this process environment
 * as one bounded JSON value. A typed schema rejects data that breaks it before a
 * completed report is sent. The message-only sentinel rejects any `data`, and an
 * absent value fails closed: a node without a declaration is invalid, so the
 * bridge must not accept data the runner would reject.
 *
 * The typed check covers the `completed` report's `data` and refuses a `failed`
 * report whose present `data` satisfies the schema, because a result payload
 * contradicts a failed state. Progress payloads are not checked: progress
 * updates describe the work in flight, while the schema describes the final
 * structured result. A message-only opt-out rejects `data` in every state,
 * because the node accepts no structured payload at all.
 *
 * An environment value that cannot be read is an error, never a silent pass: the
 * worker would otherwise believe its data was checked when the runner is about
 * to reject it.
 *
 * @returns the tool error text, or `undefined` when the report may be sent.
 */
export function checkReportSchema(
  report: CoAgentReport,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  const read = readCoAgentReportSchemaEnv(env[CO_AGENT_REPORT_SCHEMA_ENV]);
  if (!read.ok) {
    return `workflow_status cannot check this step's report schema: ${read.error}. Nothing was reported; the node contract needs fixing.`;
  }
  if (read.mode === "message-only") {
    return report.data === undefined ? undefined : coAgentMessageOnlyDataError();
  }
  if (read.mode === "undeclared") {
    return report.data === undefined ? undefined : coAgentMissingReportSchemaDataError();
  }
  if (report.state === "failed" && report.data !== undefined) {
    const issues = coAgentReportDataIssues(read.schema, report.data);
    return issues.length === 0 ? coAgentFailedResultDataError() : undefined;
  }
  if (report.state !== "completed") return undefined;
  if (report.data === undefined) return coAgentReportDataMissingError(read.schema);
  const issues = coAgentReportDataIssues(read.schema, report.data);
  if (issues.length === 0) return undefined;
  return coAgentReportDataError(issues);
}

/** Delivery outcome a successful parent message resolves with. */
type MessageDelivery = Extract<
  Awaited<ReturnType<typeof messageCoAgentParent>>,
  { ok: true }
>["value"];

/** Spawn record lookup, or the user-facing reason the co-agent API failed. */
async function readSpawnRecord(): Promise<
  ToolResult<Awaited<ReturnType<typeof getSelfSpawnRecordWithRetry>>>
> {
  try {
    return { ok: true, value: await getSelfSpawnRecordWithRetry() };
  } catch (error) {
    return {
      ok: false,
      error: `workflow_status could not read the co-agent spawn record: ${describeError(error)}`,
    };
  }
}

/** Send one report to the parent, converting a transport throw into an error. */
async function sendReport(params: {
  prompt: string;
  type: CoAgentReportMessageType;
  taskId: string;
}): Promise<ToolResult<MessageDelivery>> {
  try {
    const sent = await messageCoAgentParent(params);
    return sent.ok ? { ok: true, value: sent.value } : { ok: false, error: sent.error };
  } catch (error) {
    return {
      ok: false,
      error: `the co-agent transport threw: ${describeError(error)}`,
    };
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failure(text: string) {
  return { content: [{ type: "text" as const, text }], details: undefined, isError: true };
}

function invalid(error: string): CoAgentReportValidation {
  return { ok: false, error };
}

/**
 * Normalize the one structured-data shape a weak model gets wrong: a
 * JSON-encoded object or array sent as the `data` string argument instead of
 * as an object value. `data` is a free-form JSON argument, so some models
 * double-encode it; unwrapping that is the same value the model meant.
 *
 * Nothing else is coerced. A string that does not look like JSON, a scalar
 * string, unparseable JSON, or a JSON scalar stays exactly what the worker sent
 * so the node validator still sees the truth and can reject it.
 */
export function normalizeCoAgentReportData(data: unknown): unknown {
  if (typeof data !== "string") return data;
  const trimmed = data.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return data;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === "object" ? parsed : data;
  } catch {
    return data;
  }
}

function isCoAgentReportState(value: unknown): value is CoAgentReport["state"] {
  return typeof value === "string" && (CO_AGENT_REPORT_STATES as readonly string[]).includes(value);
}

/** UTF-8 byte length of a string. */
function utf8Length(value: string): number {
  return Buffer.byteLength(value, "utf8");
}

/** Canonical-JSON byte length, or undefined when `value` is not plain JSON. */
function jsonByteLength(value: unknown): number | undefined {
  try {
    return utf8Length(canonicalJson(value));
  } catch {
    return undefined;
  }
}

function describeValue(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  return typeof value;
}
