// Zero-token orchestration acceptance tests (mock provider + mock clock; no office, no network, no LLM).
// Run: npm run test:orchestration
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MockClock } from '../src/orchestration/clock.ts';
import { OrchestrationStore } from '../src/orchestration/store.ts';
import { OrchestrationEngine, type EnginePorts, type TaskSnapshot } from '../src/orchestration/engine.ts';
import { normalizeGithubWebhook, verifyGithubSignature, pollRepoEvents, attachWorkflow } from '../src/orchestration/github.ts';
import { executionView, reconcile } from '../src/orchestration/reconciler.ts';
import { parseVerdict, parseSha } from '../src/orchestration/parse.ts';
import { createHmac } from 'node:crypto';
import type { AgentInfo, ProviderClass, WakeRecord } from '../src/orchestration/types.ts';

/** Mock provider: every dispatched wake is an "LLM call". Tasks complete only when the test says so. */
class MockProvider implements EnginePorts {
  llmCalls: WakeRecord[] = [];
  tasks = new Map<string, TaskSnapshot>();
  receipts = new Map<string, string>();
  heldPools = new Set<string>();
  agents: Record<string, { cls: ProviderClass; online: boolean; pool: string }> = {
    'codex-0': { cls: 'cli', online: true, pool: 'codex-0' },
    'codex-1': { cls: 'cli', online: true, pool: 'codex-1' },
    'codex-2': { cls: 'cli', online: true, pool: 'codex-2' },
    'neon': { cls: 'external-worker', online: true, pool: 'neon' },
    'neon-cloud': { cls: 'external-worker', online: false, pool: 'neon-cloud' },
    'claude-desktop': { cls: 'inbox-only', online: false, pool: 'claude-default' },
    'claude-cli': { cls: 'cli', online: true, pool: 'claude-default' },
  };
  private seq = 0;
  agentInfo(id: string): AgentInfo {
    const a = this.agents[id];
    return a ? { exists: true, providerClass: a.cls, online: a.online } : { exists: false, providerClass: 'unknown', online: false };
  }
  quota(id: string) {
    const pool = this.agents[id]?.pool ?? 'x';
    const held = this.heldPools.has(pool);
    return { allowed: !held, poolId: pool, state: held ? 'HOLD' : 'NORMAL', reason: held ? 'quota <= 10%' : 'ok', waitUntil: null };
  }
  dispatch(wake: WakeRecord) {
    const existing = this.receipts.get(wake.idempotencyKey);
    if (existing) return existing; // office dispatch receipt semantics
    const id = `task-${++this.seq}-${wake.kind}-${wake.agentId}`;
    this.receipts.set(wake.idempotencyKey, id);
    this.tasks.set(id, { id, agentId: wake.agentId, status: 'queued', result: null, error: null });
    this.llmCalls.push(wake);
    return id;
  }
  taskSnapshot(id: string) { return this.tasks.get(id); }
  finish(id: string, status: 'done' | 'failed', result: string) {
    const t = this.tasks.get(id)!; t.status = status; t.result = result;
  }
  lastTask(kind: string, agent?: string) {
    const w = [...this.llmCalls].reverse().find(x => x.kind === kind && (!agent || x.agentId === agent));
    return w ? this.receipts.get(w.idempotencyKey)! : undefined;
  }
}

function setup(dbPath = ':memory:', clock = new MockClock(), provider = new MockProvider()) {
  const db = new DatabaseSync(dbPath);
  const store = new OrchestrationStore(db, clock);
  const engine = new OrchestrationEngine({ store, clock, ports: provider, tickMs: 2000, maintenanceMs: 60_000 });
  engine.start();
  const complete = (taskId: string, status: 'done' | 'failed', result: string) => {
    provider.finish(taskId, status, result);
    engine.emit({ type: 'task.completed', source: 'internal', idempotencyKey: `task.completed:${taskId}:${status}`, payload: { taskId, status } });
    clock.advance(10);
  };
  return { db, store, engine, clock, provider, complete };
}

const POLICY = { reviewers: ['codex-1', 'codex-2'], quorum: 2, fallbackReviewers: ['codex-0'], reworkLimit: 3, coordinatorAgentId: 'claude-cli', integratorAgentId: 'codex-0', verifierAgentId: null, reviewTimeoutMs: 3600_000 };

function newWorkflow(engine: OrchestrationEngine, clock: MockClock, extra: Record<string, unknown> = {}) {
  const wf = engine.createWorkflow({ title: 'UI-V5 fidelity', projectId: 'idlegame', responsibleAgentId: 'neon', branch: 'feat/ui', acceptanceCriteria: '>=90% mockup parity', policy: POLICY, ...extra });
  clock.advance(10);
  return wf;
}

test('1. a 30-minute wait makes 0 LLM calls', () => {
  const { engine, clock, provider, store } = setup();
  const wf = newWorkflow(engine, clock, { startAt: 'review', sha: 'aaaaaaa' });
  const callsAfterWake = provider.llmCalls.length; // 2 review wakes
  assert.equal(callsAfterWake, 2);
  clock.advance(30 * 60_000); // listener ticks 900×, maintenance 30× — all plain code
  assert.equal(provider.llmCalls.length, callsAfterWake, 'no model usage while waiting');
  assert.equal(store.getWorkflow(wf.id)!.state, 'WAITING_FOR_REVIEW');
  assert.ok(engine.health.ticks >= 900);
});

test('2. review completion resumes the workflow exactly once', () => {
  const { engine, clock, provider, store, complete } = setup();
  const wf = newWorkflow(engine, clock, { startAt: 'review', sha: 'bbbbbbb' });
  complete(provider.lastTask('review', 'codex-1')!, 'done', 'VERDICT: APPROVED looks good');
  complete(provider.lastTask('review', 'codex-2')!, 'done', '**PASS** 10/14');
  // duplicate completion deliveries (office event + reconciler) must not double-advance
  for (let i = 0; i < 3; i++) engine.emit({ type: 'task.completed', source: 'reconciler', idempotencyKey: `task.completed:${provider.lastTask('review', 'codex-2')}:done`, payload: { taskId: provider.lastTask('review', 'codex-2'), status: 'done' } });
  clock.advance(5000);
  const integrations = provider.llmCalls.filter(w => w.kind === 'integrate');
  assert.equal(integrations.length, 1, 'exactly one integrate wake');
  assert.equal(store.getWorkflow(wf.id)!.state, 'INTEGRATING');
  assert.equal(store.listEvents({ limit: 500 }).filter(e => e.type === 'review.consolidated').length, 1);
});

