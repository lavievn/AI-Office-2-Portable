import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import test from 'node:test';
import express from 'express';
import {
  approveOwnerDecision,
  approveVerification,
  assertFTaskMayExecute,
  buildAutoSynthesis,
  completeFastTrackSpec,
  createPreTaskWithTokens,
  deriveSynthesisOutcome,
  getCrossTask,
  publicProtocolView,
  submitCrossReviewWithTokens,
  synthesize,
} from '../src/crossDevelopment.ts';
import type { CrossDevelopmentRecord, ProtocolTaskSpec } from '../src/crossDevelopment.ts';
import {
  createCrossDevelopmentRouter,
  CrossDevelopmentOrchestrator,
  openSqliteCrossDevelopmentStore,
} from '../src/crossDevelopmentOrchestrator.ts';
import type { CrossTaskDispatchPacket, FTaskExecutionPacket } from '../src/crossDevelopmentOrchestrator.ts';
import type { Agent, Project } from '../src/types.ts';

function makeAgent(id: string, provider: Agent['provider'] = 'codex'): Agent {
  return {
    id,
    name: id.toUpperCase(),
    role: 'engineer',
    departmentId: 'eng',
    projectId: null,
    provider,
    model: 'test-model',
    baseUrl: null,
    cwd: null,
    systemPrompt: '',
    permissionMode: 'default',
    allowedTools: null,
    maxSteps: 10,
    maxCostUsd: null,
    inputPricePer1M: null,
    outputPricePer1M: null,
    fallbackAgentId: null,
    sessionId: null,
    createdAt: 1,
  };
}

