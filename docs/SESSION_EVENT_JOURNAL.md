# Session event journal

Pi Workflows records the Pi conversation events associated with a workflow run. The journal supports live viewing, replay, and exact links from workflow steps to settled Pi entries.

All records live in the canonical [SQLite state](SQLITE_STATE.md) database.

## Tables

### `session_segments`

A segment is one capture owner tenure or child worker conversation for one run.
It stores:

- the run, segment kind (`origin`, `child`, or `postWorkflow`), and capture key
- the child node ID and, for a legacy per-attempt `child` segment, the node
  attempt ID; a shared persistent-session `child` segment has no attempt ID
- the Pi session ID
- the content-addressed binding record
- recording, complete, or failed status
- accepted entry and event counts
- failure details when capture fails
- start and finish times

A segment key travels in the existing opaque `session.record` `attemptId` field:
absent means the primary origin execution segment, `origin:<captureKey>` is a
later origin owner tenure, `child:<nodeAttemptId>` is a per-attempt child worker
segment, `child-session:<sessionKey>` is one persistent child role session shared
by every attempt of that node in the run, and `postWorkflow` is the post-workflow
supervisor segment. A later separate post-workflow/post-turn tenure uses
`postWorkflow:<captureKey>`. Any other key is rejected with an error that names
the grammar. The primary origin segment has a null capture key and a partial
unique index permits only one per run; every other segment has a unique non-null
key per run.

A legacy `child` segment names the node attempt it belongs to. Its node ID comes
from `node_attempts` and its Pi session ID comes from the recorded
`co_agent_attempts.session_id`, so a child conversation cannot exist without a
recorded child session identity. A persistent `child` segment has
`attempt_id = null`; its capture key is `child-session:<sessionKey>`, its node ID
and Pi session ID come from the recorded `co_agent_sessions` row, and it cannot
be created without that row. The CHECK constraint allows only these two child
shapes: either a non-null attempt with a `child:` key or a null attempt with a
`child-session:` key. The segment may be created by its binding, first entry,
first event, or capture write. A child segment with zero entries is a present row
with `entry_count = 0`; a run with no child segment has no row, so the two are
distinguishable from the database alone. Segment summaries project
`sessionKey`, `sessionFile`, and `sessionResumeCommand` when known, and child
summaries project an ordered `attempts` list of attempt link ranges
(`attemptId`, `nodeId`, nullable `firstEntryId`, `lastEntryId`,
`promptEntryId`, and `responseEntryId`); a zero-link child attempt remains
listed with null links. A corrupt or missing stored failure record degrades to
a bounded failed capture with a generic failure code and an integrity
diagnostic instead of breaking the summary read.

A `postWorkflow` segment requires a terminal run and records the post-workflow
model turn, supervisor cleanup, and operator follow-up separately from the
origin execution conversation. Its capture status becomes terminal (complete or
failed) like every other segment. A later owner writes another segment; it does
not rewrite an earlier segment.

### `session_entries`

Each row stores one settled Pi session entry with a contiguous sequence, Pi entry
ID, recorded time, blob hash for the verbatim entry JSON, and an owner:

- `owner_kind`: `step`, `postWorkflow`, or `operator`
- `owner_node_id` and `owner_attempt_id`: present together only for `step`

The CHECK constraint requires both node and attempt for a `step` row and forbids
both for `postWorkflow` or `operator`. An entry no step owns is therefore never
stored as a step. `attempt_entries` links only `step`-owned entries whose
`owner_attempt_id` is that exact attempt.

### `session_events`

Each row stores one normalized temporal event with a contiguous sequence and
these references when applicable:

- owner kind (`step`, `postWorkflow`, or `operator`) with node and attempt IDs
  only for a `step` owner
- turn ID
- message ID
- tool-call ID
- event payload blob
- receipt time

The event owner uses the same all-or-nothing CHECK rule as entries.

## Event types

The current event types are:

- `turn_started`
- `turn_finished`
- `message_started`
- `assistant_event`
- `message_finished`
- `tool_execution_started`
- `tool_execution_finished`

Unknown future event types remain visible to generic readers.

## Write rules

The recorder stores lifecycle boundaries and settled content. It does not store token deltas or incremental tool progress. It queues these bounded records in memory. One transaction writes each complete batch and updates the segment count. The session-event rows are the audit journal; the store does not add one generic event for each flush.

The recorder resolves each entry's owner from its workflow message ID or the owner
boundary that precedes it on the branch. The initial owner is `operator` for an
origin segment and `postWorkflow` for a post-workflow segment; settling a turn
moves the current owner to `operator`. An entry with no matching boundary keeps
the segment's initial owner — `operator` for the origin segment, `postWorkflow`
for the post-workflow segment — and is never a step. Events use the owner that
was current when the turn started.

A recorder captures entries only inside its own workflow-message ranges on the
branch. In a session shared by several runs, another run's workflow message
starts a foreign range that the recorder skips and advances past without writing
into its own segment. A post-workflow recorder also skips entries appended after
it binds but before its terminal or follow-up workflow message is delivered, so
unrelated entries never enter the post-workflow segment as supervisor work.

