/**
 * One workflow authoring fault, carryable from the validator that finds it to
 * the surface that reports it. Every code is stable: the `workflow` tool, the
 * `pi-workflows workflow validate` CLI, and the authoring lint rules report the
 * same vocabulary, and a message can change without breaking a consumer.
 */
export type WorkflowDiagnosticCode =
  // Ref resolution and loading.
  | "workflowRefUnknown"
  | "workflowLoadFailed"
  | "workflowDefaultExportMissing"
  | "workflowValidationFailed"
  // Composition of included workflows.
  | "workflowIncludeUnresolvable"
  | "workflowIncludeCycle"
  | "workflowIncludeContractMismatch"
  | "workflowWithoutExits"
  // Definition shape.
  | "invalidWorkflowDefinition"
  | "invalidNodeField"
  | "unknownNodeType"
  | "removedAuthoringField"
  | "duplicateNodeId"
  // Graph and edges.
  | "missingStartNode"
  | "unknownNodeReference"
  | "multipleOutgoingEdges"
  | "unreachableNode"
  | "missingTerminalExit"
  | "invalidExit"
  // Runtime input.
  | "invalidInput"
  /** Warning: an input was supplied but the workflow declares no parser for it. */
  | "inputUnvalidated";

/** Every diagnostic code in reporting order groups: load, compose, shape, graph, input. */
export const WORKFLOW_DIAGNOSTIC_CODES: readonly WorkflowDiagnosticCode[] = [
  "workflowRefUnknown",
  "workflowLoadFailed",
  "workflowDefaultExportMissing",
  "workflowValidationFailed",
  "workflowIncludeUnresolvable",
  "workflowIncludeCycle",
  "workflowIncludeContractMismatch",
  "workflowWithoutExits",
  "invalidWorkflowDefinition",
  "invalidNodeField",
  "unknownNodeType",
  "removedAuthoringField",
  "duplicateNodeId",
  "missingStartNode",
  "unknownNodeReference",
  "multipleOutgoingEdges",
  "unreachableNode",
  "missingTerminalExit",
  "invalidExit",
  "invalidInput",
  "inputUnvalidated",
];

export type WorkflowAuthoringProblem = {
  code: WorkflowDiagnosticCode;
  /** The authored node the fault belongs to, when it is node-scoped. */
  nodeId?: string;
  /** The authored field path inside the node or workflow, when it is field-scoped. */
  field?: string;
  /** Every node the one fault names, so a reporter can emit one diagnostic per node. */
  nodes?: readonly string[];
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

  constructor(message: string, problem: WorkflowAuthoringProblem) {
    super(message);
    this.name = "WorkflowAuthoringError";
    this.code = problem.code;
    this.nodeId = problem.nodeId;
    this.field = problem.field;
    this.nodes = problem.nodes;
    Object.defineProperty(this, AUTHORING_ERROR_BRAND, { value: true, enumerable: false });
  }
}

export function isWorkflowAuthoringError(value: unknown): value is WorkflowAuthoringError {
  return (
    value instanceof Error &&
    (value as unknown as Record<PropertyKey, unknown>)[AUTHORING_ERROR_BRAND] === true &&
    typeof (value as { code?: unknown }).code === "string"
  );
}

/** One authoring fault with a stable code, keeping runtime error text unchanged. */
export function authoringError(
  message: string,
  problem: WorkflowAuthoringProblem,
): WorkflowAuthoringError {
  return new WorkflowAuthoringError(message, problem);
}
