# Event-driven agent orchestration with zero-token waiting

A task the Owner gives, with acceptance criteria, runs through implementation, review, rework, integration and verification on its own. While anything is waiting, no LLM is called. The Owner steps in only when a real decision is needed.

- Code: `src/orchestration/`. Wiring: `src/server.ts` and `src/office.ts`. The external adapter is `src/adapters/externalWorker.ts`.
- Tests: `npm run test:orchestration` (`scripts/orchestration.test.ts`). They use a mock provider and a mock clock.
- The audit that motivated this work is in [ORCHESTRATION_AUDIT.md](ORCHESTRATION_AUDIT.md). The agent setup guide is in [ORCHESTRATION_AGENT_GUIDE.md](ORCHESTRATION_AGENT_GUIDE.md).

## 1. Architecture

```
 office 'task-finished' ─┐          ┌──────────── OrchestrationEngine (plain code) ─────────────┐
 office 'task-claimed'  ─┤ enqueue  │ listener tick (2 s): deliver due events, retry/backoff/DLQ  │
 worker heartbeat       ─┼────────► │ maintenance (60 s): held wakes ↔ Quota Guardian, timeouts,  │
 GitHub webhook/poll    ─┤ orch_    │                     pending-wake retry                      │
 Owner route (x-owner)  ─┤ events   │ handlers → workflow state machine → wake dispatcher ───────┼─► office.assignTask
 coordinator/API        ─┘ (SQLite) └─────────────────────────────────────────────────────────────┘    (dispatchKey = wake key)
 reconciler (10 min) ── re-emits missed completions (idempotent), reports drift
```

The **only** path that leads to model usage is `tryDispatch()` for a *wake*. It works like this:
1. A wake is unique per `(workflow, revision, kind, agent[, rework round | SHA])`. That key is both the `orch_wakes.idempotency_key` and the office `dispatchKey` receipt, so an agent is woken **exactly once** per step.
2. It always asks Quota Guardian (`canDispatch`) and the reactive cooldown first. If either says no, the wake becomes `held-quota` and no call is made.
3. A held wake is retried only once Quota Guardian itself says `allowed`. AWAITING_VERIFICATION still counts as blocked: an expected reset time is not proof of recovery. Holds are never cleared and overrides are never set.

## 2. Event schema (`orch_events`)

| Column | Meaning |
|---|---|
| `id` | auto-increment, the delivery order |
| `type` | `workflow.created`, `task.completed`, `task.claimed`, `implementation.completed`, `review.submitted`, `review.consolidated`, `revision.pushed`, `checks.completed`, `quota.recovered`, `agent.online`, `reviewer.timeout`, `owner.decision`, `coordinator.decision`, `github.comment` |
| `source` | `internal`, `github`, `owner`, `coordinator`, `reconciler`, `timer`, `api` |
| `idempotency_key` | **UNIQUE.** A duplicate delivery returns the original row. Examples: `task.completed:<taskId>:<status>`, `gh:pr-head:<repo>#<pr>:<sha>`, `review.consolidated:<wf>:r<rev>:<sha>` |
| `project_id`, `workflow_id`, `parent_id`, `related_ids` | correlation |
| `actor`, `target` | who caused it, and which agent it concerns |
| `github_ref`, `sha` | `owner/repo#123` and the commit |
| `payload` | JSON |
| `status` | `pending` → `processing` → `delivered`, `ignored` or `dead` |
| `attempts`, `max_attempts` (6), `next_attempt_at`, `last_error` | retries use exponential backoff (2^n s, capped at 5 min). After the last attempt the event goes to the dead-letter queue (DLQ, `status='dead'`) |
| `created_at`, `delivered_at` | timestamps |

The other tables are all additive:
- `orch_audit`: an append-only log of every transition, wake, hold, duplicate and rejection.
- `orch_workflows`: one row per workflow (see §3).
- `orch_reviews`: one row per `(workflow, revision, reviewer)`, keyed by **revision and SHA**.
- `orch_wakes`: one row per wake, with status `pending`, `held-quota`, `dispatched`, `completed`, `failed` or `superseded`, plus the task id and provider class.
- `orch_policies`: review policy per `(project, task type)`, with `*` as a wildcard.
- `orch_cursors`: GitHub poll ETag and `lastId` per repo.
- `orch_presence`: worker heartbeats.
- `orch_claims`: real claims of external tasks.
- `orch_meta`: the schema version.

Delivery is at-least-once. On start, rows left in `processing` go back to `pending`. All handlers are idempotent, which makes this safe.

## 3. Workflow state machine

Workflow state is kept **separately** from the per-run task status. A task can be `done` while its workflow is still `WAITING_FOR_REVIEW`.

