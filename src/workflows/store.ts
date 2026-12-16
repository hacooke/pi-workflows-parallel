import { createHash, randomUUID } from "node:crypto";
import { closeAttemptTime, closeRunTime } from "../state/attempt-time.js";
import { coAgentSessionFileAvailable, coAgentSessionSpoolFile } from "../state/co-agent-files.js";
import {
  assertCoAgentSessionKey,
  coAgentAdoptedInboxKey,
  coAgentProofIsStale,
  coAgentRunClaim,
  coAgentSessionResumeCommand,
  coAgentTerminalMatchesAttempt,
  isCoAgentAttemptLaunchStatus,
  isCoAgentAttemptReportState,
  type CoAgentAttemptLaunchStatus,
  type CoAgentAttemptReportState,
  type CoAgentAttemptRowInput,
  type CoAgentWorkerProof,
} from "../state/co-agent.js";
import { StateDatabase, workflowStatePath } from "../state/database.js";
import { canonicalJson, parseJson, type JsonValue } from "../state/json.js";
import {
  StateMutationStore,
  StaleResourceError,
  resourceIdFor,
  tokenHash,
  type ActorType,
  type MutationActor,
  type OwnerType,
} from "../state/mutation.js";
import { isSessionOwnerKind, isSessionSegmentKind } from "../state/schema.js";
import {
  initializeViewerRun,
  recordViewerDeltas,
  viewerTailPatch,
  VIEWER_PAGE_SIZE,
  type ViewerDeltaDraft,
} from "../state/viewer.js";
import { WorkflowMessageStore, workflowMessageIdFor } from "../state/workflow-messages.js";
import {
  deriveCoAgentAttemptEntryLinks,
  readCoAgentCaptureSpoolFile,
  type CoAgentCaptureBatch,
  type CoAgentCaptureEntry,
  type CoAgentCaptureEvent,
  type CoAgentCaptureLinkEntry,
} from "./co-agent/capture.js";
import { coAgentReportContract } from "./co-agent/report-contract.js";
import { normalizeSessionIdentity } from "./co-agent/session.js";
import { compileWorkflowDefinition, compositionMetadata } from "./composition.js";
import { ClaimLostError } from "./errors.js";
import { HumanDecisionStore } from "./human-decision.js";
import { applyJsonPatch, validateJsonPatch } from "./json-patch.js";
import { reviewJsonDigest } from "./review-canonical.js";
import {
  reduceSessionEvents,
  reduceSessionEventsFromCheckpoint,
  type TemporalSessionState,
} from "./session-reducer.js";
import {
  applyWorkflowSettingsPatch,
  workflowSettingsScopeId,
  type InitialWorkflowSettingsScope,
  type WorkflowFollowUpQueueRecord,
  type WorkflowFollowUpRecord,
  type WorkflowFollowUpState,
  type WorkflowQueueFollowUpRequest,
  type WorkflowRemoveFollowUpRequest,
  type WorkflowSettingsChangeRecord,
  type WorkflowSettingsChangeRequest,
  type WorkflowSettingsChangeResult,
  type WorkflowSettingsDefinition,
  type WorkflowSettingsScopeRecord,
} from "./settings.js";
import { CO_AGENT_REPORT_DATA_MAX_BYTES, CO_AGENT_REPORT_MESSAGE_MAX_BYTES } from "./types.js";
import type {
  WorkflowDefinition,
  WorkflowDefinitionSnapshot,
  WorkflowEffectRecovery,
  WorkflowEffectReservation,
  HumanDecisionReceipt,
  HumanDecisionRequest,
  WorkflowNodeDefinition,
  WorkflowNodeResult,
  WorkflowNodeSnapshot,
  WorkflowRunState,
  WorkflowSource,
  WorkflowMountedSource,
  WorkflowStepRecord,
  SessionCaptureIntegrity,
  SessionSegmentAttemptLink,
  SessionSegmentSummary,
  WorkflowSessionBinding,
  WorkflowSessionCapture,
  WorkflowSessionCaptureFailure,
  WorkflowSessionEntryRecord,
  WorkflowSessionEventRecord,
  WorkflowSessionEventType,
  WorkflowSessionOwner,
  WorkflowSessionSegmentRef,
  WorkflowSettingsSnapshot,
  WorkflowTraceEvent,
  WorkflowTraceEventDraft,
  WorkflowUpdateInput,
  WorkflowUpdateRecord,
} from "./types.js";
import { MAX_CURRENT_UPDATES, createUpdateId, updateProjection } from "./updates.js";
import { followUpWorkflowMessageContent } from "./workflow-message-content.js";

export const RUN_STATE_SCHEMA = "pi-workflows.run-state.v1" as const;
export const DEFINITION_SNAPSHOT_SCHEMA = "pi-workflows.definition-snapshot.v1" as const;
export const SESSION_BINDING_SCHEMA = "pi-workflows.session-binding.v1" as const;
export const SESSION_EVENT_SCHEMA = "pi-workflows.session-event.v1" as const;
export const SESSION_CAPTURE_SCHEMA = "pi-workflows.session-capture.v1" as const;
export const SESSION_EVENT_MAX_BYTES = 1024 * 1024;

/**
 * Encode a segment reference into the opaque session.record attemptId string.
 * The primary origin segment has no key.
 */
export function encodeSessionSegmentKey(ref: WorkflowSessionSegmentRef): string | undefined {
  switch (ref.kind) {
    case "origin":
      if (ref.captureKey === undefined) return undefined;
      if (ref.captureKey.length === 0) {
        throw new Error("Origin session segment captureKey must be a non-empty string");
      }
      return `origin:${ref.captureKey}`;
    case "postWorkflow":
      if (ref.captureKey === undefined) return "postWorkflow";
      if (ref.captureKey.length === 0) {
        throw new Error("Post-workflow session segment captureKey must be a non-empty string");
      }
      return `postWorkflow:${ref.captureKey}`;
    case "child":
      if (ref.attemptId.length === 0) {
        throw new Error("Child session segment requires a non-empty node attempt id");
      }
      return `child:${ref.attemptId}`;
    case "childSession":
      return `child-session:${assertCoAgentSessionKey(ref.sessionKey, "session segment key")}`;
  }
}

/** Decode a session segment key from the session.record attemptId field. */
export function decodeSessionSegmentKey(key: string | undefined): WorkflowSessionSegmentRef {
  if (key === undefined) return { kind: "origin" };
  if (key === "postWorkflow") return { kind: "postWorkflow" };
  if (key.startsWith("postWorkflow:") && key.length > "postWorkflow:".length) {
    return { kind: "postWorkflow", captureKey: key.slice("postWorkflow:".length) };
  }
  if (key.startsWith("origin:") && key.length > "origin:".length) {
    return { kind: "origin", captureKey: key.slice("origin:".length) };
  }
  if (key.startsWith("child:") && key.length > "child:".length) {
    return { kind: "child", attemptId: key.slice("child:".length) };
  }
  if (key.startsWith("child-session:") && key.length > "child-session:".length) {
    return {
      kind: "childSession",
      sessionKey: assertCoAgentSessionKey(
        key.slice("child-session:".length),
        "session segment key",
      ),
    };
  }
  throw new Error(
    `Invalid session segment key ${JSON.stringify(key)}: expected undefined, 'postWorkflow', 'postWorkflow:<captureKey>', 'origin:<captureKey>', 'child:<nodeAttemptId>', or 'child-session:<sessionKey>'`,
  );
}

const STEP_ROW_SELECT = `
  SELECT s.step_index AS stepIndex, a.attempt_id AS attemptId, a.node_id AS nodeId,
         a.node_type AS nodeType, a.status,
         a.prompt_hash AS promptHash, a.output_hash AS outputHash,
         a.receipt_hash AS receiptHash, a.error_hash AS errorHash,
         prompt_entry.entry_hash AS promptEntryHash,
         response_entry.entry_hash AS responseEntryHash,
         first_link.entry_id AS firstEntryId, last_link.entry_id AS lastEntryId,
         a.settings_scope_id AS settingsScopeId,
         a.settings_change_number AS settingsChangeNumber,
         a.settings_hash AS settingsHash,
         a.started_at AS startedAt, a.finished_at AS finishedAt
  FROM run_steps s
  JOIN node_attempts a ON a.attempt_id = s.attempt_id
  LEFT JOIN attempt_entries prompt_link
    ON prompt_link.attempt_id = a.attempt_id AND prompt_link.role = 'prompt'
  LEFT JOIN session_entries prompt_entry
    ON prompt_entry.segment_id = prompt_link.segment_id
   AND prompt_entry.entry_id = prompt_link.entry_id
  LEFT JOIN attempt_entries response_link
    ON response_link.attempt_id = a.attempt_id AND response_link.role = 'response'
  LEFT JOIN session_entries response_entry
    ON response_entry.segment_id = response_link.segment_id
   AND response_entry.entry_id = response_link.entry_id
  LEFT JOIN attempt_entries first_link
    ON first_link.attempt_id = a.attempt_id AND first_link.role = 'first'
  LEFT JOIN attempt_entries last_link
    ON last_link.attempt_id = a.attempt_id AND last_link.role = 'last'`;

const FOLLOW_UP_ROW_SELECT = `
  SELECT f.follow_up_id AS followUpId, f.resource_id AS resourceId,
         f.run_id AS runId, f.request_id AS requestId, f.order_number AS orderNumber,
         f.target_session_id AS targetSessionId, f.actor_type AS actorType,
         f.actor_id AS actorId, f.source_type AS sourceType,
         f.prompt_hash AS promptHash, f.status, f.reason_hash AS reasonHash,
         f.created_at AS createdAt, f.updated_at AS updatedAt, r.revision
  FROM workflow_follow_ups f
  JOIN resources r ON r.resource_id = f.resource_id`;

const CO_AGENT_ATTEMPT_SELECT = `
  SELECT ca.attempt_id AS attemptId, ca.run_id AS runId, ca.node_id AS nodeId,
         ca.session_key AS sessionKey,
         ca.backend_id AS backendId, ca.terminal_name AS terminalName, ca.inbox_key AS inboxKey,
         ca.orchestrator_key AS orchestratorKey, ca.launch_status AS launchStatus,
         ca.session_id AS sessionId, ca.session_dir AS sessionDir, ca.session_file AS sessionFile,
         ca.error, ca.report_id AS reportId, ca.report_state AS reportState,
         ca.report_payload_hash AS reportPayloadHash, ca.reported_at AS reportedAt,
         ca.reminder_count AS reminderCount, ca.last_reminder_at AS lastReminderAt,
         ca.spawned_at AS spawnedAt, ca.updated_at AS updatedAt
  FROM co_agent_attempts ca
  JOIN node_attempts na ON na.attempt_id = ca.attempt_id`;

const CO_AGENT_SESSION_SELECT = `
  SELECT run_id AS runId, session_key AS sessionKey, node_id AS nodeId,
         pi_session_id AS piSessionId, pi_session_file AS piSessionFile,
         session_dir AS sessionDir, created_at AS createdAt, updated_at AS updatedAt
  FROM co_agent_sessions`;

export function workflowStateDatabasePath(homeDir?: string): string {
  return workflowStatePath(homeDir);
}

export function createRunId(workflowName: string, now: Date = new Date()): string {
  const safeName = workflowName.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 80) || "workflow";
  return `${now.toISOString().replace(/[-:.]/g, "").replace("T", "T").replace("Z", "Z")}-${safeName}-${randomUUID().slice(0, 8)}`;
}

export type RunWriteAuthority = {
  actor: MutationActor;
  ownerType: OwnerType;
  ownerId: string;
  token: string;
  generation: number;
  /** Duration used when a protected write renews this exact live claim. */
  leaseMs?: number;
};

/** Launch status of one attempt row; the vocabulary is shared with the state layer. */
export type CoAgentLaunchStatus = CoAgentAttemptLaunchStatus;

/** Terminal report states a worker may submit. */
export type CoAgentReportState = CoAgentAttemptReportState;

/** Durable transport identity for one co-agent node attempt. */
export type CoAgentAttemptRecord = {
  attemptId: string;
  runId: string;
  nodeId: string;
  backendId?: string;
  terminalName: string;
  inboxKey?: string;
  orchestratorKey: string;
  launchStatus: CoAgentLaunchStatus;
  /** Persistent role session key shared across attempts, when authored (HCO-110). */
  sessionKey?: string;
  /** Deterministic child Pi session id of this attempt (HCO-99). */
  sessionId?: string;
  /** Absolute child Pi session directory of this attempt. */
  sessionDir?: string;
  /** Absolute child Pi session file, once the worker reported it. */
  sessionFile?: string;
  error?: string;
  /** The first accepted terminal report, when one arrived. */
  report?: CoAgentReportRecord;
  reminderCount: number;
  lastReminderAt?: number;
  spawnedAt?: number;
  updatedAt: number;
};

/** Durable mapping of one run role sessionKey to its child Pi session (HCO-110). */
export type CoAgentSessionRecord = {
  runId: string;
  sessionKey: string;
  nodeId: string;
  piSessionId: string;
  piSessionFile?: string;
  sessionDir: string;
  createdAt: number;
  updatedAt: number;
};

/** Reserve or revisit the durable row of one persistent role session. */
export type CoAgentEnsureSessionRequest = {
  attemptId: string;
  nodeId: string;
  sessionKey: string;
  piSessionId: string;
  sessionDir: string;
  piSessionFile?: string;
};

/** The first accepted terminal report for a co-agent attempt. */
export type CoAgentReportRecord = {
  attemptId: string;
  reportId: string;
  state: CoAgentReportState;
  message: string;
  data?: JsonValue;
  recordedAt: number;
};

/**
 * A report write either wins once or settles without writing. `duplicate` means an earlier report
 * was already accepted, and `closed` means the attempt was closed before the report arrived; the
 * runtime must ack the inbox message in both cases.
 */
export type CoAgentReportResult =
  | { accepted: true; report: CoAgentReportRecord }
  | { accepted: false; reason: "duplicate" | "closed"; report?: CoAgentReportRecord };

/**
 * Launch intent recorded before the backend is asked to spawn a worker. The owning run is the
 * `runId` scope argument of `beginCoAgentLaunch`, so every co-agent operation is scoped the same
 * way.
 */
export type CoAgentBeginLaunchRequest = {
  attemptId: string;
  nodeId: string;
  terminalName: string;
  orchestratorKey: string;
  /**
   * Deterministic child Pi session identity (HCO-99). Recorded before the spawn
   * so a crash after the backend started the worker still names the exact
   * session it owns; omitted only by a caller that spawns outside this runtime.
   */
  sessionId?: string;
  sessionDir?: string;
  /** Persistent role session key when this attempt reuses a role session (HCO-110). */
  sessionKey?: string;
  /** Saved Pi session file this persistent attempt resumes, when already known. */
  sessionFile?: string;
};

/**
 * Session identity a worker reports once its Pi session exists (HCO-99). The
 * child knows its exact session file, which the runtime cannot derive.
 */
export type CoAgentSessionIdentityRequest = {
  attemptId: string;
  sessionId: string;
  sessionDir: string;
  sessionFile?: string;
};

/**
 * Import one co-agent child conversation (HCO-100). `segmentKey` and
 * `attemptId` are separate so persistent-session capture (HCO-110) can keep one
 * child segment per run+sessionKey while each attempt links its own entry range.
 * Today `segmentKey` is `child:<attemptId>`.
 */
export type CoAgentSessionImportRequest = {
  attemptId: string;
  segmentKey: string;
};

/** Bounded outcome of one child capture import. */
export type CoAgentSessionImportResult = {
  attemptId: string;
  segmentKey: string;
  status: "complete" | "failed";
  importedEntries: number;
  importedEvents: number;
  entryCount: number;
  eventCount: number;
  failure?: WorkflowSessionCaptureFailure;
};

/** Backend identity returned by a successful co-agent spawn. */
export type CoAgentCompleteLaunchRequest = {
  attemptId: string;
  backendId: string;
  terminalName: string;
  inboxKey?: string;
  /**
   * Set only when this launch replaces a worker whose recorded identity vanished
   * (recovery policy `idempotent`). The store then accepts the result from an
   * `ambiguous` row, so the invariant is the caller's explicit statement rather
   * than a status the transition happens to allow.
   */
  relaunch?: boolean;
};

/** An existing worker adopted by a resumed or restarted runner. */
export type CoAgentAdoptRequest = {
  attemptId: string;
  backendId?: string;
  terminalName?: string;
  inboxKey?: string;
};

export type CoAgentAmbiguousRequest = { attemptId: string; error: string };

export type CoAgentReportRequest = {
  attemptId: string;
  reportId: string;
  state: CoAgentReportState;
  message: string;
  data?: JsonValue;
};

export type CoAgentReportReminderRequest = {
  attemptId: string;
  reminderNumber: number;
  message: string;
};

export type CoAgentCloseRequest = { attemptId: string; error?: string };

/**
 * Operator adopt request (HCO-95). The caller has already asked the terminal
 * backend and observed a live worker; the store records that exact identity and
 * never contacts a backend itself. The inbox key is not a caller field: the
 * store derives it from the observed terminal, or keeps the key the row already
 * records for this backend id, so a renamed worker keeps the mailbox it drains.
 */
export type CoAgentOperatorAdoptRequest = {
  attemptId: string;
  backendId: string;
  terminalName: string;
  observedAt: string;
};

/** One operator adoption: the row as stored, and whether this call wrote it. */
export type CoAgentOperatorAdoptResult = {
  attempt: CoAgentAttemptRecord;
  wrote: boolean;
};

/**
 * Operator retry request (HCO-95). The proof is the transport evidence the
 * operator client collected; the store records it with the settling event.
 */
export type CoAgentOperatorRetryRequest = CoAgentCloseRequest & {
  workerProof: CoAgentWorkerProof;
};

/**
 * Operator projection of one attempt row. The server's list and close receipts
 * and the tests both read through this function, so a column cannot reach one
 * receipt and not the other, and no caller rebuilds the optional-field shape.
 */
export function coAgentAttemptRowInput(record: CoAgentAttemptRecord): CoAgentAttemptRowInput {
  return {
    runId: record.runId,
    attemptId: record.attemptId,
    nodeId: record.nodeId,
    launchStatus: record.launchStatus,
    terminalName: record.terminalName,
    orchestratorKey: record.orchestratorKey,
    ...(record.backendId === undefined ? {} : { backendId: record.backendId }),
    ...(record.report === undefined ? {} : { reportState: record.report.state }),
    ...(record.sessionKey === undefined ? {} : { sessionKey: record.sessionKey }),
    ...(record.sessionId === undefined ? {} : { sessionId: record.sessionId }),
    ...(record.sessionDir === undefined ? {} : { sessionDir: record.sessionDir }),
    ...(record.sessionFile === undefined ? {} : { sessionFile: record.sessionFile }),
    reminderCount: record.reminderCount,
    ...(record.lastReminderAt === undefined ? {} : { lastReminderAt: record.lastReminderAt }),
    ...(record.error === undefined ? {} : { error: record.error }),
    ...(record.spawnedAt === undefined ? {} : { spawnedAt: record.spawnedAt }),
    updatedAt: record.updatedAt,
  };
}

export type WorkflowRunDisplayState = {
  status: WorkflowRunState["status"];
  paused: boolean;
  error: string | null;
};

export type WorkflowRunTerminalData = {
  runId: string;
  status: "completed" | "failed" | "timed_out" | "cancelled";
  statusDetail: string | null;
  input: JsonValue;
  finalOutput: JsonValue | null;
  error: string | null;
  restartNumber: number;
};

export type WorkflowRunStoreOptions = {
  authorityProvider?: (runId: string) => RunWriteAuthority | undefined;
  /** Server-owned projection updates that must commit with each run snapshot. */
  snapshotLifecycle?: (context: {
    runId: string;
    state: WorkflowRunState;
    event: WorkflowTraceEvent;
    database: StateDatabase;
    now: number;
  }) => void;
  /** The global server may record an attested Pi session after the runner lease ends. */
  allowServerSessionRecording?: boolean;
  state?: StateDatabase;
  readOnly?: boolean;
};

/** The state boundary used by workflow code, including out-of-process runners. */
import {
  acceptedRequestOutput,
  ensureWorkflowRequest,
  requestForAttempt,
  type WorkflowCheckpointState,
} from "./requests.js";
import {
  applyExecutionTransition,
  executionTransition,
  type WorkflowTransition,
} from "./transitions.js";

export interface WorkflowExecutionStore {
  readonly databasePath: string;
  initializeRun(
    workflow: WorkflowDefinition,
    state: WorkflowRunState,
    options?: InitializeWorkflowRunOptions,
  ): Promise<string>;
  prepareRunResume(runId: string): Promise<WorkflowRunState>;
  readRunState(runId: string): WorkflowRunState | null | Promise<WorkflowRunState | null>;
  commitTransition(runId: string, transition: WorkflowTransition): Promise<WorkflowTraceEvent>;
  publishUpdate(
    runId: string,
    nodeId: string,
    attemptId: string,
    update: WorkflowUpdateInput,
    options?: { signal?: AbortSignal },
  ): Promise<{ event: WorkflowTraceEvent; record: WorkflowUpdateRecord }>;
  findSettingsScope(
    runId: string,
    mountPath: string,
    invocation: number,
  ): WorkflowSettingsScopeRecord | undefined | Promise<WorkflowSettingsScopeRecord | undefined>;
  ensureSettingsScope(options: {
    runId: string;
    mountPath: string;
    invocation: number;
    settings: JsonValue;
  }): WorkflowSettingsScopeRecord | Promise<WorkflowSettingsScopeRecord>;
  getSettingsScopeAtChange(
    scopeId: string,
    changeNumber: number,
  ): WorkflowSettingsScopeRecord | undefined | Promise<WorkflowSettingsScopeRecord | undefined>;
  readCheckpoint(runId: string, attemptId: string): Promise<WorkflowCheckpointState | undefined>;
  reserveEffect(options: {
    runId: string;
    attemptId: string;
    effectType: string;
    idempotencyKey: string;
    request: JsonValue;
    recovery: WorkflowEffectRecovery;
  }): Promise<WorkflowEffectReservation>;
  settleEffect(options: {
    runId: string;
    effectId: string;
    attemptNumber: number;
    outcome: "applied" | "rejected" | "ambiguous" | "cancelled";
    result?: JsonValue;
    error?: string;
  }): Promise<void>;
  /**
   * Records the durable launch intent before a co-agent backend spawn. Every co-agent operation is
   * scoped to `runId`, so a runner cannot read or write another run's co-agent row.
   */
  beginCoAgentLaunch(
    runId: string,
    request: CoAgentBeginLaunchRequest,
  ): CoAgentAttemptRecord | Promise<CoAgentAttemptRecord>;
  /** Records the backend identity returned by a co-agent spawn. */
  completeCoAgentLaunch(
    runId: string,
    request: CoAgentCompleteLaunchRequest,
  ): CoAgentAttemptRecord | Promise<CoAgentAttemptRecord>;
  /** Records the child Pi session identity a worker reported (HCO-99). */
  recordCoAgentSessionIdentity(
    runId: string,
    request: CoAgentSessionIdentityRequest,
  ): CoAgentAttemptRecord | Promise<CoAgentAttemptRecord>;
  /** Imports a worker's captured child conversation from its spool (HCO-100). */
  importCoAgentSession(
    runId: string,
    request: CoAgentSessionImportRequest,
  ): CoAgentSessionImportResult | Promise<CoAgentSessionImportResult>;
  /** Reads the durable mapping of one run role sessionKey (HCO-110). */
  findCoAgentSession(
    runId: string,
    sessionKey: string,
  ): CoAgentSessionRecord | undefined | Promise<CoAgentSessionRecord | undefined>;
  /** Creates or confirms the durable mapping of one run role sessionKey (HCO-110). */
  ensureCoAgentSession(
    runId: string,
    request: CoAgentEnsureSessionRequest,
  ): CoAgentSessionRecord | Promise<CoAgentSessionRecord>;
  /** Records that an existing co-agent worker was adopted instead of spawned. */
  markCoAgentAdopted(
    runId: string,
    request: CoAgentAdoptRequest,
  ): CoAgentAttemptRecord | Promise<CoAgentAttemptRecord>;
  /** Records an ambiguous co-agent launch outcome. */
  markCoAgentAmbiguous(
    runId: string,
    request: CoAgentAmbiguousRequest,
  ): CoAgentAttemptRecord | Promise<CoAgentAttemptRecord>;
  /** Records the first accepted terminal co-agent report. */
  recordCoAgentReport(
    runId: string,
    request: CoAgentReportRequest,
  ): CoAgentReportResult | Promise<CoAgentReportResult>;
  /** Records one bounded missing-report reminder. */
  recordCoAgentReportReminder(
    runId: string,
    request: CoAgentReportReminderRequest,
  ): CoAgentAttemptRecord | Promise<CoAgentAttemptRecord>;
  /** Marks a co-agent attempt closed. */
  closeCoAgentAttempt(
    runId: string,
    request: CoAgentCloseRequest,
  ): CoAgentAttemptRecord | Promise<CoAgentAttemptRecord>;
  /** Finds the latest non-closed co-agent attempt for a run node. */
  findCoAgentAttempt(
    runId: string,
    nodeId: string,
  ): CoAgentAttemptRecord | undefined | Promise<CoAgentAttemptRecord | undefined>;
  /**
   * Every non-closed co-agent attempt of a run. Terminal-run worker cleanup uses it to find every
   * worker it must close before it may purge the run inbox.
   */
  findOpenCoAgentAttempts(runId: string): CoAgentAttemptRecord[] | Promise<CoAgentAttemptRecord[]>;
  /**
   * Every co-agent attempt of a run, open and closed, newest attempt first.
   * Resume uses it to decide whether an interrupted attempt still owns
   * recoverable worker state before it reuses that attempt id.
   */
  listCoAgentAttempts(
    runId: string,
    options?: { openOnly?: boolean },
  ): CoAgentAttemptRecord[] | Promise<CoAgentAttemptRecord[]>;
}

type RunContext = {
  revision: number;
  lock: Promise<void>;
};

type RunRow = {
  runId: string;
  resourceId: string;
  definitionHash: Buffer;
  definitionDigest: Buffer;
  workflowRef: string;
  parentRunId: string | null;
  title: string | null;
  status: string;
  paused: number;
  statusDetail: string | null;
  inputHash: Buffer;
  finalOutputHash: Buffer | null;
  errorHash: Buffer | null;
  createdAt: number;
  updatedAt: number;
  finishedAt: number | null;
};

type RunSourceRow = {
  mountPath: string;
  sourceType: "builtin" | "file";
  sourceRef: string;
  sourceRevision: string;
};

type CoAgentAttemptRow = {
  attemptId: string;
  runId: string;
  nodeId: string;
  sessionKey: string | null;
  backendId: string | null;
  terminalName: string;
  inboxKey: string | null;
  orchestratorKey: string;
  launchStatus: CoAgentLaunchStatus;
  sessionId: string | null;
  sessionDir: string | null;
  sessionFile: string | null;
  error: string | null;
  reportId: string | null;
  reportState: string | null;
  reportPayloadHash: Buffer | null;
  reportedAt: number | null;
  reminderCount: number;
  lastReminderAt: number | null;
  spawnedAt: number | null;
  updatedAt: number;
};

type CoAgentSessionRow = {
  runId: string;
  sessionKey: string;
  nodeId: string;
  piSessionId: string;
  piSessionFile: string | null;
  sessionDir: string;
  createdAt: number;
  updatedAt: number;
};

type NodeAttemptIdentityRow = {
  runId: string;
  nodeId: string;
};

type StoredAttemptReceipt = Pick<WorkflowStepRecord, "action" | "assistantMessage">;

type StepRow = {
  stepIndex: number;
  attemptId: string;
  nodeId: string;
  nodeType: WorkflowStepRecord["nodeType"];
  status: string;
  promptHash: Buffer | null;
  outputHash: Buffer | null;
  receiptHash: Buffer | null;
  promptEntryHash: Buffer | null;
  responseEntryHash: Buffer | null;
  firstEntryId: string | null;
  lastEntryId: string | null;
  errorHash: Buffer | null;
  settingsScopeId: string | null;
  settingsChangeNumber: number | null;
  settingsHash: Buffer | null;
  startedAt: number;
  finishedAt: number;
};

type UpdateRow = {
  updateId: string;
  runRevision: number;
  nodeId: string;
  attemptId: string;
  updateType: string;
  updateKey: string;
  dataHash: Buffer;
  recordedAt: number;
};

type EventRow = {
  resourceRevision: number;
  eventType: string;
  payloadHash: Buffer | null;
  recordedAt: number;
};

type ViewerSessionCheckpointRow = {
  eventSeq: number;
  stateHash: Buffer;
};

type ViewerSessionEventRow = {
  eventSeq: number;
  eventType: string;
  ownerKind: string;
  ownerNodeId: string | null;
  ownerAttemptId: string | null;
  turnId: string | null;
  messageId: string | null;
  toolCallId: string | null;
  payloadHash: Buffer;
  recordedAt: number;
};

type SettingsScopeRow = {
  scopeId: string;
  resourceId: string;
  originRunId: string;
  activeRunId: string;
  mountPath: string;
  invocation: number;
  currentHash: Buffer;
  revision: number;
  createdAt: number;
  updatedAt: number;
};

type SettingsProjectionRow = {
  scopeId: string;
  initialHash: Buffer;
  currentHash: Buffer;
  revision: number;
};

type SettingsProjectionChangeRow = {
  changeNumber: number;
  patchHash: Buffer;
  beforeHash: Buffer;
  afterHash: Buffer;
};

type SettingsChangeRow = {
  changeId: string;
  scopeId: string;
  requestId: string;
  changeNumber: number;
  actorType: string;
  actorId: string | null;
  sourceType: string;
  patchHash: Buffer;
  beforeHash: Buffer;
  afterHash: Buffer;
  acceptedAt: number;
};

type FollowUpRow = {
  followUpId: string;
  resourceId: string;
  runId: string;
  requestId: string;
  orderNumber: number;
  targetSessionId: string;
  actorType: string;
  actorId: string | null;
  sourceType: string;
  promptHash: Buffer;
  status: string;
  reasonHash: Buffer | null;
  createdAt: number;
  updatedAt: number;
  revision: number;
};

type SegmentRow = {
  segmentId: string;
  runId: string;
  kind: string;
  nodeId: string | null;
  attemptId: string | null;
  captureKey: string | null;
  sessionId: string;
  bindingHash: Buffer | null;
  status: WorkflowSessionCapture["status"];
  entryCount: number;
  eventCount: number;
  failureHash: Buffer | null;
  createdAt: number;
  finishedAt: number | null;
};

type SessionEntryRow = {
  entrySeq: number;
  entryHash: Buffer;
  ownerKind: string;
  ownerNodeId: string | null;
  ownerAttemptId: string | null;
  recordedAt: number;
};

type SessionEventRow = {
  eventSeq: number;
  eventType: WorkflowSessionEventRecord["type"];
  ownerKind: string;
  ownerNodeId: string | null;
  ownerAttemptId: string | null;
  turnId: string | null;
  messageId: string | null;
  toolCallId: string | null;
  payloadHash: Buffer;
  recordedAt: number;
};

type CaptureEntryRow = {
  entrySeq: number;
  entryId: string;
  entryHash: Buffer;
};

type CaptureEventRow = {
  eventSeq: number;
  eventType: string;
  payloadHash: Buffer;
};

type SegmentAttemptRow = {
  attemptId: string;
  nodeId: string;
  firstEntryId: string | null;
  lastEntryId: string | null;
  promptEntryId: string | null;
  responseEntryId: string | null;
};

type ChildSegmentPageSelection = {
  segment: SegmentRow;
  summary: SessionSegmentSummary;
  attemptId: string | undefined;
};

export type { SessionCaptureIntegrity } from "./types.js";

export type SessionCaptureSegment = {
  kind: SessionSegmentSummary["kind"];
  captureKey: string | null;
  attemptId: string | null;
  nodeId: string | null;
  sessionId: string;
  sessionKey: string | null;
  sessionFile: string | null;
  sessionFileAvailable: boolean;
  sessionResumeCommand: string | null;
  binding: WorkflowSessionBinding | null;
  entries: WorkflowSessionEntryRecord[];
  events: WorkflowSessionEventRecord[];
  capture: WorkflowSessionCapture | null;
  integrity: SessionCaptureIntegrity;
};

export type LoadedWorkflowRun = {
  runId: string;
  state: WorkflowRunState;
  snapshot: WorkflowDefinitionSnapshot;
  traceEvents?: WorkflowTraceEvent[];
  sessionBinding: WorkflowSessionBinding | null;
  sessionEntries: WorkflowSessionEntryRecord[];
  sessionEvents: WorkflowSessionEventRecord[];
  sessionCapture: WorkflowSessionCapture | null;
  sessionIntegrity: SessionCaptureIntegrity;
  sessionSegments: SessionCaptureSegment[];
  settingsScopes?: WorkflowSettingsScopeRecord[];
  followUpQueue?: WorkflowFollowUpQueueRecord | null;
};

export type WorkflowRunViewCounts = {
  steps: number;
  trace: number;
  sessionEntries: number;
  sessionEvents: number;
  settings: number;
  followUps: number;
  updates: number;
  workflowMessages: number;
};

export type WorkflowRunViewRange = {
  start: number;
  limit: number;
};

export type WorkflowRunViewRead = {
  runId: string;
  state: WorkflowRunState;
  snapshot: WorkflowDefinitionSnapshot;
  traceEvents: WorkflowTraceEvent[];
  sessionBinding: WorkflowSessionBinding | null;
  sessionEntries: WorkflowSessionEntryRecord[];
  sessionEvents: WorkflowSessionEventRecord[];
  sessionCapture: WorkflowSessionCapture | null;
  sessionIntegrity: SessionCaptureIntegrity;
  sessionSegments: SessionSegmentSummary[];
  settingsScopes: WorkflowSettingsScopeRecord[];
  followUpQueue: WorkflowFollowUpQueueRecord | null;
  graphSteps: WorkflowStepRecord[];
  takenTransitions: string[];
};

export type WorkflowRunViewReadOptions = {
  steps: WorkflowRunViewRange;
  trace: WorkflowRunViewRange;
  sessionEntries: WorkflowRunViewRange;
  sessionEvents: WorkflowRunViewRange;
  settings: WorkflowRunViewRange;
  followUps: WorkflowRunViewRange;
  updates: WorkflowRunViewRange;
  graphCursor: number;
};

export type ReadWorkflowRunOptions = {
  includeTrace?: boolean;
};

export type InitializeWorkflowRunOptions = {
  initialSettings?: InitialWorkflowSettingsScope[];
};

export class WorkflowRunStore {
  readonly databasePath: string;
  readonly state: StateDatabase;
  private readonly authorityProvider:
    | ((runId: string) => RunWriteAuthority | undefined)
    | undefined;
  private readonly snapshotLifecycle: WorkflowRunStoreOptions["snapshotLifecycle"];
  private readonly allowServerSessionRecording: boolean;
  private readonly contexts = new Map<string, RunContext>();
  private readonly ownsState: boolean;
  private readonly mutations: StateMutationStore;
  private readonly workflowMessages: WorkflowMessageStore;

  constructor(databasePath: string = workflowStatePath(), options: WorkflowRunStoreOptions = {}) {
    this.authorityProvider = options.authorityProvider;
    this.snapshotLifecycle = options.snapshotLifecycle;
    this.allowServerSessionRecording = options.allowServerSessionRecording === true;
    this.ownsState = options.state === undefined;
    this.state =
      options.state ??
      new StateDatabase({
        filePath: databasePath,
        mode: options.readOnly === true ? "read-only" : "read-write",
        checkLegacyState: databasePath === workflowStatePath(),
      });
    this.databasePath = this.state.filePath;
    this.mutations = new StateMutationStore(this.state);
    this.workflowMessages = new WorkflowMessageStore(this.state);
  }

  close(): void {
    if (this.ownsState) this.state.close();
  }

  /** Server-only synchronization after a queue lifecycle mutation on the run resource. */
  synchronizeRevision(runId: string): number {
    const revision = this.resourceRevision(runId);
    const context = this.contexts.get(runId);
    if (context === undefined) {
      this.contexts.set(runId, { revision, lock: Promise.resolve() });
    } else {
      context.revision = revision;
    }
    return revision;
  }

  async readCheckpoint(
    runId: string,
    attemptId: string,
  ): Promise<WorkflowCheckpointState | undefined> {
    const request = requestForAttempt(this.state, runId, attemptId);
    if (request === undefined) return undefined;
    if (request.kind !== "checkpoint" && request.kind !== "decision") {
      throw new Error("The attempt does not own a checkpoint request");
    }
    if (request.status !== "settled") return { request };
    const output = acceptedRequestOutput(this.state, request);
    const humanDecision =
      request.kind === "decision"
        ? this.readHumanDecisionReceipt(runId, request.requestId)
        : undefined;
    if (request.kind === "decision" && humanDecision === undefined) {
      throw new Error("The checkpoint has no verified human decision receipt");
    }
    return { request, output, ...(humanDecision === undefined ? {} : { humanDecision }) };
  }

