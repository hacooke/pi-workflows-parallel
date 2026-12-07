import { existsSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import type { SpawnCoAgentParams } from "@hacooke/pi-co-agent";
import { canonicalJson, type JsonValue } from "../../state/json.js";
import { CancelledError, errorMessage, isClaimLostError, TimeoutError } from "../errors.js";
import { DEFAULT_CO_AGENT_REPORT_REMINDERS, MAX_CO_AGENT_REPORT_REMINDERS } from "../schema.js";
import type {
  CoAgentAttemptRecord,
  CoAgentBeginLaunchRequest,
  CoAgentCloseRequest,
  CoAgentReportReminderRequest,
  CoAgentReportRequest,
  CoAgentReportResult,
} from "../store.js";
import {
  CO_AGENT_COMMS_TOOLS,
  CO_AGENT_RESULT_SCHEMA,
  DEFAULT_CO_AGENT_ALLOWED_TOOLS,
  type CoAgentNodeDefinition,
  type CoAgentNodeResult,
  type CoAgentWorkerRetention,
  type WorkflowNodeContext,
  type WorkflowUpdateInput,
} from "../types.js";
import { defaultCoAgentClient, type CoAgentClient } from "./client.js";
import { coAgentSpawnName } from "./naming.js";
import {
  CoAgentOrchestrator,
  coAgentChildBinding,
  type CoAgentAcceptedReport,
  type CoAgentProgressUpdate,
  type CoAgentSettledReason,
} from "./orchestrator.js";

/**
 * Co-agent node runtime: spawn, wait, report, reminder, cleanup.
 *
 * This is the only place a co-agent node touches the transport. The runtime
 * owns workflow semantics — attempt identity, report validation, progress
 * projection, bounded missing-report recovery, and retention policy — and
 * `pi-co-agent` owns every terminal, backend command, inbox, and wait. Nothing
 * here imports Pi, a backend module, or `src/herdr`.
 *
 * Completion is report-based only. A worker going idle, finishing its turn, or
 * exiting is never success: the first terminal report committed to the durable
 * inbox is the only completion signal. Idle without a report is a bounded
 * reminder, then a clear node failure.
 *
 * Adoption and ambiguous-worker recovery belong to HCO-75. This runtime never
 * adopts, never kills an existing worker, and never guesses: an existing
 * durable attempt row is a blocker that names the run, node, attempt, launch
 * status, and stored terminal so an operator can decide.
 */

/**
 * One wait slice. Long enough to avoid a backend subprocess storm, short
 * enough that a report is noticed promptly while the child keeps working.
 * The engine's node deadline is enforced through `signal`; the runtime adds no
 * second deadline.
 */
export const CO_AGENT_WAIT_SLICE_MS = 30_000;

/** Progress update key prefix; one progress entry per co-agent node. */
export const CO_AGENT_PROGRESS_KEY_PREFIX = "co-agent:";

/** Publish a workflow update for the active attempt, keyed for idempotency. */
export type CoAgentPublishUpdate = (
  update: WorkflowUpdateInput,
  idempotencyKey?: string,
) => Promise<unknown>;

/**
 * The durable co-agent surface of `WorkflowRunStore`. Narrow on purpose: the
 * runtime must not depend on the whole workflow store, and a runner-backed
 * store may answer either synchronously or through the runner protocol.
 */
export type CoAgentRuntimeStore = {
  beginCoAgentLaunch(
    runId: string,
    request: CoAgentBeginLaunchRequest,
  ): CoAgentAttemptRecord | Promise<CoAgentAttemptRecord>;
  completeCoAgentLaunch(
    runId: string,
    request: { attemptId: string; backendId: string; terminalName: string; inboxKey?: string },
  ): CoAgentAttemptRecord | Promise<CoAgentAttemptRecord>;
  recordCoAgentReport(
    runId: string,
    request: CoAgentReportRequest,
  ): CoAgentReportResult | Promise<CoAgentReportResult>;
  recordCoAgentReportReminder(
    runId: string,
    request: CoAgentReportReminderRequest,
  ): CoAgentAttemptRecord | Promise<CoAgentAttemptRecord>;
  closeCoAgentAttempt(
    runId: string,
    request: CoAgentCloseRequest,
  ): CoAgentAttemptRecord | Promise<CoAgentAttemptRecord>;
  findCoAgentAttempt(
    runId: string,
    nodeId: string,
  ): CoAgentAttemptRecord | undefined | Promise<CoAgentAttemptRecord | undefined>;
};

/** Construction seam: injected transport, store, and test knobs. */
export type CoAgentRuntimeOptions = {
  /** Durable attempt store, scoped to the running workflow. */
  store: CoAgentRuntimeStore;
  /**
   * Transport client. Defaults to the process-wide `pi-co-agent` client, which
   * initialises the backend once per runner process.
   */
  client?: CoAgentClient;
  /** Resolved Pi executable for the spawned worker. Defaults to `pi`. */
  piBinary?: string;
  /** Wait slice override; tests shrink it instead of waiting 30 s. */
  waitSliceMs?: number;
  /** Bridge path resolver override; defaults to `workflowStatusBridgePath`. */
  bridgePath?: () => string;
};

/** Durable worker identity the node owns once the spawn returned. */
export type CoAgentWorker = {
  backendId: string;
  terminalName: string;
  /** Inbox key reports arrive under; also the message `taskId`. */
  inboxKey: string;
};

/** Terminal outcome class used for the retention decision. */
export type CoAgentWorkerOutcome = "completed" | "failed" | "aborted" | "cancelled" | "timed_out";

/**
 * Run one co-agent node attempt to a terminal report or a clear failure.
 *
 * Returns the durable node output for an accepted `completed` report. A
 * `failed`/`aborted` report throws a node failure, a `cancelled` report (or a
 * cancelled signal) throws `CancelledError`, and a node timeout surfaces as the
 * engine's own abort reason so the engine records `timed_out`.
 */
export async function runCoAgentNode(
  node: CoAgentNodeDefinition,
  context: WorkflowNodeContext,
  runId: string,
  nodeId: string,
  attemptId: string,
  signal: AbortSignal,
  publishUpdate: CoAgentPublishUpdate,
  options: CoAgentRuntimeOptions,
): Promise<CoAgentNodeResult> {
  const client = options.client ?? defaultCoAgentClient();
  const store = options.store;
  const waitSliceMs = options.waitSliceMs ?? CO_AGENT_WAIT_SLICE_MS;

  // One orchestrator per node execution, with only this node's child registered.
  // Graph execution is sequential today, so a sibling co-agent node cannot race
  // this drain; a parallel co-agent feature must share one per-run orchestrator
  // and dispatch by child key instead (deferred, see HCO-75 notes).
  const orchestrator = new CoAgentOrchestrator({ client, runId });
  // Before spawn: a child's first report must never race the mailbox creation.
  const orchestratorKey = await orchestrator.ensureInbox();

  const existing = await store.findCoAgentAttempt(runId, nodeId);
  if (existing !== undefined) {
    throw new Error(existingAttemptBlocker({ runId, nodeId, attemptId, existing }));
  }

  const prompt = await node.prompt(context);
  if (signal.aborted) throw abortError(signal);

  const name = coAgentSpawnName({ runId, nodeId, attemptId });
  // Every fallible input is resolved before the launch intent is recorded, so a
  // failure here cannot leave an orphaned `launching` row that blocks the node.
  const bridgePath = (options.bridgePath ?? workflowStatusBridgePath)();
  const stateRoot = await client.resolveStateRoot();
  const backend = client.resolveBackend();

  await store.beginCoAgentLaunch(runId, {
    attemptId,
    nodeId,
    terminalName: name,
    orchestratorKey,
  });

  let worker: CoAgentWorker | undefined;
  let spawnedBackendId: string | undefined;
  try {
    const spawned = await client.spawn(
      spawnParams({
        node,
        name,
        orchestratorKey,
        prompt,
        bridgePath,
        stateRoot,
        backend,
        piBinary: options.piBinary ?? "pi",
      }),
    );
    if (!spawned.ok) {
      // pi-co-agent discards a child it cannot finish spawning, so the typed
      // failure is the transport's guarantee that nothing was left running.
      throw new Error(`Co-agent worker for node ${nodeId} could not start: ${spawned.error}`);
    }
    spawnedBackendId = spawned.value.backendId;
    // pi-co-agent owns the returned identity: never recompute or shorten it. A
    // handle without an inbox key cannot route its own reports, so it is a
    // launch failure, not a guessable name.
    const terminalName = spawned.value.terminalName;
    const inboxKey = spawned.value.inboxKey;
    if (terminalName === undefined || inboxKey === undefined) {
      throw new Error(
        `Co-agent worker for node ${nodeId} returned no durable terminal/inbox identity (backend ${spawned.value.backendId})`,
      );
    }
    worker = { backendId: spawned.value.backendId, terminalName, inboxKey };
    await store.completeCoAgentLaunch(runId, {
      attemptId,
      backendId: worker.backendId,
      terminalName,
      inboxKey,
    });
  } catch (error) {
    // Any throw between the launch intent and the recorded identity must leave
    // neither a live worker nor an open row. The worker is best-effort cleaned
    // up; the row records why, so the next attempt gets a clear blocker instead
    // of silent corruption.
    if (worker !== undefined) await discardWorker(client, worker);
    else if (spawnedBackendId !== undefined) {
      await discardWorker(client, { backendId: spawnedBackendId });
    }
    await closeLaunchRow(store, runId, attemptId, errorMessage(error));
    throw error;
  }

  /* istanbul ignore if -- the launch block either records the worker or throws */
  if (worker === undefined) {
    throw new Error(`Co-agent worker for node ${nodeId} was not recorded after a successful spawn`);
  }
  orchestrator.registerChild(
    coAgentChildBinding({
      key: worker.inboxKey,
      attemptId,
      store: { recordCoAgentReport: (request) => store.recordCoAgentReport(runId, request) },
      commitProgress: async (update: CoAgentProgressUpdate) => {
        await publishUpdate(progressUpdate(node, nodeId, update), update.idempotencyKey);
      },
      // Validate before the terminal commit and ack. A rejected report is never
      // stored as accepted; the orchestrator acks it and the node fails.
      prepareTerminal: (data) => validatedData(node, data, context),
      settledReason: () => durableSettledReason(store, runId, nodeId, attemptId),
    }),
  );

  // Retention notes (deferred to HCO-75): a retained worker leaves the attempt
  // row open, and this package has no operator surface yet to adopt, mark
  // ambiguous, or close it. Until HCO-75, keep `never` for unattended runs.
  const retention = node.workerRetention ?? "never";
  let stopped = false;
  const stop = async (outcome: CoAgentWorkerOutcome, error?: string): Promise<void> => {
    if (stopped) return;
    stopped = true;
    if (!shouldCloseWorker(retention, outcome)) return;
    // Interrupt first so the worker stops its current turn, then close it.
    // Both are pi-co-agent calls; the runtime never runs a backend command.
    await client.interrupt(worker.backendId);
    const closed = await client.close(worker.backendId, { inboxKey: worker.inboxKey });
    const closeError = closed.ok ? undefined : closed.error;
    const recorded = joinErrors(error, closeError);
    await store.closeCoAgentAttempt(runId, {
      attemptId,
      ...(recorded === undefined ? {} : { error: recorded }),
    });
  };

  try {
    const accepted = await awaitTerminalReport({
      client,
      orchestrator,
      worker,
      node,
      nodeId,
      runId,
      attemptId,
      store,
      signal,
      waitSliceMs,
    });
    const result = nodeResult({ accepted, worker });
    await stop(result.state, result.state === "completed" ? undefined : result.message);
    if (result.state === "completed") return result;
    if (result.state === "cancelled") throw new CancelledError(result.message);
    throw new Error(
      `Co-agent worker ${worker.terminalName} for node ${nodeId} reported ${result.state}: ${result.message}`,
    );
  } catch (error) {
    // A lost claim means another runner owns this run now. Do not touch its
    // worker and do not write a terminal event into a fenced run.
    if (isClaimLostError(error)) throw error;
    if (signal.aborted) {
      const abort = abortError(signal);
      await stop(abortOutcome(abort), errorMessage(abort));
      throw abort;
    }
    await stop("failed", errorMessage(error));
    throw error;
  }
}

/**
 * Absolute path of the child bridge extension that provides `workflow_status`.
 *
 * A path lookup, not an import: the workflows layer stays independent of the
 * extension layer and of Pi. The built layout is
 * `dist/workflows/co-agent/runtime.js` → `dist/extension/co-agent-bridge.js`;
 * in a source checkout the `.ts` sibling resolves instead.
 */
export function workflowStatusBridgePath(moduleUrl: string = import.meta.url): string {
  const extensionDir = normalize(join(dirname(fileURLToPath(moduleUrl)), "..", "..", "extension"));
  const candidates = ["co-agent-bridge.js", "co-agent-bridge.ts"].map((file) =>
    join(extensionDir, file),
  );
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found === undefined) {
    throw new Error(
      `Co-agent workflow bridge extension is missing; looked for ${candidates.join(", ")}`,
    );
  }
  return found;
}

