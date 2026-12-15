import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { WorkflowClient } from "../src/client/client.js";
import { WorkflowServer } from "../src/server/server.js";
import { ServerStateStore } from "../src/server/state.js";
import { StateMutationStore, resourceIdFor } from "../src/state/mutation.js";
import { compute, defineWorkflow } from "../src/workflows/definition.js";
import { WorkflowEngine } from "../src/workflows/engine.js";
import {
  HumanDecisionStore,
  choice,
  defineHumanChoices,
  humanDecisionEdge,
} from "../src/workflows/human-decision.js";
import {
  HUMAN_REVIEW_RESPONSE_SCHEMA,
  REVIEW_COMMENT_SCHEMA,
  REVIEW_UNANCHORED_COMMENT_SCHEMA,
  humanReview,
} from "../src/workflows/human-review.js";
import type { HumanReviewResponse } from "../src/workflows/index.js";
import { WorkflowRunStore } from "../src/workflows/store.js";
import { humanRequest, submitCheckpoint } from "./checkpoint-helpers.js";
import {
  ScriptedExecutor,
  makeStateDatabasePath,
  makeTempDir,
  reportBranch,
  waitUntil,
} from "./helpers.js";

const choices = defineHumanChoices({
  approve: choice({ label: "Approve" }),
  reject: choice({ label: "Reject" }),
});

const responseSchema = {
  type: "object",
  properties: { verdict: { type: "string", enum: ["approve", "reject"] } },
  required: ["verdict"],
  additionalProperties: false,
} as const;

const brief = {
  blocks: [
    { kind: "heading" as const, text: "Review" },
    { kind: "paragraph" as const, text: "Inspect the change." },
  ],
};

function reviewWorkflow(options: { timed?: boolean } = {}) {
  const review = humanReview({
    audience: "operator",
    choices,
    review: {
      bundleId: "bundle-1",
      bundleRevision: 1,
      artifactIds: ["diff-1"],
      tourId: "tour-1",
      responseSchema,
    },
    request: ({ input }) => ({
      title: "Review change",
      subject: input,
      summary: "Review the change.",
      brief,
    }),
    ...(options.timed ? { onTimeout: { afterMs: 100, response: defaultResponse() } } : {}),
  });
  return defineWorkflow({
    name: options.timed ? "human-review-timed" : "human-review-engine",
    startAt: "review",
    nodes: {
      review,
      continued: compute({ run: ({ input, outputs }) => ({ input, answer: outputs.review }) }),
      stopped: compute({ run: () => "stopped" }),
    },
    edges: [
      humanDecisionEdge({
        from: "review",
        choices,
        cases: { approve: "continued", reject: "stopped" },
      }),
    ],
  });
}

function defaultResponse(): { choice: "approve"; review: HumanReviewResponse } {
  return {
    choice: "approve" as const,
    review: {
      schema: HUMAN_REVIEW_RESPONSE_SCHEMA,
      data: { verdict: "approve" as const },
      comments: [
        {
          schema: REVIEW_UNANCHORED_COMMENT_SCHEMA,
          body: "Timeout default comment.",
          author: { id: "policy", displayName: "Timeout policy", kind: "system" as const },
        },
      ],
    },
  };
}

function engine(store: WorkflowRunStore) {
  return new WorkflowEngine({ store, executor: new ScriptedExecutor() });
}

