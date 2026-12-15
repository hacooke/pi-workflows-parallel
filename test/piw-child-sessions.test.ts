import { mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkflowClient } from "../src/client/client.js";
import { WorkflowServer } from "../src/server/server.js";
import { ServerStateStore } from "../src/server/state.js";
import { ServerViewStore } from "../src/server/view.js";
import {
  CO_AGENT_CAPTURE_SPOOL_SCHEMA,
  encodeCoAgentCaptureBatch,
  type CoAgentCaptureBatch,
} from "../src/workflows/co-agent/capture.js";
import {
  coAgentPersistentSessionId,
  coAgentSessionId,
  coAgentSessionSpoolFile,
} from "../src/workflows/co-agent/session.js";
import { compute, defineWorkflow } from "../src/workflows/definition.js";
import { WorkflowRunQueueStore } from "../src/workflows/queue.js";
import { reduceSessionEventsFromCheckpoint } from "../src/workflows/session-reducer.js";
import { RUN_STATE_SCHEMA, WorkflowRunStore } from "../src/workflows/store.js";
import type { WorkflowRunState } from "../src/workflows/types.js";
import { makeStateDatabasePath } from "./helpers.js";

const NOW = "2026-12-12T10:00:00.000Z";

const workflow = defineWorkflow({
  name: "piw-child-sessions",
  startAt: "work",
  nodes: { work: compute({ run: () => true }) },
  edges: [],
});

const stores: WorkflowRunStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

function runState(runId: string): WorkflowRunState {
  return {
    schema: RUN_STATE_SCHEMA,
    traceSeq: 0,
    runId,
    workflowName: workflow.name,
    startedAt: NOW,
    updatedAt: NOW,
    status: "running",
    input: {},
    outputs: {},
    results: {},
    steps: [],
    updates: [],
  };
}

type AttemptFixture = {
  runId: string;
  attemptId: string;
  nodeId: string;
  sessionId: string;
  sessionDir: string;
  spoolFile: string;
};

async function tempDir(prefix: string): Promise<string> {
  return await mkdtemp(path.join(os.tmpdir(), `piw-${prefix}-`));
}

async function newStore(prefix: string): Promise<WorkflowRunStore> {
  const store = new WorkflowRunStore(await makeStateDatabasePath(prefix));
  stores.push(store);
  return store;
}

async function seedRun(store: WorkflowRunStore, runId: string): Promise<void> {
  await store.initializeRun(workflow, runState(runId));
}

async function seedAttempt(
  store: WorkflowRunStore,
  input: {
    runId: string;
    attemptId: string;
    nodeId?: string;
    attemptNumber?: number;
    sessionDir?: string;
    sessionKey?: string;
    sessionFile?: string;
  },
): Promise<AttemptFixture> {
  const nodeId = input.nodeId ?? "work";
  const sessionId =
    input.sessionKey === undefined
      ? coAgentSessionId({ runId: input.runId, nodeId, attemptId: input.attemptId })
      : coAgentPersistentSessionId({ runId: input.runId, sessionKey: input.sessionKey });
  const sessionDir = input.sessionDir ?? (await tempDir("child-session"));
  const now = Date.now();
  if (input.sessionKey !== undefined) {
    store.state.connection
      .prepare(
        `INSERT INTO co_agent_sessions(
           run_id, session_key, node_id, pi_session_id, pi_session_file, session_dir,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(run_id, session_key) DO NOTHING`,
      )
      .run(
        input.runId,
        input.sessionKey,
        nodeId,
        sessionId,
        input.sessionFile ?? null,
        sessionDir,
        now,
        now,
      );
  }
  store.state.connection
    .prepare(
      `INSERT INTO node_attempts(
         attempt_id, run_id, node_id, attempt_number, node_type, status,
         started_at, created_at, updated_at, finished_at
       ) VALUES (?, ?, ?, ?, 'co-agent', 'completed', ?, ?, ?, ?)`,
    )
    .run(input.attemptId, input.runId, nodeId, input.attemptNumber ?? 1, now, now, now, now);
  store.state.connection
    .prepare(
      `INSERT INTO co_agent_attempts(
         attempt_id, run_id, node_id, session_key, terminal_name, orchestrator_key,
         session_id, session_dir, session_file, launch_status, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'closed', ?)`,
    )
    .run(
      input.attemptId,
      input.runId,
      nodeId,
      input.sessionKey ?? null,
      `co-agent-${input.attemptId}`,
      `pi-workflows-run-${input.runId}`,
      sessionId,
      sessionDir,
      input.sessionFile ?? null,
      now,
    );
  return {
    runId: input.runId,
    attemptId: input.attemptId,
    nodeId,
    sessionId,
    sessionDir,
    spoolFile: coAgentSessionSpoolFile({ sessionId, sessionDir }),
  };
}

