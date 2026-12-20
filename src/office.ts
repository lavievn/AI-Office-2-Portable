// @ts-ignore Presentation data is shared with browser ES modules.
import { presentAgent } from '../public/js/agent-dialogues.js';
// Core Petrichor orchestrator: projects, agents, task queue, dependencies,
// pause/resume/cancel/retry, permission approvals, automatic review handoff, restart persistence.
import { EventEmitter } from 'node:events';
import { ExternalWorkerLeases } from './externalWorkerLeases.ts';
import { channel } from 'node:diagnostics_channel';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { db, repo } from './db.ts';
import { continuousTaskState, getContinuousState, saveContinuousState, requireContinuousAgent, continuousRecordedTokens } from './continuousPolicy.ts';
import type {
  AcceptanceStatus, Agent, AgentAdapter, AgentStatus, AssignTaskOptions, Attachment,
  Department, EventKind, OfficeApi, OfficeEvent, PermissionRequest, PermissionResult,
  Project, Provider, TaskRecord,
} from './types.ts';
import { claudeCodeAdapter } from './adapters/claudeCode.ts';
import { codexAdapter } from './adapters/codex.ts';
import { museAdapter } from './adapters/muse.ts';
import { anthropicChatAdapter, openaiChatAdapter } from './adapters/chat.ts';
import { execFileSync } from 'node:child_process';
import { anthropicToolAgentAdapter, openAiToolAgentAdapter } from './adapters/toolAgent.ts';
import { beginLocalCoderCommandTracking, endLocalCoderCommandTracking, localCoderCommandEscalated } from './localCoderCommandTracker.ts';
import {
  completeExternalJob,
  ExternalWorkerTerminalFailureError,
  emitExternalJobProgress,
  externalWorkerAdapter,
  findActiveExternalJob,
  listActiveExternalJobs,
  markExternalJobClaimed,
} from './adapters/externalWorker.ts';
import { SessionObserver } from './observer.ts';
import { scheduleLocalUnload } from './lmsManager.ts';
import { preferLocalForLightTasks, selectBestAgentForTask, type AgentRouteDecision } from './modelRouter.ts';
import { QuotaGuardian, resolvePoolForAgent, taskRequiresUnityOwner } from './quotaGuardian.ts';

const ADAPTERS: Partial<Record<Provider, AgentAdapter>> = {
  'local-openai': openAiToolAgentAdapter,
  'ollama': openAiToolAgentAdapter,
  'gemini': openAiToolAgentAdapter,
  'openai-agent': openAiToolAgentAdapter,
  'anthropic-agent': anthropicToolAgentAdapter,
  'claude-code': claudeCodeAdapter,
  'codex': codexAdapter,
  'muse': museAdapter,
  'anthropic-chat': anthropicChatAdapter,
  'openai-chat': openaiChatAdapter,
  'external-worker': externalWorkerAdapter,
};

export const PROVIDERS: Provider[] = [
  'local-openai',
  'ollama',
  'gemini',
  'openai-agent',
  'anthropic-agent',
  'claude-code',
  'codex',
  'muse',
  'anthropic-chat',
  'openai-chat',
  'external-worker',
  'observer',
];

const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT ?? 4);
const PERMISSION_TIMEOUT_MS = Number(process.env.PERMISSION_TIMEOUT_MIN ?? 30) * 60_000;
const FAILOVER_COOLDOWN_MS = Number(process.env.FAILOVER_COOLDOWN_MIN ?? 15) * 60_000;
const CODEX_QUOTA_WAIT_MS = Number(process.env.CODEX_QUOTA_WAIT_MIN ?? 150) * 60_000;
const RELAY_RETRY_MS = Math.max(1, Number(process.env.RELAY_RETRY_MIN ?? 5)) * 60_000;
const POOL_EXHAUSTED_COOLDOWN_MS = Math.max(5, Number(process.env.POOL_EXHAUSTED_COOLDOWN_MIN ?? 60)) * 60_000;
const ERROR_COOLDOWN_MS = Number(process.env.ERROR_COOLDOWN_MIN ?? 2) * 60_000;
// 0 = unlimited waits for quota reset (prevents failing queued tasks during 5h+ Codex cooldowns)
const MAX_QUOTA_WAITS = Math.max(0, Number(process.env.MAX_QUOTA_WAITS ?? 0));
const MAX_FAILOVER_HOPS = Math.max(3, Number(process.env.MAX_FAILOVER_HOPS ?? 10));
const MAX_RESUMES = 2;
const DENY_BY_USER = 'Manager denied this tool action.';
const DENY_BY_TIMEOUT = `Permission timed out after ${PERMISSION_TIMEOUT_MS / 60_000} minutes.`;
const MAX_DEPTH = Number(process.env.MAX_DELEGATION_DEPTH ?? 3);
const MAX_QUEUE_PER_AGENT = Number(process.env.MAX_QUEUE_PER_AGENT ?? 10);

/** Detect depleted balance, billing block, or dead API key on a paid pool/relay. */
export function isBillingOrAuthExhaustedError(msg: string): boolean {
  const s = (msg || '').toLowerCase();
  return /\b(401|402)\b/.test(s)
    || (/\b403\b/.test(s) && /balance|credit|quota|billing|payment|insufficient|limit|budget|plan|key|account|token/.test(s))
    || /insufficient[\s_-]*(balance|funds|quota|credit)|remaining\s+\$-|out of credits|payment required|invalid[\s_-]*api[\s_-]*key|incorrect api key|account.*(disabled|suspended|deactivated)/.test(s);
}

/** Detect 5h/weekly quota, rate-limit, balance, billing, network, or provider overload errors eligible for cooldown + defer-to-queue. */
export function isQuotaOrRateLimitError(msg: string): boolean {
  const s = (msg || '').toLowerCase();
  return isBillingOrAuthExhaustedError(s)
    || /\b(429|502|503|504|529)\b/.test(s)
    || /rate[\s_-]*limit|too many requests|quota|usage[\s_-]*limit|hit your.*limit|limit reached|limit resets|resets (?:in|at)|exceeded.*(limit|quota|budget|cost)|daily cost limit|billing|credit|balance|exhausted|overloaded|temporarily unavailable|service unavailable|no available channel|capacity|try again in|econnreset|etimedout|fetch failed|connection error|socket hang up/.test(s);
}

/**
 * Parse reset wait duration from Codex/OpenAI/Gemini quota error text (e.g. "try again in 1h 23m",
 * "resets in 90 minutes", "resets at 2026-11-22T02:00:00Z").
 * - Custom relay/pool with depleted balance/auth uses POOL_EXHAUSTED_COOLDOWN_MIN (default 60m) so we don't hammer $0 keys.
 * - Custom relay with transient 503/overload uses RELAY_RETRY_MIN (default 5m) so Petrichor keeps probing during Codex reset.
 * - Default Codex CLI agents fall back to CODEX_QUOTA_WAIT_MIN (default 150m).
 */
export function parseQuotaWaitMs(msg: string, agentOrProvider?: Pick<Agent, 'provider' | 'baseUrl'> | Provider): number {
  const isCustomRelay = typeof agentOrProvider === 'object' && Boolean(agentOrProvider?.baseUrl);
  if (isCustomRelay) {
    return isBillingOrAuthExhaustedError(msg) ? POOL_EXHAUSTED_COOLDOWN_MS : RELAY_RETRY_MS;
  }
  const provider = typeof agentOrProvider === 'object' ? agentOrProvider?.provider : agentOrProvider;
  const fallback = provider === 'codex' ? CODEX_QUOTA_WAIT_MS : FAILOVER_COOLDOWN_MS;
  const s = String(msg || '');
  const minMs = 60_000;
  const maxMs = 330 * 60_000; // 5.5h ceiling

  // Pattern 1: "in 1h 25m" / "in 2 hours 10 minutes" / "in 45m" / "in 90 min"
  const hm = s.match(/(?:try again|reset(?:s)?|wait|available)\s+(?:in\s+)?(?:(\d+)\s*(?:h|hr|hrs|hour|hours))?\s*(?:(\d+)\s*(?:m|min|mins|minute|minutes))?(?:\s*(\d+)\s*(?:s|sec|secs|second|seconds))?/i);
  if (hm && (hm[1] || hm[2] || hm[3])) {
    const ms = (Number(hm[1] || 0) * 3600 + Number(hm[2] || 0) * 60 + Number(hm[3] || 0)) * 1000;
    if (ms >= 30_000) return Math.min(maxMs, Math.max(minMs, ms + 60_000));
  }

  // Pattern 1b: Claude Code "usage limit reached|1765522800" (epoch seconds)
  const ep = s.match(/limit reached\|(\d{10})\b/i);
  if (ep) {
    const target = Number(ep[1]) * 1000;
    if (target > Date.now()) return Math.min(maxMs, Math.max(minMs, target - Date.now() + 60_000));
  }
  // Pattern 1c: Claude Code "resets 3pm" / "resets at 3:30pm" (local wall clock; next occurrence)
  const wall = s.match(/resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i);
  if (wall) {
    let h = Number(wall[1]) % 12; if (wall[3].toLowerCase() === 'pm') h += 12;
    const d = new Date(); d.setHours(h, Number(wall[2] ?? 0), 0, 0);
    if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
    return Math.min(maxMs, Math.max(minMs, d.getTime() - Date.now() + 60_000));
  }

  // Pattern 2: ISO timestamp like "resets on 2026-11-22T03:15:00Z"
  const iso = s.match(/\b(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)\b/);
  if (iso) {
    const target = Date.parse(iso[1]);
    if (Number.isFinite(target) && target > Date.now()) {
      return Math.min(maxMs, Math.max(minMs, target - Date.now() + 60_000));
    }
  }

  return fallback;
}

const CLOUD_OR_CLI_PROVIDERS = new Set<Provider>(['codex', 'claude-code', 'muse', 'gemini', 'openai-agent', 'anthropic-agent']);

type PendingPerm = PermissionRequest & { resolve: (r: PermissionResult) => void; timer?: NodeJS.Timeout };
type AgentCooldown = { until: number; reason: string };

export class Office extends EventEmitter implements OfficeApi {
  private status = new Map<string, AgentStatus>();
  private running = new Map<string, { task: TaskRecord; abort: AbortController }>();
  private queue: TaskRecord[] = [];
  private perms = new Map<string, PendingPerm>();
  private cooldowns = new Map<string, AgentCooldown>();
  private lastFailureReason = new Map<string, string>();
  private quotaWaits = new Map<string, number>();
  private wakeupTimer?: NodeJS.Timeout;
  private observer: SessionObserver;
  readonly quotaGuardian: QuotaGuardian;

  readonly externalLeases = process.env.EXTERNAL_WORKER_LEASE_AGENTS?.trim()
    ? new ExternalWorkerLeases(db,process.env.EXTERNAL_WORKER_LEASE_AGENTS.split(',').map(s=>s.trim()).filter(Boolean),
      Number(process.env.EXTERNAL_WORKER_MAX_CONCURRENT ?? 1),15*60*1000,Date.now,(taskId,agentId)=>{
        const task=repo.getTask(taskId), agent=repo.getAgent(agentId);
        if (!task || !agent || this.running.has(agentId) || this.getCooldown(agentId) || !this.quotaGuardian.canDispatch(agent,task).allowed)
          throw new Error('Scheduler admission denied');
      },process.env.EXTERNAL_WORKER_ACK_TEST_MODE==='true') : undefined;

