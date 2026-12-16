# Quota Guardian: Claude pool telemetry (zero LLM calls)

Pool `claude-default`, shared by claude-desktop and claude-cli. Before this change, `pollLegitimateSources()` had no Claude source, so the pool stayed in AWAITING_VERIFICATION after the reset the Owner reported on 12-11.

## Sources, in priority order
1. **Agent SDK `rate_limit_event`.** This is official and typed: `SDKRateLimitEvent` / `SDKRateLimitInfo` in `@anthropic-ai/claude-agent-sdk`. The SDK streams it during every real claude-cli run, so it adds no calls. `src/adapters/claudeCode.ts` forwards it through `ctx.reportRateLimit`, and `QuotaGuardian.observeClaudeRateLimitEvent` handles it.
   - `status: rejected` → HARD_LIMIT until the exact `resetsAt`. A later error with a shorter parsed wait never shortens that reset.
   - `allowed` / `allowed_warning` → 5h, weekly, weekly-opus or weekly-sonnet windows from `utilization` (a 0..1 fraction; 0..100 is also accepted).
   - An `allowed` event seen after the reset counts as verified recovery. One seen before the reset never clears the limit.
2. **Statusline snapshot (opt-in).** Claude Code documents `rate_limits.five_hour|seven_day.used_percentage` (0..100) and `resets_at` (epoch seconds) in the statusline stdin JSON, for Pro, Max and Ultra plans, after the session's first API response. `scripts/claude-statusline-quota.mjs` writes only those fields to `data/claude-rate-limits.json`, and the poller reads that file. A snapshot older than `staleAfterMs` (30 min) is ignored.
   - **The Owner has to enable it.** The office never edits `~/.claude/settings.json`. Add this to the settings:
     `"statusLine": {"type":"command","command":"node \"<AI-Office-2-Root>/scripts/claude-statusline-quota.mjs\""}`.
     It is the only source that also covers Claude Desktop and interactive CLI usage outside the office.
3. **Fallback without numbers.** A rate-limit error from a Claude run sets HARD_LIMIT. The reset time comes from `|<epoch>`, `resets 3pm`, `resets at 3:30pm`, `resets in 1h 20m` or an ISO time in the error text. The office's cooldown uses the later of the parsed reset and the known reset.
   - After the reset, the pool moves to AWAITING_VERIFICATION. **Exactly one real queued task** is let through as the verification run: `canDispatch` with a task holds the `verificationRun` slot for 45 minutes. Checks without a task stay blocked.
   - When that task succeeds, `recordSuccessfulRun` records a verified recovery. If it fails for another reason, the slot is released. A new limit holds the pool again.
   - No probe call is ever made.

## Not used
- `query().usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET()` (the data behind `/usage`). The SDK marks it unstable, and it needs a live SDK session.
- Scraping claude.ai or the user's cookies, and undocumented OAuth endpoints.

## States
UNKNOWN allows dispatch (it is never treated as 100%). HOLD, HARD_LIMIT and AWAITING_VERIFICATION block dispatch, except for the single verification run on a Claude pool.

## The "Kiểm tra" button (manual check per pool)
Endpoint: `POST /api/quota-guardian/check/:poolId` (requires the office token). On the dashboard, the Quota Guardian table has a "Kiểm tra" column showing the current %, the age of the reading ("cách đây N phút") and the button.

| Pool | Source | Cost per click |
|---|---|---|
| codex:* | `codex app-server` `account/rateLimits/read` for that pool's CODEX_HOME, falling back to rollout logs | 0 tokens |
| antigravity:neon | `agy usage --json` (Windows) | 0 tokens |
| antigravity:neon-2/3/4/cloud | `wsl -d <distro> agy usage --json` | 0 tokens |
| local-lmstudio | local hardware, UNLIMITED | 0 tokens |
| claude-default | 1) statusline snapshot: 0 tokens. 2) If there is no fresh snapshot, and only after the Owner confirms: **one minimal haiku request**, then its `rate_limit_event` is read | about 20 tokens (a small part of the Claude quota) |
| a pool with no official source | none: shows "không hỗ trợ", never a guessed value | 0 |

Safeguards on the Claude probe:
- The body must be `{probe:true, confirm:"spend-quota"}`, and the dashboard asks with `confirm()` first.
- At least 10 minutes between probes (`manualProbeCooldownMs`) and at most 4 per UTC day (`manualProbeDailyCap`).
- Blocked while the pool is HARD_LIMIT or on a hold, until the reset time.
- Disabled in dry-run, and only one probe can run at a time. The slot is reserved before anything is spent.
- A rejected result keeps the pool held. A success after the reset counts as verified recovery.
- Only `src/quotaCheck.ts` calls the SDK for this, and only that route calls `src/quotaCheck.ts`. No timer, poller or workflow does.
