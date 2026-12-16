#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { builtinWorkflowCatalog } from "../builtins/catalog.js";
import { WorkflowClient, WorkflowClientVersionError } from "../client/client.js";
import { materializeRunView } from "../client/materialize.js";
import { syncHerdrPlugin } from "../herdr/setup.js";
import { serverLockPath, stopRecordedServer } from "../server/lock.js";
import {
  CO_AGENT_CLOSE_OUTPUT_SCHEMA,
  CO_AGENT_RETRY_OUTPUT_SCHEMA,
  coAgentAdoptRefusal,
  coAgentRetryRefusal,
  type CoAgentAdoptReceipt,
  type CoAgentAttemptList,
  type CoAgentAttemptSummary,
  type CoAgentCloseOutput,
  type CoAgentInboxPurgeOutcome,
  type CoAgentRetryOutput,
} from "../state/co-agent.js";
import { parseJson, type JsonValue } from "../state/json.js";
import { renderWorkflowValidationReport, validateWorkflowRef } from "../workflows/validate.js";
import { verifyInactiveBackup } from "./backup.js";
import {
  coAgentAdoptReceiptJson,
  coAgentAttemptListJson,
  coAgentCloseOutputJson,
  coAgentRetryOutputJson,
  renderCoAgentAdoptReceipt,
  renderCoAgentAttemptList,
  renderCoAgentCloseReceipt,
  renderCoAgentRetryReceipt,
} from "./co-agent-output.js";
import { purgeCoAgentRunInbox, type CoAgentInboxPurge } from "./co-agent-purge.js";
import {
  defaultCoAgentRecoveryTransport,
  observeAdoptableTerminal,
  observeRetryProof,
  recoveryTransportError,
  type CoAgentRecoveryRow,
  type CoAgentRecoveryTransport,
} from "./co-agent-recovery.js";
import { renderClientView, runViewer } from "./tui.js";

const CLI_CLIENT_ID = "pi-workflows-cli";

const USAGE = `pi-workflows — workflow runs and managed resources

Usage:
  pi-workflows view [runId] [--once]
  pi-workflows runs
  pi-workflows workflow validate <path-or-ref> [--input-json <json|@file>] [--json]
  pi-workflows resource-managers
  pi-workflows resource-manager <resource-manager> <key>
  pi-workflows co-agent list [runId] [--open] [--json]
  pi-workflows co-agent close <runId> <nodeId> [attemptId] [--reason <text>] [--json]
  pi-workflows co-agent adopt <runId> <nodeId> <attemptId> --backend <terminal> --yes [--json]
  pi-workflows co-agent retry <runId> <nodeId> <attemptId> [--reason <text>] --yes [--json]
  pi-workflows state status
  pi-workflows state verify [inactive-backup]
  pi-workflows state backup <destination>
  pi-workflows state prune --before <timestamp> --dry-run
  pi-workflows state prune --before <timestamp> --backup <absolute-path> --apply
  pi-workflows server start
  pi-workflows server status
  pi-workflows server stop
  pi-workflows server run [-- <extra pi args>]
  pi-workflows herdr sync [--json]
  pi-workflows herdr setup [--json]

Active state is available only through the package-owned workflow server.
`;

export type CliArgs = {
  command: string;
  workflowAction?: "validate";
  workflowRef?: string;
  inputJson?: string;
  runId?: string;
  resourceManagerName?: string;
  resourceKey?: string;
  herdrAction?: string;
  coAgentAction?: "list" | "close" | "adopt" | "retry";
  nodeId?: string;
  attemptId?: string;
  backendId?: string;
  confirmed?: boolean;
  openOnly?: boolean;
  reason?: string;
  serverAction?: "start" | "status" | "stop" | "run";
  stateAction?: "status" | "verify" | "backup" | "prune";
  backupDestination?: string;
  verifyBackup?: string;
  pruneBefore?: string;
  pruneApply?: boolean;
  once: boolean;
  json: boolean;
  piArgs?: string[] | undefined;
};

