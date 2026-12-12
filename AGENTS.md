# AGENTS.md

Before finishing any change, run:

```bash
npm run check      # oxfmt check, oxlint, tsc, build, vitest with coverage (85% thresholds)
npm run test:e2e   # non-destructive end-to-end test against the real pi runtime
npx slophammer-ts@latest dry .
npx slophammer-ts@latest check . --only ts.dependency-boundaries-required
```

After the automated checks, run one real-model live E2E with an authenticated low-cost model. Use
an exact provider and model ID. Prefer `gpt-5.6-luna` through `openai` or `openai-codex`, or
`deepseek/deepseek-v4-flash` through `openrouter`, when available. Do not use a more expensive model
when a low-cost model can verify the same path.

### Live E2E suites

Three manual suites exist. All three need `npm run build` first, because each drives the built
package rather than a source extension, and each needs an authenticated exact provider/model ID:

- `npm run test:e2e:live` runs the installed package: server, widget, pause/resume, and `piw`.
- `npm run test:e2e:live:co-agent` runs the co-agent node over the real terminal backend.
- `npm run test:e2e:live:multirun` runs several interactive runs in one session over the real
  terminal backend.

The co-agent and multirun suites also need a configured live terminal backend (`herdr` by default).
See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md#live-e2e).

Repository rules:

- Use Conventional Commits for commit messages and PR titles.
- Respect the dependency boundaries in `slophammer.yml`: `src/workflows` never
  imports pi or the other layers; `src/extension` and `src/viewer` may import
  `src/workflows` and never each other.
- Persisted structured values use camelCase fields and versioned `schema`
  identifiers. Live durable state follows `docs/SQLITE_STATE.md`.
- Automated tests must not write outside temp directories, call real models, or perform destructive
  actions. The required real-model live E2E is a separate manual validation run.
- Do not add arbitrary limits to user-visible output. Add a limit only when a named external
  interface requires it. Document that requirement and keep the complete result available.
- New engine features need unit tests and documentation: either a section in `docs/WORKFLOWS.md`, or a dedicated document linked from it when the feature has its own contract, storage, and failure modes.
- Shared persisted vocabularies live in `src/state` as one exported list, one derived type, and one
  guard function. A test pins every list member to the matching schema `CHECK` constraint, so a
  vocabulary change reaches the DDL, the stores, and the viewers in one place.
- A removed authoring field must be rejected, not ignored, and the error must name its replacement.
- One Pi session may own several workflow runs. The session takes one model turn at a time; do not
  reintroduce a single-run index, a single-run reader, or a claim that a session has one active run.
- Release dependency versions come from the registry. Never let a local path dependency such as
  `file:../pi-co-agent` reach a release or a published `package.json`.

## Workflow authoring

- Every co-agent node must declare a report contract: a typed `reportSchema` (plus an optional valid `reportExample`), or the explicit message-only opt-out (`reportData: "none"` / `reportSchema: null`). Never leave a co-agent node undeclared or depend on late `validate` feedback for an invalid shape.
- Co-agent `skills` are validated filesystem paths, never bare names. Use an absolute path or a path relative to the resolved `projectCwd`; the path must exist and contain `SKILL.md` (or be a Markdown skill file). `role` is display-only and never selects a skill.
- Prefer the built-in `build` graph as the baseline for implementation work: plan, optional protected plan gate, implement, verify/repair, review/repair, protected accept gate, then optional local commit. Keep authority defaults false and reject actions the workflow edition does not support.
- One run owns one worker directory. For concurrent builds, run independent workflows with separate `projectCwd` worktrees rather than adding a group/swarm graph before scope scheduling exists.
- Use `workflow validate` (tool or CLI) to check definitions, graphs, inputs, skills, and report contracts without creating a run; use a focused test or fake transport for the same path when the command is unavailable.
- Workflow-authoring changes must include tests that fail without the contract or validation change, and must keep the engine free of Pi host packages and web/UI concerns.

## Documentation routing

Put a durable fact in the one document that owns it, and update every document the change touches in
the same change:

