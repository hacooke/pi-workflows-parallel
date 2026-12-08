/**
 * Shared runtime inputs for the interactive co-agent E2E scenarios (HCO-84).
 *
 * These scenario workflows are deliberately non-discoverable: they live outside
 * `.pi/workflows/` and `~/.pi/agent/workflows/`, and nothing imports them at
 * startup. The scenario runner in `scripts/live-e2e-co-agent.mjs` loads one by
 * path and sets the environment below, so one command can run one scenario
 * against a real backend and a real model.
 *
 * Every value has a safe default, so the files also load and validate on their
 * own (for example in the definition test) without any environment.
 */

import os from "node:os";
import type { CoAgentThinking } from "@hacooke/pi-workflows-parallel";

/** Environment the scenario runner sets before it loads a scenario workflow. */
export const SCENARIO_ENV = {
  workspace: "PI_CO_AGENT_E2E_WORKSPACE",
  model: "PI_CO_AGENT_E2E_MODEL",
  thinking: "PI_CO_AGENT_E2E_THINKING",
  timeoutMs: "PI_CO_AGENT_E2E_TIMEOUT_MS",
  timeoutRunMs: "PI_CO_AGENT_E2E_TIMEOUT_RUN_MS",
  piBinary: "PI_CO_AGENT_E2E_PI_BINARY",
} as const;

export type CoAgentE2eRuntime = {
  /** Existing absolute worker directory every scenario worker shares. */
  workspace: string;
  /** Exact provider/model for the workers, when the runner set one. */
  model?: string;
  thinking: CoAgentThinking;
  /** Generous node deadline: a real worker turn is slow, and that is not the test. */
  timeoutMs: number;
  /** Short node deadline for the timeout scenario. */
  timeoutRunMs: number;
  /** Pi executable the nested coordinator passes to its own children. */
  piBinary: string;
};

function positiveInteger(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function thinking(value: string | undefined): CoAgentThinking {
  const allowed: CoAgentThinking[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  return allowed.includes(value as CoAgentThinking) ? (value as CoAgentThinking) : "low";
}

/**
 * Read the scenario runtime from the environment. `workspace` must already
 * exist: the co-agent node never creates a project directory.
 */
export function scenarioRuntime(): CoAgentE2eRuntime {
  const model = process.env[SCENARIO_ENV.model];
  return {
    workspace: process.env[SCENARIO_ENV.workspace] ?? os.tmpdir(),
    ...(model === undefined || model.trim() === "" ? {} : { model }),
    thinking: thinking(process.env[SCENARIO_ENV.thinking]),
    timeoutMs: positiveInteger(process.env[SCENARIO_ENV.timeoutMs], 15 * 60_000),
    timeoutRunMs: positiveInteger(process.env[SCENARIO_ENV.timeoutRunMs], 60_000),
    piBinary: process.env[SCENARIO_ENV.piBinary] ?? "pi",
  };
}

/** The common co-agent node fields every scenario shares. */
export function scenarioWorker(runtime: CoAgentE2eRuntime) {
  return {
    projectCwd: runtime.workspace,
    thinking: runtime.thinking,
    ...(runtime.model === undefined ? {} : { model: runtime.model }),
  };
}

/**
 * Read report `data` as an object.
 *
 * Workers sometimes send `data` as a JSON-encoded string instead of an object
 * (a model formatting choice, not a transport fault: the report schema accepts
 * any JSON value). The scenarios are about the contract fields, not the
 * encoding, so one normalisation step keeps a stringified object from failing a
 * correct run. Anything that is not an object after one parse is rejected.
 */
export function reportDataObject(data: unknown, label: string): Record<string, unknown> {
  let value = data;
  if (typeof value === "string" && value.trim().startsWith("{")) {
    try {
      value = JSON.parse(value);
    } catch {
      throw new Error(`${label} must be a JSON object, not a malformed string`);
    }
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}
