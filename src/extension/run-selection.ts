import type { WorkflowSessionRunView, WorkflowSessionView } from "../client/view.js";

/**
 * The run a session view acts on, chosen from the runs the frame actually
 * carries.
 *
 * An explicit selection wins while the frame carries that run. Otherwise the
 * documented precedence decides (`SessionRunPrecedenceFacts`): the run taking
 * the open turn, the run of the current workflow message, the run of the current
 * interactive request, the run the server marks current, and the first carried
 * run as the last resort. A frame that carries no run has no current run.
 */
export function resolveSessionRun(
  session: WorkflowSessionView,
  selectedRunId: string | null = null,
): WorkflowSessionRunView | null {
  const carried = session.runs;
  if (carried.length === 0) return null;
  const byId = (runId: string | null): WorkflowSessionRunView | null =>
    runId === null ? null : (carried.find((run) => run.runId === runId) ?? null);
  let chosen =
    byId(selectedRunId) ??
    byId(session.openWorkflowTurn?.runId ?? null) ??
    byId(session.workflowMessage?.runId ?? null) ??
    byId(session.interaction?.runId ?? null) ??
    byId(session.currentRunId);
  if (chosen === null && session.run !== null) {
    chosen = carried.find((run) => run.runId === session.run?.runId) ?? session.run;
  }
  chosen = chosen ?? carried[0] ?? null;
  if (chosen === null) return null;
  // `run` is the same projection as the carried entry it names, so the current
  // run is taken from `run` when both name it. A frame whose two copies differ
  // still resolves to one run instead of mixing them.
  return session.run !== null && session.run.runId === chosen.runId ? session.run : chosen;
}

/** The run a state-changing command targets, and whether naming none was ambiguous. */
export type SessionRunTarget = {
  runId: string | null;
  /** The command named no run while the session carries several. */
  ambiguous: boolean;
};

/**
 * Resolve the run a command targets. A named run is used as given, even when the
 * frame does not carry it, because the server remains the authority on its
 * existence. Otherwise the selection, then the precedence winner, decides.
 */
export function resolveSessionRunTarget(
  session: WorkflowSessionView,
  requestedRunId: string | undefined,
  selectedRunId: string | null,
): SessionRunTarget {
  if (requestedRunId !== undefined) {
    const named =
      session.runs.find((run) => run.runId === requestedRunId) ??
      (session.run?.runId === requestedRunId ? session.run : null);
    return { runId: named?.runId ?? requestedRunId, ambiguous: false };
  }
  const run = resolveSessionRun(session, selectedRunId);
  return {
    runId: run?.runId ?? null,
    ambiguous: run !== null && selectedRunId === null && session.activeRunCount > 1,
  };
}

/**
 * The explicit run selection of the live Pi session.
 *
 * A selection survives snapshot refreshes, because every refresh would
 * otherwise snap the view back to the run the server arbitrates. It is dropped
 * only when the frame no longer carries that run: a selected run that ended or
 * left the session view falls back to the precedence winner, so the view never
 * shows a run it cannot see.
 */
export class SessionRunSelection {
  private selected: string | null = null;

  get selectedRunId(): string | null {
    return this.selected;
  }

  select(runId: string | null): void {
    this.selected = runId;
  }

  clear(): void {
    this.selected = null;
  }

  /** Resolve the run this session acts on, dropping a selection the frame lost. */
  current(session: WorkflowSessionView): WorkflowSessionRunView | null {
    if (this.selected !== null && !session.runs.some((run) => run.runId === this.selected)) {
      this.selected = null;
    }
    return resolveSessionRun(session, this.selected);
  }
}

/** Selection of the one live Pi session; the extension clears it per session. */
export const sessionRunSelection = new SessionRunSelection();
