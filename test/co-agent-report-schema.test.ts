/**
 * The serialisable report contract (HCO-83): the JSON Schema subset the child
 * bridge and the engine share, its definition-time validation, and its
 * environment serialisation.
 *
 * The point of these tests is the contract, not one caller: an unsupported
 * schema must fail `coAgent()` with a node/field error, and report data must
 * produce one actionable line per invalid path so the model can correct it.
 */

import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { canonicalJson } from "../src/state/json.js";
import {
  CO_AGENT_REPORT_SCHEMA_ENV,
  CO_AGENT_REPORT_SCHEMA_MAX_BYTES,
  coAgentFailedResultDataError,
  coAgentPlaceholderTerminalMessageError,
  coAgentReportDataError,
  coAgentReportDataMissingError,
  coAgentReportDataIssues,
  coAgentTerminalMessageIsPlaceholder,
  CO_AGENT_MESSAGE_ONLY_SCHEMA_ENV_VALUE,
  coAgentReportSchemaEnvValue,
  coAgentReportSchemaIssues,
  normalizeCoAgentTerminalMessage,
  readCoAgentReportSchemaEnv,
} from "../src/workflows/co-agent/report-schema.js";
import { compileWorkflowDefinition } from "../src/workflows/composition.js";
import { coAgent, compute, defineWorkflow, includeWorkflow } from "../src/workflows/definition.js";
import { createDefinitionSnapshot } from "../src/workflows/store.js";
import type { CoAgentNodeDefinition } from "../src/workflows/types.js";

/** Report shape used across these tests: a summary plus findings. */
const REPORT_SCHEMA = Type.Object(
  {
    summary: Type.String({ minLength: 1, maxLength: 200 }),
    findings: Type.Array(
      Type.Object(
        {
          path: Type.String({ minLength: 1 }),
          severity: Type.String({ enum: ["low", "medium", "high"] }),
        },
        { additionalProperties: false },
      ),
      { minItems: 1, maxItems: 10 },
    ),
  },
  { additionalProperties: false },
);

/** A valid `data` value for {@link REPORT_SCHEMA}. */
const VALID_DATA = {
  summary: "one finding",
  findings: [{ path: "src/a.ts", severity: "high" }],
};

/**
 * Report schema whose finding rule depends on another field, the shape a real
 * authored contract needs and cannot express without a conditional.
 */
const REPORT_SCHEMA_WITH_CONDITIONAL = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["approve", "changes_requested"] },
    summary: { type: "string", minLength: 1 },
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          path: { type: "string", minLength: 1 },
          severity: { type: "string", enum: ["error", "warning", "info"] },
        },
        required: ["path", "severity"],
        additionalProperties: false,
      },
    },
  },
  required: ["verdict", "summary", "findings"],
  additionalProperties: false,
  allOf: [
    {
      type: "object",
      if: {
        type: "object",
        properties: { verdict: { type: "string", enum: ["changes_requested"] } },
        required: ["verdict"],
      },
      // `then` is the JSON Schema keyword, not a thenable property.
      // oxlint-disable-next-line unicorn/no-thenable
      then: {
        type: "object",
        properties: { findings: { type: "array", minItems: 1 } },
        required: ["findings"],
      },
    },
    {
      type: "object",
      if: {
        type: "object",
        properties: { verdict: { type: "string", enum: ["approve"] } },
        required: ["verdict"],
      },
      // oxlint-disable-next-line unicorn/no-thenable
      then: {
        type: "object",
        properties: {
          findings: {
            type: "array",
            items: {
              type: "object",
              properties: { severity: { type: "string", enum: ["warning", "info"] } },
              required: ["severity"],
            },
          },
        },
        required: ["findings"],
      },
    },
  ],
} as const;

function node(overrides: Partial<Omit<CoAgentNodeDefinition, "nodeType">> = {}) {
  const contract =
    overrides.reportSchema !== undefined || overrides.reportData !== undefined
      ? {}
      : { reportData: "none" as const };
  return coAgent({
    role: "reviewer",
    prompt: () => "Review the change",
    projectCwd: "/repo",
    ...contract,
    ...overrides,
  });
}

