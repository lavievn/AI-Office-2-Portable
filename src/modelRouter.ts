// Smart Multi-Model & Multi-Provider Task Complexity Router for AI Office 2.0.
// Automatically matches incoming tasks to the most cost- and quota-efficient agent/model tier:
//   - light-local : $0 local models (LM Studio / Ollama) for docs, lore, dialogue, checklists, summaries
//   - review      : lightweight read-only reviewers (plan mode, fast models) for PR/diff audits
//   - standard    : fast/high-volume cloud tiers (Codex Luna, Gemini Flash, Haiku, DeepSeek, API pools)
//   - heavy       : flagship coding tiers (Codex Sol, Claude Sonnet/Opus, Pro, or Peer Co-Lead `neon`)
//
// Zero LLM overhead: deterministic classification + live agent cooldown & queue-depth awareness.
import type { Agent, AgentStatus } from './types.ts';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export type TaskComplexityTier = 'light-local' | 'review' | 'standard' | 'heavy';

export interface TaskClassification {
  tier: TaskComplexityTier;
  reason: string;
  signals: string[];
}

export interface AgentHealthView {
  agent: Agent;
  status: AgentStatus;
  queued: number;
  cooldownUntil: number | null;
}

export interface AgentRouteDecision {
  agentId: string;
  tier: TaskComplexityTier;
  reason: string;
  signals: string[];
  candidatesConsidered: string[];
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return /^(1|true|yes|on)$/i.test(raw.trim());
}

export function isSmartRoutingEnabled(): boolean {
  return envBool('SMART_MODEL_ROUTING', true);
}

export function preferLocalForLightTasks(): boolean {
  if (!envBool('SMART_ROUTER_PREFER_LOCAL', true) || !/^(false|0|no|off)$/i.test(process.env.LOCAL_CODER_EXPERIMENTAL?.trim() || '')) return false;
  try {
    const reportPath = resolve(process.env.LOCAL_CODER_BENCHMARK_REPORT || 'data/local-coder-benchmark.json');
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    return report.localFirstEligible === true
      && typeof report.model?.id === 'string' && report.model.id.length > 0
      && report.structured?.pass === true && report.toolCalling?.pass === true
      && report.patch?.pass === true && report.patch?.testRun === true
      && report.comparison?.available === true
      && report.speed?.tokensPerSecond >= 5 && report.speed?.ttftMs < 10000;
  } catch {
    return false;
  }
}

/**
 * When true (default: ON), standard/heavy tasks prefer non-Codex API Pool / Claude / GPT agents
 * (`pool-*`, `anthropic-agent`, `openai-agent`, `claude-code`) before Codex CLI (`dev`, `dev-api`)
 * so separate Claude/GPT/Pool quotas are utilized first and Codex CLI + Gemini Neon weekly quotas are conserved.
 */
export function preferPoolOverCodex(): boolean {
  return envBool('SMART_ROUTER_PREFER_POOL_OVER_CODEX', true);
}

const EXPLICIT_TIER_RE = /\[(?:tier|route)\s*:\s*(light-local|light|local|review|standard|medium|heavy|pro|flagship)\]/i;
const EXPLICIT_MODEL_FAMILY_RE = /\[(?:model|prefer)\s*:\s*(claude|anthropic|sonnet|opus|haiku|gpt|openai|deepseek)\]/i;

export type PreferredModelFamily = 'claude' | 'gpt' | 'deepseek' | null;

export function extractModelFamilyPreference(title: string, prompt: string): PreferredModelFamily {
  const m = EXPLICIT_MODEL_FAMILY_RE.exec(`${title || ''}\n${prompt || ''}`);
  if (!m) return null;
  const raw = m[1].toLowerCase();
  if (raw === 'claude' || raw === 'anthropic' || raw === 'sonnet' || raw === 'opus' || raw === 'haiku') return 'claude';
  if (raw === 'gpt' || raw === 'openai') return 'gpt';
  if (raw === 'deepseek') return 'deepseek';
  return null;
}

