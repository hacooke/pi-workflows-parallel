import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type {
  CoAgentNodeView,
  WorkflowDisplayStatus,
  WorkflowSessionRunView,
} from "../client/view.js";
import { formatDuration } from "../render/format.js";
import { nodeTypeGlyph } from "../render/node-type.js";
import {
  estimateProgress,
  formatProgressLine,
  formatRemaining,
  prioritizeProgressEstimates,
  progressTracksFromRecords,
  type ProgressEstimate,
} from "../workflows/progress.js";
import { sanitizeText } from "../workflows/text.js";
import type {
  WorkflowDefinitionSnapshot,
  WorkflowRunState,
  WorkflowUpdateRecord,
} from "../workflows/types.js";

const STATUS_GLYPHS: Record<WorkflowDisplayStatus, string> = {
  queued: "…",
  running: "◐",
  waiting: "○",
  paused: "⏸",
  completed: "✓",
  failed: "✗",
  timed_out: "✗",
  cancelled: "✗",
  ambiguous: "!",
};

/**
 * pi renders at most this many widget lines (InteractiveMode.MAX_WIDGET_LINES)
 * and appends its own "(widget truncated)" marker beyond it. Stay inside the
 * budget and choose which node rows to show instead of losing the bottom.
 */
const PI_MAX_WIDGET_LINES = 10;
const MAX_NODE_ERROR_CHARS = 120;

function displayedRunningNode(
  state: WorkflowRunState,
  displayStatus: WorkflowDisplayStatus | undefined,
): string | undefined {
  return state.currentNode ?? (displayStatus === "running" ? state.waitingOn : undefined);
}

export function nodeGlyph(
  state: WorkflowRunState,
  nodeId: string,
  displayStatus?: WorkflowDisplayStatus,
): string {
  if (displayedRunningNode(state, displayStatus) === nodeId) {
    return "◐";
  }
  if (state.waitingOn === nodeId) {
    return displayStatus === "paused" || state.paused === true ? "⏸" : "○";
  }
  const result = state.results[nodeId];
  if (!result) {
    return "·";
  }
  return result.outcome === "ok" ? "✓" : "✗";
}

/** Node ids in a stable display order: definition order from the snapshot. */
export function displayNodeIds(snapshot: WorkflowDefinitionSnapshot): string[] {
  return Object.keys(snapshot.nodes);
}

export type WidgetTheme = Pick<Theme, "bold" | "fg">;

/**
 * Session facts for a view that can carry several runs. The widget still shows
 * one run: this only adds the active-run count to the header and a compact
 * selector line, and both appear only when the session holds more than one run.
 */
export type WidgetSessionRuns = {
  /** Every run the session view carries. */
  runs: readonly WorkflowSessionRunView[];
  activeRunCount: number;
  pendingRunCount: number;
};

export type WidgetView = {
  lines: string[];
  /** The clamped first visible node row. */
  scroll: number;
  /** Largest useful scroll value; 0 when the whole list fits. */
  maxScroll: number;
};

/**
 * Compact live-progress view for the in-pi widget. It uses one line per node,
 * follows the active node by default, and never returns a line wider than the
 * width supplied by Pi's component renderer.
 */
