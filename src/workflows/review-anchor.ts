import { isReviewArtifactKind, type ReviewArtifactKind } from "../state/review.js";
import {
  parseReviewComment,
  parseReviewContentRef,
  parseReviewDigestValue,
  parseReviewTourSteps,
  type ReviewComment,
  type ReviewRevisionPointer,
  type ReviewTourStep,
} from "./review-artifact.js";
import { parseReviewBrief, type ReviewBrief, type ReviewBriefFigureBlock } from "./review-brief.js";
import {
  hasReviewField,
  isReviewPlainRecord,
  parseReviewInteger,
  reviewArray,
  reviewArrayItem,
  reviewFailed,
  reviewField,
  reviewIndexPath,
  reviewIntegerField,
  reviewOk,
  reviewTextField,
  strictReviewRecord,
  type ReviewIssue,
  type ReviewParseResult,
} from "./review-canonical.js";
import {
  parseReviewDiffMetadata,
  type ReviewDiffFile,
  type ReviewDiffMetadata,
} from "./review-metadata.js";
import { normalizeReviewTargetAt, type ReviewTarget } from "./review-target.js";

export type ReviewAnchorArtifact = {
  artifactId: string;
  kind: ReviewArtifactKind;
  contentRef: string;
  digest: string;
  revision: number;
  diff?: ReviewDiffMetadata;
};

export type ReviewAnchorContext = {
  artifacts?: readonly ReviewAnchorArtifact[];
  briefs?: readonly ReviewBrief[];
  current?: ReviewRevisionPointer;
};

export type ReviewAnchorResolveOptions = { path?: string };

export type ResolvedReviewAnchor = {
  target: ReviewTarget;
  sourceKind: "artifact" | "brief";
  artifactId?: string;
  revision: number;
  digest: string;
  lineCount?: number;
  figureBlock?: ReviewBriefFigureBlock;
};

type NormalizedAnchorContext = {
  artifacts: ReviewAnchorArtifact[];
  briefs: ReviewBrief[];
  current?: ReviewRevisionPointer;
};

type ArtifactFileMatch = { artifact: ReviewAnchorArtifact; file: ReviewDiffFile };

type FigureCandidate = { brief: ReviewBrief; block: ReviewBriefFigureBlock };

