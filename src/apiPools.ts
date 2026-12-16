// Multi-key / multi-provider OpenAI-compatible API Pool loader for AI Office 2.0.
// Reads numbered `API_POOL_<N>_*` entries from `.env` (never stores secret keys in SQLite):
//   API_POOL_1_NAME=Provider A
//   API_POOL_1_URL=https://api.provider-a.com/v1
//   API_POOL_1_KEY=sk-... (or comma-separated multiple keys: sk-1,sk-2)
//   API_POOL_1_MODELS=auto (or comma-separated list: claude-sonnet-4-5,gpt-5.4,deepseek-chat)
//   API_POOL_1_PROVIDER=openai-agent (or `codex` for Codex-CLI-only relays)
//
// Automatically syncs backup agents (`pool-1`, `pool-2`, ...) on server boot and wires them
// into the failover chain so AI Office rotates seamlessly across keys, models, and providers.
import type { Office } from './office.ts';
import { repo } from './db.ts';
import type { Provider } from './types.ts';
import { getTokenSaverConfig } from './tokenSaver.ts';

export interface ApiPoolConfig {
  index: number;
  agentId: string;
  name: string;
  baseUrl: string;
  keys: string[];
  models: string[];
  provider: 'openai-agent' | 'codex';
  inputPricePer1M?: number | null;
  outputPricePer1M?: number | null;
  maxCostUsd?: number | null;
}

const NON_CHAT_MODEL_RE = /(?:embed|embedding|whisper|tts|dall-e|gpt-image|image-|moderation|rerank|bge-|transcribe|speech|audio|realtime|sora|veo|video)/i;
// Prioritize high-value, cost-efficient coding models BEFORE ultra-expensive flagship/opus models
// when `API_POOL_N_MODELS=auto` is used (explicit model lists always keep user-specified order).
const PREFERRED_CODING_PATTERNS = [
  /claude[-_.]?(sonnet|3\.7|3\.5)(?!.*opus)/i,
  /gpt-5\.4(?!-pro)|gpt-4\.1(?!-nano)/i,
  /deepseek[-_.]?(v3|coder|chat|reasoner|r1)/i,
  /gpt-6-luna|gpt-5\.6-luna|gpt-5\.4-mini/i,
  /qwen[-_.]?(3|2\.5)[-_.]?(coder|max|plus|instruct|72b|32b)/i,
  /gemini[-_.]?(3|2\.5)[-_.]?(flash|pro)/i,
  /gpt-6\.2-sol|gpt-6\.1-sol|gpt-6-sol|gpt-5\.6-sol/i,
  /gpt-5\.3-codex|gpt-5\.2|gpt-5|gpt-4o(?!-mini)/i,
  /kimi|glm-4\.[567]|o4-mini/i,
  /claude[-_.]?(opus|4)|o3/i,
];

function splitList(raw?: string): string[] {
  return (raw || '')
    .split(/[\r\n,;]+/)
    .map(s => s.trim())
    .filter(Boolean);
}

