/**
 * Step 3: Worker Adapter — herder-core/hc CLI Launch
 *
 * Goal: Adapter handles launch via `hc run`, not Herdr TUI pane creation.
 *
 * This adapter integrates the `co-agent` node type with the herder-core `hc` CLI.
 * The co-agent node specifies a skill path and prompt, and the engine uses this
 * adapter to launch the Pi worker via `hc run --json --name <id> -- <pi> --skill <path> -- <task>`.
 *
 * Worker identity = herder-core terminal address + Pi session, NOT Herdr TUI pane/agent.
 *
 * NOTE: This project uses `exactOptionalPropertyTypes: true` in tsconfig,
 * so optional properties MUST use `string | undefined` NOT `string?`.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import type { CoAgentNodeDefinition } from "../workflows/types.js";
import {
  CO_AGENT_STATUS_FILE_ENV,
  CO_AGENT_STATUS_SCHEMA,
  TERMINAL_CO_AGENT_STATES,
  type CoAgentStatusReport,
} from "./co-agent-bridge.js";

/** The co-agent status bridge extension, resolved from dist or src. */
const CO_AGENT_BRIDGE_PATH = ["./co-agent-bridge.js", "./co-agent-bridge.ts"]
  .map((candidate) => fileURLToPath(new URL(candidate, import.meta.url)))
  .find((candidate) => fs.existsSync(candidate));

/** Build the status file path for one co-agent attempt. */
export function coAgentStatusFilePath(runId: string, nodeId: string, attemptId: string): string {
  const safe = `${runId}-${nodeId}-${attemptId}`.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 120);
  return `${os.tmpdir()}/pi-workflows-co-agent-${safe}.json`;
}

/** Read and validate the latest co-agent status report, if one exists. */
export function readCoAgentStatus(filePath: string): CoAgentStatusReport | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as { schema?: unknown }).schema === CO_AGENT_STATUS_SCHEMA &&
      typeof (parsed as { state?: unknown }).state === "string"
    ) {
      return parsed as CoAgentStatusReport;
    }
  } catch {
    // No report yet, a partial write, or unreadable content: keep polling.
  }
  return undefined;
}

/**
 * Run an hc command and capture output.
 * Silently handles errors - callers should check exit codes.
 */
function hc(
  args: string[],
  timeoutMs: number = 30000,
): { stdout: string; stderr: string; exitCode: number } {
  const result = execFileSync("hc", args, {
    encoding: "utf8",
    timeout: timeoutMs,
  });
  return { stdout: result, stderr: "", exitCode: 0 };
}

/**
 * Run an hc command with try/catch, returning output and error.
 */
function hcTry(
  args: string[],
  timeoutMs: number = 30000,
  env?: NodeJS.ProcessEnv,
): { stdout: string; stderr: string; exitCode: number; error: Error | null } {
  try {
    const result = execFileSync("hc", args, {
      encoding: "utf8",
      timeout: timeoutMs,
      ...(env === undefined ? {} : { env }),
    });
    return { stdout: result, stderr: "", exitCode: 0, error: null };
  } catch (error: any) {
    return { stdout: "", stderr: error.message || String(error), exitCode: 1, error };
  }
}

/* Co-agent node type from the core package */

/**
 * Build the herdr terminal name for a co-agent worker.
 *
 * herdr terminal names accept 1-32 characters of a-z 0-9 - _ . starting with
 * a letter or digit. Run ids contain ISO-timestamp uppercase letters, so the
 * name must be lowercased and stripped of other characters before truncating.
 */
export function coAgentTerminalName(runId: string, nodeId: string, attemptId: string): string {
  return `co-agent-${runId}-${nodeId}-${attemptId}`
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "")
    .substring(0, 32);
}

/**
 * Launch a Pi worker via herder-core hc CLI.
 *
 * Uses the pattern: hc run --json --name <terminal-id> -- <pi> --skill <skill-path> -- <task>
 * The task is passed as Pi's initial message.
 *
 * @param runId Workflow run identifier
 * @param nodeId Co-agent node identifier
 * @param attemptId Current attempt identifier
 * @param config Co-agent node configuration
 * @param prompt The task prompt to send as Pi's initial message
 * @returns Launch result
 */
