import type { BuiltinWorkflowCatalog } from "./catalog.js";
import { validateWorkflowDefinition } from "./graph.js";
import { resolveWorkflowRef, type ResolvedWorkflow, type WorkflowSearchPaths } from "./loader.js";
import type { WorkflowDefinition } from "./types.js";

/**
 * The pre-launch check every surface shares. Starting a run
 * (`src/server/resolver-entry.ts`) and validating a workflow
 * (`src/workflows/validate.ts`) both resolve through the ordinary loader and
 * composition pass. They then share one source of truth for the remaining
 * checks, the graph collector in `graph.ts`: `start` throws the first fault it
 * yields, and `validate` reports every fault it yields. A rule added to the
 * collector therefore applies to both, and neither surface can drift from the
 * other.
 *
 * The result keeps the resolved workflow when only graph validation failed, so
 * a reporting caller can still inspect it while a launching caller throws.
 */
export type WorkflowPreflightResult =
  | { ok: true; resolved: ResolvedWorkflow }
  | { ok: false; resolved: ResolvedWorkflow | undefined; error: unknown };

export async function preflightWorkflowRef(
  ref: string,
  options: WorkflowSearchPaths,
  catalog?: BuiltinWorkflowCatalog,
): Promise<WorkflowPreflightResult> {
  let resolved: ResolvedWorkflow;
  try {
    resolved = await resolveWorkflowRef(ref, options, catalog);
  } catch (error) {
    return { ok: false, resolved: undefined, error };
  }
  try {
    validateWorkflowDefinition(resolved.definition);
  } catch (error) {
    return { ok: false, resolved, error };
  }
  return { ok: true, resolved };
}

/** The resolved workflow of a successful preflight; rethrows the fault otherwise. */
export function requirePreflight(result: WorkflowPreflightResult): ResolvedWorkflow {
  if (!result.ok) throw result.error;
  return result.resolved;
}

/**
 * Run the workflow's own declared input parser. The parser is async-capable
 * (`WorkflowValueParser` returns `MaybePromise`), so every caller awaits it: a
 * floating rejection would emit a result first and then fail later.
 */
export async function runDeclaredInputParser(
  definition: WorkflowDefinition,
  input: unknown,
): Promise<void> {
  if (definition.input === undefined) return;
  await definition.input(input);
}
