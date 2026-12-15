/**
 * humanReview() authoring layer: a checkpoint that declares a review contract,
 * reuses humanDecision choices/text inputs/timeout policy, and renders a
 * deterministic review brief presentation with a typed response schema.
 */

import { authoringError } from "./authoring-error.js";
import { normalizeDecisionPresentation } from "./decision-presentation.js";
import { checkpoint } from "./definition.js";
import {
  validateHumanDecisionChoices,
  validateHumanDecisionResponseForChoices,
} from "./human-decision-contract.js";
import {
  createHumanDecisionRequest,
  humanDecisionEdge,
  type HumanDecisionResponseFor,
} from "./human-decision.js";
import {
  createHumanReviewContractRecord,
  humanReviewDefinitionAuthoringProblems,
  parseHumanReviewPrompt,
  type HumanReviewAuthoringProblem,
  type HumanReviewContractDefinition,
  type HumanReviewContractRecord,
  type HumanReviewPrompt,
  type HumanReviewResponse,
} from "./human-review-contract.js";
import {
  createReviewBrief,
  parseReviewBrief,
  type ReviewBrief,
  type ReviewBriefInput,
} from "./review-brief.js";
import { assertReviewValid, canonicalReviewJson } from "./review-canonical.js";
import type {
  CheckpointNodeDefinition,
  DecisionPresentation,
  DecisionPresentationBlock,
  HumanDecisionAudience,
  HumanDecisionChoiceMap,
  HumanDecisionRequest,
  HumanDecisionTimeout,
  HumanReviewNodeContract,
  MaybePromise,
  WorkflowNodeCommon,
  WorkflowNodeContext,
} from "./types.js";

export {
  BOUNDED_JSON_SCHEMA_MAX_BYTES,
  BOUNDED_JSON_SCHEMA_MAX_DEPTH,
  BOUNDED_JSON_SCHEMA_MAX_NODES,
  HUMAN_REVIEW_CONTRACT_SCHEMA,
  HUMAN_REVIEW_ID_PATTERN,
  HUMAN_REVIEW_RESPONSE_SCHEMA,
  REVIEW_COMMENT_SCHEMA,
  REVIEW_UNANCHORED_COMMENT_SCHEMA,
  createHumanReviewContractRecord,
  humanReviewDefinitionAuthoringProblems,
  humanReviewNodeAuthoringProblems,
  parseHumanReviewContractRecord,
  parseHumanReviewPrompt,
  parseHumanReviewResponse,
  parseReviewCheckpointComment,
  parseReviewComment,
  parseReviewUnanchoredComment,
  type HumanReviewAuthoringProblem,
  type HumanReviewContractDefinition,
  type HumanReviewContractRecord,
  type HumanReviewPrompt,
  type HumanReviewResponse,
  type ReviewAuthor,
  type ReviewCheckpointComment,
  type ReviewComment,
  type ReviewSuggestion,
  type ReviewUnanchoredComment,
} from "./human-review-contract.js";

export type HumanReviewTimeoutResponseFor<TChoices extends HumanDecisionChoiceMap> =
  HumanDecisionResponseFor<TChoices> & { review: HumanReviewResponse };

export type HumanReviewDefinition<TChoices extends HumanDecisionChoiceMap> = WorkflowNodeCommon & {
  audience: HumanDecisionAudience;
  choices: TChoices;
  review: HumanReviewContractDefinition;
  request: (context: WorkflowNodeContext) => MaybePromise<HumanReviewPrompt>;
  onTimeout?:
    | { afterMs: number; response: HumanReviewTimeoutResponseFor<TChoices> }
    | ((
        context: WorkflowNodeContext,
      ) =>
        | { afterMs: number; response: HumanReviewTimeoutResponseFor<TChoices> }
        | undefined
        | Promise<
            { afterMs: number; response: HumanReviewTimeoutResponseFor<TChoices> } | undefined
          >);
};

function throwAuthoringProblems(
  problems: readonly HumanReviewAuthoringProblem[],
  label: string,
): void {
  const problem = problems[0];
  if (problem === undefined) return;
  if (problem.code === "removedAuthoringField") {
    throw authoringError(
      `Invalid workflow definition: node ${label} ${problem.field} is not supported anymore; ${problem.message}`,
      { code: problem.code, field: problem.field },
    );
  }
  throw authoringError(
    `Invalid workflow definition: node ${label} ${problem.field} ${problem.message}`,
    { code: problem.code, field: problem.field },
  );
}

