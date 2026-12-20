// An isolated HTTP/UI fixture, NOT an Petrichor instance. No Office construction, production DB or provider.
import assert from 'node:assert/strict';
import express from 'express';
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
const { chromium } = await import(
  process.env.PLAYWRIGHT_MODULE ? pathToFileURL(resolve(process.env.PLAYWRIGHT_MODULE)).href : 'playwright'
);
import { createOfficeBroadcast } from '../src/communicationSocket.ts';
import { CommunicationHub } from '../src/communicationHub.ts';
import { mountCommunicationHub } from '../src/communicationRoutes.ts';
import { OrchestrationStore } from '../src/orchestration/store.ts';
import { MockClock } from '../src/orchestration/clock.ts';
const db = new DatabaseSync(':memory:');
db.exec(`CREATE TABLE events(id INTEGER PRIMARY KEY AUTOINCREMENT,agent_id TEXT,task_id TEXT,ts INTEGER,kind TEXT,text TEXT,data TEXT);
CREATE TABLE agents(id TEXT PRIMARY KEY,name TEXT);CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT);CREATE TABLE tasks(id TEXT PRIMARY KEY,project_id TEXT,status TEXT,title TEXT,agent_id TEXT,started_at INTEGER,finished_at INTEGER);
INSERT INTO projects VALUES('office','Petrichor · Communication Hub'),('other','Another project');
INSERT INTO agents VALUES('codex-2','Codex 2'),('neon-4','Neon 4'),('codex-1','Codex 1'),('claude','Claude');
INSERT INTO tasks(id,project_id,status) VALUES('00000000-0000-4000-8000-000000000001','office','running');`);
const clock = new MockClock(Date.now() - 120000),
  store = new OrchestrationStore(db, clock),
  hub = new CommunicationHub(db);
