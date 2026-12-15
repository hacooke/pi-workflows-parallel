import type { SessionSegmentKind } from "../state/schema.js";
import type {
  HumanReviewContractDefinition,
  HumanReviewContractRecord,
  HumanReviewPrompt,
  HumanReviewResponse,
} from "./human-review-contract.js";
import type { ReviewBriefInput } from "./review-brief.js";

export type MaybePromise<T> = T | Promise<T>;

/**
 * Context passed to node callbacks (prompt builders, compute/action runners,
 * validators). `outputs` maps node ids to their accepted outputs; `results`
 * maps node ids to the full result record of their latest attempt.
 */
export type WorkflowNodeContext<TInput = unknown, TSettings = unknown> = {
  input: TInput;
  outputs: Record<string, unknown>;
  results: Record<string, WorkflowNodeResult>;
  state: WorkflowRunState;
  /** Fixed settings value captured when this node attempt started, when declared. */
  settings?: TSettings;
  /** Stable root or included-workflow settings scope for this attempt. */
  settingsScopeId?: string;
  /** Accepted settings change number captured by this attempt. */
  settingsChangeNumber?: number;
  /**
   * Aborted when the node times out or the run is cancelled. Long-running
   * callbacks should observe it (pass it to fetch/spawn or check
   * `signal.aborted`) so side effects stop when the engine gives up on the
   * node.
   */
  signal: AbortSignal;
};

export type WorkflowUpdateInput = {
  type: string;
  key: string;
  data: Record<string, unknown>;
};

export type WorkflowUpdateRecord = {
  updateId: string;
  seq: number;
  at: string;
  runId: string;
  nodeId: string;
  attemptId: string;
  type: string;
  key: string;
  data: Record<string, unknown>;
};

export type WorkflowUpdateReceipt = Pick<
  WorkflowUpdateRecord,
  "updateId" | "seq" | "at" | "type" | "key"
>;

export type WorkflowEffectRecovery = "idempotent" | "manual";

export type WorkflowManagedEffect = {
  /** Stable external effect category, for example `github.comment`. */
  type: string;
  /** Canonical request data used to reject engine-owned key reuse with another operation. */
  request: unknown | ((context: WorkflowNodeContext) => MaybePromise<unknown>);
  /** `manual` never retries after an uncertain child exit. */
  recovery: WorkflowEffectRecovery;
};

export type WorkflowActionContext<TInput = unknown> = WorkflowNodeContext<TInput> & {
  effect: { type: string; idempotencyKey: string; recovery: WorkflowEffectRecovery };
  publishUpdate(update: WorkflowUpdateInput): Promise<WorkflowUpdateReceipt>;
};

export type WorkflowEffectReservation = {
  effectId: string;
  attemptNumber: number;
  disposition: "execute" | "adopted" | "ambiguous";
  result?: unknown;
};

export type WorkflowProgressStatus =
  | "pending"
  | "running"
  | "waiting"
  | "blocked"
  | "completed"
  | "failed"
  | "cancelled"
  | "unknown";

export type WorkflowProgressData = {
  schema: "pi-workflows.progress.v1";
  status: WorkflowProgressStatus;
  label?: string;
  phase?: string;
  completed?: number;
  total?: number;
  unit?: string;
  sourceUpdatedAt?: string;
  sourceEstimatedFinishAt?: string;
};

export type WorkflowNodeCommon = {
  /**
   * Per-node active-execution timeout or a callback that derives it from the run context.
   * Waiting, paused, disconnected, and server-down origin-session time does not count.
   * Null disables the deadline. Omission falls back to the engine default (15 minutes).
   */
  timeoutMs?: number | null | ((context: WorkflowNodeContext) => MaybePromise<number | null>);
  /** Short human-readable label shown in the viewer while the node runs. */
  statusDetail?: string;
};

/**
 * Edges route between nodes. A node has at most one outgoing edge: either a
 * plain `to` edge or a `switch` edge that routes on a JSON path into the
 * node's output (`$.field`, `$output.field`) or result (`$result.outcome`).
 */
export type WorkflowEdge =
  | {
      from: string;
      to: string;
    }
  | {
      from: string;
      switch: {
        on: string;
        cases: Record<string, string>;
      };
    };

/** A visible assistant response used as the accepted agent-node output. */
export type AssistantMessageOutput = {
  kind: "assistant-message";
  /** Optional author-supplied character limit. Omission adds no workflow limit. */
  maxChars?: number;
};

export type AgentExpectedOutput = string | AssistantMessageOutput;

type AgentNodeBase = WorkflowNodeCommon & {
  nodeType: "agent";
  /** Optional exact tool allowlist. Matching workflow submit/update calls remain allowed. */
  allowedTools?: string[];
  prompt: (context: WorkflowNodeContext) => MaybePromise<string>;
};

/** The existing workflow-tool submission form. */
export type SubmittedAgentNodeDefinition = AgentNodeBase & {
  expectedOutput?: string;
  validate?: (output: unknown, context: WorkflowNodeContext) => MaybePromise<unknown>;
};

/** A model turn whose normal visible assistant text becomes the node output. */
export type AssistantAgentNodeDefinition = AgentNodeBase & {
  expectedOutput: AssistantMessageOutput;
  validate?: never;
};

/** A model-shaped step with either submitted or visible assistant output. */
export type AgentNodeDefinition = SubmittedAgentNodeDefinition | AssistantAgentNodeDefinition;

/** A pure local function: shape inputs, route, format, derive values. */
export type ComputeNodeDefinition = WorkflowNodeCommon & {
  nodeType: "compute";
  run: (context: WorkflowNodeContext) => MaybePromise<unknown>;
  /** Marks a pure route selector that may rerun before route settlement. */
  settingsRoute?: true;
};

/** A durable user-facing message addressed by the runtime to the run's origin session. */
export type NotifyNodeDefinition = WorkflowNodeCommon & {
  nodeType: "notify";
  message: (context: WorkflowNodeContext) => MaybePromise<string>;
  kind?: "progress" | "final";
};

/** A deterministic runtime-owned step implemented as a local function. */
export type FunctionActionNodeDefinition = WorkflowNodeCommon & {
  nodeType: "action";
  effect?: WorkflowManagedEffect;
  run: (context: WorkflowActionContext) => MaybePromise<unknown>;
};

