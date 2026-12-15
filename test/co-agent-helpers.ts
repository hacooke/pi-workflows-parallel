import fs from "node:fs/promises";
import path from "node:path";
import { InboxStore } from "@hacooke/pi-co-agent";
import type {
  CoAgentBackend,
  CoAgentHandle,
  CoAgentResult,
  CoAgentWaitOutcome,
  CoAgentWaitResult,
  SpawnCoAgentParams,
  SpawnParams,
  TerminalInfo,
  WaitSnapshot,
} from "@hacooke/pi-co-agent";
import {
  CO_AGENT_CAPTURE_SPOOL_SCHEMA,
  encodeCoAgentCaptureBatch,
} from "../src/workflows/co-agent/capture.js";
import type { CoAgentClient } from "../src/workflows/co-agent/client.js";
import {
  CO_AGENT_SESSION_DIR_ENV,
  CO_AGENT_SESSION_SPOOL_ENV,
  coAgentCaptureSpoolPath,
  coAgentSessionIdentityBody,
} from "../src/workflows/co-agent/session.js";
import { CO_AGENT_REPORT_SCHEMA } from "../src/workflows/types.js";
import { makeTempDir } from "./helpers.js";

/** `CoAgentResult` success value for test fakes. */
export function resultOk<T>(value: T): CoAgentResult<T> {
  return { ok: true, value };
}

/** `CoAgentResult` failure value for test fakes. */
export function resultErr(error: string): CoAgentResult<never> {
  return { ok: false, error };
}

/** One `spawn` call as the backend observed it. */
export type FakeSpawn = { params: SpawnParams; harness: string[] };

/** One `waitFor` call as the backend observed it. */
export type FakeWait = { backendId: string; timeoutMs?: number; signal?: AbortSignal };

/** Recording fake backend: no subprocess, no terminal, deterministic results. */
export type FakeBackend = CoAgentBackend & {
  readonly spawns: FakeSpawn[];
  readonly waits: FakeWait[];
  readonly sentPrompts: Array<{ backendId: string; prompt: string }>;
  readonly interrupts: string[];
  readonly kills: string[];
};

export type FakeBackendOptions = {
  /** Outcome the fake backend reports from `waitFor`. Default `completed`. */
  waitOutcome?: CoAgentWaitOutcome;
  waitError?: string;
  /** Terminals returned by `listTerminals` before any spawn. */
  terminals?: TerminalInfo[];
  /** Override the terminal name derived from a spawn's logical name. */
  terminalName?: (name: string) => string;
  /** Fail every spawn with this error instead of returning a handle. */
  spawnError?: string;
};

/** Build a fake `CoAgentBackend` with call recording. */
export function createFakeBackend(options: FakeBackendOptions = {}): FakeBackend {
  const spawns: FakeSpawn[] = [];
  const waits: FakeWait[] = [];
  const sentPrompts: Array<{ backendId: string; prompt: string }> = [];
  const interrupts: string[] = [];
  const kills: string[] = [];
  const terminals = new Map<string, TerminalInfo>();
  for (const terminal of options.terminals ?? []) terminals.set(terminal.address, terminal);

  const nameOf = (name: string): string =>
    options.terminalName ? options.terminalName(name) : `co-agent-${name}`.slice(0, 32);

  return {
    kind: "herdr",
    spawns,
    waits,
    sentPrompts,
    interrupts,
    kills,
    getSelfTerminalId: () => undefined,
    spawn: async (params, harness) => {
      spawns.push({ params, harness });
      if (options.spawnError !== undefined) return resultErr(options.spawnError);
      const backendId = `be-${spawns.length}`;
      const terminalName = nameOf(params.name);
      terminals.set(backendId, {
        address: backendId,
        name: terminalName,
        state: "live",
        agentStatus: "working",
      });
      return resultOk<CoAgentHandle>({ backendId, terminalName, status: "running" });
    },
    sendPrompt: async (handle, prompt) => {
      sentPrompts.push({ backendId: handle.backendId, prompt });
      return resultOk(undefined);
    },
    read: async () => resultOk("terminal output"),
    getIdentity: async (handle) => resultOk<CoAgentHandle>({ ...handle, status: "running" }),
    getTerminal: async (handle) => {
      const terminal = terminals.get(handle.backendId);
      return terminal === undefined
        ? resultErr(`unknown terminal: ${handle.backendId}`)
        : resultOk(terminal);
    },
    waitFor: async (handle, waitOptions) => {
      waits.push({
        backendId: handle.backendId,
        ...(waitOptions?.timeoutMs === undefined ? {} : { timeoutMs: waitOptions.timeoutMs }),
        ...(waitOptions?.signal === undefined ? {} : { signal: waitOptions.signal }),
      });
      const result: CoAgentWaitResult = {
        outcome: options.waitOutcome ?? "completed",
        ...(options.waitError === undefined ? {} : { error: options.waitError }),
      };
      return result;
    },
    interrupt: async (handle) => {
      interrupts.push(handle.backendId);
      return resultOk(undefined);
    },
    kill: async (handle) => {
      kills.push(handle.backendId);
      return resultOk(undefined);
    },
    listTerminals: async () => resultOk([...terminals.values()]),
  };
}

