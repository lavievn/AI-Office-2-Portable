import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { backupOffice } from './hub-provision.ts';
import { HubArtifacts } from '../src/hubArtifacts.ts';
import { HubFeedback } from '../src/hubFeedback.ts';
import { HubSecurity } from '../src/hubSecurity.ts';
import { CommunicationHub } from '../src/communicationHub.ts';
import { OrchestrationStore } from '../src/orchestration/store.ts';
import { MockClock } from '../src/orchestration/clock.ts';
test('real Office schema, live WAL backup, additive restart, private event isolation and retention', async () => {
  const root = mkdtempSync(join(tmpdir(), 'hub-migration-')),
    original = process.env.DB_PATH;
  process.env.DB_PATH = join(root, 'test.db');
  const { db, repo } = await import('../src/db.ts');
  try {
    db.exec(`PRAGMA wal_autocheckpoint=0;
 INSERT INTO projects(id,name,workspace_path,created_at,updated_at) VALUES ('alpha','A','fixture',10,10);
 INSERT INTO agents(id,name,department_id,provider,created_at) VALUES ('worker','A','fixture','external-worker',10);
 INSERT INTO tasks(id,project_id,agent_id,prompt,status,created_at) VALUES ('task','alpha','worker','withheld','queued',10);
 INSERT INTO events(agent_id,task_id,ts,kind,text,data) VALUES ('owner','task',1,'system','legacy','{bad'),('owner','task',2,'status','active',NULL);`);
    const rows = () => db.prepare('SELECT * FROM events ORDER BY id').all();
    const before = rows(),
      saved = await backupOffice(process.env.DB_PATH, root);
    assert.match(saved.sha256, /^[a-f0-9]{64}$/);
    const store = new OrchestrationStore(db, new MockClock());
    for (let i = 0; i < 2; i++) {
      new CommunicationHub(db);
      new HubSecurity(db, { origins: [] });
      new HubFeedback(db, new HubArtifacts(db, join(root, 'media')), {
        store,
        engine: {},
        assignTask: () => {
          throw Error('Unexpected dispatch');
        },
      });
    }
    assert.deepEqual(rows(), before);
    assert.equal(db.prepare('PRAGMA quick_check').get()?.quick_check, 'ok');
    const hub = new CommunicationHub(db),
      owner = { id: 'owner', type: 'owner' as const };
    const input = {
      eventType: 'INFO',
      taskId: 'task',
      recipientIds: ['worker'],
      projectId: 'alpha',
      content: 'Owner-only fixture',
      key: 'private-record',
      visibility: 'owner',
    };
    hub.send(owner, input);
    assert.ok(JSON.stringify(hub.page({}, owner)).includes(input.content));
    assert.ok(
      !JSON.stringify([
        repo.recentEvents(),
        repo.listEvents('owner'),
        repo.listTaskEvents('task'),
        hub.page(),
      ]).includes(input.content),
    );
    db.exec("INSERT INTO events(agent_id,ts,kind,text) VALUES ('owner',100,'system','later')");
    repo.pruneEvents(1);
    assert.ok(hub.send(owner, input).duplicate);
    assert.equal(repo.recentEvents().length, 1);
    const restored = new DatabaseSync(saved.target, { readOnly: true });
    try {
      assert.deepEqual(restored.prepare('SELECT * FROM events ORDER BY id').all(), before);
      assert.equal(
        restored.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'hub_%'").all().length,
        0,
      );
    } finally {
      restored.close();
    }
  } finally {
    db.close();
    if (original === undefined) delete process.env.DB_PATH;
    else process.env.DB_PATH = original;
    assert.equal(dirname(root), resolve(tmpdir()));
    rmSync(root, { recursive: true, force: true });
  }
});
