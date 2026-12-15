import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { WorkflowClient } from "../src/client/client.js";
import { WorkflowServer } from "../src/server/server.js";
import { coAgentAttemptToken, coAgentSessionResumeCommand } from "../src/state/co-agent.js";
import {
  CO_AGENT_CAPTURE_SPOOL_SCHEMA,
  encodeCoAgentCaptureBatch,
} from "../src/workflows/co-agent/capture.js";
import { coAgentSpawnName } from "../src/workflows/co-agent/naming.js";
import { coAgentSessionId, coAgentSessionSpoolFile } from "../src/workflows/co-agent/session.js";
import { agent, compute, defineWorkflow } from "../src/workflows/definition.js";
import { WorkflowEngine } from "../src/workflows/engine.js";
import { WorkflowRunStore } from "../src/workflows/store.js";
import { makeTempDir, ScriptedExecutor, waitUntil } from "./helpers.js";

const doneWorkflow = defineWorkflow({
  name: "co-agent-operator-server",
  startAt: "work",
  nodes: { work: compute({ run: () => ({ ok: true }) }) },
  edges: [],
});

const hangingWorkflow = defineWorkflow({
  name: "co-agent-operator-server-hanging",
  startAt: "work",
  nodes: { work: agent({ prompt: () => "work" }) },
  edges: [],
});

/**
 * Observation time a proof uses. A retry refuses a proof observed before the
 * row's last transition, so a fixed past timestamp would be read as replayed.
 */
function observedNow(): string {
  return new Date().toISOString();
}

type AttemptFixture = {
  databasePath: string;
  runId: string;
  attemptId: string;
  nodeId: string;
};

function insertNodeAttempt(
  store: WorkflowRunStore,
  runId: string,
  attemptId: string,
  nodeId: string,
): void {
  const now = Date.now();
  store.state.connection
    .prepare(
      `INSERT INTO node_attempts(
         attempt_id, run_id, node_id, attempt_number, node_type, status,
         started_at, created_at, updated_at, finished_at
       ) VALUES (?, ?, ?, 1, 'co-agent', 'completed', ?, ?, ?, ?)`,
    )
    .run(attemptId, runId, nodeId, now, now, now, now);
}

/** One confirmed worker on a durable attempt row, recorded before the server starts. */
function launchAttempt(
  store: WorkflowRunStore,
  fixture: AttemptFixture,
  backendId: string,
  options: { existingNodeAttempt?: boolean } = {},
): void {
  if (options.existingNodeAttempt !== true) {
    insertNodeAttempt(store, fixture.runId, fixture.attemptId, fixture.nodeId);
  }
  store.beginCoAgentLaunch(fixture.runId, {
    attemptId: fixture.attemptId,
    nodeId: fixture.nodeId,
    terminalName: `co-agent-${fixture.attemptId}`,
    orchestratorKey: `pi-workflows-run-${fixture.runId}`,
  });
  store.completeCoAgentLaunch(fixture.runId, {
    attemptId: fixture.attemptId,
    backendId,
    terminalName: `co-agent-${fixture.attemptId}`,
    inboxKey: `co-agent-${fixture.attemptId}`,
  });
}

/** A terminal run that left one open attempt row: the retained-worker case. */
async function retainedFixture(prefix: string): Promise<AttemptFixture> {
  const databasePath = path.join(await makeTempDir(prefix), "state.sqlite");
  const store = new WorkflowRunStore(databasePath);
  try {
    const engine = new WorkflowEngine({ store, executor: new ScriptedExecutor() });
    const { runId } = await engine.run(doneWorkflow, {});
    const fixture = { databasePath, runId, attemptId: `${prefix}-attempt`, nodeId: "fixer" };
    launchAttempt(store, fixture, `${prefix}-backend`);
    return fixture;
  } finally {
    store.close();
  }
}

/** A non-terminal run whose attempt row still carries a confirmed worker. */
async function runningFixture(prefix: string): Promise<AttemptFixture> {
  const databasePath = path.join(await makeTempDir(prefix), "state.sqlite");
  const store = new WorkflowRunStore(databasePath);
  try {
    const executor = new ScriptedExecutor().respond("work", { hang: true });
    const engine = new WorkflowEngine({ store, executor });
    const running = engine.run(hangingWorkflow, {}, { runId: `${prefix}-run` });
    await waitUntil(() => executor.requests.length === 1);
    engine.park();
    const parked = await running;
    const attemptId = parked.state.currentAttemptId;
    if (attemptId === undefined) throw new Error("Parked attempt is missing");
    const fixture = {
      databasePath,
      runId: parked.runId,
      attemptId,
      nodeId: "work",
    };
    launchAttempt(store, fixture, `${prefix}-backend`, { existingNodeAttempt: true });
    return fixture;
  } finally {
    store.close();
  }
}

/** A completed run with a launch-intent-only attempt row and no backend identity. */
async function launchingFixture(
  prefix: string,
): Promise<AttemptFixture & { terminalName: string }> {
  const databasePath = path.join(await makeTempDir(prefix), "state.sqlite");
  const store = new WorkflowRunStore(databasePath);
  try {
    const engine = new WorkflowEngine({ store, executor: new ScriptedExecutor() });
    const { runId } = await engine.run(doneWorkflow, {});
    const fixture = { databasePath, runId, attemptId: `${prefix}-attempt`, nodeId: "fixer" };
    const terminalName = coAgentSpawnName({
      runId,
      nodeId: fixture.nodeId,
      attemptId: fixture.attemptId,
    });
    insertNodeAttempt(store, runId, fixture.attemptId, fixture.nodeId);
    store.beginCoAgentLaunch(runId, {
      attemptId: fixture.attemptId,
      nodeId: fixture.nodeId,
      terminalName,
      orchestratorKey: `pi-workflows-run-${runId}`,
    });
    return { ...fixture, terminalName };
  } finally {
    store.close();
  }
}