export function launchCoAgent(
  runId: string,
  nodeId: string,
  attemptId: string,
  config: CoAgentNodeDefinition,
  prompt: string,
): {
  success: boolean;
  terminalAddress: string;
  piSessionId: string;
  statusFile?: string | undefined;
  error?: string | undefined;
  launchOutput?: string | undefined;
} {
  const terminalName = coAgentTerminalName(runId, nodeId, attemptId);
  if (CO_AGENT_BRIDGE_PATH === undefined) {
    return {
      success: false,
      terminalAddress: "",
      piSessionId: "",
      error: "The pi-workflows co-agent status bridge is missing from this installation",
    };
  }
  // Use full path to pi to ensure it's found regardless of PATH
  const piPath = "/home/harry/.pi/agent/bin/pi";
  const statusFile = coAgentStatusFilePath(runId, nodeId, attemptId);
  try {
    fs.rmSync(statusFile, { force: true });
  } catch {}
  // Launch the worker with only the status bridge extension, so the worker
  // can report progress and completion through the workflow_status tool.
  // Pass the prompt directly as Pi's initial message (the task after `--`).
  // Include workflow_status in allowedTools so the model can call it.
  const tools = [...(config.allowedTools ?? []), "workflow_status"];
  const cmd = [
    "run",
    "--json",
    "--name",
    terminalName,
    "--",
    piPath,
    "--no-extensions",
    "-e",
    CO_AGENT_BRIDGE_PATH,
    "--skill",
    config.skillPath,
    "--tools",
    tools.join(","),
    "--",
    prompt,
  ];
  const result = hcTry(cmd, 30000, {
    ...process.env,
    [CO_AGENT_STATUS_FILE_ENV]: statusFile,
  });

  if (result.exitCode !== 0) {
    return {
      success: false,
      terminalAddress: "",
      piSessionId: "",
      error: `hc run failed (exit ${result.exitCode}): ${result.stderr || result.stdout}`,
      launchOutput: undefined,
    };
  }

  let parsed: any;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return {
      success: false,
      terminalAddress: "",
      piSessionId: "",
      error: "hc run output was not valid JSON",
      launchOutput: result.stdout,
    };
  }

  if (!parsed?.address) {
    return {
      success: false,
      terminalAddress: "",
      piSessionId: "",
      error: "No terminal address in hc run output",
      launchOutput: result.stdout,
    };
  }

  return {
    success: true,
    terminalAddress: String(parsed.address),
    piSessionId: parsed.agent ? String(parsed.agent) : "",
    statusFile,
    error: undefined,
    launchOutput: result.stdout,
  };
}

/**
 * Submit a task prompt to the running Pi worker.
 */
export function submitTask(
  terminalAddress: string,
  prompt: string,
): { success: boolean; error?: string | undefined } {
  try {
    const cmd = ["send", terminalAddress, JSON.stringify(prompt)];
    const result = hc(cmd, 10000);
    return { success: true };
  } catch (error: any) {
    return { success: false, error: `hc send failed: ${error.message}` };
  }
}

/**
 * Wait for a co-agent attempt to finish by polling its status reports.
 *
 * The worker reports progress and completion through the workflow_status
 * tool, which writes a status file. Terminal death without a completed
 * report is a failure; the terminal screen is never read.
 */
export function waitForCompletion(
  terminalAddress: string,
  timeoutMs: number = 300000,
  statusFile?: string | undefined,
): Promise<{
  success: boolean;
  status: "completed" | "failed" | "timeout" | "cancelled";
  message?: string | undefined;
  error?: string | undefined;
  waitedMs: number;
}> {
  return new Promise((resolve) => {
    const startMs = Date.now();
    const deadline = startMs + Math.max(1000, timeoutMs);
    const poll = (): void => {
      const waitedMs = Date.now() - startMs;
      if (statusFile !== undefined) {
        const report = readCoAgentStatus(statusFile);
        if (report !== undefined) {
          if (report.state === "completed") {
            resolve({ success: true, status: "completed", message: report.message, waitedMs });
            return;
          }
          if (TERMINAL_CO_AGENT_STATES.has(report.state)) {
            resolve({
              success: false,
              status: "failed",
              message: report.message,
              error: `Co-agent reported state '${report.state}'${report.message === undefined ? "" : `: ${report.message}`}`,
              waitedMs,
            });
            return;
          }
        }
      }
      const identity = getPaneIdentity(terminalAddress);
      if (identity.status === "killed") {
        resolve({ success: false, status: "cancelled", error: "Co-agent was cancelled", waitedMs });
        return;
      }
      if (identity.status === "finished") {
        resolve({
          success: false,
          status: "failed",
          error: "Co-agent exited without reporting completed status",
          waitedMs,
        });
        return;
      }
      if (Date.now() >= deadline) {
        resolve({
          success: false,
          status: "timeout",
          error: "Co-agent status wait timed out",
          waitedMs,
        });
        return;
      }
      setTimeout(poll, 500);
    };
    poll();
  });
}

/**
 * Cancel/interrupt a co-agent attempt.
 */
export function cancelAttempt(terminalAddress: string): {
  success: boolean;
  error?: string | undefined;
} {
  try {
    execFileSync("hc", ["kill", terminalAddress], {
      encoding: "utf8",
      timeout: 10000,
    });
    return { success: true };
  } catch (error: any) {
    return { success: false, error: `hc kill failed: ${error.message}` };
  }
}

/**
 * Get the current identity of a co-agent attempt.
 */
