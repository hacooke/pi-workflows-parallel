import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { WorkflowClient } from "../src/client/client.js";
import {
  isWorkflowSessionView,
  type WorkflowSessionMessage,
  type WorkflowSessionView,
} from "../src/client/view.js";
import {
  resolveSessionRun,
  resolveSessionRunTarget,
  SessionRunSelection,
} from "../src/extension/run-selection.js";
import { WorkflowServer } from "../src/server/server.js";
import { ServerStateStore } from "../src/server/state.js";
import type { JsonValue } from "../src/state/json.js";
import { makeTempDir, reportBranch, waitUntil, type SessionAuthority } from "./helpers.js";

/**
 * Concurrent interactive runs of one Pi session, against a real workflow server
 * and its real runner child processes.
 *
 * The suite covers what only an integration run can prove: three runs of one
 * session share one message order and one model turn, one run can be paused,
 * resumed, or cancelled without disturbing the others, follow-ups of two
 * terminal runs queue one at a time, and a reconnect or server restart keeps the
 * same runs and the same message order.
 */

const SESSION = "multi-run-session";
const SERVER_SOURCE = JSON.stringify(path.resolve("src/workflows/index.ts"));

type Fixture = {
  cwd: string;
  databasePath: string;
  agentWorkflowPath: string;
  computeWorkflowPath: string;
  gatedComputeWorkflowPath: string;
  server: WorkflowServer;
  client: WorkflowClient;
  observed: ServerStateStore;
};

async function writeWorkflow(cwd: string, fileName: string, source: string): Promise<string> {
  const workflowPath = path.join(cwd, fileName);
  await fs.writeFile(workflowPath, source);
  return workflowPath;
}

/** An interactive two-node workflow: one agent step, then one compute node. */
function agentWorkflow(cwd: string): Promise<string> {
  return writeWorkflow(
    cwd,
    "multi-agent.workflow.ts",
    `import { agent, compute, defineWorkflow } from ${SERVER_SOURCE};
export default defineWorkflow({
  name: "multi-agent",
  startAt: "ask",
  nodes: {
    ask: agent({
      prompt: ({ input }) => \`Answer for \${input.task}.\`,
      expectedOutput: '{ "answer": "text" }',
    }),
    finish: compute({ run: ({ outputs }) => outputs.ask }),
  },
  edges: [{ from: "ask", to: "finish" }],
});\n`,
  );
}

function computeWorkflow(cwd: string): Promise<string> {
  return writeWorkflow(
    cwd,
    "multi-compute.workflow.ts",
    `import { compute, defineWorkflow } from ${SERVER_SOURCE};
export default defineWorkflow({
  name: "multi-compute",
  startAt: "work",
  nodes: { work: compute({ run: ({ input }) => ({ done: input.task }) }) },
  edges: [],
});\n`,
  );
}

/**
 * A compute run that stays `running` until its own gate file appears, so a test
 * can queue follow-ups while the run still accepts them and then finish both
 * runs to compete for the same session order.
 */
function gatedComputeWorkflow(cwd: string): Promise<string> {
  return writeWorkflow(
    cwd,
    "multi-gated-compute.workflow.ts",
    `import fs from "node:fs";
import { compute, defineWorkflow } from ${SERVER_SOURCE};
export default defineWorkflow({
  name: "multi-gated-compute",
  startAt: "work",
  nodes: { work: compute({ run: async ({ input, signal }) => {
    while (!fs.existsSync(input.gate)) {
      signal.throwIfAborted();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return { done: input.task };
  } }) },
  edges: [],
});\n`,
  );
}

async function startFixture(): Promise<Fixture> {
  const cwd = await makeTempDir("multirun-session-project");
  const databasePath = path.join(await makeTempDir("multirun-session-state"), "state.sqlite");
  const agentWorkflowPath = await agentWorkflow(cwd);
  const computeWorkflowPath = await computeWorkflow(cwd);
  const gatedComputeWorkflowPath = await gatedComputeWorkflow(cwd);
  const server = new WorkflowServer({ databasePath, claimPollMs: 10 });
  await server.start();
  const observed = new ServerStateStore(databasePath, { readOnly: true });
  const client = new WorkflowClient({ databasePath, clientId: "multirun-session" });
  return {
    cwd,
    databasePath,
    agentWorkflowPath,
    computeWorkflowPath,
    gatedComputeWorkflowPath,
    server,
    client,
    observed,
  };
}

