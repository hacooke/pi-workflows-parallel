import { describe, expect, it } from "vitest";
import {
  action,
  agent,
  assistantMessage,
  checkpoint,
  coAgent,
  compute,
  defineWorkflow,
  idempotentEffect,
  isWorkflowDefinition,
  notify,
  shell,
} from "../src/workflows/definition.js";
import {
  CancelledError,
  TimeoutError,
  errorMessage,
  isAbortLikeError,
} from "../src/workflows/errors.js";
import {
  DEFAULT_CO_AGENT_REPORT_REMINDERS,
  MAX_CO_AGENT_REPORT_REMINDERS,
  assertValidCoAgentNode,
} from "../src/workflows/schema.js";
import { allowSettingsPath, settingsRoute, workflowSettings } from "../src/workflows/settings.js";
import { createDefinitionSnapshot, workflowStateDatabasePath } from "../src/workflows/store.js";
import type { WorkflowDefinition, WorkflowEdge } from "../src/workflows/types.js";
import {
  CO_AGENT_COMMS_TOOLS,
  DEFAULT_CO_AGENT_ALLOWED_TOOLS,
  PI_THINKING_LEVELS,
} from "../src/workflows/types.js";
import { makeTempDir } from "./helpers.js";

const validNodes = { start: compute({ run: () => 1 }) };

function define(overrides: Partial<WorkflowDefinition>): WorkflowDefinition {
  return defineWorkflow({
    name: "valid",
    startAt: "start",
    nodes: validNodes,
    edges: [],
    ...overrides,
  } as WorkflowDefinition);
}

describe("defineWorkflow validation", () => {
  it("accepts a valid workflow and brands it once", () => {
    const workflow = define({});
    expect(isWorkflowDefinition(workflow)).toBe(true);
    expect(defineWorkflow(workflow)).toBe(workflow);
  });

  it("rejects reserved workflow names claimed by /workflow subcommands", () => {
    for (const name of [
      "answer",
      "cancel",
      "change-settings",
      "list",
      "pause",
      "queue-follow-up",
      "remove-follow-up",
      "resume",
      "status",
    ]) {
      expect(() => define({ name })).toThrow(/reserved for \/workflow subcommands/);
    }
  });

  it("rejects missing or invalid top-level fields", () => {
    expect(() => define({ name: "" })).toThrow(/requires a name/);
    expect(() => define({ startAt: "" })).toThrow(/requires startAt/);
    expect(() => define({ title: 5 as never })).toThrow(/title must be a string or function/);
    expect(() => define({ maxSteps: 0 })).toThrow(/maxSteps must be a positive integer/);
    expect(() => define({ maxSteps: 1.5 })).toThrow(/maxSteps must be a positive integer/);
    expect(() => define({ nodes: {} })).toThrow(/at least one node/);
    expect(() => define({ nodes: [] as never })).toThrow(/must be an object/);
    expect(() => define({ edges: {} as never })).toThrow(/edges must be an array/);
  });

  it.each(["Summarize it.", () => "Summarize it.", 5])(
    "rejects implicit presentation work: %s",
    (presentationPrompt) => {
      expect(() => define({ presentationPrompt } as never)).toThrow(
        /use an explicit assistant-response node/,
      );
    },
  );

  it("rejects bad node ids and unknown node types", () => {
    expect(() => define({ nodes: { "bad id!": compute({ run: () => 1 }) } })).toThrow(/must match/);
    expect(() => define({ nodes: { x: { nodeType: "mystery" } as never } })).toThrow(
      /unknown nodeType/,
    );
  });

  it("validates workflow input, includes, exits, and reserved ids", () => {
    expect(() => define({ source: 3 as never })).toThrow(/source must be a string/);
    expect(() => define({ contractId: "bad contract" })).toThrow(/stable identifier/);
    expect(() => define({ input: "bad" as never })).toThrow(/workflow input/);
    expect(() => define({ nodes: { __piw_internal: compute({ run: () => 1 }) } })).toThrow(
      /must match/,
    );
    expect(() => define({ includes: [] as never })).toThrow(/includes must be an object/);
    expect(() => define({ includes: { start: { workflow: "child" } } })).toThrow(
      /collides with a node/,
    );
    expect(() => define({ includes: { child: { workflow: 3 as never } } })).toThrow(
      /requires a workflow definition or reference/,
    );
    expect(() => define({ exits: {} })).toThrow(/must not be empty/);
    expect(() => define({ exits: { ready: { from: "" } } })).toThrow(/requires from/);
    expect(() => define({ exits: { ready: { from: "start", validate: "bad" as never } } })).toThrow(
      /exit ready validate/,
    );
  });

  it("rejects malformed edges", () => {
    const edge = (value: unknown) => define({ edges: [value as WorkflowEdge] });
    expect(() => edge({ to: "start" })).toThrow(/requires a from/);
    expect(() => edge({ from: "start", to: "" })).toThrow(/requires a to/);
    expect(() => edge({ from: "start", switch: { on: "", cases: { a: "start" } } })).toThrow(
      /switch\.on/,
    );
    expect(() => edge({ from: "start", switch: { on: "$.x", cases: {} } })).toThrow(
      /must not be empty/,
    );
    expect(() => edge({ from: "start", switch: { on: "$.x", cases: { a: 1 } } })).toThrow(
      /must map to a node id/,
    );
  });
});

