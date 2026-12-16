import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { HubArtifacts } from '../src/hubArtifacts.ts';
import { HubFeedback } from '../src/hubFeedback.ts';
import { CommunicationHub, type HubPrincipal } from '../src/communicationHub.ts';
import { OrchestrationStore } from '../src/orchestration/store.ts';
import { OrchestrationEngine } from '../src/orchestration/engine.ts';
import { MockClock } from '../src/orchestration/clock.ts';
const owner: HubPrincipal = { id: 'owner', type: 'owner' };
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j2AAAAABJRU5ErkJggg==',
  'base64',
);
async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'hub-feedback-')),
    db = new DatabaseSync(':memory:');
  db.exec(
    `CREATE TABLE projects(id TEXT PRIMARY KEY);INSERT INTO projects VALUES('project-a');CREATE TABLE agents(id TEXT PRIMARY KEY);INSERT INTO agents VALUES('worker'),('reviewer');CREATE TABLE tasks(id TEXT PRIMARY KEY,project_id TEXT,status TEXT);CREATE TABLE events(id INTEGER PRIMARY KEY AUTOINCREMENT,agent_id TEXT,task_id TEXT,ts INTEGER,kind TEXT,text TEXT,data TEXT);`,
  );
  const store = new OrchestrationStore(db, new MockClock()),
    clock = new MockClock();
  let held = false,
    wakes = 0;
  const ports: any = {
    agentInfo: () => ({ exists: true, providerClass: 'cli', online: true }),
    quota: () => ({
      allowed: !held,
      poolId: 'fixture',
      state: held ? 'HOLD' : 'NORMAL',
      reason: 'fixture',
      waitUntil: null,
    }),
    dispatch: () => `wake-${++wakes}`,
    taskSnapshot: () => undefined,
  };
  const engine = new OrchestrationEngine({ store, clock, ports });
  engine.start();
  const wf = engine.createWorkflow({
    projectId: 'project-a',
    title: 'Fixture visual review',
    responsibleAgentId: 'worker',
    startAt: 'owner',
    sha: 'a'.repeat(40),
    policy: { reviewers: ['reviewer'], quorum: 1 },
  });
  clock.advance(10);
  const artifacts = new HubArtifacts(db, join(root, 'artifacts'));
  const a = await artifacts.ingest(
    owner,
    { projectId: 'project-a', workflowId: wf.id, revision: 1, sha: 'a'.repeat(40), name: 'evidence.png' },
    Readable.from([png]),
  );
  let jobs = 0;
  const receipts = new Map<string, { id: string }>();
  const feedback = new HubFeedback(db, artifacts, {
    engine,
    store,
    assignTask: (_recipient, _prompt, key) => {
      if (!receipts.has(key)) receipts.set(key, { id: `follow-up-${++jobs}` });
      return receipts.get(key)!;
    },
  });
  const input = {
    key: 'feedback-0001',
    projectId: 'project-a',
    workflowId: wf.id,
    revision: 1,
    sha: 'a'.repeat(40),
    artifactIds: [a.id],
    action: 'APPROVE',
    content: 'Reviewed this exact evidence',
    confirm: true,
  };
  return {
    db,
    root,
    store,
    engine,
    clock,
    artifacts,
    feedback,
    wf,
    a,
    input,
    get jobs() {
      return jobs;
    },
    get wakes() {
      return wakes;
    },
    hold: (v: boolean) => (held = v),
    close: () => {
      engine.stop();
      db.close();
      assert.ok(resolve(root).startsWith(resolve(tmpdir())));
      rmSync(root, { recursive: true, force: true });
    },
  };
}
test('Owner approval is evidence-bound, durable and consumed exactly once at the existing gate', async () => {
  const f = await setup();
  try {
    const a = await f.feedback.submit(owner, f.input);
    assert.equal(f.feedback.view(a.id, owner).status, 'pending');
    await f.feedback.submit(owner, f.input);
    f.clock.advance(20);
    assert.equal(f.store.getWorkflow(f.wf.id)!.state, 'DONE');
    assert.equal(
      f.store.listEvents({ workflowId: f.wf.id }).filter((e) => e.type === 'owner.decision').length,
      1,
    );
    assert.equal(f.wakes, 0);
    assert.equal(f.artifacts.get(owner, f.a.id).evidence, true);
    assert.throws(() => f.artifacts.planCleanup(owner, [f.a.id]), /evidence/);
  } finally {
    f.close();
  }
});
test('stale approval is rejected both at submission and when queued event crosses a same-SHA revision change', async () => {
  const f = await setup();
  try {
    await f.feedback.submit(owner, f.input);
    const wf = f.store.getWorkflow(f.wf.id)!;
    wf.revision = 2;
    f.store.saveWorkflow(wf);
    f.clock.advance(20);
    assert.equal(f.store.getWorkflow(wf.id)!.state, 'WAITING_FOR_OWNER');
    const ev = f.store.listEvents({ workflowId: wf.id }).find((e) => e.type === 'owner.decision')!;
    assert.equal(ev.status, 'ignored');
    await assert.rejects(() => f.feedback.submit(owner, { ...f.input, key: 'stale-second' }), /Stale/);
    assert.equal(f.wakes, 0);
  } finally {
    f.close();
  }
});
test('changes request obeys Quota Guardian and resumes one continuation only after recovery', async () => {
  const f = await setup();
  try {
    f.hold(true);
    await f.feedback.submit(owner, { ...f.input, action: 'REQUEST_CHANGES' });
    f.clock.advance(20);
    assert.equal(f.wakes, 0);
    assert.equal(f.store.getWorkflow(f.wf.id)!.state, 'WAITING_FOR_QUOTA');
    f.hold(false);
    f.clock.advance(61000);
    assert.equal(f.wakes, 1);
    f.clock.advance(6000);
    assert.equal(f.wakes, 1);
  } finally {
    f.close();
  }
});
test('follow-up receipt survives response-write failure and restart recovery without a duplicate task', async () => {
  const f = await setup();
  try {
    f.db.exec(
      `CREATE TRIGGER fixture_fail_task_update BEFORE UPDATE OF task_id ON hub_feedback BEGIN SELECT RAISE(ABORT,'fixture write failure'); END;`,
    );
    await assert.rejects(
      () => f.feedback.submit(owner, { ...f.input, action: 'REQUEST_BUILD', recipientId: 'worker' }),
      /fixture/,
    );
    assert.equal(f.jobs, 1);
    f.db.exec('DROP TRIGGER fixture_fail_task_update');
    await f.feedback.recoverPending();
    assert.equal(f.jobs, 1);
    const retry = await f.feedback.submit(owner, {
      ...f.input,
      action: 'REQUEST_BUILD',
      recipientId: 'worker',
    });
    assert.equal(retry.duplicate, true);
    assert.equal(retry.taskId, 'follow-up-1');
  } finally {
    f.close();
  }
});
test('Viewer/Agent cannot approve; comments/annotations never wake; private evidence stays Owner-only', async () => {
  const f = await setup();
  try {
    await assert.rejects(
      () => f.feedback.submit({ id: 'viewer', type: 'viewer', projects: ['project-a'] }, f.input),
      /role/,
    );
    await assert.rejects(
      () => f.feedback.submit({ id: 'worker', type: 'agent', projects: ['project-a'] }, f.input),
      /Owner/,
    );
    await assert.rejects(
      () => f.feedback.submit(owner, { ...f.input, action: 'COMMENT', annotation: { x: 2 } }),
      /annotation/,
    );
    await f.feedback.submit(owner, { ...f.input, action: 'COMMENT', annotation: { x: 0.2, y: 0.7 } });
    assert.equal(f.wakes, 0);
    const privateArtifact = await f.artifacts.ingest(
      owner,
      {
        projectId: 'project-a',
        workflowId: f.wf.id,
        revision: 1,
        sha: 'a'.repeat(40),
        name: 'private.png',
        visibility: 'owner',
      },
      Readable.from([png]),
    );
    const privateInput = {
      ...f.input,
      key: 'private-feedback',
      action: 'COMMENT',
      artifactIds: [privateArtifact.id],
      content: 'Private Owner evidence comment',
    };
    const result = await f.feedback.submit(owner, privateInput);
    assert.throws(
      () => f.feedback.view(result.id, { id: 'worker', type: 'agent', projects: ['project-a'] }),
      /unavailable/,
    );
    const feed = new CommunicationHub(f.db);
    assert.ok(
      !JSON.stringify(feed.page({}, { id: 'worker', type: 'agent', projects: ['project-a'] })).includes(
        'Private Owner',
      ),
    );
    assert.ok(JSON.stringify(feed.page({}, owner)).includes('Private Owner'));
  } finally {
    f.close();
  }
});
test('current evidence does not carry over to a new revision, and changed bytes cannot be approved', async () => {
  const f = await setup();
  try {
    await f.feedback.markCurrent(owner, { ...f.input, artifactId: f.a.id });
    assert.equal(f.feedback.current(owner, f.wf.id)!.id, f.a.id);
    const wf = f.store.getWorkflow(f.wf.id)!;
    wf.revision = 2;
    f.store.saveWorkflow(wf);
    assert.equal(f.feedback.current(owner, wf.id), null);
    wf.revision = 1;
    f.store.saveWorkflow(wf);
    writeFileSync(f.artifacts.content(owner, f.a.id), Buffer.alloc(png.length));
    await assert.rejects(() => f.feedback.submit(owner, f.input), /integrity/);
  } finally {
    f.close();
  }
});

