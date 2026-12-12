import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { isWorkflowAuthoringError } from "../src/workflows/authoring-error.js";
import {
  CO_AGENT_EXTENSIONS_ENV,
  MAX_CO_AGENT_ENVIRONMENT_EXTENSIONS,
  coAgentExtensionShapeIssues,
  readCoAgentExtensionsEnv,
  resolveCoAgentEnvironmentExtensions,
  resolveCoAgentExtensions,
  resolveNodeExtensions,
} from "../src/workflows/co-agent/extensions.js";
import { workflowStatusBridgePath } from "../src/workflows/co-agent/runtime.js";
import { compileWorkflowDefinition } from "../src/workflows/composition.js";
import { coAgent, compute, defineWorkflow, includeWorkflow } from "../src/workflows/definition.js";
import { WorkflowEngine } from "../src/workflows/engine.js";
import { validateWorkflowDefinition } from "../src/workflows/graph.js";
import { createDefinitionSnapshot, WorkflowRunStore } from "../src/workflows/store.js";
import type {
  CoAgentNodeDefinition,
  WorkflowNodeContext,
  WorkflowRunState,
} from "../src/workflows/types.js";
import { createScenarioClient } from "./co-agent-helpers.js";
import { makeStateDatabasePath, makeTempDir, ScriptedExecutor } from "./helpers.js";

/**
 * HCO-156: workflow co-agent workers load explicit Pi extensions.
 *
 * A worker is spawned with `noDefaultExtensions: true`, so it never inherits the
 * user's extensions. The exact list is the bridge, then the environment
 * allowlist `PI_WORKFLOWS_CO_AGENT_EXTENSIONS`, then the node's `extensions`,
 * deduplicated by resolved path in that order. Every fallible path is resolved
 * before the launch intent, so a bad path spawns no worker and leaves no row.
 */

/** A standalone extension file that registers a provider and one model. */
const FAKE_PROVIDER_EXTENSION = `export default function fakeProviderExtension(pi) {
  pi.registerProvider("fake-provider", {
    name: "Fake provider",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:9",
    apiKey: "fake-key",
    models: [{ id: "fake-model", name: "fake-model" }],
  });
}
`;

/** Write one fake extension file and return its absolute path. */
function writeExtension(dir: string, name: string, source = FAKE_PROVIDER_EXTENSION): string {
  const file = path.join(dir, name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, source);
  return file;
}

/** A bridge stand-in: the merge only needs an existing absolute file. */
async function fakeBridge(): Promise<string> {
  return writeExtension(await makeTempDir("extension-bridge"), "bridge.js", "export default 1;\n");
}

function node(projectCwd: string, extensions: string[]) {
  return coAgent({
    role: "reviewer",
    prompt: () => "Review the change",
    projectCwd,
    extensions,
    reportData: "none",
  });
}

