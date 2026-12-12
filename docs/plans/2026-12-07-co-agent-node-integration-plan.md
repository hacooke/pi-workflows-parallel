# Co-agent node integration plan (pi-co-agent as the only transport)

Status: implemented  
Date: 2026-12-07  
Implemented on: `co-agent-v2` (`55f7480`..`dd7d0ee`)  
Operator surface (HCO-80): `co-agent-v2-operator`, branched from `co-agent-v2`,
committed separately from the node-integration range above  
Supersedes: `.agents/ARCHITECTURE_PLAN.md`, `.agents/PI_CO_AGENT_EXTRACTION_PLAN.md`, `PROJECT_PLAN.md`, and the old `co-agent` section of `docs/WORKFLOWS.md`.

## Implementation record

The implementation phases landed on `co-agent-v2`. `docs/CO_AGENT.md` is the
current behaviour reference; this plan is the decision and implementation
record.

| Phase                                                          | State                             | Evidence                                                                                                                                                                                                                   |
| -------------------------------------------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0. Reproduce and pin defects                                   | Done                              | The superseded adapter, bridge, status file, and pointer file were removed rather than patched.                                                                                                                            |
| 1. `pi-co-agent` external participants and transport hardening | Done                              | `@hacooke/pi-co-agent` 0.2.0 exposes `parentKey`, logical participants, inbox receive/ack, send, wait abort, spawn env, and backend-option merge.                                                                          |
| 2. Replace the workflow adapter                                | Done                              | `src/workflows/co-agent/` and `src/extension/co-agent-bridge.ts` replace the Herdr adapter and status-file bridge. No backend command or `src/herdr` import remains in `src/workflows`.                                    |
| 3. Durable identity, recovery, cancellation                    | Done                              | `co_agent_attempts`, the launch/adoption/report/reminder/close transitions, runner-protocol store access, adopt-first reconciliation, bounded reminders, and retention cleanup are implemented.                            |
| 4. Node contract and built-ins                                 | Done                              | `skills`, `validate`, `onMissingReport`, `maxReportReminders`, `workerRetention`, and `recovery` are live. `co-agent-minimal` starts, and `co-agent-reviewed` is the validated failure-branch example.                     |
| 5. Verification                                                | Done in the implementation branch | The test matrix below has unit coverage across the contract, report parser, orchestrator, runtime, recovery, store, runner protocol, bridge, viewer, and built-ins. A real-model live E2E remains a manual validation run. |
| 6. Documentation reconciliation                                | Done by HCO-73                    | `docs/CO_AGENT.md` added; `docs/WORKFLOWS.md`, `README.md`, and the `co-agent-minimal` skill updated; superseded documents are absent from this branch.                                                                    |

### Deliberate deviations from the proposal

- The engine imports the co-agent runtime statically from the published
  `@hacooke/pi-co-agent` 0.2.0 dependency. The temporary `load.ts` shim was
  removed when 0.2.0 was published.
- `completion: "exit"` is not shipped. Completion remains report-only.
- `role` is a durable progress/viewer label, not a prompt preamble. The worker
  prompt is exactly the node `prompt` output; inserting a role paragraph would
  duplicate the author's own prompt text.
- Ambiguity is never retried. `recovery: "idempotent"` relaunches one worker
  under **the same attempt** when that attempt's own recorded worker vanished;
  an earlier attempt's dead row is marked ambiguous and closed before the
  current attempt spawns. The open question's "new attempt" recommendation was
  not adopted because the store and the deterministic name already bind one
  attempt row to one worker.
- Parallel co-agent siblings are not dispatched through a shared per-run
  orchestrator. Graph execution is sequential, so the runtime creates one
  orchestrator per node execution; parallel dispatch remains deferred.
- A retained worker is not interrupted when its terminal report is accepted.
  `workerRetention` deliberately leaves it for inspection, which also means it
  is not stopped by acceptance. Use `never` when the worker must stop.
- There is no remote worker target. HCO-80 later added the operator
  `pi-workflows co-agent list`/`close` surface: the server writes only the
  durable attempt row, and the operator client purges the finished run's inbox
  afterwards through the co-agent API. HCO-95 added `adopt` (bind a proven live
  worker whose name carries the attempt identity) and `retry` (settle a
  proved-dead row after both transport scopes prove no worker is live or
  unknown). None of these commands spawns, kills, or messages a worker.
  `docs/CO_AGENT.md` is the current reference.

### Documentation reconciliation record

- `docs/CO_AGENT.md` is the single current reference for the node contract,
  report schema, completion, inbox/commit/ack, recovery, retention, viewer
  projection, and operator limits.
- `docs/WORKFLOWS.md` now has the co-agent authoring section and the two
  built-in examples, and links to `docs/CO_AGENT.md`.
- `README.md` describes the co-agent node, the built-in start path, the runtime
  dependency, and the current limits.
- `skills/co-agent-minimal/SKILL.md` no longer claims a pre-runtime release
  gate. It states the real dependency and retained-worker limits.
- `PROJECT_PLAN.md`, `.agents/ARCHITECTURE_PLAN.md`,
  `.agents/PI_CO_AGENT_EXTRACTION_PLAN.md`, and `BUILD-STATUS-COMPARISON.md`
  are not present in this branch. There is nothing to archive or delete.
- `docs/SQLITE_STATE.md` already documented `co_agent_attempts` and its
  transitions at HCO-73 time; no change was needed then. HCO-80 later added the
  operator-close paragraph and the `coAgent.close` command operation.
- Source comments in the built-in workflow modules and catalog still describe
  the old "runtime gated on HCO-74" state. They are code, not documentation, and
  were left untouched by this no-code-change task.
- Validation for this documentation change: `oxfmt --check .` passes, every
  relative link in `README.md` and `docs/**/*.md` resolves, and a grep for stale
  `hc`/`herdr`/status-file/pane claims finds only explicit negations and the
  list of removed fields.

### Remaining documentation debt

- The built-in source comments named above should be corrected when a code
  change is next allowed.
- `docs/TUI_VIEWER.md` does not yet describe the co-agent worker projection;
  the widget/viewer behaviour is documented in `docs/CO_AGENT.md` instead.
- `pi-co-agent`'s own README, API, BACKENDS, CHANGELOG, and COMPARISON files
  live in that repository and are outside this change.

## Decision

Make `pi-co-agent` the single spawn, identity, messaging, wait, and shutdown layer for the
`co-agent` workflow node. `pi-workflows` owns only workflow semantics: the node contract, durable
attempt state, report validation, progress projection, retries, and cleanup policy.

The workflow engine must never run `hc`, `herdr-app`, `tmux`, or any other terminal command. It
calls the `pi-co-agent` public API, which selects the backend from configuration. No `src/herdr`
import may be reachable from `src/workflows`.

The worker→workflow report channel is also `pi-co-agent`: a durable inbox message addressed to a
per-run orchestrator inbox key. The current per-attempt status file, the global pointer file in
`~/.cache`, and the unused wrapper script are removed.

## Why this change

The current branch contains a half-finished extraction. It switched from direct `hc` calls to a
`pi-co-agent` backend instance, but only for `spawn`, `getIdentity`, `kill`, and `listTerminals`.
Everything else is still the old design.

