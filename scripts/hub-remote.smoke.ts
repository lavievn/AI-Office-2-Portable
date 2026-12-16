// Real TLS, browser and controller with isolated state. Never import server, db singleton, Office or adapters.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { randomBytes, createHash } from 'node:crypto';
import { createServer } from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import { totp } from '../src/hubSecurity.ts';
import { createHubRuntime } from '../src/hubRuntime.ts';
import { mountScopedHubMcp } from '../src/hubScopedMcp.ts';
import { mountCommunicationHub } from '../src/communicationRoutes.ts';
import { createOfficeBroadcast } from '../src/communicationSocket.ts';
import { HubArtifacts } from '../src/hubArtifacts.ts';
import { OrchestrationStore } from '../src/orchestration/store.ts';
import { OrchestrationEngine } from '../src/orchestration/engine.ts';
import { MockClock } from '../src/orchestration/clock.ts';
const { chromium, request } = await import(
  process.env.PLAYWRIGHT_MODULE ? pathToFileURL(resolve(process.env.PLAYWRIGHT_MODULE)).href : 'playwright'
);
const root = mkdtempSync(join(tmpdir(), 'hub-https-')),
  out = process.env.HUB_SMOKE_OUTPUT || '.verify/communication';
mkdirSync(out, { recursive: true });
const db = new DatabaseSync(':memory:');
db.exec(`CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT); INSERT INTO projects VALUES('alpha','Alpha Studio'),('beta','Beta');
CREATE TABLE agents(id TEXT PRIMARY KEY);INSERT INTO agents VALUES('worker'),('reviewer');
CREATE TABLE tasks(id TEXT PRIMARY KEY,project_id TEXT,status TEXT);INSERT INTO tasks VALUES('fixture-task','alpha','running');
CREATE TABLE events(id INTEGER PRIMARY KEY AUTOINCREMENT,agent_id TEXT NOT NULL,task_id TEXT,ts INTEGER NOT NULL,kind TEXT NOT NULL,text TEXT NOT NULL,data TEXT);`);
const clock = new MockClock(Date.now() - 30000),
  store = new OrchestrationStore(db, clock);
let dispatches = 0,
  controls = 0;
const engine = new OrchestrationEngine({
  store,
  clock,
  ports: {
    agentInfo: () => ({ exists: true, providerClass: 'cli', online: false }),
    quota: () => ({ allowed: false, poolId: 'fixture', state: 'HOLD', reason: 'fixture', waitUntil: null }),
    dispatch: () => String(++dispatches),
    taskSnapshot: () => undefined,
  } as any,
});
engine.start();
const sha = 'a'.repeat(40),
  projectId = 'alpha';
const wf = engine.createWorkflow({
  projectId,
  title: 'Player captures · fixture review',
  responsibleAgentId: 'worker',
  startAt: 'owner',
  sha,
  policy: { reviewers: ['reviewer'], quorum: 1 },
});
clock.advance(10);
const scope = { projectId, workflowId: wf.id, revision: 1, sha };
const agents = ['worker', 'reviewer'].map((id) => ({
  id,
  name: id === 'worker' ? 'Capture Studio' : 'Review Desk',
  status: 'idle',
  provider: 'external-worker',
}));
const office = Object.assign(new EventEmitter(), {
  snapshot: () => ({ agents }),
  quotaGuardian: {
    getDashboardSnapshot: () => ({ pools: [{ agentIds: ['worker', 'reviewer'], state: 'HOLD' }] }),
  },
  pauseTask: (id: string) => {
    controls++;
    return { id, status: 'paused', prompt: 'withheld-fixture' };
  },
  assignTask: () => ({ id: String(++dispatches) }),
});
const pem = join(root, 'cert.pem'),
  key = join(root, 'key.pem');