/** Inbox store rooted in a test temp directory. */
export async function createTestInboxStore(prefix = "co-agent-inbox"): Promise<InboxStore> {
  return new InboxStore(await makeTempDir(prefix));
}

/**
 * Client that fails every transport call before touching a backend. Use it to
 * prove a workflow path never reaches a real terminal: spawn fails with the
 * given error, and every other call errors the same way.
 */
export function createFailingClient(error = "co-agent transport unavailable"): CoAgentClient {
  const fail = async <T>(): Promise<CoAgentResult<T>> => resultErr(error);
  return {
    spawn: fail,
    message: fail,
    wait: fail,
    close: fail,
    interrupt: fail,
    getTerminal: fail,
    list: fail,
    listChildren: fail,
    ensureInbox: fail,
    receive: fail,
    ack: fail,
    purgeInbox: fail,
    resolveStateRoot: async () => {
      throw new Error(error);
    },
    resolveBackend: () => {
      throw new Error(error);
    },
  } as CoAgentClient;
}

/**
 * One scripted worker behaviour for the interactive scenario suite. The action
 * list is consumed in spawn order, because workflow graphs are sequential.
 */
export type ScenarioWorkerAction = {
  /** Progress report sent on the first wait slice, then the wait times out. */
  progress?: { state: string; message: string };
  /** Terminal report sent on a later wait slice. */
  report?: { state: string; message: string; data?: unknown };
  /** Files the fake worker writes, relative to the scenario workspace. */
  files?: Record<string, string>;
  /** Hang every wait until the node deadline or cancellation aborts it. */
  hang?: boolean;
  /** Stay idle and never report (missing-report scenario). */
  silent?: boolean;
  /** Content the fake child writes into its capture spool as one conversation pair. */
  captureToken?: string;
};

export type ScenarioClientCalls = {
  spawns: Array<{
    backendId: string;
    terminalName: string;
    prompt: string;
    parentKey?: string;
    /** Resolved worker model the node passed, or absent when it passed none. */
    model?: string;
    /**
     * Exact extension list the node passed: the bridge, then the environment
     * allowlist, then the node's own entries.
     */
    extensions: string[];
  }>;
  interrupts: string[];
  closes: string[];
  purged: string[];
  messages: Array<{ backendId: string; prompt: string }>;
};
export type ScenarioClientHarness = {
  /** Client that follows the scripted actions. */
  client: CoAgentClient;
  /** Same transport, but every wait hangs until aborted (the "killed runner"). */
  hangingClient: CoAgentClient;
  calls: ScenarioClientCalls;
  terminals: Map<string, TerminalInfo>;
  inbox: InboxStore;
};

type ScenarioWorker = {
  backendId: string;
  terminalName: string;
  inboxKey: string;
  parentKey: string;
  action: ScenarioWorkerAction;
  progressSent: boolean;
  reportSent: boolean;
};

function scenarioIdle(): WaitSnapshot {
  return {
    kind: "success",
    timedOut: false,
    interruptedByUser: false,
    state: "live",
    agentStatus: "idle",
  };
}

function scenarioAborted(): WaitSnapshot {
  return {
    kind: "aborted",
    timedOut: false,
    interruptedByUser: false,
    aborted: true,
    state: "live",
  };
}

function scenarioReportBody(action: NonNullable<ScenarioWorkerAction["report"]>): string {
  return JSON.stringify({
    schema: CO_AGENT_REPORT_SCHEMA,
    state: action.state,
    message: action.message,
    ...(action.data === undefined ? {} : { data: action.data }),
  });
}

function scenarioProgressBody(action: NonNullable<ScenarioWorkerAction["progress"]>): string {
  return JSON.stringify({
    schema: CO_AGENT_REPORT_SCHEMA,
    state: action.state,
    message: action.message,
  });
}

