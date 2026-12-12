import { CO_AGENT_NAME_PREFIX } from "@hacooke/pi-co-agent";
import { CO_AGENT_NAME_HASH_LENGTH, coAgentAttemptToken } from "../../state/co-agent.js";

/**
 * Logical worker naming and per-run participant keys.
 *
 * `pi-co-agent` owns the `co-agent-` terminal prefix: `SpawnParams.name` is a
 * logical name and the backend adds the prefix and sanitises/truncates once.
 * This module therefore never adds the prefix itself, and it sizes the logical
 * name so the prefixed result still fits the backend's terminal-name limit.
 *
 * The attempt hash itself lives in `src/state` because the server's operator
 * adopt/retry checks read the same durable identity without importing Pi.
 */

/** Longest backend terminal name this package targets (herdr: 32 chars). */
export const CO_AGENT_BACKEND_NAME_LIMIT = 32;

/** Longest logical spawn name: leaves room for the backend's own prefix. */
export const CO_AGENT_LOGICAL_NAME_MAX = CO_AGENT_BACKEND_NAME_LIMIT - CO_AGENT_NAME_PREFIX.length;

/** Hex characters of attempt hash kept in a logical spawn name. */
export { CO_AGENT_NAME_HASH_LENGTH };

/** Prefix of the per-run participant inbox key. Owned by this package. */
export const CO_AGENT_RUN_KEY_PREFIX = "pi-workflows-run-";

/** Filesystem-safe key length limit (one directory name segment). */
export const CO_AGENT_KEY_MAX_LENGTH = 255;

/** Identity of one co-agent spawn; two attempts can never share a name. */
export type CoAgentSpawnNameInput = {
  runId: string;
  nodeId: string;
  attemptId: string;
};

/**
 * Deterministic attempt hash. It is the token recovery searches for when a
 * launch row has no backend id, so it travels inside the spawn name and must
 * never be recomputed from a different input.
 */
export function coAgentSpawnHash(input: CoAgentSpawnNameInput): string {
  return coAgentAttemptToken(input);
}

/**
 * Deterministic logical spawn name: an attempt hash plus a short readable slug
 * of the node id, sized for the backend prefix.
 */
export function coAgentSpawnName(input: CoAgentSpawnNameInput): string {
  const hash = coAgentSpawnHash(input);
  const slugBudget = CO_AGENT_LOGICAL_NAME_MAX - hash.length - 1;
  const slug = slugBudget > 0 ? coAgentNameSlug(input.nodeId, slugBudget) : "";
  return slug === "" ? hash : `${hash}-${slug}`;
}

/** Durable inbox key of the per-run orchestrator participant. */
export function coAgentOrchestratorKey(runId: string): string {
  if (runId.trim().length === 0) {
    throw new Error("Co-agent run id must be a non-empty string");
  }
  return sanitizeCoAgentKey(`${CO_AGENT_RUN_KEY_PREFIX}${runId}`);
}

/**
 * Reduce any value to the filesystem-safe key alphabet. The mapping is one
 * character per input character (no collapsing), so two different raw keys keep
 * different lengths and are less likely to collide.
 */
export function sanitizeCoAgentKey(value: string): string {
  const sanitized = value.replace(/[^A-Za-z0-9._-]/g, "-");
  if (sanitized.length === 0 || sanitized === "." || sanitized === "..") {
    throw new Error(`Invalid co-agent key: ${JSON.stringify(value)}`);
  }
  if (sanitized.length > CO_AGENT_KEY_MAX_LENGTH) {
    throw new Error(
      `Co-agent key must be at most ${CO_AGENT_KEY_MAX_LENGTH} characters: ${JSON.stringify(value)}`,
    );
  }
  return sanitized;
}

/** Lowercase alphanumeric slug, trimmed to `budget` characters or fewer. */
function coAgentNameSlug(nodeId: string, budget: number): string {
  const slug = nodeId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, budget)
    .replace(/-+$/, "");
  return slug;
}