describe("node constructors", () => {
  it("validates agent nodes", () => {
    expect(() => agent({ prompt: "nope" as never })).toThrow(/requires a prompt function/);
    expect(() => agent({ prompt: () => "p", expectedOutput: 5 as never })).toThrow(
      /expectedOutput/,
    );
    expect(() => assistantMessage({ maxChars: 0 })).toThrow(/positive integer/);
    expect(() => assistantMessage({ maxChars: 1.5 })).toThrow(/positive integer/);
    expect(() => assistantMessage(null as never)).toThrow(/options must be an object/);
    expect(() => assistantMessage({ extra: true } as never)).toThrow(/unknown option/);
    expect(assistantMessage()).toEqual({ kind: "assistant-message" });
    expect(assistantMessage({ maxChars: 2000 })).toEqual({
      kind: "assistant-message",
      maxChars: 2000,
    });
    expect(() =>
      agent({
        prompt: () => "p",
        expectedOutput: assistantMessage(),
        validate: (() => "invalid") as never,
      }),
    ).toThrow(/cannot use validate/);
    expect(() => agent({ prompt: () => "p", validate: "x" as never })).toThrow(/validate/);
    expect(() => agent({ prompt: () => "p", timeoutMs: -1 })).toThrow(/timeoutMs/);
    expect(agent({ prompt: () => "p", timeoutMs: null }).timeoutMs).toBeNull();
    expect(agent({ prompt: () => "p", timeoutMs: () => 1 }).timeoutMs).toBeTypeOf("function");
    expect(agent({ prompt: () => "p", timeoutMs: () => null }).timeoutMs).toBeTypeOf("function");
    expect(() => agent({ prompt: () => "p", statusDetail: 1 as never })).toThrow(/statusDetail/);
    expect(agent({ prompt: () => "p" }).nodeType).toBe("agent");
  });

  it("validates compute nodes", () => {
    expect(() => compute({ run: "nope" as never })).toThrow(/requires a run function/);
  });

  it("validates notification nodes", () => {
    expect(() => notify({ message: "nope" as never })).toThrow(/requires a message function/);
    expect(() => notify({ message: () => "ok", kind: "other" as never })).toThrow(/kind/);
    expect(notify({ message: () => "ok" }).nodeType).toBe("notify");
  });

  it("validates action nodes", () => {
    expect(() => action({} as never)).toThrow(/exactly one of run or exec/);
    expect(() => action({ run: () => 1, exec: () => ({ command: "x" }) } as never)).toThrow(
      /exactly one of run or exec/,
    );
    expect(() =>
      action({
        effect: idempotentEffect("test.invalid-action"),
        exec: () => ({ command: "x" }),
        parse: "y" as never,
      }),
    ).toThrow(/parse/);
    expect(
      action({ effect: idempotentEffect("test.function-action"), run: () => 1 }).nodeType,
    ).toBe("action");
    expect(
      action({
        effect: idempotentEffect("test.shell-action"),
        exec: () => ({ command: "x" }),
      }).nodeType,
    ).toBe("action");
    expect(() => action({ run: () => 1 } as never)).toThrow(/managed effect/);
    expect(() =>
      action({
        effect: { ...idempotentEffect("test.invalid-type"), type: " " },
        run: () => 1,
      }),
    ).toThrow(/effect type must be nonempty text/);
    expect(() =>
      action({
        effect: { ...idempotentEffect("test.invalid-recovery"), recovery: "automatic" as never },
        run: () => 1,
      }),
    ).toThrow(/effect recovery must be idempotent or manual/);
    expect(() =>
      action({
        effect: {
          type: "test.missing-request",
          recovery: "manual",
        } as never,
        run: () => 1,
      }),
    ).toThrow(/effect requires request data or a request function/);
  });

  it("validates shell nodes", () => {
    expect(() =>
      shell({ effect: idempotentEffect("test.invalid-shell"), exec: undefined as never }),
    ).toThrow(/exec must be a function/);
    expect(() =>
      shell({
        effect: idempotentEffect("test.invalid-shell"),
        exec: () => ({ command: "x" }),
        parse: 1 as never,
      }),
    ).toThrow(/parse/);
    expect(
      shell({
        effect: idempotentEffect("test.shell"),
        exec: () => ({ command: "x" }),
      }).nodeType,
    ).toBe("action");
  });

  it("validates checkpoint nodes", () => {
    expect(() => checkpoint({ summary: 1 as never })).toThrow(/summary/);
    expect(() => checkpoint({ run: "x" as never })).toThrow(/run/);
    expect(checkpoint().nodeType).toBe("checkpoint");
  });

  it("accepts a minimal co-agent node and every optional field", () => {
    const base = {
      role: "reviewer",
      prompt: () => "review it",
      projectCwd: "/repo",
      reportData: "none" as const,
    };
    const minimal = coAgent(base);
    expect(minimal.nodeType).toBe("co-agent");
    // The authoring opt-out normalises to the one durable contract.
    expect(minimal).toEqual({
      nodeType: "co-agent",
      role: "reviewer",
      prompt: base.prompt,
      projectCwd: "/repo",
      reportSchema: null,
    });

    const full = coAgent({
      role: "reviewer",
      prompt: () => "review it",
      projectCwd: "/repo",
      reportSchema: { type: "object" },
      skills: ["reviewer", "python-review"],
      allowedTools: ["read", "bash"],
      model: "openai/gpt-5",
      thinking: "high",
      timeoutMs: 60_000,
      validate: (data) => data,
      onMissingReport: "remind",
      maxReportReminders: 0,
      workerRetention: "on-failure",
      recovery: "idempotent",
      backendOptions: { worker: { bare: true } },
      statusDetail: "reviewing",
    });
    expect(full.nodeType).toBe("co-agent");
    expect(full.skills).toEqual(["reviewer", "python-review"]);
    expect(full.workerRetention).toBe("on-failure");
    expect(full.backendOptions).toEqual({ worker: { bare: true } });
  });

  it("validates every co-agent thinking level", () => {
    for (const thinking of PI_THINKING_LEVELS) {
      expect(
        coAgent({
          role: "r",
          prompt: () => "p",
          projectCwd: "/repo",
          reportData: "none",
          thinking,
        }).thinking,
      ).toBe(thinking);
    }
    expect(PI_THINKING_LEVELS).toEqual(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
    expect(() =>
      coAgent({
        role: "r",
        prompt: () => "p",
        projectCwd: "/repo",
        reportData: "none",
        thinking: "fast" as never,
      }),
    ).toThrow(/thinking must be one of/);
  });

  it("validates every co-agent retention and recovery value", () => {
    for (const workerRetention of ["always", "never", "on-success", "on-failure"] as const) {
      expect(
        coAgent({
          role: "r",
          prompt: () => "p",
          projectCwd: "/repo",
          reportData: "none",
          workerRetention,
        }).workerRetention,
      ).toBe(workerRetention);
    }
    expect(() =>
      coAgent({
        role: "r",
        prompt: () => "p",
        projectCwd: "/repo",
        reportData: "none",
        workerRetention: "on-any" as never,
      }),
    ).toThrow(/workerRetention must be one of/);
    for (const recovery of ["manual", "idempotent"] as const) {
      expect(
        coAgent({
          role: "r",
          prompt: () => "p",
          projectCwd: "/repo",
          reportData: "none",
          recovery,
        }).recovery,
      ).toBe(recovery);
    }
    expect(() =>
      coAgent({
        role: "r",
        prompt: () => "p",
        projectCwd: "/repo",
        reportData: "none",
        recovery: "auto" as never,
      }),
    ).toThrow(/recovery must be manual or idempotent/);
  });

  it("validates co-agent required fields", () => {
    const node = (overrides: Record<string, unknown>) =>
      assertValidCoAgentNode({
        nodeType: "co-agent",
        role: "r",
        prompt: () => "p",
        projectCwd: "/repo",
        reportData: "none",
        ...overrides,
      } as never);
    // Role is an optional display label, so omission is valid; a supplied role
    // still has to be usable text.
    expect(() => node({ role: undefined })).not.toThrow();
    expect(() => node({ role: "  " })).toThrow(/role must be a non-empty display label/);
    expect(() => node({ role: 5 })).toThrow(/role must be a non-empty display label/);
    expect(() => node({ prompt: "no" })).toThrow(/requires a prompt function/);
    expect(() => node({ projectCwd: undefined })).toThrow(/requires a non-empty projectCwd/);
    expect(() => node({ projectCwd: "" })).toThrow(/requires a non-empty projectCwd/);
    expect(() => node({ projectCwd: 3 })).toThrow(/requires a non-empty projectCwd/);
    expect(() => node({ projectCwd: "repo" })).toThrow(/projectCwd must be an absolute path/);
    expect(() => node({ projectCwd: "./repo" })).toThrow(/projectCwd must be an absolute path/);
    expect(() => node({ projectCwd: "/repo/../other" })).toThrow(
      /projectCwd must not contain a '\.\.' segment/,
    );
    expect(() => node({ projectCwd: "/repo/nested" })).not.toThrow();
    // A resolver is checked when it runs, so definition validation accepts it.
    expect(() => node({ projectCwd: () => "/repo/nested" })).not.toThrow();
  });

  it("validates co-agent skills", () => {
    const node = (skills: unknown) =>
      assertValidCoAgentNode({
        nodeType: "co-agent",
        role: "r",
        prompt: () => "p",
        projectCwd: "/repo",
        reportData: "none",
        skills,
      } as never);
    expect(() => node("skill")).toThrow(/skills must be an array of filesystem paths/);
    expect(() => node([""])).toThrow(/skills\[0\] must be a non-empty filesystem path/);
    expect(() => node([5])).toThrow(/skills\[0\] must be a non-empty filesystem path/);
    expect(() => node(["a", "a"])).toThrow(/skills lists "a" more than once/);
    expect(() => node(["../escape"])).toThrow(/must not contain a '\.\.' segment/);
    expect(() => node([])).not.toThrow();
    // Shape validation accepts a path; existence is checked where the worker
    // directory is known (workflow validate/start, or pre-launch).
    expect(() => node(["a", "b"])).not.toThrow();
  });

  it("validates co-agent allowedTools", () => {
    const node = (allowedTools: unknown) =>
      coAgent({
        role: "r",
        prompt: () => "p",
        projectCwd: "/repo",
        reportData: "none",
        allowedTools: allowedTools as never,
      });
    expect(() => node(["read", "read"])).toThrow(/unique exact tool names/);
    expect(() => node(["bad tool"])).toThrow(/unique exact tool names/);
    expect(() => node(["workflow"])).toThrow(/unique exact tool names/);
    // The runtime unions its comms tools; listing them stays valid and explicit.
    expect(node(["read", "workflow_status"]).allowedTools).toEqual(["read", "workflow_status"]);
  });

  it("validates co-agent model, timeout, and validate shapes", () => {
    const node = (overrides: Record<string, unknown>) =>
      coAgent({
        role: "r",
        prompt: () => "p",
        projectCwd: "/repo",
        ...(overrides.reportSchema === undefined && overrides.reportData === undefined
          ? { reportData: "none" as const }
          : {}),
        ...overrides,
      } as never);
    expect(() => node({ model: "" })).toThrow(/model must be a non-empty/);
    expect(() => node({ model: 5 })).toThrow(/model must be a non-empty/);
    // Exactly one separator, no whitespace, both sides non-empty: the same rule
    // the runtime applies to a resolved value.
    for (const model of ["nonsense", " a/b", "a/b ", "a/", "/b", "a/b/c", "a b/c"]) {
      expect(() => node({ model }), model).toThrow(
        /model must be a non-empty identity of the form/u,
      );
    }
    expect(node({ model: "deepseek/deepseek-v4-flash" }).model).toBe("deepseek/deepseek-v4-flash");
    // A resolver is checked when it runs, so definition validation accepts it.
    const resolveModel = () => "openai/gpt-5";
    expect(node({ model: resolveModel }).model).toBe(resolveModel);
    expect(node({ timeoutMs: null }).timeoutMs).toBeNull();
    expect(node({ timeoutMs: 1500 }).timeoutMs).toBe(1500);
    expect(node({ timeoutMs: () => 1500 }).timeoutMs).toBeTypeOf("function");
    expect(() => node({ timeoutMs: 0 })).toThrow(/timeoutMs must be null, a finite positive/);
    expect(() => node({ validate: "schema" })).toThrow(/validate must be a function/);
    expect(node({ reportSchema: { type: "object" }, validate: () => 1 }).validate).toBeTypeOf(
      "function",
    );
  });

  it("validates the co-agent missing-report policy", () => {
    const node = (overrides: Record<string, unknown>) =>
      coAgent({
        role: "r",
        prompt: () => "p",
        projectCwd: "/repo",
        reportData: "none",
        ...overrides,
      } as never);
    expect(node({ onMissingReport: "remind" }).onMissingReport).toBe("remind");
    expect(node({ onMissingReport: "fail" }).onMissingReport).toBe("fail");
    expect(() => node({ onMissingReport: "retry" })).toThrow(
      /onMissingReport must be remind or fail/,
    );
    // 0 keeps `remind` and sends no nudge: a silent idle worker fails at once.
    expect(node({ maxReportReminders: 0 }).maxReportReminders).toBe(0);
    expect(node({ maxReportReminders: 2 }).maxReportReminders).toBe(2);
    expect(MAX_CO_AGENT_REPORT_REMINDERS).toBe(2);
    expect(DEFAULT_CO_AGENT_REPORT_REMINDERS).toBe(2);
    expect(node({ maxReportReminders: MAX_CO_AGENT_REPORT_REMINDERS }).maxReportReminders).toBe(
      MAX_CO_AGENT_REPORT_REMINDERS,
    );
    expect(() => node({ onMissingReport: "fail", maxReportReminders: 1 })).toThrow(
      /maxReportReminders cannot be set when onMissingReport is fail/,
    );
    expect(() => node({ onMissingReport: "fail", maxReportReminders: 0 })).toThrow(
      /maxReportReminders cannot be set when onMissingReport is fail/,
    );
    expect(node({ maxReportReminders: undefined }).maxReportReminders).toBeUndefined();
    expect(() => node({ maxReportReminders: -1 })).toThrow(/maxReportReminders must be an integer/);
    expect(() => node({ maxReportReminders: 1.5 })).toThrow(
      /maxReportReminders must be an integer/,
    );
    expect(() => node({ maxReportReminders: MAX_CO_AGENT_REPORT_REMINDERS + 1 })).toThrow(
      /maxReportReminders must be an integer/,
    );
    expect(() => node({ maxReportReminders: "2" })).toThrow(
      /maxReportReminders must be an integer/,
    );
  });

  it("validates co-agent backendOptions shape", () => {
    const node = (backendOptions: unknown) =>
      coAgent({
        role: "r",
        prompt: () => "p",
        projectCwd: "/repo",
        reportData: "none",
        backendOptions: backendOptions as never,
      });
    expect(() => node(null)).toThrow(/backendOptions must be an object/);
    expect(() => node([])).toThrow(/backendOptions must be an object/);
    expect(() => node("worker")).toThrow(/backendOptions must be an object/);
    expect(() => node({ " ": true })).toThrow(/backendOptions keys must be non-empty/);
    expect(node({ worker: { bare: true } }).backendOptions).toEqual({ worker: { bare: true } });
    expect(node({ list: [1, "two", null], nested: { deep: [true] } }).backendOptions).toEqual({
      list: [1, "two", null],
      nested: { deep: [true] },
    });
  });

  it("rejects backendOptions that composition cannot deep-copy", () => {
    const node = (backendOptions: unknown) =>
      coAgent({
        role: "r",
        prompt: () => "p",
        projectCwd: "/repo",
        reportData: "none",
        backendOptions: backendOptions as never,
      });
    expect(() => node({ worker: () => undefined })).toThrow(
      /backendOptions\.worker must be a JSON value/,
    );
    expect(() => node({ worker: new Map() })).toThrow(
      /backendOptions\.worker must be a plain JSON value/,
    );
    expect(() => node({ bad: Number.NaN })).not.toThrow();
    const shared = { enabled: true };
    expect(() => node({ a: shared, b: shared })).not.toThrow();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => node(cyclic)).toThrow(/backendOptions\.self must not contain cycles/);
  });

  it("exports the documented co-agent tool defaults", () => {
    expect(CO_AGENT_COMMS_TOOLS).toEqual([
      "workflow_status",
      "message_co_agent_parent",
      "drain_inbox",
    ]);
    expect(DEFAULT_CO_AGENT_ALLOWED_TOOLS).toEqual(["read", "write", "edit", "bash"]);
    expect(
      coAgent({
        role: "r",
        prompt: () => "p",
        projectCwd: "/repo",
        reportData: "none",
      }).allowedTools,
    ).toBeUndefined();
  });

  it("rejects the removed co-agent contract fields", () => {
    const node = (overrides: Record<string, unknown>) =>
      assertValidCoAgentNode({
        nodeType: "co-agent",
        role: "r",
        prompt: () => "p",
        projectCwd: "/repo",
        reportData: "none",
        ...overrides,
      } as never);
    expect(() => node({ skillPath: "skills/review" })).toThrow(
      /skillPath is not supported anymore; use skills/,
    );
    expect(() => node({ resultSchema: "{ type: object }" })).toThrow(
      /resultSchema is not supported anymore; use validate/,
    );
    expect(() => node({ paneRetention: "always" })).toThrow(
      /paneRetention is not supported anymore; use workerRetention/,
    );
    expect(() => node({ blockedRecovery: "manual" })).toThrow(
      /blockedRecovery is not supported anymore; use onMissingReport and maxReportReminders/,
    );
  });

  it("validates co-agent nodes inside a workflow definition", () => {
    expect(() =>
      define({
        nodes: {
          work: coAgent({
            role: "r",
            prompt: () => "p",
            projectCwd: "/repo",
            reportData: "none",
          }),
        },
        startAt: "work",
      }),
    ).not.toThrow();
    expect(() =>
      define({
        nodes: { work: { nodeType: "co-agent", role: "r" } as never },
        startAt: "work",
      }),
    ).toThrow(/requires a prompt function/);
  });
});

