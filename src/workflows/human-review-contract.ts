/**
 * Versioned records and strict validators for human review checkpoints.
 *
 * These records reuse the HCO-143 review contract models: `ReviewBrief`,
 * `ReviewComment`, `ReviewTarget`, canonical JSON, and review digests. Review
 * geometry and anchor existence belong to the presentation layer (HCO-124), so
 * this layer validates target shape only.
 */

import {
  BOUNDED_JSON_SCHEMA_MAX_BYTES,
  BOUNDED_JSON_SCHEMA_MAX_DEPTH,
  BOUNDED_JSON_SCHEMA_MAX_NODES,
  boundedJsonDataIssues,
  boundedJsonSchemaIssues,
  isPlainJsonObject,
  type BoundedJsonSchemaDocument,
} from "./bounded-json-schema.js";
import {
  REVIEW_COMMENT_SCHEMA,
  REVIEW_UNANCHORED_COMMENT_SCHEMA,
  parseReviewCheckpointComment,
  parseReviewComment,
  parseReviewUnanchoredComment,
  type ReviewAuthor,
  type ReviewCheckpointComment,
  type ReviewComment,
  type ReviewSuggestion,
  type ReviewUnanchoredComment,
} from "./review-artifact.js";
import {
  createReviewBrief,
  parseReviewBrief,
  type ReviewBrief,
  type ReviewBriefInput,
} from "./review-brief.js";
import {
  REVIEW_DIGEST_PATTERN,
  canonicalReviewJson,
  isReviewPlainRecord,
  parseReviewInteger,
  reviewArray,
  reviewArrayItem,
  reviewFailed,
  reviewField,
  reviewIndexPath,
  reviewJsonDigest,
  reviewOk,
  reviewTextField,
  strictReviewRecord,
  type ReviewIssue,
  type ReviewJsonValue,
  type ReviewParseResult,
} from "./review-canonical.js";

export const HUMAN_REVIEW_CONTRACT_SCHEMA = "pi-workflows.human-review-contract.v1";
export const HUMAN_REVIEW_RESPONSE_SCHEMA = "pi-workflows.human-review-response.v1";
export const HUMAN_REVIEW_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/u;

export type HumanReviewContractDefinition = {
  schema?: typeof HUMAN_REVIEW_CONTRACT_SCHEMA;
  bundleId: string;
  bundleRevision: number;
  artifactIds: string[];
  tourId: string;
  responseSchema: BoundedJsonSchemaDocument;
  responseSchemaDigest?: string;
  brief?: ReviewBriefInput;
};

export type HumanReviewContractRecord = {
  schema: typeof HUMAN_REVIEW_CONTRACT_SCHEMA;
  bundleId: string;
  bundleRevision: number;
  artifactIds: string[];
  tourId: string;
  responseSchema: BoundedJsonSchemaDocument;
  responseSchemaDigest: string;
  brief: ReviewBrief;
};

export type HumanReviewPrompt = {
  title: string;
  subject: unknown;
  summary: string;
  brief?: ReviewBriefInput;
  revision?: number;
  expiresAt?: string;
};

export type HumanReviewResponse = {
  schema: typeof HUMAN_REVIEW_RESPONSE_SCHEMA;
  data: ReviewJsonValue;
  comments?: ReviewCheckpointComment[];
};

export type HumanReviewAuthoringProblem = {
  code: "invalidNodeField" | "removedAuthoringField";
  field: string;
  message: string;
};

export {
  REVIEW_COMMENT_SCHEMA,
  REVIEW_UNANCHORED_COMMENT_SCHEMA,
  parseReviewCheckpointComment,
  parseReviewComment,
  parseReviewUnanchoredComment,
  type ReviewAuthor,
  type ReviewCheckpointComment,
  type ReviewComment,
  type ReviewSuggestion,
  type ReviewUnanchoredComment,
};