export function buildWidgetView(
  state: WorkflowRunState,
  snapshot: WorkflowDefinitionSnapshot,
  now: Date = new Date(),
  scroll: number | null = null,
  held = false,
  width = Number.POSITIVE_INFINITY,
  theme?: WidgetTheme,
  updateHistory?: WorkflowUpdateRecord[],
  actionHint?: string,
  displayStatus?: WorkflowDisplayStatus,
  displayReason?: string | null,
  controls?: readonly string[],
  scrollHint?: string,
  coAgents?: Record<string, CoAgentNodeView>,
  sessionRuns?: WidgetSessionRuns,
): WidgetView {
  const availableWidth = Number.isFinite(width) ? Math.max(0, Math.floor(width)) : width;
  if (availableWidth === 0) return { lines: [], scroll: 0, maxScroll: 0 };

  // `held` covers pauses the state cannot see yet: an escape-interrupted
  // step or a pause requested while the current node is still finishing.
  const status = displayStatus ?? (held || state.paused === true ? "paused" : state.status);
  const paused = status === "paused";
  const glyph = STATUS_GLYPHS[status];
  const statusText = status;
  // Titles, status details, and errors can carry model- or shell-controlled
  // text; never let escape sequences or newlines reach the terminal.
  const title = state.runTitle ? ` — ${sanitizeText(state.runTitle)}` : "";
  const headerTone = statusTone(status);
  const header = `${paint(theme, headerTone, glyph)} workflow ${sanitizeText(state.workflowName)}${title} ${paint(theme, headerTone, `[${statusText}]`)}${runCountSuffix(sessionRuns, theme)}`;

  const footer: string[] = [];
  if (displayReason) {
    footer.push(paint(theme, "dim", `  ${sanitizeText(displayReason)}`));
  }
  if (controls !== undefined && controls.length > 0) {
    footer.push(paint(theme, "dim", `  controls: ${controls.join(", ")}`));
  }
  if (state.error) {
    footer.push(paint(theme, "error", `  error: ${truncate(sanitizeText(state.error), 120)}`));
  }
  if (status === "waiting" && state.waitingOn) {
    footer.push(paint(theme, "warning", `  waiting on step: ${sanitizeText(state.waitingOn)}`));
  }
  const selector = runSelectorLine(sessionRuns, state.runId, theme);
  if (selector !== undefined) footer.push(selector);
  const hint = actionHint?.trim() ? sanitizeText(actionHint) : undefined;
  const progress = progressLines(state, now, updateHistory).slice(0, 4);
  const baseBudget = PI_MAX_WIDGET_LINES - 1 - footer.length - progress.length;
  const nodes = displayNodeIds(snapshot).map((nodeId) =>
    compactNodeLine(state, snapshot, nodeId, now, paused, status, theme, coAgents?.[nodeId]),
  );
  const combineHintWithWindow =
    hint !== undefined && nodes.length > 0 && nodes.length + 1 > baseBudget;
  if (hint !== undefined && !combineHintWithWindow) {
    footer.push(paint(theme, "dim", `  ${hint}`));
  }
  const budget = PI_MAX_WIDGET_LINES - 1 - footer.length - progress.length;
  if (nodes.length === 0 || budget <= 0) {
    return {
      lines: fitLines(
        [header, ...progress, ...footer].slice(0, PI_MAX_WIDGET_LINES),
        availableWidth,
      ),
      scroll: 0,
      maxScroll: 0,
    };
  }

  const anchor = scroll ?? compactFocusIndex(state, snapshot);
  const windowed = windowLines(
    nodes,
    budget,
    anchor,
    scroll !== null,
    theme,
    combineHintWithWindow ? hint : undefined,
    scrollHint,
  );
  const indentation = availableWidth >= 3 ? "  " : "";
  return {
    lines: fitLines(
      [
        header,
        ...windowed.lines.map((line) => `${indentation}${line}`),
        ...progress.map((line) => `${indentation}${line}`),
        ...footer,
      ],
      availableWidth,
    ),
    scroll: windowed.scroll,
    maxScroll: windowed.maxScroll,
  };
}

function runCountSuffix(sessionRuns: WidgetSessionRuns | undefined, theme?: WidgetTheme): string {
  if (sessionRuns === undefined || sessionRuns.activeRunCount <= 1) return "";
  const pending = sessionRuns.pendingRunCount;
  return paint(
    theme,
    "dim",
    ` · ${sessionRuns.activeRunCount} runs${pending > 0 ? ` (${pending} pending)` : ""}`,
  );
}

