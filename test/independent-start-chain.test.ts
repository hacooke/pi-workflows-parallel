/**
 * Independent workflow starts versus recovery handoffs.
 *
 * A session with an open terminal turn of run A must still be able to start
 * unrelated work in the same turn: a different workflow, or the same workflow
 * with a different input or project. Those are new root runs with their own
 * recovery budget. Only a launch that explicitly names the open terminal handoff
 * message continues A's recovery chain and consumes that handoff.
 *
 * Directory equality plays no part anywhere: both a shared directory and a
 * different directory can be independent, because a directory is not a conflict
 * proof.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { WorkflowClient } from "../src/client/client.js";
import { WorkflowServer } from "../src/server/server.js";
import { StateDatabase } from "../src/state/database.js";
import type { JsonValue } from "../src/state/json.js";
import { WorkflowMessageStore } from "../src/state/workflow-messages.js";
import { WorkflowRunQueueStore } from "../src/workflows/queue.js";
import { terminalWorkflowMessageContent } from "../src/workflows/workflow-message-content.js";
import { makeTempDir } from "./helpers.js";

const SESSION = "independent-chain-session";
const SERVER_SOURCE = JSON.stringify(path.resolve("src/workflows/index.ts"));

async function writeComputeWorkflow(cwd: string, name: string): Promise<string> {
  const file = path.join(cwd, `${name}.workflow.ts`);
  await fs.writeFile(
    file,
    `import { compute, defineWorkflow } from ${SERVER_SOURCE};
export default defineWorkflow({
  name: ${JSON.stringify(name)},
  startAt: "work",
  nodes: { work: compute({ run: async ({ input }) => ({ done: input.task }) }) },
  edges: [],
});
`,
  );
  return file;
}

/** Seed the open terminal turn an origin session leaves after run `runId`. */
function openTerminalTurn(databasePath: string, runId: string): string {
  const state = new StateDatabase({ filePath: databasePath });
  try {
    const messages = new WorkflowMessageStore(state);
    const messageId = `terminal-${runId}`;
    messages.create({
      workflowMessageId: messageId,
      runId,
      targetSessionId: SESSION,
      kind: "terminal",
      sourceId: messageId,
      idempotencyKey: messageId,
      content: terminalWorkflowMessageContent({
        workflowMessageId: messageId,
        runId,
        content: "Inspect the failure",
        details: { status: "failed" },
      }),
    });
    messages.adoptBranch(
      SESSION,
      [{ workflowMessageId: messageId, piSessionEntryId: `entry-${runId}` }],
      new Set([messageId]),
    );
    messages.startTurn({
      workflowMessageId: messageId,
      workflowTurnId: `turn-${runId}`,
      runId,
      targetSessionId: SESSION,
    });
    return messageId;
  } finally {
    state.close();
  }
}

type StartOutcome = { outcome: string; error?: string };

async function startRun(
  client: WorkflowClient,
  options: {
    cwd: string;
    runId: string;
    workflowPath: string;
    input?: unknown;
    recovery?: boolean;
  },
): Promise<StartOutcome> {
  const resolved = await client.resolveWorkflow({
    cwd: options.cwd,
    workflowRef: options.workflowPath,
  });
  try {
    const response = await client.request({
      operation: "run.start",
      runId: options.runId,
      payload: {
        projectPath: options.cwd,
        workflowName: resolved.workflowName,
        workflowSourceRef: resolved.workflowSourceRef,
        workflowSource: resolved.workflowSource,
        definitionDigest: resolved.definitionDigest,
        definitionSnapshot: resolved.definitionSnapshot,
        input: (options.input ?? { task: options.runId }) as JsonValue,
        launchOptions: {},
        originSessionId: SESSION,
        executionMode: "interactive",
        ...(options.recovery === true ? { recovery: true } : {}),
      },
    });
    return {
      outcome: response.outcome ?? "accepted",
      ...(typeof response.error === "string" ? { error: response.error } : {}),
    };
  } catch (error) {
    return { outcome: "rejected", error: error instanceof Error ? error.message : String(error) };
  }
}

