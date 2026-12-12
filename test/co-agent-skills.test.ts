import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { authoringError, isWorkflowAuthoringError } from "../src/workflows/authoring-error.js";
import { coAgentSkillProblem, resolveCoAgentSkills } from "../src/workflows/co-agent/skills.js";
import { compileWorkflowDefinition } from "../src/workflows/composition.js";
import { coAgent, compute, defineWorkflow, includeWorkflow } from "../src/workflows/definition.js";
import { WorkflowEngine } from "../src/workflows/engine.js";
import { validateWorkflowDefinition } from "../src/workflows/graph.js";
import { WorkflowRunStore } from "../src/workflows/store.js";
import type { CoAgentNodeDefinition } from "../src/workflows/types.js";
import { createScenarioClient } from "./co-agent-helpers.js";
import { makeStateDatabasePath, makeTempDir, ScriptedExecutor } from "./helpers.js";

/**
 * HCO-148: `co-agent.skills` is a list of filesystem paths, never skill names.
 *
 * Shape is checked at definition time. A path is resolved and checked where the
 * worker directory is known: `validateWorkflowDefinition` for a static
 * `projectCwd`, and the pre-launch step for a resolver. A failed check must
 * leave no worker and no launch row.
 */

function writeSkill(dir: string, name = "SKILL.md"): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, name), `# ${path.basename(dir)}\n`);
}

function node(projectCwd: string, skills: string[]) {
  return coAgent({
    role: "reviewer",
    prompt: () => "Review the change",
    projectCwd,
    skills,
    reportData: "none",
  });
}

describe("co-agent skill path contract", () => {
  it("rejects non-path shapes at definition time", () => {
    expect(() =>
      coAgent({
        prompt: () => "p",
        projectCwd: "/repo",
        skills: "reviewer" as never,
        reportData: "none",
      }),
    ).toThrow(/skills must be an array of filesystem paths/);
    expect(() =>
      coAgent({
        prompt: () => "p",
        projectCwd: "/repo",
        skills: ["reviewer", "reviewer"],
        reportData: "none",
      }),
    ).toThrow(/skills lists "reviewer" more than once/);
    expect(() =>
      coAgent({
        prompt: () => "p",
        projectCwd: "/repo",
        skills: ["../reviewer"],
        reportData: "none",
      }),
    ).toThrow(/must not contain a '\.\.' segment/);
  });

  it("resolves absolute and project-relative paths against projectCwd", async () => {
    const project = await makeTempDir("skill-project");
    const outside = await makeTempDir("skill-absolute");
    writeSkill(path.join(project, "skills", "relative"));
    writeSkill(path.join(outside, "absolute"));
    const built = node(project, ["skills/relative", path.join(outside, "absolute")]);
    expect(resolveCoAgentSkills(built, project, "review")).toEqual([
      path.join(project, "skills", "relative"),
      path.join(outside, "absolute"),
    ]);
  });

  it("accepts the Pi standalone Markdown skill path form", async () => {
    const project = await makeTempDir("skill-markdown-project");
    const file = path.join(project, "standalone.md");
    writeFileSync(file, "---\nname: standalone\ndescription: test\n---\n");
    expect(resolveCoAgentSkills(node(project, ["standalone.md"]), project, "review")).toEqual([
      file,
    ]);
  });

  it("names the node, entry, resolved path, and violation for every unusable path", async () => {
    const project = await makeTempDir("skill-invalid-project");
    const file = path.join(project, "file.txt");
    writeFileSync(file, "not a skill");
    mkdirSync(path.join(project, "empty-dir"));
    const cases: Array<[string, RegExp]> = [
      ["missing", /does not exist/],
      ["file.txt", /must be a directory containing SKILL\.md or a Markdown skill file/],
      ["empty-dir", /is a directory without a SKILL\.md file/],
    ];
    for (const [entry, violation] of cases) {
      const resolved = path.join(project, entry);
      expect(() => resolveCoAgentSkills(node(project, [entry]), project, "review")).toThrow(
        new RegExp(
          `^Co-agent node review skill ${escape(JSON.stringify(entry))} resolved to ${escape(JSON.stringify(resolved))} ${violation.source}$`,
        ),
      );
    }
  });

  it("names the node, entry, and resolved path when the filesystem refuses the probe", async () => {
    const project = await makeTempDir("skill-probe-project");
    symlinkSync("loop-b", path.join(project, "loop-a"));
    symlinkSync("loop-a", path.join(project, "loop-b"));
    // `throwIfNoEntry: false` suppresses only a missing entry. ELOOP and
    // ENAMETOOLONG still throw from statSync, and a raw fs error would name
    // neither the node nor the authored entry.
    const cases: Array<[string, string]> = [
      ["loop-a", "ELOOP"],
      [`${"a".repeat(300)}.md`, "ENAMETOOLONG"],
    ];
    for (const [entry, code] of cases) {
      const resolved = path.join(project, entry);
      expect(() => resolveCoAgentSkills(node(project, [entry]), project, "review")).toThrow(
        new RegExp(
          `^Co-agent node review skill ${escape(JSON.stringify(entry))} resolved to ${escape(JSON.stringify(resolved))} could not be inspected: ${code}$`,
        ),
      );
    }
  });

  it("rejects two spellings that resolve to the same skill", async () => {
    const project = await makeTempDir("skill-duplicate-project");
    const skill = path.join(project, "skills", "a");
    writeSkill(skill);
    expect(() =>
      resolveCoAgentSkills(node(project, ["skills/a", skill]), project, "review"),
    ).toThrow(/skills resolve .*more than once/);
  });

  it("rejects traversal out of the worker directory", async () => {
    const project = await makeTempDir("skill-escape-project");
    // A `..` segment is rejected before resolution, even when it lands inside.
    expect(() => resolveCoAgentSkills(node(project, ["../x"]), project, "review")).toThrow(
      /must not contain a '\.\.' segment/,
    );
    expect(() =>
      resolveCoAgentSkills(node(project, ["skills/../../x"]), project, "review"),
    ).toThrow(/must not contain a '\.\.' segment/);
  });

  it("keeps every skill in one node and validates each", async () => {
    const project = await makeTempDir("skill-multiple-project");
    writeSkill(path.join(project, "skills", "a"));
    writeSkill(path.join(project, "skills", "b"));
    expect(
      resolveCoAgentSkills(node(project, ["skills/a", "skills/b"]), project, "review"),
    ).toHaveLength(2);
    expect(() =>
      resolveCoAgentSkills(node(project, ["skills/a", "skills/missing"]), project, "review"),
    ).toThrow(/"skills\/missing".*does not exist/);
  });
});

