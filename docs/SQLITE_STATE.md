# SQLite state

Status: this is the implemented single-server database contract. The [workflow-message plan](2026-09-02-unify-workflow-messages-plan.md) records the schema version 1 hard cut that unified Pi message state and restored the earlier in-process run behavior. The [automatic state-retention plan](plans/2026-09-04-automatic-state-retention-plan.md) records the approved 30-day cleanup contract.

Pi Workflows stores all live durable state in one database:

```text
~/.pi/agent/workflows/state.sqlite
```

There is one database for the user installation. Project and run IDs separate data inside it. The server is the only production process that opens this live database. Workflow targets, extensions, CLI clients, Herdr adapters, and `piw` do not open it. Live clients use `pi-workflows.client.v1`.

## Viewer projection

The database includes the [incremental and virtualized viewer design](plans/2026-08-28-piw-incremental-viewer-plan.md). The server owns this projection and exposes it as the canonical live run view. Local and remote renderers do not recreate it or validate its SQLite tables.

`viewer_runs` stores one presentation revision and retained revision floor for each run. `viewer_deltas` stores ordered target patches by run, presentation revision, and delta index. `viewer_session_checkpoints` stores the bounded active message and tool state at each 256-event boundary. `run_view_content` stores generated reference bytes under the exact run ID, content digest, and media type. It is separate from general state blobs, and content reads require all three identities. A viewer-visible transaction writes the domain change, advances the presentation revision, and writes its patch blobs before the same commit. Session-event transactions write each reached replay checkpoint in that transaction.

Run views expose the presentation cursor as `revision` and the execution resource revision as `runRevision`. Commands such as restart use `runRevision`. Conversation capture can advance the presentation cursor without changing execution, so the two values must not be substituted for each other.

The store retains 256 presentation revisions. A reader with an older cursor must take a bounded snapshot. Patches use `add`, `replace`, `remove`, and `append`. They target small projection documents or pages. Patch creation does not reconstruct and compare complete run views.

`session_entries` and `session_events` have run-wide sequence numbers and indexed `(run_id, run_seq)` ranges. The encoded segment key rides in the opaque `session.record` `attemptId` field: absent for the primary origin segment, `origin:<captureKey>` for a later origin tenure, `child:<nodeAttemptId>` for a per-attempt child worker, `child-session:<sessionKey>` for one persistent child session shared across attempts, `postWorkflow` for the supervisor segment, and `postWorkflow:<captureKey>` for a later supervisor tenure. Step, trace, entry, and event reads contain at most 256 rows. Run-list queries read metadata, status, lease facts, and the presentation revision. They do not read payload bodies.

This is an in-place alpha schema change. The schema name and version remain `pi-workflows-state` version 1. The DDL digest and exact shape changed, including the removal of the single-active-session unique index on `run_queue`, the session conversation attribution columns and CHECK constraints, the persistent co-agent session table, the attempt `session_key` and active-session index, and the shared child-segment CHECK described below. An older alpha database fails with the standard backup-and-reset instruction and remains untouched; existing `state.sqlite` state is incompatible with this cutover and must be reset, not migrated. There is no compatibility reader, migration shim, dual path, feature flag, alias, or `v2` schema.

## Storage boundary

The database stores:

- workflow definitions, runs, events, node attempts, outputs, and updates
- global server epochs, command receipts, runner epochs, and runner messages
- durable origin-session interaction requests and submissions
- captured Pi session entries and events
- run and resource manager queues, claims, and declared retries
- human-decision requests, submissions, resolutions, and cancellations
- managed resources, finalizers, effects, and child workflows
- workflow messages that Pi must add to origin conversations
- workflow settings, accepted JSON Patch changes, and post-completion follow-up prompts
- nonsecret channel cursors, inbox records, messages, and settlement receipts
- canonical JSON, text, and large text values

Credentials and raw secrets must not enter the database. Channel credential files stay in their existing private configuration directory.

The implementation does not create live run directories, artifact files, decision directories, project databases, resource manager databases, or channel databases.

## Schema source

`STATE_SCHEMA_SQL` in `src/state/schema.ts` is the only source of DDL. This document describes the tables in prose. It never carries a second copy of the statements, so a table or column change is one edit in that literal.

`STATE_SCHEMA_DIGEST` is the SHA-256 of that literal. Any edit to it, including a comment inside the string, changes the digest, and an existing database then fails the startup check with the standard reset instruction. Treat a schema edit as a deliberate cutover rather than an incidental cleanup.

## Database settings

Every writer enables:

```sql
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA busy_timeout = 5000;
```

The database also uses:

- `STRICT` tables
- application ID `0x50495746`
- user version `1`
- a bounded WAL checkpoint and journal size
- directory mode `0700`
- database and backup mode `0600`

The server opens the active database. It verifies the application ID, user version, schema metadata, compiled DDL digest, and exact SQLite schema shape. An incompatible database fails with the standard backup-and-reset instruction. Pi Workflows does not import, reinterpret, or delete that state.