export {
  BOUNDED_JSON_SCHEMA_MAX_BYTES,
  BOUNDED_JSON_SCHEMA_MAX_DEPTH,
  BOUNDED_JSON_SCHEMA_MAX_NODES,
};

const REVIEW_CONTRACT_KEYS = [
  "schema",
  "bundleId",
  "bundleRevision",
  "artifactIds",
  "tourId",
  "responseSchema",
  "responseSchemaDigest",
  "brief",
] as const;

const REVIEW_CONTRACT_REMOVED: Readonly<Record<string, string>> = {
  bundle: "use bundleId",
  tour: "use tourId",
  revision: "use bundleRevision",
  artifacts: "use artifactIds",
};

const REVIEW_NODE_KEYS = ["audience", "choices", "review", "request", "onTimeout"] as const;
const REVIEW_NODE_REMOVED: Readonly<Record<string, string>> = {
  deadline: "use onTimeout.afterMs",
  default: "use onTimeout.response",
  defaultResponse: "use onTimeout.response",
};
const PROMPT_KEYS = ["title", "subject", "summary", "brief", "revision", "expiresAt"] as const;
const PROMPT_REMOVED: Readonly<Record<string, string>> = {
  presentation: "use brief",
  blocks: "use brief.blocks",
  deadline: "use onTimeout.afterMs",
  defaultResponse: "use onTimeout.response",
};
const TIMEOUT_KEYS = ["afterMs", "response"] as const;
const TIMEOUT_REMOVED: Readonly<Record<string, string>> = {
  deadline: "use afterMs",
  default: "use response",
  defaultResponse: "use response",
};

function addClosedRecordProblems(
  record: Record<string, unknown>,
  path: string,
  allowed: readonly string[],
  removed: Readonly<Record<string, string>>,
  problems: HumanReviewAuthoringProblem[],
): void {
  for (const key of Object.keys(record)) {
    if (allowed.includes(key)) continue;
    const field = `${path}.${key}`;
    const replacement = removed[key];
    if (replacement !== undefined) {
      problems.push({ code: "removedAuthoringField", field, message: replacement });
    } else {
      problems.push({
        code: "invalidNodeField",
        field,
        message: `is an unknown field; remove it or use a supported field`,
      });
    }
  }
}

function reviewIdProblem(
  value: unknown,
  path: string,
  label: string,
  problems: HumanReviewAuthoringProblem[],
  required = true,
): void {
  if (value === undefined && !required) return;
  if (typeof value !== "string" || !HUMAN_REVIEW_ID_PATTERN.test(value)) {
    problems.push({
      code: "invalidNodeField",
      field: path,
      message: `must be a ${label} identifier`,
    });
  }
}

function reviewRevisionProblem(
  value: unknown,
  path: string,
  problems: HumanReviewAuthoringProblem[],
  required: boolean,
): void {
  if (value === undefined && !required) return;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    problems.push({
      code: "invalidNodeField",
      field: path,
      message: "must be a positive safe integer",
    });
  }
}

function reviewArtifactIdsProblem(
  value: unknown,
  path: string,
  problems: HumanReviewAuthoringProblem[],
): void {
  if (!Array.isArray(value) || value.length === 0) {
    problems.push({
      code: "invalidNodeField",
      field: path,
      message: "must be a non-empty array of artifact identifiers",
    });
    return;
  }
  const seen = new Set<string>();
  for (const [index, item] of value.entries()) {
    const itemPath = `${path}[${index}]`;
    if (typeof item !== "string" || !HUMAN_REVIEW_ID_PATTERN.test(item)) {
      problems.push({
        code: "invalidNodeField",
        field: itemPath,
        message: "must be an artifact identifier",
      });
      continue;
    }
    if (seen.has(item)) {
      problems.push({
        code: "invalidNodeField",
        field: itemPath,
        message: "duplicates an earlier artifact id",
      });
    }
    seen.add(item);
  }
}