/** Read the operator recovery events recorded for one run. */
function recoveryEvents(
  databasePath: string,
  runId: string,
): Array<{ type: string; payload: Record<string, unknown> }> {
  const store = new WorkflowRunStore(databasePath);
  try {
    const rows = store.state.connection
      .prepare(
        `SELECT e.event_type AS type, b.content AS content
         FROM events e
         JOIN runs r ON r.resource_id = e.resource_id
         LEFT JOIN blobs b ON b.blob_hash = e.payload_hash
         WHERE r.run_id = ? AND e.event_type IN ('co_agent_operator_adopted', 'co_agent_operator_retried')
         ORDER BY e.event_seq`,
      )
      .all(runId) as Array<{ type: string; content: Uint8Array | null }>;
    return rows.map((row) => ({
      type: row.type,
      payload:
        row.content === null
          ? {}
          : (JSON.parse(Buffer.from(row.content).toString("utf8")) as Record<string, unknown>),
    }));
  } finally {
    store.close();
  }
}

/** The one attempt row after an operator action; proves no orphan or duplicate row appeared. */
function attemptRows(
  databasePath: string,
  runId: string,
): Array<{ attemptId: string; launchStatus: string; backendId: string | null }> {
  const store = new WorkflowRunStore(databasePath);
  try {
    return store.state.connection
      .prepare(
        `SELECT attempt_id AS attemptId, launch_status AS launchStatus, backend_id AS backendId
         FROM co_agent_attempts WHERE run_id = ? ORDER BY attempt_id`,
      )
      .all(runId) as Array<{ attemptId: string; launchStatus: string; backendId: string | null }>;
  } finally {
    store.close();
  }
}

/** Every column an operator action may change, for one attempt row. */
function attemptDetail(
  databasePath: string,
  runId: string,
  attemptId: string,
): {
  launchStatus: string;
  backendId: string | null;
  terminalName: string;
  inboxKey: string | null;
  error: string | null;
  updatedAt: number;
} {
  const store = new WorkflowRunStore(databasePath);
  try {
    const row = store.state.connection
      .prepare(
        `SELECT launch_status AS launchStatus, backend_id AS backendId,
                terminal_name AS terminalName, inbox_key AS inboxKey, error,
                updated_at AS updatedAt
         FROM co_agent_attempts WHERE run_id = ? AND attempt_id = ?`,
      )
      .get(runId, attemptId);
    if (typeof row !== "object" || row === null) throw new Error("attempt row is missing");
    return row as {
      launchStatus: string;
      backendId: string | null;
      terminalName: string;
      inboxKey: string | null;
      error: string | null;
      updatedAt: number;
    };
  } finally {
    store.close();
  }
}

/** Give the run's lease an owner and an expiry, as a crashed runner leaves it. */
function setRunLease(
  databasePath: string,
  runId: string,
  lease: { ownerId: string; expiresAt: number },
): void {
  const store = new WorkflowRunStore(databasePath);
  try {
    const now = Date.now();
    store.state.connection
      .prepare(
        `UPDATE leases
         SET generation = generation + 1, owner_type = 'session', owner_id = ?,
             token_hash = ?, acquired_at = ?, heartbeat_at = ?, expires_at = ?
         WHERE resource_id = (SELECT resource_id FROM runs WHERE run_id = ?)`,
      )
      .run(lease.ownerId, Buffer.alloc(32), now, now, lease.expiresAt, runId);
  } finally {
    store.close();
  }
}

async function withServer<T>(
  fixture: AttemptFixture,
  body: (client: WorkflowClient) => Promise<T>,
) {
  const server = new WorkflowServer({ databasePath: fixture.databasePath, claimPollMs: 10 });
  await server.start();
  const client = new WorkflowClient({
    databasePath: fixture.databasePath,
    clientId: "co-agent-operator-test",
  });
  try {
    return await body(client);
  } finally {
    await client.close();
    await server.stop();
  }
}

