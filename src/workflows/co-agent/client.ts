import {
  ackCoAgentMessages,
  closeCoAgentTask,
  ensureCoAgentInbox,
  getCoAgentTerminal,
  getResolvedCoAgentConfig,
  inboxKeyOf,
  initCoAgentApi,
  interruptCoAgent,
  listCoAgentChildren,
  listCoAgentTerminals,
  messageCoAgentTask,
  purgeCoAgentInbox,
  receiveCoAgentMessages,
  resolveCoAgentStateRoot,
  spawnCoAgentTask,
  waitForCoAgent,
  type AgentMeta,
  type ApiOpts,
  type CloseCoAgentResult,
  type CoAgentConfig,
  type CoAgentHandle,
  type CoAgentResult,
  type InboxMessage,
  type ListScope,
  type MessageCoAgentParams,
  type MessageDelivery,
  type SpawnCoAgentParams,
  type TerminalInfo,
  type WaitSnapshot,
} from "@hacooke/pi-co-agent";

/**
 * Dependency-injection seam over the `pi-co-agent` public API.
 *
 * The workflow runtime never runs a backend command and never imports a
 * backend module: every spawn, message, wait, close, and inbox call goes
 * through this interface. Tests supply a fake backend and an `InboxStore` on a
 * temp directory through `ApiOpts`, so the whole transport is exercisable
 * without a real terminal.
 *
 * Release note: `package.json` pins `@hacooke/pi-co-agent` to the local
 * `file:../pi-co-agent` checkout only because 0.2.0 is unpublished. Switch that
 * spec to the published `^0.2.0` at release; never publish the file link.
 */

/** Options for one blocking wait slice. */
export type CoAgentWaitOptions = {
  timeoutMs?: number;
  /** Node timeout or run cancellation; forwarded to the backend wait. */
  signal?: AbortSignal;
};

/** Options for closing a worker. */
export type CoAgentCloseOptions = {
  readContent?: boolean;
  /** Authoritative inbox key from the spawn handle, for a vanished terminal. */
  inboxKey?: string;
};

/** Every pi-co-agent operation the co-agent runtime uses. */
export interface CoAgentClient {
  spawn(params: SpawnCoAgentParams): Promise<CoAgentResult<CoAgentHandle>>;
  message(params: MessageCoAgentParams): Promise<CoAgentResult<MessageDelivery>>;
  wait(backendId: string, options?: CoAgentWaitOptions): Promise<CoAgentResult<WaitSnapshot>>;
  close(
    backendId: string,
    options?: CoAgentCloseOptions,
  ): Promise<CoAgentResult<CloseCoAgentResult>>;
  interrupt(backendId: string): Promise<CoAgentResult<void>>;
  getTerminal(backendId: string): Promise<CoAgentResult<TerminalInfo>>;
  list(options?: { scope?: ListScope }): Promise<CoAgentResult<TerminalInfo[]>>;
  listChildren(parentKey: string): Promise<CoAgentResult<TerminalInfo[]>>;
  ensureInbox(key: string, meta?: AgentMeta): Promise<CoAgentResult<{ key: string }>>;
  receive(key: string): Promise<CoAgentResult<InboxMessage[]>>;
  ack(key: string, messageIds: string[]): Promise<CoAgentResult<void>>;
  /**
   * Remove a participant's whole inbox. Only safe once the owning run is
   * terminal and no retained worker can still report into it.
   */
  purgeInbox(key: string): Promise<CoAgentResult<void>>;
  /** Inbox state root the store actually uses; forwarded to spawned children. */
  resolveStateRoot(): Promise<string>;
  /**
   * Backend kind the client actually drives: an injected `ApiOpts.backend`
   * instance wins over the resolved config. Forwarded to the child as
   * `PI_CO_AGENT_BACKEND` so both sides agree on the transport.
   */
  resolveBackend(): string;
}

