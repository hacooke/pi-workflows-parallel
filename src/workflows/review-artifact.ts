import {
  isReviewArtifactKind,
  isReviewArtifactRedaction,
  isReviewAuthorKind,
  type ReviewArtifactKind,
  type ReviewArtifactRedaction,
  type ReviewAuthorKind,
} from "../state/review.js";
import {
  REVIEW_CONTENT_REF_PATTERN,
  REVIEW_DIGEST_PATTERN,
  collectReviewCanonicalIssues,
  hasReviewField,
  isReviewPlainRecord,
  normalizeReviewText,
  parseReviewInteger,
  reviewArray,
  reviewArrayItem,
  reviewFailed,
  reviewField,
  reviewIndexPath,
  reviewIntegerField,
  reviewJsonDigest,
  reviewJsonDigestAt,
  reviewOk,
  reviewTextByteLength,
  reviewTextField,
  requireReviewSchemaField,
  strictReviewRecord,
  type ReviewIssue,
  type ReviewJsonValue,
  type ReviewParseResult,
} from "./review-canonical.js";
import {
  normalizeReviewTargetAt,
  type ReviewTarget,
  type ReviewTargetOptions,
} from "./review-target.js";

export const REVIEW_ARTIFACT_SCHEMA = "pi-workflows.review-artifact.v1";
export const REVIEW_BUNDLE_SCHEMA = "pi-workflows.review-bundle.v1";
export const REVIEW_TOUR_STEP_SCHEMA = "pi-workflows.review-tour-step.v1";
export const REVIEW_COMMENT_SCHEMA = "pi-workflows.review-comment.v1";
export const REVIEW_UNANCHORED_COMMENT_SCHEMA = "pi-workflows.review-comment-unanchored.v1";
export const REVIEW_BRIEF_SCHEMA = "pi-workflows.review-brief.v1";
export const REVIEW_HOST_FACTS_SCHEMA = "pi-workflows.review-host-facts.v1";
export const REVIEW_ARTIFACT_MAX_BYTES = 5 * 1024 * 1024;

export type ReviewHostFacts = {
  schema: typeof REVIEW_HOST_FACTS_SCHEMA;
  facts: ReviewJsonValue;
};

export type ReviewArtifact = {
  schema: typeof REVIEW_ARTIFACT_SCHEMA;
  kind: ReviewArtifactKind;
  contentRef: string;
  digest: string;
  revision: number;
  byteSize: number;
  mediaType: string;
  redaction: ReviewArtifactRedaction;
  hostFacts?: ReviewHostFacts;
};

export type ReviewArtifactInput = {
  kind: ReviewArtifactKind;
  contentRef: string;
  byteSize: number;
  mediaType: string;
  redaction: ReviewArtifactRedaction;
  hostFacts?: ReviewHostFacts;
};

export type ReviewArtifactRef = {
  artifactId: string;
  kind: ReviewArtifactKind;
  contentRef: string;
  digest: string;
  revision: number;
};

export type ReviewBundle = {
  schema: typeof REVIEW_BUNDLE_SCHEMA;
  baseCommitRef: string;
  headCommitRef: string;
  bundleDigest: string;
  revision: number;
  artifacts: ReviewArtifactRef[];
  hostFacts?: ReviewHostFacts;
};

export type ReviewBundleInput = {
  baseCommitRef: string;
  headCommitRef: string;
  artifacts: ReviewArtifactRef[];
  hostFacts?: ReviewHostFacts;
};

export type ReviewRevisionPointer = { revision: number; digest: string };
export type ReviewNextRevision = ReviewRevisionPointer & { changed: boolean };

type ArtifactPayload = {
  kind: ReviewArtifactKind;
  contentRef: string;
  byteSize: number;
  mediaType: string;
  redaction: ReviewArtifactRedaction;
};

type BundlePayload = {
  baseCommitRef: string;
  headCommitRef: string;
  artifacts: ReviewArtifactRef[];
};

