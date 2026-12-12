# HCO-157 state — worker model pin for the built-in `build` workflow

Status: **implemented** on `hco-157-worker-model` (base `main@4fe5c89`), after
HCO-156 merged worker extension support. The temporary split recorded here is
gone: the node-level `model` resolver landed in the same branch as the build
field, so the docs and the durable `workerModel` describe behaviour that exists.

## What landed

- **One rule.** `src/workflows/co-agent/model.ts` owns
  `CO_AGENT_MODEL_PATTERN` (`^[^\s/]+/[^\s/]+$`, exactly one separator, no
  whitespace), `CO_AGENT_MODEL_SHAPE`, `coAgentModelViolation`, and
  `assertUsableCoAgentModel`. `build-contract.ts` reuses the rule for
  `parseBuildWorkerModel`/`parseReportWorkerModel`, so the value a run accepts,
  the value a worker spawns on, and `workerModel` cannot disagree.
- **Node resolver.** `CoAgentNodeDefinition.model` is
  `string | ((context: WorkflowNodeContext) => MaybePromise<string | undefined>)`.
  `assertValidCoAgentNode` validates only a static string; `composition.ts`
  projects a resolver like `projectCwd`; `store.ts` records the static value or
  `modelDynamic: true`, never a run-input-derived value.
- **Runtime.** `spawnParams` receives an already-resolved `model` from
  `resolveWorkerModel`, which runs once per attempt next to `projectCwd` and
  `skills`, before `beginCoAgentLaunch` and before any spawn. A resolved value
  that breaks the rule throws with the node id and the exact value; `undefined`
  passes no `model` at all, so the worker keeps its own default.
- **Build.** One `workerModel(context)` helper feeds the four worker nodes and
  `reportBase`. A pinned run starts `plan`, `implement`, `verify`, and `review`
  on the requested model; an unpinned run passes none and records
  `workerModel: null`.
- **Docs.** `docs/CO_AGENT.md` (field table plus a "Worker model" section),
  `docs/WORKFLOWS.md` (co-agent node section and the build sections),
  `skills/build/SKILL.md`, and `README.md`.

## Tests

`test/co-agent-runtime.test.ts` covers the static path, an unauthored model, a
resolver reading the run input once per attempt, a resolver returning
`undefined`, a resolver returning an invalid value (no `begin`, no spawn, node
id and value named), and a throwing resolver. `test/co-agent-node.test.ts`
covers the include-scope projection and the snapshot's `modelDynamic` flag.
`test/schema.test.ts` covers the static shape rule and resolver acceptance.
`test/builtin-build.test.ts` proves the four nodes share one resolver and that
the interactive runs spawn on the pinned model (`params.model` is recorded by
the scenario transport in `test/co-agent-helpers.ts`).

Regression proof: removing `model: workerModel` from the build nodes fails the
two `build worker model pin` assertions; bypassing `resolveWorkerModel` fails
the three dynamic runtime cases; dropping the `modelDynamic` projection fails
the snapshot case.

## Verification (`hco-157-worker-model`)

```
npx vitest run test/builtin-build.test.ts test/co-agent-runtime.test.ts \
  test/co-agent-extensions.test.ts test/graph.test.ts test/schema.test.ts \
  test/composition.test.ts test/co-agent-node.test.ts   -> 290 passed (7 files)
npm run typecheck                                        -> clean
npm run build                                            -> clean
npx oxfmt --check src test docs skills examples README.md -> correct format
npx oxlint --deny-warnings src test examples              -> no findings
npx slophammer-ts@latest check . --only ts.dependency-boundaries-required -> OK
```
