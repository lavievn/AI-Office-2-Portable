# Decentralized Peer-to-Peer Agent Governance (AI Office 2.0)

> Implements **Owner Directive — Decentralized Agent Governance & Continuous Development** across AI Office 2.0 and all managed projects (including `lavievn/IdleGame` R16 and `lavievn/IdleGame-25D`).

---

## 1. Implementation Status Matrix (Pre-Existing vs Newly Implemented vs Unverified)

| Deliverable (§23) | Status | Evidence / Code Reference |
| --- | --- | --- |
| 1. Shared governance rules | **NEWLY IMPLEMENTED** | `src/adapters/common.ts` (`coreCodingRules` SHA-256 `69b770352962074a5f3eb5449b39236f032086ebe511e15fce98fe9cc8e1533c`), `docs/CORE_SKILLS.md`, this document, `IdleGame-25D/AGENTS.md` |
| 2. Agent permission matrix | **NEWLY IMPLEMENTED** | §2 below + enforced in `src/orchestration/engine.ts` (`onOwnerDecision`, `onReviewSubmitted`, `coordinator.decision`) and `src/communicationRoutes.ts` |
| 3. Dynamic role assignment policy | **NEWLY IMPLEMENTED** | `OrchestrationEngine.selectEligibleAgent()` in `src/orchestration/engine.ts` (`DynamicRole`: `initiator`, `implementer`, `reviewer`, `coordinator`, `integrator`, `verifier`, `recovery`) |
| 4. Task delegation policy | **NEWLY IMPLEMENTED** | `OrchestrationEngine.delegatePeerWork()` + `POST /api/orchestration/delegate` (requires `scope`, `reason`, `acceptanceCriteria`, `evidence`; bounded `maxDelegationDepth=4`) |
| 5. Failover & handover policy | **EXTENDED FROM PRE-EXISTING** | Pre-existing: `QuotaGuardian` checkpoints + reviewer timeout fallback. Newly implemented: `handoverImplementer()`, `failoverCoordinator()`, auto-failover on quota-held implementer/coordinator & unavailable rework assignee, checkpoint persistence on `orch_workflows` |
| 6. Lease ownership & fencing tokens | **NEWLY IMPLEMENTED (reuses existing SQLite DB)** | `orch_leases` + `orch_lease_audit` in `src/orchestration/store.ts` (`acquireLease`, `renewLease`, `releaseLease`, `takeoverLease`, `validateLease`, `expireStaleLeases`) with strictly monotonic `fencing_token`; REST routes `/api/orchestration/leases/*` |
| 7. Independent review routing | **EXTENDED FROM PRE-EXISTING** | Pre-existing: revision/SHA-bound reviews, quorum consolidation, auto-rework without coordinator. Newly implemented: explicit self-review rejection (`self-review-rejected`), revoked-lease review rejection (`revoked-lease-review`), `BLOCKED` & `OWNER_DECISION_REQUIRED` verdicts, unavailable-implementer rework auto-routing |
| 8. Duplicate task protection | **NEWLY IMPLEMENTED** | Canonical `(projectId, fingerprint)` active-workflow deduplication (`findActiveWorkflowByFingerprint`) merging duplicate peer reports with audit evidence (`duplicate-delegation-merged`) |
| 9. Communication Hub integration | **EXTENDED FROM PRE-EXISTING** | `GET /api/communication/context` in `src/communicationRoutes.ts` now exposes real `activeLeases`, `integrationLeases`, `coordinatorFor`, `coordinatorFencingToken`, `roleAssignments`, `checkpoint`, `blocker`, and `leases` (replacing placeholder ownership text; zero fabricated dialogue) |
| 10. Automated Tests A–J | **NEWLY IMPLEMENTED & PASSING** | `scripts/decentralized-governance.test.ts` (10/10 PASS), integrated into `npm run test:hub` (122/122 PASS) + `scripts/core-skills.test.mjs` (12/12 PASS) |
| 11. Live failover evidence | **VERIFIED ON LIVE SERVER** | Controlled live REST verification against `http://127.0.0.1:4800` (see §9 below) |
| 12. Migration & rollback docs | **NEWLY IMPLEMENTED** | Additive SQLite schema v2 (`ALTER TABLE orch_workflows ADD COLUMN ...` + `CREATE TABLE IF NOT EXISTS orch_leases / orch_lease_audit`) + rollback steps in §10 |
| 13. Per-agent instruction coverage | **VERIFIED** | `scripts/core-skills.test.mjs` proves 12/12 agents (`codex-0/1/2`, `claude-cli`, `assistant`, `neon`, `neon-2/3/4`, `neon-cloud`, `claude-desktop`, `future-worker`) receive `coreCodingRules` once across all projects |
| 14. Remaining limitations | **DOCUMENTED HONESTLY** | Explicitly listed in §11 below |