/**
 * One compact line listing every run the session view carries, marked so the
 * widget's own run is identifiable. A single run needs no line, so the
 * single-run widget keeps its exact previous layout.
 */
function runSelectorLine(
  sessionRuns: WidgetSessionRuns | undefined,
  shownRunId: string,
  theme?: WidgetTheme,
): string | undefined {
  if (sessionRuns === undefined || sessionRuns.runs.length <= 1) return undefined;
  const entries = sessionRuns.runs.map((run) => {
    const marker = run.runId === shownRunId ? "*" : "";
    const glyph = STATUS_GLYPHS[run.display.status] ?? "?";
    const held = run.paused && run.display.status !== "paused" ? " paused" : "";
    return `${marker}${glyph} ${sanitizeText(run.runId)}${held}`;
  });
  return paint(theme, "dim", `  runs: ${entries.join(" · ")}`);
}

function progressLines(
  state: WorkflowRunState,
  now: Date,
  updateHistory?: WorkflowUpdateRecord[],
): string[] {
  const measured =
    updateHistory === undefined
      ? undefined
      : progressTracksFromRecords(updateHistory, now).map((track) => track.estimate);
  const projected = mergeProgressEstimates(latestProgressEstimates(state, now), measured ?? []);
  const estimates = mergeProgressEstimates(projected, monitorEstimates(state) ?? []);
  const lines = prioritizeWidgetProgress(prioritizeProgressEstimates(estimates)).map((estimate) => {
    const indentation =
      estimate.key.startsWith("agents/") && estimate.key.split("/").length > 2 ? "  " : "";
    return `${indentation}${formatProgressLine(estimate, now)}`;
  });
  const schedule = (state.updates ?? []).find(
    (record) => record.type === "monitor.schedule" && record.key === "next-check",
  );
  if (schedule !== undefined && typeof schedule.data.nextCheckAt === "string") {
    const next = Date.parse(schedule.data.nextCheckAt);
    if (Number.isFinite(next)) {
      const age = Math.max(0, now.getTime() - Date.parse(schedule.at));
      lines.push(
        `Last update ${formatRemaining(age)} ago  next check ${formatRemaining(next - now.getTime())}`,
      );
    }
  }
  return lines;
}

function prioritizeWidgetProgress(estimates: ProgressEstimate[]): ProgressEstimate[] {
  const weight = (estimate: ProgressEstimate) => {
    if (!estimate.key.startsWith("agents/")) return 0;
    const child = estimate.key.split("/").length > 2;
    if (!child) return -4;
    if (estimate.data.status === "failed" || estimate.data.status === "blocked") return -3;
    if (
      estimate.data.status === "running" ||
      estimate.data.status === "pending" ||
      estimate.data.status === "waiting"
    ) {
      return -2;
    }
    return 2;
  };
  return [...estimates].sort((left, right) => weight(left) - weight(right));
}

function monitorEstimates(state: WorkflowRunState): ProgressEstimate[] | undefined {
  const output = state.outputs.estimate;
  if (output === null || typeof output !== "object" || Array.isArray(output)) return undefined;
  const tracks = (output as { tracks?: unknown }).tracks;
  if (!Array.isArray(tracks)) return undefined;
  const estimates = tracks
    .map((track) =>
      track !== null && typeof track === "object" && !Array.isArray(track)
        ? (track as { estimate?: ProgressEstimate }).estimate
        : undefined,
    )
    .filter((estimate): estimate is ProgressEstimate => estimate !== undefined);
  return estimates.length > 0 ? estimates : undefined;
}

function mergeProgressEstimates(
  latest: ProgressEstimate[],
  measured: ProgressEstimate[],
): ProgressEstimate[] {
  const measuredByKey = new Map(measured.map((estimate) => [estimate.key, estimate]));
  const merged = latest.map((estimate) => measuredByKey.get(estimate.key) ?? estimate);
  const latestKeys = new Set(latest.map((estimate) => estimate.key));
  merged.push(...measured.filter((estimate) => !latestKeys.has(estimate.key)));
  return merged;
}

