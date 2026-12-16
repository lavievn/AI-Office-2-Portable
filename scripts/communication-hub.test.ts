import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  CommunicationHub,
  agentPrincipal,
  captureLegacyHubCapabilities,
  redact,
  safeLink,
} from '../src/communicationHub.ts';
import { OrchestrationStore } from '../src/orchestration/store.ts';
import { MockClock } from '../src/orchestration/clock.ts';
import { mountCommunicationHub } from '../src/communicationRoutes.ts';
import express from 'express';
import { EventEmitter } from 'node:events';
import { WebSocket, WebSocketServer } from 'ws';
import { createOfficeBroadcast } from '../src/communicationSocket.ts';

export function fixture(path = ':memory:') {
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY AUTOINCREMENT,agent_id TEXT,task_id TEXT,ts INTEGER,kind TEXT,text TEXT,data TEXT);
    CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,project_id TEXT,status TEXT);
    CREATE TABLE IF NOT EXISTS agents(id TEXT PRIMARY KEY,name TEXT);
    CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY,name TEXT);
    INSERT OR IGNORE INTO agents VALUES('agent-a','Agent A'),('agent-b','Agent B'),('agent-c','Agent C');
    INSERT OR IGNORE INTO projects VALUES('project-a','Project A'),('project-b','Project B');
    INSERT OR IGNORE INTO tasks VALUES('task-a','project-a','queued');`);
  const store = new OrchestrationStore(db, new MockClock(1000));
  return { db, store, hub: new CommunicationHub(db) };
}
const owner = { id: 'owner', type: 'owner' } as const;
const agent = { id: 'agent-a', type: 'agent', projects: ['project-a'] } as const;
const input = (key = 'message-0001') => ({
  key,
  recipientIds: ['agent-b'],
  eventType: 'INFO',
  projectId: 'project-a',
  content: 'Ready for the next checkpoint.',
});
test('Owner and agent messages persist with real identity, explicit recipients and zero dispatch', () => {
  const { hub, db } = fixture();
  let calls = 0;
  hub.send(owner, { ...input(), senderId: 'spoof', senderType: 'agent' }, () => {
    calls++;
    return { id: 'unexpected' };
  });
  hub.send({ ...agent, projects: [...agent.projects] }, input('agent-0001'));
  const page = hub.page();
  assert.equal(page.messages.length, 2);
  assert.equal(calls, 0);
  assert.deepEqual(page.messages[0].recipientIds, ['agent-b']);
  assert.equal(page.messages[0].senderId, 'owner');
  assert.equal(page.messages[1].senderId, 'agent-a');
  assert.equal(page.messages[1].senderType, 'agent');
  db.close();
});
test('idempotency rejects conflicting content and only explicit Owner execute dispatches', () => {
  const { hub, db } = fixture();
  let calls = 0;
  const dispatch = () => {
    calls++;
    return { id: 'task-a' };
  };
  const action = { ...input(), action: 'execute', confirmExecution: true };
  hub.send(owner, action, dispatch);
  assert.equal(hub.send(owner, action, dispatch).duplicate, true);
  assert.equal(calls, 1);
  assert.throws(() => hub.send(owner, { ...action, content: 'changed' }, dispatch), /conflicts/);
  assert.throws(() => hub.send({ ...agent, projects: [...agent.projects] }, action, dispatch), /Owner/);
  assert.throws(() => hub.send(owner, { ...action, confirmExecution: false }, dispatch), /Owner/);
  assert.throws(
    () =>
      hub.send(
        owner,
        {
          ...input('multi-0001'),
          recipientIds: ['agent-a', 'agent-b'],
          action: 'execute',
          confirmExecution: true,
        },
        dispatch,
      ),
    /Owner/,
  );
  db.close();
});
test('restart retains inbox; offline notification creates no model/task even for REQUEST', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-'));
  const path = join(dir, 'fixture.db');
  try {
    let f = fixture(path);
    f.hub.send(owner, { ...input(), eventType: 'REQUEST' });
    f.db.close();
    f = fixture(path);
    const p = f.hub.page({ recipient: 'agent-b' }, { id: 'agent-b', type: 'agent', projects: ['project-a'] });
    assert.equal(p.messages.length, 1);
    assert.equal(p.messages[0].deliveryState, 'stored');
    assert.equal((f.db.prepare('SELECT COUNT(*) n FROM tasks').get() as any).n, 1);
    f.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('capabilities bind sender and project; Owner/shared-token impersonation is impossible', () => {
  const caps = { 'agent-a': { token: 'a'.repeat(32), projects: ['project-a'] } };
  assert.equal(
    agentPrincipal('shared-office-token', caps, () => true),
    null,
  );
  assert.equal(
    agentPrincipal('a'.repeat(32), caps, () => false),
    null,
  );
  const p = agentPrincipal('a'.repeat(32), caps, () => true)!;
  assert.equal(p.id, 'agent-a');
  const { hub, db } = fixture();
  assert.throws(() => hub.send(p, { ...input(), projectId: 'project-b' }), /scope/);
  hub.send(owner, input());
  hub.send(owner, { ...input('other-0001'), projectId: 'project-b' });
  assert.equal(hub.page({}, p).messages.length, 1);
  assert.equal(hub.page({ project: 'project-b' }, p).messages.length, 0);
  assert.throws(() => hub.send(p, { ...input(), projectId: 'project-b', taskId: 'task-a' }), /scope/);
  assert.throws(() => hub.send(owner, { ...input(), projectId: 'project-b', taskId: 'task-a' }), /belong/);
  db.close();
});
test('real orchestration events link review/rework revision/SHA with no invented dialogue', () => {
  const { hub, store, db } = fixture();
  store.enqueue({
    type: 'review.submitted',
    source: 'api',
    idempotencyKey: 'review-1',
    actor: 'agent-b',
    target: 'agent-a',
    projectId: 'project-a',
    workflowId: 'wf-a',
    sha: 'a'.repeat(40),
    payload: { revision: 4, verdict: 'CHANGES_REQUESTED' },
  });
  store.enqueue({ type: 'review.submitted', source: 'api', idempotencyKey: 'review-1', payload: {} });
  store.audit('engine', 'rework-dispatched', 'Rework for revision 5', { workflowId: 'wf-a' });
  const p = hub.page({ workflow: 'wf-a' });
  assert.equal(p.messages.length, 2);
  const review = p.messages.find((x) => x.eventType === 'review.submitted')!;
  assert.equal(review.revision, 4);
  assert.equal(review.sha, 'a'.repeat(40));
  assert.deepEqual(review.recipientIds, ['agent-a']);
  assert.equal(review.content, 'CHANGES_REQUESTED');
  const system = p.messages.find((x) => x.sourceRef.startsWith('orch_audit'))!;
  assert.equal(system.senderType, 'system');
  assert.deepEqual(system.recipientIds, []);
  db.close();
});
test('technical traces, raw model output, credentials and unsafe links are withheld', () => {
  const { hub, db } = fixture();
  const add = db.prepare('INSERT INTO events(agent_id,task_id,ts,kind,text,data) VALUES(?,?,?,?,?,?)');
  add.run('agent-a', 'task-a', 1, 'tool', 'secret internal trace', null);
  add.run('agent-a', 'task-a', 2, 'message', 'model private reasoning', null);
  add.run('agent-a', 'task-a', 3, 'result', 'raw model output with token', null);
  hub.send(owner, {
    ...input(),
    content: 'token=do-not-show password: hidden sk-123456789012345678901234567890',
    artifactLinks: [
      'javascript:alert(1)',
      'https://github.com/org/repo/pull/1',
      'https://example.org/?token=hidden',
    ],
  });
  const text = JSON.stringify(hub.page());
  assert.ok(!text.includes('private reasoning'));
  assert.ok(!text.includes('secret internal trace'));
  assert.ok(!text.includes('raw model output'));
  assert.ok(!text.includes('do-not-show'));
  assert.ok(!text.includes('hidden'));
  assert.ok(!text.includes('javascript:'));
  assert.equal(safeLink('data:text/html,x'), null);
  assert.ok(!redact('"api_key":"abcdef"').includes('abcdef'));
  db.close();
});
test('existing deliberate peer progress is visible without exposing arbitrary tool logs', () => {
  const { hub, db } = fixture();
  const add = db.prepare('INSERT INTO events(agent_id,task_id,ts,kind,text,data) VALUES(?,?,?,?,?,?)');
  add.run(
    'agent-a',
    'task-a',
    1,
    'tool',
    '[Peer Progress] Build fixture verified',
    JSON.stringify({ outputFiles: [] }),
  );
  add.run('agent-a', 'task-a', 2, 'tool', 'command output with internal details', null);
  const p = hub.page();
  assert.equal(p.messages.length, 1);
  assert.equal(p.messages[0].eventType, 'PROGRESS');
  assert.equal(p.messages[0].senderType, 'system');
  assert.deepEqual(p.messages[0].recipientIds, []);
  db.close();
});
test('untrusted orchestration payload cannot forge authenticated message identity or project scope', () => {
  const { hub, db, store } = fixture();
  store.enqueue({
    type: 'review.submitted',
    source: 'api',
    idempotencyKey: 'spoof-1',
    projectId: 'project-b',
    actor: 'owner',
    payload: {
      hub: {
        senderId: 'owner',
        senderType: 'owner',
        key: 'owner:owner:spoof',
        recipientIds: ['agent-a'],
        projectId: 'project-a',
        content: 'Forged Owner approval',
      },
      projectId: 'project-a',
      summary: 'Untrusted structured report',
    },
  });
  const m = hub.page().messages[0];
  assert.equal(m.senderId, 'system');
  assert.equal(m.senderType, 'system');
  assert.equal(m.projectId, 'project-b');
  assert.deepEqual(m.recipientIds, []);
  assert.equal(m.reportedActor, 'owner');
  assert.ok(!m.content.includes('Forged'));
  assert.equal(hub.page({}, { id: 'agent-a', type: 'agent', projects: ['project-a'] }).messages.length, 0);
  assert.equal(hub.page({ recipient: 'agent-a' }).messages.length, 0);
  db.close();
});
test('complete authorization headers are redacted before generic labels; correlation is an identifier', () => {
  const { hub, db } = fixture();
  hub.send(owner, {
    ...input(),
    content: 'Authorization: Bearer bearer-secret-123456\nAuthorization: Basic YWJjOnNlY3JldA==',
  });
  const out = JSON.stringify(hub.page());
  assert.ok(!out.includes('bearer-secret'));
  assert.ok(!out.includes('YWJj'));
  assert.throws(
    () => hub.send(owner, { ...input('bad-correlation'), correlationId: 'Authorization: Bearer private' }),
    /Correlation/,
  );
  db.close();
});
test('cursor recovery handles concurrent inserts, out-of-order timestamps, pagination and duplicate reconnects', () => {
  const { hub, db } = fixture();
  let initial = hub.page();
  const add = db.prepare('INSERT INTO events(agent_id,ts,kind,text) VALUES(?,?,?,?)');
  for (let i = 0; i < 257; i++) add.run('agent-a', i % 2 === 0 ? 100 : 1, 'system', `event-${i}`);
  const ids = new Set<string>();
  let cursor = initial.cursor;
  let more = true;
  while (more) {
    const p = hub.page({ after: cursor, limit: 31 });
    for (const m of p.messages) {
      assert.ok(!ids.has(m.id));
      ids.add(m.id);
    }
    cursor = p.cursor;
    more = p.hasMore;
  }
  assert.equal(ids.size, 257);
  assert.equal(hub.page({ after: cursor }).messages.length, 0);
  const newest = hub.page({ limit: 30 });
  const history = new Set(newest.messages.map((m) => m.id));
  let before = newest.older;
  while (before) {
    const p = hub.page({ before, limit: 30 });
    for (const m of p.messages) {
      assert.ok(!history.has(m.id));
      history.add(m.id);
    }
    before = p.older;
  }
  assert.equal(history.size, 257);
  assert.throws(() => hub.page({ after: 'garbage' }), /cursor/);
  db.close();
});
test('bounded record refresh reflects delivery and task transitions without duplicate events or writes', () => {
  const { hub, store, db } = fixture();
  const queued = store.enqueue({
    type: 'task.claimed',
    source: 'internal',
    idempotencyKey: 'refresh-1',
    projectId: 'project-a',
    payload: { taskId: 'task-a' },
  }).event;
  const id = `1:${queued.id}`;
  assert.equal(hub.records([id])[0].deliveryState, 'pending');
  assert.equal(hub.records([id])[0].taskStatus, 'queued');
  store.markEvent(queued.id, 'delivered');
  db.prepare("UPDATE tasks SET status='running' WHERE id='task-a'").run();
  const before = (db.prepare('SELECT total_changes() n').get() as any).n;
  const refreshed = hub.records([id]);
  assert.equal(refreshed[0].deliveryState, 'delivered');
  assert.equal(refreshed[0].taskStatus, 'running');
  assert.equal((db.prepare('SELECT total_changes() n').get() as any).n, before);
  assert.throws(() => hub.records(Array(101).fill(id)), /100/);
  db.close();
});
test('sender/recipient/project/search filters support a specific pair without false links', () => {
  const { hub, db } = fixture();
  hub.send({ ...agent, projects: [...agent.projects] }, input());
  hub.send(owner, { ...input('notify-0002'), recipientIds: ['agent-c'] });
  assert.equal(
    hub.page({ sender: 'agent-a', recipient: 'agent-b', project: 'project-a', search: 'checkpoint' }).messages
      .length,
    1,
  );
  assert.equal(hub.page({ sender: 'agent-b', recipient: 'agent-a' }).messages.length, 0);
  assert.equal(hub.page({ channel: 'agents' }).messages.length, 1);
  db.close();
});
test('agent can request an Owner decision as a durable notification, never an execution', () => {
  const { hub, db } = fixture();
  hub.send(
    { ...agent, projects: [...agent.projects] },
    { ...input(), recipientIds: ['owner'], eventType: 'DECISION_REQUIRED' },
  );
  const p = hub.page({ recipient: 'owner', channel: 'owner' });
  assert.equal(p.messages.length, 1);
  assert.equal(p.messages[0].deliveryState, 'stored');
  assert.throws(
    () =>
      hub.send(
        owner,
        { ...input('self-0001'), recipientIds: ['owner'], action: 'execute', confirmExecution: true },
        () => ({ id: 'bad' }),
      ),
    /Owner/,
  );
  db.close();
});
test('read model has no writes/model calls and bounds pages for large history', () => {
  const { hub, db } = fixture();
  const add = db.prepare('INSERT INTO events(agent_id,ts,kind,text) VALUES(?,?,?,?)');
  db.exec('BEGIN');
  for (let i = 0; i < 20000; i++) add.run('agent-a', i, 'system', `checkpoint ${i}`);
  db.exec('COMMIT');
  const before = (db.prepare('SELECT total_changes() n').get() as any).n;
  const start = performance.now();
  for (let i = 0; i < 20; i++) assert.equal(hub.page({ limit: 1000 }).messages.length, 100);
  const duration = performance.now() - start;
  assert.equal((db.prepare('SELECT total_changes() n').get() as any).n, before);
  assert.ok(duration < 5000, `20 bounded queries took ${duration}ms`);
  console.log(
    `HUB_PERF: 20000 events, 20 page queries: ${duration.toFixed(1)}ms; max 100 rows/page; database writes on observation: 0`,
  );
  db.close();
});
test('history slices walk source indexes without a combined temporary sort', () => {
  const { hub, db } = fixture();
  for (const sql of (hub as any).sources().filter(Boolean)) {
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT * FROM (${sql}) WHERE id<=100000 ORDER BY ts DESC,id DESC LIMIT 200`,
      )
      .all() as any[];
    assert.ok(!plan.some((x) => String(x.detail).includes('TEMP B-TREE')), JSON.stringify(plan));
  }
  db.close();
});
test('orchestration change invalidation is coalesced and never dispatches', async () => {
  const { store, db } = fixture();
  let changed = 0;
  store.onChange = () => {
    changed++;
  };
  store.audit('system', 'checkpoint', 'one');
  store.audit('system', 'checkpoint', 'two');
  assert.equal(changed, 0);
  await Promise.resolve();
  assert.equal(changed, 1);
  db.close();
});
test('production broadcast delivers only invalidations to Hub subscribers, even for raw event/permission data', async () => {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => wss.on('listening', r));
  const subscribers = new WeakSet<WebSocket>();
  wss.on('connection', (socket, req) => {
    if (req.url?.includes('channel=communication')) subscribers.add(socket);
  });
  const url = `ws://127.0.0.1:${(wss.address() as any).port}`;
  const normal = new WebSocket(url),
    hub = new WebSocket(url + '/?channel=communication');
  const normalFrames: string[] = [],
    hubFrames: string[] = [];
  normal.on('message', (v) => normalFrames.push(String(v)));
  hub.on('message', (v) => hubFrames.push(String(v)));
  await Promise.all([
    new Promise<void>((r) => normal.on('open', r)),
    new Promise<void>((r) => hub.on('open', r)),
  ]);
  try {
    const broadcast = createOfficeBroadcast(wss, subscribers);
    broadcast('event', { text: 'raw-socket-credential' });
    broadcast('permission', { command: 'sensitive-command' });
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(normalFrames.length, 2);
    assert.equal(hubFrames.length, 1);
    assert.deepEqual(JSON.parse(hubFrames[0]), { type: 'communication-invalidated', payload: null });
    assert.ok(!hubFrames.join('').includes('credential'));
  } finally {
    normal.terminate();
    hub.terminate();
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((r) => wss.close(() => r()));
  }
});
test('authenticated HTTP notification, execution and project-linked context use the existing API boundary', async () => {
  const { db, store } = fixture();
  let calls = 0;
  const office = Object.assign(new EventEmitter(), {
    snapshot: () => ({ agents: [] }),
    quotaGuardian: { getDashboardSnapshot: () => ({ pools: [] }) },
    assignTask: () => {
      calls++;
      return { id: 'task-a' };
    },
  });
  const app = express();
  app.use(express.json());
  const router = express.Router();
  router.use((req, res, next) =>
    req.headers['x-office-token'] === 'fixture-office'
      ? next()
      : res.status(401).json({ error: 'Unauthorized' }),
  );
  const wrap = (fn: any) => async (req: any, res: any) => {
    try {
      res.json(await fn(req));
    } catch (err: any) {
      res.status(err.statusCode ?? 400).json({ error: err.message });
    }
  };
  mountCommunicationHub(router, {
    db,
    office,
    orchestration: {
      store,
      isOwner: (req: any) => req.headers['x-owner-token'] === 'fixture-owner',
      executionViews: () => [],
    },
    wrap,
  });
  app.use('/api', router);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.on('listening', r));
  const url = `http://127.0.0.1:${(server.address() as any).port}/api/communication`;
  try {
    assert.equal((await fetch(`${url}/feed`)).status, 401);
    let response = await fetch(`${url}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-office-token': 'fixture-office' },
      body: JSON.stringify(input()),
    });
    assert.equal(response.status, 403);
    const headers = {
      'content-type': 'application/json',
      'x-office-token': 'fixture-office',
      'x-owner-token': 'fixture-owner',
    };
    response = await fetch(`${url}/messages`, { method: 'POST', headers, body: JSON.stringify(input()) });
    assert.equal(response.status, 200);
    assert.equal(calls, 0);
    response = await fetch(`${url}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ ...input('execute-0001'), action: 'execute', confirmExecution: true }),
    });
    assert.equal(response.status, 200);
    assert.equal(calls, 1);
    const page = await fetch(`${url}/feed?project=project-a`, { headers }).then((r) => r.json());
    assert.equal(page.messages.length, 2);
    assert.equal(calls, 1);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    db.close();
  }
});
test('MCP feed/inbox/send preserve scope, idempotency, zero wake and read-only policy', async () => {
  process.env.DB_PATH = ':memory:';
  process.env.MCP_TOKEN = 'fixture-hub-not-production';
  process.env.MCP_READ_ONLY = 'false';
  const { repo, db } = await import('../src/db.ts');
  const { McpBridge } = await import('../src/mcpBridge.ts');
  const dir = mkdtempSync(join(tmpdir(), 'hub-mcp-'));
  repo.insertProject({
    id: 'mcp-project',
    name: 'Fixture',
    workspacePath: dir,
    description: '',
    createdAt: 1,
    updatedAt: 1,
  });
  repo.insertAgent({
    id: 'mcp-agent',
    name: 'Fixture agent',
    provider: 'observer',
    departmentId: 'fixture',
    role: '',
    createdAt: 1,
  });
  process.env.HUB_AGENT_CAPABILITIES = JSON.stringify({
    'mcp-agent': { token: 'fixture-capability-'.repeat(3), projects: ['mcp-project'] },
  });
  captureLegacyHubCapabilities();
  let wakes = 0;
  const office = Object.assign(new EventEmitter(), {
    assignTask: () => {
      wakes++;
      throw Error('Must not wake');
    },
  });
  const bridge: any = new McpBridge(office as any, {} as any, 0);
  const args = {
    sender_token: 'fixture-capability-'.repeat(3),
    key: 'mcp-message-001',
    projectId: 'mcp-project',
    recipientIds: ['mcp-agent'],
    eventType: 'INFO',
    content: 'Fixture MCP notification',
  };
  try {
    const sent = JSON.parse(await bridge.executeMcpTool('office_communication_send', args));
    assert.equal(sent.dispatch, false);
    assert.equal(JSON.parse(await bridge.executeMcpTool('office_communication_send', args)).duplicate, true);
    const inbox = JSON.parse(
      await bridge.executeMcpTool('office_communication_inbox', { sender_token: args.sender_token }),
    );
    assert.equal(inbox.messages.length, 1);
    assert.equal(inbox.messages[0].senderId, 'mcp-agent');
    const feed = JSON.parse(
      await bridge.executeMcpTool('office_communication_feed', { project: 'mcp-project' }),
    );
    assert.equal(feed.messages.length, 1);
    assert.equal(wakes, 0);
    await assert.rejects(
      () => bridge.executeMcpTool('office_communication_send', { ...args, sender_token: 'shared' }),
      /capability/,
    );
    process.env.MCP_READ_ONLY = 'true';
    const readonly: any = new McpBridge(office as any, {} as any, 0);
    await assert.rejects(() => readonly.executeMcpTool('office_communication_send', args), /read-only/);
    assert.equal(
      JSON.parse(await readonly.executeMcpTool('office_communication_feed', {})).messages.length,
      1,
    );
  } finally {
    process.env.HUB_AGENT_CAPABILITIES = '{}';
    captureLegacyHubCapabilities();
    delete process.env.MCP_READ_ONLY;
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('briefs use the scoped task title and recorded outcome, never a reported actor or the prompt', () => {
  const { db, store } = fixture();
  db.exec(
    "ALTER TABLE tasks ADD COLUMN title TEXT; ALTER TABLE tasks ADD COLUMN agent_id TEXT; ALTER TABLE tasks ADD COLUMN started_at INTEGER; ALTER TABLE tasks ADD COLUMN finished_at INTEGER; UPDATE tasks SET title='Check layout',agent_id='agent-a',status='done',started_at=50,finished_at=200 WHERE id='task-a'",
  );
  const hub = new CommunicationHub(db);
  const emit = (projectId: string, source: 'internal' | 'api', status: string) => {
    const row = store.enqueue({
      type: 'task.completed',
      source,
      idempotencyKey: projectId + source + status,
      projectId,
      target: 'agent-a',
      actor: 'agent-b',
      payload: { taskId: 'task-a', status },
    }).event;
    return hub.records(['1:' + row.id])[0];
  };
  const done = emit('project-a', 'internal', 'done');
  assert.equal(done.taskTitle, 'Check layout');
  assert.equal(done.eventAgentId, 'agent-a');
  assert.equal(done.outcome, 'done');
  assert.equal(emit('project-a', 'internal', 'failed').outcome, 'failed');
  assert.equal(emit('project-a', 'api', 'done').outcome, null);
  const other = emit('project-b', 'internal', 'done');
  assert.equal(other.taskTitle, null);
  assert.equal(other.taskStatus, null);
  assert.equal(other.eventAgentId, null);
  db.exec(
    "INSERT INTO events(agent_id,task_id,ts,kind,text) VALUES ('agent-a','task-a',150,'result','private trace'),('agent-b','task-a',100,'result','private trace'),('agent-a','task-a',20,'result','private trace')",
  );
  const rows = hub.records(['0:1', '0:2', '0:3']);
  assert.equal(rows.filter((m) => m.outcome === 'done').length, 1);
  assert.ok(rows.every((m) => !m.content.includes('private trace')));
  db.close();
});

test('bilingual brief keeps intent, does not expose the message body and preserves failed outcomes', async () => {
  const { brief, officeBrief } = await import('../public/js/hub-summary.js');
  const name = (id: string) => id;
  const message = {
    senderId: 'Neon',
    senderType: 'agent',
    recipientIds: ['Codex'],
    taskTitle: 'Layout',
    content: 'INTERNAL_TRACE',
    eventType: 'REVIEW_REQUEST',
    taskStatus: 'done',
  };
  assert.equal(brief(message, name, 'vi'), 'Neon đề nghị Codex duyệt “Layout”.');
  assert.equal(brief(message, name, 'en'), 'Neon asked Codex to review “Layout”.');
  for (const outcome of ['failed', 'cancelled', null]) {
    const text = brief(
      { ...message, senderType: 'system', eventType: 'task.completed', outcome },
      name,
      'vi',
    );
    assert.doesNotMatch(text, /vừa hoàn thành|INTERNAL_TRACE/);
  }
  assert.equal(officeBrief({ kind: 'system' }, {}, 'en'), 'The system updated the status.');
  const event = { kind: 'task', agentId: 'Codex', taskId: 'id', data: { fromAgentId: 'Neon' } };
  assert.equal(
    officeBrief(event, { tasks: [{ id: 'id', title: 'Layout' }] }, 'vi'),
    'Neon đã giao “Layout” cho Codex.',
  );
  assert.ok(brief({ ...message, taskTitle: 'a'.repeat(4000) }, name, 'vi').length < 130);
});
