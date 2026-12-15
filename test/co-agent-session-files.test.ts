import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CO_AGENT_DIAGNOSTIC_MAX_BYTES,
  boundedCoAgentText,
  coAgentSessionFileAvailable,
  ensureCoAgentPrivateDir,
  purgeCoAgentCaptureSpool,
  sanitizeCoAgentText,
  sessionFileContainmentError,
} from "../src/state/co-agent-files.js";
import { coAgentAttemptList, coAgentSessionResumeCommand } from "../src/state/co-agent.js";
import { renderCoAgentAttemptList } from "../src/viewer/co-agent-output.js";

const tempDirs: string[] = [];
const POSIX = process.platform !== "win32";

function tempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), `piw-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeSession(dir: string, name = "session.jsonl"): string {
  const file = path.join(dir, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, '{"type":"session","id":"s1"}\n', "utf8");
  return file;
}

describe("co-agent session file availability", () => {
  it("is metadata-only and treats missing, deleted, empty, symlinked, and non-regular paths as unavailable", () => {
    const dir = tempDir("availability");
    const sessionDir = path.join(dir, "run-1");
    const valid = writeSession(sessionDir);
    expect(coAgentSessionFileAvailable(valid, sessionDir)).toBe(true);
    rmSync(valid);
    expect(coAgentSessionFileAvailable(valid, sessionDir)).toBe(false);

    const empty = path.join(sessionDir, "empty.jsonl");
    writeFileSync(empty, "", "utf8");
    expect(coAgentSessionFileAvailable(empty, sessionDir)).toBe(false);

    const notRegular = path.join(sessionDir, "folder.jsonl");
    mkdirSync(notRegular);
    expect(coAgentSessionFileAvailable(notRegular, sessionDir)).toBe(false);

    const target = writeSession(sessionDir, "target.jsonl");
    const link = path.join(sessionDir, "link.jsonl");
    symlinkSync(target, link);
    expect(coAgentSessionFileAvailable(link, sessionDir)).toBe(false);

    expect(coAgentSessionFileAvailable(null, sessionDir)).toBe(false);
    expect(coAgentSessionFileAvailable("relative.jsonl", sessionDir)).toBe(false);
    expect(coAgentSessionFileAvailable(valid, dir)).toBe(false);
    expect(coAgentSessionFileAvailable(writeSession(path.join(dir, "other")), sessionDir)).toBe(
      false,
    );
  });

  it("checks containment lexically without touching the session file", () => {
    const dir = tempDir("containment");
    const sessionDir = path.join(dir, "run-1");
    expect(sessionFileContainmentError(sessionDir, path.join(sessionDir, "file.jsonl"))).toBe(
      undefined,
    );
    expect(sessionFileContainmentError(sessionDir, sessionDir)).toMatch(/directory itself/);
    expect(sessionFileContainmentError(sessionDir, path.join(dir, "other.jsonl"))).toMatch(
      /outside session dir/,
    );
  });
});

describe("workflow-owned directories and capture spools", () => {
  it("creates and repairs private directories to 0700 and refuses symlinks", () => {
    const dir = tempDir("private-dir");
    const target = path.join(dir, "run-1");
    expect(ensureCoAgentPrivateDir(target)).toBe(path.resolve(target));
    if (POSIX) expect(lstatSync(target).mode & 0o777).toBe(0o700);

    if (POSIX) {
      chmodSync(target, 0o755);
      ensureCoAgentPrivateDir(target);
      expect(lstatSync(target).mode & 0o777).toBe(0o700);
    }

    const link = path.join(dir, "run-link");
    symlinkSync(target, link);
    expect(() => ensureCoAgentPrivateDir(link)).toThrow(/symlink/);

    const file = path.join(dir, "not-dir");
    writeFileSync(file, "x");
    expect(() => ensureCoAgentPrivateDir(file)).toThrow(/not a directory/);
  });

  it("purges only the capture spool and empty capture directory, never the Pi session file", () => {
    const dir = tempDir("purge-spool");
    const sessionDir = path.join(dir, "run-1");
    const sessionFile = writeSession(sessionDir, "pi-session.jsonl");
    const captureDir = path.join(sessionDir, "capture");
    mkdirSync(captureDir);
    const spool = path.join(captureDir, "session-1.jsonl");
    writeFileSync(spool, "{}\n", "utf8");
    expect(lstatSync(spool).isFile()).toBe(true);

    const outcome = purgeCoAgentCaptureSpool({ sessionDir, sessionId: "session-1" });

    expect(outcome).toEqual({ removedFile: true, removedDir: true });
    expect(existsSync(spool)).toBe(false);
    expect(existsSync(captureDir)).toBe(false);
    expect(existsSync(sessionFile)).toBe(true);
    expect(readFileSync(sessionFile, "utf8")).toContain('"id":"s1"');
  });

  it("leaves a non-empty capture directory and sibling files untouched", () => {
    const dir = tempDir("purge-sibling");
    const sessionDir = path.join(dir, "run-1");
    const sessionFile = writeSession(sessionDir);
    const captureDir = path.join(sessionDir, "capture");
    mkdirSync(captureDir);
    const spool = path.join(captureDir, "session-1.jsonl");
    const sibling = path.join(captureDir, "session-2.jsonl");
    writeFileSync(spool, "one\n", "utf8");
    writeFileSync(sibling, "two\n", "utf8");

    expect(purgeCoAgentCaptureSpool({ sessionDir, sessionId: "session-1" })).toEqual({
      removedFile: true,
      removedDir: false,
    });
    expect(existsSync(spool)).toBe(false);
    expect(existsSync(sibling)).toBe(true);
    expect(existsSync(sessionFile)).toBe(true);
  });

  it("refuses symlinked session, capture, and spool paths without deleting anything", () => {
    const dir = tempDir("purge-symlink");
    const realSessionDir = path.join(dir, "real");
    const sessionFile = writeSession(realSessionDir);
    const linkedSessionDir = path.join(dir, "linked");
    symlinkSync(realSessionDir, linkedSessionDir);
    expect(() =>
      purgeCoAgentCaptureSpool({ sessionDir: linkedSessionDir, sessionId: "session-1" }),
    ).toThrow(/real directory/);

    const captureDir = path.join(realSessionDir, "capture");
    mkdirSync(captureDir);
    const realCapture = path.join(dir, "real-capture");
    mkdirSync(realCapture);
    writeFileSync(path.join(realCapture, "session-1.jsonl"), "x\n");
    rmSync(captureDir, { recursive: true });
    symlinkSync(realCapture, captureDir);
    expect(() =>
      purgeCoAgentCaptureSpool({ sessionDir: realSessionDir, sessionId: "session-1" }),
    ).toThrow(/real directory/);
    expect(existsSync(path.join(realCapture, "session-1.jsonl"))).toBe(true);

    rmSync(captureDir);
    mkdirSync(captureDir);
    const spoolTarget = path.join(dir, "spool-target.jsonl");
    writeFileSync(spoolTarget, "target\n");
    symlinkSync(spoolTarget, path.join(captureDir, "session-1.jsonl"));
    expect(() =>
      purgeCoAgentCaptureSpool({ sessionDir: realSessionDir, sessionId: "session-1" }),
    ).toThrow(/regular file/);
    expect(readFileSync(spoolTarget, "utf8")).toBe("target\n");
    expect(existsSync(sessionFile)).toBe(true);
  });

  it("rejects invalid session ids and paths before filesystem access", () => {
    const dir = tempDir("purge-invalid");
    expect(() => purgeCoAgentCaptureSpool({ sessionDir: dir, sessionId: "../escape" })).toThrow(
      /session id/,
    );
    expect(() => purgeCoAgentCaptureSpool({ sessionDir: "relative", sessionId: "ok" })).toThrow(
      /absolute path/,
    );
  });
});

describe("operator output privacy and availability", () => {
  const base = {
    runId: "run-1",
    attemptId: "attempt-1",
    nodeId: "fixer",
    launchStatus: "launched" as const,
    terminalName: "co-agent-attempt-1",
    orchestratorKey: "pi-workflows-run-run-1",
    backendId: "backend-1",
    reminderCount: 0,
    updatedAt: 1_700_000_000_000,
  };

  it("prints availability, keeps the quoted resume command for a missing path, and bounds diagnostics", () => {
    const spaced = "/tmp/child sessions/it's saved.jsonl";
    expect(coAgentSessionResumeCommand(spaced)).toBe(
      "pi --session '/tmp/child sessions/it'\\''s saved.jsonl'",
    );
    const long = `bad\u0000\n${"x".repeat(CO_AGENT_DIAGNOSTIC_MAX_BYTES * 2)}`;
    const text = renderCoAgentAttemptList(
      coAgentAttemptList({
        runId: "run-1",
        runStatus: "completed",
        attempts: [
          {
            ...base,
            sessionId: "piw-co-agent-abc",
            sessionDir: "/tmp/child sessions",
            sessionFile: spaced,
            sessionFileAvailable: false,
            error: long,
          },
        ],
      }),
    );
    expect(text).toContain(`file=${spaced} status=unavailable`);
    expect(text).toContain("resume=pi --session '/tmp/child sessions/it'\\''s saved.jsonl'");
    expect(text).not.toContain("\u0000");
    const errorLine = text.split("\n").find((line) => line.trimStart().startsWith("error="));
    expect(Buffer.byteLength(errorLine ?? "", "utf8")).toBeLessThanOrEqual(
      CO_AGENT_DIAGNOSTIC_MAX_BYTES + 16,
    );
    expect(text).toContain("status=unavailable");
    // Pure state builders default availability to false when no probe result is supplied.
    expect(
      coAgentAttemptList({
        runId: "run-1",
        runStatus: "completed",
        attempts: [
          {
            ...base,
            sessionId: "piw-co-agent-abc",
            sessionDir: "/tmp/no-file",
            sessionFile: "/tmp/no-file/session.jsonl",
          },
        ],
      }).attempts[0]?.sessionFileAvailable,
    ).toBe(false);
  });

  it("sanitizes and bounds standalone diagnostics", () => {
    const bounded = boundedCoAgentText(
      `a\u0007b\n${"z".repeat(CO_AGENT_DIAGNOSTIC_MAX_BYTES * 2)}`,
    );
    expect(Buffer.byteLength(bounded, "utf8")).toBeLessThanOrEqual(CO_AGENT_DIAGNOSTIC_MAX_BYTES);
    expect(bounded).not.toContain("\u0007");
    expect(sanitizeCoAgentText("line1\nline2\u009f")).toBe("line1 line2 ");
  });
});