---

## 2. Authority & Agent Permission Matrix

### 2.1 Owner-Exclusive Authority (Immutable)
Only an authenticated **Owner** (`x-owner-token` / `source === 'owner'`) may:
- Approve or modify canonical GDD, DEC decisions, or product direction.
- Approve new gameplay mechanics outside agreed scope or unspecified balance numbers.
- Change project scope or core security/governance policies.
- Assign final `OWNER_ACCEPTED` or authorize merging `main`.

Any agent attempting `source !== 'owner'` on `owner.decision` is rejected and audited (`owner-decision-rejected`). Review verdict `OWNER_DECISION_REQUIRED` always escalates to `WAITING_FOR_OWNER`.

### 2.2 Peer-to-Peer Agent Permission Matrix

| Capability / Action | Eligible Peer Agents (Neon, Claude, Codex, Local, Future) | Enforcement Gate |
| --- | --- | --- |
| Detect bugs / propose fixes / create scoped workflows | Allowed | `delegatePeerWork` requires `scope`, `reason`, `acceptanceCriteria`, `evidence`; duplicate fingerprint check; `maxDelegationDepth <= 4` |
| Implement / rework in isolated worktree | Allowed when holding valid `task` / `worktree` lease | Quota Guardian gate (`canDispatch`), worktree lease check |
| Independent review (`APPROVED`, `CHANGES_REQUESTED`, `BLOCKED`, `OWNER_DECISION_REQUIRED`) | Allowed **except** current revision implementer | Hard anti-self-review (`reviewer !== responsibleAgentId`), SHA/revision match, lease fencing token validation |
| Acting Coordinator (resolve review conflicts / escalations) | Temporary lease per workflow (`coordination:<wfId>`) | Monotonic `fencingToken`; stale coordinator events rejected (`stale-fencing-token`) |
| Integration (`integrate` wake) | Temporary exclusive lease (`integration:<project>:<branch>`) | Only 1 active integration lease per project+branch; concurrent integrations queue safely |
| Unity Editor execution (`Unity.exe`) | Machine-wide `unity` lease / `Tools/UnityLock.ps1` | Single-Unity-Owner (`neon` sequentially on Monitor 2) |
| Save migration / Production deploy | Temporary exclusive lease (`save_migration` / `deployment`) | Never accesses Owner's `AppData/LocalLow` saves during tests |
| GDD approval / `OWNER_ACCEPTED` / `main` merge | **DENIED** | Strictly Owner-only |

---

## 3. Dynamic Role Assignment Policy

