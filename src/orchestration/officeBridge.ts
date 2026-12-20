// Wires the event-driven orchestration engine into the running Office (production adapters).
//
// Execution adapters by provider class:
//   cli (codex / claude-code / muse) — office spawns or resumes the CLI session when the wake task is pumped.
//   external-worker (neon*, Antigravity) — wake lands in the durable inbox; the worker's non-LLM long-poll
//       (office_worker_wait / GET inbox) picks it up. Never shown as executing until claimed + heartbeat fresh.
//   inbox-only (claude-desktop) — durable inbox only; the office never pretends it is executing.
// Every dispatch and every wake passes Quota Guardian (canDispatch) — holds are respected, never cleared.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Request, Response, Router } from 'express';
import { db, repo } from '../db.ts';
import type { Office } from '../office.ts';
import type { Agent, TaskRecord } from '../types.ts';
import { realClock } from './clock.ts';
import { OrchestrationEngine, type CreateWorkflowInput, type EnginePorts } from './engine.ts';
import { attachWorkflow, normalizeGithubWebhook, pollRepoEvents, verifyGithubSignature, type GithubFetcher, type SelfTriggerGuard } from './github.ts';
import { executionView, reconcile, type Finding } from './reconciler.ts';
import { OrchestrationStore } from './store.ts';
import type { AgentInfo, OrchEventType, ProviderClass, QuotaDecision } from './types.ts';

const execFileAsync = promisify(execFile);
const GH_REPOS_KEY = 'orchestration.githubRepos';
const FLAG_KEY = 'orchestration.enabled';
const OFFLINE_AFTER_MS = Math.max(60_000, Number(process.env.ORCH_WORKER_OFFLINE_MIN ?? 10) * 60_000);
const RECONCILE_MS = Math.max(60_000, Number(process.env.ORCH_RECONCILE_MIN ?? 10) * 60_000);
const GH_POLL_MS = 60_000;

export function providerClassOf(agent: Pick<Agent, 'id' | 'provider' | 'model'> | undefined): ProviderClass {
  if (!agent) return 'unknown';
  switch (agent.provider) {
    case 'codex': case 'claude-code': case 'muse': return 'cli';
    case 'external-worker': return /desktop/i.test(`${agent.id} ${agent.model ?? ''}`) ? 'inbox-only' : 'external-worker';
    case 'local-openai': case 'ollama': return 'local';
    case 'observer': return 'unknown';
    default: return 'api';
  }
}

function readOwnerToken(): string {
  const env = (process.env.OWNER_DECISION_TOKEN ?? '').trim();
  if (env) return env;
  const file = 'data/.owner-token';
  if (existsSync(file)) return readFileSync(file, 'utf8').trim();
  const t = randomBytes(24).toString('hex');
  writeFileSync(file, t + '\n', { encoding: 'utf8', mode: 0o600 });
  console.log('🔐 [Orchestration] Created data/.owner-token (Owner-only decisions; keep it out of agent workspaces)');
  return t;
}

const ghFetcher: GithubFetcher = async (path, etag) => {
  const args = ['api', '-i', path];
  if (etag) args.push('-H', `If-None-Match: ${etag}`);
  try {
    const { stdout } = await execFileAsync('gh', args, { timeout: 20_000, maxBuffer: 8 * 1024 * 1024 });
    return parseGhInclude(stdout);
  } catch (e: any) {
    if (e?.stdout) return parseGhInclude(String(e.stdout));
    throw e;
  }
};
function parseGhInclude(out: string) {
  const idx = out.search(/\r?\n\r?\n/);
  const head = idx >= 0 ? out.slice(0, idx) : out;
  const bodyRaw = idx >= 0 ? out.slice(idx).trim() : '';
  const lines = head.split(/\r?\n/);
  const status = Number(/HTTP\/[\d.]+\s+(\d+)/.exec(lines[0] ?? '')?.[1] ?? 0);
  const headers: Record<string, string> = {};
  for (const l of lines.slice(1)) { const i = l.indexOf(':'); if (i > 0) headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim(); }
  let body: any = null; try { body = bodyRaw ? JSON.parse(bodyRaw) : null; } catch { body = null; }
  return { status, headers, body };
}

