import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type {
  CoAgentHandle,
  CoAgentResult,
  InboxStore,
  SpawnCoAgentParams,
  TerminalInfo,
  WaitSnapshot,
} from "@hacooke/pi-co-agent";
import { beforeAll, describe, expect, it } from "vitest";
import { canonicalJson } from "../src/state/json.js";
import { type CoAgentClient } from "../src/workflows/co-agent/client.js";
import { CO_AGENT_EXTENSIONS_ENV } from "../src/workflows/co-agent/extensions.js";
import {
  coAgentOrchestratorKey,
  coAgentSpawnHash,
  coAgentSpawnName,
} from "../src/workflows/co-agent/naming.js";
import {
  CO_AGENT_MESSAGE_ONLY_SCHEMA_ENV_VALUE,
  CO_AGENT_REPORT_SCHEMA_ENV,
} from "../src/workflows/co-agent/report-schema.js";
import {
  CO_AGENT_DRAIN_SCHEMA,
  CO_AGENT_DRAIN_UPDATE_TYPE,
  CO_AGENT_RECOVERY_SCHEMA,
  CO_AGENT_RECOVERY_UPDATE_TYPE,
  CO_AGENT_RETENTION_SCHEMA,
  CO_AGENT_RETENTION_UPDATE_TYPE,
  CO_AGENT_RUN_CLEANUP_SCHEMA,
  CO_AGENT_WAIT_SLICE_MS,
  coAgentAllowedTools,
  coAgentDrainDiagnostics,
  coAgentReminderMessage,
  coAgentReportReminderBudget,
  finalizeCoAgentRun,
  runCoAgentNode,
  shouldCloseWorker,
  workflowStatusBridgePath,
  type CoAgentRuntimeOptions,
  type CoAgentRuntimeStore,
} from "../src/workflows/co-agent/runtime.js";
import {
  coAgentSessionEnv,
  coAgentSessionIdentity,
  coAgentSessionIdentityBody,
  coAgentSessionRoot,
  CO_AGENT_SESSION_DIR_ENV,
  CO_AGENT_SESSION_SPOOL_ENV,
} from "../src/workflows/co-agent/session.js";
import { coAgent } from "../src/workflows/definition.js";
import { CancelledError, ClaimLostError, TimeoutError } from "../src/workflows/errors.js";
import type {
  CoAgentAdoptRequest,
  CoAgentAmbiguousRequest,
  CoAgentAttemptRecord,
  CoAgentBeginLaunchRequest,
  CoAgentCloseRequest,
  CoAgentCompleteLaunchRequest,
  CoAgentReportRecord,
  CoAgentReportReminderRequest,
  CoAgentReportRequest,
  CoAgentReportResult,
  CoAgentSessionIdentityRequest,
  CoAgentSessionImportRequest,
} from "../src/workflows/store.js";
import {
  CO_AGENT_COMMS_TOOLS,
  CO_AGENT_REPORT_SCHEMA,
  CO_AGENT_RESULT_SCHEMA,
  type CoAgentNodeDefinition,
  type CoAgentNodeResult,
  type WorkflowNodeContext,
  type WorkflowUpdateInput,
} from "../src/workflows/types.js";
import { createTestInboxStore, resultErr, resultOk } from "./co-agent-helpers.js";
import { makeTempDir } from "./helpers.js";

/** Real worker directory: a resolved path is re-validated for existence. */
let projectDir: string;

/** Absolute path of one skill directory created under the worker directory. */
function skillPath(name: string): string {
  return path.join(projectDir, "skills", name);
}

/** Write one fake extension file and return its absolute path (HCO-156). */
function extensionPath(file: string): string {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, "export default function fakeExtension() {}\n");
  return file;
}

beforeAll(async () => {
  projectDir = await makeTempDir("co-agent-project");
  for (const name of ["reviewer", "python-tests", "coder"]) {
    mkdirSync(skillPath(name), { recursive: true });
    writeFileSync(path.join(skillPath(name), "SKILL.md"), `# ${name}\n`);
  }
});

const RUN_ID = "run-1";
const NODE_ID = "review";
const ATTEMPT_ID = "attempt-1";
const RUN_KEY = coAgentOrchestratorKey(RUN_ID);
/** Logical spawn name, and the prefixed terminal/inbox key the fake returns. */
const SPAWN_NAME = coAgentSpawnName({ runId: RUN_ID, nodeId: NODE_ID, attemptId: ATTEMPT_ID });
const CHILD_KEY = `co-agent-${SPAWN_NAME}`.slice(0, 32);

/**
 * Deterministic child session identity the runtime must derive from the durable
 * attempt identity under the injected transport state root (HCO-99).
 */
function expectedSession(stateRoot: string, attemptId = ATTEMPT_ID) {
  return coAgentSessionIdentity({
    runId: RUN_ID,
    nodeId: NODE_ID,
    attemptId,
    root: coAgentSessionRoot({ stateRoot, env: {} }),
  });
}

/** Minimal node context: the runtime only reads `validate` inputs from it. */
function nodeContext(signal: AbortSignal): WorkflowNodeContext {
  return {
    input: null,
    outputs: {},
    results: {},
    state: { runId: RUN_ID, status: "running" } as WorkflowNodeContext["state"],
    signal,
  };
}

function makeNode(overrides: Partial<CoAgentNodeDefinition> = {}): CoAgentNodeDefinition {
  // A contract override replaces the default message-only opt-out; declaring
  // both a typed schema and the opt-out is invalid by design.
  const contract =
    overrides.reportSchema !== undefined || overrides.reportData !== undefined
      ? {}
      : overrides.validate !== undefined
        ? { reportSchema: { type: "object" } }
        : { reportData: "none" as const };
  return coAgent({
    role: "reviewer",
    skills: ["skills/reviewer"],
    prompt: () => "Review the change",
    projectCwd: projectDir,
    model: "provider/model",
    thinking: "low",
    ...contract,
    ...overrides,
  });
}

function attemptRecord(
  request: { attemptId: string; terminalName: string; orchestratorKey?: string },
  overrides: Partial<CoAgentAttemptRecord> = {},
): CoAgentAttemptRecord {
  return {
    attemptId: request.attemptId,
    runId: RUN_ID,
    nodeId: NODE_ID,
    terminalName: request.terminalName,
    orchestratorKey: request.orchestratorKey ?? RUN_KEY,
    launchStatus: "launching",
    reminderCount: 0,
    updatedAt: 0,
    ...overrides,
  };
}

type StoreCalls = {
  begin: CoAgentBeginLaunchRequest[];
  complete: CoAgentCompleteLaunchRequest[];
  identities: CoAgentSessionIdentityRequest[];
  reports: CoAgentReportRequest[];
  reminders: CoAgentReportReminderRequest[];
  closes: CoAgentCloseRequest[];
  adopted: CoAgentAdoptRequest[];
  ambiguous: CoAgentAmbiguousRequest[];
  openLookups: string[];
  imports: CoAgentSessionImportRequest[];
  sessions: string[];
  ensuredSessions: Array<Record<string, unknown>>;
};

/**
 * Narrow runtime store fake: records every durable co-agent write and keeps the
 * one non-closed row a real store would expose to `findCoAgentAttempt` (closed
 * rows are excluded, which is what the durable settled read depends on).
 */
function createFakeStore(
  options: {
    existing?: CoAgentAttemptRecord;
    completeError?: string;
    closeError?: string;
    /** Throw from `markCoAgentAdopted` instead of recording adoption. */
    adoptThrow?: Error;
    /** Throw from `markCoAgentAmbiguous` instead of recording ambiguity. */
    ambiguousThrow?: Error;
    /** Rows `findOpenCoAgentAttempts` reports for the terminal-run cleanup. */
    open?: CoAgentAttemptRecord[];
    /** Refuse the session identity write, as the durable store does on a rebind. */
    identityThrow?: Error;
    /** Make the child capture import throw, to prove it never fails the node. */
    importThrow?: Error;
  } = {},
) {
  const calls: StoreCalls = {
    begin: [],
    complete: [],
    identities: [],
    reports: [],
    reminders: [],
    closes: [],
    adopted: [],
    ambiguous: [],
    openLookups: [],
    imports: [],
    sessions: [],
    ensuredSessions: [],
  };
  let row: CoAgentAttemptRecord | undefined = options.existing;
  // The real store read: every non-closed row of the run. A close removes the
  // row, so terminal-run cleanup sees the effect of its own writes.
  const openRows: CoAgentAttemptRecord[] | undefined =
    options.open === undefined ? undefined : [...options.open];
  let sessionRow:
    | {
        runId: string;
        sessionKey: string;
        nodeId: string;
        piSessionId: string;
        piSessionFile?: string;
        sessionDir: string;
        createdAt: number;
        updatedAt: number;
      }
    | undefined;
  const store: CoAgentRuntimeStore = {
    findCoAgentSession: (_runId, sessionKey) => {
      calls.sessions.push(sessionKey);
      return sessionRow?.sessionKey === sessionKey ? sessionRow : undefined;
    },
    ensureCoAgentSession: (_runId, request) => {
      calls.ensuredSessions.push(request as unknown as Record<string, unknown>);
      if (sessionRow === undefined) {
        sessionRow = {
          runId: _runId,
          sessionKey: request.sessionKey,
          nodeId: request.nodeId,
          piSessionId: request.piSessionId,
          ...(request.piSessionFile === undefined ? {} : { piSessionFile: request.piSessionFile }),
          sessionDir: request.sessionDir,
          createdAt: 0,
          updatedAt: 0,
        };
      } else {
        if (sessionRow.nodeId !== request.nodeId) {
          throw new Error(
            `Co-agent persistent session ${request.sessionKey} in run ${_runId} belongs to node ${sessionRow.nodeId}, not node ${request.nodeId}; one node owns each sessionKey within a run`,
          );
        }
        if (request.piSessionFile !== undefined && sessionRow.piSessionFile === undefined) {
          sessionRow = { ...sessionRow, piSessionFile: request.piSessionFile };
        }
      }
      return sessionRow;
    },
    beginCoAgentLaunch: (_runId, request) => {
      calls.begin.push(request);
      // Same precondition as the durable store: one launch record per attempt.
      if (row?.attemptId === request.attemptId) {
        throw new Error(`Co-agent attempt already recorded a launch: ${request.attemptId}`);
      }
      row = attemptRecord(request, {
        ...(request.sessionKey === undefined ? {} : { sessionKey: request.sessionKey }),
        ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
        ...(request.sessionDir === undefined ? {} : { sessionDir: request.sessionDir }),
        ...(request.sessionFile === undefined ? {} : { sessionFile: request.sessionFile }),
      });
      return row;
    },
    completeCoAgentLaunch: (_runId, request) => {
      calls.complete.push(request);
      if (options.completeError !== undefined) throw new Error(options.completeError);
      row = attemptRecord(request, {
        launchStatus: "launched",
        backendId: request.backendId,
        ...(request.inboxKey === undefined ? {} : { inboxKey: request.inboxKey }),
      });
      return row;
    },
    recordCoAgentSessionIdentity: (_runId, request) => {
      calls.identities.push(request);
      if (options.identityThrow !== undefined) throw options.identityThrow;
      if (row?.sessionKey !== undefined && request.sessionFile !== undefined) {
        if (sessionRow !== undefined && sessionRow.piSessionFile === undefined) {
          sessionRow = { ...sessionRow, piSessionFile: request.sessionFile };
        }
      }
      row = {
        ...(row ?? attemptRecord({ attemptId: request.attemptId, terminalName: CHILD_KEY })),
        sessionId: request.sessionId,
        sessionDir: request.sessionDir,
        ...(request.sessionFile === undefined ? {} : { sessionFile: request.sessionFile }),
      };
      return row;
    },
    importCoAgentSession: (_runId, request) => {
      calls.imports.push(request);
      if (options.importThrow !== undefined) throw options.importThrow;
      return {
        attemptId: request.attemptId,
        segmentKey: request.segmentKey,
        status: "complete",
        importedEntries: 0,
        importedEvents: 0,
        entryCount: 0,
        eventCount: 0,
      };
    },
    recordCoAgentReport: (_runId, request): CoAgentReportResult => {
      calls.reports.push(request);
      const report: CoAgentReportRecord = {
        attemptId: request.attemptId,
        reportId: request.reportId,
        state: request.state,
        message: request.message,
        ...(request.data === undefined ? {} : { data: request.data }),
        recordedAt: 0,
      };
      if (row !== undefined) row = { ...row, report };
      return { accepted: true, report };
    },
    recordCoAgentReportReminder: (_runId, request) => {
      calls.reminders.push(request);
      if (row !== undefined) row = { ...row, reminderCount: request.reminderNumber };
      return row ?? attemptRecord({ attemptId: request.attemptId, terminalName: CHILD_KEY });
    },
    closeCoAgentAttempt: (_runId, request) => {
      calls.closes.push(request);
      if (options.closeError !== undefined) throw new Error(options.closeError);
      const index = openRows?.findIndex((item) => item.attemptId === request.attemptId) ?? -1;
      const closed =
        (index >= 0 ? openRows?.[index] : undefined) ??
        row ??
        attemptRecord({ attemptId: request.attemptId, terminalName: CHILD_KEY });
      if (index >= 0) openRows?.splice(index, 1);
      if (row?.attemptId === request.attemptId) row = undefined;
      return {
        ...closed,
        launchStatus: "closed",
        ...(request.error === undefined ? {} : { error: request.error }),
      };
    },
    markCoAgentAdopted: (_runId, request) => {
      calls.adopted.push(request);
      if (options.adoptThrow !== undefined) throw options.adoptThrow;
      row = {
        ...(row ?? attemptRecord({ attemptId: request.attemptId, terminalName: CHILD_KEY })),
        launchStatus: "adopted",
        ...(request.backendId === undefined ? {} : { backendId: request.backendId }),
        ...(request.terminalName === undefined ? {} : { terminalName: request.terminalName }),
        ...(request.inboxKey === undefined ? {} : { inboxKey: request.inboxKey }),
      };
      return row;
    },
    markCoAgentAmbiguous: (_runId, request) => {
      calls.ambiguous.push(request);
      if (options.ambiguousThrow !== undefined) throw options.ambiguousThrow;
      row = {
        ...(row ?? attemptRecord({ attemptId: request.attemptId, terminalName: CHILD_KEY })),
        launchStatus: "ambiguous",
        error: request.error,
      };
      return row;
    },
    findOpenCoAgentAttempts: (runId) => {
      calls.openLookups.push(runId);
      // The real store read: every non-closed row of the run, newest first.
      if (openRows !== undefined) return [...openRows];
      return row === undefined ? [] : [row];
    },
    findCoAgentAttempt: () => row,
    // The real store read: every row of the run, open and closed.
    listCoAgentAttempts: (_runId, options = {}) => {
      const rows = row === undefined ? [] : [row];
      return options.openOnly === true
        ? rows.filter((item) => item.launchStatus !== "closed")
        : rows;
    },
  };
  return { store, calls };
}

type ClientCalls = {
  spawns: SpawnCoAgentParams[];
  messages: Parameters<CoAgentClient["message"]>[0][];
  closes: Array<{ backendId: string; inboxKey?: string }>;
  interrupts: string[];
  waits: Array<{ backendId: string; timeoutMs?: number }>;
  purged: string[];
  terminalLookups: string[];
  /** Inboxes created before launch; a pre-launch failure must create none. */
  ensures: string[];
};

type ScriptedClientOptions = {
  spawn?: CoAgentResult<CoAgentHandle>;
  /** Throw from `spawn` instead of returning a typed failure. */
  spawnThrow?: string;
  /** Throw from `resolveStateRoot` (child env prep) before the launch row. */
  stateRootThrow?: string;
  snapshots?: WaitSnapshot[];
  /** Make the next `wait` return a typed failure instead of a snapshot. */
  waitError?: string;
  closeError?: string | ((backendId: string) => string | undefined);
  messageError?: string;
  /**
   * Typed result of `getTerminal`, for one backend or per backend id; defaults
   * to "not used". Terminal cleanup asks per recorded worker, so a multi-row
   * cleanup needs more than one answer.
   */
  terminal?: CoAgentResult<TerminalInfo> | ((backendId: string) => CoAgentResult<TerminalInfo>);
  /** Terminals `listChildren` reports; a typed error unless overridden. */
  children?: TerminalInfo[];
  childrenError?: string;
  /** Terminals the co-agent list fallback reports. */
  terminals?: TerminalInfo[];
  listError?: string;
  purgeError?: string;
  /** Make every ack fail, so leased messages keep redelivering. */
  ackError?: string;
  /** Runs before each wait returns; lets a test deliver a report first. */
  onWait?: (count: number, inbox: InboxStore) => void | Promise<void>;
};

