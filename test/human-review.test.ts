import { describe, expect, it } from "vitest";
import { isWorkflowAuthoringError } from "../src/workflows/authoring-error.js";
import {
  BOUNDED_JSON_SCHEMA_MAX_BYTES,
  BOUNDED_JSON_SCHEMA_MAX_DEPTH,
  BOUNDED_JSON_SCHEMA_MAX_NODES,
  HUMAN_REVIEW_CONTRACT_SCHEMA,
  HUMAN_REVIEW_RESPONSE_SCHEMA,
  REVIEW_COMMENT_SCHEMA,
  REVIEW_UNANCHORED_COMMENT_SCHEMA,
  buildHumanReviewPresentation,
  boundedJsonDataIssues,
  boundedJsonSchemaIssues,
  choice,
  createHumanDecisionRequest,
  createHumanReviewContractRecord,
  createHumanReviewRequest,
  decisionDocumentSegments,
  defineHumanChoices,
  humanDecision,
  humanDecisionChannelRequest,
  humanDecisionEdge,
  humanReview,
  parseHumanReviewContractRecord,
  parseHumanReviewPrompt,
  parseHumanReviewResponse,
  parseReviewUnanchoredComment,
  textInput,
  validateHumanDecisionRequestIntegrity,
  validateHumanDecisionResponse,
  validateHumanDecisionSubmission,
} from "../src/workflows/index.js";
import { canonicalJson, createDefinitionSnapshot } from "../src/workflows/index.js";
import type {
  HumanDecisionPrompt,
  HumanDecisionResponse,
  HumanReviewPrompt,
  HumanReviewResponse,
} from "../src/workflows/index.js";
import { assertValidCheckpointNode } from "../src/workflows/schema.js";

const choices = defineHumanChoices({
  approve: choice({ label: "Approve" }),
  reject: choice({
    label: "Request changes",
    input: textInput({ name: "notes", prompt: "What should change?", minLength: 2, maxLength: 20 }),
  }),
});

const responseSchema = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: ["approve", "changes"] },
    score: { type: "integer", minimum: 0, maximum: 10 },
  },
  required: ["verdict"],
  additionalProperties: false,
} as const;

const reviewDefinition = {
  bundleId: "bundle-1",
  bundleRevision: 2,
  artifactIds: ["diff-1", "tests-1"],
  tourId: "tour-1",
  responseSchema,
};

const brief = {
  blocks: [
    { kind: "heading" as const, text: "Changes" },
    { kind: "paragraph" as const, text: "Review the produced change." },
  ],
};

function prompt(overrides: Partial<HumanReviewPrompt> = {}): HumanReviewPrompt {
  return {
    title: "Review the change",
    subject: { internal: "machine-only" },
    summary: "Review the change and submit a verdict.",
    brief,
    ...overrides,
  };
}

function reviewNode() {
  return humanReview({
    audience: "operator",
    choices,
    review: reviewDefinition,
    request: () => prompt(),
  });
}

function reviewRequest(overrides: { attemptId?: string; createdAt?: string } = {}) {
  return createHumanReviewRequest({
    runId: "run-a",
    workflowName: "workflow-a",
    nodeId: "review",
    attemptId: overrides.attemptId ?? "attempt-a",
    contract: reviewNode().humanReview!,
    prompt: prompt(),
    createdAt: overrides.createdAt ?? "2026-09-01T00:00:00.000Z",
  });
}

function validReviewResponse(comments = true): {
  choice: "approve";
  review: HumanReviewResponse;
} {
  return {
    choice: "approve",
    review: {
      schema: HUMAN_REVIEW_RESPONSE_SCHEMA,
      data: { verdict: "approve", score: 9 },
      ...(comments
        ? {
            comments: [
              {
                schema: REVIEW_COMMENT_SCHEMA,
                target: { kind: "line" as const, path: "src/a.ts", line: 3 },
                body: "Consider the edge case.",
                author: { id: "person-1", displayName: "Person", kind: "human" as const },
              },
              {
                schema: REVIEW_UNANCHORED_COMMENT_SCHEMA,
                body: "Overall looks good.",
                author: { id: "person-1", displayName: "Person", kind: "human" as const },
                suggestion: { replacementText: "" },
              },
            ],
          }
        : {}),
    },
  };
}

