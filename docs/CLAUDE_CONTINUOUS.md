# Claude continuous development

Opt-in completion-driven continuation of the existing Office queue, authorized
by Owner to implement incremental work aligned with the current game direction
without asking for approval at every ordinary step. It is independent of the
ChatGPT monitoring task: no ChatGPT automation or AI heartbeat is created.

## Operation

Authenticated `office_continuous_control` takes `action=start`, an explicit
`project_id`, and `config` with `leadAgentId`, `reviewerAgentId`, `agentIds`, and
`brief`. Optional `seedTaskIds` adopt completed work for initial review;
`expiresAt` is epoch milliseconds and at most 72 hours from start. Defaults:
100 lead turns, 250 total tracked tasks, 100M locally recorded Claude tokens
from `usageSince` (default start time). Set `usageSince` to the actual experiment
start to include earlier Office usage. These limits bound this run; provider
remaining balance/expiry is not measured, and in-flight usage may exceed a cap.

`office_continuous_status({project_id})` returns the durable state, pending
completion evidence and Supervisor mailbox. `office_status` includes a compact
summary. `action=stop` stops new dispatch; running tasks finish normally.
`action=answer` with `question_id` and `answer` adds changed evidence and wakes
the Lead once. Read-only MCP mode hides/blocks control and retains status.

The queue lifecycle is:

1. A worker completes or fails; the controller records its terminal fingerprint.
2. Changed results are batched into one Lead task. Duplicate events deduplicate.
   Results arriving during an active Lead turn remain pending until it finishes.
3. Lead inspects actual diff/SHA/tests and independent reviewer evidence, records
   technical acceptance through `accept_task`, and dispatches further useful work
   through `assign_task`. It need not ask Owner for each aligned incremental step.
4. Worker implementation defaults to the configured independent reviewer. The
   Lead sees that review result through the same completion mechanism.
5. If Lead has no useful dispatch and no new evidence remains, it parks. Finishing
   a planning turn never triggers an infinite chain of more planning turns.

There is no idle LLM polling. Startup reconciles missed terminal events from
SQLite. Dispatch receipts persist with task inserts atomically before queueing;
replaying a request returns the same task. Lead turns start at depth zero so the
ordinary delegation-depth cap does not end an otherwise valid development run.

## Scope and working rules

Continuous tasks use only the explicit Claude Code roster, each agent's isolated
cwd, and a fresh Claude session per task. Smart routing, auto-failover, queue
rebalance and external peer stealing are disabled for these tasks. Existing
generic Office tasks retain their current behavior. Resting Codex/Neon agents
and xingchiapi workers are not implicitly re-enabled.

Lead assignments require explicit project_id, stable work_key and attempt:
1 is initial work, 2 and 3 are the two allowed repair/review rounds. A repair
requires the preceding terminal, unaccepted attempt. Renaming work to bypass
this limit is prohibited. A repeated key with changed contents fails closed.
Only Lead dispatches additional work; worker-to-worker delegation is blocked.

Technical `accepted=approved` is available only to Lead for another agent's done
task in this run, with a concrete evidence note and completed independent review
when configured. It is not OWNER_ACCEPTED, a merge gate or proof that the evidence
claim is true: Lead must inspect it. No approval keyword in a model report is
automatically trusted as Owner acceptance.

The configured brief records the latest Owner authorization. Normal scoped
development covers code, story design, feature design and authorized asset work.
Meaningful direction changes or conflicts with confirmed rules park the affected
track while unrelated useful work continues. Existing bans on automatic merges,
Governance edits, real saves, force pushes and releases remain. This feature is
not an OS sandbox or a semantic firewall around a Claude session with broad tool
permissions; it supplies explicit instructions, deterministic queue controls and
audit evidence. Review actual diffs before integration.

## Asking ChatGPT

Claude can use `ask_supervisor(question_id, question, context)` to write an
idempotent, durable question with evidence, alternatives and a recommendation.
The reply explicitly reports `delivery=office_mailbox`. Without a configured
route it reports `chatDelivery=not_configured`. With `supervisorChat` configured,
it reports `chatDelivery=pending_chrome_action` and the exact `chatTarget`.
ChatGPT can also read the mailbox and answer through MCP.
Other work continues while waiting; there is no LLM polling for answers.

Owner subsequently chose the existing **ACK test** conversation as the Chrome
channel: `https://chatgpt.com/c/6b0a65a3-4ae4-83ec-b425-1943aa3564ed`.
The smoke-test question and `ACK_CLAUDE_CHROME_OK` reply were independently read
back from that conversation. The configured Lead may use its connected Chrome
MCP to send a recorded question once, verify exact conversation identity, and
read the reply. Browser use must be serialized with creative's Flow work.
This is a model-operated Chrome route; the mailbox function does not send the
message, and routing metadata never claims successful delivery. Desktop chat
automation and quota-free responses are not claimed. This does not restore the
stopped ChatGPT monitoring task. Advice from ChatGPT does not grant new Owner
authority. The durable mailbox remains the fallback if Chrome is unavailable.

## Rollout

Developed independently from the earlier read/design-only AGD-72 proposal. Do not
merge the earlier proposal's delegation/write prohibitions into this continuous
implementation without reconciling the different scopes.

Apply only reviewed hunks to the local deployment, preserve existing uncommitted
changes and keep a rollback copy. Typecheck the combined deployment. Do not
restart while a task is running. Loading changed TypeScript requires a restart
or another supported loader; merely committing the PR does not enable the loop.
Preserve .env, database, credentials, MCP URLs, Funnel mapping and worker roster.
Only then enable the exact project/Claude roster and seed completed task IDs.
Verify a real Lead task starts and actual worker completions wake it before
claiming the continuous development loop has been observed end to end.

Offline tests use in-memory SQLite and real Office queue methods without model
adapters/watchers, plus an ephemeral authenticated HTTP bridge. They cover event
deduplication, no idle self-loop, explicit roster, review/repair gates, receipt
rollback, startup reconciliation, mailbox answers, read-only scope, expiry and
operational bounds. Run:

```text
node node_modules/typescript/bin/tsc --noEmit
node node_modules/tsx/dist/cli.mjs --test scripts/continuous-development.test.ts scripts/local-routing.test.ts scripts/local-benchmark.test.mjs scripts/cross-development.test.ts
git diff --check
```
