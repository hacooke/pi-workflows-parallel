import { describe, expect, it } from "vitest";
import {
  REVIEW_ARTIFACT_MAX_BYTES,
  REVIEW_ARTIFACT_SCHEMA,
  REVIEW_BRIEF_SCHEMA,
  REVIEW_BUNDLE_SCHEMA,
  REVIEW_COMMENT_SCHEMA,
  REVIEW_HOST_FACTS_SCHEMA,
  REVIEW_TOUR_STEP_SCHEMA,
  advanceReviewArtifact,
  advanceReviewBrief,
  advanceReviewBundle,
  createReviewArtifact,
  createReviewBrief,
  createReviewBundle,
  nextReviewRevision,
  parseReviewArtifact,
  parseReviewBrief,
  parseReviewBundle,
  parseReviewComment,
  parseReviewBriefFigureBlock,
  parseReviewTourSteps,
  resolveReviewRevisionByDigest,
  reviewJsonDigest,
  type ReviewArtifact,
  type ReviewArtifactInput,
  type ReviewArtifactRef,
  type ReviewBriefBlock,
  type ReviewHostFacts,
  type ReviewIssue,
  type ReviewParseResult,
} from "../src/workflows/index.js";
import { reviewFigureBlockText } from "../src/workflows/review-brief.js";

const CONTENT_REF = `sha256:${"a".repeat(64)}`;
const ARTIFACT_DIGEST = "b".repeat(64);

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

function artifactInput(overrides: Partial<ReviewArtifactInput> = {}): ReviewArtifactInput {
  return {
    kind: "diff",
    contentRef: CONTENT_REF,
    byteSize: 128,
    mediaType: "text/plain; charset=utf-8",
    redaction: "none",
    ...overrides,
  };
}

function artifactRef(overrides: Partial<ReviewArtifactRef> = {}): ReviewArtifactRef {
  return {
    artifactId: "diff-1",
    kind: "diff",
    contentRef: CONTENT_REF,
    digest: ARTIFACT_DIGEST,
    revision: 1,
    ...overrides,
  };
}

function hostFacts(facts: ReviewHostFacts["facts"] = { viewer: "web" }): ReviewHostFacts {
  return { schema: REVIEW_HOST_FACTS_SCHEMA, facts };
}

