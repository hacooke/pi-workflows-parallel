import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  REVIEW_CONTENT_REF_PATTERN,
  REVIEW_DIGEST_PATTERN,
  ReviewContractError,
  assertReviewValid,
  canonicalJson,
  canonicalReviewJson,
  normalizeReviewText,
  parseReviewJson,
  reviewErrorMessage,
  reviewJsonDigest,
  reviewJsonDigestAt,
  reviewTextByteLength,
  type ReviewIssue,
  type ReviewParseResult,
} from "../src/workflows/index.js";
import {
  canonicalReviewJsonAt,
  collectReviewCanonicalIssues,
  hasReviewField,
  joinReviewPath,
  reviewArray,
  reviewArrayItem,
  reviewFailed,
  reviewField,
  reviewIntegerField,
  reviewOk,
  reviewTextField,
} from "../src/workflows/review-canonical.js";

const execFileAsync = promisify(execFile);

function issuesOf(fn: () => unknown): ReviewIssue[] {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ReviewContractError);
    return (error as ReviewContractError).issues;
  }
  throw new Error("Expected ReviewContractError");
}

function failed<T>(result: ReviewParseResult<T>): ReviewIssue[] {
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("Expected failure");
  return result.issues;
}

function paths(issues: ReviewIssue[]): string[] {
  return issues.map((issue) => issue.path);
}