function latestProgressEstimates(state: WorkflowRunState, now: Date): ProgressEstimate[] {
  const estimates: ProgressEstimate[] = [];
  for (const record of state.updates ?? []) {
    if (record.type !== "progress") continue;
    try {
      estimates.push(
        estimateProgress(record.key, [{ at: record.at, data: record.data as never }], now),
      );
    } catch {
      // A malformed historical update must not break the workflow widget.
    }
  }
  return estimates;
}

function compactFocusIndex(state: WorkflowRunState, snapshot: WorkflowDefinitionSnapshot): number {
  const nodeIds = displayNodeIds(snapshot);
  const focused = state.currentNode ?? state.waitingOn;
  if (focused === undefined) return Math.max(0, nodeIds.length - 1);
  const index = nodeIds.indexOf(focused);
  return index === -1 ? Math.max(0, nodeIds.length - 1) : index;
}

function compactNodeLine(
  state: WorkflowRunState,
  snapshot: WorkflowDefinitionSnapshot,
  nodeId: string,
  now: Date,
  paused: boolean,
  displayStatus: WorkflowDisplayStatus,
  theme?: WidgetTheme,
  coAgent?: CoAgentNodeView,
): string {
  const node = snapshot.nodes[nodeId];
  const runningNode = displayedRunningNode(state, displayStatus);
  const isCurrent = runningNode === nodeId;
  const isWaiting = state.waitingOn === nodeId && !isCurrent;
  const glyph = nodeGlyph(state, nodeId, displayStatus);
  const typeGlyph = node ? nodeTypeGlyph(node.nodeType, node.actionExecution) : "?";
  const name = sanitizeText(nodeId);
  const segments = nodeRuntimeSegments(state, snapshot, nodeId, now, isCurrent, coAgent);

  if (isCurrent || isWaiting) {
    const tone = paused || isWaiting ? "warning" : "accent";
    const focusedName = theme ? theme.bold(name) : name;
    const detail = segments.length > 0 ? ` · ${segments.join(" · ")}` : "";
    return paint(theme, tone, `${glyph} ${typeGlyph} ${focusedName}${detail}`);
  }

  const result = state.results[nodeId];
  if (!result) {
    const detail = segments.length > 0 ? ` · ${segments.join(" · ")}` : "";
    return paint(theme, "dim", `${glyph} ${typeGlyph} ${name}${detail}`);
  }

  const styledGlyph = paint(theme, result.outcome === "ok" ? "success" : "error", glyph);
  const styledType = paint(theme, "dim", typeGlyph);
  const styledSegments = segments.map((segment, index) =>
    paint(
      theme,
      result.outcome !== "ok" && index === segments.length - 1 ? "error" : "dim",
      segment,
    ),
  );
  const detail = styledSegments.length > 0 ? ` · ${styledSegments.join(" · ")}` : "";
  return `${styledGlyph} ${styledType} ${name}${detail}`;
}

