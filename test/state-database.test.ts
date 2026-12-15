import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import {
  CO_AGENT_ATTEMPT_LAUNCH_STATUSES,
  CO_AGENT_ATTEMPT_REPORT_STATES,
} from "../src/state/co-agent.js";
import { StateDatabase, workflowStatePath } from "../src/state/database.js";
import { StateMutationStore, StaleResourceError } from "../src/state/mutation.js";
import {
  SESSION_EVENT_TYPES,
  SESSION_OWNER_KINDS,
  SESSION_SEGMENT_KINDS,
  STATE_APPLICATION_ID,
  STATE_SCHEMA_VERSION,
} from "../src/state/schema.js";
import { makeTempDir } from "./helpers.js";

const opened: StateDatabase[] = [];

afterEach(() => {
  for (const state of opened.splice(0)) {
    state.close();
  }
});

function open(filePath: string, mode: "read-write" | "read-only" = "read-write"): StateDatabase {
  const state = new StateDatabase({ filePath, mode, checkLegacyState: false });
  opened.push(state);
  return state;
}

describe("StateDatabase", () => {
  it("creates the one strict canonical schema with secure permissions", async () => {
    const home = await makeTempDir("state-schema");
    const filePath = workflowStatePath(home);
    const state = new StateDatabase({ homeDir: home });
    opened.push(state);

    expect(filePath).toBe(path.join(home, ".pi", "agent", "workflows", "state.sqlite"));
    expect(state.connection.pragma("application_id", { simple: true })).toBe(STATE_APPLICATION_ID);
    expect(state.connection.pragma("user_version", { simple: true })).toBe(STATE_SCHEMA_VERSION);
    expect(state.connection.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(state.connection.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(fs.statSync(filePath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.dirname(filePath)).mode & 0o777).toBe(0o700);
    expect(
      state.connection
        .prepare("SELECT count(*) AS count FROM sqlite_schema WHERE sql LIKE '% STRICT'")
        .get(),
    ).toEqual({ count: 50 });
    state.integrityCheck();
  });

  it("pins co-agent attempt vocabulary to the schema CHECK constraints", async () => {
    const state = open(path.join(await makeTempDir("state-co-agent-checks"), "state.sqlite"));
    state.connection.pragma("foreign_keys = OFF");
    const insertLaunch = state.connection.prepare(
      `INSERT INTO co_agent_attempts
         (attempt_id, run_id, node_id, terminal_name, orchestrator_key, launch_status, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const status of CO_AGENT_ATTEMPT_LAUNCH_STATUSES) {
      insertLaunch.run(`a-${status}`, `r-${status}`, "node", "terminal", "orchestrator", status, 0);
    }
    expect(() =>
      insertLaunch.run("a-bad", "r-bad", "node", "terminal", "orchestrator", "bogus", 0),
    ).toThrow(/CHECK constraint failed/);

    const insertReport = state.connection.prepare(
      `INSERT INTO co_agent_attempts
         (attempt_id, run_id, node_id, terminal_name, orchestrator_key, launch_status,
          report_id, report_state, report_payload_hash, reported_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'launching', ?, ?, ?, ?, ?)`,
    );
    for (const reportState of CO_AGENT_ATTEMPT_REPORT_STATES) {
      insertReport.run(
        `a-report-${reportState}`,
        `r-report-${reportState}`,
        "node",
        "terminal",
        "orchestrator",
        `report-${reportState}`,
        reportState,
        Buffer.alloc(32),
        0,
        0,
      );
    }
    expect(() =>
      insertReport.run(
        "a-bad-report",
        "r-bad-report",
        "node",
        "terminal",
        "orchestrator",
        "report-bad",
        "bogus",
        Buffer.alloc(32),
        0,
        0,
      ),
    ).toThrow(/CHECK constraint failed/);
  });

  it("pins persistent co-agent session rows, one active attempt per sessionKey, and shared child segments", async () => {
    const state = open(path.join(await makeTempDir("state-co-agent-persistent"), "state.sqlite"));
    state.connection.pragma("foreign_keys = OFF");

    const insertSession = state.connection.prepare(
      `INSERT INTO co_agent_sessions(
         run_id, session_key, node_id, pi_session_id, pi_session_file, session_dir,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 0, 0)`,
    );
    insertSession.run("run-session", "build", "build", "piw-co-agent-a", null, "/tmp/sessions");
    insertSession.run(
      "run-session-file",
      "review",
      "review",
      "piw-co-agent-b",
      "/tmp/sessions/file.jsonl",
      "/tmp/sessions",
    );
    for (const [sessionKey, nodeId, sessionId, sessionFile, sessionDir] of [
      ["", "node", "id", null, "/tmp/sessions"],
      ["key", "", "id", null, "/tmp/sessions"],
      ["key", "node", "", null, "/tmp/sessions"],
      ["key", "node", "id", "", "/tmp/sessions"],
      ["key", "node", "id", null, ""],
    ]) {
      expect(() =>
        insertSession.run(
          "run-bad-session",
          sessionKey,
          nodeId,
          sessionId,
          sessionFile,
          sessionDir,
        ),
      ).toThrow(/CHECK constraint failed/);
    }

    const insertAttempt = state.connection.prepare(
      `INSERT INTO co_agent_attempts(
         attempt_id, run_id, node_id, session_key, terminal_name, orchestrator_key,
         launch_status, updated_at
       ) VALUES (?, ?, 'node', ?, 'terminal', 'orchestrator', ?, 0)`,
    );
    insertAttempt.run("attempt-active-1", "run-active", "build", "launched");
    expect(() => insertAttempt.run("attempt-active-2", "run-active", "build", "ambiguous")).toThrow(
      /UNIQUE constraint failed/,
    );
    // A closed successor and a different run are allowed.
    insertAttempt.run("attempt-closed", "run-active", "build", "closed");
    insertAttempt.run("attempt-other-run", "run-other-active", "build", "launched");
    // Non-persistent rows keep the nullable key and are not limited by it.
    insertAttempt.run("attempt-legacy-1", "run-legacy", null, "launched");
    insertAttempt.run("attempt-legacy-2", "run-legacy", null, "launched");

    const insertSegment = state.connection.prepare(
      `INSERT INTO session_segments(
         segment_id, run_id, kind, node_id, attempt_id, capture_key,
         session_id, resource_id, status, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'recording', 0)`,
    );
    insertSegment.run(
      "segment-shared",
      "run-shared",
      "child",
      "node",
      null,
      "child-session:build",
      "session",
      "resource-shared",
    );
    for (const [attemptId, captureKey] of [
      ["attempt", "child-session:build"],
      [null, "child:attempt"],
      ["attempt", "origin:tenure"],
    ] as const) {
      expect(() =>
        insertSegment.run(
          `segment-bad-${attemptId ?? "null"}-${captureKey}`,
          "run-bad-segment",
          "child",
          "node",
          attemptId,
          captureKey,
          "session",
          `resource-bad-${attemptId ?? "null"}-${captureKey}`,
        ),
      ).toThrow(/CHECK constraint failed/);
    }
  });

  it("pins the co-agent attempt session identity columns", async () => {
    const state = open(path.join(await makeTempDir("state-co-agent-session"), "state.sqlite"));
    state.connection.pragma("foreign_keys = OFF");
    const insert = state.connection.prepare(
      `INSERT INTO co_agent_attempts
         (attempt_id, run_id, node_id, terminal_name, orchestrator_key, launch_status,
          session_id, session_dir, session_file, updated_at)
       VALUES (?, ?, ?, 'terminal', 'orchestrator', 'launching', ?, ?, ?, 0)`,
    );
    // Identity is all-or-nothing per attempt: id and directory travel together.
    insert.run("a-session", "r-session", "node", "piw-co-agent-a", "/tmp/sessions", null);
    insert.run(
      "a-session-file",
      "r-session-file",
      "node",
      "piw-co-agent-b",
      "/tmp/sessions",
      "/tmp/sessions/file.jsonl",
    );
    for (const [sessionId, sessionDir, sessionFile] of [
      [null, "/tmp/sessions", null],
      [null, null, "/tmp/sessions/file.jsonl"],
      ["piw-co-agent-c", null, null],
    ]) {
      expect(() =>
        insert.run("a-bad-session", "r-bad-session", "node", sessionId, sessionDir, sessionFile),
      ).toThrow(/CHECK constraint failed/);
    }
  });

  it("pins session segment and owner vocabularies to the schema CHECK constraints", async () => {
    const state = open(path.join(await makeTempDir("state-session-checks"), "state.sqlite"));
    state.connection.pragma("foreign_keys = OFF");
    const insertSegment = state.connection.prepare(
      `INSERT INTO session_segments(
         segment_id, run_id, kind, node_id, attempt_id, capture_key,
         session_id, resource_id, status, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'recording', 0)`,
    );
    for (const kind of SESSION_SEGMENT_KINDS) {
      const child = kind === "child";
      insertSegment.run(
        `segment-${kind}`,
        `run-${kind}`,
        kind,
        child ? "node" : null,
        child ? "attempt" : null,
        kind === "origin" ? null : kind === "postWorkflow" ? "postWorkflow" : "child:attempt",
        "session",
        `resource-${kind}`,
      );
    }
    expect(() =>
      insertSegment.run(
        "segment-bad",
        "run-bad",
        "bogus",
        null,
        null,
        "bogus",
        "session",
        "resource-bad",
      ),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      insertSegment.run(
        "segment-child-missing",
        "run-child-missing",
        "child",
        null,
        "attempt",
        "child:attempt",
        "session",
        "resource-child-missing",
      ),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      insertSegment.run(
        "segment-origin-child",
        "run-origin-child",
        "origin",
        "node",
        "attempt",
        "origin:tenure",
        "session",
        "resource-origin-child",
      ),
    ).toThrow(/CHECK constraint failed/);

    const insertEntry = state.connection.prepare(
      `INSERT INTO session_entries(
         segment_id, run_id, entry_seq, run_seq, entry_id, entry_hash,
         owner_kind, owner_node_id, owner_attempt_id, recorded_at
       ) VALUES ('segment-origin', 'run-origin', ?, ?, ?, ?, ?, ?, ?, 0)`,
    );
    for (const [index, ownerKind] of SESSION_OWNER_KINDS.entries()) {
      const step = ownerKind === "step";
      insertEntry.run(
        index + 1,
        index + 1,
        `entry-${ownerKind}`,
        Buffer.alloc(32),
        ownerKind,
        step ? "node" : null,
        step ? "attempt" : null,
      );
    }
    expect(() =>
      insertEntry.run(10, 10, "entry-bad", Buffer.alloc(32), "bogus", null, null),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      insertEntry.run(11, 11, "entry-step-bad", Buffer.alloc(32), "step", null, null),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      insertEntry.run(12, 12, "entry-owner-bad", Buffer.alloc(32), "operator", "node", "attempt"),
    ).toThrow(/CHECK constraint failed/);

    const insertEvent = state.connection.prepare(
      `INSERT INTO session_events(
         segment_id, run_id, event_seq, run_seq, event_type,
         owner_kind, owner_node_id, owner_attempt_id, payload_hash, recorded_at
       ) VALUES ('segment-origin', 'run-origin', ?, ?, ?, ?, ?, ?, ?, 0)`,
    );
    for (const [index, ownerKind] of SESSION_OWNER_KINDS.entries()) {
      const step = ownerKind === "step";
      insertEvent.run(
        index + 1,
        index + 1,
        "turn_started",
        ownerKind,
        step ? "node" : null,
        step ? "attempt" : null,
        Buffer.alloc(32),
      );
    }
    expect(() =>
      insertEvent.run(10, 10, "turn_started", "bogus", null, null, Buffer.alloc(32)),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      insertEvent.run(11, 11, "turn_started", "step", null, null, Buffer.alloc(32)),
    ).toThrow(/CHECK constraint failed/);
    expect(() =>
      insertEvent.run(12, 12, "turn_started", "postWorkflow", "node", "attempt", Buffer.alloc(32)),
    ).toThrow(/CHECK constraint failed/);
    for (const [index, eventType] of SESSION_EVENT_TYPES.entries()) {
      insertEvent.run(20 + index, 20 + index, eventType, "operator", null, null, Buffer.alloc(32));
    }
    expect(() =>
      insertEvent.run(50, 50, "bogus", "operator", null, null, Buffer.alloc(32)),
    ).toThrow(/CHECK constraint failed/);
  });

  it("stores canonical JSON and text by content hash", async () => {
    const state = open(path.join(await makeTempDir("state-blobs"), "state.sqlite"));
    const first = state.putJson({ z: 1, a: [true, "x"] });
    const second = state.putJson({ a: [true, "x"], z: 1 });
    const text = state.putText("large text");

    expect(second.equals(first)).toBe(true);
    expect(state.readJson(first)).toEqual({ a: [true, "x"], z: 1 });
    expect(state.readBlob(text)?.content.toString("utf8")).toBe("large text");
    const missing = Buffer.alloc(32);
    expect(state.readBlob(missing)).toBeUndefined();
    expect(() => state.readJson(missing)).toThrow(/missing/);
    expect(() => state.readJson(text)).toThrow(/wrong media type/);
    expect(state.connection.prepare("SELECT count(*) AS count FROM blobs").get()).toEqual({
      count: 2,
    });
  });

  it("keeps nested database work in the outer transaction", async () => {
    const state = open(path.join(await makeTempDir("state-nested-transaction"), "state.sqlite"));
    const hash = state.transaction(() => {
      expect(state.connection.inTransaction).toBe(true);
      return state.transaction(() => state.putText("nested"));
    });

    expect(state.readBlob(hash)?.content.toString("utf8")).toBe("nested");
    expect(state.connection.inTransaction).toBe(false);
  });

  it("rejects incompatible or changed schemas", async () => {
    const filePath = path.join(await makeTempDir("state-incompatible"), "state.sqlite");
    const state = open(filePath);
    state.close();
    opened.pop();

    const raw = new Database(filePath);
    raw.exec("CREATE TABLE unexpected(value TEXT) STRICT");
    raw.pragma("journal_mode = DELETE");
    raw.close();

    const before = fs.readFileSync(filePath);

    expect(() => open(filePath)).toThrow(/state is incompatible/i);
    expect(fs.readFileSync(filePath)).toEqual(before);
    expect(fs.existsSync(`${filePath}-wal`)).toBe(false);
    expect(fs.existsSync(`${filePath}-shm`)).toBe(false);
  });

  it("uses query-only connections for readers", async () => {
    const filePath = path.join(await makeTempDir("state-reader"), "state.sqlite");
    const writer = open(filePath);
    writer.close();
    opened.pop();
    const reader = open(filePath, "read-only");

    expect(reader.connection.pragma("query_only", { simple: true })).toBe(1);
    expect(() => reader.connection.exec("DELETE FROM blobs")).toThrow();
    expect(() => reader.putText("no")).toThrow(/read-only/);
  });

  it("rejects missing or uninitialized read-only state without changing it", async () => {
    const directory = await makeTempDir("state-empty-reader");
    const missingPath = path.join(directory, "missing.sqlite");
    expect(() => open(missingPath, "read-only")).toThrow(/does not exist/);
    expect(fs.existsSync(missingPath)).toBe(false);

    const emptyPath = path.join(directory, "empty.sqlite");
    new Database(emptyPath).close();
    const before = fs.readFileSync(emptyPath);
    expect(() => open(emptyPath, "read-only")).toThrow(/Back up and move state\.sqlite/);
    expect(fs.readFileSync(emptyPath)).toEqual(before);
  });

  it("creates and verifies a transaction-safe backup", async () => {
    const dir = await makeTempDir("state-backup");
    const source = open(path.join(dir, "state.sqlite"));
    source.putJson({ saved: true });
    const destination = path.join(dir, "backups", "copy.sqlite");
    await source.backup(destination);
    const copy = open(destination, "read-only");
    copy.integrityCheck();
    expect(copy.connection.prepare("SELECT count(*) AS count FROM blobs").get()).toEqual({
      count: 1,
    });
    await expect(source.backup(source.filePath)).rejects.toThrow(/must differ/);
  });

  it("rejects wrong SQLite identities or schema metadata", async () => {
    const corruptions: Array<(database: Database.Database) => void> = [
      (database) => {
        database.pragma("application_id = 1");
      },
      (database) => {
        database.pragma(`user_version = ${STATE_SCHEMA_VERSION + 1}`);
      },
      (database) => {
        database
          .prepare("UPDATE schema_meta SET schema_digest = ? WHERE id = 1")
          .run(Buffer.alloc(32, 0xff));
      },
      (database) => {
        database.prepare("UPDATE schema_meta SET app_version = 'wrong' WHERE id = 1").run();
      },
      (database) => {
        database.prepare("DELETE FROM schema_meta WHERE id = 1").run();
      },
    ];

    const directory = await makeTempDir("state-identity");
    for (const [index, corrupt] of corruptions.entries()) {
      const filePath = path.join(directory, `state-${String(index)}.sqlite`);
      const state = open(filePath);
      state.close();
      opened.pop();
      const raw = new Database(filePath);
      corrupt(raw);
      raw.close();
      expect(() => open(filePath)).toThrow(/incompatible/);
    }
  });

  it("isolates current state from a frozen prior-path writer", async () => {
    const home = await makeTempDir("state-prior-writer");
    const state = new StateDatabase({ homeDir: home });
    opened.push(state);
    state.putJson({ current: true });
    const priorPath = path.join(home, ".pi", "agent", "workflows", "runs", "old-run");
    fs.mkdirSync(priorPath, { recursive: true });
    fs.writeFileSync(path.join(priorPath, "state.json"), "{}\n", { mode: 0o600 });
    expect(state.connection.prepare("SELECT count(*) AS count FROM blobs").get()).toEqual({
      count: 1,
    });
    expect(fs.existsSync(path.join(priorPath, "state.json"))).toBe(true);
  });

  it("fails closed when old live stores exist", async () => {
    const home = await makeTempDir("state-old");
    fs.mkdirSync(path.join(home, ".pi", "agent", "workflows", "runs"), { recursive: true });
    expect(() => new StateDatabase({ homeDir: home })).toThrow(/Back up and move state\.sqlite/);
  });
});

describe("StateMutationStore", () => {
  it("fences stale owners with generation and revision checks", async () => {
    const state = open(path.join(await makeTempDir("state-mutation"), "state.sqlite"));
    const mutations = new StateMutationStore(state);
    const resourceId = mutations.ensureResource("run", "run-1", 100);
    const first = mutations.claim({
      resourceId,
      ownerType: "session",
      ownerId: "session-a",
      expectedRevision: 0,
      leaseMs: 10,
      now: 100,
    });
    expect(first?.generation).toBe(1);
    if (first === undefined) throw new Error("claim missing");

    const second = mutations.claim({
      resourceId,
      ownerType: "server",
      ownerId: "server-b",
      expectedRevision: 1,
      leaseMs: 100,
      now: 111,
    });
    expect(second?.generation).toBe(2);
    if (second === undefined) throw new Error("second claim missing");

    expect(() =>
      mutations.mutate(
        {
          resourceId,
          operation: "run.update",
          actor: { type: "session", id: "session-a" },
          expectedRevision: 2,
          lease: first,
        },
        "run.updated",
        () => undefined,
        { now: 112 },
      ),
    ).toThrow(StaleResourceError);

    const accepted = mutations.mutate(
      {
        resourceId,
        operation: "run.update",
        actor: { type: "server", id: "server-b" },
        expectedRevision: 2,
        lease: second,
      },
      "run.updated",
      () => "ok",
      { payload: { status: "running" }, now: 112 },
    );
    expect(accepted).toMatchObject({ value: "ok", revision: 3 });
    expect(state.connection.prepare("SELECT count(*) AS count FROM events").get()).toEqual({
      count: 3,
    });
  });

  it("renews and releases only the current lease", async () => {
    const state = open(path.join(await makeTempDir("state-lease"), "state.sqlite"));
    const mutations = new StateMutationStore(state);
    const resourceId = mutations.ensureResource("run", "lease-run", 100);
    const claim = mutations.claim({
      resourceId,
      ownerType: "server",
      ownerId: "server-a",
      expectedRevision: 0,
      leaseMs: 100,
      now: 100,
    });
    if (claim === undefined) throw new Error("claim missing");
    expect(
      mutations.claim({
        resourceId,
        ownerType: "server",
        ownerId: "server-b",
        expectedRevision: 1,
        leaseMs: 100,
        now: 101,
      }),
    ).toBeUndefined();
    const renewed = mutations.renew(claim, 1, 200, 110);
    expect(renewed.expiresAt).toBe(310);
    expect(mutations.release(renewed, 2, 120)).toBe(3);
    expect(() => mutations.release(renewed, 3, 121)).toThrow(StaleResourceError);
  });

  it("rejects revision and lease mismatches before mutation", async () => {
    const state = open(path.join(await makeTempDir("state-permit"), "state.sqlite"));
    const mutations = new StateMutationStore(state);
    const first = mutations.ensureResource("run", "first");
    const second = mutations.ensureResource("run", "second");
    const claim = mutations.claim({
      resourceId: first,
      ownerType: "session",
      ownerId: "session-a",
      expectedRevision: 0,
      leaseMs: 1_000,
    });
    if (claim === undefined) throw new Error("claim missing");
    expect(() =>
      mutations.mutate(
        {
          resourceId: second,
          operation: "run.update",
          actor: { type: "session", id: "session-a" },
          expectedRevision: 0,
          lease: claim,
        },
        "run.updated",
        () => undefined,
      ),
    ).toThrow(/does not belong/);
    expect(() =>
      mutations.mutate(
        {
          resourceId: first,
          operation: "run.update",
          actor: { type: "session", id: "session-a" },
          expectedRevision: 99,
          lease: claim,
        },
        "run.updated",
        () => undefined,
      ),
    ).toThrow(StaleResourceError);
  });

  it("rejects invalid lease durations and stale renewals", async () => {
    const state = open(path.join(await makeTempDir("state-invalid-lease"), "state.sqlite"));
    const mutations = new StateMutationStore(state);
    const resourceId = mutations.ensureResource("run", "invalid-lease");
    expect(() =>
      mutations.claim({
        resourceId,
        ownerType: "system",
        ownerId: "system",
        expectedRevision: 0,
        leaseMs: 0,
      }),
    ).toThrow(/positive integer/);
    const claim = mutations.claim({
      resourceId,
      ownerType: "system",
      ownerId: "system",
      expectedRevision: 0,
      leaseMs: 60_000,
    });
    if (claim === undefined) throw new Error("claim missing");
    expect(() => mutations.renew(claim, 99, 60_000)).toThrow(StaleResourceError);
    expect(() => mutations.renew({ ...claim, token: "wrong" }, 1, 60_000)).toThrow(
      StaleResourceError,
    );
    expect(() => mutations.release(claim, 99)).toThrow(StaleResourceError);
  });

  it("uses current time defaults for claims and release", async () => {
    const state = open(path.join(await makeTempDir("state-default-time"), "state.sqlite"));
    const mutations = new StateMutationStore(state);
    const resourceId = mutations.ensureResource("run", "default-time");
    const claim = mutations.claim({
      resourceId,
      ownerType: "system",
      ownerId: "system",
      expectedRevision: 0,
      leaseMs: 60_000,
    });
    if (claim === undefined) throw new Error("claim missing");
    expect(mutations.release(claim, 1)).toBe(2);
  });

  it("accepts an unleased system mutation without payload", async () => {
    const state = open(path.join(await makeTempDir("state-system-mutation"), "state.sqlite"));
    const mutations = new StateMutationStore(state);
    const resourceId = mutations.ensureResource("run", "system-mutation");
    const result = mutations.mutate(
      {
        resourceId,
        operation: "run.observe",
        actor: { type: "system" },
        expectedRevision: 0,
      },
      "run.observed",
      () => "accepted",
    );
    expect(result).toMatchObject({ value: "accepted", revision: 1 });
    expect(() =>
      mutations.claim({
        resourceId,
        ownerType: "system",
        ownerId: "system",
        expectedRevision: 99,
        leaseMs: 60_000,
      }),
    ).toThrow(StaleResourceError);
    expect(() =>
      mutations.mutate(
        {
          resourceId: "missing",
          operation: "run.observe",
          actor: { type: "system" },
          expectedRevision: 0,
        },
        "run.observed",
        () => undefined,
      ),
    ).toThrow(/Unknown resource/);
  });

  it("rolls back the domain write, revision, and event together", async () => {
    const state = open(path.join(await makeTempDir("state-rollback"), "state.sqlite"));
    const mutations = new StateMutationStore(state);
    const resourceId = mutations.ensureResource("run", "run-2");

    expect(() =>
      mutations.mutate(
        {
          resourceId,
          operation: "run.update",
          actor: { type: "system" },
          expectedRevision: 0,
        },
        "run.updated",
        ({ database }) => {
          database.putText("rolled back");
          throw new Error("failure point");
        },
      ),
    ).toThrow("failure point");

    expect(state.connection.prepare("SELECT revision FROM resources").get()).toEqual({
      revision: 0,
    });
    expect(state.connection.prepare("SELECT count(*) AS count FROM events").get()).toEqual({
      count: 0,
    });
    expect(state.connection.prepare("SELECT count(*) AS count FROM blobs").get()).toEqual({
      count: 0,
    });
  });
});
