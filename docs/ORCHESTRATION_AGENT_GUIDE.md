# Agent configuration guide for event-driven orchestration

The guide is for codex-0/1/2, claude-cli, claude-desktop, neon, neon-2/3/4 and neon-cloud.

## Golden rules

1. **Do not poll with an LLM.** Waiting is the office's job. When you finish a step, end your turn with the reply protocol below. The office wakes the next agent.
2. Report through the task result (or `office_worker_complete` for workers). The verdict, SHA or decision line must appear **exactly** as shown below. The parser is plain regex: no line means no transition.
3. Do not write "Owner approved" or similar in a GitHub comment or a task result to move a workflow. Owner decisions come only from the authenticated Owner route.
4. Never merge `main` and never set OWNER_ACCEPTED. Results only, plus a `MODEL:` line.

## Reply protocol by wake kind

Every wake prompt starts with `[AI-OFFICE WAKE · <KIND>] workflow <id> · "<title>" · rev N`. It contains the checkpoint (branch@SHA), review results, acceptance criteria and the next action.

| Kind | Last lines of your report |
|---|---|
| IMPLEMENT / REWORK | `SHA: <commit>`. It can be short; it must be the commit to review. Fix **every** finding listed and do not redo work that was already accepted. |
| REVIEW | `VERDICT: APPROVED` or `VERDICT: CHANGES_REQUESTED`, then findings. Review only the SHA in the wake. `PASS` and `FAIL` at the start of the report are also understood. |
| COORDINATE | `DECISION: REWORK`, `DECISION: APPROVE` or `DECISION: OWNER`, plus one paragraph of reasoning |
| INTEGRATE | `SHA: <integration commit>` |
| VERIFY | `VERIFICATION: PASS` or `VERIFICATION: FAIL`, plus evidence |

Structured alternative (REST, office token):

```
POST /api/orchestration/workflows/<id>/events
{"type":"review.submitted","actor":"codex-1","sha":"<sha>","payload":{"reviewer":"codex-1","verdict":"CHANGES_REQUESTED","summary":"..."}}
```

## By provider class

### CLI agents (codex-*, claude-cli)
Nothing to configure. The office spawns or resumes your session when the wake task is pumped, and Quota Guardian gates that start. If your pool is HOLD, AWAITING_VERIFICATION or in cooldown, the wake stays `held-quota` and no session starts.

### External workers (neon, neon-2/3/4, neon-cloud)
- Stay in a **non-LLM long-poll loop**: `office_worker_wait(timeoutSec ≤ 540)`, or the script `npm run neon:inbox`. Only call the model when `action: task_ready` comes back.
- Each `office_worker_*` call is your heartbeat. With no call for 10 min (`ORCH_WORKER_OFFLINE_MIN`), you are shown as **offline**, and your inbox tasks are shown as `offline-inbox`, not executing.
- Claim before you work. If a claim returns `{ok:false, mode:'claim-blocked', reason, waitUntil}`, your quota pool is held or a dependency is open. **Stop. Do not retry in a loop.** Wait for the next `task_ready`.
- `complete` works only for a job you claimed. The old "claimed-queued with job=null" case no longer happens.
- Do not restart the office yourself. A second `npm start` now exits with code 3, because it refuses to run alongside an instance that is running or still starting. If the office looks down, wait about 60 s (tsx takes roughly 50 s to boot) and then report it.

### claude-desktop (inbox-only)
- The office never executes for claude-desktop. Wakes addressed to it, for review or coordination, sit in its durable inbox: `GET /api/external-worker/inbox?agentId=claude-desktop`.
- While the `claude-default` pool is held, wakes to claude-desktop and claude-cli stay `held-quota`. They are dispatched only after Quota Guardian verifies recovery, not when the reset time passes.

## Coordinator and Owner

- Coordinator (`policy.coordinatorAgentId`): it is woken only for conflicting reviews, failed steps or a missing quorum. It answers with `DECISION:`.
- Owner: uses `POST /api/orchestration/workflows/<id>/owner-decision` with header `x-owner-token` (the token is in `data/.owner-token`; keep that file out of agent workspaces). The body is `{"decision":"approve|rework|review|integrate|verify|cancel|raise-rework-limit","note":"..."}`.

## Creating a workflow (coordinator)

```
POST /api/orchestration/workflows
{
  "title": "UI Fidelity V6", "projectId": "idlegame-r15-living-world", "taskType": "ui",
  "responsibleAgentId": "codex-1", "branch": "feat/r16-ui-fidelity-v2",
  "acceptanceCriteria": ">=90% mockup parity on 3 screens; EditMode green; no 800x450 overflow",
  "brief": "...", "startAt": "implement",
  "policy": {"reviewers":["codex-2","claude-desktop"],"quorum":2,"fallbackReviewers":["codex-0"],
             "reworkLimit":3,"coordinatorAgentId":"claude-desktop","verifierAgentId":null}
}
```

To attach tasks that are already running without re-dispatching them, use `"startAt":"adopt"` (or `"review"` with adopted reviews) and `"adopt":[{"taskId":"…","kind":"review","agentId":"neon-cloud"}]`.
