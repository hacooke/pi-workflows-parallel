#!/usr/bin/env node

/**
 * Interactive co-agent E2E scenario suite (HCO-84).
 *
 * The suite is transport-agnostic on purpose. `scripts/live-e2e-co-agent.mjs`
 * supplies a real `pi-co-agent` backend and a real model; the automated test
 * suite supplies a scripted fake transport over a real `InboxStore` and a real
 * `WorkflowRunStore`. Both run the same scenario code, so the assertions that
 * pass against the fake are the assertions the live run performs.
 *
 * Every scenario is non-destructive by construction: it works in a temporary
 * workspace, uses the temporary co-agent state root the caller sets, closes the
 * terminals it spawned, and never writes outside the temporary root.
 *
 * The workflow definitions live in `examples/co-agent-e2e/` and are deliberately
 * non-discoverable: nothing loads them at startup, and each one is loaded by path.
 */

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SCENARIO_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "examples",
  "co-agent-e2e",
);

/** Workflow files the scenario suite loads, in file order. */
export const SCENARIO_WORKFLOW_FILES = [
  "plan-devs-review.workflow.ts",
  "report-contract.workflow.ts",
  "missing-report.workflow.ts",
  "cancel-timeout.workflow.ts",
  "restart-adopt.workflow.ts",
  "retained-worker.workflow.ts",
  "nested-coordinator.workflow.ts",
  "concurrent-runs.workflow.ts",
  "child-sessions.workflow.ts",
];

const PLAN_FILES = ["plan.md", "dev-1.txt", "dev-2.txt", "dev-3.txt"];
const CONTRACT_DEVELOPERS = ["dev-1", "dev-2", "dev-3"];

/** Steps one scenario SPAWNS as assertions run; a truncated run detail is enough. */
function detail(result) {
  const steps = (result?.state?.steps ?? []).map((step) => ({
    nodeId: step.nodeId,
    outcome: step.outcome,
    error: typeof step.error === "string" ? step.error.slice(0, 400) : step.error,
  }));
  return JSON.stringify(steps).slice(0, 2_000);
}

function assertStatus(result, expected, name) {
  assert.equal(
    result.state.status,
    expected,
    `${name}: expected run status ${expected}, saw ${result.state.status}: ${detail(result)}`,
  );
}

function traceEvents(store, runId) {
  return store.readRun(runId, { includeTrace: true })?.traceEvents ?? [];
}

/** Trace event types recorded for one run, in order. */
export function traceTypes(store, runId) {
  return traceEvents(store, runId).map((event) => event.type);
}

/** Backend ids the run's trace recorded as launched or adopted. */
export function workersFromTrace(store, runId) {
  return traceEvents(store, runId)
    .filter((event) => event.type === "co_agent_launched")
    .map((event) => event.payload?.backendId)
    .filter((backendId) => typeof backendId === "string");
}

/** Terminal names the run's trace recorded as launched or adopted. */
export function workerTerminalsFromTrace(store, runId) {
  return traceEvents(store, runId)
    .filter((event) => event.type === "co_agent_launched")
    .map((event) => event.payload?.terminalName)
    .filter((terminalName) => typeof terminalName === "string");
}

/** The single trace event that adopted a live worker on resume, when present. */
export function adoptedWorkerFromTrace(store, runId) {
  return traceEvents(store, runId).find(
    (event) => event.type === "co_agent_launched" && event.payload?.adopted === true,
  );
}

async function assertNoLiveWorkers(client, name, backendIds) {
  for (const backendId of backendIds) {
    const info = await client.getTerminal(backendId);
    if (!info.ok) continue;
    assert.notEqual(
      info.value.state,
      "live",
      `${name}: terminal ${backendId} (${info.value.name ?? "unnamed"}) is still live`,
    );
  }
}

function assertAttemptsClosed(store, runId, nodeIds, name) {
  const open = nodeIds.filter((nodeId) => store.findCoAgentAttempt(runId, nodeId) !== undefined);
  assert.deepEqual(open, [], `${name}: co-agent attempt rows stayed open: ${open.join(", ")}`);
}

