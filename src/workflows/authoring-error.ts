/**
 * The workflow authoring diagnostic vocabulary. Every code is stable: the
 * `workflow` tool, the `pi-workflows workflow validate` CLI, and the authoring
 * lint rules report the same codes, and a message can change without breaking a
 * consumer.
 *
 * The list is the single source: the type is derived from it, the guard accepts
 * exactly it, and diagnostics are reported in its order (load, compose, shape,
 * graph, input, then the callback-read warnings).
 */

import { errorMessage } from "./errors.js";

export const WORKFLOW_DIAGNOSTIC_CODES = [
  // Ref resolution and loading.
  "workflowRefUnknown",
  "workflowLoadFailed",
  "workflowDefaultExportMissing",
  "workflowValidationFailed",
  // Composition of included workflows.
  "workflowIncludeUnresolvable",
  "workflowIncludeCycle",
  "workflowIncludeContractMismatch",
  "workflowWithoutExits",
  // Definition shape.
  "invalidWorkflowDefinition",
  "invalidNodeField",
  "unknownNodeType",
  "removedAuthoringField",
  "duplicateNodeId",
  // Graph and edges.
  "missingStartNode",
  "unknownNodeReference",
  "multipleOutgoingEdges",
  "unreachableNode",
  "missingTerminalExit",
  "invalidExit",
  // Runtime input.
  "invalidInput",
  /** Warning: an input was supplied but the workflow declares no parser for it. */
  "inputUnvalidated",
  /**
   * Warning: a node reads a report-only field straight off a co-agent node
   * output instead of off its `.data`. Authoring heuristic over the reader
   * callback source; it never fails a validation result.
   */
  "coAgentReportReadWithoutData",
] as const;

export type WorkflowDiagnosticCode = (typeof WORKFLOW_DIAGNOSTIC_CODES)[number];

/** The diagnostic order every reporting surface uses. */
const WORKFLOW_DIAGNOSTIC_RANK: ReadonlyMap<WorkflowDiagnosticCode, number> = new Map(
  WORKFLOW_DIAGNOSTIC_CODES.map((code, index) => [code, index]),
);

export function isWorkflowDiagnosticCode(value: unknown): value is WorkflowDiagnosticCode {
  return (
    typeof value === "string" && (WORKFLOW_DIAGNOSTIC_CODES as readonly string[]).includes(value)
  );
}

/** Position of a code in reporting order; an unknown code sorts last. */
export function workflowDiagnosticRank(code: WorkflowDiagnosticCode): number {
  return WORKFLOW_DIAGNOSTIC_RANK.get(code) ?? WORKFLOW_DIAGNOSTIC_CODES.length;
}

export type WorkflowAuthoringProblem = {
  code: WorkflowDiagnosticCode;
  /** The authored node the fault belongs to, when it is node-scoped. */
  nodeId?: string;
  /** The authored field path inside the node or workflow, when it is field-scoped. */
  field?: string;
  /** Every node the one fault names, so a reporter can emit one diagnostic per node. */
  nodes?: readonly string[];
  /**
   * One message per entry in `nodes`, so a reporter names the single node
   * instead of repeating the aggregated list. `nodes` and `nodeMessages` are
   * parallel; a reporter falls back to the shared message when they are absent.
   */
  nodeMessages?: readonly string[];
};

/**
 * A user workflow module is compiled by jiti, so its `defineWorkflow` call can
 * run against a different copy of this module than the validator that reads the
 * error. A global symbol keeps the fault recognisable across those copies.
 */
const AUTHORING_ERROR_BRAND = Symbol.for("pi-workflows.authoring-error");

/**
 * A workflow authoring fault. The message stays exactly what the validator
 * already produced, so runtime callers keep their behaviour while validation
 * gains a stable code and location.
 */
export class WorkflowAuthoringError extends Error {
  readonly code: WorkflowDiagnosticCode;
  readonly nodeId: string | undefined;
  readonly field: string | undefined;
  readonly nodes: readonly string[] | undefined;
  readonly nodeMessages: readonly string[] | undefined;

  constructor(message: string, problem: WorkflowAuthoringProblem) {
    super(message);
    this.name = "WorkflowAuthoringError";
    this.code = problem.code;
    this.nodeId = problem.nodeId;
    this.field = problem.field;
    this.nodes = problem.nodes;
    this.nodeMessages = problem.nodeMessages;
    Object.defineProperty(this, AUTHORING_ERROR_BRAND, { value: true, enumerable: false });
  }
}

export function isWorkflowAuthoringError(value: unknown): value is WorkflowAuthoringError {
  return (
    value instanceof Error &&
    (value as unknown as Record<PropertyKey, unknown>)[AUTHORING_ERROR_BRAND] === true &&
    isWorkflowDiagnosticCode((value as { code?: unknown }).code)
  );
}

/** One authoring fault with a stable code, keeping runtime error text unchanged. */
export function authoringError(
  message: string,
  problem: WorkflowAuthoringProblem,
): WorkflowAuthoringError {
  return new WorkflowAuthoringError(message, problem);
}

/**
 * Re-raise one authoring fault under the mount that pulled the definition in.
 * An include reports authored ids local to the definition it read, so a fault
 * that crosses a mount boundary carries the qualified path instead; a fault
 * scoped to the mounted module itself belongs to the mount node.
 */
export function remountAuthoringError(
  error: WorkflowAuthoringError,
  mountPath: string,
): WorkflowAuthoringError {
  const qualifyId = (nodeId: string): string => `${mountPath}/${nodeId}`;
  return authoringError(error.message, {
    code: error.code,
    nodeId: error.nodeId === undefined ? mountPath : qualifyId(error.nodeId),
    ...(error.field === undefined ? {} : { field: error.field }),
    // Per-node messages are dropped, not copied: they name the child's local
    // ids, so a reporter falls back to the fault's own message instead.
    ...(error.nodes === undefined ? {} : { nodes: error.nodes.map(qualifyId) }),
  });
}

/** One authoring severity. A warning never fails a validation result. */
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

/**
 * Turn one thrown authoring fault into diagnostics. A fault that names several
 * nodes reports one diagnostic per node, so no reporter hides part of it.
 */
export function authoringDiagnosticsFor(
  error: unknown,
  ref: string,
  workflow?: string,
): WorkflowDiagnostic[] {
  const common = {
    severity: "error" as const,
    ref,
    ...(workflow === undefined ? {} : { workflow }),
  };
  if (isWorkflowAuthoringError(error)) {
    const nodes = error.nodes;
    if (nodes !== undefined && nodes.length > 0) {
      return nodes.map((nodeId, index) => ({
        ...common,
        code: error.code,
        // A node-scoped message names that node; the aggregated list stays on
        // the thrown error, which is the runtime's single summary.
        message: error.nodeMessages?.[index] ?? error.message,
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

/** Sort diagnostics into the published reporting order, stable within a code. */
export function sortWorkflowDiagnostics<T extends { code: WorkflowDiagnosticCode }>(
  diagnostics: readonly T[],
): T[] {
  return [...diagnostics].sort(
    (a, b) => workflowDiagnosticRank(a.code) - workflowDiagnosticRank(b.code),
  );
}