describe("review artifact contract", () => {
  it("creates revision 1 with a deterministic payload digest", () => {
    const artifact = ok(createReviewArtifact(artifactInput()));
    expect(artifact.schema).toBe(REVIEW_ARTIFACT_SCHEMA);
    expect(artifact.revision).toBe(1);
    expect(artifact.digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(ok(parseReviewArtifact(artifact))).toEqual(artifact);
    expect(ok(createReviewArtifact(artifactInput())).digest).toBe(artifact.digest);
    expect(ok(createReviewArtifact(artifactInput({ byteSize: 129 }))).digest).not.toBe(
      artifact.digest,
    );
    for (const kind of ["diff", "document", "plan", "test-report", "form", "custom"] as const) {
      expect(ok(createReviewArtifact(artifactInput({ kind }))).kind).toBe(kind);
    }
    for (const redaction of ["none", "partial", "full"] as const) {
      expect(ok(createReviewArtifact(artifactInput({ redaction }))).redaction).toBe(redaction);
    }
  });

  it("rejects malformed fields, unknown keys, and digest mismatches with paths", () => {
    const artifact = ok(createReviewArtifact(artifactInput()));
    expect(issuePaths(parseReviewArtifact({ ...artifact, schema: "old" }))).toContain(
      "artifact.schema",
    );
    expect(issuePaths(parseReviewArtifact({ ...artifact, kind: "brief" }))).toContain(
      "artifact.kind",
    );
    expect(issuePaths(parseReviewArtifact({ ...artifact, contentRef: "bad" }))).toContain(
      "artifact.contentRef",
    );
    expect(issuePaths(parseReviewArtifact({ ...artifact, byteSize: -1 }))).toContain(
      "artifact.byteSize",
    );
    expect(
      issuePaths(parseReviewArtifact({ ...artifact, byteSize: REVIEW_ARTIFACT_MAX_BYTES + 1 })),
    ).toContain("artifact.byteSize");
    expect(issuePaths(parseReviewArtifact({ ...artifact, mediaType: "bad\nline" }))).toContain(
      "artifact.mediaType",
    );
    expect(issuePaths(parseReviewArtifact({ ...artifact, redaction: "sometimes" }))).toContain(
      "artifact.redaction",
    );
    expect(issuePaths(parseReviewArtifact({ ...artifact, revision: 0 }))).toContain(
      "artifact.revision",
    );
    expect(issuePaths(parseReviewArtifact({ ...artifact, extra: true }))).toEqual([
      "artifact.extra",
    ]);
    expect(issuePaths(parseReviewArtifact({ ...artifact, byteSize: 129 }))).toEqual([
      "artifact.digest",
    ]);
    expect(issuePaths(parseReviewArtifact({ schema: REVIEW_ARTIFACT_SCHEMA }))).toContain(
      "artifact.kind",
    );
    expect(issuePaths(createReviewArtifact(null as unknown as ReviewArtifactInput))).toEqual([
      "artifact",
    ]);
    expect(
      issuePaths(
        createReviewArtifact({ ...artifactInput(), extra: 1 } as unknown as ReviewArtifactInput),
      ),
    ).toEqual(["artifact.extra"]);
  });

  it("keeps host facts as a separate strict block outside the digest", () => {
    const plain = ok(createReviewArtifact(artifactInput()));
    const withFacts = ok(createReviewArtifact(artifactInput({ hostFacts: hostFacts() })));
    expect(withFacts.digest).toBe(plain.digest);
    expect(withFacts.hostFacts?.facts).toEqual({ viewer: "web" });
    expect(ok(parseReviewArtifact(withFacts))).toEqual(withFacts);
    expect(
      issuePaths(parseReviewArtifact({ ...withFacts, hostFacts: { schema: "bad", facts: {} } })),
    ).toContain("artifact.hostFacts.schema");
    expect(
      issuePaths(
        parseReviewArtifact({
          ...withFacts,
          hostFacts: { schema: REVIEW_HOST_FACTS_SCHEMA, facts: { bad: undefined } },
        }),
      ),
    ).toContain("artifact.hostFacts.facts.bad");
    expect(
      issuePaths(
        createReviewArtifact(
          artifactInput({
            hostFacts: {
              schema: REVIEW_HOST_FACTS_SCHEMA,
              facts: { bad: () => 1 },
            } as unknown as ReviewHostFacts,
          }),
        ),
      )[0],
    ).toContain("artifact.hostFacts.facts.bad");
  });

  it("bumps revisions only for changed payloads and keeps prior digests addressable", () => {
    const first = ok(createReviewArtifact(artifactInput()));
    const same = ok(advanceReviewArtifact(first, artifactInput()));
    expect(same).toBe(first);
    const second = ok(advanceReviewArtifact(first, artifactInput({ byteSize: 256 })));
    expect(second.revision).toBe(2);
    expect(second.digest).not.toBe(first.digest);
    expect(ok(parseReviewArtifact(first))).toEqual(first);
    expect(resolveReviewRevisionByDigest([first, second], first.digest)).toEqual({
      ok: true,
      value: first,
    });
    expect(
      resolveReviewRevisionByDigest([first, second], second.digest, (entry) => entry.digest),
    ).toEqual({
      ok: true,
      value: second,
    });
    expect(issuePaths(resolveReviewRevisionByDigest([first, second], "f".repeat(64)))).toEqual([
      "digest",
    ]);
    expect(issuePaths(resolveReviewRevisionByDigest([first, second], "bad"))).toEqual(["digest"]);
    const conflict = { ...first, mediaType: "text/html" };
    expect(issuePaths(resolveReviewRevisionByDigest([first, conflict], first.digest))).toEqual([
      "entries[1].digest",
    ]);
    expect(ok(resolveReviewRevisionByDigest([first, { ...first }], first.digest))).toEqual(first);
    const higherRevision = { ...first, revision: 7 };
    expect(ok(resolveReviewRevisionByDigest([first, higherRevision], first.digest))).toEqual(first);
    const reverted = ok(advanceReviewArtifact(second, artifactInput()));
    expect(reverted.revision).toBe(3);
    expect(reverted.digest).toBe(first.digest);
    expect(ok(resolveReviewRevisionByDigest([first, second, reverted], first.digest))).toBe(first);
    const updatedFacts = ok(
      advanceReviewArtifact(first, artifactInput({ hostFacts: hostFacts({ refreshed: true }) })),
    );
    expect(updatedFacts.revision).toBe(first.revision);
    expect(updatedFacts.digest).toBe(first.digest);
    expect(updatedFacts.hostFacts?.facts).toEqual({ refreshed: true });
    expect(
      issuePaths(
        nextReviewRevision({ revision: 1, digest: first.digest, extra: true } as never, {}),
      ),
    ).toEqual(["previous.extra"]);
    expect(
      issuePaths(resolveReviewRevisionByDigest(null as unknown as ReviewArtifact[], first.digest)),
    ).toEqual(["entries"]);
    expect(
      failed(
        resolveReviewRevisionByDigest([{ digest: first.digest }], first.digest, () => {
          throw new Error("select");
        }),
      )[0]?.path,
    ).toBe("digest");
    expect(
      issuePaths(advanceReviewArtifact({ ...first, digest: "bad" }, artifactInput())),
    ).toContain("previous.digest");
    expect(
      issuePaths(advanceReviewArtifact(first, null as unknown as ReviewArtifactInput)),
    ).toEqual(["artifact"]);
  });

  it("implements revision arithmetic with structured validation", () => {
    const payload = { artifact: artifactInput() };
    const digest = reviewJsonDigest(payload);
    expect(ok(nextReviewRevision({ revision: 4, digest }, payload))).toEqual({
      revision: 4,
      digest,
      changed: false,
    });
    const changed = ok(
      nextReviewRevision({ revision: 4, digest }, { artifact: artifactInput({ byteSize: 1 }) }),
    );
    expect(changed.changed).toBe(true);
    expect(changed.revision).toBe(5);
    expect(changed.digest).not.toBe(digest);
    expect(issuePaths(nextReviewRevision(null as never, {}))).toEqual(["previous"]);
    expect(issuePaths(nextReviewRevision({ revision: 0, digest }, {}))).toEqual(["revision"]);
    expect(issuePaths(nextReviewRevision({ revision: 1, digest: "bad" }, {}))).toEqual(["digest"]);
    expect(issuePaths(nextReviewRevision({ revision: 1, digest }, { bad: () => 1 }))).toEqual([
      "payload.bad",
    ]);
    expect(
      issuePaths(
        nextReviewRevision({ revision: Number.MAX_SAFE_INTEGER, digest }, { payload: "changed" }),
      ),
    ).toEqual(["revision"]);
  });
});

describe("review bundle contract", () => {
  function bundleInput() {
    return {
      baseCommitRef: "main",
      headCommitRef: "head-sha",
      artifacts: [artifactRef()],
    };
  }

  it("creates a bundle, validates references, and excludes host facts from its digest", () => {
    const bundle = ok(createReviewBundle(bundleInput()));
    expect(bundle.schema).toBe(REVIEW_BUNDLE_SCHEMA);
    expect(bundle.revision).toBe(1);
    expect(bundle.bundleDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(ok(parseReviewBundle(bundle))).toEqual(bundle);
    const withFacts = ok(createReviewBundle({ ...bundleInput(), hostFacts: hostFacts() }));
    expect(withFacts.bundleDigest).toBe(bundle.bundleDigest);
    expect(ok(parseReviewBundle(withFacts)).hostFacts?.facts).toEqual({ viewer: "web" });
  });

  it("rejects malformed refs, duplicates, unknown keys, and digest mismatches", () => {
    const bundle = ok(createReviewBundle(bundleInput()));
    expect(issuePaths(parseReviewBundle({ ...bundle, baseCommitRef: "" }))).toContain(
      "bundle.baseCommitRef",
    );
    expect(issuePaths(parseReviewBundle({ ...bundle, headCommitRef: 1 }))).toContain(
      "bundle.headCommitRef",
    );
    expect(issuePaths(parseReviewBundle({ ...bundle, schema: "old" }))).toContain("bundle.schema");
    expect(issuePaths(parseReviewBundle({ ...bundle, extra: true }))).toEqual(["bundle.extra"]);
    expect(issuePaths(parseReviewBundle({ ...bundle, artifacts: "no" }))).toContain(
      "bundle.artifacts",
    );
    expect(issuePaths(parseReviewBundle({ ...bundle, revision: 0 }))).toContain("bundle.revision");
    const mismatched = { ...bundle, headCommitRef: "different" };
    expect(issuePaths(parseReviewBundle(mismatched))).toEqual(["bundle.bundleDigest"]);
    const invalidRef = {
      ...bundle,
      artifacts: [
        {
          artifactId: "",
          kind: "brief",
          contentRef: "bad",
          digest: "bad",
          revision: 0,
          extra: true,
        },
      ],
    };
    const refPaths = issuePaths(parseReviewBundle(invalidRef));
    expect(refPaths).toEqual(
      expect.arrayContaining([
        "bundle.artifacts[0].artifactId",
        "bundle.artifacts[0].kind",
        "bundle.artifacts[0].contentRef",
        "bundle.artifacts[0].digest",
        "bundle.artifacts[0].revision",
        "bundle.artifacts[0].extra",
      ]),
    );
    const duplicateId = {
      ...bundleInput(),
      artifacts: [artifactRef(), artifactRef({ contentRef: `sha256:${"d".repeat(64)}` })],
    };
    expect(issuePaths(createReviewBundle(duplicateId))).toContain("bundle.artifacts[1].artifactId");
    const duplicateRevision = {
      ...bundleInput(),
      artifacts: [artifactRef(), artifactRef({ artifactId: "diff-2" })],
    };
    expect(issuePaths(createReviewBundle(duplicateRevision))).toContain(
      "bundle.artifacts[1].contentRef",
    );
    expect(issuePaths(createReviewBundle(null as never))).toEqual(["bundle"]);
  });

  it("advances bundles with digest-based revision arithmetic", () => {
    const first = ok(createReviewBundle(bundleInput()));
    expect(ok(advanceReviewBundle(first, bundleInput()))).toBe(first);
    const second = ok(advanceReviewBundle(first, { ...bundleInput(), baseCommitRef: "next-base" }));
    expect(second.revision).toBe(2);
    expect(second.bundleDigest).not.toBe(first.bundleDigest);
    const updatedFacts = ok(
      advanceReviewBundle(first, { ...bundleInput(), hostFacts: hostFacts({ refreshed: true }) }),
    );
    expect(updatedFacts.revision).toBe(first.revision);
    expect(updatedFacts.bundleDigest).toBe(first.bundleDigest);
    expect(updatedFacts.hostFacts?.facts).toEqual({ refreshed: true });
    expect(
      ok(
        resolveReviewRevisionByDigest(
          [first, second],
          first.bundleDigest,
          (entry) => entry.bundleDigest,
        ),
      ),
    ).toBe(first);
    expect(
      issuePaths(advanceReviewBundle({ ...first, bundleDigest: "bad" }, bundleInput())),
    ).toContain("previous.bundleDigest");
  });
});

describe("review comment and tour contracts", () => {
  function commentInput(overrides: Record<string, unknown> = {}) {
    return {
      schema: REVIEW_COMMENT_SCHEMA,
      target: { kind: "file", path: "src/a.ts" },
      body: "Please fix\r\nthis.",
      author: { id: "u1", displayName: "Cafe\u0301", kind: "human" },
      ...overrides,
    };
  }

  it("normalizes comments, identity, targets, and optional suggestions", () => {
    const comment = ok(parseReviewComment(commentInput()));
    expect(comment.body).toBe("Please fix\nthis.");
    expect(comment.author.displayName).toBe("Café");
    expect(comment.suggestion).toBeUndefined();
    for (const kind of ["human", "agent", "system"] as const) {
      expect(
        ok(parseReviewComment(commentInput({ author: { id: "a", displayName: "A", kind } }))).author
          .kind,
      ).toBe(kind);
    }
    const suggestion = ok(
      parseReviewComment(commentInput({ suggestion: { replacementText: "new\r\ntext" } })),
    );
    expect(suggestion.suggestion?.replacementText).toBe("new\ntext");
    const deletion = ok(parseReviewComment(commentInput({ suggestion: { replacementText: "" } })));
    expect(deletion.suggestion?.replacementText).toBe("");
    expect(
      issuePaths(
        parseReviewComment(
          commentInput({ target: { kind: "line", path: "a", line: 9 } }),
          "comment",
          { lineCount: 3 },
        ),
      ),
    ).toEqual(["comment.target.line"]);
  });

  it("rejects malformed comments and bounds suggestion text by UTF-8 bytes", () => {
    expect(issuePaths(parseReviewComment(commentInput({ schema: "old" })))).toEqual([
      "comment.schema",
    ]);
    expect(issuePaths(parseReviewComment(commentInput({ extra: true })))).toEqual([
      "comment.extra",
    ]);
    expect(issuePaths(parseReviewComment(commentInput({ body: "" })))).toEqual(["comment.body"]);
    expect(
      issuePaths(
        parseReviewComment(commentInput({ author: { id: "u", displayName: "U", kind: "robot" } })),
      ),
    ).toEqual(["comment.author.kind"]);
    expect(
      issuePaths(
        parseReviewComment(
          commentInput({ author: { id: "u", displayName: "U", kind: "human", extra: 1 } }),
        ),
      ),
    ).toEqual(["comment.author.extra"]);
    expect(
      issuePaths(parseReviewComment(commentInput({ suggestion: { replacementText: 4 } }))),
    ).toEqual(["comment.suggestion.replacementText"]);
    expect(
      issuePaths(
        parseReviewComment(commentInput({ suggestion: { replacementText: "x", extra: 1 } })),
      ),
    ).toEqual(["comment.suggestion.extra"]);
    expect(issuePaths(parseReviewComment(null))).toEqual(["comment"]);
    const atLimit = "é".repeat(REVIEW_ARTIFACT_MAX_BYTES / 2);
    const accepted = ok(
      parseReviewComment(commentInput({ suggestion: { replacementText: atLimit } })),
    );
    expect(accepted.suggestion?.replacementText).toBe(atLimit);
    const overLimit = `${atLimit}é`;
    expect(
      issuePaths(parseReviewComment(commentInput({ suggestion: { replacementText: overLimit } }))),
    ).toEqual(["comment.suggestion.replacementText"]);
  });

  function tourStep(order: number, overrides: Record<string, unknown> = {}) {
    return {
      schema: REVIEW_TOUR_STEP_SCHEMA,
      order,
      title: `Step ${order}`,
      narration: "Read\r\nthis.",
      target: { kind: "file", path: "src/a.ts" },
      ...overrides,
    };
  }

  it("validates ordered tour steps and normalized focus", () => {
    const steps = ok(
      parseReviewTourSteps([
        tourStep(1),
        tourStep(3, { focus: "header", target: { kind: "section", path: "a.md", heading: "H" } }),
      ]),
    );
    expect(steps.map((step) => step.order)).toEqual([1, 3]);
    expect(steps[0]?.narration).toBe("Read\nthis.");
    expect(steps[1]?.focus).toBe("header");
    expect(issuePaths(parseReviewTourSteps("no"))).toEqual(["tour"]);
    expect(issuePaths(parseReviewTourSteps([tourStep(1), tourStep(1)]))).toEqual(["tour[1].order"]);
    expect(issuePaths(parseReviewTourSteps([tourStep(2), tourStep(1)]))).toEqual(["tour[1].order"]);
    expect(issuePaths(parseReviewTourSteps([tourStep(0)]))).toEqual(["tour[0].order"]);
    expect(issuePaths(parseReviewTourSteps([tourStep(1, { focus: "" })]))).toEqual([
      "tour[0].focus",
    ]);
    expect(issuePaths(parseReviewTourSteps([tourStep(1, { schema: "old" })]))).toEqual([
      "tour[0].schema",
    ]);
    expect(issuePaths(parseReviewTourSteps([tourStep(1, { extra: true })]))).toEqual([
      "tour[0].extra",
    ]);
    expect(
      issuePaths(parseReviewTourSteps([tourStep(1, { target: { kind: "nope", path: "a" } })])),
    ).toEqual(["tour[0].target.kind"]);
    expect(issuePaths(parseReviewTourSteps([tourStep(1, { narration: 1 })]))).toEqual([
      "tour[0].narration",
    ]);
  });
});

describe("review brief contract", () => {
  function blocks(): ReviewBriefBlock[] {
    return [
      { kind: "paragraph" as const, text: "Summary\r\ntext" },
      { kind: "heading" as const, text: "Heading" },
      {
        kind: "figure" as const,
        caption: "Diagram",
        contentRef: CONTENT_REF,
        digest: ARTIFACT_DIGEST,
        mediaType: "image/png",
        byteSize: 1024,
      },
    ];
  }

  it("creates briefs with a figure presentation digest", () => {
    const brief = ok(createReviewBrief({ blocks: blocks() }));
    expect(brief.schema).toBe(REVIEW_BRIEF_SCHEMA);
    expect(brief.revision).toBe(1);
    expect(brief.blocks[0]).toEqual({ kind: "paragraph", text: "Summary\ntext" });
    expect(brief.presentationDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(ok(parseReviewBrief(brief))).toEqual(brief);
    const withFacts = ok(createReviewBrief({ blocks: blocks(), hostFacts: hostFacts() }));
    expect(withFacts.presentationDigest).toBe(brief.presentationDigest);
    const changedFigure = blocks();
    changedFigure[2] = {
      kind: "figure",
      caption: "Diagram",
      contentRef: CONTENT_REF,
      digest: ARTIFACT_DIGEST,
      mediaType: "image/png",
      byteSize: 1025,
    };
    expect(ok(createReviewBrief({ blocks: changedFigure })).presentationDigest).not.toBe(
      brief.presentationDigest,
    );
  });

  it("rejects malformed brief blocks and digest mismatches", () => {
    const brief = ok(createReviewBrief({ blocks: blocks() }));
    expect(issuePaths(parseReviewBrief({ ...brief, schema: "old" }))).toContain("brief.schema");
    expect(issuePaths(parseReviewBrief({ ...brief, revision: 0 }))).toContain("brief.revision");
    expect(issuePaths(parseReviewBrief({ ...brief, extra: true }))).toEqual(["brief.extra"]);
    expect(issuePaths(parseReviewBrief({ ...brief, blocks: "no" }))).toContain("brief.blocks");
    expect(issuePaths(parseReviewBrief({ ...brief, presentationDigest: "bad" }))).toContain(
      "brief.presentationDigest",
    );
    expect(
      issuePaths(parseReviewBrief({ ...brief, blocks: [{ kind: "paragraph", text: "other" }] })),
    ).toEqual(["brief.presentationDigest"]);
    expect(
      issuePaths(
        parseReviewBrief({ ...brief, blocks: [{ kind: "paragraph", text: "x", extra: 1 }] }),
      ),
    ).toEqual(["brief.blocks[0].extra"]);
    expect(issuePaths(parseReviewBrief({ ...brief, blocks: [{ kind: "unknown" }] }))).toEqual([
      "brief.blocks[0].kind",
    ]);
    const badFigure = [
      {
        kind: "figure",
        caption: "Diagram",
        contentRef: "bad",
        digest: "bad",
        mediaType: "",
        byteSize: -1,
      },
    ];
    expect(issuePaths(parseReviewBrief({ ...brief, blocks: badFigure }))).toEqual(
      expect.arrayContaining([
        "brief.blocks[0].contentRef",
        "brief.blocks[0].digest",
        "brief.blocks[0].mediaType",
        "brief.blocks[0].byteSize",
      ]),
    );
    expect(issuePaths(parseReviewBrief(null))).toEqual(["brief"]);
    expect(issuePaths(createReviewBrief(null as never))).toEqual(["brief"]);
    expect(issuePaths(createReviewBrief({ blocks: blocks(), extra: 1 } as never))).toEqual([
      "brief.extra",
    ]);
    expect(
      issuePaths(createReviewBrief({ blocks: [{ kind: "paragraph", text: "" }] } as never)),
    ).toEqual(["brief.blocks[0].text"]);
    expect(
      issuePaths(parseReviewBrief({ ...brief, hostFacts: { schema: "bad", facts: {} } })),
    ).toContain("brief.hostFacts.schema");
  });

  it("advances briefs only when the presentation payload changes", () => {
    const first = ok(createReviewBrief({ blocks: blocks() }));
    expect(ok(advanceReviewBrief(first, { blocks: blocks() }))).toBe(first);
    const next = ok(
      advanceReviewBrief(first, {
        blocks: [...blocks(), { kind: "paragraph", text: "More" }],
      }),
    );
    expect(next.revision).toBe(2);
    expect(next.presentationDigest).not.toBe(first.presentationDigest);
    const updatedFacts = ok(
      advanceReviewBrief(first, { blocks: blocks(), hostFacts: hostFacts({ refreshed: true }) }),
    );
    expect(updatedFacts.revision).toBe(first.revision);
    expect(updatedFacts.presentationDigest).toBe(first.presentationDigest);
    expect(updatedFacts.hostFacts?.facts).toEqual({ refreshed: true });
    expect(
      issuePaths(advanceReviewBrief({ ...first, presentationDigest: "bad" }, { blocks: blocks() })),
    ).toContain("previous.presentationDigest");
    expect(
      issuePaths(advanceReviewBrief(first, { blocks: [] as never[], extra: 1 } as never)),
    ).toEqual(["brief.extra"]);
  });

  it("supports optional figure block ids with uniqueness and digest sensitivity", () => {
    const withId = blocks();
    withId[2] = {
      ...(withId[2] as Extract<ReviewBriefBlock, { kind: "figure" }>),
      blockId: "fig-1",
    };
    const brief = ok(createReviewBrief({ blocks: withId }));
    const figure = brief.blocks[2];
    expect(figure).toMatchObject({ kind: "figure", blockId: "fig-1" });
    expect(
      reviewFigureBlockText(figure as Extract<ReviewBriefBlock, { kind: "figure" }>),
    ).toContain("Block id: fig-1");
    expect(brief.blocks[1]).not.toHaveProperty("blockId");
    expect(brief.presentationDigest).not.toBe(
      ok(createReviewBrief({ blocks: blocks() })).presentationDigest,
    );
    expect(ok(parseReviewBrief(brief))).toEqual(brief);
    const renamed = blocks();
    renamed[2] = {
      ...(renamed[2] as Extract<ReviewBriefBlock, { kind: "figure" }>),
      blockId: "fig-2",
    };
    expect(ok(createReviewBrief({ blocks: renamed })).presentationDigest).not.toBe(
      brief.presentationDigest,
    );
    const duplicate = blocks();
    duplicate[2] = {
      ...(duplicate[2] as Extract<ReviewBriefBlock, { kind: "figure" }>),
      blockId: "fig-1",
    };
    duplicate.push({ ...(duplicate[2] as Extract<ReviewBriefBlock, { kind: "figure" }>) });
    expect(issuePaths(createReviewBrief({ blocks: duplicate }))).toContain(
      "brief.blocks[3].blockId",
    );
    expect(issuePaths(parseReviewBrief({ ...brief, blocks: duplicate }))).toContain(
      "brief.blocks[3].blockId",
    );
    expect(
      issuePaths(
        parseReviewBriefFigureBlock({
          ...(blocks()[2] as Extract<ReviewBriefBlock, { kind: "figure" }>),
          blockId: "bad id",
        }),
      ),
    ).toEqual(["figure.blockId"]);
  });
});