const HEAVY_SIGNALS: Array<{ re: RegExp; label: string }> = [
  { re: /\b(unity|playmode|editmode|il2cpp|windows\s+player|smoke\s+test|compile|build\s+verify)\b/i, label: 'build/runtime-verification' },
  { re: /\b(integration\s+(?:gate|merge|rollup)|merge\s+conflict|rollup\s+candidate|release\s+candidate)\b/i, label: 'integration-merge' },
  { re: /\b(architect(?:ure)?|multi-?module|refactor|migration|transaction|race\s+condition|deadlock|memory\s+leak|crash)\b/i, label: 'complex-architecture-or-debug' },
  { re: /\b(core\s+gameplay|tribulation|inventory\s+system|save\s+system|state\s+machine|orchestrat(?:or|ion))\b/i, label: 'core-system-implementation' },
];

const REVIEW_SIGNALS: Array<{ re: RegExp; label: string }> = [
  { re: /\b(code\s+review|review\s+(?:pr|pull\s+request|diff|branch|commit)|audit\s+(?:pr|diff)|read-?only\s+review|verdict:\s*pass)\b/i, label: 'review-audit' },
  { re: /\b(inspect\s+(?:diff|pr|changes)|verify\s+acceptance\s+criteria)\b/i, label: 'pr-inspection' },
];

const LIGHT_LOCAL_SIGNALS: Array<{ re: RegExp; label: string }> = [
  { re: /\b(lore|dialogue|dialog|story|narrative|flavor\s+text|item\s+description|creative\s+writ)/i, label: 'creative-writing' },
  { re: /\b(readme|changelog|markdown\s+only|docs?\s+only|checklist|summarize|summary|translate|translation|glossary|release\s+notes)\b/i, label: 'docs-or-summary' },
];

const CODE_MUTATION_RE = /\b(implement|fix\s+bug|patch|refactor|write\s+test|unit\s+test|edit\s+src\/|assets\/|\.cs\b|\.ts\b|\.tsx\b|\.py\b|\.ps1\b|pull\s+request|commit|push\s+branch|run\s+tests?)\b/i;

/** Deterministically classify a task into a quota/complexity tier with zero LLM calls. */
export function classifyTaskComplexity(title: string, prompt: string): TaskClassification {
  const combined = `${title || ''}\n${prompt || ''}`;

  const explicit = EXPLICIT_TIER_RE.exec(combined);
  if (explicit) {
    const raw = explicit[1].toLowerCase();
    const mapped: TaskComplexityTier =
      raw === 'light' || raw === 'local' || raw === 'light-local' ? 'light-local'
        : raw === 'review' ? 'review'
          : raw === 'heavy' || raw === 'pro' || raw === 'flagship' ? 'heavy'
            : 'standard';
    return { tier: mapped, reason: `Explicit tag [tier:${raw}]`, signals: [`explicit:${raw}`] };
  }

  const heavyHits = HEAVY_SIGNALS.filter(s => s.re.test(combined)).map(s => s.label);
  const reviewHits = REVIEW_SIGNALS.filter(s => s.re.test(combined)).map(s => s.label);
  const lightHits = LIGHT_LOCAL_SIGNALS.filter(s => s.re.test(combined)).map(s => s.label);
  const hasCodeMutation = CODE_MUTATION_RE.test(combined);

  // Pure read-only reviews go to the lightweight reviewer tier (unless also asking to fix/build)
  if (reviewHits.length > 0 && heavyHits.length === 0 && !/\b(implement|fix\s+and\s+push|create\s+pr|open\s+pr|refactor)\b/i.test(combined)) {
    return {
      tier: 'review',
      reason: `Read-only review/inspection (${reviewHits.join(', ')})`,
      signals: reviewHits,
    };
  }

  // Creative / docs-only / summary tasks with no code mutation go to $0 local tier
  if (lightHits.length > 0 && heavyHits.length === 0 && !hasCodeMutation) {
    return {
      tier: 'light-local',
      reason: `Creative/docs/summary task without code edits (${lightHits.join(', ')})`,
      signals: lightHits,
    };
  }

  // Heavy build/integration/architecture tasks go to flagship tier
  if (heavyHits.length > 0) {
    return {
      tier: 'heavy',
      reason: `High-complexity or build/runtime task (${heavyHits.join(', ')})`,
      signals: heavyHits,
    };
  }

  // Very detailed multi-file technical specs default to heavy
  if (combined.length > 2200 && hasCodeMutation) {
    return {
      tier: 'heavy',
      reason: `Large multi-requirement technical specification (${combined.length} chars)`,
      signals: ['large-spec'],
    };
  }

  return {
    tier: 'standard',
    reason: 'Standard scoped engineering/script/test task -> fast quota-efficient tier',
    signals: hasCodeMutation ? ['scoped-code'] : ['general'],
  };
}