export class OfficeOrchestration {
  readonly store: OrchestrationStore;
  readonly engine: OrchestrationEngine;
  private ownerToken: string;
  private lastReport: { at: number; findings: Finding[]; reEmitted: number } | null = null;
  private reconcileTimer?: NodeJS.Timeout;
  private ghTimer?: NodeJS.Timeout;
  private ghLast: Record<string, unknown> = {};
  private guard: SelfTriggerGuard;

  constructor(private office: Office) {
    this.store = new OrchestrationStore(db, realClock);
    this.ownerToken = readOwnerToken();
    this.guard = {
      botLogins: (process.env.ORCH_GITHUB_BOT_LOGINS ?? '').split(',').map(s => s.trim()).filter(Boolean),
      marker: '<!-- petrichor -->',
    };
    const ports: EnginePorts = {
      agentInfo: (id) => this.agentInfo(id),
      quota: (id) => this.quota(id),
      dispatch: (wake, wf) => {
        const t = this.office.assignTask(wake.agentId, wake.context, undefined, undefined, [], {
          title: `[WF ${wf.id.slice(0, 8)} · ${wake.kind} · r${wake.revision}] ${wf.title}`.slice(0, 160),
          projectId: wf.projectId,
          fromAgentId: 'orchestrator',
          dispatchKey: `orch:${wake.idempotencyKey}`,
        });
        return t.id;
      },
      taskSnapshot: (taskId) => {
        const t = repo.getTask(taskId);
        return t ? { id: t.id, projectId: t.projectId, agentId: t.agentId, status: t.status, result: t.result ?? null, error: t.error ?? null, title: t.title } : undefined;
      },
      listAgents: () => repo.listAgents().filter(a => a.provider !== 'observer').map(a => a.id),
    };
    this.engine = new OrchestrationEngine({ store: this.store, clock: realClock, ports, enabled: () => this.enabled(), log: (m) => console.log(`[orchestration] ${m}`) });

    // Internal office events → persistent queue (no LLM involved)
    office.on('task-finished', ({ task }: { task: TaskRecord }) => {
      if (!this.enabled() || !this.store.getWakeByTask(task.id)) return;
      this.engine.emit({ type: 'task.completed', source: 'internal', idempotencyKey: `task.completed:${task.id}:${task.status}`, target: task.agentId, projectId: task.projectId, payload: { taskId: task.id, status: task.status } });
    });
    office.on('task-claimed', ({ taskId, agentId }: { taskId: string; agentId: string }) => {
      this.store.recordClaim(taskId, agentId);
      if (!this.enabled() || !this.store.getWakeByTask(taskId)) return;
      this.engine.emit({ type: 'task.claimed', source: 'internal', idempotencyKey: `task.claimed:${taskId}`, actor: agentId, payload: { taskId, agentId } });
    });
    office.on('external-worker-seen', ({ agentId, via }: { agentId: string; via: string }) => {
      const prev = this.store.lastSeen(agentId);
      this.store.touchPresence(agentId, via);
      if (this.enabled() && (!prev || Date.now() - prev > OFFLINE_AFTER_MS)) {
        this.engine.emit({ type: 'agent.online', source: 'internal', idempotencyKey: `agent.online:${agentId}:${Math.floor(Date.now() / OFFLINE_AFTER_MS)}`, target: agentId, payload: { via } });
      }
    });

    this.engine.start();
    this.reconcileTimer = setInterval(() => { if (this.enabled()) this.runReconcile(); }, RECONCILE_MS);
    this.reconcileTimer.unref();
    this.ghTimer = setInterval(() => { void this.pollGithub(); }, GH_POLL_MS);
    this.ghTimer.unref();
  }