function splitSchemaIssue(issue: string, fallbackPath: string): { field: string; message: string } {
  if (issue.includes('["')) return { field: fallbackPath, message: issue };
  const match = /^(\S+)\s+(.*)$/u.exec(issue);
  if (match === null) return { field: fallbackPath, message: issue };
  return { field: match[1] ?? fallbackPath, message: match[2] ?? issue };
}

function reviewSchemaProblem(
  value: unknown,
  path: string,
  problems: HumanReviewAuthoringProblem[],
): void {
  if (value === undefined) {
    problems.push({ code: "invalidNodeField", field: path, message: "is required" });
    return;
  }
  for (const issue of boundedJsonSchemaIssues(value, path)) {
    const split = splitSchemaIssue(issue, path);
    problems.push({ code: "invalidNodeField", field: split.field, message: split.message });
  }
}

function reviewBriefProblem(
  value: unknown,
  path: string,
  problems: HumanReviewAuthoringProblem[],
): void {
  if (value === undefined) return;
  const result = normalizeReviewBriefValue(value, path);
  if (result.ok) return;
  for (const issue of result.issues) {
    problems.push({ code: "invalidNodeField", field: issue.path, message: issue.message });
  }
}

function reviewDigestProblem(
  value: unknown,
  expected: string | undefined,
  path: string,
  problems: HumanReviewAuthoringProblem[],
): void {
  if (value === undefined) return;
  if (typeof value !== "string" || !REVIEW_DIGEST_PATTERN.test(value)) {
    problems.push({
      code: "invalidNodeField",
      field: path,
      message: "must be a lowercase 64-hex digest",
    });
    return;
  }
  if (expected !== undefined && value !== expected) {
    problems.push({
      code: "invalidNodeField",
      field: path,
      message: "does not match the responseSchema digest",
    });
  }
}

function reviewDefinitionProblems(
  value: unknown,
  path: string,
  problems: HumanReviewAuthoringProblem[],
): void {
  if (!isReviewPlainRecord(value)) {
    problems.push({ code: "invalidNodeField", field: path, message: "must be an object" });
    return;
  }
  addClosedRecordProblems(value, path, REVIEW_CONTRACT_KEYS, REVIEW_CONTRACT_REMOVED, problems);
  if (value.schema !== undefined && value.schema !== HUMAN_REVIEW_CONTRACT_SCHEMA) {
    problems.push({
      code: "removedAuthoringField",
      field: `${path}.schema`,
      message: "use responseSchema",
    });
  }
  reviewIdProblem(value.bundleId, `${path}.bundleId`, "bundle", problems);
  reviewRevisionProblem(value.bundleRevision, `${path}.bundleRevision`, problems, true);
  reviewArtifactIdsProblem(value.artifactIds, `${path}.artifactIds`, problems);
  reviewIdProblem(value.tourId, `${path}.tourId`, "tour", problems);
  reviewSchemaProblem(value.responseSchema, `${path}.responseSchema`, problems);
  const expectedDigest =
    isPlainJsonObject(value.responseSchema) &&
    boundedJsonSchemaIssues(value.responseSchema, `${path}.responseSchema`).length === 0
      ? reviewJsonDigest(value.responseSchema)
      : undefined;
  reviewDigestProblem(
    value.responseSchemaDigest,
    expectedDigest,
    `${path}.responseSchemaDigest`,
    problems,
  );
  reviewBriefProblem(value.brief, `${path}.brief`, problems);
}

function timeoutAuthoringProblems(
  value: unknown,
  path: string,
  problems: HumanReviewAuthoringProblem[],
): void {
  if (value === undefined || typeof value === "function") return;
  if (!isReviewPlainRecord(value)) {
    problems.push({
      code: "invalidNodeField",
      field: path,
      message: "must be an object or function",
    });
    return;
  }
  addClosedRecordProblems(value, path, TIMEOUT_KEYS, TIMEOUT_REMOVED, problems);
  if (typeof value.afterMs !== "number" || !Number.isFinite(value.afterMs) || value.afterMs <= 0) {
    problems.push({
      code: "invalidNodeField",
      field: `${path}.afterMs`,
      message: "must be a finite positive number",
    });
  }
  if (value.response === undefined) {
    problems.push({ code: "invalidNodeField", field: `${path}.response`, message: "is required" });
  }
}