function normalizeReviewDefinition(
  review: HumanReviewContractDefinition,
): HumanReviewContractDefinition {
  return {
    ...(review.schema === undefined ? {} : { schema: review.schema }),
    bundleId: review.bundleId,
    bundleRevision: review.bundleRevision,
    artifactIds: [...review.artifactIds],
    tourId: review.tourId,
    responseSchema: JSON.parse(canonicalReviewJson(review.responseSchema)) as object,
    ...(review.responseSchemaDigest === undefined
      ? {}
      : { responseSchemaDigest: review.responseSchemaDigest }),
    ...(review.brief === undefined ? {} : { brief: structuredClone(review.brief) }),
  };
}

/** Build a typed human review checkpoint; it still executes as checkpoint. */
export function humanReview<const TChoices extends HumanDecisionChoiceMap>(
  definition: HumanReviewDefinition<TChoices>,
): CheckpointNodeDefinition & { readonly __humanReviewChoices?: TChoices } {
  throwAuthoringProblems(
    humanReviewDefinitionAuthoringProblems(definition, "humanReview"),
    "humanReview",
  );
  const audience =
    typeof definition.audience === "function" ? definition.audience : String(definition.audience);
  validateHumanDecisionChoices(definition.choices);
  const review = normalizeReviewDefinition(definition.review);
  if (review.brief !== undefined) {
    try {
      buildHumanReviewPresentation({
        summary: "Review",
        brief: review.brief,
        review,
      });
    } catch (error) {
      throw authoringError(
        `Invalid workflow definition: node humanReview humanReview.review.brief ${
          error instanceof Error ? error.message : String(error)
        }`,
        { code: "invalidNodeField", field: "humanReview.review.brief" },
      );
    }
  }
  const onTimeout = definition.onTimeout;
  if (onTimeout !== undefined && typeof onTimeout !== "function") {
    validateReviewTimeoutResponse(definition.choices, onTimeout.response, review);
  }
  const {
    choices,
    request,
    onTimeout: timeoutPolicy,
    review: _authoredReview,
    ...common
  } = definition;
  void _authoredReview;
  const contract: HumanReviewNodeContract = {
    audience,
    choices,
    review,
    request,
    ...(timeoutPolicy === undefined ? {} : { onTimeout: timeoutPolicy }),
  };
  return checkpoint({
    ...common,
    summary: typeof audience === "string" ? `human review for ${audience}` : "human review",
    humanReview: contract,
  }) as CheckpointNodeDefinition & { readonly __humanReviewChoices?: TChoices };
}

function validateReviewTimeoutResponse(
  choices: HumanDecisionChoiceMap,
  response: unknown,
  review: HumanReviewContractDefinition,
  path = "humanReview.onTimeout.response",
): void {
  try {
    validateHumanDecisionResponseForChoices(choices, response, {
      responseSchema: review.responseSchema,
    });
  } catch (error) {
    throw authoringError(
      `Invalid workflow definition: ${path} ${error instanceof Error ? error.message : String(error)}`,
      { code: "invalidNodeField", field: path },
    );
  }
}

function normalizePresentationBrief(value: unknown): ReviewBrief {
  const isRecord = typeof value === "object" && value !== null && !Array.isArray(value);
  if (isRecord && (value as { schema?: unknown }).schema === "pi-workflows.review-brief.v1") {
    return assertReviewValid(parseReviewBrief(value, "brief"));
  }
  return assertReviewValid(createReviewBrief(value as ReviewBriefInput));
}

function briefBlocks(brief: ReviewBrief): DecisionPresentationBlock[] {
  return brief.blocks.map((block) => {
    if (block.kind === "heading") return { kind: "section", title: block.text };
    if (block.kind === "paragraph") return { kind: "paragraph", text: block.text };
    return {
      kind: "figure",
      caption: block.caption,
      contentRef: block.contentRef,
      digest: block.digest,
      mediaType: block.mediaType,
      byteSize: block.byteSize,
    };
  });
}