describe("reportSchema definition validation", () => {
  it("accepts a TypeBox object schema without a cast", () => {
    const built = node({ reportSchema: REPORT_SCHEMA, reportExample: VALID_DATA });
    expect(built.reportSchema).toEqual(REPORT_SCHEMA);
    expect(coAgentReportSchemaIssues(built.reportSchema)).toEqual([]);
  });

  it("rejects an unsupported keyword instead of ignoring it", () => {
    expect(() => node({ reportSchema: { type: "object", $ref: "#/x" } })).toThrow(
      /node co-agent reportSchema reportSchema\.\$ref is an unsupported keyword/,
    );
  });

  it("rejects an unknown or missing type", () => {
    expect(() =>
      node({ reportSchema: { type: "object", properties: { a: { type: "date" } } } }),
    ).toThrow(/reportSchema\.properties\.a\.type must be one of object, array, string/);
    expect(() => node({ reportSchema: { properties: {} } })).toThrow(
      /reportSchema\.type must be one of/,
    );
  });

  it("rejects a keyword that does not apply to the declared type", () => {
    expect(() => node({ reportSchema: { type: "string", items: { type: "string" } } })).toThrow(
      /reportSchema\.items is not supported for type string/,
    );
  });

  it("rejects required names the properties do not declare", () => {
    expect(() =>
      node({
        reportSchema: {
          type: "object",
          properties: { summary: { type: "string" } },
          required: ["summary", "findings"],
        },
      }),
    ).toThrow(
      /reportSchema\.required lists "findings", which reportSchema\.properties does not declare/,
    );
  });

  it("rejects additionalProperties: true because silent extra fields hide mistakes", () => {
    expect(() => node({ reportSchema: { type: "object", additionalProperties: true } })).toThrow(
      /reportSchema\.additionalProperties must be false/,
    );
  });

  it("rejects an invalid or contradictory constraint", () => {
    expect(() => node({ reportSchema: { type: "string", pattern: "(" } })).toThrow(
      /reportSchema\.pattern is not a valid regular expression/,
    );
    expect(() => node({ reportSchema: { type: "number", minimum: 5, maximum: 1 } })).toThrow(
      /reportSchema\.minimum must not be greater than reportSchema\.maximum/,
    );
    expect(() => node({ reportSchema: { type: "array", minItems: 3, maxItems: 1 } })).toThrow(
      /reportSchema\.minItems must not be greater than reportSchema\.maxItems/,
    );
    expect(() => node({ reportSchema: { type: "object", enum: [] } })).toThrow(
      /reportSchema\.enum must not be empty/,
    );
  });

  it("rejects a schema above the environment bound", () => {
    const huge = {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 60 }, (_, index) => [
          `field${index}`,
          { type: "string", title: "x".repeat(400) },
        ]),
      ),
    };
    expect(canonicalJson(huge).length).toBeGreaterThan(CO_AGENT_REPORT_SCHEMA_MAX_BYTES);
    expect(() => node({ reportSchema: huge })).toThrow(
      new RegExp(`is \\d+ bytes; the limit is ${CO_AGENT_REPORT_SCHEMA_MAX_BYTES}`),
    );
  });

  it("rejects a schema that is not plain JSON", () => {
    expect(() => node({ reportSchema: { type: "object", title: () => "x" } })).toThrow(
      /reportSchema must be plain JSON/,
    );
  });

  it("accepts `allOf` and an `if`/`then` conditional so one field can constrain another", () => {
    const conditional = REPORT_SCHEMA_WITH_CONDITIONAL;
    expect(coAgentReportSchemaIssues(conditional)).toEqual([]);
    expect(() => node({ reportSchema: conditional })).not.toThrow();
    expect(
      coAgentReportDataIssues(conditional, {
        verdict: "approve",
        summary: "fine",
        findings: [],
      }),
    ).toEqual([]);
    expect(
      coAgentReportDataIssues(conditional, {
        verdict: "changes_requested",
        summary: "fix it",
        findings: [],
      }),
    ).toEqual(["data.findings: must have at least 1 item(s), got 0"]);
    expect(
      coAgentReportDataIssues(conditional, {
        verdict: "approve",
        summary: "fine",
        findings: [{ path: "src/a.ts", severity: "error" }],
      }),
    ).toEqual(['data.findings[0].severity: expected one of "warning", "info"']);
  });

  it("rejects a malformed composition instead of ignoring it", () => {
    expect(() => node({ reportSchema: { type: "object", allOf: [] } })).toThrow(
      /reportSchema\.allOf must be a non-empty array of schema nodes/,
    );
    expect(() => node({ reportSchema: { type: "object", if: { type: "object" } } })).toThrow(
      /reportSchema\.if and reportSchema\.then must be declared together/,
    );
    // oxlint-disable-next-line unicorn/no-thenable -- JSON Schema keyword
    expect(() => node({ reportSchema: { type: "object", then: { type: "object" } } })).toThrow(
      /reportSchema\.if and reportSchema\.then must be declared together/,
    );
    expect(() =>
      node({ reportSchema: { type: "object", allOf: [{ type: "object", $ref: "#/x" }] } }),
    ).toThrow(/reportSchema\.allOf\[0\]\.\$ref is an unsupported keyword/);
  });

  it("needs a reportSchema for an example", () => {
    expect(() => node({ reportExample: VALID_DATA })).toThrow(
      /reportExample needs a non-null reportSchema/,
    );
  });

  it("rejects an example that does not satisfy the schema", () => {
    expect(() =>
      node({
        reportSchema: REPORT_SCHEMA,
        reportExample: { summary: "", findings: [] },
      }),
    ).toThrow(/reportExample does not satisfy reportSchema: data\.summary: must be at least 1/);
  });
});

