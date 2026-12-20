/**
 * Petrichor — Quota Guardian (LLM-Independent, Restart-Safe Quota & Failover Manager)
 *
 * Design principles (Task 039772d5):
 * 1. Zero LLM calls to check quota. Only reads legitimate local telemetry (e.g., Codex rollout
 *    `token_count.rate_limits`), HTTP rate-limit headers, reactive 429/402 signals, or explicit
 *    verified observations. Never fabricates remaining % from local token sums.
 * 2. Shared Account / Quota Pool grouping (e.g., `claude-desktop` + `claude-cli` share
 *    `claude-default`; `codex-0/1/2` share `codex-default`) so failover never bounces inside
 *    an already depleted pool.
 * 3. Configurable thresholds: >30% NORMAL, >20-30% CAUTION, >10-20% CONSERVE, <=10% HOLD
 *    (any applicable window: 5h, weekly, or model-specific), 0%/429/402 HARD_LIMIT.
 *    UNKNOWN and STALE are surfaced explicitly and NEVER treated as 100%.
 * 4. Hysteresis & Verified Recovery: after `resetAt`, a held pool transitions to
 *    `AWAITING_VERIFICATION` and only resumes once quota is verified >20% (or explicitly
 *    verified post-reset) — never blindly based on wall clock alone.
 * 5. Safe Checkpointing, Active Write/Build Protection, Worktree Lease & Unity-Owner Guard.
 * 6. Restart-safe persisted JSON state (`data/quota-guardian.json`) with atomic tmp+rename.
 */

import { execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { Agent, Provider, TaskRecord } from './types.ts';

const execFileAsync = promisify(execFile);

export type QuotaState =
  | 'NORMAL'
  | 'CAUTION'
  | 'CONSERVE'
  | 'HOLD'
  | 'HARD_LIMIT'
  | 'AWAITING_VERIFICATION'
  | 'UNKNOWN'
  | 'STALE'
  | 'UNLIMITED'
  | 'UNMANAGED';

export type QuotaConfidence = 'verified-telemetry' | 'observed' | 'reactive' | 'local-unlimited' | 'unknown';

export interface QuotaWindowSnapshot {
  windowId: '5h' | 'weekly' | 'daily' | 'model' | string;
  windowMinutes: number | null;
  remainingPct: number | null; // 0..100, null when unknown
  usedPct: number | null;      // 0..100, null when unknown
  resetAt: number | null;      // epoch ms
  modelFilter?: string | null;
}

export interface ManualOverrideRecord {
  poolId: string;
  actor: string;
  reason: string;
  createdAt: number;
  expiresAt: number;
  active: boolean;
}

export interface QuotaAuditEntry {
  ts: number;
  poolId: string;
  action: 'state-change' | 'hold' | 'hard-limit' | 'failover' | 'wait-quota' | 'override' | 'override-denied' | 'verify-resume' | 'checkpoint' | 'poll-error';
  actor: string;
  detail: string;
  fromState?: QuotaState;
  toState?: QuotaState;
  taskId?: string | null;
}

export interface TaskCheckpointRecord {
  taskId: string;
  originalAgentId: string;
  fromAgentId: string;
  toAgentId: string | null;
  poolId: string;
  createdAt: number;
  branch: string | null;
  sha: string | null;
  diffSummary: string | null;
  testsStatus: string | null;
  nextAction: string;
  unityOwnerRequired: boolean;
  worktreePath: string | null;
}

export interface WorktreeLease {
  worktreePath: string;
  taskId: string;
  agentId: string;
  acquiredAt: number;
  expiresAt: number;
}

export interface QuotaPoolRecord {
  poolId: string;
  label: string;
  providerFamily: 'claude' | 'codex' | 'antigravity' | 'local' | 'relay' | 'other';
  agentIds: string[];
  codexHome?: string | null;
  wslDistro?: string | null;
  wslHome?: string | null;
  accountTier?: string | null;
  accountEmail?: string | null;
  state: QuotaState;
  confidence: QuotaConfidence;
  source: string;
  observedAt: number | null;
  resetAt: number | null;
  windows: QuotaWindowSnapshot[];
  holdReason: string | null;
  proactiveHoldUntil: number | null; // optional explicit rest window (e.g. Claude resting until 15:30)
  hardLimited: boolean;
  consecutivePollErrors: number;
  backoffUntil: number | null;
  verificationAttempts: number;
  lastVerifiedAfterResetAt: number | null;
  override: ManualOverrideRecord | null;
  /**
   * Claude pools have no pollable numeric endpoint. After a reset the first REAL queued task
   * (never a probe) is allowed through as the verification run; its success verifies recovery.
   */
  verificationRun?: { taskId: string; agentId: string; startedAt: number; until: number } | null;
}

export interface QuotaGuardianConfig {
  dryRun: boolean;
  pollIntervalMs: number;          // default 5 min (300_000)
  staleAfterMs: number;            // default 30 min (1_800_000)
  cautionThresholdPct: number;     // <= 30% -> CAUTION
  conserveThresholdPct: number;    // <= 20% -> CONSERVE
  holdThresholdPct: number;        // <= 10% -> HOLD (Owner mandatory default)
  resumeThresholdPct: number;      // > 20% -> hysteresis resume
  maxVerificationRetries: number;  // bounded retries after reset
  maxAuditEntries: number;
  codexSessionsDir?: string;
  enableCliPolling?: boolean;      // default true; set false in pure offline unit tests
  pollConcurrency?: number;        // default 2; max concurrent async CLI/WSL quota probes
  agyBin?: string;
  codexBin?: string;
  /** Snapshot written by scripts/claude-statusline-quota.mjs from Claude Code's documented statusline JSON. */
  claudeStatuslineFile?: string;
  manualProbeCooldownMs?: number;   // Claude manual probe: min gap between Owner clicks (default 10 min)
  manualProbeDailyCap?: number;     // Claude manual probe: max per UTC day (default 4)
  /** Pool IDs whose quota management / gating is explicitly disabled (state = UNMANAGED, never blocks dispatch). */
  disabledPools?: string[];
}

export interface QuotaGuardianPersistedState {
  version: number;
  updatedAt: number;
  config: QuotaGuardianConfig;
  pools: Record<string, QuotaPoolRecord>;
  checkpoints: Record<string, TaskCheckpointRecord>;
  leases: Record<string, WorktreeLease>;
  auditLog: QuotaAuditEntry[];
  /** Owner-click Claude probe bookkeeping (cooldown + daily cap). */
  manualProbes?: Record<string, { lastAt: number; day: number | string; count: number }>;
}

export interface DispatchDecision {
  allowed: boolean;
  dryRunBypassed?: boolean;
  poolId: string;
  state: QuotaState;
  reason: string;
  shouldFailover: boolean;
  waitUntil: number | null;
}

export interface ObserveQuotaInput {
  poolId: string;
  source: string;
  confidence?: QuotaConfidence;
  observedAt?: number;
  windows?: QuotaWindowSnapshot[];
  holdReason?: string | null;
  proactiveHoldUntil?: number | null;
  hardLimited?: boolean;
  resetAt?: number | null;
  accountEmail?: string | null;
  actor?: string;
  verifiedRecovery?: boolean;
}

const FALLBACK_CLAUDE_RESET_MS = 60 * 60_000;
const VERIFICATION_RUN_TTL_MS = 45 * 60_000;

export const DEFAULT_QUOTA_GUARDIAN_CONFIG: QuotaGuardianConfig = {
  dryRun: false,
  pollIntervalMs: 5 * 60_000,
  staleAfterMs: 30 * 60_000,
  cautionThresholdPct: 30,
  conserveThresholdPct: 20,
  holdThresholdPct: 10,
  resumeThresholdPct: 20,
  maxVerificationRetries: 12,
  maxAuditEntries: 300,
  pollConcurrency: 2,
  disabledPools: [],
};

const CLAUDE_WINDOW_MAP: Record<string, { windowId: string; windowMinutes: number | null; modelFilter?: string | null }> = {
  five_hour: { windowId: '5h', windowMinutes: 300 },
  seven_day: { windowId: 'weekly', windowMinutes: 10_080 },
  seven_day_opus: { windowId: 'weekly-opus', windowMinutes: 10_080, modelFilter: 'opus' },
  seven_day_sonnet: { windowId: 'weekly-sonnet', windowMinutes: 10_080, modelFilter: 'sonnet' },
};

function epochToMs(v: unknown): number | null {
  if (typeof v === 'string' && v.trim()) { const t = Date.parse(v); if (Number.isFinite(t)) return t; const n = Number(v); if (Number.isFinite(n)) v = n; else return null; }
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return null;
  return v < 1e12 ? Math.round(v * 1000) : Math.round(v);
}

/**
 * Parse the snapshot written from Claude Code's documented statusline stdin JSON
 * (`rate_limits.five_hour|seven_day.used_percentage` 0..100, `resets_at` epoch seconds).
 * Returns null when the snapshot has no plan windows (API-key sessions, or before the first API response).
 */
export function parseClaudeStatuslineSnapshot(raw: string, nowMs = Date.now()): TelemetrySnapshot | null {
  let j: any;
  try { j = JSON.parse(raw); } catch { return null; }
  const rl = j?.rate_limits;
  if (!rl || typeof rl !== 'object') return null;
  const observedAt = epochToMs(j.observedAt) ?? nowMs;
  const windows: QuotaWindowSnapshot[] = [];
  for (const [key, map] of Object.entries(CLAUDE_WINDOW_MAP)) {
    const w = rl[key];
    if (!w || typeof w.used_percentage !== 'number' || !Number.isFinite(w.used_percentage)) continue;
    const resetAt = epochToMs(w.resets_at);
    if (resetAt !== null && resetAt <= observedAt) continue; // window already rolled over
    const used = Math.max(0, Math.min(100, w.used_percentage));
    windows.push({ windowId: map.windowId, windowMinutes: map.windowMinutes, usedPct: used, remainingPct: 100 - used, resetAt, modelFilter: map.modelFilter ?? null });
  }
  if (!windows.length) return null;
  const resets = windows.filter(w => w.remainingPct !== null && w.remainingPct <= 0).map(w => w.resetAt).filter((r): r is number => r !== null);
  return { source: 'claude-statusline', observedAt, windows, resetAt: resets.length ? Math.max(...resets) : null };
}

export function readClaudeStatuslineSnapshot(file: string, nowMs = Date.now()): TelemetrySnapshot | null {
  if (!existsSync(file)) return null;
  return parseClaudeStatuslineSnapshot(readFileSync(file, 'utf8'), nowMs);
}

/** Normalised view of the Claude Agent SDK `rate_limit_event` (SDKRateLimitInfo). */
export function parseClaudeRateLimitInfo(info: any, nowMs = Date.now()): { status: 'allowed' | 'allowed_warning' | 'rejected'; resetAt: number | null; window: QuotaWindowSnapshot | null } | null {
  if (!info || typeof info !== 'object') return null;
  const status = info.status;
  if (status !== 'allowed' && status !== 'allowed_warning' && status !== 'rejected') return null;
  const resetAt = epochToMs(info.resetsAt);
  const map = CLAUDE_WINDOW_MAP[String(info.rateLimitType ?? '')];
  let window: QuotaWindowSnapshot | null = null;
  if (map) {
    let used: number | null = null;
    if (typeof info.utilization === 'number' && Number.isFinite(info.utilization)) {
      // SDK reports utilization as a 0..1 fraction (response-header form); accept 0..100 defensively.
      const u: number = info.utilization <= 1 ? info.utilization * 100 : info.utilization;
      used = Math.max(0, Math.min(100, u));
    }
    if (status === 'rejected') used = 100;
    if (used !== null) window = { windowId: map.windowId, windowMinutes: map.windowMinutes, usedPct: used, remainingPct: 100 - used, resetAt, modelFilter: map.modelFilter ?? null };
  }
  void nowMs;
  return { status, resetAt, window };
}

/** Resolve per-agent isolated CODEX_HOME (matches src/adapters/codex.ts). */
export function resolveCodexHomeForAgent(agentId?: string): string | undefined {
  if (!agentId) return undefined;
  const customRoot = (process.env.CODEX_HOMES_DIR ?? join(homedir(), '.petrichor', 'codex-homes')).trim();
  const candidates = [
    customRoot ? join(customRoot, agentId) : '',
    join(homedir(), `.codex-${agentId}`),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return undefined;
}

/** Resolve optional WSL2 distro + custom HOME for a Neon/Antigravity agent on Windows. */
export function resolveWslTargetForNeonAgent(agentId?: string): { distro: string; home: string | null } | null {
  if (!agentId) return null;
  const id = agentId.toLowerCase();
  if (id === 'neon') return null; // local Windows Ultra agy.exe
  const defaults: Record<string, { distro: string; home: string | null }> = {
    'neon-2': { distro: 'neon-2', home: null },
    'neon-3': { distro: 'neon-3', home: null },
    'neon-4': { distro: 'neon-3', home: '/home/admin1/.neon4-home' },
    'neon-cloud': { distro: 'neon-4', home: null },
    'neon-cloud-2': { distro: 'neon-4', home: null },
    'agy-local': { distro: 'neon-3', home: '/home/admin1/.neon4-home' },
    'agy-24': { distro: 'neon-4', home: null },
    'agy-3': { distro: 'neon-2', home: null },
    'agy-u': { distro: 'neon-3', home: null },
  };
  return defaults[id] ?? null;
}

/** Resolve which quota pool an agent belongs to (grouping only genuinely same-account agents). */
export function resolvePoolForAgent(agent: Pick<Agent, 'id' | 'provider' | 'model' | 'baseUrl'>): {
  poolId: string;
  label: string;
  providerFamily: QuotaPoolRecord['providerFamily'];
  codexHome?: string | null;
  wslDistro?: string | null;
  wslHome?: string | null;
  accountTier?: string | null;
} {
  const id = (agent.id || '').toLowerCase();
  const provider: Provider = agent.provider;
  const model = (agent.model || '').toLowerCase();
  const baseUrl = (agent.baseUrl || '').trim();

  if (provider === 'local-openai' || id === 'assistant' || id === 'local-coder') {
    return { poolId: 'local-lmstudio', label: 'Local LM Studio (Unlimited)', providerFamily: 'local', accountTier: 'local' };
  }
  if (baseUrl) {
    try {
      const host = new URL(baseUrl).host.toLowerCase();
      return { poolId: `relay:${host}`, label: `API Relay (${host})`, providerFamily: 'relay' };
    } catch {
      return { poolId: `relay:${id}`, label: `API Relay (${id})`, providerFamily: 'relay' };
    }
  }
  if (provider === 'claude-code' || provider === 'anthropic-agent' || id.startsWith('claude') || model.includes('claude')) {
    return { poolId: 'claude-default', label: 'Claude Shared Account (Desktop + CLI)', providerFamily: 'claude' };
  }
  if (provider === 'codex' || id.startsWith('codex') || model.includes('gpt-')) {
    const isolatedHome = resolveCodexHomeForAgent(agent.id);
    if (isolatedHome) {
      return {
        poolId: `codex:${agent.id}`,
        label: `Codex Account (${agent.id})`,
        providerFamily: 'codex',
        codexHome: isolatedHome,
      };
    }
    return { poolId: 'codex-default', label: 'Codex Default Account (~/.codex)', providerFamily: 'codex', codexHome: null };
  }
  if (provider === 'gemini' || id.startsWith('neon') || id.startsWith('agy-') || model.includes('gemini')) {
    const isUltraTier = id === 'neon' || id === 'agy-u';
    const wslTarget = resolveWslTargetForNeonAgent(agent.id);
    return {
      poolId: `antigravity:${agent.id}`,
      label: isUltraTier ? `Antigravity (${agent.id} · Ultra)` : `Antigravity (${agent.id} · Pro)`,
      providerFamily: 'antigravity',
      wslDistro: wslTarget?.distro ?? null,
      wslHome: wslTarget?.home ?? null,
      accountTier: isUltraTier ? 'ultra' : 'pro',
    };
  }
  return { poolId: `provider:${provider}`, label: `Provider (${provider})`, providerFamily: 'other' };
}

/** Detect if a task explicitly requires Unity Owner authority (must not be arbitrarily failed over). */
export function taskRequiresUnityOwner(task: Pick<TaskRecord, 'title' | 'prompt'>): boolean {
  const text = `${task.title ?? ''}\n${task.prompt ?? ''}`;
  return /\b(unity\.exe|single[- ]unity[- ]owner|unity\s+gate|windows\s+player\s+build|editmode|playmode)\b/i.test(text)
    && !/\b(no\s+unity\.exe|never\s+launch\s+unity|do\s+not\s+run\s+unity)\b/i.test(text);
}

/**
 * Legitimate, zero-LLM Codex local telemetry reader.
 * Reads the newest `token_count` event containing `rate_limits` from `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`.
 * Returns null if no valid rollout file or `rate_limits` block exists.
 */
export function readCodexLocalTelemetry(sessionsRoot?: string): TelemetrySnapshot | null {
  const root = sessionsRoot || join(homedir(), '.codex', 'sessions');
  if (!existsSync(root)) return null;

  // Walk newest date directories first (YYYY/MM/DD) to stay O(1) lightweight
  const candidates: Array<{ path: string; mtimeMs: number }> = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4) return;
    let entries: string[];
    try { entries = readdirSync(dir); } catch { return; }
    entries.sort().reverse();
    for (const name of entries) {
      const full = join(dir, name);
      let st;
      try { st = statSync(full); } catch { continue; }
      if (st.isDirectory()) {
        walk(full, depth + 1);
        if (candidates.length >= 6) return;
      } else if (name.endsWith('.jsonl')) {
        candidates.push({ path: full, mtimeMs: st.mtimeMs });
        if (candidates.length >= 6) return;
      }
    }
  };
  walk(root, 0);
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const file of candidates) {
    let raw: string;
    try { raw = readFileSync(file.path, 'utf8'); } catch { continue; }
    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line || !line.includes('"rate_limits"')) continue;
      try {
        const parsed = JSON.parse(line);
        const rl = parsed?.payload?.rate_limits;
        if (!rl || typeof rl !== 'object') continue;
        const tsMs = typeof parsed.timestamp === 'string' ? Date.parse(parsed.timestamp) : file.mtimeMs;
        const observedAt = Number.isFinite(tsMs) ? tsMs : file.mtimeMs;
        const windows: QuotaWindowSnapshot[] = [];
        let earliestReset: number | null = null;

        const addWin = (w: any, fallbackId: string) => {
          if (!w || typeof w !== 'object') return;
          const used = typeof w.used_percent === 'number' && Number.isFinite(w.used_percent) ? w.used_percent : null;
          const rem = used !== null ? Math.max(0, Math.min(100, Number((100 - used).toFixed(2)))) : null;
          const mins = typeof w.window_minutes === 'number' && Number.isFinite(w.window_minutes) ? w.window_minutes : null;
          const resetMs = typeof w.resets_at === 'number' && Number.isFinite(w.resets_at)
            ? (w.resets_at < 1e12 ? w.resets_at * 1000 : w.resets_at)
            : null;
          const wid = mins === 300 ? '5h' : mins === 10080 ? 'weekly' : fallbackId;
          windows.push({ windowId: wid, windowMinutes: mins, remainingPct: rem, usedPct: used, resetAt: resetMs });
          if (resetMs !== null && (earliestReset === null || resetMs < earliestReset)) earliestReset = resetMs;
        };

        addWin(rl.primary, '5h');
        addWin(rl.secondary, 'weekly');
        if (windows.length > 0) {
          const codexHomeDir = sessionsRoot ? resolve(sessionsRoot, '..') : null;
          return {
            observedAt,
            windows,
            resetAt: earliestReset,
            source: `codex-local-rollout:${file.path.split(/[\\/]/).pop()}`,
            accountEmail: readCodexAccountEmail(codexHomeDir),
          };
        }
      } catch {
        // skip malformed line
      }
    }
  }
  return null;
}

