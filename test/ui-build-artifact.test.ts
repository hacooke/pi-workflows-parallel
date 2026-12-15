import { createHash } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DESIGNER_REPORT_SCHEMA,
  UI_BUILD_ARTIFACT_CSP,
  UI_BUILD_ARTIFACT_MAX_BYTES,
  UI_BUILD_ARTIFACT_MEDIA_TYPE,
  UI_BUILD_ARTIFACT_SCHEMA,
  UX_REVIEW_SCHEMA,
  buildDesignArtifactManifest,
  designArtifactFileName,
  designArtifactPath,
  parseDesignArtifactManifest,
  parseDesignerReport,
  parseUxReview,
  prepareDesignArtifactRun,
  validateDesignArtifact,
  validateDesignArtifactFile,
  validateStaticHtml,
} from "../src/builtins/ui-build-artifact.js";
import {
  coAgentReportDataIssues,
  coAgentReportSchemaIssues,
} from "../src/workflows/co-agent/report-schema.js";
import { makeTempDir } from "./helpers.js";

const CSP = UI_BUILD_ARTIFACT_CSP;

function html(body: string, head = ""): string {
  return `<!DOCTYPE html>
<html>
<head>
${CSP}
<title>Design plan</title>
<style>
  body { color: #111; background: #fff; }
  .card { border-radius: 8px; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.1); }
</style>
${head}
</head>
<body>
${body}
</body>
</html>
`;
}

const compliantHtml = html(`
<main>
  <section class="card">
    <h1>Settings</h1>
    <p>Every preference is reachable by keyboard.</p>
    <button type="button">Save</button>
    <label for="notify">Notifications</label>
    <input id="notify" type="checkbox" checked>
    <svg viewBox="0 0 10 10" xmlns="http://www.w3.org/2000/svg"><circle cx="5" cy="5" r="4" fill="#123456"/></svg>
    <img alt="Pixel" src="data:image/png;base64,iVBORw0KGgo=">
  </section>
</main>
`);

const designerReport = {
  summary: "A compact settings screen using the repository theme",
  designLanguage: {
    mode: "detected",
    name: "repo-theme",
    evidence: ["src/theme.ts"],
    rationale: "The repository defines colors and typography in one theme module.",
  },
  options: [],
  screens: [
    {
      id: "settings",
      name: "Settings",
      purpose: "Edit account preferences",
      states: ["default", "saving"],
      files: ["src/settings.tsx"],
    },
  ],
  components: [
    {
      id: "toggle-row",
      name: "Toggle row",
      purpose: "One labelled preference",
      states: ["off", "on"],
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
    focus: ["Visible focus ring"],
    keyboard: ["Every toggle is reachable by keyboard"],
    semantic: ["Use labelled controls"],
    responsive: ["Layout stacks under 480px"],
  },
  assumptions: ["The existing theme module is the source of truth"],
  risks: ["The settings route is not covered by component tests"],
};

const proposedOptions = [
  {
    id: "material",
    name: "Material",
    description: "Elevated surfaces and strong hierarchy",
    sampleSections: ["Option A: Material"],
  },
  {
    id: "liquid-glass",
    name: "Liquid Glass",
    description: "Translucent layered surfaces",
    sampleSections: ["Option B: Liquid Glass"],
  },
];

async function artifactDirs(prefix: string) {
  const rootParent = await makeTempDir(`${prefix}-root`);
  const projectCwd = await makeTempDir(`${prefix}-project`);
  const artifactRoot = path.join(rootParent, "artifacts");
  const runId = "run-1";
  const prepared = prepareDesignArtifactRun({ artifactRoot, runId, projectCwd });
  return { artifactRoot, projectCwd, runId, runDir: prepared.runDir };
}

function writeArtifact(
  artifactRoot: string,
  runId: string,
  round: number,
  content: string,
): string {
  const filePath = designArtifactPath(artifactRoot, runId, round);
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content);
  return filePath;
}

function directoryBytes(dir: string): number {
  return lstatSync(dir).size;
}