export type ShellActionExecution = {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  stdin?: string;
  shell?: boolean | string;
  allowNonZeroExit?: boolean;
  timeoutMs?: number;
  /** Cap on captured stdout/stderr each, default 1,000,000 characters. */
  maxOutputChars?: number;
};

export type ShellActionResult = {
  command: string;
  args: string[];
  cwd: string;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
};

/** A deterministic runtime-owned step implemented as a shell command. */
export type ShellUpdateLine = {
  stream: "stdout" | "stderr";
  text: string;
};

export type ShellActionUpdates = {
  streams?: Array<"stdout" | "stderr">;
  parseLine: (
    line: ShellUpdateLine,
    context: WorkflowActionContext,
  ) => MaybePromise<WorkflowUpdateInput | WorkflowUpdateInput[] | undefined>;
};

export type ShellActionNodeDefinition = WorkflowNodeCommon & {
  nodeType: "action";
  effect?: WorkflowManagedEffect;
  exec: (context: WorkflowActionContext) => MaybePromise<ShellActionExecution>;
  parse?: (result: ShellActionResult, context: WorkflowActionContext) => MaybePromise<unknown>;
  updates?: ShellActionUpdates;
};

export type ActionNodeDefinition = FunctionActionNodeDefinition | ShellActionNodeDefinition;

export type HumanDecisionTextInput = {
  kind: "text";
  name: string;
  prompt: string;
  minLength: number;
  maxLength: number;
};

export type HumanDecisionChoice = {
  label: string;
  input?: HumanDecisionTextInput;
};

export type HumanDecisionChoiceMap = Record<string, HumanDecisionChoice>;

export type DecisionPresentationParagraph = {
  kind: "paragraph";
  text: string;
};

export type DecisionPresentationSection = {
  kind: "section";
  title: string;
};

export type DecisionPresentationBullets = {
  kind: "bullets";
  items: string[];
};

export type DecisionPresentationFields = {
  kind: "fields";
  items: Array<{ label: string; value: string }>;
};

export type DecisionPresentationPreformatted = {
  kind: "preformatted";
  text: string;
};

export type DecisionPresentationFigure = {
  kind: "figure";
  caption: string;
  contentRef: string;
  digest: string;
  mediaType: string;
  byteSize: number;
};

export type DecisionPresentationBlock =
  | DecisionPresentationParagraph
  | DecisionPresentationSection
  | DecisionPresentationBullets
  | DecisionPresentationFields
  | DecisionPresentationPreformatted
  | DecisionPresentationFigure;

export type DecisionPresentation = {
  schema: "pi-workflows.decision-presentation.v1";
  summary: string;
  blocks: DecisionPresentationBlock[];
};

export type HumanDecisionPrompt<TSubject = unknown> = {
  title: string;
  subject: TSubject;
  presentation: DecisionPresentation;
  /** Positive revision of the decision subject and presentation. Defaults to 1. */
  revision?: number;
  /** Optional absolute expiry. An expired request cannot accept an answer. */
  expiresAt?: string;
};

export type HumanDecisionAudience =
  | string
  | ((context: WorkflowNodeContext) => MaybePromise<string>);

export type HumanDecisionTimeout = {
  afterMs: number;
  response: HumanDecisionResponse;
};

export type HumanDecisionTimeoutPolicy =
  | HumanDecisionTimeout
  | ((context: WorkflowNodeContext) => MaybePromise<HumanDecisionTimeout | undefined>);

export type HumanDecisionNodeContract = {
  audience: HumanDecisionAudience;
  choices: HumanDecisionChoiceMap;
  request: (context: WorkflowNodeContext) => MaybePromise<HumanDecisionPrompt>;
  onTimeout?: HumanDecisionTimeoutPolicy;
};

export type HumanReviewTimeout = {
  afterMs: number;
  response: HumanDecisionResponse;
};

export type HumanReviewTimeoutPolicy =
  | HumanReviewTimeout
  | ((context: WorkflowNodeContext) => MaybePromise<HumanReviewTimeout | undefined>);

export type HumanReviewNodeContract = {
  audience: HumanDecisionAudience;
  choices: HumanDecisionChoiceMap;
  review: HumanReviewContractDefinition;
  request: (context: WorkflowNodeContext) => MaybePromise<HumanReviewPrompt>;
  onTimeout?: HumanReviewTimeoutPolicy;
};

type HumanDecisionRequestCommon = {
  decisionId: string;
  requestDigest: string;
  runId: string;
  workflowName: string;
  nodeId: string;
  attemptId: string;
  audience: string;
  title: string;
  choices: HumanDecisionChoiceMap;
  createdAt: string;
  expiresAt?: string;
  defaultResponse?: HumanDecisionResponse;
};

export type HumanDecisionRequest = HumanDecisionRequestCommon & {
  schema: "pi-workflows.human-decision-request.v1";
  subject: unknown;
  presentation: DecisionPresentation;
  revision: number;
  subjectDigest: string;
  presentationDigest: string;
  review?: HumanReviewContractRecord;
};

/**
 * Complete operator-facing request passed to a decision channel. It excludes
 * the canonical subject by design.
 */
export type HumanDecisionChannelRequest = HumanDecisionRequestCommon & {
  schema: "pi-workflows.human-decision-channel-request.v1";
  sourceSchema: HumanDecisionRequest["schema"];
  presentation: DecisionPresentation;
  presentationDigest: string;
  revision: number;
  review?: HumanReviewContractRecord;
};

export type HumanDecisionResponse = {
  choice: string;
  input?: Record<string, string>;
  review?: HumanReviewResponse;
};

export type HumanDecisionAnswerSource = {
  channel: string;
  actorId: string;
  eventId: string;
};

export type HumanDecisionSubmission = HumanDecisionResponse & {
  decisionId: string;
  requestDigest: string;
  source: HumanDecisionAnswerSource;
  idempotencyKey: string;
};

type ResolvedHumanDecisionCommon = {
  decisionId: string;
  requestDigest: string;
  response: HumanDecisionResponse;
  provenance: "human" | "timeout";
  acceptedAt: string;
  answerDigest: string;
};

type AcceptedHumanDecisionCommon = ResolvedHumanDecisionCommon & {
  provenance: "human";
  source: HumanDecisionAnswerSource;
  idempotencyKey: string;
};

