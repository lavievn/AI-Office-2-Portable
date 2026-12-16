// One-command 4-tier hybrid team preset applier for AI Office 2.0.
// Default (Quota-Optimized Codex + Local Hybrid):
//   - dev        : Codex CLI (primary heavy coder & local build/CLI runner — Sol @ medium) -> fallback: dev-api
//   - dev-api    : Codex CLI (high-volume parallel coder/auditor — Luna @ max, ~10-20x lower quota) -> fallback: dev
//   - reviewer   : Codex CLI (read-only plan mode reviewer — Luna @ medium)
//   - pm         : Codex CLI (coordinator & breakdown — Luna @ medium) -> fallback: dev
//   - creative   : Local LM Studio (offline creative writer, dialogue/lore/descriptions, on-demand VRAM)
//   - researcher : Local LM Studio (offline checklists, summaries, documentation drafts, on-demand VRAM)
//
// Set TEAM_CLOUD_PROVIDER=gemini in .env if you want dev-api/reviewer/pm on Gemini API instead.
// Preserves all existing Projects, Tasks, Events, and .env secrets.
import 'dotenv/config';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { loadApiPools } from '../src/apiPools.ts';

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.PORT ?? 4800);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const TOKEN = process.env.OFFICE_TOKEN
  || (existsSync('data/.office-token') ? readFileSync('data/.office-token', 'utf8').trim() : '');

if (!TOKEN) {
  console.error('Error: AI Office 2.0 token not found. Make sure AI Office 2.0 is running first.');
  process.exit(1);
}

/** Auto-detect exact Codex CLI model slugs available on this machine (best-effort). */
async function detectCodexModels(): Promise<{ primary: string; fast: string; light: string; detected: string[] }> {
  let slugs: string[] = [];
  for (const args of [['debug', 'models', '--bundled'], ['debug', 'models']]) {
    try {
      const { stdout } = await execFileAsync('codex', args, { timeout: 5000, shell: process.platform === 'win32' });
      const data: any = JSON.parse(stdout || '{}');
      const list: any[] = Array.isArray(data) ? data : (Array.isArray(data?.models) ? data.models : []);
      slugs = list
        .map((m: any) => String(m?.slug ?? m?.id ?? m?.model ?? ''))
        .filter(Boolean);
      if (slugs.length) break;
    } catch {
      // try next or fall back to safe defaults
    }
  }

  const pick = (patterns: RegExp[]): string | null => {
    for (const re of patterns) {
      const hit = slugs.find(s => re.test(s));
      if (hit) return hit;
    }
    return null;
  };

  const detectedSol = pick([/^gpt-6\.2-sol$/i, /^gpt-6\.1-sol$/i, /^gpt-6-sol$/i, /sol/i]);
  const detectedLuna = pick([/^gpt-6\.2-luna$/i, /^gpt-6\.1-luna$/i, /^gpt-6-luna$/i, /luna/i, /mini/i]);

  const primary = (process.env.CODEX_PRIMARY_MODEL || '').trim()
    || (detectedSol ? `${detectedSol}@medium` : '@medium');
  const fast = (process.env.CODEX_FAST_MODEL || '').trim()
    || (detectedLuna ? `${detectedLuna}@max` : (slugs.length ? '@low' : 'gpt-6-luna@max'));
  const light = (process.env.CODEX_LIGHT_MODEL || '').trim()
    || (detectedLuna ? `${detectedLuna}@medium` : (slugs.length ? '@low' : 'gpt-6-luna@medium'));

  return { primary, fast, light, detected: slugs.slice(0, 12) };
}

