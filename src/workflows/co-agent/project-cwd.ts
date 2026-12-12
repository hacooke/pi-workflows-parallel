/**
 * Filesystem contract for a co-agent worker directory (`co-agent.projectCwd`).
 *
 * The runtime resolves a `projectCwd` once per attempt and checks the resolved
 * value before the launch intent is recorded. Definition-time validation can
 * only check a static string, so the authoring check applies the same rules to
 * it. Keeping both surfaces on {@link projectCwdViolation} is what makes `start`
 * and `validate` report the same fault for the same directory.
 */

import { statSync } from "node:fs";
import path from "node:path";
import { authoringError, type WorkflowAuthoringError } from "../authoring-error.js";
import { errorMessage } from "../errors.js";
import { hasParentSegment } from "../path-rules.js";

/**
 * The first rule a worker directory breaks, or `undefined` when it is usable:
 * absolute, no `..` segment, existing, and a directory.
 */
export function projectCwdViolation(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim().length === 0) return "must be a non-empty string";
  if (!path.isAbsolute(value)) return "must be an absolute path";
  if (hasParentSegment(value)) return "must not contain a '..' segment";
  const stats = statSync(value, { throwIfNoEntry: false });
  if (stats === undefined) return "does not exist";
  if (!stats.isDirectory()) return "is not a directory";
  return undefined;
}

/**
 * Reject a resolved worker directory, naming the node, the exact resolved
 * value, and the one rule it broke.
 */
export function assertUsableProjectCwd(value: unknown, nodeId: string): asserts value is string {
  const violation = projectCwdViolation(value);
  if (violation !== undefined) {
    throw new Error(
      `Co-agent node ${nodeId} projectCwd ${describeResolvedValue(value)} ${violation}`,
    );
  }
}

/**
 * The same rule as a node-scoped authoring fault, for a directory the
 * definition declares statically. A probe that throws (`EACCES`, `ENOTDIR`,
 * `ELOOP`) is reported with its own code instead of escaping as an
 * unclassified error, so one bad directory cannot hide the rest of a report.
 */
export function staticProjectCwdProblem(
  nodeId: string,
  value: string,
): WorkflowAuthoringError | undefined {
  let violation: string | undefined;
  try {
    violation = projectCwdViolation(value);
  } catch (error) {
    violation = `could not be inspected: ${describeFsError(error)}`;
  }
  if (violation === undefined) return undefined;
  return authoringError(
    `Co-agent node ${nodeId} projectCwd ${JSON.stringify(value)} ${violation}`,
    { code: "invalidNodeField", nodeId, field: "projectCwd" },
  );
}

/** Printable form of a resolved value, so a bad resolver names what it returned. */
function describeResolvedValue(value: unknown): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

/** Error code of an fs failure, or its message when it carries no code. */
function describeFsError(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.length > 0 ? code : errorMessage(error);
}
