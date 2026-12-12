import { existsSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import type { SpawnCoAgentParams } from "@hacooke/pi-co-agent";
import { coAgentDisplayLabel } from "../../state/co-agent.js";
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
  CoAgentReportRecord,
  CoAgentReportReminderRequest,
  CoAgentReportRequest,
  CoAgentReportResult,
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
  coAgentSessionEnv,
  coAgentSessionIdentity,
  coAgentSessionPiArgs,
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
 * A retained worker is a deliberate leftover, so it is recorded with the exact
 * next step an operator has. One update per node, overwritten as outcomes change.
 */
export const CO_AGENT_RETENTION_UPDATE_TYPE = "co-agent.retention";
export const CO_AGENT_RETENTION_KEY_PREFIX = "co-agent:retention:";

/** Versioned schema id of a recorded retention-note payload. */
export const CO_AGENT_RETENTION_SCHEMA = "pi-workflows.co-agent-retention.v1";

/** Versioned schema id of the terminal run-cleanup result. */
export const CO_AGENT_RUN_CLEANUP_SCHEMA = "pi-workflows.co-agent-run-cleanup.v1";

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
    await client.interrupt(worker.backendId);
    const closed = await client.close(worker.backendId, { inboxKey: worker.inboxKey });
    const closeError = closed.ok ? undefined : closed.error;
    const recorded = joinErrors(error, closeError);
    await store.closeCoAgentAttempt(runId, {
      attemptId: boundAttemptId,
      ...(recorded === undefined ? {} : { error: recorded }),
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
 * Exact `extensions` list for one worker, computed before the launch intent.
 *
 * Order: the workflow bridge, then the environment allowlist, then the node's
 * extensions. An environment failure is wrapped with the node id so the run
 * records which worker could not start; a node path failure already carries the
 * node, the authored entry, the resolved path, and the rule it broke.
 */
function resolveWorkerExtensions(init: {
  node: CoAgentNodeDefinition;
  projectCwd: string;
  nodeId: string;
  bridgePath: string;
  env: Readonly<Record<string, string | undefined>>;
}): string[] {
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
    node: init.node,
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
  // Skills are filesystem paths relative to the resolved worker directory. A
  // missing or unusable path fails here, before any launch row or spawn.
  const skills = resolveCoAgentSkills(node, projectCwd, nodeId);
  if (signal.aborted) throw abortError(signal);
  const prompt = coAgentReportContractPrompt(await node.prompt(context), node, nodeId);

  const name = coAgentSpawnName({ runId, nodeId, attemptId });
  // Every fallible input is resolved before the launch intent is recorded, so a
  // failure here cannot leave an orphaned `launching` row that blocks the node.
  const bridgePath = (init.options.bridgePath ?? workflowStatusBridgePath)();
  // The bridge always loads first, then the environment allowlist, then the
  // node's own extensions, deduplicated by resolved path. Every fallible part is
  // resolved here, before the launch intent, so a bad path spawns no worker and
  // leaves no `launching` row.
  const extensions = resolveWorkerExtensions({
    node,
    projectCwd,
    nodeId,
    bridgePath,
    env: init.options.extensionsEnv ?? process.env,
  });
  const stateRoot = await client.resolveStateRoot();
  const backend = client.resolveBackend();
  // The child session identity is deterministic, so it is derived before the
  // launch row exists and recorded with it: a crash after the backend started
  // the worker still names the exact session that worker owns.
  const session = coAgentSessionIdentity({
    runId,
    nodeId,
    attemptId,
    root: coAgentSessionRoot({
      configured: init.options.sessionDir,
      stateRoot,
      ...(init.options.sessionEnv === undefined ? {} : { env: init.options.sessionEnv }),
    }),
  });

  // Before the row and the spawn: an identity message that beats the
  // registration can only be recognised once the run's directory is known.
  init.orchestrator.setSessionDir(session.sessionDir);
  if (!init.relaunch) {
    await store.beginCoAgentLaunch(runId, {
      attemptId,
      nodeId,
      terminalName: name,
      orchestratorKey: init.orchestratorKey,
      sessionId: session.sessionId,
      sessionDir: session.sessionDir,
    });
  }

  let worker: CoAgentWorker | undefined;
  let spawnedBackendId: string | undefined;
  try {
    const spawned = await client.spawn(
      spawnParams({
        node,
        name,
        orchestratorKey: init.orchestratorKey,
        prompt,
        projectCwd,
        skills,
        extensions,
        stateRoot,
        backend,
        session,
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
    await store.completeCoAgentLaunch(runId, {
      attemptId,
      backendId: worker.backendId,
      terminalName,
      inboxKey,
      // Recovery only marks a row ambiguous when its worker vanished; a relaunch
      // must say so explicitly for the store to accept the new identity.
      ...(init.relaunch ? { relaunch: true } : {}),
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
          : `Terminal ${terminal} (backend ${worker.backendId}) was kept by workerRetention: ${retention}. Inspect or close it in your terminal backend, then mark attempt ${attemptId} closed with pi-workflows co-agent close <runId> ${nodeId} ${attemptId} so it stops keeping the run inbox. That close writes the durable row only and never kills the worker.`,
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

type SpawnParamsOptions = {
  node: CoAgentNodeDefinition;
  name: string;
  orchestratorKey: string;
  prompt: string;
  /** Resolved and validated worker directory for this attempt. */
  projectCwd: string;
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
    skills,
    extensions,
    stateRoot,
    backend,
    session,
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
    piArgs: coAgentSessionPiArgs(session),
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
    ...(node.model === undefined ? {} : { model: node.model }),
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

/** Durable attempt rows of one terminal run, used for the inbox decision. */
export type CoAgentRunStore = {
  findOpenCoAgentAttempts(runId: string): CoAgentAttemptRecord[] | Promise<CoAgentAttemptRecord[]>;
};

/** Outcome of the terminal-run inbox cleanup. */
export type CoAgentRunCleanupResult = {
  schema: typeof CO_AGENT_RUN_CLEANUP_SCHEMA;
  /** True only when the run's participant inbox was removed. */
  purged: boolean;
  /** Attempts kept open by retention or ambiguity; their mail must survive. */
  retained: string[];
  error?: string;
};

/**
 * Terminal-run cleanup: purge the run's orchestrator inbox only when no worker
 * can still report into it.
 *
 * An open attempt row is not enough on its own: a retained row whose terminal is
 * already gone, or an ambiguous row whose candidates are all gone, will never
 * report again and must not keep the mailbox forever. Each open row is therefore
 * probed: a live terminal keeps the inbox, and a row whose worker provably no
 * longer exists (or whose terminal is finished) does not. A probe that cannot
 * answer keeps the inbox, and the reason travels in `error`.
 *
 * Best effort by contract: the run is already terminal, so a cleanup failure
 * must never turn a finished run into a failed one. The result is recorded by
 * the caller instead of thrown.
 */
export async function finalizeCoAgentRun(options: {
  client?: CoAgentClient;
  store: CoAgentRunStore;
  runId: string;
}): Promise<CoAgentRunCleanupResult> {
  const empty = (error: string): CoAgentRunCleanupResult => ({
    schema: CO_AGENT_RUN_CLEANUP_SCHEMA,
    purged: false,
    retained: [],
    error,
  });
  let open: CoAgentAttemptRecord[];
  try {
    open = await options.store.findOpenCoAgentAttempts(options.runId);
  } catch (error) {
    // Without the durable answer the safe move is to keep every mailbox.
    return empty(`co-agent attempt lookup failed: ${errorMessage(error)}`);
  }
  let client: CoAgentClient;
  try {
    client = options.client ?? defaultCoAgentClient();
  } catch (error) {
    // No transport, no purge: the mailbox stays and the reason is recorded.
    return empty(`co-agent transport unavailable: ${errorMessage(error)}`);
  }
  if (open.length === 0) {
    try {
      const purged = await client.purgeInbox(coAgentOrchestratorKey(options.runId));
      if (!purged.ok) return empty(`co-agent inbox purge failed: ${purged.error}`);
      return { schema: CO_AGENT_RUN_CLEANUP_SCHEMA, purged: true, retained: [] };
    } catch (error) {
      return empty(`co-agent inbox purge failed: ${errorMessage(error)}`);
    }
  }
  const retained: string[] = [];
  const unresolved: string[] = [];
  for (const attempt of open) {
    const probe = await probeOpenAttempt(client, attempt);
    if (probe.error !== undefined) unresolved.push(probe.error);
    if (probe.live) {
      retained.push(
        `${attempt.nodeId}:${attempt.attemptId}:${attempt.terminalName}${
          attempt.backendId === undefined ? "" : `:${attempt.backendId}`
        }`,
      );
    }
  }
  if (retained.length > 0 || unresolved.length > 0) {
    return {
      schema: CO_AGENT_RUN_CLEANUP_SCHEMA,
      purged: false,
      retained,
      ...(unresolved.length === 0 ? {} : { error: unresolved.join("; ") }),
    };
  }
  try {
    const purged = await client.purgeInbox(coAgentOrchestratorKey(options.runId));
    if (!purged.ok) return empty(`co-agent inbox purge failed: ${purged.error}`);
    return { schema: CO_AGENT_RUN_CLEANUP_SCHEMA, purged: true, retained: [] };
  } catch (error) {
    return empty(`co-agent inbox purge failed: ${errorMessage(error)}`);
  }
}

/**
 * Whether an open attempt can still report. A recorded backend id is asked
 * directly; a row without one is searched by its deterministic hash, exactly
 * like node recovery. `error` means the probe could not answer.
 */
export async function probeOpenAttempt(
  client: CoAgentClient,
  attempt: CoAgentAttemptRecord,
): Promise<{ live: boolean; error?: string }> {
  if (attempt.backendId !== undefined) {
    const info = await client.getTerminal(attempt.backendId);
    if (!info.ok) {
      // A terminal the backend does not know can never report again.
      return { live: false };
    }
    return { live: info.value.state === "live" };
  }
  try {
    const candidates = await findCandidates(
      client,
      attempt.orchestratorKey,
      coAgentAttemptHash(attempt),
    );
    return { live: candidates.some((candidate) => candidate.state === "live") };
  } catch (error) {
    return {
      live: false,
      error: `co-agent ${attempt.attemptId} probe failed: ${errorMessage(error)}`,
    };
  }
}