type DefaultedHumanDecisionCommon = ResolvedHumanDecisionCommon & {
  provenance: "timeout";
};

export type AcceptedHumanDecision = AcceptedHumanDecisionCommon & {
  schema: "pi-workflows.human-decision-accepted.v1";
  subjectDigest: string;
  presentationDigest: string;
  revision: number;
};

export type DefaultedHumanDecision = DefaultedHumanDecisionCommon & {
  schema: "pi-workflows.human-decision-accepted.v1";
  subjectDigest: string;
  presentationDigest: string;
  revision: number;
};
export type ResolvedHumanDecision = AcceptedHumanDecision | DefaultedHumanDecision;

type HumanDecisionReceiptCommon = {
  decisionId: string;
  requestDigest: string;
  nodeId: string;
  response: HumanDecisionResponse;
  provenance: "human" | "timeout";
  acceptedAt: string;
  answerDigest: string;
};

export type HumanDecisionReceipt = HumanDecisionReceiptCommon & {
  schema: "pi-workflows.human-decision-receipt.v1";
  subjectDigest: string;
  presentationDigest: string;
  revision: number;
};

export type HumanDecisionDeliveryRecord = {
  schema: "pi-workflows.human-decision-delivery.v1";
  attemptId: string;
  decisionId: string;
  requestDigest: string;
  presentationDigest: string;
  channel: string;
  phase: "intent" | "part" | "complete";
  state: "intent" | "confirmed" | "failed" | "unknown";
  createdAt: string;
  finishedAt?: string;
  recipientIndex?: number;
  partIndex?: number;
  partCount?: number;
  contentDigest?: string;
  messageCount?: number;
  errorCode?: string;
};

export type HumanDecisionSettlementRecord = {
  schema: "pi-workflows.human-decision-settlement.v1";
  attemptId: string;
  decisionId: string;
  requestDigest: string;
  channel: string;
  state: "confirmed" | "failed" | "unknown";
  createdAt: string;
  finishedAt: string;
  errorCode?: string;
};

export type HumanDecisionCancellationRecord = {
  schema: "pi-workflows.human-decision-cancellation.v1";
  decisionId: string;
  requestDigest: string;
  cancelledAt: string;
  reason: "cancelled" | "expired";
};

/**
 * A same-run input request. The optional `run` callback produces its prompt.
 * The accepted answer becomes the node output; requesting input does not finish the node.
 */
export type CheckpointNodeDefinition = WorkflowNodeCommon & {
  nodeType: "checkpoint";
  summary?: string;
  run?: (context: WorkflowNodeContext) => MaybePromise<unknown>;
  /** Typed verified-human request. Still executes as a checkpoint node. */
  humanDecision?: HumanDecisionNodeContract;
  /** Typed human review request. Still executes as a checkpoint node. */
  humanReview?: HumanReviewNodeContract;
};

/** Terminal worker retention after a co-agent node ends. */
export type CoAgentWorkerRetention = "always" | "never" | "on-success" | "on-failure";

/**
 * How a co-agent worker whose recorded identity provably no longer exists is
 * handled: `idempotent` relaunches one worker under the same attempt, `manual`
 * stops with a blocker.
 *
 * This policy never applies to ambiguity. Several terminals matching one attempt
 * hash, or several open attempt rows for one node, always stop the node with an
 * ambiguity blocker: selecting a candidate blindly could adopt the wrong worker,
 * and a spawn beside unknown workers is not a clean retry.
 */
export type CoAgentRecovery = "manual" | "idempotent";

/** What the runtime does when a live worker goes idle without a terminal report. */
export type CoAgentMissingReportPolicy = "remind" | "fail";

/**
 * Reasoning effort levels a Pi agent turn accepts. This literal array is the
 * single source for the union so the workflow schema, the co-agent contract,
 * and the built-in dispatcher cannot drift apart.
 */
export const PI_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

/** Reasoning effort for a Pi agent turn. */
export type AgentThinkingLevel = (typeof PI_THINKING_LEVELS)[number];

/** Reasoning effort passed to the co-agent worker model. */
export type CoAgentThinking = AgentThinkingLevel;

/** Versioned schema id of a worker report written to the durable report channel. */
export const CO_AGENT_REPORT_SCHEMA = "pi-workflows.co-agent-report.v1";

/** Versioned schema id of the durable node output a co-agent node produces. */
export const CO_AGENT_RESULT_SCHEMA = "pi-workflows.co-agent-result.v1";

/**
 * Maximum accepted co-agent report message size. This is the single source for
 * the bound: the child report bridge and the durable store both import it, so a
 * report the worker is allowed to send is a report the store can record.
 */
export const CO_AGENT_REPORT_MESSAGE_MAX_BYTES = 4 * 1024;

/**
 * Maximum canonical-JSON size of a co-agent report's `data`. Equal to
 * `MAX_UPDATE_DATA_BYTES` in `updates.ts`, which bounds a workflow update's
 * structured payload.
 */
export const CO_AGENT_REPORT_DATA_MAX_BYTES = 64 * 1024;

/** Every state a worker may publish through a co-agent report. */
export const CO_AGENT_REPORT_STATES = [
  "working",
  "blocked",
  "paused",
  "completed",
  "failed",
  "cancelled",
  "aborted",
] as const;

export type CoAgentReportState = (typeof CO_AGENT_REPORT_STATES)[number];

/**
 * Report states that finish the node. The first terminal report wins; later
 * terminal reports are acknowledged and ignored.
 */
export const CO_AGENT_TERMINAL_REPORT_STATES = [
  "completed",
  "failed",
  "cancelled",
  "aborted",
] as const;

export type CoAgentTerminalReportState = (typeof CO_AGENT_TERMINAL_REPORT_STATES)[number];

/** Report states that only publish progress; the node keeps waiting. */
export const CO_AGENT_NON_TERMINAL_REPORT_STATES = ["working", "blocked", "paused"] as const;

export type CoAgentNonTerminalReportState = (typeof CO_AGENT_NON_TERMINAL_REPORT_STATES)[number];

/**
 * Inbox message kind a co-agent report state travels as. Single source for the
 * report parser and the child bridge: terminal states travel as `report`,
 * non-terminal states as `steer`. Only a `report` body may be plain text; a
 * plain `steer` is generic chat, not a report.
 */
export type CoAgentReportMessageType = "report" | "steer";