/** Effective worker tool list: the node's exact list plus the comms tools. */
export function coAgentAllowedTools(node: CoAgentNodeDefinition): string[] {
  const tools = [...(node.allowedTools ?? DEFAULT_CO_AGENT_ALLOWED_TOOLS)];
  for (const tool of CO_AGENT_COMMS_TOOLS) {
    if (!tools.includes(tool)) tools.push(tool);
  }
  return tools;
}

/**
 * Bounded missing-report budget. `onMissingReport: "fail"` sends no reminder,
 * `maxReportReminders` defaults to 2, and the contract maximum is 2.
 */
export function coAgentReportReminderBudget(node: CoAgentNodeDefinition): number {
  if ((node.onMissingReport ?? "remind") === "fail") return 0;
  const configured = node.maxReportReminders ?? DEFAULT_CO_AGENT_REPORT_REMINDERS;
  return Math.min(Math.max(configured, 0), MAX_CO_AGENT_REPORT_REMINDERS);
}

/**
 * Whether the worker must be closed after a terminal outcome.
 *
 * `never`: close every time. `always`: never auto-close; the terminal stays for
 * inspection. `on-success`: keep only after `completed`. `on-failure`: keep
 * only after a non-success outcome.
 */
export function shouldCloseWorker(
  retention: CoAgentWorkerRetention,
  outcome: CoAgentWorkerOutcome,
): boolean {
  switch (retention) {
    case "always":
      return false;
    case "never":
      return true;
    case "on-success":
      return outcome !== "completed";
    case "on-failure":
      return outcome === "completed";
  }
}