describe("co-agent operator command over the client protocol", () => {
  it("lists a retained attempt and closes it so the run inbox is unblocked", async () => {
    const fixture = await retainedFixture("co-agent-operator-retained");
    await withServer(fixture, async (client) => {
      const list = await client.listCoAgentAttempts(fixture.runId);
      expect(list).toMatchObject({
        runId: fixture.runId,
        runStatus: "completed",
        openAttemptCount: 1,
        purgeUnblocked: false,
      });
      expect(list.attempts).toHaveLength(1);
      expect(list.attempts[0]).toMatchObject({
        attemptId: fixture.attemptId,
        nodeId: fixture.nodeId,
        launchStatus: "launched",
        terminalName: `co-agent-${fixture.attemptId}`,
        backendId: "co-agent-operator-retained-backend",
        reportState: null,
        reminderCount: 0,
        error: null,
        retained: true,
        ambiguous: false,
        closed: false,
        closable: true,
        closeRefusal: null,
      });

      const receipt = await client.closeCoAgentAttempt({
        runId: fixture.runId,
        nodeId: fixture.nodeId,
        idempotencyKey: "operator-close-1",
      });
      expect(receipt).toMatchObject({
        runId: fixture.runId,
        nodeId: fixture.nodeId,
        attemptId: fixture.attemptId,
        launchStatus: "closed",
        alreadyClosed: false,
        reason: "closed by operator",
        terminalName: `co-agent-${fixture.attemptId}`,
        backendId: "co-agent-operator-retained-backend",
        // The server reports the inbox key but never opens the transport root;
        // the operator client purges it.
        orchestratorKey: `pi-workflows-run-${fixture.runId}`,
        openAttemptCount: 0,
        purgeUnblocked: true,
      });

      const open = await client.listCoAgentAttempts(fixture.runId, { openOnly: true });
      expect(open).toMatchObject({ openAttemptCount: 0, purgeUnblocked: true });
      expect(open.attempts).toEqual([]);

      const all = await client.listCoAgentAttempts(fixture.runId);
      expect(all.attempts[0]).toMatchObject({
        launchStatus: "closed",
        closed: true,
        closable: false,
      });
    });
  });

  it("reports an already closed attempt instead of closing it twice", async () => {
    const fixture = await retainedFixture("co-agent-operator-repeat");
    await withServer(fixture, async (client) => {
      const first = await client.closeCoAgentAttempt({
        runId: fixture.runId,
        nodeId: fixture.nodeId,
        attemptId: fixture.attemptId,
        reason: "operator checked the worker",
        idempotencyKey: "operator-close-first",
      });
      expect(first).toMatchObject({
        alreadyClosed: false,
        reason: "operator checked the worker",
      });

      const retried = await client.closeCoAgentAttempt({
        runId: fixture.runId,
        nodeId: fixture.nodeId,
        attemptId: fixture.attemptId,
        reason: "operator checked the worker",
        idempotencyKey: "operator-close-first",
      });
      expect(retried).toEqual(first);

      const second = await client.closeCoAgentAttempt({
        runId: fixture.runId,
        nodeId: fixture.nodeId,
        attemptId: fixture.attemptId,
        idempotencyKey: "operator-close-second",
      });
      expect(second).toMatchObject({ alreadyClosed: true, reason: null, purgeUnblocked: true });
    });
  });

  it("refuses to close an attempt attached to a running workflow", async () => {
    const fixture = await runningFixture("co-agent-operator-running");
    await withServer(fixture, async (client) => {
      const list = await client.listCoAgentAttempts(fixture.runId);
      expect(list.runStatus).toBe("running");
      expect(list.attempts[0]).toMatchObject({
        launchStatus: "launched",
        closable: false,
        retained: false,
      });
      expect(list.attempts[0]?.closeRefusal).toContain("still belongs to a running workflow");

      await expect(
        client.closeCoAgentAttempt({
          runId: fixture.runId,
          nodeId: fixture.nodeId,
          attemptId: fixture.attemptId,
          idempotencyKey: "operator-close-running",
        }),
      ).rejects.toThrow(/running workflow/);

      const after = await client.listCoAgentAttempts(fixture.runId, { openOnly: true });
      expect(after.attempts[0]).toMatchObject({ launchStatus: "launched", closed: false });
    });
  });

  it("adopts a live worker into a launch-intent attempt and records the operator audit event", async () => {
    const fixture = await launchingFixture("co-agent-operator-adopt");
    await withServer(fixture, async (client) => {
      const receipt = await client.adoptCoAgentAttempt({
        runId: fixture.runId,
        nodeId: fixture.nodeId,
        attemptId: fixture.attemptId,
        backendId: "adopt-backend",
        terminalName: fixture.terminalName,
        observedAt: observedNow(),
        idempotencyKey: "operator-adopt-1",
      });
      expect(receipt).toMatchObject({
        runId: fixture.runId,
        nodeId: fixture.nodeId,
        attemptId: fixture.attemptId,
        launchStatus: "adopted",
        previousLaunchStatus: "launching",
        alreadyAdopted: false,
        backendId: "adopt-backend",
        terminalName: fixture.terminalName,
        // A row that recorded no worker derives the key from the observed
        // terminal address, not from a caller-supplied field.
        inboxKey: "inbox-adopt-backend",
        observedState: "live",
        openAttemptCount: 1,
        purgeUnblocked: false,
      });

      const list = await client.listCoAgentAttempts(fixture.runId);
      expect(list.attempts[0]).toMatchObject({
        launchStatus: "adopted",
        backendId: "adopt-backend",
        retained: true,
      });
      const events = recoveryEvents(fixture.databasePath, fixture.runId);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: "co_agent_operator_adopted",
        payload: {
          nodeId: fixture.nodeId,
          attemptId: fixture.attemptId,
          payload: {
            previousLaunchStatus: "launching",
            previousBackendId: null,
            previousTerminalName: fixture.terminalName,
            previousInboxKey: null,
            previousError: null,
            backendId: "adopt-backend",
            terminalName: fixture.terminalName,
            inboxKey: "inbox-adopt-backend",
            terminalState: "live",
            operator: true,
          },
        },
      });
      expect(attemptRows(fixture.databasePath, fixture.runId)).toEqual([
        { attemptId: fixture.attemptId, launchStatus: "adopted", backendId: "adopt-backend" },
      ]);
    });
  });

  it("repeats an adoption as already adopted without writing a second event", async () => {
    const fixture = await launchingFixture("co-agent-operator-adopt-repeat");
    await withServer(fixture, async (client) => {
      const first = await client.adoptCoAgentAttempt({
        runId: fixture.runId,
        nodeId: fixture.nodeId,
        attemptId: fixture.attemptId,
        backendId: "adopt-backend",
        terminalName: fixture.terminalName,
        observedAt: observedNow(),
      });
      expect(first.alreadyAdopted).toBe(false);
      const second = await client.adoptCoAgentAttempt({
        runId: fixture.runId,
        nodeId: fixture.nodeId,
        attemptId: fixture.attemptId,
        backendId: "adopt-backend",
        terminalName: fixture.terminalName,
        observedAt: observedNow(),
      });
      expect(second).toMatchObject({ alreadyAdopted: true, launchStatus: "adopted" });
      expect(recoveryEvents(fixture.databasePath, fixture.runId)).toHaveLength(1);
      expect(attemptRows(fixture.databasePath, fixture.runId)).toHaveLength(1);
    });
  });

  it("refuses an adopt whose terminal name does not carry the attempt identity", async () => {
    const fixture = await launchingFixture("co-agent-operator-adopt-mismatch");
    await withServer(fixture, async (client) => {
      await expect(
        client.adoptCoAgentAttempt({
          runId: fixture.runId,
          nodeId: fixture.nodeId,
          attemptId: fixture.attemptId,
          backendId: "foreign-backend",
          terminalName: "co-agent-foreign",
          observedAt: observedNow(),
        }),
      ).rejects.toThrow(/does not match the stored terminal/);
      expect(attemptRows(fixture.databasePath, fixture.runId)).toEqual([
        { attemptId: fixture.attemptId, launchStatus: "launching", backendId: null },
      ]);
      expect(recoveryEvents(fixture.databasePath, fixture.runId)).toEqual([]);
    });
  });

  it("refuses a second worker on an attempt that already records one", async () => {
    const fixture = await retainedFixture("co-agent-operator-adopt-conflict");
    await withServer(fixture, async (client) => {
      await expect(
        client.adoptCoAgentAttempt({
          runId: fixture.runId,
          nodeId: fixture.nodeId,
          attemptId: fixture.attemptId,
          backendId: "second-backend",
          terminalName: `co-agent-${fixture.attemptId}`,
          observedAt: observedNow(),
        }),
      ).rejects.toThrow(/one attempt owns one worker/);
      expect(attemptRows(fixture.databasePath, fixture.runId)).toEqual([
        {
          attemptId: fixture.attemptId,
          launchStatus: "launched",
          backendId: "co-agent-operator-adopt-conflict-backend",
        },
      ]);
      expect(recoveryEvents(fixture.databasePath, fixture.runId)).toEqual([]);
    });
  });

  it("refuses to bind a backend another attempt already records", async () => {
    const fixture = await launchingFixture("co-agent-operator-adopt-cross");
    const store = new WorkflowRunStore(fixture.databasePath);
    try {
      insertNodeAttempt(store, fixture.runId, "other-attempt", "other");
      const otherName = coAgentSpawnName({
        runId: fixture.runId,
        nodeId: "other",
        attemptId: "other-attempt",
      });
      store.beginCoAgentLaunch(fixture.runId, {
        attemptId: "other-attempt",
        nodeId: "other",
        terminalName: otherName,
        orchestratorKey: `pi-workflows-run-${fixture.runId}`,
      });
      store.completeCoAgentLaunch(fixture.runId, {
        attemptId: "other-attempt",
        backendId: "shared-backend",
        terminalName: otherName,
      });
    } finally {
      store.close();
    }
    await withServer(fixture, async (client) => {
      await expect(
        client.adoptCoAgentAttempt({
          runId: fixture.runId,
          nodeId: fixture.nodeId,
          attemptId: fixture.attemptId,
          backendId: "shared-backend",
          terminalName: fixture.terminalName,
          observedAt: observedNow(),
        }),
      ).rejects.toThrow(/other-attempt already records that worker/);
      expect(attemptRows(fixture.databasePath, fixture.runId)).toEqual([
        { attemptId: fixture.attemptId, launchStatus: "launching", backendId: null },
        { attemptId: "other-attempt", launchStatus: "launched", backendId: "shared-backend" },
      ]);
    });
  });

  it("refuses operator recovery while a runner still owns the run claim", async () => {
    const fixture = await launchingFixture("co-agent-operator-recovery-claim");
    const store = new WorkflowRunStore(fixture.databasePath);
    try {
      const now = Date.now();
      store.state.connection
        .prepare(
          `UPDATE leases
           SET generation = generation + 1, owner_type = 'session', owner_id = 'live-runner',
               token_hash = ?, acquired_at = ?, heartbeat_at = ?, expires_at = ?
           WHERE resource_id = (SELECT resource_id FROM runs WHERE run_id = ?)`,
        )
        .run(Buffer.alloc(32), now, now, now + 60_000, fixture.runId);
    } finally {
      store.close();
    }
    await withServer(fixture, async (client) => {
      await expect(
        client.adoptCoAgentAttempt({
          runId: fixture.runId,
          nodeId: fixture.nodeId,
          attemptId: fixture.attemptId,
          backendId: "claim-backend",
          terminalName: fixture.terminalName,
          observedAt: observedNow(),
        }),
      ).rejects.toThrow(/claimed by live-runner/);
      await expect(
        client.retryCoAgentAttempt({
          runId: fixture.runId,
          nodeId: fixture.nodeId,
          attemptId: fixture.attemptId,
          workerProof: {
            checkedScopes: ["children", "co-agents"],
            candidates: [],
            observedAt: observedNow(),
          },
        }),
      ).rejects.toThrow(/claimed by live-runner/);
      expect(attemptRows(fixture.databasePath, fixture.runId)).toEqual([
        { attemptId: fixture.attemptId, launchStatus: "launching", backendId: null },
      ]);
      expect(recoveryEvents(fixture.databasePath, fixture.runId)).toEqual([]);
    });
  });

  it("settles an ambiguous attempt on retry and records the worker proof", async () => {
    const fixture = await launchingFixture("co-agent-operator-retry");
    const store = new WorkflowRunStore(fixture.databasePath);
    try {
      store.markCoAgentAmbiguous(fixture.runId, {
        attemptId: fixture.attemptId,
        error: "several workers matched",
      });
    } finally {
      store.close();
    }
    const proof = {
      checkedScopes: ["children", "co-agents"] as Array<"children" | "co-agents">,
      candidates: [{ backendId: "dead-backend", terminalName: "dead-worker", state: "finished" }],
      observedAt: observedNow(),
    };
    await withServer(fixture, async (client) => {
      const receipt = await client.retryCoAgentAttempt({
        runId: fixture.runId,
        nodeId: fixture.nodeId,
        attemptId: fixture.attemptId,
        workerProof: proof,
        idempotencyKey: "operator-retry-1",
      });
      expect(receipt).toMatchObject({
        runId: fixture.runId,
        nodeId: fixture.nodeId,
        attemptId: fixture.attemptId,
        launchStatus: "closed",
        previousLaunchStatus: "ambiguous",
        alreadySettled: false,
        openAttemptCount: 0,
        purgeUnblocked: true,
        workerProof: proof,
      });
      expect(receipt.reason).toContain("no live worker proved");
      expect(receipt.reason).toContain("dead-worker (dead-backend, finished)");
      const open = await client.listCoAgentAttempts(fixture.runId, { openOnly: true });
      expect(open.attempts).toEqual([]);
      const events = recoveryEvents(fixture.databasePath, fixture.runId);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: "co_agent_operator_retried",
        payload: {
          nodeId: fixture.nodeId,
          attemptId: fixture.attemptId,
          payload: { operator: true, backendId: null, workerProof: proof },
        },
      });
      expect(attemptRows(fixture.databasePath, fixture.runId)).toEqual([
        { attemptId: fixture.attemptId, launchStatus: "closed", backendId: null },
      ]);
    });
  });

  it("refuses a retry while a matching worker is live and leaves the row untouched", async () => {
    const fixture = await launchingFixture("co-agent-operator-retry-live");
    const store = new WorkflowRunStore(fixture.databasePath);
    try {
      store.markCoAgentAmbiguous(fixture.runId, {
        attemptId: fixture.attemptId,
        error: "several workers matched",
      });
    } finally {
      store.close();
    }
    await withServer(fixture, async (client) => {
      await expect(
        client.retryCoAgentAttempt({
          runId: fixture.runId,
          nodeId: fixture.nodeId,
          attemptId: fixture.attemptId,
          workerProof: {
            checkedScopes: ["children", "co-agents"],
            candidates: [{ backendId: "live-backend", terminalName: "live-worker", state: "live" }],
            observedAt: observedNow(),
          },
        }),
      ).rejects.toThrow(/is live/);
      expect(attemptRows(fixture.databasePath, fixture.runId)).toEqual([
        { attemptId: fixture.attemptId, launchStatus: "ambiguous", backendId: null },
      ]);
      expect(recoveryEvents(fixture.databasePath, fixture.runId)).toEqual([]);
    });
  });

  it("refuses a retry on a confirmed worker and on an unproved state", async () => {
    const fixture = await retainedFixture("co-agent-operator-retry-confirmed");
    await withServer(fixture, async (client) => {
      await expect(
        client.retryCoAgentAttempt({
          runId: fixture.runId,
          nodeId: fixture.nodeId,
          attemptId: fixture.attemptId,
          workerProof: {
            checkedScopes: ["children", "co-agents"],
            candidates: [],
            observedAt: observedNow(),
          },
        }),
      ).rejects.toThrow(/records a confirmed worker/);
      expect(attemptRows(fixture.databasePath, fixture.runId)).toEqual([
        {
          attemptId: fixture.attemptId,
          launchStatus: "launched",
          backendId: "co-agent-operator-retry-confirmed-backend",
        },
      ]);

      await expect(
        client.retryCoAgentAttempt({
          runId: fixture.runId,
          nodeId: fixture.nodeId,
          attemptId: fixture.attemptId,
          workerProof: {} as never,
        }),
      ).rejects.toThrow(/workerProof is missing or malformed/);
    });
  });

  it("reports an already settled attempt without a second event or row", async () => {
    const fixture = await launchingFixture("co-agent-operator-retry-closed");
    await withServer(fixture, async (client) => {
      await client.closeCoAgentAttempt({
        runId: fixture.runId,
        nodeId: fixture.nodeId,
        attemptId: fixture.attemptId,
        idempotencyKey: "operator-close-before-retry",
      });
      const receipt = await client.retryCoAgentAttempt({
        runId: fixture.runId,
        nodeId: fixture.nodeId,
        attemptId: fixture.attemptId,
        workerProof: {
          checkedScopes: ["children", "co-agents"],
          candidates: [],
          observedAt: observedNow(),
        },
      });
      expect(receipt).toMatchObject({
        launchStatus: "closed",
        previousLaunchStatus: "closed",
        alreadySettled: true,
        reason: null,
        openAttemptCount: 0,
        purgeUnblocked: true,
      });
      expect(recoveryEvents(fixture.databasePath, fixture.runId)).toEqual([]);
      expect(attemptRows(fixture.databasePath, fixture.runId)).toHaveLength(1);
    });
  });

  it("reports a missing run and attempt and refuses malformed evidence", async () => {
    const fixture = await launchingFixture("co-agent-operator-recovery-missing");
    await withServer(fixture, async (client) => {
      await expect(
        client.adoptCoAgentAttempt({
          runId: "missing-run",
          nodeId: fixture.nodeId,
          attemptId: fixture.attemptId,
          backendId: "backend",
          terminalName: fixture.terminalName,
          observedAt: observedNow(),
        }),
      ).rejects.toThrow(/not found|FOREIGN KEY constraint failed/);
      await expect(
        client.retryCoAgentAttempt({
          runId: fixture.runId,
          nodeId: fixture.nodeId,
          attemptId: "missing-attempt",
          workerProof: {
            checkedScopes: ["children", "co-agents"],
            candidates: [],
            observedAt: observedNow(),
          },
        }),
      ).rejects.toThrow(/has no co-agent attempt/);
      await expect(
        client.retryCoAgentAttempt({
          runId: fixture.runId,
          nodeId: fixture.nodeId,
          attemptId: fixture.attemptId,
          workerProof: {
            checkedScopes: ["children", "co-agents"],
            candidates: [{ backendId: "x", terminalName: null, state: "unknown" }],
            observedAt: observedNow(),
          },
        }),
      ).rejects.toThrow(/does not prove it is gone/);
    });
  });

  it("adopts on a run whose lease expired under a crashed runner", async () => {
    const fixture = await launchingFixture("co-agent-operator-expired-lease");
    setRunLease(fixture.databasePath, fixture.runId, {
      ownerId: "crashed-runner",
      expiresAt: Date.now() - 60_000,
    });
    await withServer(fixture, async (client) => {
      // Claim acquisition tolerates this exact state, so the operator surface
      // must too: a crash is the case adopt and retry exist for.
      const receipt = await client.adoptCoAgentAttempt({
        runId: fixture.runId,
        nodeId: fixture.nodeId,
        attemptId: fixture.attemptId,
        backendId: "expired-lease-backend",
        terminalName: fixture.terminalName,
        observedAt: observedNow(),
      });
      expect(receipt).toMatchObject({
        launchStatus: "adopted",
        previousLaunchStatus: "launching",
        backendId: "expired-lease-backend",
        alreadyAdopted: false,
      });
      expect(attemptDetail(fixture.databasePath, fixture.runId, fixture.attemptId)).toMatchObject({
        launchStatus: "adopted",
        backendId: "expired-lease-backend",
      });
    });
  });

  it("reports a confirmed row that already records the observed worker without relabelling it", async () => {
    const fixture = await retainedFixture("co-agent-operator-adopt-confirmed");
    const recordedBackendId = "co-agent-operator-adopt-confirmed-backend";
    const recordedTerminal = `co-agent-${fixture.attemptId}`;
    await withServer(fixture, async (client) => {
      const receipt = await client.adoptCoAgentAttempt({
        runId: fixture.runId,
        nodeId: fixture.nodeId,
        attemptId: fixture.attemptId,
        backendId: recordedBackendId,
        terminalName: recordedTerminal,
        observedAt: observedNow(),
      });
      expect(receipt).toMatchObject({
        launchStatus: "launched",
        previousLaunchStatus: "launched",
        alreadyAdopted: true,
        inboxKey: `co-agent-${fixture.attemptId}`,
      });
      // A confirmed runtime spawn is never relabelled as an operator adoption,
      // and a repeated call writes nothing at all.
      expect(recoveryEvents(fixture.databasePath, fixture.runId)).toEqual([]);
      expect(attemptRows(fixture.databasePath, fixture.runId)).toEqual([
        {
          attemptId: fixture.attemptId,
          launchStatus: "launched",
          backendId: recordedBackendId,
        },
      ]);
    });
  });

  it("refuses a client-supplied inbox key instead of writing it", async () => {
    const fixture = await launchingFixture("co-agent-operator-adopt-inbox");
    await withServer(fixture, async (client) => {
      const response = await client.requestDurable({
        operation: "coAgent.adopt",
        runId: fixture.runId,
        idempotencyKey: "operator-adopt-inbox",
        payload: {
          nodeId: fixture.nodeId,
          attemptId: fixture.attemptId,
          backendId: "inbox-backend",
          terminalName: fixture.terminalName,
          inboxKey: "mailbox-nobody-reads",
          observedState: "live",
          observedAt: observedNow(),
        },
      });
      expect(response.outcome).toBe("rejected");
      expect(response.error).toContain("does not accept an inbox key");
      expect(attemptDetail(fixture.databasePath, fixture.runId, fixture.attemptId)).toMatchObject({
        launchStatus: "launching",
        backendId: null,
        inboxKey: null,
      });
      expect(recoveryEvents(fixture.databasePath, fixture.runId)).toEqual([]);
    });
  });

  it("keeps the recorded inbox key of a renamed worker", async () => {
    const fixture = await retainedFixture("co-agent-operator-adopt-renamed");
    const store = new WorkflowRunStore(fixture.databasePath);
    try {
      store.closeCoAgentAttempt(fixture.runId, {
        attemptId: fixture.attemptId,
        error: "worker was renamed after spawn",
      });
    } finally {
      store.close();
    }
    const recordedBackendId = "co-agent-operator-adopt-renamed-backend";
    const renamed = `co-agent-${coAgentAttemptToken({
      runId: fixture.runId,
      nodeId: fixture.nodeId,
      attemptId: fixture.attemptId,
    })}-fixer`;
    await withServer(fixture, async (client) => {
      const receipt = await client.adoptCoAgentAttempt({
        runId: fixture.runId,
        nodeId: fixture.nodeId,
        attemptId: fixture.attemptId,
        backendId: recordedBackendId,
        terminalName: renamed,
        observedAt: observedNow(),
      });
      // The worker resolved its inbox key once, from its spawn name, so the
      // recorded key is the mailbox it drains. Deriving from the current name
      // would bind a mailbox with no reader.
      expect(receipt).toMatchObject({
        launchStatus: "adopted",
        terminalName: renamed,
        backendId: recordedBackendId,
        inboxKey: `co-agent-${fixture.attemptId}`,
      });
      expect(attemptDetail(fixture.databasePath, fixture.runId, fixture.attemptId)).toMatchObject({
        terminalName: renamed,
        inboxKey: `co-agent-${fixture.attemptId}`,
      });
    });
  });

  it("keeps the previous error when a retry settles the row", async () => {
    const fixture = await launchingFixture("co-agent-operator-retry-error");
    const store = new WorkflowRunStore(fixture.databasePath);
    try {
      store.markCoAgentAmbiguous(fixture.runId, {
        attemptId: fixture.attemptId,
        error: "several workers matched",
      });
    } finally {
      store.close();
    }
    const proof = {
      checkedScopes: ["children", "co-agents"] as Array<"children" | "co-agents">,
      candidates: [],
      observedAt: observedNow(),
    };
    await withServer(fixture, async (client) => {
      const receipt = await client.retryCoAgentAttempt({
        runId: fixture.runId,
        nodeId: fixture.nodeId,
        attemptId: fixture.attemptId,
        workerProof: proof,
      });
      // The row error is what blocked the node; settling the row must not erase
      // it, exactly like an operator close.
      expect(receipt.previousError).toBe("several workers matched");
      expect(receipt.reason).toContain("earlier error: several workers matched");
      expect(receipt.reason).toContain("no live worker proved");
      expect(attemptDetail(fixture.databasePath, fixture.runId, fixture.attemptId).error).toBe(
        receipt.reason,
      );
      const events = recoveryEvents(fixture.databasePath, fixture.runId);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        type: "co_agent_operator_retried",
        payload: {
          payload: {
            previousError: "several workers matched",
            error: receipt.reason,
            operator: true,
          },
        },
      });
    });
  });

  it("keeps the previous error in the event when the operator supplies a reason", async () => {
    const fixture = await launchingFixture("co-agent-operator-retry-reason");
    const store = new WorkflowRunStore(fixture.databasePath);
    try {
      store.markCoAgentAmbiguous(fixture.runId, {
        attemptId: fixture.attemptId,
        error: "several workers matched",
      });
    } finally {
      store.close();
    }
    await withServer(fixture, async (client) => {
      const receipt = await client.retryCoAgentAttempt({
        runId: fixture.runId,
        nodeId: fixture.nodeId,
        attemptId: fixture.attemptId,
        reason: "operator checked the backend",
        workerProof: {
          checkedScopes: ["children", "co-agents"],
          candidates: [],
          observedAt: observedNow(),
        },
      });
      expect(receipt).toMatchObject({
        reason: "operator checked the backend",
        previousError: "several workers matched",
      });
      const events = recoveryEvents(fixture.databasePath, fixture.runId);
      expect(events[0]).toMatchObject({
        payload: {
          payload: {
            error: "operator checked the backend",
            previousError: "several workers matched",
          },
        },
      });
    });
  });

  it("refuses a retry whose worker proof predates the row's last transition", async () => {
    const fixture = await launchingFixture("co-agent-operator-retry-stale");
    const store = new WorkflowRunStore(fixture.databasePath);
    try {
      store.markCoAgentAmbiguous(fixture.runId, {
        attemptId: fixture.attemptId,
        error: "several workers matched",
      });
    } finally {
      store.close();
    }
    await withServer(fixture, async (client) => {
      await expect(
        client.retryCoAgentAttempt({
          runId: fixture.runId,
          nodeId: fixture.nodeId,
          attemptId: fixture.attemptId,
          workerProof: {
            checkedScopes: ["children", "co-agents"],
            candidates: [],
            observedAt: new Date(Date.now() - 60_000).toISOString(),
          },
        }),
      ).rejects.toThrow(/replayed or stale/);
      expect(attemptDetail(fixture.databasePath, fixture.runId, fixture.attemptId)).toMatchObject({
        launchStatus: "ambiguous",
        error: "several workers matched",
      });
      expect(recoveryEvents(fixture.databasePath, fixture.runId)).toEqual([]);
    });
  });

  it("reports a missing run and a missing attempt as refusals", async () => {
    const fixture = await retainedFixture("co-agent-operator-missing");
    await withServer(fixture, async (client) => {
      await expect(client.listCoAgentAttempts("missing-run")).rejects.toThrow(/not found/);
      await expect(
        client.closeCoAgentAttempt({
          runId: fixture.runId,
          nodeId: "fixer",
          attemptId: "missing-attempt",
        }),
      ).rejects.toThrow(/has no co-agent attempt/);
      await expect(
        client.closeCoAgentAttempt({ runId: fixture.runId, nodeId: "missing-node" }),
      ).rejects.toThrow(/has no co-agent attempt/);
    });
  });

  /** Attach one Pi session identity, real session file, and optional capture spool. */
  function attachSession(
    fixture: AttemptFixture,
    options: { sessionDirName?: string; withSpool?: boolean } = {},
  ): {
    sessionId: string;
    sessionDir: string;
    sessionFile: string;
    spoolFile: string;
  } {
    const sessionDir = path.join(
      fixture.databasePath,
      "..",
      options.sessionDirName ?? "child session's dir",
    );
    const sessionId = coAgentSessionId({
      runId: fixture.runId,
      nodeId: fixture.nodeId,
      attemptId: fixture.attemptId,
    });
    const sessionFile = path.join(sessionDir, `${sessionId}.jsonl`);
    const spoolFile = coAgentSessionSpoolFile({ sessionId, sessionDir });
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(sessionFile, '{"type":"session","id":"s1"}\n', "utf8");
    if (options.withSpool === true) {
      const encoded = encodeCoAgentCaptureBatch({
        schema: CO_AGENT_CAPTURE_SPOOL_SCHEMA,
        seq: 1,
        at: "2026-12-12T10:00:00.000Z",
        entries: [
          {
            seq: 1,
            at: "2026-12-12T10:00:00.000Z",
            entry: {
              id: "child-entry",
              message: { role: "assistant", content: "captured child content" },
            },
          },
        ],
        events: [
          {
            seq: 1,
            at: "2026-12-12T10:00:00.000Z",
            turnId: "t1",
            type: "turn_started",
            payload: { turnIndex: 1 },
          },
        ],
      });
      if (!encoded.ok) throw new Error(encoded.message);
      mkdirSync(path.dirname(spoolFile), { recursive: true });
      writeFileSync(spoolFile, encoded.line, "utf8");
    }
    const store = new WorkflowRunStore(fixture.databasePath);
    try {
      store.recordCoAgentSessionIdentity(fixture.runId, {
        attemptId: fixture.attemptId,
        sessionId,
        sessionDir,
        sessionFile,
      });
    } finally {
      store.close();
    }
    return { sessionId, sessionDir, sessionFile, spoolFile };
  }

  it("shows session availability and a shell-safe resume command on every read, even after deletion", async () => {
    const fixture = await retainedFixture("co-agent-operator-availability");
    const session = attachSession(fixture);
    await withServer(fixture, async (client) => {
      const before = await client.listCoAgentAttempts(fixture.runId);
      expect(before.attempts[0]).toMatchObject({
        sessionId: session.sessionId,
        sessionDir: session.sessionDir,
        sessionFile: session.sessionFile,
        sessionFileAvailable: true,
        sessionResumeCommand: coAgentSessionResumeCommand(session.sessionFile),
      });
      expect(before.attempts[0]?.sessionResumeCommand).toContain("'/");

      rmSync(session.sessionFile);
      const after = await client.listCoAgentAttempts(fixture.runId);
      expect(after.attempts[0]).toMatchObject({
        sessionId: session.sessionId,
        sessionFile: session.sessionFile,
        sessionFileAvailable: false,
        sessionResumeCommand: coAgentSessionResumeCommand(session.sessionFile),
      });
      expect(after.runStatus).toBe("completed");
      expect(after.openAttemptCount).toBe(1);
    });
  });

  it("purges the capture spool on operator close and never deletes the Pi session file", async () => {
    const fixture = await retainedFixture("co-agent-operator-spool-purge");
    const session = attachSession(fixture, { withSpool: true });
    expect(existsSync(session.spoolFile)).toBe(true);
    await withServer(fixture, async (client) => {
      await client.closeCoAgentAttempt({
        runId: fixture.runId,
        nodeId: fixture.nodeId,
        attemptId: fixture.attemptId,
      });
      expect(existsSync(session.spoolFile)).toBe(false);
      expect(existsSync(path.dirname(session.spoolFile))).toBe(false);
      expect(existsSync(session.sessionFile)).toBe(true);
    });
    const store = new WorkflowRunStore(fixture.databasePath, { readOnly: true });
    try {
      const summary = store.readChildSessionSegmentSummary(
        fixture.runId,
        `child:${fixture.attemptId}`,
      );
      expect(summary).toMatchObject({
        captureKey: `child:${fixture.attemptId}`,
        sessionId: session.sessionId,
        sessionFile: session.sessionFile,
        sessionFileAvailable: true,
        session: { status: "complete", entryCount: 1 },
      });
      expect(summary?.sessionResumeCommand).toBe(coAgentSessionResumeCommand(session.sessionFile));
    } finally {
      store.close();
    }
  });
});