export interface TelemetrySnapshot {
  observedAt: number;
  windows: QuotaWindowSnapshot[];
  resetAt: number | null;
  source: string;
  accountEmail?: string | null;
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

/** Read active Codex account email from `<codexHome>/auth.json` JWT at check time (zero secrets stored). */
export function readCodexAccountEmail(codexHome?: string | null): string | null {
  try {
    const home = codexHome || join(homedir(), '.codex');
    const authPath = join(home, 'auth.json');
    if (!existsSync(authPath)) return null;
    const data = JSON.parse(readFileSync(authPath, 'utf8'));
    const tok = String(data?.tokens?.id_token || data?.tokens?.access_token || '');
    const parts = tok.split('.');
    if (parts.length < 2) return null;
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const email = typeof payload?.email === 'string' ? payload.email.trim() : '';
    return EMAIL_RE.test(email) ? email : null;
  } catch {
    return null;
  }
}

/** Read active local Windows Antigravity CLI account email at check time from cli.log / oauth token. */
export function readAgyLocalAccountEmail(): string | null {
  try {
    const cliDir = join(homedir(), '.gemini', 'antigravity-cli');
    const logPath = join(cliDir, 'cli.log');
    if (existsSync(logPath)) {
      const text = readFileSync(logPath, 'utf8');
      const matches = [...text.matchAll(/(?:authenticated successfully as |email=)([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g)];
      if (matches.length > 0) return matches[matches.length - 1][1];
    }
    for (const name of ['antigravity-oauth-token-unified', 'antigravity-oauth-token']) {
      const p = join(cliDir, name);
      if (!existsSync(p)) continue;
      const m = readFileSync(p, 'utf8').match(EMAIL_RE);
      if (m) return m[0];
    }
  } catch {
    // ignore
  }
  return null;
}

function buildWslAgyUsageCmd(customHome?: string | null): string {
  const homePrefix = customHome ? `export HOME="${customHome}"; ` : '';
  const py =
    `import os,re;` +
    `d=os.path.expanduser('~/.gemini/antigravity-cli');` +
    `r=re.compile(r'[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}');` +
    `em='';` +
    `[em:=m[-1] for fn in ('cli.log','antigravity-oauth-token-unified','antigravity-oauth-token') if not em and os.path.isfile(os.path.join(d,fn)) and (m:=r.findall(open(os.path.join(d,fn),'rb').read().decode('utf-8','ignore')))];` +
    `print('\\n__AGY_EMAIL__:'+em)`;
  return `${homePrefix}export PATH="$HOME/.local/bin:$HOME/.agy/bin:/usr/local/bin:$PATH"; agy usage --json; python3 -c "${py}" 2>/dev/null`;
}

function extractWslAgyEmail(stdout: string): { jsonText: string; accountEmail: string | null } {
  const marker = '__AGY_EMAIL__:';
  const idx = stdout.lastIndexOf(marker);
  if (idx < 0) return { jsonText: stdout, accountEmail: null };
  const rawEmail = stdout.slice(idx + marker.length).trim().split(/\r?\n/)[0]?.trim() ?? '';
  return {
    jsonText: stdout.slice(0, idx),
    accountEmail: EMAIL_RE.test(rawEmail) ? rawEmail : null,
  };
}

/** Parse JSON output of official `agy usage --json` (zero LLM calls). */
export function parseAgyUsageJson(raw: string, nowMs = Date.now()): TelemetrySnapshot | null {
  try {
    const trimmed = raw.trim();
    const jsonStart = trimmed.indexOf('{');
    if (jsonStart < 0) return null;
    const parsed = JSON.parse(trimmed.slice(jsonStart));
    const groups = parsed?.command?.data?.groups;
    if (!Array.isArray(groups)) return null;
    const windows: QuotaWindowSnapshot[] = [];
    let earliestReset: number | null = null;
    for (const group of groups) {
      const buckets = Array.isArray(group?.buckets) ? group.buckets : [];
      for (const b of buckets) {
        const frac = typeof b?.remaining_fraction === 'number' && Number.isFinite(b.remaining_fraction)
          ? b.remaining_fraction
          : null;
        if (frac === null) continue;
        const rem = Math.max(0, Math.min(100, Number((frac * 100).toFixed(2))));
        const used = Math.max(0, Math.min(100, Number((100 - rem).toFixed(2))));
        const rawWin = String(b?.window ?? b?.id ?? 'unknown').toLowerCase();
        const bucketId = String(b?.id ?? '').toLowerCase();
        const isThirdParty = bucketId.startsWith('3p-');
        const baseWin = rawWin.includes('5h') ? '5h' : rawWin.includes('week') ? 'weekly' : rawWin;
        const windowId = isThirdParty ? `3p-${baseWin}` : baseWin;
        const windowMinutes = baseWin === '5h' ? 300 : baseWin === 'weekly' ? 10080 : null;
        const parsedReset = typeof b?.reset_time === 'string' ? Date.parse(b.reset_time) : NaN;
        const resetMs = Number.isFinite(parsedReset) && parsedReset > 0 ? parsedReset : null;
        windows.push({ windowId, windowMinutes, remainingPct: rem, usedPct: used, resetAt: resetMs });
        if (resetMs !== null && (earliestReset === null || resetMs < earliestReset)) earliestReset = resetMs;
      }
    }
    if (windows.length === 0) return null;
    return { observedAt: nowMs, windows, resetAt: earliestReset, source: 'agy-cli:usage' };
  } catch {
    return null;
  }
}

/** Query live Antigravity quota via official `agy usage --json` (zero LLM calls). */
export function readAgyCliUsage(agyBin?: string, nowMs = Date.now()): TelemetrySnapshot | null {
  const candidates: string[] = [];
  if (agyBin) candidates.push(agyBin);
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const winAgy = join(localAppData, 'agy', 'bin', 'agy.exe');
    if (existsSync(winAgy)) candidates.push(winAgy);
  }
  candidates.push('agy');

  for (const bin of candidates) {
    try {
      const stdout = execFileSync(bin, ['usage', '--json'], {
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const snap = parseAgyUsageJson(stdout, nowMs);
      if (snap) return { ...snap, accountEmail: readAgyLocalAccountEmail() };
    } catch {
      // try next candidate
    }
  }
  return null;
}

/** Query live Antigravity quota inside a per-agent WSL2 distro via `agy usage --json` (zero LLM calls). */
export function readAgyWslUsage(wslDistro: string, nowMs = Date.now(), customHome?: string | null): TelemetrySnapshot | null {
  if (process.platform !== 'win32' || !wslDistro) return null;
  try {
    const cmd = buildWslAgyUsageCmd(customHome);
    const stdout = execFileSync(
      'wsl',
      ['-d', wslDistro, '--', 'bash', '-lc', cmd],
      {
        encoding: 'utf8',
        timeout: 35000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      },
    );
    const { jsonText, accountEmail } = extractWslAgyEmail(stdout);
    const snap = parseAgyUsageJson(jsonText, nowMs);
    if (!snap) return null;
    const tag = customHome ? `${wslDistro}:${customHome.split('/').pop()}` : wslDistro;
    return { ...snap, source: `agy-wsl:${tag}:usage`, accountEmail };
  } catch {
    return null;
  }
}
export function parseCodexAppServerRateLimitsOutput(stdout: string, nowMs = Date.now()): TelemetrySnapshot | null {
  const lines = stdout.split(/\r?\n/);
  for (const line of lines) {
    if (!line || !line.includes('"rateLimits"')) continue;
    try {
      const msg = JSON.parse(line);
      const rl = msg?.result?.rateLimits ?? msg?.result?.rateLimitsByLimitId?.codex;
      if (!rl || typeof rl !== 'object') continue;
      const windows: QuotaWindowSnapshot[] = [];
      let earliestReset: number | null = null;
      const addWin = (w: any, fallbackId: string) => {
        if (!w || typeof w !== 'object') return;
        const used = typeof w.usedPercent === 'number' && Number.isFinite(w.usedPercent)
          ? w.usedPercent
          : (typeof w.used_percent === 'number' && Number.isFinite(w.used_percent) ? w.used_percent : null);
        if (used === null) return;
        const rem = Math.max(0, Math.min(100, Number((100 - used).toFixed(2))));
        const mins = typeof w.windowDurationMins === 'number' ? w.windowDurationMins
          : (typeof w.window_minutes === 'number' ? w.window_minutes : null);
        const rawReset = typeof w.resetsAt === 'number' ? w.resetsAt
          : (typeof w.resets_at === 'number' ? w.resets_at : null);
        const resetMs = rawReset !== null && Number.isFinite(rawReset)
          ? (rawReset < 1e12 ? rawReset * 1000 : rawReset)
          : null;
        const wid = mins === 300 ? '5h' : mins === 10080 ? 'weekly' : fallbackId;
        windows.push({ windowId: wid, windowMinutes: mins, remainingPct: rem, usedPct: used, resetAt: resetMs });
        if (resetMs !== null && (earliestReset === null || resetMs < earliestReset)) earliestReset = resetMs;
      };
      addWin(rl.primary, '5h');
      addWin(rl.secondary, 'weekly');
      if (windows.length > 0) {
        return { observedAt: nowMs, windows, resetAt: earliestReset, source: 'codex-app-server:account/rateLimits/read' };
      }
    } catch {
      // skip non-JSON line
    }
  }
  return null;
}

/** Query live Codex quota via official `codex app-server` JSON-RPC `account/rateLimits/read` (zero LLM calls). */
export function readCodexAppServerRateLimits(codexBin?: string, nowMs = Date.now(), codexHome?: string | null): TelemetrySnapshot | null {
  const bin = codexBin ?? 'codex';
  // Keep stdin open until JSON-RPC response id=2 arrives; `codex app-server` exits on EOF before async RPC completes.
  const helper = [
    'const { spawn } = require("node:child_process");',
    'const cmd = process.platform === "win32" ? `${process.env.CODEX_BIN} app-server` : process.env.CODEX_BIN;',
    'const args = process.platform === "win32" ? [] : ["app-server"];',
    'const p = spawn(cmd, args, { shell: process.platform === "win32", windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });',
    'let buf = "";',
    'const timer = setTimeout(() => { try { p.kill(); } catch {} process.exit(1); }, 7000);',
    'p.stdout.on("data", (chunk) => {',
    '  buf += chunk.toString("utf8");',
    '  const lines = buf.split(/\\r?\\n/);',
    '  buf = lines.pop() ?? "";',
    '  for (const line of lines) {',
    '    if (line.includes("\\"id\\":2") || line.includes("\\"id\\": 2")) {',
    '      process.stdout.write(line + "\\n");',
    '      clearTimeout(timer);',
    '      try { p.kill(); } catch {}',
    '      process.exit(0);',
    '    }',
    '  }',
    '});',
    'p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { clientInfo: { name: "petrichor-quota-guardian", version: "1.0" } } }) + "\\n");',
    'p.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "account/rateLimits/read", params: {} }) + "\\n");',
  ].join('\n');
  try {
    const childEnv: NodeJS.ProcessEnv = { ...process.env, CODEX_BIN: bin };
    if (codexHome) childEnv.CODEX_HOME = codexHome;
    const res = execFileSync(process.execPath, ['-e', helper], {
      encoding: 'utf8',
      timeout: 8500,
      windowsHide: true,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const parsed = parseCodexAppServerRateLimitsOutput(res, nowMs);
    return parsed ? { ...parsed, accountEmail: readCodexAccountEmail(codexHome) } : null;
  } catch {
    return null;
  }
}

/** Query live Antigravity quota asynchronously via `agy usage --json` (zero LLM calls, non-blocking). */
export async function readAgyCliUsageAsync(agyBin?: string, nowMs = Date.now()): Promise<TelemetrySnapshot | null> {
  const candidates: string[] = [];
  if (agyBin) candidates.push(agyBin);
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const winAgy = join(localAppData, 'agy', 'bin', 'agy.exe');
    if (existsSync(winAgy)) candidates.push(winAgy);
  }
  candidates.push('agy');

  for (const bin of candidates) {
    try {
      const { stdout } = await execFileAsync(bin, ['usage', '--json'], {
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      });
      const snap = parseAgyUsageJson(stdout, nowMs);
      if (snap) return { ...snap, accountEmail: readAgyLocalAccountEmail() };
    } catch {
      // try next candidate
    }
  }
  return null;
}

/** Query live Antigravity quota asynchronously inside a per-agent WSL2 distro via `agy usage --json` (zero LLM calls). */
export async function readAgyWslUsageAsync(
  wslDistro: string,
  nowMs = Date.now(),
  customHome?: string | null,
): Promise<TelemetrySnapshot | null> {
  if (process.platform !== 'win32' || !wslDistro) return null;
  try {
    const cmd = buildWslAgyUsageCmd(customHome);
    const { stdout } = await execFileAsync(
      'wsl',
      ['-d', wslDistro, '--', 'bash', '-lc', cmd],
      {
        encoding: 'utf8',
        timeout: 35_000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      },
    );
    const { jsonText, accountEmail } = extractWslAgyEmail(stdout);
    const snap = parseAgyUsageJson(jsonText, nowMs);
    if (!snap) return null;
    const tag = customHome ? `${wslDistro}:${customHome.split('/').pop()}` : wslDistro;
    return { ...snap, source: `agy-wsl:${tag}:usage`, accountEmail };
  } catch {
    return null;
  }
}

/** Query live Codex quota asynchronously via `codex app-server` JSON-RPC `account/rateLimits/read` (zero LLM calls, non-blocking). */
export async function readCodexAppServerRateLimitsAsync(
  codexBin?: string,
  nowMs = Date.now(),
  codexHome?: string | null,
): Promise<TelemetrySnapshot | null> {
  const bin = codexBin ?? 'codex';
  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  if (codexHome) childEnv.CODEX_HOME = codexHome;

  return new Promise<TelemetrySnapshot | null>((resolvePromise) => {
    let settled = false;
    let buf = '';
    const quotedBin = process.platform === 'win32' && /\s/.test(bin) && !bin.startsWith('"') ? `"${bin}"` : bin;
    const cmd = process.platform === 'win32' ? `${quotedBin} app-server` : bin;
    const args = process.platform === 'win32' ? [] : ['app-server'];

    let p: ReturnType<typeof spawn>;
    try {
      p = spawn(cmd, args, {
        shell: process.platform === 'win32',
        windowsHide: true,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'ignore'],
      });
    } catch {
      resolvePromise(null);
      return;
    }

    const finish = (snap: TelemetrySnapshot | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { p.stdin?.end(); } catch {}
      try { p.kill(); } catch {}
      resolvePromise(snap ? { ...snap, accountEmail: readCodexAccountEmail(codexHome) } : null);
    };

    const timer = setTimeout(() => finish(null), 7500);
    timer.unref?.();

    p.on('error', () => finish(null));
    p.on('exit', () => {
      if (!settled) finish(parseCodexAppServerRateLimitsOutput(buf, nowMs));
    });
    p.stdout?.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      buf += chunk.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const line of lines) {
        if (line.includes('"id":2') || line.includes('"id": 2')) {
          finish(parseCodexAppServerRateLimitsOutput(line, nowMs));
          return;
        }
      }
    });

    try {
      p.stdin?.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'petrichor-quota-guardian', version: '1.0' } } }) + '\n');
      p.stdin?.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} }) + '\n');
    } catch {
      finish(null);
    }
  });
}

