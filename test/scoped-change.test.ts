import { describe, expect, it } from "vitest";
import {
  firstLine,
  nonEmptyText,
  parseChangedPath,
  parseWorkerModelFor,
  parseExtensionsFor,
} from "../src/builtins/scoped-change/contract.js";
import { scopedPlanChoices, scopedReviewChoices } from "../src/builtins/scoped-change/gates.js";
import { parseRepositoryBaseline } from "../src/builtins/scoped-change/git.js";
import {
  REPORT_RULES,
  implementerPromptFor,
  plannerPromptFor,
  reviewerPromptFor,
  testerPromptFor,
  workerRules,
} from "../src/builtins/scoped-change/prompts.js";
import {
  completedData,
  decisionFromFor,
  failureCount,
  humanChoiceCount,
  humanChoiceInputs,
  reportData,
  responseInputText,
  roundCountsFor,
  visitCount,
} from "../src/builtins/scoped-change/repair.js";
import {
  PLAN_SCHEMA,
  REVIEW_SCHEMA,
  VERIFICATION_SCHEMA,
  parsePlanFor,
  parseRepairsFor,
  parseReviewFor,
  parseRoundsFor,
  parseVerificationFor,
  conditional,
} from "../src/builtins/scoped-change/reports.js";
import {
  CO_AGENT_RESULT_SCHEMA,
  type WorkflowNodeContext,
  type WorkflowRunState,
} from "../src/workflows/types.js";

function context(overrides: Partial<WorkflowNodeContext> = {}): WorkflowNodeContext {
  return {
    input: undefined,
    outputs: {},
    results: {},
    state: { steps: [], runId: "run" } as unknown as WorkflowRunState,
    signal: new AbortController().signal,
    ...overrides,
  };
}

const scopeInput = {
  task: "Do the work",
  projectCwd: "/repo",
  baseBranch: "main",
  scope: "Only src/a.ts",
  authority: {
    commit: false,
    push: false,
    openPullRequest: false,
    merge: false,
    release: false,
    deploy: false,
  },
};