function nodeRuntimeSegments(
  state: WorkflowRunState,
  snapshot: WorkflowDefinitionSnapshot,
  nodeId: string,
  now: Date,
  isCurrent: boolean,
  coAgent?: CoAgentNodeView,
): string[] {
  const segments: string[] = [];
  const node = snapshot.nodes[nodeId];
  if (coAgent !== undefined) segments.push(...coAgentSegments(coAgent));
  if (
    node?.nodeType === "agent" &&
    typeof node.expectedOutput === "object" &&
    node.expectedOutput.kind === "assistant-message"
  ) {
    segments.push("assistant response");
  }
  const completedAttempts = state.steps.filter((step) => step.nodeId === nodeId).length;
  const attempts = completedAttempts + (isCurrent ? 1 : 0);
  if (attempts > 1) {
    segments.push(`↻${attempts}`);
  }
  if (isCurrent && state.currentSettingsChangeNumber !== undefined) {
    segments.push(`settings ${state.currentSettingsChangeNumber}`);
  } else {
    const latest = state.steps.findLast((step) => step.nodeId === nodeId);
    if (latest?.settingsChangeNumber !== undefined) {
      segments.push(`settings ${latest.settingsChangeNumber}`);
    }
  }

  const result = state.results[nodeId];
  if (isCurrent) {
    if (state.currentNode === nodeId && state.statusDetail) {
      segments.push(sanitizeText(state.statusDetail));
    }
    const elapsed = elapsedSince(state.currentNodeStartedAt, now);
    if (elapsed !== null) {
      segments.push(elapsed);
    }
    return segments;
  }

  if (state.waitingOn === nodeId) {
    const human = snapshot.nodes[nodeId]?.humanDecision;
    if (human !== undefined) {
      const request =
        state.finalOutput !== null && typeof state.finalOutput === "object"
          ? (state.finalOutput as {
              schema?: unknown;
              audience?: unknown;
              presentationDigest?: unknown;
              presentation?: { summary?: unknown };
            })
          : undefined;
      const requestAudience =
        request?.schema === "pi-workflows.human-decision-request.v1" &&
        typeof request.audience === "string"
          ? request.audience
          : human.audience;
      segments.push(
        `human decision · ${sanitizeText(requestAudience)}${typeof request?.presentation?.summary === "string" ? ` · ${sanitizeText(request.presentation.summary)}` : ""} · ${Object.values(
          human.choices,
        )
          .map((choice) => sanitizeText(choice.label))
          .join(
            " / ",
          )}${typeof request?.presentationDigest === "string" ? ` · ${request.presentationDigest.slice(7, 19)}` : ""}`,
      );
    } else {
      const summary = snapshot.nodes[nodeId]?.summary;
      segments.push(summary ? sanitizeText(summary) : "waiting");
    }
    return segments;
  }

  if (!result) {
    return segments;
  }
  if (result.outcome !== "ok") {
    segments.push(
      result.error
        ? truncate(sanitizeText(result.error), MAX_NODE_ERROR_CHARS)
        : result.outcome.replaceAll("_", " "),
    );
    return segments;
  }
  const human = snapshot.nodes[nodeId]?.humanDecision;
  if (
    human !== undefined &&
    state.humanDecision !== undefined &&
    state.humanDecision.nodeId === nodeId
  ) {
    const selected = human.choices[state.humanDecision.response.choice];
    if (selected !== undefined) segments.push(`human: ${sanitizeText(selected.label)}`);
  }
  if (Number.isFinite(result.durationMs)) {
    segments.push(formatDuration(result.durationMs));
  }
  return segments;
}

/**
 * Launch statuses worth printing next to the worker state.
 *
 * `launched` is left out: a plain launched worker already reads `running`.
 * `closed` and `ambiguous` are left out because the worker state already reads
 * those durable values; printing them too would duplicate the segment.
 * `launching` (pending, no confirmed worker) and `adopted` (running, but a
 * worker kept across restart) are the only launch facts the state cannot carry.
 */
const EXTRA_LAUNCH_STATUSES: ReadonlySet<CoAgentNodeView["launchStatus"]> = new Set([
  "launching",
  "adopted",
]);

/**
 * One co-agent node's durable worker facts. Everything shown here comes from the
 * attempt row or its latest progress update, so a retained, adopted, or failed
 * worker reads the same in the widget as in the session view. `agentStatus` and
 * `turn` are deferred renderers: no publisher writes them yet, so they stay
 * `null` in production.
 */
