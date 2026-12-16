// Safe diagnostic & auto-prober for 3rd-party OpenAI/Codex relays (e.g. xingchiapi).
// Never prints secret API keys. Checks:
//   1. Configured OPENAI_BASE_URL / RELAY_BASE_URL (plus api.<host> variant if missing subdomain)
//   2. GET /models to list exact model IDs actually enabled on the user's relay token/group
//   3. Live real Codex CLI (`@openai/codex-sdk`, custom_https SSE) probe against candidate models
//   4. Optional `--apply` flag to update AI Office's `relay-api` agent with the first working (baseUrl, model)
import 'dotenv/config';
import { existsSync, readFileSync } from 'node:fs';
import { Codex } from '@openai/codex-sdk';

const APPLY = process.argv.includes('--apply');
const PORT = Number(process.env.PORT ?? 4800);

function maskKey(k: string): string {
  if (!k) return '(missing)';
  if (k.length <= 10) return '***';
  return `${k.slice(0, 6)}...${k.slice(-4)} (len=${k.length})`;
}

async function fetchModels(baseUrl: string, apiKey: string): Promise<{ ok: boolean; status: number; models: string[]; error?: string }> {
  try {
    const res = await fetch(`${baseUrl}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    if (!res.ok) return { ok: false, status: res.status, models: [], error: text.slice(0, 300) };
    const data: any = JSON.parse(text || '{}');
    const list: any[] = Array.isArray(data?.data) ? data.data : (Array.isArray(data?.models) ? data.models : []);
    const models = list.map((m: any) => String(m?.id ?? m?.name ?? '')).filter(Boolean);
    return { ok: true, status: res.status, models };
  } catch (e: any) {
    return { ok: false, status: 0, models: [], error: e?.message ?? String(e) };
  }
}

async function probeCodexCli(baseUrl: string, apiKey: string, model: string): Promise<{ ok: boolean; reply?: string; error?: string; ms: number }> {
  const t0 = Date.now();
  try {
    const winSandbox = (process.env.CODEX_WINDOWS_SANDBOX || 'unelevated').trim();
    const winConfig = process.platform === 'win32' && winSandbox && winSandbox.toLowerCase() !== 'inherit'
      ? { windows: { sandbox: winSandbox } }
      : undefined;
    const codex = new Codex({
      apiKey,
      config: {
        ...(winConfig ?? {}),
        disable_response_storage: true,
        model_provider: 'custom_https',
        model_providers: {
          custom_https: {
            name: 'Relay Diagnostic Probe',
            base_url: baseUrl,
            model_catalog_url: `${baseUrl}/models`,
            wire_api: 'responses',
            supports_websockets: false,
            env_key: 'CODEX_API_KEY',
          },
        },
      },
    });
    const thread = codex.startThread({
      workingDirectory: process.cwd(),
      skipGitRepoCheck: true,
      model,
      modelReasoningEffort: 'low',
      sandboxMode: 'read-only',
      approvalPolicy: 'never',
    });
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 50_000);
    let reply = '';
    let lastReconnect = '';
    try {
      const { events } = await thread.runStreamed('Reply with exactly: RELAY_OK', { signal: ctrl.signal });
      for await (const e of events) {
        if (e.type === 'item.completed' && (e.item as any)?.type === 'agent_message') {
          reply = String((e.item as any).text || '').trim();
        } else if (e.type === 'turn.failed') {
          throw new Error(e.error?.message || lastReconnect || 'turn.failed');
        } else if (e.type === 'error') {
          const em = String(e.message || '');
          if (/^reconnecting\b/i.test(em)) {
            lastReconnect = em;
            process.stdout.write('.');
            continue;
          }
          throw new Error(em || 'stream error');
        }
      }
    } finally {
      clearTimeout(timer);
    }
    return { ok: Boolean(reply), reply: reply.slice(0, 120), ms: Date.now() - t0 };
  } catch (e: any) {
    return { ok: false, error: String(e?.message ?? e).replace(/\s+/g, ' ').slice(0, 320), ms: Date.now() - t0 };
  }
}

async function applyToOffice(baseUrl: string, model: string) {
  const token = process.env.OFFICE_TOKEN
    || (existsSync('data/.office-token') ? readFileSync('data/.office-token', 'utf8').trim() : '');
  if (!token) {
    console.log('[WARN] Could not find data/.office-token — start AI Office 2.0 first to auto-apply.');
    return;
  }
  const res = await fetch(`http://127.0.0.1:${PORT}/api/agents/relay-api`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'x-office-token': token },
    body: JSON.stringify({ provider: 'codex', baseUrl, model, sessionId: null }),
  });
  if (res.ok) {
    console.log(`[APPLIED] Updated AI Office agent "relay-api" -> codex | baseUrl=${baseUrl} | model=${model}`);
  } else {
    const txt = await res.text();
    console.log(`[WARN] Failed updating relay-api (${res.status}): ${txt.slice(0, 200)}`);
  }
}

