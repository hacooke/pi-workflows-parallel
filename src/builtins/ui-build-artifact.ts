/**
 * Deterministic HTML design-artifact contract for the built-in `ui-build`
 * workflow: path derivation, containment, CSP, conservative static-HTML
 * allowlist validation, digest/byte manifest, and the designer/UX report
 * schemas and parsers.
 *
 * The HTML artifact lives on disk outside the repository. Report data, run
 * state, and decision presentations carry only its path, digest, and a small
 * summary of the design plan, never the HTML itself.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hasParentSegment } from "../workflows/path-rules.js";
import {
  exactKeys,
  integerInRange,
  nonEmptyText,
  parseChangedPath,
  record,
  textList,
} from "./scoped-change/contract.js";
import {
  PATH_SCHEMA,
  SCOPED_REVIEW_CONDITIONALS,
  conditional,
  type ScopedFindingSeverity,
  type ScopedReviewVerdict,
} from "./scoped-change/reports.js";

export const UI_BUILD_ARTIFACT_SCHEMA = "pi-workflows.ui-design-artifact.v1";
export const UI_BUILD_ARTIFACT_MEDIA_TYPE = "text/html";
export const UI_BUILD_ARTIFACT_MAX_BYTES = 5 * 1024 * 1024;
export const UI_BUILD_ARTIFACT_CSP_CONTENT =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
export const UI_BUILD_ARTIFACT_CSP = `<meta http-equiv="Content-Security-Policy" content="${UI_BUILD_ARTIFACT_CSP_CONTENT}">`;
export const UI_BUILD_ARTIFACT_FILE_PREFIX = "design-plan-r";

export function defaultUiBuildArtifactRoot(): string {
  return path.join(os.homedir(), ".pi", "agent", "workflows", "artifacts");
}

export const UI_BUILD_DESIGN_LANGUAGE_MODES = [
  "detected",
  "proposed",
  "selected",
  "assumed",
] as const;
export type DesignLanguageMode = (typeof UI_BUILD_DESIGN_LANGUAGE_MODES)[number];

export const UI_BUILD_UX_FINDING_AREAS = [
  "usability",
  "visual-quality",
  "design-language-adherence",
  "ui-plan-adherence",
] as const;
export type UxFindingArea = (typeof UI_BUILD_UX_FINDING_AREAS)[number];

export const UI_BUILD_UX_REVIEW_VERDICTS = ["approve", "changes_requested"] as const;
export type UxReviewVerdict = (typeof UI_BUILD_UX_REVIEW_VERDICTS)[number];

export type DesignLanguage = {
  mode: DesignLanguageMode;
  name: string;
  evidence: string[];
  rationale: string;
};

export type DesignOption = {
  id: string;
  name: string;
  description: string;
  sampleSections: string[];
};

export type DesignElement = {
  id: string;
  name: string;
  purpose: string;
  states: string[];
  files: string[];
};

export type DesignToken = { name: string; value: string };

export type DesignTokens = {
  colors: DesignToken[];
  typography: DesignToken[];
  spacing: DesignToken[];
  radius: DesignToken[];
  motion: DesignToken[];
};

export type DesignAccessibility = {
  contrast: string[];
  focus: string[];
  keyboard: string[];
  semantic: string[];
  responsive: string[];
};

export type DesignerReport = {
  summary: string;
  designLanguage: DesignLanguage;
  options: DesignOption[];
  screens: DesignElement[];
  components: DesignElement[];
  tokens: DesignTokens;
  accessibility: DesignAccessibility;
  assumptions: string[];
  risks: string[];
};

export type DesignArtifactValidation = {
  ok: boolean;
  errors: string[];
};

export type DesignArtifactManifest = {
  schema: typeof UI_BUILD_ARTIFACT_SCHEMA;
  runId: string;
  round: number;
  path: string;
  mediaType: typeof UI_BUILD_ARTIFACT_MEDIA_TYPE;
  bytes: number;
  sha256: string;
  generatedAt?: string;
  designLanguage: DesignLanguage;
  options: DesignOption[];
  screens: DesignElement[];
  components: DesignElement[];
  tokens: DesignTokens;
  accessibility: DesignAccessibility;
  assumptions: string[];
  risks: string[];
  validation: DesignArtifactValidation;
};

export type UxFinding = {
  area: UxFindingArea;
  severity: ScopedFindingSeverity;
  summary: string;
  path?: string;
};

export type UxReview = {
  verdict: UxReviewVerdict;
  summary: string;
  findings: UxFinding[];
};

export const UI_BUILD_HTML_FREE_TEXT_PATTERN = String.raw`^(?![\s\S]*<[A-Za-z!?/])[\s\S]*\S[\s\S]*$`;
export const UI_BUILD_HTML_FREE_PATH_PATTERN = String.raw`^(?![\s\S]*<[A-Za-z!?/])(?=.*\S)(?![A-Za-z]:[\\/])(?![\\/])(?!\.\.(?:[\\/]|$))(?!.*[\\/]\.\.(?:[\\/]|$))[\s\S]+$`;

const DESIGN_TEXT_SCHEMA = {
  type: "string",
  minLength: 1,
  pattern: UI_BUILD_HTML_FREE_TEXT_PATTERN,
} as const;

const DESIGN_PATH_SCHEMA = {
  type: "string",
  minLength: 1,
  pattern: UI_BUILD_HTML_FREE_PATH_PATTERN,
} as const;

const DESIGN_LANGUAGE_SCHEMA = {
  type: "object",
  properties: {
    mode: { type: "string", enum: [...UI_BUILD_DESIGN_LANGUAGE_MODES] },
    name: DESIGN_TEXT_SCHEMA,
    evidence: { type: "array", items: DESIGN_PATH_SCHEMA },
    rationale: DESIGN_TEXT_SCHEMA,
  },
  required: ["mode", "name", "evidence", "rationale"],
  additionalProperties: false,
  allOf: [
    conditional(
      {
        type: "object",
        properties: { mode: { type: "string", enum: ["detected"] } },
        required: ["mode"],
      },
      {
        type: "object",
        properties: { evidence: { type: "array", minItems: 1 } },
        required: ["evidence"],
      },
    ),
  ],
} as const;

const DESIGN_OPTION_SCHEMA = {
  type: "object",
  properties: {
    id: DESIGN_TEXT_SCHEMA,
    name: DESIGN_TEXT_SCHEMA,
    description: DESIGN_TEXT_SCHEMA,
    sampleSections: { type: "array", items: DESIGN_TEXT_SCHEMA, minItems: 1 },
  },
  required: ["id", "name", "description", "sampleSections"],
  additionalProperties: false,
} as const;

const DESIGN_ELEMENT_SCHEMA = {
  type: "object",
  properties: {
    id: DESIGN_TEXT_SCHEMA,
    name: DESIGN_TEXT_SCHEMA,
    purpose: DESIGN_TEXT_SCHEMA,
    states: { type: "array", items: DESIGN_TEXT_SCHEMA },
    files: { type: "array", items: DESIGN_PATH_SCHEMA },
  },
  required: ["id", "name", "purpose", "states", "files"],
  additionalProperties: false,
} as const;

const DESIGN_TOKEN_SCHEMA = {
  type: "object",
  properties: { name: DESIGN_TEXT_SCHEMA, value: DESIGN_TEXT_SCHEMA },
  required: ["name", "value"],
  additionalProperties: false,
} as const;

const DESIGN_TOKENS_SCHEMA = {
  type: "object",
  properties: {
    colors: { type: "array", items: DESIGN_TOKEN_SCHEMA },
    typography: { type: "array", items: DESIGN_TOKEN_SCHEMA },
    spacing: { type: "array", items: DESIGN_TOKEN_SCHEMA },
    radius: { type: "array", items: DESIGN_TOKEN_SCHEMA },
    motion: { type: "array", items: DESIGN_TOKEN_SCHEMA },
  },
  required: ["colors", "typography", "spacing", "radius", "motion"],
  additionalProperties: false,
} as const;

const DESIGN_ACCESSIBILITY_SCHEMA = {
  type: "object",
  properties: {
    contrast: { type: "array", items: DESIGN_TEXT_SCHEMA },
    focus: { type: "array", items: DESIGN_TEXT_SCHEMA },
    keyboard: { type: "array", items: DESIGN_TEXT_SCHEMA },
    semantic: { type: "array", items: DESIGN_TEXT_SCHEMA },
    responsive: { type: "array", items: DESIGN_TEXT_SCHEMA },
  },
  required: ["contrast", "focus", "keyboard", "semantic", "responsive"],
  additionalProperties: false,
} as const;

function designLanguageModeCondition(modes: string[]): {
  type: "object";
  properties: {
    designLanguage: {
      type: "object";
      properties: { mode: { type: "string"; enum: string[] } };
      required: string[];
    };
  };
  required: string[];
} {
  return {
    type: "object",
    properties: {
      designLanguage: {
        type: "object",
        properties: { mode: { type: "string", enum: modes } },
        required: ["mode"],
      },
    },
    required: ["designLanguage"],
  };
}

export const DESIGNER_REPORT_SCHEMA = {
  type: "object",
  properties: {
    summary: DESIGN_TEXT_SCHEMA,
    designLanguage: DESIGN_LANGUAGE_SCHEMA,
    options: { type: "array", items: DESIGN_OPTION_SCHEMA },
    screens: { type: "array", items: DESIGN_ELEMENT_SCHEMA },
    components: { type: "array", items: DESIGN_ELEMENT_SCHEMA },
    tokens: DESIGN_TOKENS_SCHEMA,
    accessibility: DESIGN_ACCESSIBILITY_SCHEMA,
    assumptions: { type: "array", items: DESIGN_TEXT_SCHEMA },
    risks: { type: "array", items: DESIGN_TEXT_SCHEMA },
  },
  required: [
    "summary",
    "designLanguage",
    "options",
    "screens",
    "components",
    "tokens",
    "accessibility",
    "assumptions",
    "risks",
  ],
  additionalProperties: false,
  allOf: [
    conditional(designLanguageModeCondition(["detected", "selected"]), {
      type: "object",
      properties: { options: { type: "array", maxItems: 0 } },
      required: ["options"],
    }),
    conditional(designLanguageModeCondition(["proposed", "assumed"]), {
      type: "object",
      properties: { options: { type: "array", minItems: 2 } },
      required: ["options"],
    }),
  ],
} as const;

export const UX_REVIEW_SCHEMA = {
  type: "object",
  properties: {
    verdict: { type: "string", enum: [...UI_BUILD_UX_REVIEW_VERDICTS] },
    summary: DESIGN_TEXT_SCHEMA,
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          area: { type: "string", enum: [...UI_BUILD_UX_FINDING_AREAS] },
          severity: { type: "string", enum: ["error", "warning", "info"] },
          summary: DESIGN_TEXT_SCHEMA,
          path: DESIGN_PATH_SCHEMA,
        },
        required: ["area", "severity", "summary"],
        additionalProperties: false,
      },
    },
  },
  required: ["verdict", "summary", "findings"],
  additionalProperties: false,
  allOf: SCOPED_REVIEW_CONDITIONALS,
} as const;

function htmlFreeText(value: unknown, label: string): string {
  const text = nonEmptyText(value, label);
  if (HTML_LIKE_PATTERN.test(text)) {
    throw new Error(`${label} must not contain raw HTML`);
  }
  return text;
}

const HTML_LIKE_PATTERN = /<[A-Za-z!?/]/u;

function htmlFreePath(value: unknown, label: string): string {
  const text = parseChangedPath(value, label);
  if (HTML_LIKE_PATTERN.test(text)) {
    throw new Error(`${label} must not contain raw HTML`);
  }
  return text;
}

function htmlFreeTextList(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value.map((item, index) => htmlFreeText(item, `${label}[${index}]`));
}

function parseDesignLanguage(value: unknown, label: string): DesignLanguage {
  const designLanguage = record(value, label);
  exactKeys(designLanguage, ["mode", "name", "evidence", "rationale"], label);
  const mode = designLanguage.mode;
  if (
    typeof mode !== "string" ||
    !(UI_BUILD_DESIGN_LANGUAGE_MODES as readonly string[]).includes(mode)
  ) {
    throw new Error(`${label} mode must be one of ${UI_BUILD_DESIGN_LANGUAGE_MODES.join(", ")}`);
  }
  if (!Array.isArray(designLanguage.evidence)) {
    throw new Error(`${label} evidence must be an array`);
  }
  const evidence = designLanguage.evidence.map((item, index) =>
    htmlFreePath(item, `${label} evidence[${index}]`),
  );
  if (mode === "detected" && evidence.length === 0) {
    throw new Error(`${label} detected requires at least one evidence path`);
  }
  return {
    mode: mode as DesignLanguageMode,
    name: htmlFreeText(designLanguage.name, `${label} name`),
    evidence,
    rationale: htmlFreeText(designLanguage.rationale, `${label} rationale`),
  };
}

function parseDesignOptions(value: unknown, label: string): DesignOption[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  const options = value.map((item, index) => {
    const optionLabel = `${label}[${index}]`;
    const option = record(item, optionLabel);
    exactKeys(option, ["id", "name", "description", "sampleSections"], optionLabel);
    const sampleSections = htmlFreeTextList(option.sampleSections, `${optionLabel} sampleSections`);
    if (sampleSections.length === 0) {
      throw new Error(`${optionLabel} sampleSections must contain at least one section`);
    }
    return {
      id: htmlFreeText(option.id, `${optionLabel} id`),
      name: htmlFreeText(option.name, `${optionLabel} name`),
      description: htmlFreeText(option.description, `${optionLabel} description`),
      sampleSections,
    };
  });
  return options;
}

function parseDesignElements(value: unknown, label: string): DesignElement[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value.map((item, index) => {
    const elementLabel = `${label}[${index}]`;
    const element = record(item, elementLabel);
    exactKeys(element, ["id", "name", "purpose", "states", "files"], elementLabel);
    if (!Array.isArray(element.files)) {
      throw new Error(`${elementLabel} files must be an array`);
    }
    return {
      id: htmlFreeText(element.id, `${elementLabel} id`),
      name: htmlFreeText(element.name, `${elementLabel} name`),
      purpose: htmlFreeText(element.purpose, `${elementLabel} purpose`),
      states: htmlFreeTextList(element.states, `${elementLabel} states`),
      files: element.files.map((file, fileIndex) =>
        htmlFreePath(file, `${elementLabel} files[${fileIndex}]`),
      ),
    };
  });
}

function parseDesignTokens(value: unknown, label: string): DesignTokens {
  const tokens = record(value, label);
  const fields = ["colors", "typography", "spacing", "radius", "motion"] as const;
  exactKeys(tokens, fields, label);
  return Object.fromEntries(
    fields.map((field) => {
      const raw = tokens[field];
      if (!Array.isArray(raw)) throw new Error(`${label} ${field} must be an array`);
      return [
        field,
        raw.map((item, index) => {
          const tokenLabel = `${label} ${field}[${index}]`;
          const token = record(item, tokenLabel);
          exactKeys(token, ["name", "value"], tokenLabel);
          return {
            name: htmlFreeText(token.name, `${tokenLabel} name`),
            value: htmlFreeText(token.value, `${tokenLabel} value`),
          };
        }),
      ];
    }),
  ) as DesignTokens;
}

function parseDesignAccessibility(value: unknown, label: string): DesignAccessibility {
  const accessibility = record(value, label);
  const fields = ["contrast", "focus", "keyboard", "semantic", "responsive"] as const;
  exactKeys(accessibility, fields, label);
  return Object.fromEntries(
    fields.map((field) => [field, htmlFreeTextList(accessibility[field], `${label} ${field}`)]),
  ) as DesignAccessibility;
}

export function parseDesignerReport(value: unknown): DesignerReport {
  const label = "ui-build designer report";
  const report = record(value, label);
  exactKeys(
    report,
    [
      "summary",
      "designLanguage",
      "options",
      "screens",
      "components",
      "tokens",
      "accessibility",
      "assumptions",
      "risks",
    ],
    label,
  );
  const designLanguage = parseDesignLanguage(report.designLanguage, `${label} designLanguage`);
  const options = parseDesignOptions(report.options, `${label} options`);
  if (
    (designLanguage.mode === "detected" || designLanguage.mode === "selected") &&
    options.length > 0
  ) {
    throw new Error(
      `${label} options must be empty when designLanguage mode is ${designLanguage.mode}`,
    );
  }
  if (
    (designLanguage.mode === "proposed" || designLanguage.mode === "assumed") &&
    options.length < 2
  ) {
    throw new Error(
      `${label} options must offer at least two choices when designLanguage mode is ${designLanguage.mode}`,
    );
  }
  return {
    summary: htmlFreeText(report.summary, `${label} summary`),
    designLanguage,
    options,
    screens: parseDesignElements(report.screens, `${label} screens`),
    components: parseDesignElements(report.components, `${label} components`),
    tokens: parseDesignTokens(report.tokens, `${label} tokens`),
    accessibility: parseDesignAccessibility(report.accessibility, `${label} accessibility`),
    assumptions: htmlFreeTextList(report.assumptions, `${label} assumptions`),
    risks: htmlFreeTextList(report.risks, `${label} risks`),
  };
}

export function parseUxReview(value: unknown): UxReview {
  const label = "ui-build UX review";
  const review = record(value, label);
  exactKeys(review, ["verdict", "summary", "findings"], label);
  const verdict = review.verdict;
  if (
    typeof verdict !== "string" ||
    !(UI_BUILD_UX_REVIEW_VERDICTS as readonly string[]).includes(verdict)
  ) {
    throw new Error(`${label} verdict must be one of ${UI_BUILD_UX_REVIEW_VERDICTS.join(", ")}`);
  }
  if (!Array.isArray(review.findings)) throw new Error(`${label} findings must be an array`);
  const findings = review.findings.map((item, index) => {
    const findingLabel = `${label} findings[${index}]`;
    const finding = record(item, findingLabel);
    exactKeys(finding, ["area", "severity", "summary", "path"], findingLabel);
    const area = finding.area;
    if (
      typeof area !== "string" ||
      !(UI_BUILD_UX_FINDING_AREAS as readonly string[]).includes(area)
    ) {
      throw new Error(
        `${findingLabel} area must be one of ${UI_BUILD_UX_FINDING_AREAS.join(", ")}`,
      );
    }
    const severity = finding.severity;
    if (typeof severity !== "string" || !["error", "warning", "info"].includes(severity)) {
      throw new Error(`${findingLabel} severity must be one of error, warning, info`);
    }
    const pathValue =
      finding.path === undefined ? undefined : htmlFreePath(finding.path, `${findingLabel} path`);
    return {
      area: area as UxFindingArea,
      severity: severity as ScopedFindingSeverity,
      summary: htmlFreeText(finding.summary, `${findingLabel} summary`),
      ...(pathValue === undefined ? {} : { path: pathValue }),
    };
  });
  if (verdict === "approve" && findings.some((finding) => finding.severity === "error")) {
    throw new Error(`${label} cannot approve while it reports an error finding`);
  }
  if (verdict === "changes_requested" && findings.length === 0) {
    throw new Error(`${label} changes_requested requires at least one finding`);
  }
  return {
    verdict: verdict as UxReviewVerdict,
    summary: htmlFreeText(review.summary, `${label} summary`),
    findings,
  };
}

export function parseDesignArtifactManifest(value: unknown): DesignArtifactManifest {
  const label = "ui-build design artifact manifest";
  const manifest = record(value, label);
  exactKeys(
    manifest,
    [
      "schema",
      "runId",
      "round",
      "path",
      "mediaType",
      "bytes",
      "sha256",
      "generatedAt",
      "designLanguage",
      "options",
      "screens",
      "components",
      "tokens",
      "accessibility",
      "assumptions",
      "risks",
      "validation",
    ],
    label,
  );
  if (manifest.schema !== UI_BUILD_ARTIFACT_SCHEMA) {
    throw new Error(`${label} schema must be ${UI_BUILD_ARTIFACT_SCHEMA}`);
  }
  const runId = nonEmptyText(manifest.runId, `${label} runId`);
  assertRunIdSegment(runId);
  const round = integerInRange(manifest.round, `${label} round`, 1, 1_000_000);
  const artifactPath = nonEmptyText(manifest.path, `${label} path`);
  if (!path.isAbsolute(artifactPath) || hasParentSegment(artifactPath)) {
    throw new Error(`${label} path must be an absolute path with no '..' segment`);
  }
  if (path.basename(artifactPath) !== designArtifactFileName(round)) {
    throw new Error(`${label} path must end with ${designArtifactFileName(round)}`);
  }
  if (manifest.mediaType !== UI_BUILD_ARTIFACT_MEDIA_TYPE) {
    throw new Error(`${label} mediaType must be ${UI_BUILD_ARTIFACT_MEDIA_TYPE}`);
  }
  const bytes = integerInRange(manifest.bytes, `${label} bytes`, 0, UI_BUILD_ARTIFACT_MAX_BYTES);
  if (typeof manifest.sha256 !== "string" || !/^[0-9a-f]{64}$/u.test(manifest.sha256)) {
    throw new Error(`${label} sha256 must be 64 lowercase hexadecimal characters`);
  }
  const generatedAt =
    manifest.generatedAt === undefined
      ? undefined
      : nonEmptyText(manifest.generatedAt, `${label} generatedAt`);
  const designLanguage = parseDesignLanguage(manifest.designLanguage, `${label} designLanguage`);
  const options = parseDesignOptions(manifest.options, `${label} options`);
  if (
    (designLanguage.mode === "detected" || designLanguage.mode === "selected") &&
    options.length > 0
  ) {
    throw new Error(
      `${label} options must be empty when designLanguage mode is ${designLanguage.mode}`,
    );
  }
  if (
    (designLanguage.mode === "proposed" || designLanguage.mode === "assumed") &&
    options.length < 2
  ) {
    throw new Error(
      `${label} options must offer at least two choices when designLanguage mode is ${designLanguage.mode}`,
    );
  }
  const validation = record(manifest.validation, `${label} validation`);
  exactKeys(validation, ["ok", "errors"], `${label} validation`);
  if (validation.ok !== true) throw new Error(`${label} validation ok must be true`);
  if (
    !Array.isArray(validation.errors) ||
    validation.errors.some((item) => typeof item !== "string")
  ) {
    throw new Error(`${label} validation errors must be an array of strings`);
  }
  return {
    schema: UI_BUILD_ARTIFACT_SCHEMA,
    runId,
    round,
    path: artifactPath,
    mediaType: UI_BUILD_ARTIFACT_MEDIA_TYPE,
    bytes,
    sha256: manifest.sha256,
    ...(generatedAt === undefined ? {} : { generatedAt }),
    designLanguage,
    options,
    screens: parseDesignElements(manifest.screens, `${label} screens`),
    components: parseDesignElements(manifest.components, `${label} components`),
    tokens: parseDesignTokens(manifest.tokens, `${label} tokens`),
    accessibility: parseDesignAccessibility(manifest.accessibility, `${label} accessibility`),
    assumptions: htmlFreeTextList(manifest.assumptions, `${label} assumptions`),
    risks: htmlFreeTextList(manifest.risks, `${label} risks`),
    validation: { ok: true, errors: [...validation.errors] },
  };
}

export function assertRunIdSegment(runId: string): void {
  if (
    runId.length === 0 ||
    runId === "." ||
    runId === ".." ||
    runId.includes("/") ||
    runId.includes("\\") ||
    runId.includes("\u0000")
  ) {
    throw new Error(
      `artifact run id must be a single path segment, received ${JSON.stringify(runId)}`,
    );
  }
}

function assertArtifactRootPath(artifactRoot: string): string {
  if (!path.isAbsolute(artifactRoot)) {
    throw new Error("artifactDir must be an absolute path");
  }
  if (hasParentSegment(artifactRoot)) {
    throw new Error("artifactDir must not contain a '..' segment");
  }
  return path.normalize(artifactRoot);
}

/** Resolve the nearest existing ancestor physically, keeping the rest lexical. */
function physicalPath(value: string): string {
  const missing: string[] = [];
  let current = path.resolve(value);
  for (;;) {
    try {
      const real = fs.realpathSync.native(current);
      return path.join(real, ...missing.reverse());
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(value);
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

function isSameOrInside(candidate: string, parent: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative.length === 0 || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function assertArtifactDirOutsideProject(artifactDir: string, projectCwd: string): string {
  const root = assertArtifactRootPath(artifactDir);
  const projectReal = physicalPath(projectCwd);
  const rootReal = physicalPath(root);
  if (isSameOrInside(root, projectCwd) || isSameOrInside(rootReal, projectReal)) {
    throw new Error("artifactDir must not be inside or equal to projectCwd");
  }
  return root;
}

export function designArtifactFileName(round: number): string {
  if (!Number.isInteger(round) || round < 1) {
    throw new Error("design artifact round must be a positive integer");
  }
  return `${UI_BUILD_ARTIFACT_FILE_PREFIX}${round}.html`;
}

export function designArtifactRunDir(artifactRoot: string, runId: string): string {
  assertRunIdSegment(runId);
  return path.join(assertArtifactRootPath(artifactRoot), runId);
}

export function designArtifactPath(artifactRoot: string, runId: string, round: number): string {
  return path.join(designArtifactRunDir(artifactRoot, runId), designArtifactFileName(round));
}

export type PreparedArtifactRun = {
  runId: string;
  artifactRoot: string;
  runDir: string;
};

export function prepareDesignArtifactRun(options: {
  artifactRoot: string;
  runId: string;
  projectCwd: string;
}): PreparedArtifactRun {
  const artifactRoot = assertArtifactDirOutsideProject(options.artifactRoot, options.projectCwd);
  const runDir = designArtifactRunDir(artifactRoot, options.runId);
  fs.mkdirSync(artifactRoot, { recursive: true, mode: 0o700 });
  const rootReal = fs.realpathSync.native(artifactRoot);
  const existing = lstatOrUndefined(runDir);
  if (existing?.isSymbolicLink() === true) {
    throw new Error(`artifact run directory must not be a symlink: ${runDir}`);
  }
  if (existing !== undefined && !existing.isDirectory()) {
    throw new Error(`artifact run directory must be a directory: ${runDir}`);
  }
  fs.mkdirSync(runDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(runDir, 0o700);
  const runDirReal = fs.realpathSync.native(runDir);
  const relative = path.relative(rootReal, runDirReal);
  if (relative.length === 0 || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`artifact run directory escapes the artifact root: ${runDir}`);
  }
  if (isSameOrInside(runDirReal, physicalPath(options.projectCwd))) {
    throw new Error("artifact run directory must not be inside projectCwd");
  }
  return { runId: options.runId, artifactRoot, runDir };
}

function lstatOrUndefined(filePath: string): fs.Stats | undefined {
  return fs.lstatSync(filePath, { throwIfNoEntry: false });
}

const VOID_TAGS: ReadonlySet<string> = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

const HTML_TAGS: ReadonlySet<string> = new Set([
  "html",
  "head",
  "body",
  "title",
  "meta",
  "style",
  "main",
  "header",
  "footer",
  "section",
  "article",
  "aside",
  "nav",
  "div",
  "span",
  "p",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "li",
  "dl",
  "dt",
  "dd",
  "figure",
  "figcaption",
  "blockquote",
  "pre",
  "code",
  "kbd",
  "samp",
  "var",
  "em",
  "strong",
  "b",
  "i",
  "u",
  "s",
  "small",
  "sub",
  "sup",
  "mark",
  "abbr",
  "cite",
  "q",
  "time",
  "hr",
  "br",
  "wbr",
  "a",
  "img",
  "button",
  "input",
  "label",
  "select",
  "option",
  "optgroup",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "tr",
  "th",
  "td",
  "caption",
  "colgroup",
  "col",
  "details",
  "summary",
  "progress",
  "meter",
]);

const SVG_TAGS: ReadonlySet<string> = new Set([
  "svg",
  "g",
  "path",
  "circle",
  "rect",
  "line",
  "polyline",
  "polygon",
  "ellipse",
  "text",
  "tspan",
  "defs",
  "lineargradient",
  "radialgradient",
  "stop",
  "clippath",
  "mask",
  "desc",
  "title",
  "use",
  "symbol",
  "marker",
  "pattern",
]);

const GLOBAL_ATTRS: ReadonlySet<string> = new Set([
  "id",
  "class",
  "title",
  "lang",
  "dir",
  "role",
  "hidden",
  "style",
  "tabindex",
]);

const TAG_ATTRS: Readonly<Record<string, readonly string[]>> = {
  a: ["href"],
  img: ["src", "alt", "width", "height"],
  meta: ["http-equiv", "content", "charset", "name"],
  style: ["media", "type"],
  ol: ["start", "reversed", "type"],
  li: ["value"],
  td: ["colspan", "rowspan", "headers"],
  th: ["colspan", "rowspan", "headers", "scope"],
  col: ["span"],
  colgroup: ["span"],
  input: [
    "type",
    "value",
    "placeholder",
    "checked",
    "disabled",
    "readonly",
    "min",
    "max",
    "step",
    "multiple",
    "size",
  ],
  button: ["type", "disabled"],
  select: ["disabled", "multiple", "size"],
  option: ["value", "selected", "disabled"],
  label: ["for"],
  details: ["open"],
  progress: ["value", "max"],
  meter: ["value", "min", "max", "low", "high", "optimum"],
  time: ["datetime"],
  svg: ["xmlns", "viewbox", "width", "height", "version", "fill", "stroke"],
  use: ["href", "x", "y", "width", "height"],
};

const SVG_ATTRS: ReadonlySet<string> = new Set([
  "xmlns",
  "viewbox",
  "width",
  "height",
  "version",
  "fill",
  "stroke",
  "stroke-width",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-miterlimit",
  "stroke-dasharray",
  "stroke-dashoffset",
  "d",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "points",
  "transform",
  "opacity",
  "fill-opacity",
  "stroke-opacity",
  "fill-rule",
  "clip-rule",
  "offset",
  "stop-color",
  "stop-opacity",
  "text-anchor",
  "font-size",
  "font-family",
  "font-weight",
  "font-style",
  "dominant-baseline",
  "preserveaspectratio",
  "gradientunits",
  "gradienttransform",
  "patternunits",
  "patterncontentunits",
  "clip-path",
  "mask",
  "href",
]);

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const DATA_IMAGE_PATTERN = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/u;

function decodeHtmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/giu, (match, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower === "amp") return "&";
    if (lower === "lt") return "<";
    if (lower === "gt") return ">";
    if (lower === "quot") return '"';
    if (lower === "apos") return "'";
    const code = lower.startsWith("#x")
      ? Number.parseInt(lower.slice(2), 16)
      : Number.parseInt(lower.slice(1), 10);
    if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return match;
    return String.fromCodePoint(code);
  });
}

type HtmlError = { index: number; message: string };

type ParsedTag = {
  name: string;
  attrs: Map<string, string>;
  selfClosing: boolean;
  endIndex: number;
};

class HtmlSyntaxError extends Error {
  constructor(
    public readonly index: number,
    message: string,
  ) {
    super(message);
  }
}

function parseStartTag(html: string, start: number): ParsedTag {
  let index = start + 1;
  const nameMatch = /^[A-Za-z][A-Za-z0-9:-]*/u.exec(html.slice(index));
  if (nameMatch === null) {
    throw new HtmlSyntaxError(start, "malformed HTML tag: missing tag name");
  }
  const name = nameMatch[0].toLowerCase();
  index += nameMatch[0].length;
  const attrs = new Map<string, string>();
  for (;;) {
    while (index < html.length && /\s/u.test(html[index] ?? "")) index += 1;
    if (index >= html.length) {
      throw new HtmlSyntaxError(start, `malformed HTML: <${name}> is not closed`);
    }
    if (html[index] === ">") {
      return { name, attrs, selfClosing: false, endIndex: index + 1 };
    }
    if (html.startsWith("/>", index)) {
      return { name, attrs, selfClosing: true, endIndex: index + 2 };
    }
    const attrStart = index;
    const attrNameMatch = /^[^\s"'<>/=]+/u.exec(html.slice(index));
    if (attrNameMatch === null) {
      throw new HtmlSyntaxError(index, `malformed attribute in <${name}>`);
    }
    const attrName = attrNameMatch[0].toLowerCase();
    index += attrNameMatch[0].length;
    while (index < html.length && /\s/u.test(html[index] ?? "")) index += 1;
    let value = "";
    if (html[index] === "=") {
      index += 1;
      while (index < html.length && /\s/u.test(html[index] ?? "")) index += 1;
      const quote = html[index];
      if (quote === '"' || quote === "'") {
        index += 1;
        const close = html.indexOf(quote, index);
        if (close < 0) {
          throw new HtmlSyntaxError(attrStart, `malformed attribute value in <${name}>`);
        }
        value = html.slice(index, close);
        if (value.includes("<")) {
          throw new HtmlSyntaxError(index, `raw '<' in attribute value in <${name}>`);
        }
        index = close + 1;
      } else {
        const valueStart = index;
        while (index < html.length && !/[\s>]/u.test(html[index] ?? "")) {
          if (html.startsWith("/>", index)) break;
          if (html[index] === "<") {
            throw new HtmlSyntaxError(index, `raw '<' in attribute value in <${name}>`);
          }
          index += 1;
        }
        value = html.slice(valueStart, index);
        if (value.length === 0) {
          throw new HtmlSyntaxError(valueStart, `malformed attribute value in <${name}>`);
        }
      }
    }
    if (attrs.has(attrName)) {
      throw new HtmlSyntaxError(attrStart, `duplicate attribute ${attrName} on <${name}>`);
    }
    attrs.set(attrName, value);
  }
}

function validateCss(css: string, baseIndex: number): HtmlError | undefined {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//gu, (comment) =>
    " ".repeat(comment.length),
  );
  const lower = withoutComments.toLowerCase();
  const importIndex = lower.search(/@import\b/u);
  if (importIndex >= 0) {
    return { index: baseIndex + importIndex, message: "CSS @import is not allowed" };
  }
  const expressionIndex = lower.search(/expression\s*\(/u);
  if (expressionIndex >= 0) {
    return {
      index: baseIndex + expressionIndex,
      message: "CSS expression() is not allowed",
    };
  }
  const bindingIndex = lower.search(
    /^\s*[*_]?(?:behavior|-ms-behavior|-moz-binding)\s*:|[;{]\s*[*_]?(?:behavior|-ms-behavior|-moz-binding)\s*:/u,
  );
  if (bindingIndex >= 0) {
    return { index: baseIndex + bindingIndex, message: "CSS behavior binding is not allowed" };
  }
  const urlPattern = /url\s*\(/giu;
  for (const match of withoutComments.matchAll(urlPattern)) {
    const start = match.index ?? 0;
    const close = withoutComments.indexOf(")", start + match[0].length);
    if (close < 0) {
      return { index: baseIndex + start, message: "malformed CSS url()" };
    }
    const raw = withoutComments
      .slice(start + match[0].length, close)
      .trim()
      .replace(/^(['"])([\s\S]*)\1$/u, "$2")
      .trim();
    const decoded = decodeHtmlEntities(raw);
    const normalized = compactAscii(decoded).toLowerCase();
    const allowed = normalized.startsWith("#") || DATA_IMAGE_PATTERN.test(decoded.trim());
    if (!allowed) {
      return {
        index: baseIndex + start,
        message: `CSS url() must be a local fragment or a data:image base64 image, received ${JSON.stringify(raw)}`,
      };
    }
  }
  return undefined;
}

function compactAscii(value: string): string {
  let result = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code > 0x20 && code !== 0x7f) result += char;
  }
  return result;
}

function isAllowedAriaOrData(name: string): boolean {
  return /^aria-[a-z0-9-]+$/u.test(name) || /^data-[a-z0-9-]+$/u.test(name);
}

function isSvgTag(name: string): boolean {
  return SVG_TAGS.has(name);
}

function attributeAllowed(name: string, tag: string): boolean {
  if (GLOBAL_ATTRS.has(name) || isAllowedAriaOrData(name)) return true;
  if (TAG_ATTRS[tag]?.includes(name) === true) return true;
  return isSvgTag(tag) && SVG_ATTRS.has(name);
}

function validateTagAttributes(tag: string, attrs: Map<string, string>): string | undefined {
  for (const [name, rawValue] of attrs) {
    if (name.startsWith("on")) {
      return `event handler attribute ${name} is not allowed on <${tag}>`;
    }
    if (!attributeAllowed(name, tag)) {
      return `attribute ${name} is not allowed on <${tag}>`;
    }
    const decoded = decodeHtmlEntities(rawValue);
    const compact = compactAscii(decoded).toLowerCase();
    if (
      compact.includes("javascript:") ||
      compact.includes("vbscript:") ||
      compact.includes("data:text/html")
    ) {
      return `unsafe URL scheme in ${name} on <${tag}>`;
    }
    if (name === "xmlns") {
      if (rawValue !== SVG_NAMESPACE) {
        return `xmlns must be ${SVG_NAMESPACE}`;
      }
      continue;
    }
    if (name === "style") {
      const cssError = validateCss(decoded, 0);
      if (cssError !== undefined) return `style attribute: ${cssError.message}`;
      continue;
    }
    if (name === "href") {
      if (!/^#[A-Za-z0-9_.:-]+$/u.test(decoded.trim())) {
        return `href must be a local #fragment, received ${JSON.stringify(rawValue)}`;
      }
      continue;
    }
    if (name === "src") {
      if (!DATA_IMAGE_PATTERN.test(decoded)) {
        return "img src must be a data:image/(png|jpeg|gif|webp);base64 image";
      }
      continue;
    }
    if (name === "type" && tag === "input") {
      const allowedTypes = new Set([
        "text",
        "email",
        "number",
        "search",
        "tel",
        "range",
        "checkbox",
        "radio",
        "password",
        "date",
        "time",
        "color",
      ]);
      if (!allowedTypes.has(decoded.trim().toLowerCase())) {
        return `input type ${JSON.stringify(rawValue)} is not allowed`;
      }
      continue;
    }
    if (name === "type" && tag === "button" && decoded.trim().toLowerCase() !== "button") {
      return `button type must be button, received ${JSON.stringify(rawValue)}`;
    }
    if (/^(?:https?:)?\/\//iu.test(decoded.trim())) {
      return `external URL in ${name} on <${tag}> is not allowed`;
    }
  }
  return undefined;
}

const META_CHARSET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/u;
const META_VIEWPORT_CONTENT_MAX_LENGTH = 256;

function validateInertMetaTag(attrs: Map<string, string>): string | undefined {
  if (attrs.has("charset")) {
    if (attrs.size !== 1) return "meta charset accepts only the charset attribute";
    const charset = attrs.get("charset") ?? "";
    if (!META_CHARSET_PATTERN.test(charset)) {
      return `meta charset must be a bounded charset token, received ${JSON.stringify(charset)}`;
    }
    return undefined;
  }
  if (attrs.has("name")) {
    const name = attrs.get("name") ?? "";
    if (name !== "viewport") return `meta name ${JSON.stringify(name)} is not allowed`;
    if (attrs.size !== 2 || !attrs.has("content")) {
      return "meta viewport accepts only name and content";
    }
    const content = attrs.get("content") ?? "";
    const trimmed = content.trim();
    if (trimmed.length === 0 || content.length > META_VIEWPORT_CONTENT_MAX_LENGTH) {
      return `meta viewport content must be non-empty and at most ${META_VIEWPORT_CONTENT_MAX_LENGTH} characters`;
    }
    const compact = compactAscii(decodeHtmlEntities(content)).toLowerCase();
    if (
      compact.includes("javascript:") ||
      compact.includes("vbscript:") ||
      compact.includes("data:text/html") ||
      compact.includes("//") ||
      /[a-z][a-z0-9+.-]*:/u.test(compact)
    ) {
      return "meta viewport content must not contain a URL or unsafe scheme";
    }
    return undefined;
  }
  return "only the required Content-Security-Policy meta tag is allowed";
}

function validateMetaTag(attrs: Map<string, string>): string | undefined {
  const httpEquiv = attrs.get("http-equiv");
  const content = attrs.get("content");
  if (httpEquiv?.toLowerCase() === "refresh") return "meta refresh is not allowed";
  if (httpEquiv === undefined) return validateInertMetaTag(attrs);
  if (content === undefined) {
    return "only the required Content-Security-Policy meta tag is allowed";
  }
  if (attrs.size !== 2) {
    return "the Content-Security-Policy meta tag accepts only http-equiv and content";
  }
  if (httpEquiv.toLowerCase() !== "content-security-policy") {
    return `meta http-equiv ${JSON.stringify(httpEquiv)} is not allowed`;
  }
  if (content !== UI_BUILD_ARTIFACT_CSP_CONTENT) {
    return `Content-Security-Policy content must be exactly ${JSON.stringify(UI_BUILD_ARTIFACT_CSP_CONTENT)}`;
  }
  return undefined;
}

function validateTagAllowed(tag: string): string | undefined {
  if (HTML_TAGS.has(tag) || SVG_TAGS.has(tag)) return undefined;
  if (tag === "script") return "<script> is not allowed";
  if (["iframe", "object", "embed", "form", "base", "link"].includes(tag)) {
    return `<${tag}> is not allowed`;
  }
  if (tag === "foreignobject") return "<foreignObject> is not allowed";
  return `tag <${tag}> is not allowed`;
}

function collectHtmlErrors(html: string, fileName: string): string[] {
  const errors: string[] = [];
  const stack: Array<{ name: string; index: number }> = [];
  let cspCount = 0;
  let index = 0;
  const pushError = (error: HtmlError): void => {
    errors.push(`${fileName}:${position(html, error.index)}: ${error.message}`);
  };
  while (index < html.length) {
    if (html.startsWith("<!--", index)) {
      const close = html.indexOf("-->", index + 4);
      if (close < 0) {
        pushError({ index, message: "unterminated HTML comment" });
        break;
      }
      index = close + 3;
      continue;
    }
    if (/^<!doctype\s+html\s*>/iu.test(html.slice(index))) {
      const close = html.indexOf(">", index);
      index = close + 1;
      continue;
    }
    if (html.startsWith("<![CDATA[", index)) {
      pushError({ index, message: "CDATA sections are not allowed" });
      break;
    }
    if (html.startsWith("<?", index)) {
      pushError({ index, message: "processing instructions are not allowed" });
      break;
    }
    if (html.startsWith("<!", index)) {
      pushError({ index, message: "HTML declarations other than <!DOCTYPE html> are not allowed" });
      break;
    }
    if (html[index] !== "<") {
      const next = html.indexOf("<", index);
      const text = html.slice(index, next < 0 ? html.length : next);
      if (text.includes("\u0000")) {
        pushError({
          index: index + text.indexOf("\u0000"),
          message: "NUL character is not allowed",
        });
      }
      index = next < 0 ? html.length : next;
      continue;
    }
    if (html[index + 1] === "/") {
      const nameMatch = /^[A-Za-z][A-Za-z0-9:-]*/u.exec(html.slice(index + 2));
      if (nameMatch === null) {
        pushError({ index, message: "malformed closing tag" });
        break;
      }
      const name = nameMatch[0].toLowerCase();
      const close = html.indexOf(">", index + 2 + nameMatch[0].length);
      if (close < 0) {
        pushError({ index, message: `malformed closing tag </${name}>` });
        break;
      }
      if (html.slice(index + 2 + nameMatch[0].length, close).trim().length > 0) {
        pushError({ index, message: `closing tag </${name}> must not carry attributes` });
        break;
      }
      const top = stack.pop();
      if (top === undefined || top.name !== name) {
        pushError({
          index,
          message: `unexpected closing tag </${name}>${top === undefined ? "" : `; open tag is <${top.name}>`}`,
        });
        break;
      }
      index = close + 1;
      continue;
    }
    let parsed: ParsedTag;
    try {
      parsed = parseStartTag(html, index);
    } catch (error) {
      if (error instanceof HtmlSyntaxError) {
        pushError({ index: error.index, message: error.message });
        break;
      }
      throw error;
    }
    const tagError = validateTagAllowed(parsed.name);
    if (tagError !== undefined) {
      pushError({ index, message: tagError });
      break;
    }
    if (parsed.name === "meta") {
      const metaError = validateMetaTag(parsed.attrs);
      if (metaError !== undefined) {
        pushError({ index, message: metaError });
        break;
      }
      const attrError = validateTagAttributes(
        parsed.name,
        new Map([...parsed.attrs].filter(([key]) => key !== "content")),
      );
      if (attrError !== undefined) {
        pushError({ index, message: attrError });
        break;
      }
      if ((parsed.attrs.get("http-equiv") ?? "").toLowerCase() === "content-security-policy") {
        cspCount += 1;
      }
    } else {
      const attrError = validateTagAttributes(parsed.name, parsed.attrs);
      if (attrError !== undefined) {
        pushError({ index, message: attrError });
        break;
      }
    }
    index = parsed.endIndex;
    if (parsed.name === "style") {
      const closePattern = /<\/style\s*>/iu;
      const rest = html.slice(index);
      const match = closePattern.exec(rest);
      if (match === null) {
        pushError({ index, message: "unterminated <style> element" });
        break;
      }
      const css = rest.slice(0, match.index);
      const cssError = validateCss(css, index);
      if (cssError !== undefined) {
        pushError(cssError);
        break;
      }
      index += match.index + match[0].length;
      continue;
    }
    if (parsed.selfClosing) {
      if (!VOID_TAGS.has(parsed.name) && !isSvgTag(parsed.name)) {
        pushError({ index, message: `self-closing <${parsed.name}> is not allowed` });
        break;
      }
      continue;
    }
    if (!VOID_TAGS.has(parsed.name)) {
      stack.push({ name: parsed.name, index });
    }
  }
  if (errors.length === 0 && stack.length > 0) {
    const unclosed = stack[stack.length - 1] as { name: string; index: number };
    pushError({ index: unclosed.index, message: `unclosed tag <${unclosed.name}>` });
  }
  if (errors.length === 0 && cspCount === 0) {
    pushError({ index: 0, message: "required Content-Security-Policy meta tag is missing" });
  } else if (errors.length === 0 && cspCount !== 1) {
    pushError({ index: 0, message: "exactly one Content-Security-Policy meta tag is required" });
  }
  return errors;
}

function position(html: string, index: number): string {
  let line = 1;
  let column = 1;
  const end = Math.max(0, Math.min(index, html.length));
  for (let cursor = 0; cursor < end; cursor += 1) {
    if (html[cursor] === "\n") {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
  }
  return `${line}:${column}`;
}

export function validateStaticHtml(html: string, fileName = "design-plan.html"): string[] {
  return collectHtmlErrors(html, fileName);
}

export type ValidatedArtifactFile = {
  path: string;
  fileName: string;
  round: number;
  bytes: number;
  sha256: string;
  mediaType: typeof UI_BUILD_ARTIFACT_MEDIA_TYPE;
  generatedAt: string;
};

export type ArtifactFileValidation =
  | { ok: true; file: ValidatedArtifactFile }
  | { ok: false; errors: string[] };

export function validateDesignArtifactFile(options: {
  artifactRoot: string;
  runId: string;
  round: number;
  projectCwd: string;
  /** Digest recorded earlier for this exact artifact, compared after hashing. */
  expectedSha256?: string;
}): ArtifactFileValidation {
  const errors: string[] = [];
  let artifactRoot: string;
  try {
    artifactRoot = assertArtifactDirOutsideProject(options.artifactRoot, options.projectCwd);
    assertRunIdSegment(options.runId);
    designArtifactFileName(options.round);
  } catch (error) {
    return { ok: false, errors: [errorMessage(error)] };
  }
  const runDir = designArtifactRunDir(artifactRoot, options.runId);
  const fileName = designArtifactFileName(options.round);
  const artifactPath = path.join(runDir, fileName);
  const rootStat = lstatOrUndefined(artifactRoot);
  if (rootStat === undefined) {
    return { ok: false, errors: [`artifact root does not exist: ${artifactRoot}`] };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { ok: false, errors: [`artifact root must be a real directory: ${artifactRoot}`] };
  }
  const rootReal = fs.realpathSync.native(artifactRoot);
  if (isSameOrInside(rootReal, physicalPath(options.projectCwd))) {
    return { ok: false, errors: ["artifact root must not be inside projectCwd"] };
  }
  const runStat = lstatOrUndefined(runDir);
  if (runStat === undefined) {
    return { ok: false, errors: [`artifact run directory does not exist: ${runDir}`] };
  }
  if (runStat.isSymbolicLink()) {
    return { ok: false, errors: [`artifact run directory must not be a symlink: ${runDir}`] };
  }
  if (!runStat.isDirectory()) {
    return { ok: false, errors: [`artifact run directory must be a directory: ${runDir}`] };
  }
  const runDirReal = fs.realpathSync.native(runDir);
  if (!isStrictChild(runDirReal, rootReal)) {
    return { ok: false, errors: [`artifact run directory escapes the artifact root: ${runDir}`] };
  }
  if (isSameOrInside(runDirReal, physicalPath(options.projectCwd))) {
    return { ok: false, errors: ["artifact run directory must not be inside projectCwd"] };
  }
  const entries = fs.readdirSync(runDir, { withFileTypes: true });
  for (const entry of entries) {
    const match = /^design-plan-r(\d+)\.html$/u.exec(entry.name);
    if (match === null) {
      errors.push(`${fileName}: unexpected file in artifact run directory: ${entry.name}`);
      continue;
    }
    const round = Number.parseInt(match[1] as string, 10);
    if (round < 1 || round > options.round) {
      errors.push(`${fileName}: unexpected artifact for unvalidated round: ${entry.name}`);
    }
    if (entry.isSymbolicLink() || !entry.isFile()) {
      errors.push(`${fileName}: artifact entry must be a regular file: ${entry.name}`);
    }
  }
  const fileStat = lstatOrUndefined(artifactPath);
  if (fileStat === undefined) {
    errors.push(`${fileName}: artifact file does not exist: ${artifactPath}`);
    return { ok: false, errors };
  }
  if (fileStat.isSymbolicLink()) {
    errors.push(`${fileName}: artifact must not be a symlink`);
    return { ok: false, errors };
  }
  if (!fileStat.isFile()) {
    errors.push(`${fileName}: artifact must be a regular file`);
    return { ok: false, errors };
  }
  const fileReal = fs.realpathSync.native(artifactPath);
  if (!isStrictChild(fileReal, runDirReal)) {
    errors.push(`${fileName}: artifact realpath escapes the run artifact directory`);
    return { ok: false, errors };
  }
  if (fileStat.size > UI_BUILD_ARTIFACT_MAX_BYTES) {
    return {
      ok: false,
      errors: [
        `${fileName}: artifact is ${fileStat.size} bytes; the limit is ${UI_BUILD_ARTIFACT_MAX_BYTES}`,
      ],
    };
  }
  const bytes = fs.readFileSync(artifactPath);
  if (bytes.length > UI_BUILD_ARTIFACT_MAX_BYTES) {
    return {
      ok: false,
      errors: [
        `${fileName}: artifact is ${bytes.length} bytes; the limit is ${UI_BUILD_ARTIFACT_MAX_BYTES}`,
      ],
    };
  }
  let html: string;
  try {
    html = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, errors: [`${fileName}: artifact is not valid UTF-8`] };
  }
  const htmlErrors = validateStaticHtml(html, fileName);
  errors.push(...htmlErrors);
  if (errors.length > 0) return { ok: false, errors };
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (options.expectedSha256 !== undefined && options.expectedSha256 !== sha256) {
    return {
      ok: false,
      errors: [
        `${fileName}: digest mismatch: expected ${options.expectedSha256}, computed ${sha256}`,
      ],
    };
  }
  return {
    ok: true,
    file: {
      path: artifactPath,
      fileName,
      round: options.round,
      bytes: bytes.length,
      sha256,
      mediaType: UI_BUILD_ARTIFACT_MEDIA_TYPE,
      generatedAt: fileStat.mtime.toISOString(),
    },
  };
}

function isStrictChild(candidate: string, parent: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative.length > 0 && !relative.startsWith("..") && !path.isAbsolute(relative);
}

export function buildDesignArtifactManifest(options: {
  runId: string;
  round: number;
  file: ValidatedArtifactFile;
  report: DesignerReport;
}): DesignArtifactManifest {
  return {
    schema: UI_BUILD_ARTIFACT_SCHEMA,
    runId: options.runId,
    round: options.round,
    path: options.file.path,
    mediaType: UI_BUILD_ARTIFACT_MEDIA_TYPE,
    bytes: options.file.bytes,
    sha256: options.file.sha256,
    generatedAt: options.file.generatedAt,
    designLanguage: options.report.designLanguage,
    options: options.report.options,
    screens: options.report.screens,
    components: options.report.components,
    tokens: options.report.tokens,
    accessibility: options.report.accessibility,
    assumptions: options.report.assumptions,
    risks: options.report.risks,
    validation: { ok: true, errors: [] },
  };
}

export type DesignArtifactValidationResult =
  | { ok: true; manifest: DesignArtifactManifest; generatedAt: string }
  | { ok: false; errors: string[] };

export function validateDesignArtifact(options: {
  artifactRoot: string;
  runId: string;
  round: number;
  projectCwd: string;
  report: unknown;
  /** Digest recorded earlier for this exact artifact, compared after hashing. */
  expectedSha256?: string;
}): DesignArtifactValidationResult {
  let report: DesignerReport;
  try {
    report = parseDesignerReport(options.report);
  } catch (error) {
    return { ok: false, errors: [`designer report: ${errorMessage(error)}`] };
  }
  const fileValidation = validateDesignArtifactFile(
    options.expectedSha256 === undefined
      ? options
      : { ...options, expectedSha256: options.expectedSha256 },
  );
  if (!fileValidation.ok) return { ok: false, errors: fileValidation.errors };
  const manifest = buildDesignArtifactManifest({
    runId: options.runId,
    round: options.round,
    file: fileValidation.file,
    report,
  });
  return { ok: true, manifest, generatedAt: fileValidation.file.generatedAt };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function parseDesignArtifactValidationForReport(value: unknown): DesignArtifactManifest {
  return parseDesignArtifactManifest(value);
}

export { PATH_SCHEMA as UI_BUILD_PATH_SCHEMA };
export type { ScopedFindingSeverity, ScopedReviewVerdict };
export { textList as uiBuildTextList };