/** Authoring problems for a humanReview node contract. */
export function humanReviewNodeAuthoringProblems(
  contract: unknown,
  basePath = "humanReview",
  extraAllowed: readonly string[] = [],
): HumanReviewAuthoringProblem[] {
  const problems: HumanReviewAuthoringProblem[] = [];
  if (!isReviewPlainRecord(contract)) {
    return [{ code: "invalidNodeField", field: basePath, message: "must be an object" }];
  }
  addClosedRecordProblems(
    contract,
    basePath,
    [...REVIEW_NODE_KEYS, ...extraAllowed],
    REVIEW_NODE_REMOVED,
    problems,
  );
  validateReviewAudienceAndRequest(contract, basePath, problems);
  if (!isReviewPlainRecord(contract.choices) || Object.keys(contract.choices).length === 0) {
    problems.push({
      code: "invalidNodeField",
      field: `${basePath}.choices`,
      message: "must be a non-empty choice map",
    });
  }
  reviewDefinitionProblems(contract.review, `${basePath}.review`, problems);
  timeoutAuthoringProblems(contract.onTimeout, `${basePath}.onTimeout`, problems);
  return problems;
}

function validateReviewAudienceAndRequest(
  contract: Record<string, unknown>,
  basePath: string,
  problems: HumanReviewAuthoringProblem[],
): void {
  const audience = contract.audience;
  const validAudience =
    (typeof audience === "string" && /^[A-Za-z_][A-Za-z0-9_-]{0,127}$/u.test(audience)) ||
    typeof audience === "function";
  if (!validAudience) {
    problems.push({
      code: "invalidNodeField",
      field: `${basePath}.audience`,
      message: "must be a non-empty audience string or function",
    });
  }
  if (typeof contract.request !== "function") {
    problems.push({
      code: "invalidNodeField",
      field: `${basePath}.request`,
      message: "must be a function",
    });
  }
}

/** Authoring problems for the full humanReview() definition envelope. */
export function humanReviewDefinitionAuthoringProblems(
  definition: unknown,
  basePath = "humanReview",
): HumanReviewAuthoringProblem[] {
  return humanReviewNodeAuthoringProblems(definition, basePath, ["timeoutMs", "statusDetail"]);
}

function normalizeReviewBriefValue(value: unknown, path: string): ReviewParseResult<ReviewBrief> {
  if (
    isReviewPlainRecord(value) &&
    Object.hasOwn(value, "schema") &&
    value.schema === "pi-workflows.review-brief.v1"
  ) {
    return parseReviewBrief(value, path);
  }
  if (!isReviewPlainRecord(value)) {
    return reviewFailed([{ path, message: "Expected a review brief input object" }]);
  }
  return createReviewBrief(value as ReviewBriefInput);
}

function readReviewIdField(
  record: Record<string, unknown>,
  key: string,
  path: string,
  issues: ReviewIssue[],
): string | undefined {
  const value = reviewField(record, key, path, issues);
  if (typeof value !== "string" || !HUMAN_REVIEW_ID_PATTERN.test(value)) {
    issues.push({ path: `${path}.${key}`, message: "Expected a review identifier" });
    return undefined;
  }
  return value;
}