Each workflow records:
- `state`, plus `resume_state` (where to return after a quota or agent wait)
- `revision`, `sha`, `branch`, `github_ref`
- `acceptance_criteria`, `brief`
- `policy` (reviewers, quorum, fallbacks, timeout, rework limit, coordinator, integrator, verifier)
- `rework_count`, `responsible_agent_id`, `fallback_agent_ids`
- `next_action`, `next_expected_event`, `waiting_reason`
- `last_wake_at`, `last_wake_reason`

| From | Event | To |
|---|---|---|
| (new) `startAt=implement` | workflow.created | IMPLEMENTING (wake responsible) |
| (new) `startAt=review` | workflow.created | WAITING_FOR_REVIEW (wake reviewers, or adopted reviews) |
| IMPLEMENTING / REWORK_REQUIRED | task.completed, done (SHA parsed) | WAITING_FOR_REVIEW (one wake per reviewer, excluding the responsible agent) |
| IMPLEMENTING / REWORK_REQUIRED | task.completed, failed | WAITING_FOR_COORDINATOR (or WAITING_FOR_OWNER if there is no coordinator) |
| WAITING_FOR_REVIEW | review recorded, decisive verdicts ≥ quorum for the **current SHA** | emit `review.consolidated` (once, by idempotency key) |
| consolidated | all CHANGES_REQUESTED | REWORK_REQUIRED (revision+1, rework+1, wake responsible with findings) |
| consolidated | mixed APPROVED and CHANGES | WAITING_FOR_COORDINATOR (wake coordinator), or WAITING_FOR_OWNER with no coordinator |
| consolidated | all APPROVED | INTEGRATING (if an integrator is set), then VERIFYING (if a verifier is set), then WAITING_FOR_OWNER (`ready-for-owner-acceptance`) |
| REWORK_REQUIRED | rework count ≥ limit | WAITING_FOR_OWNER (`rework-limit`) |
| WAITING_FOR_COORDINATOR | coordinator `DECISION: REWORK`, `APPROVE` or `OWNER` | REWORK_REQUIRED, INTEGRATING/VERIFYING, or WAITING_FOR_OWNER |
| VERIFYING | `VERIFICATION: PASS` / `FAIL` | WAITING_FOR_OWNER / REWORK_REQUIRED |
| any phase | wake held by Quota Guardian | WAITING_FOR_QUOTA (resume_state = intended phase) |
| WAITING_FOR_QUOTA | quota.recovered (Guardian `allowed`) | intended phase, with the held wake dispatched |
| any phase | wake to an offline external or inbox-only agent | WAITING_FOR_AGENT (task waits in the durable inbox) |
| WAITING_FOR_AGENT | task.claimed | intended phase |
| WAITING_FOR_REVIEW / COORDINATOR / OWNER | revision.pushed with a new SHA | WAITING_FOR_REVIEW, revision+1, fresh reviews (no approval carries over) |
| WAITING_FOR_REVIEW | reviewer.timeout or failed review | reassign to the next fallback reviewer; with none left, go to the coordinator |
| WAITING_FOR_OWNER | owner.decision (`approve`, `rework`, `review`, `integrate`, `verify`, `cancel`, `raise-rework-limit`) **from the Owner route only** | DONE, REWORK_REQUIRED, … |

Rules:
- **Approvals never carry over.** Reviews are keyed by `(revision, sha)`. A verdict for another SHA is audited as `stale-review` and is not counted.
- **Exactly one responsible agent is woken.** Wakes are idempotent per key. Each wake carries a compact context: the checkpoint branch@SHA, review results, acceptance criteria, the next action and the reply protocol (see `buildWakeContext`).
- **DONE is never OWNER_ACCEPTED.** The office does not set that label. `ready-for-owner-acceptance` waits for the Owner.

### Review policy

The policy resolves `*/*`, then `*/type`, then `project/*`, then `project/type`, then the per-workflow override.

| Field | Default |
|---|---|
| `reviewers` | `[]` (no reviewers means the review step is skipped) |
| `quorum` | 1 |
| `fallbackReviewers` | `[]` |
| `reviewTimeoutMs` | 6 h |
| `reworkLimit` | 3 |
| `coordinatorAgentId` | null (the Owner) |
| `integratorAgentId` | null (skip) |
| `verifierAgentId` | null (skip) |

## 4. Execution adapters per provider class

| Class | Agents | How a wake executes | "Executing" shown when |
|---|---|---|---|
| `cli` | codex-*, claude-cli (claude-code), muse | The office queue spawns or resumes the CLI session (existing adapters) | The office runs it in-process |
| `external-worker` | neon, neon-2/3/4, neon-cloud | The task lands in the durable inbox. The worker's non-LLM long-poll (`office_worker_wait`, up to 540 s, wakes on `changed`) picks it up | It was claimed **and** the heartbeat is under 10 min old |
| `inbox-only` | claude-desktop | Durable inbox only. The office never claims or executes for it | Only after a real claim with a fresh heartbeat |

