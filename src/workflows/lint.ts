/**
 * Authoring lint: the collector that turns structural authoring faults into the
 * one diagnostic shape the `workflow` tool, the `pi-workflows workflow validate`
 * CLI, and the authoring skill all report.
 *
 * Every rule reuses the check the runtime already runs, so lint cannot drift
 * from `start`:
 *
 * - composition, node shape, `startAt`, edges, reachability, and named exits are
 *   enforced while the workflow resolves (`compileWorkflowDefinition`), because
 *   a resolved ref is returned already compiled;
 * - node constructors and `defineWorkflow` validate node fields eagerly, so most
 *   node faults fail the module import instead;
 * - static co-agent skill paths are the one structural check resolution does not
 *   run, so lint reports all of them here, one per node, instead of stopping at
 *   the first.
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
import { staticCoAgentSkillProblems } from "./co-agent/skills.js";
import { compileWorkflowDefinition } from "./composition.js";
import { assertValidWorkflowDefinitionShape } from "./schema.js";
import type { WorkflowDefinition } from "./types.js";

/**
 * Every structural fault of the definition that the checks can reach, in
 * reporting order. A definition that already resolves reports no composition
 * fault, so the useful result here is one diagnostic per unusable skill path.
 */
export function lintWorkflowDefinition(
  definition: WorkflowDefinition,
  ref: string,
): WorkflowDiagnostic[] {
  const diagnostics: WorkflowDiagnostic[] = [];
  const record = (error: unknown, workflow?: string): void => {
    diagnostics.push(...authoringDiagnosticsFor(error, ref, workflow));
  };

  let executable: WorkflowDefinition;
  try {
    executable = compileWorkflowDefinition(definition);
  } catch (error) {
    record(error, definition.name);
    return finish(diagnostics);
  }
  // The compiled definition is what the engine runs, so the shape check runs on
  // it: a mount-qualified id or a mounted node field is reported as it will run.
  try {
    assertValidWorkflowDefinitionShape(executable, { compiled: true });
  } catch (error) {
    record(error, executable.name);
    return finish(diagnostics);
  }

  // One diagnostic per unusable static skill path, so a workflow with several
  // faulty workers does not need one `validate` run per worker.
  for (const problem of staticCoAgentSkillProblems(executable)) {
    record(problem, executable.name);
  }
  return finish(diagnostics);
}

function finish(diagnostics: WorkflowDiagnostic[]): WorkflowDiagnostic[] {
  return sortWorkflowDiagnostics(diagnostics);
}
