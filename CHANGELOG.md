# Changelog

## [0.3.0]

> **Breaking: durable state reset required.** 0.3.0 changes the `state.sqlite` schema (session
> segments carry a `kind`, and session entries/events carry an owner envelope). An existing
> `state.sqlite` from 0.2.0 or earlier is incompatible: the workflow server refuses it with the
> standard reset instruction and leaves it untouched — there is no silent migration, and old state
> is never reinterpreted or deleted. Before upgrading: back up `state.sqlite` together with its
> `-wal` and `-shm` files (for example into `~/.pi/agent/workflows/backups/`), move the three files
> aside, then start Pi Workflows to create a fresh database. Previous runs remain readable only in
> that backup.

### Added

- Built-in `ui-build` workflow: the same scoped plan → implement → verify → review run as `build`,
  plus a designer node that writes a self-contained, CSP-locked HTML design-plan artifact under a
  validated artifact root (never inside the project, never committed), a protected design review
  gate with design-language inference/options/`assumed` mode, and a UX reviewer after the regular
  reviewer. `contractId: pi-workflows.ui-build.v1`, report schema
  `pi-workflows.ui-build-report.v1`, commit trailer `Pi-UI-Build-Run: <runId>`, skill
  `skills/ui-build`.
- `build` (and `ui-build`) run inputs `model` — one exact `provider/model` pinned on every worker —
  and `extensions` — extra Pi extension paths for the workers, added after the bridge and the
  server allowlist — both recorded in the durable result (`workerModel`, `workerExtensions`).
- Co-agent nodes accept `extensions` (validated like `skills`, directories need an extension entry
  point, duplicates collapse by physical path) and a per-attempt `model` resolver; an
  environment-level worker extension allowlist, `PI_WORKFLOWS_CO_AGENT_EXTENSIONS`.
- Explicit recovery intent: `workflow` tool `start` accepts `recovery: true` and `/workflow` accepts
  `--recovery`; only an explicit intent for the open terminal handoff of the same workflow chain
  consumes that handoff. An ordinary start is always an independent root run.
- Session turn attribution: segments carry a kind (`origin`, `child`, `postWorkflow`) and recorded
  entries/events carry an owner (`step`, `postWorkflow`, `operator`); the post-workflow turn records
  into its own segment and no longer appears in the run's execution conversation; per-segment
  summaries are exposed on the run view.
- `build` `approvalMode` (`human` default, `none` unattended) with an `unaccepted` result that
  carries an approving review as evidence, `accepted: false`, `acceptedBy: null`, and never commits;
  the protected plan and acceptance gates remain protected.
- Authoring lint warning `coAgentReportReadWithoutData` for a co-agent report read without `.data`,
  plus documentation of the co-agent node output envelope; the shipped authoring template fixed.
- `ui-build` artifact retention: design artifacts under the state tree are removed with run prune.

### Changed

- Terminal-run cleanup: a run that reaches a terminal status closes every co-agent worker it owns,
  regardless of node `workerRetention`; retention now applies only while the run is active, and a
  worker that cannot be proven closed keeps its attempt row open with a reason instead of being
  reported closed.
- Recovery is explicit rather than inferred; the terminal handoff prompt names `recovery: true` /
  `--recovery`, states the chain rule and launch limit, and cancelled prompts no longer encourage
  continuation. Agent-facing docs, tool descriptions, completions, and error wording were audited
  to match the runtime.
- The Rust `piw` viewer reads the owner envelope on session events instead of the removed flat
  `nodeId`/`attemptId` fields.
- Ordinary tools stay usable when the workflow server connection drops; only an owned workflow turn
  is fenced.

### Fixed

- Co-agent bridge refuses a `completed` report that omits `data` (naming the required fields) and
  refuses obvious placeholder terminal messages and a `failed` report whose `data` satisfies the
  result schema, before sending anything to the parent.
- A build run's `unaccepted`/blocked report no longer claims work was accepted in unattended mode.
- `build` tester verifies honestly when the repository has no test tooling, and a passing report
  carrying a non-zero exit stays refused.
