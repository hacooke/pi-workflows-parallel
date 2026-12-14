/**
 * Serialisable report contract for a co-agent node: one small JSON Schema
 * subset, one validator, shared by the child bridge and the engine.
 *
 * The child bridge (`src/extension/co-agent-bridge.ts`) and the node runtime
 * both need to answer the same question — does this report `data` satisfy the
 * node's `reportSchema` — so the answer must come from one pure module. It
 * imports nothing from Pi, TypeBox, or the transport: a managed install loads
 * this file inside a worker child where only this package's own source exists.
 *
 * Two entry points, deliberately separate:
 *
 * - {@link coAgentReportSchemaIssues} validates the *schema document* at
 *   definition time, so an unsupported keyword or a typo fails `coAgent()`
 *   instead of silently accepting every report.
 * - {@link coAgentReportDataIssues} validates *report data* against an already
 *   accepted schema, and names every failing path with its constraint.
 *
 * Supported subset (everything else is rejected at definition time):
 * `type`, `properties`, `required`, `additionalProperties: false`, `enum`,
 * `items`, `minItems`, `maxItems`, `minLength`, `maxLength`, `minimum`,
 * `maximum`, `pattern`, plus the `title`/`description` annotations and the
 * `allOf` / `if` / `then` compositions (a conditional is how one field's value
 * constrains another in the same object). Each schema node declares exactly one
 * `type`; keywords that do not apply to that type are rejected instead of
 * ignored.
 */

import { canonicalJson, type JsonValue } from "../../state/json.js";

/**
 * Environment variable that carries the node's serialised `reportSchema` into
 * the worker process. One bounded JSON value, no temp file and no second
 * channel: the child bridge reads it from its own environment.
 *
 * The value has three states: absent (no declaration, rejected at definition
 * time and failed closed by the bridge), the message-only sentinel, or a typed
 * JSON Schema document.
 */
export const CO_AGENT_REPORT_SCHEMA_ENV = "PI_WORKFLOWS_CO_AGENT_REPORT_SCHEMA";

/** Marker carried in {@link CO_AGENT_REPORT_SCHEMA_ENV} for a message-only node. */
export const CO_AGENT_MESSAGE_ONLY_SCHEMA_MARKER = "message-only";

/** Exact environment value that declares a message-only report contract. */
export const CO_AGENT_MESSAGE_ONLY_SCHEMA_ENV_VALUE = JSON.stringify(
  CO_AGENT_MESSAGE_ONLY_SCHEMA_MARKER,
);

/**
 * Maximum canonical-JSON size of a node `reportSchema`, and therefore the
 * maximum size of the child environment value that carries it. A contract
 * larger than this is a generated schema, not a report shape a model can
 * satisfy reliably; it is rejected at definition time.
 */
export const CO_AGENT_REPORT_SCHEMA_MAX_BYTES = 16 * 1024;

/** Every JSON type the subset can express. */
export const CO_AGENT_REPORT_SCHEMA_TYPES = [
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
] as const;

export type CoAgentReportSchemaType = (typeof CO_AGENT_REPORT_SCHEMA_TYPES)[number];

/**
 * One validated schema node. Only the supported keywords exist on this type, so
 * the data walker cannot drift from the definition validator.
 */
export type CoAgentReportSchemaNode = {
  type: CoAgentReportSchemaType;
  title?: string;
  description?: string;
  properties?: Record<string, CoAgentReportSchemaNode>;
  required?: string[];
  additionalProperties?: false;
  enum?: JsonValue[];
  items?: CoAgentReportSchemaNode;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  pattern?: string;
  /** Every listed schema must also accept the same value. Non-empty. */
  allOf?: CoAgentReportSchemaNode[];
  /** Condition schema; `then` applies when this accepts the value. */
  if?: CoAgentReportSchemaNode;
  /** Consequent schema; declared together with `if`. */
  then?: CoAgentReportSchemaNode;
};

/**
 * Public field type of `CoAgentNodeDefinition.reportSchema`.
 *
 * Typed as `object`, not as {@link CoAgentReportSchemaNode}: a TypeBox
 * `Type.Object({...})` value must be assignable without a cast, and TypeBox's
 * `TSchema` carries no index signature. `coAgent()` validates the document at
 * definition time, so nothing unsupported reaches the runtime.
 */
export type CoAgentReportSchemaDocument = object;

const SCHEMA_TYPES: ReadonlySet<string> = new Set(CO_AGENT_REPORT_SCHEMA_TYPES);

