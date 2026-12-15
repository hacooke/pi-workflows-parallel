import { createHash } from "node:crypto";

export type ReviewIssue = { path: string; message: string };

export type ReviewParseResult<T> = { ok: true; value: T } | { ok: false; issues: ReviewIssue[] };

export type ReviewJsonPrimitive = string | number | boolean | null;
export type ReviewJsonValue =
  | ReviewJsonPrimitive
  | ReviewJsonValue[]
  | { [key: string]: ReviewJsonValue };

/** Named error for a review contract violation with structured issues. */
export class ReviewContractError extends Error {
  readonly issues: ReviewIssue[];

  constructor(issues: readonly ReviewIssue[]) {
    const normalized =
      issues.length > 0
        ? issues.map((issue) => ({ path: issue.path, message: issue.message }))
        : [{ path: "$", message: "Review contract validation failed" }];
    super(
      `Review contract invalid: ${normalized
        .map((issue) => `${issue.path}: ${issue.message}`)
        .join("; ")}`,
    );
    this.name = "ReviewContractError";
    this.issues = normalized;
  }
}

export function reviewOk<T>(value: T): ReviewParseResult<T> {
  return { ok: true, value };
}

export function reviewFailed<T>(issues: readonly ReviewIssue[]): ReviewParseResult<T> {
  const normalized =
    issues.length > 0 ? issues.map((issue) => ({ path: issue.path, message: issue.message })) : [];
  return { ok: false, issues: normalized };
}

/** Return the value or throw a named error carrying every field-path issue. */
export function assertReviewValid<T>(result: ReviewParseResult<T>): T {
  if (result.ok) {
    return result.value;
  }
  throw new ReviewContractError(result.issues);
}

/** Safe message extraction that never renders an object as [object Object]. */
export function reviewErrorMessage(error: unknown): string {
  try {
    if (typeof error === "string" && error.length > 0) {
      return error;
    }
    if (error instanceof Error && typeof error.message === "string" && error.message.length > 0) {
      return error.message;
    }
  } catch {
    // Hostile errors can throw while being inspected.
  }
  return "Unreadable value";
}

/** Deterministic canonical JSON: sorted keys, compact, strict value types. */
export function canonicalReviewJson(value: unknown): string {
  return assertReviewValid(canonicalReviewJsonAt(value, "$"));
}

/** Canonical JSON with field-path issues instead of a thrown error. */
export function canonicalReviewJsonAt(value: unknown, path: string): ReviewParseResult<string> {
  const issues: ReviewIssue[] = [];
  const serialized = serializeReviewValue(value, path, new Set(), issues);
  return serialized === undefined || issues.length > 0
    ? { ok: false, issues }
    : { ok: true, value: serialized };
}

/** Structured canonicalization issues for a value at a field path. */
export function collectReviewCanonicalIssues(value: unknown, path = "$"): ReviewIssue[] {
  const result = canonicalReviewJsonAt(value, path);
  return result.ok ? [] : result.issues;
}

