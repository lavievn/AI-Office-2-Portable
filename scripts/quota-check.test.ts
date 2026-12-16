import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { QuotaGuardian } from '../src/quotaGuardian.ts';
import { QuotaChecker, PROBE_CONFIRM, type ClaudeProbeRunner } from '../src/quotaCheck.ts';
import type { Agent } from '../src/types.ts';

function agent(p: Partial<Agent> & Pick<Agent, 'id' | 'provider'>): Agent {
  return { name: p.id, role: 'worker', departmentId: 'eng', model: p.model ?? null, baseUrl: p.baseUrl ?? null, apiKey: null, cwd: null,
    permissionMode: 'auto', systemPrompt: '', color: '#000', avatar: '🤖', createdAt: 0, ...p } as Agent;
}

/** Mock provider: counts real "LLM calls" and replays scripted SDK messages. */
function mockRunner(script: () => any[]) {
  const r = { calls: 0, run: (async function* (_s: AbortSignal) { r.calls++; for (const m of script()) yield m; }) as ClaudeProbeRunner };
  return r;
}

function setup(now: { t: number }, extra: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qcheck-'));
  const statusFile = join(dir, 'claude-rate-limits.json');
  const qg = new QuotaGuardian({ statePath: join(dir, 'qg.json'), nowFn: () => now.t,
    config: { enableCliPolling: false, codexSessionsDir: join(dir, 'codex-sessions'), claudeStatuslineFile: statusFile, ...extra } });
  qg.syncAgents([
    agent({ id: 'claude-desktop', provider: 'external-worker', model: 'claude-desktop-interactive' }),
    agent({ id: 'claude-cli', provider: 'claude-code', model: 'auto' }),
    agent({ id: 'codex-0', provider: 'codex' }),
  ]);
  return { dir, statusFile, qg, done: () => rmSync(dir, { recursive: true, force: true }) };
}