execFileSync(
  process.env.HUB_OPENSSL ||
    (process.platform === 'win32' ? 'C:/Program Files/Git/usr/bin/openssl.exe' : 'openssl'),
  [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    key,
    '-out',
    pem,
    '-days',
    '1',
    '-subj',
    '/CN=127.0.0.1',
    '-addext',
    'subjectAltName=IP:127.0.0.1',
  ],
  { stdio: 'ignore' },
);
const app = express(),
  server = createServer({ key: readFileSync(key), cert: readFileSync(pem) }, app);
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const origin = 'https://127.0.0.1:' + (server.address() as any).port;
const parseJson = express.json();
app.use((req, res, next) => (/^\/hooks\/github\/?$/i.test(req.path) ? next() : parseJson(req, res, next)));
const runtime = createHubRuntime(app, db, {
  enabled: true,
  origins: [origin, 'https://remote.invalid'],
  remoteEnabled: true,
  clean: true,
  commitSha: 'c'.repeat(40),
  pdfBuild: process.env.HUB_PDF_BUILD,
  masterKey: randomBytes(32),
});
let hooks = 0;
app.post('/hooks/github', express.raw({ type: '*/*' }), (req, res) => {
  hooks++;
  res.json({ raw: Buffer.isBuffer(req.body) });
});
const security = runtime.security!;
const secret = () => randomBytes(32).toString('base64url');
const pw = secret(),
  apiToken = 'aio_api_' + secret(),
  mcpToken = 'aio_mcp_' + secret();
const owner = { id: (await security.bootstrapOwner('studio', pw)).id, type: 'owner' as const };
await security.createUser(owner, 'observe', pw, 'viewer', ['alpha']);
await security.createUser(owner, 'operate', pw, 'operator', ['alpha'], ['task:pause']);
for (const [audience, token] of [
  ['agent-api', apiToken],
  ['mcp', mcpToken],
] as const)
  security.provisionCredential(owner, {
    agentId: 'worker',
    audience,
    token,
    projects: ['alpha'],
    permissions: ['message:send', 'artifact:read', 'artifact:upload', 'hub:read'],
    expiresAt: Date.now() + 600000,
  });
const artifacts = new HubArtifacts(db, join(root, 'media'));
const other = artifacts.external(owner, {
  projectId: 'beta',
  name: 'Private build',
  externalUrl: 'https://drive.google.com/file/d/example/view',
});
const api = express.Router();
api.use((req, res, next) => {
  if (!runtime.apiBoundary(req, res, next)) res.sendStatus(403);
});
const wrap = (fn: any) => async (req: any, res: any) => {
  try {
    const result = await fn(req, res);
    if (result !== undefined && !res.headersSent) res.json(result);
  } catch (e: any) {
    res.status(e.statusCode ?? 400).json({ error: e.message });
  }
};
const hub = mountCommunicationHub(api, {
  db,
  office,
  artifacts,
  wrap,
  orchestration: { store, engine, executionViews: () => [] },
  actor: (...args) => security.actor(...args),
  stepUp: (req) => {
    security.requireOwnerStepUp(req);
  },
});
mountScopedHubMcp(app, security, db, office);
app.use('/api', api);
app.use(express.static('public', { index: false }));
app.use('/vendor/fonts', express.static('node_modules/@fontsource'));
const wss = new WebSocketServer({ noServer: true }),
  subscribers = new WeakSet<any>(),
  broadcast = createOfficeBroadcast(wss, subscribers);
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url!, origin);
  if (url.pathname !== '/ws' || !runtime.socketAllowed(req, url)) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    subscribers.add(ws);
    wss.emit('connection', ws);
  });
});
office.on('changed', () => broadcast('changed', null));
const browser = await chromium.launch({
  headless: true,
  ...(process.env.HUB_BROWSER_CHANNEL ? { channel: process.env.HUB_BROWSER_CHANNEL } : {}),
});
const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1500, height: 1040 },
    locale: 'en-US',
  }),
  page = await context.newPage();
