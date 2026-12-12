import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { WorkflowDiagnosticCode } from "../src/workflows/authoring-error.js";
import { lintWorkflowDefinition } from "../src/workflows/lint.js";
import { loadWorkflowFile } from "../src/workflows/loader.js";
import { validateWorkflowRef } from "../src/workflows/validate.js";
import { makeTempDir } from "./helpers.js";

/**
 * One fixture pair per lint rule: the first workflow must fail for exactly that
 * rule, and the second must pass. Rules whose fault is raised while the module
 * loads still report through the same validate result and the same diagnostic
 * shape, so they are asserted through `validateWorkflowRef`.
 */

const INDEX = JSON.stringify(path.resolve("src/workflows/index.ts"));

async function workflowProject(): Promise<{ cwd: string; homeDir: string }> {
  return {
    cwd: await makeTempDir("pw-lint-cwd"),
    homeDir: await makeTempDir("pw-lint-home"),
  };
}

async function writeWorkflow(cwd: string, name: string, body: string): Promise<string> {
  const filePath = path.join(cwd, name);
  await fs.writeFile(filePath, body);
  return filePath;
}

/** The smallest workflow that exercises no rule, so a passing fixture can add one feature. */
function healthy(name = "healthy"): string {
  return `import { agent, compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: ${JSON.stringify(name)},
  startAt: "ask",
  nodes: {
    ask: agent({ prompt: () => "Ask." }),
    done: compute({ run: ({ outputs }) => outputs.ask }),
  },
  edges: [{ from: "ask", to: "done" }],
});
`;
}

type RuleFixture = {
  rule: string;
  code: WorkflowDiagnosticCode;
  /** Location the diagnostic must name, so the author knows where to look. */
  location: { nodeId?: string; field?: string };
  failing: string;
  passing: string;
};