function splitPresentationText(text: string, limit: number): string[] {
  if (text.length <= limit) return [text];
  const parts: string[] = [];
  let remaining = text;
  while (remaining.length > 0) {
    let end = Math.min(limit, remaining.length);
    const last = remaining.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff && end < remaining.length) end -= 1;
    parts.push(remaining.slice(0, end));
    remaining = remaining.slice(end);
  }
  return parts;
}

const MAX_PRESENTATION_TEXT = 16_000;

function reviewContractBlocks(
  review: Pick<
    HumanReviewContractRecord,
    "bundleId" | "bundleRevision" | "artifactIds" | "tourId" | "responseSchema"
  >,
): DecisionPresentationBlock[] {
  const schemaText = canonicalReviewJson(review.responseSchema);
  return [
    { kind: "section", title: "Review contract" },
    {
      kind: "fields",
      items: [
        { label: "Bundle ID", value: review.bundleId },
        { label: "Bundle revision", value: String(review.bundleRevision) },
        { label: "Artifact IDs", value: review.artifactIds.join(", ") },
        { label: "Tour ID", value: review.tourId },
      ],
    },
    { kind: "section", title: "Response schema" },
    ...splitPresentationText(schemaText, MAX_PRESENTATION_TEXT).map(
      (text): DecisionPresentationBlock => ({ kind: "preformatted", text }),
    ),
  ];
}

/** Build the deterministic brief presentation for a review checkpoint. */
export function buildHumanReviewPresentation(input: {
  summary: string;
  brief: ReviewBrief | ReviewBriefInput | unknown;
  review: Pick<
    HumanReviewContractRecord,
    "bundleId" | "bundleRevision" | "artifactIds" | "tourId" | "responseSchema"
  >;
}): DecisionPresentation {
  const normalizedBrief = normalizePresentationBrief(input.brief);
  return normalizeDecisionPresentation({
    schema: "pi-workflows.decision-presentation.v1",
    summary: input.summary,
    blocks: [...briefBlocks(normalizedBrief), ...reviewContractBlocks(input.review)],
  });
}

/** Create a review decision request from the node contract and prompt. */
export function createHumanReviewRequest(input: {
  runId: string;
  workflowName: string;
  nodeId: string;
  attemptId: string;
  contract: {
    audience: HumanDecisionAudience;
    choices: HumanDecisionChoiceMap;
    review: HumanReviewContractDefinition | HumanReviewContractRecord;
  };
  prompt: HumanReviewPrompt;
  timeout?: HumanDecisionTimeout;
  createdAt?: string;
}): HumanDecisionRequest {
  validateHumanDecisionChoices(input.contract.choices);
  const prompt = parseHumanReviewPrompt(input.prompt, "request");
  if (!prompt.ok) {
    const details = prompt.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
    throw new Error(`Human review request is invalid: ${details}`);
  }
  const value = prompt.value;
  const brief = value.brief ?? input.contract.review.brief;
  if (brief === undefined) {
    throw new Error("Human review request is invalid: request.brief: Missing required field");
  }
  const record = createHumanReviewContractRecord({
    definition: input.contract.review as HumanReviewContractDefinition,
    brief: brief as ReviewBriefInput,
  });
  if (!record.ok) {
    const details = record.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
    throw new Error(`Human review contract is invalid: ${details}`);
  }
  if (typeof input.contract.audience !== "string") {
    throw new Error("Human review request requires a resolved audience string");
  }
  const presentation = buildHumanReviewPresentation({
    summary: value.summary,
    brief: record.value.brief,
    review: record.value,
  });
  return createHumanDecisionRequest({
    runId: input.runId,
    workflowName: input.workflowName,
    nodeId: input.nodeId,
    attemptId: input.attemptId,
    contract: {
      audience: input.contract.audience,
      choices: input.contract.choices,
      review: record.value,
    },
    prompt: {
      title: value.title,
      subject: value.subject,
      presentation,
      ...(value.revision === undefined ? {} : { revision: value.revision }),
      ...(value.expiresAt === undefined ? {} : { expiresAt: value.expiresAt }),
    },
    ...(input.timeout === undefined ? {} : { timeout: input.timeout }),
    ...(input.createdAt === undefined ? {} : { createdAt: input.createdAt }),
  });
}

export { humanDecisionEdge };
