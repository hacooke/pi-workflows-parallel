import type { TerminalInfo } from "@hacooke/pi-co-agent";
import { coAgentAttemptHash } from "../../state/co-agent.js";
import { isClaimLostError } from "../errors.js";
import type {
  CoAgentAdoptRequest,
  CoAgentAmbiguousRequest,
  CoAgentAttemptRecord,
  CoAgentCloseRequest,
  CoAgentReportRecord,
} from "../store.js";
import type { CoAgentNodeDefinition, CoAgentRecovery } from "../types.js";
import { coAgentInboxKeyOf, type CoAgentClient } from "./client.js";
import type { CoAgentWorker } from "./runtime.js";

/** Re-exported for the runtime and tests: the token lives in the state layer. */
export { coAgentAttemptHash };

/**
 * Restart recovery for a co-agent node attempt.
 *
 * The durable attempt row is the only identity a new runner has, so recovery is
 * adopt-first and never kills a worker just because a runner restarted:
 *
 * 1. a row with an accepted report resolves from that report without a worker
 *    handshake (the attempt already has its answer);
 * 2. a row with a backend id asks the backend for the terminal: live → adopt and
 *    keep waiting, finished/killed → adopt only to drain a report that already
 *    landed, gone → policy decides (one clean retry or a blocker);
 * 3. a row without a backend id searches the deterministic attempt hash across
 *    this run's children and the co-agent terminals: exactly one match → adopt,
 *    several → ambiguous blocker, none → policy decides.
 *
 * Recovery considers every open row of the node, not only the current attempt.
 * A single open row from an earlier attempt is adopted the same way, and the
 * report/close writes stay bound to that row while the node result belongs to
 * the current attempt. Two or more open rows are ambiguous: the runtime cannot
 * say which worker is which, so nothing is adopted, nothing is killed, and the
 * node stops with a blocker.
 *
 * Every uncertain outcome leaves a durable trace: `markCoAgentAdopted`,
 * `markCoAgentAmbiguous`, or a closed row with the reason, and every blocker
 * names the run, node, attempt, stored terminal, and last observed state.
 */

/** Store surface recovery needs; the runtime supplies the run-scoped wrapper. */
export type CoAgentRecoveryStore = {
  markCoAgentAdopted(
    runId: string,
    request: CoAgentAdoptRequest,
  ): CoAgentAttemptRecord | Promise<CoAgentAttemptRecord>;
  markCoAgentAmbiguous(
    runId: string,
    request: CoAgentAmbiguousRequest,
  ): CoAgentAttemptRecord | Promise<CoAgentAttemptRecord>;
  closeCoAgentAttempt(
    runId: string,
    request: CoAgentCloseRequest,
  ): CoAgentAttemptRecord | Promise<CoAgentAttemptRecord>;
};

/** One backend terminal that may belong to the attempt being recovered. */
export type CoAgentRecoveryCandidate = {
  backendId: string;
  terminalName?: string;
  state: string;
  agentStatus?: string;
  inboxKey: string;
};

/**
 * The attempt row a recovered worker is bound to. Report commits, reminders,
 * and the close write all go to that row; the node result still belongs to the
 * current attempt.
 */
export type CoAgentRecoveryOwner = {
  attemptId: string;
  terminalName: string;
  backendId?: string;
  launchStatus: CoAgentAttemptRecord["launchStatus"];
  report?: CoAgentReportRecord;
};

/** What the runtime does with the node's existing attempt rows. */
export type CoAgentRecoveryAction =
  /**
   * No adopted worker: spawn. `note` explains the decision; `relaunch` means the
   * current attempt owns an existing row and must reuse it instead of recording
   * a new launch.
   */
  | { action: "spawn"; note?: string; relaunch?: boolean }
  /** Adopt an existing worker. `live === false` means drain-only. */
  | {
      action: "adopt";
      attemptId: string;
      worker: CoAgentWorker;
      live: boolean;
      terminalState: string;
    }
  /** Reuse an accepted report instead of waiting for a worker. */
  | {
      action: "reported";
      attemptId: string;
      report: CoAgentReportRecord;
      terminalName: string;
      worker?: CoAgentWorker;
    }
  /** Stop the node: the outcome cannot be recovered automatically. */
  | { action: "blocked"; error: string };