describe("review canonical JSON", () => {
  it("sorts keys, stays compact, and normalizes negative zero", () => {
    expect(canonicalReviewJson({ b: [true, "x"], a: 1 })).toBe('{"a":1,"b":[true,"x"]}');
    expect(canonicalReviewJson({ z: -0, n: null, s: "line\n" })).toBe(
      '{"n":null,"s":"line\\n","z":0}',
    );
    const nullProto = Object.assign(Object.create(null) as object, { b: 2, a: 1 });
    expect(canonicalReviewJson(nullProto)).toBe('{"a":1,"b":2}');
    const shared = { x: 1 };
    expect(canonicalReviewJson({ a: shared, b: shared })).toBe('{"a":{"x":1},"b":{"x":1}}');
    const integerKeys = { b: 1, "10": 2, "2": 3, a: 4 };
    expect(canonicalReviewJson(integerKeys)).toBe(canonicalJson(integerKeys));
  });

  it("rejects unsupported values with exact field paths", () => {
    expect(paths(issuesOf(() => canonicalReviewJson({ a: { b: [undefined] } })))).toEqual([
      "$.a.b[0]",
    ]);
    expect(paths(issuesOf(() => canonicalReviewJson({ fn: () => 1 })))).toEqual(["$.fn"]);
    expect(paths(issuesOf(() => canonicalReviewJson({ sym: Symbol("x") })))).toEqual(["$.sym"]);
    expect(paths(issuesOf(() => canonicalReviewJson({ big: 1n })))).toEqual(["$.big"]);
    expect(paths(issuesOf(() => canonicalReviewJson({ n: Number.NaN })))).toEqual(["$.n"]);
    expect(paths(issuesOf(() => canonicalReviewJson({ n: Number.POSITIVE_INFINITY })))).toEqual([
      "$.n",
    ]);
    expect(paths(issuesOf(() => canonicalReviewJson({ date: new Date() })))).toEqual(["$.date"]);
    expect(paths(issuesOf(() => canonicalReviewJson(new Map())))).toEqual(["$"]);
    expect(paths(issuesOf(() => canonicalReviewJson(undefined)))).toEqual(["$"]);
  });

  it("rejects sparse arrays, named array fields, symbol keys, and cycles", () => {
    const sparse: unknown[] = [];
    sparse[1] = "x";
    expect(paths(issuesOf(() => canonicalReviewJson(sparse)))).toContain("$[0]");
    const named = Object.assign([1], { extra: 1 });
    expect(paths(issuesOf(() => canonicalReviewJson(named)))).toEqual(["$.extra"]);
    const keyed: Record<PropertyKey, unknown> = { a: 1 };
    keyed[Symbol("tag")] = 2;
    expect(paths(issuesOf(() => canonicalReviewJson(keyed)))).toEqual(["$[tag]"]);
    const symbolic = Symbol();
    const unnamed: Record<PropertyKey, unknown> = {};
    unnamed[symbolic] = 1;
    expect(paths(issuesOf(() => canonicalReviewJson(unnamed)))[0]).toContain("Symbol()");
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(paths(issuesOf(() => canonicalReviewJson(cyclic)))).toEqual(["$.self"]);
  });

  it("turns hostile getters, proxies, and thrown objects into named issues", () => {
    const hostile = {};
    Object.defineProperty(hostile, "a", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    expect(paths(issuesOf(() => canonicalReviewJson(hostile)))).toEqual(["$.a"]);
    const throwingProxy = new Proxy(
      {},
      {
        ownKeys() {
          throw { message: "hidden" };
        },
      },
    );
    const proxyIssues = issuesOf(() => canonicalReviewJson(throwingProxy));
    expect(proxyIssues[0]?.path).toBe("$");
    expect(proxyIssues[0]?.message).not.toContain("[object Object]");
    const badArray = new Proxy([1], {
      get(target, key) {
        if (key === "0") throw new Error("array boom");
        return Reflect.get(target, key);
      },
    });
    expect(paths(issuesOf(() => canonicalReviewJson(badArray)))).toEqual(["$[0]"]);
  });

  it("reports canonical issues through the result helpers", () => {
    expect(canonicalReviewJsonAt({ a: 1 }, "root")).toEqual({
      ok: true,
      value: '{"a":1}',
    });
    expect(canonicalReviewJsonAt({ a: undefined }, "root").ok).toBe(false);
    expect(collectReviewCanonicalIssues({ a: 1 }, "facts")).toEqual([]);
    expect(collectReviewCanonicalIssues({ a: undefined }, "facts")[0]?.path).toBe("facts.a");
    expect(reviewJsonDigestAt({ a: 1 }, "payload")).toEqual({
      ok: true,
      value: reviewJsonDigest({ a: 1 }),
    });
    expect(reviewJsonDigestAt({ a: Function.prototype }, "payload").ok).toBe(false);
  });

  it("has deterministic sha256 digests and a fixed vector", () => {
    const value = { b: [true, "x"], a: 1 };
    expect(reviewJsonDigest(value)).toBe(
      "63e8063d9dc6f0fd5a24b4706818a165fd57c3531b74466cf5dea62bff09b0b6",
    );
    expect(reviewJsonDigest({ a: 1, b: [true, "x"] })).toBe(reviewJsonDigest(value));
    expect(reviewJsonDigest({ a: 2, b: [true, "x"] })).not.toBe(reviewJsonDigest(value));
    expect(reviewJsonDigest(value)).toMatch(REVIEW_DIGEST_PATTERN);
    expect(REVIEW_CONTENT_REF_PATTERN.test(`sha256:${reviewJsonDigest(value)}`)).toBe(true);
  });

  it("matches digests across fresh Node processes", async () => {
    const moduleUrl = new URL("../src/workflows/review-canonical.ts", import.meta.url).pathname;
    const script = `
      import { canonicalReviewJson, reviewJsonDigest } from ${JSON.stringify(moduleUrl)};
      const payload = { z: [1, { b: true, a: "\\u00e9" }], a: null };
      process.stdout.write(JSON.stringify({ canonical: canonicalReviewJson(payload), digest: reviewJsonDigest(payload) }));
    `;
    const run = async (): Promise<{ canonical: string; digest: string }> => {
      const { stdout } = await execFileAsync(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "--eval", script],
        { cwd: process.cwd() },
      );
      return JSON.parse(stdout) as { canonical: string; digest: string };
    };
    const [first, second] = await Promise.all([run(), run()]);
    const payload = { z: [1, { b: true, a: "é" }], a: null };
    expect(first).toEqual({
      canonical: canonicalReviewJson(payload),
      digest: reviewJsonDigest(payload),
    });
    expect(second).toEqual(first);
  });

  it("parses JSON safely into issues instead of throwing", () => {
    expect(parseReviewJson('{"b":1,"a":2}')).toEqual({ ok: true, value: { b: 1, a: 2 } });
    const invalid = failed(parseReviewJson("{"));
    expect(invalid[0]?.path).toBe("$");
    expect(invalid[0]?.message).toContain("Invalid JSON");
    expect(paths(failed(parseReviewJson(42 as unknown as string)))).toEqual(["$"]);
  });

  it("throws a named error carrying issues and never renders objects", () => {
    const result = reviewFailed<number>([{ path: "$.a", message: "bad field" }]);
    expect(() => assertReviewValid(result)).toThrow(ReviewContractError);
    const error = issuesOf(() => assertReviewValid(result));
    expect(error).toEqual([{ path: "$.a", message: "bad field" }]);
    let thrown: ReviewContractError | undefined;
    try {
      assertReviewValid(result);
    } catch (caught) {
      thrown = caught as ReviewContractError;
    }
    expect(thrown).toBeInstanceOf(ReviewContractError);
    if (thrown === undefined) throw new Error("Expected thrown error");
    expect(thrown.message).toContain("$.a: bad field");
    expect(thrown.issues).toEqual(error);
    expect(new ReviewContractError([]).issues[0]?.path).toBe("$");
    expect(reviewErrorMessage("plain")).toBe("plain");
    expect(reviewErrorMessage(new Error("detail"))).toBe("detail");
    expect(
      reviewErrorMessage({
        toString: () => {
          throw new Error("bad");
        },
      }),
    ).toBe("Unreadable value");
    expect(reviewErrorMessage(null)).toBe("Unreadable value");
    expect(new ReviewContractError([{ path: "x", message: "y" }]).name).toBe("ReviewContractError");
  });

  it("normalizes text without truncation and rejects disallowed controls", () => {
    const issues: ReviewIssue[] = [];
    expect(normalizeReviewText("e\u0301\r\nline\rnext", "text", issues, { multiline: true })).toBe(
      "é\nline\nnext",
    );
    const long = "x".repeat(20_000) + "END";
    expect(normalizeReviewText(long, "text", issues)).toBe(long);
    expect(reviewTextByteLength("é")).toBe(2);
    expect(normalizeReviewText("", "text", issues, { allowEmpty: true })).toBe("");
    expect(issues).toEqual([]);
    expect(normalizeReviewText("a\tb", "text", issues, { allowTabs: true })).toBe("a\tb");
    expect(issues).toEqual([]);
    expect(normalizeReviewText("bad\u0000", "text", issues)).toBeUndefined();
    expect(normalizeReviewText("bad\u0007", "text", issues, { multiline: true })).toBeUndefined();
    expect(normalizeReviewText("bad\u0000", "text", issues, { allowTabs: true })).toBeUndefined();
    expect(normalizeReviewText("  ", "text", issues)).toBeUndefined();
    expect(normalizeReviewText(1, "text", issues)).toBeUndefined();
    expect(issues.map((issue) => issue.message)).toContain(
      "Contains a disallowed control character",
    );
  });

  it("exposes record, array, integer, and field helpers with structured issues", () => {
    const issues: ReviewIssue[] = [];
    expect(reviewOk(1)).toEqual({ ok: true, value: 1 });
    expect(reviewFailed([{ path: "a", message: "m" }])).toEqual({
      ok: false,
      issues: [{ path: "a", message: "m" }],
    });
    expect(reviewFailed([]).ok).toBe(false);
    expect(joinReviewPath("x", "ok")).toBe("x.ok");
    expect(joinReviewPath("x", "a b")).toBe('x["a b"]');
    expect(reviewField({ a: 1 }, "a", "x", issues)).toBe(1);
    expect(hasReviewField({ a: 1 }, "a", "x", issues)).toBe(true);
    expect(hasReviewField({}, "b", "x", issues)).toBe(false);
    const hostile = {};
    Object.defineProperty(hostile, "boom", {
      enumerable: true,
      get() {
        throw "getter text";
      },
    });
    expect(reviewField(hostile as Record<string, unknown>, "boom", "x", issues)).toBeUndefined();
    expect(hasReviewField(hostile as Record<string, unknown>, "boom", "x", issues)).toBe(true);
    const badProxy = new Proxy(
      {},
      {
        getOwnPropertyDescriptor() {
          throw new Error("descriptor");
        },
      },
    );
    expect(hasReviewField(badProxy as Record<string, unknown>, "k", "x", issues)).toBe(false);
    expect(reviewArray([1, 2], "items", issues)).toEqual([1, 2]);
    expect(reviewArray("no", "items", issues)).toBeUndefined();
    expect(reviewArrayItem([1], 0, "items", issues)).toBe(1);
    const sparseItems: unknown[] = [];
    sparseItems[1] = 1;
    expect(reviewArrayItem(sparseItems, 0, "items", issues)).toBeUndefined();
    const badItems = new Proxy([1], {
      getOwnPropertyDescriptor(target, key) {
        if (key === "0") throw new Error("item");
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    expect(reviewArrayItem(badItems, 0, "items", issues)).toBeUndefined();
    expect(reviewIntegerField({ n: 2 }, "n", "x", issues, { min: 1, max: 3 })).toBe(2);
    expect(reviewIntegerField({ n: 0 }, "n", "x", issues, { min: 1 })).toBeUndefined();
    expect(reviewIntegerField({ n: 4 }, "n", "x", issues, { min: 1, max: 3 })).toBeUndefined();
    expect(reviewIntegerField({ n: 1.5 }, "n", "x", issues, { min: 1 })).toBeUndefined();
    expect(reviewTextField({ t: "ok" }, "t", "x", issues)).toBe("ok");
    expect(reviewTextField({ t: 1 }, "t", "x", issues)).toBeUndefined();
    expect(issues.length).toBeGreaterThan(0);
  });
});