/** True when `state` finishes the node instead of publishing progress. */
export function isCoAgentTerminalReportState(
  state: CoAgentReportState,
): state is CoAgentTerminalReportState {
  return (CO_AGENT_TERMINAL_REPORT_STATES as readonly string[]).includes(state);
}

/**
 * A progress report: the worker is alive and still working. It only publishes a
 * progress update, so the message is optional.
 */
export type CoAgentProgressReport = {
  schema: typeof CO_AGENT_REPORT_SCHEMA;
  state: CoAgentNonTerminalReportState;
  message?: string;
  data?: unknown;
};

/**
 * A terminal report: the worker is done and the first one wins. Terminal text is
 * required, so a producer cannot type-check a wordless completion.
 */
export type CoAgentTerminalReport = {
  schema: typeof CO_AGENT_REPORT_SCHEMA;
  state: CoAgentTerminalReportState;
  message: string;
  data?: unknown;
};

/**
 * A worker report as it travels over the durable report channel. The report
 * bridge owns parsing: the wire body arrives as unknown JSON, so the parser
 * still checks the state and the terminal message before it accepts a report.
 * `data` is the worker's structured output and is validated by the node
 * `validate` callback before it becomes the node output.
 */
export type CoAgentReport = CoAgentProgressReport | CoAgentTerminalReport;

/**
 * The durable output of one co-agent node attempt. `completed` is the only
 * successful state; `failed`/`aborted` fail the node, `cancelled` follows the
 * normal cancellation path, and the engine's timeout handling produces its own
 * timed-out outcome.
 */
export type CoAgentNodeResult = {
  schema: typeof CO_AGENT_RESULT_SCHEMA;
  state: CoAgentTerminalReportState;
  message: string;
  /** Present only when the accepted report carried structured data. */
  data?: unknown;
  /** Durable worker identity the result came from. */
  worker: { backendId: string; terminalName: string };
};

/**
 * Comms tools the runtime always unions onto `allowedTools`, because a worker
 * cannot report or answer without them.
 */
export const CO_AGENT_COMMS_TOOLS = [
  "workflow_status",
  "message_co_agent_parent",
  "drain_inbox",
] as const;

/** Exact worker tool allowlist used when `allowedTools` is omitted. */
export const DEFAULT_CO_AGENT_ALLOWED_TOOLS = ["read", "write", "edit", "bash"] as const;

/**
 * A first-class node that runs a separate Pi worker in its own project
 * directory and completes on a durable worker report, not on process exit.
 *
 * The transport, identity, and messaging layer is provided by the co-agent
 * runtime, not by the workflow engine. This definition is only the workflow
 * contract: scope, prompt, report validation, and terminal policy.
 *
 * Field notes:
 * - `skills` replaces the old `skillPath`; every entry is a filesystem path
 *   (absolute, or relative to the resolved `projectCwd`), never a skill name.
 *   Omission means no skill is passed.
 * - `extensions` adds worker extensions after the bridge and the environment
 *   allowlist. It is a list of filesystem paths, not package names, and it
 *   never re-enables the user's default extensions. A resolver is evaluated
 *   once per attempt, so one run input can add the provider extension every
 *   worker of that run needs.
 * - `validate` replaces the old `resultSchema` and mirrors `agent()` validation.
 * - `reportSchema`/`reportExample` are the serialisable report contract: the
 *   child `workflow_status` tool enforces the schema before it sends anything,
 *   and the engine re-checks the same schema. `reportSchema: null` (or the
 *   authoring spelling `reportData: "none"`) is the explicit message-only
 *   opt-out; omitting both is invalid. See
 *   `src/workflows/co-agent/report-schema.ts` for the supported subset.
 * - `onMissingReport`/`maxReportReminders` replace the old `blockedRecovery`.
 * - `workerRetention` replaces the old `paneRetention`.
 * - `allowedTools` defaults to `DEFAULT_CO_AGENT_ALLOWED_TOOLS`. The runtime
 *   always unions `CO_AGENT_COMMS_TOOLS` on top of this list, so listing them
 *   is unnecessary and removing them from the list is not possible.
 */
