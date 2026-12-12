---
name: co-agent-minimal
description: Use when the user asks to delegate one bounded task to a single co-agent worker through pi-workflows, to test or demonstrate the co-agent node type, or to run the built-in co-agent-minimal workflow. Starts the workflow with one task string and an optional worker directory, and completes on the worker's terminal report.
compatibility: Requires pi-workflows with the co-agent node runtime and a configured co-agent backend. The runtime dependency is published as @hacooke/pi-co-agent 0.3.0; a co-agent start fails clearly when the package cannot load.
---

# Co-agent minimal

Start the built-in `co-agent-minimal` workflow to run exactly one co-agent worker in the run's project directory, or in one explicit existing directory such as a worktree. The worker does the stated task with normal Pi tools and reports progress through the `workflow_status` tool until it sends one terminal report.

This workflow is a minimal demonstration of the co-agent node type. Use it for bounded single-worker delegation, not multi-step engineering work.

If the co-agent runtime dependency cannot load, the start fails with a runtime-unavailable error. Report that blocker to the user instead of retrying, inventing success, or claiming the delegation ran.

## Start the workflow

When no workflow is active, list workflows only when you must confirm that `co-agent-minimal` is available. Build the complete input before starting, then call `workflow` with `action: "start"` exactly once. Do not rely on later turns to repair omitted fields.

The public input has two fields:

- `task`: Required. Put the complete task here: the concrete change and test scope, allowed and forbidden files, the base branch, and inherited user and repository constraints. State explicitly which edit, test, commit, push, pull-request, merge, release, and deployment actions the worker may take. Commit, push, pull-request, merge, release, and deployment authority default to false when absent. When one task is clear, derive a narrow scope instead of asking the user to restate it; exclude consequential actions the user did not authorize.
- `projectCwd`: Optional. Absolute path of an existing directory the worker must run in, such as a worktree the user named or an earlier step created. Derive it from the conversation and resolve a relative name against the session project directory before sending an absolute path. Omit it to use the run's project directory, which is the safe default. Never invent a path: when the directory is unknown, omit the field and say the worker runs in the session project. A relative path, an empty path, a path with a `..` segment, a missing directory, or a file is rejected before any worker starts, with the node, the field, the resolved value, and the rule it broke.

Do not name another working directory in `task`: the field that changes where the worker runs is `projectCwd`.

Do not send any other field. The workflow passes no skill to the worker; the node prompt is the worker instruction.

Replace the example values with facts from the conversation:

```json
{
  "action": "start",
  "workflow": "co-agent-minimal",
  "input": {
    "task": "Inspect the build configuration in this project and report which checks run on commit. Read-only: do not edit files, run mutating commands, commit, push, open pull requests, merge, release, or deploy."
  }
}
```

To point the worker at a worktree, add the same fields with the resolved directory:

```json
{
  "action": "start",
  "workflow": "co-agent-minimal",
  "input": {
    "task": "Fix the failing build in this worktree and run the focused tests. Allowed: edit files and run tests. Forbidden: commit, push, open pull requests, merge, release, or deploy.",
    "projectCwd": "/absolute/path/to/the/worktree"
  }
}
```

Do not start a second `co-agent-minimal` run for the same task while one is active. When this skill is loaded inside a workflow step, complete that step. Do not start a nested workflow.

## How the run behaves

- The workflow starts exactly one co-agent worker through the configured co-agent backend and waits for its terminal report. The workflow itself runs no backend command.
- The worker starts in the resolved directory, which is the run's project directory when `projectCwd` is omitted, with the default worker tools: `read`, `write`, `edit`, and `bash`, plus `workflow_status`, `message_co_agent_parent`, and `drain_inbox`.
- The worker is told to do the task completely, report progress with `workflow_status`, and finish with exactly one terminal report: `completed` with a message, or `failed` with the reason. This built-in is deliberately message-only (`reportData: "none"`), so the `workflow_status` tool rejects any `data` field and the outcome must be in the message.
- A typed co-agent node declares `reportSchema`; the same contract is appended to the worker prompt and `workflow_status` rejects `data` that breaks it, naming every failing path so the worker can retry. Every co-agent node must either declare `reportSchema` or opt out explicitly with `reportSchema: null` (authoring spelling `reportData: "none"`). A missing declaration is a definition error, never a silent fallback.
- `role` is an optional display label for progress and the viewer. It is not a capability and is never inserted into the worker prompt; omission falls back to the node id. Skill entries are filesystem paths, not names.
- The directory is resolved once per attempt from the run input, so a retried or resumed attempt derives it again instead of reusing a pinned path.
- A `completed` report completes the node. The finish step returns the reported `message` as the run output with state `completed`.
- A `failed` or `aborted` report fails the attempt and the worker is kept for inspection.
- A worker that stops without a terminal report gets at most two bounded reminders while it is live, then the node fails with a clear missing-report error. Reminders respect an active turn and stop after cancellation or an accepted report.
- The worker is removed after success and kept after failure. Retained workers are inspected or closed in the terminal backend, and `pi-workflows co-agent list [runId]` then shows the attempt. `pi-workflows co-agent close <runId> <nodeId> [attemptId]` marks a row closed and purges the finished run's inbox when nothing else can report into it. If the worker is still live and matches the attempt, `pi-workflows co-agent adopt <runId> <nodeId> <attemptId> --backend <terminal> --yes` binds it to the row. If it is provably gone, `pi-workflows co-agent retry <runId> <nodeId> <attemptId> --yes` settles the dead row; resume or restart the run to create a fresh attempt. None of these commands spawns or kills a worker, and each refuses a claimed run.

## Second example

For an example that validates the worker's structured data, fails immediately on a missing report, and routes a failed worker to an explicit failure branch, start the non-discoverable built-in `co-agent-reviewed` by its exact ref. It is not discoverable on purpose: `workflow list` and name resolution skip it, no shipped workflow composes it, and its catalog entry plus revision exist to keep the reference example startable and diffable. The exact ref and its rationale are documented here and in `docs/CO_AGENT.md`.

```json
{
  "action": "start",
  "workflow": "builtin:co-agent-reviewed",
  "input": {
    "task": "Review the error handling in this project for unhandled promise rejections and report each finding with path, severity, and summary. Read-only: do not edit files, run mutating commands, commit, push, open pull requests, merge, release, or deploy."
  }
}
```
