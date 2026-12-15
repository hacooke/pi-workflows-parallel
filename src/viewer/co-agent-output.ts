/**
 * Text rendering for the co-agent operator command (HCO-80).
 *
 * The receipts are the durable truth; this module only formats them, so the
 * `--json` output and the text output can never disagree about what the server
 * recorded.
 */
import { boundedCoAgentText, sanitizeCoAgentText } from "../state/co-agent-files.js";
import type {
  CoAgentAdoptReceipt,
  CoAgentAttemptList,
  CoAgentCloseOutput,
  CoAgentInboxPurgeOutcome,
  CoAgentRetryOutput,
  CoAgentWorkerProof,
} from "../state/co-agent.js";

/** JSON output for `co-agent list`: one receipt per run, in the order it was read. */
export function coAgentAttemptListJson(receipts: CoAgentAttemptList[]): string {
  return `${JSON.stringify(receipts)}\n`;
}

/**
 * One block per run and one line per attempt. Every field the operator needs to
 * decide is inline, and a refusal or a stored error gets its own indented line
 * so a long diagnostic cannot hide the attempt it belongs to.
 */
export function renderCoAgentAttemptList(receipt: CoAgentAttemptList): string {
  const lines = [
    `run=${receipt.runId} status=${receipt.runStatus} openAttempts=${receipt.openAttemptCount} purgeUnblocked=${yesNo(receipt.purgeUnblocked)}`,
  ];
  if (receipt.attempts.length === 0) {
    lines.push("No co-agent attempts.");
    return lines.join("\n");
  }
  for (const attempt of receipt.attempts) {
    lines.push(
      `node=${attempt.nodeId} attempt=${attempt.attemptId} launch=${attempt.launchStatus} ` +
        `terminal=${attempt.terminalName} backend=${attempt.backendId ?? "unknown"} ` +
        `orchestrator=${attempt.orchestratorKey} ` +
        `report=${attempt.reportState ?? "none"} reminders=${attempt.reminderCount} ` +
        `retained=${yesNo(attempt.retained)} ambiguous=${yesNo(attempt.ambiguous)} ` +
        `closed=${yesNo(attempt.closed)} closable=${yesNo(attempt.closable)}`,
    );
    if (attempt.lastReminderAt !== null) {
      lines.push(`  lastReminder=${attempt.lastReminderAt}`);
    }
    if (attempt.sessionId !== null || attempt.sessionKey !== null) {
      // The child Pi session the workflow owns: id, directory, and the exact
      // file once the worker reported it. A missing file is stated, never
      // implied, because it means the bridge did not report (HCO-99). A
      // persistent role session also states its key and resume command (HCO-110).
      const key =
        attempt.sessionKey === null ? "" : ` key=${boundedCoAgentText(attempt.sessionKey)}`;
      const fileStatus = attempt.sessionFileAvailable ? "available" : "unavailable";
      const sessionText =
        attempt.sessionId === null ? "unknown" : boundedCoAgentText(attempt.sessionId);
      const dirText =
        attempt.sessionDir === null ? "unknown" : boundedCoAgentText(attempt.sessionDir);
      const fileText =
        attempt.sessionFile === null ? "not reported" : boundedCoAgentText(attempt.sessionFile);
      lines.push(
        `  session=${sessionText} dir=${dirText} ` + `file=${fileText} status=${fileStatus}${key}`,
      );
      if (attempt.sessionResumeCommand !== null) {
        lines.push(`  resume=${boundedCoAgentText(attempt.sessionResumeCommand)}`);
      }
    }
    if (attempt.error !== null) lines.push(`  error=${oneLine(attempt.error)}`);
    if (attempt.closeRefusal !== null) lines.push(`  blocked=${oneLine(attempt.closeRefusal)}`);
  }
  return lines.join("\n");
}

/** JSON output for `co-agent close`: the durable receipt plus the local purge result. */
export function coAgentCloseOutputJson(output: CoAgentCloseOutput): string {
  return `${JSON.stringify(output)}\n`;
}

/**
 * Close output: what changed, what is left open, whether the run inbox was
 * actually removed, and the worker identity to close in the terminal backend.
 * The last line is a limit, not advice: no workflow command kills, interrupts,
 * or adopts a worker.
 */