const TIMEOUT_SNAPSHOT: WaitSnapshot = {
  kind: "timeout",
  timedOut: true,
  interruptedByUser: false,
};

function idleSnapshot(overrides: Partial<WaitSnapshot> = {}): WaitSnapshot {
  return {
    kind: "success",
    timedOut: false,
    interruptedByUser: false,
    state: "live",
    agentStatus: "idle",
    ...overrides,
  };
}

/**
 * Fake transport: a real `InboxStore` on a temp directory for inbox mail, with
 * scripted waits and a recording spawn/message/close/interrupt surface.
 */
async function createScriptedClient(options: ScriptedClientOptions = {}) {
  const inbox: InboxStore = await createTestInboxStore("co-agent-runtime-inbox");
  const calls: ClientCalls = {
    spawns: [],
    messages: [],
    closes: [],
    interrupts: [],
    waits: [],
    purged: [],
    terminalLookups: [],
    ensures: [],
  };
  const snapshots = [...(options.snapshots ?? [])];
  let waitCount = 0;
  const client: CoAgentClient = {
    spawn: async (params) => {
      calls.spawns.push(params);
      if (options.spawnThrow !== undefined) throw new Error(options.spawnThrow);
      return (options.spawn ?? {
        ok: true,
        value: {
          backendId: "be-1",
          terminalName: CHILD_KEY,
          inboxKey: CHILD_KEY,
          status: "running",
        },
      }) as CoAgentResult<CoAgentHandle>;
    },
    message: async (params) => {
      calls.messages.push(params);
      return options.messageError === undefined
        ? resultOk("inbox")
        : resultErr(options.messageError);
    },
    wait: async (backendId, waitOptions) => {
      waitCount += 1;
      calls.waits.push({
        backendId,
        ...(waitOptions?.timeoutMs === undefined ? {} : { timeoutMs: waitOptions.timeoutMs }),
      });
      await options.onWait?.(waitCount, inbox);
      if (options.waitError !== undefined) return resultErr(options.waitError);
      return resultOk(snapshots.shift() ?? TIMEOUT_SNAPSHOT);
    },
    close: async (backendId, closeOptions) => {
      calls.closes.push({
        backendId,
        ...(closeOptions?.inboxKey === undefined ? {} : { inboxKey: closeOptions.inboxKey }),
      });
      const closeError =
        typeof options.closeError === "function"
          ? options.closeError(backendId)
          : options.closeError;
      if (closeError !== undefined) return resultErr(closeError);
      return resultOk({ identity: { backendId, status: "killed" }, content: undefined });
    },
    interrupt: async (backendId) => {
      calls.interrupts.push(backendId);
      return resultOk(undefined);
    },
    getTerminal: async (backendId) => {
      calls.terminalLookups.push(backendId);
      const terminal = options.terminal;
      if (typeof terminal === "function") return terminal(backendId);
      return terminal ?? resultErr("not used");
    },
    list: async () =>
      options.listError === undefined
        ? resultOk(options.terminals ?? [])
        : resultErr(options.listError),
    listChildren: async () =>
      options.childrenError === undefined
        ? resultOk(options.children ?? [])
        : resultErr(options.childrenError),
    purgeInbox: async (key) => {
      calls.purged.push(key);
      if (options.purgeError !== undefined) return resultErr(options.purgeError);
      await inbox.purge(key);
      return resultOk(undefined);
    },
    ensureInbox: async (key) => {
      calls.ensures.push(key);
      await inbox.ensureInbox(key);
      return resultOk({ key });
    },
    receive: async (key) => resultOk(await inbox.drain(key)),
    ack: async (key, ids) => {
      if (options.ackError !== undefined) return resultErr(options.ackError);
      await inbox.ack(key, ids);
      return resultOk(undefined);
    },
    resolveStateRoot: async () => {
      if (options.stateRootThrow !== undefined) throw new Error(options.stateRootThrow);
      return inbox.rootDir;
    },
    resolveBackend: () => "herdr",
  };
  return { client, calls, inbox };
}

function reportBody(state: string, message: string, data?: unknown): string {
  return JSON.stringify({
    schema: CO_AGENT_REPORT_SCHEMA,
    state,
    message,
    ...(data === undefined ? {} : { data }),
  });
}

/** Deliver one worker message to the run inbox from the spawned child. */
async function deliver(
  inbox: InboxStore,
  body: string,
  options: { type?: "report" | "steer" | "control"; taskId?: string } = {},
) {
  const taskId = options.taskId ?? CHILD_KEY;
  await inbox.send(RUN_KEY, {
    from: taskId,
    fromKey: taskId,
    type: options.type ?? "report",
    body,
    taskId,
  });
}

type Scenario = {
  inbox: InboxStore;
  client: CoAgentClient;
  calls: ClientCalls;
  store: CoAgentRuntimeStore;
  storeCalls: StoreCalls;
  updates: Array<{ update: WorkflowUpdateInput; idempotencyKey?: string }>;
  controller: AbortController;
  node: CoAgentNodeDefinition;
  /** Extra node-context fields this scenario's resolver reads. */
  context: Partial<WorkflowNodeContext>;
};

async function scenario(
  options: {
    scripted?: ScriptedClientOptions;
    existing?: CoAgentAttemptRecord;
    node?: Partial<CoAgentNodeDefinition> | CoAgentNodeDefinition;
    context?: Partial<WorkflowNodeContext>;
    completeError?: string;
    closeError?: string;
    adoptThrow?: Error;
    ambiguousThrow?: Error;
    open?: CoAgentAttemptRecord[];
    identityThrow?: Error;
    importThrow?: Error;
  } = {},
): Promise<Scenario> {
  const scripted = await createScriptedClient(options.scripted);
  const fakeStore = createFakeStore({
    ...(options.existing === undefined ? {} : { existing: options.existing }),
    ...(options.completeError === undefined ? {} : { completeError: options.completeError }),
    ...(options.closeError === undefined ? {} : { closeError: options.closeError }),
    ...(options.adoptThrow === undefined ? {} : { adoptThrow: options.adoptThrow }),
    ...(options.ambiguousThrow === undefined ? {} : { ambiguousThrow: options.ambiguousThrow }),
    ...(options.open === undefined ? {} : { open: options.open }),
    ...(options.identityThrow === undefined ? {} : { identityThrow: options.identityThrow }),
    ...(options.importThrow === undefined ? {} : { importThrow: options.importThrow }),
  });
  return {
    inbox: scripted.inbox,
    client: scripted.client,
    calls: scripted.calls,
    store: fakeStore.store,
    storeCalls: fakeStore.calls,
    updates: [],
    controller: new AbortController(),
    context: options.context ?? {},
    node:
      options.node !== undefined && isCoAgentNode(options.node)
        ? options.node
        : makeNode(options.node),
  };
}

/** Distinguish a fully built node from a partial override. */
function isCoAgentNode(
  node: Partial<CoAgentNodeDefinition> | CoAgentNodeDefinition,
): node is CoAgentNodeDefinition {
  return node.nodeType === "co-agent";
}

function run(
  state: Scenario,
  options: Partial<CoAgentRuntimeOptions> = {},
): Promise<CoAgentNodeResult> {
  return runCoAgentNode(
    state.node,
    { ...nodeContext(state.controller.signal), ...state.context },
    RUN_ID,
    NODE_ID,
    ATTEMPT_ID,
    state.controller.signal,
    async (update, idempotencyKey) => {
      state.updates.push({
        update,
        ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
      });
    },
    { store: state.store, client: state.client, sessionEnv: {}, ...options },
  );
}

/** First rejection message, for assertions that need the full text. */
async function rejection(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the co-agent node to fail");
}

