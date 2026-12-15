import { describe, expect, it } from "vitest";
import {
  REVIEW_DIFF_HUNK_ID_SCHEMA,
  REVIEW_DIFF_METADATA_SCHEMA,
  REVIEW_TEST_REPORT_SCHEMA,
  ReviewContractError,
  deriveReviewDiffHunkId,
  parseReviewDiffMetadata,
  parseReviewTestReport,
  type ReviewDiffHunk,
  type ReviewDiffHunkIdentity,
  type ReviewIssue,
  type ReviewParseResult,
} from "../src/workflows/index.js";

function ok<T>(result: ReviewParseResult<T>): T {
  if (!result.ok) throw new Error(`Expected success: ${JSON.stringify(result.issues)}`);
  return result.value;
}

function failed<T>(result: ReviewParseResult<T>): ReviewIssue[] {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("Expected failure");
  return result.issues;
}

function paths<T>(result: ReviewParseResult<T>): string[] {
  return failed(result).map((issue) => issue.path);
}

function identity(overrides: Partial<ReviewDiffHunkIdentity> = {}): ReviewDiffHunkIdentity {
  return {
    filePath: "src/a.ts",
    oldStart: 1,
    oldLines: 2,
    newStart: 1,
    newLines: 2,
    lines: [
      { kind: "context", text: "const a = 1;" },
      { kind: "remove", text: "const b = 2;" },
      { kind: "add", text: "const b = 3;" },
    ],
    ...overrides,
  };
}

function hunk(overrides: Partial<ReviewDiffHunkIdentity> = {}): ReviewDiffHunk {
  const base = identity(overrides);
  return { id: deriveReviewDiffHunkId(base), ...base };
}

function diffMetadata(overrides: Record<string, unknown> = {}) {
  const first = hunk();
  return {
    schema: REVIEW_DIFF_METADATA_SCHEMA,
    files: [
      {
        path: "src/a.ts",
        addedLines: 1,
        removedLines: 1,
        lineCount: 3,
        hunkIds: [first.id],
      },
    ],
    hunks: [first],
    ...overrides,
  };
}

