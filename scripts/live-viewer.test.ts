import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { publicText, sanitizeSnapshot, encryptStatus, publicId } from '../src/liveViewer.ts';
// @ts-ignore Browser ES module deliberately shared by both runtimes.
import { decryptStatus } from '../public/js/viewer-crypto.js';

test('span sanitizer preserves prose, repository and branch names while removing private spans', () => {
  process.env.TEST_VIEWER_SECRET = 'private-canary-value';
  const unsafe = ['ghp_abcd', 'sk-abcd', 'C:\\Users\\owner\\.env', 'D:/work/private', '/home/owner/work', '/project/private', '"D:/project space/private"', 'PRIVATE_SETTING=canary', '100.80.1.2', 'owner@company.com', 'server.ts.net', 'token=abcdef', 'private-canary-value', '2001:db8::1', 'secret-host.local', 'Bearer credentials'];
  for(const value of unsafe) {
    const text = publicText('Review example-org/petrichor (feature/viewer): ' + value, 500);
    assert.ok(text.startsWith('Review example-org/petrichor (feature/viewer): '));
    assert.ok(!text.includes(value), value);
    assert.match(text, /redacted-(path|secret)/);
  }
  delete process.env.TEST_VIEWER_SECRET;
});
test('snapshot exports bounded messages, task responses, reviewer verdict, feed and estimated cost', () => {
  const events = Array.from({length:40},(_,i)=>({agentId:'dev',kind:'message',text:'Progress owner/repo '+i,ts:Date.now()}));
  const payload = sanitizeSnapshot({agents:[{id:'dev',status:'working',provider:'codex',messages:events}],feed:events,tasks:Array.from({length:30},(_,i)=>({id:i,title:'Task '+i,agentId:'dev',status:i%2?'running':'done',prompt:'Implement viewer',result:'Done',acceptanceNote:'PASS'})),usage:{agents:[{agentId:'dev',input:1000000,output:1000000,costUsd:0},{agentId:'total',totalTokens:1000000}]}});
  assert.equal(payload.agents[0].messages.length,10);
  assert.equal(payload.feed.length,30);
  assert.ok(payload.activeTasks.length+payload.recentTasks.length<=15);
  assert.equal(payload.activeTasks[0].response,'Done');
  assert.equal(payload.activeTasks[0].reviewerVerdict,'PASS');
  assert.equal(payload.costSummary.total.costUsd,12);
  assert.equal(payload.costSummary.agents.length,2);
  assert.ok(Buffer.byteLength(JSON.stringify(payload))<=150000);
  assert.equal(publicId('dev'),publicId('dev'));
});

test('Node AES-GCM output decrypts using actual browser Web Crypto module', async () => {
  const payload = sanitizeSnapshot({ agents: [], tasks: [] });
  const a = encryptStatus(payload, 'correct horse battery staple');
  assert.deepEqual(await decryptStatus(a, 'correct horse battery staple'), payload);
  assert.notEqual(a.iv, encryptStatus(payload, 'correct horse battery staple').iv);
  await assert.rejects(decryptStatus(a, 'wrong'));
  const bytes = Buffer.from(a.data, 'base64'); bytes[0] ^= 1;
  await assert.rejects(decryptStatus({ ...a, data: bytes.toString('base64') }, 'correct horse battery staple'));
});

test('static entry reuses original scene, relative assets and no backend token', async () => {
  const html = await readFile('viewer-dist/index.html', 'utf8');
  assert.match(html, /\.\/js\/main.js/); assert.match(html, /viewer-mode.js/);
  assert.ok(!html.includes('__OFFICE_TOKEN__')); assert.ok(!html.includes('"/vendor/'));
  const scene = await readFile('public/js/scene/office3d.js', 'utf8');
  assert.equal(await readFile('viewer-dist/js/scene/office3d.js', 'utf8'), scene);
});