export interface QuotaCliProbeHooks {
  codex?: (pool: QuotaPoolRecord, nowMs: number) => Promise<TelemetrySnapshot | null>;
  agyCli?: (nowMs: number) => Promise<TelemetrySnapshot | null>;
  agyWsl?: (pool: QuotaPoolRecord, nowMs: number) => Promise<TelemetrySnapshot | null>;
}

async function runWithConcurrency<T>(items: T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(items.length, Math.floor(concurrency) || 1));
  let idx = 0;
  const runners = Array.from({ length: limit }, async () => {
    while (true) {
      const current = idx++;
      if (current >= items.length) return;
      await worker(items[current]);
    }
  });
  await Promise.all(runners);
}

export class QuotaGuardian {
  private statePath: string;
  private state: QuotaGuardianPersistedState;
  private criticalTasks = new Set<string>();
  private startupTimer?: NodeJS.Timeout;
  private pollTimer?: NodeJS.Timeout;
  private wakeupTimer?: NodeJS.Timeout;
  private inFlightFullPoll: Promise<{ polledPools: string[]; updatedAt: number }> | null = null;
  private inFlightPoolPolls = new Map<string, Promise<{ polledPools: string[]; updatedAt: number }>>();
  private cliProbeHooks?: QuotaCliProbeHooks;
  private nowFn: () => number;
  private onStateChanged?: () => void;
  private onPoolWakeup?: (poolId: string) => void;