const DEFAULT_LIGHT_MODEL_RE = /(?:flash[-_.]?lite|flash|mini|nano|haiku|luna|deepseek[-_.]?(?:chat|v3)|qwen[-_.]?(?:2\.5|3)|glm-4|kimi|small|8b|9b|14b)/i;
const DEFAULT_HEAVY_MODEL_RE = /(?:opus|sonnet|pro\b|sol\b|gpt-5(?:\.[23456])?(?!-mini|-nano)|gpt-6(?:\.[12])?-sol|gpt-4\.1(?!-mini|-nano)|o3\b|reasoner|r1\b|codex|max\b)/i;
const CLAUDE_FAMILY_RE = /(?:claude|anthropic|sonnet|opus|haiku)/i;
const GPT_FAMILY_RE = /(?:gpt-|o3\b|o4-mini|openai)/i;
const DEEPSEEK_FAMILY_RE = /deepseek/i;

function parseCustomPatterns(envName: string): RegExp[] {
  const raw = (process.env[envName] || '').trim();
  if (!raw) return [];
  return raw
    .split(/[\r\n,;]+/)
    .map(s => s.trim())
    .filter(Boolean)
    .map(s => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
}

/**
 * Reorder candidate models in a multi-model pool according to task complexity tier
 * AND optional `[model:claude]` / `[model:gpt]` / `[model:deepseek]` family preference:
 * - Prioritizes non-Gemini (Claude / GPT / DeepSeek) models with dedicated quota pools first.
 * - light-local / review / standard: prioritize fast/balanced models first, keep flagship as fallback.
 * - heavy: prioritize flagship coding models (Claude Sonnet/Opus, GPT-5.4/4.1) first.
 */
export function orderModelsForTier(
  models: string[],
  tier: TaskComplexityTier,
  preferredFamily: PreferredModelFamily = null,
): string[] {
  if (!isSmartRoutingEnabled() || models.length <= 1) return models;

  const customLight = parseCustomPatterns('SMART_ROUTER_LIGHT_MODELS');
  const customHeavy = parseCustomPatterns('SMART_ROUTER_HEAVY_MODELS');

  const isLight = (m: string) =>
    (customLight.length ? customLight.some(re => re.test(m)) : false) || DEFAULT_LIGHT_MODEL_RE.test(m);
  const isHeavy = (m: string) =>
    (customHeavy.length ? customHeavy.some(re => re.test(m)) : false) || DEFAULT_HEAVY_MODEL_RE.test(m);

  const familyBonus = (m: string): number => {
    if (preferredFamily === 'claude' && CLAUDE_FAMILY_RE.test(m)) return -10;
    if (preferredFamily === 'gpt' && GPT_FAMILY_RE.test(m)) return -10;
    if (preferredFamily === 'deepseek' && DEEPSEEK_FAMILY_RE.test(m)) return -10;
    return 0;
  };

  const rank = (m: string): number => {
    const light = isLight(m);
    const heavy = isHeavy(m);
    let base = 2;
    if (tier === 'heavy') {
      if (heavy && !light) base = 0;
      else if (heavy && light) base = 1;
      else if (!light) base = 2;
      else base = 3;
    } else {
      // light-local / review / standard prefer fast/lightweight models first
      if (light && !heavy) base = 0;
      else if (light && heavy) base = 1;
      else if (!heavy) base = 2;
      else base = 3;
    }
    return base + familyBonus(m);
  };

  return models
    .map((model, idx) => ({ model, idx, r: rank(model) }))
    .sort((a, b) => a.r - b.r || a.idx - b.idx)
    .map(x => x.model);
}

function isLocalProvider(provider: Agent['provider']): boolean {
  return provider === 'local-openai' || provider === 'ollama';
}

function isApiPoolAgent(agent: Agent): boolean {
  return /^pool-\d+$/i.test(agent.id);
}

function isNonCodexCloudAgent(agent: Agent): boolean {
  return (
    isApiPoolAgent(agent)
    || agent.provider === 'openai-agent'
    || agent.provider === 'anthropic-agent'
    || agent.provider === 'claude-code'
  );
}

/**
 * Select the best healthy, quota-efficient agent for a task based on its complexity tier,
 * live cooldown state, and current queue length.
 * When `SMART_ROUTER_PREFER_POOL_OVER_CODEX=1` (default), routes standard & non-Unity code tasks
 * to GPT/Claude API Pool agents (`pool-*`, `anthropic-agent`, `openai-agent`, `claude-code`) first
 * to utilize their separate quotas before consuming Codex CLI (`dev`, `dev-api`) or Gemini Neon.
 */
export function selectBestAgentForTask(
  views: AgentHealthView[],
  title: string,
  prompt: string,
  opts?: { allowExternalPeer?: boolean; fallbackAgentId?: string },
): AgentRouteDecision {
  const preferLocal = preferLocalForLightTasks();
  // Linux cloud peers are opt-in workers. They can still be assigned directly
  // or claim work through the external-worker API, but smart routing must not
  // send them workstation-specific jobs (including Unity/Windows tasks).
  // claude-desktop is an interactive coordinator inbox (only served while the Owner's
  // Desktop session is open), so auto-routed work must never land there either.
  const executable = views.filter(v =>
    v.agent.provider !== 'observer'
    && !/^neon-cloud(?:-\d+)?$/i.test(v.agent.id)
    && !/^claude-desktop$/i.test(v.agent.id)
    && (preferLocal || !['local-coder', 'local-reviewer'].includes(v.agent.id)),
  );
  if (!executable.length) {
    throw new Error('No executable agents configured in AI Office 2.0');
  }

  const cls = classifyTaskComplexity(title, prompt);
  const preferredFamily = extractModelFamilyPreference(title, prompt);
  const now = Date.now();
  const preferPool = preferPoolOverCodex();
  const allowExternalPeer = opts?.allowExternalPeer !== false;

  const combined = `${title}\n${prompt}`;
  const isCreativePrompt = /\b(lore|dialogue|dialog|story|narrative|creative|flavor|character)\b/i.test(combined);
  const requiresLocalWindowsUnity = /\b(Local-IdleGame\.ps1|Unity\s+6000\.5\.0f1|Windows\s+Player\s+build|MainGame\.unity)\b/i.test(combined);
  const isUnityEngineWork = /\b(unity|monobehaviour|scriptableobject|playmode|editmode|il2cpp|windows\s+player|engine\s+build|maingame\.unity)\b/i.test(combined);
  const isHeavyBlocker = /\b(?:critical|severe|heavy)\s+blocker\b|\bblocker.{0,40}\b(?:critical|severe|heavy)\b|\bcritical\s+bug\b/i.test(combined);
  const reserveDev = (cls.tier === 'heavy' && isUnityEngineWork) || isHeavyBlocker;
  const preferLocalCoder = preferLocal && cls.tier !== 'review' && !reserveDev;

  const familyBonus = (a: Agent): number => {
    const sig = `${a.id} ${a.name} ${a.model ?? ''} ${a.role ?? ''}`;
    if (preferredFamily === 'claude') {
      if (CLAUDE_FAMILY_RE.test(sig) || a.provider === 'anthropic-agent' || a.provider === 'claude-code') return -8;
      if (isApiPoolAgent(a)) return -2;
    }
    if (preferredFamily === 'gpt') {
      if (GPT_FAMILY_RE.test(sig)) return -8;
      if (isApiPoolAgent(a)) return -2;
    }
    if (preferredFamily === 'deepseek') {
      if (DEEPSEEK_FAMILY_RE.test(sig)) return -8;
      if (isApiPoolAgent(a)) return -2;
    }
    return 0;
  };

  const tierScore = (v: AgentHealthView): number => {
    const a = v.agent;
    const id = a.id.toLowerCase();
    const isPlan = a.permissionMode === 'plan';
    const isLocal = isLocalProvider(a.provider);
    const isExt = a.provider === 'external-worker';
    const isPool = isApiPoolAgent(a);
    const isAltCloud = isNonCodexCloudAgent(a);

    if ((id === 'local-coder' || id === 'local-reviewer') && !preferLocal) return 1000;
    if (preferLocal && cls.tier === 'review' && id === 'local-reviewer') return -10;
    if (preferLocalCoder && id === 'local-coder') return -10;
    if (id === 'dev') return reserveDev ? -10 : 1000;

    if (cls.tier === 'light-local') {
      if (isPlan) return 80;
      if (preferLocal && isLocal) {
        if (isCreativePrompt && id === 'creative') return 0;
        if (!isCreativePrompt && id === 'researcher') return 0;
        return 5;
      }
      if (isPool || isAltCloud) return 12 + familyBonus(a);
      if (id === 'dev-api') return 18;
      if (id === 'pm') return 22;
      if (id === 'dev') return 40;
      if (isExt) return allowExternalPeer ? 70 : 95;
      return 35;
    }

    if (cls.tier === 'review') {
      if (id === 'reviewer' || isPlan) return 0;
      if (isPool || isAltCloud) return 12 + familyBonus(a);
      if (id === 'dev-api') return 18;
      if (id === 'pm') return 30;
      if (id === 'dev') return 45;
      if (isExt) return allowExternalPeer ? 60 : 95;
      return 50;
    }

    if (cls.tier === 'standard') {
      if (isPlan) return 90;
      // Prefer configured local code capacity before cloud quota for routine non-Unity work.
      if (preferPool && (isPool || isAltCloud)) return 0 + familyBonus(a);
      if (id === 'dev-api') return (preferPool ? 10 : 0) + familyBonus(a);
      if (isPool || isAltCloud) return 10 + familyBonus(a);
      if (id === 'relay-api') return 18;
      if (id === 'dev') return 26;
      if (id === 'pm') return 35;
      if (isExt) return allowExternalPeer ? 50 : 95;
      if (isLocal) return 65;
      return 40;
    }

    // Heavy Unity/engine work and severe blockers are reserved for Codex Sol.
    if (isPlan) return 95;
    if (!requiresLocalWindowsUnity && (preferPool || preferredFamily) && (isPool || isAltCloud)) {
      return 0 + familyBonus(a);
    }
    if (id === 'dev') return 0;
    if (isPool || isAltCloud) return 8 + familyBonus(a);
    if (isExt && allowExternalPeer) return 14;
    if (id === 'dev-api') return 20;
    if (id === 'relay-api') return 32;
    if (id === 'pm') return 55;
    if (isLocal) return 85;
    return 45;
  };

  const healthy = executable.filter(v => !(v.cooldownUntil && v.cooldownUntil > now));
  const pool = healthy.length ? healthy : executable;

  // Sort by: tier preference first, then load-balance across available pools/agents
  const ranked = [...pool].sort((a, b) => {
    const scoreDiff = tierScore(a) - tierScore(b);
    if (Math.abs(scoreDiff) >= 8) return scoreDiff;
    const loadA = a.queued + (a.status === 'working' ? 1 : 0);
    const loadB = b.queued + (b.status === 'working' ? 1 : 0);
    if (loadA !== loadB) return loadA - loadB;
    if (scoreDiff !== 0) return scoreDiff;
    const cdA = a.cooldownUntil ?? 0;
    const cdB = b.cooldownUntil ?? 0;
    return cdA - cdB;
  });

  const winner = ranked[0] ?? executable.find(v => v.agent.id === opts?.fallbackAgentId) ?? executable[0];
  const cooledNote = !healthy.length ? ' (all agents in cooldown; picked earliest recovery)' : '';
  return {
    agentId: winner.agent.id,
    tier: cls.tier,
    reason: `${cls.reason}${preferredFamily ? ` [prefer:${preferredFamily}]` : ''}${cooledNote}`,
    signals: cls.signals,
    candidatesConsidered: ranked.slice(0, 4).map(v => `${v.agent.id}(${v.agent.provider}${v.agent.model ? `/${v.agent.model}` : ''})`),
  };
}
