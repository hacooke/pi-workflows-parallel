import { describe, expect, it } from "vitest";
import {
  coAgentNodeView,
  coAgentProgressFacts,
  type CoAgentAttemptFacts,
} from "../src/client/co-agent-view.js";
import { coAgentProgressStatus } from "../src/workflows/co-agent/report.js";
import { CO_AGENT_NON_TERMINAL_REPORT_STATES } from "../src/workflows/types.js";

const LAUNCHED: CoAgentAttemptFacts = {
  terminalName: "co-agent-ab12cd34",
  launchStatus: "launched",
  reminderCount: 0,
};

const RETENTION_AT = Date.parse("2026-01-01T00:02:00.000Z");
const REMINDER_AT = Date.parse("2026-01-01T00:03:00.000Z");

describe("coAgentNodeView", () => {
  it("renders a co-agent node with no attempt row as pending", () => {
    expect(coAgentNodeView({ role: "reviewer" })).toEqual({
      role: "reviewer",
      terminalName: null,
      workerState: "pending",
      agentStatus: null,
      turn: null,
      report: null,
      reminders: null,
      launchStatus: null,
      retained: false,
    });
  });

  it("renders a live attempt from its durable launch row", () => {
    const view = coAgentNodeView({ role: "reviewer", attempt: LAUNCHED });
    expect(view.terminalName).toBe("co-agent-ab12cd34");
    expect(view.workerState).toBe("running");
    expect(view.launchStatus).toBe("launched");
    expect(view.report).toBeNull();
    expect(view.reminders).toBeNull();
    expect(view.retained).toBe(false);
  });

  it("maps the published progress status straight onto the worker state", () => {
    expect(
      coAgentNodeView({ attempt: LAUNCHED, progress: { status: "running" } }).workerState,
    ).toBe("running");
    expect(
      coAgentNodeView({ attempt: LAUNCHED, progress: { status: "blocked" } }).workerState,
    ).toBe("blocked");
    expect(
      coAgentNodeView({ attempt: LAUNCHED, progress: { status: "waiting" } }).workerState,
    ).toBe("waiting");
  });

  it("consumes the runtime's published progress status without remapping it", () => {
    // Drift guard: the runtime owns the report-state → node-status mapping. The
    // viewer must read the status the runtime publishes, so every mapping the
    // runtime can produce has to survive the projection unchanged, and a phase
    // without a status must not be re-derived here.
    for (const state of CO_AGENT_NON_TERMINAL_REPORT_STATES) {
      const status = coAgentProgressStatus(state);
      expect(coAgentProgressFacts({ phase: state, status })).toEqual({ status });
      expect(coAgentNodeView({ attempt: LAUNCHED, progress: { status } }).workerState).toBe(status);
    }
    expect(coAgentProgressFacts({ phase: "working" })).toBeUndefined();
  });

  it("closes a finished attempt instead of trusting its stale progress", () => {
    // The runtime closes the row after its last progress commit, so progress on a
    // closed row is older than the close and must not reopen the worker.
    expect(
      coAgentNodeView({
        attempt: { ...LAUNCHED, launchStatus: "closed" },
        progress: { status: "running" },
        settled: true,
      }).workerState,
    ).toBe("closed");
    expect(
      coAgentNodeView({
        attempt: { ...LAUNCHED, launchStatus: "closed" },
        progress: { status: "blocked" },
        settled: true,
      }).workerState,
    ).toBe("closed");
  });

  it("keeps an ambiguous launch visible over its stale progress", () => {
    const view = coAgentNodeView({
      attempt: { ...LAUNCHED, launchStatus: "ambiguous" },
      progress: { status: "running" },
    });
    expect(view.workerState).toBe("ambiguous");
    expect(view.retained).toBe(false);
  });

  it("lets the accepted report win over a stale progress row", () => {
    const view = coAgentNodeView({
      attempt: {
        ...LAUNCHED,
        report: { state: "completed", message: "done", reportedAt: RETENTION_AT },
      },
      progress: { status: "running" },
    });
    expect(view.workerState).toBe("completed");
  });

  it("marks the backend agent status and turn as deferred", () => {
    // No durable publisher exists: `PROGRESS_FIELDS` rejects `agentStatus` and
    // `turn`, so a progress row cannot carry them. The projection keeps the
    // fields forward-ready and reports them as unknown rather than guessing.
    expect(coAgentProgressFacts({ status: "running" })).toEqual({ status: "running" });
    const view = coAgentNodeView({ attempt: LAUNCHED, progress: { status: "running" } });
    expect(view.agentStatus).toBeNull();
    expect(view.turn).toBeNull();
    // The accessors still pass a value through if a future publisher sends one.
    expect(coAgentProgressFacts({ agentStatus: "working", turn: 2 })).toEqual({
      agentStatus: "working",
      turn: 2,
    });
    expect(
      coAgentNodeView({
        attempt: LAUNCHED,
        progress: { status: "running", agentStatus: "working", turn: 2 },
      }),
    ).toMatchObject({ agentStatus: "working", turn: 2 });
  });

  it("shows an adopted worker and its retained attempt row", () => {
    const view = coAgentNodeView({
      attempt: { ...LAUNCHED, launchStatus: "adopted" },
      settled: true,
    });
    expect(view.launchStatus).toBe("adopted");
    expect(view.workerState).toBe("running");
    expect(view.retained).toBe(true);
  });

  it("shows the accepted failed report and its message", () => {
    const view = coAgentNodeView({
      attempt: {
        ...LAUNCHED,
        launchStatus: "closed",
        report: { state: "failed", message: "tests failed", reportedAt: RETENTION_AT },
      },
      settled: true,
    });
    expect(view.workerState).toBe("failed");
    expect(view.report).toEqual({
      state: "failed",
      message: "tests failed",
      at: "2026-01-01T00:02:00.000Z",
    });
    // The attempt row is closed, so no worker outlived the node.
    expect(view.retained).toBe(false);
  });

  it("keeps the durable report state when the stored message is unreadable", () => {
    const view = coAgentNodeView({
      attempt: {
        ...LAUNCHED,
        report: { state: "completed", message: null, reportedAt: RETENTION_AT },
      },
    });
    expect(view.report).toEqual({
      state: "completed",
      message: null,
      at: "2026-01-01T00:02:00.000Z",
    });
    expect(view.workerState).toBe("completed");
  });

  it("keeps a retained worker visible after the node settles", () => {
    const view = coAgentNodeView({
      attempt: {
        ...LAUNCHED,
        report: { state: "completed", message: "done", reportedAt: RETENTION_AT },
      },
      settled: true,
    });
    expect(view.workerState).toBe("completed");
    expect(view.launchStatus).toBe("launched");
    expect(view.retained).toBe(true);
  });

  it("never claims retention for an unsettled node or an unrecorded worker", () => {
    const reported: CoAgentAttemptFacts = {
      ...LAUNCHED,
      report: { state: "completed", message: "done", reportedAt: RETENTION_AT },
    };
    expect(coAgentNodeView({ attempt: reported }).retained).toBe(false);
    expect(
      coAgentNodeView({ attempt: { ...LAUNCHED, launchStatus: "launching" }, settled: true })
        .retained,
    ).toBe(false);
    expect(coAgentNodeView({ settled: true }).retained).toBe(false);
  });

  it("shows reminders when the runtime recorded any", () => {
    const view = coAgentNodeView({
      attempt: { ...LAUNCHED, reminderCount: 2, lastReminderAt: REMINDER_AT },
    });
    expect(view.reminders).toEqual({ count: 2, lastAt: "2026-01-01T00:03:00.000Z" });
    expect(
      coAgentNodeView({ attempt: { ...LAUNCHED, reminderCount: 0, lastReminderAt: REMINDER_AT } })
        .reminders,
    ).toBeNull();
  });

  it("shows closed and ambiguous launch outcomes without guessing a worker state", () => {
    expect(coAgentNodeView({ attempt: { ...LAUNCHED, launchStatus: "closed" } }).workerState).toBe(
      "closed",
    );
    const ambiguous = coAgentNodeView({
      attempt: { ...LAUNCHED, launchStatus: "ambiguous" },
    });
    expect(ambiguous.workerState).toBe("ambiguous");
    expect(ambiguous.launchStatus).toBe("ambiguous");
    expect(
      coAgentNodeView({ attempt: { ...LAUNCHED, launchStatus: "launching" } }).workerState,
    ).toBe("pending");
  });
});