  enabled(): boolean {
    const s = repo.getSetting(FLAG_KEY);
    if (s !== undefined) return s === '1';
    return /^(1|true|yes|on)$/i.test(process.env.ORCHESTRATION_ENABLED ?? '');
  }
  setEnabled(on: boolean, actor: string) {
    repo.setSetting(FLAG_KEY, on ? '1' : '0');
    this.store.audit(actor, 'feature-flag', `orchestration ${on ? 'ENABLED' : 'DISABLED'}`);
    return { enabled: this.enabled() };
  }

  isOwner(req: Request): boolean {
    const got = String(req.headers['x-owner-token'] ?? '');
    const a = Buffer.from(got); const b = Buffer.from(this.ownerToken);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  agentInfo(agentId: string): AgentInfo {
    const a = repo.getAgent(agentId);
    const cls = providerClassOf(a);
    if (!a || cls === 'unknown') return { exists: false, providerClass: cls, online: false };
    if (cls === 'external-worker' || cls === 'inbox-only') {
      const seen = this.store.lastSeen(agentId);
      return { exists: true, providerClass: cls, online: seen !== null && Date.now() - seen <= OFFLINE_AFTER_MS };
    }
    return { exists: true, providerClass: cls, online: true };
  }

  quota(agentId: string): QuotaDecision {
    const a = repo.getAgent(agentId);
    if (!a) return { allowed: false, poolId: 'unknown', state: 'UNKNOWN', reason: 'agent missing', waitUntil: null };
    const d = this.office.quotaGuardian.canDispatch(a);
    const cd = this.office.getCooldown(agentId);
    if (!d.allowed) return { allowed: false, poolId: d.poolId, state: d.state, reason: d.reason, waitUntil: d.waitUntil ?? null };
    if (cd) return { allowed: false, poolId: d.poolId, state: 'COOLDOWN', reason: cd.reason, waitUntil: cd.until };
    return { allowed: true, poolId: d.poolId, state: d.state, reason: d.reason, waitUntil: null };
  }

  liveTaskIds(): Set<string> {
    const s = new Set<string>();
    for (const a of this.office.snapshot().agents) if (a.currentTask) s.add(a.currentTask.id);
    return s;
  }

  claimed(taskId: string): boolean {
    if (this.store.getClaim(taskId)) return true;
    return Boolean(db.prepare(`SELECT 1 FROM events WHERE task_id = ? AND kind = 'status' AND text LIKE '%Claimed by%' LIMIT 1`).get(taskId));
  }

  runReconcile() {
    const agents = new Map(repo.listAgents().map(a => [a.id, a]));
    const tasks = repo.listTasks(undefined, 600).map(t => ({
      id: t.id, title: t.title ?? null, agentId: t.agentId, provider: agents.get(t.agentId)?.provider ?? 'unknown', status: t.status,
      parentTaskId: t.parentTaskId ?? null, dependsOn: t.dependsOn ?? null, reviewTaskId: t.reviewTaskId ?? null,
      createdAt: t.createdAt, startedAt: t.startedAt ?? null, finishedAt: t.finishedAt ?? null, resumes: t.resumes ?? 0, result: t.result ?? null,
    }));
    const claimed = new Set(tasks.filter(t => this.claimed(t.id)).map(t => t.id));
    const r = reconcile(this.engine, { now: Date.now(), tasks, liveTaskIds: this.liveTaskIds(), claimedTaskIds: claimed, lastSeen: (id) => this.store.lastSeen(id), offlineAfterMs: OFFLINE_AFTER_MS });
    this.lastReport = { at: Date.now(), ...r };
    if (r.reEmitted) this.store.audit('reconciler', 'reconcile', `${r.findings.length} finding(s), ${r.reEmitted} completion event(s) re-emitted`);
    return this.lastReport;
  }

  executionViews() {
    const agents = new Map(repo.listAgents().map(a => [a.id, a]));
    return repo.listTasks(undefined, 300).filter(t => ['queued', 'running', 'paused'].includes(t.status)).map(t => {
      const provider = agents.get(t.agentId)?.provider ?? 'unknown';
      const seen = this.store.lastSeen(t.agentId);
      return { taskId: t.id, title: t.title, agentId: t.agentId, provider, status: t.status, view: executionView({ provider, status: t.status, claimed: this.claimed(t.id), lastSeen: seen }, Date.now(), OFFLINE_AFTER_MS), lastSeen: seen };
    });
  }

  private githubRepos(): string[] {
    const fromEnv = (process.env.ORCH_GITHUB_REPOS ?? '').split(',').map(s => s.trim()).filter(Boolean);
    const fromSetting = (repo.getSetting(GH_REPOS_KEY) ?? '').split(',').map(s => s.trim()).filter(Boolean);
    return [...new Set([...fromEnv, ...fromSetting])];
  }

  /** Runtime GitHub polling config (no restart). Read-only use of the existing gh auth; never widens scopes. */
  setGithubRepos(repos: string[], actor: string) {
    const clean = [...new Set(repos.map(r => String(r).trim()).filter(Boolean))];
    for (const r of clean) if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(r)) throw new Error(`invalid repo "${r}" (owner/name)`);
    repo.setSetting(GH_REPOS_KEY, clean.join(','));
    this.store.audit(actor, 'github-config', `polling repos: ${clean.join(', ') || '(none)'}`);
    return { repos: this.githubRepos(), mode: process.env.GITHUB_WEBHOOK_SECRET ? 'webhook' : (this.githubRepos().length ? 'polling' : 'off') };
  }

