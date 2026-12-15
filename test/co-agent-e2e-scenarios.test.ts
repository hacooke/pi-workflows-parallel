import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  SCENARIOS,
  SCENARIO_DIR,
  SCENARIO_WORKFLOW_FILES,
  parseScenarioSelection,
  runScenarios,
  runnableScenarioNames,
  waitUntil,
  workersFromTrace,
  type ScenarioContext,
  type ScenarioResult,
} from "../scripts/co-agent-e2e-scenarios.mjs";
import { scenarioRunId } from "../scripts/live-e2e-co-agent.mjs";
import { coAgentSessionFileAvailable } from "../src/state/co-agent-files.js";
import { coAgentAttemptList, type CoAgentAttemptRowInput } from "../src/state/co-agent.js";
import type { CoAgentClient } from "../src/workflows/co-agent/client.js";
import { WorkflowEngine } from "../src/workflows/engine.js";
import { discoverWorkflows, loadWorkflowFile } from "../src/workflows/loader.js";
import { coAgentAttemptRowInput, WorkflowRunStore } from "../src/workflows/store.js";
import type { WorkflowDefinition } from "../src/workflows/types.js";
import { createScenarioClient, type ScenarioWorkerAction } from "./co-agent-helpers.js";
import { makeTempDir, ScriptedExecutor } from "./helpers.js";

/**
 * Interactive co-agent E2E scenarios (HCO-84) with a scripted fake transport.
 *
 * The scenario code, the engine, the durable run store, the attempt rows, and a
 * real `InboxStore` all run for real. Only the backend and the worker's turns are
 * scripted, so no model is called and no terminal is spawned. The live harness
 * (`scripts/live-e2e-co-agent.mjs --scenario ...`) runs the same scenario code
 * against a real backend and a real model.
 */

const SCENARIO_ENV_KEYS = [
  "PI_CO_AGENT_E2E_WORKSPACE",
  "PI_CO_AGENT_E2E_MODEL",
  "PI_CO_AGENT_E2E_THINKING",
  "PI_CO_AGENT_E2E_TIMEOUT_MS",
  "PI_CO_AGENT_E2E_TIMEOUT_RUN_MS",
  "PI_CO_AGENT_E2E_PI_BINARY",
];

