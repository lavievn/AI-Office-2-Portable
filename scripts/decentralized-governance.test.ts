// Mandatory Decentralized Peer-to-Peer Agent Governance Failover Tests (Tests A–J, Owner Directive §22).
// Exercises real SQLite OrchestrationStore + OrchestrationEngine + fencing-token leases + restart recovery.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { MockClock } from '../src/orchestration/clock.ts';
import { OrchestrationEngine, type EnginePorts, type TaskSnapshot } from '../src/orchestration/engine.ts';
import { OrchestrationStore } from '../src/orchestration/store.ts';
import type { AgentInfo, QuotaDecision, WakeRecord, Workflow } from '../src/orchestration/types.ts';

interface SimEnv {
  dir: string;
  dbPath: string;
  db: DatabaseSync;
  clock: MockClock;
  store: OrchestrationStore;
  engine: OrchestrationEngine;
  agents: Map<string, AgentInfo>;
  quotas: Map<string, QuotaDecision>;
  tasks: Map<string, TaskSnapshot>;
  dispatches: Array<{ taskId: string; wake: WakeRecord; wfId: string }>;
  completeTask: (taskId: string, status: 'done' | 'failed' | 'cancelled', result?: string) => void;
  restart: () => { db: DatabaseSync; store: OrchestrationStore; engine: OrchestrationEngine };
  cleanup: () => void;
}

