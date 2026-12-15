import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertCoAgentSessionKey,
  CO_AGENT_SESSION_KEY_MAX_LENGTH,
  coAgentSessionResumeCommand,
  isCoAgentSessionKey,
} from "../src/state/co-agent.js";
import { canonicalJson } from "../src/state/json.js";
import {
  CO_AGENT_SESSION_DIR_ENV,
  CO_AGENT_SESSION_HASH_LENGTH,
  CO_AGENT_SESSION_IDENTITY_SCHEMA,
  CO_AGENT_SESSION_ID_MAX_LENGTH,
  CO_AGENT_SESSION_ID_PREFIX,
  CO_AGENT_SESSION_SPOOL_DIRNAME,
  CO_AGENT_SESSION_SPOOL_ENV,
  assertCoAgentSessionId,
  assertCoAgentSessionPath,
  coAgentPersistentSessionId,
  coAgentPersistentSessionIdentity,
  coAgentSessionEnv,
  coAgentSessionFileIssue,
  coAgentSessionId,
  coAgentSessionIdentity,
  coAgentSessionIdentityBody,
  coAgentSessionPiArgs,
  coAgentSessionResumePiArgs,
  coAgentSessionRoot,
  coAgentSessionSpoolDir,
  normalizeSessionIdentity,
  parseCoAgentSessionIdentity,
  sessionFileContainmentError,
} from "../src/workflows/co-agent/session.js";

const ROOT = path.resolve("/tmp/piw-co-agent-session-tests");
const STATE_ROOT = path.resolve("/tmp/piw-co-agent-session-state");
const IDENTITY = { runId: "run-1", nodeId: "review", attemptId: "attempt-1" };

function body(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schema: CO_AGENT_SESSION_IDENTITY_SCHEMA,
    sessionId: coAgentSessionId(IDENTITY),
    sessionDir: path.join(ROOT, IDENTITY.runId),
    ...overrides,
  });
}