async function closeFixture(fixture: Fixture): Promise<void> {
  fixture.observed.close();
  await fixture.client.close();
  await fixture.server.stop();
}

async function startRun(
  fixture: Fixture,
  runId: string,
  workflowPath: string,
  input: JsonValue = { task: runId },
): Promise<void> {
  const resolved = await fixture.client.resolveWorkflow({
    cwd: fixture.cwd,
    workflowRef: workflowPath,
  });
  const response = await fixture.client.request({
    operation: "run.start",
    runId,
    payload: {
      projectPath: fixture.cwd,
      workflowName: resolved.workflowName,
      workflowSourceRef: resolved.workflowSourceRef,
      workflowSource: resolved.workflowSource,
      definitionDigest: resolved.definitionDigest,
      definitionSnapshot: resolved.definitionSnapshot,
      input,
      launchOptions: {},
      originSessionId: SESSION,
      executionMode: "interactive",
    },
  });
  expect(response.outcome).toBe("accepted");
}

/** Own the origin session as its coordinator, as the live extension does. */
async function ownSession(client: WorkflowClient): Promise<SessionAuthority> {
  const watched = await client.request({
    operation: "view.session.watch",
    payload: { subscriptionId: `owner-${SESSION}`, sessionId: SESSION, coordinator: true },
  });
  const coordinatorEpoch = (watched.receipt as { coordinatorEpoch: string }).coordinatorEpoch;
  const authority = { targetSessionId: SESSION, coordinatorEpoch };
  expect(await reportBranch(client, authority)).toMatchObject({ outcome: "accepted" });
  return authority;
}

/** The live origin-session view, refreshed by the server's own subscription. */
class SessionReader {
  private latest: WorkflowSessionView | null = null;
  /** Count of applied snapshots, so a caller can wait for a newer frame. */
  private applied = 0;
  private unsubscribe: (() => Promise<void>) | null = null;

  static async open(client: WorkflowClient): Promise<SessionReader> {
    const reader = new SessionReader();
    reader.unsubscribe = await client.watchSession(SESSION, (event) => {
      if (event.event !== "session_snapshot") return;
      if (!isWorkflowSessionView(event.payload)) return;
      reader.latest = event.payload;
      reader.applied += 1;
    });
    await reader.waitFor(() => reader.latest !== null, 15_000);
    return reader;
  }

  get version(): number {
    return this.applied;
  }

