import { describe, expect, it } from "vitest";
import {
  coAgentProgressStatus,
  parseCoAgentReport,
  parseCoAgentReportBody,
} from "../src/workflows/co-agent/report.js";
import {
  CO_AGENT_REPORT_DATA_MAX_BYTES,
  CO_AGENT_REPORT_MESSAGE_MAX_BYTES,
  CO_AGENT_REPORT_SCHEMA,
  type CoAgentNonTerminalReportState,
} from "../src/workflows/types.js";

function body(value: unknown): string {
  return JSON.stringify(value);
}

function reportBody(fields: Record<string, unknown>): string {
  return body({ schema: CO_AGENT_REPORT_SCHEMA, ...fields });
}

describe("parseCoAgentReport", () => {
  it("accepts every terminal state with a message and data", () => {
    for (const state of ["completed", "failed", "cancelled", "aborted"] as const) {
      const parsed = parseCoAgentReport(
        reportBody({ state, message: "done", data: { files: ["a.ts"], attempts: 2 } }),
      );
      expect(parsed).toEqual({
        ok: true,
        kind: "terminal",
        report: {
          schema: CO_AGENT_REPORT_SCHEMA,
          state,
          message: "done",
          data: { attempts: 2, files: ["a.ts"] },
        },
      });
    }
  });

  it("accepts every progress state without a message", () => {
    for (const state of ["working", "blocked", "paused"] as const) {
      const parsed = parseCoAgentReport(reportBody({ state }));
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;
      expect(parsed.kind).toBe("progress");
      expect(parsed.report.state).toBe(state);
      expect(parsed.report.message).toBeUndefined();
      expect(parsed.report.data).toBeUndefined();
    }
  });

  it("keeps a progress message and drops undefined data", () => {
    const parsed = parseCoAgentReport(reportBody({ state: "blocked", message: "need input" }));
    expect(parsed).toEqual({
      ok: true,
      kind: "progress",
      report: { schema: CO_AGENT_REPORT_SCHEMA, state: "blocked", message: "need input" },
    });
  });

  it("rejects malformed JSON", () => {
    expect(parseCoAgentReport("not json")).toMatchObject({
      ok: false,
      reason: "malformed-json",
    });
  });

  it("rejects a non-object body", () => {
    expect(parseCoAgentReport("[1,2]")).toMatchObject({ ok: false, reason: "not-an-object" });
    expect(parseCoAgentReport("null")).toMatchObject({ ok: false, reason: "not-an-object" });
    expect(parseCoAgentReport('"completed"')).toMatchObject({
      ok: false,
      reason: "not-an-object",
    });
  });

  it("rejects unknown fields", () => {
    expect(
      parseCoAgentReport(reportBody({ state: "completed", message: "done", extra: true })),
    ).toMatchObject({ ok: false, reason: "unknown-field" });
  });

  it("rejects a foreign or missing schema id", () => {
    expect(
      parseCoAgentReport(body({ schema: "pi-workflows.co-agent-report.v2", state: "working" })),
    ).toMatchObject({ ok: false, reason: "unknown-schema" });
    expect(parseCoAgentReport(body({ state: "working" }))).toMatchObject({
      ok: false,
      reason: "unknown-schema",
    });
  });

  it("rejects unknown or missing states", () => {
    expect(parseCoAgentReport(reportBody({ state: "done" }))).toMatchObject({
      ok: false,
      reason: "unknown-state",
    });
    expect(parseCoAgentReport(reportBody({}))).toMatchObject({
      ok: false,
      reason: "unknown-state",
    });
  });

  it("rejects a terminal report without terminal text", () => {
    expect(parseCoAgentReport(reportBody({ state: "completed" }))).toMatchObject({
      ok: false,
      reason: "invalid-message",
    });
    expect(parseCoAgentReport(reportBody({ state: "failed", message: "   " }))).toMatchObject({
      ok: false,
      reason: "invalid-message",
    });
  });

  it("rejects a non-string message", () => {
    expect(parseCoAgentReport(reportBody({ state: "working", message: 42 }))).toMatchObject({
      ok: false,
      reason: "invalid-message",
    });
  });

  it("bounds the message at 4 KiB", () => {
    const atLimit = "a".repeat(CO_AGENT_REPORT_MESSAGE_MAX_BYTES);
    expect(parseCoAgentReport(reportBody({ state: "completed", message: atLimit })).ok).toBe(true);
    const overLimit = "a".repeat(CO_AGENT_REPORT_MESSAGE_MAX_BYTES + 1);
    expect(
      parseCoAgentReport(reportBody({ state: "completed", message: overLimit })),
    ).toMatchObject({ ok: false, reason: "message-too-large" });
  });

  it("bounds the message in UTF-8 bytes, not characters", () => {
    // 2 000 emoji are 2 000 characters but 8 000 bytes: a String.length check
    // would accept them, and the store would then reject the report.
    expect(
      parseCoAgentReport(reportBody({ state: "completed", message: "😀".repeat(2_000) })),
    ).toMatchObject({ ok: false, reason: "message-too-large" });
    expect(
      parseCoAgentReport(reportBody({ state: "completed", message: "😀".repeat(1_000) })).ok,
    ).toBe(true);
  });

  it("bounds data JSON at 64 KiB", () => {
    // canonical JSON of `{ payload: "<n chars>" }` is n + 14 bytes.
    const exact = "a".repeat(CO_AGENT_REPORT_DATA_MAX_BYTES - 14);
    expect(
      parseCoAgentReport(
        reportBody({ state: "completed", message: "ok", data: { payload: exact } }),
      ).ok,
    ).toBe(true);
    const overLimit = "a".repeat(CO_AGENT_REPORT_DATA_MAX_BYTES - 13);
    expect(
      parseCoAgentReport(
        reportBody({ state: "completed", message: "ok", data: { payload: overLimit } }),
      ),
    ).toMatchObject({ ok: false, reason: "data-too-large" });
  });

  it("rejects data that is not finite JSON", () => {
    // JSON.parse turns an overflowing literal into Infinity, which canonical
    // JSON cannot store: the realistic invalid-data path for an inbox body.
    const value = `{"schema":"${CO_AGENT_REPORT_SCHEMA}","state":"working","data":{"big":1e400}}`;
    expect(parseCoAgentReport(value)).toMatchObject({ ok: false, reason: "invalid-data" });
  });
});