describe("design artifact path and manifest", () => {
  it("prepares a deterministic 0700 run directory and validates a compliant artifact", async () => {
    const { artifactRoot, projectCwd, runId, runDir } = await artifactDirs("ui-artifact-ok");
    const preparedAgain = prepareDesignArtifactRun({ artifactRoot, runId, projectCwd });
    expect(preparedAgain.runDir).toBe(runDir);
    expect(lstatSync(runDir).mode & 0o777).toBe(0o700);
    expect(runDir).toBe(path.join(artifactRoot, runId));

    const content = compliantHtml;
    const filePath = writeArtifact(artifactRoot, runId, 1, content);
    expect(filePath).toBe(path.join(runDir, designArtifactFileName(1)));
    const validation = validateDesignArtifact({
      artifactRoot,
      runId,
      round: 1,
      projectCwd,
      report: designerReport,
    });
    expect(validation.ok).toBe(true);
    if (!validation.ok) throw new Error(validation.errors.join("; "));
    const manifest = validation.manifest;
    expect(manifest).toMatchObject({
      schema: UI_BUILD_ARTIFACT_SCHEMA,
      runId,
      round: 1,
      path: filePath,
      mediaType: UI_BUILD_ARTIFACT_MEDIA_TYPE,
      bytes: Buffer.byteLength(content),
      sha256: createHash("sha256").update(content).digest("hex"),
      designLanguage: designerReport.designLanguage,
      validation: { ok: true, errors: [] },
    });
    expect(manifest.generatedAt).toBeTypeOf("string");
    expect(parseDesignArtifactManifest(manifest)).toEqual(manifest);
    expect(
      parseDesignArtifactManifest({
        ...manifest,
        generatedAt: undefined,
      }),
    ).not.toHaveProperty("generatedAt");

    // A repeated validation is read-only and returns the same digest and bytes.
    const second = validateDesignArtifactFile({
      artifactRoot,
      runId,
      round: 1,
      projectCwd,
    });
    expect(second).toMatchObject({
      ok: true,
      file: { sha256: manifest.sha256, bytes: manifest.bytes },
    });
    // A digest recorded for this exact artifact must still match, and a
    // changed expectation is an exact digest-mismatch error.
    expect(
      validateDesignArtifactFile({
        artifactRoot,
        runId,
        round: 1,
        projectCwd,
        expectedSha256: manifest.sha256,
      }),
    ).toMatchObject({ ok: true, file: { sha256: manifest.sha256 } });
    const mismatch = validateDesignArtifactFile({
      artifactRoot,
      runId,
      round: 1,
      projectCwd,
      expectedSha256: "0".repeat(64),
    });
    expect(mismatch).toMatchObject({ ok: false });
    if (!mismatch.ok) {
      expect(mismatch.errors.join("\n")).toContain("digest mismatch: expected");
    }

    // Earlier round files remain for audit while a newer round is validated.
    const secondPath = writeArtifact(
      artifactRoot,
      runId,
      2,
      html("<main><h1>Round two</h1></main>"),
    );
    const secondRound = validateDesignArtifact({
      artifactRoot,
      runId,
      round: 2,
      projectCwd,
      report: designerReport,
    });
    expect(secondRound.ok).toBe(true);
    expect(readFileSync(filePath, "utf8")).toBe(content);
    const thirdPath = writeArtifact(artifactRoot, runId, 3, compliantHtml);
    const unexpected = validateDesignArtifactFile({ artifactRoot, runId, round: 2, projectCwd });
    expect(unexpected).toMatchObject({ ok: false });
    if (!unexpected.ok) {
      expect(unexpected.errors.join("\n")).toContain("unvalidated round");
    }
    expect(directoryBytes(path.dirname(secondPath))).toBeGreaterThan(0);
    rmSync(thirdPath);
  });

  it("validates a realistic responsive document head through artifact and file validation", async () => {
    const { artifactRoot, projectCwd, runId } = await artifactDirs("ui-artifact-responsive-head");
    const content = html(
      "<main><h1>Responsive plan</h1></main>",
      '<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">',
    ).replace("body {", "html { scroll-behavior: smooth; }\n  body {");
    writeArtifact(artifactRoot, runId, 1, content);
    const validation = validateDesignArtifact({
      artifactRoot,
      runId,
      round: 1,
      projectCwd,
      report: designerReport,
    });
    expect(validation.ok).toBe(true);
    const fileValidation = validateDesignArtifactFile({
      artifactRoot,
      runId,
      round: 1,
      projectCwd,
    });
    expect(fileValidation.ok).toBe(true);
  });

  it("rejects an artifact directory inside or equal to projectCwd", async () => {
    const projectCwd = await makeTempDir("ui-artifact-inside-project");
    const nested = path.join(projectCwd, "artifacts");
    expect(() =>
      prepareDesignArtifactRun({ artifactRoot: nested, runId: "run-1", projectCwd }),
    ).toThrow(/must not be inside or equal to projectCwd/);
    expect(() =>
      prepareDesignArtifactRun({ artifactRoot: projectCwd, runId: "run-1", projectCwd }),
    ).toThrow(/must not be inside or equal to projectCwd/);
    // A symlinked root that points inside the project is also refused physically.
    const outside = await makeTempDir("ui-artifact-symlink-root");
    const link = path.join(outside, "linked");
    symlinkSync(projectCwd, link);
    expect(() =>
      prepareDesignArtifactRun({ artifactRoot: link, runId: "run-1", projectCwd }),
    ).toThrow(/must not be inside or equal to projectCwd/);
  });

  it("rejects missing files, symlinks, non-regular files, extra files, and oversize artifacts", async () => {
    const { artifactRoot, projectCwd, runId, runDir } = await artifactDirs("ui-artifact-badfiles");
    expect(validateDesignArtifactFile({ artifactRoot, runId, round: 1, projectCwd })).toMatchObject(
      {
        ok: false,
      },
    );

    writeArtifact(artifactRoot, runId, 1, compliantHtml);
    writeFileSync(path.join(runDir, "extra.txt"), "extra");
    const extra = validateDesignArtifactFile({ artifactRoot, runId, round: 1, projectCwd });
    expect(extra.ok).toBe(false);
    if (!extra.ok) expect(extra.errors.join("\n")).toContain("unexpected file");
    rmSync(path.join(runDir, "extra.txt"));

    const target = path.join(runDir, designArtifactFileName(1));
    const outside = await makeTempDir("ui-artifact-outside");
    const outsideFile = path.join(outside, "outside.html");
    writeFileSync(outsideFile, compliantHtml);
    rmSync(target);
    symlinkSync(outsideFile, target);
    const symlink = validateDesignArtifactFile({ artifactRoot, runId, round: 1, projectCwd });
    expect(symlink.ok).toBe(false);
    if (!symlink.ok) expect(symlink.errors.join("\n")).toContain("symlink");
    rmSync(target);

    mkdirSync(target);
    const directory = validateDesignArtifactFile({ artifactRoot, runId, round: 1, projectCwd });
    expect(directory.ok).toBe(false);
    rmSync(target, { recursive: true });

    const huge = " ".repeat(UI_BUILD_ARTIFACT_MAX_BYTES + 1);
    writeFileSync(target, huge);
    const oversize = validateDesignArtifactFile({ artifactRoot, runId, round: 1, projectCwd });
    expect(oversize.ok).toBe(false);
    if (!oversize.ok) {
      expect(oversize.errors.join("\n")).toContain(`limit is ${UI_BUILD_ARTIFACT_MAX_BYTES}`);
    }
    chmodSync(target, 0o600);

    // A symlinked run directory is refused before reading any file.
    const secondRun = "run-2";
    symlinkSync(outside, path.join(artifactRoot, secondRun));
    const linkedRun = validateDesignArtifactFile({
      artifactRoot,
      runId: secondRun,
      round: 1,
      projectCwd,
    });
    expect(linkedRun.ok).toBe(false);
    if (!linkedRun.ok) expect(linkedRun.errors.join("\n")).toContain("symlink");
  });
});