export function renderCoAgentCloseReceipt(output: CoAgentCloseOutput): string {
  const { receipt } = output;
  const lines = [
    `${receipt.alreadyClosed ? "already closed" : "closed"} run=${receipt.runId} node=${receipt.nodeId} ` +
      `attempt=${receipt.attemptId} launch=${receipt.launchStatus} ` +
      `openAttempts=${receipt.openAttemptCount} purgeUnblocked=${yesNo(receipt.purgeUnblocked)}`,
  ];
  if (receipt.reason !== null) lines.push(`reason=${oneLine(receipt.reason)}`);
  lines.push(`worker: terminal=${receipt.terminalName} backend=${receipt.backendId ?? "unknown"}`);
  lines.push(`inbox: ${describePurge(output.purge)}`);
  lines.push(
    "If that worker is still live, close it in its terminal backend. The workflow never kills, interrupts, or adopts a worker from this command.",
  );
  return lines.join("\n");
}

/** JSON output for `co-agent adopt`: the durable receipt the server returned. */
export function coAgentAdoptReceiptJson(receipt: CoAgentAdoptReceipt): string {
  return `${JSON.stringify(receipt)}\n`;
}

/**
 * Adopt output: what was bound, what the row held before, and the identity the
 * backend reported. Adopting never starts or stops a worker, so the note says
 * that a live worker keeps running under its node.
 */
export function renderCoAgentAdoptReceipt(receipt: CoAgentAdoptReceipt): string {
  const lines = [
    `${receipt.alreadyAdopted ? "already adopted" : "adopted"} run=${receipt.runId} ` +
      `node=${receipt.nodeId} attempt=${receipt.attemptId} launch=${receipt.launchStatus} ` +
      `previous=${receipt.previousLaunchStatus} openAttempts=${receipt.openAttemptCount} ` +
      `purgeUnblocked=${yesNo(receipt.purgeUnblocked)}`,
    `worker: terminal=${receipt.terminalName} backend=${receipt.backendId} inbox=${receipt.inboxKey}`,
    `observed: state=${receipt.observedState} at=${receipt.observedAt}`,
    `orchestrator=${receipt.orchestratorKey}`,
    "The worker was not started, interrupted, or killed. Resume the run so its node adopts this attempt instead of spawning another worker.",
  ];
  return lines.join("\n");
}

/** JSON output for `co-agent retry`: the durable receipt plus the local purge. */
export function coAgentRetryOutputJson(output: CoAgentRetryOutput): string {
  return `${JSON.stringify(output)}\n`;
}

/**
 * Retry output: the settled row, the proof it was based on, the inbox outcome,
 * and the next step. A retry never spawns a worker; the next resume creates a
 * fresh attempt, so the operator must resume or restart the run afterwards.
 */
export function renderCoAgentRetryReceipt(output: CoAgentRetryOutput): string {
  const { receipt } = output;
  const lines = [
    `${receipt.alreadySettled ? "already settled" : "settled"} run=${receipt.runId} ` +
      `node=${receipt.nodeId} attempt=${receipt.attemptId} launch=${receipt.launchStatus} ` +
      `previous=${receipt.previousLaunchStatus} openAttempts=${receipt.openAttemptCount} ` +
      `purgeUnblocked=${yesNo(receipt.purgeUnblocked)}`,
  ];
  if (receipt.reason !== null) lines.push(`reason=${oneLine(receipt.reason)}`);
  if (receipt.previousError !== null) lines.push(`previousError=${oneLine(receipt.previousError)}`);
  lines.push(
    `worker: terminal=${receipt.terminalName} backend=${receipt.backendId ?? "unknown"}`,
    `proof: ${describeWorkerProof(receipt.workerProof)}`,
    `inbox: ${describePurge(output.purge)}`,
    "No worker was spawned, killed, or messaged. The next resume of this node creates a fresh attempt and a fresh worker name; resume or restart the run to retry.",
  );
  return lines.join("\n");
}

/** One line naming both checked scopes and every matching terminal. */
function describeWorkerProof(proof: CoAgentWorkerProof): string {
  const scopes = proof.checkedScopes.join("+");
  if (proof.candidates.length === 0) return `checked ${scopes}; no matching terminal`;
  const candidates = proof.candidates
    .map(
      (candidate) =>
        `${candidate.terminalName ?? "unknown"} (${candidate.backendId}, ${candidate.state})`,
    )
    .join(", ");
  return `checked ${scopes}; ${candidates}`;
}

/** One line, because a skipped purge must never look like a purged one. */
function describePurge(purge: CoAgentInboxPurgeOutcome): string {
  if (purge.status === "purged") return `purged ${purge.inboxKey}`;
  if (purge.status === "failed") {
    return `purge failed for ${purge.inboxKey}: ${oneLine(purge.error)}`;
  }
  return `not purged (${purge.inboxKey ?? "no inbox key"}): ${oneLine(purge.reason)}`;
}

function yesNo(value: boolean): string {
  return value ? "yes" : "no";
}

function oneLine(text: string): string {
  return boundedCoAgentText(sanitizeCoAgentText(text).replace(/\s+/g, " ").trim());
}
