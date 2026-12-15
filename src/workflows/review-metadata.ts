import {
  REVIEW_TEST_STATUSES,
  isReviewDiffLineKind,
  isReviewTestStatus,
  type ReviewDiffLineKind,
  type ReviewTestStatus,
} from "../state/review.js";
import { parseReviewDigestValue } from "./review-artifact.js";
import {
  assertReviewValid,
  hasReviewField,
  isReviewPlainRecord,
  normalizeReviewText,
  reviewArray,
  reviewArrayItem,
  reviewFailed,
  reviewField,
  reviewIndexPath,
  reviewIntegerField,
  reviewJsonDigest,
  reviewOk,
  reviewTextField,
  strictReviewRecord,
  type ReviewIssue,
  type ReviewParseResult,
} from "./review-canonical.js";

export const REVIEW_DIFF_METADATA_SCHEMA = "pi-workflows.review-diff-metadata.v1";
export const REVIEW_DIFF_HUNK_ID_SCHEMA = "pi-workflows.review-diff-hunk-id.v1";
export const REVIEW_TEST_REPORT_SCHEMA = "pi-workflows.review-test-report.v1";

export type ReviewDiffLine = { kind: ReviewDiffLineKind; text: string };

export type ReviewDiffHunkIdentity = {
  filePath: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: ReviewDiffLine[];
};

export type ReviewDiffHunk = ReviewDiffHunkIdentity & { id: string };

export type ReviewDiffFile = {
  path: string;
  addedLines: number;
  removedLines: number;
  lineCount: number;
  hunkIds: string[];
};

export type ReviewDiffMetadata = {
  schema: typeof REVIEW_DIFF_METADATA_SCHEMA;
  files: ReviewDiffFile[];
  hunks: ReviewDiffHunk[];
};

export type ReviewTestEntry = {
  name: string;
  status: ReviewTestStatus;
  durationMs?: number;
  message?: string;
};

export type ReviewTestReport = {
  schema: typeof REVIEW_TEST_REPORT_SCHEMA;
  pass: number;
  fail: number;
  skipped: number;
  tests: ReviewTestEntry[];
};

function hunkIdInput(identity: ReviewDiffHunkIdentity): Record<string, unknown> {
  return {
    schema: REVIEW_DIFF_HUNK_ID_SCHEMA,
    filePath: identity.filePath,
    oldStart: identity.oldStart,
    oldLines: identity.oldLines,
    newStart: identity.newStart,
    newLines: identity.newLines,
    lines: identity.lines,
  };
}

function parseDiffLineAt(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): ReviewDiffLine | undefined {
  const record = strictReviewRecord(value, path, ["kind", "text"], [], issues);
  if (record === undefined) return undefined;
  const kindValue = reviewField(record, "kind", path, issues);
  const kind = isReviewDiffLineKind(kindValue) ? kindValue : undefined;
  if (kind === undefined) {
    issues.push({ path: `${path}.kind`, message: "Unknown diff line kind" });
  }
  const text = normalizeReviewText(
    reviewField(record, "text", path, issues),
    `${path}.text`,
    issues,
    { allowEmpty: true, allowTabs: true },
  );
  if (kind === undefined || text === undefined) return undefined;
  return { kind, text };
}

function parseDiffLinesAt(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): ReviewDiffLine[] | undefined {
  const items = reviewArray(value, path, issues);
  if (items === undefined) return undefined;
  const lines: ReviewDiffLine[] = [];
  let failed = false;
  for (let index = 0; index < items.length; index += 1) {
    const linePath = reviewIndexPath(path, index);
    const item = reviewArrayItem(items, index, path, issues);
    const line = parseDiffLineAt(item, linePath, issues);
    if (line === undefined) {
      failed = true;
      continue;
    }
    lines.push(line);
  }
  return failed ? undefined : lines;
}

function normalizeHunkIdentity(
  record: Record<string, unknown>,
  path: string,
  issues: ReviewIssue[],
): ReviewDiffHunkIdentity | undefined {
  const filePath = reviewTextField(record, "filePath", path, issues);
  const oldStart = reviewIntegerField(record, "oldStart", path, issues, { min: 0 });
  const oldLines = reviewIntegerField(record, "oldLines", path, issues, { min: 0 });
  const newStart = reviewIntegerField(record, "newStart", path, issues, { min: 0 });
  const newLines = reviewIntegerField(record, "newLines", path, issues, { min: 0 });
  const lines = parseDiffLinesAt(
    reviewField(record, "lines", path, issues),
    `${path}.lines`,
    issues,
  );
  if (
    filePath === undefined ||
    oldStart === undefined ||
    oldLines === undefined ||
    newStart === undefined ||
    newLines === undefined ||
    lines === undefined
  ) {
    return undefined;
  }
  return { filePath, oldStart, oldLines, newStart, newLines, lines };
}