  async reserveEffect(options: {
    runId: string;
    attemptId: string;
    effectType: string;
    idempotencyKey: string;
    request: JsonValue;
    recovery: WorkflowEffectRecovery;
  }): Promise<WorkflowEffectReservation> {
    return await this.withRunLock(options.runId, async () =>
      this.state.transaction(() => {
        requireBoundedEffectText(options.effectType, "type");
        requireBoundedEffectText(options.idempotencyKey, "idempotency key");
        const context = this.contextFor(options.runId);
        const run = this.requireRunRow(options.runId);
        this.assertWriteAuthority(run, context.revision);
        const authority = this.authorityProvider?.(options.runId);
        const payloadHash = this.state.putJson(
          { recovery: options.recovery, request: options.request },
          Date.now(),
        );
        const effectId = workflowEffectId(
          run.resourceId,
          options.effectType,
          options.idempotencyKey,
        );
        const existing = this.state.connection
          .prepare(
            `SELECT status, payload_hash AS payloadHash, result_hash AS resultHash,
                    attempt_count AS attemptCount
             FROM effects WHERE effect_id = ?`,
          )
          .get(effectId);
        if (isWorkflowEffectRow(existing)) {
          if (!existing.payloadHash.equals(payloadHash)) {
            throw new Error("Managed effect key was reused with another request");
          }
          if (existing.status === "applied") {
            return {
              effectId,
              attemptNumber: existing.attemptCount,
              disposition: "adopted",
              ...(existing.resultHash === null
                ? {}
                : { result: this.state.readJson(existing.resultHash) }),
            };
          }
          if (existing.status !== "pending") {
            return {
              effectId,
              attemptNumber: existing.attemptCount,
              disposition: "ambiguous",
            };
          }
          return this.beginEffectAttempt(run, effectId, existing.attemptCount + 1, authority);
        }
        const now = Date.now();
        const effectResourceId = this.mutations.ensureResource("effect", effectId, now);
        this.mutations.mutate(
          {
            resourceId: effectResourceId,
            operation: "effect.reserve",
            actor: authority?.actor ?? { type: "system" },
            expectedRevision: 0,
          },
          "effect.reserved",
          () => {
            this.state.connection
              .prepare(
                `INSERT INTO effects(
                   effect_id, resource_id, source_resource_id, source_revision,
                   effect_type, idempotency_key, payload_hash, owner_scope, status,
                   attempt_count, created_at, updated_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, 'run', 'applying', 1, ?, ?)`,
              )
              .run(
                effectId,
                effectResourceId,
                run.resourceId,
                context.revision,
                options.effectType,
                options.idempotencyKey,
                payloadHash,
                now,
                now,
              );
            this.insertEffectAttempt(effectId, 1, authority, now);
          },
          { now, payload: { runId: options.runId, attemptId: options.attemptId } },
        );
        return { effectId, attemptNumber: 1, disposition: "execute" };
      }),
    );
  }

  async settleEffect(options: {
    runId: string;
    effectId: string;
    attemptNumber: number;
    outcome: "applied" | "rejected" | "ambiguous" | "cancelled";
    result?: JsonValue;
    error?: string;
  }): Promise<void> {
    await this.withRunLock(options.runId, async () =>
      this.state.transaction(() => {
        const context = this.contextFor(options.runId);
        const run = this.requireRunRow(options.runId);
        this.assertWriteAuthority(run, context.revision);
        const row = this.state.connection
          .prepare(
            `SELECT e.resource_id AS resourceId, e.status
             FROM effects e WHERE e.effect_id = ? AND e.source_resource_id = ?`,
          )
          .get(options.effectId, run.resourceId);
        if (!isWorkflowEffectIdentityRow(row) || row.status !== "applying") {
          throw new Error("Managed effect is not applying");
        }
        const now = Date.now();
        const revision = this.requireResourceRevision(row.resourceId);
        const resultHash =
          options.result === undefined ? null : this.state.putJson(options.result, now);
        const errorHash =
          options.error === undefined ? null : this.state.putText(options.error, now);
        this.mutations.mutate(
          {
            resourceId: row.resourceId,
            operation: "effect.settle",
            actor: this.authorityProvider?.(options.runId)?.actor ?? { type: "system" },
            expectedRevision: revision,
          },
          `effect.${options.outcome}`,
          () => {
            const changed = this.state.connection
              .prepare(
                `UPDATE effects
                 SET status = ?, result_hash = ?, error_hash = ?, updated_at = ?, settled_at = ?
                 WHERE effect_id = ? AND status = 'applying' AND attempt_count = ?`,
              )
              .run(
                options.outcome,
                resultHash,
                errorHash,
                now,
                now,
                options.effectId,
                options.attemptNumber,
              );
            /* istanbul ignore if -- serialized effect mutation keeps this attempt current */
            if (changed.changes !== 1) throw new Error("Managed effect attempt changed");
            this.state.connection
              .prepare(
                `UPDATE effect_attempts
                 SET finished_at = ?, outcome = ?, result_hash = ?, error_hash = ?
                 WHERE effect_id = ? AND attempt_number = ? AND finished_at IS NULL`,
              )
              .run(
                now,
                options.outcome === "cancelled" ? "interrupted" : options.outcome,
                resultHash,
                errorHash,
                options.effectId,
                options.attemptNumber,
              );
          },
          { now, payload: { runId: options.runId, outcome: options.outcome } },
        );
      }),
    );
  }

  async recoverApplyingEffects(runId: string): Promise<"safe" | "ambiguous"> {
    return await this.withRunLock(runId, async () =>
      this.state.transaction(() => {
        const context = this.contextFor(runId);
        const run = this.requireRunRow(runId);
        this.assertWriteAuthority(run, context.revision);
        const authority = this.authorityProvider?.(runId);
        const rows = this.state.connection
          .prepare(
            `SELECT effect_id AS effectId, resource_id AS resourceId,
                    payload_hash AS payloadHash, attempt_count AS attemptCount
             FROM effects WHERE source_resource_id = ? AND status = 'applying'`,
          )
          .all(run.resourceId)
          .filter(isApplyingEffectRow);
        let ambiguous = false;
        for (const row of rows) {
          const payload = this.state.readJson(row.payloadHash);
          const recovery = effectRecoveryFromPayload(payload);
          const status = recovery === "idempotent" ? "pending" : "ambiguous";
          if (status === "ambiguous") ambiguous = true;
          const now = Date.now();
          const revision = this.requireResourceRevision(row.resourceId);
          this.mutations.mutate(
            {
              resourceId: row.resourceId,
              operation: "effect.recover",
              actor: authority?.actor ?? { type: "system" },
              expectedRevision: revision,
            },
            status === "pending" ? "effect.retry_ready" : "effect.ambiguous",
            () => {
              this.state.connection
                .prepare(
                  `UPDATE effects SET status = ?, updated_at = ?, settled_at = ?
                   WHERE effect_id = ? AND status = 'applying'`,
                )
                .run(status, now, status === "ambiguous" ? now : null, row.effectId);
              this.state.connection
                .prepare(
                  `UPDATE effect_attempts SET finished_at = ?, outcome = 'interrupted'
                   WHERE effect_id = ? AND attempt_number = ? AND finished_at IS NULL`,
                )
                .run(now, row.effectId, row.attemptCount);
            },
            { now, payload: { runId, recovery } },
          );
        }
        return ambiguous ? "ambiguous" : "safe";
      }),
    );
  }

  private beginEffectAttempt(
    run: RunRow,
    effectId: string,
    attemptNumber: number,
    authority: RunWriteAuthority | undefined,
  ): WorkflowEffectReservation {
    const now = Date.now();
    const row = this.state.connection
      .prepare("SELECT resource_id AS resourceId FROM effects WHERE effect_id = ?")
      .get(effectId);
    /* istanbul ignore if -- beginEffectAttempt is called only for a persisted effect */
    if (!isResourceIdRow(row)) throw new Error("Managed effect resource is missing");
    const revision = this.requireResourceRevision(row.resourceId);
    this.mutations.mutate(
      {
        resourceId: row.resourceId,
        operation: "effect.retry",
        actor: authority?.actor ?? { type: "system" },
        expectedRevision: revision,
      },
      "effect.retry_started",
      () => {
        this.state.connection
          .prepare(
            `UPDATE effects SET status = 'applying', attempt_count = ?, updated_at = ?,
                    settled_at = NULL, error_hash = NULL
             WHERE effect_id = ? AND status = 'pending'`,
          )
          .run(attemptNumber, now, effectId);
        this.insertEffectAttempt(effectId, attemptNumber, authority, now);
      },
      { now, payload: { runId: run.runId, attemptNumber } },
    );
    return { effectId, attemptNumber, disposition: "execute" };
  }

