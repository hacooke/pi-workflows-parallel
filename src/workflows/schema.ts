import path from "node:path";
import { assertCoAgentSessionKey } from "../state/co-agent.js";
import { authoringError, type WorkflowAuthoringProblem } from "./authoring-error.js";
import { coAgentExtensionShapeIssues } from "./co-agent/extensions.js";
import { coAgentModelViolation } from "./co-agent/model.js";
import { coAgentReportContract, coAgentReportOptOutIssues } from "./co-agent/report-contract.js";
import {
  coAgentReportDataIssues,
  coAgentReportSchemaIssues,
  isPlainJsonObject,
} from "./co-agent/report-schema.js";
import { coAgentSkillShapeIssues } from "./co-agent/skills.js";
import {
  validateHumanDecisionChoices,
  validateHumanDecisionResponseForChoices,
} from "./human-decision-contract.js";
import { humanReviewNodeAuthoringProblems } from "./human-review-contract.js";
import { hasParentSegment } from "./path-rules.js";
import { PI_THINKING_LEVELS } from "./types.js";
import type {
  AgentNodeDefinition,
  ActionNodeDefinition,
  CheckpointNodeDefinition,
  CoAgentNodeDefinition,
  ComputeNodeDefinition,
  FunctionActionNodeDefinition,
  HumanReviewNodeContract,
  NotifyNodeDefinition,
  ShellActionNodeDefinition,
  WorkflowDefinition,
  WorkflowEdge,
  WorkflowNodeDefinition,
} from "./types.js";

const NODE_ID_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/;
/**
 * The largest node identity a bounded client view can carry. Every view that
 * carries a node identity bounds it at this size, because one client frame is at
 * most 1 MiB and no view may cut an identity. A longer identity is refused here,
 * where the workflow still loads, instead of leaving a stored run that no client
 * can display.
 */
export const NODE_ID_MAX_BYTES = 4 * 1024;

function fail(message: string): never {
  throw invalid(message);
}

/** Throw one authoring fault with the stable code the reporting surfaces use. */
function invalid(message: string, problem?: WorkflowAuthoringProblem): never {
  throw authoringError(
    `Invalid workflow definition: ${message}`,
    problem ?? { code: "invalidWorkflowDefinition" },
  );
}

/**
 * One node-scoped field fault. A node constructor validates before the authored
 * node id exists, so the id may be absent; the message then names the node type.
 */
function failNode(nodeId: string | undefined, field: string, message: string): never {
  invalid(message, nodeProblem(nodeId, field));
}

function nodeProblem(nodeId: string | undefined, field: string): WorkflowAuthoringProblem {
  return { code: "invalidNodeField", ...(nodeId === undefined ? {} : { nodeId }), field };
}

/**
 * One fault of a field whose owning node is only known when `from` was already
 * a string, so a malformed exit still reports its field.
 */
function failNodeOrField(nodeId: string | undefined, field: string, message: string): never {
  if (nodeId === undefined || nodeId.length === 0) {
    invalid(message, { code: "invalidWorkflowDefinition", field });
  }
  failNode(nodeId, field, message);
}

function assertRecord(
  value: unknown,
  description: string,
  problem?: WorkflowAuthoringProblem,
): asserts value is Record<string, unknown> {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    invalid(`${description} must be an object`, problem);
  }
}

function assertOptionalFunction(
  value: unknown,
  description: string,
  problem?: WorkflowAuthoringProblem,
): void {
  if (value !== undefined && typeof value !== "function") {
    invalid(`${description} must be a function when provided`, problem);
  }
}

