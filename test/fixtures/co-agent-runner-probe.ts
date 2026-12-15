import fs from "node:fs";
import {
  readLaunchEnvelope,
  StdioRunnerTransport,
} from "../../src/server/workflow-runner-entry.js";
import { ServerBackedWorkflowStore } from "../../src/server/workflow-runner-store.js";
import { WorkflowEngine } from "../../src/workflows/engine.js";
import { ClaimLostError, errorMessage } from "../../src/workflows/errors.js";
import type {
  AgentStepExecutor,
  AgentStepRequest,
  AgentStepSubmission,
  WorkflowDefinition,
} from "../../src/workflows/types.js";
import probeWorkflow from "./co-agent-probe.workflow.js";

/**
 * Production runner used by `co-agent-runner-protocol.test.ts`.
 *
 * It talks to a real workflow server over the real runner protocol and drives the co-agent store
 * operations from inside a real engine node attempt, so the test observes the exact path a
 * co-agent runtime uses: protocol allowlist, server dispatch, claim and revision fencing, and the
 * canonical `WorkflowRunStore` writes.
 *
 * Every run writes to its own result file (`${base}.${runId}`), so two runs can be driven by one
 * server. A `.go` handshake file in the same location lets the test act between probe steps.
 */

/**
 * The server stops this runner as soon as it answers a lost-claim request, and the stop can reach
 * the process before the response reaches the pending store call. Node's default SIGTERM action
 * would end the probe without its claim-loss evidence, so the probe keeps the signal from the
 * default action and records the outcome it is already waiting for.
 */
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => undefined);
}

type ProbeMode = "lifecycle" | "claim-loss" | "cross-run";

type ProbeResults = {
  mode: ProbeMode;
  runId: string;
  stage: string;
  attemptId?: string;
  begin?: unknown;
  complete?: unknown;
  sessionIdentity?: unknown;
  sessionEnsured?: unknown;
  sessionFound?: unknown;
  import?: unknown;
  adopted?: unknown;
  foundAfterLaunch?: unknown;
  openAfterLaunch?: unknown;
  report?: unknown;
  duplicateReport?: unknown;
  reminder?: unknown;
  ambiguous?: unknown;
  closed?: unknown;
  foundAfterClose?: unknown;
  openAfterClose?: unknown[];
  staleRevision?: { error?: string; ok?: boolean };
  claimLost?: { error?: string; isClaimLost?: boolean; name?: string };
  foreignWrite?: { attemptId?: string; error?: string; ok?: boolean };
  foreignImport?: { attemptId?: string; error?: string; ok?: boolean };
  engineError?: string;
};

/** Run-scoped result file: two probes of one server never overwrite each other. */
export function probeResultPath(basePath: string, runId: string): string {
  return `${basePath}.${runId}`;
}

class ProbeExecutor implements AgentStepExecutor {
  constructor(
    private readonly store: ServerBackedWorkflowStore,
    private readonly transport: StdioRunnerTransport,
    private readonly results: ProbeResults,
    private readonly resultPath: string,
    private readonly mode: ProbeMode,
  ) {}