The server completes this verification before it serves any client, and no other production process opens the active database. A maintenance verifier may open an explicit inactive backup with SQLite read-only mode and `PRAGMA query_only = ON`. That offline verification path is not a live client and cannot select the active state database. TypeScript and Rust clients validate the client protocol and package versions, not the SQLite DDL digest.

The normalized run layout is an in-place alpha cutover. It keeps SQLite user version `1` and the current `v1` public record identifiers. A database with the former nested run-snapshot layout is incompatible and must be moved or removed. There is no migration, compatibility reader, dual write, alias, or second schema generation.

## Shared records

Four record groups provide the common lifecycle rules.

### Resources

`resources` identifies each mutable aggregate and holds its current revision. Runs, settings scopes, follow-up items, decisions, managed resources, effects, channels, workflow messages, and session segments have stable resource identities.

Every accepted domain command compares its expected revision and increments it once.

### Leases

`leases` holds the current owner, a hash of its random claim token, lease times, and a monotonically increasing generation.

A new owner always receives a new generation. Releasing a lease clears the owner fields but does not reduce or reuse the generation. A stale token or generation cannot write after ownership changes.

### Events

`events` is the immutable audit history. Each event records the resource revision, event type, actor class, private local actor ID when applicable, lease generation, payload blob, and commit time.

A domain row and its event are written in one transaction. Normal APIs never update or delete events.

### Effects

`effects` is the transactional outbox. A domain transaction records required follow-up work before it commits. Each effect has:

- a deterministic effect ID
- a source resource and exact source revision
- an effect type and idempotency key
- a canonical payload blob
- an owner scope
- a status and retry time
- a result, error, external reference, and settlement time when applicable

`effect_attempts` records each application attempt and ownership generation. A matching repeated request adopts the existing effect. A different request under the same key is a conflict.

Local effects use deterministic transactions. For workflow action nodes, the engine creates the idempotency key from the run ID, effect type, full compiled node path, and node visit number. A projected child-workflow view cannot replace that full identity. Run queue settlement effects are created only for runs that have a `run_queue` row; direct engine and resource-manager child runs do not create phantom queue work. External effects use provider idempotency or observation when available. An uncertain result becomes `ambiguous` and is not repeated without evidence.

Telegram delivery and settlement use these shared effect records. The server records one numbered attempt before it tells the supervised adapter child to act. A confirmed result stores Telegram message references in the effect result. `channel_messages` stores the decision feature's delivery or settlement receipt; it does not copy effect state or external message references.

## Domain tables

The shared records do not replace domain schemas. The following `STRICT` tables keep the state explicit:

| Area                | Tables                                                                                                                                                   |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Schema and projects | `schema_meta`, `projects`                                                                                                                                |
| Content             | `blobs`, `run_view_content`                                                                                                                              |
| Shared lifecycle    | `resources`, `leases`, `events`, `workflow_server_state`                                                                                                 |
| Server protocol     | `server_commands`, `run_runners`, `runner_messages`, `interactive_requests`, `interactive_submissions`                                                   |
| Workflows           | `workflow_definitions`, `runs`, `run_sources`, `run_steps`, `run_bindings`, `run_queue`, `node_attempts`, `attempt_active_intervals`, `workflow_updates` |
| Co-agent attempts   | `co_agent_attempts`, `co_agent_sessions`                                                                                                                 |
| Live settings       | `workflow_settings`, `workflow_setting_changes`                                                                                                          |
| Post-run follow-ups | `workflow_follow_ups`                                                                                                                                    |
| Session capture     | `session_segments`, `session_entries`, `attempt_entries`, `session_events`                                                                               |
| Human decisions     | `human_decisions`, `human_decision_resolutions`, `human_decision_submissions`                                                                            |
| Managed resources   | `managed_resources`, `managed_resource_finalizers`, `managed_resource_queue`, `managed_resource_workflows`                                               |
| Effects             | `effects`, `effect_attempts`                                                                                                                             |
| Pi messages         | `workflow_messages`, `workflow_turns`                                                                                                                    |
| Channels            | `channels`, `channel_cursors`, `channel_messages`                                                                                                        |

The component names in the schema match the public vocabulary: the workflow server, the workflow runner, the resource manager, the resource runner, and the managed resource. The alpha hard cut adds no alias or second storage path.

`workflow_messages` is the only table that owns adding workflow content to Pi. It stores the target session, message kind, source record, content digest, session order, `pending`, `sent`, or `cancelled` state, confirmed Pi entry ID, and creation and update times. It also mirrors the content `triggerTurn` flag in `trigger_turn`, so message selection reads stored facts instead of every content blob. The table stores no sender, send lease, `sending` state, or separate sent time. Active-branch evidence changes `pending` or `cancelled` to `sent`. Initial and resumed prompts are all `step` messages; their custom details contain the reason. Interactive requests, decisions, terminal runs, notifications, follow-ups, and settings keep their own domain state.

