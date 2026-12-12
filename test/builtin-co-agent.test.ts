import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { builtinWorkflowCatalog } from "../src/builtins/catalog.js";
import coAgentMinimalWorkflow, {
  parseCoAgentMinimalInput,
  parseCoAgentMinimalResult,
} from "../src/builtins/co-agent-minimal.workflow.js";
import { parseCoAgentTaskInput, readCoAgentReport } from "../src/builtins/co-agent-result.js";
import coAgentReviewedWorkflow, {
  parseCoAgentReviewData,
  parseCoAgentReviewedInput,
  parseCoAgentReviewedResult,
} from "../src/builtins/co-agent-reviewed.workflow.js";
import { coAgentReportDataIssues } from "../src/workflows/co-agent/report-schema.js";
import { resolveNext, validateWorkflowDefinition } from "../src/workflows/graph.js";
import {
  CO_AGENT_RESULT_SCHEMA,
  type CoAgentNodeDefinition,
  type CoAgentNodeResult,
  type ComputeNodeDefinition,
  type WorkflowNodeContext,
  type WorkflowNodeResult,
  type WorkflowRunState,
} from "../src/workflows/types.js";
import { makeTempDir } from "./helpers.js";

const root = path.resolve(import.meta.dirname, "..");

function context(overrides: Partial<WorkflowNodeContext> = {}): WorkflowNodeContext {
  return {
    input: undefined,
    outputs: {},
    results: {},
    state: {} as WorkflowRunState,
    signal: new AbortController().signal,
    ...overrides,
  };
}

function report(overrides: Partial<CoAgentNodeResult> = {}): CoAgentNodeResult {
  return {
    schema: CO_AGENT_RESULT_SCHEMA,
    state: "completed",
    message: "Reviewed the build configuration.",
    worker: { backendId: "backend-1", terminalName: "co-agent-1" },
    ...overrides,
  };
}

function nodeResult(overrides: Partial<WorkflowNodeResult> = {}): WorkflowNodeResult {
  return {
    attemptId: "attempt-1",
    nodeId: "work",
    nodeType: "co-agent",
    outcome: "ok",
    startedAt: "2026-12-07T00:00:00.000Z",
    finishedAt: "2026-12-07T00:01:00.000Z",
    durationMs: 60_000,
    ...overrides,
  };
}