  constructor() {
    super();
    this.quotaGuardian = new QuotaGuardian({
      onStateChanged: () => this.emit('changed'),
      onPoolWakeup: (poolId) => {
        if (this.externalLeases) channel('office.external-worker.capacity').publish({db});
        this.emit('changed');
        queueMicrotask(() => this.pump());
        if (poolId) console.log(`⏰ [QuotaGuardian] Wakeup check triggered for pool "${poolId}"`);
      },
    });
    this.observer = new SessionObserver(
      () => repo.listAgents(),
      (agentId) => (kind, text, data) => this.emitEvent(agentId, kind, text, data),
      (agentId, s) => this.setStatus(agentId, s),
    );
    this.observer.start();
    this.ensurePeerAgents();
    this.quotaGuardian.syncAgents(repo.listAgents());
    this.quotaGuardian.startScheduler();
    this.on('task-finished',()=>{if(this.externalLeases) channel('office.external-worker.capacity').publish({db});});
    this.resumeInterrupted();
    this.housekeeping();
  }

  /** Auto-register Antigravity (Neon) as an equal Peer Co-Lead agent alongside Codex (PM) unless disabled. */
  private ensurePeerAgents() {
    if (/^(0|false|no|off)$/i.test(process.env.ANTIGRAVITY_PEER_ENABLED ?? '1')) return;
    if (repo.getAgent('neon')) return;
    const depts = repo.listDepartments();
    const mgmtDept = depts.find(d => d.id === 'management')?.id ?? depts[0]?.id ?? 'management';
    const hasDev = Boolean(repo.getAgent('dev'));
    repo.insertAgent({
      id: 'neon',
      name: 'Antigravity (Neon)',
      role: 'Peer Co-Lead, Architect & Unity Coder (Equal to PM/Codex)',
      departmentId: mgmtDept,
      projectId: null,
      provider: 'external-worker',
      model: 'antigravity-local',
      baseUrl: null,
      cwd: null,
      systemPrompt: 'Equal Peer Co-Lead alongside Codex (PM/Dev). Claims, shares, reviews, and interleaves tasks via Petrichor MCP Bridge or REST API.',
      permissionMode: 'bypassPermissions',
      allowedTools: null,
      maxSteps: 25,
      maxCostUsd: null,
      inputPricePer1M: null,
      outputPricePer1M: null,
      fallbackAgentId: hasDev ? 'dev' : null,
      sessionId: null,
      createdAt: Date.now(),
    });
    this.emitEvent('neon', 'system', '🟣 Registered Antigravity (Neon) as Peer Co-Lead (equal to Codex PM/Dev)');
  }

  /** Recover queued or interrupted tasks after server restart */
  private resumeInterrupted() {
    this.externalLeases?.recover();
    const tasks = repo.interruptedTasks();
    let resumed = 0;
    for (const t of tasks) {
      const agent = repo.getAgent(t.agentId);
      if (!agent || agent.provider === 'observer') {
        t.status = 'failed';
        t.error = 'Assigned agent no longer exists or is observer-only';
        t.result = t.error;
        t.finishedAt = Date.now();
        repo.updateTask(t);
        continue;
      }
      if (this.externalLeases?.manages(t.agentId)) {
        // Do not requeue, resume or execute uncertain external work after restart.
        if (t.status === 'queued') this.queue.push(t);
        continue;
      }
      // An external-worker task that was only parked in the inbox never executed: a restart is not a resume.
      const parkedOnly = agent.provider === 'external-worker' && !this.wasExternallyClaimed(t.id);
      if (t.status === 'running' && parkedOnly) {
        this.emitEvent(t.agentId, 'system', 'Server restarted — inbox task was never claimed, re-parked without counting a resume', { taskId: t.id }, t.id);
      } else if (t.status === 'running') {
        t.resumes = (t.resumes ?? 0) + 1;
        if (t.resumes > MAX_RESUMES) {
          t.status = 'failed';
          t.error = `Server restarted ${MAX_RESUMES} times while executing this task — stopped to prevent infinite loops.`;
          t.result = t.error;
          t.finishedAt = Date.now();
          repo.updateTask(t);
          this.emitEvent(t.agentId, 'error', t.error, { taskId: t.id }, t.id);
          continue;
        }
        this.emitEvent(t.agentId, 'system', `Server restarted mid-task — resuming (attempt ${t.resumes})`, { taskId: t.id }, t.id);
      }
      t.status = 'queued';
      repo.updateTask(t);
      this.queue.push(t);
      this.setStatus(t.agentId, 'queued');
      resumed++;
    }
    if (resumed) console.log(`Resumed ${resumed} pending task(s) from SQLite`);
    const autoRequeue = !/^(0|false|no|off)$/i.test(process.env.AUTO_REQUEUE_QUOTA_FAILED_ON_BOOT ?? '1');
    if (autoRequeue) {
      const recovered = this.requeueQuotaFailedTasks(24);
      if (recovered.length) {
        console.log(`♻️ Auto-requeued ${recovered.length} quota/balance-failed task(s) back to queue`);
      }
    }
    queueMicrotask(() => this.pump());
  }

  private housekeeping() {
    const run = () => {
      try {
        repo.pruneEvents(Number(process.env.KEEP_EVENTS_PER_AGENT ?? 2000));
        repo.backup();
      } catch (e) {
        console.warn('[housekeeping]', e);
      }
    };
    setTimeout(run, 3000);
    setInterval(run, 60 * 60_000).unref();
  }

  // ---------------- Status & Events
  getStatus(agentId: string): AgentStatus {
    return this.status.get(agentId) ?? (repo.getAgent(agentId)?.provider === 'observer' ? 'offline' : 'idle');
  }

  private setStatus(agentId: string, s: AgentStatus) {
    if (this.status.get(agentId) === s) return;
    this.status.set(agentId, s);
    this.emit('status', { agentId, status: s });
  }

  emitEvent(agentId: string, kind: EventKind, text: string, data?: unknown, taskId?: string | null) {
    const ev: OfficeEvent = {
      agentId,
      taskId: taskId ?? null,
      ts: Date.now(),
      kind,
      text: text.length > 4000 ? text.slice(0, 4000) + '…' : text,
      data,
    };
    ev.id = repo.insertEvent(ev);
    this.emit('event', ev);
  }

  getCooldown(agentId: string): AgentCooldown | null {
    const cd = this.cooldowns.get(agentId);
    if (!cd) return null;
    if (Date.now() >= cd.until) {
      this.cooldowns.delete(agentId);
      return null;
    }
    return cd;
  }

  clearCooldown(agentId: string) {
    if (this.cooldowns.delete(agentId)) {
      if (this.externalLeases) channel('office.external-worker.capacity').publish({db});
      this.emitEvent(agentId, 'system', 'Quota/rate-limit cooldown cleared manually');
      this.emit('changed');
      queueMicrotask(() => this.pump());
    }
  }

  private scheduleCooldownWakeup() {
    if (this.wakeupTimer) {
      clearTimeout(this.wakeupTimer);
      this.wakeupTimer = undefined;
    }
    const now = Date.now();
    let earliest = Infinity;
    for (const [id, cd] of this.cooldowns.entries()) {
      if (cd.until <= now) {
        this.cooldowns.delete(id);
      } else if (cd.until < earliest) {
        earliest = cd.until;
      }
    }
    if (!Number.isFinite(earliest)) return;
    // Cap individual setTimeout to 30m chunks to stay well under Node 32-bit timer limits and refresh cleanly
    const delay = Math.min(30 * 60_000, Math.max(500, earliest - now + 250));
    this.wakeupTimer = setTimeout(() => {
      this.wakeupTimer = undefined;
      if (this.externalLeases) channel('office.external-worker.capacity').publish({db});
      const t = Date.now();
      let woke = 0;
      for (const [id, cd] of this.cooldowns.entries()) {
        if (cd.until <= t) {
          this.cooldowns.delete(id);
          this.emitEvent(id, 'system', 'Quota/cooldown reset reached — resuming queued tasks');
          woke++;
        }
      }
      if (woke > 0) {
        this.emit('changed');
        this.pump();
      }
      this.scheduleCooldownWakeup();
    }, delay).unref();
  }

  private setCooldown(agentId: string, reason: string, durationMs = FAILOVER_COOLDOWN_MS, kind: 'quota' | 'error' = 'quota') {
    const until = Date.now() + durationMs;
    this.cooldowns.set(agentId, { until, reason });
    const mins = Math.max(1, Math.round(durationMs / 60_000));
    this.emitEvent(
      agentId,
      'system',
      `Agent placed on ${mins}m cooldown due to ${kind === 'quota' ? 'quota/rate limit' : 'runtime/provider error'}`,
      { until, reason, kind },
    );

    // If a default-account Codex CLI agent hits the shared ChatGPT Plus/Pro 5h quota pool,
    // also place sibling default-account Codex agents on the same cooldown so queued tasks
    // wait cleanly for the reset (or fail over to a non-Codex / custom-relay agent if available).
    const origin = repo.getAgent(agentId);
    if (kind === 'quota' && origin) {
      this.quotaGuardian.recordReactiveRateLimit(origin, reason, durationMs, isBillingOrAuthExhaustedError(reason));
      const originPoolId = resolvePoolForAgent(origin).poolId;
      // Only propagate cooldown to sibling agents that genuinely share the SAME quota pool
      // (e.g. claude-desktop + claude-cli, or Codex agents without isolated CODEX_HOME).
      for (const peer of repo.listAgents()) {
        if (peer.id !== agentId && resolvePoolForAgent(peer).poolId === originPoolId) {
          const cur = this.cooldowns.get(peer.id);
          if (!cur || cur.until < until) {
            this.cooldowns.set(peer.id, { until, reason: `Shared pool ${originPoolId} quota (${origin.id}): ${reason}` });
          }
        }
      }
    }
    this.scheduleCooldownWakeup();
  }

  private resolveHealthyFallback(fromAgentId: string, tried: Set<string>): Agent | null {
    const origin = repo.getAgent(fromAgentId);
    // 1. Follow explicit fallbackAgentId chain first
    let cur = origin;
    const visited = new Set<string>([fromAgentId]);
    for (let hop = 0; hop < MAX_FAILOVER_HOPS && cur?.fallbackAgentId; hop++) {
      const nextId = cur.fallbackAgentId;
      if (visited.has(nextId)) break;
      visited.add(nextId);
      const candidate = repo.getAgent(nextId);
      if (!candidate || candidate.provider === 'observer' || !ADAPTERS[candidate.provider]) break;
      if (['local-coder', 'local-reviewer'].includes(candidate.id) && !preferLocalForLightTasks()) break;
      if (!tried.has(candidate.id) && !this.getCooldown(candidate.id)) {
        if (origin && this.quotaGuardian.sharesQuotaPool(origin, candidate)) {
          cur = candidate;
          continue;
        }
        if (this.quotaGuardian.canDispatch(candidate).allowed) {
          return candidate;
        }
      }
      cur = candidate;
    }

    // 2. Smart capability-matched peer fallback if explicit chain is unset or unavailable
    if (!origin) return null;
    const needsWrite = origin.permissionMode !== 'plan';
    const originIsCloud = CLOUD_OR_CLI_PROVIDERS.has(origin.provider);
    const candidates = repo.listAgents().filter(a => {
      if (a.id === origin.id || tried.has(a.id)) return false;
      if (['local-coder', 'local-reviewer'].includes(a.id) && !preferLocalForLightTasks()) return false;
      if (a.provider === 'observer' || !ADAPTERS[a.provider]) return false;
      if (this.getCooldown(a.id)) return false;
      if (this.quotaGuardian.sharesQuotaPool(origin, a)) return false;
      if (!this.quotaGuardian.canDispatch(a).allowed) return false;
      if (needsWrite && a.permissionMode === 'plan') return false;
      // Never auto-downgrade a cloud/CLI coder to a tiny local model unless explicitly configured in fallbackAgentId
      if (originIsCloud && needsWrite && !CLOUD_OR_CLI_PROVIDERS.has(a.provider)) return false;
      return true;
    });
    if (!candidates.length) return null;

    // Rank: same department + cloud/CLI first, then idle before busy
    candidates.sort((a, b) => {
      const score = (x: Agent) =>
        (x.departmentId === origin.departmentId ? 4 : 0)
        + (CLOUD_OR_CLI_PROVIDERS.has(x.provider) ? 2 : 0)
        + (!this.running.has(x.id) ? 1 : 0);
      return score(b) - score(a);
    });
    return candidates[0] ?? null;
  }

