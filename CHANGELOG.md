# Changelog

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