export function parseReviewContentRef(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): string | undefined {
  if (typeof value !== "string" || !REVIEW_CONTENT_REF_PATTERN.test(value)) {
    issues.push({ path, message: "Expected a content reference sha256:<64-hex>" });
    return undefined;
  }
  return value;
}

export function parseReviewDigestValue(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): string | undefined {
  if (typeof value !== "string" || !REVIEW_DIGEST_PATTERN.test(value)) {
    issues.push({ path, message: "Expected a lowercase 64-hex digest" });
    return undefined;
  }
  return value;
}

export function parseReviewByteSize(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): number | undefined {
  return parseReviewInteger(value, path, issues, { min: 0, max: REVIEW_ARTIFACT_MAX_BYTES });
}

export function validateReviewHostFacts(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): ReviewHostFacts | undefined {
  const record = strictReviewRecord(value, path, ["schema", "facts"], [], issues);
  if (record === undefined) return undefined;
  const schemaOk = requireReviewSchemaField(record, path, REVIEW_HOST_FACTS_SCHEMA, issues);
  const facts = reviewField(record, "facts", path, issues);
  const factIssues =
    facts === undefined ? [] : collectReviewCanonicalIssues(facts, `${path}.facts`);
  issues.push(...factIssues);
  if (!schemaOk || factIssues.length > 0 || facts === undefined) return undefined;
  return { schema: REVIEW_HOST_FACTS_SCHEMA, facts: facts as ReviewJsonValue };
}

/** Parse an optional hostFacts field on any review contract record. */
export function parseOptionalReviewHostFacts(
  record: Record<string, unknown>,
  path: string,
  issues: ReviewIssue[],
): { present: boolean; value?: ReviewHostFacts } {
  if (!hasReviewField(record, "hostFacts", path, issues)) return { present: false };
  const value = validateReviewHostFacts(
    reviewField(record, "hostFacts", path, issues),
    `${path}.hostFacts`,
    issues,
  );
  return value === undefined ? { present: false } : { present: true, value };
}

function artifactDigestInput(payload: ArtifactPayload): Record<string, unknown> {
  return {
    schema: REVIEW_ARTIFACT_SCHEMA,
    kind: payload.kind,
    contentRef: payload.contentRef,
    byteSize: payload.byteSize,
    mediaType: payload.mediaType,
    redaction: payload.redaction,
  };
}

function bundleDigestInput(payload: BundlePayload): Record<string, unknown> {
  return {
    schema: REVIEW_BUNDLE_SCHEMA,
    baseCommitRef: payload.baseCommitRef,
    headCommitRef: payload.headCommitRef,
    artifacts: payload.artifacts,
  };
}

function validateArtifactPayload(
  record: Record<string, unknown>,
  path: string,
  issues: ReviewIssue[],
): ArtifactPayload | undefined {
  const kindValue = reviewField(record, "kind", path, issues);
  const kind = isReviewArtifactKind(kindValue) ? kindValue : undefined;
  if (kind === undefined) {
    issues.push({ path: `${path}.kind`, message: `Unknown review artifact kind` });
  }
  const contentRef = parseReviewContentRef(
    reviewField(record, "contentRef", path, issues),
    `${path}.contentRef`,
    issues,
  );
  const byteSize = parseReviewByteSize(
    reviewField(record, "byteSize", path, issues),
    `${path}.byteSize`,
    issues,
  );
  const mediaType = reviewTextField(record, "mediaType", path, issues);
  const redactionValue = reviewField(record, "redaction", path, issues);
  const redaction = isReviewArtifactRedaction(redactionValue) ? redactionValue : undefined;
  if (redaction === undefined) {
    issues.push({ path: `${path}.redaction`, message: "Unknown review redaction marker" });
  }
  if (
    kind === undefined ||
    contentRef === undefined ||
    byteSize === undefined ||
    mediaType === undefined ||
    redaction === undefined
  ) {
    return undefined;
  }
  return { kind, contentRef, byteSize, mediaType, redaction };
}

