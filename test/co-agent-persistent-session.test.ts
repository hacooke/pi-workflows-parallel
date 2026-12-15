import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  CoAgentHandle,
  InboxStore,
  SpawnCoAgentParams,
  TerminalInfo,
  WaitSnapshot,
} from "@hacooke/pi-co-agent";
import { describe, expect, it } from "vitest";
import {
  CO_AGENT_CAPTURE_SPOOL_SCHEMA,
  encodeCoAgentCaptureBatch,
} from "../src/workflows/co-agent/capture.js";
import type { CoAgentClient } from "../src/workflows/co-agent/client.js";
import { coAgentOrchestratorKey } from "../src/workflows/co-agent/naming.js";
import { runCoAgentNode } from "../src/workflows/co-agent/runtime.js";
import {
  CO_AGENT_SESSION_DIR_ENV,
  CO_AGENT_SESSION_SPOOL_ENV,
  coAgentCaptureSpoolPath,
  coAgentPersistentSessionIdentity,
  coAgentSessionIdentityBody,
} from "../src/workflows/co-agent/session.js";
import { coAgent, compute, defineWorkflow } from "../src/workflows/definition.js";
import { WorkflowEngine } from "../src/workflows/engine.js";
import { RUN_STATE_SCHEMA, WorkflowRunStore } from "../src/workflows/store.js";
import {
  CO_AGENT_REPORT_SCHEMA,
  CO_AGENT_RESULT_SCHEMA,
  type CoAgentNodeDefinition,
  type WorkflowNodeContext,
  type WorkflowRunState,
} from "../src/workflows/types.js";
import { createTestInboxStore, resultErr, resultOk } from "./co-agent-helpers.js";
import { makeStateDatabasePath, makeTempDir, ScriptedExecutor } from "./helpers.js";

const NOW = "2026-12-15T10:00:00.000Z";

type SpawnRecord = {
  index: number;
  backendId: string;
  terminalName: string;
  inboxKey: string;
  params: SpawnCoAgentParams;
  sessionId: string;
  sessionDir: string;
  sessionFile: string;
};

type ReportSend = (body: string, options?: { fromKey?: string }) => Promise<void>;

type Harness = {
  client: CoAgentClient;
  inbox: InboxStore;
  terminals: Map<string, TerminalInfo>;
  spawns: SpawnRecord[];
  events: string[];
  interrupts: string[];
  closes: string[];
  waits: Array<{ backendId: string; count: number }>;
};

function idle(): WaitSnapshot {
  return {
    kind: "success",
    timedOut: false,
    interruptedByUser: false,
    state: "live",
    agentStatus: "idle",
  };
}

function reportBody(state: string, message: string, data?: unknown): string {
  return JSON.stringify({
    schema: CO_AGENT_REPORT_SCHEMA,
    state,
    message,
    ...(data === undefined ? {} : { data }),
  });
}