function writeSpool(fixture: AttemptFixture, contents: string): void {
  mkdirSync(path.dirname(fixture.spoolFile), { recursive: true });
  writeFileSync(fixture.spoolFile, contents, "utf8");
}

function batch(overrides: Partial<CoAgentCaptureBatch> & { seq: number }): CoAgentCaptureBatch {
  return {
    schema: CO_AGENT_CAPTURE_SPOOL_SCHEMA,
    at: NOW,
    entries: [],
    events: [],
    ...overrides,
  };
}

function encode(batches: CoAgentCaptureBatch[]): string {
  return batches
    .map((item) => {
      const encoded = encodeCoAgentCaptureBatch(item);
      if (!encoded.ok) throw new Error(encoded.message);
      return encoded.line;
    })
    .join("");
}

function conversationSpool(
  prefix: string,
  offset: { batch?: number; entry?: number; event?: number; turn?: string; message?: string } = {},
): string {
  const batchSeq = offset.batch ?? 1;
  const entrySeq = offset.entry ?? 1;
  const eventSeq = offset.event ?? 1;
  const turnId = offset.turn ?? "t1";
  const messageId = offset.message ?? "m1";
  const prompt = {
    id: `${prefix}-prompt`,
    type: "message",
    message: { role: "user", content: `task ${prefix}` },
  };
  const response = {
    id: `${prefix}-response`,
    type: "message",
    message: { role: "assistant", content: [{ type: "text", text: `done ${prefix}` }] },
  };
  return encode([
    batch({
      seq: batchSeq,
      entries: [{ seq: entrySeq, at: NOW, entry: prompt }],
      events: [
        { seq: eventSeq, at: NOW, turnId, type: "turn_started", payload: { turnIndex: 1 } },
        {
          seq: eventSeq + 1,
          at: NOW,
          turnId,
          messageId,
          type: "message_started",
          payload: { role: "assistant" },
        },
        {
          seq: eventSeq + 2,
          at: NOW,
          turnId,
          messageId,
          type: "assistant_event",
          payload: { type: "text_start", contentIndex: 0 },
        },
      ],
    }),
    batch({
      seq: batchSeq + 1,
      entries: [{ seq: entrySeq + 1, at: NOW, entry: response }],
      events: [
        {
          seq: eventSeq + 3,
          at: NOW,
          turnId,
          messageId,
          type: "assistant_event",
          payload: { type: "text_end", contentIndex: 0, content: `done ${prefix}` },
        },
        {
          seq: eventSeq + 4,
          at: NOW,
          turnId,
          messageId,
          type: "message_finished",
          payload: { role: "assistant", settled: true, entryId: `${prefix}-response` },
        },
        {
          seq: eventSeq + 5,
          at: NOW,
          turnId,
          type: "turn_finished",
          payload: { turnIndex: 1 },
        },
      ],
    }),
  ]);
}

