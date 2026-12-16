# Development guide

This document covers the standards for working on pi-workflows itself. For
authoring workflows, see [WORKFLOWS.md](WORKFLOWS.md).

The viewer follows the [incremental and virtualized viewer plan](plans/2026-08-28-piw-incremental-viewer-plan.md). Durable writers create revisioned target patches. Rust reads small run-list rows, bounded replay pages, and one shared watched-run projection. Rust and TypeScript share graph fixtures and the same retained scene contract.

## Layout and boundaries

```
src/workflows/   finite graph engine: definitions, execution, SQLite stores, loader
src/builtins/    default workflows shipped at lowest discovery precedence
src/resource-managers/ durable resources, queue, reconciliation, effects, child runs
src/server/      global server, local protocols, resolvers, and runner supervision
src/extension/   thin Pi client: commands, workflow tool, and origin-session bridge
src/viewer/      standalone read-only views over runs and managed resources
tui/             Rust piw viewer, bounded SQLite projection, and replay server
```

The dependency direction is enforced by `slophammer.yml`. `src/workflows`
imports nothing outside itself and never imports Pi. Durable updates,
progress validation, estimation, and text formatting stay in this layer so the
engine, extension, servers, and viewers share one contract. `src/builtins` contains
package-owned definitions and imports only the public workflow engine.
`src/resource-managers` may import the public workflow engine for child-run
scheduling. `src/server` may import resource manager stores and workflow stores,
but the server event loop never loads workflow or resource manager definitions.
Resolver and runner child entry points load those definitions. The extension uses static
built-in metadata and never imports the workflow engine. The extension and
viewer never import each other. The viewer reads SQLite state in read-only mode,
so it works from any process.

Within `src/render`, `graph.ts` computes a pure layered layout (ported from
the acpx replay viewer: labelled switch expansion, DFS back-edge detection,
longest-path layering, barycenter ordering, virtual pass-through cells for
long edges), `canvas.ts` is a character grid that merges box-drawing
characters by connectivity, and `graph-render.ts` turns a SQLite run state plus a
replay position into the drawn graph in one of two node styles: `box`
(bordered nodes) or `line` (single-line nodes). `render.ts` in `src/viewer`
composes the full detail view (header, graph, step timeline, step inspector)
and stays pure so tests can assert on rendered lines.

The TypeScript and Rust viewers both show progress tracks, sample counts,
confidence, update time, and ETA from SQLite data. The Rust viewer also keeps
graph layout and plain rendering in parity with `src/render`, then applies
ratatui-only presentation through semantic canvas
roles and `tui/src/theme`. Catppuccin is the default. Theme colors must be
chosen in the theme layer rather than directly in UI components. Graph node
surfaces are intentional styled spaces, so changing the sparse canvas must
preserve those spaces as well as box connectivity. Text or geometry changes
still belong in both renderers and require regenerated fixtures.

The renderer is built so that overlaps cannot corrupt the drawing: every
back edge owns exclusive lane rows and an exclusive gutter column, multiple
edges leaving one node fan out over separate exit columns, and labels are
drawn last through `textOverRun`/`textIfEmpty`, which refuse to overwrite
anything but a plain horizontal run or empty cells. `test/helpers/graph-verify.ts`
enforces this structurally: it re-parses the rendered characters, checks
every node box is unbroken, and traces every declared edge through the
actual box-drawing characters from source box to target arrow.
`test/graph-verify.test.ts` runs that verifier over 60 seeded random
workflow shapes at every replay position; if a rendering change breaks a
line, misplaces an arrow, or lets a label damage an edge, those tests fail
with the offending drawing in the assertion message.

Inside the engine, the model-facing seam is the `AgentStepExecutor` interface.
The production workflow runner uses an interaction executor for origin-session
work and `RpcStepExecutor` for headless resource manager work. The runner
receives a `ServerBackedWorkflowStore`; it cannot open a writable production
store.

The Pi extension uses documented session lifecycle, message, tool, and session
manager APIs. It writes no Pi session file. It saves server mutations through the
local protocol and uses the public session branch only to adopt the exact
visible entry for a durable interaction request. Tests can still use scripted
executors through the Pi-agnostic engine API.

Pi supplies `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent`,
`@earendil-works/pi-tui`, and `typebox` only to the extension it loads in
process, so they stay `peerDependencies`. A managed npm or git install
suppresses peer installation, and the resolver and runner children are plain
Node processes without that mapping. Every module reachable from
`src/builtins/catalog.ts` therefore loads in an installed package with none of
those packages present: a builtin that needs one imports it lazily at the action
that uses it, never at module scope. `test/builtin-catalog-managed-install.test.ts`
loads the built catalog and resolves a builtin with all host packages denied.