function makeEnv(): SimEnv {
  const dir = mkdtempSync(join(tmpdir(), 'p2p-gov-'));
  const dbPath = join(dir, 'office.sqlite');
  let db = new DatabaseSync(dbPath);
  const clock = new MockClock(Date.parse('2026-12-12T18:00:00Z'));

  const agents = new Map<string, AgentInfo>([
    ['agent-a', { exists: true, providerClass: 'cli', online: true, capabilities: ['code', 'review', 'coordinate', 'integrate'] }],
    ['agent-b', { exists: true, providerClass: 'cli', online: true, capabilities: ['code', 'review', 'coordinate', 'integrate'] }],
    ['agent-c', { exists: true, providerClass: 'cli', online: true, capabilities: ['code', 'review', 'coordinate', 'integrate'] }],
    ['agent-d', { exists: true, providerClass: 'external-worker', online: true, capabilities: ['code', 'review', 'coordinate', 'unity'] }],
  ]);
  const quotas = new Map<string, QuotaDecision>();
  for (const id of agents.keys()) {
    quotas.set(id, { allowed: true, poolId: `pool:${id}`, state: 'NORMAL', reason: 'NORMAL', waitUntil: null });
  }
  const tasks = new Map<string, TaskSnapshot>();
  const dispatches: Array<{ taskId: string; wake: WakeRecord; wfId: string }> = [];
  let seq = 1;

  const makePorts = (): EnginePorts => ({
    agentInfo: (id) => agents.get(id) ?? { exists: false, providerClass: 'unknown', online: false },
    quota: (id) => quotas.get(id) ?? { allowed: false, poolId: 'unknown', state: 'UNKNOWN', reason: 'missing', waitUntil: null },
    listAgents: () => [...agents.keys()],
    dispatch: (wake: WakeRecord, wf: Workflow) => {
      const taskId = `task-${seq++}-${wake.kind}-${wake.agentId}`;
      tasks.set(taskId, { id: taskId, projectId: wf.projectId, agentId: wake.agentId, status: 'running', result: null, error: null, title: wf.title });
      dispatches.push({ taskId, wake: { ...wake }, wfId: wf.id });
      return taskId;
    },
    taskSnapshot: (taskId: string) => tasks.get(taskId),
  });

  let store = new OrchestrationStore(db, clock);
  let engine = new OrchestrationEngine({ store, clock, ports: makePorts(), tickMs: 1000, maintenanceMs: 5000 });
  engine.start();

  const completeTask = (taskId: string, status: 'done' | 'failed' | 'cancelled', result = '') => {
    const t = tasks.get(taskId);
    assert.ok(t, `task ${taskId} exists`);
    t.status = status;
    t.result = result;
    engine.emit({
      type: 'task.completed',
      source: 'internal',
      idempotencyKey: `tc:${taskId}:${status}`,
      target: t.agentId,
      payload: { taskId, status, result },
    });
    engine.tick();
  };

  const restart = () => {
    engine.stop();
    db.close();
    db = new DatabaseSync(dbPath);
    store = new OrchestrationStore(db, clock);
    engine = new OrchestrationEngine({ store, clock, ports: makePorts(), tickMs: 1000, maintenanceMs: 5000 });
    engine.start();
    return { db, store, engine };
  };

  return {
    dir, dbPath, db, clock, store, engine, agents, quotas, tasks, dispatches, completeTask, restart,
    cleanup: () => {
      try { engine.stop(); } catch {}
      try { db.close(); } catch {}
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('Test A — Initiator independence: Agent A assigns to Agent B then goes offline; B completes and hands review to C', () => {
  const env = makeEnv();
  try {
    const res = env.engine.delegatePeerWork({
      initiatorAgentId: 'agent-a',
      projectId: 'idlegame-25d',
      title: 'Fix UI V5 tooltip clipping',
      taskType: 'feature',
      scope: 'ui-v5-tooltip-clipping',
      reason: 'Tooltip clips at 600x338',
      acceptanceCriteria: 'Tooltip stays inside viewport at 600x338',
      evidence: 'Screenshot 600x338 shows clipped right edge',
      responsibleAgentId: 'agent-b',
      policy: { reviewers: ['agent-c'], quorum: 1 },
    });
    assert.equal(res.duplicate, false);
    assert.equal(res.workflow.initiatorAgentId, 'agent-a');
    env.engine.tick();

    // Agent A goes offline AND hits quota hold immediately after initiating
    env.agents.get('agent-a')!.online = false;
    env.quotas.set('agent-a', { allowed: false, poolId: 'pool:agent-a', state: 'HOLD', reason: '5h <= 10%', waitUntil: env.clock.now() + 3600_000 });

    // Agent B completes implementation independently
    const implDispatch = env.dispatches.find(d => d.wake.kind === 'implement' && d.wake.agentId === 'agent-b');
    assert.ok(implDispatch, 'agent-b received implement wake');
    env.completeTask(implDispatch.taskId, 'done', 'Implemented fix.\nSHA: 1111aaa');

    // Workflow automatically routes review to Agent C without waking offline Agent A
    const wf = env.store.getWorkflow(res.workflow.id)!;
    assert.equal(wf.state, 'WAITING_FOR_REVIEW');
    assert.equal(wf.sha, '1111aaa');
    const reviewDispatch = env.dispatches.find(d => d.wake.kind === 'review' && d.wake.agentId === 'agent-c');
    assert.ok(reviewDispatch, 'agent-c received independent review wake');
    assert.equal(env.dispatches.filter(d => d.wake.agentId === 'agent-a').length, 0, 'offline initiator A was never woken');
  } finally { env.cleanup(); }
});

test('Test B — Implementer replacement: Agent A loses quota; Agent B takes over from saved checkpoint without losing progress', () => {
  const env = makeEnv();
  try {
    const wf = env.engine.createWorkflow({
      projectId: 'idlegame-25d',
      title: 'Material drop region routing',
      responsibleAgentId: 'agent-a',
      fallbackAgentIds: ['agent-b'],
      worktreePath: 'D:\\IdleGame_25D_Worktrees\\r16-port-material-drop',
      policy: { reviewers: ['agent-c'], quorum: 1 },
      startAt: 'adopt',
    });
    env.engine.tick();

    // Agent A saves progress checkpoint before exhausting quota
    env.engine.saveWorkflowCheckpoint(wf.id, {
      branch: 'feat/r16-port-material-drop',
      sha: '2222bbb',
      worktreePath: 'D:\\IdleGame_25D_Worktrees\\r16-port-material-drop',
      diffSummary: 'Removed IdleGatheringService timer, pending monster kill routing',
      testsStatus: 'static audit PASS',
      nextAction: 'Wire CombatLootRewards regional monster material drop table',
      updatedBy: 'agent-a',
    });

    // Agent A hits HARD_LIMIT quota
    env.quotas.set('agent-a', { allowed: false, poolId: 'pool:agent-a', state: 'HARD_LIMIT', reason: '0% remaining', waitUntil: env.clock.now() + 7200_000 });

    const ho = env.engine.handoverImplementer(wf.id, {
      reason: 'agent-a exhausted quota',
      actor: 'quota-guardian',
    });
    env.engine.tick();

    assert.equal(ho.ok, true);
    assert.equal(ho.fromAgentId, 'agent-a');
    assert.equal(ho.toAgentId, 'agent-b');
    assert.ok(ho.fencingToken >= 1);

    const updated = env.store.getWorkflow(wf.id)!;
    assert.equal(updated.responsibleAgentId, 'agent-b');
    assert.equal(updated.checkpoint?.sha, '2222bbb');
    assert.equal(updated.checkpoint?.nextAction, 'Wire CombatLootRewards regional monster material drop table');

    // Agent B receives checkpoint context; Agent A is never woken
    const bWake = env.dispatches.find(d => d.wake.agentId === 'agent-b' && d.wake.kind === 'implement');
    assert.ok(bWake, 'agent-b dispatched');
    assert.ok(bWake.wake.context.includes('2222bbb'), 'replacement prompt carries exact checkpoint SHA');
    assert.ok(bWake.wake.context.includes('CombatLootRewards'), 'replacement prompt carries exact next action');
    assert.equal(env.dispatches.filter(d => d.wake.agentId === 'agent-a').length, 0, 'quota-held agent-a never woken');

    // Lease belongs to agent-b, old owner agent-a fails validation
    assert.equal(env.store.validateLease(`task:${wf.id}`, 'agent-b', ho.fencingToken).valid, true);
    assert.equal(env.store.validateLease(`task:${wf.id}`, 'agent-a', ho.fencingToken).valid, false);
  } finally { env.cleanup(); }
});

test('Test C — Coordinator replacement + fencing token: Coordinator B takes over; stale Coordinator A decision is rejected', () => {
  const env = makeEnv();
  try {
    const wf = env.engine.createWorkflow({
      projectId: 'idlegame-25d',
      title: 'Conflicting review resolution',
      responsibleAgentId: 'agent-d',
      sha: '3333ccc',
      startAt: 'review',
      policy: {
        reviewers: ['agent-b', 'agent-c'],
        quorum: 2,
        coordinatorAgentId: 'agent-a',
        fallbackCoordinators: ['agent-b'],
      },
    });
    env.engine.tick();

    // Conflicting reviews trigger WAITING_FOR_COORDINATOR with Coordinator A holding fencingToken=1
    const revB = env.dispatches.find(d => d.wake.kind === 'review' && d.wake.agentId === 'agent-b')!;
    const revC = env.dispatches.find(d => d.wake.kind === 'review' && d.wake.agentId === 'agent-c')!;
    env.completeTask(revB.taskId, 'done', 'VERDICT: APPROVED');
    env.completeTask(revC.taskId, 'done', 'VERDICT: CHANGES_REQUESTED\nMissing edge-case test');

    const atCoord = env.store.getWorkflow(wf.id)!;
    assert.equal(atCoord.state, 'WAITING_FOR_COORDINATOR');
    assert.equal(atCoord.coordinatorAgentId, 'agent-a');
    const oldToken = atCoord.coordinatorFencingToken!;
    assert.equal(oldToken, 1);

    // Coordinator A loses availability -> Coordinator B takes over with fencingToken=2
    env.agents.get('agent-a')!.online = false;
    env.quotas.set('agent-a', { allowed: false, poolId: 'pool:agent-a', state: 'HOLD', reason: 'quota hold', waitUntil: env.clock.now() + 3600_000 });
    const fo = env.engine.failoverCoordinator(wf.id, { reason: 'Coordinator A offline/quota-held', actor: 'agent-c' });
    env.engine.tick();

    assert.equal(fo.ok, true);
    assert.equal(fo.fromCoordinator, 'agent-a');
    assert.equal(fo.toCoordinator, 'agent-b');
    assert.equal(fo.fencingToken, 2);

    // Late/stale event from old Coordinator A (fencingToken=1) MUST be rejected!
    env.engine.emit({
      type: 'coordinator.decision',
      source: 'coordinator',
      idempotencyKey: 'stale-coord-a',
      workflowId: wf.id,
      actor: 'agent-a',
      payload: { decision: 'APPROVE', note: 'Stale approval from A', fencingToken: oldToken },
    });
    env.engine.tick();
    assert.equal(env.store.getWorkflow(wf.id)!.state, 'WAITING_FOR_COORDINATOR', 'stale Coordinator A decision must not advance workflow');
    assert.ok(env.store.listAudit(wf.id).some((a: any) => a.action === 'stale-fencing-token'), 'rejection audited');

    // Valid decision from new Coordinator B (fencingToken=2) advances workflow cleanly!
    env.engine.emit({
      type: 'coordinator.decision',
      source: 'coordinator',
      idempotencyKey: 'valid-coord-b',
      workflowId: wf.id,
      actor: 'agent-b',
      payload: { decision: 'REWORK', note: 'Fix edge-case test', fencingToken: fo.fencingToken },
    });
    env.engine.tick();
    const after = env.store.getWorkflow(wf.id)!;
    assert.equal(after.state, 'REWORK_REQUIRED');
    assert.equal(after.reworkCount, 1);
  } finally { env.cleanup(); }
});

test('Test D — Peer review & rework: CHANGES_REQUESTED creates exactly 1 rework without coordinator; routes to C if A unavailable; blocks self-review', () => {
  const env = makeEnv();
  try {
    const wf = env.engine.createWorkflow({
      projectId: 'idlegame-25d',
      title: 'Combat loot filter parity',
      responsibleAgentId: 'agent-a',
      fallbackAgentIds: ['agent-c'],
      sha: '4444ddd',
      startAt: 'review',
      policy: { reviewers: ['agent-b'], quorum: 1, coordinatorAgentId: null },
    });
    env.engine.tick();

    // Self-review attempt by implementer A must be rejected
    env.engine.emit({
      type: 'review.submitted',
      source: 'api',
      idempotencyKey: 'self-rev-a',
      workflowId: wf.id,
      actor: 'agent-a',
      sha: '4444ddd',
      payload: { reviewer: 'agent-a', verdict: 'APPROVED', summary: 'Self LGTM' },
    });
    env.engine.tick();
    assert.equal(env.store.getWorkflow(wf.id)!.state, 'WAITING_FOR_REVIEW');
    assert.ok(env.store.listAudit(wf.id).some((a: any) => a.action === 'self-review-rejected'));

    // Original implementer A goes unavailable (quota held) BEFORE review finishes
    env.quotas.set('agent-a', { allowed: false, poolId: 'pool:agent-a', state: 'HOLD', reason: '5h <= 10%', waitUntil: env.clock.now() + 3600_000 });

    // Independent Reviewer B requests changes
    const revB = env.dispatches.find(d => d.wake.kind === 'review' && d.wake.agentId === 'agent-b')!;
    env.completeTask(revB.taskId, 'done', 'VERDICT: CHANGES_REQUESTED\nFix wrong region check');

    const after = env.store.getWorkflow(wf.id)!;
    assert.equal(after.state, 'REWORK_REQUIRED');
    assert.equal(after.reworkCount, 1);
    assert.equal(after.responsibleAgentId, 'agent-c', 'rework auto-routed to eligible replacement C');
    const reworkDispatches = env.dispatches.filter(d => d.wake.kind === 'rework');
    assert.equal(reworkDispatches.length, 1, 'exactly one rework task created');
    assert.equal(reworkDispatches[0].wake.agentId, 'agent-c');
    assert.equal(env.dispatches.filter(d => d.wake.kind === 'coordinate').length, 0, 'no coordinator woken for unanimous CHANGES_REQUESTED');
    assert.equal(env.dispatches.filter(d => d.wake.agentId === 'agent-a').length, 0, 'unavailable agent A not woken');
  } finally { env.cleanup(); }
});

test('Test E — Duplicate protection: multiple agents reporting the same bug merge into one primary workflow', () => {
  const env = makeEnv();
  try {
    const first = env.engine.delegatePeerWork({
      initiatorAgentId: 'agent-a',
      projectId: 'idlegame-25d',
      title: 'Fix HeroWeaponSocket sibling error on scene switch',
      taskType: 'bug',
      scope: 'HeroWeaponSocket sibling activation error',
      reason: 'Console spam during map transition',
      acceptanceCriteria: '0 sibling errors on map transition',
      evidence: 'Player.log line 412',
      responsibleAgentId: 'agent-c',
    });
    const second = env.engine.delegatePeerWork({
      initiatorAgentId: 'agent-b',
      projectId: 'idlegame-25d',
      title: 'Duplicate report: HeroWeaponSocket error',
      taskType: 'bug',
      scope: '  heroweaponsocket   sibling activation error ',
      reason: 'Observed same error in QA smoke',
      acceptanceCriteria: '0 sibling errors',
      evidence: 'QA capture #4',
      responsibleAgentId: 'agent-d',
    });
    assert.equal(first.duplicate, false);
    assert.equal(second.duplicate, true);
    assert.equal(second.workflow.id, first.workflow.id);
    assert.equal(env.store.listWorkflows({ active: true }).length, 1, 'only one primary workflow created');
    assert.ok(env.store.listAudit(first.workflow.id).some((a: any) => a.action === 'duplicate-delegation-merged'));
  } finally { env.cleanup(); }
});

test('Test F — Restart recovery: restarting AI Office mid-workflow preserves ownership, checkpoint, leases, reviews and continuation', () => {
  const env = makeEnv();
  try {
    const wf = env.engine.createWorkflow({
      projectId: 'idlegame-25d',
      title: 'Save migration check',
      responsibleAgentId: 'agent-a',
      fallbackAgentIds: ['agent-b'],
      branch: 'feat/save-v2',
      sha: '5555eee',
      policy: { reviewers: ['agent-c'], quorum: 1 },
      startAt: 'review',
    });
    env.engine.saveWorkflowCheckpoint(wf.id, {
      branch: 'feat/save-v2',
      sha: '5555eee',
      worktreePath: 'D:\\IdleGame_25D_Worktrees\\save-v2',
      diffSummary: 'Added schema v2 migration',
      testsStatus: '12/12 EditMode PASS',
      nextAction: 'Await review by agent-c',
      updatedBy: 'agent-a',
    });
    const leaseRes = env.store.acquireLease({
      resourceKey: `worktree:d:\\idlegame_25d_worktrees\\save-v2`,
      leaseType: 'worktree',
      ownerAgentId: 'agent-a',
      workflowId: wf.id,
    });
    assert.equal(leaseRes.ok, true);
    env.engine.tick();
    const revTask = env.dispatches.find(d => d.wake.kind === 'review' && d.wake.agentId === 'agent-c')!;

    // Full process restart (close SQLite, recreate Store & Engine)
    const restarted = env.restart();
    const restoredWf = restarted.store.getWorkflow(wf.id)!;
    assert.equal(restoredWf.state, 'WAITING_FOR_REVIEW');
    assert.equal(restoredWf.responsibleAgentId, 'agent-a');
    assert.equal(restoredWf.checkpoint?.sha, '5555eee');
    assert.equal(restarted.store.getActiveLease('worktree:d:\\idlegame_25d_worktrees\\save-v2')?.fencingToken, leaseRes.lease!.fencingToken);

    // Continuation after restart completes smoothly using restored review wake
    env.tasks.get(revTask.taskId)!.status = 'done';
    env.tasks.get(revTask.taskId)!.result = 'VERDICT: APPROVED';
    restarted.engine.emit({
      type: 'task.completed',
      source: 'internal',
      idempotencyKey: `post-restart:${revTask.taskId}`,
      payload: { taskId: revTask.taskId, status: 'done', result: 'VERDICT: APPROVED' },
    });
    restarted.engine.tick();
    const after = restarted.store.getWorkflow(wf.id)!;
    assert.equal(after.state, 'WAITING_FOR_OWNER');
    assert.equal(restarted.store.allReviews(wf.id).length, 1);
    assert.equal(restarted.store.allReviews(wf.id)[0].verdict, 'APPROVED');
  } finally { env.cleanup(); }
});

test('Test G — Zero-token waiting: idle system keeps watching events/timers with 0 LLM dispatch requests', () => {
  const env = makeEnv();
  try {
    env.quotas.set('agent-a', { allowed: false, poolId: 'pool:agent-a', state: 'HOLD', reason: 'quota hold', waitUntil: env.clock.now() + 3600_000 });
    env.engine.createWorkflow({
      projectId: 'idlegame-25d',
      title: 'Waiting task when all agents resting',
      responsibleAgentId: 'agent-a',
      fallbackAgentIds: [],
      startAt: 'implement',
    });
    env.engine.tick();
    assert.equal(env.dispatches.length, 0);

    // Advance 25 minutes across many timer ticks & maintenance runs
    env.clock.advance(25 * 60_000);
    assert.equal(env.dispatches.length, 0, '0 LLM dispatches during 25-minute wait');
    assert.equal(env.engine.status().llmCallsCausedByEvents.total, 0);
  } finally { env.cleanup(); }
});

test('Test H — Product authority: agent proposes GDD change via OWNER_DECISION_REQUIRED; cannot self-approve; only authenticated Owner decides', () => {
  const env = makeEnv();
  try {
    const wf = env.engine.createWorkflow({
      projectId: 'idlegame-25d',
      title: 'Drop rate balance proposal (GDD gap)',
      responsibleAgentId: 'agent-a',
      sha: '6666fff',
      startAt: 'review',
      relatedGdd: 'DEC-137',
      policy: { reviewers: ['agent-b'], quorum: 1 },
    });
    env.engine.tick();

    const revB = env.dispatches.find(d => d.wake.kind === 'review' && d.wake.agentId === 'agent-b')!;
    env.completeTask(revB.taskId, 'done', 'VERDICT: OWNER_DECISION_REQUIRED\nPropose drop table numbers for Owner decision; agents must not self-approve GDD.');
    assert.equal(env.store.getWorkflow(wf.id)!.state, 'WAITING_FOR_OWNER');

    // Non-owner source trying to spoof owner.decision MUST be rejected
    env.engine.emit({
      type: 'owner.decision',
      source: 'api',
      idempotencyKey: 'spoof-owner',
      workflowId: wf.id,
      actor: 'agent-a',
      payload: { decision: 'approve', note: 'Agent trying to self-approve GDD' },
    });
    env.engine.tick();
    assert.equal(env.store.getWorkflow(wf.id)!.state, 'WAITING_FOR_OWNER', 'agent cannot approve GDD decision');
    assert.ok(env.store.listAudit(wf.id).some((a: any) => a.action === 'owner-decision-rejected'));

    // Authenticated Owner decision succeeds
    env.engine.emit({
      type: 'owner.decision',
      source: 'owner',
      idempotencyKey: 'real-owner-ok',
      workflowId: wf.id,
      actor: 'owner',
      payload: { decision: 'approve', note: 'Owner approved proposal' },
    });
    env.engine.tick();
    assert.equal(env.store.getWorkflow(wf.id)!.state, 'DONE');
  } finally { env.cleanup(); }
});

test('Test I — Independent workflow execution: one blocked/quota-held workflow never stalls independent workflows', () => {
  const env = makeEnv();
  try {
    // Agent A is quota-held with no fallback -> Workflow 1 blocks in WAITING_FOR_QUOTA
    env.quotas.set('agent-a', { allowed: false, poolId: 'pool:agent-a', state: 'HOLD', reason: 'hold', waitUntil: env.clock.now() + 3600_000 });
    const wfBlocked = env.engine.createWorkflow({
      projectId: 'idlegame-25d',
      title: 'Blocked workflow on held agent-a',
      responsibleAgentId: 'agent-a',
      fallbackAgentIds: [],
      startAt: 'implement',
    });

    // Workflow 2 uses healthy Agent B + Reviewer C -> runs to completion independently!
    const wfHealthy = env.engine.createWorkflow({
      projectId: 'idlegame-25d',
      title: 'Independent healthy workflow',
      responsibleAgentId: 'agent-b',
      policy: { reviewers: ['agent-c'], quorum: 1 },
      startAt: 'implement',
    });
    env.engine.tick();

    assert.equal(env.store.getWorkflow(wfBlocked.id)!.state, 'WAITING_FOR_QUOTA');
    assert.equal(env.store.getWorkflow(wfHealthy.id)!.state, 'IMPLEMENTING');

    const implB = env.dispatches.find(d => d.wfId === wfHealthy.id && d.wake.kind === 'implement')!;
    env.completeTask(implB.taskId, 'done', 'Done\nSHA: 7777abc');
    const revC = env.dispatches.find(d => d.wfId === wfHealthy.id && d.wake.kind === 'review')!;
    env.completeTask(revC.taskId, 'done', 'VERDICT: APPROVED');

    assert.equal(env.store.getWorkflow(wfHealthy.id)!.state, 'WAITING_FOR_OWNER', 'healthy workflow completed review independently');
    assert.equal(env.store.getWorkflow(wfBlocked.id)!.state, 'WAITING_FOR_QUOTA', 'blocked workflow remained safely parked');
  } finally { env.cleanup(); }
});

test('Test J — Integration safety: only active exclusive integration lease holder can integrate; concurrent integration waits and stale token is rejected', () => {
  const env = makeEnv();
  try {
    // Two workflows targeting the SAME project + integration branch approve concurrently
    const wf1 = env.engine.createWorkflow({
      projectId: 'idlegame-25d',
      title: 'Track A UI V5 integration',
      branch: 'feat/r16-canonical-port',
      sha: 'aaaa111',
      responsibleAgentId: 'agent-a',
      startAt: 'review',
      policy: { reviewers: ['agent-b'], quorum: 1, integratorAgentId: 'agent-c' },
    });
    const wf2 = env.engine.createWorkflow({
      projectId: 'idlegame-25d',
      title: 'Track B Material Drop integration',
      branch: 'feat/r16-canonical-port',
      sha: 'bbbb222',
      responsibleAgentId: 'agent-b',
      startAt: 'review',
      policy: { reviewers: ['agent-a'], quorum: 1, integratorAgentId: 'agent-d' },
    });
    env.engine.tick();

    // Both receive APPROVED almost simultaneously
    const r1 = env.dispatches.find(d => d.wfId === wf1.id && d.wake.kind === 'review')!;
    const r2 = env.dispatches.find(d => d.wfId === wf2.id && d.wake.kind === 'review')!;
    env.completeTask(r1.taskId, 'done', 'VERDICT: APPROVED');
    env.completeTask(r2.taskId, 'done', 'VERDICT: APPROVED');

    // ONLY wf1 (agent-c) acquired the exclusive integration lease; wf2 (agent-d) MUST WAIT (no concurrent double-merge!)
    const intDispatches1 = env.dispatches.filter(d => d.wake.kind === 'integrate');
    assert.equal(intDispatches1.length, 1, 'only one integration runs at a time');
    assert.equal(intDispatches1[0].wfId, wf1.id);
    assert.equal(intDispatches1[0].wake.agentId, 'agent-c');
    const lease1 = env.store.getActiveLease('integration:idlegame-25d:feat/r16-canonical-port')!;
    assert.equal(lease1.ownerAgentId, 'agent-c');
    assert.equal(lease1.fencingToken, 1);
    assert.ok(env.store.getWorkflow(wf2.id)!.waitingReason?.includes('integration lease busy'), 'wf2 clearly waits for integration lease');

    // Stale token completion rejected for wf1 WITHOUT consuming the wake!
    env.engine.emit({
      type: 'task.completed',
      source: 'internal',
      idempotencyKey: 'stale-int-wf1',
      payload: { taskId: intDispatches1[0].taskId, status: 'done', result: 'SHA: bad', fencingToken: 999 },
    });
    env.engine.tick();
    assert.equal(env.store.getWorkflow(wf1.id)!.state, 'INTEGRATING', 'stale fencingToken integration cannot advance');
    assert.ok(env.store.listAudit(wf1.id).some((a: any) => a.action === 'stale-integration-rejected'));

    // Subsequent VALID completion with matching fencingToken=1 succeeds AND releases the lease automatically!
    env.engine.emit({
      type: 'task.completed',
      source: 'internal',
      idempotencyKey: 'valid-int-wf1',
      payload: { taskId: intDispatches1[0].taskId, status: 'done', result: 'SHA: aaaa111', fencingToken: 1 },
    });
    env.engine.tick();
    assert.equal(env.store.getWorkflow(wf1.id)!.state, 'WAITING_FOR_OWNER', 'valid integration completion advances wf1');

    // Maintenance automatically dispatches wf2 next with strictly monotonic fencingToken=2!
    env.clock.advance(6000);
    const intDispatches2 = env.dispatches.filter(d => d.wake.kind === 'integrate');
    assert.equal(intDispatches2.length, 2, 'wf2 integration dispatches cleanly after lease release');
    assert.equal(intDispatches2[1].wfId, wf2.id);
    assert.equal(intDispatches2[1].wake.agentId, 'agent-d');
    const lease2 = env.store.getActiveLease('integration:idlegame-25d:feat/r16-canonical-port')!;
    assert.equal(lease2.ownerAgentId, 'agent-d');
    assert.equal(lease2.fencingToken, 2, 'fencing token strictly monotonic');
  } finally { env.cleanup(); }
});

test('Review hardening: derived review lease key, expired coord lease rejection, immediate OWNER_DECISION_REQUIRED at quorum=2, depth cap inheritance', () => {
  const env = makeEnv();
  try {
    // 1. Depth cap inheritance: root capped at maxDelegationDepth=1 -> child inherits cap=1 -> grandchild rejected
    const root = env.engine.delegatePeerWork({
      initiatorAgentId: 'agent-a', projectId: 'p1', title: 'Root', scope: 'root-scope',
      reason: 'r', acceptanceCriteria: 'ac', evidence: 'ev', policy: { maxDelegationDepth: 1 },
    });
    const child = env.engine.delegatePeerWork({
      initiatorAgentId: 'agent-a', projectId: 'p1', title: 'Child', scope: 'child-scope',
      reason: 'r', acceptanceCriteria: 'ac', evidence: 'ev', parentWorkflowId: root.workflow.id,
    });
    assert.equal(child.workflow.delegationDepth, 1);
    assert.throws(() => env.engine.delegatePeerWork({
      initiatorAgentId: 'agent-a', projectId: 'p1', title: 'Grandchild', scope: 'gc-scope',
      reason: 'r', acceptanceCriteria: 'ac', evidence: 'ev', parentWorkflowId: child.workflow.id,
    }), /exceeds maxDelegationDepth/);

    // 2. Immediate OWNER_DECISION_REQUIRED escalation even with quorum=2 and 1 reviewer unavailable
    const wfQ2 = env.engine.createWorkflow({
      projectId: 'p1', title: 'GDD quorum-2 check', responsibleAgentId: 'agent-a', sha: '8888aaa',
      startAt: 'review', policy: { reviewers: ['agent-b', 'agent-c'], quorum: 2 },
    });
    env.engine.tick();
    // Spoofed review leaseResourceKey cannot bypass workflow-derived key
    env.store.acquireLease({ resourceKey: 'unrelated:resource', leaseType: 'task', ownerAgentId: 'agent-b' });
    env.engine.emit({
      type: 'review.submitted', source: 'api', idempotencyKey: 'spoof-lease-key', workflowId: wfQ2.id,
      actor: 'agent-b', sha: '8888aaa',
      payload: { reviewer: 'agent-b', verdict: 'APPROVED', summary: 'spoof', leaseResourceKey: 'unrelated:resource', fencingToken: 1 },
    });
    env.engine.tick();
    assert.ok(env.store.listAudit(wfQ2.id).some((a: any) => a.action === 'revoked-lease-review'));
    // Valid OWNER_DECISION_REQUIRED escalates immediately without waiting for second reviewer
    env.engine.emit({
      type: 'review.submitted', source: 'api', idempotencyKey: 'real-owner-req', workflowId: wfQ2.id,
      actor: 'agent-b', sha: '8888aaa',
      payload: { reviewer: 'agent-b', verdict: 'OWNER_DECISION_REQUIRED', summary: 'Needs Owner GDD approval' },
    });
    env.engine.tick();
    assert.equal(env.store.getWorkflow(wfQ2.id)!.state, 'WAITING_FOR_OWNER');

    // 3. Read-only listLeases() does NOT steal lease.expired transition from maintenance()
    const wfExp = env.engine.createWorkflow({
      projectId: 'p1', title: 'Coord lease expiry check', responsibleAgentId: 'agent-d', sha: '9999bbb',
      startAt: 'review', policy: { reviewers: ['agent-b', 'agent-c'], quorum: 2, coordinatorAgentId: 'agent-a', fallbackCoordinators: ['agent-b'] },
    });
    env.engine.tick();
    env.completeTask(env.dispatches.find(d => d.wfId === wfExp.id && d.wake.agentId === 'agent-b')!.taskId, 'done', 'VERDICT: APPROVED');
    env.completeTask(env.dispatches.find(d => d.wfId === wfExp.id && d.wake.agentId === 'agent-c')!.taskId, 'done', 'VERDICT: CHANGES_REQUESTED');
    assert.equal(env.store.getWorkflow(wfExp.id)!.coordinatorAgentId, 'agent-a');
    // Advance past 30-min lease TTL: maintenance() detects expiry, emits lease.expired, and Coordinator B takes over with token=2!
    env.clock.advance(31 * 60_000);
    const activeAfterExpiry = env.store.listLeases({ activeOnly: true, workflowId: wfExp.id });
    assert.equal(activeAfterExpiry.length, 1);
    assert.equal(activeAfterExpiry[0].ownerAgentId, 'agent-b');
    assert.equal(activeAfterExpiry[0].fencingToken, 2);
    assert.equal(env.store.getWorkflow(wfExp.id)!.coordinatorAgentId, 'agent-b');
    assert.equal(env.store.getWorkflow(wfExp.id)!.coordinatorFencingToken, 2);
  } finally { env.cleanup(); }
});