`session_message_revisions` stores one counter for each target session, and three triggers on `workflow_messages` move it for every insert, update, and delete. The counter covers a direct SQL writer as well as the message store, so the session view cache key reads one row instead of aggregating the session's stored messages.

`workflow_turns` stores the server-approved ownership of one Pi model turn. Each row names the exact workflow message, run, session, and turn ID. Partial unique indexes permit only one open turn for a message and only one open turn for a session. The server checks for an exact saved turn or another open turn before insertion, so a normal conflict returns a controlled protocol error instead of a raw SQLite error. Terminalization ends every open turn for that run as `lost` in the same transaction. It cancels pending step and decision messages, plus follow-ups when the run did not complete successfully. Committed notifications remain eligible. Matching late reports adopt the saved result, while conflicting identities remain errors.

`channels` stores configured channel resource identities. `channel_cursors` stores the last accepted external polling position. `channel_messages` stores immutable decision delivery and settlement records for audit and duplicate evidence. External application state and Telegram message references belong to `effects` and `effect_attempts`.

`session_segments` records one capture owner tenure or child conversation for a run. `kind` is `origin`, `child`, or `postWorkflow`; `capture_key` is null only for the primary origin segment (partial unique index on `run_id`) and non-null and unique per run otherwise. A legacy `child` row names its `node_id` and `attempt_id` together and uses `child:<nodeAttemptId>`; it gets its `session_id` from the recorded `co_agent_attempts` row. A persistent-session `child` row names its `node_id` from `co_agent_sessions`, has `attempt_id` null, and uses `child-session:<sessionKey>`; its `session_id` comes from the same session row. The CHECK allows only those two child shapes and forbids `node_id`/`attempt_id` on a non-child row. `postWorkflow` rows require a terminal run. `session_entries` and `session_events` each carry `owner_kind` (`step`, `postWorkflow`, or `operator`) with `owner_node_id` and `owner_attempt_id` present together only for `step`, and `session_events.event_type` is constrained to the shared session event vocabulary. The execution conversation view reads only the primary origin segment; `sessionSegments` summaries expose every segment's kind, keys, session ID, persistent session key/file/resume command when known, capture status/counts, integrity, and child attempt link ranges, so a zero-entry child segment remains distinct from no child segment. `attempt_entries` links only `step`-owned entries whose owner attempt matches the step. `piw` child conversation pages read these rows through `view.page` `segmentKey`/`attemptId` selectors and compute child replay checkpoints in memory; no extra table or migration stores them.

Child capture import (HCO-100/HCO-110) is one transaction per imported valid prefix. The store validates the requested attempt belongs to the run and derives the expected spool path from the recorded `co_agent_attempts.session_dir` and `session_id`. A non-persistent attempt must use `child:<nodeAttemptId>` and a persistent attempt (`session_key` set) must use `child-session:<sessionKey>`; the store ensures that matching `child` segment, appends contiguous `session_entries` and `session_events` rows allocating run-wide `run_seq` values and preserving captured timestamps, stamps each row with owner `step` for that attempt, and skips an already-imported sequence prefix idempotently by comparing entry id/hash and event payload hash (a conflicting replay is rejected). The same import links only the importing attempt's own entry range in `attempt_entries` as `first`, `last`, `prompt`, and `response`, preserving existing links and never linking another attempt's entries; a shared persistent segment therefore keeps one entry range per attempt. Segment counters are updated and `writeSessionCapture` finalizes the child segment as `complete` for a valid or empty spool, or `failed` with bounded failure details after importing the valid prefix of a missing, unreadable, corrupt, gapped, or oversized spool. A legacy child segment keeps the existing complete/failed status guard; a shared `child-session:` segment may move `complete` to `failed` when a later attempt import fails, while `failed` remains sticky and can never be cleared by a later import. Only the viewer `session.segments` summary target changes; child imports never write origin entry-tail, capture, checkpoint, or timeline deltas. A child capture failure is segment state and never changes run or node status.

Spool purge follows import and terminal ownership. A non-persistent attempt's
spool is purged only after its import completed and its row is closed; a shared
persistent session spool is purged only after the run is terminal and every row
is closed. Terminal cleanup and operator close re-import recorded attempts with
existing spools before purging distinct capture spools. State prune preview
does not purge spools; apply selects spool identities from the run's
`co_agent_attempts`/`co_agent_sessions` rows before deleting them and purges only
those capture spool files best-effort after the delete transaction, reporting
bounded `coAgentSpoolErrors`. No cleanup path deletes or edits Pi session files.

The import request keeps `segmentKey` separate from `attemptId`. For persistent sessions the runtime pre-imports prior attempts of the same `runId + sessionKey` newest-first before a new child can append to the shared spool, then imports the current attempt at settle, so each entry stays attributed to the attempt that produced it. The runtime invokes the import best-effort once per settled co-agent attempt; a non-claim import error is swallowed and never fails the run.