const ANNOTATION_KEYWORDS = ["title", "description"] as const;

/**
 * Composition keywords every schema node may declare, whatever its type.
 *
 * A report contract sometimes needs one field's value to constrain another in
 * the same object: a review verdict of `changes_requested` must carry at least
 * one finding, for example. Without a conditional the child tool would accept
 * data the authored validator rejects, and the model would learn about the
 * mistake from a failed node instead of a correctable tool error.
 */
const COMPOSITION_KEYWORDS = ["allOf", "if", "then"] as const;

/** Keywords each type accepts. A keyword outside its type is a real mistake. */
const KEYWORDS_BY_TYPE: Readonly<Record<CoAgentReportSchemaType, readonly string[]>> = {
  object: ["properties", "required", "additionalProperties", "enum"],
  array: ["items", "minItems", "maxItems", "enum"],
  string: ["minLength", "maxLength", "pattern", "enum"],
  number: ["minimum", "maximum", "enum"],
  integer: ["minimum", "maximum", "enum"],
  boolean: ["enum"],
  null: ["enum"],
};

const ALL_KEYWORDS: ReadonlySet<string> = new Set([
  "type",
  ...ANNOTATION_KEYWORDS,
  ...COMPOSITION_KEYWORDS,
  ...Object.values(KEYWORDS_BY_TYPE).flat(),
]);

/**
 * Validate a schema document and return every problem it has, or an empty list
 * when it is a supported subset document within the size bound. The caller adds
 * the node and field context; this module only names keyword paths.
 */
export function coAgentReportSchemaIssues(schema: unknown): string[] {
  if (!isPlainJsonObject(schema)) {
    return ["must be a plain JSON Schema object"];
  }
  const issues: string[] = [];
  schemaNodeIssues(schema, "reportSchema", issues);
  for (const issue of jsonSizeIssues(schema, "reportSchema")) issues.push(issue);
  return issues;
}

/**
 * Serialise the schema for the child environment, refusing a document that
 * would exceed the bound. `coAgent()` already rejected it, so this is the
 * runtime's last guard before a value reaches a process environment.
 */
export function coAgentReportSchemaEnvValue(schema: CoAgentReportSchemaDocument): string {
  const text = canonicalJson(schema);
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > CO_AGENT_REPORT_SCHEMA_MAX_BYTES) {
    throw new Error(
      `Co-agent reportSchema is ${bytes} bytes; the limit is ${CO_AGENT_REPORT_SCHEMA_MAX_BYTES}`,
    );
  }
  return text;
}

/** Outcome of reading the child environment's serialised report contract. */
export type CoAgentReportSchemaEnvResult =
  | { ok: true; mode: "typed"; schema: CoAgentReportSchemaNode }
  | { ok: true; mode: "message-only" }
  | { ok: true; mode: "undeclared" }
  | { ok: false; error: string };

/**
 * Read the report contract the runner serialised into the child environment.
 *
 * Three states are kept distinct: an absent variable means the node declared no
 * contract (invalid, and the bridge fails closed on any `data`), the sentinel
 * means the node opted out explicitly and accepts a message only, and anything
 * else must be a supported schema. A present but unusable value is an error
 * rather than a silent pass: the worker would otherwise believe its data was
 * checked when the runner will reject it later.
 */