async function req(path: string, method = 'GET', body?: unknown) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-office-token': TOKEN },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function main() {
  const useGemini = /^gemini$/i.test((process.env.TEAM_CLOUD_PROVIDER || '').trim())
    && Boolean(process.env.GEMINI_API_KEY);
  const geminiModel = process.env.DEFAULT_GEMINI_MODEL || 'gemini-3.8-flash';
  const codexModels = await detectCodexModels();

  if (codexModels.detected.length) {
    console.log(`[CODEX CATALOG] Detected models: ${codexModels.detected.join(', ')}`);
  }

  const relayUrl = (process.env.RELAY_BASE_URL || process.env.OPENAI_BASE_URL || '').trim();
  const hasCustomRelay = Boolean(relayUrl && process.env.OPENAI_API_KEY && !/api\.openai\.com/i.test(relayUrl));
  const relayModel = (process.env.RELAY_CODEX_MODEL || '').trim() || null;
  const apiPools = loadApiPools();
  const firstPoolId = apiPools[0]?.agentId ?? null;

  const secondaryProvider = useGemini ? 'gemini' : 'codex';
  const devApiModel = useGemini ? geminiModel : codexModels.fast;
  const reviewerModel = useGemini ? geminiModel : codexModels.light;
  const pmModel = useGemini ? geminiModel : codexModels.light;

  const TEAM_PRESET: Array<Record<string, any>> = [
    {
      id: 'dev',
      name: 'Software Developer',
      role: 'Primary Coder & Local Build Runner (Codex Sol Medium)',
      departmentId: 'engineering',
      provider: 'codex',
      model: codexModels.primary,
      baseUrl: null,
      permissionMode: 'default',
      maxSteps: 25,
      fallbackAgentId: 'dev-api',
      systemPrompt: 'You are the Primary Software Developer. Use isolated git worktrees, inspect files carefully before editing, run local build/test commands when asked, never touch real user saves or force-push, and report verifiable evidence.',
    },
    {
      id: 'dev-api',
      name: 'API Developer',
      role: useGemini
        ? 'Parallel Cloud Coder, Auditor & Spec Writer (Gemini)'
        : 'Parallel High-Volume Coder, Auditor & Spec Writer (Codex Luna)',
      departmentId: 'engineering',
      provider: secondaryProvider,
      model: devApiModel,
      baseUrl: null,
      // Codex CLI uses workspace-write + approvalPolicy:never on 'default'; tool agents need 'bypassPermissions' to run headless.
      permissionMode: useGemini ? 'bypassPermissions' : 'default',
      maxSteps: 25,
      fallbackAgentId: firstPoolId ?? (hasCustomRelay ? 'relay-api' : 'dev'),
      systemPrompt: 'You are the Parallel Developer & Technical Auditor. Work on isolated git worktrees/branches, verify file references and diffs cleanly, open Draft PRs with clear reports, and never modify files outside your assigned scope.',
    },
    ...(hasCustomRelay ? [{
      id: 'relay-api',
      name: 'Relay Coder (5m Probe)',
      role: 'Custom Relay Backup Coder (Probed Every 5m During Quota Wait)',
      departmentId: 'engineering',
      provider: 'codex',
      model: relayModel,
      baseUrl: relayUrl,
      permissionMode: 'default',
      maxSteps: 25,
      fallbackAgentId: 'dev',
      systemPrompt: 'You are the Backup Relay Software Developer. Inspect git status/worktrees first to continue cleanly from any previous agent without losing progress, stay inside assigned scope, and open Draft PRs with verifiable evidence.',
    }] : []),
    {
      id: 'reviewer',
      name: 'Code Reviewer',
      role: useGemini
        ? 'Read-Only Code & Diff Reviewer (Gemini)'
        : 'Read-Only Code & Diff Reviewer (Codex Luna)',
      departmentId: 'engineering',
      provider: secondaryProvider,
      model: reviewerModel,
      baseUrl: null,
      permissionMode: 'plan',
      maxSteps: 12,
      fallbackAgentId: null,
      systemPrompt: 'You are a strict read-only Code Reviewer (plan mode). Inspect actual diffs, files, links, and acceptance criteria without editing files or pushing branches. Conclude clearly with VERDICT: PASS or VERDICT: ISSUES FOUND and concrete evidence.',
    },
    {
      id: 'creative',
      name: 'Creative Assistant',
      role: 'Offline Story, Dialogue, Item Lore & Asset Brief Writer (Local)',
      departmentId: 'creative',
      provider: 'local-openai',
      model: 'auto',
      baseUrl: null,
      permissionMode: 'acceptEdits',
      maxSteps: 10,
      fallbackAgentId: 'dev-api',
      systemPrompt: 'You are a Creative Writer running locally at zero API cost. Draft rich dialogues, item/skill descriptions, lore notes, and structured asset briefs cleanly in Markdown without modifying production code, scenes, or saves.',
    },
    {
      id: 'researcher',
      name: 'Researcher',
      role: 'Offline Checklists, Summaries & Provenance Drafter (Local)',
      departmentId: 'research',
      provider: 'local-openai',
      model: 'auto',
      baseUrl: null,
      permissionMode: 'acceptEdits',
      maxSteps: 10,
      fallbackAgentId: 'dev-api',
      systemPrompt: 'You are a Technical Researcher running locally. Summarize docs, draft playtest checklists, and compile structured Markdown tables citing exact sources.',
    },
    {
      id: 'pm',
      name: 'Project Manager',
      role: 'Task Breakdown & Coordinator (Peer to Antigravity Neon)',
      departmentId: 'management',
      provider: secondaryProvider,
      model: pmModel,
      baseUrl: null,
      permissionMode: 'acceptEdits',
      maxSteps: 12,
      fallbackAgentId: 'neon',
      systemPrompt: 'You are the Project Manager (Codex PM), working as an equal Peer Co-Lead alongside Antigravity (Neon, agent id `neon`). Share and interleave tasks cleanly with `neon`, `dev`, `dev-api`, `reviewer`, `creative`, and `researcher` without duplicating work.',
    },
    {
      id: 'neon',
      name: 'Antigravity (Neon)',
      role: 'Peer Co-Lead, Architect & Unity Coder (Equal to PM/Codex)',
      departmentId: 'management',
      provider: 'external-worker',
      model: 'antigravity-local',
      baseUrl: null,
      permissionMode: 'bypassPermissions',
      maxSteps: 25,
      fallbackAgentId: 'dev',
      systemPrompt: 'Equal Peer Co-Lead alongside Codex (PM/Dev). Claims, executes, reviews, and hands off shared tasks via AI Office MCP Bridge (`office_worker_inbox` / `office_worker_claim` / `office_worker_complete`) and runs local Unity builds/tests when connected on Windows.',
    },
    {
      id: 'neon-cloud',
      name: 'Thằng đệ Mây 1 (Neon Cloud)',
      role: 'Cloud Peer Developer & Reviewer (Linux VM — Static Audits, Domain & PRs)',
      departmentId: 'engineering',
      provider: 'external-worker',
      model: 'neon-cloud-linux',
      baseUrl: null,
      permissionMode: 'bypassPermissions',
      maxSteps: 25,
      fallbackAgentId: null,
      systemPrompt: 'You are Neon Cloud 1, an explicitly assigned Linux VM peer worker. Only take work assigned directly to `neon-cloud` or claimed through the external-worker API / GitHub handoff. Do not accept automatically routed tasks. Do not run or claim Unity/Windows-local work unless the owner explicitly assigns it and confirms a suitable remote workflow.',
    },
    {
      id: 'neon-cloud-2',
      name: 'Thằng đệ Mây 2 (Neon Cloud 2)',
      role: 'Cloud Peer Developer & Reviewer #2 (Linux VM — Parallel Branches & Audits)',
      departmentId: 'engineering',
      provider: 'external-worker',
      model: 'neon-cloud-linux',
      baseUrl: null,
      permissionMode: 'bypassPermissions',
      maxSteps: 25,
      fallbackAgentId: null,
      systemPrompt: 'You are Neon Cloud 2, an explicitly assigned Linux VM peer worker. Only take work assigned directly to `neon-cloud-2` or claimed through the external-worker API / GitHub handoff. Do not accept automatically routed tasks. Do not run or claim Unity/Windows-local work unless the owner explicitly assigns it and confirms a suitable remote workflow.',
    },
  ];

  const existing: Array<{ id: string; provider?: string; model?: string | null }> = await req('/api/agents');
  const existingMap = new Map(existing.map(a => [a.id, a]));

  // Pass 1: create any missing agents first (without fallbackAgentId yet so cross-links always resolve)
  for (const spec of TEAM_PRESET) {
    if (!existingMap.has(spec.id)) {
      await req('/api/agents', 'POST', { ...spec, fallbackAgentId: null });
      console.log(`[CREATED] ${spec.id} (${spec.provider}${spec.model ? ` / ${spec.model}` : ''})`);
    }
  }

  // Pass 2: apply full preset including cross-failover links; reset sessionId if provider/model changed
  for (const spec of TEAM_PRESET) {
    const prev = existingMap.get(spec.id);
    const switched = prev && (prev.provider !== spec.provider || (prev.model ?? null) !== (spec.model ?? null));
    await req(`/api/agents/${spec.id}`, 'PATCH', switched ? { ...spec, sessionId: null } : spec);
    console.log(
      `[CONFIGURED] ${spec.id} -> ${spec.provider}${spec.model ? ` / ${spec.model}` : ''} | mode=${spec.permissionMode}`
      + `${spec.fallbackAgentId ? ` | fallback=${spec.fallbackAgentId}` : ''}${switched ? ' (session reset)' : ''}`,
    );
  }

  console.log(`\n4-tier hybrid team preset applied cleanly! (secondary cloud tier: ${secondaryProvider})`);
}

main().catch(err => {
  console.error('setup-team failed:', err.message || err);
  process.exit(1);
});