| Area              | Current state                                                                                                     | Problem                                                                                        |
| ----------------- | ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Backend selection | `src/herdr/co-agent-adapter.ts:119-127` hardcodes `createBackend("herdr", ...)`                                   | Ignores `pi-co-agent` config and the pluggable backend registry                                |
| Spawn             | `launchCoAgent` builds the harness itself and calls `backend.spawn`                                               | Bypasses `spawnCoAgentTask`, its naming, inbox creation, spawn record, and protocol preamble   |
| Child name        | `coAgentTerminalName` returns `co-agent-*`; `HerdrBackend.generateTerminalName` adds another `co-agent-` prefix   | Real terminal names are `co-agent-co-agent-…`; reconciliation searches for the wrong prefix    |
| Report path       | Creates a wrapper script that exports `PI_WORKFLOWS_CO_AGENT_STATUS_FILE`, then never runs it                     | The env var is never set in the child                                                          |
| Report path       | Falls back to one global `~/.cache/pi-workflows-co-agent-status-file` pointer                                     | Concurrent co-agents overwrite each other's status file                                        |
| Wait              | `waitForCompletion` polls `backend.getIdentity` every 500 ms                                                      | One `hc ls --all --json` subprocess per poll; ignores `waitForCoAgent`                         |
| Cancellation      | `cancelAttempt` exists but is never called                                                                        | Node timeout, run cancellation, and engine shutdown leave workers running                      |
| Recovery          | `reconcileAttempt` matches a name prefix and kills a live worker                                                  | No durable identity; unsafe adoption; multiple matches are retried blindly                     |
| Node fields       | `resultSchema`, `paneRetention`, `blockedRecovery` are validated but unused                                       | Silent no-ops in the public contract                                                           |
| Missing report    | No reminder when a child stops without a report                                                                   | Violates the repo's bounded missing-submission recovery rule                                   |
| Child tool        | `workflow_status` is registered in the origin Pi extension (`src/extension/index.ts:606`) and persists nothing    | The worker never loads that extension; Step 4 in `PROJECT_PLAN.md` is not actually implemented |
| Built-in          | `co-agent-minimal` passes `skillPath: ""`; `coAgent()` does not validate; graph validation rejects the empty path | The built-in cannot start                                                                      |
| Docs              | `docs/WORKFLOWS.md:486-540`, `PROJECT_PLAN.md`, and the extraction plan describe different designs                | No single source of truth                                                                      |

## Documentation audit

Relevant documents, with the action this plan takes.

| Document                                                   | Verdict                                                                                                                                                                                               | Action                                                           |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `.agents/ARCHITECTURE_PLAN.md`                             | Historical Herdr TUI pane design. Uses workspace/pane/agent identity, which this feature explicitly does not use.                                                                                     | Delete or move to `docs/archive/`. Do not follow.                |
| `.agents/PI_CO_AGENT_EXTRACTION_PLAN.md`                   | Extraction boundaries are useful, but it says `pi-workflows` keeps the status-file bridge, calls `backend.spawn` directly, and does not use pi-co-agent messaging. That conflicts with this decision. | Replace with this plan; keep only the boundary table as history. |
| `PROJECT_PLAN.md`                                          | Claims Steps 1–4 are done. Step 3's `submitTask`/`getPaneIdentity` are gone; Step 4's child reporter is not in the child.                                                                             | Remove or mark historical. Do not use as status.                 |
| `docs/WORKFLOWS.md` `co-agent` section                     | Describes `hc run`, `hc ls`, status files, and pane retention. Stale.                                                                                                                                 | Rewrite after implementation.                                    |
| `docs/2026-08-18-herdr-piw-plan.md`                        | Viewer (`piw`) placement only. Not part of the co-agent node.                                                                                                                                         | Keep.                                                            |
| `BUILD-STATUS-COMPARISON.md`                               | firstmate build/CI comparison. Not a co-agent plan.                                                                                                                                                   | Move to `.agents/research/` or leave as research noise.          |
| `.agents/MARKET_RESEARCH.md` and `.agents/research/*`      | Useful gap analysis; its pi-co-agent row is out of date.                                                                                                                                              | Update the pi-co-agent row when this ships.                      |
| `README.md`                                                | No co-agent authoring contract.                                                                                                                                                                       | Link to the new `docs/CO_AGENT.md` after implementation.         |
| `pi-co-agent/README.md`, `docs/API.md`, `docs/BACKENDS.md` | Current source of truth for the transport package. Missing an external-orchestrator section.                                                                                                          | Add the participant/inbox API from Phase 1.                      |
| `pi-co-agent/COMPARISON.md`                                | Says pi-co-agent has "no durability, no sequencing, no acknowledgment". The README and code now implement a durable inbox with leases and acks.                                                       | Mark historical or rewrite.                                      |
| `pi-co-agent/CHANGELOG.md`                                 | Current at 0.1.0.                                                                                                                                                                                     | Add the Phase 1 changes under the next version.                  |

After this plan lands, `docs/CO_AGENT.md` (new) becomes the behaviour reference, this file becomes
the implementation record, and the rest are either historical or unrelated.

## Reset strategy: do not evolve the current adapter

The fork has four commits on top of upstream `2cb8ab3`: `d69ab8e` (first semi-working state),
`b17ca66`, `ea90da2`, and `7f21b6d`. The current working tree adds another partial extraction on
top. The adapter, bridge, status file, naming helper, and tests are all shaped by the old design.
Patching them would preserve the wrong seams.

Start a fresh branch from upstream `2cb8ab3`, then port only the independent pieces below. Use
`d69ab8e` as a reference for the node plumbing, not as the base.

```bash
git switch -c co-agent-v2 2cb8ab3
# 1. port the independent input-validation fixes and tests
# 2. re-add the co-agent node plumbing with the new contract
# 3. add the pi-co-agent runtime and child bridge
```

### Keep, then rewrite for the new contract

| Item                                                                   | Why                                                                                           |
| ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `WorkflowNodeDefinition` union membership                              | The engine needs a first-class node kind; keep the union shape, rewrite the fields            |
| `assertValidCoAgentNode` + `assertValidNode` switch                    | Keep the validation seam; validate the new fields                                             |
| `coAgent()` helper                                                     | Keep the helper; make it validate like `agent()` and `compute()`                              |
| `wrapNode` case in `src/workflows/composition.ts`                      | Keep the composition seam; copy only the new data fields                                      |
| `CoAgentNodeDefinition` export in `src/workflows/index.ts`             | Public type surface                                                                           |
| `src/render/node-type.ts` glyph                                        | Keep the glyph; add a co-agent style mapping                                                  |
| `co-agent` case in `resumeRun` interrupted-node check                  | Co-agent attempts are durably resumable, like checkpoint attempts                             |
| `src/builtins/catalog.ts` entry and `skills/co-agent-minimal/SKILL.md` | Keep the demonstration workflow; rewrite both for backend-neutral language and the new fields |
| `@hacooke/pi-co-agent` dependency                                      | Keep as a runtime dependency; remove the duplicate peer entry                                 |
| `.agents/MARKET_RESEARCH.md` and `.agents/research/*`                  | Keep as research context                                                                      |

### Keep as independent fixes (not co-agent architecture)

These are real bug fixes that happened to land on the same branch. Port them unchanged in a
separate commit so they are reviewable on their own.