describe("runCoAgentNode spawn", () => {
  it("launches the child with the full contract and records the launch", async () => {
    const state = await scenario({ node: { backendOptions: { space: "sp1" } } });
    await deliver(state.inbox, reportBody("completed", "looks good"));

    const result = await run(state);

    const session = expectedSession(state.inbox.rootDir);
    // The session identity is deterministic and recorded with the launch row,
    // so a crash after the spawn still names the exact child session.
    expect(state.storeCalls.begin).toEqual([
      {
        attemptId: ATTEMPT_ID,
        nodeId: NODE_ID,
        terminalName: SPAWN_NAME,
        orchestratorKey: RUN_KEY,
        sessionId: session.sessionId,
        sessionDir: session.sessionDir,
      },
    ]);
    expect(state.storeCalls.complete).toEqual([
      { attemptId: ATTEMPT_ID, backendId: "be-1", terminalName: CHILD_KEY, inboxKey: CHILD_KEY },
    ]);
    const spawn = state.calls.spawns[0];
    expect(spawn).toMatchObject({
      name: SPAWN_NAME,
      skills: [skillPath("reviewer")],
      directory: projectDir,
      allowedTools: ["read", "write", "edit", "bash", ...CO_AGENT_COMMS_TOOLS],
      extensions: [workflowStatusBridgePath()],
      noDefaultExtensions: true,
      reportToolNames: ["workflow_status"],
      parentKey: RUN_KEY,
      piBinary: "pi",
      env: {
        PI_CO_AGENT_STATE_DIR: state.inbox.rootDir,
        PI_CO_AGENT_BACKEND: "herdr",
        [CO_AGENT_REPORT_SCHEMA_ENV]: CO_AGENT_MESSAGE_ONLY_SCHEMA_ENV_VALUE,
      },
      model: "provider/model",
      thinking: "low",
      backendOptions: { space: "sp1" },
    });
    // Only existing spawn parameters: piArgs plus env, no pi-co-agent change.
    expect(spawn?.piArgs).toEqual([
      "--session-dir",
      session.sessionDir,
      "--session-id",
      session.sessionId,
    ]);
    expect(spawn?.env).toMatchObject({
      [CO_AGENT_SESSION_DIR_ENV]: session.sessionDir,
      [CO_AGENT_SESSION_SPOOL_ENV]: coAgentSessionEnv(session)[CO_AGENT_SESSION_SPOOL_ENV],
    });
    expect(session.sessionDir.startsWith(state.inbox.rootDir)).toBe(true);
    expect(spawn?.prompt).toContain("Review the change");
    expect(spawn?.prompt).toContain("message-only");
    // `role` is a display label only: it never enters the worker prompt.
    expect(spawn?.prompt).not.toContain("reviewer");
    expect(result).toEqual({
      schema: CO_AGENT_RESULT_SCHEMA,
      state: "completed",
      message: "looks good",
      worker: { backendId: "be-1", terminalName: CHILD_KEY },
    });
    // The default retention closes the worker and the attempt.
    expect(state.calls.interrupts).toEqual(["be-1"]);
    expect(state.calls.closes).toEqual([{ backendId: "be-1", inboxKey: CHILD_KEY }]);
    expect(state.storeCalls.closes).toEqual([{ attemptId: ATTEMPT_ID }]);
    expect(state.storeCalls.imports).toEqual([
      { attemptId: ATTEMPT_ID, segmentKey: `child:${ATTEMPT_ID}` },
    ]);
  });

  it("keeps a child capture import failure observational", async () => {
    const state = await scenario({ importThrow: new Error("capture spool failed") });
    await deliver(state.inbox, reportBody("completed", "looks good"));
    const result = await run(state);
    expect(result.state).toBe("completed");
    expect(state.storeCalls.imports).toEqual([
      { attemptId: ATTEMPT_ID, segmentKey: `child:${ATTEMPT_ID}` },
    ]);
  });

  it("propagates a lost claim from the child capture import", async () => {
    const state = await scenario({ importThrow: new ClaimLostError(RUN_ID, "expired") });
    await deliver(state.inbox, reportBody("completed", "looks good"));
    await expect(run(state)).rejects.toBeInstanceOf(ClaimLostError);
    expect(state.storeCalls.imports).toEqual([
      { attemptId: ATTEMPT_ID, segmentKey: `child:${ATTEMPT_ID}` },
    ]);
  });

  it("spawns with no skill when the node passes none", async () => {
    // Omitted skills: the node is built without the field at all.
    const state = await scenario({
      node: coAgent({
        role: "reviewer",
        prompt: () => "Review the change",
        projectCwd: projectDir,
        reportData: "none",
      }),
    });
    await deliver(state.inbox, reportBody("completed", "done"));

    await run(state);

    expect(state.calls.spawns[0]?.skills).toEqual([]);
  });

  it("forwards every skill in declaration order", async () => {
    const state = await scenario({
      node: { skills: ["skills/reviewer", "skills/python-tests", "skills/coder"] },
    });
    await deliver(state.inbox, reportBody("completed", "done"));

    await run(state);

    expect(state.calls.spawns[0]?.skills).toEqual([
      skillPath("reviewer"),
      skillPath("python-tests"),
      skillPath("coder"),
    ]);
  });

  it("gives the worker only the bridge by default, never the user's extensions", async () => {
    const state = await scenario();
    await deliver(state.inbox, reportBody("completed", "done"));

    await run(state);

    const spawn = state.calls.spawns[0];
    // `noDefaultExtensions` stays true and the computed list is the bridge
    // alone: a workflow extension added to the worker would duplicate tools and
    // could re-register the workflow itself.
    expect(spawn?.extensions).toEqual([workflowStatusBridgePath()]);
    expect(spawn?.noDefaultExtensions).toBe(true);
    // Nothing but the required child variables is forwarded into the process.
    expect(Object.keys(spawn?.env ?? {}).sort()).toEqual(
      [
        CO_AGENT_REPORT_SCHEMA_ENV,
        CO_AGENT_SESSION_DIR_ENV,
        CO_AGENT_SESSION_SPOOL_ENV,
        "PI_CO_AGENT_BACKEND",
        "PI_CO_AGENT_STATE_DIR",
      ].sort(),
    );
  });

  it("loads environment defaults, then node extensions, after the bridge", async () => {
    const defaultsDir = await makeTempDir("co-agent-extension-defaults");
    const defaultExtension = extensionPath(path.join(defaultsDir, "provider.js"));
    const nodeExtension = extensionPath(path.join(projectDir, "ext", "workflow.js"));
    const state = await scenario({ node: { extensions: ["ext/workflow.js"] } });
    await deliver(state.inbox, reportBody("completed", "done"));

    await run(state, {
      extensionsEnv: { [CO_AGENT_EXTENSIONS_ENV]: JSON.stringify([defaultExtension]) },
    });

    expect(state.calls.spawns[0]?.extensions).toEqual([
      workflowStatusBridgePath(),
      defaultExtension,
      nodeExtension,
    ]);
    // The provider extension is an ordinary spawn parameter: no pi-co-agent
    // change is needed to reach the child's `--extension` flags.
    expect(state.calls.spawns[0]?.noDefaultExtensions).toBe(true);
  });

  it("deduplicates a repeated bridge or default without reordering", async () => {
    const defaultsDir = await makeTempDir("co-agent-extension-dedupe");
    const defaultExtension = extensionPath(path.join(defaultsDir, "provider.js"));
    const own = extensionPath(path.join(projectDir, "ext", "own.js"));
    const state = await scenario({
      node: { extensions: [workflowStatusBridgePath(), defaultExtension, "ext/own.js"] },
    });
    await deliver(state.inbox, reportBody("completed", "done"));

    await run(state, {
      extensionsEnv: { [CO_AGENT_EXTENSIONS_ENV]: JSON.stringify([defaultExtension]) },
    });

    expect(state.calls.spawns[0]?.extensions).toEqual([
      workflowStatusBridgePath(),
      defaultExtension,
      own,
    ]);
  });

  it("fails before the launch intent when an extension path is unusable", async () => {
    const state = await scenario({ node: { extensions: ["ext/missing.js"] } });

    const error = await rejection(run(state, { extensionsEnv: {} }));

    expect(error.message).toMatch(/extension "ext\/missing\.js".* does not exist/);
    // No launch row and no worker: the check runs before both. Only the run's
    // own orchestrator inbox exists, which the runtime creates before recovery.
    expect(state.calls.spawns).toEqual([]);
    expect(state.storeCalls.begin).toEqual([]);
  });

  it("fails before the launch intent when the environment allowlist is malformed", async () => {
    const state = await scenario();

    const error = await rejection(
      run(state, { extensionsEnv: { [CO_AGENT_EXTENSIONS_ENV]: "[1]" } }),
    );

    expect(error.message).toContain(
      `Co-agent node ${NODE_ID} cannot use ${CO_AGENT_EXTENSIONS_ENV}`,
    );
    expect(state.calls.spawns).toEqual([]);
    expect(state.storeCalls.begin).toEqual([]);
  });

  it("unions the comms tools onto an explicit allowlist without duplicating them", async () => {
    const state = await scenario({
      node: { allowedTools: ["read", "bash", "workflow_status"] },
    });
    await deliver(state.inbox, reportBody("completed", "done"));

    await run(state);

    expect(state.calls.spawns[0]?.allowedTools).toEqual([
      "read",
      "bash",
      "workflow_status",
      "message_co_agent_parent",
      "drain_inbox",
    ]);
  });

  it("adopts an earlier attempt's live worker instead of spawning beside it", async () => {
    const state = await scenario({
      existing: attemptRecord(
        { attemptId: "attempt-0", terminalName: "abc123-review" },
        { launchStatus: "launched", backendId: "be-0", inboxKey: "abc123-review" },
      ),
      scripted: { terminal: resultOk(terminalInfo("be-0", "live", "abc123-review")) },
    });
    await deliver(state.inbox, reportBody("completed", "done by the earlier worker"), {
      taskId: "abc123-review",
    });

    const result = await run(state);

    expect(result).toMatchObject({
      state: "completed",
      message: "done by the earlier worker",
      worker: { backendId: "be-0", terminalName: "abc123-review" },
    });
    // No second worker beside the live one, and no second launch record.
    expect(state.calls.spawns).toEqual([]);
    expect(state.storeCalls.begin).toEqual([]);
    expect(state.storeCalls.adopted).toEqual([
      {
        attemptId: "attempt-0",
        backendId: "be-0",
        terminalName: "abc123-review",
        inboxKey: "abc123-review",
      },
    ]);
    // The report and the close stay bound to the row that owns the worker.
    expect(state.storeCalls.reports).toEqual([
      expect.objectContaining({ attemptId: "attempt-0", message: "done by the earlier worker" }),
    ]);
    expect(state.storeCalls.closes).toEqual([{ attemptId: "attempt-0" }]);
    expect(state.calls.closes).toEqual([{ backendId: "be-0", inboxKey: "abc123-review" }]);
    // Capture import uses the bound attempt row that owns the adopted worker.
    expect(state.storeCalls.imports).toEqual([
      { attemptId: "attempt-0", segmentKey: "child:attempt-0" },
    ]);
    // The decision is durable and names the earlier attempt.
    const note = state.updates.find((entry) => entry.update.type === CO_AGENT_RECOVERY_UPDATE_TYPE);
    expect(note?.update).toMatchObject({
      key: "co-agent:recovery:review",
      data: { schema: CO_AGENT_RECOVERY_SCHEMA, attemptId: ATTEMPT_ID },
    });
    expect(String(note?.update.data.note)).toContain("earlier attempt attempt-0");
  });

  it("reuses an earlier attempt's accepted report without a worker handshake", async () => {
    const state = await scenario({
      existing: attemptRecord(
        { attemptId: "attempt-0", terminalName: "abc123-review" },
        {
          launchStatus: "launched",
          backendId: "be-0",
          inboxKey: "abc123-review",
          report: {
            attemptId: "attempt-0",
            reportId: "report-0",
            state: "completed",
            message: "earlier result",
            recordedAt: 0,
          },
        },
      ),
    });

    const result = await run(state);

    expect(result).toMatchObject({ state: "completed", message: "earlier result" });
    expect(state.calls.spawns).toEqual([]);
    expect(state.calls.terminalLookups).toEqual([]);
    expect(state.storeCalls.reports).toEqual([]);
    expect(state.storeCalls.closes).toEqual([{ attemptId: "attempt-0" }]);
  });

  it("blocks on an unanswerable probe for an earlier attempt and keeps its row", async () => {
    const state = await scenario({
      existing: attemptRecord(
        { attemptId: "attempt-0", terminalName: "abc123-review" },
        { launchStatus: "launched", backendId: "be-0", inboxKey: "abc123-review" },
      ),
      scripted: { terminal: resultErr("hc get failed: connection refused") },
    });

    const error = await rejection(run(state));

    expect(error.message).toMatch(/does not know backend id be-0/);
    expect(error.message).toMatch(/hc get failed: connection refused/);
    expect(error.message).toContain("abc123-review");
    // Not proof the worker is gone: the row stays open for terminal cleanup.
    expect(error.message).toMatch(/stops without closing the row and without spawning a worker/);
    expect(state.calls.spawns).toEqual([]);
    expect(state.storeCalls.closes).toEqual([]);
  });

  it("settles a provably dead earlier attempt and spawns when recovery is idempotent", async () => {
    const hash = coAgentSpawnHash({ runId: RUN_ID, nodeId: NODE_ID, attemptId: "attempt-0" });
    const state = await scenario({
      existing: attemptRecord(
        { attemptId: "attempt-0", terminalName: `${hash}-review` },
        { launchStatus: "launching" },
      ),
      node: { recovery: "idempotent" },
      scripted: { children: [], terminals: [] },
    });
    await deliver(state.inbox, reportBody("completed", "fresh worker done"));

    const result = await run(state);

    expect(result.state).toBe("completed");
    expect(state.storeCalls.ambiguous).toEqual([
      {
        attemptId: "attempt-0",
        error: expect.stringMatching(/no backend terminal matches attempt hash/),
      },
    ]);
    expect(state.storeCalls.closes).toEqual([
      { attemptId: "attempt-0", error: expect.stringMatching(/Settled before attempt attempt-1/) },
      // The fresh worker for this attempt closes through normal retention.
      { attemptId: ATTEMPT_ID },
    ]);
    // The current attempt spawns its own worker; the dead attempt is not relaunched.
    const session = expectedSession(state.inbox.rootDir);
    expect(state.storeCalls.begin).toEqual([
      {
        attemptId: ATTEMPT_ID,
        nodeId: NODE_ID,
        terminalName: SPAWN_NAME,
        orchestratorKey: RUN_KEY,
        sessionId: session.sessionId,
        sessionDir: session.sessionDir,
      },
    ]);
    expect(state.storeCalls.complete).toEqual([
      { attemptId: ATTEMPT_ID, backendId: "be-1", terminalName: CHILD_KEY, inboxKey: CHILD_KEY },
    ]);
  });

  it("stops with an ambiguity blocker when two attempt rows are open", async () => {
    const state = await scenario({
      open: [
        attemptRecord(
          { attemptId: "attempt-0", terminalName: "abc123-review" },
          { launchStatus: "launched", backendId: "be-0", inboxKey: "abc123-review" },
        ),
        attemptRecord(
          { attemptId: ATTEMPT_ID, terminalName: SPAWN_NAME },
          { launchStatus: "launched", backendId: "be-1", inboxKey: CHILD_KEY },
        ),
      ],
    });

    const error = await rejection(run(state));

    expect(error.message).toMatch(/2 attempt rows for this node are still open/);
    expect(error.message).toContain("attempt-0");
    expect(error.message).toContain(ATTEMPT_ID);
    // Every affected row is marked ambiguous, nothing is adopted or killed.
    expect(state.storeCalls.ambiguous.map((call) => call.attemptId)).toEqual([
      "attempt-0",
      ATTEMPT_ID,
    ]);
    expect(state.storeCalls.adopted).toEqual([]);
    expect(state.storeCalls.closes).toEqual([]);
    expect(state.calls.spawns).toEqual([]);
    expect(state.calls.interrupts).toEqual([]);
  });

  it("blocks loudly when an identical attempt has no worker and recovery is manual", async () => {
    const state = await scenario({
      existing: attemptRecord(
        { attemptId: ATTEMPT_ID, terminalName: "abc123-review" },
        { launchStatus: "launching" },
      ),
      scripted: { children: [] },
    });

    const error = await rejection(run(state));

    // A blocker names run, node, attempt, terminal, and the last observed state.
    expect(error.message).toContain(`node ${NODE_ID}`);
    expect(error.message).toContain(`run ${RUN_ID}`);
    expect(error.message).toContain(`attempt ${ATTEMPT_ID}`);
    expect(error.message).toContain("abc123-review");
    expect(error.message).toMatch(/no backend terminal matches attempt hash/);
    expect(error.message).toMatch(/Recovery policy is manual/);
    // The row is closed with the reason so a later attempt is not blocked.
    expect(state.storeCalls.closes).toEqual([
      { attemptId: ATTEMPT_ID, error: expect.stringMatching(/no backend terminal matches/) },
    ]);
    expect(state.calls.spawns).toEqual([]);
    expect(state.storeCalls.begin).toEqual([]);
  });

  it("fails clearly and closes the launch row when the spawn fails", async () => {
    const state = await scenario({ scripted: { spawn: resultErr("backend is down") } });

    await expect(run(state)).rejects.toThrow(/could not start: backend is down/);
    expect(state.storeCalls.closes).toEqual([
      {
        attemptId: ATTEMPT_ID,
        error: "Co-agent worker for node review could not start: backend is down",
      },
    ]);
    expect(state.storeCalls.complete).toEqual([]);
  });
});

describe("runCoAgentNode child session identity", () => {
  it("records the session identity a worker reports before its terminal report", async () => {
    const state = await scenario();
    const identity = expectedSession(state.inbox.rootDir);
    const sessionFile = path.join(identity.sessionDir, "2026-12-12T10-00-00-000Z_child.jsonl");
    await deliver(state.inbox, coAgentSessionIdentityBody({ ...identity, sessionFile }), {
      type: "control",
    });
    await deliver(state.inbox, reportBody("completed", "done"));

    const result = await run(state);

    expect(result.state).toBe("completed");
    expect(state.storeCalls.identities).toEqual([
      {
        attemptId: ATTEMPT_ID,
        sessionId: identity.sessionId,
        sessionDir: identity.sessionDir,
        sessionFile,
      },
    ]);
  });

  it("still records the deterministic identity when no bridge report arrives", async () => {
    const state = await scenario();
    await deliver(state.inbox, reportBody("completed", "done"));

    const result = await run(state);

    // Missing bridge: only the session file stays unknown. Id and directory
    // were recorded with the launch row, so a resume still knows the session.
    expect(result.state).toBe("completed");
    expect(state.storeCalls.identities).toEqual([]);
    expect(state.storeCalls.begin[0]).toMatchObject({
      sessionId: expectedSession(state.inbox.rootDir).sessionId,
      sessionDir: expectedSession(state.inbox.rootDir).sessionDir,
    });
  });

  it("records a broken identity report as a diagnostic instead of a drop", async () => {
    const state = await scenario();
    await deliver(
      state.inbox,
      JSON.stringify({ schema: "pi-workflows.co-agent-session-identity.v1", sessionId: "bad id" }),
      { type: "control" },
    );
    await deliver(state.inbox, reportBody("completed", "done"));

    const result = await run(state);

    expect(result.state).toBe("completed");
    expect(state.storeCalls.identities).toEqual([]);
    const diagnostic = state.updates.find(
      (entry) => entry.update.type === CO_AGENT_DRAIN_UPDATE_TYPE,
    );
    expect(diagnostic?.update.data).toMatchObject({
      malformed: [expect.objectContaining({ reason: "invalid-session-identity" })],
    });
  });

  it("treats a read receipt as transport noise, never as an identity", async () => {
    const state = await scenario();
    await deliver(state.inbox, "acked", { type: "control" });
    await deliver(state.inbox, reportBody("completed", "done"));

    const result = await run(state);

    expect(result.state).toBe("completed");
    expect(state.storeCalls.identities).toEqual([]);
    expect(
      state.updates.filter((entry) => entry.update.type === CO_AGENT_DRAIN_UPDATE_TYPE),
    ).toEqual([]);
  });

  it("acknowledges an identity report from another run's worker as stale", async () => {
    const state = await scenario();
    const stranger = coAgentSessionIdentity({
      runId: RUN_ID,
      nodeId: NODE_ID,
      attemptId: "attempt-9",
      root: state.inbox.rootDir,
    });
    await deliver(state.inbox, coAgentSessionIdentityBody(stranger), {
      type: "control",
      taskId: "co-agent-stranger",
    });
    await deliver(state.inbox, reportBody("completed", "done"));

    const result = await run(state);

    expect(result.state).toBe("completed");
    expect(state.storeCalls.identities).toEqual([]);
    const diagnostic = state.updates.find(
      (entry) => entry.update.type === CO_AGENT_DRAIN_UPDATE_TYPE,
    );
    expect(diagnostic?.update.data).toMatchObject({
      stale: [expect.objectContaining({ reason: "unknown-child", taskId: "co-agent-stranger" })],
    });
  });

  it("uses an explicit session root instead of the transport state root", async () => {
    const root = await makeTempDir("co-agent-session-root");
    const state = await scenario();
    await deliver(state.inbox, reportBody("completed", "done"));

    await run(state, { sessionDir: root });

    const expected = coAgentSessionIdentity({
      runId: RUN_ID,
      nodeId: NODE_ID,
      attemptId: ATTEMPT_ID,
      root,
    });
    expect(state.calls.spawns[0]?.piArgs).toEqual([
      "--session-dir",
      expected.sessionDir,
      "--session-id",
      expected.sessionId,
    ]);
    expect(state.storeCalls.begin[0]).toMatchObject({
      sessionId: expected.sessionId,
      sessionDir: expected.sessionDir,
    });
  });

  it("reads the session root from the injected environment", async () => {
    const root = await makeTempDir("co-agent-session-env-root");
    const state = await scenario();
    await deliver(state.inbox, reportBody("completed", "done"));

    await run(state, { sessionEnv: { [CO_AGENT_SESSION_DIR_ENV]: root } });

    expect(state.storeCalls.begin[0]).toMatchObject({
      sessionDir: path.join(root, RUN_ID),
    });
  });

  it("fails the node when the durable store refuses the reported identity", async () => {
    const state = await scenario({
      identityThrow: new Error("already records child session piw-co-agent-other"),
    });
    await deliver(state.inbox, coAgentSessionIdentityBody(expectedSession(state.inbox.rootDir)), {
      type: "control",
    });

    const error = await rejection(run(state));

    // A refused identity is a hard anomaly: the workflow would otherwise claim
    // a session the worker is not running.
    expect(error.message).toContain("already records child session");
    expect(state.calls.closes).toEqual([{ backendId: "be-1", inboxKey: CHILD_KEY }]);
  });

  it("does not rebind identity after the attempt accepted its report", async () => {
    const state = await scenario();
    await deliver(state.inbox, reportBody("completed", "done"));
    await deliver(state.inbox, coAgentSessionIdentityBody(expectedSession(state.inbox.rootDir)), {
      type: "control",
    });

    const result = await run(state);

    expect(result.state).toBe("completed");
    expect(state.storeCalls.identities).toEqual([]);
    const diagnostic = state.updates.find(
      (entry) => entry.update.type === CO_AGENT_DRAIN_UPDATE_TYPE,
    );
    expect(diagnostic?.update.data).toMatchObject({
      stale: [expect.objectContaining({ reason: "already-reported" })],
    });
  });
});