describe("humanReview authoring contract", () => {
  it("stays a checkpoint and routes choices with humanDecisionEdge", () => {
    const node = reviewNode();
    expect(node.nodeType).toBe("checkpoint");
    expect(node.humanReview?.review).toMatchObject(reviewDefinition);
    expect(node.summary).toBe("human review for operator");
    expect(
      humanDecisionEdge({
        from: "review",
        choices,
        cases: { approve: "done", reject: "revise" },
      }),
    ).toEqual({
      from: "review",
      switch: { on: "$.choice", cases: { approve: "done", reject: "revise" } },
    });
  });

  it("round-trips a review request and its normalized contract record", () => {
    const request = reviewRequest();
    expect(request.schema).toBe("pi-workflows.human-decision-request.v1");
    expect(request.review?.schema).toBe(HUMAN_REVIEW_CONTRACT_SCHEMA);
    expect(request.review?.bundleId).toBe("bundle-1");
    expect(request.review?.bundleRevision).toBe(2);
    expect(request.review?.artifactIds).toEqual(["diff-1", "tests-1"]);
    expect(request.review?.tourId).toBe("tour-1");
    expect(request.review?.responseSchemaDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(request.review?.brief.presentationDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(parseHumanReviewContractRecord(request.review)).toEqual({
      ok: true,
      value: request.review,
    });
    expect(validateHumanDecisionRequestIntegrity(request)).toBe(request);
  });

  it("keeps brief and presentation digests stable across attempts and runs", () => {
    const first = reviewRequest();
    const second = createHumanReviewRequest({
      runId: "run-b",
      workflowName: "workflow-a",
      nodeId: "review",
      attemptId: "attempt-b",
      contract: reviewNode().humanReview!,
      prompt: prompt(),
      createdAt: "2026-09-01T00:00:00.000Z",
    });
    expect(second.review?.brief.presentationDigest).toBe(first.review?.brief.presentationDigest);
    expect(second.presentationDigest).toBe(first.presentationDigest);
    expect(second.requestDigest).not.toBe(first.requestDigest);
    const sameRequest = reviewRequest();
    expect(sameRequest.requestDigest).toBe(first.requestDigest);
    expect(sameRequest.decisionId).toBe(first.decisionId);
  });

  it("snapshots the static review contract into the definition snapshot", () => {
    const snapshot = createDefinitionSnapshot({
      schema: "pi-workflows.workflow-definition.v1",
      name: "snapshot-review",
      startAt: "review",
      nodes: { review: reviewNode() },
      edges: [],
    } as never);
    expect(snapshot.nodes.review?.humanReview).toMatchObject({
      audience: "operator",
      review: {
        bundleId: "bundle-1",
        bundleRevision: 2,
        artifactIds: ["diff-1", "tests-1"],
        tourId: "tour-1",
        responseSchemaDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
      },
    });
    expect(snapshot.nodes.review?.humanDecision?.audience).toBe("operator");
    expect(() => canonicalJson(snapshot)).not.toThrow();
  });

  it("rejects removed and unknown authoring fields with replacements and field paths", () => {
    const expectRemoved = (action: () => unknown, pattern: RegExp, field?: string): void => {
      try {
        action();
        throw new Error("expected authoring error");
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        expect(isWorkflowAuthoringError(error)).toBe(true);
        expect((error as Error).message).toMatch(pattern);
        if (field !== undefined) {
          expect((error as { field?: string }).field).toBe(field);
        }
      }
    };
    expectRemoved(
      () =>
        humanDecision({ audience: "operator", choices, request: () => ({}), review: {} } as never),
      /humanReview\(\)/u,
      "humanDecision.review",
    );
    expectRemoved(
      () =>
        humanReview({
          ...reviewNodeDefinition(),
          review: { ...reviewDefinition, tour: "t" },
        } as never),
      /review\.tour.*use tourId/u,
      "humanReview.review.tour",
    );
    expectRemoved(
      () =>
        humanReview({
          ...reviewNodeDefinition(),
          review: { ...reviewDefinition, bundle: "b" },
        } as never),
      /review\.bundle.*use bundleId/u,
      "humanReview.review.bundle",
    );
    expectRemoved(
      () =>
        humanReview({
          ...reviewNodeDefinition(),
          review: { ...reviewDefinition, revision: 1 },
        } as never),
      /review\.revision.*use bundleRevision/u,
      "humanReview.review.revision",
    );
    expectRemoved(
      () =>
        humanReview({
          ...reviewNodeDefinition(),
          review: { ...reviewDefinition, artifacts: ["a"] },
        } as never),
      /review\.artifacts.*use artifactIds/u,
      "humanReview.review.artifacts",
    );
    expectRemoved(
      () =>
        humanReview({
          ...reviewNodeDefinition(),
          review: { ...reviewDefinition, schema: responseSchema },
        } as never),
      /review\.schema.*use responseSchema/u,
      "humanReview.review.schema",
    );
    expectRemoved(
      () =>
        humanReview({
          ...reviewNodeDefinition(),
          onTimeout: { deadline: 100, response: validReviewResponse() },
        } as never),
      /onTimeout\.deadline.*use afterMs/u,
      "humanReview.onTimeout.deadline",
    );
    expectRemoved(
      () => humanReview({ ...reviewNodeDefinition(), unknownField: true } as never),
      /humanReview\.unknownField.*unknown field/u,
      "humanReview.unknownField",
    );
  });

  it("rejects unsupported JSON-Schema keywords and bounds at definition time", () => {
    for (const [keyword, schema] of [
      ["$ref", { type: "object", $ref: "#/x" }],
      ["$id", { type: "object", $id: "x" }],
      ["oneOf", { type: "object", oneOf: [{ type: "string" }] }],
      ["format", { type: "string", format: "email" }],
    ] as const) {
      expect(() =>
        humanReview({
          ...reviewNodeDefinition(),
          review: { ...reviewDefinition, responseSchema: schema },
        } as never),
      ).toThrow(new RegExp(`${keyword.replace("$", "\\$")} is an unsupported keyword`));
    }
    expect(() =>
      humanReview({
        ...reviewNodeDefinition(),
        review: {
          ...reviewDefinition,
          responseSchema: { type: "string", items: { type: "string" } },
        },
      } as never),
    ).toThrow(/items is not supported for type string/u);
    expect(boundedJsonSchemaIssues(responseSchema, "schema")).toEqual([]);
    expect(boundedJsonDataIssues(responseSchema, { verdict: 3 }, "data")).toEqual([
      "data.verdict: expected string, got integer",
    ]);
  });

  it("enforces schema size, depth, and node-count bounds", () => {
    const huge = {
      type: "object",
      title: "x".repeat(BOUNDED_JSON_SCHEMA_MAX_BYTES),
    };
    expect(() =>
      humanReview({
        ...reviewNodeDefinition(),
        review: { ...reviewDefinition, responseSchema: huge },
      } as never),
    ).toThrow(new RegExp(`limit is ${BOUNDED_JSON_SCHEMA_MAX_BYTES}`));

    let deep: Record<string, unknown> = { type: "string" };
    for (let index = 0; index < BOUNDED_JSON_SCHEMA_MAX_DEPTH + 1; index += 1) {
      deep = { type: "object", properties: { child: deep } };
    }
    expect(boundedJsonSchemaIssues(deep, "schema").join("\n")).toMatch(
      new RegExp(`maximum schema depth ${BOUNDED_JSON_SCHEMA_MAX_DEPTH}`),
    );

    const wide = {
      type: "object",
      allOf: Array.from({ length: BOUNDED_JSON_SCHEMA_MAX_NODES }, () => ({ type: "null" })),
    };
    expect(boundedJsonSchemaIssues(wide, "schema").join("\n")).toMatch(
      new RegExp(`maximum schema nodes ${BOUNDED_JSON_SCHEMA_MAX_NODES}`),
    );
  });

  it("rejects a static review brief whose generated presentation exceeds the bound", () => {
    expect(() =>
      humanReview({
        ...reviewNodeDefinition(),
        review: {
          ...reviewDefinition,
          brief: {
            blocks: Array.from({ length: 5 }, () => ({
              kind: "paragraph" as const,
              text: "x".repeat(15_000),
            })),
          },
        },
      } as never),
    ).toThrow(/humanReview\.review\.brief.*limit is 64000/u);
  });

  it("rejects legacy checkpoint review fields and invalid review nodes in schema validation", () => {
    const node = reviewNode();
    expect(() => assertValidCheckpointNode({ ...node, review: {} } as never, "review")).toThrow(
      /review is not supported anymore; use humanReview\(\)/u,
    );
    expect(() =>
      assertValidCheckpointNode({ ...node, humanDecision: {} } as never, "review"),
    ).toThrow(/cannot declare both humanDecision and humanReview/u);
    const broken = reviewNode();
    broken.humanReview = {
      ...broken.humanReview!,
      review: {
        ...broken.humanReview!.review,
        responseSchema: { type: "object", $ref: "#/x" },
      },
    };
    expect(() => assertValidCheckpointNode(broken, "review")).toThrow(
      /humanReview\.review\.responseSchema.*\$ref is an unsupported keyword/u,
    );
  });

  it("keeps quoted property paths intact in review response data issues", () => {
    const schema = {
      type: "object",
      properties: { "a: b": { type: "string" } },
      required: ["a: b"],
      additionalProperties: false,
    };
    const parsed = parseHumanReviewResponse(
      { schema: HUMAN_REVIEW_RESPONSE_SCHEMA, data: { "a: b": 1 } },
      schema,
    );
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.issues[0]?.path).toBe('review.data["a: b"]');
    expect(parsed.issues[0]?.message).toBe("expected string, got integer");
  });

  it("rejects unknown prompt fields and validates dynamic defaults at request creation", () => {
    const parsed = parseHumanReviewPrompt({
      ...prompt(),
      presentation: { schema: "pi-workflows.decision-presentation.v1" },
    });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.issues[0]).toMatchObject({
        path: "request.presentation",
        message: expect.stringContaining("use brief"),
      });
    }
    const invalid = parseHumanReviewPrompt({ ...prompt(), extra: true });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.issues[0]?.path).toBe("request.extra");

    const node = reviewNode();
    expect(() =>
      createHumanReviewRequest({
        runId: "run-a",
        workflowName: "workflow-a",
        nodeId: "review",
        attemptId: "attempt-a",
        contract: node.humanReview!,
        prompt: prompt(),
        timeout: { afterMs: 100, response: { choice: "approve" } },
      }),
    ).toThrow(/requires a review payload/u);
  });

  it("validates a static timeout default at definition time", () => {
    expect(() =>
      humanReview({
        ...reviewNodeDefinition(),
        onTimeout: { afterMs: 100, response: { choice: "approve" } },
      } as never),
    ).toThrow(/onTimeout\.response.*requires a review payload/u);
    expect(() =>
      humanReview({
        ...reviewNodeDefinition(),
        onTimeout: {
          afterMs: 100,
          response: {
            choice: "approve",
            review: { schema: HUMAN_REVIEW_RESPONSE_SCHEMA, data: {} },
          },
        },
      } as never),
    ).toThrow(/verdict: required property is missing/u);
    const valid = humanReview({
      ...reviewNodeDefinition(),
      onTimeout: { afterMs: 100, response: validReviewResponse() },
    });
    expect(valid.humanReview?.onTimeout).toMatchObject({ afterMs: 100 });
  });

  it("reuses choice and text-input validation guards", () => {
    expect(() =>
      humanReview({
        ...reviewNodeDefinition(),
        choices: { approve: { label: "Same" }, reject: { label: "Same" } },
      }),
    ).toThrow(/duplicated/u);
    expect(() =>
      humanReview({
        ...reviewNodeDefinition(),
        choices: { approve: { label: "Bad", input: { kind: "number" } } } as never,
      }),
    ).toThrow(/kind must be text/u);
    const request = reviewRequest();
    expect(() =>
      validateHumanDecisionResponse(request, {
        ...validReviewResponse(),
        choice: "reject",
        input: { notes: "x" },
      }),
    ).toThrow(/length must be 2 through 20/u);
    expect(() =>
      validateHumanDecisionResponse(request, {
        ...validReviewResponse(),
        choice: "approve",
        input: { notes: "not allowed" },
      }),
    ).toThrow(/does not accept input/u);
    expect(() =>
      validateHumanDecisionResponse(request, {
        ...validReviewResponse(),
        choice: "missing",
      }),
    ).toThrow(/not available/u);
  });
});

