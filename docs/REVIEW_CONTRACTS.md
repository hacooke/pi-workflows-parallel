# Review contracts

This document owns the pure review contract layer exported from
`@hacooke/pi-workflows-parallel`. The layer defines review artifacts, bundles,
targets, comments, tours, briefs, diff metadata, test reports, canonical JSON,
digests, and revision arithmetic. Built-in review workflows and the web product
consume these models from the engine.

## Shared helpers

The engine also exports the field helpers `parseReviewContentRef`,
`parseReviewDigestValue`, `parseReviewByteSize`, `validateReviewHostFacts`,
`parseOptionalReviewHostFacts`, `reviewErrorMessage`, `assertReviewValid`,
`normalizeReviewText`, and `reviewTextByteLength` so contract consumers enforce
the same field rules and structured issues.

## Scope and non-goals

In scope: pure contracts, validators, canonical serialization, SHA-256 digests,
and revision arithmetic in `src/workflows`, plus the shared artifact kind
vocabulary in `src/state`.

Out of scope: SQLite tables or migrations, blob storage, HTTP or WebSocket
transports, browser and API code, UI rendering, diff computation, git access,
and new workflow node types. No review table exists in this ticket; the artifact
kind CHECK helper is exported and pinned by an in-memory SQLite test so a later
store ticket uses the same vocabulary and DDL predicate.

These contracts are alpha. Schema identifiers keep their current version and
changes are made in place. There are no compatibility readers, dual reads, or
migration shims.

## Strict envelope and unknown keys

Every persisted structured contract is a closed object with a versioned
`schema` field and camelCase field names. Parsers run one strict record check:
unknown keys are rejected at their exact field path (for example
`bundle.extra`), missing required fields are named, and shaped fields report
their own path. Validators return `{ ok: true, value }` or
`{ ok: false, issues }`, where `ReviewIssue` is `{ path, message }`. They do not
throw a bare string. `assertReviewValid` converts a failed result into
`ReviewContractError`, which carries every issue and renders field paths and
messages; hostile payloads never render as `[object Object]`.

Text is normalized with Unicode NFC and CRLF/CR line endings converted to LF.
No field is truncated. Control characters are rejected where they are not
allowed, and multiline fields allow only LF and tab. Values are never silently
coerced or dropped.

## Canonical serialization and digests

`canonicalReviewJson(value)` produces compact JSON with deterministic key
ordering and no trailing newline. Integer-like object keys (`0` through
`4294967294`) come first in ascending numeric order, then other keys sort
lexicographically by UTF-16 code units, matching the state layer's
`canonicalJson` and ECMAScript object enumeration. It rejects rather than drops `undefined`,
functions, symbols, bigints, non-finite numbers, non-plain objects, sparse
arrays, array named fields, enumerable symbol keys, and cyclic references, with
the offending path such as `$.a[0].b`. Hostile getters and proxies are reported
as structured issues. `parseReviewJson(text)` wraps `JSON.parse` into the same
result shape and never throws.

`reviewJsonDigest(value)` is the lowercase 64-hex SHA-256 of the UTF-8 bytes of
`canonicalReviewJson(value)`. The same canonical payload yields the same digest
across processes; a different payload yields a different digest. Content
references use `sha256:<64-hex>`.

## Revision arithmetic

`nextReviewRevision(previous, payload)` computes the payload digest. When the
digest matches `previous.digest` the revision and digest are unchanged and
`changed` is false; when the payload changes, the revision increments and
`changed` is true. Revision overflow is an issue at `revision`. Revisions are
positive safe integers.

`createReviewArtifact` and `createReviewBundle` start at revision 1 and compute
their digest. `advanceReviewArtifact`, `advanceReviewBundle`, and
`advanceReviewBrief` use `nextReviewRevision` and keep the previous revision and
digest when the author payload is unchanged. When the unchanged-payload call
supplies `hostFacts`, those host facts are updated without bumping the revision
or digest; otherwise the previous object is returned unchanged. A previous
revision remains addressable by its digest.