function createTempGitRepo(rootDir: string, repoSlug = 'org/repo'): { repoDir: string; commitSha: string } {
  const repoDir = join(rootDir, 'repo');
  mkdirSync(repoDir, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8' }).trim();
  git('init');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test User');
  git('remote', 'add', 'origin', `https://github.com/${repoSlug}.git`);
  writeFileSync(join(repoDir, 'README.md'), '# Test Repo\n', 'utf8');
  git('add', 'README.md');
  git('commit', '-m', 'initial commit');
  const commitSha = git('rev-parse', 'HEAD');
  return { repoDir, commitSha };
}

function makeProject(workspacePath: string, repoSlug = 'org/repo'): Project {
  return {
    id: 'proj-1',
    name: 'Test Project',
    description: 'Temp git project',
    workspacePath,
    repoUrl: `https://github.com/${repoSlug}`,
    notes: '',
    createdAt: 1,
    updatedAt: 1,
  };
}

const baseInput = {
  id: 'pipeline-1',
  issueRepo: 'org/repo',
  issueNumber: 42,
  issueUrl: 'https://github.com/org/repo/issues/42',
  title: 'Implement a feature',
  prompt: 'Add feature X',
  baseCommitSha: 'a'.repeat(40),
  projectId: 'proj-1',
  labels: ['pipeline:pretask'],
  files: ['src/feature.ts'],
  neonAgentId: 'neon',
  codexAgentId: 'codex',
  now: 1,
};

const validTask: ProtocolTaskSpec = {
  title: 'Implement feature X',
  allowedFiles: ['src/feature.ts'],
  ownerAgentId: 'codex',
  acceptanceTests: [{ command: 'npm run test:feature', description: 'Feature tests pass', expectedExitCode: 0 }],
};

test('Dual-Track isolates N1/C1 with scoped tokens, enforces single cross-review round, and derives AGREED', () => {
  const created = createPreTaskWithTokens(baseInput);
  let record = created.record;
  const n1Token = created.issuedTokens.N1!;
  const c1Token = created.issuedTokens.C1!;
  assert.ok(n1Token && c1Token && n1Token !== c1Token);
  assert.equal(record.mode, 'dual-track');
  assert.equal(record.status, 'initial-review');

  // Public view must never leak prompts or token hashes
  const pub0 = publicProtocolView(record);
  assert.equal(pub0.crossTasks.N1?.prompt, '');
  assert.equal(pub0.crossTasks.N1?.accessTokenHash, '');

  // Missing / wrong / cross-agent tokens must be rejected
  assert.throws(() => getCrossTask(record, 'N1', { token: '' }), /required/);
  assert.throws(() => getCrossTask(record, 'C1', { token: n1Token }), /Token belongs to N1/);
  assert.throws(() => getCrossTask(record, 'N1', { token: n1Token, claimedAgentId: 'codex' }), /identity mismatch/);
  assert.throws(() => assertFTaskMayExecute(record, 'FT-1'), /Safety Gate/);

  // N1 submits with valid token; review remains hidden from public view and C1 cannot read N1
  const afterN1 = submitCrossReviewWithTokens(record, 'N1', {
    missed: 'No missed detail',
    disagreement: 'none',
    evidence: '',
    finalProposal: 'Use existing service boundary.',
    verdict: 'agree',
  }, { token: n1Token, claimedAgentId: 'neon' }, 2);
  record = afterN1.record;
  assert.equal(publicProtocolView(record).reviews.N1, undefined);
  assert.throws(() => getCrossTask(record, 'C1', { token: n1Token }), /Token belongs to N1/);
  assert.throws(() => submitCrossReviewWithTokens(record, 'C1', {
    missed: 'spoof', disagreement: 'none', evidence: '', finalProposal: 'spoof',
  }, { token: n1Token }), /Token belongs to N1/);

  // C1 submits -> automatically opens single cross-review round (N2, C2) with fresh tokens
  const afterC1 = submitCrossReviewWithTokens(record, 'C1', {
    missed: 'No missed detail',
    disagreement: 'none',
    evidence: '',
    finalProposal: 'Use existing service boundary.',
    verdict: 'agree',
  }, { token: c1Token, claimedAgentId: 'codex' }, 3);
  record = afterC1.record;
  const n2Token = afterC1.issuedTokens.N2!;
  const c2Token = afterC1.issuedTokens.C2!;
  assert.equal(record.status, 'cross-review');
  assert.ok(n2Token && c2Token && n2Token !== n1Token && c2Token !== c1Token);
  assert.match(getCrossTask(record, 'N2', { token: n2Token }).prompt, /C1 assessment/);
  assert.match(getCrossTask(record, 'C2', { token: c2Token }).prompt, /N1 assessment/);

  // Duplicate N1 submission rejected
  assert.throws(() => submitCrossReviewWithTokens(record, 'N1', {
    missed: 'x', disagreement: 'none', evidence: '', finalProposal: 'x',
  }, { token: n1Token }), /already been submitted/);

  // N2 & C2 submit structured agree verdicts
  record = submitCrossReviewWithTokens(record, 'N2', {
    missed: 'C1 found no missed point',
    disagreement: 'none',
    evidence: '',
    finalProposal: 'Use existing service boundary.',
    verdict: 'agree',
    unresolvedConflicts: [],
    acceptedPlanId: 'plan-A',
  }, { token: n2Token }, 4).record;
  record = submitCrossReviewWithTokens(record, 'C2', {
    missed: 'N1 found no missed point',
    disagreement: 'none',
    evidence: '',
    finalProposal: 'Use existing service boundary.',
    verdict: 'agree',
    unresolvedConflicts: [],
    acceptedPlanId: 'plan-A',
  }, { token: c2Token }, 5).record;
  assert.equal(record.status, 'synthesis');

  // Cannot open another cross-review round
  assert.throws(() => submitCrossReviewWithTokens(record, 'N2', {
    missed: 'x', disagreement: 'none', evidence: '', finalProposal: 'x', verdict: 'agree',
  }, { token: n2Token }), /already been submitted/);

  assert.equal(deriveSynthesisOutcome(record).outcome, 'AGREED');
  record = synthesize(record, 'AGREED', 'Both agents agree.', [validTask], 6);
  assert.equal(record.status, 'ready');
  assert.equal(assertFTaskMayExecute(record, 'FT-1').ownerAgentId, 'codex');
});

test('Synthesizer rejects forged AGREED when N2/C2 report conflicts, needs_verify, or needs_owner', () => {
  const runRound1 = () => {
    const c = createPreTaskWithTokens(baseInput);
    const r1 = submitCrossReviewWithTokens(c.record, 'N1', {
      missed: 'none', disagreement: 'none', evidence: '', finalProposal: 'Plan A',
    }, { token: c.issuedTokens.N1! }, 2).record;
    return submitCrossReviewWithTokens(r1, 'C1', {
      missed: 'none', disagreement: 'none', evidence: '', finalProposal: 'Plan B',
    }, { token: c.issuedTokens.C1! }, 3);
  };

  // Case 1: needs_verify -> cannot forge AGREED
  const rVerify = runRound1();
  let recVerify = submitCrossReviewWithTokens(rVerify.record, 'N2', {
    missed: 'edge case', disagreement: 'parser edge case', evidence: 'src/a.ts:10', finalProposal: 'Verify parser',
    verdict: 'needs_verify', unresolvedConflicts: ['parser edge case'],
  }, { token: rVerify.issuedTokens.N2! }, 4).record;
  recVerify = submitCrossReviewWithTokens(recVerify, 'C2', {
    missed: 'none', disagreement: 'none', evidence: '', finalProposal: 'Agree to verify',
    verdict: 'agree', unresolvedConflicts: [],
  }, { token: rVerify.issuedTokens.C2! }, 5).record;

  assert.equal(deriveSynthesisOutcome(recVerify).outcome, 'VERIFY');
  assert.throws(() => synthesize(recVerify, 'AGREED', 'Forcing agreed', [validTask]), /Cannot synthesize as AGREED/);

  let verification = synthesize(recVerify, 'VERIFY', 'Verify parser edge case.', [{
    ...validTask, title: 'Verify parser', allowedFiles: ['src/a.ts'],
  }], 6);
  assert.equal(verification.finalTasks[0].status, 'awaiting-owner');
  assert.throws(() => assertFTaskMayExecute(verification, 'FT-1'), /Safety Gate/);
  verification = approveVerification(verification, 7);
  assert.equal(assertFTaskMayExecute(verification, 'FT-1').status, 'ready');

  // Case 2: needs_owner -> cannot forge AGREED or downgrade to VERIFY
  const rOwner = runRound1();
  let recOwner = submitCrossReviewWithTokens(rOwner.record, 'N2', {
    missed: 'gameplay impact', disagreement: 'core loop change', evidence: 'src/core.ts:1', finalProposal: 'Option A',
    verdict: 'needs_owner', unresolvedConflicts: ['Option A vs Option B'],
  }, { token: rOwner.issuedTokens.N2! }, 4).record;
  recOwner = submitCrossReviewWithTokens(recOwner, 'C2', {
    missed: 'none', disagreement: 'core loop change', evidence: 'src/core.ts:2', finalProposal: 'Option B',
    verdict: 'disagree', unresolvedConflicts: ['Option A vs Option B'],
  }, { token: rOwner.issuedTokens.C2! }, 5).record;

  assert.equal(deriveSynthesisOutcome(recOwner).outcome, 'OWNER DECISION');
  assert.throws(() => synthesize(recOwner, 'AGREED', 'Forcing agreed', [validTask]), /Cannot synthesize as AGREED/);
  assert.throws(() => synthesize(recOwner, 'VERIFY', 'Downgrading', [{ ...validTask, title: 'Verify x', allowedFiles: ['src/a.ts'] }]), /Cannot synthesize as VERIFY/);

  recOwner = synthesize(recOwner, 'OWNER DECISION', 'Needs owner choice.', [], 6);
  assert.equal(recOwner.status, 'owner-decision');
  assert.throws(() => assertFTaskMayExecute(recOwner, 'FT-1'), /Safety Gate/);
  recOwner = approveOwnerDecision(recOwner, [validTask], 7);
  assert.equal(recOwner.ownerApproved, true);
  assert.equal(assertFTaskMayExecute(recOwner, 'FT-1').status, 'ready');

  // Case 3: acceptedPlanId mismatch forces VERIFY
  const rMismatch = runRound1();
  let recMismatch = submitCrossReviewWithTokens(rMismatch.record, 'N2', {
    missed: 'none', disagreement: 'none', evidence: '', finalProposal: 'Use Plan A',
    verdict: 'agree', unresolvedConflicts: [], acceptedPlanId: 'plan-A',
  }, { token: rMismatch.issuedTokens.N2! }, 4).record;
  recMismatch = submitCrossReviewWithTokens(recMismatch, 'C2', {
    missed: 'none', disagreement: 'none', evidence: '', finalProposal: 'Use Plan B',
    verdict: 'agree', unresolvedConflicts: [], acceptedPlanId: 'plan-B',
  }, { token: rMismatch.issuedTokens.C2! }, 5).record;
  assert.equal(deriveSynthesisOutcome(recMismatch).outcome, 'VERIFY');
  assert.throws(() => synthesize(recMismatch, 'AGREED', 'Ignoring mismatch', [validTask]), /Cannot synthesize as AGREED/);
});

test('E2E HTTP Server + Real SQLite + Real Git Worktree: Dual-Track, Auth 401/403, Safety Gate, and Worktree Isolation', async () => {
  mkdirSync(resolve('data'), { recursive: true });
  const fixtureDir = mkdtempSync(resolve('data', 'cross-dev-e2e-'));
  const worktreeRoot = join(fixtureDir, 'worktrees');
  const { repoDir, commitSha } = createTempGitRepo(fixtureDir, 'org/repo');
  const dbPath = join(fixtureDir, 'office.db');
  const agents = [makeAgent('neon', 'external-worker'), makeAgent('codex', 'codex')];
  const projects = [makeProject(repoDir, 'org/repo')];

  const { store, close } = openSqliteCrossDevelopmentStore(dbPath, { agents, projects });
  const dispatchedCrossTasks: CrossTaskDispatchPacket[] = [];
  const dispatchedExecutions: FTaskExecutionPacket[] = [];

  const orchestrator = new CrossDevelopmentOrchestrator({
    store,
    worktreeRootDir: worktreeRoot,
    runner: {
      dispatchCrossTask: async packet => {
        dispatchedCrossTasks.push(packet);
      },
      dispatchFTaskExecution: async packet => {
        dispatchedExecutions.push(packet);
        return { id: `exec-task-${dispatchedExecutions.length}` };
      },
    },
  });

  const app = express();
  app.use(express.json());
  app.use('/api/cross-development', createCrossDevelopmentRouter(orchestrator));
  const server = createServer(app);
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', () => resolveListen()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/cross-development`;

  try {
    // 1. Start Dual-Track PreTask -> auto-dispatches N1 & C1 in parallel with isolated tokens
    const started = await orchestrator.startPreTask({
      ...baseInput,
      id: 'pipe-e2e-1',
      baseCommitSha: commitSha,
    });
    assert.equal(started.created, true);
    assert.equal(dispatchedCrossTasks.length, 2);
    const n1Dispatch = dispatchedCrossTasks.find(d => d.key === 'N1')!;
    const c1Dispatch = dispatchedCrossTasks.find(d => d.key === 'C1')!;
    assert.equal(n1Dispatch.agentId, 'neon');
    assert.equal(c1Dispatch.agentId, 'codex');
    assert.equal(n1Dispatch.readOnly, true);
    assert.equal(dispatchedExecutions.length, 0);

    // 2. Safety Gate over HTTP: cannot execute before FTask is AGREED -> 409, zero worktrees created
    const earlyExec = await fetch(`${baseUrl}/pipe-e2e-1/ftasks/FT-1/execute`, { method: 'POST' });
    assert.equal(earlyExec.status, 409);
    assert.equal(dispatchedExecutions.length, 0);
    assert.equal(existsSync(worktreeRoot), false);

    // 3. HTTP Auth negative tests: missing token (401), invalid token (401), cross-agent token (403), spoofed agentId (403)
    const noTok = await fetch(`${baseUrl}/pipe-e2e-1/work-items/N1`);
    assert.equal(noTok.status, 401);

    const badTok = await fetch(`${baseUrl}/pipe-e2e-1/work-items/N1`, {
      headers: { 'x-cross-task-token': 'not-a-valid-token' },
    });
    assert.equal(badTok.status, 401);

    const crossRead = await fetch(`${baseUrl}/pipe-e2e-1/work-items/C1`, {
      headers: { 'x-cross-task-token': n1Dispatch.accessToken },
    });
    assert.equal(crossRead.status, 403);

    const spoofAgent = await fetch(`${baseUrl}/pipe-e2e-1/reviews/N1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cross-task-token': n1Dispatch.accessToken },
      body: JSON.stringify({
        reviewerAgentId: 'codex',
        missed: 'none', disagreement: 'none', evidence: '', finalProposal: 'Plan A',
      }),
    });
    assert.equal(spoofAgent.status, 403);

    // 4. Legitimate N1 & C1 submissions over HTTP -> auto-opens & auto-dispatches N2 & C2
    const n1Res = await fetch(`${baseUrl}/pipe-e2e-1/reviews/N1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cross-task-token': n1Dispatch.accessToken },
      body: JSON.stringify({
        missed: 'No missed point', disagreement: 'none', evidence: '', finalProposal: 'Split into FT-1 and FT-2',
      }),
    });
    assert.equal(n1Res.status, 200);
    const afterN1Body = await n1Res.json() as CrossDevelopmentRecord;
    assert.equal(afterN1Body.reviews.N1, undefined); // still hidden until C1 submits

    const c1Res = await fetch(`${baseUrl}/pipe-e2e-1/reviews/C1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cross-task-token': c1Dispatch.accessToken },
      body: JSON.stringify({
        missed: 'No missed point', disagreement: 'none', evidence: '', finalProposal: 'Split into FT-1 and FT-2',
      }),
    });
    assert.equal(c1Res.status, 200);
    const afterC1Body = await c1Res.json() as CrossDevelopmentRecord;
    assert.equal(afterC1Body.status, 'cross-review');
    assert.equal(dispatchedCrossTasks.length, 4);

    const n2Dispatch = dispatchedCrossTasks.find(d => d.key === 'N2')!;
    const c2Dispatch = dispatchedCrossTasks.find(d => d.key === 'C2')!;
    assert.match(n2Dispatch.prompt, /C1 assessment/);
    assert.match(c2Dispatch.prompt, /N1 assessment/);

    // 5. Submit N2 & C2 with agree verdicts -> transitions to synthesis
    const n2Res = await fetch(`${baseUrl}/pipe-e2e-1/reviews/N2`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cross-task-token': n2Dispatch.accessToken },
      body: JSON.stringify({
        missed: 'Checked C1', disagreement: 'none', evidence: '', finalProposal: 'Proceed with FT-1 & FT-2',
        verdict: 'agree', unresolvedConflicts: [], acceptedPlanId: 'plan-1',
      }),
    });
    assert.equal(n2Res.status, 200);

    const c2Res = await fetch(`${baseUrl}/pipe-e2e-1/reviews/C2`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cross-task-token': c2Dispatch.accessToken },
      body: JSON.stringify({
        missed: 'Checked N1', disagreement: 'none', evidence: '', finalProposal: 'Proceed with FT-1 & FT-2',
        verdict: 'agree', unresolvedConflicts: [], acceptedPlanId: 'plan-1',
      }),
    });
    assert.equal(c2Res.status, 200);
    const afterC2Body = await c2Res.json() as CrossDevelopmentRecord;
    assert.equal(afterC2Body.status, 'synthesis');

    // 6. Synthesize AGREED with 2 FTasks -> auto-executes BOTH in 2 distinct isolated git worktrees
    const synthRes = await fetch(`${baseUrl}/pipe-e2e-1/synthesize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        outcome: 'AGREED',
        summary: 'Both agents agreed on two scoped FTasks.',
        finalTasks: [
          { ...validTask, title: 'Implement part 1', allowedFiles: ['src/part1.ts'], ownerAgentId: 'codex' },
          { ...validTask, title: 'Implement part 2', allowedFiles: ['src/part2.ts'], ownerAgentId: 'neon' },
        ],
      }),
    });
    assert.equal(synthRes.status, 200);
    const synthBody = await synthRes.json() as CrossDevelopmentRecord;
    assert.equal(synthBody.status, 'ready');
    assert.equal(dispatchedExecutions.length, 2);

    const [exec1, exec2] = dispatchedExecutions;
    assert.notEqual(exec1.worktreePath, exec2.worktreePath);
    assert.notEqual(exec1.branch, exec2.branch);
    assert.equal(existsSync(exec1.worktreePath), true);
    assert.equal(existsSync(exec2.worktreePath), true);
    assert.equal(existsSync(join(exec1.worktreePath, 'README.md')), true);
    assert.equal(existsSync(join(exec2.worktreePath, 'README.md')), true);

    // 7. Re-executing an already claimed FTask must fail with 409
    const dupExec = await fetch(`${baseUrl}/pipe-e2e-1/ftasks/FT-1/execute`, { method: 'POST' });
    assert.equal(dupExec.status, 409);
  } finally {
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    close();
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test('Fast-Track auto-dispatches valid FTask directly and gates incomplete Fast-Track until spec is completed', async () => {
  mkdirSync(resolve('data'), { recursive: true });
  const fixtureDir = mkdtempSync(resolve('data', 'cross-dev-fast-'));
  const worktreeRoot = join(fixtureDir, 'worktrees');
  const { repoDir, commitSha } = createTempGitRepo(fixtureDir, 'org/repo');
  const dbPath = join(fixtureDir, 'office.db');
  const { store, close } = openSqliteCrossDevelopmentStore(dbPath, {
    agents: [makeAgent('neon', 'external-worker'), makeAgent('codex', 'codex')],
    projects: [makeProject(repoDir, 'org/repo')],
  });

  const crossDispatches: CrossTaskDispatchPacket[] = [];
  const ftaskExecutions: FTaskExecutionPacket[] = [];
  const orchestrator = new CrossDevelopmentOrchestrator({
    store,
    worktreeRootDir: worktreeRoot,
    runner: {
      dispatchCrossTask: async p => { crossDispatches.push(p); },
      dispatchFTaskExecution: async p => {
        ftaskExecutions.push(p);
        return { id: `fast-exec-${ftaskExecutions.length}` };
      },
    },
  });

  try {
    // 1. Valid Fast-Track PreTask -> skips CrossTasks and auto-dispatches execution immediately
    const fast = await orchestrator.startPreTask({
      ...baseInput,
      id: 'fast-1',
      issueNumber: 101,
      baseCommitSha: commitSha,
      labels: ['pipeline:pretask', 'fast-track'],
      fastTrackTask: validTask,
    });
    assert.equal(crossDispatches.length, 0);
    assert.equal(fast.executions.length, 1);
    assert.equal(ftaskExecutions.length, 1);
    assert.equal(fast.pipeline.finalTasks[0].status, 'executing');
    assert.equal(existsSync(fast.executions[0].worktreePath), true);

    // 2. Incomplete Fast-Track -> stays in needs-specification, Safety Gate blocks execution
    const incomplete = await orchestrator.startPreTask({
      ...baseInput,
      id: 'fast-2',
      issueNumber: 102,
      baseCommitSha: commitSha,
      labels: ['pipeline:pretask', 'fast-track'],
      fastTrackTask: undefined,
    });
    assert.equal(incomplete.pipeline.status, 'needs-specification');
    assert.equal(incomplete.executions.length, 0);
    await assert.rejects(() => orchestrator.executeFTask('fast-2', 'FT-1'), /Safety Gate/);
    assert.equal(ftaskExecutions.length, 1);

    // 3. Completing Fast-Track spec auto-dispatches execution immediately
    const completed = await orchestrator.completeFastTrackPipeline('fast-2', validTask);
    assert.equal(completed.executions.length, 1);
    assert.equal(ftaskExecutions.length, 2);
    assert.equal(completed.pipeline.finalTasks[0].status, 'executing');
    assert.notEqual(completed.executions[0].worktreePath, fast.executions[0].worktreePath);
  } finally {
    close();
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test('Crash / Restart Recovery preserves SQLite state and tokens without duplicating dispatches', async () => {
  mkdirSync(resolve('data'), { recursive: true });
  const fixtureDir = mkdtempSync(resolve('data', 'cross-dev-restart-'));
  const worktreeRoot = join(fixtureDir, 'worktrees');
  const { repoDir, commitSha } = createTempGitRepo(fixtureDir, 'org/repo');
  const dbPath = join(fixtureDir, 'office.db');
  const agents = [makeAgent('neon', 'external-worker'), makeAgent('codex', 'codex')];
  const projects = [makeProject(repoDir, 'org/repo')];

  const allCrossDispatches: CrossTaskDispatchPacket[] = [];
  const allExecutions: FTaskExecutionPacket[] = [];

  try {
    // Boot #1: start Dual-Track pipeline and submit N1 only
    const boot1 = openSqliteCrossDevelopmentStore(dbPath, { agents, projects });
    const orch1 = new CrossDevelopmentOrchestrator({
      store: boot1.store,
      worktreeRootDir: worktreeRoot,
      runner: {
        dispatchCrossTask: async p => { allCrossDispatches.push(p); },
        dispatchFTaskExecution: async p => {
          allExecutions.push(p);
          return { id: `exec-${allExecutions.length}` };
        },
      },
    });

    await orch1.startPreTask({ ...baseInput, id: 'pipe-restart', issueNumber: 201, baseCommitSha: commitSha });
    assert.equal(allCrossDispatches.length, 2);
    const n1Token = allCrossDispatches.find(d => d.key === 'N1')!.accessToken;
    const c1Token = allCrossDispatches.find(d => d.key === 'C1')!.accessToken;

    await orch1.submitReview('pipe-restart', 'N1', {
      missed: 'none', disagreement: 'none', evidence: '', finalProposal: 'Plan R',
    }, { token: n1Token });
    boot1.close(); // Simulate crash / server stop mid-round-1

    // Boot #2: fresh SQLite handle & orchestrator -> recover must NOT duplicate N1/C1 dispatches
    const boot2 = openSqliteCrossDevelopmentStore(dbPath, { agents, projects });
    const orch2 = new CrossDevelopmentOrchestrator({
      store: boot2.store,
      worktreeRootDir: worktreeRoot,
      runner: {
        dispatchCrossTask: async p => { allCrossDispatches.push(p); },
        dispatchFTaskExecution: async p => {
          allExecutions.push(p);
          return { id: `exec-${allExecutions.length}` };
        },
      },
    });

    const recovery1 = await orch2.recoverPendingPipelines();
    assert.equal(recovery1.scanned, 1);
    assert.deepEqual(recovery1.dispatchedCrossTasks, []); // N1/C1 already claimed -> no duplicate dispatch
    assert.equal(allCrossDispatches.length, 2);

    // Submit C1 with original token -> opens N2 & C2 and dispatches them
    await orch2.submitReview('pipe-restart', 'C1', {
      missed: 'none', disagreement: 'none', evidence: '', finalProposal: 'Plan R',
    }, { token: c1Token });
    assert.equal(allCrossDispatches.length, 4);
    const n2Token = allCrossDispatches.find(d => d.key === 'N2')!.accessToken;
    const c2Token = allCrossDispatches.find(d => d.key === 'C2')!.accessToken;
    boot2.close(); // Simulate crash / server stop mid-round-2

    // Boot #3: recover mid-round-2 -> must NOT duplicate N2/C2, and completes cleanly to execution
    const boot3 = openSqliteCrossDevelopmentStore(dbPath, { agents, projects });
    const orch3 = new CrossDevelopmentOrchestrator({
      store: boot3.store,
      worktreeRootDir: worktreeRoot,
      runner: {
        dispatchCrossTask: async p => { allCrossDispatches.push(p); },
        dispatchFTaskExecution: async p => {
          allExecutions.push(p);
          return { id: `exec-${allExecutions.length}` };
        },
      },
    });

    const recovery2 = await orch3.recoverPendingPipelines();
    assert.deepEqual(recovery2.dispatchedCrossTasks, []);
    assert.equal(allCrossDispatches.length, 4);

    await orch3.submitReview('pipe-restart', 'N2', {
      missed: 'none', disagreement: 'none', evidence: '', finalProposal: 'Plan R',
      verdict: 'agree', unresolvedConflicts: [],
    }, { token: n2Token });
    await orch3.submitReview('pipe-restart', 'C2', {
      missed: 'none', disagreement: 'none', evidence: '', finalProposal: 'Plan R',
      verdict: 'agree', unresolvedConflicts: [],
    }, { token: c2Token });

    const synth = await orch3.synthesizePipeline('pipe-restart', 'AGREED', 'Agreed after restart.', [validTask]);
    assert.equal(synth.executions.length, 1);
    assert.equal(allExecutions.length, 1);
    boot3.close();
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test('Default src/db.ts repository persists cross-development records, dispatch claims, and tokens cleanly', async () => {
  mkdirSync(resolve('data'), { recursive: true });
  const fixtureDir = mkdtempSync(resolve('data', 'cross-development-test-'));
  const previousDbPath = process.env.DB_PATH;
  process.env.DB_PATH = join(fixtureDir, 'office.db');
  try {
    const { db, repo } = await import('../src/db.ts');
    const { record } = createPreTaskWithTokens({ ...baseInput, id: 'persisted-pipeline' });
    repo.saveCrossDevelopment(record);
    assert.equal(repo.getCrossDevelopment('persisted-pipeline')?.issueNumber, 42);
    assert.equal(repo.getCrossDevelopmentByIssue('org/repo', 42)?.id, 'persisted-pipeline');
    assert.equal(repo.listCrossDevelopments().length, 1);
    assert.equal(repo.claimCrossDevelopmentExecution('persisted-pipeline', 'FT-1'), true);
    assert.equal(repo.claimCrossDevelopmentExecution('persisted-pipeline', 'FT-1'), false);
    repo.releaseCrossDevelopmentExecution('persisted-pipeline', 'FT-1');
    assert.equal(repo.claimCrossDevelopmentExecution('persisted-pipeline', 'FT-1'), true);
    assert.equal(repo.claimCrossDevelopmentDispatch('persisted-pipeline', 'N1'), true);
    assert.equal(repo.claimCrossDevelopmentDispatch('persisted-pipeline', 'N1'), false);
    repo.saveCrossDevelopmentToken('persisted-pipeline', 'N1', 'neon', 'secret-token');
    assert.equal(repo.getCrossDevelopmentToken('persisted-pipeline', 'N1'), 'secret-token');
    repo.deleteCrossDevelopmentToken('persisted-pipeline', 'N1');
    assert.equal(repo.getCrossDevelopmentToken('persisted-pipeline', 'N1'), undefined);
    db.close();
  } finally {
    if (previousDbPath === undefined) delete process.env.DB_PATH;
    else process.env.DB_PATH = previousDbPath;
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});

test('E2E Auto-Synthesize without manual /synthesize: AGREED auto-executes, VERIFY gates for approval, OWNER DECISION stops at gate', async () => {
  mkdirSync(resolve('data'), { recursive: true });
  const fixtureDir = mkdtempSync(resolve('data', 'cross-dev-autosynth-'));
  const worktreeRoot = join(fixtureDir, 'worktrees');
  const { repoDir, commitSha } = createTempGitRepo(fixtureDir, 'example-org/petrichor');
  const dbPath = join(fixtureDir, 'office.db');
  const agents = [makeAgent('neon', 'external-worker'), makeAgent('codex', 'codex')];
  const projects = [makeProject(repoDir, 'example-org/petrichor')];
  const { store, close } = openSqliteCrossDevelopmentStore(dbPath, { agents, projects });

  const dispatchedCrossTasks: CrossTaskDispatchPacket[] = [];
  const dispatchedExecutions: FTaskExecutionPacket[] = [];
  const ownerDecisions: string[] = [];

  const orchestrator = new CrossDevelopmentOrchestrator({
    store,
    worktreeRootDir: worktreeRoot,
    runner: {
      dispatchCrossTask: async p => { dispatchedCrossTasks.push(p); },
      dispatchFTaskExecution: async p => {
        dispatchedExecutions.push(p);
        return { id: `auto-exec-${dispatchedExecutions.length}` };
      },
      autoSynthesize: record => buildAutoSynthesis(record),
      onOwnerDecision: record => { ownerDecisions.push(record.id); },
    },
  });

  const app = express();
  app.use(express.json());
  app.use('/api/cross-development', createCrossDevelopmentRouter(orchestrator));
  const server = createServer(app);
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', () => resolveListen()));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/cross-development`;

  const submitHttp = (pipelineId: string, key: string, token: string, payload: Record<string, unknown>) =>
    fetch(`${baseUrl}/${pipelineId}/reviews/${key}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cross-task-token': token },
      body: JSON.stringify(payload),
    });

  try {
    // 1. AGREED path — NO manual /synthesize call
    await orchestrator.startPreTask({
      ...baseInput,
      id: 'auto-agreed',
      issueRepo: 'example-org/game',
      issueNumber: 301,
      baseCommitSha: commitSha,
    });
    const n1A = dispatchedCrossTasks.find(d => d.pipelineId === 'auto-agreed' && d.key === 'N1')!;
    const c1A = dispatchedCrossTasks.find(d => d.pipelineId === 'auto-agreed' && d.key === 'C1')!;
    assert.equal(n1A.projectId, 'proj-1');
    assert.equal(c1A.projectId, 'proj-1');
    assert.equal((await submitHttp('auto-agreed', 'N1', n1A.accessToken, {
      missed: 'none', disagreement: 'none', evidence: '', finalProposal: 'Add feature X',
    })).status, 200);
    assert.equal((await submitHttp('auto-agreed', 'C1', c1A.accessToken, {
      missed: 'none', disagreement: 'none', evidence: '', finalProposal: 'Add feature X',
    })).status, 200);

    const n2A = dispatchedCrossTasks.find(d => d.pipelineId === 'auto-agreed' && d.key === 'N2')!;
    const c2A = dispatchedCrossTasks.find(d => d.pipelineId === 'auto-agreed' && d.key === 'C2')!;
    assert.equal((await submitHttp('auto-agreed', 'N2', n2A.accessToken, {
      missed: 'none', disagreement: 'none', evidence: '', finalProposal: 'Agreed plan',
      verdict: 'agree', unresolvedConflicts: [], acceptedPlanId: 'plan-auto',
      proposedFinalTasks: [validTask],
    })).status, 200);

    const c2ARes = await submitHttp('auto-agreed', 'C2', c2A.accessToken, {
      missed: 'none', disagreement: 'none', evidence: '', finalProposal: 'Agreed plan',
      verdict: 'agree', unresolvedConflicts: [], acceptedPlanId: 'plan-auto',
      proposedFinalTasks: [validTask],
    });
    assert.equal(c2ARes.status, 200);
    const agreedBody = await c2ARes.json() as CrossDevelopmentRecord;
    assert.equal(agreedBody.status, 'ready');
    assert.equal(agreedBody.outcome, 'AGREED');
    assert.equal(agreedBody.finalTasks[0].status, 'executing');
    assert.equal(dispatchedExecutions.length, 1);
    assert.equal(existsSync(dispatchedExecutions[0].worktreePath), true);

    // 2. VERIFY path — NO manual /synthesize call; auto-synthesizes to awaiting-owner, then executes on approval
    await orchestrator.startPreTask({
      ...baseInput,
      id: 'auto-verify',
      issueRepo: 'example-org/game',
      issueNumber: 302,
      baseCommitSha: commitSha,
    });
    const n1V = dispatchedCrossTasks.find(d => d.pipelineId === 'auto-verify' && d.key === 'N1')!;
    const c1V = dispatchedCrossTasks.find(d => d.pipelineId === 'auto-verify' && d.key === 'C1')!;
    await submitHttp('auto-verify', 'N1', n1V.accessToken, {
      missed: 'none', disagreement: 'none', evidence: '', finalProposal: 'Check parser',
    });
    await submitHttp('auto-verify', 'C1', c1V.accessToken, {
      missed: 'none', disagreement: 'none', evidence: '', finalProposal: 'Check parser',
    });
    const n2V = dispatchedCrossTasks.find(d => d.pipelineId === 'auto-verify' && d.key === 'N2')!;
    const c2V = dispatchedCrossTasks.find(d => d.pipelineId === 'auto-verify' && d.key === 'C2')!;
    await submitHttp('auto-verify', 'N2', n2V.accessToken, {
      missed: 'edge case', disagreement: 'parser detail', evidence: 'src/a.ts:1', finalProposal: 'Verify parser',
      verdict: 'needs_verify', unresolvedConflicts: ['parser detail'],
      proposedFinalTasks: [{ ...validTask, title: 'Verify parser edge case', allowedFiles: ['src/a.ts'] }],
    });
    const c2VRes = await submitHttp('auto-verify', 'C2', c2V.accessToken, {
      missed: 'none', disagreement: 'none', evidence: '', finalProposal: 'Agree to verify',
      verdict: 'agree', unresolvedConflicts: [],
    });
    assert.equal(c2VRes.status, 200);
    const verifyBody = await c2VRes.json() as CrossDevelopmentRecord;
    assert.equal(verifyBody.status, 'ready');
    assert.equal(verifyBody.outcome, 'VERIFY');
    assert.equal(verifyBody.finalTasks[0].status, 'awaiting-owner');
    assert.equal(dispatchedExecutions.length, 1); // Safety Gate still blocks execution until approval

    const approveVRes = await fetch(`${baseUrl}/auto-verify/verification-approval`, { method: 'POST' });
    assert.equal(approveVRes.status, 200);
    assert.equal(dispatchedExecutions.length, 2);

    // 3. OWNER DECISION path — NO manual /synthesize call; auto-stops at owner-decision gate
    await orchestrator.startPreTask({
      ...baseInput,
      id: 'auto-owner',
      issueRepo: 'example-org/game',
      issueNumber: 303,
      baseCommitSha: commitSha,
    });
    const n1O = dispatchedCrossTasks.find(d => d.pipelineId === 'auto-owner' && d.key === 'N1')!;
    const c1O = dispatchedCrossTasks.find(d => d.pipelineId === 'auto-owner' && d.key === 'C1')!;
    await submitHttp('auto-owner', 'N1', n1O.accessToken, {
      missed: 'none', disagreement: 'none', evidence: '', finalProposal: 'Option A',
    });
    await submitHttp('auto-owner', 'C1', c1O.accessToken, {
      missed: 'none', disagreement: 'none', evidence: '', finalProposal: 'Option B',
    });
    const n2O = dispatchedCrossTasks.find(d => d.pipelineId === 'auto-owner' && d.key === 'N2')!;
    const c2O = dispatchedCrossTasks.find(d => d.pipelineId === 'auto-owner' && d.key === 'C2')!;
    await submitHttp('auto-owner', 'N2', n2O.accessToken, {
      missed: 'architecture', disagreement: 'Option A vs B', evidence: 'src/core.ts:1', finalProposal: 'Ask owner',
      verdict: 'needs_owner', unresolvedConflicts: ['Option A vs B'],
    });
    const c2ORes = await submitHttp('auto-owner', 'C2', c2O.accessToken, {
      missed: 'none', disagreement: 'Option A vs B', evidence: 'src/core.ts:2', finalProposal: 'Ask owner',
      verdict: 'needs_owner', unresolvedConflicts: ['Option A vs B'],
    });
    assert.equal(c2ORes.status, 200);
    const ownerBody = await c2ORes.json() as CrossDevelopmentRecord;
    assert.equal(ownerBody.status, 'owner-decision');
    assert.equal(ownerBody.outcome, 'OWNER DECISION');
    assert.deepEqual(ownerDecisions, ['auto-owner']);
    assert.equal(dispatchedExecutions.length, 2);
  } finally {
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
    close();
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});
