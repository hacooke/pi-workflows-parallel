import {
  REVIEW_BRIEF_SCHEMA,
  nextReviewRevision,
  parseReviewByteSize,
  parseReviewContentRef,
  parseOptionalReviewHostFacts,
  parseReviewDigestValue,
  type ReviewHostFacts,
} from "./review-artifact.js";
import {
  REVIEW_BLOCK_ID_PATTERN,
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

export type ReviewBriefParagraphBlock = { kind: "paragraph"; text: string };
export type ReviewBriefHeadingBlock = { kind: "heading"; text: string };
export type ReviewBriefFigureBlock = {
  kind: "figure";
  blockId?: string;
  caption: string;
  contentRef: string;
  digest: string;
  mediaType: string;
  byteSize: number;
};

export type ReviewBriefBlock =
  | ReviewBriefParagraphBlock
  | ReviewBriefHeadingBlock
  | ReviewBriefFigureBlock;

export type ReviewBrief = {
  schema: typeof REVIEW_BRIEF_SCHEMA;
  revision: number;
  blocks: ReviewBriefBlock[];
  presentationDigest: string;
  hostFacts?: ReviewHostFacts;
};

export type ReviewBriefInput = {
  blocks: ReviewBriefBlock[];
  hostFacts?: ReviewHostFacts;
};

function briefDigestInput(blocks: readonly ReviewBriefBlock[]): Record<string, unknown> {
  return { schema: REVIEW_BRIEF_SCHEMA, blocks };
}

/** Plain text for an inert figure block: caption and declared identity fields. */
export function reviewFigureBlockText(block: {
  blockId?: unknown;
  caption: string;
  contentRef?: unknown;
  digest?: unknown;
  mediaType?: unknown;
  byteSize?: unknown;
}): string {
  const lines = [`Figure: ${block.caption}`];
  if (typeof block.blockId === "string") lines.push(`Block id: ${block.blockId}`);
  if (typeof block.contentRef === "string") {
    lines.push(`Content reference: ${block.contentRef}`);
  }
  if (typeof block.digest === "string") lines.push(`Digest: ${block.digest}`);
  if (typeof block.mediaType === "string") lines.push(`Media type: ${block.mediaType}`);
  if (typeof block.byteSize === "number") lines.push(`Byte size: ${block.byteSize}`);
  return lines.join("\n");
}

function parseBriefBlockAt(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): ReviewBriefBlock | undefined {
  if (!isReviewPlainRecord(value)) {
    issues.push({ path, message: "Expected a plain object" });
    return undefined;
  }
  const kind = reviewField(value, "kind", path, issues);
  if (kind === "paragraph") return parseParagraphBlock(value, path, issues);
  if (kind === "heading") return parseHeadingBlock(value, path, issues);
  if (kind === "figure") return parseFigureBlock(value, path, issues);
  issues.push({ path: `${path}.kind`, message: "Unknown brief block kind" });
  return undefined;
}

function parseParagraphBlock(
  value: Record<string, unknown>,
  path: string,
  issues: ReviewIssue[],
): ReviewBriefParagraphBlock | undefined {
  const record = strictReviewRecord(value, path, ["kind", "text"], [], issues);
  if (record === undefined) return undefined;
  const text = reviewTextField(record, "text", path, issues, { multiline: true });
  return text === undefined ? undefined : { kind: "paragraph", text };
}

function parseHeadingBlock(
  value: Record<string, unknown>,
  path: string,
  issues: ReviewIssue[],
): ReviewBriefHeadingBlock | undefined {
  const record = strictReviewRecord(value, path, ["kind", "text"], [], issues);
  if (record === undefined) return undefined;
  const text = reviewTextField(record, "text", path, issues);
  return text === undefined ? undefined : { kind: "heading", text };
}

function parseFigureBlockValue(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): ReviewBriefFigureBlock | undefined {
  const record = strictReviewRecord(
    value,
    path,
    ["kind", "caption", "contentRef", "digest", "mediaType", "byteSize"],
    ["blockId"],
    issues,
  );
  if (record === undefined) return undefined;
  if (record.kind !== "figure") {
    issues.push({ path: `${path}.kind`, message: "Expected a figure block" });
  }
  const blockId = parseOptionalFigureBlockId(record, path, issues);
  const caption = reviewTextField(record, "caption", path, issues);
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
  const mediaType = reviewTextField(record, "mediaType", path, issues);
  const byteSize = parseReviewByteSize(
    reviewField(record, "byteSize", path, issues),
    `${path}.byteSize`,
    issues,
  );
  if (
    caption === undefined ||
    contentRef === undefined ||
    digest === undefined ||
    mediaType === undefined ||
    byteSize === undefined
  ) {
    return undefined;
  }
  return {
    kind: "figure",
    ...(blockId === undefined ? {} : { blockId }),
    caption,
    contentRef,
    digest,
    mediaType,
    byteSize,
  };
}

function parseOptionalFigureBlockId(
  record: Record<string, unknown>,
  path: string,
  issues: ReviewIssue[],
): string | undefined {
  if (!hasReviewField(record, "blockId", path, issues)) return undefined;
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
  return blockId;
}

function parseFigureBlock(
  value: Record<string, unknown>,
  path: string,
  issues: ReviewIssue[],
): ReviewBriefFigureBlock | undefined {
  return parseFigureBlockValue(value, path, issues);
}

/** Validate one standalone figure block with the same rules as a brief block. */
export function parseReviewBriefFigureBlock(
  value: unknown,
  path = "figure",
): ReviewParseResult<ReviewBriefFigureBlock> {
  const issues: ReviewIssue[] = [];
  const block = parseFigureBlockValue(value, path, issues);
  if (block === undefined || issues.length > 0) return reviewFailed(issues);
  return reviewOk(block);
}

function parseBriefBlocks(
  value: unknown,
  path: string,
  issues: ReviewIssue[],
): ReviewBriefBlock[] | undefined {
  const items = reviewArray(value, path, issues);
  if (items === undefined) return undefined;
  const blocks: ReviewBriefBlock[] = [];
  const figureIds = new Set<string>();
  let failed = false;
  for (let index = 0; index < items.length; index += 1) {
    const blockPath = reviewIndexPath(path, index);
    const item = reviewArrayItem(items, index, path, issues);
    const block = parseBriefBlockAt(item, blockPath, issues);
    if (block === undefined) {
      failed = true;
      continue;
    }
    if (block.kind === "figure" && block.blockId !== undefined) {
      if (figureIds.has(block.blockId)) {
        issues.push({ path: `${blockPath}.blockId`, message: "Duplicate figure block id" });
        failed = true;
      }
      figureIds.add(block.blockId);
    }
    blocks.push(block);
  }
  return failed ? undefined : blocks;
}

/** Validate a brief and recompute its presentation digest. */
export function parseReviewBrief(value: unknown, path = "brief"): ReviewParseResult<ReviewBrief> {
  const issues: ReviewIssue[] = [];
  const record = strictReviewRecord(
    value,
    path,
    ["schema", "revision", "blocks", "presentationDigest"],
    ["hostFacts"],
    issues,
  );
  if (record === undefined) return reviewFailed(issues);
  const schema = reviewField(record, "schema", path, issues);
  if (schema !== REVIEW_BRIEF_SCHEMA) {
    issues.push({ path: `${path}.schema`, message: `Expected schema ${REVIEW_BRIEF_SCHEMA}` });
  }
  const revision = reviewIntegerField(record, "revision", path, issues, { min: 1 });
  const blocks = parseBriefBlocks(
    reviewField(record, "blocks", path, issues),
    `${path}.blocks`,
    issues,
  );
  const presentationDigest = parseReviewDigestValue(
    reviewField(record, "presentationDigest", path, issues),
    `${path}.presentationDigest`,
    issues,
  );
  const hostFacts = parseOptionalReviewHostFacts(record, path, issues);
  if (
    schema !== REVIEW_BRIEF_SCHEMA ||
    revision === undefined ||
    blocks === undefined ||
    presentationDigest === undefined ||
    issues.length > 0
  ) {
    return reviewFailed(issues);
  }
  const expected = reviewJsonDigest(briefDigestInput(blocks));
  if (expected !== presentationDigest) {
    issues.push({
      path: `${path}.presentationDigest`,
      message: `Brief presentation digest does not match its blocks; expected ${expected}`,
    });
    return reviewFailed(issues);
  }
  return reviewOk({
    schema: REVIEW_BRIEF_SCHEMA,
    revision,
    blocks,
    presentationDigest,
    ...(hostFacts.present && hostFacts.value !== undefined ? { hostFacts: hostFacts.value } : {}),
  });
}

function normalizeBriefInput(
  input: unknown,
  path: string,
  issues: ReviewIssue[],
):
  | { blocks: ReviewBriefBlock[]; hostFacts: { present: boolean; value?: ReviewHostFacts } }
  | undefined {
  const record = strictReviewRecord(input, path, ["blocks"], ["hostFacts"], issues);
  if (record === undefined) return undefined;
  const blocks = parseBriefBlocks(
    reviewField(record, "blocks", path, issues),
    `${path}.blocks`,
    issues,
  );
  const hostFacts = parseOptionalReviewHostFacts(record, path, issues);
  if (blocks === undefined || issues.length > 0) return undefined;
  return { blocks, hostFacts };
}

export function createReviewBrief(input: ReviewBriefInput): ReviewParseResult<ReviewBrief> {
  const issues: ReviewIssue[] = [];
  const normalized = normalizeBriefInput(input, "brief", issues);
  if (normalized === undefined || issues.length > 0) {
    return reviewFailed(issues);
  }
  const presentationDigest = reviewJsonDigest(briefDigestInput(normalized.blocks));
  return parseReviewBrief({
    schema: REVIEW_BRIEF_SCHEMA,
    revision: 1,
    blocks: normalized.blocks,
    presentationDigest,
    ...(normalized.hostFacts.present && normalized.hostFacts.value !== undefined
      ? { hostFacts: normalized.hostFacts.value }
      : {}),
  });
}

/** Advance a brief; an unchanged block payload keeps the previous brief. */
export function advanceReviewBrief(
  previous: ReviewBrief,
  input: ReviewBriefInput,
): ReviewParseResult<ReviewBrief> {
  const previousResult = parseReviewBrief(previous, "previous");
  if (!previousResult.ok) return previousResult;
  const issues: ReviewIssue[] = [];
  const normalized = normalizeBriefInput(input, "brief", issues);
  if (normalized === undefined || issues.length > 0) return reviewFailed(issues);
  const next = nextReviewRevision(
    { revision: previous.revision, digest: previous.presentationDigest },
    briefDigestInput(normalized.blocks),
  );
  if (!next.ok) return next;
  if (!next.value.changed) {
    if (!normalized.hostFacts.present || normalized.hostFacts.value === undefined) {
      return reviewOk(previous);
    }
    return parseReviewBrief({ ...previous, hostFacts: normalized.hostFacts.value });
  }
  return parseReviewBrief({
    schema: REVIEW_BRIEF_SCHEMA,
    revision: next.value.revision,
    blocks: normalized.blocks,
    presentationDigest: next.value.digest,
    ...(normalized.hostFacts.present && normalized.hostFacts.value !== undefined
      ? { hostFacts: normalized.hostFacts.value }
      : {}),
  });
}