describe("runCoAgentNode projectCwd resolution", () => {
  it("spawns in the static directory unchanged", async () => {
    const state = await scenario();
    await deliver(state.inbox, reportBody("completed", "done"));

    await run(state);

    expect(state.calls.spawns[0]?.directory).toBe(projectDir);
    expect(state.storeCalls.begin).toHaveLength(1);
  });

  it("resolves the directory from the run input", async () => {
    const dir = await makeTempDir("co-agent-input-cwd");
    const state = await scenario({
      context: { input: { projectCwd: dir } },
      node: {
        skills: [],
        projectCwd: (context) => (context.input as { projectCwd: string }).projectCwd,
      },
    });
    await deliver(state.inbox, reportBody("completed", "done"));

    await run(state);

    expect(state.calls.spawns[0]?.directory).toBe(dir);
  });

  it("resolves the directory from an earlier node output", async () => {
    const dir = await makeTempDir("co-agent-output-cwd");
    const state = await scenario({
      context: { outputs: { worktree: { path: dir } } },
      node: {
        skills: [],
        projectCwd: (context) => (context.outputs.worktree as { path: string }).path,
      },
    });
    await deliver(state.inbox, reportBody("completed", "done"));

    await run(state);

    expect(state.calls.spawns[0]?.directory).toBe(dir);
  });

  it("resolves relative skills against a resolver directory that contains them", async () => {
    const dir = await makeTempDir("co-agent-resolved-cwd-skills");
    mkdirSync(path.join(dir, "skills", "reviewer"), { recursive: true });
    writeFileSync(path.join(dir, "skills", "reviewer", "SKILL.md"), "# reviewer\n");
    const state = await scenario({
      node: { projectCwd: () => dir, skills: ["skills/reviewer"] },
    });
    await deliver(state.inbox, reportBody("completed", "done"));

    await run(state);

    const spawn = state.calls.spawns[0];
    expect(spawn?.directory).toBe(dir);
    // A resolver can name a directory this host has never seen at definition
    // time. The relative entry is absolute before the spawn, so the worker never
    // resolves it against its own directory.
    expect(spawn?.skills).toEqual([path.join(dir, "skills", "reviewer")]);
  });

  it("gives the resolver the whole node context and evaluates it once per attempt", async () => {
    const settings = { target: projectDir };
    const seen: Partial<WorkflowNodeContext> = {};
    let calls = 0;
    const state = await scenario({
      context: { settings },
      node: {
        projectCwd: (context) => {
          calls += 1;
          seen.input = context.input;
          seen.outputs = context.outputs;
          seen.results = context.results;
          seen.state = context.state;
          seen.settings = context.settings;
          seen.signal = context.signal;
          return (context.settings as { target: string }).target;
        },
      },
    });
    await deliver(state.inbox, reportBody("completed", "done"));

    await run(state);

    expect(calls).toBe(1);
    expect(state.calls.spawns[0]?.directory).toBe(projectDir);
    expect(seen.settings).toBe(settings);
    expect(seen.signal).toBe(state.controller.signal);
    expect(seen.state).toBeDefined();
    expect(seen.outputs).toEqual({});
    expect(seen.results).toEqual({});
  });

  it("rejects every unusable resolved directory before the launch intent", async () => {
    const root = await makeTempDir("co-agent-invalid-cwd");
    const file = path.join(root, "file.txt");
    writeFileSync(file, "not a directory");
    const cases: Array<[string, RegExp]> = [
      ["", /projectCwd "" must be a non-empty string/u],
      ["worktree", /projectCwd "worktree" must be an absolute path/u],
      [`${root}/../elsewhere`, /must not contain a '\.\.' segment/u],
      [path.join(root, "missing"), /projectCwd ".*missing" does not exist/u],
      [file, /projectCwd ".*file\.txt" is not a directory/u],
    ];

    for (const [value, pattern] of cases) {
      const state = await scenario({ node: { projectCwd: () => value } });
      const error = await rejection(run(state));

      // The error names the node and the field, and quotes the resolved value.
      expect(error.message).toMatch(/^Co-agent node review projectCwd /u);
      expect(error.message).toMatch(pattern);
      // Nothing was recorded or spawned: no orphan `launching` row exists.
      expect(state.storeCalls.begin).toEqual([]);
      expect(state.storeCalls.complete).toEqual([]);
      expect(state.storeCalls.closes).toEqual([]);
      expect(state.calls.spawns).toEqual([]);
    }
  });

  it("records no launch intent when the resolver throws", async () => {
    const state = await scenario({
      node: {
        projectCwd: () => {
          throw new Error("no worktree allocated yet");
        },
      },
    });

    await expect(run(state)).rejects.toThrow(/no worktree allocated yet/u);
    expect(state.storeCalls.begin).toEqual([]);
    expect(state.storeCalls.closes).toEqual([]);
    expect(state.calls.spawns).toEqual([]);
  });

  it("records no launch intent when the attempt is aborted during resolution", async () => {
    const state = await scenario({
      node: {
        projectCwd: () => {
          state.controller.abort(new CancelledError());
          return projectDir;
        },
      },
    });

    await expect(run(state)).rejects.toBeInstanceOf(CancelledError);
    expect(state.storeCalls.begin).toEqual([]);
    expect(state.storeCalls.closes).toEqual([]);
    expect(state.calls.spawns).toEqual([]);
  });
});

describe("runCoAgentNode model resolution", () => {
  it("spawns on the static model unchanged", async () => {
    const state = await scenario();
    await deliver(state.inbox, reportBody("completed", "done"));

    await run(state);

    expect(state.calls.spawns[0]?.model).toBe("provider/model");
    expect(state.storeCalls.begin).toHaveLength(1);
  });

  it("passes no model when the node authors none", async () => {
    const state = await scenario({
      node: coAgent({
        role: "reviewer",
        prompt: () => "Review the change",
        projectCwd: projectDir,
        reportData: "none",
      }),
    });
    await deliver(state.inbox, reportBody("completed", "done"));

    await run(state);

    // Absent, not empty: the spawn parameter is the only way a worker learns a
    // model, so no value means the worker keeps its own default.
    expect(state.calls.spawns[0]).not.toHaveProperty("model");
  });

  it("resolves the model from the run input once per attempt", async () => {
    const seen: Partial<WorkflowNodeContext> = {};
    let calls = 0;
    const state = await scenario({
      context: { input: { model: "deepseek/deepseek-v4-flash" } },
      node: {
        model: (context) => {
          calls += 1;
          seen.input = context.input;
          seen.state = context.state;
          return (context.input as { model: string }).model;
        },
      },
    });
    await deliver(state.inbox, reportBody("completed", "done"));

    await run(state);

    expect(calls).toBe(1);
    expect(state.calls.spawns[0]?.model).toBe("deepseek/deepseek-v4-flash");
    expect(seen.input).toEqual({ model: "deepseek/deepseek-v4-flash" });
    expect(seen.state).toBeDefined();
  });

  it("passes no model when the resolver returns undefined", async () => {
    const state = await scenario({ node: { model: () => undefined } });
    await deliver(state.inbox, reportBody("completed", "done"));

    const result = await run(state);

    expect(state.calls.spawns[0]).not.toHaveProperty("model");
    // Omission is a valid answer, not a failure: the worker still runs.
    expect(result.state).toBe("completed");
    expect(state.storeCalls.begin).toHaveLength(1);
  });

  it("rejects every unusable resolved model before the launch intent", async () => {
    const cases: Array<[unknown, RegExp]> = [
      ["", /model must be a non-empty identity/u],
      ["   ", /model must be a non-empty identity/u],
      ["gemini-3.6-flash", /model must be a non-empty identity/u],
      ["google/gemini 3.6", /model must be a non-empty identity/u],
      ["google//gemini-3.6-flash", /model must be a non-empty identity/u],
      [42, /model must be a non-empty identity/u],
    ];

    for (const [value, pattern] of cases) {
      const state = await scenario({ node: { model: () => value as string } });
      const error = await rejection(run(state));

      // The error names the node and quotes exactly what the resolver returned.
      expect(error.message).toMatch(/^Co-agent node review model /u);
      expect(error.message).toMatch(pattern);
      expect(error.message).toContain(String(value));
      // Nothing was recorded or spawned: no orphan `launching` row exists, and
      // no worker started on a model the run did not choose.
      expect(state.storeCalls.begin).toEqual([]);
      expect(state.storeCalls.complete).toEqual([]);
      expect(state.calls.spawns).toEqual([]);
      expect(state.calls.messages).toEqual([]);
    }
  });

  it("records no launch intent when the resolver throws", async () => {
    const state = await scenario({
      node: {
        model: () => {
          throw new Error("no model profile chosen yet");
        },
      },
    });

    await expect(run(state)).rejects.toThrow(/no model profile chosen yet/u);
    expect(state.storeCalls.begin).toEqual([]);
    expect(state.calls.spawns).toEqual([]);
  });
});

describe("runCoAgentNode terminal reports", () => {
  it("validates report data and returns the durable node result", async () => {
    const state = await scenario({ node: { validate: (data) => ({ wrapped: data }) } });
    await deliver(state.inbox, reportBody("completed", "done", { count: 2 }));

    const result = await run(state);
    expect(result).toEqual({
      schema: CO_AGENT_RESULT_SCHEMA,
      state: "completed",
      message: "done",
      data: { wrapped: { count: 2 } },
      worker: { backendId: "be-1", terminalName: CHILD_KEY },
    });
    // The validator runs before the commit, so the stored report already holds
    // the validated/transformed data rather than the raw worker payload.
    expect(state.storeCalls.reports[0]).toMatchObject({
      reportId: expect.any(String),
      state: "completed",
      message: "done",
      data: { wrapped: { count: 2 } },
    });
  });

  it("fails the node when completed data breaks the validator", async () => {
    const state = await scenario({
      node: {
        validate: () => {
          throw new Error("count must be positive");
        },
      },
    });
    await deliver(state.inbox, reportBody("completed", "done", { count: -1 }));

    await expect(run(state)).rejects.toThrow(/count must be positive/);
    // Nothing was accepted and the rejected message was acked, so it cannot
    // redeliver; the node fails with the validator message.
    expect(state.storeCalls.reports).toEqual([]);
    await expect(state.inbox.pendingCount(RUN_KEY)).resolves.toBe(0);
    expect(state.calls.interrupts).toEqual(["be-1"]);
    expect(state.storeCalls.closes).toEqual([
      { attemptId: ATTEMPT_ID, error: expect.stringMatching(/rejected: count must be positive/) },
    ]);
  });

  it("fails the node on a failed report", async () => {
    const state = await scenario();
    await deliver(state.inbox, reportBody("failed", "tests are red"));

    await expect(run(state)).rejects.toThrow(/reported failed: tests are red/);
    expect(state.storeCalls.reports[0]).toMatchObject({
      state: "failed",
      message: "tests are red",
    });
    expect(state.storeCalls.closes).toEqual([{ attemptId: ATTEMPT_ID, error: "tests are red" }]);
  });

  it("follows the cancellation path on a cancelled report", async () => {
    const state = await scenario();
    await deliver(state.inbox, reportBody("cancelled", "user stopped it"));

    await expect(run(state)).rejects.toBeInstanceOf(CancelledError);
    expect(state.storeCalls.closes).toEqual([{ attemptId: ATTEMPT_ID, error: "user stopped it" }]);
  });

  it("keeps the worker when retention is always", async () => {
    const state = await scenario({ node: { workerRetention: "always" } });
    await deliver(state.inbox, reportBody("completed", "done"));

    await run(state);
    expect(state.calls.closes).toEqual([]);
    expect(state.calls.interrupts).toEqual([]);
    expect(state.storeCalls.closes).toEqual([]);
    // The deliberate leftover is durable and names the only next step there is.
    const note = state.updates.find(
      (entry) => entry.update.type === CO_AGENT_RETENTION_UPDATE_TYPE,
    );
    expect(note?.update).toMatchObject({
      key: "co-agent:retention:review",
      data: {
        schema: CO_AGENT_RETENTION_SCHEMA,
        attemptId: ATTEMPT_ID,
        outcome: "completed",
        retention: "always",
        terminalName: CHILD_KEY,
        backendId: "be-1",
      },
    });
    // The operator next step names the shipped command, not a future ticket.
    expect(String(note?.update.data.nextStep)).toContain("pi-workflows co-agent close");
  });

  it("keeps the row open and records the reason when the node's close fails", async () => {
    const state = await scenario({
      scripted: { closeError: "kill refused: terminal is live" },
    });
    await deliver(state.inbox, reportBody("completed", "done"));

    // The node's outcome is still the report: a close failure must not change it.
    await expect(run(state)).resolves.toMatchObject({ state: "completed" });
    // The worker is not proven gone, so the row stays open: terminal cleanup
    // enumerates workers through open rows and retries the close (HCO-155).
    expect(state.storeCalls.closes).toEqual([]);
    const note = state.updates.find(
      (entry) => entry.update.type === CO_AGENT_RETENTION_UPDATE_TYPE,
    );
    expect(note?.update).toMatchObject({
      key: "co-agent:retention:review",
      data: {
        schema: CO_AGENT_RETENTION_SCHEMA,
        attemptId: ATTEMPT_ID,
        outcome: "completed",
        retention: "never",
        terminalName: CHILD_KEY,
        backendId: "be-1",
        closeError: "kill refused: terminal is live",
      },
    });
    expect(String(note?.update.data.nextStep)).toMatch(
      /stays open so terminal-run cleanup retries/,
    );
  });

  it("keeps a failed worker when retention is on-failure", async () => {
    const state = await scenario({ node: { workerRetention: "on-failure" } });
    await deliver(state.inbox, reportBody("failed", "broken"));

    await expect(run(state)).rejects.toThrow(/reported failed/);
    expect(state.calls.closes).toEqual([]);
    expect(state.storeCalls.closes).toEqual([]);
  });
});

describe("runCoAgentNode report schema", () => {
  /** Report contract used by these tests: one required summary string. */
  const REPORT_SCHEMA = {
    type: "object",
    properties: { summary: { type: "string", minLength: 1 } },
    required: ["summary"],
    additionalProperties: false,
  };

  it("spawns with the schema in the child env and the contract in the prompt", async () => {
    const state = await scenario({
      node: { reportSchema: REPORT_SCHEMA, reportExample: { summary: "what changed" } },
    });
    await deliver(state.inbox, reportBody("completed", "done", { summary: "what changed" }));

    const result = await run(state);

    const spawn = state.calls.spawns[0];
    // The bridge reads the schema from its own environment; a temp file would be
    // a second thing to clean up and a second thing the child could lose.
    expect(spawn?.env?.[CO_AGENT_REPORT_SCHEMA_ENV]).toBe(canonicalJson(REPORT_SCHEMA));
    // The prompt is guidance: the author prompt is kept, and the shape and one
    // valid example follow it. Enforcement stays in the tool.
    expect(spawn?.prompt).toContain("Review the change");
    expect(spawn?.prompt).toContain("## Report data contract");
    expect(spawn?.prompt).toContain(canonicalJson(REPORT_SCHEMA));
    expect(spawn?.prompt).toContain(canonicalJson({ summary: "what changed" }));
    expect(result.state).toBe("completed");
    expect(result.data).toEqual({ summary: "what changed" });
  });

  it("serialises the message-only sentinel and prompt when the node opts out", async () => {
    const state = await scenario();
    await deliver(state.inbox, reportBody("completed", "done"));

    const result = await run(state);

    const spawn = state.calls.spawns[0];
    expect(spawn?.env?.[CO_AGENT_REPORT_SCHEMA_ENV]).toBe(CO_AGENT_MESSAGE_ONLY_SCHEMA_ENV_VALUE);
    expect(spawn?.prompt).toContain("Review the change");
    expect(spawn?.prompt).toContain("## Report contract");
    expect(spawn?.prompt).toContain("message-only");
    expect(result.state).toBe("completed");
    expect(result.data).toBeUndefined();
  });

  it("rejects data on a message-only node even when the bridge is bypassed", async () => {
    const state = await scenario();
    await deliver(state.inbox, reportBody("completed", "done", { anything: true }));

    const error = await rejection(run(state));

    expect(error.message).toMatch(/message-only report/);
    expect(error.message).toMatch(/reportData: "none"/);
    expect(state.storeCalls.reports).toEqual([]);
    await expect(state.inbox.pendingCount(RUN_KEY)).resolves.toBe(0);
  });

  it("rejects data the bridge would have rejected, even when the bridge is bypassed", async () => {
    const state = await scenario({ node: { reportSchema: REPORT_SCHEMA } });
    // A child that sent data anyway: no bridge check happened in this path.
    await deliver(state.inbox, reportBody("completed", "done", { findings: 1 }));

    const error = await rejection(run(state));

    expect(error.message).toMatch(
      /report data does not match reportSchema: data\.summary: required property is missing/,
    );
    expect(state.storeCalls.reports).toEqual([]);
    await expect(state.inbox.pendingCount(RUN_KEY)).resolves.toBe(0);
    expect(state.calls.interrupts).toEqual(["be-1"]);
  });

  it("checks the schema before the node validate callback", async () => {
    const seen: unknown[] = [];
    const state = await scenario({
      node: {
        reportSchema: REPORT_SCHEMA,
        validate: (data) => {
          seen.push(data);
          return data;
        },
      },
    });
    await deliver(state.inbox, reportBody("completed", "done", { summary: 7 }));

    await expect(run(state)).rejects.toThrow(/data\.summary: expected string, got integer/);
    // A validator never sees data the declared contract already rejected.
    expect(seen).toEqual([]);
    expect(state.storeCalls.reports).toEqual([]);
  });

  it("rejects a replayed accepted report that breaks the schema", async () => {
    const state = await scenario({
      node: { reportSchema: REPORT_SCHEMA },
      existing: attemptRecord(
        { attemptId: ATTEMPT_ID, terminalName: CHILD_KEY },
        {
          launchStatus: "closed",
          backendId: "be-0",
          inboxKey: CHILD_KEY,
          report: {
            attemptId: ATTEMPT_ID,
            reportId: "report-1",
            state: "completed",
            message: "accepted before the contract existed",
            data: { findings: 1 },
            recordedAt: 1,
          },
        },
      ),
      open: [],
    });

    const error = await rejection(run(state));

    expect(error.message).toMatch(/replayed accepted report/);
    expect(error.message).toMatch(/data\.summary: required property is missing/);
    expect(state.calls.spawns).toEqual([]);
  });

  it("replays an accepted report that satisfies the schema", async () => {
    const state = await scenario({
      node: { reportSchema: REPORT_SCHEMA },
      existing: attemptRecord(
        { attemptId: ATTEMPT_ID, terminalName: CHILD_KEY },
        {
          launchStatus: "closed",
          backendId: "be-0",
          inboxKey: CHILD_KEY,
          report: {
            attemptId: ATTEMPT_ID,
            reportId: "report-1",
            state: "completed",
            message: "already accepted",
            data: { summary: "ok" },
            recordedAt: 1,
          },
        },
      ),
      open: [],
    });

    const result = await run(state);
    expect(result.state).toBe("completed");
    expect(result.data).toEqual({ summary: "ok" });
  });

  it("rejects a replayed accepted report that carries data for a message-only node", async () => {
    // The stored row predates the contract: a message-only node accepts no
    // structured payload, and the engine refuses it on replay too, not only on
    // the live path where the bridge would have rejected it first.
    const state = await scenario({
      existing: attemptRecord(
        { attemptId: ATTEMPT_ID, terminalName: CHILD_KEY },
        {
          launchStatus: "closed",
          backendId: "be-0",
          inboxKey: CHILD_KEY,
          report: {
            attemptId: ATTEMPT_ID,
            reportId: "report-1",
            state: "completed",
            message: "accepted before the contract existed",
            data: { anything: true },
            recordedAt: 1,
          },
        },
      ),
      open: [],
    });

    const error = await rejection(run(state));

    expect(error.message).toMatch(/replayed accepted report/);
    expect(error.message).toMatch(/message-only report/);
    expect(state.calls.spawns).toEqual([]);
  });

  it("treats null data as data on a message-only node, not as absence", async () => {
    const state = await scenario();
    // Only `undefined` is absence: `data: null` is a value the node accepts no
    // payload for, and the bridge refuses the same payload.
    await deliver(state.inbox, reportBody("completed", "done", null));

    const error = await rejection(run(state));

    expect(error.message).toMatch(/message-only report/);
    expect(state.storeCalls.reports).toEqual([]);
  });
});

