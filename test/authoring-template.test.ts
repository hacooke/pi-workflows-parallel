import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadWorkflowFile } from "../src/workflows/loader.js";
import type { CoAgentNodeDefinition } from "../src/workflows/types.js";
import { validateWorkflowRef } from "../src/workflows/validate.js";

/**
 * The shipped template is the copy target the `workflow-author` skill points
 * at, so its own contract is pinned here: it validates clean, it does not ship
 * a placeholder that `validate` cannot see, and its input names a base branch.
 *
 * The copy-ready test scaffold that ships with it is
 * `examples/workflows/authoring-template.test.ts`, and it runs against this same
 * file as part of the normal suite.
 */

const root = path.resolve(import.meta.dirname, "..");
const TEMPLATE = path.join(root, "examples", "workflows", "authoring-template.workflow.ts");

describe("authoring template", () => {
  it("validates clean and ships no placeholder skill path", async () => {
    const result = await validateWorkflowRef(TEMPLATE, { cwd: root });
    expect(result.ok).toBe(true);
    expect(result.diagnostics).toEqual([]);

    const workflow = await loadWorkflowFile(TEMPLATE);
    const work = workflow.nodes.work as CoAgentNodeDefinition;
    // A placeholder path is invisible to validate while projectCwd is a
    // resolver, so the template does not declare one at all.
    expect(work.skills).toBeUndefined();
  });

  it("requires a base branch so a commit-capable copy cannot guess one", async () => {
    const project = await fs.mkdtemp(path.join(os.tmpdir(), "pw-base-branch-"));
    const workflow = await loadWorkflowFile(TEMPLATE);
    expect(() =>
      workflow.input?.({ task: "Fix.", projectCwd: project, scope: "Only that directory." }),
    ).toThrow(/baseBranch/);
    expect(
      workflow.input?.({
        task: "Fix.",
        projectCwd: project,
        baseBranch: "main",
        scope: "Only that directory.",
      }),
    ).toMatchObject({ baseBranch: "main" });
  });
});