  async runAgentStep(request: AgentStepRequest): Promise<AgentStepSubmission> {
    const { runId, nodeId, attemptId } = request.contract;
    this.results.attemptId = attemptId;
    this.results.stage = "started";
    this.flush();

    this.results.begin = await this.store.beginCoAgentLaunch(runId, {
      attemptId,
      nodeId,
      terminalName: `co-agent-${attemptId}`,
      orchestratorKey: `pi-workflows-run-${runId}`,
      sessionId: "piw-co-agent-probe",
      sessionDir: "/tmp/piw-co-agent-probe-sessions",
    });
    this.results.stage = "begun";
    this.flush();

    if (this.mode === "claim-loss") {
      // The test either revokes the run claim or injects a store-thrown ClaimLostError, so this
      // adoption must settle as the typed runner protocol outcome instead of writing.
      await waitForGoFile(`${this.resultPath}.go`);
      try {
        const adopted = await this.store.markCoAgentAdopted(runId, {
          attemptId,
          backendId: "backend-after-claim-loss",
        });
        this.results.claimLost = { isClaimLost: false, error: JSON.stringify(adopted) };
      } catch (error) {
        this.results.claimLost = this.errorReport(error);
      }
      this.results.stage = "claimed-lost";
      this.flush();
      throw new Error("Probe stopped after the claim-loss assertion");
    }

    if (this.mode === "cross-run") {
      // The test hands over an attempt id owned by another live run on the same server.
      const handshake = JSON.parse(await waitForGoFile(`${this.resultPath}.go`)) as {
        attemptId?: string;
      };
      const foreignAttemptId = String(handshake.attemptId);
      try {
        await this.store.markCoAgentAdopted(runId, {
          attemptId: foreignAttemptId,
          backendId: "foreign-backend",
        });
        this.results.foreignWrite = { attemptId: foreignAttemptId, ok: true };
      } catch (error) {
        this.results.foreignWrite = { attemptId: foreignAttemptId, error: errorMessage(error) };
      }
      try {
        await this.store.importCoAgentSession(runId, {
          attemptId: foreignAttemptId,
          segmentKey: `child:${foreignAttemptId}`,
        });
        this.results.foreignImport = { attemptId: foreignAttemptId, ok: true };
      } catch (error) {
        this.results.foreignImport = { attemptId: foreignAttemptId, error: errorMessage(error) };
      }
      this.results.stage = "isolated";
      this.flush();
      throw new Error("Probe stopped after the cross-run isolation assertion");
    }

    this.results.sessionEnsured = await this.store.ensureCoAgentSession(runId, {
      attemptId,
      nodeId,
      sessionKey: "probe-role",
      piSessionId: "piw-co-agent-probe",
      sessionDir: "/tmp/piw-co-agent-probe-sessions",
    });
    this.results.sessionFound = await this.store.findCoAgentSession(runId, "probe-role");
    this.results.complete = await this.store.completeCoAgentLaunch(runId, {
      attemptId,
      backendId: "backend-1",
      terminalName: `co-agent-${attemptId}`,
      inboxKey: `co-agent-${attemptId}`,
    });
    this.results.stage = "launched";
    this.flush();

    // Session identity is the HCO-99 write: the child's exact Pi session file
    // reaches the row through the same fenced protocol call.
    this.results.sessionIdentity = await this.store.recordCoAgentSessionIdentity(runId, {
      attemptId,
      sessionId: "piw-co-agent-probe",
      sessionDir: "/tmp/piw-co-agent-probe-sessions",
      sessionFile: "/tmp/piw-co-agent-probe-sessions/child.jsonl",
    });
    this.results.import = await this.store.importCoAgentSession(runId, {
      attemptId,
      segmentKey: `child:${attemptId}`,
    });
    this.results.stage = "identified";
    this.flush();

    // Adoption is the resume path: an existing worker replaces a second spawn.
    this.results.adopted = await this.store.markCoAgentAdopted(runId, {
      attemptId,
      backendId: "backend-1",
      terminalName: `co-agent-${attemptId}`,
      inboxKey: `co-agent-${attemptId}`,
    });
    this.results.stage = "adopted";
    this.flush();

    this.results.foundAfterLaunch = await this.store.findCoAgentAttempt(runId, nodeId);
    // Run-level open-attempt read: the terminal-run inbox purge depends on it, so the probe drives
    // the exact wire operation instead of trusting the allowlist.
    this.results.openAfterLaunch = (await this.store.findOpenCoAgentAttempts(runId)).map((row) => ({
      attemptId: row.attemptId,
      launchStatus: row.launchStatus,
    }));
    this.results.stage = "found";
    this.flush();

    const report = {
      attemptId,
      reportId: "report-1",
      state: "completed" as const,
      message: "probe finished the task",
      data: { answer: 42 },
    };
    this.results.report = await this.store.recordCoAgentReport(runId, report);
    this.results.stage = "reported";
    this.flush();

    this.results.duplicateReport = await this.store.recordCoAgentReport(runId, {
      ...report,
      state: "failed",
    });
    this.results.reminder = await this.store.recordCoAgentReportReminder(runId, {
      attemptId,
      reminderNumber: 1,
      message: "Call workflow_status with a terminal state.",
    });
    this.results.ambiguous = await this.store.markCoAgentAmbiguous(runId, {
      attemptId,
      error: "Two terminals matched the stored name",
    });
    this.results.stage = "reminded";
    this.flush();

    this.results.closed = await this.store.closeCoAgentAttempt(runId, {
      attemptId,
      error: "probe closed the worker",
    });
    this.results.foundAfterClose = await this.store.findCoAgentAttempt(runId, nodeId);
    this.results.openAfterClose = (await this.store.findOpenCoAgentAttempts(runId)).map((row) => ({
      attemptId: row.attemptId,
      launchStatus: row.launchStatus,
    }));
    this.results.stage = "closed";
    this.flush();

    const stale = new ServerBackedWorkflowStore(runId, this.transport, 0);
    try {
      await stale.markCoAgentAdopted(runId, { attemptId, backendId: "stale-backend" });
      this.results.staleRevision = { ok: true };
    } catch (error) {
      this.results.staleRevision = { error: errorMessage(error) };
    }
    this.results.stage = "stale-checked";
    this.flush();

    return { output: { probe: "ok" } };
  }

