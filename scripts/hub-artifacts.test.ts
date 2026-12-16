import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  symlinkSync,
  readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { HubArtifacts, DEFAULT_ARTIFACT_POLICY } from '../src/hubArtifacts.ts';
import { CommunicationHub, type HubPrincipal } from '../src/communicationHub.ts';
import express from 'express';
import { mountArtifactRoutes } from '../src/hubArtifactRoutes.ts';
const owner: HubPrincipal = { id: 'owner', type: 'owner' },
  agent: HubPrincipal = { id: 'agent-a', type: 'agent', projects: ['project-a'] },
  viewer: HubPrincipal = { id: 'viewer', type: 'viewer', projects: ['project-a'] };
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j2AAAAABJRU5ErkJggg==',
  'base64',
);
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'hub-artifacts-')),
    db = new DatabaseSync(join(root, 'test.db'));
  db.exec(
    `CREATE TABLE projects(id TEXT PRIMARY KEY,name TEXT);INSERT INTO projects VALUES('project-a','A'),('project-b','B');CREATE TABLE agents(id TEXT PRIMARY KEY);INSERT INTO agents VALUES('agent-a');CREATE TABLE tasks(id TEXT PRIMARY KEY,project_id TEXT,status TEXT);INSERT INTO tasks VALUES('task-a','project-a','queued');CREATE TABLE events(id INTEGER PRIMARY KEY AUTOINCREMENT,agent_id TEXT,task_id TEXT,ts INTEGER,kind TEXT,text TEXT,data TEXT);CREATE TABLE orch_workflows(id TEXT PRIMARY KEY,project_id TEXT,revision INTEGER,sha TEXT);INSERT INTO orch_workflows VALUES('wf-a','project-a',4,'${'a'.repeat(40)}');`,
  );
  const artifacts = new HubArtifacts(db, join(root, 'artifacts'));
  return {
    root,
    db,
    artifacts,
    close: () => {
      db.close();
      assert.ok(resolve(root).startsWith(resolve(tmpdir())));
      rmSync(root, { recursive: true, force: true });
    },
  };
}
const image = {
  projectId: 'project-a',
  name: 'player.png',
  mime: 'image/png',
  taskId: 'task-a',
  workflowId: 'wf-a',
  revision: 4,
  sha: 'a'.repeat(40),
};
test('streamed image snapshot preserves bytes/checksum, links message/evidence, and survives DB reopen', async () => {
  const f = setup();
  try {
    const a = await f.artifacts.ingest(agent, image, Readable.from([png]), png.length);
    assert.equal(a.checksum, createHash('sha256').update(png).digest('hex'));
    assert.deepEqual(readFileSync(f.artifacts.content(owner, a.id)), png);
    const hub = new CommunicationHub(f.db);
    hub.send(agent, {
      key: 'artifact-msg-1',
      projectId: 'project-a',
      recipientIds: ['owner'],
      eventType: 'REVIEW_REQUEST',
      content: 'Player evidence',
      attachmentIds: [a.id],
      workflowId: 'wf-a',
      revision: 4,
      sha: 'a'.repeat(40),
    });
    assert.equal(hub.page({}, owner).messages[0].attachments[0].id, a.id);
    assert.equal((f.db.prepare('SELECT COUNT(*) n FROM hub_artifact_links').get() as any).n, 1);
    const second = new DatabaseSync(join(f.root, 'test.db'));
    try {
      const reopened = new HubArtifacts(second, join(f.root, 'artifacts'));
      assert.equal(reopened.get(owner, a.id).checksum, a.checksum);
      assert.equal((await reopened.verify(owner, a.id)).verified, true);
    } finally {
      second.close();
    }
  } finally {
    f.close();
  }
});
test('same-project blobs deduplicate without leaking cross-project content or Owner-only metadata', async () => {
  const f = setup();
  try {
    const a = await f.artifacts.ingest(agent, image, Readable.from([png]));
    await f.artifacts.ingest(agent, { ...image, name: 'copy.png' }, Readable.from([png]));
    assert.equal(f.artifacts.storage(owner).usedBytes, png.length);
    await f.artifacts.ingest(owner, { projectId: 'project-b', name: 'other.png' }, Readable.from([png]));
    assert.equal(f.artifacts.storage(owner).usedBytes, png.length * 2);
    assert.equal(f.artifacts.list(agent).length, 2);
    assert.throws(() => f.artifacts.get({ id: 'b', type: 'agent', projects: ['project-b'] }, a.id), /scope/);
    const secret = await f.artifacts.ingest(
      owner,
      { ...image, name: 'private.png', visibility: 'owner' },
      Readable.from([png]),
    );
    assert.throws(() => f.artifacts.get(viewer, secret.id), /Owner/);
    await assert.rejects(() => f.artifacts.ingest(viewer, image, Readable.from([png])), /Viewer/);
  } finally {
    f.close();
  }
});
test('signature, extension, text encoding, size and revision mismatches fail closed', async () => {
  const f = setup();
  try {
    await assert.rejects(
      () => f.artifacts.ingest(agent, image, Readable.from([Buffer.from('<script>alert(1)</script>')])),
      /signature/,
    );
    await assert.rejects(
      () => f.artifacts.ingest(agent, { ...image, name: 'active.svg' }, Readable.from([png])),
      /MIME/,
    );
    await assert.rejects(
      () => f.artifacts.ingest(agent, { ...image, name: '../escape.png' }, Readable.from([png])),
      /filename/,
    );
    await assert.rejects(
      () => f.artifacts.ingest(agent, { ...image, revision: 3 }, Readable.from([png])),
      /revision/,
    );
    await assert.rejects(
      () =>
        f.artifacts.ingest(
          agent,
          { projectId: 'project-a', name: 'bad.json' },
          Readable.from([Buffer.from('{bad}')]),
        ),
      /JSON/,
    );
    await assert.rejects(
      () =>
        f.artifacts.ingest(
          agent,
          { projectId: 'project-a', name: 'bad.txt' },
          Readable.from([Buffer.from([0xff, 0xfe])]),
        ),
      /encoded|encoding|valid/i,
    );
    f.artifacts.configure('project-a', { imageBytes: 10 }, owner);
    await assert.rejects(() => f.artifacts.ingest(agent, image, Readable.from([png]), png.length), /size/);
    assert.equal(f.artifacts.list(owner).length, 0);
  } finally {
    f.close();
  }
});
test('local register accepts only real approved artifact roots and snapshots mutable source', async () => {
  const f = setup();
  try {
    const allowed = join(f.root, 'allowed'),
      outside = join(f.root, 'outside');
    mkdirSync(allowed);
    mkdirSync(outside);
    writeFileSync(join(allowed, 'ok.png'), png);
    writeFileSync(join(outside, 'no.png'), png);
    f.artifacts.configure('project-a', { allowedRoots: [allowed] }, owner);
    const a = await f.artifacts.registerLocal(agent, image, join(allowed, 'ok.png'));
    writeFileSync(join(allowed, 'ok.png'), 'changed');
    assert.deepEqual(readFileSync(f.artifacts.content(owner, a.id)), png);
    await assert.rejects(
      () => f.artifacts.registerLocal(agent, image, join(allowed, '..', 'outside', 'no.png')),
      /outside/,
    );
    symlinkSync(outside, join(allowed, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(
      () => f.artifacts.registerLocal(agent, image, join(allowed, 'escape', 'no.png')),
      /outside/,
    );
  } finally {
    f.close();
  }
});
test('storage junction cannot publish outside root and failed upload releases live reservation', async () => {
  const f = setup();
  try {
    const outside = join(f.root, 'outside');
    mkdirSync(outside);
    const key = createHash('sha256').update('project-a').digest('hex').slice(0, 24);
    symlinkSync(outside, join(f.artifacts.root, key), process.platform === 'win32' ? 'junction' : 'dir');
    await assert.rejects(() => f.artifacts.ingest(agent, image, Readable.from([png])), /escape/);
    assert.deepEqual(readdirSync(outside), []);
    assert.equal((f.db.prepare('SELECT COUNT(*) n FROM hub_upload_reservations').get() as any).n, 0);
  } finally {
    f.close();
  }
});
test('concurrent upload and confirmed cleanup releases storage without resurrecting tombstones', async () => {
  const f = setup();
  try {
    f.artifacts.configure('project-a', { concurrentUploads: 1 }, owner);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    async function* slow() {
      await held;
      yield png;
    }
    const first = f.artifacts.ingest(agent, image, slow(), png.length);
    await assert.rejects(() => f.artifacts.ingest(agent, image, Readable.from([png])), /concurrency/);
    release();
    const a = await first;
    const bytes = f.artifacts.storage(owner).usedBytes;
    const plan = f.artifacts.planCleanup(owner, [a.id]);
    await f.artifacts.cleanup(owner, plan.planId, plan.confirmation);
    assert.equal(f.artifacts.storage(owner).usedBytes, 0);
    assert.equal(new HubArtifacts(f.db, f.artifacts.root).storage(owner).usedBytes, 0);
    assert.ok(bytes > 0);
  } finally {
    f.close();
  }
});
test('protected evidence cannot be cleaned; external builds require approved HTTPS host and reveal no local path', async () => {
  const f = setup();
  try {
    const a = await f.artifacts.ingest(agent, image, Readable.from([png]));
    f.artifacts.preserve(owner, a.id, true);
    assert.throws(() => f.artifacts.planCleanup(owner, [a.id]), /Preserved/);
    f.artifacts.preserve(owner, a.id, false);
    f.db.prepare('UPDATE hub_artifacts SET evidence=1 WHERE id=?').run(a.id);
    assert.throws(() => f.artifacts.planCleanup(owner, [a.id]), /evidence/);
    assert.throws(
      () =>
        f.artifacts.external(agent, {
          projectId: 'project-a',
          name: 'build.zip',
          externalUrl: 'http://drive.google.com/x',
        }),
      /approved/,
    );
    assert.throws(
      () =>
        f.artifacts.external(agent, {
          projectId: 'project-a',
          name: 'build.zip',
          externalUrl: 'https://evil.example/x',
        }),
      /approved/,
    );
    const card = f.artifacts.external(agent, {
      projectId: 'project-a',
      name: 'build.zip',
      externalUrl: 'https://drive.google.com/file/d/example/view',
      buildVersion: 'r4',
      testStatus: 'PASS',
      checksum: 'b'.repeat(64),
    });
    assert.equal(card.contentUrl, null);
    assert.equal(card.build.version, 'r4');
    assert.ok(!JSON.stringify(a).includes('storage_key'));
  } finally {
    f.close();
  }
});
test('post-upload mutation is detected before evidence acceptance; crashed staging is recoverable only by Owner', async () => {
  const f = setup();
  try {
    const a = await f.artifacts.ingest(agent, image, Readable.from([png]));
    writeFileSync(f.artifacts.content(owner, a.id), Buffer.alloc(png.length));
    await assert.rejects(() => f.artifacts.verify(owner, a.id), /integrity/);
    const id = '00000000-0000-4000-8000-000000000099';
    mkdirSync(join(f.artifacts.root, '.incoming'), { recursive: true });
    writeFileSync(join(f.artifacts.root, '.incoming', id), 'incomplete');
    f.db.prepare('INSERT INTO hub_upload_reservations VALUES(?,?,?,?)').run(id, 'project-a', 100, 1);
    assert.equal(f.artifacts.stalled(owner).length, 1);
    await assert.rejects(() => f.artifacts.recoverStaged(agent, id, `REMOVE STAGED ${id}`), /Owner/);
    await f.artifacts.recoverStaged(owner, id, `REMOVE STAGED ${id}`);
    assert.equal(f.artifacts.stalled(owner).length, 0);
  } finally {
    f.close();
  }
});
test('authenticated raw upload and Range download traverse actual artifact routes, never public static storage', async () => {
  const f = setup(),
    app = express(),
    api = express.Router();
  app.use(express.json());
  const actor = (req: any) => {
    if (req.headers.authorization !== 'Bearer fixture-owner')
      throw Object.assign(Error('Unauthorized'), { statusCode: 401 });
    return owner;
  };
  const wrap = (fn: any) => async (req: any, res: any) => {
    try {
      const result = await fn(req, res);
      if (result !== undefined && !res.headersSent) res.json(result);
    } catch (error: any) {
      res.status(error.statusCode ?? 400).json({ error: error.message });
    }
  };
  mountArtifactRoutes(api, {
    store: f.artifacts,
    actor,
    stepUp: (req) => {
      actor(req);
    },
    wrap,
  });
  app.use('/api', api);
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.on('listening', r));
  const url = `http://127.0.0.1:${(server.address() as any).port}/api/communication/artifacts`;
  try {
    const headers = {
      authorization: 'Bearer fixture-owner',
      'content-type': 'application/octet-stream',
      'x-artifact-metadata': JSON.stringify(image),
    };
    const upload = await fetch(`${url}/upload`, { method: 'POST', headers, body: png });
    assert.equal(upload.status, 200);
    const a = await upload.json();
    assert.equal((await fetch(`${url}/${a.id}/content`)).status, 401);
    const range = await fetch(`${url}/${a.id}/content`, {
      headers: { authorization: 'Bearer fixture-owner', range: 'bytes=0-7' },
    });
    assert.equal(range.status, 206);
    assert.equal(range.headers.get('content-range'), `bytes 0-7/${png.length}`);
    assert.deepEqual(Buffer.from(await range.arrayBuffer()), png.subarray(0, 8));
    assert.equal(range.headers.get('x-content-type-options'), 'nosniff');
    assert.ok(range.headers.get('content-disposition')!.startsWith('inline'));
    assert.equal((await fetch(`${url}/../data/artifacts`)).status, 404);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    f.close();
  }
});

test('equal timestamps, shared blobs, resumed cleanup and provider bypass protection', async () => {
  const f = setup();
  try {
    const store = f.artifacts;
    await assert.rejects(
      () =>
        store.ingest(agent, { ...image, externalUrl: 'https://unapproved.invalid/' }, Readable.from([png])),
      /external/,
    );
    const a = await store.ingest(agent, image, Readable.from([png])),
      b = await store.ingest(agent, image, Readable.from([png]));
    f.db.exec('UPDATE hub_artifacts SET created_at=10');
    const first = store.list(owner, { limit: 1 })[0];
    assert.notEqual(store.list(owner, { before: first.cursor })[0].id, first.id);
    const plan = store.planCleanup(owner, [a.id]);
    await assert.rejects(() => store.cleanup(owner, plan.planId, 'wrong'), /confirmation/);
    assert.equal((await store.cleanup(owner, plan.planId, plan.confirmation)).reclaimedBytes, 0);
    assert.ok((await store.verify(owner, b.id)).verified);
    const last = store.planCleanup(owner, [b.id]);
    f.db.exec(
      "CREATE TRIGGER fixture_ledger BEFORE DELETE ON hub_artifact_blobs BEGIN SELECT RAISE(ABORT,'simulated interruption'); END",
    );
    await assert.rejects(() => store.cleanup(owner, last.planId, last.confirmation), /interruption/);
    f.db.exec('DROP TRIGGER fixture_ledger');
    const after = new HubArtifacts(f.db, store.root);
    assert.equal((await after.cleanup(owner, last.planId, last.confirmation)).reclaimedBytes, png.length);
    await assert.rejects(() => after.cleanup(owner, last.planId, last.confirmation), /unavailable/);
  } finally {
    f.close();
  }
});

test('a vanished source never becomes visible; unpublished storage requires explicit recovery', async () => {
  const f = setup();
  try {
    const store = f.artifacts;
    await assert.rejects(
      () =>
        store.ingest(agent, image, Readable.from([png]), png.length, async () => {
          throw Error('source changed');
        }),
      /source changed/,
    );
    assert.equal(store.list(owner).length, 0);
    assert.equal(store.storage(owner).usedBytes, 0);
    f.db.exec(
      "CREATE TRIGGER fixture_metadata BEFORE INSERT ON hub_artifacts BEGIN SELECT RAISE(ABORT,'publication failure'); END",
    );
    await assert.rejects(
      () => store.ingest(agent, image, Readable.from([png]), png.length),
      /rejected|publication/,
    );
    const recovered = new HubArtifacts(f.db, store.root),
      item = recovered.storage(owner).orphans[0];
    assert.equal(recovered.list(owner).length, 0);
    assert.ok(item);
    assert.equal(recovered.storage(agent).orphans.length, 0);
    const confirmation = 'REMOVE ORPHAN ' + item.recoveryId;
    await assert.rejects(() => recovered.recoverOrphan(agent, item.recoveryId, confirmation), /Owner/);
    assert.equal(
      (await recovered.recoverOrphan(owner, item.recoveryId, confirmation)).reclaimedBytes,
      png.length,
    );
    assert.equal(recovered.storage(owner).usedBytes, 0);
  } finally {
    f.close();
  }
});

test('a deleted record does not hide interrupted republication of identical bytes', async () => {
  const f = setup();
  try {
    const original = await f.artifacts.ingest(agent, image, Readable.from([png]), png.length);
    const plan = f.artifacts.planCleanup(owner, [original.id]);
    await f.artifacts.cleanup(owner, plan.planId, plan.confirmation);
    assert.equal(f.artifacts.storage(owner).usedBytes, 0);
    f.db.exec(
      "CREATE TRIGGER publication_interrupt BEFORE INSERT ON hub_artifacts BEGIN SELECT RAISE(ABORT,'interrupted'); END",
    );
    await assert.rejects(
      () => f.artifacts.ingest(agent, image, Readable.from([png]), png.length),
      /rejected|interrupted/,
    );
    const restored = new HubArtifacts(f.db, f.artifacts.root);
    assert.equal(restored.list(owner).length, 0);
    const state = restored.storage(owner);
    assert.equal(state.usedBytes, png.length);
    assert.equal(state.orphans.length, 1);
    const { recoveryId } = state.orphans[0];
    const confirmation = 'REMOVE ORPHAN ' + recoveryId;
    f.db.prepare('UPDATE hub_artifacts SET preserved=1 WHERE id=?').run(original.id);
    assert.equal(restored.storage(owner).orphans.length, 0);
    await assert.rejects(() => restored.recoverOrphan(owner, recoveryId, confirmation), /unavailable/);
    f.db.prepare('UPDATE hub_artifacts SET preserved=0 WHERE id=?').run(original.id);
    assert.equal((await restored.recoverOrphan(owner, recoveryId, confirmation)).reclaimedBytes, png.length);
    assert.equal(restored.storage(owner).usedBytes, 0);
  } finally {
    f.close();
  }
});
