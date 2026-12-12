/**
 * Authoring lint: the collector that turns structural authoring faults into the
 * one diagnostic shape the `workflow` tool, the `pi-workflows workflow validate`
 * CLI, and the authoring skill all report.
 *
 * Every error rule reuses the check the runtime already runs, so lint cannot
 * drift from `start`:
 *
 * - composition and node shape are enforced while the workflow resolves
 *   (`compileWorkflowDefinition`) and by `assertValidWorkflowDefinitionShape`,
 *   because a resolved ref is returned already compiled;
 * - node constructors and `defineWorkflow` validate node fields eagerly, so most
 *   node faults fail the module import instead;
 * - static co-agent directories and skill paths are the structural checks
 *   resolution does not run, so the shared graph collector yields every one,
 *   one per node.
 *
 * The graph collector in `graph.ts` is the single source for error rules:
 * `start` throws the first fault it yields, and lint reports every fault it
 * yields. A rule added to the collector therefore reaches both surfaces.
 *
 * Lint is authoring-time only and never runs inside a workflow run. It reports
 * exactly one warning-only rule, `coAgentReportReadWithoutData`, and that rule
 * is deliberately narrow: it scans a reader node's callback source for a
 * report-only field read straight off a co-agent node output, because that read
 * is accepted by every other check and then yields `undefined` inside a
 * downstream prompt. Rules for an input field a node reads, an unconsumed node
 * report, or contradictory authority still need a declared input, output-usage,
 * or authority contract on the definition; guessing those from callback bodies
 * would be noise, and they stay deferred in `docs/WORKFLOWS.md`.
 */

import {
  authoringDiagnosticsFor,
  sortWorkflowDiagnostics,
  type WorkflowDiagnostic,
} from "./authoring-error.js";
import { workflowDefinitionProblems } from "./graph.js";
import type { WorkflowDefinition, WorkflowNodeDefinition } from "./types.js";

/**
 * Report-only field names a co-agent report carries inside its `data`. A read of
 * one of these straight off a node's output reads the result envelope instead
 * of the report, so it is `undefined` at run time.
 */
const CO_AGENT_REPORT_FIELDS: readonly string[] = [
  "summary",
  "findings",
  "changedFiles",
  "verdict",
  "steps",
  "risks",
  "tests",
  "passed",
  "failures",
  "notes",
  "files",
];

/**
 * Every structural fault of the definition that the checks can reach, in
 * reporting order. A definition that already resolves reports no composition
 * fault, so the useful result here is one diagnostic per unusable directory or
 * skill path.
 */
export function lintWorkflowDefinition(
  definition: WorkflowDefinition,
  ref: string,
): WorkflowDiagnostic[] {
  const diagnostics: WorkflowDiagnostic[] = [];
  const record = (error: unknown): void => {
    diagnostics.push(...authoringDiagnosticsFor(error, ref, definition.name));
  };

  try {
    // The collector compiles an uncompiled definition, runs the shape check on
    // the executable graph, and yields every static co-agent and graph fault.
    for (const problem of workflowDefinitionProblems(definition)) record(problem);
    // The output-read rule only reads callbacks, so it runs on a definition the
    // collector accepted: a structural fault would make the node set it scans
    // the one the runtime never builds.
    if (!diagnostics.some((diagnostic) => diagnostic.severity === "error")) {
      diagnostics.push(...coAgentOutputReadDiagnostics(definition, ref));
    }
  } catch (error) {
    // A definition that never compiles reports that fault alone: later rules
    // would inspect a graph the runtime never builds.
    record(error);
  }
  return sortWorkflowDiagnostics(diagnostics);
}

/**
 * Warn for each report-only field a reader node takes straight off a co-agent
 * node output. The definition carries no output-usage contract, so this is a
 * documented heuristic over the callback source: it sees a literal
 * `outputs.<node>.<field>` access in a `compute` `run`, an `agent` `prompt`, or a
 * co-agent `prompt`, and it cannot see a destructured or computed access.
 *
 * A definition that still carries its includes (the loaded, uncompiled module,
 * which the shipped test scaffold lints) is scanned one scope at a time, because
 * a scope reads its own local node ids. Composition wraps a node callback with
 * the scope projector as soon as a definition has an include mount, so the
 * compiled definition that `validate` and `start` see hides those reads instead.
 */