db.prepare(
  `INSERT INTO orch_workflows(id,project_id,title,task_type,state,revision,sha,policy,responsible_agent_id,next_action,waiting_reason,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
).run(
  'workflow-fixture',
  'office',
  'Communication Hub · independent review',
  'infrastructure',
  'WAITING_FOR_REVIEW',
  4,
  'a'.repeat(40),
  JSON.stringify({ reviewers: ['codex-1', 'neon-4'], quorum: 2, coordinatorAgentId: 'codex-2' }),
  'codex-2',
  'Await second independent review',
  'One reviewer is offline',
  clock.now(),
  clock.now(),
);
const agents = [
  { id: 'codex-2', name: 'Codex 2', provider: 'codex', status: 'working' },
  { id: 'neon-4', name: 'Neon 4', provider: 'external-worker', status: 'queued' },
  { id: 'codex-1', name: 'Codex 1', provider: 'codex', status: 'idle' },
  { id: 'claude', name: 'Claude', provider: 'external-worker', status: 'idle' },
];
for (let i = 0; i < 230; i++)
  db.prepare(`INSERT INTO events(agent_id,ts,kind,text,data) VALUES(?,?,'system',?,?)`).run(
    'system',
    clock.now() - 60000 + i,
    `Fixture checkpoint ${i}`,
    JSON.stringify({ projectId: 'office' }),
  );
db.prepare(`INSERT INTO events(agent_id,task_id,ts,kind,text,data) VALUES(?,?,?,'task',?,?)`).run(
  'neon-4',
  '00000000-0000-4000-8000-000000000001',
  clock.now(),
  'Owner assigned: implement message read model',
  JSON.stringify({ fromAgentId: 'owner', projectId: 'office' }),
);
store.enqueue({
  type: 'task.claimed',
  source: 'internal',
  idempotencyKey: 'claimed',
  workflowId: 'workflow-fixture',
  projectId: 'office',
  actor: 'neon-4',
  payload: { taskId: '00000000-0000-4000-8000-000000000001', revision: 4 },
});
hub.send(
  { id: 'neon-4', type: 'agent', projects: ['office'] },
  {
    key: 'fixture-progress',
    recipientIds: ['codex-2'],
    eventType: 'PROGRESS',
    projectId: 'office',
    workflowId: 'workflow-fixture',
    revision: 4,
    content:
      'Message history and cursor recovery are ready. The isolated checks pass; ready for independent review.',
  },
);
store.enqueue({
  type: 'review.submitted',
  source: 'api',
  idempotencyKey: 'review',
  workflowId: 'workflow-fixture',
  projectId: 'office',
  actor: 'codex-1',
  target: 'neon-4',
  sha: 'a'.repeat(40),
  payload: {
    revision: 4,
    verdict: 'CHANGES_REQUESTED',
    summary:
      'Preserve the reading position when a new event arrives. Verify reconnect recovery with duplicate delivery.',
  },
});
store.upsertReview({
  workflowId: 'workflow-fixture',
  revision: 4,
  sha: 'a'.repeat(40),
  reviewer: 'codex-1',
  verdict: 'CHANGES_REQUESTED',
  summary: 'Cursor recovery needs rework',
  taskId: null,
  source: 'api',
  submittedAt: clock.now(),
});
store.audit(
  'engine',
  'rework-dispatched',
  'Rework follows the recorded review. Revision 4 remains linked to its evidence.',
  { workflowId: 'workflow-fixture' },
);
hub.send(
  { id: 'codex-2', type: 'agent', projects: ['office'] },
  {
    key: 'fixture-handover',
    recipientIds: ['claude'],
    eventType: 'HANDOVER',
    projectId: 'office',
    content: 'Quota hold is active. This message is stored in the durable inbox; no agent is woken.',
  },
);
hub.send(
  { id: 'owner', type: 'owner' },
  {
    key: 'fixture-owner',
    recipientIds: ['codex-2'],
    eventType: 'INFO',
    projectId: 'office',
    content:
      'Keep this checkpoint isolated. Integration follows independent review and coordinator authorization.',
  },
);
let dispatches = 0;
const office = Object.assign(new EventEmitter(), {
  snapshot: () => ({ agents }),
  quotaGuardian: {
    getDashboardSnapshot: () => ({
      pools: [
        { agentIds: ['claude'], state: 'HOLD' },
        { agentIds: ['codex-2', 'codex-1', 'neon-4'], state: 'NORMAL' },
      ],
    }),
  },
  assignTask: () => {
    dispatches++;
    return { id: '00000000-0000-4000-8000-000000000001' };
  },
});
const app = express();
app.use(express.json());
app.get('/communication', (_req, res) =>
  res
    .type('html')
    .send(readFileSync('public/communication.html', 'utf8').replace('%%OFFICE_TOKEN%%', 'fixture-office')),
);
app.use(express.static('public', { index: false }));
app.use('/vendor/fonts', express.static('node_modules/@fontsource'));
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
    executionViews: () => [
      { taskId: '00000000-0000-4000-8000-000000000001', agentId: 'neon-4', view: 'offline-inbox' },
    ],
  },
  wrap,
});
app.use('/api', router);
const server = createServer(app),
  wss = new WebSocketServer({ noServer: true });
const hubSubscribers = new WeakSet<any>();
const broadcast = createOfficeBroadcast(wss, hubSubscribers);
server.on('upgrade', (req, socket, head) => {
  if (new URL(req.url!, 'http://fixture').searchParams.get('token') !== 'fixture-office') {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (new URL(req.url!, 'http://fixture').searchParams.get('channel') === 'communication')
      hubSubscribers.add(ws);
    wss.emit('connection', ws);
  });
});
office.on('changed', () => broadcast('changed', null));
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${(server.address() as any).port}`;
const browser = await chromium.launch({
  headless: true,
  ...(process.env.HUB_BROWSER_CHANNEL ? { channel: process.env.HUB_BROWSER_CHANNEL } : {}),
});
const page = await browser.newPage({ viewport: { width: 1600, height: 1050 }, locale: 'en-US' });
const errors: string[] = [];
const frames: string[] = [];
page.on('websocket', (ws) => ws.on('framereceived', (f) => frames.push(String(f.payload))));
page.on('pageerror', (error) => errors.push(error.message));
page.on('console', (message) => {
  if (message.type() === 'error') errors.push(message.text());
});
mkdirSync('.verify/communication', { recursive: true });
try {
  await page.goto(`${url}/communication`);
  await page.waitForFunction(() => document.querySelectorAll('.message').length === 100);
  await page.getByText('Connected to office', { exact: true }).waitFor();
  assert.equal(dispatches, 0);
  await page.locator('#project').selectOption('office');
  await page.waitForTimeout(300);
  await page.locator('#sender').selectOption('neon-4');
  await page.waitForTimeout(200);
  await page.locator('#recipient').selectOption('codex-2');
  await page.waitForFunction(() => document.querySelectorAll('.message').length === 1);
  const original = page.locator('#feed .original');
  assert.equal(await original.isVisible(), false);
  assert.ok((await original.textContent())?.includes('cursor recovery'));
  await page.locator('#content').fill('Review & rework');
  await page.locator('.office-language').click();
  await page.getByText('Mọi hoạt động', { exact: true }).first().waitFor();
  assert.match(await page.locator('.brief').innerText(), /Neon 4 đã cập nhật tiến độ/);
  assert.equal(await page.locator('#message-type').inputValue(), 'INFO');
  assert.equal(await page.locator('#content').inputValue(), 'Review & rework');
  assert.equal(await page.locator('#recipient').inputValue(), 'codex-2');
  await page.locator('#feed summary').click();
  assert.ok(await original.isVisible());
  await page.locator('.office-language').click();
  assert.ok(await original.isVisible());
  await page.locator('#content').fill('');
  await page.locator('#sender').selectOption('');
  await page.locator('#recipient').selectOption('');
  await page.waitForFunction(() => document.querySelectorAll('.message').length === 100);
  await page.locator('#search').fill('not-a-recorded-event');
  await page.getByText('A little quiet here.', { exact: true }).waitFor();
  await page.locator('#search').fill('');
  await page.waitForFunction(() => document.querySelectorAll('.message').length === 100);
  await page.locator('#follow').uncheck();
  const frozen = await page.locator('#feed').innerHTML();
  const scroll = await page.locator('#feed').evaluate((n) => n.scrollTop);
  hub.send(
    { id: 'owner', type: 'owner' },
    {
      key: 'paused-live-test',
      recipientIds: ['codex-2'],
      eventType: 'INFO',
      projectId: 'office',
      content: 'Arrived while live reading is paused',
    },
  );
  office.emit('changed');
  await page.waitForFunction(() => !document.getElementById('unread')!.classList.contains('hidden'));
  assert.equal(await page.locator('#feed').innerHTML(), frozen);
  assert.equal(await page.locator('#feed').evaluate((n) => n.scrollTop), scroll);
  await page.locator('#unread').click();
  await page.getByText('Arrived while live reading is paused', { exact: true }).waitFor();
  await page.locator('#follow').check();
  broadcast('event', { text: 'raw-socket-credential' });
  broadcast('permission', { secret: 'raw-socket-credential' });
  await page.waitForTimeout(400);
  assert.ok(!frames.join('').includes('raw-socket-credential'));
  await page.locator('#older').click();
  await page.waitForFunction(() => document.getElementById('feed-summary')!.textContent!.includes('history'));
  hub.send(
    { id: 'owner', type: 'owner' },
    {
      key: 'realtime-test',
      recipientIds: ['codex-2'],
      eventType: 'INFO',
      projectId: 'office',
      content: 'Cursor recovery acceptance event',
    },
  );
  office.emit('changed');
  await page.waitForFunction(() => !document.getElementById('unread')!.classList.contains('hidden'));
  assert.ok(!(await page.locator('#feed').innerText()).includes('Cursor recovery acceptance event'));
  await page.locator('#unread').click();
  await page.getByText('Cursor recovery acceptance event', { exact: true }).waitFor();
  const outgoing = page.locator('.message.outgoing').last();
  assert.ok(await outgoing.locator('.message-body').isVisible());
  assert.equal(await outgoing.evaluate((n) => getComputedStyle(n).flexDirection), 'row-reverse');
  assert.equal(await page.locator('body').evaluate((n) => getComputedStyle(n).colorScheme), 'dark');
  // Measure computed text colors over the nearest opaque surface, including both bubble styles.
  function luminance(rgb: string) {
    const [r, g, b] = rgb
      .match(/\d+/g)!
      .slice(0, 3)
      .map((n) => {
        const value = Number(n) / 255;
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  const colors = await page.evaluate(() => {
    const nodes = document.querySelectorAll(
      '.message-head strong,.recipient,.tag,.message time,.message-body>p,.message summary,.meta a,.meta span,.agent-state,#send',
    );
    return Array.from(nodes, (el) => {
      let surface = el;
      while (surface.parentElement && getComputedStyle(surface).backgroundColor === 'rgba(0, 0, 0, 0)')
        surface = surface.parentElement;
      return [getComputedStyle(el).color, getComputedStyle(surface).backgroundColor];
    });
  });
  const contrast = Math.min(
    ...colors.map(([text, bgColor]) => {
      const fg = luminance(text);
      const bg = luminance(bgColor);
      return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
    }),
  );
  assert.ok(Number.isFinite(contrast) && contrast >= 4.5, 'Text contrast ' + contrast);
  console.log('Minimum sampled contrast', contrast.toFixed(2));
  await page.screenshot({ path: '.verify/communication/chat.png' });
  await page.locator('.office-language').click();
  await page.screenshot({ path: '.verify/communication/chat-vi.png' });
  await page.locator('.office-language').click();
  for (const [width, height] of [
    [1366, 768],
    [820, 960],
    [360, 780],
  ]) {
    await page.setViewportSize({ width, height });
    if (width <= 950) {
      assert.ok(await page.locator('#mobile-project').isVisible());
      assert.equal(await page.locator('#mobile-project').inputValue(), 'office');
      assert.ok(await page.getByLabel('Select channel').isVisible());
    }
    assert.equal(await page.locator('.composer-heading button').isVisible(), width <= 760);
    await page.locator('#latest').click();
    await page.waitForFunction(
      () => {
        const feed = document.getElementById('feed')!;
        return feed.scrollHeight - feed.scrollTop - feed.clientHeight < 2;
      },
      undefined,
      { timeout: 5000 },
    );
    assert.equal(await page.locator('main').evaluate((n) => n.scrollWidth > n.clientWidth), false);
    assert.ok(await page.locator('#feed').evaluate((n) => n.clientHeight > 260));
    if (width === 1366) {
      assert.ok(
        await page
          .locator('.message .avatar.agent')
          .first()
          .evaluate((n) => n.scrollHeight <= n.clientHeight),
      );
    }
    if (width === 360) {
      await page.locator('.office-language').click();
      await page.locator('#latest').click();
      await page.waitForFunction(
        () =>
          document.querySelectorAll('#feed .message').length === 100 &&
          document.querySelector('#feed summary')?.textContent === 'Chi tiết',
        undefined,
        { timeout: 6000 },
      );
      await page.waitForFunction(
        () => {
          const feed = document.getElementById('feed')!;
          return feed.scrollHeight - feed.scrollTop - feed.clientHeight < 3;
        },
        undefined,
        { timeout: 6000 },
      );
      await page.locator('.office-language').click();
    }
    await page.screenshot({ path: '.verify/communication/chat-' + width + '.png' });
  }
  await page.setViewportSize({ width: 1600, height: 1050 });
  await page.locator('#target').selectOption('codex-2');
  await page.locator('#owner-token').fill('fixture-owner');
  await page.locator('#content').fill('<img src=x onerror=alert(1)> token=hidden-secret');
  await page.locator('#send').click();
  await page.getByText('Stored · no agent wake', { exact: true }).waitFor();
  assert.equal(dispatches, 0);
  await page.waitForTimeout(500);
  assert.equal(await page.locator('.message img').count(), 0);
  assert.ok(!(await page.locator('#feed').innerText()).includes('hidden-secret'));
  await page.locator('#action').selectOption('execute');
  await page.locator('#confirm-execution').check();
  await page.locator('#content').fill('Explicit isolated fixture task');
  await page.locator('#send').click();
  await page.getByText('Task created through office policy', { exact: true }).waitFor();
  assert.equal(dispatches, 1);
  // Reconnect the actual WebSocket and verify cursor-based catch-up.
  for (const ws of wss.clients) ws.close();
  hub.send(
    { id: 'owner', type: 'owner' },
    {
      key: 'reconnect-test',
      recipientIds: ['codex-2'],
      eventType: 'INFO',
      projectId: 'office',
      content: 'Recorded during reconnect',
    },
  );
  await page.getByText('Recorded during reconnect', { exact: true }).waitFor();
  await page.locator('#action').selectOption('notify');
  await page.locator('#owner-token').fill('');
  await page.locator('#compose-result').evaluate((n) => (n.textContent = ''));
  await page.getByText('Connected to office', { exact: true }).waitFor();
  const sampleTask = '00000000-0000-4000-8000-000000000002';
  const started = Date.now() - 5000;
  db.prepare('INSERT INTO tasks VALUES(?,?,?,?,?,?,?)').run(
    sampleTask,
    'office',
    'done',
    'Giao diện đăng nhập',
    'codex-2',
    started,
    Date.now() + 1000,
  );
  hub.send(
    { id: 'owner', type: 'owner' },
    {
      key: 'brief-owner',
      projectId: 'office',
      recipientIds: ['neon-4'],
      eventType: 'INFO',
      taskId: sampleTask,
      content: 'Kiểm tra giúp mình màn hình đăng nhập trên điện thoại nhé.',
    },
  );
  hub.send(
    { id: 'neon-4', type: 'agent', projects: ['office'] },
    {
      key: 'brief-review',
      projectId: 'office',
      recipientIds: ['codex-2'],
      eventType: 'REVIEW_REQUEST',
      taskId: sampleTask,
      content: 'Inspect layout at 390px and 1366px. Internal test reference QA-12.',
    },
  );
  db.prepare('INSERT INTO events(agent_id,task_id,ts,kind,text) VALUES(?,?,?,?,?)').run(
    'codex-2',
    sampleTask,
    Date.now() + 1,
    'result',
    'INTERNAL_TRACE',
  );
  await page.locator('.office-language').click();
  await page.locator('#more-filters').click();
  await page.locator('#task').fill(sampleTask);
  await page.locator('#more-filters').click();
  await page.locator('#latest').click();
  await page.waitForFunction(() => document.querySelectorAll('#feed .message').length === 3, undefined, {
    timeout: 5000,
  });
  await page.getByText('Neon 4 đề nghị Codex 2 duyệt “Giao diện đăng nhập”.', { exact: true }).waitFor();
  await page.getByText('Codex 2 vừa hoàn thành “Giao diện đăng nhập”.', { exact: true }).waitFor();
  assert.ok(!(await page.locator('#feed').innerText()).includes('INTERNAL_TRACE'));
  await page.screenshot({ path: '.verify/communication/brief-vi.png' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#latest').click();
  await page.waitForFunction(
    () => {
      const feed = document.getElementById('feed')!;
      return feed.scrollHeight - feed.scrollTop - feed.clientHeight < 3;
    },
    undefined,
    { timeout: 6000 },
  );
  await page.screenshot({ path: '.verify/communication/brief-mobile-vi.png' });
  await page.setViewportSize({ width: 1600, height: 1050 });
  await page.locator('.office-language').click();
  await page.getByText('Codex 2 completed “Giao diện đăng nhập”.', { exact: true }).waitFor();
  await page.locator('#more-filters').click();
  await page.locator('#task').fill('');
  await page.locator('#workflow').fill('workflow-fixture');
  await page.locator('#workflow').press('Tab');
  await page.waitForTimeout(400);
  await page.locator('#notice').evaluate((n) => {
    n.textContent = 'ISOLATED ACCEPTANCE FIXTURE · real Hub UI and SQLite events · not the production office';
    n.classList.remove('hidden');
  });
  await page.screenshot({ path: '.verify/communication/desktop.png' });
  const maxDom = 100;
  assert.ok((await page.locator('.message').count()) <= maxDom);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: '.verify/communication/mobile.png' });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.deepEqual(errors, []);
  const report = {
    fixtureOnly: true,
    productionInstanceStarted: false,
    productionDbOpened: false,
    observationDispatches: 0,
    explicitFixtureExecutionDispatches: dispatches,
    maxRenderedMessages: maxDom,
    checks: [
      'actual SQLite/HTTP/WebSocket integration',
      'two-agent filter',
      'search',
      'bounded history pagination',
      'unread while reading history',
      'safe text rendering and secret redaction',
      'Owner notification without wake',
      'explicit Owner execution',
      'WebSocket reconnect cursor catch-up',
      'desktop and mobile layout',
    ],
    browserErrors: errors,
  };
  writeFileSync('.verify/communication/ui-report.json', JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report));
} finally {
  await browser.close();
  for (const ws of wss.clients) ws.terminate();
  await new Promise<void>((r) => wss.close(() => r()));
  await new Promise<void>((r) => server.close(() => r()));
  db.close();
}