describe("report data validation", () => {
  it("accepts data the schema allows", () => {
    expect(coAgentReportDataIssues(REPORT_SCHEMA, VALID_DATA)).toEqual([]);
  });

  it("names every invalid path and its constraint", () => {
    const issues = coAgentReportDataIssues(REPORT_SCHEMA, {
      summary: "",
      findings: [
        { path: "", severity: "urgent" },
        { severity: "high" },
        { path: "src/b.ts", severity: "low", extra: true },
      ],
      unexpected: 1,
    });
    expect(issues).toEqual([
      "data.summary: must be at least 1 character(s), got 0",
      "data.findings[0].path: must be at least 1 character(s), got 0",
      'data.findings[0].severity: expected one of "low", "medium", "high"',
      "data.findings[1].path: required property is missing",
      "data.findings[2].extra: property is not allowed (additionalProperties is false)",
      "data.unexpected: property is not allowed (additionalProperties is false)",
    ]);
  });

  it("reports type, array-bound, and nested-type failures", () => {
    expect(coAgentReportDataIssues(REPORT_SCHEMA, { findings: "none" })).toEqual([
      "data.summary: required property is missing",
      "data.findings: expected array, got string",
    ]);
    expect(coAgentReportDataIssues(REPORT_SCHEMA, { summary: "s", findings: [] })).toContain(
      "data.findings: must have at least 1 item(s), got 0",
    );
    expect(
      coAgentReportDataIssues(
        { type: "object", properties: { count: { type: "integer", minimum: 1, maximum: 3 } } },
        { count: 1.5 },
      ),
    ).toEqual(["data.count: expected integer, got number"]);
    expect(
      coAgentReportDataIssues(
        { type: "object", properties: { count: { type: "number", minimum: 1, maximum: 3 } } },
        { count: 4 },
      ),
    ).toEqual(["data.count: must be <= 3, got 4"]);
  });

  it("validates a non-object root when the schema declares one", () => {
    expect(coAgentReportDataIssues({ type: "array", items: { type: "string" } }, [1])).toEqual([
      "data[0]: expected string, got integer",
    ]);
  });

  it("quotes an unusual property name so the path is unambiguous", () => {
    expect(
      coAgentReportDataIssues(
        { type: "object", properties: { "with space": { type: "string" } } },
        { "with space": 1 },
      ),
    ).toEqual(['data["with space"]: expected string, got integer']);
  });

  it("hands the model every path plus a retry instruction", () => {
    const error = coAgentReportDataError(
      coAgentReportDataIssues(REPORT_SCHEMA, { summary: "s", findings: [] }),
    );
    expect(error).toContain("data.findings: must have at least 1 item(s), got 0");
    expect(error).toContain("Fix every path below, then call workflow_status again:");
    expect(error).toContain("Nothing was reported.");
  });

  it("names every required path when data is missing for a completed report", () => {
    const error = coAgentReportDataMissingError(REPORT_SCHEMA);
    expect(error).toContain(
      "workflow_status data is required for a completed report but was not provided",
    );
    expect(error).toContain("Fix every path below, then call workflow_status again:");
    expect(error).toContain("- data.summary: required property is missing");
    expect(error).toContain("- data.findings: required property is missing");
    expect(error).toContain("Nothing was reported.");
  });

  it("handles a schema with no required fields", () => {
    const schemaNoRequired = {
      type: "object",
      properties: {
        optional: { type: "string" },
      },
      additionalProperties: false,
    } as const;
    const error = coAgentReportDataMissingError(schemaNoRequired);
    expect(error).toContain(
      "workflow_status data is required for a completed report but was not provided",
    );
    expect(error).toContain(
      "the schema declares no required fields, so any object is accepted but an object is still required",
    );
    expect(error).toContain("Fix every path below, then call workflow_status again:");
    expect(error).toContain("Nothing was reported.");
  });
});