/** Lowercase 64-hex SHA-256 of the UTF-8 canonical JSON bytes. */
export function reviewJsonDigest(value: unknown): string {
  const canonical = canonicalReviewJson(value);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** Digest with field-path issues instead of a thrown error. */
export function reviewJsonDigestAt(value: unknown, path: string): ReviewParseResult<string> {
  const canonical = canonicalReviewJsonAt(value, path);
  if (!canonical.ok) {
    return canonical;
  }
  return reviewOk(createHash("sha256").update(canonical.value, "utf8").digest("hex"));
}

/** Safe JSON parse that turns syntax failure into a structured issue. */
export function parseReviewJson(text: string): ReviewParseResult<ReviewJsonValue> {
  if (typeof text !== "string") {
    return reviewFailed([{ path: "$", message: "Expected JSON text" }]);
  }
  try {
    return reviewOk(JSON.parse(text) as ReviewJsonValue);
  } catch (error) {
    return reviewFailed([{ path: "$", message: `Invalid JSON: ${reviewErrorMessage(error)}` }]);
  }
}

function serializeReviewValue(
  value: unknown,
  path: string,
  active: Set<object>,
  issues: ReviewIssue[],
): string | undefined {
  try {
    return serializeReviewValueInner(value, path, active, issues);
  } catch (error) {
    issues.push({ path, message: `Cannot read value: ${reviewErrorMessage(error)}` });
    return undefined;
  }
}

function serializeReviewValueInner(
  value: unknown,
  path: string,
  active: Set<object>,
  issues: ReviewIssue[],
): string | undefined {
  if (value === null) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return serializeReviewNumber(value, path, issues);
  if (typeof value !== "object") {
    issues.push({ path, message: `Unsupported JSON value type: ${typeof value}` });
    return undefined;
  }
  if (active.has(value)) {
    issues.push({ path, message: "Cyclic reference in canonical JSON" });
    return undefined;
  }
  active.add(value);
  try {
    return Array.isArray(value)
      ? serializeReviewArray(value, path, active, issues)
      : serializeReviewObject(value, path, active, issues);
  } finally {
    active.delete(value);
  }
}

function serializeReviewNumber(
  value: number,
  path: string,
  issues: ReviewIssue[],
): string | undefined {
  if (!Number.isFinite(value)) {
    issues.push({ path, message: "JSON numbers must be finite" });
    return undefined;
  }
  return Object.is(value, -0) ? "0" : JSON.stringify(value);
}

function serializeReviewArray(
  value: unknown[],
  path: string,
  active: Set<object>,
  issues: ReviewIssue[],
): string | undefined {
  const keys = Object.keys(value);
  let failed = rejectReviewSymbolKeys(value, path, issues);
  for (const key of keys) {
    if (!isReviewArrayIndex(key, value.length)) {
      issues.push({ path: joinReviewPath(path, key), message: "Arrays cannot have named fields" });
      failed = true;
    }
  }
  const parts: string[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const item = readReviewArrayItem(value, index, path, issues);
    if (!item.ok) {
      failed = true;
      continue;
    }
    const serialized = serializeReviewValue(
      item.value,
      reviewIndexPath(path, index),
      active,
      issues,
    );
    if (serialized === undefined) {
      failed = true;
      continue;
    }
    parts.push(serialized);
  }
  return failed ? undefined : `[${parts.join(",")}]`;
}

function serializeReviewObject(
  value: object,
  path: string,
  active: Set<object>,
  issues: ReviewIssue[],
): string | undefined {
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== Object.prototype && prototype !== null) {
    issues.push({ path, message: "Only plain objects can be canonical JSON" });
    return undefined;
  }
  const keys = canonicalObjectKeys(value);
  let failed = rejectReviewSymbolKeys(value, path, issues);
  const parts: string[] = [];
  for (const key of keys) {
    const childPath = joinReviewPath(path, key);
    const field = readReviewProperty(value, key, childPath, issues);
    if (!field.ok) {
      failed = true;
      continue;
    }
    const serialized = serializeReviewValue(field.value, childPath, active, issues);
    if (serialized === undefined) {
      failed = true;
      continue;
    }
    parts.push(`${JSON.stringify(key)}:${serialized}`);
  }
  return failed ? undefined : `{${parts.join(",")}}`;
}

function canonicalObjectKeys(value: object): string[] {
  const indexKeys: string[] = [];
  const otherKeys: string[] = [];
  for (const key of Object.keys(value)) {
    if (isJSONIntegerIndexKey(key)) indexKeys.push(key);
    else otherKeys.push(key);
  }
  indexKeys.sort((left, right) => Number(left) - Number(right));
  otherKeys.sort();
  return [...indexKeys, ...otherKeys];
}