/** Create the child session file and optional capture spool Pi would own. */
async function seedFakeChildSession(
  params: SpawnCoAgentParams,
  action: ScenarioWorkerAction,
): Promise<{ sessionId: string; sessionDir: string; sessionFile: string } | undefined> {
  const args = params.piArgs ?? [];
  const env = params.env ?? {};
  const sessionDir = env[CO_AGENT_SESSION_DIR_ENV];
  const spoolDir = env[CO_AGENT_SESSION_SPOOL_ENV];
  const fileIndex = args.indexOf("--session");
  const idIndex = args.indexOf("--session-id");
  const sessionFile =
    fileIndex >= 0
      ? args[fileIndex + 1]
      : idIndex >= 0 && sessionDir !== undefined
        ? path.join(sessionDir, `${args[idIndex + 1]}.jsonl`)
        : undefined;
  const sessionId =
    fileIndex >= 0 && sessionFile !== undefined
      ? path.basename(sessionFile, ".jsonl")
      : idIndex >= 0
        ? args[idIndex + 1]
        : undefined;
  if (sessionFile === undefined || sessionDir === undefined || sessionId === undefined) {
    return undefined;
  }
  await fs.mkdir(sessionDir, { recursive: true });
  try {
    await fs.access(sessionFile);
  } catch {
    await fs.writeFile(sessionFile, `${JSON.stringify({ type: "session", id: sessionId })}\n`);
  }
  if (action.captureToken !== undefined && spoolDir !== undefined) {
    await writeFakeCaptureSpool(spoolDir, sessionId, action.captureToken);
  }
  return { sessionId, sessionDir, sessionFile };
}

/** Write one bounded conversation batch for the fake child capture spool. */
async function writeFakeCaptureSpool(
  spoolDir: string,
  sessionId: string,
  captureToken: string,
): Promise<void> {
  const spoolFile = coAgentCaptureSpoolPath({ spoolDir, sessionId });
  const encoded = encodeCoAgentCaptureBatch({
    schema: CO_AGENT_CAPTURE_SPOOL_SCHEMA,
    seq: 1,
    at: "2026-12-12T10:00:00.000Z",
    entries: [
      {
        seq: 1,
        at: "2026-12-12T10:00:00.000Z",
        entry: {
          id: `${sessionId}-prompt`,
          type: "message",
          message: { role: "user", content: `task ${captureToken}` },
        },
      },
      {
        seq: 2,
        at: "2026-12-12T10:00:00.000Z",
        entry: {
          id: `${sessionId}-response`,
          type: "message",
          message: { role: "assistant", content: `done ${captureToken}` },
        },
      },
    ],
    events: [
      {
        seq: 1,
        at: "2026-12-12T10:00:00.000Z",
        turnId: "t1",
        type: "turn_started",
        payload: { turnIndex: 1 },
      },
      {
        seq: 2,
        at: "2026-12-12T10:00:00.000Z",
        turnId: "t1",
        type: "turn_finished",
        payload: { turnIndex: 1, toolCallIds: [] },
      },
    ],
  });
  if (!encoded.ok) throw new Error(encoded.message);
  await fs.mkdir(spoolDir, { recursive: true });
  await fs.writeFile(spoolFile, encoded.line);
}

/**
 * Scripted co-agent transport for the interactive E2E scenarios (HCO-84).
 *
 * The engine, the durable run store, the attempt rows, and a real `InboxStore`
 * all run for real; only the backend and the worker's own turns are scripted.
 * The scenario code under test is exactly the code the live harness runs.
 */
