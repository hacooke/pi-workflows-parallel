import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { WorkflowClient } from "../src/client/client.js";
import { WorkflowServer } from "../src/server/server.js";
import {
  WORKFLOW_RUNNER_CONTROL_SCHEMA,
  WORKFLOW_RUNNER_STORE_OPERATIONS,
  encodeRunnerControlFrame,
  parseRunnerControlFrame,
  parseRunnerMessage,
  parseRunnerServerFrame,
} from "../src/server/workflow-runner-protocol.js";
import { StateDatabase } from "../src/state/database.js";
import { canonicalJson } from "../src/state/json.js";
import { ClaimLostError } from "../src/workflows/errors.js";
import { WorkflowRunStore } from "../src/workflows/store.js";
import { probeResultPath } from "./fixtures/co-agent-runner-probe.js";
import { makeTempDir } from "./helpers.js";

const PROBE_RUNNER = path.resolve("test/fixtures/co-agent-runner-probe.mjs");
/** One source of truth for the probe graph: the runner imports this same module. */
const PROBE_WORKFLOW = path.resolve("test/fixtures/co-agent-probe.workflow.ts");

type ProbeResults = {
  stage?: string;
  mode?: string;
  runId?: string;
  attemptId?: string;
  begin?: Record<string, unknown>;
  complete?: Record<string, unknown>;
  sessionIdentity?: Record<string, unknown>;
  sessionEnsured?: Record<string, unknown>;
  sessionFound?: Record<string, unknown>;
  import?: Record<string, unknown>;
  adopted?: Record<string, unknown>;
  foundAfterLaunch?: Record<string, unknown> | null;
  openAfterLaunch?: Array<{ attemptId?: string; launchStatus?: string }>;
  openAfterClose?: Array<{ attemptId?: string; launchStatus?: string }>;
  report?: Record<string, unknown>;
  duplicateReport?: Record<string, unknown>;
  reminder?: Record<string, unknown>;
  ambiguous?: Record<string, unknown>;
  closed?: Record<string, unknown>;
  foundAfterClose?: Record<string, unknown>;
  staleRevision?: { error?: string; ok?: boolean };
  claimLost?: { error?: string; isClaimLost?: boolean; name?: string };
  foreignWrite?: { attemptId?: string; error?: string; ok?: boolean };
  foreignImport?: { attemptId?: string; error?: string; ok?: boolean };
  engineError?: string;
};

type ProbeFixture = {
  cwd: string;
  databasePath: string;
  resultPath: string;
  workflowPath: string;
  server: WorkflowServer;
  client: WorkflowClient;
};

type ProbeMode = "lifecycle" | "claim-loss" | "cross-run";

/** Starts a real server whose runner is the protocol probe. */
async function startProbe(mode: ProbeMode): Promise<ProbeFixture> {
  const cwd = await makeTempDir(`co-agent-protocol-${mode}-project`);
  const databasePath = path.join(
    await makeTempDir(`co-agent-protocol-${mode}-state`),
    "state.sqlite",
  );
  const resultPath = path.join(
    await makeTempDir(`co-agent-protocol-${mode}-result`),
    "probe-results.json",
  );
  const server = new WorkflowServer({
    databasePath,
    claimPollMs: 10,
    serverRenewMs: 60_000,
    runnerEntryPath: PROBE_RUNNER,
    env: {
      PI_CO_AGENT_PROBE_MODE: mode,
      PI_CO_AGENT_PROBE_RESULT: resultPath,
    },
  });
  const client = new WorkflowClient({ databasePath, clientId: `co-agent-protocol-${mode}` });
  await server.start();
  return {
    cwd,
    databasePath,
    resultPath,
    workflowPath: PROBE_WORKFLOW,
    server,
    client,
  };
}

function resultsPath(fixture: ProbeFixture, runId: string): string {
  return probeResultPath(fixture.resultPath, runId);
}

function goPath(fixture: ProbeFixture, runId: string): string {
  return `${resultsPath(fixture, runId)}.go`;
}

async function startRun(fixture: ProbeFixture, runId: string): Promise<void> {
  const resolved = await fixture.client.resolveWorkflow({
    cwd: fixture.cwd,
    workflowRef: fixture.workflowPath,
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
      input: { value: 1 },
      launchOptions: {},
      originSessionId: `co-agent-protocol-${runId}`,
      executionMode: "headless",
    },
  });
  expect(response.outcome).toBe("accepted");
}

async function readResults(filePath: string): Promise<ProbeResults | undefined> {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8")) as ProbeResults;
  } catch {
    return undefined;
  }
}

