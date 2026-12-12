---
name: build
description: Use when the user asks to build, implement, fix, test, and review a scoped code change in one repository through pi-workflows, or to run the built-in build workflow. Starts one Plan→Implement→Test→Review run with isolated co-agent workers, two verified-human gates by default, an explicit unattended mode that skips approval but not review, and a local-only commit option.
compatibility: Requires pi-workflows, the co-agent node runtime, and a configured co-agent backend. V1 is local-only and never pushes, opens a pull request, merges, releases, or deploys.
---

# Build

## Start the workflow

Use the built-in `build` workflow for one scoped change in one repository. When no workflow is active, list workflows only when you must confirm that `build` is available. Build the complete input before starting, then call `workflow` with `action: "start"` exactly once. Do not rely on later turns to repair omitted fields.

This workflow runs one plan step, an optional human plan gate, an implementation step, an independent test step, a review step, and — in the default `human` mode — a verified-human acceptance gate. A failed test, a change request, or a person's `changes` answer repairs the same working tree within the declared bound. It does not create a branch or worktree, and it does not push, open a pull request, merge, release, or deploy.

`approvalMode: "human"` is the default and the only mode that produces an accepted result. `approvalMode: "none"` is an explicit opt-in for unattended work: it removes both human gates and finishes as an `unaccepted` candidate that no person accepted. That mode still runs the independent agent review and the same repair bounds; skipping human approval is not skipping code review.

Derive a narrow scope from the conversation when one repository and task are unambiguous. Do not ask the user to restate facts that are already clear. A repository path alone is not a scope.

The public input has eleven fields:

