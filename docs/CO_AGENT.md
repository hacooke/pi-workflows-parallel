# Co-agent nodes

Status: current

A `co-agent` node runs a separate Pi worker in its own project directory. The
worker reports progress and a final outcome through a durable report channel.
The node completes on an accepted terminal report, not on a process exiting,
a terminal becoming idle, or a printed message.

This document is the current behaviour reference for the workflow-side
contract. [`docs/WORKFLOWS.md`](WORKFLOWS.md) summarises the authoring surface,
[`docs/SQLITE_STATE.md`](SQLITE_STATE.md) defines the durable rows, and
[`docs/plans/2026-12-07-co-agent-node-integration-plan.md`](plans/2026-12-07-co-agent-node-integration-plan.md)
records the implementation decisions.

## Ownership and boundaries

The transport, terminal naming, spawn, messaging, waiting, and shutdown layer
is [`@hacooke/pi-co-agent`](https://github.com/hacooke/pi-co-agent). The
workflow runtime owns only workflow semantics: the node contract, attempt
identity, report validation, progress projection, recovery policy, missing-report
recovery, and retention.

The engine does not run `hc`, `herdr-app`, `tmux`, or any other terminal
command. The backend is selected by `pi-co-agent` configuration and exposed to
the child through `PI_CO_AGENT_STATE_DIR` and `PI_CO_AGENT_BACKEND`. A workflow
may pass backend-specific spawn options through `backendOptions`, but the
workflow package does not import a backend module.

The workflow runner is the only consumer of the worker report inbox. The
workflow server owns SQLite, claims, and runner supervision. Ordinary runs and
operator row commands never open the `pi-co-agent` state root; the server
lazily loads the co-agent transport only for terminal cleanup or cancellation
reconciliation of a run that durably recorded co-agent attempts.

A co-agent worker is a separate Pi process. It does not share the origin Pi
conversation, model history, or tool state. It receives the node prompt and the
skills, tools, model, extensions, and working directory declared by the node. The node does
not create a worktree; `projectCwd` must resolve to an existing directory before
the worker starts. It is either a static absolute path, or a resolver that
derives one per attempt from the run context.

### Runtime dependency

`package.json` pins `@hacooke/pi-co-agent` to the published `0.3.0` package.
The runtime is imported statically; the transport is a hard dependency of this
package. A missing or incompatible installation fails at module load, before any
workflow runs.

This is a packaging contract only; the node contract in this document does not
change.

## Node contract

```typescript
import { coAgent, compute, defineWorkflow } from "@hacooke/pi-workflows-parallel";

const worker = coAgent({
  // Optional display label. Omission falls back to the node id.
  role: "fixer",
  // Optional persistent role session key: every attempt of this node in the
  // run reuses one child Pi session in a fresh worker/terminal.
  sessionKey: "fixer",
  prompt: ({ input }) => `Fix this in the current project: ${(input as { task: string }).task}`,
  // Static path, or a resolver such as `({ input }) => (input as { dir: string }).dir`.
  projectCwd: "/absolute/path/to/the-worktree",
  // Skill paths only: absolute, or relative to the resolved projectCwd.
  skills: ["/home/me/.agents/skills/reviewer", "skills/format"],
  // Extra Pi extensions (for example a provider extension the model needs).
  extensions: ["/opt/pi/extensions/opencode-console.js"],
  allowedTools: ["read", "write", "edit", "bash"],
  // Required: a typed report schema, or the explicit message-only opt-out below.
  reportSchema: {
    type: "object",
    properties: { changed: { type: "array", items: { type: "string" } } },
    required: ["changed"],
    additionalProperties: false,
  },
  validate: (data) => data,
  onMissingReport: "remind",
  maxReportReminders: 2,
  workerRetention: "on-failure",
  recovery: "manual",
});
```

`coAgent()` validates the definition immediately, like `agent()` and
`compute()`.

| Field                | Required | Default                         | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| -------------------- | -------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `role`               | no       | node id, then `co-agent`        | Display label used in the progress update and viewer. It is not a capability, is never inserted into the worker prompt, and grants nothing. The viewer never renders an empty label.                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `sessionKey`         | no       | none (per-attempt session)      | Opt-in persistent child Pi session key per role within one run (HCO-110). A safe single token (alphanumeric start, `-`/`_`/`.` allowed, at most 128 chars, no path separators, whitespace, control chars, or `.`/`..`). When set, one durable `co_agent_sessions` row per run+sessionKey owns one Pi session; every attempt still gets a fresh worker terminal/process, prompt, and inbox key, and later attempts resume the saved Pi session file. Omission keeps the HCO-99 per-attempt deterministic identity and all existing behaviour. One node owns each sessionKey within a run; another node using the same run+sessionKey fails clearly. |
| `prompt`             | yes      | —                               | Prompt function evaluated once per attempt, with the normal node context. This is the behavioural authority; `role` and `skills` only label the worker and load files.                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `projectCwd`         | yes      | —                               | Absolute existing worker directory, or a resolver that returns one per attempt. `..` segments are rejected and the resolved value is re-checked. The node never creates a worktree. See [Dynamic worker directory](#dynamic-worker-directory-projectcwd).                                                                                                                                                                                                                                                                                                                                                                                          |
| `skills`             | no       | none                            | Skill **filesystem paths**, never names. Each entry is absolute or relative to the resolved `projectCwd`, must be unique and non-empty, and must be a directory containing `SKILL.md` or a Markdown skill file. Traversal and missing paths are rejected before launch. See [Skills](#skills).                                                                                                                                                                                                                                                                                                                                                     |
| `extensions`         | no       | none                            | Extra Pi **extension paths** for the worker, loaded after the bridge and the environment allowlist. Each entry is absolute or relative to the resolved `projectCwd`, names a file, a directory with an extension entry point, must exist, may not contain `..`, and may not duplicate another entry (physical paths are compared, so a symlink to an already-listed extension collapses). An entry is at most 4096 bytes, the same bound the environment allowlist uses. A resolver returns the list per attempt, so a run input can add the extension every worker of that run needs. See [Worker extensions](#worker-extensions).                |
| `allowedTools`       | no       | `read`, `write`, `edit`, `bash` | Exact worker tool allowlist. The runtime always adds `workflow_status`, `message_co_agent_parent`, and `drain_inbox`; listing or removing them is not possible.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `model`              | no       | none (worker default)           | Exact `provider/model` identity for the worker, a resolver that returns one (or `undefined`) per attempt, or absent so the worker keeps its own default. A malformed value fails before any launch. See [Worker model](#worker-model-model).                                                                                                                                                                                                                                                                                                                                                                                                       |
| `thinking`           | no       | Pi default                      | One of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `validate`           | no       | none                            | Validator for a `completed` report's `data`, before it becomes node output. Runs after `reportSchema`, only on data that already satisfies it. May be async and must return JSON when it returns a value.                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `reportSchema`       | yes\*    | —                               | Serialisable JSON Schema subset for the report's `data`, or the explicit message-only opt-out `null`. Enforced by the child `workflow_status` tool and re-checked by the engine. See [Report data contract](#report-data-contract-reportschema).                                                                                                                                                                                                                                                                                                                                                                                                   |
| `reportData`         | no       | —                               | Authoring spelling of the opt-out: `"none"` means the same contract as `reportSchema: null`. `coAgent()` normalises it, so the snapshot and runtime hold one durable value. Any other value is rejected.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `reportExample`      | no       | none                            | One valid example of the report `data`, shown to the worker as guidance. Requires a non-null `reportSchema` and must satisfy it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `timeoutMs`          | no       | engine default (15 minutes)     | Common node deadline enforced by the engine. `null` disables only this deadline. The runtime adds no second deadline.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `statusDetail`       | no       | none                            | Common short label shown while the node runs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `onMissingReport`    | no       | `remind`                        | `remind` nudges a live idle worker; `fail` fails immediately when the worker stops without a terminal report.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `maxReportReminders` | no       | `2`                             | Bounded reminder count for `remind`. Integer `0`–`2`. `0` fails immediately with the missing-report error. Rejected when `onMissingReport` is `fail`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `workerRetention`    | no       | `never`                         | `never`, `always`, `on-success`, or `on-failure`. Decides whether the node closes the worker when the node ends while the run is still active. It never keeps a worker past the run: terminal-run cleanup closes every worker the run owns.                                                                                                                                                                                                                                                                                                                                                                                                        |
| `recovery`           | no       | `manual`                        | `manual` stops when a recorded worker provably vanished. `idempotent` allows one clean relaunch under the same attempt when that attempt's own worker vanished.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `backendOptions`     | no       | none                            | Plain-JSON, backend-specific spawn options. Keys must be non-empty; the object is cloned into a composed definition. The workflow never interprets these values.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

\* `reportSchema` is required unless the node opts out explicitly. An omitted
`reportSchema` and omitted `reportData` fail definition validation; there is no
silent untyped fallback. `reportSchema: null` and `reportData: "none"` are the
two accepted spellings of the same message-only contract.

The old fields `skillPath`, `resultSchema`, `paneRetention`, and
`blockedRecovery` are rejected rather than ignored. Use `skills`, `validate`,
`workerRetention`, and `onMissingReport` with `maxReportReminders` instead.

`validate` runs only for a `completed` report, after `reportSchema` accepted the
raw payload. A validator rejection fails the node: the report is not stored as
accepted, the message is acknowledged so it cannot redeliver, and the failure
names the validator error. A `failed` or `aborted` report is a failure
regardless of `data`.

## Skills

`skills` is a list of filesystem paths, not skill names. Pi resolves each value
as a path relative to the worker directory, so a bare name such as `reviewer`
would silently load nothing. There is no name lookup against `~/.agents/skills`
or `.agents/skills`.

```typescript
work: coAgent({
  prompt: () => "Review the change",
  projectCwd: "/absolute/path/to/the-worktree",
  skills: [
    "/home/me/.agents/skills/reviewer",
    ".agents/skills/format",
  ],
  reportData: "none",
}),
```

- An absolute entry is used as-is. A relative entry is resolved against the
  resolved `projectCwd`.
- An entry must be a non-empty path, and two entries may not resolve to the same
  skill. A `..` segment is rejected outright, so a relative entry always stays
  inside `projectCwd`: the lexical rule is the whole traversal rule, and no
  second check re-derives it.
- The target must be a directory containing `SKILL.md`, or a Markdown skill file
  (the standalone Pi form). A missing path, a non-Markdown file, or a directory
  without `SKILL.md` is an error, never a silently missing skill.
- The error names the node, the authored entry, the resolved path, and the rule
  it broke, including the filesystem error code when the probe itself fails
  (`EACCES`, `ELOOP`, and `ENAMETOOLONG` are reported, never as a raw fs error).
- A static `projectCwd` is checked by workflow validate and start, before the run
  row exists; an unusable static directory is an `invalidNodeField` diagnostic
  on the node's `projectCwd` field, while an unusable skill path is one on
  `skills`. A resolver is checked once per attempt, before the launch intent is
  recorded, so a failure spawns no worker and leaves no `launching` row. The
  spawn receives the resolved absolute paths.

## Worker extensions

A worker is spawned with `noDefaultExtensions: true`. It never inherits the
origin session's extensions, and it loads exactly three sources, in this order:

1. the workflow bridge extension that provides `workflow_status`, always and
   exactly once;
2. the environment-level allowlist `PI_WORKFLOWS_CO_AGENT_EXTENSIONS`, for a
   provider extension every worker in this environment needs;
3. the node's `extensions` field, for a workflow-specific extension.

Duplicates are collapsed by resolved absolute path, keeping the first
occurrence. The bridge therefore always loads first, and a node or environment
entry that repeats it adds nothing.

```typescript
work: coAgent({
  prompt: () => "Review the change",
  projectCwd: "/absolute/path/to/the-worktree",
  // A provider extension this worker's model needs, then a workflow-local one.
  extensions: ["/opt/pi/extensions/opencode-console.js", "ext/review-tools.js"],
  model: "opencode-go/deepseek-v4.1-flash",
  reportData: "none",
}),
```

Node entries:

- An absolute entry is used as-is. A relative entry is resolved against the
  resolved `projectCwd`.
- An entry must be a non-empty path, and two entries may not resolve to the same
  extension. A `..` segment is rejected outright, so a relative entry always
  stays inside `projectCwd`.
- The target may be a Pi extension file or a directory containing one. A missing
  path, or one that is neither a file nor a directory, is an error rather than a
  silently unloaded extension. The message names the node, the authored entry,
  the resolved path, and the rule it broke, including the filesystem error code
  when the probe itself fails (`EACCES`, `ELOOP`, `ENAMETOOLONG`).
- A static `projectCwd` is checked by workflow validate and start before the run
  row exists, as an `invalidNodeField` diagnostic on `extensions`. A resolver is
  checked once per attempt, before the launch intent is recorded, so a failure
  spawns no worker and leaves no `launching` row.
- `extensions` accepts a resolver with the same node context shape as `prompt`,
  so one run input can add the extension every worker of that run needs. It runs
  in the same pre-launch step as a `projectCwd` or `model` resolver, and its
  result goes through the same shape rule, resolution, and probe before any
  launch row exists. A resolver does not appear in the definition snapshot,
  which records `extensionsDynamic: true` instead, so the same definition
  digests the same whatever a run authored.

The environment allowlist is one bounded JSON array of absolute paths:

```bash
export PI_WORKFLOWS_CO_AGENT_EXTENSIONS='["/opt/pi/extensions/opencode-console.js"]'
```

- Unset, empty, or whitespace means no default extension.
- Absolute paths only: the runtime has no worker directory to resolve a
  relative default against.
- At most 32 entries, at most 4096 bytes per path, at most 16384 bytes for the
  whole value. Each entry must be unique and must exist.
- A malformed value, an unusable entry, or a duplicate fails the node before the
  launch intent and names the node and the environment variable. It spawns no
  worker and leaves no `launching` row.
- The variable is read as configuration. Nothing else from the parent
  environment is forwarded into the child beyond the required variables listed
  in [Child Pi session identity](#child-pi-session-identity) and the report
  schema.

Which providers a worker can authenticate with:

- A provider whose credentials come from the child process environment (`env`
  keys in `auth.json`, or a provider the harness resolves itself) works with no
  extension.
- A provider registered by a Pi extension, including its API-key resolver, works
  only when that extension loads. Declare it on the node, or once in the
  environment allowlist when every worker in this environment needs it. Without
  the extension the child fails with the provider's own missing-credentials
  error and never reports, so the node fails on exhausted reminders.
- The worker model must be served by a provider the child can see. Pinning a
  model whose provider no loaded extension registers is an authoring mistake,
  not a fallback opportunity: the child does not pick a different model.

Broad inheritance is refused on purpose. Every admitted extension changes the
child's tools, slash commands, providers, and harness hooks. A workflow
extension would duplicate tools, and one that registers workflows could
re-register the workflow in its own child. The result would be a worker whose
capabilities depend on the origin session's local configuration instead of the
node contract. `inheritAllExtensions` therefore does not exist, and there is no
opt-in: an extension that a worker genuinely needs is named explicitly, at the
node or environment level, where the dependency is reviewable.

## Dynamic worker directory (`projectCwd`)

A co-agent node runs one worker in an existing directory. That directory is
either a static absolute path or a resolver with the same shape as `prompt`:

```typescript
work: coAgent({
  role: "fixer",
  prompt: ({ input }) => `Fix this: ${(input as { task: string }).task}`,
  // Start input, or an earlier node's output such as a created worktree.
  projectCwd: ({ input, outputs }) =>
    (outputs.plan as { worktree?: string } | undefined)?.worktree ??
    (input as { worktree: string }).worktree,
  // Skills resolve against this attempt's directory, so a worktree can carry
  // its own `.agents/skills` checkout.
  skills: ["skills/reviewer"],
  reportData: "none",
}),
```

The resolver receives the normal node context: `input`, `outputs`, `results`,
`state`, `settings`, and `signal`. Inside an included workflow it is projected
like `prompt`, so it sees that workflow's own input, outputs, and settings, not
the parent scope.

Resolution order and failure rules:

- The resolver runs once per attempt, before the launch intent is recorded, in
  the same pre-launch step as `prompt`, `skills`, and the node timeout. A throw,
  a rejection, or an abort there fails the attempt without a `launching` row and
  without a spawn, so no orphan worker can keep the run inbox busy.
- The resolved value is re-validated wherever it came from: it must be a
  non-empty string, an absolute path, contain no `..` segment, exist, and be a
  directory. The error names the node, `projectCwd`, the resolved value, and the
  one rule it broke.
- The directory is not pinned durably. A retry, a resumed run, or an
  `idempotent` relaunch derives it again from live run state, so a resolver that
  names a worktree created earlier in the same run keeps working after a
  restart, and one whose directory was removed fails clearly instead of
  spawning into a stale path.
- A static string stays static: it is validated at definition time for shape,
  and its exact value is recorded in the definition snapshot. A resolver cannot
  be resolved at definition time, so the snapshot omits the path and records
  `projectCwdDynamic: true`; that keeps the snapshot and its digest JSON-stable
  and free of a guessed value.

There is no templating language and no separate node field: the union on
`projectCwd` is the whole contract.

## Worker model (`model`)

`model` pins the worker to one exact provider/model identity. It is either a
static `"<provider>/<model-id>"` string, a resolver with the same shape as
`prompt`, or absent:

```typescript
work: coAgent({
  prompt: () => "Review the change",
  projectCwd: "/absolute/path/to/the-worktree",
  // One run input pins every worker of the run the same way.
  model: ({ input }) => (input as { model?: string }).model,
  reportData: "none",
}),
```

Resolution order and failure rules:

- A resolver runs once per attempt, before the launch intent is recorded, next
  to `projectCwd` and `skills`. A throw, a rejection, or an abort there fails the
  attempt without a `launching` row and without a spawn.
- `undefined` means the node passes no model at all, so the worker keeps its own
  default. That includes a resolver that decides per attempt to pass none.
- Any other resolved value is re-validated against the same rule as a static
  string: exactly one `<provider>/<model-id>` pair, both sides non-empty and free
  of whitespace. A near miss is never trimmed, split, or coerced, because the
  worker would then start on a model the run did not choose. The error names the
  node, the rule, and the exact value.
- A static string is validated when the definition loads and its exact value is
  recorded in the definition snapshot. A resolver cannot be resolved then, so
  the snapshot omits the value and records `modelDynamic: true`, exactly like
  `projectCwdDynamic`. A model derived from a run input is therefore never
  pinned durably or folded into the snapshot digest.

The model is not a fallback: when the node passes one, the child uses it and
fails on a provider it cannot serve instead of picking a different model.

## Report schema

A spawned worker reports through the `workflow_status` tool from the child
bridge extension. The extension is loaded explicitly into the worker; it is
never registered in the origin Pi session. A process without a co-agent spawn
record cannot use the tool.

```json
{
  "schema": "pi-workflows.co-agent-report.v1",
  "state": "completed",
  "message": "Fixed the parser and ran npm run check.",
  "data": { "changed": ["src/parser.ts"] }
}
```

| Field     | Required                            | Rules                                                                  |
| --------- | ----------------------------------- | ---------------------------------------------------------------------- |
| `schema`  | yes                                 | Exactly `pi-workflows.co-agent-report.v1`.                             |
| `state`   | yes                                 | One of the states below.                                               |
| `message` | terminal states; optional otherwise | String, at most 4 KiB. A terminal report requires a non-empty message. |
| `data`    | no                                  | Plain JSON, canonical serialisation at most 64 KiB.                    |

`data` is a JSON object or array. A weak model sometimes sends the same value
as a JSON-encoded string; the child bridge parses that string back into the
object or array it encodes before validation. Any other string, scalar, or
unparseable JSON is passed through unchanged, so a node validator still sees
what the worker actually sent and can reject it.

Unknown fields are rejected. The child bridge validates before sending, and
the runner parses and validates again; the engine never trusts the child for
shape or size.

| Worker state         | Inbox message type | Engine action                                                    |
| -------------------- | ------------------ | ---------------------------------------------------------------- |
| `working`            | `steer`            | Publish a `progress` update with status `running`; keep waiting. |
| `blocked`            | `steer`            | Publish status `blocked`; keep waiting under the node timeout.   |
| `paused`             | `steer`            | Publish status `waiting`; keep waiting under the node timeout.   |
| `completed`          | `report`           | Check `reportSchema`, run `validate`, commit, then ack.          |
| `failed` / `aborted` | `report`           | Commit the terminal report, fail the node, then ack.             |
| `cancelled`          | `report`           | Commit the terminal report and follow the cancellation path.     |

`blocked` and `paused` are not terminal. The node keeps waiting; a worker that
reports `blocked` and then goes idle without a terminal report is subject to
the missing-report policy.

### Terminal report guards

The child bridge refuses two contradictory terminal reports at the source,
before any transport call, so the parent inbox stays empty and nothing is acked
or committed. Both return a retryable tool error, and both are checked before
the first-terminal-report-wins rule applies.

- **Placeholder message.** For every terminal state (`completed`, `failed`,
  `aborted`, `cancelled`), the message is normalized by trimming, lowercasing,
  collapsing internal whitespace, and removing one surrounding `<...>`,
  `"..."`, or `'...'` wrapper. The exact normalized set `placeholder`, `todo`,
  `tbd`, `n/a`, `test`, `fixme`, `xxx`, `message` (so `<message>` too) is
  refused as an obvious placeholder; an empty or whitespace-only message keeps
  the existing non-empty message error. Matching is exact, so a real message
  such as `test failed` or `todo list reviewed` is accepted. The error names
  the state, says the message is an obvious placeholder, states `Nothing was
reported.`, and says to call `workflow_status` again in the same turn.
  Progress messages are unchanged.
- **Failed report carrying a valid result payload.** This guard applies only
  when the node declares a typed `reportSchema`, the state is `failed`, `data`
  is present, and `data` satisfies that schema. A payload satisfying the
  result contract contradicts `failed`, so the bridge refuses it with a
  retryable tool error stating the data satisfies this step's result contract
  and that `Nothing was reported.`, then suggests resending as `completed` with
  the same data, or resending `failed` with a real failure message and no
  result payload. Nothing is sent. A `failed` report with legitimate failure
  diagnostics whose `data` does not satisfy the schema is still sent, and a
  `failed` report with no `data` is still sent. A real non-placeholder
  `failed` message is never refused merely because `data` is present. If both
  guards match, the placeholder-message error is returned first and still
  sends nothing.

Message-only and undeclared nodes are unchanged, completed-report schema
validation is not weakened, and the first-terminal-report-wins rule, the
`pi-workflows.co-agent-report.v1` identifier, and the schema subset are
unchanged. No schema identifier or v2 contract is added.

The generic `message_co_agent_parent` tool remains available for questions and
steering. A plain-text message sent as type `report` is accepted as a terminal
`completed` report whose message is the trimmed body and whose `data` is
omitted. A plain-text `steer` is generic chat, not a progress report, and is
acknowledged and ignored. A body that starts like JSON but is not a valid
schema report is rejected as malformed instead of degrading into text.

`workflow_status` is preferred because it carries the schema and structured
data. The workflow side validates the same rules at both ends.

`pi-co-agent` may also inject its own bounded quiet-run nudge that names
`workflow_status`. That is transport delivery assurance for a spawned worker; it
does not replace the workflow's missing-report policy described below.

## Report data contract (reportSchema)

A typed node declares the shape of its report `data` once, so the worker learns
about a wrong shape from the tool it just called instead of from a failed node:

```typescript
work: coAgent({
  role: "reviewer",
  prompt: () => "Review the change",
  projectCwd: "/absolute/path/to/the/worktree",
  reportSchema: {
    type: "object",
    properties: {
      summary: { type: "string", minLength: 1 },
      findings: {
        type: "array",
        items: {
          type: "object",
          properties: {
            path: { type: "string" },
            severity: { type: "string", enum: ["low", "medium", "high"] },
          },
          required: ["path", "severity"],
          additionalProperties: false,
        },
        minItems: 1,
      },
    },
    required: ["summary", "findings"],
    additionalProperties: false,
  },
  reportExample: {
    summary: "One parser defect",
    findings: [{ path: "src/parser.ts", severity: "high" }],
  },
});
```

Enforcement has three parts, and the prompt is not one of them:

1. **The child tool.** The runner serialises the contract into the worker
   environment variable `PI_WORKFLOWS_CO_AGENT_REPORT_SCHEMA` (no temp file). A
   typed contract is canonical schema JSON; a message-only node carries a
   sentinel that rejects every `data` value; an absent value fails closed because
   the node is invalid. Before sending a **completed** report, the
   `workflow_status` bridge validates `data` against the typed schema and returns
   a tool error that names **every** failing path with the constraint it broke.
   It also refuses a `failed` report whose present `data` satisfies the schema,
   and an obvious placeholder terminal message for any terminal state; see
   [Terminal report guards](#terminal-report-guards). Nothing invalid is sent,
   acked, or committed, so the model can correct the value and call the tool
   again in the same turn. Progress reports publish updates; their `data` is not
   the final report and is not checked against the typed schema. A message-only
   node rejects `data` in every state.
2. **The engine.** The same validator runs again on the raw payload before
   `validate` and before the terminal commit, and on the replay path of an accepted
   report. A bridge that is missing, bypassed, or older than the node contract
   cannot get data past it. A node with `validate` is not re-checked on replay: the
   stored value is `validate`'s output and may not be schema-shaped, while the raw
   payload was checked before `validate` ran when the report was committed.
3. **The prompt.** The contract and the example are appended to the worker
   prompt as guidance, so a correct first report is likely. Prompt text alone never
   accepts or rejects anything.

Every co-agent node declares one report contract. There are three states:

- **typed**: a non-null `reportSchema`. `data` is checked against it by the
  child tool and again by the engine.
- **message-only**: the explicit `reportSchema: null` opt-out, or the authoring
  spelling `reportData: "none"`. Any `data` is rejected by the child tool with an
  error naming the opt-out, and the engine rejects the same payload if the bridge
  is bypassed. A message-only node cannot declare `validate` or `reportExample`.
- **undeclared**: an omitted `reportSchema` and omitted `reportData` is a
  definition error. There is no silent untyped fallback. `reportData` with any
  value other than `"none"` is also an error.

`coAgent()` normalises `reportData: "none"` to `reportSchema: null`, so the
definition, composition, runtime, and snapshot hold one durable meaning. The
snapshot records the opt-out as `"reportSchema": null`, which is why a node has
no typed schema. The worker prompt says whether the report is typed or
message-only, but prompt text is guidance; tool validation is enforcement.

Supported subset, and nothing else:

| Keyword                   | Applies to          | Meaning                                                                               |
| ------------------------- | ------------------- | ------------------------------------------------------------------------------------- |
| `type`                    | every schema node   | Exactly one of `object`, `array`, `string`, `number`, `integer`, `boolean`, `null`.   |
| `properties`              | `object`            | Property name to schema.                                                              |
| `required`                | `object`            | Property names that must be present; each must be declared in `properties`.           |
| `additionalProperties`    | `object`            | Only `false`: extra properties are rejected. Omit to allow them.                      |
| `enum`                    | every type          | Non-empty list of allowed JSON values.                                                |
| `items`                   | `array`             | Schema every item must satisfy.                                                       |
| `minItems` / `maxItems`   | `array`             | Item count bounds.                                                                    |
| `minLength` / `maxLength` | `string`            | Character (code point) count bounds.                                                  |
| `pattern`                 | `string`            | ECMA-262 regular expression searched in the value; anchor it for a whole-value match. |
| `minimum` / `maximum`     | `number`, `integer` | Inclusive numeric bounds.                                                             |
| `allOf`                   | every schema node   | Non-empty list of schema nodes the same value must also satisfy.                      |
| `if` / `then`             | every schema node   | Declared together: when `if` accepts the value, `then` must accept it too.            |
| `title` / `description`   | every schema node   | Annotations only; never used for validation.                                          |

Every schema node must declare its `type`. An unsupported keyword, a keyword
that does not apply to the declared type (`items` on a string), a `required`
name the properties do not declare, an invalid `pattern`, contradictory bounds,
an empty `allOf`, an `if` without its `then` (or the reverse), or a schema above **16 KiB** of
canonical JSON, deeper than **32** schema nodes, or more than **512** schema
nodes total is rejected by `coAgent()` with a node and field path error — never
silently ignored. These limits are shared with human review response schemas;
see [Human review checkpoints](HUMAN_REVIEW_CHECKPOINTS.md).

`allOf` and `if`/`then` exist so a contract whose rule spans two fields can be
enforced by the child tool. A validator that rejects `verdict:
"changes_requested"` with no findings is a rule the schema must also express;
otherwise the tool accepts the value, the node acks it, and the authored
validator fails the run with an error the model can no longer correct. A TypeBox
`Type.Object({ ... })` value is a valid schema document as long as it uses this
subset; the runtime also accepts one built elsewhere, because the definition
validation is the authority.

Invalid data produces one line per path, for example:

```text
workflow_status data does not match this step's reportSchema. Nothing was reported.
Fix every path below, then call workflow_status again:
- data.summary: required property is missing
- data.findings[0].severity: expected one of "low", "medium", "high"
- data.findings[1].path: must be at least 1 character(s), got 0
```

The engine uses the same list for its own failure text. The terminal-report
requirement is unchanged: a terminal state still needs a non-empty `message`,
independent of `data` and of the schema.

`reportSchema` and `reportExample` are copied into the definition snapshot, so
the viewer and diagnostics see the contract the run was created with and the
definition digest still hashes stable JSON.

### Node output envelope

The accepted output of a co-agent node is the **result envelope**, not the
report `data`:

```typescript
type CoAgentNodeResult = {
  schema: "pi-workflows.co-agent-result.v1";
  state: "completed" | "failed" | "cancelled" | "aborted";
  message: string;
  /** The accepted report `data`, present only when the report carried it. */
  data?: unknown;
  worker: { backendId: string; terminalName: string };
};
```

`CoAgentNodeResult` is exported from the package entry point
(`@hacooke/pi-workflows-parallel`) and from `src/workflows/types.ts`, next to
`CO_AGENT_RESULT_SCHEMA`. There is no second output shape and no accessor that
unwraps it for you: a downstream node reads `data` itself.

A later node unwraps `.data`:

```typescript
import type { CoAgentNodeResult } from "@hacooke/pi-workflows-parallel";

summary: compute({
  run: ({ outputs }) => {
    const report = (outputs.plan as CoAgentNodeResult).data as {
      summary: string;
      findings: string[];
    };
    return report.summary;
  },
});
```

Reading a report field off the envelope is the defect this section exists for;
it type-checks loosely and yields `undefined` at run time:

```typescript
// Wrong: `summary` is inside `data`, never on the envelope. Logging `outputs`
// shows the envelope itself, which is why the mistake survives a reading.
summary: compute({
  run: ({ outputs }) => (outputs.plan as { summary: string }).summary,
}),

// Wrong: this is the crash authors report next — a downstream prompt joins the
// `undefined` field and the run fails inside the prompt, not at the read.
notify: agent({
  prompt: ({ outputs }) =>
    (outputs.plan as { findings: { path: string }[] }).findings.map((f) => f.path).join("\n"),
}),
```

The authoring lint reports this read as the warning
`coAgentReportReadWithoutData`, naming the reading node, the callback field, the
co-agent node, and the report field. It is a heuristic: it sees a literal
`outputs.<node>.<field>` access in a `compute` `run`, an `agent` `prompt`, or a
co-agent `prompt` source, and it cannot see a destructured, aliased, or computed
access. A workflow that mounts another workflow has its node callbacks wrapped
by composition, so `validate` reports this warning for a workflow without
includes; linting the loaded definition, as the shipped test scaffold does,
covers a mounted node too. A warning never fails `validate`, so treat it as a
fault to fix before starting the run.

## Completion semantics

The first accepted terminal report wins. `completed` is the only successful
state:

- `completed` → node `ok`, with the report message and optional validated
  `data`.
- `failed` or `aborted` → node failure with the report message.
- `cancelled` → normal cancellation path.
- The engine's existing node deadline produces `timed_out`.

A worker becoming idle, finishing a turn, or exiting the backend is never
success. The runtime drains the inbox, waits one bounded slice, then drains
again; a report that lands just before the worker stops is still accepted. If
the worker is gone and no report exists, the node fails with a message that
names the terminal and its last observed state.

A later terminal report from the same attempt is acknowledged and ignored. An
accepted report is recorded on the attempt row, so a redelivery or a resumed
runner does not accept a second terminal result.

### Missing report

When a live worker goes idle without a terminal report, `onMissingReport`
decides what happens:

- `remind` (default) sends up to `maxReportReminders` nudges (default and
  maximum: two). The nudge names `workflow_status` and the terminal states.
  Each accepted reminder is recorded durably before it is sent, so the attempt
  row keeps the reminder history even if the send fails or the runner stops.
- No reminder is sent while the worker is working, after cancellation, after a
  pause, or after an accepted report.
- Exhaustion fails the node with a clear missing-report error. It never leaves
  the run waiting silently.
- `fail` sends no reminder and fails on the first idle observation without a
  terminal report.

The reminder bound is per attempt row. An adopted attempt continues from the
durable reminder count already recorded on its row; it does not reset that
history.

## Per-run orchestrator inbox

Each run has one durable participant inbox:

```text
pi-workflows-run-<sanitized-runId>
```

It is a real `pi-co-agent` inbox, not a terminal and not a Pi turn. It has no
model and no terminal address. One key per run, not per attempt: a resumed run
reuses the key, so a report from an adopted worker is found without a
cross-attempt map. Parallel workers in one run remain distinguishable because
each message carries the child's own inbox key as `taskId`.

The runner creates the inbox before spawning, so a worker's first report cannot
race mailbox creation. The key is kept across resume, adoption, and attempt
changes. It is purged only when the run is terminal and no worker of that run can
still report: normally by the engine at the terminal transition, after it closes
every worker it owns. The operator command purges it after it closes the last
open attempt row of a run that ended before its workers could be settled, as
described under
[terminal-run worker cleanup](#terminal-run-worker-cleanup) and
[the operator command](#operator-command-for-retained-and-ambiguous-attempts).

### Drain, commit, ack

The order is mandatory:

1. `receiveCoAgentMessages` leases pending messages from the run inbox.
2. Parse and validate the report body.
3. Commit a progress update with the message id as the idempotency key, or
   commit the first terminal report for the child.
4. Acknowledge the message only after the commit succeeds.

If the runner loses its claim, the commit throws `ClaimLostError`; the message
stays unacknowledged, the lease expires, and the next runner redelivers it. A
crash after commit but before ack is also safe: the stored accepted report id
makes the second processing a no-op. This is the same at-least-once shape as
the rest of the durable workflow runtime.

The orchestrator routes by `taskId` first and then by the sender key. Messages
from a closed, released, or superseded attempt are acknowledged and ignored
after a diagnostic record; they cannot grow the inbox forever. A `control`
message is transport noise (a read receipt) and is acknowledged silently unless
its body declares `pi-workflows.co-agent-session-identity.v1`; that one body is a
[child session identity](#child-pi-session-identity) report, which is committed
to its attempt row before the ack and is still never a report.

Malformed reports are acknowledged and ignored; they produce a durable drain
diagnostic but never become a terminal result, so a worker that sends only
malformed reports still follows the missing-report path. A `completed` report
whose `data` the node validator rejects is also acknowledged without being
stored, and fails the node. Stale messages, malformed messages, duplicates, and
ack failures are recorded in a `co-agent.drain` update instead of disappearing
silently.

Commit writes go through the runner-backed store (HCO-79), so the runner
commits the workflow update or node result and the server sees only the
committed transition.

### Waiting

The runner does not busy-poll. It drains the inbox, then waits one bounded
`pi-co-agent` slice (30 seconds), then drains again. A report that arrives while
the worker is still working is noticed at the next drain; a report written at
the end of a turn is drained immediately after the wait returns. The engine's
node deadline and cancellation are forwarded through the wait's `AbortSignal`.

## Durable attempt state

Each node attempt has one `co_agent_attempts` row, created before the spawn and
cascading with its node attempt and run. It records the backend id, returned
terminal name, child inbox key, per-run orchestrator key, launch status
(`launching`, `launched`, `adopted`, `closed`, `ambiguous`), last error, the
accepted terminal report, and the bounded reminder count and time.

The accepted report is stored on the row (`report_id`, `report_state`,
`report_payload_hash`, `reported_at`). The first report wins with one guarded
update. `report_payload_hash` references the immutable report body; the message
(4 KiB) and serialized `data` (64 KiB) are bounded by the store.

Spawn names are deterministic but not user-facing:

- The workflow builds a short logical name from a hash of
  `runId + nodeId + attemptId` plus a readable node slug.
- `pi-co-agent` owns the `co-agent-` terminal prefix and adds it once.
- The workflow persists the terminal name and inbox key returned by spawn and
  never recomputes or shortens them.

Launch, launch confirmation, adoption, ambiguity, report, reminder, and close
writes record one run event and one run resource revision in the same
transaction. The row never diverges from the run claim that authorised it. See
[SQLITE_STATE.md](SQLITE_STATE.md) for the exact schema and transaction rules.

## Child Pi session identity

Every worker runs its own Pi session, stored inside a workflow-owned session
root. Without `sessionKey`, worker identity is deterministic from the durable
attempt identity, so it is the same value before a spawn, after a crash, and on
a later resume:

- session id: `piw-co-agent-` plus the first 32 hex characters of the SHA-256 of
  `runId + nodeId + attemptId`, validated against Pi's own session-id rule
  before the launch row exists;
- session directory: `<session root>/<runId>`, so one run's child sessions are
  one removable directory and two runs can never share session files;
- session file: whatever Pi reports to the child, recorded only when it stays
  inside that directory.

The session root is the runtime option `sessionDir`, then
`PI_WORKFLOWS_CO_AGENT_SESSION_DIR`, then `<pi-co-agent state root>/co-agent-sessions`.
It must be absolute and free of `..` segments, so a worker's session never lands
in the user's real Pi session directory by accident.

The identity reaches the child through the existing `pi-co-agent` spawn
parameters only. `piArgs` carries `--session-dir <dir>` and
`--session-id <id>`; `env` carries `PI_WORKFLOWS_CO_AGENT_SESSION_DIR` and
`PI_WORKFLOWS_CO_AGENT_SESSION_SPOOL` (a `capture/` directory reserved for
HCO-100). No `pi-co-agent` transport, backend, or spawn field changes.

Retry and resume behaviour follows from determinism:

- the same attempt always resolves to the same id and directory, so a retried
  worker resumes the child conversation Pi already has for that id instead of
  starting an unrelated one;
- a fresh attempt, node, or run derives a different id, so attempts never
  collide;
- an adopted worker keeps the identity its row already recorded. Nothing
  rebinds a session; the runtime never claims a session it did not spawn.

The attempt row records the id and directory with the launch intent, before the
backend is asked to spawn, so a crash after the spawn still names the exact
child session. The child bridge reports the session file once the session
exists, as a `control` message to the run's participant inbox. That message can
beat the runner's registration of the worker: the report is then acknowledged,
held against the run's session directory, and committed as soon as the worker
registers, so a fast child still records its file. An identity naming another
session directory is not this run's and is recorded as stale instead. The store accepts
that report idempotently, refuses a different id or directory for the same
attempt, refuses a file outside the recorded directory, and refuses a write to
a closed attempt. A worker with no bridge, or a bridge that cannot deliver, is
degraded, never failed: the row keeps the id and directory and the file stays
unknown. `pi-workflows co-agent list` prints the identity, and states a missing
file instead of implying one.

The child Pi session is addressable as a `child` capture segment of its run: a
child conversation writer uses the segment key `child:<nodeAttemptId>` in the
`session.record` `attemptId` field. The store takes the node ID from
`node_attempts` and the session ID from `co_agent_attempts.session_id`, refusing
to create the segment when the child session identity is not recorded. The
segment may exist with zero entries (for example a worker that produced no
settled entries before it stalled); a zero-entry child segment is a present
segment with `entryCount = 0`, distinct from a run that has no child segment.
Its entries carry an explicit owner (`step` with the exact attempt, or
`operator`/`postWorkflow`) and never extend the run's origin execution
conversation.

### Persistent role sessions (`sessionKey`, HCO-110)

`sessionKey` opts one node into a durable child Pi session shared by every
attempt of that node in one run. A node without `sessionKey` keeps the
per-attempt identity above unchanged.

- The durable mapping is `co_agent_sessions`, keyed by `(runId, sessionKey)`
  and owning `nodeId`, `piSessionId`, optional `piSessionFile`, and
  `sessionDir`. The first attempt derives a domain-separated deterministic
  session id from `runId + sessionKey`, spawns with `--session-dir <dir>` and
  `--session-id <id>`, and records the child-reported file on both the attempt
  and session row. A later attempt uses the stored session id/dir/file and
  spawns with `--session <saved file> --session-dir <dir>`.
- Every attempt still gets a fresh worker process, terminal, deterministic spawn
  name, and inbox key; report routing stays per child key, so a superseded
  child's report is stale and never satisfies a newer attempt. The prompt for a
  persistent attempt starts with an explicit new-task header naming the attempt
  and sessionKey and states that earlier conversation is context only, followed
  by the new task prompt and report contract.
- One active attempt per `runId + sessionKey` is enforced by the store and a
  partial unique index. Before a new attempt starts, the runtime closes every
  earlier open attempt row of that run+sessionKey (including a worker kept by
  `workerRetention`) through interrupt + close, or through the deterministic
  hash candidates when no backend id was recorded. If that close is not proven,
  the node blocks with a clear error and keeps the old row open; no second
  worker is spawned beside an unproven one. An interrupted runner still adopts
  its own current attempt's live worker first; only a new attempt closes
  predecessors.
- If the session row has a recorded file, the runtime probes it before resume:
  it must be an absolute path contained in the session directory, a regular
  non-empty file whose first line parses as a JSON object. A missing, unreadable,
  empty, or corrupt file is a clear blocker naming the run, sessionKey, file,
  and attempt; no worker is spawned and no fresh session is silently started.
  When no session file has been recorded yet, a later attempt reuses the same
  persistent session id and directory with `--session-dir <dir>` and
  `--session-id <id>` rather than deriving a new id. An old `state.sqlite`
  without the new schema
  fails with the standard backup-and-reset instruction; there is no migration.
- Capture keeps one child segment per `run + sessionKey` (`child-session:<sessionKey>`
  capture key, `attempt_id` null, node and session id from `co_agent_sessions`).
  Before a new attempt spawns, the runtime best-effort imports prior attempts of
  that sessionKey newest-first so any shared spool prefix stays attributed to
  the attempt that produced it; each attempt imports its own later entry range
  and links only its own `attempt_entries` first/last/prompt/response rows.
  Prior entries, owners, and links are never overwritten. A later failed import
  may move a shared segment `complete` to `failed`; `failed` stays sticky, and
  capture failure remains segment state only.
- `pi-workflows co-agent list` shows the session key, session file, derived
  file availability (`status=available` or `status=unavailable`), and the exact
  shell-safe resume command `pi --session <file>`; the run's `sessionSegments`
  summaries carry the same fields. The child conversation projection contract
  in `piw` lives in [TUI_VIEWER.md](TUI_VIEWER.md#child-conversations), and
  resuming is the operator running `pi --session <file>` outside the workflow.

### Child conversation capture (HCO-100)

The co-agent bridge loads the child capture module
(`src/extension/co-agent-capture.ts`). It reuses the origin recorder's event
shaping, captures new settled Pi entries from the child branch, and appends
bounded JSONL batches to
`<PI_WORKFLOWS_CO_AGENT_SESSION_SPOOL>/<sessionId>.jsonl` (the `capture/`
directory under the child session directory). Capture is off when
`PI_WORKFLOWS_CO_AGENT_SESSION_SPOOL` is unset or blank. It records turn,
message, assistant, and tool start/finish events only, never token deltas or
incremental tool progress. Batch/entry/event sequences are contiguous, each
line and event is at most 1 MiB, each entry or payload is at most 64 KiB, and
each batch is written atomically with fsync. A torn trailing line is dropped;
a corrupt or gapped spool produces a bounded capture failure. Capture errors
never throw into Pi hooks or `workflow_status`, and the bridge flushes pending
capture before it delivers a terminal report.

After the node attempt settles (including failed, cancelled, replayed, and
adopted-worker paths), the runtime calls `importCoAgentSession(runId, {
attemptId: boundAttemptId, segmentKey })` best-effort, where `segmentKey` is
`child:<attemptId>` for a per-attempt session and
`child-session:<sessionKey>` for a persistent role session. The store derives
the spool path from the recorded attempt identity, imports the valid prefix into
the segment with `step` ownership for that attempt, links only that attempt's
`first`/`last`/`prompt`/`response` entries in `attempt_entries`, and finalizes
the child segment capture as `complete` or `failed`. Persistent attempts share
one segment and spool across attempts while preserving each attempt's range;
prior attempts are pre-imported newest-first before a new child can append.
Capture failure is recorded only on the segment and never fails the run. The
full spool/import contract lives in
[SESSION_EVENT_JOURNAL.md](SESSION_EVENT_JOURNAL.md#child-conversation-capture).

The child conversation projection contract in `piw` lives in
[TUI_VIEWER.md](TUI_VIEWER.md#child-conversations).

### Child session review, resume, and retention (HCO-102)

Pi owns every child session file. Pi-workflows never creates, opens for write,
truncates, rewrites, chmods, or deletes a Pi session file. Workflow code only
creates the workflow-owned session directory tree, records the child-reported
identity and path, derives the exact `pi --session <path>` resume command
(shell-quoted when the path contains spaces or quotes), captures events through
the child spool, imports and reads the workflow database, and reports metadata
availability. Resuming a reviewed child session is an operator action:
`pi --session <path>`.

Availability is a derived field, never persisted. Every operator list read and
every viewer run read probes only metadata (`lstat`): a missing, deleted,
empty, unreadable, symlinked, non-regular, or lexically uncontained file reports
`sessionFileAvailable: false` (operator text `status=unavailable`) while keeping
the recorded session id, directory, path, and resume command. A missing or
deleted file never breaks the operator list or the run, and captured child
conversations still replay from the workflow database through `readRun`,
`view.page`, and `piw` as far as the database holds them. Persistent-session
launch remains stricter: it still refuses to resume a recorded missing or
corrupt file before spawning, while operator and viewer read paths stay
unaffected.

Workflow-owned session directories are created or repaired to mode `0700` and
capture spool files, including failure markers, are created or repaired to mode
`0600`. Symlinked workflow directories and spool files are refused. Capture
spool reads are bounded to 16 MiB on operator/import paths and never read more
than the bound; an oversized spool imports its bounded valid prefix and fails
capture with `event_too_large`. The child capture loader refuses an oversized
existing spool without truncating or mutating it. Capture failure messages are
bounded to 4 KiB, control characters are stripped from operator diagnostics,
raw unknown field names and event type strings are not echoed, and a failure
marker's child-supplied text is ignored in favor of its code and timestamp.
Operator and viewer paths never read Pi session content.

Retention and cleanup purge only workflow-owned state. `workerRetention` close,
worker cleanup, inbox purge, run cancellation, terminal cleanup, operator close,
and state pruning all purge participant inboxes, worker rows, and capture
spools as designed, but never delete or modify the child Pi session file.
Import always precedes spool purge: a per-attempt capture spool is purged only
after its import completed and its attempt row is closed; a shared persistent
session spool is purged only after the run is terminal and every row is closed.
Terminal cleanup re-imports every recorded attempt that still has a regular
spool, then purges each distinct spool through the containment-checked helper
that removes only `<sessionDir>/capture/<sessionId>.jsonl` and removes the
`capture/` directory only when empty. State prune preview never purges spools;
apply queries spool identities for the deleted runs before deleting rows and
purges those capture spools best-effort after the delete transaction, reporting
bounded `coAgentSpoolErrors` without failing the prune or touching Pi files.

## Recovery, adoption, and ambiguity

Recovery is adopt-first. A new runner never kills a worker just because the
runner restarted, and never spawns a duplicate beside one it cannot disprove.

The runtime reads every non-closed attempt row of the node, newest attempt
first by `node_attempts.attempt_number`, never by the mutable `updated_at`. It
then decides:

| Durable evidence                                                                   | Action                                                                                                                                                  |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The row already holds an accepted terminal report                                  | Reuse that report as the answer. No worker wait and no second spawn.                                                                                    |
| Recorded backend id resolves to a `live` terminal                                  | Adopt the worker and keep waiting; do not interrupt or kill it.                                                                                         |
| Recorded backend id resolves to `finished` or `killed`                             | Adopt only to drain a report that landed before it stopped. If no report exists, fail with that terminal state.                                         |
| Recorded backend id is unknown, or the terminal state is neither live nor finished | Apply the recovery policy. The stored identity is treated as gone; the state is named in the diagnostic.                                                |
| No backend id, and exactly one terminal name carries the attempt hash              | Adopt that worker.                                                                                                                                      |
| No backend id, and several terminals carry the attempt hash                        | Mark the row `ambiguous`, adopt nothing, kill nothing, and stop with a blocker. Ambiguity is never retried, whatever `recovery` says.                   |
| No backend id, and no terminal carries the attempt hash                            | Apply the recovery policy.                                                                                                                              |
| More than one non-closed attempt row for the node                                  | Mark every affected row `ambiguous` and stop with a blocker. There is no safe way to tell which worker belongs to which attempt, so nothing is spawned. |

A worker adopted from an earlier attempt stays bound to its own attempt row:
reports, reminders, and the close write belong there, while the node result
belongs to the current attempt. A recovery note records that binding.

A resumed run keeps the interrupted attempt id only while that id still owns
recoverable worker state: no row yet, an open row, or a closed row with an
accepted report. A row closed without a report, which is what park or cancel
cleanup leaves behind, cannot launch again under the same id, so the node
resumes as a fresh attempt with its own deterministic worker name. A closed row
that does hold an accepted report is replayed instead of spawning a second
worker for work already reported; a closed row without one is a blocker, never a
duplicate launch.

### Recovery policy

- `manual` (default): a worker that provably no longer exists stops the node
  with a blocker. The row is closed with the reason so it cannot block later
  attempts forever.
- `idempotent`: when the current attempt's own worker provably vanished, the
  row is marked `ambiguous` and then one clean relaunch is recorded under the
  same attempt and deterministic name. When an earlier attempt's worker
  provably vanished, that dead row is marked and closed, and the current
  attempt spawns its own worker.
- Proven gone means both listing scopes answered with no candidate, or the
  recorded terminal reports `finished`/`killed`. Only a proven absence may close
  a row. Every unproven answer keeps its row open, so terminal-run cleanup can
  retry the close and no row can hide a possibly live worker (HCO-155):
  - a typed `getTerminal` error (`the backend does not know …`) is answered the
    same way as before — `manual` stops, `idempotent` relaunches through an
    ambiguous row — but nothing closes the row. An earlier attempt's row stays
    open while the current attempt spawns, so cleanup settles it later;
  - a state such as `starting` or `restarting` is an explicit answer that the
    worker may exist. Nothing is adopted, relaunched, or closed, under either
    policy; the blocker says so.
- Automatic recovery never retries ambiguity. Several matching terminals or
  several open rows keep their evidence open and produce a blocker. An
  unreadable backend listing marks the row `ambiguous` and leaves it open; no
  worker is adopted or killed in either case. The explicit operator `adopt` or
  `retry` command is the only way out: adopt binds the one worker the operator
  proved live, and retry settles the row only after both scopes prove no worker
  is live or unknown.
- A blocker names the run, node, attempt, stored terminal name, backend id when
  known, launch status, accepted-report state, and last observed state.
- No recovery path kills a running worker. The recorded worker is left for
  inspection.

A lost claim is rethrown and the fenced runner stops writing. It must not
touch another runner's worker or row.

## Retention and cancellation

No co-agent worker outlives its workflow run. A run that reaches `completed`,
`failed`, `timed_out`, or `cancelled` owns every worker it launched, whatever
its nodes asked for.

`workerRetention` is a within-run decision only. It applies to every terminal
node outcome, including an adopted worker, and decides what the node keeps while
the run continues:

| Value        | Worker when the node ends `completed` | When the node ends `failed`, `aborted`, `timed_out`, or `cancelled` |
| ------------ | ------------------------------------- | ------------------------------------------------------------------- |
| `never`      | closed by the node                    | closed by the node                                                  |
| `always`     | kept for the rest of the run          | kept for the rest of the run                                        |
| `on-success` | kept for the rest of the run          | closed by the node                                                  |
| `on-failure` | closed by the node                    | kept for the rest of the run                                        |

A kept worker is closed by terminal-run cleanup when the run ends. There is no
retention value, run status, or flag that lets a worker survive the terminal
run, because a worker of a finished run cannot report to anyone and would look
like active work.

Closing uses the `pi-co-agent` API: interrupt the current turn, then close the
worker. The runtime never runs a backend command, and the close call — not a
probe — decides whether the worker is settled. A close failure leaves the
attempt row open, records the reason in a `co-agent.retention` update naming the
failed close, and does not hide the node outcome; terminal-run cleanup then
retries the close.

A worker the node kept is a deliberate leftover, so the runtime records a
`co-agent.retention` update that names the terminal, backend id, outcome, and
retention policy. Its next step is inspection while the run is still active;
the terminal run then closes the worker without operator action.

The same update records a worker the node could not close. The attempt row then
stays open on purpose, the payload carries `closeError` and the node outcome in
`error`, and the next step says terminal-run cleanup retries the close. A close
failure is never written as a closed row, because terminal cleanup finds the
workers it must close through open rows only.

Node timeout, run cancellation, and engine shutdown all abort the node signal.
The runtime interrupts and closes the worker according to retention, then
records the close. A claimed runner that lost its claim stops instead of
cleaning up another runner's worker.

A server-driven `run.cancel` is a cooperative engine cancellation while the
run claim stays live. The server sends the runner a validated `runner.cancel`
control frame, keeps renewing the claim, and waits for the runner to unwind
under its bounded cancel grace; it does not terminalize the queue or kill the
runner first. The engine aborts the active node, waits for the co-agent
teardown, runs the same terminal cleanup, and commits `run_cancelled` with its
`coAgentInbox` result while cleanup writes are still authorized. Only after
that grace expires does the server use the existing stop escalation
(SIGTERM then SIGKILL). Cancellation during the launch/spawn race is handled by
the same runtime: a worker spawned after the abort is discarded through the
existing interrupt/close path and its row closes (or stays open with the
blocker when the close is unproven); a row without a backend id remains
findable by its deterministic attempt hash.

If the runner exits or is killed before the engine commits its terminal event,
the server runs the same idempotent terminal cleanup itself while its claim (or
control claim) is live, then terminalizes the run with the cleanup result
recorded on the cancellation event (`run.queue_cancelled` carries
`coAgentInbox`, while the engine path records it on `run_cancelled`). The
server's own terminal failure transitions (workflow load failure and missing
submission) run the same cleanup under their claim before marking the run
failed and record `coAgentInbox` on the failure event. While a control claim is
held for pending or parked cleanup, the scheduler cannot claim that run and
start a runner over the cleanup. The server lazily loads the co-agent transport
only when the run has durable `co_agent_attempts` rows, so non-co-agent runs
never load it. A failed or
unproven close leaves the row open, keeps the run inbox, names the error in the
cleanup result, and is never silently dropped; a repeated cancel performs one
idempotent reconciliation pass that closes nothing already closed.

Before the run goes terminal, the engine waits for that teardown, so a
`cancelled`, `timed_out`, or `failed` run does not leave a worker the run can no
longer see. The wait is bounded by `coAgentAbortCleanupGraceMs` (60 seconds by
default), because a real backend needs seconds to interrupt and close. A shell
action keeps its own shorter bound. When the grace expires, the run still goes
terminal and the engine records `co_agent_cleanup_incomplete` with the grace and
the attempt, so the missing `co_agent_closed` event is never the only evidence
that a worker may still be live. It never records a close that did not happen.
A teardown that outran the grace is then joined by terminal cleanup, bounded by
`CO_AGENT_TERMINAL_TEARDOWN_JOIN_MS` (60 seconds), so the node's own close is not
raced by a second one; only a teardown still running after that bound leaves the
close to cleanup.

### Terminal-run worker cleanup

At the terminal run transition the runtime reconciles every non-closed attempt
row of the run:

- a row with a recorded backend id is interrupted and closed directly, and the
  close call decides. Closing is idempotent in `pi-co-agent`: it succeeds for a
  terminal that is `finished`, `killed`, or no longer known, and fails only when
  the worker is not proven closed. `getTerminal` is not used as proof of absence,
  so a typed probe error or a state such as `starting` still reaches the close;
  a close that fails keeps the row and the mailbox and records the reason;
- a row without a recorded backend id searches the deterministic attempt hash
  across both listing scopes. Every match that is not already `finished` or
  `killed` is interrupted and closed, so `live`, `starting`, and `restarting`
  all reach the close call; no match closes the row, and a close that fails
  keeps it open with the reason. A listing that cannot answer keeps the row and
  its mailbox, and records the reason;
- duplicate and adopted rows that name one worker close it once, and a close
  failure is never repeated blindly for the same terminal;
- a worker that cannot be closed leaves its row open, keeps the run inbox, and
  is named with its exact reason in the cleanup result. Cleanup never claims a
  close that did not happen.

The run inbox is purged only when a re-read of the durable rows leaves nothing
open. Before that inbox purge, terminal cleanup best-effort re-imports each
recorded attempt capture whose workflow-owned spool still exists, then purges
each distinct capture spool; a spool whose re-import fails is kept and the
bounded failure is reported in the cleanup error. Pi session files are never
read or deleted by cleanup. Operator close performs the same spool re-import and
purge when the run is terminal and no open row remains. The cleanup result is
part of the terminal run event as
`pi-workflows.co-agent-run-cleanup.v1`: `purged`, the `closed` attempts it
settled, the `retained` attempts that still block it, and an `error` naming every
reason, as `node:attempt:terminal:backend`. The engine records it on
`run_cancelled` or `run_failed` using open rows even when a resumed run is
cancelled before its co-agent node dispatches. The same result is attached to
the server's `run.queue_cancelled` event when the server fallback terminalizes a
run whose runner did not commit its own terminal event, and is returned in the
cancel receipt. If a terminal cancellation event already committed without
`coAgentInbox` evidence, or with retained/error evidence that a later
reconciliation supersedes by proving the close and purge, the server records
one `run.co_agent_terminal_cleanup` queue event carrying the newer
`coAgentInbox` result. Running it again is safe: a second pass finds no open
row, closes nothing, retries the purge, and appends no duplicate evidence. Cleanup is best effort and never
turns a terminal run into a failed one.

Close writes use the same `co_agent_closed` transition and event in every path.
The terminal-cleanup authority accepts the live server claim or control claim
for pre-terminal cleanup, or an already terminal run whose lease is no longer
live for reconciliation; it refuses another runner's live claim.

## Viewer projection

Co-agent nodes use the `◉` glyph. The widget and viewer derive every worker
fact from durable records, never from terminal text and never from a
viewer-only copy:

- the latest attempt row: the display label from the definition snapshot
  (`role`, then node id, then `co-agent`), terminal name, launch status,
  accepted report, reminder count and time;
- the latest `progress` update: `running`, `blocked`, or `waiting`;
- the run result: whether the node settled while its attempt row stayed open on
  a recorded worker, which means the node retained it for the rest of the run.
  A terminal run has no such worker: cleanup closes it.

An accepted report decides the worker state first, then a durable `closed` or
`ambiguous` launch status, then the latest progress status. A node with no
attempt row and no progress renders `pending` rather than a guessed worker.

`agentStatus` and `turn` are deferred fields in the projection. No publisher
sets them today, so the viewer reads `null`; do not claim that backend agent
status or a turn number is shown.

## Operator command for retained and ambiguous attempts

`pi-workflows co-agent` is the operator surface for attempt rows. It is a thin
client of the run protocol: the workflow server reads and writes the
`co_agent_attempts` row, and the operator's own client asks the terminal backend
for evidence. No command starts, interrupts, kills, or messages a worker.

```bash
pi-workflows co-agent list [runId] [--open] [--json]
pi-workflows co-agent close <runId> <nodeId> [attemptId] [--reason <text>] [--json]
pi-workflows co-agent adopt <runId> <nodeId> <attemptId> --backend <terminal> --yes [--json]
pi-workflows co-agent retry <runId> <nodeId> <attemptId> [--reason <text>] --yes [--json]
```

`list` prints one header per run — run id, run status, open attempt count, and
whether the terminal run's participant inbox is unblocked — and then one line
per attempt: node, attempt id, launch status, terminal name, backend id,
orchestrator key, accepted report state, reminder count, and the `retained`,
`ambiguous`, `closed`, and `closable` facts. `retained` means the run is terminal
and terminal-run cleanup could not settle that row, so its worker may still be
live. The last reminder time, the stored
error, and the close refusal each get their own indented line. Without `runId`
the command reads every run and prints only runs that hold a matching attempt;
`--open` drops closed rows; `--json` prints the receipts exactly as the server
returned them, as one array with one receipt per run.

`close` marks one row `closed`. It requires the run and node, and the attempt id
when a node has more than one row; without an attempt id it closes the newest
row of that node. The reason defaults to `closed by operator`, and an earlier
stored error stays readable inside that reason. The receipt reports whether the
row was already closed, the open attempt count, whether the inbox is now
unblocked, the run's participant inbox key, and the terminal and backend
identity with the limit repeated: if that worker is still live, close it in its
terminal backend.

`adopt` binds the live terminal the operator named to the exact attempt. The
operator client asks the backend for that backend id and refuses unless the
terminal reports `live` and its name is the stored spawn name or carries the
attempt hash. It then reads both listing scopes and refuses while a second live
terminal matches the same attempt hash, because binding one of several live
workers would leave an unmanaged duplicate; a duplicate the backend reports as
`finished` or `killed` is not a second live worker.

The server re-applies the same identity rule and additionally refuses a live run
claim, an attempt that already holds an accepted report, a different worker on
an attempt that already records one, and a backend id that another attempt
already records. Adopt binds a `launching`, `ambiguous`, or `closed` row. A
`launched` or `adopted` row that already records the observed backend id is a
reported no-op: it reports `alreadyAdopted`, keeps its launch status, and writes
nothing, so a confirmed runtime spawn is never relabelled as an operator
adoption. A `launched` or `adopted` row that records a _different_ worker is
refused instead.

The row becomes `adopted` with the observed backend id, terminal name, and child
inbox key, and one `co_agent_operator_adopted` run event records the previous
launch status, backend id, terminal name, inbox key, and error together with the
new identity, the observation time, and `operator: true`. The inbox key is not a
client field: the server keeps the key the row already records for this backend
id, and derives one from the observed terminal only when the row has none. A
worker resolves its inbox key once, from the name it was spawned under, so a
worker renamed afterwards still drains the recorded mailbox; runtime recovery
prefers the recorded key for the same reason. Repeating the same adopt reports
`alreadyAdopted` and writes nothing. The receipt schema is
`pi-workflows.co-agent-adopt-receipt.v1`, and it names the inbox key the row now
records.

`retry` settles a proved-dead attempt so the next resume creates a fresh node
attempt and a fresh deterministic worker name. It is allowed only for a
`launching`, `ambiguous`, or `closed` row on an unclaimed run with no accepted
report. The operator client checks both transport scopes (`children` and
`co-agents`) and sends every terminal that matches the attempt identity. The
server refuses unless both scopes are present and every candidate is provably
gone (`finished` or `killed`); a live, unknown, or unreadable worker refuses
instead, and so does a proof observed _before_ the row's last recorded
transition, because a replayed probe does not describe the state it would
settle.

The row becomes `closed` with a reason that names the evidence. The default
reason mirrors `close`: `retried by operator; earlier error: <row error>; no live
worker proved (...)`, so the diagnostic that blocked the node survives the
retry. An explicit `--reason` replaces the row text, and the receipt and the
`co_agent_operator_retried` run event still carry `previousError` alongside the
complete worker proof and `operator: true`. Repeating a retry on a closed row
reports `alreadySettled` and writes nothing. The receipt schema is
`pi-workflows.co-agent-retry-receipt.v1`.

`adopt` and `retry` both require `--yes`. Without it the command prints the run,
node, attempt, stored terminal, recorded backend, and requested backend from one
read-only `coAgent.list`, then refuses without contacting the terminal backend or
asking the server to write. `--json` prints the receipt exactly as the server
returned it. A retry's `--json` output is one
`pi-workflows.co-agent-retry-output.v1` object: `{ schema, receipt, purge }`.
`adopt` accepts no `--reason`: an adoption records no failure of its own, and
the flag is refused instead of being dropped. `retry` accepts `--reason`.

A close or retry also removes the run's participant inbox when its receipt says
nothing blocks it any more — the run is terminal and no open row is left. The
engine normally settles every row itself at the terminal transition, so the
operator command is the path for a row that survived it: a worker that could not
be closed, or a row of a run that ended before its workers were settled.
Repeating `close` or `retry` on the same row is the purge retry: it reports
`alreadyClosed` or `alreadySettled`, writes nothing to the row, and attempts the
purge again.

`close` does not stop the worker. It marks a durable row, so a worker that is
still live keeps running and can recreate the participant inbox after a purge.
When the receipt says the worker is still live, close it in its terminal backend
first and then repeat the `close` command to purge the recreated mailbox.

The operator command's own client opens the transport state root, so its
backend probe and purge run through the `pi-co-agent` API, and the purge outcome
is part of the output: `purged`, `skipped` with the reason, or `failed` with the
error. A skip never reads as a purge, and a purge never runs while another
attempt could still report. Outside operator commands the server opens the
transport only for terminal cleanup or cancellation reconciliation of a run
that durably recorded co-agent attempts; ordinary runs and operator commands do
not load it.

### Exact safety limits

- An operator write is refused while a runner holds a _live_ run claim. One
  shared predicate decides that in the server rule and in the store
  transaction, and it reads the lease the way claim acquisition does: an owner
  whose `expires_at` has passed is not a claim, so the crash case adopt and
  retry exist for stays repairable. A lease with an owner and no expiry is still
  a claim. The refusal names the owner, the expiry, and the next step.
- A close is refused while the run is not terminal and the row carries a worker
  (`launching`, `launched`, or `adopted`). Only `launched` and `adopted` record a
  confirmed worker; `launching` is a launch intent or a crashed spawn. Any of
  them may still report into the attempt and its node may still accept the
  report, so closing would silently disable a working node. Finish or cancel the
  run, or close the worker in its backend, and close the row afterwards.
- An `ambiguous` row is always closable: the runtime adopted and killed nothing,
  so the row is evidence that only blocks a later attempt.
- A row on a terminal run is closable whatever its launch status, including a
  `launching` row that a crashed runner left behind.
- Closing an already closed row reports `alreadyClosed` and writes nothing. It is
  a reported no-op, never a silent one.
- Adopt requires a live terminal whose name matches the stored name or the
  attempt hash, and no second live terminal matching the same attempt. A
  finished, killed, unknown, or foreign terminal refuses, and a backend id
  already recorded by another attempt refuses as cross-attempt adoption. The
  command never spawns, kills, or messages a worker.
- Retry requires complete proof from both transport scopes, every candidate
  provably gone, and a proof observed at or after the row's last recorded
  transition. A live, unknown, partially read, or stale worker refuses. Retry
  settles the row only; it never spawns a replacement, kills a worker, or
  duplicates an attempt. The next resume creates the fresh attempt.
- The close, adopt, and retry writes change only the durable row and its run
  event. The inbox purge runs after a close or retry in the operator client, and
  only when the receipt reports the run terminal with no open attempt row left;
  another open attempt, a non-terminal run, a missing transport package, or a
  purge error all leave the mailbox in place and say so in the output. The
  operator command never runs a backend command, and the engine's
  terminal-transition cleanup (or the server fallback for server-driven
  cancellation) still applies its liveness probe when it runs first.

### HCO-80 review notes

- N1 (a cross-attempt adoption update is labelled `action: "spawn"`): the
  operator command reads attempt rows, not run events, so it neither shows nor
  fixes that label. Left open.
- N2 (`probeOpenAttempt` treated any `getTerminal` error as gone): closed by
  HCO-155. The probe no longer decides anything: terminal-run cleanup closes a
  row with a recorded backend id and lets `close` decide, because `close` is
  idempotent and succeeds for a terminal that is finished, killed, or unknown.
  A failed close keeps the row open and the mailbox in place, and terminal
  recovery on an unanswerable probe also keeps its row open rather than closing
  it.
- N3 (`coAgentUsed` is process history): unchanged. A run resumed after its
  co-agent node replayed still skips cleanup in that process. The close removes
  the blocking row, but it cannot make the engine run a cleanup it does not
  attempt.
- N4 (an unknown state is treated as provably gone, and a settled retained row
  can replay for a new attempt): HCO-95 closes this through the operator surface.
  Adopt refuses a name that does not carry the attempt identity and a backend id
  another attempt records. Retry refuses any candidate state that is not
  `finished` or `killed` and any partial scope answer, so an unknown state is
  never proof. Repeating a retry on a closed row reports `alreadySettled` and
  writes nothing.

## Other current limits

- Workers are local. The node has no remote-target field; the durable inbox
  state root is machine-local, so a remote worker cannot report.
- Completion is report-only. There is no `completion: "exit"` policy; a clean
  exit without a report is a missing report, not success.
- Graph execution is sequential. The runtime creates one orchestrator per node
  execution and does not yet dispatch parallel co-agent siblings through a
  shared per-run orchestrator.
- A worker kept by `workerRetention` is not interrupted when its terminal report
  is accepted; retention deliberately leaves it for inspection while the run is
  active. The terminal run then closes it. Use `never` when the worker should
  stop as soon as its result is accepted.
- The node never creates a worktree and never pins the directory durably.
  Choose `projectCwd` explicitly; use a resolver when it comes from the run
  input or an earlier node.
- Adopt binds an existing live worker; it does not start one. Retry settles a
  dead row; the next resume starts the fresh worker. A recovery blocker's text
  names both commands, and a node with `recovery: "idempotent"` still launches
  automatically when policy allows it.
- An aborted co-agent node gets a bounded cleanup grace,
  `coAgentAbortCleanupGraceMs`, 60 seconds by default, because a real backend
  needs seconds to interrupt and close. When it expires, the run still goes
  terminal and a `co_agent_cleanup_incomplete` update records the grace and the
  attempt; no close is recorded that did not happen. A backend interrupt plus
  close that lands after the grace leaves the attempt row open in that window,
  and a caller that closes the store before the late close arrives loses the
  `co_agent_closed` record and its run-inbox purge. See
  [Retention and cancellation](#retention-and-cancellation) for the full rule,
  and the `cancel-timeout` scenario in
  [`examples/co-agent-e2e/README.md`](../examples/co-agent-e2e/README.md), which
  waits for the durable row instead of asserting on the window.

## Built-in examples

- `co-agent-minimal` is discoverable. It starts one worker on one task in the
  run's project directory, or in the optional absolute existing `projectCwd`
  input, has no worker skill, keeps the worker on failure, and returns the
  accepted report state, message, and optional data.
- `co-agent-reviewed` is deliberately non-discoverable. Start it by the exact
  ref `builtin:co-agent-reviewed`. It shows a `validate` callback,
  `onMissingReport: "fail"`, read-only tools, and an explicit failure branch.

Both built-ins require the co-agent runtime dependency described above. Their
worker prompts use `workflow_status`; the node contract and report rules are the
same for hand-written workflows. The operator-facing `build` workflow composes
four sequential co-agent nodes against one project directory; see
[the build workflow](WORKFLOWS.md#built-in-build).

## Interactive E2E scenarios

The manual live suite for this contract lives in
[`examples/co-agent-e2e/`](../examples/co-agent-e2e/README.md). Nine
non-discoverable scenario workflows cover the sequential shapes that can run
today: plan → three sequential developers → reviewer, a valid and an invalid
report contract, an idle worker with two reminders then failure, cancel and
timeout mid-run, runner restart with adoption, a `workerRetention: "always"`
worker closed by the terminal run and then read through
`pi-workflows co-agent list/close`, a nested coordinator that spawns its own two
workers, two concurrent runs with separate participant inboxes, and two child
sessions whose conversations are captured, rendered in `piw`, resumed outside
the workflow, and kept isolated. Parallel co-agent fan-out inside one run is
listed but blocked by HCO-85: graph execution is still sequential.

```bash
npm run build
node scripts/live-e2e-co-agent.mjs --list-scenarios
node scripts/live-e2e-co-agent.mjs --model PROVIDER/MODEL --scenario report-contract
node scripts/live-e2e-co-agent.mjs --model PROVIDER/MODEL --scenario all
```

The scenario code is transport-agnostic: the live harness supplies the real
backend, model, stores, and shipped CLI, while `test/co-agent-e2e-scenarios.test.ts`
runs the same scenario functions against a scripted fake transport over a real
`InboxStore` and `WorkflowRunStore`. So the automated suite proves the paths
without a model or a terminal, and the live run proves the transport. Without
`--scenario`, the script still runs the four original transport phases.

## Verification

The test matrix covers, by contract area:

- **Skill paths**: shape rejection at definition time, absolute and
  `projectCwd`-relative resolution, the standalone Markdown form, `..`
  rejection, duplicate resolved paths, filesystem probe failures that keep the
  node/entry/path/violation text, static validation at start and
  `workflow validate` with a node-scoped `invalidNodeField` diagnostic,
  pre-launch resolution for a resolver with no worker and no `launching` row,
  a resolver directory that does contain its relative skill, and the composed
  node projection.
- **Report contract**: the three states (typed, message-only, undeclared) on
  the child bridge, the engine, and the replay path; `undefined` versus `null`
  `data`; the child environment sentinel and prompt; and the `workflow_status`
  description, which advertises structured `data` only for a typed contract.
- **Role fallback**: an authored `role`, then the node id, then the neutral
  `co-agent` label, in the progress projection and the node view.
- **Runtime**: spawn with and without skills, tool defaults and unions, every
  report state, validator rejection, first-report-wins, duplicate delivery,
  malformed reports, missing-report reminders and exhaustion, cancellation,
  timeout, retention policies, adoption of live and finished workers,
  ambiguity, manual and idempotent recovery, cross-attempt adoption, concurrent
  runs, runner-protocol store calls, the child bridge, the viewer projection,
  the terminal inbox cleanup, and the HCO-80 operator surface: list filters and
  fields, an operator close that unblocks the open-attempt query, a refused
  close for a running attempt and for a claimed run, idempotent close receipts,
  and the text and JSON output.

A real end-to-end run needs a configured `pi-co-agent` backend and an
authenticated worker model. That live check is a manual validation step, not
part of the automated unit suite.