export function parseCliArgs(argv: string[]): CliArgs {
  const args = [...argv];
  const command = args[0] && !args[0].startsWith("-") ? (args.shift() as string) : "view";
  if (
    ![
      "view",
      "runs",
      "resource-managers",
      "resource-manager",
      "state",
      "server",
      "herdr",
      "co-agent",
      "workflow",
      "help",
    ].includes(command)
  ) {
    throw new Error(`Unknown command: ${command}`);
  }
  let once = false;
  let json = false;
  let project: string | undefined;
  let pruneBefore: string | undefined;
  let backupDestination: string | undefined;
  let pruneApply = false;
  let pruneDryRun = false;
  let openOnly = false;
  let reason: string | undefined;
  let backendId: string | undefined;
  let confirmed = false;
  let inputJson: string | undefined;
  const positionals: string[] = [];
  const piArgs: string[] = [];

  while (args.length > 0) {
    const arg = args.shift() as string;
    if (arg === "--project") project = requiredValue(args, "--project");
    else if (arg === "--before") pruneBefore = requiredValue(args, "--before");
    else if (arg === "--backup") backupDestination = requiredValue(args, "--backup");
    else if (arg === "--apply") pruneApply = true;
    else if (arg === "--dry-run") pruneDryRun = true;
    else if (arg === "--open") openOnly = true;
    else if (arg === "--reason") reason = requiredValue(args, "--reason");
    else if (arg === "--backend") backendId = requiredValue(args, "--backend");
    else if (arg === "--yes" || arg === "-y") confirmed = true;
    else if (arg === "--input-json") inputJson = requiredValue(args, "--input-json");
    else if (arg === "--once") once = true;
    else if (arg === "--json") json = true;
    else if (arg === "--help" || arg === "-h") return { command: "help", once, json };
    else if (arg === "--") piArgs.push(...args.splice(0));
    else if (arg.startsWith("-")) throw new Error(`Unknown argument: ${arg}`);
    else positionals.push(arg);
  }

  if (command !== "co-agent" && (openOnly || reason !== undefined)) {
    throw new Error("--open and --reason are available only for co-agent");
  }
  if (command !== "co-agent" && (backendId !== undefined || confirmed)) {
    throw new Error("--backend and --yes are available only for co-agent adopt and retry");
  }
  if (command !== "workflow" && inputJson !== undefined) {
    throw new Error("--input-json is available only for workflow validate");
  }
  if (command !== "herdr" && command !== "co-agent" && command !== "workflow" && json) {
    throw new Error("--json is available only for herdr sync, co-agent, and workflow validate");
  }
  if (command === "workflow") {
    // Resolution always uses the working directory and this command changes
    // nothing, so flags from the other commands must not be accepted silently.
    const unsupported: string[] = [];
    if (project !== undefined) unsupported.push("--project");
    if (pruneBefore !== undefined) unsupported.push("--before");
    if (backupDestination !== undefined) unsupported.push("--backup");
    if (pruneApply) unsupported.push("--apply");
    if (pruneDryRun) unsupported.push("--dry-run");
    if (unsupported.length > 0) {
      throw new Error(
        `workflow validate resolves refs from the working directory and does not accept ${unsupported.join(", ")}`,
      );
    }
    // `--once` belongs to the viewer: validate prints one report and exits, so
    // a single-shot flag has nothing to change and must not be accepted.
    if (once) {
      throw new Error(
        "workflow validate does not accept --once; it always prints one report and exits",
      );
    }
    if (positionals[0] !== "validate") {
      throw new Error("workflow requires the validate action");
    }
    const ref = positionals[1];
    if (ref === undefined || positionals.length !== 2) {
      throw new Error("workflow validate requires one path or workflow ref");
    }
    return {
      command,
      workflowAction: "validate",
      workflowRef: ref,
      ...(inputJson === undefined ? {} : { inputJson }),
      once,
      json,
    };
  }
  if (command === "server") {
    if (project !== undefined) throw new Error("The global server does not accept --project");
    const action = positionals[0];
    if (action !== "start" && action !== "status" && action !== "stop" && action !== "run") {
      throw new Error("server requires start, status, stop, or run");
    }
    if (positionals.length !== 1) throw new Error("server accepts one lifecycle action");
    if (piArgs.length > 0 && action !== "run") {
      throw new Error("Extra Pi arguments are available only for server run");
    }
    return { command, serverAction: action, once, json, piArgs };
  }
  if (command === "resource-manager") {
    if (positionals.length !== 2)
      throw new Error("resource-manager requires <resource-manager> and <key>");
    return {
      command,
      resourceManagerName: positionals[0] as string,
      resourceKey: positionals[1] as string,
      once,
      json,
    };
  }
  if (command === "state") {
    const action = positionals[0];
    if (action !== "status" && action !== "verify" && action !== "backup" && action !== "prune") {
      throw new Error("state requires status, verify, backup, or prune");
    }
    if (action === "prune") {
      if (positionals.length !== 1) throw new Error("state prune accepts no positional arguments");
      if (pruneBefore === undefined) throw new Error("state prune requires --before <timestamp>");
      if (pruneApply === pruneDryRun) {
        throw new Error("state prune requires exactly one of --dry-run or --apply");
      }
      if (pruneApply && backupDestination === undefined) {
        throw new Error("state prune --apply requires --backup <absolute-path>");
      }
      if (pruneDryRun && backupDestination !== undefined) {
        throw new Error("state prune --dry-run does not accept --backup");
      }
      return {
        command,
        stateAction: action,
        pruneBefore,
        pruneApply,
        ...(backupDestination === undefined ? {} : { backupDestination }),
        once,
        json,
      };
    }
    if (action === "backup") {
      if (positionals.length !== 2) throw new Error("state backup requires <destination>");
      return {
        command,
        stateAction: action,
        backupDestination: positionals[1] as string,
        once,
        json,
      };
    }
    if (action === "verify") {
      if (positionals.length > 2) throw new Error("state verify accepts one inactive backup path");
      return {
        command,
        stateAction: action,
        ...(positionals[1] === undefined ? {} : { verifyBackup: positionals[1] }),
        once,
        json,
      };
    }
    if (positionals.length !== 1) throw new Error(`state ${action} accepts no other arguments`);
    return { command, stateAction: action, once, json };
  }
  if (command === "herdr") {
    if (positionals.length !== 1 || !["sync", "setup"].includes(positionals[0] as string)) {
      throw new Error("herdr requires the sync or setup action");
    }
    return { command, herdrAction: positionals[0] as string, once, json };
  }
  if (command === "co-agent")
    return parseCoAgentArgs(positionals, {
      once,
      json,
      openOnly,
      reason,
      backendId,
      confirmed,
    });
  if (positionals.length > 1) throw new Error(`Unexpected argument: ${positionals[1]}`);
  return {
    command,
    ...(positionals[0] === undefined ? {} : { runId: positionals[0] }),
    once,
    json,
  };
}