describe("terminal report guards", () => {
  it("recognises placeholders after documented normalization only", () => {
    for (const message of [
      "",
      "   ",
      "placeholder",
      "  PLACEHOLDER  ",
      "todo",
      "tbd",
      "n/a",
      "N/A",
      "test",
      "fixme",
      "xxx",
      "message",
      "<message>",
      '"placeholder"',
      "'todo'",
      "<  n/a  >",
    ]) {
      expect(coAgentTerminalMessageIsPlaceholder(message), message).toBe(true);
    }
    for (const message of [
      "done",
      "finished",
      "it broke",
      "could not build",
      "test failed",
      "todo list reviewed",
      "message sent to parent",
      "<<todo>>",
      "placeholder plan is attached",
    ]) {
      expect(coAgentTerminalMessageIsPlaceholder(message), message).toBe(false);
    }
    expect(normalizeCoAgentTerminalMessage("  <Placeholder>  ")).toBe("placeholder");
    expect(normalizeCoAgentTerminalMessage("  TODO   later  ")).toBe("todo later");
  });

  it("names the state, the placeholder problem, and the retry in the placeholder error", () => {
    const error = coAgentPlaceholderTerminalMessageError("failed");
    expect(error).toContain('workflow_status state "failed" message is an obvious placeholder');
    expect(error).toContain("Nothing was reported.");
    expect(error).toContain("call workflow_status again in the same turn");
  });

  it("suggests completed or a genuine failure without a result payload", () => {
    const error = coAgentFailedResultDataError();
    expect(error).toContain("satisfies this step's result contract");
    expect(error).toContain('state "completed"');
    expect(error).toContain('state "failed" with a real failure message and no result payload');
    expect(error).toContain("Nothing was reported.");
    expect(error).toContain("call workflow_status again in the same turn");
  });
});