export function getPaneIdentity(terminalAddress: string): {
  terminalAddress: string;
  piSessionId: string | undefined;
  status: "running" | "finished" | "killed" | "unknown";
} {
  try {
    const lsResult = execFileSync("hc", ["ls", "--all", "--json"], {
      encoding: "utf8",
      timeout: 5000,
    });
    const lsParsed = JSON.parse(lsResult);
    const terminal = lsParsed.terminals?.find((t: any) => t.address === terminalAddress);

    if (terminal) {
      const state = String(terminal.state);
      let status: "running" | "finished" | "killed" | "unknown" = "unknown";
      if (state === "finished") status = "finished";
      else if (state === "killed") status = "killed";
      else if (state === "running" || state === "live") status = "running";
      else status = "unknown";

      return {
        terminalAddress,
        piSessionId: terminal.agent ? String(terminal.agent) : undefined,
        status,
      };
    }
  } catch {}

  return {
    terminalAddress,
    piSessionId: undefined,
    status: "unknown",
  };
}

/**
 * Reconcile a co-agent attempt on restart.
 */
export async function reconcileAttempt(
  runId: string,
  nodeId: string,
  attemptId: string,
): Promise<{
  action: "adopt" | "retry" | "error";
  terminalAddress: string;
  piSessionId: string | undefined;
  existingAttemptId: string;
  error?: string | undefined;
}> {
  return new Promise((resolve) => {
    try {
      const lsResult = execFileSync("hc", ["ls", "--all", "--json"], {
        encoding: "utf8",
        timeout: 5000,
      });
      const lsParsed = JSON.parse(lsResult);
      const terminals = lsParsed.terminals || [];

      // Stored names are sanitized and truncated to 32 characters, so match
      // with the same transformation. Attempt ids longer than the truncation
      // point never appear in a stored name, so match on the run and node.
      const namePrefix = coAgentTerminalName(runId, nodeId, "");
      const coAgentTerminals = terminals.filter(
        (t: any) => typeof t.name === "string" && t.name.startsWith(namePrefix),
      );

      if (coAgentTerminals.length === 0) {
        resolve({
          action: "retry",
          terminalAddress: "",
          piSessionId: undefined,
          existingAttemptId: attemptId,
          error: undefined,
        });
        return;
      }

      if (coAgentTerminals.length === 1) {
        const terminal = coAgentTerminals[0];
        const terminalAddress = String(terminal.address);
        const state = String(terminal.state);

        if (state === "finished" || state === "killed") {
          resolve({
            action: "adopt",
            terminalAddress,
            piSessionId: terminal.agent ? String(terminal.agent) : undefined,
            existingAttemptId: attemptId,
            error: undefined,
          });
          return;
        } else if (state === "running") {
          try {
            execFileSync("hc", ["kill", terminalAddress], {
              encoding: "utf8",
              timeout: 5000,
            });
          } catch {}
          resolve({
            action: "retry",
            terminalAddress,
            piSessionId: terminal.agent ? String(terminal.agent) : undefined,
            existingAttemptId: attemptId,
            error: "Killed existing running worker for retry",
          });
          return;
        }
      }

      resolve({
        action: "retry",
        terminalAddress: "",
        piSessionId: undefined,
        existingAttemptId: attemptId,
        error: `Found ${coAgentTerminals.length} existing co-agent terminals; retrying`,
      });
    } catch (error: any) {
      resolve({
        action: "error",
        terminalAddress: "",
        piSessionId: undefined,
        existingAttemptId: attemptId,
        error: `Reconciliation failed: ${error.message}`,
      });
    }
  });
}

/**
 * Format a co-agent progress event for the workflow status reporter.
 */
export function formatProgressEvent(
  attemptId: string,
  state: "planning" | "implementing" | "testing" | "blocked" | "paused" | "completed",
  phase?: string | undefined,
  message: string = "",
  milestone?: { name: string; completed: number; total: number } | undefined,
): {
  schema: string;
  attemptId: string;
  state: string;
  timestamp: string;
  phase?: string | undefined;
  message: string;
  milestone?: { name: string; completed: number; total: number } | undefined;
} {
  const event: any = {
    schema: "pi-workflows.progress.v1",
    attemptId,
    state,
    timestamp: new Date().toISOString(),
  };
  if (phase !== undefined) event.phase = phase;
  if (message.trim().length > 0) event.message = message.trim().substring(0, 200);
  if (milestone)
    event.milestone = {
      name: milestone.name,
      completed: milestone.completed,
      total: milestone.total,
    };
  return event;
}

/**
 * Publish a progress update to the workflow engine.
 */
export function publishProgress(
  _engine: any,
  runId: string,
  nodeId: string,
  attemptId: string,
  update: { type: string; key: string; data: Record<string, unknown> },
  idempotencyKey?: string | undefined,
): {
  updateId: string;
  seq: number;
  at: string;
  runId: string;
  nodeId: string;
  attemptId: string;
  type: string;
  key: string;
  data: Record<string, unknown>;
} {
  return {
    updateId: `${runId}:${attemptId}:${Date.now()}`,
    seq: 1,
    at: new Date().toISOString(),
    runId,
    nodeId,
    attemptId,
    type: update.type,
    key: update.key,
    data: update.data,
  };
}