describe("co-agent worker extension environment allowlist", () => {
  it("treats an unset or blank value as no default extension", () => {
    expect(readCoAgentExtensionsEnv(undefined)).toEqual([]);
    expect(readCoAgentExtensionsEnv("")).toEqual([]);
    expect(readCoAgentExtensionsEnv("   \n")).toEqual([]);
    expect(resolveCoAgentEnvironmentExtensions({})).toEqual([]);
  });

  it("reads a bounded JSON array of absolute paths", async () => {
    const dir = await makeTempDir("extension-env");
    const first = writeExtension(dir, "provider.js");
    const second = writeExtension(dir, "nested/extra.js");
    expect(readCoAgentExtensionsEnv(JSON.stringify([first, second]))).toEqual([first, second]);
    expect(
      resolveCoAgentEnvironmentExtensions({ [CO_AGENT_EXTENSIONS_ENV]: JSON.stringify([first]) }),
    ).toEqual([path.normalize(first)]);
  });

  it("fails clearly for a malformed value instead of guessing", () => {
    const cases: Array<[value: string, message: RegExp]> = [
      ["not json", /must be a JSON array of absolute extension paths/],
      ['{"a":"b"}', /must be a JSON array of absolute extension paths/],
      ['"/tmp/x.js"', /must be a JSON array of absolute extension paths/],
      ["[1]", /\[0\] must be a non-empty filesystem path/],
      ['["   "]', /\[0\] must be a non-empty filesystem path/],
      ['["relative/x.js"]', /must be an absolute path/],
      ['["/tmp/../x.js"]', /must not contain a '\.\.' segment/],
      ['["/tmp/a.js","/tmp/a.js"]', /lists "\/tmp\/a\.js" more than once/],
    ];
    for (const [value, message] of cases) {
      expect(() => readCoAgentExtensionsEnv(value)).toThrow(message);
      expect(() => readCoAgentExtensionsEnv(value)).toThrow(CO_AGENT_EXTENSIONS_ENV);
    }
  });

  it("bounds the entry count, the entry length, and the total bytes", () => {
    const tooMany = JSON.stringify(
      Array.from({ length: MAX_CO_AGENT_ENVIRONMENT_EXTENSIONS + 1 }, (_unused, index) => {
        return `/opt/pi/extensions/${index}.js`;
      }),
    );
    expect(() => readCoAgentExtensionsEnv(tooMany)).toThrow(
      new RegExp(`lists ${MAX_CO_AGENT_ENVIRONMENT_EXTENSIONS + 1} extensions; the limit is`),
    );
    const longPath = `/${"a".repeat(5_000)}.js`;
    expect(() => readCoAgentExtensionsEnv(JSON.stringify([longPath]))).toThrow(
      /is longer than 4096 bytes/,
    );
    const oversized = JSON.stringify([`/${"a".repeat(9_000)}.js`, `/${"b".repeat(9_000)}.js`]);
    expect(() => readCoAgentExtensionsEnv(oversized)).toThrow(/is \d+ bytes; the limit is 16384/);
  });

  it("rejects a default that does not exist on this machine", async () => {
    const dir = await makeTempDir("extension-env-missing");
    const missing = path.join(dir, "absent.js");
    expect(() =>
      resolveCoAgentEnvironmentExtensions({
        [CO_AGENT_EXTENSIONS_ENV]: JSON.stringify([missing]),
      }),
    ).toThrow(new RegExp(`${CO_AGENT_EXTENSIONS_ENV} entry .*absent\\.js.* does not exist`));
  });
});

describe("co-agent node extension paths", () => {
  it("rejects non-path shapes at definition time", () => {
    expect(() =>
      coAgent({
        prompt: () => "p",
        projectCwd: "/repo",
        extensions: "provider.js" as never,
        reportData: "none",
      }),
    ).toThrow(/extensions must be an array of filesystem paths/);
    expect(() =>
      coAgent({
        prompt: () => "p",
        projectCwd: "/repo",
        extensions: [""],
        reportData: "none",
      }),
    ).toThrow(/extensions\[0\] must be a non-empty filesystem path/);
    expect(() =>
      coAgent({
        prompt: () => "p",
        projectCwd: "/repo",
        extensions: ["../provider.js"],
        reportData: "none",
      }),
    ).toThrow(/must not contain a '\.\.' segment/);
    expect(() =>
      coAgent({
        prompt: () => "p",
        projectCwd: "/repo",
        extensions: ["provider.js", "provider.js"],
        reportData: "none",
      }),
    ).toThrow(/extensions lists "provider\.js" more than once/);
    expect(coAgentExtensionShapeIssues(undefined)).toEqual([]);
  });

  it("accepts a file and a directory, absolute or project-relative", async () => {
    const project = await makeTempDir("extension-project");
    const outside = await makeTempDir("extension-outside");
    const relative = writeExtension(project, "ext/provider.js");
    const absolute = writeExtension(outside, "extra/index.js");
    const directory = path.join(outside, "bundle");
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, "index.js"), "export default () => {};\n");
    expect(
      resolveNodeExtensions(["ext/provider.js", absolute, directory], project, "review"),
    ).toEqual([relative, absolute, directory]);
    expect(resolveNodeExtensions(undefined, project, "review")).toEqual([]);
  });

  it("rejects a directory with no extension entry point", async () => {
    // Pi loads a directory only through package.json or an index module; an
    // empty directory otherwise loads nothing and reports no error, which would
    // leave the worker with no provider and no named cause.
    const project = await makeTempDir("extension-empty-project");
    const empty = path.join(project, "empty-bundle");
    mkdirSync(empty, { recursive: true });
    writeFileSync(path.join(empty, "README.md"), "# not an extension\n");
    expect(() => resolveNodeExtensions(["empty-bundle"], project, "review")).toThrow(
      /is a directory with no extension entry point/u,
    );
  });

  it("collapses a symlink to the bridge so one extension never loads twice", async () => {
    const project = await makeTempDir("extension-bridge-link-project");
    const bridge = path.join(project, "bridge.ts");
    writeFileSync(bridge, "export default () => {};\n");
    const link = path.join(project, "bridge-link.ts");
    symlinkSync(bridge, link);
    expect(
      resolveCoAgentExtensions({
        bridgePath: bridge,
        environment: [link],
        nodeExtensions: ["bridge.ts"],
        projectCwd: project,
        nodeId: "review",
      }),
    ).toEqual([bridge]);
  });

  it("names the node, the entry, the resolved path, and the rule for a bad path", async () => {
    const project = await makeTempDir("extension-invalid-project");
    expect(() => resolveNodeExtensions(["missing.js"], project, "review")).toThrow(
      new RegExp(
        `^Co-agent node review extension "missing\\.js" resolved to ${escape(
          JSON.stringify(path.join(project, "missing.js")),
        )} does not exist$`,
      ),
    );
    symlinkSync("loop-b", path.join(project, "loop-a"));
    symlinkSync("loop-a", path.join(project, "loop-b"));
    expect(() => resolveNodeExtensions(["loop-a"], project, "review")).toThrow(
      /could not be inspected: ELOOP$/,
    );
  });

  it("rejects two spellings that resolve to one extension", async () => {
    const project = await makeTempDir("extension-duplicate-project");
    const file = writeExtension(project, "ext/provider.js");
    expect(() => resolveNodeExtensions(["ext/provider.js", file], project, "review")).toThrow(
      /extensions resolve .* more than once/,
    );
  });
});

