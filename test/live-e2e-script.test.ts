import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  assertPackageIsolation,
  assertSafeTempRoot,
  configureModelBudget,
  hasWorkflowUiState,
  isExpectedWorkflowAbort,
  parseArgs,
  preflightModel,
  raceWithTimeout,
  RpcSession,
  runProcess,
  STAGE_TIMEOUTS,
  stopChildren,
  verifyExpectedModelAbort,
  waitFor,
  withTemporaryRoot,
} from "../scripts/live-e2e.mjs";

describe("installed live E2E script", () => {
  it("keeps provider and model as separate exact values", () => {
    expect(parseArgs(["--provider", "openai-codex", "--model", "gpt-5.6-luna"])).toMatchObject({
      model: "gpt-5.6-luna",
      provider: "openai-codex",
      runtimeOnly: false,
    });
    expect(parseArgs([])).toMatchObject({ runtimeOnly: true });
    expect(() => parseArgs(["--provider", "openai"])).toThrow(
      "requires both --provider and --model",
    );
  });

  it("bounds only the exact model in an isolated nonsecret configuration", async () => {
    const options = parseArgs([
      "--provider",
      "openrouter",
      "--model",
      "deepseek/deepseek-v4-flash",
      "--max-output-tokens",
      "4096",
    ]);
    expect(options.maxOutputTokens).toBe(4096);
    for (const tokens of ["0", "-1", "1.5", "no", "9007199254740992"]) {
      expect(() => parseArgs(["--max-output-tokens", tokens])).toThrow("positive safe integer");
    }
    expect(() => parseArgs(["--max-output-tokens", "4096"])).toThrow("isolated generated profile");
    expect(() =>
      parseArgs([
        "--provider",
        "openrouter",
        "--model",
        "deepseek/deepseek-v4-flash",
        "--profile",
        "/existing",
        "--max-output-tokens",
        "4096",
      ]),
    ).toThrow("isolated generated profile");
    await withTemporaryRoot(async (root) => {
      await configureModelBudget(root, options);
      const expected = {
        providers: {
          openrouter: { modelOverrides: { "deepseek/deepseek-v4-flash": { maxTokens: 4096 } } },
        },
      };
      expect(JSON.parse(await fs.readFile(path.join(root, "models.json"), "utf8"))).toEqual(
        expected,
      );
      expect(await fs.readdir(root)).toEqual(["models.json"]);
      await expect(configureModelBudget(root, options)).rejects.toMatchObject({ code: "EEXIST" });
    });
  });

  it("fails immediately on a provider error rather than waiting for a pending workflow", async () => {
    const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rpc = new RpcSession(child, { root: "/tmp/pi-workflows-live-e2e-provider-error" });
    try {
      rpc.events.push({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "error",
          errorMessage: "402: output allowance exceeds credit",
        },
      });
      await expect(rpc.assertHealthy()).rejects.toThrow("402: output allowance exceeds credit");
    } finally {
      await rpc.stop();
    }
  });

  it("matches expected aborts only to the exact saved work attempt and durable timeout", () => {
    const event = {
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: "This operation was aborted",
        timestamp: 1,
      },
    };
    const input = {
      type: "custom_message",
      customType: "pi-workflows-step",
      details: { contract: { runId: "run", nodeId: "work", attemptId: "attempt" } },
    };
    const response = { type: "message", message: event.message };
    const entries = [input, response];
    const state = {
      runId: "run",
      steps: [{ nodeId: "work", attemptId: "attempt", outcome: "timed_out" }],
    };
    expect(isExpectedWorkflowAbort(event, entries, state, "run")).toBe(true);
    for (const outcome of ["pending", "ok", "failed"]) {
      expect(
        isExpectedWorkflowAbort(
          event,
          entries,
          { ...state, steps: [{ ...state.steps[0], outcome }] },
          "run",
        ),
      ).toBe(false);
    }
    expect(isExpectedWorkflowAbort(event, entries, state, "other-run")).toBe(false);
    expect(isExpectedWorkflowAbort(event, entries, { ...state, runId: "other-run" }, "run")).toBe(
      false,
    );
    expect(
      isExpectedWorkflowAbort(
        event,
        entries,
        { ...state, steps: [{ ...state.steps[0], attemptId: "other" }] },
        "run",
      ),
    ).toBe(false);
    expect(isExpectedWorkflowAbort(event, [input], state, "run")).toBe(false);
    expect(
      isExpectedWorkflowAbort(
        event,
        [input, { type: "message", message: { role: "user", content: "ordinary chat" } }, response],
        state,
        "run",
      ),
    ).toBe(false);
    expect(
      isExpectedWorkflowAbort(
        event,
        [
          { ...input, details: { contract: { ...input.details.contract, nodeId: "recover" } } },
          response,
        ],
        state,
        "run",
      ),
    ).toBe(false);
    expect(
      isExpectedWorkflowAbort(
        { ...event, message: { ...event.message, errorMessage: "402: no credit" } },
        entries,
        state,
        "run",
      ),
    ).toBe(false);
    expect(isExpectedWorkflowAbort(event, null, state, "run")).toBe(false);
    expect(isExpectedWorkflowAbort(event, entries, null, "run")).toBe(false);
  });

  it("accepts a verified intentional abort without masking a later provider failure", async () => {
    const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rpc = new RpcSession(child, { root: "/tmp/pi-workflows-live-e2e-expected-abort" });
    const expected = {
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: "This operation was aborted",
      },
    };
    let checks = 0;
    rpc.expectedModelAbort = async (event) => {
      checks++;
      return event === expected;
    };
    try {
      rpc.events.push(expected);
      await rpc.assertHealthy();
      await rpc.assertHealthy();
      expect(checks).toBe(1);
      rpc.events.push({
        type: "message_end",
        message: { role: "assistant", stopReason: "error", errorMessage: "402: no credit" },
      });
      await expect(rpc.assertHealthy()).rejects.toThrow("402: no credit");
    } finally {
      await rpc.stop();
    }
  });

  it("accepts base Pi built-in extensions but no other foreign resource", async () => {
    const candidate = path.join(os.tmpdir(), "live-e2e-candidate");
    const own = ["workflow", "resource-manager", "piw"].map((name) => ({
      name,
      source: "extension",
      sourceInfo: { path: path.join(candidate, "src", "extension", "index.ts") },
    }));
    const builtin = {
      name: "llama",
      source: "extension",
      sourceInfo: { path: "builtin:llama.cpp", source: "builtin" },
    };
    const rpc = (commands: unknown[]) => ({ request: async () => ({ commands }) });
    await expect(
      assertPackageIsolation(rpc([...own, builtin]), candidate),
    ).resolves.toBeUndefined();
    await expect(
      assertPackageIsolation(
        rpc([
          ...own,
          { name: "user", source: "extension", sourceInfo: { path: "/home/user/ext.ts" } },
        ]),
        candidate,
      ),
    ).rejects.toThrow("Base Pi loaded unrelated resources");
    await expect(
      assertPackageIsolation(rpc([...own, { name: "skill:x", source: "skill" }]), candidate),
    ).rejects.toThrow("Base Pi loaded unrelated resources");
  });

  it("refuses cleanup outside one direct guarded temporary root", () => {
    expect(() => assertSafeTempRoot("/", "/tmp")).toThrow("Refusing unsafe");
    expect(() => assertSafeTempRoot(os.homedir(), "/tmp")).toThrow("Refusing unsafe");
    expect(() => assertSafeTempRoot("/tmp/parent/pi-workflows-live-e2e-child", "/tmp")).toThrow(
      "Refusing unsafe",
    );
    expect(assertSafeTempRoot("/tmp/pi-workflows-live-e2e-example", "/tmp")).toBe(
      "/tmp/pi-workflows-live-e2e-example",
    );
  });

  it("reports an unexpected Pi RPC exit immediately", async () => {
    const child = spawn(process.execPath, ["-e", "process.exit(7)"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rpc = new RpcSession(child, {
      root: "/tmp/pi-workflows-live-e2e-rpc-exit",
    });
    await once(child, "close");

    await expect(rpc.assertHealthy()).rejects.toThrow("Pi RPC exited with code 7");
  });

  it("cleans the guarded root when the operation fails", async () => {
    let root = "";
    await expect(
      withTemporaryRoot(async (temporaryRoot) => {
        root = temporaryRoot;
        await fs.writeFile(path.join(temporaryRoot, "proof.txt"), "temporary\n");
        throw new Error("injected failure");
      }),
    ).rejects.toThrow("injected failure");
    await expect(fs.access(root)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("names the stalled wait stage, timeout, observation and diagnostic", async () => {
    const rpc = {
      assertHealthy: async () => {},
      diagnostic: () => "Pi stderr tail:\nwaitfor-diag-marker",
    };
    await expect(
      waitFor("a stalled condition", () => false, {
        timeoutMs: 80,
        intervalMs: 10,
        rpc,
        stage: "unit: stuck check",
        observe: () => ({ progress: 3 }),
      }),
    ).rejects.toThrow(
      /stage "unit: stuck check" timed out after 80 ms waiting for a stalled condition[\s\S]*last observation: \{"progress":3\}[\s\S]*waitfor-diag-marker/,
    );
  });

  it("bounds never-settling check and health promises by the wait deadline", async () => {
    const hangingHealth = {
      assertHealthy: () => new Promise(() => {}),
      diagnostic: () => "hanging-health-diagnostic",
    };
    const started = Date.now();
    await expect(
      waitFor("Pi health", () => true, {
        timeoutMs: 60,
        rpc: hangingHealth,
        stage: "unit: hanging health",
      }),
    ).rejects.toThrow(
      /stage "unit: hanging health" timed out after 60 ms waiting for Pi health[\s\S]*hanging-health-diagnostic/,
    );
    expect(Date.now() - started).toBeLessThan(5_000);

    const healthyRpc = {
      assertHealthy: async () => {},
      diagnostic: () => "hanging-check-diagnostic",
    };
    await expect(
      waitFor("a check that never settles", () => new Promise(() => {}), {
        timeoutMs: 60,
        rpc: healthyRpc,
        stage: "unit: hanging check",
      }),
    ).rejects.toThrow(
      /stage "unit: hanging check" timed out after 60 ms waiting for a check that never settles[\s\S]*hanging-check-diagnostic/,
    );
  });

  it("clears waitFor and raceWithTimeout timers after resolution and rejection", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const resolved = waitFor(
        "an eventual condition",
        () => {
          calls += 1;
          return calls >= 2;
        },
        { timeoutMs: 1_000, intervalMs: 100, stage: "unit: fake timer success" },
      );
      await vi.advanceTimersByTimeAsync(100);
      await expect(resolved).resolves.toBe(true);
      expect(vi.getTimerCount()).toBe(0);

      const rejected = waitFor("a timeout", () => false, {
        timeoutMs: 250,
        intervalMs: 100,
        stage: "unit: fake timer timeout",
      }).then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(300);
      const timeoutError = await rejected;
      expect(timeoutError).toBeInstanceOf(Error);
      expect((timeoutError as Error).message).toMatch(
        /stage "unit: fake timer timeout" timed out after 250 ms/,
      );
      expect(vi.getTimerCount()).toBe(0);

      const raced = raceWithTimeout(
        new Promise(() => {}),
        50,
        () => new Error("race-timeout"),
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(60);
      expect((await raced) as Error).toMatchObject({ message: "race-timeout" });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds a hanging child process, names its stage, and clears children", async () => {
    await withTemporaryRoot(async (root) => {
      const pidFile = path.join(root, "pid.txt");
      const script = `
        const fs = require("node:fs");
        process.on("SIGTERM", () => {});
        fs.writeFileSync(process.env.LIVE_E2E_PID_FILE, String(process.pid));
        process.stdout.write("stub-out-tail\\n");
        process.stderr.write("stub-err-tail\\n");
        setInterval(() => {}, 1000);
      `;
      const children = new Set<ChildProcessWithoutNullStreams>();
      let pid: number | undefined;
      try {
        await expect(
          runProcess(process.execPath, ["-e", script], {
            children,
            cwd: root,
            env: { ...process.env, LIVE_E2E_PID_FILE: pidFile },
            timeoutMs: 150,
            killGraceMs: 50,
            stage: "unit: hanging process",
          }),
        ).rejects.toThrow(
          /stage "unit: hanging process" timed out after 150 ms[\s\S]*stub-out-tail[\s\S]*stub-err-tail/,
        );
        expect(children.size).toBe(0);
        const killedPid = Number(await fs.readFile(pidFile, "utf8"));
        pid = killedPid;
        expect(Number.isSafeInteger(killedPid)).toBe(true);
        expect(() => process.kill(killedPid, 0)).toThrow();
      } finally {
        if (pid !== undefined) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // The test already proved the child is gone.
          }
        }
      }
    });
  });

  it("bounds close after runProcess timeout when a descendant holds the pipes", async () => {
    await withTemporaryRoot(async (root) => {
      const parentPidFile = path.join(root, "parent-pid.txt");
      const grandchildPidFile = path.join(root, "grandchild-pid.txt");
      const script = `
        const { spawn } = require("node:child_process");
        const fs = require("node:fs");
        process.on("SIGTERM", () => {});
        fs.writeFileSync(process.env.LIVE_E2E_PARENT_PID_FILE, String(process.pid));
        const grandchild = spawn(process.execPath, [
          "-e",
          "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);",
        ], { stdio: ["ignore", "inherit", "inherit"] });
        fs.writeFileSync(process.env.LIVE_E2E_GRANDCHILD_PID_FILE, String(grandchild.pid));
        process.stdout.write("descendant-pipe-tail\\n");
        setInterval(() => {}, 1000);
      `;
      const children = new Set<ChildProcessWithoutNullStreams>();
      const pids: number[] = [];
      try {
        const started = Date.now();
        await expect(
          runProcess(process.execPath, ["-e", script], {
            children,
            closeGraceMs: 100,
            cwd: root,
            env: {
              ...process.env,
              LIVE_E2E_GRANDCHILD_PID_FILE: grandchildPidFile,
              LIVE_E2E_PARENT_PID_FILE: parentPidFile,
            },
            killGraceMs: 50,
            timeoutMs: 150,
            stage: "unit: descendant pipe process",
          }),
        ).rejects.toThrow(
          /stage "unit: descendant pipe process" timed out after 150 ms[\s\S]*descendant-pipe-tail/,
        );
        expect(Date.now() - started).toBeLessThan(5_000);
        expect(children.size).toBe(0);
        const parentPid = Number(await fs.readFile(parentPidFile, "utf8"));
        const grandchildPid = Number(await fs.readFile(grandchildPidFile, "utf8"));
        pids.push(parentPid, grandchildPid);
        expect(() => process.kill(parentPid, 0)).toThrow();
      } finally {
        const cleanupPids = new Set(pids);
        for (const file of [parentPidFile, grandchildPidFile]) {
          try {
            cleanupPids.add(Number(await fs.readFile(file, "utf8")));
          } catch {
            // The stub did not get far enough to record its PID.
          }
        }
        for (const pid of cleanupPids) {
          if (!Number.isSafeInteger(pid)) continue;
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already stopped.
          }
        }
      }
    });
  });

  it("preserves a stalled expected-model-abort stage timeout", async () => {
    const event = {
      type: "message_end",
      message: {
        role: "assistant",
        stopReason: "error",
        errorMessage: "This operation was aborted",
        timestamp: 1,
      },
    };
    const input = {
      type: "custom_message",
      customType: "pi-workflows-step",
      details: { contract: { runId: "run", nodeId: "work", attemptId: "attempt" } },
    };
    const response = { type: "message", message: event.message };
    const rpc = {
      diagnostic: () => "abort-timeout-diagnostic",
      request: async (type: string) => {
        if (type === "get_entries") return { entries: [input, response] };
        throw new Error(`unexpected RPC ${type}`);
      },
    };
    const client = { getRun: () => new Promise<unknown>(() => {}) };
    const started = Date.now();
    await expect(
      verifyExpectedModelAbort(rpc, client, event, "run", { abortRecoveryMs: 80 }),
    ).rejects.toThrow(
      /stage "model abort: durable timeout" timed out after 80 ms[\s\S]*abort-timeout-diagnostic/,
    );
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("bounds the installed candidate command check by its stage timeout", async () => {
    const rpc = {
      diagnostic: () => "commands-timeout-diagnostic",
      request: () => new Promise<unknown>(() => {}),
    };
    await expect(
      assertPackageIsolation(rpc, path.join(os.tmpdir(), "unused-candidate"), {
        preflightRpcMs: 80,
      }),
    ).rejects.toThrow(
      /stage "startup: installed candidate commands" timed out after 80 ms[\s\S]*commands-timeout-diagnostic/,
    );
  });

  it("clears pending RPC timers on request timeout, close, write failure and stop", async () => {
    const child = spawn(
      process.execPath,
      ["-e", 'process.stdin.resume(); process.stderr.write("rpc-stderr-tail\\n");'],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    const rpc = new RpcSession(child, { root: "/tmp/pi-workflows-live-e2e-rpc-timeout" });
    try {
      await expect(
        rpc.request("get_state", {}, 200, { stage: "unit: stalled rpc" }),
      ).rejects.toThrow(
        /stage "unit: stalled rpc" RPC get_state timed out after 200 ms[\s\S]*rpc-stderr-tail/,
      );
      expect(rpc.pending.size).toBe(0);
    } finally {
      await rpc.stop();
    }

    vi.useFakeTimers();
    try {
      type FakeChild = EventEmitter & {
        exitCode: number | null;
        signalCode: string | null;
        stdout: EventEmitter;
        stderr: EventEmitter;
        stdin: { write(): boolean; end(): void };
        killed: string[];
        kill(signal: string): boolean;
      };
      const makeChild = (writeThrows: boolean): FakeChild => {
        const fake = Object.assign(new EventEmitter(), {
          exitCode: null as number | null,
          signalCode: null as string | null,
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
          stdin: {
            write() {
              if (writeThrows) throw new Error("stdin write broke");
              return true;
            },
            end() {},
          },
          killed: [] as string[],
          kill(signal: string) {
            fake.killed.push(signal);
            if (signal === "SIGKILL") {
              fake.exitCode = 137;
              fake.emit("close", null, "SIGKILL");
            }
            return true;
          },
        }) as FakeChild;
        return fake;
      };
      const context = { root: "/tmp/pi-workflows-live-e2e-fake-rpc" };
      const writeChild = makeChild(true);
      const writeRpc = new RpcSession(
        writeChild as unknown as ChildProcessWithoutNullStreams,
        context,
      );
      const writeError = await writeRpc.request("get_state", {}, 1_000).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect((writeError as Error).message).toContain("stdin write broke");
      expect(writeRpc.pending.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);

      const closeChild = makeChild(false);
      const closeRpc = new RpcSession(
        closeChild as unknown as ChildProcessWithoutNullStreams,
        context,
      );
      const closed = closeRpc.request("get_state", {}, 1_000).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(vi.getTimerCount()).toBe(1);
      closeChild.emit("close", 0, null);
      expect(((await closed) as Error).message).toContain("Pi RPC exited");
      expect(closeRpc.pending.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);

      const stopChild = makeChild(false);
      const stopRpc = new RpcSession(
        stopChild as unknown as ChildProcessWithoutNullStreams,
        context,
      );
      const stopped = stopRpc.request("get_state", {}, 1_000).then(
        () => undefined,
        (error: unknown) => error,
      );
      const stopping = stopRpc.stop();
      await vi.advanceTimersByTimeAsync(STAGE_TIMEOUTS.piStopGraceMs + 1);
      await stopping;
      expect(((await stopped) as Error).message).toContain("Pi RPC stopped");
      expect(stopRpc.pending.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(stopChild.killed).toContain("SIGKILL");
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds each preflight stage and cleans up a hanging auth process", async () => {
    await withTemporaryRoot(async (root) => {
      const children = new Set<ChildProcessWithoutNullStreams>();
      const pidFile = path.join(root, "preflight-pid.txt");
      const makeContext = (piEntry: string) => {
        const env = { ...process.env, LIVE_E2E_PID_FILE: pidFile };
        return {
          options: { model: "test-model", piEntry, provider: "test-provider" },
          piEntry,
          processOptions: (cwd: string) => ({
            children,
            cwd,
            env,
            timeoutMs: 10_000,
            killGraceMs: 50,
          }),
          project: root,
        };
      };
      const hangingEntry = path.join(root, "auth-hang.cjs");
      await fs.writeFile(
        hangingEntry,
        'const fs = require("node:fs");\nprocess.on("SIGTERM", () => {});\nif (process.env.LIVE_E2E_PID_FILE) fs.writeFileSync(process.env.LIVE_E2E_PID_FILE, String(process.pid));\nsetInterval(() => {}, 1000);\n',
      );
      let authPid: number | undefined;
      try {
        await expect(
          preflightModel(
            makeContext(hangingEntry),
            { request: () => new Promise<unknown>(() => {}) },
            {
              preflightAuthCheckMs: 500,
              preflightRpcMs: 80,
            },
          ),
        ).rejects.toThrow(/stage "preflight: pi auth check" timed out after 500 ms/);
        expect(children.size).toBe(0);
        const killedAuthPid = Number(await fs.readFile(pidFile, "utf8"));
        authPid = killedAuthPid;
        expect(Number.isSafeInteger(killedAuthPid)).toBe(true);
        expect(() => process.kill(killedAuthPid, 0)).toThrow();
      } finally {
        if (authPid !== undefined) {
          try {
            process.kill(authPid, "SIGKILL");
          } catch {
            // The preflight already killed the auth stub.
          }
        }
      }

      const readyEntry = path.join(root, "auth-ready.cjs");
      await fs.writeFile(
        readyEntry,
        'if (process.argv[2] === "auth") process.stdout.write(JSON.stringify({ status: "ready" }));\nelse process.exit(2);\n',
      );
      const hangingModels = {
        assertHealthy: async () => {},
        diagnostic: () => "preflight-rpc-diagnostic",
        request: (type: string) => {
          if (type === "get_available_models") return new Promise(() => {});
          return Promise.reject(new Error(`unexpected RPC ${type}`));
        },
      };
      await expect(
        preflightModel(makeContext(readyEntry), hangingModels, {
          preflightAuthCheckMs: 2_000,
          preflightRpcMs: 80,
        }),
      ).rejects.toThrow(
        /stage "preflight: get_available_models" timed out after 80 ms[\s\S]*preflight-rpc-diagnostic/,
      );
      expect(children.size).toBe(0);

      const hangingState = {
        assertHealthy: async () => {},
        diagnostic: () => "state-diagnostic",
        request: (type: string) => {
          if (type === "get_available_models")
            return Promise.resolve({
              models: [
                {
                  provider: "test-provider",
                  id: "test-model",
                  api: "openai-completions",
                  maxTokens: 4096,
                },
              ],
            });
          if (type === "get_state") return new Promise(() => {});
          return Promise.reject(new Error(`unexpected RPC ${type}`));
        },
      };
      await expect(
        preflightModel(makeContext(readyEntry), hangingState, {
          preflightAuthCheckMs: 2_000,
          preflightRpcMs: 80,
        }),
      ).rejects.toThrow(
        /stage "preflight: get_state" timed out after 80 ms[\s\S]*state-diagnostic/,
      );
      expect(children.size).toBe(0);
    });
  });

  it("accepts the exact status and focus-suffixed status only with a separating space", () => {
    const makeRpc = (statusText: string | undefined, withWidget = true) => ({
      events: [
        ...(statusText === undefined
          ? []
          : [
              {
                type: "extension_ui_request",
                method: "setStatus",
                statusKey: "pi-workflows",
                statusText,
              },
            ]),
        ...(withWidget
          ? [
              {
                type: "extension_ui_request",
                method: "setWidget",
                widgetKey: "pi-workflows",
                widgetLines: ["live-runtime-e2e [running]"],
              },
            ]
          : []),
      ],
    });
    expect(
      hasWorkflowUiState(makeRpc("live-runtime-e2e [running]"), "live-runtime-e2e", "running"),
    ).toBe(true);
    expect(
      hasWorkflowUiState(
        makeRpc("live-runtime-e2e [running] decide"),
        "live-runtime-e2e",
        "running",
      ),
    ).toBe(true);
    expect(
      hasWorkflowUiState(
        makeRpc("live-runtime-e2e [running]decide"),
        "live-runtime-e2e",
        "running",
      ),
    ).toBe(false);
    expect(
      hasWorkflowUiState(makeRpc("live-runtime-e2e [paused]"), "live-runtime-e2e", "running"),
    ).toBe(false);
    expect(
      hasWorkflowUiState(
        makeRpc("live-runtime-e2e [running]", false),
        "live-runtime-e2e",
        "running",
      ),
    ).toBe(false);
  });

  it("stops a hanging child in stopChildren and clears the set", async () => {
    const child = spawn(process.execPath, [
      "-e",
      'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);',
    ]);
    const children = new Set<ChildProcessWithoutNullStreams>([child]);
    try {
      await stopChildren(children, { stopGraceMs: 50, killGraceMs: 100 });
      expect(children.size).toBe(0);
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  });
});