describe("review diff metadata contract", () => {
  it("derives deterministic hunk ids from normalized content", () => {
    const base = identity();
    const id = deriveReviewDiffHunkId(base);
    expect(id).toMatch(/^[0-9a-f]{64}$/u);
    expect(deriveReviewDiffHunkId(identity())).toBe(id);
    expect(() => deriveReviewDiffHunkId({ ...base, id: "ignored" } as ReviewDiffHunk)).toThrowError(
      ReviewContractError,
    );
    const decomposed = identity({ filePath: "cafe\u0301.ts" });
    const composed = identity({ filePath: "café.ts" });
    expect(deriveReviewDiffHunkId(decomposed)).toBe(deriveReviewDiffHunkId(composed));
    const tabbed = identity({ lines: [{ kind: "add", text: "a\tb" }] });
    expect(deriveReviewDiffHunkId(tabbed)).toMatch(/^[0-9a-f]{64}$/u);
    expect(
      deriveReviewDiffHunkId(identity({ lines: [{ kind: "add", text: "changed" }] })),
    ).not.toBe(id);
    expect(deriveReviewDiffHunkId(identity({ filePath: "src/b.ts" }))).not.toBe(id);
    expect(deriveReviewDiffHunkId(identity({ oldStart: 2 }))).not.toBe(id);
    expect(
      deriveReviewDiffHunkId(identity({ lines: [{ kind: "remove", text: "const a = 1;" }] })),
    ).not.toBe(id);
    expect(REVIEW_DIFF_HUNK_ID_SCHEMA).toBe("pi-workflows.review-diff-hunk-id.v1");
  });

  it("throws a named error for hostile or invalid hunk identities", () => {
    const capture = (fn: () => unknown): ReviewContractError => {
      try {
        fn();
      } catch (error) {
        expect(error).toBeInstanceOf(ReviewContractError);
        return error as ReviewContractError;
      }
      throw new Error("Expected ReviewContractError");
    };
    expect(
      capture(() =>
        deriveReviewDiffHunkId(identity({ lines: [{ kind: "bogus" as never, text: "x" }] })),
      ).issues[0]?.path,
    ).toBe("hunk.lines[0].kind");
    const nonPlain = capture(() =>
      deriveReviewDiffHunkId(null as unknown as ReviewDiffHunkIdentity),
    );
    expect(nonPlain.issues).toEqual([{ path: "hunk", message: "Expected a plain object" }]);
    expect(nonPlain.message).not.toContain("[object Object]");
    expect(
      capture(() =>
        deriveReviewDiffHunkId(identity({ lines: [{ kind: "add", text: "bad\nline" }] })),
      ).issues[0]?.path,
    ).toBe("hunk.lines[0].text");
  });

  it("validates diff metadata, references, and tallied line counts", () => {
    const valid = diffMetadata();
    expect(ok(parseReviewDiffMetadata(valid))).toEqual(valid);
    expect(paths(parseReviewDiffMetadata({ ...valid, schema: "old" }))).toEqual(["diff.schema"]);
    expect(paths(parseReviewDiffMetadata({ ...valid, extra: true }))).toEqual(["diff.extra"]);
    expect(paths(parseReviewDiffMetadata({ ...valid, files: "no" }))).toContain("diff.files");
    expect(paths(parseReviewDiffMetadata({ ...valid, hunks: "no" }))).toContain("diff.hunks");
    expect(paths(parseReviewDiffMetadata(null))).toEqual(["diff"]);
  });

  it("rejects hunk id mismatches, duplicates, and bad hunk fields", () => {
    const valid = diffMetadata();
    const badId = { ...valid.hunks[0], id: "d".repeat(64) };
    expect(paths(parseReviewDiffMetadata({ ...valid, hunks: [badId] }))).toContain(
      "diff.hunks[0].id",
    );
    expect(
      paths(parseReviewDiffMetadata({ ...valid, hunks: [valid.hunks[0], valid.hunks[0]] })),
    ).toContain("diff.hunks[1].id");
    const badLine = {
      ...valid.hunks[0],
      id: deriveReviewDiffHunkId(identity({ lines: [{ kind: "add", text: "x" }] })),
      lines: [{ kind: "bogus", text: "x" }],
    };
    expect(paths(parseReviewDiffMetadata({ ...valid, hunks: [badLine] }))).toContain(
      "diff.hunks[0].lines[0].kind",
    );
    const negativeStart = { ...valid.hunks[0], oldStart: -1 };
    expect(paths(parseReviewDiffMetadata({ ...valid, hunks: [negativeStart] }))).toContain(
      "diff.hunks[0].oldStart",
    );
    const extraField = { ...valid.hunks[0], extra: true };
    expect(paths(parseReviewDiffMetadata({ ...valid, hunks: [extraField] }))).toContain(
      "diff.hunks[0].extra",
    );
  });

  it("rejects invalid file metadata, duplicate paths, and bad references", () => {
    const valid = diffMetadata();
    const firstHunk = valid.hunks[0];
    if (firstHunk === undefined) throw new Error("Expected hunk");
    const invalidFile = {
      ...valid,
      files: [
        { path: "", addedLines: -1, removedLines: -1, lineCount: -1, hunkIds: "no", extra: true },
      ],
    };
    expect(paths(parseReviewDiffMetadata(invalidFile))).toEqual(
      expect.arrayContaining([
        "diff.files[0].path",
        "diff.files[0].addedLines",
        "diff.files[0].removedLines",
        "diff.files[0].lineCount",
        "diff.files[0].hunkIds",
        "diff.files[0].extra",
      ]),
    );
    const duplicateFiles = {
      ...valid,
      files: [valid.files[0], valid.files[0]],
    };
    expect(paths(parseReviewDiffMetadata(duplicateFiles))).toContain("diff.files[1].path");
    const unknownRef = {
      ...valid,
      files: [{ ...valid.files[0], hunkIds: [firstHunk.id, "e".repeat(64)] }],
    };
    expect(paths(parseReviewDiffMetadata(unknownRef))).toContain("diff.files[0].hunkIds[1]");
    const duplicateRef = {
      ...valid,
      files: [{ ...valid.files[0], hunkIds: [firstHunk.id, firstHunk.id] }],
    };
    expect(paths(parseReviewDiffMetadata(duplicateRef))).toContain("diff.files[0].hunkIds[1]");
    const noReference = {
      ...valid,
      files: [{ ...valid.files[0], hunkIds: [] }],
    };
    expect(paths(parseReviewDiffMetadata(noReference))).toContain("diff.hunks[0].id");
    const otherHunk = hunk({ filePath: "src/b.ts" });
    const wrongFile = {
      ...valid,
      files: [{ ...valid.files[0], hunkIds: [otherHunk.id] }],
      hunks: [otherHunk],
    };
    expect(paths(parseReviewDiffMetadata(wrongFile))).toContain("diff.files[0].hunkIds[0]");
    const orphan = { ...valid, files: [], hunks: [valid.hunks[0]] };
    expect(paths(parseReviewDiffMetadata(orphan))).toContain("diff.hunks[0].filePath");
  });

  it("checks added and removed line tallies per file", () => {
    const valid = diffMetadata();
    const wrongAdded = {
      ...valid,
      files: [{ ...valid.files[0], addedLines: 5 }],
    };
    expect(paths(parseReviewDiffMetadata(wrongAdded))).toContain("diff.files[0].addedLines");
    const wrongRemoved = {
      ...valid,
      files: [{ ...valid.files[0], removedLines: 5 }],
    };
    expect(paths(parseReviewDiffMetadata(wrongRemoved))).toContain("diff.files[0].removedLines");
  });
});