describe("deterministic child session identity", () => {
  it("derives one stable Pi-valid session id per attempt", () => {
    const first = coAgentSessionId(IDENTITY);
    expect(coAgentSessionId({ ...IDENTITY })).toBe(first);
    expect(first.startsWith(CO_AGENT_SESSION_ID_PREFIX)).toBe(true);
    expect(first).toHaveLength(CO_AGENT_SESSION_ID_PREFIX.length + CO_AGENT_SESSION_HASH_LENGTH);
    // Pi's own rule: alphanumeric, '-', '_', '.', alphanumeric at both ends.
    expect(first).toMatch(/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/);
    expect(() => assertCoAgentSessionId(first)).not.toThrow();
  });

  it("never collides across attempts, nodes, or runs", () => {
    const base = coAgentSessionId(IDENTITY);
    const ids = new Set([
      base,
      coAgentSessionId({ ...IDENTITY, attemptId: "attempt-2" }),
      coAgentSessionId({ ...IDENTITY, nodeId: "implement" }),
      coAgentSessionId({ ...IDENTITY, runId: "run-2" }),
      // Identity fields are hashed as distinct fields, not concatenated.
      coAgentSessionId({ runId: "a", nodeId: "b", attemptId: "c" }),
      coAgentSessionId({ runId: "ab", nodeId: "", attemptId: "c" }),
    ]);
    expect(ids.size).toBe(6);
  });

  it("keeps one run's sessions in one directory under the state root by default", () => {
    const root = coAgentSessionRoot({ stateRoot: STATE_ROOT, env: {} });
    expect(root).toBe(path.join(STATE_ROOT, "co-agent-sessions"));
    const identity = coAgentSessionIdentity({ ...IDENTITY, root });
    expect(identity).toEqual({
      sessionId: coAgentSessionId(IDENTITY),
      sessionDir: path.join(root, IDENTITY.runId),
    });
    // Every attempt of the run shares the run directory, so a run's sessions
    // are one removable tree while ids stay attempt-scoped.
    expect(coAgentSessionIdentity({ ...IDENTITY, attemptId: "attempt-2", root }).sessionDir).toBe(
      identity.sessionDir,
    );
  });

  it("prefers an explicit root, then the environment, then the state root", () => {
    const configured = path.resolve("/tmp/piw-co-agent-explicit");
    const fromEnv = path.resolve("/tmp/piw-co-agent-env");
    expect(
      coAgentSessionRoot({
        configured,
        stateRoot: STATE_ROOT,
        env: { [CO_AGENT_SESSION_DIR_ENV]: fromEnv },
      }),
    ).toBe(configured);
    expect(
      coAgentSessionRoot({ stateRoot: STATE_ROOT, env: { [CO_AGENT_SESSION_DIR_ENV]: fromEnv } }),
    ).toBe(fromEnv);
    // An empty or blank value is not a configuration.
    expect(
      coAgentSessionRoot({ stateRoot: STATE_ROOT, env: { [CO_AGENT_SESSION_DIR_ENV]: "   " } }),
    ).toBe(path.join(STATE_ROOT, "co-agent-sessions"));
    expect(coAgentSessionRoot({ configured: "  ", stateRoot: STATE_ROOT, env: {} })).toBe(
      path.join(STATE_ROOT, "co-agent-sessions"),
    );
  });

  it("rejects an unsafe session root", () => {
    for (const configured of ["relative/dir", "../escape", "/tmp/../escape"]) {
      expect(() => coAgentSessionRoot({ configured, stateRoot: STATE_ROOT })).toThrow(
        /session root/,
      );
    }
    expect(() =>
      coAgentSessionRoot({ configured: "/tmp/\u0000bad", stateRoot: STATE_ROOT }),
    ).toThrow(/null byte/);
  });

  it("refuses a run id that is not one safe directory segment", () => {
    for (const runId of ["", ".", "..", "a/b", "a\\b"]) {
      expect(() => coAgentSessionIdentity({ ...IDENTITY, runId, root: ROOT })).toThrow(/run id/);
    }
    // A dot inside a longer name is still one safe segment.
    expect(coAgentSessionIdentity({ ...IDENTITY, runId: "run..1", root: ROOT }).sessionDir).toBe(
      path.join(ROOT, "run..1"),
    );
  });

  it("passes the identity as child Pi CLI arguments and environment only", () => {
    const identity = coAgentSessionIdentity({ ...IDENTITY, root: ROOT });
    expect(coAgentSessionPiArgs(identity)).toEqual([
      "--session-dir",
      identity.sessionDir,
      "--session-id",
      identity.sessionId,
    ]);
    expect(coAgentSessionEnv(identity)).toEqual({
      [CO_AGENT_SESSION_DIR_ENV]: identity.sessionDir,
      [CO_AGENT_SESSION_SPOOL_ENV]: coAgentSessionSpoolDir(identity),
    });
    expect(coAgentSessionSpoolDir(identity)).toBe(
      path.join(identity.sessionDir, CO_AGENT_SESSION_SPOOL_DIRNAME),
    );
  });
});