async function main() {
  const apiKey = (process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY || '').trim();
  const rawBase = (process.env.RELAY_BASE_URL || process.env.OPENAI_BASE_URL || '').trim().replace(/\/+$/, '');

  console.log('============================================================');
  console.log('  AI Office 2.0 — Custom Relay Diagnostic');
  console.log('============================================================');
  console.log(`  API Key:         ${maskKey(apiKey)}`);
  console.log(`  Configured URL:  ${rawBase || '(not set in .env)'}`);
  console.log(`  RELAY_CODEX_MODEL: ${process.env.RELAY_CODEX_MODEL || '(auto)'}`);

  if (!apiKey || !rawBase) {
    console.error('\n[ERROR] Please set OPENAI_API_KEY and OPENAI_BASE_URL (or RELAY_BASE_URL) in .env first.');
    process.exit(1);
  }

  // Build candidate base URLs (configured URL first, plus `api.` subdomain variant if absent)
  const urls = [rawBase];
  try {
    const u = new URL(rawBase);
    if (!u.hostname.startsWith('api.')) {
      const alt = `${u.protocol}//api.${u.hostname}${u.port ? `:${u.port}` : ''}${u.pathname}`.replace(/\/+$/, '');
      if (!urls.includes(alt)) urls.push(alt);
    }
  } catch { /* ignore */ }

  let activeBase = rawBase;
  let models: string[] = [];

  console.log('\n[1/3] Checking /models catalog...');
  for (const url of urls) {
    const r = await fetchModels(url, apiKey);
    if (r.ok) {
      console.log(`  [OK]   ${url}/models -> HTTP ${r.status} (${r.models.length} models)`);
      activeBase = url;
      models = r.models;
      break;
    } else {
      console.log(`  [FAIL] ${url}/models -> HTTP ${r.status}: ${r.error}`);
    }
  }

  const chatModels = models.filter(m => !/^gpt-image|^codex-auto-review/i.test(m));
  if (models.length) {
    console.log(`  Coding/Chat models (${chatModels.length}): ${chatModels.join(', ')}`);
  } else {
    console.log('  (No models listed from /models — will probe common Codex model IDs directly)');
  }

  // Prioritize lightweight/high-availability coding models first (luna, spark, 5.4, 6.1-sol, etc.)
  const priorityOrder = [
    (process.env.RELAY_CODEX_MODEL || '').trim(),
    'gpt-6-luna',
    'gpt-5.4-mini',
    'gpt-5.3-codex-spark',
    'gpt-5.4',
    'gpt-6.1-sol',
    'gpt-6.1-terra',
    'gpt-5.5',
    'gpt-5.2',
    'gpt-6-sol',
    'gpt-6-astra',
    'gpt-5.6-luna',
    'gpt-5.6-sol',
    ...chatModels,
  ].filter(Boolean);
  const candidates = [...new Set(priorityOrder)].filter(m => !chatModels.length || chatModels.includes(m));

  console.log(`\n[2/3] Probing real Codex CLI (custom_https SSE, full retries) on ${activeBase}...`);
  let winner: { baseUrl: string; model: string } | null = null;
  for (const m of candidates) {
    process.stdout.write(`  - Testing model "${m}" `);
    const r = await probeCodexCli(activeBase, apiKey, m);
    if (r.ok) {
      console.log(` PASS (${r.ms}ms) -> "${r.reply}"`);
      winner = { baseUrl: activeBase, model: m };
      break;
    } else {
      console.log(` FAIL (${r.ms}ms) -> ${r.error}`);
    }
  }

  console.log('\n[3/3] Summary');
  if (winner) {
    console.log(`  WORKING RELAY FOUND!`);
    console.log(`  Put these in .env:`);
    console.log(`    OPENAI_BASE_URL=${winner.baseUrl}`);
    console.log(`    RELAY_CODEX_MODEL=${winner.model}`);
    if (APPLY) {
      await applyToOffice(winner.baseUrl, winner.model);
    } else {
      console.log(`  Run \`npm run diagnose-relay -- --apply\` to update AI Office's relay-api agent automatically.`);
    }
  } else {
    console.log('  NO WORKING MODEL FOUND right now.');
    console.log('  Check the exact error lines above (e.g. 503 = upstream overloaded/no channel on relay; 401/403 = key/group balance or client policy; 404 = wrong base_url path).');
    process.exit(1);
  }
}

main().catch(err => {
  console.error('[FATAL]', err?.message ?? err);
  process.exit(1);
});