  private errorReport(error: unknown): { error: string; isClaimLost: boolean; name: string } {
    return {
      isClaimLost: error instanceof ClaimLostError,
      name: error instanceof Error ? error.name : typeof error,
      error: errorMessage(error),
    };
  }

  private flush(): void {
    fs.writeFileSync(this.resultPath, JSON.stringify(this.results), "utf8");
  }
}

/** Waits for the test handshake file and returns its content. */
async function waitForGoFile(goPath: string): Promise<string> {
  const deadline = Date.now() + 30_000;
  while (!fs.existsSync(goPath)) {
    if (Date.now() > deadline) throw new Error("Co-agent probe handshake timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return fs.readFileSync(goPath, "utf8");
}

export async function main(): Promise<number> {
  const mode = (process.env.PI_CO_AGENT_PROBE_MODE ?? "lifecycle") as ProbeMode;
  const basePath = process.env.PI_CO_AGENT_PROBE_RESULT;
  if (basePath === undefined) throw new Error("Co-agent probe result path is missing");
  const launch = readLaunchEnvelope();
  const resultPath = probeResultPath(basePath, launch.runId);
  const transport = new StdioRunnerTransport(launch);
  const results: ProbeResults = { mode, runId: launch.runId, stage: "connected" };
  try {
    const ready = await transport.control("runner.ready", {});
    if (ready.outcome !== "accepted") {
      throw new Error(ready.error ?? "Workflow server rejected the probe runner");
    }
    const store = new ServerBackedWorkflowStore(launch.runId, transport, ready.revision ?? 0);
    const executor = new ProbeExecutor(store, transport, results, resultPath, mode);
    const engine = new WorkflowEngine({ store, executor });
    const workflow: WorkflowDefinition = probeWorkflow;
    await engine.run(workflow, { value: 1 }, { runId: launch.runId });
    results.stage = mode === "lifecycle" ? "done" : results.stage;
    fs.writeFileSync(resultPath, JSON.stringify(results), "utf8");
    await transport.control("runner.exiting", { status: "completed" });
    return 0;
  } catch (error) {
    results.engineError = errorMessage(error);
    fs.writeFileSync(resultPath, JSON.stringify(results), "utf8");
    try {
      await transport.control("runner.exiting", { status: "failed", error: results.engineError });
    } catch {
      // The server already stopped this runner; the result file is the proof.
    }
    return mode === "lifecycle" ? 1 : 0;
  } finally {
    transport.close();
  }
}