/**
 * `co-agent list [runId]` reads every run when no run id is given, because an
 * operator normally starts from "what is still blocking this workflow".
 * `close`, `adopt`, and `retry` all name the run and node. `close` accepts the
 * attempt id when a node has several rows; `adopt` and `retry` require it, so a
 * worker can never be bound to, or a row settled as, "whatever was newest".
 * `adopt` requires `--backend` and both `adopt` and `retry` require `--yes`.
 */
function parseCoAgentArgs(
  positionals: string[],
  shared: {
    once: boolean;
    json: boolean;
    openOnly: boolean;
    reason: string | undefined;
    backendId: string | undefined;
    confirmed: boolean;
  },
): CliArgs {
  const action = positionals[0];
  if (action === "list") {
    if (positionals.length > 2) throw new Error("co-agent list accepts at most one run id");
    if (shared.reason !== undefined) throw new Error("co-agent list does not accept --reason");
    if (shared.backendId !== undefined) throw new Error("co-agent list does not accept --backend");
    if (shared.confirmed) throw new Error("co-agent list does not accept --yes");
    return {
      command: "co-agent",
      coAgentAction: "list",
      ...(positionals[1] === undefined ? {} : { runId: positionals[1] }),
      openOnly: shared.openOnly,
      once: shared.once,
      json: shared.json,
    };
  }
  if (action === "close") {
    if (positionals.length < 3 || positionals.length > 4) {
      throw new Error("co-agent close requires <runId> <nodeId> [attemptId]");
    }
    if (shared.openOnly) throw new Error("co-agent close does not accept --open");
    if (shared.backendId !== undefined) throw new Error("co-agent close does not accept --backend");
    if (shared.confirmed) throw new Error("co-agent close does not accept --yes");
    return {
      command: "co-agent",
      coAgentAction: "close",
      runId: positionals[1] as string,
      nodeId: positionals[2] as string,
      ...(positionals[3] === undefined ? {} : { attemptId: positionals[3] }),
      ...(shared.reason === undefined ? {} : { reason: shared.reason }),
      once: shared.once,
      json: shared.json,
    };
  }
  if (action !== "adopt" && action !== "retry") {
    throw new Error("co-agent requires the list, close, adopt, or retry action");
  }
  if (positionals.length !== 4) {
    throw new Error(`co-agent ${action} requires <runId> <nodeId> <attemptId>`);
  }
  if (shared.openOnly) throw new Error(`co-agent ${action} does not accept --open`);
  if (action === "adopt" && shared.backendId === undefined) {
    throw new Error("co-agent adopt requires --backend <terminal>");
  }
  if (action === "retry" && shared.backendId !== undefined) {
    throw new Error("co-agent retry does not accept --backend; it proves the worker set itself");
  }
  if (action === "adopt" && shared.reason !== undefined) {
    throw new Error("co-agent adopt does not accept --reason");
  }
  return {
    command: "co-agent",
    coAgentAction: action,
    runId: positionals[1] as string,
    nodeId: positionals[2] as string,
    attemptId: positionals[3] as string,
    ...(shared.backendId === undefined ? {} : { backendId: shared.backendId }),
    ...(shared.reason === undefined ? {} : { reason: shared.reason }),
    confirmed: shared.confirmed,
    once: shared.once,
    json: shared.json,
  };
}