/** Deterministic hunk identifier derived from normalized hunk content. */
export function deriveReviewDiffHunkId(hunk: ReviewDiffHunkIdentity): string {
  if (!isReviewPlainRecord(hunk)) {
    return assertReviewValid<never>(
      reviewFailed([{ path: "hunk", message: "Expected a plain object" }]),
    );
  }
  const issues: ReviewIssue[] = [];
  const record = strictReviewRecord(
    hunk,
    "hunk",
    ["filePath", "oldStart", "oldLines", "newStart", "newLines", "lines"],
    [],
    issues,
  );
  if (record === undefined) return assertReviewValid<never>(reviewFailed(issues));
  const identity = normalizeHunkIdentity(record, "hunk", issues);
  if (identity === undefined || issues.length > 0) {
    return assertReviewValid<never>(reviewFailed(issues));
  }
  return reviewJsonDigest(hunkIdInput(identity));
}

function parseDiffHunkAt(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): ReviewDiffHunk | undefined {
  const record = strictReviewRecord(
    value,
    path,
    ["id", "filePath", "oldStart", "oldLines", "newStart", "newLines", "lines"],
    [],
    issues,
  );
  if (record === undefined) return undefined;
  const id = parseReviewDigestValue(reviewField(record, "id", path, issues), `${path}.id`, issues);
  const identity = normalizeHunkIdentity(record, path, issues);
  if (id === undefined || identity === undefined) return undefined;
  const expected = reviewJsonDigest(hunkIdInput(identity));
  if (expected !== id) {
    issues.push({
      path: `${path}.id`,
      message: `Hunk id does not match its content; expected ${expected}`,
    });
    return undefined;
  }
  return { id, ...identity };
}

function parseDiffFileAt(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): ReviewDiffFile | undefined {
  const record = strictReviewRecord(
    value,
    path,
    ["path", "addedLines", "removedLines", "lineCount", "hunkIds"],
    [],
    issues,
  );
  if (record === undefined) return undefined;
  const filePath = reviewTextField(record, "path", path, issues);
  const addedLines = reviewIntegerField(record, "addedLines", path, issues, { min: 0 });
  const removedLines = reviewIntegerField(record, "removedLines", path, issues, { min: 0 });
  const lineCount = reviewIntegerField(record, "lineCount", path, issues, { min: 0 });
  const hunkIds = parseFileHunkIds(
    reviewField(record, "hunkIds", path, issues),
    `${path}.hunkIds`,
    issues,
  );
  if (
    filePath === undefined ||
    addedLines === undefined ||
    removedLines === undefined ||
    lineCount === undefined ||
    hunkIds === undefined
  ) {
    return undefined;
  }
  return { path: filePath, addedLines, removedLines, lineCount, hunkIds };
}

function parseFileHunkIds(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): string[] | undefined {
  const items = reviewArray(value, path, issues);
  if (items === undefined) return undefined;
  const ids: string[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < items.length; index += 1) {
    const itemPath = reviewIndexPath(path, index);
    const item = reviewArrayItem(items, index, path, issues);
    const id = parseReviewDigestValue(item, itemPath, issues);
    if (id === undefined) continue;
    if (seen.has(id)) {
      issues.push({ path: itemPath, message: "Duplicate hunk id reference" });
    }
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/** Validate diff artifact metadata and recompute every deterministic hunk id. */
export function parseReviewDiffMetadata(
  value: unknown,
  path = "diff",
): ReviewParseResult<ReviewDiffMetadata> {
  const issues: ReviewIssue[] = [];
  const record = strictReviewRecord(value, path, ["schema", "files", "hunks"], [], issues);
  if (record === undefined) return reviewFailed(issues);
  const schema = reviewField(record, "schema", path, issues);
  if (schema !== REVIEW_DIFF_METADATA_SCHEMA) {
    issues.push({
      path: `${path}.schema`,
      message: `Expected schema ${REVIEW_DIFF_METADATA_SCHEMA}`,
    });
  }
  const files = parseDiffFiles(record, path, issues);
  const hunks = parseDiffHunks(record, path, issues);
  if (files === undefined || hunks === undefined) return reviewFailed(issues);
  validateDiffReferences(files, hunks, path, issues);
  if (issues.length > 0) return reviewFailed(issues);
  return reviewOk({
    schema: REVIEW_DIFF_METADATA_SCHEMA,
    files,
    hunks: hunks.map((entry) => entry.item),
  });
}

type PathItem<T> = { item: T; path: string };

function parseDiffFiles(
  record: Record<string, unknown>,
  path: string,
  issues: ReviewIssue[],
): ReviewDiffFile[] | undefined {
  const raw = reviewField(record, "files", path, issues);
  const items = reviewArray(raw, `${path}.files`, issues);
  if (items === undefined) return undefined;
  const files: ReviewDiffFile[] = [];
  for (let index = 0; index < items.length; index += 1) {
    const itemPath = reviewIndexPath(`${path}.files`, index);
    const item = reviewArrayItem(items, index, `${path}.files`, issues);
    const file = parseDiffFileAt(item, itemPath, issues);
    if (file !== undefined) files.push(file);
  }
  rejectDuplicateDiffFiles(files, path, issues);
  return files;
}

function rejectDuplicateDiffFiles(
  files: readonly ReviewDiffFile[],
  path: string,
  issues: ReviewIssue[],
): void {
  const seen = new Set<string>();
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index] as ReviewDiffFile;
    if (seen.has(file.path)) {
      issues.push({
        path: `${path}.files[${index}].path`,
        message: "Duplicate diff file path",
      });
    }
    seen.add(file.path);
  }
}