`co_agent_attempts` keeps the transport identity of one co-agent node attempt: the backend id and terminal name returned by spawn, the durable inbox key, the per-run orchestrator key, the launch status (`launching`, `launched`, `adopted`, `closed`, `ambiguous`), the optional persistent `session_key`, and the last error. It also keeps the child Pi session identity (HCO-99): `session_id`, `session_dir`, and `session_file`. Id and directory are written with the launch intent from the deterministic attempt or persistent-session identity, so they are nullable only for a row created by a caller that spawns outside the runtime; the file is written later, by the `co_agent_session` event, when the child reports it, or at launch for a later persistent attempt resuming a saved file. A row CHECK keeps the three columns all-or-nothing: a session file never exists without the id and directory that own it. A partial unique index on `(run_id, session_key)` where `session_key` is non-null and `launch_status <> 'closed'` permits only one active attempt per run+sessionKey; the store also rejects a second open attempt with a clear error. The row is created before the backend spawns and cascades with its node attempt and run. The definition snapshot stored with the run carries the authored node contract, not spawn-time state: `role` is omitted when it was not authored (the viewer falls back to the node id), `sessionKey` is copied when authored, `skills` and `extensions` are the authored filesystem-path lists, and `reportSchema: null` records the explicit message-only opt-out. The workflow bridge path and `PI_WORKFLOWS_CO_AGENT_EXTENSIONS` are spawn-time inputs and are never stored, because they are environment state rather than the authored contract. A typed schema is copied as plain JSON; a missing declaration never reaches a stored run because definition validation rejects it.

`co_agent_attempts` and `co_agent_sessions` record Pi session file paths, but
`sessionFileAvailable` is derived on each read, never stored. Operator list
reads and run-view snapshots/pages refresh it with a metadata-only `lstat` probe
even when a cached run revision is unchanged: a missing, deleted, empty,
unreadable, symlinked, non-regular, or uncontained file is `false`, while the
recorded id, directory, path, and `pi --session <path>` resume command remain
available. A missing file never affects the run or prevents child entries and
events from replaying from the workflow database. Pi owns the session file;
workflow code never creates, modifies, chmods, or deletes it. Workflow-owned
session directories are `0700`, and capture spool and failure files are `0600`.

`co_agent_sessions` owns the durable persistent role-session mapping (HCO-110). Its primary key is `(run_id, session_key)`; it stores `node_id`, `pi_session_id`, nullable `pi_session_file`, `session_dir`, and creation/update times. The row is created through the claim-fenced `ensureCoAgentSession` write (with one `co_agent_session` event) before the first launch; repeating an identical reservation writes nothing, while another `node_id`, session id, directory, or file is rejected because rebinding would point a later attempt at another node's conversation. One node owns each `runId + sessionKey`; a second node using the same pair fails clearly. `recordCoAgentSessionIdentity` verifies a persistent attempt against its session row and updates the row's `pi_session_file` when the child first reports it, rejecting a conflicting file. The runtime validates a recorded file with a cheap probe (absolute, contained in `session_dir`, regular non-empty file whose first line parses as a JSON object) before a later attempt resumes it; a missing or corrupt recorded file blocks with a clear error and never starts a fresh session. When no file is recorded yet, the later attempt reuses the same session id and directory. The row cascades with its run.

The accepted terminal report lives on the row itself. `report_id`, `report_state`, `report_payload_hash`, and `reported_at` are written together or stay null together, and `report_payload_hash` references the immutable report body. The first report wins: the accepted write is one `UPDATE` guarded by `report_id IS NULL`, so a redelivered or later report writes nothing, adds no event, and bumps no revision. A report that arrives after the attempt closed settles as `closed` instead of throwing, because the runner drains it from a durable inbox and must be able to ack it; the same redelivery after close still returns the accepted report.

`reminder_count` and `last_reminder_at` are the authoritative bounded missing-report reminder record, and each accepted reminder increments them in the same transaction as its `co_agent_report_reminder` event. Launch, launch confirmation, session identity, adoption, ambiguity, report, reminder, and close transitions write one run event and one run resource revision in the same transaction, so the co-agent row never diverges from the run claim that authorized it. The session identity write is idempotent and refuses a different session id or directory for the same attempt, a session file outside the recorded directory, and any write to a closed attempt. Report ids, the report message (4 KiB), and serialized report `data` (64 KiB) are bounded by the store before any blob or event is written.

