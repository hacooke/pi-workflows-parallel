import { describe, expect, it } from "vitest";
import {
  normalizeReviewTarget,
  type ReviewIssue,
  type ReviewParseResult,
  type ReviewTarget,
} from "../src/workflows/index.js";

const HUNK_ID = "a".repeat(64);

function failed(result: ReviewParseResult<ReviewTarget>): ReviewIssue[] {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("Expected failure");
  return result.issues;
}

function normalize(value: unknown, lineCount?: number): ReviewTarget {
  const result = normalizeReviewTarget(value, lineCount === undefined ? {} : { lineCount });
  if (!result.ok) throw new Error(`Expected success: ${JSON.stringify(result.issues)}`);
  expect(result.ok).toBe(true);
  return result.value;
}

describe("review target contract", () => {
  it("normalizes every target kind", () => {
    expect(normalize({ kind: "file", path: "src/a.ts" })).toEqual({
      kind: "file",
      path: "src/a.ts",
    });
    expect(normalize({ kind: "hunk", path: "src/a.ts", hunkId: HUNK_ID })).toEqual({
      kind: "hunk",
      path: "src/a.ts",
      hunkId: HUNK_ID,
    });
    expect(normalize({ kind: "line", path: "src/a.ts", line: 3 })).toEqual({
      kind: "line",
      path: "src/a.ts",
      line: 3,
    });
    expect(normalize({ kind: "range", path: "src/a.ts", startLine: 2, endLine: 5 })).toEqual({
      kind: "range",
      path: "src/a.ts",
      startLine: 2,
      endLine: 5,
    });
    expect(normalize({ kind: "section", path: "docs/a.md", heading: "Cafe\u0301" })).toEqual({
      kind: "section",
      path: "docs/a.md",
      heading: "Café",
    });
  });

  it("rejects an unknown kind and malformed fields with named paths", () => {
    expect(failed(normalizeReviewTarget({ kind: "brief", path: "a" })).map((i) => i.path)).toEqual([
      "target.kind",
    ]);
    expect(
      failed(normalizeReviewTarget({ kind: "hunk", path: "a", hunkId: "ABC" })).map(
        (issue) => issue.path,
      ),
    ).toEqual(["target.hunkId"]);
    expect(
      failed(normalizeReviewTarget({ kind: "range", path: "a", startLine: "1", endLine: 2 })).map(
        (issue) => issue.path,
      ),
    ).toEqual(["target.startLine"]);
    expect(
      failed(normalizeReviewTarget({ kind: "range", path: "a", startLine: 1, endLine: 0 })).map(
        (issue) => issue.path,
      ),
    ).toEqual(["target.endLine"]);
    expect(
      failed(normalizeReviewTarget({ kind: "line", path: "a", line: 1.5 })).map(
        (issue) => issue.path,
      ),
    ).toEqual(["target.line"]);
    expect(
      failed(normalizeReviewTarget({ kind: "file", path: "a", extra: true })).map((i) => i.path),
    ).toEqual(["target.extra"]);
    expect(
      failed(normalizeReviewTarget({ kind: "section", path: "a" })).map((i) => i.path),
    ).toContain("target.heading");
    expect(failed(normalizeReviewTarget(null)).map((i) => i.path)).toEqual(["target"]);
    expect(failed(normalizeReviewTarget([])).map((i) => i.path)).toEqual(["target"]);
    expect(
      failed(normalizeReviewTarget({ kind: "file", path: "bad\npath" })).map((i) => i.path),
    ).toEqual(["target.path"]);
  });

  it("swaps reversed ranges, collapses equal endpoints, and is idempotent", () => {
    expect(normalize({ kind: "range", path: "src/a.ts", startLine: 9, endLine: 2 })).toEqual({
      kind: "range",
      path: "src/a.ts",
      startLine: 2,
      endLine: 9,
    });
    expect(normalize({ kind: "range", path: "src/a.ts", startLine: 4, endLine: 4 })).toEqual({
      kind: "line",
      path: "src/a.ts",
      line: 4,
    });
    const inputs = [
      { kind: "file", path: "a" },
      { kind: "hunk", path: "a", hunkId: HUNK_ID },
      { kind: "line", path: "a", line: 1 },
      { kind: "range", path: "a", startLine: 1, endLine: 3 },
      { kind: "range", path: "a", startLine: 3, endLine: 3 },
      { kind: "section", path: "a", heading: "H" },
    ];
    for (const input of inputs) {
      const once = normalizeReviewTarget(input);
      expect(once.ok).toBe(true);
      if (!once.ok) continue;
      const twice = normalizeReviewTarget(once.value);
      expect(twice).toEqual(once);
    }
  });

  it("validates line bounds when a line count is supplied", () => {
    expect(normalize({ kind: "line", path: "a", line: 4 }, 4)).toEqual({
      kind: "line",
      path: "a",
      line: 4,
    });
    expect(
      failed(normalizeReviewTarget({ kind: "line", path: "a", line: 5 }, { lineCount: 4 })).map(
        (issue) => issue.path,
      ),
    ).toEqual(["target.line"]);
    expect(
      failed(normalizeReviewTarget({ kind: "line", path: "a", line: 1 }, { lineCount: 0 })).map(
        (issue) => issue.path,
      ),
    ).toEqual(["target.line"]);
    expect(
      failed(
        normalizeReviewTarget(
          { kind: "range", path: "a", startLine: 5, endLine: 9 },
          { lineCount: 4 },
        ),
      ).map((issue) => issue.path),
    ).toEqual(["target.startLine", "target.endLine"]);
    expect(
      failed(
        normalizeReviewTarget(
          { kind: "range", path: "a", startLine: 3, endLine: 5 },
          { lineCount: 4 },
        ),
      ).map((issue) => issue.path),
    ).toEqual(["target.endLine"]);
    expect(
      failed(normalizeReviewTarget({ kind: "line", path: "a", line: 1 }, { lineCount: -1 })).map(
        (issue) => issue.path,
      ),
    ).toEqual(["lineCount"]);
    expect(normalize({ kind: "line", path: "a", line: 999 })).toEqual({
      kind: "line",
      path: "a",
      line: 999,
    });
  });

  it("validates figure targets by block id and optional content pins", () => {
    expect(normalize({ kind: "figure", blockId: "fig-1" })).toEqual({
      kind: "figure",
      blockId: "fig-1",
    });
    expect(
      normalize({
        kind: "figure",
        blockId: "fig-1",
        presentationDigest: "b".repeat(64),
        briefRevision: 2,
      }),
    ).toEqual({
      kind: "figure",
      blockId: "fig-1",
      presentationDigest: "b".repeat(64),
      briefRevision: 2,
    });
    expect(failed(normalizeReviewTarget({ kind: "figure" })).map((i) => i.path)).toContain(
      "target.blockId",
    );
    expect(
      failed(normalizeReviewTarget({ kind: "figure", blockId: "bad id" })).map((i) => i.path),
    ).toEqual(["target.blockId"]);
    expect(
      failed(
        normalizeReviewTarget({ kind: "figure", blockId: "fig-1", presentationDigest: "ABC" }),
      ).map((i) => i.path),
    ).toEqual(["target.presentationDigest"]);
    expect(
      failed(normalizeReviewTarget({ kind: "figure", blockId: "fig-1", briefRevision: 0 })).map(
        (i) => i.path,
      ),
    ).toEqual(["target.briefRevision"]);
    expect(
      failed(normalizeReviewTarget({ kind: "figure", blockId: "fig-1", offset: 12 })).map(
        (i) => i.path,
      ),
    ).toEqual(["target.offset"]);
    expect(
      failed(normalizeReviewTarget({ kind: "figure", blockId: "fig-1", path: "brief.html" })).map(
        (i) => i.path,
      ),
    ).toEqual(["target.path"]);
  });
});