  async pollGithub() {
    if (!this.enabled() || process.env.GITHUB_WEBHOOK_SECRET) return; // webhook mode → no polling
    for (const r of this.githubRepos()) {
      const out = await pollRepoEvents(r, this.store, ghFetcher, this.guard, Date.now(), (e) => this.engine.emit(attachWorkflow(this.store, e)));
      this.ghLast[r] = out;
    }
  }

  webhookHandler = (req: Request, res: Response) => {
    const secret = process.env.GITHUB_WEBHOOK_SECRET ?? '';
    if (!secret) return res.status(503).json({ error: 'Webhook disabled (GITHUB_WEBHOOK_SECRET not set) — polling mode' });
    const raw: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
    if (!verifyGithubSignature(secret, raw, String(req.headers['x-hub-signature-256'] ?? ''))) {
      this.store.audit('github', 'webhook-rejected', 'bad signature');
      return res.status(401).json({ error: 'bad signature' });
    }
    if (!this.enabled()) return res.status(202).json({ ok: true, ignored: 'orchestration disabled' });
    let body: any; try { body = JSON.parse(raw.toString('utf8')); } catch { return res.status(400).json({ error: 'bad json' }); }
    const name = String(req.headers['x-github-event'] ?? '');
    const delivery = String(req.headers['x-github-delivery'] ?? '');
    const events = normalizeGithubWebhook(name, delivery, body, this.guard).map(e => attachWorkflow(this.store, e));
    const results = events.map(e => this.engine.emit(e)).map(r => ({ id: r.event.id, duplicate: r.duplicate }));
    return res.json({ ok: true, events: results });
  };

  status() {
    const presence = this.store.listPresence().map(p => ({ agentId: p.agent_id, lastSeen: p.last_seen, online: Date.now() - Number(p.last_seen) <= OFFLINE_AFTER_MS }));
    const views = this.executionViews();
    return {
      ...this.engine.status(),
      githubMode: process.env.GITHUB_WEBHOOK_SECRET ? 'webhook' : (this.githubRepos().length ? 'polling' : 'off'),
      githubPoll: this.ghLast,
      presence,
      activeLeases: this.store.listLeases({ activeOnly: true, limit: 100 }),
      executionViews: views.reduce<Record<string, number>>((acc, v) => { acc[v.view] = (acc[v.view] ?? 0) + 1; return acc; }, {}),
      lastReconcile: this.lastReport ? { at: this.lastReport.at, findings: this.lastReport.findings.length, reEmitted: this.lastReport.reEmitted } : null,
      offlineAfterMin: OFFLINE_AFTER_MS / 60_000,
    };
  }

