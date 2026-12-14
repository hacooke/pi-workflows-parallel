---
name: ui-build
description: Use when the user asks to build, redesign, or fix a user interface in one repository with a reviewed HTML design plan and UX review, or to run the built-in ui-build workflow. Starts one Plan→Design→Implement→Test→Review→UX-review run with isolated co-agent workers, protected plan/design/acceptance gates by default, an unattended mode that skips approval but not review, and a local-only commit option.
compatibility: Requires pi-workflows, the co-agent node runtime, and a configured co-agent backend. V1 is local-only and never pushes, opens a pull request, merges, releases, or deploys. HTML design artifacts are local files outside the repository.
---

# UI Build

## Start the workflow

Use the built-in `ui-build` workflow for one scoped UI change in one repository. When no workflow is active, list workflows only when you must confirm that `ui-build` is available. Build the complete input before starting, then call `workflow` with `action: "start"` exactly once. Do not rely on later turns to repair omitted fields.

This workflow runs one plan step, a designer step that writes a self-contained HTML design-plan artifact outside the repository, a validated design gate, an implementation step, an independent test step, a review step, a UX review step, and — in the default `human` mode — a verified-human acceptance gate. It does not create a branch or worktree, and it does not push, open a pull request, merge, release, or deploy.

`build` has no UI nodes. Use `ui-build` only when the user asked for a UI or design plan; otherwise use `build`.

`approvalMode: "human"` is the default and the only mode that produces an accepted result. `approvalMode: "none"` is an explicit opt-in for unattended work: it removes all three human gates and finishes as an `unaccepted` candidate that no person accepted. That mode still runs the independent agent review and UX review and the same repair bounds; skipping human approval is not skipping code review.

Derive a narrow scope from the conversation when one repository and task are unambiguous. Do not ask the user to restate facts that are already clear. A repository path alone is not a scope.

The public input has thirteen fields:

- `task`: Required. The concrete UI change to make and the behaviour that must be true afterwards. Include inherited user and repository constraints. Keep it about the change, not another directory.
- `projectCwd`: Required. Absolute path of the existing directory the workers must use. Resolve a relative name against the session project directory before sending it. A relative path, a path with a `..` segment, a missing directory, a file, or a directory that is not inside a git work tree is rejected before any worker starts.
- `baseBranch`: Required. The branch or ref the reviewer compares against and the plan is written against, such as `main` or `origin/main`. It must already resolve to a commit in `projectCwd`.
- `scope`: Required. One concrete sentence naming the allowed repository, the allowed edit and test actions, and the files or modules in scope, including the UI areas in scope. It must exclude unrelated repositories and actions the user did not authorize.
- `authority`: Optional object with `commit`, `push`, `openPullRequest`, `merge`, `release`, and `deploy`. Every field defaults to `false`. Only `commit` may be `true`, and it means one local commit after the human acceptance gate; HTML artifacts are never committed. V1 rejects the other five fields when they are `true` because those actions are not available in this version. Do not infer commit or remote authority from a UI request. `approvalMode: "none"` rejects `commit: true`.
- `approvalMode`: Optional `"human"` (default) or `"none"`. `"human"` keeps the protected plan gate (per `requirePlanApproval`), the protected design gate, and the protected acceptance gate. `"none"` removes all three human gates and returns `status: "unaccepted"`, `accepted: false`, `acceptedBy: null`, and no commit. In that mode `requirePlanApproval` must be `false` or omitted.
- `requirePlanApproval`: Optional boolean, default `true` in `approvalMode: "human"` and always `false` in `approvalMode: "none"`. When true, a person approves or replans the plan. The design gate is still always present in human mode.
- `maxRepairRounds`: Optional integer from `0` through `5`, default `2`. One declared budget shared by every loop: plan replans, design rounds (design-gate `choose`/`changeDesign` plus artifact validation failures), verification failures, review failures, UX review failures, and person-requested change rounds. Passing steps never consume a round.
- `nodeTimeoutMinutes`: Optional integer from `1` through `480`, default `30`. It applies to each isolated worker.
- `model`: Optional exact worker model identity, `"<provider>/<model-id>"`, applied to all six workers, including the designer and UX reviewer. Omit it only when the worker default is already the intended model; send the exact identity the user named whenever the conversation names one, and never guess a model or invent a provider prefix.
- `extensions`: Optional array of Pi extension paths every worker must load, in authored order. Each entry is a filesystem path — absolute, or relative to `projectCwd` — never a package name. Omit it when the model needs no such extension. A worker always loads the workflow bridge and the environment allowlist first; this input supplements them, never replaces them.
- `designLanguage`: Optional non-empty string naming a requested design language or preset, such as `material`, `liquid-glass`, or a token name detected from the repository. When supplied, the designer records mode `selected` with that exact name and offers no options. When omitted, the designer detects an existing language from repository evidence or offers at least two options in the HTML artifact for the design gate.
- `artifactDir`: Optional absolute path for the root of HTML design artifacts. Default `~/.pi/agent/workflows/artifacts`. It must be absolute, have no `..` segment, and must not be inside or equal to `projectCwd`; design artifacts are never written into the repository and never committed.