`resolveReviewRevisionByDigest(entries, digest, select)` returns the matching
entry, rejects an unknown digest at `digest`, and rejects conflicting duplicate
digests. `select` extracts the digest from an entry and defaults to the entry's
`digest` field. Entries whose only difference is top-level `revision` are not a
conflict, so a payload that changes and later reverts to an earlier payload
resolves to its first matching entry; same-digest entries with differing payload
fields are rejected as `entries[i].digest`.

## Artifact vocabulary and ReviewArtifact

`REVIEW_ARTIFACT_KINDS` is the one exported list, derived
`ReviewArtifactKind` type, and `isReviewArtifactKind` guard. Members are `diff`,
`document`, `plan`, `test-report`, `form`, and `custom`. `brief` is not an
artifact kind; it names the human-facing rendered unit.

`src/state/review.ts` exports `REVIEW_ARTIFACT_KIND_CHECK_SQL` (the SQL `IN`
predicate) and `reviewArtifactKindCheck(column = "kind")` (the review store
CHECK constraint helper) pinned to that list. The redaction markers, author
kinds, diff line kinds, and test statuses also live there as exported lists,
derived types, and guards:
`REVIEW_ARTIFACT_REDACTIONS`/`isReviewArtifactRedaction`,
`REVIEW_AUTHOR_KINDS`/`isReviewAuthorKind`,
`REVIEW_DIFF_LINE_KINDS`/`isReviewDiffLineKind`, and
`REVIEW_TEST_STATUSES`/`isReviewTestStatus`. Changing the vocabulary updates
the list, the guard, and the DDL predicate together. `STATE_SCHEMA_SQL` and its
digest are unchanged in this ticket.

`ReviewArtifact` uses schema `pi-workflows.review-artifact.v1` and fields
`schema`, `kind`, `contentRef`, `digest`, `revision`, `byteSize`, `mediaType`,
`redaction`, and optional `hostFacts`.

- `contentRef` matches `^sha256:[0-9a-f]{64}$`.
- `byteSize` is `0..REVIEW_ARTIFACT_MAX_BYTES` (`5 * 1024 * 1024`).
- `mediaType` is non-empty normalized text.
- `redaction` is `none`, `partial`, or `full`.
- `digest` is the SHA-256 digest of canonical
  `{ schema, kind, contentRef, byteSize, mediaType, redaction }`. It excludes
  `revision`, `digest`, and `hostFacts`. Parsers recompute it and report a
  mismatch at `artifact.digest`.

## ReviewBundle

`ReviewBundle` uses schema `pi-workflows.review-bundle.v1` and fields `schema`,
`baseCommitRef`, `headCommitRef`, `bundleDigest`, `revision`, `artifacts`, and
optional `hostFacts`. Each artifact ref is `{ artifactId, kind, contentRef,
digest, revision }`. Duplicate `artifactId` values and duplicate
`contentRef`+`revision` pairs are rejected. `bundleDigest` is the digest of
canonical `{ schema, baseCommitRef, headCommitRef, artifacts }`, excluding
`revision`, `bundleDigest`, and `hostFacts`; mismatches report at
`bundle.bundleDigest`.

## Host-owned facts

`ReviewHostFacts` is a separate strict block with schema
`pi-workflows.review-host-facts.v1` and fields `schema` and `facts`, where
`facts` is canonicalizable JSON. It is injected by the host and may appear on an
artifact, bundle, or brief. It is never part of any author or presentation
digest input and never changes revision identity.

## ReviewTarget

`ReviewTarget` is a discriminated union:

- `{ kind: "file", path }`
- `{ kind: "hunk", path, hunkId }` where `hunkId` is lowercase 64-hex
- `{ kind: "line", path, line }` with a 1-based positive safe integer
- `{ kind: "range", path, startLine, endLine }` with both bounds positive
- `{ kind: "section", path, heading }`

`normalizeReviewTarget(value, { lineCount })` rejects an unknown kind at
`target.kind` and malformed numbers at the offending line field. Range
normalization swaps reversed endpoints so `startLine <= endLine`, collapses
equal endpoints to a `line` target, and is idempotent. When `lineCount` is
supplied it must be a non-negative safe integer and every line or range endpoint
must be at most `lineCount`; `lineCount: 0` permits no line targets. Normalized
targets carry only the fields for their kind. `normalizeReviewTarget` and
`parseReviewComment` accept an optional `{ lineCount }` target option so nested
comment targets enforce the same line bounds.