describe("runCoAgentNode progress", () => {
  it("publishes one idempotent progress update per non-terminal report", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [idleSnapshot()],
        onWait: async (_count, inbox) => await deliver(inbox, reportBody("completed", "done")),
      },
    });
    await deliver(state.inbox, reportBody("working", "reading files"), { type: "steer" });
    await deliver(state.inbox, reportBody("blocked", "need a decision"), { type: "steer" });
    await deliver(state.inbox, reportBody("paused", "waiting for a reply"), { type: "steer" });

    await run(state);

    expect(state.updates.map((entry) => (entry.update.data as { status: string }).status)).toEqual([
      "running",
      "blocked",
      "waiting",
    ]);
    expect(state.updates[0]?.update).toEqual({
      type: "progress",
      key: "co-agent:review",
      data: {
        schema: "pi-workflows.progress.v1",
        status: "running",
        label: "reviewer",
        phase: "working",
      },
    });
    expect(state.updates.every((entry) => entry.idempotencyKey !== undefined)).toBe(true);
  });

  it("labels progress with the node id when no role was authored", async () => {
    const state = await scenario({
      node: coAgent({
        prompt: () => "Review the change",
        projectCwd: projectDir,
        skills: ["skills/reviewer"],
        reportData: "none",
      }),
      scripted: {
        snapshots: [idleSnapshot()],
        onWait: async (_count, inbox) => await deliver(inbox, reportBody("completed", "done")),
      },
    });
    await deliver(state.inbox, reportBody("working", "reading files"), { type: "steer" });

    await run(state);

    expect(state.updates[0]?.update.data).toMatchObject({ label: "review" });
  });

  it("publishes nothing for stale plain-text chat", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [idleSnapshot(), idleSnapshot()],
        onWait: async (count, inbox) => {
          if (count === 2) await deliver(inbox, reportBody("completed", "done"));
        },
      },
    });
    await deliver(state.inbox, "just chatting", { type: "steer" });

    const result = await run(state);
    expect(result.state).toBe("completed");
    // No progress projection for chat, but the acked non-report is still
    // recorded as a drain diagnostic instead of vanishing.
    expect(state.updates.map((entry) => entry.update.type)).toEqual([CO_AGENT_DRAIN_UPDATE_TYPE]);
    const data = state.updates[0]?.update.data as Record<string, unknown>;
    expect(data.malformed).toEqual([expect.objectContaining({ reason: "unsupported-text" })]);
  });
});

describe("runCoAgentNode missing report", () => {
  it("reminds a live idle worker and completes on the next report", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [idleSnapshot(), idleSnapshot()],
        onWait: async (count, inbox) => {
          if (count === 2) await deliver(inbox, reportBody("completed", "done"));
        },
      },
    });

    const result = await run(state);
    expect(result.state).toBe("completed");
    expect(state.storeCalls.reminders).toHaveLength(1);
    expect(state.storeCalls.reminders[0]).toMatchObject({
      attemptId: ATTEMPT_ID,
      reminderNumber: 1,
    });
    expect(state.storeCalls.reminders[0]?.message).toContain("workflow_status");
    expect(state.calls.messages).toEqual([
      {
        backendId: "be-1",
        prompt: coAgentReminderMessage(1, 2),
        type: "steer",
        taskId: CHILD_KEY,
        requireInbox: true,
      },
    ]);
  });

  it("does not spend the reminder budget before the worker's first turn", async () => {
    // A real backend wait returns success with turn 0 right after spawn, before
    // the child has started. That must not count as a stopped worker.
    const state = await scenario({
      scripted: {
        snapshots: [
          idleSnapshot({ turn: 0 }),
          idleSnapshot({ turn: 0 }),
          idleSnapshot({ turn: 1 }),
        ],
        onWait: async (count, inbox) => {
          if (count === 3) await deliver(inbox, reportBody("completed", "done"));
        },
      },
    });

    const result = await run(state);

    expect(result.state).toBe("completed");
    expect(state.storeCalls.reminders).toEqual([]);
    expect(state.calls.messages).toEqual([]);
  });

  it("counts a missing report only after the first turn", async () => {
    const state = await scenario({
      node: { maxReportReminders: 1 },
      scripted: {
        snapshots: [
          idleSnapshot({ turn: 0 }),
          idleSnapshot({ turn: 1 }),
          idleSnapshot({ turn: 1 }),
        ],
      },
    });

    const error = await rejection(run(state));

    expect(error.message).toContain("1 reminder sent");
    expect(state.storeCalls.reminders).toHaveLength(1);
  });

  it("fails after the reminder budget is exhausted", async () => {
    const state = await scenario({
      node: { maxReportReminders: 1 },
      scripted: { snapshots: [idleSnapshot(), idleSnapshot()] },
    });

    const error = await rejection(run(state));
    expect(error.message).toMatch(/stopped without a final report/);
    expect(error.message).toContain("1 reminder sent");
    expect(state.storeCalls.reminders).toHaveLength(1);
  });

  it("sends no reminder when onMissingReport is fail", async () => {
    const state = await scenario({
      node: { onMissingReport: "fail" },
      scripted: { snapshots: [idleSnapshot()] },
    });

    await expect(run(state)).rejects.toThrow(/no reminder was configured/);
    expect(state.calls.messages).toEqual([]);
    expect(state.storeCalls.reminders).toEqual([]);
  });

  it("sends no reminder when maxReportReminders is zero", async () => {
    const state = await scenario({
      node: { maxReportReminders: 0 },
      scripted: { snapshots: [idleSnapshot()] },
    });

    await expect(run(state)).rejects.toThrow(/no reminder was configured/);
    expect(state.calls.messages).toEqual([]);
  });

  it("fails when the worker is gone without a report", async () => {
    const state = await scenario({
      scripted: { snapshots: [idleSnapshot({ state: "finished", agentStatus: "done" })] },
    });

    await expect(run(state)).rejects.toThrow(/is finished and sent no final report/);
    expect(state.calls.messages).toEqual([]);
  });

  it("fails when the reminder cannot be delivered", async () => {
    const state = await scenario({
      scripted: { snapshots: [idleSnapshot()], messageError: "no inbox" },
    });

    await expect(run(state)).rejects.toThrow(/could not be reminded: no inbox/);
  });
});

describe("runCoAgentNode wait and cancellation", () => {
  it("keeps waiting through timeout slices and fails on a backend fault", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [
          TIMEOUT_SNAPSHOT,
          {
            kind: "fault",
            timedOut: true,
            interruptedByUser: false,
            error: "backend disconnected",
          },
        ],
      },
    });

    await expect(run(state)).rejects.toThrow(/failed in the backend: backend disconnected/);
    expect(state.calls.waits).toHaveLength(2);
    expect(state.calls.waits[0]?.timeoutMs).toBe(CO_AGENT_WAIT_SLICE_MS);
    expect(state.storeCalls.closes).toEqual([
      { attemptId: ATTEMPT_ID, error: expect.stringMatching(/backend disconnected/) },
    ]);
  });

  it("treats an interrupted wait as a pause and re-waits", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [
          { kind: "interrupted", timedOut: false, interruptedByUser: true },
          idleSnapshot(),
        ],
        onWait: async (count, inbox) => {
          if (count === 2) await deliver(inbox, reportBody("completed", "done"));
        },
      },
    });

    await expect(run(state)).resolves.toMatchObject({ state: "completed" });
    expect(state.calls.waits).toHaveLength(2);
  });

  it("treats an aborted wait snapshot without a set signal as a cancellation", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [{ kind: "aborted", timedOut: false, interruptedByUser: false, aborted: true }],
      },
    });

    await expect(run(state)).rejects.toBeInstanceOf(CancelledError);
    expect(state.calls.interrupts).toEqual(["be-1"]);
    expect(state.calls.closes).toHaveLength(1);
  });

  it("interrupts and closes on a cancelled signal", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [{ kind: "aborted", timedOut: false, interruptedByUser: false, aborted: true }],
        onWait: () => state.controller.abort(new CancelledError("run cancelled")),
      },
      node: { workerRetention: "on-success" },
    });

    const error = await rejection(run(state));
    expect(error).toBeInstanceOf(CancelledError);
    expect(error.message).toContain("run cancelled");
    expect(state.calls.interrupts).toEqual(["be-1"]);
    expect(state.calls.closes).toHaveLength(1);
    expect(state.storeCalls.closes).toEqual([{ attemptId: ATTEMPT_ID, error: "run cancelled" }]);
  });

  it("records a timeout outcome and keeps the worker under on-failure retention", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [{ kind: "aborted", timedOut: false, interruptedByUser: false, aborted: true }],
        onWait: () => state.controller.abort(new TimeoutError(120_000)),
      },
      node: { workerRetention: "on-failure" },
    });

    await expect(run(state)).rejects.toBeInstanceOf(TimeoutError);
    expect(state.calls.closes).toEqual([]);
    expect(state.storeCalls.closes).toEqual([]);
  });

  it("closes the worker on timeout when retention is never", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [{ kind: "aborted", timedOut: false, interruptedByUser: false, aborted: true }],
        onWait: () => state.controller.abort(new TimeoutError(120_000)),
      },
    });

    await expect(run(state)).rejects.toBeInstanceOf(TimeoutError);
    expect(state.calls.interrupts).toEqual(["be-1"]);
    expect(state.calls.closes).toHaveLength(1);
    expect(state.storeCalls.closes).toEqual([
      { attemptId: ATTEMPT_ID, error: "Timed out after 120000ms" },
    ]);
  });
});

describe("co-agent runtime helpers", () => {
  it("resolves the child bridge from the source checkout", () => {
    expect(workflowStatusBridgePath().endsWith("extension/co-agent-bridge.ts")).toBe(true);
  });

  it("refuses to guess when the built bridge is missing", async () => {
    const root = await makeTempDir("co-agent-bridge-layout");
    const runtimeUrl = new URL(`file://${root}/workflows/co-agent/runtime.js`);
    await expect(async () => workflowStatusBridgePath(runtimeUrl.href)).rejects.toThrow(
      /bridge extension is missing/,
    );
  });

  it("unions the comms tools with the node allowlist", () => {
    expect(coAgentAllowedTools(makeNode())).toEqual([
      "read",
      "write",
      "edit",
      "bash",
      ...CO_AGENT_COMMS_TOOLS,
    ]);
    expect(coAgentAllowedTools(makeNode({ allowedTools: ["read", "workflow_status"] }))).toEqual([
      "read",
      "workflow_status",
      "message_co_agent_parent",
      "drain_inbox",
    ]);
  });

  it("bounds the reminder budget to the contract maximum", () => {
    expect(coAgentReportReminderBudget(makeNode())).toBe(2);
    expect(coAgentReportReminderBudget(makeNode({ maxReportReminders: 1 }))).toBe(1);
    expect(coAgentReportReminderBudget(makeNode({ maxReportReminders: 0 }))).toBe(0);
    expect(coAgentReportReminderBudget(makeNode({ onMissingReport: "fail" }))).toBe(0);
  });

  it("applies every retention mode", () => {
    const outcomes = ["completed", "failed", "aborted", "cancelled", "timed_out"] as const;
    expect(outcomes.map((outcome) => shouldCloseWorker("never", outcome))).toEqual(
      outcomes.map(() => true),
    );
    expect(outcomes.map((outcome) => shouldCloseWorker("always", outcome))).toEqual(
      outcomes.map(() => false),
    );
    expect(outcomes.map((outcome) => shouldCloseWorker("on-success", outcome))).toEqual([
      false,
      true,
      true,
      true,
      true,
    ]);
    expect(outcomes.map((outcome) => shouldCloseWorker("on-failure", outcome))).toEqual([
      true,
      false,
      false,
      false,
      false,
    ]);
  });
});

