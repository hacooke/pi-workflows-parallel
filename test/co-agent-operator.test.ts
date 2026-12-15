import { createHash } from "node:crypto";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CO_AGENT_ATTEMPT_LIST_SCHEMA,
  CO_AGENT_CLOSE_RECEIPT_SCHEMA,
  coAgentAttemptList,
  coAgentAttemptSummary,
  coAgentCloseRefusal,
  coAgentPurgeUnblocked,
  isCoAgentAttemptList,
  isCoAgentCloseReceipt,
  type CoAgentAttemptRowInput,
} from "../src/state/co-agent.js";
import { canonicalJson } from "../src/state/json.js";
import {
  coAgentPersistentSessionIdentity,
  coAgentSessionIdentity,
} from "../src/workflows/co-agent/session.js";
import { compileWorkflowDefinition } from "../src/workflows/composition.js";
import { agent, compute, defineWorkflow } from "../src/workflows/definition.js";
import { WorkflowEngine } from "../src/workflows/engine.js";
import { WorkflowRunQueueStore } from "../src/workflows/queue.js";
import {
  coAgentAttemptRowInput,
  createDefinitionSnapshot,
  WorkflowRunStore,
} from "../src/workflows/store.js";
import { makeTempDir, ScriptedExecutor, waitUntil } from "./helpers.js";
import { claimTestRun } from "./queue-helpers.js";

const doneWorkflow = defineWorkflow({
  name: "co-agent-operator",
  startAt: "work",
  nodes: { work: compute({ run: () => ({ ok: true }) }) },
  edges: [],
});

const hangingWorkflow = defineWorkflow({
  name: "co-agent-operator-claimed",
  startAt: "work",
  nodes: { work: agent({ prompt: () => "work" }) },
  edges: [],
});

const hangingSnapshot = createDefinitionSnapshot(compileWorkflowDefinition(hangingWorkflow));
const hangingDigest = createHash("sha256").update(canonicalJson(hangingSnapshot)).digest("hex");

const stores: Array<{ store: WorkflowRunStore; queue?: WorkflowRunQueueStore }> = [];

afterEach(() => {
  for (const entry of stores.splice(0)) {
    entry.store.close();
    entry.queue?.close();
  }
});

/** A run that already reached its terminal status, so its lease carries no owner. */
async function terminalRun(prefix: string): Promise<{ store: WorkflowRunStore; runId: string }> {
  const databasePath = path.join(await makeTempDir(prefix), "state.sqlite");
  const store = new WorkflowRunStore(databasePath);
  stores.push({ store });
  const engine = new WorkflowEngine({ store, executor: new ScriptedExecutor() });
  const { runId } = await engine.run(doneWorkflow, {});
  return { store, runId };
}