describe("static HTML allowlist validation", () => {
  it("accepts a compliant self-contained mock-up", () => {
    expect(validateStaticHtml(compliantHtml, "design-plan-r1.html")).toEqual([]);
  });

  it.each([
    ["script tag", compliantHtml.replace("</body>", "<script>alert(1)</script></body>"), /script/],
    [
      "event handler",
      compliantHtml.replace("<button ", '<button onclick="alert(1)" '),
      /event handler/,
    ],
    [
      "javascript href",
      compliantHtml.replace("</main>", '<a href="javascript:alert(1)">x</a></main>'),
      /href must be a local #fragment|unsafe URL/,
    ],
    [
      "javascript entity href",
      compliantHtml.replace("</main>", '<a href="&#106;avascript:alert(1)">x</a></main>'),
      /href must be a local #fragment|unsafe URL/,
    ],
    [
      "vbscript href",
      compliantHtml.replace("</main>", '<a href="vbscript:msgbox(1)">x</a></main>'),
      /href must be a local #fragment|unsafe URL/,
    ],
    [
      "external img src",
      compliantHtml.replace(
        'src="data:image/png;base64,iVBORw0KGgo="',
        'src="https://example.test/a.png"',
      ),
      /data:image/,
    ],
    [
      "protocol-relative img src",
      compliantHtml.replace(
        'src="data:image/png;base64,iVBORw0KGgo="',
        'src="//example.test/a.png"',
      ),
      /data:image/,
    ],
    ["iframe", compliantHtml.replace("</main>", "<iframe></iframe></main>"), /iframe/],
    ["object", compliantHtml.replace("</main>", "<object></object></main>"), /object/],
    ["embed", compliantHtml.replace("</main>", "<embed></main>"), /embed/],
    ["form", compliantHtml.replace("</main>", "<form></form></main>"), /form/],
    ["base", compliantHtml.replace("<title>", "<base><title>"), /base/],
    ["link", compliantHtml.replace("<title>", '<link rel="stylesheet"><title>'), /link/],
    [
      "meta refresh",
      compliantHtml.replace("<title>", '<meta http-equiv="refresh" content="0"><title>'),
      /meta refresh/,
    ],
    [
      "CSS @import",
      compliantHtml.replace("body {", "@import url(https://x.test/a.css); body {"),
      /@import/,
    ],
    [
      "CSS expression",
      compliantHtml.replace("color: #111;", "width: expression(alert(1));"),
      /expression/,
    ],
    [
      "CSS external url",
      compliantHtml.replace("background: #fff;", "background: url(https://x.test/a.png);"),
      /CSS url/,
    ],
    [
      "SVG foreignObject",
      compliantHtml.replace("</svg>", "<foreignObject></foreignObject></svg>"),
      /not allowed/,
    ],
    ["unknown tag", compliantHtml.replace("</main>", "<marquee>x</marquee></main>"), /not allowed/],
    [
      "unknown attribute",
      compliantHtml.replace("<h1>", '<h1 formaction="x">'),
      /attribute formaction is not allowed/,
    ],
    [
      "processing instruction",
      compliantHtml.replace("<!DOCTYPE html>", '<?xml version="1.0"?>\n<!DOCTYPE html>'),
      /processing instructions/,
    ],
    ["CDATA", compliantHtml.replace("</main>", "<![CDATA[x]]></main>"), /CDATA/],
    ["raw < in attribute", compliantHtml.replace('alt="Pixel"', 'alt="a < b"'), /raw '<'/],
    ["unclosed tag", `${compliantHtml}<div>`, /unclosed tag/],
    ["malformed tag", compliantHtml.replace("<main>", "<main"), /malformed/],
  ])("rejects %s with a positioned error", (_label, content, expected) => {
    const errors = validateStaticHtml(content, "design-plan-r1.html");
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join("\n")).toMatch(expected);
    expect(errors[0]).toMatch(/^design-plan-r1\.html:\d+:\d+: /u);
  });

  it("requires exactly one exact CSP meta tag", () => {
    expect(validateStaticHtml(compliantHtml.replace(cspMeta(), ""), "a.html").join("\n")).toContain(
      "Content-Security-Policy meta tag is missing",
    );
    expect(
      validateStaticHtml(
        compliantHtml.replace(cspMeta(), cspMeta().replace("default-src 'none'", "default-src *")),
        "a.html",
      ).join("\n"),
    ).toContain("Content-Security-Policy content must be exactly");
    expect(
      validateStaticHtml(compliantHtml.replace("</head>", `${cspMeta()}\n</head>`), "a.html").join(
        "\n",
      ),
    ).toContain("exactly one Content-Security-Policy meta tag");
  });

  it("accepts inert charset, viewport, and scroll-behavior declarations", () => {
    const content = compliantHtml
      .replace(
        "<title>",
        '<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>',
      )
      .replace("body {", "html { scroll-behavior: smooth; }\n  body {");
    expect(validateStaticHtml(content, "design-plan-r1.html")).toEqual([]);
  });

  it.each([
    [
      "refresh",
      compliantHtml.replace("<title>", '<meta http-equiv="refresh" content="0"><title>'),
      /meta refresh is not allowed/,
    ],
    [
      "unknown http-equiv",
      compliantHtml.replace("<title>", '<meta http-equiv="x" content="y"><title>'),
      /meta http-equiv "x" is not allowed/,
    ],
    [
      "viewport URL content",
      compliantHtml.replace(
        "<title>",
        '<meta name="viewport" content="width=device-width, https://example.test"><title>',
      ),
      /meta viewport content must not contain a URL or unsafe scheme/,
    ],
    [
      "unknown meta name",
      compliantHtml.replace("<title>", '<meta name="description" content="x"><title>'),
      /meta name "description" is not allowed/,
    ],
    [
      "behavior binding",
      compliantHtml.replace("color: #111;", "behavior: url(x.htc);"),
      /CSS behavior binding is not allowed/,
    ],
    [
      "-ms-behavior binding",
      compliantHtml.replace("color: #111;", "-ms-behavior: url(x.htc);"),
      /CSS behavior binding is not allowed/,
    ],
    [
      "-moz-binding",
      compliantHtml.replace("color: #111;", "-moz-binding: url(x.xml#x);"),
      /CSS behavior binding is not allowed/,
    ],
    [
      "star-hack behavior binding",
      compliantHtml.replace("color: #111;", "*behavior: url(#default#time2);"),
      /CSS behavior binding is not allowed/,
    ],
    [
      "underscore behavior binding",
      compliantHtml.replace("color: #111;", "_behavior: url(#default#time2);"),
      /CSS behavior binding is not allowed/,
    ],
    [
      "behavior inside a media query",
      `${compliantHtml.replace("</style>", "@media (min-width: 1px) { .x { behavior: url(x.htc); } }\n</style>")}`,
      /CSS behavior binding is not allowed/,
    ],
    [
      "entity-encoded javascript scheme in viewport",
      compliantHtml.replace(
        "<title>",
        '<meta name="viewport" content="&#106;avascript:alert(1)"><title>',
      ),
      /meta viewport content must not contain a URL or unsafe scheme/,
    ],
    [
      "mixed-case javascript scheme in viewport",
      compliantHtml.replace(
        "<title>",
        '<meta name="viewport" content="JaVaScRiPt:alert(1)"><title>',
      ),
      /meta viewport content must not contain a URL or unsafe scheme/,
    ],
    [
      "protocol-relative viewport content",
      compliantHtml.replace("<title>", '<meta name="viewport" content="//evil.test"><title>'),
      /meta viewport content must not contain a URL or unsafe scheme/,
    ],
    [
      "data html viewport content",
      compliantHtml.replace(
        "<title>",
        '<meta name="viewport" content="data:text/html;base64,PHNjcmlwdD4="><title>',
      ),
      /meta viewport content must not contain a URL or unsafe scheme/,
    ],
    [
      "viewport extra attribute",
      compliantHtml.replace(
        "<title>",
        '<meta name="viewport" id="v" content="width=device-width"><title>',
      ),
      /meta viewport accepts only name and content/,
    ],
    [
      "padded oversized viewport content",
      compliantHtml.replace(
        "<title>",
        `<meta name="viewport" content="${" ".repeat(300)}width=device-width"><title>`,
      ),
      /meta viewport content must be non-empty and at most 256 characters/,
    ],
    [
      "oversized charset token",
      compliantHtml.replace("<title>", `<meta charset="${"a".repeat(41)}"><title>`),
      /meta charset must be a bounded charset token/,
    ],
    [
      "charset token with a scheme character",
      compliantHtml.replace("<title>", '<meta charset="utf-8:evil"><title>'),
      /meta charset must be a bounded charset token/,
    ],
    [
      "meta property",
      compliantHtml.replace("<title>", '<meta property="og:title" content="x"><title>'),
      /only the required Content-Security-Policy meta tag is allowed/,
    ],
  ])("rejects %s", (_label, content, expected) => {
    const errors = validateStaticHtml(content, "design-plan-r1.html");
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.join("\n")).toMatch(expected);
  });
});