export function readCoAgentReportSchemaEnv(
  value: string | undefined,
): CoAgentReportSchemaEnvResult {
  if (value === undefined) return { ok: true, mode: "undeclared" };
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes > CO_AGENT_REPORT_SCHEMA_MAX_BYTES) {
    return {
      ok: false,
      error: `${CO_AGENT_REPORT_SCHEMA_ENV} is ${bytes} bytes; the limit is ${CO_AGENT_REPORT_SCHEMA_MAX_BYTES}`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch (error) {
    return {
      ok: false,
      error: `${CO_AGENT_REPORT_SCHEMA_ENV} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (parsed === CO_AGENT_MESSAGE_ONLY_SCHEMA_MARKER) {
    return { ok: true, mode: "message-only" };
  }
  const issues = coAgentReportSchemaIssues(parsed);
  if (issues.length > 0) {
    return {
      ok: false,
      error: `${CO_AGENT_REPORT_SCHEMA_ENV} is not a supported schema: ${issues.join("; ")}`,
    };
  }
  return { ok: true, mode: "typed", schema: parsed as CoAgentReportSchemaNode };
}

/**
 * Validate report data against an accepted schema document.
 *
 * Returns one entry per violation, each naming the data path and the constraint
 * it broke, so the child bridge can hand the model a list it can act on and the
 * engine can fail the node with the same detail. Every path is reported: a
 * model that fixes one field at a time would otherwise need one rejected report
 * per mistake.
 */
export function coAgentReportDataIssues(schema: unknown, data: unknown): string[] {
  if (!isPlainJsonObject(schema)) return ["reportSchema is not a JSON Schema object"];
  const issues: string[] = [];
  dataIssues(schema as CoAgentReportSchemaNode, data, "data", issues);
  return issues;
}

/**
 * Model-facing tool error for rejected data: the paths, the constraints, and
 * the fact that retrying is allowed. The bridge returns this before it touches
 * the transport, so nothing invalid is ever acked or committed.
 */
export function coAgentReportDataError(issues: readonly string[]): string {
  const lines = issues.map((issue) => `- ${issue}`).join("\n");
  return [
    "workflow_status data does not match this step's reportSchema. Nothing was reported.",
    "Fix every path below, then call workflow_status again:",
    lines,
  ].join("\n");
}

/**
 * Model-facing tool error for a completed report that omits required `data`.
 * Names every required field path from the schema so the worker can supply
 * them in a retry. The bridge returns this before it touches the transport,
 * so nothing is sent to the parent inbox and the runner never acks a report
 * it will reject.
 */
export function coAgentReportDataMissingError(schema: CoAgentReportSchemaNode): string {
  const required = schema.required ?? [];
  const lines =
    required.length === 0
      ? [
          "the schema declares no required fields, so any object is accepted but an object is still required",
        ]
      : required.map((name) => `- data.${name}: required property is missing`);
  return [
    "workflow_status data is required for a completed report but was not provided. Nothing was reported.",
    "Fix every path below, then call workflow_status again:",
    ...lines,
  ].join("\n");
}

/**
 * Terminal messages that describe no outcome: exact matches after
 * {@link normalizeCoAgentTerminalMessage}. Deliberately narrow so a real short
 * report such as "done" or "build failed" is never refused.
 */
const CO_AGENT_PLACEHOLDER_TERMINAL_MESSAGES: ReadonlySet<string> = new Set([
  "placeholder",
  "todo",
  "tbd",
  "n/a",
  "test",
  "fixme",
  "xxx",
  "message",
]);

/**
 * Canonical form used by the placeholder guard: trim, lowercase, collapse
 * internal whitespace, then remove one surrounding `<...>`, `"..."`, or `'...'`
 * wrapper. Nothing else is stripped, so a real message that merely contains a
 * placeholder token is accepted.
 */
export function normalizeCoAgentTerminalMessage(message: string): string {
  const collapsed = message.trim().toLowerCase().replace(/\s+/gu, " ");
  let unwrapped = collapsed;
  if (collapsed.length >= 2 && collapsed.startsWith("<") && collapsed.endsWith(">")) {
    unwrapped = collapsed.slice(1, -1);
  } else {
    for (const quote of ['"', "'"]) {
      if (collapsed.length >= 2 && collapsed.startsWith(quote) && collapsed.endsWith(quote)) {
        unwrapped = collapsed.slice(1, -1);
        break;
      }
    }
  }
  return unwrapped.replace(/\s+/gu, " ").trim();
}

/** True when a terminal message is empty or an obvious placeholder token. */
export function coAgentTerminalMessageIsPlaceholder(message: string): boolean {
  const normalized = normalizeCoAgentTerminalMessage(message);
  return normalized.length === 0 || CO_AGENT_PLACEHOLDER_TERMINAL_MESSAGES.has(normalized);
}

/**
 * Model-facing tool error for an obvious placeholder terminal message. Names
 * the state so the worker can retry with a real outcome description; the
 * bridge returns this before touching the transport.
 */
export function coAgentPlaceholderTerminalMessageError(state: string): string {
  return [
    `workflow_status state "${state}" message is an obvious placeholder, not an outcome description. Nothing was reported.`,
    "Describe what actually happened, then call workflow_status again in the same turn.",
  ].join("\n");
}

/**
 * Model-facing tool error for a `failed` report whose `data` satisfies the
 * typed result contract: a result payload contradicts a failed state, so the
 * bridge refuses it and suggests the matching correction. Nothing is sent.
 */
export function coAgentFailedResultDataError(): string {
  return [
    'workflow_status state "failed" cannot carry data that satisfies this step\'s result contract. Nothing was reported.',
    'Resend as state "completed" with the same data, or resend state "failed" with a real failure message and no result payload. Then call workflow_status again in the same turn.',
  ].join("\n");
}

function schemaNodeIssues(value: unknown, path: string, issues: string[]): void {
  if (!isPlainJsonObject(value)) {
    issues.push(`${path} must be a JSON Schema object`);
    return;
  }
  const node = value;
  const type = node.type;
  if (typeof type !== "string" || !SCHEMA_TYPES.has(type)) {
    issues.push(
      `${path}.type must be one of ${CO_AGENT_REPORT_SCHEMA_TYPES.join(", ")}${
        type === undefined ? "" : ` (got ${describeJson(type)})`
      }`,
    );
    return;
  }
  const schemaType = type as CoAgentReportSchemaType;
  const allowed = new Set<string>([
    ...KEYWORDS_BY_TYPE[schemaType],
    ...ANNOTATION_KEYWORDS,
    ...COMPOSITION_KEYWORDS,
  ]);
  for (const key of Object.keys(node)) {
    if (key === "type") continue;
    if (!ALL_KEYWORDS.has(key)) {
      issues.push(`${path}.${key} is an unsupported keyword`);
      continue;
    }
    if (!allowed.has(key)) {
      issues.push(`${path}.${key} is not supported for type ${schemaType}`);
    }
  }
  for (const annotation of ANNOTATION_KEYWORDS) {
    const text = node[annotation];
    if (text !== undefined && typeof text !== "string") {
      issues.push(`${path}.${annotation} must be a string`);
    }
  }
  assertEnumIssues(node.enum, path, issues);
  assertCompositionIssues(node, path, issues);
  switch (schemaType) {
    case "object":
      objectNodeIssues(node, path, issues);
      break;
    case "array":
      arrayNodeIssues(node, path, issues);
      break;
    case "string":
      stringNodeIssues(node, path, issues);
      break;
    case "number":
    case "integer":
      numberNodeIssues(node, path, issues);
      break;
    case "boolean":
    case "null":
      break;
  }
}

function objectNodeIssues(node: Record<string, unknown>, path: string, issues: string[]): void {
  const properties = node.properties;
  const declared = new Set<string>();
  if (properties !== undefined) {
    if (!isPlainJsonObject(properties)) {
      issues.push(`${path}.properties must be an object of property schemas`);
    } else {
      for (const [key, child] of Object.entries(properties)) {
        if (key.trim().length === 0) {
          issues.push(`${path}.properties has an empty property name`);
          continue;
        }
        declared.add(key);
        schemaNodeIssues(child, `${path}.properties.${quotePathKey(key)}`, issues);
      }
    }
  }
  const required = node.required;
  if (required !== undefined) {
    if (!Array.isArray(required)) {
      issues.push(`${path}.required must be an array of property names`);
    } else {
      const seen = new Set<string>();
      for (const name of required) {
        if (typeof name !== "string" || name.trim().length === 0) {
          issues.push(`${path}.required must list non-empty property names`);
          continue;
        }
        if (seen.has(name)) {
          issues.push(`${path}.required lists ${describeJson(name)} more than once`);
          continue;
        }
        seen.add(name);
        if (!declared.has(name)) {
          issues.push(
            `${path}.required lists ${describeJson(name)}, which ${path}.properties does not declare`,
          );
        }
      }
    }
  }
  const additional = node.additionalProperties;
  if (additional !== undefined && additional !== false) {
    issues.push(`${path}.additionalProperties must be false; omit it to allow extra properties`);
  }
}

function assertCompositionIssues(
  node: Record<string, unknown>,
  path: string,
  issues: string[],
): void {
  const allOf = node.allOf;
  if (allOf !== undefined) {
    if (!Array.isArray(allOf) || allOf.length === 0) {
      issues.push(`${path}.allOf must be a non-empty array of schema nodes`);
    } else {
      for (const [index, child] of allOf.entries()) {
        schemaNodeIssues(child, `${path}.allOf[${index}]`, issues);
      }
    }
  }
  const hasIf = node.if !== undefined;
  const hasThen = node.then !== undefined;
  if (hasIf !== hasThen) {
    issues.push(`${path}.if and ${path}.then must be declared together`);
  }
  if (hasIf) schemaNodeIssues(node.if, `${path}.if`, issues);
  if (hasThen) schemaNodeIssues(node.then, `${path}.then`, issues);
}

function arrayNodeIssues(node: Record<string, unknown>, path: string, issues: string[]): void {
  if (node.items !== undefined) {
    schemaNodeIssues(node.items, `${path}.items`, issues);
  }
  countBoundIssues(node, path, "minItems", "maxItems", issues);
}

function stringNodeIssues(node: Record<string, unknown>, path: string, issues: string[]): void {
  countBoundIssues(node, path, "minLength", "maxLength", issues);
  const pattern = node.pattern;
  if (pattern !== undefined) {
    if (typeof pattern !== "string") {
      issues.push(`${path}.pattern must be a string regular expression`);
    } else {
      try {
        new RegExp(pattern);
      } catch (error) {
        issues.push(
          `${path}.pattern is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }
}

function numberNodeIssues(node: Record<string, unknown>, path: string, issues: string[]): void {
  const minimum = numberBoundIssues(node.minimum, `${path}.minimum`, issues);
  const maximum = numberBoundIssues(node.maximum, `${path}.maximum`, issues);
  if (minimum !== undefined && maximum !== undefined && minimum > maximum) {
    issues.push(`${path}.minimum must not be greater than ${path}.maximum`);
  }
}

function countBoundIssues(
  node: Record<string, unknown>,
  path: string,
  minKeyword: string,
  maxKeyword: string,
  issues: string[],
): void {
  const min = countBoundIssuesFor(node[minKeyword], `${path}.${minKeyword}`, issues);
  const max = countBoundIssuesFor(node[maxKeyword], `${path}.${maxKeyword}`, issues);
  if (min !== undefined && max !== undefined && min > max) {
    issues.push(`${path}.${minKeyword} must not be greater than ${path}.${maxKeyword}`);
  }
}

function countBoundIssuesFor(value: unknown, at: string, issues: string[]): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    issues.push(`${at} must be a non-negative integer`);
    return undefined;
  }
  return value;
}

