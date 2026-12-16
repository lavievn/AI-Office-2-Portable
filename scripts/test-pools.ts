// Safe verifier for configured API_POOL_<N>_* keys & models in `.env`.
// Never prints raw API keys; masks all secrets and probes `/models` + minimal completion.
// Usage:
//   npm run test-pools
//   npm run test-pools -- --all   (test every candidate model instead of stopping at first working one per key)
import 'dotenv/config';
import { getOpenAiFallbackKeys, loadApiPools, maskApiKey, rankChatModels, type ApiPoolConfig } from '../src/apiPools.ts';

const TEST_ALL = process.argv.includes('--all');
const REQ_TIMEOUT_MS = Number(process.env.POOL_TEST_TIMEOUT_MS ?? 20_000);

interface ProbeResult {
  ok: boolean;
  wire: 'chat' | 'responses';
  latencyMs: number;
  detail: string;
}

async function fetchJsonWithTimeout(url: string, init: RequestInit, timeoutMs = REQ_TIMEOUT_MS): Promise<{ status: number; text: string; json: any }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: ctrl.signal });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: res.status, text, json };
  } finally {
    clearTimeout(timer);
  }
}

function shortErr(status: number, json: any, text: string): string {
  const msg = json?.error?.message || json?.message || text || `HTTP ${status}`;
  return `HTTP ${status}: ${String(msg).replace(/\s+/g, ' ').slice(0, 140)}`;
}

async function probeModels(baseUrl: string, apiKey: string): Promise<{ ok: boolean; total: number; ranked: string[]; error?: string }> {
  try {
    const { status, text, json } = await fetchJsonWithTimeout(`${baseUrl}/models`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
    }, 10_000);
    if (status < 200 || status >= 300) {
      return { ok: false, total: 0, ranked: [], error: shortErr(status, json, text) };
    }
    const list: any[] = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];
    const ids = list.map((m: any) => String(m?.id ?? m?.name ?? '')).filter(Boolean);
    return { ok: true, total: ids.length, ranked: rankChatModels(ids) };
  } catch (err: any) {
    return { ok: false, total: 0, ranked: [], error: err?.message || String(err) };
  }
}

async function probeModelCompletion(baseUrl: string, apiKey: string, model: string): Promise<ProbeResult> {
  const t0 = Date.now();
  try {
    const chatRes = await fetchJsonWithTimeout(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'Reply with OK only.' }],
        max_tokens: 16,
        temperature: 0,
      }),
    });

    if (chatRes.status >= 200 && chatRes.status < 300) {
      const content = String(chatRes.json?.choices?.[0]?.message?.content ?? '').trim().slice(0, 40) || '(empty)';
      return { ok: true, wire: 'chat', latencyMs: Date.now() - t0, detail: content };
    }

    const combinedErr = `${chatRes.json?.error?.code ?? ''} ${chatRes.json?.error?.message ?? ''} ${chatRes.text}`.toLowerCase();
    const tryResponses = chatRes.status === 404
      || /chat_completions_disabled|chat\/completions.*(disabled|not supported|unsupported)|use\s+\/?v1\/responses|responses\s+api\s+only/.test(combinedErr);

    if (tryResponses) {
      const t1 = Date.now();
      const respRes = await fetchJsonWithTimeout(`${baseUrl}/responses`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          input: 'Reply with OK only.',
          max_output_tokens: 16,
          store: false,
        }),
      });
      if (respRes.status >= 200 && respRes.status < 300) {
        const out = String(respRes.json?.output_text ?? 'OK').trim().slice(0, 40) || 'OK';
        return { ok: true, wire: 'responses', latencyMs: Date.now() - t1, detail: out };
      }
      return { ok: false, wire: 'responses', latencyMs: Date.now() - t1, detail: shortErr(respRes.status, respRes.json, respRes.text) };
    }

    return { ok: false, wire: 'chat', latencyMs: Date.now() - t0, detail: shortErr(chatRes.status, chatRes.json, chatRes.text) };
  } catch (err: any) {
    return { ok: false, wire: 'chat', latencyMs: Date.now() - t0, detail: err?.message || String(err) };
  }
}

