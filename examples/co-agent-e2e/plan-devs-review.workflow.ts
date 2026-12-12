/**
 * Scenario 1 — plan, three sequential developers, reviewer.
 *
 * One shared temporary workspace. Every worker does one trivial deterministic
 * write, and the reviewer only reads. The run proves that a sequential
 * co-agent graph keeps one workspace and passes each accepted report forward.
 *
 * Non-discoverable: load it by path (`examples/co-agent-e2e/`).
 */

import { coAgent, compute, defineWorkflow } from "@hacooke/pi-workflows-parallel";
import { reportDataObject, scenarioRuntime, scenarioWorker } from "./config.js";

const runtime = scenarioRuntime();
const worker = scenarioWorker(runtime);

const DEVELOPER_FILES = ["dev-1.txt", "dev-2.txt", "dev-3.txt"] as const;

const PLAN_REPORT_SCHEMA = {
  type: "object",
  properties: {
    planPath: { type: "string", minLength: 1 },
    developers: {
      type: "array",
      items: { type: "string", minLength: 1 },
      minItems: DEVELOPER_FILES.length,
      maxItems: DEVELOPER_FILES.length,
    },
  },
  required: ["planPath", "developers"],
  additionalProperties: false,
};

const DEVELOPER_REPORT_SCHEMA = {
  type: "object",
  properties: { file: { type: "string", minLength: 1 } },
  required: ["file"],
  additionalProperties: false,
};

const REVIEW_REPORT_SCHEMA = {
  type: "object",
  properties: {
    planPresent: { type: "boolean" },
    files: {
      type: "array",
      items: { type: "string", minLength: 1 },
      minItems: DEVELOPER_FILES.length,
      maxItems: DEVELOPER_FILES.length,
    },
  },
  required: ["planPresent", "files"],
  additionalProperties: false,
};

function planValidator(data: unknown): { planPath: string; developers: string[] } {
  const record = reportDataObject(data, "the plan report") as {
    planPath?: unknown;
    developers?: unknown;
  };
  if (typeof record?.planPath !== "string" || record.planPath.length === 0) {
    throw new Error("the plan report needs a non-empty planPath");
  }
  if (
    !Array.isArray(record.developers) ||
    record.developers.length !== DEVELOPER_FILES.length ||
    !record.developers.every((item) => typeof item === "string")
  ) {
    throw new Error("the plan report needs exactly three developer names");
  }
  return { planPath: record.planPath, developers: record.developers as string[] };
}

function reviewValidator(data: unknown): { planPresent: boolean; files: string[] } {
  const record = reportDataObject(data, "the review report") as {
    planPresent?: unknown;
    files?: unknown;
  };
  if (record?.planPresent !== true) throw new Error("the review must confirm plan.md exists");
  if (
    !Array.isArray(record.files) ||
    record.files.length !== DEVELOPER_FILES.length ||
    !DEVELOPER_FILES.every((file) => (record.files as unknown[]).includes(file))
  ) {
    throw new Error(`the review must list exactly ${DEVELOPER_FILES.join(", ")}`);
  }
  return { planPresent: true, files: record.files as string[] };
}

function developerPrompt(file: string, id: string) {
  return [
    `You are ${id} in a shared temporary workspace.`,
    "Read plan.md, then do exactly one write.",
    `Create ${file} containing exactly one line: ${id}: done`,
    "Do not read or edit any other file and do not run any other command.",
    "",
    "Then report with workflow_status:",
    `state "completed", message "${id} done", data {"file":"${file}"} (a JSON object, not a string)`,
  ].join("\n");
}

export default defineWorkflow({
  name: "co-agent-e2e-plan-devs-review",
  startAt: "plan",
  maxSteps: 8,
  nodes: {
    plan: coAgent({
      role: "planner",
      prompt: () =>
        [
          "You are the planner in a shared temporary workspace.",
          "Do exactly one write: create plan.md with exactly three lines.",
          "Do not read or edit any other file and do not run any other command.",
          "",
          "Then report with workflow_status:",
          'state "completed", message "plan written", data {"planPath":"plan.md","developers":["dev-1","dev-2","dev-3"]} (a JSON object, not a string)',
        ].join("\n"),
      allowedTools: ["write"],
      reportSchema: PLAN_REPORT_SCHEMA,
      validate: planValidator,
      workerRetention: "never",
      timeoutMs: runtime.timeoutMs,
      ...worker,
    }),
    dev1: coAgent({
      role: "developer 1",
      prompt: () => developerPrompt("dev-1.txt", "dev-1"),
      allowedTools: ["read", "write"],
      reportSchema: DEVELOPER_REPORT_SCHEMA,
      validate: (data) => reportDataObject(data, "the developer report"),
      workerRetention: "never",
      timeoutMs: runtime.timeoutMs,
      ...worker,
    }),
    dev2: coAgent({
      role: "developer 2",
      prompt: () => developerPrompt("dev-2.txt", "dev-2"),
      allowedTools: ["read", "write"],
      reportSchema: DEVELOPER_REPORT_SCHEMA,
      validate: (data) => reportDataObject(data, "the developer report"),
      workerRetention: "never",
      timeoutMs: runtime.timeoutMs,
      ...worker,
    }),
    dev3: coAgent({
      role: "developer 3",
      prompt: () => developerPrompt("dev-3.txt", "dev-3"),
      allowedTools: ["read", "write"],
      reportSchema: DEVELOPER_REPORT_SCHEMA,
      validate: (data) => reportDataObject(data, "the developer report"),
      workerRetention: "never",
      timeoutMs: runtime.timeoutMs,
      ...worker,
    }),
    review: coAgent({
      role: "reviewer",
      prompt: () =>
        [
          "You are the reviewer in a shared temporary workspace.",
          "Read plan.md, dev-1.txt, dev-2.txt, and dev-3.txt.",
          "Do not create or edit any file and do not run any command.",
          "",
          "Then report with workflow_status:",
          'state "completed", message "review done", data {"planPresent":true,"files":["dev-1.txt","dev-2.txt","dev-3.txt"]} (a JSON object, not a string)',
        ].join("\n"),
      allowedTools: ["read"],
      reportSchema: REVIEW_REPORT_SCHEMA,
      validate: reviewValidator,
      workerRetention: "never",
      timeoutMs: runtime.timeoutMs,
      ...worker,
    }),
    summary: compute({
      run: ({ outputs }) => ({
        plan: outputs.plan,
        developers: [outputs.dev1, outputs.dev2, outputs.dev3],
        review: outputs.review,
      }),
    }),
  },
  edges: [
    { from: "plan", to: "dev1" },
    { from: "dev1", to: "dev2" },
    { from: "dev2", to: "dev3" },
    { from: "dev3", to: "review" },
    { from: "review", to: "summary" },
  ],
});
