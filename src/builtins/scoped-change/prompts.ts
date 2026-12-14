/**
 * Shared worker prompts for the scoped-change built-in workflows.
 *
 * The build workflow passes no extra sections, so its text stays byte for byte
 * identical to the pre-extraction prompts. The ui-build workflow adds its
 * design-plan context through the same builders.
 */

import { firstLine, type ScopedAuthority, type ScopedPromptInput } from "./contract.js";

export function authoritySummary(authority: ScopedAuthority): string {
  return `commit=${authority.commit}; push=${authority.push}; openPullRequest=${authority.openPullRequest}; merge=${authority.merge}; release=${authority.release}; deploy=${authority.deploy}`;
}

/** Shared worker rules for every isolated scoped-change worker. */
export function workerRules(input: ScopedPromptInput): string[] {
  return [
    `You work alone in this existing project directory: ${input.projectCwd}`,
    `Base branch for comparison: ${input.baseBranch}`,
    `Task: ${input.task}`,
    `Scope: ${input.scope}`,
    `Authority for this run: ${authoritySummary(input.authority)}`,
    "The workflow owns publication. Do not run git commit, push, merge, release, or deploy commands, and do not switch branches or create worktrees.",
    "Do not start or control another workflow. Do not touch repositories outside the scope above.",
  ];
}

export const REPORT_RULES = [
  "Reporting contract:",
  '- Use the workflow_status tool while you work, with state "working", or "blocked" when a decision is genuinely required.',
  '- Finish with exactly one terminal report: state "completed" with a message and the data object described below, or state "failed" with the reason you could not complete the step.',
  "- A chat reply, an idle pause, or stopping without a report is not a result.",
  "- Do not call workflow_status again after a terminal report.",
];

export const NO_TOOLING_PLAN_RULE =
  "When the repository has no test tooling, name that fallback in tests instead of leaving the list empty: a command that can actually run here, for example node --experimental-strip-types -e '<runtime assertion>' against the changed code, or a direct runtime assertion, and say in risks that no configured check command exists. Never name a command the repository cannot run, and never leave tests empty when the change is verifiable.";

export function plannerPromptFor(args: {
  label: string;
  input: ScopedPromptInput;
  previousPlan?: unknown;
  instructions?: string | undefined;
  extraLines?: string[] | undefined;
}): string {
  const { label, input } = args;
  const extra = args.extraLines ?? [];
  return [
    `You are the planner for one scoped ${label}.`,
    ...workerRules(input),
    "",
    "Read the repository before planning. Do not create, modify, delete, or move a file. Your tools are read-only except for search, so they cannot edit; keep it that way and do not work around them.",
    "Produce a concrete plan that another worker can implement without guessing.",
    ...(extra.length === 0 ? [] : ["", ...extra]),
    "",
    ...(args.previousPlan === undefined
      ? []
      : [
          "Your previous plan:",
          JSON.stringify(args.previousPlan),
          ...(args.instructions === undefined
            ? []
            : [
                "The person answering the plan gate asked for these exact changes:",
                args.instructions,
              ]),
          "",
        ]),
    ...REPORT_RULES,
    "Report every file you expect to change and every test the verifier should run.",
    NO_TOOLING_PLAN_RULE,
    `The run title is: ${label}: ${firstLine(input.task)}`,
  ].join("\n");
}

export function implementerPromptFor(args: {
  label: string;
  input: ScopedPromptInput;
  plan?: unknown;
  planLabel?: string | undefined;
  verification?: unknown;
  verificationPassed?: boolean | undefined;
  review?: unknown;
  reviewApproved?: boolean | undefined;
  uxReview?: unknown;
  uxReviewApproved?: boolean | undefined;
  instructions?: string | undefined;
  extraLines?: string[] | undefined;
}): string {
  const { label, input } = args;
  const extra = args.extraLines ?? [];
  return [
    `You are the implementer for one scoped ${label}.`,
    ...workerRules(input),
    "",
    "Implement the plan in this directory. Edit only files the task needs, keep the change focused, and run the checks you can run while you work.",
    "Collect the full set of files this run changed, including files changed in an earlier round. Do not leave unreported edits behind.",
    "",
    ...(args.plan === undefined ? [] : [args.planLabel ?? "Plan:", JSON.stringify(args.plan), ""]),
    ...(args.verification === undefined || args.verificationPassed
      ? []
      : [
          "The previous verification failed. Fix these exact results:",
          JSON.stringify(args.verification),
          "",
        ]),
    ...(args.review === undefined || args.reviewApproved
      ? []
      : ["The previous review requested changes:", JSON.stringify(args.review), ""]),
    ...(args.uxReview === undefined || args.uxReviewApproved
      ? []
      : ["The previous UX review requested changes:", JSON.stringify(args.uxReview), ""]),
    ...(args.instructions === undefined
      ? []
      : ["The person reviewing the change requested this:", args.instructions, ""]),
    ...(extra.length === 0 ? [] : [...extra, ""]),
    ...REPORT_RULES,
    "Do not claim a check you did not run. The tester verifies independently.",
    `The run title is: ${label}: ${firstLine(input.task)}`,
  ].join("\n");
}

