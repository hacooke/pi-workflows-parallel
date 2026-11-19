import { describe, expect, it } from "vitest";
import { coAgentTerminalName } from "../src/herdr/co-agent-adapter.js";

/** The herdr terminal-name rule from `hc schema`/`hc run` validation. */
const HERDR_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,31}$/u;

describe("coAgentTerminalName", () => {
  it("produces a name herdr accepts for a timestamped run id", () => {
    const name = coAgentTerminalName(
      "20261119T191321549Z-co-agent-minimal-8fc16c88",
      "run-co-agent",
      "a1b2c3d4-e5f6-7890-abcd-ef0123456789",
    );
    expect(name).toMatch(HERDR_NAME_PATTERN);
    expect(name.startsWith("co-agent-")).toBe(true);
  });

  it("lowercases uppercase letters from ISO-timestamp run ids", () => {
    const name = coAgentTerminalName("20261119T191321549Z-run", "node", "attempt");
    expect(name).not.toMatch(/[A-Z]/u);
  });

  it("strips characters herdr rejects", () => {
    const name = coAgentTerminalName("run id/with:bad*chars", "node", "attempt");
    expect(name).toMatch(HERDR_NAME_PATTERN);
  });

  it("caps the name at 32 characters", () => {
    const name = coAgentTerminalName(
      "20261119T191321549Z-co-agent-minimal-8fc16c88",
      "run-co-agent",
      "a1b2c3d4-e5f6-7890-abcd-ef0123456789",
    );
    expect(name.length).toBe(32);
  });

  it("keeps a stable run-and-node prefix across attempts", () => {
    // reconcileAttempt matches stored names by the run-and-node prefix.
    const prefix = coAgentTerminalName(
      "20261119T191321549Z-co-agent-minimal-8fc16c88",
      "run-co-agent",
      "",
    );
    const first = coAgentTerminalName(
      "20261119T191321549Z-co-agent-minimal-8fc16c88",
      "run-co-agent",
      "a1b2c3d4-e5f6-7890-abcd-ef0123456789",
    );
    const second = coAgentTerminalName(
      "20261119T191321549Z-co-agent-minimal-8fc16c88",
      "run-co-agent",
      "99999999-9999-9999-9999-999999999999",
    );
    expect(first.startsWith(prefix)).toBe(true);
    expect(second.startsWith(prefix)).toBe(true);
  });

  it("returns a valid name for short inputs", () => {
    const name = coAgentTerminalName("r1", "n1", "a1");
    expect(name).toMatch(HERDR_NAME_PATTERN);
    expect(name).toBe("co-agent-r1-n1-a1");
  });
});
