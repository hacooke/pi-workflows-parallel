# Interactive co-agent E2E scenarios (HCO-84)

Non-discoverable example workflows plus a manual live harness for the
`co-agent` node. Every scenario runs trivial, deterministic worker tasks: a
worker writes or reads one small file in a shared temporary workspace and
reports one exact JSON object. Nothing here is loaded at startup — no entry in
`.pi/workflows/`, `~/.pi/agent/workflows/`, or a built-in catalog — so the suite
cannot appear in `workflow list` or in a model's skill description.

The scenario code is shared with an automated fake-transport test, so the
assertions you see in a live run are the same assertions the unit suite makes
without a model or a terminal.

## What runs where

| Scenario             | Workflow file                    | What it proves                                                                                               |
| -------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `plan-devs-review`   | `plan-devs-review.workflow.ts`   | plan → three sequential developers → reviewer in one shared temp workspace                                   |
| `report-contract`    | `report-contract.workflow.ts`    | valid report satisfies `validate` (`planPath` + three `developers`); an invalid report fails the node        |
| `missing-report`     | `missing-report.workflow.ts`     | idle worker without a report: two durable reminders, then a clear missing-report failure                     |
| `cancel-timeout`     | `cancel-timeout.workflow.ts`     | cancel and node timeout mid-run: interrupt, close, closed attempt row, no live terminal                      |
| `restart-adopt`      | `restart-adopt.workflow.ts`      | killed runner then resume: adopt the live worker, one launch, no duplicate                                   |
| `retained-worker`    | `retained-worker.workflow.ts`    | `workerRetention: "always"` keeps the worker for the run; the terminal run closes it, its row, and the inbox |
| `nested-coordinator` | `nested-coordinator.workflow.ts` | one workflow co-agent spawns two trivial workers itself through the real `pi-co-agent` API                   |
| `concurrent-runs`    | `concurrent-runs.workflow.ts`    | two concurrent runs stay on their own participant inbox                                                      |
| `child-sessions`     | `child-sessions.workflow.ts`     | two child sessions: captured in piw, resumable outside the workflow, and isolated                            |

`parallel-fanout` is listed by the runner as **blocked by HCO-85**: graph
execution is sequential today, so a parallel co-agent fan-out inside one run is
not implemented. Selecting it fails with `Scenario "parallel-fanout" is blocked
by HCO-85` instead of silently doing nothing.

## Prerequisites

- `npm run build` — the live harness imports `dist`, like the installed package.
- `cargo build --manifest-path tui/Cargo.toml --release` — needed by `child-sessions` for
  `--piw "$PWD/tui/target/release/piw"` (the default is `PIW_BINARY` or that path).
- A live terminal backend for `pi-co-agent`. This suite is validated against
  herdr (`hc server status` must report a running core).
- An authenticated worker model. Pass one exact `provider/model` id with
  `--model`; the harness rejects anything else.
- Nothing else is touched: `PI_CO_AGENT_STATE_DIR` is a temp directory, every
  worker runs in a temp workspace, and every terminal the run spawns is closed
  before the script exits.

## Commands

```bash
npm run build

# What exists, what is blocked.
node scripts/live-e2e-co-agent.mjs --list-scenarios

# One scenario against a real backend and a real model.
node scripts/live-e2e-co-agent.mjs --model google/gemini-3.6-flash --scenario report-contract

# Several scenarios, in the order given.
node scripts/live-e2e-co-agent.mjs --model google/gemini-3.6-flash \
  --scenario plan-devs-review,report-contract,missing-report

# Child sessions: capture in piw, resume outside the workflow, isolation.
node scripts/live-e2e-co-agent.mjs --model google/gemini-3.6-flash --shared-pi \
  --scenario child-sessions --piw "$PWD/tui/target/release/piw"

# Every runnable scenario (skips entries blocked by an issue).
node scripts/live-e2e-co-agent.mjs --model google/gemini-3.6-flash --scenario all

# The four original transport phases, unchanged, when no --scenario is given.
node scripts/live-e2e-co-agent.mjs --model google/gemini-3.6-flash

# Keep the temporary root for diagnosis.
node scripts/live-e2e-co-agent.mjs --model google/gemini-3.6-flash --scenario cancel-timeout --keep
```

`npm run test:e2e:live:co-agent -- ...` is the same entry point, so
`npm run test:e2e:live:co-agent -- --model PROVIDER/MODEL --scenario all` works
too.

## Expected output

One line per transition, one PASS or FAIL per scenario, and a summary. This is
the shape for a single scenario:

```text
[live-co-agent] backend=herdr stateRoot=/tmp/pi-workflows-co-agent-live-xxxx/co-agent-state model=google/gemini-3.6-flash pi=/tmp/pi-workflows-co-agent-live-xxxx/co-agent-live-pi
[live-co-agent] scenarios=report-contract model=google/gemini-3.6-flash
[live-co-agent] report-contract: start
[live-co-agent] report-contract: PASS (143s) {"validRunId":"co-agent-e2e-report-contract-valid","invalidRunId":"co-agent-e2e-report-contract-invalid","invalidError":"Co-agent worker ... sent a report the node validator rejected: report data must carry exactly 3 developers"}
[live-co-agent] ALL SCENARIOS PASSED model=google/gemini-3.6-flash backend=herdr scenarios=1
```

