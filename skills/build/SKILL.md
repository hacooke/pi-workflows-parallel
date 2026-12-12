---
name: build
description: Use when the user asks to build, implement, fix, test, and review a scoped code change in one repository through pi-workflows, or to run the built-in build workflow. Starts one Plan→Implement→Test→Review run with isolated co-agent workers, two verified-human gates, and a local-only commit option.
compatibility: Requires pi-workflows, the co-agent node runtime, and a configured co-agent backend. V1 is local-only and never pushes, opens a pull request, merges, releases, or deploys.
---

# Build

## Start the workflow

Use the built-in `build` workflow for one scoped change in one repository. When no workflow is active, list workflows only when you must confirm that `build` is available. Build the complete input before starting, then call `workflow` with `action: "start"` exactly once. Do not rely on later turns to repair omitted fields.

This workflow runs one plan step, an optional human plan gate, an implementation step, an independent test step, a review step, and a verified-human acceptance gate. A failed test, a change request, or a person's `changes` answer repairs the same working tree within the declared bound. It does not create a branch or worktree, and it does not push, open a pull request, merge, release, or deploy.

Derive a narrow scope from the conversation when one repository and task are unambiguous. Do not ask the user to restate facts that are already clear. A repository path alone is not a scope.

The public input has eight fields:

- `task`: Required. The concrete change to make and the behaviour that must be true afterwards. Include inherited user and repository constraints. Keep it about the change, not another directory.
- `projectCwd`: Required. Absolute path of the existing directory the workers must use. Prefer a dedicated worktree when one is already open for this task; otherwise use the repository checkout. The workflow never creates a worktree. Resolve a relative name against the session project directory before sending it. A relative path, a path with a `..` segment, a missing directory, a file, or a directory that is not inside a git work tree is rejected before any worker starts.
- `baseBranch`: Required. The branch or ref the reviewer compares against and the plan is written against, such as `main` or `origin/main`. It must already resolve to a commit in `projectCwd`; a typo is rejected at start instead of silently weakening the review.
- `scope`: Required. One concrete sentence naming the allowed repository, the allowed edit and test actions, and the files or modules in scope. It must exclude unrelated repositories and actions the user did not authorize. Both the implementation and the review are held to it.
- `authority`: Optional object with `commit`, `push`, `openPullRequest`, `merge`, `release`, and `deploy`. Every field defaults to `false`. Only `commit` may be `true`, and it means one local commit after the human acceptance gate. V1 rejects `push`, `openPullRequest`, `merge`, `release`, and `deploy` when they are `true` instead of pretending to perform them; leave them `false` and start a separate authorized step for those actions. Do not infer commit or remote authority from a build request.
- `requirePlanApproval`: Optional boolean, default `true`. When true, a person approves or replans the plan before any edit. Use `false` only when the user explicitly wants the plan to proceed without a human gate.
- `maxRepairRounds`: Optional integer from `0` through `5`, default `2`. The bound counts rounds, not node visits: it covers the plan gate's `replan` rounds and each of the verification and review loops, so it allows that many person-requested replans and that many failed rounds per loop. A person's `changes` answer at the acceptance gate counts as a review round. A loop that exceeds its bound completes with a `blocked` report that names the real round counts, and accepted work stays uncommitted.
- `nodeTimeoutMinutes`: Optional integer from `1` through `480`, default `30`. It applies to each isolated worker.

Do not send any other field. Unknown fields are rejected, not ignored.

Replace the example values with facts from the conversation:

```json
{
  "action": "start",
  "workflow": "build",
  "input": {
    "task": "Reject an empty parser value with a clear error instead of returning null, and cover the behaviour with a focused test. Keep the existing public API.",
    "projectCwd": "/absolute/path/to/repository",
    "baseBranch": "main",
    "scope": "Only /absolute/path/to/repository. Allowed: edit src/parser.ts and test/parser.test.ts, run the parser test and the repository check command. Forbidden: other repositories, dependency changes, commit, push, pull request, merge, release, deploy.",
    "authority": {
      "commit": false,
      "push": false,
      "openPullRequest": false,
      "merge": false,
      "release": false,
      "deploy": false
    },
    "requirePlanApproval": true,
    "maxRepairRounds": 2,
    "nodeTimeoutMinutes": 30
  }
}
```

Set `authority.commit` to `true` only when the user explicitly asked for a local commit after acceptance. Never set the other authority fields to `true`; the workflow rejects that input and no run is created.

