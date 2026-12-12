/**
 * Extension contract for workflow co-agent workers (HCO-156).
 *
 * A worker is spawned with `noDefaultExtensions: true`, so it never inherits
 * the user's extensions implicitly: a workflow extension added to a worker would
 * duplicate tools and could re-register the workflow itself. The only extensions
 * a worker loads are the ones this module computes, in this order:
 *
 * 1. the workflow bridge that provides `workflow_status` (always, exactly once);
 * 2. the environment-level allowlist `PI_WORKFLOWS_CO_AGENT_EXTENSIONS`, for a
 *    provider extension every worker in this environment needs;
 * 3. the node's `extensions` field, for a workflow-specific extension.
 *
 * Duplicates are collapsed by resolved absolute path, keeping the first
 * occurrence, so the bridge always loads first and a node that names the bridge
 * path again adds nothing.
 *
 * `extensions` follows the `skills` contract: an entry is a filesystem path,
 * never a package name. An entry may be a file or a directory, must exist, must
 * be absolute or relative to the resolved `projectCwd`, and may not contain a
 * `..` segment. Definition-time validation sees only a static `projectCwd`, so
 * the shared graph collector checks that case and the runtime checks again
 * before the launch intent for a resolver. Only this module decides what a
 * usable extension path is, so both checks agree.
 *
 * The environment value is a JSON array of absolute paths, bounded in entry
 * count, path length, and total bytes, so a malformed or oversized environment
 * cannot push arbitrary data into a child process. It is parsed and resolved in
 * the runtime before the launch intent, so a bad default spawns no worker and
 * leaves no `launching` row.
 */

import { readdirSync, realpathSync, statSync, type Stats } from "node:fs";
import path from "node:path";
import {
  authoringError,
  isWorkflowAuthoringError,
  type WorkflowAuthoringError,
} from "../authoring-error.js";
import { errorMessage } from "../errors.js";
import { hasParentSegment } from "../path-rules.js";

/**
 * Environment variable carrying the extension allowlist applied to every
 * workflow co-agent worker in this environment.
 *
 * Format: a JSON array of absolute filesystem paths, for example
 * `["/opt/pi/extensions/opencode-console.js"]`. Unset, empty, or whitespace
 * means no default extension. Any other value is rejected before launch.
 */
export const CO_AGENT_EXTENSIONS_ENV = "PI_WORKFLOWS_CO_AGENT_EXTENSIONS";

/** Maximum number of entries the environment allowlist may carry. */
export const MAX_CO_AGENT_ENVIRONMENT_EXTENSIONS = 32;

/** Maximum UTF-8 byte length of the whole environment value. */
export const MAX_CO_AGENT_EXTENSIONS_ENV_BYTES = 16 * 1024;

/** Maximum UTF-8 byte length of one extension path. */
export const MAX_CO_AGENT_EXTENSION_PATH_BYTES = 4096;

/** Shape problems for one node `extensions` field; each message is complete. */
export function coAgentExtensionShapeIssues(extensions: unknown): string[] {
  if (extensions === undefined) return [];
  if (!Array.isArray(extensions)) return ["extensions must be an array of filesystem paths"];
  const issues: string[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of extensions.entries()) {
    const problem = extensionPathProblem(entry);
    if (problem !== undefined) {
      issues.push(`extensions[${index}] ${problem}`);
      continue;
    }
    const value = entry as string;
    if (seen.has(value)) {
      issues.push(`extensions lists ${JSON.stringify(value)} more than once`);
      continue;
    }
    seen.add(value);
  }
  return issues;
}

/**
 * Parse the environment allowlist into absolute paths, or throw with the reason
 * it cannot be used.
 *
 * The failure names the variable and the rule it broke. It never throws a raw
 * JSON or filesystem error, because the operator configured one value and must
 * be told which one is wrong.
 */
