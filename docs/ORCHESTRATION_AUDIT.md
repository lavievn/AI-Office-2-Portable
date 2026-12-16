# Root-cause audit: why finished reviews did not wake the next agent

Date: 2026-12-12. Scope: AI Office 2 at `<AI-Office-2-Root>`, live instance on `127.0.0.1:4800`.
Method: read `src/office.ts`, `src/adapters/externalWorker.ts`, `src/autopilot.ts`, `src/continuousDevelopment.ts`, `src/crossDevelopmentOrchestrator.ts`, `src/quotaGuardian.ts`, and queried the live API and DB for each case before changing anything.

## What the existing mechanisms actually do

| Mechanism | What it does | Why it did not resume the workflows |
|---|---|---|
| Built-in review handoff (`office.execute` → `finally`) | If a task has `reviewerAgentId`, it creates **one** `Review:` task when the implementation finishes. | It is one-way. It never reads the review verdict. When the review finishes it only logs an event to the requester (`notifyRequester`). It does not create rework, track a quorum, or compare SHAs. |
| Autopilot (`autopilot.ts`) | GitHub issue reporting, polling for `ready-for-office`, and a one-shot "Supervisor Recovery" when a task **fails**. | Live config: `enabled=false`, `autoRecover=false`, and the supervisor is `dev`, an agent that no longer exists. It never reacts to a review that finished successfully. |
| Continuous Development (`continuousDevelopment.ts`) | Feeds task completions to a Claude Lead (claude-code) through `pending` events. | It only works for claude-code agents in one run, and the live state is `enabled=false` ("Owner requested PAUSED"). Each event is also an LLM turn for the Lead, so the waiting is not token-free. |
| Cross-development (`crossDevelopmentOrchestrator.ts`) | An N1/C1/N2/C2 dual-track protocol with reviews and synthesis. | No pipeline was ever created (`/api/cross-development` returns `[]`). The UI and #503 reviews were hand-made tasks outside it. |
| External-worker bridge (`office_worker_*`, REST) | Keeps a promise open per inbox job in memory. Workers claim, report progress and complete. | Several defects, listed below. |
| Quota Guardian | Gates `pump()` and stops dispatch while a pool is HOLD, HARD_LIMIT or AWAITING_VERIFICATION. | Works as designed. The claim path ignored its answer and reported success anyway (see F1). |

## Findings (root causes)

**F1: a claim reports success but has no job (`claimed-queued`, `job=null`).** `claimExternalWorkerTask` moves the task to the front of the queue, calls `pump()`, waits 15 ms, then calls `markExternalJobClaimed`. `pump()` refuses to start the task when Quota Guardian blocks the pool, as it did for `claude-default`: the reset time passed at 16:12 and the pool is in AWAITING_VERIFICATION. It also refuses when the agent is in cooldown, or when `activeCount() >= MAX_CONCURRENT`. No job handle is registered, so `markExternalJobClaimed` returns `null`. The method still returned `{ok:true, mode:'claimed-queued'}`. `complete` then failed with "No active external-worker job". That is why review `68d9e99f` (claude-desktop) had to be cancelled and `3304dc32` hand-created.

**F2: the review relationship lived only in titles.** Reviews `2ee5964b`, `68d9e99f`, `62a8aee5` and `c2860ae1` have no `parentTaskId` and no `reviewerAgentId` link. The relationship existed only in titles and prompts ("[REVIEW -> Codex] … (67443451)"). No code path can map a review back to the work it reviews, so a CHANGES_REQUESTED result such as `2ee5964b` ends as a `done` task that nobody reads. Its follow-up, rework `3304dc32`, was typed in by hand.

**F3: external-worker jobs show as `running` with no execution.** `execute()` sets `status='running'` and `startedAt` before it calls the adapter. For external workers the adapter only parks a promise in memory and waits for a claim. So `c2860ae1` (neon-cloud), `773044ec`, `a655741f` and `34834b4c` were `running` for hours while the worker was offline or never claimed. There was no heartbeat, so nothing could tell "executing" from "parked".

**F4: restarts could kill parked tasks.** `resumeInterrupted()` adds a resume for every `running` task and fails it after 2 restarts. `773044ec` was never claimed and already had `resumes=2`. One more restart would have marked it failed for "restarting mid-task", although it never executed. This is fixed: a parked inbox task does not count a restart.

**F5: external jobs used up the office's CLI concurrency.** Claimed external jobs have agent status `working`, and `activeCount()` counted them against `MAX_CONCURRENT=4`. With 2 Codex runs and 2 claimed Neon jobs, `pump()` stopped dispatching for every agent. That is one more way to get the F1 symptom.

**F6: one queue slot per agent.** `pump()` runs at most one task per agent (`running.has(agentId)`). `3304dc32`, `ad20307a`, `124f40ff` and `fda73f32` are all queued behind neon's parked `773044ec`, which was never claimed. With no heartbeat, nobody could see that neon was simply offline.

**F7: a parent can be `done` while its reviews are open.** Task status is per run. The office has no workflow layer, so "done" means "this run returned", even while reviews, rework or dependencies are still open. Example: the #503 implementation `b8004256` is `done`, cross-review `c2860ae1` is still open, and nothing aggregates the two.

**F8: waiting cost tokens.** The only continuation path, Continuous Development, wakes an LLM Lead for every event. Nothing plain-code was listening.

**F9 (found during rollout): two office instances could start at once.** An agent (Antigravity) relaunched `npm start` about 50 s after the office was stopped. The second process wrote `data/.office-token` and built a full `Office` before it hit EADDRINUSE. That left the live instance with a token file that did not match. The fix is a single-instance guard in `server.ts`: a health probe plus an exclusive `data/.office.pid` lock, both before the Office is created. The token file is now written only inside the `listen` callback.

## Real cases

| Task | Observed | Root cause |
|---|---|---|
| `2ee5964b` Codex review of UI-V4 @67443451: CHANGES_REQUESTED | `done`, no follow-up for 7 hours | F2, F8 |
| `3304dc32` UI-V5 for neon | `queued` since 03:31 | F6 (behind unclaimed `773044ec`), worker offline (F3) |
| `62a8aee5` codex-1 cross-review of #503: PASS 10/14 | `done`, quorum never computed | F2, F7 |
| `c2860ae1` neon-cloud review | `running` since 19:59 with no claim and no heartbeat | F3 |
| `68d9e99f` claude-desktop review | claim returned `job=null`, complete failed, cancelled | F1 (claude-default AWAITING_VERIFICATION) |
| `773044ec` | `running` with `resumes=2`, never claimed | F3, F4 |

## Fixes in this change

- F1: the claim checks Quota Guardian, cooldown and dependencies **before** it moves the task. It returns `{ok:false, mode:'claim-blocked', reason, waitUntil}`. It never returns `ok:true` with `job:null`.
- F3: an external inbox job keeps `status='queued'` until a worker really claims it. Claim and progress set `running` and `startedAt`. Every `office_worker_*` call records a presence heartbeat (`orch_presence`). `/api/orchestration/execution` shows `awaiting-claim`, `offline-inbox`, `stalled-offline` or `executing`.
- F4: a restart does not count as a resume for a task that was never claimed.
- F5: external-worker jobs do not count toward `MAX_CONCURRENT`.
- F2, F7, F8: a persistent event queue and a workflow state machine. Reviews link to workflows through wake records. See [ORCHESTRATION.md](ORCHESTRATION.md).
- F9: the single-instance guard, and the token file is written only after `listen` succeeds.