| Item                                                                      | Why                                                          |
| ------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `src/client/client.ts` `resolveWorkflow({ input })`                       | Validates launch input before the run is queued              |
| `src/server/resolver-entry.ts` input validation                           | Rejects a bad input before the supervised runner starts      |
| `src/workflows/tool-input.ts` structured-field unwrapping and description | Handles JSON-encoded model input without crashing the runner |
| `test/resolver-input-validation.test.ts`                                  | Covers the resolver validation                               |
| `test/workflow-tool-input.test.ts` additions                              | Covers repeated JSON-string unwrapping                       |
| `test/extension.test.ts` `start-string-input` case                        | Covers the tool-path coercion                                |

The `extension.test.ts` tool-registration helper change was only needed to run the origin-session
`workflow_status` tool. If that tool is removed, revert the helper change and keep only the input
coercion test.

### Drop

| Item                                                                    | Why                                                                                           |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `src/herdr/co-agent-adapter.ts`                                         | Old status-file/backend design; replaced by the pi-co-agent runtime                           |
| `src/herdr/co-agent-bridge.ts`                                          | Writes a status file; replaced by the child bridge over inbox messages                        |
| `src/workflows/co-agent-backend.ts`                                     | Re-export shim for the old extraction; delete                                                 |
| `src/extension/index.ts` `workflow_status` tool                         | Wrong layer; it persists nothing and the child never loads it                                 |
| `src/skills/co-agent/SKILL.md`                                          | Duplicate worker skill; keep one skill under `skills/`                                        |
| `test/herdr-pi-spike.test.ts`                                           | Historical spike; delete                                                                      |
| `test/herdr-co-agent-adapter.test.ts`                                   | Tests the deleted naming helper; delete                                                       |
| `test/herdr-co-agent-status.test.ts`                                    | Tests the deleted status file; replace with report/inbox tests                                |
| `.agents/ARCHITECTURE_PLAN.md`                                          | Old Herdr TUI pane design                                                                     |
| `.agents/PI_CO_AGENT_EXTRACTION_PLAN.md`                                | Superseded by this plan; archive or delete                                                    |
| `PROJECT_PLAN.md`                                                       | Stale "done" claims; archive or delete                                                        |
| `docs/WORKFLOWS.md` old `co-agent` section                              | Rewrite                                                                                       |
| `BUILD-STATUS-COMPARISON.md`                                            | Unrelated firstmate research; move out of the root or delete                                  |
| `rpc2.err`, the unrelated OpenTelemetry removal in `package-lock.json`  | Accidental noise                                                                              |
| `slophammer.yml` extension/herdr allowlist rewrite                      | Revert to upstream; the new design needs no internal herdr exception                          |
| `test/server-cleanup.ts` and `test/global-setup.ts` changes             | Optional test-hygiene work; keep only if it fixes a reproduced leak, otherwise leave upstream |
| `src/skills/co-agent/SKILL.md` and any status-file/pointer/wrapper code | Superseded                                                                                    |

### Naming ownership

`pi-co-agent` owns the `co-agent-` prefix. `SpawnParams.name` is a logical name, and
`HerdrBackend.generateTerminalName` adds the prefix and sanitises/truncates once. The workflow side
must not add `co-agent-` itself. It should:

- build a short logical name from a hash plus a readable slug, sized so the prefixed result fits the
  backend limit (for herdr: 32 chars including `co-agent-`);
- persist the `terminalName` returned by `spawn`, not the name it requested;
- reconcile against the stored name or the stored hash prefix;
- never recompute a name and assume it matches.

## Completion and wait semantics

The two waits have different jobs and must not be conflated.

| Operation                               | Owner          | Meaning                                                                                        |
| --------------------------------------- | -------------- | ---------------------------------------------------------------------------------------------- |
| `waitForCoAgent`                        | `pi-co-agent`  | The worker stopped working, or the wait timed out. Transport liveness only. Not task success.  |
| `awaitCoAgentReport` (workflow runtime) | `pi-workflows` | A terminal report arrived in the durable inbox. This is the only success/failure signal.       |
| `getTerminal` / `listTerminals`         | `pi-co-agent`  | Terminal existence and state, used for adoption, cancellation, and diagnosing a missing report |

Default progression rule:

- `completed` report → node `ok`.
- `failed` / `aborted` report → node failure.
- `cancelled` report or cancellation signal → cancelled.
- worker idle or finished without a terminal report → bounded reminder, then failure.
- timeout → timeout.

Do not treat idle as success. A worker can be idle while waiting for a reply, between a nudge and a
turn, or after a crash. Do not treat process exit as success either: the backend may report
`finished` without a result, and the report is the only durable evidence of what happened.

If a per-node switch is still wanted, the only safe shape is an explicit `completion` policy:

```ts
type CoAgentCompletion = "report" | "exit";
```

- `'report'` (default and recommended): only a terminal report completes the node.
- `'exit'`: a clean worker exit completes the node with an empty result. This is only safe for
  idempotent batch workers whose side effect is the contract. It cannot produce a verified result,
  and it needs a real exit wait (`waitForCoAgentExit`), because `waitForCoAgent` returns on idle.

Do not ship `'exit'` in the MVP. Add it only after an exit wait exists and a workflow author has a
concrete idempotent use case. Prefer policy knobs that do not weaken success:

```ts
type CoAgentMissingReportPolicy = "remind" | "fail";
```

| Field                | Default    | Meaning                                                    |
| -------------------- | ---------- | ---------------------------------------------------------- |
| `onMissingReport`    | `'remind'` | Remind a live, idle worker, then fail; or fail immediately |
| `maxReportReminders` | `2`        | Bounded reminder count                                     |

`blocked` and `paused` reports are non-terminal. They update progress and the runtime keeps waiting
under the node timeout. If a blocked worker goes idle without a terminal report, the missing-report
path applies.

## Reuse messaging or build bespoke reporting?

Reuse the `pi-co-agent` durable inbox. Do not add a second status file, pipe, socket, database, or
polling channel.

There are three layers, and only the middle one is workflow-specific:

1. **Transport:** `pi-co-agent` inbox messages (`steer`, `report`, `control`), sequencing, leases,
   acks, receipts, wake-on-write. Generic.
2. **Workflow report schema:** `pi-workflows.co-agent-report.v1` with `state`, `message`, and
   optional `data`. Owned by `pi-workflows`.
3. **Child tool:** `workflow_status`, a typed facade that writes a report into the same inbox.

Why keep the facade instead of making the model call `message_co_agent_parent` with JSON directly:

- The tool schema validates `state`, message bounds, and terminal-message requirements at the source.
- The model gets one clear instruction: call `workflow_status` to report. Generic messaging remains
  available for questions and steering.
- The workflow can evolve its report schema without changing the generic co-agent tool.

Why not put `state`/`data` on the generic message type instead:

- Agent-to-agent chat and workflow completion are different contracts. Putting workflow states into
  `pi-co-agent` would make every consumer carry workflow semantics.
- A JSON body in a `report` message is enough for MVP. Add a structured `data` field to the transport
  only if a non-workflow consumer needs it.

The generic `message_co_agent_parent` tool stays available. A plain `report` from it is accepted as
a final text report with `data` omitted. The first terminal report wins; later terminal reports are
acked and ignored.