/**
 * A command-line misuse: bad arguments, an unreadable input file, or an
 * unparsable `--input-json`. The shell contract separates this from a workflow
 * that was read and found invalid.
 */
class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  let args: CliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n\n${USAGE}`);
    return 2;
  }
  if (args.command === "help") {
    process.stdout.write(USAGE);
    return 0;
  }

  try {
    if (args.command === "workflow") {
      return await runWorkflowValidateCommand(args);
    }
    if (args.command === "server") {
      return await runServer(args.serverAction as "start" | "status" | "stop" | "run", args.piArgs);
    }
    if (args.command === "herdr") {
      const result = syncHerdrPlugin(packageRoot());
      process.stdout.write(args.json ? `${JSON.stringify(result)}\n` : `${result.message}\n`);
      return 0;
    }
    if (
      args.command === "state" &&
      args.stateAction === "verify" &&
      args.verifyBackup !== undefined
    ) {
      verifyInactiveBackup(args.verifyBackup);
      process.stdout.write(`Inactive SQLite backup is valid: ${path.resolve(args.verifyBackup)}\n`);
      return 0;
    }

    if (
      args.command === "state" &&
      args.stateAction === "prune" &&
      args.backupDestination !== undefined &&
      !path.isAbsolute(args.backupDestination)
    ) {
      throw new Error("state prune backup path must be absolute");
    }

    const client = new WorkflowClient({ clientId: CLI_CLIENT_ID });
    try {
      await client.ensureRunning();
      if (args.command === "runs") {
        const runs = await firstRunsView(client);
        printJsonLines(runs);
        return 0;
      }
      if (args.command === "resource-managers" || args.command === "resource-manager") {
        const response = await client.request({
          operation:
            args.command === "resource-managers" ? "resourceManager.list" : "resourceManager.get",
          payload: {
            projectPath: process.cwd(),
            ...(args.command === "resource-manager"
              ? {
                  resourceManager: args.resourceManagerName as string,
                  key: args.resourceKey as string,
                }
              : {}),
          },
        });
        requireAccepted(response);
        process.stdout.write(`${JSON.stringify(response.receipt ?? null, null, 2)}\n`);
        return 0;
      }
      if (args.command === "state") {
        await runStateCommand(client, args);
        return 0;
      }
      if (args.command === "co-agent") {
        await runCoAgentCommand(client, args, {
          listRuns: () => firstRunsView(client),
        });
        return 0;
      }
      if (args.command === "view") {
        if (args.once || !process.stdout.isTTY) {
          const view =
            args.runId === undefined
              ? await firstRunsView(client)
              : await firstRunView(client, args.runId);
          process.stdout.write(
            `${renderClientView(view, process.stdout.columns ?? 100, Number.MAX_SAFE_INTEGER, 0, 0).join("\n")}\n`,
          );
        } else {
          await runViewer({ client, runId: args.runId });
        }
        return 0;
      }
    } finally {
      await client.close();
    }
    process.stderr.write(`Unknown command: ${args.command}\n\n${USAGE}`);
    return 2;
  } catch (error) {
    process.stderr.write(`${errorMessage(error)}\n`);
    return error instanceof CliUsageError ? 2 : 1;
  }
}

/**
 * `workflow validate` loads and compiles a workflow in this process. It never
 * contacts the workflow server, opens durable state, or creates a run, so it
 * works before any run exists and changes nothing when it reports a fault.
 */
export async function runWorkflowValidateCommand(args: CliArgs): Promise<number> {
  const ref = args.workflowRef;
  if (ref === undefined) {
    throw new CliUsageError("workflow validate requires a path or workflow ref");
  }
  const inputText = args.inputJson;
  const result = await validateWorkflowRef(ref, {
    cwd: process.cwd(),
    // The CLI validates the same discovery set the server would start.
    catalog: builtinWorkflowCatalog,
    ...(inputText === undefined ? {} : { input: readWorkflowInputArgument(inputText) }),
  });
  process.stdout.write(
    args.json ? `${JSON.stringify(result)}\n` : `${renderWorkflowValidationReport(result)}\n`,
  );
  if (result.ok) return 0;
  // An unknown ref or unreadable file is a usage error, not a workflow that was
  // read and found invalid.
  return result.diagnostics.some((diagnostic) => diagnostic.code === "workflowRefUnknown") ? 2 : 1;
}

/**
 * The workflow input is either inline JSON or `@file`. The two forms stay
 * explicit, because guessing between a path and a JSON literal turns a typo
 * into a confusing workflow input error instead of a usage error.
 */
function readWorkflowInputArgument(value: string): unknown {
  const text = value.trim();
  if (text.startsWith("@")) {
    const filePath = path.resolve(text.slice(1));
    let content: string;
    try {
      content = readFileSync(filePath, "utf8");
    } catch (error) {
      throw new CliUsageError(
        `Cannot read workflow input file ${filePath}: ${errorMessage(error)}`,
      );
    }
    try {
      return parseJson(content);
    } catch (error) {
      throw new CliUsageError(
        `Workflow input file ${filePath} is not valid JSON: ${errorMessage(error)}`,
      );
    }
  }
  if (text.length === 0) {
    throw new CliUsageError("--input-json requires a JSON value or @file");
  }
  try {
    return parseJson(text);
  } catch (error) {
    throw new CliUsageError(`--input-json is not valid JSON: ${errorMessage(error)}`);
  }
}

/**
 * Operator co-agent command (HCO-80, HCO-95). Every action goes through the
 * workflow server: `list` reads the durable attempt rows, `close` and `retry`
 * settle one row, and `adopt` binds one proven live worker to one row.
 *
 * The server owns the row and the run claim; this operator path does not open
 * the transport state root, so the operator's own client asks the terminal
 * backend for the evidence and then asks the server to write. (Server terminal
 * cleanup/cancellation reconciliation uses its lazy-loaded transport
 * separately.) `adopt` requires a live terminal whose name
 * carries the attempt's identity; `retry` requires both listing scopes to answer
 * and every matching worker to be provably gone. A close and a retry then purge
 * the run's participant inbox in this client when the receipt says nothing is
 * left open, because the engine purges it only at the run's terminal transition.
 * No action starts, interrupts, kills, or messages a worker.
 */
export async function runCoAgentCommand(
  client: CoAgentOperatorClient,
  args: CliArgs,
  deps: CoAgentCommandDeps = {},
): Promise<void> {
  if (args.coAgentAction === "adopt") {
    await runCoAgentAdopt(client, args, deps);
    return;
  }
  if (args.coAgentAction === "retry") {
    await runCoAgentRetry(client, args, deps);
    return;
  }
  if (args.coAgentAction === "close") {
    if (args.runId === undefined || args.nodeId === undefined) {
      throw new Error("co-agent close requires <runId> <nodeId> [attemptId]");
    }
    const receipt = await client.closeCoAgentAttempt({
      runId: args.runId,
      nodeId: args.nodeId,
      ...(args.attemptId === undefined ? {} : { attemptId: args.attemptId }),
      ...(args.reason === undefined ? {} : { reason: args.reason }),
    });
    const purge = await purgeAfterClose(receipt, deps.purge ?? purgeCoAgentRunInbox);
    const output: CoAgentCloseOutput = {
      schema: CO_AGENT_CLOSE_OUTPUT_SCHEMA,
      receipt,
      purge,
    };
    process.stdout.write(
      args.json ? coAgentCloseOutputJson(output) : `${renderCoAgentCloseReceipt(output)}\n`,
    );
    return;
  }
  const receipts = await readCoAgentAttemptLists(client, args, deps.listRuns);
  if (args.json) {
    process.stdout.write(coAgentAttemptListJson(receipts));
    return;
  }
  if (receipts.length === 0) {
    process.stdout.write("No co-agent attempts found.\n");
    return;
  }
  process.stdout.write(`${receipts.map(renderCoAgentAttemptList).join("\n\n")}\n`);
}

/** The client calls the operator command makes; tests pass a stub instead. */
export type CoAgentOperatorClient = Pick<
  WorkflowClient,
  "listCoAgentAttempts" | "closeCoAgentAttempt" | "adoptCoAgentAttempt" | "retryCoAgentAttempt"
>;

/** Injected seams: run snapshot, inbox purge, and transport evidence. */
export type CoAgentCommandDeps = {
  listRuns?: () => Promise<JsonValue>;
  purge?: CoAgentInboxPurge;
  transport?: CoAgentRecoveryTransport;
};

/**
 * One named attempt of a run. Adopt and retry name the attempt explicitly, so
 * the command never resolves "the newest row" for an action that binds a worker
 * or settles durable state.
 */
async function namedCoAgentAttempt(
  client: CoAgentOperatorClient,
  args: CliArgs,
): Promise<{ row: CoAgentRecoveryRow; attempt: CoAgentAttemptSummary }> {
  if (args.runId === undefined || args.nodeId === undefined || args.attemptId === undefined) {
    throw new Error(`co-agent ${args.coAgentAction} requires <runId> <nodeId> <attemptId>`);
  }
  const runId = args.runId;
  const nodeId = args.nodeId;
  const attemptId = args.attemptId;
  const list = await client.listCoAgentAttempts(runId);
  const attempt = list.attempts.find((row) => row.attemptId === attemptId && row.nodeId === nodeId);
  if (attempt === undefined) {
    throw new Error(`Run ${runId} node ${nodeId} has no co-agent attempt ${attemptId}`);
  }
  return {
    row: {
      runId,
      nodeId,
      attemptId,
      terminalName: attempt.terminalName,
      backendId: attempt.backendId,
      orchestratorKey: attempt.orchestratorKey,
    },
    attempt,
  };
}

/**
 * Confirmation gate shared by adopt and retry. It prints the exact identity the
 * operator is about to change and refuses without `--yes`, so a wrong run, node,
 * attempt, or backend cannot be acted on by a single unprompted command.
 */
function requireRecoveryConfirmation(args: CliArgs, attempt: CoAgentAttemptSummary): void {
  if (args.confirmed === true) return;
  const backend = args.backendId === undefined ? "none" : args.backendId;
  throw new Error(
    `Refusing to ${args.coAgentAction} without confirmation: run=${args.runId} ` +
      `node=${args.nodeId} attempt=${args.attemptId} launch=${attempt.launchStatus} ` +
      `terminal=${attempt.terminalName} recordedBackend=${attempt.backendId ?? "unknown"} ` +
      `requestedBackend=${backend}. Repeat the same command with --yes to confirm.`,
  );
}

/** Load the injected transport, or the real co-agent client on first use. */
async function recoveryTransport(deps: CoAgentCommandDeps): Promise<CoAgentRecoveryTransport> {
  if (deps.transport !== undefined) return deps.transport;
  try {
    return await defaultCoAgentRecoveryTransport();
  } catch (error) {
    throw new Error(recoveryTransportError(error));
  }
}

/** `adopt`: bind the live terminal the operator named to the named attempt. */
async function runCoAgentAdopt(
  client: CoAgentOperatorClient,
  args: CliArgs,
  deps: CoAgentCommandDeps,
): Promise<void> {
  const { row, attempt } = await namedCoAgentAttempt(client, args);
  requireRecoveryConfirmation(args, attempt);
  if (args.backendId === undefined) {
    throw new Error("co-agent adopt requires --backend <terminal>");
  }
  const transport = await recoveryTransport(deps);
  const observation = await observeAdoptableTerminal(transport, row, args.backendId);
  const refusal = coAgentAdoptRefusal({
    runId: row.runId,
    nodeId: row.nodeId,
    attemptId: row.attemptId,
    launchStatus: attempt.launchStatus,
    storedTerminalName: row.terminalName,
    storedBackendId: row.backendId,
    hasReport: attempt.reportState !== null,
    observedBackendId: observation.backendId,
    observedTerminalName: observation.terminalName,
    observedState: observation.observedState,
  });
  if (refusal !== null) throw new Error(refusal);
  const receipt: CoAgentAdoptReceipt = await client.adoptCoAgentAttempt({
    runId: row.runId,
    nodeId: row.nodeId,
    attemptId: row.attemptId,
    backendId: observation.backendId,
    terminalName: observation.terminalName,
    observedAt: observation.observedAt,
  });
  process.stdout.write(
    args.json ? coAgentAdoptReceiptJson(receipt) : `${renderCoAgentAdoptReceipt(receipt)}\n`,
  );
}

/** `retry`: prove no live worker, settle the dead row, and let a resume relaunch. */
async function runCoAgentRetry(
  client: CoAgentOperatorClient,
  args: CliArgs,
  deps: CoAgentCommandDeps,
): Promise<void> {
  const { row, attempt } = await namedCoAgentAttempt(client, args);
  requireRecoveryConfirmation(args, attempt);
  const transport = await recoveryTransport(deps);
  const workerProof = await observeRetryProof(transport, row);
  const refusal = coAgentRetryRefusal({
    runId: row.runId,
    nodeId: row.nodeId,
    attemptId: row.attemptId,
    launchStatus: attempt.launchStatus,
    hasReport: attempt.reportState !== null,
    updatedAt: Date.parse(attempt.updatedAt),
    proof: workerProof,
  });
  if (refusal !== null) throw new Error(refusal);
  const receipt = await client.retryCoAgentAttempt({
    runId: row.runId,
    nodeId: row.nodeId,
    attemptId: row.attemptId,
    workerProof,
    ...(args.reason === undefined ? {} : { reason: args.reason }),
  });
  const purge = await purgeAfterClose(receipt, deps.purge ?? purgeCoAgentRunInbox);
  const output: CoAgentRetryOutput = {
    schema: CO_AGENT_RETRY_OUTPUT_SCHEMA,
    receipt,
    purge,
  };
  process.stdout.write(
    args.json ? coAgentRetryOutputJson(output) : `${renderCoAgentRetryReceipt(output)}\n`,
  );
}

/**
 * Purge the run inbox only when the close left a terminal run with no open row.
 * Any other state keeps the mailbox: another open attempt may still report, or
 * the run is not terminal and a worker may still be running.
 */
async function purgeAfterClose(
  receipt: { orchestratorKey: string; openAttemptCount: number; purgeUnblocked: boolean },
  purge: CoAgentInboxPurge,
): Promise<CoAgentInboxPurgeOutcome> {
  if (!receipt.purgeUnblocked) {
    return {
      status: "skipped",
      inboxKey: receipt.orchestratorKey,
      reason:
        receipt.openAttemptCount > 0
          ? `other open co-agent attempts remain: ${receipt.openAttemptCount}`
          : "the run is not terminal, so a worker may still report",
    };
  }
  return await purge(receipt.orchestratorKey);
}

/**
 * Every run's co-agent attempts, or one run's. An unfiltered read over all runs
 * skips runs without a matching attempt so the output stays readable; the
 * `--json` output keeps the same skip, so both forms describe the same set.
 */
export async function readCoAgentAttemptLists(
  client: CoAgentOperatorClient,
  args: CliArgs,
  listRuns: (() => Promise<JsonValue>) | undefined,
): Promise<CoAgentAttemptList[]> {
  const openOnly = args.openOnly === true;
  if (args.runId !== undefined) {
    return [await client.listCoAgentAttempts(args.runId, { openOnly })];
  }
  if (listRuns === undefined) throw new Error("Workflow run list is unavailable");
  const runs = await listRuns();
  if (!Array.isArray(runs)) throw new Error("Workflow run list is unavailable");
  const receipts: CoAgentAttemptList[] = [];
  for (const run of runs) {
    if (!isRunSummary(run)) continue;
    const receipt = await client.listCoAgentAttempts(run.runId, { openOnly });
    if (receipt.attempts.length > 0) receipts.push(receipt);
  }
  return receipts;
}

function isRunSummary(value: JsonValue): value is JsonValue & { runId: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    typeof value.runId === "string"
  );
}

async function runStateCommand(client: WorkflowClient, args: CliArgs): Promise<void> {
  const operation =
    args.stateAction === "status"
      ? "state.status"
      : args.stateAction === "verify"
        ? "state.verify"
        : args.stateAction === "backup"
          ? "state.backup"
          : "state.prune";
  const payload: JsonValue =
    args.stateAction === "backup"
      ? { destination: path.resolve(args.backupDestination as string) }
      : args.stateAction === "prune"
        ? {
            before: args.pruneBefore as string,
            apply: args.pruneApply === true,
            ...(args.backupDestination === undefined
              ? {}
              : { backupPath: path.resolve(args.backupDestination) }),
          }
        : {};
  const durable =
    args.stateAction === "backup" || (args.stateAction === "prune" && args.pruneApply === true);
  const idempotencyKey = durable ? `state-${randomUUID()}` : undefined;
  const response =
    idempotencyKey === undefined
      ? await client.request({ operation, payload })
      : await client.requestDurable({ operation, payload, idempotencyKey });
  requireAccepted(response);
  process.stdout.write(`${JSON.stringify(response.receipt ?? {})}\n`);
}

async function runServer(
  action: "start" | "status" | "stop" | "run",
  piArgs: string[] | undefined,
): Promise<number> {
  if (action === "run") {
    const { WorkflowServer } = await import("../server/server.js");
    const server = new WorkflowServer({
      piArgs: piArgs ?? [],
      onLog: (message) => process.stdout.write(`[server] ${message}\n`),
    });
    await server.start();
    await new Promise<void>((resolve) => {
      const shutdown = () => void server.stop().then(resolve);
      process.once("SIGTERM", shutdown);
      process.once("SIGINT", shutdown);
    });
    return 0;
  }
  const client = new WorkflowClient({ clientId: CLI_CLIENT_ID });
  try {
    try {
      return await requestServerAction(client, action);
    } catch (error) {
      if (!(error instanceof WorkflowClientVersionError) || action === "status") throw error;
      const stopped = await stopMismatchedServer(client, action);
      if (stopped === undefined) throw error;
      return stopped;
    }
  } finally {
    await client.close();
  }
}

async function requestServerAction(
  client: WorkflowClient,
  action: "start" | "status" | "stop",
): Promise<number> {
  const response =
    action === "start"
      ? await client.ensureRunning()
      : await client.request({
          operation: action === "status" ? "server.status" : "server.stop",
        });
  process.stdout.write(`${JSON.stringify(response.receipt ?? {})}\n`);
  return response.outcome === "accepted" || response.outcome === "adopted" ? 0 : 1;
}

/**
 * A server from another package version refuses every request, including its own stop.
 * The lock file names that process, so this path stops the recorded server and then
 * repeats the requested action against a matching one.
 */
async function stopMismatchedServer(
  client: WorkflowClient,
  action: "start" | "stop",
): Promise<number | undefined> {
  const stopped = await stopRecordedServer(serverLockPath(client.databasePath));
  if (stopped === undefined) return undefined;
  process.stderr.write(
    `Stopped the workflow server recorded in the lock file (PID ${stopped.pid}, server ${stopped.serverId}).\n`,
  );
  if (!stopped.exited) {
    throw new Error(`The workflow server process ${stopped.pid} did not stop`);
  }
  if (action === "stop") {
    process.stdout.write(
      `${JSON.stringify({ stoppedPid: stopped.pid, forced: stopped.forced })}\n`,
    );
    return 0;
  }
  return await requestServerAction(client, "start");
}

async function firstRunsView(client: WorkflowClient): Promise<JsonValue> {
  return await firstSubscriptionEvent((listener) => client.watchRuns(listener));
}

export async function firstRunView(client: WorkflowClient, runId: string): Promise<JsonValue> {
  const view = await client.getRun(runId);
  if (view === null) throw new Error(`Workflow run not found: ${runId}`);
  return await materializeRunView(client, view);
}

async function firstSubscriptionEvent(
  subscribe: (listener: (event: { payload: JsonValue }) => void) => Promise<() => Promise<void>>,
): Promise<JsonValue> {
  let resolveEvent!: (value: JsonValue) => void;
  const event = new Promise<JsonValue>((resolve) => {
    resolveEvent = resolve;
  });
  const unsubscribe = await subscribe((received) => resolveEvent(received.payload));
  try {
    return await event;
  } finally {
    await unsubscribe();
  }
}

function printJsonLines(value: JsonValue): void {
  if (!Array.isArray(value) || value.length === 0) {
    process.stdout.write("No workflow runs found.\n");
    return;
  }
  for (const item of value) process.stdout.write(`${JSON.stringify(item)}\n`);
}

function requireAccepted(response: { outcome: string; error?: string }): void {
  if (response.outcome !== "accepted" && response.outcome !== "adopted") {
    throw new Error(response.error ?? `Workflow server returned ${response.outcome}`);
  }
}

function packageRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
}

function requiredValue(args: string[], option: string): string {
  const value = args.shift();
  if (!value) throw new Error(`${option} requires a value`);
  return value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const entryPath = process.argv[1];
const resolvedEntry = entryPath === undefined ? undefined : realpathSyncSafe(entryPath);
if (resolvedEntry !== undefined && import.meta.url === pathToFileURL(resolvedEntry).href) {
  main().then((code) => {
    process.exitCode = code;
  });
}

function realpathSyncSafe(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return target;
  }
}