  /** Wait for a snapshot newer than `version`; false when the timeout passes. */
  async waitForNewerSnapshot(version: number, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.applied <= version) {
      if (Date.now() > deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return true;
  }

  /**
   * Wait until the selected message is no longer the one just handled. A retained
   * terminal result or an open step stays selected after its delivery, so this
   * waits for one confirming snapshot and then gives up instead of spinning.
   */
  async waitForMessageChange(settled: string, timeoutMs: number): Promise<void> {
    // The selected message can already have moved on while the caller handled the
    // previous one, so check the held frame before waiting for a newer one.
    if (this.selectedMessageId() !== settled) return;
    const deadline = Date.now() + timeoutMs;
    let seen = this.applied;
    while (Date.now() < deadline) {
      const fresh = await this.waitForNewerSnapshot(seen, deadline - Date.now());
      if (!fresh) return;
      seen = this.applied;
      if (this.selectedMessageId() !== settled) return;
    }
  }

  /** The selected workflow message id, or null when the session names none. */
  selectedMessageId(): string | null {
    return this.view.workflowMessage?.workflowMessageId ?? null;
  }

  get view(): WorkflowSessionView {
    if (this.latest === null) throw new Error("session view missing");
    return this.latest;
  }

  async waitFor(predicate: (view: WorkflowSessionView) => boolean, timeoutMs = 30_000) {
    const deadline = Date.now() + timeoutMs;
    while (!predicate(this.view)) {
      if (Date.now() > deadline) {
        throw new Error(
          `session view did not reach the expected state: ${describeView(this.view)}`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return this.view;
  }

  async close(): Promise<void> {
    await this.unsubscribe?.();
    this.unsubscribe = null;
  }
}

function describeView(view: WorkflowSessionView): string {
  return JSON.stringify({
    currentRunId: view.currentRunId,
    activeRunCount: view.activeRunCount,
    runs: view.runs.map((run) => [run.runId, run.display.status, run.paused]),
    message:
      view.workflowMessage === null
        ? null
        : [
            view.workflowMessage.workflowMessageId,
            view.workflowMessage.order,
            view.workflowMessage.kind,
            view.workflowMessage.status,
            view.workflowMessage.runId,
          ],
    turn: view.openWorkflowTurn?.workflowTurnId ?? null,
  });
}

/** Report the branch entry for one message, as Pi does before it starts a turn. */
async function deliver(
  fixture: Fixture,
  authority: SessionAuthority,
  message: WorkflowSessionMessage,
): Promise<void> {
  const response = await reportBranch(fixture.client, authority, {
    workflowMessageId: message.workflowMessageId,
    piSessionEntryId: `entry-${message.workflowMessageId}`,
    isIdle: false,
    hasPendingMessages: true,
  });
  expect(response).toMatchObject({ outcome: "accepted" });
}

/** Start the one origin model turn a delivered message owns. */
async function startTurn(
  fixture: Fixture,
  authority: SessionAuthority,
  message: WorkflowSessionMessage,
): Promise<string> {
  const workflowTurnId = `turn-${message.workflowMessageId}`;
  expect(
    await fixture.client.request({
      operation: "workflowTurn.report",
      payload: {
        ...authority,
        state: "started",
        runId: message.runId,
        workflowMessageId: message.workflowMessageId,
        workflowTurnId,
      },
    }),
  ).toMatchObject({ outcome: "accepted", receipt: { ownership: "active" } });
  return workflowTurnId;
}

/** End the one origin model turn a delivered message owns. */
async function endTurn(
  fixture: Fixture,
  authority: SessionAuthority,
  message: WorkflowSessionMessage,
  workflowTurnId: string,
): Promise<void> {
  expect(
    await fixture.client.request({
      operation: "workflowTurn.report",
      payload: {
        ...authority,
        state: "ended",
        runId: message.runId,
        workflowMessageId: message.workflowMessageId,
        workflowTurnId,
        stopReason: "completed",
        responseSessionEntryId: `response-${message.workflowMessageId}`,
      },
    }),
  ).toMatchObject({ outcome: "accepted", receipt: { ownership: "settled" } });
}

/** Start and end the one origin model turn a delivered message owns. */
async function settleTurn(
  fixture: Fixture,
  authority: SessionAuthority,
  message: WorkflowSessionMessage,
): Promise<void> {
  const workflowTurnId = await startTurn(fixture, authority, message);
  await endTurn(fixture, authority, message, workflowTurnId);
}

type Delivered = { workflowMessageId: string; kind: string; order: number; runId: string };

/**
 * Deliver every message the session selects, one at a time, and submit each
 * agent step so its run can finish. Returns the delivered messages in the order
 * the server selected them.
 */
async function pumpMessages(
  fixture: Fixture,
  authority: SessionAuthority,
  reader: SessionReader,
  options: { stopAtFollowUp?: boolean } = {},
): Promise<Delivered[]> {
  const delivered: Delivered[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < 40; index += 1) {
    const view = reader.view;
    const message = view.workflowMessage;
    // A sent message is retained for display only; the extension never delivers
    // it again.
    if (message === null || message.status === "sent") return delivered;
    if (options.stopAtFollowUp === true && message.kind === "followUp") return delivered;
    expect(seen.has(message.workflowMessageId)).toBe(false);
    seen.add(message.workflowMessageId);
    // The session takes one model turn at a time across every run.
    expect(view.openWorkflowTurn).toBeNull();
    await deliver(fixture, authority, message);
    if (message.kind === "step") {
      await settleTurn(fixture, authority, message);
      const interaction = view.interaction;
      expect(interaction?.requestId).toBe(message.sourceId);
      expect(
        await fixture.client.request({
          operation: "interaction.submit",
          runId: message.runId,
          ...(interaction === null ? {} : { expectedRevision: interaction.revision }),
          payload: {
            ...authority,
            requestId: message.sourceId,
            value: { output: { answer: "done" } },
            submissionId: `submission-${message.workflowMessageId}`,
          },
        }),
      ).toMatchObject({ outcome: "accepted" });
    } else if (message.kind === "terminal" || message.kind === "followUp") {
      if (message.triggerTurn) await settleTurn(fixture, authority, message);
    }
    delivered.push({
      workflowMessageId: message.workflowMessageId,
      kind: message.kind,
      order: message.order,
      runId: message.runId,
    });
    // Wait for another selected message, or for the same message to settle into
    // its retained display state. A step with an unfinished submission would stay
    // selected, and that is exactly the missing-submission reminder, not a new
    // delivery. A step waits for its runner to accept the submission, which can
    // take a moment; every other message selects the next pending message in the
    // same publish pass, so a short wait is enough.
    await reader.waitForMessageChange(
      message.workflowMessageId,
      message.kind === "step" ? 60_000 : 2_000,
    );
  }
  throw new Error("message pump did not finish");
}

function runStatus(fixture: Fixture, runId: string): string | undefined {
  const row = fixture.observed.state.connection
    .prepare("SELECT status FROM run_queue WHERE run_id = ?")
    .get(runId) as { status?: string } | undefined;
  return row?.status;
}

function runState(fixture: Fixture, runId: string): string | undefined {
  const row = fixture.observed.state.connection
    .prepare("SELECT status FROM runs WHERE run_id = ?")
    .get(runId) as { status?: string } | undefined;
  return row?.status;
}

/**
 * Queue one follow-up while its run accepts changes. A runner admitted in the
 * same tick can still show `queued`, so this waits for the run itself rather than
 * for one queue read.
 */
async function queueFollowUp(fixture: Fixture, authority: SessionAuthority, runId: string) {
  await waitUntil(() => {
    const status = runState(fixture, runId);
    return status === "running" || status === "waiting";
  }, 60_000);
  return await fixture.client.request({
    operation: "followUp.queue",
    runId,
    payload: { ...authority, prompt: `continue ${runId}` },
  });
}

describe("concurrent interactive runs of one session", () => {
  it("interleaves three runs through one message order and one open turn", async () => {
    const fixture = await startFixture();
    let reader: SessionReader | null = null;
    try {
      await startRun(fixture, "run-agent-a", fixture.agentWorkflowPath, { task: "a" });
      await startRun(fixture, "run-agent-b", fixture.agentWorkflowPath, { task: "b" });
      await startRun(fixture, "run-compute-c", fixture.computeWorkflowPath, { task: "c" });
      await waitUntil(() => fixture.observed.listPendingInteractions(SESSION).length === 2, 60_000);
      await waitUntil(() => runStatus(fixture, "run-compute-c") === "done", 60_000);
      const authority = await ownSession(fixture.client);
      reader = await SessionReader.open(fixture.client);
      const initial = await reader.waitFor(
        (view) => view.runs.length >= 2 && view.workflowMessage !== null,
      );
      // Both interactive runs are carried, the current run is always the one the
      // selected message names, and a terminal run travels in the frame only
      // while a precedence step names it.
      expect(initial.runs.map((run) => run.runId).sort()).toEqual(["run-agent-a", "run-agent-b"]);
      expect(initial.activeRunCount).toBe(2);
      expect(initial.currentRunId).toBe(initial.workflowMessage?.runId);
      expect(initial.run).toEqual(
        initial.runs.find((run) => run.runId === initial.currentRunId) ?? null,
      );
      // An explicit selection wins over the server's current run, and a command
      // that names no run reports that the session carries several.
      const selection = new SessionRunSelection();
      selection.select("run-agent-b");
      expect(selection.current(initial)?.runId).toBe("run-agent-b");
      expect(resolveSessionRun(initial, "run-agent-b")?.runId).toBe("run-agent-b");
      expect(resolveSessionRunTarget(initial, undefined, null)).toMatchObject({
        runId: initial.currentRunId,
        ambiguous: true,
      });
      expect(resolveSessionRunTarget(initial, "run-agent-a", "run-agent-b")).toMatchObject({
        runId: "run-agent-a",
        ambiguous: false,
      });
      selection.clear();

      const delivered = await pumpMessages(fixture, authority, reader);
      // Every run's work was selected once, in durable order, and no message was
      // delivered twice. A step reminder would be a repeat of the same ID.
      expect(new Set(delivered.map((entry) => entry.workflowMessageId)).size).toBe(
        delivered.length,
      );
      expect(delivered.map((entry) => entry.kind)).toEqual(
        expect.arrayContaining(["step", "terminal"]),
      );
      const orders = delivered.map((entry) => entry.order);
      expect(orders).toEqual([...orders].sort((left, right) => left - right));
      expect(new Set(delivered.map((entry) => entry.runId))).toEqual(
        new Set(["run-agent-a", "run-agent-b", "run-compute-c"]),
      );

      const finished = await reader.waitFor((view) => view.activeRunCount === 0, 60_000);
      expect(finished.openWorkflowTurn).toBeNull();
      for (const runId of ["run-agent-a", "run-agent-b", "run-compute-c"]) {
        expect(runStatus(fixture, runId)).toBe("done");
      }
      expect(await fixture.client.request({ operation: "state.verify" })).toMatchObject({
        outcome: "accepted",
      });
    } finally {
      await reader?.close();
      await closeFixture(fixture);
    }
  }, 180_000);

  it("pauses, resumes, and cancels one run without disturbing another across reconnect and restart", async () => {
    let fixture = await startFixture();
    let reader: SessionReader | null = null;
    try {
      await startRun(fixture, "pause-first", fixture.agentWorkflowPath);
      await startRun(fixture, "pause-second", fixture.agentWorkflowPath);
      await waitUntil(() => fixture.observed.listPendingInteractions(SESSION).length === 2, 60_000);
      const firstAuthority = await ownSession(fixture.client);
      reader = await SessionReader.open(fixture.client);
      const initial = await reader.waitFor(
        (view) => view.runs.length === 2 && view.workflowMessage !== null,
      );
      const firstMessage = initial.workflowMessage;
      if (firstMessage === null) throw new Error("first step message missing");
      expect(firstMessage.runId).toBe("pause-first");
      expect(initial.activeRunCount).toBe(2);

      // Pause the older run only. The other run keeps its own active work.
      expect(
        await fixture.client.request({ operation: "run.pause", runId: "pause-first" }),
      ).toMatchObject({ outcome: "accepted", receipt: { paused: true } });
      const paused = await reader.waitFor(
        (view) =>
          view.runs.find((run) => run.runId === "pause-first")?.paused === true &&
          view.workflowMessage?.runId !== "pause-first",
      );
      expect(paused.runs.map((run) => run.runId).sort()).toEqual(["pause-first", "pause-second"]);
      expect(paused.runs.find((run) => run.runId === "pause-second")?.paused).toBe(false);
      expect(paused.activeRunCount).toBe(2);
      expect(paused.workflowMessage?.runId).toBe("pause-second");
      // Both interactions still wait; the pause changed only one run.
      expect(
        fixture.observed
          .listPendingInteractions(SESSION)
          .map((interaction) => interaction.runId)
          .sort(),
      ).toEqual(["pause-first", "pause-second"]);

      // Resume restores the same durable message order.
      expect(
        await fixture.client.request({ operation: "run.resume", runId: "pause-first" }),
      ).toMatchObject({ outcome: "accepted" });
      const resumed = await reader.waitFor(
        (view) => view.runs.find((run) => run.runId === "pause-first")?.paused === false,
      );
      // Resume restores the run's own work. The paused step message is replaced by
      // one resumed message, so the session selects the other run's older step and
      // the resumed run waits its turn in the same durable order.
      expect(resumed.activeRunCount).toBe(2);
      expect(resumed.runs.find((run) => run.runId === "pause-first")?.paused).toBe(false);
      expect(resumed.workflowMessage?.runId).toBe("pause-second");
      const resumedSteps = fixture.observed.workflowMessages
        .listSessionSummaries(SESSION)
        .filter(
          (message) =>
            message.runId === "pause-first" &&
            message.kind === "step" &&
            message.status === "pending",
        );
      expect(resumedSteps).toHaveLength(1);
      const resumeMessageId = resumed.workflowMessage?.workflowMessageId;

      // A reconnect replaces the coordinator epoch. The runs and the selection
      // survive, and the old epoch can no longer report.
      await reader.close();
      reader = null;
      await fixture.client.close();
      fixture.client = new WorkflowClient({
        databasePath: fixture.databasePath,
        clientId: "multirun-session-reconnected",
      });
      const reconnected = await ownSession(fixture.client);
      expect(reconnected.coordinatorEpoch).not.toBe(firstAuthority.coordinatorEpoch);
      reader = await SessionReader.open(fixture.client);
      const afterReconnect = await reader.waitFor((view) => view.runs.length === 2);
      expect(afterReconnect.workflowMessage?.workflowMessageId).toBe(resumeMessageId);
      expect(
        await reportBranch(fixture.client, {
          targetSessionId: SESSION,
          coordinatorEpoch: firstAuthority.coordinatorEpoch,
        }),
      ).toMatchObject({ outcome: "rejected" });

      // Restart the server on the same database. Both active runs remain in the
      // session view with their own state, and nothing is lost or duplicated.
      const activeBefore = afterReconnect.runs.map((run) => [run.runId, run.display.status]);
      await reader.close();
      reader = null;
      await fixture.client.close();
      await fixture.server.stop();
      fixture.server = new WorkflowServer({ databasePath: fixture.databasePath, claimPollMs: 10 });
      await fixture.server.start();
      fixture.client = new WorkflowClient({
        databasePath: fixture.databasePath,
        clientId: "multirun-session-restarted",
      });
      const restartedAuthority = await ownSession(fixture.client);
      expect(restartedAuthority.coordinatorEpoch).not.toBe(reconnected.coordinatorEpoch);
      reader = await SessionReader.open(fixture.client);
      const afterRestart = await reader.waitFor((view) => view.runs.length === 2, 60_000);
      expect(afterRestart.runs.map((run) => [run.runId, run.display.status])).toEqual(activeBefore);
      expect(afterRestart.workflowMessage?.workflowMessageId).toBe(resumeMessageId);
      expect(
        fixture.observed
          .listPendingInteractions(SESSION)
          .map((interaction) => interaction.runId)
          .sort(),
      ).toEqual(["pause-first", "pause-second"]);

      // Cancelling one run after the restart leaves the other run untouched.
      expect(
        await fixture.client.request({ operation: "run.cancel", runId: "pause-first" }),
      ).toMatchObject({ outcome: "accepted" });
      const cancelled = await reader.waitFor((view) =>
        view.runs.every((run) => run.runId !== "pause-first"),
      );
      expect(cancelled.runs.map((run) => run.runId)).toEqual(["pause-second"]);
      expect(cancelled.activeRunCount).toBe(1);
      expect(cancelled.workflowMessage?.runId).toBe("pause-second");
      expect(
        fixture.observed.listPendingInteractions(SESSION).map((interaction) => interaction.runId),
      ).toEqual(["pause-second"]);
      expect(await fixture.client.request({ operation: "state.verify" })).toMatchObject({
        outcome: "accepted",
      });
    } finally {
      await reader?.close();
      await closeFixture(fixture);
    }
  }, 180_000);

  it("queues follow-ups of two terminal runs one at a time", async () => {
    const fixture = await startFixture();
    let reader: SessionReader | null = null;
    try {
      const gates = ["followup-first", "followup-second"].map((runId) =>
        path.join(fixture.cwd, `${runId}.gate`),
      );
      for (const [index, runId] of ["followup-first", "followup-second"].entries()) {
        const gate = gates[index];
        if (gate === undefined) throw new Error(`gate missing for ${runId}`);
        await startRun(fixture, runId, fixture.gatedComputeWorkflowPath, {
          task: runId,
          gate,
        });
      }
      await waitUntil(
        () =>
          runState(fixture, "followup-first") === "running" &&
          runState(fixture, "followup-second") === "running",
        60_000,
      );
      const authority = await ownSession(fixture.client);
      reader = await SessionReader.open(fixture.client);
      // Both runs accept follow-ups while they still run. Each finished run then
      // competes for the one session message order.
      const queued = [
        await queueFollowUp(fixture, authority, "followup-first"),
        await queueFollowUp(fixture, authority, "followup-second"),
      ];
      for (const response of queued) {
        expect(response.outcome, JSON.stringify(response)).toBe("accepted");
        expect(response.receipt).toMatchObject({ state: expect.anything() });
      }
      for (const gate of gates) await fs.writeFile(gate, "finish");
      await waitUntil(
        () =>
          runStatus(fixture, "followup-first") === "done" &&
          runStatus(fixture, "followup-second") === "done",
        60_000,
      );
      // Settle every notification and terminal message of both finished runs
      // before their follow-ups become eligible.
      await reader.waitFor((view) => view.workflowMessage !== null, 60_000);
      const settledDeliveries = await pumpMessages(fixture, authority, reader, {
        stopAtFollowUp: true,
      });
      expect(settledDeliveries.some((entry) => entry.kind === "terminal")).toBe(true);
      const firstFollowUp = await reader.waitFor(
        (view) => view.workflowMessage?.kind === "followUp",
      );
      const first = firstFollowUp.workflowMessage;
      if (first === null) throw new Error("first follow-up message missing");
      // Two completed runs queue their follow-ups one at a time: only one pending
      // follow-up is current, and its own terminal run travels with it.
      expect(["followup-first", "followup-second"]).toContain(first.runId);
      expect(firstFollowUp.currentRunId).toBe(first.runId);
      await deliver(fixture, authority, first);
      const firstTurnId = await startTurn(fixture, authority, first);
      const during = await reader.waitFor(
        (view) => view.openWorkflowTurn?.workflowMessageId === first.workflowMessageId,
      );
      // The second follow-up cannot start while the first owns the one turn.
      expect(during.workflowMessage?.workflowMessageId).toBe(first.workflowMessageId);
      expect(during.runs.filter((run) => run.runId === first.runId)).toHaveLength(1);
      await endTurn(fixture, authority, first, firstTurnId);
      await reader.waitFor(
        (view) =>
          view.workflowMessage !== null &&
          view.workflowMessage.workflowMessageId !== first.workflowMessageId,
      );
      const remaining = await pumpMessages(fixture, authority, reader);
      const secondFollowUps = remaining.filter((entry) => entry.kind === "followUp");
      expect(secondFollowUps).toHaveLength(1);
      const second = secondFollowUps[0];
      if (second === undefined) throw new Error("second follow-up message missing");
      expect(second.runId).not.toBe(first.runId);
      expect(second.order).not.toBe(first.order);
      expect(remaining.some((entry) => entry.kind === "terminal")).toBe(true);
      expect(await fixture.client.request({ operation: "state.verify" })).toMatchObject({
        outcome: "accepted",
      });
    } finally {
      await reader?.close();
      await closeFixture(fixture);
    }
  }, 180_000);
});
