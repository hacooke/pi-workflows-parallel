/**
 * Shared review artifact kind vocabulary.
 *
 * The review store CHECK constraint pins this list. Workflows, storage, and
 * viewers must all read this one list instead of keeping their own copy, so a
 * vocabulary change reaches the DDL and every consumer together.
 */
export const REVIEW_ARTIFACT_KINDS = [
  "diff",
  "document",
  "plan",
  "test-report",
  "form",
  "custom",
] as const;

export type ReviewArtifactKind = (typeof REVIEW_ARTIFACT_KINDS)[number];

/** Guard for a review artifact kind. */
export function isReviewArtifactKind(value: unknown): value is ReviewArtifactKind {
  return (REVIEW_ARTIFACT_KINDS as readonly unknown[]).includes(value);
}

function reviewArtifactKindSqlList(): string {
  return REVIEW_ARTIFACT_KINDS.map((kind) => `'${kind}'`).join(", ");
}

/** SQL predicate for a review artifact kind column, pinned to the list. */
export const REVIEW_ARTIFACT_KIND_CHECK_SQL = `kind IN (${reviewArtifactKindSqlList()})`;

/** Review store CHECK constraint helper for a review artifact kind column. */
export function reviewArtifactKindCheck(column = "kind"): string {
  return `CHECK (${column} IN (${reviewArtifactKindSqlList()}))`;
}

/** Review artifact redaction markers. */
export const REVIEW_ARTIFACT_REDACTIONS = ["none", "partial", "full"] as const;
export type ReviewArtifactRedaction = (typeof REVIEW_ARTIFACT_REDACTIONS)[number];

/** Guard for a review artifact redaction marker. */
export function isReviewArtifactRedaction(value: unknown): value is ReviewArtifactRedaction {
  return (REVIEW_ARTIFACT_REDACTIONS as readonly unknown[]).includes(value);
}

/** Review comment author kinds. */
export const REVIEW_AUTHOR_KINDS = ["human", "agent", "system"] as const;
export type ReviewAuthorKind = (typeof REVIEW_AUTHOR_KINDS)[number];

/** Guard for a review comment author kind. */
export function isReviewAuthorKind(value: unknown): value is ReviewAuthorKind {
  return (REVIEW_AUTHOR_KINDS as readonly unknown[]).includes(value);
}

/** Diff line kinds. */
export const REVIEW_DIFF_LINE_KINDS = ["context", "add", "remove"] as const;
export type ReviewDiffLineKind = (typeof REVIEW_DIFF_LINE_KINDS)[number];

/** Guard for a diff line kind. */
export function isReviewDiffLineKind(value: unknown): value is ReviewDiffLineKind {
  return (REVIEW_DIFF_LINE_KINDS as readonly unknown[]).includes(value);
}

/** Test report entry statuses. */
export const REVIEW_TEST_STATUSES = ["pass", "fail", "skipped"] as const;
export type ReviewTestStatus = (typeof REVIEW_TEST_STATUSES)[number];

/** Guard for a test report entry status. */
export function isReviewTestStatus(value: unknown): value is ReviewTestStatus {
  return (REVIEW_TEST_STATUSES as readonly unknown[]).includes(value);
}