Fixed Lead Coordinator / Principal Engineer identities are removed from workflow control. Roles are assigned dynamically per workflow/step via `OrchestrationEngine.selectEligibleAgent()`:
1. **Eligibility filter:** `exists === true`, `providerClass !== 'unknown'`, `online === true` (unless `allowOffline`), `quota.allowed === true` (never wakes Quota-Guardian-held pools; accepts `NORMAL`, `CAUTION`, `CONSERVE`, `UNLIMITED`, `UNMANAGED`), `requiredCapabilities` satisfied, no conflicting `worktree` lease, and exclusion rules honored (e.g. implementer excluded from reviewing its own revision).
2. **Scoring:** prefers explicit workflow fallbacks/context continuity, healthy quota (`NORMAL`/`UNLIMITED`/`UNMANAGED` > `CAUTION` > `CONSERVE`), and lower active task load.
3. **Roles:** `initiator`, `implementer`, `reviewer`, `coordinator`, `integrator`, `verifier`, `recovery` recorded in `workflow.roleAssignments`.

---

## 4. Task Delegation & Duplicate Protection Policy

- **Endpoint:** `POST /api/orchestration/delegate` → `OrchestrationEngine.delegatePeerWork()`.
- **Mandatory payload:** `initiatorAgentId`, `title`, `scope`, `reason`, `acceptanceCriteria`, `evidence`.
- **Continuation preference:** pass `parentWorkflowId` to chain work; depth is bounded by `policy.maxDelegationDepth` (default `4`).
- **Duplicate protection:** normalizes `fingerprint` (explicit or `taskType:scope`) and queries `findActiveWorkflowByFingerprint(projectId, fingerprint)`. If an active workflow already exists, no duplicate workflow is created; the co-reporter's evidence is appended to `orch_audit` (`duplicate-delegation-merged`) and the existing workflow is returned.

---

## 5. Automatic Failover & Handover Policy

Triggers: quota hold/exhaustion (`HOLD`/`HARD_LIMIT`), worker offline/heartbeat timeout, lease expiry, execution failure, or explicit peer handover (`POST /api/orchestration/workflows/:id/handover` / `failover-coordinator`).
1. Persist structured checkpoint (`branch`, `sha`, `worktreePath`, `diffSummary`, `testsStatus`, `nextAction`, `updatedBy`) via `saveWorkflowCheckpoint`.
2. Select eligible replacement peer via `selectEligibleAgent()` without ever waking a Quota-Guardian-held agent.
3. Revoke prior lease and issue a new lease with strictly higher `fencingToken` (`takeoverLease`).
4. Supersede old held/stale wake and dispatch replacement with checkpoint context so work continues without overwriting or restarting from scratch.
5. If zero eligible peers exist, park workflow cleanly in `WAITING_FOR_QUOTA` / `WAITING_FOR_AGENT` with explicit `waitingReason`; independent workflows keep executing unimpeded.

---

## 6. Execution Leases & Monotonic Fencing Tokens

Reuses AI Office's existing SQLite database (`orch_leases`, `orch_lease_audit`) — **no second scheduler or sidecar**.
- **Lease types:** `task`, `coordination`, `integration`, `worktree`, `build`, `unity`, `save_migration`, `deployment`.
- **Lifecycle:** `acquireLease` → `renewLease` (heartbeat) → `releaseLease` | `expireStaleLeases` | `takeoverLease` (revokes prior lease and increments `fencing_token = MAX + 1`).
- **Fencing enforcement:**
  - `coordinator.decision` validates `coordination:<wfId>` owner + `fencingToken`; late events from displaced coordinators are ignored and audited (`stale-fencing-token`).
  - `review.submitted` validates optional `fencingToken` (`revoked-lease-review`) and rejects self-review (`self-review-rejected`).
  - `integrate` acquires exclusive `integration:<projectId>:<branch>` lease before dispatch; concurrent integrations wait and resume automatically via `maintenance()` once the active lease releases; stale-token completions are rejected (`stale-integration-rejected`).

---

## 7. Independent Review, Rework & Zero-Token Coordination