describe("human review checkpoints in the engine", () => {
  it("persists typed review responses and comments with the accepted settlement", async () => {
    const store = new WorkflowRunStore(await makeStateDatabasePath("human-review-engine"));
    const decisions = new HumanDecisionStore(store.databasePath, { state: store.state });
    const workflow = reviewWorkflow();
    try {
      const waiting = await engine(store).run(
        workflow,
        { task: "keep original" },
        { runId: "review-run" },
      );
      expect(waiting.state.status).toBe("waiting");
      expect(waiting.state.steps).toHaveLength(0);
      const request = humanRequest(store, waiting.state);
      expect(request.schema).toBe("pi-workflows.human-decision-request.v1");
      expect(request.review?.bundleId).toBe("bundle-1");
      expect(request.expiresAt).toBeUndefined();
      expect(await decisions.readRequest(request.decisionId)).toEqual(request);

      const response: { choice: "approve"; review: HumanReviewResponse } = {
        choice: "approve",
        review: {
          schema: HUMAN_REVIEW_RESPONSE_SCHEMA,
          data: { verdict: "approve" },
          comments: [
            {
              schema: REVIEW_COMMENT_SCHEMA,
              target: { kind: "line", path: "src/a.ts", line: 4 },
              body: "Anchored comment.",
              author: { id: "human-1", displayName: "Human", kind: "human" as const },
            },
            {
              schema: REVIEW_UNANCHORED_COMMENT_SCHEMA,
              body: "Unanchored comment.",
              author: { id: "human-1", displayName: "Human", kind: "human" as const },
            },
          ],
        },
      };
      const accepted = await decisions.accept(request, {
        ...response,
        decisionId: request.decisionId,
        requestDigest: request.requestDigest,
        source: { channel: "pi", actorId: "person", eventId: "event" },
        idempotencyKey: "event",
      });
      expect(accepted.decision.response).toEqual(response);
      const resolved = await decisions.readResolved(request.decisionId);
      expect(resolved?.response).toEqual(response);
      submitCheckpoint(store, waiting.state, accepted.decision.response);

      const done = await engine(store).resumeRun(workflow, waiting.runId);
      expect(done.state.status).toBe("completed");
      expect(done.state.finalOutput).toEqual({
        input: { task: "keep original" },
        answer: response,
      });
      expect(done.state.humanDecision).toMatchObject({
        provenance: "human",
        response: { review: { comments: response.review.comments } },
      });
      expect(done.state.steps[0]?.attemptId).toBe(waiting.state.currentAttemptId);
      expect(
        await decisions.accept(request, {
          ...response,
          decisionId: request.decisionId,
          requestDigest: request.requestDigest,
          source: { channel: "pi", actorId: "person", eventId: "event" },
          idempotencyKey: "event",
        }),
      ).toMatchObject({ status: "adopted" });
    } finally {
      store.close();
    }
  });

  it("settles the exact attempt through the declared timeout default and persists comments", async () => {
    const store = new WorkflowRunStore(await makeStateDatabasePath("human-review-timeout"));
    const workflow = reviewWorkflow({ timed: true });
    try {
      const waiting = await engine(store).run(
        workflow,
        { task: "timed" },
        { runId: "review-timeout" },
      );
      expect(waiting.state.status).toBe("waiting");
      const request = humanRequest(store, waiting.state);
      expect(request.expiresAt).toBeDefined();
      expect(request.defaultResponse).toEqual(defaultResponse());

      const resourceId = resourceIdFor("run", waiting.runId);
      const revision = store.state.connection
        .prepare("SELECT revision FROM resources WHERE resource_id = ?")
        .get(resourceId) as { revision: number };
      const now = Date.parse(request.expiresAt!) + 1_000;
      const mutations = new StateMutationStore(store.state);
      const claim = mutations.claim({
        resourceId,
        ownerType: "session",
        ownerId: "timeout-owner",
        expectedRevision: revision.revision,
        leaseMs: 60_000,
        now,
      });
      if (claim === undefined) throw new Error("run claim missing");
      const decisions = new HumanDecisionStore(store.databasePath, {
        state: store.state,
        authorityProvider: () => ({
          actor: { type: "session", id: claim.ownerId },
          ownerType: claim.ownerType,
          ownerId: claim.ownerId,
          token: claim.token,
          generation: claim.generation,
        }),
      });
      const accepted = await decisions.resolveTimeout(request, new Date(now));
      expect(accepted.decision.provenance).toBe("timeout");
      expect(accepted.decision.response).toEqual(defaultResponse());
      expect(await decisions.readResolved(request.decisionId)).toEqual(accepted.decision);
      submitCheckpoint(store, waiting.state, accepted.decision.response);

      const ownedStore = new WorkflowRunStore(store.databasePath, {
        state: store.state,
        authorityProvider: () => ({
          actor: { type: "session", id: claim.ownerId },
          ownerType: claim.ownerType,
          ownerId: claim.ownerId,
          token: claim.token,
          generation: claim.generation,
        }),
      });
      const done = await engine(ownedStore).resumeRun(workflow, waiting.runId);
      expect(done.state.status).toBe("completed");
      expect(done.state.finalOutput).toEqual({
        input: { task: "timed" },
        answer: defaultResponse(),
      });
      expect(done.state.humanDecision).toMatchObject({
        provenance: "timeout",
        response: {
          review: { comments: defaultResponse().review.comments },
        },
      });
      expect(done.state.steps[0]?.attemptId).toBe(waiting.state.currentAttemptId);
    } finally {
      store.close();
    }
  });

  it("rejects a model-facing answer for a review checkpoint without settling it", async () => {
    const cwd = await makeTempDir("human-review-server-project");
    const databasePath = await makeStateDatabasePath("human-review-server");
    const workflowPath = path.join(cwd, "review.workflow.ts");
    await fs.writeFile(
      workflowPath,
      `import { compute, defineWorkflow, humanReview, choice, defineHumanChoices, humanDecisionEdge } from ${JSON.stringify(
        path.resolve("src/workflows/index.ts"),
      )};
const choices = defineHumanChoices({ approve: choice({ label: "Approve" }), reject: choice({ label: "Reject" }) });
export default defineWorkflow({
  name: "server-human-review",
  startAt: "review",
  nodes: {
    review: humanReview({
      audience: "operator",
      choices,
      review: {
        bundleId: "bundle-1",
        bundleRevision: 1,
        artifactIds: ["diff-1"],
        tourId: "tour-1",
        responseSchema: {
          type: "object",
          properties: { verdict: { type: "string" } },
          required: ["verdict"],
          additionalProperties: false,
        },
      },
      request: () => ({
        title: "Review change",
        subject: { action: "test" },
        summary: "Review the change.",
        brief: { blocks: [{ kind: "paragraph", text: "Inspect the diff." }] },
      }),
    }),
    done: compute({ run: ({ outputs }) => outputs.review }),
  },
  edges: [humanDecisionEdge({ from: "review", choices, cases: { approve: "done", reject: "done" } })],
});\n`,
    );
    const server = new WorkflowServer({ databasePath, claimPollMs: 10 });
    const client = new WorkflowClient({ databasePath, clientId: "review-server-client" });
    const observed = new ServerStateStore(databasePath, { readOnly: true });
    await server.start();
    try {
      const resolved = await client.resolveWorkflow({ cwd, workflowRef: workflowPath });
      const started = await client.request({
        operation: "run.start",
        runId: "review-server-run",
        payload: {
          projectPath: cwd,
          workflowName: resolved.workflowName,
          workflowSourceRef: resolved.workflowSourceRef,
          workflowSource: resolved.workflowSource,
          definitionDigest: resolved.definitionDigest,
          definitionSnapshot: resolved.definitionSnapshot,
          input: { value: 1 },
          launchOptions: {},
          originSessionId: "review-session",
          executionMode: "headless",
        },
      });
      expect(started.outcome).toBe("accepted");
      await waitUntil(
        () => observed.listPendingInteractions("review-session").length === 1,
        30_000,
      );
      const interaction = observed.listPendingInteractions("review-session")[0];
      if (interaction === undefined) throw new Error("interaction missing");
      expect(interaction.kind).toBe("decision");
      const watched = await client.request({
        operation: "view.session.watch",
        payload: {
          subscriptionId: "review-watch",
          sessionId: "review-session",
          coordinator: true,
        },
      });
      const authority = {
        targetSessionId: "review-session",
        coordinatorEpoch: (watched.receipt as { coordinatorEpoch: string }).coordinatorEpoch,
      };
      await reportBranch(client, authority, { workflowMessageId: null, isIdle: true });
      const rejected = await client.request({
        operation: "checkpoint.answer",
        requestId: "model-answer-review",
        idempotencyKey: "model-answer-review",
        runId: interaction.runId,
        payload: {
          ...authority,
          requestId: interaction.requestId,
          submissionId: "model-answer-review",
          input: { choice: "approve" },
        },
      });
      expect(rejected).toMatchObject({
        outcome: "rejected",
        error: expect.stringMatching(/Protected human decisions and human review checkpoints/u),
      });
      expect(observed.getInteraction(interaction.requestId)?.status).toBe("pending");
      expect(
        observed.state.connection
          .prepare("SELECT COUNT(*) AS count FROM interactive_submissions")
          .get(),
      ).toEqual({ count: 0 });
      expect(
        observed.state.connection
          .prepare("SELECT COUNT(*) AS count FROM human_decision_resolutions")
          .get(),
      ).toEqual({ count: 0 });
    } finally {
      observed.close();
      await client.close();
      await server.stop();
    }
  }, 60_000);
});
