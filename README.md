# pi-workflows-parallel

> A fork of [pi-workflows](https://github.com/osolmaz/pi-workflows) by Onur Solmaz, published independently as `@hacooke/pi-workflows-parallel`. This is not the upstream package.
>
> This release adds co-agent workflow nodes that run each worker in its own Pi process, and allows one Pi session to run multiple interactive workflows concurrently. The core graph engine and documentation are derived from upstream.

<p align="center">
  <img src="assets/cover.svg" alt="pi-workflows-parallel: a representative multi-step workflow graph with plan, implement, verify, review, a fix loop, and a clean finish" width="880">
</p>

pi-workflows-parallel is a workflow extension for the [Pi coding agent](https://pi.dev).
It lets you define multi-step agent workflows as TypeScript graphs and trigger
them at any point in a Pi conversation with `/workflow`. A standalone terminal
viewer shows each run live.

Agent steps run inside your current Pi conversation, so the model keeps
everything it already knows from the discussion. A submitted agent step
returns structured output through the JSON `workflow` tool, while an
assistant step writes a normal visible response that becomes the node
output. The [design philosophy](docs/DESIGN_PHILOSOPHY.md) explains the
principles behind the engine and its public parts.

## Install

```bash
pi install npm:@hacooke/pi-workflows-parallel
```

You can also install directly from GitHub:

```bash
pi install git:github.com/hacooke/pi-workflows-parallel
```

Or try the npm package without installing it:

```bash
pi -e npm:@hacooke/pi-workflows-parallel
```

The Pi package includes the extension and nine optional skills:

- `pi-workflows` teaches the agent how to operate and author workflows.
- `monitor` starts and operates the built-in monitor workflow.
- `autoplan` selects the best practical solution and writes an implementation plan.
- `autodoc` records an existing plan in canonical documentation.
- `autoimplement` implements an existing plan and verifies the result.
- `build` starts the built-in build workflow: one Plan→Implement→Test→Review run with isolated co-agent workers, two verified-human gates by default, an explicit `approvalMode: "none"` unattended mode that skips human approval but not agent review, and a local-only commit option. V1 never pushes, opens a pull request, merges, releases, or deploys.
- `ui-build` starts the built-in ui-build workflow: one Plan→Design→Implement→Test→Review→UX-review run with isolated co-agent workers, a validated HTML design-plan artifact outside the repository, protected plan, design, and acceptance gates by default, an unattended mode that skips human approval but not review, and a local-only commit option. V1 never pushes, opens a pull request, merges, releases, or deploys.
- `sanity-check` reviews whether a contribution is necessary, and whether it is focused and well supported.
- `workflow-author` scaffolds and fixes a `.workflow.ts` definition: it ships the authoring template with a typed input parser, a co-agent report contract, an explicit base branch, and one terminal path, plus a copy-ready test scaffold, and it validates the file before the single start call.

Pi discovers these skills when it loads the package. Use `pi config` to disable
the extension, all bundled skills, or one skill independently. The equivalent
settings entry below keeps the extension and disables only `monitor`:

```json
{
  "packages": [
    {
      "source": "npm:@hacooke/pi-workflows-parallel",
      "skills": ["-skills/monitor"]
    }
  ]
}
```

Set `"skills": []` to disable all bundled skills while keeping the extension.
Set `"extensions": []` to keep the skills without loading the extension.

Install the interactive terminal viewer separately from crates.io. The crate
is named `pi-workflows` and installs the `piw` command:

```bash
cargo install pi-workflows
piw
```

The npm package also includes the simpler `pi-workflows` snapshot viewer. To
link that command from a clone, run `npm install && npm run build && npm link`,
or run it in place with `npx tsx src/viewer/cli.ts`.

All live workflow and resource manager state uses one local database:

```text
~/.pi/agent/workflows/state.sqlite
```

Runs, decisions, queues, claims, managed resources, session capture,
notifications, channel transport state, effects, and large text values all live
there. The package-owned server is the only production process that opens the
active database. The extension, CLI, Herdr adapter, and `piw` use the same
versioned local client protocol. See [SQLite state](docs/SQLITE_STATE.md).

One message path handles steps, resumed work, human decisions, notifications,
terminal results, and explicit follow-ups. The extension tracks exact Pi branch
and turn evidence. Checkpoints stay in the same run, responses target exact
requests, non-cancelled terminal results start the post-workflow model turn,
and cancelled terminal notices are passive. Execution status stays separate
from model activity.

## Quick start

Put a workflow file in `.pi/workflows/` (project) or `~/.pi/agent/workflows/`
(global):

```typescript
// .pi/workflows/echo.workflow.ts
import { agent, defineWorkflow } from "@hacooke/pi-workflows-parallel";

export default defineWorkflow({
  name: "echo",
  startAt: "reply",
  nodes: {
    reply: agent({
      prompt: ({ input }) => `Answer concisely: ${(input as { task?: string }).task}`,
      expectedOutput: `{ "reply": "your concise answer" }`,
    }),
  },
  edges: [],
});
```

Then, from any Pi conversation:

```
/workflow echo summarize this repository
```

`/workflow` with no arguments lists discovered workflows. `/workflow pause`
stops the runner and parks the run at its last durable boundary. `/workflow
resume` starts a new runner generation from that boundary. `/workflow cancel`
stops the active run; `/workflow cancel <run-id>` can also cancel a named stale
run when no live owner holds it. A checkpoint waits until `/workflow answer
<json-or-text>` supplies its input.

One Pi session can own several runs. The widget shows the current run plus the
active-run count, and `/workflow status` lists every run of the session with its
state. `/workflow select <run-id>` chooses the run the widget shows, and
`/workflow select` follows the current run again. `pause`, `resume`, `cancel`,
and `status` accept a run id; without one they act on the selected or current
run and say which run they used when the session holds more than one.

Trailing text becomes `{ task: "..." }`, and `--input-json {"key": "value"}`
passes arbitrary input. `--recovery` on `/workflow <name-or-path> --recovery
...` continues this session's open terminal handoff as recovery of the same
workflow chain; without it, a start is an independent root run. The names
`answer`, `cancel`, `list`, `pause`, `resume`, `select`, and `status` are
reserved and rejected as workflow names.

A workflow can also expose [settings that change during a
run](docs/2026-08-25-workflow-settings.md) and queue [normal follow-up work
after completion](docs/2026-08-25-workflow-follow-ups.md).

Protected human decisions always appear in Pi. To add a private Telegram
channel, run `/workflow-channel setup` in Pi. Use `/workflow-channel status`
to inspect configured profiles and uncertain operations, and
`/workflow-channel reload` after a private configuration change. If an
external send has an uncertain result, check Telegram first, then use
`/workflow-channel recover <message-id> confirm|retry`. A retry can duplicate
a message when Telegram cannot prove the first result. See
[Human decisions](docs/HUMAN_DECISIONS.md).

Use `expectedOutput: assistantMessage()` when a normal assistant response must
be a node inside the graph rather than a presentation after the run. Its exact
visible text becomes the node output after the turn settles. The helper has no
default character limit; a workflow can set one explicitly with
`assistantMessage({ maxChars: 2_000 })`.

## Workflow composition

A workflow can import another workflow and connect its named exits without copying its nodes:

```typescript
import { compute, defineWorkflow, includeWorkflow } from "@hacooke/pi-workflows-parallel";
import autoplan from "./autoplan.workflow.js";

export default defineWorkflow({
  source: import.meta.url,
  name: "parent",
  startAt: "start",
  includes: {
    design: includeWorkflow(autoplan, {
      input: ({ outputs }) => ({ problem: String(outputs.start) }),
    }),
  },
  nodes: {
    start: compute({ run: () => "Fix the reported defect" }),
    finish: compute({ run: ({ outputs }) => outputs.design }),
  },
  edges: [
    { from: "start", to: "design" },
    { from: "design.ready", to: "finish" },
    { from: "design.blocked", to: "finish" },
  ],
});
```

Direct imports check child input and exit names in TypeScript, while names and
paths remain available for dynamic discovery. Nested children share one run,
trace, pause state, and cancellation state. See
[Workflow composition](docs/WORKFLOW_COMPOSITION.md) for the complete contract.
Use [`controlLoop()`](docs/CONTROL_LOOPS.md) when one controller must choose
among several bounded branches that return to the same observation point.

## Validate before a run

A workflow can be checked without creating a run:

```bash
pi-workflows workflow validate ./mine.workflow.ts
pi-workflows workflow validate monitor --input-json '{"task":"check"}' --json
```

The command loads and compiles the file, checks the graph, and validates the
supplied input against the workflow's own parser. It opens no durable state,
starts no run, and takes no model turn. The `workflow` tool has the same
`validate` action, and reports an invalid workflow as a tool error. Exit codes
are `0` for a clean result, `1` for an invalid workflow, and `2` for a caller
mistake such as an unknown ref or an unreadable input file.

## Agent-managed workflows

The model can use the `workflow` tool to validate, list, start, restart, inspect,
pause, resume, cancel, change settings, queue or remove follow-ups, and answer
ordinary checkpoints. A start is recovery only with `recovery: true` for an open
terminal handoff of the same workflow chain; restart keeps the original input. It
cannot answer a protected human decision. A person must answer that request
through `/workflow answer` in the origin Pi session. The model uses `update` for
durable progress from the current attempt and `submit` for structured step
output. Assistant-message steps require a normal visible assistant response
instead. The extension sends all lifecycle mutations to the server and reports
success only after the server commits them.

A model-started workflow is saved before the tool reports it as accepted, so
the returned run ID works with `workflow status` and `workflow cancel`
immediately. Duplicate server commands and step submissions adopt their stored
receipts instead of repeating a committed transition.

pi-workflows includes a [monitor](docs/MONITOR.md) workflow for plain-language
requests such as:

> Monitor PR 123 every 30 minutes. Report failed checks. Stop when it is merged or closed.

The monitor checks immediately, reports only the states requested by the user,
waits with a normal shell action, and loops until its stop condition or check
limit. Every check is reported without starting an extra assistant turn. Its
input supports `task`, `everyMinutes`, `stopWhen`, `maxChecks`, and an
optional `checkTimeoutMinutes`.

Monitor is observation-only by default. An explicit `repair` policy authorizes
its composed `autoplan` and `autoimplement` path. The monitor checks the
target again after repair and stops when the same issue and target evidence
return without progress. Project and global workflows can replace the built-in
`monitor` by using the same file name.

A monitor is one interactive run beside every other run of the same Pi session.
A session may hold several runs at once, but it still takes one model turn at a
time, so an observing monitor does not reserve the whole conversation. If its
runner or the server stops during the shell wait, the run parks and repeats that
idempotent wait node when the server resumes it.

Because interactive agent steps run in the origin conversation, you can have a
long discussion first and then trigger a workflow that builds on it. The
`autoplan` example does exactly that. It frames the problem and scope, then
devises an elegant production-ready solution and compares it with the holy
grail. It
then selects the best practical in-scope solution without asking the user to
resolve the gap. The ideal can win when it is feasible, but work outside the
current authority cannot block a valid practical solution. The workflow keeps
the detailed implementation plan and shows one short assistant response with
the selected plan and a gist of every rejected option. `autoplan` replaces the
earlier `autodevise` name, and the old command and export are not retained.

The built-in `build` workflow is the dogfooding path from a task to a reviewed
change. A planner, an implementer, an independent tester, and a reviewer run as
separate co-agent workers in one existing project directory. By default the run
pauses for a person to approve the plan and again to accept the reviewed change.
An explicit `approvalMode: "none"` removes both human gates for unattended work;
it finishes as an `unaccepted` candidate with `accepted: false` and
`acceptedBy: null`, so nothing can mistake it for human-accepted work. A failed
verification or a change request repairs the same working tree within a bounded
number of rounds. V1 is local-only: it never creates a worktree or branch, and it
never pushes, opens a pull request, merges, releases, or deploys. A local commit
happens only when `authority.commit` is true and a person accepted the change;
the unattended mode rejects commit authority. An optional `model` input
(`"<provider>/<model-id>"`) pins all four workers to one exact identity; when it
is omitted, each worker resolves its own default and the result records
`workerModel: null`. An optional `extensions` input lists Pi extension paths
every worker must load, so a provider supplied by an extension is reachable from
a build worker; the entries are added after the workflow bridge and the server
environment allowlist and never replace them, and the result records them as
`workerExtensions`, with `[]` when the run authored none.
Separate concurrent builds need separate project directories. See
[docs/WORKFLOWS.md](docs/WORKFLOWS.md#built-in-build) and the `build` skill.

The opt-in built-in `ui-build` workflow adds a designer and a UX reviewer to the
same scoped Plan→Implement→Test→Review shape. The designer writes one
self-contained static HTML design-plan artifact to a deterministic path outside
the repository, the workflow validates its CSP, byte bound, and HTML allowlist,
and a protected design gate lets a person approve, choose a design language,
request design changes, or stop. After the independent reviewer approves, a UX
reviewer checks usability, visual quality, design-language adherence, and
UI-plan adherence before the acceptance gate. The HTML artifact is delivered as
a local file path and digest, never inlined into report data, SQLite, or gate
presentations. Unattended mode skips all three human gates and finishes as
`unaccepted` without a commit. Separate concurrent UI builds need separate
project directories. See
[docs/WORKFLOWS.md](docs/WORKFLOWS.md#built-in-ui-build) and the `ui-build`
skill.

## Viewers

Runs persist in `~/.pi/agent/workflows/state.sqlite` as they execute. The global
server is the only process that opens this database. Viewers use the shared client
protocol and re-render from the server's run view on every state change:

```bash
pi-workflows view          # interactive picker, live updates
pi-workflows view <runId>  # jump straight to one run
pi-workflows runs          # plain list of recent runs
pi-workflows view --once   # print a snapshot and exit (good for scripts)
```

The run detail view draws the workflow as a boxed graph. `←/→` replays the
recorded steps with each step's full output, and scrubbing to the end snaps
back to following the run live.

The Rust `piw` viewer under `tui/` is the full interactive terminal UI, with
selectable themes, detailed trace and conversation inspection, temporal
replay, and reconnecting remote viewing. See
[the piw guide](docs/TUI_VIEWER.md).

Inside Pi, a compact widget above the editor shows one line per workflow node,
with glyphs for node status and type. Scroll it with `shift+↑` / `shift+↓`.
Remap or remove those keys with the optional
[shortcuts file](docs/WORKFLOWS.md#widget-scroll-shortcuts).
Use `piw` when you need the full boxed graph and its edges.

## Herdr integration

pi-workflows also ships as a [Herdr](https://herdr.dev) plugin. After installing
`piw` and pi-workflows, synchronize the bundled plugin:

```bash
pi-workflows herdr sync
```

Run the same command after a pi-workflows update. `pi-workflows herdr setup`
remains an alias for existing installations.

When Pi runs inside Herdr, the workflow widget shows a `Ctrl+Shift+R piw`
shortcut. The shortcut opens the exact server-owned run view and lets you choose
a split, tab, or new workspace. `/piw` opens the same menu, and `/piw right`,
`/piw below`, `/piw left`, `/piw above`, `/piw tab`, or `/piw workspace`
selects a placement directly. If a viewer for that run already exists,
pi-workflows focuses it instead of opening a duplicate.

The plugin uses Herdr's public pane APIs and runs no service or polling loop. It
is also available through the [Herdr plugin marketplace](https://herdr.dev/plugins/).

Pi resolves the `piw` client once and passes the absolute path to the pane, so a
pane never chooses a client from its own `PATH`. The order is `PIW_BIN`, then the
package-local platform binary, then the first `piw` on `PATH`. The client must be
executable and report a parseable version; its package version may differ from
this package, because the version-1 client protocol schema is the compatibility
contract. A client that cannot run is reported instead of opening a pane.

The pane receives `PIW_BIN`, `PIW_SOCKET`, and `PIW_NO_AUTOSTART=1`, so it reaches
the session that owns the state and never starts a server. A pane that cannot run
keeps its message on screen and names the failure in its label. The npm package
ships JavaScript only; the client binary belongs to crates.io, where
`cargo install pi-workflows --version <x>` installs it.

## Node types

A workflow is a graph of named nodes with exactly one entry point. Each node
finishes with an output, and edges decide what runs next.

An `agent` node sends a prompt into the origin Pi conversation as a compact
[workflow step message](docs/WORKFLOW_STEP_MESSAGES.md). By default, it waits
for structured output through the `workflow` tool. With
`expectedOutput: assistantMessage()`, it waits for a normal visible assistant
response and uses the exact text as its output. A `compute` node runs a pure
TypeScript function. A `notify` node writes a durable message for the Pi
session that started the run. An `action` or `shell` node must declare an
`idempotentEffect(...)` or `manualEffect(...)` recovery contract before it can
perform a side effect. A `checkpoint` node ends the run in a `waiting` state so
a human can pick it up. A `co-agent` node runs one separate Pi worker in its
own project directory and completes on that worker's durable terminal report,
not on process exit or an idle terminal. On top of `agent`, the `decision` helper asks
the model to pick from a fixed set of choices and validates the answer, and
`decisionEdge` routes on the result with compile-time case checking.

You can delegate one bounded task to a worker through the built-in
`co-agent-minimal` workflow:

```text
/workflow co-agent-minimal Inspect the build configuration and report which checks run on commit. Read-only; do not edit or commit.
```

`co-agent-reviewed` is a non-discoverable reference example with structured
validation and a failure branch; start it by the exact ref
`builtin:co-agent-reviewed`. Co-agent nodes require the `@hacooke/pi-co-agent`
runtime; see the [co-agent reference](docs/CO_AGENT.md). A worker reports
progress and its final outcome through the `workflow_status` tool. Missing a
final report fails the node after bounded reminders. `workerRetention` decides
what a node keeps while the run is active, never what survives it: the terminal
run closes every worker it owns, closes the attempt rows, and purges the run
inbox. Inspect the attempt rows without SQL, and settle a row that a failed
close left open:

```bash
pi-workflows co-agent list            # every run with an attempt
pi-workflows co-agent list <runId> --json
pi-workflows co-agent close <runId> <nodeId> [attemptId]
pi-workflows co-agent adopt <runId> <nodeId> <attemptId> --backend <terminal> --yes
pi-workflows co-agent retry <runId> <nodeId> <attemptId> --yes
```

Every command writes only the durable attempt row: none kills, interrupts, or
spawns a worker, and each refuses a claimed run. `close` settles one row.
`adopt` binds a live terminal whose name carries the attempt identity to that
exact attempt, and refuses a finished or foreign terminal, a second live
terminal matching the same attempt, a second worker on the same attempt, or a
backend another attempt records. It keeps the inbox key the row already records
for that backend id, so a renamed worker keeps the mailbox it drains. `retry`
settles a proved-dead attempt after both transport scopes prove that no matching
worker is live or unknown, and keeps the row's earlier error in the settling
reason; the next resume creates a fresh attempt. Once the last open row
of a finished run is settled, `close` and `retry` also purge that run's
participant inbox through the co-agent API, and print `purged`, `skipped`, or
`failed` with the reason. Ordinary runs and operator row commands never open
the transport state root; the server lazy-loads it only for terminal cleanup or
cancellation reconciliation of a run that durably recorded co-agent attempts.

Co-agent nodes require `@hacooke/pi-co-agent` 0.3.0. The package pins that exact
published version, and the runtime is imported statically. The
[co-agent reference](docs/CO_AGENT.md) records the contract and current limits.

Running steps can publish durable [workflow updates](docs/WORKFLOW_UPDATES.md),
including progress counts and ETA data.

See [docs/WORKFLOWS.md](docs/WORKFLOWS.md) for the full authoring reference
and [docs/SQLITE_STATE.md](docs/SQLITE_STATE.md) for the on-disk run format.

## Resource managers

Resource managers keep long-running automation aligned with current external state. They store desired state in `spec` and report observed state through conditions and `status`, then reconcile a deduplicated resource key whenever an event or retry makes it ready.

Put `*.resource-manager.ts` files in `.pi/resource-managers/` or `~/.pi/agent/resource-managers/`. Import the API from `@hacooke/pi-workflows-parallel/resource-managers`:

```typescript
import {
  conditionTrue,
  defineResourceManager,
} from "@hacooke/pi-workflows-parallel/resource-managers";

export default defineResourceManager({
  name: "example",
  initialStatus: () => ({ phase: "new" }),
  reconcile: (ctx, resource) =>
    ctx.settled({
      resourceManagerStatus: { phase: "done" },
      conditions: [conditionTrue("Ready", "Complete")],
    }),
});
```

Apply and inspect resources from Pi:

```text
/resource-manager apply example item-1 {"enabled":true}
/resource-manager get example item-1
/resource-manager reconcile example item-1
```

The extension resolves resource manager initialization in a child process, then sends the declarative resource to the global server. Resource manager reconciliation also runs in supervised resource runners. The standalone CLI provides read-only views with `pi-workflows resource-managers` and `pi-workflows resource-manager <resource-manager> <key>`. See [docs/RESOURCE_MANAGERS.md](docs/RESOURCE_MANAGERS.md) for reconciliation, queue, effect, and child workflow semantics.

## Always-on workflows

Every workflow enters one durable global queue. The extension starts the
package-owned server on demand. Closing Pi does not stop a compute, action, or
shell node. When a run reaches an interactive agent, assistant-message, or
human-decision step, the server parks it and saves a request for the origin Pi
session. Reopening that session presents the same request once. A protected
human decision does not start a model turn; a person answers it with
`/workflow answer`.

The server also reconciles managed resources. Resource manager child workflows
without an origin session can use headless `pi --mode rpc` agent steps. A child
that needs a visible assistant response must have an origin-session binding.

Use the CLI to inspect or control the on-demand process:

```bash
pi-workflows server start
pi-workflows server status
pi-workflows server stop
pi-workflows server run  # stay attached; stop with Ctrl-C
```

These commands manage one server for the complete user database, not one server
per project. They do not install an operating-system service. A new server reaps
exact orphan process identities and resumes safe work from committed state. See
[docs/WORKFLOWS.md](docs/WORKFLOWS.md#durable-runs-parking-and-resume) and
[docs/WORKFLOW_SERVER.md](docs/WORKFLOW_SERVER.md).

## Examples

The [examples/workflows/](examples/workflows/) directory contains complete
workflow examples. Copy any of them into `.pi/workflows/` to use them:

- `echo` is the smallest possible workflow, one agent step.
- `branch` classifies a task with a `decision` and routes to either a
  continue lane or a clarification checkpoint.
- `shell` runs a runtime-owned shell command and parses its output, with no
  agent step at all.
- `two-turn` chains three agent steps that build on each other's outputs in
  the same conversation.
- `plain-summary` turns structured source data into one visible assistant
  response without a default character or sentence limit. It is also a built-in workflow that other workflows can include.
- `autoplan` turns the current problem into a chosen practical solution and
  a detailed implementation plan, using the ideal end state as guidance rather
  than an out-of-scope requirement. It also shows an assistant response without
  character or sentence limits, with the selected plan and each rejected option.
- `autoimplement` finds a clear existing plan, prepares a safe branch or
  worktree before mutation, documents it when needed, and verifies the current
  change against eligible base-branch failures. It writes and runs the exact
  pi-reviewer command and tracks P0 through P2 findings, then handles PR
  comments and CI and finalizes the PR. P0 and P1 fixes require another review, while P2-only work
  is verified without another reviewer round. A five-minute CI wait routes to
  additional useful local testing, and new evidence can route through autoplan
  and autodoc before implementation resumes.
- `human-decision` shows a reusable verified-human gate with a structured
  machine subject, a separate readable operator presentation, plain choices,
  and exact replan text.
- `approved-plan` includes the shared plan-change workflow, which composes
  autoplan, autodoc, the configurable plan decision, and bounded replanning.
- `autoresearch` runs an iterative feature-search loop in the style of
  [karpathy/autoresearch](https://github.com/karpathy/autoresearch). Setup
  creates a frozen evaluation harness, one editable feature file, and a
  journal. Each loop iteration then runs one generation of experiments and
  journals every result, and an assess decision keeps looping until a kept
  result plateaus or a diverse generation all fails. Conclusions are
  written before the winner is promoted out of the loop directory.

The resource manager example at `examples/resource-managers/pull-request.resource-manager.ts`
shows child repair work and check polling. It also uses expected-head guards
and recoverable merge effects.

## Origins

The workflow model was originally ported from
[openclaw/acpx](https://github.com/openclaw/acpx) flows.

## License

[MIT](LICENSE)
