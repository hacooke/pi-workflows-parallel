import { describe, expect, it } from "vitest";
import {
  CO_AGENT_CLOSE_OUTPUT_SCHEMA,
  coAgentAttemptList,
  type CoAgentCloseOutput,
} from "../src/state/co-agent.js";
import { parseCliArgs } from "../src/viewer/cli.js";
import {
  coAgentAttemptListJson,
  coAgentCloseOutputJson,
  renderCoAgentAttemptList,
  renderCoAgentCloseReceipt,
} from "../src/viewer/co-agent-output.js";

describe("pi-workflows co-agent command arguments", () => {
  it("parses list and close", () => {
    expect(parseCliArgs(["co-agent", "list"])).toMatchObject({
      command: "co-agent",
      coAgentAction: "list",
      openOnly: false,
      json: false,
    });
    expect(parseCliArgs(["co-agent", "list", "run-1", "--open", "--json"])).toMatchObject({
      coAgentAction: "list",
      runId: "run-1",
      openOnly: true,
      json: true,
    });
    expect(
      parseCliArgs(["co-agent", "close", "run-1", "fixer", "attempt-1", "--reason", "dead worker"]),
    ).toMatchObject({
      coAgentAction: "close",
      runId: "run-1",
      nodeId: "fixer",
      attemptId: "attempt-1",
      reason: "dead worker",
    });
    expect(parseCliArgs(["co-agent", "close", "run-1", "fixer"]).attemptId).toBeUndefined();
  });

  it("parses adopt and retry with their required confirmation flags", () => {
    expect(
      parseCliArgs([
        "co-agent",
        "adopt",
        "run-1",
        "fixer",
        "attempt-1",
        "--backend",
        "terminal-1",
        "--yes",
      ]),
    ).toMatchObject({
      coAgentAction: "adopt",
      runId: "run-1",
      nodeId: "fixer",
      attemptId: "attempt-1",
      backendId: "terminal-1",
      confirmed: true,
    });
    expect(
      parseCliArgs(["co-agent", "retry", "run-1", "fixer", "attempt-1", "--yes", "--json"]),
    ).toMatchObject({
      coAgentAction: "retry",
      attemptId: "attempt-1",
      confirmed: true,
      json: true,
    });
    expect(
      parseCliArgs([
        "co-agent",
        "retry",
        "run-1",
        "fixer",
        "attempt-1",
        "--reason",
        "worker is gone",
        "--yes",
      ]).reason,
    ).toBe("worker is gone");
  });

  it("rejects an incomplete or contradictory call", () => {
    expect(() => parseCliArgs(["co-agent"])).toThrow(/list, close, adopt, or retry/);
    expect(() => parseCliArgs(["co-agent", "adopt"])).toThrow(/<runId> <nodeId> <attemptId>/);
    expect(() => parseCliArgs(["co-agent", "adopt", "run-1", "fixer", "attempt-1"])).toThrow(
      /--backend/,
    );
    expect(() =>
      parseCliArgs(["co-agent", "retry", "run-1", "fixer", "attempt-1", "--backend", "terminal-1"]),
    ).toThrow(/does not accept --backend/);
    expect(() =>
      parseCliArgs(["co-agent", "adopt", "run-1", "fixer", "attempt-1", "--open"]),
    ).toThrow(/--open/);
    expect(() =>
      parseCliArgs(["co-agent", "retry", "run-1", "fixer", "attempt-1", "--backend"]),
    ).toThrow(/requires a value/);
    expect(() => parseCliArgs(["co-agent", "list", "--yes"])).toThrow(/--yes/);
    expect(() => parseCliArgs(["view", "run-1", "--yes"])).toThrow(/only for co-agent/);
    expect(() => parseCliArgs(["co-agent", "list", "run-1", "run-2"])).toThrow(/one run id/);
    expect(() => parseCliArgs(["co-agent", "list", "--reason", "why"])).toThrow(/--reason/);
    // A silently dropped flag is worse than a refusal: adopt writes no reason,
    // so the operator is told instead of losing the text they typed.
    expect(() =>
      parseCliArgs([
        "co-agent",
        "adopt",
        "run-1",
        "fixer",
        "attempt-1",
        "--backend",
        "terminal-1",
        "--reason",
        "why",
      ]),
    ).toThrow("co-agent adopt does not accept --reason");
    expect(() => parseCliArgs(["co-agent", "close", "run-1"])).toThrow(/<runId> <nodeId>/);
    expect(() => parseCliArgs(["co-agent", "close", "run-1", "fixer", "a", "b"])).toThrow(
      /<runId> <nodeId>/,
    );
    expect(() => parseCliArgs(["co-agent", "close", "run-1", "fixer", "--open"])).toThrow(/--open/);
    expect(() => parseCliArgs(["co-agent", "list", "--reason"])).toThrow(/requires a value/);
    expect(() => parseCliArgs(["view", "--json"])).toThrow(/--json/);
    // A flag only one command consumes is refused everywhere else.
    expect(() => parseCliArgs(["runs", "--reason", "why"])).toThrow(/only for co-agent/);
    expect(() => parseCliArgs(["view", "run-1", "--open"])).toThrow(/only for co-agent/);
    expect(() => parseCliArgs(["server", "status", "--open"])).toThrow(/only for co-agent/);
    expect(() => parseCliArgs(["state", "status", "--reason", "why"])).toThrow(/only for co-agent/);
  });
});