export type CoAgentNodeDefinition = WorkflowNodeCommon & {
  nodeType: "co-agent";
  /**
   * Optional display label for the progress update and viewer. It is not a
   * capability and is never inserted into the worker prompt. Omission falls
   * back to the node id, then to a neutral `co-agent` label.
   */
  role?: string;
  /**
   * Skill paths passed to the worker. A path is absolute or relative to the
   * resolved `projectCwd`, and must be a directory containing `SKILL.md` or a
   * Markdown skill file. No skill name lookup exists. Empty or omitted means
   * no skill.
   */
  skills?: string[];
  /**
   * Extra Pi extensions for the worker, loaded after the workflow bridge and
   * the environment allowlist (`PI_WORKFLOWS_CO_AGENT_EXTENSIONS`). An entry is
   * a filesystem path, absolute or relative to the resolved `projectCwd`,
   * naming a file or a directory; it must exist. `noDefaultExtensions: true`
   * stays in force, so the worker never inherits user default extensions. Use
   * this for a provider extension a worker model needs. See `docs/CO_AGENT.md`.
   *
   * A resolver is evaluated once per attempt with the normal node context, so a
   * run input can add the extensions every worker of that run needs; its result
   * is shape-checked, resolved, and probed before the launch intent, exactly as
   * a static list is.
   */
  extensions?: string[] | ((context: WorkflowNodeContext) => MaybePromise<string[] | undefined>);
  /** Prompt function, evaluated once per attempt. */
  prompt: (context: WorkflowNodeContext) => MaybePromise<string>;
  /**
   * Existing worker directory: a static path, or a resolver evaluated once per
   * attempt with the normal node context so a run input or an earlier node can
   * choose it. The resolver value is re-validated before any launch intent is
   * recorded. The node never creates a worktree, and nothing pins the directory
   * durably: each attempt derives it again.
   */
  projectCwd: string | ((context: WorkflowNodeContext) => MaybePromise<string>);
  /** Exact worker tool allowlist; defaults to `DEFAULT_CO_AGENT_ALLOWED_TOOLS`. */
  allowedTools?: string[];
  /**
   * Exact `provider/model` identity for the worker: a static string, or a
   * resolver evaluated once per attempt with the normal node context, so one run
   * input can pin every worker it starts. The resolved value is re-validated
   * before any launch intent is recorded, and `undefined` means no model is
   * passed, so the worker keeps its own default.
   */
  model?: string | ((context: WorkflowNodeContext) => MaybePromise<string | undefined>);
  /** Worker reasoning effort. */
  thinking?: CoAgentThinking;
  /** Optional validator for the accepted report's structured data. */
  validate?: (data: unknown, context: WorkflowNodeContext) => MaybePromise<unknown>;
  /**
   * Serialisable JSON Schema subset for the report's `data`. Enforced in the
   * child `workflow_status` tool before the report is sent, and again by the
   * engine before `validate` runs. A co-agent node must declare this field
   * (typed) or `null` (message-only), or use `reportData: "none"`. Both opt-out
   * spellings mean the same durable contract and reject every `data` value.
   */
  reportSchema?: import("./co-agent/report-schema.js").CoAgentReportSchemaDocument | null;
  /**
   * Authoring spelling of the message-only opt-out. It is normalised to
   * `reportSchema: null` by `coAgent()` and therefore has the same durable
   * meaning. Any value other than `"none"` is rejected.
   */
  reportData?: "none";
  /**
   * Optional valid example of the report `data`, shown to the worker as
   * guidance. It must satisfy `reportSchema` and is never used as enforcement.
   */
  reportExample?: import("../state/json.js").JsonValue;
  /**
   * Missing-report policy. Default `remind`. `fail` rejects
   * `maxReportReminders`, because no reminder can be sent.
   */
  onMissingReport?: CoAgentMissingReportPolicy;
  /**
   * Reminder count when `onMissingReport` is `remind`. Default 2, maximum 2.
   * `0` keeps `remind` but sends no nudge: a worker that goes idle without a
   * terminal report fails the node immediately, with the missing-report error.
   */
  maxReportReminders?: number;
  /**
   * Optional persistent child Pi session key (HCO-110). When set, one durable
   * child Pi session is shared by every attempt of this node in one run: the
   * first attempt spawns a fresh Pi session, later attempts get a fresh worker
   * terminal/process that resumes the recorded child session file. Omission
   * keeps HCO-99's per-attempt session identity and every existing behaviour.
   * One node owns each sessionKey within a run; another node using the same
   * run+sessionKey is rejected with a clear conflict.
   */
  sessionKey?: string;
  /**
   * Worker retention while the run is active. Default `never`. The node closes
   * the worker when the node ends, unless this value keeps it for inspection for
   * the rest of the run. It never keeps a worker past the run: terminal-run
   * cleanup closes every worker the run owns. A later attempt with the same
   * sessionKey closes any retained predecessor worker before it resumes the
   * session, so two live workers never share one Pi session.
   */
  workerRetention?: CoAgentWorkerRetention;
  /**
   * Recovery policy for a worker whose identity is gone. Default `manual`.
   * Ambiguous matches are never retried; see {@link CoAgentRecovery}.
   */
  recovery?: CoAgentRecovery;
  /** Backend-specific spawn options, namespaced by backend kind. */
  backendOptions?: Record<string, unknown>;
};

export type WorkflowNodeDefinition =
  | AgentNodeDefinition
  | ComputeNodeDefinition
  | NotifyNodeDefinition
  | ActionNodeDefinition
  | CheckpointNodeDefinition
  | CoAgentNodeDefinition;

/** Runtime parser that also carries its normalized TypeScript result type. */
export type WorkflowValueParser<T> = (value: unknown) => MaybePromise<T>;

export type WorkflowExitDefinition<TOutput = unknown> = {
  /** Successful terminal node whose output leaves through this exit. */
  from: string;
  /** Optional runtime output normalizer and validator. */
  validate?: WorkflowValueParser<TOutput>;
};

export type WorkflowExitMap = Record<string, WorkflowExitDefinition>;

export type WorkflowInputOf<TWorkflow> =
  TWorkflow extends WorkflowDefinition<infer TInput, any, any, any> ? TInput : unknown;

export type WorkflowSettingsOf<TWorkflow> =
  TWorkflow extends WorkflowDefinition<any, any, any, infer TSettings> ? TSettings : unknown;

export type WorkflowExitOutputs<TWorkflow> =
  TWorkflow extends WorkflowDefinition<any, infer TExits, any, any>
    ? {
        [K in keyof TExits]: TExits[K] extends WorkflowExitDefinition<infer TOutput>
          ? TOutput
          : unknown;
      }
    : Record<string, unknown>;

export type WorkflowIncludedResult<TWorkflow> = {
  [K in keyof WorkflowExitOutputs<TWorkflow>]: {
    exit: K;
    output: WorkflowExitOutputs<TWorkflow>[K];
  };
}[keyof WorkflowExitOutputs<TWorkflow>];

export type WorkflowIncludeDefinition<
  TWorkflow extends WorkflowDefinition<any, any, any, any> = WorkflowDefinition<any, any, any, any>,
> = {
  /** Imported child definition or dynamic discovered name/path. */
  workflow: TWorkflow | string;
  /** Pure parent-to-child input mapping, evaluated on every mount entry. */
  input?: (context: WorkflowNodeContext) => MaybePromise<WorkflowInputOf<TWorkflow>>;
  /** Optional explicit initial settings mapping for this child invocation. */
  settings?: (context: WorkflowNodeContext) => MaybePromise<WorkflowSettingsOf<TWorkflow>>;
  /** Optional direct definition that supplies the contract for a dynamic reference. */
  contract?: TWorkflow;
};

export type WorkflowIncludeMap = Record<string, WorkflowIncludeDefinition>;

export type WorkflowIncludeExitReference<TIncludes extends WorkflowIncludeMap> = {
  [K in keyof TIncludes & string]: TIncludes[K] extends WorkflowIncludeDefinition<infer TWorkflow>
    ? `${K}.${Extract<keyof WorkflowExitOutputs<TWorkflow>, string>}`
    : never;
}[keyof TIncludes & string];

export type WorkflowTypedEdge<
  TNodes extends Record<string, WorkflowNodeDefinition>,
  TIncludes extends WorkflowIncludeMap,
> =
  | {
      from: (keyof TNodes & string) | WorkflowIncludeExitReference<TIncludes>;
      to: (keyof TNodes & string) | (keyof TIncludes & string);
    }
  | {
      from: keyof TNodes & string;
      switch: {
        on: string;
        cases: Record<string, (keyof TNodes & string) | (keyof TIncludes & string)>;
      };
    };