  constructor(opts: {
    statePath?: string;
    config?: Partial<QuotaGuardianConfig>;
    nowFn?: () => number;
    onStateChanged?: () => void;
    onPoolWakeup?: (poolId: string) => void;
    cliProbeHooks?: QuotaCliProbeHooks;
  } = {}) {
    this.statePath = resolve(opts.statePath ?? join('data', 'quota-guardian.json'));
    this.nowFn = opts.nowFn ?? (() => Date.now());
    this.onStateChanged = opts.onStateChanged;
    this.onPoolWakeup = opts.onPoolWakeup;
    this.cliProbeHooks = opts.cliProbeHooks;
    this.state = this.loadOrInit(opts.config);
  }

  private loadOrInit(configOverride?: Partial<QuotaGuardianConfig>): QuotaGuardianPersistedState {
    if (existsSync(this.statePath)) {
      try {
        const raw = readFileSync(this.statePath, 'utf8');
        const parsed = JSON.parse(raw) as QuotaGuardianPersistedState;
        if (parsed && parsed.version === 1 && parsed.pools && typeof parsed.pools === 'object') {
          parsed.config = { ...DEFAULT_QUOTA_GUARDIAN_CONFIG, ...(parsed.config ?? {}), ...(configOverride ?? {}) };
          parsed.checkpoints = parsed.checkpoints ?? {};
          parsed.leases = parsed.leases ?? {};
          parsed.auditLog = Array.isArray(parsed.auditLog) ? parsed.auditLog : [];
          return parsed;
        }
      } catch {
        // Fall through to clean init (never silently corrupt)
      }
    }
    return {
      version: 1,
      updatedAt: this.nowFn(),
      config: { ...DEFAULT_QUOTA_GUARDIAN_CONFIG, ...(configOverride ?? {}) },
      pools: {},
      checkpoints: {},
      leases: {},
      auditLog: [],
    };
  }

