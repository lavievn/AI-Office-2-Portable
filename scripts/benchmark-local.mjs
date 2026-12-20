import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const baseUrl = new URL(process.env.LM_STUDIO_BASE_URL || 'http://127.0.0.1:1234/v1');
const apiBase = new URL('/v1/', baseUrl.origin);
const token = process.env.LM_STUDIO_API_KEY || process.env.LM_API_TOKEN || '';
const headers = { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) };
const timeout = ms => AbortSignal.timeout(ms);

async function getJson(url) {
  const response = await fetch(url, { headers, signal: timeout(15000) });
  if (!response.ok) throw new Error('HTTP ' + response.status);
  return response.json();
}

function modelsIn(payload) {
  if (Array.isArray(payload)) return payload;
  return payload?.data || payload?.models || [];
}

async function modelInfo() {
  const errors = [];
  for (const path of ['/api/v1/models', '/api/v0/models', '/v1/models']) {
    try {
      const models = modelsIn(await getJson(new URL(path, baseUrl.origin))).filter(item => item.type == null || item.type === 'llm');
      if (process.env.LM_STUDIO_MODEL && !models.some(item => item.id === process.env.LM_STUDIO_MODEL || item.key === process.env.LM_STUDIO_MODEL)) {
        throw new Error('Requested model was not returned by ' + path);
      }
      const model = models.find(item => item.id === process.env.LM_STUDIO_MODEL || item.key === process.env.LM_STUDIO_MODEL)
        || models.find(item => item.state === 'loaded' || item.loaded_instances?.length)
        || models.find(item => item.type === 'llm')
        || models[0];
      if (!model) throw new Error('No models returned');
      const selectedId = model.id || model.key || model.model || 'unknown';
      const comparisonCandidates = models
        .filter(item => (item.id || item.key || item.model) && (item.type == null || item.type === 'llm'))
        .map(item => ({ id: item.id || item.key || item.model, name: item.display_name || item.id || item.key || item.model, loaded: item.state === 'loaded' || Boolean(item.loaded_instances?.length) }))
        .filter(item => item.id !== selectedId);
      try {
        const cache = execFileSync('lms', ['ls'], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] });
        let inLlmSection = false;
        for (const line of cache.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (/^LLM\b/i.test(trimmed)) { inLlmSection = true; continue; }
          if (/^EMBEDDING\b/i.test(trimmed)) inLlmSection = false;
          if (!inLlmSection || !trimmed || /^PARAMS\b/i.test(trimmed) || /^You have\b/i.test(trimmed)) continue;
          if (/\(\d+\s+variants?\)/i.test(trimmed)) continue;
          const id = trimmed.split(/\s{2,}/)[0].trim();
          if (id && id !== selectedId && !comparisonCandidates.some(item => item.id === id)) comparisonCandidates.push({ id, name: id, loaded: /✓\s*LOADED/.test(line), source: 'lms ls' });
        }
      } catch { /* LM Studio CLI is optional; API models remain available. */ }
      return {
        id: model.id || model.key || model.model || 'unknown',
        name: model.display_name || model.id || model.key || model.model || 'unknown',
        contextLength: model.loaded_instances?.[0]?.config?.context_length ?? model.context_length ?? null,
        maxContextLength: model.max_context_length ?? null,
        quantization: model.quantization?.name || model.quantization || null,
        trainedForToolUse: model.capabilities?.trained_for_tool_use ?? null,
        loaded: model.state === 'loaded' || Boolean(model.loaded_instances?.length),
        api: path,
        comparisonCandidates,
      };
    } catch (error) {
      errors.push(path + ': ' + (error?.message || String(error)));
    }
  }
  throw new Error(errors.join('; '));
}

async function chat(model, body) {
  const response = await fetch(new URL('chat/completions', apiBase), {
    method: 'POST', headers, body: JSON.stringify({ model, ...body }), signal: timeout(120000),
  });
  const raw = await response.text();
  if (!response.ok) throw new Error('HTTP ' + response.status + ': ' + raw.slice(0, 240));
  return JSON.parse(raw);
}

function message(response) {
  return response?.choices?.[0]?.message || {};
}

