/**
 * Built-in `ui-build`: plan, design an HTML design-plan artifact, review it at
 * a protected design gate, implement, verify, review, UX-review, and accept one
 * scoped UI change in an existing project directory.
 *
 * The workflow is opt-in and separate from `build`. It uses six isolated
 * co-agent workers (planner, designer, implementer, tester, reviewer, UX
 * reviewer), never a group, swarm, or fan-out. `approvalMode: "human"` keeps
 * protected plan, design, and acceptance gates; `approvalMode: "none"` skips
 * them and finishes as an explicitly unaccepted candidate without a commit.
 * V1 is local: no push, pull request, merge, release, or deploy.
 */

import {
  action,
  coAgent,
  compute,
  defineWorkflow,
  idempotentEffect,
} from "../workflows/definition.js";
import {
  choice,
  defineHumanChoices,
  humanDecision,
  humanDecisionEdge,
  textInput,
} from "../workflows/human-decision.js";
import type {
  DecisionPresentation,
  WorkflowActionContext,
  WorkflowNodeContext,
} from "../workflows/types.js";
import { firstLine } from "./scoped-change/contract.js";
import {
  scopedPlanChoices,
  scopedReviewChoices,
  type ScopedPlanChoice,
  type ScopedReviewChoice,
} from "./scoped-change/gates.js";
import { captureRepositoryBaseline, commitAcceptedChangeFor } from "./scoped-change/git.js";
import {
  REPORT_RULES,
  implementerPromptFor,
  plannerPromptFor,
  reviewerPromptFor,
  testerPromptFor,
  workerRules,
} from "./scoped-change/prompts.js";
import {
  decisionFromFor,
  failureCount,
  humanChoiceCount,
  humanChoiceInputs,
  reportData,
  responseInputText,
  roundCountsFor,
  visitCount,
} from "./scoped-change/repair.js";
import {
  IMPLEMENTATION_SCHEMA,
  PLAN_SCHEMA,
  REVIEW_SCHEMA,
  VERIFICATION_SCHEMA,
} from "./scoped-change/reports.js";
import {
  DESIGNER_REPORT_SCHEMA,
  UI_BUILD_ARTIFACT_CSP,
  UI_BUILD_ARTIFACT_MAX_BYTES,
  UX_REVIEW_SCHEMA,
  buildDesignArtifactManifest,
  defaultUiBuildArtifactRoot,
  designArtifactFileName,
  designArtifactPath,
  parseDesignArtifactManifest,
  parseDesignerReport,
  prepareDesignArtifactRun,
  validateDesignArtifactFile,
  type DesignArtifactManifest,
  type DesignerReport,
  type UxReview,
} from "./ui-build-artifact.js";
import {
  UI_BUILD_REPORT_SCHEMA,
  parseUiBuildAccepted,
  parseUiBuildBlocked,
  parseUiBuildCommit,
  parseUiBuildImplementation,
  parseUiBuildInput,
  parseUiBuildPlan,
  parseUiBuildReview,
  parseUiBuildStopped,
  parseUiBuildUnaccepted,
  parseUiBuildUxReview,
  parseUiBuildVerification,
  type UiBuildAccepted,
  type UiBuildApprovalMode,
  type UiBuildAuthority,
  type UiBuildBlocked,
  type UiBuildBlockedReason,
  type UiBuildDecision,
  type UiBuildEvidence,
  type UiBuildInput,
  type UiBuildPlan,
  type UiBuildRepairs,
  type UiBuildReview,
  type UiBuildRounds,
  type UiBuildStopped,
  type UiBuildStoppedReason,
  type UiBuildUnaccepted,
  type UiBuildVerification,
  validateDesignerReportForInput,
} from "./ui-build-contract.js";

const COMMIT_MARKER = "Pi-UI-Build-Run: ";

const PLAN_NODE = "plan";
const DESIGNER_NODE = "designer";
const IMPLEMENT_NODE = "implement";
const VERIFY_NODE = "verify";
const REVIEW_NODE = "review";
const UX_REVIEW_NODE = "uxReview";
const PLAN_GATE = "approvePlan";
const DESIGN_GATE = "approveDesign";
const REVIEW_GATE = "humanReview";
const VALIDATE_NODE = "validateDesignArtifact";

export type UiBuildDesignChoice = "approve" | "choose" | "changeDesign" | "stop";
export type UiBuildPlanChoice = ScopedPlanChoice;
export type UiBuildReviewChoice = ScopedReviewChoice;

const planChoices = scopedPlanChoices;
const reviewChoices = scopedReviewChoices;

const designChoices = defineHumanChoices({
  approve: choice({ label: "Approve the design plan" }),
  choose: choice({
    label: "Choose a design language",
    input: textInput({
      name: "designLanguage",
      prompt: "Which offered design-language option should the designer use?",
      minLength: 1,
      maxLength: 200,
    }),
  }),
  changeDesign: choice({
    label: "Request design changes",
    input: textInput({
      name: "instructions",
      prompt: "What should the design change?",
      minLength: 1,
      maxLength: 4_000,
    }),
  }),
  stop: choice({ label: "Stop without implementing" }),
});

function uiBuildInput(context: WorkflowNodeContext): UiBuildInput {
  return context.input as UiBuildInput;
}

function planOutput(context: WorkflowNodeContext): UiBuildPlan | undefined {
  return context.outputs[PLAN_NODE] === undefined
    ? undefined
    : parseUiBuildPlan(reportData(context, PLAN_NODE));
}

function designerReportOutput(context: WorkflowNodeContext): DesignerReport | undefined {
  return context.outputs[DESIGNER_NODE] === undefined
    ? undefined
    : parseDesignerReport(reportData(context, DESIGNER_NODE));
}

function implementationOutput(context: WorkflowNodeContext) {
  return context.outputs[IMPLEMENT_NODE] === undefined
    ? undefined
    : parseUiBuildImplementation(reportData(context, IMPLEMENT_NODE));
}

function verificationOutput(context: WorkflowNodeContext): UiBuildVerification | undefined {
  return context.outputs[VERIFY_NODE] === undefined
    ? undefined
    : parseUiBuildVerification(reportData(context, VERIFY_NODE));
}

function reviewOutput(context: WorkflowNodeContext): UiBuildReview | undefined {
  return context.outputs[REVIEW_NODE] === undefined
    ? undefined
    : parseUiBuildReview(reportData(context, REVIEW_NODE));
}

function uxReviewOutput(context: WorkflowNodeContext): UxReview | undefined {
  return context.outputs[UX_REVIEW_NODE] === undefined
    ? undefined
    : parseUiBuildUxReview(reportData(context, UX_REVIEW_NODE));
}

function roundCounts(context: WorkflowNodeContext): UiBuildRounds {
  return roundCountsFor(context, {
    plan: PLAN_NODE,
    designer: DESIGNER_NODE,
    implement: IMPLEMENT_NODE,
    verify: VERIFY_NODE,
    review: REVIEW_NODE,
    uxReview: UX_REVIEW_NODE,
  });
}

function workflowRunId(context: WorkflowNodeContext): string {
  const runId = (context.state as { runId?: unknown } | undefined)?.runId;
  if (typeof runId !== "string" || runId.trim().length === 0) {
    throw new Error("ui-build run id is missing");
  }
  return runId;
}

function promptRunId(context: WorkflowNodeContext): string {
  const runId = (context.state as { runId?: unknown } | undefined)?.runId;
  return typeof runId === "string" && runId.trim().length > 0 ? runId : "run";
}

function artifactRootOf(context: WorkflowNodeContext): string {
  return uiBuildInput(context).artifactDir ?? defaultUiBuildArtifactRoot();
}

