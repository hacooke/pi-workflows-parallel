import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runnableScenarioNames } from "../scripts/co-agent-e2e-scenarios.mjs";
import {
  assertTempRoot,
  parseArgs,
  scenarioRunId,
  scenarioStorePath,
} from "../scripts/live-e2e-co-agent.mjs";

describe("co-agent live E2E script", () => {
  it("requires one exact provider/model value", () => {
    expect(parseArgs(["--model", "google/gemini-3.6-flash"])).toMatchObject({
      model: "google/gemini-3.6-flash",
      keep: false,
      help: false,
    });
    expect(() => parseArgs([])).toThrow("requires --model provider/model");
    expect(() => parseArgs(["--model"])).toThrow("requires an exact provider/model value");
    expect(() => parseArgs(["--model", "gemini-3.6-flash"])).toThrow(
      "must be an exact provider/model id",
    );
    expect(() => parseArgs(["--model", "google/gemini-3.6-flash", "--what"])).toThrow(
      "Unknown option",
    );
  });

  it("accepts the built piw path for the child-sessions scenario", () => {
    const options = parseArgs([
      "--model",
      "openai/gpt-5.6-luna",
      "--scenario",
      "child-sessions",
      "--piw",
      "./tui/target/release/piw",
    ]);
    expect(options.piw).toBe(path.resolve("./tui/target/release/piw"));
    expect(options.scenarios).toEqual([["child-sessions"]]);
    expect(() => parseArgs(["--model", "openai/gpt-5.6-luna", "--piw"])).toThrow("--piw requires");
    expect(runnableScenarioNames()).toContain("child-sessions");
  });

  it("allows help without a model", () => {
    expect(parseArgs(["--help"])).toMatchObject({ help: true, model: undefined });
  });

  it("parses one or more --scenario selections and validates their names", () => {
    const options = parseArgs([
      "--model",
      "google/gemini-3.6-flash",
      "--scenario",
      "plan-devs-review,report-contract",
      "--scenario",
      "missing-report",
    ]);
    expect(options.scenarios).toEqual([
      ["plan-devs-review", "report-contract"],
      ["missing-report"],
    ]);
    expect(
      parseArgs(["--model", "google/gemini-3.6-flash", "--scenario", "all"]).scenarios,
    ).toEqual([runnableScenarioNames()]);
    expect(() =>
      parseArgs(["--model", "google/gemini-3.6-flash", "--scenario", "parallel-fanout"]),
    ).toThrow("blocked by HCO-85");
    expect(() => parseArgs(["--model", "google/gemini-3.6-flash", "--scenario"])).toThrow(
      "--scenario needs a value",
    );
    expect(() => parseArgs(["--model", "google/gemini-3.6-flash", "--scenario", "nope"])).toThrow(
      "Unknown scenario",
    );
  });

  it("lists scenarios without requiring a model", () => {
    expect(parseArgs(["--list-scenarios"])).toMatchObject({
      listScenarios: true,
      model: undefined,
      scenarios: [],
    });
    expect(runnableScenarioNames()).toContain("restart-adopt");
    expect(runnableScenarioNames()).not.toContain("parallel-fanout");
  });

  it("keeps scenario state inside the guarded temporary root", () => {
    const root = path.join(os.tmpdir(), "pi-workflows-co-agent-live-scenario");
    expect(scenarioRunId("plan-devs-review")).toBe("co-agent-e2e-plan-devs-review");
    expect(scenarioStorePath(root, "plan-devs-review")).toBe(
      path.join(root, "scenarios", "plan-devs-review.db"),
    );
    // The operator scenario must use the database the shipped CLI reads.
    expect(scenarioStorePath(root, "retained-worker")).toBe(
      path.join(root, "home", ".pi", "agent", "workflows", "state.sqlite"),
    );
    // The child-sessions scenario renders through the shipped server and piw.
    expect(scenarioStorePath(root, "child-sessions")).toBe(
      path.join(root, "home", ".pi", "agent", "workflows", "state.sqlite"),
    );
  });

  it("refuses a cleanup path outside the guarded temp namespace", () => {
    expect(assertTempRoot(path.join(os.tmpdir(), "pi-workflows-co-agent-live-probe"))).toBe(
      path.join(os.tmpdir(), "pi-workflows-co-agent-live-probe"),
    );
    expect(() => assertTempRoot(path.join(os.tmpdir(), "unexpected-root"))).toThrow(
      "Refusing unsafe co-agent live E2E path",
    );
    expect(() =>
      assertTempRoot(path.join(os.tmpdir(), "nested", "pi-workflows-co-agent-live-x")),
    ).toThrow("Refusing unsafe co-agent live E2E path");
  });
});