export type WorkflowDefinition<
  TInput = any,
  TExits extends WorkflowExitMap = WorkflowExitMap,
  TIncludes extends WorkflowIncludeMap = WorkflowIncludeMap,
  TSettings = any,
> = {
  name: string;
  /** Optional workflow-owned JSON settings that can change during a run. */
  settings?: import("./settings.js").WorkflowSettingsDefinition<TSettings, TInput>;
  /** Module URL used to attest directly imported child workflow files. */
  source?: string;
  /** Stable public input-and-exit contract identity for compatible overrides. */
  contractId?: string;
  /**
   * Optional runtime input normalizer and validator.
   *
   * Keep it pure: it runs twice when the launch carries input, once in the
   * resolver process to reject bad input before a run is created and again in
   * the engine to normalize the stored input. It must be deterministic for the
   * same value and free of side effects, counters, clocks, and expensive reads.
   */
  input?: WorkflowValueParser<TInput>;
  /** Optional human-readable run title (static or derived from input). */
  title?:
    | string
    | ((context: { input: TInput; workflowName: string }) => MaybePromise<string | undefined>);
  startAt: string;
  nodes: Record<string, WorkflowNodeDefinition>;
  includes?: TIncludes;
  exits?: TExits;
  edges: WorkflowEdge[];
  /** Guard against unbounded loops. Defaults to the engine's maxSteps. */
  maxSteps?: number;
};

export type WorkflowNodeOutcome = "ok" | "timed_out" | "failed" | "cancelled";

/** Explicit linkage from a workflow attempt to the Pi conversation slice it produced. */
export type ConversationRange = {
  /** First Pi session entry id of the attempt. */
  firstEntryId: string;
  /** Last Pi session entry id of the attempt, inclusive. */
  lastEntryId: string;
};

export type WorkflowNodeResult = {
  attemptId: string;
  nodeId: string;
  nodeType: WorkflowNodeDefinition["nodeType"];
  outcome: WorkflowNodeOutcome;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  output?: unknown;
  error?: string;
};

export type WorkflowActionReceipt = {
  actionType: "shell" | "function";
  command?: string;
  args?: string[];
  cwd?: string;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  durationMs?: number;
};

export type WorkflowStepRecord = {
  attemptId: string;
  nodeId: string;
  nodeType: WorkflowNodeDefinition["nodeType"];
  outcome: WorkflowNodeOutcome;
  startedAt: string;
  finishedAt: string;
  /** Full prompt text for agent steps, `null` for other node types. */
  prompt: string | null;
  output: unknown;
  error?: string;
  action?: WorkflowActionReceipt;
  /** Receipt for a visible assistant-message completion. */
  assistantMessage?: AssistantMessageReceipt;
  /** For agent steps recorded inside a Pi conversation. */
  conversation?: ConversationRange;
  /** Fixed settings scope used by this attempt. */
  settingsScopeId?: string;
  /** Fixed accepted-through settings number used by this attempt. */
  settingsChangeNumber?: number;
  /** SHA-256 hash of the fixed settings JSON used by this attempt. */
  settingsHash?: string;
};

export type WorkflowRunStatus =
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "timed_out"
  | "cancelled";

export type WorkflowSource =
  | { kind: "builtin"; id: string; revision: string }
  | { kind: "file"; path: string; hash: string };

export type WorkflowMountedSource = {
  mountPath: string[];
  workflowName: string;
  source: WorkflowSource;
};

export type WorkflowMountSnapshot = {
  mountPath: string[];
  workflowName: string;
  entryNode: string;
  exits: Record<string, string>;
  maxSteps?: number;
};

export type WorkflowCompositionSnapshot = {
  mounts: WorkflowMountSnapshot[];
};

export type WorkflowRunState = {
  schema: "pi-workflows.run-state.v1";
  /** Resource revision of the event reflected by this projection. */
  traceSeq: number;
  runId: string;
  workflowName: string;
  /** Set on explicit fresh restarts. Checkpoint answers keep the same run. */
  parentRunId?: string;
  runTitle?: string;
  /** Stable built-in identity or immutable file source used by this run. */
  workflowSource?: WorkflowSource;
  /** Sorted immutable sources used by included workflow mounts. */
  workflowSources?: WorkflowMountedSource[];
  /** SHA-256 of the fully resolved definition snapshot. */
  definitionDigest?: string;
  /** Legacy fields accepted only by the bounded built-in migration. */
  workflowPath?: string;
  workflowHash?: string;
  startedAt: string;
  finishedAt?: string;
  updatedAt: string;
  status: WorkflowRunStatus;
  input: unknown;
  outputs: Record<string, unknown>;
  results: Record<string, WorkflowNodeResult>;
  steps: WorkflowStepRecord[];
  /** Latest update for each `(type, key)` pair, sorted by trace sequence. */
  updates?: WorkflowUpdateRecord[];
  currentNode?: string;
  currentAttemptId?: string;
  currentNodeStartedAt?: string;
  /** Durable active-execution deadline for the current attempt. Null disables the deadline. */
  currentNodeTimeoutMs?: number | null;
  currentNodeElapsedMs?: number;
  currentSettingsScopeId?: string;
  currentSettingsChangeNumber?: number;
  currentSettingsHash?: string;
  statusDetail?: string;
  /** Redacted receipt for the latest accepted human decision in this run. */
  humanDecision?: HumanDecisionReceipt;
  /** True while the run is held at a step boundary by a pause request. */
  paused?: boolean;
  waitingOn?: string;
  finalOutput?: unknown;
  error?: string;
};

