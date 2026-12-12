import { describe, expect, it } from "vitest";
import { coAgentInboxKeyFromTerminal } from "../src/state/co-agent.js";
import { coAgentInboxKeyOf } from "../src/workflows/co-agent/client.js";
import {
  CO_AGENT_KEY_MAX_LENGTH,
  CO_AGENT_LOGICAL_NAME_MAX,
  CO_AGENT_NAME_HASH_LENGTH,
  CO_AGENT_RUN_KEY_PREFIX,
  coAgentOrchestratorKey,
  coAgentSpawnName,
  sanitizeCoAgentKey,
} from "../src/workflows/co-agent/naming.js";

describe("coAgentSpawnName", () => {
  const input = { runId: "run-1", nodeId: "review", attemptId: "attempt-1" };

  it("is deterministic and leaves the co-agent prefix to the backend", () => {
    const name = coAgentSpawnName(input);
    expect(coAgentSpawnName(input)).toBe(name);
    expect(name.startsWith("co-agent-")).toBe(false);
    expect(`co-agent-${name}`.length).toBeLessThanOrEqual(32);
  });

  it("fits the logical budget with a readable slug", () => {
    const name = coAgentSpawnName({ ...input, nodeId: "deep-review-of-the-whole-change" });
    expect(name.length).toBeLessThanOrEqual(CO_AGENT_LOGICAL_NAME_MAX);
    expect(name.startsWith(`${name.slice(0, CO_AGENT_NAME_HASH_LENGTH)}-`)).toBe(true);
    expect(name).toContain("deep-review");
    expect(name).not.toMatch(/-$/);
  });

  it("separates every attempt and run by hash", () => {
    const base = coAgentSpawnName(input);
    const otherAttempt = coAgentSpawnName({ ...input, attemptId: "attempt-2" });
    const otherRun = coAgentSpawnName({ ...input, runId: "run-2" });
    const otherNode = coAgentSpawnName({ ...input, nodeId: "implement" });
    expect(new Set([base, otherAttempt, otherRun, otherNode]).size).toBe(4);
  });

  it("sanitises an unusable node id down to the hash", () => {
    const name = coAgentSpawnName({ ...input, nodeId: "!!!" });
    expect(name).toMatch(/^[0-9a-f]{8}$/);
  });

  it("normalises node ids to a lowercase slug", () => {
    const name = coAgentSpawnName({ ...input, nodeId: "Node/One  Two" });
    expect(name.slice(CO_AGENT_NAME_HASH_LENGTH + 1)).toBe("node-one-two");
  });
});

describe("coAgentOrchestratorKey", () => {
  it("prefixes the run id and stays filesystem-safe", () => {
    expect(coAgentOrchestratorKey("2026-12-07T19-00-00Z-demo-abcd1234")).toBe(
      `${CO_AGENT_RUN_KEY_PREFIX}2026-12-07T19-00-00Z-demo-abcd1234`,
    );
    expect(coAgentOrchestratorKey("2026-12-07T19:00:00Z-demo-abcd1234")).toBe(
      `${CO_AGENT_RUN_KEY_PREFIX}2026-12-07T19-00-00Z-demo-abcd1234`,
    );
    expect(coAgentOrchestratorKey("run with spaces/and:colons")).toBe(
      `${CO_AGENT_RUN_KEY_PREFIX}run-with-spaces-and-colons`,
    );
  });

  it("does not add the co-agent prefix", () => {
    expect(coAgentOrchestratorKey("run-1").startsWith("co-agent-")).toBe(false);
  });

  it("keeps concurrent runs apart", () => {
    expect(coAgentOrchestratorKey("run-1")).not.toBe(coAgentOrchestratorKey("run-2"));
  });

  it("rejects keys that cannot name a mailbox directory", () => {
    expect(() => coAgentOrchestratorKey("")).toThrow(/run id must be a non-empty string/);
    expect(() => sanitizeCoAgentKey("..")).toThrow(/Invalid co-agent key/);
    expect(() => sanitizeCoAgentKey("")).toThrow(/Invalid co-agent key/);
    expect(() => sanitizeCoAgentKey("a".repeat(CO_AGENT_KEY_MAX_LENGTH))).not.toThrow();
    expect(() => sanitizeCoAgentKey("a".repeat(CO_AGENT_KEY_MAX_LENGTH + 1))).toThrow(
      /at most 255 characters/,
    );
  });
});

describe("coAgentInboxKeyFromTerminal", () => {
  // The server is transport-free, so it derives the key itself. This parity case
  // pins that copy to the rule `pi-co-agent` actually applies, or the recorded
  // key could name a mailbox no worker drains.
  it("agrees with the co-agent client for every terminal shape", () => {
    const terminals = [
      { address: "herdr:1", name: undefined },
      { address: "herdr:1", name: "" },
      { address: "herdr:1", name: "co-agent-abcdef12-review" },
      { address: "herdr:1", name: "plain-shell" },
      { address: "machine/terminal 7", name: undefined },
      { address: "a.b_c-d", name: "co-agent-0011aabb-x" },
      { address: "a/b", name: "co-agent-9 9" },
    ];
    for (const terminal of terminals) {
      expect(
        coAgentInboxKeyFromTerminal({
          backendId: terminal.address,
          ...(terminal.name === undefined ? {} : { terminalName: terminal.name }),
        }),
      ).toBe(coAgentInboxKeyOf({ address: terminal.address, name: terminal.name }));
    }
  });
});
