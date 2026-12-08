import { afterEach, describe, expect, it } from "vitest";
import type {
  WorkflowDisplayStatus,
  WorkflowSessionNodeRow,
  WorkflowSessionRunView,
  WorkflowSessionView,
} from "../src/client/view.js";
import { parseWorkflowArgs } from "../src/extension/index.js";
import {
  resolveSessionRun,
  resolveSessionRunTarget,
  sessionRunSelection,
} from "../src/extension/run-selection.js";
import { ambiguousRunTargetNotice, summarizeSessionRuns } from "../src/extension/run-status.js";
import { SessionWorkflowView } from "../src/extension/session-view.js";
import { WORKFLOW_TURN_SCHEMA } from "../src/state/workflow-messages.js";

const AT = "2026-11-01T10:00:00.000Z";

afterEach(() => {
  sessionRunSelection.clear();
});

function nodeRow(
  nodeId: string,
  overrides: Partial<WorkflowSessionNodeRow> = {},
): WorkflowSessionNodeRow {
  return {
    nodeId,
    nodeType: "compute",
    actionExecution: null,
    state: "pending",
    attempts: 0,
    settingsChangeNumber: null,
    statusDetail: null,
    startedAt: null,
    durationMs: null,
    error: null,
    humanDecision: null,
    summary: null,
    coAgent: null,
    assistantResponse: false,
    outcome: null,
    ...overrides,
  };
}

function runView(
  runId: string,
  options: {
    status?: WorkflowDisplayStatus;
    paused?: boolean;
    workflowName?: string;
    currentNode?: string | null;
    waitingOn?: string | null;
    nodeIds?: string[];
  } = {},
): WorkflowSessionRunView {
  const status = options.status ?? "running";
  const nodeIds = options.nodeIds ?? [`${runId}-start`, `${runId}-work`];
  return {
    schema: "pi-workflows.session-run-view.v1",
    runId,
    revision: 3,
    runRevision: 2,
    queue: {
      runId,
      workflowName: options.workflowName ?? `workflow-${runId}`,
      workflowSourceRef: `builtin:${runId}`,
      initialized: true,
      definitionDigest: "digest",
      status:
        status === "paused"
          ? "parked"
          : status === "completed" || status === "cancelled" || status === "failed"
            ? "done"
            : "running",
      originSessionId: "session-one",
      executionMode: "interactive",
      parentRunId: null,
      rootRunId: runId,
      lineageKind: null,
      restartNumber: 0,
      parentRunRevision: null,
      errorCode: null,
      createdAt: AT,
      updatedAt: AT,
      startedAt: AT,
      finishedAt: null,
    },
    display: { status, activity: null, controls: [], reason: null },
    workflowName: options.workflowName ?? `workflow-${runId}`,
    runTitle: null,
    paused: options.paused ?? status === "paused",
    currentNode: options.currentNode === undefined ? (nodeIds[1] ?? null) : options.currentNode,
    waitingOn: options.waitingOn ?? null,
    error: null,
    nodes: nodeIds.map((nodeId, index) =>
      nodeRow(nodeId, {
        state: index === 0 ? "ok" : "running",
        attempts: index === 0 ? 1 : 1,
        outcome: index === 0 ? "ok" : null,
      }),
    ),
    nodeStart: 0,
    nodeTotal: nodeIds.length,
    progressUpdates: [],
    monitorEstimate: null,
    monitorSchedule: null,
    live: true,
    possiblyInterrupted: false,
  };
}