Recovery reads the latest non-closed attempt of a node by `node_attempts.attempt_number` and creation order, never by the mutable `updated_at`, so adopting an older worker cannot displace a newer attempt. The recovery query returns `launch_status` unchanged; an `ambiguous` row is not a plain adoptable candidate, it stays open because it still points at terminals recovery could not disambiguate, and the caller decides how to recover it. An ambiguous attempt still accepts a terminal report, which is stored without clearing the ambiguity. A launch confirmation is also accepted from `ambiguous`, but only when the caller sets `relaunch: true`, which is how `recovery: idempotent` records one clean relaunch of the same attempt after its recorded worker vanished; the `co_agent_launched` event then carries `relaunched: true`, and a `launching` row rejects that flag because it has no vanished identity to replace. The operator close (`pi-workflows co-agent close`) writes the same `closed` launch status through one `co_agent_closed` event with `operator: true`, and only while no runner owns the run lease, so it can never displace a claim. That row is then absent from the open-attempt query, which is what stops it from blocking the run inbox; on the operator-close path the operator client, not the server, then purges the finished run's participant inbox through the co-agent API (server terminal cleanup and cancellation reconciliation purge under their own lazy-loaded transport). The operator adopt (`coAgent.adopt`) records one `co_agent_operator_adopted` event with `operator: true`, the previous launch status, backend id, terminal name, inbox key, and error, and the observed live backend identity; it refuses a backend id another attempt records, a name that does not carry the attempt identity, a row with an accepted report, and a second worker on a row that already records one. A `launched` or `adopted` row that already records the observed backend id is a no-op, so a confirmed spawn is never relabelled as an adoption. The recorded `inbox_key` is kept when the observed backend id matches it, because a worker resolves its inbox key once from its spawn name and a rename must not move the mailbox it drains; the key is derived from the terminal only when the row has none, and the client never supplies it. The operator retry (`coAgent.retry`) writes `closed` plus one `co_agent_operator_retried` event carrying the operator's complete transport proof and the row's `previousError`, and only when both listing scopes answered, every matching terminal is `finished` or `killed`, and the proof was observed at or after the row's `updated_at`; it never spawns a worker. The default reason keeps the row's earlier error inside it, like an operator close. All three operator writes require an unclaimed run, where an expired-but-unreleased lease counts as unclaimed exactly as claim acquisition does. Each command is recorded in `server_commands` under `coAgent.close`, `coAgent.adopt`, or `coAgent.retry`, so a retried idempotency key adopts the stored receipt. The run-level open-attempt query reads every non-closed row of one run; terminal-run cleanup closes the worker of each such row first (through the recorded backend identity, or the deterministic hash when none was recorded), then closes the row, so a terminal run never leaves a live worker or an open row of its own. Only a row whose worker it could not close stays open; that row keeps the run inbox and the terminal event records the reason. The same rule governs node-level and recovery writes: a row is never closed on an unproven absence, so the close call — not a probe — decides whether a worker is settled. A second cleanup pass finds no open row and only retries the inbox purge. The server's terminal-cleanup close authority reuses the same `co_agent_closed` transition: it accepts a live server/control claim before terminalization or a terminal run whose lease is no longer live during reconciliation, and refuses another runner's live claim. When the server fallback terminalizes a run because the runner did not commit its own terminal event, the `run.queue_cancelled` (or `run.queue_failed` for server terminal failures) event payload carries the same `pi-workflows.co-agent-run-cleanup.v1` result as `coAgentInbox`; the engine path records it on `run_cancelled` or `run_failed`, and a late server reconciliation of an already terminal event without evidence, or with retained/error evidence it supersedes by proving the close and purge, records one `run.co_agent_terminal_cleanup` event with the newer payload. `co_agent_attempts_run_node_idx` still serves the `(run_id, node_id)` filter.

Foreign keys join projects, runs, attempts, decisions, managed resources, effects, and channel records. Partial unique indexes enforce one active node attempt per run, one active co-agent attempt per run+sessionKey, one pending step message per request, one decision winner, and one deterministic effect key. No index limits interactive runs per Pi session: a session may hold several runs in `queued`, `starting`, `running`, or `parked` at once, and `run_queue_session_idx` on `(origin_session_id, created_at DESC)` serves the session reads newest first. A waiting or paused run therefore keeps its own queue row without displacing another run of the same session. Checkpoint responses complete nodes in that same run; they do not reserve child runs.

### ServerBacked commands and interactions

`workflow_server_state` stores the one current server epoch and its live local
claim. `server_commands` stores each client request fingerprint, operation,
outcome, revision, and receipt or error. Repeating an exact request adopts the
stored receipt. Reusing an ID or idempotency key for another request is a
conflict.

`run_runners` records each runner epoch before spawn and later records its exact
process identity and terminal outcome. `runner_messages` deduplicates accepted
state-changing child messages.

`interactive_requests` owns the durable request contract and workflow state for origin-session work. It stores the run, node attempt, target session, contract, request status, accepted submission, and revision. Pause is stored once on the run and derived for its one pending interaction. `interactive_submissions` stores the idempotency key, payload, outcome, and receipt. It stores no Pi presentation claim or Pi session entry. `workflow_messages` owns those facts, and the extension reports the active Pi branch after reload.

## Content-addressed values