/** Scenario workflows read their runtime at load time, so set it before importing. */
function setScenarioEnv(workspace: string): () => void {
  const previous = new Map<string, string | undefined>();
  for (const key of SCENARIO_ENV_KEYS) previous.set(key, process.env[key]);
  process.env.PI_CO_AGENT_E2E_WORKSPACE = workspace;
  process.env.PI_CO_AGENT_E2E_THINKING = "low";
  process.env.PI_CO_AGENT_E2E_TIMEOUT_MS = "30000";
  process.env.PI_CO_AGENT_E2E_TIMEOUT_RUN_MS = "150";
  delete process.env.PI_CO_AGENT_E2E_MODEL;
  delete process.env.PI_CO_AGENT_E2E_PI_BINARY;
  return () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function failureDetail(results: ScenarioResult[]): string {
  return JSON.stringify(
    results.filter((result) => !result.passed),
    null,
    2,
  );
}

function workflowFile(key: string): string {
  const scenario = SCENARIOS[key];
  if (scenario?.file === undefined) throw new Error(`scenario ${key} has no workflow file`);
  return path.join(SCENARIO_DIR, scenario.file);
}

type ContextOptions = {
  workspace: string;
  storeDir: string;
  client: CoAgentClient;
  runner?: ScenarioContext["runner"];
  operator?: ScenarioContext["operator"];
  resumeChildSession?: ScenarioContext["resumeChildSession"];
  piwChildSnapshot?: ScenarioContext["piwChildSnapshot"];
  waitSliceMs?: number;
  stageLines?: string[];
};

/** Build the same scenario context shape the live harness supplies. */
function buildContext(options: ContextOptions): ScenarioContext {
  const definitions = new Map<string, WorkflowDefinition>();
  const stageLines = options.stageLines ?? [];
  return {
    stage: (message: string) => {
      stageLines.push(message);
    },
    workspace: options.workspace,
    modules: { WorkflowEngine },
    client: options.client,
    runId: scenarioRunId,
    workflow: async (key: string) => {
      const cached = definitions.get(key);
      if (cached !== undefined) return cached;
      const loaded = await loadWorkflowFile(workflowFile(key));
      definitions.set(key, loaded);
      return loaded;
    },
    openStore: (key: string) => new WorkflowRunStore(path.join(options.storeDir, `${key}.db`)),
    engineOptions: (store: WorkflowRunStore, extra?: { onEvent?: (event: unknown) => void }) => ({
      executor: new ScriptedExecutor(),
      maxSteps: 8,
      store,
      coAgent: { client: options.client, waitSliceMs: options.waitSliceMs ?? 10 },
      ...(extra?.onEvent === undefined ? {} : { onEvent: extra.onEvent }),
    }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
    ...(options.operator === undefined ? {} : { operator: options.operator }),
    ...(options.resumeChildSession === undefined
      ? {}
      : { resumeChildSession: options.resumeChildSession }),
    ...(options.piwChildSnapshot === undefined
      ? {}
      : { piwChildSnapshot: options.piwChildSnapshot }),
  };
}

describe("co-agent E2E scenario registry", () => {
  it("keeps every scenario workflow non-discoverable and loadable", async () => {
    const workspace = await makeTempDir("co-agent-scenario-definitions");
    const restore = setScenarioEnv(workspace);
    try {
      const files = (await fs.readdir(SCENARIO_DIR))
        .filter((file) => file.endsWith(".workflow.ts"))
        .sort();
      expect(files).toEqual([...SCENARIO_WORKFLOW_FILES].sort());

      for (const file of SCENARIO_WORKFLOW_FILES) {
        const workflow = await loadWorkflowFile(path.join(SCENARIO_DIR, file));
        expect(workflow.name, file).toMatch(/^co-agent-e2e-/);
        expect(Object.keys(workflow.nodes).length, file).toBeGreaterThan(0);
      }

      // Non-discoverable: the shipped search paths never find these files.
      const discovered = await discoverWorkflows({ cwd: workspace, homeDir: workspace });
      expect(discovered.filter((entry) => entry.name.startsWith("co-agent-e2e"))).toEqual([]);
    } finally {
      restore();
    }
  });

  it("parses a selection, refuses unknown and blocked scenarios", () => {
    expect(parseScenarioSelection("all")).toEqual(runnableScenarioNames());
    expect(parseScenarioSelection("plan-devs-review,missing-report")).toEqual([
      "plan-devs-review",
      "missing-report",
    ]);
    expect(parseScenarioSelection("plan-devs-review,plan-devs-review")).toEqual([
      "plan-devs-review",
    ]);
    expect(() => parseScenarioSelection("")).toThrow("--scenario needs a value");
    expect(() => parseScenarioSelection(" , ")).toThrow("selected no scenario names");
    expect(() => parseScenarioSelection("not-a-scenario")).toThrow("Unknown scenario");
    expect(() => parseScenarioSelection("parallel-fanout")).toThrow("blocked by HCO-85");
    expect(runnableScenarioNames()).not.toContain("parallel-fanout");
    expect(SCENARIOS["parallel-fanout"]?.blockedBy).toBe("HCO-85");
  });

  it("ships a workflow file and a nested helper for every scenario", async () => {
    for (const name of runnableScenarioNames()) {
      const file = workflowFile(name);
      await expect(fs.access(file)).resolves.toBeUndefined();
    }
    await expect(
      fs.access(path.join(SCENARIO_DIR, "nested-coordinator-worker.mjs")),
    ).resolves.toBeUndefined();
  });
});

describe("co-agent E2E scenarios with a scripted transport", () => {
  it("runs plan, three sequential developers, and a reviewer in one workspace", async () => {
    const workspace = await makeTempDir("co-agent-scenario-plan");
    const storeDir = await makeTempDir("co-agent-scenario-plan-store");
    const restore = setScenarioEnv(workspace);
    try {
      const actions: ScenarioWorkerAction[] = [
        {
          files: { "plan.md": "step 1\nstep 2\nstep 3\n" },
          report: {
            state: "completed",
            message: "plan written",
            data: { planPath: "plan.md", developers: ["dev-1", "dev-2", "dev-3"] },
          },
        },
        {
          files: { "dev-1.txt": "dev-1: done\n" },
          report: { state: "completed", message: "dev-1 done", data: { file: "dev-1.txt" } },
        },
        {
          files: { "dev-2.txt": "dev-2: done\n" },
          report: { state: "completed", message: "dev-2 done", data: { file: "dev-2.txt" } },
        },
        {
          files: { "dev-3.txt": "dev-3: done\n" },
          report: { state: "completed", message: "dev-3 done", data: { file: "dev-3.txt" } },
        },
        {
          report: {
            state: "completed",
            message: "review done",
            data: { planPresent: true, files: ["dev-1.txt", "dev-2.txt", "dev-3.txt"] },
          },
        },
      ];
      const harness = await createScenarioClient({ actions, workspace });
      const results = await runScenarios(
        ["plan-devs-review"],
        buildContext({ workspace, storeDir, client: harness.client }),
      );
      expect(
        results.every((result) => result.passed),
        failureDetail(results),
      ).toBe(true);
      expect(harness.calls.spawns).toHaveLength(5);
      expect(await fs.readFile(path.join(workspace, "dev-3.txt"), "utf8")).toContain("dev-3");
    } finally {
      restore();
    }
  });

  it("accepts a valid report contract and fails the invalid one", async () => {
    const workspace = await makeTempDir("co-agent-scenario-contract");
    const storeDir = await makeTempDir("co-agent-scenario-contract-store");
    const restore = setScenarioEnv(workspace);
    try {
      const harness = await createScenarioClient({
        actions: [
          {
            files: {
              "plan.json": JSON.stringify({
                planPath: "plan.json",
                developers: ["dev-1", "dev-2", "dev-3"],
              }),
            },
            report: {
              state: "completed",
              message: "contract satisfied",
              data: { planPath: "plan.json", developers: ["dev-1", "dev-2", "dev-3"] },
            },
          },
          {
            files: { "plan.json": JSON.stringify({ planPath: "plan.json" }) },
            report: {
              state: "completed",
              message: "contract probe (invalid on purpose)",
              data: { planPath: "plan.json" },
            },
          },
        ],
        workspace,
      });
      const results = await runScenarios(
        ["report-contract"],
        buildContext({ workspace, storeDir, client: harness.client }),
      );
      expect(
        results.every((result) => result.passed),
        failureDetail(results),
      ).toBe(true);
    } finally {
      restore();
    }
  });

  it("reminds twice and then fails a worker that never reports", async () => {
    const workspace = await makeTempDir("co-agent-scenario-missing");
    const storeDir = await makeTempDir("co-agent-scenario-missing-store");
    const restore = setScenarioEnv(workspace);
    try {
      const harness = await createScenarioClient({ actions: [{ silent: true }], workspace });
      const results = await runScenarios(
        ["missing-report"],
        buildContext({ workspace, storeDir, client: harness.client }),
      );
      expect(
        results.every((result) => result.passed),
        failureDetail(results),
      ).toBe(true);
      expect(harness.calls.messages).toHaveLength(2);
    } finally {
      restore();
    }
  });

  it("cancels and times out a mid-run worker, closing its attempt row", async () => {
    const workspace = await makeTempDir("co-agent-scenario-cancel");
    const storeDir = await makeTempDir("co-agent-scenario-cancel-store");
    const restore = setScenarioEnv(workspace);
    try {
      const harness = await createScenarioClient({
        actions: [{ hang: true }, { hang: true }],
        workspace,
      });
      const results = await runScenarios(
        ["cancel-timeout"],
        buildContext({ workspace, storeDir, client: harness.client }),
      );
      expect(
        results.every((result) => result.passed),
        failureDetail(results),
      ).toBe(true);
      expect(harness.calls.closes.length).toBeGreaterThanOrEqual(2);
      expect(harness.calls.interrupts.length).toBeGreaterThanOrEqual(2);
    } finally {
      restore();
    }
  });

  it("adopts the live worker after a runner restart and spawns no duplicate", async () => {
    const workspace = await makeTempDir("co-agent-scenario-restart");
    const storeDir = await makeTempDir("co-agent-scenario-restart-store");
    const restore = setScenarioEnv(workspace);
    const definitions = new Map<string, WorkflowDefinition>();
    const load = async (key: string): Promise<WorkflowDefinition> => {
      const cached = definitions.get(key);
      if (cached !== undefined) return cached;
      const loaded = await loadWorkflowFile(workflowFile(key));
      definitions.set(key, loaded);
      return loaded;
    };
    let crashedStore: WorkflowRunStore | undefined;
    try {
      const harness = await createScenarioClient({
        actions: [
          {
            report: {
              state: "completed",
              message: "adopted worker reported",
              data: { adopted: true },
            },
          },
        ],
        workspace,
      });
      // The "killed runner" is an engine whose wait never returns, exactly like a
      // process that died while its worker was still sleeping.
      const runner: NonNullable<ScenarioContext["runner"]> = {
        crash: async (key: string) => {
          const runId = scenarioRunId(key);
          const store = new WorkflowRunStore(path.join(storeDir, `${key}.db`));
          crashedStore = store;
          const engine = new WorkflowEngine({
            executor: new ScriptedExecutor(),
            maxSteps: 8,
            store,
            coAgent: { client: harness.hangingClient, waitSliceMs: 10 },
          });
          void engine.run(await load(key), {}, { runId }).catch(() => undefined);
          await waitUntil(() => workersFromTrace(store, runId).length > 0, {
            timeoutMs: 5_000,
            intervalMs: 10,
            label: "the crashed runner launched a worker",
          });
          return { launchedWorkers: 1 };
        },
        resume: async (key: string) => {
          const store = new WorkflowRunStore(path.join(storeDir, `${key}.db`));
          try {
            const engine = new WorkflowEngine({
              executor: new ScriptedExecutor(),
              maxSteps: 8,
              store,
              coAgent: { client: harness.client, waitSliceMs: 10 },
            });
            return await engine.resumeRun(await load(key), scenarioRunId(key));
          } finally {
            store.close();
          }
        },
      };
      const results = await runScenarios(
        ["restart-adopt"],
        buildContext({ workspace, storeDir, client: harness.client, runner }),
      );
      expect(
        results.every((result) => result.passed),
        failureDetail(results),
      ).toBe(true);
    } finally {
      crashedStore?.close();
      restore();
    }
  });

  it("keeps two concurrent runs on their own participant inbox", async () => {
    const workspace = await makeTempDir("co-agent-scenario-concurrent");
    const storeDir = await makeTempDir("co-agent-scenario-concurrent-store");
    const restore = setScenarioEnv(workspace);
    try {
      const harness = await createScenarioClient({
        actions: [],
        workspace,
        actionFor: (params) => {
          const tag = params.prompt.includes('"beta"') ? "beta" : "alpha";
          return {
            files: { [`${tag}.txt`]: `${tag}\n` },
            report: {
              state: "completed",
              message: `${tag} done`,
              data: { tag, file: `${tag}.txt` },
            },
          };
        },
      });
      const results = await runScenarios(
        ["concurrent-runs"],
        buildContext({ workspace, storeDir, client: harness.client }),
      );
      expect(
        results.every((result) => result.passed),
        failureDetail(results),
      ).toBe(true);
      expect(harness.calls.spawns).toHaveLength(2);
    } finally {
      restore();
    }
  });

  it("captures two isolated child sessions and checks their resume and piw snapshots", async () => {
    const workspace = await makeTempDir("co-agent-scenario-child-sessions");
    const storeDir = await makeTempDir("co-agent-scenario-child-sessions-store");
    const restore = setScenarioEnv(workspace);
    const databasePath = path.join(storeDir, "child-sessions.db");
    const tokens = {
      first: "CHILD-SESSION-TOKEN-ALPHA",
      second: "CHILD-SESSION-TOKEN-BETA",
    };
    try {
      const harness = await createScenarioClient({
        actions: [],
        workspace,
        actionFor: (params) => {
          const token = params.prompt.includes(tokens.first) ? tokens.first : tokens.second;
          return {
            captureToken: token,
            report: {
              state: "completed",
              message: `${token} done`,
              data: { token },
            },
          };
        },
      });
      const operator: NonNullable<ScenarioContext["operator"]> = {
        list: async (runId) => {
          const store = new WorkflowRunStore(databasePath, { readOnly: true });
          try {
            const attempts = store
              .listCoAgentAttempts(runId)
              .map((attempt): CoAgentAttemptRowInput & { sessionFileAvailable: boolean } => ({
                ...coAgentAttemptRowInput(attempt),
                sessionFileAvailable: coAgentSessionFileAvailable(
                  attempt.sessionFile,
                  attempt.sessionDir,
                ),
              }));
            return coAgentAttemptList({ runId, runStatus: "completed", attempts });
          } finally {
            store.close();
          }
        },
        close: async () => {
          throw new Error("not used");
        },
      };
      const resumeInputs: string[] = [];
      const snapshotInputs: string[] = [];
      const results = await runScenarios(
        ["child-sessions"],
        buildContext({
          workspace,
          storeDir,
          client: harness.client,
          operator,
          resumeChildSession: async (input) => {
            resumeInputs.push(input.attemptId);
            return {
              sessionId: input.sessionId,
              sessionFile: input.sessionFile,
              sessionDir: input.sessionDir,
            };
          },
          piwChildSnapshot: async (input) => {
            snapshotInputs.push(input.attemptId);
            const store = new WorkflowRunStore(databasePath, { readOnly: true });
            try {
              const attempt = store
                .listCoAgentAttempts(input.runId)
                .find((candidate) => candidate.attemptId === input.attemptId);
              if (attempt === undefined) throw new Error("missing attempt for snapshot");
              const token = attempt.nodeId === "first" ? tokens.first : tokens.second;
              return [
                `session ${attempt.sessionId}`,
                `file ${attempt.sessionFile}`,
                "file status available",
                token,
              ].join(" ");
            } finally {
              store.close();
            }
          },
        }),
      );
      expect(
        results.every((result) => result.passed),
        failureDetail(results),
      ).toBe(true);
      expect(harness.calls.spawns).toHaveLength(2);
      expect(resumeInputs).toHaveLength(2);
      expect(snapshotInputs).toHaveLength(2);
      expect(new Set(resumeInputs).size).toBe(2);
      expect(new Set(snapshotInputs).size).toBe(2);
    } finally {
      restore();
    }
  });
});
