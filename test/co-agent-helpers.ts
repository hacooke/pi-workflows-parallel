import { InboxStore } from "@hacooke/pi-co-agent";
import type {
  CoAgentBackend,
  CoAgentHandle,
  CoAgentResult,
  CoAgentWaitOutcome,
  CoAgentWaitResult,
  SpawnParams,
  TerminalInfo,
} from "@hacooke/pi-co-agent";
import type { CoAgentClient } from "../src/workflows/co-agent/client.js";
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