`src/viewer/session-reducer.ts` and `tui/src/session.rs` implement the same
sequence-ordered fold. Shared fixtures in `fixtures/session-events/` pin their
output. Seeking uses viewer-only checkpoints every 256 events and an in-memory
timestamp index. Neither cache is persisted.

## Toolchain

Node 22+, ESM, TypeScript strict (including `exactOptionalPropertyTypes`).
Formatting is oxfmt, linting is oxlint with warnings denied, tests are vitest
with istanbul coverage. The single gate is:

```bash
npm run check   # format:check + lint + typecheck + build + test:coverage
```

Coverage thresholds are 85% lines/functions/branches/statements, configured
in `vitest.config.ts`. The istanbul provider is deliberate. Workflow files are
loaded through jiti at runtime, and the v8 provider mismapped those modules;
istanbul instruments through the vitest transform pipeline only.

The suite creates one temporary root per run and deletes it at the end. Some
tests start a workflow server in a temporary home, and a server that outlives
its test holds about 80 MB for the life of the machine. The harness therefore
reads `server/server.lock.json` under the run root, stops every recorded
process whose start identity still matches, and then removes the root. A
killed run can still leave a server behind, so check `ps` after an interrupted
run.

Slophammer runs in CI (coverage, complexity max 8, DRY max 0 findings,
dependency boundaries). Run it locally with:

```bash
npx slophammer-ts@latest dry .
npx slophammer-ts@latest check . --only ts.dependency-boundaries-required
```

## Viewer performance checks

Create a synthetic growing database and run the release benchmark:

```bash
mkdir -m 700 /tmp/piw-viewer-benchmark
npx tsx scripts/generate-viewer-benchmark.ts \
  /tmp/piw-viewer-benchmark/state.sqlite 44 405 211 1105 1200
cargo run --release --manifest-path tui/Cargo.toml \
  --example refresh_benchmark -- \
  /tmp/piw-viewer-benchmark/state.sqlite 1000
```

The generator prints only row counts and database size. The benchmark prints run count, query and load counts, payload rows, raw tick times, and peak RSS. It does not print run IDs or payload text.

The deterministic gate is zero payload reads after the first bounded selected window during unchanged idle checks. The measured gates are p99 main-thread checks below 16 ms and peak RSS below 185 MB on a database close to the registered 97 MB fixture. Run the benchmark several times and report the median, range, p99, maximum, and peak memory. Do not select extra complexity from one best run.

## End-to-end tests

```bash
npm run test:e2e
```

The E2E suite (`test/e2e/`) is non-destructive and fully local. It starts a
mock OpenAI-compatible server (`test/e2e/mock-openai.ts`) whose scripted
"model" answers each step contract with a `workflow` tool call, then spawns
the real pi CLI from `devDependencies` in RPC mode with:

- `PI_CODING_AGENT_DIR` pointed at a temp agent dir containing a `models.json`
  for the mock provider,
- `HOME` pointed at a temporary home containing the canonical workflow database,
- the extension loaded from source with `-e src/extension/index.ts`.

It drives `/workflow` over the RPC protocol and checks the global server,
durable interaction request, origin-session presentation, accepted submission,
runner recovery, final SQLite state, and viewer output. It also restarts the
real Pi process while one request is pending and proves that the same request is
not inserted twice. Nothing outside the temp directories is touched, and no
real model is called.

## Live E2E

Three manual suites drive a real Pi runtime and a real model. Each one needs the built package, so
run `npm run build` first. Each one needs an authenticated exact provider and model ID, never a
default or a fallback. The two co-agent suites also need a configured live terminal backend
(`herdr` by default).

```bash
npm run build
npm run test:e2e:live            # installed package: server, widget, pause/resume, piw
npm run test:e2e:live:co-agent   # co-agent node over the real terminal backend
npm run test:e2e:live:multirun   # several interactive runs in one session
```

`test:e2e:live` keeps its deterministic `--runtime-only` phase and needs `--provider` and `--model`
for the model phase; [WORKFLOWS.md](WORKFLOWS.md) documents its options. The co-agent suite takes an
exact `--model PROVIDER/MODEL` and also `--scenario`, `--list-scenarios`, and `--piw PATH` for the
`child-sessions` scenario. The multirun suite takes the same exact `--model` and is currently
undocumented beyond its `--help`: it asserts that three co-agent runs of one session stay
independent while one is paused, resumed, and another is cancelled.