function isJSONIntegerIndexKey(key: string): boolean {
  if (!/^(?:0|[1-9][0-9]*)$/u.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index <= 4_294_967_294;
}

function rejectReviewSymbolKeys(value: object, path: string, issues: ReviewIssue[]): boolean {
  let failed = false;
  for (const symbol of Object.getOwnPropertySymbols(value)) {
    if (!Object.prototype.propertyIsEnumerable.call(value, symbol)) continue;
    const label = symbol.description === undefined ? symbol.toString() : symbol.description;
    issues.push({ path: `${path}[${label}]`, message: "Symbol keys are not canonical JSON" });
    failed = true;
  }
  return failed;
}

function isReviewArrayIndex(key: string, length: number): boolean {
  if (!/^(?:0|[1-9][0-9]*)$/u.test(key)) return false;
  const index = Number(key);
  return Number.isSafeInteger(index) && index < length;
}

function readReviewProperty(
  value: object,
  key: string,
  childPath: string,
  issues: ReviewIssue[],
): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: (value as Record<string, unknown>)[key] };
  } catch (error) {
    issues.push({
      path: childPath,
      message: `Cannot read property: ${reviewErrorMessage(error)}`,
    });
    return { ok: false };
  }
}

function readReviewArrayItem(
  value: readonly unknown[],
  index: number,
  path: string,
  issues: ReviewIssue[],
): { ok: true; value: unknown } | { ok: false } {
  const childPath = reviewIndexPath(path, index);
  try {
    if (!Object.hasOwn(value, index)) {
      issues.push({ path: childPath, message: "Sparse array element is not canonical JSON" });
      return { ok: false };
    }
    return { ok: true, value: value[index] };
  } catch (error) {
    issues.push({
      path: childPath,
      message: `Cannot read array element: ${reviewErrorMessage(error)}`,
    });
    return { ok: false };
  }
}

export function joinReviewPath(base: string, key: string): string {
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(key)) {
    return `${base}.${key}`;
  }
  return `${base}[${JSON.stringify(key)}]`;
}

export function reviewIndexPath(base: string, index: number): string {
  return `${base}[${index}]`;
}

export function isReviewPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  try {
    const prototype = Object.getPrototypeOf(value) as object | null;
    return prototype === Object.prototype || prototype === null;
  } catch {
    return false;
  }
}

/** Validate a closed record, naming unknown, missing, and malformed fields. */
export function strictReviewRecord(
  value: unknown,
  path: string,
  required: readonly string[],
  optional: readonly string[],
  issues: ReviewIssue[],
): Record<string, unknown> | undefined {
  if (!isReviewPlainRecord(value)) {
    issues.push({ path, message: "Expected a plain object" });
    return undefined;
  }
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch (error) {
    issues.push({ path, message: `Cannot read fields: ${reviewErrorMessage(error)}` });
    return undefined;
  }
  const allowed = new Set([...required, ...optional]);
  for (const key of keys) {
    if (!allowed.has(key)) {
      issues.push({ path: joinReviewPath(path, key), message: "Unknown field" });
    }
  }
  for (const key of required) {
    try {
      if (!Object.hasOwn(value, key) || value[key] === undefined) {
        issues.push({ path: joinReviewPath(path, key), message: "Missing required field" });
      }
    } catch (error) {
      issues.push({
        path: joinReviewPath(path, key),
        message: `Cannot read field: ${reviewErrorMessage(error)}`,
      });
    }
  }
  return value;
}

/** Read a record field, turning hostile getters into a structured issue. */
export function reviewField(
  record: Record<string, unknown>,
  key: string,
  path: string,
  issues: ReviewIssue[],
): unknown {
  const childPath = joinReviewPath(path, key);
  try {
    return record[key];
  } catch (error) {
    issues.push({
      path: childPath,
      message: `Cannot read field: ${reviewErrorMessage(error)}`,
    });
    return undefined;
  }
}

/** Check whether an optional field is present on a strict record. */
export function hasReviewField(
  record: Record<string, unknown>,
  key: string,
  path: string,
  issues: ReviewIssue[],
): boolean {
  try {
    return Object.hasOwn(record, key);
  } catch (error) {
    issues.push({
      path: joinReviewPath(path, key),
      message: `Cannot read field: ${reviewErrorMessage(error)}`,
    });
    return false;
  }
}