/** Text of one bounded missing-report reminder. Names the tool and the states. */
export function coAgentReminderMessage(reminderNumber: number, limit: number): string {
  return [
    `No final report has been received for this workflow step (reminder ${reminderNumber} of ${limit}).`,
    `Call the workflow_status tool now with state "completed" (or "failed", "aborted", "cancelled") and a message describing the outcome.`,
    "Finishing a turn without a terminal report leaves the workflow waiting, and the step fails once the reminders are exhausted.",
  ].join(" ");
}

type AwaitReportOptions = {
  client: CoAgentClient;
  orchestrator: CoAgentOrchestrator;
  worker: CoAgentWorker;
  node: CoAgentNodeDefinition;
  nodeId: string;
  runId: string;
  attemptId: string;
  store: CoAgentRuntimeStore;
  signal: AbortSignal;
  waitSliceMs: number;
};

/**
 * Wait loop: drain, commit (inside the orchestrator), ack, then wait one slice.
 * Returns the first accepted terminal report; never treats idle as success.
 */
async function awaitTerminalReport(options: AwaitReportOptions): Promise<CoAgentAcceptedReport> {
  const { client, orchestrator, worker, signal, waitSliceMs } = options;
  const reminderLimit = coAgentReportReminderBudget(options.node);
  let reminders = 0;

  for (;;) {
    if (signal.aborted) throw abortError(signal);
    const drained = await drainOrFail(options, orchestrator);
    if (drained !== undefined) return drained;

    const snapshot = await client.wait(worker.backendId, { timeoutMs: waitSliceMs, signal });
    if (signal.aborted) throw abortError(signal);
    if (!snapshot.ok) {
      throw new Error(
        `Co-agent worker ${worker.terminalName} for node ${options.nodeId} could not be waited for: ${snapshot.error}`,
      );
    }
    switch (snapshot.value.kind) {
      case "timeout":
        // The slice ended normally; the worker may still be working.
        continue;
      case "interrupted":
        // The wait was cancelled (steering pause), not the worker. Re-wait.
        continue;
      case "aborted":
        throw abortError(signal);
      case "fault":
        throw new Error(
          `Co-agent worker ${worker.terminalName} for node ${options.nodeId} failed in the backend: ${snapshot.value.error ?? "unknown backend fault"}`,
        );
      case "success":
        break;
    }

    // The worker stopped working. Drain once more: a report written at the end
    // of the turn can land after the previous drain.
    const late = await drainOrFail(options, orchestrator);
    if (late !== undefined) return late;

    const state = snapshot.value.state;
    if (state !== undefined && state !== "live") {
      throw new Error(
        `Co-agent worker ${worker.terminalName} for node ${options.nodeId} is ${state} and sent no final report; the node cannot succeed without a report`,
      );
    }
    // Never steer an agent that is still working: `success` means the observed
    // wait ended, not that the current turn is over. Re-wait instead.
    if (snapshot.value.agentStatus === "working") continue;
    if (reminders >= reminderLimit) {
      throw new Error(missingReportError(options, state, reminders));
    }
    // An abort that landed between the wait and the reminder must suppress it.
    if (signal.aborted) throw abortError(signal);
    await remind(options, reminders + 1, reminderLimit);
    reminders += 1;
  }
}

