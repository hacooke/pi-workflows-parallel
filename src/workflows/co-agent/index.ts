/**
 * Co-agent primitives (HCO-67): the pi-co-agent client seam, worker naming,
 * report parsing, and per-run inbox orchestration; the node runtime loop
 * (HCO-74); and restart recovery with retention cleanup (HCO-75).
 *
 * This layer owns only transport-facing primitives and the node runtime. The
 * child bridge lives in `src/extension/co-agent-bridge.ts`.
 *
 * Dependency note: `package.json` pins `@hacooke/pi-co-agent` to the published
 * `0.2.0` package. The runtime is imported statically; the transport is a hard
 * dependency of this package.
 */

export {
  CO_AGENT_PROGRESS_KEY_PREFIX,
  CO_AGENT_WAIT_SLICE_MS,
  coAgentAllowedTools,
  coAgentReminderMessage,
  coAgentReportReminderBudget,
  runCoAgentNode,
  shouldCloseWorker,
  workflowStatusBridgePath,
  type CoAgentPublishUpdate,
  type CoAgentRuntimeOptions,
  type CoAgentRuntimeStore,
  type CoAgentWorker,
  type CoAgentWorkerOutcome,
} from "./runtime.js";

export {
  createCoAgentClient,
  defaultCoAgentClient,
  initialiseCoAgentClient,
  resetCoAgentClient,
  type CoAgentClient,
  type CoAgentClientOptions,
  type CoAgentCloseOptions,
  type CoAgentWaitOptions,
} from "./client.js";
export {
  CO_AGENT_BACKEND_NAME_LIMIT,
  CO_AGENT_KEY_MAX_LENGTH,
  CO_AGENT_LOGICAL_NAME_MAX,
  CO_AGENT_NAME_HASH_LENGTH,
  CO_AGENT_RUN_KEY_PREFIX,
  coAgentOrchestratorKey,
  coAgentSpawnName,
  sanitizeCoAgentKey,
  type CoAgentSpawnNameInput,
} from "./naming.js";
export {
  CO_AGENT_SESSION_DIR_ENV,
  CO_AGENT_SESSION_IDENTITY_FIELDS,
  CO_AGENT_SESSION_IDENTITY_SCHEMA,
  CO_AGENT_SESSION_FILE_PROBE_MAX_BYTES,
  CO_AGENT_SESSION_ID_MAX_LENGTH,
  CO_AGENT_SESSION_ID_PREFIX,
  CO_AGENT_SESSION_PATH_MAX_LENGTH,
  CO_AGENT_SESSION_ROOT_DIRNAME,
  CO_AGENT_CAPTURE_SPOOL_EXTENSION,
  CO_AGENT_SESSION_SPOOL_DIRNAME,
  CO_AGENT_SESSION_SPOOL_ENV,
  assertCoAgentSessionId,
  assertCoAgentSessionPath,
  coAgentSessionEnv,
  coAgentSessionId,
  coAgentCaptureSpoolPath,
  coAgentPersistentSessionId,
  coAgentPersistentSessionIdentity,
  coAgentSessionFileIssue,
  coAgentSessionIdentity,
  coAgentSessionIdentityBody,
  coAgentSessionPiArgs,
  coAgentSessionResumePiArgs,
  coAgentSessionRoot,
  coAgentSessionSpoolDir,
  coAgentSessionSpoolFile,
  normalizeSessionIdentity,
  parseCoAgentSessionIdentity,
  sessionFileContainmentError,
  type CoAgentPersistentSessionInput,
  type CoAgentSessionIdentity,
  type CoAgentSessionIdentityParse,
  type CoAgentSessionIdentityReport,
  type CoAgentSessionInput,
} from "./session.js";
export {
  CO_AGENT_REPORT_FIELDS,
  coAgentProgressStatus,
  parseCoAgentReport,
  parseCoAgentReportBody,
  type CoAgentProgressStatus,
  type CoAgentReportParseResult,
  type CoAgentReportRejectReason,
  type ParsedCoAgentProgressReport,
  type ParsedCoAgentTerminalReport,
} from "./report.js";
export {
  CoAgentInboxError,
  CoAgentOrchestrator,
  coAgentChildBinding,
  type CoAgentAcceptedReport,
  type CoAgentChildBinding,
  type CoAgentDrainResult,
  type CoAgentOrchestratorOptions,
  type CoAgentProgressUpdate,
  type CoAgentReportStore,
  type CoAgentSettledReason,
  type CoAgentStaleMessage,
  type CoAgentStaleReason,
  type CoAgentTerminalCommitRequest,
} from "./orchestrator.js";