function reviewNodeDefinition() {
  return {
    audience: "operator",
    choices,
    review: reviewDefinition,
    request: () => prompt(),
  };
}

describe("review responses and comments", () => {
  it("accepts typed data with anchored and unanchored comments", () => {
    const request = reviewRequest();
    const response = validateHumanDecisionResponse(request, validReviewResponse());
    expect(response).toMatchObject({
      choice: "approve",
      review: {
        schema: HUMAN_REVIEW_RESPONSE_SCHEMA,
        data: { verdict: "approve", score: 9 },
        comments: [
          { schema: REVIEW_COMMENT_SCHEMA, target: { kind: "line", path: "src/a.ts", line: 3 } },
          {
            schema: REVIEW_UNANCHORED_COMMENT_SCHEMA,
            body: "Overall looks good.",
            suggestion: { replacementText: "" },
          },
        ],
      },
    });
    expect(
      validateHumanDecisionResponse(request, {
        ...validReviewResponse(false),
        choice: "reject",
        input: { notes: "please change" },
      } satisfies HumanDecisionResponse),
    ).toEqual({
      choice: "reject",
      input: { notes: "please change" },
      review: { schema: HUMAN_REVIEW_RESPONSE_SCHEMA, data: { verdict: "approve", score: 9 } },
    });
  });

  it("rejects invalid review data and malformed comment envelopes", () => {
    const request = reviewRequest();
    expect(() =>
      validateHumanDecisionResponse(request, {
        choice: "approve",
        review: { schema: HUMAN_REVIEW_RESPONSE_SCHEMA, data: { verdict: "approve", score: 11 } },
      }),
    ).toThrow(/score: must be <= 10/u);
    expect(() =>
      validateHumanDecisionResponse(request, {
        choice: "approve",
        review: {
          schema: HUMAN_REVIEW_RESPONSE_SCHEMA,
          data: { verdict: "approve" },
          extra: true,
        },
      }),
    ).toThrow(/extra: Unknown field/u);
    expect(() =>
      validateHumanDecisionResponse(request, {
        choice: "approve",
        review: {
          schema: HUMAN_REVIEW_RESPONSE_SCHEMA,
          data: { verdict: "approve" },
          comments: [
            {
              schema: REVIEW_UNANCHORED_COMMENT_SCHEMA,
              target: { kind: "file", path: "a.ts" },
              body: "bad",
              author: { id: "a", displayName: "A", kind: "human" },
            },
          ],
        },
      }),
    ).toThrow(/Unknown field/u);
  });

  it("keeps plain decision responses and envelopes strict", () => {
    const plain = createHumanDecisionRequest({
      runId: "run-a",
      workflowName: "workflow-a",
      nodeId: "approve",
      attemptId: "attempt-a",
      contract: {
        audience: "operator",
        choices: defineHumanChoices({ approve: choice({ label: "Approve" }) }),
      },
      prompt: {
        title: "Approve",
        subject: {},
        presentation: {
          schema: "pi-workflows.decision-presentation.v1",
          summary: "Approve it.",
          blocks: [],
        },
      } satisfies HumanDecisionPrompt,
      createdAt: "2026-09-01T00:00:00.000Z",
    });
    expect(() => validateHumanDecisionResponse(plain, validReviewResponse())).toThrow(
      /does not accept a review payload/u,
    );
    expect(() =>
      validateHumanDecisionResponse(plain, { choice: "approve", unknown: true }),
    ).toThrow(/unknown field "unknown"/u);
    const submission = {
      decisionId: plain.decisionId,
      requestDigest: plain.requestDigest,
      choice: "approve",
      source: { channel: "pi", actorId: "person", eventId: "event" },
      idempotencyKey: "event",
    };
    expect(validateHumanDecisionSubmission(plain, submission)).toMatchObject({
      decisionId: plain.decisionId,
      choice: "approve",
    });
  });

  it("parses review response and unanchored comments directly", () => {
    const response = parseHumanReviewResponse(
      {
        schema: HUMAN_REVIEW_RESPONSE_SCHEMA,
        data: { verdict: "approve" },
        comments: [
          {
            schema: REVIEW_UNANCHORED_COMMENT_SCHEMA,
            body: "No anchor.",
            author: { id: "a", displayName: "A", kind: "agent" },
          },
        ],
      },
      { type: "object", properties: { verdict: { type: "string" } }, required: ["verdict"] },
    );
    expect(response.ok).toBe(true);
    expect(
      parseReviewUnanchoredComment({
        schema: REVIEW_UNANCHORED_COMMENT_SCHEMA,
        body: "No target",
        author: { id: "a", displayName: "A", kind: "agent" },
      }),
    ).toMatchObject({ ok: true });
    expect(
      parseReviewUnanchoredComment({
        schema: REVIEW_UNANCHORED_COMMENT_SCHEMA,
        body: "No target",
        author: { id: "a", displayName: "A", kind: "agent" },
        target: { kind: "file", path: "a.ts" },
      }),
    ).toMatchObject({ ok: false });
  });

  it("creates a normalized contract record and rejects digest tampering", () => {
    const created = createHumanReviewContractRecord({ definition: reviewDefinition, brief });
    expect(created.ok).toBe(true);
    if (!created.ok) throw new Error("contract failed");
    expect(created.value.brief.blocks).toHaveLength(2);
    expect(
      parseHumanReviewContractRecord({
        ...created.value,
        responseSchemaDigest: "0".repeat(64),
      }),
    ).toMatchObject({ ok: false });
  });
});

