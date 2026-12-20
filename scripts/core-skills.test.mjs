// Run with node --experimental-test-module-mocks --test scripts/core-skills.test.mjs.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, mock, test } from 'node:test';
import { coreCodingRules, ASTRA_SKILL_AGENTS } from '../src/adapters/common.ts';

const previous = process.cwd();
const scratch = mkdtempSync(join(tmpdir(), 'office-core-skills-'));
process.chdir(scratch);
after(() => {
  process.chdir(previous);
  // On Windows the in-process SQLite handle keeps the scratch DB locked until exit.
  try { rmSync(scratch, { recursive: true, force: true }); }
  catch (error) { if (process.platform !== 'win32' || !['EPERM', 'EBUSY'].includes(error?.code)) throw error; }
});

// Stop at the outbound boundary. Exercise the production adapters without loading
// a model, starting a CLI, modifying a profile or opening the Office database.
let outbound;
function capture(value) {
  outbound = value;
  throw new Error('fixture captured outbound request');
}
globalThis.fetch = () => { throw new Error('Unexpected network access in fixture'); };
mock.module('../src/db.ts', { namedExports: { repo: { updateTask() {}, getSettings: () => ({}) } } });
mock.module('../src/apiPools.ts', { namedExports: {
  getApiPoolByAgentId: () => null, getOpenAiFallbackKeys: () => [],
  maskApiKey: () => '', rankChatModels: models => models,
} });
mock.module('../src/lmsManager.ts', { namedExports: { ensureLocalModelLoaded() {} } });
mock.module('../src/tools.ts', { namedExports: { getEnabledToolsForAgent: () => [], executeTool() {} } });
mock.module('../src/externalClaims.ts', { namedExports: { buildExternalClaimsPromptNotice: () => '' } });
mock.module('@openai/codex-sdk', { namedExports: { Codex: class {
  startThread() { return { runStreamed: capture }; }
} } });
mock.module('@anthropic-ai/claude-agent-sdk', { namedExports: {
  createSdkMcpServer() {}, tool() {}, query: request => capture(request.options.systemPrompt.append),
} });
mock.module('openai', { defaultExport: class {
  chat = { completions: { create: request => capture(request.messages[0].content) } };
} });

const { codexAdapter } = await import('../src/adapters/codex.ts');
const { claudeCodeAdapter } = await import('../src/adapters/claudeCode.ts');
const { openAiToolAgentAdapter } = await import('../src/adapters/toolAgent.ts');
const { externalWorkerAdapter, markExternalJobClaimed } = await import('../src/adapters/externalWorker.ts');
const roster = [
  [codexAdapter, ['codex-0', 'codex-1', 'codex-2']],
  [claudeCodeAdapter, ['claude-cli']],
  [openAiToolAgentAdapter, ['assistant']],
  [externalWorkerAdapter, ['nhang', 'neon', 'neon-2', 'neon-3', 'neon-4', 'neon-cloud', 'claude-desktop', 'future-worker']],
];
for (const [adapter, ids] of roster) {
  for (const id of ids) {
    test(id, async () => {
      for (const project of ['game-r15-living-world', 'game-25d', 'petrichor']) {
        const controller = new AbortController();
        const ctx = {
          task: { id: 'fixture-' + id, title: 'Fixture', prompt: 'Fixture task' },
          project: { id: project, name: project }, workspace: scratch, signal: controller.signal,
          office: { listStaff: () => [] }, emit() {}, setStatus() {}, setSessionId() {},
        };
        const agent = { id, name: id, provider: id === 'assistant' ? 'local-openai' : undefined,
          model: 'fixture', systemPrompt: 'Existing governance fixture' };
        outbound = undefined;
        const run = adapter.run(agent, ctx.task.prompt, ctx);
        if (adapter === externalWorkerAdapter) {
          try {
            const packet = markExternalJobClaimed(ctx.task.id, 'fixture');
            outbound = packet.prompt;
            const path = join(scratch, 'data', 'external-inbox', id + '.json');
            assert.equal(JSON.parse(readFileSync(path, 'utf8')).jobs[0].prompt, outbound);
            assert.equal(packet.projectId, project);
            assert.ok(outbound.endsWith('Fixture task'));
          } finally {
            controller.abort();
            await assert.rejects(run, /Task cancelled/);
          }
        } else {
          await assert.rejects(run, /fixture captured outbound request/);
          assert.ok(outbound.includes(agent.systemPrompt));
        }
        assert.equal(outbound.split(coreCodingRules).length - 1, 1);
        // Astra skills reach only the Astra team (Nhắng); no agent receives astra-pick-effort.
        assert.equal(outbound.includes('astra-verify-done'), ASTRA_SKILL_AGENTS.has(id), id);
        assert.ok(!outbound.includes('astra-pick-effort'), id);
        // Nhắng's adapter prefixes its own task prompt with the delegation clause (nhangPolicy.ts).
        if (id === 'nhang') assert.ok(ctx.task.prompt.endsWith('Fixture task'));
        else assert.equal(ctx.task.prompt, 'Fixture task');
      }
    });
  }
}