describe("session identity report", () => {
  it("round-trips one canonical body with the reported session file", () => {
    const identity = coAgentSessionIdentity({ ...IDENTITY, root: ROOT });
    const sessionFile = path.join(identity.sessionDir, "2026-12-12T10-00-00-000Z_id.jsonl");
    const json = coAgentSessionIdentityBody({ ...identity, sessionFile });
    // Canonical JSON: sorted keys, so a redelivery is byte-identical.
    expect(canonicalJson(JSON.parse(json))).toBe(json);
    expect(JSON.parse(json)).toEqual({
      schema: CO_AGENT_SESSION_IDENTITY_SCHEMA,
      sessionId: identity.sessionId,
      sessionDir: identity.sessionDir,
      sessionFile,
    });
    expect(parseCoAgentSessionIdentity(json)).toEqual({
      kind: "identity",
      identity: { ...identity, sessionFile },
    });
  });

  it("treats every non-identity control body as transport noise", () => {
    for (const noise of [
      "acked",
      "",
      "not json at all",
      "null",
      "[]",
      JSON.stringify({ schema: "something.else.v1", sessionId: "x" }),
      JSON.stringify({ sessionId: coAgentSessionId(IDENTITY) }),
    ]) {
      expect(parseCoAgentSessionIdentity(noise)).toEqual({ kind: "other" });
    }
  });

  it("rejects a broken identity report instead of ignoring it", () => {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ sessionId: "-leading" }, /alphanumeric characters/],
      [{ sessionId: "has space" }, /alphanumeric characters/],
      [{ sessionId: "x".repeat(CO_AGENT_SESSION_ID_MAX_LENGTH + 1) }, /at most/],
      [{ sessionDir: "relative/dir" }, /absolute path/],
      [{ sessionDir: "/tmp/../escape" }, /'\.\.' segment/],
      [{ sessionFile: "/tmp/elsewhere.jsonl" }, /outside session dir/],
      [{ sessionId: 7 }, /non-empty string/],
      [{ extra: true }, /unknown field/],
    ];
    for (const [overrides, expected] of cases) {
      const parsed = parseCoAgentSessionIdentity(body(overrides));
      expect(parsed.kind).toBe("invalid");
      if (parsed.kind === "invalid") expect(parsed.error).toMatch(expected);
    }
  });

  it("only records a session file inside the recorded session directory", () => {
    const dir = path.join(ROOT, "run-1");
    expect(sessionFileContainmentError(dir, path.join(dir, "session.jsonl"))).toBeUndefined();
    expect(
      sessionFileContainmentError(dir, path.join(dir, "nested", "session.jsonl")),
    ).toBeUndefined();
    expect(sessionFileContainmentError(dir, path.join(ROOT, "run-2", "session.jsonl"))).toMatch(
      /outside session dir/,
    );
    // A shared textual prefix is not containment.
    expect(sessionFileContainmentError(dir, `${dir}-other/session.jsonl`)).toMatch(
      /outside session dir/,
    );
    expect(sessionFileContainmentError(dir, dir)).toMatch(/not the directory itself/);
    expect(sessionFileContainmentError(dir, "../escape.jsonl")).toMatch(/outside session dir/);
  });

  it("reports an unusable identity instead of building a body", () => {
    expect(() =>
      coAgentSessionIdentityBody({ sessionId: "bad id", sessionDir: path.join(ROOT, "run-1") }),
    ).toThrow(/alphanumeric characters/);
    expect(() =>
      coAgentSessionIdentityBody({ sessionId: coAgentSessionId(IDENTITY), sessionDir: "rel" }),
    ).toThrow(/absolute path/);
  });

  it("validates a session path independently of the message parser", () => {
    expect(assertCoAgentSessionPath(path.join(ROOT, "a.b"), "session dir")).toBe(
      path.join(ROOT, "a.b"),
    );
    expect(() => assertCoAgentSessionPath("x".repeat(5000), "session dir")).toThrow(/at most/);
    for (const value of [undefined, 7, "", "   "]) {
      expect(() => assertCoAgentSessionPath(value, "session dir")).toThrow(
        /non-empty absolute path/,
      );
    }
    expect(() => assertCoAgentSessionPath("/tmp/x/..", "session dir")).toThrow(/'\.\.' segment/);
    expect(normalizeSessionIdentity({ sessionId: "ok", sessionDir: "/tmp/x" })).toEqual({
      ok: true,
      value: { sessionId: "ok", sessionDir: "/tmp/x" },
    });
  });
});