The `child-sessions` scenario is a manual real-model validation that proves one child conversation
is captured and visible in `piw`, resuming the same child session outside the workflow keeps its
identity, and two children stay isolated. Build both binaries first and pass an authenticated
low-cost exact model:

```bash
npm run build
cargo build --manifest-path tui/Cargo.toml --release
npm run test:e2e:live:co-agent -- --model google/gemini-3.6-flash --shared-pi --scenario child-sessions --piw "$PWD/tui/target/release/piw"
# Substitute another authenticated exact single-slash provider/model id, for example
# openai/gpt-5.6-luna or opencode-go/deepseek-v4.1-flash, and keep --shared-pi when
# that provider's auth lives in the Pi profile instead of the environment.
```

This runs real child terminals through the configured backend, resumes a Pi RPC process with
`--session <file> --session-dir <dir>`, and renders each child conversation with the built `piw`
against a temporary-home server. It is a separate manual validation run, never part of automated
tests, and any step not executed must be reported as unverified.

Every bounded `test:e2e:live` wait prints a `[live-e2e]` line naming the stage and its timeout before waiting.
The bounds are 60 s for the Pi auth check, 30 s for RPC preflight calls, 180 s for post-workflow or
model-idle waits, 60 s for completed session capture, 30 s for abort recovery, 10 s for endpoint
close, 75 s for retained UI clear, and unchanged 10 min bounds for long model-workflow completion and
install/build/pack processes. A stalled stage fails with an error naming the exact stage and its
timeout, and includes bounded Pi stderr/event tails plus the last observed state. Pi auth or
provider error events such as rate limits and missing credit still fail immediately rather than
waiting out a bound. The real-model phase reuses the same governed Pi session after the model-free
workflow and must complete the preserved post-workflow turn and session capture; do not raise a
bound to hide a stall. Real-model live runs remain manual validation, never automated tests, and any
step not executed must be reported as unverified.

Every suite writes only inside one guarded temporary root. A successful run removes that root; a
failure preserves it for diagnosis, and `--keep` preserves it after a pass.

## Adding a built-in workflow

Registering a built-in workflow touches these places in one change:

1. `src/builtins/<id>.workflow.ts` — the definition.
2. `src/builtins/catalog.ts` — the catalog entry with its revision, and `discoverable: false` when it
   must be started only by the exact `builtin:` ref.
3. `src/builtins/metadata.ts` — the static id and revision the extension reads. Nothing pins this
   table to the catalog, so keep both in step by hand.
4. `src/builtins/index.ts` — the public export.
5. `skills/<id>/SKILL.md` — the start skill, following the built-in workflow skill style.
6. `README.md` — the built-in list, and the `test/` list tests that assert discovery and revision.

## Publishing

The npm package is `@hacooke/pi-workflows-parallel`. The crates.io package is
`pi-workflows`, and it installs the `piw` executable. Keep both package versions
in sync so one GitHub Release can publish both artifacts.

Trusted publishing uses separate GitHub environments and workflows. Neither
workflow stores a long-lived registry token:

- npm: repository `hacooke/pi-workflows-parallel`, workflow
  `.github/workflows/publish.yml`, environment `npm`;
- crates.io: repository owner `osolmaz`, repository `pi-workflows`, workflow
  `publish-crate.yml`, environment `crates-io`.

For later versions:

1. Update `version` in `package.json`, `package-lock.json`, `tui/Cargo.toml`,
   `tui/Cargo.lock`, and `herdr-plugin.toml`, then merge that change into the
   default branch.
2. Publish a GitHub Release whose tag is `v<version>`, such as `v0.2.0`.
3. Wait for the **Publish npm package** and **Publish crates.io package**
   workflows to finish.
4. Verify the version on both npm and crates.io.

Both workflows reject mismatched tags, commits outside the default branch, and
versions already present in their registry. They run their package checks
before publishing.

## Conventions

- Conventional Commits for commit messages and PR titles.
- Persisted JSON uses camelCase keys and current `schema` identifiers; see
  [SQLITE_STATE.md](SQLITE_STATE.md). During alpha, a breaking shape changes the current contract in place and uses the clear reset failure. Do not add a compatibility path or `v2` only to preserve old alpha state.
- Every exported API of the engine (`src/workflows/index.ts`) is covered by
  unit tests; new node types or edge semantics need tests in `test/` and a
  section in [WORKFLOWS.md](WORKFLOWS.md).
