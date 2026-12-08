import { describe, expect, it } from "vitest";
import {
  encodeProtocolLine,
  parseClientMessage,
  type ClientEvent,
} from "../src/client/protocol.js";
import {
  isWorkflowSessionView,
  sessionCurrentRunId,
  type SessionRunPrecedenceFacts,
  type WorkflowSessionRunView,
  type WorkflowSessionView,
} from "../src/client/view.js";

const AT = "2026-09-11T00:00:00.000Z";

function runView(
  runId: string,
  status: WorkflowSessionRunView["queue"]["status"],
): WorkflowSessionRunView {
  return {
    schema: "pi-workflows.session-run-view.v1",
    runId,
    revision: 1,
    runRevision: 1,
    queue: {
      runId,
      workflowName: "multi-run",
      workflowSourceRef: "builtin:multi-run",
      initialized: true,
      definitionDigest: "digest",
      status,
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
      startedAt: status === "queued" ? null : AT,
      finishedAt: null,
    },
    display: {
      status: status === "parked" ? "waiting" : "running",
      activity: null,
      controls: [],
      reason: null,
    },
    workflowName: "multi-run",
    runTitle: null,
    paused: false,
    currentNode: null,
    waitingOn: null,
    error: null,
    nodes: [],
    nodeStart: 0,
    nodeTotal: 0,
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
  activeRunCount: number;
  pendingRunCount: number;
}): WorkflowSessionView {
  const current = input.runs.find((run) => run.runId === input.currentRunId) ?? null;
  return {
    schema: "pi-workflows.session-view.v1",
    sessionId: "session-one",
    runs: input.runs,
    currentRunId: input.currentRunId,
    activeRunCount: input.activeRunCount,
    pendingRunCount: input.pendingRunCount,
    run: current,
    interaction: null,
    workflowMessage: null,
    openWorkflowTurn: null,
    coordinatorEpoch: "epoch-1",
    coordinatorActive: true,
    branchReportRequired: false,
  };
}

function sessionSnapshotEvent(payload: WorkflowSessionView, revision: number): ClientEvent {
  return {
    schema: "pi-workflows.client.v1",
    type: "event",
    subscriptionId: "session-subscription",
    event: "session_snapshot",
    revision,
    payload: payload as unknown as ClientEvent["payload"],
  };
}

function roundTrip(view: WorkflowSessionView): unknown {
  // One wire frame is one canonical JSON line, so the newline is framing and not
  // part of the encoded message.
  const line = encodeProtocolLine(sessionSnapshotEvent(view, 4));
  const parsed = parseClientMessage(line.subarray(0, line.byteLength - 1));
  if (parsed.type !== "event") throw new Error("expected an event frame");
  return parsed.payload;
}