- `ui-build` artifact validation accepts standard inert `<meta charset>`/`<meta name="viewport">`
  and CSS `scroll-behavior` while still refusing meta refresh, other `http-equiv`/`name`/`property`
  metas, URLs in meta content, and CSS binding properties (`behavior`, `-ms-behavior`,
  `-moz-binding`, including `*behavior`/`_behavior` hacks).
- A second independent workflow start in the same session is no longer refused as a repeated
  recovery launch, and an unrelated open terminal turn is no longer consumed by a normal start.

## [0.2.0]

### Added

- Built-in `build` workflow: plan, optional human plan gate, implement, verify/repair,
  review/repair, protected acceptance gate, and optional local-only commit.
- `workflow` tool `validate` action and `pi-workflows workflow validate` CLI, with structured
  authoring diagnostics and no run/database/server side effects.
- `workflow-author` skill, validated authoring template, and lint collection over the existing
  authoring diagnostics.
- Operator co-agent `adopt` and `retry` recovery commands with exact-attempt targeting, identity
  proof, stale-proof checks, receipts, and structured events.
- Deterministic child Pi session identity per co-agent attempt, persisted on the durable attempt and
  reported through the child bridge and operator CLI.
- Dynamic co-agent `projectCwd` resolvers, validated before the launch intent is recorded.
- Co-agent report contracts with typed schemas, examples, prompt guidance, child-tool enforcement,
  engine defense, and replay checks.
- Built-in multi-run E2E coverage for several workflows in one Pi session.

### Changed

- **Breaking:** every co-agent node must declare `reportSchema` or explicitly opt into a
  message-only report with `reportData: "none"` / `reportSchema: null`. `validate` is not allowed
  on a message-only node.
- **Breaking:** co-agent `skills` are validated filesystem paths relative to the resolved
  `projectCwd`, never bare skill names. The target must exist and contain `SKILL.md` or be a
  Markdown skill file.
- `co-agent.role` is optional and display-only; it falls back to the node id and is never inserted
  into the worker prompt.
- `co-agent-minimal` is message-only and no longer accepts report data. Its separate skill was
  removed; the built-in workflow remains available.
- `@hacooke/pi-co-agent` dependency updated to `0.3.0`.
- `piw` no longer requires an exact package-version match with the workflow server; protocol
  compatibility is checked independently.

### Fixed

- Oversized Pi tool-call IDs were passed into bounded protocol fields, which could close the
  workflow-server connection and leave the user with a generic connection error.
- Packaged installs could fail while loading builtins or running workflows because host-only Pi
  packages were imported eagerly in the catalog, resolver, or runner child.
- The workflow runner pulled `typebox` through the RPC bridge even when no agent step was used.
- Detached workflow-server stderr was discarded on start; close reasons now reach a rotating
  `server/server.log`.
- The build workflow could commit pre-staged unrelated files; commit staging now requires exactly
  the reported file set and checks authority, acceptance, HEAD, and branch preconditions.
- Build repair bounds counted node visits instead of failed verify/review rounds; plan replans are
  bounded and exhaustion produces a structured `plan-blocked` report.

## [0.1.1]

### Fixed

- Bounded durable tool-call ids in the extension and validated outbound protocol ids locally.
- Detached server logs now preserve close reasons instead of discarding stderr.
- Managed npm installs no longer fail while loading the builtin catalog without Pi host packages.
- Added the first real-Pi multi-run E2E and the published `@hacooke/pi-co-agent` dependency.

## [0.1.0]

### Added

- First public `@hacooke/pi-workflows-parallel` release of the pi-workflows fork.
- Co-agent workflow nodes using the `@hacooke/pi-co-agent` runtime.
- Concurrent interactive workflow runs in one Pi session, with run-scoped selection, pause,
  resume, cancel, status, follow-ups, and cross-run message arbitration.
- Co-agent operator list/close commands and durable attempt state.
