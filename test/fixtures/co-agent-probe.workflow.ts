import { agent, defineWorkflow } from "../../src/workflows/definition.js";

/** Minimal single-agent workflow used by the co-agent runner protocol probe. */
export default defineWorkflow({
  name: "co-agent-probe",
  startAt: "probe",
  nodes: {
    probe: agent({ prompt: () => "probe" }),
  },
  edges: [],
});