describe("workflow session view contract", () => {
  it("serializes and validates several runs with one current run", () => {
    const runs = [
      runView("run-current", "running"),
      runView("run-parked", "parked"),
      runView("run-queued", "queued"),
    ];
    const view = sessionView({
      runs,
      currentRunId: "run-current",
      activeRunCount: 3,
      pendingRunCount: 1,
    });

    const payload = roundTrip(view);
    expect(isWorkflowSessionView(payload)).toBe(true);
    const decoded = payload as WorkflowSessionView;
    expect(decoded.runs.map((run) => run.runId)).toEqual([
      "run-current",
      "run-parked",
      "run-queued",
    ]);
    expect(decoded.currentRunId).toBe("run-current");
    expect(decoded.activeRunCount).toBe(3);
    expect(decoded.pendingRunCount).toBe(1);
    // The compatibility field is the same projection as the current run entry.
    expect(decoded.run).toEqual(decoded.runs[0]);
  });

  it("keeps the single-run shape compatible", () => {
    const run = runView("run-one", "running");
    const view = sessionView({
      runs: [run],
      currentRunId: "run-one",
      activeRunCount: 1,
      pendingRunCount: 0,
    });

    const payload = roundTrip(view);
    expect(isWorkflowSessionView(payload)).toBe(true);
    const decoded = payload as WorkflowSessionView;
    expect(decoded.currentRunId).toBe("run-one");
    expect(decoded.runs).toHaveLength(1);
    expect(decoded.run).toEqual(run);
  });

  it("accepts a session that holds no run", () => {
    const view = sessionView({
      runs: [],
      currentRunId: null,
      activeRunCount: 0,
      pendingRunCount: 0,
    });

    const payload = roundTrip(view);
    expect(isWorkflowSessionView(payload)).toBe(true);
    const decoded = payload as WorkflowSessionView;
    expect(decoded.runs).toEqual([]);
    expect(decoded.currentRunId).toBeNull();
    expect(decoded.run).toBeNull();
    expect(decoded.activeRunCount).toBe(0);
    expect(decoded.pendingRunCount).toBe(0);
  });

  it("rejects a current run the frame does not carry", () => {
    const view = sessionView({
      runs: [runView("run-one", "running")],
      currentRunId: "run-absent",
      activeRunCount: 1,
      pendingRunCount: 0,
    });

    expect(isWorkflowSessionView(view)).toBe(false);
    // The reader still fails closed when the current run names no carried entry,
    // which is what an inconsistent projection looks like on the wire.
    const decoded = roundTrip(view);
    expect(isWorkflowSessionView(decoded)).toBe(false);
  });

  it("rejects run facts of the wrong shape", () => {
    const view = sessionView({
      runs: [runView("run-one", "running")],
      currentRunId: "run-one",
      activeRunCount: 1,
      pendingRunCount: 0,
    });

    expect(isWorkflowSessionView({ ...view, runs: null })).toBe(false);
    expect(isWorkflowSessionView({ ...view, runs: [{ runId: "run-one" }] })).toBe(false);
    expect(isWorkflowSessionView({ ...view, currentRunId: 7 })).toBe(false);
    // A frame that carries a run must name the run it marks current.
    expect(isWorkflowSessionView({ ...view, currentRunId: null })).toBe(false);
    expect(isWorkflowSessionView({ ...view, activeRunCount: -1 })).toBe(false);
    expect(isWorkflowSessionView({ ...view, pendingRunCount: 1.5 })).toBe(false);
    expect(isWorkflowSessionView({ ...view, runs: undefined })).toBe(false);
    expect(isWorkflowSessionView({ ...view, sessionId: undefined })).toBe(false);
    expect(isWorkflowSessionView({ ...view, run: [] })).toBe(false);
  });

  it("resolves the current run by open turn, message, interaction, newest active run, retained run", () => {
    const facts = (
      overrides: Partial<SessionRunPrecedenceFacts> = {},
    ): SessionRunPrecedenceFacts => ({
      openTurnRunId: null,
      workflowMessageRunId: null,
      interactionRunId: null,
      activeRunIds: ["run-newest", "run-older"],
      retainedRunId: "run-retained",
      ...overrides,
    });
    const carried = ["run-turn", "run-message", "run-interaction", "run-newest", "run-older"];

    expect(sessionCurrentRunId(facts(), carried)).toBe("run-newest");
    expect(sessionCurrentRunId(facts({ interactionRunId: "run-interaction" }), carried)).toBe(
      "run-interaction",
    );
    expect(
      sessionCurrentRunId(
        facts({ interactionRunId: "run-interaction", workflowMessageRunId: "run-message" }),
        carried,
      ),
    ).toBe("run-message");
    expect(
      sessionCurrentRunId(
        facts({
          workflowMessageRunId: "run-message",
          openTurnRunId: "run-turn",
        }),
        carried,
      ),
    ).toBe("run-turn");
    // An idle session keeps showing its retained terminal run.
    expect(sessionCurrentRunId(facts({ activeRunIds: [] }), [...carried, "run-retained"])).toBe(
      "run-retained",
    );
    // A frame that carries no run has no current run.
    expect(sessionCurrentRunId(facts(), [])).toBeNull();
    // A precedence winner the frame does not carry cannot become current.
    expect(sessionCurrentRunId(facts({ openTurnRunId: "run-absent" }), carried)).toBe("run-newest");
    expect(sessionCurrentRunId(facts({ activeRunIds: [] }), carried)).toBe("run-turn");
  });
});
