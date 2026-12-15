import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  REVIEW_ARTIFACT_KINDS,
  REVIEW_ARTIFACT_KIND_CHECK_SQL,
  REVIEW_ARTIFACT_REDACTIONS,
  REVIEW_AUTHOR_KINDS,
  REVIEW_DIFF_LINE_KINDS,
  REVIEW_TEST_STATUSES,
  isReviewArtifactKind,
  isReviewArtifactRedaction,
  isReviewAuthorKind,
  isReviewDiffLineKind,
  isReviewTestStatus,
  reviewArtifactKindCheck,
  type ReviewArtifactKind,
} from "../src/state/index.js";
import * as workflows from "../src/workflows/index.js";

const EXPECTED_KINDS = ["diff", "document", "plan", "test-report", "form", "custom"];

describe("review artifact kind vocabulary", () => {
  it("is one exported list, derived type, and guard", () => {
    expect(REVIEW_ARTIFACT_KINDS).toEqual(EXPECTED_KINDS);
    expect(workflows.REVIEW_ARTIFACT_KINDS).toEqual(EXPECTED_KINDS);
    expect(workflows.REVIEW_ARTIFACT_KIND_CHECK_SQL).toBe(REVIEW_ARTIFACT_KIND_CHECK_SQL);
    expect(workflows.reviewArtifactKindCheck).toBe(reviewArtifactKindCheck);
    const kinds: ReviewArtifactKind[] = [...REVIEW_ARTIFACT_KINDS];
    expect(kinds).toEqual(EXPECTED_KINDS);
    for (const kind of REVIEW_ARTIFACT_KINDS) {
      expect(isReviewArtifactKind(kind)).toBe(true);
      expect(workflows.isReviewArtifactKind(kind)).toBe(true);
    }
    expect(isReviewArtifactKind("brief")).toBe(false);
    expect(isReviewArtifactKind("bogus")).toBe(false);
    expect(isReviewArtifactKind(undefined)).toBe(false);
    expect(REVIEW_ARTIFACT_KINDS).not.toContain("brief");
  });

  it("keeps shared nested review vocabularies in src/state with guards", () => {
    const vocabularies = [
      [REVIEW_ARTIFACT_REDACTIONS, isReviewArtifactRedaction, workflows.isReviewArtifactRedaction],
      [REVIEW_AUTHOR_KINDS, isReviewAuthorKind, workflows.isReviewAuthorKind],
      [REVIEW_DIFF_LINE_KINDS, isReviewDiffLineKind, workflows.isReviewDiffLineKind],
      [REVIEW_TEST_STATUSES, isReviewTestStatus, workflows.isReviewTestStatus],
    ] as const;
    for (const [list, guard, exportedGuard] of vocabularies) {
      expect(exportedGuard).toBe(guard);
      for (const member of list) expect(guard(member)).toBe(true);
      expect(guard("bogus")).toBe(false);
      expect(guard(undefined)).toBe(false);
    }
    expect(REVIEW_ARTIFACT_REDACTIONS).toEqual(["none", "partial", "full"]);
    expect(REVIEW_AUTHOR_KINDS).toEqual(["human", "agent", "system"]);
    expect(REVIEW_DIFF_LINE_KINDS).toEqual(["context", "add", "remove"]);
    expect(REVIEW_TEST_STATUSES).toEqual(["pass", "fail", "skipped"]);
    expect(workflows.REVIEW_ARTIFACT_REDACTIONS).toBe(REVIEW_ARTIFACT_REDACTIONS);
    expect(workflows.REVIEW_AUTHOR_KINDS).toBe(REVIEW_AUTHOR_KINDS);
    expect(workflows.REVIEW_DIFF_LINE_KINDS).toBe(REVIEW_DIFF_LINE_KINDS);
    expect(workflows.REVIEW_TEST_STATUSES).toBe(REVIEW_TEST_STATUSES);
  });

  it("pins the SQL predicate and CHECK helper to the list", () => {
    const quoted = EXPECTED_KINDS.map((kind) => `'${kind}'`).join(", ");
    expect(REVIEW_ARTIFACT_KIND_CHECK_SQL).toBe(`kind IN (${quoted})`);
    expect(reviewArtifactKindCheck()).toBe(`CHECK (kind IN (${quoted}))`);
    expect(reviewArtifactKindCheck("artifact_kind")).toBe(`CHECK (artifact_kind IN (${quoted}))`);
  });

  it("accepts every member and rejects a bogus kind in a SQLite CHECK table", () => {
    const database = new Database(":memory:");
    try {
      database.exec(
        `CREATE TABLE review_artifact (kind TEXT NOT NULL ${reviewArtifactKindCheck()}) STRICT`,
      );
      database.exec(
        `CREATE TABLE review_artifact_predicate (kind TEXT NOT NULL CHECK (${REVIEW_ARTIFACT_KIND_CHECK_SQL})) STRICT`,
      );
      const insert = database.prepare("INSERT INTO review_artifact (kind) VALUES (?)");
      const insertPredicate = database.prepare(
        "INSERT INTO review_artifact_predicate (kind) VALUES (?)",
      );
      for (const kind of REVIEW_ARTIFACT_KINDS) {
        expect(() => insert.run(kind)).not.toThrow();
        expect(() => insertPredicate.run(kind)).not.toThrow();
      }
      expect(() => insert.run("bogus")).toThrow(/CHECK constraint failed/);
      expect(() => insertPredicate.run("brief")).toThrow(/CHECK constraint failed/);
    } finally {
      database.close();
    }
  });

  it("keeps new review modules free of Pi and other layer imports", () => {
    const root = process.cwd();
    const files = [
      path.join("src", "state", "review.ts"),
      ...fs
        .readdirSync(path.join(root, "src", "workflows"))
        .filter((name) => name.startsWith("review-") && name.endsWith(".ts"))
        .map((name) => path.join("src", "workflows", name)),
    ];
    expect(files.length).toBeGreaterThan(1);
    const importPattern = /from\s+["']([^"']+)["']/gu;
    for (const relative of files) {
      const text = fs.readFileSync(path.join(root, relative), "utf8");
      const specifiers = [...text.matchAll(importPattern)].map((match) => match[1]);
      for (const specifier of specifiers) {
        expect(specifier, `${relative} imports ${specifier}`).toMatch(
          /^(?:node:crypto|\.\/review-|\.\.\/state\/review\.js)/u,
        );
        expect(specifier).not.toMatch(/^(?:pi|@earendil-works|@hacooke)/u);
      }
    }
  });
});
