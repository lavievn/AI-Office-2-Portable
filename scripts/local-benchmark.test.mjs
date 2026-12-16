import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

for (const regressAfterPass of [false, true]) {
  test(`benchmark uses final test exit, including edits after a passing run (regression=${regressAfterPass})`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'benchmark-runner-'));
    const server = createServer(async (req, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET') {
        res.end(JSON.stringify({ models: ['primary', 'comparator'].map(key => ({ key, type: 'llm',
          loaded_instances: [{ id: key, config: { context_length: 4096 } }] })) }));
        return;
      }
      let body = '';
      for await (const chunk of req) body += chunk;
      const request = JSON.parse(body);
      if (request.stream) {
        res.setHeader('content-type', 'text/event-stream');
        res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'generated' } }], usage: { completion_tokens: 96 } }) + '\n\ndata: [DONE]\n\n');
        return;
      }
      const call = (name, args) => ({ id: 'fixture-' + name, type: 'function', function: { name, arguments: JSON.stringify(args) } });
      let content = null;
      let calls = [];
      if (request.response_format) content = JSON.stringify({ verdict: 'pass', changed_files: ['src/example.js'], tests_passed: true });
      else if (request.tools[0].function.name === 'report_test') calls = [call('report_test', { test: 'local-benchmark', passed: true })];
      else {
        const outputs = request.messages.filter(m => m.role === 'tool');
        if (outputs.length === 0) calls = [call('read_file', { path: 'discount.mjs' }), call('read_file', { path: 'discount.test.mjs' })];
        else if (outputs.length === 2) calls = [call('write_file', { path: 'discount.mjs', content: 'export function applyDiscount(price, rate) { return price * (1 - rate); }' })];
        else if (outputs.length === 3) calls = [call('run_tests', {})];
        else if (outputs.length === 4 && regressAfterPass) calls = [call('write_file', { path: 'discount.mjs', content: 'export function applyDiscount() { return 0; }' })];
        else content = 'Done';
      }
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content, tool_calls: calls } }] }));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const env = { ...process.env, LM_STUDIO_BASE_URL: `http://127.0.0.1:${server.address().port}/v1`,
        LM_STUDIO_MODEL: 'primary', LM_STUDIO_COMPARISON_MODEL: 'comparator', LOCAL_CODER_BENCHMARK_REPORT: join(dir, 'report.json') };
      delete env.NODE_TEST_CONTEXT;
      const child = spawn(process.execPath, ['scripts/benchmark-local.mjs'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      child.stdout.on('data', chunk => output += chunk);
      child.stderr.on('data', chunk => output += chunk);
      const exit = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
      const report = JSON.parse(await readFile(join(dir, 'report.json'), 'utf8'));
      assert.equal(exit, regressAfterPass ? 1 : 0, output);
      assert.equal(report.localFirstEligible, !regressAfterPass);
      assert.equal(report.patch.pass, !regressAfterPass);
      assert.equal(report.patch.testRun, true);
      assert.equal(report.comparison.available, true);
    } finally {
      await new Promise(resolve => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    }
  });
}