  snapshot() {
    const tasks = repo.listTasks(undefined, 100);
    const now = Date.now();
    const agents = repo.listAgents().map(a => {
      const cd = this.getCooldown(a.id);
      const grant=this.externalLeases?.describe(a.id);
      return {
        ...presentAgent(a),
        status: this.externalLeases?.manages(a.id)
          ? (grant ? (grant.executing?'working':'waiting') : this.queue.some(t=>t.agentId===a.id && repo.getTask(t.id)?.status==='queued')?'queued':'idle') : this.getStatus(a.id),
        currentTask: this.externalLeases?.manages(a.id) ? (grant?repo.getTask(grant.taskId)??null:null) : this.running.get(a.id)?.task ?? null,
        queued: this.queue.filter(t => t.agentId === a.id && repo.getTask(t.id)?.status==='queued').length,
        cooldownUntil: cd?.until ?? null,
        cooldownReason: cd?.reason ?? null,
      };
    });
    const cooling = agents.filter(a => a.cooldownUntil && a.cooldownUntil > now);
    const nextWakeupAt = cooling.length ? Math.min(...cooling.map(a => a.cooldownUntil!)) : null;
    return {
      departments: repo.listDepartments(),
      projects: repo.listProjects(),
      agents,
      tasks,
      permissions: [...this.perms.values()].map(({ resolve: _r, timer: _t, ...p }) => p),
      feed: repo.recentEvents(40),
      quotaHold: {
        active: this.activeCount() === 0 && cooling.length > 0 && this.queue.length > 0,
        nextWakeupAt,
        waitingTasks: this.queue.length,
      },
      limits: {
        maxConcurrent: MAX_CONCURRENT,
        activeRunning: this.activeCount(),
        maxDepth: MAX_DEPTH,
        maxQueuePerAgent: MAX_QUEUE_PER_AGENT,
      },
    };
  }

  // ---------------- Projects
  getProject(id: string) {
    return repo.getProject(id);
  }

  createProject(input: Partial<Project> & { name: string; workspacePath: string }): Project {
    if (!input.name?.trim()) throw new Error('Project name is required');
    if (!input.workspacePath?.trim()) throw new Error('Workspace path is required');
    const now = Date.now();
    const p: Project = {
      id: input.id || slug(input.name) + '-' + randomUUID().slice(0, 4),
      name: input.name.trim(),
      description: (input.description ?? '').trim(),
      workspacePath: input.workspacePath.trim(),
      repoUrl: input.repoUrl?.trim() || null,
      docs: input.docs ?? null,
      createdAt: now,
      updatedAt: now,
    };
    mkdirSync(resolve(p.workspacePath), { recursive: true });
    repo.insertProject(p);
    this.emit('changed');
    return p;
  }

  updateProject(id: string, patch: Partial<Project>): Project {
    const cur = repo.getProject(id);
    if (!cur) throw new Error('Project not found');
    const next: Project = {
      ...cur,
      ...patch,
      id: cur.id,
      createdAt: cur.createdAt,
      updatedAt: Date.now(),
    };
    mkdirSync(resolve(next.workspacePath), { recursive: true });
    repo.updateProject(next);
    this.emit('changed');
    return next;
  }

  deleteProject(id: string) {
    repo.deleteProject(id);
    this.emit('changed');
  }

  // ---------------- Agents & Departments
  createAgent(input: Partial<Agent> & { name: string; departmentId: string; provider: Provider }): Agent {
    if (!PROVIDERS.includes(input.provider)) throw new Error(`Invalid provider: ${input.provider}`);
    const depts = repo.listDepartments();
    const deptId = depts.some(d => d.id === input.departmentId) ? input.departmentId : (depts[0]?.id ?? 'management');
    const newId = input.id || slug(input.name) + '-' + randomUUID().slice(0, 4);
    const fallbackAgentId = input.fallbackAgentId && input.fallbackAgentId !== newId ? input.fallbackAgentId : null;
    const isLocal = input.provider === 'local-openai' || input.provider === 'ollama';
    const a: Agent = {
      id: newId,
      name: input.name.trim(),
      role: (input.role ?? '').trim(),
      departmentId: deptId,
      projectId: input.projectId || null,
      provider: input.provider,
      model: input.model || null,
      baseUrl: input.baseUrl || null,
      cwd: input.cwd || null,
      systemPrompt: input.systemPrompt || null,
      permissionMode: input.permissionMode || 'default',
      allowedTools: Array.isArray(input.allowedTools) ? input.allowedTools : null,
      maxSteps: input.maxSteps ? Number(input.maxSteps) : (isLocal ? 12 : 16),
      maxCostUsd: input.maxCostUsd !== undefined && input.maxCostUsd !== null && input.maxCostUsd !== ('' as any) ? Number(input.maxCostUsd) : null,
      inputPricePer1M: input.inputPricePer1M !== undefined && input.inputPricePer1M !== null && input.inputPricePer1M !== ('' as any) ? Number(input.inputPricePer1M) : null,
      outputPricePer1M: input.outputPricePer1M !== undefined && input.outputPricePer1M !== null && input.outputPricePer1M !== ('' as any) ? Number(input.outputPricePer1M) : null,
      fallbackAgentId,
      sessionId: input.sessionId || null,
      createdAt: Date.now(),
    };
    repo.insertAgent(a);
    this.emitEvent(a.id, 'system', `Agent "${a.name}" (${a.role || a.provider}) created`);
    this.emit('changed');
    return a;
  }

  updateAgent(id: string, patch: Partial<Agent>): Agent {
    const cur = repo.getAgent(id);
    if (!cur) throw new Error('Agent not found');
    if (patch.provider && !PROVIDERS.includes(patch.provider)) throw new Error(`Invalid provider: ${patch.provider}`);
    const nextFallback = patch.fallbackAgentId !== undefined
      ? (patch.fallbackAgentId && patch.fallbackAgentId !== id ? patch.fallbackAgentId : null)
      : (cur.fallbackAgentId ?? null);
    const normNum = (val: unknown, fallback: number | null | undefined): number | null => {
      if (val === undefined) return fallback ?? null;
      if (val === null || val === '') return null;
      const n = Number(val);
      return Number.isFinite(n) && n >= 0 ? n : null;
    };
    const next: Agent = {
      ...cur,
      ...patch,
      id: cur.id,
      fallbackAgentId: nextFallback,
      maxCostUsd: normNum(patch.maxCostUsd, cur.maxCostUsd),
      inputPricePer1M: normNum(patch.inputPricePer1M, cur.inputPricePer1M),
      outputPricePer1M: normNum(patch.outputPricePer1M, cur.outputPricePer1M),
      createdAt: cur.createdAt,
    };
    repo.updateAgent(next);
    if (patch.sessionId !== undefined) this.observer.forget(id);
    this.emit('changed');
    return next;
  }

  deleteAgent(id: string) {
    this.stopAgent(id);
    this.queue = this.queue.filter(t => t.agentId !== id);
    repo.deleteAgent(id);
    this.status.delete(id);
    this.observer.forget(id);
    this.emit('changed');
  }

  resetSession(id: string) {
    repo.clearChat(id);
    this.updateAgent(id, { sessionId: null });
    this.emitEvent(id, 'system', 'Session & conversation memory cleared');
  }

  upsertDepartment(d: Department) {
    repo.upsertDepartment(d);
    this.emit('changed');
  }

  // ---------------- OfficeApi
  listStaff() {
    const depts = repo.listDepartments();
    return repo.listAgents().map(a => ({
      id: a.id,
      name: a.name,
      role: a.role,
      departmentId: a.departmentId,
      provider: a.provider,
      model: a.model,
      department: depts.find(d => d.id === a.departmentId)?.name ?? a.departmentId,
      status: this.getStatus(a.id),
    }));
  }

  getTask(id: string) {
    return repo.getTask(id);
  }

  /** Preview or select the optimal healthy agent/model tier for a task to optimize quota & cost. */
  routeTask(
    title: string,
    prompt: string,
    opts?: { allowExternalPeer?: boolean; fallbackAgentId?: string; candidateIds?: readonly string[] },
  ): AgentRouteDecision {
    const now = Date.now();
    const views = repo.listAgents().filter(agent => !opts?.candidateIds || opts.candidateIds.includes(agent.id)).map(agent => {
      const cd = this.cooldowns.get(agent.id);
      const cooldownUntil = cd && cd.until > now ? cd.until : null;
      return {
        agent,
        status: this.getStatus(agent.id),
        queued: this.queue.filter(t => t.agentId === agent.id).length,
        cooldownUntil,
      };
    });
    return selectBestAgentForTask(views, title, prompt, opts);
  }