const RULES: readonly RuleFixture[] = [
  {
    rule: "co-agent node without a report contract",
    code: "invalidNodeField",
    location: { field: "reportSchema" },
    failing: `import { coAgent, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "no-report",
  startAt: "work",
  nodes: { work: coAgent({ prompt: () => "Work.", projectCwd: process.cwd() }) },
  edges: [],
});
`,
    passing: `import { coAgent, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "typed-report",
  startAt: "work",
  nodes: {
    work: coAgent({
      prompt: () => "Work.",
      projectCwd: process.cwd(),
      reportSchema: { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] },
      reportExample: { summary: "did the work" },
    }),
  },
  edges: [],
});
`,
  },
  {
    rule: "reportExample that does not satisfy reportSchema",
    code: "invalidNodeField",
    location: { field: "reportExample" },
    failing: `import { coAgent, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "bad-example",
  startAt: "work",
  nodes: {
    work: coAgent({
      prompt: () => "Work.",
      projectCwd: process.cwd(),
      reportSchema: { type: "object", properties: { summary: { type: "string", minLength: 1 } }, required: ["summary"] },
      reportExample: { summary: "" },
    }),
  },
  edges: [],
});
`,
    passing: `import { coAgent, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "good-example",
  startAt: "work",
  nodes: {
    work: coAgent({
      prompt: () => "Work.",
      projectCwd: process.cwd(),
      reportSchema: { type: "object", properties: { summary: { type: "string", minLength: 1 } }, required: ["summary"] },
      reportExample: { summary: "did the work" },
    }),
  },
  edges: [],
});
`,
  },
  {
    rule: "validate on a message-only node, which has no typed schema to check",
    code: "invalidNodeField",
    location: { field: "validate" },
    failing: `import { coAgent, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "message-only-validate",
  startAt: "work",
  nodes: {
    work: coAgent({
      prompt: () => "Work.",
      projectCwd: process.cwd(),
      reportSchema: null,
      validate: (data) => data,
    }),
  },
  edges: [],
});
`,
    passing: `import { coAgent, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "message-only",
  startAt: "work",
  nodes: { work: coAgent({ prompt: () => "Work.", projectCwd: process.cwd(), reportSchema: null }) },
  edges: [],
});
`,
  },
  {
    rule: "duplicate node id",
    code: "duplicateNodeId",
    location: { nodeId: "work", field: "includes" },
    failing: `import { compute, defineWorkflow, includeWorkflow } from ${INDEX};
const child = defineWorkflow({
  name: "child",
  startAt: "work",
  nodes: { work: compute({ run: () => 1 }) },
  exits: { done: { from: "work" } },
  edges: [],
});
export default defineWorkflow({
  name: "duplicate",
  startAt: "work",
  nodes: { work: compute({ run: () => 1 }) },
  includes: { work: includeWorkflow(child) },
  edges: [],
});
`,
    passing: `import { compute, defineWorkflow, includeWorkflow } from ${INDEX};
const child = defineWorkflow({
  name: "child",
  startAt: "work",
  nodes: { work: compute({ run: () => 1 }) },
  exits: { done: { from: "work" } },
  edges: [],
});
export default defineWorkflow({
  name: "mounted",
  startAt: "seed",
  nodes: { seed: compute({ run: () => 1 }), finish: compute({ run: () => 2 }) },
  includes: { child: includeWorkflow(child) },
  edges: [
    { from: "seed", to: "child" },
    { from: "child.done", to: "finish" },
  ],
});
`,
  },
  {
    rule: "unreachable node",
    code: "unreachableNode",
    location: { nodeId: "orphan" },
    failing: `import { compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "unreachable",
  startAt: "start",
  nodes: { start: compute({ run: () => 1 }), orphan: compute({ run: () => 2 }) },
  edges: [],
});
`,
    passing: `import { compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "reachable",
  startAt: "start",
  nodes: { start: compute({ run: () => 1 }), orphan: compute({ run: () => 2 }) },
  edges: [{ from: "start", to: "orphan" }],
});
`,
  },
  {
    rule: "missing terminal path in a mounted workflow",
    code: "missingTerminalExit",
    location: { nodeId: "child/b", field: "exits" },
    failing: `import { compute, defineWorkflow, includeWorkflow } from ${INDEX};
const child = defineWorkflow({
  name: "child",
  startAt: "start",
  nodes: {
    start: compute({ run: () => ({ route: "a" }) }),
    a: compute({ run: () => 1 }),
    b: compute({ run: () => 2 }),
  },
  exits: { done: { from: "a" } },
  edges: [{ from: "start", switch: { on: "$output.route", cases: { a: "a", b: "b" } } }],
});
export default defineWorkflow({
  name: "parent",
  startAt: "seed",
  nodes: { seed: compute({ run: () => 1 }), finish: compute({ run: () => 3 }) },
  includes: { child: includeWorkflow(child) },
  edges: [
    { from: "seed", to: "child" },
    { from: "child.done", to: "finish" },
  ],
});
`,
    passing: `import { compute, defineWorkflow, includeWorkflow } from ${INDEX};
const child = defineWorkflow({
  name: "child",
  startAt: "start",
  nodes: {
    start: compute({ run: () => ({ route: "a" }) }),
    a: compute({ run: () => 1 }),
    b: compute({ run: () => 2 }),
    done: compute({ run: () => 3 }),
  },
  exits: { done: { from: "done" } },
  edges: [
    { from: "start", switch: { on: "$output.route", cases: { a: "a", b: "b" } } },
    { from: "a", to: "done" },
    { from: "b", to: "done" },
  ],
});
export default defineWorkflow({
  name: "parent",
  startAt: "seed",
  nodes: { seed: compute({ run: () => 1 }), finish: compute({ run: () => 3 }) },
  includes: { child: includeWorkflow(child) },
  edges: [
    { from: "seed", to: "child" },
    { from: "child.done", to: "finish" },
  ],
});
`,
  },
];