describe("co-agent worker extension resolution order", () => {
  it("loads the bridge, then defaults, then node extensions and dedupes by path", async () => {
    const project = await makeTempDir("extension-order-project");
    const bridge = await fakeBridge();
    const defaultsDir = await makeTempDir("extension-order-defaults");
    const defaultExtension = writeExtension(defaultsDir, "provider.js");
    const nodeExtension = writeExtension(project, "ext/workflow.js");
    expect(
      resolveCoAgentExtensions({
        bridgePath: bridge,
        environment: [defaultExtension],
        nodeExtensions: ["ext/workflow.js"],
        projectCwd: project,
        nodeId: "review",
      }),
    ).toEqual([bridge, defaultExtension, nodeExtension]);
  });

  it("keeps the bridge first and loads it once when a node repeats it", async () => {
    const project = await makeTempDir("extension-bridge-dedupe");
    const bridge = await fakeBridge();
    expect(
      resolveCoAgentExtensions({
        bridgePath: bridge,
        environment: [bridge],
        nodeExtensions: [bridge],
        projectCwd: project,
        nodeId: "review",
      }),
    ).toEqual([bridge]);
  });

  it("collapses a node entry that repeats an environment default, keeping order", async () => {
    const project = await makeTempDir("extension-default-duplicate");
    const bridge = await fakeBridge();
    const defaultsDir = await makeTempDir("extension-default-shared");
    const shared = writeExtension(defaultsDir, "provider.js");
    const own = writeExtension(project, "ext/own.js");
    expect(
      resolveCoAgentExtensions({
        bridgePath: bridge,
        environment: [shared],
        nodeExtensions: [shared, "ext/own.js"],
        projectCwd: project,
        nodeId: "review",
      }),
    ).toEqual([bridge, shared, own]);
    // The bridge path itself is always present, even with nothing configured.
    expect(
      resolveCoAgentExtensions({
        bridgePath: bridge,
        environment: [],
        nodeExtensions: [],
        projectCwd: project,
        nodeId: "review",
      }),
    ).toEqual([bridge]);
    expect(workflowStatusBridgePath()).toMatch(/co-agent-bridge\.(js|ts)$/);
  });
});