describe("persistent role session identity (HCO-110)", () => {
  const persistentInput = { runId: "run-1", sessionKey: "build" };

  it("derives one stable id per run+sessionKey distinct from attempt ids", () => {
    const first = coAgentPersistentSessionId(persistentInput);
    expect(coAgentPersistentSessionId({ ...persistentInput })).toBe(first);
    expect(first.startsWith(CO_AGENT_SESSION_ID_PREFIX)).toBe(true);
    expect(first).not.toBe(coAgentSessionId(IDENTITY));
    // Domain separation: an attempt whose raw fields resemble the persistent
    // pair still hashes to a different id.
    expect(coAgentPersistentSessionId({ runId: "run-1", sessionKey: "review" })).not.toBe(first);
    const identity = coAgentPersistentSessionIdentity({ ...persistentInput, root: ROOT });
    expect(identity.sessionDir).toBe(path.join(ROOT, "run-1"));
    expect(identity.sessionId).toBe(first);
  });

  it("validates session keys and the shared resume command", () => {
    expect(assertCoAgentSessionKey("build")).toBe("build");
    expect(assertCoAgentSessionKey("review-2.alpha")).toBe("review-2.alpha");
    expect(isCoAgentSessionKey("build")).toBe(true);
    for (const invalid of [
      "",
      ".",
      "..",
      "a/b",
      "a\\b",
      "has space",
      "bad\u0000key",
      "x".repeat(CO_AGENT_SESSION_KEY_MAX_LENGTH + 1),
    ]) {
      expect(isCoAgentSessionKey(invalid), JSON.stringify(invalid)).toBe(false);
      expect(() => assertCoAgentSessionKey(invalid)).toThrow(/sessionKey/);
    }
    expect(coAgentSessionResumeCommand("/tmp/run/file.jsonl")).toBe(
      "pi --session /tmp/run/file.jsonl",
    );
    expect(coAgentSessionResumeCommand("/tmp/my run/it's.jsonl")).toBe(
      "pi --session '/tmp/my run/it'\\''s.jsonl'",
    );
  });

  it("builds resume piArgs only when a saved session file is supplied", () => {
    const dir = path.join(ROOT, "run-1");
    const file = path.join(dir, "session.jsonl");
    expect(coAgentSessionResumePiArgs({ sessionId: "piw-co-agent-id", sessionDir: dir })).toEqual([
      "--session-dir",
      dir,
      "--session-id",
      "piw-co-agent-id",
    ]);
    expect(
      coAgentSessionResumePiArgs({
        sessionId: "piw-co-agent-id",
        sessionDir: dir,
        sessionFile: file,
      }),
    ).toEqual(["--session", file, "--session-dir", dir]);
    expect(() =>
      coAgentSessionResumePiArgs({
        sessionId: "piw-co-agent-id",
        sessionDir: dir,
        sessionFile: path.join(ROOT, "other", "session.jsonl"),
      }),
    ).toThrow(/outside session dir/);
  });

  it("probes a saved session file without creating or repairing it", () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "piw-session-probe-"));
    try {
      const dir = path.join(root, "run-1");
      mkdirSync(dir, { recursive: true });
      const valid = path.join(dir, "valid.jsonl");
      writeFileSync(valid, '{"type":"session","id":"s1"}\n{"type":"message"}\n', "utf8");
      expect(coAgentSessionFileIssue(valid, dir)).toBeUndefined();
      const missing = path.join(dir, "missing.jsonl");
      expect(coAgentSessionFileIssue(missing, dir)).toMatch(/missing/);
      const empty = path.join(dir, "empty.jsonl");
      writeFileSync(empty, "", "utf8");
      expect(coAgentSessionFileIssue(empty, dir)).toMatch(/empty/);
      const corrupt = path.join(dir, "corrupt.jsonl");
      writeFileSync(corrupt, "not json\n", "utf8");
      expect(coAgentSessionFileIssue(corrupt, dir)).toMatch(/corrupt/);
      const arrayLine = path.join(dir, "array.jsonl");
      writeFileSync(arrayLine, "[1,2]\n", "utf8");
      expect(coAgentSessionFileIssue(arrayLine, dir)).toMatch(/JSON object/);
      const subdir = path.join(dir, "subdir.jsonl");
      mkdirSync(subdir);
      expect(coAgentSessionFileIssue(subdir, dir)).toMatch(/regular file/);
      expect(coAgentSessionFileIssue(path.join(ROOT, "elsewhere.jsonl"), dir)).toMatch(
        /outside session dir/,
      );
      expect(coAgentSessionFileIssue("relative.jsonl", dir)).toMatch(/invalid session file path/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