## Comments, suggestions, and tours

`ReviewComment` uses schema `pi-workflows.review-comment.v1` with `schema`,
`target`, `body`, `author`, and optional `suggestion`. `ReviewAuthor` is
`{ id, displayName, kind }` with kind `human`, `agent`, or `system`.
`ReviewSuggestion` is `{ replacementText }`. Empty replacement text is allowed
for deletion. Its UTF-8 byte length is bounded by `REVIEW_ARTIFACT_MAX_BYTES`;
this is the artifact size limit, not an arbitrary suggestion cap, and the text
is never truncated. Oversize text reports at `suggestion.replacementText`.

An unanchored comment uses schema `pi-workflows.review-comment-unanchored.v1`
with `schema`, `body`, `author`, and optional `suggestion`, and no `target`.
`parseReviewUnanchoredComment` applies the same body, author, and suggestion
rules as `parseReviewComment`. `parseReviewCheckpointComment` dispatches by
schema so a review response can carry anchored and unanchored comments.
Human review evidence and settlement use these comments as documented in
[Human review checkpoints](HUMAN_REVIEW_CHECKPOINTS.md).

`ReviewTourStep` uses schema `pi-workflows.review-tour-step.v1` with `schema`,
`order`, `title`, `narration`, `target`, and optional `focus` (normalized
non-empty text). `parseReviewTourSteps` validates an array of steps whose
`order` values are positive, unique, and strictly increasing. Targets and focus
are normalized.

## Diff metadata

`ReviewDiffMetadata` uses schema `pi-workflows.review-diff-metadata.v1` with
`schema`, `files`, and `hunks`.

- `ReviewDiffFile` is `{ path, addedLines, removedLines, lineCount, hunkIds }`.
- `ReviewDiffHunk` is `{ id, filePath, oldStart, oldLines, newStart, newLines, lines }`;
  hunk line numbers and counts are non-negative integers.
- `ReviewDiffLine` is `{ kind, text }` where kind is `context`, `add`, or
  `remove`.

The deterministic hunk identifier is the SHA-256 digest of canonical
`{ schema: "pi-workflows.review-diff-hunk-id.v1", filePath, oldStart, oldLines,
newStart, newLines, lines }` after text normalization.
`deriveReviewDiffHunkId` computes this id. Recomputing the same normalized hunk
yields the identical id; changing content, file path, range, or line kind yields
a different id. The parser recomputes every id and reports mismatches at
`diff.hunks[i].id`.

Per-file `hunkIds` must reference existing hunks with the same `filePath`;
duplicate file paths and duplicate hunk ids are rejected. Every hunk must be
referenced by its file metadata. Tallied `add` and `remove` lines must match the
file's `addedLines` and `removedLines`, with mismatches named at those fields.

## Test-report metadata

`ReviewTestReport` uses schema `pi-workflows.review-test-report.v1` with
`schema`, `pass`, `fail`, `skipped`, and `tests`. Each `ReviewTestEntry` is
`{ name, status, durationMs?, message? }` where status is `pass`, `fail`, or
`skipped` and `durationMs` is a non-negative finite number. Names and messages
are NFC/CRLF normalized. Counts must equal the entry tallies, with mismatches
reported at the count field. Every entry and message is kept in full: there is
no list size cap, message cap, or truncation.

## ReviewBrief and figures

`ReviewBrief` uses schema `pi-workflows.review-brief.v1` and fields `schema`,
`revision`, `blocks`, `presentationDigest`, and optional `hostFacts`. Blocks are
strict paragraphs (`kind`, `text`), headings (`kind`, `text`), or figures
(`kind`, `caption`, `contentRef`, `digest`, `mediaType`, `byteSize`). Figure
blocks never inline large content: they reference content-addressed artifacts
and must pass the content reference, digest, media type, and byte size checks.
`presentationDigest` is the digest of canonical `{ schema, blocks }`, excluding
`revision`, `presentationDigest`, and `hostFacts`. Changing any figure field
changes the digest. `createReviewBrief` starts at revision 1 and
`advanceReviewBrief` bumps only when the block payload changes.
