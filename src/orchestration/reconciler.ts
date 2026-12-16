// Reconciliation job — plain code. Detects drift between office tasks, workers and workflows.
// It only REPORTS and re-emits idempotent completion events. It never reruns a side-effecting task:
// re-dispatching implementation work requires a verified checkpoint and an explicit decision.
import type { OrchestrationEngine } from './engine.ts';

export interface ReconTask {
  id: string; title: string | null; agentId: string; provider: string; status: string;
  parentTaskId: string | null; dependsOn: string | null; reviewTaskId: string | null;
  createdAt: number; startedAt: number | null; finishedAt: number | null; resumes: number;
  result: string | null;
}

export interface ReconInputs {
  now: number;
  tasks: ReconTask[];
  /** task ids the office is actually executing in-process / holding as an external job handle */
  liveTaskIds: Set<string>;
  /** task id → claimed? (external workers) */
  claimedTaskIds: Set<string>;
  lastSeen: (agentId: string) => number | null;
  offlineAfterMs: number;
}

export interface Finding {
  kind: 'zombie-running' | 'stale-heartbeat' | 'awaiting-claim' | 'missing-continuation' | 'orphaned-child'
    | 'duplicate-dispatch' | 'review-without-follow-up' | 'parent-done-with-open-children' | 'restart-resume-risk'
    | 'unassigned-rework' | 'stale-lease' | 'resolved-dependency-blocked';
  taskId?: string; workflowId?: string; agentId?: string; detail: string; action: string;
}