function numberBoundIssues(value: unknown, at: string, issues: string[]): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    issues.push(`${at} must be a finite number`);
    return undefined;
  }
  return value;
}

function assertEnumIssues(value: unknown, path: string, issues: string[]): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    issues.push(`${path}.enum must be a non-empty array of JSON values`);
    return;
  }
  if (value.length === 0) {
    issues.push(`${path}.enum must not be empty`);
    return;
  }
  const seen = new Set<string>();
  for (const [index, entry] of value.entries()) {
    let key: string;
    try {
      key = canonicalJson(entry);
    } catch {
      issues.push(`${path}.enum[${index}] must be a plain JSON value`);
      continue;
    }
    if (seen.has(key)) {
      issues.push(`${path}.enum lists ${key} more than once`);
      continue;
    }
    seen.add(key);
  }
}

/** Size issues for the whole document: the schema is a bounded contract. */
function jsonSizeIssues(schema: unknown, path: string): string[] {
  let text: string;
  try {
    text = canonicalJson(schema);
  } catch (error) {
    return [
      `${path} must be plain JSON: ${error instanceof Error ? error.message : String(error)}`,
    ];
  }
  const bytes = Buffer.byteLength(text, "utf8");
  return bytes > CO_AGENT_REPORT_SCHEMA_MAX_BYTES
    ? [`${path} is ${bytes} bytes; the limit is ${CO_AGENT_REPORT_SCHEMA_MAX_BYTES}`]
    : [];
}