describe("errors helpers", () => {
  it("describes timeouts and cancellations", () => {
    const timeout = new TimeoutError(1500);
    expect(timeout.message).toBe("Timed out after 1500ms");
    expect(timeout.timeoutMs).toBe(1500);
    expect(new CancelledError().message).toContain("cancelled");
  });

  it("detects abort-like errors", () => {
    expect(isAbortLikeError(new CancelledError())).toBe(true);
    const abort = new Error("aborted");
    abort.name = "AbortError";
    expect(isAbortLikeError(abort)).toBe(true);
    expect(isAbortLikeError(new Error("other"))).toBe(false);
    expect(isAbortLikeError("nope")).toBe(false);
  });

  it("stringifies unknown error values", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage("plain")).toBe("plain");
    expect(errorMessage(42)).toBe("42");
  });
});

describe("definition snapshots", () => {
  it("captures per-node metadata for every node type", () => {
    const workflow = define({
      nodes: {
        start: agent({
          prompt: () => "p",
          expectedOutput: "{}",
          timeoutMs: 1000,
          statusDetail: "thinking",
        }),
        act: shell({
          effect: idempotentEffect("test.snapshot-shell"),
          exec: () => ({ command: "true" }),
        }),
        fn: action({ effect: idempotentEffect("test.snapshot-function"), run: () => 1 }),
        report: notify({ message: () => "done", kind: "final" }),
        stop: checkpoint({ summary: "pause here" }),
      },
      edges: [
        { from: "start", to: "act" },
        { from: "act", to: "fn" },
        { from: "fn", to: "report" },
        { from: "report", to: "stop" },
      ],
    });
    const snapshot = createDefinitionSnapshot(workflow);
    expect(snapshot.nodes.start).toEqual({
      nodeType: "agent",
      expectedOutput: "{}",
      timeoutMs: 1000,
      statusDetail: "thinking",
    });
    const assistantSnapshot = createDefinitionSnapshot(
      define({
        nodes: {
          start: agent({
            prompt: () => "p",
            expectedOutput: assistantMessage(),
          }),
        },
      }),
    );
    expect(assistantSnapshot.nodes.start).toEqual({
      nodeType: "agent",
      expectedOutput: { kind: "assistant-message" },
    });
    expect(snapshot.nodes.act).toEqual({
      nodeType: "action",
      actionExecution: "shell",
      effect: { type: "test.snapshot-shell", recovery: "idempotent" },
    });
    expect(snapshot.nodes.fn).toEqual({
      nodeType: "action",
      actionExecution: "function",
      effect: { type: "test.snapshot-function", recovery: "idempotent" },
    });
    expect(snapshot.nodes.report).toEqual({ nodeType: "notify", summary: "final" });
    expect(snapshot.nodes.stop).toEqual({ nodeType: "checkpoint", summary: "pause here" });
  });

  it("captures settings paths and pure settings routes", () => {
    const workflow = defineWorkflow({
      name: "settings-snapshot",
      settings: workflowSettings({
        initial: { route: "a" },
        parse: (value) => value as { route: string },
        description: "Future route.",
        paths: [allowSettingsPath("/route", { replace: ["session"] })],
      }),
      startAt: "start",
      nodes: { start: settingsRoute({ run: ({ settings }) => settings }) },
      edges: [],
    });
    expect(createDefinitionSnapshot(workflow)).toMatchObject({
      settings: {
        description: "Future route.",
        paths: [{ path: "/route", permissions: { replace: ["session"] } }],
      },
      nodes: { start: { nodeType: "compute", settingsRoute: true } },
    });
  });
});

describe("store misc", () => {
  it("uses one canonical database path under the selected home", async () => {
    const home = await makeTempDir("pi-workflows-home");
    expect(workflowStateDatabasePath(home)).toBe(`${home}/.pi/agent/workflows/state.sqlite`);
  });
});