The views in `/api/orchestration/execution` are `executing`, `awaiting-claim`, `offline-inbox`, `stalled-offline`, `queued`, `paused` and `finished`.

## 5. GitHub source

- **Webhook** (preferred): `POST /hooks/github`, verified with `X-Hub-Signature-256` HMAC (`GITHUB_WEBHOOK_SECRET`). Without the secret the endpoint answers 503 and polling is used instead. The raw body is verified before JSON parsing.
- **Polling** fallback: `ORCH_GITHUB_REPOS=owner/repo,...`. It calls `/repos/{repo}/events` through `gh api -i` with an ETag cursor (a 304 is free). It honours `X-Poll-Interval`, `Retry-After` and `X-RateLimit-Reset`, and backs off exponentially on errors.
- Mapping:
  - `pull_request_review` becomes `review.submitted`.
  - `pull_request.synchronize/opened` and `push` become `revision.pushed`.
  - `check_suite.completed` becomes `checks.completed` (audit only).
  - `issue_comment` becomes `github.comment`, which is audit only and **never parsed for commands**.
- No self-trigger loops. Events by `*[bot]`, by logins in `ORCH_GITHUB_BOT_LOGINS`, or with the `<!-- petrichor -->` marker are dropped. Pushes made while a workflow is REWORK_REQUIRED, IMPLEMENTING or INTEGRATING do not start a new review round.
- Owner directives never come from GitHub. `owner.decision` is accepted only from `source='owner'`, which only the `x-owner-token` route produces.

## 6. Reconciliation job

The reconciliation job is plain code. It runs every 10 min while the flag is on, and on demand with `POST /api/orchestration/reconcile`. It detects:
- zombie `running` tasks with no live handle
- `awaiting-claim` inbox tasks
- stale heartbeats on claimed tasks
- missing continuations (a wake task finished but the workflow did not move; the `task.completed` event is re-emitted, idempotently)
- orphaned children
- duplicate dispatch
- reviews with no follow-up that are not attached to a workflow
- parents marked `done` while children or reviews are open

It **never reruns** a side-effecting task. Reruns need a verified checkpoint and an explicit decision.

## 7. Telemetry and dashboard

`GET /api/orchestration/status` reports:
- listener health (running, last tick, last delivered, last error, ticks)
- queue counts (pending, retrying, DLQ, delivered, ignored)
- held wakes
- workflows by state, and waiting workflows by reason
- the last wake (agent, kind, reason, time)
- **LLM calls caused by events** (today and total: wakes actually dispatched, adopted tasks excluded)
- worker presence
- execution-truth counts
- the last reconcile and the GitHub mode

The Overview tab of the dashboard has an "Event Orchestration" card above Quota Guardian. It shows these figures plus a table of active workflows: state, waiting reason, revision and rework round, next expected event, and last wake.

## 8. API

All routes are under `/api` with `x-office-token`.

| Route | Purpose |
|---|---|
| `GET /orchestration/status` | telemetry |
| `GET /orchestration/workflows[?all=1]`, `GET /orchestration/workflows/:id` | workflows (the detail view adds reviews, wakes, audit and events) |
| `POST /orchestration/workflows` | create (`title, projectId, taskType, responsibleAgentId, branch, sha, githubRef, acceptanceCriteria, brief, policy, startAt: implement, review, adopt or owner, adopt:[{taskId,kind,agentId}], revision, reworkCount`) |
| `POST /orchestration/workflows/:id/events` | structured agent reports: `review.submitted`, `implementation.completed`, `coordinator.decision` |
| `POST /orchestration/workflows/:id/owner-decision` | **requires `x-owner-token`** (`data/.owner-token` or `OWNER_DECISION_TOKEN`) |
| `GET /orchestration/events?status=dead`, `POST /orchestration/events/redrive` | DLQ inspection and redrive |
| `GET /orchestration/audit[?workflowId=]` | audit log |
| `GET\|POST /orchestration/reconcile` | reconciliation report |
| `GET /orchestration/execution` | execution truth per open task |
| `GET\|PUT /orchestration/policies` | review policies |
| `POST /orchestration/flag {enabled}` | feature flag |

## 9. Migration, feature flag and rollback

**Migration (additive only).**
- The `orch_*` tables are created with `CREATE TABLE IF NOT EXISTS`. No legacy table or row is altered or deleted.
- The DB was backed up before the first deployment to `data/backups/office-pre-orchestration-20261212-042113.db`, and the open tasks were snapshotted to `data/orchestration-pre-restart-snapshot-20261212-042113.json`.
- Before any later schema change, take another backup with `VACUUM INTO` (see `repo.backup`).