export type CoAgentRecoveryOptions = {
  client: CoAgentClient;
  store: CoAgentRecoveryStore;
  node: CoAgentNodeDefinition;
  runId: string;
  nodeId: string;
  attemptId: string;
  /** This run's participant inbox key, whose children are the candidates. */
  orchestratorKey: string;
  /**
   * Every non-closed attempt row of this node, newest first, as returned by the
   * store's run-level open-attempt read.
   */
  open: CoAgentAttemptRecord[];
  /**
   * Every row of this node for this exact attempt id, open or closed. A closed
   * row with an accepted report is still the answer: the runner can die between
   * the report commit and the node result, and that attempt must never spawn a
   * second worker for work already reported.
   */
  current: CoAgentAttemptRecord[];
};

/** Recovery policy with the contract default applied. */
export function coAgentRecoveryPolicy(node: CoAgentNodeDefinition): CoAgentRecovery {
  return node.recovery ?? "manual";
}

/**
 * Decide, and durably record, what this attempt does about existing worker
 * state. Store writes that lose the run claim propagate: a fenced runner must
 * not touch another runner's worker or row.
 */
export async function reconcileCoAgentAttempt(
  options: CoAgentRecoveryOptions,
): Promise<CoAgentRecoveryAction> {
  const open = options.open.filter((row) => row.nodeId === options.nodeId);
  if (open.length === 0) return await settledOrSpawn(options);
  if (open.length > 1) {
    const listed = open
      .map(
        (row) =>
          `${row.attemptId} (launch status ${row.launchStatus}, terminal ${row.terminalName}${
            row.backendId === undefined ? "" : `, backend ${row.backendId}`
          })`,
      )
      .join("; ");
    return await ambiguousRows(
      options,
      open,
      `Co-agent node ${options.nodeId} in run ${options.runId} cannot start attempt ${options.attemptId}: ${open.length} attempt rows for this node are still open: ${listed}. Recovery cannot tell which worker belongs to which attempt, so nothing was adopted, nothing was killed, and no worker was spawned.`,
    );
  }
  const owner = open[0] as CoAgentAttemptRecord;
  // A row from an earlier attempt is still adoptable; the binding stays on the
  // row that owns the worker so reports and the close write cannot be
  // misattributed to the current attempt.
  const crossAttempt = owner.attemptId !== options.attemptId;
  return await recoverOwner(options, owner, crossAttempt);
}

/**
 * No open row: either this attempt never launched, or its row is closed.
 *
 * A closed row with an accepted report is replayed instead of spawning a second
 * worker. A closed row without a report cannot launch again under the same
 * attempt id, because the store records one launch per attempt: resume must give
 * the node a fresh attempt id, so reaching that state here is a blocker rather
 * than a duplicate spawn or a silent second worker.
 */
async function settledOrSpawn(options: CoAgentRecoveryOptions): Promise<CoAgentRecoveryAction> {
  const settled = options.current.filter((row) => row.nodeId === options.nodeId);
  const reported = settled.find((row) => row.report !== undefined);
  if (reported !== undefined) {
    const worker = workerFromRecord(reported);
    return {
      action: "reported",
      attemptId: reported.attemptId,
      report: reported.report as CoAgentReportRecord,
      terminalName: reported.terminalName,
      ...(worker === undefined ? {} : { worker }),
    };
  }
  const closed = settled.find((row) => row.launchStatus === "closed");
  if (closed !== undefined) {
    return await fail(
      options,
      closed,
      `${describeAttempt(options, closed)} already recorded a launch and was closed without an accepted report, so it cannot launch again under the same attempt id. Nothing was spawned and nothing was killed; resume this node under a fresh attempt id.`,
    );
  }
  return { action: "spawn" };
}

