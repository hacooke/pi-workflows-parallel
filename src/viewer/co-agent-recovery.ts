import {
  CO_AGENT_RECOVERY_SCOPES,
  coAgentAttemptHash,
  coAgentTerminalMatchesAttempt,
  type CoAgentWorkerProof,
  type CoAgentWorkerProofCandidate,
} from "../state/co-agent.js";
import { coAgentInboxKeyOf, type CoAgentClient } from "../workflows/co-agent/client.js";
import { errorMessage } from "../workflows/errors.js";

/** The transport calls the operator recovery path needs. */
export type CoAgentRecoveryTransport = Pick<CoAgentClient, "getTerminal" | "listChildren" | "list">;

/** One live terminal the operator proved belongs to the attempt. */
export type CoAgentAdoptObservation = {
  backendId: string;
  terminalName: string;
  inboxKey: string;
  observedState: "live";
  observedAt: string;
};

/** Attempt identity the operator command resolved from the server. */
export type CoAgentRecoveryRow = {
  runId: string;
  nodeId: string;
  attemptId: string;
  terminalName: string;
  backendId: string | null;
  orchestratorKey: string;
};

/** Attempt identity needed to judge one adopt observation. */
export type CoAgentAdoptIdentity = Pick<
  CoAgentRecoveryRow,
  "runId" | "nodeId" | "attemptId" | "terminalName"
>;

/**
 * Resolve one terminal and require a live worker that carries this attempt's
 * identity. A missing terminal, a refused backend, a non-live state, or a name
 * that belongs to another attempt refuses before the server is asked to write.
 */
export async function observeAdoptableTerminal(
  transport: CoAgentRecoveryTransport,
  row: CoAgentAdoptIdentity,
  backendId: string,
): Promise<CoAgentAdoptObservation> {
  const info = await transport.getTerminal(backendId);
  if (!info.ok) {
    throw new Error(
      `The terminal backend does not know backend id ${backendId}: ${info.error}. ` +
        `Nothing was adopted; inspect backend terminals before retrying.`,
    );
  }
  const terminalName = info.value.name ?? "";
  if (!coAgentTerminalMatchesAttempt(row, terminalName)) {
    throw new Error(
      `Backend ${backendId} is terminal ${terminalName || "unknown"}, which does not match attempt ` +
        `${row.attemptId} (stored terminal ${row.terminalName}, attempt hash ` +
        `${coAgentAttemptHash(row)}). Nothing was adopted; a terminal from another attempt or run cannot be bound.`,
    );
  }
  if (info.value.state !== "live") {
    throw new Error(
      `Backend ${backendId} is terminal ${terminalName} in state ${info.value.state}, not live. ` +
        `Adopt requires a live worker; inspect the terminal and close the attempt row instead. Nothing was adopted.`,
    );
  }
  return {
    backendId,
    terminalName,
    inboxKey: coAgentInboxKeyOf({ address: info.value.address, name: info.value.name }),
    observedState: "live",
    observedAt: new Date().toISOString(),
  };
}

/**
 * Collect the evidence a retry needs. Both scopes must answer: a failed scope
 * leaves the worker set unknown, and an unknown set is never treated as proof.
 */
export async function observeRetryProof(
  transport: CoAgentRecoveryTransport,
  row: CoAgentRecoveryRow,
): Promise<CoAgentWorkerProof> {
  const children = await transport.listChildren(row.orchestratorKey);
  const all = await transport.list({ scope: "co-agents" });
  if (!children.ok || !all.ok) {
    throw new Error(
      `Co-agent recovery could not prove that no live worker exists for attempt ${row.attemptId}: ` +
        `children scope ${children.ok ? "answered" : `failed (${children.error})`}, ` +
        `co-agent scope ${all.ok ? "answered" : `failed (${all.error})`}. Nothing was retried; ` +
        `an unreadable backend is never evidence that a worker is gone.`,
    );
  }
  const candidates = new Map<string, CoAgentWorkerProofCandidate>();
  for (const terminal of [...children.value, ...all.value]) {
    // A recorded backend id is matched by address as well as by name: a
    // renamed terminal is still the same worker and must not hide from the
    // proof that decides whether a retry is safe.
    if (
      terminal.address !== row.backendId &&
      !coAgentTerminalMatchesAttempt(row, terminal.name ?? "")
    ) {
      continue;
    }
    candidates.set(terminal.address, {
      backendId: terminal.address,
      terminalName: terminal.name ?? null,
      state: terminal.state,
    });
  }
  return {
    checkedScopes: [...CO_AGENT_RECOVERY_SCOPES],
    candidates: [...candidates.values()].sort((left, right) =>
      left.backendId.localeCompare(right.backendId),
    ),
    observedAt: new Date().toISOString(),
  };
}

/** Load the co-agent client lazily so unrelated CLI commands never import it. */
export async function defaultCoAgentRecoveryTransport(): Promise<CoAgentRecoveryTransport> {
  const { createCoAgentClient } = await import("../workflows/co-agent/client.js");
  return createCoAgentClient();
}

/** One refusal message for a transport that could not even be loaded. */
export function recoveryTransportError(error: unknown): string {
  return `The co-agent transport is unavailable: ${errorMessage(error)}`;
}