function parseReviewArtifactIdsField(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): string[] | undefined {
  const items = reviewArray(value, path, issues);
  if (items === undefined) return undefined;
  if (items.length === 0) {
    issues.push({ path, message: "Expected at least one artifact id" });
    return undefined;
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < items.length; index += 1) {
    const itemPath = reviewIndexPath(path, index);
    const item = reviewArrayItem(items, index, path, issues);
    if (typeof item !== "string" || !HUMAN_REVIEW_ID_PATTERN.test(item)) {
      issues.push({ path: itemPath, message: "Expected a review identifier" });
      continue;
    }
    if (seen.has(item)) {
      issues.push({ path: itemPath, message: "Duplicate artifact id" });
      continue;
    }
    seen.add(item);
    ids.push(item);
  }
  return ids;
}

function parseReviewResponseSchemaField(
  record: Record<string, unknown>,
  path: string,
  issues: ReviewIssue[],
): BoundedJsonSchemaDocument | undefined {
  const value = reviewField(record, "responseSchema", path, issues);
  const schemaPath = `${path}.responseSchema`;
  const schemaIssues = boundedJsonSchemaIssues(value, schemaPath);
  for (const issue of schemaIssues) {
    const split = splitSchemaIssue(issue, schemaPath);
    issues.push({ path: split.field, message: split.message });
  }
  if (schemaIssues.length > 0 || !isPlainJsonObject(value)) return undefined;
  return JSON.parse(canonicalReviewJson(value)) as BoundedJsonSchemaDocument;
}

function parseReviewResponseDigestField(
  record: Record<string, unknown>,
  path: string,
  issues: ReviewIssue[],
): void {
  const digest = reviewField(record, "responseSchemaDigest", path, issues);
  if (typeof digest !== "string" || !REVIEW_DIGEST_PATTERN.test(digest)) {
    issues.push({
      path: `${path}.responseSchemaDigest`,
      message: "Expected a lowercase 64-hex digest",
    });
    return;
  }
  const schema = record.responseSchema;
  if (!isPlainJsonObject(schema)) return;
  const expected = reviewJsonDigest(schema);
  if (digest !== expected) {
    issues.push({
      path: `${path}.responseSchemaDigest`,
      message: `Response schema digest does not match its schema; expected ${expected}`,
    });
  }
}

/**
 * Build the normalized persisted review contract record from an authored
 * definition and the prompt's review brief.
 */
export function createHumanReviewContractRecord(input: {
  definition: HumanReviewContractDefinition;
  brief: ReviewBriefInput | ReviewBrief;
}): ReviewParseResult<HumanReviewContractRecord> {
  const problems: HumanReviewAuthoringProblem[] = [];
  reviewDefinitionProblems(input.definition, "review", problems);
  const issues: ReviewIssue[] = problems.map((problem) => ({
    path: problem.field,
    message: problem.message,
  }));
  const brief = normalizeReviewBriefValue(input.brief, "review.brief");
  if (!brief.ok) issues.push(...brief.issues);
  if (issues.length > 0 || !brief.ok || !isPlainJsonObject(input.definition.responseSchema)) {
    if (issues.length === 0) {
      issues.push({ path: "review.responseSchema", message: "Expected a plain schema object" });
    }
    return reviewFailed(issues);
  }
  const schema = JSON.parse(
    canonicalReviewJson(input.definition.responseSchema),
  ) as BoundedJsonSchemaDocument;
  return reviewOk({
    schema: HUMAN_REVIEW_CONTRACT_SCHEMA,
    bundleId: input.definition.bundleId,
    bundleRevision: input.definition.bundleRevision,
    artifactIds: [...input.definition.artifactIds],
    tourId: input.definition.tourId,
    responseSchema: schema,
    responseSchemaDigest: reviewJsonDigest(schema),
    brief: brief.value,
  });
}

