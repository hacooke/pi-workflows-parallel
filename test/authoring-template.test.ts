import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resolveNext } from "../src/workflows/graph.js";
import { lintWorkflowDefinition } from "../src/workflows/lint.js";
import { loadWorkflowFile } from "../src/workflows/loader.js";
import type { CoAgentNodeDefinition, ComputeNodeDefinition } from "../src/workflows/types.js";
import { validateWorkflowRef } from "../src/workflows/validate.js";

/**
 * Focused test scaffold for an authored workflow, exercised against the shipped
 * authoring template. Copy this file next to a workflow and keep the same
 * checks: the file validates, lint reports nothing, the input parser accepts
 * its own shape and rejects a bad one, and every route leads to a declared
 * terminal node. A co-agent node is asserted at the definition level, because
 * spawning a real worker is a manual suite.
 */

const root = path.resolve(import.meta.dirname, "..");
const TEMPLATE = path.join(root, "examples", "workflows", "authoring-template.workflow.ts");

describe("authoring template", () => {
  it("validates with the workflow validate action and no manual edits", async () => {
    const result = await validateWorkflowRef(TEMPLATE, { cwd: root });
    expect(result.diagnostics).toEqual([]);
    expect(result).toMatchObject({
      ok: true,
      input: "notProvided",
      workflow: { name: "replace-me", startAt: "work", nodes: 2, edges: 1, mounts: 0 },
    });
  });

  it("reports no lint diagnostics", async () => {
    const workflow = await loadWorkflowFile(TEMPLATE);
    expect(lintWorkflowDefinition(workflow, TEMPLATE)).toEqual([]);
  });

  it("demonstrates the mandatory report contract, the fixed skill path, and the role", async () => {
    const workflow = await loadWorkflowFile(TEMPLATE);
    const work = workflow.nodes.work as CoAgentNodeDefinition;
    expect(work).toMatchObject({
      nodeType: "co-agent",
      role: "worker",
      allowedTools: ["read", "write", "edit", "bash", "grep", "find", "ls"],
      reportSchema: { type: "object", required: ["summary", "changedFiles"] },
      reportExample: { summary: expect.any(String), changedFiles: [] },
    });
    // A skill entry is a path, not a name, and the worker directory is resolved
    // per attempt, so the filesystem check runs before the worker starts.
    expect(work.skills).toEqual(["skills/replace-me"]);
    expect(typeof work.projectCwd).toBe("function");
    expect(typeof work.prompt).toBe("function");
  });

  it("has one explicit terminal path and no dangling outgoing edge", async () => {
    const workflow = await loadWorkflowFile(TEMPLATE);
    expect(resolveNext(workflow.edges, "work", undefined, undefined)).toBe("summary");
    expect(workflow.edges.filter((edge) => edge.from === "summary")).toEqual([]);
    const summary = workflow.nodes.summary as ComputeNodeDefinition;
    expect(
      summary.run({
        input: undefined,
        outputs: { work: { summary: "done", changedFiles: [] } },
        results: {},
        state: {} as never,
        signal: new AbortController().signal,
      }),
    ).toEqual({ report: { summary: "done", changedFiles: [] } });
  });

  it("accepts the documented input and rejects a malformed one", async () => {
    const projectCwd = await fs.mkdtemp(path.join(os.tmpdir(), "pw-template-"));
    const workflow = await loadWorkflowFile(TEMPLATE);
    const input = {
      task: "Fix the parser.",
      projectCwd,
      scope: `Only ${projectCwd}. Allowed: edit files and run tests.`,
    };
    expect(workflow.input?.(input)).toMatchObject({
      task: "Fix the parser.",
      projectCwd,
      authority: {
        commit: false,
        push: false,
        openPullRequest: false,
        merge: false,
        release: false,
        deploy: false,
      },
    });
    expect(() => workflow.input?.({ ...input, projectCwd: "relative/path" })).toThrow(
      /projectCwd must be an absolute path/,
    );
    expect(() => workflow.input?.({ ...input, unexpected: true })).toThrow(
      /unknown input field: unexpected/,
    );
    expect(() =>
      workflow.input?.({
        ...input,
        authority: { commit: "yes" },
      }),
    ).toThrow(/authority.commit must be a boolean/);
  });

  it("tells the worker the task, the scope, and the exact authority", async () => {
    const workflow = await loadWorkflowFile(TEMPLATE);
    const work = workflow.nodes.work as CoAgentNodeDefinition;
    const prompt = await work.prompt({
      input: {
        task: "Fix the parser.",
        projectCwd: "/tmp/project",
        scope: "Only /tmp/project.",
        authority: {
          commit: false,
          push: false,
          openPullRequest: false,
          merge: false,
          release: false,
          deploy: false,
        },
      },
      outputs: {},
      results: {},
      state: {} as never,
      signal: new AbortController().signal,
    });
    expect(prompt).toContain("Scope: Only /tmp/project.");
    expect(prompt).toContain(
      "Do not commit, push, open a pull request, merge, release, or deploy.",
    );
  });

  it("keeps its authored structure in a snapshot", async () => {
    const workflow = await loadWorkflowFile(TEMPLATE);
    const work = workflow.nodes.work as CoAgentNodeDefinition;
    expect({
      name: workflow.name,
      startAt: workflow.startAt,
      maxSteps: workflow.maxSteps,
      nodes: Object.entries(workflow.nodes).map(([nodeId, node]) => ({
        nodeId,
        nodeType: node.nodeType,
      })),
      edges: workflow.edges,
      reportSchema: work.reportSchema,
      reportExample: work.reportExample,
      skills: work.skills,
      role: work.role,
      timeoutMs: work.timeoutMs,
      workerRetention: work.workerRetention,
      statusDetail: work.statusDetail,
    }).toMatchSnapshot();
  });
});
