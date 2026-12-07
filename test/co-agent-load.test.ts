import { describe, expect, it } from "vitest";
import {
  CoAgentRuntimeUnavailableError,
  loadCoAgentRuntime,
} from "../src/workflows/co-agent/load.js";

describe("loadCoAgentRuntime", () => {
  it("returns the runtime module when resolution succeeds", async () => {
    const runtime = await loadCoAgentRuntime();
    expect(typeof runtime.runCoAgentNode).toBe("function");
  });

  it("turns a missing transport module into a clear node error", async () => {
    const load = async (): Promise<never> => {
      throw new Error("Cannot find module '@hacooke/pi-co-agent' imported from runtime.js");
    };

    const error = await loadCoAgentRuntime(load).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(CoAgentRuntimeUnavailableError);
    expect((error as Error).name).toBe("CoAgentRuntimeUnavailableError");
    expect((error as Error).message).toContain("require the @hacooke/pi-co-agent runtime");
    // The raw resolution failure is preserved as diagnostic detail.
    expect((error as Error).message).toContain("Cannot find module '@hacooke/pi-co-agent'");
    expect((error as Error).message).not.toBe("Cannot find module '@hacooke/pi-co-agent'");
  });
});