describe("reportSchema environment value", () => {
  it("round-trips as canonical JSON and is read back as a schema", () => {
    const text = coAgentReportSchemaEnvValue(REPORT_SCHEMA);
    expect(text).toBe(canonicalJson(REPORT_SCHEMA));
    const read = readCoAgentReportSchemaEnv(text);
    expect(read.ok).toBe(true);
    if (read.ok && read.mode === "typed") {
      expect(coAgentReportDataIssues(read.schema, VALID_DATA)).toEqual([]);
    } else {
      throw new Error(`expected a typed contract, got ${JSON.stringify(read)}`);
    }
  });

  it("distinguishes an undeclared contract from the message-only sentinel", () => {
    expect(readCoAgentReportSchemaEnv(undefined)).toEqual({ ok: true, mode: "undeclared" });
    expect(readCoAgentReportSchemaEnv(CO_AGENT_MESSAGE_ONLY_SCHEMA_ENV_VALUE)).toEqual({
      ok: true,
      mode: "message-only",
    });
  });

  it("refuses a value it cannot check with", () => {
    expect(readCoAgentReportSchemaEnv("{")).toEqual({
      ok: false,
      error: expect.stringContaining(`${CO_AGENT_REPORT_SCHEMA_ENV} is not valid JSON`),
    });
    expect(readCoAgentReportSchemaEnv('{"type":"object","$ref":"#/x"}')).toEqual({
      ok: false,
      error: expect.stringContaining("is not a supported schema"),
    });
    expect(readCoAgentReportSchemaEnv("x".repeat(CO_AGENT_REPORT_SCHEMA_MAX_BYTES + 1))).toEqual({
      ok: false,
      error: expect.stringContaining("bytes; the limit is"),
    });
  });
});

describe("reportSchema composition and snapshot", () => {
  function child() {
    return defineWorkflow({
      name: "co-agent-report-child",
      startAt: "review",
      exits: { done: { from: "review", validate: (value: unknown) => value } },
      nodes: { review: node({ reportSchema: REPORT_SCHEMA, reportExample: VALID_DATA }) },
      edges: [],
    });
  }

  it("carries the contract through an include mount without aliasing it", () => {
    const authoredSchema = structuredClone(REPORT_SCHEMA) as { type: string };
    const authoredExample = structuredClone(VALID_DATA);
    const workflow = defineWorkflow({
      name: "co-agent-report-parent",
      startAt: "start",
      nodes: { start: compute({ run: () => null }) },
      includes: {
        child: includeWorkflow(
          defineWorkflow({
            name: "co-agent-report-child",
            startAt: "review",
            exits: { done: { from: "review", validate: (value: unknown) => value } },
            nodes: {
              review: node({ reportSchema: authoredSchema, reportExample: authoredExample }),
            },
            edges: [],
          }),
        ),
      },
      edges: [{ from: "start", to: "child" }],
    });
    const compiled = compileWorkflowDefinition(workflow);
    const mounted = compiled.nodes["child/review"] as CoAgentNodeDefinition;
    expect(mounted.reportSchema).toEqual(REPORT_SCHEMA);
    expect(mounted.reportExample).toEqual(VALID_DATA);
    authoredSchema.type = "array";
    authoredExample.summary = "changed";
    expect(mounted.reportSchema).toEqual(REPORT_SCHEMA);
    expect(mounted.reportExample).toEqual(VALID_DATA);
  });

  it("snapshots the contract as plain JSON for the viewer and diagnostics", () => {
    const snapshot = createDefinitionSnapshot(child());
    expect(snapshot.nodes.review).toMatchObject({
      nodeType: "co-agent",
      reportSchema: REPORT_SCHEMA,
      reportExample: VALID_DATA,
    });
    // Definition digests hash this snapshot, so it must survive canonical JSON.
    expect(() => canonicalJson(snapshot)).not.toThrow();
  });

  it("records the message-only opt-out as an explicit null contract", () => {
    const snapshot = createDefinitionSnapshot(
      defineWorkflow({
        name: "co-agent-report-none",
        startAt: "review",
        nodes: { review: node() },
        edges: [],
      }),
    );
    expect(snapshot.nodes.review).toHaveProperty("reportSchema", null);
    expect(snapshot.nodes.review).not.toHaveProperty("reportExample");
  });
});

