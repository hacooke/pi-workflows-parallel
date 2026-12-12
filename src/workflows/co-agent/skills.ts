/**
 * Filesystem contract for `co-agent.skills`.
 *
 * A skill entry is a path, never a skill name. Pi resolves a `--skill` argument
 * as a filesystem path relative to the worker's directory, so a bare name such
 * as `reviewer` silently loads nothing. This module makes that contract explicit
 * and rejects an entry before a worker is spawned.
 *
 * Two entry forms are accepted, matching what Pi loads from one path:
 *
 * - a directory containing `SKILL.md`;
 * - a Markdown skill file (the standalone form Pi also accepts).
 *
 * A relative entry is resolved against the node's resolved `projectCwd`; an
 * absolute entry is used as-is. Neither may contain a `..` segment, so a
 * relative entry always stays inside `projectCwd` after resolution: the lexical
 * rule is the whole traversal rule, and no later check has to re-derive it.
 *
 * Definition-time validation can only check shape. The filesystem checks run
 * where the worker directory is known: `validateWorkflowDefinition` for a
 * static `projectCwd`, and the pre-launch step for a resolver. Only this module
 * decides what a usable skill path is, so those two checks agree.
 */

import { statSync, type Stats } from "node:fs";
import path from "node:path";
import { authoringError, type WorkflowAuthoringError } from "../authoring-error.js";
import { errorMessage } from "../errors.js";
import { hasParentSegment } from "../path-rules.js";
import type { CoAgentNodeDefinition, WorkflowDefinition } from "../types.js";

/** The file that makes a directory a Pi skill. */
export const CO_AGENT_SKILL_FILE = "SKILL.md";

/** Shape problems for one `skills` field; each message is complete. */
export function coAgentSkillShapeIssues(skills: unknown): string[] {
  if (skills === undefined) return [];
  if (!Array.isArray(skills)) return ["skills must be an array of filesystem paths"];
  const issues: string[] = [];
  const seen = new Set<string>();
  for (const [index, entry] of skills.entries()) {
    if (typeof entry !== "string" || entry.trim().length === 0) {
      issues.push(`skills[${index}] must be a non-empty filesystem path`);
      continue;
    }
    if (entry.includes("\u0000")) {
      issues.push(`skills[${index}] ${JSON.stringify(entry)} must not contain a NUL character`);
      continue;
    }
    if (hasParentSegment(entry)) {
      issues.push(`skills[${index}] ${JSON.stringify(entry)} must not contain a '..' segment`);
      continue;
    }
    if (seen.has(entry)) {
      issues.push(`skills lists ${JSON.stringify(entry)} more than once`);
      continue;
    }
    seen.add(entry);
  }
  return issues;
}

/**
 * Resolve and validate every skill of one node against a known worker
 * directory. Returns absolute paths in authored order, so the spawn contract
 * never depends on the worker's own relative-path resolution.
 *
 * The thrown message is what a worker-facing failure shows, so it names the
 * node, the authored entry, the resolved path, and the one rule it broke. The
 * error is already an {@link authoringError} carrying the node and the `skills`
 * field, so a caller reports it as it is instead of re-wrapping it.
 */
export function resolveCoAgentSkills(
  node: Pick<CoAgentNodeDefinition, "skills">,
  projectCwd: string,
  nodeId: string,
): string[] {
  const skills = node.skills;
  if (skills === undefined) return [];
  const shapeIssues = coAgentSkillShapeIssues(skills);
  const firstIssue = shapeIssues[0];
  if (firstIssue !== undefined) {
    throw authoringError(`Co-agent node ${nodeId} ${firstIssue}`, {
      code: "invalidNodeField",
      nodeId,
      field: "skills",
    });
  }
  const resolved = skills.map((entry) => resolveSkillEntry(entry, projectCwd, nodeId));
  // Two authored spellings can name the same skill (a relative and its absolute
  // form). Pi would load one skill twice, so uniqueness is checked on the
  // resolved paths, not just on the authored strings.
  const seen = new Set<string>();
  for (const resolvedPath of resolved) {
    if (seen.has(resolvedPath)) {
      throw authoringError(
        `Co-agent node ${nodeId} skills resolve ${JSON.stringify(resolvedPath)} more than once`,
        { code: "invalidNodeField", nodeId, field: "skills" },
      );
    }
    seen.add(resolvedPath);
  }
  return resolved;
}