describe("co-agent skill path validation before a run or launch", () => {
  it("fails workflow validate and start for a statically knowable bad skill", async () => {
    const project = await makeTempDir("skill-static-project");
    const workflow = defineWorkflow({
      name: "skill-static",
      startAt: "review",
      nodes: { review: node(project, ["skills/missing"]) },
      edges: [],
    });
    // defineWorkflow only sees the shape; start/validate checks the filesystem.
    expect(() => validateWorkflowDefinition(workflow)).toThrow(
      /Co-agent node review skill "skills\/missing".*does not exist/,
    );

    const harness = await createScenarioClient({ actions: [], workspace: project });
    const store = new WorkflowRunStore(await makeStateDatabasePath("skill-static-state"));
    try {
      const engine = new WorkflowEngine({
        executor: new ScriptedExecutor(),
        store,
        coAgent: { client: harness.client, waitSliceMs: 10 },
      });
      await expect(engine.run(workflow, {}, { runId: "run-skill-static" })).rejects.toThrow(
        /skill "skills\/missing".*does not exist/,
      );
      expect(harness.calls.spawns).toEqual([]);
      expect(store.findCoAgentAttempt("run-skill-static", "review")).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it("reports a static path failure as a node-scoped authoring fault", async () => {
    const project = await makeTempDir("skill-authoring-project");
    writeSkill(path.join(project, "skills", "a"));
    const workflow = defineWorkflow({
      name: "skill-authoring",
      startAt: "review",
      nodes: { review: node(project, ["skills/missing"]) },
      edges: [],
    });
    const duplicated = node(project, ["skills/a", path.join(project, "skills", "a")]);

    for (const [broken, message] of [
      [workflow, /skill "skills\/missing" resolved to .* does not exist$/],
      [
        defineWorkflow({
          name: "skill-dup",
          startAt: "review",
          nodes: { review: duplicated },
          edges: [],
        }),
        /skills resolve .* more than once$/,
      ],
    ] as const) {
      let caught: unknown;
      try {
        validateWorkflowDefinition(broken);
      } catch (error) {
        caught = error;
      }
      if (!isWorkflowAuthoringError(caught)) {
        throw new Error("expected a node-scoped authoring error");
      }
      // The runtime message is unchanged; the fault is now attributable.
      expect(caught.message).toMatch(message);
      expect(caught.code).toBe("invalidNodeField");
      expect(caught.nodeId).toBe("review");
      expect(caught.field).toBe("skills");
    }
  });

  it("keeps an authoring fault and classifies only an unexpected throw", async () => {
    // The skill check already raises a node- and field-scoped authoring fault.
    // Re-wrapping it would drop its code, location, and cause for no gain.
    const authored = authoringError("already located", {
      code: "removedAuthoringField",
      nodeId: "work",
      field: "workerRetention",
    });
    expect(coAgentSkillProblem(authored, "work")).toBe(authored);

    const classified = coAgentSkillProblem(new TypeError("unexpected probe fault"), "work");
    expect(classified).toMatchObject({
      code: "invalidNodeField",
      nodeId: "work",
      field: "skills",
      message: "unexpected probe fault",
    });
  });

  it("fails a dynamic projectCwd before the launch intent and spawns nothing", async () => {
    const project = await makeTempDir("skill-dynamic-project");
    const workflow = defineWorkflow({
      name: "skill-dynamic",
      startAt: "work",
      nodes: {
        work: coAgent({
          role: "reviewer",
          prompt: () => "Review the change",
          // The resolved directory exists and has no skill, which only the
          // runtime can discover: definition validation must not guess it.
          projectCwd: () => project,
          skills: ["skills/missing"],
          reportData: "none",
        }),
      },
      edges: [],
    });
    expect(() => validateWorkflowDefinition(workflow)).not.toThrow();

    const harness = await createScenarioClient({ actions: [], workspace: project });
    const store = new WorkflowRunStore(await makeStateDatabasePath("skill-dynamic-state"));
    try {
      const engine = new WorkflowEngine({
        executor: new ScriptedExecutor(),
        store,
        coAgent: { client: harness.client, waitSliceMs: 10 },
      });
      const { runId, state } = await engine.run(workflow, {}, { runId: "run-skill-dynamic" });
      expect(state.status).toBe("failed");
      expect(state.error).toMatch(/Co-agent node work skill "skills\/missing".*does not exist/);
      expect(harness.calls.spawns).toEqual([]);
      expect(store.findCoAgentAttempt(runId, "work")).toBeUndefined();
      const events = (store.readRun(runId, { includeTrace: true })?.traceEvents ?? []).map(
        (event) => event.type,
      );
      expect(events.filter((type) => type.startsWith("co_agent_launch"))).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("carries and validates skills on a composed node definition", async () => {
    const project = await makeTempDir("skill-composed-project");
    writeSkill(path.join(project, "skills", "reviewer"));
    const child = defineWorkflow({
      name: "skill-composed-child",
      startAt: "review",
      exits: { done: { from: "review", validate: (value: unknown) => value } },
      nodes: { review: node(project, ["skills/reviewer"]) },
      edges: [],
    });
    const parent = defineWorkflow({
      name: "skill-composed-parent",
      startAt: "start",
      nodes: { start: compute({ run: () => null }) },
      includes: { child: includeWorkflow(child) },
      edges: [{ from: "start", to: "child" }],
    });
    const compiled = compileWorkflowDefinition(parent);
    const mounted = compiled.nodes["child/review"] as CoAgentNodeDefinition;
    expect(mounted.skills).toEqual(["skills/reviewer"]);
    expect(() => validateWorkflowDefinition(parent)).not.toThrow();

    // The same composed node fails once its authored path is unusable.
    const broken = defineWorkflow({
      name: "skill-composed-broken",
      startAt: "review",
      exits: { done: { from: "review", validate: (value: unknown) => value } },
      nodes: { review: node(project, ["skills/missing"]) },
      edges: [],
    });
    const brokenParent = defineWorkflow({
      name: "skill-composed-broken-parent",
      startAt: "start",
      nodes: { start: compute({ run: () => null }) },
      includes: { child: includeWorkflow(broken) },
      edges: [{ from: "start", to: "child" }],
    });
    expect(() => validateWorkflowDefinition(brokenParent)).toThrow(
      /Co-agent node child\/review skill "skills\/missing".*does not exist/,
    );
  });
});

function escape(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
