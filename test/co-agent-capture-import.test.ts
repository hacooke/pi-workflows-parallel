import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { InboxStore, WaitSnapshot } from "@hacooke/pi-co-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
  CO_AGENT_CAPTURE_SPOOL_SCHEMA,
  encodeCoAgentCaptureBatch,
  type CoAgentCaptureBatch,
} from "../src/workflows/co-agent/capture.js";
import type { CoAgentClient } from "../src/workflows/co-agent/client.js";
import { coAgentOrchestratorKey } from "../src/workflows/co-agent/naming.js";
import {
  coAgentPersistentSessionId,
  coAgentSessionId,
  coAgentSessionSpoolFile,
} from "../src/workflows/co-agent/session.js";
import { coAgent, compute, defineWorkflow } from "../src/workflows/definition.js";
import { WorkflowEngine } from "../src/workflows/engine.js";
import { reduceSessionEvents } from "../src/workflows/session-reducer.js";
import { RUN_STATE_SCHEMA, WorkflowRunStore } from "../src/workflows/store.js";
import { CO_AGENT_REPORT_SCHEMA, type WorkflowRunState } from "../src/workflows/types.js";
import { createTestInboxStore, resultErr, resultOk } from "./co-agent-helpers.js";
import { makeStateDatabasePath } from "./helpers.js";

const NOW = "2026-12-12T10:00:00.000Z";

const workflow = defineWorkflow({
  name: "capture-import",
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

async function newStore(prefix: string): Promise<WorkflowRunStore> {
  const store = new WorkflowRunStore(await makeStateDatabasePath(`capture-${prefix}`));
  stores.push(store);
  return store;
}

async function tempDir(prefix: string): Promise<string> {
  return await mkdtemp(path.join(os.tmpdir(), `piw-${prefix}-`));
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
    closed?: boolean;
    sessionKey?: string;
    sessionId?: string;
    sessionFile?: string;
  },
): Promise<AttemptFixture> {
  const nodeId = input.nodeId ?? "work";
  const sessionId =
    input.sessionId ??
    (input.sessionKey === undefined
      ? coAgentSessionId({
          runId: input.runId,
          nodeId,
          attemptId: input.attemptId,
        })
      : coAgentPersistentSessionId({
          runId: input.runId,
          sessionKey: input.sessionKey,
        }));
  const sessionDir = input.sessionDir ?? (await tempDir("capture-session"));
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
       ) VALUES (?, ?, ?, ?, 'agent', 'completed', ?, ?, ?, ?)`,
    )
    .run(input.attemptId, input.runId, nodeId, input.attemptNumber ?? 1, now, now, now, now);
  store.state.connection
    .prepare(
      `INSERT INTO co_agent_attempts(
         attempt_id, run_id, node_id, session_key, terminal_name, orchestrator_key,
         session_id, session_dir, session_file, launch_status, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      input.closed === true ? "closed" : "launched",
      now,
    );
  const spoolFile = coAgentSessionSpoolFile({ sessionId, sessionDir });
  return {
    runId: input.runId,
    attemptId: input.attemptId,
    nodeId,
    sessionId,
    sessionDir,
    spoolFile,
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
    message: { role: "user", content: "do" },
  };
  const response = {
    id: `${prefix}-response`,
    type: "message",
    message: { role: "assistant", content: [{ type: "text", text: "done" }] },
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
          payload: { type: "text_end", contentIndex: 0, content: "done" },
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
          payload: { turnIndex: 1, messageId, toolCallIds: [] },
        },
      ],
    }),
  ]);
}

function attemptLinks(store: WorkflowRunStore, attemptId: string): Record<string, string> {
  const rows = store.state.connection
    .prepare(
      `SELECT role, entry_id AS entryId FROM attempt_entries WHERE attempt_id = ? ORDER BY role`,
    )
    .all(attemptId) as Array<{ role: string; entryId: string }>;
  return Object.fromEntries(rows.map((row) => [row.role, row.entryId]));
}

