import fs from "node:fs";
import type { CoAgentHandle, InboxMessage, TerminalInfo, WaitSnapshot } from "@hacooke/pi-co-agent";
import { readLaunchEnvelope, runWorkflowRunner } from "../../src/server/workflow-runner-entry.js";
import type { CoAgentClient } from "../../src/workflows/co-agent/client.js";

type CancelRunnerMode =
  | "live"
  | "spawn-gate"
  | "launched-gate"
  | "close-fail"
  | "close-fail-once"
  | "abandon";

type CancelEvidence = {
  mode: CancelRunnerMode;
  runId: string;
  stage: string;
  calls: {
    spawns: string[];
    interrupts: string[];
    closes: string[];
    purged: string[];
    waits: number;
  };
};

function resultOk<T>(value: T) {
  return { ok: true as const, value };
}

function resultErr(error: string) {
  return { ok: false as const, error };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Production runner with a scripted fake co-agent backend, used by the server
 * cancel regression tests. Every backend action is written to a temp evidence
 * file so the test can assert the exact path taken in the child process.
 */
export async function main(): Promise<number> {
  const launch = readLaunchEnvelope();
  const basePath = process.env.PI_CO_AGENT_CANCEL_RESULT;
  const stateRoot = process.env.PI_CO_AGENT_CANCEL_STATE;
  if (basePath === undefined || stateRoot === undefined) {
    throw new Error("Co-agent cancel runner evidence paths are missing");
  }
  const mode = (process.env.PI_CO_AGENT_CANCEL_MODE ?? "live") as CancelRunnerMode;
  const resultPath = `${basePath}.${launch.runId}`;
  const releasePath = `${resultPath}.release`;
  const evidence: CancelEvidence = {
    mode,
    runId: launch.runId,
    stage: "started",
    calls: { spawns: [], interrupts: [], closes: [], purged: [], waits: 0 },
  };
  const flush = () => fs.writeFileSync(resultPath, JSON.stringify(evidence), "utf8");
  flush();

  const terminals = new Map<string, TerminalInfo>();
  let backendCounter = 0;
  let closeCount = 0;
  const client: CoAgentClient = {
    spawn: async (params) => {
      evidence.stage = mode === "spawn-gate" ? "spawn-waiting" : "spawn-called";
      evidence.calls.spawns.push(params.name);
      flush();
      if (mode === "spawn-gate") {
        const deadline = Date.now() + 30_000;
        while (!fs.existsSync(releasePath)) {
          if (Date.now() > deadline) throw new Error("spawn gate was never released");
          await delay(10);
        }
      }
      backendCounter += 1;
      const backendId = `be-${backendCounter}`;
      const terminalName = `co-agent-${params.name}`.slice(0, 32);
      terminals.set(backendId, {
        address: backendId,
        name: terminalName,
        state: "live",
        agentStatus: "working",
      });
      evidence.stage = "spawned";
      flush();
      return resultOk<CoAgentHandle>({
        backendId,
        terminalName,
        inboxKey: terminalName,
        status: "running",
      });
    },
    message: async () => resultErr("not used"),
    wait: async (_backendId, options) => {
      evidence.calls.waits += 1;
      evidence.stage = "waiting";
      flush();
      const snapshot: WaitSnapshot = {
        kind: "aborted",
        timedOut: false,
        interruptedByUser: false,
        aborted: true,
      };
      if (options?.signal === undefined) {
        return resultOk<WaitSnapshot>({
          kind: "timeout",
          timedOut: true,
          interruptedByUser: false,
        });
      }
      await new Promise<void>((resolve) => {
        const abort = () => {
          if (mode === "abandon") {
            evidence.stage = "abandoned";
            flush();
            process.exit(0);
          }
          resolve();
        };
        if (options.signal?.aborted === true) abort();
        else options.signal?.addEventListener("abort", abort, { once: true });
      });
      return resultOk(snapshot);
    },
    close: async (backendId) => {
      evidence.calls.closes.push(backendId);
      closeCount += 1;
      flush();
      if (mode === "close-fail" || (mode === "close-fail-once" && closeCount === 1)) {
        return resultErr("kill refused: terminal is live");
      }
      terminals.delete(backendId);
      return resultOk({ identity: { backendId, status: "killed" }, content: undefined });
    },
    interrupt: async (backendId) => {
      evidence.calls.interrupts.push(backendId);
      flush();
      return resultOk(undefined);
    },
    getTerminal: async (backendId) => {
      const terminal = terminals.get(backendId);
      return terminal === undefined
        ? resultErr(`unknown terminal: ${backendId}`)
        : resultOk(terminal);
    },
    list: async () => resultOk([...terminals.values()]),
    listChildren: async () => resultOk([...terminals.values()]),
    ensureInbox: async (key) => resultOk({ key }),
    receive: async () => {
      if (mode === "launched-gate" && evidence.stage === "spawned") {
        evidence.stage = "launched-waiting";
        flush();
        const deadline = Date.now() + 30_000;
        while (!fs.existsSync(releasePath)) {
          if (Date.now() > deadline) throw new Error("launched gate was never released");
          await delay(10);
        }
      }
      return resultOk<InboxMessage[]>([]);
    },
    ack: async () => resultOk(undefined),
    purgeInbox: async (key) => {
      evidence.calls.purged.push(key);
      flush();
      return resultOk(undefined);
    },
    resolveStateRoot: async () => stateRoot,
    resolveBackend: () => "herdr",
  };

  return await runWorkflowRunner({ coAgentClient: client, coAgentWaitSliceMs: 20 });
}