/** Validate a persisted review contract record and recompute its schema digest. */
export function parseHumanReviewContractRecord(
  value: unknown,
  path = "review",
): ReviewParseResult<HumanReviewContractRecord> {
  const issues: ReviewIssue[] = [];
  const record = strictReviewRecord(
    value,
    path,
    [
      "schema",
      "bundleId",
      "bundleRevision",
      "artifactIds",
      "tourId",
      "responseSchema",
      "responseSchemaDigest",
      "brief",
    ],
    [],
    issues,
  );
  if (record === undefined) return reviewFailed(issues);
  if (record.schema !== HUMAN_REVIEW_CONTRACT_SCHEMA) {
    issues.push({
      path: `${path}.schema`,
      message: `Expected schema ${HUMAN_REVIEW_CONTRACT_SCHEMA}`,
    });
  }
  const bundleId = readReviewIdField(record, "bundleId", path, issues);
  const tourId = readReviewIdField(record, "tourId", path, issues);
  const revision = parseReviewInteger(
    reviewField(record, "bundleRevision", path, issues),
    `${path}.bundleRevision`,
    issues,
    { min: 1 },
  );
  const artifactIds = parseReviewArtifactIdsField(
    reviewField(record, "artifactIds", path, issues),
    `${path}.artifactIds`,
    issues,
  );
  const schema = parseReviewResponseSchemaField(record, path, issues);
  parseReviewResponseDigestField(record, path, issues);
  const briefValue = reviewField(record, "brief", path, issues);
  const brief = parseReviewBrief(briefValue, `${path}.brief`);
  if (!brief.ok) issues.push(...brief.issues);
  const uniqueIssues = dedupeReviewIssues(issues);
  if (
    uniqueIssues.length > 0 ||
    bundleId === undefined ||
    tourId === undefined ||
    revision === undefined ||
    artifactIds === undefined ||
    schema === undefined ||
    !brief.ok ||
    typeof record.responseSchemaDigest !== "string"
  ) {
    return reviewFailed(uniqueIssues);
  }
  return reviewOk({
    schema: HUMAN_REVIEW_CONTRACT_SCHEMA,
    bundleId,
    bundleRevision: revision,
    artifactIds,
    tourId,
    responseSchema: schema,
    responseSchemaDigest: record.responseSchemaDigest,
    brief: brief.value,
  });
}