describe("piw child conversation projection", () => {
  it("projects child attempts, shared attempt ranges, and database replay checkpoints", async () => {
    const store = await newStore("piw-child-ranges");
    const runId = "run-child-ranges";
    await seedRun(store, runId);
    const buildDir = await tempDir("piw-build-session");
    const first = await seedAttempt(store, {
      runId,
      attemptId: "attempt-a",
      nodeId: "build",
      attemptNumber: 1,
      sessionDir: buildDir,
      sessionKey: "build",
      sessionFile: "/tmp/piw-build.jsonl",
    });
    const second = await seedAttempt(store, {
      runId,
      attemptId: "attempt-b",
      nodeId: "build",
      attemptNumber: 2,
      sessionDir: buildDir,
      sessionKey: "build",
      sessionFile: "/tmp/piw-build.jsonl",
    });
    const third = await seedAttempt(store, {
      runId,
      attemptId: "attempt-c",
      nodeId: "review",
      attemptNumber: 3,
    });
    writeSpool(first, conversationSpool("a"));
    await store.importCoAgentSession(runId, {
      attemptId: "attempt-a",
      segmentKey: "child-session:build",
    });
    writeSpool(
      second,
      `${conversationSpool("a")}${conversationSpool("b", {
        batch: 3,
        entry: 3,
        event: 7,
        turn: "t-b",
        message: "m-b",
      })}`,
    );
    await store.importCoAgentSession(runId, {
      attemptId: "attempt-b",
      segmentKey: "child-session:build",
    });
    writeSpool(third, conversationSpool("c"));
    await store.importCoAgentSession(runId, {
      attemptId: "attempt-c",
      segmentKey: "child:attempt-c",
    });

    const view = store.readRunView(runId, {
      steps: { start: 0, limit: 10 },
      trace: { start: 0, limit: 10 },
      sessionEntries: { start: 0, limit: 10 },
      sessionEvents: { start: 0, limit: 10 },
      settings: { start: 0, limit: 10 },
      followUps: { start: 0, limit: 10 },
      updates: { start: 0, limit: 10 },
      graphCursor: 0,
    });
    const shared = view?.sessionSegments.find(
      (segment) => segment.captureKey === "child-session:build",
    );
    expect(shared).toMatchObject({
      kind: "child",
      sessionKey: "build",
      sessionFile: "/tmp/piw-build.jsonl",
      sessionResumeCommand: "pi --session /tmp/piw-build.jsonl",
      session: { status: "complete", entryCount: 4, eventCount: 12 },
      attempts: [
        {
          attemptId: "attempt-a",
          nodeId: "build",
          firstEntryId: "a-prompt",
          lastEntryId: "a-response",
          promptEntryId: "a-prompt",
          responseEntryId: "a-response",
        },
        {
          attemptId: "attempt-b",
          nodeId: "build",
          firstEntryId: "b-prompt",
          lastEntryId: "b-response",
          promptEntryId: "b-prompt",
          responseEntryId: "b-response",
        },
      ],
    });
    const isolated = view?.sessionSegments.find(
      (segment) => segment.captureKey === "child:attempt-c",
    );
    expect(isolated?.attempts).toEqual([
      {
        attemptId: "attempt-c",
        nodeId: "review",
        firstEntryId: "c-prompt",
        lastEntryId: "c-response",
        promptEntryId: "c-prompt",
        responseEntryId: "c-response",
      },
    ]);

    expect(store.readChildSessionSegmentCounts(runId, "child-session:build")).toEqual({
      entries: 4,
      events: 12,
    });
    expect(store.readChildSessionSegmentCounts(runId, "child-session:build", "attempt-a")).toEqual({
      entries: 2,
      events: 6,
    });
    expect(store.readChildSessionSegmentCounts(runId, "child-session:build", "attempt-b")).toEqual({
      entries: 2,
      events: 6,
    });
    expect(
      store
        .readChildSessionSegmentEntries(runId, "child-session:build", "attempt-a", {
          start: 0,
          limit: 10,
        })
        .map((item) => item.entry.id),
    ).toEqual(["a-prompt", "a-response"]);
    const entriesB = store.readChildSessionSegmentEntries(
      runId,
      "child-session:build",
      "attempt-b",
      { start: 0, limit: 10 },
    );
    expect(entriesB.map((item) => item.entry.id)).toEqual(["b-prompt", "b-response"]);
    const eventsB = store.readChildSessionSegmentEvents(runId, "child-session:build", "attempt-b", {
      start: 0,
      limit: 10,
    });
    expect(eventsB.map((item) => item.seq)).toEqual([7, 8, 9, 10, 11, 12]);
    expect(eventsB.every((item) => item.owner.kind === "step")).toBe(true);
    expect(
      store
        .readChildSessionSegmentEvents(runId, "child-session:build", "attempt-a", {
          start: 0,
          limit: 10,
        })
        .map((item) => item.seq),
    ).toEqual([1, 2, 3, 4, 5, 6]);

    const checkpoint = store.readChildSessionReplayCheckpoint(runId, {
      segmentKey: "child-session:build",
      attemptId: "attempt-b",
      pageStart: 0,
    }) as { throughSeq: number; messages: unknown[]; diagnostics: string[] };
    expect(checkpoint.throughSeq).toBe(6);
    expect(checkpoint.messages).toEqual([]);
    const replay = reduceSessionEventsFromCheckpoint(
      entriesB,
      eventsB,
      Number.MAX_SAFE_INTEGER,
      checkpoint as never,
    );
    expect(replay.diagnostics.filter((item) => item.includes("sequence gap"))).toEqual([]);
    expect(replay.diagnostics).toContain("earlier session messages are outside this page");
    expect(replay.settledEntryIds).toEqual(["b-response"]);
    expect(replay.messages[0]).toMatchObject({
      messageId: "m-b",
      role: "assistant",
      status: "settled",
      entryId: "b-response",
      blocks: [{ contentIndex: 0, kind: "text", text: "done b" }],
    });

    // Database-only replay after the spool and session directories are gone.
    rmSync(buildDir, { recursive: true, force: true });
    rmSync(third.sessionDir, { recursive: true, force: true });
    expect(
      store
        .readChildSessionSegmentEntries(runId, "child-session:build", "attempt-b", {
          start: 0,
          limit: 10,
        })
        .map((item) => item.entry.id),
    ).toEqual(["b-prompt", "b-response"]);
    expect(store.readChildSessionSegmentSummary(runId, "origin:missing")).toBeNull();
  });

  it("degrades a corrupt capture failure blob instead of breaking the viewer", async () => {
    const store = await newStore("piw-child-corrupt");
    const runId = "run-child-corrupt";
    await seedRun(store, runId);
    const attempt = await seedAttempt(store, { runId, attemptId: "attempt-corrupt" });
    writeSpool(attempt, conversationSpool("x"));
    await store.importCoAgentSession(runId, {
      attemptId: attempt.attemptId,
      segmentKey: "child:attempt-corrupt",
    });
    const corruptHash = store.state.putJson("not-a-failure-object", Date.now());
    store.state.connection
      .prepare(
        `UPDATE session_segments SET status = 'failed', failure_hash = ?
         WHERE run_id = ? AND capture_key = ?`,
      )
      .run(corruptHash, runId, "child:attempt-corrupt");

    const view = store.readRunView(runId, {
      steps: { start: 0, limit: 10 },
      trace: { start: 0, limit: 10 },
      sessionEntries: { start: 0, limit: 10 },
      sessionEvents: { start: 0, limit: 10 },
      settings: { start: 0, limit: 10 },
      followUps: { start: 0, limit: 10 },
      updates: { start: 0, limit: 10 },
      graphCursor: 0,
    });
    const summary = view?.sessionSegments.find(
      (segment) => segment.captureKey === "child:attempt-corrupt",
    );
    expect(summary).toMatchObject({
      session: {
        status: "failed",
        failure: {
          code: "capture_corrupt",
          message: "session capture failure details are unavailable",
        },
      },
      integrity: {
        status: "invalid",
        diagnostics: expect.arrayContaining(["session capture failure details are corrupt"]),
      },
    });
    expect(
      store.readRun(runId)?.sessionSegments.find((segment) => segment.kind === "child")?.capture
        ?.status,
    ).toBe("failed");
  });

  it("serves bounded child pages with strict attempt validation and selector receipts", async () => {
    const store = await newStore("piw-child-pages");
    const runId = "run-child-pages";
    await seedRun(store, runId);
    const dir = await tempDir("piw-child-pages-session");
    const first = await seedAttempt(store, {
      runId,
      attemptId: "attempt-a",
      attemptNumber: 1,
      sessionDir: dir,
      sessionKey: "build",
    });
    const second = await seedAttempt(store, {
      runId,
      attemptId: "attempt-b",
      attemptNumber: 2,
      sessionDir: dir,
      sessionKey: "build",
    });
    writeSpool(first, conversationSpool("a"));
    await store.importCoAgentSession(runId, {
      attemptId: "attempt-a",
      segmentKey: "child-session:build",
    });
    writeSpool(
      second,
      `${conversationSpool("a")}${conversationSpool("b", {
        batch: 3,
        entry: 3,
        event: 7,
        turn: "t-b",
        message: "m-b",
      })}`,
    );
    await store.importCoAgentSession(runId, {
      attemptId: "attempt-b",
      segmentKey: "child-session:build",
    });

    const projectPath = await tempDir("piw-child-pages-project");
    const databasePath = (store.state as unknown as { filePath: string }).filePath;
    const queue = new WorkflowRunQueueStore(databasePath, {
      state: store.state,
      projectPath,
    });
    const serverState = new ServerStateStore(databasePath, { state: store.state });
    const views = new ServerViewStore(
      store.state,
      queue,
      serverState,
      store,
      () => false,
      () => false,
    );
    const entries = views.childPage(runId, {
      kind: "session_entries",
      cursor: 0,
      segmentKey: "child-session:build",
      attemptId: "attempt-b",
    });
    expect(entries).toMatchObject({
      runId,
      kind: "session_entries",
      cursor: 0,
      segmentKey: "child-session:build",
      attemptId: "attempt-b",
      page: { start: 0, total: 2 },
    });
    expect(entries?.page.items.map((item) => (item as { entry: { id: string } }).entry.id)).toEqual(
      ["b-prompt", "b-response"],
    );
    const events = views.childPage(runId, {
      kind: "session_events",
      cursor: 0,
      segmentKey: "child-session:build",
      attemptId: "attempt-b",
    });
    expect(events).toMatchObject({
      segmentKey: "child-session:build",
      attemptId: "attempt-b",
      page: { start: 0, total: 6 },
      replayCheckpoint: { throughSeq: 6 },
    });
    expect(
      events?.page.items.every(
        (item) => (item as { owner: { attemptId: string } }).owner.attemptId === "attempt-b",
      ),
    ).toBe(true);
    expect(() =>
      views.childPage(runId, {
        kind: "session_entries",
        cursor: 0,
        segmentKey: "child-session:build",
        attemptId: "attempt-other",
      }),
    ).toThrow(/not linked/u);
    expect(
      views.childPage(runId, {
        kind: "session_entries",
        cursor: 0,
        segmentKey: "origin:missing",
      }),
    ).toBeNull();
    expect(() =>
      views.childPage(runId, {
        kind: "session_entries",
        cursor: 0,
        segmentKey: "not-a-segment-key",
      }),
    ).toThrow(/Invalid session segment key/u);
    expect(() =>
      views.childPage(runId, {
        kind: "steps",
        cursor: 0,
        segmentKey: "child-session:build",
      }),
    ).toThrow(/only valid for session pages/u);
  });

  it("validates child selector wire fields strictly on the live server protocol", async () => {
    const databasePath = await makeStateDatabasePath("piw-child-server");
    const store = new WorkflowRunStore(databasePath);
    const runId = "run-child-server";
    await seedRun(store, runId);
    const dir = await tempDir("piw-child-server-session");
    const first = await seedAttempt(store, {
      runId,
      attemptId: "attempt-a",
      attemptNumber: 1,
      sessionDir: dir,
      sessionKey: "build",
    });
    const second = await seedAttempt(store, {
      runId,
      attemptId: "attempt-b",
      attemptNumber: 2,
      sessionDir: dir,
      sessionKey: "build",
    });
    writeSpool(first, conversationSpool("a"));
    await store.importCoAgentSession(runId, {
      attemptId: "attempt-a",
      segmentKey: "child-session:build",
    });
    writeSpool(
      second,
      `${conversationSpool("a")}${conversationSpool("b", {
        batch: 3,
        entry: 3,
        event: 7,
        turn: "t-b",
        message: "m-b",
      })}`,
    );
    await store.importCoAgentSession(runId, {
      attemptId: "attempt-b",
      segmentKey: "child-session:build",
    });
    store.close();

    const server = new WorkflowServer({ databasePath, claimPollMs: 10 });
    const client = new WorkflowClient({ databasePath });
    await server.start();
    try {
      const entries = await client.request({
        operation: "view.page",
        runId,
        payload: {
          kind: "session_entries",
          cursor: 0,
          segmentKey: "child-session:build",
          attemptId: "attempt-b",
        },
      });
      expect(entries.outcome).toBe("accepted");
      expect(entries.receipt).toMatchObject({
        schema: "pi-workflows.run-page.v1",
        runId,
        kind: "session_entries",
        cursor: 0,
        segmentKey: "child-session:build",
        attemptId: "attempt-b",
        start: 0,
        total: 2,
      });
      expect(
        (entries.receipt as { items: Array<{ entry: { id: string } }> }).items.map(
          (item) => item.entry.id,
        ),
      ).toEqual(["b-prompt", "b-response"]);

      const events = await client.request({
        operation: "view.page",
        runId,
        payload: {
          kind: "session_events",
          cursor: 0,
          segmentKey: "child-session:build",
          attemptId: "attempt-b",
        },
      });
      expect(events.outcome).toBe("accepted");
      expect(events.receipt).toMatchObject({
        segmentKey: "child-session:build",
        attemptId: "attempt-b",
        start: 0,
        total: 6,
        replayCheckpoint: { throughSeq: 6 },
      });

      const rejected = async (payload: Record<string, unknown>, pattern: RegExp) => {
        const response = await client.request({
          operation: "view.page",
          runId,
          payload: payload as never,
        });
        expect(response.outcome).toBe("rejected");
        expect(response.error).toMatch(pattern);
      };
      await rejected(
        { kind: "session_entries", cursor: 0, attemptId: "attempt-b" },
        /requires segmentKey/u,
      );
      await rejected(
        {
          kind: "session_entries",
          cursor: 0,
          segmentKey: "child-session:build",
          attemptId: "attempt-other",
        },
        /not linked/u,
      );
      await rejected(
        { kind: "steps", cursor: 0, segmentKey: "child-session:build" },
        /only valid for session pages/u,
      );
      await rejected(
        { kind: "session_entries", cursor: 0, segmentKey: "origin:main" },
        /child conversation segment/u,
      );
      await rejected(
        { kind: "session_entries", cursor: 0, segmentKey: "not-a-key" },
        /Invalid session segment key/u,
      );
      const missing = await client.request({
        operation: "view.page",
        runId,
        payload: {
          kind: "session_entries",
          cursor: 0,
          segmentKey: "child:missing-attempt",
        },
      });
      expect(missing.outcome).toBe("notFound");
    } finally {
      await server.stop();
    }
  }, 30_000);

  it("reports missing or deleted session files as unavailable while DB capture still replays", async () => {
    const store = await newStore("piw-child-availability");
    const runId = "run-child-availability";
    await seedRun(store, runId);
    const dir = await tempDir("piw-child-availability-session");
    const sessionFile = path.join(dir, "pi-session.jsonl");
    writeFileSync(sessionFile, '{"type":"session","id":"s1"}\n', "utf8");
    const attempt = await seedAttempt(store, {
      runId,
      attemptId: "attempt-a",
      sessionDir: dir,
      sessionFile,
    });
    writeSpool(attempt, conversationSpool("a"));
    await store.importCoAgentSession(runId, {
      attemptId: "attempt-a",
      segmentKey: "child:attempt-a",
    });

    expect(store.readChildSessionSegmentSummary(runId, "child:attempt-a")).toMatchObject({
      sessionFile,
      sessionFileAvailable: true,
      sessionResumeCommand: `pi --session ${sessionFile}`,
    });
    expect(
      store
        .readRun(runId)
        ?.sessionSegments.find((segment) => segment.captureKey === "child:attempt-a"),
    ).toMatchObject({ sessionFileAvailable: true });

    const databasePath = (store.state as unknown as { filePath: string }).filePath;
    const queue = {
      getWorkflowRunView: (candidate: string) =>
        candidate === runId
          ? {
              runId,
              workflowName: workflow.name,
              workflowSourceRef: "builtin:echo",
              workflowSource: {
                root: { kind: "builtin", id: "echo", revision: "test" },
                mounted: [],
              },
              initialized: true,
              definitionDigest: "digest",
              runStateStatus: "completed",
              paused: false,
              status: "completed",
              originSessionId: null,
              executionMode: "headless",
              parentRunId: null,
              rootRunId: runId,
              lineageKind: null,
              restartNumber: 0,
              parentRunRevision: null,
              errorCode: null,
              errorMessage: null,
              createdAt: NOW,
              updatedAt: NOW,
              startedAt: NOW,
              finishedAt: NOW,
            }
          : undefined,
    } as unknown as WorkflowRunQueueStore;
    const serverState = new ServerStateStore(databasePath, { state: store.state });
    const views = new ServerViewStore(
      store.state,
      queue,
      serverState,
      store,
      () => false,
      () => false,
    );
    const cachedView = views.run(runId);
    if (cachedView === null) throw new Error("cached run view is missing");
    const cachedSegment = (
      cachedView.session as { segments: Array<{ sessionFileAvailable: boolean }> }
    ).segments.find((segment) => segment.sessionFileAvailable === true);
    expect(cachedSegment?.sessionFileAvailable).toBe(true);

    unlinkSync(sessionFile);
    const afterDelete = store.readChildSessionSegmentSummary(runId, "child:attempt-a");
    expect(afterDelete).toMatchObject({
      sessionFile,
      sessionFileAvailable: false,
      session: { status: "complete", entryCount: 2 },
    });
    expect(afterDelete?.sessionResumeCommand).toBe(`pi --session ${sessionFile}`);
    // Same cached run revision: availability is refreshed on every read.
    const refreshed = views.run(runId);
    if (refreshed === null) throw new Error("refreshed run view is missing");
    const refreshedSegment = (
      refreshed.session as { segments: Array<{ sessionFileAvailable: boolean }> }
    ).segments[0];
    expect(refreshed.revision).toBe(cachedView.revision);
    expect(refreshedSegment?.sessionFileAvailable).toBe(false);
    expect(views.page(runId, { kind: "steps", cursor: 0 })).toMatchObject({
      session: { segments: [{ sessionFileAvailable: false }] },
    });
    expect(
      store
        .readChildSessionSegmentEntries(runId, "child:attempt-a", "attempt-a", {
          start: 0,
          limit: 10,
        })
        .map((entry) => entry.entry.id),
    ).toEqual(["a-prompt", "a-response"]);
    expect(store.readChildSessionSegmentCounts(runId, "child:attempt-a", "attempt-a")).toEqual({
      entries: 2,
      events: 6,
    });
  });
});