/**
 * Wait for one attempt row to close after an aborted node.
 *
 * `WorkflowEngine` gives an aborted co-agent dispatch only
 * `ABORT_CLEANUP_GRACE_MS` (2 s) before it persists the terminal run, and a real
 * backend close (herdr interrupt + kill) can take longer. The runtime finishes
 * its documented interrupt → close → record sequence afterwards; the row is
 * still `launched` in that window, and a caller that closes the store first
 * loses the close record entirely. Waiting for the durable row is therefore the
 * honest check, and the harness waits before it closes its store.
 *
 * Reported to the co-agent runtime owners as an engine/runtime cleanup race;
 * this scenario does not paper over a row that never closes.
 */
async function waitForAttemptClosed(store, runId, nodeId, name, timeoutMs = 90_000) {
  try {
    await waitUntil(() => store.findCoAgentAttempt(runId, nodeId) === undefined, {
      timeoutMs,
      intervalMs: 200,
      label: `${name}: attempt row ${nodeId} to close`,
    });
  } catch (error) {
    const row = store.findCoAgentAttempt(runId, nodeId);
    throw new Error(`${String(error)} (row: ${JSON.stringify(row).slice(0, 400)})`);
  }
}

function assertNoDrainDiagnostics(store, runId, name) {
  const diagnostics = (store.readRun(runId, { includeTrace: true })?.state?.updates ?? []).filter(
    (update) => update.type === "co-agent.drain",
  );
  assert.deepEqual(
    diagnostics,
    [],
    `${name}: unexpected co-agent drain diagnostics: ${JSON.stringify(diagnostics).slice(0, 400)}`,
  );
}

async function withStore(context, key, operation) {
  const store = await context.openStore(key);
  try {
    return await operation(store);
  } finally {
    store.close();
  }
}

