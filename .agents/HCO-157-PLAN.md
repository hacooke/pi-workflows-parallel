# HCO-157 — let a built-in workflow run pin its workers' model

Status: implemented. Worktree branch `hco-157-worker-model`, base `main@4fe5c89`; the coordination constraint
below was released when HCO-156 merged.

## Defect

`build` has no way to say which model its co-agent workers run on. A worker with no node-level
`model` resolves its own default, which in a child process falls back to the first entry of
`settings.enabledModels` — in practice a free-tier probe model. Run
`20261212T193213775Z-build-93bbd7b0` died in `plan` on
`429 free-models-on-day-high-balance` after the operator had set a working profile default, because
`startupModel` is applied by a default extension that workers never load.

## Required change

1. **Run input field.** `build` input accepts `model?: string` (`"<provider>/<model-id>"`), validated
   with the existing text rules and a documented shape check. Ship it in the packaged build skill's
   field list with its default (omit = let each worker resolve its own default, as today).
2. **Applied to every worker node.** When the input carries `model`, every co-agent node in `build`
   uses it (`plan`, `implement`, `verify`, `review`). Nodes keep no hardcoded model. A helper resolves
   once from the input so the four nodes cannot drift.
3. **Recorded in the result.** The durable accepted/unaccepted/stopped/blocked reports name the
   worker model actually requested for the run (`workerModel: string | null`), so a reader can tell
   which model produced the evidence. Null means "each worker resolved its own default".
4. **Fail fast, do not guess.** An empty or malformed `model` is rejected at start with a message
   naming the expected `provider/model` shape.
5. **Docs.** `docs/WORKFLOWS.md` (build input table + result shape) and `skills/build/SKILL.md`
   (field list + one start example) state the field, its default, and the consequence of omitting it.
   `README.md` mention if it lists build fields.
6. **No behaviour change when omitted:** the resolved worker model list and every existing test stay
   identical for runs that do not pass `model`.

## Coordination constraint (HCO-156 is running in another worktree)

Do not touch files owned by HCO-156's extension work: `src/workflows/co-agent/**`,
`src/workflows/composition.ts`, `src/workflows/graph.ts`, `src/workflows/schema.ts`,
`src/workflows/store.ts`, `src/workflows/types.ts`, `docs/CO_AGENT.md`,
`skills/workflow-author/SKILL.md`, `test/co-agent-*.test.ts`. Keep `docs/WORKFLOWS.md` edits inside
the build sections only, so the merge conflict surface stays small.

## Tests

`test/builtin-build.test.ts`:

- input accepts `model` and rejects `""`, `"nonsense"`, and a value with whitespace;
- every worker node's resolved `model` equals the input value when supplied, and stays `undefined`
  when omitted;
- the durable result carries `workerModel` (supplied and null cases) for at least the accepted and
  unaccepted shapes;
- an existing scenario run with `model` set still settles and reports the same steps (proves the field
  does not change routing).

## Validation

`npx vitest run test/builtin-build.test.ts`, `npm run typecheck`, `npm run build`, `npx oxfmt --check`,
`npx oxlint --deny-warnings src test examples`, and
`npx slophammer-ts@latest check . --only ts.dependency-boundaries-required`.

## Implementation record

Two commits: `feat(co-agent): resolve a node's worker model per attempt` and
`feat(build): pin every worker of a run to one model`.

- `src/workflows/co-agent/model.ts` owns the one `provider/model` rule as a
  pattern, the shape text, `coAgentModelViolation`, and
  `assertUsableCoAgentModel`. `src/builtins/build-contract.ts` reuses the same
  rule for the input and report parsers instead of duplicating the pattern, and
  keeps the `pi-workflows.build-report.v1` identifier and its field set.
- `CoAgentNodeDefinition.model` accepts a string or a resolver returning
  `string | undefined`. `assertValidCoAgentNode` validates only a static string;
  `composition.ts` projects a resolver like `projectCwd`; `store.ts` records
  `modelDynamic: true` instead of a run-input-derived value; the runtime resolves
  once per attempt before the launch intent and re-validates the result.
- `build` passes one `workerModel` resolver to `plan`, `implement`, `verify`, and
  `review`, and every durable report records the same value as
  `workerModel` (`null` when the run requested none).
- Deviation from the plan's test list: the per-spawn assertion records
  `params.model` in the scenario transport (`test/co-agent-helpers.ts`) rather
  than a private `actionFor` hook, so the whole interactive suite can assert the
  model each worker started on. Added runtime coverage for a resolver returning
  `undefined`, a resolver returning an invalid value (no launch row, no spawn),
  the static path, and the snapshot's static value plus dynamic flag.