function normalizeArtifactInput(
  input: unknown,
  path: string,
  issues: ReviewIssue[],
):
  | { payload: ArtifactPayload; hostFacts: { present: boolean; value?: ReviewHostFacts } }
  | undefined {
  const record = strictReviewRecord(
    input,
    path,
    ["kind", "contentRef", "byteSize", "mediaType", "redaction"],
    ["hostFacts"],
    issues,
  );
  if (record === undefined) return undefined;
  const payload = validateArtifactPayload(record, path, issues);
  const hostFacts = parseOptionalReviewHostFacts(record, path, issues);
  if (payload === undefined || issues.length > 0) return undefined;
  return { payload, hostFacts };
}

export function parseReviewArtifact(
  value: unknown,
  path = "artifact",
): ReviewParseResult<ReviewArtifact> {
  const issues: ReviewIssue[] = [];
  const artifact = parseReviewArtifactAt(value, path, issues);
  if (artifact === undefined || issues.length > 0) {
    return reviewFailed(issues);
  }
  return reviewOk(artifact);
}

function parseReviewArtifactAt(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): ReviewArtifact | undefined {
  const record = strictReviewRecord(
    value,
    path,
    ["schema", "kind", "contentRef", "digest", "revision", "byteSize", "mediaType", "redaction"],
    ["hostFacts"],
    issues,
  );
  if (record === undefined) return undefined;
  const schemaOk = requireReviewSchemaField(record, path, REVIEW_ARTIFACT_SCHEMA, issues);
  const payload = validateArtifactPayload(record, path, issues);
  const digest = parseReviewDigestValue(
    reviewField(record, "digest", path, issues),
    `${path}.digest`,
    issues,
  );
  const revision = reviewIntegerField(record, "revision", path, issues, { min: 1 });
  const hostFacts = parseOptionalReviewHostFacts(record, path, issues);
  if (!schemaOk || payload === undefined || digest === undefined || revision === undefined) {
    return undefined;
  }
  const expected = reviewJsonDigest(artifactDigestInput(payload));
  if (expected !== digest) {
    issues.push({
      path: `${path}.digest`,
      message: `Artifact digest does not match its payload; expected ${expected}`,
    });
    return undefined;
  }
  if (issues.length > 0) return undefined;
  return {
    schema: REVIEW_ARTIFACT_SCHEMA,
    ...payload,
    digest,
    revision,
    ...(hostFacts.present && hostFacts.value !== undefined ? { hostFacts: hostFacts.value } : {}),
  };
}

export function createReviewArtifact(
  input: ReviewArtifactInput,
): ReviewParseResult<ReviewArtifact> {
  const issues: ReviewIssue[] = [];
  const normalized = normalizeArtifactInput(input, "artifact", issues);
  if (normalized === undefined || issues.length > 0) {
    return reviewFailed(issues);
  }
  const digest = reviewJsonDigest(artifactDigestInput(normalized.payload));
  const artifact: ReviewArtifact = {
    schema: REVIEW_ARTIFACT_SCHEMA,
    ...normalized.payload,
    digest,
    revision: 1,
    ...(normalized.hostFacts.present && normalized.hostFacts.value !== undefined
      ? { hostFacts: normalized.hostFacts.value }
      : {}),
  };
  return parseReviewArtifact(artifact);
}

function validateRevisionPointer(
  value: unknown,
  issues: ReviewIssue[],
): ReviewRevisionPointer | undefined {
  const record = strictReviewRecord(value, "previous", ["revision", "digest"], [], issues);
  if (record === undefined) return undefined;
  const revision = parseReviewInteger(
    reviewField(record, "revision", "previous", issues),
    "revision",
    issues,
    { min: 1 },
  );
  const digest = parseReviewDigestValue(
    reviewField(record, "digest", "previous", issues),
    "digest",
    issues,
  );
  if (revision === undefined || digest === undefined) return undefined;
  return { revision, digest };
}

