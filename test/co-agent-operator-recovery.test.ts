import { describe, expect, it } from "vitest";
import {
  CO_AGENT_ADOPT_RECEIPT_SCHEMA,
  CO_AGENT_RETRY_RECEIPT_SCHEMA,
  coAgentAdoptRefusal,
  coAgentAdoptedInboxKey,
  coAgentAttemptHash,
  coAgentAttemptToken,
  coAgentInboxKeyFromTerminal,
  coAgentProofIsStale,
  coAgentRetryRefusal,
  coAgentRunClaim,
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
    expect(
      coAgentAdoptRefusal({
        ...base,
        claim: { ownerId: "runner-1", expiresAt: Date.now() + 60_000 },
      }),
    ).toContain("never overrides a live run claim");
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
    ).toContain("already records a confirmed worker");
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
    expect(
      coAgentRetryRefusal({
        ...base,
        claim: { ownerId: "runner-1", expiresAt: Date.now() + 60_000 },
      }),
    ).toContain("never overrides a live run claim");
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

describe("co-agent operator claim rule", () => {
  const now = 1_700_000_000_000;
  const adoptBase = {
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
  const retryBase = {
    runId: "run-1",
    nodeId: "fixer",
    attemptId: "attempt-1",
    launchStatus: "ambiguous" as const,
    hasReport: false,
    proof: proof(),
  };

  it("reads a live lease as a claim and an expired one as unclaimed", () => {
    expect(coAgentRunClaim({ ownerId: "runner-1", expiresAt: now + 1 }, now)).toEqual({
      ownerId: "runner-1",
      expiresAt: now + 1,
    });
    // A crashed runner leaves its owner id behind with an expired lease. Claim
    // acquisition tolerates that state, so the operator rule must too, or the
    // crash case is the one case adopt and retry can never repair.
    expect(coAgentRunClaim({ ownerId: "dead-runner", expiresAt: now }, now)).toBeNull();
    expect(coAgentRunClaim({ ownerId: "dead-runner", expiresAt: now - 1 }, now)).toBeNull();
    expect(coAgentRunClaim({ ownerId: null, expiresAt: now + 1 }, now)).toBeNull();
    expect(coAgentRunClaim({ ownerId: "", expiresAt: now + 1 }, now)).toBeNull();
    // An owner without an expiry is still a claim: nothing proves it gone.
    expect(coAgentRunClaim({ ownerId: "runner-1", expiresAt: null }, now)).toEqual({
      ownerId: "runner-1",
      expiresAt: null,
    });
    expect(coAgentRunClaim({ ownerId: "runner-1" }, now)).toEqual({
      ownerId: "runner-1",
      expiresAt: null,
    });
    expect(coAgentRunClaim({ ownerId: 7, expiresAt: "soon" }, now)).toBeNull();
    expect(coAgentRunClaim({ ownerId: "runner-1", expiresAt: "soon" }, now)).toEqual({
      ownerId: "runner-1",
      expiresAt: null,
    });
  });

  it("names the lease expiry and the actionable next step in both refusals", () => {
    const claim = { ownerId: "runner-1", expiresAt: now + 60_000 };
    for (const refusal of [
      coAgentAdoptRefusal({ ...adoptBase, claim }),
      coAgentRetryRefusal({ ...retryBase, claim }),
    ]) {
      expect(refusal).toContain("is still claimed by runner-1 until 2023-11-14T22:14:20.000Z");
      expect(refusal).toContain("wait until its lease expires");
      expect(refusal).toContain("never overrides a live run claim");
    }
    expect(
      coAgentAdoptRefusal({ ...adoptBase, claim: { ownerId: "runner-1", expiresAt: null } }),
    ).toContain("whose lease records no expiry");
  });
});

describe("co-agent worker proof staleness", () => {
  const retryBase = {
    runId: "run-1",
    nodeId: "fixer",
    attemptId: "attempt-1",
    launchStatus: "ambiguous" as const,
    hasReport: false,
    proof: proof(),
  };

  it("refuses a proof observed before the row's last transition", () => {
    const updatedAt = Date.parse("2026-12-12T12:00:00.000Z");
    expect(coAgentProofIsStale("2026-12-12T11:59:59.999Z", updatedAt)).toBe(true);
    expect(coAgentProofIsStale("2026-12-12T12:00:00.000Z", updatedAt)).toBe(false);
    expect(coAgentProofIsStale("2026-12-12T12:00:01.000Z", updatedAt)).toBe(false);
    expect(coAgentProofIsStale("not-a-time", updatedAt)).toBe(true);

    const refusal = coAgentRetryRefusal({
      ...retryBase,
      updatedAt,
      proof: proof({ observedAt: "2026-12-12T11:00:00.000Z" }),
    });
    expect(refusal).toContain("replayed or stale");
    expect(refusal).toContain("2026-12-12T12:00:00.000Z");
    expect(
      coAgentRetryRefusal({
        ...retryBase,
        updatedAt,
        proof: proof({ observedAt: "2026-12-12T12:00:05.000Z" }),
      }),
    ).toBeNull();
  });
});

describe("co-agent adopted inbox key", () => {
  it("derives the key a backend terminal reports under", () => {
    expect(coAgentInboxKeyFromTerminal({ backendId: "term-1" })).toBe("inbox-term-1");
    expect(coAgentInboxKeyFromTerminal({ backendId: "term-1", terminalName: "shell" })).toBe(
      "inbox-term-1",
    );
    expect(
      coAgentInboxKeyFromTerminal({ backendId: "term-1", terminalName: "co-agent-abc-fixer" }),
    ).toBe("co-agent-abc-fixer");
    expect(coAgentInboxKeyFromTerminal({ backendId: "a/b", terminalName: "co-agent-1 2" })).toBe(
      "co-agent-1-2",
    );
    expect(coAgentInboxKeyFromTerminal({ backendId: "terminal with spaces" })).toBe(
      "inbox-terminal-with-spaces",
    );
  });

  it("keeps the recorded key of a renamed worker and derives one only when absent", () => {
    // A worker resolves its inbox key once, from its spawn name, so the row's
    // recorded key is the mailbox it drains even after it is renamed.
    expect(
      coAgentAdoptedInboxKey({
        backendId: "backend-1",
        terminalName: "co-agent-renamed-fixer",
        recordedBackendId: "backend-1",
        recordedInboxKey: "co-agent-spawned-fixer",
      }),
    ).toBe("co-agent-spawned-fixer");
    expect(
      coAgentAdoptedInboxKey({
        backendId: "backend-1",
        terminalName: "co-agent-renamed-fixer",
        recordedBackendId: "backend-2",
        recordedInboxKey: "co-agent-spawned-fixer",
      }),
    ).toBe("co-agent-renamed-fixer");
    expect(
      coAgentAdoptedInboxKey({
        backendId: "backend-1",
        terminalName: "co-agent-renamed-fixer",
        recordedBackendId: "backend-1",
        recordedInboxKey: null,
      }),
    ).toBe("co-agent-renamed-fixer");
    expect(coAgentAdoptedInboxKey({ backendId: "backend-1", recordedInboxKey: "co-agent-x" })).toBe(
      "inbox-backend-1",
    );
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
    previousError: null,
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
    expect(isCoAgentRetryReceipt({ ...retry, previousError: 7 })).toBe(false);
    expect(isCoAgentWorkerProof(proof())).toBe(true);
  });
});
