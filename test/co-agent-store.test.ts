import { createHash } from "node:crypto";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { canonicalJson } from "../src/state/json.js";
import { coAgentInboxKeyOf, type CoAgentClient } from "../src/workflows/co-agent/client.js";
import { coAgentOrchestratorKey, coAgentSpawnHash } from "../src/workflows/co-agent/naming.js";
import { runCoAgentNode } from "../src/workflows/co-agent/runtime.js";
import {
  coAgentPersistentSessionIdentity,
  coAgentSessionIdentity,
} from "../src/workflows/co-agent/session.js";
import { compileWorkflowDefinition } from "../src/workflows/composition.js";
import { agent, coAgent, defineWorkflow } from "../src/workflows/definition.js";
import { WorkflowEngine } from "../src/workflows/engine.js";
import { ClaimLostError } from "../src/workflows/errors.js";
import { WorkflowRunQueueStore } from "../src/workflows/queue.js";
import { createDefinitionSnapshot, WorkflowRunStore } from "../src/workflows/store.js";
import {
  CO_AGENT_REPORT_SCHEMA,
  CO_AGENT_RESULT_SCHEMA,
  type WorkflowNodeContext,
} from "../src/workflows/types.js";
import { createTestInboxStore, resultOk } from "./co-agent-helpers.js";
import { ScriptedExecutor, makeTempDir, waitUntil } from "./helpers.js";
import { claimTestRun } from "./queue-helpers.js";

const workflow = defineWorkflow({
  name: "co-agent-store",
  startAt: "work",
  nodes: { work: agent({ prompt: () => "work" }) },
  edges: [],
});

const materialized = compileWorkflowDefinition(workflow);
const snapshot = createDefinitionSnapshot(materialized);
const definitionDigest = createHash("sha256").update(canonicalJson(snapshot)).digest("hex");

const stores: Array<{ store: WorkflowRunStore; queue?: WorkflowRunQueueStore }> = [];

afterEach(() => {
  for (const entry of stores.splice(0)) {
    entry.store.close();
    entry.queue?.close();
  }
});

type ParkedAttempt = {
  databasePath: string;
  store: WorkflowRunStore;
  queue?: WorkflowRunQueueStore;
  runId: string;
  attemptId: string;
  nodeId: string;
  revision: () => number;
};

/** One run parked on a hanging agent node, so a real `node_attempts` row owns the attempt id. */
async function parkedAttempt(
  prefix: string,
  options: { claimed?: boolean } = {},
): Promise<ParkedAttempt> {
  const projectPath = await makeTempDir(`${prefix}-project`);
  const databasePath = path.join(await makeTempDir(`${prefix}-state`), "state.sqlite");
  const runId = `${prefix}-run`;
  let queue: WorkflowRunQueueStore | undefined;
  if (options.claimed === true) {
    queue = new WorkflowRunQueueStore(databasePath, { projectPath });
    claimTestRun(queue, {
      runId,
      workflowName: workflow.name,
      workflowSourceRef: "builtin:echo",
      workflowSource: { kind: "builtin", id: "echo", revision: "test" },
      definitionDigest,
      definitionSnapshot: snapshot,
      input: {},
      launchOptions: {},
      runnerId: "co-agent-runner",
      originSessionId: "co-agent-session",
      claimToken: "co-agent-token",
      leaseMs: 60_000,
    });
  }
  const store = new WorkflowRunStore(
    databasePath,
    queue === undefined
      ? {}
      : { authorityProvider: () => queue.workflowRunAuthority(runId, "co-agent-token") },
  );
  stores.push({ store, ...(queue === undefined ? {} : { queue }) });
  const executor = new ScriptedExecutor().respond("work", { hang: true });
  const engine = new WorkflowEngine({ store, executor });
  const running = engine.run(workflow, {}, { runId });
  await waitUntil(() => executor.requests.length === 1);
  engine.park();
  const parked = await running;
  const attemptId = parked.state.currentAttemptId;
  if (attemptId === undefined) throw new Error("Parked attempt is missing");
  const resourceId = runResourceId(store, parked.runId);
  return {
    databasePath,
    store,
    ...(queue === undefined ? {} : { queue }),
    runId: parked.runId,
    attemptId,
    nodeId: "work",
    revision: () => resourceRevision(store, resourceId),
  };
}

function runResourceId(store: WorkflowRunStore, runId: string): string {
  const row = store.state.connection
    .prepare("SELECT resource_id AS resourceId FROM runs WHERE run_id = ?")
    .get(runId);
  if (typeof row !== "object" || row === null || !("resourceId" in row)) {
    throw new Error(`Run resource is missing: ${runId}`);
  }
  return String(row.resourceId);
}

function resourceRevision(store: WorkflowRunStore, resourceId: string): number {
  const row = store.state.connection
    .prepare("SELECT revision FROM resources WHERE resource_id = ?")
    .get(resourceId);
  if (typeof row !== "object" || row === null || !("revision" in row)) {
    throw new Error(`Resource revision is missing: ${resourceId}`);
  }
  return Number(row.revision);
}

function coAgentEventTypes(store: WorkflowRunStore, runId: string): string[] {
  return (
    store
      .readRun(runId, { includeTrace: true })
      ?.traceEvents?.filter((event) => event.type.startsWith("co_agent_")) ?? []
  ).map((event) => event.type);
}

function coAgentRowCount(store: WorkflowRunStore): number {
  const row = store.state.connection
    .prepare("SELECT COUNT(*) AS count FROM co_agent_attempts")
    .get();
  return typeof row === "object" && row !== null && "count" in row ? Number(row.count) : -1;
}

function insertNodeAttempt(
  store: WorkflowRunStore,
  runId: string,
  attemptId: string,
  nodeId: string,
  attemptNumber: number,
): void {
  const now = Date.now();
  store.state.connection
    .prepare(
      `INSERT INTO node_attempts(
         attempt_id, run_id, node_id, attempt_number, node_type, status,
         started_at, created_at, updated_at, finished_at
       ) VALUES (?, ?, ?, ?, 'agent', 'completed', ?, ?, ?, ?)`,
    )
    .run(attemptId, runId, nodeId, attemptNumber, now, now, now, now);
}