export function readCoAgentExtensionsEnv(
  value: string | undefined | null = process.env[CO_AGENT_EXTENSIONS_ENV],
): string[] {
  if (value === undefined || value === null) return [];
  const trimmed = value.trim();
  if (trimmed.length === 0) return [];
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes > MAX_CO_AGENT_EXTENSIONS_ENV_BYTES) {
    throw new Error(
      `${CO_AGENT_EXTENSIONS_ENV} is ${bytes} bytes; the limit is ${MAX_CO_AGENT_EXTENSIONS_ENV_BYTES}. List only the provider extensions every worker needs.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new Error(
      `${CO_AGENT_EXTENSIONS_ENV} must be a JSON array of absolute extension paths: ${errorMessage(error)}`,
    );
  }
  if (!Array.isArray(parsed)) {
    throw new Error(
      `${CO_AGENT_EXTENSIONS_ENV} must be a JSON array of absolute extension paths, e.g. ["/opt/pi/extensions/provider.js"]`,
    );
  }
  if (parsed.length > MAX_CO_AGENT_ENVIRONMENT_EXTENSIONS) {
    throw new Error(
      `${CO_AGENT_EXTENSIONS_ENV} lists ${parsed.length} extensions; the limit is ${MAX_CO_AGENT_ENVIRONMENT_EXTENSIONS}`,
    );
  }
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const [index, entry] of parsed.entries()) {
    const problem = extensionPathProblem(entry);
    if (problem !== undefined) {
      throw new Error(`${CO_AGENT_EXTENSIONS_ENV}[${index}] ${problem}`);
    }
    const value = entry as string;
    if (!path.isAbsolute(value)) {
      throw new Error(
        `${CO_AGENT_EXTENSIONS_ENV}[${index}] ${JSON.stringify(value)} must be an absolute path; the runtime has no worker directory to resolve a relative default against`,
      );
    }
    if (seen.has(value)) {
      throw new Error(`${CO_AGENT_EXTENSIONS_ENV} lists ${JSON.stringify(value)} more than once`);
    }
    seen.add(value);
    resolved.push(value);
  }
  return resolved;
}

/**
 * Parse and probe the environment allowlist: absolute, bounded, existing.
 *
 * Every failure is a plain error naming the variable, because the operator
 * configured one environment value and there is no node field to attribute.
 */
export function resolveCoAgentEnvironmentExtensions(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  return readCoAgentExtensionsEnv(env[CO_AGENT_EXTENSIONS_ENV]).map(assertUsableEnvExtension);
}

/**
 * Compute the exact extension list for one worker.
 *
 * `bridgePath` is the already-resolved absolute bridge path and always comes
 * first. `environment` is the already-resolved allowlist from
 * {@link resolveCoAgentEnvironmentExtensions}. `nodeExtensions` is the node's
 * own `extensions` value after any resolver has been evaluated; its entries are
 * resolved against `projectCwd` and checked here, so a bad node path fails
 * before the worker exists and the error names the node and the path. A caller
 * that evaluates a resolver is responsible for awaiting it first, because this
 * function stays synchronous.
 *
 * Deduplication is by resolved absolute path, so two spellings of one extension
 * load once, at the earliest position: a node entry that repeats the bridge or a
 * default changes nothing.
 */
export function resolveCoAgentExtensions(input: {
  bridgePath: string;
  environment: readonly string[];
  nodeExtensions: unknown;
  projectCwd: string;
  nodeId: string;
}): string[] {
  const ordered: string[] = [input.bridgePath];
  for (const entry of input.environment) {
    ordered.push(entry);
  }
  ordered.push(...resolveNodeExtensions(input.nodeExtensions, input.projectCwd, input.nodeId));
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const entry of ordered) {
    const key = extensionIdentity(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    resolved.push(entry);
  }
  return resolved;
}

/**
 * Dedupe key for one extension entry.
 *
 * The lexical path is the fallback, but a symlink to the bridge (or a
 * case-variant path on a case-insensitive filesystem) is the same extension and
 * must not load twice: two copies register the same tools. `realpath` is the
 * physical identity when the target exists.
 */
function extensionIdentity(entry: string): string {
  const lexical = path.resolve(entry);
  try {
    const physical = realpathSync.native?.(lexical) ?? realpathSync(lexical);
    return physical.length === 0 ? lexical : physical;
  } catch {
    return lexical;
  }
}

/**
 * Turn a throw from the extension check into the fault to report. The check
 * already raises a node- and field-scoped authoring fault, so that fault is
 * returned as it is. Only an unexpected throw is classified as an `extensions`
 * fault, and it keeps its original message.
 */
export function coAgentExtensionProblem(error: unknown, nodeId: string): WorkflowAuthoringError {
  if (isWorkflowAuthoringError(error)) return error;
  return authoringError(errorMessage(error), {
    code: "invalidNodeField",
    nodeId,
    field: "extensions",
  });
}

/**
 * Resolve and validate the node's own `extensions` entries against a known
 * worker directory. Returns absolute paths in authored order.
 */
export function resolveNodeExtensions(
  extensions: unknown,
  projectCwd: string,
  nodeId: string,
): string[] {
  if (extensions === undefined) return [];
  const shapeIssues = coAgentExtensionShapeIssues(extensions);
  const firstIssue = shapeIssues[0];
  if (firstIssue !== undefined) {
    throw authoringError(`Co-agent node ${nodeId} ${firstIssue}`, {
      code: "invalidNodeField",
      nodeId,
      field: "extensions",
    });
  }
  const resolved = (extensions as string[]).map((entry) =>
    resolveNodeExtension(entry, projectCwd, nodeId),
  );
  // Two authored spellings can name the same extension (a relative and its
  // absolute form). The spawn list is deduplicated anyway, but an authored pair
  // is a definition mistake, so it is rejected instead of silently collapsed.
  const seen = new Set<string>();
  for (const [index, entry] of resolved.entries()) {
    const key = path.resolve(entry);
    if (seen.has(key)) {
      throw authoringError(
        `Co-agent node ${nodeId} extensions resolve ${JSON.stringify(entry)} more than once (extensions[${index}])`,
        { code: "invalidNodeField", nodeId, field: "extensions" },
      );
    }
    seen.add(key);
  }
  return resolved;
}
/** One shared shape rule for an authored, environment, or node entry. */ function extensionPathProblem(
  entry: unknown,
): string | undefined {
  if (typeof entry !== "string" || entry.trim().length === 0) {
    return "must be a non-empty filesystem path";
  }
  if (entry.includes("\u0000")) {
    return `${JSON.stringify(entry)} must not contain a NUL character`;
  }
  if (hasParentSegment(entry)) {
    return `${JSON.stringify(entry)} must not contain a '..' segment`;
  }
  if (Buffer.byteLength(entry, "utf8") > MAX_CO_AGENT_EXTENSION_PATH_BYTES) {
    return `${JSON.stringify(entry.slice(0, 64))}… is longer than ${MAX_CO_AGENT_EXTENSION_PATH_BYTES} bytes`;
  }
  return undefined;
}

/** Resolve one authored node entry to an absolute, usable extension path. */
function resolveNodeExtension(entry: string, projectCwd: string, nodeId: string): string {
  const resolved = path.isAbsolute(entry) ? path.normalize(entry) : path.resolve(projectCwd, entry);
  const probe = probeExtensionPath(resolved);
  if (probe.violation !== undefined) {
    throw authoringError(
      `Co-agent node ${nodeId} extension ${JSON.stringify(entry)} resolved to ${JSON.stringify(resolved)} ${probe.violation}`,
      { code: "invalidNodeField", nodeId, field: "extensions" },
    );
  }
  return resolved;
}

/** Validate one environment entry, which is already absolute and canonical. */
function assertUsableEnvExtension(entry: string): string {
  const resolved = path.normalize(entry);
  const probe = probeExtensionPath(resolved);
  if (probe.violation !== undefined) {
    throw new Error(
      `${CO_AGENT_EXTENSIONS_ENV} entry ${JSON.stringify(entry)} resolved to ${JSON.stringify(resolved)} ${probe.violation}`,
    );
  }
  return resolved;
}

/**
 * One filesystem probe with its rule outcome. The existence check only
 * suppresses `ENOENT`; `EACCES`, `ENOTDIR`, `ELOOP`, and `ENAMETOOLONG` still
 * throw from `statSync`, and a raw fs error would name neither the node nor the
 * authored entry, so the thrown error becomes the violation instead.
 */
function probeExtensionPath(target: string): { violation?: string } {
  let stats: Stats | undefined;
  try {
    stats = statSync(target, { throwIfNoEntry: false });
  } catch (error) {
    return { violation: `could not be inspected: ${describeFsError(error)}` };
  }
  if (stats === undefined) return { violation: "does not exist" };
  // A Pi extension is a module file or a directory containing one. Anything
  // else (a socket, a device) cannot be loaded, so it fails here instead of
  // inside the child where the node could not name the path.
  if (!stats.isFile() && !stats.isDirectory()) {
    return { violation: "must be a file or a directory" };
  }
  // A directory with no entry point loads nothing and reports no error in the
  // child, so it is rejected here: the worker would authenticate nothing and
  // the node could not name the cause.
  if (stats.isDirectory() && !hasExtensionEntryPoint(target)) {
    return {
      violation:
        "is a directory with no extension entry point (package.json, index.ts, index.js, or a .ts/.js module inside it)",
    };
  }
  return {};
}

/**
 * True when `directory` holds something Pi can load as one extension: a
 * `package.json`, an `index.ts`/`index.js`, an immediate `*.ts`/`*.js` module, or
 * an immediate subdirectory with a `package.json` or index module.
 */
function hasExtensionEntryPoint(directory: string): boolean {
  for (const name of ["package.json", "index.ts", "index.js"]) {
    if (statSync(path.join(directory, name), { throwIfNoEntry: false })?.isFile() === true) {
      return true;
    }
  }
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch {
    return false;
  }
  for (const name of entries) {
    const candidate = path.join(directory, name);
    let stats: Stats | undefined;
    try {
      stats = statSync(candidate, { throwIfNoEntry: false });
    } catch {
      continue;
    }
    if (stats === undefined) continue;
    if (stats.isFile() && /\.(?:ts|js)$/u.test(name)) return true;
    if (stats.isDirectory()) {
      for (const inner of ["package.json", "index.ts", "index.js"]) {
        if (statSync(path.join(candidate, inner), { throwIfNoEntry: false })?.isFile() === true) {
          return true;
        }
      }
    }
  }
  return false;
}

/** Error code of an fs failure, or its message when it carries no code. */
function describeFsError(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.length > 0 ? code : errorMessage(error);
}