function isJsonPrimitive(value: unknown): boolean {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

/**
 * Reject authored options that cannot be cloned. Composition deep-copies them
 * with `structuredClone`, so a function, a non-plain object, or a cycle must
 * fail here as a workflow validation error instead of a late clone error.
 */
function assertJsonClonable(
  value: unknown,
  description: string,
  problem?: WorkflowAuthoringProblem,
): void {
  const ancestors = new Set<object>();
  const visit = (current: unknown, at: string): void => {
    if (isJsonPrimitive(current)) return;
    if (typeof current !== "object" || current === null) {
      invalid(`${at} must be a JSON value`, problem);
    }
    if (ancestors.has(current)) invalid(`${at} must not contain cycles`, problem);
    if (!Array.isArray(current) && Object.getPrototypeOf(current) !== Object.prototype) {
      invalid(`${at} must be a plain JSON value`, problem);
    }
    ancestors.add(current);
    for (const [key, nested] of Object.entries(current)) {
      visit(nested, `${at}.${key}`);
    }
    ancestors.delete(current);
  };
  visit(value, description);
}

/**
 * Shared exact tool allowlist check. Untrusted tool names are rejected here so
 * the runtime never has to widen or repair an allowlist at launch time.
 */
function assertAllowedTools(
  allowedTools: unknown,
  nodeId: string | undefined,
  label: string,
): void {
  if (
    allowedTools !== undefined &&
    (!Array.isArray(allowedTools) ||
      allowedTools.some(
        (name) =>
          typeof name !== "string" ||
          !/^[A-Za-z_][A-Za-z0-9_-]*$/.test(name) ||
          name === "workflow",
      ) ||
      new Set(allowedTools).size !== allowedTools.length)
  ) {
    failNode(
      nodeId,
      "allowedTools",
      `node ${label} allowedTools must contain unique exact tool names other than workflow`,
    );
  }
}

function assertCommonNodeFields(
  node: WorkflowNodeDefinition,
  nodeId: string | undefined,
  label: string,
): void {
  if (
    node.timeoutMs !== undefined &&
    node.timeoutMs !== null &&
    typeof node.timeoutMs !== "function" &&
    (typeof node.timeoutMs !== "number" || !Number.isFinite(node.timeoutMs) || node.timeoutMs <= 0)
  ) {
    failNode(
      nodeId,
      "timeoutMs",
      `node ${label} timeoutMs must be null, a finite positive number, or a function`,
    );
  }
  if (node.statusDetail !== undefined && typeof node.statusDetail !== "string") {
    failNode(nodeId, "statusDetail", `node ${label} statusDetail must be a string`);
  }
}

export function assertValidAgentNode(node: AgentNodeDefinition, nodeId?: string): void {
  const label = nodeId ?? "agent";
  if (typeof node.prompt !== "function") {
    failNode(nodeId, "prompt", `node ${label} requires a prompt function`);
  }
  assertAllowedTools(node.allowedTools, nodeId, label);
  if (node.expectedOutput !== undefined && typeof node.expectedOutput !== "string") {
    const output = node.expectedOutput as { kind?: unknown; maxChars?: unknown };
    if (output === null || typeof output !== "object" || output.kind !== "assistant-message") {
      failNode(
        nodeId,
        "expectedOutput",
        `node ${label} expectedOutput must be a string or assistantMessage()`,
      );
    }
    const unknown = Object.keys(output).filter((key) => key !== "kind" && key !== "maxChars");
    if (unknown.length > 0) {
      failNode(
        nodeId,
        "expectedOutput",
        `node ${label} assistantMessage has unknown field ${JSON.stringify(unknown[0])}`,
      );
    }
    if (
      output.maxChars !== undefined &&
      (typeof output.maxChars !== "number" ||
        !Number.isInteger(output.maxChars) ||
        output.maxChars <= 0)
    ) {
      failNode(
        nodeId,
        "expectedOutput.maxChars",
        `node ${label} assistantMessage maxChars must be a positive integer`,
      );
    }
    if (node.validate !== undefined) {
      failNode(nodeId, "validate", `node ${label} cannot use validate with assistantMessage()`);
    }
  }
  assertOptionalFunction(node.validate, `node ${label} validate`, nodeProblem(nodeId, "validate"));
  assertCommonNodeFields(node, nodeId, label);
}

export function assertValidComputeNode(node: ComputeNodeDefinition, nodeId?: string): void {
  const label = nodeId ?? "compute";
  if (typeof node.run !== "function") {
    failNode(nodeId, "run", `node ${label} requires a run function`);
  }
  if (node.settingsRoute !== undefined && node.settingsRoute !== true) {
    failNode(nodeId, "settingsRoute", `node ${label} settingsRoute must be true when provided`);
  }
  assertCommonNodeFields(node, nodeId, label);
}

export function assertValidNotifyNode(node: NotifyNodeDefinition, nodeId?: string): void {
  const label = nodeId ?? "notify";
  if (typeof node.message !== "function") {
    failNode(nodeId, "message", `node ${label} requires a message function`);
  }
  if (node.kind !== undefined && node.kind !== "progress" && node.kind !== "final") {
    failNode(nodeId, "kind", `node ${label} kind must be progress or final`);
  }
  assertCommonNodeFields(node, nodeId, label);
}

export function assertValidActionNode(
  node: ActionNodeDefinition,
  nodeId?: string,
  defaultLabel = "action",
): void {
  const label = nodeId ?? defaultLabel;
  // Dispatch discriminates with `"exec" in node`, so validation must use the
  // same property semantics: a present-but-invalid `exec` is an error even
  // when a `run` function exists.
  const hasExec = "exec" in node;
  const hasRun = "run" in node;
  if (hasExec === hasRun) {
    failNode(nodeId, "run", `node ${label} requires exactly one of run or exec`);
  }
  if (node.effect === undefined || node.effect === null || typeof node.effect !== "object") {
    failNode(nodeId, "effect", `node ${label} requires a managed effect`);
  }
  if (typeof node.effect.type !== "string" || node.effect.type.trim().length === 0) {
    failNode(nodeId, "effect.type", `node ${label} effect type must be nonempty text`);
  }
  if (node.effect.recovery !== "idempotent" && node.effect.recovery !== "manual") {
    failNode(
      nodeId,
      "effect.recovery",
      `node ${label} effect recovery must be idempotent or manual`,
    );
  }
  if (!("request" in node.effect)) {
    failNode(
      nodeId,
      "effect.request",
      `node ${label} effect requires request data or a request function`,
    );
  }
  if (hasExec) {
    if (typeof node.exec !== "function") {
      failNode(nodeId, "exec", `node ${label} exec must be a function`);
    }
    const shell = node as ShellActionNodeDefinition;
    assertOptionalFunction(shell.parse, `node ${label} parse`);
    assertShellUpdates(shell, nodeId, label);
  } else if (typeof (node as FunctionActionNodeDefinition).run !== "function") {
    failNode(nodeId, "run", `node ${label} run must be a function`);
  }
  assertCommonNodeFields(node, nodeId, label);
}

export function assertValidShellActionNode(node: ShellActionNodeDefinition, nodeId?: string): void {
  // A shell action is an action: the shell constructor and `action()` share one
  // contract, and only the message label of the default id differs.
  assertValidActionNode(node, nodeId, "shell");
}

function assertShellUpdates(
  node: ShellActionNodeDefinition,
  nodeId: string | undefined,
  label: string,
): void {
  if (node.updates === undefined) return;
  if (node.updates === null || typeof node.updates !== "object") {
    failNode(nodeId, "updates", `node ${label} updates must be an object`);
  }
  if (typeof node.updates.parseLine !== "function") {
    failNode(nodeId, "updates.parseLine", `node ${label} updates.parseLine must be a function`);
  }
  if (node.updates.streams !== undefined) {
    if (
      !Array.isArray(node.updates.streams) ||
      node.updates.streams.length === 0 ||
      node.updates.streams.some((stream) => stream !== "stdout" && stream !== "stderr")
    ) {
      failNode(
        nodeId,
        "updates.streams",
        `node ${label} updates.streams must contain stdout or stderr`,
      );
    }
  }
}

export function assertValidCheckpointNode(node: CheckpointNodeDefinition, nodeId?: string): void {
  const label = nodeId ?? "checkpoint";
  if (node.summary !== undefined && typeof node.summary !== "string") {
    failNode(nodeId, "summary", `node ${label} summary must be a string`);
  }
  assertOptionalFunction(node.run, `node ${label} run`);
  if ("review" in (node as unknown as Record<string, unknown>)) {
    invalid(`node ${label} review is not supported anymore; use humanReview()`, {
      code: "removedAuthoringField",
      ...(nodeId === undefined ? {} : { nodeId }),
      field: "review",
    });
  }
  if (node.humanDecision !== undefined && node.humanReview !== undefined) {
    failNode(
      nodeId,
      "humanReview",
      `node ${label} cannot declare both humanDecision and humanReview`,
    );
  }
  if (node.humanDecision !== undefined) {
    assertRecord(node.humanDecision, `node ${label} humanDecision`);
    if (
      (typeof node.humanDecision.audience !== "string" ||
        node.humanDecision.audience.length === 0) &&
      typeof node.humanDecision.audience !== "function"
    ) {
      failNode(
        nodeId,
        "humanDecision.audience",
        `node ${label} humanDecision audience must be a non-empty string or function`,
      );
    }
    assertRecord(node.humanDecision.choices, `node ${label} humanDecision choices`);
    if (Object.keys(node.humanDecision.choices).length === 0) {
      failNode(
        nodeId,
        "humanDecision.choices",
        `node ${label} humanDecision choices must not be empty`,
      );
    }
    if (typeof node.humanDecision.request !== "function") {
      failNode(
        nodeId,
        "humanDecision.request",
        `node ${label} humanDecision request must be a function`,
      );
    }
    if (
      node.humanDecision.onTimeout !== undefined &&
      typeof node.humanDecision.onTimeout !== "function"
    ) {
      assertRecord(node.humanDecision.onTimeout, `node ${label} humanDecision onTimeout`);
      if (
        typeof node.humanDecision.onTimeout.afterMs !== "number" ||
        !Number.isFinite(node.humanDecision.onTimeout.afterMs) ||
        node.humanDecision.onTimeout.afterMs <= 0
      ) {
        failNode(
          nodeId,
          "humanDecision.onTimeout.afterMs",
          `node ${label} humanDecision onTimeout afterMs must be a finite positive number`,
        );
      }
      assertRecord(
        node.humanDecision.onTimeout.response,
        `node ${label} humanDecision onTimeout response`,
      );
    }
  }
  if (node.humanReview !== undefined) {
    assertValidHumanReviewNode(node.humanReview, nodeId, label);
  }
  assertCommonNodeFields(node, nodeId, label);
}

function assertValidHumanReviewNode(
  contract: HumanReviewNodeContract,
  nodeId: string | undefined,
  label: string,
): void {
  const problems = humanReviewNodeAuthoringProblems(contract, "humanReview");
  const problem = problems[0];
  if (problem !== undefined) {
    if (problem.code === "removedAuthoringField") {
      invalid(`node ${label} ${problem.field} is not supported anymore; ${problem.message}`, {
        code: problem.code,
        ...(nodeId === undefined ? {} : { nodeId }),
        field: problem.field,
      });
    }
    failNode(nodeId, problem.field, `node ${label} ${problem.field} ${problem.message}`);
  }
  try {
    validateHumanDecisionChoices(contract.choices);
  } catch (error) {
    failNode(
      nodeId,
      "humanReview.choices",
      `node ${label} humanReview choices ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const staticTimeout =
    contract.onTimeout !== undefined && typeof contract.onTimeout !== "function"
      ? contract.onTimeout
      : undefined;
  if (staticTimeout === undefined) return;
  try {
    validateHumanDecisionResponseForChoices(contract.choices, staticTimeout.response, {
      responseSchema: contract.review.responseSchema,
    });
  } catch (error) {
    failNode(
      nodeId,
      "humanReview.onTimeout.response",
      `node ${label} humanReview onTimeout response ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Upper bound for `maxReportReminders`. Reminders are a bounded recovery
 * nudge, not a retry loop; past two turns the model is not going to submit and
 * the node must fail with a clear blocker instead.
 */
export const MAX_CO_AGENT_REPORT_REMINDERS = 2;

/** Default reminder count when `onMissingReport` is `remind`. */
export const DEFAULT_CO_AGENT_REPORT_REMINDERS = 2;

const THINKING_LEVELS: ReadonlySet<string> = new Set(PI_THINKING_LEVELS);

const CO_AGENT_WORKER_RETENTION: ReadonlySet<string> = new Set([
  "always",
  "never",
  "on-success",
  "on-failure",
]);

const CO_AGENT_RECOVERY: ReadonlySet<string> = new Set(["manual", "idempotent"]);

const CO_AGENT_MISSING_REPORT: ReadonlySet<string> = new Set(["remind", "fail"]);

/**
 * Fields the co-agent contract replaced. They are rejected instead of ignored,
 * because a silently unused authority or retention field hides a real
 * behaviour change from the workflow author.
 */
const REMOVED_CO_AGENT_FIELDS: ReadonlyArray<readonly [field: string, replacement: string]> = [
  ["skillPath", "use skills"],
  ["resultSchema", "use validate"],
  ["paneRetention", "use workerRetention"],
  ["blockedRecovery", "use onMissingReport and maxReportReminders"],
];

/**
 * Validates the co-agent node contract only. Spawn, transport, reporting, and
 * retention are runtime concerns and are not enforced here.
 */
export function assertValidCoAgentNode(node: CoAgentNodeDefinition, nodeId?: string): void {
  const label = nodeId ?? "co-agent";
  for (const [field, replacement] of REMOVED_CO_AGENT_FIELDS) {
    if (field in node) {
      invalid(`node ${label} ${field} is not supported anymore; ${replacement}`, {
        code: "removedAuthoringField",
        ...(nodeId === undefined ? {} : { nodeId }),
        field,
      });
    }
  }
  if (node.role !== undefined && (typeof node.role !== "string" || node.role.trim().length === 0)) {
    failNode(nodeId, "role", `node ${label} role must be a non-empty display label when provided`);
  }
  if (node.sessionKey !== undefined) {
    try {
      assertCoAgentSessionKey(node.sessionKey);
    } catch (error) {
      failNode(
        nodeId,
        "sessionKey",
        `node ${label} ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const skillIssues = coAgentSkillShapeIssues(node.skills);
  if (skillIssues.length > 0) {
    failNode(nodeId, "skills", `node ${label} ${skillIssues[0]}`);
  }
  // A resolver is checked when it runs: only the runtime knows the run input and
  // the earlier node outputs it reads. A static list gets the shape rule the
  // runtime applies to a resolved one, before any path is probed.
  if (typeof node.extensions !== "function") {
    const extensionIssues = coAgentExtensionShapeIssues(node.extensions);
    if (extensionIssues.length > 0) {
      failNode(nodeId, "extensions", `node ${label} ${extensionIssues[0]}`);
    }
  }
  if (typeof node.prompt !== "function") {
    failNode(nodeId, "prompt", `node ${label} requires a prompt function`);
  }
  // A resolver is checked when it runs: only the runtime knows the run input,
  // the earlier node outputs, and whether the derived directory exists.
  if (typeof node.projectCwd !== "function") {
    if (typeof node.projectCwd !== "string" || node.projectCwd.trim().length === 0) {
      failNode(
        nodeId,
        "projectCwd",
        `node ${label} requires a non-empty projectCwd string or resolver`,
      );
    }
    if (!path.isAbsolute(node.projectCwd)) {
      failNode(nodeId, "projectCwd", `node ${label} projectCwd must be an absolute path`);
    }
    if (hasParentSegment(node.projectCwd)) {
      failNode(nodeId, "projectCwd", `node ${label} projectCwd must not contain a '..' segment`);
    }
  }
  assertAllowedTools(node.allowedTools, nodeId, label);
  // A resolver is checked when it runs: only the runtime knows the run input and
  // the earlier node outputs it reads. The static string gets the same rule the
  // runtime applies to a resolved value.
  if (typeof node.model !== "function") {
    const modelViolation = coAgentModelViolation(node.model);
    if (modelViolation !== undefined) {
      failNode(nodeId, "model", `node ${label} model ${modelViolation}`);
    }
  }
  if (node.thinking !== undefined && !THINKING_LEVELS.has(node.thinking)) {
    failNode(
      nodeId,
      "thinking",
      `node ${label} thinking must be one of ${[...THINKING_LEVELS].join(", ")}`,
    );
  }
  assertOptionalFunction(node.validate, `node ${label} validate`, nodeProblem(nodeId, "validate"));
  assertCoAgentReportContract(node, nodeId, label);
  if (node.onMissingReport !== undefined && !CO_AGENT_MISSING_REPORT.has(node.onMissingReport)) {
    failNode(nodeId, "onMissingReport", `node ${label} onMissingReport must be remind or fail`);
  }
  if (node.maxReportReminders !== undefined && node.onMissingReport === "fail") {
    failNode(
      nodeId,
      "maxReportReminders",
      `node ${label} maxReportReminders cannot be set when onMissingReport is fail`,
    );
  }
  if (node.maxReportReminders !== undefined) {
    if (
      typeof node.maxReportReminders !== "number" ||
      !Number.isInteger(node.maxReportReminders) ||
      node.maxReportReminders < 0 ||
      node.maxReportReminders > MAX_CO_AGENT_REPORT_REMINDERS
    ) {
      failNode(
        nodeId,
        "maxReportReminders",
        `node ${label} maxReportReminders must be an integer between 0 and ${MAX_CO_AGENT_REPORT_REMINDERS}`,
      );
    }
  }
  if (node.workerRetention !== undefined && !CO_AGENT_WORKER_RETENTION.has(node.workerRetention)) {
    failNode(
      nodeId,
      "workerRetention",
      `node ${label} workerRetention must be one of ${[...CO_AGENT_WORKER_RETENTION].join(", ")}`,
    );
  }
  if (node.recovery !== undefined && !CO_AGENT_RECOVERY.has(node.recovery)) {
    failNode(nodeId, "recovery", `node ${label} recovery must be manual or idempotent`);
  }
  if (node.backendOptions !== undefined) {
    assertRecord(
      node.backendOptions,
      `node ${label} backendOptions`,
      nodeProblem(nodeId, "backendOptions"),
    );
    const blank = Object.keys(node.backendOptions).find((key) => key.trim().length === 0);
    if (blank !== undefined) {
      failNode(nodeId, "backendOptions", `node ${label} backendOptions keys must be non-empty`);
    }
    assertJsonClonable(
      node.backendOptions,
      `node ${label} backendOptions`,
      nodeProblem(nodeId, "backendOptions"),
    );
  }
  assertCommonNodeFields(node, nodeId, label);
}

/**
 * Validate the serialisable report contract of a co-agent node.
 *
 * The schema is enforced by the child bridge and re-checked by the engine, so
 * an unsupported keyword or a typo must fail here instead of degrading into a
 * contract that silently accepts everything. An example is guidance only, but a
 * wrong example teaches the model the wrong shape, so it must satisfy the
 * schema it is shown with.
 */
function assertCoAgentReportContract(
  node: CoAgentNodeDefinition,
  nodeId: string | undefined,
  label = nodeId ?? "co-agent",
): void {
  const optOutIssues = coAgentReportOptOutIssues(node);
  if (optOutIssues.length > 0) {
    failNode(nodeId, "reportSchema", `node ${label} ${optOutIssues[0]}`);
  }
  // A declared schema must be a schema document. A scalar is neither a typed
  // contract nor an explicit opt-out, so it fails with the type problem: the
  // author did declare one, and pointing them at the opt-out would be wrong.
  if (
    node.reportSchema !== undefined &&
    node.reportSchema !== null &&
    !isPlainJsonObject(node.reportSchema)
  ) {
    failNode(
      nodeId,
      "reportSchema",
      `node ${label} reportSchema must be a plain JSON Schema object`,
    );
  }
  const contract = coAgentReportContract(node);
  if (contract.mode === "undeclared") {
    failNode(
      nodeId,
      "reportSchema",
      `node ${label} requires reportSchema: declare a JSON Schema, or opt out explicitly with reportSchema: null (authoring spelling reportData: "none") for a message-only report`,
    );
  }
  if (contract.mode === "message-only") {
    if (node.reportExample !== undefined) {
      failNode(
        nodeId,
        "reportExample",
        `node ${label} reportExample needs a non-null reportSchema; a message-only node accepts no data`,
      );
    }
    if (node.validate !== undefined) {
      failNode(
        nodeId,
        "validate",
        `node ${label} validate needs a non-null reportSchema; remove validate for a message-only node (reportSchema: null or reportData: "none"), or declare a reportSchema`,
      );
    }
    return;
  }
  const schemaIssues = coAgentReportSchemaIssues(contract.schema);
  if (schemaIssues.length > 0) {
    failNode(nodeId, "reportSchema", `node ${label} reportSchema ${schemaIssues.join("; ")}`);
  }
  if (node.reportExample === undefined) return;
  assertJsonClonable(
    node.reportExample,
    `node ${label} reportExample`,
    nodeProblem(nodeId, "reportExample"),
  );
  const exampleIssues = coAgentReportDataIssues(contract.schema, node.reportExample);
  if (exampleIssues.length > 0) {
    failNode(
      nodeId,
      "reportExample",
      `node ${label} reportExample does not satisfy reportSchema: ${exampleIssues.join("; ")}`,
    );
  }
}

function assertValidNode(node: WorkflowNodeDefinition, nodeId: string): void {
  const label = nodeId;
  switch (node.nodeType) {
    case "agent":
      assertValidAgentNode(node, nodeId);
      return;
    case "compute":
      assertValidComputeNode(node, nodeId);
      return;
    case "notify":
      assertValidNotifyNode(node, nodeId);
      return;
    case "action":
      assertValidActionNode(node, nodeId);
      return;
    case "checkpoint":
      assertValidCheckpointNode(node, nodeId);
      return;
    case "co-agent":
      assertValidCoAgentNode(node, nodeId);
      return;
    default:
      invalid(
        `node ${label} has unknown nodeType ${String((node as { nodeType?: unknown }).nodeType)}`,
        { code: "unknownNodeType", nodeId, field: "nodeType" },
      );
  }
}

function assertValidEdgeShape(edge: WorkflowEdge, index: number): void {
  assertRecord(edge, `edge ${index}`);
  if (typeof edge.from !== "string" || edge.from.length === 0) {
    fail(`edge ${index} requires a from node id`);
  }
  if ("to" in edge) {
    if (typeof edge.to !== "string" || edge.to.length === 0) {
      fail(`edge ${index} requires a to node id`);
    }
    return;
  }
  assertRecord(edge.switch, `edge ${index} switch`);
  if (typeof edge.switch.on !== "string" || edge.switch.on.length === 0) {
    fail(`edge ${index} switch.on must be a JSON path string`);
  }
  // Routing only understands these prefixes; rejecting others here prevents
  // the source node from executing its side effects before a routing error.
  const on = edge.switch.on;
  if (!on.startsWith("$.") && !on.startsWith("$output.") && !on.startsWith("$result.")) {
    fail(`edge ${index} switch.on must start with "$.", "$output.", or "$result."`);
  }
  assertRecord(edge.switch.cases, `edge ${index} switch.cases`);
  if (Object.keys(edge.switch.cases).length === 0) {
    fail(`edge ${index} switch.cases must not be empty`);
  }
  for (const [caseKey, target] of Object.entries(edge.switch.cases)) {
    if (typeof target !== "string" || target.length === 0) {
      fail(`edge ${index} switch case ${JSON.stringify(caseKey)} must map to a node id`);
    }
  }
}

/**
 * Names claimed by `/workflow` subcommands; a workflow with one of these
 * names could never be started because the keyword wins the argument slot.
 */
const RESERVED_WORKFLOW_NAMES = new Set([
  "answer",
  "cancel",
  "change-settings",
  "list",
  "pause",
  "queue-follow-up",
  "remove-follow-up",
  "resume",
  "select",
  "status",
]);

export function assertValidWorkflowDefinitionShape(
  definition: WorkflowDefinition,
  options: { compiled?: boolean } = {},
): void {
  assertRecord(definition, "workflow");
  if (typeof definition.name !== "string" || definition.name.length === 0) {
    fail("workflow requires a name");
  }
  if (RESERVED_WORKFLOW_NAMES.has(definition.name)) {
    fail(`workflow name ${JSON.stringify(definition.name)} is reserved for /workflow subcommands`);
  }
  if (definition.source !== undefined && typeof definition.source !== "string") {
    fail("workflow source must be a string");
  }
  if (
    definition.contractId !== undefined &&
    (typeof definition.contractId !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(definition.contractId))
  ) {
    fail("workflow contractId must be a stable identifier");
  }
  assertOptionalFunction(definition.input, "workflow input");
  if (definition.settings !== undefined) {
    assertRecord(definition.settings, "workflow settings");
    if (
      typeof definition.settings.initial !== "function" &&
      definition.settings.initial === undefined
    ) {
      fail("workflow settings requires initial");
    }
    if (typeof definition.settings.parse !== "function") {
      fail("workflow settings requires a parse function");
    }
    if (!Array.isArray(definition.settings.paths)) {
      fail("workflow settings paths must be an array");
    }
    assertOptionalFunction(definition.settings.validateChange, "workflow settings validateChange");
  }
  if (
    definition.title !== undefined &&
    typeof definition.title !== "string" &&
    typeof definition.title !== "function"
  ) {
    fail("workflow title must be a string or function");
  }
  if ("presentationPrompt" in definition) {
    fail("presentationPrompt is not supported; use an explicit assistant-response node");
  }
  if (typeof definition.startAt !== "string" || definition.startAt.length === 0) {
    fail("workflow requires startAt");
  }
  if (
    definition.maxSteps !== undefined &&
    (typeof definition.maxSteps !== "number" ||
      !Number.isInteger(definition.maxSteps) ||
      definition.maxSteps <= 0)
  ) {
    fail("workflow maxSteps must be a positive integer");
  }
  assertRecord(definition.nodes, "workflow nodes");
  if (Object.keys(definition.nodes).length === 0) {
    fail("workflow requires at least one node");
  }
  for (const [nodeId, node] of Object.entries(definition.nodes)) {
    const segments = nodeId.split("/");
    if (
      segments.some(
        (segment) =>
          !NODE_ID_PATTERN.test(segment) || (!options.compiled && segment.startsWith("__piw_")),
      ) ||
      (!options.compiled && segments.length !== 1)
    ) {
      invalid(`node id ${JSON.stringify(nodeId)} must match ${NODE_ID_PATTERN.source}`, {
        code: "invalidNodeField",
        nodeId,
        field: "id",
      });
    }
    if (Buffer.byteLength(nodeId, "utf8") > NODE_ID_MAX_BYTES) {
      invalid(
        `node id ${JSON.stringify(nodeId.slice(0, 64))} must be at most ${NODE_ID_MAX_BYTES} bytes`,
        { code: "invalidNodeField", nodeId, field: "id" },
      );
    }
    // Ids like __proto__ or toString would collide with Object prototype
    // members in the plain-object maps used for outputs and results.
    if (nodeId in Object.prototype) {
      invalid(`node id ${JSON.stringify(nodeId)} shadows an Object prototype member`, {
        code: "invalidNodeField",
        nodeId,
        field: "id",
      });
    }
    assertRecord(node, `node ${nodeId}`, nodeProblem(nodeId, "node"));
    assertValidNode(node, nodeId);
  }
  if (definition.includes !== undefined) {
    assertRecord(definition.includes, "workflow includes");
    for (const [mountName, include] of Object.entries(definition.includes)) {
      if (!NODE_ID_PATTERN.test(mountName) || mountName.startsWith("__piw_")) {
        invalid(`include name ${JSON.stringify(mountName)} must match ${NODE_ID_PATTERN.source}`, {
          code: "invalidWorkflowDefinition",
          nodeId: mountName,
          field: "includes",
        });
      }
      if (Object.hasOwn(definition.nodes, mountName)) {
        invalid(`include name ${JSON.stringify(mountName)} collides with a node id`, {
          code: "duplicateNodeId",
          nodeId: mountName,
          field: "includes",
        });
      }
      assertRecord(include, `include ${mountName}`, nodeProblem(mountName, "includes"));
      if (
        typeof include.workflow !== "string" &&
        (include.workflow === null || typeof include.workflow !== "object")
      ) {
        invalid(`include ${mountName} requires a workflow definition or reference`, {
          ...nodeProblem(mountName, "workflow"),
        });
      }
      assertOptionalFunction(
        include.input,
        `include ${mountName} input`,
        nodeProblem(mountName, "input"),
      );
      assertOptionalFunction(
        include.settings,
        `include ${mountName} settings`,
        nodeProblem(mountName, "settings"),
      );
      if (
        include.contract !== undefined &&
        (include.contract === null || typeof include.contract !== "object")
      ) {
        invalid(`include ${mountName} contract must be a workflow definition`, {
          ...nodeProblem(mountName, "contract"),
        });
      }
    }
  }
  if (definition.exits !== undefined) {
    assertRecord(definition.exits, "workflow exits");
    if (Object.keys(definition.exits).length === 0) fail("workflow exits must not be empty");
    for (const [exitName, exit] of Object.entries(definition.exits)) {
      // The authored node an exit fault belongs to, when it is still readable.
      const exitNodeId =
        exit != null && typeof exit === "object" && typeof exit.from === "string"
          ? exit.from
          : undefined;
      if (!NODE_ID_PATTERN.test(exitName) || exitName.startsWith("__piw_")) {
        invalid(`exit name ${JSON.stringify(exitName)} must match ${NODE_ID_PATTERN.source}`, {
          code: "invalidWorkflowDefinition",
          ...(exitNodeId === undefined ? {} : { nodeId: exitNodeId }),
          field: "exits",
        });
      }
      assertRecord(exit, `exit ${exitName}`, nodeProblem(exitNodeId, `exits.${exitName}`));
      if (typeof exit.from !== "string" || exit.from.length === 0) {
        failNodeOrField(exit.from, `exits.${exitName}`, `exit ${exitName} requires from`);
      }
      assertOptionalFunction(
        exit.validate,
        `exit ${exitName} validate`,
        nodeProblem(exit.from, `exits.${exitName}.validate`),
      );
    }
  }
  if (!Array.isArray(definition.edges)) {
    fail("workflow edges must be an array");
  }
  definition.edges.forEach(assertValidEdgeShape);
}