async function measure(model) {
  const started = performance.now();
  const response = await fetch(new URL('chat/completions', apiBase), {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: 96,
      temperature: 0,
      messages: [{ role: 'user', content: 'Write a concise JavaScript function that clamps a number between 0 and 1.' }],
    }),
    signal: timeout(120000),
  });
  if (!response.ok || !response.body) throw new Error('Streaming request failed: HTTP ' + response.status);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let output = '';
  let tokenCount = 0;
  let ttftMs = null;
  while (true) {
    const item = await reader.read();
    if (item.done) break;
    buffer += decoder.decode(item.value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      try {
        const event = JSON.parse(data);
        const text = event?.choices?.[0]?.delta?.content;
        if (typeof text === 'string' && text) {
          if (ttftMs === null) ttftMs = performance.now() - started;
          output += text;
        }
        tokenCount = event?.usage?.completion_tokens || tokenCount;
      } catch {}
    }
  }
  const elapsedMs = performance.now() - started;
  if (!output && !tokenCount) throw new Error('LM Studio returned no generated tokens for the selected model');
  const estimated = !tokenCount;
  tokenCount ||= Math.max(1, Math.round(output.length / 4));
  return { ttftMs: ttftMs ?? elapsedMs, elapsedMs, tokens: tokenCount, estimated, tokensPerSecond: tokenCount / (elapsedMs / 1000) };
}

async function structuredOutput(model) {
  const schema = {
    name: 'local_benchmark_result',
    strict: true,
    schema: {
      type: 'object',
      properties: {
        verdict: { type: 'string', enum: ['pass'] },
        changed_files: { type: 'array', items: { type: 'string' } },
        tests_passed: { type: 'boolean' },
      },
      required: ['verdict', 'changed_files', 'tests_passed'],
      additionalProperties: false,
    },
  };
  const response = await chat(model, {
    temperature: 0,
    max_tokens: 120,
    response_format: { type: 'json_schema', json_schema: schema },
    messages: [{ role: 'user', content: 'Return verdict pass, changed_files containing src/example.js, and tests_passed true.' }],
  });
  const value = JSON.parse(String(message(response).content || '').trim());
  return { pass: value.verdict === 'pass' && value.tests_passed === true
    && Array.isArray(value.changed_files) && value.changed_files.length === 1 && value.changed_files[0] === 'src/example.js'
    && Object.keys(value).length === 3, value };
}

async function toolCalling(model) {
  const response = await fetch(new URL('chat/completions', apiBase), {
    method: 'POST', headers,
    body: JSON.stringify({
      model, temperature: 0, max_tokens: 120, tool_choice: 'required',
      tools: [{ type: 'function', function: {
        name: 'report_test', description: 'Report the requested benchmark result.',
        parameters: { type: 'object', properties: { test: { type: 'string' }, passed: { type: 'boolean' } }, required: ['test', 'passed'], additionalProperties: false },
      } }],
      messages: [{ role: 'user', content: 'Call report_test with test local-benchmark and passed true.' }],
    }),
    signal: timeout(120000),
  });
  const rawBody = await response.text();
  const safeHeaders = Object.fromEntries([...response.headers.entries()].filter(([name]) => !/(authorization|cookie|token|api[-_]?key)/i.test(name)));
  const diagnosticBody = rawBody.slice(0, 3000).replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[REDACTED]').replace(/(\"?(?:api[_-]?key|authorization|access[_-]?token)\"?\s*[:=]\s*\")[^\"]+/gi, '$1[REDACTED]');
  const http = { status: response.status, headers: safeHeaders, rawBody: diagnosticBody };
  let payload = null;
  try { payload = JSON.parse(rawBody); } catch {}
  const msg = payload?.choices?.[0]?.message || {};
  const call = msg.tool_calls?.[0];
  let args = null;
  try { args = typeof call?.function?.arguments === 'string' ? JSON.parse(call.function.arguments) : call?.function?.arguments; } catch {}
  const pass = response.ok && call?.function?.name === 'report_test' && args?.test === 'local-benchmark' && args?.passed === true;
  const rawToolSyntax = /<tool_call\b|<function[=\s]|<response>[\s\S]*(?:report_test|arguments)|"name"\s*:\s*"report_test"/i.test(String(msg.content || ''));
  const templateError = /jinja|prompt.?template|template.{0,30}tool|tool.{0,30}template|trained_for_tool_use.{0,10}false/i.test(rawBody);
  const diagnosis = !response.ok ? 'HTTP' : pass ? 'NONE' : templateError ? 'TEMPLATE' : rawToolSyntax && !call ? 'PARSER' : 'MODEL';
  return { pass, parsedToolCall: Boolean(call), rawToolSyntax, diagnosis, value: args, http };
}