describe("review test report contract", () => {
  function report(overrides: Record<string, unknown> = {}) {
    return {
      schema: REVIEW_TEST_REPORT_SCHEMA,
      pass: 1,
      fail: 1,
      skipped: 1,
      tests: [
        { name: "Cafe\u0301 passes", status: "pass", durationMs: 1.5 },
        { name: "fails", status: "fail", message: "boom\r\nline" },
        { name: "skips", status: "skipped", message: "" },
      ],
      ...overrides,
    };
  }

  it("normalizes counts and entries without truncation", () => {
    const parsed = ok(parseReviewTestReport(report()));
    expect(parsed.tests[0]?.name).toBe("Café passes");
    expect(parsed.tests[0]?.durationMs).toBe(1.5);
    expect(parsed.tests[1]?.message).toBe("boom\nline");
    expect(parsed.tests[2]?.message).toBe("");
    const longMessage = `${"x".repeat(200_000)}END`;
    const withLongMessage = ok(
      parseReviewTestReport(
        report({
          pass: 0,
          fail: 1,
          skipped: 0,
          tests: [{ name: "long", status: "fail", message: longMessage }],
        }),
      ),
    );
    expect(withLongMessage.tests[0]?.message).toBe(longMessage);
    const many = Array.from({ length: 1200 }, (_, index) => ({
      name: `test-${index}`,
      status: "pass" as const,
    }));
    const withMany = ok(
      parseReviewTestReport(report({ pass: 1200, fail: 0, skipped: 0, tests: many })),
    );
    expect(withMany.tests).toHaveLength(1200);
    expect(withMany.tests.at(-1)?.name).toBe("test-1199");
  });

  it("rejects count mismatches and malformed entries with field paths", () => {
    expect(paths(parseReviewTestReport(report({ pass: 2 })))).toEqual(["testReport.pass"]);
    expect(paths(parseReviewTestReport(report({ fail: 0 })))).toEqual(["testReport.fail"]);
    expect(paths(parseReviewTestReport(report({ skipped: 2 })))).toEqual(["testReport.skipped"]);
    expect(paths(parseReviewTestReport(report({ schema: "old" })))).toContain("testReport.schema");
    expect(paths(parseReviewTestReport(report({ extra: true })))).toEqual(["testReport.extra"]);
    expect(paths(parseReviewTestReport(report({ tests: "no" })))).toContain("testReport.tests");
    expect(paths(parseReviewTestReport(null))).toEqual(["testReport"]);
    expect(
      paths(
        parseReviewTestReport(
          report({
            pass: 0,
            fail: 0,
            skipped: 0,
            tests: [{ name: "bad", status: "unknown" }],
          }),
        ),
      ),
    ).toEqual(["testReport.tests[0].status"]);
    expect(
      paths(
        parseReviewTestReport(
          report({
            pass: 0,
            fail: 0,
            skipped: 0,
            tests: [{ name: "bad", status: "pass", durationMs: -1 }],
          }),
        ),
      ),
    ).toEqual(["testReport.tests[0].durationMs"]);
    expect(
      paths(
        parseReviewTestReport(
          report({
            pass: 0,
            fail: 0,
            skipped: 0,
            tests: [{ name: "bad", status: "pass", durationMs: Number.POSITIVE_INFINITY }],
          }),
        ),
      ),
    ).toEqual(["testReport.tests[0].durationMs"]);
    expect(
      paths(
        parseReviewTestReport(
          report({
            pass: 0,
            fail: 0,
            skipped: 0,
            tests: [{ name: "bad\nname", status: "pass" }],
          }),
        ),
      ),
    ).toEqual(["testReport.tests[0].name"]);
    expect(
      paths(
        parseReviewTestReport(
          report({
            pass: 0,
            fail: 0,
            skipped: 0,
            tests: [{ name: "bad", status: "pass", message: 3 }],
          }),
        ),
      ),
    ).toEqual(["testReport.tests[0].message"]);
    expect(
      paths(
        parseReviewTestReport(
          report({
            pass: 0,
            fail: 0,
            skipped: 0,
            tests: [{ name: "bad", status: "pass", extra: true }],
          }),
        ),
      ),
    ).toEqual(["testReport.tests[0].extra"]);
  });
});