When this skill is loaded inside a workflow step, complete that step. Do not start a nested workflow. Do not start a second `build` run for the same directory while one is active: every worker edits the same working tree. Separate concurrent builds need separate `projectCwd` directories, such as separate worktrees.

## How the run behaves

- The planner is a co-agent worker with read-only tools. It returns structured `summary`, `steps`, `files`, `tests`, and `risks` data, and it cannot edit the repository.
- When plan approval is required, the run pauses at a protected human decision with the choices `continue`, `replan`, and `stop`. The model-facing workflow tool cannot answer this gate. `continue` and `stop` accept the bare word; `replan` needs instructions, so answer with exact JSON:
  `/workflow answer <requestId> '{"choice":"replan","input":{"instructions":"Add a rollback step."}}'`
  `replan` returns to the planner within `maxRepairRounds` person-requested replans. A replan beyond that bound completes with a `plan-blocked` report that quotes the instructions the person asked for and carries the plan it stopped at; nothing was implemented.
- The implementer edits only inside `projectCwd`. It receives the approved plan plus any exact verification failures, review findings, or human change instructions from earlier rounds, and reports every file the run changed.
- The tester runs the plan's tests and the repository's relevant checks with read-only tools. Its report lists every exact command and exit code. `passed: true` requires at least one command and exit code `0` for all of them.
- A failed verification returns to the implementer with the exact failing commands, within `maxRepairRounds` failed verification rounds. A passing verification never consumes a round.
- The reviewer compares the working tree with `baseBranch` and reports `approve` or `changes_requested` with path, severity, and summary findings. An approval cannot carry an `error` finding, and `changes_requested` needs at least one finding. A change request returns to the implementer within `maxRepairRounds` failed review rounds.
- After an approving review, the run pauses at the acceptance gate with the choices `accept`, `changes`, and `stop`. `accept` and `stop` accept the bare word; `changes` needs instructions, so answer with exact JSON:
  `/workflow answer <requestId> '{"choice":"changes","input":{"instructions":"Keep the error code."}}'`
  `changes` starts another implementation, test, and review round, and counts toward the same `maxRepairRounds` bound as a failed review.
- On `accept`, the run returns an accepted report. When `authority.commit` is `true`, it makes one local commit whose staged set is exactly the files the implementer reported, with a `Pi-Build-Run: <runId>` trailer. It refuses to commit and says why when a reported path is a directory, a reported path no longer exists and is not tracked, the git index already has staged changes, the staged set differs from the reported set, or `HEAD` or the branch moved after the workflow recorded them. A retried commit that finds its own trailer adopts the existing commit instead of committing twice. No other git write is performed.
- On `stop` at either gate, the run completes with a `stopped` report and performs no commit. Accepted working-tree work is preserved.
- When the repair bound is exhausted, the run completes with a `blocked` report naming the real round counts and the replan instructions, failing commands, or error findings that exhausted it. It does not commit, push, or keep retrying.
- Worker failures end the run with that worker's own error. A worker that stops without a terminal report gets the standard bounded reminders (`fail` immediately for the reviewer) and is kept for inspection on failure.

## Result data shape

The accepted result carries `schema: "pi-workflows.build-report.v1"`, `status: "accepted"`, the task, directory, base branch, scope, authority, the validated plan, implementation, verification, review, both human decisions, the commit outcome, and per-step round counts. A stopped result carries the same schema with `status: "stopped"`, `reason: "plan-stopped"` or `"review-stopped"`, the gate decision, the round counts, and every piece of evidence the run already had. A blocked result carries the same schema with `status: "blocked"`, `reason: "plan-blocked"`, `"verification-blocked"`, or `"review-blocked"`, a `repairs` object holding the declared `limit` and the real `planReplans`, `verificationFailures`, `reviewFailures`, and `humanChangeRounds` counts, a `blocker` sentence that quotes what exhausted the bound, the round counts, and the same evidence. The three exits are named `accepted`, `stopped`, and `blocked`.

## Limits and recovery

- V1 has no worktree creation, branch switching, push, pull-request creation, merge, release, or deployment. Those actions remain separately authorized work.
- One run owns one directory. Separate concurrent builds must use separate directories, and each run holds its own server runner slot while a worker is active.
- After the run ends, the normal Pi model turn explains the result within existing permission. A cancellation stops automatic continuation. Do not claim a commit, push, merge, or deployment that the report does not contain.
- If the co-agent runtime or backend is unavailable, the start or the affected node fails clearly. Report that blocker instead of retrying or inventing success.
- A worker that commits, switches branches, or creates a worktree contradicts its instructions. The workflow's own commit refuses and reports it, so read the commit reason before claiming a commit exists.