/** Poll until `predicate` returns true or the deadline passes. */
export async function waitUntil(predicate, options = {}) {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const intervalMs = options.intervalMs ?? 100;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return;
    if (Date.now() > deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for ${options.label ?? "condition"}`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

// ------------------------------------------------------------------ scenario 1

async function runPlanDevsReview(context) {
  const runId = context.runId("plan-devs-review");
  return withStore(context, "plan-devs-review", async (store) => {
    const engine = new context.modules.WorkflowEngine(context.engineOptions(store));
    const result = await engine.run(
      await context.workflow("plan-devs-review"),
      { task: "write one plan and three tiny files" },
      { runId },
    );
    assertStatus(result, "completed", "plan-devs-review");
    const outputs = result.state.outputs;
    assert.deepEqual(outputs.plan?.data?.developers, CONTRACT_DEVELOPERS);
    for (const [nodeId, file] of [
      ["dev1", "dev-1.txt"],
      ["dev2", "dev-2.txt"],
      ["dev3", "dev-3.txt"],
    ]) {
      assert.equal(
        outputs[nodeId]?.state,
        "completed",
        `plan-devs-review: ${nodeId} did not report`,
      );
      assert.equal(outputs[nodeId]?.data?.file, file);
    }
    assert.deepEqual(outputs.review?.data?.files, ["dev-1.txt", "dev-2.txt", "dev-3.txt"]);
    for (const file of PLAN_FILES) {
      await fs.access(path.join(context.workspace, file));
    }
    const workers = workersFromTrace(store, runId);
    assert.equal(
      workers.length,
      5,
      `plan-devs-review: expected five workers, saw ${workers.length}`,
    );
    assert.equal(new Set(workers).size, workers.length, "plan-devs-review: duplicate worker ids");
    assertAttemptsClosed(
      store,
      runId,
      ["plan", "dev1", "dev2", "dev3", "review"],
      "plan-devs-review",
    );
    await assertNoLiveWorkers(context.client, "plan-devs-review", workers);
    return { runId, workers: workers.length, steps: result.state.steps.length };
  });
}

// ------------------------------------------------------------------ scenario 2

async function runReportContract(context) {
  const workflow = await context.workflow("report-contract");
  return withStore(context, "report-contract", async (store) => {
    const engine = () => new context.modules.WorkflowEngine(context.engineOptions(store));

    const validRunId = context.runId("report-contract-valid");
    const valid = await engine().run(workflow, { mode: "valid" }, { runId: validRunId });
    assertStatus(valid, "completed", "report-contract(valid)");
    assert.deepEqual(valid.state.outputs.contract?.data, {
      planPath: "plan.json",
      developers: CONTRACT_DEVELOPERS,
    });
    await fs.access(path.join(context.workspace, "plan.json"));

    const invalidRunId = context.runId("report-contract-invalid");
    const invalid = await engine().run(workflow, { mode: "invalid" }, { runId: invalidRunId });
    assertStatus(invalid, "failed", "report-contract(invalid)");
    const step = invalid.state.steps.at(-1);
    assert.equal(step?.outcome, "failed", "report-contract(invalid): the node did not fail");
    assert.match(
      String(step?.error),
      /validator rejected/,
      `report-contract(invalid): no validator failure: ${String(step?.error)}`,
    );
    assert.match(
      String(step?.error),
      /developers/,
      "report-contract(invalid): the validator error did not name the missing field",
    );
    assertAttemptsClosed(store, invalidRunId, ["contract"], "report-contract(invalid)");
    await assertNoLiveWorkers(
      context.client,
      "report-contract(invalid)",
      workersFromTrace(store, invalidRunId),
    );
    return {
      validRunId,
      invalidRunId,
      invalidError: String(step?.error).slice(0, 200),
    };
  });
}

// ------------------------------------------------------------------ scenario 3

async function runMissingReport(context) {
  const runId = context.runId("missing-report");
  return withStore(context, "missing-report", async (store) => {
    const engine = new context.modules.WorkflowEngine(context.engineOptions(store));
    const result = await engine.run(await context.workflow("missing-report"), {}, { runId });
    assertStatus(result, "failed", "missing-report");
    const step = result.state.steps.at(-1);
    assert.match(
      String(step?.error),
      /stopped without a final report/,
      `missing-report: unexpected failure text: ${String(step?.error)}`,
    );
    assert.match(
      String(step?.error),
      /2 reminders sent/,
      `missing-report: the bounded reminder budget is wrong: ${String(step?.error)}`,
    );
    const reminders = traceTypes(store, runId).filter(
      (type) => type === "co_agent_report_reminder",
    ).length;
    assert.equal(reminders, 2, `missing-report: expected two durable reminders, saw ${reminders}`);
    assertAttemptsClosed(store, runId, ["silent"], "missing-report");
    await assertNoLiveWorkers(context.client, "missing-report", workersFromTrace(store, runId));
    return { runId, reminders };
  });
}

// ------------------------------------------------------------------ scenario 4

async function runCancelTimeout(context) {
  const workflow = await context.workflow("cancel-timeout");
  return withStore(context, "cancel-timeout", async (store) => {
    // Cancellation: interrupt and close while the worker is mid-turn.
    const cancelRunId = context.runId("cancel-timeout-cancel");
    let cancelTimer;
    let cancelled;
    cancelled = new context.modules.WorkflowEngine(
      context.engineOptions(store, {
        onEvent: (event) => {
          if (event.type !== "node_started") return;
          cancelTimer = setInterval(() => {
            if (workersFromTrace(store, cancelRunId).length === 0) return;
            clearInterval(cancelTimer);
            cancelled.cancel();
          }, 100);
        },
      }),
    );
    const cancelledResult = await cancelled.run(workflow, {}, { runId: cancelRunId });
    clearInterval(cancelTimer);
    assertStatus(cancelledResult, "cancelled", "cancel-timeout(cancel)");
    await waitForAttemptClosed(store, cancelRunId, "sleep", "cancel-timeout(cancel)");
    assertAttemptsClosed(store, cancelRunId, ["sleep"], "cancel-timeout(cancel)");
    const cancelWorkers = workersFromTrace(store, cancelRunId);
    assert.ok(cancelWorkers.length >= 1, "cancel-timeout(cancel): no worker was recorded");
    await assertNoLiveWorkers(context.client, "cancel-timeout(cancel)", cancelWorkers);

    // Timeout: the node deadline expires while the worker is still sleeping.
    const timeoutRunId = context.runId("cancel-timeout-timeout");
    const timedOut = new context.modules.WorkflowEngine(context.engineOptions(store));
    const timeoutResult = await timedOut.run(workflow, {}, { runId: timeoutRunId });
    assertStatus(timeoutResult, "timed_out", "cancel-timeout(timeout)");
    await waitForAttemptClosed(store, timeoutRunId, "sleep", "cancel-timeout(timeout)");
    assertAttemptsClosed(store, timeoutRunId, ["sleep"], "cancel-timeout(timeout)");
    const timeoutWorkers = workersFromTrace(store, timeoutRunId);
    assert.ok(timeoutWorkers.length >= 1, "cancel-timeout(timeout): no worker was recorded");
    await assertNoLiveWorkers(context.client, "cancel-timeout(timeout)", timeoutWorkers);
    return {
      cancelRunId,
      timeoutRunId,
      cancelWorkers: cancelWorkers.length,
      timeoutWorkers: timeoutWorkers.length,
    };
  });
}

// ------------------------------------------------------------------ scenario 5

async function runRestartAdopt(context) {
  assert.equal(typeof context.runner?.crash, "function", "restart-adopt: no runner hook supplied");
  const runId = context.runId("restart-adopt");
  const crash = await context.runner.crash("restart-adopt");
  assert.ok(crash.launchedWorkers >= 1, "restart-adopt: the killed runner never launched a worker");

  const resumed = await context.runner.resume("restart-adopt");
  assertStatus(resumed, "completed", "restart-adopt");
  assert.deepEqual(resumed.state.outputs.work?.data, { adopted: true });

  return withStore(context, "restart-adopt", async (store) => {
    const launches = traceTypes(store, runId).filter(
      (type) => type === "co_agent_launch_requested",
    ).length;
    assert.equal(launches, 1, `restart-adopt: resuming spawned a duplicate worker (${launches})`);
    const adopted = adoptedWorkerFromTrace(store, runId);
    assert.ok(adopted !== undefined, "restart-adopt: no adoption was recorded");
    const workers = workersFromTrace(store, runId);
    assert.equal(
      new Set(workers).size,
      1,
      "restart-adopt: more than one worker identity was recorded",
    );
    assert.equal(adopted.payload.terminalName, resumed.state.outputs.work?.worker?.terminalName);
    assertAttemptsClosed(store, runId, ["work"], "restart-adopt");
    await assertNoLiveWorkers(context.client, "restart-adopt", workers);
    return { runId, launches, adopted: adopted.payload.terminalName };
  });
}

// ------------------------------------------------------------------ scenario 6

async function runRetainedWorker(context) {
  assert.equal(
    typeof context.operator?.list,
    "function",
    "retained-worker: no operator hook supplied",
  );
  const runId = context.runId("retained-worker");
  return withStore(context, "retained-worker", async (store) => {
    const engine = new context.modules.WorkflowEngine(context.engineOptions(store));
    const result = await engine.run(await context.workflow("retained-worker"), {}, { runId });
    assertStatus(result, "completed", "retained-worker");
    assert.deepEqual(result.state.outputs.work?.data, { retained: true });

    const workers = workersFromTrace(store, runId);
    assert.equal(workers.length, 1, `retained-worker: expected one worker, saw ${workers.length}`);
    // HCO-155: `workerRetention: "always"` keeps the worker only while the run is
    // active. The terminal run closes it, closes its attempt row, and purges the
    // run inbox with no operator action at all.
    assertAttemptsClosed(store, runId, ["work"], "retained-worker");
    await assertNoLiveWorkers(context.client, "retained-worker", workers);
    const completed = traceEvents(store, runId).find((event) => event.type === "run_completed");
    const cleanup = completed?.payload?.coAgentInbox;
    assert.ok(cleanup !== undefined, "retained-worker: the terminal event carries no cleanup");
    assert.equal(cleanup.purged, true, "retained-worker: the run inbox was not purged");
    assert.deepEqual(cleanup.retained, [], "retained-worker: a row blocked the purge");
    assert.equal(
      cleanup.closed.length,
      1,
      `retained-worker: cleanup did not close the kept worker: ${JSON.stringify(cleanup)}`,
    );

    // The operator surface still reads the run, and closing an already settled
    // row is the documented idempotent no-op that retries the purge.
    const listed = await context.operator.list(runId);
    const receipt = Array.isArray(listed) ? listed[0] : listed;
    assert.ok(receipt !== undefined, "retained-worker: co-agent list returned no receipt");
    assert.equal(receipt.runStatus, "completed");
    assert.equal(
      receipt.attempts.length,
      0,
      `retained-worker: list --open still shows a settled row: ${JSON.stringify(receipt).slice(0, 400)}`,
    );
    const again = await context.operator.close(runId, "work");
    assert.equal(again.receipt.alreadyClosed, true, "retained-worker: close is not idempotent");
    assert.equal(again.receipt.purgeUnblocked, true);
    return { runId, terminalName: workerTerminalsFromTrace(store, runId)[0], purge: "purged" };
  });
}

// ------------------------------------------------------------------ scenario 7

async function runNestedCoordinator(context) {
  const runId = context.runId("nested-coordinator");
  return withStore(context, "nested-coordinator", async (store) => {
    const engine = new context.modules.WorkflowEngine(context.engineOptions(store));
    const result = await engine.run(await context.workflow("nested-coordinator"), {}, { runId });
    assertStatus(result, "completed", "nested-coordinator");
    const data = result.state.outputs.coordinate?.data;
    assert.equal(data?.workers?.length, 2, `nested-coordinator: ${JSON.stringify(data)}`);
    assert.equal(data?.files?.length, 2);
    for (const file of data.files) await fs.access(path.join(context.workspace, file));
    await fs.access(path.join(context.workspace, "nested.json"));
    const workers = workersFromTrace(store, runId);
    assert.equal(
      workers.length,
      1,
      `nested-coordinator: expected one workflow worker, saw ${workers.length}`,
    );
    assertAttemptsClosed(store, runId, ["coordinate"], "nested-coordinator");
    await assertNoLiveWorkers(context.client, "nested-coordinator", workers);
    return { runId, nestedWorkers: data.workers, files: data.files };
  });
}

// ------------------------------------------------------------------ scenario 8

async function runConcurrentRuns(context) {
  const workflow = await context.workflow("concurrent-runs");
  const alphaRunId = context.runId("concurrent-runs-alpha");
  const betaRunId = context.runId("concurrent-runs-beta");
  const alphaStore = await context.openStore("concurrent-runs-alpha");
  const betaStore = await context.openStore("concurrent-runs-beta");
  try {
    const alpha = new context.modules.WorkflowEngine(context.engineOptions(alphaStore));
    const beta = new context.modules.WorkflowEngine(context.engineOptions(betaStore));
    const [alphaResult, betaResult] = await Promise.all([
      alpha.run(workflow, { tag: "alpha" }, { runId: alphaRunId }),
      beta.run(workflow, { tag: "beta" }, { runId: betaRunId }),
    ]);
    assertStatus(alphaResult, "completed", "concurrent-runs(alpha)");
    assertStatus(betaResult, "completed", "concurrent-runs(beta)");
    assert.deepEqual(alphaResult.state.outputs.work?.data, { tag: "alpha", file: "alpha.txt" });
    assert.deepEqual(betaResult.state.outputs.work?.data, { tag: "beta", file: "beta.txt" });

    const alphaTerminals = workerTerminalsFromTrace(alphaStore, alphaRunId);
    const betaTerminals = workerTerminalsFromTrace(betaStore, betaRunId);
    assert.equal(alphaTerminals.length, 1, "concurrent-runs(alpha): expected one worker");
    assert.equal(betaTerminals.length, 1, "concurrent-runs(beta): expected one worker");
    assert.notEqual(alphaTerminals[0], betaTerminals[0], "both runs used the same worker");
    for (const [result, own, foreign, runId, store, terminals] of [
      [alphaResult, "alpha", betaTerminals, alphaRunId, alphaStore, alphaTerminals],
      [betaResult, "beta", alphaTerminals, betaRunId, betaStore, betaTerminals],
    ]) {
      assert.equal(result.state.outputs.work?.data?.tag, own);
      const accepted = traceEvents(store, runId).filter(
        (event) => event.type === "co_agent_report",
      );
      assert.equal(accepted.length, 1, `${own}: expected exactly one accepted report`);
      const trace = JSON.stringify(traceEvents(store, runId));
      for (const terminal of foreign) {
        assert.equal(
          trace.includes(terminal),
          false,
          `${own}: the run inbox received the other run's worker ${terminal}`,
        );
      }
      for (const terminal of terminals) {
        assert.equal(trace.includes(terminal), true, `${own}: its own worker is not in the trace`);
      }
      assertNoDrainDiagnostics(store, runId, own);
    }
    await fs.access(path.join(context.workspace, "alpha.txt"));
    await fs.access(path.join(context.workspace, "beta.txt"));
    for (const [runId, store] of [
      [alphaRunId, alphaStore],
      [betaRunId, betaStore],
    ]) {
      await assertNoLiveWorkers(context.client, "concurrent-runs", workersFromTrace(store, runId));
    }
    return { alphaRunId, betaRunId };
  } finally {
    alphaStore.close();
    betaStore.close();
  }
}