describe("co-agent extension validation before a run or launch", () => {
  it("fails workflow validate and start for a statically knowable bad extension", async () => {
    const project = await makeTempDir("extension-static-project");
    const workflow = defineWorkflow({
      name: "extension-static",
      startAt: "review",
      nodes: { review: node(project, ["ext/missing.js"]) },
      edges: [],
    });
    // defineWorkflow only sees the shape; start/validate checks existence.
    expect(() => validateWorkflowDefinition(workflow)).toThrow(
      /Co-agent node review extension "ext\/missing\.js".*does not exist/,
    );

    const harness = await createScenarioClient({ actions: [], workspace: project });
    const store = new WorkflowRunStore(await makeStateDatabasePath("extension-static-state"));
    try {
      const engine = new WorkflowEngine({
        executor: new ScriptedExecutor(),
        store,
        coAgent: { client: harness.client, waitSliceMs: 10, extensionsEnv: {} },
      });
      await expect(engine.run(workflow, {}, { runId: "run-extension-static" })).rejects.toThrow(
        /extension "ext\/missing\.js".*does not exist/,
      );
      expect(harness.calls.spawns).toEqual([]);
      expect(store.findCoAgentAttempt("run-extension-static", "review")).toBeUndefined();
    } finally {
      store.close();
    }
  });

  it("reports a static path failure as a node-scoped authoring fault", async () => {
    const project = await makeTempDir("extension-authoring-project");
    writeExtension(project, "ext/ok.js");
    const workflow = defineWorkflow({
      name: "extension-authoring",
      startAt: "review",
      nodes: { review: node(project, ["ext/missing.js"]) },
      edges: [],
    });
    let caught: unknown;
    try {
      validateWorkflowDefinition(workflow);
    } catch (error) {
      caught = error;
    }
    if (!isWorkflowAuthoringError(caught)) throw new Error("expected an authoring error");
    expect(caught.message).toMatch(/extension "ext\/missing\.js" resolved to .* does not exist$/);
    expect(caught.code).toBe("invalidNodeField");
    expect(caught.nodeId).toBe("review");
    expect(caught.field).toBe("extensions");
  });

  it("fails a dynamic projectCwd before the launch intent and spawns nothing", async () => {
    const project = await makeTempDir("extension-dynamic-project");
    const workflow = defineWorkflow({
      name: "extension-dynamic",
      startAt: "work",
      nodes: {
        work: coAgent({
          role: "reviewer",
          prompt: () => "Review the change",
          // The directory only exists at run time, so only the runtime can
          // discover that the extension path under it is missing.
          projectCwd: () => project,
          extensions: ["ext/missing.js"],
          reportData: "none",
        }),
      },
      edges: [],
    });
    expect(() => validateWorkflowDefinition(workflow)).not.toThrow();

    const harness = await createScenarioClient({ actions: [], workspace: project });
    const store = new WorkflowRunStore(await makeStateDatabasePath("extension-dynamic-state"));
    try {
      const engine = new WorkflowEngine({
        executor: new ScriptedExecutor(),
        store,
        coAgent: { client: harness.client, waitSliceMs: 10, extensionsEnv: {} },
      });
      const { runId, state } = await engine.run(workflow, {}, { runId: "run-extension-dynamic" });
      expect(state.status).toBe("failed");
      expect(state.error).toMatch(/extension "ext\/missing\.js".*does not exist/);
      expect(harness.calls.spawns).toEqual([]);
      expect(store.findCoAgentAttempt(runId, "work")).toBeUndefined();
      const events = (store.readRun(runId, { includeTrace: true })?.traceEvents ?? []).map(
        (event) => event.type,
      );
      expect(events.filter((type) => type.startsWith("co_agent_launch"))).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("fails a malformed environment allowlist before the launch intent", async () => {
    const project = await makeTempDir("extension-env-static-project");
    writeExtension(project, "ext/ok.js");
    const workflow = defineWorkflow({
      name: "extension-env-static",
      startAt: "review",
      nodes: { review: node(project, ["ext/ok.js"]) },
      edges: [],
    });
    const harness = await createScenarioClient({ actions: [], workspace: project });
    const store = new WorkflowRunStore(await makeStateDatabasePath("extension-env-static-state"));
    try {
      const engine = new WorkflowEngine({
        executor: new ScriptedExecutor(),
        store,
        coAgent: {
          client: harness.client,
          waitSliceMs: 10,
          extensionsEnv: { [CO_AGENT_EXTENSIONS_ENV]: "not json" },
        },
      });
      const { runId, state } = await engine.run(
        workflow,
        {},
        { runId: "run-extension-env-static" },
      );
      expect(state.status).toBe("failed");
      expect(state.error).toContain(`Co-agent node review cannot use ${CO_AGENT_EXTENSIONS_ENV}`);
      expect(state.error).toMatch(/must be a JSON array of absolute extension paths/);
      expect(harness.calls.spawns).toEqual([]);
      expect(store.findCoAgentAttempt(runId, "review")).toBeUndefined();
    } finally {
      store.close();
    }
  }, 15_000);

  it("resolves an extensions resolver before the launch intent and marks it dynamic", async () => {
    const project = await makeTempDir("extension-resolver-project");
    const own = writeExtension(project, "ext/own.js");
    const workflow = defineWorkflow({
      name: "extension-resolver",
      startAt: "review",
      exits: { done: { from: "review", validate: (value: unknown) => value } },
      nodes: {
        review: coAgent({
          role: "reviewer",
          prompt: () => "Review the change",
          projectCwd: project,
          // The list only exists at run time, so validate cannot probe it and
          // the runtime must resolve it in the same pre-launch step as `model`.
          extensions: () => ["ext/own.js"],
          reportData: "none",
        }),
      },
      edges: [],
    });
    // A resolver is skipped by the static checks instead of being read as an
    // invalid list, and it is recorded as dynamic rather than pinned.
    expect(() => validateWorkflowDefinition(workflow)).not.toThrow();
    expect(createDefinitionSnapshot(workflow).nodes.review).toMatchObject({
      projectCwd: project,
      extensionsDynamic: true,
    });

    const harness = await createScenarioClient({
      workspace: project,
      actions: [{ report: { state: "completed", message: "done" } }],
    });
    const store = new WorkflowRunStore(await makeStateDatabasePath("extension-resolver-state"));
    try {
      const engine = new WorkflowEngine({
        executor: new ScriptedExecutor(),
        store,
        coAgent: { client: harness.client, waitSliceMs: 10, extensionsEnv: {} },
      });
      const { state } = await engine.run(workflow, {}, { runId: "run-extension-resolver" });
      expect(state.status).toBe("completed");
      expect(harness.calls.spawns[0]?.extensions).toEqual([workflowStatusBridgePath(), own]);
    } finally {
      store.close();
    }
  }, 15_000);

  it("refuses a resolver that returns an unusable list before the launch intent", async () => {
    const project = await makeTempDir("extension-bad-resolver-project");
    const cases: Array<{ name: string; value: unknown; pattern: RegExp }> = [
      {
        name: "not an array",
        value: "ext/own.js",
        pattern: /must be an array of filesystem paths/u,
      },
      {
        name: "a traversal entry",
        value: ["../outside.js"],
        pattern: /must not contain a '\.\.' segment/u,
      },
      {
        name: "a duplicate entry",
        value: ["ext/own.js", "ext/own.js"],
        pattern: /lists "ext\/own\.js" more than once/u,
      },
    ];
    for (const bad of cases) {
      const workflow = defineWorkflow({
        name: "extension-bad-resolver",
        startAt: "review",
        exits: { done: { from: "review", validate: (value: unknown) => value } },
        nodes: {
          review: coAgent({
            role: "reviewer",
            prompt: () => "Review the change",
            projectCwd: project,
            // A resolver is only trusted after the runtime re-applies the rule.
            extensions: () => bad.value as string[],
            reportData: "none",
          }),
        },
        edges: [],
      });
      const harness = await createScenarioClient({
        workspace: project,
        actions: [{ report: { state: "completed", message: "done" } }],
      });
      const store = new WorkflowRunStore(
        await makeStateDatabasePath(`extension-bad-resolver-${bad.name.replaceAll(" ", "-")}`),
      );
      try {
        const engine = new WorkflowEngine({
          executor: new ScriptedExecutor(),
          store,
          coAgent: { client: harness.client, waitSliceMs: 10, extensionsEnv: {} },
        });
        const { state } = await engine.run(workflow, {}, { runId: "run-extension-bad-resolver" });
        expect(state.status, bad.name).toBe("failed");
        expect(state.error, bad.name).toMatch(bad.pattern);
        expect(harness.calls.spawns, bad.name).toEqual([]);
      } finally {
        store.close();
      }
    }
  }, 20_000);
});

describe("co-agent extensions in composition and the definition snapshot", () => {
  it("carries extension paths through an include mount and copies them", () => {
    const child = defineWorkflow({
      name: "extension-composed-child",
      startAt: "review",
      exits: { done: { from: "review", validate: (value: unknown) => value } },
      nodes: {
        review: coAgent({
          role: "reviewer",
          prompt: () => "Review",
          projectCwd: "/repo",
          extensions: ["ext/provider.js", "/opt/pi/extensions/extra.js"],
          reportData: "none",
        }),
      },
      edges: [],
    });
    const parent = defineWorkflow({
      name: "extension-composed-parent",
      startAt: "start",
      nodes: { start: compute({ run: () => null }) },
      includes: { child: includeWorkflow(child) },
      edges: [{ from: "start", to: "child" }],
    });
    const compiled = compileWorkflowDefinition(parent);
    const mounted = compiled.nodes["child/review"] as CoAgentNodeDefinition;
    expect(mounted.extensions).toEqual(["ext/provider.js", "/opt/pi/extensions/extra.js"]);
    // Not aliased: mutating the authored list cannot change the mounted node.
    const authoredExtensions = child.nodes.review.extensions as string[];
    authoredExtensions.push("ext/late.js");
    expect(mounted.extensions).toEqual(["ext/provider.js", "/opt/pi/extensions/extra.js"]);

    const snapshot = createDefinitionSnapshot(compiled);
    expect(snapshot.nodes["child/review"]).toMatchObject({
      extensions: ["ext/provider.js", "/opt/pi/extensions/extra.js"],
    });
  });

  it("projects an extensions resolver through the include scope", async () => {
    const child = defineWorkflow({
      name: "extension-composed-resolver",
      startAt: "review",
      exits: { done: { from: "review", validate: (value: unknown) => value } },
      nodes: {
        review: coAgent({
          role: "reviewer",
          prompt: () => "Review",
          projectCwd: "/repo",
          extensions: (context) => (context.input as { extensions: string[] }).extensions,
          reportData: "none",
        }),
      },
      edges: [],
    });
    const parent = defineWorkflow({
      name: "extension-composed-resolver-parent",
      startAt: "start",
      nodes: {
        start: compute({ run: () => ({ extensions: ["/opt/pi/extensions/provider.js"] }) }),
      },
      includes: { child: includeWorkflow(child) },
      edges: [{ from: "start", to: "child" }],
    });
    const compiled = compileWorkflowDefinition(parent);
    const mounted = compiled.nodes["child/review"] as CoAgentNodeDefinition;
    expect(typeof mounted.extensions).toBe("function");
    const resolve = mounted.extensions as (context: WorkflowNodeContext) => string[];
    const state = {
      runId: "run-extension-resolver",
      workflowName: parent.name,
      status: "running",
      input: {},
      outputs: {},
      results: {},
      steps: [
        {
          attemptId: "attempt-entry",
          nodeId: "child",
          nodeType: "compute",
          outcome: "ok",
          startedAt: "2026-12-07T00:00:00.000Z",
          finishedAt: "2026-12-07T00:00:00.000Z",
          prompt: null,
          output: {
            schema: "pi-workflows.include-entry.v1",
            input: { extensions: ["/opt/pi/extensions/provider.js"] },
          },
        },
      ],
    } as unknown as WorkflowRunState;
    // The mounted resolver reads the included workflow's own input, never the
    // parent's, exactly like the `projectCwd` and `model` resolvers.
    expect(
      resolve({
        input: { extensions: ["/parent/only.js"] },
        outputs: {},
        results: {},
        state,
        signal: new AbortController().signal,
      }),
    ).toEqual(["/opt/pi/extensions/provider.js"]);
  });

  it("registers a provider and model when the child loads the fake extension", async () => {
    // The practical part of the provider path: the extension file the runtime
    // passes is a real Pi extension module that registers the provider and model
    // the node's `model` names, so a child can authenticate it.
    const dir = await makeTempDir("extension-provider-module");
    const file = writeExtension(dir, "fake-provider.mjs");
    const module = (await import(pathToFileURL(file).href)) as {
      default: (pi: unknown) => void;
    };
    const providers: Array<{ id: string; models: string[] }> = [];
    module.default({
      registerProvider: (id: string, options: { models: Array<{ id: string }> }) => {
        providers.push({ id, models: options.models.map((model) => model.id) });
      },
    });
    expect(providers).toEqual([{ id: "fake-provider", models: ["fake-model"] }]);

    const bridge = await fakeBridge();
    const project = await makeTempDir("extension-provider-project");
    expect(
      resolveCoAgentExtensions({
        bridgePath: bridge,
        environment: [file],
        nodeExtensions: [],
        projectCwd: project,
        nodeId: "review",
      }),
    ).toEqual([bridge, file]);
  });
});

function escape(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