function dedupeReviewIssues(issues: readonly ReviewIssue[]): ReviewIssue[] {
  const seen = new Set<string>();
  const result: ReviewIssue[] = [];
  for (const issue of issues) {
    const key = `${issue.path}\u0000${issue.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(issue);
  }
  return result;
}

export type ParsedHumanReviewPrompt = {
  title: string;
  subject: unknown;
  summary: string;
  brief?: unknown;
  revision?: number;
  expiresAt?: string;
};

/** Validate a review prompt returned by a workflow request callback. */
export function parseHumanReviewPrompt(
  value: unknown,
  path = "request",
): ReviewParseResult<ParsedHumanReviewPrompt> {
  const issues: ReviewIssue[] = [];
  const record = reviewPromptRecord(value, path, issues);
  if (record === undefined) return reviewFailed(issues);
  const title = reviewTextField(record, "title", path, issues);
  const summary = reviewTextField(record, "summary", path, issues);
  const revision = parseOptionalPromptRevision(record, path, issues);
  const expiresAt = parseOptionalPromptExpiry(record, path, issues);
  const subject = reviewField(record, "subject", path, issues);
  const brief = Object.hasOwn(record, "brief")
    ? reviewField(record, "brief", path, issues)
    : undefined;
  if (title === undefined || summary === undefined || issues.length > 0) {
    return reviewFailed(issues);
  }
  return reviewOk({
    title,
    subject,
    summary,
    ...(brief === undefined ? {} : { brief }),
    ...(revision === undefined ? {} : { revision }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
  });
}

function reviewPromptRecord(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): Record<string, unknown> | undefined {
  if (!isReviewPlainRecord(value)) {
    issues.push({ path, message: "Expected a plain request object" });
    return undefined;
  }
  for (const key of Object.keys(value)) {
    if (PROMPT_KEYS.includes(key as (typeof PROMPT_KEYS)[number])) continue;
    const replacement = PROMPT_REMOVED[key];
    issues.push({
      path: `${path}.${key}`,
      message: replacement === undefined ? "Unknown field" : `Unknown field; ${replacement}`,
    });
  }
  for (const key of ["title", "subject", "summary"] as const) {
    if (!Object.hasOwn(value, key) || value[key] === undefined) {
      issues.push({ path: `${path}.${key}`, message: "Missing required field" });
    }
  }
  return value;
}

function parseOptionalPromptRevision(
  record: Record<string, unknown>,
  path: string,
  issues: ReviewIssue[],
): number | undefined {
  if (record.revision === undefined) return undefined;
  return parseReviewInteger(record.revision, `${path}.revision`, issues, { min: 1 });
}

function parseOptionalPromptExpiry(
  record: Record<string, unknown>,
  path: string,
  issues: ReviewIssue[],
): string | undefined {
  if (record.expiresAt === undefined) return undefined;
  if (typeof record.expiresAt !== "string") {
    issues.push({ path: `${path}.expiresAt`, message: "Expected an ISO timestamp string" });
    return undefined;
  }
  return record.expiresAt;
}

function dataIssueSeparator(issue: string): number {
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < issue.length - 1; index += 1) {
    const char = issue[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') {
      quoted = true;
    } else if (char === "[" || char === "{" || char === "(") {
      depth += 1;
    } else if (char === "]" || char === "}" || char === ")") {
      depth = Math.max(0, depth - 1);
    } else if (char === ":" && issue[index + 1] === " " && depth === 0) {
      return index;
    }
  }
  return -1;
}

function dataIssueToReviewIssue(issue: string, fallbackPath: string): ReviewIssue {
  const separator = dataIssueSeparator(issue);
  if (separator === -1) return { path: fallbackPath, message: issue };
  return { path: issue.slice(0, separator), message: issue.slice(separator + 2) };
}

function parseReviewResponseComments(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): ReviewCheckpointComment[] | undefined {
  const items = reviewArray(value, path, issues);
  if (items === undefined) return undefined;
  const comments: ReviewCheckpointComment[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const itemPath = reviewIndexPath(path, index);
    const item = reviewArrayItem(items, index, path, issues);
    const parsed = parseReviewCheckpointComment(item, itemPath);
    if (!parsed.ok) {
      issues.push(...parsed.issues);
      continue;
    }
    comments.push(parsed.value);
  }
  return comments;
}

/** Validate a typed review response envelope against its declared schema. */
export function parseHumanReviewResponse(
  value: unknown,
  responseSchema: BoundedJsonSchemaDocument,
  path = "review",
): ReviewParseResult<HumanReviewResponse> {
  const issues: ReviewIssue[] = [];
  if (!isReviewPlainRecord(value)) {
    return reviewFailed([{ path, message: "Expected a plain object" }]);
  }
  const record = strictReviewRecord(value, path, ["schema", "data"], ["comments"], issues);
  if (record === undefined) return reviewFailed(issues);
  if (record.schema !== HUMAN_REVIEW_RESPONSE_SCHEMA) {
    issues.push({
      path: `${path}.schema`,
      message: `Expected schema ${HUMAN_REVIEW_RESPONSE_SCHEMA}`,
    });
  }
  const data = reviewField(record, "data", path, issues);
  const dataIssues = boundedJsonDataIssues(responseSchema, data, `${path}.data`);
  for (const issue of dataIssues) issues.push(dataIssueToReviewIssue(issue, `${path}.data`));
  const hasComments = Object.hasOwn(record, "comments");
  const comments =
    hasComments && record.comments !== undefined
      ? parseReviewResponseComments(record.comments, `${path}.comments`, issues)
      : undefined;
  if (issues.length > 0 || dataIssues.length > 0) return reviewFailed(issues);
  return reviewOk({
    schema: HUMAN_REVIEW_RESPONSE_SCHEMA,
    data: data as ReviewJsonValue,
    ...(comments === undefined ? {} : { comments }),
  });
}
