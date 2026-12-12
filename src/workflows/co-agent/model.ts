/**
 * Worker model identity contract for a co-agent node (`co-agent.model`).
 *
 * The runtime resolves a `model` once per attempt and checks the resolved value
 * before the launch intent is recorded. Definition-time validation can only
 * check a static string, so both surfaces apply {@link coAgentModelViolation}
 * and cannot reject different values for the same field.
 *
 * Omission is valid and means "no model is passed", so the worker keeps its own
 * default. Every other value must be one exact `provider/model` identity: the
 * first worker turn is billed and attributed to a model, so a near miss is never
 * trimmed, split, or guessed at.
 */

/**
 * One exact `<provider>/<model-id>` identity: both sides non-empty and free of
 * whitespace or C0 control characters, with exactly one separator. A bare model
 * id, a trailing slash, a second slash, a value with surrounding spaces, or a
 * value carrying a NUL (which only fails later, inside argv) does not match.
 */
export const CO_AGENT_MODEL_PATTERN = String.raw`^[^\s\u0000-\u001f/]+/[^\s\u0000-\u001f/]+$`;

/** The shape an author is told to write, in one spelling. */
export const CO_AGENT_MODEL_SHAPE =
  '"<provider>/<model-id>", for example "anthropic/claude-sonnet-4-5"';

const MODEL_PATTERN = new RegExp(CO_AGENT_MODEL_PATTERN, "u");

/**
 * The one rule this field breaks, or `undefined` when it is usable. `undefined`
 * is legal: the node then passes no model at all.
 */
export function coAgentModelViolation(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string" && MODEL_PATTERN.test(value)) return undefined;
  return `must be a non-empty identity of the form ${CO_AGENT_MODEL_SHAPE}; received ${describeValue(value)}`;
}

/**
 * Reject a resolved worker model, naming the node, the rule, and the exact value
 * the resolver returned, so a bad resolver cannot hide which model it asked for.
 */
export function assertUsableCoAgentModel(value: unknown, nodeId: string): void {
  const violation = coAgentModelViolation(value);
  if (violation !== undefined) {
    throw new Error(`Co-agent node ${nodeId} model ${violation}`);
  }
}

/** Printable form of a value, so an error quotes exactly what was supplied. */
function describeValue(value: unknown): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}
