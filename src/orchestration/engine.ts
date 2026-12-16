// Event-driven workflow engine: persistent event queue + workflow state machine + wake dispatcher.
//
// Zero-token waiting: everything here is plain code driven by DB rows and timers. Agents are only woken
// (= model usage) through tryDispatch(), which (1) is idempotent per wake key, (2) always asks the Quota
// Guardian first and (3) never clears a hold or treats an expected reset time as recovery.
import { randomUUID } from 'node:crypto';
import { OrchestrationStore } from './store.ts';
import { parseDecision, parsePassFail, parseSha, parseVerdict, shaEq } from './parse.ts';
import {
  TERMINAL_STATES,
  type Clock, type DynamicRole, type ExecutionLease, type ExecutionPort, type OrchEvent, type OrchEventInput,
  type ReviewPolicy, type ReviewRecord, type TaskPriority, type Verdict, type WakeKind, type WakeRecord,
  type Workflow, type WorkflowCheckpoint, type WorkflowState,
} from './types.ts';

export interface TaskSnapshot { id: string; projectId?: string | null; agentId: string; status: string; result: string | null; error: string | null; title?: string | null }

interface CoordinatorRecovery {
  revision: number;
  sha: string;
  cancelledWakeId: string;
  holderAgentId: string;
  holderTaskId: string;
}

function recoveryKey(workflowId: string, revision: number) {
  return `recover-coordinate:${workflowId}:r${revision}`;
}

export interface EnginePorts extends ExecutionPort {
  taskSnapshot(taskId: string): TaskSnapshot | undefined;
  listAgents?: () => string[];
}

export interface CreateWorkflowInput {
  id?: string;
  projectId?: string | null;
  title: string;
  taskType?: string;
  brief?: string;
  acceptanceCriteria?: string;
  responsibleAgentId: string;
  fallbackAgentIds?: string[];
  branch?: string | null;
  sha?: string | null;
  githubRef?: string | null;
  parentWorkflowId?: string | null;
  initiatorAgentId?: string | null;
  worktreePath?: string | null;
  fileScope?: string[];
  priority?: TaskPriority;
  requiredCapabilities?: string[];
  dependencies?: string[];
  relatedGdd?: string | null;
  checkpoint?: WorkflowCheckpoint | null;
  fingerprint?: string | null;
  delegationDepth?: number;
  policy?: Partial<ReviewPolicy>;
  revision?: number;
  reworkCount?: number;
  /** Where to start: implement (wake responsible), review (request reviews for sha), or adopt existing tasks only. */
  startAt?: 'implement' | 'review' | 'adopt' | 'owner';
  /** Existing office tasks to attach (e.g. live reviews already running) — their completions drive the workflow. */
  adopt?: Array<{ taskId: string; kind: WakeKind; agentId: string; revision?: number; sha?: string | null }>;
  /** Reviews that already exist (e.g. recovered from history) for the current revision/SHA. */
  priorReviews?: Array<{ reviewer: string; verdict: Verdict; summary: string; taskId?: string | null; sha?: string | null }>;
  actor?: string;
}

export interface PeerDelegationInput {
  initiatorAgentId: string;
  projectId?: string | null;
  title: string;
  taskType?: string;
  scope: string;
  reason: string;
  acceptanceCriteria: string;
  evidence: string;
  fingerprint?: string | null;
  parentWorkflowId?: string | null;
  responsibleAgentId?: string | null;
  fallbackAgentIds?: string[];
  branch?: string | null;
  sha?: string | null;
  githubRef?: string | null;
  worktreePath?: string | null;
  fileScope?: string[];
  priority?: TaskPriority;
  requiredCapabilities?: string[];
  dependencies?: string[];
  relatedGdd?: string | null;
  policy?: Partial<ReviewPolicy>;
}

export interface EngineOptions {
  store: OrchestrationStore;
  clock: Clock;
  ports: EnginePorts;
  enabled?: () => boolean;
  tickMs?: number;
  maintenanceMs?: number;
  log?: (msg: string) => void;
}

const BACKOFF_BASE_MS = 1000;
const BACKOFF_MAX_MS = 5 * 60_000;
const MAX_WAKE_ATTEMPTS = 5;

export class OrchestrationEngine {
  readonly store: OrchestrationStore;
  private clock: Clock;
  private ports: EnginePorts;
  private enabledFn: () => boolean;
  private tickMs: number;
  private maintenanceMs: number;
  private log: (msg: string) => void;
  private tickHandle: { cancel(): void } | null = null;
  private kickHandle: { cancel(): void } | null = null;
  private processing = false;
  private lastMaintenanceAt = 0;
  readonly health = {
    running: false,
    startedAt: null as number | null,
    lastTickAt: null as number | null,
    lastDeliveredAt: null as number | null,
    lastError: null as string | null,
    lastErrorAt: null as number | null,
    ticks: 0,
    delivered: 0,
  };

  constructor(opts: EngineOptions) {
    this.store = opts.store;
    this.clock = opts.clock;
    this.ports = opts.ports;
    this.enabledFn = opts.enabled ?? (() => true);
    this.tickMs = opts.tickMs ?? 2000;
    this.maintenanceMs = opts.maintenanceMs ?? 60_000;
    this.log = opts.log ?? (() => {});
  }

  enabled() { return this.enabledFn(); }

  // ---------------- Listener lifecycle (no LLM; a DB poll + timers)
  start() {
    if (this.health.running) return;
    const recovered = this.store.recoverProcessing();
    if (recovered) this.store.audit('listener', 'recover-processing', `${recovered} event(s) returned to pending after restart`);
    this.health.running = true;
    this.health.startedAt = this.clock.now();
    this.scheduleTick();
  }
  stop() {
    this.health.running = false;
    this.tickHandle?.cancel(); this.tickHandle = null;
    this.kickHandle?.cancel(); this.kickHandle = null;
  }
  private scheduleTick() {
    if (!this.health.running) return;
    this.tickHandle = this.clock.setTimeout(() => { this.tick(); this.scheduleTick(); }, this.tickMs);
  }
  private kick() {
    if (!this.health.running || this.kickHandle) return;
    this.kickHandle = this.clock.setTimeout(() => { this.kickHandle = null; this.tick(); }, 0);
  }
  tick() {
    this.health.ticks++;
    this.health.lastTickAt = this.clock.now();
    if (!this.enabled()) return; // feature flag off: events stay pending, nothing is dispatched
    this.processPending();
    if (this.clock.now() - this.lastMaintenanceAt >= this.maintenanceMs) {
      this.lastMaintenanceAt = this.clock.now();
      this.maintenance();
    }
  }

  /** Plain-code periodic checks: expired leases, held wakes vs Quota Guardian, blocked integration leases, reviewer timeouts. Emits events only. */
  maintenance() {
    const expired = this.store.expireStaleLeases();
    for (const l of expired) {
      if (l.workflowId) {
        this.emit({
          type: 'lease.expired', source: 'timer',
          idempotencyKey: `lease.expired:${l.id}:${l.fencingToken}`,
          workflowId: l.workflowId, target: l.ownerAgentId,
          payload: { leaseId: l.id, resourceKey: l.resourceKey, leaseType: l.leaseType, fencingToken: l.fencingToken },
        });
      }
    }
    for (const w of this.store.wakesByStatus('held-quota')) {
      const q = this.ports.quota(w.agentId);
      if (q.allowed) {
        this.emit({ type: 'quota.recovered', source: 'timer', idempotencyKey: `quota.recovered:${w.id}:${w.attempts}`, workflowId: w.workflowId, target: w.agentId, payload: { wakeId: w.id, poolId: q.poolId, state: q.state } });
      }
    }
    for (const w of this.store.wakesByStatus('pending')) {
      // Wakes whose dispatch threw (e.g. agent queue full or integration lease busy) are retried here, bounded.
      const wf = this.store.getWorkflow(w.workflowId);
      if (!wf || TERMINAL_STATES.has(wf.state)) { this.store.updateWake(w.id, { status: 'superseded' }); continue; }
      this.tryDispatch(w, wf, null);
    }
    const now = this.clock.now();
    for (const w of this.store.wakesByStatus('dispatched')) {
      if (w.kind !== 'review' || !w.dispatchedAt) continue;
      const wf = this.store.getWorkflow(w.workflowId);
      if (!wf || TERMINAL_STATES.has(wf.state) || wf.revision !== w.revision) continue;
      if (now - w.dispatchedAt >= wf.policy.reviewTimeoutMs) {
        this.emit({ type: 'reviewer.timeout', source: 'timer', idempotencyKey: `reviewer.timeout:${w.id}`, workflowId: wf.id, target: w.agentId, payload: { wakeId: w.id } });
      }
    }
  }

  // ---------------- Event intake
  emit(input: OrchEventInput) {
    if (input.type === 'coordinator.decision' && input.workflowId && input.actor
        && input.payload?.revision == null && input.payload?.taskId == null) {
      // Legacy callers name only the actor. Capture its assignment before the queued event can cross a handback.
      // Once a workflow has been recovered, the same agent can hold a new assignment on the same SHA, so a late
      // decision from its cancelled task looks identical to a current one. From then on the sender must name its
      // own taskId or revision; inferring it here would hand the stale decision the new assignment (review b7786fb2).
      const wf = this.store.getWorkflow(input.workflowId);
      const recovered = !!wf && this.store.wakesFor(wf.id).some(w => w.idempotencyKey === recoveryKey(wf.id, w.revision));
      if (wf?.state === 'WAITING_FOR_COORDINATOR' && !recovered) {
        const wake = this.store.wakesFor(wf.id).find(w => w.kind === 'coordinate' && w.revision === wf.revision
          && w.agentId === input.actor && w.status === 'dispatched');
        if (wake?.taskId) input = { ...input, payload: { ...input.payload, taskId: wake.taskId } };
      }
    }
    const res = this.store.enqueue(input);
    if (res.duplicate) this.store.audit(input.actor ?? input.source, 'duplicate-event', `${input.type} ${input.idempotencyKey}`, { eventId: res.event.id, workflowId: input.workflowId });
    else this.kick();
    return res;
  }

  processPending(limit = 500): number {
    if (this.processing) return 0;
    this.processing = true;
    let n = 0;
    try {
      for (;;) {
        const due = this.store.dueEvents(50);
        if (!due.length) break;
        for (const ev of due) {
          this.deliver(ev);
          n++;
          if (n >= limit) return n;
        }
      }
    } finally { this.processing = false; }
    return n;
  }