// ------------------------------------------------------------------ scenario 9

const CHILD_SESSION_TOKENS = {
  first: "CHILD-SESSION-TOKEN-ALPHA",
  second: "CHILD-SESSION-TOKEN-BETA",
};

function childSegmentForAttempt(loaded, attemptId) {
  return loaded?.sessionSegments.find((segment) => segment.captureKey === `child:${attemptId}`);
}

function assertChildCapture(loaded, summary, attempt, token, otherToken, name) {
  const segment = childSegmentForAttempt(loaded, attempt.attemptId);
  assert.ok(segment, `${name}: no child segment captured for attempt ${attempt.attemptId}`);
  assert.ok(summary, `${name}: no child segment summary for attempt ${attempt.attemptId}`);
  assert.equal(summary.kind, "child", `${name}: segment is not a child segment`);
  assert.equal(summary.sessionId, attempt.sessionId, `${name}: segment session id diverged`);
  assert.equal(summary.sessionFile, attempt.sessionFile, `${name}: segment session file diverged`);
  assert.equal(summary.sessionFileAvailable, true, `${name}: session file is not available`);
  assert.equal(summary.sessionResumeCommand, `pi --session ${attempt.sessionFile}`);
  assert.equal(summary.session?.status, "complete", `${name}: capture is not complete`);
  assert.ok(summary.session?.entryCount > 0, `${name}: child capture has no entries`);
  assert.ok(summary.session?.eventCount > 0, `${name}: child capture has no events`);
  assert.deepEqual(
    summary.attempts.map((link) => link.attemptId),
    [attempt.attemptId],
    `${name}: child segment links another attempt`,
  );
  const entries = segment.entries ?? [];
  assert.ok(entries.length > 0, `${name}: child entries are missing`);
  const text = JSON.stringify(entries);
  assert.ok(text.includes(token), `${name}: captured conversation lacks its token`);
  assert.equal(text.includes(otherToken), false, `${name}: captured conversation mixes children`);
  for (const entry of entries) {
    assert.deepEqual(
      entry.owner,
      { kind: "step", nodeId: attempt.nodeId, attemptId: attempt.attemptId },
      `${name}: entry owner is not this child attempt`,
    );
  }
  for (const event of segment.events ?? []) {
    assert.deepEqual(
      event.owner,
      { kind: "step", nodeId: attempt.nodeId, attemptId: attempt.attemptId },
      `${name}: event owner is not this child attempt`,
    );
  }
}