A failure prints the scenario's own assertion (with the run's step outcomes) and
the suite exits non-zero:

```text
[live-co-agent] cancel-timeout: FAIL
[live-co-agent] FAILED: Error: 1 of 1 scenario(s) failed: cancel-timeout
```

The first lines for all scenarios, for comparison:

```text
[live-co-agent] restart-adopt: killing the runner after 1 launched worker(s)
[live-co-agent] restart-adopt: PASS (…) {"runId":"co-agent-e2e-restart-adopt","launches":1,"adopted":"co-agent-…"}
[live-co-agent] retained-worker: PASS (…) {"runId":"co-agent-e2e-retained-worker","terminalName":"co-agent-…","purge":"purged"}
[live-co-agent] nested-coordinator: PASS (…) {"runId":"co-agent-e2e-nested-coordinator","nestedWorkers":["co-agent-…","co-agent-…"],"files":["nested-worker-1.txt","nested-worker-2.txt"]}
```

Wall clock is dominated by real model turns. Typical runs: `report-contract`
(two workers) a couple of minutes, `plan-devs-review` (five workers) several
minutes, `cancel-timeout` about a minute plus the node deadline (60 s in the
harness), `restart-adopt` about two minutes, `nested-coordinator` a few minutes
(coordinator plus two children).

## Runtime inputs the workflows read

The harness sets these before it loads a workflow by path; each has a safe
default so the files also load on their own (see `config.ts`).

| Variable                         | Meaning                                                      | Default       |
| -------------------------------- | ------------------------------------------------------------ | ------------- |
| `PI_CO_AGENT_E2E_WORKSPACE`      | existing absolute worker directory, shared by the scenario   | `os.tmpdir()` |
| `PI_CO_AGENT_E2E_MODEL`          | exact provider/model for the workers                         | Pi default    |
| `PI_CO_AGENT_E2E_THINKING`       | thinking level                                               | `low`         |
| `PI_CO_AGENT_E2E_TIMEOUT_MS`     | generous node deadline                                       | 15 minutes    |
| `PI_CO_AGENT_E2E_TIMEOUT_RUN_MS` | short node deadline for the timeout half of `cancel-timeout` | 60 seconds    |
| `PI_CO_AGENT_E2E_PI_BINARY`      | Pi executable the nested coordinator passes to its children  | `pi`          |

## Notes and known timing behaviour

- Report `data` from a real model can arrive as a JSON-encoded string instead of
  an object. The scenario validators normalise that once (`reportDataObject` in
  `config.ts`) because these scenarios test the contract fields, not the model's
  JSON style. The invalid half of `report-contract` still fails: the field is
  missing after normalisation.
- `cancel-timeout` waits up to 90 s for the attempt row to close after an
  aborted node. `WorkflowEngine` gives an aborted co-agent dispatch up to 60 s
  of cleanup grace; a real backend interrupt + close can take several seconds.
  The scenario waits for the durable row and fails if it never closes. If the
  grace expires, the engine records `co_agent_cleanup_incomplete` rather than
  claiming a close that did not happen.
- `missing-report` asks the worker to send a deliberately malformed report body
  through `message_co_agent_parent` and to never call `workflow_status`, because
  a worker that simply stays quiet may still send a valid final report and end
  the node.

## Automated coverage (no model, no terminal)

```bash
npx vitest run test/co-agent-e2e-scenarios.test.ts
```

The test loads every scenario workflow through the real loader, proves the
suite stays non-discoverable, and runs the scenarios with a scripted fake
transport over a real `InboxStore` and a real `WorkflowRunStore`: plan/devs/
review, the valid and invalid report contract, two reminders then failure,
cancel plus timeout with closed attempt rows, restart adoption with exactly one
launch, and two concurrent runs on separate participant inboxes. The
`retained-worker` and `nested-coordinator` operator/live behaviours need the
shipped CLI, a terminal backend, and real child Pi processes, so those two are
validated by the live run and by their definition/registry tests here.

## Files

- `config.ts` — scenario runtime inputs and the shared worker fields.
- `*.workflow.ts` — one non-discoverable workflow per scenario.
- `nested-coordinator-worker.mjs` — the coordinator's own spawner (real
  `pi-co-agent` API): spawns two trivial children, waits, verifies their files,
  closes every terminal it opened, writes `nested.json`.
- `scripts/live-e2e-co-agent.mjs` — live runner (`--scenario`, `--list-scenarios`).
- `scripts/co-agent-e2e-scenarios.mjs` — shared scenario registry and assertions.
- `scripts/co-agent-e2e-runner.mjs` — throwaway runner process the restart
  scenario kills with SIGKILL before resuming the run.