describe("coAgentProgressFacts", () => {
  it("reads only the fields the runtime published with the right type", () => {
    expect(
      coAgentProgressFacts({
        schema: "pi-workflows.progress.v1",
        status: "blocked",
        phase: "blocked",
      }),
    ).toEqual({ status: "blocked" });
    expect(coAgentProgressFacts({ phase: "unknown", status: "stalled", turn: -1 })).toBeUndefined();
    expect(coAgentProgressFacts({ turn: 1.5, agentStatus: "" })).toBeUndefined();
    expect(coAgentProgressFacts({ agentStatus: "working", turn: 2 })).toEqual({
      agentStatus: "working",
      turn: 2,
    });
    expect(coAgentProgressFacts(null)).toBeUndefined();
    expect(coAgentProgressFacts(["working"])).toBeUndefined();
  });
});

describe("coAgentNodeView display label", () => {
  it("falls back to the node id when role is absent", () => {
    expect(coAgentNodeView({ nodeId: "review" }).role).toBe("review");
  });

  it("falls back to a neutral label when neither role nor node id is available", () => {
    expect(coAgentNodeView({}).role).toBe("co-agent");
  });

  it("prefers an authored role over the node id", () => {
    expect(coAgentNodeView({ role: "reviewer", nodeId: "review" }).role).toBe("reviewer");
  });
});
