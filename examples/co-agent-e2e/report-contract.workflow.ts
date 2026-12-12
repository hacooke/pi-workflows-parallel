/**
 * Scenario 2 — the report contract: `planPath` plus exactly three developers.
 *
 * The same workflow runs twice. In `valid` mode the worker reports data that
 * satisfies `validate`; in `invalid` mode it reports a deliberately incomplete
 * object, so the validator rejects it and the node fails without accepting the
 * report.
 *
 * Non-discoverable: load it by path (`examples/co-agent-e2e/`).
 */

import { coAgent, defineWorkflow } from "@hacooke/pi-workflows-parallel";
import { reportDataObject, scenarioRuntime, scenarioWorker } from "./config.js";

type ContractInput = { mode?: "valid" | "invalid" };

const runtime = scenarioRuntime();
const worker = scenarioWorker(runtime);
const DEVELOPERS = ["dev-1", "dev-2", "dev-3"];

const DEVELOPER_CONTRACT_SCHEMA = {
  type: "object",
  properties: {
    planPath: { type: "string", minLength: 1 },
    developers: {
      type: "array",
      items: { type: "string", minLength: 1 },
      minItems: DEVELOPERS.length,
      maxItems: DEVELOPERS.length,
    },
  },
  required: ["planPath", "developers"],
  additionalProperties: false,
};

/** The report contract under test: a plan path and exactly three developers. */
export function validateDeveloperContract(data: unknown): {
  planPath: string;
  developers: string[];
} {
  const record = reportDataObject(data, "the contract report") as {
    planPath?: unknown;
    developers?: unknown;
  };
  if (typeof record?.planPath !== "string" || record.planPath.trim() === "") {
    throw new Error("report data must carry a non-empty planPath");
  }
  if (
    !Array.isArray(record.developers) ||
    record.developers.length !== DEVELOPERS.length ||
    !record.developers.every((item) => typeof item === "string" && item.length > 0)
  ) {
    throw new Error(`report data must carry exactly ${DEVELOPERS.length} developers`);
  }
  return { planPath: record.planPath, developers: record.developers as string[] };
}

function contractPrompt(mode: "valid" | "invalid"): string {
  const write =
    'Do exactly one write: create plan.json containing {"planPath":"plan.json"} plus the developers the report uses.';
  if (mode === "invalid") {
    return [
      "You are the contract worker in a temporary workspace.",
      write.replace(" plus the developers the report uses", ""),
      "Do not read or edit any other file and do not run any command.",
      "",
      "This run deliberately breaks the report contract.",
      "Report with workflow_status:",
      'state "completed", message "contract probe (invalid on purpose)", data {"planPath":"plan.json"} (a JSON object, not a string)',
      "The report must omit the developers field. Do not add it.",
    ].join("\n");
  }
  return [
    "You are the contract worker in a temporary workspace.",
    write,
    "Do not read or edit any other file and do not run any command.",
    "",
    "Report with workflow_status:",
    `state "completed", message "contract satisfied", data {"planPath":"plan.json","developers":${JSON.stringify(DEVELOPERS)}} (a JSON object, not a string)`,
  ].join("\n");
}

export default defineWorkflow({
  name: "co-agent-e2e-report-contract",
  startAt: "contract",
  maxSteps: 2,
  nodes: {
    contract: coAgent({
      role: "contract worker",
      prompt: ({ input }) => contractPrompt((input as ContractInput | null)?.mode ?? "valid"),
      allowedTools: ["write"],
      reportSchema: DEVELOPER_CONTRACT_SCHEMA,
      validate: validateDeveloperContract,
      workerRetention: "never",
      timeoutMs: runtime.timeoutMs,
      ...worker,
    }),
  },
  edges: [],
});