async function recoverOwner(
  options: CoAgentRecoveryOptions,
  owner: CoAgentAttemptRecord,
  crossAttempt: boolean,
): Promise<CoAgentRecoveryAction> {
  if (owner.report !== undefined) {
    const worker = workerFromRecord(owner);
    return {
      action: "reported",
      attemptId: owner.attemptId,
      report: owner.report,
      terminalName: owner.terminalName,
      ...(worker === undefined ? {} : { worker }),
    };
  }
  if (owner.backendId !== undefined) {
    return await recoverByIdentity(options, owner, owner.backendId, crossAttempt);
  }
  return await recoverByName(options, owner, crossAttempt);
}

/** Row that recorded a backend identity: the backend is the authority. */
async function recoverByIdentity(
  options: CoAgentRecoveryOptions,
  owner: CoAgentAttemptRecord,
  backendId: string,
  crossAttempt: boolean,
): Promise<CoAgentRecoveryAction> {
  const info = await options.client.getTerminal(backendId);
  if (!info.ok) {
    // The backend did not answer for this id. Never a blind adoption, and never
    // a closed row here: that would hide a worker that may still be live
    // (HCO-155). The recovery policy still decides between relaunch and stop.
    return await recoverWithoutWorker(
      options,
      owner,
      crossAttempt,
      `the backend does not know backend id ${backendId} (${info.error})`,
      "unanswered",
    );
  }
  const candidate = candidateOf(info.value, owner);
  if (candidate.state === "live") return await adopt(options, owner, candidate, true);
  if (candidate.state === "finished" || candidate.state === "killed") {
    return await adopt(options, owner, candidate, false);
  }
  // An unknown backend state is not a usable worker, and it is not proof that
  // the worker is gone either (`starting` and `restarting` are not), so the
  // state is named and nothing is adopted, relaunched, or closed.
  return await recoverWithoutWorker(
    options,
    owner,
    crossAttempt,
    `backend id ${backendId} reports state ${candidate.state}, which is neither live nor finished`,
    "unknown-state",
  );
}

/** Row without an identity: the deterministic attempt hash is the identity. */
async function recoverByName(
  options: CoAgentRecoveryOptions,
  owner: CoAgentAttemptRecord,
  crossAttempt: boolean,
): Promise<CoAgentRecoveryAction> {
  const hash = attemptHash(owner);
  let candidates: CoAgentRecoveryCandidate[];
  try {
    candidates = await findCandidates(options.client, options.orchestratorKey, hash);
  } catch (error) {
    return await unreadable(options, owner, crossAttempt, error);
  }
  if (candidates.length === 1) {
    const only = candidates[0] as CoAgentRecoveryCandidate;
    return await adopt(options, owner, only, only.state === "live");
  }
  if (candidates.length > 1) {
    const listed = candidates
      .map((candidate) => `${candidate.terminalName ?? candidate.backendId} (${candidate.state})`)
      .join(", ");
    return await ambiguous(
      options,
      [owner],
      `${describeAttempt(options, owner)} matches ${candidates.length} backend terminals with hash ${hash}: ${listed}. Selecting one blindly could adopt the wrong worker and spawn a duplicate, so none was adopted, none was killed, and no third worker was spawned. Recovery never retries an ambiguous set, whatever the recovery policy says.`,
    );
  }
  return await recoverWithoutWorker(
    options,
    owner,
    crossAttempt,
    `no backend terminal matches attempt hash ${hash}`,
    // Both listing scopes answered and no terminal carries the attempt hash:
    // that is proof the worker is gone.
    "proven",
  );
}

/**
 * How much the backend proved about the absence of a worker.
 *
 * - `proven`: both listing scopes answered with no match, or the recorded
 *   terminal reports `finished`/`killed`. The worker is gone.
 * - `unanswered`: the backend did not answer for the recorded id, or its listing
 *   failed. Not proof either way, and never a reason to close a row.
 * - `unknown-state`: the terminal answered with a state that is neither live nor
 *   finished (`starting`, `restarting`). The worker may exist, so nothing may be
 *   relaunched beside it.
 */
type CoAgentAbsence = "proven" | "unanswered" | "unknown-state";

/**
 * No usable candidate worker exists, and `absence` says what the backend proved.
 *
 * Only a proven absence acts on the row. An unproven one keeps the row open,
 * because terminal cleanup finds the workers it must close through open rows, so
 * a closed row could hide a live worker (HCO-155). An `unknown-state` answer also
 * never relaunches: the worker may simply be starting.
 */