/** Construction options: injected API bindings and lazy module config. */
export type CoAgentClientOptions = {
  /** Backend and inbox-store overrides, plus a per-call session start. */
  api?: ApiOpts;
  /**
   * Config for the one-time `initCoAgentApi()` call. Omit to read pi-co-agent
   * config files and `PI_CO_AGENT_*` environment variables.
   */
  config?: CoAgentConfig;
};

let initialised = false;

/**
 * Initialise the pi-co-agent module exactly once per process. Re-initialising
 * per node would reset the backend and drop the cached inbox store.
 */
export function initialiseCoAgentClient(config?: CoAgentConfig): void {
  if (initialised) return;
  initCoAgentApi(config);
  initialised = true;
}

/** Drop the one-time initialisation guard and cached default client. */
export function resetCoAgentClient(): void {
  initialised = false;
  defaultClient = undefined;
}

/** Build a client bound to the given pi-co-agent API options. */
export function createCoAgentClient(options: CoAgentClientOptions = {}): CoAgentClient {
  const { api, config } = options;
  const ready = (): ApiOpts | undefined => {
    initialiseCoAgentClient(config);
    return api;
  };
  return {
    spawn: (params) => spawnCoAgentTask(params, ready()),
    message: (params) => messageCoAgentTask(params, ready()),
    wait: (backendId, waitOptions) => {
      const apiOptions = ready();
      return waitForCoAgent(backendId, {
        ...apiOptions,
        ...(waitOptions?.timeoutMs === undefined ? {} : { timeoutMs: waitOptions.timeoutMs }),
        ...(waitOptions?.signal === undefined ? {} : { signal: waitOptions.signal }),
      });
    },
    close: (backendId, closeOptions) => {
      const apiOptions = ready();
      return closeCoAgentTask(
        {
          backendId,
          ...(closeOptions?.readContent === undefined
            ? {}
            : { readContent: closeOptions.readContent }),
          ...(closeOptions?.inboxKey === undefined ? {} : { inboxKey: closeOptions.inboxKey }),
        },
        apiOptions,
      );
    },
    interrupt: (backendId) => interruptCoAgent(backendId, ready()),
    getTerminal: (backendId) => getCoAgentTerminal(backendId, ready()),
    list: (listOptions) => {
      const apiOptions = ready();
      return listCoAgentTerminals({
        ...apiOptions,
        ...(listOptions?.scope === undefined ? {} : { scope: listOptions.scope }),
      });
    },
    listChildren: (parentKey) => listCoAgentChildren(parentKey, ready()),
    ensureInbox: (key, meta) => ensureCoAgentInbox(key, meta, ready()),
    receive: (key) => receiveCoAgentMessages(key, ready()),
    ack: (key, messageIds) => ackCoAgentMessages(key, messageIds, ready()),
    purgeInbox: (key) => purgeCoAgentInbox(key, ready()),
    resolveStateRoot: () => {
      const apiOptions = ready();
      return resolveCoAgentStateRoot(apiOptions);
    },
    resolveBackend: () => {
      ready();
      // An injected backend instance is what every other call actually drives,
      // so its kind is authoritative for the child's PI_CO_AGENT_BACKEND.
      return api?.backend?.kind ?? getResolvedCoAgentConfig().backend;
    },
  };
}

let defaultClient: CoAgentClient | undefined;

/**
 * Durable inbox key a backend terminal reports under. pi-co-agent owns the
 * rule (prefixed terminal name, otherwise `inbox-<address>`), so adopting a
 * terminal uses its own derivation instead of guessing a key.
 */
export function coAgentInboxKeyOf(terminal: {
  address: string;
  name?: string | undefined;
}): string {
  return inboxKeyOf(terminal.address, terminal.name);
}

/**
 * Process-wide client for the workflow runner. Initialises pi-co-agent from
 * config files and `PI_CO_AGENT_*` on first use, once per process.
 */
export function defaultCoAgentClient(): CoAgentClient {
  initialiseCoAgentClient();
  defaultClient ??= createCoAgentClient();
  return defaultClient;
}
