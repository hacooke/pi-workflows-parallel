/**
 * Co-agent primitives (HCO-67): the pi-co-agent client seam, worker naming,
 * report parsing, and per-run inbox orchestration.
 *
 * This layer owns only transport-facing primitives. The node runtime loop,
 * missing-report reminders, cancellation policy, the child bridge, and viewer
 * projection are separate tickets.
 *
 * Dependency note: `package.json` pins `@hacooke/pi-co-agent` to the local
 * `file:../pi-co-agent` checkout because 0.2.0 is not published yet. Release
 * switches this dependency to the published `^0.2.0`; do not publish the file
 * link.
 */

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
