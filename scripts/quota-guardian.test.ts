import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  parseAgyUsageJson,
  parseClaudeRateLimitInfo,
  parseClaudeStatuslineSnapshot,
  parseCodexAppServerRateLimitsOutput,
  QuotaGuardian,
  readCodexLocalTelemetry,
  resolvePoolForAgent,
  taskRequiresUnityOwner,
} from '../src/quotaGuardian.ts';
import type { Agent } from '../src/types.ts';

function makeAgent(partial: Partial<Agent> & Pick<Agent, 'id' | 'provider'>): Agent {
  return {
    name: partial.id,
    role: 'worker',
    departmentId: 'eng',
    model: partial.model ?? null,
    baseUrl: partial.baseUrl ?? null,
    apiKey: null,
    cwd: null,
    permissionMode: 'auto',
    systemPrompt: '',
    color: '#000',
    avatar: '🤖',
    createdAt: 0,
    ...partial,
  };
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('1. 5h window <= 10% triggers HOLD and blocks dispatch', () => {
  const dir = makeTempDir('qg-5h-');
  try {
    let now = Date.parse('2026-12-11T14:30:00+07:00');
    const qg = new QuotaGuardian({ statePath: join(dir, 'qg.json'), nowFn: () => now });
    const claude = makeAgent({ id: 'claude-desktop', provider: 'external-worker', model: 'claude-desktop-interactive' });
    qg.syncAgents([claude]);

    qg.recordObservation({
      poolId: 'claude-default',
      source: 'owner-report',
      confidence: 'observed',
      windows: [{ windowId: '5h', windowMinutes: 300, remainingPct: 9, usedPct: 91, resetAt: now + 3600_000 }],
    });

    const d = qg.canDispatch(claude);
    assert.equal(d.allowed, false);
    assert.equal(d.state, 'HOLD');
    assert.equal(d.shouldFailover, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('2. Weekly window <= 10% triggers HOLD even when 5h window is 85%', () => {
  const dir = makeTempDir('qg-weekly-');
  try {
    const now = Date.parse('2026-12-11T14:30:00+07:00');
    const qg = new QuotaGuardian({ statePath: join(dir, 'qg.json'), nowFn: () => now });
    const codex0 = makeAgent({ id: 'codex-0', provider: 'codex', model: 'gpt-6.2-sol' });
    qg.syncAgents([codex0]);

    qg.recordObservation({
      poolId: resolvePoolForAgent(codex0).poolId,
      source: 'codex-local-rollout',
      confidence: 'verified-telemetry',
      windows: [
        { windowId: '5h', windowMinutes: 300, remainingPct: 85, usedPct: 15, resetAt: now + 3600_000 },
        { windowId: 'weekly', windowMinutes: 10080, remainingPct: 8, usedPct: 92, resetAt: now + 86400_000 },
      ],
    });

    const d = qg.canDispatch(codex0);
    assert.equal(d.allowed, false);
    assert.equal(d.state, 'HOLD');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('3. Shared pool groups claude-desktop + claude-cli and blocks circular failover inside depleted pool', () => {
  const dir = makeTempDir('qg-shared-');
  try {
    const now = Date.parse('2026-12-11T14:30:00+07:00');
    const qg = new QuotaGuardian({ statePath: join(dir, 'qg.json'), nowFn: () => now });
    const claudeDesktop = makeAgent({ id: 'claude-desktop', provider: 'external-worker', model: 'claude-desktop-interactive' });
    const claudeCli = makeAgent({ id: 'claude-cli', provider: 'claude-code', model: 'auto' });
    const codex0 = makeAgent({ id: 'codex-0', provider: 'codex', model: 'gpt-6.2-sol' });
    qg.syncAgents([claudeDesktop, claudeCli, codex0]);

    assert.equal(resolvePoolForAgent(claudeDesktop).poolId, 'claude-default');
    assert.equal(resolvePoolForAgent(claudeCli).poolId, 'claude-default');
    assert.equal(qg.sharesQuotaPool(claudeDesktop, claudeCli), true);
    assert.equal(qg.sharesQuotaPool(claudeDesktop, codex0), false);

    qg.recordObservation({
      poolId: 'claude-default',
      source: 'owner-report',
      windows: [{ windowId: '5h', windowMinutes: 300, remainingPct: 10, usedPct: 90, resetAt: now + 3600_000 }],
    });

    assert.equal(qg.canDispatch(claudeDesktop).allowed, false);
    assert.equal(qg.canDispatch(claudeCli).allowed, false);

    // Failover must skip claude-cli (same pool) and select independent codex-0
    const pick = qg.selectEligibleFailover(claudeDesktop, [claudeDesktop, claudeCli, codex0], {
      id: 't1', title: 'Code refactor', prompt: 'Refactor helper',
    }, { triedAgentIds: new Set(['claude-desktop']) });
    assert.equal(pick.agent?.id, 'codex-0');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('4. UNKNOWN and STALE are surfaced explicitly and NEVER treated as 100% NORMAL', () => {
  const dir = makeTempDir('qg-unknown-stale-');
  try {
    let now = Date.parse('2026-12-11T14:00:00+07:00');
    const qg = new QuotaGuardian({ statePath: join(dir, 'qg.json'), nowFn: () => now, config: { staleAfterMs: 10 * 60_000 } });
    const neon = makeAgent({ id: 'neon', provider: 'external-worker', model: 'gemini-4-hydrogen-high' });
    qg.syncAgents([neon]);

    // Never observed -> UNKNOWN (not NORMAL/100%)
    let d = qg.canDispatch(neon);
    assert.equal(d.state, 'UNKNOWN');
    assert.equal(d.allowed, true); // reactive fallback allowed, explicitly labeled UNKNOWN

    // Observe 60% -> NORMAL, then advance past staleAfterMs -> STALE
    qg.recordObservation({
      poolId: resolvePoolForAgent(neon).poolId,
      source: 'manual',
      windows: [{ windowId: '5h', windowMinutes: 300, remainingPct: 60, usedPct: 40, resetAt: now + 3600_000 }],
    });
    assert.equal(qg.canDispatch(neon).state, 'NORMAL');

    now += 15 * 60_000;
    d = qg.canDispatch(neon);
    assert.equal(d.state, 'STALE');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('5. Real Claude 11% rest-until-15:30 case: held before 15:30, AWAITING_VERIFICATION at 15:30, resumes only after verified recovery', () => {
  const dir = makeTempDir('qg-claude-1530-');
  try {
    let now = Date.parse('2026-12-11T14:30:00+07:00');
    const resetAt = Date.parse('2026-12-11T15:30:00+07:00');
    const qg = new QuotaGuardian({ statePath: join(dir, 'qg.json'), nowFn: () => now });
    const claudeDesktop = makeAgent({ id: 'claude-desktop', provider: 'external-worker', model: 'claude-desktop-interactive' });
    const claudeCli = makeAgent({ id: 'claude-cli', provider: 'claude-code', model: 'auto' });
    qg.syncAgents([claudeDesktop, claudeCli]);

    // Real current state: 11% remaining (5h), resting until 15:30 ICT
    qg.recordObservation({
      poolId: 'claude-default',
      source: 'owner-observed-2026-12-11',
      confidence: 'observed',
      observedAt: now,
      resetAt,
      proactiveHoldUntil: resetAt,
      holdReason: 'Claude 5h quota at 11% — resting until 15:30 ICT + verified recovery',
      windows: [{ windowId: '5h', windowMinutes: 300, remainingPct: 11, usedPct: 89, resetAt }],
    });

    // At 14:45 -> MUST stay held (no wakeup before 15:30!)
    now = Date.parse('2026-12-11T14:45:00+07:00');
    assert.equal(qg.canDispatch(claudeDesktop).allowed, false);
    assert.equal(qg.canDispatch(claudeCli).allowed, false);
    assert.equal(qg.canDispatch(claudeDesktop).state, 'HOLD');

    // At 15:31 -> Clock passed 15:30, MUST NOT blindly resume -> AWAITING_VERIFICATION!
    now = Date.parse('2026-12-11T15:31:00+07:00');
    const afterReset = qg.canDispatch(claudeDesktop);
    assert.equal(afterReset.allowed, false);
    assert.equal(afterReset.state, 'AWAITING_VERIFICATION');

    // Verified recovery after 15:30 with 95% remaining -> resumes NORMAL!
    qg.recordObservation({
      poolId: 'claude-default',
      source: 'post-reset-verified',
      confidence: 'observed',
      observedAt: now,
      verifiedRecovery: true,
      windows: [{ windowId: '5h', windowMinutes: 300, remainingPct: 95, usedPct: 5, resetAt: now + 5 * 3600_000 }],
    });
    const resumed = qg.canDispatch(claudeDesktop);
    assert.equal(resumed.allowed, true);
    assert.equal(resumed.state, 'NORMAL');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('6. Hysteresis: recovering from HOLD to 15% stays HOLD; recovering to 25% (>20%) resumes', () => {
  const dir = makeTempDir('qg-hysteresis-');
  try {
    const now = Date.parse('2026-12-11T14:30:00+07:00');
    const qg = new QuotaGuardian({ statePath: join(dir, 'qg.json'), nowFn: () => now });
    const codex0 = makeAgent({ id: 'codex-0', provider: 'codex', model: 'gpt-6.2-sol' });
    qg.syncAgents([codex0]);

    const codexPoolId = resolvePoolForAgent(codex0).poolId;
    qg.recordObservation({
      poolId: codexPoolId,
      source: 'telemetry',
      windows: [{ windowId: '5h', windowMinutes: 300, remainingPct: 9, usedPct: 91, resetAt: now + 3600_000 }],
    });
    assert.equal(qg.canDispatch(codex0).state, 'HOLD');

    // 15% is >10% but <=20% resume threshold -> stays HOLD!
    qg.recordObservation({
      poolId: codexPoolId,
      source: 'telemetry',
      windows: [{ windowId: '5h', windowMinutes: 300, remainingPct: 15, usedPct: 85, resetAt: now + 3600_000 }],
    });
    assert.equal(qg.canDispatch(codex0).allowed, false);
    assert.equal(qg.canDispatch(codex0).state, 'HOLD');

    // 25% is >20% resume threshold -> resumes into CAUTION!
    qg.recordObservation({
      poolId: codexPoolId,
      source: 'telemetry',
      windows: [{ windowId: '5h', windowMinutes: 300, remainingPct: 25, usedPct: 75, resetAt: now + 3600_000 }],
    });
    const d = qg.canDispatch(codex0);
    assert.equal(d.allowed, true);
    assert.equal(d.state, 'CAUTION');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('7. Restart-safe persistence preserves holds, checkpoints, worktree leases & audit log', () => {
  const dir = makeTempDir('qg-restart-');
  try {
    const statePath = join(dir, 'qg.json');
    const now = Date.parse('2026-12-11T14:30:00+07:00');
    const resetAt = Date.parse('2026-12-11T15:30:00+07:00');
    const qg1 = new QuotaGuardian({ statePath, nowFn: () => now });
    const claude = makeAgent({ id: 'claude-desktop', provider: 'external-worker', model: 'claude-desktop-interactive' });
    qg1.syncAgents([claude]);
    qg1.recordObservation({
      poolId: 'claude-default',
      source: 'owner-report',
      resetAt,
      proactiveHoldUntil: resetAt,
      windows: [{ windowId: '5h', windowMinutes: 300, remainingPct: 11, usedPct: 89, resetAt }],
    });
    qg1.acquireWorktreeLease('C:\\work\\game-worktrees\\r15-integrated-living-world', 'task-123', 'neon');
    qg1.saveCheckpoint({
      taskId: 'task-123',
      originalAgentId: 'claude-desktop',
      fromAgentId: 'claude-desktop',
      toAgentId: 'neon',
      poolId: 'claude-default',
      branch: 'feat/r15-integrated-living-world',
      sha: '497cae6b',
      diffSummary: 'clean',
      testsStatus: '95/95 PASS',
      nextAction: 'Continue verification',
      unityOwnerRequired: true,
      worktreePath: 'C:\\work\\game-worktrees\\r15-integrated-living-world',
    });

    // Simulate full process restart
    const qg2 = new QuotaGuardian({ statePath, nowFn: () => now });
    assert.equal(qg2.canDispatch(claude).allowed, false);
    assert.equal(qg2.canDispatch(claude).state, 'HOLD');
    assert.equal(qg2.getCheckpoint('task-123')?.sha, '497cae6b');
    assert.equal(qg2.canAcquireWorktreeLease('C:\\work\\game-worktrees\\r15-integrated-living-world', 'task-999', 'codex-0'), false);
    assert.equal(qg2.canAcquireWorktreeLease('C:\\work\\game-worktrees\\r15-integrated-living-world', 'task-123', 'neon'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('8. Unity-owner guard & no eligible agent -> WAIT_QUOTA', () => {
  const dir = makeTempDir('qg-unity-wait-');
  try {
    const now = Date.parse('2026-12-11T14:30:00+07:00');
    const qg = new QuotaGuardian({ statePath: join(dir, 'qg.json'), nowFn: () => now });
    const claude = makeAgent({ id: 'claude-desktop', provider: 'external-worker', model: 'claude-desktop-interactive' });
    const codex0 = makeAgent({ id: 'codex-0', provider: 'codex', model: 'gpt-6.2-sol' });
    qg.syncAgents([claude, codex0]);

    const unityTask = { id: 'u1', title: 'Run Unity.exe EditMode & Windows Player Build', prompt: 'Verify Unity gate' };
    assert.equal(taskRequiresUnityOwner(unityTask), true);

    // codex-0 is NOT an authorized Unity owner -> must return null (WAIT_QUOTA), never transfer Unity authority
    const pick = qg.selectEligibleFailover(claude, [claude, codex0], unityTask, {
      triedAgentIds: new Set(['claude-desktop']),
      authorizedUnityOwnerIds: new Set(['claude-desktop', 'neon']),
    });
    assert.equal(pick.agent, null);
    assert.match(pick.reason, /WAIT_QUOTA/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('9. Reactive rate-limit sets HARD_LIMIT & manual override CANNOT bypass HARD_LIMIT; isolated Codex accounts stay independent', () => {
  const dir = makeTempDir('qg-hard-limit-');
  const prevHomes = process.env.CODEX_HOMES_DIR;
  try {
    // Case A: isolated per-agent CODEX_HOME -> codex-0 and codex-1 are independent pools
    const homesDir = join(dir, 'CodexHomes');
    mkdirSync(join(homesDir, 'codex-0'), { recursive: true });
    mkdirSync(join(homesDir, 'codex-1'), { recursive: true });
    process.env.CODEX_HOMES_DIR = homesDir;

    const now = Date.parse('2026-12-11T14:30:00+07:00');
    const qg = new QuotaGuardian({ statePath: join(dir, 'qg.json'), nowFn: () => now });
    const codex0 = makeAgent({ id: 'codex-0', provider: 'codex', model: 'gpt-6.2-sol' });
    const codex1 = makeAgent({ id: 'codex-1', provider: 'codex', model: 'gpt-6.2-sol@medium' });
    const neon0 = makeAgent({ id: 'neon', provider: 'external-worker', model: 'gemini-4-hydrogen-high' });
    const neon2 = makeAgent({ id: 'neon-2', provider: 'external-worker', model: 'gemini-4-hydrogen-high' });
    qg.syncAgents([codex0, codex1, neon0, neon2]);

    assert.equal(resolvePoolForAgent(codex0).poolId, 'codex:codex-0');
    assert.equal(resolvePoolForAgent(codex1).poolId, 'codex:codex-1');
    assert.equal(resolvePoolForAgent(neon0).poolId, 'antigravity:neon');
    assert.equal(resolvePoolForAgent(neon0).accountTier, 'ultra');
    assert.equal(resolvePoolForAgent(neon2).poolId, 'antigravity:neon-2');
    assert.equal(resolvePoolForAgent(neon2).accountTier, 'pro');

    qg.recordReactiveRateLimit(codex0, '429 Too Many Requests: try again in 2h', 2 * 3600_000, false);
    assert.equal(qg.canDispatch(codex0).state, 'HARD_LIMIT');
    // codex-1 has its own independent account -> NOT hard-limited when codex-0 hits 429
    assert.notEqual(qg.canDispatch(codex1).state, 'HARD_LIMIT');

    const res = qg.setManualOverride('codex:codex-0', 'owner', 'urgent', 30);
    assert.equal(res.ok, false);
    assert.match(res.error ?? '', /hard provider limit/i);
    assert.equal(qg.canDispatch(codex0).allowed, false);
  } finally {
    if (prevHomes === undefined) delete process.env.CODEX_HOMES_DIR;
    else process.env.CODEX_HOMES_DIR = prevHomes;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('10. Active critical write/build guard & Dry-run mode', () => {
  const dir = makeTempDir('qg-dryrun-');
  try {
    const now = Date.parse('2026-12-11T14:30:00+07:00');
    const qg = new QuotaGuardian({ statePath: join(dir, 'qg.json'), nowFn: () => now, config: { dryRun: true } });
    const claude = makeAgent({ id: 'claude-desktop', provider: 'external-worker', model: 'claude-desktop-interactive' });
    qg.syncAgents([claude]);

    qg.markCriticalSection('build-task-1', true);
    assert.equal(qg.isInCriticalSection('build-task-1'), true);
    qg.markCriticalSection('build-task-1', false);
    assert.equal(qg.isInCriticalSection('build-task-1'), false);

    qg.recordObservation({
      poolId: 'claude-default',
      source: 'test',
      windows: [{ windowId: '5h', windowMinutes: 300, remainingPct: 8, usedPct: 92, resetAt: now + 3600_000 }],
    });
    const d = qg.canDispatch(claude);
    assert.equal(d.allowed, true);
    assert.equal(d.dryRunBypassed, true);
    assert.match(d.reason, /DRY-RUN/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('11. Official Codex local rollout telemetry reader parses 5h & weekly rate_limits with zero LLM calls', () => {
  const dir = makeTempDir('qg-codex-tel-');
  try {
    const dayDir = join(dir, '2026', '12', '11');
    mkdirSync(dayDir, { recursive: true });
    const rollout = join(dayDir, 'rollout-2026-12-11T14-00-00-test.jsonl');
    const event = {
      timestamp: '2026-12-11T07:20:00.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        rate_limits: {
          primary: { used_percent: 12.5, window_minutes: 300, resets_at: 1796990000 },
          secondary: { used_percent: 4.0, window_minutes: 10080, resets_at: 1797500000 },
        },
      },
    };
    writeFileSync(rollout, JSON.stringify(event) + '\n', 'utf8');

    const snap = readCodexLocalTelemetry(dir);
    assert.ok(snap);
    assert.equal(snap.windows.length, 2);
    assert.equal(snap.windows[0].windowId, '5h');
    assert.equal(snap.windows[0].remainingPct, 87.5);
    assert.equal(snap.windows[1].windowId, 'weekly');
    assert.equal(snap.windows[1].remainingPct, 96);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('12. Official agy usage --json parser extracts live 5h & weekly remaining percentages (zero LLM calls)', () => {
  const sample = JSON.stringify({
    status: 'SUCCESS',
    num_turns: 0,
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.3249596, reset_time: '2026-12-12T22:27:22Z' },
              { id: 'gemini-5h', window: '5h', remaining_fraction: 0.9470361, reset_time: '2026-12-11T10:24:07Z' },
            ],
          },
        ],
      },
    },
  });
  const snap = parseAgyUsageJson(sample, 1796975400000);
  assert.ok(snap);
  assert.equal(snap.source, 'agy-cli:usage');
  assert.equal(snap.windows.length, 2);
  assert.equal(snap.windows[0].windowId, 'weekly');
  assert.equal(snap.windows[0].remainingPct, 32.5);
  assert.equal(snap.windows[1].windowId, '5h');
  assert.equal(snap.windows[1].remainingPct, 94.7);
});

test('13. Official codex app-server account/rateLimits/read parser extracts live 5h & weekly windows (zero LLM calls)', () => {
  const sample = [
    '{"id":1,"result":{"userAgent":"petrichor-quota-guardian/1.0"}}',
    '{"id":2,"result":{"ordinaryUsageAllowed":true,"rateLimits":{"limitId":"codex","primary":{"usedPercent":14,"windowDurationMins":300,"resetsAt":1796985377},"secondary":{"usedPercent":6,"windowDurationMins":10080,"resetsAt":1797509942}}}}',
  ].join('\n');
  const snap = parseCodexAppServerRateLimitsOutput(sample, 1796975400000);
  assert.ok(snap);
  assert.equal(snap.source, 'codex-app-server:account/rateLimits/read');
  assert.equal(snap.windows.length, 2);
  assert.equal(snap.windows[0].windowId, '5h');
  assert.equal(snap.windows[0].remainingPct, 86);
  assert.equal(snap.windows[1].windowId, 'weekly');
  assert.equal(snap.windows[1].remainingPct, 94);
});

test('Claude: UNKNOWN pool lets claude-desktop and claude-cli dispatch (not treated as 100%)', () => {
  const dir = makeTempDir('qg-cl-unknown-');
  try {
    const now = Date.parse('2026-12-12T12:00:00+07:00');
    const qg = new QuotaGuardian({ statePath: join(dir, 'qg.json'), nowFn: () => now, config: { enableCliPolling: false, claudeStatuslineFile: join(dir, 'none.json') } });
    const desk = makeAgent({ id: 'claude-desktop', provider: 'external-worker', model: 'claude-desktop-interactive' });
    const cli = makeAgent({ id: 'claude-cli', provider: 'claude-code', model: 'auto' });
    qg.syncAgents([desk, cli]);
    qg.recordObservation({ poolId: 'claude-default', source: 'live-session-ok', confidence: 'observed', verifiedRecovery: true, hardLimited: false });
    for (const a of [desk, cli]) { const d = qg.canDispatch(a, { id: 't-' + a.id, title: 'x', prompt: 'x' }); assert.equal(d.allowed, true); assert.equal(d.state, 'UNKNOWN'); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Claude: SDK rate_limit_event rejected → HARD_LIMIT to exact reset; allowed after reset verifies', () => {
  const dir = makeTempDir('qg-cl-sdk-');
  try {
    let now = Date.parse('2026-12-12T12:00:00+07:00');
    const qg = new QuotaGuardian({ statePath: join(dir, 'qg.json'), nowFn: () => now, config: { enableCliPolling: false, claudeStatuslineFile: join(dir, 'none.json') } });
    const cli = makeAgent({ id: 'claude-cli', provider: 'claude-code', model: 'auto' });
    qg.syncAgents([cli]);
    const reset = Math.floor((now + 2 * 3600_000) / 1000);
    qg.observeClaudeRateLimitEvent(cli, { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.42, resetsAt: reset });
    assert.equal(qg.canDispatch(cli).state, 'NORMAL');
    qg.observeClaudeRateLimitEvent(cli, { status: 'rejected', rateLimitType: 'five_hour', resetsAt: reset });
    let d = qg.canDispatch(cli, { id: 't1', title: 'x', prompt: 'x' });
    assert.equal(d.allowed, false); assert.equal(d.state, 'HARD_LIMIT'); assert.equal(d.waitUntil, reset * 1000);
    // reactive error with a shorter parsed wait never shortens the exact reset
    qg.recordReactiveRateLimit(cli, 'Claude AI usage limit reached', 15 * 60_000);
    assert.equal(qg.hardResetAtFor(cli), reset * 1000);
    // an 'allowed' event before the reset never clears the hard limit
    qg.observeClaudeRateLimitEvent(cli, { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.1 });
    assert.equal(qg.canDispatch(cli).state, 'HARD_LIMIT');
    now = reset * 1000 + 60_000;
    qg.observeClaudeRateLimitEvent(cli, { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.03, resetsAt: Math.floor((now + 5 * 3600_000) / 1000) });
    d = qg.canDispatch(cli, { id: 't2', title: 'x', prompt: 'x' });
    assert.equal(d.allowed, true); assert.equal(d.state, 'NORMAL');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Claude fallback: after reset exactly one real task verifies; success resumes, no probe', () => {
  const dir = makeTempDir('qg-cl-first-');
  try {
    let now = Date.parse('2026-12-12T12:00:00+07:00');
    const qg = new QuotaGuardian({ statePath: join(dir, 'qg.json'), nowFn: () => now, config: { enableCliPolling: false, claudeStatuslineFile: join(dir, 'none.json') } });
    const desk = makeAgent({ id: 'claude-desktop', provider: 'external-worker', model: 'claude-desktop-interactive' });
    const cli = makeAgent({ id: 'claude-cli', provider: 'claude-code', model: 'auto' });
    qg.syncAgents([desk, cli]);
    qg.recordReactiveRateLimit(cli, "You've hit your limit · resets 3pm", 90 * 60_000);
    assert.equal(qg.canDispatch(desk, { id: 'a', title: 'x', prompt: 'x' }).allowed, false, 'shared pool held');
    now += 91 * 60_000; // reset passed, no telemetry
    assert.equal(qg.canDispatch(cli).allowed, false, 'task-less checks never take the slot');
    assert.equal(qg.canDispatch(cli, { id: 'v1', title: 'x', prompt: 'x' }).allowed, true, 'first real task is the verification run');
    assert.equal(qg.canDispatch(cli, { id: 'v1', title: 'x', prompt: 'x' }).allowed, true, 're-check of the same task stays allowed');
    assert.equal(qg.canDispatch(desk, { id: 'v2', title: 'x', prompt: 'x' }).allowed, false, 'only one verification run at a time');
    // failure without a limit frees the slot for the next real task
    qg.releaseVerificationRun('v1');
    assert.equal(qg.canDispatch(desk, { id: 'v2', title: 'x', prompt: 'x' }).allowed, true);
    assert.equal(qg.recordSuccessfulRun(desk, 'v2'), true);
    const after = qg.canDispatch(cli, { id: 'n', title: 'x', prompt: 'x' });
    assert.equal(after.allowed, true); assert.notEqual(after.state, 'AWAITING_VERIFICATION');
    // a new limit during the verification run re-holds the pool
    qg.recordReactiveRateLimit(cli, 'rate limit', 30 * 60_000);
    assert.equal(qg.canDispatch(cli, { id: 'n2', title: 'x', prompt: 'x' }).state, 'HARD_LIMIT');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Claude statusline snapshot: documented fields parsed; fresh snapshot polled, stale ignored', () => {
  const dir = makeTempDir('qg-cl-sl-');
  try {
    let now = Date.parse('2026-12-12T12:00:00+07:00');
    const file = join(dir, 'claude-rate-limits.json');
    const snap = (obs: number, used5: number, used7: number) => JSON.stringify({ observedAt: obs, rate_limits: { five_hour: { used_percentage: used5, resets_at: Math.floor((obs + 3600_000) / 1000) }, seven_day: { used_percentage: used7, resets_at: Math.floor((obs + 86400_000) / 1000) } } });
    const p = parseClaudeStatuslineSnapshot(snap(now, 23.5, 41.2), now)!;
    assert.equal(p.windows.length, 2); assert.equal(p.windows[0].remainingPct, 76.5); assert.equal(p.windows[0].resetAt, Math.floor((now + 3600_000) / 1000) * 1000);
    assert.equal(parseClaudeStatuslineSnapshot('{"model":{}}', now), null, 'API-key sessions carry no rate_limits');
    assert.equal(parseClaudeRateLimitInfo({ status: 'allowed', rateLimitType: 'seven_day', utilization: 55 })!.window!.usedPct, 55, 'accepts 0..100 too');
    const qg = new QuotaGuardian({ statePath: join(dir, 'qg.json'), nowFn: () => now, config: { enableCliPolling: false, claudeStatuslineFile: file } });
    const cli = makeAgent({ id: 'claude-cli', provider: 'claude-code', model: 'auto' });
    qg.syncAgents([cli]);
    writeFileSync(file, snap(now - 2 * 3600_000, 10, 10));
    qg.pollLegitimateSources();
    assert.equal(qg.canDispatch(cli).state, 'UNKNOWN', 'stale snapshot is not telemetry');
    writeFileSync(file, snap(now - 60_000, 95, 40));
    qg.pollLegitimateSources();
    const d = qg.canDispatch(cli, { id: 't', title: 'x', prompt: 'x' });
    assert.equal(d.state, 'HOLD'); assert.equal(d.allowed, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Async quota polling: bounded concurrency, non-overlapping single-flight mutex, and responsive event loop', async () => {
  const dir = makeTempDir('qg-async-poll-');
  try {
    let active = 0;
    let maxActive = 0;
    let totalCalls = 0;
    const delay = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
    const mkSnap = (src: string, nowMs: number) => ({
      observedAt: nowMs,
      windows: [{ windowId: '5h', windowMinutes: 300, remainingPct: 82, usedPct: 18, resetAt: nowMs + 3600_000 }],
      resetAt: nowMs + 3600_000,
      source: src,
    });
    const probe = async (src: string, nowMs: number) => {
      active++;
      totalCalls++;
      if (active > maxActive) maxActive = active;
      await delay(80);
      active--;
      return mkSnap(src, nowMs);
    };

    const qg = new QuotaGuardian({
      statePath: join(dir, 'qg.json'),
      config: { enableCliPolling: true, pollConcurrency: 2 },
      cliProbeHooks: {
        codex: (pool, nowMs) => probe(`mock-codex:${pool.poolId}`, nowMs),
        agyCli: (nowMs) => probe('mock-agy:neon', nowMs),
        agyWsl: (pool, nowMs) => probe(`mock-wsl:${pool.poolId}`, nowMs),
      },
    });
    qg.syncAgents([
      makeAgent({ id: 'codex-0', provider: 'codex', model: 'gpt-5' }),
      makeAgent({ id: 'codex-1', provider: 'codex', model: 'gpt-5' }),
      makeAgent({ id: 'codex-2', provider: 'codex', model: 'gpt-5' }),
      makeAgent({ id: 'neon', provider: 'gemini', model: 'gemini-pro' }),
      makeAgent({ id: 'neon-2', provider: 'gemini', model: 'gemini-pro' }),
      makeAgent({ id: 'neon-3', provider: 'gemini', model: 'gemini-pro' }),
    ]);

    // Verify event loop stays responsive while async probes are running
    let timerTicks = 0;
    const heartbeat = setInterval(() => { timerTicks++; }, 20);

    // Fire 3 overlapping poll cycles simultaneously -> must coalesce into 1 cycle (no overlap)
    const [r1, r2, r3] = await Promise.all([
      qg.pollLegitimateSourcesAsync(),
      qg.pollLegitimateSourcesAsync(),
      qg.pollLegitimateSourcesAsync(),
    ]);
    clearInterval(heartbeat);

    assert.equal(r1.coalesced, undefined, 'first cycle executes');
    assert.equal(r2.coalesced, true, 'overlapping second cycle coalesces');
    assert.equal(r3.coalesced, true, 'overlapping third cycle coalesces');
    assert.ok(maxActive >= 1 && maxActive <= 2, `bounded concurrency violated: maxActive=${maxActive}`);
    assert.ok(timerTicks >= 4, `event loop blocked during async polling: only ${timerTicks} timer ticks`);

    const callsAfterFirst = totalCalls;
    assert.ok(callsAfterFirst >= 4 && callsAfterFirst <= 6, `expected single cycle probes (4..6), got ${callsAfterFirst}`);

    // Second sequential cycle after completion must run normally (mutex released)
    const r4 = await qg.pollLegitimateSourcesAsync();
    assert.equal(r4.coalesced, undefined);
    assert.equal(totalCalls, callsAfterFirst * 2, 'second sequential cycle executes cleanly');
    assert.equal(qg.isPolling(), false, 'polling flag cleared after completion');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Claude recovery regression: expired 0% 5h window never resurrects HARD_LIMIT after recordSuccessfulRun', () => {
  const dir = makeTempDir('qg-cl-expired-');
  try {
    let now = Date.parse('2026-12-12T13:00:00+07:00');
    const qg = new QuotaGuardian({ statePath: join(dir, 'qg.json'), nowFn: () => now, config: { enableCliPolling: false, claudeStatuslineFile: join(dir, 'none.json') } });
    const desk = makeAgent({ id: 'claude-desktop', provider: 'external-worker', model: 'claude-desktop-interactive' });
    const cli = makeAgent({ id: 'claude-cli', provider: 'claude-code', model: 'auto' });
    qg.syncAgents([desk, cli]);

    // 1. Weekly window healthy (46%), 5h window hits rejected (0%) resetting in 2h
    const reset5h = Math.floor((now + 2 * 3600_000) / 1000);
    const resetWk = Math.floor((now + 5 * 86400_000) / 1000);
    qg.observeClaudeRateLimitEvent(cli, { status: 'allowed', rateLimitType: 'seven_day', utilization: 0.54, resetsAt: resetWk });
    qg.observeClaudeRateLimitEvent(cli, { status: 'rejected', rateLimitType: 'five_hour', resetsAt: reset5h });
    assert.equal(qg.canDispatch(desk, { id: 't1', title: 'x', prompt: 'x' }).state, 'HARD_LIMIT');

    // 2. Move past 5h reset, run real verification task on claude-desktop, succeed
    now = reset5h * 1000 + 10 * 60_000;
    assert.equal(qg.canDispatch(desk, { id: 'v1', title: 'x', prompt: 'x' }).allowed, true);
    assert.equal(qg.recordSuccessfulRun(desk, 'v1'), true);

    // Must NOT bounce back into HARD_LIMIT from the expired 0% 5h window!
    const after = qg.canDispatch(desk, { id: 't2', title: 'x', prompt: 'x' });
    assert.equal(after.allowed, true);
    assert.notEqual(after.state, 'HARD_LIMIT');
    assert.equal(after.state, 'NORMAL');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('Per-pool disabledPools (UNMANAGED): clears stale HARD_LIMIT, never blocks dispatch, survives restart', () => {
  const dir = makeTempDir('qg-unmanaged-');
  try {
    const now = Date.parse('2026-12-12T23:55:00+07:00');
    const statePath = join(dir, 'qg.json');
    const desk = makeAgent({ id: 'claude-desktop', provider: 'external-worker', model: 'claude-desktop-interactive' });
    const cli = makeAgent({ id: 'claude-cli', provider: 'claude-code', model: 'auto' });

    const qg = new QuotaGuardian({ statePath, nowFn: () => now, config: { enableCliPolling: false, claudeStatuslineFile: join(dir, 'none.json') } });
    qg.syncAgents([desk, cli]);
    qg.recordReactiveRateLimit(cli, 'stale rate limit', 5 * 86400_000);
    assert.equal(qg.canDispatch(desk, { id: 't1', title: 'x', prompt: 'x' }).state, 'HARD_LIMIT');

    // Disable quota management for claude-default
    qg.updateConfig({ disabledPools: ['claude-default'] }, 'owner');
    const d1 = qg.canDispatch(desk, { id: 't2', title: 'x', prompt: 'x' });
    assert.equal(d1.allowed, true);
    assert.equal(d1.state, 'UNMANAGED');
    assert.equal(d1.shouldFailover, false);

    // Subsequent SDK/reactive events do not re-block unmanaged pool
    qg.observeClaudeRateLimitEvent(cli, { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.floor((now + 3600_000) / 1000) });
    qg.recordReactiveRateLimit(cli, 'rate limit', 3600_000);
    assert.equal(qg.canDispatch(cli, { id: 't3', title: 'x', prompt: 'x' }).allowed, true);
    assert.equal(qg.canDispatch(cli, { id: 't3', title: 'x', prompt: 'x' }).state, 'UNMANAGED');

    // Restart persistence
    const qg2 = new QuotaGuardian({ statePath, nowFn: () => now, config: { enableCliPolling: false, claudeStatuslineFile: join(dir, 'none.json') } });
    qg2.syncAgents([desk, cli]);
    const d2 = qg2.canDispatch(desk, { id: 't4', title: 'x', prompt: 'x' });
    assert.equal(d2.allowed, true);
    assert.equal(d2.state, 'UNMANAGED');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