/** Fake transport with real inbox, scripted waits, and recorded lifecycle order. */
async function createHarness(options: {
  runId: string;
  onWait: (input: {
    record: SpawnRecord;
    waitCount: number;
    send: ReportSend;
  }) => Promise<WaitSnapshot> | WaitSnapshot;
  closeError?: (backendId: string, closeCount: number) => string | undefined;
}): Promise<Harness> {
  const inbox = await createTestInboxStore("persistent-session-inbox");
  const runKey = coAgentOrchestratorKey(options.runId);
  const terminals = new Map<string, TerminalInfo>();
  const spawns: SpawnRecord[] = [];
  const byBackend = new Map<string, SpawnRecord>();
  const waitCounts = new Map<string, number>();
  const closeCounts = new Map<string, number>();
  const events: string[] = [];
  const interrupts: string[] = [];
  const closes: string[] = [];
  const waits: Array<{ backendId: string; count: number }> = [];

  const client: CoAgentClient = {
    spawn: async (params) => {
      const index = spawns.length + 1;
      const backendId = `be-${index}`;
      const terminalName = `co-agent-${params.name}`;
      const inboxKey = terminalName.slice(0, 32);
      const args = params.piArgs ?? [];
      const sessionDir = params.env?.[CO_AGENT_SESSION_DIR_ENV] ?? "";
      const sessionFileArg = args.indexOf("--session");
      const sessionIdArg = args.indexOf("--session-id");
      let sessionId: string;
      let sessionFile: string;
      if (sessionFileArg >= 0) {
        sessionFile = args[sessionFileArg + 1] ?? "";
        sessionId = path.basename(sessionFile, ".jsonl");
      } else {
        sessionId = args[sessionIdArg + 1] ?? "";
        sessionFile = path.join(sessionDir, `${sessionId}.jsonl`);
        mkdirSync(sessionDir, { recursive: true });
        if (!existsSync(sessionFile)) {
          writeFileSync(
            sessionFile,
            `${JSON.stringify({ type: "session", id: sessionId })}\n`,
            "utf8",
          );
        }
      }
      const record: SpawnRecord = {
        index,
        backendId,
        terminalName,
        inboxKey,
        params,
        sessionId,
        sessionDir,
        sessionFile,
      };
      spawns.push(record);
      byBackend.set(backendId, record);
      events.push(`spawn:${backendId}`);
      terminals.set(backendId, {
        address: backendId,
        name: terminalName,
        state: "live",
        agentStatus: "working",
      });
      // Emulate the child bridge's identity report: it may arrive before the
      // runtime registers the child, and the orchestrator holds it.
      await inbox.send(runKey, {
        from: inboxKey,
        fromKey: inboxKey,
        type: "control",
        body: coAgentSessionIdentityBody({ sessionId, sessionDir, sessionFile }),
        taskId: inboxKey,
      });
      return resultOk<CoAgentHandle>({
        backendId,
        terminalName,
        inboxKey,
        status: "running",
      });
    },
    message: async () => resultOk("inbox"),
    wait: async (backendId) => {
      const record = byBackend.get(backendId);
      if (record === undefined) return resultErr(`unknown backend ${backendId}`);
      const count = (waitCounts.get(backendId) ?? 0) + 1;
      waitCounts.set(backendId, count);
      waits.push({ backendId, count });
      const send: ReportSend = async (body, sendOptions = {}) => {
        const from = sendOptions.fromKey ?? record.inboxKey;
        await inbox.send(runKey, {
          from,
          fromKey: from,
          type: "report",
          body,
          taskId: from,
        });
      };
      return resultOk(await options.onWait({ record, waitCount: count, send }));
    },
    close: async (backendId) => {
      const count = (closeCounts.get(backendId) ?? 0) + 1;
      closeCounts.set(backendId, count);
      closes.push(backendId);
      events.push(`close:${backendId}`);
      const refusal = options.closeError?.(backendId, count);
      if (refusal !== undefined) return resultErr(refusal);
      const terminal = terminals.get(backendId);
      if (terminal !== undefined) terminals.set(backendId, { ...terminal, state: "killed" });
      return resultOk({ identity: { backendId, status: "killed" }, content: undefined });
    },
    interrupt: async (backendId) => {
      interrupts.push(backendId);
      events.push(`interrupt:${backendId}`);
      return resultOk(undefined);
    },
    getTerminal: async (backendId) => {
      const terminal = terminals.get(backendId);
      return terminal === undefined
        ? resultErr(`unknown terminal: ${backendId}`)
        : resultOk(terminal);
    },
    list: async () => resultOk([...terminals.values()]),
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
  return { client, inbox, terminals, spawns, events, interrupts, closes, waits };
}

const spoolStates = new Map<string, { batch: number; entry: number; event: number }>();

/** Append one settled conversation pair to a shared session spool. */
function appendSpool(record: SpawnRecord, prefix: string): void {
  const spoolDir = record.params.env?.[CO_AGENT_SESSION_SPOOL_ENV] ?? "";
  const spoolFile = coAgentCaptureSpoolPath({
    spoolDir,
    sessionId: record.sessionId,
  });
  const state = spoolStates.get(spoolFile) ?? { batch: 1, entry: 1, event: 1 };
  const encoded = encodeCoAgentCaptureBatch({
    schema: CO_AGENT_CAPTURE_SPOOL_SCHEMA,
    seq: state.batch,
    at: NOW,
    entries: [
      {
        seq: state.entry,
        at: NOW,
        entry: {
          id: `${prefix}-prompt`,
          type: "message",
          message: { role: "user", content: `task ${prefix}` },
        },
      },
      {
        seq: state.entry + 1,
        at: NOW,
        entry: {
          id: `${prefix}-response`,
          type: "message",
          message: { role: "assistant", content: `done ${prefix}` },
        },
      },
    ],
    events: [
      {
        seq: state.event,
        at: NOW,
        turnId: `turn-${prefix}`,
        type: "turn_started",
        payload: { turnIndex: 1 },
      },
      {
        seq: state.event + 1,
        at: NOW,
        turnId: `turn-${prefix}`,
        type: "turn_finished",
        payload: { turnIndex: 1, toolCallIds: [] },
      },
    ],
  });
  if (!encoded.ok) throw new Error(encoded.message);
  mkdirSync(path.dirname(spoolFile), { recursive: true });
  appendFileSync(spoolFile, encoded.line, "utf8");
  spoolStates.set(spoolFile, {
    batch: state.batch + 1,
    entry: state.entry + 2,
    event: state.event + 2,
  });
}

function persistentWorkflow(projectDir: string) {
  const reviewSchema = {
    type: "object" as const,
    properties: { approved: { type: "boolean" as const } },
    required: ["approved"],
    additionalProperties: false,
  };
  return defineWorkflow({
    name: "persistent-loop",
    startAt: "build",
    maxSteps: 20,
    nodes: {
      build: coAgent({
        role: "builder",
        sessionKey: "build",
        prompt: () => "Build the change",
        projectCwd: projectDir,
        reportData: "none",
        workerRetention: "always",
      }),
      review: coAgent({
        role: "reviewer",
        sessionKey: "review",
        prompt: () => "Review the change",
        projectCwd: projectDir,
        reportSchema: reviewSchema,
        workerRetention: "always",
      }),
      finish: compute({ run: () => ({ done: true }) }),
    },
    edges: [
      { from: "build", to: "review" },
      {
        from: "review",
        switch: { on: "$output.data.approved", cases: { false: "build", true: "finish" } },
      },
    ],
  });
}

function runState(runId: string, workflowName: string): WorkflowRunState {
  return {
    schema: RUN_STATE_SCHEMA,
    traceSeq: 0,
    runId,
    workflowName,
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

function attemptLinks(store: WorkflowRunStore, attemptId: string): Record<string, string> {
  const rows = store.state.connection
    .prepare(
      `SELECT role, entry_id AS entryId FROM attempt_entries WHERE attempt_id = ? ORDER BY role`,
    )
    .all(attemptId) as Array<{ role: string; entryId: string }>;
  return Object.fromEntries(rows.map((row) => [row.role, row.entryId]));
}

describe("persistent co-agent Pi sessions per role", () => {
  it("reuses build and review sessions in fresh terminals across a loop with shared capture", async () => {
    const projectDir = await makeTempDir("persistent-loop-project");
    const sessionRoot = await makeTempDir("persistent-loop-sessions");
    const runId = "run-persistent-loop";
    const workflow = persistentWorkflow(projectDir);
    const store = new WorkflowRunStore(await makeStateDatabasePath("pi-workflows-persistent-loop"));
    spoolStates.clear();
    const labels = ["b1", "r1", "b2", "r2"];
    const harness = await createHarness({
      runId,
      onWait: async ({ record, send }) => {
        appendSpool(record, labels[record.index - 1] ?? `s${record.index}`);
        if (record.index === 1) {
          await send(reportBody("completed", "build 1 complete"));
        } else if (record.index === 2) {
          await send(reportBody("completed", "review 1 needs changes", { approved: false }));
        } else if (record.index === 3) {
          // An old child key's report is stale and never satisfies this attempt.
          const old = harness.spawns[0];
          if (old !== undefined) {
            await send(reportBody("completed", "stale build 1 report"), {
              fromKey: old.inboxKey,
            });
          }
          await send(reportBody("completed", "build 2 complete"));
        } else {
          await send(reportBody("completed", "review 2 approved", { approved: true }));
        }
        return idle();
      },
    });
    const engine = new WorkflowEngine({
      executor: new ScriptedExecutor(),
      store,
      coAgent: { client: harness.client, waitSliceMs: 20, sessionDir: sessionRoot, sessionEnv: {} },
    });
    try {
      const result = await engine.run(workflow, {}, { runId });
      expect(result.state.error).toBeUndefined();
      expect(result.state.status).toBe("completed");
      expect(result.state.outputs.finish).toEqual({ done: true });

      // Four fresh workers for two roles: build, review, build, review.
      expect(harness.spawns.map((spawn) => spawn.backendId)).toEqual([
        "be-1",
        "be-2",
        "be-3",
        "be-4",
      ]);
      expect(new Set(harness.spawns.map((spawn) => spawn.terminalName)).size).toBe(4);
      expect(new Set(harness.spawns.map((spawn) => spawn.inboxKey)).size).toBe(4);
      const buildFirst = harness.spawns[0] as SpawnRecord;
      const reviewFirst = harness.spawns[1] as SpawnRecord;
      const buildSecond = harness.spawns[2] as SpawnRecord;
      const reviewSecond = harness.spawns[3] as SpawnRecord;

      // First attempt pins --session-dir + --session-id; later attempts resume
      // the saved file in a new worker while keeping that session directory.
      expect(buildFirst.sessionId).not.toBe(reviewFirst.sessionId);
      expect(buildFirst.sessionDir).toBe(path.join(sessionRoot, runId));
      expect(reviewFirst.sessionDir).toBe(path.join(sessionRoot, runId));
      expect(buildSecond.sessionId).toBe(buildFirst.sessionId);
      expect(reviewSecond.sessionId).toBe(reviewFirst.sessionId);
      expect(buildSecond.params.piArgs).toEqual([
        "--session",
        buildFirst.sessionFile,
        "--session-dir",
        buildFirst.sessionDir,
      ]);
      expect(reviewSecond.params.piArgs).toEqual([
        "--session",
        reviewFirst.sessionFile,
        "--session-dir",
        reviewFirst.sessionDir,
      ]);
      expect(buildSecond.sessionFile).toBe(buildFirst.sessionFile);
      expect(reviewSecond.sessionFile).toBe(reviewFirst.sessionFile);

      // The old worker is closed before the new attempt resumes its session.
      expect(harness.events.indexOf("close:be-1")).toBeGreaterThan(-1);
      expect(harness.events.indexOf("close:be-1")).toBeLessThan(
        harness.events.indexOf("spawn:be-3"),
      );
      expect(harness.events.indexOf("close:be-2")).toBeGreaterThan(-1);
      expect(harness.events.indexOf("close:be-2")).toBeLessThan(
        harness.events.indexOf("spawn:be-4"),
      );

      // Each persistent prompt states the new task and attempt explicitly.
      const attempts = store.listCoAgentAttempts(runId);
      const buildAttemptRows = attempts.filter((attempt) => attempt.sessionKey === "build");
      expect(buildAttemptRows).toHaveLength(2);
      expect(buildSecond.params.prompt).toMatch(/New task for attempt/u);
      expect(buildSecond.params.prompt).toContain("session build");
      expect(buildSecond.params.prompt).toMatch(/Earlier conversation/u);
      expect(buildSecond.params.prompt).toContain("Build the change");
      const newestBuildAttempt = buildAttemptRows[0];
      expect(newestBuildAttempt).toBeDefined();
      expect(buildSecond.params.prompt).toContain(newestBuildAttempt?.attemptId ?? "");
      // The stale old child-key report did not become the build 2 result.
      const buildSteps = result.state.steps.filter((step) => step.nodeId === "build");
      expect(buildSteps).toHaveLength(2);
      expect(buildSteps[1]?.output).toMatchObject({
        schema: CO_AGENT_RESULT_SCHEMA,
        message: "build 2 complete",
      });

      const buildSession = store.findCoAgentSession(runId, "build");
      const reviewSession = store.findCoAgentSession(runId, "review");
      expect(buildSession).toMatchObject({
        nodeId: "build",
        piSessionId: buildFirst.sessionId,
        piSessionFile: buildFirst.sessionFile,
      });
      expect(reviewSession).toMatchObject({
        nodeId: "review",
        piSessionId: reviewFirst.sessionId,
        piSessionFile: reviewFirst.sessionFile,
      });
      expect(attempts).toHaveLength(4);
      expect(attempts.every((attempt) => attempt.sessionKey !== undefined)).toBe(true);
      expect(attempts.every((attempt) => attempt.sessionFile !== undefined)).toBe(true);

      // One shared capture segment per run+sessionKey, with per-attempt ranges.
      const segments = (store.readRun(runId)?.sessionSegments ?? []).filter(
        (segment) => segment.kind === "child",
      );
      const buildSegment = segments.find((segment) => segment.captureKey === "child-session:build");
      const reviewSegment = segments.find(
        (segment) => segment.captureKey === "child-session:review",
      );
      expect(buildSegment?.entries.map((entry) => entry.entry.id)).toEqual([
        "b1-prompt",
        "b1-response",
        "b2-prompt",
        "b2-response",
      ]);
      expect(buildSegment?.sessionKey).toBe("build");
      expect(buildSegment?.sessionFile).toBe(buildFirst.sessionFile);
      expect(buildSegment?.sessionResumeCommand).toBe(`pi --session ${buildFirst.sessionFile}`);
      expect(reviewSegment?.entries.map((entry) => entry.entry.id)).toEqual([
        "r1-prompt",
        "r1-response",
        "r2-prompt",
        "r2-response",
      ]);
      const buildAttemptIds = buildSegment?.entries.map((entry) =>
        entry.owner.kind === "step" ? entry.owner.attemptId : "",
      );
      expect(buildAttemptIds?.[0]).toBe(buildAttemptIds?.[1]);
      expect(buildAttemptIds?.[2]).toBe(buildAttemptIds?.[3]);
      expect(buildAttemptIds?.[0]).not.toBe(buildAttemptIds?.[2]);
      if (buildAttemptIds?.[0] !== undefined && buildAttemptIds?.[2] !== undefined) {
        expect(attemptLinks(store, buildAttemptIds[0])).toEqual({
          first: "b1-prompt",
          last: "b1-response",
          prompt: "b1-prompt",
          response: "b1-response",
        });
        expect(attemptLinks(store, buildAttemptIds[2])).toEqual({
          first: "b2-prompt",
          last: "b2-response",
          prompt: "b2-prompt",
          response: "b2-response",
        });
      }
    } finally {
      store.close();
    }
  }, 30_000);

  it("resumes each role's saved session after a runner restart in a new engine", async () => {
    const projectDir = await makeTempDir("persistent-restart-project");
    const sessionRoot = await makeTempDir("persistent-restart-sessions");
    const runId = "run-persistent-restart";
    const databasePath = await makeStateDatabasePath("pi-workflows-persistent-restart");
    const workflow = persistentWorkflow(projectDir);
    spoolStates.clear();
    let phase: "first" | "resumed" = "first";
    let firstEngine: WorkflowEngine | undefined;
    const harness = await createHarness({
      runId,
      onWait: async ({ record, send }) => {
        if (record.index === 1) {
          await send(reportBody("completed", "build 1 complete"));
          return idle();
        }
        if (phase === "first" && record.index === 2) {
          firstEngine?.park();
          return idle();
        }
        if (record.index === 2) {
          await send(reportBody("completed", "review 1 needs changes", { approved: false }));
        } else if (record.index === 3) {
          await send(reportBody("completed", "build 2 complete"));
        } else {
          await send(reportBody("completed", "review 2 approved", { approved: true }));
        }
        return idle();
      },
    });
    const firstStore = new WorkflowRunStore(databasePath);
    firstEngine = new WorkflowEngine({
      executor: new ScriptedExecutor(),
      store: firstStore,
      coAgent: {
        client: harness.client,
        waitSliceMs: 20,
        sessionDir: sessionRoot,
        sessionEnv: {},
      },
    });
    const parked = await firstEngine.run(workflow, {}, { runId });
    expect(parked.state.status).toBe("running");
    const firstBuild = harness.spawns[0] as SpawnRecord;
    firstStore.close();

    const secondStore = new WorkflowRunStore(databasePath);
    phase = "resumed";
    try {
      const resumed = new WorkflowEngine({
        executor: new ScriptedExecutor(),
        store: secondStore,
        coAgent: {
          client: harness.client,
          waitSliceMs: 20,
          sessionDir: sessionRoot,
          sessionEnv: {},
        },
      });
      const result = await resumed.resumeRun(workflow, runId);
      expect(result.state.error).toBeUndefined();
      expect(result.state.status).toBe("completed");
      expect(harness.spawns).toHaveLength(4);
      const secondBuild = harness.spawns[2] as SpawnRecord;
      const secondReview = harness.spawns[3] as SpawnRecord;
      expect(secondBuild.sessionId).toBe(firstBuild.sessionId);
      expect(secondBuild.params.piArgs).toEqual([
        "--session",
        firstBuild.sessionFile,
        "--session-dir",
        firstBuild.sessionDir,
      ]);
      expect(secondReview.sessionId).not.toBe(firstBuild.sessionId);
      expect(secondBuild.terminalName).not.toBe(firstBuild.terminalName);
      expect(harness.events.indexOf("close:be-1")).toBeLessThan(
        harness.events.indexOf("spawn:be-3"),
      );
      expect(secondStore.findCoAgentSession(runId, "build")).toMatchObject({
        piSessionId: firstBuild.sessionId,
        piSessionFile: firstBuild.sessionFile,
      });
    } finally {
      secondStore.close();
    }
  }, 30_000);

  it("blocks before spawning when a predecessor worker cannot be proven closed", async () => {
    const projectDir = await makeTempDir("persistent-close-block-project");
    const sessionRoot = await makeTempDir("persistent-close-block-sessions");
    const runId = "run-persistent-close-block";
    const workflow = persistentWorkflow(projectDir);
    const store = new WorkflowRunStore(
      await makeStateDatabasePath("pi-workflows-persistent-close-block"),
    );
    const buildNode = workflow.nodes.build as CoAgentNodeDefinition;
    await store.initializeRun(workflow, runState(runId, workflow.name));
    const now = Date.now();
    const insertAttempt = store.state.connection.prepare(
      `INSERT INTO node_attempts(
         attempt_id, run_id, node_id, attempt_number, node_type, status,
         started_at, created_at, updated_at, finished_at
       ) VALUES (?, ?, 'build', ?, 'co-agent', 'completed', ?, ?, ?, ?)`,
    );
    insertAttempt.run("attempt-prev", runId, 1, now, now, now, now);
    insertAttempt.run("attempt-new", runId, 2, now, now, now, now);
    const identity = coAgentPersistentSessionIdentity({
      runId,
      sessionKey: "build",
      root: sessionRoot,
    });
    store.ensureCoAgentSession(runId, {
      attemptId: "attempt-prev",
      nodeId: "build",
      sessionKey: "build",
      piSessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
    });
    store.beginCoAgentLaunch(runId, {
      attemptId: "attempt-prev",
      nodeId: "build",
      terminalName: "co-agent-prev",
      orchestratorKey: coAgentOrchestratorKey(runId),
      sessionKey: "build",
      sessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
    });
    store.completeCoAgentLaunch(runId, {
      attemptId: "attempt-prev",
      backendId: "be-old",
      terminalName: "co-agent-prev",
      inboxKey: "co-agent-prev",
    });
    const harness = await createHarness({
      runId,
      onWait: () => idle(),
      closeError: (backendId) =>
        backendId === "be-old" ? "terminal refused close: still live" : undefined,
    });
    harness.terminals.set("be-old", {
      address: "be-old",
      name: "co-agent-prev",
      state: "live",
      agentStatus: "working",
    });
    const controller = new AbortController();
    const context: WorkflowNodeContext = {
      input: null,
      outputs: {},
      results: {},
      state: { ...runState(runId, workflow.name) } as WorkflowNodeContext["state"],
      signal: controller.signal,
    };
    try {
      await expect(
        runCoAgentNode(
          buildNode,
          context,
          runId,
          "build",
          "attempt-new",
          controller.signal,
          async () => undefined,
          {
            store,
            client: harness.client,
            waitSliceMs: 20,
            sessionDir: sessionRoot,
            sessionEnv: {},
          },
        ),
      ).rejects.toThrow(
        /persistent session build.*cannot resume.*attempt-prev.*not proven closed/u,
      );
      expect(harness.spawns).toEqual([]);
      expect(store.listCoAgentAttempts(runId).map((row) => row.attemptId)).toEqual([
        "attempt-prev",
      ]);
      expect(store.findCoAgentAttempt(runId, "build")?.launchStatus).toBe("launched");
    } finally {
      store.close();
    }
  });

  it("resumes the same persistent id with --session-id when no file was recorded yet", async () => {
    const projectDir = await makeTempDir("persistent-no-file-project");
    const sessionRoot = await makeTempDir("persistent-no-file-sessions");
    const runId = "run-persistent-no-file";
    const workflow = persistentWorkflow(projectDir);
    const buildNode = workflow.nodes.build as CoAgentNodeDefinition;
    const store = new WorkflowRunStore(
      await makeStateDatabasePath("pi-workflows-persistent-no-file"),
    );
    await store.initializeRun(workflow, runState(runId, workflow.name));
    const now = Date.now();
    const insertAttempt = store.state.connection.prepare(
      `INSERT INTO node_attempts(
         attempt_id, run_id, node_id, attempt_number, node_type, status,
         started_at, created_at, updated_at, finished_at
       ) VALUES (?, ?, 'build', ?, 'co-agent', 'completed', ?, ?, ?, ?)`,
    );
    insertAttempt.run("attempt-prev", runId, 1, now, now, now, now);
    insertAttempt.run("attempt-new", runId, 2, now, now, now, now);
    const identity = coAgentPersistentSessionIdentity({
      runId,
      sessionKey: "build",
      root: sessionRoot,
    });
    store.ensureCoAgentSession(runId, {
      attemptId: "attempt-prev",
      nodeId: "build",
      sessionKey: "build",
      piSessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
    });
    store.beginCoAgentLaunch(runId, {
      attemptId: "attempt-prev",
      nodeId: "build",
      terminalName: "co-agent-prev",
      orchestratorKey: coAgentOrchestratorKey(runId),
      sessionKey: "build",
      sessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
    });
    store.closeCoAgentAttempt(runId, { attemptId: "attempt-prev" });
    const harness = await createHarness({
      runId,
      onWait: async ({ send }) => {
        await send(reportBody("completed", "resumed by id"));
        return idle();
      },
    });
    const controller = new AbortController();
    const context: WorkflowNodeContext = {
      input: null,
      outputs: {},
      results: {},
      state: { ...runState(runId, workflow.name) } as WorkflowNodeContext["state"],
      signal: controller.signal,
    };
    try {
      const result = await runCoAgentNode(
        buildNode,
        context,
        runId,
        "build",
        "attempt-new",
        controller.signal,
        async () => undefined,
        {
          store,
          client: harness.client,
          waitSliceMs: 20,
          sessionDir: sessionRoot,
          sessionEnv: {},
        },
      );
      expect(result.state).toBe("completed");
      expect(harness.spawns).toHaveLength(1);
      const spawn = harness.spawns[0] as SpawnRecord;
      expect(spawn.sessionId).toBe(identity.sessionId);
      expect(spawn.sessionDir).toBe(identity.sessionDir);
      expect(spawn.params.piArgs).toEqual([
        "--session-dir",
        identity.sessionDir,
        "--session-id",
        identity.sessionId,
      ]);
    } finally {
      store.close();
    }
  });

  it("blocks on a missing or corrupt saved session file without starting a fresh session", async () => {
    const projectDir = await makeTempDir("persistent-bad-file-project");
    const workflow = persistentWorkflow(projectDir);
    const buildNode = workflow.nodes.build as CoAgentNodeDefinition;
    for (const mode of ["missing", "corrupt"] as const) {
      const sessionRoot = await makeTempDir(`persistent-${mode}-sessions`);
      const runId = `run-persistent-${mode}`;
      const store = new WorkflowRunStore(
        await makeStateDatabasePath(`pi-workflows-persistent-${mode}-file`),
      );
      await store.initializeRun(workflow, runState(runId, workflow.name));
      const now = Date.now();
      store.state.connection
        .prepare(
          `INSERT INTO node_attempts(
             attempt_id, run_id, node_id, attempt_number, node_type, status,
             started_at, created_at, updated_at, finished_at
           ) VALUES (?, ?, 'build', 1, 'co-agent', 'running', ?, ?, ?, NULL)`,
        )
        .run("attempt-1", runId, now, now, now);
      const identity = coAgentPersistentSessionIdentity({
        runId,
        sessionKey: "build",
        root: sessionRoot,
      });
      mkdirSync(identity.sessionDir, { recursive: true });
      const sessionFile = path.join(identity.sessionDir, "saved.jsonl");
      if (mode === "corrupt") writeFileSync(sessionFile, "not-json\n", "utf8");
      store.ensureCoAgentSession(runId, {
        attemptId: "attempt-1",
        nodeId: "build",
        sessionKey: "build",
        piSessionId: identity.sessionId,
        piSessionFile: sessionFile,
        sessionDir: identity.sessionDir,
      });
      const harness = await createHarness({ runId, onWait: () => idle() });
      const controller = new AbortController();
      const context: WorkflowNodeContext = {
        input: null,
        outputs: {},
        results: {},
        state: { ...runState(runId, workflow.name) } as WorkflowNodeContext["state"],
        signal: controller.signal,
      };
      try {
        const error = await runCoAgentNode(
          buildNode,
          context,
          runId,
          "build",
          "attempt-1",
          controller.signal,
          async () => undefined,
          {
            store,
            client: harness.client,
            waitSliceMs: 20,
            sessionDir: sessionRoot,
            sessionEnv: {},
          },
        ).then(
          () => {
            throw new Error("expected the persistent session blocker");
          },
          (caught: unknown) => caught as Error,
        );
        expect(error.message).toContain(runId);
        expect(error.message).toContain("session build");
        expect(error.message).toContain(sessionFile);
        expect(error.message).toContain("attempt-1");
        expect(error.message).toMatch(mode === "missing" ? /missing/u : /corrupt/u);
        expect(harness.spawns).toEqual([]);
        expect(store.listCoAgentAttempts(runId)).toEqual([]);
        expect(store.findCoAgentSession(runId, "build")?.piSessionFile).toBe(sessionFile);
      } finally {
        store.close();
      }
    }
  });
});