  private insertEffectAttempt(
    effectId: string,
    attemptNumber: number,
    authority: RunWriteAuthority | undefined,
    now: number,
  ): void {
    this.state.connection
      .prepare(
        `INSERT INTO effect_attempts(
           effect_id, attempt_number, owner_id, lease_generation, started_at
         ) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        effectId,
        attemptNumber,
        authority?.ownerId ?? "system",
        authority?.generation ?? 1,
        now,
      );
  }

  /** Reads the durable mapping of one run role sessionKey (HCO-110). */
  findCoAgentSession(runId: string, sessionKey: string): CoAgentSessionRecord | undefined {
    assertValidRunId(runId);
    const key = assertCoAgentSessionKey(sessionKey, "session key");
    const row = this.coAgentSessionRow(runId, key);
    return row === undefined ? undefined : this.coAgentSessionRecord(row);
  }

  /**
   * Creates or confirms the durable mapping of one run role sessionKey. A
   * claim-fenced write: a new row records one `co_agent_session` event and
   * revision, while an identical revisit writes nothing. Conflicting node,
   * session id, directory, or file are refused because rebinding would point a
   * later attempt at another node's or session's conversation.
   */
  ensureCoAgentSession(runId: string, request: CoAgentEnsureSessionRequest): CoAgentSessionRecord {
    assertValidRunId(runId);
    assertCoAgentText(request.attemptId, "co-agent attempt id");
    assertCoAgentText(request.nodeId, "co-agent node id");
    const sessionKey = assertCoAgentSessionKey(request.sessionKey, "session key");
    const parsed = normalizeSessionIdentity({
      sessionId: request.piSessionId,
      sessionDir: request.sessionDir,
      ...(request.piSessionFile === undefined ? {} : { sessionFile: request.piSessionFile }),
    });
    if (!parsed.ok) throw new Error(parsed.error);
    const identity = parsed.value;
    return this.state.transaction(() => {
      const attempt = this.requireNodeAttemptIdentity(request.attemptId);
      if (attempt.runId !== runId || attempt.nodeId !== request.nodeId) {
        throw new Error(
          `Co-agent attempt ${request.attemptId} does not belong to ${runId}/${request.nodeId}`,
        );
      }
      const existing = this.coAgentSessionRow(runId, sessionKey);
      if (existing !== undefined) {
        this.assertCoAgentSessionMatches(existing, {
          nodeId: request.nodeId,
          piSessionId: identity.sessionId,
          sessionDir: identity.sessionDir,
          ...(identity.sessionFile === undefined ? {} : { piSessionFile: identity.sessionFile }),
        });
        const nextFile = existing.piSessionFile ?? identity.sessionFile;
        if (existing.piSessionFile !== null || nextFile === undefined) {
          return this.coAgentSessionRecord(existing);
        }
        this.commitCoAgentTransition({
          runId,
          nodeId: request.nodeId,
          attemptId: request.attemptId,
          type: "co_agent_session",
          payload: {
            sessionKey,
            piSessionId: identity.sessionId,
            sessionDir: identity.sessionDir,
            piSessionFile: nextFile,
            updated: true,
          },
          apply: (now) => {
            this.state.connection
              .prepare(
                `UPDATE co_agent_sessions
                 SET pi_session_file = ?, updated_at = ?
                 WHERE run_id = ? AND session_key = ? AND pi_session_file IS NULL`,
              )
              .run(nextFile, now, runId, sessionKey);
          },
        });
        return this.requireCoAgentSession(runId, sessionKey);
      }
      this.commitCoAgentTransition({
        runId,
        nodeId: request.nodeId,
        attemptId: request.attemptId,
        type: "co_agent_session",
        payload: {
          sessionKey,
          piSessionId: identity.sessionId,
          sessionDir: identity.sessionDir,
          piSessionFile: identity.sessionFile ?? null,
        },
        apply: (now) => {
          this.state.connection
            .prepare(
              `INSERT INTO co_agent_sessions(
                 run_id, session_key, node_id, pi_session_id, pi_session_file, session_dir,
                 created_at, updated_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              runId,
              sessionKey,
              request.nodeId,
              identity.sessionId,
              identity.sessionFile ?? null,
              identity.sessionDir,
              now,
              now,
            );
        },
      });
      return this.requireCoAgentSession(runId, sessionKey);
    });
  }

  /**
   * Records the launch intent before the backend is asked to spawn. The row is the durable proof that
   * a worker may exist, so a resumed runner can adopt it instead of spawning a duplicate.
   */
  beginCoAgentLaunch(runId: string, request: CoAgentBeginLaunchRequest): CoAgentAttemptRecord {
    assertValidRunId(runId);
    assertCoAgentText(request.attemptId, "co-agent attempt id");
    assertCoAgentText(request.nodeId, "co-agent node id");
    assertCoAgentText(request.terminalName, "co-agent terminal name");
    assertCoAgentText(request.orchestratorKey, "co-agent orchestrator key");
    const sessionKey =
      request.sessionKey === undefined
        ? undefined
        : assertCoAgentSessionKey(request.sessionKey, "session key");
    if (request.sessionFile !== undefined && sessionKey === undefined) {
      throw new Error("Co-agent launch sessionFile requires a persistent sessionKey");
    }
    const session = this.coAgentSessionColumns(request);
    return this.state.transaction(() => {
      const attempt = this.requireNodeAttemptIdentity(request.attemptId);
      if (attempt.runId !== runId || attempt.nodeId !== request.nodeId) {
        throw new Error(
          `Co-agent attempt ${request.attemptId} does not belong to ${runId}/${request.nodeId}`,
        );
      }
      if (this.coAgentAttemptRow(request.attemptId) !== undefined) {
        throw new Error(`Co-agent attempt already recorded a launch: ${request.attemptId}`);
      }
      let sessionFile = null as string | null;
      if (sessionKey !== undefined) {
        const sessionRow = this.coAgentSessionRow(runId, sessionKey);
        if (sessionRow === undefined) {
          throw new Error(
            `Co-agent launch for attempt ${request.attemptId} requires the recorded persistent session row for run ${runId} sessionKey ${sessionKey}`,
          );
        }
        this.assertCoAgentSessionMatches(sessionRow, {
          nodeId: request.nodeId,
          piSessionId: session.sessionId ?? "",
          sessionDir: session.sessionDir ?? "",
          ...(request.sessionFile === undefined ? {} : { piSessionFile: request.sessionFile }),
        });
        if (request.sessionFile !== undefined && sessionRow.piSessionFile !== request.sessionFile) {
          throw new Error(
            `Co-agent session ${sessionKey} records Pi session file ${sessionRow.piSessionFile ?? "<none>"}; launch cannot use ${request.sessionFile}`,
          );
        }
        sessionFile = sessionRow.piSessionFile;
        const other = this.state.connection
          .prepare(
            `SELECT attempt_id AS attemptId FROM co_agent_attempts
             WHERE run_id = ? AND session_key = ? AND launch_status <> 'closed'
               AND attempt_id <> ? LIMIT 1`,
          )
          .get(runId, sessionKey, request.attemptId) as { attemptId?: unknown } | undefined;
        if (typeof other?.attemptId === "string") {
          throw new Error(
            `Co-agent session ${sessionKey} in run ${runId} already has an open attempt ${other.attemptId}; one active attempt per sessionKey is allowed`,
          );
        }
      }
      this.commitCoAgentTransition({
        runId,
        nodeId: request.nodeId,
        attemptId: request.attemptId,
        type: "co_agent_launch_requested",
        payload: {
          terminalName: request.terminalName,
          orchestratorKey: request.orchestratorKey,
          sessionId: session.sessionId,
          sessionDir: session.sessionDir,
          ...(sessionKey === undefined ? {} : { sessionKey }),
          ...(sessionFile === null ? {} : { sessionFile }),
        },
        apply: (now) => {
          this.state.connection
            .prepare(
              `INSERT INTO co_agent_attempts(
                 attempt_id, run_id, node_id, session_key, backend_id, terminal_name, inbox_key,
                 orchestrator_key, session_id, session_dir, session_file, launch_status,
                 error, spawned_at, updated_at
               ) VALUES (?, ?, ?, ?, NULL, ?, NULL, ?, ?, ?, ?, 'launching', NULL, NULL, ?)`,
            )
            .run(
              request.attemptId,
              runId,
              request.nodeId,
              sessionKey ?? null,
              request.terminalName,
              request.orchestratorKey,
              session.sessionId,
              session.sessionDir,
              sessionFile,
              now,
            );
        },
      });
      return this.requireCoAgentAttempt(request.attemptId);
    });
  }

  /** Records the backend identity returned by the spawn call. */
  completeCoAgentLaunch(
    runId: string,
    request: CoAgentCompleteLaunchRequest,
  ): CoAgentAttemptRecord {
    assertCoAgentText(request.backendId, "co-agent backend id");
    assertCoAgentText(request.terminalName, "co-agent terminal name");
    if (request.inboxKey !== undefined) assertCoAgentText(request.inboxKey, "co-agent inbox key");
    return this.state.transaction(() => {
      const current = this.requireCoAgentAttemptInRun(runId, request.attemptId);
      const relaunch = request.relaunch === true;
      // Only a vanished recorded identity may be relaunched, and only when the
      // caller says so: recovery marks the row ambiguous first, and a plain
      // launch can never overwrite a recorded worker by accident.
      if (current.launchStatus === "ambiguous" && !relaunch) {
        throw new Error(
          `Co-agent attempt is ambiguous; a relaunch must be requested explicitly: ${request.attemptId}`,
        );
      }
      if (current.launchStatus === "launching" && relaunch) {
        throw new Error(
          `Co-agent attempt has no vanished identity to relaunch: ${request.attemptId}`,
        );
      }
      if (current.launchStatus !== "launching" && current.launchStatus !== "ambiguous") {
        throw new Error(
          `Co-agent launch cannot complete from ${current.launchStatus}: ${request.attemptId}`,
        );
      }
      this.commitCoAgentTransition({
        runId: current.runId,
        nodeId: current.nodeId,
        attemptId: request.attemptId,
        type: "co_agent_launched",
        payload: {
          adopted: false,
          backendId: request.backendId,
          terminalName: request.terminalName,
          inboxKey: request.inboxKey ?? null,
          ...(relaunch ? { relaunched: true } : {}),
        },
        apply: (now) => {
          this.state.connection
            .prepare(
              `UPDATE co_agent_attempts
               SET backend_id = ?, terminal_name = ?, inbox_key = ?, launch_status = 'launched',
                   error = NULL, spawned_at = ?, updated_at = ?
               WHERE attempt_id = ? AND launch_status IN ('launching', 'ambiguous')`,
            )
            .run(
              request.backendId,
              request.terminalName,
              request.inboxKey ?? null,
              now,
              now,
              request.attemptId,
            );
        },
      });
      return this.requireCoAgentAttempt(request.attemptId);
    });
  }

  /**
   * Records the child Pi session identity a worker reported (HCO-99).
   *
   * One attempt owns one child session id and one session directory: a report
   * that names a different id or directory is refused, because rebinding them
   * would point a later resume at another attempt's conversation. Repeating the
   * same report writes nothing. The reported session file must stay inside the
   * recorded directory, so only sessions this workflow owns are ever stored.
   * A report that omits the file keeps the one already recorded.
   */
  recordCoAgentSessionIdentity(
    runId: string,
    request: CoAgentSessionIdentityRequest,
  ): CoAgentAttemptRecord {
    const parsed = normalizeSessionIdentity(request);
    if (!parsed.ok) throw new Error(parsed.error);
    const identity = parsed.value;
    return this.state.transaction(() => {
      const current = this.requireCoAgentAttemptInRun(runId, request.attemptId);
      if (current.launchStatus === "closed") {
        throw new Error(`Co-agent attempt is closed: ${request.attemptId}`);
      }
      if (current.sessionId !== undefined && current.sessionId !== identity.sessionId) {
        throw new Error(
          `Co-agent attempt ${request.attemptId} already records child session ${current.sessionId}; one attempt owns one session id, so ${identity.sessionId} was not recorded`,
        );
      }
      if (current.sessionDir !== undefined && current.sessionDir !== identity.sessionDir) {
        throw new Error(
          `Co-agent attempt ${request.attemptId} already records child session directory ${current.sessionDir}; one attempt owns one session directory, so ${identity.sessionDir} was not recorded`,
        );
      }
      if (
        current.sessionKey !== undefined &&
        identity.sessionFile !== undefined &&
        current.sessionFile !== undefined &&
        current.sessionFile !== identity.sessionFile
      ) {
        throw new Error(
          `Co-agent attempt ${request.attemptId} already records Pi session file ${current.sessionFile}; ${identity.sessionFile} cannot rebind the persistent session`,
        );
      }
      const sessionFile = identity.sessionFile ?? current.sessionFile;
      let persistentRow: CoAgentSessionRow | undefined;
      if (current.sessionKey !== undefined) {
        persistentRow = this.coAgentSessionRow(runId, current.sessionKey);
        if (persistentRow === undefined) {
          throw new Error(
            `Co-agent attempt ${request.attemptId} names persistent session ${current.sessionKey} but no co-agent session row exists for run ${runId}`,
          );
        }
        this.assertCoAgentSessionMatches(persistentRow, {
          nodeId: current.nodeId,
          piSessionId: identity.sessionId,
          sessionDir: identity.sessionDir,
          ...(identity.sessionFile === undefined ? {} : { piSessionFile: identity.sessionFile }),
        });
        if (
          identity.sessionFile !== undefined &&
          persistentRow.piSessionFile !== null &&
          persistentRow.piSessionFile !== identity.sessionFile
        ) {
          throw new Error(
            `Co-agent persistent session ${current.sessionKey} already records Pi session file ${persistentRow.piSessionFile}; ${identity.sessionFile} cannot rebind it`,
          );
        }
      }
      const persistentFileChange =
        persistentRow !== undefined &&
        persistentRow.piSessionFile === null &&
        sessionFile !== undefined;
      if (
        current.sessionId === identity.sessionId &&
        current.sessionDir === identity.sessionDir &&
        current.sessionFile === sessionFile &&
        !persistentFileChange
      ) {
        return current;
      }
      this.commitCoAgentTransition({
        runId: current.runId,
        nodeId: current.nodeId,
        attemptId: request.attemptId,
        type: "co_agent_session",
        payload: {
          sessionId: identity.sessionId,
          sessionDir: identity.sessionDir,
          sessionFile: sessionFile ?? null,
          ...(current.sessionKey === undefined ? {} : { sessionKey: current.sessionKey }),
        },
        apply: (now) => {
          this.state.connection
            .prepare(
              `UPDATE co_agent_attempts
               SET session_id = ?, session_dir = ?, session_file = ?, updated_at = ?
               WHERE attempt_id = ? AND launch_status <> 'closed'`,
            )
            .run(
              identity.sessionId,
              identity.sessionDir,
              sessionFile ?? null,
              now,
              request.attemptId,
            );
          if (current.sessionKey !== undefined && sessionFile !== undefined) {
            this.state.connection
              .prepare(
                `UPDATE co_agent_sessions
                 SET pi_session_file = ?, updated_at = ?
                 WHERE run_id = ? AND session_key = ? AND pi_session_file IS NULL`,
              )
              .run(sessionFile, now, runId, current.sessionKey);
          }
        },
      });
      return this.requireCoAgentAttempt(request.attemptId);
    });
  }

  /**
   * Import a worker's spooled child conversation into its child segment
   * (HCO-100). Runs under the same session write authority as origin recording;
   * the spool path is derived only from the recorded attempt identity. Valid
   * batches import before any capture failure is finalized, and capture failure
   * is recorded on the segment without touching run status.
   */
  async importCoAgentSession(
    runId: string,
    request: CoAgentSessionImportRequest,
  ): Promise<CoAgentSessionImportResult> {
    assertValidRunId(runId);
    assertCoAgentText(request.attemptId, "co-agent import attempt id");
    assertCoAgentText(request.segmentKey, "co-agent import segment key");
    const ref = decodeSessionSegmentKey(request.segmentKey);
    if (ref.kind !== "child" && ref.kind !== "childSession") {
      throw new Error(
        `Co-agent session import requires a child segment key, got ${JSON.stringify(request.segmentKey)}`,
      );
    }
    if (ref.kind === "child" && ref.attemptId !== request.attemptId) {
      throw new Error(
        `Co-agent session segment ${request.segmentKey} does not belong to attempt ${request.attemptId}`,
      );
    }
    return await this.withRunLock(runId, async () => {
      const attempt = this.requireCoAgentAttemptInRun(runId, request.attemptId);
      if (attempt.sessionId === undefined || attempt.sessionDir === undefined) {
        throw new Error(
          `Co-agent attempt ${request.attemptId} has no recorded child Pi session identity`,
        );
      }
      if (attempt.sessionKey !== undefined) {
        if (ref.kind !== "childSession" || ref.sessionKey !== attempt.sessionKey) {
          throw new Error(
            `Co-agent persistent attempt ${request.attemptId} requires segment ${`child-session:${attempt.sessionKey}`}, got ${JSON.stringify(request.segmentKey)}`,
          );
        }
      } else if (ref.kind !== "child") {
        throw new Error(
          `Co-agent session segment ${request.segmentKey} does not belong to attempt ${request.attemptId}; a non-persistent attempt requires child:${request.attemptId}`,
        );
      }
      const nodeId = this.nodeIdForAttempt(runId, request.attemptId);
      const spool = readCoAgentCaptureSpoolFile(
        coAgentSessionSpoolFile({
          sessionId: attempt.sessionId,
          sessionDir: attempt.sessionDir,
        }),
      );
      const imported = this.state.transaction(() => {
        this.assertSessionWriteAuthority(runId);
        const segment = this.ensureSegment(runId, request.segmentKey);
        if (!this.coAgentImportSegmentMatches(segment, attempt, nodeId, request.segmentKey)) {
          throw new Error(
            `Co-agent session segment ${request.segmentKey} does not match attempt ${request.attemptId}`,
          );
        }
        return this.applyCoAgentCaptureBatches({
          runId,
          segment,
          nodeId,
          attemptId: request.attemptId,
          batches: spool.batches,
        });
      });
      await this.writeSessionCapture(
        runId,
        {
          schema: SESSION_CAPTURE_SCHEMA,
          eventSchema: SESSION_EVENT_SCHEMA,
          status: spool.ok ? "complete" : "failed",
          eventCount: imported.eventCount,
          entryCount: imported.entryCount,
          lastEventSeq: imported.eventCount,
          ...(spool.ok ? {} : { failure: spool.failure }),
        },
        request.segmentKey,
      );
      const finalRow = this.segmentRow(segmentIdFor(runId, request.segmentKey));
      const capture =
        finalRow === undefined
          ? {
              schema: SESSION_CAPTURE_SCHEMA,
              eventSchema: SESSION_EVENT_SCHEMA,
              status: spool.ok ? ("complete" as const) : ("failed" as const),
              eventCount: imported.eventCount,
              entryCount: imported.entryCount,
              lastEventSeq: imported.eventCount,
              ...(spool.ok ? {} : { failure: spool.failure }),
            }
          : this.captureFromSegmentRow(finalRow);
      return {
        attemptId: request.attemptId,
        segmentKey: request.segmentKey,
        status: capture.status === "failed" ? "failed" : "complete",
        importedEntries: imported.importedEntries,
        importedEvents: imported.importedEvents,
        entryCount: capture.entryCount,
        eventCount: capture.eventCount,
        ...(capture.failure === undefined ? {} : { failure: capture.failure }),
      };
    });
  }

  private nodeIdForAttempt(runId: string, attemptId: string): string {
    const row = this.state.connection
      .prepare("SELECT node_id AS nodeId FROM node_attempts WHERE attempt_id = ? AND run_id = ?")
      .get(attemptId, runId);
    if (!isRecord(row) || typeof row.nodeId !== "string") {
      throw new Error(
        `Co-agent attempt ${attemptId} does not name a node attempt of workflow run ${runId}`,
      );
    }
    return row.nodeId;
  }

  private coAgentImportSegmentMatches(
    segment: SegmentRow,
    attempt: CoAgentAttemptRecord,
    nodeId: string,
    segmentKey: string,
  ): boolean {
    if (segment.kind !== "child" || segment.nodeId !== nodeId) return false;
    if (attempt.sessionKey !== undefined) {
      return (
        segment.attemptId === null &&
        segment.sessionId === attempt.sessionId &&
        segment.captureKey === `child-session:${attempt.sessionKey}` &&
        segmentKey === `child-session:${attempt.sessionKey}`
      );
    }
    return (
      segment.attemptId === attempt.attemptId &&
      segment.sessionId === attempt.sessionId &&
      segment.captureKey === `child:${attempt.attemptId}`
    );
  }

  private applyCoAgentCaptureBatches(input: {
    runId: string;
    segment: SegmentRow;
    nodeId: string;
    attemptId: string;
    batches: CoAgentCaptureBatch[];
  }): {
    importedEntries: number;
    importedEvents: number;
    entryCount: number;
    eventCount: number;
  } {
    const incomingEntries = input.batches.flatMap((batch) => batch.entries);
    const incomingEvents = input.batches.flatMap((batch) => batch.events);
    const existingEntries = this.captureEntryRows(input.segment.segmentId);
    const existingEvents = this.captureEventRows(input.segment.segmentId);
    const entries = this.importCaptureEntries({
      runId: input.runId,
      segment: input.segment,
      nodeId: input.nodeId,
      attemptId: input.attemptId,
      existing: existingEntries,
      incoming: incomingEntries,
    });
    const events = this.importCaptureEvents({
      runId: input.runId,
      segment: input.segment,
      nodeId: input.nodeId,
      attemptId: input.attemptId,
      existing: existingEvents,
      incoming: incomingEvents,
    });
    this.state.connection
      .prepare("UPDATE session_segments SET entry_count = ?, event_count = ? WHERE segment_id = ?")
      .run(entries.entryCount, events.eventCount, input.segment.segmentId);
    this.linkCoAgentAttemptEntries({
      segment: input.segment,
      nodeId: input.nodeId,
      attemptId: input.attemptId,
    });
    return {
      importedEntries: entries.imported,
      importedEvents: events.imported,
      entryCount: entries.entryCount,
      eventCount: events.eventCount,
    };
  }

  private captureEntryRows(segmentId: string): CaptureEntryRow[] {
    const rows = this.state.connection
      .prepare(
        `SELECT entry_seq AS entrySeq, entry_id AS entryId, entry_hash AS entryHash
         FROM session_entries WHERE segment_id = ? ORDER BY entry_seq`,
      )
      .all(segmentId);
    return rows.filter(
      (row): row is CaptureEntryRow =>
        isRecord(row) &&
        typeof row.entrySeq === "number" &&
        typeof row.entryId === "string" &&
        Buffer.isBuffer(row.entryHash),
    );
  }

  private captureEventRows(segmentId: string): CaptureEventRow[] {
    const rows = this.state.connection
      .prepare(
        `SELECT event_seq AS eventSeq, event_type AS eventType, payload_hash AS payloadHash
         FROM session_events WHERE segment_id = ? ORDER BY event_seq`,
      )
      .all(segmentId);
    return rows.filter(
      (row): row is CaptureEventRow =>
        isRecord(row) &&
        typeof row.eventSeq === "number" &&
        typeof row.eventType === "string" &&
        Buffer.isBuffer(row.payloadHash),
    );
  }

  private importCaptureEntries(input: {
    runId: string;
    segment: SegmentRow;
    nodeId: string;
    attemptId: string;
    existing: CaptureEntryRow[];
    incoming: CoAgentCaptureEntry[];
  }): { imported: number; entryCount: number } {
    let nextSeq = (input.existing.at(-1)?.entrySeq ?? 0) + 1;
    let runSeq = this.nextSessionRunSequence("session_entries", input.runId);
    let imported = 0;
    for (const item of input.incoming) {
      const at = Date.parse(item.at);
      const entryHash = this.state.putJson(item.entry, at);
      const entryId = item.entry.id as string;
      if (item.seq < nextSeq) {
        const existing = input.existing[item.seq - 1];
        if (
          existing === undefined ||
          existing.entrySeq !== item.seq ||
          existing.entryId !== entryId ||
          !existing.entryHash.equals(entryHash)
        ) {
          throw new Error(
            `Co-agent capture replay conflicts with imported entry ${item.seq} in ${input.segment.segmentId}`,
          );
        }
        continue;
      }
      if (item.seq !== nextSeq) {
        throw new Error(
          `Co-agent capture entry sequence gap: expected ${nextSeq}, got ${item.seq}`,
        );
      }
      this.state.connection
        .prepare(
          `INSERT INTO session_entries(
             segment_id, run_id, entry_seq, run_seq, entry_id, entry_hash,
             owner_kind, owner_node_id, owner_attempt_id, recorded_at
           ) VALUES (?, ?, ?, ?, ?, ?, 'step', ?, ?, ?)`,
        )
        .run(
          input.segment.segmentId,
          input.runId,
          item.seq,
          runSeq,
          entryId,
          entryHash,
          input.nodeId,
          input.attemptId,
          at,
        );
      nextSeq += 1;
      runSeq += 1;
      imported += 1;
    }
    return { imported, entryCount: nextSeq - 1 };
  }

  private importCaptureEvents(input: {
    runId: string;
    segment: SegmentRow;
    nodeId: string;
    attemptId: string;
    existing: CaptureEventRow[];
    incoming: CoAgentCaptureEvent[];
  }): { imported: number; eventCount: number } {
    let nextSeq = (input.existing.at(-1)?.eventSeq ?? 0) + 1;
    let runSeq = this.nextSessionRunSequence("session_events", input.runId);
    let imported = 0;
    for (const item of input.incoming) {
      const at = Date.parse(item.at);
      const payloadHash = this.state.putJson(item.payload, at);
      if (item.seq < nextSeq) {
        const existing = input.existing[item.seq - 1];
        if (
          existing === undefined ||
          existing.eventSeq !== item.seq ||
          existing.eventType !== item.type ||
          !existing.payloadHash.equals(payloadHash)
        ) {
          throw new Error(
            `Co-agent capture replay conflicts with imported event ${item.seq} in ${input.segment.segmentId}`,
          );
        }
        continue;
      }
      if (item.seq !== nextSeq) {
        throw new Error(
          `Co-agent capture event sequence gap: expected ${nextSeq}, got ${item.seq}`,
        );
      }
      this.state.connection
        .prepare(
          `INSERT INTO session_events(
             segment_id, run_id, event_seq, run_seq, event_type,
             owner_kind, owner_node_id, owner_attempt_id,
             turn_id, message_id, tool_call_id, payload_hash, recorded_at
           ) VALUES (?, ?, ?, ?, ?, 'step', ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.segment.segmentId,
          input.runId,
          item.seq,
          runSeq,
          item.type,
          input.nodeId,
          input.attemptId,
          item.turnId ?? null,
          item.messageId ?? null,
          item.toolCallId ?? null,
          payloadHash,
          at,
        );
      nextSeq += 1;
      runSeq += 1;
      imported += 1;
    }
    return { imported, eventCount: nextSeq - 1 };
  }

  private nextSessionRunSequence(
    table: "session_entries" | "session_events",
    runId: string,
  ): number {
    const row = this.state.connection
      .prepare(`SELECT COALESCE(MAX(run_seq), 0) + 1 AS count FROM ${table} WHERE run_id = ?`)
      .get(runId);
    if (!isCountRow(row)) throw new Error(`Workflow ${table} sequence is unavailable`);
    return row.count;
  }

  private linkCoAgentAttemptEntries(input: {
    segment: SegmentRow;
    nodeId: string;
    attemptId: string;
  }): void {
    const rows = this.state.connection
      .prepare(
        `SELECT entry_id AS entryId, entry_hash AS entryHash
         FROM session_entries
         WHERE segment_id = ? AND owner_kind = 'step'
           AND owner_node_id = ? AND owner_attempt_id = ?
         ORDER BY entry_seq`,
      )
      .all(input.segment.segmentId, input.nodeId, input.attemptId);
    const entries: CoAgentCaptureLinkEntry[] = rows.flatMap((row) => {
      if (!isRecord(row) || typeof row.entryId !== "string" || !Buffer.isBuffer(row.entryHash)) {
        return [];
      }
      const entry = this.state.readJson(row.entryHash);
      return isRecord(entry) ? [{ entryId: row.entryId, entry }] : [];
    });
    const links = deriveCoAgentAttemptEntryLinks(entries);
    const insert = this.state.connection.prepare(
      `INSERT INTO attempt_entries(attempt_id, role, segment_id, entry_id)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(attempt_id, role) DO NOTHING`,
    );
    for (const role of ["first", "last", "prompt", "response"] as const) {
      const entryId = links[role];
      if (entryId !== undefined) {
        insert.run(input.attemptId, role, input.segment.segmentId, entryId);
      }
    }
  }

  /** Records that an existing worker was adopted instead of spawned again. */
  markCoAgentAdopted(runId: string, request: CoAgentAdoptRequest): CoAgentAttemptRecord {
    if (request.backendId !== undefined)
      assertCoAgentText(request.backendId, "co-agent backend id");
    if (request.terminalName !== undefined) {
      assertCoAgentText(request.terminalName, "co-agent terminal name");
    }
    if (request.inboxKey !== undefined) assertCoAgentText(request.inboxKey, "co-agent inbox key");
    return this.state.transaction(() => {
      const current = this.requireCoAgentAttemptInRun(runId, request.attemptId);
      const backendId = request.backendId ?? current.backendId;
      if (backendId === undefined) {
        throw new Error(`Co-agent adoption requires a backend id: ${request.attemptId}`);
      }
      const terminalName = request.terminalName ?? current.terminalName;
      const inboxKey = request.inboxKey ?? current.inboxKey;
      if (current.launchStatus === "closed") {
        throw new Error(`Co-agent attempt is closed: ${request.attemptId}`);
      }
      if (
        current.launchStatus === "adopted" &&
        current.backendId === backendId &&
        current.terminalName === terminalName &&
        current.inboxKey === inboxKey
      ) {
        return current;
      }
      this.commitCoAgentTransition({
        runId: current.runId,
        nodeId: current.nodeId,
        attemptId: request.attemptId,
        type: "co_agent_launched",
        payload: { adopted: true, backendId, terminalName, inboxKey: inboxKey ?? null },
        apply: (now) => {
          this.state.connection
            .prepare(
              `UPDATE co_agent_attempts
               SET backend_id = ?, terminal_name = ?, inbox_key = ?, launch_status = 'adopted',
                   error = NULL, updated_at = ?
               WHERE attempt_id = ? AND launch_status <> 'closed'`,
            )
            .run(backendId, terminalName, inboxKey ?? null, now, request.attemptId);
        },
      });
      return this.requireCoAgentAttempt(request.attemptId);
    });
  }

  /**
   * Records that an ambiguous launch outcome was observed, for example when the backend cannot say
   * whether a spawn happened. The error must explain the ambiguity and recovery policy lives with
   * the caller.
   */
  markCoAgentAmbiguous(runId: string, request: CoAgentAmbiguousRequest): CoAgentAttemptRecord {
    assertCoAgentText(request.error, "co-agent error");
    return this.state.transaction(() => {
      const current = this.requireCoAgentAttemptInRun(runId, request.attemptId);
      if (current.launchStatus === "closed") {
        throw new Error(`Co-agent attempt is closed: ${request.attemptId}`);
      }
      if (current.launchStatus === "ambiguous" && current.error === request.error) return current;
      this.commitCoAgentTransition({
        runId: current.runId,
        nodeId: current.nodeId,
        attemptId: request.attemptId,
        type: "co_agent_ambiguous",
        payload: { launchStatus: current.launchStatus, error: request.error },
        apply: (now) => {
          this.state.connection
            .prepare(
              `UPDATE co_agent_attempts
               SET launch_status = 'ambiguous', error = ?, updated_at = ?
               WHERE attempt_id = ? AND launch_status <> 'closed'`,
            )
            .run(request.error, now, request.attemptId);
        },
      });
      return this.requireCoAgentAttempt(request.attemptId);
    });
  }

  /**
   * Records the first accepted terminal report. A redelivered or later report writes nothing: the
   * first accepted report wins and the call returns it with `accepted: false`. A report that arrives
   * after the attempt closed settles as `closed` instead of throwing, because the runner drains it
   * from a durable inbox and must be able to ack it. An `ambiguous` attempt still accepts the report:
   * the report is evidence the worker exists, and the caller decides what that means for recovery.
   */
  recordCoAgentReport(runId: string, request: CoAgentReportRequest): CoAgentReportResult {
    assertCoAgentReportId(request.reportId);
    assertCoAgentReportState(request.state);
    assertCoAgentReportMessage(request.message);
    if (request.data !== undefined) assertCoAgentReportData(request.data);
    const payload = {
      reportId: request.reportId,
      state: request.state,
      message: request.message,
      ...(request.data === undefined ? {} : { data: request.data }),
    };
    return this.state.transaction(() => {
      const current = this.requireCoAgentAttemptInRun(runId, request.attemptId);
      if (current.report !== undefined) {
        return { accepted: false, reason: "duplicate", report: current.report } as const;
      }
      if (current.launchStatus === "closed") {
        return { accepted: false, reason: "closed" } as const;
      }
      this.commitCoAgentTransition({
        runId: current.runId,
        nodeId: current.nodeId,
        attemptId: request.attemptId,
        type: "co_agent_report",
        payload,
        apply: (now) => {
          const payloadHash = this.state.putJson(payload, now);
          const update = this.state.connection
            .prepare(
              `UPDATE co_agent_attempts
               SET report_id = ?, report_state = ?, report_payload_hash = ?, reported_at = ?,
                   updated_at = ?
               WHERE attempt_id = ? AND report_id IS NULL`,
            )
            .run(request.reportId, request.state, payloadHash, now, now, request.attemptId);
          /* istanbul ignore if -- the transaction already read report_id as NULL */
          if (update.changes !== 1) throw new Error("Co-agent report changed during its write");
        },
      });
      const recorded = this.requireCoAgentAttempt(request.attemptId);
      /* istanbul ignore if -- the transition above accepted this report */
      if (recorded.report === undefined) throw new Error("Co-agent report did not commit");
      return { accepted: true, report: recorded.report } as const;
    });
  }

  /**
   * Records one bounded missing-report reminder for a live worker. The stored reminder count is
   * authoritative, so two runners cannot both record the same reminder number.
   */
  recordCoAgentReportReminder(
    runId: string,
    request: CoAgentReportReminderRequest,
  ): CoAgentAttemptRecord {
    assertCoAgentText(request.message, "co-agent reminder message");
    if (!Number.isInteger(request.reminderNumber) || request.reminderNumber <= 0) {
      throw new Error("Co-agent reminder number must be a positive integer");
    }
    return this.state.transaction(() => {
      const current = this.requireCoAgentAttemptInRun(runId, request.attemptId);
      if (current.launchStatus === "closed") {
        throw new Error(`Co-agent attempt is closed: ${request.attemptId}`);
      }
      if (request.reminderNumber !== current.reminderCount + 1) {
        throw new Error(
          `Co-agent reminder ${request.reminderNumber} does not follow ${current.reminderCount}`,
        );
      }
      this.commitCoAgentTransition({
        runId: current.runId,
        nodeId: current.nodeId,
        attemptId: request.attemptId,
        type: "co_agent_report_reminder",
        payload: { reminderNumber: request.reminderNumber, message: request.message },
        apply: (now) => {
          const update = this.state.connection
            .prepare(
              `UPDATE co_agent_attempts
               SET reminder_count = reminder_count + 1, last_reminder_at = ?, updated_at = ?
               WHERE attempt_id = ? AND launch_status <> 'closed' AND reminder_count = ?`,
            )
            .run(now, now, request.attemptId, current.reminderCount);
          /* istanbul ignore if -- the transaction already read this reminder count */
          if (update.changes !== 1) throw new Error("Co-agent reminder count changed");
        },
      });
      return this.requireCoAgentAttempt(request.attemptId);
    });
  }

  /** Marks the attempt closed and records why. Closing twice is a no-op. */
  closeCoAgentAttempt(runId: string, request: CoAgentCloseRequest): CoAgentAttemptRecord {
    return this.closeCoAgentAttemptWithAuthority(runId, request, "claim");
  }

  /**
   * Terminal-run cleanup close: allowed under a live cleanup claim or on a
   * terminal run whose lease is no longer live. Reuses the same close write
   * and event as every other close path so replay stays idempotent.
   */
  closeCoAgentAttemptAtTerminalCleanup(
    runId: string,
    request: CoAgentCloseRequest,
  ): CoAgentAttemptRecord {
    this.synchronizeRevision(runId);
    return this.closeCoAgentAttemptWithAuthority(runId, request, "terminalCleanup");
  }

  private closeCoAgentAttemptWithAuthority(
    runId: string,
    request: CoAgentCloseRequest,
    authority: "claim" | "operator" | "terminalCleanup",
  ): CoAgentAttemptRecord {
    if (request.error !== undefined) assertCoAgentText(request.error, "co-agent error");
    return this.state.transaction(() => {
      const current = this.requireCoAgentAttemptInRun(runId, request.attemptId);
      if (current.launchStatus === "closed") return current;
      this.commitCoAgentTransition({
        runId: current.runId,
        nodeId: current.nodeId,
        attemptId: request.attemptId,
        type: "co_agent_closed",
        payload: {
          launchStatus: current.launchStatus,
          error: request.error ?? null,
          ...(authority === "operator" ? { operator: true } : {}),
        },
        authority,
        apply: (now) => {
          this.state.connection
            .prepare(
              `UPDATE co_agent_attempts
               SET launch_status = 'closed', error = ?, updated_at = ?
               WHERE attempt_id = ? AND launch_status <> 'closed'`,
            )
            .run(request.error ?? current.error, now, request.attemptId);
        },
      });
      return this.requireCoAgentAttempt(request.attemptId);
    });
  }

  /**
   * Operator close (HCO-80): mark an attempt row closed so it stops blocking
   * the run's participant inbox. This is the one write an operator may make
   * without a run claim, so it refuses a claimed run instead of overriding it,
   * and it never touches a worker. A terminal run or an `ambiguous` row is the
   * operator's case; the caller applies that policy from the receipt module and
   * the store only enforces the claim and the row guards.
   */
  closeCoAgentAttemptAsOperator(runId: string, request: CoAgentCloseRequest): CoAgentAttemptRecord {
    return this.closeCoAgentAttemptWithAuthority(runId, request, "operator");
  }

  /**
   * Operator adopt (HCO-95): bind one proven live worker to one attempt row.
   *
   * The store is the last authority: it refuses a live run claim, a row that
   * already accepted a report, a second backend id on the same row, a name that
   * does not carry this attempt's identity, and a worker another attempt already
   * records. It derives the inbox key from the observed terminal, or keeps the
   * key the row already records for this backend id: a worker resolves its inbox
   * key once, from the name it was spawned under, so a rename must not move the
   * mailbox the live worker drains. The backend probe happens in the operator
   * client, never here, so a caller cannot make the server spawn, kill, or
   * message a worker.
   */
  adoptCoAgentAttemptAsOperator(
    runId: string,
    request: CoAgentOperatorAdoptRequest,
  ): CoAgentOperatorAdoptResult {
    assertCoAgentText(request.backendId, "co-agent backend id");
    assertCoAgentText(request.terminalName, "co-agent terminal name");
    assertCoAgentText(request.observedAt, "co-agent observation time");
    return this.state.transaction(() => {
      const current = this.requireCoAgentAttemptInRun(runId, request.attemptId);
      if (current.report !== undefined) {
        throw new Error(
          `Co-agent attempt ${current.attemptId} already holds an accepted report; there is no worker to adopt`,
        );
      }
      if (
        !coAgentTerminalMatchesAttempt(
          {
            runId,
            nodeId: current.nodeId,
            attemptId: current.attemptId,
            terminalName: current.terminalName,
          },
          request.terminalName,
        )
      ) {
        throw new Error(
          `Co-agent terminal ${request.terminalName} does not match attempt ${current.attemptId} (stored terminal ${current.terminalName})`,
        );
      }
      const other = this.state.connection
        .prepare(
          "SELECT attempt_id AS attemptId FROM co_agent_attempts WHERE backend_id = ? AND attempt_id <> ? LIMIT 1",
        )
        .get(request.backendId, current.attemptId) as { attemptId?: unknown } | undefined;
      if (typeof other?.attemptId === "string") {
        throw new Error(
          `Co-agent backend ${request.backendId} is already recorded by attempt ${other.attemptId}; cross-attempt adoption is refused`,
        );
      }
      if (current.backendId !== undefined && current.backendId !== request.backendId) {
        throw new Error(
          `Co-agent attempt ${current.attemptId} already records worker ${current.backendId} (launch status ${current.launchStatus}); it cannot adopt ${request.backendId} as a second identity`,
        );
      }
      // A confirmed runtime spawn is never relabelled as an operator adoption:
      // the row already names this worker, so the call is a reported no-op.
      if (
        current.backendId === request.backendId &&
        (current.launchStatus === "launched" || current.launchStatus === "adopted")
      ) {
        return { attempt: current, wrote: false };
      }
      const inboxKey = coAgentAdoptedInboxKey({
        backendId: request.backendId,
        terminalName: request.terminalName,
        recordedBackendId: current.backendId ?? null,
        recordedInboxKey: current.inboxKey ?? null,
      });
      this.commitCoAgentTransition({
        runId,
        nodeId: current.nodeId,
        attemptId: current.attemptId,
        type: "co_agent_operator_adopted",
        payload: {
          previousLaunchStatus: current.launchStatus,
          previousBackendId: current.backendId ?? null,
          previousTerminalName: current.terminalName,
          previousInboxKey: current.inboxKey ?? null,
          previousError: current.error ?? null,
          backendId: request.backendId,
          terminalName: request.terminalName,
          inboxKey,
          terminalState: "live",
          observedAt: request.observedAt,
          operator: true,
        },
        authority: "operator",
        apply: (now) => {
          this.state.connection
            .prepare(
              `UPDATE co_agent_attempts
               SET backend_id = ?, terminal_name = ?, inbox_key = ?, launch_status = 'adopted',
                   error = NULL, spawned_at = COALESCE(spawned_at, ?), updated_at = ?
               WHERE attempt_id = ?`,
            )
            .run(request.backendId, request.terminalName, inboxKey, now, now, request.attemptId);
        },
      });
      return { attempt: this.requireCoAgentAttempt(request.attemptId), wrote: true };
    });
  }

  /**
   * Operator retry (HCO-95): settle a proved-dead attempt so the next resume of
   * the node creates a fresh attempt. The write is one `closed` row plus a
   * `co_agent_operator_retried` event carrying the operator's transport proof.
   * A live, unknown, or confirmed worker is refused by the caller's rule and
   * re-checked here against the recorded identity, and a proof observed before
   * the row's last transition is refused so a replayed probe cannot settle it.
   * The row's previous error stays in the event even when the operator supplies
   * their own reason, exactly like an operator close.
   */
  retryCoAgentAttemptAsOperator(
    runId: string,
    request: CoAgentOperatorRetryRequest,
  ): CoAgentAttemptRecord {
    if (request.error !== undefined) assertCoAgentText(request.error, "co-agent error");
    return this.state.transaction(() => {
      const current = this.requireCoAgentAttemptInRun(runId, request.attemptId);
      if (current.launchStatus === "closed") return current;
      if (current.report !== undefined) {
        throw new Error(
          `Co-agent attempt ${current.attemptId} already holds an accepted report; retry only settles a dead attempt`,
        );
      }
      if (current.launchStatus !== "launching" && current.launchStatus !== "ambiguous") {
        throw new Error(
          `Co-agent attempt ${current.attemptId} records a confirmed worker (launch status ${current.launchStatus}); inspect or close that worker first`,
        );
      }
      if (coAgentProofIsStale(request.workerProof.observedAt, current.updatedAt)) {
        throw new Error(
          `Co-agent attempt ${current.attemptId} cannot be settled by a worker proof observed at ` +
            `${request.workerProof.observedAt}: the row was last recorded at ${new Date(current.updatedAt).toISOString()}, ` +
            `so that proof is stale or replayed; collect the evidence again`,
        );
      }
      const error = request.error ?? current.error ?? null;
      this.commitCoAgentTransition({
        runId: current.runId,
        nodeId: current.nodeId,
        attemptId: request.attemptId,
        type: "co_agent_operator_retried",
        payload: {
          launchStatus: current.launchStatus,
          error,
          previousError: current.error ?? null,
          backendId: current.backendId ?? null,
          workerProof: request.workerProof,
          operator: true,
        },
        authority: "operator",
        apply: (now) => {
          this.state.connection
            .prepare(
              `UPDATE co_agent_attempts
               SET launch_status = 'closed', error = ?, updated_at = ?
               WHERE attempt_id = ? AND launch_status <> 'closed'`,
            )
            .run(error, now, request.attemptId);
        },
      });
      return this.requireCoAgentAttempt(request.attemptId);
    });
  }

  /**
   * Operator list (HCO-80): every attempt row of a run, newest attempt first, so
   * a retained, ambiguous, or closed attempt is visible without SQL. `openOnly`
   * drops closed rows and answers the question the terminal-run cleanup asks.
   */
  listCoAgentAttempts(runId: string, options: { openOnly?: boolean } = {}): CoAgentAttemptRecord[] {
    const rows = this.state.connection
      .prepare(
        `${CO_AGENT_ATTEMPT_SELECT}
         WHERE ca.run_id = ?${options.openOnly === true ? " AND ca.launch_status <> 'closed'" : ""}
         ORDER BY na.attempt_number DESC, na.created_at DESC, ca.attempt_id DESC`,
      )
      .all(runId);
    return rows.filter(isCoAgentAttemptRow).map((row) => this.coAgentAttemptRecord(row));
  }

  /**
   * Latest non-closed attempt for a node, ordered by node attempt number. Attempt ids change across
   * resume, so recovery looks at the node, not only the current attempt. Adoption rewrites
   * `updated_at`, so it must not affect this order. `launchStatus` is returned as-is: an `ambiguous`
   * row is not a plain adoptable candidate and the caller decides what to do with it.
   */
  findCoAgentAttempt(runId: string, nodeId: string): CoAgentAttemptRecord | undefined {
    const row = this.state.connection
      .prepare(
        `${CO_AGENT_ATTEMPT_SELECT}
         WHERE ca.run_id = ? AND ca.node_id = ? AND ca.launch_status <> 'closed'
         ORDER BY na.attempt_number DESC, na.created_at DESC, ca.attempt_id DESC
         LIMIT 1`,
      )
      .get(runId, nodeId);
    return isCoAgentAttemptRow(row) ? this.coAgentAttemptRecord(row) : undefined;
  }

  /**
   * Every non-closed attempt of a run. A run is terminal only once, so this is the read that
   * terminal-run cleanup uses to find every worker it must close before it may purge the run inbox.
   */
  findOpenCoAgentAttempts(runId: string): CoAgentAttemptRecord[] {
    const rows = this.state.connection
      .prepare(
        `${CO_AGENT_ATTEMPT_SELECT}
         WHERE ca.run_id = ? AND ca.launch_status <> 'closed'
         ORDER BY ca.node_id ASC, na.attempt_number DESC, ca.attempt_id DESC`,
      )
      .all(runId);
    return rows.filter(isCoAgentAttemptRow).map((row) => this.coAgentAttemptRecord(row));
  }

  /**
   * Session columns of a launch row: both null when the caller spawns outside
   * this runtime, otherwise the validated deterministic identity.
   */
  private coAgentSessionColumns(request: CoAgentBeginLaunchRequest): {
    sessionId: string | null;
    sessionDir: string | null;
  } {
    if (request.sessionId === undefined && request.sessionDir === undefined) {
      return { sessionId: null, sessionDir: null };
    }
    const parsed = normalizeSessionIdentity({
      sessionId: request.sessionId ?? "",
      sessionDir: request.sessionDir ?? "",
      ...(request.sessionFile === undefined ? {} : { sessionFile: request.sessionFile }),
    });
    if (!parsed.ok) throw new Error(parsed.error);
    return { sessionId: parsed.value.sessionId, sessionDir: parsed.value.sessionDir };
  }

  private coAgentSessionRow(runId: string, sessionKey: string): CoAgentSessionRow | undefined {
    const row = this.state.connection
      .prepare(`${CO_AGENT_SESSION_SELECT} WHERE run_id = ? AND session_key = ?`)
      .get(runId, sessionKey);
    return isCoAgentSessionRow(row) ? row : undefined;
  }

  private requireCoAgentSession(runId: string, sessionKey: string): CoAgentSessionRecord {
    const row = this.coAgentSessionRow(runId, sessionKey);
    if (row === undefined) {
      throw new Error(`Co-agent session row is missing for run ${runId} sessionKey ${sessionKey}`);
    }
    return this.coAgentSessionRecord(row);
  }

  private coAgentSessionRecord(row: CoAgentSessionRow): CoAgentSessionRecord {
    return {
      runId: row.runId,
      sessionKey: row.sessionKey,
      nodeId: row.nodeId,
      piSessionId: row.piSessionId,
      ...(row.piSessionFile === null ? {} : { piSessionFile: row.piSessionFile }),
      sessionDir: row.sessionDir,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private assertCoAgentSessionMatches(
    row: CoAgentSessionRow,
    expected: {
      nodeId: string;
      piSessionId: string;
      sessionDir: string;
      piSessionFile?: string;
    },
  ): void {
    if (row.nodeId !== expected.nodeId) {
      throw new Error(
        `Co-agent persistent session ${row.sessionKey} in run ${row.runId} belongs to node ${row.nodeId}, not node ${expected.nodeId}; one node owns each sessionKey within a run`,
      );
    }
    if (row.piSessionId !== expected.piSessionId) {
      throw new Error(
        `Co-agent persistent session ${row.sessionKey} in run ${row.runId} records child session id ${row.piSessionId}; ${expected.piSessionId} cannot rebind it`,
      );
    }
    if (row.sessionDir !== expected.sessionDir) {
      throw new Error(
        `Co-agent persistent session ${row.sessionKey} in run ${row.runId} records session directory ${row.sessionDir}; ${expected.sessionDir} cannot rebind it`,
      );
    }
    if (
      expected.piSessionFile !== undefined &&
      row.piSessionFile !== null &&
      row.piSessionFile !== expected.piSessionFile
    ) {
      throw new Error(
        `Co-agent persistent session ${row.sessionKey} in run ${row.runId} records Pi session file ${row.piSessionFile}; ${expected.piSessionFile} cannot rebind it`,
      );
    }
  }

  private requireNodeAttemptIdentity(attemptId: string): NodeAttemptIdentityRow {
    const row = this.state.connection
      .prepare("SELECT run_id AS runId, node_id AS nodeId FROM node_attempts WHERE attempt_id = ?")
      .get(attemptId);
    if (!isNodeAttemptIdentityRow(row)) {
      throw new Error(`Co-agent attempt has no node attempt row: ${attemptId}`);
    }
    return row;
  }

  private coAgentAttemptRow(attemptId: string): CoAgentAttemptRow | undefined {
    const row = this.state.connection
      .prepare(`${CO_AGENT_ATTEMPT_SELECT} WHERE ca.attempt_id = ?`)
      .get(attemptId);
    return isCoAgentAttemptRow(row) ? row : undefined;
  }

  private requireCoAgentAttempt(attemptId: string): CoAgentAttemptRecord {
    const row = this.coAgentAttemptRow(attemptId);
    if (row === undefined) throw new Error(`Co-agent attempt is missing: ${attemptId}`);
    return this.coAgentAttemptRecord(row);
  }

  /** Every co-agent operation is run-scoped, so a stale runner cannot reach another run's row. */
  private requireCoAgentAttemptInRun(runId: string, attemptId: string): CoAgentAttemptRecord {
    const current = this.requireCoAgentAttempt(attemptId);
    if (current.runId !== runId) {
      throw new Error(`Co-agent attempt ${attemptId} does not belong to run ${runId}`);
    }
    return current;
  }

  private coAgentAttemptRecord(row: CoAgentAttemptRow): CoAgentAttemptRecord {
    return {
      attemptId: row.attemptId,
      runId: row.runId,
      nodeId: row.nodeId,
      ...(row.backendId === null ? {} : { backendId: row.backendId }),
      terminalName: row.terminalName,
      ...(row.inboxKey === null ? {} : { inboxKey: row.inboxKey }),
      orchestratorKey: row.orchestratorKey,
      launchStatus: row.launchStatus,
      ...(row.sessionKey === null ? {} : { sessionKey: row.sessionKey }),
      ...(row.sessionId === null ? {} : { sessionId: row.sessionId }),
      ...(row.sessionDir === null ? {} : { sessionDir: row.sessionDir }),
      ...(row.sessionFile === null ? {} : { sessionFile: row.sessionFile }),
      ...(row.error === null ? {} : { error: row.error }),
      ...(row.reportId === null || row.reportedAt === null
        ? {}
        : {
            report: {
              attemptId: row.attemptId,
              reportId: row.reportId,
              state: coAgentReportStateOf(row.reportState),
              ...this.coAgentReportContent(row.reportPayloadHash),
              recordedAt: row.reportedAt,
            },
          }),
      reminderCount: row.reminderCount,
      ...(row.lastReminderAt === null ? {} : { lastReminderAt: row.lastReminderAt }),
      ...(row.spawnedAt === null ? {} : { spawnedAt: row.spawnedAt }),
      updatedAt: row.updatedAt,
    };
  }

  /** Reads the stored report body. The row keeps the identity; the payload blob keeps the content. */
  private coAgentReportContent(payloadHash: Buffer | null): {
    message: string;
    data?: JsonValue;
  } {
    /* istanbul ignore if -- the row CHECK requires a payload hash with a report id */
    if (payloadHash === null) throw new Error("Co-agent report payload is missing");
    const payload = this.state.readJson(payloadHash);
    if (!isRecord(payload) || typeof payload.message !== "string") {
      throw new Error("Co-agent report payload is invalid");
    }
    return {
      message: payload.message,
      ...(payload.data === undefined ? {} : { data: payload.data as JsonValue }),
    };
  }

  /**
   * One transaction for the co-agent row, its trace event, and the run resource
   * revision. A runner write is fenced by the current run claim, exactly like
   * any other protected run mutation. The operator close instead requires the
   * run to be unclaimed, so neither path can write over the other.
   */
  private commitCoAgentTransition(options: {
    runId: string;
    nodeId: string;
    attemptId: string;
    type: string;
    payload: Record<string, unknown>;
    /**
     * `claim` (default) is the runner path and requires the current run claim.
     * `operator` is the HCO-80 close path: it requires the run to be unclaimed,
     * so an operator can never displace a live runner. `terminalCleanup` is the
     * server fallback path: it accepts a live cleanup claim or a terminal run
     * whose lease is no longer live.
     */
    authority?: "claim" | "operator" | "terminalCleanup";
    apply: (now: number) => void;
  }): void {
    const context = this.contextFor(options.runId);
    const run = this.requireRunRow(options.runId);
    if (options.authority === "operator") this.assertUnclaimedRun(run);
    else if (options.authority === "terminalCleanup") {
      this.assertTerminalCleanupAuthority(run, context.revision);
    } else this.assertWriteAuthority(run, context.revision);
    const revision = context.revision + 1;
    const now = Date.now();
    const at = new Date(now).toISOString();
    const state = this.readRunState(options.runId);
    if (state === null) throw new Error(`Workflow run state is unreadable: ${options.runId}`);
    options.apply(now);
    const event: WorkflowTraceEvent = {
      seq: revision,
      at,
      runId: options.runId,
      scope: "node",
      type: options.type,
      nodeId: options.nodeId,
      attemptId: options.attemptId,
      payload: options.payload,
    };
    state.traceSeq = revision;
    state.updatedAt = at;
    insertRunEvent(this.state, run.resourceId, revision, at, event);
    const committedAt = Date.now();
    this.persistRunState(run, state, revision, committedAt);
    recordViewerDeltas(this.state, options.runId, runViewerTargets(state, event), committedAt);
    context.revision = revision;
  }

  async initializeRun(
    workflow: WorkflowDefinition,
    state: WorkflowRunState,
    options: InitializeWorkflowRunOptions = {},
  ): Promise<string> {
    return await this.initializeRunFromSnapshot(
      createDefinitionSnapshot(compileWorkflowDefinition(workflow)),
      workflow.name,
      state,
      options,
    );
  }

  async initializeRunFromSnapshot(
    snapshot: WorkflowDefinitionSnapshot,
    workflowName: string,
    state: WorkflowRunState,
    options: InitializeWorkflowRunOptions = {},
  ): Promise<string> {
    assertValidRunId(state.runId);
    if (!this.contexts.has(state.runId)) {
      const reserved = this.readRunRow(state.runId);
      this.contexts.set(state.runId, {
        revision: reserved === undefined ? 0 : this.requireResourceRevision(reserved.resourceId),
        lock: Promise.resolve(),
      });
    }
    return await this.withRunLock(state.runId, async () => {
      let acceptedRevision = 1;
      const now = Date.now();
      const at = new Date(now).toISOString();
      const definitionJson = canonicalJson(snapshot);
      const definitionDigest = createHash("sha256").update(definitionJson).digest();
      const source = sourceForState(state, definitionDigest);
      const resourceId = resourceIdFor("run", state.runId);
      this.state.transaction(() => {
        const reserved = this.readRunRow(state.runId);
        if (reserved !== undefined) {
          if (reserved.status !== "queued") {
            throw new Error(`Workflow run already exists: ${state.runId}`);
          }
          const context = this.contextFor(state.runId);
          this.assertWriteAuthority(reserved, context.revision);
          const storedSnapshot = this.readDefinition(reserved.definitionHash);
          if (canonicalJson(storedSnapshot) !== definitionJson) {
            throw new Error(`Reserved workflow definition conflicts: ${state.runId}`);
          }
          const revision = context.revision + 1;
          acceptedRevision = revision;
          state.traceSeq = revision;
          state.updatedAt = at;
          const traceEvent: WorkflowTraceEvent = {
            seq: revision,
            at,
            runId: state.runId,
            scope: "run",
            type: "run_initialized",
            payload: { workflowName },
          };
          insertRunEvent(this.state, reserved.resourceId, revision, at, traceEvent);
          this.persistRunState(reserved, state, revision, now);
          initializeViewerRun(this.state, state.runId, now);
          this.initializeRunSettingsAndFollowUps(state, options.initialSettings ?? [], now);
          if (state.parentRunId !== undefined) {
            recordViewerDeltas(
              this.state,
              state.parentRunId,
              this.viewerInspectorTargets(state.parentRunId),
              now,
            );
          }
          this.syncNodeAttempts(state, snapshot, now);
          recordViewerDeltas(
            this.state,
            state.runId,
            [...runViewerTargets(state, traceEvent), ...this.viewerInspectorTargets(state.runId)],
            now,
          );
          context.revision = revision;
          return;
        }
        const definitionHash = this.state.putJson(snapshot, now);
        if (state.parentRunId !== undefined) {
          throw new Error("A restart must have an explicit workflow server reservation");
        }
        this.state.connection
          .prepare(
            `INSERT INTO workflow_definitions(
               definition_digest, workflow_name, definition_hash, created_at
             ) VALUES (?, ?, ?, ?)
             ON CONFLICT(definition_digest) DO NOTHING`,
          )
          .run(definitionDigest, workflowName, definitionHash, now);
        this.state.connection
          .prepare(
            `INSERT INTO resources(
               resource_id, resource_type, aggregate_key, revision, created_at, updated_at
             ) VALUES (?, 'run', ?, 1, ?, ?)`,
          )
          .run(resourceId, state.runId, now, now);
        this.state.connection
          .prepare("INSERT INTO leases(resource_id, generation) VALUES (?, 0)")
          .run(resourceId);
        state.traceSeq = 1;
        state.updatedAt = at;
        const inputHash = this.state.putJson(state.input, now);
        const launchOptionsHash = this.state.putJson({}, now);
        const finalOutputHash =
          state.finalOutput === undefined ? null : this.state.putJson(state.finalOutput, now);
        const errorHash = state.error === undefined ? null : this.state.putText(state.error, now);
        this.state.connection
          .prepare(
            `INSERT INTO runs(
               run_id, resource_id, project_id, parent_run_id, root_run_id, lineage_kind,
               restart_number, parent_run_revision, definition_digest,
               workflow_ref, launch_options_hash, title, status, paused,
               status_detail, input_hash, final_output_hash, error_hash,
               created_at, updated_at, finished_at
             ) VALUES (?, ?, NULL, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            state.runId,
            resourceId,
            null,
            state.runId,
            null,
            0,
            definitionDigest,
            state.workflowName,
            launchOptionsHash,
            state.runTitle ?? null,
            state.status,
            state.paused === true ? 1 : 0,
            state.statusDetail ?? null,
            inputHash,
            finalOutputHash,
            errorHash,
            Date.parse(state.startedAt),
            now,
            state.finishedAt === undefined ? null : Date.parse(state.finishedAt),
          );
        initializeViewerRun(this.state, state.runId, now);
        this.insertRunSources(state.runId, source, state.workflowSources ?? []);
        insertRunEvent(this.state, resourceId, 1, at, {
          scope: "run",
          type: "run_created",
          payload: { workflowName },
        });
        this.initializeRunSettingsAndFollowUps(state, options.initialSettings ?? [], now);
        if (state.parentRunId !== undefined) {
          recordViewerDeltas(
            this.state,
            state.parentRunId,
            this.viewerInspectorTargets(state.parentRunId),
            now,
          );
        }
        this.syncNodeAttempts(state, snapshot, now);
      });
      this.contexts.set(state.runId, { revision: acceptedRevision, lock: Promise.resolve() });
      return state.runId;
    });
  }

  ensureSettingsScope(options: {
    runId: string;
    mountPath: string;
    invocation: number;
    settings: JsonValue;
  }): WorkflowSettingsScopeRecord {
    const now = Date.now();
    return this.state.transaction(() => {
      this.requireRunAcceptsSettings(options.runId, false);
      const originRunId = options.runId;
      const scopeId = workflowSettingsScopeId(originRunId, options.mountPath, options.invocation);
      const existing = this.settingsScopeRow(scopeId);
      if (existing !== undefined) {
        if (existing.activeRunId !== options.runId) {
          throw new Error(`Workflow settings scope belongs to another active run: ${scopeId}`);
        }
        return this.settingsScopeRecord(existing);
      }
      const resourceId = this.mutations.ensureResource("settings", scopeId, now);
      const settingsHash = this.state.putJson(options.settings, now);
      this.state.connection
        .prepare(
          `INSERT INTO workflow_settings(
             scope_id, resource_id, origin_run_id, active_run_id, mount_path, invocation,
             initial_hash, current_hash, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          scopeId,
          resourceId,
          originRunId,
          options.runId,
          options.mountPath,
          options.invocation,
          settingsHash,
          settingsHash,
          now,
          now,
        );
      recordViewerDeltas(
        this.state,
        options.runId,
        this.viewerInspectorTargets(options.runId),
        now,
      );
      return this.settingsScopeRecord(this.requireSettingsScopeRow(scopeId));
    });
  }

  getSettingsScope(scopeId: string): WorkflowSettingsScopeRecord | undefined {
    const row = this.settingsScopeRow(scopeId);
    return row === undefined ? undefined : this.settingsScopeRecord(row);
  }

  getSettingsScopeAtChange(
    scopeId: string,
    changeNumber: number,
  ): WorkflowSettingsScopeRecord | undefined {
    if (!Number.isInteger(changeNumber) || changeNumber < 0) {
      throw new Error("Workflow settings change number must be a non-negative integer");
    }
    const row = this.settingsScopeRow(scopeId);
    if (row === undefined) return undefined;
    if (changeNumber > row.revision) {
      throw new Error(`Workflow settings change ${changeNumber} does not exist for ${scopeId}`);
    }
    if (changeNumber === row.revision) return this.settingsScopeRecord(row);
    const saved =
      changeNumber === 0
        ? this.state.connection
            .prepare(
              "SELECT initial_hash AS settingsHash FROM workflow_settings WHERE scope_id = ?",
            )
            .get(scopeId)
        : this.state.connection
            .prepare(
              `SELECT after_hash AS settingsHash FROM workflow_setting_changes
               WHERE scope_id = ? AND change_number = ?`,
            )
            .get(scopeId, changeNumber);
    if (!isRecord(saved) || !Buffer.isBuffer(saved.settingsHash)) {
      throw new Error(`Workflow settings change ${changeNumber} is missing for ${scopeId}`);
    }
    return this.settingsScopeRecord(row, changeNumber, saved.settingsHash);
  }

  listSettingsScopes(runId: string): WorkflowSettingsScopeRecord[] {
    return this.state.connection
      .prepare(
        `SELECT s.scope_id AS scopeId, s.resource_id AS resourceId,
                s.origin_run_id AS originRunId, s.active_run_id AS activeRunId,
                s.mount_path AS mountPath, s.invocation,
                s.current_hash AS currentHash, r.revision,
                s.created_at AS createdAt, s.updated_at AS updatedAt
         FROM workflow_settings s
         JOIN resources r ON r.resource_id = s.resource_id
         WHERE s.active_run_id = ?
         ORDER BY s.mount_path, s.invocation`,
      )
      .all(runId)
      .filter(isSettingsScopeRow)
      .map((row) => this.settingsScopeRecord(row));
  }

  private settingsScopesForRunView(runId: string): WorkflowSettingsScopeRecord[] {
    const originRunId = runId;
    return this.state.connection
      .prepare(
        `SELECT s.scope_id AS scopeId, s.resource_id AS resourceId,
                s.origin_run_id AS originRunId, s.active_run_id AS activeRunId,
                s.mount_path AS mountPath, s.invocation,
                s.current_hash AS currentHash, r.revision,
                s.created_at AS createdAt, s.updated_at AS updatedAt
         FROM workflow_settings s
         JOIN resources r ON r.resource_id = s.resource_id
         WHERE s.origin_run_id = ? OR s.active_run_id = ?
         ORDER BY s.mount_path, s.invocation`,
      )
      .all(originRunId, runId)
      .filter(isSettingsScopeRow)
      .map((row) => this.settingsScopeRecord(row));
  }

  private readSettingsScopeRange(
    runId: string,
    range: WorkflowRunViewRange,
  ): WorkflowSettingsScopeRecord[] {
    const originRunId = runId;
    return this.state.connection
      .prepare(
        `SELECT s.scope_id AS scopeId, s.resource_id AS resourceId,
                s.origin_run_id AS originRunId, s.active_run_id AS activeRunId,
                s.mount_path AS mountPath, s.invocation,
                s.current_hash AS currentHash, r.revision,
                s.created_at AS createdAt, s.updated_at AS updatedAt
         FROM workflow_settings s
         JOIN resources r ON r.resource_id = s.resource_id
         WHERE s.origin_run_id = ? OR s.active_run_id = ?
         ORDER BY s.mount_path, s.invocation LIMIT ? OFFSET ?`,
      )
      .all(originRunId, runId, range.limit, range.start)
      .filter(isSettingsScopeRow)
      .map((row) => this.settingsScopeRecord(row));
  }

  findSettingsScope(
    runId: string,
    mountPath: string,
    invocation: number,
  ): WorkflowSettingsScopeRecord | undefined {
    const row = this.state.connection
      .prepare(
        `SELECT s.scope_id AS scopeId, s.resource_id AS resourceId,
                s.origin_run_id AS originRunId, s.active_run_id AS activeRunId,
                s.mount_path AS mountPath, s.invocation,
                s.current_hash AS currentHash, r.revision,
                s.created_at AS createdAt, s.updated_at AS updatedAt
         FROM workflow_settings s
         JOIN resources r ON r.resource_id = s.resource_id
         WHERE s.active_run_id = ? AND s.mount_path = ? AND s.invocation = ?`,
      )
      .get(runId, mountPath, invocation);
    return isSettingsScopeRow(row) ? this.settingsScopeRecord(row) : undefined;
  }

  async changeSettings<TSettings, TInput = unknown>(
    definition: WorkflowSettingsDefinition<TSettings, TInput>,
    request: WorkflowSettingsChangeRequest,
  ): Promise<WorkflowSettingsChangeResult> {
    assertRequestId(request.requestId);
    assertSourceType(request.source);
    const patch = validateJsonPatch(request.patch);
    const patchJson = canonicalJson(patch);
    const patchDigest = createHash("sha256").update(patchJson).digest();
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const prior = this.settingsChangeRow(request.scopeId, request.requestId);
      if (prior !== undefined) {
        this.assertSameSettingsChange(prior, request, patchDigest);
        return {
          scope: this.settingsScopeRecord(this.requireSettingsScopeRow(request.scopeId)),
          change: this.settingsChangeRecord(prior),
          adopted: true,
        };
      }
      const scope = this.requireSettingsScopeRow(request.scopeId);
      if (scope.activeRunId !== request.runId) {
        throw new Error(`Workflow settings scope is not active for run ${request.runId}`);
      }
      this.requireRunAcceptsSettings(request.runId, true);
      if (
        request.expectedChangeNumber !== undefined &&
        request.expectedChangeNumber !== scope.revision
      ) {
        throw new StaleResourceError(
          `Workflow settings changed: expected ${request.expectedChangeNumber}, current ${scope.revision}`,
        );
      }
      const before = this.state.readJson(scope.currentHash);
      const applied = await applyWorkflowSettingsPatch(
        definition,
        before,
        patch,
        request.actor,
        request.source,
      );
      const beforeHash = scope.currentHash;
      const afterHash = createHash("sha256").update(canonicalJson(applied.json)).digest();
      try {
        const mutation = this.mutations.mutate(
          {
            resourceId: scope.resourceId,
            operation: "settings.change",
            actor: request.actor,
            expectedRevision: scope.revision,
          },
          "settings.changed",
          ({ database, nextRevision, now }) => {
            this.requireRunAcceptsSettings(request.runId, true);
            const current = this.requireSettingsScopeRow(request.scopeId);
            if (current.activeRunId !== request.runId || !current.currentHash.equals(beforeHash)) {
              throw new StaleResourceError("Workflow settings changed before the patch committed");
            }
            const patchHash = database.putJson(applied.patch, now);
            const savedAfterHash = database.putJson(applied.json, now);
            const changeId = `setting-change-${randomUUID()}`;
            database.connection
              .prepare(
                `INSERT INTO workflow_setting_changes(
                   change_id, scope_id, request_id, change_number,
                   actor_type, actor_id, source_type, patch_hash,
                   before_hash, after_hash, accepted_at
                 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              )
              .run(
                changeId,
                request.scopeId,
                request.requestId,
                nextRevision,
                request.actor.type,
                request.actor.id ?? null,
                request.source,
                patchHash,
                beforeHash,
                savedAfterHash,
                now,
              );
            database.connection
              .prepare(
                `UPDATE workflow_settings SET current_hash = ?, updated_at = ? WHERE scope_id = ?`,
              )
              .run(savedAfterHash, now, request.scopeId);
            recordViewerDeltas(
              this.state,
              request.runId,
              this.viewerInspectorTargets(request.runId),
              now,
            );
            return changeId;
          },
          {
            payload: {
              scopeId: request.scopeId,
              requestId: request.requestId,
              source: request.source,
              beforeHash: beforeHash.toString("hex"),
              afterHash: afterHash.toString("hex"),
            },
          },
        );
        const row = this.settingsChangeRow(request.scopeId, request.requestId);
        if (row === undefined || row.changeId !== mutation.value) {
          throw new Error("Accepted workflow settings change is missing");
        }
        return {
          scope: this.settingsScopeRecord(this.requireSettingsScopeRow(request.scopeId)),
          change: this.settingsChangeRecord(row),
          adopted: false,
        };
      } catch (error) {
        if (!(error instanceof StaleResourceError) || request.expectedChangeNumber !== undefined) {
          throw error;
        }
      }
    }
    throw new StaleResourceError("Workflow settings kept changing; retry with an expected number");
  }

  queueFollowUp(request: WorkflowQueueFollowUpRequest): {
    followUp: WorkflowFollowUpRecord;
    adopted: boolean;
  } {
    assertRequestId(request.requestId);
    assertSourceType(request.source);
    if (typeof request.prompt !== "string" || request.prompt.trim().length === 0) {
      throw new Error("Workflow follow-up prompt must be a non-empty string");
    }
    if (Buffer.byteLength(request.prompt, "utf8") > 64 * 1024) {
      throw new Error("Workflow follow-up prompt cannot exceed 65536 bytes");
    }
    return this.state.transaction(() => {
      const prior = this.followUpRowByRequest(request.runId, request.requestId);
      if (prior !== undefined) {
        this.assertSameFollowUp(prior, request);
        return { followUp: this.followUpRecord(prior), adopted: true };
      }
      this.requireRunAcceptsSettings(request.runId, true);
      if (this.originSessionId(request.runId) !== request.targetSessionId) {
        throw new Error("Workflow follow-ups must target the run's origin Pi session");
      }
      const now = Date.now();
      const order = this.nextFollowUpOrder(request.runId);
      const followUpId = followUpIdFor(request.runId, request.requestId);
      const resourceId = this.mutations.ensureResource("follow_up", followUpId, now);
      const promptHash = this.state.putText(request.prompt, now);
      this.state.connection
        .prepare(
          `INSERT INTO workflow_follow_ups(
             follow_up_id, resource_id, run_id, request_id, order_number,
             target_session_id, actor_type, actor_id, source_type, prompt_hash,
             status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`,
        )
        .run(
          followUpId,
          resourceId,
          request.runId,
          request.requestId,
          order,
          request.targetSessionId,
          request.actor.type,
          request.actor.id ?? null,
          request.source,
          promptHash,
          now,
          now,
        );
      const workflowMessageId = workflowMessageIdFor("followUp", followUpId, "initial");
      this.workflowMessages.create({
        workflowMessageId,
        runId: request.runId,
        targetSessionId: request.targetSessionId,
        kind: "followUp",
        sourceId: followUpId,
        idempotencyKey: "initial",
        content: followUpWorkflowMessageContent({
          workflowMessageId,
          followUpId,
          runId: request.runId,
          prompt: request.prompt,
        }),
        now,
      });
      this.bumpResource(resourceId, 0, now);
      insertGenericEvent(
        this.state,
        resourceId,
        1,
        "follow-up.queued",
        request.actor.type,
        request.actor.id ?? null,
        this.state.putJson({ runId: request.runId, requestId: request.requestId }, now),
        now,
      );
      recordViewerDeltas(
        this.state,
        request.runId,
        this.viewerInspectorTargets(request.runId),
        now,
      );
      return { followUp: this.followUpRecord(this.requireFollowUpRow(followUpId)), adopted: false };
    });
  }

  removeFollowUp(request: WorkflowRemoveFollowUpRequest): WorkflowFollowUpRecord {
    assertSourceType(request.source);
    const row = this.requireFollowUpRow(request.followUpId);
    if (row.runId !== request.runId) {
      throw new Error(`Workflow follow-up is not part of run ${request.runId}`);
    }
    if (row.status === "removed") return this.followUpRecord(row);
    if (row.status === "cancelled") {
      throw new Error("A cancelled workflow follow-up cannot be removed");
    }
    this.assertFollowUpRemovalAuthority(row, request.actor, request.source);
    const message = this.workflowMessages.latestForSource("followUp", request.followUpId);
    if (message?.status === "sent") {
      throw new Error("A sent workflow follow-up cannot be removed");
    }
    const reason = "Removed before delivery";
    this.mutations.mutate(
      {
        resourceId: row.resourceId,
        operation: "follow-up.remove",
        actor: request.actor,
        expectedRevision: row.revision,
      },
      "follow-up.removed",
      ({ database, now }) => {
        const reasonHash = database.putText(reason, now);
        const update = database.connection
          .prepare(
            `UPDATE workflow_follow_ups
             SET status = 'removed', reason_hash = ?, updated_at = ?
             WHERE follow_up_id = ? AND status = 'queued'`,
          )
          .run(reasonHash, now, request.followUpId);
        if (update.changes !== 1) {
          throw new StaleResourceError("Workflow follow-up changed before removal");
        }
        this.workflowMessages.cancelPendingForSource(request.followUpId, "followUp", now);
        recordViewerDeltas(
          this.state,
          request.runId,
          this.viewerInspectorTargets(request.runId),
          now,
        );
      },
      { payload: { followUpId: request.followUpId, source: request.source } },
    );
    return this.followUpRecord(this.requireFollowUpRow(request.followUpId));
  }

  originSessionId(runId: string): string | undefined {
    const row = this.state.connection
      .prepare(
        `SELECT b.origin_session_id AS originSessionId
         FROM runs r LEFT JOIN run_bindings b ON b.run_id = r.run_id
         WHERE r.run_id = ?`,
      )
      .get(runId);
    return isRecord(row) && typeof row.originSessionId === "string"
      ? row.originSessionId
      : undefined;
  }

  readFollowUpQueue(runId: string): WorkflowFollowUpQueueRecord | undefined {
    const originSessionId = this.originSessionId(runId);
    if (originSessionId === undefined) return undefined;
    const followUps = this.state.connection
      .prepare(`${FOLLOW_UP_ROW_SELECT} WHERE f.run_id = ? ORDER BY f.order_number`)
      .all(runId)
      .filter(isFollowUpRow)
      .map((row) => this.followUpRecord(row));
    return { runId, originSessionId, followUps };
  }

  private readFollowUpQueueRange(
    runId: string,
    range: WorkflowRunViewRange,
  ): WorkflowFollowUpQueueRecord | null {
    const originSessionId = this.originSessionId(runId);
    if (originSessionId === undefined) return null;
    const followUps = this.state.connection
      .prepare(
        `${FOLLOW_UP_ROW_SELECT} WHERE f.run_id = ? ORDER BY f.order_number LIMIT ? OFFSET ?`,
      )
      .all(runId, range.limit, range.start)
      .filter(isFollowUpRow)
      .map((row) => this.followUpRecord(row));
    return { runId, originSessionId, followUps };
  }

  async prepareRunResume(runId: string): Promise<WorkflowRunState> {
    let state = this.readRunState(runId);
    if (state === null) throw new Error(`Cannot resume unreadable workflow run: ${runId}`);
    if (state.status === "waiting" && state.currentAttemptId !== undefined) {
      const checkpoint = await this.readCheckpoint(runId, state.currentAttemptId);
      if (checkpoint?.request.status === "settled") {
        if (state.waitingOn === undefined)
          throw new Error("Accepted checkpoint has no waiting node");
        await this.commitTransition(runId, {
          kind: "resumeInteraction",
          event: {
            scope: "node",
            type: "interaction_accepted",
            nodeId: state.waitingOn,
            attemptId: state.currentAttemptId,
            payload: { requestId: checkpoint.request.requestId },
          },
        });
        state = this.readRunState(runId);
        if (state === null) throw new Error(`Workflow run became unreadable: ${runId}`);
      }
    }
    if (state.status !== "running") {
      throw new Error(`Cannot resume workflow run ${runId} with status ${state.status}`);
    }
    this.verifySettingsProjections(runId);
    const revision = this.resourceRevision(runId);
    this.contexts.set(runId, { revision, lock: Promise.resolve() });
    this.state.transaction(() => {
      const row = this.requireRunRow(runId);
      const context = this.contextFor(runId);
      this.assertWriteAuthority(row, context.revision);
      const nextRevision = context.revision + 1;
      const now = Date.now();
      const at = new Date(now).toISOString();
      this.state.connection
        .prepare(
          `UPDATE node_attempts
           SET status = 'interrupted', updated_at = ?
           WHERE run_id = ? AND status IN ('pending', 'running', 'waiting')`,
        )
        .run(now, runId);
      const traceEvent: WorkflowTraceEvent = {
        seq: nextRevision,
        at,
        runId,
        scope: "run",
        type: "run_resume_prepared",
        payload: {},
      };
      insertRunEvent(this.state, row.resourceId, nextRevision, at, traceEvent);
      state.traceSeq = nextRevision;
      state.updatedAt = at;
      this.persistRunState(row, state, nextRevision, now);
      recordViewerDeltas(this.state, runId, runViewerTargets(state, traceEvent), now);
      context.revision = nextRevision;
    });
    const prepared = this.readRunState(runId);
    if (prepared === null) throw new Error(`Workflow run became unreadable: ${runId}`);
    return prepared;
  }

  async markRunInterrupted(
    runId: string,
    reason = "Workflow server stopped before the run finished",
  ): Promise<LoadedWorkflowRun | null> {
    const loaded = this.readRun(runId);
    if (loaded === null || loaded.state.status !== "running") return loaded;
    this.finalizeRecordingCaptures(runId, reason);
    loaded.state.status = "failed";
    loaded.state.finishedAt = new Date().toISOString();
    loaded.state.error = reason;
    delete loaded.state.currentNode;
    delete loaded.state.currentAttemptId;
    delete loaded.state.currentNodeStartedAt;
    delete loaded.state.currentNodeTimeoutMs;
    delete loaded.state.currentNodeElapsedMs;
    delete loaded.state.currentSettingsScopeId;
    delete loaded.state.currentSettingsChangeNumber;
    delete loaded.state.currentSettingsHash;
    delete loaded.state.statusDetail;
    delete loaded.state.paused;
    await this.commitTransition(
      runId,
      executionTransition(loaded.state, {
        scope: "run",
        type: "run_interrupted",
        payload: { error: reason },
      }),
    );
    return this.readRun(runId, { includeTrace: true });
  }

  async publishUpdate(
    runId: string,
    nodeId: string,
    attemptId: string,
    update: WorkflowUpdateInput,
    options: { signal?: AbortSignal } = {},
  ): Promise<{ event: WorkflowTraceEvent; record: WorkflowUpdateRecord }> {
    return await this.withRunLock(runId, async () =>
      this.publishUpdateSynchronous(runId, nodeId, attemptId, update, options),
    );
  }

  /** Server-only synchronous form for an already serialized command transaction. */
  publishUpdateSynchronous(
    runId: string,
    nodeId: string,
    attemptId: string,
    update: WorkflowUpdateInput,
    options: { signal?: AbortSignal } = {},
  ): { event: WorkflowTraceEvent; record: WorkflowUpdateRecord } {
    if (options.signal?.aborted === true) {
      throw options.signal.reason ?? new Error("workflow update attempt is no longer active");
    }
    const state = this.readRunState(runId);
    if (
      state === null ||
      state.currentAttemptId !== attemptId ||
      (state.currentNode ?? state.waitingOn) !== nodeId
    ) {
      throw new Error("Workflow update does not match the active attempt");
    }
    const exists = (state.updates ?? []).some(
      (record) => record.type === update.type && record.key === update.key,
    );
    if (!exists && (state.updates?.length ?? 0) >= MAX_CURRENT_UPDATES) {
      throw new Error(`workflow run supports at most ${MAX_CURRENT_UPDATES} current updates`);
    }
    const data = structuredClone(update.data) as Record<string, unknown>;
    const updateId = createUpdateId();
    let acceptedEvent: WorkflowTraceEvent | undefined;
    let acceptedRecord: WorkflowUpdateRecord | undefined;
    this.state.transaction(() => {
      const context = this.contextFor(runId);
      const run = this.requireRunRow(runId);
      this.assertWriteAuthority(run, context.revision);
      const revision = context.revision + 1;
      const at = new Date().toISOString();
      const event: WorkflowTraceEvent = {
        seq: revision,
        at,
        runId,
        scope: "node",
        type: "update_published",
        nodeId,
        attemptId,
        payload: { updateId, type: update.type, key: update.key, data },
      };
      const record: WorkflowUpdateRecord = {
        updateId,
        seq: revision,
        at,
        runId,
        nodeId,
        attemptId,
        type: update.type,
        key: update.key,
        data,
      };
      state.updates = updateProjection(state.updates, record);
      state.traceSeq = revision;
      state.updatedAt = at;
      this.ensureAttempt(state, nodeId, attemptId, Date.now());
      const dataHash = this.state.putJson(data);
      const nextUpdateSeq = this.nextUpdateSequence(attemptId);
      this.state.connection
        .prepare(
          `INSERT INTO workflow_updates(
               update_id, attempt_id, update_seq, run_revision,
               update_type, update_key, data_hash, recorded_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          updateId,
          attemptId,
          nextUpdateSeq,
          revision,
          update.type,
          update.key,
          dataHash,
          Date.now(),
        );
      insertRunEvent(this.state, run.resourceId, revision, at, event);
      const committedAt = Date.now();
      this.persistRunState(run, state, revision, committedAt);
      recordViewerDeltas(this.state, runId, runViewerTargets(state, event), committedAt);
      context.revision = revision;
      acceptedEvent = event;
      acceptedRecord = record;
    });
    if (acceptedEvent === undefined || acceptedRecord === undefined) {
      throw new Error("Workflow update transaction did not produce a result");
    }
    return { event: acceptedEvent, record: acceptedRecord };
  }

  async commitTransition(
    runId: string,
    transition: WorkflowTransition,
  ): Promise<WorkflowTraceEvent> {
    return await this.withRunLock(runId, async () => {
      let accepted: WorkflowTraceEvent | undefined;
      this.state.transaction(() => {
        const context = this.contextFor(runId);
        const run = this.requireRunRow(runId);
        this.assertWriteAuthority(run, context.revision);
        const revision = context.revision + 1;
        const now = Date.now();
        const at = new Date(now).toISOString();
        const snapshot = this.readDefinition(run.definitionHash);
        const current = this.materializeRunState(run, snapshot);
        const state = applyExecutionTransition(current, snapshot, transition, at);
        if (
          transition.kind === "finishAttempt" &&
          transition.step.nodeType === "checkpoint" &&
          transition.step.outcome === "ok"
        ) {
          const request = requestForAttempt(this.state, runId, transition.step.attemptId);
          if (
            request === undefined ||
            request.status !== "settled" ||
            canonicalJson(acceptedRequestOutput(this.state, request)) !==
              canonicalJson(transition.step.output)
          ) {
            throw new Error("Checkpoint completion requires its exact accepted response");
          }
        }
        if (transition.kind === "waitForInput") {
          const node = snapshot.nodes[transition.event.nodeId ?? ""];
          const protectedDecision =
            node?.humanDecision !== undefined || node?.humanReview !== undefined;
          if (protectedDecision !== (transition.requestKind === "decision")) {
            throw new Error("Checkpoint response authority does not match its definition");
          }
          if (transition.requestKind === "decision") {
            const decision = transition.contract as unknown as HumanDecisionRequest;
            if (
              decision.runId !== runId ||
              decision.attemptId !== transition.event.attemptId ||
              decision.nodeId !== transition.event.nodeId ||
              decision.decisionId !== transition.requestId
            ) {
              throw new Error("Human decision does not match the active checkpoint");
            }
            new HumanDecisionStore(this.databasePath, { state: this.state }).createRequest(
              decision,
            );
          }
          const binding = this.state.connection
            .prepare("SELECT origin_session_id AS sessionId FROM run_bindings WHERE run_id = ?")
            .get(runId) as { sessionId: string | null } | undefined;
          ensureWorkflowRequest(
            this.state,
            {
              requestId: transition.requestId,
              runId,
              attemptId: transition.event.attemptId ?? "",
              targetSessionId: binding?.sessionId ?? "",
              kind: transition.requestKind,
              contract: transition.contract,
            },
            now,
          );
        }
        if (
          transition.kind === "resume" &&
          transition.attemptId === undefined &&
          current.currentAttemptId !== undefined
        ) {
          const request = this.state.connection
            .prepare(
              "SELECT 1 FROM interactive_requests WHERE attempt_id = ? AND status = 'pending'",
            )
            .get(current.currentAttemptId);
          if (request !== undefined)
            throw new Error("A pending request must resume its exact attempt");
          const retired = this.state.connection
            .prepare(
              `UPDATE node_attempts SET status = 'cancelled', finished_at = ?, updated_at = ?
             WHERE attempt_id = ? AND run_id = ? AND status = 'interrupted'`,
            )
            .run(now, now, current.currentAttemptId, runId);
          if (retired.changes !== 1) throw new Error("Only an interrupted attempt can be replaced");
        }
        const event = transition.event;
        this.assertSettingsRouteCurrent(event, snapshot);
        const traceEvent: WorkflowTraceEvent = { seq: revision, at, runId, ...event };
        state.traceSeq = revision;
        state.updatedAt = at;
        insertRunEvent(this.state, run.resourceId, revision, at, traceEvent);
        this.persistRunState(run, state, revision, now);
        this.transitionFollowUpsForRunState(state, event, now);
        this.syncNodeAttempts(state, snapshot, now);
        if (transition.kind === "finishAttempt") {
          this.state.connection
            .prepare(
              `UPDATE interactive_requests SET consumed_at = ?, updated_at = ?
             WHERE run_id = ? AND attempt_id = ? AND status = 'settled'
               AND accepted_submission_id IS NOT NULL AND consumed_at IS NULL`,
            )
            .run(now, now, runId, transition.step.attemptId);
        }
        recordViewerDeltas(this.state, runId, runViewerTargets(state, traceEvent), now);
        this.snapshotLifecycle?.({
          runId,
          state,
          event: traceEvent,
          database: this.state,
          now,
        });
        context.revision = revision;
        accepted = traceEvent;
      });
      if (accepted === undefined) throw new Error("Workflow snapshot transaction did not commit");
      return accepted;
    });
  }

  async hasSessionBinding(runId: string): Promise<boolean> {
    return (
      this.state.connection
        .prepare(
          `SELECT 1 AS present FROM session_segments
           WHERE run_id = ? AND kind = 'origin' AND capture_key IS NULL LIMIT 1`,
        )
        .get(runId) !== undefined
    );
  }

  async listSessionSegments(runId: string): Promise<string[]> {
    return this.segmentRows(runId)
      .flatMap((row) => (row.captureKey === null ? [] : [row.captureKey]))
      .sort();
  }

  async writeSessionBinding(
    runId: string,
    binding: WorkflowSessionBinding,
    segmentKey?: string,
  ): Promise<void> {
    assertValidRunId(runId);
    if (binding.runId !== runId || binding.schema !== SESSION_BINDING_SCHEMA) {
      throw new Error("Session binding does not match the workflow run");
    }
    await this.withRunLock(runId, async () => {
      const ref = decodeSessionSegmentKey(segmentKey);
      const identity = this.segmentIdentity(runId, segmentKey, ref);
      const existing = this.segmentRow(identity.segmentId);
      if (existing !== undefined) {
        if (existing.bindingHash !== null) return;
        this.state.transaction(() => {
          this.assertSessionWriteAuthority(runId);
          const now = Date.parse(binding.boundAt);
          const bindingHash = this.state.putJson(binding, now);
          this.state.connection
            .prepare("UPDATE session_segments SET binding_hash = ? WHERE segment_id = ?")
            .run(bindingHash, identity.segmentId);
          const revision = this.requireResourceRevision(segmentResourceId(existing));
          this.bumpResource(segmentResourceId(existing), revision, now);
          insertGenericEvent(
            this.state,
            segmentResourceId(existing),
            revision + 1,
            "session.created",
            "session",
            existing.sessionId,
            bindingHash,
            now,
          );
        });
        return;
      }
      const hasExistingSession = this.segmentRows(runId).length > 0;
      this.state.transaction(() => {
        const run = this.requireRunRow(runId);
        const context = this.contextFor(runId);
        this.assertSessionWriteAuthority(runId);
        if (ref.kind === "postWorkflow" && !isTerminalRunStatus(run.status)) {
          throw new Error(
            `Post-workflow session segment requires a terminal run; run ${runId} is ${run.status}`,
          );
        }
        const now = Date.parse(binding.boundAt);
        const bindingHash = this.state.putJson(binding, now);
        const segmentSessionId =
          ref.kind === "child" || ref.kind === "childSession"
            ? identity.sessionId
            : binding.piSessionId;
        if (segmentSessionId === null) {
          throw new Error(
            `Child session segment has no recorded Pi session id: ${identity.attemptId ?? "persistent session"}`,
          );
        }
        this.insertSegmentRow(runId, identity, segmentSessionId, bindingHash, now);
        if (ref.kind !== "origin") {
          recordViewerDeltas(this.state, runId, [this.viewerSessionSegmentsTarget(runId)], now);
          return;
        }
        this.state.connection
          .prepare(
            `INSERT INTO run_bindings(run_id, origin_session_id, execution_mode, created_at)
             VALUES (?, ?, 'interactive', ?)
             ON CONFLICT(run_id) DO NOTHING`,
          )
          .run(runId, binding.piSessionId, now);
        const revision = context.revision + 1;
        const at = new Date(now).toISOString();
        const traceEvent: WorkflowTraceEvent = {
          seq: revision,
          at,
          runId,
          scope: "session",
          type: "session_bound",
          payload: {
            piSessionId: binding.piSessionId,
            ...(segmentKey !== undefined ? { captureAttemptId: segmentKey } : {}),
          },
        };
        insertRunEvent(this.state, run.resourceId, revision, at, traceEvent);
        const current = this.materializeRunState(run, this.readDefinition(run.definitionHash));
        current.traceSeq = revision;
        current.updatedAt = at;
        this.persistRunState(run, current, revision, now);
        const targets = runViewerTargets(current, traceEvent);
        const summaries = this.viewerSessionSegments(runId);
        targets[0]?.patch?.push(
          hasExistingSession
            ? {
                op: "add",
                path: "/session/binding",
                value: parseJson(canonicalJson(binding)),
              }
            : {
                op: "add",
                path: "/session",
                value: parseJson(
                  canonicalJson({
                    binding,
                    presentationRevision: 0,
                    entryPage: { presentationRevision: 0, start: 0, total: 0, items: [] },
                    eventPage: { presentationRevision: 0, start: 0, total: 0, items: [] },
                    eventsMalformed: false,
                    eventsTornTail: false,
                    capture: this.viewerSessionCapture(runId),
                    replayCheckpoint: null,
                    segments: summaries,
                  }),
                ),
              },
        );
        recordViewerDeltas(
          this.state,
          runId,
          [...targets, this.viewerSessionSegmentsTarget(runId)],
          now,
        );
        context.revision = revision;
      });
    });
  }

  async appendSessionEntry(
    runId: string,
    record: Record<string, unknown>,
    segmentKey?: string,
  ): Promise<number> {
    if (!isRecord(record.entry) || !isRecord(record.owner)) {
      throw new Error("Session entry record must contain an entry object and an owner");
    }
    validateSessionOwner(record.owner as WorkflowSessionOwner);
    const entry = record.entry;
    const owner = record.owner as WorkflowSessionOwner;
    return this.state.transaction(() => {
      this.assertSessionWriteAuthority(runId);
      const segment = this.ensureSegment(runId, segmentKey);
      const revision = this.requireResourceRevision(segmentResourceId(segment));
      const sequence = segment.entryCount + 1;
      const runSequenceRow = this.state.connection
        .prepare(
          `SELECT COALESCE(MAX(run_seq), 0) + 1 AS count
           FROM session_entries WHERE run_id = ?`,
        )
        .get(runId);
      if (!isCountRow(runSequenceRow)) {
        throw new Error("Workflow session entry sequence is unavailable");
      }
      const runSequence = runSequenceRow.count;
      const now = Date.now();
      const entryHash = this.state.putJson(entry, now);
      const entryId = typeof entry.id === "string" ? entry.id : `entry-${sequence}`;
      const columns = sessionOwnerColumns(owner);
      this.state.connection
        .prepare(
          `INSERT INTO session_entries(
             segment_id, run_id, entry_seq, run_seq, entry_id, entry_hash,
             owner_kind, owner_node_id, owner_attempt_id, recorded_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          segment.segmentId,
          runId,
          sequence,
          runSequence,
          entryId,
          entryHash,
          columns.kind,
          columns.nodeId,
          columns.attemptId,
          now,
        );
      this.state.connection
        .prepare("UPDATE session_segments SET entry_count = ? WHERE segment_id = ?")
        .run(sequence, segment.segmentId);
      this.bumpResource(segmentResourceId(segment), revision, now);
      insertGenericEvent(
        this.state,
        segmentResourceId(segment),
        revision + 1,
        "session.entry_appended",
        "session",
        segment.sessionId,
        null,
        now,
      );
      const deltaAt = new Date(now).toISOString();
      const drafts: ViewerDeltaDraft[] = [];
      if (isPrimaryOriginSegment(segment)) {
        drafts.push(
          {
            targetType: "conversation",
            targetKey: "entries:tail",
            patch: viewerTailPatch(sequence - 1, [
              parseJson(
                canonicalJson({
                  seq: sequence,
                  at: deltaAt,
                  entry,
                  owner,
                }),
              ),
            ]),
          },
          {
            targetType: "conversation",
            targetKey: "capture",
            patch: [
              {
                op: "replace",
                path: "/capture/entryCount",
                value: sequence,
              },
            ],
          },
        );
      }
      drafts.push(this.viewerSessionSegmentsTarget(runId));
      recordViewerDeltas(this.state, runId, drafts, now);
      return sequence;
    });
  }

  async appendSessionEventBatch(
    runId: string,
    records: WorkflowSessionEventRecord[],
    segmentKey?: string,
  ): Promise<void> {
    if (records.length === 0) return;
    this.state.transaction(() => {
      this.assertSessionWriteAuthority(runId);
      const segment = this.ensureSegment(runId, segmentKey);
      if (segment.status !== "recording") throw new Error("Session event capture has stopped");
      let expected = segment.eventCount + 1;
      const runSequenceRow = this.state.connection
        .prepare(
          `SELECT COALESCE(MAX(run_seq), 0) + 1 AS count
           FROM session_events WHERE run_id = ?`,
        )
        .get(runId);
      if (!isCountRow(runSequenceRow)) {
        throw new Error("Workflow session event sequence is unavailable");
      }
      let runSequence = runSequenceRow.count;
      const firstEventSequence = expected;
      const projectedRecords: Array<WorkflowSessionEventRecord & { stepIndex?: number }> = [];
      for (const record of records) {
        validateSessionEventRecord(record);
        if (record.seq !== expected) {
          throw new Error(`Expected session event seq ${expected}, got ${record.seq}`);
        }
        if (Buffer.byteLength(canonicalJson(record), "utf8") > SESSION_EVENT_MAX_BYTES) {
          throw new Error(`session event exceeded ${SESSION_EVENT_MAX_BYTES} bytes`);
        }
        const payloadHash = this.state.putJson(record.payload, Date.parse(record.at));
        const columns = sessionOwnerColumns(record.owner);
        this.state.connection
          .prepare(
            `INSERT INTO session_events(
               segment_id, run_id, event_seq, run_seq, event_type,
               owner_kind, owner_node_id, owner_attempt_id,
               turn_id, message_id, tool_call_id, payload_hash, recorded_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            segment.segmentId,
            runId,
            record.seq,
            runSequence,
            record.type,
            columns.kind,
            columns.nodeId,
            columns.attemptId,
            record.turnId ?? null,
            record.messageId ?? null,
            record.toolCallId ?? null,
            payloadHash,
            Date.parse(record.at),
          );
        const stepIndex =
          record.owner.kind === "step"
            ? this.state.connection
                .prepare(
                  `SELECT step_index AS stepIndex
                   FROM run_steps WHERE run_id = ? AND attempt_id = ?`,
                )
                .get(runId, record.owner.attemptId)
            : undefined;
        projectedRecords.push({
          ...record,
          ...(isStepIndexRow(stepIndex) ? { stepIndex: stepIndex.stepIndex } : {}),
        });
        expected += 1;
        runSequence += 1;
      }
      this.state.connection
        .prepare("UPDATE session_segments SET event_count = ? WHERE segment_id = ?")
        .run(expected - 1, segment.segmentId);
      const recordedAt = Date.now();
      const projectedValues = projectedRecords.map((record) => parseJson(canonicalJson(record)));
      const drafts: ViewerDeltaDraft[] = [];
      if (isPrimaryOriginSegment(segment)) {
        this.recordSessionReplayCheckpoints(
          runId,
          firstEventSequence,
          projectedRecords,
          recordedAt,
        );
        const nextEventTotal = expected - 1;
        const previousBlock = Math.floor(Math.max(0, firstEventSequence - 2) / VIEWER_PAGE_SIZE);
        const nextBlock = Math.floor(Math.max(0, nextEventTotal - 1) / VIEWER_PAGE_SIZE);
        const crossesPageBoundary = previousBlock !== nextBlock;
        drafts.push(
          {
            targetType: "timeline",
            targetKey: crossesPageBoundary ? "session:reload" : "session:tail",
            patch: crossesPageBoundary
              ? [{ op: "replace", path: "/total", value: nextEventTotal }]
              : [
                  { op: "append", path: "/items", value: projectedValues },
                  { op: "replace", path: "/total", value: nextEventTotal },
                ],
          },
          {
            targetType: "conversation",
            targetKey: "capture",
            patch: [
              {
                op: "replace",
                path: "/capture/eventCount",
                value: nextEventTotal,
              },
              {
                op: "replace",
                path: "/capture/lastEventSeq",
                value: nextEventTotal,
              },
            ],
          },
        );
      }
      drafts.push(this.viewerSessionSegmentsTarget(runId));
      recordViewerDeltas(this.state, runId, drafts, recordedAt);
    });
  }

  private recordSessionReplayCheckpoints(
    runId: string,
    firstEventSequence: number,
    newRecords: WorkflowSessionEventRecord[],
    now: number,
  ): void {
    const row = this.state.connection
      .prepare(
        `SELECT event_seq AS eventSeq, state_hash AS stateHash
         FROM viewer_session_checkpoints
         WHERE run_id = ? ORDER BY event_seq DESC LIMIT 1`,
      )
      .get(runId);
    let checkpoint = reduceSessionEvents([], [], 0);
    if (isViewerSessionCheckpointRow(row)) {
      const saved = this.state.readJson(row.stateHash);
      if (!isTemporalSessionState(saved) || saved.throughSeq !== row.eventSeq) {
        throw new Error(`Viewer session checkpoint is invalid for ${runId}`);
      }
      checkpoint = saved;
    }
    let pending = [
      ...this.sessionEventRecords(runId, checkpoint.throughSeq, firstEventSequence),
      ...newRecords,
    ];
    const lastSequence = pending.at(-1)?.seq ?? checkpoint.throughSeq;
    let boundary = (Math.floor(checkpoint.throughSeq / VIEWER_PAGE_SIZE) + 1) * VIEWER_PAGE_SIZE;
    while (boundary <= lastSequence) {
      const page = pending.filter((event) => event.seq <= boundary);
      checkpoint = reduceSessionEventsFromCheckpoint([], page, boundary, checkpoint);
      checkpoint = boundedTemporalCheckpoint(checkpoint);
      const stateHash = this.state.putJson(checkpoint, now);
      this.state.connection
        .prepare(
          `INSERT INTO viewer_session_checkpoints(run_id, event_seq, state_hash, recorded_at)
           VALUES (?, ?, ?, ?)`,
        )
        .run(runId, boundary, stateHash, now);
      pending = pending.filter((event) => event.seq > boundary);
      boundary += VIEWER_PAGE_SIZE;
    }
  }

  private sessionEventRecords(
    runId: string,
    afterSequence: number,
    beforeSequence: number,
  ): WorkflowSessionEventRecord[] {
    return this.state.connection
      .prepare(
        `SELECT ev.event_seq AS eventSeq, ev.event_type AS eventType,
                ev.owner_kind AS ownerKind, ev.owner_node_id AS ownerNodeId,
                ev.owner_attempt_id AS ownerAttemptId, ev.turn_id AS turnId,
                ev.message_id AS messageId, ev.tool_call_id AS toolCallId,
                ev.payload_hash AS payloadHash, ev.recorded_at AS recordedAt
         FROM session_events ev
         JOIN session_segments s ON s.segment_id = ev.segment_id
         WHERE ev.run_id = ? AND s.kind = 'origin' AND s.capture_key IS NULL
           AND ev.event_seq > ? AND ev.event_seq < ?
         ORDER BY ev.event_seq`,
      )
      .all(runId, afterSequence, beforeSequence)
      .map((value) => {
        if (!isViewerSessionEventRow(value)) {
          throw new Error(`Viewer session event row is invalid for ${runId}`);
        }
        const payload = this.state.readJson(value.payloadHash);
        if (!isRecord(payload)) {
          throw new Error(`Viewer session event payload is invalid for ${runId}`);
        }
        return {
          seq: value.eventSeq,
          at: new Date(value.recordedAt).toISOString(),
          owner: sessionOwnerFromColumns(value.ownerKind, value.ownerNodeId, value.ownerAttemptId),
          type: assertSessionEventType(value.eventType),
          payload,
          ...(value.turnId === null ? {} : { turnId: value.turnId }),
          ...(value.messageId === null ? {} : { messageId: value.messageId }),
          ...(value.toolCallId === null ? {} : { toolCallId: value.toolCallId }),
        };
      });
  }

  private viewerSessionCapture(runId: string): WorkflowSessionCapture {
    const segment = this.primaryOriginSegment(runId);
    if (segment === undefined) {
      return {
        schema: SESSION_CAPTURE_SCHEMA,
        eventSchema: SESSION_EVENT_SCHEMA,
        status: "complete",
        eventCount: 0,
        entryCount: 0,
        lastEventSeq: 0,
      };
    }
    return this.captureFromSegmentRow(segment);
  }

  private viewerSessionSegments(runId: string): SessionSegmentSummary[] {
    const run = this.readRunRow(runId);
    const status = run?.status ?? "running";
    return this.segmentRows(runId).map((segment) => this.segmentSummary(segment, status));
  }

  private viewerSessionSegmentsTarget(runId: string): ViewerDeltaDraft {
    return {
      targetType: "conversation",
      targetKey: "segments",
      patch: [
        {
          op: "replace",
          path: "/segments",
          value: parseJson(canonicalJson(this.viewerSessionSegments(runId))),
        },
      ],
    };
  }

  async writeSessionCapture(
    runId: string,
    capture: WorkflowSessionCapture,
    segmentKey?: string,
  ): Promise<void> {
    validateSessionCapture(capture);
    this.state.transaction(() => {
      this.assertSessionWriteAuthority(runId);
      const segment = this.ensureSegment(runId, segmentKey);
      if (segment.status === "failed" && capture.status !== "failed") return;
      if (
        segment.status === "complete" &&
        capture.status !== "complete" &&
        !isSharedChildSessionSegment(segment)
      ) {
        return;
      }
      const now = Date.now();
      const failureHash =
        capture.failure === undefined ? null : this.state.putJson(capture.failure, now);
      this.state.connection
        .prepare(
          `UPDATE session_segments
           SET status = ?, entry_count = ?, event_count = ?, failure_hash = ?, finished_at = ?
           WHERE segment_id = ?`,
        )
        .run(
          capture.status,
          capture.entryCount,
          capture.eventCount,
          failureHash,
          capture.status === "recording" ? null : now,
          segment.segmentId,
        );
      const resourceId = segmentResourceId(segment);
      const revision = this.requireResourceRevision(resourceId);
      this.bumpResource(resourceId, revision, now);
      const payloadHash = this.state.putJson(capture, now);
      insertGenericEvent(
        this.state,
        resourceId,
        revision + 1,
        "session.capture_updated",
        "session",
        segment.sessionId,
        payloadHash,
        now,
      );
      const drafts: ViewerDeltaDraft[] = [];
      if (isPrimaryOriginSegment(segment)) {
        const viewerCapture = this.viewerSessionCapture(runId);
        drafts.push({
          targetType: "conversation",
          targetKey: "capture",
          patch: [
            {
              op: "add",
              path: "/capture",
              value: parseJson(canonicalJson(viewerCapture)),
            },
          ],
        });
      }
      drafts.push(this.viewerSessionSegmentsTarget(runId));
      recordViewerDeltas(this.state, runId, drafts, now);
    });
  }

  async sessionCounts(
    runId: string,
    segmentKey?: string,
  ): Promise<{ eventCount: number; entryCount: number; lastEventSeq: number }> {
    const ref = decodeSessionSegmentKey(segmentKey);
    const segment = this.segmentRow(this.segmentIdentity(runId, segmentKey, ref).segmentId);
    return {
      eventCount: segment?.eventCount ?? 0,
      entryCount: segment?.entryCount ?? 0,
      lastEventSeq: segment?.eventCount ?? 0,
    };
  }

  readRunInput(runId: string): JsonValue | null {
    const row = this.readRunRow(runId);
    return row === undefined ? null : this.state.readJson(row.inputHash);
  }

  readRunFinalOutput(runId: string): JsonValue | null {
    const row = this.readRunRow(runId);
    return row?.finalOutputHash == null ? null : this.state.readJson(row.finalOutputHash);
  }

  readRunError(runId: string): string | null {
    const row = this.readRunRow(runId);
    return row?.errorHash == null ? null : this.readText(row.errorHash);
  }

  readTerminalData(runId: string): WorkflowRunTerminalData | null {
    const row = this.state.connection
      .prepare(
        `SELECT status, status_detail AS statusDetail, restart_number AS restartNumber
         FROM runs WHERE run_id = ?`,
      )
      .get(runId) as
      | { status?: unknown; statusDetail?: unknown; restartNumber?: unknown }
      | undefined;
    if (
      row === undefined ||
      !["completed", "failed", "timed_out", "cancelled"].includes(String(row.status)) ||
      typeof row.restartNumber !== "number"
    ) {
      return null;
    }
    return {
      runId,
      status: row.status as WorkflowRunTerminalData["status"],
      statusDetail: typeof row.statusDetail === "string" ? row.statusDetail : null,
      input: this.readRunInput(runId) as JsonValue,
      finalOutput: this.readRunFinalOutput(runId),
      error: this.readRunError(runId),
      restartNumber: row.restartNumber,
    };
  }

  readRunState(runId: string): WorkflowRunState | null {
    const row = this.readRunRow(runId);
    if (row === undefined) return null;
    return this.materializeRunState(row, this.readDefinition(row.definitionHash));
  }

  runRevision(runId: string): number {
    const row = this.state.connection
      .prepare(
        `SELECT resources.revision FROM resources
       JOIN runs ON runs.resource_id = resources.resource_id WHERE runs.run_id = ?`,
      )
      .get(runId) as { revision: number } | undefined;
    if (row === undefined) throw new Error(`Workflow run not found: ${runId}`);
    return row.revision;
  }

  readRun(runId: string, options: ReadWorkflowRunOptions = {}): LoadedWorkflowRun | null {
    const row = this.readRunRow(runId);
    if (row === undefined) return null;
    const snapshot = this.readDefinition(row.definitionHash);
    const state = this.materializeRunState(row, snapshot);
    const segments = this.segmentRows(runId).map((segment) => this.loadSegment(segment, state));
    const flat =
      segments.find((segment) => segment.kind === "origin" && segment.captureKey === null) ??
      emptySegment();
    return {
      runId,
      state,
      snapshot,
      ...(options.includeTrace === true ? { traceEvents: this.traceEvents(row) } : {}),
      sessionBinding: flat.binding,
      sessionEntries: flat.entries,
      sessionEvents: flat.events,
      sessionCapture: flat.capture,
      sessionIntegrity: flat.integrity,
      sessionSegments: segments,
      settingsScopes: this.settingsScopesForRunView(runId),
      followUpQueue: this.readFollowUpQueue(runId) ?? null,
    };
  }

  readRunViewCounts(runId: string): WorkflowRunViewCounts | null {
    const row = this.readRunRow(runId);
    if (row === undefined) return null;
    const segment = this.primaryOriginSegment(runId);
    const settingsOrigin = runId;
    const scalar = (sql: string, ...params: unknown[]): number => {
      const count = this.state.connection.prepare(sql).get(...params);
      return isCountRow(count) ? count.count : 0;
    };
    return {
      steps: scalar("SELECT count(*) AS count FROM run_steps WHERE run_id = ?", runId),
      trace: scalar("SELECT count(*) AS count FROM events WHERE resource_id = ?", row.resourceId),
      sessionEntries: segment?.entryCount ?? 0,
      sessionEvents: segment?.eventCount ?? 0,
      settings: scalar(
        `SELECT count(*) AS count FROM workflow_settings
         WHERE origin_run_id = ? OR active_run_id = ?`,
        settingsOrigin,
        runId,
      ),
      followUps: scalar(
        "SELECT count(*) AS count FROM workflow_follow_ups WHERE run_id = ?",
        runId,
      ),
      updates: scalar(
        `SELECT count(*) AS count FROM (
           SELECT 1 FROM workflow_updates u
           JOIN node_attempts a ON a.attempt_id = u.attempt_id
           WHERE a.run_id = ? GROUP BY u.update_type, u.update_key
         )`,
        runId,
      ),
      workflowMessages: this.workflowMessages.countForRun(runId),
    };
  }

  readRunView(runId: string, options: WorkflowRunViewReadOptions): WorkflowRunViewRead | null {
    const row = this.readRunRow(runId);
    if (row === undefined) return null;
    const snapshot = this.readDefinition(row.definitionHash);
    const steps = this.readStepRange(runId, options.steps);
    const visibleUpdates = this.readCurrentUpdates(runId, options.updates);
    const state = this.buildRunState(
      row,
      snapshot,
      this.readLatestSteps(runId),
      steps,
      visibleUpdates,
    );
    const segment = this.primaryOriginSegment(runId);
    const loadedSegment =
      segment === undefined
        ? emptySegment()
        : this.loadSegment(segment, state, {
            entries: options.sessionEntries,
            events: options.sessionEvents,
          });
    return {
      runId,
      state,
      snapshot,
      traceEvents: this.traceEvents(row, options.trace),
      sessionBinding: loadedSegment.binding,
      sessionEntries: loadedSegment.entries,
      sessionEvents: loadedSegment.events,
      sessionCapture: loadedSegment.capture,
      sessionIntegrity: loadedSegment.integrity,
      sessionSegments: this.segmentRows(runId).map((entry) =>
        this.segmentSummary(entry, row.status),
      ),
      settingsScopes: this.readSettingsScopeRange(runId, options.settings),
      followUpQueue: this.readFollowUpQueueRange(runId, options.followUps),
      graphSteps: this.readLatestSteps(runId, options.graphCursor),
      takenTransitions: this.readTakenTransitions(runId, options.graphCursor),
    };
  }

  traceCursorForStep(runId: string, stepCursor: number, traceTotal: number): number {
    const step = this.state.connection
      .prepare(
        `SELECT a.attempt_id AS attemptId, a.node_id AS nodeId
         FROM run_steps s JOIN node_attempts a ON a.attempt_id = s.attempt_id
         WHERE s.run_id = ? AND s.step_index = ?`,
      )
      .get(runId, stepCursor);
    if (!isRecord(step) || typeof step.attemptId !== "string" || typeof step.nodeId !== "string") {
      return Math.min(stepCursor, Math.max(0, traceTotal - 1));
    }
    const run = this.readRunRow(runId);
    if (run === undefined) return 0;
    const exactAttempt = this.state.connection
      .prepare(
        `SELECT e.resource_revision AS revision FROM events e
         JOIN blobs b ON b.blob_hash = e.payload_hash
         WHERE e.resource_id = ?
           AND json_extract(CAST(b.content AS TEXT), '$.attemptId') = ?
         ORDER BY e.resource_revision DESC LIMIT 1`,
      )
      .get(run.resourceId, step.attemptId);
    const matched = isRevisionRow(exactAttempt)
      ? exactAttempt
      : this.state.connection
          .prepare(
            `SELECT e.resource_revision AS revision FROM events e
             JOIN blobs b ON b.blob_hash = e.payload_hash
             WHERE e.resource_id = ?
               AND json_extract(CAST(b.content AS TEXT), '$.nodeId') = ?
             ORDER BY e.resource_revision DESC LIMIT 1`,
          )
          .get(run.resourceId, step.nodeId);
    if (!isRevisionRow(matched)) return Math.min(stepCursor, Math.max(0, traceTotal - 1));
    const index = this.state.connection
      .prepare(
        `SELECT count(*) - 1 AS count FROM events
         WHERE resource_id = ? AND resource_revision <= ?`,
      )
      .get(run.resourceId, matched.revision);
    return isCountRow(index) ? Math.max(0, index.count) : 0;
  }

  persistViewContent(runId: string, content: Buffer, mediaType: string): string {
    if (this.readRunRow(runId) === undefined) throw new Error(`Workflow run not found: ${runId}`);
    return this.state.transaction(() => {
      const hash = createHash("sha256").update(content).digest();
      this.state.connection
        .prepare(
          `INSERT INTO run_view_content(
             run_id, content_hash, media_type, byte_length, content, created_at
           ) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(run_id, content_hash, media_type) DO NOTHING`,
        )
        .run(runId, hash, mediaType, content.byteLength, content, Date.now());
      const stored = this.state.connection
        .prepare(
          `SELECT media_type AS mediaType, byte_length AS byteLength, content
           FROM run_view_content
           WHERE run_id = ? AND content_hash = ? AND media_type = ?`,
        )
        .get(runId, hash, mediaType);
      if (
        !isRecord(stored) ||
        stored.mediaType !== mediaType ||
        stored.byteLength !== content.byteLength ||
        !Buffer.isBuffer(stored.content) ||
        !stored.content.equals(content)
      ) {
        throw new Error("Run-scoped view content conflict");
      }
      return hash.toString("hex");
    });
  }

  readContentBlob(
    runId: string,
    digest: string,
    mediaType: string,
  ): { mediaType: string; content: Buffer } | undefined {
    if (!/^[0-9a-f]{64}$/u.test(digest)) return undefined;
    const stored = this.state.connection
      .prepare(
        `SELECT media_type AS mediaType, byte_length AS byteLength, content
         FROM run_view_content
         WHERE run_id = ? AND content_hash = ? AND media_type = ?`,
      )
      .get(runId, Buffer.from(digest, "hex"), mediaType);
    if (
      !isRecord(stored) ||
      stored.mediaType !== mediaType ||
      typeof stored.byteLength !== "number" ||
      !Buffer.isBuffer(stored.content) ||
      stored.content.byteLength !== stored.byteLength
    ) {
      return undefined;
    }
    return { mediaType, content: stored.content };
  }

  readDisplayState(runId: string): WorkflowRunDisplayState | null {
    const row = this.readRunRow(runId);
    if (row === undefined) return null;
    return {
      status: row.status as WorkflowRunState["status"],
      paused: row.paused === 1,
      error: row.errorHash === null ? null : this.readText(row.errorHash),
    };
  }

  readSessionReplayCheckpoint(runId: string, throughSequence: number): JsonValue | null {
    if (!Number.isSafeInteger(throughSequence) || throughSequence < 0) {
      throw new Error("Session replay checkpoint sequence must be a non-negative integer");
    }
    if (throughSequence === 0) return null;
    const row = this.state.connection
      .prepare(
        `SELECT event_seq AS eventSeq, state_hash AS stateHash
         FROM viewer_session_checkpoints
         WHERE run_id = ? AND event_seq <= ? ORDER BY event_seq DESC LIMIT 1`,
      )
      .get(runId, throughSequence);
    let checkpoint = reduceSessionEvents([], [], 0);
    if (isViewerSessionCheckpointRow(row)) {
      const saved = this.state.readJson(row.stateHash);
      if (!isTemporalSessionState(saved) || saved.throughSeq !== row.eventSeq) {
        throw new Error(`Viewer session checkpoint is invalid for ${runId}`);
      }
      checkpoint = saved;
    }
    if (checkpoint.throughSeq < throughSequence) {
      const events = this.sessionEventRecords(runId, checkpoint.throughSeq, throughSequence + 1);
      checkpoint = reduceSessionEventsFromCheckpoint([], events, throughSequence, checkpoint);
      checkpoint = boundedTemporalCheckpoint(checkpoint);
    }
    return parseJson(canonicalJson(checkpoint));
  }

  /** Read one child conversation segment summary for a piw selector. */
  readChildSessionSegmentSummary(runId: string, segmentKey: string): SessionSegmentSummary | null {
    const segment = this.childSegmentRow(runId, segmentKey);
    if (segment === undefined) return null;
    const status = this.readRunRow(runId)?.status ?? "running";
    return this.segmentSummary(segment, status);
  }

  /**
   * Counts for one child segment or one attempt range inside it. Entries use
   * the attempt's linked first/last range; events filter by owner attempt.
   */
  readChildSessionSegmentCounts(
    runId: string,
    segmentKey: string,
    attemptId?: string,
  ): { entries: number; events: number } | null {
    const selection = this.childSegmentSelection(runId, segmentKey, attemptId);
    if (selection === null) return null;
    return {
      entries: this.childEntryCount(selection),
      events: this.childEventCount(selection),
    };
  }

  /** Read one bounded child entry window from SQLite, never a live Pi session file. */
  readChildSessionSegmentEntries(
    runId: string,
    segmentKey: string,
    attemptId: string | undefined,
    range: WorkflowRunViewRange,
  ): WorkflowSessionEntryRecord[] {
    const selection = this.childSegmentSelection(runId, segmentKey, attemptId);
    if (selection === null) return [];
    return this.childEntryRecords(selection, range);
  }

  /** Read one bounded child event window from SQLite, never a live terminal or file. */
  readChildSessionSegmentEvents(
    runId: string,
    segmentKey: string,
    attemptId: string | undefined,
    range: WorkflowRunViewRange,
  ): WorkflowSessionEventRecord[] {
    const selection = this.childSegmentSelection(runId, segmentKey, attemptId);
    if (selection === null) return [];
    return this.childEventRecords(selection, range);
  }

  /**
   * Child replay checkpoint before one event page. Attempt ranges resume after
   * the sequence before their first event so the reducer does not report a
   * false gap for the shared segment's earlier attempts.
   */
  readChildSessionReplayCheckpoint(
    runId: string,
    request: { segmentKey: string; attemptId?: string; pageStart: number },
  ): JsonValue | null {
    if (!Number.isSafeInteger(request.pageStart) || request.pageStart < 0) {
      throw new Error("Session replay checkpoint page start must be a non-negative integer");
    }
    const selection = this.childSegmentSelection(runId, request.segmentKey, request.attemptId);
    if (selection === null) return null;
    const first = this.childEventSeqAt(selection, 0);
    if (first === null) return null;
    const base = first > 1 ? first - 1 : 0;
    const target =
      request.pageStart === 0
        ? base
        : (this.childEventSeqAt(selection, request.pageStart - 1) ?? 0);
    if (target === 0) return null;
    let checkpoint =
      base > 0
        ? {
            throughSeq: base,
            messages: [],
            tools: [],
            settledEntryIds: [],
            diagnostics: [],
          }
        : reduceSessionEvents([], [], 0);
    if (target > checkpoint.throughSeq) {
      const events = this.childEventRecordsBetween(selection, checkpoint.throughSeq, target);
      checkpoint = reduceSessionEventsFromCheckpoint([], events, target, checkpoint);
    }
    checkpoint = boundedTemporalCheckpoint(checkpoint);
    return parseJson(canonicalJson(checkpoint));
  }

  private childSegmentRow(runId: string, segmentKey: string): SegmentRow | undefined {
    const ref = decodeSessionSegmentKey(segmentKey);
    if (ref.kind !== "child" && ref.kind !== "childSession") return undefined;
    const row = this.segmentRow(segmentIdFor(runId, segmentKey));
    if (
      row === undefined ||
      row.runId !== runId ||
      row.kind !== "child" ||
      row.captureKey !== segmentKey
    ) {
      return undefined;
    }
    return row;
  }

  private childSegmentSelection(
    runId: string,
    segmentKey: string,
    attemptId: string | undefined,
  ): ChildSegmentPageSelection | null {
    const segment = this.childSegmentRow(runId, segmentKey);
    if (segment === undefined) return null;
    const status = this.readRunRow(runId)?.status ?? "running";
    const summary = this.segmentSummary(segment, status);
    if (attemptId !== undefined) {
      const linked =
        segment.attemptId === attemptId ||
        summary.attempts.some((attempt) => attempt.attemptId === attemptId);
      if (!linked) {
        throw new Error(
          `Attempt ${attemptId} is not linked to child conversation segment ${segmentKey}`,
        );
      }
    }
    return { segment, summary, attemptId };
  }

  private childAttemptEntryRange(
    segment: SegmentRow,
    attemptId: string,
  ): { low: number; high: number } | null {
    const rows = this.state.connection
      .prepare(
        `SELECT role, entry_id AS entryId FROM attempt_entries
         WHERE attempt_id = ? AND segment_id = ? AND role IN ('first', 'last')`,
      )
      .all(attemptId, segment.segmentId)
      .filter(
        (row): row is { role: string; entryId: string } =>
          isRecord(row) && typeof row.role === "string" && typeof row.entryId === "string",
      );
    const firstId = rows.find((row) => row.role === "first")?.entryId;
    const lastId = rows.find((row) => row.role === "last")?.entryId;
    if (firstId === undefined || lastId === undefined) return null;
    const seqOf = (entryId: string): number | undefined => {
      const row = this.state.connection
        .prepare(
          `SELECT entry_seq AS seq FROM session_entries
           WHERE segment_id = ? AND entry_id = ? AND owner_kind = 'step' AND owner_attempt_id = ?`,
        )
        .get(segment.segmentId, entryId, attemptId);
      return isRecord(row) && typeof row.seq === "number" ? row.seq : undefined;
    };
    const first = seqOf(firstId);
    const last = seqOf(lastId);
    if (first === undefined || last === undefined) return null;
    return { low: Math.min(first, last), high: Math.max(first, last) };
  }

  private childEntryPredicate(selection: ChildSegmentPageSelection): {
    where: string;
    params: unknown[];
  } {
    if (selection.attemptId === undefined) {
      return { where: "segment_id = ?", params: [selection.segment.segmentId] };
    }
    const range = this.childAttemptEntryRange(selection.segment, selection.attemptId);
    if (range === null) {
      return {
        where: "segment_id = ? AND 1 = 0",
        params: [selection.segment.segmentId],
      };
    }
    return {
      where:
        "segment_id = ? AND owner_kind = 'step' AND owner_attempt_id = ? AND entry_seq BETWEEN ? AND ?",
      params: [selection.segment.segmentId, selection.attemptId, range.low, range.high],
    };
  }

  private childEventPredicate(selection: ChildSegmentPageSelection): {
    where: string;
    params: unknown[];
  } {
    if (selection.attemptId === undefined) {
      return { where: "segment_id = ?", params: [selection.segment.segmentId] };
    }
    return {
      where: "segment_id = ? AND owner_kind = 'step' AND owner_attempt_id = ?",
      params: [selection.segment.segmentId, selection.attemptId],
    };
  }

  private childEntryCount(selection: ChildSegmentPageSelection): number {
    const predicate = this.childEntryPredicate(selection);
    const row = this.state.connection
      .prepare(`SELECT count(*) AS count FROM session_entries WHERE ${predicate.where}`)
      .get(...predicate.params);
    return isCountRow(row) ? row.count : 0;
  }

  private childEventCount(selection: ChildSegmentPageSelection): number {
    const predicate = this.childEventPredicate(selection);
    const row = this.state.connection
      .prepare(`SELECT count(*) AS count FROM session_events WHERE ${predicate.where}`)
      .get(...predicate.params);
    return isCountRow(row) ? row.count : 0;
  }

  private childEventSeqAt(selection: ChildSegmentPageSelection, offset: number): number | null {
    const predicate = this.childEventPredicate(selection);
    const row = this.state.connection
      .prepare(
        `SELECT event_seq AS seq FROM session_events
         WHERE ${predicate.where} ORDER BY event_seq LIMIT 1 OFFSET ?`,
      )
      .get(...predicate.params, offset);
    return isRecord(row) && typeof row.seq === "number" ? row.seq : null;
  }

  private childEntryRecords(
    selection: ChildSegmentPageSelection,
    range: WorkflowRunViewRange,
  ): WorkflowSessionEntryRecord[] {
    if (range.limit <= 0) return [];
    const predicate = this.childEntryPredicate(selection);
    return this.state.connection
      .prepare(
        `SELECT entry_seq AS entrySeq, entry_hash AS entryHash,
                owner_kind AS ownerKind, owner_node_id AS ownerNodeId,
                owner_attempt_id AS ownerAttemptId, recorded_at AS recordedAt
         FROM session_entries WHERE ${predicate.where}
         ORDER BY entry_seq LIMIT ? OFFSET ?`,
      )
      .all(...predicate.params, range.limit, range.start)
      .filter(isSessionEntryRow)
      .map((row) => ({
        seq: row.entrySeq,
        at: new Date(row.recordedAt).toISOString(),
        entry: this.state.readJson(row.entryHash) as Record<string, unknown>,
        owner: sessionOwnerFromColumns(row.ownerKind, row.ownerNodeId, row.ownerAttemptId),
      }));
  }

  private childEventRecords(
    selection: ChildSegmentPageSelection,
    range: WorkflowRunViewRange,
  ): WorkflowSessionEventRecord[] {
    if (range.limit <= 0) return [];
    const predicate = this.childEventPredicate(selection);
    return this.state.connection
      .prepare(
        `SELECT event_seq AS eventSeq, event_type AS eventType,
                owner_kind AS ownerKind, owner_node_id AS ownerNodeId,
                owner_attempt_id AS ownerAttemptId, turn_id AS turnId, message_id AS messageId,
                tool_call_id AS toolCallId, payload_hash AS payloadHash,
                recorded_at AS recordedAt
         FROM session_events WHERE ${predicate.where}
         ORDER BY event_seq LIMIT ? OFFSET ?`,
      )
      .all(...predicate.params, range.limit, range.start)
      .filter(isSessionEventRow)
      .map((row) => ({
        seq: row.eventSeq,
        at: new Date(row.recordedAt).toISOString(),
        owner: sessionOwnerFromColumns(row.ownerKind, row.ownerNodeId, row.ownerAttemptId),
        ...(row.turnId === null ? {} : { turnId: row.turnId }),
        ...(row.messageId === null ? {} : { messageId: row.messageId }),
        ...(row.toolCallId === null ? {} : { toolCallId: row.toolCallId }),
        type: row.eventType,
        payload: this.state.readJson(row.payloadHash) as Record<string, unknown>,
      }));
  }

  private childEventRecordsBetween(
    selection: ChildSegmentPageSelection,
    afterSequence: number,
    throughSequence: number,
  ): WorkflowSessionEventRecord[] {
    const predicate = this.childEventPredicate(selection);
    return this.state.connection
      .prepare(
        `SELECT event_seq AS eventSeq, event_type AS eventType,
                owner_kind AS ownerKind, owner_node_id AS ownerNodeId,
                owner_attempt_id AS ownerAttemptId, turn_id AS turnId, message_id AS messageId,
                tool_call_id AS toolCallId, payload_hash AS payloadHash,
                recorded_at AS recordedAt
         FROM session_events
         WHERE ${predicate.where} AND event_seq > ? AND event_seq <= ?
         ORDER BY event_seq`,
      )
      .all(...predicate.params, afterSequence, throughSequence)
      .filter(isSessionEventRow)
      .map((row) => ({
        seq: row.eventSeq,
        at: new Date(row.recordedAt).toISOString(),
        owner: sessionOwnerFromColumns(row.ownerKind, row.ownerNodeId, row.ownerAttemptId),
        ...(row.turnId === null ? {} : { turnId: row.turnId }),
        ...(row.messageId === null ? {} : { messageId: row.messageId }),
        ...(row.toolCallId === null ? {} : { toolCallId: row.toolCallId }),
        type: row.eventType,
        payload: this.state.readJson(row.payloadHash) as Record<string, unknown>,
      }));
  }

  listRuns(options: ReadWorkflowRunOptions = {}): LoadedWorkflowRun[] {
    const rows = this.state.connection
      .prepare("SELECT run_id AS runId FROM runs ORDER BY created_at DESC, run_id DESC")
      .all();
    const loaded: LoadedWorkflowRun[] = [];
    for (const row of rows) {
      /* istanbul ignore if -- exact schema and internal query shape */
      if (!isRunIdRow(row)) continue;
      const run = this.readRun(row.runId, options);
      if (run !== null) loaded.push(run);
    }
    return loaded;
  }

  readLastTraceEvent(runId: string): WorkflowTraceEvent | null {
    const run = this.readRunRow(runId);
    if (run === undefined) return null;
    const last = this.traceEvents(run).at(-1);
    /* istanbul ignore if -- every durable run has a creation event */
    if (last === undefined) throw new Error("Workflow run has no creation event");
    return last;
  }

  private contextFor(runId: string): RunContext {
    let context = this.contexts.get(runId);
    if (context === undefined) {
      context = { revision: this.resourceRevision(runId), lock: Promise.resolve() };
      this.contexts.set(runId, context);
    }
    return context;
  }

  private async withRunLock<T>(runId: string, operation: () => Promise<T>): Promise<T> {
    const context = this.contextFor(runId);
    const prior = context.lock;
    let release: (() => void) | undefined;
    context.lock = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prior;
    try {
      return await operation();
    } finally {
      release?.();
    }
  }

  private assertSessionWriteAuthority(runId: string): void {
    const run = this.requireRunRow(runId);
    if (this.allowServerSessionRecording) return;
    this.assertWriteAuthority(run, this.contextFor(runId).revision);
  }

  private resourceRevision(runId: string): number {
    const run = this.requireRunRow(runId);
    return this.requireResourceRevision(run.resourceId);
  }

  private requireResourceRevision(resourceId: string): number {
    const row = this.state.connection
      .prepare("SELECT revision FROM resources WHERE resource_id = ?")
      .get(resourceId);
    /* istanbul ignore if -- exact schema and internal query shape */
    if (!isRevisionRow(row)) throw new Error(`Resource is missing: ${resourceId}`);
    return row.revision;
  }

  private bumpResource(resourceId: string, expectedRevision: number, now: number): void {
    const result = this.state.connection
      .prepare(
        `UPDATE resources SET revision = revision + 1, updated_at = ?
         WHERE resource_id = ? AND revision = ?`,
      )
      .run(now, resourceId, expectedRevision);
    if (result.changes !== 1) throw new Error("Resource revision conflict");
  }

  /**
   * Operator authority: a run may be changed without its claim only while no
   * runner owns it. A live owner is a refusal, never an override, so the
   * operator surface cannot race a runner that is still writing attempt rows.
   * An expired lease is not a live claim, because claim acquisition tolerates
   * one and a crashed runner leaves its owner id behind.
   */
  private assertUnclaimedRun(run: RunRow): void {
    const lease = this.state.connection
      .prepare(
        "SELECT owner_id AS ownerId, expires_at AS expiresAt FROM leases WHERE resource_id = ?",
      )
      .get(run.resourceId);
    /* istanbul ignore if -- exact schema and internal query shape */
    if (!isRecord(lease)) throw new Error("Workflow run lease is missing");
    const claim = coAgentRunClaim(lease);
    if (claim !== null) {
      const expiry =
        claim.expiresAt === null
          ? "whose lease records no expiry"
          : `until ${new Date(claim.expiresAt).toISOString()}`;
      throw new Error(
        `Workflow run ${run.runId} is still claimed by ${claim.ownerId} ${expiry}; the operator surface never overrides a run claim while that lease is live`,
      );
    }
  }

  /**
   * Terminal cleanup close authority: the live run/control claim when one is
   * available, otherwise an already terminal run whose lease is not live.
   * Another runner's live claim is always refused.
   */
  private assertTerminalCleanupAuthority(run: RunRow, expectedRevision: number): void {
    const authority = this.authorityProvider?.(run.runId);
    if (authority !== undefined) {
      this.assertWriteAuthority(run, expectedRevision);
      return;
    }
    if (!isTerminalRunStatus(run.status)) {
      throw new ClaimLostError(run.runId, "missingAuthority");
    }
    const lease = this.state.connection
      .prepare(
        "SELECT owner_id AS ownerId, expires_at AS expiresAt FROM leases WHERE resource_id = ?",
      )
      .get(run.resourceId);
    if (!isRecord(lease)) throw new Error("Workflow run lease is missing");
    const now = Date.now();
    const ownerLive =
      typeof lease.ownerId === "string" &&
      lease.ownerId.length > 0 &&
      (typeof lease.expiresAt !== "number" || lease.expiresAt > now);
    if (ownerLive) {
      throw new Error(
        `Workflow run ${run.runId} is still claimed by ${String(lease.ownerId)}; terminal cleanup cannot close its co-agent attempts while another owner is live`,
      );
    }
    const actualRevision = this.requireResourceRevision(run.resourceId);
    if (actualRevision !== expectedRevision) {
      throw new Error(
        `Workflow run revision conflict: expected ${expectedRevision}, got ${actualRevision}`,
      );
    }
  }

  private assertWriteAuthority(run: RunRow, expectedRevision: number): void {
    const lease = this.state.connection
      .prepare(
        `SELECT generation, owner_type AS ownerType, owner_id AS ownerId,
                token_hash AS tokenHash, expires_at AS expiresAt
         FROM leases WHERE resource_id = ?`,
      )
      .get(run.resourceId);
    /* istanbul ignore if -- exact schema and internal query shape */
    if (!isLeaseAuthorityRow(lease)) throw new Error("Workflow run lease is missing");

    if (lease.ownerId !== null || this.authorityProvider !== undefined) {
      const authority = this.authorityProvider?.(run.runId);
      if (authority === undefined) {
        throw new ClaimLostError(run.runId, "missingAuthority");
      }
      const now = Date.now();
      if (lease.expiresAt === null || lease.expiresAt <= now) {
        throw new ClaimLostError(run.runId, "expired");
      }
      if (authority.ownerType !== lease.ownerType || authority.ownerId !== lease.ownerId) {
        throw new ClaimLostError(run.runId, "ownerChanged");
      }
      if (lease.tokenHash === null || !lease.tokenHash.equals(tokenHash(authority.token))) {
        throw new ClaimLostError(run.runId, "tokenChanged");
      }
      if (authority.generation !== lease.generation) {
        throw new ClaimLostError(run.runId, "generationChanged");
      }
      const leaseMs = authority.leaseMs ?? 30_000;
      if (!Number.isInteger(leaseMs) || leaseMs <= 0) {
        throw new Error("Workflow run authority lease duration must be a positive integer");
      }
      const renewal = this.state.connection
        .prepare(
          `UPDATE leases SET heartbeat_at = ?, expires_at = ?
           WHERE resource_id = ? AND owner_type = ? AND owner_id = ?
             AND token_hash = ? AND generation = ? AND expires_at > ?`,
        )
        .run(
          now,
          now + leaseMs,
          run.resourceId,
          authority.ownerType,
          authority.ownerId,
          tokenHash(authority.token),
          authority.generation,
          now,
        );
      /* istanbul ignore if -- BEGIN IMMEDIATE keeps the checked lease stable */
      if (renewal.changes !== 1) {
        throw new ClaimLostError(run.runId, "expired");
      }
    }

    const actualRevision = this.requireResourceRevision(run.resourceId);
    if (actualRevision !== expectedRevision) {
      throw new Error(
        `Workflow run revision conflict: expected ${expectedRevision}, got ${actualRevision}`,
      );
    }
  }

  private persistRunState(
    run: RunRow,
    state: WorkflowRunState,
    expectedRevision: number,
    now: number,
  ): void {
    this.bumpResource(run.resourceId, expectedRevision - 1, now);
    const finalOutputHash =
      state.finalOutput === undefined ? null : this.state.putJson(state.finalOutput, now);
    const errorHash = state.error === undefined ? null : this.state.putText(state.error, now);
    const update = this.state.connection
      .prepare(
        `UPDATE runs
         SET title = ?, status = ?, paused = ?, status_detail = ?,
             final_output_hash = ?, error_hash = ?, updated_at = ?, finished_at = ?
         WHERE run_id = ?`,
      )
      .run(
        state.runTitle ?? null,
        state.status,
        state.paused === true ? 1 : 0,
        state.statusDetail ?? null,
        finalOutputHash,
        errorHash,
        now,
        state.finishedAt === undefined ? null : Date.parse(state.finishedAt),
        state.runId,
      );
    if (update.changes !== 1) throw new Error(`Workflow run is missing: ${state.runId}`);
    if (state.paused || ["completed", "failed", "cancelled"].includes(state.status)) {
      closeRunTime(this.state, state.runId);
    }
    if (state.status !== "running" && state.status !== run.status) {
      this.enqueueRunSettlementEffect(run.resourceId, expectedRevision, state, now);
    }
  }

  private enqueueRunSettlementEffect(
    runResourceId: string,
    sourceRevision: number,
    state: WorkflowRunState,
    now: number,
  ): void {
    if (
      this.state.connection.prepare("SELECT 1 FROM run_queue WHERE run_id = ?").get(state.runId) ===
      undefined
    ) {
      return;
    }
    const effectType = state.status === "waiting" ? "run.park_queue" : "run.settle_queue";
    const idempotencyKey = `${state.runId}:${state.status}`;
    const effectId = `effect-${createHash("sha256")
      .update(`${runResourceId}\0${effectType}\0${idempotencyKey}`)
      .digest("hex")
      .slice(0, 40)}`;
    if (
      this.state.connection.prepare("SELECT 1 FROM effects WHERE effect_id = ?").get(effectId) !==
      undefined
    ) {
      return;
    }
    const effectResourceId = resourceIdFor("effect", effectId);
    const payloadHash = this.state.putJson({ runId: state.runId, status: state.status }, now);
    this.state.connection
      .prepare(
        `INSERT INTO resources(
           resource_id, resource_type, aggregate_key, revision, created_at, updated_at
         ) VALUES (?, 'effect', ?, 1, ?, ?)`,
      )
      .run(effectResourceId, effectId, now, now);
    this.state.connection
      .prepare("INSERT INTO leases(resource_id, generation) VALUES (?, 0)")
      .run(effectResourceId);
    this.state.connection
      .prepare(
        `INSERT INTO effects(
           effect_id, resource_id, source_resource_id, source_revision,
           effect_type, idempotency_key, payload_hash, owner_scope,
           status, attempt_count, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'run', 'pending', 0, ?, ?)`,
      )
      .run(
        effectId,
        effectResourceId,
        runResourceId,
        sourceRevision,
        effectType,
        idempotencyKey,
        payloadHash,
        now,
        now,
      );
    insertGenericEvent(
      this.state,
      effectResourceId,
      1,
      "effect.created",
      "system",
      null,
      payloadHash,
      now,
    );
  }

  private viewerInspectorTargets(runId: string): ViewerDeltaDraft[] {
    const settings = this.state.connection
      .prepare(
        `SELECT s.scope_id AS scopeId, s.resource_id AS resourceId,
                s.origin_run_id AS originRunId, s.active_run_id AS activeRunId,
                s.mount_path AS mountPath, s.invocation,
                s.current_hash AS currentHash, r.revision,
                s.created_at AS createdAt, s.updated_at AS updatedAt
         FROM workflow_settings s
         JOIN resources r ON r.resource_id = s.resource_id
         WHERE s.active_run_id = ?
         ORDER BY s.mount_path, s.invocation`,
      )
      .all(runId)
      .filter(isSettingsScopeRow)
      .map((row) => ({
        scopeId: row.scopeId,
        mountPath: row.mountPath,
        invocation: row.invocation,
        changeNumber: row.revision,
        settingsHash: row.currentHash.toString("hex"),
      }));
    const settingsStart = Math.max(0, settings.length - VIEWER_PAGE_SIZE);
    const followUps = this.state.connection
      .prepare(`${FOLLOW_UP_ROW_SELECT} WHERE f.run_id = ? ORDER BY f.order_number`)
      .all(runId)
      .filter(isFollowUpRow)
      .map((row) => ({
        followUpId: row.followUpId,
        order: row.orderNumber,
        state: row.status,
        source: row.sourceType,
      }));
    const followUpStart = Math.max(0, followUps.length - VIEWER_PAGE_SIZE);
    return [
      {
        targetType: "inspector",
        targetKey: "settings",
        patch: [
          {
            op: "replace",
            path: "/settingsScopes",
            value: parseJson(canonicalJson(settings.slice(settingsStart))),
          },
          { op: "replace", path: "/settingsStart", value: settingsStart },
          { op: "replace", path: "/settingsTotal", value: settings.length },
        ],
      },
      {
        targetType: "inspector",
        targetKey: "follow-ups",
        patch: [
          {
            op: "replace",
            path: "/followUpQueue",
            value: parseJson(canonicalJson({ items: followUps.slice(followUpStart) })),
          },
          { op: "replace", path: "/followUpStart", value: followUpStart },
          { op: "replace", path: "/followUpTotal", value: followUps.length },
        ],
      },
    ];
  }

  private initializeRunSettingsAndFollowUps(
    state: WorkflowRunState,
    initialSettings: InitialWorkflowSettingsScope[],
    now: number,
  ): void {
    const existing = this.state.connection
      .prepare("SELECT COUNT(*) AS count FROM workflow_settings WHERE active_run_id = ?")
      .get(state.runId);
    const hasSettings = isCountRow(existing) && existing.count > 0;
    if (hasSettings) return;
    for (const scope of initialSettings) {
      const originRunId = state.runId;
      const scopeId = workflowSettingsScopeId(originRunId, scope.mountPath, scope.invocation);
      const resourceId = this.mutations.ensureResource("settings", scopeId, now);
      const settingsHash = this.state.putJson(scope.settings, now);
      this.state.connection
        .prepare(
          `INSERT INTO workflow_settings(
             scope_id, resource_id, origin_run_id, active_run_id, mount_path, invocation,
             initial_hash, current_hash, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(scope_id) DO NOTHING`,
        )
        .run(
          scopeId,
          resourceId,
          originRunId,
          state.runId,
          scope.mountPath,
          scope.invocation,
          settingsHash,
          settingsHash,
          now,
          now,
        );
    }
  }

  private requireRunAcceptsSettings(runId: string, allowWaiting: boolean): void {
    const row = this.state.connection
      .prepare("SELECT status FROM runs WHERE run_id = ?")
      .get(runId);
    if (!isStatusRow(row)) throw new Error(`Workflow run is missing: ${runId}`);
    if (row.status !== "running" && !(allowWaiting && row.status === "waiting")) {
      throw new Error(`Workflow run ${runId} does not accept changes with status ${row.status}`);
    }
  }

  private verifySettingsProjections(runId: string): void {
    const scopes = this.state.connection
      .prepare(
        `SELECT s.scope_id AS scopeId, s.initial_hash AS initialHash,
                s.current_hash AS currentHash, r.revision
         FROM workflow_settings s
         JOIN resources r ON r.resource_id = s.resource_id
         WHERE s.active_run_id = ?`,
      )
      .all(runId);
    for (const value of scopes) {
      if (!isSettingsProjectionRow(value)) {
        throw new Error("Workflow settings projection row is invalid");
      }
      let current = this.state.readJson(value.initialHash);
      let currentHash = value.initialHash;
      const changes = this.state.connection
        .prepare(
          `SELECT change_number AS changeNumber, patch_hash AS patchHash,
                  before_hash AS beforeHash, after_hash AS afterHash
           FROM workflow_setting_changes WHERE scope_id = ? ORDER BY change_number`,
        )
        .all(value.scopeId);
      let expected = 1;
      for (const change of changes) {
        if (!isSettingsProjectionChangeRow(change) || change.changeNumber !== expected) {
          throw new Error(`Workflow settings changes are not contiguous for ${value.scopeId}`);
        }
        if (!change.beforeHash.equals(currentHash)) {
          throw new Error(`Workflow settings change has a wrong old value for ${value.scopeId}`);
        }
        current = applyJsonPatch(current, this.state.readJson(change.patchHash));
        currentHash = createHash("sha256").update(canonicalJson(current)).digest();
        if (!currentHash.equals(change.afterHash)) {
          throw new Error(`Workflow settings change has a wrong new value for ${value.scopeId}`);
        }
        expected += 1;
      }
      if (value.revision !== expected - 1 || !value.currentHash.equals(currentHash)) {
        throw new Error(
          `Workflow settings projection does not match saved changes for ${value.scopeId}`,
        );
      }
    }
  }

  private settingsScopeRow(scopeId: string): SettingsScopeRow | undefined {
    const row = this.state.connection
      .prepare(
        `SELECT s.scope_id AS scopeId, s.resource_id AS resourceId,
                s.origin_run_id AS originRunId, s.active_run_id AS activeRunId,
                s.mount_path AS mountPath, s.invocation,
                s.current_hash AS currentHash, r.revision,
                s.created_at AS createdAt, s.updated_at AS updatedAt
         FROM workflow_settings s
         JOIN resources r ON r.resource_id = s.resource_id
         WHERE s.scope_id = ?`,
      )
      .get(scopeId);
    return isSettingsScopeRow(row) ? row : undefined;
  }

  private requireSettingsScopeRow(scopeId: string): SettingsScopeRow {
    const row = this.settingsScopeRow(scopeId);
    if (row === undefined) throw new Error(`Workflow settings scope not found: ${scopeId}`);
    return row;
  }

  private settingsScopeRecord(
    row: SettingsScopeRow,
    changeNumber = row.revision,
    settingsHash = row.currentHash,
  ): WorkflowSettingsScopeRecord {
    return {
      scopeId: row.scopeId,
      originRunId: row.originRunId,
      activeRunId: row.activeRunId,
      mountPath: row.mountPath,
      invocation: row.invocation,
      changeNumber,
      settings: this.state.readJson(settingsHash),
      settingsHash: settingsHash.toString("hex"),
      createdAt: new Date(row.createdAt).toISOString(),
      updatedAt: new Date(row.updatedAt).toISOString(),
    };
  }

  private settingsChangeRow(scopeId: string, requestId: string): SettingsChangeRow | undefined {
    const row = this.state.connection
      .prepare(
        `SELECT change_id AS changeId, scope_id AS scopeId, request_id AS requestId,
                change_number AS changeNumber, actor_type AS actorType, actor_id AS actorId,
                source_type AS sourceType, patch_hash AS patchHash,
                before_hash AS beforeHash, after_hash AS afterHash,
                accepted_at AS acceptedAt
         FROM workflow_setting_changes WHERE scope_id = ? AND request_id = ?`,
      )
      .get(scopeId, requestId);
    return isSettingsChangeRow(row) ? row : undefined;
  }

  private settingsChangeRecord(row: SettingsChangeRow): WorkflowSettingsChangeRecord {
    return {
      changeId: row.changeId,
      scopeId: row.scopeId,
      requestId: row.requestId,
      changeNumber: row.changeNumber,
      actor: {
        type: assertActorType(row.actorType),
        ...(row.actorId !== null ? { id: row.actorId } : {}),
      },
      source: row.sourceType,
      patch: validateJsonPatch(this.state.readJson(row.patchHash)),
      beforeHash: row.beforeHash.toString("hex"),
      afterHash: row.afterHash.toString("hex"),
      acceptedAt: new Date(row.acceptedAt).toISOString(),
    };
  }

  private assertSameSettingsChange(
    row: SettingsChangeRow,
    request: WorkflowSettingsChangeRequest,
    patchDigest: Buffer,
  ): void {
    if (
      !row.patchHash.equals(patchDigest) ||
      row.actorType !== request.actor.type ||
      row.actorId !== (request.actor.id ?? null) ||
      row.sourceType !== request.source
    ) {
      throw new Error(`Workflow settings request ID was reused with different content`);
    }
  }

  private followUpRowByRequest(runId: string, requestId: string): FollowUpRow | undefined {
    const row = this.state.connection
      .prepare(`${FOLLOW_UP_ROW_SELECT} WHERE f.run_id = ? AND f.request_id = ?`)
      .get(runId, requestId);
    return isFollowUpRow(row) ? row : undefined;
  }

  private followUpRow(followUpId: string): FollowUpRow | undefined {
    const row = this.state.connection
      .prepare(`${FOLLOW_UP_ROW_SELECT} WHERE f.follow_up_id = ?`)
      .get(followUpId);
    return isFollowUpRow(row) ? row : undefined;
  }

  private requireFollowUpRow(followUpId: string): FollowUpRow {
    const row = this.followUpRow(followUpId);
    if (row === undefined) throw new Error(`Workflow follow-up not found: ${followUpId}`);
    return row;
  }

  private followUpRecord(row: FollowUpRow): WorkflowFollowUpRecord {
    return {
      followUpId: row.followUpId,
      runId: row.runId,
      requestId: row.requestId,
      order: row.orderNumber,
      targetSessionId: row.targetSessionId,
      actor: {
        type: assertActorType(row.actorType),
        ...(row.actorId !== null ? { id: row.actorId } : {}),
      },
      source: row.sourceType,
      prompt: this.readText(row.promptHash),
      state: assertFollowUpState(row.status),
      ...(row.reasonHash !== null ? { reason: this.readText(row.reasonHash) } : {}),
      createdAt: new Date(row.createdAt).toISOString(),
      updatedAt: new Date(row.updatedAt).toISOString(),
    };
  }

  private assertSameFollowUp(row: FollowUpRow, request: WorkflowQueueFollowUpRequest): void {
    const promptHash = createHash("sha256").update(request.prompt).digest();
    if (
      !row.promptHash.equals(promptHash) ||
      row.targetSessionId !== request.targetSessionId ||
      row.actorType !== request.actor.type ||
      row.actorId !== (request.actor.id ?? null) ||
      row.sourceType !== request.source
    ) {
      throw new Error("Workflow follow-up request ID was reused with different content");
    }
  }

  private assertFollowUpRemovalAuthority(
    row: FollowUpRow,
    actor: MutationActor,
    source: string,
  ): void {
    if (actor.type === "human") return;
    if (
      (actor.type === "session" || actor.type === "resource_manager") &&
      row.actorType === actor.type &&
      row.actorId === (actor.id ?? null) &&
      row.sourceType === source
    ) {
      return;
    }
    throw new Error("Workflow follow-up can be removed only by its source or a verified human");
  }

  private nextFollowUpOrder(runId: string): number {
    const row = this.state.connection
      .prepare(
        `SELECT COALESCE(MAX(order_number), 0) + 1 AS nextOrder
         FROM workflow_follow_ups WHERE run_id = ?`,
      )
      .get(runId);
    if (!isNextOrderRow(row)) throw new Error("Could not allocate workflow follow-up order");
    return row.nextOrder;
  }

  private assertSettingsRouteCurrent(
    event: WorkflowTraceEventDraft,
    snapshot: WorkflowDefinitionSnapshot,
  ): void {
    if (event.type !== "node_finished" || event.nodeId === undefined) return;
    if (snapshot.nodes[event.nodeId]?.settingsRoute !== true) return;
    const scopeId = event.payload.settingsScopeId;
    const changeNumber = event.payload.settingsChangeNumber;
    if (typeof scopeId !== "string" || typeof changeNumber !== "number") {
      throw new Error(`Settings route ${event.nodeId} has no saved settings binding`);
    }
    const scope = this.requireSettingsScopeRow(scopeId);
    if (scope.revision !== changeNumber) {
      throw new StaleResourceError(
        `Settings route ${event.nodeId} used change ${changeNumber}, current change is ${scope.revision}`,
      );
    }
  }

  private transitionFollowUpsForRunState(
    state: WorkflowRunState,
    _event: WorkflowTraceEventDraft,
    now: number,
  ): void {
    if (state.status === "running" || state.status === "waiting" || state.status === "completed") {
      return;
    }
    const rows = this.state.connection
      .prepare(
        `${FOLLOW_UP_ROW_SELECT}
         WHERE f.run_id = ? AND f.status = 'queued'`,
      )
      .all(state.runId)
      .filter(isFollowUpRow);
    for (const row of rows) {
      const reason = state.error ?? `Workflow ended with status ${state.status}`;
      const reasonHash = this.state.putText(reason, now);
      const update = this.state.connection
        .prepare(
          `UPDATE workflow_follow_ups
           SET status = 'cancelled', reason_hash = ?, updated_at = ?
           WHERE follow_up_id = ? AND status = 'queued'`,
        )
        .run(reasonHash, now, row.followUpId);
      if (update.changes !== 1) continue;
      this.workflowMessages.cancelPendingForSource(row.followUpId, "followUp", now);
      this.bumpResource(row.resourceId, row.revision, now);
      insertGenericEvent(
        this.state,
        row.resourceId,
        row.revision + 1,
        "follow-up.cancelled",
        "system",
        null,
        this.state.putJson({ runId: state.runId, status: state.status, reason }, now),
        now,
      );
    }
  }

  private syncNodeAttempts(
    state: WorkflowRunState,
    snapshot: WorkflowDefinitionSnapshot,
    now: number,
  ): void {
    for (const step of state.steps) {
      closeAttemptTime(this.state, step.attemptId);
      const promptEntryId = this.findAttemptPromptEntry(state.runId, step.attemptId);
      const promptHash =
        promptEntryId === undefined && step.prompt !== null
          ? this.state.putText(step.prompt, now)
          : null;
      const receipt = attemptReceipt(step);
      const receiptHash =
        Object.keys(receipt).length === 0 ? null : this.state.putJson(receipt, now);
      const outputHash = step.output === undefined ? null : this.state.putJson(step.output, now);
      const errorHash = step.error === undefined ? null : this.state.putText(step.error, now);
      const existing = this.state.connection
        .prepare("SELECT attempt_id AS attemptId FROM node_attempts WHERE attempt_id = ?")
        .get(step.attemptId);
      if (existing === undefined) {
        const attemptNumber = this.nextAttemptNumber(state.runId, step.nodeId);
        this.state.connection
          .prepare(
            `INSERT INTO node_attempts(
               attempt_id, run_id, node_id, attempt_number, node_type, status,
               prompt_hash, output_hash, receipt_hash, error_hash,
               settings_scope_id, settings_change_number, settings_hash,
               started_at, finished_at, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            step.attemptId,
            state.runId,
            step.nodeId,
            attemptNumber,
            step.nodeType,
            outcomeStatus(step.outcome),
            promptHash,
            outputHash,
            receiptHash,
            errorHash,
            step.settingsScopeId ?? null,
            step.settingsChangeNumber ?? null,
            step.settingsHash === undefined ? null : Buffer.from(step.settingsHash, "hex"),
            Date.parse(step.startedAt),
            Date.parse(step.finishedAt),
            Date.parse(step.startedAt),
            now,
          );
      } else {
        this.state.connection
          .prepare(
            `UPDATE node_attempts
             SET status = ?, prompt_hash = ?, output_hash = ?, receipt_hash = ?, error_hash = ?,
                 settings_scope_id = ?, settings_change_number = ?,
                 settings_hash = ?, finished_at = ?, updated_at = ?
             WHERE attempt_id = ?`,
          )
          .run(
            outcomeStatus(step.outcome),
            promptHash,
            outputHash,
            receiptHash,
            errorHash,
            step.settingsScopeId ?? null,
            step.settingsChangeNumber ?? null,
            step.settingsHash === undefined ? null : Buffer.from(step.settingsHash, "hex"),
            Date.parse(step.finishedAt),
            now,
            step.attemptId,
          );
      }
      if (this.syncAttemptEntries(state.runId, step, promptEntryId)) {
        this.state.connection
          .prepare("UPDATE node_attempts SET output_hash = NULL WHERE attempt_id = ?")
          .run(step.attemptId);
      }
    }
    if (state.currentAttemptId !== undefined && state.currentNode !== undefined) {
      this.ensureAttempt(state, state.currentNode, state.currentAttemptId, now, snapshot);
      if (state.currentNodeTimeoutMs !== undefined) {
        this.state.connection
          .prepare(
            `UPDATE node_attempts SET timeout_ms = ?, updated_at = ?
             WHERE attempt_id = ? AND run_id = ? AND timeout_ms IS NULL
               AND status IN ('pending', 'running', 'waiting', 'interrupted')`,
          )
          .run(state.currentNodeTimeoutMs ?? 0, now, state.currentAttemptId, state.runId);
      }
    }
    this.syncRunSteps(state);
  }

  private syncRunSteps(state: WorkflowRunState): void {
    const existingRows = this.state.connection
      .prepare(
        `SELECT step_index AS stepIndex, attempt_id AS attemptId
         FROM run_steps WHERE run_id = ? ORDER BY step_index`,
      )
      .all(state.runId)
      .filter(isRunStepIdentityRow);
    if (existingRows.length > state.steps.length) {
      throw new Error(`Workflow run steps cannot shrink: ${state.runId}`);
    }
    for (const existing of existingRows) {
      if (state.steps[existing.stepIndex]?.attemptId !== existing.attemptId) {
        throw new Error(`Workflow run step history changed at index ${existing.stepIndex}`);
      }
    }
    for (let stepIndex = existingRows.length; stepIndex < state.steps.length; stepIndex += 1) {
      const step = state.steps[stepIndex];
      /* istanbul ignore if -- array index follows a checked bound */
      if (step === undefined) throw new Error("Workflow run step became unavailable");
      const attempt = this.state.connection
        .prepare("SELECT run_id AS runId FROM node_attempts WHERE attempt_id = ?")
        .get(step.attemptId) as { runId: string } | undefined;
      if (attempt?.runId !== state.runId) throw new Error("A run cannot own another run's step");
      this.state.connection
        .prepare(
          `INSERT INTO run_steps(run_id, step_index, attempt_id)
           VALUES (?, ?, ?)`,
        )
        .run(state.runId, stepIndex, step.attemptId);
    }
  }

  private syncAttemptEntries(
    runId: string,
    step: WorkflowStepRecord,
    promptEntryId: string | undefined,
  ): boolean {
    const links: Array<["prompt" | "response" | "first" | "last", string]> = [];
    if (promptEntryId !== undefined) links.push(["prompt", promptEntryId]);
    if (step.conversation !== undefined) {
      links.push(
        ["first", step.conversation.firstEntryId],
        ["last", step.conversation.lastEntryId],
      );
    }
    if (step.assistantMessage?.entryId !== undefined) {
      links.push(["response", step.assistantMessage.entryId]);
    }
    let responseLinked = false;
    for (const [role, entryId] of links) {
      const row = this.state.connection
        .prepare(
          `SELECT e.segment_id AS segmentId, e.entry_hash AS entryHash
           FROM session_entries e
           WHERE e.run_id = ? AND e.entry_id = ?
             AND e.owner_kind = 'step' AND e.owner_attempt_id = ?
           ORDER BY e.recorded_at DESC LIMIT 1`,
        )
        .get(runId, entryId, step.attemptId);
      if (!isSegmentIdentityRow(row)) continue;
      if (role === "response") {
        const output = assistantOutputFromEntry(
          this.state.readJson(row.entryHash),
          step.assistantMessage?.maxChars,
        );
        if (
          canonicalJson(output) !== canonicalJson(step.output) ||
          createHash("sha256").update(output).digest("hex") !== step.assistantMessage?.sha256
        ) {
          throw new Error(`Assistant response entry conflicts with attempt ${step.attemptId}`);
        }
      }
      this.state.connection
        .prepare(
          `INSERT INTO attempt_entries(attempt_id, role, segment_id, entry_id)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(attempt_id, role) DO UPDATE SET
             segment_id = excluded.segment_id, entry_id = excluded.entry_id`,
        )
        .run(step.attemptId, role, row.segmentId, entryId);
      if (role === "response") responseLinked = true;
    }
    return responseLinked;
  }

  private findAttemptPromptEntry(runId: string, attemptId: string): string | undefined {
    const row = this.state.connection
      .prepare(
        `SELECT e.entry_id AS entryId
         FROM session_entries e
         JOIN blobs b ON b.blob_hash = e.entry_hash
         WHERE e.run_id = ?
           AND e.owner_kind = 'step'
           AND e.owner_attempt_id = ?
           AND json_extract(CAST(b.content AS TEXT), '$.customType') = 'pi-workflows-step'
           AND json_extract(CAST(b.content AS TEXT), '$.details.contract.attemptId') = ?
         ORDER BY e.recorded_at DESC LIMIT 1`,
      )
      .get(runId, attemptId, attemptId);
    return isEntryIdentityRow(row) ? row.entryId : undefined;
  }

  private ensureAttempt(
    state: WorkflowRunState,
    nodeId: string,
    attemptId: string,
    now: number,
    snapshot?: WorkflowDefinitionSnapshot,
  ): void {
    const existing = this.state.connection
      .prepare("SELECT attempt_id AS attemptId FROM node_attempts WHERE attempt_id = ?")
      .get(attemptId);
    const status = state.status === "waiting" ? "waiting" : "running";
    if (existing !== undefined) {
      this.state.connection
        .prepare(
          `UPDATE node_attempts
           SET status = ?, settings_scope_id = ?, settings_change_number = ?,
               settings_hash = ?, updated_at = ?
           WHERE attempt_id = ?`,
        )
        .run(
          status,
          state.currentSettingsScopeId ?? null,
          state.currentSettingsChangeNumber ?? null,
          state.currentSettingsHash === undefined
            ? null
            : Buffer.from(state.currentSettingsHash, "hex"),
          now,
          attemptId,
        );
      return;
    }
    const definition =
      snapshot ?? this.readDefinition(this.requireRunRow(state.runId).definitionHash);
    const nodeType = definition.nodes[nodeId]?.nodeType ?? "agent";
    this.state.connection
      .prepare(
        `UPDATE node_attempts
         SET status = 'cancelled', finished_at = COALESCE(finished_at, ?), updated_at = ?
         WHERE run_id = ? AND status = 'interrupted'`,
      )
      .run(now, now, state.runId);
    this.state.connection
      .prepare(
        `INSERT INTO node_attempts(
           attempt_id, run_id, node_id, attempt_number, node_type, status,
           settings_scope_id, settings_change_number, settings_hash,
           started_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        attemptId,
        state.runId,
        nodeId,
        this.nextAttemptNumber(state.runId, nodeId),
        nodeType,
        status,
        state.currentSettingsScopeId ?? null,
        state.currentSettingsChangeNumber ?? null,
        state.currentSettingsHash === undefined
          ? null
          : Buffer.from(state.currentSettingsHash, "hex"),
        state.currentNodeStartedAt === undefined ? now : Date.parse(state.currentNodeStartedAt),
        now,
        now,
      );
  }

  private nextAttemptNumber(runId: string, nodeId: string): number {
    const row = this.state.connection
      .prepare(
        `SELECT COALESCE(MAX(attempt_number), 0) + 1 AS attemptNumber
         FROM node_attempts WHERE run_id = ? AND node_id = ?`,
      )
      .get(runId, nodeId);
    /* istanbul ignore if -- exact schema and internal query shape */
    if (!isAttemptNumberRow(row)) throw new Error("Could not allocate node attempt number");
    return row.attemptNumber;
  }

  private nextUpdateSequence(attemptId: string): number {
    const row = this.state.connection
      .prepare(
        `SELECT COALESCE(MAX(update_seq), 0) + 1 AS updateSeq
         FROM workflow_updates WHERE attempt_id = ?`,
      )
      .get(attemptId);
    /* istanbul ignore if -- exact schema and internal query shape */
    if (!isUpdateSequenceRow(row)) throw new Error("Could not allocate workflow update sequence");
    return row.updateSeq;
  }

  private insertRunSources(
    runId: string,
    root: { type: "builtin" | "file"; ref: string; revision: string },
    mounted: WorkflowMountedSource[],
  ): void {
    const insert = this.state.connection.prepare(
      `INSERT INTO run_sources(run_id, mount_path, source_type, source_ref, source_revision)
       VALUES (?, ?, ?, ?, ?)`,
    );
    insert.run(runId, "", root.type, root.ref, root.revision);
    for (const item of mounted) {
      const source = sourceParts(item.source);
      insert.run(runId, item.mountPath.join("/"), source.type, source.ref, source.revision);
    }
  }

  private readRunRow(runId: string): RunRow | undefined {
    const row = this.state.connection
      .prepare(
        `SELECT r.run_id AS runId, r.resource_id AS resourceId,
                d.definition_hash AS definitionHash, r.definition_digest AS definitionDigest,
                d.workflow_name AS workflowRef, r.parent_run_id AS parentRunId,
                r.title, r.status, r.paused, r.status_detail AS statusDetail,
                r.input_hash AS inputHash, r.final_output_hash AS finalOutputHash,
                r.error_hash AS errorHash,
                r.created_at AS createdAt, r.updated_at AS updatedAt, r.finished_at AS finishedAt
         FROM runs r
         JOIN workflow_definitions d ON d.definition_digest = r.definition_digest
         WHERE r.run_id = ?`,
      )
      .get(runId);
    return isRunRow(row) ? row : undefined;
  }

  private requireRunRow(runId: string): RunRow {
    const row = this.readRunRow(runId);
    if (row === undefined) throw new Error(`Workflow run is missing: ${runId}`);
    return row;
  }

  private materializeRunState(row: RunRow, snapshot: WorkflowDefinitionSnapshot): WorkflowRunState {
    const steps = this.readSteps(row.runId);
    return this.buildRunState(
      row,
      snapshot,
      steps,
      steps,
      this.readUpdates(row.runId).updates ?? [],
    );
  }

  private buildRunState(
    row: RunRow,
    snapshot: WorkflowDefinitionSnapshot,
    projectionSteps: WorkflowStepRecord[],
    visibleSteps: WorkflowStepRecord[],
    visibleUpdates: WorkflowUpdateRecord[],
  ): WorkflowRunState {
    const sources = this.readRunSources(row.runId, snapshot);
    const activeAttempt =
      row.status === "running" || row.status === "waiting"
        ? this.readActiveAttempt(row.runId)
        : undefined;
    const runningAttempt = row.status === "running" ? activeAttempt : undefined;
    const waitingNode =
      row.status === "waiting"
        ? (activeAttempt?.nodeId ?? projectionSteps.at(-1)?.nodeId)
        : undefined;
    const humanDecision = this.readHumanDecisionReceipt(row.runId);
    const outputs: Record<string, unknown> = {};
    const results: Record<string, WorkflowNodeResult> = {};
    for (const step of projectionSteps) {
      const result = resultForStep(step);
      results[step.nodeId] = result;
      if (step.outcome === "ok") outputs[step.nodeId] = step.output;
      else delete outputs[step.nodeId];
      const node = snapshot.nodes[step.nodeId];
      const mountPath =
        node?.includeTransition === "exit" && node.mountPath !== undefined
          ? node.mountPath.join("/")
          : undefined;
      if (mountPath !== undefined && step.outcome === "ok") {
        outputs[mountPath] = step.output;
        results[mountPath] = { ...result, nodeId: mountPath };
      }
    }
    const revision = this.requireResourceRevision(row.resourceId);
    return {
      schema: RUN_STATE_SCHEMA,
      traceSeq: revision,
      runId: row.runId,
      workflowName: row.workflowRef,
      ...(row.parentRunId === null ? {} : { parentRunId: row.parentRunId }),
      ...(row.title === null ? {} : { runTitle: row.title }),
      ...(sources.root === undefined ? {} : { workflowSource: sources.root }),
      ...(sources.mounted.length === 0 ? {} : { workflowSources: sources.mounted }),
      definitionDigest: `sha256:${row.definitionDigest.toString("hex")}`,
      startedAt: new Date(row.createdAt).toISOString(),
      ...(row.finishedAt === null ? {} : { finishedAt: new Date(row.finishedAt).toISOString() }),
      updatedAt: new Date(row.updatedAt).toISOString(),
      status: row.status as WorkflowRunState["status"],
      input: this.state.readJson(row.inputHash),
      outputs,
      results,
      steps: visibleSteps,
      ...(visibleUpdates.length === 0 ? {} : { updates: visibleUpdates }),
      ...(runningAttempt === undefined ? {} : { currentNode: runningAttempt.nodeId }),
      ...(activeAttempt === undefined ? {} : { currentAttemptId: activeAttempt.attemptId }),
      ...(activeAttempt?.startedAt === null || activeAttempt === undefined
        ? {}
        : { currentNodeStartedAt: new Date(activeAttempt.startedAt).toISOString() }),
      ...(activeAttempt === undefined || activeAttempt.timeoutMs === null
        ? {}
        : {
            currentNodeTimeoutMs: activeAttempt.timeoutMs === 0 ? null : activeAttempt.timeoutMs,
            currentNodeElapsedMs: activeAttempt.activeElapsedMs,
          }),
      ...savedCurrentSettingsBinding(
        activeAttempt?.settingsScopeId ?? null,
        activeAttempt?.settingsChangeNumber ?? null,
        activeAttempt?.settingsHash ?? null,
      ),
      ...(row.statusDetail === null ? {} : { statusDetail: row.statusDetail }),
      ...(humanDecision === undefined ? {} : { humanDecision }),
      ...(row.paused === 0 ? {} : { paused: true }),
      ...(waitingNode === undefined ? {} : { waitingOn: waitingNode }),
      ...(row.finalOutputHash === null
        ? {}
        : { finalOutput: this.state.readJson(row.finalOutputHash) }),
      ...(row.errorHash === null ? {} : { error: this.readText(row.errorHash) }),
    };
  }

  private readSteps(runId: string): WorkflowStepRecord[] {
    const rows = this.state.connection
      .prepare(`${STEP_ROW_SELECT} WHERE s.run_id = ? ORDER BY s.step_index`)
      .all(runId)
      .filter(isStepRow);
    return this.mapStepRows(runId, rows, 0);
  }

  private readStepRange(runId: string, range: WorkflowRunViewRange): WorkflowStepRecord[] {
    const rows = this.state.connection
      .prepare(`${STEP_ROW_SELECT} WHERE s.run_id = ? ORDER BY s.step_index LIMIT ? OFFSET ?`)
      .all(runId, range.limit, range.start)
      .filter(isStepRow);
    return this.mapStepRows(runId, rows, range.start);
  }

  private readLatestSteps(runId: string, through?: number): WorkflowStepRecord[] {
    const throughClause = through === undefined ? "" : " AND s2.step_index <= ?";
    const params = through === undefined ? [runId, runId] : [runId, runId, through];
    const rows = this.state.connection
      .prepare(
        `${STEP_ROW_SELECT}
         WHERE s.run_id = ? AND s.step_index IN (
           SELECT max(s2.step_index) FROM run_steps s2
           JOIN node_attempts a2 ON a2.attempt_id = s2.attempt_id
           WHERE s2.run_id = ?${throughClause} GROUP BY a2.node_id
         ) ORDER BY s.step_index`,
      )
      .all(...params)
      .filter(isStepRow);
    return this.mapStepRows(runId, rows);
  }

  private readTakenTransitions(runId: string, through: number): string[] {
    const rows = this.state.connection
      .prepare(
        `WITH ordered AS (
           SELECT s.step_index, a.node_id AS nodeId,
                  lag(a.node_id) OVER (ORDER BY s.step_index) AS previousNodeId
           FROM run_steps s JOIN node_attempts a ON a.attempt_id = s.attempt_id
           WHERE s.run_id = ? AND s.step_index <= ?
         )
         SELECT DISTINCT previousNodeId, nodeId FROM ordered
         WHERE previousNodeId IS NOT NULL ORDER BY previousNodeId, nodeId`,
      )
      .all(runId, through);
    return rows.flatMap((row) =>
      isRecord(row) && typeof row.previousNodeId === "string" && typeof row.nodeId === "string"
        ? [`${row.previousNodeId}->${row.nodeId}`]
        : [],
    );
  }

  private mapStepRows(
    runId: string,
    rows: StepRow[],
    expectedStart?: number,
  ): WorkflowStepRecord[] {
    return rows.map((row, index) => {
      if (expectedStart !== undefined && row.stepIndex !== expectedStart + index)
        throw new Error(`Workflow run step sequence has a gap: ${runId}`);
      const receipt =
        row.receiptHash === null ? {} : this.readJsonAs<StoredAttemptReceipt>(row.receiptHash);
      const prompt =
        row.promptEntryHash !== null
          ? promptFromEntry(this.state.readJson(row.promptEntryHash))
          : row.promptHash === null
            ? null
            : this.readText(row.promptHash);
      const outputHash = row.outputHash;
      const output =
        outputHash !== null
          ? this.state.readJson(outputHash)
          : row.responseEntryHash === null
            ? null
            : assistantOutputFromEntry(
                this.state.readJson(row.responseEntryHash),
                receipt.assistantMessage?.maxChars,
              );
      const error = row.errorHash === null ? undefined : this.readText(row.errorHash);
      const conversation =
        row.firstEntryId === null || row.lastEntryId === null
          ? undefined
          : { firstEntryId: row.firstEntryId, lastEntryId: row.lastEntryId };
      return {
        attemptId: row.attemptId,
        nodeId: row.nodeId,
        nodeType: row.nodeType,
        outcome: outcomeForStatus(row.status),
        startedAt: new Date(row.startedAt).toISOString(),
        finishedAt: new Date(row.finishedAt).toISOString(),
        prompt,
        output,
        ...(error === undefined ? {} : { error }),
        ...savedStepSettingsBinding(
          row.settingsScopeId,
          row.settingsChangeNumber,
          row.settingsHash,
        ),
        ...receipt,
        ...(conversation === undefined ? {} : { conversation }),
      };
    });
  }

  private readRunSources(
    runId: string,
    snapshot: WorkflowDefinitionSnapshot,
  ): { root?: WorkflowSource; mounted: WorkflowMountedSource[] } {
    const rows = this.state.connection
      .prepare(
        `SELECT mount_path AS mountPath, source_type AS sourceType,
                source_ref AS sourceRef, source_revision AS sourceRevision
         FROM run_sources WHERE run_id = ? ORDER BY mount_path`,
      )
      .all(runId)
      .filter(isRunSourceRow);
    const rootRow = rows.find((row) => row.mountPath === "");
    const root =
      rootRow === undefined ||
      (rootRow.sourceType === "file" && rootRow.sourceRef.startsWith("inline:"))
        ? undefined
        : workflowSourceFromRow(rootRow);
    const mountNames = new Map(
      (snapshot.composition?.mounts ?? []).map((mount) => [
        mount.mountPath.join("/"),
        mount.workflowName,
      ]),
    );
    const mounted = rows
      .filter((row) => row.mountPath !== "")
      .map((row) => ({
        mountPath: row.mountPath.split("/"),
        workflowName: mountNames.get(row.mountPath) ?? row.mountPath,
        source: workflowSourceFromRow(row),
      }));
    return { ...(root === undefined ? {} : { root }), mounted };
  }

  private readActiveAttempt(runId: string):
    | {
        attemptId: string;
        nodeId: string;
        startedAt: number | null;
        timeoutMs: number | null;
        activeElapsedMs: number;
        settingsScopeId: string | null;
        settingsChangeNumber: number | null;
        settingsHash: Buffer | null;
      }
    | undefined {
    const row = this.state.connection
      .prepare(
        `SELECT attempt_id AS attemptId, node_id AS nodeId, started_at AS startedAt,
                timeout_ms AS timeoutMs,
                (SELECT COALESCE(SUM(elapsed_ms), 0) FROM attempt_active_intervals i
                 WHERE i.attempt_id = node_attempts.attempt_id) AS activeElapsedMs,
                settings_scope_id AS settingsScopeId,
                settings_change_number AS settingsChangeNumber,
                settings_hash AS settingsHash
         FROM node_attempts
         WHERE run_id = ? AND status IN ('pending', 'running', 'waiting', 'interrupted')`,
      )
      .get(runId);
    return isActiveAttemptRow(row) ? row : undefined;
  }

  private readHumanDecisionReceipt(
    runId: string,
    decisionId?: string,
  ): HumanDecisionReceipt | undefined {
    const row = this.state.connection
      .prepare(
        `SELECT d.request_hash AS requestHash, r.response_hash AS responseHash
         FROM human_decisions d
         JOIN human_decision_resolutions r ON r.decision_id = d.decision_id
         WHERE d.run_id = ? AND r.outcome = 'accepted' AND (? IS NULL OR d.decision_id = ?)
         ORDER BY r.resolved_at DESC, d.decision_id DESC LIMIT 1`,
      )
      .get(runId, decisionId ?? null, decisionId ?? null);
    if (!isDecisionReceiptRow(row)) return undefined;
    const request = this.readJsonAs<Record<string, unknown>>(row.requestHash);
    const decision = this.readJsonAs<Record<string, unknown>>(row.responseHash);
    if (
      typeof request.decisionId !== "string" ||
      typeof request.requestDigest !== "string" ||
      typeof request.nodeId !== "string" ||
      typeof decision.provenance !== "string" ||
      typeof decision.acceptedAt !== "string" ||
      typeof decision.answerDigest !== "string" ||
      typeof decision.subjectDigest !== "string" ||
      typeof decision.presentationDigest !== "string" ||
      typeof decision.revision !== "number" ||
      decision.response === undefined
    ) {
      throw new Error(`Human decision receipt is invalid for run ${runId}`);
    }
    return {
      schema: "pi-workflows.human-decision-receipt.v1",
      decisionId: request.decisionId,
      requestDigest: request.requestDigest,
      nodeId: request.nodeId,
      response: decision.response as HumanDecisionReceipt["response"],
      provenance: decision.provenance === "timeout" ? "timeout" : "human",
      acceptedAt: decision.acceptedAt,
      answerDigest: decision.answerDigest,
      subjectDigest: decision.subjectDigest,
      presentationDigest: decision.presentationDigest,
      revision: decision.revision,
    };
  }

  private readUpdates(runId: string): Pick<WorkflowRunState, "updates"> {
    const rows = this.state.connection
      .prepare(
        `SELECT u.update_id AS updateId, u.run_revision AS runRevision,
                a.node_id AS nodeId, u.attempt_id AS attemptId,
                u.update_type AS updateType, u.update_key AS updateKey,
                u.data_hash AS dataHash, u.recorded_at AS recordedAt
         FROM workflow_updates u
         JOIN node_attempts a ON a.attempt_id = u.attempt_id
         WHERE a.run_id = ? ORDER BY u.run_revision`,
      )
      .all(runId)
      .filter(isUpdateRow);
    if (rows.length === 0) return {};
    let updates: WorkflowUpdateRecord[] | undefined;
    for (const row of rows) {
      updates = updateProjection(updates, {
        updateId: row.updateId,
        seq: row.runRevision,
        at: new Date(row.recordedAt).toISOString(),
        runId,
        nodeId: row.nodeId,
        attemptId: row.attemptId,
        type: row.updateType,
        key: row.updateKey,
        data: this.readJsonAs<Record<string, unknown>>(row.dataHash),
      });
    }
    return updates === undefined ? {} : { updates };
  }

  /**
   * The newest current update rows of one kind, in run revision order. A run can
   * publish many update keys, so a caller that needs the newest keys reads a
   * bounded tail of that kind instead of the head of the complete set.
   */
  readCurrentUpdateTail(
    runId: string,
    options: { type: string; key?: string; limit: number },
  ): WorkflowUpdateRecord[] {
    if (options.limit <= 0) return [];
    const keyClause = options.key === undefined ? "" : " AND u.update_key = ?";
    const params = [runId, options.type, ...(options.key === undefined ? [] : [options.key])];
    const rows = this.state.connection
      .prepare(
        `WITH ranked AS (
           SELECT u.update_id AS updateId, u.run_revision AS runRevision,
                  a.node_id AS nodeId, u.attempt_id AS attemptId,
                  u.update_type AS updateType, u.update_key AS updateKey,
                  u.data_hash AS dataHash, u.recorded_at AS recordedAt,
                  row_number() OVER (
                    PARTITION BY u.update_type, u.update_key ORDER BY u.run_revision DESC
                  ) AS rank
           FROM workflow_updates u
           JOIN node_attempts a ON a.attempt_id = u.attempt_id
           WHERE a.run_id = ? AND u.update_type = ?${keyClause}
         )
         SELECT updateId, runRevision, nodeId, attemptId, updateType, updateKey, dataHash, recordedAt
         FROM ranked WHERE rank = 1 ORDER BY runRevision DESC LIMIT ?`,
      )
      .all(...params, options.limit)
      .filter(isUpdateRow);
    return rows.reverse().map((row) => ({
      updateId: row.updateId,
      seq: row.runRevision,
      at: new Date(row.recordedAt).toISOString(),
      runId,
      nodeId: row.nodeId,
      attemptId: row.attemptId,
      type: row.updateType,
      key: row.updateKey,
      data: this.readJsonAs<Record<string, unknown>>(row.dataHash),
    }));
  }

  private readCurrentUpdates(runId: string, range?: WorkflowRunViewRange): WorkflowUpdateRecord[] {
    const rangeClause = range === undefined ? "" : " LIMIT ? OFFSET ?";
    const params = range === undefined ? [runId] : [runId, range.limit, range.start];
    const rows = this.state.connection
      .prepare(
        `WITH ranked AS (
           SELECT u.update_id AS updateId, u.run_revision AS runRevision,
                  a.node_id AS nodeId, u.attempt_id AS attemptId,
                  u.update_type AS updateType, u.update_key AS updateKey,
                  u.data_hash AS dataHash, u.recorded_at AS recordedAt,
                  row_number() OVER (
                    PARTITION BY u.update_type, u.update_key ORDER BY u.run_revision DESC
                  ) AS rank
           FROM workflow_updates u
           JOIN node_attempts a ON a.attempt_id = u.attempt_id
           WHERE a.run_id = ?
         )
         SELECT updateId, runRevision, nodeId, attemptId, updateType, updateKey, dataHash, recordedAt
         FROM ranked WHERE rank = 1 ORDER BY runRevision${rangeClause}`,
      )
      .all(...params)
      .filter(isUpdateRow);
    return rows.map((row) => ({
      updateId: row.updateId,
      seq: row.runRevision,
      at: new Date(row.recordedAt).toISOString(),
      runId,
      nodeId: row.nodeId,
      attemptId: row.attemptId,
      type: row.updateType,
      key: row.updateKey,
      data: this.readJsonAs<Record<string, unknown>>(row.dataHash),
    }));
  }

  private readJsonAs<T>(hash: Buffer): T {
    return this.state.readJson(hash) as T;
  }

  private readText(hash: Buffer): string {
    const blob = this.state.readBlob(hash);
    if (blob === undefined || blob.mediaType !== "text/plain") {
      throw new Error("Text blob is missing or has the wrong media type");
    }
    return blob.content.toString("utf8");
  }

  private readDefinition(hash: Buffer): WorkflowDefinitionSnapshot {
    const value = this.state.readJson(hash);
    if (!isRecord(value) || value.schema !== DEFINITION_SNAPSHOT_SCHEMA) {
      throw new Error("Workflow definition snapshot has an incompatible schema");
    }
    return value as WorkflowDefinitionSnapshot;
  }

  private traceEvents(run: RunRow, range?: WorkflowRunViewRange): WorkflowTraceEvent[] {
    const rangeClause = range === undefined ? "" : " LIMIT ? OFFSET ?";
    const params =
      range === undefined ? [run.resourceId] : [run.resourceId, range.limit, range.start];
    const rows = this.state.connection
      .prepare(
        `SELECT resource_revision AS resourceRevision, event_type AS eventType,
                payload_hash AS payloadHash, recorded_at AS recordedAt
         FROM events WHERE resource_id = ? ORDER BY resource_revision${rangeClause}`,
      )
      .all(...params);
    const events: WorkflowTraceEvent[] = [];
    for (const row of rows) {
      /* istanbul ignore if -- exact schema and internal query shape */
      if (!isEventRow(row)) continue;
      const payload = row.payloadHash === null ? {} : this.state.readJson(row.payloadHash);
      /* istanbul ignore if -- exact schema and internal query shape */
      if (!isRecord(payload)) throw new Error("Workflow trace payload is not an object");
      events.push({
        seq: row.resourceRevision,
        at: new Date(row.recordedAt).toISOString(),
        runId: run.runId,
        scope: traceScope(payload.scope),
        type: row.eventType,
        ...(typeof payload.nodeId === "string" ? { nodeId: payload.nodeId } : {}),
        ...(typeof payload.attemptId === "string" ? { attemptId: payload.attemptId } : {}),
        payload: isRecord(payload.payload) ? payload.payload : {},
      });
    }
    return events;
  }

  private segmentRows(runId: string): SegmentRow[] {
    const rows = this.state.connection
      .prepare(
        `SELECT segment_id AS segmentId, run_id AS runId, kind, node_id AS nodeId,
                attempt_id AS attemptId, capture_key AS captureKey, session_id AS sessionId,
                binding_hash AS bindingHash, status,
                entry_count AS entryCount, event_count AS eventCount,
                failure_hash AS failureHash, created_at AS createdAt, finished_at AS finishedAt
         FROM session_segments WHERE run_id = ? ORDER BY created_at, segment_id`,
      )
      .all(runId);
    return rows.filter(isSegmentRow);
  }

  private segmentRow(segmentId: string): SegmentRow | undefined {
    const row = this.state.connection
      .prepare(
        `SELECT segment_id AS segmentId, run_id AS runId, kind, node_id AS nodeId,
                attempt_id AS attemptId, capture_key AS captureKey, session_id AS sessionId,
                binding_hash AS bindingHash, status,
                entry_count AS entryCount, event_count AS eventCount,
                failure_hash AS failureHash, created_at AS createdAt, finished_at AS finishedAt
         FROM session_segments WHERE segment_id = ?`,
      )
      .get(segmentId);
    return isSegmentRow(row) ? row : undefined;
  }

  private requireSegment(segmentId: string): SegmentRow {
    const row = this.segmentRow(segmentId);
    if (row === undefined) throw new Error(`Session capture segment is missing: ${segmentId}`);
    return row;
  }

  private primaryOriginSegment(runId: string): SegmentRow | undefined {
    return this.segmentRow(segmentIdFor(runId));
  }

  private segmentIdentity(
    runId: string,
    segmentKey: string | undefined,
    ref: WorkflowSessionSegmentRef,
  ): {
    kind: SessionSegmentSummary["kind"];
    captureKey: string | null;
    attemptId: string | null;
    nodeId: string | null;
    sessionId: string | null;
    segmentId: string;
  } {
    const segmentId = segmentIdFor(runId, segmentKey);
    if (ref.kind === "origin") {
      return {
        kind: "origin",
        captureKey: segmentKey ?? null,
        attemptId: null,
        nodeId: null,
        sessionId: null,
        segmentId,
      };
    }
    if (ref.kind === "postWorkflow") {
      return {
        kind: "postWorkflow",
        captureKey: segmentKey ?? "postWorkflow",
        attemptId: null,
        nodeId: null,
        sessionId: null,
        segmentId,
      };
    }
    if (ref.kind === "childSession") {
      const session = this.coAgentSessionRow(runId, ref.sessionKey);
      if (session === undefined) {
        throw new Error(
          `Persistent child session segment ${ref.sessionKey} has no recorded co-agent session row for workflow run ${runId}`,
        );
      }
      return {
        kind: "child",
        captureKey: `child-session:${ref.sessionKey}`,
        attemptId: null,
        nodeId: session.nodeId,
        sessionId: session.piSessionId,
        segmentId,
      };
    }
    const attempt = this.state.connection
      .prepare("SELECT node_id AS nodeId FROM node_attempts WHERE attempt_id = ? AND run_id = ?")
      .get(ref.attemptId, runId);
    if (!isNodeIdRow(attempt)) {
      throw new Error(
        `Child session segment ${ref.attemptId} does not name a node attempt of workflow run ${runId}`,
      );
    }
    const coAgent = this.state.connection
      .prepare(
        "SELECT session_id AS sessionId FROM co_agent_attempts WHERE attempt_id = ? AND run_id = ?",
      )
      .get(ref.attemptId, runId);
    if (!isSessionIdRow(coAgent)) {
      throw new Error(
        `Child session segment ${ref.attemptId} has no recorded child Pi session id; record the co-agent session identity before writing its conversation`,
      );
    }
    return {
      kind: "child",
      captureKey: `child:${ref.attemptId}`,
      attemptId: ref.attemptId,
      nodeId: attempt.nodeId,
      sessionId: coAgent.sessionId,
      segmentId,
    };
  }

  private insertSegmentRow(
    runId: string,
    identity: ReturnType<WorkflowRunStore["segmentIdentity"]>,
    sessionId: string,
    bindingHash: Buffer | null,
    now: number,
  ): SegmentRow {
    const segmentId = identity.segmentId;
    const resourceId = resourceIdFor("session", segmentId);
    this.state.connection
      .prepare(
        `INSERT INTO resources(
           resource_id, resource_type, aggregate_key, revision, created_at, updated_at
         ) VALUES (?, 'session', ?, 1, ?, ?)`,
      )
      .run(resourceId, segmentId, now, now);
    this.state.connection
      .prepare("INSERT INTO leases(resource_id, generation) VALUES (?, 0)")
      .run(resourceId);
    this.state.connection
      .prepare(
        `INSERT INTO session_segments(
           segment_id, run_id, kind, node_id, attempt_id, capture_key, session_id,
           resource_id, binding_hash, status, entry_count, event_count, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'recording', 0, 0, ?)`,
      )
      .run(
        segmentId,
        runId,
        identity.kind,
        identity.nodeId,
        identity.attemptId,
        identity.captureKey,
        sessionId,
        resourceId,
        bindingHash,
        now,
      );
    insertGenericEvent(
      this.state,
      resourceId,
      1,
      "session.created",
      "session",
      sessionId,
      bindingHash,
      now,
    );
    return this.requireSegment(segmentId);
  }

  private ensureSegment(runId: string, segmentKey: string | undefined): SegmentRow {
    const ref = decodeSessionSegmentKey(segmentKey);
    const identity = this.segmentIdentity(runId, segmentKey, ref);
    const existing = this.segmentRow(identity.segmentId);
    if (existing !== undefined) return existing;
    const run = this.requireRunRow(runId);
    let sessionId = identity.sessionId;
    if (ref.kind === "origin") {
      throw new Error(`Session capture segment is missing: ${identity.segmentId}`);
    }
    if (ref.kind === "postWorkflow") {
      if (!isTerminalRunStatus(run.status)) {
        throw new Error(
          `Post-workflow session segment requires a terminal run; run ${runId} is ${run.status}`,
        );
      }
      sessionId =
        this.originSessionId(runId) ?? this.primaryOriginSegment(runId)?.sessionId ?? null;
      if (sessionId === null) {
        throw new Error(
          `Post-workflow session segment requires an origin session binding for run ${runId}`,
        );
      }
    }
    if (sessionId === null) {
      /* istanbul ignore next -- child identity requires a recorded session id */
      throw new Error(`Session capture segment has no Pi session id: ${identity.segmentId}`);
    }
    return this.insertSegmentRow(runId, identity, sessionId, null, Date.now());
  }

  private captureFromSegmentRow(segment: SegmentRow): WorkflowSessionCapture {
    return this.captureProjectionFromSegmentRow(segment).capture;
  }

  /**
   * Project one segment capture without trusting its stored failure blob. A
   * missing or malformed failure record degrades to a bounded failed status so
   * one corrupt segment cannot break the whole viewer.
   */
  private captureProjectionFromSegmentRow(segment: SegmentRow): {
    capture: WorkflowSessionCapture;
    corruptFailure: boolean;
  } {
    let failure: WorkflowSessionCaptureFailure | undefined;
    let corruptFailure = false;
    if (segment.failureHash !== null) {
      let parsed: JsonValue | undefined;
      try {
        parsed = this.state.readJson(segment.failureHash);
      } catch {
        parsed = undefined;
      }
      if (isCaptureFailureValue(parsed)) {
        failure = parsed;
      } else {
        corruptFailure = true;
        failure = {
          failedAt: new Date(segment.finishedAt ?? segment.createdAt).toISOString(),
          code: "capture_corrupt",
          message: "session capture failure details are unavailable",
        };
      }
    }
    return {
      capture: {
        schema: SESSION_CAPTURE_SCHEMA,
        eventSchema: SESSION_EVENT_SCHEMA,
        status: corruptFailure ? "failed" : segment.status,
        eventCount: segment.eventCount,
        entryCount: segment.entryCount,
        lastEventSeq: segment.eventCount,
        ...(failure === undefined ? {} : { failure }),
      },
      corruptFailure,
    };
  }

  private segmentIntegrity(
    segment: SegmentRow,
    capture: WorkflowSessionCapture,
    durableCounts: { entries: number; events: number },
    runStatus: string,
    corruptFailure = false,
  ): SessionCaptureIntegrity {
    const diagnostics: string[] = [];
    if (corruptFailure) diagnostics.push("session capture failure details are corrupt");
    if (
      durableCounts.entries !== segment.entryCount ||
      durableCounts.events !== segment.eventCount
    ) {
      diagnostics.push("session capture counts do not match durable rows");
    }
    if (segment.kind === "origin" && runStatus !== "running" && segment.status === "recording") {
      diagnostics.push("terminal run still reports recording capture");
    }
    if (diagnostics.length > 0) return { status: "invalid", diagnostics };
    if (capture.status === "failed") {
      return {
        status: "failed",
        diagnostics: [capture.failure?.message ?? "session capture failed"],
      };
    }
    return { status: capture.status, diagnostics: [] };
  }

  private segmentSummary(segment: SegmentRow, runStatus: string): SessionSegmentSummary {
    const { capture, corruptFailure } = this.captureProjectionFromSegmentRow(segment);
    const kind = assertSessionSegmentKind(segment.kind);
    const integrity = this.segmentIntegrity(
      segment,
      capture,
      {
        entries: sessionRecordCount(this.state, "session_entries", segment.segmentId),
        events: sessionRecordCount(this.state, "session_events", segment.segmentId),
      },
      runStatus,
      corruptFailure,
    );
    return {
      kind,
      captureKey: segment.captureKey,
      attemptId: segment.attemptId,
      nodeId: segment.nodeId,
      sessionId: segment.sessionId,
      ...this.segmentSessionProjection(segment),
      session: capture,
      integrity,
      attempts: this.segmentAttemptLinks(segment, kind),
    };
  }

  /** Child attempt link ranges in node attempt order; non-child segments carry none. */
  private segmentAttemptLinks(
    segment: SegmentRow,
    kind: SessionSegmentSummary["kind"],
  ): SessionSegmentAttemptLink[] {
    if (kind !== "child") return [];
    const sessionKey = segment.captureKey?.startsWith("child-session:")
      ? segment.captureKey.slice("child-session:".length)
      : null;
    const rows = this.state.connection
      .prepare(
        `SELECT na.attempt_id AS attemptId, na.node_id AS nodeId,
                (SELECT ae.entry_id FROM attempt_entries ae
                  WHERE ae.attempt_id = na.attempt_id AND ae.segment_id = ?
                    AND ae.role = 'first') AS firstEntryId,
                (SELECT ae.entry_id FROM attempt_entries ae
                  WHERE ae.attempt_id = na.attempt_id AND ae.segment_id = ?
                    AND ae.role = 'last') AS lastEntryId,
                (SELECT ae.entry_id FROM attempt_entries ae
                  WHERE ae.attempt_id = na.attempt_id AND ae.segment_id = ?
                    AND ae.role = 'prompt') AS promptEntryId,
                (SELECT ae.entry_id FROM attempt_entries ae
                  WHERE ae.attempt_id = na.attempt_id AND ae.segment_id = ?
                    AND ae.role = 'response') AS responseEntryId
         FROM node_attempts na
         WHERE na.run_id = ?
           AND (
             na.attempt_id = ?
             OR (
               ? IS NOT NULL AND na.attempt_id IN (
                 SELECT ca.attempt_id FROM co_agent_attempts ca
                 WHERE ca.run_id = ? AND ca.session_key = ?
               )
             )
             OR na.attempt_id IN (
               SELECT ae.attempt_id FROM attempt_entries ae WHERE ae.segment_id = ?
             )
           )
         ORDER BY na.attempt_number, na.created_at, na.attempt_id`,
      )
      .all(
        segment.segmentId,
        segment.segmentId,
        segment.segmentId,
        segment.segmentId,
        segment.runId,
        segment.attemptId,
        sessionKey,
        segment.runId,
        sessionKey,
        segment.segmentId,
      );
    return rows.filter(isSegmentAttemptRow).map((row) => ({
      attemptId: row.attemptId,
      nodeId: row.nodeId,
      firstEntryId: row.firstEntryId,
      lastEntryId: row.lastEntryId,
      promptEntryId: row.promptEntryId,
      responseEntryId: row.responseEntryId,
    }));
  }

  /** Persistent key, saved file, and resume command for a child segment. */
  private segmentSessionProjection(segment: SegmentRow): {
    sessionKey: string | null;
    sessionFile: string | null;
    sessionFileAvailable: boolean;
    sessionResumeCommand: string | null;
  } {
    let sessionKey: string | null = null;
    let sessionFile: string | null = null;
    let sessionDir: string | null = null;
    if (segment.kind === "child" && segment.captureKey?.startsWith("child-session:")) {
      sessionKey = segment.captureKey.slice("child-session:".length);
      const session = this.coAgentSessionRow(segment.runId, sessionKey);
      sessionFile = session?.piSessionFile ?? null;
      sessionDir = session?.sessionDir ?? null;
    } else if (segment.kind === "child" && segment.attemptId !== null) {
      const attempt = this.coAgentAttemptRow(segment.attemptId);
      sessionFile = attempt?.sessionFile ?? null;
      sessionDir = attempt?.sessionDir ?? null;
    }
    return {
      sessionKey,
      sessionFile,
      sessionFileAvailable: coAgentSessionFileAvailable(sessionFile, sessionDir),
      sessionResumeCommand: sessionFile === null ? null : coAgentSessionResumeCommand(sessionFile),
    };
  }

  private loadSegment(
    segment: SegmentRow,
    runState: WorkflowRunState,
    ranges?: { entries: WorkflowRunViewRange; events: WorkflowRunViewRange },
  ): SessionCaptureSegment {
    const binding =
      segment.bindingHash === null
        ? null
        : (this.state.readJson(segment.bindingHash) as WorkflowSessionBinding);
    const entries = this.state.connection
      .prepare(
        `SELECT entry_seq AS entrySeq, entry_hash AS entryHash,
                owner_kind AS ownerKind, owner_node_id AS ownerNodeId,
                owner_attempt_id AS ownerAttemptId, recorded_at AS recordedAt
         FROM session_entries WHERE segment_id = ? ORDER BY entry_seq${
           ranges === undefined ? "" : " LIMIT ? OFFSET ?"
         }`,
      )
      .all(
        ...(ranges === undefined
          ? [segment.segmentId]
          : [segment.segmentId, ranges.entries.limit, ranges.entries.start]),
      )
      .filter(isSessionEntryRow)
      .map((row) => ({
        seq: row.entrySeq,
        at: new Date(row.recordedAt).toISOString(),
        entry: this.state.readJson(row.entryHash) as Record<string, unknown>,
        owner: sessionOwnerFromColumns(row.ownerKind, row.ownerNodeId, row.ownerAttemptId),
      }));
    const events = this.state.connection
      .prepare(
        `SELECT event_seq AS eventSeq, event_type AS eventType,
                owner_kind AS ownerKind, owner_node_id AS ownerNodeId,
                owner_attempt_id AS ownerAttemptId, turn_id AS turnId, message_id AS messageId,
                tool_call_id AS toolCallId, payload_hash AS payloadHash,
                recorded_at AS recordedAt
         FROM session_events WHERE segment_id = ? ORDER BY event_seq${
           ranges === undefined ? "" : " LIMIT ? OFFSET ?"
         }`,
      )
      .all(
        ...(ranges === undefined
          ? [segment.segmentId]
          : [segment.segmentId, ranges.events.limit, ranges.events.start]),
      )
      .filter(isSessionEventRow)
      .map((row) => ({
        seq: row.eventSeq,
        at: new Date(row.recordedAt).toISOString(),
        owner: sessionOwnerFromColumns(row.ownerKind, row.ownerNodeId, row.ownerAttemptId),
        ...(row.turnId === null ? {} : { turnId: row.turnId }),
        ...(row.messageId === null ? {} : { messageId: row.messageId }),
        ...(row.toolCallId === null ? {} : { toolCallId: row.toolCallId }),
        type: row.eventType,
        payload: this.state.readJson(row.payloadHash) as Record<string, unknown>,
      }));
    const { capture, corruptFailure } = this.captureProjectionFromSegmentRow(segment);
    const durableCounts =
      ranges === undefined
        ? { entries: entries.length, events: events.length }
        : {
            entries: sessionRecordCount(this.state, "session_entries", segment.segmentId),
            events: sessionRecordCount(this.state, "session_events", segment.segmentId),
          };
    const integrity = this.segmentIntegrity(
      segment,
      capture,
      durableCounts,
      runState.status,
      corruptFailure,
    );
    return {
      kind: assertSessionSegmentKind(segment.kind),
      captureKey: segment.captureKey,
      attemptId: segment.attemptId,
      nodeId: segment.nodeId,
      sessionId: segment.sessionId,
      ...this.segmentSessionProjection(segment),
      binding,
      entries,
      events,
      capture,
      integrity,
    };
  }

  private finalizeRecordingCaptures(runId: string, reason: string): void {
    for (const segment of this.segmentRows(runId)) {
      if (segment.status !== "recording") continue;
      const capture: WorkflowSessionCapture = {
        schema: SESSION_CAPTURE_SCHEMA,
        eventSchema: SESSION_EVENT_SCHEMA,
        status: "failed",
        eventCount: segment.eventCount,
        entryCount: segment.entryCount,
        lastEventSeq: segment.eventCount,
        failure: {
          failedAt: new Date().toISOString(),
          code: "server_interrupted",
          message: reason,
        },
      };
      const now = Date.now();
      this.state.transaction(() => {
        this.assertSessionWriteAuthority(runId);
        const failureHash = this.state.putJson(capture.failure, now);
        this.state.connection
          .prepare(
            `UPDATE session_segments
             SET status = 'failed', failure_hash = ?, finished_at = ?
             WHERE segment_id = ? AND status = 'recording'`,
          )
          .run(failureHash, now, segment.segmentId);
        const resourceId = segmentResourceId(segment);
        const revision = this.requireResourceRevision(resourceId);
        this.bumpResource(resourceId, revision, now);
        const payloadHash = this.state.putJson(capture, now);
        insertGenericEvent(
          this.state,
          resourceId,
          revision + 1,
          "session.capture_failed",
          "system",
          null,
          payloadHash,
          now,
        );
        const drafts: ViewerDeltaDraft[] = [];
        if (isPrimaryOriginSegment(segment)) {
          const viewerCapture = this.viewerSessionCapture(runId);
          drafts.push({
            targetType: "conversation",
            targetKey: "capture",
            patch: [
              {
                op: "add",
                path: "/capture",
                value: parseJson(canonicalJson(viewerCapture)),
              },
            ],
          });
        }
        drafts.push({
          targetType: "conversation",
          targetKey: "segments",
          patch: [
            {
              op: "replace",
              path: "/segments",
              value: parseJson(canonicalJson(this.viewerSessionSegments(runId))),
            },
          ],
        });
        recordViewerDeltas(this.state, runId, drafts, now);
      });
    }
  }
}

function runViewerTargets(
  state: WorkflowRunState,
  traceEvent: WorkflowTraceEvent,
): ViewerDeltaDraft[] {
  const stepTotal = state.steps.length;
  const stepStart = Math.max(0, stepTotal - VIEWER_PAGE_SIZE);
  const updateTotal = state.updates?.length ?? 0;
  const updateStart = Math.max(0, updateTotal - VIEWER_PAGE_SIZE);
  const compactStep = (step: WorkflowStepRecord) => ({
    attemptId: step.attemptId,
    nodeId: step.nodeId,
    nodeType: step.nodeType,
    outcome: step.outcome,
    startedAt: step.startedAt,
    finishedAt: step.finishedAt,
    prompt: null,
    output: null,
    ...(step.settingsScopeId === undefined ? {} : { settingsScopeId: step.settingsScopeId }),
    ...(step.settingsChangeNumber === undefined
      ? {}
      : { settingsChangeNumber: step.settingsChangeNumber }),
    ...(step.settingsHash === undefined ? {} : { settingsHash: step.settingsHash }),
  });
  const latestStepByNode = new Map<string, WorkflowStepRecord>();
  for (const step of state.steps) latestStepByNode.set(step.nodeId, step);
  const graphSteps = state.steps
    .filter((step) => latestStepByNode.get(step.nodeId) === step)
    .map(compactStep);
  const transitions = new Set<string>();
  for (let index = 1; index < state.steps.length; index += 1) {
    const previous = state.steps[index - 1];
    const current = state.steps[index];
    if (previous !== undefined && current !== undefined) {
      transitions.add(`${previous.nodeId}->${current.nodeId}`);
    }
  }
  const graphPatch: NonNullable<ViewerDeltaDraft["patch"]> = [
    { op: "replace", path: "/state/traceSeq", value: state.traceSeq },
    { op: "replace", path: "/state/updatedAt", value: state.updatedAt },
    { op: "replace", path: "/state/status", value: state.status },
    {
      op: "add",
      path: "/state/updates",
      value: parseJson(canonicalJson(state.updates?.slice(updateStart) ?? [])),
    },
    { op: "add", path: "/state/finishedAt", value: state.finishedAt ?? null },
    { op: "add", path: "/state/currentNode", value: state.currentNode ?? null },
    { op: "add", path: "/state/currentAttemptId", value: state.currentAttemptId ?? null },
    {
      op: "add",
      path: "/state/currentNodeStartedAt",
      value: state.currentNodeStartedAt ?? null,
    },
    {
      op: "add",
      path: "/state/currentNodeTimeoutMs",
      value: state.currentNodeTimeoutMs ?? null,
    },
    {
      op: "add",
      path: "/state/currentSettingsScopeId",
      value: state.currentSettingsScopeId ?? null,
    },
    {
      op: "add",
      path: "/state/currentSettingsChangeNumber",
      value: state.currentSettingsChangeNumber ?? null,
    },
    {
      op: "add",
      path: "/state/currentSettingsHash",
      value: state.currentSettingsHash ?? null,
    },
    { op: "add", path: "/state/statusDetail", value: state.statusDetail ?? null },
    { op: "add", path: "/state/paused", value: state.paused ?? false },
    { op: "add", path: "/state/waitingOn", value: state.waitingOn ?? null },
    {
      op: "add",
      path: "/state/humanDecision",
      value: parseJson(canonicalJson(state.humanDecision ?? null)),
    },
    {
      op: "replace",
      path: "/graphSteps",
      value: parseJson(canonicalJson(graphSteps)),
    },
    {
      op: "replace",
      path: "/takenTransitions",
      value: [...transitions].sort(),
    },
    { op: "replace", path: "/graphCursor", value: Math.max(0, stepTotal - 1) },
    { op: "replace", path: "/stepStart", value: stepStart },
    { op: "replace", path: "/stepTotal", value: stepTotal },
    { op: "replace", path: "/updateStart", value: updateStart },
    { op: "replace", path: "/updateTotal", value: updateTotal },
    { op: "replace", path: "/manifest/status", value: state.status },
    { op: "add", path: "/manifest/finishedAt", value: state.finishedAt ?? null },
    {
      op: "replace",
      path: "/live",
      value: state.status === "running" || state.status === "waiting",
    },
  ];
  const targets: ViewerDeltaDraft[] = [
    { targetType: "graph", patch: graphPatch },
    {
      targetType: "timeline",
      targetKey: "trace:tail",
      patch: viewerTailPatch(traceEvent.seq - 1, [
        parseJson(
          canonicalJson({
            ...traceEvent,
            payload: compactTracePayload(traceEvent.type, traceEvent.payload),
          }),
        ),
      ]),
    },
  ];
  if (traceEvent.type === "node_finished" || traceEvent.type === "node_failed") {
    targets.push({
      targetType: "replay",
      targetKey: "steps:reload",
      patch: [{ op: "replace", path: "/stepTotal", value: stepTotal }],
    });
  }
  return targets;
}

export function readWorkflowRun(
  runId: string,
  options: ReadWorkflowRunOptions & { databasePath?: string } = {},
): LoadedWorkflowRun | null {
  const store = new WorkflowRunStore(options.databasePath ?? workflowStatePath(), {
    readOnly: true,
  });
  try {
    return store.readRun(runId, options);
  } finally {
    store.close();
  }
}

export function listWorkflowRuns(
  options: ReadWorkflowRunOptions & { databasePath?: string } = {},
): LoadedWorkflowRun[] {
  const store = new WorkflowRunStore(options.databasePath ?? workflowStatePath(), {
    readOnly: true,
  });
  try {
    return store.listRuns(options);
  } finally {
    store.close();
  }
}

export function readLastTraceEvent(
  runId: string,
  options: { databasePath?: string } = {},
): WorkflowTraceEvent | null {
  const store = new WorkflowRunStore(options.databasePath ?? workflowStatePath(), {
    readOnly: true,
  });
  try {
    return store.readLastTraceEvent(runId);
  } finally {
    store.close();
  }
}

function insertRunEvent(
  state: StateDatabase,
  resourceId: string,
  revision: number,
  at: string,
  event: WorkflowTraceEventDraft | WorkflowTraceEvent,
): void {
  const payload = compactTracePayload(event.type, event.payload);
  const payloadHash = state.putJson(
    {
      scope: event.scope,
      ...(event.nodeId === undefined ? {} : { nodeId: event.nodeId }),
      ...(event.attemptId === undefined ? {} : { attemptId: event.attemptId }),
      payload,
    },
    Date.parse(at),
  );
  insertGenericEvent(
    state,
    resourceId,
    revision,
    event.type,
    "system",
    null,
    payloadHash,
    Date.parse(at),
  );
}

function compactTracePayload(
  eventType: string,
  payload: Record<string, unknown>,
): Record<string, unknown> {
  if (eventType === "agent_prompt_sent" && Object.hasOwn(payload, "prompt")) {
    const { prompt: _prompt, ...rest } = payload;
    return { ...rest, promptStored: true };
  }
  if (eventType === "node_finished" || eventType === "node_failed") {
    const {
      output: _output,
      action: _action,
      assistantMessage: _assistantMessage,
      conversation: _conversation,
      error: _error,
      ...rest
    } = payload;
    return { ...rest, ...(Object.hasOwn(payload, "output") ? { outputStored: true } : {}) };
  }
  if (eventType === "include_exited" && Object.hasOwn(payload, "output")) {
    const { output: _output, ...rest } = payload;
    return { ...rest, outputStored: true };
  }
  if (eventType === "run_started" && Object.hasOwn(payload, "input")) {
    const { input: _input, ...rest } = payload;
    return { ...rest, inputStored: true };
  }
  if (Object.hasOwn(payload, "finalOutput")) {
    const { finalOutput: _finalOutput, ...rest } = payload;
    return { ...rest, finalOutputStored: true };
  }
  return payload;
}

function insertGenericEvent(
  state: StateDatabase,
  resourceId: string,
  revision: number,
  eventType: string,
  actorType: string,
  actorId: string | null,
  payloadHash: Buffer | null,
  now: number,
): void {
  state.connection
    .prepare(
      `INSERT INTO events(
         event_id, resource_id, resource_revision, event_type,
         actor_type, actor_id, payload_hash, recorded_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `event-${randomUUID()}`,
      resourceId,
      revision,
      eventType,
      actorType,
      actorId,
      payloadHash,
      now,
    );
}

function sourceForState(
  state: WorkflowRunState,
  definitionDigest: Buffer,
): { type: "builtin" | "file"; ref: string; revision: string } {
  const source = state.workflowSource;
  if (source?.kind === "builtin")
    return { type: "builtin", ref: source.id, revision: source.revision };
  if (source?.kind === "file") return { type: "file", ref: source.path, revision: source.hash };
  return {
    type: "file",
    ref: `inline:${state.workflowName}`,
    revision: definitionDigest.toString("hex"),
  };
}

function sourceParts(source: WorkflowSource): {
  type: "builtin" | "file";
  ref: string;
  revision: string;
} {
  return source.kind === "builtin"
    ? { type: "builtin", ref: source.id, revision: source.revision }
    : { type: "file", ref: source.path, revision: source.hash };
}

function workflowSourceFromRow(row: RunSourceRow): WorkflowSource {
  return row.sourceType === "builtin"
    ? { kind: "builtin", id: row.sourceRef, revision: row.sourceRevision }
    : { kind: "file", path: row.sourceRef, hash: row.sourceRevision };
}

function sessionRecordCount(
  state: StateDatabase,
  table: "session_entries" | "session_events",
  segmentId: string,
): number {
  const row = state.connection
    .prepare(`SELECT count(*) AS count FROM ${table} WHERE segment_id = ?`)
    .get(segmentId);
  return isCountRow(row) ? row.count : 0;
}

function segmentIdFor(runId: string, attemptId?: string): string {
  return `segment-${createHash("sha256")
    .update(`${runId}\0${attemptId ?? ""}`)
    .digest("hex")
    .slice(0, 40)}`;
}

function segmentResourceId(segment: SegmentRow): string {
  return resourceIdFor("session", segment.segmentId);
}

function outcomeStatus(outcome: string): string {
  switch (outcome) {
    case "ok":
      return "completed";
    case "timed_out":
      return "timed_out";
    case "cancelled":
      return "cancelled";
    default:
      return "failed";
  }
}

function outcomeForStatus(status: string): WorkflowStepRecord["outcome"] {
  switch (status) {
    case "completed":
      return "ok";
    case "timed_out":
      return "timed_out";
    case "cancelled":
      return "cancelled";
    case "failed":
      return "failed";
    default:
      throw new Error(`Workflow step has nonterminal status: ${status}`);
  }
}

function attemptReceipt(step: WorkflowStepRecord): StoredAttemptReceipt {
  return {
    ...(step.action === undefined ? {} : { action: step.action }),
    ...(step.assistantMessage === undefined ? {} : { assistantMessage: step.assistantMessage }),
  };
}

function promptFromEntry(value: unknown): string | null {
  if (!isRecord(value)) return null;
  const content = value.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  return content
    .filter(isRecord)
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .filter((text) => text.length !== 0)
    .join("\n");
}

function assistantOutputFromEntry(value: unknown, maxChars?: number): string {
  if (!isRecord(value) || !isRecord(value.message)) {
    throw new Error("Assistant response entry is invalid");
  }
  const message = value.message;
  if (message.role !== "assistant" || !Array.isArray(message.content)) {
    throw new Error("Assistant response entry does not contain an assistant message");
  }
  const text = message.content
    .filter(isRecord)
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n");
  if (text.trim().length === 0) throw new Error("Assistant response entry has no visible text");
  if (maxChars !== undefined && text.length > maxChars) {
    throw new Error(`Assistant response exceeds its stored limit of ${maxChars} characters`);
  }
  return text;
}

function resultForStep(step: WorkflowStepRecord): WorkflowNodeResult {
  return {
    attemptId: step.attemptId,
    nodeId: step.nodeId,
    nodeType: step.nodeType,
    outcome: step.outcome,
    startedAt: step.startedAt,
    finishedAt: step.finishedAt,
    durationMs: Date.parse(step.finishedAt) - Date.parse(step.startedAt),
    ...(step.outcome === "ok" ? { output: step.output } : {}),
    ...(step.error === undefined ? {} : { error: step.error }),
  };
}

function traceScope(value: unknown): WorkflowTraceEvent["scope"] {
  return value === "node" || value === "agent" || value === "action" || value === "session"
    ? value
    : "run";
}

function isCoAgentAttemptRow(value: unknown): value is CoAgentAttemptRow {
  return (
    isRecord(value) &&
    typeof value.attemptId === "string" &&
    typeof value.runId === "string" &&
    typeof value.nodeId === "string" &&
    (typeof value.sessionKey === "string" || value.sessionKey === null) &&
    (typeof value.backendId === "string" || value.backendId === null) &&
    typeof value.terminalName === "string" &&
    (typeof value.inboxKey === "string" || value.inboxKey === null) &&
    typeof value.orchestratorKey === "string" &&
    isCoAgentAttemptLaunchStatus(value.launchStatus) &&
    (typeof value.error === "string" || value.error === null) &&
    (typeof value.reportId === "string" || value.reportId === null) &&
    (typeof value.reportState === "string" || value.reportState === null) &&
    (Buffer.isBuffer(value.reportPayloadHash) || value.reportPayloadHash === null) &&
    (typeof value.reportedAt === "number" || value.reportedAt === null) &&
    typeof value.reminderCount === "number" &&
    (typeof value.lastReminderAt === "number" || value.lastReminderAt === null) &&
    (typeof value.spawnedAt === "number" || value.spawnedAt === null) &&
    typeof value.updatedAt === "number"
  );
}

function isCoAgentSessionRow(value: unknown): value is CoAgentSessionRow {
  return (
    isRecord(value) &&
    typeof value.runId === "string" &&
    typeof value.sessionKey === "string" &&
    typeof value.nodeId === "string" &&
    typeof value.piSessionId === "string" &&
    (typeof value.piSessionFile === "string" || value.piSessionFile === null) &&
    typeof value.sessionDir === "string" &&
    typeof value.createdAt === "number" &&
    typeof value.updatedAt === "number"
  );
}

function isNodeAttemptIdentityRow(value: unknown): value is NodeAttemptIdentityRow {
  return isRecord(value) && typeof value.runId === "string" && typeof value.nodeId === "string";
}

function assertCoAgentText(value: string, field: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${field} must be a non-empty string`);
  }
}

function assertCoAgentReportId(value: string): void {
  if (typeof value !== "string" || value.length === 0 || value.length > 200) {
    throw new Error("Co-agent report id must be 1 to 200 characters");
  }
  if (hasControlCharacters(value)) {
    throw new Error("Co-agent report id must not contain control characters");
  }
}

function assertCoAgentReportMessage(value: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error("Co-agent report message must be a non-empty string");
  }
  if (Buffer.byteLength(value, "utf8") > CO_AGENT_REPORT_MESSAGE_MAX_BYTES) {
    throw new Error(
      `Co-agent report message must be at most ${CO_AGENT_REPORT_MESSAGE_MAX_BYTES} bytes`,
    );
  }
}

function assertCoAgentReportData(data: JsonValue): void {
  /* canonicalJson rejects values that are not finite JSON. */
  const bytes = Buffer.byteLength(canonicalJson(data), "utf8");
  if (bytes > CO_AGENT_REPORT_DATA_MAX_BYTES) {
    throw new Error(`Co-agent report data must be at most ${CO_AGENT_REPORT_DATA_MAX_BYTES} bytes`);
  }
}

function hasControlCharacters(value: string): boolean {
  return [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 32 || (code >= 127 && code <= 159);
  });
}

function assertCoAgentReportState(value: unknown): asserts value is CoAgentReportState {
  if (!isCoAgentAttemptReportState(value)) {
    throw new Error("Co-agent report state is invalid");
  }
}

function coAgentReportStateOf(value: unknown): CoAgentReportState {
  assertCoAgentReportState(value);
  return value;
}

function emptySegment(): SessionCaptureSegment {
  return {
    kind: "origin",
    captureKey: null,
    attemptId: null,
    nodeId: null,
    sessionId: "",
    sessionKey: null,
    sessionFile: null,
    sessionFileAvailable: false,
    sessionResumeCommand: null,
    binding: null,
    entries: [],
    events: [],
    capture: null,
    integrity: { status: "unavailable", diagnostics: [] },
  };
}

function isPrimaryOriginSegment(segment: SegmentRow): boolean {
  return segment.kind === "origin" && segment.captureKey === null;
}

function isSharedChildSessionSegment(segment: SegmentRow): boolean {
  return segment.kind === "child" && segment.captureKey?.startsWith("child-session:") === true;
}

function isTerminalRunStatus(status: string): boolean {
  return (
    status === "completed" ||
    status === "failed" ||
    status === "timed_out" ||
    status === "cancelled"
  );
}

function assertSessionSegmentKind(value: string): SessionSegmentSummary["kind"] {
  if (!isSessionSegmentKind(value)) {
    throw new Error(`Unknown session segment kind: ${value}`);
  }
  return value;
}

function validateSessionOwner(owner: WorkflowSessionOwner): void {
  if (!isRecord(owner) || !isSessionOwnerKind(owner.kind)) {
    throw new Error("Session owner kind is invalid");
  }
  if (owner.kind === "step") {
    if (
      typeof owner.nodeId !== "string" ||
      owner.nodeId.length === 0 ||
      typeof owner.attemptId !== "string" ||
      owner.attemptId.length === 0
    ) {
      throw new Error("Step session owner requires a non-empty nodeId and attemptId");
    }
    return;
  }
  if ("nodeId" in owner || "attemptId" in owner) {
    throw new Error("Only a step session owner may name a node or attempt");
  }
}

function sessionOwnerColumns(owner: WorkflowSessionOwner): {
  kind: string;
  nodeId: string | null;
  attemptId: string | null;
} {
  return owner.kind === "step"
    ? { kind: "step", nodeId: owner.nodeId, attemptId: owner.attemptId }
    : { kind: owner.kind, nodeId: null, attemptId: null };
}

function sessionOwnerFromColumns(
  kind: string,
  nodeId: string | null,
  attemptId: string | null,
): WorkflowSessionOwner {
  if (!isSessionOwnerKind(kind)) throw new Error(`Unknown session owner kind: ${kind}`);
  if (kind === "step") {
    if (nodeId === null || attemptId === null) {
      throw new Error("Step session owner row is missing its node or attempt id");
    }
    return { kind: "step", nodeId, attemptId };
  }
  if (nodeId !== null || attemptId !== null) {
    throw new Error("Non-step session owner row must not name a node or attempt");
  }
  return { kind };
}

function assertSessionEventType(value: string): WorkflowSessionEventType {
  switch (value) {
    case "turn_started":
    case "turn_finished":
    case "message_started":
    case "assistant_event":
    case "message_finished":
    case "tool_execution_started":
    case "tool_execution_finished":
      return value;
    default:
      throw new Error(`Unknown session event type: ${value}`);
  }
}

function validateSessionEventRecord(record: WorkflowSessionEventRecord): void {
  if (!Number.isSafeInteger(record.seq) || record.seq < 1) {
    throw new Error("Session event seq must be a positive safe integer");
  }
  if (
    typeof record.at !== "string" ||
    record.at.length === 0 ||
    !isRecord(record.owner) ||
    typeof record.type !== "string" ||
    record.type.length === 0 ||
    typeof record.payload !== "object" ||
    record.payload === null ||
    Array.isArray(record.payload)
  ) {
    throw new Error("Session event is missing required envelope fields");
  }
  validateSessionOwner(record.owner);
  if (
    record.type === "assistant_event" &&
    ["text_delta", "thinking_delta", "toolcall_delta"].includes(String(record.payload.type))
  ) {
    throw new Error("Incremental assistant events are not durable session facts");
  }
}

function validateSessionCapture(capture: WorkflowSessionCapture): void {
  if (
    capture.schema !== SESSION_CAPTURE_SCHEMA ||
    capture.eventSchema !== SESSION_EVENT_SCHEMA ||
    !["recording", "complete", "failed"].includes(capture.status) ||
    !Number.isSafeInteger(capture.eventCount) ||
    capture.eventCount < 0 ||
    !Number.isSafeInteger(capture.entryCount) ||
    capture.entryCount < 0 ||
    !Number.isSafeInteger(capture.lastEventSeq) ||
    capture.lastEventSeq < 0
  ) {
    throw new Error("Invalid session capture projection");
  }
  if (capture.status === "failed" && capture.failure === undefined) {
    throw new Error("Failed session capture requires failure details");
  }
  if (capture.status !== "failed" && capture.failure !== undefined) {
    throw new Error("Only failed session capture may contain failure details");
  }
}

function followUpIdFor(runId: string, requestId: string): string {
  const digest = createHash("sha256").update(`${runId}\0${requestId}`).digest("hex").slice(0, 40);
  return `follow-up-${digest}`;
}

function assertRequestId(requestId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,511}$/u.test(requestId)) {
    throw new Error("Workflow request ID must be a stable identifier of at most 512 characters");
  }
}

function assertSourceType(source: string): void {
  if (typeof source !== "string" || source.trim().length === 0 || source.length > 128) {
    throw new Error("Workflow change source must be a non-empty string of at most 128 characters");
  }
}

function assertActorType(value: string): ActorType {
  if (
    value !== "session" &&
    value !== "server" &&
    value !== "resource_manager" &&
    value !== "channel" &&
    value !== "human" &&
    value !== "policy" &&
    value !== "control" &&
    value !== "system"
  ) {
    throw new Error(`Unknown saved actor type: ${value}`);
  }
  return value;
}

function assertFollowUpState(value: string): WorkflowFollowUpState {
  if (value !== "queued" && value !== "removed" && value !== "cancelled") {
    throw new Error(`Unknown workflow follow-up state: ${value}`);
  }
  return value;
}

function isSettingsScopeRow(value: unknown): value is SettingsScopeRow {
  return (
    isRecord(value) &&
    typeof value.scopeId === "string" &&
    typeof value.resourceId === "string" &&
    typeof value.originRunId === "string" &&
    typeof value.activeRunId === "string" &&
    typeof value.mountPath === "string" &&
    typeof value.invocation === "number" &&
    Buffer.isBuffer(value.currentHash) &&
    typeof value.revision === "number" &&
    typeof value.createdAt === "number" &&
    typeof value.updatedAt === "number"
  );
}

function isSettingsProjectionRow(value: unknown): value is SettingsProjectionRow {
  return (
    isRecord(value) &&
    typeof value.scopeId === "string" &&
    Buffer.isBuffer(value.initialHash) &&
    Buffer.isBuffer(value.currentHash) &&
    typeof value.revision === "number"
  );
}

function isSettingsProjectionChangeRow(value: unknown): value is SettingsProjectionChangeRow {
  return (
    isRecord(value) &&
    typeof value.changeNumber === "number" &&
    Buffer.isBuffer(value.patchHash) &&
    Buffer.isBuffer(value.beforeHash) &&
    Buffer.isBuffer(value.afterHash)
  );
}

function isSettingsChangeRow(value: unknown): value is SettingsChangeRow {
  return (
    isRecord(value) &&
    typeof value.changeId === "string" &&
    typeof value.scopeId === "string" &&
    typeof value.requestId === "string" &&
    typeof value.changeNumber === "number" &&
    typeof value.actorType === "string" &&
    (typeof value.actorId === "string" || value.actorId === null) &&
    typeof value.sourceType === "string" &&
    Buffer.isBuffer(value.patchHash) &&
    Buffer.isBuffer(value.beforeHash) &&
    Buffer.isBuffer(value.afterHash) &&
    typeof value.acceptedAt === "number"
  );
}

function isFollowUpRow(value: unknown): value is FollowUpRow {
  return (
    isRecord(value) &&
    typeof value.followUpId === "string" &&
    typeof value.resourceId === "string" &&
    typeof value.runId === "string" &&
    typeof value.requestId === "string" &&
    typeof value.orderNumber === "number" &&
    typeof value.targetSessionId === "string" &&
    typeof value.actorType === "string" &&
    (typeof value.actorId === "string" || value.actorId === null) &&
    typeof value.sourceType === "string" &&
    Buffer.isBuffer(value.promptHash) &&
    typeof value.status === "string" &&
    (Buffer.isBuffer(value.reasonHash) || value.reasonHash === null) &&
    typeof value.createdAt === "number" &&
    typeof value.updatedAt === "number" &&
    typeof value.revision === "number"
  );
}

function isStatusRow(value: unknown): value is { status: string } {
  return isRecord(value) && typeof value.status === "string";
}

function isCountRow(value: unknown): value is { count: number } {
  return isRecord(value) && typeof value.count === "number";
}

function isStepIndexRow(value: unknown): value is { stepIndex: number } {
  return isRecord(value) && typeof value.stepIndex === "number";
}

function isNextOrderRow(value: unknown): value is { nextOrder: number } {
  return isRecord(value) && typeof value.nextOrder === "number";
}

function isViewerSessionCheckpointRow(value: unknown): value is ViewerSessionCheckpointRow {
  return isRecord(value) && typeof value.eventSeq === "number" && Buffer.isBuffer(value.stateHash);
}

function isViewerSessionEventRow(value: unknown): value is ViewerSessionEventRow {
  return (
    isRecord(value) &&
    typeof value.eventSeq === "number" &&
    typeof value.eventType === "string" &&
    typeof value.ownerKind === "string" &&
    (typeof value.ownerNodeId === "string" || value.ownerNodeId === null) &&
    (typeof value.ownerAttemptId === "string" || value.ownerAttemptId === null) &&
    (typeof value.turnId === "string" || value.turnId === null) &&
    (typeof value.messageId === "string" || value.messageId === null) &&
    (typeof value.toolCallId === "string" || value.toolCallId === null) &&
    Buffer.isBuffer(value.payloadHash) &&
    typeof value.recordedAt === "number"
  );
}

function isTemporalSessionState(value: unknown): value is TemporalSessionState {
  return (
    isRecord(value) &&
    typeof value.throughSeq === "number" &&
    Array.isArray(value.messages) &&
    Array.isArray(value.tools) &&
    Array.isArray(value.settledEntryIds) &&
    value.settledEntryIds.every((item) => typeof item === "string") &&
    Array.isArray(value.diagnostics) &&
    value.diagnostics.every((item) => typeof item === "string")
  );
}

function boundedTemporalCheckpoint(state: TemporalSessionState): TemporalSessionState {
  const messages = state.messages.filter((message) => message.status === "streaming");
  const activeMessages = new Set(messages.map((message) => message.messageId));
  return {
    ...state,
    messages,
    tools: state.tools.filter(
      (tool) => tool.status === "running" && activeMessages.has(tool.messageId),
    ),
    settledEntryIds: [],
    diagnostics: ["earlier session messages are outside this page"],
  };
}

function assertValidRunId(runId: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(runId)) {
    throw new Error(`Invalid workflow run id: ${JSON.stringify(runId)}`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRunRow(value: unknown): value is RunRow {
  return isRecord(value);
}

function savedCurrentSettingsBinding(
  scopeId: string | null,
  changeNumber: number | null,
  settingsHash: Buffer | null,
): Pick<
  WorkflowRunState,
  "currentSettingsScopeId" | "currentSettingsChangeNumber" | "currentSettingsHash"
> {
  if (scopeId === null && changeNumber === null && settingsHash === null) return {};
  if (scopeId === null || changeNumber === null || settingsHash === null) {
    throw new Error("Saved current workflow settings binding is incomplete");
  }
  return {
    currentSettingsScopeId: scopeId,
    currentSettingsChangeNumber: changeNumber,
    currentSettingsHash: settingsHash.toString("hex"),
  };
}

function savedStepSettingsBinding(
  scopeId: string | null,
  changeNumber: number | null,
  settingsHash: Buffer | null,
): Pick<WorkflowStepRecord, "settingsScopeId" | "settingsChangeNumber" | "settingsHash"> {
  if (scopeId === null && changeNumber === null && settingsHash === null) return {};
  if (scopeId === null || changeNumber === null || settingsHash === null) {
    throw new Error("Saved workflow step settings binding is incomplete");
  }
  return {
    settingsScopeId: scopeId,
    settingsChangeNumber: changeNumber,
    settingsHash: settingsHash.toString("hex"),
  };
}

function isRunIdRow(value: unknown): value is { runId: string } {
  return isRecord(value);
}

function isRunStepIdentityRow(value: unknown): value is {
  stepIndex: number;
  attemptId: string;
} {
  return isRecord(value);
}

function isStepRow(value: unknown): value is StepRow {
  return isRecord(value);
}

function isRunSourceRow(value: unknown): value is RunSourceRow {
  return isRecord(value);
}

function isSegmentIdentityRow(value: unknown): value is { segmentId: string; entryHash: Buffer } {
  return isRecord(value) && typeof value.segmentId === "string" && Buffer.isBuffer(value.entryHash);
}

function isEntryIdentityRow(value: unknown): value is { entryId: string } {
  return isRecord(value) && typeof value.entryId === "string";
}

function isActiveAttemptRow(value: unknown): value is {
  attemptId: string;
  nodeId: string;
  startedAt: number | null;
  timeoutMs: number | null;
  activeElapsedMs: number;
  settingsScopeId: string | null;
  settingsChangeNumber: number | null;
  settingsHash: Buffer | null;
} {
  return isRecord(value);
}

function isDecisionReceiptRow(value: unknown): value is {
  requestHash: Buffer;
  responseHash: Buffer;
} {
  return (
    isRecord(value) && Buffer.isBuffer(value.requestHash) && Buffer.isBuffer(value.responseHash)
  );
}

function isUpdateRow(value: unknown): value is UpdateRow {
  return isRecord(value);
}

function isRevisionRow(value: unknown): value is { revision: number } {
  return isRecord(value);
}

function isAttemptNumberRow(value: unknown): value is { attemptNumber: number } {
  return isRecord(value);
}

function isUpdateSequenceRow(value: unknown): value is { updateSeq: number } {
  return isRecord(value);
}

function isEventRow(value: unknown): value is EventRow {
  return isRecord(value);
}

function isSegmentRow(value: unknown): value is SegmentRow {
  return isRecord(value);
}

function isSegmentAttemptRow(value: unknown): value is SegmentAttemptRow {
  return (
    isRecord(value) &&
    typeof value.attemptId === "string" &&
    typeof value.nodeId === "string" &&
    (typeof value.firstEntryId === "string" || value.firstEntryId === null) &&
    (typeof value.lastEntryId === "string" || value.lastEntryId === null) &&
    (typeof value.promptEntryId === "string" || value.promptEntryId === null) &&
    (typeof value.responseEntryId === "string" || value.responseEntryId === null)
  );
}

function isCaptureFailureValue(value: unknown): value is WorkflowSessionCaptureFailure {
  return (
    isRecord(value) &&
    typeof value.failedAt === "string" &&
    value.failedAt.length > 0 &&
    typeof value.code === "string" &&
    value.code.length > 0 &&
    typeof value.message === "string" &&
    value.message.length > 0
  );
}

function isNodeIdRow(value: unknown): value is { nodeId: string } {
  return isRecord(value) && typeof value.nodeId === "string" && value.nodeId.length > 0;
}

function isSessionIdRow(value: unknown): value is { sessionId: string } {
  return isRecord(value) && typeof value.sessionId === "string" && value.sessionId.length > 0;
}

function isSessionEntryRow(value: unknown): value is SessionEntryRow {
  return isRecord(value);
}

function isSessionEventRow(value: unknown): value is SessionEventRow {
  return isRecord(value);
}

function isLeaseAuthorityRow(value: unknown): value is {
  generation: number;
  ownerType: OwnerType | null;
  ownerId: string | null;
  tokenHash: Buffer | null;
  expiresAt: number | null;
} {
  return isRecord(value);
}

type ApplyingEffectRow = {
  effectId: string;
  resourceId: string;
  payloadHash: Buffer;
  attemptCount: number;
};

type WorkflowEffectRow = {
  status: "pending" | "applying" | "applied" | "rejected" | "ambiguous" | "cancelled";
  payloadHash: Buffer;
  resultHash: Buffer | null;
  attemptCount: number;
};

function isApplyingEffectRow(value: unknown): value is ApplyingEffectRow {
  return (
    isRecord(value) &&
    typeof value.effectId === "string" &&
    typeof value.resourceId === "string" &&
    Buffer.isBuffer(value.payloadHash) &&
    typeof value.attemptCount === "number"
  );
}

function effectRecoveryFromPayload(value: JsonValue): WorkflowEffectRecovery {
  return typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    value.recovery === "idempotent"
    ? "idempotent"
    : "manual";
}

function isWorkflowEffectRow(value: unknown): value is WorkflowEffectRow {
  return (
    isRecord(value) &&
    typeof value.status === "string" &&
    Buffer.isBuffer(value.payloadHash) &&
    (value.resultHash === null || Buffer.isBuffer(value.resultHash)) &&
    typeof value.attemptCount === "number"
  );
}

function isWorkflowEffectIdentityRow(
  value: unknown,
): value is { resourceId: string; status: string } {
  return (
    isRecord(value) && typeof value.resourceId === "string" && typeof value.status === "string"
  );
}

function isResourceIdRow(value: unknown): value is { resourceId: string } {
  return isRecord(value) && typeof value.resourceId === "string";
}

function workflowEffectId(
  sourceResourceId: string,
  effectType: string,
  idempotencyKey: string,
): string {
  const digest = createHash("sha256")
    .update(`${sourceResourceId}\0${effectType}\0${idempotencyKey}`)
    .digest("hex")
    .slice(0, 40);
  return `effect-${digest}`;
}

function requireBoundedEffectText(value: string, label: string): void {
  if (typeof value !== "string" || value.length === 0 || value.length > 256) {
    throw new Error(`Managed effect ${label} must be nonempty text of at most 256 characters`);
  }
}

export function createDefinitionSnapshot(workflow: WorkflowDefinition): WorkflowDefinitionSnapshot {
  const metadata = compositionMetadata(workflow);
  const composition = metadata?.snapshot;
  const settingsScopes = Object.values(metadata?.scopes ?? {})
    .filter((scope) => scope.path !== "" && scope.settings !== undefined)
    .sort((left, right) => left.path.localeCompare(right.path))
    .map((scope) => ({
      mountPath: scope.path.split("/"),
      settings: snapshotSettings(scope.settings!),
    }));
  return {
    schema: DEFINITION_SNAPSHOT_SCHEMA,
    name: workflow.name,
    ...(workflow.contractId !== undefined ? { contractId: workflow.contractId } : {}),
    startAt: workflow.startAt,
    nodes: Object.fromEntries(
      Object.entries(workflow.nodes).map(([nodeId, node]) => [
        nodeId,
        snapshotNode(workflow, nodeId, node),
      ]),
    ),
    edges: structuredClone(workflow.edges),
    ...(composition !== undefined ? { composition: structuredClone(composition) } : {}),
    ...(workflow.settings !== undefined ? { settings: snapshotSettings(workflow.settings) } : {}),
    ...(settingsScopes.length > 0 ? { settingsScopes } : {}),
  };
}

function snapshotNode(
  workflow: WorkflowDefinition,
  nodeId: string,
  node: WorkflowNodeDefinition,
): WorkflowNodeSnapshot {
  const composition = compositionMetadata(workflow);
  const entry = composition?.entries[nodeId];
  const exit = composition?.exits[nodeId];
  const scope = Object.values(composition?.scopes ?? {})
    .filter((candidate) => candidate.path !== "" && nodeId.startsWith(`${candidate.path}/`))
    .sort((a, b) => b.path.length - a.path.length)[0];
  const mountPath = entry?.mountPath ?? exit?.mountPath ?? scope?.path;
  const localNodeId =
    entry !== undefined
      ? entry.mountName
      : exit !== undefined
        ? exit.exitName
        : scope !== undefined
          ? nodeId.slice(scope.path.length + 1)
          : undefined;
  const common: WorkflowNodeSnapshot = {
    nodeType: node.nodeType,
    ...(mountPath !== undefined ? { mountPath: mountPath.split("/") } : {}),
    ...(localNodeId !== undefined ? { localNodeId } : {}),
    ...(entry !== undefined
      ? { includeTransition: "entry" as const }
      : exit !== undefined
        ? { includeTransition: "exit" as const }
        : {}),
    ...(typeof node.timeoutMs === "number" || node.timeoutMs === null
      ? { timeoutMs: node.timeoutMs }
      : {}),
    ...(node.statusDetail !== undefined ? { statusDetail: node.statusDetail } : {}),
  };
  if (node.nodeType === "agent") {
    if (node.expectedOutput !== undefined) common.expectedOutput = node.expectedOutput;
    if (node.allowedTools !== undefined) common.allowedTools = [...node.allowedTools];
  }
  if (node.nodeType === "compute" && node.settingsRoute === true) {
    common.settingsRoute = true;
  }
  if (node.nodeType === "notify") common.summary = node.kind ?? "progress";
  if (node.nodeType === "co-agent") {
    // A role is optional display text: omit the key when it was not authored so
    // old and new snapshots stay readable, and derive a label at render time.
    if (node.role !== undefined) common.role = node.role;
    if (typeof node.projectCwd === "string") {
      common.projectCwd = node.projectCwd;
    } else {
      // A resolver value is only known per attempt, so the snapshot records the
      // dynamic contract instead of guessing a path. That keeps snapshots and
      // digests JSON-stable for workflows whose directory varies per run.
      common.projectCwdDynamic = true;
    }
    if (node.skills !== undefined) common.skills = [...node.skills];
    // Authored extension paths only: the bridge and the environment allowlist
    // are spawn-time inputs and stay out of the durable snapshot. A resolver is
    // recorded as the dynamic flag, like `modelDynamic`, so the same definition
    // digests the same whatever a run input chooses.
    if (typeof node.extensions === "function") {
      common.extensionsDynamic = true;
    } else if (node.extensions !== undefined) {
      common.extensions = [...node.extensions];
    }
    if (node.allowedTools !== undefined) common.allowedTools = [...node.allowedTools];
    if (typeof node.model === "string") {
      common.model = node.model;
    } else if (typeof node.model === "function") {
      // Same contract as `projectCwdDynamic`: a resolver value is only known per
      // attempt, so the snapshot records the dynamic flag instead of a model a
      // run input chose, which would make the same definition digest different.
      common.modelDynamic = true;
    }
    if (node.thinking !== undefined) common.thinking = node.thinking;
    if (node.sessionKey !== undefined) common.sessionKey = node.sessionKey;
    if (node.workerRetention !== undefined) common.workerRetention = node.workerRetention;
    if (node.recovery !== undefined) common.recovery = node.recovery;
    if (node.onMissingReport !== undefined) common.onMissingReport = node.onMissingReport;
    if (node.maxReportReminders !== undefined) {
      common.maxReportReminders = node.maxReportReminders;
    }
    // The report contract is copied, never aliased: the snapshot is durable and
    // the authored definition stays mutable. A message-only opt-out is recorded
    // as `null` so the viewer and diagnostics can explain the absent schema.
    const reportContract = coAgentReportContract(node);
    if (reportContract.mode === "typed") {
      common.reportSchema = structuredClone(reportContract.schema);
    } else if (reportContract.mode === "message-only") {
      common.reportSchema = null;
    }
    if (node.reportExample !== undefined) {
      common.reportExample = structuredClone(node.reportExample);
    }
  }
  if (node.nodeType === "checkpoint" && node.summary !== undefined) common.summary = node.summary;
  const checkpointHuman =
    node.nodeType === "checkpoint" ? (node.humanReview ?? node.humanDecision) : undefined;
  if (node.nodeType === "checkpoint" && checkpointHuman !== undefined) {
    const human = checkpointHuman;
    common.humanDecision = {
      audience: typeof human.audience === "string" ? human.audience : "<dynamic>",
      ...(typeof human.audience === "function" ? { dynamicAudience: true } : {}),
      choices: structuredClone(human.choices),
      ...(human.onTimeout !== undefined && typeof human.onTimeout !== "function"
        ? { onTimeout: structuredClone(human.onTimeout) }
        : {}),
      ...(typeof human.onTimeout === "function" ? { dynamicTimeout: true } : {}),
    };
    if (node.humanReview !== undefined) {
      const review = node.humanReview.review;
      common.humanReview = {
        audience: common.humanDecision.audience,
        ...(common.humanDecision.dynamicAudience === true ? { dynamicAudience: true } : {}),
        choices: structuredClone(node.humanReview.choices),
        review: {
          ...(review.schema === undefined ? {} : { schema: review.schema }),
          bundleId: review.bundleId,
          bundleRevision: review.bundleRevision,
          artifactIds: [...review.artifactIds],
          tourId: review.tourId,
          responseSchema: structuredClone(review.responseSchema),
          responseSchemaDigest: reviewJsonDigest(review.responseSchema),
          ...(review.brief === undefined ? {} : { brief: structuredClone(review.brief) }),
        },
        ...(node.humanReview.onTimeout !== undefined &&
        typeof node.humanReview.onTimeout !== "function"
          ? { onTimeout: structuredClone(node.humanReview.onTimeout) }
          : {}),
        ...(typeof node.humanReview.onTimeout === "function" ? { dynamicTimeout: true } : {}),
      };
    }
  }
  if (node.nodeType === "action") {
    common.actionExecution = "exec" in node ? "shell" : "function";
    /* istanbul ignore else -- validated action nodes always declare a managed effect */
    if (node.effect !== undefined) {
      common.effect = { type: node.effect.type, recovery: node.effect.recovery };
    }
  }
  return common;
}

function snapshotSettings(
  settings: NonNullable<WorkflowDefinition["settings"]>,
): WorkflowSettingsSnapshot {
  return {
    ...(settings.description !== undefined ? { description: settings.description } : {}),
    paths: settings.paths.map((rule) => ({
      path: rule.path,
      permissions: Object.fromEntries(
        Object.entries(rule.permissions).map(([permission, actors]) => [
          permission,
          actors === undefined ? [] : [...actors],
        ]),
      ),
    })),
  };
}