function cspMeta(): string {
  return CSP;
}

describe("designer and UX report contracts", () => {
  it("accepts a complete designer report and keeps the schema within the report-schema bound", () => {
    expect(parseDesignerReport(designerReport)).toEqual(designerReport);
    expect(coAgentReportSchemaIssues(DESIGNER_REPORT_SCHEMA)).toEqual([]);
    expect(coAgentReportDataIssues(DESIGNER_REPORT_SCHEMA, designerReport)).toEqual([]);
    const proposed = {
      ...designerReport,
      designLanguage: {
        ...designerReport.designLanguage,
        mode: "proposed",
        name: "Material",
        evidence: [],
      },
      options: proposedOptions,
    };
    expect(parseDesignerReport(proposed)).toEqual(proposed);
    expect(coAgentReportDataIssues(DESIGNER_REPORT_SCHEMA, proposed)).toEqual([]);
  });

  it("rejects designer report rules in both the parser and the child report schema", () => {
    const cases: Array<{ data: unknown; expected: RegExp }> = [
      {
        data: { ...designerReport, summary: "<div>raw</div>" },
        expected: /pattern/u,
      },
      {
        data: {
          ...designerReport,
          designLanguage: { ...designerReport.designLanguage, evidence: ["/abs/theme.ts"] },
        },
        expected: /pattern/u,
      },
      {
        data: {
          ...designerReport,
          designLanguage: { ...designerReport.designLanguage, evidence: [] },
        },
        expected: /at least 1 item/u,
      },
      {
        data: {
          ...designerReport,
          designLanguage: { ...designerReport.designLanguage, mode: "detected" },
          options: proposedOptions,
        },
        expected: /at most 0 item/u,
      },
      {
        data: {
          ...designerReport,
          designLanguage: {
            ...designerReport.designLanguage,
            mode: "proposed",
            evidence: [],
          },
          options: [proposedOptions[0]],
        },
        expected: /at least 2 item/u,
      },
      {
        data: {
          ...designerReport,
          designLanguage: {
            ...designerReport.designLanguage,
            mode: "proposed",
            evidence: [],
          },
          options: [proposedOptions[0], { ...proposedOptions[1], sampleSections: [] }],
        },
        expected: /at least 1 item/u,
      },
    ];
    for (const entry of cases) {
      expect(() => parseDesignerReport(entry.data)).toThrow();
      expect(coAgentReportDataIssues(DESIGNER_REPORT_SCHEMA, entry.data).join("; ")).toMatch(
        entry.expected,
      );
    }
    expect(() => parseDesignerReport({ ...designerReport, extra: true })).toThrow(
      /does not accept extra/u,
    );
  });

  it("validates UX review shapes and conditional rules", () => {
    expect(
      parseUxReview({ verdict: "approve", summary: "Looks good", findings: [] }),
    ).toMatchObject({ verdict: "approve" });
    const warningFinding = {
      area: "usability",
      severity: "warning",
      summary: "Spacing could be tighter",
      path: "src/settings.tsx",
    };
    expect(
      parseUxReview({ verdict: "approve", summary: "Looks good", findings: [warningFinding] }),
    ).toMatchObject({ findings: [warningFinding] });
    expect(coAgentReportSchemaIssues(UX_REVIEW_SCHEMA)).toEqual([]);
    expect(
      coAgentReportDataIssues(UX_REVIEW_SCHEMA, {
        verdict: "changes_requested",
        summary: "Fix focus",
        findings: [{ area: "usability", severity: "error", summary: "No focus ring" }],
      }),
    ).toEqual([]);

    const cases: Array<{ data: unknown; expected: RegExp }> = [
      {
        data: {
          verdict: "approve",
          summary: "Looks good",
          findings: [{ area: "usability", severity: "error", summary: "Broken" }],
        },
        expected: /expected one of "warning", "info"/u,
      },
      {
        data: { verdict: "changes_requested", summary: "Fix", findings: [] },
        expected: /at least 1 item/u,
      },
      {
        data: {
          verdict: "approve",
          summary: "<b>html</b>",
          findings: [],
        },
        expected: /pattern/u,
      },
      {
        data: {
          verdict: "approve",
          summary: "Looks good",
          findings: [],
          extra: true,
        },
        expected: /additionalProperties is false/u,
      },
      {
        data: {
          verdict: "changes_requested",
          summary: "Fix",
          findings: [{ area: "usability", severity: "error", summary: "x", path: "/abs" }],
        },
        expected: /pattern/u,
      },
      {
        data: {
          verdict: "changes_requested",
          summary: "Fix",
          findings: [{ area: "other", severity: "error", summary: "x" }],
        },
        expected: /expected one of/u,
      },
    ];
    for (const entry of cases) {
      expect(() => parseUxReview(entry.data)).toThrow();
      expect(coAgentReportDataIssues(UX_REVIEW_SCHEMA, entry.data).join("; ")).toMatch(
        entry.expected,
      );
    }
  });

  it("builds a manifest that carries no HTML and rejects a malformed manifest", () => {
    const file = {
      path: "/abs/artifacts/run-1/design-plan-r1.html",
      fileName: "design-plan-r1.html",
      round: 1,
      bytes: 10,
      sha256: "a".repeat(64),
      mediaType: UI_BUILD_ARTIFACT_MEDIA_TYPE,
      generatedAt: "2026-01-01T00:00:00.000Z",
    } as const;
    const manifest = buildDesignArtifactManifest({
      runId: "run-1",
      round: 1,
      file,
      report: parseDesignerReport(designerReport),
    });
    expect(JSON.stringify(manifest)).not.toContain("<main");
    expect(parseDesignArtifactManifest(manifest)).toEqual(manifest);
    expect(() => parseDesignArtifactManifest({ ...manifest, schema: "wrong" })).toThrow(
      /schema must be/u,
    );
    expect(() =>
      parseDesignArtifactManifest({ ...manifest, bytes: UI_BUILD_ARTIFACT_MAX_BYTES + 1 }),
    ).toThrow(/from 0 through/u);
    expect(() => parseDesignArtifactManifest({ ...manifest, path: "relative.html" })).toThrow(
      /absolute path/u,
    );
    expect(() => parseDesignArtifactManifest({ ...manifest, sha256: "short" })).toThrow(
      /64 lowercase/u,
    );
    expect(() =>
      parseDesignArtifactManifest({ ...manifest, validation: { ok: false, errors: [] } }),
    ).toThrow(/validation ok must be true/u);
  });
});
