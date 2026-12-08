import { describe, expect, it, vi } from "vitest";
import {
  CO_AGENT_ATTEMPT_LIST_SCHEMA,
  CO_AGENT_CLOSE_RECEIPT_SCHEMA,
  coAgentAttemptList,
  type CoAgentAttemptList,
  type CoAgentCloseReceipt,
  type CoAgentInboxPurgeOutcome,
} from "../src/state/co-agent.js";
import {
  main,
  parseCliArgs,
  runCoAgentCommand,
  readCoAgentAttemptLists,
  type CoAgentOperatorClient,
} from "../src/viewer/cli.js";
import { makeTempDir } from "./helpers.js";

const attemptRow = {
  runId: "run-1",
  attemptId: "attempt-1",
  nodeId: "fixer",
  launchStatus: "launched" as const,
  terminalName: "co-agent-attempt-1",
  backendId: "backend-1",
  reminderCount: 0,
  updatedAt: 1_700_000_000_000,
};

function receiptFor(runId: string, attemptId: string): CoAgentAttemptList {
  return coAgentAttemptList({
    runId,
    runStatus: "completed",
    attempts: [{ ...attemptRow, runId, attemptId }],
  });
}

const closedReceipt = (overrides: Partial<CoAgentCloseReceipt> = {}): CoAgentCloseReceipt => ({
  schema: CO_AGENT_CLOSE_RECEIPT_SCHEMA,
  runId: "run-1",
  nodeId: "fixer",
  attemptId: "attempt-1",
  launchStatus: "closed",
  alreadyClosed: false,
  reason: "closed by operator",
  terminalName: "co-agent-attempt-1",
  backendId: "backend-1",
  orchestratorKey: "pi-workflows-run-run-1",
  openAttemptCount: 0,
  purgeUnblocked: true,
  ...overrides,
});

/** Stub of the two client calls the operator command makes. */
function stubClient(options: {
  lists?: (runId: string, listOptions?: { openOnly?: boolean }) => Promise<CoAgentAttemptList>;
  close?: (request: {
    runId: string;
    nodeId: string;
    attemptId?: string;
  }) => Promise<CoAgentCloseReceipt>;
}): CoAgentOperatorClient {
  return {
    listCoAgentAttempts: async (runId, listOptions) =>
      await (options.lists?.(runId, listOptions) ??
        Promise.resolve(receiptFor(runId, "attempt-1"))),
    closeCoAgentAttempt: async (request) =>
      await (options.close?.(request) ?? Promise.resolve(closedReceipt())),
  } as CoAgentOperatorClient;
}

function captureStdout(): { text: () => string; restore: () => void } {
  let written = "";
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    written += String(chunk);
    return true;
  });
  return {
    text: () => written,
    restore: () => spy.mockRestore(),
  };
}

describe("pi-workflows co-agent list command", () => {
  it("prints one run's receipt as JSON and forwards the open filter", async () => {
    const calls: Array<{ runId: string; openOnly?: boolean }> = [];
    const client = stubClient({
      lists: async (runId, listOptions) => {
        calls.push({
          runId,
          ...(listOptions?.openOnly === undefined ? {} : { openOnly: listOptions.openOnly }),
        });
        return receiptFor(runId, "attempt-1");
      },
    });
    const stdout = captureStdout();
    try {
      await runCoAgentCommand(
        client,
        parseCliArgs(["co-agent", "list", "run-1", "--open", "--json"]),
      );
      expect(JSON.parse(stdout.text())).toEqual([receiptFor("run-1", "attempt-1")]);
      expect(calls).toEqual([{ runId: "run-1", openOnly: true }]);
    } finally {
      stdout.restore();
    }
  });

  it("aggregates every run and skips runs without a matching attempt", async () => {
    const client = stubClient({
      lists: async (runId) =>
        runId === "run-2"
          ? coAgentAttemptList({ runId, runStatus: "completed", attempts: [] })
          : receiptFor(runId, `attempt-${runId}`),
    });
    const stdout = captureStdout();
    try {
      await runCoAgentCommand(client, parseCliArgs(["co-agent", "list", "--json"]), {
        listRuns: async () =>
          [{ runId: "run-1" }, { runId: "run-2" }, { runId: "run-3" }, "not-a-run"] as never,
      });
      const printed = JSON.parse(stdout.text()) as CoAgentAttemptList[];
      expect(printed.map((receipt) => receipt.runId)).toEqual(["run-1", "run-3"]);
      expect(printed[0]?.schema).toBe(CO_AGENT_ATTEMPT_LIST_SCHEMA);
    } finally {
      stdout.restore();
    }
  });

  it("needs a run snapshot for the all-runs form", async () => {
    await expect(
      readCoAgentAttemptLists(stubClient({}), parseCliArgs(["co-agent", "list"]), undefined),
    ).rejects.toThrow(/Workflow run list is unavailable/);
  });

  it("prints one line-set per run, and says so when there is nothing to show", async () => {
    const stdout = captureStdout();
    try {
      await runCoAgentCommand(stubClient({}), parseCliArgs(["co-agent", "list", "run-1"]));
      expect(stdout.text()).toContain("run=run-1 status=completed openAttempts=1");
      expect(stdout.text()).toContain("attempt=attempt-1");

      stdout.restore();
      const empty = captureStdout();
      try {
        await runCoAgentCommand(stubClient({}), parseCliArgs(["co-agent", "list"]), {
          listRuns: async () => [] as never,
        });
        expect(empty.text()).toBe("No co-agent attempts found.\n");
      } finally {
        empty.restore();
      }
    } finally {
      // The first spy was already restored; restoring again is a no-op.
      stdout.restore();
    }
  });

  it("propagates a missing run instead of printing an empty list", async () => {
    const client = stubClient({
      lists: async () => {
        throw new Error("Workflow run not found: run-missing");
      },
    });
    await expect(
      runCoAgentCommand(client, parseCliArgs(["co-agent", "list", "run-missing"])),
    ).rejects.toThrow(/not found/);
  });
});