- A co-agent contract, state, or operator change updates `docs/CO_AGENT.md`,
  `docs/SQLITE_STATE.md`, and `skills/co-agent-minimal/SKILL.md` together.
- A feature with its own contract may use a dedicated document, linked from `docs/WORKFLOWS.md`.
- Do not restate canonical details in two documents. Link to the owner instead.

## Test integrity

- A regression test must fail without its fix. Verify by reverting the production change in a scratch
  copy and running the test there; keep the real tree read-only during that check.
- A full `npm run check` can fail an unrelated test that has a 15-second timeout when the machine is
  loaded. Rerun the failing file alone before diagnosing it. Do not change production code for a
  load-only failure.
- Co-agent tests use the scripted fake backend and a temporary `InboxStore`. Never spawn a real
  terminal in an automated test.

## Plans

A document under `docs/plans/` is a decision record. When the work it describes has landed, set its
`Status: implemented` and add an implementation record that names what changed and any deviation
from the approved plan.

## Required recovery behavior

Follow [Required recovery behavior](docs/DESIGN_PHILOSOPHY.md#required-recovery-behavior).
These are part of the product design, not optional presentation features:

- Preserve a post-workflow model turn to explain results, inspect failures, correct mistakes, and
  automatically continue or restart within existing permission. Explicit user cancellation stops
  automatic continuation. A workflow-specific summary node is not a replacement.
- Preserve bounded missing-submission reminders so the model can submit or correct the exact pending
  result instead of leaving the workflow waiting silently. Respect active turns, pause, cancellation,
  accepted results, and protected human decisions.
- Preserve accepted work and existing authority checks. Never blindly repeat uncertain side effects.
  Stop with a clear blocker when safe recovery or reminder attempts are exhausted.
- Do not remove, disable, or narrow either behavior without explicit user approval for that specific
  change. A refactor, alpha hard cut, or general architectural principle is not that approval.
- Test the actual model handoff, correction, bounded recovery, and cancellation behavior. The presence
  of restart APIs or tests that merely assert no further turn occurs is not proof of preservation.
- The general post-workflow turn and missing-submission reminders still require runtime restoration.
  Do not mark that work complete based on documentation changes or narrower repair paths.

## Built-in workflow skill style

Skills that start a built-in workflow must help the model make one complete start call. Follow this
structure in every such `SKILL.md`:

1. Put a `Start the workflow` section near the top.
2. State when to list workflows and when to make the single `start` call.
3. List every input field that affects scope, authority, safety, routing, or completion. Explain how to
   derive it from the conversation, when to omit it, and its safe default.
4. Include one exact, valid JSON `workflow` start example. Use obvious placeholder values and tell the
   model to replace them with facts from the conversation. Do not use comments or ellipses inside the
   JSON.
5. Tell the model to build the complete input before it starts. Do not rely on later turns to repair
   omitted fields.
6. Keep the active-workflow guard: a skill loaded inside a workflow step completes that step and does
   not start a nested workflow.

For workflows that can mutate code or remote state, examples and field rules must include:

- an absolute repository path;
- a concrete scope that names allowed repositories and allowed edit, test, commit, push,
  pull-request, merge, release, and deployment actions;
- inherited user and repository constraints;
- the base branch; and
- explicit merge and release authority, defaulting to false when authority is absent.

When one repository and task are unambiguous, instruct the model to derive a narrow scope instead of
asking the user to restate it. A repository path alone is not a scope. The derived scope must exclude
unrelated repositories and consequential actions that the user did not authorize.

Keep examples short enough to copy as a unit, but complete enough to execute after placeholder values
are replaced. Use the same headings and field language across the built-in workflow skills.

## Alpha compatibility policy

pi-workflows is in alpha. Until the repository explicitly leaves alpha:

- Do not preserve backward compatibility unless the user explicitly requires it for a task.
- Change persisted schemas and public contracts in place. Keep their current version identifiers.
- Do not add `v2` schemas, compatibility readers, migration shims, dual reads, dual writes, aliases,
  deprecated paths, or feature flags only to support older alpha state.
- Remove the superseded implementation in the same change.
- If old local state is incompatible, fail with a clear reset instruction. Do not silently
  reinterpret or delete that state.
