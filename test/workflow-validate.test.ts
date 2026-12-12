import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { builtinWorkflowCatalog } from "../src/builtins/catalog.js";
import {
  WORKFLOW_DIAGNOSTIC_CODES,
  isWorkflowDiagnosticCode,
  sortWorkflowDiagnostics,
  type WorkflowDiagnosticCode,
} from "../src/workflows/authoring-error.js";
import {
  renderWorkflowValidationReport,
  validateWorkflowRef,
  WORKFLOW_VALIDATION_SCHEMA,
} from "../src/workflows/validate.js";
import { makeTempDir } from "./helpers.js";

const INDEX = JSON.stringify(path.resolve("src/workflows/index.ts"));

async function workflowProject(): Promise<{ cwd: string; homeDir: string }> {
  return {
    cwd: await makeTempDir("pw-validate-cwd"),
    homeDir: await makeTempDir("pw-validate-home"),
  };
}

async function writeWorkflow(cwd: string, name: string, body: string): Promise<string> {
  const filePath = path.join(cwd, name);
  await fs.writeFile(filePath, body);
  return filePath;
}

/** A healthy workflow whose declared input parser accepts a string `task`. */
async function writeValidWorkflow(cwd: string): Promise<string> {
  return await writeWorkflow(
    cwd,
    "healthy.workflow.ts",
    `import { agent, compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "healthy",
  startAt: "ask",
  input: (value) => {
    if (typeof value !== "object" || value === null || typeof value.task !== "string") {
      throw new Error("input.task must be a string");
    }
    return value;
  },
  nodes: {
    ask: agent({ prompt: () => "Ask." }),
    done: compute({ run: ({ outputs }) => outputs.ask }),
  },
  edges: [{ from: "ask", to: "done" }],
});
`,
  );
}