Do not send any other field. Unknown fields are rejected, not ignored.

Replace the example values with facts from the conversation:

```json
{
  "action": "start",
  "workflow": "ui-build",
  "input": {
    "task": "Redesign the settings screen so every preference is reachable by keyboard and clearly grouped, following the repository's existing design language. Keep the existing public component API.",
    "projectCwd": "/absolute/path/to/repository",
    "baseBranch": "main",
    "scope": "Only /absolute/path/to/repository. Allowed: edit src/settings.tsx, src/components/** and test/settings.test.ts, run the settings test and the repository check command. Forbidden: other repositories, dependency changes, commit, push, pull request, merge, release, deploy.",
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
    "extensions": ["/home/me/.local/share/opencode-console/cli/pi-extension.js"],
    "designLanguage": "material",
    "artifactDir": "/home/me/.pi/agent/workflows/artifacts"
  }
}
```

Replace `model` with the exact `<provider>/<model-id>` the conversation names, or delete the key to let each worker resolve its own default. Replace `extensions` with the exact extension paths the provider needs, or delete the key. Delete `designLanguage` when the user did not name a design language so the designer detects or offers options. Delete `artifactDir` to use the default `~/.pi/agent/workflows/artifacts` root, or set it to an absolute directory outside the repository.

Set `authority.commit` to `true` only when the user explicitly asked for a local commit after acceptance. Never set the other authority fields to `true`; the workflow rejects that input and no run is created. Omit `approvalMode` unless the user explicitly asked to run without human check-ins; then send `"approvalMode": "none"`, leave `requirePlanApproval` out (or `false`), and leave `authority.commit` `false`.

When this skill is loaded inside a workflow step, complete that step. Do not start a nested workflow. Do not start a second `ui-build` run for the same directory while one is active: every worker edits the same working tree. Separate concurrent builds need separate `projectCwd` directories, such as separate worktrees.

## How the run behaves

- The planner is a co-agent worker with only `read`, `grep`, `find`, and `ls`. It returns structured `summary`, `steps`, `files`, `tests`, and `risks` data and must not edit the repository.
- In human mode, the plan gate uses the choices `continue`, `replan`, and `stop`. `replan` needs instructions, for example:
  `/workflow answer <requestId> '{"choice":"replan","input":{"instructions":"Keep the existing component API."}}'`
- The designer writes one self-contained HTML artifact to the deterministic absolute path `<artifactRoot>/<runId>/design-plan-r<round>.html`, where round starts at 1. The artifact must include the exact CSP meta tag, stay under the 5 MiB bound, and pass the static-HTML allowlist: no scripts, event handlers, external URLs, iframes, forms, base/link tags, meta refresh, CSS `@import`, `expression()`, or external CSS `url()`. Earlier round files are kept. Invalid artifacts return exact validation errors to the designer within the design repair bound; invalid HTML is rejected, never normalized.
- The design gate is always present in human mode. Its choices are `approve`, `choose`, `changeDesign`, and `stop`. `choose` and `changeDesign` need input, for example:
  `/workflow answer <requestId> '{"choice":"choose","input":{"designLanguage":"material"}}'`
  `/workflow answer <requestId> '{"choice":"changeDesign","input":{"instructions":"Show a compact mobile layout too."}}'`
  `choose` and `changeDesign` rerun the designer and return to the gate, bounded by `maxRepairRounds` design rounds. `stop` completes with `design-stopped`. The model-facing `workflow` tool cannot answer any protected gate.
