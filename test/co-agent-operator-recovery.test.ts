import { describe, expect, it } from "vitest";
import {
  CO_AGENT_ADOPT_RECEIPT_SCHEMA,
  CO_AGENT_RETRY_RECEIPT_SCHEMA,
  coAgentAdoptRefusal,
  coAgentAttemptHash,
  coAgentAttemptToken,
  coAgentRetryRefusal,
  coAgentTerminalMatchesAttempt,
  isCoAgentAdoptReceipt,
  isCoAgentRetryReceipt,
  isCoAgentWorkerProof,
  type CoAgentWorkerProof,
} from "../src/state/co-agent.js";

const identity = {
  runId: "run-1",
  nodeId: "fixer",
  attemptId: "attempt-1",
};

const terminalName = `${coAgentAttemptToken(identity)}-fixer`;

const proof = (overrides: Partial<CoAgentWorkerProof> = {}): CoAgentWorkerProof => ({
  checkedScopes: ["children", "co-agents"],
  candidates: [],
  observedAt: "2026-12-12T12:00:00.000Z",
  ...overrides,
});

describe("co-agent attempt identity", () => {
  it("keeps one deterministic token and reads the token a stored name carries", () => {
    expect(coAgentAttemptToken(identity)).toMatch(/^[0-9a-f]{8}$/);
    expect(coAgentAttemptToken(identity)).toBe(
      coAgentAttemptToken({ ...identity, runId: "run-1", nodeId: "fixer" }),
    );
    expect(coAgentAttemptToken({ ...identity, attemptId: "attempt-2" })).not.toBe(
      coAgentAttemptToken(identity),
    );
    expect(coAgentAttemptHash({ ...identity, terminalName })).toBe(coAgentAttemptToken(identity));
    // A stored name is authoritative: a different identity in the same row does
    // not rewrite the token the backend already returned.
    expect(
      coAgentAttemptHash({ ...identity, attemptId: "other", terminalName: "abcdef12-fixer" }),
    ).toBe("abcdef12");
  });

  it("matches the persisted name or the attempt hash, and nothing else", () => {
    expect(coAgentTerminalMatchesAttempt({ ...identity, terminalName }, terminalName)).toBe(true);
    expect(
      coAgentTerminalMatchesAttempt(
        { ...identity, terminalName: "co-agent-foreign" },
        `co-agent-${coAgentAttemptToken(identity)}-fixer`,
      ),
    ).toBe(true);
    expect(
      coAgentTerminalMatchesAttempt(
        { ...identity, terminalName: "co-agent-foreign" },
        "co-agent-other",
      ),
    ).toBe(false);
    expect(coAgentTerminalMatchesAttempt({ ...identity, terminalName }, "")).toBe(false);
  });
});

describe("co-agent operator adopt rule", () => {
  const base = {
    runId: "run-1",
    nodeId: "fixer",
    attemptId: "attempt-1",
    launchStatus: "ambiguous" as const,
    storedTerminalName: terminalName,
    storedBackendId: null,
    hasReport: false,
    observedBackendId: "backend-1",
    observedTerminalName: terminalName,
    observedState: "live",
  };

  it("allows a live worker that carries the attempt identity", () => {
    expect(coAgentAdoptRefusal(base)).toBeNull();
    expect(
      coAgentAdoptRefusal({ ...base, launchStatus: "launching", storedBackendId: null }),
    ).toBeNull();
    expect(
      coAgentAdoptRefusal({
        ...base,
        launchStatus: "closed",
        storedBackendId: "backend-1",
        observedTerminalName: `co-agent-${coAgentAttemptToken(identity)}-fixer`,
      }),
    ).toBeNull();
  });

  it("refuses a claimed run, a non-live terminal, and a foreign terminal", () => {
    expect(coAgentAdoptRefusal({ ...base, claimedBy: "runner-1" })).toContain(
      "never overrides a run claim",
    );
    expect(coAgentAdoptRefusal({ ...base, observedState: "finished" })).toContain("not live");
    expect(coAgentAdoptRefusal({ ...base, observedTerminalName: "co-agent-other" })).toContain(
      "does not match the stored terminal",
    );
  });

  it("refuses a reported attempt, a second worker, and a worker another attempt records", () => {
    expect(coAgentAdoptRefusal({ ...base, hasReport: true })).toContain(
      "already holds an accepted report",
    );
    expect(
      coAgentAdoptRefusal({
        ...base,
        launchStatus: "adopted",
        storedBackendId: "backend-2",
      }),
    ).toContain("one attempt owns one worker");
    expect(
      coAgentAdoptRefusal({
        ...base,
        launchStatus: "closed",
        storedBackendId: "backend-2",
      }),
    ).toContain("rebinding a different identity");
    expect(coAgentAdoptRefusal({ ...base, otherAttemptId: "attempt-2" })).toContain(
      "Cross-attempt adoption",
    );
    // The same recorded worker is a reported no-op, not a conflict: the caller
    // still sees the exact identity it asked about.
    expect(
      coAgentAdoptRefusal({
        ...base,
        launchStatus: "adopted",
        storedBackendId: "backend-1",
      }),
    ).toBeNull();
  });
});