`blobs` stores canonical JSON and UTF-8 text as bytes. Its primary key is the 32-byte SHA-256 digest of the bytes. An oversized required runner result uses this same content-addressed store, and the runner reads and verifies it in bounded parts. It does not copy session history into runner resume state. `run_view_content` separately keeps server-generated large view values reachable for the life of the run, including aggregate outputs that do not exist as one source record. The server creates this link before it sends a content reference. Deleting the run removes the link, and normal blob pruning can then remove unreferenced content.

Insertion verifies the digest, media type, byte length, and exact bytes. Repeated content adopts the existing row. This replaces separate artifact files while keeping outputs, errors, settled Pi entries, and rendered channel text deduplicated. Automatic retention and explicit prune remove unreferenced blobs after they delete safe old run trees. They retain each blob referenced by a database foreign key or active runner transfer.

Runs do not store a nested `WorkflowRunState` blob. `runs` stores run-level facts and hashes for independent values. `run_sources` stores source identity without source JSON blobs. `node_attempts` stores structured workflow outputs and small execution receipts. `session_entries` is the only stored copy of each settled Pi entry. `attempt_entries` links an attempt to its prompt, response, first, and last Pi entries. `run_steps` stores ordered attempt membership. Each completed checkpoint keeps its own accepted output.

Readers derive `steps`, `outputs`, `results`, current-node fields, waiting state, source objects, and accepted decision receipts from these rows. Compact trace events do not copy prompts, node outputs, run inputs, final outputs, action receipts, or assistant receipts.

The run store reads each independent value through its declared media type. Input and final output use JSON readers. Run errors and presentation instructions use text readers. Terminal-message construction uses one typed terminal-data result instead of guessing the blob type. A missing or wrong media type fails presentation after the terminal state commits; it cannot roll back that state.

### State verification

`state status` reports invariant violations with the affected run IDs. `state verify`
and inactive-backup verification check the same facts after SQLite integrity and
foreign-key checks. They detect terminal queue mismatches, waiting runs without
responses, pending requests on inactive attempts, missing accepted submissions,
invalid active clocks, and conflicting Pi turns. Verification does not repair
state or create replacement work.

Queued, starting, running, and parked queue phases can coexist with live execution
states during admission and response validation. They are not contradictions by
themselves. A pending settlement effect also explains a terminal result whose queue
has not yet settled. Expired claims remain recovery facts, not proof of completed
work.

### Active execution time

`node_attempts.started_at` is historical data and never changes. `timeout_ms`
stores the resolved active-time budget: SQL `NULL` means not yet configured,
zero means explicitly unlimited, and a positive value is the budget in milliseconds.
The public contract uses `null` for an unlimited timeout.

`attempt_active_intervals` records numbered active intervals in the same database.
Only one interval can be open for an attempt. Each interval keeps its start,
last observation, end, and measured elapsed time. The workflow server measures duration with
a monotonic clock and saves samples during normal polling. Wall-clock changes
cannot spend or restore the active budget. Pause, disconnect, and settlement close
the interval. Reconnect opens another interval only for an unpaused, active model
turn. Duplicate starts and overlapping inactive causes cannot count time twice.

After a crash, recovery closes an open interval at its last durable observation.
It does not charge the unobserved gap or server downtime. At most the time since
the last sample is uncounted. Human decision expiry remains an absolute wall-clock
deadline. Step start and finish timestamps remain wall-clock history, separate
from the active-time budget. Interval rows follow their attempt through existing
foreign-key retention and backup rules.

### Assistant-message attempts

An agent definition records `expectedOutput` as either a submitted-output description or `{ "kind": "assistant-message", "maxChars"?: number }`. Omitted `maxChars` means that Pi Workflows adds no character limit.

A completed interactive assistant-message attempt stores the accepted visible text as its node output. Its small receipt keeps the text digest, final Pi session entry ID, optional author-supplied limit, and whether recovery adopted an existing response.

An interrupted assistant-message attempt keeps its attempt ID. The extension adopts a matching durable request and existing Pi branch entry instead of displaying the prompt or accepting the response twice. A submitted agent request also retains its exact attempt while waiting, validating, or recovering an accepted receipt. A declared execution retry creates a new attempt; transport recovery does not.

## Write contract

A resource command uses this order:

```text
BEGIN IMMEDIATE
verify the exact schema
verify the actor and operation
verify the expected resource revision
verify the claim token, generation, and expiry when ownership is required
renew that exact still-live token and generation
verify the domain transition
write content-addressed values
increment the resource revision
write the immutable event
update the domain row
insert deterministic follow-up effects
COMMIT
```

Any failed check rolls back the complete command.

Session-event batches use `session_events` as their journal. They update the contiguous segment counter in the same transaction and do not create a generic `session.events_appended` event for each flush. The recorder stores order, owner, IDs, roles, status, and timing boundaries. It discards token deltas, completed text, thinking text, tool arguments, tool results, and incremental tool progress. The settled Pi entries keep the replay content. Only the primary origin segment writes the run-wide timeline deltas and replay checkpoints, using that segment's own entry and event sequence numbers; child and post-workflow segments are retained and attributed in their own segments without extending the run's execution conversation view.