describe("built-in co-agent-minimal", () => {
  it("is registered as a discoverable built-in revision", () => {
    expect(builtinWorkflowCatalog.get("co-agent-minimal")).toMatchObject({
      id: "co-agent-minimal",
      revision: "1",
      discoverable: true,
    });
    expect(builtinWorkflowCatalog.get("co-agent-minimal")?.definition).toBe(coAgentMinimalWorkflow);
  });

  it("validates with no skill and no removed contract fields", () => {
    expect(() => validateWorkflowDefinition(coAgentMinimalWorkflow)).not.toThrow();
    const work = coAgentMinimalWorkflow.nodes.work as CoAgentNodeDefinition;
    expect(work.nodeType).toBe("co-agent");
    expect(work.role).toBe("worker");
    expect(work.skills).toBeUndefined();
    expect(work.allowedTools).toBeUndefined();
    expect(work.workerRetention).toBe("on-failure");
    expect(work).not.toHaveProperty("skillPath");
    expect(work).not.toHaveProperty("resultSchema");
    expect(work).not.toHaveProperty("paneRetention");
    expect(work).not.toHaveProperty("blockedRecovery");
  });

  it("resolves the worker directory from the start input and defaults to the run project", async () => {
    const work = coAgentMinimalWorkflow.nodes.work as CoAgentNodeDefinition;
    expect(typeof work.projectCwd).toBe("function");
    const resolve = work.projectCwd as (context: WorkflowNodeContext) => string | Promise<string>;
    const directory = await makeTempDir("co-agent-minimal-resolve");

    expect(await resolve(context({ input: { task: "x", projectCwd: directory } }))).toBe(directory);
    // Omission keeps the run's project directory, which is the owning Pi's cwd.
    expect(await resolve(context({ input: { task: "x" } }))).toBe(process.cwd());
  });

  it("prompts the worker to complete the task and send a terminal report", async () => {
    const work = coAgentMinimalWorkflow.nodes.work as CoAgentNodeDefinition;
    const directory = await makeTempDir("co-agent-minimal-prompt");
    const prompt = await work.prompt(
      context({
        input: { task: "Fix the build in /absolute/path/to/repository.", projectCwd: directory },
      }),
    );
    expect(prompt).toContain("Fix the build in /absolute/path/to/repository.");
    // The worker is told the exact directory it was pointed at, so it does not
    // have to infer the worktree from the task text.
    expect(prompt).toContain(directory);
    expect(prompt).toContain("workflow_status");
    expect(prompt).toContain('state "completed"');
    expect(prompt).toContain('state "failed"');
    expect(prompt).toContain("The workflow completes only on that terminal report");
    expect(prompt).toContain("stopping without a report is not a result");
    expect(prompt).toContain("report data field");
    expect(prompt.toLowerCase()).not.toContain("herdr");
    expect(prompt).not.toMatch(/\bhc\b/u);
  });

  it("finishes with the accepted report state, message, and data", () => {
    const finish = coAgentMinimalWorkflow.nodes.finish as ComputeNodeDefinition;
    const output = finish.run(
      context({ outputs: { work: report({ data: { changed: ["src/build.ts"] } }) } }),
    );
    expect(output).toEqual({
      state: "completed",
      message: "Reviewed the build configuration.",
      data: { changed: ["src/build.ts"] },
    });
    expect(parseCoAgentMinimalResult(output)).toEqual(output);
  });

  it("rejects a missing or malformed co-agent result instead of inventing one", () => {
    const finish = coAgentMinimalWorkflow.nodes.finish as ComputeNodeDefinition;
    expect(() => finish.run(context())).toThrow(/work .* must be an object/u);
    expect(() => finish.run(context({ outputs: { work: report({ message: "" }) } }))).toThrow(
      /message must be a non-empty string/u,
    );
    expect(() => finish.run(context({ outputs: { work: report({ state: "failed" }) } }))).toThrow(
      /must be completed/u,
    );
    expect(() =>
      finish.run(
        context({ outputs: { work: { ...report(), schema: "pi-workflows.co-agent-result.v0" } } }),
      ),
    ).toThrow(/unexpected schema/u);
  });

  it("validates its public input and exit output", async () => {
    const directory = await makeTempDir("co-agent-minimal-input");
    const file = path.join(directory, "file.txt");
    writeFileSync(file, "not a directory");

    expect(parseCoAgentMinimalInput({ task: "  Ship it.  " })).toEqual({ task: "Ship it." });
    expect(parseCoAgentMinimalInput({ task: "Ship it.", projectCwd: directory })).toEqual({
      task: "Ship it.",
      projectCwd: directory,
    });
    expect(() => parseCoAgentMinimalInput({})).toThrow(/task must be a non-empty string/u);
    expect(() => parseCoAgentMinimalInput({ task: "x", projectCwd: "" })).toThrow(
      /projectCwd "" must be a non-empty string/u,
    );
    expect(() => parseCoAgentMinimalInput({ task: "x", projectCwd: "worktree" })).toThrow(
      /projectCwd "worktree" must be an absolute path/u,
    );
    expect(() =>
      parseCoAgentMinimalInput({ task: "x", projectCwd: `${directory}/../elsewhere` }),
    ).toThrow(/must not contain a '\.\.' segment/u);
    expect(() =>
      parseCoAgentMinimalInput({ task: "x", projectCwd: path.join(directory, "missing") }),
    ).toThrow(/does not exist/u);
    expect(() => parseCoAgentMinimalInput({ task: "x", projectCwd: file })).toThrow(
      /is not a directory/u,
    );
    // Any other field is still rejected, not ignored.
    expect(() => parseCoAgentMinimalInput({ task: "x", skill: "/tmp/skill" })).toThrow(
      /does not accept skill/u,
    );
    const validate = coAgentMinimalWorkflow.exits?.completed?.validate;
    if (validate === undefined) throw new Error("co-agent-minimal has no completed exit validator");
    expect(validate({ state: "completed", message: "done", data: [1, 2] })).toEqual({
      state: "completed",
      message: "done",
      data: [1, 2],
    });
    expect(() => validate({ state: "working", message: "done" })).toThrow(/must be completed/u);
    expect(() => validate({ state: "failed", message: "done" })).toThrow(/must be completed/u);
    expect(() => validate({ state: "completed" })).toThrow(/message must be a non-empty string/u);
  });

  it("ships a parseable one-shot start contract and a documented example ref", () => {
    const markdown = readFileSync(
      path.join(root, "skills", "co-agent-minimal", "SKILL.md"),
      "utf8",
    );
    const examples = [...markdown.matchAll(/```json\n([\s\S]*?)\n```/gu)].map((match) => {
      const text = match[1];
      if (text === undefined) throw new Error("co-agent-minimal skill has an empty JSON example");
      return JSON.parse(text) as Record<string, unknown>;
    });

    expect(examples.map((example) => example.workflow)).toEqual([
      "co-agent-minimal",
      "co-agent-minimal",
      "builtin:co-agent-reviewed",
    ]);
    for (const example of examples) {
      expect(Object.keys(example).sort()).toEqual(["action", "input", "workflow"]);
      expect(example.action).toBe("start");
      const input = example.input;
      if (input === null || typeof input !== "object" || Array.isArray(input)) {
        throw new Error(`${String(example.workflow)} example input must be an object`);
      }
      const keys = Object.keys(input);
      // `projectCwd` is the only optional field: every other field is rejected
      // by the parser, so the examples must not teach one.
      expect(keys.filter((key) => key !== "task" && key !== "projectCwd")).toEqual([]);
      expect(keys).toContain("task");
      expect((input as Record<string, unknown>).task).toBeTypeOf("string");
      const fields = input as Record<string, unknown>;
      if (fields.projectCwd !== undefined) {
        expect(fields.projectCwd).toBeTypeOf("string");
        expect(path.isAbsolute(fields.projectCwd as string)).toBe(true);
      }
    }

    expect(markdown).toContain("at most two bounded reminders");
    expect(markdown).toContain("`projectCwd`");
    expect(markdown).toContain("configured co-agent backend");
    // The runtime gate closed with HCO-74; the operator close is documented instead.
    expect(markdown).toContain("pi-workflows co-agent close");
    expect(markdown.toLowerCase()).not.toContain("herdr");
    expect(markdown).not.toMatch(/\bhc\b/u);
  });
});