function parseDiffHunks(
  record: Record<string, unknown>,
  path: string,
  issues: ReviewIssue[],
): PathItem<ReviewDiffHunk>[] | undefined {
  const raw = reviewField(record, "hunks", path, issues);
  const items = reviewArray(raw, `${path}.hunks`, issues);
  if (items === undefined) return undefined;
  const hunks: PathItem<ReviewDiffHunk>[] = [];
  const seen = new Set<string>();
  for (let index = 0; index < items.length; index += 1) {
    const itemPath = reviewIndexPath(`${path}.hunks`, index);
    const item = reviewArrayItem(items, index, `${path}.hunks`, issues);
    const hunk = parseDiffHunkAt(item, itemPath, issues);
    if (hunk === undefined) continue;
    if (seen.has(hunk.id)) {
      issues.push({ path: `${itemPath}.id`, message: "Duplicate diff hunk id" });
    }
    seen.add(hunk.id);
    hunks.push({ item: hunk, path: itemPath });
  }
  return hunks;
}

function validateDiffReferences(
  files: readonly ReviewDiffFile[],
  hunks: readonly PathItem<ReviewDiffHunk>[],
  path: string,
  issues: ReviewIssue[],
): void {
  const filesByPath = new Map(files.map((file) => [file.path, file]));
  const hunksById = new Map(hunks.map((entry) => [entry.item.id, entry]));
  validateFileHunkReferences(files, hunksById, path, issues);
  validateHunkFileReferences(hunks, filesByPath, issues);
  validateDiffLineCounts(files, hunks, path, issues);
}

function validateFileHunkReferences(
  files: readonly ReviewDiffFile[],
  hunksById: ReadonlyMap<string, PathItem<ReviewDiffHunk>>,
  path: string,
  issues: ReviewIssue[],
): void {
  for (let fileIndex = 0; fileIndex < files.length; fileIndex += 1) {
    const file = files[fileIndex] as ReviewDiffFile;
    for (let refIndex = 0; refIndex < file.hunkIds.length; refIndex += 1) {
      const hunkId = file.hunkIds[refIndex] as string;
      const entry = hunksById.get(hunkId);
      const refPath = `${path}.files[${fileIndex}].hunkIds[${refIndex}]`;
      if (entry === undefined) {
        issues.push({ path: refPath, message: "Unknown diff hunk id" });
        continue;
      }
      if (entry.item.filePath !== file.path) {
        issues.push({ path: refPath, message: "Hunk id belongs to a different file path" });
      }
    }
  }
}

function validateHunkFileReferences(
  hunks: readonly PathItem<ReviewDiffHunk>[],
  filesByPath: ReadonlyMap<string, ReviewDiffFile>,
  issues: ReviewIssue[],
): void {
  for (const entry of hunks) {
    const file = filesByPath.get(entry.item.filePath);
    if (file === undefined) {
      issues.push({
        path: `${entry.path}.filePath`,
        message: "Hunk file path has no diff file metadata",
      });
      continue;
    }
    if (!file.hunkIds.includes(entry.item.id)) {
      issues.push({
        path: `${entry.path}.id`,
        message: "Hunk id is not referenced by its file metadata",
      });
    }
  }
}

function validateDiffLineCounts(
  files: readonly ReviewDiffFile[],
  hunks: readonly PathItem<ReviewDiffHunk>[],
  path: string,
  issues: ReviewIssue[],
): void {
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index] as ReviewDiffFile;
    const tallies = tallyDiffLines(file.path, hunks);
    if (tallies.added !== file.addedLines) {
      issues.push({
        path: `${path}.files[${index}].addedLines`,
        message: `Added line count ${file.addedLines} does not match hunks tally ${tallies.added}`,
      });
    }
    if (tallies.removed !== file.removedLines) {
      issues.push({
        path: `${path}.files[${index}].removedLines`,
        message: `Removed line count ${file.removedLines} does not match hunks tally ${tallies.removed}`,
      });
    }
  }
}