describe("workflow validation", () => {
  it("reports a healthy workflow with its compiled graph", async () => {
    const project = await workflowProject();
    const filePath = await writeValidWorkflow(project.cwd);
    const result = await validateWorkflowRef(filePath, project);
    expect(result).toMatchObject({
      schema: WORKFLOW_VALIDATION_SCHEMA,
      ok: true,
      ref: filePath,
      input: "notProvided",
      workflow: {
        name: "healthy",
        startAt: "ask",
        nodes: 2,
        edges: 1,
        mounts: 0,
        path: filePath,
        sourceKind: "path",
      },
    });
    expect(result.diagnostics).toEqual([]);
  });

  it("validates a supplied input against the declared parser", async () => {
    const project = await workflowProject();
    const filePath = await writeValidWorkflow(project.cwd);
    const accepted = await validateWorkflowRef(filePath, { ...project, input: { task: "check" } });
    expect(accepted).toMatchObject({ ok: true, input: "validated" });
    expect(accepted.diagnostics).toEqual([]);

    const rejected = await validateWorkflowRef(filePath, { ...project, input: { task: 7 } });
    expect(rejected.ok).toBe(false);
    expect(rejected.input).toBe("invalid");
    expect(rejected.diagnostics).toEqual([
      {
        severity: "error",
        code: "invalidInput",
        message: "input.task must be a string",
        ref: filePath,
        workflow: "healthy",
        field: "input",
      },
    ]);
  });

  it("warns when an input is supplied without a declared parser", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "no-parser.workflow.ts",
      `import { compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "no-parser",
  startAt: "one",
  nodes: { one: compute({ run: () => 1 }) },
  edges: [],
});
`,
    );
    const result = await validateWorkflowRef(filePath, { ...project, input: { task: "x" } });
    expect(result.ok).toBe(true);
    expect(result.input).toBe("notDeclared");
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ severity: "warning", code: "inputUnvalidated", field: "input" }),
    ]);
    // A warning never turns a valid workflow into an invalid one.
    expect(result.diagnostics.filter((entry) => entry.severity === "error")).toEqual([]);
  });

  it("names an unknown workflow ref", async () => {
    const project = await workflowProject();
    const result = await validateWorkflowRef("no-such-workflow", project);
    expect(result.ok).toBe(false);
    expect(result.workflow).toBeNull();
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        severity: "error",
        code: "workflowRefUnknown",
        message: expect.stringContaining("no-such-workflow"),
      }),
    ]);
  });

  it("names an unreadable workflow path", async () => {
    const project = await workflowProject();
    const missing = path.join(project.cwd, "missing.workflow.ts");
    const result = await validateWorkflowRef(missing, project);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ code: "workflowRefUnknown", field: "path" }),
    ]);
  });

  it("names a module that cannot load", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "broken.workflow.ts",
      `import { defineWorkflow } from "missing-workflow-dependency";
export default defineWorkflow({});
`,
    );
    const result = await validateWorkflowRef(filePath, project);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "workflowLoadFailed",
        message: expect.stringContaining("missing-workflow-dependency"),
      }),
    ]);
  });

  it("names a module without a defineWorkflow default export", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "no-default.workflow.ts",
      "export const x = 1;\n",
    );
    const result = await validateWorkflowRef(filePath, project);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ code: "workflowDefaultExportMissing", field: "default" }),
    ]);
  });

  it("names a removed authoring field and its replacement", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "removed-field.workflow.ts",
      `import { coAgent, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "removed-field",
  startAt: "worker",
  nodes: {
    worker: coAgent({
      role: "worker",
      prompt: () => "Work.",
      projectCwd: ${JSON.stringify(project.cwd)},
      skillPath: "skills/worker",
    }),
  },
  edges: [],
});
`,
    );
    const result = await validateWorkflowRef(filePath, project);
    // `coAgent(...)` validates before the authored node id exists, so the
    // diagnostic names the node type in its message and carries the field.
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "removedAuthoringField",
        field: "skillPath",
        message: expect.stringContaining("use skills"),
      }),
    ]);
    expect(result.diagnostics[0]).not.toHaveProperty("nodeId");
  });

  it("names an unknown node type", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "unknown-type.workflow.ts",
      `import { defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "unknown-type",
  startAt: "one",
  nodes: { one: { nodeType: "teleport" } },
  edges: [],
});
`,
    );
    const result = await validateWorkflowRef(filePath, project);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ code: "unknownNodeType", nodeId: "one", field: "nodeType" }),
    ]);
  });

  it("names an invalid node field", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "invalid-field.workflow.ts",
      `import { compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "invalid-field",
  startAt: "one",
  nodes: { one: compute({ run: () => 1, timeoutMs: -5 }) },
  edges: [],
});
`,
    );
    const result = await validateWorkflowRef(filePath, project);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "invalidNodeField",
        field: "timeoutMs",
        message: expect.stringContaining("node compute timeoutMs"),
      }),
    ]);
  });

  it("names a static co-agent skill path as a node-scoped diagnostic", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "skill-path.workflow.ts",
      `import { coAgent, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "skill-path",
  startAt: "review",
  nodes: {
    review: coAgent({
      prompt: () => "Review.",
      projectCwd: ${JSON.stringify(project.cwd)},
      skills: ["skills/missing"],
      reportData: "none",
    }),
  },
  edges: [],
});
`,
    );
    const result = await validateWorkflowRef(filePath, project);
    expect(result.ok).toBe(false);
    // A static skill path is a filesystem check, but its failure is attributed
    // like every other authoring fault: the mounted node and the `skills` field.
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "invalidNodeField",
        nodeId: "review",
        field: "skills",
        workflow: "skill-path",
        message: expect.stringMatching(
          /^Co-agent node review skill "skills\/missing" resolved to .* does not exist$/u,
        ),
      }),
    ]);
  });

  it("reports every unreachable node as its own diagnostic", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "unreachable.workflow.ts",
      `import { compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "unreachable",
  startAt: "one",
  nodes: {
    one: compute({ run: () => 1 }),
    two: compute({ run: () => 2 }),
    three: compute({ run: () => 3 }),
  },
  edges: [],
});
`,
    );
    const result = await validateWorkflowRef(filePath, project);
    expect(result.diagnostics.map((entry) => [entry.code, entry.nodeId])).toEqual([
      ["unreachableNode", "two"],
      ["unreachableNode", "three"],
    ]);
    // Each diagnostic names its own node, so a reporter never repeats the
    // aggregated list once per fault.
    expect(result.diagnostics.map((entry) => entry.message)).toEqual([
      'Node "two" is unreachable from "one"',
      'Node "three" is unreachable from "one"',
    ]);
  });

  it("sorts diagnostics into the published reporting order, stable within a code", () => {
    const diagnostic = (code: WorkflowDiagnosticCode) => ({ code });
    const sorted = sortWorkflowDiagnostics([
      diagnostic("invalidInput"),
      diagnostic("unreachableNode"),
      diagnostic("invalidNodeField"),
      diagnostic("workflowRefUnknown"),
      diagnostic("unreachableNode"),
    ]);
    expect(sorted.map((entry) => entry.code)).toEqual([
      "workflowRefUnknown",
      "invalidNodeField",
      "unreachableNode",
      "unreachableNode",
      "invalidInput",
    ]);
  });

  it("treats an explicit undefined input as omitted", async () => {
    const project = await workflowProject();
    const filePath = await writeValidWorkflow(project.cwd);
    const result = await validateWorkflowRef(filePath, { ...project, input: undefined });
    expect(result.input).toBe("notProvided");
    expect(result.diagnostics).toEqual([]);
  });

  it("reports that a supplied input was never validated when the workflow did not load", async () => {
    const project = await workflowProject();
    const result = await validateWorkflowRef("absent-workflow", { ...project, input: {} });
    expect(result.input).toBe("notValidated");
    expect(renderWorkflowValidationReport(result)).toContain(
      "input: supplied, but the workflow did not load",
    );
  });

  it("names an exit that references a non-terminal node", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "invalid-exit.workflow.ts",
      `import { compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "invalid-exit",
  startAt: "one",
  nodes: {
    one: compute({ run: () => 1 }),
    two: compute({ run: () => 2 }),
  },
  exits: { done: { from: "one" } },
  edges: [{ from: "one", to: "two" }],
});
`,
    );
    const result = await validateWorkflowRef(filePath, project);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "invalidExit",
        nodeId: "one",
        field: "exits.done.from",
        message: expect.stringContaining("must reference a terminal node"),
      }),
    ]);
  });

  it("names an included workflow's terminal nodes by their mounted ids", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "child-no-exit.workflow.ts",
      `import { compute, defineWorkflow, includeWorkflow } from ${INDEX};
const child = defineWorkflow({
  name: "child",
  startAt: "work",
  nodes: {
    work: compute({ run: () => 1 }),
    extra: compute({ run: () => 2 }),
  },
  exits: { done: { from: "work" } },
  edges: [],
});
export default defineWorkflow({
  name: "child-no-exit",
  startAt: "seed",
  nodes: { seed: compute({ run: () => 1 }) },
  includes: { child: includeWorkflow(child) },
  edges: [{ from: "seed", to: "child" }],
});
`,
    );
    const result = await validateWorkflowRef(filePath, project);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "missingTerminalExit",
        nodeId: "child/extra",
        field: "exits",
        message: expect.stringContaining("child/extra"),
      }),
    ]);
  });

  it("names an include's unreachable node by its mounted id", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "child-unreachable.workflow.ts",
      `import { compute, defineWorkflow, includeWorkflow } from ${INDEX};
const child = defineWorkflow({
  name: "child",
  startAt: "work",
  nodes: {
    work: compute({ run: () => 1 }),
    extra: compute({ run: () => 2 }),
  },
  exits: { done: { from: "work" }, other: { from: "extra" } },
  edges: [],
});
export default defineWorkflow({
  name: "child-unreachable",
  startAt: "seed",
  nodes: { seed: compute({ run: () => 1 }) },
  includes: { child: includeWorkflow(child) },
  edges: [{ from: "seed", to: "child" }],
});
`,
    );
    const result = await validateWorkflowRef(filePath, project);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "unreachableNode",
        nodeId: "child/extra",
        message: 'Node "child/extra" is unreachable from "child/work"',
      }),
    ]);
  });

  it("keeps an included module's own authoring code and field", async () => {
    const project = await workflowProject();
    await writeWorkflow(
      project.cwd,
      "broken-child.workflow.ts",
      `import { compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "broken-child",
  startAt: "1bad",
  nodes: { "1bad": compute({ run: () => 1 }) },
  exits: { done: { from: "1bad" } },
  edges: [],
});
`,
    );
    const filePath = await writeWorkflow(
      project.cwd,
      "broken-parent.workflow.ts",
      `import { compute, defineWorkflow, includeWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "broken-parent",
  startAt: "seed",
  nodes: { seed: compute({ run: () => 1 }) },
  includes: { child: includeWorkflow({ workflow: "./broken-child.workflow.ts" }) },
  edges: [{ from: "seed", to: "child" }],
});
`,
    );
    const result = await validateWorkflowRef(filePath, project);
    // The child resolved and is itself broken, so the fault is its own code,
    // re-scoped to the mount that pulled it in, not `workflowIncludeUnresolvable`.
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "invalidNodeField",
        nodeId: "child/1bad",
        field: "id",
      }),
    ]);
  });

  it("names a module that cannot load inside an include", async () => {
    const project = await workflowProject();
    await writeWorkflow(
      project.cwd,
      "unloadable-child.workflow.ts",
      `import { defineWorkflow } from "missing-child-dependency";
export default defineWorkflow({});
`,
    );
    const filePath = await writeWorkflow(
      project.cwd,
      "unloadable-parent.workflow.ts",
      `import { compute, defineWorkflow, includeWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "unloadable-parent",
  startAt: "seed",
  nodes: { seed: compute({ run: () => 1 }) },
  includes: { child: includeWorkflow({ workflow: "./unloadable-child.workflow.ts" }) },
  edges: [{ from: "seed", to: "child" }],
});
`,
    );
    const result = await validateWorkflowRef(filePath, project);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "workflowLoadFailed",
        nodeId: "child",
        message: expect.stringContaining("missing-child-dependency"),
      }),
    ]);
  });

  it("still reports a ref that names no workflow as an include fault", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "absent-include.workflow.ts",
      `import { compute, defineWorkflow, includeWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "absent-include",
  startAt: "seed",
  nodes: { seed: compute({ run: () => 1 }) },
  includes: { child: includeWorkflow({ workflow: "./absent-child.workflow.ts" }) },
  edges: [{ from: "seed", to: "child" }],
});
`,
    );
    const result = await validateWorkflowRef(filePath, project);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "workflowIncludeUnresolvable",
        nodeId: "child",
        field: "includes",
      }),
    ]);
  });

  it("names a missing start node", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "missing-start.workflow.ts",
      `import { compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "missing-start",
  startAt: "absent",
  nodes: { one: compute({ run: () => 1 }) },
  edges: [],
});
`,
    );
    const result = await validateWorkflowRef(filePath, project);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ code: "missingStartNode", field: "startAt" }),
    ]);
  });

  it("names a node with more than one outgoing edge", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "two-edges.workflow.ts",
      `import { compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "two-edges",
  startAt: "one",
  nodes: {
    one: compute({ run: () => 1 }),
    two: compute({ run: () => 2 }),
    three: compute({ run: () => 3 }),
  },
  edges: [
    { from: "one", to: "two" },
    { from: "one", to: "three" },
  ],
});
`,
    );
    const result = await validateWorkflowRef(filePath, project);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ code: "multipleOutgoingEdges", nodeId: "one", field: "edges" }),
    ]);
  });

  it("names an edge target that no node declares", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "unknown-target.workflow.ts",
      `import { compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "unknown-target",
  startAt: "one",
  nodes: { one: compute({ run: () => 1 }) },
  edges: [{ from: "one", to: "absent" }],
});
`,
    );
    const result = await validateWorkflowRef(filePath, project);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "unknownNodeReference",
        nodeId: "absent",
        message: expect.stringContaining("absent"),
      }),
    ]);
  });

  it("names a co-agent node whose static skill path is unusable", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "bad-skill.workflow.ts",
      `import { coAgent, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "bad-skill",
  startAt: "worker",
  nodes: {
    worker: coAgent({
      role: "worker",
      prompt: () => "Work.",
      projectCwd: ${JSON.stringify(project.cwd)},
      skills: ["skills/missing"],
      reportData: "none",
    }),
  },
  edges: [],
});
`,
    );
    const result = await validateWorkflowRef(filePath, project);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "invalidNodeField",
        nodeId: "worker",
        field: "skills",
        message: expect.stringContaining('"skills/missing"'),
      }),
    ]);
  });

  it("names a node that is not an object", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "node-not-object.workflow.ts",
      `import { defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "node-not-object",
  startAt: "one",
  nodes: { one: null },
  edges: [],
});
`,
    );
    const result = await validateWorkflowRef(filePath, project);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "invalidNodeField",
        nodeId: "one",
        field: "node",
        message: expect.stringContaining("node one must be an object"),
      }),
    ]);
  });

  it("names an exit entry that is not an object", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "exit-not-object.workflow.ts",
      `import { compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "exit-not-object",
  startAt: "one",
  nodes: { one: compute({ run: () => 1 }) },
  exits: { done: null },
  edges: [],
});
`,
    );
    const result = await validateWorkflowRef(filePath, project);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "invalidNodeField",
        field: "exits.done",
        message: expect.stringContaining("exit done must be an object"),
      }),
    ]);
  });

  it("names a duplicate node id for an include mount", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "duplicate.workflow.ts",
      `import { compute, defineWorkflow, includeWorkflow } from ${INDEX};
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
    );
    const result = await validateWorkflowRef(filePath, project);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ code: "duplicateNodeId", nodeId: "work", field: "includes" }),
    ]);
  });

  it("names an included workflow without exits", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "no-exits.workflow.ts",
      `import { compute, defineWorkflow, includeWorkflow } from ${INDEX};
const child = defineWorkflow({
  name: "child",
  startAt: "work",
  nodes: { work: compute({ run: () => 1 }) },
  edges: [],
});
export default defineWorkflow({
  name: "no-exits",
  startAt: "seed",
  nodes: { seed: compute({ run: () => 1 }) },
  includes: { child: includeWorkflow(child) },
  edges: [{ from: "seed", to: "child" }],
});
`,
    );
    const result = await validateWorkflowRef(filePath, project);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ code: "workflowWithoutExits", nodeId: "child", field: "exits" }),
    ]);
  });

  it("names an include contract mismatch", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "contract.workflow.ts",
      `import { compute, defineWorkflow, includeWorkflow } from ${INDEX};
const child = defineWorkflow({
  name: "child",
  startAt: "work",
  nodes: { work: compute({ run: () => 1 }) },
  exits: { done: { from: "work" } },
  edges: [],
});
export default defineWorkflow({
  name: "contract",
  startAt: "seed",
  nodes: { seed: compute({ run: () => 1 }) },
  includes: {
    child: includeWorkflow({
      workflow: child,
      contract: defineWorkflow({
        name: "contract-child",
        startAt: "work",
        nodes: { work: compute({ run: () => 1 }) },
        exits: { other: { from: "work" } },
        edges: [],
      }),
    }),
  },
  edges: [{ from: "seed", to: "child" }],
});
`,
    );
    const result = await validateWorkflowRef(filePath, project);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "workflowIncludeContractMismatch",
        nodeId: "child",
        field: "exits",
      }),
    ]);
  });

  it("names an include source cycle", async () => {
    const project = await workflowProject();
    await writeWorkflow(
      project.cwd,
      "cycle-a.workflow.ts",
      `import { compute, defineWorkflow, includeWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "cycle-a",
  startAt: "work",
  nodes: { work: compute({ run: () => 1 }) },
  includes: { b: includeWorkflow({ workflow: "./cycle-b.workflow.ts" }) },
  exits: { done: { from: "work" } },
  edges: [],
});
`,
    );
    await writeWorkflow(
      project.cwd,
      "cycle-b.workflow.ts",
      `import { compute, defineWorkflow, includeWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "cycle-b",
  startAt: "work",
  nodes: { work: compute({ run: () => 1 }) },
  includes: { a: includeWorkflow({ workflow: "./cycle-a.workflow.ts" }) },
  exits: { done: { from: "work" } },
  edges: [],
});
`,
    );
    const result = await validateWorkflowRef(
      path.join(project.cwd, "cycle-a.workflow.ts"),
      project,
    );
    expect(result.diagnostics).toEqual([expect.objectContaining({ code: "workflowIncludeCycle" })]);
  });

  it("names a malformed edge with no node scope", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "bad-edge.workflow.ts",
      `import { compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "bad-edge",
  startAt: "one",
  nodes: { one: compute({ run: () => 1 }) },
  edges: [{ from: "", to: "one" }],
});
`,
    );
    const result = await validateWorkflowRef(filePath, project);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ code: "invalidWorkflowDefinition" }),
    ]);
    expect(result.diagnostics[0]).not.toHaveProperty("nodeId");
    expect(result.diagnostics[0]).not.toHaveProperty("field");
    // A workflow-level fault prints without a node or field location.
    expect(renderWorkflowValidationReport(result)).toContain(
      "error [invalidWorkflowDefinition]: Invalid workflow definition: edge 0 requires a from node id",
    );
  });

  it("classifies a mounted source that cannot be read as a load failure", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "stale-source.workflow.ts",
      `import { compute, defineWorkflow, includeWorkflow } from ${INDEX};