describe("runCoAgentNode launch hardening", () => {
  it("fails a hand-built node without a report contract before the inbox and launch row", async () => {
    const state = await scenario();
    // A hand-built definition can skip `coAgent()`, so the runtime re-checks the
    // contract itself: no inbox, no launch row, and no worker may exist first.
    const undeclared = { ...state.node } as Partial<CoAgentNodeDefinition>;
    delete undeclared.reportSchema;
    state.node = undeclared as CoAgentNodeDefinition;

    await expect(run(state)).rejects.toThrow(/requires reportSchema/);
    expect(state.calls.ensures).toEqual([]);
    expect(state.calls.spawns).toEqual([]);
    expect(state.storeCalls.openLookups).toEqual([]);
    expect(state.storeCalls.begin).toEqual([]);
  });

  it("records no launch intent when child env preparation throws", async () => {
    const state = await scenario({ scripted: { stateRootThrow: "state root unavailable" } });

    await expect(run(state)).rejects.toThrow(/state root unavailable/);
    expect(state.storeCalls.begin).toEqual([]);
    expect(state.storeCalls.closes).toEqual([]);
    expect(state.calls.spawns).toEqual([]);
  });

  it("records no launch intent when the bridge path cannot be resolved", async () => {
    const state = await scenario();

    await expect(
      run(state, {
        bridgePath: () => {
          throw new Error("bridge extension is missing");
        },
      }),
    ).rejects.toThrow(/bridge extension is missing/);
    expect(state.storeCalls.begin).toEqual([]);
    expect(state.calls.spawns).toEqual([]);
  });

  it("keeps the launch error when closing the row also fails", async () => {
    const state = await scenario({
      scripted: { spawnThrow: "transport exploded" },
      closeError: "store unavailable",
    });

    // The launch error is the error worth reporting; a failed row close must
    // not hide it (the open row then stays a clear blocker).
    await expect(run(state)).rejects.toThrow(/transport exploded/);
    expect(state.storeCalls.closes).toEqual([
      { attemptId: ATTEMPT_ID, error: "transport exploded" },
    ]);
  });

  it("closes the launch row when client.spawn throws", async () => {
    const state = await scenario({ scripted: { spawnThrow: "transport exploded" } });

    await expect(run(state)).rejects.toThrow(/transport exploded/);
    expect(state.storeCalls.complete).toEqual([]);
    expect(state.storeCalls.closes).toEqual([
      { attemptId: ATTEMPT_ID, error: "transport exploded" },
    ]);
    // No worker identity was returned, so there is nothing to interrupt.
    expect(state.calls.interrupts).toEqual([]);
  });

  it("discards a spawned worker when the launch identity cannot be recorded", async () => {
    const state = await scenario({ completeError: "claim lost during launch" });

    await expect(run(state)).rejects.toThrow(/claim lost during launch/);
    expect(state.calls.interrupts).toEqual(["be-1"]);
    expect(state.calls.closes).toEqual([{ backendId: "be-1", inboxKey: CHILD_KEY }]);
    expect(state.storeCalls.closes).toEqual([
      { attemptId: ATTEMPT_ID, error: "claim lost during launch" },
    ]);
  });

  it("keeps the launch row open when the spawned worker cannot be discarded", async () => {
    const state = await scenario({
      completeError: "claim lost during launch",
      scripted: { closeError: "kill refused: terminal is live" },
    });

    await expect(run(state)).rejects.toThrow(
      /claim lost during launch.*could not be proven closed, so its attempt row stays open/,
    );
    expect(state.calls.closes).toEqual([{ backendId: "be-1", inboxKey: CHILD_KEY }]);
    // The worker is not proven gone, so closing the row would hide it from
    // terminal-run cleanup. The row stays open on the deterministic name.
    expect(state.storeCalls.closes).toEqual([]);
    expect(state.store.findCoAgentAttempt(RUN_ID, NODE_ID)).toBeDefined();
  });

  it("fails a spawn handle without a durable inbox identity and discards it", async () => {
    const state = await scenario({
      scripted: {
        spawn: resultOk({ backendId: "be-1", terminalName: CHILD_KEY, status: "running" }),
      },
    });

    await expect(run(state)).rejects.toThrow(/no durable terminal\/inbox identity/);
    expect(state.storeCalls.complete).toEqual([]);
    expect(state.calls.closes).toEqual([{ backendId: "be-1" }]);
    expect(state.storeCalls.closes).toEqual([
      {
        attemptId: ATTEMPT_ID,
        error: expect.stringMatching(/no durable terminal\/inbox identity/),
      },
    ]);
  });
});

describe("runCoAgentNode report validation and routing", () => {
  it("rejects a validator result that is not JSON", async () => {
    const state = await scenario({ node: { validate: () => () => undefined } });
    await deliver(state.inbox, reportBody("completed", "done", { count: 1 }));

    await expect(run(state)).rejects.toThrow(/validate must return JSON/);
    expect(state.storeCalls.reports).toEqual([]);
    await expect(state.inbox.pendingCount(RUN_KEY)).resolves.toBe(0);
  });

  it("completes a node from a plain-text report", async () => {
    const state = await scenario();
    await deliver(state.inbox, "  reviewed the diff by hand  ");

    const result = await run(state);
    expect(result).toMatchObject({ state: "completed", message: "reviewed the diff by hand" });
    expect(state.storeCalls.reports[0]).toMatchObject({
      state: "completed",
      message: "reviewed the diff by hand",
    });
  });

  it("ignores a report addressed by another child key instead of adopting it", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [TIMEOUT_SNAPSHOT, idleSnapshot()],
        onWait: async (count, inbox) => {
          if (count === 2) await deliver(inbox, reportBody("completed", "real child done"));
        },
      },
    });
    await deliver(state.inbox, reportBody("completed", "stray child done"), {
      taskId: "co-agent-other",
    });

    const result = await run(state);
    expect(result.message).toBe("real child done");
    expect(state.storeCalls.reports).toEqual([
      expect.objectContaining({ state: "completed", message: "real child done" }),
    ]);
  });

  it("keeps a completed worker under on-success retention", async () => {
    const state = await scenario({ node: { workerRetention: "on-success" } });
    await deliver(state.inbox, reportBody("completed", "done"));

    await run(state);
    expect(state.calls.closes).toEqual([]);
    expect(state.storeCalls.closes).toEqual([]);
  });

  it("reads the durable settled state during every drain", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [TIMEOUT_SNAPSHOT],
        onWait: async (_count, inbox) => await deliver(inbox, reportBody("completed", "done")),
      },
    });
    let reads = 0;
    const find = state.store.findCoAgentAttempt;
    state.store.findCoAgentAttempt = (runId, nodeId) => {
      reads += 1;
      return find(runId, nodeId);
    };

    await run(state);
    // One recovery read of the run-level open rows plus at least one in-drain
    // durable read of the bound attempt.
    expect(state.storeCalls.openLookups).toEqual([RUN_ID]);
    expect(reads).toBeGreaterThanOrEqual(1);
  });
});

describe("runCoAgentNode wait failures and reminder gating", () => {
  it("fails the node when the wait itself errors", async () => {
    const state = await scenario({ scripted: { waitError: "backend unavailable" } });

    await expect(run(state)).rejects.toThrow(/could not be waited for: backend unavailable/);
    expect(state.storeCalls.closes).toEqual([
      { attemptId: ATTEMPT_ID, error: expect.stringMatching(/backend unavailable/) },
    ]);
  });

  it("reports an unknown backend fault when the wait carries no error text", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [{ kind: "fault", timedOut: true, interruptedByUser: false }],
      },
    });

    await expect(run(state)).rejects.toThrow(/failed in the backend: unknown backend fault/);
  });

  it("does not steer a worker whose agent status is still working", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [idleSnapshot({ agentStatus: "working" }), idleSnapshot()],
        onWait: async (count, inbox) => {
          if (count === 2) await deliver(inbox, reportBody("completed", "done"));
        },
      },
    });

    const result = await run(state);
    expect(result.state).toBe("completed");
    expect(state.calls.messages).toEqual([]);
    expect(state.storeCalls.reminders).toEqual([]);
  });

  it("suppresses the reminder when the signal aborts at the idle boundary", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [idleSnapshot()],
        onWait: () => state.controller.abort(new CancelledError("run cancelled")),
      },
    });

    await expect(run(state)).rejects.toBeInstanceOf(CancelledError);
    expect(state.calls.messages).toEqual([]);
    expect(state.storeCalls.reminders).toEqual([]);
  });
});

/** Backend terminal as `getTerminal`/`listChildren` would report it. */
function terminalInfo(address: string, state: string, name: string = CHILD_KEY): TerminalInfo {
  return { address, name, state };
}

describe("runCoAgentNode settled attempt rows", () => {
  it("replays a closed row's accepted report instead of spawning a duplicate", async () => {
    const closed = attemptRecord(
      { attemptId: ATTEMPT_ID, terminalName: CHILD_KEY },
      {
        launchStatus: "closed",
        backendId: "be-0",
        inboxKey: CHILD_KEY,
        report: {
          attemptId: ATTEMPT_ID,
          reportId: "report-1",
          state: "completed",
          message: "reported before the runner stopped",
          data: { ok: 1 },
          recordedAt: 1,
        },
      },
    );
    const state = await scenario({
      node: { reportSchema: { type: "object" } },
      existing: closed,
      open: [],
    });

    const result = await run(state);

    expect(result.state).toBe("completed");
    expect(result.message).toBe("reported before the runner stopped");
    expect(result.data).toEqual({ ok: 1 });
    // The report is the answer: no second worker, no launch, no adoption write.
    expect(state.calls.spawns).toEqual([]);
    expect(state.storeCalls.begin).toEqual([]);
    expect(state.storeCalls.adopted).toEqual([]);
  });

  it("blocks instead of relaunching a closed row without a report", async () => {
    const closed = attemptRecord(
      { attemptId: ATTEMPT_ID, terminalName: CHILD_KEY },
      { launchStatus: "closed", backendId: "be-0", inboxKey: CHILD_KEY },
    );
    const state = await scenario({
      node: { reportSchema: { type: "object" } },
      existing: closed,
      open: [],
    });

    const error = await rejection(run(state));

    expect(error.message).toMatch(/closed without an accepted report/);
    expect(error.message).toMatch(/fresh attempt id/);
    // Nothing was spawned and nothing was killed for a settled row.
    expect(state.calls.spawns).toEqual([]);
    expect(state.calls.closes).toEqual([]);
  });
});

