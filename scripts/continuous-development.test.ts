import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import express from 'express';

process.env.DB_PATH = ':memory:';
process.env.MCP_TOKEN = 'continuous-fixture-not-production';
process.env.MCP_READ_ONLY = 'false';
const { repo, db } = await import('../src/db.ts');
const { Office } = await import('../src/office.ts');
const { ContinuousDevelopment } = await import('../src/continuousDevelopment.ts');
const { getContinuousState, saveContinuousState } = await import('../src/continuousPolicy.ts');
const { McpBridge } = await import('../src/mcpBridge.ts');
const tick = () => new Promise(resolve => setImmediate(resolve));
for (const [id, provider] of [['lead', 'claude-code'], ['review', 'claude-code'], ['worker', 'claude-code'], ['neon', 'external-worker'], ['codex', 'observer']] as const) {
  repo.insertAgent({ id, provider, name: id, departmentId: 'fixture', role: '', cwd: `data/continuous-fixture/${id}`, createdAt: 1 });
}
function fixture(projectId: string) {
  repo.insertProject({ id: projectId, name: projectId, workspacePath: 'data/continuous-fixture/project', description: '', createdAt: 1, updatedAt: 1 });
  const office: any = Object.create(Office.prototype); EventEmitter.call(office);
  Object.assign(office, { queue: [], running: new Map(), status: new Map(), cooldowns: new Map(), perms: new Map(), pump: () => {} });
  const continuous = new ContinuousDevelopment(office);
  const config = { projectId, leadAgentId: 'lead', reviewerAgentId: 'review', agentIds: ['lead', 'review', 'worker'], brief: 'Incremental story/features/assets within existing direction; no automatic merge.' };
  return { office, continuous, config };
}
function finish(office: any, task: any, status = 'done') {
  task.status = status; task.result = 'Fixture evidence: SHA abc123, targeted tests PASS.'; task.finishedAt = Date.now();
  repo.updateTask(task); office.queue = office.queue.filter((t: any) => t.id !== task.id);
  office.emit('task-finished', { task, agent: repo.getAgent(task.agentId) });
}

test('completion wakes Lead once and an idle planning turn cannot wake itself', async () => {
  const { office, continuous, config } = fixture('events');
  continuous.start(config); await tick();
  const lead1 = repo.getTask(getContinuousState('events')!.leadTaskId!)!;
  assert.equal(lead1.depth, 0);
  const worker = office.assignTask('worker', 'Implement fixture', 'lead', lead1.id, [], { projectId: 'events', workKey: 'fixture-work' });
  assert.equal(worker.reviewerAgentId, 'review');
  finish(office, lead1); await tick(); assert.equal(getContinuousState('events')!.turns, 1);
  finish(office, worker); finish(office, worker); await tick();
  assert.equal(getContinuousState('events')!.turns, 2);
  const lead2 = repo.getTask(getContinuousState('events')!.leadTaskId!)!;
  assert.equal(lead2.depth, 0); assert.match(lead2.prompt, new RegExp(worker.id));
  finish(office, lead2); await tick(); await tick();
  assert.equal(getContinuousState('events')!.turns, 2);
  assert.equal(getContinuousState('events')!.stopReason, 'waiting_for_new_evidence_or_supervisor_reply');
});

test('explicit roster, idempotency, repair bounds and no fallback/external stealing', async () => {
  const { office, continuous, config } = fixture('guards');
  continuous.start(config); await tick();
  const lead = repo.getTask(getContinuousState('guards')!.leadTaskId!)!;
  const opts = { projectId: 'guards', workKey: 'stable-work' };
  const worker = office.assignTask('worker', 'Fixture', 'lead', lead.id, [], opts);
  assert.equal(office.assignTask('worker', 'Fixture', 'lead', lead.id, [], opts).id, worker.id);
  assert.throws(() => office.assignTask('worker', 'Changed', 'lead', lead.id, [], opts), /different request/);
  for (const id of ['neon', 'codex', 'auto']) assert.throws(() => office.assignTask(id, 'Fixture', 'lead', lead.id, [], opts), /roster/);
  assert.throws(() => office.assignTask('worker', 'Fixture', 'lead', lead.id, [], { ...opts, attempt: 4 }), /two repairs/);
  assert.throws(() => office.assignTask('lead', 'Fixture', 'lead', lead.id, [], { ...opts, workKey: 'self' }), /itself/);
  assert.throws(() => office.assignTask('worker', 'Fixture', 'worker', worker.id, [], { ...opts, workKey: 'delegate' }), /Only Claude Lead/);
  assert.equal(office.tryAutoFailover(worker, repo.getAgent('worker'), 'fixture', 'error', false), false);
  assert.equal((await office.claimExternalWorkerTask(worker.id, 'neon')).ok, false);
  assert.equal(office.getExternalWorkerInbox('neon', true).peerQueued.length, 0);
  assert.equal(office.rerouteQueuedTasks({ targetAgentId: 'neon' }).count, 0);
  assert.match(office.resolveWorkspace(repo.getAgent('worker'), worker), /worker$/);
});

