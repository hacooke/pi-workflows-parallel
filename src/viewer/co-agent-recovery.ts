import {
  CO_AGENT_RECOVERY_SCOPES,
  coAgentAttemptHash,
  coAgentTerminalMatchesAttempt,
  type CoAgentWorkerProof,
  type CoAgentWorkerProofCandidate,
} from "../state/co-agent.js";
import type { CoAgentClient } from "../workflows/co-agent/client.js";
import { errorMessage } from "../workflows/errors.js";

/** The transport calls the operator recovery path needs. */
export type CoAgentRecoveryTransport = Pick<CoAgentClient, "getTerminal" | "listChildren" | "list">;

/**
 * One live terminal the operator proved belongs to the attempt. The inbox key is
 * not part of the observation: the server derives it, or keeps the key the row
 * already records for this backend id, so a renamed worker keeps the mailbox it
 * actually drains.
 */
export type CoAgentAdoptObservation = {
  backendId: string;
  terminalName: string;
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
 * Every terminal either listing scope reports for this attempt, deduplicated by
 * address and sorted, or a refusal naming the scope that did not answer. A
 * spawn record is written after the terminal exists, so a partial answer is
 * never evidence that no worker exists: only both scopes answering proves the
 * set is complete.
 */
async function attemptCandidates(
  transport: CoAgentRecoveryTransport,
  row: CoAgentRecoveryRow,
  purpose: "adopt" | "retry",
): Promise<CoAgentWorkerProofCandidate[]> {
  const children = await transport.listChildren(row.orchestratorKey);
  const all = await transport.list({ scope: "co-agents" });
  if (!children.ok || !all.ok) {
    const scopes =
      `children scope ${children.ok ? "answered" : `failed (${children.error})`}, ` +
      `co-agent scope ${all.ok ? "answered" : `failed (${all.error})`}`;
    throw new Error(
      purpose === "retry"
        ? `Co-agent recovery could not prove that no live worker exists for attempt ${row.attemptId}: ${scopes}. ` +
            `Nothing was retried; an unreadable backend is never evidence that a worker is gone.`
        : `Co-agent recovery could not prove that no second live worker exists for attempt ${row.attemptId}: ${scopes}. ` +
            `Nothing was adopted; an unreadable backend is never evidence that a worker is absent.`,
    );
  }
  const candidates = new Map<string, CoAgentWorkerProofCandidate>();
  for (const terminal of [...children.value, ...all.value]) {
    // A recorded backend id is matched by address as well as by name: a
    // renamed terminal is still the same worker and must not hide from the
    // check that decides whether a write is safe.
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
  return [...candidates.values()].sort((left, right) =>
    left.backendId.localeCompare(right.backendId),
  );
}

/**
 * Resolve one terminal and require a live worker that carries this attempt's
 * identity. A missing terminal, a refused backend, a non-live state, or a name
 * that belongs to another attempt refuses before the server is asked to write.
 * Both listing scopes are then read, because adopting one worker while a second
 * live terminal carries the same attempt hash would leave an unmanaged duplicate
 * — the case runtime recovery refuses as ambiguous.
 */
export async function observeAdoptableTerminal(
  transport: CoAgentRecoveryTransport,
  row: CoAgentRecoveryRow,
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
  const candidates = await attemptCandidates(transport, row, "adopt");
  const duplicates = candidates.filter(
    (candidate) => candidate.backendId !== backendId && candidate.state === "live",
  );
  if (duplicates.length > 0) {
    const listed = duplicates
      .map(
        (candidate) => `${candidate.terminalName ?? candidate.backendId} (${candidate.backendId})`,
      )
      .join(", ");
    throw new Error(
      `Backend ${backendId} is terminal ${terminalName}, but ${duplicates.length} other live terminal(s) ` +
        `also match attempt ${row.attemptId} (hash ${coAgentAttemptHash(row)}): ${listed}. Adopting one of several ` +
        `live workers could leave an unmanaged duplicate, so nothing was adopted; close the extra terminals in the ` +
        `backend and repeat the command.`,
    );
  }
  return {
    backendId,
    terminalName,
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
  return {
    checkedScopes: [...CO_AGENT_RECOVERY_SCOPES],
    candidates: await attemptCandidates(transport, row, "retry"),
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