async function waitForStage(filePath: string, stage: string, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let last: ProbeResults | undefined;
  while (Date.now() < deadline) {
    last = await readResults(filePath);
    if (last?.stage === stage) return last;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Probe did not reach ${stage}: ${JSON.stringify(last)}`);
}

/** Releases the probe's handshake, which runs between two runner messages. */
async function releaseProbe(
  fixture: ProbeFixture,
  runId: string,
  payload?: unknown,
): Promise<void> {
  await fs.writeFile(
    goPath(fixture, runId),
    payload === undefined ? "" : JSON.stringify(payload),
    "utf8",
  );
}

/** Expires the run claim, so the next runner message fails the server claim fence. */
function revokeRunClaim(databasePath: string): void {
  const database = new StateDatabase({ filePath: databasePath });
  try {
    database.connection.prepare("UPDATE leases SET expires_at = 0").run();
  } finally {
    database.close();
  }
}

type CoAgentRow = {
  attemptId: string;
  launchStatus: string;
  backendId: string | null;
  terminalName: string;
  inboxKey: string | null;
  orchestratorKey: string;
  reportId: string | null;
  reportState: string | null;
  reminderCount: number;
  error: string | null;
};

type CoAgentEvent = { type: string; adopted?: unknown };

function coAgentRows(databasePath: string, runId: string) {
  const store = new WorkflowRunStore(databasePath, { readOnly: true });
  try {
    return {
      rows: store.state.connection
        .prepare(
          `SELECT attempt_id AS attemptId, launch_status AS launchStatus, backend_id AS backendId,
                  terminal_name AS terminalName, inbox_key AS inboxKey,
                  orchestrator_key AS orchestratorKey, report_id AS reportId,
                  report_state AS reportState, reminder_count AS reminderCount, error
           FROM co_agent_attempts WHERE run_id = ?`,
        )
        .all(runId) as CoAgentRow[],
      events: (
        store
          .readRun(runId, { includeTrace: true })
          ?.traceEvents?.filter((event) => event.type.startsWith("co_agent_")) ?? []
      ).map((event) => ({ type: event.type, adopted: event.payload.adopted }) as CoAgentEvent),
    };
  } finally {
    store.close();
  }
}

describe("co-agent runner protocol", () => {
  it("encodes and parses server cancellation control frames with launch identity", () => {
    const frame = {
      schema: WORKFLOW_RUNNER_CONTROL_SCHEMA,
      kind: "runner.cancel" as const,
      runId: "cancel-run",
      generation: 2,
      runnerEpoch: "runner-epoch-1",
    };
    const encoded = encodeRunnerControlFrame(frame);
    const line = encoded.subarray(0, encoded.byteLength - 1);
    expect(parseRunnerControlFrame(line)).toEqual(frame);
    expect(parseRunnerServerFrame(line)).toEqual({ kind: "control", control: frame });
    expect(() =>
      parseRunnerControlFrame(
        canonicalJson({
          ...frame,
          runnerEpoch: "",
        }),
      ),
    ).toThrow(/runnerEpoch/u);
    expect(() =>
      parseRunnerControlFrame(
        canonicalJson({
          ...frame,
          generation: 0,
        }),
      ),
    ).toThrow(/generation/u);
  });

  it("keeps the co-agent store operations on the private runner allowlist", () => {
    const operations = [
      "store.beginCoAgentLaunch",
      "store.completeCoAgentLaunch",
      "store.recordCoAgentSessionIdentity",
      "store.importCoAgentSession",
      "store.findCoAgentSession",
      "store.ensureCoAgentSession",
      "store.markCoAgentAdopted",
      "store.markCoAgentAmbiguous",
      "store.recordCoAgentReport",
      "store.recordCoAgentReportReminder",
      "store.closeCoAgentAttempt",
      "store.findCoAgentAttempt",
      "store.findOpenCoAgentAttempts",
    ];
    for (const operation of operations) {
      expect(WORKFLOW_RUNNER_STORE_OPERATIONS).toContain(operation);
      expect(
        parseRunnerMessage(
          canonicalJson({
            schema: "pi-workflows.runner-message.v1",
            launchSchema: "pi-workflows.runner-launch.v1",
            messageId: `message-${operation}`,
            kind: "runner.progress",
            operation,
            runId: "co-agent-protocol-run",
            generation: 1,
            runnerEpoch: "epoch-1",
            expectedRevision: 0,
            payload: { request: {} },
          }),
        ).operation,
      ).toBe(operation);
    }
  });

  it("drives launch, adoption, report, reminder, find, and close through a real runner", async () => {
    const fixture = await startProbe("lifecycle");
    const runId = "co-agent-protocol-run";
    try {
      await startRun(fixture, runId);
      const results = await waitForStage(resultsPath(fixture, runId), "done");
      const attemptId = results.attemptId ?? "";
      expect(attemptId).not.toBe("");

      expect(results.begin).toMatchObject({
        attemptId,
        runId,
        nodeId: "probe",
        terminalName: `co-agent-${attemptId}`,
        orchestratorKey: `pi-workflows-run-${runId}`,
        launchStatus: "launching",
        reminderCount: 0,
      });
      expect(results.begin).toMatchObject({
        sessionId: "piw-co-agent-probe",
        sessionDir: "/tmp/piw-co-agent-probe-sessions",
      });
      // New persistent-session store operations travel the same allowlisted,
      // claim-fenced runner protocol path.
      expect(results.sessionEnsured).toMatchObject({
        runId,
        sessionKey: "probe-role",
        nodeId: "probe",
        piSessionId: "piw-co-agent-probe",
        sessionDir: "/tmp/piw-co-agent-probe-sessions",
      });
      expect(results.sessionFound).toEqual(results.sessionEnsured);
      expect(results.complete).toMatchObject({
        launchStatus: "launched",
        backendId: "backend-1",
        terminalName: `co-agent-${attemptId}`,
        inboxKey: `co-agent-${attemptId}`,
      });
      // The identity write travels the same allowlisted, claim-fenced protocol
      // path as every other co-agent store call.
      expect(results.sessionIdentity).toMatchObject({
        attemptId,
        sessionId: "piw-co-agent-probe",
        sessionDir: "/tmp/piw-co-agent-probe-sessions",
        sessionFile: "/tmp/piw-co-agent-probe-sessions/child.jsonl",
      });
      // Child capture import travels the same fenced protocol path; a missing
      // spool is a child segment failure, not a run failure.
      expect(results.import).toMatchObject({
        attemptId,
        segmentKey: `child:${attemptId}`,
        status: "failed",
        importedEntries: 0,
        importedEvents: 0,
        entryCount: 0,
        eventCount: 0,
        failure: { code: "spool_missing" },
      });
      // Adoption goes through the protocol dispatch, keeps the worker identity, and rewrites the
      // launch status, so a wrong case mapping or a dropped request field fails here.
      expect(results.adopted).toMatchObject({
        attemptId,
        runId,
        nodeId: "probe",
        launchStatus: "adopted",
        backendId: "backend-1",
        terminalName: `co-agent-${attemptId}`,
        inboxKey: `co-agent-${attemptId}`,
        spawnedAt: expect.any(Number),
      });
      expect(results.foundAfterLaunch).toMatchObject({
        attemptId,
        launchStatus: "adopted",
      });
      // The run-level open-attempt read travels the real protocol path.
      expect(results.openAfterLaunch).toEqual([{ attemptId, launchStatus: "adopted" }]);
      expect(results.report).toEqual({
        accepted: true,
        report: {
          attemptId,
          reportId: "report-1",
          state: "completed",
          message: "probe finished the task",
          data: { answer: 42 },
          recordedAt: expect.any(Number),
        },
      });
      expect(results.duplicateReport).toMatchObject({
        accepted: false,
        reason: "duplicate",
        report: { reportId: "report-1", state: "completed" },
      });
      expect(results.reminder).toMatchObject({
        reminderCount: 1,
        lastReminderAt: expect.any(Number),
      });
      expect(results.ambiguous).toMatchObject({
        launchStatus: "ambiguous",
        error: "Two terminals matched the stored name",
        report: { reportId: "report-1" },
      });
      expect(results.closed).toMatchObject({
        launchStatus: "closed",
        error: "probe closed the worker",
        report: { reportId: "report-1" },
      });
      expect(results.foundAfterClose).toBeUndefined();
      expect(results.openAfterClose).toEqual([]);
      expect(results.staleRevision?.error).toMatch(/revision conflict/u);
      expect(results.engineError).toBeUndefined();

      const stored = coAgentRows(fixture.databasePath, runId);
      expect(stored.rows).toEqual([
        {
          attemptId,
          launchStatus: "closed",
          backendId: "backend-1",
          terminalName: `co-agent-${attemptId}`,
          inboxKey: `co-agent-${attemptId}`,
          orchestratorKey: `pi-workflows-run-${runId}`,
          reportId: "report-1",
          reportState: "completed",
          reminderCount: 1,
          error: "probe closed the worker",
        },
      ]);
      expect(stored.events).toEqual([
        { type: "co_agent_launch_requested", adopted: undefined },
        { type: "co_agent_session", adopted: undefined },
        { type: "co_agent_launched", adopted: false },
        { type: "co_agent_session", adopted: undefined },
        { type: "co_agent_launched", adopted: true },
        { type: "co_agent_report", adopted: undefined },
        { type: "co_agent_report_reminder", adopted: undefined },
        { type: "co_agent_ambiguous", adopted: undefined },
        { type: "co_agent_closed", adopted: undefined },
      ]);
      const reader = new WorkflowRunStore(fixture.databasePath, { readOnly: true });
      try {
        const child = reader
          .readRun(runId)
          ?.sessionSegments.find((segment) => segment.kind === "child");
        expect(child?.capture).toMatchObject({
          status: "failed",
          failure: { code: "spool_missing" },
        });
      } finally {
        reader.close();
      }
    } finally {
      await fixture.server.stop();
      fixture.client.close();
    }
  }, 45_000);

  it("rejects co-agent writes with the existing claim-lost runner outcome", async () => {
    const fixture = await startProbe("claim-loss");
    const runId = "co-agent-protocol-run";
    try {
      await startRun(fixture, runId);
      await waitForStage(resultsPath(fixture, runId), "begun");
      revokeRunClaim(fixture.databasePath);
      await releaseProbe(fixture, runId);
      const results = await waitForStage(resultsPath(fixture, runId), "claimed-lost");
      expect(results.begin).toMatchObject({ launchStatus: "launching" });
      expect(results.claimLost).toEqual({
        isClaimLost: true,
        name: "ClaimLostError",
        error: expect.stringContaining("claim"),
      });
      const stored = coAgentRows(fixture.databasePath, runId);
      expect(stored.rows).toMatchObject([{ launchStatus: "launching", backendId: null }]);
      expect(stored.events).toEqual([{ type: "co_agent_launch_requested", adopted: undefined }]);
    } finally {
      await fixture.server.stop();
      fixture.client.close();
    }
  }, 45_000);

  it("maps a ClaimLostError raised inside the store write to the claim-lost outcome", async () => {
    const fixture = await startProbe("claim-loss");
    const runId = "co-agent-protocol-run";
    // The claim fence and the store write share one synchronous dispatch, so a real lease expiry
    // cannot land between them deterministically. Inject the store-thrown error at that boundary.
    const runStore = (fixture.server as unknown as { runStore: WorkflowRunStore }).runStore;
    const injected = vi.spyOn(runStore, "markCoAgentAdopted").mockImplementation(() => {
      throw new ClaimLostError(runId, "expired");
    });
    try {
      await startRun(fixture, runId);
      await waitForStage(resultsPath(fixture, runId), "begun");
      await releaseProbe(fixture, runId);
      const results = await waitForStage(resultsPath(fixture, runId), "claimed-lost");
      expect(injected).toHaveBeenCalledTimes(1);
      expect(results.claimLost).toEqual({
        isClaimLost: true,
        name: "ClaimLostError",
        error: expect.stringContaining("claim"),
      });
      const stored = coAgentRows(fixture.databasePath, runId);
      expect(stored.rows).toMatchObject([{ launchStatus: "launching", backendId: null }]);
      expect(stored.events).toEqual([{ type: "co_agent_launch_requested", adopted: undefined }]);
    } finally {
      injected.mockRestore();
      await fixture.server.stop();
      fixture.client.close();
    }
  }, 45_000);

  it("keeps two live runs from writing each other's co-agent row", async () => {
    const fixture = await startProbe("cross-run");
    const runIds = ["co-agent-isolation-a", "co-agent-isolation-b"] as const;
    const [first, second] = runIds;
    try {
      await startRun(fixture, first);
      await startRun(fixture, second);
      const firstBegun = await waitForStage(resultsPath(fixture, first), "begun");
      const secondBegun = await waitForStage(resultsPath(fixture, second), "begun");
      expect(firstBegun.attemptId).not.toBe(secondBegun.attemptId);

      // Each runner is handed the other run's attempt id.
      await releaseProbe(fixture, first, { attemptId: secondBegun.attemptId });
      await releaseProbe(fixture, second, { attemptId: firstBegun.attemptId });

      const firstIsolated = await waitForStage(resultsPath(fixture, first), "isolated");
      const secondIsolated = await waitForStage(resultsPath(fixture, second), "isolated");
      expect(firstIsolated.foreignWrite).toEqual({
        attemptId: secondBegun.attemptId,
        error: expect.stringContaining(`does not belong to run ${first}`),
      });
      expect(secondIsolated.foreignWrite).toEqual({
        attemptId: firstBegun.attemptId,
        error: expect.stringContaining(`does not belong to run ${second}`),
      });
      expect(firstIsolated.foreignImport).toEqual({
        attemptId: secondBegun.attemptId,
        error: expect.stringContaining(`does not belong to run ${first}`),
      });
      expect(secondIsolated.foreignImport).toEqual({
        attemptId: firstBegun.attemptId,
        error: expect.stringContaining(`does not belong to run ${second}`),
      });

      // Both rows keep their launch state and backend identity.
      for (const runId of runIds) {
        const stored = coAgentRows(fixture.databasePath, runId);
        expect(stored.rows).toMatchObject([{ launchStatus: "launching", backendId: null }]);
        expect(stored.events).toEqual([{ type: "co_agent_launch_requested", adopted: undefined }]);
      }
    } finally {
      await fixture.server.stop();
      fixture.client.close();
    }
  }, 45_000);
});