/**
 * Drain once and return this child's accepted terminal report. A report the
 * node validator rejected fails the node: it was acked without a commit, so it
 * cannot redeliver and the failure must be explicit.
 *
 * No fallback to another child: a retried or superseded worker's report must
 * never be adopted by key mismatch. `drain.terminals` only ever contains
 * reports the orchestrator committed for this run's registered children.
 */
async function drainOrFail(
  options: AwaitReportOptions,
  orchestrator: CoAgentOrchestrator,
): Promise<CoAgentAcceptedReport | undefined> {
  const drain = await orchestrator.drain();
  // Drain diagnostics (`stale`, `malformed`, `duplicates`, `ackError`) are not
  // surfaced as workflow events yet; wiring them to the trace is deferred to
  // HCO-75. Behaviour here only consumes this child's accepted/rejected report.
  const terminal = drain.terminals.find((entry) => entry.childKey === options.worker.inboxKey);
  if (terminal !== undefined) return terminal;
  const rejected = drain.rejected.find((entry) => entry.childKey === options.worker.inboxKey);
  if (rejected !== undefined) {
    throw new Error(
      `Co-agent worker ${options.worker.terminalName} for node ${options.nodeId} sent a report the node validator rejected: ${rejected.error}`,
    );
  }
  return undefined;
}

