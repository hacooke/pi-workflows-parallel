export type ScenarioDefinition = {
  description: string;
  /** Workflow file under `examples/co-agent-e2e/`, when the scenario is runnable. */
  file?: string;
  run?: (context: ScenarioContext) => Promise<Record<string, unknown>>;
  /** Issue that blocks this scenario, for entries that cannot run yet. */
  blockedBy?: string;
  needsRunnerHook?: boolean;
  needsOperatorHook?: boolean;
};

/** Engine and store surfaces are opaque here: the module is plain JavaScript. */
export type ScenarioContext = {
  stage: (message: string) => void;
  workspace: string;
  modules: { WorkflowEngine: any };
  client: any;
  runId: (key: string) => string;
  workflow: (key: string) => Promise<any>;
  openStore: (key: string) => any;
  engineOptions: (store: any, extra?: { onEvent?: (event: any) => void }) => any;
  runner?: {
    crash: (key: string) => Promise<{ launchedWorkers: number }>;
    resume: (key: string) => Promise<any>;
  };
  operator?: {
    list: (runId: string, options?: { open?: boolean }) => Promise<any>;
    close: (runId: string, nodeId: string) => Promise<any>;
  };
  resumeChildSession?: (input: {
    runId: string;
    nodeId: string;
    attemptId: string;
    sessionId: string;
    sessionDir: string;
    sessionFile: string;
    resumeCommand: string;
  }) => Promise<{ sessionId?: string; sessionFile?: string; sessionDir?: string }>;
  piwChildSnapshot?: (input: {
    runId: string;
    attemptId: string;
    segmentKey: string;
  }) => Promise<string>;
};

export type ScenarioResult = {
  name: string;
  passed: boolean;
  seconds: number;
  facts?: Record<string, unknown>;
  error?: string;
};

export const SCENARIO_DIR: string;
export const SCENARIO_WORKFLOW_FILES: string[];
export const SCENARIOS: Record<string, ScenarioDefinition>;
export function runnableScenarioNames(): string[];
export function parseScenarioSelection(
  value: string,
  known?: Record<string, ScenarioDefinition>,
): string[];
export function runScenarios(names: string[], context: ScenarioContext): Promise<ScenarioResult[]>;
export function traceTypes(store: any, runId: string): string[];
export function workersFromTrace(store: any, runId: string): string[];
export function workerTerminalsFromTrace(store: any, runId: string): string[];
export function adoptedWorkerFromTrace(
  store: any,
  runId: string,
): { payload?: Record<string, any> } | undefined;
export function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  options?: { timeoutMs?: number; intervalMs?: number; label?: string },
): Promise<void>;