describe("review presentation integrity", () => {
  it("renders brief blocks, contract fields, schema, figures, choices, and timeout", () => {
    const request = createHumanReviewRequest({
      runId: "run-a",
      workflowName: "workflow-a",
      nodeId: "review",
      attemptId: "attempt-a",
      contract: reviewNode().humanReview!,
      prompt: prompt({
        brief: {
          blocks: [
            { kind: "heading", text: "Overview" },
            { kind: "paragraph", text: "Review the diff." },
            {
              kind: "figure",
              caption: "HTML diff preview",
              contentRef: `sha256:${"a".repeat(64)}`,
              digest: "b".repeat(64),
              mediaType: "text/html",
              byteSize: 2048,
            },
          ],
        },
      }),
      timeout: { afterMs: 60_000, response: validReviewResponse() },
      createdAt: "2026-09-01T00:00:00.000Z",
    });
    const channel = humanDecisionChannelRequest(request);
    expect(channel).not.toHaveProperty("subject");
    expect(JSON.stringify(channel)).not.toContain("machine-only");
    expect(channel.review?.bundleId).toBe("bundle-1");
    const texts = decisionDocumentSegments(channel)
      .map((segment) => segment.text)
      .join("\n");
    expect(texts).toContain("Overview");
    expect(texts).toContain("Review the diff.");
    expect(texts).toContain("HTML diff preview");
    expect(texts).toContain(`sha256:${"a".repeat(64)}`);
    expect(texts).toContain("b".repeat(64));
    expect(texts).toContain("Bundle ID: bundle-1");
    expect(texts).toContain("Response schema");
    expect(texts).toContain("Approve");
    expect(texts).toContain("If no answer is accepted by");
    expect(channel.presentation.blocks.some((block) => block.kind === "figure")).toBe(true);
  });

  it("gives identical definitions the same presentation and changes the digest with figure fields", () => {
    const first = reviewRequest();
    const second = reviewRequest();
    expect(second.presentationDigest).toBe(first.presentationDigest);
    expect(second.presentation).toEqual(first.presentation);

    const figureDigest = (digest: string) =>
      buildHumanReviewPresentation({
        summary: "Review.",
        brief: {
          blocks: [
            {
              kind: "figure",
              caption: "Preview",
              contentRef: `sha256:${"c".repeat(64)}`,
              digest,
              mediaType: "text/html",
              byteSize: 10,
            },
          ],
        },
        review: reviewDefinition,
      });
    const original = figureDigest("d".repeat(64));
    const changed = figureDigest("e".repeat(64));
    expect(original).not.toEqual(changed);
    expect(original.blocks[0]).toMatchObject({ kind: "figure", digest: "d".repeat(64) });
    expect(() =>
      buildHumanReviewPresentation({
        summary: "Review.",
        brief: {
          blocks: [
            {
              kind: "figure",
              caption: "Preview",
              contentRef: "not-a-ref",
              digest: "d".repeat(64),
              mediaType: "text/html",
              byteSize: 10,
            },
          ],
        },
        review: reviewDefinition,
      }),
    ).toThrow(/contentRef/u);
  });

  it("pins the review contract digest to canonical review JSON", () => {
    const request = reviewRequest();
    expect(request.review?.responseSchemaDigest).toBe(
      parseHumanReviewContractRecord(request.review).ok
        ? request.review?.responseSchemaDigest
        : "invalid",
    );
    expect(request.presentation.schema).toBe("pi-workflows.decision-presentation.v1");
  });
});