describe("pi-workflows co-agent close command", () => {
  it("purges the run inbox after the last open row closes", async () => {
    const purged: string[] = [];
    const stdout = captureStdout();
    try {
      await runCoAgentCommand(
        stubClient({}),
        parseCliArgs(["co-agent", "close", "run-1", "fixer"]),
        {
          purge: async (inboxKey): Promise<CoAgentInboxPurgeOutcome> => {
            purged.push(inboxKey);
            return { status: "purged", inboxKey };
          },
        },
      );
      expect(purged).toEqual(["pi-workflows-run-run-1"]);
      expect(stdout.text()).toContain("inbox: purged pi-workflows-run-run-1");
    } finally {
      stdout.restore();
    }
  });

  it("skips the purge while another attempt is still open", async () => {
    const purge = vi.fn();
    const stdout = captureStdout();
    try {
      await runCoAgentCommand(
        stubClient({
          close: async () => closedReceipt({ openAttemptCount: 1, purgeUnblocked: false }),
        }),
        parseCliArgs(["co-agent", "close", "run-1", "fixer", "attempt-1", "--json"]),
        { purge },
      );
      expect(purge).not.toHaveBeenCalled();
      const output = JSON.parse(stdout.text());
      expect(output.purge).toMatchObject({
        status: "skipped",
        inboxKey: "pi-workflows-run-run-1",
      });
      expect(output.purge.reason).toContain("other open co-agent attempts remain: 1");
      expect(output.receipt).toMatchObject({ alreadyClosed: false, launchStatus: "closed" });
    } finally {
      stdout.restore();
    }
  });

  it("reports a failed purge instead of claiming the inbox is gone", async () => {
    const stdout = captureStdout();
    try {
      await runCoAgentCommand(stubClient({}), parseCi(["run-1", "fixer"]), {
        purge: async (inboxKey) => ({ status: "failed", inboxKey, error: "store is locked" }),
      });
      expect(stdout.text()).toContain(
        "inbox: purge failed for pi-workflows-run-run-1: store is locked",
      );
    } finally {
      stdout.restore();
    }
  });

  it("reports an already closed row and still purges a terminal run", async () => {
    const purge = vi.fn(async (inboxKey: string) => ({ status: "purged" as const, inboxKey }));
    const stdout = captureStdout();
    try {
      await runCoAgentCommand(
        stubClient({ close: async () => closedReceipt({ alreadyClosed: true, reason: null }) }),
        parseCi(["run-1", "fixer", "attempt-1"]),
        { purge },
      );
      expect(stdout.text()).toContain("already closed run=run-1");
      expect(purge).toHaveBeenCalledWith("pi-workflows-run-run-1");
    } finally {
      stdout.restore();
    }
  });
});

function parseCi(positionals: string[]) {
  return parseCliArgs(["co-agent", "close", ...positionals]);
}

describe("pi-workflows co-agent CLI exit codes", () => {
  async function withHome<T>(home: string, run: () => Promise<T>): Promise<T> {
    const previous = process.env.HOME;
    process.env.HOME = home;
    try {
      return await run();
    } finally {
      if (previous === undefined) delete process.env.HOME;
      else process.env.HOME = previous;
    }
  }

  it("exits 1 for a missing run and 0 for an empty list", { timeout: 60_000 }, async () => {
    const home = await makeTempDir("pw-co-agent-cli");
    const stdout = captureStdout();
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      expect(await withHome(home, () => main(["co-agent", "list", "missing-run"]))).toBe(1);
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining("not found"));
    } finally {
      stdout.restore();
      stderr.mockRestore();
    }

    const emptyOut = captureStdout();
    try {
      expect(await withHome(home, () => main(["co-agent", "list"]))).toBe(0);
      expect(emptyOut.text()).toBe("No co-agent attempts found.\n");
    } finally {
      emptyOut.restore();
    }
  });
});
