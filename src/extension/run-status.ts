import type { WorkflowSessionRunView, WorkflowSessionView } from "../client/view.js";

/**
 * `/workflow status` text for a session that carries several runs: one entry per
 * run the frame carries, with the current and selected runs marked. One run
 * keeps the single-run status line, so this text never replaces it.
 */
export function summarizeSessionRuns(
  session: WorkflowSessionView,
  selectedRunId: string | null,
): string {
  const entries = session.runs
    .map((run) =>
      describeSessionRun(run, {
        current: run.runId === session.currentRunId,
        selected: run.runId === selectedRunId,
      }),
    )
    .join("; ");
  const scope =
    session.activeRunCount > session.runs.length
      ? `${session.activeRunCount} active runs; this session view carries ${session.runs.length}.`
      : `${session.runs.length} runs in this session.`;
  return `Workflow runs: ${entries}. ${scope} Pass a run id to inspect one run: /workflow status <runId>.`;
}

/** One run's id, state, pause fact, waiting node, and selection marks. */
function describeSessionRun(
  run: WorkflowSessionRunView,
  marks: { current: boolean; selected: boolean },
): string {
  const status =
    run.paused && run.display.status !== "paused"
      ? `${run.display.status}, paused`
      : run.display.status;
  const focus =
    run.waitingOn !== null
      ? ` waiting on ${run.waitingOn}`
      : run.currentNode !== null
        ? ` at ${run.currentNode}`
        : "";
  const flags = [marks.current ? "current" : "", marks.selected ? "selected" : ""].filter(Boolean);
  return `${run.runId} [${status}]${focus}${flags.length === 0 ? "" : ` (${flags.join(", ")})`}`;
}

/**
 * Warning text for a command that named no run while the session carries
 * several. The command still targets the current run, but the user must know
 * that the other runs were not affected and how to target one.
 */
export function ambiguousRunTargetNotice(
  session: WorkflowSessionView,
  action: string,
  runId: string,
): string {
  return `This session holds ${session.activeRunCount} active runs. ${action} applied to ${runId}; pass a run id to target another run: /workflow ${action} <runId>.`;
}
