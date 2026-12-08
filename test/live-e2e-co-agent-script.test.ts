import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { assertTempRoot, parseArgs } from "../scripts/live-e2e-co-agent.mjs";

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

  it("allows help without a model", () => {
    expect(parseArgs(["--help"])).toMatchObject({ help: true, model: undefined });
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