/** Record and deliver one bounded missing-report reminder. */
async function remind(
  options: AwaitReportOptions,
  reminderNumber: number,
  limit: number,
): Promise<void> {
  const message = coAgentReminderMessage(reminderNumber, limit);
  // Record before sending: the stored count is the durable bound, so a crash
  // between the two can never turn into an unbounded nudge loop.
  await options.store.recordCoAgentReportReminder(options.runId, {
    attemptId: options.attemptId,
    reminderNumber,
    message,
  });
  const sent = await options.client.message({
    backendId: options.worker.backendId,
    prompt: message,
    type: "steer",
    taskId: options.worker.inboxKey,
    requireInbox: true,
  });
  if (!sent.ok) {
    throw new Error(
      `Co-agent worker ${options.worker.terminalName} for node ${options.nodeId} could not be reminded: ${sent.error}`,
    );
  }
}

function missingReportError(
  options: AwaitReportOptions,
  state: string | undefined,
  reminders: number,
): string {
  const where = state === undefined ? "" : ` (terminal state: ${state})`;
  const attempts =
    reminders === 0
      ? "no reminder was configured"
      : `${reminders} reminder${reminders === 1 ? "" : "s"} sent`;
  return `Co-agent worker ${options.worker.terminalName} for node ${options.nodeId} stopped without a final report${where}; ${attempts}. It never called workflow_status with a terminal state, so the node cannot succeed.`;
}

