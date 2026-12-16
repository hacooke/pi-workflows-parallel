import type { ChildProcessWithoutNullStreams } from "node:child_process";

export type LiveE2eOptions = {
  help?: boolean;
  keep: boolean;
  model?: string;
  maxOutputTokens?: number;
  piEntry: string;
  profile?: string;
  provider?: string;
  runtimeOnly: boolean;
};

export const STAGE_TIMEOUTS: Readonly<{
  abortRecoveryMs: number;
  endpointCloseMs: number;
  modelIdleMs: number;
  piStopGraceMs: number;
  preflightAuthCheckMs: number;
  preflightRpcMs: number;
  processKillGraceMs: number;
  retentionClearMs: number;
  sessionCaptureMs: number;
}>;

export class RpcSession {
  constructor(child: ChildProcessWithoutNullStreams, context: { profile?: string; root: string });
  events: Record<string, unknown>[];
  expectedModelAbort?: (event: Record<string, unknown>) => Promise<boolean>;
  pending: Map<string, unknown>;
  diagnostic(): string;
  request(
    type: string,
    fields?: Record<string, unknown>,
    timeoutMs?: number,
    options?: { stage?: string },
  ): Promise<unknown>;
  assertHealthy(): Promise<void>;
  stop(): Promise<void>;
}

export function raceWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  makeError: () => Error,
): Promise<T>;

export type WaitForOptions = {
  diagnostic?: () => string;
  intervalMs?: number;
  observe?: () => unknown;
  rpc?: {
    assertHealthy?: () => Promise<unknown>;
    diagnostic?: () => string;
  };
  stage?: string;
  timeoutMs: number;
};

export function waitFor<T>(
  description: string,
  check: () => T | Promise<T>,
  options: WaitForOptions,
): Promise<T>;

export type RunProcessOptions = {
  children?: Set<ChildProcessWithoutNullStreams>;
  closeGraceMs?: number;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  killGraceMs?: number;
  stage?: string;
  timeoutMs?: number;
};

export function runProcess(
  executable: string,
  args: string[],
  options: RunProcessOptions,
): Promise<{ stderr: string; stdout: string }>;

export type PreflightModelContext = {
  options: {
    maxOutputTokens?: number;
    model: string;
    piEntry: string;
    provider: string;
  };
  piEntry: string;
  processOptions(cwd: string, extraEnvironment?: Record<string, string>): RunProcessOptions;
  project: string;
};

export type PreflightModelRpc = {
  assertHealthy?(): Promise<void>;
  diagnostic?(): string;
  request(
    type: string,
    fields?: Record<string, unknown>,
    timeoutMs?: number,
    options?: { stage?: string },
  ): Promise<unknown>;
};

export function preflightModel(
  context: PreflightModelContext,
  rpc: PreflightModelRpc,
  timeouts?: Partial<typeof STAGE_TIMEOUTS>,
): Promise<string>;

export function verifyExpectedModelAbort(
  rpc: PreflightModelRpc,
  client: { getRun(runId: string): Promise<unknown> },
  event: Record<string, unknown>,
  runId: string,
  timeouts?: Partial<typeof STAGE_TIMEOUTS>,
): Promise<boolean>;

export function stopChildren(
  children: Set<ChildProcessWithoutNullStreams>,
  options?: { killGraceMs?: number; stopGraceMs?: number },
): Promise<void>;

export function hasWorkflowUiState(
  rpc: { events: Record<string, unknown>[] },
  workflowName: string,
  status: string,
  start?: number,
): boolean;

export function isExpectedWorkflowAbort(
  event: Record<string, unknown>,
  entries: unknown,
  state: unknown,
  runId: string,
): boolean;
export function parseArgs(argv: string[]): LiveE2eOptions;
export function configureModelBudget(profile: string, options: LiveE2eOptions): Promise<void>;
export function assertPackageIsolation(
  rpc: {
    diagnostic?(): string;
    request(
      command: string,
      fields?: Record<string, unknown>,
      timeoutMs?: number,
      options?: { stage?: string },
    ): Promise<unknown>;
  },
  candidate: string,
  timeouts?: Partial<typeof STAGE_TIMEOUTS>,
): Promise<void>;
export function assertSafeTempRoot(root: string, temporaryDirectory?: string): string;
export function removeTemporaryRoot(root: string, temporaryDirectory?: string): Promise<void>;
export function withTemporaryRoot<T>(
  operation: (root: string) => Promise<T>,
  options?: { keep?: boolean; temporaryDirectory?: string },
): Promise<T>;
export function main(argv?: string[]): Promise<void>;