describe("reportSchema edge coverage", () => {
  it("rejects a schema that is not an object at all", () => {
    for (const schema of [null, [], "object", 5]) {
      expect(coAgentReportSchemaIssues(schema)).toEqual(["must be a plain JSON Schema object"]);
      expect(coAgentReportDataIssues(schema, {})).toEqual([
        "reportSchema is not a JSON Schema object",
      ]);
    }
  });

  it("refuses to serialise an oversized schema into the child env", () => {
    const huge = { type: "object", title: "x".repeat(CO_AGENT_REPORT_SCHEMA_MAX_BYTES) };
    expect(() => coAgentReportSchemaEnvValue(huge)).toThrow(
      new RegExp(`is \\d+ bytes; the limit is ${CO_AGENT_REPORT_SCHEMA_MAX_BYTES}`),
    );
  });

  it("rejects malformed object, string, array, and number constraints", () => {
    expect(coAgentReportSchemaIssues({ type: "object", properties: [] })).toEqual([
      "reportSchema.properties must be an object of property schemas",
    ]);
    expect(
      coAgentReportSchemaIssues({ type: "object", properties: { "": { type: "string" } } }),
    ).toEqual(["reportSchema.properties has an empty property name"]);
    expect(coAgentReportSchemaIssues({ type: "object", required: "summary" })).toEqual([
      "reportSchema.required must be an array of property names",
    ]);
    expect(coAgentReportSchemaIssues({ type: "object", required: [""] })).toEqual([
      "reportSchema.required must list non-empty property names",
    ]);
    expect(
      coAgentReportSchemaIssues({
        type: "object",
        properties: { a: { type: "string" } },
        required: ["a", "a"],
      }),
    ).toEqual(['reportSchema.required lists "a" more than once']);
    expect(coAgentReportSchemaIssues({ type: "string", pattern: 5 })).toEqual([
      "reportSchema.pattern must be a string regular expression",
    ]);
    expect(coAgentReportSchemaIssues({ type: "array", minItems: -1 })).toEqual([
      "reportSchema.minItems must be a non-negative integer",
    ]);
    expect(coAgentReportSchemaIssues({ type: "string", maxLength: 1.5 })).toEqual([
      "reportSchema.maxLength must be a non-negative integer",
    ]);
    expect(coAgentReportSchemaIssues({ type: "number", minimum: "5" })).toEqual([
      "reportSchema.minimum must be a finite number",
    ]);
    expect(coAgentReportSchemaIssues({ type: "object", title: 5 })).toEqual([
      "reportSchema.title must be a string",
    ]);
    expect(
      coAgentReportSchemaIssues({ type: "array", items: { type: "string" }, enum: "x" }),
    ).toEqual(["reportSchema.enum must be a non-empty array of JSON values"]);
    // A function is both an unusable enum member and non-JSON: both are named.
    expect(coAgentReportSchemaIssues({ type: "string", enum: [() => "x"] })).toEqual([
      "reportSchema.enum[0] must be a plain JSON value",
      "reportSchema must be plain JSON: Unsupported JSON value type: function",
    ]);
    expect(coAgentReportSchemaIssues({ type: "string", enum: ["a", "a"] })).toEqual([
      'reportSchema.enum lists "a" more than once',
    ]);
  });

  it("accepts annotations, null prototypes, and quoted property paths", () => {
    const schema = Object.assign(Object.create(null) as Record<string, unknown>, {
      type: "object",
      title: "report",
      description: "described",
      properties: { "with space": { type: "boolean" }, plain_name: { type: "null" } },
    });
    expect(coAgentReportSchemaIssues(schema)).toEqual([]);
    expect(coAgentReportDataIssues(schema, { "with space": true, plain_name: null })).toEqual([]);
  });

  it("reports enum, boolean, null, and pattern failures on real data", () => {
    expect(
      coAgentReportDataIssues(
        { type: "object", properties: { flag: { type: "boolean", enum: [true] } } },
        { flag: false },
      ),
    ).toEqual(["data.flag: expected one of true"]);
    expect(
      coAgentReportDataIssues({ type: "object", properties: { nothing: { type: "null" } } }, {}),
    ).toEqual([]);
    expect(coAgentReportDataIssues({ type: "string", pattern: "^ok$" }, "not ok")).toEqual([
      "data: must match pattern ^ok$",
    ]);
    expect(
      coAgentReportDataIssues(
        { type: "object", properties: { name: { type: "string", maxLength: 2 } } },
        { name: "three" },
      ),
    ).toEqual(["data.name: must be at most 2 character(s), got 5"]);
    expect(coAgentReportDataIssues({ type: "array", maxItems: 1 }, [1, 2])).toEqual([
      "data: must have at most 1 item(s), got 2",
    ]);
    expect(
      coAgentReportDataIssues({ type: "object", additionalProperties: false }, { extra: 1 }),
    ).toEqual(["data.extra: property is not allowed (additionalProperties is false)"]);
    expect(
      coAgentReportDataIssues(
        { type: "object", properties: { child: { type: "object" } } },
        {
          child: [],
        },
      ),
    ).toEqual(["data.child: expected object, got array"]);
    expect(coAgentReportDataIssues({ type: "number" }, null)).toEqual([
      "data: expected number, got null",
    ]);
  });
});

