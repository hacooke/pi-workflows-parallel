import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { WorkflowDiagnosticCode } from "../src/workflows/authoring-error.js";
import { compileWorkflowDefinition } from "../src/workflows/composition.js";
import { validateWorkflowDefinition, workflowDefinitionProblems } from "../src/workflows/graph.js";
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

/**
 * The one warning-only rule. It reads a reader node's callback source, so each
 * case pins the read it sees and the read it deliberately ignores.
 */
describe("co-agent output envelope lint", () => {
  const CO_AGENT_WORKER = `    plan: coAgent({
      prompt: () => "Plan.",
      projectCwd: process.cwd(),
      reportSchema: {
        type: "object",
        properties: { summary: { type: "string" }, changedFiles: { type: "array", items: { type: "string" } } },
        required: ["summary", "changedFiles"],
      },
      reportExample: { summary: "planned", changedFiles: [] },
    }),`;

  async function lintBody(project: { cwd: string }, body: string) {
    const filePath = await writeWorkflow(project.cwd, "envelope.workflow.ts", body);
    return {
      filePath,
      diagnostics: lintWorkflowDefinition(await loadWorkflowFile(filePath), filePath),
    };
  }

  it("warns when a node reads a report field without .data", async () => {
    const project = await workflowProject();
    const { filePath, diagnostics } = await lintBody(
      project,
      `import { agent, coAgent, compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "envelope",
  startAt: "plan",
  nodes: {
${CO_AGENT_WORKER}
    use: compute({
      run: ({ outputs }) => (outputs.plan as { summary: string }).summary,
    }),
    notify: agent({
      prompt: (context) =>
        \`Changed \${(context.outputs.plan as { changedFiles: string[] }).changedFiles.length} files.\`,
    }),
  },
  edges: [
    { from: "plan", to: "use" },
    { from: "use", to: "notify" },
  ],
});
`,
    );
    expect(diagnostics).toEqual([
      expect.objectContaining({
        severity: "warning",
        code: "coAgentReportReadWithoutData",
        nodeId: "use",
        field: "run",
        ref: filePath,
        workflow: "envelope",
        // The message names the report field and the correct read.
        message: expect.stringMatching(/"summary".*\.data/s),
      }),
      // A `context.outputs` read is the same defect and is named the same way.
      expect.objectContaining({
        severity: "warning",
        code: "coAgentReportReadWithoutData",
        nodeId: "notify",
        field: "prompt",
        message: expect.stringMatching(/"changedFiles"/),
      }),
    ]);
    // A warning never fails a validation result, and it reaches that surface.
    const validated = await validateWorkflowRef(filePath, project);
    expect(validated.ok).toBe(true);
    expect(validated.diagnostics).toEqual(diagnostics);
  });

  it("reports nothing when the same read goes through .data", async () => {
    const project = await workflowProject();
    const { diagnostics } = await lintBody(
      project,
      `import { coAgent, compute, defineWorkflow } from ${INDEX};
import type { CoAgentNodeResult } from ${INDEX};
export default defineWorkflow({
  name: "envelope-ok",
  startAt: "plan",
  nodes: {
${CO_AGENT_WORKER}
    use: compute({
      run: ({ outputs }) =>
        (outputs.plan as CoAgentNodeResult).data as { summary: string; changedFiles: string[] },
    }),
  },
  edges: [{ from: "plan", to: "use" }],
});
`,
    );
    expect(diagnostics).toEqual([]);
  });

  it("reports nothing for an ordinary compute or agent output read", async () => {
    const project = await workflowProject();
    const { diagnostics } = await lintBody(
      project,
      `import { agent, compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "plain",
  startAt: "seed",
  nodes: {
    seed: compute({ run: () => ({ summary: "seeded", files: [] }) }),
    rewrite: agent({
      prompt: ({ outputs }) => {
        const seed = outputs.seed as { summary: string; files: string[] };
        return \`Rewrite \${seed.summary} for \${seed.files.length} files.\`;
      },
    }),
  },
  edges: [{ from: "seed", to: "rewrite" }],
});
`,
    );
    expect(diagnostics).toEqual([]);
  });

  it("names the mounted node id for a read inside an included workflow", async () => {
    const project = await workflowProject();
    await writeWorkflow(
      project.cwd,
      "child.workflow.ts",
      `import { coAgent, compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "child",
  startAt: "plan",
  nodes: {
${CO_AGENT_WORKER}
    use: compute({ run: ({ outputs }) => (outputs.plan as { summary: string }).summary }),
  },
  edges: [{ from: "plan", to: "use" }],
  exits: { done: { from: "use" } },
});
`,
    );
    const parentPath = await writeWorkflow(
      project.cwd,
      "parent.workflow.ts",
      `import { compute, defineWorkflow, includeWorkflow } from ${INDEX};
import child from "./child.workflow.ts";
export default defineWorkflow({
  name: "parent",
  startAt: "seed",
  nodes: { seed: compute({ run: () => 1 }), finish: compute({ run: () => 2 }) },
  includes: { kid: includeWorkflow(child) },
  edges: [
    { from: "seed", to: "kid" },
    { from: "kid.done", to: "finish" },
  ],
});
`,
    );
    // A scope reads its own local ids, so the mounted read reports the id the
    // compiled graph uses.
    expect(lintWorkflowDefinition(await loadWorkflowFile(parentPath), parentPath)).toEqual([
      expect.objectContaining({
        severity: "warning",
        code: "coAgentReportReadWithoutData",
        nodeId: "kid/use",
        field: "run",
      }),
    ]);
  });

  it("reports a read under every mount of the same child workflow object", async () => {
    const project = await workflowProject();
    await writeWorkflow(
      project.cwd,
      "child.workflow.ts",
      `import { coAgent, compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "child",
  startAt: "plan",
  nodes: {
${CO_AGENT_WORKER}
    use: compute({ run: ({ outputs }) => (outputs.plan as { summary: string }).summary }),
  },
  edges: [{ from: "plan", to: "use" }],
  exits: { done: { from: "use" } },
});
`,
    );
    const parentPath = await writeWorkflow(
      project.cwd,
      "parent.workflow.ts",
      `import { compute, defineWorkflow, includeWorkflow } from ${INDEX};
import child from "./child.workflow.ts";
const shared = child;
export default defineWorkflow({
  name: "parent",
  startAt: "seed",
  nodes: { seed: compute({ run: () => 1 }), first: compute({ run: () => 2 }), second: compute({ run: () => 3 }), finish: compute({ run: () => 4 }) },
  includes: { a: includeWorkflow(shared), b: includeWorkflow(shared) },
  edges: [
    { from: "seed", to: "a" },
    { from: "a.done", to: "first" },
    { from: "first", to: "b" },
    { from: "b.done", to: "second" },
    { from: "second", to: "finish" },
  ],
});
`,
    );
    // One definition object mounted twice must still report both mounts.
    expect(
      lintWorkflowDefinition(await loadWorkflowFile(parentPath), parentPath).map(
        (diagnostic) => diagnostic.nodeId,
      ),
    ).toEqual(["a/use", "b/use"]);
  });

  it("keeps the shipped authoring template lint-clean", async () => {
    const template = path.resolve(
      import.meta.dirname,
      "..",
      "examples",
      "workflows",
      "authoring-template.workflow.ts",
    );
    expect(lintWorkflowDefinition(await loadWorkflowFile(template), template)).toEqual([]);
  });
});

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

  it("reports an unusable static projectCwd at projectCwd, not at skills", async () => {
    const project = await workflowProject();
    const filePath = path.join(project.cwd, "not-a-directory.txt");
    await fs.writeFile(filePath, "file");
    // A symlink loop still throws from the probe even with
    // `throwIfNoEntry: false`, so it exercises the guarded path.
    const loopPath = path.join(project.cwd, "loop");
    await fs.symlink(loopPath, loopPath);
    const cases = [
      {
        projectCwd: path.join(project.cwd, "absent"),
        message: /projectCwd .* does not exist/,
      },
      { projectCwd: filePath, message: /projectCwd .* is not a directory/ },
      {
        projectCwd: loopPath,
        message: /projectCwd .* could not be inspected: ELOOP/,
      },
    ];
    for (const [index, testCase] of cases.entries()) {
      const workflowPath = await writeWorkflow(
        project.cwd,
        `project-cwd-${index}.workflow.ts`,
        `import { coAgent, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "project-cwd-${index}",
  startAt: "work",
  nodes: {
    work: coAgent({
      prompt: () => "Work.",
      projectCwd: ${JSON.stringify(testCase.projectCwd)},
      reportSchema: null,
      skills: ["skills/missing"],
    }),
  },
  edges: [],
});
`,
      );
      const result = await validateWorkflowRef(workflowPath, project);
      // A skill path resolved against an unusable directory would only repeat
      // the same node with a misleading field, so the directory fault wins.
      expect(result.diagnostics).toEqual([
        expect.objectContaining({
          code: "invalidNodeField",
          nodeId: "work",
          field: "projectCwd",
          message: expect.stringMatching(testCase.message),
        }),
      ]);
    }
  });

  it("reports the same faults from start and validate through one collector", async () => {
    const project = await workflowProject();
    await fs.mkdir(path.join(project.cwd, "skills", "worker"), { recursive: true });
    await fs.writeFile(
      path.join(project.cwd, "skills", "worker", "SKILL.md"),
      "---\nname: worker\n---\n",
    );
    const filePath = await writeWorkflow(
      project.cwd,
      "parity.workflow.ts",
      `import { coAgent, compute, defineWorkflow } from ${INDEX};
const worker = (projectCwd, skills) => coAgent({
  prompt: () => "Work.",
  projectCwd,
  reportSchema: null,
  skills,
});
export default defineWorkflow({
  name: "parity",
  startAt: "one",
  nodes: {
    one: worker(${JSON.stringify(path.join(project.cwd, "absent"))}, ["skills/worker"]),
    two: worker(${JSON.stringify(project.cwd)}, ["skills/a"]),
    finish: compute({ run: () => 1 }),
  },
  edges: [
    { from: "one", to: "two" },
    { from: "two", to: "finish" },
  ],
});
`,
    );
    const workflow = await loadWorkflowFile(filePath);
    // The collector yields every fault; `start` throws the first and lint
    // reports them all, so a rule added to the collector reaches both surfaces.
    const problems = [...workflowDefinitionProblems(workflow)];
    expect(problems.map((problem) => [problem.nodeId, problem.field])).toEqual([
      ["one", "projectCwd"],
      ["two", "skills"],
    ]);
    expect(() => validateWorkflowDefinition(workflow)).toThrow(problems[0]?.message);
    expect(lintWorkflowDefinition(workflow, filePath)).toEqual(
      problems.map((problem) =>
        expect.objectContaining({ code: problem.code, message: problem.message }),
      ),
    );
    expect((await validateWorkflowRef(filePath, project)).diagnostics).toEqual(
      lintWorkflowDefinition(workflow, filePath),
    );
  });

  it("reports a graph rule that composition already accepted", async () => {
    const definition = await loadWorkflowFile(
      await writeWorkflow(
        await makeTempDir("pw-lint-graph"),
        "graph-rule.workflow.ts",
        `import { compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "graph-rule",
  startAt: "start",
  nodes: { start: compute({ run: () => 1 }), done: compute({ run: () => 2 }) },
  edges: [{ from: "start", to: "done" }],
});
`,
      ),
    );
    const compiled = compileWorkflowDefinition(definition);
    // The graph collector, not composition, owns this rule for a definition
    // that is handed over already compiled.
    compiled.edges.push({ from: "done", to: "absent" });
    expect([...workflowDefinitionProblems(compiled)].map((problem) => problem.code)).toEqual([
      "unknownNodeReference",
    ]);
    expect(() => validateWorkflowDefinition(compiled)).toThrow(/absent/);
    expect(lintWorkflowDefinition(compiled, "graph-rule")).toEqual([
      expect.objectContaining({ code: "unknownNodeReference", nodeId: "absent" }),
    ]);
  });
});
