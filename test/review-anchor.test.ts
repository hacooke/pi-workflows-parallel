import { describe, expect, it } from "vitest";
import {
  REVIEW_BRIEF_SCHEMA,
  REVIEW_COMMENT_SCHEMA,
  REVIEW_DIFF_METADATA_SCHEMA,
  REVIEW_TOUR_STEP_SCHEMA,
  advanceReviewBrief,
  createReviewArtifact,
  createReviewBrief,
  deriveReviewDiffHunkId,
  parseReviewArtifact,
  resolveReviewAnchor,
  validateReviewCommentAnchor,
  validateReviewTour,
  type ReviewAnchorArtifact,
  type ReviewAnchorContext,
  type ReviewBriefFigureBlock,
  type ReviewDiffHunkIdentity,
  type ReviewDiffMetadata,
  type ReviewIssue,
  type ReviewParseResult,
} from "../src/workflows/index.js";

const CONTENT_REF = `sha256:${"a".repeat(64)}`;
const ARTIFACT_DIGEST = "1".repeat(64);

function ok<T>(result: ReviewParseResult<T>): T {
  if (!result.ok) throw new Error(`Expected success: ${JSON.stringify(result.issues)}`);
  return result.value;
}

function failed<T>(result: ReviewParseResult<T>): ReviewIssue[] {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("Expected failure");
  return result.issues;
}

function issuePaths<T>(result: ReviewParseResult<T>): string[] {
  return failed(result).map((issue) => issue.path);
}

const HUNK_A: ReviewDiffHunkIdentity = {
  filePath: "src/a.ts",
  oldStart: 1,
  oldLines: 1,
  newStart: 1,
  newLines: 2,
  lines: [
    { kind: "context", text: "a" },
    { kind: "add", text: "b" },
  ],
};

const HUNK_OTHER: ReviewDiffHunkIdentity = {
  filePath: "src/other.ts",
  oldStart: 1,
  oldLines: 0,
  newStart: 1,
  newLines: 1,
  lines: [{ kind: "add", text: "x" }],
};

const HUNK_A_ID = deriveReviewDiffHunkId(HUNK_A);
const HUNK_OTHER_ID = deriveReviewDiffHunkId(HUNK_OTHER);

function diffMetadata(): ReviewDiffMetadata {
  return {
    schema: REVIEW_DIFF_METADATA_SCHEMA,
    files: [
      { path: "src/a.ts", addedLines: 1, removedLines: 0, lineCount: 4, hunkIds: [HUNK_A_ID] },
      {
        path: "src/other.ts",
        addedLines: 1,
        removedLines: 0,
        lineCount: 2,
        hunkIds: [HUNK_OTHER_ID],
      },
    ],
    hunks: [
      { id: HUNK_A_ID, ...HUNK_A },
      { id: HUNK_OTHER_ID, ...HUNK_OTHER },
    ],
  };
}

function anchorArtifact(overrides: Partial<ReviewAnchorArtifact> = {}): ReviewAnchorArtifact {
  return {
    artifactId: "diff-1",
    kind: "diff",
    contentRef: CONTENT_REF,
    digest: ARTIFACT_DIGEST,
    revision: 2,
    diff: diffMetadata(),
    ...overrides,
  };
}

function figureBlock(overrides: Partial<ReviewBriefFigureBlock> = {}): ReviewBriefFigureBlock {
  return {
    kind: "figure",
    blockId: "fig-1",
    caption: "Diagram",
    contentRef: CONTENT_REF,
    digest: "b".repeat(64),
    mediaType: "image/png",
    byteSize: 128,
    ...overrides,
  };
}

function briefV1() {
  return ok(
    createReviewBrief({
      blocks: [
        { kind: "heading", text: "Overview" },
        { kind: "paragraph", text: "Body" },
        figureBlock(),
      ],
    }),
  );
}

function briefV2(previous = briefV1()) {
  return ok(
    advanceReviewBrief(previous, {
      blocks: [
        { kind: "heading", text: "Overview" },
        { kind: "paragraph", text: "Body" },
        figureBlock({ caption: "Updated diagram" }),
      ],
    }),
  );
}