async function recoverWithoutWorker(
  options: CoAgentRecoveryOptions,
  owner: CoAgentAttemptRecord,
  crossAttempt: boolean,
  reason: string,
  absence: CoAgentAbsence,
): Promise<CoAgentRecoveryAction> {
  const head = `${describeAttempt(options, owner)} cannot be adopted: ${reason}.`;
  if (absence === "unknown-state") {
    const error = `${head} That is not proof the worker is gone, so this node stops without adopting, relaunching, or closing anything; the attempt row stays open for terminal-run cleanup.`;
    return { action: "blocked", error: operatorStep(options, [owner], error, "unproven") };
  }
  if (absence === "unanswered" && coAgentRecoveryPolicy(options.node) !== "idempotent") {
    // Not proof the worker is gone, so the manual blocker keeps the row open.
    const error = `${head} That is not proof the worker is gone, so this node stops without closing the row and without spawning a worker; terminal-run cleanup retries the close when the run ends.`;
    return { action: "blocked", error: operatorStep(options, [owner], error, "unproven") };
  }
  if (coAgentRecoveryPolicy(options.node) !== "idempotent") {
    return await fail(
      options,
      owner,
      `${head} Recovery policy is manual, so this node stops instead of spawning a second worker.`,
    );
  }
  if (!crossAttempt) {
    // One clean retry of this exact attempt. The row is marked ambiguous first,
    // so the trace records that the previous identity is gone and the relaunch
    // is a decision, not a silent second worker.
    await options.store.markCoAgentAmbiguous(options.runId, {
      attemptId: owner.attemptId,
      error: `${head} Recovery policy is idempotent, so this attempt relaunches one worker under the same attempt id.`,
    });
    return {
      action: "spawn",
      relaunch: true,
      note: `${head} Recovery policy is idempotent: relaunching one worker for this attempt under the same deterministic name.`,
    };
  }
  // The row belongs to an earlier attempt, so there is nothing to relaunch: let
  // the current attempt spawn its own worker instead of failing the node for old
  // state. Only a proven absence closes that old row; an unanswered probe keeps
  // it open so terminal cleanup can retry the close there.
  await options.store.markCoAgentAmbiguous(options.runId, {
    attemptId: owner.attemptId,
    error: `${head} Recovery policy is idempotent, so this dead attempt row is settled and attempt ${options.attemptId} spawns its own worker.`,
  });
  if (absence === "proven") {
    await closeRow(
      options,
      owner.attemptId,
      `${head} Settled before attempt ${options.attemptId}.`,
    );
  }
  return {
    action: "spawn",
    note:
      absence === "proven"
        ? `${head} Recovery policy is idempotent: attempt ${owner.attemptId} is settled as closed and attempt ${options.attemptId} spawns one worker.`
        : `${head} Recovery policy is idempotent: attempt ${owner.attemptId} stays open for terminal-run cleanup and attempt ${options.attemptId} spawns one worker.`,
  };
}

/** Adopt one candidate and record it durably against the owning row. */
async function adopt(
  options: CoAgentRecoveryOptions,
  owner: CoAgentAttemptRecord,
  candidate: CoAgentRecoveryCandidate,
  live: boolean,
): Promise<CoAgentRecoveryAction> {
  const worker: CoAgentWorker = {
    backendId: candidate.backendId,
    terminalName: candidate.terminalName ?? owner.terminalName,
    inboxKey: candidate.inboxKey,
  };
  await options.store.markCoAgentAdopted(options.runId, {
    attemptId: owner.attemptId,
    backendId: worker.backendId,
    terminalName: worker.terminalName,
    inboxKey: worker.inboxKey,
  });
  // Adoption never interrupts and never kills: a live worker keeps working and
  // a finished one keeps its terminal for inspection.
  return {
    action: "adopt",
    attemptId: owner.attemptId,
    worker,
    live,
    terminalState: candidate.state,
  };
}

/**
 * Ambiguous outcome: record it on every affected row and leave those rows open,
 * because they still point at terminals that may be running. No candidate is
 * killed and no third worker is spawned.
 */