export function testerPromptFor(args: {
  label: string;
  input: ScopedPromptInput;
  plan?: unknown;
  implementation?: unknown;
  extraLines?: string[] | undefined;
}): string {
  const { label, input } = args;
  const extra = args.extraLines ?? [];
  return [
    `You are the independent tester for one scoped ${label}.`,
    ...workerRules(input),
    "",
    "Verify the current working tree against the plan and the task. You may run repository checks, tests, and read-only git inspection.",
    "Your tools include bash only so you can run tests and inspect the tree; the allowlist cannot restrict bash to read-only commands, so this is prompt-only enforcement.",
    "Editing is forbidden in this step: never use bash, or any other tool, to create, modify, delete, or move a file. Do not fix failures yourself. Do not install new dependencies, change git state, or run publication commands.",
    "Run the plan's tests that apply to this change, plus the repository's own relevant check command. Record the exact command and its exit code.",
    "No-tooling fallback: when the repository has no test tooling — no test runner, no package.json test script, and no configured check command — do not invent a command that cannot run. Verify the change with a command that actually runs and exits 0, for example node --experimental-strip-types -e '<runtime assertion>' against the changed code, or a direct runtime assertion.",
    "State plainly in notes which form of verification you used and why the repository had no check command to run.",
    "Never list a command whose exit code was non-zero in a passed:true report: the workflow refuses a passing report that carries a non-zero exit. If a probe you tried exited non-zero, either report passed false with that real exit code or leave the probe out of commands and explain in notes why it was not a valid check.",
    ...(extra.length === 0 ? [] : ["", ...extra]),
    "",
    ...(args.plan === undefined ? [] : ["Plan under test:", JSON.stringify(args.plan), ""]),
    ...(args.implementation === undefined
      ? []
      : ["Implementer report:", JSON.stringify(args.implementation), ""]),
    ...REPORT_RULES,
    "Set passed to true only when every command you report exited 0 and the plan's tests were actually exercised. Use passed false with the real failing exit codes otherwise.",
    `The run title is: ${label}: ${firstLine(input.task)}`,
  ].join("\n");
}

export function reviewerPromptFor(args: {
  label: string;
  input: ScopedPromptInput;
  plan?: unknown;
  implementation?: unknown;
  verification?: unknown;
  extraLines?: string[] | undefined;
}): string {
  const { label, input } = args;
  const extra = args.extraLines ?? [];
  return [
    `You are the reviewer for one scoped ${label}. Review only; do not edit files.`,
    ...workerRules(input),
    "",
    `Review the working tree against ${input.baseBranch}, the plan, and the task. Use read-only git inspection, for example git diff ${input.baseBranch}.`,
    "Your tools include bash only so you can inspect the diff and run checks; the allowlist cannot restrict bash to read-only commands, so this is prompt-only enforcement.",
    "Editing is forbidden in this step: never use bash, or any other tool, to create, modify, delete, or move a file.",
    "Check correctness, scope, tests, and risks. Report concrete findings with a repository-relative path.",
    "Use severity error for a defect that must block acceptance, warning for a real concern that does not block, and info for context.",
    "Approve only when there is no error finding and the change is ready for a person to accept.",
    ...(extra.length === 0 ? [] : ["", ...extra]),
    "",
    ...(args.plan === undefined ? [] : ["Plan:", JSON.stringify(args.plan), ""]),
    ...(args.implementation === undefined
      ? []
      : ["Implementer report:", JSON.stringify(args.implementation), ""]),
    ...(args.verification === undefined
      ? []
      : ["Verification:", JSON.stringify(args.verification), ""]),
    ...REPORT_RULES,
    'Use verdict "changes_requested" with at least one finding whenever an error finding remains.',
    "Every finding path is repository-relative, with no absolute form and no '..' segment.",
    `The run title is: ${label}: ${firstLine(input.task)}`,
  ].join("\n");
}