  private deliver(ev: OrchEvent) {
    this.store.markEvent(ev.id, 'processing');
    try {
      // Not wrapped in one SQL transaction: dispatch goes through Office (own transactions + in-memory queue).
      // Handlers are idempotent (wake keys, review PKs, event idempotency keys) so at-least-once is safe.
      const outcome = this.handle(ev);
      this.store.markEvent(ev.id, outcome === 'ignored' ? 'ignored' : 'delivered');
      this.health.delivered++;
      this.health.lastDeliveredAt = this.clock.now();
    } catch (e: any) {
      const attempts = ev.attempts + 1;
      const msg = String(e?.message ?? e).slice(0, 1000);
      this.health.lastError = msg; this.health.lastErrorAt = this.clock.now();
      if (attempts >= ev.maxAttempts) {
        this.store.markEvent(ev.id, 'dead', { error: msg, attempts });
        this.store.audit('listener', 'dead-letter', `${ev.type} #${ev.id}: ${msg}`, { eventId: ev.id, workflowId: ev.workflowId });
      } else {
        const delay = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** attempts);
        this.store.markEvent(ev.id, 'pending', { error: msg, attempts, nextAttemptAt: this.clock.now() + delay });
        this.store.audit('listener', 'retry', `${ev.type} #${ev.id} attempt ${attempts}: ${msg}`, { eventId: ev.id, workflowId: ev.workflowId });
      }
    }
  }

  // ---------------- Workflows
  /** An authenticated Owner binds an already running Office task to this one decision slot. */
  recoverCoordinator(workflowId: string, input: CoordinatorRecovery): WakeRecord {
    if (!this.enabled()) throw new Error('Orchestration disabled');
    if (!Number.isSafeInteger(input.revision) || input.revision < 1 || !/^[a-f0-9]{7,40}$/i.test(input.sha ?? '')
        || ![input.cancelledWakeId, input.holderAgentId, input.holderTaskId].every(v => typeof v === 'string' && v.trim())) {
      throw new Error('Expected revision, SHA, cancelledWakeId, holderAgentId and holderTaskId');
    }
    return this.store.tx(() => {
      const key = recoveryKey(workflowId, input.revision);
      const existing = this.store.getWakeByKey(key);
      if (existing) {
        if (existing.taskId === input.holderTaskId && existing.agentId === input.holderAgentId
            && existing.context === input.cancelledWakeId && existing.sha === input.sha) return existing;
        throw new Error('Recovery slot already claimed');
      }
      const wf = this.store.getWorkflow(workflowId);
      if (!wf || wf.revision !== input.revision || wf.sha !== input.sha
          || !['WAITING_FOR_COORDINATOR', 'WAITING_FOR_REVIEW', 'WAITING_FOR_AGENT'].includes(wf.state)) {
        throw new Error('Workflow is outside the requested review checkpoint');
      }
      const wakes = this.store.wakesFor(wf.id);
      const old = wakes.find(w => w.id === input.cancelledWakeId && w.kind === 'coordinate' && w.status === 'failed'
        && w.revision === wf.revision && w.sha === wf.sha && w.agentId === wf.policy.coordinatorAgentId);
      if (!old?.taskId || this.ports.taskSnapshot(old.taskId)?.status !== 'cancelled') throw new Error('Previous coordinator task must be cancelled');
      if (wakes.some(w => ['dispatched', 'held-quota', 'pending'].includes(w.status))) throw new Error('Workflow still has an open wake');
      const reviews = this.store.reviewsFor(wf.id, wf.revision, wf.sha).filter(r => r.verdict !== 'COMMENT');
      if (reviews.length < wf.policy.quorum || !reviews.some(r => r.verdict === 'APPROVED')
          || !reviews.some(r => r.verdict === 'CHANGES_REQUESTED')) throw new Error('Expected conflicting reviews at quorum');
      const holder = this.ports.taskSnapshot(input.holderTaskId);
      if (!holder || holder.status !== 'running' || holder.agentId !== input.holderAgentId || holder.projectId !== wf.projectId
          || this.store.getWakeByTask(holder.id)) throw new Error('Expected an unbound running holder task in this project');
      const info = this.requireRecoveryAgent(holder.agentId);
      const { wake } = this.store.insertWakeOnce({
        idempotencyKey: key, workflowId, revision: wf.revision, sha: wf.sha, kind: 'coordinate',
        agentId: holder.agentId, taskId: holder.id, status: 'dispatched', intendedState: 'WAITING_FOR_COORDINATOR',
        providerClass: info.providerClass, reason: 'Owner adopted running acting coordinator', context: old.id,
      });
      this.setState(wf, 'WAITING_FOR_COORDINATOR', { nextAction: `decision by ${holder.agentId}`,
        nextExpectedEvent: `task.completed (${holder.id})`, waitingReason: null, resumeState: null });
      this.store.saveWorkflow(wf);
      this.store.audit('owner', 'coordinate-recovered', `${old.id}/${old.taskId} → ${holder.agentId}/${holder.id} @ ${wf.sha}`, { workflowId });
      return wake;
    });
  }

  private requireRecoveryAgent(id: string) {
    const info = this.ports.agentInfo(id);
    const quota = this.ports.quota(id);
    if (!info.exists || !info.online || info.providerClass === 'unknown' || !quota.allowed
        || !['NORMAL', 'CAUTION', 'CONSERVE', 'UNLIMITED', 'UNMANAGED'].includes(quota.state)) throw new Error(`Agent ${id} unavailable for recovery`);
    return info;
  }

  /**
   * Dynamic role assignment selector: picks the best eligible peer by availability, online status,
   * quota health (never wakes held pools), required capabilities, worktree lease safety, and
   * exclusion rules (e.g. anti-self-review).
   */
  selectEligibleAgent(opts: {
    role: DynamicRole;
    preferred: Array<string | null | undefined>;
    exclude?: Iterable<string>;
    requiredCapabilities?: string[];
    worktreePath?: string | null;
    workflowId?: string;
    allowOffline?: boolean;
  }): string | null {
    const excluded = new Set(opts.exclude ?? []);
    const reqCaps = (opts.requiredCapabilities ?? []).map(c => c.toLowerCase());
    const ordered: string[] = [];
    const seen = new Set<string>();
    const add = (id: string | null | undefined) => {
      if (!id || seen.has(id) || excluded.has(id)) return;
      seen.add(id);
      ordered.push(id);
    };
    for (const p of opts.preferred) add(p);
    for (const discovered of this.ports.listAgents?.() ?? []) add(discovered);

    const eligible: Array<{ id: string; score: number; order: number }> = [];
    for (let i = 0; i < ordered.length; i++) {
      const id = ordered[i];
      const info = this.ports.agentInfo(id);
      if (!info.exists || info.providerClass === 'unknown') continue;
      if (!opts.allowOffline && !info.online) continue;
      const q = this.ports.quota(id);
      if (!q.allowed) continue;
      if (reqCaps.length && info.capabilities) {
        const have = new Set(info.capabilities.map(c => c.toLowerCase()));
        if (!reqCaps.every(c => have.has(c))) continue;
      }
      if (opts.worktreePath) {
        const wt = this.store.getActiveLease(`worktree:${opts.worktreePath.toLowerCase()}`);
        if (wt && wt.ownerAgentId !== id && wt.workflowId !== opts.workflowId) continue;
      }
      const quotaScore = q.state === 'UNLIMITED' || q.state === 'UNMANAGED' || q.state === 'NORMAL' ? 30
        : q.state === 'CAUTION' ? 20
        : q.state === 'CONSERVE' ? 10 : 15;
      const loadPenalty = (info.activeTasks ?? 0) * 5;
      const prefBonus = i < opts.preferred.length ? 50 - i * 5 : 0;
      eligible.push({ id, score: prefBonus + quotaScore - loadPenalty, order: i });
    }
    if (!eligible.length) return null;
    eligible.sort((a, b) => b.score - a.score || a.order - b.order);
    return eligible[0].id;
  }

  /** Save/update structured checkpoint on a workflow (used by failover & restart recovery). */
  saveWorkflowCheckpoint(workflowId: string, cp: Omit<WorkflowCheckpoint, 'updatedAt'>): Workflow {
    const wf = this.store.getWorkflow(workflowId);
    if (!wf) throw new Error(`Workflow "${workflowId}" not found`);
    wf.checkpoint = { ...cp, updatedAt: this.clock.now() };
    if (cp.sha) wf.sha = cp.sha;
    if (cp.branch) wf.branch = cp.branch;
    if (cp.worktreePath) wf.worktreePath = cp.worktreePath;
    this.store.saveWorkflow(wf);
    this.store.audit(cp.updatedBy, 'checkpoint-saved', `${cp.branch ?? '?'}@${cp.sha ?? '?'} · ${cp.nextAction.slice(0, 200)}`, { workflowId: wf.id });
    return wf;
  }

  /** Peer-to-peer delegation with mandatory acceptance/evidence, bounded depth, and duplicate fingerprint protection. */
  delegatePeerWork(input: PeerDelegationInput): { duplicate: boolean; workflow: Workflow; reason: string } {
    if (!input.initiatorAgentId?.trim()) throw new Error('initiatorAgentId required');
    if (!input.scope?.trim() || !input.reason?.trim() || !input.acceptanceCriteria?.trim() || !input.evidence?.trim()) {
      throw new Error('Peer delegation requires scope, reason, acceptanceCriteria, and evidence');
    }
    const projectId = input.projectId ?? null;
    const taskType = input.taskType?.trim() || 'bug';
    let depth = 0;
    const explicitCap = input.policy?.maxDelegationDepth;
    let maxDepth = explicitCap ?? 4;
    if (input.parentWorkflowId) {
      const parent = this.store.getWorkflow(input.parentWorkflowId);
      if (!parent) throw new Error(`Parent workflow "${input.parentWorkflowId}" not found`);
      depth = (parent.delegationDepth ?? 0) + 1;
      const parentCap = parent.policy.maxDelegationDepth ?? 4;
      maxDepth = explicitCap !== undefined ? Math.min(explicitCap, parentCap) : parentCap;
      if (depth > maxDepth) throw new Error(`Delegation depth ${depth} exceeds maxDelegationDepth (${maxDepth})`);
    }
    const normFp = (input.fingerprint?.trim() || `${taskType}:${input.scope.trim()}`).toLowerCase().replace(/\s+/g, ' ');
    const existing = this.store.findActiveWorkflowByFingerprint(projectId, normFp);
    if (existing) {
      this.store.audit(
        input.initiatorAgentId,
        'duplicate-delegation-merged',
        `Matched active workflow ${existing.id.slice(0, 8)} (fp="${normFp}"); co-report evidence: ${input.evidence.slice(0, 300)}`,
        { workflowId: existing.id },
      );
      return { duplicate: true, workflow: existing, reason: `Duplicate fingerprint "${normFp}" merged into active workflow ${existing.id}` };
    }
    const chosenImplementer = input.responsibleAgentId
      ?? this.selectEligibleAgent({
        role: 'implementer',
        preferred: input.fallbackAgentIds ?? [],
        requiredCapabilities: input.requiredCapabilities,
        worktreePath: input.worktreePath,
      })
      ?? input.initiatorAgentId;
    const wf = this.createWorkflow({
      projectId,
      title: input.title,
      taskType,
      brief: `Scope: ${input.scope}\nReason: ${input.reason}\nEvidence: ${input.evidence}`,
      acceptanceCriteria: input.acceptanceCriteria,
      responsibleAgentId: chosenImplementer,
      fallbackAgentIds: input.fallbackAgentIds,
      branch: input.branch,
      sha: input.sha,
      githubRef: input.githubRef,
      parentWorkflowId: input.parentWorkflowId,
      initiatorAgentId: input.initiatorAgentId,
      worktreePath: input.worktreePath,
      fileScope: input.fileScope,
      priority: input.priority ?? 'P1',
      requiredCapabilities: input.requiredCapabilities,
      dependencies: input.dependencies,
      relatedGdd: input.relatedGdd,
      fingerprint: normFp,
      delegationDepth: depth,
      policy: { ...(input.policy ?? {}), maxDelegationDepth: maxDepth },
      actor: input.initiatorAgentId,
    });
    return { duplicate: false, workflow: wf, reason: 'Created peer-delegated workflow' };
  }

  /** Handover implementation ownership from last checkpoint to an eligible replacement peer (never waking held pools). */
  handoverImplementer(
    workflowId: string,
    opts: { reason: string; actor: string; checkpoint?: Omit<WorkflowCheckpoint, 'updatedAt'>; preferredAgentId?: string | null },
  ): { ok: boolean; fromAgentId: string; toAgentId: string | null; fencingToken: number; reason: string } {
    const wf = this.store.getWorkflow(workflowId);
    if (!wf || TERMINAL_STATES.has(wf.state)) throw new Error(`Active workflow "${workflowId}" not found`);
    const fromAgent = wf.responsibleAgentId;
    if (opts.checkpoint) this.saveWorkflowCheckpoint(wf.id, opts.checkpoint);
    const refreshed = this.store.getWorkflow(wf.id)!;
    const activeReviewers = this.store.reviewsFor(refreshed.id, refreshed.revision, refreshed.sha).map(r => r.reviewer);
    const replacement = this.selectEligibleAgent({
      role: 'implementer',
      preferred: [opts.preferredAgentId, ...refreshed.fallbackAgentIds],
      exclude: [fromAgent, ...activeReviewers],
      requiredCapabilities: refreshed.requiredCapabilities,
      worktreePath: refreshed.worktreePath,
      workflowId: refreshed.id,
    });
    if (!replacement) {
      refreshed.blocker = `handover-waiting: ${opts.reason}`;
      this.setState(refreshed, 'WAITING_FOR_QUOTA', {
        resumeState: refreshed.state === 'WAITING_FOR_QUOTA' ? (refreshed.resumeState ?? 'IMPLEMENTING') : refreshed.state,
        waitingReason: `No eligible replacement for ${fromAgent} (${opts.reason})`,
        nextExpectedEvent: 'quota.recovered or peer available',
      });
      this.store.saveWorkflow(refreshed);
      this.store.audit(opts.actor, 'handover-deferred', `${fromAgent} → none eligible (${opts.reason})`, { workflowId: refreshed.id });
      return { ok: false, fromAgentId: fromAgent, toAgentId: null, fencingToken: 0, reason: 'No eligible replacement available' };
    }
    const taskLease = this.store.takeoverLease({
      resourceKey: `task:${refreshed.id}`,
      leaseType: 'task',
      newOwnerAgentId: replacement,
      workflowId: refreshed.id,
      actor: opts.actor,
      reason: `Implementer handover ${fromAgent} → ${replacement}: ${opts.reason}`,
    });
    if (refreshed.worktreePath) {
      this.store.takeoverLease({
        resourceKey: `worktree:${refreshed.worktreePath.toLowerCase()}`,
        leaseType: 'worktree',
        newOwnerAgentId: replacement,
        workflowId: refreshed.id,
        actor: opts.actor,
        reason: `Worktree handover ${fromAgent} → ${replacement}`,
      });
    }
    for (const w of this.store.wakesFor(refreshed.id)) {
      if ((w.kind === 'implement' || w.kind === 'rework') && w.agentId === fromAgent && ['pending', 'held-quota', 'dispatched'].includes(w.status)) {
        this.store.updateWake(w.id, { status: 'superseded' });
      }
    }
    refreshed.responsibleAgentId = replacement;
    refreshed.blocker = null;
    refreshed.roleAssignments = { ...(refreshed.roleAssignments ?? {}), implementer: replacement, recovery: opts.actor };
    this.store.saveWorkflow(refreshed);
    this.store.audit(opts.actor, 'implementer-handover', `${fromAgent} → ${replacement} (fencingToken=${taskLease.fencingToken}): ${opts.reason}`, { workflowId: refreshed.id });
    const kind: WakeKind = refreshed.reworkCount > 0 ? 'rework' : 'implement';
    const intended: WorkflowState = kind === 'rework' ? 'REWORK_REQUIRED' : 'IMPLEMENTING';
    const cpSummary = refreshed.checkpoint
      ? `Checkpoint handover from ${fromAgent}: branch=${refreshed.checkpoint.branch ?? '?'} sha=${refreshed.checkpoint.sha ?? '?'} worktree=${refreshed.checkpoint.worktreePath ?? '?'} diff=${refreshed.checkpoint.diffSummary} tests=${refreshed.checkpoint.testsStatus} next=${refreshed.checkpoint.nextAction}`
      : `Handover from ${fromAgent}: ${opts.reason}`;
    this.wakeOne(refreshed, kind, replacement, `handover from ${fromAgent}: ${opts.reason}`, intended, null, cpSummary);
    return { ok: true, fromAgentId: fromAgent, toAgentId: replacement, fencingToken: taskLease.fencingToken, reason: `Handed over to ${replacement}` };
  }

  /** Peer coordinator takeover: revokes old coordinator lease, increments fencingToken, and assigns a new eligible peer coordinator. */
  failoverCoordinator(
    workflowId: string,
    opts: { reason: string; actor: string; preferredAgentId?: string | null },
  ): { ok: boolean; fromCoordinator: string | null; toCoordinator: string | null; fencingToken: number; lease?: ExecutionLease; reason: string } {
    const wf = this.store.getWorkflow(workflowId);
    if (!wf || TERMINAL_STATES.has(wf.state)) throw new Error(`Active workflow "${workflowId}" not found`);
    const prevCoord = wf.coordinatorAgentId ?? wf.policy.coordinatorAgentId ?? null;
    const replacement = this.selectEligibleAgent({
      role: 'coordinator',
      preferred: [opts.preferredAgentId, ...(wf.policy.fallbackCoordinators ?? []), wf.policy.coordinatorAgentId],
      exclude: prevCoord ? [prevCoord, wf.responsibleAgentId] : [wf.responsibleAgentId],
      workflowId: wf.id,
    });
    if (!replacement) {
      this.toOwner(wf, `Coordinator failover failed (${opts.reason}); no eligible peer coordinator`, null, 'coordinator-unavailable');
      return { ok: false, fromCoordinator: prevCoord, toCoordinator: null, fencingToken: wf.coordinatorFencingToken ?? 0, reason: 'No eligible peer coordinator available' };
    }
    const lease = this.store.takeoverLease({
      resourceKey: `coordination:${wf.id}`,
      leaseType: 'coordination',
      newOwnerAgentId: replacement,
      workflowId: wf.id,
      actor: opts.actor,
      reason: `Coordinator failover ${prevCoord ?? 'none'} → ${replacement}: ${opts.reason}`,
    });
    for (const w of this.store.wakesFor(wf.id)) {
      if (w.kind === 'coordinate' && w.revision === wf.revision && ['pending', 'held-quota', 'dispatched'].includes(w.status)) {
        this.store.updateWake(w.id, { status: 'superseded' });
      }
    }
    wf.coordinatorAgentId = replacement;
    wf.coordinatorFencingToken = lease.fencingToken;
    wf.roleAssignments = { ...(wf.roleAssignments ?? {}), coordinator: replacement };
    this.store.saveWorkflow(wf);
    this.store.audit(opts.actor, 'coordinator-failover', `${prevCoord ?? 'none'} → ${replacement} (fencingToken=${lease.fencingToken}): ${opts.reason}`, { workflowId: wf.id });
    const reviews = this.store.reviewsFor(wf.id, wf.revision, wf.sha);
    this.wakeOne(wf, 'coordinate', replacement, `coordinator takeover (token=${lease.fencingToken}): ${opts.reason}`, 'WAITING_FOR_COORDINATOR', null, `${opts.reason}\n${this.reviewDigest(reviews)}`);
    return { ok: true, fromCoordinator: prevCoord, toCoordinator: replacement, fencingToken: lease.fencingToken, lease, reason: `Coordinator transferred to ${replacement}` };
  }

  private integrationResourceKey(wf: Workflow): string {
    return `integration:${wf.projectId ?? 'global'}:${wf.branch ?? 'default'}`;
  }

  createWorkflow(input: CreateWorkflowInput): Workflow {
    const now = this.clock.now();
    const taskType = input.taskType?.trim() || 'feature';
    const wf: Workflow = {
      id: input.id ?? randomUUID(),
      projectId: input.projectId ?? null,
      title: input.title.trim(),
      taskType,
      state: 'IMPLEMENTING',
      resumeState: null,
      revision: input.revision ?? 1,
      sha: input.sha ?? null,
      branch: input.branch ?? null,
      githubRef: input.githubRef ?? null,
      acceptanceCriteria: input.acceptanceCriteria ?? '',
      brief: input.brief ?? '',
      policy: this.store.resolvePolicy(input.projectId ?? null, taskType, input.policy),
      reworkCount: input.reworkCount ?? 0,
      responsibleAgentId: input.responsibleAgentId,
      fallbackAgentIds: input.fallbackAgentIds ?? [],
      nextAction: 'initialising',
      nextExpectedEvent: 'workflow.created',
      waitingReason: null,
      lastWakeAt: null,
      lastWakeReason: null,
      parentWorkflowId: input.parentWorkflowId ?? null,
      initiatorAgentId: input.initiatorAgentId ?? input.actor ?? null,
      coordinatorAgentId: null,
      coordinatorFencingToken: 0,
      worktreePath: input.worktreePath ?? null,
      fileScope: input.fileScope ?? [],
      priority: input.priority ?? 'P1',
      requiredCapabilities: input.requiredCapabilities ?? [],
      dependencies: input.dependencies ?? [],
      relatedGdd: input.relatedGdd ?? null,
      blocker: null,
      checkpoint: input.checkpoint ?? null,
      fingerprint: input.fingerprint ?? null,
      delegationDepth: input.delegationDepth ?? 0,
      roleAssignments: {
        ...(input.initiatorAgentId || input.actor ? { initiator: input.initiatorAgentId ?? input.actor } : {}),
        implementer: input.responsibleAgentId,
      },
      createdAt: now,
      updatedAt: now,
    };
    if (!wf.title) throw new Error('Workflow title required');
    if (!this.ports.agentInfo(wf.responsibleAgentId).exists) throw new Error(`Responsible agent "${wf.responsibleAgentId}" not found`);
    this.store.tx(() => {
      this.store.insertWorkflow(wf);
      for (const r of input.priorReviews ?? []) {
        this.store.upsertReview({ workflowId: wf.id, revision: wf.revision, sha: r.sha ?? wf.sha, reviewer: r.reviewer, verdict: r.verdict, summary: r.summary, taskId: r.taskId ?? null, source: 'api', submittedAt: now });
      }
      this.store.audit(input.actor ?? 'api', 'workflow-created', `${wf.title} (${taskType}) responsible=${wf.responsibleAgentId} startAt=${input.startAt ?? 'implement'}`, { workflowId: wf.id });
    });
    this.emit({
      type: 'workflow.created', source: 'api', idempotencyKey: `workflow.created:${wf.id}`, workflowId: wf.id, projectId: wf.projectId,
      actor: input.actor ?? 'api', payload: { startAt: input.startAt ?? 'implement', adopt: input.adopt ?? [] },
    });
    return this.store.getWorkflow(wf.id)!;
  }

  // ---------------- Event handlers (run inside a DB transaction; must be idempotent)
  private handle(ev: OrchEvent): 'delivered' | 'ignored' {
    if (ev.workflowId && ['coordinator.decision', 'task.adopted', 'implementation.completed', 'review.submitted',
      'review.consolidated', 'reviewer.timeout'].includes(ev.type)) {
      const wf = this.store.getWorkflow(ev.workflowId);
      if (wf) {
        if (this.store.getWakeByKey(recoveryKey(wf.id, wf.revision))) return 'ignored';
        const changesSlot = ev.type === 'task.adopted'
          && ['coordinate', 'implement', 'rework'].includes(String(ev.payload.kind));
        if (changesSlot && this.store.wakesFor(wf.id).some(w => w.idempotencyKey === recoveryKey(wf.id, w.revision)
            && w.sha === (ev.sha ?? wf.sha))) return 'ignored';
      }
    }
    switch (ev.type) {
      case 'workflow.created': return this.onCreated(ev);
      case 'task.completed': return this.onTaskCompleted(ev);
      case 'task.claimed': return this.onTaskClaimed(ev);
      case 'task.adopted': return this.onTaskAdopted(ev);
      case 'implementation.completed': {
        const wf = this.wfFor(ev); if (!wf) return 'ignored';
        return this.onImplementationCompleted(wf, (ev.sha || (ev.payload.sha as string)) ?? wf.sha, ev);
      }
      case 'review.submitted': return this.onReviewSubmitted(ev);
      case 'review.consolidated': return this.onConsolidated(ev);
      case 'revision.pushed': return this.onRevisionPushed(ev);
      case 'quota.recovered': return this.onQuotaRecovered(ev);
      case 'agent.online': return this.onAgentOnline(ev);
      case 'reviewer.timeout': return this.onReviewerTimeout(ev);
      case 'owner.decision': return this.onOwnerDecision(ev);
      case 'coordinator.decision': {
        const wf = this.wfFor(ev); if (!wf) return 'ignored';
        const decision = String(ev.payload.decision ?? '').toUpperCase() as 'REWORK' | 'APPROVE' | 'OWNER';
        const note = String(ev.payload.note ?? '');
        const coordLease = this.store.getActiveLease(`coordination:${wf.id}`);
        if (coordLease || (wf.coordinatorFencingToken ?? 0) > 0) {
          const suppliedToken = ev.payload.fencingToken !== undefined ? Number(ev.payload.fencingToken) : undefined;
          const actor = ev.actor ?? '';
          const check = this.store.validateLease(`coordination:${wf.id}`, actor, suppliedToken);
          if (!check.valid) {
            this.store.audit(actor || 'unknown', 'stale-fencing-token', `Rejected coordinator.decision (${decision}): ${check.reason}`, { eventId: ev.id, workflowId: wf.id });
            return 'ignored';
          }
          if (wf.coordinatorFencingToken && suppliedToken !== undefined && suppliedToken < wf.coordinatorFencingToken) {
            this.store.audit(actor || 'unknown', 'stale-fencing-token', `Rejected stale fencingToken ${suppliedToken} < ${wf.coordinatorFencingToken}`, { eventId: ev.id, workflowId: wf.id });
            return 'ignored';
          }
        }
        const wakes = this.store.wakesFor(wf.id);
        if (wakes.some(w => w.idempotencyKey === recoveryKey(wf.id, w.revision))) {
          // After a handback the same SHA and coordinator can recur. Bind the decision to this assignment.
          const current = wakes.find(w => w.kind === 'coordinate' && w.revision === wf.revision
            && w.status === 'dispatched' && w.agentId === ev.actor && w.sha === wf.sha);
          if (!current || wf.state !== 'WAITING_FOR_COORDINATOR' || ev.source !== 'coordinator'
              || (ev.sha != null && ev.sha !== wf.sha)
              || (ev.payload.revision == null && ev.payload.taskId == null)
              || (ev.payload.revision != null && ev.payload.revision !== wf.revision)
              || (ev.payload.taskId != null && ev.payload.taskId !== current.taskId)) return 'ignored';
          this.store.tx(() => {
            this.store.updateWake(current.id, { status: 'completed', completedAt: this.clock.now() });
            const decisionEvent = { ...ev, deferDispatch: true };
            this.applyCoordinatorDecision(wf, decision, note, decisionEvent);
          });
          this.dispatchPendingContinuation(wf.id, ev);
          return 'delivered';
        }
        const out = this.applyCoordinatorDecision(wf, decision, note, ev);
        if (coordLease && ev.actor === coordLease.ownerAgentId) {
          this.store.releaseLease(`coordination:${wf.id}`, coordLease.ownerAgentId, coordLease.fencingToken, `decision=${decision}`);
        }
        return out;
      }
      case 'handover.requested': {
        const wf = this.wfFor(ev); if (!wf) return 'ignored';
        this.handoverImplementer(wf.id, {
          reason: String(ev.payload.reason ?? 'handover requested'),
          actor: ev.actor ?? 'peer',
          checkpoint: ev.payload.checkpoint as Omit<WorkflowCheckpoint, 'updatedAt'> | undefined,
          preferredAgentId: ev.payload.preferredAgentId ? String(ev.payload.preferredAgentId) : null,
        });
        return 'delivered';
      }
      case 'coordinator.failover': {
        const wf = this.wfFor(ev); if (!wf) return 'ignored';
        this.failoverCoordinator(wf.id, {
          reason: String(ev.payload.reason ?? 'coordinator unavailable'),
          actor: ev.actor ?? 'peer',
          preferredAgentId: ev.payload.preferredAgentId ? String(ev.payload.preferredAgentId) : null,
        });
        return 'delivered';
      }
      case 'lease.expired': {
        const wf = this.wfFor(ev); if (!wf) return 'ignored';
        const leaseType = String(ev.payload.leaseType ?? '');
        if (leaseType === 'coordination' && wf.state === 'WAITING_FOR_COORDINATOR') {
          this.failoverCoordinator(wf.id, { reason: 'coordination lease expired', actor: 'lease-manager' });
        }
        return 'delivered';
      }
      case 'checks.completed':
      case 'github.comment': {
        // Recorded for audit only. Comment text is NEVER interpreted as a directive (Owner or otherwise).
        this.store.audit(ev.actor ?? ev.source, ev.type, JSON.stringify(ev.payload).slice(0, 500), { eventId: ev.id, workflowId: ev.workflowId });
        return 'delivered';
      }
      default: return 'ignored';
    }
  }

  private wfFor(ev: OrchEvent): Workflow | undefined {
    const wf = ev.workflowId ? this.store.getWorkflow(ev.workflowId) : undefined;
    if (!wf || TERMINAL_STATES.has(wf.state)) return undefined;
    return wf;
  }

  private onCreated(ev: OrchEvent): 'delivered' | 'ignored' {
    const wf = this.wfFor(ev); if (!wf) return 'ignored';
    const adopt = (ev.payload.adopt as CreateWorkflowInput['adopt']) ?? [];
    for (const a of adopt) this.adoptOne(wf, a, ev);
    return this.afterAdoptStart(wf, adopt, ev);
  }

  /** Link an existing office task to a workflow (no new task, no LLM call). Idempotent per task id. */
  private adoptOne(wf: Workflow, a: NonNullable<CreateWorkflowInput['adopt']>[number], ev: OrchEvent) {
    {
      const binding = this.store.getWakeByTask(a.taskId);
      if (binding && binding.idempotencyKey === recoveryKey(binding.workflowId, binding.revision)) throw new Error('Task already bound to a recovery slot');
      const info = this.ports.agentInfo(a.agentId);
      const { wake } = this.store.insertWakeOnce({
        idempotencyKey: `adopt:${a.taskId}`, workflowId: wf.id, agentId: a.agentId, kind: a.kind,
        revision: a.revision ?? wf.revision, sha: a.sha ?? wf.sha, reason: 'adopted existing office task',
        context: '(adopted — original task prompt)', status: 'dispatched', taskId: a.taskId,
        providerClass: info.providerClass, intendedState: a.kind === 'review' ? 'WAITING_FOR_REVIEW' : wf.state,
      });
      this.store.audit('engine', 'adopt-task', `${a.kind} ${a.taskId.slice(0, 8)} on ${a.agentId}`, { eventId: ev?.id, workflowId: wf.id });
      // Already-finished adopted tasks feed their completion in now (idempotent per task).
      const snap = this.ports.taskSnapshot(a.taskId);
      if (snap && ['done', 'failed', 'cancelled'].includes(snap.status)) {
        this.emit({ type: 'task.completed', source: 'reconciler', idempotencyKey: `task.completed:${a.taskId}:${snap.status}`, workflowId: wf.id, target: snap.agentId, payload: { taskId: a.taskId, status: snap.status } });
      } else if (wake && a.kind === 'review') {
        this.store.updateWake(wake.id, { dispatchedAt: this.clock.now() });
      }
    }
  }

  private afterAdoptStart(wf: Workflow, adopt: NonNullable<CreateWorkflowInput['adopt']>, ev: OrchEvent): 'delivered' {
    const startAt = String(ev.payload.startAt ?? 'implement');
    if (startAt === 'implement') {
      this.wakeOne(wf, 'implement', wf.responsibleAgentId, 'workflow started', 'IMPLEMENTING', ev);
    } else if (startAt === 'review') {
      if (adopt.some(a => a.kind === 'review')) {
        this.setState(wf, 'WAITING_FOR_REVIEW', { nextAction: 'wait for adopted reviews', nextExpectedEvent: `review verdicts (quorum ${wf.policy.quorum}) for ${wf.sha ?? 'current revision'}` });
        this.store.saveWorkflow(wf);
        this.checkConsolidation(wf, ev);
      } else {
        return this.onImplementationCompleted(wf, wf.sha, ev);
      }
    } else if (startAt === 'owner') {
      this.toOwner(wf, String(ev.payload.reason ?? 'Owner decision required'), ev);
    } else {
      const adoptedImpl = adopt.find(a => a.kind === 'implement' || a.kind === 'rework');
      this.setState(wf, adoptedImpl ? (adoptedImpl.kind === 'rework' ? 'REWORK_REQUIRED' : 'IMPLEMENTING') : 'WAITING_FOR_REVIEW', {
        nextAction: 'wait for adopted task completion', nextExpectedEvent: 'task.completed (adopted)',
      });
      this.store.saveWorkflow(wf);
    }
    return 'delivered';
  }

  /** Attach a loose, already-existing office task to a live workflow. Reviews count for the current revision only. */
  private onTaskAdopted(ev: OrchEvent): 'delivered' | 'ignored' {
    const wf = this.wfFor(ev); if (!wf) return 'ignored';
    const a = ev.payload as unknown as NonNullable<CreateWorkflowInput['adopt']>[number];
    if (!a?.taskId || !a?.agentId || !a?.kind) throw new Error('task.adopted requires taskId, agentId, kind');
    const binding = this.store.getWakeByTask(a.taskId);
    if (binding && binding.idempotencyKey === recoveryKey(binding.workflowId, binding.revision)) return 'ignored';
    if (a.kind === 'rework' || a.kind === 'implement') {
      // Taking over the implementation slot: this task is the one owner of the next revision.
      return this.startRework(wf, this.store.reviewsFor(wf.id, wf.revision, wf.sha).filter(r => r.verdict === 'CHANGES_REQUESTED'), ev, `adopted ${a.kind} task ${a.taskId.slice(0, 8)}`, true, { taskId: a.taskId, agentId: a.agentId });
    }
    this.adoptOne(wf, { ...a, revision: wf.revision, sha: wf.sha }, ev);
    if (a.kind === 'review') this.checkConsolidation(this.store.getWorkflow(wf.id)!, ev);
    return 'delivered';
  }

  private onTaskCompleted(ev: OrchEvent): 'delivered' | 'ignored' {
    const taskId = String(ev.payload.taskId ?? '');
    const wake = this.store.getWakeByTask(taskId);
    if (!wake) return 'ignored';
    if (wake.status === 'completed' || wake.status === 'failed' || wake.status === 'superseded') return 'ignored';
    if (wake.idempotencyKey === recoveryKey(wake.workflowId, wake.revision)) {
      return this.completeRecoveredCoordinator(wake, ev);
    }
    const snap = this.ports.taskSnapshot(taskId);
    const status = String(ev.payload.status ?? snap?.status ?? 'done');
    const result = (ev.payload.result as string | undefined) ?? snap?.result ?? snap?.error ?? '';
    const wf = this.store.getWorkflow(wake.workflowId);
    if (!wf || TERMINAL_STATES.has(wf.state)) {
      this.store.updateWake(wake.id, { status: status === 'done' ? 'completed' : 'failed', completedAt: this.clock.now() });
      return 'ignored';
    }
    // Validate current ownership & active integration/coordination leases BEFORE consuming the wake!
    if ((wake.kind === 'implement' || wake.kind === 'rework') && wake.agentId !== wf.responsibleAgentId) {
      this.store.audit(wake.agentId, 'stale-completion', `Ignored ${wake.kind} completion from displaced implementer ${wake.agentId} (current ${wf.responsibleAgentId})`, { eventId: ev.id, workflowId: wf.id });
      return 'ignored';
    }
    if (wake.kind === 'coordinate' && status !== 'cancelled' && (wf.coordinatorFencingToken ?? 0) > 0) {
      const check = this.store.validateLease(`coordination:${wf.id}`, wake.agentId, ev.payload.fencingToken !== undefined ? Number(ev.payload.fencingToken) : undefined);
      if (!check.valid) {
        this.store.audit(wake.agentId, 'stale-fencing-token', `Ignored coordinate task completion from displaced coordinator ${wake.agentId}: ${check.reason}`, { eventId: ev.id, workflowId: wf.id });
        return 'ignored';
      }
    }
    if (wake.kind === 'integrate') {
      const intKey = this.integrationResourceKey(wf);
      const suppliedToken = ev.payload.fencingToken !== undefined ? Number(ev.payload.fencingToken) : undefined;
      const check = this.store.validateLease(intKey, wake.agentId, suppliedToken);
      if (!check.valid || (check.current?.workflowId && check.current.workflowId !== wf.id)) {
        const why = !check.valid ? check.reason : `lease bound to workflow ${check.current?.workflowId}, not ${wf.id}`;
        this.store.audit(wake.agentId, 'stale-integration-rejected', `Rejected integration completion from ${wake.agentId}: ${why}`, { eventId: ev.id, workflowId: wf.id });
        return 'ignored';
      }
    }
    this.store.updateWake(wake.id, { status: status === 'done' ? 'completed' : 'failed', completedAt: this.clock.now() });
    if (wake.revision !== wf.revision && wake.kind !== 'review') {
      this.store.audit('engine', 'stale-completion', `${wake.kind} for rev ${wake.revision} finished after workflow moved to rev ${wf.revision}`, { eventId: ev?.id, workflowId: wf.id });
      return 'delivered';
    }
    if (status === 'cancelled' && wake.kind === 'coordinate') {
      // A withdrawn coordinator task is not a decision: release its lease and go back to the review round if live.
      this.store.releaseLease(`coordination:${wf.id}`, wake.agentId, undefined, 'coordinator task cancelled');
      this.store.audit('engine', 'coordinate-cancelled', `coordinate task ${taskId.slice(0, 8)} cancelled; re-evaluating`, { eventId: ev?.id, workflowId: wf.id });
      return this.reevaluateReviewRound(wf, ev, 'coordinator task cancelled');
    }
    switch (wake.kind) {
      case 'implement':
      case 'rework':
        if (status !== 'done') return this.toCoordinator(wf, `${wake.kind} task ${taskId.slice(0, 8)} ${status}: ${result.slice(0, 300)}`, ev);
        return this.onImplementationCompleted(wf, (ev.payload.sha as string) ?? parseSha(result) ?? wf.sha, ev, taskId);
      case 'review': {
        if (status !== 'done') {
          this.emit({ type: 'reviewer.timeout', source: 'internal', idempotencyKey: `reviewer.timeout:${wake.id}`, workflowId: wf.id, target: wake.agentId, payload: { wakeId: wake.id, failed: true } });
          return 'delivered';
        }
        const verdict = (ev.payload.verdict as Verdict | undefined) ?? parseVerdict(result) ?? 'COMMENT';
        this.recordReview(wf, { reviewer: wake.agentId, verdict, summary: result, taskId, sha: wake.sha, revision: wake.revision, source: 'internal' }, ev);
        return 'delivered';
      }
      case 'coordinate': {
        const coordLease = this.store.getActiveLease(`coordination:${wf.id}`);
        if (coordLease && coordLease.ownerAgentId === wake.agentId) {
          this.store.releaseLease(`coordination:${wf.id}`, wake.agentId, coordLease.fencingToken, 'coordinate task completed');
        }
        return this.applyCoordinatorDecision(wf, status === 'done' ? parseDecision(result) : null, result, ev);
      }
      case 'integrate': {
        const intKey = this.integrationResourceKey(wf);
        const intLease = this.store.getActiveLease(intKey);
        if (intLease && intLease.ownerAgentId === wake.agentId) {
          this.store.releaseLease(intKey, wake.agentId, intLease.fencingToken, `integration ${status}`);
        }
        if (status !== 'done') return this.toCoordinator(wf, `integration failed: ${result.slice(0, 300)}`, ev);
        return this.afterIntegration(wf, ev);
      }
      case 'verify': {
        const pf = status === 'done' ? parsePassFail(result) ?? parseVerdict(result) : 'FAIL';
        if (pf === 'PASS' || pf === 'APPROVED') return this.toOwner(wf, 'Verified — ready for Owner acceptance (office never sets OWNER_ACCEPTED)', ev, 'ready-for-owner-acceptance');
        if (pf === 'FAIL' || pf === 'CHANGES_REQUESTED') return this.startRework(wf, [{ reviewer: wake.agentId, verdict: 'CHANGES_REQUESTED', summary: result }], ev, 'verification failed');
        return this.toCoordinator(wf, 'verification result unparseable (expected VERIFICATION: PASS|FAIL)', ev);
      }
    }
    return 'delivered';
  }

  private completeRecoveredCoordinator(wake: WakeRecord, ev: OrchEvent): 'delivered' | 'ignored' {
    const outcome = this.store.tx(() => {
      const wf = this.store.getWorkflow(wake.workflowId);
      const receipt = this.store.getWakeByKey(wake.idempotencyKey);
      if (!wf || receipt?.status !== 'dispatched') return 'ignored';
      if (wf.revision !== wake.revision || wf.sha !== wake.sha || wf.state !== 'WAITING_FOR_COORDINATOR') {
        this.store.updateWake(wake.id, { status: 'superseded' });
        return 'ignored';
      }
      const task = this.ports.taskSnapshot(wake.taskId!);
      if (!task || !['done', 'failed', 'cancelled'].includes(task.status)) return 'ignored';
      this.store.updateWake(wake.id, { status: task.status === 'done' ? 'completed' : 'failed', completedAt: this.clock.now() });
      if (task.agentId !== wake.agentId || task.projectId !== wf.projectId || task.status !== 'done') {
        return this.toOwner(wf, 'Acting coordinator did not finish under the assigned identity', ev);
      }
      const result = task.result ?? '';
      const decision = parseDecision(result);
      let assignment = {};
      if (decision === 'REWORK') {
        // The holder can hand off to an existing task. Resolve its assignee from Office.
        const assigned = /^ASSIGN_TASK_ID:[ \t]*(\S+)[ \t]*\r?$/im.exec(result)?.[1];
        if (assigned) {
          const target = this.ports.taskSnapshot(assigned);
          if (!target || target.projectId !== wf.projectId || !['queued', 'running'].includes(target.status)
              || this.store.getWakeByTask(assigned)) return this.toOwner(wf, 'Rework task unavailable or already bound', ev);
          if (target.agentId !== wf.responsibleAgentId && [...wf.policy.reviewers, ...wf.policy.fallbackReviewers].includes(target.agentId)) {
            return this.toOwner(wf, 'Rework assignee is designated to review the next revision', ev);
          }
          try { this.requireRecoveryAgent(target.agentId); }
          catch { return this.toOwner(wf, 'Rework assignee unavailable', ev); }
          assignment = { assignTaskId: target.id, assignAgentId: target.agentId };
        }
      }
      const decisionEvent = { ...ev, actor: wake.agentId, payload: assignment, deferDispatch: true };
      return this.applyCoordinatorDecision(wf, decision, result, decisionEvent);
    });
    if (outcome === 'delivered') this.dispatchPendingContinuation(wake.workflowId, ev);
    return outcome;
  }

  private dispatchPendingContinuation(workflowId: string, ev: OrchEvent) {
    const wf = this.store.getWorkflow(workflowId)!;
    const next = this.store.wakesFor(wf.id).find(w => w.status === 'pending' && w.revision === wf.revision && w.intendedState === wf.state);
    if (next) this.tryDispatch(next, wf, ev);
  }

  private onTaskClaimed(ev: OrchEvent): 'delivered' | 'ignored' {
    const wake = this.store.getWakeByTask(String(ev.payload.taskId ?? ''));
    if (!wake) return 'ignored';
    const wf = this.store.getWorkflow(wake.workflowId);
    if (!wf || wf.state !== 'WAITING_FOR_AGENT') return 'ignored';
    this.setState(wf, wf.resumeState ?? wake.intendedState, { waitingReason: null, resumeState: null });
    this.store.saveWorkflow(wf);
    this.store.audit(ev.actor ?? 'worker', 'claimed', `${wake.kind} claimed by ${wake.agentId}`, { eventId: ev?.id, workflowId: wf.id });
    return 'delivered';
  }

  private onImplementationCompleted(wf: Workflow, sha: string | null, ev: OrchEvent, taskId?: string): 'delivered' {
    if (sha && wf.sha && !shaEq(sha, wf.sha) && this.store.wakesFor(wf.id).some(w => w.kind === 'review' && w.revision === wf.revision)) {
      // A new SHA after this revision was already sent to review: new revision, no approval carries over.
      for (const w of this.store.wakesFor(wf.id)) {
        if (w.revision === wf.revision && ['pending', 'held-quota', 'dispatched'].includes(w.status)) this.store.updateWake(w.id, { status: 'superseded' });
      }
      wf.revision += 1;
      this.store.audit('engine', 'revision-bumped', `new SHA ${sha} replaces ${wf.sha} → rev ${wf.revision}`, { eventId: ev?.id, workflowId: wf.id });
    }
    if (sha && !shaEq(sha, wf.sha)) wf.sha = sha;
    this.store.audit('engine', 'revision-ready', `rev ${wf.revision} @ ${wf.sha ?? 'unknown-sha'}${taskId ? ` (task ${taskId.slice(0, 8)})` : ''}`, { eventId: ev?.id, workflowId: wf.id });
    const reviewers = this.reviewersFor(wf);
    if (!reviewers.length) {
      this.store.saveWorkflow(wf);
      return this.advanceAfterApproval(wf, ev, 'no reviewers configured');
    }
    this.setState(wf, 'WAITING_FOR_REVIEW', {
      nextAction: `reviews by ${reviewers.join(', ')}`,
      nextExpectedEvent: `review verdicts (quorum ${Math.min(wf.policy.quorum, reviewers.length)}) for ${wf.sha ?? `rev ${wf.revision}`}`,
    });
    this.store.saveWorkflow(wf);
    for (const r of reviewers) this.wakeOne(wf, 'review', r, `review rev ${wf.revision}`, 'WAITING_FOR_REVIEW', ev);
    this.refreshReviewWaitState(wf);
    return 'delivered';
  }

  private reviewersFor(wf: Workflow): string[] {
    return [...new Set(wf.policy.reviewers)].filter(r => r !== wf.responsibleAgentId && this.ports.agentInfo(r).exists);
  }

  private onReviewSubmitted(ev: OrchEvent): 'delivered' | 'ignored' {
    const wf = this.wfFor(ev); if (!wf) return 'ignored';
    const reviewer = String(ev.payload.reviewer ?? ev.actor ?? '');
    const verdict = String(ev.payload.verdict ?? '').toUpperCase() as Verdict;
    if (!reviewer || !['APPROVED', 'CHANGES_REQUESTED', 'BLOCKED', 'OWNER_DECISION_REQUIRED', 'COMMENT'].includes(verdict)) {
      throw new Error('review.submitted requires reviewer and valid verdict');
    }
    if (reviewer === wf.responsibleAgentId && ev.source !== 'owner') {
      this.store.audit(reviewer, 'self-review-rejected', `Self-review (${verdict}) by implementer ${reviewer} rejected`, { eventId: ev.id, workflowId: wf.id });
      return 'ignored';
    }
    if (ev.payload.fencingToken !== undefined) {
      // Derive expected lease key strictly from workflow + reviewer (never trust untrusted payload key)
      const leaseKey = `review:${wf.id}:${reviewer}`;
      const check = this.store.validateLease(leaseKey, reviewer, Number(ev.payload.fencingToken));
      if (!check.valid) {
        this.store.audit(reviewer, 'revoked-lease-review', `Rejected review from revoked/stale lease: ${check.reason}`, { eventId: ev.id, workflowId: wf.id });
        return 'ignored';
      }
    }
    const sha = ev.sha || (ev.payload.sha as string | undefined) || null;
    if (sha && wf.sha && !shaEq(sha, wf.sha)) {
      this.store.audit(reviewer, 'stale-review', `${verdict} for ${sha} ignored; current ${wf.sha} (approvals never carry to a new SHA)`, { eventId: ev?.id, workflowId: wf.id });
      return 'ignored';
    }
    if (ev.source === 'github' && ![...wf.policy.reviewers, ...wf.policy.fallbackReviewers].includes(reviewer)) {
      // Shared GitHub identities (agents and Owner push as the same login) cannot be told apart: advisory only,
      // never counted toward quorum and never a trigger for a wake.
      this.store.upsertReview({ workflowId: wf.id, revision: wf.revision, sha: wf.sha, reviewer, verdict: 'COMMENT', summary: `[advisory GitHub ${verdict}] ${String(ev.payload.summary ?? '')}`.slice(0, 4000), taskId: null, source: ev.source, submittedAt: this.clock.now() });
      this.store.audit(reviewer, 'advisory-review', `GitHub ${verdict} on rev ${wf.revision} recorded as advisory (not a policy reviewer)`, { eventId: ev?.id, workflowId: wf.id });
      return 'delivered';
    }
    this.recordReview(wf, { reviewer, verdict, summary: String(ev.payload.summary ?? ''), taskId: null, sha: wf.sha, revision: wf.revision, source: ev.source }, ev);
    return 'delivered';
  }

  private recordReview(wf: Workflow, r: { reviewer: string; verdict: Verdict; summary: string; taskId: string | null; sha: string | null; revision: number; source: OrchEvent['source'] }, ev: OrchEvent) {
    if (r.revision !== wf.revision || (r.sha && wf.sha && !shaEq(r.sha, wf.sha))) {
      this.store.upsertReview({ workflowId: wf.id, revision: r.revision, sha: r.sha, reviewer: r.reviewer, verdict: r.verdict, summary: r.summary, taskId: r.taskId, source: r.source, submittedAt: this.clock.now() });
      this.store.audit(r.reviewer, 'stale-review', `${r.verdict} for rev ${r.revision} recorded but not counted (current rev ${wf.revision})`, { eventId: ev?.id, workflowId: wf.id });
      return;
    }
    this.store.upsertReview({ workflowId: wf.id, revision: wf.revision, sha: wf.sha, reviewer: r.reviewer, verdict: r.verdict, summary: r.summary, taskId: r.taskId, source: r.source, submittedAt: this.clock.now() });
    const w = this.store.wakesFor(wf.id).find(x => x.kind === 'review' && x.agentId === r.reviewer && x.revision === wf.revision && x.status === 'dispatched');
    if (w) this.store.updateWake(w.id, { status: 'completed', completedAt: this.clock.now() });
    this.store.audit(r.reviewer, 'review', `${r.verdict} rev ${wf.revision} @ ${wf.sha ?? '?'}`, { eventId: ev?.id, workflowId: wf.id });
    if (r.verdict === 'OWNER_DECISION_REQUIRED') {
      this.toOwner(wf, `Product/GDD Owner decision required by ${r.reviewer}: ${r.summary.slice(0, 200)}`, ev, 'owner-decision-required');
      return;
    }
    if (r.verdict === 'BLOCKED') {
      wf.blocker = r.summary.slice(0, 300);
      this.store.saveWorkflow(wf);
      this.toOwner(wf, `Blocked by ${r.reviewer}: ${r.summary.slice(0, 200)}`, ev, 'review-blocked');
      return;
    }
    this.checkConsolidation(wf, ev);
  }

  private checkConsolidation(wf: Workflow, ev: OrchEvent) {
    const reviews = this.store.reviewsFor(wf.id, wf.revision, wf.sha);
    const decisive = reviews.filter(r => r.verdict !== 'COMMENT');
    const outstanding = this.store.wakesFor(wf.id).filter(w => w.kind === 'review' && w.revision === wf.revision && ['pending', 'held-quota', 'dispatched'].includes(w.status));
    const quorum = Math.max(1, Math.min(wf.policy.quorum, Math.max(this.reviewersFor(wf).length, decisive.length, 1)));
    if (decisive.length >= quorum) {
      this.emit({ type: 'review.consolidated', source: 'internal', idempotencyKey: `review.consolidated:${wf.id}:r${wf.revision}:${wf.sha ?? ''}`, workflowId: wf.id, sha: wf.sha, payload: { revision: wf.revision } });
    } else if (!outstanding.length && reviews.length) {
      this.toCoordinator(wf, `quorum ${quorum} not reached for rev ${wf.revision} (${decisive.length} decisive verdict(s), no reviews outstanding)`, ev);
    } else {
      this.refreshReviewWaitState(wf);
    }
  }

  private onConsolidated(ev: OrchEvent): 'delivered' | 'ignored' {
    const wf = this.wfFor(ev); if (!wf) return 'ignored';
    if (Number(ev.payload.revision) !== wf.revision || !shaEq(ev.sha, wf.sha)) return 'ignored';
    if (!['WAITING_FOR_REVIEW', 'WAITING_FOR_QUOTA', 'WAITING_FOR_AGENT'].includes(wf.state)) return 'ignored';
    const decisive = this.store.reviewsFor(wf.id, wf.revision, wf.sha).filter(r => r.verdict !== 'COMMENT');
    const ownerNeeded = decisive.filter(r => r.verdict === 'OWNER_DECISION_REQUIRED');
    const blocked = decisive.filter(r => r.verdict === 'BLOCKED');
    const approvals = decisive.filter(r => r.verdict === 'APPROVED');
    const changes = decisive.filter(r => r.verdict === 'CHANGES_REQUESTED');
    // Reviews still outstanding are no longer needed for this revision.
    for (const w of this.store.wakesFor(wf.id)) {
      if (w.kind === 'review' && w.revision === wf.revision && ['pending', 'held-quota'].includes(w.status)) this.store.updateWake(w.id, { status: 'superseded' });
    }
    this.store.audit('engine', 'consolidated', `rev ${wf.revision}: ${approvals.length} approve / ${changes.length} changes / ${blocked.length} blocked / ${ownerNeeded.length} owner-req`, { eventId: ev?.id, workflowId: wf.id });
    if (ownerNeeded.length) {
      return this.toOwner(wf, `Product/GDD Owner decision required by ${ownerNeeded.map(r => r.reviewer).join(', ')}: ${ownerNeeded[0].summary.slice(0, 200)}`, ev, 'owner-decision-required');
    }
    if (blocked.length) {
      wf.blocker = blocked[0].summary.slice(0, 300);
      this.store.saveWorkflow(wf);
      return this.toOwner(wf, `Blocked by ${blocked.map(r => r.reviewer).join(', ')}: ${blocked[0].summary.slice(0, 200)}`, ev, 'review-blocked');
    }
    if (changes.length && approvals.length) {
      return this.toCoordinator(wf, `conflicting reviews rev ${wf.revision}`, ev, false);
    }
    if (changes.length) return this.startRework(wf, changes, ev, 'changes requested');
    return this.advanceAfterApproval(wf, ev, `${approvals.length} approval(s) for ${wf.sha ?? `rev ${wf.revision}`}`);
  }

  private startRework(wf: Workflow, findings: Array<Pick<ReviewRecord, 'reviewer' | 'verdict' | 'summary'>>, ev: OrchEvent, why: string, force = false, assign?: { taskId: string; agentId: string }): 'delivered' {
    if (!force && wf.reworkCount >= wf.policy.reworkLimit) {
      return this.toOwner(wf, `Rework limit ${wf.policy.reworkLimit} reached (${why})`, ev, 'rework-limit');
    }
    const prevRev = wf.revision;
    wf.reworkCount += 1;
    wf.revision += 1;
    this.store.saveWorkflow(wf);
    this.store.audit('engine', 'rework', `round ${wf.reworkCount}: rev ${prevRev} → ${wf.revision} (${why})`, { eventId: ev?.id, workflowId: wf.id });
    // Reviews not yet started for the old revision are moot now.
    for (const w of this.store.wakesFor(wf.id)) {
      if (w.kind === 'review' && w.revision === prevRev && ['pending', 'held-quota'].includes(w.status)) this.store.updateWake(w.id, { status: 'superseded' });
    }
    if (assign) {
      wf.responsibleAgentId = assign.agentId;
      wf.roleAssignments = { ...(wf.roleAssignments ?? {}), implementer: assign.agentId };
      this.adoptOne(wf, { taskId: assign.taskId, agentId: assign.agentId, kind: 'rework', revision: wf.revision, sha: wf.sha }, ev);
      const info = this.ports.agentInfo(assign.agentId);
      this.setState(wf, 'REWORK_REQUIRED', {
        nextAction: `rework by ${assign.agentId} (existing task ${assign.taskId.slice(0, 8)}; no new task)`,
        nextExpectedEvent: 'task.completed with SHA: line → new review round',
        waitingReason: info.online ? null : `${assign.agentId} offline — task waits in its inbox`,
      });
      this.store.saveWorkflow(wf);
      return 'delivered';
    }
    let targetImplementer = wf.responsibleAgentId;
    const origInfo = this.ports.agentInfo(targetImplementer);
    const origQuota = this.ports.quota(targetImplementer);
    if ((!origInfo.exists || !origInfo.online || !origQuota.allowed) && wf.fallbackAgentIds.length > 0) {
      const reviewerIds = new Set(findings.map(f => f.reviewer));
      const replacement = this.selectEligibleAgent({
        role: 'implementer',
        preferred: wf.fallbackAgentIds,
        exclude: [targetImplementer, ...reviewerIds],
        requiredCapabilities: wf.requiredCapabilities,
        worktreePath: wf.worktreePath,
        workflowId: wf.id,
      });
      if (replacement) {
        this.store.takeoverLease({
          resourceKey: `task:${wf.id}`,
          leaseType: 'task',
          newOwnerAgentId: replacement,
          workflowId: wf.id,
          actor: 'engine',
          reason: `Rework auto-reassigned from unavailable ${targetImplementer} → ${replacement}`,
        });
        this.store.audit('engine', 'rework-reassigned', `${targetImplementer} unavailable (${!origQuota.allowed ? origQuota.state : 'offline'}) → reassigned rework rev ${wf.revision} to ${replacement}`, { eventId: ev?.id, workflowId: wf.id });
        wf.responsibleAgentId = replacement;
        wf.roleAssignments = { ...(wf.roleAssignments ?? {}), implementer: replacement };
        this.store.saveWorkflow(wf);
        targetImplementer = replacement;
      }
    }
    this.wakeOne(wf, 'rework', targetImplementer, `${why} on rev ${prevRev}`, 'REWORK_REQUIRED', ev, this.reviewDigest(findings));
    return 'delivered';
  }

  private advanceAfterApproval(wf: Workflow, ev: OrchEvent, why: string): 'delivered' {
    const preferredIntegrators = [wf.policy.integratorAgentId, ...(wf.policy.fallbackIntegrators ?? [])].filter((x): x is string => Boolean(x));
    if (preferredIntegrators.length) {
      const chosen = this.selectEligibleAgent({
        role: 'integrator',
        preferred: preferredIntegrators,
        workflowId: wf.id,
        allowOffline: true,
      }) ?? preferredIntegrators[0];
      wf.roleAssignments = { ...(wf.roleAssignments ?? {}), integrator: chosen };
      this.store.saveWorkflow(wf);
      this.wakeOne(wf, 'integrate', chosen, `approved: ${why}`, 'INTEGRATING', ev);
      return 'delivered';
    }
    return this.afterIntegration(wf, ev);
  }

  private afterIntegration(wf: Workflow, ev: OrchEvent): 'delivered' {
    if (wf.policy.verifierAgentId) {
      this.wakeOne(wf, 'verify', wf.policy.verifierAgentId, `verify ${wf.sha ?? `rev ${wf.revision}`}`, 'VERIFYING', ev);
      return 'delivered';
    }
    return this.toOwner(wf, 'Approved — ready for Owner acceptance (office never sets OWNER_ACCEPTED)', ev, 'ready-for-owner-acceptance');
  }

  private applyCoordinatorDecision(wf: Workflow, decision: 'REWORK' | 'APPROVE' | 'OWNER' | null, note: string, ev: OrchEvent): 'delivered' {
    this.store.audit(ev.actor ?? 'coordinator', 'coordinator-decision', `${decision ?? 'NONE'}: ${note.slice(0, 300)}`, { eventId: ev?.id, workflowId: wf.id });
    if (decision === 'REWORK') {
      const findings = this.store.reviewsFor(wf.id, wf.revision, wf.sha).filter(r => r.verdict === 'CHANGES_REQUESTED');
      const assignTaskId = ev.payload.assignTaskId ? String(ev.payload.assignTaskId) : '';
      const assign = assignTaskId ? { taskId: assignTaskId, agentId: String(ev.payload.assignAgentId ?? this.ports.taskSnapshot(assignTaskId)?.agentId ?? '') } : undefined;
      if (assign && !assign.agentId) throw new Error('assignAgentId required (task not found)');
      return this.startRework(wf, [...findings, { reviewer: 'coordinator', verdict: 'CHANGES_REQUESTED', summary: note }], ev, 'coordinator: rework', false, assign);
    }
    if (decision === 'APPROVE') return this.advanceAfterApproval(wf, ev, 'coordinator approved');
    return this.toOwner(wf, `Coordinator escalated${note ? `: ${note.slice(0, 200)}` : ''}`, ev, 'coordinator-escalation');
  }

  private onRevisionPushed(ev: OrchEvent): 'delivered' | 'ignored' {
    const wf = this.wfFor(ev); if (!wf) return 'ignored';
    const sha = ev.sha || (ev.payload.sha as string | undefined) || null;
    if (!sha || shaEq(sha, wf.sha)) return 'ignored';
    if (['WAITING_FOR_REVIEW', 'WAITING_FOR_COORDINATOR', 'WAITING_FOR_OWNER'].includes(wf.state)) {
      // New commits after review: no approval carries over. New revision, fresh reviews.
      for (const w of this.store.wakesFor(wf.id)) {
        if (w.revision === wf.revision && ['pending', 'held-quota', 'dispatched'].includes(w.status)) this.store.updateWake(w.id, { status: 'superseded' });
      }
      wf.revision += 1;
      this.store.audit(ev.actor ?? 'github', 'revision-pushed', `new SHA ${sha} → rev ${wf.revision}; prior approvals invalidated`, { eventId: ev?.id, workflowId: wf.id });
      return this.onImplementationCompleted(wf, sha, ev);
    }
    this.store.audit(ev.actor ?? 'github', 'revision-noted', `SHA ${sha} pushed during ${wf.state}; no transition`, { eventId: ev?.id, workflowId: wf.id });
    return 'delivered';
  }

  private onQuotaRecovered(ev: OrchEvent): 'delivered' | 'ignored' {
    const wake = this.store.getWakeByKey(String(ev.payload.wakeKey ?? '')) ?? this.store.wakesByStatus('held-quota').find(w => w.id === ev.payload.wakeId);
    if (!wake || wake.status !== 'held-quota') return 'ignored';
    const wf = this.store.getWorkflow(wake.workflowId);
    if (!wf || TERMINAL_STATES.has(wf.state)) { this.store.updateWake(wake.id, { status: 'superseded' }); return 'ignored'; }
    this.tryDispatch(wake, wf, ev); // re-checks Quota Guardian; stays held if not verified
    return 'delivered';
  }

  private onAgentOnline(ev: OrchEvent): 'delivered' | 'ignored' {
    this.store.audit(ev.target ?? 'agent', 'agent-online', 'heartbeat resumed', { eventId: ev.id });
    return 'delivered';
  }

  private onReviewerTimeout(ev: OrchEvent): 'delivered' | 'ignored' {
    const wake = this.store.wakesFor(ev.workflowId ?? '').find(w => w.id === ev.payload.wakeId);
    const wf = this.wfFor(ev);
    if (!wake || !wf || wake.revision !== wf.revision) return 'ignored';
    if (wake.sha && wf.sha && !shaEq(wake.sha, wf.sha)) {
      this.store.audit('engine', 'stale-reviewer-failure', `${wake.agentId} review for ${wake.sha} ended; current SHA ${wf.sha} — no reassignment`, { eventId: ev?.id, workflowId: wf.id });
      return 'delivered';
    }
    if (this.store.reviewsFor(wf.id, wf.revision, wf.sha).some(r => r.reviewer === wake.agentId)) return 'ignored';
    if (wake.status === 'dispatched') this.store.updateWake(wake.id, { status: 'failed', completedAt: this.clock.now() });
    const live = this.liveReviewers(wf);
    const quorum = Math.max(1, wf.policy.quorum);
    if (live.size >= quorum) {
      // An adopted or already-woken fallback already fills the slot: no new wake, no escalation.
      this.store.audit('engine', 'reviewer-timeout', `${wake.agentId} ${ev.payload.failed ? 'failed' : 'timed out'} on rev ${wf.revision}; slot already filled by ${[...live].join(', ')}`, { eventId: ev?.id, workflowId: wf.id });
      return this.reevaluateReviewRound(wf, ev, `reviewer ${wake.agentId} replaced`);
    }
    const asked = new Set(this.store.wakesFor(wf.id).filter(w => w.kind === 'review' && w.revision === wf.revision).map(w => w.agentId));
    const fallback = wf.policy.fallbackReviewers.find(a => !asked.has(a) && a !== wf.responsibleAgentId && this.ports.agentInfo(a).exists);
    this.store.audit('engine', 'reviewer-timeout', `${wake.agentId} ${ev.payload.failed ? 'failed' : 'timed out'} on rev ${wf.revision}; fallback=${fallback ?? 'none'}`, { eventId: ev?.id, workflowId: wf.id });
    if (fallback) {
      this.wakeOne(wf, 'review', fallback, `reassigned from ${wake.agentId} (${ev.payload.failed ? 'failed' : 'timeout'})`, 'WAITING_FOR_REVIEW', ev);
      this.refreshReviewWaitState(wf);
      return 'delivered';
    }
    this.checkConsolidation(wf, ev);
    const after = this.store.getWorkflow(wf.id)!;
    const outstanding = this.store.wakesFor(wf.id).some(w => w.kind === 'review' && w.revision === after.revision && ['pending', 'held-quota', 'dispatched'].includes(w.status));
    // Escalate only when nobody is left reviewing this revision.
    if (after.state === 'WAITING_FOR_REVIEW' && !outstanding) this.toCoordinator(after, `reviewer ${wake.agentId} timed out and no fallback reviewer is available`, ev);
    return 'delivered';
  }

  /** Reviewers who still count for the current revision+SHA: an open or finished wake, or a decisive review. */
  private liveReviewers(wf: Workflow): Set<string> {
    const live = new Set<string>();
    for (const w of this.store.wakesFor(wf.id)) {
      if (w.kind !== 'review' || w.revision !== wf.revision) continue;
      if (w.sha && wf.sha && !shaEq(w.sha, wf.sha)) continue;
      if (['pending', 'held-quota', 'dispatched', 'completed'].includes(w.status)) live.add(w.agentId);
    }
    for (const r of this.store.reviewsFor(wf.id, wf.revision, wf.sha)) if (r.verdict !== 'COMMENT') live.add(r.reviewer);
    return live;
  }

  /** Put the workflow back in its review round (after a withdrawn coordinator task or a replaced reviewer). */
  private reevaluateReviewRound(wf: Workflow, ev: OrchEvent, why: string): 'delivered' {
    const outstanding = this.store.wakesFor(wf.id).some(w => w.kind === 'review' && w.revision === wf.revision && ['pending', 'held-quota', 'dispatched'].includes(w.status));
    if (outstanding) {
      if (!['WAITING_FOR_REVIEW', 'WAITING_FOR_QUOTA'].includes(wf.state)) {
        this.setState(wf, 'WAITING_FOR_REVIEW', { nextAction: `reviews by ${[...this.liveReviewers(wf)].join(', ')}`, nextExpectedEvent: `review verdicts (quorum ${wf.policy.quorum}) for ${wf.sha ?? `rev ${wf.revision}`}`, waitingReason: null });
        this.store.saveWorkflow(wf);
      }
      this.refreshReviewWaitState(wf);
      return 'delivered';
    }
    const decisive = this.store.reviewsFor(wf.id, wf.revision, wf.sha).filter(r => r.verdict !== 'COMMENT').length;
    if (decisive >= Math.max(1, wf.policy.quorum)) { this.checkConsolidation(wf, ev); return 'delivered'; }
    return this.toOwner(wf, `${why}; no reviewer left for rev ${wf.revision}`, ev, 'coordinator-escalation');
  }

  private onOwnerDecision(ev: OrchEvent): 'delivered' | 'ignored' {
    if (ev.source !== 'owner') {
      // Owner directives only come from the authenticated Owner route — never from GitHub/agent text.
      this.store.audit(ev.actor ?? ev.source, 'owner-decision-rejected', `source=${ev.source}`, { eventId: ev.id, workflowId: ev.workflowId });
      return 'ignored';
    }
    const wf = this.wfFor(ev); if (!wf) return 'ignored';
    // Hub evidence decisions are bound at enqueue AND consume time; legacy Owner callers are unchanged.
    if (ev.payload.hubFeedbackId && (ev.payload.revision !== wf.revision || ev.sha !== wf.sha || (ev.payload.decision === 'approve' && wf.state !== 'WAITING_FOR_OWNER'))) {
      this.store.audit('owner', 'stale-hub-feedback', 'Revision/SHA changed before Owner feedback delivery', {eventId:ev.id,workflowId:wf.id});
      return 'ignored';
    }
    const decision = String(ev.payload.decision ?? '').toLowerCase();
    const note = String(ev.payload.note ?? '');
    this.store.audit('owner', 'owner-decision', `${decision}${note ? `: ${note.slice(0, 300)}` : ''}`, { eventId: ev?.id, workflowId: wf.id });
    switch (decision) {
      case 'approve': this.setState(wf, 'DONE', { nextAction: 'none (Owner approved in office; OWNER_ACCEPTED stays the Owner\'s own action)', nextExpectedEvent: null, waitingReason: null }); this.store.saveWorkflow(wf); return 'delivered';
      case 'cancel': this.setState(wf, 'CANCELLED', { nextAction: 'none', nextExpectedEvent: null, waitingReason: null }); this.store.saveWorkflow(wf); this.supersedeOpenWakes(wf); return 'delivered';
      case 'rework': return this.startRework(wf, [{ reviewer: 'owner', verdict: 'CHANGES_REQUESTED', summary: note }], ev, 'Owner requested rework', true);
      case 'review': wf.revision += 1; return this.onImplementationCompleted(wf, (ev.payload.sha as string) ?? wf.sha, ev);
      case 'integrate': return this.advanceAfterApproval(wf, ev, 'Owner decision');
      case 'verify': return this.afterIntegration(wf, ev);
      case 'raise-rework-limit': wf.policy = { ...wf.policy, reworkLimit: wf.policy.reworkLimit + Math.max(1, Number(ev.payload.by ?? 1)) }; this.store.saveWorkflow(wf); return 'delivered';
      default: throw new Error(`Unknown owner decision "${decision}"`);
    }
  }

  // ---------------- Transitions helpers
  private setState(wf: Workflow, state: WorkflowState, patch: Partial<Pick<Workflow, 'nextAction' | 'nextExpectedEvent' | 'waitingReason' | 'resumeState'>> = {}) {
    if (wf.state !== state) this.store.audit('engine', 'state', `${wf.state} → ${state}`, { workflowId: wf.id });
    wf.state = state;
    if (patch.nextAction !== undefined) wf.nextAction = patch.nextAction;
    if (patch.nextExpectedEvent !== undefined) wf.nextExpectedEvent = patch.nextExpectedEvent;
    if (patch.waitingReason !== undefined) wf.waitingReason = patch.waitingReason;
    if (patch.resumeState !== undefined) wf.resumeState = patch.resumeState;
  }

  private toOwner(wf: Workflow, reason: string, ev: OrchEvent | null, code = 'owner-decision'): 'delivered' {
    this.setState(wf, 'WAITING_FOR_OWNER', {
      waitingReason: `${code}: ${reason}`, resumeState: null,
      nextAction: 'Owner decision via authenticated route (approve | rework | review | cancel)',
      nextExpectedEvent: 'owner.decision',
    });
    this.store.saveWorkflow(wf);
    this.store.audit('engine', 'to-owner', reason, { eventId: ev?.id, workflowId: wf.id });
    return 'delivered';
  }

  private toCoordinator(wf: Workflow, reason: string, ev: OrchEvent | null, escalateIfDeduped = true): 'delivered' {
    const preferredCoords = [
      wf.coordinatorAgentId,
      wf.policy.coordinatorAgentId,
      ...(wf.policy.fallbackCoordinators ?? []),
    ].filter((x): x is string => Boolean(x) && x !== wf.responsibleAgentId);
    if (preferredCoords.length) {
      const chosen = this.selectEligibleAgent({
        role: 'coordinator',
        preferred: preferredCoords,
        exclude: [wf.responsibleAgentId],
        workflowId: wf.id,
        allowOffline: true,
      }) ?? preferredCoords[0];
      const leaseRes = this.store.acquireLease({
        resourceKey: `coordination:${wf.id}`,
        leaseType: 'coordination',
        ownerAgentId: chosen,
        workflowId: wf.id,
        actor: 'engine',
        reason,
      });
      const lease = leaseRes.ok && leaseRes.lease
        ? leaseRes.lease
        : this.store.takeoverLease({
            resourceKey: `coordination:${wf.id}`,
            leaseType: 'coordination',
            newOwnerAgentId: chosen,
            workflowId: wf.id,
            actor: 'engine',
            reason: `Dynamic coordinator assignment: ${reason}`,
          });
      wf.coordinatorAgentId = chosen;
      wf.coordinatorFencingToken = lease.fencingToken;
      wf.roleAssignments = { ...(wf.roleAssignments ?? {}), coordinator: chosen };
      this.store.saveWorkflow(wf);
      const reviews = this.store.reviewsFor(wf.id, wf.revision, wf.sha);
      const wake = this.wakeOne(wf, 'coordinate', chosen, reason, 'WAITING_FOR_COORDINATOR', ev, `${reason}\n${this.reviewDigest(reviews)}`);
      if (escalateIfDeduped && ['completed', 'failed', 'superseded'].includes(wake.status)) {
        return this.toOwner(wf, reason, ev, 'coordinator-unavailable');
      }
      return 'delivered';
    }
    return this.toOwner(wf, reason, ev, 'coordinator-unavailable');
  }

  private supersedeOpenWakes(wf: Workflow) {
    for (const w of this.store.wakesFor(wf.id)) if (['pending', 'held-quota'].includes(w.status)) this.store.updateWake(w.id, { status: 'superseded' });
  }

  private refreshReviewWaitState(wf: Workflow) {
    const cur = this.store.getWorkflow(wf.id)!;
    if (!['WAITING_FOR_REVIEW', 'WAITING_FOR_QUOTA'].includes(cur.state)) return;
    const wakes = this.store.wakesFor(wf.id).filter(w => w.kind === 'review' && w.revision === cur.revision && ['pending', 'held-quota', 'dispatched'].includes(w.status));
    if (!wakes.length) return;
    const held = wakes.filter(w => w.status === 'held-quota');
    const offline = wakes.filter(w => w.status === 'dispatched' && !this.ports.agentInfo(w.agentId).online);
    if (held.length === wakes.length) {
      this.setState(cur, 'WAITING_FOR_QUOTA', { resumeState: 'WAITING_FOR_REVIEW', waitingReason: `quota hold for reviewer(s) ${held.map(w => w.agentId).join(', ')}`, nextExpectedEvent: 'quota.recovered (verified telemetry only)' });
    } else {
      const notes = [
        held.length ? `held by quota: ${held.map(w => w.agentId).join(', ')}` : '',
        offline.length ? `in inbox of offline agent(s): ${offline.map(w => w.agentId).join(', ')}` : '',
      ].filter(Boolean).join('; ');
      this.setState(cur, 'WAITING_FOR_REVIEW', { resumeState: null, waitingReason: notes || `awaiting ${wakes.length} review(s)` });
    }
    this.store.saveWorkflow(cur);
  }

  // ---------------- Wake dispatch (the only path to model usage)
  private wakeKey(wf: Workflow, kind: WakeKind, agentId: string) {
    return `wf:${wf.id}:r${wf.revision}:${kind}:${agentId}${kind === 'rework' ? `:n${wf.reworkCount}` : ''}${kind === 'integrate' || kind === 'verify' ? `:${wf.sha ?? ''}` : ''}`;
  }

  private wakeOne(wf: Workflow, kind: WakeKind, agentId: string, reason: string, intendedState: WorkflowState, ev: (OrchEvent & { deferDispatch?: boolean }) | null, findings?: string): WakeRecord {
    const info = this.ports.agentInfo(agentId);
    const context = buildWakeContext(wf, kind, agentId, reason, findings ?? (kind === 'review' ? '' : this.reviewDigest(this.store.reviewsFor(wf.id, wf.revision, wf.sha))));
    const { wake, created } = this.store.insertWakeOnce({
      idempotencyKey: this.wakeKey(wf, kind, agentId), workflowId: wf.id, agentId, kind, revision: wf.revision, sha: wf.sha,
      reason, context, status: 'pending', providerClass: info.providerClass, intendedState,
    });
    if (!created && ['dispatched', 'completed', 'failed', 'superseded'].includes(wake.status)) {
      this.store.audit('engine', 'wake-deduplicated', `${kind} → ${agentId} already ${wake.status}`, { eventId: ev?.id, workflowId: wf.id });
      return wake;
    }
    if (kind !== 'review') {
      this.setState(wf, intendedState, { nextAction: `${kind} by ${agentId}`, nextExpectedEvent: `task.completed (${kind})`, waitingReason: null, resumeState: null });
      this.store.saveWorkflow(wf);
    }
    // Recovery commits the decision and its wake before Office dispatch. Maintenance can resume it after a crash.
    if (!ev?.deferDispatch) this.tryDispatch(wake, wf, ev);
    return this.store.getWakeByKey(wake.idempotencyKey)!;
  }

  private tryDispatch(wake: WakeRecord, wfIn: Workflow, ev: OrchEvent | null) {
    const wf = this.store.getWorkflow(wfIn.id) ?? wfIn;
    if (wake.kind !== 'review' && (wf.revision !== wake.revision || (wf.state !== wake.intendedState && wf.resumeState !== wake.intendedState))) {
      const origin = wake.kind === 'rework' ? wake.revision - 1 : wake.revision;
      if (this.store.getWakeByKey(recoveryKey(wf.id, origin))?.status === 'completed') {
        this.store.updateWake(wake.id, { status: 'superseded' });
        return;
      }
    }
    const info = this.ports.agentInfo(wake.agentId);
    if (!info.exists) {
      this.store.updateWake(wake.id, { status: 'failed' });
      this.toOwner(wf, `agent ${wake.agentId} does not exist`, ev, 'agent-missing');
      return;
    }
    const q = this.ports.quota(wake.agentId);
    this.store.updateWake(wake.id, { attempts: wake.attempts + 1 });
    if (!q.allowed) {
      // Automatic peer failover when implementer/rework is quota-held and an eligible fallback exists
      if ((wake.kind === 'implement' || wake.kind === 'rework') && wf.fallbackAgentIds.length > 0) {
        const activeReviewers = this.store.reviewsFor(wf.id, wf.revision, wf.sha).map(r => r.reviewer);
        const replacement = this.selectEligibleAgent({
          role: 'implementer',
          preferred: wf.fallbackAgentIds,
          exclude: [wake.agentId, ...activeReviewers],
          requiredCapabilities: wf.requiredCapabilities,
          worktreePath: wf.worktreePath,
          workflowId: wf.id,
        });
        if (replacement) {
          this.store.updateWake(wake.id, { status: 'superseded' });
          this.handoverImplementer(wf.id, {
            reason: `quota ${q.poolId} ${q.state} on ${wake.agentId}`,
            actor: 'quota-guardian',
            preferredAgentId: replacement,
          });
          return;
        }
      }
      // Automatic peer coordinator failover when coordinator is quota-held and a fallback coordinator exists
      if (wake.kind === 'coordinate' && (wf.policy.fallbackCoordinators?.length ?? 0) > 0) {
        const altCoord = this.selectEligibleAgent({
          role: 'coordinator',
          preferred: wf.policy.fallbackCoordinators ?? [],
          exclude: [wake.agentId, wf.responsibleAgentId],
          workflowId: wf.id,
        });
        if (altCoord) {
          this.store.updateWake(wake.id, { status: 'superseded' });
          this.failoverCoordinator(wf.id, { reason: `coordinator ${wake.agentId} quota ${q.state}`, actor: 'quota-guardian', preferredAgentId: altCoord });
          return;
        }
      }
      this.store.updateWake(wake.id, { status: 'held-quota' });
      this.store.audit('quota-guardian', 'wake-held', `${wake.kind} → ${wake.agentId}: pool ${q.poolId} ${q.state} (${q.reason}); expected reset is not proof of recovery`, { eventId: ev?.id, workflowId: wf.id });
      if (wake.kind === 'review') { this.refreshReviewWaitState(wf); return; }
      this.setState(wf, 'WAITING_FOR_QUOTA', {
        resumeState: wake.intendedState,
        waitingReason: `quota ${q.poolId} ${q.state} for ${wake.agentId}`,
        nextExpectedEvent: `quota.recovered(${q.poolId}) — verified telemetry`,
        nextAction: `${wake.kind} by ${wake.agentId} once quota verified`,
      });
      this.store.saveWorkflow(wf);
      return;
    }
    // Exclusive integration lease gate: only one valid lease holder can integrate on the same project/branch
    if (wake.kind === 'integrate') {
      const intKey = this.integrationResourceKey(wf);
      const acq = this.store.acquireLease({
        resourceKey: intKey,
        leaseType: 'integration',
        ownerAgentId: wake.agentId,
        workflowId: wf.id,
        actor: 'engine',
        reason: `Integration for workflow ${wf.id.slice(0, 8)} @ ${wf.sha ?? `r${wf.revision}`}`,
      });
      if (!acq.ok) {
        wf.waitingReason = `integration lease busy (${acq.holder?.ownerAgentId ?? 'other'} token=${acq.holder?.fencingToken ?? '?'})`;
        wf.nextExpectedEvent = `lease released (${intKey})`;
        this.store.saveWorkflow(wf);
        this.store.audit('engine', 'integration-lease-wait', `${wf.id.slice(0, 8)} waiting: ${acq.error}`, { eventId: ev?.id, workflowId: wf.id });
        return;
      }
    }
    let taskId: string;
    try {
      taskId = this.ports.dispatch(wake, wf); // idempotent by wake key (office dispatch receipt)
    } catch (e: any) {
      const msg = String(e?.message ?? e).slice(0, 300);
      if (wake.attempts + 1 >= MAX_WAKE_ATTEMPTS) {
        this.store.updateWake(wake.id, { status: 'failed' });
        this.store.audit('engine', 'wake-failed', `${wake.kind} → ${wake.agentId}: ${msg}`, { eventId: ev?.id, workflowId: wf.id });
        if (wake.kind !== 'coordinate') this.toCoordinator(wf, `could not dispatch ${wake.kind} to ${wake.agentId}: ${msg}`, ev);
        else this.toOwner(wf, `could not dispatch coordinator: ${msg}`, ev, 'dispatch-failed');
      } else {
        this.store.audit('engine', 'wake-retry', `${wake.kind} → ${wake.agentId} attempt ${wake.attempts + 1}: ${msg}`, { eventId: ev?.id, workflowId: wf.id });
        wf.waitingReason = `dispatch retry: ${msg}`;
        this.store.saveWorkflow(wf);
      }
      return;
    }
    const now = this.clock.now();
    this.store.updateWake(wake.id, { status: 'dispatched', taskId, dispatchedAt: now, providerClass: info.providerClass });
    wf.lastWakeAt = now;
    wf.lastWakeReason = `${wake.kind} → ${wake.agentId}: ${wake.reason}`;
    this.store.audit('engine', 'wake', `${wake.kind} → ${wake.agentId} (task ${taskId.slice(0, 8)}, ${info.providerClass}${info.online ? '' : ', offline inbox'})`, { eventId: ev?.id, workflowId: wf.id });
    if (wake.kind === 'review') {
      this.store.saveWorkflow(wf);
      this.refreshReviewWaitState(wf);
      return;
    }
    if ((info.providerClass === 'external-worker' || info.providerClass === 'inbox-only') && !info.online) {
      this.setState(wf, 'WAITING_FOR_AGENT', {
        resumeState: wake.intendedState,
        waitingReason: `${wake.agentId} offline — task ${taskId.slice(0, 8)} waits in its durable inbox`,
        nextExpectedEvent: `task.claimed by ${wake.agentId}`,
      });
    } else {
      this.setState(wf, wake.intendedState, { resumeState: null, waitingReason: null, nextExpectedEvent: `task.completed (${wake.kind} by ${wake.agentId})` });
    }
    this.store.saveWorkflow(wf);
  }

  private reviewDigest(reviews: Array<Pick<ReviewRecord, 'reviewer' | 'verdict' | 'summary'>>): string {
    if (!reviews.length) return '';
    return reviews.map(r => `- ${r.reviewer}: ${r.verdict} — ${r.summary.replace(/\s+/g, ' ').slice(0, 600)}`).join('\n');
  }

  // ---------------- Telemetry
  status() {
    const workflows = this.store.listWorkflows({ active: true, limit: 500 });
    const byState: Record<string, number> = {};
    const waitingByReason: Record<string, number> = {};
    for (const w of workflows) {
      byState[w.state] = (byState[w.state] ?? 0) + 1;
      if (w.state.startsWith('WAITING')) {
        const key = `${w.state}${w.waitingReason ? ` · ${w.waitingReason.split(':')[0].slice(0, 60)}` : ''}`;
        waitingByReason[key] = (waitingByReason[key] ?? 0) + 1;
      }
    }
    const lastWake = this.store.lastDispatchedWake();
    const dayStart = new Date(this.clock.now()); dayStart.setHours(0, 0, 0, 0);
    return {
      enabled: this.enabled(),
      listener: { ...this.health, nextDueAt: this.store.nextDueAt() },
      queue: this.store.eventCounts(),
      heldWakes: this.store.wakesByStatus('held-quota').length,
      workflows: { active: workflows.length, byState, waitingByReason },
      llmCallsCausedByEvents: { total: this.store.dispatchedWakeCount(0), today: this.store.dispatchedWakeCount(dayStart.getTime()) },
      lastWake: lastWake ? { at: lastWake.dispatchedAt, agentId: lastWake.agentId, kind: lastWake.kind, reason: lastWake.reason, workflowId: lastWake.workflowId } : null,
    };
  }

  workflowView(wf: Workflow) {
    return {
      ...wf,
      reviews: this.store.allReviews(wf.id),
      wakes: this.store.wakesFor(wf.id).map(({ context: _c, ...w }) => w),
      reviewsCurrent: this.store.reviewsFor(wf.id, wf.revision, wf.sha),
      leases: this.store.listLeases({ activeOnly: true, workflowId: wf.id }),
    };
  }
}