function ambiguous(
  options: CoAgentRecoveryOptions,
  rows: CoAgentAttemptRecord[],
  error: string,
): Promise<CoAgentRecoveryAction> {
  return ambiguousRows(options, rows, error);
}

async function ambiguousRows(
  options: CoAgentRecoveryOptions,
  rows: CoAgentAttemptRecord[],
  error: string,
): Promise<CoAgentRecoveryAction> {
  for (const row of rows) {
    await options.store.markCoAgentAmbiguous(options.runId, {
      attemptId: row.attemptId,
      error,
    });
  }
  return { action: "blocked", error: operatorStep(options, rows, error, "ambiguous") };
}

/**
 * Unrecoverable outcome: close every row with the reason and fail with the
 * operator-ready text. Closing is what keeps a manual recovery from blocking
 * every later attempt of the node forever; the trace keeps the evidence.
 */
async function fail(
  options: CoAgentRecoveryOptions,
  owner: CoAgentAttemptRecord,
  error: string,
): Promise<CoAgentRecoveryAction> {
  await closeRow(options, owner.attemptId, error);
  return { action: "blocked", error: operatorStep(options, [owner], error, "closed") };
}

/**
 * The backend could not be asked at all. That is not ambiguity and not proof
 * that nothing exists, so the row is marked ambiguous (evidence, no adoption)
 * and left open: terminal-run cleanup retries the worker close, and closing the
 * row here would hide a worker that may still be live.
 */
async function unreadable(
  options: CoAgentRecoveryOptions,
  owner: CoAgentAttemptRecord,
  crossAttempt: boolean,
  error: unknown,
): Promise<CoAgentRecoveryAction> {
  const detail = error instanceof Error ? error.message : String(error);
  const head = `${describeAttempt(options, owner)} cannot be recovered: ${detail}`;
  await options.store.markCoAgentAmbiguous(options.runId, {
    attemptId: owner.attemptId,
    error: `${head} The attempt row stays open because the worker is not proven gone; no worker was adopted or killed.${crossAttempt ? ` Attempt ${options.attemptId} may still recover on a retry.` : ""}`,
  });
  return { action: "blocked", error: operatorStep(options, [owner], head, "unproven") };
}

async function closeRow(
  options: CoAgentRecoveryOptions,
  attemptId: string,
  error: string,
): Promise<void> {
  try {
    await options.store.closeCoAgentAttempt(options.runId, { attemptId, error });
  } catch (closeError) {
    // A fenced runner must stop writing; any other close failure must not hide
    // the recovery error the node is about to report.
    if (isClaimLostError(closeError)) throw closeError;
  }
}

/**
 * Operator-visible next step. `pi-co-agent` ships no CLI, so the text names only
 * actions that exist: inspect the stored terminal in the backend, mark the
 * attempt row closed with the operator command, then retry the run.
 */
function operatorStep(
  options: CoAgentRecoveryOptions,
  rows: CoAgentAttemptRecord[],
  error: string,
  outcome: "ambiguous" | "closed" | "unproven",
): string {
  const described = rows
    .map(
      (row) =>
        `attempt ${row.attemptId} (launch status ${row.launchStatus}, terminal ${row.terminalName}${
          row.backendId === undefined ? "" : `, backend ${row.backendId}`
        }, ${
          row.report === undefined ? "no accepted report" : `accepted ${row.report.state} report`
        })`,
    )
    .join("; ");
  const recorded =
    outcome === "closed"
      ? "The attempt row is now recorded as closed with this reason, so a later attempt of this node is not blocked by it."
      : outcome === "unproven"
        ? "The attempt row stays open because the backend did not prove the worker gone. Terminal-run cleanup closes that worker and only then closes the row, so nothing is hidden and no duplicate worker is spawned."
        : "The attempt row is recorded as ambiguous with this reason and keeps its row as evidence; a later attempt of this node still starts, because that row belongs to an earlier attempt.";
  return [
    error,
    recorded,
    `Affected rows: ${described}.`,
    `Next step: check the stored terminal in your terminal backend. Nothing here kills it. If that worker is live, bind it with pi-workflows co-agent adopt <runId> ${options.nodeId} <attemptId> --backend <terminal> --yes, or mark a dead row closed with pi-workflows co-agent close <runId> ${options.nodeId} <attemptId>. To let the node run again, settle the dead row with pi-workflows co-agent retry <runId> ${options.nodeId} <attemptId> --yes and then resume the run, or set recovery: "idempotent" on the node to allow an automatic relaunch next time. No command here kills a worker or spawns a duplicate.`,
  ].join(" ");
}