describe("parseCoAgentReportBody", () => {
  it("accepts a plain-text report as a completed terminal report", () => {
    expect(parseCoAgentReportBody("report", "  All checks passed; see notes.\n")).toEqual({
      ok: true,
      kind: "terminal",
      report: {
        schema: CO_AGENT_REPORT_SCHEMA,
        state: "completed",
        message: "All checks passed; see notes.",
      },
    });
  });

  it("rejects a plain-text steer instead of publishing working progress", () => {
    // Generic chat is not a report: mapping it to `working` would flip a
    // blocked/paused worker back to running and cost an update per message.
    expect(parseCoAgentReportBody("steer", " still reading files ")).toMatchObject({
      ok: false,
      reason: "unsupported-text",
    });
    expect(parseCoAgentReportBody("steer", "   \n")).toMatchObject({
      ok: false,
      reason: "unsupported-text",
    });
  });

  it("still accepts a schema steer as progress", () => {
    expect(
      parseCoAgentReportBody("steer", reportBody({ state: "blocked", message: "need input" })),
    ).toEqual({
      ok: true,
      kind: "progress",
      report: { schema: CO_AGENT_REPORT_SCHEMA, state: "blocked", message: "need input" },
    });
  });

  it("prefers the schema report over the text fallback", () => {
    const parsed = parseCoAgentReportBody(
      "report",
      reportBody({ state: "failed", message: "broken", data: { code: 1 } }),
    );
    expect(parsed).toMatchObject({
      ok: true,
      kind: "terminal",
      report: { state: "failed", message: "broken", data: { code: 1 } },
    });
  });

  it("rejects an empty plain-text report", () => {
    expect(parseCoAgentReportBody("report", "   \n\t ")).toMatchObject({
      ok: false,
      reason: "invalid-message",
    });
  });

  it("rejects an oversized plain-text body instead of truncating it", () => {
    const text = "a".repeat(CO_AGENT_REPORT_MESSAGE_MAX_BYTES + 1);
    expect(parseCoAgentReportBody("report", text)).toMatchObject({
      ok: false,
      reason: "message-too-large",
    });
    // A plain-text steer never reaches the size check: it is not a report.
    expect(parseCoAgentReportBody("steer", text)).toMatchObject({
      ok: false,
      reason: "unsupported-text",
    });
    // The bound is bytes: 2 000 emoji are 8 000 UTF-8 bytes.
    expect(parseCoAgentReportBody("report", "😀".repeat(2_000))).toMatchObject({
      ok: false,
      reason: "message-too-large",
    });
  });

  it("rejects a JSON-looking body instead of degrading it to text", () => {
    // A truncated schema report is a broken report, not a final text report.
    const truncated = `{"schema":"${CO_AGENT_REPORT_SCHEMA}","state":"completed","messag`;
    expect(parseCoAgentReportBody("report", truncated)).toMatchObject({
      ok: false,
      reason: "malformed-json",
    });
    expect(
      parseCoAgentReportBody("report", reportBody({ state: "completed", extra: true })),
    ).toMatchObject({ ok: false, reason: "unknown-field" });
    expect(parseCoAgentReportBody("steer", "[1,2]")).toMatchObject({
      ok: false,
      reason: "not-an-object",
    });
  });
});

describe("coAgentProgressStatus", () => {
  it("projects each non-terminal state", () => {
    const expected: Record<CoAgentNonTerminalReportState, string> = {
      working: "running",
      blocked: "blocked",
      paused: "waiting",
    };
    for (const [state, status] of Object.entries(expected)) {
      expect(coAgentProgressStatus(state as CoAgentNonTerminalReportState)).toBe(status);
    }
  });
});