function sessionView(input: {
  runs: WorkflowSessionRunView[];
  currentRunId: string | null;
  activeRunCount?: number;
  pendingRunCount?: number;
  workflowMessageRunId?: string;
  interactionRunId?: string;
  openTurnRunId?: string;
}): WorkflowSessionView {
  const current = input.runs.find((run) => run.runId === input.currentRunId) ?? null;
  return {
    schema: "pi-workflows.session-view.v1",
    sessionId: "session-one",
    runs: input.runs,
    currentRunId: input.currentRunId,
    activeRunCount: input.activeRunCount ?? input.runs.length,
    pendingRunCount: input.pendingRunCount ?? 0,
    run: current,
    interaction:
      input.interactionRunId === undefined
        ? null
        : {
            requestId: `request-${input.interactionRunId}`,
            runId: input.interactionRunId,
            attemptId: "attempt-1",
            targetSessionId: "session-one",
            kind: "checkpoint",
            contract: {},
            revision: 1,
            status: "pending",
            acceptedSubmissionId: null,
            createdAt: AT,
            updatedAt: AT,
            settledAt: null,
            consumedAt: null,
          },
    workflowMessage:
      input.workflowMessageRunId === undefined
        ? null
        : {
            schema: "pi-workflows.session-message.v1",
            workflowMessageId: `message-${input.workflowMessageRunId}`,
            runId: input.workflowMessageRunId,
            targetSessionId: "session-one",
            kind: "followUp",
            sourceId: "source",
            order: 1,
            status: "pending",
            piSessionEntryId: null,
            createdAt: AT,
            updatedAt: AT,
            triggerTurn: true,
            customType: "pi-workflows-follow-up",
            display: false,
            content: {},
            contentDigest: "digest",
            deliveryCancelled: false,
          },
    openWorkflowTurn:
      input.openTurnRunId === undefined
        ? null
        : {
            schema: WORKFLOW_TURN_SCHEMA,
            workflowTurnId: `turn-${input.openTurnRunId}`,
            workflowMessageId: `message-${input.openTurnRunId}`,
            runId: input.openTurnRunId,
            targetSessionId: "session-one",
            state: "started",
            stopReason: null,
            responseSessionEntryId: null,
            startedAt: AT,
            endedAt: null,
          },
    coordinatorEpoch: "epoch-1",
    coordinatorActive: true,
    branchReportRequired: false,
  };
}

function widgetContext() {
  const widgets: unknown[] = [];
  const statuses: Array<string | undefined> = [];
  const ctx = {
    mode: "tui",
    hasUI: true,
    ui: {
      notify() {},
      setStatus(_key: string, text: string | undefined) {
        statuses.push(text);
      },
      setWidget(_key: string, content: unknown) {
        widgets.push(content);
      },
    },
  } as never;
  return {
    ctx,
    widgets,
    statuses,
    lines(): string[] {
      const widget = widgets.findLast((value) => typeof value === "function") as
        | ((tui: unknown, theme: unknown) => { render: (width: number) => string[] })
        | undefined;
      if (widget === undefined) throw new Error("no widget was rendered");
      return widget(undefined, {
        bold: (text: string) => text,
        fg: (_color: string, text: string) => text,
      }).render(80);
    },
  };
}

describe("run selection", () => {
  it("uses the current run when nothing is selected", () => {
    const session = sessionView({
      runs: [runView("run-a"), runView("run-b")],
      currentRunId: "run-b",
    });
    expect(resolveSessionRun(session)?.runId).toBe("run-b");
  });

  it("lets an explicit selection win over the current run", () => {
    const session = sessionView({
      runs: [runView("run-a"), runView("run-b")],
      currentRunId: "run-b",
    });
    expect(resolveSessionRun(session, "run-a")?.runId).toBe("run-a");
  });

  it("ignores a selection the frame no longer carries", () => {
    const session = sessionView({
      runs: [runView("run-a"), runView("run-b")],
      currentRunId: "run-b",
    });
    expect(resolveSessionRun(session, "run-ended")?.runId).toBe("run-b");
  });

  it("falls back by precedence: open turn, message, interaction, current run", () => {
    const runs = [runView("run-a"), runView("run-b"), runView("run-c"), runView("run-d")];
    if (runs[0] === undefined || runs[1] === undefined) throw new Error("runs missing");
    const session = sessionView({
      runs,
      currentRunId: "run-a",
      interactionRunId: "run-b",
      workflowMessageRunId: "run-c",
      openTurnRunId: "run-d",
    });
    expect(resolveSessionRun(session)?.runId).toBe("run-d");
    expect(resolveSessionRun({ ...session, openWorkflowTurn: null })?.runId).toBe("run-c");
    expect(
      resolveSessionRun({ ...session, openWorkflowTurn: null, workflowMessage: null })?.runId,
    ).toBe("run-b");
    expect(
      resolveSessionRun({
        ...session,
        openWorkflowTurn: null,
        workflowMessage: null,
        interaction: null,
      })?.runId,
    ).toBe("run-a");
  });

  it("uses the first carried run when the frame names no current run", () => {
    const session = sessionView({ runs: [runView("run-a"), runView("run-b")], currentRunId: null });
    expect(resolveSessionRun(session)?.runId).toBe("run-a");
  });

  it("falls back to the carried run the frame's run copy names", () => {
    const session = sessionView({ runs: [runView("run-a")], currentRunId: null });
    const withRun = { ...session, run: runView("run-a") };
    expect(resolveSessionRun(withRun)?.runId).toBe("run-a");
    // A `run` copy the frame does not carry stays the only run it can show.
    const uncarrried = { ...session, run: runView("run-elsewhere") };
    expect(resolveSessionRun(uncarrried)?.runId).toBe("run-elsewhere");
    expect(resolveSessionRun({ ...session, runs: [], run: runView("run-elsewhere") })).toBeNull();
  });

  it("carries a selection across refreshes and drops it when the run disappears", () => {
    const both = sessionView({
      runs: [runView("run-a"), runView("run-b")],
      currentRunId: "run-a",
    });
    sessionRunSelection.select("run-b");
    expect(sessionRunSelection.current(both)?.runId).toBe("run-b");

    const stillBoth = sessionView({
      runs: [runView("run-a"), runView("run-b")],
      currentRunId: "run-b",
    });
    expect(sessionRunSelection.current(stillBoth)?.runId).toBe("run-b");

    const onlyA = sessionView({ runs: [runView("run-a")], currentRunId: "run-a" });
    expect(sessionRunSelection.current(onlyA)?.runId).toBe("run-a");
    expect(sessionRunSelection.selectedRunId).toBeNull();
  });
});