export async function createScenarioClient(options: {
  actions: ScenarioWorkerAction[];
  /** Override the action for one spawn; concurrent scenarios match on prompt. */
  actionFor?: (params: SpawnCoAgentParams) => ScenarioWorkerAction | undefined;
  workspace: string;
  /** Hang every wait on both clients instead of following the action. */
  hang?: boolean;
}): Promise<ScenarioClientHarness> {
  const inbox = await createTestInboxStore("co-agent-scenario-inbox");
  const terminals = new Map<string, TerminalInfo>();
  const workers = new Map<string, ScenarioWorker>();
  const calls: ScenarioClientCalls = {
    spawns: [],
    interrupts: [],
    closes: [],
    purged: [],
    messages: [],
  };

  const build = (hangWaits: boolean): CoAgentClient => ({
    spawn: async (params) => {
      const backendId = `be-${calls.spawns.length + 1}`;
      const terminalName = `co-agent-${params.name}`.slice(0, 32);
      const action =
        options.actionFor?.(params) ?? options.actions[calls.spawns.length] ?? ({} as const);
      calls.spawns.push({
        backendId,
        terminalName,
        prompt: params.prompt,
        ...(params.parentKey === undefined ? {} : { parentKey: params.parentKey }),
        ...(params.model === undefined ? {} : { model: params.model }),
        extensions: params.extensions ?? [],
      });
      const identity = await seedFakeChildSession(params, action);
      terminals.set(backendId, { address: backendId, name: terminalName, state: "live" });
      if (identity !== undefined && params.parentKey !== undefined) {
        await inbox.send(params.parentKey, {
          from: terminalName,
          fromKey: terminalName,
          type: "control",
          body: coAgentSessionIdentityBody(identity),
          taskId: terminalName,
        });
      }
      workers.set(backendId, {
        backendId,
        terminalName,
        inboxKey: terminalName,
        parentKey: params.parentKey ?? "",
        action,
        progressSent: false,
        reportSent: false,
      });
      return resultOk<CoAgentHandle>({
        backendId,
        terminalName,
        inboxKey: terminalName,
        status: "running",
      });
    },
    message: async (params) => {
      calls.messages.push({ backendId: params.backendId, prompt: params.prompt });
      return resultOk("inbox" as const);
    },
    wait: async (backendId, waitOptions) => {
      const worker = workers.get(backendId);
      if (worker === undefined) return resultErr(`unknown terminal: ${backendId}`);
      const idle = (): CoAgentResult<WaitSnapshot> => resultOk(scenarioIdle());
      if (hangWaits || options.hang === true || worker.action.hang === true) {
        const signal = waitOptions?.signal;
        if (signal === undefined) return await new Promise<never>(() => undefined);
        if (signal.aborted) return resultOk(scenarioAborted());
        const aborted = await new Promise<WaitSnapshot>((resolve) => {
          signal.addEventListener("abort", () => resolve(scenarioAborted()), { once: true });
        });
        return resultOk(aborted);
      }
      if (worker.action.progress !== undefined && !worker.progressSent) {
        await inbox.send(worker.parentKey, {
          from: worker.inboxKey,
          fromKey: worker.inboxKey,
          type: "steer",
          body: scenarioProgressBody(worker.action.progress),
          taskId: worker.inboxKey,
        });
        worker.progressSent = true;
        return resultOk<WaitSnapshot>({
          kind: "timeout",
          timedOut: true,
          interruptedByUser: false,
          state: "live",
        });
      }
      if (worker.action.report !== undefined && !worker.reportSent) {
        for (const [file, content] of Object.entries(worker.action.files ?? {})) {
          await fs.mkdir(path.dirname(path.join(options.workspace, file)), { recursive: true });
          await fs.writeFile(path.join(options.workspace, file), content);
        }
        await inbox.send(worker.parentKey, {
          from: worker.inboxKey,
          fromKey: worker.inboxKey,
          type: "report",
          body: scenarioReportBody(worker.action.report),
          taskId: worker.inboxKey,
        });
        worker.reportSent = true;
      }
      return idle();
    },
    close: async (backendId) => {
      calls.closes.push(backendId);
      const terminal = terminals.get(backendId);
      if (terminal !== undefined) terminal.state = "finished";
      return resultOk({
        identity: { backendId, status: "killed" as const },
        content: undefined,
      });
    },
    interrupt: async (backendId) => {
      calls.interrupts.push(backendId);
      return resultOk(undefined);
    },
    getTerminal: async (backendId) => {
      const terminal = terminals.get(backendId);
      return terminal === undefined
        ? resultErr(`unknown terminal: ${backendId}`)
        : resultOk(terminal);
    },
    list: async () => resultOk([...terminals.values()]),
    listChildren: async () => resultOk([]),
    ensureInbox: async (key) => {
      await inbox.ensureInbox(key);
      return resultOk({ key });
    },
    receive: async (key) => resultOk(await inbox.drain(key)),
    ack: async (key, messageIds) => {
      await inbox.ack(key, messageIds);
      return resultOk(undefined);
    },
    purgeInbox: async (key) => {
      calls.purged.push(key);
      await inbox.purge(key);
      return resultOk(undefined);
    },
    resolveStateRoot: async () => inbox.rootDir,
    resolveBackend: () => "herdr",
  });

  return {
    client: build(false),
    hangingClient: build(true),
    calls,
    terminals,
    inbox,
  };
}
