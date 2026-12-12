import { describe, expect, it, vi } from "vitest";
import {
  CO_AGENT_ADOPT_RECEIPT_SCHEMA,
  CO_AGENT_ATTEMPT_LIST_SCHEMA,
  CO_AGENT_CLOSE_RECEIPT_SCHEMA,
  CO_AGENT_RETRY_RECEIPT_SCHEMA,
  coAgentAttemptList,
  coAgentAttemptToken,
  type CoAgentAdoptReceipt,
  type CoAgentAttemptList,
  type CoAgentAttemptRowInput,
  type CoAgentCloseReceipt,
  type CoAgentInboxPurgeOutcome,
  type CoAgentRetryReceipt,
  type CoAgentWorkerProof,
} from "../src/state/co-agent.js";
import {
  main,
  parseCliArgs,
  runCoAgentCommand,
  readCoAgentAttemptLists,
  type CoAgentOperatorClient,
} from "../src/viewer/cli.js";
import type { CoAgentRecoveryTransport } from "../src/viewer/co-agent-recovery.js";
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

function receiptFor(
  runId: string,
  attemptId: string,
  overrides: Partial<CoAgentAttemptRowInput> = {},
): CoAgentAttemptList {
  return coAgentAttemptList({
    runId,
    runStatus: "completed",
    attempts: [
      {
        ...attemptRow,
        runId,
        attemptId,
        orchestratorKey: `pi-workflows-run-${runId}`,
        ...overrides,
      },
    ],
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

describe("pi-workflows co-agent adopt command", () => {
  const adoptReceipt = (overrides: Partial<CoAgentAdoptReceipt> = {}): CoAgentAdoptReceipt => ({
    schema: CO_AGENT_ADOPT_RECEIPT_SCHEMA,
    runId: "run-1",
    nodeId: "fixer",
    attemptId: "attempt-1",
    launchStatus: "adopted",
    previousLaunchStatus: "launching",
    alreadyAdopted: false,
    terminalName: "co-agent-attempt-1",
    backendId: "backend-1",
    inboxKey: "inbox-1",
    observedState: "live",
    observedAt: "2026-12-12T12:00:00.000Z",
    orchestratorKey: "pi-workflows-run-run-1",
    openAttemptCount: 1,
    purgeUnblocked: false,
    ...overrides,
  });

  function recoveryClient(options: {
    listStatus?: CoAgentAttemptRowInput["launchStatus"];
    adopt?: (request: {
      runId: string;
      nodeId: string;
      attemptId: string;
      backendId: string;
      terminalName: string;
      observedAt: string;
    }) => Promise<CoAgentAdoptReceipt>;
    retry?: (request: {
      runId: string;
      nodeId: string;
      attemptId: string;
      workerProof: CoAgentWorkerProof;
    }) => Promise<CoAgentRetryReceipt>;
    listAttempt?: CoAgentAttemptList;
  }): CoAgentOperatorClient {
    return {
      listCoAgentAttempts: async () =>
        await Promise.resolve(
          options.listAttempt ??
            receiptFor("run-1", "attempt-1", {
              launchStatus: options.listStatus ?? "launching",
            }),
        ),
      closeCoAgentAttempt: async () => await Promise.resolve(closedReceipt()),
      adoptCoAgentAttempt: async (request) =>
        await (options.adopt?.(request) ?? Promise.resolve(adoptReceipt())),
      retryCoAgentAttempt: async (request) =>
        await (options.retry?.(request) ?? Promise.resolve(retryReceipt())),
    } as CoAgentOperatorClient;
  }

  function transport(options: {
    getTerminal?: { ok: true; value: { address: string; name?: string; state: string } };
    children?: { ok: true; value: Array<{ address: string; name?: string; state: string }> };
    all?: { ok: true; value: Array<{ address: string; name?: string; state: string }> };
    childrenFail?: string;
  }): CoAgentRecoveryTransport {
    return {
      getTerminal: async (backendId) =>
        await Promise.resolve(
          (options.getTerminal ?? {
            ok: true,
            value: { address: backendId, name: "co-agent-attempt-1", state: "live" },
          }) as never,
        ),
      listChildren: async () =>
        await Promise.resolve(
          (options.childrenFail === undefined
            ? (options.children ?? { ok: true, value: [] })
            : { ok: false, error: options.childrenFail }) as never,
        ),
      list: async () => await Promise.resolve((options.all ?? { ok: true, value: [] }) as never),
    };
  }

  const parseAdopt = (extra: string[] = []) =>
    parseCliArgs([
      "co-agent",
      "adopt",
      "run-1",
      "fixer",
      "attempt-1",
      "--backend",
      "backend-1",
      ...extra,
    ]);

  it("binds a live matching terminal and prints the exact worker", async () => {
    const requests: Array<{ backendId: string; terminalName: string }> = [];
    const stdout = captureStdout();
    try {
      await runCoAgentCommand(
        recoveryClient({
          adopt: async (request) => {
            requests.push(request);
            return adoptReceipt();
          },
        }),
        parseAdopt(["--yes"]),
        { transport: transport({}) },
      );
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        backendId: "backend-1",
        terminalName: "co-agent-attempt-1",
      });
      // The inbox key is the server's derivation, never a client field.
      expect(requests[0]).not.toHaveProperty("inboxKey");
      expect(stdout.text()).toContain(
        "adopted run=run-1 node=fixer attempt=attempt-1 launch=adopted previous=launching",
      );
      expect(stdout.text()).toContain("worker: terminal=co-agent-attempt-1 backend=backend-1");
      expect(stdout.text()).toContain("observed: state=live");
      expect(stdout.text()).toContain("was not started, interrupted, or killed");
    } finally {
      stdout.restore();
    }
  });

  it("requires --yes and shows the identity before it acts", async () => {
    const getTerminal = vi.fn();
    await expect(
      runCoAgentCommand(recoveryClient({}), parseAdopt(), {
        transport: { ...transport({}), getTerminal },
      }),
    ).rejects.toThrow(
      /Refusing to adopt without confirmation: run=run-1 node=fixer attempt=attempt-1 .*--yes/,
    );
    expect(getTerminal).not.toHaveBeenCalled();
  });

  it("refuses a terminal name from another attempt before the server write", async () => {
    const adopt = vi.fn();
    await expect(
      runCoAgentCommand(recoveryClient({ adopt }), parseAdopt(["--yes"]), {
        transport: transport({
          getTerminal: {
            ok: true,
            value: { address: "backend-1", name: "co-agent-foreign", state: "live" },
          },
        }),
      }),
    ).rejects.toThrow(/does not match attempt attempt-1/);
    expect(adopt).not.toHaveBeenCalled();
  });

  it("refuses a terminal that is not live", async () => {
    const adopt = vi.fn();
    await expect(
      runCoAgentCommand(recoveryClient({ adopt }), parseAdopt(["--yes"]), {
        transport: transport({
          getTerminal: {
            ok: true,
            value: { address: "backend-1", name: "co-agent-attempt-1", state: "finished" },
          },
        }),
      }),
    ).rejects.toThrow(/not live/);
    expect(adopt).not.toHaveBeenCalled();
  });

  it("refuses to adopt one of several live terminals that match the attempt", async () => {
    const adopt = vi.fn();
    const token = coAgentAttemptToken({
      runId: "run-1",
      nodeId: "fixer",
      attemptId: "attempt-1",
    });
    await expect(
      runCoAgentCommand(recoveryClient({ adopt }), parseAdopt(["--yes"]), {
        transport: transport({
          children: {
            ok: true,
            value: [{ address: "duplicate-backend", name: `${token}-fixer`, state: "live" }],
          },
        }),
      }),
    ).rejects.toThrow(/other live terminal\(s\) also match attempt attempt-1/);
    expect(adopt).not.toHaveBeenCalled();

    // A duplicate that is provably gone is not a second live worker.
    const stdout = captureStdout();
    try {
      await runCoAgentCommand(recoveryClient({}), parseAdopt(["--yes"]), {
        transport: transport({
          children: {
            ok: true,
            value: [{ address: "dead-backend", name: `${token}-fixer`, state: "killed" }],
          },
        }),
      });
      expect(stdout.text()).toContain("adopted run=run-1");
    } finally {
      stdout.restore();
    }
  });

  it("refuses to adopt when a listing scope cannot answer", async () => {
    const adopt = vi.fn();
    await expect(
      runCoAgentCommand(recoveryClient({ adopt }), parseAdopt(["--yes"]), {
        transport: transport({ childrenFail: "backend unavailable" }),
      }),
    ).rejects.toThrow(/could not prove that no second live worker exists/);
    expect(adopt).not.toHaveBeenCalled();
  });

  it("refuses a terminal the backend does not know", async () => {
    await expect(
      runCoAgentCommand(recoveryClient({}), parseAdopt(["--yes"]), {
        transport: {
          ...transport({}),
          getTerminal: async () => await Promise.resolve({ ok: false, error: "no such terminal" }),
        },
      }),
    ).rejects.toThrow(/does not know backend id backend-1/);
  });
});

/** One retry receipt fixture shared by the retry command cases. */
function retryReceipt(overrides: Partial<CoAgentRetryReceipt> = {}): CoAgentRetryReceipt {
  return {
    schema: CO_AGENT_RETRY_RECEIPT_SCHEMA,
    runId: "run-1",
    nodeId: "fixer",
    attemptId: "attempt-1",
    launchStatus: "closed",
    previousLaunchStatus: "ambiguous",
    alreadySettled: false,
    reason: "retried by operator; no live worker proved",
    previousError: null,
    terminalName: "co-agent-attempt-1",
    backendId: null,
    orchestratorKey: "pi-workflows-run-run-1",
    openAttemptCount: 0,
    purgeUnblocked: true,
    workerProof: {
      checkedScopes: ["children", "co-agents"],
      candidates: [],
      observedAt: "2026-12-12T12:00:00.000Z",
    },
    ...overrides,
  };
}

describe("pi-workflows co-agent retry command", () => {
  const parseRetry = (extra: string[] = []) =>
    parseCliArgs(["co-agent", "retry", "run-1", "fixer", "attempt-1", ...extra]);

  function retryClient(
    options: {
      retry?: (request: {
        runId: string;
        nodeId: string;
        attemptId: string;
        workerProof: CoAgentWorkerProof;
      }) => Promise<CoAgentRetryReceipt>;
      row?: CoAgentAttemptList;
    } = {},
  ): CoAgentOperatorClient {
    return {
      listCoAgentAttempts: async () =>
        await Promise.resolve(
          options.row ?? receiptFor("run-1", "attempt-1", { launchStatus: "ambiguous" }),
        ),
      closeCoAgentAttempt: async () => await Promise.resolve(closedReceipt()),
      adoptCoAgentAttempt: async () => await Promise.resolve({} as never),
      retryCoAgentAttempt: async (request) =>
        await (options.retry?.(request) ?? Promise.resolve(retryReceipt())),
    } as CoAgentOperatorClient;
  }

  it("settles a dead attempt, forwards the proof, and purges the inbox", async () => {
    const requests: Array<{ workerProof: CoAgentWorkerProof }> = [];
    const purged: string[] = [];
    const stdout = captureStdout();
    try {
      await runCoAgentCommand(
        retryClient({
          retry: async (request) => {
            requests.push(request);
            return retryReceipt();
          },
        }),
        parseRetry(["--yes"]),
        {
          transport: transportForRetry(),
          purge: async (inboxKey) => {
            purged.push(inboxKey);
            return { status: "purged", inboxKey };
          },
        },
      );
      expect(requests).toHaveLength(1);
      expect(requests[0]?.workerProof).toEqual({
        checkedScopes: ["children", "co-agents"],
        candidates: [],
        observedAt: expect.any(String),
      });
      expect(purged).toEqual(["pi-workflows-run-run-1"]);
      expect(stdout.text()).toContain(
        "settled run=run-1 node=fixer attempt=attempt-1 launch=closed previous=ambiguous",
      );
      expect(stdout.text()).toContain("proof: checked children+co-agents; no matching terminal");
      expect(stdout.text()).toContain("inbox: purged pi-workflows-run-run-1");
      expect(stdout.text()).toContain("next resume of this node creates a fresh attempt");
    } finally {
      stdout.restore();
    }
  });

  it("prints the row's earlier error next to the new reason", async () => {
    const stdout = captureStdout();
    try {
      await runCoAgentCommand(
        retryClient({
          retry: async () =>
            retryReceipt({
              reason: "operator checked the backend",
              previousError: "several workers matched",
            }),
        }),
        parseRetry(["--yes", "--reason", "operator checked the backend"]),
        { transport: transportForRetry() },
      );
      expect(stdout.text()).toContain("reason=operator checked the backend");
      expect(stdout.text()).toContain("previousError=several workers matched");
    } finally {
      stdout.restore();
    }
  });

  it("refuses without --yes and checks no backend scope first", async () => {
    const listChildren = vi.fn();
    await expect(
      runCoAgentCommand(retryClient(), parseRetry(), {
        transport: { ...transportForRetry(), listChildren },
      }),
    ).rejects.toThrow(/Refusing to retry without confirmation/);
    expect(listChildren).not.toHaveBeenCalled();
  });

  it("refuses a matching live worker and a partial backend answer", async () => {
    const retry = vi.fn();
    const token = coAgentAttemptToken({
      runId: "run-1",
      nodeId: "fixer",
      attemptId: "attempt-1",
    });
    await expect(
      runCoAgentCommand(retryClient({ retry }), parseRetry(["--yes"]), {
        transport: transportForRetry({
          children: [{ address: "live-backend", name: `${token}-fixer`, state: "live" }],
        }),
      }),
    ).rejects.toThrow(/is live/);
    await expect(
      runCoAgentCommand(retryClient({ retry }), parseRetry(["--yes"]), {
        transport: transportForRetry({ childrenFail: "backend unavailable" }),
      }),
    ).rejects.toThrow(/could not prove that no live worker exists/);
    expect(retry).not.toHaveBeenCalled();
  });

  it("matches a renamed recorded backend by address before it retries", async () => {
    const token = coAgentAttemptToken({
      runId: "run-1",
      nodeId: "fixer",
      attemptId: "attempt-1",
    });
    await expect(
      runCoAgentCommand(
        retryClient({
          row: receiptFor("run-1", "attempt-1", {
            launchStatus: "closed",
            backendId: "recorded-backend",
          }),
        }),
        parseRetry(["--yes"]),
        {
          transport: transportForRetry({
            all: [{ address: "recorded-backend", name: `${token}-renamed`, state: "live" }],
          }),
        },
      ),
    ).rejects.toThrow(/is live/);
  });

  it("refuses an unknown worker state instead of retrying blindly", async () => {
    const token = coAgentAttemptToken({
      runId: "run-1",
      nodeId: "fixer",
      attemptId: "attempt-1",
    });
    await expect(
      runCoAgentCommand(retryClient(), parseRetry(["--yes"]), {
        transport: transportForRetry({
          all: [{ address: "unknown-backend", name: `${token}-fixer`, state: "unknown" }],
        }),
      }),
    ).rejects.toThrow(/does not prove it is gone/);
  });

  it("reports an already settled attempt and still purges a terminal run", async () => {
    const purged: string[] = [];
    const stdout = captureStdout();
    try {
      await runCoAgentCommand(
        retryClient({
          row: receiptFor("run-1", "attempt-1", { launchStatus: "closed" }),
          retry: async () =>
            retryReceipt({ previousLaunchStatus: "closed", alreadySettled: true, reason: null }),
        }),
        parseRetry(["--yes"]),
        {
          transport: transportForRetry(),
          purge: async (inboxKey) => {
            purged.push(inboxKey);
            return { status: "purged", inboxKey };
          },
        },
      );
      expect(stdout.text()).toContain("already settled run=run-1");
      expect(stdout.text()).toContain("inbox: purged pi-workflows-run-run-1");
      expect(purged).toEqual(["pi-workflows-run-run-1"]);
    } finally {
      stdout.restore();
    }
  });
});

/** Both scopes answer with no matching terminal: the operator's proof of absence. */
function transportForRetry(
  options: {
    children?: Array<{ address: string; name?: string; state: string }>;
    all?: Array<{ address: string; name?: string; state: string }>;
    childrenFail?: string;
  } = {},
): CoAgentRecoveryTransport {
  return {
    getTerminal: async () => await Promise.resolve({ ok: false, error: "unused" } as never),
    listChildren: async () =>
      await Promise.resolve(
        (options.childrenFail === undefined
          ? { ok: true, value: options.children ?? [] }
          : { ok: false, error: options.childrenFail }) as never,
      ),
    list: async () => await Promise.resolve({ ok: true, value: options.all ?? [] } as never),
  };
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