const allowedEvent = (util: number, resetSec: number) => ({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', utilization: util, resetsAt: resetSec } });
const success = { type: 'result', subtype: 'success', is_error: false, total_cost_usd: 0.0004, usage: { input_tokens: 20, output_tokens: 2 } };

test('Kiểm tra: Codex uses its zero-token source; a pool without an official source says "không hỗ trợ"', async () => {
  const now = { t: Date.parse('2026-12-12T13:00:00+07:00') };
  const { qg, done } = setup(now);
  try {
    const runner = mockRunner(() => [success]);
    const chk = new QuotaChecker(qg, runner.run);
    const codexPool = qg.getDashboardSnapshot().pools.find((p: any) => p.providerFamily === 'codex') as any;
    const c = await chk.check(codexPool.poolId);
    assert.equal(c.supported, true); assert.equal(c.method, 'telemetry'); assert.match(c.costNote, /^0 token/);
    qg.recordObservation({ poolId: 'relay:mystery', source: 'x', confidence: 'observed' });
    const u = await chk.check('relay:mystery');
    assert.equal(u.supported, false); assert.equal(u.method, 'unsupported'); assert.match(u.costNote, /không hỗ trợ/);
    assert.equal(u.minRemainingPct, null, 'never guesses a value');
    assert.equal(runner.calls, 0);
  } finally { done(); }
});

test('Claude: fresh statusline snapshot answers the click at 0 token; probe never runs', async () => {
  const now = { t: Date.parse('2026-12-12T13:00:00+07:00') };
  const { qg, statusFile, done } = setup(now);
  try {
    writeFileSync(statusFile, JSON.stringify({ observedAt: now.t - 30_000, rate_limits: { five_hour: { used_percentage: 40, resets_at: Math.floor((now.t + 3600_000) / 1000) } } }));
    const runner = mockRunner(() => [success]);
    const r = await new QuotaChecker(qg, runner.run).check('claude-default', { probe: true, confirm: PROBE_CONFIRM });
    assert.equal(r.method, 'statusline'); assert.equal(r.updated, true); assert.equal(r.minRemainingPct, 60);
    assert.equal(runner.calls, 0, 'statusline first: no spend');
  } finally { done(); }
});

test('Claude probe: only on explicit confirm, exactly one call, then cooldown and daily cap', async () => {
  const now = { t: Date.parse('2026-12-12T13:00:00+07:00') };
  const { qg, done } = setup(now, { manualProbeDailyCap: 2 });
  try {
    const runner = mockRunner(() => [allowedEvent(0.3, Math.floor((now.t + 4 * 3600_000) / 1000)), success]);
    const chk = new QuotaChecker(qg, runner.run);
    const plain = await chk.check('claude-default');
    assert.equal(plain.method, 'statusline'); assert.equal(plain.updated, false); assert.equal(plain.probeAvailable?.allowed, true);
    await assert.rejects(chk.check('claude-default', { probe: true }), (e: any) => e.statusCode === 400, 'needs confirm');
    assert.equal(runner.calls, 0);
    const r = await chk.check('claude-default', { probe: true, confirm: PROBE_CONFIRM });
    assert.equal(runner.calls, 1); assert.equal(r.method, 'probe'); assert.equal(r.probe?.rateLimitEvents, 1);
    assert.equal(r.state, 'NORMAL'); assert.equal(r.minRemainingPct, 70); assert.match(r.costNote, /1 minimal haiku request \(~22 tokens/);
    now.t += 5 * 60_000;
    await assert.rejects(chk.check('claude-default', { probe: true, confirm: PROBE_CONFIRM }), (e: any) => e.statusCode === 429 && /cooldown/.test(e.message));
    now.t += 6 * 60_000;
    await chk.check('claude-default', { probe: true, confirm: PROBE_CONFIRM });
    now.t += 11 * 60_000;
    await assert.rejects(chk.check('claude-default', { probe: true, confirm: PROBE_CONFIRM }), (e: any) => e.statusCode === 429 && /daily cap/.test(e.message));
    assert.equal(runner.calls, 2);
  } finally { done(); }
});

test('Claude probe respects Quota Guardian: HARD_LIMIT blocks until reset; a rejected result keeps the pool held', async () => {
  const now = { t: Date.parse('2026-12-12T13:00:00+07:00') };
  const { qg, done } = setup(now);
  try {
    const cli = agent({ id: 'claude-cli', provider: 'claude-code', model: 'auto' });
    const reset = Math.floor((now.t + 3600_000) / 1000);
    qg.observeClaudeRateLimitEvent(cli, { status: 'rejected', rateLimitType: 'five_hour', resetsAt: reset });
    const runner = mockRunner(() => [{ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'seven_day', resetsAt: reset + 86_400 } },
      { type: 'result', subtype: 'error_during_execution', is_error: true, result: 'usage limit reached' }]);
    const chk = new QuotaChecker(qg, runner.run);
    await assert.rejects(chk.check('claude-default', { probe: true, confirm: PROBE_CONFIRM }), (e: any) => e.statusCode === 429 && /HARD_LIMIT/.test(e.message));
    assert.equal(runner.calls, 0, 'no spend while hard-limited');
    now.t = reset * 1000 + 60_000;
    const r = await chk.check('claude-default', { probe: true, confirm: PROBE_CONFIRM });
    assert.equal(runner.calls, 1); assert.equal(r.state, 'HARD_LIMIT', 'rejected result keeps the pool held');
    assert.equal(qg.hardResetAtFor(cli), (reset + 86_400) * 1000);
  } finally { done(); }
});

test('Claude probe after reset with success verifies recovery; no automatic path ever probes', async () => {
  const now = { t: Date.parse('2026-12-12T13:00:00+07:00') };
  const { qg, done } = setup(now);
  try {
    const cli = agent({ id: 'claude-cli', provider: 'claude-code', model: 'auto' });
    qg.recordReactiveRateLimit(cli, 'rate limit', 30 * 60_000);
    const runner = mockRunner(() => [success]);
    const chk = new QuotaChecker(qg, runner.run);
    // timers and pollers run for 6 hours: zero probe calls
    for (let i = 0; i < 72; i++) { now.t += 5 * 60_000; qg.pollLegitimateSources(); }
    assert.equal(runner.calls, 0);
    assert.equal(qg.canDispatch(cli).state, 'AWAITING_VERIFICATION');
    const r = await chk.check('claude-default', { probe: true, confirm: PROBE_CONFIRM });
    assert.equal(runner.calls, 1); assert.equal(r.probe?.ok, true);
    assert.notEqual(qg.canDispatch(cli).state, 'AWAITING_VERIFICATION', 'real successful request verified recovery');
  } finally { done(); }
});