### Who drains the orchestrator inbox

The orchestrator inbox is a real durable participant inbox, not a terminal and not an agent turn.
It has no Pi process, no model, and no terminal address. It is closer to a service mailbox: the same
`InboxStore`, sequence numbers, leases, acks, and receipts as any co-agent.

Draining is owned by the **workflow runner**, not the workflow server:

- The server owns SQLite, claims, and runner supervision. It must not open the pi-co-agent state
  root or call backend commands.
- The runner executes the co-agent node. It calls `receiveCoAgentMessages(orchestratorKey)`, parses
  reports, validates them, commits `workflow_updates` / node results through the server-backed
  store, and only then calls `ackCoAgentMessages`.
- The server sees only the committed update/result. It never sees the inbox.

This also means the child is not talking to the server. It writes one file into the run inbox; the
active runner is the only consumer.

#### Per-run key, not per-attempt key

Use one key per run: `pi-workflows-run-<sanitized-runId>`. Do not use a per-attempt inbox.

- Messages carry `taskId` = the child's inbox key/terminal name. The runner routes by that key.
- A resumed run reuses the same key, so a report from an adopted worker is found without a map.
- A per-attempt key would multiply inboxes, complicate adoption across attempt ids, and require
  cross-attempt routing.
- Parallel co-agent nodes in one run still work: each child has a distinct `taskId`; the runner can
  dispatch messages to the matching node future.

Only messages whose `taskId` matches a child the current node owns are consumed. Messages from
closed or superseded attempts are acknowledged and ignored after recording a diagnostic event; they
must not be left to grow the inbox forever.

#### Drain, commit, ack

The order is mandatory:

1. `receiveCoAgentMessages` leases pending messages.
2. Parse and validate the report.
3. For progress, commit a `progress` update with idempotency key `message.id`.
4. For a terminal report, commit the node result (and the accepted report id) before doing anything
   else.
5. `ackCoAgentMessages` only after the commit succeeds.

If the runner loses its claim, the commit throws `ClaimLostError`; do not ack. The lease expires and
the next runner redelivers the report. If the process dies after commit but before ack, the report
redelivers; the stored accepted report id makes the second processing a no-op. This is the same
at-least-once shape as the rest of the durable workflow runtime.

Do not use `collectMailForInjection` or `wait_co_agent`'s mail-injection path in the runner. Those
are for a Pi agent parent. The runner consumes messages as data.

#### Wake and wait

The runner should not busy-poll. Two acceptable shapes:

- Race `waitForCoAgent` against a watch on the run inbox directory; a report wakes the loop
  immediately, and the backend wait is aborted.
- If a watcher is not available, call `waitForCoAgent` with a short bounded slice (for example 5–30 s)
  and drain after each return. A report that arrives while the child is still working is noticed at
  the next slice; a final report usually arrives just before the child goes idle.

When a terminal report is accepted while the child is still live, interrupt and close it according
to `workerRetention`; a worker must not keep mutating after its result is accepted.

#### Lifecycle

- `ensureInbox(orchestratorKey)` before spawn, so an immediate report cannot race the inbox creation.
- Keep the inbox across resume, adoption, and attempt changes.
- Purge it when the run reaches a terminal state and no retained worker is expected to report. If a
  retained worker sends a late message, `send` recreates the inbox; no runner is listening, and the
  normal inbox retention eventually quarantines it.
- Acked messages are trimmed by `InboxStore` retention. Control messages (read receipts) are acked
  silently and never become workflow updates.

## Target architecture

```text
workflow server
  └─ workflow runner (engine, Node process, not a terminal)
       ├─ pi-workflows co-agent runtime
       │    ├─ pi-co-agent API (spawn / message / wait / close / list)
       │    ├─ per-run orchestrator inbox  pi-workflows-run-<runId>
       │    └─ SQLite co-agent attempt record
       └─ backend (selected by pi-co-agent config: herdr, tmux, …)
            └─ child Pi
                 ├─ skill
                 ├─ pi-co-agent extension (durable reply tools)
                 └─ pi-workflows underlay extension (workflow_status tool)
```

Ownership:

| Concern                                                                                         | Owner                          |
| ----------------------------------------------------------------------------------------------- | ------------------------------ |
| Backend registry, terminal naming, spawn, send, read, wait, interrupt, kill, list               | `pi-co-agent`                  |
| Durable inbox, sequence, lease, ack, receipts, wake-on-write                                    | `pi-co-agent`                  |
| Logical participant identity for non-terminal orchestrators                                     | `pi-co-agent` (small addition) |
| Workflow node contract, attempt identity, report schema, result validation, progress projection | `pi-workflows`                 |
| Durable attempt row, launch intent, report receipt, cleanup record                              | `pi-workflows` SQLite          |
| Viewer/display of co-agent state                                                                | `pi-workflows`                 |

The workflow engine remains Pi-independent. `pi-co-agent` is a plain TypeScript package at runtime;
the only Pi code is the child extension that `pi-workflows` passes explicitly.

## Required pi-co-agent additions

These are generic transport additions, not workflow concepts.

### 1. Logical participants (orchestrator inbox)

A workflow runner is not a terminal. It has no backend address, so it cannot currently be a
durable parent. Add an explicit inbox identity:

```ts
export interface AgentMeta {
  parent?: string | undefined; // backend address when the parent is a terminal
  parentKey?: string | undefined; // inbox key of the parent, terminal or external
  bare?: boolean | undefined;
  spawnedAt?: number | undefined;
}

export interface SpawnCoAgentParams {
  // ... existing fields
  /** Durable inbox key of the parent when the parent is not a backend terminal. */
  parentKey?: string | undefined;
  /** Resolved pi executable; defaults to "pi". */
  piBinary?: string | undefined;
  /** Environment forwarded into the child (state root, backend kind, ...). */
  env?: Record<string, string> | undefined;
  /** Do not load the user's default extensions; explicit `extensions` still load. */
  noDefaultExtensions?: boolean | undefined;
  /** Report/comms tool names for this child's quiet-run nudge. First entry is
   * the preferred report tool. Overrides resolved config/env for the spawn. */
  reportToolNames?: string[] | undefined;
}

export interface CoAgentHandle {
  backendId: string;
  workerId?: string | undefined;
  terminalName?: string | undefined;
  /** Durable inbox key derived from the returned terminal name. */
  inboxKey?: string | undefined;
  status: "running" | "finished" | "killed" | "unknown" | "not_found";
}

export async function ensureCoAgentInbox(
  key: string,
  meta?: AgentMeta,
  opts?: ApiOpts,
): Promise<CoAgentResult<{ key: string }>>;

export async function receiveCoAgentMessages(
  key: string,
  opts?: ApiOpts,
): Promise<CoAgentResult<InboxMessage[]>>;

export async function ackCoAgentMessages(
  key: string,
  messageIds: string[],
  opts?: ApiOpts,
): Promise<CoAgentResult<void>>;

export interface SendCoAgentMessageParams {
  toKey: string;
  from: string;
  fromKey?: string | undefined;
  type: InboxMessageType;
  body: string;
  taskId?: string | undefined;
  replyTo?: string | undefined;
}

export async function sendCoAgentMessage(
  params: SendCoAgentMessageParams,
  opts?: ApiOpts,
): Promise<CoAgentResult<MessageDelivery>>;

/** Send a message to a terminal or another logical participant, requiring durable delivery. */
export async function messageCoAgentTask(
  params: MessageCoAgentParams & { requireInbox?: boolean },
  opts?: ApiOpts,
): Promise<CoAgentResult<MessageDelivery>>;

/** List co-agents by parent key, for non-terminal orchestrators. */
export async function listCoAgentChildren(
  parentKey: string,
  opts?: ApiOpts,
): Promise<CoAgentResult<TerminalInfo[]>>;

/** Child-side reply helper (uses the spawn record, works for terminal and external parents). */
export async function messageCoAgentParent(
  params: { prompt: string; type?: "steer" | "report"; taskId?: string },
  opts?: ApiOpts,
): Promise<CoAgentResult<MessageDelivery>>;
```