/** Walk one data value against one validated schema node. */
function dataIssues(
  schema: CoAgentReportSchemaNode,
  value: unknown,
  path: string,
  issues: string[],
): void {
  if (!matchesType(schema.type, value)) {
    issues.push(`${path}: expected ${schema.type}, got ${jsonTypeOf(value)}`);
    return;
  }
  if (schema.enum !== undefined && !enumMatches(schema.enum, value)) {
    issues.push(
      `${path}: expected one of ${schema.enum.map((entry) => describeJson(entry)).join(", ")}`,
    );
  }
  switch (schema.type) {
    case "object":
      objectDataIssues(schema, value as Record<string, unknown>, path, issues);
      break;
    case "array":
      arrayDataIssues(schema, value as unknown[], path, issues);
      break;
    case "string":
      stringDataIssues(schema, value as string, path, issues);
      break;
    case "number":
    case "integer":
      numberDataIssues(schema, value as number, path, issues);
      break;
    case "boolean":
    case "null":
      break;
  }
  compositionDataIssues(schema, value, path, issues);
}

/**
 * `allOf` is a conjunction; `if`/`then` applies the consequent only when the
 * condition accepts the value, which is how a conditional report rule reaches
 * the child tool before it reaches the authored validator.
 */
function compositionDataIssues(
  schema: CoAgentReportSchemaNode,
  value: unknown,
  path: string,
  issues: string[],
): void {
  for (const child of schema.allOf ?? []) dataIssues(child, value, path, issues);
  if (schema.if === undefined || schema.then === undefined) return;
  const condition: string[] = [];
  dataIssues(schema.if, value, path, condition);
  if (condition.length === 0) dataIssues(schema.then, value, path, issues);
}