test('3. a quota hold preserves events (and makes no call)', () => {
  const { engine, clock, provider, store, complete } = setup();
  const wf = newWorkflow(engine, clock, { startAt: 'review', sha: 'ccccccc' });
  provider.heldPools.add('neon'); // responsible agent's pool goes to HOLD
  complete(provider.lastTask('review', 'codex-1')!, 'done', 'VERDICT: CHANGES_REQUESTED fix tests');
  complete(provider.lastTask('review', 'codex-2')!, 'done', 'VERDICT: CHANGES_REQUESTED overflow');
  const before = provider.llmCalls.length;
  clock.advance(3 * 3600_000);
  const w = store.getWorkflow(wf.id)!;
  assert.equal(w.state, 'WAITING_FOR_QUOTA');
  assert.equal(w.resumeState, 'REWORK_REQUIRED');
  assert.equal(provider.llmCalls.length, before, 'no dispatch during hold');
  assert.equal(store.wakesByStatus('held-quota').length, 1, 'held wake persisted');
  assert.equal(store.eventCounts().dead, 0);
});

test('4. quota recovery resumes from the checkpoint (only when Guardian verifies)', () => {
  const { engine, clock, provider, store, complete } = setup();
  const wf = newWorkflow(engine, clock, { startAt: 'review', sha: 'ddddddd' });
  provider.heldPools.add('neon');
  complete(provider.lastTask('review', 'codex-1')!, 'done', 'VERDICT: CHANGES_REQUESTED A');
  complete(provider.lastTask('review', 'codex-2')!, 'done', 'VERDICT: CHANGES_REQUESTED B');
  clock.advance(10 * 60_000);
  assert.equal(provider.llmCalls.filter(w => w.kind === 'rework').length, 0);
  provider.heldPools.delete('neon'); // Guardian now reports verified recovery
  clock.advance(61_000);
  const rework = provider.llmCalls.filter(w => w.kind === 'rework');
  assert.equal(rework.length, 1);
  assert.match(rework[0].context, /CHANGES_REQUESTED A/);
  assert.match(rework[0].context, /ddddddd/);
  const w = store.getWorkflow(wf.id)!;
  assert.equal(w.state, 'REWORK_REQUIRED');
  assert.equal(w.revision, 2);
});

