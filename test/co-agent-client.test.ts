import type { InboxStore } from "@hacooke/pi-co-agent";
import { afterEach, describe, expect, it } from "vitest";
import {
  createCoAgentClient,
  defaultCoAgentClient,
  initialiseCoAgentClient,
  resetCoAgentClient,
  type CoAgentClient,
} from "../src/workflows/co-agent/client.js";
import { coAgentSessionEnv, coAgentSessionPiArgs } from "../src/workflows/co-agent/session.js";
import { createFakeBackend, createTestInboxStore, type FakeBackend } from "./co-agent-helpers.js";

const RUN_KEY = "pi-workflows-run-run-1";

type Harness = { store: InboxStore; backend: FakeBackend; client: CoAgentClient };

async function harness(prefix: string, options?: Parameters<typeof createFakeBackend>[0]) {
  const store = await createTestInboxStore(prefix);
  const backend = createFakeBackend(options);
  const client = createCoAgentClient({
    api: { backend, inboxStore: store },
    config: { backend: "herdr", stateDir: store.rootDir },
  });
  return { store, backend, client } satisfies Harness;
}

afterEach(() => {
  resetCoAgentClient();
});

describe("CoAgentClient", () => {
  it("round-trips a durable participant inbox: ensure, send, receive, ack", async () => {
    const { store, client } = await harness("co-agent-inbox-roundtrip");
    await expect(client.ensureInbox(RUN_KEY)).resolves.toEqual({
      ok: true,
      value: { key: RUN_KEY },
    });
    const sent = await store.send(RUN_KEY, {
      from: "co-agent-child-a",
      fromKey: "co-agent-child-a",
      type: "report",
      body: '{"schema":"pi-workflows.co-agent-report.v1","state":"completed","message":"ok"}',
      taskId: "co-agent-child-a",
    });
    expect(sent.to).toBe(RUN_KEY);

    const received = await client.receive(RUN_KEY);
    expect(received.ok).toBe(true);
    if (!received.ok) return;
    expect(received.value).toHaveLength(1);
    expect(received.value[0]).toMatchObject({
      from: "co-agent-child-a",
      to: RUN_KEY,
      type: "report",
      taskId: "co-agent-child-a",
    });

    const ack = await client.ack(
      RUN_KEY,
      received.value.map((message) => message.id),
    );
    expect(ack).toEqual({ ok: true, value: undefined });
    await expect(client.receive(RUN_KEY)).resolves.toEqual({ ok: true, value: [] });
  });

  it("spawns through the injected backend with the forwarded child contract", async () => {
    const { store, backend, client } = await harness("co-agent-spawn");
    const spawned = await client.spawn({
      name: "abc12345-review",
      prompt: "review the change",
      parentKey: RUN_KEY,
      piBinary: "/opt/pi",
      env: { PI_CO_AGENT_STATE_DIR: store.rootDir },
      noDefaultExtensions: true,
      extensions: ["/tmp/co-agent-bridge.js"],
      skills: ["review-skill"],
      allowedTools: ["read", "bash"],
      reportToolNames: ["workflow_status"],
      model: "provider/model",
      thinking: "low",
    });
    expect(spawned.ok).toBe(true);
    if (!spawned.ok) return;
    expect(spawned.value.terminalName).toBe("co-agent-abc12345-review");
    expect(spawned.value.inboxKey).toBe("co-agent-abc12345-review");

    const call = backend.spawns[0];
    expect(call).toBeDefined();
    expect(call?.params.name).toBe("abc12345-review");
    const harnessCommand = call?.harness.join(" ") ?? "";
    expect(call?.harness[0]).toBe("env");
    expect(harnessCommand).toContain(`PI_CO_AGENT_STATE_DIR=${store.rootDir}`);
    expect(harnessCommand).toContain("PI_CO_AGENT_BACKEND=herdr");
    expect(harnessCommand).toContain("/opt/pi --no-extensions");
    expect(harnessCommand).toContain("--skill review-skill");
    expect(harnessCommand).toContain("-e /tmp/co-agent-bridge.js");
    expect(harnessCommand).toContain("--tools read,bash");
    // HCO-77: quiet-run nudges must use the workflow tool, not generic messaging.
    expect(call?.harness).toContain('PI_CO_AGENT_REPORT_TOOLS=["workflow_status"]');
    expect(harnessCommand).toContain("--model provider/model");
    expect(harnessCommand).toContain("--thinking low");
    expect(call?.harness.at(-2)).toBe("--");
    expect(call?.harness.at(-1)).toContain("review the change");
    // A logical parent gets the protocol preamble and a real reply path.
    expect(call?.harness.at(-1)).toContain("message_co_agent_parent");
    await expect(store.getMeta("co-agent-abc12345-review")).resolves.toMatchObject({
      parentKey: RUN_KEY,
    });
    await expect(store.hasInbox(RUN_KEY)).resolves.toBe(true);
  });

  it("forwards the child session flags and environment through existing spawn parameters", async () => {
    const { store, backend, client } = await harness("co-agent-session-spawn");
    const identity = {
      sessionId: "piw-co-agent-0123456789abcdef0123456789abcdef",
      sessionDir: `${store.rootDir}/co-agent-sessions/run-1`,
    };
    const spawned = await client.spawn({
      name: "session-worker",
      prompt: "work",
      parentKey: RUN_KEY,
      env: { PI_CO_AGENT_STATE_DIR: store.rootDir, ...coAgentSessionEnv(identity) },
      piArgs: coAgentSessionPiArgs(identity),
    });
    expect(spawned.ok).toBe(true);

    const call = backend.spawns[0];
    const harnessCommand = call?.harness.join(" ") ?? "";
    // Pi CLI flags only, so pi-co-agent keeps owning the harness command.
    expect(harnessCommand).toContain(`--session-dir ${identity.sessionDir}`);
    expect(harnessCommand).toContain(`--session-id ${identity.sessionId}`);
    expect(harnessCommand).toContain(`PI_WORKFLOWS_CO_AGENT_SESSION_DIR=${identity.sessionDir}`);
    expect(harnessCommand).toContain(
      `PI_WORKFLOWS_CO_AGENT_SESSION_SPOOL=${identity.sessionDir}/capture`,
    );
  });

  it("returns a spawn failure instead of throwing", async () => {
    const { client } = await harness("co-agent-spawn-error", { spawnError: "backend is down" });
    await expect(client.spawn({ name: "worker", prompt: "x" })).resolves.toEqual({
      ok: false,
      error: "backend is down",
    });
  });

  it("waits with the caller slice and returns the typed snapshot", async () => {
    const { backend, client } = await harness("co-agent-wait", { waitOutcome: "timeout" });
    const waited = await client.wait("be-1", { timeoutMs: 5_000 });
    expect(waited.ok).toBe(true);
    if (!waited.ok) return;
    expect(waited.value.kind).toBe("timeout");
    expect(waited.value.timedOut).toBe(true);
    expect(backend.waits[0]).toMatchObject({ backendId: "be-1", timeoutMs: 5_000 });
  });

  it("resolves a caller abort promptly as an aborted snapshot", async () => {
    const { client } = await harness("co-agent-wait-abort");
    const controller = new AbortController();
    controller.abort();
    const waited = await client.wait("be-1", { timeoutMs: 5_000, signal: controller.signal });
    expect(waited.ok).toBe(true);
    if (!waited.ok) return;
    expect(waited.value.kind).toBe("aborted");
    expect(waited.value.aborted).toBe(true);
  });

  it("closes with the stored inbox key and reads content only on request", async () => {
    const { store, backend, client } = await harness("co-agent-close");
    const spawned = await client.spawn({ name: "worker", prompt: "x", parentKey: RUN_KEY });
    expect(spawned.ok).toBe(true);
    if (!spawned.ok) return;
    const closed = await client.close(spawned.value.backendId, {
      readContent: true,
      inboxKey: spawned.value.inboxKey ?? "",
    });
    expect(closed.ok).toBe(true);
    if (!closed.ok) return;
    expect(closed.value.content).toBe("terminal output");
    expect(closed.value.identity.status).toBe("running");
    expect(backend.kills).toEqual([spawned.value.backendId]);
    await expect(store.hasInbox("co-agent-worker")).resolves.toBe(false);
  });

  it("closes without content when readContent is omitted", async () => {
    const { client } = await harness("co-agent-close-quiet");
    const spawned = await client.spawn({ name: "worker", prompt: "x", parentKey: RUN_KEY });
    if (!spawned.ok) throw new Error("spawn failed");
    const closed = await client.close(spawned.value.backendId);
    expect(closed.ok).toBe(true);
    if (!closed.ok) return;
    expect(closed.value.content).toBeUndefined();
  });

  it("forwards interrupt, terminal lookup, list, and parent-keyed children", async () => {
    const { backend, client } = await harness("co-agent-lifecycle");
    const spawned = await client.spawn({ name: "worker", prompt: "x", parentKey: RUN_KEY });
    if (!spawned.ok) throw new Error("spawn failed");
    const backendId = spawned.value.backendId;

    await expect(client.interrupt(backendId)).resolves.toEqual({ ok: true, value: undefined });
    expect(backend.interrupts).toEqual([backendId]);

    const terminal = await client.getTerminal(backendId);
    expect(terminal.ok && terminal.value.name).toBe("co-agent-worker");

    const listed = await client.list();
    expect(listed.ok && listed.value.map((entry) => entry.address)).toContain(backendId);

    const children = await client.listChildren(RUN_KEY);
    expect(children.ok && children.value.map((entry) => entry.address)).toEqual([backendId]);

    const scoped = await client.list({ scope: "co-agents" });
    expect(scoped.ok && scoped.value).toHaveLength(1);
  });

  it("sends a durable message to a spawned child inbox", async () => {
    const { client } = await harness("co-agent-message");
    const spawned = await client.spawn({ name: "writer", prompt: "x", parentKey: RUN_KEY });
    if (!spawned.ok) throw new Error("spawn failed");
    const sent = await client.message({
      backendId: spawned.value.backendId,
      prompt: "please continue",
      type: "steer",
      taskId: "co-agent-writer",
      requireInbox: true,
    });
    expect(sent).toEqual({ ok: true, value: "inbox" });
    const received = await client.receive("co-agent-writer");
    expect(received.ok && received.value[0]).toMatchObject({
      body: "please continue",
      taskId: "co-agent-writer",
      type: "steer",
    });
  });

  it("reports the backend the client actually drives", async () => {
    const store = await createTestInboxStore("co-agent-backend-kind");
    const backend = { ...createFakeBackend(), kind: "injected-kind" };
    const client = createCoAgentClient({
      api: { backend, inboxStore: store },
      config: { backend: "herdr", stateDir: store.rootDir },
    });
    // An injected backend instance wins over the configured kind, because it is
    // what every other call actually uses.
    expect(client.resolveBackend()).toBe("injected-kind");
  });

  it("reports the injected store root as the state root", async () => {
    const { store, client } = await harness("co-agent-state-root");
    await expect(client.resolveStateRoot()).resolves.toBe(store.rootDir);
  });

  it("exposes one default client per initialisation", () => {
    initialiseCoAgentClient();
    initialiseCoAgentClient();
    const first = defaultCoAgentClient();
    expect(defaultCoAgentClient()).toBe(first);
    resetCoAgentClient();
    expect(defaultCoAgentClient()).not.toBe(first);
  });
});