Rules:

- `sendCoAgentMessage` always uses the durable inbox. It does not fall back to typing into a
  terminal when `toKey` is given.
- `receiveCoAgentMessages` drains and returns; the caller acks after committing.
- `messageCoAgentParent` uses `meta.parentKey` when present, otherwise the existing terminal
  parent path.
- `spawnCoAgentTask` writes `parentKey` into the child's spawn record and includes the protocol
  preamble when either `parent` or `parentKey` is present.
- If the child calls `messageCoAgentParent` before the spawn record is visible, retry the record
  lookup for a short bounded window (the parent writes the record immediately after spawn).

### 2. Wait cancellation

```ts
export type CoAgentWaitOutcome = "completed" | "timeout" | "fault" | "aborted";
export interface CoAgentWaitResult {
  outcome: CoAgentWaitOutcome;
  error?: string;
}

export type WaitKind = "success" | "timeout" | "fault" | "aborted" | "interrupted";
export interface WaitSnapshot {
  kind: WaitKind;
  timedOut: boolean; // derived: timeout | fault
  interruptedByUser: boolean;
  aborted?: boolean; // caller-supplied signal
  error?: string; // backend failure text
  state?: string;
  agentStatus?: string;
  turn?: number;
}

export async function waitForCoAgent(
  backendId: string,
  opts?: ApiOpts & { timeoutMs?: number; signal?: AbortSignal },
): Promise<CoAgentResult<WaitSnapshot>>;
```

Forward `signal` to `backend.waitFor`. A workflow node timeout or run cancellation must resolve the
wait promptly and not leave a dangling subprocess. The backend wait returns the typed
`CoAgentWaitResult`; the API normalizes malformed/legacy results to `fault` and derives the snapshot
booleans from `kind`. Do not parse error prose.

### 3. Spawn correctness

- Merge `resolvedConfig.backendOptions` with per-spawn `params.backendOptions` before calling the
  backend. The current code drops the configured options.
- `buildHarnessCommand` must use `params.piBinary ?? 'pi'` and must prepend `env KEY=value …` when
  `params.env` is set. This is how the child receives `PI_CO_AGENT_STATE_DIR` and
  `PI_CO_AGENT_BACKEND`, so both sides use the same inbox root and backend identity.
- Keep the default harness auto-loading of the pi-co-agent extension. Children need
  `message_co_agent_parent`, `drain_inbox`, and spawn-record discovery.
- Add `noDefaultExtensions` rather than asking callers to smuggle `--no-extensions` through
  `piArgs`. The workflow runtime sets it and supplies the workflow bridge through `extensions`; the
  pi-co-agent extension is still added explicitly by `buildHarnessCommand`.
- Export or reuse `resolveCoAgentStateRoot(opts?)` so the caller forwards the root the store actually
  uses, not a guessed XDG default. The store-backed resolver is the source of truth.

### 4. Backend contract

No backend method changes are required. A backend still owns only terminals. The inbox, parent
routing, receipts, and participant keys stay backend-neutral.

Remote targets cannot use the inbox plane because `stateDir` is machine-local. The co-agent node
requires a local worker with an inbox for MVP; a remote target is a clear launch error.

## Workflow node contract

Replace the current definition in `src/workflows/types.ts:465-495`:

```ts
export type CoAgentWorkerRetention = "always" | "never" | "on-success" | "on-failure";
export type CoAgentRecovery = "manual" | "idempotent";

export type CoAgentNodeDefinition = WorkflowNodeCommon & {
  nodeType: "co-agent";
  /** Human label, used in the prompt preamble and the viewer. */
  role: string;
  /** Skills passed to pi --skill; empty/omitted means no skill. */
  skills?: string[];
  /** Prompt function, evaluated once per attempt. */
  prompt: (context: WorkflowNodeContext) => MaybePromise<string>;
  /** Existing worktree path; no worktree creation in this feature. */
  projectCwd: string;
  /** Exact tool allowlist; defaults to read, write, edit, bash. Comms tools are always added. */
  allowedTools?: string[];
  model?: string;
  thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  timeoutMs?: number | null;
  /** Optional validator for the report's structured data. */
  validate?: (data: unknown, context: WorkflowNodeContext) => MaybePromise<unknown>;
  /** What to do when a live worker goes idle without a terminal report. Default 'remind'. */
  onMissingReport?: "remind" | "fail";
  /** Bounded reminder count when onMissingReport is 'remind'. Default 2. */
  maxReportReminders?: number;
  /** Terminal retention after the node ends. Default 'never'. */
  workerRetention?: CoAgentWorkerRetention;
  /** How an ambiguous/dead worker is handled. Default 'manual'. */
  recovery?: CoAgentRecovery;
  /** Backend-specific spawn options, namespaced by backend kind. */
  backendOptions?: Record<string, unknown>;
};
```

Contract changes:

- `skillPath: string` becomes `skills?: string[]`. This matches `pi-co-agent` and allows the
  built-in to omit a skill.
- `resultSchema?: string` becomes `validate?: (data, context) => …`. This matches `agent()`'s
  existing validator model and avoids adding a JSON Schema runtime.