- Supported review verdicts: `APPROVED`, `CHANGES_REQUESTED`, `BLOCKED`, `OWNER_DECISION_REQUIRED`, `COMMENT`.
- Unanimous `CHANGES_REQUESTED` creates **exactly one** rework (idempotent wake key) without waking any coordinator. If the original implementer is quota-held or offline, `startRework` automatically transfers the task lease and routes rework to an eligible fallback implementer (excluding the reviewers).
- Conflicting reviews (`APPROVED` + `CHANGES_REQUESTED`) dynamically assign an acting peer coordinator (with fenced `coordination` lease); `OWNER_DECISION_REQUIRED` / `BLOCKED` escalate directly to `WAITING_FOR_OWNER`.
- When all agents are idle or waiting on Owner/quota, `OrchestrationEngine.tick()` + `maintenance()` + `reconcile()` execute purely in SQLite/Node.js with **0 LLM calls**.

---

## 8. Communication Hub Integration

`GET /api/communication/context` exposes live, database-evidenced state (zero invented dialogue):
- Per-agent: `quotaState`, `lastSeen`, `coordinatorFor`, `integrationLeases`, `activeLeases`, `ownership` summary.
- Top-level: `leases` (all active temporary leases with `fencingToken` & `expiresAt`).
- Per-workflow: `initiatorAgentId`, `responsibleAgentId`, `coordinatorAgentId`, `coordinatorFencingToken`, `roleAssignments`, `blocker`, `checkpoint`, `waitingReason`, `reviews`.

---

## 9. Verification & Live Failover Evidence

1. **TypeScript static check:** `npm run typecheck` → **0 errors**.
2. **Mandatory Failover Tests A–J:** `npm run test:governance` (`scripts/decentralized-governance.test.ts`) → **10/10 PASS** (covering Tests A, B, C, D, E, F, G, H, I, J against real SQLite + process restart).
3. **Full Hub, Orchestration & Quota Guardian suite:** `npm run test:hub` → **122/122 PASS** (including Claude expired-window recovery regression & `UNMANAGED` pool mode).
4. **Per-agent instruction injection coverage:** `node --experimental-test-module-mocks --test scripts/core-skills.test.mjs` → **12/12 PASS** across all 11 registered agents + `future-worker`.
5. **Live server smoke verification:** Verified after restarting AI Office on `http://127.0.0.1:4800` via live REST calls exercising `/api/orchestration/leases/*` (acquire → takeover monotonic token 1→2 → stale token 1 rejected → release), `/api/orchestration/delegate` (duplicate fingerprint protection), and `/api/communication/context` (real lease visibility).

---

## 10. Migration & Rollback

- **Migration:** Automatic, additive, idempotent on startup inside `OrchestrationStore` constructor (`PRAGMA table_info(orch_workflows)` adds missing columns; `CREATE TABLE IF NOT EXISTS orch_leases / orch_lease_audit`). Existing workflows, tasks, reviews, and events are untouched.
- **Rollback:**
  1. Disable orchestration without data loss at runtime via `POST /api/orchestration/flag` with `{"enabled": false}`.
  2. Or `git revert` the governance commit on `integration/comm-hub-20261212` and restart AI Office — additive SQLite columns/tables are safely ignored by older code, and `data/quota-guardian.json` retains `disabledPools: ["claude-default"]`.

---

## 11. Known Remaining Limitations

1. **External CLI / Desktop workers (`claude-desktop`, WSL `neon-*`)** do not stream continuous heartbeats unless polling MCP/REST; lease expiration relies on configured TTL + explicit renewal or peer takeover.
2. **Worktree git-level isolation** is enforced by policy & `worktree` lease checks inside AI Office, not by OS filesystem locks — agents running outside Office API must still honor `Tools/UnityLock.ps1` and isolated worktrees.
3. **UI visualization** of individual `orch_leases` rows on the Overview HTML table is exposed in JSON via `/api/communication/context` and `/api/orchestration/leases`; a dedicated interactive Lease Audit UI panel can be added later if desired without changing backend APIs.
4. **Claude quota telemetry:** `claude-default` currently runs in `UNMANAGED` mode (`config.disabledPools: ["claude-default"]`) per Owner authorization because Claude lacks a reliable live numeric quota API.
