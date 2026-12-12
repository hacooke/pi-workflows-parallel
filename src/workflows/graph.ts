import {
  authoringError,
  isWorkflowAuthoringError,
  type WorkflowAuthoringError,
} from "./authoring-error.js";
import { coAgentExtensionProblem, resolveNodeExtensions } from "./co-agent/extensions.js";
import { staticProjectCwdProblem } from "./co-agent/project-cwd.js";
import { coAgentSkillProblem, resolveCoAgentSkills } from "./co-agent/skills.js";
import { compileWorkflowDefinition, isCompiledWorkflow } from "./composition.js";
import { assertValidWorkflowDefinitionShape } from "./schema.js";
import type { WorkflowDefinition, WorkflowEdge, WorkflowNodeResult } from "./types.js";

/**
 * Validate the full graph: shape, known start node, known edge targets, and
 * at most one outgoing edge per node. Throws the first fault the shared
 * collector yields, so `start` reports exactly the rule {@link workflowDefinitionProblems}
 * would report first.
 */
export function validateWorkflowDefinition(workflow: WorkflowDefinition): void {
  for (const problem of workflowDefinitionProblems(workflow)) throw problem;
}

/**
 * Every structural fault of a definition, in the order the runtime reaches
 * them. This is the single source for both surfaces: `start` throws the first
 * value, and the authoring lint (`lintWorkflowDefinition`) reports every value
 * as a diagnostic. A rule added here therefore reaches both, and neither
 * surface can drift from the other.
 *
 * The generator is lazy on purpose: `start` stops at the first fault, so a
 * later node's skill path or directory is not probed before the run fails.
 */
export function* workflowDefinitionProblems(
  workflow: WorkflowDefinition,
): Generator<WorkflowAuthoringError> {
  const executable = isCompiledWorkflow(workflow) ? workflow : compileWorkflowDefinition(workflow);
  // Shape is one fault by construction: a malformed definition cannot be
  // inspected field by field, so reporting stops here.
  try {
    assertValidWorkflowDefinitionShape(executable, { compiled: true });
  } catch (error) {
    if (isWorkflowAuthoringError(error)) {
      yield error;
      return;
    }
    throw error;
  }
  // Static co-agent fields are checked on the executable definition, so a
  // missing or unusable directory or skill fails start and validate before a
  // run row exists. A dynamic projectCwd is checked by the runtime before its
  // launch intent.
  yield* staticCoAgentProblems(executable);

  if (!Object.hasOwn(executable.nodes, executable.startAt)) {
    yield authoringError(`Workflow start node is missing: ${executable.startAt}`, {
      code: "missingStartNode",
      field: "startAt",
    });
  }

  const outgoingEdges = new Set<string>();
  for (const edge of executable.edges) {
    yield* workflowEdgeProblems(executable, edge, outgoingEdges);
  }

  yield* unreachableNodeProblems(executable);
}

/**
 * Every statically knowable fault of one co-agent node, in node order: the
 * worker directory first, then its skill paths, then its extension paths. A
 * node whose `projectCwd` or `extensions` is a resolver is skipped here because
 * only the runtime knows the values, and it applies the same checks before the
 * launch intent.
 */
function* staticCoAgentProblems(workflow: WorkflowDefinition): Generator<WorkflowAuthoringError> {
  for (const [nodeId, node] of Object.entries(workflow.nodes)) {
    if (node.nodeType !== "co-agent") continue;
    if (typeof node.projectCwd !== "string") continue;
    const directoryProblem = staticProjectCwdProblem(nodeId, node.projectCwd);
    if (directoryProblem !== undefined) {
      // A skill or extension path resolved against an unusable directory would
      // only repeat the same node with a misleading field, so one node reports
      // one fault.
      yield directoryProblem;
      continue;
    }
    try {
      resolveCoAgentSkills(node, node.projectCwd, nodeId);
    } catch (error) {
      // An authoring fault from the check is reported as it is; only an
      // unexpected throw is classified, and it keeps its message.
      yield coAgentSkillProblem(error, nodeId);
      continue;
    }
    if (typeof node.extensions === "function") continue;
    try {
      resolveNodeExtensions(node.extensions, node.projectCwd, nodeId);
    } catch (error) {
      yield coAgentExtensionProblem(error, nodeId);
    }
  }
}

