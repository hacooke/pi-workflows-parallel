import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { makeTempDir } from "./helpers.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The Pi host packages that Pi supplies to a loaded extension but suppresses for
 * `peerDependencies` of a managed npm package. A published install therefore has
 * no physical copy of them, so no module reachable from the builtin catalog may
 * import one of them eagerly.
 */
const HOST_PACKAGES = [
  "@earendil-works/pi-agent-core",
  "@earendil-works/pi-ai",
  "@earendil-works/pi-coding-agent",
  "@earendil-works/pi-tui",
  "typebox",
];

const DIST_CATALOG = path.join(REPO_ROOT, "dist", "builtins", "catalog.js");
const DIST_LOADER = path.join(REPO_ROOT, "dist", "workflows", "loader.js");
const DIST_GRAPH = path.join(REPO_ROOT, "dist", "workflows", "graph.js");
const DIST_AGENT_GROUP = path.join(REPO_ROOT, "dist", "builtins", "pi-agent-group.js");
const DIST_RPC_EXECUTOR = path.join(REPO_ROOT, "dist", "server", "rpc-executor.js");
const DIST_CO_AGENT_SESSION = path.join(REPO_ROOT, "dist", "workflows", "co-agent", "session.js");

/**
 * Loader registration must resolve host packages exactly as an installed package
 * does: no physical copy, no Pi extension module mapping.
 */
async function writeDenyHostLoader(dir: string): Promise<string> {
  const hooks = path.join(dir, "deny-host-packages.mjs");
  const bootstrap = path.join(dir, "deny-host-bootstrap.mjs");
  await fs.writeFile(
    hooks,
    [
      `const HOST_PACKAGES = ${JSON.stringify(HOST_PACKAGES)};`,
      "export function resolve(specifier, context, nextResolve) {",
      "  const blocked = HOST_PACKAGES.some(",
      "    (name) => specifier === name || specifier.startsWith(`${name}/`),",
      "  );",
      "  if (blocked) {",
      "    const error = new Error(",
      "      `Cannot find package '${specifier}' imported from ${context.parentURL}`,",
      "    );",
      "    error.code = 'ERR_MODULE_NOT_FOUND';",
      "    throw error;",
      "  }",
      "  return nextResolve(specifier, context);",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  await fs.writeFile(
    bootstrap,
    [
      "import * as nodeModule from 'node:module';",
      "import { resolve } from './deny-host-packages.mjs';",
      "const hooks = { resolve };",
      "if (typeof nodeModule.registerHooks === 'function') nodeModule.registerHooks(hooks);",
      "else nodeModule.register(new URL('./deny-host-packages.mjs', import.meta.url));",
      "",
    ].join("\n"),
    "utf8",
  );
  return bootstrap;
}

async function runIsolated(
  script: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const dir = await makeTempDir("pi-workflows-host-packages");
  const bootstrap = await writeDenyHostLoader(dir);
  return await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--import", pathToFileURL(bootstrap).href, "--input-type=module", "-e", script],
      { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("exit", (code) => resolve({ code: code ?? -1, stdout, stderr }));
  });
}

const hasDist = await fs
  .stat(DIST_CATALOG)
  .then(() => true)
  .catch(() => false);

const hasCoAgentSessionDist = await fs
  .stat(DIST_CO_AGENT_SESSION)
  .then(() => true)
  .catch(() => false);

// `npm run check` builds before it runs the unit suite, so this covers the
// published module graph rather than the dev dependency tree.
describe.skipIf(!hasDist)("builtin catalog without Pi host packages", () => {
  it("loads every builtin and resolves co-agent-minimal with no host package present", async () => {
    const script = [
      `const { builtinWorkflowCatalog } = await import(${JSON.stringify(pathToFileURL(DIST_CATALOG).href)});`,
      `const { resolveWorkflowRef } = await import(${JSON.stringify(pathToFileURL(DIST_LOADER).href)});`,
      `const { validateWorkflowDefinition } = await import(${JSON.stringify(pathToFileURL(DIST_GRAPH).href)});`,
      "const ids = builtinWorkflowCatalog.list().map((entry) => entry.id);",
      'const resolved = await resolveWorkflowRef("co-agent-minimal", { cwd: process.cwd() }, builtinWorkflowCatalog);',
      "validateWorkflowDefinition(resolved.definition);",
      "const sanity = builtinWorkflowCatalog.get('sanity-check');",
      "process.stdout.write(JSON.stringify({ ids, name: resolved.definition.name, source: resolved.source, sanityRevision: sanity?.revision }));",
      "",
    ].join("\n");
    const result = await runIsolated(script);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    const output = JSON.parse(result.stdout) as {
      ids: string[];
      name: string;
      source: { kind: string; id: string };
      sanityRevision: string;
    };
    expect(output.ids).toContain("co-agent-minimal");
    expect(output.ids).toContain("sanity-check");
    expect(output.name).toBe("co-agent-minimal");
    expect(output.source).toEqual({ kind: "builtin", id: "co-agent-minimal", revision: "1" });
    expect(output.sanityRevision).toBe("6");
  });

  it("still refuses to load the Sanity Check agent group without host packages", async () => {
    const script = [
      `await import(${JSON.stringify(pathToFileURL(DIST_AGENT_GROUP).href)});`,
      'process.stdout.write("loaded");',
      "",
    ].join("\n");
    const result = await runIsolated(script);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("Cannot find package '@earendil-works/pi-ai'");
  });

  it("loads the runner RPC executor without pulling a Pi host package", async () => {
    const script = [
      `await import(${JSON.stringify(pathToFileURL(DIST_RPC_EXECUTOR).href)});`,
      'process.stdout.write("loaded");',
      "",
    ].join("\n");
    const result = await runIsolated(script);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("loaded");
  });
});

/**
 * The child session identity module is loaded by the runner and by the child
 * bridge through a managed install, where Pi supplies host packages only to the
 * extension. It must therefore stay free of Pi, TypeBox, and transport imports.
 */
describe.skipIf(!hasCoAgentSessionDist)("co-agent session identity without host packages", () => {
  it("derives a child session identity with no Pi host package present", async () => {
    const script = [
      `const { coAgentSessionIdentity, coAgentSessionPiArgs } = await import(${JSON.stringify(pathToFileURL(DIST_CO_AGENT_SESSION).href)});`,
      'const identity = coAgentSessionIdentity({ runId: "run-1", nodeId: "review", attemptId: "attempt-1", root: "/tmp/piw-managed-sessions" });',
      "process.stdout.write(JSON.stringify({ identity, args: coAgentSessionPiArgs(identity) }));",
      "",
    ].join("\n");
    const result = await runIsolated(script);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    const output = JSON.parse(result.stdout) as {
      identity: { sessionId: string; sessionDir: string };
      args: string[];
    };
    expect(output.identity.sessionId).toMatch(/^piw-co-agent-[0-9a-f]{32}$/);
    expect(output.identity.sessionDir).toBe("/tmp/piw-managed-sessions/run-1");
    expect(output.args).toEqual([
      "--session-dir",
      output.identity.sessionDir,
      "--session-id",
      output.identity.sessionId,
    ]);
  });
});
