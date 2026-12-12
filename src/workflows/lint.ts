/**
 * Authoring lint: the collector that turns structural authoring faults into the
 * one diagnostic shape the `workflow` tool, the `pi-workflows workflow validate`
 * CLI, and the authoring skill all report.
 *
 * Every rule reuses the check the runtime already runs, so lint cannot drift
 * from `start`:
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
 * The graph collector in `graph.ts` is the single source: `start` throws the
 * first fault it yields, and lint reports every fault it yields. A rule added
 * to the collector therefore reaches both surfaces.
 *
 * Lint is authoring-time only and never runs inside a workflow run. It reports no
 * warning-only rule yet: a rule for an input field a node reads, for an
 * unconsumed node report, or for contradictory authority would need a declared
 * input, output-usage, or authority contract on the definition. Those are
 * deferred in `docs/WORKFLOWS.md` rather than guessed from callback bodies.
 */

import {
  authoringDiagnosticsFor,
  sortWorkflowDiagnostics,
  type WorkflowDiagnostic,
} from "./authoring-error.js";
import { workflowDefinitionProblems } from "./graph.js";
import type { WorkflowDefinition } from "./types.js";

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
  } catch (error) {
    // A definition that never compiles reports that fault alone: later rules
    // would inspect a graph the runtime never builds.
    record(error);
  }
  return sortWorkflowDiagnostics(diagnostics);
}