test('feedback and feed commit atomically; unbound evidence cannot be approved', async () => {
  const f = await setup();
  try {
    const unbound = await f.artifacts.ingest(
      owner,
      { projectId: 'project-a', name: 'loose.png' },
      Readable.from([png]),
    );
    await assert.rejects(() => f.feedback.submit(owner, { ...f.input, artifactIds: [unbound.id] }), /bound/);
    f.db.exec(
      "CREATE TRIGGER fixture_fail_feed BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'feed offline'); END",
    );
    await assert.rejects(() => f.feedback.submit(owner, f.input), /feed offline/);
    f.clock.advance(10);
    assert.equal(f.store.getWorkflow(f.wf.id)!.state, 'WAITING_FOR_OWNER');
    assert.equal(f.feedback.list(owner, f.wf.id).length, 0);
    f.db.exec('DROP TRIGGER fixture_fail_feed');
    await f.feedback.submit(owner, f.input);
    f.clock.advance(10);
    assert.equal(f.store.getWorkflow(f.wf.id)!.state, 'DONE');
  } finally {
    f.close();
  }
});

test('one blocked dispatch does not starve later recovery pages; outcomes survive retries', async () => {
  const f = await setup();
  try {
    const insert = f.db.prepare(
      "INSERT INTO hub_feedback(id,idempotency_key,fingerprint,actor,project_id,workflow_id,revision,sha,action,payload,status,created_at) VALUES(?,?,'test','owner','project-a',?,1,?,'FOLLOW_UP',?,'pending-task',0)",
    );
    for (let i = 0; i < 103; i++)
      insert.run(
        'id' + i,
        'key' + i,
        f.wf.id,
        f.input.sha,
        JSON.stringify({ ...f.input, recipientId: 'worker', action: 'FOLLOW_UP' }),
      );
    const assign = f.feedback.deps.assignTask;
    f.feedback.deps.assignTask = (...args) => {
      if (args[2] === 'hub-feedback:id0') throw Error('blocked');
      return assign(...args);
    };
    assert.deepEqual(await f.feedback.recoverPending(), { recovered: 102, failed: 1, stale: 0 });
    assert.equal(f.jobs, 102);
    assert.equal(
      f.db.prepare("SELECT outcome FROM hub_feedback_recovery WHERE feedback_id='id0'").get()?.outcome,
      'retry-required',
    );
    f.feedback.deps.assignTask = assign;
    assert.equal((await f.feedback.recoverPending()).recovered, 1);
    assert.equal(f.jobs, 103);
    assert.equal(
      f.db.prepare("SELECT attempts FROM hub_feedback_recovery WHERE feedback_id='id0'").get()?.attempts,
      2,
    );
  } finally {
    f.close();
  }
});