function coAgentOutputReadDiagnostics(
  definition: WorkflowDefinition,
  ref: string,
): WorkflowDiagnostic[] {
  const diagnostics: WorkflowDiagnostic[] = [];
  const reported = new Set<string>();
  // Keyed by mount path, not object identity: mounting the same child workflow
  // object twice must report the read under each mount, and a cycle is already
  // an error, so the rule never runs on a cyclic graph.
  const visited = new Set<string>();

  const scan = (scope: WorkflowDefinition, mountPath: string): void => {
    if (visited.has(mountPath)) return;
    visited.add(mountPath);
    const coAgentIds = Object.entries(scope.nodes)
      .filter(([, node]) => node.nodeType === "co-agent")
      .map(([nodeId]) => nodeId);

    for (const [nodeId, node] of Object.entries(scope.nodes)) {
      const qualifiedNodeId = mountPath === "" ? nodeId : `${mountPath}/${nodeId}`;
      for (const { field, source } of readerCallbacks(node)) {
        for (const coAgentId of coAgentIds) {
          for (const reportField of reportFieldReads(source, coAgentId)) {
            const key = `${qualifiedNodeId}\u0000${field}\u0000${coAgentId}\u0000${reportField}`;
            if (reported.has(key)) continue;
            reported.add(key);
            diagnostics.push({
              severity: "warning",
              code: "coAgentReportReadWithoutData",
              message:
                `Reads report field ${JSON.stringify(reportField)} straight off co-agent node ` +
                `${JSON.stringify(coAgentId)}. That node's output is the whole result envelope ` +
                `(${JSON.stringify("pi-workflows.co-agent-result.v1")}), so the read is undefined ` +
                `at run time. Read (${outputAccess(coAgentId)} as CoAgentNodeResult).data and take ` +
                `${JSON.stringify(reportField)} from that data. Authoring heuristic: the source of ` +
                `this node's ${JSON.stringify(field)} callback contains ` +
                `${outputAccess(coAgentId)}.${reportField} without .data; a destructured, aliased, ` +
                `or computed access is not reported.`,
              ref,
              workflow: definition.name,
              nodeId: qualifiedNodeId,
              field,
            });
          }
        }
      }
    }

    for (const [mountName, include] of Object.entries(scope.includes ?? {})) {
      const child = include.workflow;
      if (typeof child === "string") continue;
      if (child === undefined) continue;
      scan(child, mountPath === "" ? mountName : `${mountPath}/${mountName}`);
    }
  };

  scan(definition, "");
  return diagnostics;
}

/** One callback whose source the output-read rule scans, with its field name. */
function readerCallbacks(node: WorkflowNodeDefinition): { field: string; source: string }[] {
  switch (node.nodeType) {
    case "compute":
      return [{ field: "run", source: functionSource(node.run) }];
    case "agent":
    case "co-agent":
      return [{ field: "prompt", source: functionSource(node.prompt) }];
    default:
      return [];
  }
}

/** `outputs.plan` for an identifier id, `outputs["plan-x"]` otherwise. */
function outputAccess(nodeId: string): string {
  return /^[A-Za-z_$][\w$]*$/.test(nodeId)
    ? `outputs.${nodeId}`
    : `outputs[${JSON.stringify(nodeId)}]`;
}

/** A callback's own source text, which is what the heuristic inspects. */
function functionSource(value: unknown): string {
  return typeof value === "function" ? Function.prototype.toString.call(value) : "";
}

/**
 * Report-only fields read straight off one co-agent node's output in `source`.
 * A `.data` step is the correct read and is not reported; envelope fields such
 * as `state`, `message`, `schema`, and `worker` are not report fields.
 */
function reportFieldReads(source: string, coAgentNodeId: string): string[] {
  if (source === "") return [];
  const escapedId = coAgentNodeId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // `outputs.plan.summary`, `context.outputs.plan?.summary`, and
  // `outputs["plan"].summary`. The lookbehind only stops an identifier that
  // ends in `outputs`, such as `myoutputs.plan.summary`.
  const access = new RegExp(
    `(?<![\\w$])outputs\\s*(?:\\.\\s*${escapedId}(?![-\\w$])` +
      `|\\[\\s*["'\`]${escapedId}["'\`]\\s*\\])\\s*(?:\\?\\.|\\.)\\s*([A-Za-z_$][\\w$]*)`,
    "g",
  );
  const fields: string[] = [];
  for (const match of source.matchAll(access)) {
    const field = match[1];
    if (field !== undefined && CO_AGENT_REPORT_FIELDS.includes(field)) fields.push(field);
  }
  return fields;
}
