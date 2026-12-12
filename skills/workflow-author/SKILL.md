---
name: workflow-author
description: Use when writing, scaffolding, or fixing a pi-workflows `.workflow.ts` definition before it is started — copying the authoring template, adding a co-agent node with a typed report contract, a base branch and skill-path rules, a terminal path, and a focused test, then validating it and making the single start call.
compatibility: Requires the pi-workflows extension. A workflow with a co-agent node also requires the co-agent runtime and a configured terminal backend.
---

# Workflow author

Write a complete workflow file, then validate it, then start it once. Do not author by starting a run and reading the failure.

Copy [examples/workflows/authoring-template.workflow.ts](../../examples/workflows/authoring-template.workflow.ts) into the project as `<name>.workflow.ts` and replace the `replace-me` values. Copy the focused test scaffold [examples/workflows/authoring-template.test.ts](../../examples/workflows/authoring-template.test.ts) next to it, set its `WORKFLOW_FILE` constant to the new file name, and run it with your Vitest suite (adapt its three test-runner imports for another runner): it imports only the `@hacooke/pi-workflows-parallel` public API. The template already contains the typed input parser with `task`, `projectCwd`, `baseBranch`, `scope`, and `authority`, a co-agent node with `reportSchema` and `reportExample`, the prompt function, the optional `role`, and one explicit terminal path.

## Start the workflow

Author and validate first. List workflows only when you must confirm which refs exist. When the file validates, build the complete input before starting and call `workflow` with `action: "start"` exactly once. Do not rely on later turns to repair omitted fields.

The template's input has five fields. Derive each one from the conversation:

- `task`: Required. The concrete change and the behaviour that must be true afterwards, plus inherited user and repository constraints. Keep it about the change, not about another directory.
- `projectCwd`: Required. Absolute path of the existing directory the worker must use. Resolve a relative name against the session project directory before sending it. A relative path, a path with a `..` segment, a missing directory, or a file is rejected before any worker starts.
- `baseBranch`: Required. The branch the work starts from, as it exists in `projectCwd`. Derive it from the conversation, or from the repository's checked-out or default branch when the user did not name one. Never leave a commit-capable worker to choose a base branch.
- `scope`: Required. One concrete sentence naming the allowed repository, the allowed edit and test actions, and the files or modules in scope. It must exclude unrelated repositories and actions the user did not authorize. A repository path alone is not a scope.
- `authority`: Optional object with `commit`, `push`, `openPullRequest`, `merge`, `release`, and `deploy`. Every field defaults to `false`, which is the safe default. Set a field to `true` only when the user explicitly granted that action in this conversation. Never infer remote or merge authority from a build request.

Replace the example values with facts from the conversation:

```json
{
  "action": "start",
  "workflow": "/absolute/path/to/project/my.workflow.ts",
  "input": {
    "task": "Reject an empty parser value with a clear error instead of returning null, and cover the behaviour with a focused test.",
    "projectCwd": "/absolute/path/to/project",
    "baseBranch": "main",
    "scope": "Only /absolute/path/to/project. Allowed: edit src/parser.ts and test/parser.test.ts, run the parser test. Forbidden: other repositories, dependency changes, commit, push, pull request, merge, release, deploy.",
    "authority": {
      "commit": false,
      "push": false,
      "openPullRequest": false,
      "merge": false,
      "release": false,
      "deploy": false
    }
  }
}
```

When this skill is loaded inside a workflow step, complete that step. Do not start a nested workflow. Do not start a second run of the same workflow for the same task while one is active.

## Authoring loop

1. Copy the template and rename the workflow, the nodes, the input type, and the `replace-me` values.
2. Keep the shape the template already has. Every co-agent node keeps a typed `reportSchema` with `reportExample`, or declares the explicit message-only opt-out `reportSchema: null`. A node with neither is a definition error, not a silent fallback.
3. Add or remove nodes and edges until every node is reachable from `startAt` and at least one node has no outgoing edge. A workflow mounted by another workflow must also name its terminal nodes in `exits`.
4. Validate. Fix every error; a warning does not block a start, but read it.
5. Add a `skills` field only when the worker needs a skill that already exists. An entry is a filesystem path, never a skill name: a directory containing `SKILL.md`, or one Markdown skill file. The template ships no skill path on purpose, because a placeholder that exists nowhere would fail only once the worker launches. Remove the field again when the worker needs no skill.
6. Add an `extensions` field only when the worker needs a Pi extension that already exists, most often a provider extension the node's `model` needs. An entry is a filesystem path, never a package name: an extension file or a directory containing one, absolute or relative to the resolved `projectCwd`. The worker never inherits the user's default extensions, so a provider that only an extension authenticates must be named here.
7. Start once, with the complete input.

## Validate before start

Use the `workflow` tool with `action: "validate"`, or the same check from a terminal:

```bash
pi-workflows workflow validate ./my.workflow.ts --input-json @input.json
```

Validation reports every structural authoring fault the shared graph collector yields, with a stable code, the offending node, and the offending field. `start` and `validate` run the same collector: `validate` reports every fault, and starting a run throws the first. A composition or definition fault stops the report there; otherwise the report also names every unusable static `projectCwd`, skill path, and extension path, one diagnostic per node. A `projectCwd` resolver is checked before the worker starts, because only the run knows the directory. Warnings never fail the check. The test scaffold at [examples/workflows/authoring-template.test.ts](../../examples/workflows/authoring-template.test.ts) runs the same check through `validateWorkflowRef` and asserts the result is clean, which is the fastest check while editing.