describe("built-in co-agent-reviewed", () => {
  it("is a non-discoverable example that validates data and fails on a missing report", () => {
    expect(builtinWorkflowCatalog.get("co-agent-reviewed")).toMatchObject({
      id: "co-agent-reviewed",
      revision: "1",
      discoverable: false,
    });
    expect(() => validateWorkflowDefinition(coAgentReviewedWorkflow)).not.toThrow();
    const work = coAgentReviewedWorkflow.nodes.work as CoAgentNodeDefinition;
    expect(work.validate).toBe(parseCoAgentReviewData);
    expect(work.reportSchema).toBeDefined();
    expect(
      coAgentReportDataIssues(work.reportSchema, {
        findings: [{ severity: "critical", summary: "" }],
      }),
    ).toEqual([
      "data.findings[0].path: required property is missing",
      'data.findings[0].severity: expected one of "error", "warning", "info"',
      "data.findings[0].summary: must be at least 1 character(s), got 0",
    ]);
    expect(work.onMissingReport).toBe("fail");
    expect(work.maxReportReminders).toBeUndefined();
    expect(work.workerRetention).toBe("on-failure");
    expect(work.allowedTools).toEqual(["read", "bash"]);
  });

  it("routes a failed or timed-out worker to an explicit failure branch", () => {
    const edges = coAgentReviewedWorkflow.edges;
    expect(resolveNext(edges, "work", undefined, nodeResult())).toBe("collect");
    expect(
      resolveNext(edges, "work", undefined, nodeResult({ outcome: "failed", error: "boom" })),
    ).toBe("reject");
    expect(resolveNext(edges, "work", undefined, nodeResult({ outcome: "timed_out" }))).toBe(
      "reject",
    );
    const reject = coAgentReviewedWorkflow.nodes.reject as ComputeNodeDefinition;
    expect(() =>
      reject.run(
        context({
          results: { work: nodeResult({ outcome: "failed", error: "worker stopped" }) },
        }),
      ),
    ).toThrow(/did not complete \(failed\): worker stopped/u);
  });

  it("rejects report data that does not match the declared finding shape", () => {
    expect(parseCoAgentReviewData({ findings: [] })).toEqual({ findings: [] });
    expect(
      parseCoAgentReviewData({
        findings: [{ path: "src/a.ts", severity: "warning", summary: "Unused branch." }],
      }),
    ).toEqual({
      findings: [{ path: "src/a.ts", severity: "warning", summary: "Unused branch." }],
    });
    expect(() => parseCoAgentReviewData(undefined)).toThrow(/report data must be an object/u);
    expect(() => parseCoAgentReviewData({})).toThrow(/requires a findings array/u);
    expect(() =>
      parseCoAgentReviewData({ findings: [{ path: "a", severity: "bad", summary: "x" }] }),
    ).toThrow(/severity must be one of error, warning, info/u);
    const work = coAgentReviewedWorkflow.nodes.work as CoAgentNodeDefinition;
    expect(work.validate).toBe(parseCoAgentReviewData);
  });

  it("collects a completed review and validates its exit output", () => {
    const collect = coAgentReviewedWorkflow.nodes.collect as ComputeNodeDefinition;
    const output = collect.run(
      context({
        outputs: {
          work: report({
            data: { findings: [{ path: "src/a.ts", severity: "error", summary: "Broken." }] },
          }),
        },
      }),
    );
    expect(output).toEqual({
      state: "completed",
      message: "Reviewed the build configuration.",
      findings: [{ path: "src/a.ts", severity: "error", summary: "Broken." }],
    });
    expect(parseCoAgentReviewedResult(output)).toEqual(output);
    expect(() => collect.run(context({ outputs: { work: report({ data: undefined }) } }))).toThrow(
      /has no report data to validate/u,
    );
    expect(parseCoAgentReviewedInput({ task: "Review /repo." })).toEqual({
      task: "Review /repo.",
    });
    expect(() => parseCoAgentReviewedInput({ task: "x", skill: "/tmp/skill" })).toThrow(
      /does not accept skill/u,
    );
    const validate = coAgentReviewedWorkflow.exits?.completed?.validate;
    if (validate === undefined)
      throw new Error("co-agent-reviewed has no completed exit validator");
    expect(validate({ state: "completed", message: "done", findings: [] })).toEqual({
      state: "completed",
      message: "done",
      findings: [],
    });
  });
});

describe("shared co-agent result parsing", () => {
  it("rejects malformed reports and unknown input fields for both built-ins", () => {
    expect(() => readCoAgentReport([], "work")).toThrow(/work co-agent result must be an object/u);
    expect(() => readCoAgentReport(report({ state: "working" as never }), "work")).toThrow(
      /state must be one of completed, failed, cancelled, aborted/u,
    );
    expect(() =>
      readCoAgentReport(report({ worker: { backendId: " ", terminalName: "co-agent-1" } }), "work"),
    ).toThrow(/worker identity is incomplete/u);
    expect(parseCoAgentTaskInput({ task: "  Trim me.  " }, "example")).toEqual({
      task: "Trim me.",
    });
    expect(() => parseCoAgentTaskInput({}, "example")).toThrow(
      /example task must be a non-empty string/u,
    );
    expect(() => parseCoAgentTaskInput({ task: "x", cwd: "/repo" }, "example")).toThrow(
      /example input does not accept cwd/u,
    );
  });
});