describe("co-agent operator retry rule", () => {
  const base = {
    runId: "run-1",
    nodeId: "fixer",
    attemptId: "attempt-1",
    launchStatus: "ambiguous" as const,
    hasReport: false,
    proof: proof(),
  };

  it("allows a dead attempt with complete proof and only gone workers", () => {
    expect(coAgentRetryRefusal(base)).toBeNull();
    expect(coAgentRetryRefusal({ ...base, launchStatus: "launching" })).toBeNull();
    expect(coAgentRetryRefusal({ ...base, launchStatus: "closed" })).toBeNull();
    expect(
      coAgentRetryRefusal({
        ...base,
        proof: proof({
          candidates: [
            { backendId: "backend-1", terminalName: "one", state: "finished" },
            { backendId: "backend-2", terminalName: "two", state: "killed" },
          ],
        }),
      }),
    ).toBeNull();
  });

  it("refuses a claimed run, a report, and a confirmed worker", () => {
    expect(coAgentRetryRefusal({ ...base, claimedBy: "runner-1" })).toContain(
      "never overrides a run claim",
    );
    expect(coAgentRetryRefusal({ ...base, hasReport: true })).toContain(
      "already holds an accepted report",
    );
    expect(coAgentRetryRefusal({ ...base, launchStatus: "launched" })).toContain(
      "records a confirmed worker",
    );
    expect(coAgentRetryRefusal({ ...base, launchStatus: "adopted" })).toContain(
      "records a confirmed worker",
    );
  });

  it("refuses an incomplete scope, a live worker, and an unproved state", () => {
    expect(
      coAgentRetryRefusal({
        ...base,
        proof: proof({ checkedScopes: ["children"] }),
      }),
    ).toContain("co-agents scope was not checked");
    expect(
      coAgentRetryRefusal({
        ...base,
        proof: proof({
          candidates: [{ backendId: "backend-1", terminalName: "one", state: "live" }],
        }),
      }),
    ).toContain("is live");
    expect(
      coAgentRetryRefusal({
        ...base,
        proof: proof({
          candidates: [{ backendId: "backend-1", terminalName: "one", state: "unknown" }],
        }),
      }),
    ).toContain("does not prove it is gone");
  });

  it("reports an already closed attempt with a report as a no-write settlement", () => {
    expect(coAgentRetryRefusal({ ...base, launchStatus: "closed", hasReport: true })).toBeNull();
  });
});

describe("co-agent operator recovery receipts", () => {
  const adopt = {
    schema: CO_AGENT_ADOPT_RECEIPT_SCHEMA,
    runId: "run-1",
    nodeId: "fixer",
    attemptId: "attempt-1",
    launchStatus: "adopted" as const,
    previousLaunchStatus: "ambiguous" as const,
    alreadyAdopted: false,
    terminalName,
    backendId: "backend-1",
    inboxKey: "co-agent-inbox",
    observedState: "live" as const,
    observedAt: "2026-12-12T12:00:00.000Z",
    orchestratorKey: "pi-workflows-run-run-1",
    openAttemptCount: 1,
    purgeUnblocked: false,
  };

  const retry = {
    schema: CO_AGENT_RETRY_RECEIPT_SCHEMA,
    runId: "run-1",
    nodeId: "fixer",
    attemptId: "attempt-1",
    launchStatus: "closed" as const,
    previousLaunchStatus: "ambiguous" as const,
    alreadySettled: false,
    reason: "retried by operator",
    terminalName,
    backendId: null,
    orchestratorKey: "pi-workflows-run-run-1",
    openAttemptCount: 0,
    purgeUnblocked: true,
    workerProof: proof(),
  };

  it("accepts the shaped receipts and rejects another identity", () => {
    expect(isCoAgentAdoptReceipt(adopt, identity)).toBe(true);
    expect(isCoAgentAdoptReceipt(adopt, { ...identity, backendId: "other" })).toBe(false);
    expect(isCoAgentAdoptReceipt({ ...adopt, observedState: "finished" })).toBe(false);
    expect(isCoAgentRetryReceipt(retry, identity)).toBe(true);
    expect(isCoAgentRetryReceipt(retry, { ...identity, attemptId: "other" })).toBe(false);
    expect(isCoAgentRetryReceipt({ ...retry, launchStatus: "ambiguous" })).toBe(false);
    expect(isCoAgentRetryReceipt({ ...retry, workerProof: { checkedScopes: ["children"] } })).toBe(
      false,
    );
    expect(isCoAgentWorkerProof(proof())).toBe(true);
  });
});