export type WorkflowNodeSnapshot = {
  nodeType: WorkflowNodeDefinition["nodeType"];
  timeoutMs?: number | null;
  statusDetail?: string;
  summary?: string;
  expectedOutput?: AgentExpectedOutput;
  allowedTools?: string[];
  /** Co-agent display label; omission falls back to the node id. */
  role?: string;
  /** Co-agent authored execution directory; spawn configuration stays live-only. */
  projectCwd?: string;
  /**
   * True when `projectCwd` is a resolver. The snapshot then omits the path, so
   * the durable record stays JSON-stable instead of guessing a value that is
   * only known per attempt.
   */
  projectCwdDynamic?: boolean;
  skills?: string[];
  /**
   * Extra worker extension paths as authored. The bridge and the environment
   * allowlist are computed at spawn time and are not part of this snapshot. A
   * resolver's value stays live-only, like `model`.
   */
  extensions?: string[];
  /**
   * True when `extensions` is a resolver. The snapshot then omits the value, so
   * a durable record never stores an extension list that only a run input can
   * choose.
   */
  extensionsDynamic?: boolean;
  /** Co-agent authored worker model; a resolver value stays live-only. */
  model?: string;
  /**
   * True when `model` is a resolver. The snapshot then omits the value, so a
   * durable record never stores a model that only a run input can choose.
   */
  modelDynamic?: boolean;
  thinking?: AgentThinkingLevel;
  /** Persistent child Pi session key authored on the node, when set (HCO-110). */
  sessionKey?: string;
  workerRetention?: CoAgentWorkerRetention;
  recovery?: CoAgentRecovery;
  onMissingReport?: CoAgentMissingReportPolicy;
  maxReportReminders?: number;
  /** Bounded report data contract, copied for viewer and diagnostics. */
  reportSchema?: import("./co-agent/report-schema.js").CoAgentReportSchemaDocument | null;
  /** Valid example of the report data, copied for viewer and diagnostics. */
  reportExample?: import("../state/json.js").JsonValue;
  settingsRoute?: true;
  actionExecution?: "function" | "shell";
  effect?: { type: string; recovery: WorkflowEffectRecovery };
  mountPath?: string[];
  localNodeId?: string;
  includeTransition?: "entry" | "exit";
  humanDecision?: {
    audience: string;
    dynamicAudience?: boolean;
    choices: HumanDecisionChoiceMap;
    onTimeout?: HumanDecisionTimeout;
    dynamicTimeout?: boolean;
  };
  humanReview?: {
    audience: string;
    dynamicAudience?: boolean;
    choices: HumanDecisionChoiceMap;
    review: {
      schema?: HumanReviewContractDefinition["schema"];
      bundleId: string;
      bundleRevision: number;
      artifactIds: string[];
      tourId: string;
      responseSchema: HumanReviewContractDefinition["responseSchema"];
      responseSchemaDigest: string;
      brief?: ReviewBriefInput;
    };
    onTimeout?: HumanReviewTimeout;
    dynamicTimeout?: boolean;
  };
};

export type WorkflowDefinitionSnapshot = {
  schema: "pi-workflows.definition-snapshot.v1";
  name: string;
  contractId?: string;
  startAt: string;
  nodes: Record<string, WorkflowNodeSnapshot>;
  edges: WorkflowEdge[];
  composition?: WorkflowCompositionSnapshot;
  settings?: WorkflowSettingsSnapshot;
  settingsScopes?: Array<{
    mountPath: string[];
    settings: WorkflowSettingsSnapshot;
  }>;
};

export type WorkflowSettingsSnapshot = {
  description?: string;
  paths: Array<{
    path: string;
    permissions: Partial<Record<"read" | "add" | "remove" | "replace", string[]>>;
  }>;
};

export type WorkflowTraceEvent = {
  seq: number;
  at: string;
  scope: "run" | "node" | "agent" | "action" | "session";
  type: string;
  runId: string;
  nodeId?: string;
  attemptId?: string;
  payload: Record<string, unknown>;
};

/** `session/binding.json`: written once when a run binds to a conversation. */
export type WorkflowSessionBinding = {
  schema: "pi-workflows.session-binding.v1";
  runId: string;
  /** Pi session UUID. */
  piSessionId: string;
  /**
   * Absolute path of the Pi session file; provenance only, never read back.
   * Absent for in-memory sessions.
   */
  piSessionFile?: string;
  /** Working directory of the conversation. */
  cwd: string;
  boundAt: string;
};

/** A run conversation segment an owner tenure or child worker writes. */
export type WorkflowSessionSegmentRef =
  | { kind: "origin"; captureKey?: string }
  | { kind: "child"; attemptId: string }
  | { kind: "childSession"; sessionKey: string }
  | { kind: "postWorkflow"; captureKey?: string };

/**
 * Who produced a recorded conversation entry or event. A step names its exact
 * workflow node attempt; every other owner is the post-workflow supervisor or
 * an operator action and never names a step.
 */
export type WorkflowSessionOwner =
  | { kind: "step"; nodeId: string; attemptId: string }
  | { kind: "postWorkflow" }
  | { kind: "operator" };

/**
 * One line of `session/entries.ndjson`: a verbatim Pi session entry recorded
 * while the segment was active. The inner entry shape is owned by Pi.
 */
export type WorkflowSessionEntryRecord = {
  /** Starts at 1, increases by exactly 1 within the segment. */
  seq: number;
  /** When the entry was recorded in workflow state. */
  at: string;
  /** Verbatim Pi session entry (has its own id/parentId/timestamp). */
  entry: Record<string, unknown>;
  /** Who produced the entry. */
  owner: WorkflowSessionOwner;
};

/** The pair the recorder writes for one settled Pi entry. */
export type WorkflowSessionEntryEnvelope = {
  entry: Record<string, unknown>;
  owner: WorkflowSessionOwner;
};

export type WorkflowSessionEventType = import("../state/schema.js").SessionEventType;

/** One normalized temporal Pi event in `session/events.ndjson`. */
export type WorkflowSessionEventRecord = {
  /** Starts at 1 and increases by exactly 1 within the segment. */
  seq: number;
  /** Time when the extension received the public Pi event. */
  at: string;
  /** Who produced the event. */
  owner: WorkflowSessionOwner;
  turnId?: string;
  messageId?: string;
  toolCallId?: string;
  type: WorkflowSessionEventType;
  payload: Record<string, unknown>;
};

export type WorkflowSessionCaptureFailure = {
  failedAt: string;
  code: string;
  message: string;
};

/** Atomic integrity projection for the temporal session journal. */
export type WorkflowSessionCapture = {
  schema: "pi-workflows.session-capture.v1";
  eventSchema: "pi-workflows.session-event.v1";
  status: "recording" | "complete" | "failed";
  eventCount: number;
  entryCount: number;
  lastEventSeq: number;
  failure?: WorkflowSessionCaptureFailure;
};