  assignTask(
    toAgentId: string,
    prompt: string,
    fromAgentId?: string,
    parentTaskId?: string,
    attachments: Attachment[] = [],
    opts: AssignTaskOptions = {},
  ): TaskRecord {
    if (!prompt.trim() && !attachments.length) throw new Error('Task prompt cannot be empty');
    if (!prompt.trim()) prompt = 'Inspect the attached files.';

    const parent = parentTaskId ? repo.getTask(parentTaskId) : undefined;
    const rootPolicy = getContinuousState(opts.projectId);
    const policy = continuousTaskState(parent) || (rootPolicy && fromAgentId === `continuous:${rootPolicy.runId}` ? rootPolicy : null);
    if (policy) {
      requireContinuousAgent(policy, toAgentId);
      if (opts.projectId && opts.projectId !== policy.projectId) throw new Error('Continuous task project cannot change');
      opts = { ...opts, projectId: policy.projectId };
      if (parent) {
        const automaticReview = parent.reviewerAgentId === toAgentId && opts.title?.startsWith('Review:') && !opts.workKey;
        if (automaticReview) opts.dispatchKey = `continuous:${policy.runId}:review:${parent.id}`;
        else {
          const attempt = opts.attempt ?? 1;
          if (!opts.workKey?.trim() || opts.workKey.length > 160 || !Number.isInteger(attempt) || attempt < 1 || attempt > 3) throw new Error('Continuous task requires a stable workKey and attempt 1..3 (max two repairs)');
          if (attempt > 1) {
            const prior = repo.getDispatchReceipt(`continuous:${policy.runId}:work:${opts.workKey}:attempt:${attempt - 1}`);
            const previous = prior ? repo.getTask(prior.taskId) : undefined;
            if (!previous || !['done', 'failed'].includes(previous.status) || previous.accepted === 'approved') throw new Error('Repair requires the preceding completed, unaccepted attempt');
          }
          if (parent.agentId !== policy.leadAgentId) throw new Error('Only Claude Lead dispatches continuous work');
          if (toAgentId === policy.leadAgentId) throw new Error('Lead cannot delegate a planning task to itself');
          opts.dispatchKey = `continuous:${policy.runId}:work:${opts.workKey}:attempt:${attempt}`;
          if (toAgentId !== policy.reviewerAgentId) opts.reviewerAgentId ??= policy.reviewerAgentId;
        }
      }
      if (opts.reviewerAgentId) requireContinuousAgent(policy, opts.reviewerAgentId);
    }
    const fingerprint = createHash('sha256').update(JSON.stringify({ toAgentId, prompt, projectId: opts.projectId, reviewerAgentId: opts.reviewerAgentId,
      ...(opts.dispatchKey?.startsWith('oauth:') ? { title: opts.title } : {}) })).digest('hex');
    if (opts.dispatchKey) {
      const receipt = repo.getDispatchReceipt(opts.dispatchKey);
      if (receipt) {
        if (receipt.fingerprint !== fingerprint) throw new Error('Dispatch key reused for a different request');
        const existing = repo.getTask(receipt.taskId);
        if (!existing) throw new Error('Dispatch receipt task missing; reconciliation required');
        return existing;
      }
    }
    if (policy && repo.listTasks({ projectId: policy.projectId }, 1000).filter(t => continuousTaskState(t)?.runId === policy.runId).length >= policy.maxTasks) throw new Error('Continuous task limit reached');

    let routeDecision: AgentRouteDecision | null = null;
    const rawTarget = (toAgentId ?? '').trim();
    if (!rawTarget || /^(auto|smart)$/i.test(rawTarget)) {
      routeDecision = this.routeTask(opts.title?.trim() || '', prompt);
      toAgentId = routeDecision.agentId;
    }

    const agent = repo.getAgent(toAgentId);
    if (!agent) throw new Error(`Agent "${toAgentId}" not found`);
    if (['local-coder', 'local-reviewer'].includes(agent.id) && !preferLocalForLightTasks()) {
      throw new Error('Local coding agents remain experimental until benchmark acceptance and explicit opt-in');
    }
    if (agent.provider === 'observer') throw new Error(`${agent.name} is observer-only and cannot execute tasks`);
    if (attachments.length > 10) throw new Error('Maximum 10 attachments per task');

    const depth = parent ? parent.depth + 1 : 0;
    if (depth > MAX_DEPTH) throw new Error(`Maximum delegation depth (${MAX_DEPTH}) exceeded — stopped to prevent loops`);
    if (this.queue.filter(t => t.agentId === toAgentId).length >= MAX_QUEUE_PER_AGENT) {
      throw new Error(`Agent "${agent.name}" queue is full (max ${MAX_QUEUE_PER_AGENT})`);
    }
    if (opts.reviewerAgentId && !repo.getAgent(opts.reviewerAgentId)) {
      throw new Error(`Reviewer agent "${opts.reviewerAgentId}" not found`);
    }

    const projectId = opts.projectId ?? parent?.projectId ?? agent.projectId ?? repo.listProjects()[0]?.id ?? null;

    const t: TaskRecord = {
      id: randomUUID(),
      title: opts.title?.trim() || prompt.trim().slice(0, 80),
      projectId,
      agentId: toAgentId,
      fromAgentId: fromAgentId ?? opts.fromAgentId ?? null,
      parentTaskId: parentTaskId ?? opts.parentTaskId ?? null,
      dependsOn: opts.dependsOn || null,
      reviewerAgentId: opts.reviewerAgentId || null,
      reviewTaskId: null,
      depth,
      prompt,
      attachments: attachments.length ? attachments : undefined,
      status: 'queued',
      result: null,
      error: null,
      outputFiles: [],
      toolCalls: 0,
      accepted: 'pending',
      createdAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      resumes: 0,
      originalAgentId: toAgentId,
      needsReview: false,
      reviewReason: null,
    };
    const managed = this.externalLeases?.manages(toAgentId);
    if (managed) db.exec('BEGIN IMMEDIATE');
    try {
      if (opts.dispatchKey) repo.insertTaskOnce(t, opts.dispatchKey, fingerprint);
      else repo.insertTask(t);
      if (managed) { this.externalLeases!.enqueue(t.id); db.exec('COMMIT'); }
    } catch(error) { if (managed) db.exec('ROLLBACK'); throw error; }
    this.queue.push(t);
    // Assignment is durable now, even while another task occupies this worker.
    if ((agent.id === 'nhang' || managed) && agent.provider === 'external-worker' && projectId) {
      channel('office.external-worker.assigned').publish({ db, agentId:agent.id, projectId, taskId:t.id });
    }

    if (routeDecision) {
      this.emitEvent(
        toAgentId,
        'system',
        `🎯 [Smart Router] tier=${routeDecision.tier} -> ${toAgentId} (${agent.provider}${agent.model ? `/${agent.model}` : ''}) · ${routeDecision.reason}`,
        { taskId: t.id, routeDecision },
        t.id,
      );
    }

    const fromLabel = fromAgentId ? (repo.getAgent(fromAgentId)?.name ?? fromAgentId) : 'Manager';
    this.emitEvent(
      toAgentId,
      'task',
      `${fromLabel} assigned: ${t.title}${t.dependsOn ? ` (depends on ${t.dependsOn.slice(0, 8)})` : ''}`,
      { taskId: t.id, projectId, fromAgentId, dependsOn: t.dependsOn },
      t.id,
    );
    if (!this.running.has(toAgentId)) this.setStatus(toAgentId, 'queued');
    this.emit('changed');
    queueMicrotask(() => this.pump());
    return t;
  }