- `onMissingReport` and `maxReportReminders` replace the untested `blockedRecovery` behaviour.
  `completion` stays fixed to `'report'` in MVP; see [Completion and wait semantics](#completion-and-wait-semantics).
- `paneRetention` becomes `workerRetention` and is implemented.
- `blockedRecovery` is removed. Its useful part is the bounded missing-report policy above.
- `coAgent()` must call `assertValidCoAgentNode`, like `agent()` and `compute()` do.
- `allowedTools` defaults to `['read', 'write', 'edit', 'bash']`; the runtime always unions
  `workflow_status`, `message_co_agent_parent`, and `drain_inbox`.

Report data is the worker's own output. The node output is:

```ts
type CoAgentNodeResult = {
  schema: "pi-workflows.co-agent-result.v1";
  state: "completed" | "failed" | "cancelled" | "aborted";
  message: string;
  data?: unknown; // validated by node.validate
  worker: { backendId: string; terminalName: string };
};
```

`completed` is the only `ok` outcome. `failed`/`aborted` throw a node failure. `cancelled` follows the
normal cancellation path. `timed_out` is produced by the engine's existing timeout handling.

## Worker report protocol

The child-facing tool stays `workflow_status`, but it moves to a dedicated child extension.

```text
workflow_status({ state, message?, data? })
  → getSelfSpawnRecord() → meta.parentKey
  → sendCoAgentMessage({
      toKey: parentKey,
      from: selfAddress,
      fromKey: selfKey,
      taskId: selfKey,
      type: state is terminal ? 'report' : 'steer',
      body: JSON.stringify({
        schema: 'pi-workflows.co-agent-report.v1',
        state,
        message,
        data
      })
    })
```

States:

| Worker state         | Message type | Engine action                                          |
| -------------------- | ------------ | ------------------------------------------------------ |
| `working`            | `steer`      | Publish a `progress` update with `status: running`     |
| `blocked`            | `steer`      | Publish `status: blocked`; keep waiting                |
| `paused`             | `steer`      | Publish `status: waiting`; keep waiting                |
| `completed`          | `report`     | Validate `data`, persist node output, ack after commit |
| `failed` / `aborted` | `report`     | Persist the report event, throw node failure           |
| `cancelled`          | `report`     | Follow the cancellation path                           |

The generic `message_co_agent_parent` tool remains available. A plain `report` from that tool is
accepted as a final text report with `data` omitted. `workflow_status` is preferred because it
carries the schema and structured data.

The report tool validates:

- `state` is one of the allowed values;
- terminal states require a non-empty message;
- `message` is bounded (≤ 4 KiB);
- `data` is JSON and its serialized size is bounded (≤ 64 KiB, matching `workflow_updates`).

Both the child tool and the engine validate. The engine never trusts the child for size or shape.

## Durable attempt state

Add one table. Do not put transport identity into generic `node_attempts`.

```sql
CREATE TABLE co_agent_attempts (
  attempt_id TEXT PRIMARY KEY REFERENCES node_attempts(attempt_id) ON DELETE CASCADE,
  run_id TEXT NOT NULL REFERENCES runs(run_id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  backend_id TEXT,
  terminal_name TEXT NOT NULL,
  inbox_key TEXT,
  orchestrator_key TEXT NOT NULL,
  launch_status TEXT NOT NULL CHECK (launch_status IN (
    'launching', 'launched', 'adopted', 'closed', 'ambiguous'
  )),
  error TEXT,
  report_id TEXT,
  report_state TEXT CHECK (report_state IS NULL OR report_state IN (
    'completed', 'failed', 'aborted', 'cancelled'
  )),
  report_payload_hash BLOB REFERENCES blobs(blob_hash),
  reported_at INTEGER,
  reminder_count INTEGER NOT NULL DEFAULT 0 CHECK (reminder_count >= 0),
  last_reminder_at INTEGER,
  spawned_at INTEGER,
  updated_at INTEGER NOT NULL,
  CHECK (
    (report_id IS NULL AND report_state IS NULL
      AND report_payload_hash IS NULL AND reported_at IS NULL)
    OR
    (report_id IS NOT NULL AND report_state IS NOT NULL
      AND report_payload_hash IS NOT NULL AND reported_at IS NOT NULL)
  )
) STRICT;

CREATE INDEX co_agent_attempts_run_node_idx
  ON co_agent_attempts(run_id, node_id, updated_at DESC);
```

The accepted terminal report is stored on the row (`report_id`, `report_state`, `report_payload_hash`,
`reported_at`) so duplicate delivery is an O(1) check. The event remains the trace; the row is the
machine-read record. `reminder_count` and `last_reminder_at` make the bounded reminder policy cheap
for HCO-75.

Lifecycle:

1. **Before spawn** commit `co_agent_launch_requested` with the deterministic `terminal_name` and
   `orchestrator_key`, and insert a `launching` row. The name is derived from
   `sha256(runId + nodeId + attemptId)` plus a short readable slug, so two attempts cannot collide
   inside the backend's 32-character limit.
2. **After spawn** commit `co_agent_launched` with `backend_id`, the returned `terminal_name`, and
   `inbox_key`; update the row to `launched`.
3. **On adoption** update the row to `adopted`.
4. **On report** commit `co_agent_report` and persist the node result in the same transition.
5. **On close** commit `co_agent_closed` and set `launch_status = 'closed'`.
6. **On ambiguous outcome** set `launch_status = 'ambiguous'` with the error unless a single
   terminal can be identified.

Recovery query: the latest non-closed row for `(run_id, node_id)`, ordered by
`node_attempts.attempt_number DESC, node_attempts.created_at DESC, co_agent_attempts.attempt_id DESC`.
Do not order by `co_agent_attempts.updated_at`: adoption rewrites it, so an older attempt could
outrank a newer one. This lets a resumed runner adopt a worker spawned by the previous attempt.

## Runtime design

Create `src/workflows/co-agent/`:

```text
src/workflows/co-agent/
  index.ts          # exports runCoAgentNode and types
  runtime.ts        # lifecycle and wait loop
  orchestrator.ts   # per-run inbox key, drain/ack, report routing, idempotency
  naming.ts         # spawn name and orchestrator key
  report.ts         # report parsing, bounds, validation
  client.ts         # thin wrapper over pi-co-agent API (DI seam)
src/extension/co-agent-bridge.ts   # child Pi extension: workflow_status
```

`client.ts` is the dependency-injection seam. It wraps the functions from `pi-co-agent` so tests can
supply a fake backend and an `InboxStore` on a temp directory:

`workflowStatusBridgePath()` resolves `../../extension/co-agent-bridge.js` (and the `.ts` sibling in
source checkouts) from the runtime module. It is a path lookup, not an import, so `src/workflows`
stays independent of the extension layer and of Pi.

```ts
export interface CoAgentClient {
  spawn(params: SpawnCoAgentParams): Promise<CoAgentResult<CoAgentHandle>>;
  message(params: MessageCoAgentParams): Promise<CoAgentResult<MessageDelivery>>;
  wait(
    backendId: string,
    opts: { timeoutMs: number; signal: AbortSignal },
  ): Promise<CoAgentResult<WaitSnapshot>>;
  close(
    backendId: string,
    opts: { readContent?: boolean; inboxKey?: string },
  ): Promise<CoAgentResult<CloseCoAgentResult>>;
  interrupt(backendId: string): Promise<CoAgentResult<void>>;
  getTerminal(backendId: string): Promise<CoAgentResult<TerminalInfo>>;
  list(): Promise<CoAgentResult<TerminalInfo[]>>;
  ensureInbox(key: string): Promise<void>;
  receive(key: string): Promise<InboxMessage[]>;
  ack(key: string, ids: string[]): Promise<void>;
}
```

Module-level initialisation happens once per runner process:

```ts
let initialised = false;
function ensureClient(): CoAgentClient {
  if (!initialised) {
    initCoAgentApi(); // pi-co-agent config: files + PI_CO_AGENT_* env
    initialised = true;
  }
  return defaultClient();
}
```

Do not call `initCoAgentApi()` per node; it resets the backend.

### Run loop

```text
runCoAgentNode(node, context, runId, nodeId, attemptId, signal, publishUpdate):
  1. orchestratorKey = `pi-workflows-run-${sanitize(runId)}`
     ensureInbox(orchestratorKey)
  2. existing = store.findCoAgentAttempt(runId, nodeId)
     if existing:
        terminal = getTerminal(existing.backend_id)
        live/finished → adopt; drain inbox for a report
        not found → recovery policy decides retry or blocker
  3. if no adopted worker:
        name = coAgentSpawnName(runId, nodeId, attemptId)
        store.beginCoAgentLaunch({ name, orchestratorKey })
        result = client.spawn({
          name,                       // no `co-agent-` prefix; the backend adds it once
          prompt,
          skills: node.skills ?? [],
          directory: node.projectCwd,
          allowedTools: effectiveTools(node),
          model: node.model,
          thinking: node.thinking,
          extensions: [workflowStatusBridgePath()],
          noDefaultExtensions: true,
          reportToolNames: ["workflow_status"],
          parentKey: orchestratorKey,
          piBinary: resolvePiBinary(),
          env: {
            PI_CO_AGENT_STATE_DIR: await resolveCoAgentStateRoot(),
            PI_CO_AGENT_BACKEND: getResolvedCoAgentConfig().backend,
          },
          backendOptions: node.backendOptions,
        })
        store.completeCoAgentLaunch(result)
  4. loop until report, abort, or unrecoverable error:
        messages = client.receive(orchestratorKey)
        for each message from this child:
           parse report
           if progress → publishUpdate(...); ack after commit
           if final → persist result; ack after result commit; return
        snapshot = client.wait(backendId, { timeoutMs: 30_000, signal })
        if signal.aborted → cancel path
        if snapshot.timedOut → continue
        if snapshot.aborted → cancel path
        if no report and snapshot.agentStatus is idle/done:
           if reminders < 2 and terminal is live:
              client.message({ backendId, type: 'steer', prompt: MISSING_REPORT_REMINDER })
              reminders += 1
              persist `co_agent_report_reminder` event
              continue
           fail with a clear blocker ("worker stopped without a final report")
        if terminal finished/killed and no report:
           fail with the terminal state
  5. cancellation path:
        client.interrupt(backendId)          // stop current turn
        if policy allows close → client.close(backendId)
        store.closeCoAgentAttempt(...)
```

Wait slice: 30 seconds is long enough to avoid a subprocess storm and short enough that a report is
noticed promptly when the child keeps working. The engine's existing `runNodeWithTimeout` enforces
the node deadline through `signal`; do not add a second deadline inside the runtime.

### Missing-report reminders

This is the co-agent analogue of the required bounded missing-submission behaviour:

- Only while the worker is live and idle.
- Maximum two reminders, one per idle observation, recorded as events.
- The reminder names the exact tool and the expected final state.
- No reminder while a turn is active.
- No reminder after cancellation, pause, or an accepted report.
- Exhaustion produces a clear failure message, not a silent wait.

### Cancellation and retention

| Event                                       | Action                                                                       |
| ------------------------------------------- | ---------------------------------------------------------------------------- |
| Node timeout / run cancel / engine shutdown | `interrupt`, then `close` after a short grace unless retention says `always` |
| `completed`                                 | Apply `workerRetention`                                                      |
| `failed` / `aborted`                        | Apply `workerRetention`                                                      |
| `cancelled`                                 | Apply `workerRetention`; never leave a half-killed worker                    |

Retention semantics:

- `never`: close on every terminal outcome.
- `always`: never auto-close; the terminal remains for inspection.
- `on-success`: keep only after `completed`.
- `on-failure`: keep only after `failed`/`aborted`/`timed_out`/`cancelled`.

`close` uses the `pi-co-agent` API, not a backend command. `read` is only for explicit debugging and
is never the result path.

### Reconciliation rules

- Never kill a running worker just because a new runner started.
- Adopt a single matching live worker and continue waiting.
- Adopt a finished worker only to drain a report that arrived before it exited.
- If multiple candidates match the stored name or hash prefix, mark `ambiguous` and fail unless
  `recovery: 'idempotent'` allows one clean retry.
- If no candidate exists and the row is `launching`, retry only when the recovery policy allows it.
- A manual recovery failure is a blocker with the run, node, attempt, stored terminal name, and last
  observed state.

## Implementation phases

### Phase 0 — Reproduce and pin the current defects

- Add failing tests for: double `co-agent-` prefix, status env never reaching the child, concurrent
  co-agents overwriting the pointer file, cancellation leaving a worker alive, and the
  `co-agent-minimal` empty `skillPath`.
- Record the results in this plan or the PR description.
- Do not build on the current `waitForCompletion`/`reconcileAttempt` shape.

### Phase 1 — pi-co-agent external participants and transport hardening

- Add `parentKey`, `piBinary`, and `env` to spawn.
- Add `ensureCoAgentInbox`, `receiveCoAgentMessages`, `ackCoAgentMessages`, `sendCoAgentMessage`, and
  `messageCoAgentParent`.
- Add `parentKey` to `AgentMeta` and use it in the child reply tool.
- Add `signal` to `waitForCoAgent` and `WaitSnapshot.aborted`.
- Merge configured `backendOptions`.
- Add tests for all of the above, including a non-terminal parent and a fake executor.
- Update `pi-co-agent` README/API/BACKENDS and CHANGELOG.

### Phase 2 — Replace the workflow adapter

- Add `src/workflows/co-agent/` and `src/extension/co-agent-bridge.ts`.
- Change `engine.ts` to call `runCoAgentNode` in a static import; remove the dynamic
  `../herdr/co-agent-adapter.js` import.
- Delete `src/herdr/co-agent-adapter.ts`, `src/herdr/co-agent-bridge.ts`, and the re-export file
  `src/workflows/co-agent-backend.ts`.
- Remove `src/herdr/co-agent-adapter.ts` and `src/herdr/co-agent-bridge.ts` from the
  `slophammer.yml` `src/workflows` allowlist. `src/workflows` may import `@hacooke/pi-co-agent`
  directly; it must not import `src/herdr`.
- Delete the status-file pointer, wrapper, and `coAgentStatusFilePath` code.

### Phase 3 — Durable identity, recovery, cancellation

- Add the `co_agent_attempts` table and store methods.
- Add `co_agent_launch_requested`, `co_agent_launched`, `co_agent_report`,
  `co_agent_report_reminder`, `co_agent_ambiguous`, and `co_agent_closed` events.
- Expose the co-agent store calls through the workflow runner protocol before HCO-74 can execute
  them end to end (HCO-79).
- Implement adopt-first reconciliation and manual/idempotent recovery.
- Wire the node `signal` into interrupt/close.
- Implement bounded missing-report reminders.
- Add tests for resume, adoption, ambiguous launch, cancellation, timeout, and reminder exhaustion.

### Phase 4 — Node contract and built-in

- Replace `skillPath` with `skills`, `resultSchema` with `validate`, add `onMissingReport` and
  `maxReportReminders`, keep `recovery` for adoption policy, and make `coAgent()` validate.
- Make `allowedTools` default safe and union the comms tools.
- Fix `co-agent-minimal` and add a second built-in example with a validator and a failure branch.
- Add progress projection: role, terminal name, state, and latest report in the viewer/status detail.

### Phase 5 — Verification

- `npm run check`
- `npm run test:e2e`
- `npx slophammer-ts@latest dry .`
- `npx slophammer-ts@latest check . --only ts.dependency-boundaries-required`
- One real-model live E2E with an authenticated low-cost model (for example
  `openai/gpt-5.6-luna` or `openrouter/deepseek/deepseek-v4-flash`) and a real `pi-co-agent`
  backend. Verify spawn, progress, completion, failure, missing-report reminder, cancellation, and
  resume.

### Phase 6 — Documentation reconciliation

- Add `docs/CO_AGENT.md` as the current behaviour reference.
- Rewrite `docs/WORKFLOWS.md#co-agent` and link to it.
- Delete or archive the superseded documents listed in the audit above.
- Update `pi-co-agent` docs and `COMPARISON.md`.
- Update `.agents/MARKET_RESEARCH.md` once the implementation is real.

## Test matrix

| Case                                                 | Expected                                                                |
| ---------------------------------------------------- | ----------------------------------------------------------------------- |
| Spawn with no skill                                  | Child starts; no `--skill` flag                                         |
| Spawn with one/many skills                           | Each is passed as `--skill`                                             |
| Default tools                                        | `read,write,edit,bash` plus comms tools                                 |
| Explicit tools                                       | Exactly the union of explicit tools and comms tools                     |
| Child reports `working`                              | One `progress` update with `running`; no node completion                |
| Child reports `completed` with data                  | Validator runs; node output has schema/state/message/data; report acked |
| Child reports `failed`                               | Node failure with the message; no retry unless policy allows            |
| Child reports `blocked`                              | `blocked` progress; workflow keeps waiting                              |
| Child exits without report                           | Two bounded reminders if live; then clear failure                       |
| Child silent until timeout                           | Engine timeout; worker interrupted/closed                               |
| Run cancelled mid-wait                               | `waitForCoAgent` abort resolves promptly; worker cleaned up             |
| Engine restarts with live worker                     | Adopt, do not respawn or kill                                           |
| Engine restarts with finished worker + report        | Adopt and drain the report                                              |
| Engine restarts with no worker                       | Retry only if `recovery: 'idempotent'`; otherwise blocker               |
| Two matching workers                                 | `ambiguous`; no blind kill                                              |
| Retention `never`/`always`/`on-success`/`on-failure` | Correct close/no-close decision                                         |
| Parent is not a terminal                             | Orchestrator inbox receives the report                                  |
| Child reports before spawn record is visible         | Bounded record lookup retry; no lost report                             |
| Concurrent runs                                      | Each run's orchestrator key is isolated; no cross-talk                  |
| Backend config change                                | No code change; selected by pi-co-agent config                          |
| Workflows dependency check                           | No `src/herdr` or Pi import from `src/workflows`                        |

## Risks and decisions

| Risk                                           | Mitigation                                                                                                    |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `pi-co-agent` additions expand a small package | Keep them generic (participant, inbox send/receive, signal, spawn env) and backend-neutral                    |
| Child reports before spawn record exists       | Bounded lookup retry; parent writes the record immediately after spawn                                        |
| Custom `stateDir` not visible to the child     | Forward `PI_CO_AGENT_STATE_DIR` via `SpawnCoAgentParams.env`                                                  |
| Non-herdr backend has no self terminal id      | Require the backend to implement `getSelfTerminalId`; otherwise the child cannot route replies; fail clearly  |
| Remote worker has no shared inbox              | MVP rejects remote workers with a clear launch error                                                          |
| Report lost between drain and commit           | Ack only after commit; leases redeliver after `leaseTtlMs`                                                    |
| Old SQLite state lacks the new table           | Alpha policy: fail with a clear reset instruction; do not silently reinterpret                                |
| Two runners race to adopt                      | The existing run claim/generation fences the loser; co-agent row updates go through claim-checked transitions |
| `workflow_status` duplicate registration       | Keep it only in the child bridge; remove the origin-session registration                                      |

Open questions to settle during Phase 1:

1. Should `sendCoAgentMessage` carry an optional structured `data` field, or is a JSON body enough?
   Recommendation: JSON body for now; add `data` only if a non-workflow consumer needs it.
2. Should the orchestrator inbox be per run or per node attempt? Recommendation: per run, with
   `taskId` carrying the child key. It is one inbox per run, bounded by the run lifetime.
3. Should the child bridge be a separate extension file or a subpath export of pi-workflows?
   Recommendation: a separate extension entry so `--no-extensions -e <path>` remains stable.
4. Should `recovery: 'idempotent'` retry the same attempt or create a new attempt? Recommendation:
   new attempt, after closing the old row as `ambiguous`.

## Acceptance criteria

- No `hc`, `herdr`, or other backend command appears in `src/workflows` or in the co-agent runtime.
- `src/workflows` has no import of `src/herdr`; the slophammer exception is removed.
- The backend is selected entirely through `pi-co-agent` config.
- A child with a non-terminal parent can report to the parent's durable inbox.
- Completion is never inferred from terminal text or from a bare idle state.
- A missing final report gets at most two reminders and then a clear failure.
- Node timeout, run cancellation, and engine shutdown stop or adopt the worker according to policy.
- A runner restart adopts a live or finished worker instead of spawning a duplicate or killing it.
- `co-agent-minimal` starts, completes, and fails with a clear message when the worker cannot.
- `npm run check`, `npm run test:e2e`, slophammer, and the real-model live E2E pass.
- Exactly one current document describes the co-agent node; superseded plans are archived or deleted.

## File-level change map

| Path                                        | Change                                                                    |
| ------------------------------------------- | ------------------------------------------------------------------------- |
| `src/workflows/co-agent/*`                  | New runtime, naming, report contract, client wrapper                      |
| `src/extension/co-agent-bridge.ts`          | New child extension; `workflow_status` over pi-co-agent inbox             |
| `src/workflows/engine.ts`                   | Replace inline co-agent case with `runCoAgentNode`                        |
| `src/workflows/types.ts`                    | New node contract and comments                                            |
| `src/workflows/schema.ts`                   | Validate the new node contract; call from `coAgent()`                     |
| `src/workflows/definition.ts`               | `coAgent()` validates                                                     |
| `src/state/schema.ts`                       | `co_agent_attempts` table                                                 |
| `src/workflows/store.ts`                    | Attempt row methods and co-agent transitions                              |
| `src/builtins/co-agent-minimal.workflow.ts` | New fields; no empty skill                                                |
| `src/extension/index.ts`                    | Remove the origin-session `workflow_status` tool                          |
| `src/herdr/co-agent-adapter.ts`             | Delete                                                                    |
| `src/herdr/co-agent-bridge.ts`              | Delete                                                                    |
| `src/workflows/co-agent-backend.ts`         | Delete                                                                    |
| `slophammer.yml`                            | Remove the co-agent herdr exception                                       |
| `package.json`                              | Runtime dependency on `@hacooke/pi-co-agent`; remove duplicate peer entry |
| `test/herdr-co-agent-adapter.test.ts`       | Delete/replace with naming/runtime tests                                  |
| `test/herdr-co-agent-status.test.ts`        | Delete/replace with report and inbox tests                                |
| `test/herdr-pi-spike.test.ts`               | Delete; the spike is historical                                           |
| `docs/CO_AGENT.md`                          | New current reference                                                     |
| `docs/WORKFLOWS.md`                         | Rewrite the `co-agent` section                                            |
| `.agents/ARCHITECTURE_PLAN.md`              | Archive/delete                                                            |
| `.agents/PI_CO_AGENT_EXTRACTION_PLAN.md`    | Archive/delete                                                            |
| `PROJECT_PLAN.md`                           | Archive/delete                                                            |
