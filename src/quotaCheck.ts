/**
 * Manual per-pool quota check (the Owner's "Kiểm tra" button).
 *
 * - Codex, Antigravity and local pools use the same zero-token sources as the poller (QuotaGuardian.checkPool).
 * - Claude reads the statusline snapshot first, which costs zero tokens. Only when the Owner explicitly confirms
 *   does it make ONE minimal real `haiku` run through the Agent SDK and read its `rate_limit_event`. This is
 *   the single sanctioned exception to "no probe calls". It can only be reached from
 *   POST /api/quota-guardian/check/:poolId with `{ probe: true, confirm: 'spend-quota' }` and the office token.
 *   It is gated by a cooldown, a daily cap, and the HARD_LIMIT reset time.
 *   No timer, poller, workflow or adapter calls it.
 */
import { tmpdir } from 'node:os';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { cleanEnv } from './adapters/claudeCode.ts';
import type { QuotaGuardian } from './quotaGuardian.ts';

export type ClaudeProbeRunner = (signal: AbortSignal) => AsyncIterable<any>;

export const PROBE_CONFIRM = 'spend-quota';
const PROBE_TIMEOUT_MS = 90_000;
const PROBE_AGENT = { id: 'claude-cli', provider: 'claude-code' as const, model: 'haiku', baseUrl: null };

/** Smallest real request: haiku, no tools, no settings or CLAUDE.md, no MCP, no saved session, one turn. */
export const sdkClaudeProbeRunner: ClaudeProbeRunner = (signal) => {
  const abortController = new AbortController();
  signal.addEventListener('abort', () => abortController.abort(), { once: true });
  return query({
    prompt: 'Reply with the single word OK.',
    options: {
      model: 'haiku',
      maxTurns: 1,
      tools: [],
      settingSources: [],
      mcpServers: {},
      strictMcpConfig: true,
      persistSession: false,
      permissionMode: 'default',
      systemPrompt: 'Health check. Reply with the single word OK.',
      cwd: tmpdir(),
      env: cleanEnv(),
      abortController,
    },
  }) as AsyncIterable<any>;
};

export interface ProbeGate { allowed: boolean; reason: string; nextAllowedAt: number | null; usedToday: number; dailyCap: number }

export interface CheckResult {
  poolId: string;
  method: 'telemetry' | 'statusline' | 'probe' | 'unsupported';
  supported: boolean;
  source: string;
  updated: boolean;
  costNote: string;
  error: string | null;
  state: string | null;
  minRemainingPct: number | null;
  observedAt: number | null;
  probe?: { rateLimitEvents: number; ok: boolean; costUsd: number | null; tokens: number | null; note: string };
  probeAvailable?: ProbeGate | null;
}

function httpError(status: number, msg: string) {
  const e: any = new Error(msg);
  e.statusCode = status;
  return e;
}

export class QuotaChecker {
  private probing = false;
  constructor(private qg: QuotaGuardian, private runner: ClaudeProbeRunner = sdkClaudeProbeRunner) {}

  async check(poolId: string, opts: { probe?: boolean; confirm?: string; actor?: string } = {}): Promise<CheckResult> {
    const actor = opts.actor ?? 'owner';
    const base = await this.qg.checkPoolAsync(poolId, actor);
    const family = base.pool?.providerFamily;
    const out: CheckResult = {
      poolId,
      method: base.supported ? (family === 'claude' ? 'statusline' : 'telemetry') : 'unsupported',
      supported: base.supported,
      source: base.source,
      updated: base.updated,
      error: base.error,
      costNote: base.supported ? '0 token (official local telemetry)' : 'không hỗ trợ — no official source; no value is guessed',
      state: base.pool?.state ?? null,
      minRemainingPct: base.minRemainingPct,
      observedAt: base.observedAt,
    };
    if (family !== 'claude') return out;

    const gate = this.qg.manualProbeGate(poolId);
    out.probeAvailable = gate;
    const freshStatusline = base.updated && base.pool?.source === 'claude-statusline';
    if (freshStatusline || !opts.probe) {
      if (!freshStatusline) out.costNote = '0 token · no fresh statusline snapshot. The Owner can confirm one minimal haiku run (spends a little quota).';
      return out;
    }
    if (opts.confirm !== PROBE_CONFIRM) throw httpError(400, `Probe spends quota: confirm with { "confirm": "${PROBE_CONFIRM}" }`);
    if (!gate.allowed) throw httpError(429, `Probe not allowed: ${gate.reason}`);
    if (this.probing) throw httpError(409, 'A probe is already running');

    this.probing = true;
    this.qg.reserveManualProbe(poolId, actor); // reserve before spending: concurrent clicks cannot double-spend
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), PROBE_TIMEOUT_MS);
    timer.unref?.();
    let events = 0;
    let ok = false;
    let costUsd: number | null = null;
    let tokens: number | null = null;
    let note = '';
    try {
      for await (const m of this.runner(ac.signal)) {
        if (m?.type === 'rate_limit_event') {
          events++;
          this.qg.observeClaudeRateLimitEvent(PROBE_AGENT, m.rate_limit_info);
        } else if (m?.type === 'assistant' && m.error === 'rate_limit') {
          note = 'rate_limit';
        } else if (m?.type === 'result') {
          ok = m.subtype === 'success' && !m.is_error;
          costUsd = typeof m.total_cost_usd === 'number' ? m.total_cost_usd : null;
          const u = m.usage ?? {};
          tokens = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']
            .reduce((s, k) => s + (Number(u[k]) || 0), 0) || null;
          if (!ok) note = note || String(m.result ?? m.subtype ?? 'error').slice(0, 200);
        }
      }
    } catch (e: any) {
      note = String(e?.message ?? e).slice(0, 200);
    } finally {
      clearTimeout(timer);
      this.probing = false;
    }

    if (ok) {
      // A real successful request after a reset verifies recovery (no-op otherwise).
      this.qg.recordSuccessfulRun(PROBE_AGENT, 'manual-probe');
    } else if (events === 0 && /rate.?limit|usage limit|limit reached|429/i.test(note)) {
      // Rejected without a rate_limit_event: keep the pool held (reactive path, never a retry).
      this.qg.recordReactiveRateLimit(PROBE_AGENT, `manual probe: ${note}`, 60 * 60_000);
    }
    const pool = this.qg.getDashboardSnapshot().pools.find((p: any) => p.poolId === poolId) as any;
    return {
      ...out,
      method: 'probe',
      updated: true,
      error: ok ? null : note || 'probe failed',
      costNote: `1 minimal haiku request${tokens ? ` (~${tokens} tokens${costUsd !== null ? `, $${costUsd.toFixed(4)}` : ''})` : ''}`,
      state: pool?.state ?? null,
      minRemainingPct: pool?.minRemainingPct ?? null,
      observedAt: pool?.observedAt ?? null,
      probe: {
        rateLimitEvents: events,
        ok,
        costUsd,
        tokens,
        note: events ? 'rate_limit_event read' : ok ? 'succeeded; SDK sent no rate_limit_event (no numeric window)' : note,
      },
      probeAvailable: this.qg.manualProbeGate(poolId),
    };
  }
}