async function runChildSessions(context) {
  assert.equal(
    typeof context.resumeChildSession,
    "function",
    "child-sessions: no child-session resume hook supplied",
  );
  assert.equal(
    typeof context.piwChildSnapshot,
    "function",
    "child-sessions: no piw child snapshot hook supplied",
  );
  assert.equal(
    typeof context.operator?.list,
    "function",
    "child-sessions: no operator hook supplied",
  );
  const runId = context.runId("child-sessions");
  return withStore(context, "child-sessions", async (store) => {
    const engine = new context.modules.WorkflowEngine(context.engineOptions(store));
    const result = await engine.run(await context.workflow("child-sessions"), {}, { runId });
    assertStatus(result, "completed", "child-sessions");
    assert.deepEqual(result.state.outputs.first?.data, {
      token: CHILD_SESSION_TOKENS.first,
    });
    assert.deepEqual(result.state.outputs.second?.data, {
      token: CHILD_SESSION_TOKENS.second,
    });

    const workers = workersFromTrace(store, runId);
    assert.equal(workers.length, 2, `child-sessions: expected two workers, saw ${workers.length}`);
    assert.equal(new Set(workers).size, 2, "child-sessions: duplicate worker ids");
    assertAttemptsClosed(store, runId, ["first", "second"], "child-sessions");
    await assertNoLiveWorkers(context.client, "child-sessions", workers);

    const attempts = store.listCoAgentAttempts(runId);
    assert.equal(
      attempts.length,
      2,
      `child-sessions: expected two attempts, saw ${attempts.length}`,
    );
    const first = attempts.find((attempt) => attempt.nodeId === "first");
    const second = attempts.find((attempt) => attempt.nodeId === "second");
    assert.ok(first && second, "child-sessions: both child attempts must exist");
    for (const attempt of [first, second]) {
      assert.equal(typeof attempt.sessionId, "string", "child-sessions: missing session id");
      assert.equal(typeof attempt.sessionDir, "string", "child-sessions: missing session dir");
      assert.equal(typeof attempt.sessionFile, "string", "child-sessions: missing session file");
      await fs.access(attempt.sessionFile);
    }
    assert.notEqual(first.sessionId, second.sessionId, "both children share one session id");
    assert.notEqual(first.sessionFile, second.sessionFile, "both children share one session file");
    assert.notEqual(
      path.join(first.sessionDir, "capture", `${first.sessionId}.jsonl`),
      path.join(second.sessionDir, "capture", `${second.sessionId}.jsonl`),
      "both children share one capture spool",
    );

    const loaded = store.readRun(runId);
    assertChildCapture(
      loaded,
      store.readChildSessionSegmentSummary(runId, `child:${first.attemptId}`),
      first,
      CHILD_SESSION_TOKENS.first,
      CHILD_SESSION_TOKENS.second,
      "child-sessions(first)",
    );
    assertChildCapture(
      loaded,
      store.readChildSessionSegmentSummary(runId, `child:${second.attemptId}`),
      second,
      CHILD_SESSION_TOKENS.second,
      CHILD_SESSION_TOKENS.first,
      "child-sessions(second)",
    );

    const listed = await context.operator.list(runId, { open: false });
    const receipt = Array.isArray(listed) ? listed[0] : listed;
    assert.ok(receipt !== undefined, "child-sessions: co-agent list returned no receipt");
    assert.equal(
      receipt.attempts.length,
      2,
      `child-sessions: list did not show both attempts: ${JSON.stringify(receipt).slice(0, 400)}`,
    );
    for (const attempt of [first, second]) {
      const row = receipt.attempts.find((candidate) => candidate.attemptId === attempt.attemptId);
      assert.ok(row, `child-sessions: list omitted attempt ${attempt.attemptId}`);
      assert.equal(row.sessionId, attempt.sessionId);
      assert.equal(row.sessionFile, attempt.sessionFile);
      assert.equal(row.sessionResumeCommand, `pi --session ${attempt.sessionFile}`);
      assert.equal(row.sessionFileAvailable, true);
    }

    for (const [attempt, token, otherToken] of [
      [first, CHILD_SESSION_TOKENS.first, CHILD_SESSION_TOKENS.second],
      [second, CHILD_SESSION_TOKENS.second, CHILD_SESSION_TOKENS.first],
    ]) {
      const resumed = await context.resumeChildSession({
        runId,
        nodeId: attempt.nodeId,
        attemptId: attempt.attemptId,
        sessionId: attempt.sessionId,
        sessionDir: attempt.sessionDir,
        sessionFile: attempt.sessionFile,
        resumeCommand: `pi --session ${attempt.sessionFile}`,
      });
      assert.equal(resumed.sessionId, attempt.sessionId, "resumed child changed session id");
      assert.equal(resumed.sessionFile, attempt.sessionFile, "resumed child changed session file");
      await fs.access(attempt.sessionFile);
      const snapshot = await context.piwChildSnapshot({
        runId,
        attemptId: attempt.attemptId,
        segmentKey: `child:${attempt.attemptId}`,
      });
      assert.equal(typeof snapshot, "string", "piw child snapshot is not text");
      assert.ok(
        snapshot.includes(attempt.sessionId),
        `piw child snapshot lacks session id: ${snapshot.slice(0, 600)}`,
      );
      assert.ok(
        snapshot.includes("available"),
        `piw child snapshot lacks file availability: ${snapshot.slice(0, 600)}`,
      );
      assert.ok(
        snapshot.includes(token),
        `piw child snapshot lacks captured token: ${snapshot.slice(0, 600)}`,
      );
      assert.equal(
        snapshot.includes(otherToken),
        false,
        "piw child snapshot mixes another child conversation",
      );
    }
    return { runId, first: first.sessionId, second: second.sessionId };
  });
}