- `task`: Required. The concrete change to make and the behaviour that must be true afterwards. Include inherited user and repository constraints. Keep it about the change, not another directory.
- `projectCwd`: Required. Absolute path of the existing directory the workers must use. Prefer a dedicated worktree when one is already open for this task; otherwise use the repository checkout. The workflow never creates a worktree. Resolve a relative name against the session project directory before sending it. A relative path, a path with a `..` segment, a missing directory, a file, or a directory that is not inside a git work tree is rejected before any worker starts.
- `baseBranch`: Required. The branch or ref the reviewer compares against and the plan is written against, such as `main` or `origin/main`. It must already resolve to a commit in `projectCwd`; a typo is rejected at start instead of silently weakening the review.
- `scope`: Required. One concrete sentence naming the allowed repository, the allowed edit and test actions, and the files or modules in scope. It must exclude unrelated repositories and actions the user did not authorize. Both the implementation and the review are held to it.
- `authority`: Optional object with `commit`, `push`, `openPullRequest`, `merge`, `release`, and `deploy`. Every field defaults to `false`. Only `commit` may be `true`, and it means one local commit after the human acceptance gate. V1 rejects `push`, `openPullRequest`, `merge`, `release`, and `deploy` when they are `true` instead of pretending to perform them; leave them `false` and start a separate authorized step for those actions. Do not infer commit or remote authority from a build request. `approvalMode: "none"` rejects `commit: true` outright, because no person accepted that work.
- `approvalMode`: Optional `"human"` (default) or `"none"`. `"human"` keeps the protected plan gate (per `requirePlanApproval`) and the protected acceptance gate, and is the only mode that can return an `accepted` result. `"none"` is for unattended work only: it removes both human gates and returns `status: "unaccepted"`, `accepted: false`, `acceptedBy: null`, and no commit, with the approving agent review as evidence. Use it only when the user explicitly asked to proceed without human check-ins, and never treat its result as approved or mergeable. In that mode `requirePlanApproval` must be `false` or omitted; `true` is rejected as a contradiction.
- `requirePlanApproval`: Optional boolean, default `true` in `approvalMode: "human"` and always `false` in `approvalMode: "none"`. When true, a person approves or replans the plan before any edit. Use `false` only when the user explicitly wants the plan to proceed without a human gate.
- `maxRepairRounds`: Optional integer from `0` through `5`, default `2`. The bound counts rounds, not node visits: it covers the plan gate's `replan` rounds and each of the verification and review loops, so it allows that many person-requested replans and that many failed rounds per loop. A person's `changes` answer at the acceptance gate counts as a review round. A loop that exceeds its bound completes with a `blocked` report that names the real round counts, and accepted work stays uncommitted.
- `nodeTimeoutMinutes`: Optional integer from `1` through `480`, default `30`. It applies to each isolated worker.
- `model`: Optional exact worker model identity, `"<provider>/<model-id>"`, applied to all four workers. Omit it only when the worker default is already the intended model: an omitted value means each worker resolves its own default, which in a child process is the first entry of `settings.enabledModels` — often a free-tier probe model that fails on its own rate limit. Send the exact identity the user named whenever the conversation names one, and never guess a model or invent a provider prefix. An empty value, a value with whitespace, or anything that is not exactly one `provider/model` pair is rejected at start.
- `extensions`: Optional array of Pi extension paths every worker must load, in authored order. Each entry is a filesystem path — absolute, or relative to `projectCwd` — never a package name. Use it when the worker model's provider comes from an extension the server environment does not already allowlist, for example `/home/me/.local/share/opencode-console/cli/pi-extension.js` for `opencode-go` models. A worker always loads the workflow bridge first and then the server environment allowlist `PI_WORKFLOWS_CO_AGENT_EXTENSIONS`; this input is added after those two and supplements them, never replaces them. Omit it when the model needs no such extension. An empty string, an empty or whitespace-only entry, a `..` segment, a duplicate entry, a non-string entry, or a non-array is rejected at start; a path that does not exist or is not loadable fails before that worker starts, so no worker is spawned for it. Derive every path from the conversation and the project directory, and never invent a path.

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
    "approvalMode": "human",
    "maxRepairRounds": 2,
    "nodeTimeoutMinutes": 30,
    "model": "anthropic/claude-sonnet-4-5",
    "extensions": ["/home/me/.local/share/opencode-console/cli/pi-extension.js"]
  }
}
```

Replace `model` with the exact `<provider>/<model-id>` the conversation names, or delete the key to let each worker resolve its own default. Replace `extensions` with the exact extension paths the conversation names for the provider that model needs, or delete the key when the provider needs none; an extension path supplements the workflow bridge and the server environment allowlist and never replaces them.

Set `authority.commit` to `true` only when the user explicitly asked for a local commit after acceptance. Never set the other authority fields to `true`; the workflow rejects that input and no run is created. Omit `approvalMode` unless the user explicitly asked to run without human check-ins; then send `"approvalMode": "none"`, leave `requirePlanApproval` out (or `false`), and leave `authority.commit` `false`.

When this skill is loaded inside a workflow step, complete that step. Do not start a nested workflow. Do not start a second `build` run for the same directory while one is active: every worker edits the same working tree. Separate concurrent builds need separate `projectCwd` directories, such as separate worktrees.

## How the run behaves

- The planner is a co-agent worker with only `read`, `grep`, `find`, and `ls`. It returns structured `summary`, `steps`, `files`, `tests`, and `risks` data, and it must not create, modify, delete, or move a file. When the repository has no test tooling, the plan's `tests` list names a runnable fallback instead of staying empty — a direct runtime assertion or `node --experimental-strip-types -e ...` against the changed code — and `risks` says that no configured check command exists.
- When plan approval is required and `approvalMode` is `human`, the run pauses at a protected human decision with the choices `continue`, `replan`, and `stop`. The model-facing workflow tool cannot answer this gate. `continue` and `stop` accept the bare word; `replan` needs instructions, so answer with exact JSON:
  `/workflow answer <requestId> '{"choice":"replan","input":{"instructions":"Add a rollback step."}}'`
  `replan` returns to the planner within `maxRepairRounds` person-requested replans. A replan beyond that bound completes with a `plan-blocked` report that quotes the instructions the person asked for and carries the plan it stopped at; nothing was implemented. `approvalMode: "none"` never pauses here.
- The implementer edits only inside `projectCwd`. It receives the planner's plan — called approved only when a person actually approved it — plus any exact verification failures, review findings, or human change instructions from earlier rounds, and reports every file the run changed.
- The tester runs the plan's tests and the repository's relevant checks. Its tools include `bash` because tests need it; the allowlist cannot make `bash` read-only, so the prompt states that enforcement is prompt-only and editing is forbidden. Its report lists every exact command and exit code. `passed: true` requires at least one command and exit code `0` for all of them. With no test tooling, the tester verifies with a command that actually runs, for example `node --experimental-strip-types -e ...` or a direct runtime assertion, and states in notes which form of verification it used. It never lists a command whose exit code was non-zero in a `passed: true` report: the workflow refuses that report.
- A failed verification returns to the implementer with the exact failing commands, within `maxRepairRounds` failed verification rounds. A passing verification never consumes a round.
- The reviewer compares the working tree with `baseBranch` and reports `approve` or `changes_requested` with path, severity, and summary findings. It also holds `bash` for inspection and commands only; editing is forbidden and enforced by prompt, not by the allowlist. An approval cannot carry an `error` finding, and `changes_requested` needs at least one finding. A change request returns to the implementer within `maxRepairRounds` failed review rounds. This review always runs, in both approval modes.
- After an approving review in `approvalMode: "human"`, the run pauses at the acceptance gate with the choices `accept`, `changes`, and `stop`. `accept` and `stop` accept the bare word; `changes` needs instructions, so answer with exact JSON:
  `/workflow answer <requestId> '{"choice":"changes","input":{"instructions":"Keep the error code."}}'`
  `changes` starts another implementation, test, and review round, and counts toward the same `maxRepairRounds` bound as a failed review.
- After an approving review in `approvalMode: "none"`, the run completes immediately through the `unaccepted` exit. Nothing pauses, nothing is committed, and the result says no person accepted the work.
- On `accept`, the run returns an accepted report. When `authority.commit` is `true`, it makes one local commit whose staged set is exactly the files the implementer reported, with a `Pi-Build-Run: <runId>` trailer. It refuses to commit and says why when a reported path is a directory, a reported path no longer exists and is not tracked, the git index already has staged changes, the staged set differs from the reported set, or `HEAD` or the branch moved after the workflow recorded them. A retried commit that finds its own trailer adopts the existing commit instead of committing twice. No other git write is performed.
- On `stop` at either gate, the run completes with a `stopped` report and performs no commit. Accepted working-tree work is preserved.
- When the repair bound is exhausted, the run completes with a `blocked` report naming the real round counts and the replan instructions, failing commands, or error findings that exhausted it. It does not commit, push, or keep retrying.
- Worker failures end the run with that worker's own error. A worker that stops without a terminal report gets the standard bounded reminders (`fail` immediately for the reviewer) and is kept for inspection on failure.

## Result data shape

The accepted result carries `schema: "pi-workflows.build-report.v1"`, `status: "accepted"`, `approvalMode: "human"`, `accepted: true`, `acceptedBy: "human"`, the task, directory, base branch, scope, authority, `workerModel`, `workerExtensions`, the validated plan, implementation, verification, review, both human decisions, the commit outcome, and per-step round counts. `workerModel` is the model the run requested for its workers, or `null` when the input omitted `model` and each worker resolved its own default; it is present in every result, including the unaccepted, stopped, and blocked ones, so the evidence names the model that produced it. `workerExtensions` is the run's own extension list in authored order, and `[]` means the input authored none, so every worker loaded only the workflow bridge and the server environment allowlist; it is present in every result too. The unaccepted result carries the same schema with `status: "unaccepted"`, `approvalMode: "none"`, `accepted: false`, `acceptedBy: null`, a `note` stating that an independent reviewing agent approved the change and no person accepted it, the same evidence including the approving review, a commit outcome with `committed: false` and the reason, and the round counts. It is a candidate for a person to inspect, never approved work. A stopped result carries the same schema with `status: "stopped"`, `approvalMode`, `reason: "plan-stopped"` or `"review-stopped"`, the gate decision, the round counts, and every piece of evidence the run already had. A blocked result carries the same schema with `status: "blocked"`, `approvalMode`, `reason: "plan-blocked"`, `"verification-blocked"`, or `"review-blocked"`, a `repairs` object holding the declared `limit` and the real `planReplans`, `verificationFailures`, `reviewFailures`, and `humanChangeRounds` counts, a `blocker` sentence that quotes what exhausted the bound, the round counts, and the same evidence. The four exits are named `accepted`, `unaccepted`, `stopped`, and `blocked`.

## Limits and recovery

- V1 has no worktree creation, branch switching, push, pull-request creation, merge, release, or deployment. Those actions remain separately authorized work.
- An `unaccepted` result is not accepted work. Do not commit, push, open a pull request, merge, release, or deploy on it, and do not describe it as approved. A person or a later authorized step must inspect it.
- `approvalMode: "none"` skips human approval, not code review. The independent reviewer still runs, a `changes_requested` verdict still repairs or blocks the run, and `authority.commit: true` is rejected at start.
- One run owns one directory. Separate concurrent builds must use separate directories, and each run holds its own server runner slot while a worker is active.
- After the run ends, the normal Pi model turn explains the result within existing permission. A cancellation stops automatic continuation. Do not claim a commit, push, merge, or deployment that the report does not contain.
- If the co-agent runtime or backend is unavailable, the start or the affected node fails clearly. Report that blocker instead of retrying or inventing success.
- A worker that commits, switches branches, or creates a worktree contradicts its instructions. The workflow's own commit refuses and reports it, so read the commit reason before claiming a commit exists.