export function reviewArray(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): readonly unknown[] | undefined {
  if (!Array.isArray(value)) {
    issues.push({ path, message: "Expected an array" });
    return undefined;
  }
  return value;
}

export function reviewArrayItem(
  items: readonly unknown[],
  index: number,
  path: string,
  issues: ReviewIssue[],
): unknown {
  const childPath = reviewIndexPath(path, index);
  try {
    if (!Object.hasOwn(items, index)) {
      issues.push({ path: childPath, message: "Missing array element" });
      return undefined;
    }
    return items[index];
  } catch (error) {
    issues.push({
      path: childPath,
      message: `Cannot read array element: ${reviewErrorMessage(error)}`,
    });
    return undefined;
  }
}

export function requireReviewSchemaField(
  record: Record<string, unknown>,
  path: string,
  expected: string,
  issues: ReviewIssue[],
): boolean {
  const schema = reviewField(record, "schema", path, issues);
  if (schema !== expected) {
    issues.push({ path: `${path}.schema`, message: `Expected schema ${expected}` });
    return false;
  }
  return true;
}

export function parseReviewInteger(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
  options: { min: number; max?: number },
): number | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    issues.push({ path, message: "Expected a safe integer" });
    return undefined;
  }
  if (value < options.min) {
    issues.push({ path, message: `Expected an integer >= ${options.min}` });
    return undefined;
  }
  if (options.max !== undefined && value > options.max) {
    issues.push({ path, message: `Expected an integer <= ${options.max}` });
    return undefined;
  }
  return value;
}

export type ReviewTextOptions = { allowEmpty?: boolean; multiline?: boolean; allowTabs?: boolean };

export function reviewTextField(
  record: Record<string, unknown>,
  key: string,
  path: string,
  issues: ReviewIssue[],
  options: ReviewTextOptions = {},
): string | undefined {
  const fieldPath = joinReviewPath(path, key);
  return normalizeReviewText(reviewField(record, key, path, issues), fieldPath, issues, options);
}

export function reviewIntegerField(
  record: Record<string, unknown>,
  key: string,
  path: string,
  issues: ReviewIssue[],
  options: { min: number; max?: number },
): number | undefined {
  const fieldPath = joinReviewPath(path, key);
  return parseReviewInteger(reviewField(record, key, path, issues), fieldPath, issues, options);
}

/** Normalize review text: NFC, LF line endings, no truncation, control rejection. */
export function normalizeReviewText(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
  options: ReviewTextOptions = {},
): string | undefined {
  if (typeof value !== "string") {
    issues.push({ path, message: "Expected a string" });
    return undefined;
  }
  const normalized = value.normalize("NFC").replace(/\r\n?/gu, "\n");
  if (
    hasDisallowedReviewControl(normalized, options.multiline === true, options.allowTabs === true)
  ) {
    issues.push({ path, message: "Contains a disallowed control character" });
    return undefined;
  }
  if (options.allowEmpty !== true && normalized.trim().length === 0) {
    issues.push({ path, message: "Must be non-empty text" });
    return undefined;
  }
  return normalized;
}

function hasDisallowedReviewControl(text: string, multiline: boolean, allowTabs: boolean): boolean {
  if (multiline) {
    // eslint-disable-next-line no-control-regex -- review text rejects disallowed C0 controls
    return /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(text);
  }
  if (allowTabs) {
    // eslint-disable-next-line no-control-regex -- review text rejects disallowed C0 controls
    return /[\u0000-\u0008\u000a-\u001f\u007f]/u.test(text);
  }
  // eslint-disable-next-line no-control-regex -- review text rejects disallowed C0 controls
  return /[\u0000-\u001f\u007f]/u.test(text);
}

export function reviewTextByteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

export const REVIEW_DIGEST_PATTERN = /^[0-9a-f]{64}$/u;
export const REVIEW_CONTENT_REF_PATTERN = /^sha256:[0-9a-f]{64}$/u;
export const REVIEW_BLOCK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;