A TypeScript write permit carries the expected facts between layers. It is not authority by itself. The store verifies durable ownership and revision data again inside the transaction.

## Ownership

Reading or finding a row never gives write authority.

- A run owner may advance the exact run, apply its declared automatic decision policy, and settle its queue work.
- A resource manager claim owner may update resource manager status, reserve effects, and start child workflows for that resource.
- A verified human channel actor may submit one answer candidate for the named decision. It does not gain run ownership.
- The server-owned channel adapter path may update only its channel cursor, decision delivery and settlement records, and exact managed effects.
- Control commands have narrow explicit operations, such as requesting cancellation or deletion.
- Model-originated workflow answers cannot resolve protected human decisions.

The global server is the sole live database owner and the normal state writer. Its protected stores check ownership and renew the exact live claim in the same transaction as the write. A stale or expired owner cannot renew itself. Pi extensions, CLI commands, Herdr adapters, and the Rust `piw` program use the versioned client protocol for live reads and controls. They do not open the active database. Only explicit inactive backup verification remains a direct read-only SQLite operation.

Human review checkpoint contracts, typed responses, and anchored or unanchored
comments persist inside the existing immutable `human_decisions` request blobs,
`human_decision_resolutions` response blobs, and the redacted decision receipt.
They reuse the same `interactive_requests` and settlement records; no review
table, DDL change, or schema CHECK vocabulary is added.

## Competing outcomes

Each domain has one atomic winning fact.

Human answers, timeout policy, explicit cancellation, and no-default expiry compete through `human_decision_resolutions`. Its decision primary key allows one immutable winner.

A deadline with a validated default response is timeout-policy acceptance. It cannot become an expiry cancellation. Expiry cancellation is valid only when there is no default response.

Late or repeated commands return or adopt the durable winner. They do not overwrite it.

The same rule applies to run terminal outcomes, exact-request acceptance, queue settlement, resource manager effects, retry scheduling, channel settlement, and workflow-turn reports through their domain constraints and expected revisions. A matching turn report adopts the saved ownership result. A different report for the same turn ID remains a conflict.

## Read contract

Durable status is a pure projection of domain rows, immutable facts, current leases, effect results, and exact workflow-turn start and end reports. The server uses these facts to produce one live run view. An open workflow turn can change display status only. It cannot change workflow authority. Every renderer consumes the server-produced display status and allowed controls without running another status reducer.

A settings scope uses its resource revision as its public change number. Each accepted patch, current value, and node binding is saved in one transaction. A checkpoint resumes in the same run and keeps the same settings resources.

`workflow_follow_ups` records source acceptance order, removal, and cancellation. The source and message stay attached to the run that accepted them. The server uses that run's outcome; an explicit restart does not retarget the prompt. `workflow_messages` owns message state and Pi entry evidence. Failure, timeout, and cancellation cancel unsent follow-up messages.

- A terminal execution fact stays terminal while its separate recovery turn is active. The view shows that activity and its cancel control without changing the execution result.
- An accepted decision stays accepted while the scheduler waits for execution capacity.
- A cancelled decision is cancelled even if parent cleanup is still pending.
- A stale owner is not shown as current.
- An ambiguous external effect is shown as unresolved.

Recovery uses existing records. `runs.recovery_root_run_id` and
`runs.recovery_source_message_id` bind a recovery start or restart to the exact
terminal message and original chain. A unique source-message index permits only
one new run per handoff, including after that run finishes. Counting the child rows
enforces the shared two-launch limit. Pruning treats the chain as one connected run tree.
`workflow_messages.recovery_stop` records cancellation, interruption, or timeout
without removing delivery evidence. `workflow_turns.active_elapsed_ms` saves the
terminal turn's active time; a monotonic clock excludes disconnected time and workflow server
downtime. Reminder messages use the same request ID and identify the exact ended
turn in their idempotency key. At most two reminder messages can be issued for a
pending attempt.

These columns change the alpha schema in place. Older local databases fail schema
validation with the existing reset guidance. Installation must not reset a live
database or discard running work automatically.

Read paths do not repair state. Owner reconcilers apply pending effects and write receipts.

## Projects and concurrency

All projects use the same file. `projects` stores a stable ID and canonical path. Project-scoped resource manager and run queries use that key. One global server owns the file for the user installation. Its socket, lock, and exact child-process registry are under `~/.pi/agent/workflows/server/`. A second live server is rejected even when it was started from another project.

SQLite WAL keeps bounded projection reads consistent with commits. Writers are serialized by SQLite and must keep transactions short. Hashing, model calls, shell work, and external requests happen outside write transactions. Production clients receive revisioned snapshots, patches, and pages from the server instead of opening concurrent SQLite readers.

This contract is for local storage on one machine. It does not claim distributed consensus or network-filesystem safety.

## Automatic retention