describe("run command targeting", () => {
  it("targets a named run even when it is not the current one", () => {
    const session = sessionView({
      runs: [runView("run-a"), runView("run-b")],
      currentRunId: "run-a",
    });
    expect(resolveSessionRunTarget(session, "run-b", null)).toEqual({
      runId: "run-b",
      ambiguous: false,
    });
    // A run the frame does not carry stays a named target: the server decides
    // whether it exists.
    expect(resolveSessionRunTarget(session, "run-remote", null)).toEqual({
      runId: "run-remote",
      ambiguous: false,
    });
  });

  it("defaults to the selected or current run and reports ambiguity", () => {
    const session = sessionView({
      runs: [runView("run-a"), runView("run-b")],
      currentRunId: "run-a",
    });
    expect(resolveSessionRunTarget(session, undefined, null)).toEqual({
      runId: "run-a",
      ambiguous: true,
    });
    expect(resolveSessionRunTarget(session, undefined, "run-b")).toEqual({
      runId: "run-b",
      ambiguous: false,
    });
    const single = sessionView({ runs: [runView("run-a")], currentRunId: "run-a" });
    expect(resolveSessionRunTarget(single, undefined, null)).toEqual({
      runId: "run-a",
      ambiguous: false,
    });
  });

  it("parses a run id for status, pause, resume, cancel, and select", () => {
    expect(parseWorkflowArgs("status run-1")).toEqual({ kind: "status", runId: "run-1" });
    expect(parseWorkflowArgs("pause run-1")).toEqual({ kind: "pause", runId: "run-1" });
    expect(parseWorkflowArgs("resume run-1")).toEqual({ kind: "resume", runId: "run-1" });
    expect(parseWorkflowArgs("cancel run-1")).toEqual({ kind: "cancel", runId: "run-1" });
    expect(parseWorkflowArgs("select run-1")).toEqual({ kind: "select", runId: "run-1" });
    expect(parseWorkflowArgs("select")).toEqual({ kind: "select" });
    // Single-run commands keep their previous form.
    expect(parseWorkflowArgs("pause")).toEqual({ kind: "pause" });
    expect(parseWorkflowArgs("resume")).toEqual({ kind: "resume" });
    expect(() => parseWorkflowArgs("pause !!")).toThrow("pause requires one valid run id");
    expect(() => parseWorkflowArgs("select !!")).toThrow("select requires one valid run id");
  });
});