/** Revision arithmetic over a payload digest: unchanged payload keeps the revision. */
export function nextReviewRevision(
  previous: ReviewRevisionPointer,
  payload: unknown,
): ReviewParseResult<ReviewNextRevision> {
  const issues: ReviewIssue[] = [];
  const pointer = validateRevisionPointer(previous, issues);
  if (pointer === undefined || issues.length > 0) return reviewFailed(issues);
  const digestResult = reviewJsonDigestAt(payload, "payload");
  if (!digestResult.ok) return reviewFailed(digestResult.issues);
  const digest = digestResult.value;
  if (digest === pointer.digest) {
    return reviewOk({ revision: pointer.revision, digest, changed: false });
  }
  if (!Number.isSafeInteger(pointer.revision + 1)) {
    issues.push({ path: "revision", message: "Review revision overflow" });
    return reviewFailed(issues);
  }
  return reviewOk({ revision: pointer.revision + 1, digest, changed: true });
}

function advanceHostFactsOnly<T extends { hostFacts?: ReviewHostFacts }>(
  previous: T,
  hostFacts: { present: boolean; value?: ReviewHostFacts },
  path: string,
  parse: (value: unknown, path?: string) => ReviewParseResult<T>,
): ReviewParseResult<T> {
  if (!hostFacts.present || hostFacts.value === undefined) return reviewOk(previous);
  return parse({ ...previous, hostFacts: hostFacts.value }, path);
}

export function advanceReviewArtifact(
  previous: ReviewArtifact,
  input: ReviewArtifactInput,
): ReviewParseResult<ReviewArtifact> {
  const issues: ReviewIssue[] = [];
  const previousIssues: ReviewIssue[] = [];
  const existing = parseReviewArtifactAt(previous, "previous", previousIssues);
  if (existing === undefined) return reviewFailed(previousIssues);
  const normalized = normalizeArtifactInput(input, "artifact", issues);
  if (normalized === undefined || issues.length > 0) return reviewFailed(issues);
  const next = nextReviewRevision(
    { revision: previous.revision, digest: previous.digest },
    artifactDigestInput(normalized.payload),
  );
  if (!next.ok) return next;
  if (!next.value.changed) {
    return advanceHostFactsOnly(previous, normalized.hostFacts, "artifact", parseReviewArtifact);
  }
  return parseReviewArtifact({
    schema: REVIEW_ARTIFACT_SCHEMA,
    ...normalized.payload,
    digest: next.value.digest,
    revision: next.value.revision,
    ...(normalized.hostFacts.present && normalized.hostFacts.value !== undefined
      ? { hostFacts: normalized.hostFacts.value }
      : {}),
  });
}

function parseArtifactRefAt(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): ReviewArtifactRef | undefined {
  const record = strictReviewRecord(
    value,
    path,
    ["artifactId", "kind", "contentRef", "digest", "revision"],
    [],
    issues,
  );
  if (record === undefined) return undefined;
  const artifactId = reviewTextField(record, "artifactId", path, issues);
  const kindValue = reviewField(record, "kind", path, issues);
  const kind = isReviewArtifactKind(kindValue) ? kindValue : undefined;
  if (kind === undefined) {
    issues.push({ path: `${path}.kind`, message: "Unknown review artifact kind" });
  }
  const contentRef = parseReviewContentRef(
    reviewField(record, "contentRef", path, issues),
    `${path}.contentRef`,
    issues,
  );
  const digest = parseReviewDigestValue(
    reviewField(record, "digest", path, issues),
    `${path}.digest`,
    issues,
  );
  const revision = reviewIntegerField(record, "revision", path, issues, { min: 1 });
  if (
    artifactId === undefined ||
    kind === undefined ||
    contentRef === undefined ||
    digest === undefined ||
    revision === undefined
  ) {
    return undefined;
  }
  return { artifactId, kind, contentRef, digest, revision };
}