function tallyDiffLines(
  filePath: string,
  hunks: readonly PathItem<ReviewDiffHunk>[],
): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const entry of hunks) {
    if (entry.item.filePath !== filePath) continue;
    for (const line of entry.item.lines) {
      if (line.kind === "add") added += 1;
      if (line.kind === "remove") removed += 1;
    }
  }
  return { added, removed };
}

function parseTestDuration(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    issues.push({ path, message: "Expected a non-negative finite duration" });
    return undefined;
  }
  return value;
}

function parseTestEntryAt(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): ReviewTestEntry | undefined {
  const startIssueCount = issues.length;
  const record = strictReviewRecord(
    value,
    path,
    ["name", "status"],
    ["durationMs", "message"],
    issues,
  );
  if (record === undefined) return undefined;
  const name = normalizeReviewText(
    reviewField(record, "name", path, issues),
    `${path}.name`,
    issues,
    { allowTabs: true },
  );
  const statusValue = reviewField(record, "status", path, issues);
  const status = isReviewTestStatus(statusValue) ? statusValue : undefined;
  if (status === undefined) {
    issues.push({ path: `${path}.status`, message: "Unknown test status" });
  }
  let durationMs: number | undefined;
  if (hasReviewField(record, "durationMs", path, issues)) {
    durationMs = parseTestDuration(
      reviewField(record, "durationMs", path, issues),
      `${path}.durationMs`,
      issues,
    );
  }
  let message: string | undefined;
  if (hasReviewField(record, "message", path, issues)) {
    message = normalizeReviewText(
      reviewField(record, "message", path, issues),
      `${path}.message`,
      issues,
      { allowEmpty: true, multiline: true },
    );
  }
  if (name === undefined || status === undefined) return undefined;
  if (issues.length > startIssueCount) return undefined;
  return {
    name,
    status,
    ...(durationMs === undefined ? {} : { durationMs }),
    ...(message === undefined ? {} : { message }),
  };
}

/** Validate test-report counts and entries without truncating text or lists. */
export function parseReviewTestReport(
  value: unknown,
  path = "testReport",
): ReviewParseResult<ReviewTestReport> {
  const issues: ReviewIssue[] = [];
  const record = strictReviewRecord(
    value,
    path,
    ["schema", "pass", "fail", "skipped", "tests"],
    [],
    issues,
  );
  if (record === undefined) return reviewFailed(issues);
  const schema = reviewField(record, "schema", path, issues);
  if (schema !== REVIEW_TEST_REPORT_SCHEMA) {
    issues.push({
      path: `${path}.schema`,
      message: `Expected schema ${REVIEW_TEST_REPORT_SCHEMA}`,
    });
  }
  const pass = reviewIntegerField(record, "pass", path, issues, { min: 0 });
  const fail = reviewIntegerField(record, "fail", path, issues, { min: 0 });
  const skipped = reviewIntegerField(record, "skipped", path, issues, { min: 0 });
  const tests = parseTestEntries(record, path, issues);
  if (tests === undefined || pass === undefined || fail === undefined || skipped === undefined) {
    return reviewFailed(issues);
  }
  validateTestCounts(tests, { pass, fail, skipped }, path, issues);
  if (issues.length > 0) return reviewFailed(issues);
  return reviewOk({ schema: REVIEW_TEST_REPORT_SCHEMA, pass, fail, skipped, tests });
}

function parseTestEntries(
  record: Record<string, unknown>,
  path: string,
  issues: ReviewIssue[],
): ReviewTestEntry[] | undefined {
  const raw = reviewField(record, "tests", path, issues);
  const items = reviewArray(raw, `${path}.tests`, issues);
  if (items === undefined) return undefined;
  const tests: ReviewTestEntry[] = [];
  let failed = false;
  for (let index = 0; index < items.length; index += 1) {
    const itemPath = reviewIndexPath(`${path}.tests`, index);
    const item = reviewArrayItem(items, index, `${path}.tests`, issues);
    const entry = parseTestEntryAt(item, itemPath, issues);
    if (entry === undefined) {
      failed = true;
      continue;
    }
    tests.push(entry);
  }
  return failed ? undefined : tests;
}

function validateTestCounts(
  tests: readonly ReviewTestEntry[],
  counts: { pass: number; fail: number; skipped: number },
  path: string,
  issues: ReviewIssue[],
): void {
  const tallies = { pass: 0, fail: 0, skipped: 0 };
  for (const test of tests) {
    tallies[test.status] += 1;
  }
  for (const status of REVIEW_TEST_STATUSES) {
    if (counts[status] !== tallies[status]) {
      issues.push({
        path: `${path}.${status}`,
        message: `Count ${counts[status]} does not match ${tallies[status]} ${status} entries`,
      });
    }
  }
}