  // ---------------- Task Lifecycle Controls (Pause, Resume, Cancel, Retry, Accept)
  /**
   * Re-route currently queued tasks (e.g. stacked on Codex `dev` / `dev-api`) to healthy
   * GPT / Claude / API Pool agents so separate model quotas are utilized immediately.
   */
  rerouteQueuedTasks(opts?: { fromAgentIds?: string[]; targetAgentId?: string; preferredFamily?: 'claude' | 'gpt' | null }) {
    const fromSet = opts?.fromAgentIds?.length
      ? new Set(opts.fromAgentIds.map(s => s.toLowerCase()))
      : new Set(['dev', 'dev-api', 'pm']);
    const moved: Array<{ taskId: string; title: string; fromAgentId: string; toAgentId: string; reason: string }> = [];

    for (const task of this.queue) {
      if (this.externalLeases?.manages(task.agentId)) continue;
      if (continuousTaskState(task)) continue;
      if (task.status !== 'queued') continue;
      if (opts?.fromAgentIds?.length && !fromSet.has(task.agentId.toLowerCase())) continue;

      const tag = opts?.preferredFamily ? ` [model:${opts.preferredFamily}]` : '';
      if (tag && !/\[(?:model|prefer)\s*:/i.test(task.prompt)) {
        task.prompt = `${tag}\n${task.prompt}`;
      }

      let nextAgentId = opts?.targetAgentId?.trim() || '';
      let reason = 'Explicit target agent override';
      if (!nextAgentId || /^(auto|smart|pool)$/i.test(nextAgentId)) {
        const decision = this.routeTask(task.title ?? '', task.prompt);
        nextAgentId = decision.agentId;
        reason = decision.reason;
      }

      if (!nextAgentId || nextAgentId === task.agentId) continue;
      const targetAgent = repo.getAgent(nextAgentId);
      if (!targetAgent || targetAgent.provider === 'observer' || this.externalLeases?.manages(targetAgent.id)) continue;

      const prevAgentId = task.agentId;
      task.agentId = targetAgent.id;
      repo.updateTask(task);
      moved.push({
        taskId: task.id,
        title: task.title ?? task.id.slice(0, 8),
        fromAgentId: prevAgentId,
        toAgentId: targetAgent.id,
        reason,
      });
      this.emitEvent(
        targetAgent.id,
        'task',
        `🎯 [Quota Rebalance] Re-routed queued task ${task.id.slice(0, 8)} from "${prevAgentId}" -> "${targetAgent.id}" (${targetAgent.provider}${targetAgent.model ? `/${targetAgent.model}` : ''}): ${task.title}`,
        { taskId: task.id, fromAgentId: prevAgentId, reason },
        task.id,
      );
      if (!this.running.has(targetAgent.id)) this.setStatus(targetAgent.id, 'queued');
      if (!this.running.has(prevAgentId) && !this.queue.some(t => t.agentId === prevAgentId)) {
        this.setStatus(prevAgentId, 'idle');
      }
    }

    if (moved.length) {
      this.emit('changed');
      queueMicrotask(() => this.pump());
    }
    return { ok: true, count: moved.length, moved };
  }

  pauseTask(taskId: string): TaskRecord {
    const idx = this.queue.findIndex(t => t.id === taskId);
    if (idx < 0) throw new Error('Only queued tasks can be paused safely (use Cancel/Stop for running tasks)');
    const [task] = this.queue.splice(idx, 1);
    task.status = 'paused';
    repo.updateTask(task);
    this.emitEvent(task.agentId, 'system', `Task ${task.id.slice(0, 8)} paused`, { taskId: task.id }, task.id);
    if (!this.running.has(task.agentId) && !this.queue.some(t => t.agentId === task.agentId)) {
      this.setStatus(task.agentId, 'idle');
    }
    this.emit('changed');
    return task;
  }

  resumeTask(taskId: string): TaskRecord {
    const task = repo.getTask(taskId);
    if (!task) throw new Error('Task not found');
    if (task.status !== 'paused') throw new Error(`Task is "${task.status}", not paused`);
    task.status = 'queued';
    repo.updateTask(task);
    this.queue.push(task);
    this.emitEvent(task.agentId, 'system', `Task ${task.id.slice(0, 8)} resumed`, { taskId: task.id }, task.id);
    if (!this.running.has(task.agentId)) this.setStatus(task.agentId, 'queued');
    this.emit('changed');
    queueMicrotask(() => this.pump());
    return task;
  }

  cancelTask(taskId: string): TaskRecord {
    const qIdx = this.queue.findIndex(t => t.id === taskId);
    if (qIdx >= 0) {
      const [task] = this.queue.splice(qIdx, 1);
      task.status = 'cancelled';
      task.error = 'Cancelled by user';
      task.finishedAt = Date.now();
      repo.updateTask(task);
      this.emitEvent(task.agentId, 'system', `Task ${task.id.slice(0, 8)} cancelled`, { taskId: task.id }, task.id);
      if (!this.running.has(task.agentId) && !this.queue.some(t => t.agentId === task.agentId)) {
        this.setStatus(task.agentId, 'idle');
      }
      this.emit('changed');
      // Queued tasks never reach execute()'s finish path: tell listeners (orchestration) the task ended.
      this.emit('task-finished', { task, agent: repo.getAgent(task.agentId) });
      return task;
    }

    const stored = repo.getTask(taskId);
    if (!stored) throw new Error('Task not found');
    if (stored.status === 'paused') {
      stored.status = 'cancelled';
      stored.error = 'Cancelled by user';
      stored.finishedAt = Date.now();
      repo.updateTask(stored);
      this.emit('changed');
      this.emit('task-finished', { task: stored, agent: repo.getAgent(stored.agentId) });
      return stored;
    }

    const active = this.running.get(stored.agentId);
    if (active && active.task.id === taskId) {
      active.abort.abort();
      for (const p of this.perms.values()) if (p.agentId === stored.agentId) this.resolvePermission(p.id, false);
      return active.task;
    }
    throw new Error(`Task "${taskId}" cannot be cancelled in state "${stored.status}"`);
  }

  retryTask(taskId: string): TaskRecord {
    const old = repo.getTask(taskId);
    if (!old) throw new Error('Task not found');
    if (this.externalLeases?.manages(old.agentId) && db.prepare("SELECT 1 FROM external_worker_leases WHERE task_id=? AND state IN ('active','recovery')").get(old.id)) throw new Error('Reconcile previous external execution before retry');
    if (continuousTaskState(old)) throw new Error('Continuous retries use Lead work_key and explicit attempt, max two repairs');
    if (old.status === 'running' || old.status === 'queued') {
      throw new Error(`Task is already ${old.status}`);
    }
    return this.assignTask(old.agentId, old.prompt, old.fromAgentId ?? undefined, old.parentTaskId ?? undefined, old.attachments ?? [], {
      title: old.title ? `${old.title} (retry)` : undefined,
      projectId: old.projectId,
      dependsOn: old.dependsOn && repo.getTask(old.dependsOn)?.status === 'done' ? null : old.dependsOn,
      reviewerAgentId: old.reviewerAgentId,
    });
  }

  acceptTask(taskId: string, accepted: AcceptanceStatus, note?: string): TaskRecord {
    const task = repo.getTask(taskId);
    if (!task) throw new Error('Task not found');
    task.accepted = accepted;
    task.acceptanceNote = note?.trim() || null;
    if (accepted === 'approved' || accepted === 'rejected') {
      task.needsReview = false;
    }
    repo.updateTask(task);
    this.emitEvent(task.agentId, 'system', `Task ${task.id.slice(0, 8)} marked ${accepted}${note ? `: ${note}` : ''}`, { taskId }, taskId);
    this.emit('changed');
    return task;
  }

  /** Clear the needsReview reminder flag once the user has inspected/resolved a flagged technical failure. */
  acknowledgeTaskReview(taskId: string): TaskRecord {
    const task = repo.getTask(taskId);
    if (!task) throw new Error('Task not found');
    task.needsReview = false;
    repo.updateTask(task);
    this.emitEvent(task.agentId, 'system', `Review reminder dismissed for task ${task.id.slice(0, 8)}`, { taskId }, taskId);
    this.emit('changed');
    return task;
  }

  /**
   * Re-queue recent `failed` tasks whose failure was caused by quota/balance/overload/provider outage
   * (never touches real technical/permission/review failures). Re-anchors each task to its original primary agent.
   */
  requeueQuotaFailedTasks(maxAgeHours = 48): TaskRecord[] {
    const cutoff = maxAgeHours > 0 ? Date.now() - maxAgeHours * 3600_000 : 0;
    const failed = repo.listTasks({ status: 'failed' }, 200);
    const requeued: TaskRecord[] = [];
    for (const t of failed) {
      if (continuousTaskState(t)) continue;
      if (cutoff && (t.finishedAt ?? t.createdAt) < cutoff) continue;
      if (!t.error || !isQuotaOrRateLimitError(t.error)) continue;
      if (this.queue.some(q => q.id === t.id) || [...this.running.values()].some(r => r.task.id === t.id)) continue;

      const homeId = t.originalAgentId || t.failoverHistory?.[0] || t.agentId;
      const homeAgent = repo.getAgent(homeId);
      const targetId = homeAgent && homeAgent.provider !== 'observer' ? homeAgent.id : t.agentId;
      if (!repo.getAgent(targetId)) continue;

      t.agentId = targetId;
      t.status = 'queued';
      t.error = null;
      t.result = null;
      t.finishedAt = null;
      t.failoverCount = 0;
      t.failoverHistory = [];
      t.needsReview = false;
      t.reviewReason = null;
      repo.updateTask(t);
      this.queue.push(t);
      if (!this.running.has(targetId)) this.setStatus(targetId, 'queued');
      this.emitEvent(targetId, 'system', `♻️ Re-queued quota/balance-failed task ${t.id.slice(0, 8)} back to queue`, { taskId: t.id }, t.id);
      requeued.push(t);
    }
    if (requeued.length) {
      this.emit('changed');
      queueMicrotask(() => this.pump());
    }
    return requeued;
  }

  // ---------------- Queue & Dependency Pump
  private activeCount() {
    let n = 0;
    // External workers execute out-of-process (their own machine/quota); an inbox job must not
    // consume the office's local CLI concurrency slots (that stalled the whole pump before).
    for (const id of this.running.keys()) {
      if (this.status.get(id) === 'waiting') continue;
      if (repo.getAgent(id)?.provider === 'external-worker') continue;
      n++;
    }
    return n;
  }

  /** True when an external-worker task was ever really claimed (vs. only parked in the inbox). */
  private wasExternallyClaimed(taskId: string): boolean {
    try {
      return Boolean(db.prepare(`SELECT 1 FROM events WHERE task_id = ? AND kind = 'status' AND text LIKE '%Claimed by%' LIMIT 1`).get(taskId));
    } catch { return false; }
  }

  private resolveWorkspace(agent: Agent, task: TaskRecord): string {
    const project = task.projectId ? repo.getProject(task.projectId) : undefined;
    const raw = continuousTaskState(task)
      ? agent.cwd || project?.workspacePath || repo.getSetting('defaultWorkspace') || 'workspaces/demo'
      : project?.workspacePath || agent.cwd || repo.getSetting('defaultWorkspace') || 'workspaces/demo';
    const full = resolve(raw);
    mkdirSync(full, { recursive: true });
    if (agent.id !== 'local-coder') return full;

    const gitRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: full, encoding: 'utf8' }).trim();
    const worktreeRoot = resolve(process.env.LOCAL_CODER_WORKTREE_ROOT || resolve(process.cwd(), '..', '.petrichor-data', 'local-coder-worktrees'));
    mkdirSync(worktreeRoot, { recursive: true });
    const isolated = mkdtempSync(resolve(worktreeRoot, 'task-'));
    execFileSync('git', ['-C', gitRoot, 'worktree', 'add', '--detach', isolated, 'HEAD'], { encoding: 'utf8' });
    const workspace = resolve(isolated, relative(gitRoot, full));
    mkdirSync(workspace, { recursive: true });
    return workspace;
  }

  retireQueuedTask(taskId: string) {
    const index = this.queue.findIndex(task => task.id === taskId);
    if (index >= 0) {
      const [{ agentId }] = this.queue.splice(index, 1);
      if (!this.running.has(agentId) && !this.queue.some(task => task.agentId === agentId)) this.setStatus(agentId, 'idle');
    }
    this.emit('changed');
    queueMicrotask(() => this.pump());
  }

  private pump() {
    // Fail any queued tasks whose dependency failed or was cancelled
    for (let i = this.queue.length - 1; i >= 0; i--) {
      const t = this.queue[i];
      if (repo.getTask(t.id)?.status !== 'queued') {
        this.queue.splice(i, 1);
        continue;
      }
      if (!t.dependsOn) continue;
      const dep = repo.getTask(t.dependsOn);
      if (!dep || dep.status === 'failed' || dep.status === 'cancelled') {
        this.queue.splice(i, 1);
        t.status = 'failed';
        t.error = `Dependency task ${t.dependsOn.slice(0, 8)} ${dep ? dep.status : 'not found'}`;
        t.result = t.error;
        t.finishedAt = Date.now();
        repo.updateTask(t);
        this.emitEvent(t.agentId, 'error', t.error, { taskId: t.id }, t.id);
        this.emit('changed');
      }
    }

    while (this.activeCount() < MAX_CONCURRENT) {
      // Proactively reroute queued tasks whose assigned agent is currently in quota cooldown
      for (const qTask of this.queue) {
        if (this.externalLeases?.manages(qTask.agentId)) continue;
        if (continuousTaskState(qTask)) continue;
        if (qTask.dependsOn) {
          const dep = repo.getTask(qTask.dependsOn);
          if (!dep || dep.status !== 'done') continue;
        }
        const cd = this.getCooldown(qTask.agentId);
        const qAgent = repo.getAgent(qTask.agentId);
        const qDecision = qAgent ? this.quotaGuardian.canDispatch(qAgent, qTask) : null;
        const quotaBlocked = Boolean(cd || (qDecision && !qDecision.allowed));
        if (quotaBlocked && (qTask.failoverCount ?? 0) < MAX_FAILOVER_HOPS && !taskRequiresUnityOwner(qTask)) {
          const tried = new Set<string>([...(qTask.failoverHistory ?? []), qTask.agentId]);
          const fb = this.resolveHealthyFallback(qTask.agentId, tried);
          if (fb) {
            const prevId = qTask.agentId;
            qTask.failoverHistory = [...(qTask.failoverHistory ?? []), prevId];
            qTask.failoverCount = (qTask.failoverCount ?? 0) + 1;
            qTask.agentId = fb.id;
            repo.updateTask(qTask);
            if (qDecision && !qDecision.allowed) {
              this.quotaGuardian.saveCheckpoint({
                taskId: qTask.id,
                originalAgentId: qTask.originalAgentId || prevId,
                fromAgentId: prevId,
                toAgentId: fb.id,
                poolId: qDecision.poolId,
                branch: null,
                sha: null,
                diffSummary: null,
                testsStatus: null,
                nextAction: `Proactive quota failover from ${prevId} (${qDecision.state}) -> ${fb.id}`,
                unityOwnerRequired: false,
                worktreePath: null,
              });
            }
            this.emitEvent(prevId, 'system', `⚡ Agent quota held (${qDecision?.state ?? 'cooldown'}) — auto-routed queued task ${qTask.id.slice(0, 8)} to fallback "${fb.name}" (${fb.id})`, { taskId: qTask.id, fallbackAgentId: fb.id }, qTask.id);
            this.emitEvent(fb.id, 'task', `⚡ Received auto-failover task ${qTask.id.slice(0, 8)} from "${prevId}"`, { taskId: qTask.id, fromAgentId: prevId }, qTask.id);
            this.emit('changed');
          }
        }
      }

      const idx = this.queue.findIndex(t => {
        const policy = continuousTaskState(t);
        if (policy && (!policy.enabled || Date.now() >= policy.expiresAt || continuousRecordedTokens(policy) >= policy.maxRecordedTokens || !policy.agentIds.includes(t.agentId) || repo.getAgent(t.agentId)?.provider !== 'claude-code')) return false;
        if (this.externalLeases?.manages(t.agentId)) return false;
        if (this.running.has(t.agentId)) return false;
        if (this.getCooldown(t.agentId)) {
          this.scheduleCooldownWakeup();
          return false;
        }
        const candAgent = repo.getAgent(t.agentId);
        if (candAgent) {
          const decision = this.quotaGuardian.canDispatch(candAgent, t);
          if (!decision.allowed) return false;
        }
        if (t.dependsOn) {
          const dep = repo.getTask(t.dependsOn);
          if (!dep || dep.status !== 'done') return false;
        }
        return true;
      });
      if (idx < 0) return;
      const [task] = this.queue.splice(idx, 1);
      if (repo.getTask(task.id)?.status === 'queued') void this.execute(task);
    }
  }

  private tryAutoFailover(task: TaskRecord, agent: Agent, reason: string, kind: 'quota' | 'error' = 'quota', applyCooldown = true): boolean {
    const cooldownMs = kind === 'quota' ? parseQuotaWaitMs(reason, agent) : ERROR_COOLDOWN_MS;
    if (applyCooldown) this.setCooldown(agent.id, reason, cooldownMs, kind);
    if (continuousTaskState(task)) return false;
    if ((task.failoverCount ?? 0) >= MAX_FAILOVER_HOPS) return false;
    const tried = new Set<string>([...(task.failoverHistory ?? []), agent.id]);
    const fallback = this.resolveHealthyFallback(agent.id, tried);
    if (!fallback) return false;

    this.lastFailureReason.set(task.id, reason.slice(0, 300));
    task.failoverHistory = [...(task.failoverHistory ?? []), agent.id];
    task.failoverCount = (task.failoverCount ?? 0) + 1;
    task.agentId = fallback.id;
    task.status = 'queued';
    task.error = null;
    task.result = null;
    task.finishedAt = null;
    repo.updateTask(task);

    const tag = kind === 'quota' ? 'Quota/rate-limit hit' : 'Execution/API error';
    this.emitEvent(
      agent.id,
      'system',
      `⚡ ${tag} (${reason.slice(0, 140)}) — auto-failing over task ${task.id.slice(0, 8)} to "${fallback.name}" (${fallback.id})`,
      { taskId: task.id, fallbackAgentId: fallback.id, kind },
      task.id,
    );
    this.emitEvent(
      fallback.id,
      'task',
      `⚡ Auto-failover from "${agent.name}" (${agent.id}) for task ${task.id.slice(0, 8)} (${tag})`,
      { taskId: task.id, fromAgentId: agent.id, kind },
      task.id,
    );
    this.emit('task-failover', { task, fromAgent: agent, toAgent: fallback, reason, kind });
    this.queue.unshift(task);
    if (!this.running.has(fallback.id)) this.setStatus(fallback.id, 'queued');
    return true;
  }

  private hasAnyActiveCooldown(): boolean {
    const now = Date.now();
    for (const [id, cd] of this.cooldowns.entries()) {
      if (cd.until > now) return true;
      this.cooldowns.delete(id);
    }
    return false;
  }

  /**
   * When all eligible agents are currently in quota/balance/overload cooldown, hold the task
   * at the BACK of `this.queue` (`queued`) instead of failing it (or cascading failure to dependent tasks).
   * Re-anchors `task.agentId` back to its original primary agent so it doesn't stay stranded on a depleted backup pool,
   * and wakes automatically as soon as the earliest cooldown in the office expires.
   */
  private tryDeferForQuotaReset(task: TaskRecord, agent: Agent, reason: string): boolean {
    const waits = this.quotaWaits.get(task.id) ?? 0;
    if (MAX_QUOTA_WAITS > 0 && waits >= MAX_QUOTA_WAITS) return false;

    // Ensure the failing agent has an active cooldown before deferring
    let cd = this.getCooldown(agent.id);
    if (!cd) {
      const knownReset = this.quotaGuardian.hardResetAtFor(agent);
      const waitMs = Math.max(parseQuotaWaitMs(reason, agent), knownReset ? knownReset - Date.now() + 60_000 : 0);
      this.setCooldown(agent.id, reason, waitMs, 'quota');
      cd = this.getCooldown(agent.id);
    }

    // Re-anchor back to original primary agent (e.g. `dev` / `dev-api`) so a $0 backup pool never traps the task
    const homeId = task.originalAgentId || task.failoverHistory?.[0] || agent.id;
    const homeAgent = repo.getAgent(homeId);
    const nextAgentId = homeAgent && homeAgent.provider !== 'observer' ? homeAgent.id : agent.id;

    // Compute earliest expected wakeup across all agents currently in cooldown
    const now = Date.now();
    let earliestUntil = cd?.until ?? (now + RELAY_RETRY_MS);
    for (const entry of this.cooldowns.values()) {
      if (entry.until > now && entry.until < earliestUntil) earliestUntil = entry.until;
    }

    this.quotaWaits.set(task.id, waits + 1);
    this.lastFailureReason.set(task.id, reason.slice(0, 300));
    task.agentId = nextAgentId;
    task.failoverCount = 0;
    task.failoverHistory = [];
    task.status = 'queued';
    task.error = null;
    task.result = null;
    task.finishedAt = null;
    task.needsReview = false;
    task.reviewReason = null;
    repo.updateTask(task);

    const waitMin = Math.max(1, Math.round((earliestUntil - now) / 60_000));
    const resumeAt = new Date(earliestUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const capLabel = MAX_QUOTA_WAITS > 0 ? `${waits + 1}/${MAX_QUOTA_WAITS}` : `#${waits + 1}`;
    this.emitEvent(
      nextAgentId,
      'system',
      `⏳ Quota/provider exhausted — moved task ${task.id.slice(0, 8)} to back of queue (auto-resume in ~${waitMin}m around ${resumeAt}, wait ${capLabel})`,
      { taskId: task.id, until: earliestUntil, waitMin, attempt: waits + 1 },
      task.id,
    );
    this.emit('task-quota-wait', { task, agent: homeAgent ?? agent, until: earliestUntil, waitMin, reason });
    // Push to BACK of queue so other runnable tasks execute first while waiting for quota reset
    this.queue.push(task);
    if (!this.running.has(nextAgentId)) this.setStatus(nextAgentId, 'queued');
    this.scheduleCooldownWakeup();
    return true;
  }

  private async execute(task: TaskRecord) {
    let agent = repo.getAgent(task.agentId);
    const policy = continuousTaskState(task);
    if (policy) {
      try { requireContinuousAgent(policy, task.agentId); }
      catch (error) {
        task.status = 'paused'; task.error = error instanceof Error ? error.message : 'Continuous policy stopped task';
        repo.updateTask(task); this.emit('changed'); return;
      }
      // Per-task context reset without modifying another running session.
      if (agent) agent = { ...agent, sessionId: null };
    }
    const adapter = agent && ADAPTERS[agent.provider];
    if (!agent || !adapter) {
      task.status = 'failed';
      task.error = `No executable adapter for provider "${agent?.provider ?? 'unknown'}"`;
      task.result = task.error;
      task.needsReview = true;
      task.reviewReason = task.error;
      task.finishedAt = Date.now();
      repo.updateTask(task);
      this.emit('changed');
      return;
    }

    // Cost guard (daily spend limit if configured — failover or defer back to queue instead of failing!)
    if (agent.maxCostUsd && agent.maxCostUsd > 0) {
      const startOfDay = new Date();
      startOfDay.setHours(0, 0, 0, 0);
      const spent = repo.agentCostSince(agent.id, startOfDay.getTime());
      if (spent >= agent.maxCostUsd) {
        const limitMsg = `Agent "${agent.name}" exceeded daily cost limit ($${spent.toFixed(4)} >= $${agent.maxCostUsd})`;
        if (this.tryAutoFailover(task, agent, limitMsg, 'quota') || this.tryDeferForQuotaReset(task, agent, limitMsg)) {
          this.emit('changed');
          this.pump();
          return;
        }
        task.status = 'failed';
        task.error = limitMsg;
        task.result = task.error;
        task.needsReview = true;
        task.reviewReason = limitMsg;
        task.finishedAt = Date.now();
        repo.updateTask(task);
        this.emitEvent(agent.id, 'error', task.error, { taskId: task.id }, task.id);
        this.emit('task-finished', { task, agent });
        this.emit('changed');
        return;
      }
    }

    const abort = new AbortController();
    this.running.set(agent.id, { task, abort });
    task.status = 'running';
    task.startedAt = Date.now();
    task.error = null;
    repo.updateTask(task);
    this.setStatus(agent.id, 'working');
    this.emit('changed');

    const project = task.projectId ? repo.getProject(task.projectId) : undefined;
    let workspace = '';

    const prevReason = this.lastFailureReason.get(task.id);
    const failoverBanner = (task.failoverCount ?? 0) > 0 && task.failoverHistory?.length
      ? `[Auto-Failover Notice] Previous agent (${task.failoverHistory[task.failoverHistory.length - 1]}) hit a limit/error${prevReason ? ` (${prevReason.slice(0, 120)})` : ''}. Go straight to the target files named in the task (check git status at most once if needed — do NOT browse unrelated directories).\n\n`
      : '';
    const basePrompt = task.resumes && agent.sessionId
      ? `The Petrichor server restarted while this task was in progress. Inspect the workspace and finish any remaining steps.\n\nOriginal task:\n${task.prompt}`
      : task.prompt;
    const prompt = `${failoverBanner}${basePrompt}`;

    let failedOver = false;
    try {
      if (['local-coder', 'local-reviewer'].includes(agent.id) && !preferLocalForLightTasks()) {
        throw new Error('Local coding agents remain experimental until benchmark acceptance and explicit opt-in');
      }
      workspace = this.resolveWorkspace(agent, task);
      const agentWithCwd: Agent = { ...agent, cwd: workspace };
      if (['local-coder', 'local-reviewer'].includes(agent.id)) {
        const benchmark = JSON.parse(readFileSync(resolve(process.env.LOCAL_CODER_BENCHMARK_REPORT || 'data/local-coder-benchmark.json'), 'utf8'));
        if (benchmark.endpoint !== new URL(agent.baseUrl || 'http://127.0.0.1:1234/v1').origin
          || (agent.model && agent.model !== 'auto' && agent.model !== benchmark.model.id)) {
          throw new Error('Local agent endpoint/model does not match the accepted benchmark');
        }
        // Pin auto selection to the tested model so another loaded model cannot bypass acceptance.
        agentWithCwd.model = benchmark.model.id;
      }
      if (agent.id === 'local-coder') beginLocalCoderCommandTracking(workspace, task.id, abort);
      const result = await adapter.run(agentWithCwd, prompt, {
        task,
        workspace,
        project,
        office: {
          listStaff: () => this.listStaff(),
          getTask: (id) => this.getTask(id),
          getProject: (id) => this.getProject(id),
          assignTask: (to, p, from, parent, atts, opts) => this.assignTask(to, p, from, policy ? task.id : parent, atts, opts),
          acceptTask: (id, accepted, note) => this.acceptContinuousTask(task, id, accepted, note),
          askSupervisor: (question, context, questionId) => this.askContinuousSupervisor(task, question, context, questionId),
        },
        signal: abort.signal,
        emit: (kind, text, data) => this.emitEvent(agent.id, kind, text, data, task.id),
        setStatus: (s) => this.setStatus(agent.id, s),
        setSessionId: (sid) => {
          if (repo.getAgent(agent.id)?.sessionId !== sid) {
            repo.setSessionId(agent.id, sid);
            this.emit('changed');
          }
        },
        requestPermission: (tool, input) => this.requestPermission(agent.id, task.id, tool, input, abort.signal),
        recordUsage: (u) => {
          repo.insertUsage(agent.id, task.id, agent.provider, u);
          this.emit('usage', { agentId: agent.id, taskId: task.id, ...u });
        },
        recordOutputFile: (relPath) => {
          task.outputFiles = task.outputFiles ?? [];
          if (!task.outputFiles.includes(relPath)) {
            task.outputFiles.push(relPath);
            repo.updateTask(task);
          }
        },
        incrementToolCalls: () => {
          task.toolCalls = (task.toolCalls ?? 0) + 1;
          repo.updateTask(task);
        },
        getBaseline: (sid) => repo.getBaseline(sid),
        setBaseline: (sid, totals) => repo.setBaseline(sid, totals),
        reportRateLimit: (info) => { this.quotaGuardian.observeClaudeRateLimitEvent(agent, info); },
      });
      if (agent.id === 'local-coder' && localCoderCommandEscalated(workspace)) {
        const reason = 'local-coder had two consecutive test/compile command failures (exit code != 0)';
        if (this.tryAutoFailover(task, agent, reason, 'error', false)) {
          failedOver = true;
        } else {
          throw new Error(reason + '; no eligible fallback agent is available');
        }
      } else {
        task.status = 'done';
        task.result = result;
        task.error = null;
        // A real successful run after a Claude reset is the (probe-free) verification of recovery.
        this.quotaGuardian.recordSuccessfulRun(agent, task.id);
        // Flag partial budget-guard stops or explicit BLOCKED/needs-human reports for user review reminder
        if (/\[Token Budget Guard\]/i.test(result)) {
          task.needsReview = true;
          task.reviewReason = 'Stopped early by Token Budget Guard — check progress and resume/adjust if needed.';
        } else if (/\b(status:\s*blocked|needs-human)\b/i.test(result)) {
          task.needsReview = true;
          task.reviewReason = 'Agent reported BLOCKED / needs-human — direct review required.';
        } else {
          task.needsReview = false;
          task.reviewReason = null;
        }
      }
    } catch (e: any) {
      const commandEscalation = agent.id === 'local-coder' && localCoderCommandEscalated(workspace);
      const terminal = e instanceof ExternalWorkerTerminalFailureError;
      const cancelled = !terminal && abort.signal.aborted && !commandEscalation;
      const errMsg = commandEscalation
        ? 'local-coder had two consecutive test/compile command failures (exit code != 0)'
        : cancelled ? 'Cancelled by user' : (e?.message ?? String(e));
      const isQuota = !terminal && isQuotaOrRateLimitError(errMsg);
      if (!isQuota) this.quotaGuardian.releaseVerificationRun(task.id);
      // If a backup pool failed with auth/balance/endpoint outage while another agent is in quota cooldown,
      // defer cleanly to queue instead of marking the task failed.
      const deferrableProviderFailure = isQuota
        || (isBillingOrAuthExhaustedError(errMsg) && (this.hasAnyActiveCooldown() || (task.failoverHistory?.length ?? 0) > 0));
      const failKind: 'quota' | 'error' = deferrableProviderFailure ? 'quota' : 'error';

      if (!terminal && (!cancelled || commandEscalation) && this.tryAutoFailover(task, agent, errMsg, failKind)) {
        failedOver = true;
      } else if (!terminal && !cancelled && deferrableProviderFailure && this.tryDeferForQuotaReset(task, agent, errMsg)) {
        failedOver = true;
      } else {
        task.status = cancelled ? 'cancelled' : 'failed';
        task.error = errMsg;
        task.result = terminal ? errMsg : cancelled ? 'Cancelled' : null;
        if (!cancelled) {
          task.needsReview = true;
          task.reviewReason = `Technical / Review failure: ${errMsg.slice(0, 260)}`;
          this.emitEvent(agent.id, 'error', `🚨 Needs Direct Review — ${errMsg}`, { taskId: task.id, needsReview: true }, task.id);
        } else {
          task.needsReview = false;
          task.reviewReason = null;
          this.emitEvent(agent.id, 'system', errMsg, { taskId: task.id }, task.id);
        }
      }
    } finally {
      if (agent.id === 'local-coder' && workspace) endLocalCoderCommandTracking(workspace);
      this.running.delete(agent.id);
      if (failedOver) {
        this.setStatus(agent.id, this.queue.some(t => t.agentId === agent.id) ? 'queued' : 'idle');
        this.emit('changed');
        this.pump();
      } else {
        this.lastFailureReason.delete(task.id);
        this.quotaWaits.delete(task.id);
        task.finishedAt = Date.now();
        repo.updateTask(task);
        this.setStatus(
          agent.id,
          task.status === 'failed' ? 'error' : this.queue.some(t => t.agentId === agent.id) ? 'queued' : 'idle',
        );
        this.notifyRequester(task, agent);

        // Automatic Multi-Agent Review Handoff if reviewerAgentId is set and execution succeeded
        if (task.status === 'done' && task.reviewerAgentId && task.reviewerAgentId !== agent.id && !task.reviewTaskId) {
          try {
            // Resolve the actual target repository/project for review:
            // If the task report references a GitHub PR URL in a specific repo (e.g. example-org/petrichor/pull/4),
            // prefer the project whose repoUrl/workspace matches that repo so the reviewer never checks out the wrong repo.
            const reportText = task.result ?? '';
            const prMatch = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/i.exec(reportText);
            const prRepoSlug = prMatch ? prMatch[1].toLowerCase() : null;
            const prUrl = prMatch ? prMatch[0] : null;
            let reviewProjectId = task.projectId;
            if (prRepoSlug) {
              const allProjects = repo.listProjects();
              const currentProject = reviewProjectId ? repo.getProject(reviewProjectId) : undefined;
              const currentMatches = currentProject?.repoUrl?.toLowerCase().includes(prRepoSlug) ?? false;
              if (!currentMatches) {
                const prRepoName = prRepoSlug.split('/')[1] ?? '';
                const matched = allProjects.find(p =>
                  p.repoUrl?.toLowerCase().includes(prRepoSlug)
                  || (prRepoName && p.workspacePath.replace(/[\\/]+$/, '').split(/[\\/]/).pop()?.toLowerCase() === prRepoName),
                );
                if (matched) reviewProjectId = matched.id;
              }
            }
            const reviewProject = reviewProjectId ? repo.getProject(reviewProjectId) : undefined;
            const workspaceNote = reviewProject
              ? `Target Project Workspace: ${reviewProject.name} (${reviewProject.workspacePath}${reviewProject.repoUrl ? ` · Repo: ${reviewProject.repoUrl}` : ''})${prUrl ? `\nTarget Pull Request: ${prUrl}` : ''}`
              : (prUrl ? `Target Pull Request: ${prUrl}` : '');

            const filesNote = task.outputFiles?.length
              ? `Modified/created files: ${task.outputFiles.join(', ')}`
              : 'No files were recorded as modified; check workspace with list_files if applicable.';
            const reviewPrompt = [
              `Review the completed work from agent "${agent.name}" (${agent.id}) for task ${task.id.slice(0, 8)}.`,
              workspaceNote,
              `Original Request: ${task.prompt}`,
              `${filesNote}`,
              `Agent Report:\n${reportText.slice(0, 2000)}`,
              `Instructions: Use your read_file / list_files tools to inspect the actual workspace output in the target repository above and verify whether it fulfills the request. Conclude with VERDICT: PASS or VERDICT: ISSUES FOUND and concrete evidence.`,
            ].filter(Boolean).join('\n\n');
            const rev = this.assignTask(task.reviewerAgentId, reviewPrompt, agent.id, task.id, [], {
              title: `Review: ${task.title ?? task.id.slice(0, 8)}`,
              projectId: reviewProjectId,
            });
            task.reviewTaskId = rev.id;
            repo.updateTask(task);
            this.emitEvent(agent.id, 'task', `Handed off to reviewer "${task.reviewerAgentId}" (task ${rev.id.slice(0, 8)})`, { reviewTaskId: rev.id }, task.id);
          } catch (revErr: any) {
            this.emitEvent(agent.id, 'error', `Failed to spawn review task: ${revErr.message}`, { taskId: task.id }, task.id);
          }
        }

        this.emit('task-finished', { task, agent });
        this.emit('changed');
        this.pump();
        if (agent.provider === 'local-openai') {
          scheduleLocalUnload(
            () => this.hasActiveLocalTasks(),
            (msg) => this.emitEvent(agent.id, 'system', msg),
          );
        }
      }
    }
  }

  private hasActiveLocalTasks(): boolean {
    for (const agentId of this.running.keys()) {
      if (repo.getAgent(agentId)?.provider === 'local-openai') return true;
    }
    for (const q of this.queue) {
      if (repo.getAgent(q.agentId)?.provider === 'local-openai') return true;
    }
    return false;
  }

  acceptContinuousTask(actor: TaskRecord, taskId: string, accepted: AcceptanceStatus, note?: string) {
    const policy = continuousTaskState(actor);
    const target = repo.getTask(taskId);
    if (!policy || actor.agentId !== policy.leadAgentId || !target || target.agentId === actor.agentId || continuousTaskState(target)?.runId !== policy.runId) throw new Error('Technical acceptance requires Lead and an independently completed task in this run');
    if (target.status !== 'done' || !['approved', 'rejected'].includes(accepted) || (note?.trim().length ?? 0) < 20) throw new Error('Completed task, verdict and specific evidence required');
    if (target.reviewerAgentId && (!target.reviewTaskId || repo.getTask(target.reviewTaskId)?.status !== 'done')) throw new Error('Independent review must finish before technical acceptance');
    return this.acceptTask(taskId, accepted, `TECHNICAL REVIEW ONLY — not OWNER_ACCEPTED. ${note}`);
  }

  askContinuousSupervisor(actor: TaskRecord, question: string, context: string, questionId: string) {
    const state = continuousTaskState(actor);
    if (!state || !state.enabled || !question.trim() || !context.trim() || !questionId.trim()) throw new Error('Active run, stable question ID, question and context required');
    const existing = state.questions.find(q => q.id === questionId);
    if (existing) {
      if (existing.question !== question || existing.context !== context) throw new Error('Question ID conflicts with previous contents');
      return existing;
    }
    if (state.questions.length >= 100) throw new Error('Supervisor mailbox limit reached');
    const entry = { id: questionId, taskId: actor.id, question: question.slice(0, 8000), context: context.slice(0, 16000) };
    state.questions.push(entry); saveContinuousState(state);
    this.emitEvent(actor.agentId, 'system', `Supervisor question queued: ${questionId}`, { questionId, projectId: state.projectId }, actor.id);
    return { ...entry, delivery: 'office_mailbox', chatDelivery: state.supervisorChat ? 'pending_chrome_action' : 'not_configured', chatTarget: state.supervisorChat ?? null, blocksOtherWork: false };
  }

  private notifyRequester(task: TaskRecord, agent: Agent) {
    if (!task.fromAgentId) return;
    const label = task.status === 'done' ? 'completed' : task.status === 'cancelled' ? 'cancelled' : 'failed';
    const summary = (task.result ?? task.error ?? '').slice(0, 500);
    this.emitEvent(task.fromAgentId, 'result', `${agent.name} ${label} task ${task.id.slice(0, 8)}: ${summary}`, { taskId: task.id }, task.parentTaskId);
  }

  stopAgent(agentId: string) {
    this.running.get(agentId)?.abort.abort();
    for (const p of this.perms.values()) if (p.agentId === agentId) this.resolvePermission(p.id, false);
  }

  cancelQueued(agentId: string) {
    const removed = this.queue.filter(t => t.agentId === agentId);
    this.queue = this.queue.filter(t => t.agentId !== agentId);
    for (const t of removed) {
      t.status = 'cancelled';
      t.error = 'Cancelled by user';
      t.finishedAt = Date.now();
      repo.updateTask(t);
    }
    if (!this.running.has(agentId)) this.setStatus(agentId, 'idle');
    this.emit('changed');
    return removed.length;
  }

  // ---------------- Permission Gate
  private requestPermission(agentId: string, taskId: string, tool: string, input: unknown, signal: AbortSignal): Promise<PermissionResult> {
    return new Promise((resolve) => {
      const req: PendingPerm = { id: randomUUID(), agentId, taskId, tool, input, createdAt: Date.now(), resolve };
      this.perms.set(req.id, req);
      this.setStatus(agentId, 'waiting');
      const { resolve: _r, timer: _t, ...pub } = req;
      this.emitEvent(agentId, 'permission', `Approval required for tool "${tool}"`, pub, taskId);
      this.emit('permission', pub);
      signal.addEventListener('abort', () => this.resolvePermission(req.id, false), { once: true });
      if (PERMISSION_TIMEOUT_MS > 0) {
        req.timer = setTimeout(() => this.resolvePermission(req.id, false, 'timeout'), PERMISSION_TIMEOUT_MS).unref();
      }
      queueMicrotask(() => this.pump());
    });
  }

  resolvePermission(id: string, allow: boolean, why: 'user' | 'timeout' = 'user') {
    const p = this.perms.get(id);
    if (!p) return false;
    this.perms.delete(id);
    clearTimeout(p.timer);
    p.resolve({ allow, reason: allow ? 'Approved by manager' : why === 'timeout' ? DENY_BY_TIMEOUT : DENY_BY_USER });
    if (this.running.has(p.agentId)) this.setStatus(p.agentId, 'working');
    this.emitEvent(p.agentId, 'system', allow ? `Approved ${p.tool}` : `Denied ${p.tool} (${why})`, { permissionId: id }, p.taskId);
    this.emit('permission-resolved', { id, allow });
    this.emit('changed');
    return true;
  }

  // ---------------- External Peer Co-Lead (Antigravity / Neon) Collaboration API
  getExternalWorkerInbox(workerAgentId = 'neon', includePeerQueues = true) {
    this.emit('external-worker-seen', { agentId: workerAgentId, via: 'inbox' });
    const active = listActiveExternalJobs(workerAgentId);
    const ownQueued = this.queue
      .filter(t => t.agentId === workerAgentId)
      .map(t => ({
        taskId: t.id,
        shortId: t.id.slice(0, 8),
        agentId: t.agentId,
        title: t.title,
        prompt: t.prompt,
        projectId: t.projectId,
        status: t.status,
        dependsOn: t.dependsOn,
      }));
    const peerQueued = includePeerQueues
      ? this.queue
          .filter(t => !continuousTaskState(t) && t.agentId !== workerAgentId && (!t.dependsOn || repo.getTask(t.dependsOn)?.status === 'done'))
          .map(t => ({
            taskId: t.id,
            shortId: t.id.slice(0, 8),
            agentId: t.agentId,
            agentInCooldown: Boolean(this.getCooldown(t.agentId)),
            title: t.title,
            promptPreview: t.prompt.slice(0, 300),
            projectId: t.projectId,
            status: t.status,
          }))
      : [];
    return { workerAgentId, active, ownQueued, peerQueued };
  }

  async claimExternalWorkerTask(taskIdOrPrefix?: string, workerAgentId = 'neon', workerLabel = 'Antigravity (Neon)') {
    const worker = repo.getAgent(workerAgentId);
    if (!worker || worker.provider !== 'external-worker') {
      throw new Error(`Agent "${workerAgentId}" is not configured with provider "external-worker"`);
    }
    this.emit('external-worker-seen', { agentId: workerAgentId, via: 'claim' });

    if (this.externalLeases?.manages(workerAgentId)) throw new Error('Use authenticated lease claim for this worker');
    if (taskIdOrPrefix) { const task=repo.getTask(taskIdOrPrefix); if (task && this.externalLeases?.manages(task.agentId)) throw new Error('Lease tasks cannot use legacy claim'); }
    // 1. If a specific taskId/prefix matches an already-waiting external job on this worker, claim it immediately
    if (taskIdOrPrefix) {
      const existingJob = findActiveExternalJob(taskIdOrPrefix);
      if (existingJob && existingJob.agentId === workerAgentId) {
        const claimed = markExternalJobClaimed(existingJob.taskId, workerLabel);
        this.emit('task-claimed', { taskId: existingJob.taskId, agentId: workerAgentId });
        this.emit('changed');
        return { ok: true, mode: 'claimed-direct', job: claimed };
      }
    } else {
      // No taskId specified: pick first unclaimed active job on this worker
      const waiting = listActiveExternalJobs(workerAgentId).find(j => !j.claimedAt);
      if (waiting) {
        const claimed = markExternalJobClaimed(waiting.taskId, workerLabel);
        this.emit('task-claimed', { taskId: waiting.taskId, agentId: workerAgentId });
        this.emit('changed');
        return { ok: true, mode: 'claimed-direct', job: claimed };
      }
    }

    // 2. Otherwise find a queued task (own queue first, or steal a runnable queued task from a peer like dev/pm!)
    const matchQueueIdx = () => {
      if (taskIdOrPrefix) {
        const p = taskIdOrPrefix.trim().toLowerCase();
        return this.queue.findIndex(t => !this.externalLeases?.manages(t.agentId) && !continuousTaskState(t) && (t.id.toLowerCase() === p || t.id.toLowerCase().startsWith(p)));
      }
      const ownIdx = this.queue.findIndex(t => t.agentId === workerAgentId && (!t.dependsOn || repo.getTask(t.dependsOn)?.status === 'done'));
      if (ownIdx >= 0) return ownIdx;
      return this.queue.findIndex(t => !this.externalLeases?.manages(t.agentId) && !continuousTaskState(t) && (!t.dependsOn || repo.getTask(t.dependsOn)?.status === 'done'));
    };

    const idx = matchQueueIdx();
    if (idx < 0) {
      return { ok: false, message: 'No waiting or runnable queued tasks available to claim right now.' };
    }
    if (this.running.has(workerAgentId)) {
      throw new Error(`Worker "${workerAgentId}" already has an active task (${this.running.get(workerAgentId)?.task.id.slice(0, 8)}). Complete it before claiming another.`);
    }

    // Pre-flight the same gates pump() applies, so a claim can never silently park (job=null bug):
    // Quota Guardian hold, reactive cooldown, unmet dependency.
    const candidate = this.queue[idx];
    const gateDecision = this.quotaGuardian.canDispatch(worker, candidate);
    const gateCooldown = this.getCooldown(workerAgentId);
    const depBlocked = candidate.dependsOn ? repo.getTask(candidate.dependsOn)?.status !== 'done' : false;
    if (!gateDecision.allowed || gateCooldown || depBlocked) {
      const reason = !gateDecision.allowed
        ? `Quota Guardian ${gateDecision.state} on pool ${gateDecision.poolId}: ${gateDecision.reason}`
        : gateCooldown ? `Agent cooldown until ${new Date(gateCooldown.until).toISOString()}: ${gateCooldown.reason}`
          : `Dependency ${candidate.dependsOn?.slice(0, 8)} not done`;
      return { ok: false, mode: 'claim-blocked', taskId: candidate.id, reason, waitUntil: gateDecision.waitUntil ?? gateCooldown?.until ?? null, job: null };
    }

    const [task] = this.queue.splice(idx, 1);
    const prevAgent = task.agentId;
    if (prevAgent !== workerAgentId) {
      task.failoverHistory = [...(task.failoverHistory ?? []), prevAgent];
      task.agentId = workerAgentId;
      repo.updateTask(task);
      this.emitEvent(prevAgent, 'system', `🤝 Peer Co-Lead "${worker.name}" (${workerAgentId}) co-claimed queued task ${task.id.slice(0, 8)} to run in parallel`, { taskId: task.id, claimedBy: workerAgentId }, task.id);
      this.emitEvent(workerAgentId, 'task', `🤝 Co-claimed task ${task.id.slice(0, 8)} from "${prevAgent}": ${task.title}`, { taskId: task.id, fromAgentId: prevAgent }, task.id);
    }

    // Move to front and start executing in externalWorkerAdapter immediately
    this.queue.unshift(task);
    this.pump();
    // Wait a microtask tick for externalWorkerAdapter.run() to register the job handle
    await new Promise(r => setTimeout(r, 15));
    const claimed = markExternalJobClaimed(task.id, workerLabel);
    if (!claimed) {
      // Pump did not start the job (should not happen after the pre-flight above): report it, never ok:true/job:null.
      this.emit('changed');
      return { ok: false, mode: 'claim-not-started', taskId: task.id, reason: 'Office pump did not start the job (agent busy or gate changed); task stays queued', job: null };
    }
    this.emit('task-claimed', { taskId: task.id, agentId: workerAgentId });
    this.emit('changed');
    return { ok: true, mode: prevAgent === workerAgentId ? 'claimed-queued' : 'co-claimed-from-peer', fromAgentId: prevAgent, job: claimed };
  }

  reportExternalWorkerProgress(taskIdOrPrefix: string, message: string, outputFiles: string[] = []) {
    const job = emitExternalJobProgress(taskIdOrPrefix, message, outputFiles);
    if (!job) throw new Error(`No active external-worker job found for "${taskIdOrPrefix}"`);
    this.emit('external-worker-seen', { agentId: job.agentId, via: 'progress' });
    this.emit('task-claimed', { taskId: job.taskId, agentId: job.agentId });
    this.emit('changed');
    return { ok: true, taskId: job.taskId, agentId: job.agentId };
  }

  completeExternalWorkerTask(
    taskIdOrPrefix: string,
    opts: {
      result: string;
      status?: 'done' | 'failed';
      outputFiles?: string[];
      handoffAgentId?: string | null;
      handoffPrompt?: string | null;
      handoffTitle?: string | null;
    },
  ) {
    const existing = findActiveExternalJob(taskIdOrPrefix);
    if (!existing) throw new Error(`No active external-worker job found for "${taskIdOrPrefix}"`);
    this.emit('external-worker-seen', { agentId: existing.agentId, via: 'complete' });
    const completed = completeExternalJob(existing.taskId, {
      status: opts.status ?? 'done',
      result: opts.result,
      outputFiles: opts.outputFiles,
    });
    let handoffTask: TaskRecord | null = null;
    if ((opts.status ?? 'done') === 'done' && opts.handoffAgentId && opts.handoffPrompt?.trim()) {
      handoffTask = this.assignTask(
        opts.handoffAgentId.trim(),
        opts.handoffPrompt.trim(),
        existing.agentId,
        existing.taskId,
        [],
        {
          title: opts.handoffTitle?.trim() || undefined,
          projectId: existing.projectId,
        },
      );
      this.emitEvent(existing.agentId, 'task', `🤝 Handed off follow-up task ${handoffTask.id.slice(0, 8)} to "${handoffTask.agentId}"`, { taskId: handoffTask.id }, existing.taskId);
    }
    this.emit('changed');
    return {
      ok: true,
      taskId: completed?.taskId ?? existing.taskId,
      status: opts.status ?? 'done',
      handoffTask: handoffTask ? { id: handoffTask.id, agentId: handoffTask.agentId, title: handoffTask.title } : null,
    };
  }

  private shiftStopped = false;
  private stopShiftReason: string | null = null;

  getShiftStatus() {
    return {
      active: !this.shiftStopped,
      shiftStopped: this.shiftStopped,
      reason: this.stopShiftReason,
    };
  }

  setShiftStopped(stopped: boolean, reason?: string | null) {
    this.shiftStopped = Boolean(stopped);
    this.stopShiftReason = stopped ? (reason?.trim() || 'Shift stopped by owner/controller') : null;
    this.emit('changed');
    return this.getShiftStatus();
  }

  async waitForExternalWorkerTask(
    workerAgentId = 'neon',
    timeoutSec = 300,
    includePeerQueues = false,
  ): Promise<Record<string, unknown>> {
    const clampedSec = Math.max(5, Math.min(540, Math.floor(Number(timeoutSec) || 300)));
    const startedAt = Date.now();
    this.emit('external-worker-seen', { agentId: workerAgentId, via: 'wait' });

    const checkNow = (): Record<string, unknown> | null => {
      if (this.shiftStopped) {
        return {
          action: 'stop_shift',
          workerAgentId,
          reason: this.stopShiftReason || 'Shift stopped',
        };
      }
      const inbox = this.getExternalWorkerInbox(workerAgentId, includePeerQueues);
      const hasUnclaimedActive = inbox.active.some(j => !j.claimedAt);
      const hasRunnableOwn = inbox.ownQueued.some(t => !t.dependsOn || repo.getTask(t.dependsOn)?.status === 'done');
      const hasRunnablePeer = includePeerQueues && inbox.peerQueued.length > 0;
      if (hasUnclaimedActive || hasRunnableOwn || hasRunnablePeer) {
        return {
          action: 'task_ready',
          workerAgentId,
          waitedSec: Math.round((Date.now() - startedAt) / 1000),
          inbox,
        };
      }
      return null;
    };

    const immediate = checkNow();
    if (immediate) return immediate;

    return await new Promise<Record<string, unknown>>(resolve => {
      let settled = false;
      const finish = (payload: Record<string, unknown>) => {
        if (settled) return;
        settled = true;
        this.off('changed', onChanged);
        clearTimeout(timer);
        resolve(payload);
      };
      const onChanged = () => {
        const ready = checkNow();
        if (ready) finish(ready);
      };
      const timer = setTimeout(() => {
        finish({
          action: 'continue_waiting',
          workerAgentId,
          waitedSec: clampedSec,
          shiftActive: !this.shiftStopped,
          message: 'No new task arrived during this wait window. Shift is still active — call office_worker_wait again to keep listening.',
        });
      }, clampedSec * 1000);
      this.on('changed', onChanged);
    });
  }
}

function slug(s: string) {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'item';
}