test('technical acceptance requires independent review and questions/replies are durable and deduplicated', async () => {
  const { office, continuous, config } = fixture('acceptance');
  continuous.start(config); await tick();
  const lead = repo.getTask(getContinuousState('acceptance')!.leadTaskId!)!;
  const worker = office.assignTask('worker', 'Fixture', 'lead', lead.id, [], { workKey: 'accept-work', projectId: 'acceptance' });
  finish(office, worker);
  assert.throws(() => office.acceptContinuousTask(lead, worker.id, 'approved', 'Inspected actual diff, SHA and tests.'), /Independent review/);
  const review = office.assignTask('review', 'Review fixture', 'worker', worker.id, [], { title: 'Review: Fixture', projectId: 'acceptance' });
  worker.reviewTaskId = review.id; repo.updateTask(worker); finish(office, review);
  const accepted = office.acceptContinuousTask(lead, worker.id, 'approved', 'Inspected actual diff, SHA and independent test evidence.');
  assert.equal(accepted.accepted, 'approved'); assert.match(accepted.acceptanceNote, /not OWNER_ACCEPTED/);
  assert.throws(() => office.acceptContinuousTask(worker, review.id, 'approved', 'Inspected actual diff and evidence.'), /requires Lead/);
  const q = office.askContinuousSupervisor(lead, 'Choose A or B?', 'Evidence and recommendation A', 'design-choice-1');
  assert.equal(q.chatDelivery, 'not_configured');
  office.askContinuousSupervisor(lead, 'Choose A or B?', 'Evidence and recommendation A', 'design-choice-1');
  assert.equal(getContinuousState('acceptance')!.questions.length, 1);
  finish(office, lead); await tick();
  const active = getContinuousState('acceptance')!.leadTaskId;
  if (active) finish(office, repo.getTask(active)); await tick();
  const turns = getContinuousState('acceptance')!.turns;
  continuous.answer('acceptance', 'design-choice-1', 'Use A within the stated scope.'); await tick();
  assert.equal(getContinuousState('acceptance')!.turns, turns + 1);
});

test('missed completion recovers without duplicate Lead and receipt failure cannot enqueue a ghost task', async () => {
  const { office, continuous, config } = fixture('restart');
  continuous.start(config); await tick();
  const lead = repo.getTask(getContinuousState('restart')!.leadTaskId!)!;
  const worker = office.assignTask('worker', 'Fixture', 'lead', lead.id, [], { projectId: 'restart', workKey: 'recover' });
  finish(office, lead); await tick();
  worker.status = 'done'; worker.finishedAt = Date.now(); repo.updateTask(worker);
  office.removeAllListeners(); const restored = new ContinuousDevelopment(office); await tick();
  assert.equal(restored.status('restart')!.turns, 2);
  new ContinuousDevelopment(office); await tick(); assert.equal(restored.status('restart')!.turns, 2);
  const before = repo.listTasks().length;
  db.exec("CREATE TEMP TRIGGER receipt_failure BEFORE INSERT ON settings WHEN NEW.key LIKE 'task-dispatch:%' BEGIN SELECT RAISE(ABORT, 'receipt failure'); END");
  try {
    const current = repo.getTask(restored.status('restart')!.leadTaskId!)!;
    assert.throws(() => office.assignTask('worker', 'Fixture new', 'lead', current.id, [], { projectId: 'restart', workKey: 'rollback' }), /receipt failure/);
    assert.equal(repo.listTasks().length, before);
  } finally { db.exec('DROP TRIGGER receipt_failure'); }
});

