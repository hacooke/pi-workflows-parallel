/**
 * Scenario 8 — two concurrent runs, per-run inbox isolation.
 *
 * Each run has one participant inbox keyed by its own run id, so two runs of
 * this workflow can be in flight at the same time without crossing reports. The
 * scenario runner starts both, then checks that each run only accepted the
 * report carrying its own tag.
 *
 * Input: `{ "tag": "alpha" }` — a short file name and report value.
 *
 * Non-discoverable: load it by path (`examples/co-agent-e2e/`).
 */

import { coAgent, defineWorkflow } from "@hacooke/pi-workflows-parallel";
import { reportDataObject, scenarioRuntime, scenarioWorker } from "./config.js";

type ConcurrentInput = { tag?: string };

const runtime = scenarioRuntime();
const worker = scenarioWorker(runtime);

function tagOf(input: unknown): string {
  const tag = (input as ConcurrentInput | null)?.tag;
  return typeof tag === "string" && /^[a-z][a-z0-9-]{0,31}$/.test(tag) ? tag : "alpha";
}

const CONCURRENT_REPORT_SCHEMA = {
  type: "object",
  properties: {
    tag: { type: "string", minLength: 1 },
    file: { type: "string", minLength: 1 },
  },
  required: ["tag", "file"],
  additionalProperties: false,
};

export default defineWorkflow({
  name: "co-agent-e2e-concurrent-runs",
  startAt: "work",
  maxSteps: 1,
  nodes: {
    work: coAgent({
      role: "concurrent worker",
      prompt: ({ input }) => {
        const tag = tagOf(input);
        return [
          `You are the ${tag} worker in a shared temporary workspace.`,
          `Do exactly one write: create ${tag}.txt containing exactly one line: ${tag}`,
          "Do not read or edit any other file and do not run any command.",
          "",
          "Report with workflow_status:",
          `state "completed", message "${tag} done", data {"tag":"${tag}","file":"${tag}.txt"} (a JSON object, not a string)`,
        ].join("\n");
      },
      allowedTools: ["write"],
      reportSchema: CONCURRENT_REPORT_SCHEMA,
      validate: (data) => {
        const record = reportDataObject(data, "the concurrent report") as {
          tag?: unknown;
          file?: unknown;
        };
        if (typeof record?.tag !== "string" || typeof record.file !== "string") {
          throw new Error("the report must carry a tag and a file name");
        }
        if (record.file !== `${record.tag}.txt`) {
          throw new Error(`the reported file must be ${record.tag}.txt`);
        }
        return { tag: record.tag, file: record.file };
      },
      workerRetention: "never",
      timeoutMs: runtime.timeoutMs,
      ...worker,
    }),
  },
  edges: [],
});