function artifactContext(overrides: Partial<ReviewAnchorContext> = {}): ReviewAnchorContext {
  return { artifacts: [anchorArtifact()], ...overrides };
}

describe("review anchor resolution", () => {
  it("resolves file, line, range, and hunk targets to one artifact snapshot", () => {
    const context = artifactContext();
    const file = ok(resolveReviewAnchor({ kind: "file", path: "src/a.ts" }, context));
    expect(file).toEqual({
      target: { kind: "file", path: "src/a.ts" },
      sourceKind: "artifact",
      artifactId: "diff-1",
      revision: 2,
      digest: ARTIFACT_DIGEST,
      lineCount: 4,
    });
    const line = ok(resolveReviewAnchor({ kind: "line", path: "src/a.ts", line: 4 }, context));
    expect(line).toMatchObject({ target: { kind: "line", line: 4 }, lineCount: 4 });
    const range = ok(
      resolveReviewAnchor({ kind: "range", path: "src/a.ts", startLine: 3, endLine: 2 }, context),
    );
    expect(range.target).toEqual({
      kind: "range",
      path: "src/a.ts",
      startLine: 2,
      endLine: 3,
    });
    const collapsed = ok(
      resolveReviewAnchor({ kind: "range", path: "src/a.ts", startLine: 2, endLine: 2 }, context),
    );
    expect(collapsed.target).toEqual({ kind: "line", path: "src/a.ts", line: 2 });
    const hunk = ok(
      resolveReviewAnchor({ kind: "hunk", path: "src/a.ts", hunkId: HUNK_A_ID }, context),
    );
    expect(hunk).toMatchObject({
      artifactId: "diff-1",
      target: { kind: "hunk", hunkId: HUNK_A_ID },
    });
    expect(
      issuePaths(resolveReviewAnchor({ kind: "file", path: "src/missing.ts" }, context)),
    ).toEqual(["target.path"]);
    expect(
      issuePaths(resolveReviewAnchor({ kind: "line", path: "src/a.ts", line: 5 }, context)),
    ).toEqual(["target.line"]);
    expect(
      issuePaths(
        resolveReviewAnchor({ kind: "range", path: "src/a.ts", startLine: 5, endLine: 9 }, context),
      ),
    ).toEqual(["target.startLine", "target.endLine"]);
    expect(
      issuePaths(
        resolveReviewAnchor({ kind: "hunk", path: "src/a.ts", hunkId: "f".repeat(64) }, context),
      ),
    ).toEqual(["target.hunkId"]);
    const wrongOwner = failed(
      resolveReviewAnchor({ kind: "hunk", path: "src/a.ts", hunkId: HUNK_OTHER_ID }, context),
    );
    expect(wrongOwner.map((issue) => issue.path)).toEqual(["target.hunkId"]);
    expect(wrongOwner[0]?.message).toContain("different file path");
    const ambiguous = failed(
      resolveReviewAnchor(
        { kind: "file", path: "src/a.ts" },
        artifactContext({
          artifacts: [
            anchorArtifact(),
            anchorArtifact({ artifactId: "diff-2", digest: "3".repeat(64), revision: 3 }),
          ],
        }),
      ),
    );
    expect(ambiguous[0]?.path).toBe("target.path");
    expect(ambiguous[0]?.message).toContain("Ambiguous");
  });

  it("derives stable hunk ids and uses recomputed ids for resolution", () => {
    expect(deriveReviewDiffHunkId(HUNK_A)).toBe(HUNK_A_ID);
    expect(deriveReviewDiffHunkId({ ...HUNK_A })).toBe(HUNK_A_ID);
    const changed = deriveReviewDiffHunkId({
      ...HUNK_A,
      lines: [...HUNK_A.lines, { kind: "add", text: "c" }],
    });
    expect(changed).not.toBe(HUNK_A_ID);
    const context = artifactContext();
    expect(
      ok(
        resolveReviewAnchor(
          { kind: "hunk", path: "src/a.ts", hunkId: deriveReviewDiffHunkId(HUNK_A) },
          context,
        ),
      ).target,
    ).toEqual({ kind: "hunk", path: "src/a.ts", hunkId: HUNK_A_ID });
  });

  it("resolves unique section headings and rejects missing or ambiguous headings", () => {
    const context = artifactContext({ briefs: [briefV1()] });
    const section = ok(
      resolveReviewAnchor({ kind: "section", path: "docs/a.md", heading: "Overview" }, context),
    );
    expect(section).toEqual({
      target: { kind: "section", path: "docs/a.md", heading: "Overview" },
      sourceKind: "brief",
      revision: 1,
      digest: briefV1().presentationDigest,
    });
    expect(
      issuePaths(
        resolveReviewAnchor({ kind: "section", path: "docs/a.md", heading: "Missing" }, context),
      ),
    ).toEqual(["target.heading"]);
    const ambiguous = failed(
      resolveReviewAnchor(
        { kind: "section", path: "docs/a.md", heading: "Overview" },
        artifactContext({ briefs: [briefV1(), briefV2()] }),
      ),
    );
    expect(ambiguous[0]?.path).toBe("target.heading");
    expect(ambiguous[0]?.message).toContain("Ambiguous");
  });

  it("resolves figure targets by block id and content pins only", () => {
    const first = briefV1();
    const second = briefV2(first);
    const target = { kind: "figure" as const, blockId: "fig-1" };
    const single = ok(resolveReviewAnchor(target, artifactContext({ briefs: [first] })));
    expect(single).toMatchObject({
      sourceKind: "brief",
      revision: 1,
      digest: first.presentationDigest,
      figureBlock: { kind: "figure", blockId: "fig-1" },
    });
    expect(single.artifactId).toBeUndefined();
    const pinnedDigest = ok(
      resolveReviewAnchor(
        { ...target, presentationDigest: second.presentationDigest },
        artifactContext({ briefs: [first, second] }),
      ),
    );
    expect(pinnedDigest.revision).toBe(2);
    const pinnedRevision = ok(
      resolveReviewAnchor(
        { ...target, briefRevision: 1 },
        artifactContext({ briefs: [first, second] }),
      ),
    );
    expect(pinnedRevision.revision).toBe(1);
    const ambiguous = failed(
      resolveReviewAnchor(target, artifactContext({ briefs: [first, second] })),
    );
    expect(ambiguous[0]?.path).toBe("target.blockId");
    expect(ambiguous[0]?.message).toContain("Ambiguous");
    expect(
      ok(resolveReviewAnchor(target, artifactContext({ briefs: [first, first] }))).revision,
    ).toBe(1);
    expect(
      issuePaths(
        resolveReviewAnchor(
          { ...target, blockId: "missing" },
          artifactContext({ briefs: [first] }),
        ),
      ),
    ).toEqual(["target.blockId"]);
    const staleDigest = failed(
      resolveReviewAnchor(
        { ...target, presentationDigest: first.presentationDigest },
        artifactContext({ briefs: [second] }),
      ),
    );
    expect(staleDigest[0]?.path).toBe("target.presentationDigest");
    expect(staleDigest[0]?.message).toContain(`revision 2`);
    expect(staleDigest[0]?.message).toContain(second.presentationDigest);
    const staleRevision = failed(
      resolveReviewAnchor({ ...target, briefRevision: 1 }, artifactContext({ briefs: [second] })),
    );
    expect(staleRevision[0]?.path).toBe("target.briefRevision");
    expect(staleRevision[0]?.message).toContain("revision 2");
    expect(
      issuePaths(
        resolveReviewAnchor(
          { ...target, presentationDigest: first.presentationDigest, briefRevision: 2 },
          artifactContext({ briefs: [first, second] }),
        ),
      ),
    ).toEqual(["target.briefRevision"]);
    expect(
      issuePaths(
        resolveReviewAnchor({ kind: "figure", blockId: "fig-1", offset: 10 }, artifactContext()),
      ),
    ).toEqual(["target.offset"]);
  });

  it("validates supplied artifact, brief, and revision snapshots strictly", () => {
    expect(
      issuePaths(
        resolveReviewAnchor(
          { kind: "file", path: "src/a.ts" },
          artifactContext({
            artifacts: [anchorArtifact(), anchorArtifact({ digest: "4".repeat(64) })],
          }),
        ),
      ),
    ).toContain("artifacts[1].artifactId");
    const invalidArtifact = failed(
      resolveReviewAnchor({ kind: "file", path: "src/a.ts" }, {
        artifacts: [
          {
            artifactId: "",
            kind: "bogus",
            contentRef: "bad",
            digest: "bad",
            revision: 0,
            diff: { schema: "bad" },
            extra: true,
          },
        ],
        briefs: "no",
        current: { revision: 0, digest: "bad" },
      } as never),
    );
    expect(invalidArtifact.map((issue) => issue.path)).toEqual(
      expect.arrayContaining([
        "artifacts[0].artifactId",
        "artifacts[0].kind",
        "artifacts[0].contentRef",
        "artifacts[0].digest",
        "artifacts[0].revision",
        "artifacts[0].diff.schema",
        "artifacts[0].extra",
        "briefs",
        "current.revision",
        "current.digest",
      ]),
    );
    expect(
      issuePaths(
        resolveReviewAnchor(
          { kind: "file", path: "src/a.ts" },
          artifactContext({
            artifacts: [anchorArtifact(), anchorArtifact({ artifactId: "diff-2" })],
          }),
        ),
      ),
    ).toContain("artifacts[1].contentRef");
    expect(
      issuePaths(
        resolveReviewAnchor({ kind: "file", path: "src/a.ts" }, {
          artifacts: [anchorArtifact()],
          briefs: "no",
        } as never),
      ),
    ).toEqual(["briefs"]);
    expect(issuePaths(resolveReviewAnchor({ kind: "file", path: "a" }, null as never))).toEqual([
      "context",
    ]);
    expect(
      issuePaths(resolveReviewAnchor({ kind: "file", path: "a" }, { extra: true } as never)),
    ).toEqual(["context.extra"]);
    const first = briefV1();
    const otherFirst = ok(
      createReviewBrief({ blocks: [{ kind: "paragraph", text: "Different" }] }),
    );
    const conflicting = failed(
      resolveReviewAnchor(
        { kind: "section", path: "a", heading: "Overview" },
        artifactContext({ briefs: [first, otherFirst] }),
      ),
    );
    expect(conflicting.map((issue) => issue.path)).toContain("briefs[1].revision");
    expect(
      issuePaths(
        resolveReviewAnchor({ kind: "file", path: "a" }, {
          artifacts: [anchorArtifact()],
          briefs: [{ schema: "bad" }],
        } as never),
      ),
    ).toContain("briefs[0].schema");
    const noDiff = ok(
      createReviewArtifact({
        kind: "document",
        contentRef: CONTENT_REF,
        byteSize: 16,
        mediaType: "text/plain",
        redaction: "none",
      }),
    );
    expect(ok(parseReviewArtifact(noDiff)).digest).toBe(noDiff.digest);
    expect(
      issuePaths(
        resolveReviewAnchor(
          { kind: "file", path: "src/a.ts" },
          {
            artifacts: [
              {
                artifactId: "doc-1",
                kind: "document",
                contentRef: CONTENT_REF,
                digest: noDiff.digest,
                revision: 1,
              },
            ],
          },
        ),
      ),
    ).toEqual(["target.path"]);
  });
});

