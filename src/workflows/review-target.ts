import {
  REVIEW_DIGEST_PATTERN,
  isReviewPlainRecord,
  normalizeReviewText,
  parseReviewInteger,
  reviewFailed,
  reviewField,
  reviewOk,
  strictReviewRecord,
  type ReviewIssue,
  type ReviewParseResult,
} from "./review-canonical.js";

export type ReviewTarget =
  | { kind: "file"; path: string }
  | { kind: "hunk"; path: string; hunkId: string }
  | { kind: "line"; path: string; line: number }
  | { kind: "range"; path: string; startLine: number; endLine: number }
  | { kind: "section"; path: string; heading: string };

export type ReviewTargetOptions = { lineCount?: number };

/** Validate and normalize a review target; line bounds use an optional line count. */
export function normalizeReviewTarget(
  value: unknown,
  options: ReviewTargetOptions = {},
): ReviewParseResult<ReviewTarget> {
  return normalizeReviewTargetAt(value, "target", options);
}

/** Validate a nested target at a caller-owned field path. */
export function normalizeReviewTargetAt(
  value: unknown,
  path: string,
  options: ReviewTargetOptions = {},
): ReviewParseResult<ReviewTarget> {
  const issues: ReviewIssue[] = [];
  const lineCount = parseTargetLineCount(options, issues);
  const target = validateReviewTarget(value, path, lineCount, issues);
  if (target === undefined || issues.length > 0) {
    return reviewFailed(issues);
  }
  return reviewOk(target);
}

function parseTargetLineCount(
  options: ReviewTargetOptions,
  issues: ReviewIssue[],
): number | undefined {
  if (options.lineCount === undefined) return undefined;
  return parseReviewInteger(options.lineCount, "lineCount", issues, { min: 0 });
}

function validateReviewTarget(
  value: unknown,
  path: string,
  lineCount: number | undefined,
  issues: ReviewIssue[],
): ReviewTarget | undefined {
  if (!isReviewPlainRecord(value)) {
    issues.push({ path, message: "Expected a plain object" });
    return undefined;
  }
  const kind = reviewField(value, "kind", path, issues);
  if (
    kind !== "file" &&
    kind !== "hunk" &&
    kind !== "line" &&
    kind !== "range" &&
    kind !== "section"
  ) {
    issues.push({ path: `${path}.kind`, message: "Unknown review target kind" });
    return undefined;
  }
  const fields = targetFieldsForKind(kind);
  const record = strictReviewRecord(value, path, fields, [], issues);
  if (record === undefined) return undefined;
  return parseTargetKind(kind, record, path, lineCount, issues);
}

function targetFieldsForKind(kind: ReviewTarget["kind"]): string[] {
  if (kind === "file") return ["kind", "path"];
  if (kind === "hunk") return ["kind", "path", "hunkId"];
  if (kind === "line") return ["kind", "path", "line"];
  if (kind === "range") return ["kind", "path", "startLine", "endLine"];
  return ["kind", "path", "heading"];
}

function parseTargetKind(
  kind: ReviewTarget["kind"],
  record: Record<string, unknown>,
  path: string,
  lineCount: number | undefined,
  issues: ReviewIssue[],
): ReviewTarget | undefined {
  const filePath = normalizeReviewText(
    reviewField(record, "path", path, issues),
    `${path}.path`,
    issues,
  );
  if (filePath === undefined) return undefined;
  if (kind === "file") return { kind, path: filePath };
  if (kind === "hunk") return parseHunkTarget(record, path, filePath, issues);
  if (kind === "line") return parseLineTarget(record, path, filePath, lineCount, issues);
  if (kind === "range") return parseRangeTarget(record, path, filePath, lineCount, issues);
  return parseSectionTarget(record, path, filePath, issues);
}

function parseHunkTarget(
  record: Record<string, unknown>,
  path: string,
  filePath: string,
  issues: ReviewIssue[],
): ReviewTarget | undefined {
  const hunkId = reviewField(record, "hunkId", path, issues);
  if (typeof hunkId !== "string" || !REVIEW_DIGEST_PATTERN.test(hunkId)) {
    issues.push({ path: `${path}.hunkId`, message: "Expected a lowercase 64-hex hunk id" });
    return undefined;
  }
  return { kind: "hunk", path: filePath, hunkId };
}

function parseLineTarget(
  record: Record<string, unknown>,
  path: string,
  filePath: string,
  lineCount: number | undefined,
  issues: ReviewIssue[],
): ReviewTarget | undefined {
  const line = parseTargetLineNumber(
    reviewField(record, "line", path, issues),
    `${path}.line`,
    issues,
  );
  if (line === undefined) return undefined;
  if (!lineWithinBounds(line, lineCount, `${path}.line`, issues)) return undefined;
  return { kind: "line", path: filePath, line };
}

function parseRangeTarget(
  record: Record<string, unknown>,
  path: string,
  filePath: string,
  lineCount: number | undefined,
  issues: ReviewIssue[],
): ReviewTarget | undefined {
  const rawStart = reviewField(record, "startLine", path, issues);
  const rawEnd = reviewField(record, "endLine", path, issues);
  const start = parseTargetLineNumber(rawStart, `${path}.startLine`, issues);
  const end = parseTargetLineNumber(rawEnd, `${path}.endLine`, issues);
  if (start === undefined || end === undefined) return undefined;
  const low = Math.min(start, end);
  const high = Math.max(start, end);
  const startInBounds = lineWithinBounds(low, lineCount, `${path}.startLine`, issues);
  const endInBounds = lineWithinBounds(high, lineCount, `${path}.endLine`, issues);
  if (!startInBounds || !endInBounds) return undefined;
  if (low === high) return { kind: "line", path: filePath, line: low };
  return { kind: "range", path: filePath, startLine: low, endLine: high };
}

function parseSectionTarget(
  record: Record<string, unknown>,
  path: string,
  filePath: string,
  issues: ReviewIssue[],
): ReviewTarget | undefined {
  const heading = normalizeReviewText(
    reviewField(record, "heading", path, issues),
    `${path}.heading`,
    issues,
  );
  if (heading === undefined) return undefined;
  return { kind: "section", path: filePath, heading };
}

function parseTargetLineNumber(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): number | undefined {
  return parseReviewInteger(value, path, issues, { min: 1 });
}

function lineWithinBounds(
  line: number,
  lineCount: number | undefined,
  path: string,
  issues: ReviewIssue[],
): boolean {
  if (lineCount === undefined || line <= lineCount) return true;
  issues.push({ path, message: `Line ${line} exceeds declared line count ${lineCount}` });
  return false;
}