describe("authoring lint rules", () => {
  it.each(RULES)("$rule fails for exactly that rule and passes when fixed", async (fixture) => {
    const project = await workflowProject();
    const failing = await writeWorkflow(project.cwd, "failing.workflow.ts", fixture.failing);
    const rejected = await validateWorkflowRef(failing, project);
    expect(rejected.ok).toBe(false);
    expect(rejected.diagnostics).toEqual([
      expect.objectContaining({ severity: "error", code: fixture.code, ...fixture.location }),
    ]);

    const passing = await writeWorkflow(project.cwd, "passing.workflow.ts", fixture.passing);
    const accepted = await validateWorkflowRef(passing, project);
    expect(accepted.diagnostics).toEqual([]);
    expect(accepted.ok).toBe(true);
  });

  it("reports one unusable static skill path per node, with the node and field", async () => {
    const project = await workflowProject();
    await fs.mkdir(path.join(project.cwd, "skills", "worker"), { recursive: true });
    await fs.writeFile(
      path.join(project.cwd, "skills", "worker", "SKILL.md"),
      "---\nname: worker\n---\n",
    );
    const filePath = await writeWorkflow(
      project.cwd,
      "skills.workflow.ts",
      `import { coAgent, compute, defineWorkflow } from ${INDEX};
const worker = (skills) => coAgent({
  prompt: () => "Work.",
  projectCwd: ${JSON.stringify(project.cwd)},
  reportSchema: null,
  skills,
});
export default defineWorkflow({
  name: "skills",
  startAt: "one",
  nodes: {
    one: worker(["skills/worker"]),
    two: worker(["skills/missing"]),
    three: worker(["skills/also-missing"]),
    finish: compute({ run: () => 1 }),
  },
  edges: [
    { from: "one", to: "two" },
    { from: "two", to: "three" },
    { from: "three", to: "finish" },
  ],
});
`,
    );
    const result = await validateWorkflowRef(filePath, project);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ code: "invalidNodeField", nodeId: "two", field: "skills" }),
      expect.objectContaining({ code: "invalidNodeField", nodeId: "three", field: "skills" }),
    ]);
  });

  it("reports the composition fault of a definition that never resolved", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "orphan.workflow.ts",
      `import { compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "orphan",
  startAt: "start",
  nodes: { start: compute({ run: () => 1 }), orphan: compute({ run: () => 2 }) },
  edges: [],
});
`,
    );
    // A loaded module is uncompiled, so lint runs the same composition check a
    // start would run and reports it in the shared diagnostic shape.
    const workflow = await loadWorkflowFile(filePath);
    expect(lintWorkflowDefinition(workflow, filePath)).toEqual([
      expect.objectContaining({
        severity: "error",
        code: "unreachableNode",
        ref: filePath,
        workflow: "orphan",
        nodeId: "orphan",
      }),
    ]);
  });

  it("reports lint faults and validate faults in one shape", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "skill-path.workflow.ts",
      `import { coAgent, compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "skill-path",
  startAt: "work",
  nodes: {
    work: coAgent({
      prompt: () => "Work.",
      projectCwd: ${JSON.stringify(project.cwd)},
      reportSchema: null,
      skills: ["skills/missing"],
    }),
    finish: compute({ run: () => 1 }),
  },
  edges: [{ from: "work", to: "finish" }],
});
`,
    );
    const workflow = await loadWorkflowFile(filePath);
    const linted = lintWorkflowDefinition(workflow, filePath);
    const validated = await validateWorkflowRef(filePath, project);
    expect(linted).toEqual(validated.diagnostics);
    expect(linted).toEqual([
      expect.objectContaining({
        severity: "error",
        code: "invalidNodeField",
        message: expect.stringContaining("does not exist"),
        ref: filePath,
        workflow: "skill-path",
        nodeId: "work",
        field: "skills",
      }),
    ]);
  });

  it("keeps a warning from failing validate", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "no-parser.workflow.ts",
      `import { compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "no-parser",
  startAt: "start",
  nodes: { start: compute({ run: () => 1 }) },
  edges: [],
});
`,
    );
    const result = await validateWorkflowRef(filePath, { ...project, input: { task: "x" } });
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ severity: "warning", code: "inputUnvalidated", field: "input" }),
    ]);
  });

  it("reports nothing for a workflow that already validates", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(project.cwd, "healthy.workflow.ts", healthy());
    const workflow = await loadWorkflowFile(filePath);
    expect(lintWorkflowDefinition(workflow, filePath)).toEqual([]);
    expect((await validateWorkflowRef(filePath, project)).diagnostics).toEqual([]);
  });
});