The server keeps terminal root-run trees for 30 days from `finished_at`. A tree is eligible only when every restart descendant is terminal, older than the cutoff, free of protected work, and free of references from outside the tree.

Automatic cleanup keeps a tree when it has a waiting or parked run, a live queue row, a pending workflow message, an open workflow turn, a pending interaction or human decision, a recording session segment, a queued follow-up, an active lease, an unsettled effect, resource manager ownership, an active runner content hash, a resumable checkpoint, an undelivered terminal result, or a run or step reference from outside the tree. Unknown or conflicting ownership also blocks deletion.

The server requests cleanup after startup recovery and after workflow runners exit. It also schedules the next daily check after a completed sweep. Overlapping requests use one in-process task. Cleanup starts only while there is no active or pending workflow runner, resource-manager runner, state-maintenance command, or shutdown. One server process completes no more than one sweep in 24 hours. A due sweep that finds work active or stops between trees remains due. The next idle lifecycle trigger or a five-minute idle retry continues it.

Automatic cleanup does not create a backup. It rechecks and deletes one complete root tree in one transaction, yields, and checks for new work before it selects another tree. Manual prune uses the same selection and deletion code, but keeps its backup requirement.

After logical deletion, the server truncates the WAL while idle and measures `page_count`, `freelist_count`, and `page_size`. SQLite can reuse free pages without shrinking the main file. Automatic cleanup runs `VACUUM` only while the server remains idle, at least 64 MiB is reclaimable, and at least 20 percent of pages are free. A skipped or failed `VACUUM` does not undo committed deletion. The server reports the result and leaves the free pages available for reuse.

A cleanup error does not fail a workflow or stop the server. The server records one bounded diagnostic and waits five minutes before another safe attempt. It does not retry in a tight loop.

Retained runs keep their current resume, viewer, content-reference, and terminal-result behavior. A deleted run is absent from run lists and direct views. Automatic and manual cleanup purge workflow-owned capture spools for deleted runs only after the database deletion commits, and never edit, truncate, or delete Pi session history or Pi session files.

The retention policy does not promise a hard database-size limit. Recent or protected work can be large, and physical file shrink depends on a safe, successful `VACUUM`.

SQLite stores no HTML design artifact content. The `ui-build` workflow keeps its
design artifact as one self-contained HTML file outside the state database and
records only the path, digest, byte count, and structured manifest in run state.
The default artifact root is the sibling `artifacts` directory of the state
database (`~/.pi/agent/workflows/artifacts` for the default state file), with
each run in `<artifactRoot>/<runId>/` created with mode `0700`. Automatic
retention and manual prune delete only exact single-segment
`<artifactRoot>/<runId>` directories for run ids whose database rows were just
deleted; they refuse symlinks, non-directories, and any path whose realpath
escapes the artifact root, ignore absent directories, and report only additive
`deletedArtifacts` and `deletedArtifactBytes` counts. A custom `artifactDir`
outside that default state-tree root is user-owned and never pruned.

## Backup and verification

An active database must be backed up with the SQLite backup API. Copying only `state.sqlite` while WAL writes are active is not supported.

Verification checks:

```sql
PRAGMA integrity_check;
PRAGMA foreign_key_check;
```

A backup is opened read-only and checked before it is accepted.

Supported commands are:

```bash
pi-workflows state status
pi-workflows state verify
pi-workflows state backup /absolute/path/to/state-backup.sqlite
pi-workflows state prune --before 2026-08-01T00:00:00Z --dry-run
pi-workflows state prune --before 2026-08-01T00:00:00Z --backup /absolute/path/to/before-prune.sqlite --apply
```

These commands send maintenance operations to the server when they target the active database. Only `pi-workflows state verify` with an explicit inactive backup opens SQLite in the command process. It rejects the active database, including another path to the same file.

`status` reports only safe counts, file size, active leases, and unsettled effects.
It does not print actor IDs, channel references, payloads, or credentials.

`prune --dry-run` reports complete terminal run trees older than the cutoff and the trees that safety checks block. It does not change the database. `prune --apply` requires a new absolute backup path. It verifies the backup, locks maintenance, rechecks the same selection in an exclusive transaction, deletes safe aggregates and unreferenced blobs, checkpoints the WAL, vacuums the file, and runs integrity and foreign-key checks. The manual command and automatic retention use the same blocker rules. Automatic retention starts after server recovery and does not create a backup.

## Alpha cutover

The persisted-state alpha boundary is a hard cut. Pi Workflows has no normal reader or writer for older live storage. It does not use dual reads, dual writes, aliases, versioned state roots, or automatic import. No direct live-state client, replay server reader, or Rust SQLite fallback remains outside the server.

Older state remains untouched. Pi Workflows fails before mutation with this instruction: “Pi Workflows durable state is incompatible. Back up and move state.sqlite with its -wal and -shm files, then start Pi Workflows to create a new state.sqlite database. The incompatible state was not changed.”
