import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { WorkflowSessionRunView, WorkflowSessionView } from "../client/view.js";
import { sessionRunSelection } from "./run-selection.js";
import { widgetRunInput } from "./session-run-adapter.js";
import { buildWidgetView } from "./widget.js";

const WIDGET_KEY = "pi-workflows";
const WIDGET_SCROLL_STEP = 3;

/** Client-backed projection of the server-owned run into the origin Pi session. */
export class SessionWorkflowView {
  private session: WorkflowSessionView | null = null;
  /** The run the widget shows: the explicit selection, else the current run. */
  private run: WorkflowSessionRunView | null = null;
  private scroll: number | null = null;
  private shownScroll = 0;
  private maxScroll = 0;
  private focus: string | undefined;
  private staleReason: string | null = null;
  private visible = false;
  private actionHint: string | undefined;
  private lastNoticeKey: string | null = null;
  private pageNodes: ((cursor: number | null) => Promise<void> | void) | undefined;
  /** Window the widget already asked for, so repeated key presses ask once. */
  private requestedNodeCursor: number | null = null;
  /** Start of the last loaded window that held a row, so an empty one can page back. */
  private lastWindowStart: number | null = null;
  /** Position to show when the asked window arrives, applied only on success. */
  private pendingScroll: number | null = null;

  /** `scrollHint` is the effective scroll key label resolved from the configuration file. */
  constructor(private readonly scrollHint?: string) {}

  /**
   * Serve a node window that starts at `cursor`. The session view holds one
   * bounded window, so scrolling past an edge asks the server for the adjacent
   * window instead of keeping the complete node history.
   */
  setNodePager(pageNodes: (cursor: number | null) => Promise<void> | void): void {
    this.pageNodes = pageNodes;
  }

  update(session: WorkflowSessionView, ctx: ExtensionContext): void {
    this.session = session;
    const previousRun = this.adopt(sessionRunSelection.current(session));
    if (this.run === null) {
      this.clearWidget(ctx);
      return;
    }
    this.staleReason = null;
    // Keep the last window that holds rows, because a window that follows a row
    // too large for the frame holds none and has no row to count back from.
    if (this.run.nodes.length > 0) this.lastWindowStart = this.run.nodeStart;
    this.notifyTransition(previousRun, this.run, ctx);
    this.render(ctx);
  }

  /**
   * Adopt the resolved run. Scroll position, node window, and focus belong to
   * one run, so they reset when the resolved run or its focus changes, and an
   * asked-for window still lands where the user scrolled.
   */
  private adopt(run: WorkflowSessionRunView | null): WorkflowSessionRunView | null {
    const previousRun = this.run;
    this.run = run;
    if (run === null) return previousRun;
    const focus = run.currentNode ?? run.waitingOn ?? undefined;
    if (previousRun?.runId !== run.runId || this.focus !== focus) {
      this.scroll = null;
      this.focus = focus;
      // A new run follows its own focus again, so the next request is new too.
      if (previousRun?.runId !== run.runId) {
        this.requestedNodeCursor = null;
        this.pendingScroll = null;
        this.lastWindowStart = null;
      }
    } else if (nodeWindowChanged(previousRun, run)) {
      // An asked-for window arrived: show its top after scrolling down or its
      // bottom after scrolling up, so the view continues where the user was.
      if (this.pendingScroll !== null) {
        // The widget clamps this to the new window, so an up page lands on the
        // bottom of the previous window even when the old window was shorter.
        this.scroll = Math.max(0, this.pendingScroll);
        this.pendingScroll = null;
      }
    }
    return previousRun;
  }

  /**
   * Keep the last view for display while the connection is lost. Every state
   * change needs a fresh snapshot, so this view no longer authorizes commands.
   */
  markStale(message: string, ctx: ExtensionContext): void {
    if (this.session === null) return;
    this.staleReason = message;
    this.render(ctx);
  }

  setActionHint(hint: string | undefined, ctx: ExtensionContext): void {
    this.actionHint = hint;
    if (this.run !== null) this.render(ctx);
  }

  refresh(ctx: ExtensionContext): void {
    const session = this.session;
    if (session === null) {
      this.clearWidget(ctx);
      return;
    }
    // A selection can change between snapshots, so a refresh resolves the run
    // again instead of reusing the run the last snapshot resolved.
    this.adopt(sessionRunSelection.current(session));
    if (this.run === null) {
      this.clearWidget(ctx);
      return;
    }
    this.render(ctx);
  }

  scrollUp(ctx: ExtensionContext): void {
    this.scrollBy(ctx, -WIDGET_SCROLL_STEP);
  }

  scrollDown(ctx: ExtensionContext): void {
    this.scrollBy(ctx, WIDGET_SCROLL_STEP);
  }

  clear(ctx: ExtensionContext): void {
    this.session = null;
    this.run = null;
    this.scroll = null;
    this.shownScroll = 0;
    this.maxScroll = 0;
    this.focus = undefined;
    this.staleReason = null;
    this.lastNoticeKey = null;
    this.requestedNodeCursor = null;
    this.lastWindowStart = null;
    this.pendingScroll = null;
    this.clearWidget(ctx);
  }

  /**
   * Ask for one node window. A failed request stays retryable, so the same edge
   * can ask again instead of leaving the loaded window stuck, and the view keeps
   * its position until the asked window arrives.
   */
  private requestWindow(cursor: number, position: number): void {
    this.requestedNodeCursor = cursor;
    this.pendingScroll = position;
    const asked = this.pageNodes?.(cursor) as Promise<void> | void;
    if (asked === undefined || typeof asked.then !== "function") return;
    void asked.catch(() => {
      if (this.requestedNodeCursor === cursor) {
        this.requestedNodeCursor = null;
        this.pendingScroll = null;
      }
    });
  }