  mountRoutes(api: Router, wrap: (fn: (req: Request, res: Response) => unknown) => any) {
    const requireOwner = (req: Request) => { if (!this.isOwner(req)) { const e: any = new Error('Owner token required (x-owner-token)'); e.statusCode = 403; throw e; } };
    api.get('/orchestration/status', wrap(() => this.status()));
    api.get('/orchestration/workflows', wrap(req => this.store.listWorkflows({ active: req.query.all !== '1', limit: 200 }).map(w => ({ ...w, brief: w.brief.slice(0, 300) }))));
    api.get('/orchestration/workflows/:id', wrap(req => {
      const wf = this.store.getWorkflow(String(req.params.id)); if (!wf) throw new Error('Workflow not found');
      return { ...this.engine.workflowView(wf), audit: this.store.listAudit(wf.id, 80), events: this.store.listEvents({ workflowId: wf.id, limit: 80 }) };
    }));
    api.post('/orchestration/workflows', wrap(req => {
      const b = req.body ?? {};
      const input: CreateWorkflowInput = { ...b, actor: this.isOwner(req) ? 'owner' : String(b.actor ?? 'coordinator') };
      const wf = this.engine.createWorkflow(input);
      this.engine.tick();
      return this.engine.workflowView(this.store.getWorkflow(wf.id)!);
    }));
    // Agent/coordinator-facing structured reports (office token). Cannot carry owner decisions.
    api.post('/orchestration/workflows/:id/events', wrap(req => {
      const wf = this.store.getWorkflow(String(req.params.id)); if (!wf) throw new Error('Workflow not found');
      const type = String(req.body?.type ?? '') as OrchEventType;
      if (!['review.submitted', 'implementation.completed', 'coordinator.decision'].includes(type)) throw new Error('type must be review.submitted | implementation.completed | coordinator.decision');
      const scope = type === 'coordinator.decision' ? req.body?.payload : undefined;
      const revision = scope?.revision ?? wf.revision;
      const taskSuffix = scope?.taskId ? `:task:${scope.taskId}` : '';
      const key = String(req.body?.idempotencyKey ?? '') || `api:${type}:${wf.id}:r${revision}:${req.body?.payload?.reviewer ?? req.body?.actor ?? 'x'}:${req.body?.sha ?? ''}${taskSuffix}`;
      const r = this.engine.emit({ type, source: type === 'coordinator.decision' ? 'coordinator' : 'api', idempotencyKey: key, workflowId: wf.id, actor: req.body?.actor ? String(req.body.actor) : null, sha: req.body?.sha ? String(req.body.sha) : null, payload: req.body?.payload ?? {} });
      this.engine.tick();
      return { ok: true, eventId: r.event.id, duplicate: r.duplicate, status: this.store.getEvent(r.event.id)?.status };
    }));
    api.post('/orchestration/workflows/:id/recover-coordinator', wrap(req => {
      requireOwner(req);
      const wake = this.engine.recoverCoordinator(String(req.params.id), req.body ?? {});
      return { wakeId: wake.id, holderAgentId: wake.agentId, holderTaskId: wake.taskId, revision: wake.revision, sha: wake.sha, status: wake.status };
    }));
    api.post('/orchestration/workflows/:id/owner-decision', wrap(req => {
      requireOwner(req);
      const wf = this.store.getWorkflow(String(req.params.id)); if (!wf) throw new Error('Workflow not found');
      const decision = String(req.body?.decision ?? '');
      const r = this.engine.emit({ type: 'owner.decision', source: 'owner', idempotencyKey: String(req.body?.idempotencyKey ?? '') || `owner:${wf.id}:${decision}:${Date.now()}`, workflowId: wf.id, actor: 'owner', payload: { decision, note: req.body?.note ?? '', sha: req.body?.sha, by: req.body?.by } });
      this.engine.tick();
      return { ok: true, eventId: r.event.id, workflow: this.store.getWorkflow(wf.id) };
    }));
    api.get('/orchestration/events', wrap(req => this.store.listEvents({ status: req.query.status ? String(req.query.status) : undefined, limit: Math.min(500, Number(req.query.limit ?? 100)) })));
    api.post('/orchestration/events/redrive', wrap(req => { return { redriven: this.store.redriveDead(req.body?.id !== undefined ? Number(req.body.id) : undefined) }; }));
    api.get('/orchestration/audit', wrap(req => this.store.listAudit(req.query.workflowId ? String(req.query.workflowId) : undefined, 200)));
    api.post('/orchestration/reconcile', wrap(() => this.runReconcile()));
    api.get('/orchestration/reconcile', wrap(() => this.lastReport ?? this.runReconcile()));
    api.get('/orchestration/execution', wrap(() => this.executionViews()));
    api.get('/orchestration/policies', wrap(() => this.store.listPolicies()));
    api.put('/orchestration/policies', wrap(req => {
      const { projectId = '*', taskType = '*', policy = {} } = req.body ?? {};
      this.store.setPolicy(String(projectId), String(taskType), policy);
      this.store.audit(this.isOwner(req) ? 'owner' : 'coordinator', 'policy', `${projectId}/${taskType}: ${JSON.stringify(policy).slice(0, 400)}`);
      return this.store.resolvePolicy(projectId === '*' ? null : String(projectId), String(taskType));
    }));
    // Feature flag (rollback switch). Does not touch global Autopilot or Quota Guardian.
    api.get('/orchestration/github', wrap(() => ({ repos: this.githubRepos(), mode: process.env.GITHUB_WEBHOOK_SECRET ? 'webhook' : (this.githubRepos().length ? 'polling' : 'off'), last: this.ghLast })));
    api.put('/orchestration/github', wrap(async req => {
      const out = this.setGithubRepos(Array.isArray(req.body?.repos) ? req.body.repos : [], this.isOwner(req) ? 'owner' : 'coordinator');
      await this.pollGithub();
      return { ...out, last: this.ghLast };
    }));
    // Link an existing office task into a workflow (no new task is created).
    api.post('/orchestration/workflows/:id/adopt', wrap(req => {
      const wf = this.store.getWorkflow(String(req.params.id)); if (!wf) throw new Error('Workflow not found');
      const taskId = String(req.body?.taskId ?? ''); const t = repo.getTask(taskId); if (!t) throw new Error('Task not found');
      const kind = String(req.body?.kind ?? '');
      if (!['implement', 'rework', 'review', 'coordinate', 'integrate', 'verify'].includes(kind)) throw new Error('kind required');
      const r = this.engine.emit({ type: 'task.adopted', source: 'coordinator', idempotencyKey: `adopt-req:${wf.id}:${t.id}`, workflowId: wf.id, actor: 'coordinator', payload: { taskId: t.id, agentId: t.agentId, kind } });
      this.engine.tick();
      return { ok: true, duplicate: r.duplicate, status: this.store.getEvent(r.event.id)?.status, workflow: this.engine.workflowView(this.store.getWorkflow(wf.id)!) };
    }));
    api.post('/orchestration/flag', wrap(req => this.setEnabled(Boolean(req.body?.enabled), this.isOwner(req) ? 'owner' : 'coordinator')));
    // Peer-to-peer delegation (with duplicate fingerprint protection & bounded depth)
    api.post('/orchestration/delegate', wrap(req => {
      const b = req.body ?? {};
      const out = this.engine.delegatePeerWork({
        ...b,
        initiatorAgentId: String(b.initiatorAgentId ?? b.actor ?? (this.isOwner(req) ? 'owner' : '')),
      });
      this.engine.tick();
      return { ...out, workflow: this.engine.workflowView(this.store.getWorkflow(out.workflow.id)!) };
    }));
    api.post('/orchestration/workflows/:id/checkpoint', wrap(req => {
      const b = req.body ?? {};
      return this.engine.saveWorkflowCheckpoint(String(req.params.id), {
        branch: b.branch ?? null,
        sha: b.sha ?? null,
        worktreePath: b.worktreePath ?? null,
        diffSummary: String(b.diffSummary ?? ''),
        testsStatus: String(b.testsStatus ?? ''),
        nextAction: String(b.nextAction ?? ''),
        updatedBy: String(b.updatedBy ?? b.actor ?? 'peer'),
      });
    }));
    api.post('/orchestration/workflows/:id/handover', wrap(req => {
      const b = req.body ?? {};
      const res = this.engine.handoverImplementer(String(req.params.id), {
        reason: String(b.reason ?? 'peer handover'),
        actor: String(b.actor ?? (this.isOwner(req) ? 'owner' : 'peer')),
        checkpoint: b.checkpoint,
        preferredAgentId: b.preferredAgentId ? String(b.preferredAgentId) : null,
      });
      this.engine.tick();
      return res;
    }));
    api.post('/orchestration/workflows/:id/failover-coordinator', wrap(req => {
      const b = req.body ?? {};
      const res = this.engine.failoverCoordinator(String(req.params.id), {
        reason: String(b.reason ?? 'coordinator unavailable'),
        actor: String(b.actor ?? (this.isOwner(req) ? 'owner' : 'peer')),
        preferredAgentId: b.preferredAgentId ? String(b.preferredAgentId) : null,
      });
      this.engine.tick();
      return res;
    }));
    // Temporary execution leases & monotonic fencing tokens
    api.get('/orchestration/leases', wrap(req => this.store.listLeases({
      activeOnly: req.query.all !== '1',
      leaseType: req.query.type ? (String(req.query.type) as any) : undefined,
      ownerAgentId: req.query.owner ? String(req.query.owner) : undefined,
      workflowId: req.query.workflowId ? String(req.query.workflowId) : undefined,
      limit: Math.min(500, Number(req.query.limit ?? 200)),
    })));
    api.get('/orchestration/leases/audit', wrap(req => this.store.listLeaseAudit(
      req.query.resourceKey ? String(req.query.resourceKey) : undefined,
      Math.min(500, Number(req.query.limit ?? 100)),
    )));
    api.post('/orchestration/leases/acquire', wrap(req => {
      const b = req.body ?? {};
      return this.store.acquireLease({
        resourceKey: String(b.resourceKey ?? ''),
        leaseType: (b.leaseType ?? 'task') as any,
        ownerAgentId: String(b.ownerAgentId ?? ''),
        workflowId: b.workflowId ?? null,
        taskId: b.taskId ?? null,
        ttlMs: b.ttlMs ? Number(b.ttlMs) : undefined,
        reason: String(b.reason ?? ''),
        actor: String(b.actor ?? b.ownerAgentId ?? 'peer'),
      });
    }));
    api.post('/orchestration/leases/renew', wrap(req => {
      const b = req.body ?? {};
      return this.store.renewLease(String(b.resourceKey ?? ''), String(b.ownerAgentId ?? ''), Number(b.fencingToken ?? 0), b.ttlMs ? Number(b.ttlMs) : undefined);
    }));
    api.post('/orchestration/leases/release', wrap(req => {
      const b = req.body ?? {};
      return this.store.releaseLease(String(b.resourceKey ?? ''), String(b.ownerAgentId ?? ''), b.fencingToken !== undefined ? Number(b.fencingToken) : undefined, String(b.reason ?? 'released'));
    }));
    api.post('/orchestration/leases/takeover', wrap(req => {
      const b = req.body ?? {};
      return this.store.takeoverLease({
        resourceKey: String(b.resourceKey ?? ''),
        leaseType: (b.leaseType ?? 'task') as any,
        newOwnerAgentId: String(b.newOwnerAgentId ?? ''),
        workflowId: b.workflowId ?? null,
        taskId: b.taskId ?? null,
        ttlMs: b.ttlMs ? Number(b.ttlMs) : undefined,
        actor: String(b.actor ?? (this.isOwner(req) ? 'owner' : 'peer')),
        reason: String(b.reason ?? 'safe takeover'),
      });
    }));
  }
}