test('turn cap, stop and expiry prevent new dispatch', async () => {
  const { office, continuous, config } = fixture('stop');
  continuous.start({ ...config, maxTurns: 1 }); await tick();
  const lead = repo.getTask(getContinuousState('stop')!.leadTaskId!)!;
  const worker = office.assignTask('worker', 'Fixture', 'lead', lead.id, [], { projectId: 'stop', workKey: 'finish' });
  finish(office, lead); finish(office, worker); await tick();
  assert.equal(getContinuousState('stop')!.enabled, false);
  assert.equal(getContinuousState('stop')!.stopReason, 'expiry_or_turn_limit');
  assert.throws(() => office.assignTask('worker', 'More', 'lead', lead.id, [], { projectId: 'stop', workKey: 'more' }), /stopped/);
  const expired = fixture('expiry'); expired.continuous.start(expired.config);
  const state = getContinuousState('expiry')!; state.expiresAt = Date.now() - 1; saveContinuousState(state);
  await tick(); assert.equal(getContinuousState('expiry')!.enabled, false);
});

test('HTTP MCP status/control respect authentication and read-only settings', async () => {
  const { office, continuous } = fixture('http');
  const bridge = new McpBridge(office, { continuous, getStatus: () => ({}) } as any, 0);
  const app = express(); app.use(express.json()); app.use('/mcp', bridge.router());
  const server = app.listen(0, '127.0.0.1'); await new Promise<void>(r => server.once('listening', r));
  const url = `http://127.0.0.1:${(server.address() as any).port}/mcp`;
  const call = async (name: string, args: any) => (await (await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.MCP_TOKEN}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })).json()).result;
  try {
    assert.equal((await fetch(url)).status, 401);
    assert.equal((await call('office_continuous_status', { project_id: 'http' })).isError, false);
    assert.equal((await call('office_continuous_control', { action: 'start', project_id: 'http' })).isError, true);
    bridge.updateSettings({ readOnly: true });
    assert.equal((await call('office_continuous_control', { action: 'stop', project_id: 'http' })).isError, true);
    assert.equal((await call('office_continuous_status', { project_id: 'http' })).isError, false);
  } finally { await new Promise<void>(r => server.close(() => r())); }
});

test('recorded token cap stops dispatch and old runs remain protected after a new run starts', async () => {
  const { office, continuous, config } = fixture('budget');
  continuous.start({ ...config, usageSince: 0, maxRecordedTokens: 10 }); await tick();
  const oldLead = repo.getTask(getContinuousState('budget')!.leadTaskId!)!;
  continuous.stop('budget', 'Fixture stop');
  continuous.start({ ...config, usageSince: 0, maxRecordedTokens: 10 }); await tick();
  assert.throws(() => office.assignTask('worker', 'Old run must stay stopped', 'lead', oldLead.id, [], { projectId: 'budget', workKey: 'old' }), /stopped/);
  repo.insertUsage('worker', undefined, 'claude-code', { model: 'fixture', input: 11, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: null, costSource: 'none' });
  const current = repo.getTask(getContinuousState('budget')!.leadTaskId!)!;
  assert.throws(() => office.assignTask('worker', 'Over budget', 'lead', current.id, [], { projectId: 'budget', workKey: 'over' }), /budget/);
});

test('configured ACK test route is explicit and mailbox never claims it sent a Chrome message', async () => {
  const { office, continuous, config } = fixture('chrome-route');
  const supervisorChat = { title: 'ACK test', threadId: '6b0a65a3-4ae4-83ec-b425-1943aa3564ed', url: 'https://chatgpt.com/c/6b0a65a3-4ae4-83ec-b425-1943aa3564ed' };
  assert.throws(() => continuous.start({ ...config, supervisorChat: { ...supervisorChat, url: 'https://example.com' } }), /explicit ChatGPT/);
  continuous.start({ ...config, supervisorChat }); await tick();
  const lead = repo.getTask(getContinuousState('chrome-route')!.leadTaskId!)!;
  assert.match(lead.prompt, /ACK test/); assert.match(lead.prompt, /send that question ONCE/);
  const response = office.askContinuousSupervisor(lead, 'Which alternative?', 'A/B options and evidence', 'route-test');
  assert.equal(response.chatDelivery, 'pending_chrome_action');
  assert.equal(response.chatTarget.url, supervisorChat.url);
  assert.equal(response.delivery, 'office_mailbox');
});