function coAgentSegments(coAgent: CoAgentNodeView): string[] {
  const segments: string[] = [];
  // The projection always resolves a label (role, then node id, then a neutral
  // default), so this segment is never blank.
  segments.push(sanitizeText(coAgent.role));
  segments.push(coAgent.workerState);
  if (coAgent.agentStatus !== null) segments.push(`agent ${sanitizeText(coAgent.agentStatus)}`);
  if (coAgent.turn !== null) segments.push(`turn ${coAgent.turn}`);
  if (coAgent.launchStatus !== null && EXTRA_LAUNCH_STATUSES.has(coAgent.launchStatus)) {
    segments.push(coAgent.launchStatus);
  }
  if (coAgent.terminalName !== null) segments.push(sanitizeText(coAgent.terminalName));
  if (coAgent.report !== null) {
    // A missing payload still shows the durable report state, exactly like a
    // missing attempt error degrades to no text.
    segments.push(
      coAgent.report.message === null
        ? coAgent.report.state
        : `${coAgent.report.state}: ${truncate(sanitizeText(coAgent.report.message), MAX_NODE_ERROR_CHARS)}`,
    );
  }
  if (coAgent.reminders !== null) {
    segments.push(
      coAgent.reminders.count === 1 ? "1 reminder" : `${coAgent.reminders.count} reminders`,
    );
  }
  if (coAgent.retained) segments.push("retained");
  return segments;
}

function elapsedSince(startedAt: string | undefined, now: Date): string | null {
  if (!startedAt) return null;
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) return null;
  return formatDuration(Math.max(0, now.getTime() - started));
}

function statusTone(status: string): ThemeColor {
  switch (status) {
    case "completed":
      return "success";
    case "failed":
    case "timed_out":
    case "cancelled":
      return "error";
    case "waiting":
    case "paused":
      return "warning";
    case "ambiguous":
      return "error";
    case "running":
    default:
      return "accent";
  }
}

function paint(theme: WidgetTheme | undefined, color: ThemeColor, text: string): string {
  return theme ? theme.fg(color, text) : text;
}

function fitLines(lines: string[], width: number): string[] {
  if (!Number.isFinite(width)) return lines;
  return lines.map((line) => truncateToWidth(line, width, width > 1 ? "…" : ""));
}

/** Compact line view following the active node. */
export function buildWidgetLines(
  state: WorkflowRunState,
  snapshot: WorkflowDefinitionSnapshot,
  now: Date = new Date(),
): string[] {
  return buildWidgetView(state, snapshot, now).lines;
}

/**
 * Slice `lines` to at most `budget` rows, marking hidden rows at either end.
 * Markers count against the budget. `anchor` is a row to center on (follow
 * mode) or the requested first visible row (manual scroll).
 */
function windowLines(
  lines: string[],
  budget: number,
  anchor: number,
  anchorIsStart: boolean,
  theme?: WidgetTheme,
  actionHint?: string,
  scrollHint?: string,
): { lines: string[]; scroll: number; maxScroll: number } {
  if (lines.length <= budget && actionHint === undefined) {
    return { lines, scroll: 0, maxScroll: 0 };
  }
  const inner = Math.max(1, budget - 1);
  const start = clampStart(anchor, inner, lines.length, anchorIsStart);
  const end = start + inner;
  const above = start;
  const below = Math.max(0, lines.length - end);
  const out = lines.slice(start, end);
  const directions = [above > 0 ? `↑ ${above}` : "", below > 0 ? `↓ ${below}` : ""]
    .filter(Boolean)
    .join(" · ");
  const controls = [`${directions} more`, scrollHint, actionHint]
    .filter((item): item is string => Boolean(item))
    .join(" · ");
  out.push(paint(theme, "dim", controls));
  return { lines: out, scroll: start, maxScroll: Math.max(0, lines.length - inner) };
}

function clampStart(anchor: number, inner: number, total: number, anchorIsStart: boolean): number {
  const start = anchorIsStart ? anchor : anchor - Math.floor(inner / 2);
  return Math.max(0, Math.min(start, total - inner));
}

function truncate(text: string, maxLength: number): string {
  return text.length <= maxLength ? text : `${text.slice(0, maxLength - 1)}…`;
}