describe("pi-workflows co-agent output", () => {
  const attempt = {
    runId: "run-1",
    attemptId: "attempt-1",
    nodeId: "fixer",
    launchStatus: "launched" as const,
    terminalName: "co-agent-attempt-1",
    orchestratorKey: "pi-workflows-run-run-1",
    backendId: "backend-1",
    reminderCount: 2,
    lastReminderAt: 1_700_000_000_000,
    error: "worker went idle\nwithout a report",
    updatedAt: 1_700_000_000_500,
  };

  it("prints every operator field for a retained attempt", () => {
    const text = renderCoAgentAttemptList(
      coAgentAttemptList({ runId: "run-1", runStatus: "completed", attempts: [attempt] }),
    );
    expect(text).toContain("run=run-1 status=completed openAttempts=1 purgeUnblocked=no");
    expect(text).toContain(
      "node=fixer attempt=attempt-1 launch=launched terminal=co-agent-attempt-1 backend=backend-1",
    );
    expect(text).toContain(
      "report=none reminders=2 retained=yes ambiguous=no closed=no closable=yes",
    );
    expect(text).toContain("lastReminder=2023-11-14T22:13:20.000Z");
    expect(text).toContain("error=worker went idle without a report");
  });

  it("prints the child Pi session identity and says when it was never reported", () => {
    const text = renderCoAgentAttemptList(
      coAgentAttemptList({
        runId: "run-1",
        runStatus: "completed",
        attempts: [
          {
            ...attempt,
            sessionKey: "build",
            sessionId: "piw-co-agent-0123456789abcdef0123456789abcdef",
            sessionDir: "/tmp/piw/co-agent-sessions/run-1",
            sessionFile: "/tmp/piw/co-agent-sessions/run-1/file.jsonl",
            sessionFileAvailable: true,
          },
          { ...attempt, attemptId: "attempt-2", sessionId: "piw-co-agent-feedface" },
        ],
      }),
    );
    expect(text).toContain(
      "session=piw-co-agent-0123456789abcdef0123456789abcdef " +
        "dir=/tmp/piw/co-agent-sessions/run-1 file=/tmp/piw/co-agent-sessions/run-1/file.jsonl " +
        "status=available key=build",
    );
    expect(text).toContain("resume=pi --session /tmp/piw/co-agent-sessions/run-1/file.jsonl");
    // Degraded identity: the id is printed, the missing file is stated.
    expect(text).toContain(
      "session=piw-co-agent-feedface dir=unknown file=not reported status=unavailable",
    );
  });

  it("shows a refusal and an empty run without inventing an attempt", () => {
    const blocked = renderCoAgentAttemptList(
      coAgentAttemptList({
        runId: "run-2",
        runStatus: "running",
        attempts: [attempt],
      }),
    );
    expect(blocked).toContain("closable=no");
    expect(blocked).toContain("blocked=Co-agent attempt attempt-1 on run run-1");
    const empty = renderCoAgentAttemptList(
      coAgentAttemptList({ runId: "run-3", runStatus: "completed", attempts: [] }),
    );
    expect(empty).toContain("No co-agent attempts.");
  });

  it("prints the close receipt with the worker identity, purge, and kill limit", () => {
    const output: CoAgentCloseOutput = {
      schema: CO_AGENT_CLOSE_OUTPUT_SCHEMA,
      receipt: {
        schema: "pi-workflows.co-agent-close-receipt.v1",
        runId: "run-1",
        nodeId: "fixer",
        attemptId: "attempt-1",
        launchStatus: "closed",
        alreadyClosed: false,
        reason: "closed by operator",
        terminalName: "co-agent-attempt-1",
        backendId: null,
        orchestratorKey: "pi-workflows-run-run-1",
        openAttemptCount: 0,
        purgeUnblocked: true,
      },
      purge: { status: "purged", inboxKey: "pi-workflows-run-run-1" },
    };
    const text = renderCoAgentCloseReceipt(output);
    expect(text).toContain(
      "closed run=run-1 node=fixer attempt=attempt-1 launch=closed openAttempts=0 purgeUnblocked=yes",
    );
    expect(text).toContain("reason=closed by operator");
    expect(text).toContain("worker: terminal=co-agent-attempt-1 backend=unknown");
    expect(text).toContain("inbox: purged pi-workflows-run-run-1");
    expect(text).toContain("never kills, interrupts, or adopts a worker");

    const closed = renderCoAgentCloseReceipt({
      ...output,
      receipt: { ...output.receipt, alreadyClosed: true, reason: null },
    });
    expect(closed).toContain("already closed run=run-1");

    // A skip and a failure each say so; neither may read as a purge.
    expect(
      renderCoAgentCloseReceipt({
        ...output,
        purge: {
          status: "skipped",
          inboxKey: "pi-workflows-run-run-1",
          reason: "other open co-agent attempts remain: 1",
        },
      }),
    ).toContain(
      "inbox: not purged (pi-workflows-run-run-1): other open co-agent attempts remain: 1",
    );
    expect(
      renderCoAgentCloseReceipt({
        ...output,
        purge: { status: "failed", inboxKey: "pi-workflows-run-run-1", error: "store\nlost" },
      }),
    ).toContain("inbox: purge failed for pi-workflows-run-run-1: store lost");
  });

  it("prints the JSON forms as the values it was handed", () => {
    const receipts = [
      coAgentAttemptList({ runId: "run-1", runStatus: "completed", attempts: [attempt] }),
    ];
    expect(JSON.parse(coAgentAttemptListJson(receipts))).toEqual(receipts);

    const output: CoAgentCloseOutput = {
      schema: CO_AGENT_CLOSE_OUTPUT_SCHEMA,
      receipt: {
        schema: "pi-workflows.co-agent-close-receipt.v1",
        runId: "run-1",
        nodeId: "fixer",
        attemptId: "attempt-1",
        launchStatus: "closed",
        alreadyClosed: false,
        reason: null,
        terminalName: "co-agent-attempt-1",
        backendId: "backend-1",
        orchestratorKey: "pi-workflows-run-run-1",
        openAttemptCount: 0,
        purgeUnblocked: true,
      },
      purge: { status: "purged", inboxKey: "pi-workflows-run-run-1" },
    };
    expect(JSON.parse(coAgentCloseOutputJson(output))).toEqual(output);
  });
});