Codes you will meet most:

- `invalidNodeField` on `reportSchema`, `reportExample`, `validate`, `skills`, `extensions`, `projectCwd`, or `allowedTools` — a co-agent report contract, node field, worker directory, skill path, or extension path is missing or malformed.
- `duplicateNodeId` — an include mount name collides with a node id.
- `unknownNodeReference`, `missingStartNode`, `multipleOutgoingEdges` — an edge or `startAt` names no node, or one node declares two outgoing edges.
- `unreachableNode` — a node no path from `startAt` reaches; one diagnostic per node.
- `missingTerminalExit`, `invalidExit` — a mounted workflow has a terminal node without a named exit, or an exit names a non-terminal node.
- `invalidInput` — your own input parser rejected the supplied input.
- `coAgentReportReadWithoutData` — a warning: a node reads a report field such as `.summary` or `.findings` straight off a co-agent node output instead of off its `.data`. Fix it before starting the run.

## Node contract rules

- **Report contract.** `reportSchema` is a small JSON Schema subset (`type`, `properties`, `required`, `additionalProperties: false`, `enum`, `items`, `minItems`, `maxItems`, `minLength`, `maxLength`, `minimum`, `maximum`, `pattern`, `allOf`, `if`/`then`). `reportExample` is guidance shown to the worker and must itself satisfy the schema. `validate` runs on the accepted data and needs a typed schema; it is rejected on a message-only node. Read [docs/CO_AGENT.md](../../docs/CO_AGENT.md) for the full contract.
- **Report envelope.** A co-agent node's output is the whole result envelope `{ schema: "pi-workflows.co-agent-result.v1", state, message, data?, worker }`, not the report. `reportSchema` describes `data` only, so a later node unwraps `.data` with the type exported from the package entry point. Reading a report field off the envelope returns `undefined` and then fails inside a downstream prompt:

  ```typescript
  import type { CoAgentNodeResult } from "@hacooke/pi-workflows-parallel";

  // Right: the report lives in `.data`.
  use: compute({
    run: ({ outputs }) => (outputs.plan as CoAgentNodeResult).data as { summary: string },
  }),

  // Wrong: `summary` is inside `.data`, so this is `undefined` at run time.
  use: compute({ run: ({ outputs }) => (outputs.plan as { summary: string }).summary }),
  ```

  Lint reports this read as the warning `coAgentReportReadWithoutData`. Do not add a second output shape or an accessor to work around it.

- **Skill paths.** A skill entry is a filesystem path, never a skill name: a directory containing `SKILL.md`, or one Markdown skill file. A relative path resolves against the node's resolved `projectCwd`; no entry may contain a `..` segment, and the same skill may not be listed twice. A static `projectCwd` and its skill paths are checked by `validate` and before a start; a `projectCwd` resolver is checked before the worker starts, because only the run knows the directory.
- **Extension paths.** An extension entry is a filesystem path, never a package name: a Pi extension file, or a directory containing one. A relative path resolves against the node's resolved `projectCwd`; no entry may contain a `..` segment, and the same extension may not be listed twice. The worker loads the bridge, then the environment allowlist `PI_WORKFLOWS_CO_AGENT_EXTENSIONS`, then these entries, deduplicated by resolved path. A worker never inherits the user's default extensions, so a provider that only an extension authenticates must be named here.
- **Role.** `role` is an optional display label for progress and the viewer. It is not a capability, it is never inserted into the worker prompt, and omission falls back to the node id.
- **Timeouts and bounds.** Set an explicit `timeoutMs` on model and shell work and `maxSteps` on the workflow. Never leave an unbounded loop.
- **Purity.** Keep `compute` pure. Put external effects in agent, function-action, or shell-action nodes.

## What validation does not check yet

Three rules need a declared contract that the definition does not carry, so lint does not guess them from callback bodies:

- an input field a node reads but the parser does not accept;
- a node report that no downstream node or terminal summary consumes;
- authority that contradicts itself.

Check those by reading your own parser, edges, and prompt functions. See the authoring section of [docs/WORKFLOWS.md](../../docs/WORKFLOWS.md). The one callback-source rule lint does run is the narrow `coAgentReportReadWithoutData` warning above, because that read is accepted by every other check and then fails at run time.

## Test the workflow

Start from the shipped scaffold at
[examples/workflows/authoring-template.test.ts](../../examples/workflows/authoring-template.test.ts),
which is copy-ready and imports only public API. A workflow definition earns a
focused test next to the code it ships with:

- validate the file and assert no diagnostics;
- run the non-worker nodes through the engine with a scripted executor, one case per route and one case per failure, and assert a co-agent node at the definition level: its report contract, its resolved skill path, its prompt, and its timeout. A real worker belongs to the manual live suites;
- cover a retry, a checkpoint, a timeout, or a cancellation only when the workflow declares one.

Never spawn a real terminal, call a real model, or write outside a temp directory in an automated test. The real-model and real-terminal suites are manual.