/**
 * Validate every statically knowable skill path of a workflow. A node whose
 * `projectCwd` is a resolver cannot be checked here: only the runtime knows the
 * directory, and it applies the same check before the launch intent is
 * recorded.
 *
 * {@link resolveCoAgentSkills} already throws a node- and field-scoped
 * authoring fault, so a `workflow validate` diagnostic carries the mounted node
 * id and the `skills` field without a second wrap.
 */
export function assertStaticCoAgentSkills(workflow: WorkflowDefinition): void {
  const problem = staticCoAgentSkillProblems(workflow)[0];
  if (problem !== undefined) throw problem;
}

/**
 * Every static skill-path fault of a workflow, one per node, in node order. The
 * runtime throws the first one and the authoring lint reports all of them, so
 * one rule decides what a usable skill path is for both surfaces.
 */
export function staticCoAgentSkillProblems(workflow: WorkflowDefinition): WorkflowAuthoringError[] {
  const problems: WorkflowAuthoringError[] = [];
  for (const [nodeId, node] of Object.entries(workflow.nodes)) {
    if (node.nodeType !== "co-agent") continue;
    if (typeof node.projectCwd !== "string") continue;
    try {
      resolveCoAgentSkills(node, node.projectCwd, nodeId);
    } catch (error) {
      problems.push(
        authoringError(errorMessage(error), {
          code: "invalidNodeField",
          nodeId,
          field: "skills",
        }),
      );
    }
  }
  return problems;
}

function resolveSkillEntry(entry: string, projectCwd: string, nodeId: string): string {
  const resolved = path.isAbsolute(entry) ? path.normalize(entry) : path.resolve(projectCwd, entry);
  const stats = statSkillPath(nodeId, entry, resolved);
  if (stats === undefined) return failSkill(nodeId, entry, resolved, "does not exist");
  if (stats.isDirectory()) {
    const skillFile = path.join(resolved, CO_AGENT_SKILL_FILE);
    const inner = statSkillPath(nodeId, entry, skillFile);
    if (inner === undefined || !inner.isFile()) {
      failSkill(nodeId, entry, resolved, `is a directory without a ${CO_AGENT_SKILL_FILE} file`);
    }
    return resolved;
  }
  if (!stats.isFile() || !resolved.endsWith(".md")) {
    return failSkill(
      nodeId,
      entry,
      resolved,
      `must be a directory containing ${CO_AGENT_SKILL_FILE} or a Markdown skill file`,
    );
  }
  return resolved;
}

/**
 * One filesystem probe, with every throw turned into the promised context. The
 * existence check only suppresses `ENOENT`; `EACCES`, `ENOTDIR`, `ELOOP`, and
 * `ENAMETOOLONG` still throw from `statSync`, and a raw fs error would name
 * neither the node nor the authored entry.
 */
function statSkillPath(nodeId: string, entry: string, target: string): Stats | undefined {
  try {
    return statSync(target, { throwIfNoEntry: false });
  } catch (error) {
    return failSkill(nodeId, entry, target, `could not be inspected: ${describeFsError(error)}`);
  }
}

/** Error code of an fs failure, or its message when it carries no code. */
function describeFsError(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code.length > 0 ? code : errorMessage(error);
}

function failSkill(nodeId: string, entry: string, resolved: string, violation: string): never {
  // The check runs from `validateWorkflowDefinition`, so the fault carries the
  // node and field it belongs to instead of surfacing as an unclassified error.
  throw authoringError(
    `Co-agent node ${nodeId} skill ${JSON.stringify(entry)} resolved to ${JSON.stringify(resolved)} ${violation}`,
    { code: "invalidNodeField", nodeId, field: "skills" },
  );
}