/** Seed a failed run `runId` of `workflowPath` and its open terminal turn. */
async function seedTerminalRun(
  client: WorkflowClient,
  cwd: string,
  databasePath: string,
  runId: string,
  workflowPath: string,
): Promise<string> {
  const resolved = await client.resolveWorkflow({ cwd, workflowRef: workflowPath });
  const queue = new WorkflowRunQueueStore(databasePath, { projectPath: cwd });
  try {
    queue.reserveWorkflowRun({
      runId,
      workflowName: resolved.workflowName,
      workflowSourceRef: resolved.workflowSourceRef,
      workflowSource: resolved.workflowSource,
      definitionDigest: resolved.definitionDigest,
      definitionSnapshot: resolved.definitionSnapshot,
      input: { task: runId },
      launchOptions: {},
      originSessionId: SESSION,
    });
    expect(queue.failWorkflowRun({ runId, errorCode: "fixture", errorMessage: "fixture" })).toBe(
      true,
    );
  } finally {
    queue.close();
  }
  return openTerminalTurn(databasePath, runId);
}

function recoveryColumns(
  databasePath: string,
  cwd: string,
  runId: string,
): { root: string | null; source: string | null } {
  const queue = new WorkflowRunQueueStore(databasePath, { projectPath: cwd });
  try {
    return queue.state.connection
      .prepare(
        "SELECT recovery_root_run_id AS root, recovery_source_message_id AS source FROM runs WHERE run_id = ?",
      )
      .get(runId) as { root: string | null; source: string | null };
  } finally {
    queue.close();
  }
}