function comment(target: unknown, overrides: Record<string, unknown> = {}) {
  return {
    schema: REVIEW_COMMENT_SCHEMA,
    target,
    body: "Please fix\r\nthis.",
    author: { id: "u1", displayName: "User", kind: "human" },
    ...overrides,
  };
}

describe("review comment anchor validation", () => {
  const current = { revision: 2, digest: ARTIFACT_DIGEST };

  it("accepts anchored comments and suggestions against the current revision", () => {
    const context = artifactContext({ current });
    const result = ok(
      validateReviewCommentAnchor({
        comment: comment(
          { kind: "range", path: "src/a.ts", startLine: 3, endLine: 2 },
          { suggestion: { replacementText: "new\r\ntext" } },
        ),
        expected: current,
        context,
      }),
    );
    expect(result.comment.body).toBe("Please fix\nthis.");
    expect(result.comment.suggestion?.replacementText).toBe("new\ntext");
    expect(result.anchor.target).toEqual({
      kind: "range",
      path: "src/a.ts",
      startLine: 2,
      endLine: 3,
    });
    expect(result.anchor.artifactId).toBe("diff-1");
    const brief = briefV1();
    const figure = ok(
      validateReviewCommentAnchor({
        comment: comment({ kind: "figure", blockId: "fig-1" }),
        expected: { revision: 1, digest: brief.presentationDigest },
        context: { briefs: [brief] },
      }),
    );
    expect(figure.anchor.figureBlock?.blockId).toBe("fig-1");
    expect(figure.anchor.revision).toBe(1);
  });

  it("rejects stale revisions and names the current revision", () => {
    const context = artifactContext({ current: { revision: 3, digest: "e".repeat(64) } });
    const stale = failed(
      validateReviewCommentAnchor({
        comment: comment({ kind: "file", path: "src/a.ts" }),
        expected: { revision: 1, digest: "f".repeat(64) },
        context,
      }),
    );
    expect(stale.map((issue) => issue.path)).toEqual(["expected.revision", "expected.digest"]);
    expect(stale[0]?.message).toContain("current revision is 3");
    expect(stale[1]?.message).toContain("current revision 3");
    const sameRevision = failed(
      validateReviewCommentAnchor({
        comment: comment({ kind: "file", path: "src/a.ts" }),
        expected: { revision: 3, digest: "f".repeat(64) },
        context,
      }),
    );
    expect(sameRevision.map((issue) => issue.path)).toEqual(["expected.digest"]);
    expect(sameRevision[0]?.message).toContain("current revision 3");
    const anchored = failed(
      validateReviewCommentAnchor({
        comment: comment({ kind: "file", path: "src/a.ts" }),
        expected: { revision: 1, digest: ARTIFACT_DIGEST },
        context: artifactContext(),
      }),
    );
    expect(anchored.map((issue) => issue.path)).toEqual(["expected.revision"]);
    expect(anchored[0]?.message).toContain("current revision is 2");
  });

  it("reports comment, target, bound, and suggestion issues at field paths", () => {
    const context = artifactContext({ current });
    expect(
      issuePaths(
        validateReviewCommentAnchor({
          comment: comment({ kind: "file", path: "src/missing.ts" }),
          expected: current,
          context,
        }),
      ),
    ).toEqual(["comment.target.path"]);
    expect(
      issuePaths(
        validateReviewCommentAnchor({
          comment: comment({ kind: "line", path: "src/a.ts", line: 9 }),
          expected: current,
          context,
        }),
      ),
    ).toEqual(["comment.target.line"]);
    expect(
      issuePaths(
        validateReviewCommentAnchor({
          comment: comment({ kind: "figure", blockId: "fig-1", offset: 1 }),
          expected: current,
          context,
        }),
      ),
    ).toEqual(["comment.target.offset"]);
    expect(
      issuePaths(
        validateReviewCommentAnchor({
          comment: comment({ kind: "file", path: "src/a.ts" }, { schema: "old" }),
          expected: current,
          context,
        }),
      ),
    ).toEqual(["comment.schema"]);
    expect(
      issuePaths(
        validateReviewCommentAnchor({
          comment: comment(
            { kind: "file", path: "src/a.ts" },
            { suggestion: { replacementText: "x".repeat(5 * 1024 * 1024 + 1) } },
          ),
          expected: current,
          context,
        }),
      ),
    ).toEqual(["comment.suggestion.replacementText"]);
    expect(
      issuePaths(
        validateReviewCommentAnchor({
          comment: comment({ kind: "file", path: "src/a.ts" }),
          expected: { revision: 0, digest: "bad" },
          context,
        }),
      ),
    ).toEqual(["expected.revision", "expected.digest"]);
    expect(
      issuePaths(
        validateReviewCommentAnchor({
          comment: comment({ kind: "file", path: "src/a.ts" }),
          expected: current,
          context: { artifacts: "bad" } as never,
        }),
      ),
    ).toEqual(["artifacts"]);
  });
});

