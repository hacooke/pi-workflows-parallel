import {
  authoringDiagnosticsFor,
  sortWorkflowDiagnostics,
  type WorkflowDiagnostic,
} from "./authoring-error.js";
import type { BuiltinWorkflowCatalog } from "./catalog.js";
import { compositionMetadata } from "./composition.js";
import { errorMessage } from "./errors.js";
import { lintWorkflowDefinition } from "./lint.js";
import { resolveWorkflowRef, type WorkflowSearchPaths } from "./loader.js";
import { runDeclaredInputParser } from "./preflight.js";
import type { WorkflowDefinition, WorkflowSource } from "./types.js";

/** Persisted/reported shape of one validation result. */
export const WORKFLOW_VALIDATION_SCHEMA = "pi-workflows.workflow-validation.v1";

export type WorkflowValidationInputState =
  | "validated"
  | "notProvided"
  | "notDeclared"
  | "invalid"
  /** Input was supplied but the workflow never loaded, so no parser ran. */
  | "notValidated";

export type WorkflowValidationResult = {
  schema: typeof WORKFLOW_VALIDATION_SCHEMA;
  ok: boolean;
  ref: string;
  /** Compiled graph summary, or null when the workflow never compiled. */
  workflow: {
    name: string;
    startAt: string;
    nodes: number;
    edges: number;
    mounts: number;
    path?: string;
    sourceKind: string;
  } | null;
  input: WorkflowValidationInputState;
  diagnostics: WorkflowDiagnostic[];
};

export type WorkflowValidationOptions = WorkflowSearchPaths & {
  /**
   * Built-in catalog. Omit it only when the caller never expects a built-in
   * ref; a name is then resolved from project and global files alone.
   */
  catalog?: BuiltinWorkflowCatalog;
  /**
   * Structured launch input. Omit the key to validate the workflow alone; an
   * explicit `undefined` is treated as omitted, so a caller that spreads an
   * optional field never reports input it did not pass.
   */
  input?: unknown;
};

/**
 * Load, compile, and validate one workflow ref without creating a run, a
 * durable row, or a model turn. Every fault becomes one structured diagnostic
 * instead of an exception, so a caller can report all of them at once.
 *
 * The authoring lint collector reports every independent structural fault the
 * shared graph collector yields, and the workflow's own input parser runs on
 * supplied input. A workflow that never resolved reports that fault alone; one
 * that resolved but failed graph validation still reports its input fault. Lint
 * warnings never fail a result; lint errors do.
 */
export async function validateWorkflowRef(
  ref: string,
  options: WorkflowValidationOptions,
): Promise<WorkflowValidationResult> {
  const provided = options.input !== undefined;
  const diagnostics: WorkflowDiagnostic[] = [];
  const result: WorkflowValidationResult = {
    schema: WORKFLOW_VALIDATION_SCHEMA,
    ok: false,
    ref,
    workflow: null,
    input: "notProvided",
    diagnostics,
  };

  let resolved: Awaited<ReturnType<typeof resolveWorkflowRef>>;
  try {
    resolved = await resolveWorkflowRef(
      ref,
      {
        cwd: options.cwd,
        ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
      },
      options.catalog,
    );
  } catch (error) {
    // A resolver reports its fault instead of throwing; a throw here means the
    // resolution failed outside the classified fault contract.
    diagnostics.push(...authoringDiagnosticsFor(error, ref));
    if (provided) result.input = "notValidated";
    return result;
  }

  const definition = resolved.definition;
  result.workflow = summarize(definition, resolved.source, resolved.sourceKind);
  diagnostics.push(...lintWorkflowDefinition(definition, ref));
  result.input = await validateInput(definition, options.input, provided, ref, diagnostics);
  result.ok = diagnostics.every((diagnostic) => diagnostic.severity !== "error");
  // Reporting order is the published vocabulary order, and a stable sort keeps
  // the order of the faults that share one code.
  result.diagnostics = sortWorkflowDiagnostics(diagnostics);
  return result;
}

async function validateInput(
  definition: WorkflowDefinition,
  input: unknown,
  provided: boolean,
  ref: string,
  diagnostics: WorkflowDiagnostic[],
): Promise<WorkflowValidationInputState> {
  if (definition.input === undefined) {
    if (!provided) return "notProvided";
    diagnostics.push({
      severity: "warning",
      code: "inputUnvalidated",
      message:
        "Input was supplied but the workflow declares no input parser, so the runtime cannot reject a malformed shape.",
      ref,
      workflow: definition.name,
      field: "input",
    });
    return "notDeclared";
  }
  if (!provided) return "notProvided";
  try {
    await runDeclaredInputParser(definition, input);
    return "validated";
  } catch (error) {
    diagnostics.push({
      severity: "error",
      code: "invalidInput",
      message: errorMessage(error),
      ref,
      workflow: definition.name,
      field: "input",
    });
    return "invalid";
  }
}

function summarize(
  definition: WorkflowDefinition,
  source: WorkflowSource,
  sourceKind: string,
): NonNullable<WorkflowValidationResult["workflow"]> {
  const metadata = compositionMetadata(definition);
  return {
    name: definition.name,
    startAt: definition.startAt,
    nodes: Object.keys(definition.nodes).length,
    edges: definition.edges.length,
    mounts: metadata?.snapshot.mounts.length ?? 0,
    ...(source.kind === "file" ? { path: source.path } : {}),
    sourceKind,
  };
}

/**
 * The complete diagnostic list, in reporting order and without truncation.
 * Both the `workflow` tool and the CLI print this exact text.
 */
export function renderWorkflowValidationReport(result: WorkflowValidationResult): string {
  const name = result.workflow?.name ?? result.ref;
  const errors = result.diagnostics.filter((entry) => entry.severity === "error").length;
  const warnings = result.diagnostics.length - errors;
  const lines: string[] = [];
  lines.push(
    result.ok
      ? `Workflow ${JSON.stringify(name)} is valid.`
      : `Workflow ${JSON.stringify(name)} is invalid: ${plural(errors, "error")}, ${plural(warnings, "warning")}.`,
  );
  lines.push(`ref: ${result.ref}`);
  if (result.workflow !== null) {
    lines.push(
      `workflow: ${result.workflow.name} (${plural(result.workflow.nodes, "node")}, ${plural(result.workflow.edges, "edge")}, ${plural(result.workflow.mounts, "mounted workflow")})`,
    );
    lines.push(`startAt: ${result.workflow.startAt}`);
    if (result.workflow.path !== undefined) lines.push(`path: ${result.workflow.path}`);
  }
  lines.push(`input: ${inputDescription(result.input)}`);
  for (const diagnostic of result.diagnostics) {
    lines.push(
      `${diagnostic.severity} [${diagnostic.code}]${locationText(diagnostic)}: ${diagnostic.message}`,
    );
  }
  return lines.join("\n");
}

function locationText(diagnostic: WorkflowDiagnostic): string {
  const parts: string[] = [];
  if (diagnostic.nodeId !== undefined) parts.push(`node ${JSON.stringify(diagnostic.nodeId)}`);
  if (diagnostic.field !== undefined) parts.push(`field ${JSON.stringify(diagnostic.field)}`);
  return parts.length === 0 ? "" : ` at ${parts.join(" ")}`;
}

function inputDescription(state: WorkflowValidationInputState): string {
  switch (state) {
    case "validated":
      return "validated against the declared parser";
    case "notProvided":
      return "not provided";
    case "notDeclared":
      return "supplied, but the workflow declares no parser";
    case "invalid":
      return "rejected by the declared parser";
    case "notValidated":
      return "supplied, but the workflow did not load";
  }
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