/** Backend terminals that carry this attempt's hash, deduplicated by address. */
export async function findCandidates(
  client: CoAgentClient,
  orchestratorKey: string,
  hash: string,
): Promise<CoAgentRecoveryCandidate[]> {
  const terminals = await findCandidateTerminals(client, orchestratorKey);
  const candidates: CoAgentRecoveryCandidate[] = [];
  for (const terminal of terminals) {
    if (!matchesHash(terminal, hash)) continue;
    candidates.push({
      backendId: terminal.address,
      ...(terminal.name === undefined ? {} : { terminalName: terminal.name }),
      state: terminal.state,
      ...(terminal.agentStatus === undefined ? {} : { agentStatus: terminal.agentStatus }),
      inboxKey: coAgentInboxKeyOf(terminal),
    });
  }
  return candidates;
}

/**
 * Every terminal the two listing scopes can see, deduplicated by address.
 *
 * Both scopes are always consulted: a spawn record is written *after* the
 * terminal exists, so a crash in that window makes the children scope answer an
 * empty list while the worker is live. An empty answer is therefore not proof
 * that no worker exists, and only a failed *both* scopes call is an error.
 */
async function findCandidateTerminals(
  client: CoAgentClient,
  orchestratorKey: string,
): Promise<TerminalInfo[]> {
  const children = await client.listChildren(orchestratorKey);
  const all = await client.list({ scope: "co-agents" });
  if (!children.ok && !all.ok) {
    throw new Error(
      `Co-agent recovery could not list backend terminals: children scope failed (${children.error}) and co-agent scope failed (${all.error})`,
    );
  }
  const merged = new Map<string, TerminalInfo>();
  for (const terminal of [...(children.ok ? children.value : []), ...(all.ok ? all.value : [])]) {
    if (!merged.has(terminal.address)) merged.set(terminal.address, terminal);
  }
  return [...merged.values()];
}

/** True when a terminal name carries the attempt hash token. */
function matchesHash(terminal: TerminalInfo, hash: string): boolean {
  const name = terminal.name ?? "";
  return name.toLowerCase().includes(hash);
}

function attemptHash(owner: CoAgentAttemptRecord): string {
  return coAgentAttemptHash(owner);
}

function candidateOf(
  terminal: TerminalInfo,
  owner: CoAgentAttemptRecord,
): CoAgentRecoveryCandidate {
  return {
    backendId: terminal.address,
    terminalName: terminal.name ?? owner.terminalName,
    state: terminal.state,
    ...(terminal.agentStatus === undefined ? {} : { agentStatus: terminal.agentStatus }),
    inboxKey: owner.inboxKey ?? coAgentInboxKeyOf(terminal),
  };
}

function workerFromRecord(owner: CoAgentAttemptRecord): CoAgentWorker | undefined {
  if (owner.backendId === undefined || owner.inboxKey === undefined) return undefined;
  return {
    backendId: owner.backendId,
    terminalName: owner.terminalName,
    inboxKey: owner.inboxKey,
  };
}

/** Stable description of what is being recovered, used by every message. */
function describeAttempt(options: CoAgentRecoveryOptions, owner: CoAgentAttemptRecord): string {
  const identity =
    owner.backendId === undefined
      ? `terminal ${owner.terminalName} (no backend id recorded)`
      : `terminal ${owner.terminalName} (backend ${owner.backendId})`;
  const current =
    owner.attemptId === options.attemptId
      ? `attempt ${options.attemptId}`
      : `attempt ${options.attemptId} while earlier attempt ${owner.attemptId} is still open`;
  return `Co-agent node ${options.nodeId} in run ${options.runId} could not start ${current}: the recorded worker is ${identity} with launch status ${owner.launchStatus}`;
}