async function patchAndTest(model) {
  const dir = await mkdtemp(join(tmpdir(), 'petrichor-local-benchmark-'));
  const sourcePath = join(dir, 'discount.mjs');
  try {
    const source = 'export function applyDiscount(price, rate) {\n  if (rate >= 0 && rate <= 1) return price * rate;\n  return price;\n}\n';
    const tests = 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { applyDiscount } from "./discount.mjs";\n\ntest("applies a discount rate", () => {\n  assert.equal(applyDiscount(100, 0.2), 80);\n  assert.equal(applyDiscount(100, 0), 100);\n});\n';
    await writeFile(sourcePath, source);
    await writeFile(join(dir, 'discount.test.mjs'), tests);
    const tools = [
      { type: 'function', function: { name: 'read_file', description: 'Read one fixture file.', parameters: { type: 'object', properties: { path: { type: 'string', enum: ['discount.mjs', 'discount.test.mjs'] } }, required: ['path'], additionalProperties: false } } },
      { type: 'function', function: { name: 'edit_file', description: 'Replace one exact source block in discount.mjs.', parameters: { type: 'object', properties: { path: { type: 'string', enum: ['discount.mjs'] }, target: { type: 'string' }, replacement: { type: 'string' } }, required: ['path', 'target', 'replacement'], additionalProperties: false } } },
      { type: 'function', function: { name: 'write_file', description: 'Write the source file discount.mjs.', parameters: { type: 'object', properties: { path: { type: 'string', enum: ['discount.mjs'] }, content: { type: 'string' } }, required: ['path', 'content'], additionalProperties: false } } },
      { type: 'function', function: { name: 'run_tests', description: 'Run the supplied node:test fixture.', parameters: { type: 'object', properties: {}, additionalProperties: false } } },
    ];
    const messages = [
      { role: 'system', content: 'Fix the logic bug in the supplied fixture so its tests pass. Use read_file to inspect source and tests, use edit_file or write_file to make the smallest focused source change, and run_tests to verify it. Do not assume the intended implementation before reading the tests. Do not output a unified diff or repeat the whole file.' },
      { role: 'user', content: 'The temporary workspace contains discount.mjs and discount.test.mjs. Inspect both files, infer the required behavior from the test, edit only discount.mjs, then run the test.' },
    ];
    let toolCalls = 0;
    let testRun = false;
    let lastTestOutput = '';
    for (let step = 0; step < 8; step++) {
      const response = await chat(model, { temperature: 0, max_tokens: 800, tools, tool_choice: 'auto', messages });
      const msg = message(response);
      const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
      if (!calls.length) break;
      messages.push({ role: 'assistant', content: msg.content || null, tool_calls: calls });
      for (const call of calls) {
        toolCalls++;
        let args;
        try { args = typeof call.function?.arguments === 'string' ? JSON.parse(call.function.arguments) : call.function?.arguments || {}; }
        catch { args = {}; }
        let output;
        if (call.function?.name === 'read_file' && ['discount.mjs', 'discount.test.mjs'].includes(args.path)) {
          output = await readFile(join(dir, args.path), 'utf8');
        } else if (call.function?.name === 'edit_file' && args.path === 'discount.mjs' && typeof args.target === 'string' && args.target) {
          const current = await readFile(sourcePath, 'utf8');
          const first = current.indexOf(args.target);
          output = first < 0 ? 'ERROR: target not found' : current.indexOf(args.target, first + args.target.length) >= 0
            ? 'ERROR: target is ambiguous' : (await writeFile(sourcePath, current.slice(0, first) + String(args.replacement ?? '') + current.slice(first + args.target.length)), 'Edited discount.mjs');
        } else if (call.function?.name === 'write_file' && args.path === 'discount.mjs' && typeof args.content === 'string') {
          await writeFile(sourcePath, args.content);
          output = 'Wrote discount.mjs';
        } else if (call.function?.name === 'run_tests') {
          testRun = true;
          try {
            lastTestOutput = execFileSync(process.execPath, ['--test', 'discount.test.mjs'], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
            output = 'Exit 0\n' + lastTestOutput;
          } catch (error) {
            lastTestOutput = String(error?.stdout || '') + String(error?.stderr || error?.message || error);
            output = 'Exit ' + (error?.status ?? 1) + '\n' + lastTestOutput;
          }
        } else {
          output = 'ERROR: tool or path is not allowed in this isolated fixture';
        }
        messages.push({ role: 'tool', tool_call_id: call.id, name: call.function?.name || 'unknown', content: String(output).slice(0, 6000) });
      }
    }
    const changed = (await readFile(sourcePath, 'utf8')) !== source;
    let finalTestPassed = false;
    // Always test the final file: an edit after an earlier passing run invalidates that run.
    {
      testRun = true;
      try {
        lastTestOutput = execFileSync(process.execPath, ['--test', 'discount.test.mjs'], { cwd: dir, encoding: 'utf8', stdio: 'pipe' });
        finalTestPassed = true;
      } catch (error) {
        lastTestOutput = String(error?.stdout || '') + String(error?.stderr || error?.message || error);
      }
    }
    const passed = finalTestPassed && changed && toolCalls > 0;
    return { pass: passed, testRun, toolCalls, changed, reason: passed ? null : lastTestOutput.slice(0, 1000) || 'Model did not make a verified source edit', testOutput: lastTestOutput.slice(0, 2000) };
  } catch (error) {
    return { pass: false, testRun: false, reason: String(error?.stderr || error?.message || error).slice(0, 1000) };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function recommendation(report) {
  if (report.apiError) return 'Unable to assess. Run the benchmark on a host that can reach LM Studio before changing models.';
  if (report.model && !report.model.loaded && report.speed?.error) {
    return 'No loaded model instance was available. Load the selected LM Studio model and rerun before deciding whether it needs replacement.';
  }
  const sufficient = report.patch?.pass && report.structured?.pass && report.toolCalling?.pass
    && report.speed?.tokensPerSecond >= 5 && report.speed?.ttftMs < 10000;
  if (!sufficient && /qwen2\.5-coder-7b-instruct/i.test(report.model?.id || '')) {
    return 'This is already Qwen2.5-Coder-7B-Instruct Q4_K_M, but it missed at least one target in this run. Compare Qwen3-8B on the same structured-output, tool-call, and patch tests before selecting a replacement.';
  }
  return sufficient
    ? 'Current model is sufficient for routine local coding, review, and structured-output tasks.'
    : 'Current model missed at least one coding, structure, tool-use, or responsiveness target. Evaluate Qwen2.5-Coder-7B-Instruct Q4_K_M first; compare Qwen3-8B using the same checks.';
}

async function benchmarkModel(modelId) {
  const result = { modelId, speed: null, structured: null, toolCalling: null, patch: null };
  try { result.speed = await measure(modelId); } catch (error) { result.speed = { error: error?.message || String(error) }; }
  try { result.structured = await structuredOutput(modelId); } catch (error) { result.structured = { pass: false, reason: error?.message || String(error) }; }
  try { result.toolCalling = await toolCalling(modelId); } catch (error) { result.toolCalling = { pass: false, diagnosis: 'TRANSPORT', reason: error?.message || String(error) }; }
  result.patch = await patchAndTest(modelId);
  return result;
}

async function main() {
  const report = { endpoint: baseUrl.origin, model: null, apiError: null, speed: null, structured: null, toolCalling: null, patch: null, comparison: null };
  try {
    report.model = await modelInfo();
    const candidates = report.model.comparisonCandidates || [];
    delete report.model.comparisonCandidates;
    const current = await benchmarkModel(report.model.id);
    report.speed = current.speed;
    report.structured = current.structured;
    report.toolCalling = current.toolCalling;
    report.patch = current.patch;
    const comparisonId = process.env.LM_STUDIO_COMPARISON_MODEL;
    const loadedCandidate = comparisonId
      ? candidates.find(item => item.id === comparisonId)
      : candidates.find(item => item.loaded === true);
    if (comparisonId && !loadedCandidate) throw new Error('Requested comparator is not a distinct available language model');
    if (loadedCandidate) {
      report.comparison = await benchmarkModel(loadedCandidate.id);
      report.comparison.name = loadedCandidate.name;
      report.comparison.available = true;
    } else {
      report.comparison = {
        available: false,
        modelId: candidates[0]?.id || null,
        cachedCandidates: candidates,
        reason: candidates.length ? 'Other models are cached but not loaded. They were not auto-loaded to avoid disrupting the active LM Studio service.' : 'LM Studio did not report a second available language model.',
      };
    }
  } catch (error) {
    report.apiError = error?.message || String(error);
  }
  const sufficient = report.patch?.pass && report.structured?.pass && report.toolCalling?.pass
    && report.speed?.tokensPerSecond >= 5 && report.speed?.ttftMs < 10000
    && report.comparison?.available === true;
  report.completedAt = new Date().toISOString();
  report.localFirstEligible = Boolean(sufficient);
  const reportPath = resolve(process.env.LOCAL_CODER_BENCHMARK_REPORT || 'data/local-coder-benchmark.json');
  try {
    await mkdir(dirname(reportPath), { recursive: true });
    await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
  } catch (error) {
    report.reportWriteError = error?.message || String(error);
    report.localFirstEligible = false;
  }
  console.log([
    '# LM Studio Local Benchmark',
    '',
    '- Endpoint host: ' + report.endpoint,
    '- Model: ' + (report.model?.name || report.model?.id || 'unavailable') + (report.model?.id ? ' (' + report.model.id + ')' : ''),
    '- Context length: ' + (report.model?.contextLength ?? 'not reported'),
    '- Quantization: ' + (report.model?.quantization ?? 'not reported'),
    '- Tool-use capability advertised: ' + (report.model?.trainedForToolUse == null ? 'not reported' : report.model.trainedForToolUse ? 'yes' : 'no'),
    '- Loaded before benchmark: ' + (report.model ? (report.model.loaded ? 'yes' : 'no') : 'unknown'),
    '- Model API: ' + (report.model?.api || 'unavailable'),
    '- TTFT: ' + (report.speed?.ttftMs !== undefined ? report.speed.ttftMs.toFixed(0) + ' ms' : 'unavailable'),
    '- Generation: ' + (report.speed?.tokensPerSecond !== undefined ? report.speed.tokensPerSecond.toFixed(2) + ' tokens/s' + (report.speed.estimated ? ' (estimated)' : '') : 'unavailable'),
    '- Structured JSON: ' + (report.structured?.pass ? 'PASS' : 'FAIL'),
    '- Tool calling: ' + (report.toolCalling?.pass ? 'PASS' : 'FAIL') + ' (' + (report.toolCalling?.diagnosis || 'unclassified') + ')',
    '- Tool call parsed vs raw: ' + (report.toolCalling?.parsedToolCall ? 'parsed' : report.toolCalling?.rawToolSyntax ? 'syntax in raw response only' : 'no raw tool syntax'),
    '- Bug-fix tools + unit test: ' + (report.patch?.pass ? 'PASS' : 'FAIL') + ' (test ' + (report.patch?.testRun ? 'ran' : 'not run') + ')',
    '- Comparison model: ' + (report.comparison?.modelId || 'unavailable') + ' — ' + (report.comparison?.patch ? (report.comparison.patch.pass && report.comparison.structured?.pass && report.comparison.toolCalling?.pass ? 'core checks PASS' : 'one or more checks FAIL') : (report.comparison?.reason || 'not run')),
    '- Local-first eligibility: ' + (report.localFirstEligible ? 'ELIGIBLE (disable LOCAL_CODER_EXPERIMENTAL to opt in)' : 'EXPERIMENTAL; benchmark criteria not all met'),
    '',
    'Details: ' + JSON.stringify(report, null, 2),
    '',
    'Recommendation: ' + recommendation(report),
  ].join('\n'));
  if (!report.localFirstEligible) process.exitCode = 1;
}

await main();
