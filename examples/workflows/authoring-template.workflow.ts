/**
 * Workflow template: a typed input parser, one co-agent worker with a typed
 * report contract, and one explicit terminal path.
 *
 * Copy this file into your project, rename the nodes and the input fields, and
 * replace every value that says `replace-me`. Then validate before you start:
 *
 *   pi-workflows workflow validate ./my.workflow.ts --input-json @input.json
 *
 * Start the workflow only after that reports it is valid. The authoring loop is
 * described in `skills/workflow-author/SKILL.md` and `docs/WORKFLOWS.md`.
 *
 * The worker declares no `skills` field on purpose. Add one only when the worker
 * needs a skill that already exists: an entry is a filesystem path, never a
 * skill name. `validate` checks a static `projectCwd` and its skill paths; a
 * `projectCwd` resolver, like the one below, is checked before the worker
 * starts, because only the run knows the directory.
 */

import { statSync } from "node:fs";
import path from "node:path";
import { coAgent, compute, defineWorkflow } from "@hacooke/pi-workflows-parallel";
import type { CoAgentNodeResult, WorkflowNodeContext } from "@hacooke/pi-workflows-parallel";

/** The run input. Every field that affects scope, authority, or routing belongs here. */
export type TemplateInput = {
  task: string;
  projectCwd: string;
  /** Branch the work starts from; name it so a commit-ready run cannot guess one. */
  baseBranch: string;
  scope: string;
  authority: TemplateAuthority;
};

/**
 * What the worker may do beyond the scope. Every action defaults to false, so an
 * omitted field never grants permission the user did not give.
 */
export type TemplateAuthority = {
  commit: boolean;
  push: boolean;
  openPullRequest: boolean;
  merge: boolean;
  release: boolean;
  deploy: boolean;
};

/** The worker's report data: the typed contract the node enforces. */
export type TemplateReport = {
  summary: string;
  changedFiles: string[];
};

/**
 * Serialisable JSON Schema subset the worker's `workflow_status` tool enforces.
 * A co-agent node must declare this, or opt out explicitly with
 * `reportSchema: null` for a message-only report. See `docs/CO_AGENT.md`.
 */
const REPORT_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string", minLength: 1 },
    changedFiles: { type: "array", items: { type: "string", minLength: 1 } },
  },
  required: ["summary", "changedFiles"],
  additionalProperties: false,
} as const;

const AUTHORITY_KEYS = ["commit", "push", "openPullRequest", "merge", "release", "deploy"] as const;

function requireText(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function requireDirectory(value: unknown, label: string): string {
  const text = requireText(value, label);
  if (!path.isAbsolute(text)) throw new Error(`${label} must be an absolute path`);
  const stats = statSync(text, { throwIfNoEntry: false });
  if (stats === undefined || !stats.isDirectory()) {
    throw new Error(`${label} must be an existing directory`);
  }
  return path.resolve(text);
}

export function parseInput(value: unknown): TemplateInput {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("input must be an object");
  }
  const input = value as Record<string, unknown>;
  const unknownKey = Object.keys(input).find(
    (key) => !["task", "projectCwd", "baseBranch", "scope", "authority"].includes(key),
  );
  if (unknownKey !== undefined) throw new Error(`unknown input field: ${unknownKey}`);
  const rawAuthority = input.authority ?? {};
  if (rawAuthority === null || typeof rawAuthority !== "object" || Array.isArray(rawAuthority)) {
    throw new Error("authority must be an object");
  }
  const authority = Object.fromEntries(
    AUTHORITY_KEYS.map((key) => {
      const granted = (rawAuthority as Record<string, unknown>)[key] ?? false;
      if (typeof granted !== "boolean") throw new Error(`authority.${key} must be a boolean`);
      return [key, granted];
    }),
  ) as TemplateAuthority;
  return {
    task: requireText(input.task, "task"),
    projectCwd: requireDirectory(input.projectCwd, "projectCwd"),
    baseBranch: requireText(input.baseBranch, "baseBranch"),
    scope: requireText(input.scope, "scope"),
    authority,
  };
}

function workPrompt(context: WorkflowNodeContext): string {
  const input = context.input as TemplateInput;
  const granted = AUTHORITY_KEYS.filter((key) => input.authority[key]);
  return [
    `Complete this task in the existing project directory: ${input.projectCwd}`,
    `Base branch: ${input.baseBranch}`,
    "",
    `Task: ${input.task}`,
    "",
    `Scope: ${input.scope}`,
    "",
    granted.length === 0
      ? "Authority: edit and test only. Do not commit, push, open a pull request, merge, release, or deploy."
      : `Authority: edit, test, and ${granted.join(", ")} only. Do nothing else.`,
    "",
    "Report progress with workflow_status until you send exactly one terminal report.",
  ].join("\n");
}

export default defineWorkflow({
  name: "replace-me",
  input: parseInput,
  startAt: "work",
  maxSteps: 8,
  nodes: {
    work: coAgent({
      // Optional display label for progress and the viewer. Omission falls back
      // to the node id. A role is a label, never a capability.
      role: "worker",
      prompt: workPrompt,
      // The directory is resolved once per attempt, so a retried or resumed
      // attempt derives it again instead of reusing a stale path.
      projectCwd: (context) => (context.input as TemplateInput).projectCwd,
      allowedTools: ["read", "write", "edit", "bash", "grep", "find", "ls"],
      // Mandatory report contract. A typed schema makes the report
      // inspectable; `reportExample` is shown to the worker as guidance and
      // must itself satisfy the schema.
      reportSchema: REPORT_SCHEMA,
      reportExample: { summary: "replace-me with the change you made", changedFiles: [] },
      timeoutMs: 30 * 60_000,
      statusDetail: "working",
      workerRetention: "on-failure",
      // Optional: a skill is a filesystem path, never a name — a directory
      // containing SKILL.md, or one Markdown skill file. A relative path
      // resolves against the worker directory. Add the field only when the
      // skill exists; `validate` reports a bad path when `projectCwd` is
      // static, and the runtime checks it before the worker starts otherwise.
      // skills: ["skills/my-skill"],
    }),
    // The explicit terminal path: no outgoing edge, so the run ends here with
    // the accepted report as its output. When another workflow mounts this one,
    // declare `exits: { done: { from: "summary" } }` so the mount has a name.
    //
    // The co-agent output is the whole result envelope
    // (`pi-workflows.co-agent-result.v1`), so the accepted report lives in
    // `.data`. A later node that consumes it unwraps `.data` the same way;
    // reading `outputs.work.summary` directly is `undefined` and is what the
    // lint warning `coAgentReportReadWithoutData` reports.
    summary: compute({
      run: ({ outputs }) => ({
        report: (outputs.work as CoAgentNodeResult).data as TemplateReport,
      }),
    }),
  },
  edges: [{ from: "work", to: "summary" }],
});
