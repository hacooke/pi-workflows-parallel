import {
  REVIEW_BLOCK_ID_PATTERN,
  REVIEW_DIGEST_PATTERN,
  hasReviewField,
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
  | { kind: "section"; path: string; heading: string }
  | {
      kind: "figure";
      blockId: string;
      presentationDigest?: string;
      briefRevision?: number;
    };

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
  if (!isReviewTargetKind(kind)) {
    issues.push({ path: `${path}.kind`, message: "Unknown review target kind" });
    return undefined;
  }
  const fields = targetFieldsForKind(kind);
  const record = strictReviewRecord(value, path, fields.required, fields.optional, issues);
  if (record === undefined) return undefined;
  return parseTargetKind(kind, record, path, lineCount, issues);
}

function isReviewTargetKind(value: unknown): value is ReviewTarget["kind"] {
  return (
    value === "file" ||
    value === "hunk" ||
    value === "line" ||
    value === "range" ||
    value === "section" ||
    value === "figure"
  );
}

type ReviewTargetFieldSpec = { required: string[]; optional: string[] };

function targetFieldsForKind(kind: ReviewTarget["kind"]): ReviewTargetFieldSpec {
  if (kind === "file") return { required: ["kind", "path"], optional: [] };
  if (kind === "hunk") return { required: ["kind", "path", "hunkId"], optional: [] };
  if (kind === "line") return { required: ["kind", "path", "line"], optional: [] };
  if (kind === "range") {
    return { required: ["kind", "path", "startLine", "endLine"], optional: [] };
  }
  if (kind === "section") return { required: ["kind", "path", "heading"], optional: [] };
  return {
    required: ["kind", "blockId"],
    optional: ["presentationDigest", "briefRevision"],
  };
}

function parseTargetKind(
  kind: ReviewTarget["kind"],
  record: Record<string, unknown>,
  path: string,
  lineCount: number | undefined,
  issues: ReviewIssue[],
): ReviewTarget | undefined {
  if (kind === "figure") return parseFigureTarget(record, path, issues);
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

function parseFigureTarget(
  record: Record<string, unknown>,
  path: string,
  issues: ReviewIssue[],
): ReviewTarget | undefined {
  const blockId = normalizeReviewText(
    reviewField(record, "blockId", path, issues),
    `${path}.blockId`,
    issues,
  );
  if (blockId === undefined) return undefined;
  if (!REVIEW_BLOCK_ID_PATTERN.test(blockId)) {
    issues.push({ path: `${path}.blockId`, message: "Invalid figure block id" });
    return undefined;
  }
  const presentationDigest = parseFigurePresentationDigest(record, path, issues);
  const briefRevision = parseFigureBriefRevision(record, path, issues);
  if (issues.length > 0) return undefined;
  return {
    kind: "figure",
    blockId,
    ...(presentationDigest === undefined ? {} : { presentationDigest }),
    ...(briefRevision === undefined ? {} : { briefRevision }),
  };
}

function parseFigurePresentationDigest(
  record: Record<string, unknown>,
  path: string,
  issues: ReviewIssue[],
): string | undefined {
  if (!hasReviewField(record, "presentationDigest", path, issues)) return undefined;
  const value = reviewField(record, "presentationDigest", path, issues);
  if (typeof value !== "string" || !REVIEW_DIGEST_PATTERN.test(value)) {
    issues.push({
      path: `${path}.presentationDigest`,
      message: "Expected a lowercase 64-hex presentation digest",
    });
    return undefined;
  }
  return value;
}

function parseFigureBriefRevision(
  record: Record<string, unknown>,
  path: string,
  issues: ReviewIssue[],
): number | undefined {
  if (!hasReviewField(record, "briefRevision", path, issues)) return undefined;
  return parseReviewInteger(
    reviewField(record, "briefRevision", path, issues),
    `${path}.briefRevision`,
    issues,
    { min: 1 },
  );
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