async function main() {
  console.log('============================================================');
  console.log('  AI Office 2.0 — Multi-Key / Multi-Model API Pool Tester');
  console.log('============================================================\n');

  const pools: ApiPoolConfig[] = loadApiPools();
  const genericKeys = getOpenAiFallbackKeys();

  if (!pools.length && !genericKeys.length) {
    console.log('No API_POOL_<N>_KEY entries found in .env yet.');
    console.log('\nAdd pools to .env like:');
    console.log('  API_POOL_1_NAME=My Relay 1');
    console.log('  API_POOL_1_URL=https://api.example.com/v1');
    console.log('  API_POOL_1_KEY=sk-key1,sk-key2');
    console.log('  API_POOL_1_MODELS=auto');
    console.log('  API_POOL_1_PROVIDER=openai-agent');
    process.exit(0);
  }

  const summary: Array<{
    agentId: string;
    name: string;
    baseUrl: string;
    workingKeys: number;
    totalKeys: number;
    workingModels: string[];
  }> = [];

  for (const pool of pools) {
    console.log(`[${pool.agentId}] ${pool.name}`);
    console.log(`  URL:      ${pool.baseUrl}`);
    console.log(`  Provider: ${pool.provider}`);
    console.log(`  Keys:     ${pool.keys.map(maskApiKey).join(', ')} (${pool.keys.length})`);
    console.log(`  Models:   ${pool.models.join(', ')}`);

    const workingModels = new Set<string>();
    let workingKeyCount = 0;

    for (let ki = 0; ki < pool.keys.length; ki++) {
      const key = pool.keys[ki];
      const tag = `Key #${ki + 1} (${maskApiKey(key)})`;
      const cat = await probeModels(pool.baseUrl, key);
      if (cat.ok) {
        console.log(`  - ${tag} /models -> OK (${cat.total} total; top ranked: ${cat.ranked.slice(0, 6).join(', ') || 'none'})`);
      } else {
        console.log(`  - ${tag} /models -> WARN (${cat.error})`);
      }

      const explicit = pool.models.filter(m => m.toLowerCase() !== 'auto');
      const wantsAuto = pool.models.some(m => m.toLowerCase() === 'auto') || explicit.length === 0;
      const candidates = wantsAuto
        ? [...new Set([...explicit, ...cat.ranked])].slice(0, TEST_ALL ? 8 : 3)
        : explicit.slice(0, TEST_ALL ? 12 : 4);

      if (!candidates.length) {
        console.log(`    [SKIP] No candidate models to test. Set API_POOL_${pool.index}_MODELS=... explicitly.`);
        continue;
      }

      let keyPassed = false;
      for (const model of candidates) {
        const res = await probeModelCompletion(pool.baseUrl, key, model);
        if (res.ok) {
          keyPassed = true;
          workingModels.add(model);
          console.log(`    [PASS] ${model} (${res.wire}, ${res.latencyMs}ms) -> "${res.detail}"`);
          if (!TEST_ALL) break;
        } else {
          console.log(`    [FAIL] ${model} (${res.wire}, ${res.latencyMs}ms) -> ${res.detail}`);
        }
      }
      if (keyPassed) workingKeyCount += 1;
    }

    summary.push({
      agentId: pool.agentId,
      name: pool.name,
      baseUrl: pool.baseUrl,
      workingKeys: workingKeyCount,
      totalKeys: pool.keys.length,
      workingModels: [...workingModels],
    });
    console.log('');
  }

  console.log('============================================================');
  console.log('  Summary');
  console.log('============================================================');
  let anyWorking = false;
  for (const s of summary) {
    const status = s.workingKeys > 0 ? 'READY' : 'DOWN ';
    if (s.workingKeys > 0) anyWorking = true;
    console.log(`  [${status}] ${s.agentId.padEnd(8)} | ${s.name} | keys ${s.workingKeys}/${s.totalKeys} | working: ${s.workingModels.join(', ') || '(none)'}`);
  }
  console.log('');
  if (anyWorking) {
    console.log('Restart AI Office 2.0 (start-windows.bat) to auto-sync these pools into the failover chain!');
  } else if (pools.length) {
    console.log('No pool passed right now — check URLs, keys, balance, or set explicit API_POOL_N_MODELS.');
    process.exitCode = 1;
  }
}

main().catch(err => {
  console.error('test-pools failed:', err?.message || err);
  process.exit(1);
});