const child = defineWorkflow({
  name: "stale-child",
  source: "file:///absent/stale-child.workflow.ts",
  startAt: "work",
  nodes: { work: compute({ run: () => 1 }) },
  exits: { done: { from: "work" } },
  edges: [],
});
export default defineWorkflow({
  name: "stale-source",
  startAt: "seed",
  nodes: { seed: compute({ run: () => 1 }) },
  includes: { child: includeWorkflow(child) },
  edges: [{ from: "seed", to: "child" }],
});
`,
    );
    // The included definition resolved, and its own declared source file is
    // unreadable: that is a load failure of the mounted workflow.
    const result = await validateWorkflowRef(filePath, project);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "workflowLoadFailed",
        nodeId: "child",
        message: expect.stringContaining("stale-child.workflow.ts"),
      }),
    ]);
  });

  it("classifies a source that is not a file URL as a definition fault", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "bad-source.workflow.ts",
      `import { compute, defineWorkflow, includeWorkflow } from ${INDEX};
const child = defineWorkflow({
  name: "bad-source-child",
  source: "relative/child.workflow.ts",
  startAt: "work",
  nodes: { work: compute({ run: () => 1 }) },
  exits: { done: { from: "work" } },
  edges: [],
});
export default defineWorkflow({
  name: "bad-source",
  startAt: "seed",
  nodes: { seed: compute({ run: () => 1 }) },
  includes: { child: includeWorkflow(child) },
  edges: [{ from: "seed", to: "child" }],
});
`,
    );
    const result = await validateWorkflowRef(filePath, project);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "invalidWorkflowDefinition",
        nodeId: "child",
        field: "source",
        message: expect.stringContaining("source must be a file URL"),
      }),
    ]);
  });

  it("reports a failure the validators do not classify without losing its message", async () => {
    const project = await workflowProject();
    const filePath = await writeWorkflow(
      project.cwd,
      "unclassified.workflow.ts",
      `import { compute, defineWorkflow, includeWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "unclassified",
  startAt: "seed",
  nodes: { seed: compute({ run: () => 1 }) },
  // A mount value that is not a workflow definition: composition aborts on it
  // outside the authoring checks, so the message is reported unchanged.
  includes: {
    child: {
      workflow: { name: "not-a-workflow", startAt: "work", exits: { done: { from: "work" } } },
    },
  },
  edges: [{ from: "seed", to: "child" }],
});
`,
    );
    const result = await validateWorkflowRef(filePath, project);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({
        code: "workflowValidationFailed",
        message: expect.stringMatching(/Cannot convert undefined or null to object/),
      }),
    ]);
  });

  it("renders every diagnostic and the input state", async () => {
    const project = await workflowProject();
    const filePath = await writeValidWorkflow(project.cwd);
    const warnings = await validateWorkflowRef(filePath, { ...project, input: { task: "x" } });
    const text = renderWorkflowValidationReport(warnings);
    expect(text).toContain('Workflow "healthy" is valid.');
    expect(text).toContain("workflow: healthy (2 nodes, 1 edge, 0 mounted workflows)");
    expect(text).toContain("input: validated against the declared parser");
    expect(text).not.toContain("error [");

    const invalid = await validateWorkflowRef(filePath, { ...project, input: { task: 1 } });
    expect(renderWorkflowValidationReport(invalid)).toContain(
      'Workflow "healthy" is invalid: 1 error, 0 warnings.',
    );

    const unknown = await validateWorkflowRef("absent-workflow", project);
    const unknownText = renderWorkflowValidationReport(unknown);
    expect(unknownText).toContain('Workflow "absent-workflow" is invalid');
    expect(unknownText).not.toContain("startAt:");
    expect(unknownText).toContain("input: not provided");
  });

  it("resolves a discovered workflow by name", async () => {
    const project = await workflowProject();
    const dir = path.join(project.cwd, ".pi", "workflows");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "named.workflow.ts"),
      `import { compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "named",
  startAt: "one",
  nodes: { one: compute({ run: () => 1 }) },
  edges: [],
});
`,
    );
    const result = await validateWorkflowRef("named", project);
    expect(result).toMatchObject({ ok: true, workflow: { name: "named", sourceKind: "project" } });
  });

  it("resolves a built-in ref only when the caller supplies the catalog", async () => {
    const project = await workflowProject();
    const builtin = await validateWorkflowRef("builtin:plain-summary", {
      ...project,
      catalog: builtinWorkflowCatalog,
    });
    expect(builtin).toMatchObject({ ok: true, workflow: { sourceKind: "builtin" } });
    const withoutCatalog = await validateWorkflowRef("builtin:plain-summary", project);
    expect(withoutCatalog.diagnostics).toEqual([
      expect.objectContaining({ code: "workflowRefUnknown" }),
    ]);
  });

  it("is deterministic and reports every fault without truncation", async () => {
    const project = await workflowProject();
    const names = Array.from({ length: 60 }, (_value, index) => `n${index}`);
    const filePath = await writeWorkflow(
      project.cwd,
      "many.workflow.ts",
      `import { compute, defineWorkflow } from ${INDEX};