test('publisher only exports static outputs, replaces encryption mode, and never force-pushes', async () => {
  const { publishViewer, startViewerSync } = await import('../src/liveViewerSync.ts');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { mkdir, mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { resolve, join } = await import('node:path');
  const exec = promisify(execFile);
  await mkdir('.viewer-publish', { recursive: true });
  const owned = await mkdtemp(resolve('.viewer-publish', 'test-'));
  const assets = join(owned,'assets'); await mkdir(assets);
  for(const name of ['js','models','vendor']) await mkdir(join(assets,name));
  for(const name of ['index.html','viewer-mode.js','viewer-layout.json','.env']) await writeFile(join(assets,name),name === '.env' ? 'PRIVATE_CANARY=never-export' : '{}');
  const remote = join(owned, 'remote.git');
  await exec('git', ['init', '--bare', remote]);
  const calls: string[][] = [];
  const run = async (command: string, args: string[], options: any) => {
    calls.push(args);
    return exec(command, args.map(a => a === 'https://github.com/example/viewer.git' ? remote : a), options);
  };
  try {
    const payload = sanitizeSnapshot({ agents: [], tasks: [] });
    const env = { LIVE_VIEWER_GIT_REMOTE: 'https://github.com/example/viewer.git', LIVE_VIEWER_GIT_BRANCH: 'gh-pages' };
    await publishViewer(payload, env, run as any, false, assets);
    assert.equal((await exec('git', ['--git-dir', remote, 'rev-list', '--count', 'gh-pages'])).stdout.trim(), '1');
    await publishViewer(payload, { ...env, LIVE_VIEWER_PASSPHRASE: 'fixture-passphrase' }, run as any, false, assets);
    const files = (await exec('git', ['--git-dir', remote, 'ls-tree', '-r', '--name-only', 'gh-pages'])).stdout;
    assert.match(files, /live-status.enc.json/);
    assert.ok(!files.split('\n').includes('live-status.json'));
    assert.ok(!/^src\/|^\.env$|^office.config.json$|^js\/dashboard.js$/m.test(files));
    assert.equal(calls.some(args => args.some(a => /--force|^\+/.test(a))), false);
    const encrypted = JSON.parse((await exec('git', ['--git-dir', remote, 'show', 'gh-pages:live-status.enc.json'])).stdout);
    assert.deepEqual(await decryptStatus(encrypted, 'fixture-passphrase'), payload);
    await publishViewer({...payload, updatedAt:'status-only-update'}, env, run as any, true);
    const changed = (await exec('git', ['--git-dir', remote, 'diff-tree', '--no-commit-id', '--name-only', '-r', 'gh-pages'])).stdout.trim().split('\n');
    assert.deepEqual(changed.sort(),['live-status.enc.json','live-status.json']);
    assert.match((await exec('git',['--git-dir',remote,'ls-tree','--name-only','gh-pages'])).stdout,/index.html/);
    let accessed = false;
    startViewerSync(() => { accessed = true; return {}; }, {})();
    assert.equal(accessed, false);
    await assert.rejects(publishViewer(payload, { ...env, LIVE_VIEWER_GIT_BRANCH: 'main' }, run as any));
  } finally { await rm(owned, { recursive: true, force: true }); }
});

test('local authentication stays on loopback and protects dynamically generated backend tokens', async () => {
  const { localViewerToken } = await import('../src/viewerLocal.ts');
  const token = '0123456789abcdef0123456789abcdef0123456789abcdef';
  let called = false;
  const fake = async (url:any, options:any) => {
    called = true; assert.equal(url,'http://127.0.0.1:4800/3d');
    assert.equal(options.headers.authorization,'Basic '+Buffer.from('fixture:password').toString('base64'));
    return new Response(`<meta name="office-token" content="${token}" />`);
  };
  assert.equal(await localViewerToken({WEB_USER:'fixture',WEB_PASSWORD:'password'},fake as any),token);
  assert.equal(called,true); assert.equal(publicText('Token '+token,100),'Token [redacted-secret]');
  assert.equal(await localViewerToken({OFFICE_TOKEN:token},(()=>{throw Error('Must not fetch');}) as any),token);
});

test('daemon yields to backend-owned sync and refuses duplicate live PID locks without opening ports', async () => {
  const {mkdtemp,mkdir,writeFile,readFile,access,rm} = await import('node:fs/promises');
  const {resolve,join} = await import('node:path');
  const {pathToFileURL} = await import('node:url');
  const {execFile} = await import('node:child_process');
  const {promisify} = await import('node:util');
  const exec = promisify(execFile);
  await mkdir('.viewer-publish',{recursive:true});
  const owned = await mkdtemp(resolve('.viewer-publish','daemon-test-'));
  const envFile = join(owned,'.env'), mock = join(owned,'mock.mjs'), lock=join(owned,'.viewer-daemon.lock');
  await writeFile(envFile,'');
  await writeFile(mock,`globalThis.fetch=async url=>{if(url !== 'http://127.0.0.1:4800/health')throw Error('Unexpected backend access');return new Response(JSON.stringify({viewerSyncActive:true}));};`);
  const args=['--import','tsx','--import',pathToFileURL(mock).href,'scripts/viewer-sync-daemon.ts',envFile];
  const env={...process.env,VIEWER_ENV_FILE:envFile,OFFICE_TOKEN:'fixture-local-token',LIVE_VIEWER_GIT_REMOTE:'https://github.com/example-org/petrichor-viewer.git',LIVE_VIEWER_EXPECTED_REMOTE:'https://github.com/example-org/petrichor-viewer.git'};
  try {
    const result=await exec(process.execPath,args,{env,timeout:15000});
    assert.match(result.stdout,/Backend viewer sync active; daemon exiting/);
    await assert.rejects(access(lock));
    await writeFile(lock,String(process.pid));
    await assert.rejects(exec(process.execPath,args,{env,timeout:15000}));
    assert.equal(await readFile(lock,'utf8'),String(process.pid));
  }finally{await rm(owned,{recursive:true,force:true,maxRetries:5,retryDelay:200});}
});

test('sanitizeSnapshot preserves task timestamps, prioritizes active over paused, and supports new peer agents', () => {
  const now = Date.now();
  const payload = sanitizeSnapshot({
    agents: [
      { id: 'neon', name: 'Neon Local', role: 'Local', status: 'working', departmentId: 'eng' },
      { id: 'neon-cloud', name: 'Neon Cloud 1', role: 'Cloud', status: 'idle', departmentId: 'eng' },
      { id: 'neon-cloud-2', name: 'Neon Cloud 2', role: 'Cloud 2', status: 'idle' },
      { id: 'assistant', name: 'LM Studio', role: 'Local AI', status: 'idle' },
    ],
    tasks: [
      { id: 'old-paused', title: 'Old Paused', status: 'paused', agentId: 'neon', createdAt: now - 50000 },
      { id: 'live-run', title: 'Live Running', status: 'working', agentId: 'neon-cloud', createdAt: now - 5000, startedAt: now - 4000 },
      { id: 'finished-ok', title: 'Finished Done', status: 'done', agentId: 'assistant', createdAt: now - 10000, startedAt: now - 9000, finishedAt: now - 1000 },
    ],
  });
  assert.equal(payload.agents.length, 4);
  assert.equal(payload.agents[0].departmentId, publicId('eng'));
  assert.equal(payload.agents[2].departmentId, null);
  assert.equal(payload.activeTasks.length, 2);
  assert.equal(payload.activeTasks[0].status, 'running');
  assert.equal(payload.activeTasks[1].status, 'paused');
  assert.ok(payload.activeTasks[0].updatedAt !== null);
  assert.ok(payload.activeTasks[1].createdAt !== null);
  assert.equal(payload.recentTasks.length, 1);
  assert.equal(payload.recentTasks[0].status, 'done');
  assert.ok(payload.recentTasks[0].finishedAt !== null);
  assert.equal(payload.recentTasks[0].updatedAt, payload.recentTasks[0].finishedAt);
});

test('viewer sync PID lock recovers from stale dead PID and blocks duplicate live publisher', async () => {
  const { acquireViewerSyncLock, releaseViewerSyncLock } = await import('../src/liveViewerSync.ts');
  const { mkdir, mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { join, resolve } = await import('node:path');
  await mkdir(resolve('.viewer-publish'), { recursive: true });
  const dir = await mkdtemp(resolve('.viewer-publish', 'lock-'));
  const lockPath = join(dir, 'test.lock');
  try {
    await writeFile(lockPath, '99999999', 'utf8'); // Dead PID
    assert.equal(acquireViewerSyncLock(lockPath, process.pid), true);
    assert.equal(acquireViewerSyncLock(lockPath, process.pid + 1), false);
    releaseViewerSyncLock(lockPath, process.pid);
    assert.equal(acquireViewerSyncLock(lockPath, process.pid + 1), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('sanitizeSnapshot exports hashed sender/target task beam metadata without leaking raw IDs', () => {
  const payload = sanitizeSnapshot({
    agents: [
      { id: 'pm', name: 'PM', role: 'Lead', status: 'working' },
      { id: 'dev', name: 'Dev', role: 'Coder', status: 'working' },
    ],
    tasks: [
      { id: 'task-1', title: 'Beam test', status: 'running', fromAgentId: 'pm', agentId: 'dev', startedAt: Date.now(), updatedAt: Date.now() },
      { id: 'task-2', title: 'No sender', status: 'running', agentId: 'dev', startedAt: Date.now(), updatedAt: Date.now() },
    ],
  });
  assert.equal(payload.activeTasks.length, 2);
  assert.equal(payload.activeTasks[0].fromAgentId, publicId('pm'));
  assert.equal(payload.activeTasks[0].senderAgentId, publicId('pm'));
  assert.equal(payload.activeTasks[0].targetAgentId, publicId('dev'));
  assert.equal(payload.activeTasks[0].agentId, publicId('dev'));
  assert.equal(payload.activeTasks[1].fromAgentId, null);
  assert.equal(payload.activeTasks[1].senderAgentId, null);
  assert.equal(payload.activeTasks[1].targetAgentId, publicId('dev'));
  assert.ok(!JSON.stringify(payload.activeTasks).includes('"pm"'));
});

test('stale viewer staging checkouts are swept, other entries are kept', async () => {
  const { sweepStaleViewerCheckouts } = await import('../src/liveViewerSync.ts');
  const { mkdtemp, mkdir, writeFile, readdir, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = await mkdtemp(join(tmpdir(), 'viewer-sweep-'));
  try {
    for (const name of ['publish-aaa', 'publish-bbb/.git/objects']) await mkdir(join(root, name), { recursive: true });
    await writeFile(join(root, 'publish-bbb/.git/objects/x'), 'x');
    await mkdir(join(root, 'keep-me'));
    await writeFile(join(root, 'publish-file.txt'), 'not a directory');
    assert.equal(await sweepStaleViewerCheckouts(root), 2);
    assert.deepEqual((await readdir(root)).sort(), ['keep-me', 'publish-file.txt']);
    assert.equal(await sweepStaleViewerCheckouts(join(root, 'missing')), 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});