describe("independent starts with an open terminal turn", () => {
  it("keeps two same-workflow starts in different projects as separate root runs", async () => {
    const databasePath = path.join(await makeTempDir("independent-chain-state"), "state.sqlite");
    const projectA = await makeTempDir("independent-chain-project-a");
    const projectB = await makeTempDir("independent-chain-project-b");
    const workflowA = await writeComputeWorkflow(projectA, "chain-a");
    const workflowB = await writeComputeWorkflow(projectB, "chain-a");
    const server = new WorkflowServer({ databasePath, claimPollMs: 60_000 });
    await server.start();
    const client = new WorkflowClient({ databasePath, clientId: "independent-chain-test" });
    try {
      // An earlier chain-a run left its terminal turn open.
      await seedTerminalRun(client, projectA, databasePath, "run-a", workflowA);

      // Two independent chain-a starts in different projects with different
      // inputs: both are new root runs, neither is attached to the handoff.
      expect(
        await startRun(client, {
          cwd: projectA,
          runId: "independent-1",
          workflowPath: workflowA,
          input: { task: "first independent task" },
        }),
      ).toEqual({ outcome: "accepted" });
      expect(
        await startRun(client, {
          cwd: projectB,
          runId: "independent-2",
          workflowPath: workflowB,
          input: { task: "second independent task" },
        }),
      ).toEqual({ outcome: "accepted" });

      expect(recoveryColumns(databasePath, projectA, "independent-1")).toEqual({
        root: null,
        source: null,
      });
      expect(recoveryColumns(databasePath, projectB, "independent-2")).toEqual({
        root: null,
        source: null,
      });
    } finally {
      await client.close();
      await server.stop();
    }
  }, 30_000);

  it("recovers only on an explicit recovery intent for the same chain", async () => {
    const cwd = await makeTempDir("independent-chain-single-project");
    const databasePath = path.join(
      await makeTempDir("independent-chain-recover-state"),
      "state.sqlite",
    );
    const chainA = await writeComputeWorkflow(cwd, "chain-a");
    const chainB = await writeComputeWorkflow(cwd, "chain-b");
    const server = new WorkflowServer({ databasePath, claimPollMs: 60_000 });
    await server.start();
    const client = new WorkflowClient({ databasePath, clientId: "independent-chain-test" });
    try {
      const terminalMessageId = await seedTerminalRun(client, cwd, databasePath, "run-a", chainA);

      // Same workflow in the same directory with no intent: a new root run.
      expect(await startRun(client, { cwd, runId: "run-b", workflowPath: chainA })).toEqual({
        outcome: "accepted",
      });
      expect(recoveryColumns(databasePath, cwd, "run-b")).toEqual({ root: null, source: null });

      // An intent naming a different chain is refused, never silently made root.
      const otherChain = await startRun(client, {
        cwd,
        runId: "wrong-chain",
        workflowPath: chainB,
        recovery: true,
      });
      expect(otherChain.outcome).toBe("rejected");
      expect(otherChain.error).toMatch(/must continue the same workflow chain/u);

      // An explicit intent for the open handoff of the same chain attaches and
      // consumes it.
      expect(
        await startRun(client, {
          cwd,
          runId: "recovery-1",
          workflowPath: chainA,
          recovery: true,
        }),
      ).toEqual({ outcome: "accepted" });
      expect(recoveryColumns(databasePath, cwd, "recovery-1")).toEqual({
        root: "run-a",
        source: terminalMessageId,
      });

      // The handoff is consumed: a second intent keeps the existing refusal.
      const second = await startRun(client, {
        cwd,
        runId: "recovery-2",
        workflowPath: chainA,
        recovery: true,
      });
      expect(second.outcome).toBe("rejected");
      expect(second.error).toMatch(/already started recovery run recovery-1/u);
    } finally {
      await client.close();
      await server.stop();
    }
  }, 30_000);

  it("continues the same chain with recovery: true despite corrected input and another project directory", async () => {
    const projectA = await makeTempDir("independent-chain-corrected-project");
    const projectB = await makeTempDir("independent-chain-corrected-other-project");
    const databasePath = path.join(
      await makeTempDir("independent-chain-corrected-state"),
      "state.sqlite",
    );
    const chainA = await writeComputeWorkflow(projectA, "chain-a");
    const server = new WorkflowServer({ databasePath, claimPollMs: 60_000 });
    await server.start();
    const client = new WorkflowClient({ databasePath, clientId: "independent-chain-test" });
    try {
      const terminalMessageId = await seedTerminalRun(
        client,
        projectA,
        databasePath,
        "run-a",
        chainA,
      );
      // The workflow file (source ref and digest) is the same chain, while the
      // input and project directory both differ. Explicit recovery still
      // continues that chain instead of starting an independent root run.
      expect(
        await startRun(client, {
          cwd: projectB,
          runId: "recovery-corrected",
          workflowPath: chainA,
          input: { task: "corrected input" },
          recovery: true,
        }),
      ).toEqual({ outcome: "accepted" });
      expect(recoveryColumns(databasePath, projectB, "recovery-corrected")).toEqual({
        root: "run-a",
        source: terminalMessageId,
      });
    } finally {
      await client.close();
      await server.stop();
    }
  }, 30_000);

  it("refuses a recovery intent when no terminal handoff is open", async () => {
    const cwd = await makeTempDir("independent-chain-no-handoff");
    const databasePath = path.join(
      await makeTempDir("independent-chain-no-handoff-state"),
      "state.sqlite",
    );
    const chainA = await writeComputeWorkflow(cwd, "chain-a");
    const server = new WorkflowServer({ databasePath, claimPollMs: 60_000 });
    await server.start();
    const client = new WorkflowClient({ databasePath, clientId: "independent-chain-test" });
    try {
      const refused = await startRun(client, {
        cwd,
        runId: "no-handoff",
        workflowPath: chainA,
        recovery: true,
      });
      expect(refused.outcome).toBe("rejected");
      expect(refused.error).toMatch(/requires an open terminal handoff/u);
    } finally {
      await client.close();
      await server.stop();
    }
  }, 30_000);
});
