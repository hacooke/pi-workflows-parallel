---
name: co-agent-minimal
description: Use when the user asks to delegate one bounded task to a single co-agent worker through pi-workflows, to test or demonstrate the co-agent node type, or to run the built-in co-agent-minimal workflow. Starts the workflow with one task string and completes on the worker's terminal report.
compatibility: Requires pi-workflows with the co-agent node runtime (HCO-74) and a configured co-agent backend. The node contract and this workflow ship before that runtime, so a start currently fails with a clear runtime-not-available error.
---

# Co-agent minimal

Start the built-in `co-agent-minimal` workflow to run exactly one co-agent worker in the workflow's project directory. The worker does the stated task with normal Pi tools and reports progress through the `workflow_status` tool until it sends one terminal report.

This workflow is a minimal demonstration of the co-agent node type. Use it for bounded single-worker delegation, not multi-step engineering work.

Release gate: the co-agent node runtime (HCO-74) does not ship yet. Until it lands, a start fails with `co-agent node and its runtime is not available yet`. Report that blocker to the user instead of retrying, inventing success, or claiming the delegation ran.

## Start the workflow

When no workflow is active, list workflows only when you must confirm that `co-agent-minimal` is available. Build the complete input before starting, then call `workflow` with `action: "start"` exactly once. Do not rely on later turns to repair omitted fields.

The public input has one field:

- `task`: Required. Put the complete task here: the concrete change and test scope, allowed and forbidden files, the base branch, and inherited user and repository constraints. State explicitly which edit, test, commit, push, pull-request, merge, release, and deployment actions the worker may take. Commit, push, pull-request, merge, release, and deployment authority default to false when absent. When one task is clear, derive a narrow scope instead of asking the user to restate it; exclude consequential actions the user did not authorize.

Do not name a repository path or another working directory in `task`. The worker always runs in the workflow's project directory, and this input cannot change that, so a task that implies a different checkout is a silent mismatch. When the work belongs to a different repository, tell the user this workflow runs in the session project instead of delegating.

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

Do not start a second `co-agent-minimal` run for the same task while one is active. When this skill is loaded inside a workflow step, complete that step. Do not start a nested workflow.

## How the run behaves

These are the runtime behaviors after HCO-74 lands. Until then the first step fails with the runtime-not-available error above.

- The workflow starts exactly one co-agent worker through the configured co-agent backend and waits for its terminal report. The workflow itself runs no backend command.
- The worker starts in the workflow's project directory with the default worker tools: `read`, `write`, `edit`, and `bash`, plus `workflow_status`, `message_co_agent_parent`, and `drain_inbox`.
- The worker is told to do the task completely, report progress with `workflow_status`, and finish with exactly one terminal report: `completed` with a message and optional structured data, or `failed` with the reason.
- A `completed` report completes the node. The finish step returns the reported `message` and optional `data` as the run output with state `completed`.
- A `failed` or `aborted` report fails the attempt and the worker is kept for inspection.
- A worker that stops without a terminal report gets at most two bounded reminders while it is live, then the node fails with a clear missing-report error. Reminders respect an active turn and stop after cancellation or an accepted report.
- The worker is removed after success and kept after failure. Restart the run explicitly when the user asks for a fresh attempt.

## Second example

For an example that validates the worker's structured data, fails immediately on a missing report, and routes a failed worker to an explicit failure branch, start the non-discoverable built-in `co-agent-reviewed` by its exact ref. It is not discoverable on purpose: `workflow list` and name resolution skip it, no shipped workflow composes it, and its catalog entry plus revision exist to keep the reference example startable and diffable until the contract docs present it.

```json
{
  "action": "start",
  "workflow": "builtin:co-agent-reviewed",
  "input": {
    "task": "Review the error handling in this project for unhandled promise rejections and report each finding with path, severity, and summary. Read-only: do not edit files, run mutating commands, commit, push, open pull requests, merge, release, or deploy."
  }
}
```
