import { existsSync, lstatSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import type { SpawnCoAgentParams } from "@hacooke/pi-co-agent";
import {
  boundedCoAgentText,
  coAgentSessionSpoolFile,
  ensureCoAgentPrivateDir,
  purgeCoAgentCaptureSpool,
} from "../../state/co-agent-files.js";
import {
  CO_AGENT_RUN_CLEANUP_SCHEMA,
  coAgentDisplayLabel,
  coAgentInboxKeyFromTerminal,
} from "../../state/co-agent.js";
import { canonicalJson, type JsonValue } from "../../state/json.js";
import { CancelledError, errorMessage, isClaimLostError, TimeoutError } from "../errors.js";
import {
  DEFAULT_CO_AGENT_REPORT_REMINDERS,
  MAX_CO_AGENT_REPORT_REMINDERS,
  assertValidCoAgentNode,
} from "../schema.js";
import type {
  CoAgentAttemptRecord,
  CoAgentBeginLaunchRequest,
  CoAgentCloseRequest,
  CoAgentEnsureSessionRequest,
  CoAgentReportRecord,
  CoAgentReportReminderRequest,
  CoAgentReportRequest,
  CoAgentReportResult,
  CoAgentSessionImportRequest,
  CoAgentSessionImportResult,
  CoAgentSessionRecord,
} from "../store.js";
import {
  CO_AGENT_COMMS_TOOLS,
  CO_AGENT_REPORT_SCHEMA,
  CO_AGENT_RESULT_SCHEMA,
  DEFAULT_CO_AGENT_ALLOWED_TOOLS,
  type CoAgentNodeDefinition,
  type CoAgentNodeResult,
  type CoAgentWorkerRetention,
  type WorkflowNodeContext,
  type WorkflowUpdateInput,
} from "../types.js";
import { MAX_UPDATE_DATA_BYTES } from "../updates.js";
import { defaultCoAgentClient, type CoAgentClient } from "./client.js";
import {
  CO_AGENT_EXTENSIONS_ENV,
  resolveCoAgentEnvironmentExtensions,
  resolveCoAgentExtensions,
} from "./extensions.js";
import { assertUsableCoAgentModel } from "./model.js";
import { coAgentOrchestratorKey, coAgentSpawnName } from "./naming.js";
import {
  CoAgentOrchestrator,
  coAgentChildBinding,
  type CoAgentAcceptedReport,
  type CoAgentDrainResult,
  type CoAgentProgressUpdate,
  type CoAgentSettledReason,
} from "./orchestrator.js";
import { assertUsableProjectCwd } from "./project-cwd.js";
import {
  coAgentAttemptHash,
  findCandidates,
  reconcileCoAgentAttempt,
  type CoAgentRecoveryStore,
} from "./recovery.js";
import {
  coAgentMessageOnlyDataError,
  coAgentMissingReportSchemaDataError,
  coAgentReportContract,
} from "./report-contract.js";
import {
  CO_AGENT_REPORT_SCHEMA_ENV,
  CO_AGENT_MESSAGE_ONLY_SCHEMA_ENV_VALUE,
  coAgentReportDataIssues,
  coAgentReportSchemaEnvValue,
} from "./report-schema.js";
import {
  coAgentPersistentSessionIdentity,
  coAgentSessionEnv,
  coAgentSessionFileIssue,
  coAgentSessionIdentity,
  coAgentSessionResumePiArgs,
  coAgentSessionRoot,
  type CoAgentSessionIdentityReport,
} from "./session.js";
import { resolveCoAgentSkills } from "./skills.js";

/**
 * Co-agent node runtime: recovery, spawn, wait, report, reminder, cleanup.
 *
 * This is the only place a co-agent node touches the transport. The runtime
 * owns workflow semantics — attempt identity, restart recovery, report
 * validation, progress projection, drain diagnostics, bounded missing-report
 * recovery, and retention policy — and `pi-co-agent` owns every terminal,
 * backend command, inbox, and wait. Nothing here imports Pi, a backend module,
 * or `src/herdr`.
 *
 * Completion is report-based only. A worker going idle, finishing its turn, or
 * exiting is never success: the first terminal report committed to the durable
 * inbox is the only completion signal. Idle without a report is a bounded
 * reminder, then a clear node failure.
 *
 * Restart recovery is adopt-first and lives in `recovery.ts`: an existing
 * worker is adopted (never killed just because a runner restarted), an accepted
 * report is reused, and only an unrecoverable outcome becomes a blocker naming
 * run, node, attempt, terminal, and last state. Ambiguous evidence keeps its row;
 * a worker that provably no longer exists closes its row so the next attempt is
 * clean.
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

/**
 * Drain diagnostics update type and key prefix. Inbox facts a runner acked
 * without committing anything are recorded as their own durable update, so a
 * stale, malformed, duplicate, or unacked report is never a silent drop.
 */
export const CO_AGENT_DRAIN_UPDATE_TYPE = "co-agent.drain";
export const CO_AGENT_DRAIN_KEY_PREFIX = "co-agent:drain:";

/** Versioned schema id of a recorded drain-diagnostic payload. */
export const CO_AGENT_DRAIN_SCHEMA = "pi-workflows.co-agent-drain.v1";

/** Recovery decisions are recorded as their own update, one per node. */
export const CO_AGENT_RECOVERY_UPDATE_TYPE = "co-agent.recovery";
export const CO_AGENT_RECOVERY_KEY_PREFIX = "co-agent:recovery:";

/** Versioned schema id of a recorded recovery-note payload. */
export const CO_AGENT_RECOVERY_SCHEMA = "pi-workflows.co-agent-recovery.v1";

/**
 * Durable note for a worker the node did not close: one kept by
 * `workerRetention` for the rest of this run, or one whose close failed so its
 * row stays open for terminal-run cleanup. One update per node, overwritten as
 * outcomes change; it always names the exact next step that exists.
 */
export const CO_AGENT_RETENTION_UPDATE_TYPE = "co-agent.retention";
export const CO_AGENT_RETENTION_KEY_PREFIX = "co-agent:retention:";

/** Versioned schema id of a recorded retention-note payload. */
export const CO_AGENT_RETENTION_SCHEMA = "pi-workflows.co-agent-retention.v1";

/** Versioned schema id of the terminal run-cleanup result. */
export { CO_AGENT_RUN_CLEANUP_SCHEMA };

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
export type CoAgentRuntimeStore = CoAgentRecoveryStore & {
  beginCoAgentLaunch(
    runId: string,
    request: CoAgentBeginLaunchRequest,
  ): CoAgentAttemptRecord | Promise<CoAgentAttemptRecord>;
  completeCoAgentLaunch(
    runId: string,
    request: { attemptId: string; backendId: string; terminalName: string; inboxKey?: string },
  ): CoAgentAttemptRecord | Promise<CoAgentAttemptRecord>;
  /** Records the child Pi session identity the worker reported (HCO-99). */
  recordCoAgentSessionIdentity(
    runId: string,
    request: {
      attemptId: string;
      sessionId: string;
      sessionDir: string;
      sessionFile?: string;
    },
  ): CoAgentAttemptRecord | Promise<CoAgentAttemptRecord>;
  /** Imports the child conversation captured in its spool (HCO-100). */
  importCoAgentSession(
    runId: string,
    request: CoAgentSessionImportRequest,
  ): CoAgentSessionImportResult | Promise<CoAgentSessionImportResult>;
  /** Reads the durable mapping of one persistent role session (HCO-110). */
  findCoAgentSession(
    runId: string,
    sessionKey: string,
  ): CoAgentSessionRecord | undefined | Promise<CoAgentSessionRecord | undefined>;
  /** Ensures the durable mapping of one persistent role session (HCO-110). */
  ensureCoAgentSession(
    runId: string,
    request: CoAgentEnsureSessionRequest,
  ): CoAgentSessionRecord | Promise<CoAgentSessionRecord>;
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
  /** Every non-closed attempt of the run, for the terminal-run inbox decision. */
  findOpenCoAgentAttempts(runId: string): CoAgentAttemptRecord[] | Promise<CoAgentAttemptRecord[]>;
  /** Every attempt of the run, open and closed, for settled-report replay. */
  listCoAgentAttempts(
    runId: string,
    options?: { openOnly?: boolean },
  ): CoAgentAttemptRecord[] | Promise<CoAgentAttemptRecord[]>;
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
  /**
   * Root directory for child Pi sessions (HCO-99). Defaults to
   * `PI_WORKFLOWS_CO_AGENT_SESSION_DIR`, then `<state root>/co-agent-sessions`,
   * so sessions never land in the user's real Pi session directory.
   */
  sessionDir?: string;
  /**
   * Environment read for `PI_WORKFLOWS_CO_AGENT_SESSION_DIR`. Defaults to
   * `process.env`; tests inject one instead of mutating the real environment.
   */
  sessionEnv?: Readonly<Record<string, string | undefined>>;
  /**
   * Environment read for `PI_WORKFLOWS_CO_AGENT_EXTENSIONS`. Defaults to
   * `process.env`; tests inject one instead of mutating the real environment.
   * The allowlist is applied to every worker this runtime spawns.
   */
  extensionsEnv?: Readonly<Record<string, string | undefined>>;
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
  // The definition is the authority. Re-checking it here fails a hand-built
  // node before the run inbox or any launch row exists, instead of degrading
  // into a silent no-contract or name-lookup path.
  assertValidCoAgentNode(node, nodeId);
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

  if (node.sessionKey !== undefined) {
    const session = await store.findCoAgentSession(runId, node.sessionKey);
    if (session !== undefined && session.nodeId !== nodeId) {
      throw new Error(
        `Co-agent persistent session ${node.sessionKey} in run ${runId} belongs to node ${session.nodeId}, not node ${nodeId}; one node owns each sessionKey within a run`,
      );
    }
    await closePersistentSessionPredecessors({
      client,
      store,
      runId,
      nodeId,
      attemptId,
      sessionKey: node.sessionKey,
    });
  }

  // Every open row of this node, newest first: a single row from an earlier
  // attempt is still adoptable, and several rows are ambiguous.
  const open = (await store.findOpenCoAgentAttempts(runId)).filter((row) => row.nodeId === nodeId);
  // Rows of this exact attempt, open or closed: a closed row with an accepted
  // report is replayed instead of spawning a duplicate worker.
  const current = (await store.listCoAgentAttempts(runId)).filter(
    (row) => row.nodeId === nodeId && row.attemptId === attemptId,
  );
  const recovered = await reconcileCoAgentAttempt({
    client,
    store,
    node,
    runId,
    nodeId,
    attemptId,
    orchestratorKey,
    open,
    current,
  });
  if (recovered.action === "blocked") throw new Error(recovered.error);
  if (recovered.action === "spawn" && recovered.note !== undefined) {
    await publishUpdate(recoveryNote(nodeId, attemptId, recovered.note));
  }
  if (recovered.action === "spawn" && node.sessionKey !== undefined) {
    // Attribute any unimported spool tail before the new child can append to
    // the shared session spool. Newest-first makes any tail left by a crashed
    // latest attempt land on that attempt; already-imported prefixes are
    // idempotent no-ops.
    const prior = (await store.listCoAgentAttempts(runId)).filter(
      (row) => row.sessionKey === node.sessionKey && row.sessionId !== undefined,
    );
    for (const row of prior) {
      await importCoAgentSessionBestEffort(store, runId, row.attemptId, node.sessionKey);
    }
  }

  // Retention applies to every terminal outcome, including an adopted worker.
  const retention = node.workerRetention ?? "never";
  let worker: CoAgentWorker | undefined =
    recovered.action === "spawn" ? undefined : recovered.worker;
  let storedReport: CoAgentReportRecord | undefined =
    recovered.action === "reported" ? recovered.report : undefined;
  // An adopted worker that is no longer live cannot be waited for: drain once
  // for a report that landed before it stopped, then fail with its state.
  const drainOnly: string | undefined =
    recovered.action === "adopt" && !recovered.live ? recovered.terminalState : undefined;
  // An idempotent relaunch reuses the ambiguous attempt row: recording a second
  // launch for one attempt is rejected by the store, and the row already names
  // this attempt's deterministic worker name.
  const relaunch = recovered.action === "spawn" && recovered.relaunch === true;
  // A worker adopted from an earlier attempt keeps its own row: reports,
  // reminders, and the close write belong to that row, while the node result
  // still belongs to this attempt.
  const boundAttemptId = recovered.action === "spawn" ? attemptId : recovered.attemptId;
  let captureAttemptId: string | undefined;
  const boundRow = open.find((row) => row.attemptId === boundAttemptId);
  const initialReminders = boundRow?.reminderCount ?? 0;
  if (boundAttemptId !== attemptId) {
    await publishUpdate(
      recoveryNote(
        nodeId,
        attemptId,
        `Adopted the open worker of earlier attempt ${boundAttemptId}; its report and close are recorded there, and this attempt records the result.`,
      ),
    );
  }

  captureAttemptId = boundAttemptId;
  let stopped = false;
  const stop = async (outcome: CoAgentWorkerOutcome, error?: string): Promise<void> => {
    if (stopped) return;
    stopped = true;
    if (!shouldCloseWorker(retention, outcome)) {
      // Retention kept the worker. Say so durably, with the next steps that
      // exist: close the worker in its own backend, then mark the attempt row
      // closed with the operator command so it stops keeping the run inbox.
      await publishUpdate(retentionNote(nodeId, boundAttemptId, worker, outcome, retention));
      return;
    }
    if (worker === undefined) {
      // A recovered attempt can hold an accepted report without a recorded
      // backend identity. There is no worker to close, so only the row closes.
      await store.closeCoAgentAttempt(runId, { attemptId: boundAttemptId });
      return;
    }
    // Interrupt first so the worker stops its current turn, then close it.
    // Both are pi-co-agent calls; the runtime never runs a backend command.
    // Interrupt is best effort: a worker that refuses the steer can still be
    // closed, and the close below is what decides the outcome.
    try {
      await client.interrupt(worker.backendId);
    } catch {
      // Best effort: the close is the authoritative signal.
    }
    const closed = await client.close(worker.backendId, { inboxKey: worker.inboxKey });
    if (!closed.ok) {
      // Keep the row open. Terminal cleanup finds the workers it must close
      // through open attempt rows, so closing this one would hide a worker that
      // is not proven gone and could still be live (HCO-155). The failure is
      // recorded durably and terminal cleanup retries the close.
      await publishUpdate(
        closeFailureNote(nodeId, boundAttemptId, worker, outcome, retention, closed.error, error),
      );
      return;
    }
    await store.closeCoAgentAttempt(runId, {
      attemptId: boundAttemptId,
      ...(error === undefined ? {} : { error }),
    });
  };

  try {
    if (recovered.action === "spawn") {
      worker = await launchWorker({
        node,
        context,
        options,
        client,
        store,
        runId,
        nodeId,
        attemptId,
        orchestratorKey,
        orchestrator,
        publishUpdate,
        signal,
        relaunch,
      });
    }
    if (worker === undefined && storedReport === undefined) {
      /* istanbul ignore next -- the launch block either records the worker or throws */
      throw new Error(
        `Co-agent worker for node ${nodeId} was not recorded after a successful spawn`,
      );
    }
    if (worker !== undefined) {
      orchestrator.registerChild(
        coAgentChildBinding({
          key: worker.inboxKey,
          attemptId: boundAttemptId,
          store: { recordCoAgentReport: (request) => store.recordCoAgentReport(runId, request) },
          commitProgress: async (update: CoAgentProgressUpdate) => {
            await publishUpdate(progressUpdate(node, nodeId, update), update.idempotencyKey);
          },
          // Validate before the terminal commit and ack. A rejected report is
          // never stored as accepted; the orchestrator acks it and the node
          // fails.
          prepareTerminal: (data) => validatedData(node, data, context, nodeId),
          commitIdentity: async (identity) => {
            await commitSessionIdentity(store, runId, boundAttemptId, identity);
          },
          settledReason: () => durableSettledReason(store, runId, nodeId, boundAttemptId),
        }),
      );
    }

    // A child can report its session identity before this runner registered
    // it. The orchestrator held that message; commit it now that the row owns
    // it. Nothing to settle is the normal case and costs no store call.
    await orchestrator.settlePendingIdentities();

    // An accepted report from a previous run of this exact attempt is the
    // answer: reuse it instead of waiting for a worker that already reported.
    const replaying = storedReport !== undefined;
    const accepted = replaying
      ? acceptedFromRecord(storedReport as CoAgentReportRecord, worker)
      : await awaitTerminalReport({
          client,
          orchestrator,
          // A worker exists whenever there is no stored report to replay.
          worker: worker as CoAgentWorker,
          node,
          nodeId,
          runId,
          attemptId,
          boundAttemptId,
          initialReminders,
          store,
          signal,
          waitSliceMs,
          publishUpdate,
          ...(drainOnly === undefined ? {} : { drainOnly }),
        });
    // The replay path has no bridge in front of it: an accepted row written
    // before the contract changed, or by a runner that never enforced it, still
    // has to satisfy the node's schema before it becomes this node's output.
    if (replaying) assertReplayReportData(node, accepted, nodeId);
    storedReport = undefined;
    const result = nodeResult({
      accepted,
      worker,
      terminalName: recovered.action === "reported" ? recovered.terminalName : "",
    });
    await stop(result.state, result.state === "completed" ? undefined : result.message);
    if (result.state === "completed") return result;
    if (result.state === "cancelled") throw new CancelledError(result.message);
    throw new Error(
      `Co-agent worker ${result.worker.terminalName} for node ${nodeId} reported ${result.state}: ${result.message}`,
    );
  } catch (error) {
    // A lost claim means another runner owns this run now. Do not touch its
    // worker and do not write a terminal event into a fenced run.
    if (isClaimLostError(error)) throw error;
    // A failed launch already closed its row with the reason and owns no worker
    // (HCO-74 behaviour); re-closing it here would overwrite that reason.
    if (worker === undefined && storedReport === undefined) throw error;
    if (signal.aborted) {
      const abort = abortError(signal);
      await stop(abortOutcome(abort), errorMessage(abort));
      throw abort;
    }
    await stop("failed", errorMessage(error));
    throw error;
  } finally {
    if (captureAttemptId !== undefined) {
      const imported = await importCoAgentSessionBestEffort(
        store,
        runId,
        captureAttemptId,
        node.sessionKey,
      );
      if (imported && node.sessionKey === undefined) {
        await purgeClosedAttemptSpool(store, runId, captureAttemptId);
      }
    }
  }
}

/**
 * Best-effort child capture import after the attempt settles. A capture failure
 * is segment state, never a node or run failure; only a lost claim propagates
 * as the existing fencing signal. Returns true when the import call completed
 * (whether the capture itself succeeded or recorded a segment failure), and
 * false when the import call threw.
 */
async function importCoAgentSessionBestEffort(
  store: CoAgentRuntimeStore,
  runId: string,
  attemptId: string,
  sessionKey?: string,
): Promise<boolean> {
  try {
    await store.importCoAgentSession(runId, {
      attemptId,
      segmentKey: sessionKey === undefined ? `child:${attemptId}` : `child-session:${sessionKey}`,
    });
    return true;
  } catch (error) {
    if (isClaimLostError(error)) throw error;
    return false;
  }
}

/**
 * Purge one non-persistent attempt's capture spool only after its import
 * completed and its durable row is closed. Pi session files are never touched.
 */
async function purgeClosedAttemptSpool(
  store: CoAgentRuntimeStore,
  runId: string,
  attemptId: string,
): Promise<void> {
  try {
    const row = (await store.listCoAgentAttempts(runId)).find(
      (candidate) => candidate.attemptId === attemptId,
    );
    if (
      row === undefined ||
      row.launchStatus !== "closed" ||
      row.sessionId === undefined ||
      row.sessionDir === undefined
    ) {
      return;
    }
    purgeCoAgentCaptureSpool({ sessionId: row.sessionId, sessionDir: row.sessionDir });
  } catch (error) {
    if (isClaimLostError(error)) throw error;
  }
}

/** Close every open earlier attempt of one persistent session before a resume. */
async function closePersistentSessionPredecessors(input: {
  client: CoAgentClient;
  store: CoAgentRuntimeStore;
  runId: string;
  nodeId: string;
  attemptId: string;
  sessionKey: string;
}): Promise<void> {
  const rows = (await input.store.listCoAgentAttempts(input.runId))
    .filter(
      (row) =>
        row.sessionKey === input.sessionKey &&
        row.attemptId !== input.attemptId &&
        row.launchStatus !== "closed",
    )
    .reverse();
  for (const attempt of rows) {
    const outcome = await closeAttemptAtTerminalRun({
      client: input.client,
      store: input.store,
      runId: input.runId,
      attempt,
      closedWorkers: new Set<string>(),
      failedWorkers: new Map<string, string>(),
      context: `persistent session ${input.sessionKey} pre-close`,
    });
    if (!outcome.closed) {
      throw new Error(
        `Co-agent persistent session ${input.sessionKey} for run ${input.runId} node ${input.nodeId} attempt ${input.attemptId} cannot resume: previous attempt ${attempt.attemptId} worker ${attempt.terminalName} (backend ${attempt.backendId ?? "unknown"}) was not proven closed (${outcome.error ?? "close did not complete"}). No new worker was spawned and the previous attempt row stays open.`,
      );
    }
  }
}

type LaunchOptions = {
  node: CoAgentNodeDefinition;
  context: WorkflowNodeContext;
  options: CoAgentRuntimeOptions;
  /** This run's orchestrator, so a held identity can be recognised. */
  orchestrator: CoAgentOrchestrator;
  client: CoAgentClient;
  store: CoAgentRuntimeStore;
  runId: string;
  nodeId: string;
  attemptId: string;
  orchestratorKey: string;
  publishUpdate: CoAgentPublishUpdate;
  signal: AbortSignal;
  /** Reuse the existing attempt row instead of recording a new launch. */
  relaunch: boolean;
};

/**
 * Resolve the worker directory for this attempt.
 *
 * A `projectCwd` resolver sees the normal node context, like `prompt`, and runs
 * once per attempt before the launch intent is recorded. Its value is not
 * trusted: it is re-validated here, because definition-time validation only
 * ever sees a static string and the directory must exist when the worker
 * starts. Nothing is pinned durably, so a retry or a resumed attempt derives
 * the directory again from live run state.
 */
async function resolveProjectCwd(
  node: CoAgentNodeDefinition,
  context: WorkflowNodeContext,
  nodeId: string,
): Promise<string> {
  const authored = node.projectCwd;
  const resolved = typeof authored === "function" ? await authored(context) : authored;
  assertUsableProjectCwd(resolved, nodeId);
  return resolved;
}

/**
 * Exact worker model for one attempt, resolved before the launch intent.
 *
 * A `model` resolver sees the normal node context, like `prompt`, and runs once
 * per attempt. Its value is not trusted: definition-time validation only ever
 * sees a static string, and a worker started on a mistyped model bills and
 * attributes the work to the wrong place. Nothing is pinned durably, so a retry
 * or a resumed attempt derives the model again from live run state.
 */
async function resolveWorkerModel(
  node: CoAgentNodeDefinition,
  context: WorkflowNodeContext,
  nodeId: string,
): Promise<string | undefined> {
  const authored = node.model;
  const resolved = typeof authored === "function" ? await authored(context) : authored;
  assertUsableCoAgentModel(resolved, nodeId);
  return resolved;
}

/**
 * Every extension entry this attempt's worker must load itself.
 *
 * An `extensions` resolver sees the normal node context, like `prompt`, and runs
 * once per attempt before the launch intent. Its result is not trusted: the
 * shape rule, the resolution against this attempt's `projectCwd`, and the
 * filesystem probe all run again here, so a value a run input chose cannot spawn
 * a worker on an extension the node never proved usable.
 */
async function resolveAuthoredExtensions(
  node: CoAgentNodeDefinition,
  context: WorkflowNodeContext,
): Promise<unknown> {
  const authored = node.extensions;
  return typeof authored === "function" ? await authored(context) : authored;
}

/**
 * Exact `extensions` list for one worker, computed before the launch intent.
 *
 * Order: the workflow bridge, then the environment allowlist, then the node's
 * extensions. An environment failure is wrapped with the node id so the run
 * records which worker could not start; a node path failure already carries the
 * node, the authored entry, the resolved path, and the rule it broke.
 */
async function resolveWorkerExtensions(init: {
  node: CoAgentNodeDefinition;
  context: WorkflowNodeContext;
  projectCwd: string;
  nodeId: string;
  bridgePath: string;
  env: Readonly<Record<string, string | undefined>>;
}): Promise<string[]> {
  const nodeExtensions = await resolveAuthoredExtensions(init.node, init.context);
  let environment: string[];
  try {
    environment = resolveCoAgentEnvironmentExtensions(init.env);
  } catch (error) {
    throw new Error(
      `Co-agent node ${init.nodeId} cannot use ${CO_AGENT_EXTENSIONS_ENV}: ${errorMessage(error)}`,
    );
  }
  return resolveCoAgentExtensions({
    bridgePath: init.bridgePath,
    environment,
    nodeExtensions,
    projectCwd: init.projectCwd,
    nodeId: init.nodeId,
  });
}

/** Record the launch intent, spawn one worker, and record its identity. */
async function launchWorker(init: LaunchOptions): Promise<CoAgentWorker> {
  const { node, context, client, store, runId, nodeId, attemptId, signal } = init;
  // Every fallible authored input is resolved before the launch intent is
  // recorded, so a throw or an abort here cannot leave an orphaned `launching`
  // row that blocks the node.
  const projectCwd = await resolveProjectCwd(node, context, nodeId);
  // The model is resolved here too: a bad value must fail before any launch
  // row or spawn, and an omitted one stays omitted.
  const model = await resolveWorkerModel(node, context, nodeId);
  // Skills are filesystem paths relative to the resolved worker directory. A
  // missing or unusable path fails here, before any launch row or spawn.
  const skills = resolveCoAgentSkills(node, projectCwd, nodeId);
  if (signal.aborted) throw abortError(signal);
  const authoredPrompt = await node.prompt(context);
  const taskPrompt =
    node.sessionKey === undefined
      ? authoredPrompt
      : coAgentPersistentTaskPrompt(authoredPrompt, node.sessionKey, attemptId);
  const prompt = coAgentReportContractPrompt(taskPrompt, node, nodeId);

  const name = coAgentSpawnName({ runId, nodeId, attemptId });
  // Every fallible input is resolved before the launch intent is recorded, so a
  // failure here cannot leave an orphaned `launching` row that blocks the node.
  const bridgePath = (init.options.bridgePath ?? workflowStatusBridgePath)();
  // The bridge always loads first, then the environment allowlist, then the
  // node's own extensions, deduplicated by resolved path. Every fallible part is
  // resolved here, before the launch intent, so a bad path spawns no worker and
  // leaves no `launching` row.
  const extensions = await resolveWorkerExtensions({
    node,
    context,
    projectCwd,
    nodeId,
    bridgePath,
    env: init.options.extensionsEnv ?? process.env,
  });
  const stateRoot = await client.resolveStateRoot();
  const backend = client.resolveBackend();
  const sessionRoot = coAgentSessionRoot({
    configured: init.options.sessionDir,
    stateRoot,
    ...(init.options.sessionEnv === undefined ? {} : { env: init.options.sessionEnv }),
  });
  // The child session identity is deterministic, so it is derived before the
  // launch row exists and recorded with it: a crash after the backend started
  // the worker still names the exact session that worker owns.
  const resolvedSession = await resolveLaunchSession({
    node,
    store,
    runId,
    nodeId,
    attemptId,
    root: sessionRoot,
  });
  const session = resolvedSession.session;
  const sessionFile = resolvedSession.sessionFile;
  const sessionKey = node.sessionKey;

  // Workflow-owned child session directories are private (0700); Pi owns the
  // session file inside them. Create them before any launch row or spawn.
  ensureCoAgentPrivateDir(sessionRoot, "session root");
  ensureCoAgentPrivateDir(session.sessionDir, "session directory");
  // Before the row and the spawn: an identity message that beats the
  // registration can only be recognised once the run's directory is known.
  init.orchestrator.setSessionDir(session.sessionDir);
  if (signal.aborted) throw abortError(signal);
  if (!init.relaunch) {
    await store.beginCoAgentLaunch(runId, {
      attemptId,
      nodeId,
      terminalName: name,
      orchestratorKey: init.orchestratorKey,
      sessionId: session.sessionId,
      sessionDir: session.sessionDir,
      ...(sessionKey === undefined ? {} : { sessionKey }),
      ...(sessionFile === undefined ? {} : { sessionFile }),
    });
  }

  let worker: CoAgentWorker | undefined;
  let spawnedBackendId: string | undefined;
  try {
    // A cancel that landed after the launch intent must not spawn a worker.
    if (signal.aborted) throw abortError(signal);
    const spawned = await client.spawn(
      spawnParams({
        node,
        name,
        orchestratorKey: init.orchestratorKey,
        prompt,
        projectCwd,
        model,
        skills,
        extensions,
        stateRoot,
        backend,
        session,
        ...(sessionFile === undefined ? {} : { sessionFile }),
        piBinary: init.options.piBinary ?? "pi",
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
    // A cancel that landed while spawn was in flight owns this just-spawned
    // worker: the existing launch-failure path closes it and the row through
    // the same interrupt/close decision, or keeps the row open for cleanup.
    if (signal.aborted) throw abortError(signal);
    await store.completeCoAgentLaunch(runId, {
      attemptId,
      backendId: worker.backendId,
      terminalName,
      inboxKey,
      // Recovery only marks a row ambiguous when its worker vanished; a relaunch
      // must say so explicitly for the store to accept the new identity.
      ...(init.relaunch ? { relaunch: true } : {}),
    });
    if (signal.aborted) throw abortError(signal);
  } catch (error) {
    // Any throw between the launch intent and the recorded identity must leave
    // neither a live worker nor an open row. The worker is best-effort cleaned
    // up; the row records why, so the next attempt gets a clear blocker instead
    // of silent corruption.
    const target =
      worker ?? (spawnedBackendId === undefined ? undefined : { backendId: spawnedBackendId });
    const discarded = target === undefined ? true : await discardWorker(client, target);
    if (discarded) {
      await closeLaunchRow(store, runId, attemptId, errorMessage(error));
      throw error;
    }
    // A close that did not prove the worker gone keeps the row open: terminal
    // cleanup retries that close and only then closes the row, so a failed
    // launch can never hide a live worker behind a closed row (HCO-155).
    if (isClaimLostError(error)) throw error;
    throw new Error(
      `${errorMessage(error)} (the spawned worker could not be proven closed, so its attempt row stays open for terminal-run cleanup)`,
    );
  }

  /* istanbul ignore if -- the launch block either records the worker or throws */
  if (worker === undefined) {
    throw new Error(`Co-agent worker for node ${nodeId} was not recorded after a successful spawn`);
  }
  return worker;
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
 * Child environment entry that carries the report contract into the worker.
 *
 * One bounded JSON value in the spawn environment, not a temp file and not a
 * second channel: the bridge reads the schema from its own process. A typed
 * schema travels as canonical JSON, a message-only opt-out as the sentinel, and
 * an undeclared node sends nothing so the bridge fails closed. The typed value
 * is re-bounded here so a hand-built definition that skipped `coAgent()`
 * validation still cannot push an oversized contract into a process environment.
 */
export function coAgentReportSchemaEnv(node: CoAgentNodeDefinition): Record<string, string> {
  const contract = coAgentReportContract(node);
  if (contract.mode === "message-only") {
    return { [CO_AGENT_REPORT_SCHEMA_ENV]: CO_AGENT_MESSAGE_ONLY_SCHEMA_ENV_VALUE };
  }
  if (contract.mode === "typed") {
    return {
      [CO_AGENT_REPORT_SCHEMA_ENV]: coAgentReportSchemaEnvValue(contract.schema),
    };
  }
  return {};
}

/**
 * Worker prompt with the serialisable report contract appended.
 *
 * The prompt is guidance: it tells the model the exact shape and gives one valid
 * example, so a correct first attempt is likely. Enforcement is the
 * `workflow_status` tool, which rejects data that breaks the same schema. A
 * message-only node says so explicitly, and an undeclared contract fails before
 * launch instead of leaving the worker to guess.
 */
export function coAgentReportContractPrompt(
  prompt: string,
  node: CoAgentNodeDefinition,
  nodeId = "co-agent",
): string {
  const contract = coAgentReportContract(node);
  if (contract.mode === "undeclared") {
    throw new Error(
      `Co-agent node ${nodeId} requires reportSchema: declare a JSON Schema, or opt out explicitly with reportSchema: null (authoring spelling reportData: "none") for a message-only report`,
    );
  }
  if (contract.mode === "message-only") {
    return [
      prompt,
      "",
      "## Report contract",
      "",
      'This step declares a message-only report (`reportSchema: null`, authoring spelling `reportData: "none"`). Send a terminal `workflow_status` report with a message only: any `data` field is rejected.',
      "Finishing without a valid terminal report leaves the workflow waiting.",
    ].join("\n");
  }
  const example = node.reportExample;
  return [
    prompt,
    "",
    "## Report data contract",
    "",
    "The `data` field of your final `workflow_status` report must match this JSON Schema:",
    "",
    "```json",
    coAgentReportSchemaEnvValue(contract.schema),
    "```",
    "",
    ...(example === undefined
      ? []
      : ["One valid example of `data`:", "", "```json", canonicalJson(example), "```", ""]),
    "The `workflow_status` tool validates `data` against this schema before it sends the report. Invalid data is rejected with the exact invalid paths and the expected constraint, and you can retry with corrected data. Finishing without a valid terminal report leaves the workflow waiting.",
  ].join("\n");
}

/**
 * Engine-side check of report data against the node's report contract.
 *
 * This is the defence in depth: it runs before `node.validate` and therefore
 * before the terminal commit, so a bridge that is bypassed, missing its
 * environment, or older than the node contract cannot commit data the node
 * declared invalid. A message-only node rejects any data, and an undeclared
 * contract fails the node instead of accepting an untyped payload.
 */
function assertReportContractData(
  node: CoAgentNodeDefinition,
  data: unknown,
  nodeId: string,
  detail?: string,
): void {
  const contract = coAgentReportContract(node);
  const suffix = detail === undefined ? "" : ` ${detail}`;
  if (contract.mode === "message-only") {
    if (data === undefined) return;
    throw new Error(`Co-agent node ${nodeId} ${coAgentMessageOnlyDataError()}${suffix}`);
  }
  if (contract.mode === "undeclared") {
    if (data === undefined) return;
    throw new Error(`Co-agent node ${nodeId} ${coAgentMissingReportSchemaDataError()}${suffix}`);
  }
  const issues = coAgentReportDataIssues(contract.schema, data);
  if (issues.length === 0) return;
  throw new Error(
    `Co-agent node ${nodeId} report data does not match reportSchema${suffix}: ${issues.join("; ")}`,
  );
}

/**
 * Whether the node must close its worker when the node reaches a terminal
 * outcome.
 *
 * `never`: close every time. `always`: never auto-close; the terminal stays for
 * inspection while the run is still active. `on-success`: keep only after
 * `completed`. `on-failure`: keep only after a non-success outcome.
 *
 * Retention is a within-run decision only. Whatever it keeps is closed by the
 * terminal-run cleanup, because a worker of a finished run cannot report to
 * anyone and must not look like active work (HCO-155).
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
  /** The attempt this node execution records its result and updates against. */
  attemptId: string;
  /** The attempt row that owns the worker, its report, and its reminders. */
  boundAttemptId: string;
  /** Reminders already recorded on the bound row before this run (adoption). */
  initialReminders: number;
  store: CoAgentRuntimeStore;
  signal: AbortSignal;
  waitSliceMs: number;
  /** Records drain diagnostics and recovery facts as durable workflow updates. */
  publishUpdate: CoAgentPublishUpdate;
  /** Fingerprint of the last published drain diagnostics, to avoid republishing. */
  lastDiagnostics?: string;
  /**
   * Set when the adopted worker is no longer live: the backend cannot be waited
   * for, so the runtime drains once for a report that landed before the worker
   * stopped and otherwise fails with this terminal state.
   */
  drainOnly?: string;
};

/**
 * Wait loop: drain, commit (inside the orchestrator), ack, then wait one slice.
 * Returns the first accepted terminal report; never treats idle as success.
 */
async function awaitTerminalReport(options: AwaitReportOptions): Promise<CoAgentAcceptedReport> {
  const { client, orchestrator, worker, signal, waitSliceMs } = options;
  const reminderLimit = coAgentReportReminderBudget(options.node);
  let reminders = options.initialReminders;

  if (options.drainOnly !== undefined) {
    // Adopted worker that is finished or killed: never steer, never wait. A
    // report it wrote before exiting is already in the durable inbox.
    const drained = await drainOrFail(options, orchestrator);
    if (drained !== undefined) return drained;
    throw new Error(
      `Co-agent worker ${worker.terminalName} for node ${options.nodeId} was adopted in terminal state ${options.drainOnly} and its report inbox is empty; the node cannot succeed without a report`,
    );
  }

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
    // A backend wait returns `success` as soon as nothing is working, so a
    // freshly spawned child reports success with `turn: 0` before it has taken
    // its first turn. That is startup, not a worker that stopped without a
    // report: spending reminders here would fail the node while the child is
    // still booting (observed live in HCO-72). Wait again; the engine's node
    // deadline remains the bound for a child that never starts.
    if (snapshot.value.turn === 0) continue;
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
  // Diagnostics first: a stale, malformed, duplicate, or unacked message is
  // recorded as a durable update before its batch result is consumed, so an
  // inbox fact is never a silent drop.
  await recordDrainDiagnostics(options, drain);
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

/**
 * Publish one drain-diagnostic update when a drain produced anything odd.
 *
 * A redelivery loop (a failing ack keeps the same stale messages leased) would
 * otherwise republish an identical update every wait slice. The projection keeps
 * only the latest per key, so republishing the same payload adds nothing but
 * churn: identical diagnostics are therefore recorded once per node execution.
 */
async function recordDrainDiagnostics(
  options: AwaitReportOptions,
  drain: CoAgentDrainResult,
): Promise<void> {
  const data = coAgentDrainDiagnostics(drain);
  if (data === undefined) return;
  const fingerprint = canonicalJson(data);
  if (fingerprint === options.lastDiagnostics) return;
  await options.publishUpdate({
    type: CO_AGENT_DRAIN_UPDATE_TYPE,
    key: `${CO_AGENT_DRAIN_KEY_PREFIX}${options.nodeId}`,
    data,
  });
  options.lastDiagnostics = fingerprint;
}

/**
 * Durable diagnostic payload of one drain, or `undefined` when the drain only
 * held committed traffic.
 *
 * The lists are trimmed only when the update payload contract
 * (`MAX_UPDATE_DATA_BYTES`) requires it, and every trim is reported in
 * `omitted` so the counts stay complete. Halving the longest list keeps the
 * trim deterministic instead of depending on the byte length of one message id.
 */
export function coAgentDrainDiagnostics(
  drain: CoAgentDrainResult,
): Record<string, unknown> | undefined {
  const stale = drain.stale.map((entry) => ({
    messageId: entry.messageId,
    reason: entry.reason,
    ...(entry.childKey === undefined ? {} : { childKey: entry.childKey }),
    ...(entry.taskId === undefined ? {} : { taskId: entry.taskId }),
  }));
  const malformed = drain.malformed.map((entry) => ({
    messageId: entry.messageId,
    reason: entry.reason,
  }));
  const duplicates = [...drain.duplicates];
  if (
    stale.length === 0 &&
    malformed.length === 0 &&
    duplicates.length === 0 &&
    drain.ackError === undefined
  ) {
    return undefined;
  }

  const full = { stale: stale.length, malformed: malformed.length, duplicates: duplicates.length };
  const build = (): Record<string, unknown> => ({
    schema: CO_AGENT_DRAIN_SCHEMA,
    received: drain.received,
    stale,
    malformed,
    duplicates,
    ...(ackError === undefined ? {} : { ackError }),
    ...(truncatedAckError ? { ackErrorTruncated: true } : {}),
    omitted: {
      stale: full.stale - stale.length,
      malformed: full.malformed - malformed.length,
      duplicates: full.duplicates - duplicates.length,
    },
  });

  let ackError = drain.ackError;
  let truncatedAckError = false;
  let data = build();
  while (Buffer.byteLength(JSON.stringify(data), "utf8") > MAX_UPDATE_DATA_BYTES) {
    const longest = (
      [
        ["stale", stale.length] as const,
        ["malformed", malformed.length] as const,
        ["duplicates", duplicates.length] as const,
      ] as const
    ).reduce((left, right) => (right[1] > left[1] ? right : left));
    if (longest[1] > 0) {
      const keep = Math.floor(longest[1] / 2);
      if (longest[0] === "stale") stale.length = keep;
      else if (longest[0] === "malformed") malformed.length = keep;
      else duplicates.length = keep;
    } else if (ackError !== undefined && ackError.length > 1) {
      // The lists are empty and the error text alone is oversized: halve it and
      // say so, instead of returning a payload the update contract rejects.
      ackError = ackError.slice(0, Math.floor(ackError.length / 2));
      truncatedAckError = true;
    } else {
      break;
    }
    data = build();
  }
  return data;
}

/** Durable record of one recovery decision that did not need a blocker. */
function recoveryNote(nodeId: string, attemptId: string, note: string): WorkflowUpdateInput {
  return {
    type: CO_AGENT_RECOVERY_UPDATE_TYPE,
    key: `${CO_AGENT_RECOVERY_KEY_PREFIX}${nodeId}`,
    data: { schema: CO_AGENT_RECOVERY_SCHEMA, action: "spawn", attemptId, note },
  };
}

/** Durable record of a worker that retention deliberately left running. */
function retentionNote(
  nodeId: string,
  attemptId: string,
  worker: CoAgentWorker | undefined,
  outcome: CoAgentWorkerOutcome,
  retention: CoAgentWorkerRetention,
): WorkflowUpdateInput {
  const terminal = worker?.terminalName ?? "no recorded terminal";
  return {
    type: CO_AGENT_RETENTION_UPDATE_TYPE,
    key: `${CO_AGENT_RETENTION_KEY_PREFIX}${nodeId}`,
    data: {
      schema: CO_AGENT_RETENTION_SCHEMA,
      attemptId,
      outcome,
      retention,
      terminalName: terminal,
      ...(worker === undefined ? {} : { backendId: worker.backendId }),
      nextStep:
        worker === undefined
          ? `No worker identity was recorded for attempt ${attemptId}, so there is nothing to inspect.`
          : `Terminal ${terminal} (backend ${worker.backendId}) was kept by workerRetention: ${retention} for the rest of this run. The engine interrupts and closes it when the run goes terminal, and cannot keep it past that. Inspect it now if the run is still active; pi-workflows co-agent close <runId> ${nodeId} ${attemptId} marks the durable row closed after the worker is gone.`,
    },
  };
}

/**
 * Durable record of a worker the node could not close.
 *
 * The attempt row stays open on purpose, so this note is the one place that
 * names the failure and the retry path: terminal-run cleanup closes the worker
 * and only then closes the row.
 */
function closeFailureNote(
  nodeId: string,
  attemptId: string,
  worker: CoAgentWorker,
  outcome: CoAgentWorkerOutcome,
  retention: CoAgentWorkerRetention,
  closeError: string,
  nodeError: string | undefined,
): WorkflowUpdateInput {
  return {
    type: CO_AGENT_RETENTION_UPDATE_TYPE,
    key: `${CO_AGENT_RETENTION_KEY_PREFIX}${nodeId}`,
    data: {
      schema: CO_AGENT_RETENTION_SCHEMA,
      attemptId,
      outcome,
      retention,
      terminalName: worker.terminalName,
      backendId: worker.backendId,
      closeError,
      ...(nodeError === undefined ? {} : { error: nodeError }),
      nextStep: `Terminal ${worker.terminalName} (backend ${worker.backendId}) was not closed when node ${nodeId} ended: ${closeError}. Attempt ${attemptId} stays open so terminal-run cleanup retries the close; if that close also fails, the row stays open with the reason and keeps the run inbox.`,
    },
  };
}

/** An already-accepted report replayed as this attempt's terminal result. */
function acceptedFromRecord(
  report: CoAgentReportRecord,
  worker: CoAgentWorker | undefined,
): CoAgentAcceptedReport {
  return {
    messageId: report.reportId,
    childKey: worker?.inboxKey ?? "",
    report: {
      schema: CO_AGENT_REPORT_SCHEMA,
      state: report.state,
      message: report.message,
      ...(report.data === undefined ? {} : { data: report.data }),
    },
    record: report,
  };
}

/**
 * Re-check a replayed accepted report against the node's report schema.
 *
 * A node with `validate` is skipped on purpose: `validate` may transform the
 * value (wrap it, normalise it), the stored row holds its output, and the raw
 * payload was schema-checked before `validate` ran when the report was
 * committed. With no transformer the stored data *is* the raw data, so it must
 * satisfy the schema on every replay as well.
 */
function assertReplayReportData(
  node: CoAgentNodeDefinition,
  accepted: CoAgentAcceptedReport,
  nodeId: string,
): void {
  if (node.validate !== undefined) return;
  assertReportContractData(node, accepted.record.data, nodeId, "(replayed accepted report)");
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
    attemptId: options.boundAttemptId,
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
  worker: CoAgentWorker | undefined;
  /** Durable terminal name, used when a recovered report carries no backend id. */
  terminalName: string;
}): CoAgentNodeResult {
  const report = options.accepted.report;
  const data = options.accepted.record.data;
  const worker = options.worker;
  return {
    schema: CO_AGENT_RESULT_SCHEMA,
    state: report.state,
    message: report.message,
    ...(data === undefined ? {} : { data }),
    worker: {
      // An empty backend id means the row never recorded a worker identity; the
      // report was accepted from the durable inbox before the launch result was
      // written. Never invent an id for a terminal that was never observed.
      backendId: worker?.backendId ?? "",
      terminalName: worker?.terminalName ?? options.terminalName,
    },
  };
}

/**
 * Run the node's validator over the report data and prove the result is plain
 * JSON before it becomes durable output. A validator that returns `undefined`
 * leaves `data` out of the node output.
 *
 * The node's `reportSchema` is checked first, on the raw worker payload: the
 * child tool already rejected invalid data, and this is the engine refusing it
 * again if that tool was bypassed or absent. `validate` runs only on data that
 * already satisfies the schema, so the two contracts cannot disagree.
 */
async function validatedData(
  node: CoAgentNodeDefinition,
  data: JsonValue | undefined,
  context: WorkflowNodeContext,
  nodeId: string,
): Promise<JsonValue | undefined> {
  assertReportContractData(node, data, nodeId);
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
      // The update schema bounds progress.label at 200 chars. An authored role
      // is optional and not length-bounded, so the projection falls back to the
      // node id and truncates.
      label: coAgentDisplayLabel(node.role, nodeId).slice(0, 200),
      phase: update.report.state,
    },
  };
}

/** Explicit new-task header for a persistent session attempt prompt. */
function coAgentPersistentTaskPrompt(
  prompt: string,
  sessionKey: string,
  attemptId: string,
): string {
  return [
    `## New task for attempt ${attemptId} (session ${sessionKey})`,
    "",
    `This is a new task for attempt ${attemptId} of persistent session \`${sessionKey}\`.`,
    "Earlier conversation in this Pi session, if any, is context only: do not assume an earlier attempt already performed this task or that its report satisfies this one.",
    "",
    prompt,
  ].join("\n");
}

/**
 * Resolve or reserve the child Pi session for one launch. A node without
 * `sessionKey` keeps the HCO-99 per-attempt identity. A persistent node reuses
 * its run+sessionKey row, validates any saved file before resuming it, and
 * creates the row on first use. A missing or corrupt saved file is a clear
 * blocker and never becomes a silent fresh session.
 */
async function resolveLaunchSession(input: {
  node: CoAgentNodeDefinition;
  store: CoAgentRuntimeStore;
  runId: string;
  nodeId: string;
  attemptId: string;
  root: string;
}): Promise<{ session: { sessionId: string; sessionDir: string }; sessionFile?: string }> {
  if (input.node.sessionKey === undefined) {
    return {
      session: coAgentSessionIdentity({
        runId: input.runId,
        nodeId: input.nodeId,
        attemptId: input.attemptId,
        root: input.root,
      }),
    };
  }
  const sessionKey = input.node.sessionKey;
  const existing = await input.store.findCoAgentSession(input.runId, sessionKey);
  let session: { sessionId: string; sessionDir: string };
  let sessionFile: string | undefined;
  if (existing === undefined) {
    session = coAgentPersistentSessionIdentity({
      runId: input.runId,
      sessionKey,
      root: input.root,
    });
  } else {
    if (existing.nodeId !== input.nodeId) {
      throw new Error(
        `Co-agent persistent session ${sessionKey} in run ${input.runId} belongs to node ${existing.nodeId}, not node ${input.nodeId}; one node owns each sessionKey within a run`,
      );
    }
    session = { sessionId: existing.piSessionId, sessionDir: existing.sessionDir };
    if (existing.piSessionFile !== undefined) {
      const issue = coAgentSessionFileIssue(existing.piSessionFile, existing.sessionDir);
      if (issue !== undefined) {
        throw new Error(
          `Co-agent persistent session ${sessionKey} for run ${input.runId} attempt ${input.attemptId} cannot resume Pi session file ${existing.piSessionFile}: ${issue}. No worker was spawned and no fresh session was started; repair or remove the recorded session state explicitly.`,
        );
      }
      sessionFile = existing.piSessionFile;
    }
  }
  await input.store.ensureCoAgentSession(input.runId, {
    attemptId: input.attemptId,
    nodeId: input.nodeId,
    sessionKey,
    piSessionId: session.sessionId,
    sessionDir: session.sessionDir,
    ...(sessionFile === undefined ? {} : { piSessionFile: sessionFile }),
  });
  return {
    session,
    ...(sessionFile === undefined ? {} : { sessionFile }),
  };
}

type SpawnParamsOptions = {
  node: CoAgentNodeDefinition;
  name: string;
  orchestratorKey: string;
  prompt: string;
  /** Resolved and validated worker directory for this attempt. */
  projectCwd: string;
  /**
   * Resolved and validated worker model, or `undefined` when the node passes
   * none and the worker keeps its own default.
   */
  model: string | undefined;
  /** Resolved absolute skill paths, validated before the launch intent. */
  skills: string[];
  /**
   * Exact worker extension list, computed and validated before the launch
   * intent: the bridge first, then environment defaults, then node extensions.
   */
  extensions: string[];
  /** Inbox state root the client's store actually uses. */
  stateRoot: string;
  /** Backend kind the client actually drives. */
  backend: string;
  /** Deterministic child Pi session identity of this attempt. */
  session: { sessionId: string; sessionDir: string };
  /** Saved Pi session file a persistent attempt resumes, when known. */
  sessionFile?: string;
  piBinary: string;
};

/**
 * The exact child contract, built from already-resolved inputs so nothing can
 * throw after the launch intent is recorded. The state root is the one the
 * injected store uses, so parent and child cannot end up on different inbox
 * roots; the backend kind is the one the client actually selects.
 */
function spawnParams(init: SpawnParamsOptions): SpawnCoAgentParams {
  const {
    node,
    name,
    orchestratorKey,
    prompt,
    projectCwd,
    model,
    skills,
    extensions,
    stateRoot,
    backend,
    session,
    sessionFile,
    piBinary,
  } = init;
  return {
    name,
    prompt,
    skills,
    directory: projectCwd,
    allowedTools: coAgentAllowedTools(node),
    // Exactly the computed list: the bridge is always first and present, even
    // when the environment or a node repeats it.
    extensions,
    noDefaultExtensions: true,
    reportToolNames: ["workflow_status"],
    parentKey: orchestratorKey,
    piBinary,
    // Pi CLI flags only, through the existing spawn parameter: pi-co-agent
    // still owns every backend command and the child's harness argv.
    piArgs: coAgentSessionResumePiArgs({
      sessionId: session.sessionId,
      sessionDir: session.sessionDir,
      ...(sessionFile === undefined ? {} : { sessionFile }),
    }),
    env: {
      PI_CO_AGENT_STATE_DIR: stateRoot,
      PI_CO_AGENT_BACKEND: backend,
      // The child re-reads its own session directory from the environment, so
      // a bridge never has to parse argv, and the capture spool path is ready
      // for HCO-100 without another spawn parameter.
      ...coAgentSessionEnv(session),
      // A message-only node sends the sentinel; an undeclared node sends
      // nothing and the bridge fails closed, because definition validation
      // rejects that node before any launch.
      ...coAgentReportSchemaEnv(node),
    },
    ...(model === undefined ? {} : { model }),
    ...(node.thinking === undefined ? {} : { thinking: node.thinking }),
    ...(node.backendOptions === undefined ? {} : { backendOptions: node.backendOptions }),
  };
}

/**
 * Record one child session identity. Single write path for the drain commit and
 * the pre-registration flush, so both validate through the same store call.
 */
async function commitSessionIdentity(
  store: CoAgentRuntimeStore,
  runId: string,
  attemptId: string,
  identity: CoAgentSessionIdentityReport,
): Promise<void> {
  await store.recordCoAgentSessionIdentity(runId, {
    attemptId,
    sessionId: identity.sessionId,
    sessionDir: identity.sessionDir,
    ...(identity.sessionFile === undefined ? {} : { sessionFile: identity.sessionFile }),
  });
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
 * Best-effort worker discard for a launch that cannot be recorded.
 *
 * Returns true only when the close proved the worker gone. An interrupt failure
 * is ignored (the close decides), but a close failure means the worker may still
 * be live, so the caller must keep the attempt row open: terminal cleanup finds
 * the worker through that row. The launch error itself is still the error the
 * node reports.
 */
async function discardWorker(
  client: CoAgentClient,
  worker: { backendId: string; inboxKey?: string },
): Promise<boolean> {
  try {
    await client.interrupt(worker.backendId);
  } catch {
    // Best effort: the terminal may already be gone.
  }
  try {
    const closed = await client.close(
      worker.backendId,
      worker.inboxKey === undefined ? {} : { inboxKey: worker.inboxKey },
    );
    return closed.ok;
  } catch {
    // Not proven gone: keep the row open so terminal cleanup can retry.
    return false;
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

function abortOutcome(error: Error): CoAgentWorkerOutcome {
  return error instanceof TimeoutError ? "timed_out" : "cancelled";
}

/** The engine's abort reason, mirrored so timeout/cancel classification matches. */
function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason ?? new CancelledError();
  return reason instanceof Error ? reason : new CancelledError(String(reason));
}

/**
 * Durable attempt surface of one terminal run.
 *
 * Terminal cleanup closes the worker and then the row, so the store seam is the
 * open-attempt read plus the close write; nothing else is needed and nothing
 * else is touched.
 */
export type CoAgentRunStore = {
  findOpenCoAgentAttempts(runId: string): CoAgentAttemptRecord[] | Promise<CoAgentAttemptRecord[]>;
  closeCoAgentAttempt(
    runId: string,
    request: CoAgentCloseRequest,
  ): CoAgentAttemptRecord | Promise<CoAgentAttemptRecord>;
  /** Every attempt of the run, open and closed, for capture re-import at cleanup. */
  listCoAgentAttempts(runId: string): CoAgentAttemptRecord[] | Promise<CoAgentAttemptRecord[]>;
  importCoAgentSession(
    runId: string,
    request: CoAgentSessionImportRequest,
  ): CoAgentSessionImportResult | Promise<CoAgentSessionImportResult>;
};

/**
 * Outcome of the terminal-run cleanup.
 *
 * `closed` and `retained` name attempts as `node:attempt:terminal:backend`, the
 * same identity the operator commands print, so a reader never has to join two
 * payloads. An attempt is in exactly one list: closed means its worker was
 * interrupted and closed (or was already gone) and its durable row is closed.
 */
export type CoAgentRunCleanupResult = {
  schema: typeof CO_AGENT_RUN_CLEANUP_SCHEMA;
  /** True only when every owned worker is settled and the run inbox was removed. */
  purged: boolean;
  /** Attempts this cleanup closed, worker first, then row. */
  closed: string[];
  /** Attempts still open; their worker may still be live, so their mail survives. */
  retained: string[];
  /** Why an attempt stayed open, or why the inbox was kept. Never silent. */
  error?: string;
};

/**
 * Terminal-run cleanup: no co-agent worker outlives its terminal run.
 *
 * A run reaching `completed`, `failed`, `timed_out`, or `cancelled` owns every
 * worker it launched, including one its node deliberately retained. Cleanup
 * therefore closes each live worker through the same supported path the node
 * uses and the operator command documents — interrupt the current turn, then
 * `pi-co-agent` close — and only then closes the durable attempt row. Nothing
 * here runs a backend command and nothing here spawns or messages a worker.
 *
 * A worker that cannot be closed leaves its row open and its mailbox alive, and
 * the failure is named in `error`; cleanup never claims a close that did not
 * happen. A worker the backend no longer knows can never report again, so its
 * row is closed instead of being kept as evidence.
 *
 * Idempotent on replay: a second pass finds no open row, so it closes nothing
 * and only tries the inbox purge again. Best effort by contract: the run is
 * already terminal, so a cleanup failure is recorded in the result and never
 * thrown.
 */
export async function finalizeCoAgentRun(options: {
  client?: CoAgentClient;
  store: CoAgentRunStore;
  runId: string;
}): Promise<CoAgentRunCleanupResult> {
  const result: CoAgentRunCleanupResult = {
    schema: CO_AGENT_RUN_CLEANUP_SCHEMA,
    purged: false,
    closed: [],
    retained: [],
  };
  const errors: string[] = [];
  const finish = (): CoAgentRunCleanupResult =>
    errors.length === 0 ? result : { ...result, error: boundedCoAgentText(errors.join("; ")) };

  let open: CoAgentAttemptRecord[];
  try {
    open = await options.store.findOpenCoAgentAttempts(options.runId);
  } catch (error) {
    // Without the durable answer the safe move is to close no worker and keep
    // every mailbox.
    errors.push(`co-agent attempt lookup failed: ${errorMessage(error)}`);
    return finish();
  }
  let client: CoAgentClient;
  try {
    client = options.client ?? defaultCoAgentClient();
  } catch (error) {
    // No transport means no close and no purge: keep the rows and say why.
    result.retained.push(...open.map(attemptCleanupLabel));
    errors.push(`co-agent transport unavailable: ${errorMessage(error)}`);
    return finish();
  }

  // Rows with a recorded worker go first: that row owns the exact backend id
  // and inbox key, so an identity-less row cannot close the same terminal under
  // a derived key first.
  const ordered = [...open].sort(
    (left, right) => Number(left.backendId === undefined) - Number(right.backendId === undefined),
  );
  // Every worker is closed once, even when duplicate or adopted rows name it.
  // A failed close is remembered too, so a second row does not repeat an
  // uncertain side effect on the same terminal.
  const closedWorkers = new Set<string>();
  const failedWorkers = new Map<string, string>();
  for (const attempt of ordered) {
    const outcome = await closeAttemptAtTerminalRun({
      client,
      store: options.store,
      runId: options.runId,
      attempt,
      closedWorkers,
      failedWorkers,
    });
    if (outcome.closed) result.closed.push(attemptCleanupLabel(attempt));
    else {
      result.retained.push(attemptCleanupLabel(attempt));
      if (outcome.error !== undefined) errors.push(outcome.error);
    }
  }

  // The mailbox decision reads the store again instead of trusting the loop: a
  // row whose close failed is still open there, and only a store that answers
  // "no open row" proves no worker can report into this inbox.
  let remaining: CoAgentAttemptRecord[];
  try {
    remaining = await options.store.findOpenCoAgentAttempts(options.runId);
  } catch (error) {
    errors.push(`co-agent attempt lookup after cleanup failed: ${errorMessage(error)}`);
    return finish();
  }
  if (remaining.length > 0) {
    for (const attempt of remaining) {
      const label = attemptCleanupLabel(attempt);
      if (!result.retained.includes(label)) result.retained.push(label);
    }
    return finish();
  }

  // Every worker and row is closed: re-import each recorded attempt's capture
  // best-effort, then purge only workflow-owned capture spools. Pi session files
  // are never touched.
  await importAndPurgeCaptureSpools(options.store, options.runId, errors);

  try {
    const purged = await client.purgeInbox(coAgentOrchestratorKey(options.runId));
    if (purged.ok) result.purged = true;
    else errors.push(`co-agent inbox purge failed: ${purged.error}`);
  } catch (error) {
    errors.push(`co-agent inbox purge failed: ${errorMessage(error)}`);
  }
  return finish();
}

/** Re-import all recorded captures, then purge spools whose imports completed. */
async function importAndPurgeCaptureSpools(
  store: CoAgentRunStore,
  runId: string,
  errors: string[],
): Promise<void> {
  let attempts: CoAgentAttemptRecord[];
  try {
    attempts = await store.listCoAgentAttempts(runId);
  } catch (error) {
    errors.push(`co-agent capture attempt lookup failed: ${errorMessage(error)}`);
    return;
  }
  const spools = new Map<string, { sessionDir: string; sessionId: string }>();
  const blocked = new Set<string>();
  for (const attempt of attempts) {
    if (attempt.sessionId === undefined || attempt.sessionDir === undefined) continue;
    let spoolPath: string;
    try {
      spoolPath = coAgentSessionSpoolFile({
        sessionId: attempt.sessionId,
        sessionDir: attempt.sessionDir,
      });
    } catch (error) {
      errors.push(
        `co-agent capture spool identity for attempt ${attempt.attemptId} failed: ${errorMessage(error)}`,
      );
      continue;
    }
    let stats: ReturnType<typeof lstatSync> | undefined;
    try {
      stats = lstatSync(spoolPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        blocked.add(spoolPath);
        errors.push(
          `co-agent capture spool probe for attempt ${attempt.attemptId} failed: ${errorMessage(error)}`,
        );
      }
      continue;
    }
    if (stats.isSymbolicLink() || !stats.isFile()) {
      blocked.add(spoolPath);
      errors.push(`co-agent capture spool for attempt ${attempt.attemptId} is not a regular file`);
      continue;
    }
    spools.set(spoolPath, {
      sessionDir: attempt.sessionDir,
      sessionId: attempt.sessionId,
    });
    try {
      await store.importCoAgentSession(runId, {
        attemptId: attempt.attemptId,
        segmentKey:
          attempt.sessionKey === undefined
            ? `child:${attempt.attemptId}`
            : `child-session:${attempt.sessionKey}`,
      });
    } catch (error) {
      blocked.add(spoolPath);
      errors.push(
        `co-agent capture re-import for attempt ${attempt.attemptId} failed: ${errorMessage(error)}`,
      );
    }
  }
  for (const [spoolPath, identity] of spools) {
    if (blocked.has(spoolPath)) continue;
    try {
      purgeCoAgentCaptureSpool(identity);
    } catch (error) {
      errors.push(`co-agent capture spool purge failed: ${errorMessage(error)}`);
    }
  }
}

/** One attempt's stable identity in the cleanup payload and the operator CLI. */
function attemptCleanupLabel(attempt: CoAgentAttemptRecord): string {
  const backend = attempt.backendId === undefined ? "" : `:${attempt.backendId}`;
  return `${attempt.nodeId}:${attempt.attemptId}:${attempt.terminalName}${backend}`;
}

/** What terminal cleanup did with one attempt. */
type AttemptCleanupOutcome = { closed: boolean; error?: string };

/**
 * Close one attempt's worker, then its row.
 *
 * A recorded backend id is closed directly: the close call decides whether the
 * worker is settled, because it is idempotent and returns ok for a terminal that
 * is finished, killed, or not found, and an error only when the worker is not
 * proven closed. The probe is therefore never used as proof of absence — it only
 * supplies the terminal name and inbox key when it answers.
 *
 * A row without a recorded backend id searches the deterministic attempt hash
 * across both listing scopes and closes every match that is not already gone.
 * Only `finished`/`killed` prove the worker dead; `live`, `starting`, and
 * `restarting` are all closed by the same close call, which reports an error
 * rather than letting an unproven worker outlive the run. A listing that cannot
 * answer proves nothing, so the row stays open with its mailbox.
 */
async function closeAttemptAtTerminalRun(input: {
  client: CoAgentClient;
  store: CoAgentRunStore;
  runId: string;
  attempt: CoAgentAttemptRecord;
  closedWorkers: Set<string>;
  failedWorkers: Map<string, string>;
  /** Names the operation in failure messages; defaults to terminal cleanup. */
  context?: string;
}): Promise<AttemptCleanupOutcome> {
  const { client, attempt } = input;
  const context = input.context ?? "terminal run cleanup";
  const targets: Array<{ backendId: string; terminalName: string; inboxKey?: string }> = [];
  if (attempt.backendId !== undefined) {
    // The close call decides, never the probe: a typed probe error or a
    // non-`live` state such as `starting` is not proof that the worker is gone.
    // `close` reports ok for a terminal that is finished, killed, or missing,
    // and an error only when it cannot prove the worker closed.
    const terminalName =
      (await probeTerminalName(client, attempt.backendId)) ?? attempt.terminalName;
    targets.push({
      backendId: attempt.backendId,
      terminalName,
      inboxKey:
        attempt.inboxKey ??
        coAgentInboxKeyFromTerminal({ backendId: attempt.backendId, terminalName }),
    });
  } else {
    try {
      const candidates = await findCandidates(
        client,
        attempt.orchestratorKey,
        coAgentAttemptHash(attempt),
      );
      for (const candidate of candidates) {
        // Only a proven-dead worker is skipped. `starting`/`restarting` are not
        // proof of absence: closing them either succeeds or keeps the row open.
        if (candidate.state === "finished" || candidate.state === "killed") continue;
        targets.push({
          backendId: candidate.backendId,
          terminalName: candidate.terminalName ?? attempt.terminalName,
          inboxKey: candidate.inboxKey,
        });
      }
    } catch (error) {
      // An unreadable probe proves nothing: keep the row and its mailbox.
      return {
        closed: false,
        error: `co-agent attempt ${attempt.attemptId} worker probe failed at ${context}: ${errorMessage(error)}`,
      };
    }
  }

  for (const target of targets) {
    if (input.closedWorkers.has(target.backendId)) continue;
    const failed = input.failedWorkers.get(target.backendId);
    if (failed !== undefined) {
      return {
        closed: false,
        error: `co-agent worker ${target.terminalName} (backend ${target.backendId}) was already left open at ${context}: ${failed}`,
      };
    }
    // Interrupt first so the worker stops its current turn, then close it. Both
    // are pi-co-agent calls; the runtime never runs a backend command.
    try {
      await client.interrupt(target.backendId);
    } catch {
      // Interrupt is best effort: the close below decides the outcome.
    }
    const closeError = await closeWorker(client, target);
    if (closeError !== undefined) {
      input.failedWorkers.set(target.backendId, closeError);
      return {
        closed: false,
        error: `co-agent worker ${target.terminalName} (backend ${target.backendId}) was not closed at ${context}: ${closeError}`,
      };
    }
    input.closedWorkers.add(target.backendId);
  }

  try {
    await input.store.closeCoAgentAttempt(input.runId, { attemptId: attempt.attemptId });
  } catch (error) {
    return {
      closed: false,
      error:
        targets.length === 0
          ? `co-agent attempt ${attempt.attemptId} row could not be closed at ${context}: ${errorMessage(error)}`
          : `co-agent attempt ${attempt.attemptId} worker ${attempt.terminalName} was closed but its row could not be closed at ${context}: ${errorMessage(error)}`,
    };
  }
  return { closed: true };
}

/**
 * Terminal name the backend reports for one recorded backend id, or `undefined`
 * when it cannot answer. Only a name is read here: the close call, not the
 * probe, decides whether the worker is settled.
 */
async function probeTerminalName(
  client: CoAgentClient,
  backendId: string,
): Promise<string | undefined> {
  try {
    const info = await client.getTerminal(backendId);
    return info.ok ? info.value.name : undefined;
  } catch {
    return undefined;
  }
}

/** Close one live worker; the error text is the reason a row stays open. */
async function closeWorker(
  client: CoAgentClient,
  target: { backendId: string; inboxKey?: string },
): Promise<string | undefined> {
  try {
    const closed = await client.close(
      target.backendId,
      target.inboxKey === undefined ? {} : { inboxKey: target.inboxKey },
    );
    return closed.ok ? undefined : closed.error;
  } catch (error) {
    return errorMessage(error);
  }
}