function parseAnchorArtifactAt(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): ReviewAnchorArtifact | undefined {
  const start = issues.length;
  const record = strictReviewRecord(
    value,
    path,
    ["artifactId", "kind", "contentRef", "digest", "revision"],
    ["diff"],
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
  const diff = parseAnchorArtifactDiff(record, path, issues);
  if (
    artifactId === undefined ||
    kind === undefined ||
    contentRef === undefined ||
    digest === undefined ||
    revision === undefined ||
    issues.length > start
  ) {
    return undefined;
  }
  return {
    artifactId,
    kind,
    contentRef,
    digest,
    revision,
    ...(diff === undefined ? {} : { diff }),
  };
}

function parseAnchorArtifactDiff(
  record: Record<string, unknown>,
  path: string,
  issues: ReviewIssue[],
): ReviewDiffMetadata | undefined {
  if (!hasReviewField(record, "diff", path, issues)) return undefined;
  const result = parseReviewDiffMetadata(reviewField(record, "diff", path, issues), `${path}.diff`);
  if (!result.ok) {
    issues.push(...result.issues);
    return undefined;
  }
  return result.value;
}

function parseAnchorArtifacts(value: unknown, issues: ReviewIssue[]): ReviewAnchorArtifact[] {
  const items = reviewArray(value, "artifacts", issues);
  if (items === undefined) return [];
  const artifacts: ReviewAnchorArtifact[] = [];
  const ids = new Set<string>();
  const revisions = new Set<string>();
  for (let index = 0; index < items.length; index += 1) {
    const itemPath = reviewIndexPath("artifacts", index);
    const item = reviewArrayItem(items, index, "artifacts", issues);
    const artifact = parseAnchorArtifactAt(item, itemPath, issues);
    if (artifact === undefined) continue;
    if (ids.has(artifact.artifactId)) {
      issues.push({ path: `${itemPath}.artifactId`, message: "Duplicate artifact id" });
    }
    ids.add(artifact.artifactId);
    const revisionKey = `${artifact.contentRef}\u0000${artifact.revision}`;
    if (revisions.has(revisionKey)) {
      issues.push({
        path: `${itemPath}.contentRef`,
        message: "Duplicate artifact content reference and revision",
      });
    }
    revisions.add(revisionKey);
    artifacts.push(artifact);
  }
  return artifacts;
}

function parseAnchorBriefs(value: unknown, issues: ReviewIssue[]): ReviewBrief[] {
  const items = reviewArray(value, "briefs", issues);
  if (items === undefined) return [];
  const briefs: ReviewBrief[] = [];
  const byRevision = new Map<number, ReviewBrief>();
  for (let index = 0; index < items.length; index += 1) {
    const itemPath = reviewIndexPath("briefs", index);
    const item = reviewArrayItem(items, index, "briefs", issues);
    const parsed = parseReviewBrief(item, itemPath);
    if (!parsed.ok) {
      issues.push(...parsed.issues);
      continue;
    }
    const existing = byRevision.get(parsed.value.revision);
    if (existing !== undefined) {
      if (existing.presentationDigest !== parsed.value.presentationDigest) {
        issues.push({
          path: `${itemPath}.revision`,
          message: "Conflicting duplicate brief revision snapshot",
        });
      }
      continue;
    }
    byRevision.set(parsed.value.revision, parsed.value);
    briefs.push(parsed.value);
  }
  return briefs;
}

function parseAnchorPointerAt(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): ReviewRevisionPointer | undefined {
  const record = strictReviewRecord(value, path, ["revision", "digest"], [], issues);
  if (record === undefined) return undefined;
  const revision = parseReviewInteger(
    reviewField(record, "revision", path, issues),
    `${path}.revision`,
    issues,
    { min: 1 },
  );
  const digest = parseReviewDigestValue(
    reviewField(record, "digest", path, issues),
    `${path}.digest`,
    issues,
  );
  if (revision === undefined || digest === undefined) return undefined;
  return { revision, digest };
}

function parseAnchorContext(
  value: unknown,
  issues: ReviewIssue[],
): NormalizedAnchorContext | undefined {
  if (!isReviewPlainRecord(value)) {
    issues.push({ path: "context", message: "Expected a plain object" });
    return undefined;
  }
  const record = strictReviewRecord(
    value,
    "context",
    [],
    ["artifacts", "briefs", "current"],
    issues,
  );
  if (record === undefined) return undefined;
  const start = issues.length;
  const artifacts = hasReviewField(record, "artifacts", "context", issues)
    ? parseAnchorArtifacts(reviewField(record, "artifacts", "context", issues), issues)
    : [];
  const briefs = hasReviewField(record, "briefs", "context", issues)
    ? parseAnchorBriefs(reviewField(record, "briefs", "context", issues), issues)
    : [];
  const current = hasReviewField(record, "current", "context", issues)
    ? parseAnchorPointerAt(reviewField(record, "current", "context", issues), "current", issues)
    : undefined;
  if (issues.length > start) return undefined;
  return { artifacts, briefs, ...(current === undefined ? {} : { current }) };
}

function collectDiffFileMatches(
  artifacts: readonly ReviewAnchorArtifact[],
  filePath: string,
): ArtifactFileMatch[] {
  const matches: ArtifactFileMatch[] = [];
  for (const artifact of artifacts) {
    const files = artifact.diff?.files ?? [];
    for (const file of files) {
      if (file.path === filePath) matches.push({ artifact, file });
    }
  }
  return matches;
}

function resolveArtifactTarget(
  target: ReviewTarget,
  context: NormalizedAnchorContext,
  path: string,
): ReviewParseResult<ResolvedReviewAnchor> {
  const filePath = "path" in target ? target.path : "";
  const matches = collectDiffFileMatches(context.artifacts, filePath);
  if (matches.length === 0) {
    return reviewFailed([
      { path: `${path}.path`, message: `Unknown review file path ${filePath}` },
    ]);
  }
  if (matches.length > 1) {
    return reviewFailed([{ path: `${path}.path`, message: "Ambiguous review file path" }]);
  }
  const match = matches[0] as ArtifactFileMatch;
  if (target.kind === "hunk") {
    return resolveHunkTarget(target, match, context, path);
  }
  return resolveFileOrLineTarget(target, match, path);
}

function resolveHunkTarget(
  target: ReviewTarget,
  match: ArtifactFileMatch,
  context: NormalizedAnchorContext,
  path: string,
): ReviewParseResult<ResolvedReviewAnchor> {
  if (target.kind !== "hunk") {
    return reviewFailed([{ path: `${path}.hunkId`, message: "Expected a hunk target" }]);
  }
  const hunks = match.artifact.diff?.hunks ?? [];
  const found = hunks.some((hunk) => hunk.id === target.hunkId && hunk.filePath === target.path);
  if (!found) {
    const ownedElsewhere = context.artifacts.some((artifact) =>
      (artifact.diff?.hunks ?? []).some(
        (hunk) => hunk.id === target.hunkId && hunk.filePath !== target.path,
      ),
    );
    return reviewFailed([
      {
        path: `${path}.hunkId`,
        message: ownedElsewhere
          ? "Hunk id belongs to a different file path"
          : "Unknown review diff hunk id",
      },
    ]);
  }
  return reviewOk(artifactAnchor(target, match.artifact, { lineCount: match.file.lineCount }));
}

function resolveFileOrLineTarget(
  target: ReviewTarget,
  match: ArtifactFileMatch,
  path: string,
): ReviewParseResult<ResolvedReviewAnchor> {
  if (target.kind === "line" || target.kind === "range") {
    const bounded = normalizeReviewTargetAt(target, path, { lineCount: match.file.lineCount });
    if (!bounded.ok) return bounded;
    return reviewOk(
      artifactAnchor(bounded.value, match.artifact, { lineCount: match.file.lineCount }),
    );
  }
  return reviewOk(artifactAnchor(target, match.artifact, { lineCount: match.file.lineCount }));
}

function artifactAnchor(
  target: ReviewTarget,
  artifact: ReviewAnchorArtifact,
  extra: { lineCount: number },
): ResolvedReviewAnchor {
  return {
    target,
    sourceKind: "artifact",
    artifactId: artifact.artifactId,
    revision: artifact.revision,
    digest: artifact.digest,
    lineCount: extra.lineCount,
  };
}

function resolveSectionTarget(
  target: ReviewTarget,
  context: NormalizedAnchorContext,
  path: string,
): ReviewParseResult<ResolvedReviewAnchor> {
  if (target.kind !== "section") {
    return reviewFailed([{ path: `${path}.heading`, message: "Expected a section target" }]);
  }
  const matches: ReviewBrief[] = [];
  for (const brief of context.briefs) {
    for (const block of brief.blocks) {
      if (block.kind === "heading" && block.text === target.heading) matches.push(brief);
    }
  }
  if (matches.length === 0) {
    return reviewFailed([
      { path: `${path}.heading`, message: `Unknown brief section heading ${target.heading}` },
    ]);
  }
  if (matches.length > 1) {
    return reviewFailed([{ path: `${path}.heading`, message: "Ambiguous brief section heading" }]);
  }
  const brief = matches[0] as ReviewBrief;
  return reviewOk({
    target,
    sourceKind: "brief",
    revision: brief.revision,
    digest: brief.presentationDigest,
  });
}

function collectFigureCandidates(
  briefs: readonly ReviewBrief[],
  blockId: string,
): FigureCandidate[] {
  const candidates: FigureCandidate[] = [];
  for (const brief of briefs) {
    for (const block of brief.blocks) {
      if (block.kind === "figure" && block.blockId === blockId) {
        candidates.push({ brief, block });
      }
    }
  }
  return candidates;
}

function figurePinIssues(
  candidates: readonly FigureCandidate[],
  target: Extract<ReviewTarget, { kind: "figure" }>,
  path: string,
): { issues: ReviewIssue[]; pool: FigureCandidate[] } {
  const issues: ReviewIssue[] = [];
  let pool = [...candidates];
  if (target.presentationDigest !== undefined) {
    const filtered = pool.filter(
      (candidate) => candidate.brief.presentationDigest === target.presentationDigest,
    );
    if (filtered.length === 0) {
      issues.push({
        path: `${path}.presentationDigest`,
        message: staleFigureMessage(candidates, `digest ${target.presentationDigest}`),
      });
    } else {
      pool = filtered;
    }
  }
  if (target.briefRevision !== undefined) {
    const filtered = pool.filter((candidate) => candidate.brief.revision === target.briefRevision);
    if (filtered.length === 0) {
      issues.push({
        path: `${path}.briefRevision`,
        message: staleFigureMessage(candidates, `revision ${target.briefRevision}`),
      });
    } else {
      pool = filtered;
    }
  }
  return { issues, pool };
}

function staleFigureMessage(candidates: readonly FigureCandidate[], requested: string): string {
  let latest: ReviewBrief | undefined;
  for (const candidate of candidates) {
    if (latest === undefined || candidate.brief.revision > latest.revision) {
      latest = candidate.brief;
    }
  }
  if (latest === undefined) return `Figure pin ${requested} has no matching brief`;
  return `Figure pin ${requested} does not match current brief revision ${latest.revision} digest ${latest.presentationDigest}`;
}

function resolveFigureTarget(
  target: ReviewTarget,
  context: NormalizedAnchorContext,
  path: string,
): ReviewParseResult<ResolvedReviewAnchor> {
  if (target.kind !== "figure") {
    return reviewFailed([{ path: `${path}.blockId`, message: "Expected a figure target" }]);
  }
  const candidates = collectFigureCandidates(context.briefs, target.blockId);
  if (candidates.length === 0) {
    return reviewFailed([
      { path: `${path}.blockId`, message: `Unknown figure block id ${target.blockId}` },
    ]);
  }
  const pinned = figurePinIssues(candidates, target, path);
  if (pinned.issues.length > 0) return reviewFailed(pinned.issues);
  if (pinned.pool.length > 1) {
    return reviewFailed([
      {
        path: `${path}.blockId`,
        message: "Ambiguous figure block id across brief revisions",
      },
    ]);
  }
  const chosen = pinned.pool[0] as FigureCandidate;
  return reviewOk({
    target,
    sourceKind: "brief",
    revision: chosen.brief.revision,
    digest: chosen.brief.presentationDigest,
    figureBlock: chosen.block,
  });
}

function resolveNormalizedTarget(
  target: ReviewTarget,
  context: NormalizedAnchorContext,
  path: string,
): ReviewParseResult<ResolvedReviewAnchor> {
  if (target.kind === "figure") return resolveFigureTarget(target, context, path);
  if (target.kind === "section") return resolveSectionTarget(target, context, path);
  return resolveArtifactTarget(target, context, path);
}

/** Resolve one target to exactly one supplied artifact or brief snapshot. */
export function resolveReviewAnchor(
  target: unknown,
  context: ReviewAnchorContext,
  options: ReviewAnchorResolveOptions = {},
): ReviewParseResult<ResolvedReviewAnchor> {
  const path = options.path ?? "target";
  const normalized = normalizeReviewTargetAt(target, path);
  if (!normalized.ok) return normalized;
  const issues: ReviewIssue[] = [];
  const parsedContext = parseAnchorContext(context, issues);
  if (parsedContext === undefined || issues.length > 0) return reviewFailed(issues);
  return resolveNormalizedTarget(normalized.value, parsedContext, path);
}

function staleRevisionIssues(
  expected: ReviewRevisionPointer,
  current: ReviewRevisionPointer,
): ReviewIssue[] {
  const issues: ReviewIssue[] = [];
  if (expected.revision !== current.revision) {
    issues.push({
      path: "expected.revision",
      message: `Stale review revision ${expected.revision}; current revision is ${current.revision}`,
    });
  }
  if (expected.digest !== current.digest) {
    issues.push({
      path: "expected.digest",
      message: `Stale review digest ${expected.digest}; current revision ${current.revision} has digest ${current.digest}`,
    });
  }
  return issues;
}

export type ReviewCommentAnchorValidation = {
  comment: ReviewComment;
  anchor: ResolvedReviewAnchor;
};

/** Validate an anchored comment against supplied snapshots and stale revisions. */
export function validateReviewCommentAnchor(input: {
  comment: unknown;
  expected: ReviewRevisionPointer;
  context: ReviewAnchorContext;
  path?: string;
}): ReviewParseResult<ReviewCommentAnchorValidation> {
  const path = input.path ?? "comment";
  const issues: ReviewIssue[] = [];
  const expected = parseAnchorPointerAt(input.expected, "expected", issues);
  const commentResult = parseReviewComment(input.comment, path);
  if (!commentResult.ok) issues.push(...commentResult.issues);
  const context = parseAnchorContext(input.context, issues);
  if (expected === undefined || !commentResult.ok || context === undefined || issues.length > 0) {
    return reviewFailed(issues);
  }
  const anchor = resolveNormalizedTarget(commentResult.value.target, context, `${path}.target`);
  if (!anchor.ok) return anchor;
  const current = context.current ?? {
    revision: anchor.value.revision,
    digest: anchor.value.digest,
  };
  const stale = staleRevisionIssues(expected, current);
  if (stale.length > 0) return reviewFailed(stale);
  return reviewOk({ comment: commentResult.value, anchor: anchor.value });
}

function validateExpectedPointer(
  expected: unknown,
  issues: ReviewIssue[],
): ReviewRevisionPointer | undefined {
  return parseAnchorPointerAt(expected, "expected", issues);
}

function collectTourAnchorIssues(
  steps: readonly ReviewTourStep[],
  context: NormalizedAnchorContext,
  path: string,
  issues: ReviewIssue[],
): void {
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index] as ReviewTourStep;
    const resolved = resolveNormalizedTarget(step.target, context, `${path}[${index}].target`);
    if (!resolved.ok) issues.push(...resolved.issues);
  }
}

/** Validate every tour step target against supplied snapshots as one atomic tour. */
export function validateReviewTour(input: {
  steps: unknown;
  expected?: ReviewRevisionPointer;
  context: ReviewAnchorContext;
  path?: string;
}): ReviewParseResult<ReviewTourStep[]> {
  const path = input.path ?? "tour";
  const issues: ReviewIssue[] = [];
  const expected =
    input.expected === undefined ? undefined : validateExpectedPointer(input.expected, issues);
  const stepResult = parseReviewTourSteps(input.steps, path);
  if (!stepResult.ok) issues.push(...stepResult.issues);
  const context = parseAnchorContext(input.context, issues);
  if (expected !== undefined && context?.current !== undefined) {
    issues.push(...staleRevisionIssues(expected, context.current));
  }
  if (context !== undefined && stepResult.ok) {
    collectTourAnchorIssues(stepResult.value, context, path, issues);
  }
  if (issues.length > 0 || !stepResult.ok || context === undefined) {
    return reviewFailed(issues);
  }
  return reviewOk(stepResult.value);
}
