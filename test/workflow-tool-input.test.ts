import { describe, expect, it } from "vitest";
import {
  parseWorkflowSubmissionInput,
  parseWorkflowToolInput,
  WorkflowActionSchemas,
  WorkflowSubmissionToolParameters,
  WorkflowToolParameters,
} from "../src/workflows/tool-input.js";

const update = {
  type: "progress",
  key: "items",
  data: { completed: 2, total: 5 },
};

describe("workflow tool input", () => {
  it.each([
    { action: "list" },
    { action: "list", offset: 10 },
    { action: "start", workflow: "monitor" },
    { action: "start", workflow: "monitor", input: { task: "check" } },
    { action: "validate", workflow: "monitor" },
    { action: "validate", workflow: "./monitor.workflow.ts", input: { task: "check" } },
    { action: "restart", runId: "run-1", expectedRevision: 4 },
    { action: "change-settings", patch: [] },
    { action: "queue-follow-up", prompt: "later" },
    { action: "remove-follow-up", followUpId: "follow-up-1" },
    { action: "status" },
    { action: "status", runId: "run-1" },
    { action: "pause" },
    { action: "pause", runId: "run-1" },
    { action: "resume" },
    { action: "resume", runId: "run-1" },
    { action: "cancel" },
    { action: "cancel", runId: "run-1" },
    { action: "answer", requestId: "request-1", input: { approved: true } },
    { action: "answer", requestId: "request-1", input: null },
    { action: "update", requestId: "request-1", update },
    { action: "submit", requestId: "request-1", output: { result: "ok" } },
  ])("accepts the exact $action input", (input) => {
    expect(parseWorkflowToolInput(input)).toEqual(input);
  });

  it.each([
    null,
    { action: 1 },
    { action: "unknown" },
    { action: "start" },
    { action: "validate" },
    { action: "validate", workflow: "monitor", runId: "run-1" },
    { action: "restart" },
    { action: "restart", runId: "run-1" },
    { action: "answer" },
    { action: "answer", runId: "run-1", input: true },
    { action: "submit", step: "check", attempt: "try-1", output: null },
    { action: "update", step: "check", attempt: "try-1", update },
    { action: "submit", requestId: "", output: null },
    { action: "change-settings" },
    { action: "queue-follow-up" },
    { action: "remove-follow-up" },
    { action: "update", requestId: "request-1" },
    { action: "submit", requestId: "request-1" },
    { action: "list", workflow: "monitor" },
    {
      action: "update",
      requestId: "request-1",
      update: { type: "progress", key: "items", data: [] },
    },
  ])("rejects invalid action input %#", (input) => {
    expect(() => parseWorkflowToolInput(input)).toThrow("Invalid workflow tool input");
  });

  it("reports integer requirements in plain text", () => {
    expect(() => parseWorkflowToolInput({ action: "list", offset: 1.5 })).toThrow(
      "offset must be an integer",
    );
  });

  it("coerces JSON text parameters into values before validation", () => {
    expect(
      parseWorkflowToolInput({ action: "start", workflow: "monitor", input: '{"task": "check"}' }),
    ).toEqual({ action: "start", workflow: "monitor", input: { task: "check" } });
    expect(
      parseWorkflowToolInput({
        action: "change-settings",
        patch: '[{"op":"add","path":"/a","value":1}]',
      }),
    ).toEqual({
      action: "change-settings",
      patch: [{ op: "add", path: "/a", value: 1 }],
    });
    expect(
      parseWorkflowToolInput({
        action: "submit",
        requestId: "request-1",
        output: '{"result":"ok"}',
      }),
    ).toEqual({ action: "submit", requestId: "request-1", output: { result: "ok" } });
    expect(
      parseWorkflowToolInput({
        action: "update",
        requestId: "request-1",
        update: '{"type":"progress","key":"items","data":{"done":1}}',
      }),
    ).toEqual({
      action: "update",
      requestId: "request-1",
      update: { type: "progress", key: "items", data: { done: 1 } },
    });
  });

  it("unwraps repeated JSON-string encodings of structured fields", () => {
    const object = { task: "check" };
    const once = JSON.stringify(object);
    const twice = JSON.stringify(once);
    expect(parseWorkflowToolInput({ action: "start", workflow: "monitor", input: twice })).toEqual({
      action: "start",
      workflow: "monitor",
      input: object,
    });
    expect(
      parseWorkflowSubmissionInput({ action: "submit", requestId: "request-1", output: twice }),
    ).toEqual({ action: "submit", requestId: "request-1", output: object });
    // An answer that fully unwraps to a value keeps the value.
    expect(
      parseWorkflowToolInput({ action: "answer", requestId: "request-1", input: twice }),
    ).toEqual({
      action: "answer",
      requestId: "request-1",
      input: object,
    });
  });

  it("wraps free-text answer text like the command path", () => {
    expect(
      parseWorkflowToolInput({ action: "answer", requestId: "request-1", input: "approve now" }),
    ).toEqual({ action: "answer", requestId: "request-1", input: { answer: "approve now" } });
    expect(
      parseWorkflowToolInput({ action: "answer", requestId: "request-1", input: "null" }),
    ).toEqual({ action: "answer", requestId: "request-1", input: { answer: "null" } });
  });

  it("keeps literal strings for fields the workflow may receive as text", () => {
    expect(
      parseWorkflowToolInput({ action: "submit", requestId: "request-1", output: "just text" }),
    ).toEqual({ action: "submit", requestId: "request-1", output: "just text" });
    expect(
      parseWorkflowToolInput({ action: "start", workflow: "monitor", input: "{task: check}" }),
    ).toEqual({ action: "start", workflow: "monitor", input: "{task: check}" });
    expect(
      parseWorkflowSubmissionInput({
        action: "submit",
        requestId: "request-1",
        output: "{result:",
      }),
    ).toEqual({ action: "submit", requestId: "request-1", output: "{result:" });
    expect(parseWorkflowToolInput({ action: "start", workflow: "monitor", input: "123" })).toEqual({
      action: "start",
      workflow: "monitor",
      input: "123",
    });
  });

  it("wraps free-text answer text that starts with a quote like the command path", () => {
    // Quoted scalars are free text, not transport-encoded JSON: the command
    // path treats them as answer text, and quoting must not change the result.
    expect(
      parseWorkflowToolInput({
        action: "answer",
        requestId: "request-1",
        input: '"quoted" text',
      }),
    ).toEqual({
      action: "answer",
      requestId: "request-1",
      input: { answer: '"quoted" text' },
    });
    expect(
      parseWorkflowToolInput({ action: "answer", requestId: "request-1", input: '"hello"' }),
    ).toEqual({
      action: "answer",
      requestId: "request-1",
      input: { answer: '"hello"' },
    });
    // A quoted JSON text that does unwrap to an object is still a structured answer.
    expect(
      parseWorkflowToolInput({
        action: "answer",
        requestId: "request-1",
        input: JSON.stringify(JSON.stringify({ choice: "approve" })),
      }),
    ).toEqual({
      action: "answer",
      requestId: "request-1",
      input: { choice: "approve" },
    });
  });

  it("keeps quoted scalars literal on other structured fields", () => {
    expect(
      parseWorkflowToolInput({ action: "start", workflow: "monitor", input: '"plain"' }),
    ).toEqual({ action: "start", workflow: "monitor", input: '"plain"' });
    expect(
      parseWorkflowToolInput({
        action: "start",
        workflow: "monitor",
        input: JSON.stringify(JSON.stringify({ task: "check" })),
      }),
    ).toEqual({ action: "start", workflow: "monitor", input: { task: "check" } });
  });

  it("unwraps a transport-encoded JSON-text input on validate", () => {
    // The validate action declares the same structured field as start, so a
    // transport that sends `input` as JSON text validates the real shape.
    expect(
      parseWorkflowToolInput({
        action: "validate",
        workflow: "./mine.workflow.ts",
        input: JSON.stringify({ task: "check" }),
      }),
    ).toEqual({
      action: "validate",
      workflow: "./mine.workflow.ts",
      input: { task: "check" },
    });
  });

  it("keeps object parameters unchanged", () => {
    expect(
      parseWorkflowToolInput({ action: "start", workflow: "monitor", input: { task: "check" } }),
    ).toEqual({ action: "start", workflow: "monitor", input: { task: "check" } });
  });

  it("keeps the RPC bridge limited to update and submit", () => {
    expect(
      parseWorkflowSubmissionInput({ action: "update", requestId: "request-1", update }),
    ).toEqual({ action: "update", requestId: "request-1", update });
    expect(
      parseWorkflowSubmissionInput({
        action: "submit",
        requestId: "request-1",
        output: null,
      }),
    ).toEqual({ action: "submit", requestId: "request-1", output: null });
    expect(() => parseWorkflowSubmissionInput({ action: "start", workflow: "monitor" })).toThrow(
      "Invalid workflow submission tool input",
    );
  });

  it("describes start/validate requirements and explicit recovery intent", () => {
    const description = (action: keyof typeof WorkflowActionSchemas, field: string): string => {
      const properties = WorkflowActionSchemas[action].properties as unknown as Record<
        string,
        { description?: string }
      >;
      return properties[field]?.description ?? "";
    };
    expect(description("start", "workflow")).toContain("required for start and validate");
    expect(description("validate", "workflow")).toContain("required for start and validate");
    expect(description("start", "recovery")).toContain("same workflow chain");
    expect(description("start", "recovery")).toContain("independent root run");
    expect(description("restart", "expectedRevision")).toContain("explicitly requests a fresh run");
    expect(description("restart", "expectedRevision")).toContain("safe recovery");
    expect(description("restart", "expectedRevision")).toContain("existing user permission");
  });

  it("publishes provider-compatible object roots", () => {
    expect(WorkflowToolParameters).toMatchObject({
      type: "object",
      required: ["action"],
      properties: {
        action: {
          enum: [
            "list",
            "start",
            "validate",
            "restart",
            "change-settings",
            "queue-follow-up",
            "remove-follow-up",
            "status",
            "pause",
            "resume",
            "cancel",
            "answer",
            "update",
            "submit",
          ],
        },
      },
    });
    expect(WorkflowToolParameters).not.toHaveProperty("anyOf");
    expect(Object.keys(WorkflowToolParameters.properties).sort()).toEqual([
      "action",
      "expectedChangeNumber",
      "expectedRevision",
      "followUpId",
      "input",
      "offset",
      "output",
      "patch",
      "prompt",
      "recovery",
      "requestId",
      "runId",
      "scopeId",
      "update",
      "workflow",
    ]);

    expect(WorkflowSubmissionToolParameters).toMatchObject({
      type: "object",
      required: ["action"],
      properties: { action: { enum: ["update", "submit"] } },
    });
    expect(WorkflowSubmissionToolParameters).not.toHaveProperty("anyOf");
    expect(Object.keys(WorkflowSubmissionToolParameters.properties).sort()).toEqual([
      "action",
      "output",
      "requestId",
      "update",
    ]);
  });
});