// ------------------------------------------------------------------ registry

/**
 * Every scenario, with the workflow file it loads. `parallel-fanout` is listed
 * so an operator sees why it is absent from `--scenario all`: parallel fan-out
 * is blocked by HCO-85, and the runtime is sequential today.
 */
export const SCENARIOS = {
  "plan-devs-review": {
    description: "plan -> three sequential developers -> reviewer in one temp workspace",
    file: "plan-devs-review.workflow.ts",
    run: runPlanDevsReview,
  },
  "report-contract": {
    description: "valid and invalid report contract (planPath + developers)",
    file: "report-contract.workflow.ts",
    run: runReportContract,
  },
  "missing-report": {
    description: "idle worker without a report: two reminders, then a clear failure",
    file: "missing-report.workflow.ts",
    run: runMissingReport,
  },
  "cancel-timeout": {
    description: "cancel and timeout mid-run: interrupt, close, closed attempt row",
    file: "cancel-timeout.workflow.ts",
    run: runCancelTimeout,
  },
  "restart-adopt": {
    description: "runner restart: adopt the live worker, spawn no duplicate",
    file: "restart-adopt.workflow.ts",
    run: runRestartAdopt,
    needsRunnerHook: true,
  },
  "retained-worker": {
    description: "workerRetention always: the terminal run closes the worker it kept",
    file: "retained-worker.workflow.ts",
    run: runRetainedWorker,
    needsOperatorHook: true,
  },
  "nested-coordinator": {
    description: "one workflow co-agent spawns two trivial workers itself",
    file: "nested-coordinator.workflow.ts",
    run: runNestedCoordinator,
  },
  "concurrent-runs": {
    description: "two concurrent runs: per-run inbox isolation",
    file: "concurrent-runs.workflow.ts",
    run: runConcurrentRuns,
  },
  "child-sessions": {
    description: "two child sessions: captured in piw, resumable, isolated",
    file: "child-sessions.workflow.ts",
    run: runChildSessions,
  },
  "parallel-fanout": {
    description: "parallel co-agent fan-out in one run (not implemented yet)",
    blockedBy: "HCO-85",
  },
};

