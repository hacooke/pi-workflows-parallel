import { describe, expect, it } from "vitest";
import { SessionRecorder } from "../src/extension/recorder.js";
import { StateDatabase } from "../src/state/database.js";
import { readViewerDeltas } from "../src/state/viewer.js";
import { agent, assistantMessage, compute, defineWorkflow } from "../src/workflows/definition.js";
import { WorkflowEngine } from "../src/workflows/engine.js";
import {
  RUN_STATE_SCHEMA,
  SESSION_BINDING_SCHEMA,
  SESSION_CAPTURE_SCHEMA,
  SESSION_EVENT_SCHEMA,
  WorkflowRunStore,
  decodeSessionSegmentKey,
  encodeSessionSegmentKey,
} from "../src/workflows/store.js";
import type { WorkflowRunState } from "../src/workflows/types.js";
import { makeStateDatabasePath } from "./helpers.js";

const workflow = defineWorkflow({
  name: "attribution",
  startAt: "work",
  nodes: { work: compute({ run: () => true }) },
  edges: [],
});

function runState(runId: string, terminal = false): WorkflowRunState {
  const now = new Date().toISOString();
  return {
    schema: RUN_STATE_SCHEMA,
    traceSeq: 0,
    runId,
    workflowName: workflow.name,
    startedAt: now,
    updatedAt: now,
    status: terminal ? "completed" : "running",
    ...(terminal ? { finishedAt: now } : {}),
    input: {},
    outputs: {},
    results: {},
    steps: [],
    updates: [],
  };
}

function binding(runId: string, sessionId: string) {
  return {
    schema: SESSION_BINDING_SCHEMA,
    runId,
    piSessionId: sessionId,
    cwd: "/tmp/project",
    boundAt: new Date().toISOString(),
  } as const;
}

function context(branch: Array<Record<string, unknown> & { id: string }>, sessionId: string) {
  return {
    cwd: "/tmp/project",
    ui: { notify: () => undefined },
    sessionManager: {
      getLeafId: () => branch.at(-1)?.id ?? null,
      getSessionFile: () => "/tmp/session.jsonl",
      getSessionId: () => sessionId,
      getBranch: () => branch,
    },
  } as never;
}

function contract(runId: string, nodeId = "work", attemptId = "attempt-1") {
  return {
    runId,
    workflowName: workflow.name,
    nodeId,
    attemptId,
    completion: "submit",
  } as never;
}

function viewRanges() {
  const range = { start: 0, limit: 1_000 };
  return {
    steps: range,
    trace: range,
    sessionEntries: range,
    sessionEvents: range,
    settings: range,
    followUps: range,
    updates: range,
    graphCursor: 0,
  };
}