The writer checks:

- positive contiguous event sequence numbers
- required event envelope fields and a valid owner
- the 1 MiB per-event limit
- current segment state
- current owner authority when ownership is required

A failed batch writes a failed capture status. Failed and complete capture states are terminal. A later completion call cannot replace a failed capture.

Workflow execution does not fail because temporal capture failed. The run and the capture report their states separately.

Only the primary origin segment writes the execution conversation view: its
entry tail, capture patches, replay checkpoints, and run-wide timeline deltas.
Those tail deltas, checkpoint positions, and counts use the origin segment's own
entry and event sequence numbers, not the run-wide unique `run_seq` allocated in
the database. Child and post-workflow writes update only the per-segment status
list, so their entries and events are retained and attributed without extending
the run's execution conversation. Post-workflow and child events are excluded
from the run-wide replay timeline.

## Settled entries

A `message_finished` event can refer to the Pi entry ID that settled the message. Replay uses settled assistant content and switches to the verbatim entry when that link is available.

Agent workflow steps also store their first and last Pi entry IDs. This makes the conversation slice for each step explicit without changing Pi session data. The link is made only for `step`-owned entries whose owner attempt matches the step attempt.

## Child conversation capture

A co-agent worker captures its own Pi conversation into a spool file under the
workflow-owned child session directory prepared by the workflow runtime. The
child bridge loads `src/extension/co-agent-capture.ts`, which reuses the same
`SessionEventShaper` event shaping as the origin recorder and writes bounded
JSONL batches to `<sessionDir>/capture/<sessionId>.jsonl` (the directory named
by `PI_WORKFLOWS_CO_AGENT_SESSION_SPOOL`). When that environment variable is
absent or blank, child capture is a no-op.

The spool line schema is `pi-workflows.co-agent-capture-batch.v1`:

- `{ schema, seq, at, entries: [{ seq, at, entry }], events: [{ seq, at,
turnId?, messageId?, toolCallId?, type, payload }] }`, with no owner field;
- batch, entry, and event sequences each start at 1 and increase contiguously;
- one encoded line, and one encoded event, is at most 1 MiB; one captured entry
  or event payload is at most 64 KiB;
- only turn, message, assistant, and tool start/finish facts are stored; token
  deltas and incremental tool progress are dropped;
- each complete batch is appended as one serialized write with fsync, and a
  terminal failure marker line (`pi-workflows.co-agent-capture-failure.v1`)
  records a bounded child-side capture failure when the spool is still writable.

Workflow-owned capture directories are mode `0700`; spool files and failure
markers are mode `0600`, including reused existing spools opened for append.
Symlinked capture directories or spool files are refused. Reads of spool content
are bounded to 16 MiB: import reads at most that prefix and never loads a larger
file whole; a larger spool imports its bounded valid prefix and reports
`event_too_large`. On startup the child inspects an existing spool with the same
bounded reader; an oversized existing spool fails capture without truncating or
mutating the file. A missing or deleted Pi session file is reported as
`sessionFileAvailable: false` by metadata-only probes and never affects spool
import or database replay.

On startup the child inspects an existing spool, drops a torn trailing line
(one without a trailing newline), truncates the file to the valid prefix, and
resumes the contiguous batch, entry, and event sequences. Existing entry ids
from the valid prefix are skipped so resumed capture never duplicates them,
and turn/message correlation ids resume past the prefix so a retried process
never collides with an earlier attempt's `turnId` or `messageId`.
Corrupt content, sequence gaps, oversized items, unreadable or missing spools
stop capture or import with a bounded failure message (at most 4 KiB) and one of
the shared capture failure codes (`spool_missing`, `spool_unreadable`,
`spool_corrupt`, `sequence_gap`, `data_too_large`, `event_too_large`,
`import_failed`). Failure diagnostics never echo raw unknown field names or
event type strings; a terminal failure marker keeps its code and timestamp and
uses a fixed bounded message instead of child-supplied text, so captured
prompts, tool output, or other session content cannot leak through errors. A
torn trailing line alone is dropped without failing capture.

The workflow store imports the recorded attempt's spool after the co-agent node
attempt settles, through `importCoAgentSession(runId, { attemptId, segmentKey })`.
The store derives the spool path from the recorded
`co_agent_attempts.session_dir` and `session_id`, never from a caller path, and
creates or extends the child segment named by `segmentKey`: `child:<nodeAttemptId>`
for a per-attempt session, or `child-session:<sessionKey>` for a persistent
session. A persistent attempt must use the `child-session:` key matching its
`session_key`; a non-persistent attempt must use its own `child:` key. Each
valid batch entry and event is appended with the next contiguous segment
sequence and run-wide `run_seq`, preserving captured timestamps and stamping the
owner `{ kind: "step", nodeId, attemptId }` from the requested attempt.
Already-imported sequence prefixes are skipped idempotently by comparing entry
id/hash and event payload hash; a conflicting replay is rejected. The imported
attempt's `attempt_entries` links are derived from its own imported entry range
inside the segment: `first`/`last` are the range edges, `prompt` is the first
user-role entry, and `response` is the last assistant-role entry. Existing links
are preserved and another attempt's entries are never linked, so a shared
persistent segment keeps one entry range per attempt even though all attempts
share the spool and segment.