  persist(): void {
    try {
      this.state.updatedAt = this.nowFn();
      mkdirSync(dirname(this.statePath), { recursive: true });
      const tmp = `${this.statePath}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.state, null, 2) + '\n', 'utf8');
      renameSync(tmp, this.statePath);
    } catch {
      // non-fatal on read-only test harnesses
    }
  }

  private appendAudit(entry: Omit<QuotaAuditEntry, 'ts'>): void {
    this.state.auditLog.push({ ts: this.nowFn(), ...entry });
    const max = Math.max(50, this.state.config.maxAuditEntries);
    if (this.state.auditLog.length > max) {
      this.state.auditLog.splice(0, this.state.auditLog.length - max);
    }
  }

  /** Sync current Petrichor agent roster into quota pools without wiping existing telemetry/holds. */
  syncAgents(agents: Agent[]): void {
    const byPool = new Map<string, { label: string; family: QuotaPoolRecord['providerFamily']; ids: string[]; codexHome?: string | null; wslDistro?: string | null; wslHome?: string | null; accountTier?: string | null }>();
    for (const a of agents) {
      if (a.provider === 'observer') continue;
      const info = resolvePoolForAgent(a);
      const entry = byPool.get(info.poolId) ?? {
        label: info.label,
        family: info.providerFamily,
        ids: [],
        codexHome: info.codexHome ?? null,
        wslDistro: info.wslDistro ?? null,
        wslHome: info.wslHome ?? null,
        accountTier: info.accountTier ?? null,
      };
      if (!entry.ids.includes(a.id)) entry.ids.push(a.id);
      if (info.codexHome) entry.codexHome = info.codexHome;
      if (info.wslDistro) entry.wslDistro = info.wslDistro;
      if (info.wslHome) entry.wslHome = info.wslHome;
      if (info.accountTier) entry.accountTier = info.accountTier;
      byPool.set(info.poolId, entry);
    }

    for (const [poolId, info] of byPool.entries()) {
      const existing = this.state.pools[poolId];
      if (existing) {
        existing.agentIds = info.ids;
        existing.label = info.label;
        existing.providerFamily = info.family;
        if (info.family === 'codex') existing.codexHome = info.codexHome ?? null;
        if (info.family === 'antigravity') {
          existing.wslDistro = info.wslDistro ?? null;
          existing.wslHome = info.wslHome ?? null;
        }
        if (info.accountTier) existing.accountTier = info.accountTier;
      } else {
        const isLocal = info.family === 'local';
        this.state.pools[poolId] = {
          poolId,
          label: info.label,
          providerFamily: info.family,
          agentIds: info.ids,
          ...(info.family === 'codex' ? { codexHome: info.codexHome ?? null } : {}),
          ...(info.family === 'antigravity' ? { wslDistro: info.wslDistro ?? null, wslHome: info.wslHome ?? null } : {}),
          ...(info.accountTier ? { accountTier: info.accountTier } : {}),
          state: isLocal ? 'UNLIMITED' : 'UNKNOWN',
          confidence: isLocal ? 'local-unlimited' : 'unknown',
          source: isLocal ? 'local-hardware' : 'none',
          observedAt: isLocal ? this.nowFn() : null,
          resetAt: null,
          windows: [],
          holdReason: null,
          proactiveHoldUntil: null,
          hardLimited: false,
          consecutivePollErrors: 0,
          backoffUntil: null,
          verificationAttempts: 0,
          lastVerifiedAfterResetAt: null,
          override: null,
        };
      }
    }
    // Remove orphaned legacy aggregate pools when agents moved to per-account isolated pools
    for (const legacyId of ['codex-default', 'antigravity-default']) {
      if (this.state.pools[legacyId] && !byPool.has(legacyId)) {
        delete this.state.pools[legacyId];
      }
    }
    this.recomputeAllStates();
    this.persist();
  }

  getConfig(): QuotaGuardianConfig {
    return { ...this.state.config };
  }

  updateConfig(patch: Partial<QuotaGuardianConfig>, actor = 'owner'): QuotaGuardianConfig {
    const c = this.state.config;
    if (typeof patch.dryRun === 'boolean') c.dryRun = patch.dryRun;
    if (typeof patch.pollIntervalMs === 'number' && patch.pollIntervalMs >= 10_000) c.pollIntervalMs = patch.pollIntervalMs;
    if (typeof patch.staleAfterMs === 'number' && patch.staleAfterMs >= 60_000) c.staleAfterMs = patch.staleAfterMs;
    if (typeof patch.cautionThresholdPct === 'number') c.cautionThresholdPct = Math.max(1, Math.min(99, patch.cautionThresholdPct));
    if (typeof patch.conserveThresholdPct === 'number') c.conserveThresholdPct = Math.max(1, Math.min(99, patch.conserveThresholdPct));
    if (typeof patch.holdThresholdPct === 'number') c.holdThresholdPct = Math.max(1, Math.min(50, patch.holdThresholdPct));
    if (typeof patch.resumeThresholdPct === 'number') c.resumeThresholdPct = Math.max(c.holdThresholdPct + 1, Math.min(95, patch.resumeThresholdPct));
    if (typeof patch.maxVerificationRetries === 'number' && patch.maxVerificationRetries >= 1) c.maxVerificationRetries = patch.maxVerificationRetries;
    if (Array.isArray(patch.disabledPools)) {
      c.disabledPools = [...new Set(patch.disabledPools.map(s => String(s ?? '').trim()).filter(Boolean))];
      for (const pid of c.disabledPools) {
        const pool = this.state.pools[pid];
        if (pool) {
          pool.hardLimited = false;
          pool.proactiveHoldUntil = null;
          pool.verificationRun = null;
          pool.holdReason = 'Quota management disabled for this pool';
        }
      }
    }
    this.appendAudit({ poolId: '*', action: 'state-change', actor, detail: `Config updated: ${JSON.stringify(patch)}` });
    this.recomputeAllStates();
    this.persist();
    this.onStateChanged?.();
    return this.getConfig();
  }

  /** Fast, non-blocking synchronous poll of local file telemetry (rollout JSONL + Claude statusline).
   *  When CLI polling is enabled, kicks off async bounded-concurrency CLI/WSL polling in the background
   *  so the Node.js event loop is never blocked by `execFileSync`.
   */
  pollLegitimateSources(opts: { only?: string; manual?: boolean } = {}): { polledPools: string[]; updatedAt: number } {
    const now = this.nowFn();
    const polled: string[] = [];
    const skip = (p: QuotaPoolRecord) => (opts.only !== undefined && p.poolId !== opts.only) || (!opts.manual && p.backoffUntil !== null && now < p.backoffUntil);
    const cliPollingEnabled = this.state.config.enableCliPolling !== false && !this.state.config.codexSessionsDir;

    this.pollLocalFileSourcesSync(opts, now, polled, skip);

    this.recomputeAllStates();
    this.scheduleNextWakeup();
    this.persist();
    this.onStateChanged?.();

    if (cliPollingEnabled) {
      void this.pollLegitimateSourcesAsync(opts).catch(() => {});
    }
    return { polledPools: polled, updatedAt: now };
  }

  private pollLocalFileSourcesSync(
    opts: { only?: string; manual?: boolean },
    now: number,
    polled: string[],
    skip: (p: QuotaPoolRecord) => boolean,
  ): void {
    // 1. Codex local rollout file fallback (fast disk read, zero subprocesses)
    for (const codexPool of Object.values(this.state.pools)) {
      if (codexPool.providerFamily !== 'codex') continue;
      if (skip(codexPool)) continue;
      try {
        const sessionsDir = codexPool.codexHome
          ? join(codexPool.codexHome, 'sessions')
          : this.state.config.codexSessionsDir;
        const snap = readCodexLocalTelemetry(sessionsDir);
        if (snap) {
          if (!polled.includes(codexPool.poolId)) polled.push(codexPool.poolId);
          this.applyPolledSnap(codexPool, snap);
        }
      } catch {
        // local file fallback is best-effort
      }
    }

    // 2. Claude plan pools (zero LLM): snapshot of Claude Code's documented statusline JSON
    const statusFile = resolve(this.state.config.claudeStatuslineFile ?? join('data', 'claude-rate-limits.json'));
    for (const cPool of Object.values(this.state.pools)) {
      if (cPool.providerFamily !== 'claude') continue;
      if (this.isPoolDisabled(cPool.poolId)) continue;
      if (opts.only !== undefined && cPool.poolId !== opts.only) continue;
      try {
        const snap = readClaudeStatuslineSnapshot(statusFile, now);
        if (!snap) continue;
        if (!polled.includes(cPool.poolId)) polled.push(cPool.poolId);
        if (now - snap.observedAt > this.state.config.staleAfterMs) continue; // stale snapshot ≠ telemetry
        if (cPool.observedAt && snap.observedAt <= cPool.observedAt) continue;
        const minRem = this.minRemainingPct(snap.windows);
        const pending = (cPool.hardLimited || cPool.state === 'AWAITING_VERIFICATION') && cPool.resetAt !== null;
        const recoveredAfterReset = pending && snap.observedAt >= (cPool.resetAt as number) && minRem !== null && minRem > this.state.config.resumeThresholdPct;
        // A snapshot taken before a hard limit's reset never clears it.
        if (pending && !recoveredAfterReset && snap.observedAt < (cPool.resetAt as number)) continue;
        this.applyObservation(cPool, { poolId: cPool.poolId, source: snap.source, confidence: 'verified-telemetry', observedAt: snap.observedAt, windows: snap.windows, resetAt: snap.resetAt, verifiedRecovery: recoveredAfterReset, actor: 'quota-poller' });
      } catch (err: any) {
        this.appendAudit({ poolId: cPool.poolId, action: 'poll-error', actor: 'quota-poller', detail: `Claude statusline snapshot read failed: ${err?.message ?? String(err)}` });
      }
    }

    // 3. Local LM Studio pool stays UNLIMITED
    const localPool = this.state.pools['local-lmstudio'];
    if (localPool && (opts.only === undefined || opts.only === 'local-lmstudio')) {
      localPool.observedAt = now;
      localPool.state = 'UNLIMITED';
      localPool.confidence = 'local-unlimited';
      if (!polled.includes('local-lmstudio')) polled.push('local-lmstudio');
    }
  }

  private applyPolledSnap(pool: QuotaPoolRecord, snap: TelemetrySnapshot, requireNewer = false): void {
    pool.consecutivePollErrors = 0;
    pool.backoffUntil = null;
    if (requireNewer && pool.observedAt && snap.observedAt < pool.observedAt) return;
    const minRem = this.minRemainingPct(snap.windows);
    const recoveredAfterReset =
      pool.resetAt !== null && snap.observedAt >= pool.resetAt &&
      minRem !== null && minRem > this.state.config.resumeThresholdPct;
    this.applyObservation(pool, {
      poolId: pool.poolId,
      source: snap.source,
      confidence: 'verified-telemetry',
      observedAt: snap.observedAt,
      windows: snap.windows,
      resetAt: snap.resetAt,
      accountEmail: snap.accountEmail,
      verifiedRecovery: recoveredAfterReset,
      actor: 'quota-poller',
    });
  }

  private recordPollError(pool: QuotaPoolRecord, now: number, prefix: string, err: any): void {
    pool.consecutivePollErrors++;
    const backoffMs = Math.min(30 * 60_000, 60_000 * Math.pow(2, pool.consecutivePollErrors - 1));
    pool.backoffUntil = now + backoffMs;
    this.appendAudit({
      poolId: pool.poolId,
      action: 'poll-error',
      actor: 'quota-poller',
      detail: `${prefix} (backoff ${Math.round(backoffMs / 1000)}s): ${err?.message ?? String(err)}`,
    });
  }

  /**
   * Async, non-blocking poll of all legitimate zero-LLM telemetry sources with bounded concurrency
   * and single-flight deduplication so poll cycles never overlap or stall the event loop.
   */
  pollLegitimateSourcesAsync(opts: { only?: string; manual?: boolean; maxConcurrency?: number } = {}): Promise<{ polledPools: string[]; updatedAt: number; coalesced?: boolean }> {
    if (opts.only !== undefined) {
      const existingPool = this.inFlightPoolPolls.get(opts.only);
      if (existingPool) return existingPool.then(r => ({ ...r, coalesced: true }));
      const p = this.runAsyncPollCycle(opts).finally(() => {
        this.inFlightPoolPolls.delete(opts.only!);
      });
      this.inFlightPoolPolls.set(opts.only, p);
      return p;
    }

    if (this.inFlightFullPoll) {
      return this.inFlightFullPoll.then(r => ({ ...r, coalesced: true }));
    }

    const p = this.runAsyncPollCycle(opts).finally(() => {
      this.inFlightFullPoll = null;
    });
    this.inFlightFullPoll = p;
    return p;
  }

  private async runAsyncPollCycle(opts: { only?: string; manual?: boolean; maxConcurrency?: number }): Promise<{ polledPools: string[]; updatedAt: number }> {
    const now = this.nowFn();
    const polled: string[] = [];
    const skip = (p: QuotaPoolRecord) => (opts.only !== undefined && p.poolId !== opts.only) || (!opts.manual && p.backoffUntil !== null && now < p.backoffUntil);
    const cliPollingEnabled = this.state.config.enableCliPolling !== false && !this.state.config.codexSessionsDir;
    const maxConcurrency = Math.max(1, Math.min(4, opts.maxConcurrency ?? this.state.config.pollConcurrency ?? 2));

    // Fast local files first (Claude statusline, local-lmstudio, offline Codex rollouts)
    this.pollLocalFileSourcesSync(opts, now, polled, skip);

    // Queue external CLI/WSL probes and execute with bounded concurrency (zero event-loop blocking)
    if (cliPollingEnabled) {
      const probeTasks: Array<() => Promise<void>> = [];

      for (const codexPool of Object.values(this.state.pools)) {
        if (codexPool.providerFamily !== 'codex') continue;
        if (skip(codexPool)) continue;
        probeTasks.push(async () => {
          if (!polled.includes(codexPool.poolId)) polled.push(codexPool.poolId);
          try {
            const snap = this.cliProbeHooks?.codex
              ? await this.cliProbeHooks.codex(codexPool, this.nowFn())
              : await readCodexAppServerRateLimitsAsync(this.state.config.codexBin, this.nowFn(), codexPool.codexHome);
            if (snap) {
              this.applyPolledSnap(codexPool, snap, true);
            }
          } catch (err: any) {
            this.recordPollError(codexPool, this.nowFn(), 'Telemetry read failed', err);
          }
        });
      }

      for (const agyPool of Object.values(this.state.pools)) {
        if (agyPool.providerFamily !== 'antigravity') continue;
        if (skip(agyPool)) continue;
        const isLocalUltra = agyPool.poolId === 'antigravity:neon';
        if (!isLocalUltra && !agyPool.wslDistro) continue;
        probeTasks.push(async () => {
          if (!polled.includes(agyPool.poolId)) polled.push(agyPool.poolId);
          try {
            const snap = isLocalUltra
              ? (this.cliProbeHooks?.agyCli
                  ? await this.cliProbeHooks.agyCli(this.nowFn())
                  : await readAgyCliUsageAsync(this.state.config.agyBin, this.nowFn()))
              : (this.cliProbeHooks?.agyWsl
                  ? await this.cliProbeHooks.agyWsl(agyPool, this.nowFn())
                  : await readAgyWslUsageAsync(agyPool.wslDistro!, this.nowFn(), agyPool.wslHome));
            if (snap) {
              this.applyPolledSnap(agyPool, snap, false);
            }
          } catch (err: any) {
            this.recordPollError(agyPool, this.nowFn(), 'agy usage read failed', err);
          }
        });
      }

      await runWithConcurrency(probeTasks, maxConcurrency, task => task());
    }

    const updatedAt = this.nowFn();
    this.recomputeAllStates();
    this.scheduleNextWakeup();
    this.persist();
    this.onStateChanged?.();
    return { polledPools: polled, updatedAt };
  }

  /** True when a background or per-pool async quota poll is currently running. */
  isPolling(): boolean {
    return Boolean(this.inFlightFullPoll || this.inFlightPoolPolls.size > 0);
  }

  isPoolDisabled(poolId: string): boolean {
    return Array.isArray(this.state.config.disabledPools) && this.state.config.disabledPools.includes(poolId);
  }

  /** Which zero-token source (if any) can refresh this pool. Never guesses. */
  describePoolSource(poolId: string): { kind: 'codex-app-server' | 'agy-cli' | 'agy-wsl' | 'claude-statusline' | 'local' | 'none'; detail: string } {
    const p = this.state.pools[poolId];
    if (!p) return { kind: 'none', detail: 'unknown pool' };
    if (this.isPoolDisabled(poolId)) return { kind: 'none', detail: 'quota management disabled (UNMANAGED)' };
    const cli = this.state.config.enableCliPolling !== false && !this.state.config.codexSessionsDir;
    if (p.providerFamily === 'local') return { kind: 'local', detail: 'local hardware (unlimited)' };
    if (p.providerFamily === 'codex') return { kind: 'codex-app-server', detail: cli ? 'codex app-server account/rateLimits/read, fallback rollout logs' : 'codex rollout logs' };
    if (p.providerFamily === 'antigravity') {
      if (!cli) return { kind: 'none', detail: 'CLI polling disabled' };
      if (p.poolId === 'antigravity:neon') return { kind: 'agy-cli', detail: 'agy usage --json (Windows)' };
      if (p.wslDistro) return { kind: 'agy-wsl', detail: `wsl -d ${p.wslDistro} agy usage --json` };
      return { kind: 'none', detail: 'no WSL distro mapped' };
    }
    if (p.providerFamily === 'claude') return { kind: 'claude-statusline', detail: 'statusline snapshot (data/claude-rate-limits.json)' };
    return { kind: 'none', detail: 'no official telemetry for this provider' };
  }

  /** Manual zero-token check of ONE pool (Owner "Kiểm tra" button, non-blocking async). */
  async checkPoolAsync(poolId: string, actor = 'owner'): Promise<{ poolId: string; supported: boolean; source: string; updated: boolean; error: string | null; pool: QuotaPoolRecord | null; minRemainingPct: number | null; observedAt: number | null }> {
    const pool = this.state.pools[poolId];
    if (!pool) throw new Error(`Quota pool "${poolId}" not found.`);
    const src = this.describePoolSource(poolId);
    if (src.kind === 'none') return { poolId, supported: false, source: src.detail, updated: false, error: null, pool: { ...pool }, minRemainingPct: this.minRemainingPct(pool.windows), observedAt: pool.observedAt };
    const beforeObs = pool.observedAt; const beforeErr = pool.consecutivePollErrors;
    await this.pollLegitimateSourcesAsync({ only: poolId, manual: true });
    const after = this.state.pools[poolId];
    const error = after.consecutivePollErrors > beforeErr ? ([...this.state.auditLog].reverse().find(a => a.poolId === poolId && a.action === 'poll-error')?.detail ?? 'poll failed') : null;
    const updated = after.observedAt !== beforeObs;
    this.appendAudit({ poolId, action: 'state-change', actor, detail: `manual check (${src.kind}): ${updated ? 'updated' : error ? 'error' : 'no newer data'}` });
    this.persist();
    return { poolId, supported: true, source: src.detail, updated, error, pool: { ...after }, minRemainingPct: this.minRemainingPct(after.windows), observedAt: after.observedAt };
  }

  /** Manual zero-token check of ONE pool (synchronous local-file fallback; prefer checkPoolAsync). */
  checkPool(poolId: string, actor = 'owner'): { poolId: string; supported: boolean; source: string; updated: boolean; error: string | null; pool: QuotaPoolRecord | null; minRemainingPct: number | null; observedAt: number | null } {
    const pool = this.state.pools[poolId];
    if (!pool) throw new Error(`Quota pool "${poolId}" not found.`);
    const src = this.describePoolSource(poolId);
    if (src.kind === 'none') return { poolId, supported: false, source: src.detail, updated: false, error: null, pool: { ...pool }, minRemainingPct: this.minRemainingPct(pool.windows), observedAt: pool.observedAt };
    const beforeObs = pool.observedAt; const beforeErr = pool.consecutivePollErrors;
    this.pollLegitimateSources({ only: poolId, manual: true });
    const after = this.state.pools[poolId];
    const error = after.consecutivePollErrors > beforeErr ? ([...this.state.auditLog].reverse().find(a => a.poolId === poolId && a.action === 'poll-error')?.detail ?? 'poll failed') : null;
    const updated = after.observedAt !== beforeObs;
    this.appendAudit({ poolId, action: 'state-change', actor, detail: `manual check (${src.kind}): ${updated ? 'updated' : error ? 'error' : 'no newer data'}` });
    this.persist();
    return { poolId, supported: true, source: src.detail, updated, error, pool: { ...after }, minRemainingPct: this.minRemainingPct(after.windows), observedAt: after.observedAt };
  }

  /**
   * Gate for the Owner-only Claude manual probe (the single sanctioned exception to "no probe calls").
   * Never called by any timer/poller. Cooldown between clicks + daily cap; HARD_LIMIT only after reset.
   */
  manualProbeGate(poolId: string): { allowed: boolean; reason: string; nextAllowedAt: number | null; usedToday: number; dailyCap: number } {
    const pool = this.state.pools[poolId];
    const cfg = this.state.config;
    const cap = cfg.manualProbeDailyCap ?? 4;
    const cooldown = cfg.manualProbeCooldownMs ?? 10 * 60_000;
    const now = this.nowFn();
    const day = new Date(now).toISOString().slice(0, 10);
    const rec = (this.state.manualProbes ?? {})[poolId];
    const usedToday = rec && rec.day === day ? rec.count : 0;
    if (!pool || pool.providerFamily !== 'claude') return { allowed: false, reason: 'manual probe only exists for Claude pools', nextAllowedAt: null, usedToday, dailyCap: cap };
    if (this.isPoolDisabled(poolId)) return { allowed: false, reason: 'quota management disabled for this pool', nextAllowedAt: null, usedToday, dailyCap: cap };
    if (this.state.config.dryRun) return { allowed: false, reason: 'Quota Guardian dry-run: probe disabled', nextAllowedAt: null, usedToday, dailyCap: cap };
    this.recomputePoolState(pool);
    if (pool.state === 'HARD_LIMIT' && pool.resetAt !== null && now < pool.resetAt) return { allowed: false, reason: `HARD_LIMIT until ${new Date(pool.resetAt).toISOString()} — probe only after reset`, nextAllowedAt: pool.resetAt, usedToday, dailyCap: cap };
    if (pool.proactiveHoldUntil !== null && now < pool.proactiveHoldUntil) return { allowed: false, reason: `Hold until ${new Date(pool.proactiveHoldUntil).toISOString()}`, nextAllowedAt: pool.proactiveHoldUntil, usedToday, dailyCap: cap };
    if (rec && now - rec.lastAt < cooldown) return { allowed: false, reason: `cooldown: last probe ${Math.round((now - rec.lastAt) / 60_000)}m ago`, nextAllowedAt: rec.lastAt + cooldown, usedToday, dailyCap: cap };
    if (usedToday >= cap) return { allowed: false, reason: `daily cap ${cap} reached`, nextAllowedAt: Date.parse(day + 'T00:00:00Z') + 86_400_000, usedToday, dailyCap: cap };
    return { allowed: true, reason: 'ok', nextAllowedAt: null, usedToday, dailyCap: cap };
  }

  /** Reserve the probe slot BEFORE spending (so concurrent clicks cannot double-spend). */
  reserveManualProbe(poolId: string, actor: string): void {
    const now = this.nowFn();
    const day = new Date(now).toISOString().slice(0, 10);
    this.state.manualProbes = this.state.manualProbes ?? {};
    const rec = this.state.manualProbes[poolId];
    this.state.manualProbes[poolId] = { lastAt: now, day, count: rec && rec.day === day ? rec.count + 1 : 1 };
    this.appendAudit({ poolId, action: 'state-change', actor, detail: `manual Claude probe (Owner click, spends a little quota) #${this.state.manualProbes[poolId].count} today` });
    this.persist();
  }

  /** Record an explicit verified observation (e.g. Owner/Claude 5h 11% rest until 15:30, or post-reset verification). */
  recordObservation(input: ObserveQuotaInput): QuotaPoolRecord {
    const pool = this.ensurePool(input.poolId);
    this.applyObservation(pool, input);
    this.scheduleNextWakeup();
    this.persist();
    this.onStateChanged?.();
    return { ...pool };
  }

  private ensurePool(poolId: string): QuotaPoolRecord {
    if (!this.state.pools[poolId]) {
      const family: QuotaPoolRecord['providerFamily'] =
        poolId.startsWith('claude') ? 'claude'
        : poolId.startsWith('codex') ? 'codex'
        : poolId.startsWith('antigravity') ? 'antigravity'
        : poolId.startsWith('local') ? 'local'
        : poolId.startsWith('relay:') ? 'relay'
        : 'other';
      this.state.pools[poolId] = {
        poolId,
        label: poolId,
        providerFamily: family,
        agentIds: [],
        state: family === 'local' ? 'UNLIMITED' : 'UNKNOWN',
        confidence: family === 'local' ? 'local-unlimited' : 'unknown',
        source: 'manual',
        observedAt: null,
        resetAt: null,
        windows: [],
        holdReason: null,
        proactiveHoldUntil: null,
        hardLimited: false,
        consecutivePollErrors: 0,
        backoffUntil: null,
        verificationAttempts: 0,
        lastVerifiedAfterResetAt: null,
        override: null,
      };
    }
    return this.state.pools[poolId];
  }

  private applyObservation(pool: QuotaPoolRecord, input: ObserveQuotaInput): void {
    const now = this.nowFn();
    const prevState = pool.state;
    pool.source = input.source;
    if (input.accountEmail !== undefined) pool.accountEmail = input.accountEmail;
    pool.confidence = input.confidence ?? 'observed';
    pool.observedAt = input.observedAt ?? now;
    if (input.windows) pool.windows = input.windows;
    if (input.resetAt !== undefined) pool.resetAt = input.resetAt;
    else if (input.windows?.length) {
      const resets = input.windows.map(w => w.resetAt).filter((r): r is number => typeof r === 'number' && Number.isFinite(r));
      if (resets.length) pool.resetAt = Math.min(...resets);
    }
    if (input.proactiveHoldUntil !== undefined) pool.proactiveHoldUntil = input.proactiveHoldUntil;
    if (input.holdReason !== undefined) pool.holdReason = input.holdReason;
    if (input.hardLimited !== undefined) pool.hardLimited = input.hardLimited;

    if (input.verifiedRecovery) {
      pool.hardLimited = false;
      pool.proactiveHoldUntil = null;
      pool.holdReason = null;
      pool.verificationAttempts = 0;
      pool.lastVerifiedAfterResetAt = pool.observedAt;
      // Purge expired windows (e.g. an old 0% 5h window whose reset already passed) and reset-less stale 0%
      // windows so recomputePoolState never resurrects a phantom HARD_LIMIT, while preserving any future-reset
      // window (e.g. an active weekly limit whose resetAt is still in the future).
      pool.windows = this.pruneExpiredWindows(pool.windows, now);
      if (!input.windows) {
        pool.windows = pool.windows.filter(w =>
          w.remainingPct === null || w.remainingPct > 0 || (w.resetAt !== null && w.resetAt > now),
        );
      }
    }

    this.recomputePoolState(pool);
    if (pool.state !== prevState || input.verifiedRecovery) {
      this.appendAudit({
        poolId: pool.poolId,
        action: input.verifiedRecovery ? 'verify-resume' : pool.state === 'HARD_LIMIT' ? 'hard-limit' : pool.state === 'HOLD' ? 'hold' : 'state-change',
        actor: input.actor ?? 'quota-guardian',
        fromState: prevState,
        toState: pool.state,
        detail: `${input.source} (${pool.confidence})${pool.holdReason ? ` · ${pool.holdReason}` : ''}`,
      });
    }
  }

  /** Reactive signal when an adapter hits 429 / quota exhausted / billing limit. */
  recordReactiveRateLimit(agent: Pick<Agent, 'id' | 'provider' | 'model' | 'baseUrl'>, reason: string, waitMs: number, isHardBilling = false): QuotaPoolRecord {
    const { poolId } = resolvePoolForAgent(agent);
    const pool = this.ensurePool(poolId);
    if (this.isPoolDisabled(poolId)) {
      this.appendAudit({
        poolId,
        action: 'state-change',
        actor: agent.id,
        fromState: pool.state,
        toState: 'UNMANAGED',
        detail: `Reactive rate-limit noted on unmanaged pool (${agent.id}, not gating): ${reason.slice(0, 160)}`,
      });
      this.recomputePoolState(pool);
      this.persist();
      this.onStateChanged?.();
      return { ...pool };
    }
    const now = this.nowFn();
    const parsedReset = now + Math.max(60_000, waitMs);
    // Never shorten a known reset (e.g. exact resetsAt from an SDK rate_limit_event).
    const resetAt = pool.hardLimited && pool.resetAt !== null && pool.resetAt > parsedReset ? pool.resetAt : parsedReset;
    const prevState = pool.state;
    pool.verificationRun = null;

    pool.source = `reactive:${agent.id}`;
    pool.confidence = 'reactive';
    pool.observedAt = now;
    pool.resetAt = resetAt;
    pool.hardLimited = true;
    pool.holdReason = `${isHardBilling ? 'Hard billing/auth limit' : 'Reactive rate-limit'} on ${agent.id}: ${reason.slice(0, 180)}`;
    pool.state = 'HARD_LIMIT';

    this.appendAudit({
      poolId,
      action: 'hard-limit',
      actor: agent.id,
      fromState: prevState,
      toState: 'HARD_LIMIT',
      detail: pool.holdReason,
    });
    this.scheduleNextWakeup();
    this.persist();
    this.onStateChanged?.();
    return { ...pool };
  }

  /**
   * Official, zero-LLM Claude telemetry: the Agent SDK streams `rate_limit_event` during every real run.
   * `rejected` → HARD_LIMIT until resetsAt. `allowed*` observed after a reset → verified recovery.
   */
  observeClaudeRateLimitEvent(agent: Pick<Agent, 'id' | 'provider' | 'model' | 'baseUrl'>, info: unknown): QuotaPoolRecord | null {
    const parsed = parseClaudeRateLimitInfo(info, this.nowFn());
    if (!parsed) return null;
    const { poolId } = resolvePoolForAgent(agent);
    const pool = this.ensurePool(poolId);
    if (this.isPoolDisabled(poolId)) {
      this.recomputePoolState(pool);
      this.persist();
      return { ...pool };
    }
    const now = this.nowFn();
    const windows = parsed.window
      ? [...pool.windows.filter(w => w.windowId !== parsed.window!.windowId && (w.resetAt === null || w.resetAt > now)), parsed.window]
      : pool.windows;
    if (parsed.status === 'rejected') {
      const resetAt = parsed.resetAt && parsed.resetAt > now ? parsed.resetAt : now + FALLBACK_CLAUDE_RESET_MS;
      this.applyObservation(pool, { poolId, source: `sdk-rate-limit-event:${agent.id}`, confidence: 'verified-telemetry', observedAt: now, windows, resetAt, hardLimited: true, holdReason: `Claude plan limit rejected (${String((info as any)?.rateLimitType ?? 'unknown')}) until ${new Date(resetAt).toISOString()}`, actor: agent.id });
    } else {
      const pending = (pool.hardLimited || pool.state === 'AWAITING_VERIFICATION') && pool.resetAt !== null;
      const verified = pending && now >= (pool.resetAt as number);
      if (pending && !verified) return { ...pool }; // a stale 'allowed' before reset never clears a hard limit
      this.applyObservation(pool, { poolId, source: `sdk-rate-limit-event:${agent.id}`, confidence: parsed.window ? 'verified-telemetry' : 'observed', observedAt: now, windows, verifiedRecovery: verified, actor: agent.id, ...(verified ? { resetAt: null } : {}) });
    }
    this.scheduleNextWakeup();
    this.persist();
    this.onStateChanged?.();
    return { ...pool };
  }

  /** A real task finished successfully on this agent. For Claude pools after a reset, that is the verification. */
  recordSuccessfulRun(agent: Pick<Agent, 'id' | 'provider' | 'model' | 'baseUrl'>, taskId?: string): boolean {
    const { poolId } = resolvePoolForAgent(agent);
    const pool = this.state.pools[poolId];
    if (!pool || pool.providerFamily !== 'claude') return false;
    const now = this.nowFn();
    if (pool.verificationRun && (!taskId || pool.verificationRun.taskId === taskId)) pool.verificationRun = null;
    this.recomputePoolState(pool);
    const resetPassed = pool.resetAt === null || now >= pool.resetAt;
    if (pool.state !== 'AWAITING_VERIFICATION' || !resetPassed) { this.persist(); return false; }
    this.applyObservation(pool, { poolId, source: `first-successful-run:${agent.id}${taskId ? `:${taskId.slice(0, 8)}` : ''}`, confidence: 'observed', observedAt: now, verifiedRecovery: true, resetAt: null, actor: agent.id });
    this.scheduleNextWakeup();
    this.persist();
    this.onStateChanged?.();
    return true;
  }

  /** Task ended without success: free the verification slot so the next real task can verify. */
  releaseVerificationRun(taskId: string): void {
    for (const pool of Object.values(this.state.pools)) {
      if (pool.verificationRun?.taskId === taskId) {
        pool.verificationRun = null;
        this.appendAudit({ poolId: pool.poolId, action: 'state-change', actor: 'quota-guardian', detail: `verification run ${taskId.slice(0, 8)} ended without success; slot released` });
        this.persist();
      }
    }
  }

  /** Active hard-limit reset (epoch ms) for the agent's pool, if any. */
  hardResetAtFor(agent: Pick<Agent, 'id' | 'provider' | 'model' | 'baseUrl'>): number | null {
    const pool = this.state.pools[resolvePoolForAgent(agent).poolId];
    if (!pool || !pool.hardLimited || pool.resetAt === null || pool.resetAt <= this.nowFn()) return null;
    return pool.resetAt;
  }

  /** Audited manual override — strictly CANNOT bypass HARD_LIMIT. */
  setManualOverride(poolId: string, actor: string, reason: string, durationMinutes = 30): { ok: boolean; error?: string; pool?: QuotaPoolRecord } {
    const pool = this.state.pools[poolId];
    if (!pool) return { ok: false, error: `Quota pool "${poolId}" not found.` };
    if (pool.hardLimited || pool.state === 'HARD_LIMIT') {
      this.appendAudit({
        poolId,
        action: 'override-denied',
        actor,
        detail: `Denied manual override on HARD_LIMIT pool (${reason})`,
      });
      this.persist();
      return { ok: false, error: `Cannot override pool "${poolId}": hard provider limit active (must wait for verified reset).` };
    }
    const now = this.nowFn();
    const durMs = Math.max(1, Math.min(240, durationMinutes)) * 60_000;
    pool.override = {
      poolId,
      actor: actor.trim() || 'owner',
      reason: reason.trim() || 'Manual override',
      createdAt: now,
      expiresAt: now + durMs,
      active: true,
    };
    this.appendAudit({
      poolId,
      action: 'override',
      actor: pool.override.actor,
      detail: `Manual override for ${durationMinutes}m: ${pool.override.reason}`,
    });
    this.persist();
    this.onStateChanged?.();
    return { ok: true, pool: { ...pool } };
  }

  clearManualOverride(poolId: string, actor = 'owner'): boolean {
    const pool = this.state.pools[poolId];
    if (!pool || !pool.override) return false;
    pool.override = null;
    this.appendAudit({ poolId, action: 'override', actor, detail: 'Manual override cleared' });
    this.recomputePoolState(pool);
    this.persist();
    this.onStateChanged?.();
    return true;
  }

  private pruneExpiredWindows(windows: QuotaWindowSnapshot[], nowMs: number): QuotaWindowSnapshot[] {
    return windows.filter(w => w.resetAt === null || !Number.isFinite(w.resetAt) || w.resetAt > nowMs);
  }

  private minRemainingPct(windows: QuotaWindowSnapshot[], nowMs?: number): number | null {
    let min: number | null = null;
    for (const w of windows) {
      if (nowMs !== undefined && typeof w.resetAt === 'number' && Number.isFinite(w.resetAt) && w.resetAt <= nowMs) {
        continue; // ignore expired windows whose reset has already rolled over
      }
      if (typeof w.remainingPct === 'number' && Number.isFinite(w.remainingPct)) {
        if (min === null || w.remainingPct < min) min = w.remainingPct;
      }
    }
    return min;
  }

  private recomputeAllStates(): void {
    for (const pool of Object.values(this.state.pools)) {
      this.recomputePoolState(pool);
    }
  }

  private recomputePoolState(pool: QuotaPoolRecord): void {
    const now = this.nowFn();
    const cfg = this.state.config;

    if (pool.override && now >= pool.override.expiresAt) {
      pool.override = null;
    }

    if (pool.providerFamily === 'local') {
      pool.state = 'UNLIMITED';
      pool.confidence = 'local-unlimited';
      return;
    }

    if (this.isPoolDisabled(pool.poolId)) {
      pool.state = 'UNMANAGED';
      pool.hardLimited = false;
      pool.proactiveHoldUntil = null;
      pool.verificationRun = null;
      pool.holdReason = 'Quota management disabled for this pool';
      return;
    }

    // 1. Explicit proactive rest window (e.g., Claude resting until 15:30 ICT)
    if (pool.proactiveHoldUntil !== null) {
      if (now < pool.proactiveHoldUntil) {
        pool.state = pool.hardLimited ? 'HARD_LIMIT' : 'HOLD';
        return;
      }
      // Reset time reached — MUST NOT blindly resume based on clock alone!
      if (!pool.lastVerifiedAfterResetAt || pool.lastVerifiedAfterResetAt < pool.proactiveHoldUntil) {
        pool.state = 'AWAITING_VERIFICATION';
        pool.holdReason = `Reset time reached (${new Date(pool.proactiveHoldUntil).toISOString()}) — awaiting verified quota recovery before resuming dispatch.`;
        return;
      }
    }

    // 2. Hard limit (0% or reactive 429/402)
    if (pool.hardLimited) {
      if (pool.resetAt !== null && now >= pool.resetAt) {
        if (!pool.lastVerifiedAfterResetAt || pool.lastVerifiedAfterResetAt < pool.resetAt) {
          pool.state = 'AWAITING_VERIFICATION';
          pool.holdReason = `Hard-limit reset time passed — awaiting verified quota recovery (>${cfg.resumeThresholdPct}%).`;
          return;
        }
        pool.hardLimited = false;
      } else {
        pool.state = 'HARD_LIMIT';
        return;
      }
    }

    // 3. No observation -> UNKNOWN (never treated as 100%)
    if (pool.observedAt === null || pool.windows.length === 0) {
      pool.state = 'UNKNOWN';
      pool.confidence = 'unknown';
      return;
    }

    // 4. Stale observation check
    if (now - pool.observedAt > cfg.staleAfterMs) {
      // If previously held and resetAt passed while stale, still require verification!
      if (pool.resetAt !== null && now >= pool.resetAt && (pool.state === 'HOLD' || pool.state === 'AWAITING_VERIFICATION')) {
        pool.state = 'AWAITING_VERIFICATION';
        return;
      }
      pool.state = 'STALE';
      return;
    }

    // 5. Evaluate minimum remaining % across ALL active (non-expired) windows
    const minRem = this.minRemainingPct(pool.windows, now);
    if (minRem === null) {
      pool.state = 'UNKNOWN';
      return;
    }

    if (minRem <= 0) {
      pool.hardLimited = true;
      pool.state = 'HARD_LIMIT';
      pool.holdReason = `Quota exhausted (${minRem}% remaining)`;
      return;
    }

    if (minRem <= cfg.holdThresholdPct) {
      pool.state = 'HOLD';
      pool.holdReason = `Quota at ${minRem}% <= hold threshold (${cfg.holdThresholdPct}%)`;
      return;
    }

    // Hysteresis: if pool was HOLD / AWAITING_VERIFICATION, require > resumeThresholdPct (default 20%) to resume!
    const wasHeld = pool.state === 'HOLD' || pool.state === 'AWAITING_VERIFICATION' || pool.state === 'HARD_LIMIT';
    if (wasHeld && minRem <= cfg.resumeThresholdPct) {
      pool.state = 'HOLD';
      pool.holdReason = `Hysteresis hold: quota ${minRem}% <= resume threshold (${cfg.resumeThresholdPct}%)`;
      return;
    }

    pool.holdReason = null;
    if (minRem <= cfg.conserveThresholdPct) {
      pool.state = 'CONSERVE';
    } else if (minRem <= cfg.cautionThresholdPct) {
      pool.state = 'CAUTION';
    } else {
      pool.state = 'NORMAL';
    }
  }

  /** Pre-dispatch gate: determines whether `agent` is allowed to execute `task` right now. */
  canDispatch(agent: Pick<Agent, 'id' | 'provider' | 'model' | 'baseUrl'>, _task?: Pick<TaskRecord, 'id' | 'title' | 'prompt'>): DispatchDecision {
    const { poolId } = resolvePoolForAgent(agent);
    const pool = this.state.pools[poolId] ?? this.ensurePool(poolId);
    this.recomputePoolState(pool);

    if (pool.state === 'UNMANAGED') {
      return {
        allowed: true,
        poolId,
        state: 'UNMANAGED',
        reason: `Pool ${poolId} quota management disabled (UNMANAGED)`,
        shouldFailover: false,
        waitUntil: null,
      };
    }

    const hasActiveOverride = Boolean(pool.override && pool.override.active && this.nowFn() < pool.override.expiresAt);
    const blocked = pool.state === 'HOLD' || pool.state === 'HARD_LIMIT' || pool.state === 'AWAITING_VERIFICATION';

    if (!blocked) {
      return {
        allowed: true,
        poolId,
        state: pool.state,
        reason: pool.state === 'UNKNOWN' || pool.state === 'STALE'
          ? `Pool ${poolId} is ${pool.state} (reactive rate-limit fallback active; NOT assumed 100%)`
          : `Pool ${poolId} is ${pool.state}`,
        shouldFailover: false,
        waitUntil: null,
      };
    }

    // Hard limit can NEVER be bypassed by override
    if (hasActiveOverride && pool.state !== 'HARD_LIMIT' && !pool.hardLimited) {
      return {
        allowed: true,
        poolId,
        state: pool.state,
        reason: `Allowed via audited manual override by ${pool.override!.actor}: ${pool.override!.reason}`,
        shouldFailover: false,
        waitUntil: null,
      };
    }

    // Claude pools: no pollable numeric source. Once the reset time has passed, let exactly one REAL queued
    // task through as the verification run (no probe call). Its success verifies; a new limit re-holds.
    if (pool.providerFamily === 'claude' && pool.state === 'AWAITING_VERIFICATION' && !this.state.config.dryRun) {
      const now = this.nowFn();
      const resetPassed = (pool.resetAt === null || now >= pool.resetAt) && (pool.proactiveHoldUntil === null || now >= pool.proactiveHoldUntil);
      const slot = pool.verificationRun && now < pool.verificationRun.until ? pool.verificationRun : null;
      // Only a concrete task can take the slot; task-less checks (failover scans, previews) stay blocked.
      if (_task && resetPassed && (!slot || slot.taskId === _task.id)) {
        if (!slot) {
          pool.verificationRun = { taskId: _task.id, agentId: agent.id, startedAt: now, until: now + VERIFICATION_RUN_TTL_MS };
          this.appendAudit({ poolId, action: 'state-change', actor: 'quota-guardian', detail: `verification run: real task ${_task.id.slice(0, 8)} on ${agent.id} (no probe)` });
          this.persist();
        }
        return { allowed: true, poolId, state: pool.state, reason: `Pool ${poolId} reset passed — task ${_task.id.slice(0, 8)} is the verification run (no probe)`, shouldFailover: false, waitUntil: null };
      }
    }

    const waitUntil = pool.proactiveHoldUntil ?? pool.resetAt ?? (this.nowFn() + this.state.config.pollIntervalMs);

    if (this.state.config.dryRun) {
      return {
        allowed: true,
        dryRunBypassed: true,
        poolId,
        state: pool.state,
        reason: `[DRY-RUN] Would block dispatch on ${poolId} (${pool.state}: ${pool.holdReason ?? 'quota held'})`,
        shouldFailover: false,
        waitUntil,
      };
    }

    return {
      allowed: false,
      poolId,
      state: pool.state,
      reason: pool.holdReason ?? `Pool ${poolId} is in ${pool.state}`,
      shouldFailover: true,
      waitUntil,
    };
  }

  /** Returns true if two agents share the same underlying quota pool (prevent circular failover). */
  sharesQuotaPool(a: Pick<Agent, 'id' | 'provider' | 'model' | 'baseUrl'>, b: Pick<Agent, 'id' | 'provider' | 'model' | 'baseUrl'>): boolean {
    return resolvePoolForAgent(a).poolId === resolvePoolForAgent(b).poolId;
  }

  /**
   * Select an eligible failover agent in an INDEPENDENT healthy pool.
   * Respects:
   * - Never picks an agent in the same depleted pool
   * - Never picks a pool in HOLD / HARD_LIMIT / AWAITING_VERIFICATION
   * - Never transfers Unity-owner authority to an unauthorized agent
   * - Respects worktree lease conflicts
   */
  selectEligibleFailover(
    fromAgent: Agent,
    candidates: Agent[],
    task: Pick<TaskRecord, 'id' | 'title' | 'prompt'>,
    opts: {
      triedAgentIds: Set<string>;
      busyAgentIds?: Set<string>;
      worktreePath?: string | null;
      authorizedUnityOwnerIds?: Set<string>;
    },
  ): { agent: Agent | null; reason: string } {
    const fromPool = resolvePoolForAgent(fromAgent).poolId;
    const needsUnity = taskRequiresUnityOwner(task);

    for (const cand of candidates) {
      if (cand.id === fromAgent.id) continue;
      if (cand.provider === 'observer') continue;
      if (opts.triedAgentIds.has(cand.id)) continue;
      if (opts.busyAgentIds?.has(cand.id)) continue;

      // Never bounce inside the same depleted pool
      const candPool = resolvePoolForAgent(cand).poolId;
      if (candPool === fromPool) continue;

      // Unity owner authority guard
      if (needsUnity && opts.authorizedUnityOwnerIds && !opts.authorizedUnityOwnerIds.has(cand.id)) {
        continue;
      }

      // Check candidate pool health
      const decision = this.canDispatch(cand, task);
      if (!decision.allowed) continue;

      // Worktree lease guard
      if (opts.worktreePath && !this.canAcquireWorktreeLease(opts.worktreePath, task.id, cand.id)) {
        continue;
      }

      return { agent: cand, reason: `Independent healthy pool "${candPool}" (${decision.state})` };
    }

    return {
      agent: null,
      reason: needsUnity
        ? 'No eligible independent pool with Unity-owner authority available -> WAIT_QUOTA'
        : 'No eligible independent healthy pool available -> WAIT_QUOTA',
    };
  }

  // ---------------- Active Write / Build Critical Section Guard
  markCriticalSection(taskId: string, active: boolean): void {
    if (active) this.criticalTasks.add(taskId);
    else this.criticalTasks.delete(taskId);
  }

  isInCriticalSection(taskId: string): boolean {
    return this.criticalTasks.has(taskId);
  }

  // ---------------- Worktree Lease / Anti-Duplicate Dispatch
  private normalizePath(p: string): string {
    return resolve(p).toLowerCase();
  }

  canAcquireWorktreeLease(worktreePath: string, taskId: string, agentId: string): boolean {
    const key = this.normalizePath(worktreePath);
    const existing = this.state.leases[key];
    if (!existing) return true;
    if (this.nowFn() >= existing.expiresAt) {
      delete this.state.leases[key];
      return true;
    }
    return existing.taskId === taskId || existing.agentId === agentId;
  }

  acquireWorktreeLease(worktreePath: string, taskId: string, agentId: string, ttlMs = 30 * 60_000): boolean {
    if (!this.canAcquireWorktreeLease(worktreePath, taskId, agentId)) return false;
    const key = this.normalizePath(worktreePath);
    const now = this.nowFn();
    this.state.leases[key] = { worktreePath: resolve(worktreePath), taskId, agentId, acquiredAt: now, expiresAt: now + ttlMs };
    this.persist();
    return true;
  }

  releaseWorktreeLease(worktreePath: string, taskId?: string): void {
    const key = this.normalizePath(worktreePath);
    const existing = this.state.leases[key];
    if (!existing) return;
    if (taskId && existing.taskId !== taskId) return;
    delete this.state.leases[key];
    this.persist();
  }

  // ---------------- Structured Handoff Checkpoint
  saveCheckpoint(cp: Omit<TaskCheckpointRecord, 'createdAt'>): TaskCheckpointRecord {
    const rec: TaskCheckpointRecord = { ...cp, createdAt: this.nowFn() };
    this.state.checkpoints[cp.taskId] = rec;
    this.appendAudit({
      poolId: cp.poolId,
      action: 'checkpoint',
      actor: cp.fromAgentId,
      taskId: cp.taskId,
      detail: `Saved handoff checkpoint (${cp.branch ?? 'unknown'}@${cp.sha ?? 'unknown'}) -> ${cp.toAgentId ?? 'WAIT_QUOTA'}`,
    });
    this.persist();
    return rec;
  }

  getCheckpoint(taskId: string): TaskCheckpointRecord | null {
    return this.state.checkpoints[taskId] ?? null;
  }

  // ---------------- Independent Background Scheduler (Restart-Safe, Non-Blocking)
  startScheduler(): void {
    this.stopScheduler();
    // Immediate fast local-file recompute; defer async CLI/WSL probes so HTTP server startup never blocks
    const now = this.nowFn();
    this.pollLocalFileSourcesSync({}, now, [], () => false);
    this.recomputeAllStates();
    this.persist();
    this.startupTimer = setTimeout(() => {
      this.startupTimer = undefined;
      void this.pollLegitimateSourcesAsync().catch(() => {});
    }, 250);
    this.startupTimer.unref?.();
    this.pollTimer = setInterval(() => {
      void this.pollLegitimateSourcesAsync().catch(() => {});
    }, this.state.config.pollIntervalMs);
    this.pollTimer.unref?.();
    this.scheduleNextWakeup();
  }

  stopScheduler(): void {
    if (this.startupTimer) { clearTimeout(this.startupTimer); this.startupTimer = undefined; }
    if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = undefined; }
    if (this.wakeupTimer) { clearTimeout(this.wakeupTimer); this.wakeupTimer = undefined; }
  }