describe("session attribution", () => {
  it("records the post-workflow turn in its own terminal segment outside the execution view", async () => {
    const databasePath = await makeStateDatabasePath("session-attribution-post-workflow");
    const store = new WorkflowRunStore(databasePath);
    const runId = "run-post-workflow";
    await store.initializeRun(workflow, runState(runId, true));
    const branch: Array<Record<string, unknown> & { id: string }> = [
      { id: "root", message: { role: "user", content: "start" } },
    ];
    const ctx = context(branch, "origin-session");

    const origin = new SessionRecorder(store, runId, { kind: "origin" });
    await origin.bind(ctx);
    branch.push({
      id: "step-prompt",
      type: "custom_message",
      customType: "pi-workflows-step",
      details: { workflowMessageId: "step-message" },
      message: { role: "user", content: "run" },
    });
    origin.beginAttempt(contract(runId), ctx, "step-message");
    branch.push({ id: "step-assistant", message: { role: "assistant", content: "done" } });
    await origin.record(ctx);
    await origin.stop();

    const postWorkflow = new SessionRecorder(store, runId, { kind: "postWorkflow" });
    await postWorkflow.bind(ctx);
    // Entries appended after binding but before the terminal message is
    // delivered belong to no post-workflow message range and are skipped.
    branch.push({ id: "pre-terminal-noise", message: { role: "assistant", content: "noise" } });
    postWorkflow.setOwner({ kind: "postWorkflow" }, ctx, "terminal-message");
    branch.push({
      id: "terminal-prompt",
      type: "custom_message",
      customType: "pi-workflows-terminal",
      details: { workflowMessageId: "terminal-message" },
      message: { role: "user", content: "explain" },
    });
    branch.push({ id: "terminal-assistant", message: { role: "assistant", content: "summary" } });
    postWorkflow.settleAttempt(ctx);
    branch.push({ id: "operator-entry", message: { role: "user", content: "cleanup" } });
    await postWorkflow.record(ctx);
    await postWorkflow.stop();

    const loaded = store.readRun(runId);
    expect(loaded).not.toBeNull();
    expect(loaded?.sessionEntries.map((record) => record.entry.id)).toEqual([
      "step-prompt",
      "step-assistant",
    ]);
    expect(loaded?.sessionEntries.map((record) => record.owner)).toEqual([
      { kind: "step", nodeId: "work", attemptId: "attempt-1" },
      { kind: "step", nodeId: "work", attemptId: "attempt-1" },
    ]);
    const post = loaded?.sessionSegments.find((segment) => segment.kind === "postWorkflow");
    expect(post).toBeDefined();
    expect(post?.captureKey).toBe("postWorkflow");
    expect(post?.attemptId).toBeNull();
    expect(post?.nodeId).toBeNull();
    expect(post?.capture).toMatchObject({ status: "complete", entryCount: 3, eventCount: 0 });
    expect(post?.entries.map((record) => record.entry.id)).toEqual([
      "terminal-prompt",
      "terminal-assistant",
      "operator-entry",
    ]);
    expect(post?.entries.some((record) => record.entry.id === "pre-terminal-noise")).toBe(false);
    expect(post?.entries.map((record) => record.owner)).toEqual([
      { kind: "postWorkflow" },
      { kind: "postWorkflow" },
      { kind: "operator" },
    ]);
    expect(loaded?.sessionCapture).toMatchObject({ status: "complete", entryCount: 2 });

    const view = store.readRunView(runId, viewRanges());
    expect(view?.sessionEntries.map((record) => record.entry.id)).toEqual([
      "step-prompt",
      "step-assistant",
    ]);
    const summary = view?.sessionSegments.find((segment) => segment.kind === "postWorkflow");
    expect(summary).toMatchObject({
      kind: "postWorkflow",
      captureKey: "postWorkflow",
      attemptId: null,
      nodeId: null,
      sessionId: "origin-session",
      session: { status: "complete", entryCount: 3, eventCount: 0 },
    });
    expect(
      view?.sessionSegments.find(
        (segment) => segment.kind === "origin" && segment.captureKey === null,
      )?.session,
    ).toMatchObject({ status: "complete", entryCount: 2 });
    store.close();
  });

  it("tags supervisor cleanup as post-workflow or operator and never attributes an unowned entry to a step", async () => {
    const databasePath = await makeStateDatabasePath("session-attribution-owners");
    const store = new WorkflowRunStore(databasePath);
    const interactiveWorkflow = defineWorkflow({
      name: "unowned-step-entries",
      startAt: "present",
      nodes: {
        present: agent({
          prompt: () => "answer",
          expectedOutput: assistantMessage(),
        }),
      },
      edges: [],
    });
    let bound = false;
    const result = await new WorkflowEngine({
      store,
      executor: {
        assistantMessageMode: "visible",
        runAgentStep: async (request) => {
          if (!bound) {
            bound = true;
            await store.writeSessionBinding(
              request.contract.runId,
              binding(request.contract.runId, "session-owners"),
            );
          }
          await store.appendSessionEntry(request.contract.runId, {
            entry: {
              id: "unowned-prompt",
              type: "custom_message",
              customType: "pi-workflows-step",
              details: { contract: { attemptId: request.contract.attemptId } },
            },
            owner: { kind: "operator" },
          });
          await store.appendSessionEntry(request.contract.runId, {
            entry: {
              id: "unowned-response",
              type: "message",
              message: {
                role: "assistant",
                stopReason: "stop",
                content: [{ type: "text", text: "visible" }],
              },
            },
            owner: { kind: "postWorkflow" },
          });
          return {
            output: "visible",
            assistantMessage: { sha256: "unused", entryId: "unowned-response" },
            conversation: { firstEntryId: "unowned-prompt", lastEntryId: "unowned-response" },
          };
        },
      },
    }).run(interactiveWorkflow, {});
    expect(result.state.status).toBe("completed");
    expect(
      store.state.connection.prepare("SELECT count(*) AS count FROM attempt_entries").get(),
    ).toEqual({ count: 0 });
    const loaded = store.readRun(result.runId);
    expect(loaded?.sessionEntries.map((record) => record.owner)).toEqual([
      { kind: "operator" },
      { kind: "postWorkflow" },
    ]);
    const rows = store.state.connection
      .prepare(
        `SELECT owner_kind AS ownerKind, owner_node_id AS ownerNodeId,
                owner_attempt_id AS ownerAttemptId
         FROM session_entries WHERE run_id = ? ORDER BY entry_seq`,
      )
      .all(result.runId);
    expect(rows).toEqual([
      { ownerKind: "operator", ownerNodeId: null, ownerAttemptId: null },
      { ownerKind: "postWorkflow", ownerNodeId: null, ownerAttemptId: null },
    ]);
    store.close();
  });

  it("keeps a zero-entry child segment distinguishable from no child segment", async () => {
    const databasePath = await makeStateDatabasePath("session-attribution-child");
    const store = new WorkflowRunStore(databasePath);
    const withChild = "run-with-child";
    const withoutChild = "run-without-child";
    await store.initializeRun(workflow, runState(withChild));
    await store.initializeRun(workflow, runState(withoutChild));
    await store.writeSessionBinding(withChild, binding(withChild, "origin-session"));
    await store.writeSessionBinding(withoutChild, binding(withoutChild, "origin-session"));
    const now = Date.now();
    store.state.connection
      .prepare(
        `INSERT INTO node_attempts(
           attempt_id, run_id, node_id, attempt_number, node_type, status, created_at, updated_at
         ) VALUES (?, ?, 'plan', 1, 'agent', 'running', ?, ?)`,
      )
      .run("child-attempt", withChild, now, now);
    store.state.connection
      .prepare(
        `INSERT INTO co_agent_attempts(
           attempt_id, run_id, node_id, terminal_name, orchestrator_key,
           session_id, session_dir, launch_status, updated_at
         ) VALUES (?, ?, 'plan', 'piw-co-agent-child', 'orchestrator', ?, ?, 'launching', ?)`,
      )
      .run("child-attempt", withChild, "child-session", "/tmp/child-session", now);
    await store.writeSessionCapture(
      withChild,
      {
        schema: SESSION_CAPTURE_SCHEMA,
        eventSchema: SESSION_EVENT_SCHEMA,
        status: "complete",
        eventCount: 0,
        entryCount: 0,
        lastEventSeq: 0,
      },
      "child:child-attempt",
    );

    const withChildView = store.readRunView(withChild, viewRanges());
    const child = withChildView?.sessionSegments.find((segment) => segment.kind === "child");
    expect(child).toEqual({
      kind: "child",
      captureKey: "child:child-attempt",
      attemptId: "child-attempt",
      nodeId: "plan",
      sessionId: "child-session",
      sessionKey: null,
      sessionFile: null,
      sessionFileAvailable: false,
      sessionResumeCommand: null,
      session: {
        schema: SESSION_CAPTURE_SCHEMA,
        eventSchema: SESSION_EVENT_SCHEMA,
        status: "complete",
        eventCount: 0,
        entryCount: 0,
        lastEventSeq: 0,
      },
      integrity: { status: "complete", diagnostics: [] },
      attempts: [
        {
          attemptId: "child-attempt",
          nodeId: "plan",
          firstEntryId: null,
          lastEntryId: null,
          promptEntryId: null,
          responseEntryId: null,
        },
      ],
    });
    expect(
      store.readRun(withChild)?.sessionSegments.find((segment) => segment.kind === "child")
        ?.capture,
    ).toMatchObject({ status: "complete", entryCount: 0, eventCount: 0 });

    const withoutChildView = store.readRunView(withoutChild, viewRanges());
    expect(withoutChildView?.sessionSegments.some((segment) => segment.kind === "child")).toBe(
      false,
    );
    expect(
      store.readRun(withoutChild)?.sessionSegments.some((segment) => segment.kind === "child"),
    ).toBe(false);
    store.close();
  });

  it("resolves multi-run-per-session attribution per run", async () => {
    const databasePath = await makeStateDatabasePath("session-attribution-multi-run");
    const store = new WorkflowRunStore(databasePath);
    const firstRun = "run-multi-first";
    const secondRun = "run-multi-second";
    await store.initializeRun(workflow, runState(firstRun, true));
    await store.initializeRun(workflow, runState(secondRun, true));
    const branch: Array<Record<string, unknown> & { id: string }> = [
      { id: "root", message: { role: "user" } },
    ];
    const ctx = context(branch, "shared-session");

    const first = new SessionRecorder(store, firstRun, { kind: "origin" });
    await first.bind(ctx);
    first.beginAttempt(contract(firstRun, "work", "first-attempt"), ctx, "first-message");
    branch.push({
      id: "first-entry",
      type: "custom_message",
      details: { workflowMessageId: "first-message" },
      message: { role: "assistant" },
    });
    await first.record(ctx);
    await first.stop();

    const second = new SessionRecorder(store, secondRun, { kind: "origin" });
    await second.bind(ctx);
    second.beginAttempt(contract(secondRun, "work", "second-attempt"), ctx, "second-message");
    branch.push({
      id: "second-entry",
      type: "custom_message",
      details: { workflowMessageId: "second-message" },
      message: { role: "assistant" },
    });
    await second.record(ctx);
    await second.stop();

    const firstLoaded = store.readRun(firstRun);
    const secondLoaded = store.readRun(secondRun);
    expect(firstLoaded?.sessionBinding?.piSessionId).toBe("shared-session");
    expect(secondLoaded?.sessionBinding?.piSessionId).toBe("shared-session");
    expect(firstLoaded?.sessionEntries.map((record) => record.entry.id)).toEqual(["first-entry"]);
    expect(secondLoaded?.sessionEntries.map((record) => record.entry.id)).toEqual(["second-entry"]);
    expect(firstLoaded?.sessionEntries.map((record) => record.owner)).toEqual([
      { kind: "step", nodeId: "work", attemptId: "first-attempt" },
    ]);
    expect(secondLoaded?.sessionEntries.map((record) => record.owner)).toEqual([
      { kind: "step", nodeId: "work", attemptId: "second-attempt" },
    ]);
    expect(firstLoaded?.sessionSegments.map((segment) => segment.captureKey)).toEqual([null]);
    expect(secondLoaded?.sessionSegments.map((segment) => segment.captureKey)).toEqual([null]);
    const firstView = store.readRunView(firstRun, viewRanges());
    const secondView = store.readRunView(secondRun, viewRanges());
    expect(firstView?.sessionEntries.map((record) => record.entry.id)).toEqual(["first-entry"]);
    expect(secondView?.sessionEntries.map((record) => record.entry.id)).toEqual(["second-entry"]);
    expect(firstView?.sessionSegments.map((segment) => segment.session.entryCount)).toEqual([1]);
    expect(secondView?.sessionSegments.map((segment) => segment.session.entryCount)).toEqual([1]);
    expect(
      store.state.connection
        .prepare(
          `SELECT run_id AS runId, capture_key AS captureKey, session_id AS sessionId
           FROM session_segments ORDER BY run_id`,
        )
        .all(),
    ).toEqual([
      { runId: firstRun, captureKey: null, sessionId: "shared-session" },
      { runId: secondRun, captureKey: null, sessionId: "shared-session" },
    ]);
    store.close();
  });

  it("scopes interleaved multi-run recorders to their own workflow message ranges", async () => {
    const databasePath = await makeStateDatabasePath("session-attribution-interleaved");
    const store = new WorkflowRunStore(databasePath);
    const firstRun = "run-interleaved-first";
    const secondRun = "run-interleaved-second";
    await store.initializeRun(workflow, runState(firstRun));
    await store.initializeRun(workflow, runState(secondRun));
    const branch: Array<Record<string, unknown> & { id: string }> = [
      { id: "root", message: { role: "user" } },
    ];
    const ctx = context(branch, "shared-interleaved-session");

    const first = new SessionRecorder(store, firstRun, { kind: "origin" });
    const second = new SessionRecorder(store, secondRun, { kind: "origin" });
    await first.bind(ctx);
    await second.bind(ctx);

    first.beginAttempt(contract(firstRun, "work", "first-attempt-1"), ctx, "first-m1");
    branch.push({
      id: "first-prompt",
      type: "custom_message",
      details: { workflowMessageId: "first-m1" },
      message: { role: "user" },
    });
    branch.push({ id: "first-assistant", message: { role: "assistant" } });
    await first.record(ctx);

    second.beginAttempt(contract(secondRun, "work", "second-attempt-1"), ctx, "second-m1");
    branch.push({
      id: "second-prompt",
      type: "custom_message",
      details: { workflowMessageId: "second-m1" },
      message: { role: "user" },
    });
    // An operator user entry inside the second run's range belongs to that run;
    // it must not flip the first recorder back into writing its own segment.
    branch.push({ id: "second-operator", message: { role: "user" } });
    branch.push({ id: "second-assistant", message: { role: "assistant" } });
    // The first recorder must not capture entries from the second run's range.
    await expect(first.record(ctx)).resolves.toEqual([]);
    await second.record(ctx);

    first.beginAttempt(contract(firstRun, "work", "first-attempt-2"), ctx, "first-m2");
    branch.push({
      id: "first-prompt-2",
      type: "custom_message",
      details: { workflowMessageId: "first-m2" },
      message: { role: "user" },
    });
    branch.push({ id: "first-assistant-2", message: { role: "assistant" } });
    await first.record(ctx);
    await first.stop();
    await second.stop();

    const firstLoaded = store.readRun(firstRun);
    const secondLoaded = store.readRun(secondRun);
    expect(firstLoaded?.sessionEntries.map((record) => record.entry.id)).toEqual([
      "first-prompt",
      "first-assistant",
      "first-prompt-2",
      "first-assistant-2",
    ]);
    expect(firstLoaded?.sessionEntries.map((record) => record.owner)).toEqual([
      { kind: "step", nodeId: "work", attemptId: "first-attempt-1" },
      { kind: "step", nodeId: "work", attemptId: "first-attempt-1" },
      { kind: "step", nodeId: "work", attemptId: "first-attempt-2" },
      { kind: "step", nodeId: "work", attemptId: "first-attempt-2" },
    ]);
    expect(secondLoaded?.sessionEntries.map((record) => record.entry.id)).toEqual([
      "second-prompt",
      "second-operator",
      "second-assistant",
    ]);
    expect(secondLoaded?.sessionEntries.map((record) => record.owner)).toEqual([
      { kind: "step", nodeId: "work", attemptId: "second-attempt-1" },
      { kind: "step", nodeId: "work", attemptId: "second-attempt-1" },
      { kind: "step", nodeId: "work", attemptId: "second-attempt-1" },
    ]);
    expect(firstLoaded?.sessionCapture).toMatchObject({ entryCount: 4 });
    expect(secondLoaded?.sessionCapture).toMatchObject({ entryCount: 3 });
    store.close();
  });

  it("uses segment-local sequences for origin deltas when other segments write", async () => {
    const databasePath = await makeStateDatabasePath("session-attribution-local-seq");
    const store = new WorkflowRunStore(databasePath);
    const runId = "run-local-seq";
    await store.initializeRun(workflow, runState(runId, true));
    await store.writeSessionBinding(runId, binding(runId, "origin-session"));
    await store.appendSessionEntry(runId, {
      entry: { id: "origin-1", type: "message" },
      owner: { kind: "operator" },
    });
    await store.appendSessionEventBatch(runId, [
      {
        seq: 1,
        at: new Date().toISOString(),
        owner: { kind: "operator" },
        type: "turn_started",
        payload: {},
      },
    ]);
    await store.appendSessionEntry(
      runId,
      {
        entry: { id: "post-1", type: "message" },
        owner: { kind: "postWorkflow" },
      },
      "postWorkflow",
    );
    await store.appendSessionEventBatch(
      runId,
      [
        {
          seq: 1,
          at: new Date().toISOString(),
          owner: { kind: "postWorkflow" },
          type: "turn_started",
          payload: {},
        },
      ],
      "postWorkflow",
    );
    await store.appendSessionEntry(runId, {
      entry: { id: "origin-2", type: "message" },
      owner: { kind: "operator" },
    });
    await store.appendSessionEventBatch(runId, [
      {
        seq: 2,
        at: new Date().toISOString(),
        owner: { kind: "operator" },
        type: "turn_finished",
        payload: {},
      },
    ]);

    const observer = new StateDatabase({ filePath: databasePath });
    const revisionRow = observer.connection
      .prepare("SELECT presentation_revision AS revision FROM viewer_runs WHERE run_id = ?")
      .get(runId);
    if (
      typeof revisionRow !== "object" ||
      revisionRow === null ||
      !("revision" in revisionRow) ||
      typeof revisionRow.revision !== "number"
    ) {
      throw new Error("Viewer revision row is invalid");
    }
    const deltas = readViewerDeltas(observer, runId, revisionRow.revision - 2);
    expect(deltas.kind).toBe("deltas");
    if (deltas.kind === "deltas") {
      const entryTail = deltas.deltas.find(
        (delta) => delta.targetType === "conversation" && delta.targetKey === "entries:tail",
      );
      expect(entryTail?.patch).toContainEqual({
        op: "append",
        path: "/items",
        value: [expect.objectContaining({ seq: 2, entry: { id: "origin-2", type: "message" } })],
      });
      const entryCapture = deltas.deltas.find(
        (delta) => delta.targetType === "conversation" && delta.targetKey === "capture",
      );
      expect(entryCapture?.patch).toContainEqual({
        op: "replace",
        path: "/capture/entryCount",
        value: 2,
      });
      const timeline = deltas.deltas.find(
        (delta) => delta.targetType === "timeline" && delta.targetKey === "session:tail",
      );
      expect(timeline?.patch).toContainEqual({
        op: "append",
        path: "/items",
        value: [expect.objectContaining({ seq: 2, owner: { kind: "operator" } })],
      });
      expect(timeline?.patch).toContainEqual({ op: "replace", path: "/total", value: 2 });
    }
    observer.close();
    store.close();
  });

  it("round-trips segment keys and rejects unknown keys", () => {
    expect(encodeSessionSegmentKey({ kind: "origin" })).toBeUndefined();
    expect(decodeSessionSegmentKey(undefined)).toEqual({ kind: "origin" });
    expect(encodeSessionSegmentKey({ kind: "origin", captureKey: "tenure" })).toBe("origin:tenure");
    expect(decodeSessionSegmentKey("origin:tenure")).toEqual({
      kind: "origin",
      captureKey: "tenure",
    });
    expect(encodeSessionSegmentKey({ kind: "postWorkflow" })).toBe("postWorkflow");
    expect(decodeSessionSegmentKey("postWorkflow")).toEqual({ kind: "postWorkflow" });
    expect(encodeSessionSegmentKey({ kind: "postWorkflow", captureKey: "tenure" })).toBe(
      "postWorkflow:tenure",
    );
    expect(decodeSessionSegmentKey("postWorkflow:tenure")).toEqual({
      kind: "postWorkflow",
      captureKey: "tenure",
    });
    expect(encodeSessionSegmentKey({ kind: "child", attemptId: "attempt-1" })).toBe(
      "child:attempt-1",
    );
    expect(decodeSessionSegmentKey("child:attempt-1")).toEqual({
      kind: "child",
      attemptId: "attempt-1",
    });
    expect(() => decodeSessionSegmentKey("bogus")).toThrow(/expected undefined/);
    expect(() => decodeSessionSegmentKey("origin:")).toThrow(/expected undefined/);
    expect(() => decodeSessionSegmentKey("child:")).toThrow(/expected undefined/);
  });
});