describe("humanReview API edge coverage", () => {
  it("accepts a dynamic audience and timeout callback and rejects malformed records", () => {
    const node = humanReview({
      audience: async ({ input }) => (input as { audience: string }).audience,
      choices,
      review: reviewDefinition,
      request: () => prompt(),
      onTimeout: () => ({ afterMs: 10, response: validReviewResponse() }),
    });
    expect(typeof node.humanReview?.audience).toBe("function");
    expect(typeof node.humanReview?.onTimeout).toBe("function");
    expect(() => humanReview({ ...reviewNodeDefinition(), audience: "bad/name" } as never)).toThrow(
      /audience/u,
    );
    expect(() => humanReview({ ...reviewNodeDefinition(), request: null } as never)).toThrow(
      /request must be a function/u,
    );
    expect(() =>
      humanReview({
        ...reviewNodeDefinition(),
        review: { ...reviewDefinition, artifactIds: [] },
      } as never),
    ).toThrow(/non-empty array/u);
    expect(() =>
      humanReview({
        ...reviewNodeDefinition(),
        review: { ...reviewDefinition, bundleRevision: 0 },
      } as never),
    ).toThrow(/positive safe integer/u);
    expect(() =>
      humanReview({
        ...reviewNodeDefinition(),
        review: { ...reviewDefinition, artifactIds: ["a", "a"] },
      } as never),
    ).toThrow(/duplicates an earlier artifact id/u);
  });

  it("rejects invalid review contract records and missing prompt fields", () => {
    expect(parseHumanReviewContractRecord({}).ok).toBe(false);
    expect(
      parseHumanReviewContractRecord({
        schema: HUMAN_REVIEW_CONTRACT_SCHEMA,
        bundleId: "b",
        bundleRevision: 1,
        artifactIds: ["a"],
        tourId: "t",
        responseSchema,
        responseSchemaDigest: "0".repeat(64),
        brief: {
          schema: "pi-workflows.review-brief.v1",
          revision: 1,
          blocks: [],
          presentationDigest: "0".repeat(64),
        },
      }).ok,
    ).toBe(false);
    expect(parseHumanReviewPrompt({ title: "x" }).ok).toBe(false);
    expect(() =>
      createHumanReviewRequest({
        runId: "r",
        workflowName: "w",
        nodeId: "n",
        attemptId: "a",
        contract: { audience: "operator", choices, review: reviewDefinition },
        prompt: { title: "Review", subject: {}, summary: "No brief." },
      }),
    ).toThrow(/request\.brief/u);
  });

  it("validates dynamically created requests with review integrity changes", () => {
    const request = reviewRequest();
    expect(() =>
      validateHumanDecisionRequestIntegrity({
        ...request,
        review: { ...request.review!, bundleId: "other-bundle" },
      }),
    ).toThrow(/request digest/u);
    expect(
      validateHumanDecisionResponse(request, {
        choice: "approve",
        review: {
          schema: HUMAN_REVIEW_RESPONSE_SCHEMA,
          data: { verdict: "approve" },
          comments: [
            {
              schema: REVIEW_COMMENT_SCHEMA,
              target: { kind: "range", path: "a.ts", startLine: 5, endLine: 2 },
              body: "Reversed range normalizes.",
              author: { id: "a", displayName: "A", kind: "human" },
            },
          ],
        },
      }),
    ).toMatchObject({
      review: {
        comments: [
          {
            target: { kind: "range", path: "a.ts", startLine: 2, endLine: 5 },
          },
        ],
      },
    });
  });
});
