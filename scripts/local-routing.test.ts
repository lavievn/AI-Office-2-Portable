import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { preferLocalForLightTasks, selectBestAgentForTask, type AgentHealthView } from '../src/modelRouter.ts';
import { beginLocalCoderCommandTracking, recordLocalCoderCommandExit, localCoderCommandEscalated, endLocalCoderCommandTracking } from '../src/localCoderCommandTracker.ts';
import type { AdapterContext, Agent } from '../src/types.ts';

const accepted = {
  model: { id: 'fixture-model' }, endpoint: 'http://127.0.0.1:1234',
  localFirstEligible: true, structured: { pass: true }, toolCalling: { pass: true },
  patch: { pass: true, testRun: true }, comparison: { available: true },
  speed: { tokensPerSecond: 50, ttftMs: 200 },
};
function view(id: string, provider = 'local-openai'): AgentHealthView {
  return { agent: { id, name: id, provider, permissionMode: id.includes('review') ? 'plan' : 'acceptEdits' } as Agent,
    status: 'idle', queued: 0, cooldownUntil: null };
}

test('benchmark gate fails closed and keeps experimental agents out of all routing candidates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'local-routing-'));
  const saved = { ...process.env };
  try {
    process.env.LOCAL_CODER_BENCHMARK_REPORT = join(dir, 'report.json');
    process.env.SMART_ROUTER_PREFER_LOCAL = 'true';
    writeFileSync(process.env.LOCAL_CODER_BENCHMARK_REPORT, JSON.stringify(accepted));
    for (const value of ['', 'true', 'typo']) {
      process.env.LOCAL_CODER_EXPERIMENTAL = value;
      assert.equal(preferLocalForLightTasks(), false);
      const route = selectBestAgentForTask([view('local-coder'), view('local-reviewer'), view('dev-api', 'codex')], 'Fix viewer UI', 'Fix CSS');
      assert.equal(route.agentId, 'dev-api');
      assert.ok(route.candidatesConsidered.every(id => !id.startsWith('local-')));
      assert.throws(() => selectBestAgentForTask([view('local-coder')], 'Fix CSS', ''), /No executable/);
    }
    process.env.LOCAL_CODER_EXPERIMENTAL = 'false';
    assert.equal(preferLocalForLightTasks(), true);
    const agents = [view('local-coder'), view('local-reviewer'), view('dev', 'codex'), view('dev-api', 'codex')];
    assert.equal(selectBestAgentForTask(agents, 'Fix viewer UI', 'Fix CSS').agentId, 'local-coder');
    assert.equal(selectBestAgentForTask(agents, 'Code review PR', 'Inspect diff').agentId, 'local-reviewer');
    assert.equal(selectBestAgentForTask(agents, 'Unity IL2CPP build', '').agentId, 'dev');
    for (const report of [{ localFirstEligible: true }, { ...accepted, comparison: { available: false } },
      { ...accepted, toolCalling: { pass: false } }, { ...accepted, patch: { pass: false, testRun: true } }]) {
      writeFileSync(process.env.LOCAL_CODER_BENCHMARK_REPORT, JSON.stringify(report));
      assert.equal(preferLocalForLightTasks(), false);
    }
    writeFileSync(process.env.LOCAL_CODER_BENCHMARK_REPORT, 'broken JSON');
    assert.equal(preferLocalForLightTasks(), false);
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('real tool-command exits escalate exactly after two consecutive validation failures', async () => {
  // Import the real executor only after isolating its SQLite dependency.
  process.env.DB_PATH = ':memory:';
  const testContext = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  const { executeTool } = await import('../src/tools.ts');
  const { db } = await import('../src/db.ts');
  const dir = mkdtempSync(join(tmpdir(), 'local-exits-'));
  const abort = new AbortController();
  const ctx = { workspace: dir, signal: abort.signal, emit() {}, incrementToolCalls() {},
    requestPermission: async () => ({ allow: true }) } as unknown as AdapterContext;
  const agent = { id: 'local-coder', allowedTools: ['run_command'], permissionMode: 'bypassPermissions' } as Agent;
  writeFileSync(join(dir, 'fixture.test.mjs'), 'import assert from "node:assert/strict"; assert.fail("intentional");');
  beginLocalCoderCommandTracking(dir, 'fixture', abort);
  try {
    recordLocalCoderCommandExit(dir, 'echo test', 1);
    assert.equal(localCoderCommandEscalated(dir), false);
    const run = () => executeTool(agent, 'run_command', { command: 'node --test fixture.test.mjs' }, ctx);
    const first = await run();
    assert.equal(first.ok, false, first.output);
    assert.equal(abort.signal.aborted, false);
    recordLocalCoderCommandExit(dir, 'npm test', 0);
    assert.equal((await run()).ok, false);
    assert.equal(abort.signal.aborted, false);
    assert.equal((await run()).ok, false);
    assert.equal(localCoderCommandEscalated(dir), true);
    assert.equal(abort.signal.aborted, true);
    await assert.rejects(run(), /Task cancelled/);
    endLocalCoderCommandTracking(dir);
    assert.equal(localCoderCommandEscalated(dir), false);

    // Exercise the actual Office resolver without starting the daemon or using its database.
    const { Office } = await import('../src/office.ts');
    const git = (args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'pipe', encoding: 'utf8' });
    git(['init']);
    mkdirSync(join(dir, 'module'));
    writeFileSync(join(dir, 'module', 'owned.txt'), 'committed');
    git(['add', 'module/owned.txt']);
    git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'fixture']);
    writeFileSync(join(dir, 'module', 'owned.txt'), 'protected Codex changes');
    process.env.LOCAL_CODER_WORKTREE_ROOT = join(dir, 'isolated');
    const resolveWorkspace = (Office.prototype as any).resolveWorkspace;
    const local = { ...agent, cwd: join(dir, 'module') };
    const firstWorkspace = resolveWorkspace.call({}, local, { id: 'same-task' });
    const secondWorkspace = resolveWorkspace.call({}, local, { id: 'same-task' });
    assert.notEqual(firstWorkspace, secondWorkspace);
    assert.equal(readFileSync(join(firstWorkspace, 'owned.txt'), 'utf8'), 'committed');
    assert.equal(readFileSync(join(dir, 'module', 'owned.txt'), 'utf8'), 'protected Codex changes');
    assert.equal(resolveWorkspace.call({}, { ...local, id: 'dev' }, {}), join(dir, 'module'));
  } finally {
    endLocalCoderCommandTracking(dir);
    db.close();
    delete process.env.DB_PATH;
    delete process.env.LOCAL_CODER_WORKTREE_ROOT;
    if (testContext !== undefined) process.env.NODE_TEST_CONTEXT = testContext;
    rmSync(dir, { recursive: true, force: true });
  }
});
