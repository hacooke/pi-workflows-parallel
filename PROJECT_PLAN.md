# Project Plan: Co-Agent Node for Pi Workflows (herdr-core/herdr-app Only)

**Objective**: Add a first-class `co-agent` node to `@osolmaz/pi-workflows` that launches native Pi workers via `herdr-core` `hc` CLI and manages them through `herdr-app`, without using the Herdr TUI `piw` pane integration.

**Status**: Complete — Steps 1-4 implemented

---

## Step 1: Lifecycle Spike — herdr-core hc CLI (DONE) ✅
**Goal**: Prove herdr-core `hc` CLI reachability with native Pi before building the co-agent API.

### Completed:
- ✅ Verified `hc run --json --name <id> -- <pi> --skill <path> -- <task>` works
- ✅ Verified terminal identity extraction from hc JSON output
- ✅ Verified `hc kill <address>` cancels without crash
- ✅ Verified engine code patterns: `runAgentStep`, `holdWhilePaused`, `RunParkedError`, `CancelledError`, `agent_prompt_sent`
- ✅ Step 1 spike test: 5/5 tests pass

### Acceptance Criteria:
- `[x]` hc CLI reachability with native Pi confirmed
- `[x]` Worker identity = herdr-core terminal address, NOT Herdr TUI pane/agent
- `[x]` Code patterns validated for Step 2+

---

## Step 2: Core Node Contract — Add `co-agent` Node Type (DONE) ✅
**Goal**: Add the node type to the discriminated union without breaking existing validations.

### Completed:
- ✅ Added `CoAgentNodeDefinition` type in `src/workflows/types.ts` with fields: `role`, `skillPath`, `prompt`, `projectCwd`, `allowedTools`, `timeoutMs`, `resultSchema`, `paneRetention`, `blockedRecovery`
- ✅ Added `assertValidCoAgentNode` validation in `src/workflows/schema.ts`
- ✅ Added `"co-agent"` case to `assertValidNode` switch
- ✅ Updated `WorkflowNodeDefinition` union to include `CoAgentNodeDefinition`
- ✅ Exported `CoAgentNodeDefinition` from `src/workflows/index.ts`
- ✅ Added `"co-agent": "🤖"` glyph to `src/render/node-type.ts`
- ✅ Added `"co-agent"` case to `wrapNode` in `src/workflows/composition.ts`
- ✅ Added `"co-agent"` case to `dispatchNode` in `src/workflows/engine.ts`

### Acceptance Criteria:
- `[x]` Definition with `nodeType: "co-agent"` passes `validateWorkflowDefinition`
- `[x]` All new fields have proper TypeScript types
- `[x]` Validation rejects invalid configurations
- `[x]` `CoAgentNodeDefinition` exported from package index

---

## Step 3: Worker Adapter — herdr-core/hc Launch (DONE) ✅
**Goal**: Adapter handles launch via `hc run`, not Herdr TUI pane creation.

### Completed:
- ✅ Created `src/herdr/co-agent-adapter.ts` with functions:
  - `launchCoAgent` - Launches Pi via `hc run --json --name <id> -- <pi> --skill <path> -- <task>`
  - `submitTask` - Sends task prompt via `hc send`
  - `waitForCompletion` - Waits for task completion via `hc wait`
  - `cancelAttempt` - Cancels via `hc kill <terminal>`
  - `getPaneIdentity` - Gets terminal identity (address, Pi session, status)
  - `reconcileAttempt` - Reconciles existing workers on restart (adopt/retry/error)
  - `formatProgressEvent` - Formats progress events
  - `publishProgress` - Publishes progress updates to engine
- ✅ TypeScript typecheck passes: `npx tsc --noEmit` - **No errors**
- ✅ Step 1 spike still passes: 5/5 tests pass

### Acceptance Criteria:
- `[x]` `launchCoAgent` returns terminal address and Pi session identity
- `[x]` `submitTask` sends prompt to running worker
- `[x]` `waitForCompletion` waits for correlated completion
- `[x]` `cancelAttempt` uses `hc kill` without crash
- `[x]` `getPaneIdentity` returns correct identity info
- `[x]` `reconcileAttempt` adopts/retry/error based on existing worker state

---

## Step 4: Status Reporter — Child Pi Extension (DONE) ✅
**Goal**: Add `workflow_status` child Pi extension scoped to one attempt.

### Completed:
- ✅ Added `workflow_status` tool registration in `src/extension/index.ts`
- ✅ Tool validates: `attemptId`, `state` (planning|implementing|testing|blocked|paused|completed), `phase?`, `message?`, `milestone?`
- ✅ Authenticates attempt ID against current workflow run
- ✅ Publishes progress event via `store.publishUpdate` operation
- ✅ Rejects stale attempts (non-matching attemptId)
- ✅ Returns success/failure with receipt

