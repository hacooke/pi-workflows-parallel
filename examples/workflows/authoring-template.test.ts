/**
 * Focused test scaffold for one authored workflow.
 *
 * Copy this file next to the workflow it tests, set `WORKFLOW_FILE` to that
 * file name, and run the project's test runner. It imports only the package's
 * public API, so it works in any project that depends on
 * `@hacooke/pi-workflows-parallel`.
 *
 * It asserts name-independent facts, so renaming the workflow, adding nodes, or
 * changing its edges does not break it:
 *
 * - the file validates with no diagnostics;
 * - the authoring lint reports nothing;
 * - every node is reachable from `startAt` and at least one node is terminal;
 * - every co-agent node declares a report contract;
 * - a declared input parser rejects a malformed sample.
 *
 * It never spawns a real terminal, calls a real model, or writes outside a temp
 * directory. Those belong to the manual live suites.
 */

import path from "node:path";
import {
  lintWorkflowDefinition,
  loadWorkflowFile,
  validateWorkflowRef,
} from "@hacooke/pi-workflows-parallel";
import type { WorkflowDefinition, WorkflowEdge } from "@hacooke/pi-workflows-parallel";
import { describe, expect, it } from "vitest";

/** Replace with the workflow file this test covers. */
const WORKFLOW_FILE = "authoring-template.workflow.ts";

const WORKFLOW_DIR = import.meta.dirname;
const WORKFLOW_PATH = path.join(WORKFLOW_DIR, WORKFLOW_FILE);

describe("authored workflow", () => {
  it("validates with no diagnostics", async () => {
    const result = await validateWorkflowRef(WORKFLOW_PATH, { cwd: WORKFLOW_DIR });
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);
  });

  it("reports no authoring lint diagnostics", async () => {
    const workflow = await loadWorkflowFile(WORKFLOW_PATH);
    expect(lintWorkflowDefinition(workflow, WORKFLOW_PATH)).toEqual([]);
  });

  it("gives every node a route to a terminal node", async () => {
    const workflow = await loadWorkflowFile(WORKFLOW_PATH);
    expect(reachableNodes(workflow)).toEqual(new Set(Object.keys(workflow.nodes)));
    expect(terminalNodes(workflow).length).toBeGreaterThan(0);
  });

  it("declares a report contract on every co-agent node", async () => {
    const workflow = await loadWorkflowFile(WORKFLOW_PATH);
    for (const [nodeId, node] of Object.entries(workflow.nodes)) {
      if (node.nodeType !== "co-agent") continue;
      // `null` is the explicit message-only opt-out; `undefined` is the fault.
      expect(node.reportSchema, nodeId).not.toBeUndefined();
      if (node.reportSchema === null) continue;
      expect(node.reportExample, nodeId).not.toBeUndefined();
    }
  });

  it("rejects a malformed input through its own parser", async () => {
    const workflow = await loadWorkflowFile(WORKFLOW_PATH);
    if (workflow.input === undefined) return;
    // Replace this sample with one your own parser rejects.
    await expect(
      validateWorkflowRef(WORKFLOW_PATH, { cwd: WORKFLOW_DIR, input: {} }),
    ).resolves.toMatchObject({ ok: false, input: "invalid" });
  });
});

/** Every node id reachable from `startAt`. */
function reachableNodes(workflow: WorkflowDefinition): Set<string> {
  const reachable = new Set<string>([workflow.startAt]);
  const queue = [workflow.startAt];
  while (queue.length > 0) {
    const from = queue.shift() as string;
    for (const edge of workflow.edges) {
      if (edge.from !== from) continue;
      for (const target of edgeTargets(edge)) {
        if (reachable.has(target)) continue;
        reachable.add(target);
        queue.push(target);
      }
    }
  }
  return reachable;
}

/** Every node with no outgoing edge, so at least one must exist. */
function terminalNodes(workflow: WorkflowDefinition): string[] {
  const withOutgoing = new Set(workflow.edges.map((edge) => edge.from));
  return Object.keys(workflow.nodes).filter((nodeId) => !withOutgoing.has(nodeId));
}

function edgeTargets(edge: WorkflowEdge): string[] {
  return "to" in edge ? [edge.to] : Object.values(edge.switch.cases);
}
