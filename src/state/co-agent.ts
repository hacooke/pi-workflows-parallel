/**
 * Durable co-agent attempt vocabulary.
 *
 * Both allowed value sets are pinned by the `co_agent_attempts` CHECK
 * constraints in `schema.ts`, and three layers read them: the engine store that
 * writes the row, the server projection that reads it, and the client view that
 * renders it. They live here because `src/state` is the only Pi-independent
 * module all three may import, so a change reaches the schema, the store, and
 * the viewer together instead of drifting between copies.
 */

/** Launch status a co-agent attempt row may record. */
export const CO_AGENT_ATTEMPT_LAUNCH_STATUSES = [
  "launching",
  "launched",
  "adopted",
  "closed",
  "ambiguous",
] as const;

export type CoAgentAttemptLaunchStatus = (typeof CO_AGENT_ATTEMPT_LAUNCH_STATUSES)[number];

/**
 * Terminal report state a co-agent attempt row may record. A worker's
 * non-terminal reports (`working`, `blocked`, `paused`) travel as progress
 * updates and never reach this column.
 */
export const CO_AGENT_ATTEMPT_REPORT_STATES = [
  "completed",
  "failed",
  "aborted",
  "cancelled",
] as const;

export type CoAgentAttemptReportState = (typeof CO_AGENT_ATTEMPT_REPORT_STATES)[number];

/** True when `value` is a launch status the attempt table accepts. */
export function isCoAgentAttemptLaunchStatus(value: unknown): value is CoAgentAttemptLaunchStatus {
  return (CO_AGENT_ATTEMPT_LAUNCH_STATUSES as readonly unknown[]).includes(value);
}

/** True when `value` is a terminal report state the attempt table accepts. */
export function isCoAgentAttemptReportState(value: unknown): value is CoAgentAttemptReportState {
  return (CO_AGENT_ATTEMPT_REPORT_STATES as readonly unknown[]).includes(value);
}