function tourStep(order: number, target: unknown, overrides: Record<string, unknown> = {}) {
  return {
    schema: REVIEW_TOUR_STEP_SCHEMA,
    order,
    title: `Step ${order}`,
    narration: "Read\r\nthis.",
    target,
    ...overrides,
  };
}

describe("review tour validation", () => {
  const current = { revision: 2, digest: ARTIFACT_DIGEST };

  function tourContext() {
    return artifactContext({ briefs: [briefV1()], current });
  }

  it("validates every step target and returns normalized steps only when all resolve", () => {
    const steps = ok(
      validateReviewTour({
        steps: [
          tourStep(1, { kind: "file", path: "src/a.ts" }),
          tourStep(2, { kind: "line", path: "src/a.ts", line: 3 }),
          tourStep(3, { kind: "section", path: "docs/a.md", heading: "Overview" }),
          tourStep(4, { kind: "figure", blockId: "fig-1" }),
        ],
        expected: current,
        context: tourContext(),
      }),
    );
    expect(steps).toHaveLength(4);
    expect(steps[0]?.narration).toBe("Read\nthis.");
    const withoutExpected = ok(
      validateReviewTour({
        steps: [tourStep(1, { kind: "file", path: "src/a.ts" })],
        context: artifactContext(),
      }),
    );
    expect(withoutExpected).toHaveLength(1);
  });

  it("rejects a tour atomically and names every offending step and field", () => {
    const result = validateReviewTour({
      steps: [
        tourStep(1, { kind: "file", path: "src/missing.ts" }),
        tourStep(2, { kind: "line", path: "src/a.ts", line: 9 }),
        tourStep(3, { kind: "figure", blockId: "missing" }),
        tourStep(4, { kind: "hunk", path: "src/a.ts", hunkId: "f".repeat(64) }),
      ],
      expected: current,
      context: tourContext(),
    });
    const paths = issuePaths(result);
    expect(paths).toEqual(
      expect.arrayContaining([
        "tour[0].target.path",
        "tour[1].target.line",
        "tour[2].target.blockId",
        "tour[3].target.hunkId",
      ]),
    );
    expect(result.ok).toBe(false);
  });

  it("rejects stale tour revisions and shape, pin, and context issues", () => {
    const stale = failed(
      validateReviewTour({
        steps: [tourStep(1, { kind: "file", path: "src/a.ts" })],
        expected: { revision: 1, digest: "f".repeat(64) },
        context: tourContext(),
      }),
    );
    expect(stale.map((issue) => issue.path)).toEqual(["expected.revision", "expected.digest"]);
    expect(stale[0]?.message).toContain("current revision is 2");
    expect(
      issuePaths(
        validateReviewTour({
          steps: [
            tourStep(1, { kind: "file", path: "src/a.ts" }),
            tourStep(1, { kind: "file", path: "src/a.ts" }),
          ],
          context: tourContext(),
        }),
      ),
    ).toEqual(["tour[1].order"]);
    expect(
      issuePaths(
        validateReviewTour({
          steps: [tourStep(1, { kind: "figure", blockId: "fig-1", briefRevision: 9 })],
          context: tourContext(),
        }),
      ),
    ).toEqual(["tour[0].target.briefRevision"]);
    expect(
      issuePaths(
        validateReviewTour({
          steps: [tourStep(1, { kind: "file", path: "src/a.ts" })],
          expected: { revision: 0, digest: "bad" },
          context: tourContext(),
        }),
      ),
    ).toEqual(["expected.revision", "expected.digest"]);
    expect(
      issuePaths(
        validateReviewTour({
          steps: [tourStep(1, { kind: "file", path: "src/a.ts" })],
          context: { artifacts: "bad" } as never,
        }),
      ),
    ).toEqual(["artifacts"]);
    expect(
      issuePaths(
        validateReviewTour({
          steps: [tourStep(1, { kind: "figure", blockId: "fig-1" })],
          context: artifactContext({ briefs: [briefV1(), briefV2()] }),
        }),
      ),
    ).toEqual(["tour[0].target.blockId"]);
    expect(
      issuePaths(
        validateReviewTour({
          steps: "not-a-tour",
          context: tourContext(),
        }),
      ),
    ).toEqual(["tour"]);
  });
});

// Keep the schema import exercised by consumers that validate brief identity.
expect(REVIEW_BRIEF_SCHEMA).toBe("pi-workflows.review-brief.v1");
