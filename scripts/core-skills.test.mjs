// Run with node --experimental-test-module-mocks --test scripts/core-skills.test.mjs.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, mock, test } from 'node:test';
import { coreCodingRules } from '../src/adapters/common.ts';

const previous = process.cwd();
const scratch = mkdtempSync(join(tmpdir(), 'office-core-skills-'));
process.chdir(scratch);
after(() => { process.chdir(previous); rmSync(scratch, { recursive: true, force: true }); });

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
  [externalWorkerAdapter, ['neon', 'neon-2', 'neon-3', 'neon-4', 'neon-cloud', 'claude-desktop', 'future-worker']],
];
for (const [adapter, ids] of roster) {
  for (const id of ids) {
    test(id, async () => {
      for (const project of ['idlegame-r15-living-world', 'idlegame-25d', 'ai-office-2']) {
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
            assert.ok(outbound.endsWith(ctx.task.prompt));
          } finally {
            controller.abort();
            await assert.rejects(run, /Task cancelled/);
          }
        } else {
          await assert.rejects(run, /fixture captured outbound request/);
          assert.ok(outbound.includes(agent.systemPrompt));
        }
        assert.equal(outbound.split(coreCodingRules).length - 1, 1);
        assert.equal(ctx.task.prompt, 'Fixture task');
      }
    });
  }
}