function validateBundlePayload(
  record: Record<string, unknown>,
  path: string,
  issues: ReviewIssue[],
): BundlePayload | undefined {
  const baseCommitRef = reviewTextField(record, "baseCommitRef", path, issues);
  const headCommitRef = reviewTextField(record, "headCommitRef", path, issues);
  const rawArtifacts = reviewArray(
    reviewField(record, "artifacts", path, issues),
    `${path}.artifacts`,
    issues,
  );
  if (rawArtifacts === undefined) return undefined;
  const artifacts: ReviewArtifactRef[] = [];
  const ids = new Set<string>();
  const revisions = new Set<string>();
  const artifactsPath = `${path}.artifacts`;
  for (let index = 0; index < rawArtifacts.length; index += 1) {
    const itemPath = reviewIndexPath(artifactsPath, index);
    const item = reviewArrayItem(rawArtifacts, index, artifactsPath, issues);
    const ref = parseArtifactRefAt(item, itemPath, issues);
    if (ref === undefined) continue;
    if (ids.has(ref.artifactId)) {
      issues.push({ path: `${itemPath}.artifactId`, message: "Duplicate artifact id" });
    }
    ids.add(ref.artifactId);
    const revisionKey = `${ref.contentRef}\u0000${ref.revision}`;
    if (revisions.has(revisionKey)) {
      issues.push({
        path: `${itemPath}.contentRef`,
        message: "Duplicate content reference and revision",
      });
    }
    revisions.add(revisionKey);
    artifacts.push(ref);
  }
  if (baseCommitRef === undefined || headCommitRef === undefined) return undefined;
  return { baseCommitRef, headCommitRef, artifacts };
}

function normalizeBundleInput(
  input: unknown,
  path: string,
  issues: ReviewIssue[],
):
  | { payload: BundlePayload; hostFacts: { present: boolean; value?: ReviewHostFacts } }
  | undefined {
  const record = strictReviewRecord(
    input,
    path,
    ["baseCommitRef", "headCommitRef", "artifacts"],
    ["hostFacts"],
    issues,
  );
  if (record === undefined) return undefined;
  const payload = validateBundlePayload(record, path, issues);
  const hostFacts = parseOptionalReviewHostFacts(record, path, issues);
  if (payload === undefined || issues.length > 0) return undefined;
  return { payload, hostFacts };
}

export function parseReviewBundle(
  value: unknown,
  path = "bundle",
): ReviewParseResult<ReviewBundle> {
  const issues: ReviewIssue[] = [];
  const bundle = parseReviewBundleAt(value, path, issues);
  if (bundle === undefined || issues.length > 0) {
    return reviewFailed(issues);
  }
  return reviewOk(bundle);
}

function parseReviewBundleAt(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): ReviewBundle | undefined {
  const record = strictReviewRecord(
    value,
    path,
    ["schema", "baseCommitRef", "headCommitRef", "bundleDigest", "revision", "artifacts"],
    ["hostFacts"],
    issues,
  );
  if (record === undefined) return undefined;
  const schemaOk = requireReviewSchemaField(record, path, REVIEW_BUNDLE_SCHEMA, issues);
  const payload = validateBundlePayload(record, path, issues);
  const bundleDigest = parseReviewDigestValue(
    reviewField(record, "bundleDigest", path, issues),
    `${path}.bundleDigest`,
    issues,
  );
  const revision = reviewIntegerField(record, "revision", path, issues, { min: 1 });
  const hostFacts = parseOptionalReviewHostFacts(record, path, issues);
  if (!schemaOk || payload === undefined || bundleDigest === undefined || revision === undefined) {
    return undefined;
  }
  const expected = reviewJsonDigest(bundleDigestInput(payload));
  if (expected !== bundleDigest) {
    issues.push({
      path: `${path}.bundleDigest`,
      message: `Bundle digest does not match its payload; expected ${expected}`,
    });
    return undefined;
  }
  if (issues.length > 0) return undefined;
  return {
    schema: REVIEW_BUNDLE_SCHEMA,
    ...payload,
    bundleDigest,
    revision,
    ...(hostFacts.present && hostFacts.value !== undefined ? { hostFacts: hostFacts.value } : {}),
  };
}

