import path from "node:path";
import { describe, expect, it } from "vitest";
import { WorkflowClient } from "../src/client/client.js";
import { WorkflowServer } from "../src/server/server.js";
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
});