/** Every node no path from `startAt` can ever reach, one fault per node. */
function* unreachableNodeProblems(workflow: WorkflowDefinition): Generator<WorkflowAuthoringError> {
  const reachable = new Set<string>([workflow.startAt]);
  const queue = [workflow.startAt];
  while (queue.length > 0) {
    const nodeId = queue.shift() as string;
    for (const edge of workflow.edges) {
      if (edge.from !== nodeId) {
        continue;
      }
      const targets = "to" in edge ? [edge.to] : Object.values(edge.switch.cases);
      for (const target of targets) {
        if (!reachable.has(target)) {
          reachable.add(target);
          queue.push(target);
        }
      }
    }
  }
  const unreachable = Object.keys(workflow.nodes).filter((nodeId) => !reachable.has(nodeId));
  if (unreachable.length > 0) {
    yield authoringError(`Workflow has unreachable nodes: ${unreachable.join(", ")}`, {
      code: "unreachableNode",
      nodes: unreachable,
    });
  }
}

function unknownNodeProblem(
  workflow: WorkflowDefinition,
  nodeId: string,
  description: string,
): WorkflowAuthoringError | undefined {
  // Own-property check so ids like "toString" cannot resolve through the
  // Object prototype and later dispatch an inherited function as a node.
  if (Object.hasOwn(workflow.nodes, nodeId)) return undefined;
  return authoringError(`${description}: ${nodeId}`, {
    code: "unknownNodeReference",
    nodeId,
    field: "edges",
  });
}

function* workflowEdgeProblems(
  workflow: WorkflowDefinition,
  edge: WorkflowEdge,
  outgoingEdges: Set<string>,
): Generator<WorkflowAuthoringError> {
  const unknownFrom = unknownNodeProblem(
    workflow,
    edge.from,
    "Workflow edge references unknown from-node",
  );
  if (unknownFrom !== undefined) yield unknownFrom;
  if (outgoingEdges.has(edge.from)) {
    yield authoringError(`Workflow node must not declare multiple outgoing edges: ${edge.from}`, {
      code: "multipleOutgoingEdges",
      nodeId: edge.from,
      field: "edges",
    });
  }
  outgoingEdges.add(edge.from);

  if ("to" in edge) {
    const unknownTo = unknownNodeProblem(
      workflow,
      edge.to,
      "Workflow edge references unknown to-node",
    );
    if (unknownTo !== undefined) yield unknownTo;
    return;
  }

  for (const target of Object.values(edge.switch.cases)) {
    const unknownTarget = unknownNodeProblem(
      workflow,
      target,
      "Workflow switch references unknown to-node",
    );
    if (unknownTarget !== undefined) yield unknownTarget;
  }
}

/**
 * Resolve the next node after `from` completed with `output`. Switch edges
 * route on a JSON path into the output (`$.field` or `$output.field`) or the
 * node result (`$result.outcome`).
 */
export function resolveNext(
  edges: WorkflowEdge[],
  from: string,
  output: unknown,
  result?: WorkflowNodeResult,
): string | null {
  const edge = edges.find((candidate) => candidate.from === from);
  if (!edge) {
    return null;
  }
  if ("to" in edge) {
    return edge.to;
  }
  return resolveSwitchTarget(edge, output, result);
}

/**
 * Resolve routing for a failed node. Only `$result.` switch edges apply, so a
 * workflow can explicitly route on outcomes like `failed` or `timed_out`.
 */
export function resolveNextForOutcome(
  edges: WorkflowEdge[],
  from: string,
  result: WorkflowNodeResult,
): string | null {
  const edge = edges.find((candidate) => candidate.from === from);
  if (!edge || "to" in edge || !edge.switch.on.startsWith("$result.")) {
    return null;
  }
  return resolveSwitchTarget(edge, undefined, result);
}

function resolveSwitchTarget(
  edge: Extract<WorkflowEdge, { switch: unknown }>,
  output: unknown,
  result: WorkflowNodeResult | undefined,
): string {
  const value = getBySwitchPath(output, result, edge.switch.on);
  if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
    throw new Error(`Workflow switch value must be scalar for ${edge.switch.on}`);
  }
  const next = edge.switch.cases[String(value)];
  if (!next) {
    throw new Error(`No workflow switch case for ${edge.switch.on}=${JSON.stringify(value)}`);
  }
  return next;
}

function getBySwitchPath(
  output: unknown,
  result: WorkflowNodeResult | undefined,
  jsonPath: string,
): unknown {
  if (jsonPath.startsWith("$result.")) {
    return getByPath(result, `$.${jsonPath.slice("$result.".length)}`);
  }
  if (jsonPath.startsWith("$output.")) {
    return getByPath(output, `$.${jsonPath.slice("$output.".length)}`);
  }
  return getByPath(output, jsonPath);
}

function getByPath(value: unknown, jsonPath: string): unknown {
  if (!jsonPath.startsWith("$.")) {
    throw new Error(`Unsupported JSON path: ${jsonPath}`);
  }
  return jsonPath
    .slice(2)
    .split(".")
    .reduce((current: unknown, key) => {
      if (current == null || typeof current !== "object") {
        return undefined;
      }
      return (current as Record<string, unknown>)[key];
    }, value);
}