export function reconcile(engine: OrchestrationEngine, inp: ReconInputs): { findings: Finding[]; reEmitted: number } {
  const findings: Finding[] = [];
  let reEmitted = 0;
  const byId = new Map(inp.tasks.map(t => [t.id, t]));
  const store = engine.store;

  for (const t of inp.tasks) {
    const ext = t.provider === 'external-worker';
    if (t.status === 'running' && !inp.liveTaskIds.has(t.id)) {
      findings.push({ kind: 'zombie-running', taskId: t.id, agentId: t.agentId, detail: `"${t.title}" is running in DB but no live execution/handle exists`, action: 'report only — verify checkpoint before any rerun' });
    }
    if (ext && ['running', 'queued'].includes(t.status) && inp.liveTaskIds.has(t.id)) {
      const seen = inp.lastSeen(t.agentId);
      const offline = !seen || inp.now - seen > inp.offlineAfterMs;
      if (!inp.claimedTaskIds.has(t.id)) {
        findings.push({ kind: 'awaiting-claim', taskId: t.id, agentId: t.agentId, detail: `"${t.title}" sits in ${t.agentId}'s inbox, never claimed${offline ? ' (worker offline)' : ''}`, action: 'shown as awaiting-claim, not executing' });
      } else if (offline) {
        findings.push({ kind: 'stale-heartbeat', taskId: t.id, agentId: t.agentId, detail: `claimed by ${t.agentId} but no heartbeat for ${seen ? Math.round((inp.now - seen) / 60000) + 'm' : 'ever'}`, action: 'shown as stalled; no automatic rerun' });
      }
      if (t.resumes >= 2 && !inp.claimedTaskIds.has(t.id)) {
        findings.push({ kind: 'restart-resume-risk', taskId: t.id, agentId: t.agentId, detail: `resumes=${t.resumes}; unclaimed inbox tasks no longer count restarts (fixed)`, action: 'none' });
      }
    }
    if (t.parentTaskId && ['queued', 'running'].includes(t.status)) {
      const parent = byId.get(t.parentTaskId);
      if (parent && ['failed', 'cancelled'].includes(parent.status)) {
        findings.push({ kind: 'orphaned-child', taskId: t.id, detail: `parent ${parent.id.slice(0, 8)} is ${parent.status}`, action: 'report only' });
      }
    }
    if (t.status === 'done') {
      const openChildren = inp.tasks.filter(c => (c.parentTaskId === t.id || c.dependsOn === t.id || c.id === t.reviewTaskId) && ['queued', 'running', 'paused'].includes(c.status));
      if (openChildren.length) {
        findings.push({ kind: 'parent-done-with-open-children', taskId: t.id, detail: `done while ${openChildren.length} child/review task(s) open: ${openChildren.map(c => c.id.slice(0, 8)).join(', ')}`, action: 'workflow state (not task status) is the source of truth for completion' });
      }
    }
  }

  // Workflow-linked checks
  for (const t of inp.tasks) {
    const wake = store.getWakeByTask(t.id);
    if (wake && ['done', 'failed', 'cancelled'].includes(t.status) && wake.status === 'dispatched') {
      // Completion event missed (e.g. crash between task finish and event insert) → re-emit, idempotent.
      const r = engine.emit({ type: 'task.completed', source: 'reconciler', idempotencyKey: `task.completed:${t.id}:${t.status}`, workflowId: wake.workflowId, target: t.agentId, payload: { taskId: t.id, status: t.status } });
      if (!r.duplicate) reEmitted++;
      findings.push({ kind: 'missing-continuation', taskId: t.id, workflowId: wake.workflowId, detail: `${wake.kind} task finished (${t.status}) but workflow never advanced`, action: r.duplicate ? 'completion event already queued' : 're-emitted task.completed' });
    }
    const recent = (t.finishedAt ?? 0) >= inp.now - 72 * 3600_000; // older reviews were resolved by hand before workflows existed
    if (!wake && recent && t.status === 'done' && /\breview\b|cross-review|REVIEW ->/i.test(t.title ?? '') && !inp.tasks.some(o => o.createdAt > (t.finishedAt ?? 0) && (o.parentTaskId === t.id || o.dependsOn === t.id || (o.title ?? '').includes(t.id.slice(0, 8))))) {
      findings.push({ kind: 'review-without-follow-up', taskId: t.id, agentId: t.agentId, detail: `review "${t.title}" finished with no linked follow-up (not attached to any workflow)`, action: 'attach to a workflow (adopt) to drive rework/approval' });
    }
  }

  // Duplicate dispatch & decentralized workflow health checks
  const seen = new Map<string, string>();
  const activeWfs = store.listWorkflows({ active: true, limit: 500 });
  for (const wf of activeWfs) {
    const wakes = store.wakesFor(wf.id);
    for (const w of wakes) {
      if (!w.taskId || w.status === 'superseded') continue;
      const k = `${wf.id}:${w.revision}:${w.kind}:${w.agentId}`;
      const prev = seen.get(k);
      if (prev && prev !== w.taskId) findings.push({ kind: 'duplicate-dispatch', workflowId: wf.id, taskId: w.taskId, detail: `${w.kind} for rev ${w.revision} dispatched twice (${prev.slice(0, 8)}, ${w.taskId.slice(0, 8)})`, action: 'report only' });
      else seen.set(k, w.taskId);
    }
    if (wf.state === 'REWORK_REQUIRED' && !wakes.some(w => w.kind === 'rework' && w.revision === wf.revision && ['pending', 'held-quota', 'dispatched'].includes(w.status))) {
      findings.push({ kind: 'unassigned-rework', workflowId: wf.id, agentId: wf.responsibleAgentId, detail: `workflow "${wf.title}" is REWORK_REQUIRED (rev ${wf.revision}) with no active rework wake`, action: 'dispatch or handover rework to eligible implementer' });
    }
    if (wf.blocker && (wf.dependencies?.length ?? 0) > 0) {
      const allDepsDone = wf.dependencies!.every(depId => store.getWorkflow(depId)?.state === 'DONE');
      if (allDepsDone) {
        findings.push({ kind: 'resolved-dependency-blocked', workflowId: wf.id, detail: `all ${wf.dependencies!.length} dependencies DONE while workflow still marked blocked (${wf.blocker})`, action: 'clear blocker and resume workflow' });
      }
    }
  }
  // Check expired or terminal-workflow leases
  for (const l of store.expireStaleLeases()) {
    findings.push({ kind: 'stale-lease', workflowId: l.workflowId ?? undefined, agentId: l.ownerAgentId, detail: `${l.leaseType} lease "${l.resourceKey}" (token=${l.fencingToken}) expired`, action: 'expired automatically; eligible peer may acquire or take over' });
  }
  return { findings, reEmitted };
}

/** External worker execution view: never "executing" unless claimed AND heartbeat fresh. */
export function executionView(t: { provider: string; status: string; claimed: boolean; lastSeen: number | null }, now: number, offlineAfterMs: number):
  'executing' | 'awaiting-claim' | 'offline-inbox' | 'stalled-offline' | 'queued' | 'finished' | 'paused' {
  if (['done', 'failed', 'cancelled'].includes(t.status)) return 'finished';
  if (t.status === 'paused') return 'paused';
  const online = t.lastSeen !== null && now - t.lastSeen <= offlineAfterMs;
  if (t.provider !== 'external-worker') return t.status === 'running' ? 'executing' : 'queued';
  // A queued external task is parked in the inbox even if an earlier attempt was claimed before a restart.
  if (!t.claimed || t.status === 'queued') return online ? 'awaiting-claim' : 'offline-inbox';
  return online ? 'executing' : 'stalled-offline';
}