function startLaunch(fixture: ParkedAttempt, attemptId = fixture.attemptId): void {
  fixture.store.beginCoAgentLaunch(fixture.runId, {
    attemptId,
    nodeId: fixture.nodeId,
    terminalName: `co-agent-${attemptId}`,
    orchestratorKey: `pi-workflows-run-${fixture.runId}`,
  });
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 5));

describe("co-agent attempt store", () => {
  it("records the deterministic child session identity with the launch row", async () => {
    const fixture = await parkedAttempt("co-agent-session-identity");
    const { store, runId, attemptId, nodeId } = fixture;
    const root = await makeTempDir("co-agent-child-sessions");
    const identity = coAgentSessionIdentity({ runId, nodeId, attemptId, root });

    const started = store.beginCoAgentLaunch(runId, {
      attemptId,
      nodeId,
      terminalName: "co-agent-session",
      orchestratorKey: `pi-workflows-run-${runId}`,
      sessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
    });
    expect(started).toMatchObject({
      sessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
    });
    expect(started.sessionFile).toBeUndefined();
    expect(coAgentEventTypes(store, runId)).toContain("co_agent_launch_requested");

    const reported = store.recordCoAgentSessionIdentity(runId, {
      attemptId,
      sessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
      sessionFile: path.join(identity.sessionDir, "2026-12-12T10-00-00-000Z_child.jsonl"),
    });
    expect(reported.sessionFile).toBe(
      path.join(identity.sessionDir, "2026-12-12T10-00-00-000Z_child.jsonl"),
    );
    expect(coAgentEventTypes(store, runId)).toContain("co_agent_session");
    // A resume reads the same identity the launch recorded.
    expect(store.findCoAgentAttempt(runId, nodeId)).toMatchObject({
      attemptId,
      sessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
      sessionFile: reported.sessionFile,
    });
  });

  it("reserves one persistent session row per run+sessionKey with claim-checked conflicts", async () => {
    const fixture = await parkedAttempt("co-agent-persistent-session");
    const { store, runId, attemptId, nodeId } = fixture;
    const root = await makeTempDir("co-agent-persistent-root");
    const identity = coAgentPersistentSessionIdentity({ runId, sessionKey: "build", root });
    const sessionFile = path.join(identity.sessionDir, "saved.jsonl");

    expect(store.findCoAgentSession(runId, "build")).toBeUndefined();
    const before = fixture.revision();
    const created = store.ensureCoAgentSession(runId, {
      attemptId,
      nodeId,
      sessionKey: "build",
      piSessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
    });
    expect(created).toMatchObject({
      runId,
      sessionKey: "build",
      nodeId,
      piSessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
    });
    expect(created.piSessionFile).toBeUndefined();
    expect(fixture.revision()).toBe(before + 1);
    expect(coAgentEventTypes(store, runId)).toContain("co_agent_session");
    expect(store.findCoAgentSession(runId, "build")).toEqual(created);

    // Repeating the identical reservation writes nothing; a new file fills the
    // one nullable mapping column.
    expect(
      store.ensureCoAgentSession(runId, {
        attemptId,
        nodeId,
        sessionKey: "build",
        piSessionId: identity.sessionId,
        sessionDir: identity.sessionDir,
      }),
    ).toEqual(created);
    expect(fixture.revision()).toBe(before + 1);
    const withFile = store.ensureCoAgentSession(runId, {
      attemptId,
      nodeId,
      sessionKey: "build",
      piSessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
      piSessionFile: sessionFile,
    });
    expect(withFile.piSessionFile).toBe(sessionFile);
    expect(fixture.revision()).toBe(before + 2);

    // Another node cannot own the same run+sessionKey.
    insertNodeAttempt(store, runId, "other-attempt", "other-node", 2);
    expect(() =>
      store.ensureCoAgentSession(runId, {
        attemptId: "other-attempt",
        nodeId: "other-node",
        sessionKey: "build",
        piSessionId: identity.sessionId,
        sessionDir: identity.sessionDir,
      }),
    ).toThrow(/belongs to node/u);
    expect(() =>
      store.ensureCoAgentSession(runId, {
        attemptId,
        nodeId,
        sessionKey: "build",
        piSessionId: identity.sessionId,
        sessionDir: path.join(root, "elsewhere"),
      }),
    ).toThrow(/records child session id|records session directory/u);
    expect(() =>
      store.ensureCoAgentSession(runId, {
        attemptId,
        nodeId,
        sessionKey: "build",
        piSessionId: identity.sessionId,
        sessionDir: identity.sessionDir,
        piSessionFile: path.join(identity.sessionDir, "other.jsonl"),
      }),
    ).toThrow(/records Pi session file/u);
  });

  it("requires the persistent session row and allows one active attempt per sessionKey", async () => {
    const fixture = await parkedAttempt("co-agent-persistent-launch");
    const { store, runId, attemptId, nodeId } = fixture;
    const root = await makeTempDir("co-agent-persistent-launch-root");
    const identity = coAgentPersistentSessionIdentity({ runId, sessionKey: "build", root });
    const sessionFile = path.join(identity.sessionDir, "saved.jsonl");
    const otherFile = path.join(identity.sessionDir, "other.jsonl");
    const baseLaunch = {
      nodeId,
      terminalName: "co-agent-persistent",
      orchestratorKey: `pi-workflows-run-${runId}`,
    };

    expect(() =>
      store.beginCoAgentLaunch(runId, {
        ...baseLaunch,
        attemptId,
        sessionKey: "build",
        sessionId: identity.sessionId,
        sessionDir: identity.sessionDir,
      }),
    ).toThrow(/requires the recorded persistent session row/u);

    store.ensureCoAgentSession(runId, {
      attemptId,
      nodeId,
      sessionKey: "build",
      piSessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
    });
    const started = store.beginCoAgentLaunch(runId, {
      ...baseLaunch,
      attemptId,
      sessionKey: "build",
      sessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
    });
    expect(started).toMatchObject({
      sessionKey: "build",
      sessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
    });
    expect(started.sessionFile).toBeUndefined();

    const identified = store.recordCoAgentSessionIdentity(runId, {
      attemptId,
      sessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
      sessionFile,
    });
    expect(identified.sessionFile).toBe(sessionFile);
    expect(store.findCoAgentSession(runId, "build")?.piSessionFile).toBe(sessionFile);

    insertNodeAttempt(store, runId, "attempt-2", nodeId, 2);
    expect(() =>
      store.beginCoAgentLaunch(runId, {
        ...baseLaunch,
        attemptId: "attempt-2",
        sessionKey: "build",
        sessionId: identity.sessionId,
        sessionDir: identity.sessionDir,
        sessionFile,
      }),
    ).toThrow(/already has an open attempt/u);

    store.closeCoAgentAttempt(runId, { attemptId });
    const resumed = store.beginCoAgentLaunch(runId, {
      ...baseLaunch,
      attemptId: "attempt-2",
      sessionKey: "build",
      sessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
      sessionFile,
    });
    expect(resumed).toMatchObject({
      attemptId: "attempt-2",
      sessionKey: "build",
      sessionFile,
    });
    expect(() =>
      store.recordCoAgentSessionIdentity(runId, {
        attemptId: "attempt-2",
        sessionId: identity.sessionId,
        sessionDir: identity.sessionDir,
        sessionFile: otherFile,
      }),
    ).toThrow(/already records Pi session file/u);
  });

  it("keeps one child session per attempt and refuses a rebind", async () => {
    const fixture = await parkedAttempt("co-agent-session-rebind");
    const { store, runId, attemptId, nodeId } = fixture;
    const root = await makeTempDir("co-agent-session-rebind-root");
    const identity = coAgentSessionIdentity({ runId, nodeId, attemptId, root });
    const other = coAgentSessionIdentity({
      runId,
      nodeId,
      attemptId: "another-attempt",
      root,
    });
    store.beginCoAgentLaunch(runId, {
      attemptId,
      nodeId,
      terminalName: "co-agent-session",
      orchestratorKey: `pi-workflows-run-${runId}`,
      sessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
    });

    const before = fixture.revision();
    // Repeating the same report (a redelivered identity message) writes nothing.
    store.recordCoAgentSessionIdentity(runId, { attemptId, ...identity });
    expect(fixture.revision()).toBe(before);

    expect(() => store.recordCoAgentSessionIdentity(runId, { attemptId, ...other })).toThrow(
      /already records child session/,
    );
    expect(() =>
      store.recordCoAgentSessionIdentity(runId, {
        attemptId,
        sessionId: identity.sessionId,
        sessionDir: path.join(root, "elsewhere"),
      }),
    ).toThrow(/already records child session directory/);
    // A file outside the recorded directory is never stored.
    expect(() =>
      store.recordCoAgentSessionIdentity(runId, {
        attemptId,
        sessionId: identity.sessionId,
        sessionDir: identity.sessionDir,
        sessionFile: path.join(root, "someone-else", "session.jsonl"),
      }),
    ).toThrow(/outside session dir/);
  });

  it("refuses a session identity for an unsafe directory and a closed attempt", async () => {
    const fixture = await parkedAttempt("co-agent-session-closed");
    const { store, runId, attemptId, nodeId } = fixture;
    const root = await makeTempDir("co-agent-session-closed-root");
    const identity = coAgentSessionIdentity({ runId, nodeId, attemptId, root });
    store.beginCoAgentLaunch(runId, {
      attemptId,
      nodeId,
      terminalName: "co-agent-session",
      orchestratorKey: `pi-workflows-run-${runId}`,
      sessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
    });

    // A relative or escaping directory is refused before any write.
    expect(() =>
      store.recordCoAgentSessionIdentity(runId, {
        attemptId,
        sessionId: identity.sessionId,
        sessionDir: "relative/dir",
      }),
    ).toThrow(/absolute path/);

    store.closeCoAgentAttempt(runId, { attemptId });
    expect(() => store.recordCoAgentSessionIdentity(runId, { attemptId, ...identity })).toThrow(
      /is closed/,
    );
  });

  it("rejects a partially set report column set", async () => {
    const fixture = await parkedAttempt("co-agent-report-check");
    startLaunch(fixture);

    expect(() =>
      fixture.store.state.connection
        .prepare("UPDATE co_agent_attempts SET report_id = 'report-1' WHERE attempt_id = ?")
        .run(fixture.attemptId),
    ).toThrow(/CHECK constraint failed/);
  });

  it("records launch, report, reminder, and close through one claim-checked revision each", async () => {
    const fixture = await parkedAttempt("co-agent-lifecycle");
    const { store, runId, attemptId, nodeId } = fixture;
    const before = fixture.revision();

    const started = store.beginCoAgentLaunch(runId, {
      attemptId,
      nodeId,
      terminalName: "co-agent-hash-slug",
      orchestratorKey: `pi-workflows-run-${runId}`,
    });
    expect(started).toEqual({
      attemptId,
      runId,
      nodeId,
      terminalName: "co-agent-hash-slug",
      orchestratorKey: `pi-workflows-run-${runId}`,
      launchStatus: "launching",
      reminderCount: 0,
      updatedAt: expect.any(Number),
    });
    expect(fixture.revision()).toBe(before + 1);

    const launched = store.completeCoAgentLaunch(runId, {
      attemptId,
      backendId: "backend-1",
      terminalName: "co-agent-returned-name",
      inboxKey: "co-agent-returned-name",
    });
    expect(launched).toMatchObject({
      launchStatus: "launched",
      backendId: "backend-1",
      terminalName: "co-agent-returned-name",
      inboxKey: "co-agent-returned-name",
      spawnedAt: expect.any(Number),
    });
    expect(fixture.revision()).toBe(before + 2);

    const accepted = store.recordCoAgentReport(runId, {
      attemptId,
      reportId: "report-1",
      state: "completed",
      message: "finished the task",
      data: { answer: 42 },
    });
    expect(accepted).toEqual({
      accepted: true,
      report: {
        attemptId,
        reportId: "report-1",
        state: "completed",
        message: "finished the task",
        data: { answer: 42 },
        recordedAt: expect.any(Number),
      },
    });
    expect(fixture.revision()).toBe(before + 3);

    const reminded = store.recordCoAgentReportReminder(runId, {
      attemptId,
      reminderNumber: 1,
      message: "Call workflow_status with a terminal state.",
    });
    expect(reminded).toMatchObject({ reminderCount: 1, lastReminderAt: expect.any(Number) });
    expect(fixture.revision()).toBe(before + 4);

    const closed = store.closeCoAgentAttempt(runId, {
      attemptId,
      error: "worker closed after report",
    });
    expect(closed).toMatchObject({
      launchStatus: "closed",
      error: "worker closed after report",
      reminderCount: 1,
      report: { reportId: "report-1", state: "completed" },
    });
    expect(fixture.revision()).toBe(before + 5);

    expect(coAgentEventTypes(store, runId)).toEqual([
      "co_agent_launch_requested",
      "co_agent_launched",
      "co_agent_report",
      "co_agent_report_reminder",
      "co_agent_closed",
    ]);
    const report = store
      .readRun(runId, { includeTrace: true })
      ?.traceEvents?.find((event) => event.type === "co_agent_report");
    expect(report).toMatchObject({
      scope: "node",
      nodeId,
      attemptId,
      payload: { reportId: "report-1", state: "completed", message: "finished the task" },
    });
  });

  it("treats a redelivered report id as a no-op and keeps the first terminal report", async () => {
    const fixture = await parkedAttempt("co-agent-report-duplicate");
    const { store, runId, attemptId } = fixture;
    startLaunch(fixture);
    const first = store.recordCoAgentReport(runId, {
      attemptId,
      reportId: "report-1",
      state: "completed",
      message: "done",
    });
    expect(first.accepted).toBe(true);
    const revisionAfterFirst = fixture.revision();

    const redelivered = store.recordCoAgentReport(runId, {
      attemptId,
      reportId: "report-1",
      state: "completed",
      message: "done",
    });
    expect(redelivered).toEqual({
      accepted: false,
      reason: "duplicate",
      report: first.accepted ? first.report : undefined,
    });
    expect(fixture.revision()).toBe(revisionAfterFirst);

    const later = store.recordCoAgentReport(runId, {
      attemptId,
      reportId: "report-2",
      state: "failed",
      message: "late failure",
    });
    expect(later).toMatchObject({ accepted: false, reason: "duplicate" });
    expect(later.accepted === false && later.report?.reportId).toBe("report-1");
    expect(fixture.revision()).toBe(revisionAfterFirst);
    expect(
      store
        .readRun(runId, { includeTrace: true })
        ?.traceEvents?.filter((event) => event.type === "co_agent_report"),
    ).toHaveLength(1);
  });

  it("finds the latest non-closed attempt across attempt ids by node attempt order", async () => {
    const fixture = await parkedAttempt("co-agent-latest");
    const { store, runId, attemptId, nodeId } = fixture;
    startLaunch(fixture);

    const secondAttemptId = `${attemptId}-second`;
    insertNodeAttempt(store, runId, secondAttemptId, nodeId, 2);
    startLaunch(fixture, secondAttemptId);
    expect(store.findCoAgentAttempt(runId, nodeId)?.attemptId).toBe(secondAttemptId);

    // Adoption rewrites `updated_at` on the older attempt; attempt order must still win.
    await tick();
    const adopted = store.markCoAgentAdopted(runId, { attemptId, backendId: "backend-1" });
    expect(adopted.launchStatus).toBe("adopted");
    expect(store.findCoAgentAttempt(runId, nodeId)?.attemptId).toBe(secondAttemptId);

    store.closeCoAgentAttempt(runId, { attemptId: secondAttemptId });
    expect(store.findCoAgentAttempt(runId, nodeId)?.attemptId).toBe(attemptId);

    store.closeCoAgentAttempt(runId, { attemptId });
    expect(store.findCoAgentAttempt(runId, nodeId)).toBeUndefined();
    expect(store.findCoAgentAttempt(runId, "other-node")).toBeUndefined();
  });

  it("lists every non-closed attempt of a run for the terminal inbox decision", async () => {
    const fixture = await parkedAttempt("co-agent-open-rows");
    const { store, runId, attemptId, nodeId } = fixture;
    startLaunch(fixture);
    insertNodeAttempt(store, runId, `${attemptId}-second`, nodeId, 2);
    startLaunch(fixture, `${attemptId}-second`);

    expect(store.findOpenCoAgentAttempts(runId).map((row) => row.attemptId)).toEqual([
      `${attemptId}-second`,
      attemptId,
    ]);

    store.closeCoAgentAttempt(runId, { attemptId: `${attemptId}-second` });
    expect(store.findOpenCoAgentAttempts(runId).map((row) => row.attemptId)).toEqual([attemptId]);
    expect(store.findOpenCoAgentAttempts("another-run")).toEqual([]);

    store.closeCoAgentAttempt(runId, { attemptId });
    expect(store.findOpenCoAgentAttempts(runId)).toEqual([]);
  });

  it("accepts a relaunch result only after an idempotent-recovery ambiguity", async () => {
    const fixture = await parkedAttempt("co-agent-relaunch");
    const { store, runId, attemptId } = fixture;
    startLaunch(fixture);

    // A launch result cannot overwrite a recorded identity.
    store.completeCoAgentLaunch(runId, {
      attemptId,
      backendId: "backend-1",
      terminalName: "co-agent-first",
    });
    expect(() =>
      store.completeCoAgentLaunch(runId, {
        attemptId,
        backendId: "backend-2",
        terminalName: "co-agent-second",
      }),
    ).toThrow("cannot complete from launched");

    // A relaunch flag never fits a row that recorded no vanished identity.
    expect(() =>
      store.completeCoAgentLaunch(runId, {
        attemptId,
        backendId: "backend-2",
        terminalName: "co-agent-second",
        relaunch: true,
      }),
    ).toThrow("cannot complete from launched");

    store.markCoAgentAmbiguous(runId, { attemptId, error: "worker vanished" });
    expect(() =>
      store.completeCoAgentLaunch(runId, {
        attemptId,
        backendId: "backend-2",
        terminalName: "co-agent-second",
      }),
    ).toThrow("a relaunch must be requested explicitly");
    const relaunched = store.completeCoAgentLaunch(runId, {
      attemptId,
      backendId: "backend-2",
      terminalName: "co-agent-second",
      inboxKey: "co-agent-second",
      relaunch: true,
    });
    expect(relaunched).toMatchObject({
      launchStatus: "launched",
      backendId: "backend-2",
      terminalName: "co-agent-second",
      inboxKey: "co-agent-second",
    });
    expect(relaunched.error).toBeUndefined();
    const relaunchEvent = store
      .readRun(runId, { includeTrace: true })
      ?.traceEvents?.filter((event) => event.type === "co_agent_launched")
      .at(-1);
    expect(relaunchEvent?.payload).toMatchObject({ adopted: false, relaunched: true });
  });

  it("cascades the co-agent row with its node attempt and its run", async () => {
    const fixture = await parkedAttempt("co-agent-cascade");
    const { store, runId, attemptId, nodeId } = fixture;
    startLaunch(fixture);
    expect(coAgentRowCount(store)).toBe(1);

    store.state.connection.prepare("DELETE FROM node_attempts WHERE attempt_id = ?").run(attemptId);
    expect(coAgentRowCount(store)).toBe(0);

    insertNodeAttempt(store, runId, `${attemptId}-second`, nodeId, 2);
    startLaunch(fixture, `${attemptId}-second`);
    store.state.connection.prepare("DELETE FROM runs WHERE run_id = ?").run(runId);
    expect(coAgentRowCount(store)).toBe(0);
  });

  it("rejects co-agent writes from a lost run claim", async () => {
    const fixture = await parkedAttempt("co-agent-claim", { claimed: true });
    const stale = new WorkflowRunStore(fixture.databasePath, {
      authorityProvider: () => undefined,
    });
    stores.push({ store: stale });
    expect(() =>
      stale.beginCoAgentLaunch(fixture.runId, {
        attemptId: fixture.attemptId,
        nodeId: fixture.nodeId,
        terminalName: "co-agent-stale",
        orchestratorKey: "orchestrator",
      }),
    ).toThrow(ClaimLostError);
    expect(coAgentRowCount(fixture.store)).toBe(0);

    const started = fixture.store.beginCoAgentLaunch(fixture.runId, {
      attemptId: fixture.attemptId,
      nodeId: fixture.nodeId,
      terminalName: "co-agent-owned",
      orchestratorKey: "orchestrator",
    });
    expect(started.launchStatus).toBe("launching");

    const wrongToken = new WorkflowRunStore(fixture.databasePath, {
      authorityProvider: () => fixture.queue?.workflowRunAuthority(fixture.runId, "another-token"),
    });
    stores.push({ store: wrongToken });
    expect(() =>
      wrongToken.completeCoAgentLaunch(fixture.runId, {
        attemptId: fixture.attemptId,
        backendId: "backend-1",
        terminalName: "co-agent-owned",
      }),
    ).toThrow(ClaimLostError);
  });

  it("records and exposes an ambiguous launch outcome", async () => {
    const fixture = await parkedAttempt("co-agent-ambiguous");
    const { store, runId, attemptId, nodeId } = fixture;
    startLaunch(fixture);

    const ambiguous = store.markCoAgentAmbiguous(runId, {
      attemptId,
      error: "backend did not confirm the spawn",
    });
    expect(ambiguous).toMatchObject({
      launchStatus: "ambiguous",
      error: "backend did not confirm the spawn",
    });
    const found = store.findCoAgentAttempt(runId, nodeId);
    expect(found).toMatchObject({
      attemptId,
      launchStatus: "ambiguous",
      error: "backend did not confirm the spawn",
    });
    expect(coAgentEventTypes(store, runId)).toContain("co_agent_ambiguous");

    const revision = fixture.revision();
    expect(
      store.markCoAgentAmbiguous(runId, { attemptId, error: "backend did not confirm the spawn" }),
    ).toEqual(ambiguous);
    expect(fixture.revision()).toBe(revision);
    expect(() => store.markCoAgentAmbiguous(runId, { attemptId, error: "   " })).toThrow(
      "error must be a non-empty string",
    );

    // A report from an ambiguous attempt is still evidence, so it is stored without clearing status.
    expect(
      store.recordCoAgentReport(runId, {
        attemptId,
        reportId: "report-ambiguous",
        state: "completed",
        message: "worker finished",
      }),
    ).toMatchObject({ accepted: true, report: { reportId: "report-ambiguous" } });
    expect(store.findCoAgentAttempt(runId, nodeId)?.launchStatus).toBe("ambiguous");

    store.closeCoAgentAttempt(runId, { attemptId });
    expect(() => store.markCoAgentAmbiguous(runId, { attemptId, error: "late" })).toThrow(
      "Co-agent attempt is closed",
    );
  });

  it("relaunches one worker through the real store after an idempotent recovery", async () => {
    const fixture = await parkedAttempt("co-agent-runtime-relaunch");
    const { store, runId, attemptId, nodeId } = fixture;
    const orchestratorKey = coAgentOrchestratorKey(runId);
    const hash = coAgentSpawnHash({ runId, nodeId, attemptId });
    // The deterministic spawn name the relaunch must reuse for this attempt.
    const logicalName = `${hash}-work`;
    const terminalName = `co-agent-${logicalName}`.slice(0, 32);
    const inbox = await createTestInboxStore("co-agent-relaunch-inbox");
    await inbox.ensureInbox(orchestratorKey);
    await inbox.send(orchestratorKey, {
      from: terminalName,
      fromKey: terminalName,
      type: "report",
      body: JSON.stringify({
        schema: CO_AGENT_REPORT_SCHEMA,
        state: "completed",
        message: "recovered after relaunch",
      }),
      taskId: terminalName,
    });
    store.beginCoAgentLaunch(runId, {
      attemptId,
      nodeId,
      terminalName: logicalName,
      orchestratorKey,
    });
    // The recorded identity is gone: the backend no longer knows it.
    store.completeCoAgentLaunch(runId, {
      attemptId,
      backendId: "backend-gone",
      terminalName,
      inboxKey: terminalName,
    });

    const spawns: string[] = [];
    const client: CoAgentClient = {
      spawn: async (params) => {
        spawns.push(params.name);
        return resultOk({
          backendId: "backend-new",
          terminalName,
          inboxKey: terminalName,
          status: "running" as const,
        });
      },
      message: async () => resultOk("inbox" as const),
      wait: async () => {
        throw new Error("a relaunched attempt must not need a wait slice here");
      },
      close: async (backendId) =>
        resultOk({ identity: { backendId, status: "killed" as const }, content: undefined }),
      interrupt: async () => resultOk(undefined),
      getTerminal: async () => ({ ok: false, error: "terminal not found" }),
      list: async () => resultOk([]),
      listChildren: async () => resultOk([]),
      ensureInbox: async (key) => {
        await inbox.ensureInbox(key);
        return resultOk({ key });
      },
      receive: async (key) => resultOk(await inbox.drain(key)),
      ack: async (key, ids) => {
        await inbox.ack(key, ids);
        return resultOk(undefined);
      },
      purgeInbox: async (key) => {
        await inbox.purge(key);
        return resultOk(undefined);
      },
      resolveStateRoot: async () => inbox.rootDir,
      resolveBackend: () => "herdr",
    };

    const output = await runCoAgentNode(
      coAgent({
        role: "settler",
        prompt: () => "settle it",
        projectCwd: await makeTempDir("co-agent-store-project"),
        reportData: "none",
        recovery: "idempotent",
      }),
      {
        input: null,
        outputs: {},
        results: {},
        state: { runId, status: "running" } as WorkflowNodeContext["state"],
        signal: new AbortController().signal,
      },
      runId,
      nodeId,
      attemptId,
      new AbortController().signal,
      async () => undefined,
      { store, client, waitSliceMs: 5 },
    );

    expect(output).toMatchObject({
      schema: CO_AGENT_RESULT_SCHEMA,
      state: "completed",
      message: "recovered after relaunch",
      worker: { backendId: "backend-new", terminalName },
    });
    expect(spawns).toEqual([logicalName]);
    expect(coAgentEventTypes(store, runId)).toEqual([
      "co_agent_launch_requested",
      "co_agent_launched",
      "co_agent_ambiguous",
      "co_agent_launched",
      "co_agent_report",
      "co_agent_closed",
    ]);
    expect(store.findOpenCoAgentAttempts(runId)).toEqual([]);
    expect(coAgentInboxKeyOf({ address: "backend-new", name: terminalName })).toBe(terminalName);
  });

  it("rejects a relaunch flag on an attempt that never recorded a worker", async () => {
    const fixture = await parkedAttempt("co-agent-relaunch-never-launched");
    const { store, runId, attemptId } = fixture;
    startLaunch(fixture);

    expect(() =>
      store.completeCoAgentLaunch(runId, {
        attemptId,
        backendId: "backend-1",
        terminalName: "co-agent-first",
        relaunch: true,
      }),
    ).toThrow("has no vanished identity to relaunch");
    expect(store.findOpenCoAgentAttempts(runId)[0]?.launchStatus).toBe("launching");
  });

  it("adopts an earlier attempt's live worker through the real store", async () => {
    const fixture = await parkedAttempt("co-agent-runtime-cross-attempt");
    const { store, runId, attemptId, nodeId } = fixture;
    const orchestratorKey = coAgentOrchestratorKey(runId);
    // A second attempt of the same node: the current one, with no worker of its own.
    const currentAttemptId = `${attemptId}-second`;
    insertNodeAttempt(store, runId, currentAttemptId, nodeId, 2);
    const hash = coAgentSpawnHash({ runId, nodeId, attemptId });
    const logicalName = `${hash}-work`;
    const terminalName = `co-agent-${logicalName}`.slice(0, 32);
    const inbox = await createTestInboxStore("co-agent-cross-attempt-inbox");
    await inbox.ensureInbox(orchestratorKey);
    await inbox.send(orchestratorKey, {
      from: terminalName,
      fromKey: terminalName,
      type: "report",
      body: JSON.stringify({
        schema: CO_AGENT_REPORT_SCHEMA,
        state: "completed",
        message: "earlier worker finished",
      }),
      taskId: terminalName,
    });
    store.beginCoAgentLaunch(runId, {
      attemptId,
      nodeId,
      terminalName: logicalName,
      orchestratorKey,
    });
    store.completeCoAgentLaunch(runId, {
      attemptId,
      backendId: "backend-live",
      terminalName,
      inboxKey: terminalName,
    });

    const client: CoAgentClient = {
      spawn: async () => {
        throw new Error("an adopted worker must never be respawned");
      },
      message: async () => resultOk("inbox" as const),
      wait: async () => {
        throw new Error("an adopted live worker is drained before it is waited for");
      },
      close: async (backendId) =>
        resultOk({ identity: { backendId, status: "killed" as const }, content: undefined }),
      interrupt: async () => resultOk(undefined),
      getTerminal: async () =>
        resultOk({ address: "backend-live", name: terminalName, state: "live" as const }),
      list: async () => resultOk([]),
      listChildren: async () => resultOk([]),
      ensureInbox: async (key) => {
        await inbox.ensureInbox(key);
        return resultOk({ key });
      },
      receive: async (key) => resultOk(await inbox.drain(key)),
      ack: async (key, ids) => {
        await inbox.ack(key, ids);
        return resultOk(undefined);
      },
      purgeInbox: async (key) => {
        await inbox.purge(key);
        return resultOk(undefined);
      },
      resolveStateRoot: async () => inbox.rootDir,
      resolveBackend: () => "herdr",
    };

    const output = await runCoAgentNode(
      coAgent({
        role: "settler",
        prompt: () => "settle it",
        projectCwd: await makeTempDir("co-agent-store-launch"),
        reportData: "none",
      }),
      {
        input: null,
        outputs: {},
        results: {},
        state: { runId, status: "running" } as WorkflowNodeContext["state"],
        signal: new AbortController().signal,
      },
      runId,
      nodeId,
      currentAttemptId,
      new AbortController().signal,
      async () => undefined,
      { store, client, waitSliceMs: 5 },
    );

    expect(output).toMatchObject({
      schema: CO_AGENT_RESULT_SCHEMA,
      state: "completed",
      message: "earlier worker finished",
      worker: { backendId: "backend-live", terminalName },
    });
    // The report, the adoption, and the close all belong to the earlier attempt;
    // the current attempt only records the result.
    const adopted = store.findOpenCoAgentAttempts(runId);
    expect(adopted).toEqual([]);
    const events = coAgentEventTypes(store, runId);
    expect(events).toEqual([
      "co_agent_launch_requested",
      "co_agent_launched",
      "co_agent_launched",
      "co_agent_report",
      "co_agent_closed",
    ]);
    const reportEvent = (store.readRun(runId, { includeTrace: true })?.traceEvents ?? []).find(
      (event) => event.type === "co_agent_report",
    );
    expect(reportEvent?.attemptId).toBe(attemptId);
  });

  it("settles reports that arrive after close instead of throwing", async () => {
    const fixture = await parkedAttempt("co-agent-closed-report");
    const { store, runId, attemptId } = fixture;
    startLaunch(fixture);
    store.closeCoAgentAttempt(runId, { attemptId });
    const revision = fixture.revision();

    expect(
      store.recordCoAgentReport(runId, {
        attemptId,
        reportId: "report-late",
        state: "completed",
        message: "late report",
      }),
    ).toEqual({ accepted: false, reason: "closed" });
    expect(fixture.revision()).toBe(revision);
    expect(coAgentEventTypes(store, runId).filter((type) => type === "co_agent_report")).toEqual(
      [],
    );
  });

  it("returns the accepted report when the same report redelivers after close", async () => {
    const fixture = await parkedAttempt("co-agent-closed-redelivery");
    const { store, runId, attemptId } = fixture;
    startLaunch(fixture);
    const accepted = store.recordCoAgentReport(runId, {
      attemptId,
      reportId: "report-1",
      state: "completed",
      message: "done",
    });
    store.closeCoAgentAttempt(runId, { attemptId });
    const revision = fixture.revision();

    expect(
      store.recordCoAgentReport(runId, {
        attemptId,
        reportId: "report-1",
        state: "completed",
        message: "done",
      }),
    ).toMatchObject({ accepted: false, reason: "duplicate" });
    expect(fixture.revision()).toBe(revision);
    expect(accepted.accepted).toBe(true);
  });

  it("bounds the report id, message, and data at the store boundary", async () => {
    const fixture = await parkedAttempt("co-agent-report-bounds");
    const { store, runId, attemptId } = fixture;
    startLaunch(fixture);
    const revision = fixture.revision();

    expect(() =>
      store.recordCoAgentReport(runId, {
        attemptId,
        reportId: "r".repeat(201),
        state: "completed",
        message: "done",
      }),
    ).toThrow("report id must be 1 to 200 characters");
    expect(() =>
      store.recordCoAgentReport(runId, {
        attemptId,
        reportId: "report\u0000",
        state: "completed",
        message: "done",
      }),
    ).toThrow("report id must not contain control characters");
    expect(() =>
      store.recordCoAgentReport(runId, {
        attemptId,
        reportId: "report-1",
        state: "completed",
        message: "m".repeat(4 * 1024 + 1),
      }),
    ).toThrow("report message must be at most 4096 bytes");
    expect(() =>
      store.recordCoAgentReport(runId, {
        attemptId,
        reportId: "report-1",
        state: "completed",
        message: "done",
        data: { text: "d".repeat(64 * 1024) },
      }),
    ).toThrow("report data must be at most 65536 bytes");
    expect(fixture.revision()).toBe(revision);
    expect(store.findCoAgentAttempt(fixture.runId, fixture.nodeId)?.report).toBeUndefined();
  });

  it("rejects invalid transitions and keeps close idempotent", async () => {
    const fixture = await parkedAttempt("co-agent-guards");
    const { store, runId, attemptId, nodeId } = fixture;
    expect(() =>
      store.beginCoAgentLaunch(runId, {
        attemptId: "missing-attempt",
        nodeId,
        terminalName: "co-agent-missing",
        orchestratorKey: "orchestrator",
      }),
    ).toThrow("no node attempt row");
    expect(() =>
      store.beginCoAgentLaunch(runId, {
        attemptId,
        nodeId: "other-node",
        terminalName: "co-agent-mismatch",
        orchestratorKey: "orchestrator",
      }),
    ).toThrow("does not belong to");
    expect(() =>
      store.beginCoAgentLaunch("other-run", {
        attemptId,
        nodeId,
        terminalName: "co-agent-mismatch",
        orchestratorKey: "orchestrator",
      }),
    ).toThrow("does not belong to");
    expect(() =>
      store.completeCoAgentLaunch(runId, {
        attemptId,
        backendId: "backend-1",
        terminalName: "co-agent-name",
      }),
    ).toThrow("Co-agent attempt is missing");

    startLaunch(fixture);
    expect(() => startLaunch(fixture)).toThrow("already recorded a launch");
    expect(() => store.markCoAgentAdopted(runId, { attemptId })).toThrow("requires a backend id");
    expect(() =>
      store.recordCoAgentReport(runId, {
        attemptId,
        reportId: "report-1",
        state: "unknown" as never,
        message: "done",
      }),
    ).toThrow("report state is invalid");
    expect(() =>
      store.recordCoAgentReport(runId, {
        attemptId,
        reportId: "report-1",
        state: "completed",
        message: "   ",
      }),
    ).toThrow("report message must be a non-empty string");
    expect(() =>
      store.recordCoAgentReportReminder(runId, { attemptId, reminderNumber: 2, message: "remind" }),
    ).toThrow("does not follow 0");
    expect(() =>
      store.recordCoAgentReportReminder(runId, { attemptId, reminderNumber: 0, message: "remind" }),
    ).toThrow("positive integer");

    store.completeCoAgentLaunch(runId, {
      attemptId,
      backendId: "backend-1",
      terminalName: "co-agent-returned",
    });
    expect(() =>
      store.completeCoAgentLaunch(runId, {
        attemptId,
        backendId: "backend-2",
        terminalName: "co-agent-returned",
      }),
    ).toThrow("cannot complete from launched");

    const adopted = store.markCoAgentAdopted(runId, { attemptId });
    expect(adopted.launchStatus).toBe("adopted");
    const revisionAfterAdoption = fixture.revision();
    expect(store.markCoAgentAdopted(runId, { attemptId })).toEqual(adopted);
    expect(fixture.revision()).toBe(revisionAfterAdoption);

    const closed = store.closeCoAgentAttempt(runId, { attemptId });
    expect(closed.launchStatus).toBe("closed");
    const revisionAfterClose = fixture.revision();
    expect(store.closeCoAgentAttempt(runId, { attemptId })).toEqual(closed);
    expect(fixture.revision()).toBe(revisionAfterClose);
    expect(() => store.markCoAgentAdopted(runId, { attemptId })).toThrow(
      "Co-agent attempt is closed",
    );
    expect(() =>
      store.recordCoAgentReportReminder(runId, { attemptId, reminderNumber: 1, message: "remind" }),
    ).toThrow("Co-agent attempt is closed");
  });

  it("scopes every co-agent operation to the run that owns the row", async () => {
    const projectPath = await makeTempDir("co-agent-run-scope-project");
    const databasePath = path.join(await makeTempDir("co-agent-run-scope-state"), "state.sqlite");
    const queue = new WorkflowRunQueueStore(databasePath, { projectPath });
    const tokens = new Map([
      ["co-agent-scope-a", "token-a"],
      ["co-agent-scope-b", "token-b"],
    ]);
    for (const [runId, claimToken] of tokens) {
      claimTestRun(queue, {
        runId,
        workflowName: workflow.name,
        workflowSourceRef: "builtin:echo",
        workflowSource: { kind: "builtin", id: "echo", revision: "test" },
        definitionDigest,
        definitionSnapshot: snapshot,
        input: {},
        launchOptions: {},
        runnerId: "co-agent-runner",
        originSessionId: `co-agent-session-${runId}`,
        claimToken,
        leaseMs: 60_000,
      });
    }
    const store = new WorkflowRunStore(databasePath, {
      authorityProvider: (runId) => {
        const token = tokens.get(runId);
        return token === undefined ? undefined : queue.workflowRunAuthority(runId, token);
      },
    });
    stores.push({ store, queue });

    const [runA, runB] = [...tokens.keys()] as [string, string];
    const attemptA = "co-agent-scope-attempt-a";
    const attemptB = "co-agent-scope-attempt-b";
    insertNodeAttempt(store, runA, attemptA, "work", 1);
    insertNodeAttempt(store, runB, attemptB, "work", 1);
    store.beginCoAgentLaunch(runA, {
      attemptId: attemptA,
      nodeId: "work",
      terminalName: "co-agent-scope-a",
      orchestratorKey: `pi-workflows-run-${runA}`,
    });
    store.beginCoAgentLaunch(runB, {
      attemptId: attemptB,
      nodeId: "work",
      terminalName: "co-agent-scope-b",
      orchestratorKey: `pi-workflows-run-${runB}`,
    });

    const outsideRun = `does not belong to run ${runA}`;
    expect(() =>
      store.beginCoAgentLaunch(runA, {
        attemptId: attemptB,
        nodeId: "work",
        terminalName: "co-agent-scope-b",
        orchestratorKey: `pi-workflows-run-${runB}`,
      }),
    ).toThrow(`does not belong to ${runA}/work`);
    expect(() =>
      store.completeCoAgentLaunch(runA, {
        attemptId: attemptB,
        backendId: "backend-b",
        terminalName: "co-agent-scope-b",
      }),
    ).toThrow(outsideRun);
    expect(() =>
      store.markCoAgentAdopted(runA, { attemptId: attemptB, backendId: "backend-b" }),
    ).toThrow(outsideRun);
    expect(() =>
      store.markCoAgentAmbiguous(runA, { attemptId: attemptB, error: "ambiguous" }),
    ).toThrow(outsideRun);
    expect(() =>
      store.recordCoAgentReport(runA, {
        attemptId: attemptB,
        reportId: "report-b",
        state: "completed",
        message: "written by another run",
      }),
    ).toThrow(outsideRun);
    expect(() =>
      store.recordCoAgentReportReminder(runA, {
        attemptId: attemptB,
        reminderNumber: 1,
        message: "written by another run",
      }),
    ).toThrow(outsideRun);
    expect(() => store.closeCoAgentAttempt(runA, { attemptId: attemptB })).toThrow(outsideRun);

    expect(store.findCoAgentAttempt(runA, "work")?.launchStatus).toBe("launching");
    const untouched = store.findCoAgentAttempt(runB, "work");
    expect(untouched).toMatchObject({
      attemptId: attemptB,
      launchStatus: "launching",
      reminderCount: 0,
    });
    expect(untouched?.backendId).toBeUndefined();
    expect(untouched?.report).toBeUndefined();
  });
});
