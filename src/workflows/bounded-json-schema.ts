/**
 * Small bounded JSON-Schema subset shared by co-agent report contracts and
 * human review responses. The subset is an explicit allowlist: unsupported
 * keywords, type-inapplicable keywords, excessive depth or node count, and
 * oversized canonical documents are rejected instead of ignored.
 */

import { canonicalJson, type JsonValue } from "../state/json.js";

/** Maximum canonical-JSON size of a schema document. */
export const BOUNDED_JSON_SCHEMA_MAX_BYTES = 16 * 1024;

/** Maximum nesting depth of schema nodes, counting the root as depth 1. */
export const BOUNDED_JSON_SCHEMA_MAX_DEPTH = 32;

/** Maximum number of schema nodes in one document, counting the root. */
export const BOUNDED_JSON_SCHEMA_MAX_NODES = 512;

/** Every JSON type the subset can express. */
export const BOUNDED_JSON_SCHEMA_TYPES = [
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
] as const;

export type BoundedJsonSchemaType = (typeof BOUNDED_JSON_SCHEMA_TYPES)[number];

/** One validated schema node. Only supported keywords exist on this type. */
export type BoundedJsonSchemaNode = {
  type: BoundedJsonSchemaType;
  title?: string;
  description?: string;
  properties?: Record<string, BoundedJsonSchemaNode>;
  required?: string[];
  additionalProperties?: false;
  enum?: JsonValue[];
  items?: BoundedJsonSchemaNode;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  pattern?: string;
  allOf?: BoundedJsonSchemaNode[];
  if?: BoundedJsonSchemaNode;
  // oxlint-disable-next-line unicorn/no-thenable -- JSON Schema keyword name
  then?: BoundedJsonSchemaNode;
};

/** Public schema document input. Validated before any runtime use. */
export type BoundedJsonSchemaDocument = object;

const SCHEMA_TYPES: ReadonlySet<string> = new Set(BOUNDED_JSON_SCHEMA_TYPES);
const ANNOTATION_KEYWORDS = ["title", "description"] as const;
const COMPOSITION_KEYWORDS = ["allOf", "if", "then"] as const;

const KEYWORDS_BY_TYPE: Readonly<Record<BoundedJsonSchemaType, readonly string[]>> = {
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

type WalkState = {
  nodes: number;
  nodeLimitReported: boolean;
  rootPath: string;
};

/**
 * Validate a schema document and return every problem, or an empty list when it
 * is within the supported subset and all bounds.
 */
export function boundedJsonSchemaIssues(schema: unknown, path = "schema"): string[] {
  if (!isPlainJsonObject(schema)) {
    return [`${path} must be a plain JSON Schema object`];
  }
  const issues: string[] = [];
  const state: WalkState = { nodes: 0, nodeLimitReported: false, rootPath: path };
  schemaNodeIssues(schema, path, issues, state, 1);
  for (const issue of jsonSizeIssues(schema, path)) issues.push(issue);
  return issues;
}

/**
 * Validate data against an already accepted schema document.
 *
 * Precondition: the schema passed `boundedJsonSchemaIssues`. The data must be
 * acyclic plain JSON (no cycles, functions, symbols, or undefined). Callers that
 * accept arbitrary input validate or normalize it before calling this helper.
 */
export function boundedJsonDataIssues(schema: unknown, data: unknown, path = "data"): string[] {
  if (!isPlainJsonObject(schema)) return [`${path} schema is not a JSON Schema object`];
  const issues: string[] = [];
  dataIssues(schema as BoundedJsonSchemaNode, data, path, issues);
  return issues;
}

function schemaNodeIssues(
  value: unknown,
  path: string,
  issues: string[],
  state: WalkState,
  depth: number,
): void {
  if (depth > BOUNDED_JSON_SCHEMA_MAX_DEPTH) {
    issues.push(`${path} exceeds maximum schema depth ${BOUNDED_JSON_SCHEMA_MAX_DEPTH}`);
    return;
  }
  state.nodes += 1;
  if (state.nodes > BOUNDED_JSON_SCHEMA_MAX_NODES) {
    if (!state.nodeLimitReported) {
      issues.push(
        `${state.rootPath} exceeds maximum schema nodes ${BOUNDED_JSON_SCHEMA_MAX_NODES}`,
      );
      state.nodeLimitReported = true;
    }
    return;
  }
  if (!isPlainJsonObject(value)) {
    issues.push(`${path} must be a JSON Schema object`);
    return;
  }
  const node = value;
  const type = node.type;
  if (typeof type !== "string" || !SCHEMA_TYPES.has(type)) {
    issues.push(
      `${path}.type must be one of ${BOUNDED_JSON_SCHEMA_TYPES.join(", ")}${
        type === undefined ? "" : ` (got ${describeJson(type)})`
      }`,
    );
    return;
  }
  const schemaType = type as BoundedJsonSchemaType;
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
  assertCompositionIssues(node, path, issues, state, depth);
  switch (schemaType) {
    case "object":
      objectNodeIssues(node, path, issues, state, depth);
      break;
    case "array":
      arrayNodeIssues(node, path, issues, state, depth);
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

function objectNodeIssues(
  node: Record<string, unknown>,
  path: string,
  issues: string[],
  state: WalkState,
  depth: number,
): void {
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
        schemaNodeIssues(
          child,
          `${path}.properties.${quotePathKey(key)}`,
          issues,
          state,
          depth + 1,
        );
      }
    }
  }
  assertRequiredIssues(node.required, declared, path, issues);
  const additional = node.additionalProperties;
  if (additional !== undefined && additional !== false) {
    issues.push(`${path}.additionalProperties must be false; omit it to allow extra properties`);
  }
}