describe("co-agent child capture import", () => {
  it("imports batches into isolated child segments with attempt links and replay", async () => {
    const store = await newStore("import-main");
    const runId = "run-import";
    await seedRun(store, runId);
    const sessionDir = await tempDir("capture-main-session");
    const first = await seedAttempt(store, {
      runId,
      attemptId: "attempt-a",
      nodeId: "review",
      attemptNumber: 1,
      sessionDir,
    });
    const second = await seedAttempt(store, {
      runId,
      attemptId: "attempt-b",
      nodeId: "implement",
      attemptNumber: 2,
      sessionDir,
    });
    writeSpool(first, conversationSpool("a"));
    writeSpool(second, conversationSpool("b"));

    const firstResult = await store.importCoAgentSession(runId, {
      attemptId: first.attemptId,
      segmentKey: `child:${first.attemptId}`,
    });
    expect(firstResult).toMatchObject({
      attemptId: "attempt-a",
      segmentKey: "child:attempt-a",
      status: "complete",
      importedEntries: 2,
      importedEvents: 6,
      entryCount: 2,
      eventCount: 6,
    });
    const secondResult = await store.importCoAgentSession(runId, {
      attemptId: second.attemptId,
      segmentKey: `child:${second.attemptId}`,
    });
    expect(secondResult).toMatchObject({
      status: "complete",
      importedEntries: 2,
      importedEvents: 6,
    });

    expect(attemptLinks(store, "attempt-a")).toEqual({
      first: "a-prompt",
      last: "a-response",
      prompt: "a-prompt",
      response: "a-response",
    });
    expect(attemptLinks(store, "attempt-b")).toEqual({
      first: "b-prompt",
      last: "b-response",
      prompt: "b-prompt",
      response: "b-response",
    });

    const loaded = store.readRun(runId);
    expect(loaded?.state.status).toBe("running");
    const childA = loaded?.sessionSegments.find(
      (segment) => segment.captureKey === "child:attempt-a",
    );
    const childB = loaded?.sessionSegments.find(
      (segment) => segment.captureKey === "child:attempt-b",
    );
    expect(childA).toMatchObject({
      kind: "child",
      attemptId: "attempt-a",
      nodeId: "review",
      sessionId: first.sessionId,
      capture: { status: "complete", entryCount: 2, eventCount: 6 },
      integrity: { status: "complete", diagnostics: [] },
    });
    expect(childA?.entries.map((item) => item.entry.id)).toEqual(["a-prompt", "a-response"]);
    expect(childA?.entries.every((item) => item.owner.kind === "step")).toBe(true);
    expect(childA?.entries[0]?.owner).toEqual({
      kind: "step",
      nodeId: "review",
      attemptId: "attempt-a",
    });
    expect(childB?.entries.map((item) => item.entry.id)).toEqual(["b-prompt", "b-response"]);
    expect(childB?.entries[0]?.owner).toEqual({
      kind: "step",
      nodeId: "implement",
      attemptId: "attempt-b",
    });
    expect(loaded?.sessionEntries).toEqual([]);

    // The execution view exposes only the segment summaries, never child tails.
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
    expect(view?.sessionSegments.map((segment) => segment.captureKey)).toEqual([
      "child:attempt-a",
      "child:attempt-b",
    ]);
    expect(view?.sessionCapture).toBeNull();
    expect(view?.sessionEntries).toEqual([]);

    // Replay from the workflow database alone after the spool and session dirs are gone.
    rmSync(sessionDir, { recursive: true, force: true });
    const replaySegment = store
      .readRun(runId)
      ?.sessionSegments.find((segment) => segment.captureKey === "child:attempt-a");
    const replay = reduceSessionEvents(replaySegment?.entries ?? [], replaySegment?.events ?? []);
    expect(replay.diagnostics).toEqual([]);
    expect(replay.settledEntryIds).toEqual(["a-response"]);
    expect(replay.messages).toEqual([
      {
        messageId: "m1",
        role: "assistant",
        status: "settled",
        entryId: "a-response",
        blocks: [{ contentIndex: 0, kind: "text", text: "done" }],
      },
    ]);
  });

  it("records corrupt, gap, torn, missing, unreadable, and oversized spools without failing the run", async () => {
    const store = await newStore("import-failures");
    const runId = "run-failures";
    await seedRun(store, runId);
    const sessionDir = await tempDir("capture-failure-session");
    const validPrefix = encode([
      batch({
        seq: 1,
        entries: [
          {
            seq: 1,
            at: NOW,
            entry: { id: "prefix-entry", message: { role: "user", content: "hi" } },
          },
        ],
        events: [
          { seq: 1, at: NOW, turnId: "t1", type: "turn_started", payload: { turnIndex: 1 } },
        ],
      }),
    ]);

    const corrupt = await seedAttempt(store, {
      runId,
      attemptId: "attempt-corrupt",
      attemptNumber: 1,
      sessionDir,
    });
    writeSpool(corrupt, `${validPrefix}not-json\n`);
    expect(
      await store.importCoAgentSession(runId, {
        attemptId: corrupt.attemptId,
        segmentKey: `child:${corrupt.attemptId}`,
      }),
    ).toMatchObject({
      status: "failed",
      importedEntries: 1,
      failure: { code: "spool_corrupt" },
    });

    const gap = await seedAttempt(store, {
      runId,
      attemptId: "attempt-gap",
      attemptNumber: 2,
      sessionDir,
    });
    writeSpool(
      gap,
      `${validPrefix}${encode([
        batch({
          seq: 3,
          entries: [
            {
              seq: 2,
              at: NOW,
              entry: { id: "gap-entry", message: { role: "assistant" } },
            },
          ],
          events: [
            {
              seq: 2,
              at: NOW,
              turnId: "t1",
              type: "turn_finished",
              payload: { turnIndex: 1, toolCallIds: [] },
            },
          ],
        }),
      ])}`,
    );
    expect(
      await store.importCoAgentSession(runId, {
        attemptId: gap.attemptId,
        segmentKey: `child:${gap.attemptId}`,
      }),
    ).toMatchObject({
      status: "failed",
      importedEntries: 1,
      failure: { code: "sequence_gap" },
    });

    const torn = await seedAttempt(store, {
      runId,
      attemptId: "attempt-torn",
      attemptNumber: 3,
      sessionDir,
    });
    writeSpool(torn, `${validPrefix}{"schema":"torn`);
    const tornResult = await store.importCoAgentSession(runId, {
      attemptId: torn.attemptId,
      segmentKey: `child:${torn.attemptId}`,
    });
    expect(tornResult).toMatchObject({
      status: "complete",
      importedEntries: 1,
      importedEvents: 1,
    });
    expect(tornResult.failure).toBeUndefined();

    const missing = await seedAttempt(store, {
      runId,
      attemptId: "attempt-missing",
      attemptNumber: 4,
      sessionDir,
    });
    expect(
      await store.importCoAgentSession(runId, {
        attemptId: missing.attemptId,
        segmentKey: `child:${missing.attemptId}`,
      }),
    ).toMatchObject({
      status: "failed",
      entryCount: 0,
      failure: { code: "spool_missing" },
    });

    const unreadable = await seedAttempt(store, {
      runId,
      attemptId: "attempt-unreadable",
      attemptNumber: 5,
      sessionDir,
    });
    mkdirSync(unreadable.spoolFile, { recursive: true });
    expect(
      await store.importCoAgentSession(runId, {
        attemptId: unreadable.attemptId,
        segmentKey: `child:${unreadable.attemptId}`,
      }),
    ).toMatchObject({ status: "failed", failure: { code: "spool_unreadable" } });

    const oversized = await seedAttempt(store, {
      runId,
      attemptId: "attempt-oversized",
      attemptNumber: 6,
      sessionDir,
    });
    writeSpool(
      oversized,
      `${JSON.stringify(
        batch({
          seq: 1,
          entries: [
            {
              seq: 1,
              at: NOW,
              entry: { id: "big", message: { role: "assistant", content: "x".repeat(70 * 1024) } },
            },
          ],
        }),
      )}\n`,
    );
    expect(
      await store.importCoAgentSession(runId, {
        attemptId: oversized.attemptId,
        segmentKey: `child:${oversized.attemptId}`,
      }),
    ).toMatchObject({ status: "failed", failure: { code: "data_too_large" } });

    const hugeLine = await seedAttempt(store, {
      runId,
      attemptId: "attempt-line",
      attemptNumber: 7,
      sessionDir,
    });
    writeSpool(hugeLine, `${"x".repeat(1024 * 1024 + 1)}\n`);
    expect(
      await store.importCoAgentSession(runId, {
        attemptId: hugeLine.attemptId,
        segmentKey: `child:${hugeLine.attemptId}`,
      }),
    ).toMatchObject({ status: "failed", failure: { code: "event_too_large" } });

    const loaded = store.readRun(runId);
    expect(loaded?.state.status).toBe("running");
    for (const segment of loaded?.sessionSegments ?? []) {
      if (segment.capture?.status === "failed") {
        expect(segment.capture.failure?.message.length).toBeLessThanOrEqual(4096);
        expect(segment.integrity.status).toBe("failed");
      }
    }
  });

  it("is idempotent, accepts a closed attempt, and rejects conflicting or foreign imports", async () => {
    const store = await newStore("import-idempotent");
    const runId = "run-idempotent";
    const otherRunId = "run-other";
    await seedRun(store, runId);
    await seedRun(store, otherRunId);
    const sessionDir = await tempDir("capture-idempotent-session");
    const attempt = await seedAttempt(store, {
      runId,
      attemptId: "attempt-idem",
      sessionDir,
      closed: true,
    });
    writeSpool(attempt, conversationSpool("idem"));
    const first = await store.importCoAgentSession(runId, {
      attemptId: attempt.attemptId,
      segmentKey: `child:${attempt.attemptId}`,
    });
    expect(first.importedEntries).toBe(2);
    const second = await store.importCoAgentSession(runId, {
      attemptId: attempt.attemptId,
      segmentKey: `child:${attempt.attemptId}`,
    });
    expect(second).toMatchObject({
      status: "complete",
      importedEntries: 0,
      importedEvents: 0,
      entryCount: 2,
      eventCount: 6,
    });
    expect(attemptLinks(store, attempt.attemptId)).toEqual({
      first: "idem-prompt",
      last: "idem-response",
      prompt: "idem-prompt",
      response: "idem-response",
    });
    const entryCount = store.state.connection
      .prepare("SELECT COUNT(*) AS count FROM session_entries WHERE run_id = ?")
      .get(runId);
    expect(entryCount).toEqual({ count: 2 });

    // Conflicting replay of the same sequence rejects and leaves the imported rows untouched.
    const prompt = {
      id: "idem-prompt",
      type: "message",
      message: { role: "user", content: "changed" },
    };
    writeSpool(
      attempt,
      encode([
        batch({
          seq: 1,
          entries: [{ seq: 1, at: NOW, entry: prompt }],
          events: [
            { seq: 1, at: NOW, turnId: "t1", type: "turn_started", payload: { turnIndex: 1 } },
          ],
        }),
      ]),
    );
    await expect(
      store.importCoAgentSession(runId, {
        attemptId: attempt.attemptId,
        segmentKey: `child:${attempt.attemptId}`,
      }),
    ).rejects.toThrow(/replay conflicts/u);

    const foreign = await seedAttempt(store, {
      runId: otherRunId,
      attemptId: "attempt-foreign",
      sessionDir,
    });
    await expect(
      store.importCoAgentSession(runId, {
        attemptId: foreign.attemptId,
        segmentKey: `child:${foreign.attemptId}`,
      }),
    ).rejects.toThrow(/does not belong to run/u);
    await expect(
      store.importCoAgentSession(runId, {
        attemptId: attempt.attemptId,
        segmentKey: `origin:${attempt.attemptId}`,
      }),
    ).rejects.toThrow(/child segment key/u);
    await expect(
      store.importCoAgentSession(runId, {
        attemptId: attempt.attemptId,
        segmentKey: "child:other-attempt",
      }),
    ).rejects.toThrow(/does not belong to attempt/u);
  });

  it("keeps one shared child-session segment across attempts with separate ranges and sticky failure", async () => {
    const store = await newStore("import-persistent");
    const runId = "run-persistent";
    await seedRun(store, runId);
    const sessionDir = await tempDir("capture-persistent-session");
    const sessionKey = "build";
    const sessionId = coAgentPersistentSessionId({ runId, sessionKey });
    const sessionFile = path.join(sessionDir, `${sessionId}.jsonl`);
    const first = await seedAttempt(store, {
      runId,
      attemptId: "attempt-build-1",
      nodeId: sessionKey,
      attemptNumber: 1,
      sessionDir,
      sessionKey,
      sessionId,
      sessionFile,
      closed: true,
    });
    const second = await seedAttempt(store, {
      runId,
      attemptId: "attempt-build-2",
      nodeId: sessionKey,
      attemptNumber: 2,
      sessionDir,
      sessionKey,
      sessionId,
      sessionFile,
      closed: true,
    });
    const third = await seedAttempt(store, {
      runId,
      attemptId: "attempt-build-3",
      nodeId: sessionKey,
      attemptNumber: 3,
      sessionDir,
      sessionKey,
      sessionId,
      sessionFile,
      closed: true,
    });

    writeSpool(first, conversationSpool("a"));
    const firstResult = await store.importCoAgentSession(runId, {
      attemptId: first.attemptId,
      segmentKey: `child-session:${sessionKey}`,
    });
    expect(firstResult).toMatchObject({
      attemptId: first.attemptId,
      segmentKey: `child-session:${sessionKey}`,
      status: "complete",
      importedEntries: 2,
      entryCount: 2,
    });
    await expect(
      store.importCoAgentSession(runId, {
        attemptId: first.attemptId,
        segmentKey: `child:${first.attemptId}`,
      }),
    ).rejects.toThrow(/requires segment child-session:build/u);

    // The resumed attempt appends to the same spool; the shared segment keeps
    // both attempts' entries and their own link ranges.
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
    const secondResult = await store.importCoAgentSession(runId, {
      attemptId: second.attemptId,
      segmentKey: `child-session:${sessionKey}`,
    });
    expect(secondResult).toMatchObject({
      status: "complete",
      importedEntries: 2,
      importedEvents: 6,
      entryCount: 4,
      eventCount: 12,
    });
    expect(attemptLinks(store, first.attemptId)).toEqual({
      first: "a-prompt",
      last: "a-response",
      prompt: "a-prompt",
      response: "a-response",
    });
    expect(attemptLinks(store, second.attemptId)).toEqual({
      first: "b-prompt",
      last: "b-response",
      prompt: "b-prompt",
      response: "b-response",
    });
    const shared = store
      .readRun(runId)
      ?.sessionSegments.find((segment) => segment.captureKey === `child-session:${sessionKey}`);
    expect(shared).toMatchObject({
      kind: "child",
      captureKey: `child-session:${sessionKey}`,
      attemptId: null,
      nodeId: sessionKey,
      sessionId,
      sessionKey,
      sessionFile,
      sessionResumeCommand: `pi --session ${sessionFile}`,
      capture: { status: "complete", entryCount: 4, eventCount: 12 },
      integrity: { status: "complete", diagnostics: [] },
    });
    expect(shared?.entries.map((item) => item.entry.id)).toEqual([
      "a-prompt",
      "a-response",
      "b-prompt",
      "b-response",
    ]);
    expect(shared?.entries.map((item) => item.owner)).toEqual([
      { kind: "step", nodeId: sessionKey, attemptId: first.attemptId },
      { kind: "step", nodeId: sessionKey, attemptId: first.attemptId },
      { kind: "step", nodeId: sessionKey, attemptId: second.attemptId },
      { kind: "step", nodeId: sessionKey, attemptId: second.attemptId },
    ]);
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
    expect(
      view?.sessionSegments.find((segment) => segment.captureKey === `child-session:${sessionKey}`),
    ).toMatchObject({
      sessionKey,
      sessionFile,
      sessionResumeCommand: `pi --session ${sessionFile}`,
    });

    // A later failed import can move the shared segment complete -> failed
    // without touching prior entries or ranges, and failure stays sticky.
    writeSpool(
      third,
      `${conversationSpool("a")}${conversationSpool("b", {
        batch: 3,
        entry: 3,
        event: 7,
        turn: "t-b",
        message: "m-b",
      })}not-json\n`,
    );
    const failed = await store.importCoAgentSession(runId, {
      attemptId: third.attemptId,
      segmentKey: `child-session:${sessionKey}`,
    });
    expect(failed).toMatchObject({
      status: "failed",
      importedEntries: 0,
      failure: { code: "spool_corrupt" },
    });
    expect(attemptLinks(store, first.attemptId)).toEqual({
      first: "a-prompt",
      last: "a-response",
      prompt: "a-prompt",
      response: "a-response",
    });
    expect(attemptLinks(store, second.attemptId)).toEqual({
      first: "b-prompt",
      last: "b-response",
      prompt: "b-prompt",
      response: "b-response",
    });
    const failedSegment = store
      .readRun(runId)
      ?.sessionSegments.find((segment) => segment.captureKey === `child-session:${sessionKey}`);
    expect(failedSegment?.capture?.status).toBe("failed");
    expect(failedSegment?.entries).toHaveLength(4);

    // A later valid spool imports its own data but never clears the failure.
    writeSpool(
      third,
      `${conversationSpool("a")}${conversationSpool("b", {
        batch: 3,
        entry: 3,
        event: 7,
        turn: "t-b",
        message: "m-b",
      })}${conversationSpool("c", {
        batch: 5,
        entry: 5,
        event: 13,
        turn: "t-c",
        message: "m-c",
      })}`,
    );
    const afterValid = await store.importCoAgentSession(runId, {
      attemptId: third.attemptId,
      segmentKey: `child-session:${sessionKey}`,
    });
    expect(afterValid.status).toBe("failed");
    expect(afterValid.importedEntries).toBe(2);
    expect(attemptLinks(store, third.attemptId)).toEqual({
      first: "c-prompt",
      last: "c-response",
      prompt: "c-prompt",
      response: "c-response",
    });
  });

  it("records a failed child segment without failing a real WorkflowEngine run", async () => {
    const projectDir = await tempDir("capture-engine-project");
    const sessionDir = await tempDir("capture-engine-session");
    const workflowDef = defineWorkflow({
      name: "capture-engine",
      startAt: "work",
      nodes: {
        work: coAgent({
          role: "worker",
          prompt: () => "do the work",
          projectCwd: projectDir,
          reportData: "none",
        }),
      },
      edges: [],
    });

    const runEngine = async (
      runId: string,
      writeSpoolBeforeReport: boolean,
    ): Promise<{ store: WorkflowRunStore; status: string }> => {
      const inbox: InboxStore = await createTestInboxStore("capture-engine-inbox");
      let childKey = "";
      let spoolDir = "";
      let sessionId = "";
      const client: CoAgentClient = {
        spawn: async (params) => {
          childKey = "child-capture";
          spoolDir = params.env?.["PI_WORKFLOWS_CO_AGENT_SESSION_SPOOL"] ?? "";
          const piArgs = params.piArgs ?? [];
          const idIndex = piArgs.indexOf("--session-id");
          sessionId = idIndex >= 0 ? (piArgs[idIndex + 1] ?? "") : "";
          return resultOk({
            backendId: "be-1",
            terminalName: "co-agent-child-capture",
            inboxKey: childKey,
            status: "running",
          });
        },
        message: async () => resultErr("not used"),
        wait: async () => {
          if (writeSpoolBeforeReport) {
            mkdirSync(spoolDir, { recursive: true });
            writeFileSync(
              path.join(spoolDir, `${sessionId}.jsonl`),
              encode([
                batch({
                  seq: 1,
                  entries: [
                    {
                      seq: 1,
                      at: NOW,
                      entry: {
                        id: "engine-child-entry",
                        message: { role: "assistant", content: "done" },
                      },
                    },
                  ],
                  events: [
                    {
                      seq: 1,
                      at: NOW,
                      turnId: "t1",
                      type: "turn_started",
                      payload: { turnIndex: 1 },
                    },
                  ],
                }),
              ]),
            );
          }
          await inbox.send(coAgentOrchestratorKey(runId), {
            from: childKey,
            fromKey: childKey,
            type: "report",
            body: JSON.stringify({
              schema: CO_AGENT_REPORT_SCHEMA,
              state: "completed",
              message: "finished",
            }),
            taskId: childKey,
          });
          const snapshot: WaitSnapshot = {
            kind: "success",
            timedOut: false,
            interruptedByUser: false,
            state: "live",
            agentStatus: "idle",
          };
          return resultOk(snapshot);
        },
        close: async (backendId) =>
          resultOk({ identity: { backendId, status: "killed" }, content: undefined }),
        interrupt: async () => resultOk(undefined),
        getTerminal: async () =>
          resultOk({
            address: "be-1",
            name: "co-agent-child-capture",
            state: "live",
          }),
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
      const store = await newStore(`engine-${runId}`);
      const engine = new WorkflowEngine({
        store,
        executor: {
          runAgentStep: async () => {
            throw new Error("not an agent step");
          },
        },
        coAgent: {
          client,
          waitSliceMs: 20,
          sessionDir,
          sessionEnv: {},
        },
      });
      const result = await engine.run(workflowDef, {}, { runId });
      return { store, status: result.state.status };
    };

    const complete = await runEngine("run-engine-complete", true);
    expect(complete.status).toBe("completed");
    const completeSegment = complete.store
      .readRun("run-engine-complete")
      ?.sessionSegments.find((segment) => segment.kind === "child");
    expect(completeSegment).toMatchObject({
      capture: { status: "complete", entryCount: 1, eventCount: 1 },
      integrity: { status: "complete" },
    });
    expect(completeSegment?.entries.map((item) => item.entry.id)).toEqual(["engine-child-entry"]);

    const failed = await runEngine("run-engine-failed-capture", false);
    expect(failed.status).toBe("completed");
    const failedSegment = failed.store
      .readRun("run-engine-failed-capture")
      ?.sessionSegments.find((segment) => segment.kind === "child");
    expect(failedSegment).toMatchObject({
      capture: { status: "failed", failure: { code: "spool_missing" } },
      integrity: { status: "failed" },
    });
    expect(failed.store.readRun("run-engine-failed-capture")?.state.status).toBe("completed");
  }, 30_000);
});
