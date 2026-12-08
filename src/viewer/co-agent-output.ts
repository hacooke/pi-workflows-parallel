/**
 * Text rendering for the co-agent operator command (HCO-80).
 *
 * The receipts are the durable truth; this module only formats them, so the
 * `--json` output and the text output can never disagree about what the server
 * recorded.
 */
import type {
  CoAgentAttemptList,
  CoAgentCloseOutput,
  CoAgentInboxPurgeOutcome,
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
        `report=${attempt.reportState ?? "none"} reminders=${attempt.reminderCount} ` +
        `retained=${yesNo(attempt.retained)} ambiguous=${yesNo(attempt.ambiguous)} ` +
        `closed=${yesNo(attempt.closed)} closable=${yesNo(attempt.closable)}`,
    );
    if (attempt.lastReminderAt !== null) {
      lines.push(`  lastReminder=${attempt.lastReminderAt}`);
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
  return text.replace(/\s+/g, " ").trim();
}