/**
 * Durable node output. `data` comes from the already-committed report record:
 * the orchestrator ran the validator before the commit, so the result can never
 * expose data the validator rejected.
 */
function nodeResult(options: {
  accepted: CoAgentAcceptedReport;
  worker: CoAgentWorker;
}): CoAgentNodeResult {
  const report = options.accepted.report;
  const data = options.accepted.record.data;
  return {
    schema: CO_AGENT_RESULT_SCHEMA,
    state: report.state,
    message: report.message,
    ...(data === undefined ? {} : { data }),
    worker: { backendId: options.worker.backendId, terminalName: options.worker.terminalName },
  };
}

/**
 * Run the node's validator over the report data and prove the result is plain
 * JSON before it becomes durable output. A validator that returns `undefined`
 * leaves `data` out of the node output.
 */
async function validatedData(
  node: CoAgentNodeDefinition,
  data: JsonValue | undefined,
  context: WorkflowNodeContext,
): Promise<JsonValue | undefined> {
  if (node.validate === undefined) return data;
  const validated = await node.validate(data, context);
  if (validated === undefined) return undefined;
  try {
    return JSON.parse(canonicalJson(validated)) as JsonValue;
  } catch (error) {
    throw new Error(
      `Co-agent node validate must return JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Workflow update projection of a non-terminal worker report. */
function progressUpdate(
  node: CoAgentNodeDefinition,
  nodeId: string,
  update: CoAgentProgressUpdate,
): WorkflowUpdateInput {
  return {
    type: "progress",
    key: `${CO_AGENT_PROGRESS_KEY_PREFIX}${nodeId}`,
    data: {
      schema: "pi-workflows.progress.v1",
      status: update.status,
      // The update schema bounds progress.label at 200 chars; `role` is not
      // length-bounded by the node contract, so the projection truncates.
      label: node.role.slice(0, 200),
      phase: update.report.state,
    },
  };
}

type SpawnParamsOptions = {
  node: CoAgentNodeDefinition;
  name: string;
  orchestratorKey: string;
  prompt: string;
  bridgePath: string;
  /** Inbox state root the client's store actually uses. */
  stateRoot: string;
  /** Backend kind the client actually drives. */
  backend: string;
  piBinary: string;
};

/**
 * The exact child contract, built from already-resolved inputs so nothing can
 * throw after the launch intent is recorded. The state root is the one the
 * injected store uses, so parent and child cannot end up on different inbox
 * roots; the backend kind is the one the client actually selects.
 */
function spawnParams(init: SpawnParamsOptions): SpawnCoAgentParams {
  const { node, name, orchestratorKey, prompt, bridgePath, stateRoot, backend, piBinary } = init;
  return {
    name,
    prompt,
    skills: node.skills ?? [],
    directory: node.projectCwd,
    allowedTools: coAgentAllowedTools(node),
    extensions: [bridgePath],
    noDefaultExtensions: true,
    reportToolNames: ["workflow_status"],
    parentKey: orchestratorKey,
    piBinary,
    env: {
      PI_CO_AGENT_STATE_DIR: stateRoot,
      PI_CO_AGENT_BACKEND: backend,
    },
    ...(node.model === undefined ? {} : { model: node.model }),
    ...(node.thinking === undefined ? {} : { thinking: node.thinking }),
    ...(node.backendOptions === undefined ? {} : { backendOptions: node.backendOptions }),
  };
}

/**
 * Durable settled state for this attempt, read through the store so a resumed
 * runner cannot commit progress for an attempt another runner already reported
 * or closed. The attempt row is the machine-read record:
 *
 * - no non-closed row → the attempt was closed;
 * - a different attempt's row → this attempt is superseded;
 * - an accepted report on this attempt → already reported;
 * - otherwise → still writable.
 *
 * Existing reader only; adoption and ambiguity policy stay in HCO-75.
 */
async function durableSettledReason(
  store: CoAgentRuntimeStore,
  runId: string,
  nodeId: string,
  attemptId: string,
): Promise<CoAgentSettledReason | undefined> {
  const current = await store.findCoAgentAttempt(runId, nodeId);
  if (current === undefined || current.attemptId !== attemptId) return "attempt-closed";
  if (current.report !== undefined) return "already-reported";
  return undefined;
}

/**
 * Best-effort worker discard for a launch that cannot be recorded. Interrupt and
 * close failures are ignored: the caller is already failing the node, and the
 * durable row records the launch error so the next attempt gets a blocker.
 */
async function discardWorker(
  client: CoAgentClient,
  worker: { backendId: string; inboxKey?: string },
): Promise<void> {
  try {
    await client.interrupt(worker.backendId);
  } catch {
    // Best effort: the terminal may already be gone.
  }
  try {
    await client.close(
      worker.backendId,
      worker.inboxKey === undefined ? {} : { inboxKey: worker.inboxKey },
    );
  } catch {
    // Best effort: the launch error is the error worth reporting.
  }
}

/**
 * Close the launch row with the failure reason. A lost claim is rethrown (a
 * fenced runner must stop writing); any other cleanup failure is swallowed so
 * it cannot hide the launch error. The open row then remains a clear blocker.
 */
async function closeLaunchRow(
  store: CoAgentRuntimeStore,
  runId: string,
  attemptId: string,
  error: string,
): Promise<void> {
  try {
    await store.closeCoAgentAttempt(runId, { attemptId, error });
  } catch (cleanupError) {
    if (isClaimLostError(cleanupError)) throw cleanupError;
  }
}

/**
 * Blocker for an existing durable attempt. Adoption, ambiguous-worker
 * reconciliation, and retry policy are HCO-75; until then the safe behaviour is
 * a clear failure that names everything an operator needs, never a silent
 * respawn and never a blind kill.
 */
function existingAttemptBlocker(options: {
  runId: string;
  nodeId: string;
  attemptId: string;
  existing: CoAgentAttemptRecord;
}): string {
  const { runId, nodeId, attemptId, existing } = options;
  const worker =
    existing.backendId === undefined
      ? `terminal ${existing.terminalName} (no backend id recorded)`
      : `terminal ${existing.terminalName} (backend ${existing.backendId})`;
  const report =
    existing.report === undefined
      ? "no accepted report"
      : `accepted ${existing.report.state} report from ${existing.report.recordedAt}`;
  const sameAttempt = existing.attemptId === attemptId ? "this attempt" : "an earlier attempt";
  return [
    `Co-agent node ${nodeId} in run ${runId} already has durable worker state from ${sameAttempt}:`,
    `attempt ${existing.attemptId}, launch status ${existing.launchStatus}, ${worker}, ${report}.`,
    `Starting attempt ${attemptId} would spawn a second worker, so this node stops here.`,
    "Adopting, recovering, marking ambiguous, or closing an existing co-agent attempt is not implemented yet (HCO-75), and this package has no operator command for it. Until then this node stays blocked: retain fewer workers, or start a new run, and do not retry this attempt.",
  ].join(" ");
}

function abortOutcome(error: Error): CoAgentWorkerOutcome {
  return error instanceof TimeoutError ? "timed_out" : "cancelled";
}

/** The engine's abort reason, mirrored so timeout/cancel classification matches. */
function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason ?? new CancelledError();
  return reason instanceof Error ? reason : new CancelledError(String(reason));
}

function joinErrors(...errors: Array<string | undefined>): string | undefined {
  const parts = errors.filter((error): error is string => error !== undefined && error !== "");
  return parts.length === 0 ? undefined : parts.join("; ");
}