/** A parked run that still holds its claim, with the node attempt the engine created. */
async function claimedRun(
  prefix: string,
): Promise<{ store: WorkflowRunStore; runId: string; attemptId: string }> {
  const projectPath = await makeTempDir(`${prefix}-project`);
  const databasePath = path.join(await makeTempDir(`${prefix}-state`), "state.sqlite");
  const runId = `${prefix}-run`;
  const queue = new WorkflowRunQueueStore(databasePath, { projectPath });
  claimTestRun(queue, {
    runId,
    workflowName: hangingWorkflow.name,
    workflowSourceRef: "builtin:echo",
    workflowSource: { kind: "builtin", id: "echo", revision: "test" },
    definitionDigest: hangingDigest,
    definitionSnapshot: hangingSnapshot,
    input: {},
    launchOptions: {},
    runnerId: "operator-runner",
    originSessionId: "operator-session",
    claimToken: "operator-token",
    leaseMs: 60_000,
  });
  const store = new WorkflowRunStore(databasePath, {
    authorityProvider: () => queue.workflowRunAuthority(runId, "operator-token"),
  });
  stores.push({ store, queue });
  const executor = new ScriptedExecutor().respond("work", { hang: true });
  const engine = new WorkflowEngine({ store, executor });
  const running = engine.run(hangingWorkflow, {}, { runId });
  await waitUntil(() => executor.requests.length === 1);
  engine.park();
  const parked = await running;
  const attemptId = parked.state.currentAttemptId;
  if (attemptId === undefined) throw new Error("Parked attempt is missing");
  return { store, runId, attemptId };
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
       ) VALUES (?, ?, ?, ?, 'co-agent', 'completed', ?, ?, ?, ?)`,
    )
    .run(attemptId, runId, nodeId, attemptNumber, now, now, now, now);
}

/** Records a confirmed worker for a fabricated attempt row. */
function launchAttempt(
  store: WorkflowRunStore,
  runId: string,
  attemptId: string,
  nodeId: string,
  backendId: string,
): void {
  store.beginCoAgentLaunch(runId, {
    attemptId,
    nodeId,
    terminalName: `co-agent-${attemptId}`,
    orchestratorKey: `pi-workflows-run-${runId}`,
  });
  store.completeCoAgentLaunch(runId, {
    attemptId,
    backendId,
    terminalName: `co-agent-${attemptId}`,
    inboxKey: `co-agent-${attemptId}`,
  });
}

/** Durable-fact projection for the operator receipt, read through the shared mapper. */
function summaryInputs(
  store: WorkflowRunStore,
  runId: string,
  options: { openOnly?: boolean } = {},
): CoAgentAttemptRowInput[] {
  return store
    .listCoAgentAttempts(runId, options)
    .map((attempt) => coAgentAttemptRowInput(attempt));
}

describe("co-agent operator store surface", () => {
  it("lists retained and ambiguous attempts newest first", async () => {
    const { store, runId } = await terminalRun("co-agent-operator-list");
    insertNodeAttempt(store, runId, "attempt-1", "fixer", 1);
    launchAttempt(store, runId, "attempt-1", "fixer", "backend-1");
    insertNodeAttempt(store, runId, "attempt-2", "fixer", 2);
    store.beginCoAgentLaunch(runId, {
      attemptId: "attempt-2",
      nodeId: "fixer",
      terminalName: "co-agent-attempt-2",
      orchestratorKey: `pi-workflows-run-${runId}`,
    });
    store.markCoAgentAmbiguous(runId, { attemptId: "attempt-2", error: "two matching terminals" });

    const rows = store.listCoAgentAttempts(runId);
    expect(rows.map((row) => row.attemptId)).toEqual(["attempt-2", "attempt-1"]);

    const receipt = coAgentAttemptList({
      runId,
      runStatus: "completed",
      attempts: summaryInputs(store, runId),
    });
    expect(receipt).toMatchObject({
      schema: CO_AGENT_ATTEMPT_LIST_SCHEMA,
      runId,
      runStatus: "completed",
      openAttemptCount: 2,
      purgeUnblocked: false,
    });
    expect(receipt.attempts.map((attempt) => attempt.attemptId)).toEqual([
      "attempt-2",
      "attempt-1",
    ]);
    expect(receipt.attempts[0]).toMatchObject({
      launchStatus: "ambiguous",
      retained: false,
      ambiguous: true,
      closable: true,
      closeRefusal: null,
      error: "two matching terminals",
      backendId: null,
      reportState: null,
      reminderCount: 0,
      closed: false,
    });
    expect(receipt.attempts[1]).toMatchObject({
      launchStatus: "launched",
      retained: true,
      ambiguous: false,
      terminalName: "co-agent-attempt-1",
      backendId: "backend-1",
      closable: true,
    });
    expect(isCoAgentAttemptList(receipt, runId)).toBe(true);
  });

  it("exposes the child Pi session identity through the operator list", async () => {
    const { store, runId } = await terminalRun("co-agent-operator-session");
    insertNodeAttempt(store, runId, "attempt-1", "fixer", 1);
    launchAttempt(store, runId, "attempt-1", "fixer", "backend-1");
    insertNodeAttempt(store, runId, "attempt-2", "fixer", 2);
    store.beginCoAgentLaunch(runId, {
      attemptId: "attempt-2",
      nodeId: "fixer",
      terminalName: "co-agent-attempt-2",
      orchestratorKey: `pi-workflows-run-${runId}`,
    });
    store.markCoAgentAmbiguous(runId, { attemptId: "attempt-2", error: "two matching terminals" });

    // Before any identity is recorded, the receipt states the absence instead
    // of guessing a session.
    const empty = coAgentAttemptList({
      runId,
      runStatus: "completed",
      attempts: summaryInputs(store, runId),
    });
    expect(empty.attempts[0]).toMatchObject({
      sessionId: null,
      sessionDir: null,
      sessionFile: null,
    });
    expect(isCoAgentAttemptList(empty, runId)).toBe(true);

    const root = await makeTempDir("co-agent-operator-sessions");
    const identity = coAgentSessionIdentity({
      runId,
      nodeId: "fixer",
      attemptId: "attempt-1",
      root,
    });
    const sessionFile = path.join(identity.sessionDir, "2026-12-12T10-00-00-000Z_child.jsonl");
    store.recordCoAgentSessionIdentity(runId, {
      attemptId: "attempt-1",
      ...identity,
      sessionFile,
    });

    const receipt = coAgentAttemptList({
      runId,
      runStatus: "completed",
      attempts: summaryInputs(store, runId),
    });
    expect(receipt.attempts[1]).toMatchObject({
      attemptId: "attempt-1",
      sessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
      sessionFile,
    });
    expect(isCoAgentAttemptList(receipt, runId)).toBe(true);
    // The client refuses a receipt whose session field is not the stored shape.
    expect(
      isCoAgentAttemptList({
        ...receipt,
        attempts: [{ ...receipt.attempts[0], sessionId: 7 }],
      }),
    ).toBe(false);
  });

  it("exposes a persistent session key and resume command through the operator list", async () => {
    const { store, runId } = await terminalRun("co-agent-operator-persistent");
    insertNodeAttempt(store, runId, "attempt-1", "fixer", 1);
    const root = await makeTempDir("co-agent-operator-persistent-sessions");
    const identity = coAgentPersistentSessionIdentity({ runId, sessionKey: "fixer", root });
    const sessionFile = path.join(identity.sessionDir, "saved.jsonl");
    store.ensureCoAgentSession(runId, {
      attemptId: "attempt-1",
      nodeId: "fixer",
      sessionKey: "fixer",
      piSessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
    });
    store.beginCoAgentLaunch(runId, {
      attemptId: "attempt-1",
      nodeId: "fixer",
      terminalName: "co-agent-attempt-1",
      orchestratorKey: `pi-workflows-run-${runId}`,
      sessionKey: "fixer",
      sessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
    });
    store.completeCoAgentLaunch(runId, {
      attemptId: "attempt-1",
      backendId: "backend-1",
      terminalName: "co-agent-attempt-1",
      inboxKey: "co-agent-attempt-1",
    });
    store.recordCoAgentSessionIdentity(runId, {
      attemptId: "attempt-1",
      sessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
      sessionFile,
    });
    const receipt = coAgentAttemptList({
      runId,
      runStatus: "completed",
      attempts: summaryInputs(store, runId),
    });
    expect(receipt.attempts[0]).toMatchObject({
      sessionKey: "fixer",
      sessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
      sessionFile,
      sessionResumeCommand: `pi --session ${sessionFile}`,
    });
    expect(isCoAgentAttemptList(receipt, runId)).toBe(true);
  });

  it("closes a retained attempt and unblocks the open-attempt query", async () => {
    const { store, runId } = await terminalRun("co-agent-operator-close");
    insertNodeAttempt(store, runId, "attempt-1", "fixer", 1);
    launchAttempt(store, runId, "attempt-1", "fixer", "backend-1");
    expect(store.findOpenCoAgentAttempts(runId).map((row) => row.attemptId)).toEqual(["attempt-1"]);

    const closed = store.closeCoAgentAttemptAsOperator(runId, {
      attemptId: "attempt-1",
      error: "closed by operator",
    });
    expect(closed).toMatchObject({
      attemptId: "attempt-1",
      launchStatus: "closed",
      error: "closed by operator",
    });
    expect(store.findOpenCoAgentAttempts(runId)).toEqual([]);
    expect(store.listCoAgentAttempts(runId, { openOnly: true })).toEqual([]);

    const receipt = coAgentAttemptList({
      runId,
      runStatus: "completed",
      attempts: summaryInputs(store, runId),
    });
    expect(receipt).toMatchObject({ openAttemptCount: 0, purgeUnblocked: true });
    expect(receipt.attempts[0]).toMatchObject({
      launchStatus: "closed",
      closed: true,
      closable: false,
    });

    // Closing a closed row is a reported no-op, never a second write.
    const again = store.closeCoAgentAttemptAsOperator(runId, {
      attemptId: "attempt-1",
      error: "second close",
    });
    expect(again.error).toBe("closed by operator");

    const events = (store.readRun(runId, { includeTrace: true })?.traceEvents ?? []).filter(
      (event) => event.type === "co_agent_closed",
    );
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({ operator: true, launchStatus: "launched" });
  });

  it("refuses an operator close while a runner still owns the run claim", async () => {
    const { store, runId, attemptId } = await claimedRun("co-agent-operator-claim");
    launchAttempt(store, runId, attemptId, "work", "backend-claimed");

    expect(() =>
      store.closeCoAgentAttemptAsOperator(runId, {
        attemptId,
        error: "closed by operator",
      }),
    ).toThrow(/never overrides a run claim/);
    expect(store.findOpenCoAgentAttempts(runId).map((row) => row.attemptId)).toEqual([attemptId]);
  });
});

describe("co-agent operator claim rule in the store", () => {
  it("treats an expired but unreleased lease as unclaimed", async () => {
    const { store, runId, attemptId } = await claimedRun("co-agent-operator-expired-claim");
    launchAttempt(store, runId, attemptId, "work", "backend-expired");
    // A runner that crashes mid-node leaves its owner id behind with an expired
    // lease; only a clean release clears the columns.
    store.state.connection
      .prepare(
        `UPDATE leases
         SET owner_id = 'crashed-runner', token_hash = ?, expires_at = ?
         WHERE resource_id = (SELECT resource_id FROM runs WHERE run_id = ?)`,
      )
      .run(Buffer.alloc(32), Date.now() - 1_000, runId);

    const adopted = store.adoptCoAgentAttemptAsOperator(runId, {
      attemptId,
      backendId: "backend-expired",
      terminalName: `co-agent-${attemptId}`,
      observedAt: new Date().toISOString(),
    });
    expect(adopted.wrote).toBe(false);
    expect(store.listCoAgentAttempts(runId)[0]).toMatchObject({
      launchStatus: "launched",
      backendId: "backend-expired",
    });

    const closed = store.closeCoAgentAttemptAsOperator(runId, {
      attemptId,
      error: "closed by operator",
    });
    expect(closed).toMatchObject({ launchStatus: "closed", error: "closed by operator" });
  });

  it("still refuses a live lease and names the expiry", async () => {
    const { store, runId, attemptId } = await claimedRun("co-agent-operator-live-claim");
    launchAttempt(store, runId, attemptId, "work", "backend-claimed");
    const expiresAt = Date.now() + 60_000;
    store.state.connection
      .prepare(
        `UPDATE leases
         SET owner_id = 'live-runner', token_hash = ?, expires_at = ?
         WHERE resource_id = (SELECT resource_id FROM runs WHERE run_id = ?)`,
      )
      .run(Buffer.alloc(32), expiresAt, runId);

    expect(() =>
      store.closeCoAgentAttemptAsOperator(runId, { attemptId, error: "closed by operator" }),
    ).toThrow(
      new RegExp(
        `still claimed by live-runner until ${new Date(expiresAt).toISOString().replace(/[.]/g, "\\.")}.*never overrides a run claim while that lease is live`,
      ),
    );
    expect(store.findOpenCoAgentAttempts(runId)).toHaveLength(1);
  });
});

describe("co-agent operator close rule", () => {
  const base = {
    runId: "run-1",
    nodeId: "fixer",
    attemptId: "attempt-1",
    terminalName: "co-agent-attempt-1",
    orchestratorKey: "pi-workflows-run-run-1",
    backendId: "backend-1",
  };

  it("refuses an attempt attached to a running workflow", () => {
    for (const runStatus of ["running", "waiting"] as const) {
      const refusal = coAgentCloseRefusal({ ...base, runStatus, launchStatus: "launched" });
      expect(refusal).toContain("still belongs to a running workflow");
      expect(refusal).toContain("co-agent-attempt-1");
      expect(refusal).toContain("backend-1");
    }
    expect(
      coAgentCloseRefusal({ ...base, runStatus: "waiting", launchStatus: "launching" }),
    ).toContain("running workflow");
  });

  it("allows a terminal run, an ambiguous row, and an already closed row", () => {
    for (const runStatus of ["completed", "failed", "timed_out", "cancelled"] as const) {
      expect(coAgentCloseRefusal({ ...base, runStatus, launchStatus: "launched" })).toBeNull();
    }
    expect(
      coAgentCloseRefusal({ ...base, runStatus: "waiting", launchStatus: "ambiguous" }),
    ).toBeNull();
    expect(
      coAgentCloseRefusal({ ...base, runStatus: "waiting", launchStatus: "closed" }),
    ).toBeNull();
  });

  it("keeps a retained attempt closable and a launching leftover visible", () => {
    const retained = coAgentAttemptSummary({
      ...base,
      runStatus: "failed",
      launchStatus: "adopted",
      reminderCount: 2,
      lastReminderAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_500,
    });
    expect(retained).toMatchObject({
      retained: true,
      closable: true,
      closeRefusal: null,
      closed: false,
      reminderCount: 2,
      lastReminderAt: new Date(1_700_000_000_000).toISOString(),
      updatedAt: new Date(1_700_000_000_500).toISOString(),
      spawnedAt: null,
    });

    const leftover = coAgentAttemptSummary({
      ...base,
      runStatus: "timed_out",
      launchStatus: "launching",
      reminderCount: 0,
      updatedAt: 1_700_000_000_500,
    });
    expect(leftover).toMatchObject({ retained: false, closable: true, backendId: "backend-1" });
  });
});

describe("co-agent operator receipts", () => {
  const attempt: CoAgentAttemptRowInput = {
    runId: "run-1",
    attemptId: "attempt-1",
    nodeId: "fixer",
    launchStatus: "launched",
    terminalName: "co-agent-attempt-1",
    orchestratorKey: "pi-workflows-run-run-1",
    backendId: "backend-1",
    reminderCount: 0,
    updatedAt: 1_700_000_000_000,
  };

  it("rejects a receipt that a server did not shape", () => {
    const list = coAgentAttemptList({
      runId: "run-1",
      runStatus: "completed",
      attempts: [attempt],
    });
    expect(isCoAgentAttemptList(list, "run-1")).toBe(true);
    expect(isCoAgentAttemptList(list, "run-2")).toBe(false);
    expect(isCoAgentAttemptList({ ...list, openAttemptCount: -1 })).toBe(false);
    expect(isCoAgentAttemptList({ ...list, runStatus: "queued" })).toBe(false);
    expect(
      isCoAgentAttemptList({ ...list, attempts: [{ ...list.attempts[0], reportState: "ok" }] }),
    ).toBe(false);
    const receipt = {
      schema: CO_AGENT_CLOSE_RECEIPT_SCHEMA,
      runId: "run-1",
      nodeId: "fixer",
      attemptId: "attempt-1",
      launchStatus: "closed" as const,
      alreadyClosed: false,
      reason: "closed by operator",
      terminalName: "co-agent-attempt-1",
      backendId: null,
      orchestratorKey: "pi-workflows-run-run-1",
      openAttemptCount: 0,
      purgeUnblocked: true,
    };
    expect(isCoAgentCloseReceipt(receipt)).toBe(true);
    expect(isCoAgentCloseReceipt(receipt, { runId: "run-1", nodeId: "fixer" })).toBe(true);
    expect(isCoAgentCloseReceipt({ ...receipt, launchStatus: "open" })).toBe(false);
    expect(isCoAgentCloseReceipt({ ...receipt, reason: 7 })).toBe(false);
    expect(isCoAgentCloseReceipt({ ...receipt, orchestratorKey: "" })).toBe(false);
    // A receipt for another run, node, or attempt is not this close.
    expect(isCoAgentCloseReceipt(receipt, { runId: "run-2" })).toBe(false);
    expect(isCoAgentCloseReceipt(receipt, { nodeId: "other" })).toBe(false);
    expect(isCoAgentCloseReceipt(receipt, { attemptId: "attempt-2" })).toBe(false);
  });

  it("publishes one purge predicate", () => {
    expect(coAgentPurgeUnblocked("completed", 0)).toBe(true);
    expect(coAgentPurgeUnblocked("cancelled", 0)).toBe(true);
    expect(coAgentPurgeUnblocked("running", 0)).toBe(false);
    expect(coAgentPurgeUnblocked("completed", 1)).toBe(false);
  });
});
