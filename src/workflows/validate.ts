import { isWorkflowAuthoringError, type WorkflowDiagnosticCode } from "./authoring-error.js";
import type { BuiltinWorkflowCatalog } from "./catalog.js";
import { compositionMetadata } from "./composition.js";
import { errorMessage } from "./errors.js";
import { validateWorkflowDefinition } from "./graph.js";
import { resolveWorkflowRef, type WorkflowSearchPaths } from "./loader.js";
import type { WorkflowDefinition, WorkflowSource } from "./types.js";

/** Persisted/reported shape of one validation result. */
export const WORKFLOW_VALIDATION_SCHEMA = "pi-workflows.workflow-validation.v1";

export type WorkflowDiagnosticSeverity = "error" | "warning";

/** One authoring fault located in a workflow file, node, or field. */
export type WorkflowDiagnostic = {
  severity: WorkflowDiagnosticSeverity;
  code: WorkflowDiagnosticCode;
  message: string;
  /** Workflow source path or ref the fault was found through. */
  ref: string;
  /** Resolved workflow name, once the module loaded far enough to declare one. */
  workflow?: string;
  /** Mount or authored node the fault belongs to, when it is node-scoped. */
  nodeId?: string;
  /** Field path inside the node or workflow, when it is field-scoped. */
  field?: string;
};

export type WorkflowValidationInputState = "validated" | "notProvided" | "notDeclared" | "invalid";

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
  /** Structured launch input. Omit the key to validate the workflow alone. */
  input?: unknown;
};

/**
 * Load, compile, and validate one workflow ref without creating a run, a
 * durable row, or a model turn. Every fault becomes one structured diagnostic
 * instead of an exception, so a caller can report all of them at once.
 */
export async function validateWorkflowRef(
  ref: string,
  options: WorkflowValidationOptions,
): Promise<WorkflowValidationResult> {
  const provided = Object.hasOwn(options, "input");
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
    diagnostics.push(...diagnosticsFor(error, ref));
    return result;
  }

  const definition = resolved.definition;
  result.workflow = summarize(definition, resolved.source, resolved.sourceKind);

  try {
    validateWorkflowDefinition(definition);
  } catch (error) {
    diagnostics.push(...diagnosticsFor(error, ref, definition.name));
  }

  result.input = await validateInput(
    definition,
    provided ? options.input : undefined,
    provided,
    ref,
    diagnostics,
  );
  result.ok = diagnostics.every((diagnostic) => diagnostic.severity !== "error");
  return result;
}

/** One diagnostic per named node, so a reporter never hides part of a fault. */
function diagnosticsFor(error: unknown, ref: string, workflow?: string): WorkflowDiagnostic[] {
  const common = {
    severity: "error" as const,
    ref,
    ...(workflow === undefined ? {} : { workflow }),
  };
  if (isWorkflowAuthoringError(error)) {
    const nodes = error.nodes;
    if (nodes !== undefined && nodes.length > 0) {
      return nodes.map((nodeId) => ({
        ...common,
        code: error.code,
        message: error.message,
        nodeId,
        ...(error.field === undefined ? {} : { field: error.field }),
      }));
    }
    return [
      {
        ...common,
        code: error.code,
        message: error.message,
        ...(error.nodeId === undefined ? {} : { nodeId: error.nodeId }),
        ...(error.field === undefined ? {} : { field: error.field }),
      },
    ];
  }
  return [
    {
      ...common,
      code: "workflowValidationFailed",
      message: errorMessage(error),
    },
  ];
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
    await definition.input(input);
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
  }
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
