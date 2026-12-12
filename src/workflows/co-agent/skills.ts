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
 * absolute entry is used as-is. Neither may contain a `..` segment, and a
 * relative entry may not escape the worker directory.
 *
 * Definition-time validation can only check shape. The filesystem checks run
 * where the worker directory is known: `validateWorkflowDefinition` for a
 * static `projectCwd`, and the pre-launch step for a resolver. Only this module
 * decides what a usable skill path is, so those two checks agree.
 */

import { statSync } from "node:fs";
import path from "node:path";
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
    throw new Error(`Co-agent node ${nodeId} ${firstIssue}`);
  }
  const resolved = skills.map((entry) => resolveSkillEntry(entry, projectCwd, nodeId));
  // Two authored spellings can name the same skill (a relative and its absolute
  // form). Pi would load one skill twice, so uniqueness is checked on the
  // resolved paths, not just on the authored strings.
  const seen = new Set<string>();
  for (const resolvedPath of resolved) {
    if (seen.has(resolvedPath)) {
      throw new Error(
        `Co-agent node ${nodeId} skills resolve ${JSON.stringify(resolvedPath)} more than once`,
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
 */
export function assertStaticCoAgentSkills(workflow: WorkflowDefinition): void {
  for (const [nodeId, node] of Object.entries(workflow.nodes)) {
    if (node.nodeType !== "co-agent") continue;
    if (typeof node.projectCwd !== "string") continue;
    resolveCoAgentSkills(node, node.projectCwd, nodeId);
  }
}

function resolveSkillEntry(entry: string, projectCwd: string, nodeId: string): string {
  const absolute = path.isAbsolute(entry);
  const resolved = absolute ? path.normalize(entry) : path.resolve(projectCwd, entry);
  const fail = (violation: string): never => failSkill(nodeId, entry, resolved, violation);

  if (!absolute && escapesProject(resolved, projectCwd)) {
    fail(`escapes the worker directory ${JSON.stringify(projectCwd)}`);
  }

  const stats = statSync(resolved, { throwIfNoEntry: false });
  if (stats === undefined) return fail("does not exist");
  if (stats.isDirectory()) {
    const skillFile = path.join(resolved, CO_AGENT_SKILL_FILE);
    const inner = statSync(skillFile, { throwIfNoEntry: false });
    if (inner === undefined || !inner.isFile()) {
      fail(`is a directory without a ${CO_AGENT_SKILL_FILE} file`);
    }
    return resolved;
  }
  if (!stats.isFile() || !resolved.endsWith(".md")) {
    return fail(`must be a directory containing ${CO_AGENT_SKILL_FILE} or a Markdown skill file`);
  }
  return resolved;
}

function failSkill(nodeId: string, entry: string, resolved: string, violation: string): never {
  throw new Error(
    `Co-agent node ${nodeId} skill ${JSON.stringify(entry)} resolved to ${JSON.stringify(resolved)} ${violation}`,
  );
}

function hasParentSegment(entry: string): boolean {
  return entry.split(path.sep).includes("..") || entry.split("/").includes("..");
}

/** True when `resolved` is outside `projectCwd` after normalisation. */
function escapesProject(resolved: string, projectCwd: string): boolean {
  const relative = path.relative(path.resolve(projectCwd), resolved);
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}