export type SessionCaptureIntegrity = {
  status: "unavailable" | "recording" | "complete" | "failed" | "invalid";
  diagnostics: string[];
};

/**
 * One co-agent node attempt's entry links inside a child conversation segment.
 * A shared persistent child-session segment carries one link range per attempt;
 * absent roles are null so a zero-link attempt stays selectable.
 */
export type SessionSegmentAttemptLink = {
  attemptId: string;
  nodeId: string;
  firstEntryId: string | null;
  lastEntryId: string | null;
  promptEntryId: string | null;
  responseEntryId: string | null;
};

/** Compact status of one conversation segment without loading its entries. */
export type SessionSegmentSummary = {
  kind: SessionSegmentKind;
  captureKey: string | null;
  attemptId: string | null;
  nodeId: string | null;
  sessionId: string;
  /** Persistent role session key for a shared child session segment, else null. */
  sessionKey: string | null;
  /** Recorded Pi session file for the segment's child session, when known. */
  sessionFile: string | null;
  /** Metadata-only availability of the recorded Pi session file on this read. */
  sessionFileAvailable: boolean;
  /** Exact `pi --session <file>` resume command, when the file is known. */
  sessionResumeCommand: string | null;
  session: WorkflowSessionCapture;
  integrity: SessionCaptureIntegrity;
  /** Child attempt link ranges and selectable attempts; empty for non-child segments. */
  attempts: SessionSegmentAttemptLink[];
};

export type WorkflowTraceEventDraft = Omit<WorkflowTraceEvent, "seq" | "at" | "runId">;

export type WorkflowRunResult = {
  runId: string;
  state: WorkflowRunState;
};

export type AgentStepCompletion = "submit" | "assistant";

export type AssistantMessageReceipt = {
  sha256: string;
  /** Pi session entry containing the visible response, when available. */
  entryId?: string;
  /** Present only when the workflow author supplied a limit. */
  maxChars?: number;
  /** True when recovery adopted an already visible response. */
  recovered?: boolean;
};

/** The step contract handed to the executor alongside the prompt. */
export type AgentStepContract = {
  requestId: string;
  runId: string;
  workflowName: string;
  nodeId: string;
  attemptId: string;
  completion: AgentStepCompletion;
  allowedTools?: string[];
  expectedOutput?: string;
  maxOutputChars?: number;
};

/** Optional human-facing labels for an agent step. They never affect execution. */
export type AgentStepPresentation = {
  runTitle?: string;
  statusDetail?: string;
};

export type AgentStepRequest = {
  contract: AgentStepContract;
  prompt: string;
  presentation?: AgentStepPresentation;
  /**
   * Validate a submission from the model. Returns the normalized output or an
   * error message the executor should surface to the model for retry.
   */
  accept: (output: unknown) => Promise<{ ok: true; value: unknown } | { ok: false; error: string }>;
  /** Publish a non-completing update from a headless executor. */
  publishUpdate?: (
    update: WorkflowUpdateInput,
    idempotencyKey?: string,
  ) => Promise<WorkflowUpdateReceipt>;
};

export type AgentStepSubmission = {
  output: unknown;
  /** Receipt for a visible assistant response. */
  assistantMessage?: AssistantMessageReceipt;
  /**
   * The Pi conversation slice this step produced, when the executor records
   * one. Persisted verbatim into the step record and terminal node event.
   */
  conversation?: ConversationRange;
};

/**
 * Runs one agent step to completion. Implementations deliver the prompt to
 * the model and resolve once the configured output has been accepted.
 * Must reject with an `AbortError`-like error when `signal` aborts.
 */
export interface AgentStepExecutor {
  /**
   * `visible` supports assistant-message output. `park` asks the engine to
   * leave the run claimable for an origin session. Omission is unsupported.
   */
  readonly assistantMessageMode?: "visible" | "park" | "unsupported";
  /** True when the workflow server records active time while this executor parks and resumes an attempt. */
  readonly preservesActiveTimeBudget?: boolean;
  /** Must enforce the exact contract allowlist before every tool executes. */
  readonly enforcesToolAllowlist?: boolean;
  runAgentStep(request: AgentStepRequest, signal: AbortSignal): Promise<AgentStepSubmission>;
}

export type WorkflowNotificationRequest = {
  runId: string;
  workflowName: string;
  nodeId: string;
  attemptId: string;
  /** Stable one-based occurrence of this notify node within the run. */
  notificationIndex: number;
  kind: "progress" | "final";
  content: string;
};

export type WorkflowNotificationReceipt = {
  notificationId: string;
  targetSessionId: string;
};

export interface WorkflowNotificationSink {
  notify(request: WorkflowNotificationRequest): MaybePromise<WorkflowNotificationReceipt>;
}

export type WorkflowEngineOptions = {
  executor: AgentStepExecutor;
  /** Durable destination for notify nodes. Required when a workflow uses one. */
  notificationSink?: WorkflowNotificationSink;
  /** Canonical SQLite database. Defaults to `~/.pi/agent/workflows/state.sqlite`. */
  databasePath?: string;
  /** Durable execution store. Runners use a server-backed implementation. */
  store?: import("./store.js").WorkflowExecutionStore;
  /**
   * Awaited after `run_started` is persisted, before any node executes.
   */
  onRunStarted?: (runId: string, state: WorkflowRunState) => MaybePromise<void>;
  /** Default per-node timeout. Defaults to 15 minutes. */
  defaultNodeTimeoutMs?: number;
  /**
   * How long an aborted co-agent dispatch may take to interrupt and close its
   * worker before the run goes terminal without it. Defaults to 60 seconds:
   * real backends need seconds, and a terminal run must not leave a live
   * worker behind. When the grace expires the run records
   * `co_agent_cleanup_incomplete` instead of pretending the worker closed.
   */
  coAgentAbortCleanupGraceMs?: number;
  /** Guard against unbounded graph loops. Defaults to 100 executed steps. */
  maxSteps?: number;
  /** Observer invoked after every persisted trace event. */
  onEvent?: (event: WorkflowTraceEvent, state: WorkflowRunState) => void;
  /**
   * Dependency-injection seam for the co-agent node runtime: transport client,
   * Pi executable, and wait slice. The runtime store always comes from the
   * engine's execution store.
   */
  coAgent?: Omit<import("./co-agent/runtime.js").CoAgentRuntimeOptions, "store">;
};