function artifactPathFor(context: WorkflowNodeContext, round: number): string {
  return designArtifactPath(artifactRootOf(context), promptRunId(context), round);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function latestValidateOutput(context: WorkflowNodeContext): Record<string, unknown> | undefined {
  const direct = context.outputs[VALIDATE_NODE];
  if (isRecord(direct)) return direct;
  for (const step of [...context.state.steps].reverse()) {
    if (step.nodeId === VALIDATE_NODE && isRecord(step.output)) return step.output;
  }
  return undefined;
}

function designArtifactManifestOutput(
  context: WorkflowNodeContext,
): DesignArtifactManifest | undefined {
  const direct = latestValidateOutput(context);
  if (direct?.ok === true && direct.manifest !== undefined) {
    try {
      return parseDesignArtifactManifest(direct.manifest);
    } catch {
      // Fall through to an earlier successful round.
    }
  }
  for (const step of [...context.state.steps].reverse()) {
    if (step.nodeId !== VALIDATE_NODE || !isRecord(step.output)) continue;
    if (step.output.ok !== true || step.output.manifest === undefined) continue;
    try {
      return parseDesignArtifactManifest(step.output.manifest);
    } catch {
      continue;
    }
  }
  return undefined;
}

function validationOutputErrors(output: Record<string, unknown> | undefined): string[] {
  if (output?.ok !== false || !Array.isArray(output.errors)) return [];
  return output.errors.filter((item): item is string => typeof item === "string");
}

function designValidationFailures(context: WorkflowNodeContext): number {
  let count = 0;
  for (const step of context.state.steps) {
    if (step.nodeId !== VALIDATE_NODE || !isRecord(step.output)) continue;
    if (step.output.ok === false) count += 1;
  }
  return count;
}

function designValidationErrorDetails(context: WorkflowNodeContext): string[] {
  const details: string[] = [];
  let failure = 0;
  for (const step of context.state.steps) {
    if (step.nodeId !== VALIDATE_NODE || !isRecord(step.output)) continue;
    if (step.output.ok !== false) continue;
    failure += 1;
    const errors = validationOutputErrors(step.output);
    if (errors.length === 0) {
      details.push(`Design validation failure ${failure} named no specific error.`);
      continue;
    }
    for (const error of errors) details.push(`Design validation failure ${failure}: ${error}`);
  }
  if (failure === 0) {
    for (const error of validationOutputErrors(latestValidateOutput(context))) {
      details.push(`Design validation error: ${error}`);
    }
  }
  return details;
}

function planReplanRequests(context: WorkflowNodeContext): string[] {
  return humanChoiceInputs(
    context,
    PLAN_GATE,
    "replan",
    "instructions",
    "no instructions were recorded for this replan request",
  );
}

function designGateChangeRequests(context: WorkflowNodeContext): string[] {
  const requests: string[] = [];
  for (const step of context.state.steps) {
    if (step.nodeId !== DESIGN_GATE || !isRecord(step.output)) continue;
    const inputRecord = isRecord(step.output.input) ? step.output.input : undefined;
    if (step.output.choice === "choose") {
      const language = inputRecord?.designLanguage;
      requests.push(
        `Design language choice: ${typeof language === "string" && language.trim().length > 0 ? language.trim() : "no design language was recorded"}`,
      );
    }
    if (step.output.choice === "changeDesign") {
      const instructions = inputRecord?.instructions;
      requests.push(
        `Design change request: ${typeof instructions === "string" && instructions.trim().length > 0 ? instructions.trim() : "no instructions were recorded for this design change"}`,
      );
    }
  }
  return requests;
}

function repairCounts(context: WorkflowNodeContext): UiBuildRepairs {
  const validationFailures = designValidationFailures(context);
  const designGateChanges = humanChoiceCount(context, DESIGN_GATE, ["choose", "changeDesign"]);
  return {
    limit: uiBuildInput(context).maxRepairRounds,
    planReplans: planReplanRequests(context).length,
    designRounds: validationFailures + designGateChanges,
    verificationFailures: failureCount(
      context,
      VERIFY_NODE,
      parseUiBuildVerification,
      (verification) => !verification.passed,
    ),
    reviewFailures: failureCount(
      context,
      REVIEW_NODE,
      parseUiBuildReview,
      (review) => review.verdict === "changes_requested",
    ),
    uxReviewFailures: failureCount(
      context,
      UX_REVIEW_NODE,
      parseUiBuildUxReview,
      (uxReview) => uxReview.verdict === "changes_requested",
    ),
    humanChangeRounds: humanChoiceCount(context, REVIEW_GATE, ["changes"]),
  };
}

function decisionFrom(
  context: WorkflowNodeContext,
  nodeId: string,
  label: string,
): UiBuildDecision {
  return decisionFromFor(context, nodeId, "ui-build", label);
}

function projectCwd(context: WorkflowNodeContext): string {
  return uiBuildInput(context).projectCwd;
}

function latestDesignGateResponse(context: WorkflowNodeContext): unknown {
  for (const step of [...context.state.steps].reverse()) {
    if (step.nodeId === DESIGN_GATE && isRecord(step.output)) return step.output;
  }
  const direct = context.outputs[DESIGN_GATE];
  return isRecord(direct) ? direct : undefined;
}

function designerPrompt(context: WorkflowNodeContext): string {
  const input = uiBuildInput(context);
  const round = visitCount(context, DESIGNER_NODE) + 1;
  const artifactPath = artifactPathFor(context, round);
  const latestGate = latestDesignGateResponse(context);
  const gateInput =
    isRecord(latestGate) && isRecord(latestGate.input) ? latestGate.input : undefined;
  const chosen =
    isRecord(latestGate) &&
    latestGate.choice === "choose" &&
    typeof gateInput?.designLanguage === "string"
      ? gateInput.designLanguage.trim()
      : undefined;
  const gateInstructions = responseInputText(context, DESIGN_GATE, "instructions");
  const requested = chosen !== undefined && chosen.length > 0 ? chosen : input.designLanguage;
  const latestOutput = latestValidateOutput(context);
  const previousManifest =
    latestOutput?.ok === false || context.outputs[VALIDATE_NODE] === undefined
      ? undefined
      : designArtifactManifestOutput(context);
  const previousErrors = validationOutputErrors(latestOutput);
  const previousReport = designerReportOutput(context);
  const languageLines =
    requested === undefined
      ? input.approvalMode === "none"
        ? [
            "No design language was supplied. Inspect the repository for an existing design language or substantial UI.",
            'This run is approvalMode none, so no person can choose and mode "detected" is refused: always record mode "assumed". Offer at least two design-language options in the artifact (an existing detected language may be the one you pick), pick the best one, record its name matching one offered option id or name, and keep the offered options list.',
          ]
        : [
            "No design language was supplied. Inspect the repository for an existing design language or substantial UI.",
            'If you detect an existing design language, record mode "detected" with repository-relative evidence paths and an empty options list. Otherwise record mode "proposed", offer at least two distinct design-language options, and put an interactive-looking sample-UI section for every option in the same HTML artifact so the person can compare and choose. Each option needs id, name, description, and non-empty sampleSections naming the mock-up sections that show it.',
          ]
      : [
          `The selected design language is ${JSON.stringify(requested)}. Use it and record designLanguage.mode "selected" with that exact name and an empty options list.`,
        ];
  return [
    "You are the designer for one scoped ui-build.",
    ...workerRules(input),
    "",
    "You run read-only in the repository. Do not create, modify, delete, or move any file in the project directory, and do not use the write tool for anything except the exact artifact path below.",
    `Write the complete self-contained HTML design plan to exactly this absolute path: ${artifactPath}`,
    `Round: ${round}. The artifact file name is ${designArtifactFileName(round)}; earlier round files stay in place for audit.`,
    `The Content-Security-Policy meta tag must be present exactly as: ${UI_BUILD_ARTIFACT_CSP}`,
    `The HTML file must be at most ${UI_BUILD_ARTIFACT_MAX_BYTES} bytes. An oversized file is rejected with an exact error, never truncated.`,
    "The artifact is static, self-contained HTML: no scripts, no external URLs, no external fonts, images, or stylesheets, and no navigation. Inline <style> and inline SVG without scripts or foreignObject are allowed; images must be data:image/(png|jpeg|gif|webp);base64 URIs.",
    "Allowed tags are inert structural, typography, layout, table, and form-control mock-up tags (html, head, body, title, meta, style, main, header, footer, section, article, aside, nav, div, span, p, h1-h6, ul, ol, li, dl, dt, dd, figure, figcaption, blockquote, pre, code, kbd, samp, var, em, strong, b, i, u, s, small, sub, sup, mark, abbr, cite, q, time, hr, br, wbr, a, img, button, input, label, select, option, optgroup, table, thead, tbody, tfoot, tr, th, td, caption, colgroup, col, details, summary, progress, meter) and inline SVG (svg, g, path, circle, rect, line, polyline, polygon, ellipse, text, tspan, defs, linearGradient, radialGradient, stop, clipPath, mask, desc, title, use, symbol, marker, pattern).",
    "Rejected outright: <script>, every on* event attribute, javascript: and vbscript: URLs, http(s) and protocol-relative URLs, iframe, object, embed, form, base, link, meta refresh, CSS @import, expression(), and external CSS url(). Also rejected: unknown tags or attributes, processing instructions, CDATA, raw '<' inside attribute values, and malformed or unclosed HTML. Invalid HTML is rejected, never normalized or sanitized.",
    "Produce a detailed UI design plan with interactive-looking mock-ups of key UI elements and their states, concrete screens and components with planned files, design tokens (colors, typography, spacing, radius, motion), accessibility requirements (contrast, focus, keyboard, semantic, responsive), assumptions, and risks.",
    ...languageLines,
    "Design report data must not contain raw HTML or absolute paths. Put all HTML only in the artifact file.",
    ...(previousManifest === undefined
      ? []
      : [
          "Previous validated design artifact manifest from an earlier round:",
          JSON.stringify(previousManifest),
        ]),
    ...(previousErrors.length === 0
      ? []
      : [
          "The previous artifact failed validation with these exact errors. Fix every one:",
          ...previousErrors.map((item) => `- ${item}`),
        ]),
    ...(previousReport === undefined || previousManifest !== undefined
      ? []
      : ["Your previous designer report:", JSON.stringify(previousReport)]),
    ...(chosen === undefined || chosen.length === 0
      ? []
      : [`The person chose this design language at the design gate: ${chosen}`]),
    ...(gateInstructions === undefined
      ? []
      : ["The person requesting a design change asked for this:", gateInstructions]),
    "",
    ...REPORT_RULES,
    "Report the design plan summary, designLanguage, options, screens, components, tokens, accessibility, assumptions, and risks. Include no HTML in report data.",
    `The run title is: ui-build: ${firstLine(input.task)}`,
  ].join("\n");
}

function designContextLines(context: WorkflowNodeContext): string[] {
  const manifest = designArtifactManifestOutput(context);
  if (manifest === undefined)
    return ["Design plan artifact: no validated design artifact is recorded."];
  return [
    "Design plan artifact:",
    `Artifact path: ${manifest.path}`,
    `Artifact SHA-256: ${manifest.sha256}`,
    `Artifact bytes: ${manifest.bytes}`,
    `Design language: ${manifest.designLanguage.name} (${manifest.designLanguage.mode})`,
    `Design plan manifest: ${JSON.stringify(manifest)}`,
  ];
}

function plannerPrompt(context: WorkflowNodeContext): string {
  return plannerPromptFor({
    label: "ui-build",
    input: uiBuildInput(context),
    previousPlan: planOutput(context),
    instructions: responseInputText(context, PLAN_GATE, "instructions"),
    extraLines: [
      "This is the ui-build workflow: after planning, a designer worker will produce an HTML design-plan artifact for human design review before any implementation starts.",
    ],
  });
}

function implementerPlanLabel(input: UiBuildInput): string {
  return input.approvalMode === "none" || !input.requirePlanApproval
    ? "The planner's plan (no person approved it; it is the planner worker's report):"
    : "Approved plan:";
}

function implementerPrompt(context: WorkflowNodeContext): string {
  const plan = planOutput(context);
  const verification = verificationOutput(context);
  const review = reviewOutput(context);
  const uxReview = uxReviewOutput(context);
  return implementerPromptFor({
    label: "ui-build",
    input: uiBuildInput(context),
    plan,
    planLabel: implementerPlanLabel(uiBuildInput(context)),
    verification,
    verificationPassed: verification?.passed,
    review,
    reviewApproved: review?.verdict === "approve",
    uxReview,
    uxReviewApproved: uxReview?.verdict === "approve",
    instructions: responseInputText(context, REVIEW_GATE, "instructions"),
    extraLines: designContextLines(context),
  });
}

function testerPrompt(context: WorkflowNodeContext): string {
  return testerPromptFor({
    label: "ui-build",
    input: uiBuildInput(context),
    plan: planOutput(context),
    implementation: implementationOutput(context),
    extraLines: designContextLines(context),
  });
}

function reviewerPrompt(context: WorkflowNodeContext): string {
  return reviewerPromptFor({
    label: "ui-build",
    input: uiBuildInput(context),
    plan: planOutput(context),
    implementation: implementationOutput(context),
    verification: verificationOutput(context),
    extraLines: designContextLines(context),
  });
}

function uxReviewerPrompt(context: WorkflowNodeContext): string {
  const input = uiBuildInput(context);
  const plan = planOutput(context);
  const implementation = implementationOutput(context);
  const verification = verificationOutput(context);
  const review = reviewOutput(context);
  return [
    "You are the UX reviewer for one scoped ui-build. Review only; do not edit files.",
    ...workerRules(input),
    "",
    `Review usability, visual quality, design-language adherence, and UI-plan adherence in the working tree against ${input.baseBranch}, the plan, the validated design artifact manifest, and the task.`,
    "Your tools include bash only so you can inspect the working tree, markup, styles, and run checks; the allowlist cannot restrict bash to read-only commands, so this is prompt-only enforcement.",
    "Editing is forbidden in this step: never use bash, or any other tool, to create, modify, delete, or move a file.",
    "No browser or screenshot tool is available in this version: review from the source, markup, CSS, the design plan manifest, and runnable checks.",
    "Report findings with area usability|visual-quality|design-language-adherence|ui-plan-adherence, severity error|warning|info, summary, and an optional repository-relative path.",
    "Use severity error for a defect that must block acceptance, warning for a real concern that does not block, and info for context.",
    "Approve only when there is no error finding and the UI follows the design language and UI plan well enough for a person to accept.",
    "",
    ...designContextLines(context),
    "",
    ...(plan === undefined ? [] : ["Plan:", JSON.stringify(plan), ""]),
    ...(implementation === undefined
      ? []
      : ["Implementer report:", JSON.stringify(implementation), ""]),
    ...(verification === undefined ? [] : ["Verification:", JSON.stringify(verification), ""]),
    ...(review === undefined ? [] : ["Review:", JSON.stringify(review), ""]),
    ...REPORT_RULES,
    'Use verdict "changes_requested" with at least one finding whenever an error finding remains.',
    "Every finding path is repository-relative, with no absolute form and no '..' segment.",
    `The run title is: ui-build: ${firstLine(input.task)}`,
  ].join("\n");
}

function planPresentation(context: WorkflowNodeContext): DecisionPresentation {
  const input = uiBuildInput(context);
  const plan = planOutput(context);
  if (plan === undefined) throw new Error("ui-build plan presentation has no plan");
  return {
    schema: "pi-workflows.decision-presentation.v1",
    summary: plan.summary,
    blocks: [
      { kind: "section", title: "Task" },
      { kind: "paragraph", text: input.task },
      { kind: "section", title: "Scope" },
      { kind: "paragraph", text: input.scope },
      { kind: "section", title: "Steps" },
      { kind: "bullets", items: plan.steps },
      ...(plan.files.length === 0
        ? []
        : [
            { kind: "section" as const, title: "Files" },
            { kind: "bullets" as const, items: plan.files },
          ]),
      ...(plan.tests.length === 0
        ? []
        : [
            { kind: "section" as const, title: "Tests" },
            { kind: "bullets" as const, items: plan.tests },
          ]),
      ...(plan.risks.length === 0
        ? []
        : [
            { kind: "section" as const, title: "Risks" },
            { kind: "bullets" as const, items: plan.risks },
          ]),
      { kind: "section", title: "Run settings" },
      {
        kind: "fields",
        items: [
          { label: "Project directory", value: input.projectCwd },
          { label: "Base branch", value: input.baseBranch },
          {
            label: "Design language",
            value: input.designLanguage ?? "designer detects or offers options",
          },
          { label: "Artifact directory", value: input.artifactDir },
          { label: "Repair and replan rounds", value: String(input.maxRepairRounds) },
          {
            label: "Commit",
            value: input.authority.commit ? "authorized after acceptance" : "not authorized",
          },
        ],
      },
    ],
  };
}

function designPresentation(context: WorkflowNodeContext): DecisionPresentation {
  const input = uiBuildInput(context);
  const manifest = designArtifactManifestOutput(context);
  if (manifest === undefined)
    throw new Error("ui-build design presentation has no design artifact");
  const plan = planOutput(context);
  const language = manifest.designLanguage;
  return {
    schema: "pi-workflows.decision-presentation.v1",
    summary: `Design plan for ${language.name} (${language.mode})`,
    blocks: [
      { kind: "section", title: "Task" },
      { kind: "paragraph", text: input.task },
      ...(plan === undefined
        ? []
        : [
            { kind: "section" as const, title: "Plan" },
            { kind: "paragraph" as const, text: plan.summary },
          ]),
      { kind: "section", title: "Design language" },
      {
        kind: "fields",
        items: [
          { label: "Name", value: language.name },
          { label: "Mode", value: language.mode },
          { label: "Rationale", value: language.rationale },
          ...(language.evidence.length === 0
            ? []
            : [{ label: "Evidence", value: language.evidence.join(", ") }]),
        ],
      },
      ...(manifest.options.length === 0
        ? []
        : [
            { kind: "section" as const, title: "Design language options" },
            {
              kind: "bullets" as const,
              items: manifest.options.map(
                (option) => `${option.id}: ${option.name} — ${option.description}`,
              ),
            },
          ]),
      {
        kind: "fields",
        items: [
          { label: "Screens", value: String(manifest.screens.length) },
          { label: "Components", value: String(manifest.components.length) },
        ],
      },
      ...(manifest.screens.length === 0
        ? []
        : [
            { kind: "section" as const, title: "Screens" },
            {
              kind: "bullets" as const,
              items: manifest.screens.map(
                (screen) => `${screen.id}: ${screen.name} — ${screen.purpose}`,
              ),
            },
          ]),
      ...(manifest.components.length === 0
        ? []
        : [
            { kind: "section" as const, title: "Components" },
            {
              kind: "bullets" as const,
              items: manifest.components.map(
                (component) => `${component.id}: ${component.name} — ${component.purpose}`,
              ),
            },
          ]),
      { kind: "section", title: "Accessibility" },
      {
        kind: "fields",
        items: [
          { label: "Contrast", value: manifest.accessibility.contrast.join("; ") || "none listed" },
          { label: "Focus", value: manifest.accessibility.focus.join("; ") || "none listed" },
          { label: "Keyboard", value: manifest.accessibility.keyboard.join("; ") || "none listed" },
          { label: "Semantic", value: manifest.accessibility.semantic.join("; ") || "none listed" },
          {
            label: "Responsive",
            value: manifest.accessibility.responsive.join("; ") || "none listed",
          },
        ],
      },
      { kind: "section", title: "Design artifact" },
      {
        kind: "fields",
        items: [
          { label: "Path", value: manifest.path },
          { label: "SHA-256 fingerprint", value: manifest.sha256.slice(0, 16) },
          { label: "Bytes", value: String(manifest.bytes) },
          { label: "Media type", value: manifest.mediaType },
        ],
      },
      ...(manifest.assumptions.length === 0
        ? []
        : [
            { kind: "section" as const, title: "Assumptions" },
            { kind: "bullets" as const, items: manifest.assumptions },
          ]),
      ...(manifest.risks.length === 0
        ? []
        : [
            { kind: "section" as const, title: "Risks" },
            { kind: "bullets" as const, items: manifest.risks },
          ]),
      { kind: "section", title: "Run settings" },
      {
        kind: "fields",
        items: [
          { label: "Project directory", value: input.projectCwd },
          { label: "Base branch", value: input.baseBranch },
          { label: "Repair and replan rounds", value: String(input.maxRepairRounds) },
          {
            label: "Commit on accept",
            value: input.authority.commit ? "yes, local only" : "no",
          },
        ],
      },
    ],
  };
}

function reviewPresentation(context: WorkflowNodeContext): DecisionPresentation {
  const input = uiBuildInput(context);
  const plan = planOutput(context);
  const manifest = designArtifactManifestOutput(context);
  const implementation = implementationOutput(context);
  const verification = verificationOutput(context);
  const review = reviewOutput(context);
  const uxReview = uxReviewOutput(context);
  return {
    schema: "pi-workflows.decision-presentation.v1",
    summary: uxReview?.summary ?? review?.summary ?? "Review the verified UI change.",
    blocks: [
      { kind: "section", title: "Task" },
      { kind: "paragraph", text: input.task },
      ...(plan === undefined
        ? []
        : [
            { kind: "section" as const, title: "Plan" },
            { kind: "paragraph" as const, text: plan.summary },
          ]),
      ...(manifest === undefined
        ? []
        : [
            { kind: "section" as const, title: "Design plan" },
            {
              kind: "fields" as const,
              items: [
                {
                  label: "Design language",
                  value: `${manifest.designLanguage.name} (${manifest.designLanguage.mode})`,
                },
                { label: "Artifact path", value: manifest.path },
                { label: "SHA-256 fingerprint", value: manifest.sha256.slice(0, 16) },
                { label: "Bytes", value: String(manifest.bytes) },
              ],
            },
          ]),
      ...(implementation === undefined
        ? []
        : [
            { kind: "section" as const, title: "Implementation" },
            { kind: "paragraph" as const, text: implementation.summary },
            ...(implementation.changedFiles.length === 0
              ? []
              : [
                  { kind: "section" as const, title: "Changed files" },
                  { kind: "bullets" as const, items: implementation.changedFiles },
                ]),
          ]),
      ...(verification === undefined
        ? []
        : [
            { kind: "section" as const, title: "Verification" },
            {
              kind: "fields" as const,
              items: [
                { label: "Passed", value: String(verification.passed) },
                { label: "Commands", value: String(verification.commands.length) },
              ],
            },
            ...(verification.notes.length === 0
              ? []
              : [{ kind: "bullets" as const, items: verification.notes }]),
          ]),
      ...(review === undefined || review.findings.length === 0
        ? []
        : [
            { kind: "section" as const, title: "Review findings" },
            {
              kind: "bullets" as const,
              items: review.findings.map(
                (finding) => `${finding.severity}: ${finding.path}: ${finding.summary}`,
              ),
            },
          ]),
      ...(uxReview === undefined || uxReview.findings.length === 0
        ? []
        : [
            { kind: "section" as const, title: "UX review findings" },
            {
              kind: "bullets" as const,
              items: uxReview.findings.map(
                (finding) =>
                  `${finding.severity} (${finding.area})${finding.path === undefined ? "" : `: ${finding.path}`}: ${finding.summary}`,
              ),
            },
          ]),
      { kind: "section", title: "Publication" },
      {
        kind: "fields",
        items: [
          { label: "Project directory", value: input.projectCwd },
          { label: "Base branch", value: input.baseBranch },
          { label: "Commit on accept", value: input.authority.commit ? "yes, local only" : "no" },
          {
            label: "Push, pull request, merge, release, deploy",
            value: "not available in this version",
          },
        ],
      },
    ],
  };
}

function humanGates(context: WorkflowNodeContext): boolean {
  return uiBuildInput(context).approvalMode === "human";
}

function assertHumanGate(context: WorkflowNodeContext, gate: "plan" | "design" | "review"): void {
  if (!humanGates(context)) {
    throw new Error(
      `ui-build ${gate} gate requires approvalMode human; approvalMode none declares no human gates`,
    );
  }
}

function routePlan(context: WorkflowNodeContext): { route: "human" | "design" } {
  const input = uiBuildInput(context);
  return {
    route: input.approvalMode === "human" && input.requirePlanApproval ? "human" : "design",
  };
}

function routeReplan(context: WorkflowNodeContext): { route: "plan" | "blocked" } {
  const repairs = repairCounts(context);
  return repairs.planReplans > repairs.limit ? { route: "blocked" } : { route: "plan" };
}

function routeDesignArtifact(context: WorkflowNodeContext): {
  route: "gate" | "baseline" | "repair" | "blocked";
} {
  const output = latestValidateOutput(context);
  if (output === undefined)
    throw new Error("ui-build has no design artifact validation output to route");
  if (output.ok === true) {
    return { route: uiBuildInput(context).approvalMode === "human" ? "gate" : "baseline" };
  }
  const repairs = repairCounts(context);
  return repairs.designRounds > repairs.limit ? { route: "blocked" } : { route: "repair" };
}

function routeDesignGate(context: WorkflowNodeContext): {
  route: "baseline" | "designer" | "stopped" | "blocked";
} {
  const response = context.outputs[DESIGN_GATE];
  if (!isRecord(response) || typeof response.choice !== "string") {
    throw new Error("ui-build has no design gate output to route");
  }
  if (response.choice === "stop") return { route: "stopped" };
  if (response.choice === "approve") return { route: "baseline" };
  const repairs = repairCounts(context);
  return repairs.designRounds > repairs.limit ? { route: "blocked" } : { route: "designer" };
}

function routeVerification(context: WorkflowNodeContext): {
  route: "review" | "repair" | "blocked";
} {
  const verification = verificationOutput(context);
  if (verification === undefined) throw new Error("ui-build has no verification output to route");
  if (verification.passed) return { route: "review" };
  const repairs = repairCounts(context);
  return repairs.verificationFailures > repairs.limit ? { route: "blocked" } : { route: "repair" };
}

function routeReview(context: WorkflowNodeContext): {
  route: "uxReview" | "repair" | "blocked";
} {
  const review = reviewOutput(context);
  if (review === undefined) throw new Error("ui-build has no review output to route");
  if (review.verdict === "approve") return { route: "uxReview" };
  const repairs = repairCounts(context);
  return repairs.reviewFailures + repairs.humanChangeRounds > repairs.limit
    ? { route: "blocked" }
    : { route: "repair" };
}

function routeUxReview(context: WorkflowNodeContext): {
  route: "human" | "unaccepted" | "repair" | "blocked";
} {
  const uxReview = uxReviewOutput(context);
  if (uxReview === undefined) throw new Error("ui-build has no UX review output to route");
  if (uxReview.verdict === "approve") {
    return { route: humanGates(context) ? "human" : "unaccepted" };
  }
  const repairs = repairCounts(context);
  return repairs.uxReviewFailures + repairs.humanChangeRounds > repairs.limit
    ? { route: "blocked" }
    : { route: "repair" };
}

function routeHumanRepair(context: WorkflowNodeContext): {
  route: "implement" | "blocked";
} {
  const repairs = repairCounts(context);
  return repairs.humanChangeRounds > repairs.limit ? { route: "blocked" } : { route: "implement" };
}

function routeCommit(context: WorkflowNodeContext): { route: "commit" | "skip" } {
  return { route: uiBuildInput(context).authority.commit ? "commit" : "skip" };
}

function reportEvidence(context: WorkflowNodeContext): UiBuildEvidence {
  const plan = planOutput(context);
  const designArtifact = designArtifactManifestOutput(context);
  const implementation = implementationOutput(context);
  const verification = verificationOutput(context);
  const review = reviewOutput(context);
  const uxReview = uxReviewOutput(context);
  return {
    ...(plan === undefined ? {} : { plan }),
    ...(designArtifact === undefined ? {} : { designArtifact }),
    ...(implementation === undefined ? {} : { implementation }),
    ...(verification === undefined ? {} : { verification }),
    ...(review === undefined ? {} : { review }),
    ...(uxReview === undefined ? {} : { uxReview }),
  };
}

const workerModel = (context: WorkflowNodeContext): string | undefined =>
  uiBuildInput(context).model;

const workerExtensions = (context: WorkflowNodeContext): string[] => {
  const extensions = uiBuildInput(context).extensions;
  if (extensions === undefined) {
    throw new Error(
      "this ui-build run predates the extensions input, so its stored input has no extension list; start a new run instead of resuming it",
    );
  }
  return extensions;
};

function reportBase(context: WorkflowNodeContext): {
  schema: typeof UI_BUILD_REPORT_SCHEMA;
  task: string;
  projectCwd: string;
  baseBranch: string;
  scope: string;
  authority: UiBuildAuthority;
  approvalMode: UiBuildApprovalMode;
  workerModel: string | null;
  workerExtensions: string[];
  rounds: UiBuildRounds;
} {
  const input = uiBuildInput(context);
  return {
    schema: UI_BUILD_REPORT_SCHEMA,
    task: input.task,
    projectCwd: input.projectCwd,
    baseBranch: input.baseBranch,
    scope: input.scope,
    authority: input.authority,
    approvalMode: input.approvalMode,
    workerModel: workerModel(context) ?? null,
    workerExtensions: workerExtensions(context),
    rounds: roundCounts(context),
  };
}

function stoppingGate(context: WorkflowNodeContext): string {
  if (context.outputs[REVIEW_GATE] !== undefined) return REVIEW_GATE;
  if (context.outputs[DESIGN_GATE] !== undefined) return DESIGN_GATE;
  return PLAN_GATE;
}

function stoppedReport(context: WorkflowNodeContext): UiBuildStopped {
  const gate = stoppingGate(context);
  const reason: UiBuildStoppedReason =
    gate === REVIEW_GATE
      ? "review-stopped"
      : gate === DESIGN_GATE
        ? "design-stopped"
        : "plan-stopped";
  const label = gate === REVIEW_GATE ? "review" : gate === DESIGN_GATE ? "design" : "plan";
  return {
    ...reportBase(context),
    status: "stopped",
    reason,
    decision: decisionFrom(context, gate, label),
    ...reportEvidence(context),
  };
}

function blockedRoute(context: WorkflowNodeContext): string {
  const routes = new Set([
    "routeReplan",
    "routeDesignArtifact",
    "routeDesignGate",
    "routeVerification",
    "routeReview",
    "routeUxReview",
    "routeHumanRepair",
  ]);
  const last = [...context.state.steps].reverse().find((step) => routes.has(step.nodeId));
  return last?.nodeId ?? "";
}

function blockedReasonForRoute(route: string): UiBuildBlockedReason {
  if (route === "routeReplan") return "plan-blocked";
  if (route === "routeDesignArtifact" || route === "routeDesignGate") return "design-blocked";
  if (route === "routeVerification") return "verification-blocked";
  if (route === "routeReview") return "review-blocked";
  return "ux-review-blocked";
}

function blockedDetail(context: WorkflowNodeContext, reason: UiBuildBlockedReason): string[] {
  if (reason === "plan-blocked") {
    return planReplanRequests(context).map(
      (instructions, index) => `Replan request ${index + 1}: ${instructions}`,
    );
  }
  if (reason === "design-blocked") {
    return [...designValidationErrorDetails(context), ...designGateChangeRequests(context)];
  }
  if (reason === "verification-blocked") {
    return (verificationOutput(context)?.commands ?? [])
      .filter((check) => check.exitCode !== 0)
      .map((check) => `${check.command} exited ${check.exitCode}: ${check.summary}`);
  }
  if (reason === "review-blocked") {
    return (reviewOutput(context)?.findings ?? [])
      .filter((finding) => finding.severity === "error")
      .map((finding) => `${finding.path}: ${finding.summary}`);
  }
  const uxFindings = (uxReviewOutput(context)?.findings ?? [])
    .filter((finding) => finding.severity === "error")
    .map(
      (finding) =>
        `${finding.area}${finding.path === undefined ? "" : ` at ${finding.path}`}: ${finding.summary}`,
    );
  const humanRequests = humanChoiceInputs(
    context,
    REVIEW_GATE,
    "changes",
    "instructions",
    "no instructions were recorded for this change request",
  ).map((instructions, index) => `Person-requested change ${index + 1}: ${instructions}`);
  return [...uxFindings, ...humanRequests];
}

function blockedCounts(repairs: UiBuildRepairs, reason: UiBuildBlockedReason): string {
  if (reason === "plan-blocked") {
    return `${repairs.planReplans} person-requested replan round(s)`;
  }
  if (reason === "design-blocked") return `${repairs.designRounds} design round(s)`;
  if (reason === "verification-blocked") {
    return `${repairs.verificationFailures} failed verification report(s)`;
  }
  if (reason === "review-blocked") {
    return `${repairs.reviewFailures} changes_requested review(s) and ${repairs.humanChangeRounds} person-requested change round(s)`;
  }
  return `${repairs.uxReviewFailures} changes_requested UX review(s) and ${repairs.humanChangeRounds} person-requested change round(s)`;
}

function blockedReport(context: WorkflowNodeContext): UiBuildBlocked {
  const route = blockedRoute(context);
  const reason = blockedReasonForRoute(route);
  const repairs = repairCounts(context);
  const detail = blockedDetail(context, reason);
  const notCommitted =
    reason === "plan-blocked"
      ? "No implementation started from an unapproved plan, so nothing was committed."
      : reason === "design-blocked"
        ? "No implementation started without an approved design plan, so nothing was committed."
        : humanGates(context)
          ? "Accepted work stayed in the working tree and was not committed."
          : "The reviewed changes stayed in the working tree and were not committed; no person accepted them.";
  return {
    ...reportBase(context),
    status: "blocked",
    reason,
    repairs,
    blocker: [
      `ui-build repair limit is ${repairs.limit}; ${blockedCounts(repairs, reason)} exhausted it.`,
      notCommitted,
      ...(detail.length === 0
        ? ["The report that exhausted the bound named no specific failure."]
        : detail),
    ].join(" "),
    ...reportEvidence(context),
  };
}

function requiredDesignArtifact(context: WorkflowNodeContext): DesignArtifactManifest {
  const manifest = designArtifactManifestOutput(context);
  if (manifest === undefined) throw new Error("ui-build has no validated design artifact");
  return manifest;
}

function finish(context: WorkflowNodeContext): UiBuildAccepted {
  const input = uiBuildInput(context);
  if (input.approvalMode !== "human") {
    throw new Error(
      "ui-build accepted result requires approvalMode human; use the unaccepted result",
    );
  }
  const plan = planOutput(context);
  const implementation = implementationOutput(context);
  const verification = verificationOutput(context);
  const review = reviewOutput(context);
  const uxReview = uxReviewOutput(context);
  const designArtifact = requiredDesignArtifact(context);
  if (plan === undefined) throw new Error("ui-build finished without a plan");
  if (implementation === undefined) throw new Error("ui-build finished without an implementation");
  if (verification === undefined) throw new Error("ui-build finished without verification");
  if (review === undefined) throw new Error("ui-build finished without a review");
  if (uxReview === undefined) throw new Error("ui-build finished without a UX review");
  if (review.verdict !== "approve")
    throw new Error("ui-build accepted result requires an approving review");
  if (uxReview.verdict !== "approve") {
    throw new Error("ui-build accepted result requires an approving uxReview");
  }
  const planDecision =
    input.requirePlanApproval && context.outputs[PLAN_GATE] !== undefined
      ? decisionFrom(context, PLAN_GATE, "plan")
      : undefined;
  return {
    status: "accepted",
    ...reportBase(context),
    approvalMode: "human",
    accepted: true,
    acceptedBy: "human",
    plan,
    designArtifact,
    implementation,
    verification,
    review,
    uxReview,
    ...(planDecision === undefined ? {} : { planDecision }),
    designDecision: decisionFrom(context, DESIGN_GATE, "design"),
    decision: decisionFrom(context, REVIEW_GATE, "review"),
    commit:
      context.outputs.commit === undefined
        ? {
            committed: false,
            adopted: false,
            reason: "authority.commit is false; the accepted change stays in the working tree",
          }
        : parseUiBuildCommit(context.outputs.commit),
  };
}

function unacceptedReport(context: WorkflowNodeContext): UiBuildUnaccepted {
  const input = uiBuildInput(context);
  if (input.approvalMode !== "none") {
    throw new Error("ui-build unaccepted result requires approvalMode none");
  }
  const plan = planOutput(context);
  const implementation = implementationOutput(context);
  const verification = verificationOutput(context);
  const review = reviewOutput(context);
  const uxReview = uxReviewOutput(context);
  const designArtifact = requiredDesignArtifact(context);
  if (plan === undefined) throw new Error("ui-build unaccepted result has no plan");
  if (implementation === undefined)
    throw new Error("ui-build unaccepted result has no implementation");
  if (verification === undefined) throw new Error("ui-build unaccepted result has no verification");
  if (review === undefined) throw new Error("ui-build unaccepted result has no review");
  if (uxReview === undefined) throw new Error("ui-build unaccepted result has no UX review");
  if (review.verdict !== "approve")
    throw new Error("ui-build unaccepted result requires an approving review");
  if (uxReview.verdict !== "approve") {
    throw new Error("ui-build unaccepted result requires an approving uxReview");
  }
  return {
    status: "unaccepted",
    ...reportBase(context),
    approvalMode: "none",
    accepted: false,
    acceptedBy: null,
    note: "An independent reviewing agent approved this change against the plan, the design artifact, and the verification evidence, and the UX review approved it. No person accepted it: it is unaccepted work, it was not committed, and nothing may be merged on this review alone.",
    plan,
    designArtifact,
    implementation,
    verification,
    review,
    uxReview,
    commit: {
      committed: false,
      adopted: false,
      reason:
        "approvalMode none never commits: no person accepted the work, so the reviewed change stays in the working tree",
    },
  };
}

function prepareArtifact(context: WorkflowActionContext) {
  const input = uiBuildInput(context);
  return prepareDesignArtifactRun({
    artifactRoot: artifactRootOf(context),
    runId: workflowRunId(context),
    projectCwd: input.projectCwd,
  });
}

function validateDesignArtifact(context: WorkflowActionContext) {
  const input = uiBuildInput(context);
  const runId = workflowRunId(context);
  const round = Math.max(1, visitCount(context, DESIGNER_NODE));
  const errors: string[] = [];
  let report: DesignerReport | undefined;
  try {
    report = validateDesignerReportForInput(reportData(context, DESIGNER_NODE), {
      input,
      latestDesignGate: latestDesignGateResponse(context) as
        | { choice?: unknown; input?: Record<string, unknown> }
        | undefined,
    });
  } catch (error) {
    errors.push(errorMessage(error));
  }
  const fileValidation = validateDesignArtifactFile({
    artifactRoot: artifactRootOf(context),
    runId,
    round,
    projectCwd: input.projectCwd,
  });
  if (!fileValidation.ok) return { ok: false, errors: [...errors, ...fileValidation.errors] };
  if (errors.length > 0 || report === undefined) return { ok: false, errors };
  const manifest = buildDesignArtifactManifest({
    runId,
    round,
    file: fileValidation.file,
    report,
  });
  return { ok: true, manifest, generatedAt: fileValidation.file.generatedAt };
}

async function baseline(context: WorkflowNodeContext) {
  return await captureRepositoryBaseline(projectCwd(context), context.signal);
}

async function commitAcceptedChange(context: WorkflowActionContext): Promise<unknown> {
  return await commitAcceptedChangeFor(context, {
    label: "ui-build",
    gateNodeId: REVIEW_GATE,
    implementationNodeId: IMPLEMENT_NODE,
    markerPrefix: COMMIT_MARKER,
    subjectPrefix: "ui-build: ",
    scopeLabel: "UI build scope",
    parseImplementation: parseUiBuildImplementation,
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const workerProjectCwd = (context: WorkflowNodeContext): string => projectCwd(context);
const workerTimeout = (context: WorkflowNodeContext): number =>
  uiBuildInput(context).nodeTimeoutMinutes * 60_000;

const designerReportExample = {
  summary: "A compact settings screen using the repository's existing design language",
  designLanguage: {
    mode: "detected",
    name: "repository-theme",
    evidence: ["src/theme.ts"],
    rationale: "The repository already defines colors and typography in one theme module.",
  },
  options: [],
  screens: [
    {
      id: "settings",
      name: "Settings",
      purpose: "Edit the account preferences",
      states: ["default", "saving"],
      files: ["src/settings.tsx"],
    },
  ],
  components: [
    {
      id: "toggle-row",
      name: "Toggle row",
      purpose: "One labelled preference switch",
      states: ["off", "on", "disabled"],
      files: ["src/components/ToggleRow.tsx"],
    },
  ],
  tokens: {
    colors: [{ name: "surface", value: "#ffffff" }],
    typography: [{ name: "body", value: "16px/1.5 system-ui" }],
    spacing: [{ name: "sm", value: "8px" }],
    radius: [{ name: "md", value: "8px" }],
    motion: [{ name: "fast", value: "120ms ease-out" }],
  },
  accessibility: {
    contrast: ["Body text meets 4.5:1 contrast"],
    focus: ["Visible focus ring on every control"],
    keyboard: ["Every toggle is reachable by keyboard"],
    semantic: ["Use labelled controls"],
    responsive: ["Layout stacks under 480px"],
  },
  assumptions: ["The existing theme module is the source of truth"],
  risks: ["The settings route is not covered by component tests"],
};

const uxReviewExample = {
  verdict: "approve",
  summary: "The UI follows the design plan and the existing design language",
  findings: [],
};

export const uiBuildWorkflow = defineWorkflow({
  source: import.meta.url,
  contractId: "pi-workflows.ui-build.v1",
  name: "ui-build",
  input: parseUiBuildInput,
  title: ({ input }) => `ui-build: ${firstLine((input as UiBuildInput).task)}`,
  startAt: PLAN_NODE,
  maxSteps: 200,
  exits: {
    accepted: { from: "finish", validate: parseUiBuildAccepted },
    unaccepted: { from: "unaccepted", validate: parseUiBuildUnaccepted },
    stopped: { from: "stopped", validate: parseUiBuildStopped },
    blocked: { from: "blocked", validate: parseUiBuildBlocked },
  },
  nodes: {
    [PLAN_NODE]: coAgent({
      role: "planner",
      prompt: plannerPrompt,
      projectCwd: workerProjectCwd,
      model: workerModel,
      extensions: workerExtensions,
      allowedTools: ["read", "grep", "find", "ls"],
      reportSchema: PLAN_SCHEMA,
      reportExample: {
        summary: "Add the requested input validation",
        steps: ["Read the parser", "Reject the empty value", "Add a focused test"],
        files: ["src/parser.ts", "test/parser.test.ts"],
        tests: ["npm test -- parser"],
        risks: ["The parser has another caller"],
      },
      validate: parseUiBuildPlan,
      timeoutMs: workerTimeout,
      statusDetail: "planning",
      workerRetention: "on-failure",
    }),
    routePlan: compute({ run: routePlan }),
    approvePlan: humanDecision({
      audience: "operator",
      choices: planChoices,
      request: (context) => {
        assertHumanGate(context, "plan");
        const input = uiBuildInput(context);
        return {
          title: "Approve the ui-build plan",
          subject: {
            task: input.task,
            projectCwd: input.projectCwd,
            baseBranch: input.baseBranch,
            scope: input.scope,
            plan: planOutput(context),
          },
          presentation: planPresentation(context),
        };
      },
    }),
    routeReplan: compute({ run: routeReplan }),
    prepareArtifact: action({
      effect: idempotentEffect("ui-build.artifact.prepare"),
      run: prepareArtifact,
    }),
    [DESIGNER_NODE]: coAgent({
      role: "designer",
      prompt: designerPrompt,
      projectCwd: workerProjectCwd,
      model: workerModel,
      extensions: workerExtensions,
      allowedTools: ["read", "write", "grep", "find", "ls"],
      reportSchema: DESIGNER_REPORT_SCHEMA,
      reportExample: designerReportExample,
      validate: parseDesignerReport,
      timeoutMs: workerTimeout,
      statusDetail: "designing",
      workerRetention: "on-failure",
    }),
    [VALIDATE_NODE]: action({
      effect: idempotentEffect("ui-build.artifact.validate"),
      run: validateDesignArtifact,
    }),
    routeDesignArtifact: compute({ run: routeDesignArtifact }),
    approveDesign: humanDecision({
      audience: "operator",
      choices: designChoices,
      request: (context) => {
        assertHumanGate(context, "design");
        const input = uiBuildInput(context);
        const manifest = designArtifactManifestOutput(context);
        return {
          title: "Approve the design plan",
          subject: {
            task: input.task,
            projectCwd: input.projectCwd,
            baseBranch: input.baseBranch,
            scope: input.scope,
            plan: planOutput(context),
            designArtifact: manifest,
            designLanguage: manifest?.designLanguage,
            options: manifest?.options,
            authority: input.authority,
          },
          presentation: designPresentation(context),
        };
      },
    }),
    routeDesignGate: compute({ run: routeDesignGate }),
    baseline: compute({ run: baseline }),
    [IMPLEMENT_NODE]: coAgent({
      role: "implementer",
      prompt: implementerPrompt,
      projectCwd: workerProjectCwd,
      model: workerModel,
      extensions: workerExtensions,
      allowedTools: ["read", "write", "edit", "bash", "grep", "find", "ls"],
      reportSchema: IMPLEMENTATION_SCHEMA,
      reportExample: {
        summary: "Rejected the empty value and covered it with one test",
        changedFiles: ["src/parser.ts", "test/parser.test.ts"],
        notes: ["npm test -- parser passed"],
      },
      validate: parseUiBuildImplementation,
      timeoutMs: workerTimeout,
      statusDetail: "implementing",
      workerRetention: "on-failure",
    }),
    [VERIFY_NODE]: coAgent({
      role: "tester",
      prompt: testerPrompt,
      projectCwd: workerProjectCwd,
      model: workerModel,
      extensions: workerExtensions,
      allowedTools: ["read", "bash", "grep", "find", "ls"],
      reportSchema: VERIFICATION_SCHEMA,
      reportExample: {
        passed: true,
        commands: [{ command: "npm test -- parser", exitCode: 0, summary: "parser tests passed" }],
        notes: [],
      },
      validate: parseUiBuildVerification,
      timeoutMs: workerTimeout,
      statusDetail: "verifying",
      workerRetention: "on-failure",
    }),
    routeVerification: compute({ run: routeVerification }),
    [REVIEW_NODE]: coAgent({
      role: "reviewer",
      prompt: reviewerPrompt,
      projectCwd: workerProjectCwd,
      model: workerModel,
      extensions: workerExtensions,
      allowedTools: ["read", "bash", "grep", "find", "ls"],
      reportSchema: REVIEW_SCHEMA,
      reportExample: {
        verdict: "approve",
        summary: "The change is focused and the reported test covers it",
        findings: [],
      },
      validate: parseUiBuildReview,
      timeoutMs: workerTimeout,
      statusDetail: "reviewing",
      onMissingReport: "fail",
      workerRetention: "on-failure",
    }),
    routeReview: compute({ run: routeReview }),
    [UX_REVIEW_NODE]: coAgent({
      role: "uxReviewer",
      prompt: uxReviewerPrompt,
      projectCwd: workerProjectCwd,
      model: workerModel,
      extensions: workerExtensions,
      allowedTools: ["read", "bash", "grep", "find", "ls"],
      reportSchema: UX_REVIEW_SCHEMA,
      reportExample: uxReviewExample,
      validate: parseUiBuildUxReview,
      timeoutMs: workerTimeout,
      statusDetail: "reviewing UX",
      onMissingReport: "fail",
      workerRetention: "on-failure",
    }),
    routeUxReview: compute({ run: routeUxReview }),
    [REVIEW_GATE]: humanDecision({
      audience: "operator",
      choices: reviewChoices,
      request: (context) => {
        assertHumanGate(context, "review");
        const input = uiBuildInput(context);
        return {
          title: "Accept the reviewed ui-build",
          subject: {
            task: input.task,
            projectCwd: input.projectCwd,
            plan: planOutput(context),
            designArtifact: designArtifactManifestOutput(context),
            implementation: implementationOutput(context),
            verification: verificationOutput(context),
            review: reviewOutput(context),
            uxReview: uxReviewOutput(context),
            authority: input.authority,
          },
          presentation: reviewPresentation(context),
        };
      },
    }),
    routeHumanRepair: compute({ run: routeHumanRepair }),
    routeCommit: compute({ run: routeCommit }),
    commit: action({
      effect: idempotentEffect("git.commit"),
      run: commitAcceptedChange,
    }),
    finish: compute({ run: finish }),
    unaccepted: compute({ run: unacceptedReport }),
    stopped: compute({ run: stoppedReport }),
    blocked: compute({ run: blockedReport }),
  },
  edges: [
    { from: PLAN_NODE, to: "routePlan" },
    {
      from: "routePlan",
      switch: { on: "$.route", cases: { human: PLAN_GATE, design: "prepareArtifact" } },
    },
    humanDecisionEdge({
      from: "approvePlan",
      choices: planChoices,
      cases: { continue: "prepareArtifact", replan: "routeReplan", stop: "stopped" },
    }),
    {
      from: "routeReplan",
      switch: { on: "$.route", cases: { plan: PLAN_NODE, blocked: "blocked" } },
    },
    { from: "prepareArtifact", to: DESIGNER_NODE },
    { from: DESIGNER_NODE, to: VALIDATE_NODE },
    { from: VALIDATE_NODE, to: "routeDesignArtifact" },
    {
      from: "routeDesignArtifact",
      switch: {
        on: "$.route",
        cases: {
          gate: DESIGN_GATE,
          baseline: "baseline",
          repair: DESIGNER_NODE,
          blocked: "blocked",
        },
      },
    },
    humanDecisionEdge({
      from: "approveDesign",
      choices: designChoices,
      cases: {
        approve: "routeDesignGate",
        choose: "routeDesignGate",
        changeDesign: "routeDesignGate",
        stop: "routeDesignGate",
      },
    }),
    {
      from: "routeDesignGate",
      switch: {
        on: "$.route",
        cases: {
          baseline: "baseline",
          designer: DESIGNER_NODE,
          stopped: "stopped",
          blocked: "blocked",
        },
      },
    },
    { from: "baseline", to: IMPLEMENT_NODE },
    { from: IMPLEMENT_NODE, to: VERIFY_NODE },
    { from: VERIFY_NODE, to: "routeVerification" },
    {
      from: "routeVerification",
      switch: {
        on: "$.route",
        cases: { review: REVIEW_NODE, repair: IMPLEMENT_NODE, blocked: "blocked" },
      },
    },
    { from: REVIEW_NODE, to: "routeReview" },
    {
      from: "routeReview",
      switch: {
        on: "$.route",
        cases: { uxReview: UX_REVIEW_NODE, repair: IMPLEMENT_NODE, blocked: "blocked" },
      },
    },
    { from: UX_REVIEW_NODE, to: "routeUxReview" },
    {
      from: "routeUxReview",
      switch: {
        on: "$.route",
        cases: {
          human: REVIEW_GATE,
          unaccepted: "unaccepted",
          repair: IMPLEMENT_NODE,
          blocked: "blocked",
        },
      },
    },
    humanDecisionEdge({
      from: "humanReview",
      choices: reviewChoices,
      cases: { accept: "routeCommit", changes: "routeHumanRepair", stop: "stopped" },
    }),
    {
      from: "routeHumanRepair",
      switch: { on: "$.route", cases: { implement: IMPLEMENT_NODE, blocked: "blocked" } },
    },
    { from: "routeCommit", switch: { on: "$.route", cases: { commit: "commit", skip: "finish" } } },
    { from: "commit", to: "finish" },
  ],
});

export default uiBuildWorkflow;