A persistent node's attempts share one spool file because they share the
session id and directory. Before a new attempt spawns, the runtime best-effort
imports prior attempts of that `runId + sessionKey` newest-first into the shared
`child-session:` segment, so a spool prefix from an attempt that crashed before
import is attributed to that attempt before the new child can append. A later
attempt's capture import then replays the prefix and appends only its own new
entries under its own owner and range.

A valid or empty spool finalizes the segment capture as `complete`. A missing,
unreadable, corrupt, gapped, or oversized spool imports the valid prefix first
and finalizes the segment capture as `failed` with bounded failure details. A
legacy child segment's terminal status guard is preserved; a shared
`child-session:` segment may move from `complete` to `failed` when a later
attempt fails, while `failed` stays sticky and is never cleared by a later
valid import. Capture failure is segment state only: it never changes node or
run status, and a capture import error never fails the workflow run. Only the
child segment's entries/events/capture and the viewer `session.segments`
summaries are written; origin tail, capture, checkpoint, and timeline deltas are
untouched. Replay reads the child segment from the workflow database (`readRun`
segment entries and events through `reduceSessionEvents`) without reading a
terminal or Pi session file live.

## Child session retention and cleanup

Pi owns every child session file at `<sessionDir>/<sessionId>.jsonl`;
pi-workflows never modifies, truncates, chmods, or deletes it. Workflow cleanup
owns only the participant inbox, worker rows, and capture spool tree. Import
always runs before any spool purge. A non-persistent attempt's spool is purged
only after that attempt's import completed and its row is closed; a shared
persistent-session spool is purged only after the run is terminal and every row
is closed. Terminal cleanup, operator close, `workerRetention` close, worker
cleanup, cancellation, and state pruning all purge only the capture spool
`<sessionDir>/capture/<sessionId>.jsonl` and remove `capture/` only when empty,
through a containment- and symlink-checked helper. State prune previews never
purge spools; apply queries selected runs' spool identities before row deletion
and purges them best-effort after the delete transaction, reporting bounded
`coAgentSpoolErrors`. A missing or deleted session file degrades only derived
availability and never blocks cleanup or database replay.

## Read and replay rules

A run's conversation is readable per segment. `readRun` exposes every segment
with its kind, capture key, child node and attempt IDs, Pi session ID, entries,
events, persistent session key/file/resume command when known, capture counts,
and integrity. `readRunView` and the live run view expose only the primary
origin segment as `session.entries`, `session.events`, and `session.capture`
(the execution conversation view) and carry a `session.segments` summary list
with each segment's kind, keys, session ID, persistent session key/file/resume
command when known, capture status and counts, integrity, and child attempt
entry links. The post-workflow and child segments remain present and readable
in that list and in `readRun`; they are excluded from the execution view by
attribution, not deleted.

`piw` reads a child conversation per segment or per attempt through `view.page`
with the strict `segmentKey` and optional `attemptId` selector. A shared
persistent child segment keeps one entry range per attempt from `attempt_entries`
and filters events by the owning step attempt, so selecting one attempt never
mixes another attempt's entries or events and origin entries stay separate. An
attempt with no entry links has an empty entry total. Child event pages compute
a replay checkpoint before the selected page; an attempt range seeds its
sequence base before the attempt's first event so the reducer does not report a
false gap across the shared segment. Child pages read SQLite rows only, never a
terminal or Pi session file, and child events remain outside the run-wide
timeline and replay checkpoint table.

Readers order events within a segment by `event_seq`, not by wall-clock time. The `recorded_at` value controls playback timing only.

A capture is invalid when:

- sequences have a gap
- required references are missing
- row counts differ from the segment counters
- a terminal run still reports a recording origin segment
- a settled event refers to an entry that does not exist

The TypeScript and Rust viewers read the same committed rows and owner-tagged
events. They do not repair capture state; `piw` shows missing or corrupt child
capture as a degraded status and diagnostic instead of failing the run view.

## Privacy

Session entries and events can contain prompts, generated text, thinking, tool arguments, tool results, paths, and command output. The workflow directory uses mode `0700`, and `state.sqlite` uses mode `0600`.

Status output does not expose raw session payloads. Remote replay is loopback-only unless the operator uses an SSH tunnel.

## Pi API boundary

The recorder uses Pi's documented `turn_start`, `turn_end`, `message_start`, `message_update`, `message_end`, `tool_execution_start`, `tool_execution_update`, and `tool_execution_end` hooks.

It does not change Pi session files, session entry schemas, or Pi internals.