describe("runCoAgentNode adoption", () => {
  it("adopts a live worker and keeps waiting instead of spawning or killing", async () => {
    const state = await scenario({
      existing: attemptRecord(
        { attemptId: ATTEMPT_ID, terminalName: CHILD_KEY },
        { launchStatus: "launched", backendId: "be-0", inboxKey: CHILD_KEY },
      ),
      scripted: {
        terminal: resultOk(terminalInfo("be-0", "live")),
        snapshots: [TIMEOUT_SNAPSHOT],
        onWait: async (_count, inbox) => {
          await inbox.send(RUN_KEY, {
            from: CHILD_KEY,
            fromKey: CHILD_KEY,
            type: "report",
            body: reportBody("completed", "adopted and finished"),
            taskId: CHILD_KEY,
          });
        },
      },
    });

    const result = await run(state);

    expect(result.state).toBe("completed");
    expect(result.worker).toEqual({ backendId: "be-0", terminalName: CHILD_KEY });
    expect(state.calls.spawns).toEqual([]);
    expect(state.storeCalls.begin).toEqual([]);
    expect(state.storeCalls.adopted).toEqual([
      { attemptId: ATTEMPT_ID, backendId: "be-0", terminalName: CHILD_KEY, inboxKey: CHILD_KEY },
    ]);
    expect(state.calls.terminalLookups).toEqual(["be-0"]);
    // Adoption never interrupts a live worker; the default retention then
    // closes it exactly like a spawned one.
    expect(state.calls.interrupts).toEqual(["be-0"]);
    expect(state.calls.closes).toEqual([{ backendId: "be-0", inboxKey: CHILD_KEY }]);
  });

  it("seeds the reminder budget from an adopted attempt row", async () => {
    const state = await scenario({
      existing: attemptRecord(
        { attemptId: ATTEMPT_ID, terminalName: CHILD_KEY },
        {
          launchStatus: "launched",
          backendId: "be-0",
          inboxKey: CHILD_KEY,
          reminderCount: 1,
        },
      ),
      scripted: {
        terminal: resultOk(terminalInfo("be-0", "live")),
        snapshots: [idleSnapshot(), idleSnapshot()],
        onWait: async (count, inbox) => {
          if (count === 2) await deliver(inbox, reportBody("completed", "done"));
        },
      },
    });

    const result = await run(state);

    expect(result.state).toBe("completed");
    expect(state.storeCalls.reminders).toHaveLength(1);
    expect(state.storeCalls.reminders[0]).toMatchObject({
      attemptId: ATTEMPT_ID,
      reminderNumber: 2,
    });
  });

  it("adopts a finished worker only to drain its report", async () => {
    const state = await scenario({
      existing: attemptRecord(
        { attemptId: ATTEMPT_ID, terminalName: CHILD_KEY },
        { launchStatus: "launched", backendId: "be-0", inboxKey: CHILD_KEY },
      ),
      scripted: { terminal: resultOk(terminalInfo("be-0", "finished")) },
    });
    await deliver(state.inbox, reportBody("completed", "reported before exit"));

    const result = await run(state);

    expect(result).toMatchObject({ state: "completed", message: "reported before exit" });
    // A finished worker is never waited for or steered.
    expect(state.calls.waits).toEqual([]);
    expect(state.calls.messages).toEqual([]);
    expect(state.storeCalls.reminders).toEqual([]);
    expect(state.calls.spawns).toEqual([]);
  });

  it("fails with the terminal state when a finished worker left no report", async () => {
    const state = await scenario({
      existing: attemptRecord(
        { attemptId: ATTEMPT_ID, terminalName: CHILD_KEY },
        { launchStatus: "launched", backendId: "be-0", inboxKey: CHILD_KEY },
      ),
      scripted: { terminal: resultOk(terminalInfo("be-0", "finished")) },
    });

    const error = await rejection(run(state));

    expect(error.message).toMatch(/adopted in terminal state finished/);
    expect(error.message).toContain(CHILD_KEY);
    expect(state.calls.spawns).toEqual([]);
    // Retention still applies to the adopted worker: the attempt closes.
    expect(state.storeCalls.closes).toEqual([
      { attemptId: ATTEMPT_ID, error: expect.stringMatching(/adopted in terminal state finished/) },
    ]);
  });

  it("adopts the single terminal that carries the attempt hash", async () => {
    const hash = coAgentSpawnHash({ runId: RUN_ID, nodeId: NODE_ID, attemptId: ATTEMPT_ID });
    const state = await scenario({
      existing: attemptRecord(
        { attemptId: ATTEMPT_ID, terminalName: `${hash}-review` },
        { launchStatus: "launching" },
      ),
      scripted: {
        children: [
          terminalInfo("be-7", "live", `co-agent-${hash}-review`),
          terminalInfo("be-8", "live", "co-agent-otherhash-other"),
        ],
      },
    });
    await deliver(state.inbox, reportBody("completed", "adopted by hash"), {
      taskId: `co-agent-${hash}-review`.slice(0, 32),
    });

    const result = await run(state);

    expect(result.state).toBe("completed");
    expect(state.calls.spawns).toEqual([]);
    expect(state.storeCalls.adopted).toEqual([
      {
        attemptId: ATTEMPT_ID,
        backendId: "be-7",
        terminalName: `co-agent-${hash}-review`,
        inboxKey: `co-agent-${hash}-review`.slice(0, 32),
      },
    ]);
  });

  it("marks two matching terminals ambiguous, keeps the row, and names both", async () => {
    const hash = coAgentSpawnHash({ runId: RUN_ID, nodeId: NODE_ID, attemptId: ATTEMPT_ID });
    const state = await scenario({
      existing: attemptRecord(
        { attemptId: ATTEMPT_ID, terminalName: `${hash}-review` },
        { launchStatus: "launching" },
      ),
      scripted: {
        children: [
          terminalInfo("be-7", "live", `co-agent-${hash}-a`),
          terminalInfo("be-9", "finished", `co-agent-${hash}-b`),
        ],
      },
    });

    const error = await rejection(run(state));

    expect(error.message).toMatch(/matches 2 backend terminals/);
    expect(error.message).toContain(`co-agent-${hash}-a`);
    expect(error.message).toContain(`co-agent-${hash}-b`);
    expect(error.message).toMatch(/Next step:/);
    expect(state.storeCalls.ambiguous).toEqual([
      { attemptId: ATTEMPT_ID, error: expect.stringMatching(/matches 2 backend terminals/) },
    ]);
    // The row stays open as evidence: it still points at the candidates.
    expect(state.storeCalls.closes).toEqual([]);
    expect(error.message).toMatch(/recorded as ambiguous/);
    // Never a blind kill of either candidate, and never a third worker.
    expect(state.calls.interrupts).toEqual([]);
    expect(state.calls.closes).toEqual([]);
    expect(state.calls.spawns).toEqual([]);
  });

  it("re-derives a resolver model for the relaunched attempt", async () => {
    let calls = 0;
    const state = await scenario({
      context: { input: { model: "deepseek/deepseek-v4-flash" } },
      existing: attemptRecord(
        { attemptId: ATTEMPT_ID, terminalName: CHILD_KEY },
        { launchStatus: "launched", backendId: "be-0", inboxKey: CHILD_KEY },
      ),
      node: {
        recovery: "idempotent",
        model: (context) => {
          calls += 1;
          return (context.input as { model: string }).model;
        },
      },
      scripted: { terminal: resultErr("unknown terminal: be-0") },
    });
    await deliver(state.inbox, reportBody("completed", "relaunched and done"));

    const result = await run(state);

    expect(result.state).toBe("completed");
    // One resolution per launch attempt, and the relaunched worker carries that
    // value: a relaunch must not drop a resolver model on the floor.
    expect(calls).toBe(1);
    expect(state.calls.spawns.map((spawn) => spawn.model)).toEqual(["deepseek/deepseek-v4-flash"]);
  });

  it("relaunches one worker through an ambiguous row when the backend cannot answer", async () => {
    const state = await scenario({
      existing: attemptRecord(
        { attemptId: ATTEMPT_ID, terminalName: CHILD_KEY },
        { launchStatus: "launched", backendId: "be-0", inboxKey: CHILD_KEY },
      ),
      node: { recovery: "idempotent" },
      scripted: { terminal: resultErr("unknown terminal: be-0") },
    });
    await deliver(state.inbox, reportBody("completed", "relaunched and done"));

    const result = await run(state);

    expect(result.state).toBe("completed");
    // `idempotent` is the explicit relaunch policy: the row is marked ambiguous
    // and reused, never closed on an unproven absence (HCO-155).
    expect(state.storeCalls.ambiguous).toEqual([
      { attemptId: ATTEMPT_ID, error: expect.stringMatching(/does not know backend id be-0/) },
    ]);
    expect(state.storeCalls.closes).toEqual([{ attemptId: ATTEMPT_ID }]);
    expect(state.storeCalls.complete).toEqual([
      {
        attemptId: ATTEMPT_ID,
        backendId: "be-1",
        terminalName: CHILD_KEY,
        inboxKey: CHILD_KEY,
        relaunch: true,
      },
    ]);
    expect(state.storeCalls.begin).toEqual([]);
    expect(state.calls.spawns).toHaveLength(1);
  });

  it("blocks an unanswerable probe for the current attempt when recovery is manual", async () => {
    const state = await scenario({
      existing: attemptRecord(
        { attemptId: ATTEMPT_ID, terminalName: CHILD_KEY },
        { launchStatus: "launched", backendId: "be-0", inboxKey: CHILD_KEY },
      ),
      scripted: { terminal: resultErr("unknown terminal: be-0") },
    });

    const error = await rejection(run(state));

    expect(error.message).toMatch(/does not know backend id be-0/);
    expect(error.message).toContain("be-0");
    expect(state.calls.spawns).toEqual([]);
    // The row is not closed on a probe that cannot answer.
    expect(state.storeCalls.closes).toEqual([]);
  });

  it("searches the co-agent scope when the children scope answers empty", async () => {
    const hash = coAgentSpawnHash({ runId: RUN_ID, nodeId: NODE_ID, attemptId: ATTEMPT_ID });
    // A crash between the backend spawn and the spawn-record write leaves a live
    // worker with no child record: an empty children list must not mean "gone".
    const state = await scenario({
      existing: attemptRecord(
        { attemptId: ATTEMPT_ID, terminalName: `${hash}-review` },
        { launchStatus: "launching" },
      ),
      scripted: {
        children: [],
        terminals: [terminalInfo("be-7", "live", `co-agent-${hash}-review`)],
      },
    });
    await deliver(state.inbox, reportBody("completed", "adopted despite no spawn record"), {
      taskId: `co-agent-${hash}-review`.slice(0, 32),
    });

    const result = await run(state);

    expect(result.state).toBe("completed");
    expect(state.storeCalls.adopted).toEqual([
      {
        attemptId: ATTEMPT_ID,
        backendId: "be-7",
        terminalName: `co-agent-${hash}-review`,
        inboxKey: `co-agent-${hash}-review`.slice(0, 32),
      },
    ]);
    // Never a duplicate spawn beside the live orphan.
    expect(state.calls.spawns).toEqual([]);
  });

  it("merges both listing scopes and deduplicates the same terminal", async () => {
    const hash = coAgentSpawnHash({ runId: RUN_ID, nodeId: NODE_ID, attemptId: ATTEMPT_ID });
    const terminal = terminalInfo("be-7", "live", `co-agent-${hash}-review`);
    const state = await scenario({
      open: [
        attemptRecord(
          { attemptId: ATTEMPT_ID, terminalName: `${hash}-review` },
          { launchStatus: "launching" },
        ),
      ],
      scripted: { children: [terminal], terminals: [terminal] },
    });
    await deliver(state.inbox, reportBody("completed", "one terminal, two scopes"), {
      taskId: `co-agent-${hash}-review`.slice(0, 32),
    });

    await expect(run(state)).resolves.toMatchObject({ state: "completed" });
    expect(state.storeCalls.adopted).toHaveLength(1);
  });

  it("fails with an identity-rich blocker when both listing scopes fail", async () => {
    const hash = coAgentSpawnHash({ runId: RUN_ID, nodeId: NODE_ID, attemptId: ATTEMPT_ID });
    const state = await scenario({
      existing: attemptRecord(
        { attemptId: ATTEMPT_ID, terminalName: `${hash}-review` },
        { launchStatus: "launching" },
      ),
      scripted: {
        childrenError: "children scope requires a terminal identity",
        listError: "backend unavailable",
      },
    });

    const error = await rejection(run(state));

    // The blocker names everything, including both listing failures.
    expect(error.message).toContain(`node ${NODE_ID}`);
    expect(error.message).toContain(`run ${RUN_ID}`);
    expect(error.message).toContain(`attempt ${ATTEMPT_ID}`);
    expect(error.message).toContain(`${hash}-review`);
    expect(error.message).toMatch(/children scope requires a terminal identity/);
    expect(error.message).toMatch(/backend unavailable/);
    // The failure is durable: ambiguous evidence and an open row, because an
    // unreadable backend never proves the worker gone (HCO-155).
    expect(state.storeCalls.ambiguous).toEqual([
      { attemptId: ATTEMPT_ID, error: expect.stringMatching(/could not list backend terminals/) },
    ]);
    expect(state.storeCalls.closes).toEqual([]);
    expect(state.store.findCoAgentAttempt(RUN_ID, NODE_ID)).toBeDefined();
    expect(state.calls.spawns).toEqual([]);
  });

  it("treats an unknown terminal state as unproven, not as ambiguity", async () => {
    // `starting` and `restarting` are not proof that the worker is gone, so the
    // row stays open and no second worker is ever spawned beside it.
    for (const state of ["starting", "restarting"]) {
      const manual = await scenario({
        existing: attemptRecord(
          { attemptId: ATTEMPT_ID, terminalName: CHILD_KEY },
          { launchStatus: "launched", backendId: "be-0", inboxKey: CHILD_KEY },
        ),
        scripted: { terminal: resultOk(terminalInfo("be-0", state)) },
      });
      const error = await rejection(run(manual));
      expect(error.message, state).toMatch(new RegExp(`reports state ${state}`));
      expect(error.message, state).toMatch(
        /stops without adopting, relaunching, or closing anything/,
      );
      expect(manual.storeCalls.ambiguous, state).toEqual([]);
      expect(manual.storeCalls.closes, state).toEqual([]);
      expect(manual.calls.spawns, state).toEqual([]);

      const idempotent = await scenario({
        existing: attemptRecord(
          { attemptId: ATTEMPT_ID, terminalName: CHILD_KEY },
          { launchStatus: "launched", backendId: "be-0", inboxKey: CHILD_KEY },
        ),
        node: { recovery: "idempotent" },
        scripted: { terminal: resultOk(terminalInfo("be-0", state)) },
      });
      await expect(run(idempotent), state).rejects.toThrow(
        /stops without adopting, relaunching, or closing anything/,
      );
      expect(idempotent.storeCalls.closes, state).toEqual([]);
      expect(idempotent.calls.spawns, state).toEqual([]);
    }
  });

  it("falls back to the co-agent terminal scope when children cannot be listed", async () => {
    const hash = coAgentSpawnHash({ runId: RUN_ID, nodeId: NODE_ID, attemptId: ATTEMPT_ID });
    const state = await scenario({
      existing: attemptRecord(
        { attemptId: ATTEMPT_ID, terminalName: `${hash}-review` },
        { launchStatus: "launching" },
      ),
      scripted: {
        childrenError: "children scope requires a terminal identity",
        terminals: [terminalInfo("be-7", "live", `co-agent-${hash}-review`)],
      },
    });
    await deliver(state.inbox, reportBody("completed", "adopted from fallback"), {
      taskId: `co-agent-${hash}-review`.slice(0, 32),
    });

    await expect(run(state)).resolves.toMatchObject({ state: "completed" });
    expect(state.storeCalls.adopted).toHaveLength(1);
  });

  it("reuses an accepted report instead of spawning again", async () => {
    const state = await scenario({
      node: { reportSchema: { type: "object" } },
      existing: attemptRecord(
        { attemptId: ATTEMPT_ID, terminalName: CHILD_KEY },
        {
          launchStatus: "launched",
          backendId: "be-0",
          inboxKey: CHILD_KEY,
          report: {
            attemptId: ATTEMPT_ID,
            reportId: "report-1",
            state: "completed",
            message: "already accepted",
            data: { verdict: "ok" },
            recordedAt: 0,
          },
        },
      ),
    });

    const result = await run(state);

    expect(result).toMatchObject({
      state: "completed",
      message: "already accepted",
      data: { verdict: "ok" },
      worker: { backendId: "be-0", terminalName: CHILD_KEY },
    });
    expect(state.calls.spawns).toEqual([]);
    expect(state.storeCalls.reports).toEqual([]);
    expect(state.calls.closes).toHaveLength(1);
  });

  it("reports a retained adopted worker instead of closing it", async () => {
    const state = await scenario({
      existing: attemptRecord(
        { attemptId: ATTEMPT_ID, terminalName: CHILD_KEY },
        { launchStatus: "launched", backendId: "be-0", inboxKey: CHILD_KEY },
      ),
      node: { workerRetention: "always" },
      scripted: { terminal: resultOk(terminalInfo("be-0", "live")) },
    });
    await deliver(state.inbox, reportBody("completed", "kept for inspection"));

    await run(state);

    expect(state.calls.interrupts).toEqual([]);
    expect(state.calls.closes).toEqual([]);
    expect(state.storeCalls.closes).toEqual([]);
  });

  it("propagates a lost claim during adoption without touching the worker", async () => {
    const state = await scenario({
      existing: attemptRecord(
        { attemptId: ATTEMPT_ID, terminalName: CHILD_KEY },
        { launchStatus: "launched", backendId: "be-0", inboxKey: CHILD_KEY },
      ),
      scripted: { terminal: resultOk(terminalInfo("be-0", "live")) },
      adoptThrow: new ClaimLostError(RUN_ID),
    });

    await expect(run(state)).rejects.toBeInstanceOf(ClaimLostError);
    expect(state.calls.interrupts).toEqual([]);
    expect(state.calls.closes).toEqual([]);
    expect(state.storeCalls.closes).toEqual([]);
  });

  it("propagates a lost claim while recording ambiguity", async () => {
    const hash = coAgentSpawnHash({ runId: RUN_ID, nodeId: NODE_ID, attemptId: ATTEMPT_ID });
    const state = await scenario({
      existing: attemptRecord(
        { attemptId: ATTEMPT_ID, terminalName: `${hash}-review` },
        { launchStatus: "launching" },
      ),
      scripted: {
        children: [
          terminalInfo("be-7", "live", `co-agent-${hash}-a`),
          terminalInfo("be-9", "live", `co-agent-${hash}-b`),
        ],
      },
      ambiguousThrow: new ClaimLostError(RUN_ID),
    });

    await expect(run(state)).rejects.toBeInstanceOf(ClaimLostError);
    expect(state.storeCalls.closes).toEqual([]);
  });
});

describe("runCoAgentNode drain diagnostics", () => {
  it("records stale and malformed inbox messages as a durable update", async () => {
    const state = await scenario({
      scripted: {
        snapshots: [TIMEOUT_SNAPSHOT],
        onWait: async (_count, inbox) => {
          await inbox.send(RUN_KEY, {
            from: "co-agent-stranger",
            fromKey: "co-agent-stranger",
            type: "report",
            body: reportBody("completed", "not mine"),
            taskId: "co-agent-stranger",
          });
          await inbox.send(RUN_KEY, {
            from: CHILD_KEY,
            fromKey: CHILD_KEY,
            type: "steer",
            body: reportBody("unknown-state", "nonsense"),
            taskId: CHILD_KEY,
          });
          await inbox.send(RUN_KEY, {
            from: CHILD_KEY,
            fromKey: CHILD_KEY,
            type: "report",
            body: reportBody("completed", "real report"),
            taskId: CHILD_KEY,
          });
        },
      },
    });

    const result = await run(state);

    expect(result.message).toBe("real report");
    const diagnostics = state.updates.filter(
      (entry) => entry.update.type === CO_AGENT_DRAIN_UPDATE_TYPE,
    );
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.update.key).toBe("co-agent:drain:review");
    const data = diagnostics[0]?.update.data as Record<string, unknown>;
    expect(data).toMatchObject({
      schema: CO_AGENT_DRAIN_SCHEMA,
      received: 3,
      omitted: { stale: 0, malformed: 0, duplicates: 0 },
    });
    expect(data.stale).toEqual([
      expect.objectContaining({ reason: "unknown-child", taskId: "co-agent-stranger" }),
    ]);
    expect(data.malformed).toEqual([expect.objectContaining({ reason: "unknown-state" })]);
  });

  it("summarises a clean drain as no diagnostic update", () => {
    expect(
      coAgentDrainDiagnostics({
        received: 1,
        acked: ["m1"],
        stale: [],
        malformed: [],
        progress: [],
        terminals: [],
        identities: [],
        rejected: [],
        duplicates: [],
      }),
    ).toBeUndefined();
  });

  it("records identical diagnostics once instead of every wait slice", async () => {
    const state = await scenario({
      node: { onMissingReport: "fail" },
      scripted: {
        // A failing ack redelivers the same leased message every drain, so the
        // same stale id and the same ack error would republish each slice.
        ackError: "lease store unavailable",
        snapshots: [TIMEOUT_SNAPSHOT, TIMEOUT_SNAPSHOT, idleSnapshot()],
      },
    });
    await deliver(state.inbox, reportBody("completed", "not mine"), {
      taskId: "co-agent-stranger",
    });

    await expect(run(state)).rejects.toThrow(/stopped without a final report/);

    const diagnostics = state.updates.filter(
      (entry) => entry.update.type === CO_AGENT_DRAIN_UPDATE_TYPE,
    );
    // Three drains: the first leases the stale message, and the lease keeps it
    // from redelivering for the rest of the run. Drains two and three produce
    // the same payload, and only the first of those is recorded.
    expect(state.calls.waits).toHaveLength(3);
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics[0]?.update.data).toMatchObject({
      received: 1,
      ackError: "lease store unavailable",
      stale: [expect.objectContaining({ reason: "unknown-child" })],
    });
    expect(diagnostics[1]?.update.data).toMatchObject({
      received: 0,
      ackError: "lease store unavailable",
      stale: [],
    });
    // No two recorded payloads are identical: identical facts are published once.
    const fingerprints = diagnostics.map((entry) => JSON.stringify(entry.update.data));
    expect(new Set(fingerprints).size).toBe(fingerprints.length);
  });

  it("truncates an oversized ack error instead of returning an invalid payload", () => {
    const data = coAgentDrainDiagnostics({
      received: 0,
      acked: [],
      stale: [],
      malformed: [],
      progress: [],
      terminals: [],
      identities: [],
      rejected: [],
      duplicates: [],
      ackError: "x".repeat(200_000),
    });

    expect(data).toMatchObject({ schema: CO_AGENT_DRAIN_SCHEMA, ackErrorTruncated: true });
    expect(Buffer.byteLength(JSON.stringify(data), "utf8")).toBeLessThanOrEqual(64 * 1024);
  });

  it("keeps the complete counts while trimming oversized diagnostic lists", () => {
    const many = Array.from({ length: 4_000 }, (_value, index) => ({
      messageId: `message-${String(index).padStart(6, "0")}-${"x".repeat(20)}`,
      reason: "unknown-child" as const,
      taskId: CHILD_KEY,
    }));
    const data = coAgentDrainDiagnostics({
      received: many.length,
      acked: [],
      stale: many,
      malformed: [],
      progress: [],
      terminals: [],
      identities: [],
      rejected: [],
      duplicates: [],
      ackError: "ack failed",
    });

    expect(data).not.toBeUndefined();
    expect(Buffer.byteLength(JSON.stringify(data), "utf8")).toBeLessThanOrEqual(64 * 1024);
    const omitted = data?.omitted as { stale: number };
    const kept = (data?.stale as unknown[] | undefined) ?? [];
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.length + omitted.stale).toBe(many.length);
    expect(data?.ackError).toBe("ack failed");
  });
});