const errors: string[] = [],
  frames: string[] = [],
  urls: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text());
});
page.on('request', (r) => urls.push(r.url()));
page.on('websocket', (ws) => {
  urls.push(ws.url());
  ws.on('framereceived', (f) => frames.push(String(f.payload)));
});
page.setDefaultTimeout(9000);
let client = await request.newContext({ ignoreHTTPSErrors: true, baseURL: origin });
const apiRoot = '/api/communication/',
  bearer = (t: string) => ({ authorization: 'Bearer ' + t });
const post = async (path: string, data: any, token = apiToken) => {
  const r = await client.post(apiRoot + path, { data, headers: bearer(token) });
  assert.ok(r.ok(), path + ' ' + r.status());
  return r.json();
};
async function upload(name: string, data: Buffer) {
  const r = await client.post(apiRoot + 'artifacts/upload', {
    data,
    headers: {
      ...bearer(apiToken),
      'content-type': 'application/octet-stream',
      'x-artifact-metadata': encodeURIComponent(JSON.stringify({ ...scope, name })),
    },
  });
  assert.ok(r.ok(), name + ' ' + r.status());
  return r.json();
}
try {
  assert.equal((await client.get('/communication', { maxRedirects: 0 })).status(), 302);
  assert.equal((await client.get('/communication', { headers: { host: 'remote.invalid' } })).status(), 503);
  for (const path of ['/3d/', '/3D/', '/index.html/', '/communication/'])
    assert.equal((await client.get(path, { maxRedirects: 0 })).status(), 302);
  assert.equal(
    (
      await client.post('/hooks/github', { headers: { host: 'remote.invalid' }, data: { test: true } })
    ).status(),
    503,
  );
  assert.equal(hooks, 0);
  assert.ok((await (await client.post('/hooks/github', { data: { test: true } })).json()).raw);
  assert.equal(hooks, 1);
  const remoteHeaders = { host: 'remote.invalid', origin: 'https://remote.invalid' };
  // A test-only attestation in :memory: gates a synthetic Host on the same loopback TLS listener.
  security.approveRemoteGate(owner, {
    confirm: 'ENABLE VERIFIED REMOTE ACCESS',
    commitSha: 'c'.repeat(40),
    backupDigest: 'b'.repeat(64),
    securityReview: 'fixture-only',
    upstreamResolution: 'fixture-only',
    httpsEvidence: 'fixture-only',
  });
  assert.equal(
    (await client.post('/hooks/github', { headers: remoteHeaders, data: { test: true } })).status(),
    403,
  );
  assert.equal(hooks, 1);
  const remoteLogin = await client.post(apiRoot + 'auth/login', {
    headers: remoteHeaders,
    data: { username: 'observe', password: pw },
  });
  assert.equal(remoteLogin.status(), 200);
  const remoteCookie = remoteLogin.headers()['set-cookie'].split(';')[0];
  const remote = { ...remoteHeaders, cookie: remoteCookie };
  assert.equal((await client.get('/communication', { headers: remote, maxRedirects: 0 })).status(), 200);
  const remoteFeed = await client.get(apiRoot + 'context', { headers: remote });
  assert.equal(remoteFeed.status(), 200);
  assert.deepEqual(
    (await remoteFeed.json()).projects.map((p) => p.id),
    ['alpha'],
  );
  for (const path of ['/api/state', '/files/id/file', '/mcp', '/MCP/', '/index.html', '/3d'])
    assert.equal((await client.get(path, { headers: remote, maxRedirects: 0 })).status(), 403);
  db.exec('DELETE FROM hub_remote_gate');
  assert.equal((await client.get(apiRoot + 'context', { headers: remote })).status(), 503);
  await client.dispose();
  client = await request.newContext({ ignoreHTTPSErrors: true, baseURL: origin });
  assert.equal((await client.get(apiRoot + 'feed', { headers: bearer(mcpToken) })).status(), 401);
  const rpc = (token: string, method: string, params = {}) =>
    client.post('/agent-mcp', { headers: bearer(token), data: { jsonrpc: '2.0', id: 1, method, params } });
  assert.equal((await rpc(apiToken, 'tools/list')).status(), 401);
  const tools = (await (await rpc(mcpToken, 'tools/list')).json()).result.tools;
  assert.ok(tools.length >= 5 && tools.every((t) => /^office_(communication|artifact)_/.test(t.name)));
  assert.equal((await rpc(mcpToken, 'tools/call', { name: 'run_command' })).status(), 403);
  await page.goto(origin + '/communication');
  await page.waitForURL('**/hub-login');
  await page.screenshot({ path: out + '/sign-in.png' });
  await page.locator('.office-language').click();
  await page.getByText('Đăng nhập an toàn →').waitFor();
  await page.screenshot({path:out+'/login-vi.png'});
  await page.fill('[name=username]', 'studio');
  await page.fill('[name=password]', pw);
  await page.click('#login button');
  await page.waitForURL('**/communication');
  await page.getByText('Đã kết nối',{exact:true}).waitFor();
  await page.locator('.office-language').click();
  await page.waitForFunction(
    () => document.getElementById('connection')?.textContent === 'Connected to office',
  );
  assert.equal(await page.evaluate(() => document.cookie), '');
  assert.ok(!(await page.content()).includes('__OFFICE_TOKEN__'));
  const cookie = (await context.cookies())[0];
  assert.ok(cookie.secure && cookie.httpOnly && cookie.sameSite === 'Strict');
  const samples = await page.evaluate(`(async()=>{
  const canvas=document.createElement('canvas');canvas.width=800;canvas.height=440;
  const ctx=canvas.getContext('2d');
  const draw=(i)=>{ctx.fillStyle='#172e2b';ctx.fillRect(0,0,800,440);ctx.fillStyle='#b1daa9';ctx.font='bold 18px Arial';ctx.fillText('ALPHA STUDIO    /    VISUAL TEST FIXTURE',44,60);ctx.fillStyle='#ecf8e7';ctx.font='bold 45px Arial';ctx.fillText('Motion study',44,129);ctx.fillStyle='#34544a';ctx.fillRect(44,330,710,8);ctx.fillStyle='#e7bd77';ctx.fillRect(44,330,i,8);ctx.beginPath();ctx.arc(44+i,230,48,0,Math.PI*2);ctx.fill();ctx.fillStyle='#bdd7cd';ctx.font='20px Arial';ctx.fillText('Frame alignment     •     '+i+' px',44,393);};
  draw(240);const before=canvas.toDataURL().split(',')[1];draw(440);const after=canvas.toDataURL().split(',')[1];
  const stream=canvas.captureStream(20),rec=new MediaRecorder(stream,{mimeType:'video/webm;codecs=vp8'}),chunks=[];
  const done=new Promise(r=>rec.onstop=()=>r());rec.ondataavailable=e=>chunks.push(e.data);rec.start();
  for(let i=0;i<32;i++){draw(120+i*15);await new Promise(r=>setTimeout(r,55));}rec.stop();await done;stream.getTracks().forEach(t=>t.stop());
  return {before,after,webm:Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer()))};
 })()`);
  const gif = Buffer.from(
    '47494638396101000100800000ff00000000ff21ff0b4e45545343415045322e300301000000' +
      ['44', '4c'].map((c) => '21f90400140000002c0000000001000100000202' + c + '0100').join('') +
      '3b',
    'hex',
  );
  const wav = Buffer.alloc(16044);
  wav.write('RIFF');
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24);
  wav.writeUInt32LE(16000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(16000, 40);
  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const part of [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 500] /Resources << >> /Contents 4 0 R >>',
    '<< /Length 29 >>\nstream\n0 0.6 0 rg 40 40 300 400 re f\nendstream',
  ]) {
    offsets.push(pdf.length);
    pdf += offsets.length + ' 0 obj\n' + part + '\nendobj\n';
  }
  pdf +=
    'xref\n0 5\n0000000000 65535 f \n' +
    offsets.map((o) => String(o).padStart(10, '0') + ' 00000 n \n').join('') +
    'trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n' +
    pdf.length +
    '\n%%EOF\n';
  const files = [
    await upload('Mockup.png', Buffer.from(samples.before, 'base64')),
    await upload('Player.png', Buffer.from(samples.after, 'base64')),
    await upload('Motion.webm', Buffer.from(samples.webm)),
    await upload('Color.gif', gif),
    await upload('Silent.wav', wav),
    await upload('Report.md', Buffer.from('# Browser test\n<img src=x onerror=alert(1)>')),
    await upload('Report.pdf', Buffer.from(pdf)),
    await post('artifacts/external', {
      ...scope,
      name: 'Desktop build',
      externalUrl: 'https://drive.google.com/file/d/fixture/view',
      buildVersion: 'test-1',
      testStatus: 'Fixture',
      releaseNotes: 'External reference only',
    }),
  ];
  assert.equal((await client.get(files[0].contentUrl)).status(), 401);
  const range = await client.get(files[2].contentUrl, {
    headers: { ...bearer(apiToken), Range: 'bytes=10-49' },
  });
  assert.equal(range.status(), 206);
  assert.equal((await range.body()).length, 40);
  const readOnly = 'aio_api_' + secret();
  security.provisionCredential(owner, {
    agentId: 'worker',
    token: readOnly,
    audience: 'agent-api',
    projects: ['alpha'],
    permissions: ['hub:read'],
    expiresAt: Date.now() + 60000,
  });
  artifacts.external(owner, {
    projectId: 'alpha',
    taskId: 'fixture-task',
    name: 'Scoped build',
    externalUrl: 'https://drive.google.com/file/d/fixture/view',
  });
  const detail = async (token: string) =>
    (await client.get(apiRoot + 'tasks/fixture-task', { headers: bearer(token) })).json();
  assert.equal((await detail(apiToken)).artifacts.length, 1);
  assert.deepEqual((await detail(readOnly)).artifacts, []);
  const message = {
    ...scope,
    key: 'evidence-test',
    recipientIds: ['owner'],
    eventType: 'REVIEW_REQUEST',
    content: 'Review the recorded captures and motion sample. Fixture data only.',
    attachmentIds: files.map((f) => f.id),
  };
  await post('messages', message);
  assert.ok((await post('messages', message)).duplicate);
  await page.reload();
  await page.waitForFunction(() => document.querySelectorAll('.artifact-card').length === 8);
  const card = (name: string) => page.locator('.artifact-card').filter({ hasText: name }).first();
  const show = async (name: string) => card(name).evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await show('Mockup.png');
  await page.waitForFunction(
    () => document.querySelector<HTMLImageElement>('img[alt="Mockup.png"]')?.naturalWidth === 800,
  );
  await page.screenshot({ path: out + '/secure-desktop.png' });
  for (const name of ['Mockup.png', 'Player.png']) await card(name).locator('[data-compare-id]').check();
  await page.getByText('Compare selected evidence', { exact: true }).click();
  await page.locator('.comparison-tools select').selectOption('side');
  await page.locator('[aria-label="Synchronized zoom"]').press('ArrowRight');
  await page.waitForFunction(() =>
    document.querySelector<HTMLElement>('.side-by-side')?.style.transform.includes('scale(1.05)'),
  );
  await page.screenshot({ path: out + '/compare.png' });
  await page.locator('.comparison-tools select').selectOption('overlay');
  await page.locator('[aria-label="Before after divider"]').press('ArrowRight');
  await page.keyboard.press('Escape');
  await page.locator('.compare-bar button').last().click();
  await show('Motion.webm');
  const video = page.locator('video').first();
  await page.waitForFunction(() => !!document.querySelector('video')?.src);
  assert.ok(await video.evaluate((v) => v.paused && !v.autoplay && v.controls));
  await page.waitForFunction(() => !!document.querySelector('video')!.poster);
  await video.evaluate(async (v) => {
    v.muted = true;
    await v.play();
  });
  await page.waitForFunction(() => document.querySelector('video')!.currentTime > 0.5);
  await video.evaluate((v) => {
    v.pause();
    v.currentTime = 0.25;
  });
  await page.waitForFunction(() => Math.abs(document.querySelector('video')!.currentTime - 0.25) < 0.1);
  await page.locator('[aria-label="Playback speed"]').selectOption('1.5');
  await page.locator('.player-options input').check();
  assert.ok(await video.evaluate((v) => v.loop && v.playbackRate === 1.5 && v.videoWidth === 800));
  await page.screenshot({ path: out + '/playback.png' });
  await show('Color.gif');
  const image = card('Color.gif').locator('img');
  await image.evaluate((i) => {
    i.style.width = '90px';
    i.style.height = '90px';
  });
  const hashes = new Set<string>();
  for (let i = 0; i < 7; i++) {
    hashes.add(
      createHash('sha256')
        .update(await image.screenshot())
        .digest('hex'),
    );
    await page.waitForTimeout(95);
  }
  assert.ok(hashes.size >= 2, 'decoded GIF must visibly animate');
  await card('Color.gif').getByText('Pause GIF').click();
  await card('Color.gif').getByText('Replay GIF').click();
  await show('Silent.wav');
  assert.ok(await page.locator('audio').evaluate((a) => a.paused && a.controls && !a.autoplay));
  await page.locator('audio').evaluate(async (a) => {
    a.muted = true;
    await a.play();
    a.pause();
    a.currentTime = 0.3;
  });
  await card('Report.md').locator('summary').click();
  await page.locator('.safe-markdown').waitFor();
  assert.equal(await page.locator('.safe-markdown img').count(), 0);
  await card('Report.pdf').locator('summary').click();
  await page.locator('.pdf-preview').scrollIntoViewIfNeeded();
  await page.waitForFunction(() => {
    const canvas = document.querySelector<HTMLCanvasElement>('canvas.pdf-preview');
    return (
      canvas &&
      canvas.width > 300 &&
      canvas.getContext('2d')!.getImageData(200, 200, 1, 1).data[1] > 100 &&
      canvas.getContext('2d')!.getImageData(200, 200, 1, 1).data[0] < 50
    );
  });
  await page.locator('.pdf-preview').screenshot({ path: out + '/pdf.png' });
  assert.equal(await page.locator('.external-build').count(), 1);

  for (const username of ['observe', 'operate']) {
    const c = await request.newContext({ ignoreHTTPSErrors: true, baseURL: origin });
    const login = await c.post(apiRoot + 'auth/login', {
      headers: { origin },
      data: { username, password: pw },
    });
    const headers = { origin, 'x-csrf-token': (await login.json()).csrf };
    assert.ok(!(await c.get(apiRoot + 'artifacts/' + other.id)).ok());
    assert.equal(
      (await c.post(apiRoot + 'feedback', { headers, data: { action: 'APPROVE', role: 'owner' } })).status(),
      403,
    );
    const control = await c.post(apiRoot + 'tasks/fixture-task/control', {
      headers,
      data: { action: 'pause', confirm: true },
    });
    assert.equal(control.ok(), username === 'operate');
    assert.ok(!(await control.text()).includes('withheld-fixture'));
    assert.ok(
      !(
        await c.post(apiRoot + 'tasks/fixture-task/control', {
          headers,
          data: { action: 'cancel', confirm: true },
        })
      ).ok(),
    );
    await c.dispose();
  }
  assert.equal(controls, 1);
  await page.setViewportSize({ width: 820, height: 960 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.setViewportSize({ width: 390, height: 844 });
  await show('Player.png');
  await page.waitForTimeout(400);
  await page.screenshot({ path: out + '/secure-mobile.png' });
  assert.ok(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <= innerWidth &&
        document.getElementById('feed')!.clientHeight > 180,
    ),
  );
  await page.getByText('Write a message ＋').click();
  await page.locator('#compose-project').selectOption('alpha');
  await page.getByText('Minimize', { exact: true }).click();
  await page.setViewportSize({ width: 1500, height: 1040 });
  broadcast('permission', { secret: apiToken });
  await page.waitForTimeout(500);
  assert.ok(
    frames.length > 0 &&
      frames.every(
        (f) => JSON.parse(f).type === 'communication-invalidated' && JSON.parse(f).payload === null,
      ),
  );
  for (const ws of wss.clients) ws.terminate();
  hub.send(owner, {
    key: 'network-recovery',
    projectId,
    recipientIds: ['worker'],
    eventType: 'INFO',
    content: 'Recovered after a network interruption',
  });
  await page.waitForFunction(
    () =>
      document.getElementById('feed')!.textContent!.includes('Recovered after') ||
      !document.getElementById('unread')!.classList.contains('hidden'),
  );
  if (await page.locator('#unread').isVisible()) await page.click('#unread');
  await page.getByText('Recovered after a network interruption', { exact: true }).waitFor();
  assert.equal(dispatches, 0);
  await card('Player.png').getByText('Review / comment').click();
  await page.locator('.feedback-form select').first().selectOption('APPROVE');
  await page.locator('.feedback-form textarea').fill('Verified the exact revision in the TLS fixture.');
  await page.getByText('Save feedback', { exact: true }).click();
  await page.fill('[placeholder="Your password"]', pw);
  await page.getByText('Confirm', { exact: true }).click();
  await page.getByText('Feedback recorded for this revision.', { exact: true }).waitFor();
  clock.advance(20);
  assert.equal(store.getWorkflow(wf.id)!.state, 'DONE');
  assert.equal(store.listEvents({ workflowId: wf.id }).filter((e) => e.type === 'owner.decision').length, 1);
  assert.equal(dispatches, 0);
  const publicData = JSON.stringify([
    await page.content(),
    frames,
    urls,
    db.prepare('SELECT * FROM hub_auth_audit').all(),
    db.prepare('SELECT * FROM events').all(),
    errors,
  ]);
  for (const value of [pw, apiToken, mcpToken, cookie.value]) assert.ok(!publicData.includes(value));
  assert.ok(!urls.some((u) => u.includes('token=')));
  assert.equal(errors.length, 0, 'unexpected browser errors');
  await page.keyboard.press('Escape');
  await page.getByText('Manage', { exact: true }).click();
  await page.getByText('Review selected for removal').waitFor();
  await page.screenshot({ path: out + '/storage.png' });
  assert.ok(await page.getByLabel('Select Player.png').isDisabled());
  await page.getByText('Project limits', { exact: true }).click();
  await page.getByText('Apply limits').waitFor();
  await page.getByText('Security', { exact: true }).click();
  await page.getByText('Recent authentication activity').waitFor();
  await page.keyboard.press('Escape');
  const rounds = Number(process.env.HUB_STRESS_ROUNDS || 3);
  const started = Date.now();
  let maxRows = 0;
  for (let round = 0; round < rounds; round++) {
    db.exec('BEGIN');
    for (let i = 0; i < 80; i++)
      db.prepare("INSERT INTO events(agent_id,ts,kind,text,data) VALUES('system',?,'system',?,?)").run(
        Date.now(),
        'Burst ' + round + ' / ' + i,
        JSON.stringify({ projectId }),
      );
    db.exec('COMMIT');
    office.emit('changed');
    await page.waitForTimeout(620);
    if (await page.locator('#unread').isVisible()) await page.click('#unread');
    await page.waitForFunction(
      (t) => document.getElementById('feed')!.textContent!.includes(t),
      'Burst ' + round + ' / 79',
    );
    const ids = await page
      .locator('.message')
      .evaluateAll((rows) => rows.map((row) => row.getAttribute('data-id')));
    assert.equal(new Set(ids).size, ids.length);
    maxRows = Math.max(maxRows, ids.length);
    assert.ok(ids.length <= 100);
  }
  assert.equal(dispatches, 0);
  assert.equal(errors.length, 0);
  const stress = { events: rounds * 80, elapsedMs: Date.now() - started, maxRows };
  await page.getByText('Manage', { exact: true }).click();
  await page.getByText('Security', { exact: true }).click();
  await page.getByText('Set up authenticator', { exact: true }).click();
  const enrollmentCode = page.locator('.admin-panel code');
  const confirmationPassword = page.getByPlaceholder('Your password', { exact: true });
  await enrollmentCode.or(confirmationPassword).first().waitFor();
  const reconfirmedAfterStress = await confirmationPassword.isVisible();
  if (reconfirmedAfterStress) {
    await confirmationPassword.fill(pw);
    await page.getByRole('button', { name: 'Confirm', exact: true }).click();
  }
  const enrollment = await enrollmentCode.textContent();
  await page.fill('[placeholder="6-digit code"]', totp(enrollment, Math.floor(Date.now() / 30000)));
  await page.getByText('Confirm and revoke sessions', { exact: true }).click();
  const codes = page.locator('.recovery-codes');
  await codes.waitFor();
  const recovery = (await codes.innerText()).split('\n');
  assert.ok(recovery.length === 8 && new Set(recovery).size === 8);
  assert.equal(await page.locator('.admin-nav,dialog header button').count(), 0);
  assert.equal((await context.request.get(origin + apiRoot + 'auth/session')).status(), 401);
  await page.keyboard.press('Escape');
  office.emit('changed');
  await page.waitForTimeout(550);
  assert.ok((await codes.isVisible()) && (await codes.innerText()) === recovery.join('\n'));
  await page.getByText('I saved my recovery codes · Sign in again', { exact: true }).click();
  await page.waitForURL('**/hub-login');
  await page.fill('[name=username]', 'studio');
  await page.fill('[name=password]', pw);
  await page.fill('[name=totp]', recovery[0]);
  await page.click('#login button');
  await page.waitForURL('**/communication');
  assert.ok(!(await page.content()).includes(recovery[0]));
  assert.equal(
    (
      await client.post(apiRoot + 'auth/login', {
        headers: { origin },
        data: { username: 'studio', password: pw, totp: recovery[0] },
      })
    ).status(),
    401,
  );
  await page.getByText('Sign out', { exact: true }).click();
  await page.waitForURL('**/hub-login');
  assert.equal((await context.request.get(origin + files[0].contentUrl)).status(), 401);
  const report = {
    fixture: 'isolated loopback HTTPS, temporary self-signed certificate',
    browser: browser.version(),
    attachments: files.length,
    stress,
    reconfirmedAfterStress,
    simulatedRemoteHost: true,
    mfaEnrollmentAndRecovery: true,
    gifDistinctFrames: hashes.size,
    rangeStatus: range.status(),
    invalidationFrames: frames.length,
    reconnect: true,
    ownerDecisions: 1,
    dispatches,
    operatorPause: controls,
    errors: errors.length,
  };
  writeFileSync(out + '/remote-report.json', JSON.stringify(report, null, 2));
  console.log(report);
} catch (e) {
  // Never capture failure screens containing authentication or recovery material.
  console.log(
    'Browser errors:',
    errors.map((s) => s.split('https://')[0].slice(0, 120)),
  );
  throw e;
} finally {
  await client.dispose();
  await browser.close();
  for (const ws of wss.clients) ws.terminate();
  wss.close();
  server.closeAllConnections();
  server.close();
  engine.stop();
  db.close();
  assert.equal(dirname(root), resolve(tmpdir()));
  rmSync(root, { recursive: true, force: true });
}