  private scheduleNextWakeup(): void {
    if (this.wakeupTimer) { clearTimeout(this.wakeupTimer); this.wakeupTimer = undefined; }
    const now = this.nowFn();
    let earliest = Infinity;
    for (const pool of Object.values(this.state.pools)) {
      const target = pool.proactiveHoldUntil ?? pool.resetAt;
      if (target && target > now && (pool.state === 'HOLD' || pool.state === 'HARD_LIMIT')) {
        if (target < earliest) earliest = target;
      }
    }
    if (!Number.isFinite(earliest)) return;
    const delay = Math.min(30 * 60_000, Math.max(500, earliest - now + 250));
    this.wakeupTimer = setTimeout(() => {
      this.wakeupTimer = undefined;
      void (async () => {
        const t = this.nowFn();
        const readyPools: string[] = [];
        for (const pool of Object.values(this.state.pools)) {
          const target = pool.proactiveHoldUntil ?? pool.resetAt;
          if (target && target <= t && (pool.state === 'HOLD' || pool.state === 'HARD_LIMIT')) {
            this.recomputePoolState(pool);
            readyPools.push(pool.poolId);
          }
        }
        // Poll legitimate non-LLM telemetry asynchronously to verify if quota recovered
        await this.pollLegitimateSourcesAsync().catch(() => {});
        for (const pid of readyPools) {
          this.onPoolWakeup?.(pid);
        }
        this.scheduleNextWakeup();
      })();
    }, delay);
    this.wakeupTimer.unref?.();
  }