describe("co-agent report contract opt-out", () => {
  it("rejects an omitted report contract instead of silently accepting data", () => {
    expect(() => coAgent({ prompt: () => "p", projectCwd: "/repo" })).toThrow(
      /node co-agent requires reportSchema: declare a JSON Schema, or opt out explicitly with reportSchema: null \(authoring spelling reportData: "none"\)/,
    );
  });

  it("reports a declared but non-object reportSchema as a type problem, not a missing one", () => {
    // The author did declare a schema, so sending them to the opt-out would be
    // the wrong correction. Only an omitted or null value is "undeclared".
    for (const schema of ["object", 5, true, []]) {
      let message = "";
      try {
        coAgent({ prompt: () => "p", projectCwd: "/repo", reportSchema: schema as never });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/reportSchema must be a plain JSON Schema object/);
      expect(message).not.toMatch(/requires reportSchema/u);
    }
  });

  it("accepts both opt-out spellings and normalises them to reportSchema: null", () => {
    const bySchema = coAgent({ prompt: () => "p", projectCwd: "/repo", reportSchema: null });
    const byData = coAgent({ prompt: () => "p", projectCwd: "/repo", reportData: "none" });
    expect(bySchema.reportSchema).toBeNull();
    expect(byData.reportSchema).toBeNull();
    expect(byData).not.toHaveProperty("reportData");
  });

  it("rejects an unknown reportData value and a contradictory typed opt-out", () => {
    expect(() =>
      coAgent({
        prompt: () => "p",
        projectCwd: "/repo",
        reportData: "message" as never,
      }),
    ).toThrow(/reportData must be "none" when provided/);
    expect(() =>
      coAgent({
        prompt: () => "p",
        projectCwd: "/repo",
        reportData: "none",
        reportSchema: { type: "object" },
      }),
    ).toThrow(/reportData "none" conflicts with a non-null reportSchema/);
  });

  it("rejects validate and reportExample on a message-only node with the replacement", () => {
    expect(() =>
      coAgent({
        prompt: () => "p",
        projectCwd: "/repo",
        reportData: "none",
        validate: (data) => data,
      }),
    ).toThrow(
      /validate needs a non-null reportSchema; remove validate for a message-only node \(reportSchema: null or reportData: "none"\), or declare a reportSchema/,
    );
    expect(() =>
      coAgent({
        prompt: () => "p",
        projectCwd: "/repo",
        reportData: "none",
        reportExample: VALID_DATA,
      }),
    ).toThrow(/reportExample needs a non-null reportSchema/);
  });

  it("keeps every built-in co-agent workflow valid", async () => {
    const { coAgentMinimalWorkflow } = await import("../src/builtins/co-agent-minimal.workflow.js");
    const { coAgentReviewedWorkflow } =
      await import("../src/builtins/co-agent-reviewed.workflow.js");
    const { validateWorkflowDefinition } = await import("../src/workflows/graph.js");
    expect(() => validateWorkflowDefinition(coAgentMinimalWorkflow)).not.toThrow();
    expect(() => validateWorkflowDefinition(coAgentReviewedWorkflow)).not.toThrow();
    const minimal = coAgentMinimalWorkflow.nodes.work as CoAgentNodeDefinition;
    const reviewed = coAgentReviewedWorkflow.nodes.work as CoAgentNodeDefinition;
    expect(minimal.reportSchema).toBeNull();
    expect(reviewed.reportSchema).toEqual(expect.objectContaining({ type: "object" }));
  });
});