function parseOptionalNumber(raw?: string): number | null {
  if (raw === undefined || raw.trim() === '') return null;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Mask an API key safely for logs and UI responses (never exposes raw secrets). */
export function maskApiKey(key: string): string {
  const k = (key || '').trim();
  if (!k) return '(empty)';
  if (k.length <= 10) return `${k.slice(0, 2)}***`;
  return `${k.slice(0, 6)}...${k.slice(-4)}`;
}

/** Parse all `API_POOL_<N>_*` definitions from environment variables in ascending numeric order. */
export function loadApiPools(): ApiPoolConfig[] {
  const indices = new Set<number>();
  for (const k of Object.keys(process.env)) {
    const m = /^API_POOL_(\d+)_KEYS?$/i.exec(k);
    if (m && process.env[k]?.trim()) {
      indices.add(Number(m[1]));
    }
  }
  const sorted = [...indices].sort((a, b) => a - b);
  const pools: ApiPoolConfig[] = [];

  for (const n of sorted) {
    const keys = [...new Set([
      ...splitList(process.env[`API_POOL_${n}_KEY`]),
      ...splitList(process.env[`API_POOL_${n}_KEYS`]),
    ])];
    if (!keys.length) continue;
    const rawUrl = (process.env[`API_POOL_${n}_URL`] || process.env[`API_POOL_${n}_BASE_URL`] || 'https://api.openai.com/v1').trim();
    const baseUrl = rawUrl.replace(/\/+$/, '');
    const rawModels = [...new Set([
      ...splitList(process.env[`API_POOL_${n}_MODELS`]),
      ...splitList(process.env[`API_POOL_${n}_MODEL`]),
    ])];
    const models = rawModels.length ? rawModels : ['auto'];
    const rawProv = (process.env[`API_POOL_${n}_PROVIDER`] || 'openai-agent').trim().toLowerCase();
    const provider: 'openai-agent' | 'codex' = rawProv === 'codex' ? 'codex' : 'openai-agent';
    const name = (process.env[`API_POOL_${n}_NAME`] || `API Pool ${n}`).trim();
    const inputPricePer1M = parseOptionalNumber(process.env[`API_POOL_${n}_INPUT_PRICE`]);
    const outputPricePer1M = parseOptionalNumber(process.env[`API_POOL_${n}_OUTPUT_PRICE`]);
    const maxCostUsd = parseOptionalNumber(process.env[`API_POOL_${n}_MAX_DAILY_USD`] || process.env.API_POOL_DAILY_COST_USD);
    pools.push({
      index: n,
      agentId: `pool-${n}`,
      name,
      baseUrl,
      keys,
      models,
      provider,
      inputPricePer1M,
      outputPricePer1M,
      maxCostUsd,
    });
  }
  return pools;
}

/** Look up pool config for an agent ID (e.g. `pool-1`). */
export function getApiPoolByAgentId(agentId: string): ApiPoolConfig | null {
  const m = /^pool-(\d+)$/i.exec(agentId);
  if (!m) return null;
  const idx = Number(m[1]);
  return loadApiPools().find(p => p.index === idx) ?? null;
}

/** Also support comma-separated `OPENAI_API_KEYS` or `OPENAI_API_KEY` for generic openai-agent slots. */
export function getOpenAiFallbackKeys(): string[] {
  const multi = splitList(process.env.OPENAI_API_KEYS);
  const single = splitList(process.env.OPENAI_API_KEY);
  return [...new Set([...single, ...multi])];
}

/** Filter and rank models returned by `/v1/models` so coding/chat models are picked before embeddings/image models. */
export function rankChatModels(rawIds: string[]): string[] {
  const unique = [...new Set(rawIds.map(s => s.trim()).filter(Boolean))];
  const chatOnly = unique.filter(id => !NON_CHAT_MODEL_RE.test(id));
  const pool = chatOnly.length ? chatOnly : unique;

  const score = (id: string): number => {
    for (let i = 0; i < PREFERRED_CODING_PATTERNS.length; i++) {
      if (PREFERRED_CODING_PATTERNS[i].test(id)) return 100 - i * 5;
    }
    return 0;
  };
  return [...pool].sort((a, b) => score(b) - score(a));
}

/**
 * Sync configured `API_POOL_<N>_*` entries from `.env` into AI Office agents on server boot.
 * - Creates or updates `pool-1`, `pool-2`, ... (never storing API keys in SQLite).
 * - Chains failover automatically: `dev-api` -> `pool-1` -> `pool-2` -> ... -> `relay-api` (if exists) -> `dev`.
 */
export function syncApiPoolAgents(office: Office): ApiPoolConfig[] {
  const pools = loadApiPools();
  if (!pools.length) return [];

  const tsCfg = getTokenSaverConfig();
  const hasRelay = Boolean(repo.getAgent('relay-api'));
  const hasDev = Boolean(repo.getAgent('dev'));
  const tailFallback = hasRelay ? 'relay-api' : (hasDev ? 'dev' : null);

  // Pass 1: ensure all pool agents exist
  for (const p of pools) {
    const primaryModel = p.models[0] || 'auto';
    const role = `${p.provider === 'codex' ? 'Codex Relay' : 'Multi-Model API'} Pool (${p.keys.length} key${p.keys.length > 1 ? 's' : ''}, ${p.models.join('/')})`;
    const systemPrompt = 'Backup Engineering API Pool Developer. Inspect git status first, read ONLY files strictly inside task scope (narrow line ranges), make surgical edits, verify diff/tests matching scope, and report concisely.';
    const existing = repo.getAgent(p.agentId);
    const permMode = p.provider === 'codex' ? 'default' : 'bypassPermissions';
    if (!existing) {
      office.createAgent({
        id: p.agentId,
        name: p.name,
        role,
        departmentId: 'engineering',
        provider: p.provider as Provider,
        model: primaryModel,
        baseUrl: p.baseUrl,
        permissionMode: permMode,
        maxSteps: tsCfg.apiPoolMaxSteps,
        maxCostUsd: p.maxCostUsd ?? null,
        inputPricePer1M: p.inputPricePer1M ?? null,
        outputPricePer1M: p.outputPricePer1M ?? null,
        fallbackAgentId: null,
        systemPrompt,
      });
    } else {
      const switched = existing.provider !== p.provider || existing.baseUrl !== p.baseUrl || existing.model !== primaryModel;
      office.updateAgent(p.agentId, {
        name: p.name,
        role,
        provider: p.provider as Provider,
        model: primaryModel,
        baseUrl: p.baseUrl,
        permissionMode: permMode,
        maxSteps: existing.maxSteps && existing.maxSteps < tsCfg.apiPoolMaxSteps ? existing.maxSteps : tsCfg.apiPoolMaxSteps,
        ...(p.inputPricePer1M !== null && p.inputPricePer1M !== undefined ? { inputPricePer1M: p.inputPricePer1M } : {}),
        ...(p.outputPricePer1M !== null && p.outputPricePer1M !== undefined ? { outputPricePer1M: p.outputPricePer1M } : {}),
        ...(p.maxCostUsd !== null && p.maxCostUsd !== undefined ? { maxCostUsd: p.maxCostUsd } : {}),
        ...(switched ? { sessionId: null } : {}),
      });
    }
  }

  // Pass 2: wire failover chain: pool-1 -> pool-2 -> ... -> relay-api/dev
  for (let i = 0; i < pools.length; i++) {
    const cur = pools[i];
    const nextFallback = i + 1 < pools.length ? pools[i + 1].agentId : tailFallback;
    if (nextFallback && nextFallback !== cur.agentId) {
      office.updateAgent(cur.agentId, { fallbackAgentId: nextFallback });
    }
  }

  // Link `dev-api` -> `pool-1` (so dev -> dev-api -> pool-1 -> pool-2 -> ... -> relay-api -> dev)
  const devApi = repo.getAgent('dev-api');
  if (devApi && devApi.fallbackAgentId !== pools[0].agentId) {
    office.updateAgent('dev-api', { fallbackAgentId: pools[0].agentId });
  }

  console.log(`🔑 Synced ${pools.length} API Pool agent(s) from .env: ${pools.map(p => `${p.agentId} (${p.name} @ ${p.baseUrl})`).join(', ')}`);
  return pools;
}