describe("run status listing", () => {
  it("shows a pause the run recorded before its status caught up", () => {
    const session = sessionView({
      runs: [runView("run-a", { status: "running", paused: true, currentNode: null })],
      currentRunId: "run-a",
    });
    expect(summarizeSessionRuns(session, null)).toContain("run-a [running, paused] (current)");
  });

  it("lists every carried run with its state, pause fact, and waiting node", () => {
    const session = sessionView({
      runs: [
        runView("run-a", { status: "running", waitingOn: "publish" }),
        runView("run-b", { status: "paused", currentNode: null }),
      ],
      currentRunId: "run-a",
      activeRunCount: 2,
    });
    const message = summarizeSessionRuns(session, null);
    expect(message).toContain("run-a [running] waiting on publish (current)");
    expect(message).toContain("run-b [paused]");
    expect(message).toContain("2 runs in this session.");
    expect(message).toContain("/workflow status <runId>");
  });

  it("marks a selected run and reports runs the frame does not carry", () => {
    const session = sessionView({
      runs: [runView("run-a"), runView("run-b")],
      currentRunId: "run-a",
      activeRunCount: 4,
    });
    const message = summarizeSessionRuns(session, "run-b");
    expect(message).toContain("run-b [running] at run-b-work (selected)");
    expect(message).toContain("4 active runs; this session view carries 2.");
  });

  it("warns when a command targets the current run of several", () => {
    const session = sessionView({
      runs: [runView("run-a"), runView("run-b")],
      currentRunId: "run-a",
    });
    const notice = ambiguousRunTargetNotice(session, "pause", "run-a");
    expect(notice).toContain("This session holds 2 active runs.");
    expect(notice).toContain("pause applied to run-a");
    expect(notice).toContain("/workflow pause <runId>");
  });
});

describe("multi-run widget", () => {
  it("keeps the single-run widget layout", () => {
    const ui = widgetContext();
    const view = new SessionWorkflowView();
    view.update(sessionView({ runs: [runView("run-a")], currentRunId: "run-a" }), ui.ctx);
    const lines = ui.lines();
    expect(lines[0]).toContain("workflow workflow-run-a [running]");
    expect(lines.join("\n")).not.toContain("runs:");
    expect(lines[0]).not.toMatch(/\d+ runs?/u);
    expect(lines.length).toBeLessThanOrEqual(10);
  });

  it("shows the current run, the active count, and a compact selector", () => {
    const ui = widgetContext();
    const view = new SessionWorkflowView();
    view.update(
      sessionView({
        runs: [runView("run-a"), runView("run-b", { status: "paused" })],
        currentRunId: "run-a",
        activeRunCount: 2,
        pendingRunCount: 1,
      }),
      ui.ctx,
    );
    const rendered = ui.lines().join("\n");
    expect(ui.lines()[0]).toContain("2 runs (1 pending)");
    expect(rendered).toContain("runs: *◐ run-a · ⏸ run-b");
    expect(rendered).toContain("run-a-work");
    expect(rendered).not.toContain("run-b-work");
    expect(ui.lines().length).toBeLessThanOrEqual(10);
    expect(ui.statuses.at(-1)).toContain("workflow-run-a");
  });

  it("shows the selected run across refreshes", () => {
    const ui = widgetContext();
    const view = new SessionWorkflowView();
    sessionRunSelection.select("run-b");
    view.update(
      sessionView({
        runs: [runView("run-a"), runView("run-b")],
        currentRunId: "run-a",
      }),
      ui.ctx,
    );
    expect(ui.lines().join("\n")).toContain("run-b-work");
    // A refresh with a new revision keeps the selected run.
    const refreshed = sessionView({
      runs: [runView("run-a"), { ...runView("run-b"), revision: 9 }],
      currentRunId: "run-b",
    });
    view.update(refreshed, ui.ctx);
    expect(ui.lines().join("\n")).toContain("run-b-work");
    expect(ui.statuses.at(-1)).toContain("workflow-run-b");
  });

  it("falls back to the current run when the selected run disappears", () => {
    const ui = widgetContext();
    const view = new SessionWorkflowView();
    sessionRunSelection.select("run-b");
    view.update(
      sessionView({
        runs: [runView("run-a"), runView("run-b")],
        currentRunId: "run-a",
      }),
      ui.ctx,
    );
    view.update(
      sessionView({ runs: [runView("run-a")], currentRunId: "run-a", activeRunCount: 1 }),
      ui.ctx,
    );
    const lines = ui.lines();
    expect(lines.join("\n")).toContain("run-a-work");
    expect(lines.join("\n")).not.toContain("run-b-work");
    // One run again: the selector line is gone.
    expect(lines.join("\n")).not.toContain("runs:");
    expect(sessionRunSelection.selectedRunId).toBeNull();
  });

  it("re-resolves the shown run when a selection changes without a snapshot", () => {
    const ui = widgetContext();
    const view = new SessionWorkflowView();
    view.update(
      sessionView({ runs: [runView("run-a"), runView("run-b")], currentRunId: "run-a" }),
      ui.ctx,
    );
    expect(ui.lines().join("\n")).toContain("run-a-work");
    sessionRunSelection.select("run-b");
    view.refresh(ui.ctx);
    expect(ui.lines().join("\n")).toContain("run-b-work");
  });
});