**Feature flag.**
- The flag is the setting `orchestration.enabled` (`1` or `0`), toggled with `POST /api/orchestration/flag`. Without the setting, the env var `ORCHESTRATION_ENABLED` decides, and it defaults to off.
- When the flag is off, nothing is captured or dispatched. The listener keeps ticking but delivers nothing, and pending events stay in the queue.
- The flag does not touch global Autopilot (which stays off) or Quota Guardian (which is never disabled).

**Rollback.**
1. Soft rollback: `POST /api/orchestration/flag {"enabled":false}`. Workflows freeze in place and no history is deleted.
2. Code rollback: revert the files listed below and restart the office **once**. The guard refuses a duplicate instance. The `orch_*` tables can stay; they are inert without the code.
   - New: `src/orchestration/*`, `scripts/orchestration.test.ts`, `docs/ORCHESTRATION*.md`
   - Changed: `src/server.ts` (orchestration wiring, `/hooks/github`, single-instance guard, token file written after listen), `src/office.ts` (claim pre-flight, `activeCount`, restart/resume rule, presence/claim events), `src/adapters/externalWorker.ts` (queued-until-claimed), `public/js/dashboard.js` (card), `package.json` (`test:orchestration`)
3. Full DB restore, only if ever needed: stop the office, then copy `data/backups/office-pre-orchestration-20261212-042113.db` over `data/office.db` (and remove `-wal`/`-shm`). Do not do this casually: it drops every task created since.

The bug fixes that stay active even with the flag off are F1, F3, F4, F5 and F9 in the audit. They are safe on their own and do not dispatch anything.

## 10. Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `ORCHESTRATION_ENABLED` | off | used when the setting is unset |
| `ORCH_WORKER_OFFLINE_MIN` | 10 | heartbeat age after which a worker is offline |
| `ORCH_RECONCILE_MIN` | 10 | reconcile interval |
| `GITHUB_WEBHOOK_SECRET` | — | enables `/hooks/github` (and turns polling off) |
| `ORCH_GITHUB_REPOS` | — | repos to poll when there is no webhook |
| `ORCH_GITHUB_BOT_LOGINS` | — | logins whose events are ignored (self-trigger guard) |
| `OWNER_DECISION_TOKEN` | `data/.owner-token` | Owner credential for decisions |

## Addendum 2026-12-12: GitHub polling at runtime and task adoption

- **GitHub polling without a restart.** `PUT /api/orchestration/github {"repos":["owner/name"]}` stores the repo list in the setting `orchestration.githubRepos`. This setting is merged with the env var `ORCH_GITHUB_REPOS`. `GET /api/orchestration/github` shows the mode and the last poll. Polling uses the existing `gh` auth and only reads (`repos/{repo}/events`). It never changes scopes. Send `{"repos":[]}` to turn it off.
- **First poll records a baseline.** The first successful poll only records the cursor (`lastId` + ETag). Events from before the listener started are never replayed. After that, ETag 304s cost nothing against the rate limit.
- **GitHub reviews from identities outside the policy are advisory only.** The Owner and the agents share the same GitHub login, so the two cannot be told apart. Such a review is stored as `COMMENT` with an `[advisory GitHub <verdict>]` prefix and audited as `advisory-review`. It never counts toward quorum and never wakes an agent. Only `github:<login>` entries listed in `policy.reviewers` or `policy.fallbackReviewers` count.
- **Linking an existing task to a workflow.** `POST /api/orchestration/workflows/:id/adopt {"taskId","kind"}` emits `task.adopted`. This is idempotent per workflow and task, and no new task is created. With `kind` set to `review`, the task counts for the current revision. With `implement` or `rework`, the task becomes the single owner of the next revision. Pending or held reviews of the old revision are then superseded.
- **Coordinator rework to an existing task.** Send `coordinator.decision` with `{"decision":"REWORK","assignTaskId":"<task>"}`. The rework goes to that task instead of waking the responsible agent, so the work has one owner. The task's `SHA:` line then becomes the new revision, and a new review round starts.
- **Coordinator decisions after a recovery must name their assignment.** Once a workflow has gone through coordinator recovery, the same agent can hold a new assignment on the same SHA. A `coordinator.decision` posted through the API must then include `payload.taskId` (the coordinate task it answers) or `payload.revision`. An unscoped decision is ignored, so a late answer from a cancelled task cannot approve the new revision (review `b7786fb2`). Completing the coordinate task with a `DECISION:` line is always bound to its own task and needs nothing extra.