describe("finalizeCoAgentRun", () => {
  /** Cleanup payload identity: `node:attempt:terminal:backend`. */
  function label(
    attemptId = ATTEMPT_ID,
    backendId: string | null = "be-1",
    terminalName = CHILD_KEY,
  ): string {
    return `${NODE_ID}:${attemptId}:${terminalName}${backendId === null ? "" : `:${backendId}`}`;
  }

  /** One open row that records its worker, as a launched attempt does. */
  function launchedRow(overrides: Partial<CoAgentAttemptRecord> = {}): CoAgentAttemptRecord {
    return attemptRecord(
      { attemptId: ATTEMPT_ID, terminalName: CHILD_KEY },
      { launchStatus: "launched", backendId: "be-1", inboxKey: CHILD_KEY, ...overrides },
    );
  }

  it("closes the live worker of a terminal run, then its row and inbox", async () => {
    const state = await scenario({
      scripted: { terminal: resultOk(terminalInfo("be-1", "live")) },
      open: [launchedRow()],
    });
    await state.inbox.ensureInbox(RUN_KEY);

    const cleanup = await finalizeCoAgentRun({
      client: state.client,
      store: state.store,
      runId: RUN_ID,
    });

    expect(cleanup).toEqual({
      schema: CO_AGENT_RUN_CLEANUP_SCHEMA,
      purged: true,
      closed: [label()],
      retained: [],
    });
    // Interrupt first, then close through the transport client, with the row's
    // own inbox key. No backend command is ever run.
    expect(state.calls.interrupts).toEqual(["be-1"]);
    expect(state.calls.closes).toEqual([{ backendId: "be-1", inboxKey: CHILD_KEY }]);
    // The durable row closes only after the worker did.
    expect(state.storeCalls.closes).toEqual([{ attemptId: ATTEMPT_ID }]);
    expect(state.calls.purged).toEqual([RUN_KEY]);
    await expect(state.inbox.hasInbox(RUN_KEY)).resolves.toBe(false);
  });

  it("closes a finished worker idempotently before closing its row", async () => {
    const state = await scenario({
      scripted: { terminal: resultOk(terminalInfo("be-1", "finished")) },
      open: [launchedRow()],
    });
    await state.inbox.ensureInbox(RUN_KEY);

    const cleanup = await finalizeCoAgentRun({
      client: state.client,
      store: state.store,
      runId: RUN_ID,
    });

    // The close call decides, not the probe: closing an already finished worker
    // is a success in pi-co-agent, so the row may close without guessing.
    expect(cleanup).toEqual({
      schema: CO_AGENT_RUN_CLEANUP_SCHEMA,
      purged: true,
      closed: [label()],
      retained: [],
    });
    expect(state.calls.closes).toEqual([{ backendId: "be-1", inboxKey: CHILD_KEY }]);
    expect(state.storeCalls.closes).toEqual([{ attemptId: ATTEMPT_ID }]);
  });

  it("closes the worker when an unanswerable probe reports a typed error", async () => {
    const state = await scenario({
      scripted: { terminal: resultErr("hc get failed: connection refused") },
      open: [launchedRow()],
    });
    await state.inbox.ensureInbox(RUN_KEY);

    const cleanup = await finalizeCoAgentRun({
      client: state.client,
      store: state.store,
      runId: RUN_ID,
    });

    // A typed probe error is not proof the worker is gone. The close decides,
    // and a successful close (unknown terminal is a success) then closes the row.
    expect(state.calls.interrupts).toEqual(["be-1"]);
    expect(state.calls.closes).toEqual([{ backendId: "be-1", inboxKey: CHILD_KEY }]);
    expect(cleanup).toMatchObject({ purged: true, closed: [label()], retained: [] });
  });

  it("keeps the row and the inbox when an unanswerable probe meets a failed close", async () => {
    const state = await scenario({
      scripted: {
        terminal: resultErr("hc get failed: connection refused"),
        closeError: "kill refused: terminal is live",
      },
      open: [launchedRow()],
    });
    await state.inbox.ensureInbox(RUN_KEY);

    const cleanup = await finalizeCoAgentRun({
      client: state.client,
      store: state.store,
      runId: RUN_ID,
    });

    expect(cleanup.purged).toBe(false);
    expect(cleanup.closed).toEqual([]);
    expect(cleanup.retained).toEqual([label()]);
    expect(cleanup.error).toMatch(/was not closed at terminal run cleanup: kill refused/);
    expect(state.storeCalls.closes).toEqual([]);
    expect(state.calls.purged).toEqual([]);
    await expect(state.inbox.hasInbox(RUN_KEY)).resolves.toBe(true);
  });

  it("closes a recorded worker that is still starting", async () => {
    const state = await scenario({
      scripted: { terminal: resultOk(terminalInfo("be-1", "starting")) },
      open: [launchedRow()],
    });
    await state.inbox.ensureInbox(RUN_KEY);

    const cleanup = await finalizeCoAgentRun({
      client: state.client,
      store: state.store,
      runId: RUN_ID,
    });

    // `starting` is not `live`, and it is not proof of absence either.
    expect(state.calls.closes).toEqual([{ backendId: "be-1", inboxKey: CHILD_KEY }]);
    expect(cleanup).toMatchObject({ purged: true, closed: [label()], retained: [] });
  });

  it("closes a live worker an identity-less row owns, found by the attempt hash", async () => {
    const hash = coAgentSpawnHash({ runId: RUN_ID, nodeId: NODE_ID, attemptId: ATTEMPT_ID });
    const terminalName = `co-agent-${hash}-review`;
    const state = await scenario({
      scripted: { children: [terminalInfo("be-7", "live", terminalName)] },
      open: [
        attemptRecord(
          { attemptId: ATTEMPT_ID, terminalName: `${hash}-review` },
          { launchStatus: "launching" },
        ),
      ],
    });
    await state.inbox.ensureInbox(RUN_KEY);

    const cleanup = await finalizeCoAgentRun({
      client: state.client,
      store: state.store,
      runId: RUN_ID,
    });

    expect(cleanup.purged).toBe(true);
    expect(cleanup.retained).toEqual([]);
    expect(state.calls.interrupts).toEqual(["be-7"]);
    // The inbox key comes from the terminal the worker actually reports under,
    // because the row never recorded one.
    expect(state.calls.closes).toEqual([{ backendId: "be-7", inboxKey: terminalName }]);
    expect(state.storeCalls.closes).toEqual([{ attemptId: ATTEMPT_ID }]);
  });

  it("closes an identity-less row's starting worker instead of purging around it", async () => {
    const hash = coAgentSpawnHash({ runId: RUN_ID, nodeId: NODE_ID, attemptId: ATTEMPT_ID });
    const terminalName = `co-agent-${hash}-review`;
    const state = await scenario({
      scripted: { children: [terminalInfo("be-9", "starting", terminalName)] },
      open: [
        attemptRecord(
          { attemptId: ATTEMPT_ID, terminalName: `${hash}-review` },
          { launchStatus: "launching" },
        ),
      ],
    });
    await state.inbox.ensureInbox(RUN_KEY);

    const cleanup = await finalizeCoAgentRun({
      client: state.client,
      store: state.store,
      runId: RUN_ID,
    });

    // `starting` is not proof of absence: the worker is closed before the row
    // closes and the inbox purges, so no live worker can outlive the run.
    expect(state.calls.interrupts).toEqual(["be-9"]);
    expect(state.calls.closes).toEqual([{ backendId: "be-9", inboxKey: terminalName }]);
    expect(state.storeCalls.closes).toEqual([{ attemptId: ATTEMPT_ID }]);
    expect(cleanup).toMatchObject({ purged: true, retained: [] });
  });

  it("closes two open rows that name one worker only once", async () => {
    const otherAttempt = "attempt-2";
    const state = await scenario({
      scripted: {
        terminal: (backendId: string) => resultOk(terminalInfo(backendId, "live")),
      },
      open: [launchedRow({ attemptId: otherAttempt, launchStatus: "adopted" }), launchedRow()],
    });
    await state.inbox.ensureInbox(RUN_KEY);

    const cleanup = await finalizeCoAgentRun({
      client: state.client,
      store: state.store,
      runId: RUN_ID,
    });

    expect(cleanup.purged).toBe(true);
    expect(cleanup.retained).toEqual([]);
    expect(state.calls.closes).toEqual([{ backendId: "be-1", inboxKey: CHILD_KEY }]);
    expect(state.calls.interrupts).toEqual(["be-1"]);
    expect(state.storeCalls.closes.map((call) => call.attemptId)).toEqual(
      expect.arrayContaining([ATTEMPT_ID, otherAttempt]),
    );
  });

  it("closes a live candidate named by both a recorded and an identity-less row once", async () => {
    const hash = coAgentSpawnHash({ runId: RUN_ID, nodeId: NODE_ID, attemptId: ATTEMPT_ID });
    const terminalName = `co-agent-${hash}-review`;
    const state = await scenario({
      scripted: {
        terminal: resultOk(terminalInfo("be-1", "live", terminalName)),
        children: [terminalInfo("be-1", "live", terminalName)],
      },
      open: [
        launchedRow({ attemptId: "attempt-2", terminalName }),
        attemptRecord({ attemptId: ATTEMPT_ID, terminalName }, { launchStatus: "ambiguous" }),
      ],
    });
    await state.inbox.ensureInbox(RUN_KEY);

    const cleanup = await finalizeCoAgentRun({
      client: state.client,
      store: state.store,
      runId: RUN_ID,
    });

    expect(cleanup.purged).toBe(true);
    expect(state.calls.closes).toHaveLength(1);
    expect(state.calls.interrupts).toEqual(["be-1"]);
    expect(state.storeCalls.closes).toHaveLength(2);
  });

  it("keeps the row and the inbox and names the reason when the worker cannot be closed", async () => {
    const state = await scenario({
      scripted: {
        terminal: resultOk(terminalInfo("be-1", "live")),
        closeError: (backendId: string) =>
          backendId === "be-1" ? "backend refused the close" : undefined,
      },
      open: [launchedRow()],
    });
    await state.inbox.ensureInbox(RUN_KEY);

    const cleanup = await finalizeCoAgentRun({
      client: state.client,
      store: state.store,
      runId: RUN_ID,
    });

    expect(cleanup.purged).toBe(false);
    expect(cleanup.closed).toEqual([]);
    expect(cleanup.retained).toEqual([label()]);
    expect(cleanup.error).toMatch(/was not closed at terminal run cleanup: backend refused/);
    // Never claim a close that did not happen.
    expect(state.storeCalls.closes).toEqual([]);
    expect(state.calls.purged).toEqual([]);
    await expect(state.inbox.hasInbox(RUN_KEY)).resolves.toBe(true);
  });

  it("keeps the row open when the worker closed but its durable row did not", async () => {
    const state = await scenario({
      scripted: { terminal: resultOk(terminalInfo("be-1", "live")) },
      open: [launchedRow()],
      closeError: "database is locked",
    });
    await state.inbox.ensureInbox(RUN_KEY);

    const cleanup = await finalizeCoAgentRun({
      client: state.client,
      store: state.store,
      runId: RUN_ID,
    });

    expect(cleanup.purged).toBe(false);
    expect(cleanup.closed).toEqual([]);
    expect(cleanup.retained).toEqual([label()]);
    expect(cleanup.error).toMatch(/worker .* was closed but its row could not be closed/);
    expect(state.calls.closes).toEqual([{ backendId: "be-1", inboxKey: CHILD_KEY }]);
    await expect(state.inbox.hasInbox(RUN_KEY)).resolves.toBe(true);
  });

  it("changes nothing on a second pass", async () => {
    const state = await scenario({
      scripted: { terminal: resultOk(terminalInfo("be-1", "live")) },
      open: [launchedRow()],
    });
    await state.inbox.ensureInbox(RUN_KEY);
    const first = await finalizeCoAgentRun({
      client: state.client,
      store: state.store,
      runId: RUN_ID,
    });

    const second = await finalizeCoAgentRun({
      client: state.client,
      store: state.store,
      runId: RUN_ID,
    });

    expect(first.closed).toEqual([label()]);
    expect(second).toEqual({
      schema: CO_AGENT_RUN_CLEANUP_SCHEMA,
      purged: true,
      closed: [],
      retained: [],
    });
    // One interrupt/close for the worker, and one durable row close.
    expect(state.calls.interrupts).toEqual(["be-1"]);
    expect(state.calls.closes).toHaveLength(1);
    expect(state.storeCalls.closes).toHaveLength(1);
  });

  it("purges the run inbox when no retained worker can report", async () => {
    const state = await scenario({ open: [] });
    await state.inbox.ensureInbox(RUN_KEY);

    const cleanup = await finalizeCoAgentRun({
      client: state.client,
      store: state.store,
      runId: RUN_ID,
    });

    expect(cleanup).toEqual({
      schema: CO_AGENT_RUN_CLEANUP_SCHEMA,
      purged: true,
      closed: [],
      retained: [],
    });
    expect(state.calls.purged).toEqual([RUN_KEY]);
    await expect(state.inbox.hasInbox(RUN_KEY)).resolves.toBe(false);
  });

  it("purges when an identity-less open row has no live hash candidate", async () => {
    const hash = coAgentSpawnHash({ runId: RUN_ID, nodeId: NODE_ID, attemptId: ATTEMPT_ID });
    const state = await scenario({
      scripted: { children: [terminalInfo("be-7", "finished", `co-agent-${hash}-review`)] },
      open: [
        attemptRecord(
          { attemptId: ATTEMPT_ID, terminalName: `${hash}-review` },
          { launchStatus: "launching" },
        ),
      ],
    });
    await state.inbox.ensureInbox(RUN_KEY);

    const cleanup = await finalizeCoAgentRun({
      client: state.client,
      store: state.store,
      runId: RUN_ID,
    });

    expect(cleanup).toEqual({
      schema: CO_AGENT_RUN_CLEANUP_SCHEMA,
      purged: true,
      closed: [label(ATTEMPT_ID, null, `${hash}-review`)],
      retained: [],
    });
  });

  it("keeps the inbox and records the reason when a probe cannot answer", async () => {
    const hash = coAgentSpawnHash({ runId: RUN_ID, nodeId: NODE_ID, attemptId: ATTEMPT_ID });
    const state = await scenario({
      scripted: {
        childrenError: "children scope failed",
        listError: "co-agent scope failed",
      },
      open: [
        attemptRecord(
          { attemptId: ATTEMPT_ID, terminalName: `${hash}-review` },
          { launchStatus: "launching" },
        ),
      ],
    });
    await state.inbox.ensureInbox(RUN_KEY);

    const cleanup = await finalizeCoAgentRun({
      client: state.client,
      store: state.store,
      runId: RUN_ID,
    });

    expect(cleanup.purged).toBe(false);
    expect(cleanup.retained).toEqual([label(ATTEMPT_ID, null, `${hash}-review`)]);
    expect(cleanup.error).toMatch(/probe failed/);
    expect(state.calls.closes).toEqual([]);
    await expect(state.inbox.hasInbox(RUN_KEY)).resolves.toBe(true);
  });

  it("closes a recorded worker when the probe throws, using the durable identity", async () => {
    const state = await scenario({
      scripted: {
        terminal: () => {
          throw new Error("backend socket closed");
        },
      },
      open: [launchedRow()],
    });
    await state.inbox.ensureInbox(RUN_KEY);

    const cleanup = await finalizeCoAgentRun({
      client: state.client,
      store: state.store,
      runId: RUN_ID,
    });

    // A throwing probe only costs the terminal name: the row's own name and
    // inbox key are enough for the close to decide.
    expect(state.calls.closes).toEqual([{ backendId: "be-1", inboxKey: CHILD_KEY }]);
    expect(cleanup).toMatchObject({ purged: true, closed: [label()], retained: [] });
  });

  it("reports a purge failure instead of throwing", async () => {
    const state = await scenario({ open: [], scripted: { purgeError: "store unavailable" } });

    const cleanup = await finalizeCoAgentRun({
      client: state.client,
      store: state.store,
      runId: RUN_ID,
    });

    expect(cleanup.purged).toBe(false);
    expect(cleanup.error).toMatch(/purge failed: store unavailable/);
  });

  it("keeps every mailbox when the attempt lookup fails", async () => {
    const state = await scenario();
    state.store.findOpenCoAgentAttempts = () => {
      throw new Error("database is locked");
    };

    const cleanup = await finalizeCoAgentRun({
      client: state.client,
      store: state.store,
      runId: RUN_ID,
    });

    expect(cleanup).toEqual({
      schema: CO_AGENT_RUN_CLEANUP_SCHEMA,
      purged: false,
      closed: [],
      retained: [],
      error: "co-agent attempt lookup failed: database is locked",
    });
    expect(state.calls.purged).toEqual([]);
  });
});