function assertRequiredIssues(
  required: unknown,
  declared: ReadonlySet<string>,
  path: string,
  issues: string[],
): void {
  if (required === undefined) return;
  if (!Array.isArray(required)) {
    issues.push(`${path}.required must be an array of property names`);
    return;
  }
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

function assertCompositionIssues(
  node: Record<string, unknown>,
  path: string,
  issues: string[],
  state: WalkState,
  depth: number,
): void {
  const allOf = node.allOf;
  if (allOf !== undefined) {
    if (!Array.isArray(allOf) || allOf.length === 0) {
      issues.push(`${path}.allOf must be a non-empty array of schema nodes`);
    } else {
      for (const [index, child] of allOf.entries()) {
        schemaNodeIssues(child, `${path}.allOf[${index}]`, issues, state, depth + 1);
      }
    }
  }
  const hasIf = node.if !== undefined;
  const hasThen = node.then !== undefined;
  if (hasIf !== hasThen) {
    issues.push(`${path}.if and ${path}.then must be declared together`);
  }
  if (hasIf) schemaNodeIssues(node.if, `${path}.if`, issues, state, depth + 1);
  if (hasThen) schemaNodeIssues(node.then, `${path}.then`, issues, state, depth + 1);
}

function arrayNodeIssues(
  node: Record<string, unknown>,
  path: string,
  issues: string[],
  state: WalkState,
  depth: number,
): void {
  if (node.items !== undefined) {
    schemaNodeIssues(node.items, `${path}.items`, issues, state, depth + 1);
  }
  countBoundIssues(node, path, "minItems", "maxItems", issues);
}

function stringNodeIssues(node: Record<string, unknown>, path: string, issues: string[]): void {
  countBoundIssues(node, path, "minLength", "maxLength", issues);
  const pattern = node.pattern;
  if (pattern === undefined) return;
  if (typeof pattern !== "string") {
    issues.push(`${path}.pattern must be a string regular expression`);
    return;
  }
  try {
    new RegExp(pattern);
  } catch (error) {
    issues.push(
      `${path}.pattern is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`,
    );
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

/** Size issue for the whole document: the schema is a bounded contract. */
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
  return bytes > BOUNDED_JSON_SCHEMA_MAX_BYTES
    ? [`${path} is ${bytes} bytes; the limit is ${BOUNDED_JSON_SCHEMA_MAX_BYTES}`]
    : [];
}

function dataIssues(
  schema: BoundedJsonSchemaNode,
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

function compositionDataIssues(
  schema: BoundedJsonSchemaNode,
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
  schema: BoundedJsonSchemaNode,
  value: Record<string, unknown>,
  path: string,
  issues: string[],
): void {
  const properties = schema.properties ?? {};
  for (const name of schema.required ?? []) {
    if (!(name in value)) issues.push(`${propertyPath(path, name)}: required property is missing`);
  }
  for (const [name, child] of Object.entries(properties)) {
    if (!(name in value)) continue;
    dataIssues(child, value[name], propertyPath(path, name), issues);
  }
  if (schema.additionalProperties !== false) return;
  for (const name of Object.keys(value)) {
    if (name in properties) continue;
    issues.push(
      `${propertyPath(path, name)}: property is not allowed (additionalProperties is false)`,
    );
  }
}

function arrayDataIssues(
  schema: BoundedJsonSchemaNode,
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
  schema: BoundedJsonSchemaNode,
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
  schema: BoundedJsonSchemaNode,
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

function matchesType(type: BoundedJsonSchemaType, value: unknown): boolean {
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

/** True when `value` is a plain JSON object. */
export function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === Object.prototype || prototype === null;
}