/** Scenario names that can run today. */
export function runnableScenarioNames() {
  return Object.entries(SCENARIOS)
    .filter(([, scenario]) => typeof scenario.run === "function")
    .map(([name]) => name);
}

/**
 * Parse one `--scenario` value: `all` selects every runnable scenario, and a
 * comma-separated list selects named scenarios. A blocked scenario is refused
 * with the blocking issue instead of silently doing nothing.
 */
export function parseScenarioSelection(value, known = SCENARIOS) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error("--scenario needs a value: all, or a comma-separated list of names");
  }
  if (value.trim() === "all") {
    return Object.entries(known)
      .filter(([, scenario]) => typeof scenario.run === "function")
      .map(([name]) => name);
  }
  const names = value
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name.length > 0);
  if (names.length === 0) throw new Error("--scenario selected no scenario names");
  for (const name of names) {
    const scenario = known[name];
    if (scenario === undefined) {
      throw new Error(
        `Unknown scenario ${JSON.stringify(name)}. Known: ${Object.keys(known).join(", ")}`,
      );
    }
    if (typeof scenario.run !== "function") {
      throw new Error(`Scenario ${JSON.stringify(name)} is blocked by ${scenario.blockedBy}`);
    }
  }
  return [...new Set(names)];
}

/**
 * Run the selected scenarios in order. A failing scenario is reported and the
 * suite continues, so one broken path does not hide the others. The caller owns
 * transport cleanup.
 */
export async function runScenarios(names, context) {
  const results = [];
  for (const name of names) {
    const scenario = SCENARIOS[name];
    context.stage(`${name}: start`);
    const started = Date.now();
    try {
      const facts = await scenario.run(context);
      const seconds = Math.round((Date.now() - started) / 1000);
      context.stage(`${name}: PASS (${seconds}s) ${JSON.stringify(facts).slice(0, 600)}`);
      results.push({ name, passed: true, seconds, facts });
    } catch (error) {
      const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
      const headline = message.split("\n").slice(0, 8).join(" | ");
      context.stage(`${name}: FAIL ${headline.slice(0, 1_200)}`);
      results.push({
        name,
        passed: false,
        seconds: Math.round((Date.now() - started) / 1000),
        error: message,
      });
    }
  }
  return results;
}
