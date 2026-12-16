/**
 * Post-close inbox purge for the operator command (HCO-80).
 *
 * The workflow server owns SQLite and the run claim. This operator close path
 * does not open the `pi-co-agent` state root (server terminal cleanup and
 * cancellation reconciliation use their own lazy-loaded transport separately),
 * so the operator's own client purges a finished run's participant inbox here.
 * This module loads the co-agent client lazily so CLI startup for unrelated
 * commands does not import the transport unless a purge is actually requested.
 *
 * The purge is attempted only after the operator closed the last open row of a
 * terminal run. Terminal-run cleanup normally settles every row itself; this
 * path exists for a row whose worker could not be closed there. Such a worker is
 * closed in its own terminal backend first, and a closed row is the operator's
 * statement that it will not report again, so removing the mailbox cannot lose a
 * result the run would still accept.
 */
import type { CoAgentInboxPurgeOutcome } from "../state/co-agent.js";
import { errorMessage } from "../workflows/errors.js";

/** Inbox purge the close path runs; tests inject a fake instead of a state root. */
export type CoAgentInboxPurge = (inboxKey: string) => Promise<CoAgentInboxPurgeOutcome>;

/** Purge one run inbox through the co-agent transport, never a backend command. */
export const purgeCoAgentRunInbox: CoAgentInboxPurge = async (inboxKey) => {
  let purge: (key: string) => Promise<{ ok: boolean; error?: string }>;
  try {
    const { createCoAgentClient } = await import("../workflows/co-agent/client.js");
    const client = createCoAgentClient();
    purge = (key) => client.purgeInbox(key);
  } catch (error) {
    return {
      status: "skipped",
      inboxKey,
      reason: `the co-agent transport is unavailable: ${errorMessage(error)}`,
    };
  }
  try {
    const purged = await purge(inboxKey);
    if (!purged.ok) {
      return { status: "failed", inboxKey, error: purged.error ?? "purge was refused" };
    }
    return { status: "purged", inboxKey };
  } catch (error) {
    return { status: "failed", inboxKey, error: errorMessage(error) };
  }
};