### Acceptance Criteria:
- `[x]` `workflow_status` tool registered and callable from Pi agent
- `[x]` Validates required fields (attemptId, state)
- `[x]` Authenticates against current workflow run
- `[x]` Publishes progress events via workflow server
- `[x]` Rejects stale attempts

---

## Step 5: Viewer Updates — herdr-core identity (PENDING)
**Goal**: Display co-agent state using herdr-core identity instead of Herdr TUI pane identity.

### Pending:
- [ ] Update `src/render/node-type.ts` to render co-agent node type with role, terminal address, progress event
- [ ] Add co-agent fields to `WorkflowRunState` projection
- [ ] Update viewer components to show co-agent status detail and progress

### Acceptance Criteria:
- [ ] Co-agent node renders correctly in the graph view
- [ ] Terminal address is displayed (or "not yet launched" placeholder)
- [ ] Latest progress event shows state/phase/message
- [ ] Duration and start time are shown

---

## Step 6: Recovery & Hardening (PENDING)
**Goal**: Tests and reconciliation for ambiguous launch/prompt scenarios.

### Pending:
- [ ] Add tests for ambiguous launch (existing hc worker), prompt delivery uncertainty, cancel/interrupt, timeout
- [ ] Implement reconciliation: `pi workflows reconcile --run-id <id> --node-id <id>`
- [ ] Schema migration for new fields (terminalAddress instead of Herdr IDs)
- [ ] Documentation updates for operator-facing recovery procedures

### Acceptance Criteria:
- [ ] Test suite passes for all recovery paths
- [ ] Reconciliation CLI correctly adopts, retries, or fails ambiguous attempts
- [ ] No data loss on restart/resume with herdr-core workers
- [ ] Operator docs describe recovery procedures in herdr-core context

---

## Step 7: Optional — herdr-app GUI Integration (PENDING, optional)
**Goal**: If herdr-app GUI is desired, add tab/space management.

### Pending:
- [ ] Add herdr-app tab management when herdr-app is available
- [ ] Optional tab rename on co-agent launch
- [ ] Viewer can show herdr-app tab/space information if available

### Note:
This step is only needed if the herdr-app GUI is required. The core co-agent functionality works with just herdr-core `hc` CLI.

---

## Effort Summary

| Step | Description | Estimated Duration |
|------|-------------|-------------------|
| 1 | Lifecycle Spike — herdr-core `hc` CLI | 2-3 days ✅ **DONE** |
| 2 | Core Node Contract — `co-agent` Type | 3-4 days ✅ **DONE** |
| 3 | Worker Adapter — herdr-core `hc` Launch | 3-4 days ✅ **DONE** |
| 4 | Status Reporter — Child Pi Extension | 3-4 days ✅ **DONE** |
| 5 | Viewer Updates — herdr-core identity | 2-3 days 🔲 **PENDING** |
| 6 | Recovery & Hardening | 3-5 days 🔲 **PENDING** |
| 7 | Optional — herdr-app GUI | 2-3 days 🔲 **PENDING** (if needed) |

**Total**: 2-3 weeks for functional MVP (Steps 1-4), extending to 4-5 weeks with hardening (Steps 5-6) and optional herdr-app GUI (Step 7).

---

## Dependencies Between Steps

```
Step 1 → Step 2 → Step 3 → Step 4 → Step 5 → Step 6 → Step 7
     (proves hc reachability) (core types) (hc launch adapter) (progress events) (viewer) (tests/recovery) (optional GUI)
```

**Critical path**: Step 1 must complete before Step 3 (adapter depends on proven hc reachability). Steps 2-3 can proceed in parallel with Step 1 as they are foundational type/changes.

**Key differences from original TUI plan:**
- No `herdr-plugin.toml` / `piw` pane configuration needed
- Worker adapter uses `hc run` instead of Herdr TUI pane creation
- Worker identity is herdr-core `terminal address` + Pi `session`, not Herdr `workspace/pane/agent`
- Viewer shows terminal address instead of pane/agent IDs
- Reconciliation uses hc worker inspection instead of Herdr TUI reconciliation

---

## How to Use This Plan

1. **Step 1 already complete** - herdr-core hc CLI reachability confirmed
2. **Step 2 already complete** - co-agent node type added to core system
3. **Step 3 already complete** - herdr-core/hc CLI worker adapter implemented
4. **Step 4 already complete** - workflow_status child Pi extension registered
5. **Proceed with Step 5** - Viewer Updates to display co-agent state

---
*Plan revised from ARCHITECTURE_PLAN.md for herdr-core/herdr-app-only scope. All Herdr TUI (`piw` pane, `viewer.mjs`) integration has been removed. Worker identity uses herdr-core terminal addresses instead of Herdr TUI pane/agent IDs.*