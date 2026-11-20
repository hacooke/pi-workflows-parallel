---
name: co-agent-minimal
description: Use when the user asks to run a co-agent worker through pi-workflows, to test the co-agent node type, or to delegate one bounded task to a Herdr-managed Pi worker that reports progress with the workflow_status tool. Starts the built-in co-agent-minimal workflow.
compatibility: Requires pi-workflows with the co-agent node type and the Herdr hc CLI.
---

# Co-agent minimal

Start the built-in `co-agent-minimal` workflow to run exactly one co-agent worker in a Herdr terminal. The worker does the stated task with normal Pi tools and reports progress through the `workflow_status` tool until it reports completion.

This workflow is a minimal demonstration of the co-agent node type. Use it for bounded single-worker delegation, not multi-step engineering work.

## Start the workflow

When no workflow is active, list workflows only when you must confirm that `co-agent-minimal` is available. Build the complete input before starting, then call `workflow` with `action: "start"` exactly once. Do not rely on later turns to repair omitted fields.

The public input has three fields:

- `task`: Required. Put the complete task, the absolute repository path, the concrete change and test scope, allowed and forbidden files, the base branch, and inherited user and repository constraints here. State explicitly which edit, test, commit, push, pull-request, merge, release, and deployment actions the worker may take. When one repository and task are clear, derive a narrow scope instead of asking the user to restate it; exclude unrelated repositories and consequential actions the user did not authorize. Commit, push, pull-request, merge, release, and deployment authority default to false when absent.
- `projectCwd`: Required. The absolute working directory the co-agent runs in. Use the repository the task targets.
- `skillPath`: Optional. Absolute path to the skill file the co-agent loads. Omit it to use the default coder skill.

Do not send any other field.

Replace the example values with facts from the conversation:

```json
{
  "action": "start",
  "workflow": "co-agent-minimal",
  "input": {
    "task": "Inspect the build configuration in /absolute/path/to/repository and report which checks run on commit. Read-only: do not edit files, run mutating commands, commit, push, or open pull requests.",
    "projectCwd": "/absolute/path/to/repository",
    "skillPath": "/home/user/.agents/skills/coder/SKILL.md"
  }
}
```

Do not start a second co-agent-minimal run for the same task while one is active. When this skill is loaded inside a workflow step, complete that step. Do not start a nested workflow.

## How the run behaves

- The workflow spawns exactly one co-agent in a Herdr terminal and waits for its `workflow_status` report.
- The co-agent reports progress with `workflow_status` and finishes by reporting state `completed` with a summary message. A `failed` report, a missing report, or a killed terminal fails the attempt.
- The run has two steps: the co-agent step, then a compute step that returns the co-agent's reported status and message as the final output.
- The worker's tools are limited to `read`, `write`, `edit`, `bash`, and its own `workflow_status` reporting tool. It cannot call the `workflow` tool to submit results.
- On success the Herdr pane is kept; on failure the run stops for manual recovery. Restart the run explicitly when the user asks for a fresh attempt.
