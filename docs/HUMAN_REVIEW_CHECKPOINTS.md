# Human review checkpoints

`humanReview()` extends the existing checkpoint contract with a typed review
request. It keeps `nodeType: "checkpoint"`, executes on the same checkpoint
primitive, and completes one exact attempt in the same run. No new engine node
type and no new SQLite table are added.

The review contract reuses the HCO-143 models in [Review contracts](REVIEW_CONTRACTS.md):
`ReviewBrief`, `ReviewComment`, `ReviewTarget`, canonical JSON, review digests,
and revision arithmetic. Tour geometry, anchor resolution, and line-count checks
belong to HCO-124 and are not performed here. The contract validates target
shape only, so later target kinds remain compatible.

## Authoring API

```typescript
const choices = defineHumanChoices({
  approve: choice({ label: "Approve" }),
  changes: choice({
    label: "Request changes",
    input: textInput({ name: "notes", prompt: "What must change?" }),
  }),
});

humanReview({
  audience: "operator",
  choices,
  review: {
    bundleId: "bundle-1",
    bundleRevision: 1,
    artifactIds: ["diff-1", "test-1"],
    tourId: "tour-1",
    responseSchema: {
      type: "object",
      properties: {
        verdict: { type: "string", enum: ["approve", "changes"] },
      },
      required: ["verdict"],
      additionalProperties: false,
    },
  },
  request: () => ({
    title: "Review the change",
    subject: { files: ["src/a.ts"] },
    summary: "Review the produced change and submit the typed result.",
    brief: {
      blocks: [
        { kind: "heading", text: "Changes" },
        { kind: "paragraph", text: "Inspect the diff and tests." },
        {
          kind: "figure",
          caption: "Diff preview",
          contentRef: "sha256:<64-hex>",
          digest: "<64-hex>",
          mediaType: "text/html",
          byteSize: 1024,
        },
      ],
    },
  }),
  onTimeout: {
    afterMs: 600_000,
    response: {
      choice: "approve",
      review: {
        schema: "pi-workflows.human-review-response.v1",
        data: { verdict: "approve" },
      },
    },
  },
});
```

`humanDecisionEdge()` routes the choices exactly as it does for
`humanDecision()`. Choice keys, labels, text-input names, lengths, and exact text
rules reuse the existing human decision guards.

### Review contract references

`review` declares the review target contract explicitly:

- `bundleId` and `tourId` are stable identifiers.
- `bundleRevision` is a positive safe integer.
- `artifactIds` is a non-empty list of unique stable identifiers.
- `responseSchema` is a bounded JSON Schema subset document.
- An optional `brief` on the contract is a default when the prompt omits one.

The persisted review record (`pi-workflows.human-review-contract.v1`) adds
`schema`, `responseSchemaDigest`, and the normalized `brief`. The digest is the
lowercase SHA-256 of the canonical `responseSchema` JSON. Validation recomputes
it and rejects mismatches.

### Prompt and response

The prompt (`HumanReviewPrompt`) is a closed object with `title`, `subject`,
`summary`, `brief`, and optional `revision` and `expiresAt`. `subject` is
machine data and is excluded from channel-visible presentations.

A review response is a `HumanDecisionResponse` whose `review` field is a closed
`pi-workflows.human-review-response.v1` record:

- `schema`: `pi-workflows.human-review-response.v1`;
- `data`: a value satisfying the contract's `responseSchema`; and
- optional `comments`: an array of anchored or unanchored comments.

Anchored comments reuse `pi-workflows.review-comment.v1` with a strict
`ReviewTarget`. An unanchored comment uses
`pi-workflows.review-comment-unanchored.v1`, which has the same `body`,
`author`, and optional `suggestion` rules but no `target`. Empty comment lists
and omitted comments are both valid. Comments persist with the accepted decision
resolution and receipt inside the existing immutable human decision request and
resolution blobs; no schema migration is required.

Plain `humanDecision()` responses reject review payloads and unknown response
fields. Review decisions require a schema-valid `review` payload.

## Bounded JSON Schema subset

`responseSchema` supports one explicit `type` per node and only these keywords:

- `type`: `object`, `array`, `string`, `number`, `integer`, `boolean`, or `null`
- `properties`, `required`, `additionalProperties: false` (only `false` is accepted)
- `enum`, `items`, `minItems`, `maxItems`
- `minLength`, `maxLength`, `pattern`
- `minimum`, `maximum`
- annotations `title` and `description`
- compositions `allOf`, `if`, and `then` (declared together)

Limits: 16 KiB canonical JSON, maximum schema depth 32 (root is depth 1), and at
most 512 schema nodes (root counts as one). Keywords that do not apply to a
node's declared type are rejected instead of ignored.

Unsupported keywords, including `$ref`, `$id`, `$defs`, `oneOf`, `anyOf`, `not`,
`format`, `default`, `multipleOf`, `uniqueItems`, `patternProperties`,
`contains`, and `dependentRequired`, are rejected at definition time with an
error naming the keyword and field path. There is no generic JSON Schema
implementation and no remote reference resolution.

## Audience, deadline, and timeout default

`audience` is a non-empty logical identifier or a context resolver, exactly as
for `humanDecision()`. `onTimeout` is optional and contains `afterMs` and a
default `response`. Omitting it waits indefinitely. When present, the deadline
and validated default response are stored on the same decision request and the
existing timeout policy settles the exact attempt with `timeout` provenance.

A static timeout default is validated at definition time; a dynamic callback
default is validated when the request is created. A timeout default must be a
complete review response, including its typed `review` payload and any comments.

## Authoring errors and replacements

Authoring envelopes are closed. Unknown keys are rejected with a field path.
Removed or renamed fields name their replacement:

- `humanDecision.review` → use `humanReview()`
- prompt `presentation` → use `brief`
- prompt `blocks` → use `brief.blocks`
- review `bundle` → use `bundleId`
- review `tour` → use `tourId`
- review `revision` → use `bundleRevision`
- review `artifacts` → use `artifactIds`
- review `schema` → use `responseSchema`
- `deadline` / `default` / `defaultResponse` aliases → use `onTimeout.afterMs` and
  `onTimeout.response`

Both `humanReview()` and the definition validator/lint report the node and exact
field path.

## Presentation and digest integrity

A review checkpoint renders through the existing decision presentation rules.
The authored brief is normalized with `createReviewBrief`; paragraph and heading
blocks are rendered in order (heading becomes a section), figure blocks keep
their caption, content reference, digest, media type, and byte size, and fixed
generated fields show the bundle id, bundle revision, artifact ids, tour id, and
canonical response schema. Existing choice and timeout segments render the
typed choices, text-input prompts, deadline, and declared automatic response.

Figure blocks are inert display blocks. They never expose subject content, never
grant authority, and are never parsed as HTML/DOM or used to infer an answer.
Figure content changes the presentation digest only through its declared fields.
Identical definitions produce the same normalized brief digest and presentation
digest independent of run or attempt ids; identical requests produce the same
request digest.

## Model answer boundary

The model-facing `workflow` tool cannot answer a review checkpoint. Its `answer`
action targets an ordinary checkpoint; the server rejects it for a protected
human decision or review request with a clear error and never settles the
attempt. Only a verified human channel that can carry the typed review payload
(for example `/workflow answer` in Pi) or the declared timeout default can
settle the exact attempt. Telegram and other simple choice channels cannot
submit a review payload, so review checkpoints are not offered to those
channels.

See [Human decisions](HUMAN_DECISIONS.md) for channels, recovery, and decision
persistence.