describe("scoped-change shared contract and reports", () => {
  it("parameterizes labels while keeping build wording", () => {
    expect(nonEmptyText("  text  ", "build task")).toBe("text");
    expect(() => nonEmptyText(" ", "build task")).toThrow("build task must be a non-empty string");
    expect(parseChangedPath("src/a.ts", "build path")).toBe("src/a.ts");
    expect(() => parseChangedPath("../escape", "build path")).toThrow(/'\.\.' segment/u);
    expect(firstLine("\n first \n second")).toBe("first");
    expect(parseWorkerModelFor("openai/gpt-5.6-luna", "ui-build model")).toBe(
      "openai/gpt-5.6-luna",
    );
    expect(() => parseWorkerModelFor("bad", "ui-build model")).toThrow(/ui-build model must be/u);
    expect(parseExtensionsFor(undefined, "ui-build")).toEqual([]);
    expect(() => parseExtensionsFor([""], "ui-build")).toThrow(
      /ui-build extensions\[0\] must be a non-empty filesystem path/u,
    );
  });

  it("parses shared plan, verification, review, rounds, repairs, and prompts", () => {
    const plan = {
      summary: "A plan",
      steps: ["One"],
      files: ["src/a.ts"],
      tests: ["npm test"],
      risks: [],
    };
    expect(parsePlanFor(plan, "ui-build")).toEqual(plan);
    expect(() => parsePlanFor({ ...plan, steps: [] }, "ui-build")).toThrow(
      "ui-build plan steps must contain at least one step",
    );
    expect(PLAN_SCHEMA.type).toBe("object");
    expect(conditional({}, {}).type).toBe("object");
    const verification = {
      passed: true,
      commands: [{ command: "npm test", exitCode: 0, summary: "passed" }],
      notes: [],
    };
    expect(parseVerificationFor(verification, "ui-build")).toEqual(verification);
    expect(VERIFICATION_SCHEMA.type).toBe("object");
    expect(() =>
      parseVerificationFor(
        { ...verification, commands: [{ command: "npm test", exitCode: 1, summary: "failed" }] },
        "ui-build",
      ),
    ).toThrow(/ui-build verification cannot pass while/u);
    const review = { verdict: "approve", summary: "ok", findings: [] };
    expect(parseReviewFor(review, "ui-build")).toEqual(review);
    expect(REVIEW_SCHEMA.type).toBe("object");
    expect(() => parseReviewFor({ ...review, verdict: "merge" }, "ui-build")).toThrow(
      /ui-build review verdict must be one of/u,
    );
    expect(parseRoundsFor({ a: 1, b: 2 }, "ui-build", ["a", "b"])).toEqual({ a: 1, b: 2 });
    expect(parseRepairsFor({ limit: 2, one: 1 }, "ui-build", ["one"])).toEqual({
      limit: 2,
      one: 1,
    });
    expect(() => parseRepairsFor({ limit: 9, one: 1 }, "ui-build", ["one"])).toThrow(
      /from 0 through 5/u,
    );
    expect(parseRepositoryBaseline({ head: "abc", branch: "main" }, "ui-build")).toEqual({
      head: "abc",
      branch: "main",
    });
    expect(() => parseRepositoryBaseline({ head: "", branch: "main" }, "ui-build")).toThrow(
      /ui-build repository baseline head/u,
    );
  });

  it("keeps shared gate choices and prompt builders stable", () => {
    expect(Object.keys(scopedPlanChoices)).toEqual(["continue", "replan", "stop"]);
    expect(Object.keys(scopedReviewChoices)).toEqual(["accept", "changes", "stop"]);
    expect(workerRules(scopeInput)).toContain(
      "The workflow owns publication. Do not run git commit, push, merge, release, or deploy commands, and do not switch branches or create worktrees.",
    );
    expect(REPORT_RULES).toContain("Reporting contract:");
    const plan = { summary: "P", steps: ["S"], files: [], tests: [], risks: [] };
    const planner = plannerPromptFor({
      label: "ui-build",
      input: scopeInput,
      previousPlan: plan,
      instructions: "Change it",
      extraLines: ["Extra context"],
    });
    expect(planner).toContain("one scoped ui-build");
    expect(planner).toContain("Your previous plan:");
    expect(planner).toContain("Change it");
    expect(planner).toContain("Extra context");
    const implementer = implementerPromptFor({
      label: "ui-build",
      input: scopeInput,
      plan,
      planLabel: "Approved plan:",
      verification: { passed: false, commands: [], notes: [] },
      verificationPassed: false,
      review: { verdict: "changes_requested", summary: "x", findings: [] },
      reviewApproved: false,
      uxReview: { verdict: "changes_requested", summary: "y", findings: [] },
      uxReviewApproved: false,
      instructions: "Fix it",
      extraLines: ["Design context"],
    });
    expect(implementer).toContain("The previous UX review requested changes:");
    expect(implementer).toContain("Design context");
    expect(implementer).toContain("The person reviewing the change requested this:");
    const tester = testerPromptFor({
      label: "ui-build",
      input: scopeInput,
      plan,
      implementation: { summary: "I", changedFiles: [], notes: [] },
      extraLines: ["Design context"],
    });
    expect(tester).toContain("No-tooling fallback");
    const reviewer = reviewerPromptFor({
      label: "ui-build",
      input: scopeInput,
      plan,
      implementation: { summary: "I", changedFiles: [], notes: [] },
      verification: { passed: true, commands: [], notes: [] },
      extraLines: ["Design context"],
    });
    expect(reviewer).toContain("Review only; do not edit files.");
    expect(reviewer).toContain("Design context");
  });

  it("counts repair failures and human choices from durable steps", () => {
    const report = (data: unknown) => ({
      schema: CO_AGENT_RESULT_SCHEMA,
      state: "completed",
      data,
    });
    const step = (nodeId: string, output: unknown) => ({
      attemptId: "a",
      nodeId,
      nodeType: "compute" as const,
      outcome: "ok" as const,
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:00:01.000Z",
      prompt: null,
      output,
    });
    const failedVerification = {
      passed: false,
      commands: [{ command: "npm test", exitCode: 1, summary: "failed" }],
      notes: [],
    };
    const passedVerification = {
      passed: true,
      commands: [{ command: "npm test", exitCode: 0, summary: "passed" }],
      notes: [],
    };
    const ctx = context({
      outputs: {
        verify: report(failedVerification),
        approvePlan: { choice: "replan", input: { instructions: "Again" } },
      },
      state: {
        steps: [
          step("verify", report(failedVerification)),
          step("verify", report(passedVerification)),
          step("approvePlan", { choice: "replan", input: { instructions: "Again" } }),
          step("approvePlan", { choice: "stop" }),
        ],
      } as WorkflowRunState,
    });
    expect(completedData({ state: "completed", data: { ok: true } })).toEqual({ ok: true });
    expect(completedData({ state: "failed", data: { ok: true } })).toBeUndefined();
    expect(reportData(ctx, "verify")).toEqual(failedVerification);
    expect(
      failureCount(
        ctx,
        "verify",
        (value) => parseVerificationFor(value, "build"),
        (value) => !value.passed,
      ),
    ).toBe(1);
    expect(humanChoiceCount(ctx, "approvePlan", ["replan"])).toBe(1);
    expect(humanChoiceInputs(ctx, "approvePlan", "replan", "instructions", "none")).toEqual([
      "Again",
    ]);
    expect(visitCount(ctx, "verify")).toBe(2);
    expect(roundCountsFor(ctx, { verify: "verify", plan: "approvePlan" })).toEqual({
      verify: 2,
      plan: 2,
    });
    expect(responseInputText(ctx, "approvePlan", "instructions")).toBe("Again");
    expect(decisionFromFor(ctx, "approvePlan", "build", "plan")).toEqual({
      choice: "replan",
      input: { instructions: "Again" },
    });
    expect(() => decisionFromFor(ctx, "missing", "build", "plan")).toThrow(
      "build plan decision is missing",
    );
  });
});