export function createReviewBundle(input: ReviewBundleInput): ReviewParseResult<ReviewBundle> {
  const issues: ReviewIssue[] = [];
  const normalized = normalizeBundleInput(input, "bundle", issues);
  if (normalized === undefined || issues.length > 0) {
    return reviewFailed(issues);
  }
  const bundleDigest = reviewJsonDigest(bundleDigestInput(normalized.payload));
  const bundle: ReviewBundle = {
    schema: REVIEW_BUNDLE_SCHEMA,
    ...normalized.payload,
    bundleDigest,
    revision: 1,
    ...(normalized.hostFacts.present && normalized.hostFacts.value !== undefined
      ? { hostFacts: normalized.hostFacts.value }
      : {}),
  };
  return parseReviewBundle(bundle);
}

export function advanceReviewBundle(
  previous: ReviewBundle,
  input: ReviewBundleInput,
): ReviewParseResult<ReviewBundle> {
  const previousIssues: ReviewIssue[] = [];
  const issues: ReviewIssue[] = [];
  const existing = parseReviewBundleAt(previous, "previous", previousIssues);
  if (existing === undefined) return reviewFailed(previousIssues);
  const normalized = normalizeBundleInput(input, "bundle", issues);
  if (normalized === undefined || issues.length > 0) return reviewFailed(issues);
  const next = nextReviewRevision(
    { revision: previous.revision, digest: previous.bundleDigest },
    bundleDigestInput(normalized.payload),
  );
  if (!next.ok) return next;
  if (!next.value.changed) {
    return advanceHostFactsOnly(previous, normalized.hostFacts, "bundle", parseReviewBundle);
  }
  return parseReviewBundle({
    schema: REVIEW_BUNDLE_SCHEMA,
    ...normalized.payload,
    bundleDigest: next.value.digest,
    revision: next.value.revision,
    ...(normalized.hostFacts.present && normalized.hostFacts.value !== undefined
      ? { hostFacts: normalized.hostFacts.value }
      : {}),
  });
}

function defaultReviewDigestSelector(entry: unknown): unknown {
  if (typeof entry !== "object" || entry === null) return undefined;
  try {
    return (entry as { digest?: unknown }).digest;
  } catch {
    return undefined;
  }
}

/** Resolve one stored revision by digest; conflicting duplicates are rejected. */
export function resolveReviewRevisionByDigest<T>(
  entries: readonly T[],
  digest: string,
  select: (entry: T) => unknown = defaultReviewDigestSelector,
): ReviewParseResult<T> {
  const issues: ReviewIssue[] = [];
  parseReviewDigestValue(digest, "digest", issues);
  if (issues.length > 0) return reviewFailed(issues);
  if (!Array.isArray(entries)) {
    issues.push({ path: "entries", message: "Expected an array" });
    return reviewFailed(issues);
  }
  const matches: Array<{ entry: T; index: number }> = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index] as T;
    let selected: unknown;
    try {
      selected = select(entry);
    } catch {
      selected = undefined;
    }
    if (selected === digest) matches.push({ entry, index });
  }
  if (matches.length === 0) {
    issues.push({ path: "digest", message: "Unknown review revision digest" });
    return reviewFailed(issues);
  }
  const first = matches[0] as { entry: T; index: number };
  if (matches.length > 1 && hasConflictingMatches(matches)) {
    issues.push({
      path: `entries[${matches[1]?.index ?? 0}].digest`,
      message: "Conflicting duplicate review revision digest",
    });
    return reviewFailed(issues);
  }
  return reviewOk(first.entry);
}

function revisionComparableEntry(entry: unknown): unknown {
  if (!isReviewPlainRecord(entry)) return entry;
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(entry)) {
    if (key === "revision") continue;
    copy[key] = entry[key];
  }
  return copy;
}

function hasConflictingMatches(matches: ReadonlyArray<{ entry: unknown; index: number }>): boolean {
  let firstDigest: string;
  try {
    const firstResult = reviewJsonDigestAt(
      revisionComparableEntry(matches[0]?.entry),
      "entries[0]",
    );
    if (!firstResult.ok) return true;
    firstDigest = firstResult.value;
  } catch {
    return true;
  }
  for (let index = 1; index < matches.length; index += 1) {
    const match = matches[index];
    try {
      const result = reviewJsonDigestAt(
        revisionComparableEntry(match?.entry),
        `entries[${match?.index ?? index}]`,
      );
      if (!result.ok || result.value !== firstDigest) return true;
    } catch {
      return true;
    }
  }
  return false;
}