  private scrollBy(ctx: ExtensionContext, delta: number): void {
    const run = this.run;
    if (run === null) return;
    const current = this.scroll ?? this.shownScroll;
    const next = Math.max(0, Math.min(this.maxScroll, current + delta));
    // Only a key press at an edge of the loaded window asks for the adjacent
    // window, so the rows between the current position and the edge stay
    // visible before the window moves on.
    const end = run.nodeStart + run.nodes.length;
    if (delta > 0 && current >= this.maxScroll && end < run.nodeTotal) {
      if (this.requestedNodeCursor !== end) this.requestWindow(end, 0);
      return;
    }
    if (delta < 0 && current <= 0 && run.nodeStart > 0) {
      // An empty window holds no row to count back from, so page back to the last
      // window that held rows instead of asking for the same empty window again.
      const start =
        run.nodes.length === 0
          ? (this.lastWindowStart ?? 0)
          : Math.max(0, run.nodeStart - run.nodes.length);
      if (this.requestedNodeCursor !== start) {
        this.requestWindow(start, Number.MAX_SAFE_INTEGER);
      }
      return;
    }
    this.scroll = next;
    this.render(ctx);
  }

  private clearWidget(ctx: ExtensionContext): void {
    if (!this.visible) return;
    this.visible = false;
    safelyUpdateUi(ctx, () => {
      ctx.ui.setWidget(WIDGET_KEY, undefined);
      ctx.ui.setStatus(WIDGET_KEY, undefined);
    });
  }

  private render(ctx: ExtensionContext): void {
    const run = this.run;
    const session = this.session;
    if (run === null || session === null) return;
    const input = widgetRunInput(run);
    // The widget shows one run at a time. The compact selector and the header
    // count come from the same snapshot, so they never mix runs.
    const sessionRuns = {
      runs: session.runs.length > 0 ? session.runs : [run],
      activeRunCount: session.activeRunCount,
      pendingRunCount: session.pendingRunCount,
    };
    const render = (
      width = Number.POSITIVE_INFINITY,
      theme?: Parameters<typeof buildWidgetView>[6],
    ) => {
      const view = buildWidgetView(
        input.state,
        input.snapshot,
        new Date(),
        this.scroll,
        run.display.status === "paused",
        width,
        theme,
        input.updates,
        this.actionHint,
        run.display.status,
        this.staleReason ?? run.display.reason,
        run.display.controls,
        this.scrollHint,
        input.coAgents,
        sessionRuns,
      );
      this.shownScroll = view.scroll;
      this.maxScroll = view.maxScroll;
      if (this.scroll !== null) this.scroll = view.scroll;
      return view.lines;
    };
    safelyUpdateUi(ctx, () => {
      if (ctx.mode === "tui") {
        ctx.ui.setWidget(WIDGET_KEY, (_tui, theme) => ({
          render: (width) => render(width, theme),
          invalidate() {},
        }));
      } else {
        ctx.ui.setWidget(WIDGET_KEY, render());
      }
      const focus = run.currentNode ?? run.waitingOn;
      ctx.ui.setStatus(
        WIDGET_KEY,
        `${run.workflowName} [${run.display.status}]${focus === null ? "" : ` ${focus}`}${this.staleReason === null ? "" : " · stale"}`,
      );
      this.visible = true;
    });
  }

  private notifyTransition(
    previousRun: WorkflowSessionRunView | null,
    run: WorkflowSessionRunView,
    ctx: ExtensionContext,
  ): void {
    const status = run.display.status;
    const decision = this.session?.interaction?.kind === "decision";
    const shouldNotify =
      isTerminalStatus(status) ||
      (status === "waiting" && (decision || previousRun?.display.status !== "waiting")) ||
      (status === "paused" && previousRun?.display.status !== "paused");
    if (!shouldNotify) return;
    const key = `${run.runId}:${status}:${decision ? "decision" : "workflow"}`;
    if (key === this.lastNoticeKey) return;
    this.lastNoticeKey = key;
    const reason = run.display.reason?.trim();
    const message = decision
      ? `Workflow ${run.workflowName} needs a human decision.`
      : reason && reason.length > 0
        ? reason
        : `Workflow ${run.workflowName} ${status.replace("_", " ")}.`;
    safelyUpdateUi(ctx, () => {
      ctx.ui.notify(
        message,
        status === "failed" || status === "timed_out" || status === "ambiguous"
          ? "error"
          : status === "waiting" || status === "paused"
            ? "warning"
            : "info",
      );
    });
  }
}

/** True when the run now holds a different node window than before. */
function nodeWindowChanged(previous: WorkflowSessionRunView, run: WorkflowSessionRunView): boolean {
  return (
    previous.nodeStart !== run.nodeStart ||
    previous.nodeTotal !== run.nodeTotal ||
    previous.nodes.length !== run.nodes.length ||
    previous.nodes[0]?.nodeId !== run.nodes[0]?.nodeId ||
    previous.nodes.at(-1)?.nodeId !== run.nodes.at(-1)?.nodeId
  );
}

function isTerminalStatus(status: string): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "timed_out" ||
    status === "cancelled" ||
    status === "ambiguous"
  );
}

function safelyUpdateUi(ctx: ExtensionContext, update: () => void): void {
  try {
    if (ctx.hasUI) update();
  } catch {
    // A session replacement can make a captured context stale between updates.
  }
}
