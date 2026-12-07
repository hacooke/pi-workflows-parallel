/**
 * Co-agent primitives (HCO-67): the pi-co-agent client seam, worker naming,
 * report parsing, and per-run inbox orchestration, plus the node runtime loop
 * (HCO-74).
 *
 * This layer owns only transport-facing primitives and the node runtime. The
 * child bridge lives in `src/extension/co-agent-bridge.ts`; adoption and
 * ambiguous-worker recovery are separate tickets.
 *
 * Dependency note: `package.json` pins `@hacooke/pi-co-agent` to the local
 * `file:../pi-co-agent` checkout because 0.2.0 is not published yet. Release
 * switches this dependency to the published `^0.2.0`; do not publish the file
 * link.
 */

export { CoAgentRuntimeUnavailableError, loadCoAgentRuntime } from "./load.js";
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