export type ReviewAuthor = {
  id: string;
  displayName: string;
  kind: ReviewAuthorKind;
};

export type ReviewSuggestion = { replacementText: string };

export type ReviewComment = {
  schema: typeof REVIEW_COMMENT_SCHEMA;
  target: ReviewTarget;
  body: string;
  author: ReviewAuthor;
  suggestion?: ReviewSuggestion;
};

export type ReviewUnanchoredComment = {
  schema: typeof REVIEW_UNANCHORED_COMMENT_SCHEMA;
  body: string;
  author: ReviewAuthor;
  suggestion?: ReviewSuggestion;
};

export type ReviewCheckpointComment = ReviewComment | ReviewUnanchoredComment;

function parseReviewAuthorAt(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): ReviewAuthor | undefined {
  const record = strictReviewRecord(value, path, ["id", "displayName", "kind"], [], issues);
  if (record === undefined) return undefined;
  const id = reviewTextField(record, "id", path, issues);
  const displayName = reviewTextField(record, "displayName", path, issues);
  const kindValue = reviewField(record, "kind", path, issues);
  const kind = isReviewAuthorKind(kindValue) ? kindValue : undefined;
  if (kind === undefined) {
    issues.push({ path: `${path}.kind`, message: "Unknown review author kind" });
  }
  if (id === undefined || displayName === undefined || kind === undefined) return undefined;
  return { id, displayName, kind };
}

function parseReviewSuggestionAt(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): ReviewSuggestion | undefined {
  const record = strictReviewRecord(value, path, ["replacementText"], [], issues);
  if (record === undefined) return undefined;
  const replacementText = normalizeReviewText(
    reviewField(record, "replacementText", path, issues),
    `${path}.replacementText`,
    issues,
    { allowEmpty: true, multiline: true },
  );
  if (replacementText === undefined) return undefined;
  if (reviewTextByteLength(replacementText) > REVIEW_ARTIFACT_MAX_BYTES) {
    issues.push({
      path: `${path}.replacementText`,
      message: `Replacement text exceeds ${REVIEW_ARTIFACT_MAX_BYTES} UTF-8 bytes`,
    });
    return undefined;
  }
  return { replacementText };
}

type ReviewCommentFields = {
  body: string;
  author: ReviewAuthor;
  suggestion?: ReviewSuggestion;
};

function parseReviewCommentFields(
  record: Record<string, unknown>,
  path: string,
  issues: ReviewIssue[],
): ReviewCommentFields | undefined {
  const body = reviewTextField(record, "body", path, issues, { multiline: true });
  const author = parseReviewAuthorAt(
    reviewField(record, "author", path, issues),
    `${path}.author`,
    issues,
  );
  let suggestion: ReviewSuggestion | undefined;
  if (hasReviewField(record, "suggestion", path, issues)) {
    suggestion = parseReviewSuggestionAt(
      reviewField(record, "suggestion", path, issues),
      `${path}.suggestion`,
      issues,
    );
  }
  if (body === undefined || author === undefined) return undefined;
  return { body, author, ...(suggestion === undefined ? {} : { suggestion }) };
}

export function parseReviewComment(
  value: unknown,
  path = "comment",
  targetOptions: ReviewTargetOptions = {},
): ReviewParseResult<ReviewComment> {
  const issues: ReviewIssue[] = [];
  const record = strictReviewRecord(
    value,
    path,
    ["schema", "target", "body", "author"],
    ["suggestion"],
    issues,
  );
  if (record === undefined) return reviewFailed(issues);
  const schemaOk = requireReviewSchemaField(record, path, REVIEW_COMMENT_SCHEMA, issues);
  const target = normalizeReviewTargetAt(
    reviewField(record, "target", path, issues),
    `${path}.target`,
    targetOptions,
  );
  if (!target.ok) issues.push(...target.issues);
  const fields = parseReviewCommentFields(record, path, issues);
  if (!schemaOk || !target.ok || fields === undefined || issues.length > 0) {
    return reviewFailed(issues);
  }
  return reviewOk({ schema: REVIEW_COMMENT_SCHEMA, target: target.value, ...fields });
}