  getDashboardSnapshot() {
    this.recomputeAllStates();
    const pools = Object.values(this.state.pools).map(p => ({
      ...p,
      minRemainingPct: p.state === 'UNMANAGED' ? null : this.minRemainingPct(p.windows, this.nowFn()),
      checkSource: this.describePoolSource(p.poolId),
      probeGate: p.providerFamily === 'claude' ? this.manualProbeGate(p.poolId) : null,
      overrideActive: Boolean(p.override && p.override.active && this.nowFn() < p.override.expiresAt),
    }));
    const heldPools = pools.filter(p => p.state === 'HOLD' || p.state === 'HARD_LIMIT' || p.state === 'AWAITING_VERIFICATION');
    return {
      version: this.state.version,
      updatedAt: this.state.updatedAt,
      config: this.getConfig(),
      summary: {
        totalPools: pools.length,
        heldCount: heldPools.length,
        unknownOrStaleCount: pools.filter(p => p.state === 'UNKNOWN' || p.state === 'STALE').length,
        dryRun: this.state.config.dryRun,
        pollingInProgress: this.isPolling(),
        activeCriticalTasks: [...this.criticalTasks],
      },
      pools,
      checkpoints: Object.values(this.state.checkpoints),
      leases: Object.values(this.state.leases),
      recentAudit: this.state.auditLog.slice(-40),
    };
  }
}