/** Compact wake-up context: checkpoint, branch/SHA, review results, acceptance criteria, next action, reply protocol. */
export function buildWakeContext(wf: Workflow, kind: WakeKind, agentId: string, reason: string, findings: string): string {
  const protocol: Record<WakeKind, string> = {
    implement: 'When done: commit, then end your report with `SHA: <full-or-short-sha>`.',
    rework: 'Fix every finding above on the same branch. Commit, then end your report with `SHA: <sha>`. Do not redo work already accepted.',
    review: `Review ONLY ${wf.sha ? `commit ${wf.sha}` : `revision ${wf.revision}`} (read-only). End with \`VERDICT: APPROVED\` or \`VERDICT: CHANGES_REQUESTED\` plus concrete findings.`,
    coordinate: 'Decide. End with `DECISION: REWORK`, `DECISION: APPROVE` or `DECISION: OWNER` and one paragraph of reasoning.',
    integrate: 'Integrate the approved SHA into the integration branch per project rules (never merge `main`). End with `SHA: <integration-sha>`.',
    verify: 'Run the verification for the integrated SHA. End with `VERIFICATION: PASS` or `VERIFICATION: FAIL` and evidence.',
  };
  return [
    `[AI-OFFICE WAKE · ${kind.toUpperCase()}] workflow ${wf.id.slice(0, 8)} · "${wf.title}" · rev ${wf.revision}${wf.reworkCount ? ` · rework ${wf.reworkCount}/${wf.policy.reworkLimit}` : ''}`,
    `Why now: ${reason}`,
    `Checkpoint: branch ${wf.branch ?? '(see brief)'} @ ${wf.sha ?? '(no SHA yet)'}${wf.githubRef ? ` · ${wf.githubRef}` : ''}`,
    wf.acceptanceCriteria ? `Acceptance criteria:\n${wf.acceptanceCriteria.slice(0, 1500)}` : '',
    findings ? `Review results:\n${findings.slice(0, 3500)}` : '',
    wf.brief ? `Brief:\n${wf.brief.slice(0, 2500)}` : '',
    `Next action (${agentId}): ${protocol[kind]}`,
    'Owner rules: never merge `main`, never set OWNER_ACCEPTED. Report results only.',
  ].filter(Boolean).join('\n\n');
}