- The validated artifact manifest records the absolute path, bytes, SHA-256 digest, design language, options, screens, components, tokens, accessibility, assumptions, and risks. The HTML is never inlined into report data, SQLite, or gate presentations; open the artifact locally in a browser. The design gate shows the path, a short digest fingerprint, and a summary.
- The implementer receives the plan, the design plan manifest, design-language name, artifact path and digest, and any exact verification, review, UX review, or human change instructions from earlier rounds. It reports every file the run changed.
- The tester runs the plan's tests and repository checks with `read`, `bash`, `grep`, `find`, and `ls`; `bash` is inspection and checks only, editing is forbidden by prompt, and the prompt states that enforcement is prompt-only. A passing report needs at least one command with exit code 0.
- The reviewer compares the working tree with `baseBranch` and the design plan manifest, and returns `approve` or `changes_requested` with path, severity, and summary findings. It also holds `bash` for inspection and checks only.
- The UX reviewer runs after the regular reviewer approves and reports `verdict` (`approve` or `changes_requested`), `summary`, and `findings` with `area` (`usability`, `visual-quality`, `design-language-adherence`, `ui-plan-adherence`), `severity`, `summary`, and an optional repository-relative `path`. `approve` cannot carry an `error` finding, and `changes_requested` needs at least one finding. In v1 there is no browser or screenshot tool; UX review is source, markup, CSS, manifest, and command based. A change request returns to the implementer within the shared bound.
- After both reviews approve in human mode, the acceptance gate uses `accept`, `changes`, and `stop`. `changes` needs instructions, for example:
  `/workflow answer <requestId> '{"choice":"changes","input":{"instructions":"Keep the compact spacing on mobile."}}'`
- On `accept`, the run returns an accepted report. When `authority.commit` is `true`, it makes one local commit of exactly the implementer-reported files with a `Pi-UI-Build-Run: <runId>` trailer and subject `ui-build: <first line>`. It refuses a pre-staged index, reported directories or missing untracked paths, a staged-set mismatch, or a moved `HEAD`/branch; a retried commit that finds its own trailer adopts the existing commit. Design artifacts are outside the repository and never committed.
- On `stop` at any gate, the run completes with a `stopped` report and performs no commit. When a repair bound is exhausted, it completes with a `blocked` report naming the real counts and the failing instructions or findings.

## Result data shape

The accepted result carries `schema: "pi-workflows.ui-build-report.v1"`, `status: "accepted"`, `approvalMode: "human"`, `accepted: true`, `acceptedBy: "human"`, the task, directory, base branch, scope, authority, `workerModel`, `workerExtensions`, plan, design artifact manifest, implementation, verification, review, UX review, plan/design/acceptance decisions, commit outcome, and per-step round counts. `workerModel` is the model the run requested for its workers, or `null` when omitted; `workerExtensions` is the run's own extension list in authored order. The unaccepted result carries `status: "unaccepted"`, `approvalMode: "none"`, `accepted: false`, `acceptedBy: null`, a `note` stating that an independent reviewing agent approved the change and no person accepted it, the same evidence including both approving reviews and the design artifact, a commit outcome with `committed: false`, and the round counts. A stopped result carries `status: "stopped"`, `reason: "plan-stopped"`, `"design-stopped"`, or `"review-stopped"`, the gate decision, and the evidence the run already had. A blocked result carries `status: "blocked"`, `reason: "plan-blocked"`, `"design-blocked"`, `"verification-blocked"`, `"review-blocked"`, or `"ux-review-blocked"`, a `repairs` object with `limit` and the real `planReplans`, `designRounds`, `verificationFailures`, `reviewFailures`, `uxReviewFailures`, and `humanChangeRounds` counts, a `blocker` sentence quoting what exhausted the bound, and the same evidence. The four exits are `accepted`, `unaccepted`, `stopped`, and `blocked`.

## Limits and recovery

- V1 has no browser preview, screenshots, worktree creation, branch switching, push, pull-request creation, merge, release, or deployment. The design artifact is delivered as a local file path and digest.
- Design artifacts default under `~/.pi/agent/workflows/artifacts/<runId>/`; state prune removes those default directories with deleted runs, and a custom `artifactDir` is user-owned and never auto-pruned.
- Write separation is prompt-only plus post-validation in v1; the designer holds no `bash`, and the commit refuses files outside the reported set, but there is no filesystem sandbox.
- An `unaccepted` result is not accepted work. Do not commit, push, open a pull request, merge, release, or deploy on it, and do not describe it as approved.
- One run owns one directory. Separate concurrent UI builds must use separate directories.
- After the run ends, the normal Pi model turn explains the result within existing permission. A cancellation stops automatic continuation. Do not claim a commit or other action that the report does not contain.