export default defineWorkflow({
  name: "many",
  startAt: "one",
  nodes: {
    one: compute({ run: () => 1 }),
${names.map((name) => `    ${name}: compute({ run: () => 1 }),`).join("\n")}
  },
  edges: [],
});
`,
    );
    const first = await validateWorkflowRef(filePath, project);
    const second = await validateWorkflowRef(filePath, project);
    expect(second).toEqual(first);
    expect(first.diagnostics).toHaveLength(60);
    const report = renderWorkflowValidationReport(first);
    for (const name of names) expect(report).toContain(`node ${JSON.stringify(name)}`);
  });

  it("publishes every diagnostic code the reporting surfaces accept", () => {
    // One list, one derived type, one guard: the tool and CLI accept only this
    // vocabulary, so a code can never be thrown by a validator and silently
    // fall back to a generic message.
    expect(new Set(WORKFLOW_DIAGNOSTIC_CODES).size).toBe(WORKFLOW_DIAGNOSTIC_CODES.length);
    for (const code of WORKFLOW_DIAGNOSTIC_CODES) {
      expect(isWorkflowDiagnosticCode(code)).toBe(true);
    }
    expect(isWorkflowDiagnosticCode("workflowSomethingElse")).toBe(false);
    expect(isWorkflowDiagnosticCode(undefined)).toBe(false);
    expect(isWorkflowDiagnosticCode(7)).toBe(false);
  });
});