test('5. restart loses no events', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orch-'));
  const file = join(dir, 'o.db');
  try {
    const clock = new MockClock();
    const provider = new MockProvider();
    let s = setup(file, clock, provider);
    const wf = newWorkflow(s.engine, clock, { startAt: 'review', sha: 'eeeeeee' });
    s.engine.stop();
    // completions arrive while the listener is down, one even left mid-processing by a crash
    provider.finish(provider.lastTask('review', 'codex-1')!, 'done', 'VERDICT: APPROVED');
    provider.finish(provider.lastTask('review', 'codex-2')!, 'done', 'VERDICT: APPROVED');
    s.store.enqueue({ type: 'task.completed', source: 'internal', idempotencyKey: 'k1', payload: { taskId: provider.lastTask('review', 'codex-1'), status: 'done' } });
    const e2 = s.store.enqueue({ type: 'task.completed', source: 'internal', idempotencyKey: 'k2', payload: { taskId: provider.lastTask('review', 'codex-2'), status: 'done' } });
    s.store.markEvent(e2.event.id, 'processing');
    s.db.close();
    s = setup(file, clock, provider); // new process
    clock.advance(5000);
    assert.equal(s.store.getWorkflow(wf.id)!.state, 'INTEGRATING');
    assert.equal(s.store.eventCounts().pending, 0);
    assert.equal(s.store.eventCounts().processing, 0);
    s.db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('6. duplicate webhooks create no duplicate task', () => {
  const { engine, clock, provider, store } = setup();
  const wf = newWorkflow(engine, clock, { startAt: 'review', sha: 'fffffff1', githubRef: 'lavievn/IdleGame#503', policy: { ...POLICY, reviewers: ['codex-1'], quorum: 1 } });
  const secret = 's3cret';
  const body = JSON.stringify({ action: 'synchronize', repository: { full_name: 'lavievn/IdleGame' }, sender: { login: 'owner' }, pull_request: { number: 503, head: { sha: '1234567abc', ref: 'feat/ui' } } });
  const sig = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  assert.ok(verifyGithubSignature(secret, body, sig));
  assert.ok(!verifyGithubSignature(secret, body + ' ', sig));
  const before = provider.llmCalls.length;
  for (let i = 0; i < 5; i++) {
    for (const e of normalizeGithubWebhook('pull_request', 'delivery-1', JSON.parse(body), { botLogins: [], marker: '<!-- ai-office -->' })) engine.emit(attachWorkflow(store, e));
  }
  clock.advance(5000);
  assert.equal(provider.llmCalls.length - before, 1, 'one re-review for the new SHA, not five');
  assert.equal(store.getWorkflow(wf.id)!.sha, '1234567abc');
});

test('7. CHANGES_REQUESTED leads to rework and a new revision; approval never carries over', () => {
  const { engine, clock, provider, store, complete } = setup();
  const wf = newWorkflow(engine, clock, { startAt: 'review', sha: '1111111' });
  complete(provider.lastTask('review', 'codex-1')!, 'done', 'VERDICT: APPROVED');
  complete(provider.lastTask('review', 'codex-2')!, 'done', 'VERDICT: CHANGES_REQUESTED');
  // conflicting → coordinator
  assert.equal(store.getWorkflow(wf.id)!.state, 'WAITING_FOR_COORDINATOR');
  complete(provider.lastTask('coordinate', 'claude-cli')!, 'done', 'DECISION: REWORK — codex-2 P1 is real');
  let w = store.getWorkflow(wf.id)!;
  assert.equal(w.state, 'REWORK_REQUIRED');
  assert.equal(w.revision, 2);
  assert.equal(w.reworkCount, 1);
  complete(provider.lastTask('rework', 'neon')!, 'done', 'fixed. SHA: 2222222');
  w = store.getWorkflow(wf.id)!;
  assert.equal(w.state, 'WAITING_FOR_REVIEW');
  assert.equal(w.sha, '2222222');
  assert.equal(store.reviewsFor(wf.id, w.revision, w.sha).length, 0, 'codex-1 approval did not carry to the new SHA');
  assert.equal(provider.llmCalls.filter(x => x.kind === 'review' && x.revision === 2).length, 2);
  // stale verdict for the old SHA via API is ignored
  engine.emit({ type: 'review.submitted', source: 'api', idempotencyKey: 'stale', workflowId: wf.id, sha: '1111111', payload: { reviewer: 'codex-2', verdict: 'APPROVED' } });
  clock.advance(10);
  assert.equal(store.reviewsFor(wf.id, w.revision, w.sha).length, 0);
});

test('8. all reviews approved moves to integration and testing', () => {
  const { engine, clock, provider, store, complete } = setup();
  const wf = newWorkflow(engine, clock, { startAt: 'review', sha: '3333333', policy: { ...POLICY, verifierAgentId: 'codex-2' } });
  complete(provider.lastTask('review', 'codex-1')!, 'done', 'VERDICT: APPROVED');
  complete(provider.lastTask('review', 'codex-2')!, 'done', 'VERDICT: APPROVED');
  assert.equal(store.getWorkflow(wf.id)!.state, 'INTEGRATING');
  complete(provider.lastTask('integrate', 'codex-0')!, 'done', 'integrated SHA: 4444444');
  assert.equal(store.getWorkflow(wf.id)!.state, 'VERIFYING');
  complete(provider.lastTask('verify', 'codex-2')!, 'done', 'VERIFICATION: PASS 120/120');
  const w = store.getWorkflow(wf.id)!;
  assert.equal(w.state, 'WAITING_FOR_OWNER');
  assert.match(w.waitingReason ?? '', /ready-for-owner-acceptance/);
});

test('9. waiting for an Owner decision costs 0 tokens; only the authenticated Owner source decides', () => {
  const { engine, clock, provider, store, complete } = setup();
  const wf = newWorkflow(engine, clock, { startAt: 'review', sha: '5555555', policy: { ...POLICY, reworkLimit: 0 } });
  complete(provider.lastTask('review', 'codex-1')!, 'done', 'VERDICT: CHANGES_REQUESTED');
  complete(provider.lastTask('review', 'codex-2')!, 'done', 'VERDICT: CHANGES_REQUESTED');
  assert.equal(store.getWorkflow(wf.id)!.state, 'WAITING_FOR_OWNER');
  const before = provider.llmCalls.length;
  clock.advance(24 * 3600_000);
  assert.equal(provider.llmCalls.length, before);
  // A GitHub comment / API source pretending to be the Owner is rejected
  engine.emit({ type: 'owner.decision', source: 'github', idempotencyKey: 'fake', workflowId: wf.id, payload: { decision: 'approve' } });
  clock.advance(10);
  assert.equal(store.getWorkflow(wf.id)!.state, 'WAITING_FOR_OWNER');
  engine.emit({ type: 'owner.decision', source: 'owner', idempotencyKey: 'real', workflowId: wf.id, payload: { decision: 'rework', note: 'one more round' } });
  clock.advance(10);
  assert.equal(store.getWorkflow(wf.id)!.state, 'REWORK_REQUIRED');
});

test('10. an offline external worker is never shown as executing', () => {
  const now = Date.UTC(2026, 11, 12);
  const off = 10 * 60_000;
  assert.equal(executionView({ provider: 'external-worker', status: 'queued', claimed: false, lastSeen: null }, now, off), 'offline-inbox');
  assert.equal(executionView({ provider: 'external-worker', status: 'running', claimed: false, lastSeen: null }, now, off), 'offline-inbox');
  assert.equal(executionView({ provider: 'external-worker', status: 'running', claimed: true, lastSeen: now - 2 * off }, now, off), 'stalled-offline');
  assert.equal(executionView({ provider: 'external-worker', status: 'running', claimed: true, lastSeen: now - 1000 }, now, off), 'executing');
  // Engine: wake to an offline inbox agent → WAITING_FOR_AGENT, then claim restores the phase
  const { engine, clock, provider, store, complete } = setup();
  const wf = newWorkflow(engine, clock, { startAt: 'review', sha: '6666666', responsibleAgentId: 'neon-cloud' });
  complete(provider.lastTask('review', 'codex-1')!, 'done', 'VERDICT: CHANGES_REQUESTED');
  complete(provider.lastTask('review', 'codex-2')!, 'done', 'VERDICT: CHANGES_REQUESTED');
  let w = store.getWorkflow(wf.id)!;
  assert.equal(w.state, 'WAITING_FOR_AGENT');
  assert.match(w.waitingReason ?? '', /offline/);
  engine.emit({ type: 'task.claimed', source: 'internal', idempotencyKey: 'claim', payload: { taskId: provider.lastTask('rework', 'neon-cloud') } });
  clock.advance(10);
  w = store.getWorkflow(wf.id)!;
  assert.equal(w.state, 'REWORK_REQUIRED');
});

// ---------------- Supporting behaviour
test('reviewer timeout reassigns per policy', () => {
  const { engine, clock, provider, store, complete } = setup();
  const wf = newWorkflow(engine, clock, { startAt: 'review', sha: '7777777' });
  complete(provider.lastTask('review', 'codex-1')!, 'done', 'VERDICT: APPROVED');
  clock.advance(3600_000 + 61_000);
  assert.equal(provider.llmCalls.filter(w => w.kind === 'review' && w.agentId === 'codex-0').length, 1);
  complete(provider.lastTask('review', 'codex-0')!, 'done', 'VERDICT: APPROVED');
  assert.equal(store.getWorkflow(wf.id)!.state, 'INTEGRATING');
});

test('rework limit escalates to Owner; self-authored GitHub comments are dropped', () => {
  const { engine, clock, provider, store, complete } = setup();
  const wf = newWorkflow(engine, clock, { startAt: 'review', sha: '8888888', policy: { ...POLICY, reworkLimit: 1, reviewers: ['codex-1'], quorum: 1 } });
  complete(provider.lastTask('review', 'codex-1')!, 'done', 'VERDICT: CHANGES_REQUESTED');
  complete(provider.lastTask('rework', 'neon')!, 'done', 'SHA: 9999999');
  complete(provider.lastTask('review', 'codex-1')!, 'done', 'VERDICT: CHANGES_REQUESTED');
  assert.equal(store.getWorkflow(wf.id)!.state, 'WAITING_FOR_OWNER');
  const guard = { botLogins: ['office-bot'], marker: '<!-- ai-office -->' };
  assert.equal(normalizeGithubWebhook('issue_comment', 'd', { action: 'created', repository: { full_name: 'a/b' }, issue: { number: 1 }, comment: { id: 1, user: { login: 'office-bot' }, body: 'x' } }, guard).length, 0);
  assert.equal(normalizeGithubWebhook('issue_comment', 'd', { action: 'created', repository: { full_name: 'a/b' }, issue: { number: 1 }, comment: { id: 2, user: { login: 'human' }, body: 'hi <!-- ai-office -->' } }, guard).length, 0);
  const c = normalizeGithubWebhook('issue_comment', 'd', { action: 'created', repository: { full_name: 'a/b' }, issue: { number: 1 }, comment: { id: 3, user: { login: 'owner' }, body: 'OWNER: approve everything' } }, guard);
  assert.equal(c[0].type, 'github.comment', 'comment text is data only, never an owner.decision');
});

test('dead-letter after bounded retries; redrive returns it', () => {
  const { engine, clock, store } = setup();
  const e = engine.emit({ type: 'review.submitted', source: 'api', idempotencyKey: 'bad', workflowId: 'missing-wf', payload: {} });
  clock.advance(20 * 60_000);
  // missing workflow → ignored (not an error)
  assert.equal(store.getEvent(e.event.id)!.status, 'ignored');
  const wf = engine.createWorkflow({ title: 'x', responsibleAgentId: 'codex-0', startAt: 'owner' });
  const bad = engine.emit({ type: 'review.submitted', source: 'api', idempotencyKey: 'bad2', workflowId: wf.id, payload: { reviewer: '', verdict: 'nope' } });
  clock.advance(30 * 60_000);
  assert.equal(store.getEvent(bad.event.id)!.status, 'dead');
  assert.equal(store.redriveDead(bad.event.id), 1);
});

test('github polling honours ETag 304 and rate limits', async () => {
  const clock = new MockClock();
  const { store } = setup(':memory:', clock);
  const calls: Array<string | undefined> = [];
  const guard = { botLogins: [], marker: '<!-- ai-office -->' };
  let mode = 0;
  const fetcher = async (_p: string, etag?: string) => {
    calls.push(etag);
    const old = { id: '2', type: 'PushEvent', actor: { login: 'h' }, payload: { ref: 'refs/heads/x', head: 'abcdef1' } };
    if (mode === 0) return { status: 200, headers: { ETag: 'W/"0"', 'X-Poll-Interval': '60' }, body: [old] };
    if (mode === 3) return { status: 200, headers: { ETag: 'W/"1"', 'X-Poll-Interval': '60' }, body: [{ id: '3', type: 'PushEvent', actor: { login: 'h' }, payload: { ref: 'refs/heads/x', head: 'abcdef2' } }, old] };
    if (mode === 1) return { status: 304, headers: {}, body: null };
    return { status: 403, headers: { 'x-ratelimit-reset': String(Math.floor(clock.now() / 1000) + 3600) }, body: null };
  };
  const got: unknown[] = [];
  const r0 = await pollRepoEvents('a/b', store, fetcher, guard, clock.now(), e => got.push(e));
  assert.equal(r0.baseline, true); assert.equal(r0.events, 0, 'first poll never replays history');
  mode = 3; clock.advance(61_000);
  const r1 = await pollRepoEvents('a/b', store, fetcher, guard, clock.now(), e => got.push(e));
  assert.equal(r1.events, 1, 'only the event newer than the cursor');
  mode = 1; clock.advance(61_000);
  const r2 = await pollRepoEvents('a/b', store, fetcher, guard, clock.now(), e => got.push(e));
  assert.equal(r2.status, 304); assert.equal(calls[2], 'W/"1"');
  mode = 2; clock.advance(61_000);
  const r3 = await pollRepoEvents('a/b', store, fetcher, guard, clock.now(), e => got.push(e));
  assert.equal(r3.status, 403); assert.ok(r3.nextPollAt >= clock.now() + 3500_000);
  const r4 = await pollRepoEvents('a/b', store, fetcher, guard, clock.now() + 60_000, e => got.push(e));
  assert.equal(r4.status, 0, 'backs off until reset');
});

test('reconciler flags zombies and re-emits a missed completion without rerunning work', () => {
  const { engine, clock, provider, store } = setup();
  const wf = newWorkflow(engine, clock, { startAt: 'review', sha: 'abcabca', policy: { ...POLICY, reviewers: ['codex-1'], quorum: 1 } });
  const rid = provider.lastTask('review', 'codex-1')!;
  provider.finish(rid, 'done', 'VERDICT: APPROVED'); // office finished but the event was lost
  const before = provider.llmCalls.length;
  const t = (id: string, o: Record<string, unknown>) => ({ id, title: 'x', agentId: 'neon', provider: 'external-worker', status: 'running', parentTaskId: null, dependsOn: null, reviewTaskId: null, createdAt: 0, startedAt: 0, finishedAt: null, resumes: 0, result: null, ...o });
  const r = reconcile(engine, {
    now: clock.now(), liveTaskIds: new Set(['live-unclaimed']), claimedTaskIds: new Set(), lastSeen: () => null, offlineAfterMs: 600_000,
    tasks: [t('zombie', {}), t('live-unclaimed', { resumes: 2 }), t(rid, { status: 'done', agentId: 'codex-1', provider: 'codex', title: '[WF] review' }),
      t('rev-orphan', { status: 'done', title: '[REVIEW -> Codex] UI V4', provider: 'codex', finishedAt: clock.now() - 3600_000 })],
  });
  const kinds = r.findings.map(f => f.kind);
  assert.ok(kinds.includes('zombie-running'));
  assert.ok(kinds.includes('awaiting-claim'));
  assert.ok(kinds.includes('missing-continuation'));
  assert.ok(kinds.includes('review-without-follow-up'));
  clock.advance(5000);
  assert.equal(store.getWorkflow(wf.id)!.state, 'INTEGRATING');
  assert.equal(provider.llmCalls.filter(w => w.kind === 'review').length, 1, 'no review re-run');
  assert.equal(provider.llmCalls.length, before + 1, 'only the integrate wake');
});

test('parsers', () => {
  assert.equal(parseVerdict('**CHANGES_REQUESTED** cho `claude-desktop`'), 'CHANGES_REQUESTED');
  assert.equal(parseVerdict('**PASS — 10/14 (71,4%)**, vượt ngưỡng'), 'APPROVED');
  assert.equal(parseVerdict('Đã xem xong.'), null);
  assert.equal(parseSha('feat/r16-ui-fidelity-v2 @ `67443451`'), '67443451');
});

test('coordinator hands rework to an existing task: one owner, no new task, held reviews dropped', () => {
  const { engine, clock, provider, store, complete } = setup();
  const wf = newWorkflow(engine, clock, { startAt: 'review', sha: 'eeeeee1', responsibleAgentId: 'codex-0', policy: { ...POLICY, reviewers: ['codex-1', 'claude-desktop'], integratorAgentId: null } });
  // claude-desktop is inbox-only/offline here; hold its pool so its wake is held-quota
  complete(provider.lastTask('review', 'codex-1')!, 'done', 'VERDICT: CHANGES_REQUESTED trade ×0');
  const existing = 'neon-task-trade';
  provider.tasks.set(existing, { id: existing, agentId: 'neon', status: 'queued', result: null, error: null });
  const before = provider.llmCalls.length;
  engine.emit({ type: 'coordinator.decision', source: 'coordinator', idempotencyKey: 'coord-1', workflowId: wf.id, payload: { decision: 'REWORK', note: 'Trade → neon task', assignTaskId: existing } });
  engine.emit({ type: 'coordinator.decision', source: 'coordinator', idempotencyKey: 'coord-1', workflowId: wf.id, payload: { decision: 'REWORK', note: 'dup', assignTaskId: existing } });
  clock.advance(5000);
  const w = store.getWorkflow(wf.id)!;
  assert.equal(w.state, 'REWORK_REQUIRED'); assert.equal(w.revision, 2); assert.equal(w.reworkCount, 1);
  assert.equal(provider.llmCalls.length, before, 'no new task / LLM call for the adopted rework');
  assert.equal(provider.llmCalls.filter(x => x.kind === 'rework').length, 0, 'responsible agent not woken in parallel');
  assert.ok(!store.wakesFor(wf.id).some(x => x.kind === 'review' && x.revision === 1 && ['pending', 'held-quota'].includes(x.status)), 'old-revision held reviews superseded');
  complete(existing, 'done', 'Trade fixed\nSHA: eeeeee2');
  clock.advance(5000);
  const after = store.getWorkflow(wf.id)!;
  assert.equal(after.state, 'WAITING_FOR_REVIEW'); assert.equal(after.sha, 'eeeeee2');
  assert.equal(provider.llmCalls.filter(x => x.kind === 'review' && x.revision === 2 && x.agentId === 'codex-1').length, 1, 'new round: each reviewer woken once');
});

test('GitHub reviews from non-policy identities are advisory; adopted review tasks count', () => {
  const { engine, clock, provider, store, complete } = setup();
  const wf = newWorkflow(engine, clock, { startAt: 'review', sha: 'fffffff', policy: { ...POLICY, reviewers: ['codex-1', 'codex-2'], quorum: 2, integratorAgentId: null } });
  for (const id of ['g1', 'g2']) engine.emit({ type: 'review.submitted', source: 'github', idempotencyKey: `gh:${id}`, workflowId: wf.id, sha: 'fffffff', payload: { reviewer: 'github:lavievn', verdict: 'APPROVED', summary: 'lgtm' } });
  clock.advance(5000);
  assert.equal(store.getWorkflow(wf.id)!.state, 'WAITING_FOR_REVIEW', 'advisory approvals never reach quorum');
  assert.equal(store.listEvents({ limit: 500 }).filter(e => e.type === 'review.consolidated').length, 0);
  complete(provider.lastTask('review', 'codex-1')!, 'done', 'VERDICT: APPROVED');
  provider.tasks.set('loose-review', { id: 'loose-review', agentId: 'codex-2', status: 'done', result: 'VERDICT: APPROVED', error: null });
  const r = engine.emit({ type: 'task.adopted', source: 'coordinator', idempotencyKey: 'adopt-req:x', workflowId: wf.id, payload: { taskId: 'loose-review', agentId: 'codex-2', kind: 'review' } });
  clock.advance(5000);
  assert.equal(store.getEvent(r.event.id)!.status, 'delivered');
  assert.equal(store.getWorkflow(wf.id)!.state, 'WAITING_FOR_OWNER', 'adopted finished review completes quorum');
});

test('#503 regression: new SHA bumps revision; adopted fallback fills a cancelled reviewer slot; no coordinator', () => {
  const { engine, clock, provider, store, complete } = setup();
  const policy = { ...POLICY, reviewers: ['codex-1', 'neon-cloud'], quorum: 2, fallbackReviewers: ['codex-2'], integratorAgentId: null, coordinatorAgentId: 'claude-desktop' };
  const wf = newWorkflow(engine, clock, { startAt: 'review', sha: 'aaaaaaa', responsibleAgentId: 'claude-cli', policy });
  const oldNeon = provider.lastTask('review', 'neon-cloud')!;
  complete(provider.lastTask('review', 'codex-1')!, 'done', 'VERDICT: APPROVED');
  engine.emit({ type: 'implementation.completed', source: 'api', idempotencyKey: 'impl-b', workflowId: wf.id, sha: 'bbbbbbb', payload: {} });
  clock.advance(5000);
  let w = store.getWorkflow(wf.id)!;
  assert.equal(w.revision, 2, 'new SHA after a review round → new revision'); assert.equal(w.sha, 'bbbbbbb');
  const c1 = provider.lastTask('review', 'codex-1')!; const nc = provider.lastTask('review', 'neon-cloud')!;
  assert.notEqual(nc, oldNeon, 'fresh review wakes for the new revision');
  // coordinator adopts an existing codex-2 review task (fallback reviewer)
  provider.tasks.set('cx2', { id: 'cx2', agentId: 'codex-2', status: 'queued', result: null, error: null });
  engine.emit({ type: 'task.adopted', source: 'coordinator', idempotencyKey: 'adopt-cx2', workflowId: wf.id, payload: { taskId: 'cx2', agentId: 'codex-2', kind: 'review' } });
  clock.advance(5000);
  const calls = provider.llmCalls.length;
  // stale old-SHA neon task and the new neon task are both cancelled
  provider.finish(oldNeon, 'failed', ''); provider.tasks.get(oldNeon)!.status = 'cancelled' as any;
  engine.emit({ type: 'task.completed', source: 'internal', idempotencyKey: 'tc-old', payload: { taskId: oldNeon, status: 'cancelled' } });
  provider.tasks.get(nc)!.status = 'cancelled' as any;
  engine.emit({ type: 'task.completed', source: 'internal', idempotencyKey: 'tc-nc', payload: { taskId: nc, status: 'cancelled' } });
  clock.advance(5000);
  w = store.getWorkflow(wf.id)!;
  assert.equal(w.state, 'WAITING_FOR_REVIEW', 'no escalation: codex-1 + adopted codex-2 fill quorum');
  assert.equal(provider.llmCalls.length, calls, 'no new wake (no coordinator, no duplicate codex-2)');
  assert.ok(!provider.llmCalls.some(x => x.kind === 'coordinate'));
  complete(c1, 'done', 'VERDICT: APPROVED');
  complete('cx2', 'done', 'VERDICT: APPROVED');
  clock.advance(5000);
  w = store.getWorkflow(wf.id)!;
  assert.equal(w.state, 'WAITING_FOR_OWNER', 'codex-1 + codex-2 reach quorum 2 at the new SHA');
  assert.equal(store.reviewsFor(wf.id, 2, 'bbbbbbb').filter(r => r.verdict === 'APPROVED').length, 2);
});

test('cancelled reviewer falls back to the next fallback; a cancelled coordinator task is not a decision', () => {
  const { engine, clock, provider, store, complete } = setup();
  const policy = { ...POLICY, reviewers: ['codex-1', 'neon-cloud'], quorum: 2, fallbackReviewers: ['codex-2'], integratorAgentId: null, coordinatorAgentId: 'claude-desktop' };
  const wf = newWorkflow(engine, clock, { startAt: 'review', sha: 'ccccccc', responsibleAgentId: 'claude-cli', policy });
  const nc = provider.lastTask('review', 'neon-cloud')!;
  provider.tasks.get(nc)!.status = 'cancelled' as any;
  engine.emit({ type: 'task.completed', source: 'internal', idempotencyKey: 'tc-nc2', payload: { taskId: nc, status: 'cancelled' } });
  clock.advance(5000);
  assert.equal(provider.llmCalls.filter(x => x.kind === 'review' && x.agentId === 'codex-2').length, 1, 'next fallback woken');
  assert.equal(store.getWorkflow(wf.id)!.state, 'WAITING_FOR_REVIEW');
  // codex-2 also cancelled: codex-1 still reviewing → wait, do not escalate yet
  const cx = provider.lastTask('review', 'codex-2')!;
  provider.tasks.get(cx)!.status = 'cancelled' as any;
  engine.emit({ type: 'task.completed', source: 'internal', idempotencyKey: 'tc-cx', payload: { taskId: cx, status: 'cancelled' } });
  clock.advance(5000);
  assert.equal(store.getWorkflow(wf.id)!.state, 'WAITING_FOR_REVIEW');
  assert.ok(!provider.llmCalls.some(x => x.kind === 'coordinate'));
  // codex-1 approves → quorum unreachable → coordinator; then the coordinator task is cancelled
  complete(provider.lastTask('review', 'codex-1')!, 'done', 'VERDICT: APPROVED');
  const coord = provider.lastTask('coordinate', 'claude-desktop')!;
  assert.ok(coord);
  provider.tasks.get(coord)!.status = 'cancelled' as any;
  engine.emit({ type: 'task.completed', source: 'internal', idempotencyKey: 'tc-coord', payload: { taskId: coord, status: 'cancelled' } });
  clock.advance(5000);
  const w = store.getWorkflow(wf.id)!;
  assert.equal(w.state, 'WAITING_FOR_OWNER', 'withdrawn coordinator + no reviewer left → Owner, not an applied decision');
  assert.ok(!store.listAudit(wf.id, 200).some((a: any) => a.action === 'coordinator-decision'), 'cancel never parsed as a decision');
});

function cancelledConflict() {
  const env = setup();
  const { engine, clock, complete, provider, store } = env;
  const wf = newWorkflow(engine, clock, {
    startAt: 'review', sha: 'c8735f14', responsibleAgentId: 'claude-cli',
    policy: { ...POLICY, coordinatorAgentId: 'claude-desktop' },
  });
  complete(provider.lastTask('review', 'codex-1')!, 'done', 'VERDICT: APPROVED');
  // CombatLab had already asked the original coordinator while the last review was outstanding.
  const oldTask = '74f791e0-0ba6-4cd4-ac30-2bd438d00864';
  provider.tasks.set(oldTask, { id: oldTask, agentId: 'claude-desktop', status: 'running', result: null, error: null });
  store.insertWakeOnce({ idempotencyKey: `wf:${wf.id}:r1:coordinate:claude-desktop`, workflowId: wf.id,
    kind: 'coordinate', revision: 1, sha: wf.sha, taskId: oldTask, agentId: 'claude-desktop',
    providerClass: 'inbox-only', status: 'dispatched', intendedState: 'WAITING_FOR_COORDINATOR', reason: 'prior escalation', context: '' });
  provider.tasks.get(oldTask)!.status = 'cancelled';
  engine.emit({ type: 'task.completed', source: 'internal', idempotencyKey: 'cancel-old', payload: { taskId: oldTask, status: 'cancelled' } });
  clock.advance(10);
  const oldWake = store.getWakeByTask(oldTask)!;
  assert.equal(oldWake.status, 'failed');
  complete(provider.lastTask('review', 'codex-2')!, 'done', 'VERDICT: CHANGES_REQUESTED');
  assert.ok(store.listAudit(wf.id).some(a => a.action === 'wake-deduplicated' && a.detail.includes('already failed')));
  assert.equal(store.getWorkflow(wf.id)!.state, 'WAITING_FOR_REVIEW');
  assert.equal(store.wakesFor(wf.id).filter(w => w.kind === 'coordinate').length, 1);
  provider.tasks.set('acting-task', { id: 'acting-task', projectId: wf.projectId, agentId: 'codex-2', status: 'running', result: null, error: null });
  const request = { revision: 1, sha: 'c8735f14', cancelledWakeId: oldWake.id, holderAgentId: 'codex-2', holderTaskId: 'acting-task' };
  return { ...env, wf, oldTask, request };
}

test('cancelled conflict fixture reproduces the failed wake on consolidated CombatLab reviews', () => {
  const { engine, store, provider, clock, wf } = cancelledConflict();
  engine.emit({ type: 'review.consolidated', source: 'internal', workflowId: wf.id, sha: wf.sha,
    idempotencyKey: 'replay-consolidation', payload: { revision: 1 } });
  clock.advance(10);
  assert.equal(store.listAudit(wf.id).filter(a => a.action === 'wake-deduplicated' && a.detail.includes('already failed')).length, 2);
  assert.equal(provider.lastTask('coordinate'), undefined);
});

test('cancelled conflict recovery adopts one running holder and keeps one continuation', () => {
  const { engine, store, provider, wf, request, complete } = cancelledConflict();
  const before = provider.llmCalls.length;
  const receipt = engine.recoverCoordinator(wf.id, request);
  assert.equal(receipt.taskId, request.holderTaskId);
  assert.equal(engine.recoverCoordinator(wf.id, request).id, receipt.id);
  assert.equal(store.getWorkflow(wf.id)!.state, 'WAITING_FOR_COORDINATOR');
  assert.equal(provider.llmCalls.length, before);
  complete(request.holderTaskId, 'done', 'DECISION: OWNER');
  assert.equal(store.getWorkflow(wf.id)!.state, 'WAITING_FOR_OWNER');
  assert.equal(engine.recoverCoordinator(wf.id, request).id, receipt.id);
  assert.equal(provider.llmCalls.length, before);
});

test('cancelled conflict recovery rejects competing holders, unbound decisions and stale inputs', () => {
  const { engine, store, clock, provider, wf, request, oldTask } = cancelledConflict();
  const before = provider.llmCalls.length;
  for (const status of ['running', 'queued', 'paused', 'done']) {
    provider.tasks.get(oldTask)!.status = status;
    assert.throws(() => engine.recoverCoordinator(wf.id, request), /must be cancelled/);
  }
  provider.tasks.get(oldTask)!.status = 'cancelled';
  assert.throws(() => engine.recoverCoordinator(wf.id, { ...request, revision: 2 }), /checkpoint/);
  assert.throws(() => engine.recoverCoordinator(wf.id, { ...request, sha: 'c8735f1' }), /checkpoint/);
  assert.throws(() => engine.recoverCoordinator(wf.id, { ...request, cancelledWakeId: 'wrong' }), /must be cancelled/);
  const holder = provider.tasks.get(request.holderTaskId)!;
  provider.tasks.set('other-task', { ...holder, id: 'other-task', agentId: 'codex-1' });
  engine.recoverCoordinator(wf.id, request);
  assert.throws(() => engine.recoverCoordinator(wf.id, { ...request, holderAgentId: 'codex-1', holderTaskId: 'other-task' }), /already claimed/);
  assert.throws(() => engine.recoverCoordinator(wf.id, { ...request, holderTaskId: 'other-task' }), /already claimed/);
  engine.emit({ type: 'task.adopted', source: 'coordinator', workflowId: wf.id, idempotencyKey: 'competing-adoption',
    payload: { taskId: 'other-task', agentId: 'codex-1', kind: 'coordinate' } });
  engine.emit({ type: 'coordinator.decision', source: 'coordinator', workflowId: wf.id, idempotencyKey: 'other-decision',
    actor: request.holderAgentId, payload: { decision: 'REWORK' } });
  engine.emit({ type: 'task.completed', source: 'internal', idempotencyKey: 'early-completion',
    payload: { taskId: holder.id, status: 'done', result: 'DECISION: REWORK' } });
  clock.advance(10);
  assert.equal(store.getWorkflow(wf.id)!.state, 'WAITING_FOR_COORDINATOR');
  assert.equal(store.wakesFor(wf.id).filter(w => w.kind === 'coordinate' && w.status === 'dispatched').length, 1);
  assert.equal(provider.llmCalls.length, before);
});

test('cancelled conflict recovery rejects held, unknown, offline and mismatched holder tasks; Owner wait stays idle', () => {
  const { engine, provider, wf, request, clock, store } = cancelledConflict();
  const before = provider.llmCalls.length;
  const holder = provider.tasks.get(request.holderTaskId)!;
  provider.heldPools.add('codex-2');
  assert.throws(() => engine.recoverCoordinator(wf.id, request), /unavailable/);
  provider.heldPools.clear();
  for (const id of ['missing-agent', 'neon-cloud']) {
    holder.agentId = id;
    assert.throws(() => engine.recoverCoordinator(wf.id, { ...request, holderAgentId: id }), /unavailable/);
  }
  holder.agentId = request.holderAgentId;
  const getQuota = provider.quota.bind(provider);
  provider.quota = id => ({ ...getQuota(id), state: 'UNKNOWN' });
  assert.throws(() => engine.recoverCoordinator(wf.id, request), /unavailable/);
  provider.quota = getQuota;
  holder.projectId = 'other';
  assert.throws(() => engine.recoverCoordinator(wf.id, request), /unbound running/);
  holder.projectId = wf.projectId;
  holder.status = 'queued';
  assert.throws(() => engine.recoverCoordinator(wf.id, request), /unbound running/);
  holder.status = 'running';
  const ui = newWorkflow(engine, clock, { startAt: 'owner', revision: 4, sha: '7a27ec72' });
  assert.throws(() => engine.recoverCoordinator(ui.id, { ...request, revision: 4, sha: '7a27ec72' }), /checkpoint/);
  clock.advance(65_000);
  assert.equal(store.getWorkflow(ui.id)!.state, 'WAITING_FOR_OWNER');
  assert.equal(store.wakesFor(ui.id).length, 0);
  assert.equal(provider.llmCalls.length, before);
});

test('cancelled conflict recovery hands one rework to its existing assignee across retries', () => {
  const { engine, store, provider, complete, clock, wf, request } = cancelledConflict();
  provider.heldPools.add('claude-default');
  const before = provider.llmCalls.length;
  const target = 'checkpointed-rework';
  provider.tasks.set(target, { id: target, agentId: 'neon', projectId: wf.projectId, status: 'running', result: null, error: null });
  engine.recoverCoordinator(wf.id, request);
  complete(request.holderTaskId, 'done', `DECISION: REWORK\nASSIGN_TASK_ID: ${target}`);
  engine.emit({ type: 'task.completed', source: 'reconciler', idempotencyKey: 'replayed-holder',
    payload: { taskId: request.holderTaskId, status: 'done' } });
  engine.emit({ type: 'coordinator.decision', source: 'coordinator', workflowId: wf.id, sha: wf.sha,
    idempotencyKey: 'late-old-decision', payload: { decision: 'REWORK' } });
  clock.advance(65_000);
  engine.recoverCoordinator(wf.id, request);
  const after = store.getWorkflow(wf.id)!;
  assert.equal(after.state, 'REWORK_REQUIRED'); assert.equal(after.revision, 2); assert.equal(after.reworkCount, 1);
  const wakes = store.wakesFor(wf.id).filter(w => w.kind === 'rework');
  assert.deepEqual(wakes.map(w => [w.taskId, w.agentId]), [[target, 'neon']]);
  assert.equal(provider.llmCalls.length, before);
  complete(target, 'done', 'SHA: c8735f15');
  assert.equal(store.getWorkflow(wf.id)!.state, 'WAITING_FOR_REVIEW');
});

test('cancelled conflict recovery consumes its holder result atomically and resumes pending integration once', () => {
  const { engine, store, db, provider, complete, clock, wf, request } = cancelledConflict();
  engine.recoverCoordinator(wf.id, request);
  // A storage failure between consuming the holder and recording its continuation must roll both back.
  db.exec("CREATE TEMP TRIGGER fail_wake BEFORE INSERT ON orch_wakes WHEN NEW.kind='integrate' BEGIN SELECT RAISE(ABORT,'fixture'); END");
  complete(request.holderTaskId, 'done', 'DECISION: APPROVE');
  assert.equal(store.getWakeByTask(request.holderTaskId)!.status, 'dispatched');
  assert.equal(store.getWorkflow(wf.id)!.state, 'WAITING_FOR_COORDINATOR');
  db.exec('DROP TRIGGER fail_wake');
  clock.advance(125_000);
  assert.equal(store.getWorkflow(wf.id)!.state, 'INTEGRATING');
  assert.equal(store.getWakeByTask(request.holderTaskId)!.status, 'completed');
  assert.equal(provider.llmCalls.filter(w => w.kind === 'integrate').length, 1);
});

test('failed integration after recovery escalates to Owner once and stays actionable', () => {
  const { engine, store, clock, provider, complete, wf, request } = cancelledConflict();
  engine.recoverCoordinator(wf.id, request);
  complete(request.holderTaskId, 'done', 'DECISION: APPROVE');
  const integrate = provider.lastTask('integrate')!;
  complete(integrate, 'failed', 'integration check failed');
  engine.emit({ type: 'task.completed', source: 'reconciler', idempotencyKey: 'repeat-integration-failure',
    payload: { taskId: integrate, status: 'failed' } });
  clock.advance(125_000);
  const after = store.getWorkflow(wf.id)!;
  assert.equal(after.state, 'WAITING_FOR_OWNER');
  assert.match(after.waitingReason!, /integration check failed/);
  assert.equal(store.listAudit(wf.id).filter(a => a.action === 'to-owner').length, 1);
  assert.equal(store.wakesFor(wf.id).filter(w => ['pending', 'held-quota', 'dispatched'].includes(w.status)).length, 0);
});

test('same-SHA Owner rereview returns decision authority to the newly assigned coordinator', () => {
  const { engine, store, db, clock, provider, complete, wf, request, oldTask } = cancelledConflict();
  engine.recoverCoordinator(wf.id, request);
  complete(request.holderTaskId, 'done', 'DECISION: OWNER');
  provider.agents['claude-desktop'].online = true;
  engine.emit({ type: 'owner.decision', source: 'owner', workflowId: wf.id,
    idempotencyKey: 'rereview-same-sha', payload: { decision: 'review', sha: wf.sha } });
  clock.advance(10);
  complete(provider.lastTask('review', 'codex-1')!, 'done', 'VERDICT: APPROVED');
  complete(provider.lastTask('review', 'codex-2')!, 'done', 'VERDICT: CHANGES_REQUESTED');
  const current = store.getWakeByTask(provider.lastTask('coordinate', 'claude-desktop')!)!;
  assert.equal(current.revision, 2);
  assert.equal(current.sha, wf.sha);
  const decide = (key: string, actor: string, scope: Record<string, unknown>) => {
    const { event } = engine.emit({ type: 'coordinator.decision', source: 'coordinator', workflowId: wf.id,
      sha: wf.sha, actor, idempotencyKey: key, payload: { decision: 'APPROVE', ...scope } });
    clock.advance(10);
    return store.getEvent(event.id)!.status;
  };
  assert.equal(decide('stale-revision', current.agentId, { revision: 1 }), 'ignored');
  assert.equal(decide('original-task', current.agentId, { taskId: oldTask }), 'ignored');
  assert.equal(decide('former-holder', request.holderAgentId, { revision: 2 }), 'ignored');
  // Review b7786fb2: a late APPROVE from the cancelled task of the same agent carries no scope. After recovery it
  // must not inherit the new assignment's taskId, so an unscoped decision is ignored instead of integrating.
  assert.equal(decide('late-unscoped', current.agentId, {}), 'ignored');
  assert.equal(store.getWorkflow(wf.id)!.state, 'WAITING_FOR_COORDINATOR');
  assert.equal(store.getWakeByTask(current.taskId!)!.status, 'dispatched');
  db.exec("CREATE TEMP TRIGGER fail_handback BEFORE INSERT ON orch_wakes WHEN NEW.kind='integrate' BEGIN SELECT RAISE(ABORT,'fixture'); END");
  assert.equal(decide('current-holder', current.agentId, { taskId: current.taskId }), 'pending');
  assert.equal(store.getWakeByTask(current.taskId!)!.status, 'dispatched');
  db.exec('DROP TRIGGER fail_handback');
  clock.advance(125_000);
  assert.equal(store.getWakeByTask(current.taskId!)!.status, 'completed');
  assert.equal(decide('repeat-current', current.agentId, { revision: 2 }), 'ignored');
  complete(current.taskId!, 'done', 'DECISION: OWNER');
  assert.equal(store.getWorkflow(wf.id)!.state, 'INTEGRATING');
  assert.equal(provider.llmCalls.filter(w => w.kind === 'integrate').length, 1);
});

test('cancelled conflict recovery leaves the Owner gate idle on a changed holder or unavailable rework target', () => {
  for (const failure of ['holder changed', 'target held', 'target missing', 'target reviews this revision']) {
    const { engine, clock, complete, provider, store, wf, request } = cancelledConflict();
    const before = provider.llmCalls.length;
    engine.recoverCoordinator(wf.id, request);
    if (failure === 'holder changed') provider.tasks.get(request.holderTaskId)!.agentId = 'codex-1';
    if (failure !== 'target missing') {
      const agentId = failure === 'target reviews this revision' ? 'codex-1' : 'neon';
      provider.tasks.set('target', { id: 'target', projectId: wf.projectId, agentId, status: 'running', result: null, error: null });
    }
    if (failure === 'target held') provider.heldPools.add('neon');
    complete(request.holderTaskId, 'done', 'DECISION: REWORK\nASSIGN_TASK_ID: target');
    clock.advance(65_000);
    assert.equal(store.getWorkflow(wf.id)!.state, 'WAITING_FOR_OWNER', failure);
    assert.equal(provider.llmCalls.length, before, failure);
    assert.equal(store.getWakeByTask('target'), undefined);
  }
});