export function parseReviewUnanchoredComment(
  value: unknown,
  path = "comment",
): ReviewParseResult<ReviewUnanchoredComment> {
  const issues: ReviewIssue[] = [];
  const record = strictReviewRecord(
    value,
    path,
    ["schema", "body", "author"],
    ["suggestion"],
    issues,
  );
  if (record === undefined) return reviewFailed(issues);
  const schemaOk = requireReviewSchemaField(record, path, REVIEW_UNANCHORED_COMMENT_SCHEMA, issues);
  const fields = parseReviewCommentFields(record, path, issues);
  if (!schemaOk || fields === undefined || issues.length > 0) {
    return reviewFailed(issues);
  }
  return reviewOk({ schema: REVIEW_UNANCHORED_COMMENT_SCHEMA, ...fields });
}

export function parseReviewCheckpointComment(
  value: unknown,
  path = "comment",
): ReviewParseResult<ReviewCheckpointComment> {
  if (!isReviewPlainRecord(value)) {
    return parseReviewComment(value, path);
  }
  if (value.schema === REVIEW_UNANCHORED_COMMENT_SCHEMA) {
    return parseReviewUnanchoredComment(value, path);
  }
  return parseReviewComment(value, path);
}

export type ReviewTourStep = {
  schema: typeof REVIEW_TOUR_STEP_SCHEMA;
  order: number;
  title: string;
  narration: string;
  target: ReviewTarget;
  focus?: string;
};

function parseTourStepAt(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): ReviewTourStep | undefined {
  const startIssueCount = issues.length;
  const record = strictReviewRecord(
    value,
    path,
    ["schema", "order", "title", "narration", "target"],
    ["focus"],
    issues,
  );
  if (record === undefined) return undefined;
  const schemaOk = requireReviewSchemaField(record, path, REVIEW_TOUR_STEP_SCHEMA, issues);
  const order = reviewIntegerField(record, "order", path, issues, { min: 1 });
  const title = reviewTextField(record, "title", path, issues);
  const narration = reviewTextField(record, "narration", path, issues, { multiline: true });
  const target = normalizeReviewTargetAt(
    reviewField(record, "target", path, issues),
    `${path}.target`,
  );
  if (!target.ok) issues.push(...target.issues);
  let focus: string | undefined;
  if (hasReviewField(record, "focus", path, issues)) {
    focus = reviewTextField(record, "focus", path, issues);
  }
  if (
    !schemaOk ||
    order === undefined ||
    title === undefined ||
    narration === undefined ||
    !target.ok
  ) {
    return undefined;
  }
  if (issues.length > startIssueCount) return undefined;
  return {
    schema: REVIEW_TOUR_STEP_SCHEMA,
    order,
    title,
    narration,
    target: target.value,
    ...(focus === undefined ? {} : { focus }),
  };
}

/** Validate ordered tour steps with strictly increasing unique order values. */
export function parseReviewTourSteps(
  value: unknown,
  path = "tour",
): ReviewParseResult<ReviewTourStep[]> {
  const issues: ReviewIssue[] = [];
  const items = reviewArray(value, path, issues);
  if (items === undefined) return reviewFailed(issues);
  const steps: ReviewTourStep[] = [];
  let previousOrder = 0;
  for (let index = 0; index < items.length; index += 1) {
    const itemPath = reviewIndexPath(path, index);
    const item = reviewArrayItem(items, index, path, issues);
    const step = parseTourStepAt(item, itemPath, issues);
    if (step === undefined) continue;
    if (step.order <= previousOrder) {
      issues.push({
        path: `${itemPath}.order`,
        message: "Tour step order must be strictly increasing and unique",
      });
    }
    previousOrder = step.order;
    steps.push(step);
  }
  if (issues.length > 0) return reviewFailed(issues);
  return reviewOk(steps);
}