function objectDataIssues(
  schema: CoAgentReportSchemaNode,
  value: Record<string, unknown>,
  path: string,
  issues: string[],
): void {
  const properties = schema.properties ?? {};
  for (const name of schema.required ?? []) {
    if (!(name in value)) {
      issues.push(`${propertyPath(path, name)}: required property is missing`);
    }
  }
  for (const [name, child] of Object.entries(properties)) {
    if (!(name in value)) continue;
    dataIssues(child, value[name], propertyPath(path, name), issues);
  }
  if (schema.additionalProperties === false) {
    for (const name of Object.keys(value)) {
      if (name in properties) continue;
      issues.push(
        `${propertyPath(path, name)}: property is not allowed (additionalProperties is false)`,
      );
    }
  }
}

function arrayDataIssues(
  schema: CoAgentReportSchemaNode,
  value: unknown[],
  path: string,
  issues: string[],
): void {
  if (schema.minItems !== undefined && value.length < schema.minItems) {
    issues.push(`${path}: must have at least ${schema.minItems} item(s), got ${value.length}`);
  }
  if (schema.maxItems !== undefined && value.length > schema.maxItems) {
    issues.push(`${path}: must have at most ${schema.maxItems} item(s), got ${value.length}`);
  }
  if (schema.items === undefined) return;
  for (const [index, entry] of value.entries()) {
    dataIssues(schema.items, entry, `${path}[${index}]`, issues);
  }
}

function stringDataIssues(
  schema: CoAgentReportSchemaNode,
  value: string,
  path: string,
  issues: string[],
): void {
  const length = [...value].length;
  if (schema.minLength !== undefined && length < schema.minLength) {
    issues.push(`${path}: must be at least ${schema.minLength} character(s), got ${length}`);
  }
  if (schema.maxLength !== undefined && length > schema.maxLength) {
    issues.push(`${path}: must be at most ${schema.maxLength} character(s), got ${length}`);
  }
  if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
    issues.push(`${path}: must match pattern ${schema.pattern}`);
  }
}

function numberDataIssues(
  schema: CoAgentReportSchemaNode,
  value: number,
  path: string,
  issues: string[],
): void {
  if (schema.minimum !== undefined && value < schema.minimum) {
    issues.push(`${path}: must be >= ${schema.minimum}, got ${value}`);
  }
  if (schema.maximum !== undefined && value > schema.maximum) {
    issues.push(`${path}: must be <= ${schema.maximum}, got ${value}`);
  }
}

function matchesType(type: CoAgentReportSchemaType, value: unknown): boolean {
  switch (type) {
    case "object":
      return isPlainJsonObject(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
  }
}

function enumMatches(entries: readonly JsonValue[], value: unknown): boolean {
  let key: string;
  try {
    key = canonicalJson(value);
  } catch {
    return false;
  }
  return entries.some((entry) => canonicalJson(entry) === key);
}

/** JSON type name used in data errors, with `integer` kept distinct. */
function jsonTypeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  if (typeof value === "object") return "object";
  return typeof value;
}

function propertyPath(path: string, key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)
    ? `${path}.${key}`
    : `${path}[${JSON.stringify(key)}]`;
}

/** Definition-time path form: dotted keywords, bracket-quoted odd property names. */
function quotePathKey(key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
}

function describeJson(value: unknown): string {
  if (typeof value === "string") return JSON.stringify(value);
  if (value === null || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    return canonicalJson(value);
  } catch {
    return Array.isArray(value) ? "an array" : typeof value;
  }
}

/**
 * True when `value` is a plain JSON object: the only form a schema document may
 * take. Arrays, class instances, and scalars are rejected here so every caller
 * applies the same rule.
 */
export function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === Object.prototype || prototype === null;
}
