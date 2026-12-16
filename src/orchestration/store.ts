// Persistent orchestration store (SQLite, additive tables only — never alters or deletes legacy tables/rows).
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_POLICY,
  type Clock, type EventStatus, type ExecutionLease, type LeaseAuditRecord, type LeaseStatus, type LeaseType,
  type OrchEvent, type OrchEventInput, type ReviewPolicy, type ReviewRecord,
  type WakeRecord, type WakeStatus, type Workflow, type WorkflowState,
} from './types.ts';

export const ORCH_SCHEMA_VERSION = 2;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS orch_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS orch_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  source TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  project_id TEXT, workflow_id TEXT, parent_id TEXT, related_ids TEXT,
  actor TEXT, target TEXT, github_ref TEXT, sha TEXT,
  payload TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 6,
  next_attempt_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_orch_events_status ON orch_events(status, next_attempt_at, id);
CREATE INDEX IF NOT EXISTS idx_orch_events_wf ON orch_events(workflow_id, id);
CREATE TABLE IF NOT EXISTS orch_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  event_id INTEGER, workflow_id TEXT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_orch_audit_wf ON orch_audit(workflow_id, id);
CREATE TABLE IF NOT EXISTS orch_workflows (
  id TEXT PRIMARY KEY,
  project_id TEXT, title TEXT NOT NULL, task_type TEXT NOT NULL,
  state TEXT NOT NULL, resume_state TEXT,
  revision INTEGER NOT NULL DEFAULT 1, sha TEXT, branch TEXT, github_ref TEXT,
  acceptance_criteria TEXT NOT NULL DEFAULT '', brief TEXT NOT NULL DEFAULT '',
  policy TEXT NOT NULL,
  rework_count INTEGER NOT NULL DEFAULT 0,
  responsible_agent_id TEXT NOT NULL, fallback_agent_ids TEXT NOT NULL DEFAULT '[]',
  next_action TEXT NOT NULL DEFAULT '', next_expected_event TEXT, waiting_reason TEXT,
  last_wake_at INTEGER, last_wake_reason TEXT,
  parent_workflow_id TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_orch_wf_state ON orch_workflows(state);
CREATE INDEX IF NOT EXISTS idx_orch_wf_ref ON orch_workflows(github_ref);
CREATE TABLE IF NOT EXISTS orch_reviews (
  workflow_id TEXT NOT NULL, revision INTEGER NOT NULL, sha TEXT,
  reviewer TEXT NOT NULL, verdict TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '',
  task_id TEXT, source TEXT NOT NULL, submitted_at INTEGER NOT NULL,
  PRIMARY KEY (workflow_id, revision, reviewer)
);
CREATE TABLE IF NOT EXISTS orch_wakes (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  workflow_id TEXT NOT NULL, agent_id TEXT NOT NULL, kind TEXT NOT NULL,
  revision INTEGER NOT NULL, sha TEXT, reason TEXT NOT NULL, context TEXT NOT NULL,
  status TEXT NOT NULL, task_id TEXT, provider_class TEXT NOT NULL, intended_state TEXT NOT NULL,
  created_at INTEGER NOT NULL, dispatched_at INTEGER, completed_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_orch_wakes_task ON orch_wakes(task_id);
CREATE INDEX IF NOT EXISTS idx_orch_wakes_wf ON orch_wakes(workflow_id, created_at);
CREATE INDEX IF NOT EXISTS idx_orch_wakes_status ON orch_wakes(status);
CREATE TABLE IF NOT EXISTS orch_policies (
  project_id TEXT NOT NULL, task_type TEXT NOT NULL, policy TEXT NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, task_type)
);
CREATE TABLE IF NOT EXISTS orch_cursors (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS orch_presence (
  agent_id TEXT PRIMARY KEY, last_seen INTEGER NOT NULL, source TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS orch_claims (
  task_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, claimed_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS orch_leases (
  id TEXT PRIMARY KEY,
  resource_key TEXT NOT NULL,
  lease_type TEXT NOT NULL,
  owner_agent_id TEXT NOT NULL,
  workflow_id TEXT,
  task_id TEXT,
  fencing_token INTEGER NOT NULL,
  acquired_at INTEGER NOT NULL,
  heartbeat_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  released_at INTEGER,
  status TEXT NOT NULL DEFAULT 'active',
  reason TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_orch_leases_resource ON orch_leases(resource_key, status, fencing_token);
CREATE INDEX IF NOT EXISTS idx_orch_leases_owner ON orch_leases(owner_agent_id, status);
CREATE TABLE IF NOT EXISTS orch_lease_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  resource_key TEXT NOT NULL,
  lease_type TEXT NOT NULL,
  action TEXT NOT NULL,
  actor TEXT NOT NULL,
  from_owner TEXT,
  to_owner TEXT,
  fencing_token INTEGER NOT NULL,
  detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_orch_lease_audit_res ON orch_lease_audit(resource_key, id);
`;

const WORKFLOW_MIGRATION_COLUMNS: Array<[string, string]> = [
  ['initiator_agent_id', 'TEXT'],
  ['coordinator_agent_id', 'TEXT'],
  ['coordinator_fencing_token', 'INTEGER NOT NULL DEFAULT 0'],
  ['worktree_path', 'TEXT'],
  ['file_scope', "TEXT NOT NULL DEFAULT '[]'"],
  ['priority', "TEXT NOT NULL DEFAULT 'P1'"],
  ['required_capabilities', "TEXT NOT NULL DEFAULT '[]'"],
  ['dependencies', "TEXT NOT NULL DEFAULT '[]'"],
  ['related_gdd', 'TEXT'],
  ['blocker', 'TEXT'],
  ['checkpoint_json', 'TEXT'],
  ['fingerprint', 'TEXT'],
  ['delegation_depth', 'INTEGER NOT NULL DEFAULT 0'],
  ['role_assignments_json', "TEXT NOT NULL DEFAULT '{}'"],
];

type Row = Record<string, any>;
const j = (v: unknown, fb: any) => { try { return v ? JSON.parse(String(v)) : fb; } catch { return fb; } };

const toEvent = (r: Row): OrchEvent => ({
  id: Number(r.id), type: r.type, source: r.source, idempotencyKey: r.idempotency_key,
  projectId: r.project_id ?? null, workflowId: r.workflow_id ?? null, parentId: r.parent_id ?? null,
  relatedIds: j(r.related_ids, []), actor: r.actor ?? null, target: r.target ?? null,
  githubRef: r.github_ref ?? null, sha: r.sha ?? null, payload: j(r.payload, {}),
  status: r.status, attempts: Number(r.attempts), maxAttempts: Number(r.max_attempts),
  nextAttemptAt: Number(r.next_attempt_at), lastError: r.last_error ?? null,
  createdAt: Number(r.created_at), deliveredAt: r.delivered_at ?? null,
});

const toWorkflow = (r: Row): Workflow => ({
  id: r.id, projectId: r.project_id ?? null, title: r.title, taskType: r.task_type,
  state: r.state, resumeState: r.resume_state ?? null, revision: Number(r.revision), sha: r.sha ?? null,
  branch: r.branch ?? null, githubRef: r.github_ref ?? null, acceptanceCriteria: r.acceptance_criteria ?? '',
  brief: r.brief ?? '', policy: { ...DEFAULT_POLICY, ...j(r.policy, {}) }, reworkCount: Number(r.rework_count),
  responsibleAgentId: r.responsible_agent_id, fallbackAgentIds: j(r.fallback_agent_ids, []),
  nextAction: r.next_action ?? '', nextExpectedEvent: r.next_expected_event ?? null, waitingReason: r.waiting_reason ?? null,
  lastWakeAt: r.last_wake_at ?? null, lastWakeReason: r.last_wake_reason ?? null,
  parentWorkflowId: r.parent_workflow_id ?? null,
  initiatorAgentId: r.initiator_agent_id ?? null,
  coordinatorAgentId: r.coordinator_agent_id ?? null,
  coordinatorFencingToken: Number(r.coordinator_fencing_token ?? 0),
  worktreePath: r.worktree_path ?? null,
  fileScope: j(r.file_scope, []),
  priority: (r.priority ?? 'P1') as Workflow['priority'],
  requiredCapabilities: j(r.required_capabilities, []),
  dependencies: j(r.dependencies, []),
  relatedGdd: r.related_gdd ?? null,
  blocker: r.blocker ?? null,
  checkpoint: j(r.checkpoint_json, null),
  fingerprint: r.fingerprint ?? null,
  delegationDepth: Number(r.delegation_depth ?? 0),
  roleAssignments: j(r.role_assignments_json, {}),
  createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
});

const toLease = (r: Row): ExecutionLease => ({
  id: r.id,
  resourceKey: r.resource_key,
  leaseType: r.lease_type,
  ownerAgentId: r.owner_agent_id,
  workflowId: r.workflow_id ?? null,
  taskId: r.task_id ?? null,
  fencingToken: Number(r.fencing_token),
  acquiredAt: Number(r.acquired_at),
  heartbeatAt: Number(r.heartbeat_at),
  expiresAt: Number(r.expires_at),
  releasedAt: r.released_at ?? null,
  status: r.status as LeaseStatus,
  reason: r.reason ?? '',
});

const toLeaseAudit = (r: Row): LeaseAuditRecord => ({
  id: Number(r.id),
  ts: Number(r.ts),
  resourceKey: r.resource_key,
  leaseType: r.lease_type,
  action: r.action,
  actor: r.actor,
  fromOwner: r.from_owner ?? null,
  toOwner: r.to_owner ?? null,
  fencingToken: Number(r.fencing_token),
  detail: r.detail ?? '',
});

const toWake = (r: Row): WakeRecord => ({
  id: r.id, idempotencyKey: r.idempotency_key, workflowId: r.workflow_id, agentId: r.agent_id, kind: r.kind,
  revision: Number(r.revision), sha: r.sha ?? null, reason: r.reason, context: r.context, status: r.status,
  taskId: r.task_id ?? null, providerClass: r.provider_class, intendedState: r.intended_state,
  createdAt: Number(r.created_at), dispatchedAt: r.dispatched_at ?? null, completedAt: r.completed_at ?? null,
  attempts: Number(r.attempts),
});

const toReview = (r: Row): ReviewRecord => ({
  workflowId: r.workflow_id, revision: Number(r.revision), sha: r.sha ?? null, reviewer: r.reviewer,
  verdict: r.verdict, summary: r.summary ?? '', taskId: r.task_id ?? null, source: r.source, submittedAt: Number(r.submitted_at),
});

export class OrchestrationStore {
  /** Coalesced invalidation of the existing WebSocket read model; never dispatches work. */
  onChange?: () => void;
  private notificationPending = false;
  private notifyChange() {
    if (this.notificationPending || !this.onChange) return;
    this.notificationPending = true;
    queueMicrotask(() => { this.notificationPending = false; this.onChange?.(); });
  }
  constructor(readonly db: DatabaseSync, private clock: Clock) {
    db.exec(SCHEMA);
    const existingCols = new Set((db.prepare(`PRAGMA table_info(orch_workflows)`).all() as Row[]).map(c => String(c.name)));
    for (const [col, def] of WORKFLOW_MIGRATION_COLUMNS) {
      if (!existingCols.has(col)) db.exec(`ALTER TABLE orch_workflows ADD COLUMN ${col} ${def}`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_orch_wf_fingerprint ON orch_workflows(project_id, fingerprint)`);
    db.prepare(`INSERT INTO orch_meta (key,value) VALUES ('schema_version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(String(ORCH_SCHEMA_VERSION));
  }

  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.db.exec('COMMIT'); return r; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  // ---------------- Events (persistent queue)
  /** Insert once per idempotency key. Duplicate deliveries (webhook retries, re-polls) return the original. */
  enqueue(e: OrchEventInput): { event: OrchEvent; duplicate: boolean } {
    const now = this.clock.now();
    const r = this.db.prepare(`INSERT OR IGNORE INTO orch_events
      (type,source,idempotency_key,project_id,workflow_id,parent_id,related_ids,actor,target,github_ref,sha,payload,status,attempts,max_attempts,next_attempt_at,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'pending',0,?,?,?)`).run(
      e.type, e.source, e.idempotencyKey, e.projectId ?? null, e.workflowId ?? null, e.parentId ?? null,
      JSON.stringify(e.relatedIds ?? []), e.actor ?? null, e.target ?? null, e.githubRef ?? null, e.sha ?? null,
      JSON.stringify(e.payload ?? {}), e.maxAttempts ?? 6, now, now,
    );
    const row = this.db.prepare('SELECT * FROM orch_events WHERE idempotency_key = ?').get(e.idempotencyKey) as Row;
    if (Number(r.changes)) this.notifyChange();
    return { event: toEvent(row), duplicate: Number(r.changes) === 0 };
  }
  getEvent(id: number) {
    const r = this.db.prepare('SELECT * FROM orch_events WHERE id = ?').get(id) as Row | undefined;
    return r ? toEvent(r) : undefined;
  }
  dueEvents(limit = 50): OrchEvent[] {
    return (this.db.prepare(`SELECT * FROM orch_events WHERE status='pending' AND next_attempt_at <= ? ORDER BY id LIMIT ?`)
      .all(this.clock.now(), limit) as Row[]).map(toEvent);
  }
  nextDueAt(): number | null {
    const r = this.db.prepare(`SELECT MIN(next_attempt_at) AS t FROM orch_events WHERE status='pending'`).get() as Row;
    return r?.t ?? null;
  }
  markEvent(id: number, status: EventStatus, patch: { error?: string | null; nextAttemptAt?: number; attempts?: number } = {}) {
    this.db.prepare(`UPDATE orch_events SET status=?, last_error=COALESCE(?,last_error), next_attempt_at=COALESCE(?,next_attempt_at),
      attempts=COALESCE(?,attempts), delivered_at=CASE WHEN ? IN ('delivered','ignored') THEN ? ELSE delivered_at END WHERE id=?`)
      .run(status, patch.error ?? null, patch.nextAttemptAt ?? null, patch.attempts ?? null, status, this.clock.now(), id);
    this.notifyChange();
  }
  /** Crash recovery: anything left 'processing' by a dead process goes back to 'pending' (handlers are idempotent). */
  recoverProcessing(): number {
    return Number(this.db.prepare(`UPDATE orch_events SET status='pending' WHERE status='processing'`).run().changes);
  }
  redriveDead(id?: number): number {
    const sql = id === undefined
      ? `UPDATE orch_events SET status='pending', attempts=0, next_attempt_at=? WHERE status='dead'`
      : `UPDATE orch_events SET status='pending', attempts=0, next_attempt_at=? WHERE status='dead' AND id=?`;
    const r = id === undefined ? this.db.prepare(sql).run(this.clock.now()) : this.db.prepare(sql).run(this.clock.now(), id);
    return Number(r.changes);
  }
  eventCounts(): Record<string, number> {
    const out: Record<string, number> = { pending: 0, processing: 0, delivered: 0, ignored: 0, dead: 0, failedRetrying: 0 };
    for (const r of this.db.prepare(`SELECT status, COUNT(*) AS n FROM orch_events GROUP BY status`).all() as Row[]) out[r.status] = Number(r.n);
    out.failedRetrying = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM orch_events WHERE status='pending' AND attempts>0`).get() as Row).n);
    return out;
  }
  listEvents(opts: { status?: string; workflowId?: string; limit?: number } = {}) {
    const c: string[] = []; const p: any[] = [];
    if (opts.status) { c.push('status = ?'); p.push(opts.status); }
    if (opts.workflowId) { c.push('workflow_id = ?'); p.push(opts.workflowId); }
    p.push(opts.limit ?? 100);
    return (this.db.prepare(`SELECT * FROM orch_events ${c.length ? 'WHERE ' + c.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`).all(...p) as Row[]).map(toEvent);
  }

  // ---------------- Audit
  audit(actor: string, action: string, detail: string, ids: { eventId?: number | null; workflowId?: string | null } = {}) {
    this.db.prepare('INSERT INTO orch_audit (ts,event_id,workflow_id,actor,action,detail) VALUES (?,?,?,?,?,?)')
      .run(this.clock.now(), ids.eventId ?? null, ids.workflowId ?? null, actor, action, detail.slice(0, 4000));
    this.notifyChange();
  }
  listAudit(workflowId?: string, limit = 100) {
    const rows = workflowId
      ? this.db.prepare('SELECT * FROM orch_audit WHERE workflow_id = ? ORDER BY id DESC LIMIT ?').all(workflowId, limit)
      : this.db.prepare('SELECT * FROM orch_audit ORDER BY id DESC LIMIT ?').all(limit);
    return rows as Row[];
  }

  // ---------------- Workflows
  insertWorkflow(w: Workflow) {
    this.db.prepare(`INSERT INTO orch_workflows (
      id,project_id,title,task_type,state,resume_state,revision,sha,branch,github_ref,
      acceptance_criteria,brief,policy,rework_count,responsible_agent_id,fallback_agent_ids,
      next_action,next_expected_event,waiting_reason,last_wake_at,last_wake_reason,parent_workflow_id,
      initiator_agent_id,coordinator_agent_id,coordinator_fencing_token,worktree_path,file_scope,
      priority,required_capabilities,dependencies,related_gdd,blocker,checkpoint_json,fingerprint,
      delegation_depth,role_assignments_json,created_at,updated_at
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      w.id, w.projectId, w.title, w.taskType, w.state, w.resumeState, w.revision, w.sha, w.branch, w.githubRef,
      w.acceptanceCriteria, w.brief, JSON.stringify(w.policy), w.reworkCount, w.responsibleAgentId,
      JSON.stringify(w.fallbackAgentIds), w.nextAction, w.nextExpectedEvent, w.waitingReason, w.lastWakeAt,
      w.lastWakeReason, w.parentWorkflowId,
      w.initiatorAgentId ?? null, w.coordinatorAgentId ?? null, w.coordinatorFencingToken ?? 0,
      w.worktreePath ?? null, JSON.stringify(w.fileScope ?? []), w.priority ?? 'P1',
      JSON.stringify(w.requiredCapabilities ?? []), JSON.stringify(w.dependencies ?? []),
      w.relatedGdd ?? null, w.blocker ?? null, w.checkpoint ? JSON.stringify(w.checkpoint) : null,
      w.fingerprint ?? null, w.delegationDepth ?? 0, JSON.stringify(w.roleAssignments ?? {}),
      w.createdAt, w.updatedAt,
    );
  }
  saveWorkflow(w: Workflow) {
    w.updatedAt = this.clock.now();
    this.db.prepare(`UPDATE orch_workflows SET
      state=?,resume_state=?,revision=?,sha=?,branch=?,github_ref=?,acceptance_criteria=?,policy=?,
      rework_count=?,responsible_agent_id=?,fallback_agent_ids=?,next_action=?,next_expected_event=?,
      waiting_reason=?,last_wake_at=?,last_wake_reason=?,
      initiator_agent_id=?,coordinator_agent_id=?,coordinator_fencing_token=?,worktree_path=?,file_scope=?,
      priority=?,required_capabilities=?,dependencies=?,related_gdd=?,blocker=?,checkpoint_json=?,fingerprint=?,
      delegation_depth=?,role_assignments_json=?,updated_at=? WHERE id=?`).run(
      w.state, w.resumeState, w.revision, w.sha, w.branch, w.githubRef, w.acceptanceCriteria, JSON.stringify(w.policy),
      w.reworkCount, w.responsibleAgentId, JSON.stringify(w.fallbackAgentIds), w.nextAction, w.nextExpectedEvent,
      w.waitingReason, w.lastWakeAt, w.lastWakeReason,
      w.initiatorAgentId ?? null, w.coordinatorAgentId ?? null, w.coordinatorFencingToken ?? 0,
      w.worktreePath ?? null, JSON.stringify(w.fileScope ?? []), w.priority ?? 'P1',
      JSON.stringify(w.requiredCapabilities ?? []), JSON.stringify(w.dependencies ?? []),
      w.relatedGdd ?? null, w.blocker ?? null, w.checkpoint ? JSON.stringify(w.checkpoint) : null,
      w.fingerprint ?? null, w.delegationDepth ?? 0, JSON.stringify(w.roleAssignments ?? {}),
      w.updatedAt, w.id,
    );
  }
  findActiveWorkflowByFingerprint(projectId: string | null, fingerprint: string): Workflow | undefined {
    const r = this.db.prepare(
      `SELECT * FROM orch_workflows WHERE COALESCE(project_id,'') = COALESCE(?,'') AND lower(fingerprint) = lower(?) AND state NOT IN ('DONE','CANCELLED','FAILED') ORDER BY created_at ASC LIMIT 1`,
    ).get(projectId, fingerprint) as Row | undefined;
    return r ? toWorkflow(r) : undefined;
  }
  getWorkflow(id: string) {
    const r = this.db.prepare('SELECT * FROM orch_workflows WHERE id = ? OR id LIKE ?').get(id, `${id}%`) as Row | undefined;
    return r ? toWorkflow(r) : undefined;
  }
  findWorkflowByRef(githubRef: string) {
    return (this.db.prepare(`SELECT * FROM orch_workflows WHERE lower(github_ref) = lower(?) AND state NOT IN ('DONE','CANCELLED','FAILED') ORDER BY created_at DESC`).all(githubRef) as Row[]).map(toWorkflow);
  }
  findWorkflowsByBranch(branch: string) {
    return (this.db.prepare(`SELECT * FROM orch_workflows WHERE branch = ? AND state NOT IN ('DONE','CANCELLED','FAILED')`).all(branch) as Row[]).map(toWorkflow);
  }
  listWorkflows(opts: { state?: WorkflowState; active?: boolean; limit?: number } = {}) {
    const c: string[] = []; const p: any[] = [];
    if (opts.state) { c.push('state = ?'); p.push(opts.state); }
    if (opts.active) c.push(`state NOT IN ('DONE','CANCELLED','FAILED')`);
    p.push(opts.limit ?? 200);
    return (this.db.prepare(`SELECT * FROM orch_workflows ${c.length ? 'WHERE ' + c.join(' AND ') : ''} ORDER BY updated_at DESC LIMIT ?`).all(...p) as Row[]).map(toWorkflow);
  }

  // ---------------- Reviews (approval is keyed by revision+SHA; never carried to a new SHA)
  upsertReview(r: ReviewRecord) {
    this.db.prepare(`INSERT INTO orch_reviews (workflow_id,revision,sha,reviewer,verdict,summary,task_id,source,submitted_at) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(workflow_id,revision,reviewer) DO UPDATE SET sha=excluded.sha,verdict=excluded.verdict,summary=excluded.summary,task_id=excluded.task_id,source=excluded.source,submitted_at=excluded.submitted_at`)
      .run(r.workflowId, r.revision, r.sha, r.reviewer, r.verdict, r.summary.slice(0, 4000), r.taskId, r.source, r.submittedAt);
  }
  reviewsFor(workflowId: string, revision: number, sha: string | null): ReviewRecord[] {
    return (this.db.prepare(`SELECT * FROM orch_reviews WHERE workflow_id = ? AND revision = ? AND COALESCE(sha,'') = COALESCE(?, '') ORDER BY submitted_at`)
      .all(workflowId, revision, sha) as Row[]).map(toReview);
  }
  allReviews(workflowId: string) {
    return (this.db.prepare('SELECT * FROM orch_reviews WHERE workflow_id = ? ORDER BY revision, submitted_at').all(workflowId) as Row[]).map(toReview);
  }

  // ---------------- Wakes
  insertWakeOnce(w: Omit<WakeRecord, 'id' | 'createdAt' | 'dispatchedAt' | 'completedAt' | 'attempts' | 'taskId'> & { taskId?: string | null }): { wake: WakeRecord; created: boolean } {
    const r = this.db.prepare(`INSERT OR IGNORE INTO orch_wakes (id,idempotency_key,workflow_id,agent_id,kind,revision,sha,reason,context,status,task_id,provider_class,intended_state,created_at,attempts)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)`).run(
      randomUUID(), w.idempotencyKey, w.workflowId, w.agentId, w.kind, w.revision, w.sha, w.reason, w.context,
      w.status, w.taskId ?? null, w.providerClass, w.intendedState, this.clock.now(),
    );
    return { wake: this.getWakeByKey(w.idempotencyKey)!, created: Number(r.changes) === 1 };
  }
  getWakeByKey(key: string) {
    const r = this.db.prepare('SELECT * FROM orch_wakes WHERE idempotency_key = ?').get(key) as Row | undefined;
    return r ? toWake(r) : undefined;
  }
  getWakeByTask(taskId: string) {
    const r = this.db.prepare('SELECT * FROM orch_wakes WHERE task_id = ? ORDER BY created_at DESC LIMIT 1').get(taskId) as Row | undefined;
    return r ? toWake(r) : undefined;
  }
  updateWake(id: string, patch: { status?: WakeStatus; taskId?: string | null; dispatchedAt?: number; completedAt?: number; attempts?: number; providerClass?: string }) {
    this.db.prepare(`UPDATE orch_wakes SET status=COALESCE(?,status), task_id=COALESCE(?,task_id), dispatched_at=COALESCE(?,dispatched_at),
      completed_at=COALESCE(?,completed_at), attempts=COALESCE(?,attempts), provider_class=COALESCE(?,provider_class) WHERE id=?`)
      .run(patch.status ?? null, patch.taskId ?? null, patch.dispatchedAt ?? null, patch.completedAt ?? null, patch.attempts ?? null, patch.providerClass ?? null, id);
  }
  wakesFor(workflowId: string) {
    return (this.db.prepare('SELECT * FROM orch_wakes WHERE workflow_id = ? ORDER BY created_at').all(workflowId) as Row[]).map(toWake);
  }
  wakesByStatus(status: WakeStatus) {
    return (this.db.prepare('SELECT * FROM orch_wakes WHERE status = ? ORDER BY created_at').all(status) as Row[]).map(toWake);
  }
  /** Telemetry: wakes that were actually handed to an agent (each one is model usage caused by an event). */
  dispatchedWakeCount(since = 0): number {
    return Number((this.db.prepare(`SELECT COUNT(*) AS n FROM orch_wakes WHERE dispatched_at IS NOT NULL AND dispatched_at >= ? AND idempotency_key NOT LIKE 'adopt:%'`).get(since) as Row).n);
  }
  lastDispatchedWake(): WakeRecord | undefined {
    const r = this.db.prepare(`SELECT * FROM orch_wakes WHERE dispatched_at IS NOT NULL AND idempotency_key NOT LIKE 'adopt:%' ORDER BY dispatched_at DESC LIMIT 1`).get() as Row | undefined;
    return r ? toWake(r) : undefined;
  }

  // ---------------- Policies (per project and task type, '*' wildcard)
  setPolicy(projectId: string, taskType: string, policy: Partial<ReviewPolicy>) {
    this.db.prepare(`INSERT INTO orch_policies (project_id,task_type,policy,updated_at) VALUES (?,?,?,?)
      ON CONFLICT(project_id,task_type) DO UPDATE SET policy=excluded.policy, updated_at=excluded.updated_at`)
      .run(projectId, taskType, JSON.stringify(policy), this.clock.now());
  }
  resolvePolicy(projectId: string | null, taskType: string, override?: Partial<ReviewPolicy>): ReviewPolicy {
    const get = (p: string, t: string) => j((this.db.prepare('SELECT policy FROM orch_policies WHERE project_id=? AND task_type=?').get(p, t) as Row | undefined)?.policy, null);
    const layers = [get('*', '*'), get('*', taskType), projectId ? get(projectId, '*') : null, projectId ? get(projectId, taskType) : null, override ?? null];
    return layers.reduce<ReviewPolicy>((acc, l) => (l ? { ...acc, ...l } : acc), { ...DEFAULT_POLICY });
  }
  listPolicies() { return this.db.prepare('SELECT * FROM orch_policies ORDER BY project_id, task_type').all() as Row[]; }

  // ---------------- Cursors / presence / claims
  getCursor(key: string) { return (this.db.prepare('SELECT value FROM orch_cursors WHERE key = ?').get(key) as Row | undefined)?.value as string | undefined; }
  setCursor(key: string, value: string) {
    this.db.prepare('INSERT INTO orch_cursors (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at').run(key, value, this.clock.now());
  }
  touchPresence(agentId: string, source: string) {
    this.db.prepare('INSERT INTO orch_presence (agent_id,last_seen,source) VALUES (?,?,?) ON CONFLICT(agent_id) DO UPDATE SET last_seen=excluded.last_seen, source=excluded.source').run(agentId, this.clock.now(), source);
  }
  lastSeen(agentId: string): number | null {
    return ((this.db.prepare('SELECT last_seen FROM orch_presence WHERE agent_id = ?').get(agentId) as Row | undefined)?.last_seen as number | undefined) ?? null;
  }
  listPresence() { return this.db.prepare('SELECT * FROM orch_presence ORDER BY agent_id').all() as Row[]; }
  recordClaim(taskId: string, agentId: string) {
    this.db.prepare('INSERT OR IGNORE INTO orch_claims (task_id,agent_id,claimed_at) VALUES (?,?,?)').run(taskId, agentId, this.clock.now());
  }
  getClaim(taskId: string) { return this.db.prepare('SELECT * FROM orch_claims WHERE task_id = ?').get(taskId) as Row | undefined; }

  getMeta(key: string) { return (this.db.prepare('SELECT value FROM orch_meta WHERE key = ?').get(key) as Row | undefined)?.value as string | undefined; }
  setMeta(key: string, value: string) { this.db.prepare('INSERT INTO orch_meta (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value); }

  // ---------------- Execution Leases & Monotonic Fencing Tokens
  private nextFencingToken(resourceKey: string): number {
    const r = this.db.prepare('SELECT COALESCE(MAX(fencing_token), 0) AS m FROM orch_leases WHERE resource_key = ?').get(resourceKey) as Row;
    return Number(r?.m ?? 0) + 1;
  }

  private recordLeaseAudit(e: Omit<LeaseAuditRecord, 'id' | 'ts'>) {
    this.db.prepare(
      `INSERT INTO orch_lease_audit (ts,resource_key,lease_type,action,actor,from_owner,to_owner,fencing_token,detail) VALUES (?,?,?,?,?,?,?,?,?)`,
    ).run(this.clock.now(), e.resourceKey, e.leaseType, e.action, e.actor, e.fromOwner, e.toOwner, e.fencingToken, e.detail.slice(0, 1000));
    this.notifyChange();
  }

  expireStaleLeases(resourceKey?: string): ExecutionLease[] {
    const now = this.clock.now();
    const stale = (resourceKey
      ? this.db.prepare(`SELECT * FROM orch_leases WHERE resource_key = ? AND status = 'active' AND expires_at <= ?`).all(resourceKey, now)
      : this.db.prepare(`SELECT * FROM orch_leases WHERE status = 'active' AND expires_at <= ?`).all(now)
    ).map(r => toLease(r as Row));
    for (const l of stale) {
      this.db.prepare(`UPDATE orch_leases SET status = 'expired', released_at = ? WHERE id = ? AND status = 'active'`).run(now, l.id);
      this.recordLeaseAudit({
        resourceKey: l.resourceKey, leaseType: l.leaseType, action: 'expire', actor: 'lease-manager',
        fromOwner: l.ownerAgentId, toOwner: null, fencingToken: l.fencingToken, detail: `Lease expired at ${new Date(l.expiresAt).toISOString()}`,
      });
    }
    return stale;
  }

  getActiveLease(resourceKey: string): ExecutionLease | undefined {
    const now = this.clock.now();
    const r = this.db.prepare(
      `SELECT * FROM orch_leases WHERE resource_key = ? AND status = 'active' AND expires_at > ? ORDER BY fencing_token DESC LIMIT 1`,
    ).get(resourceKey, now) as Row | undefined;
    return r ? toLease(r) : undefined;
  }

  acquireLease(input: {
    resourceKey: string; leaseType: LeaseType; ownerAgentId: string;
    workflowId?: string | null; taskId?: string | null; ttlMs?: number; reason?: string; actor?: string;
  }): { ok: boolean; lease?: ExecutionLease; holder?: ExecutionLease; error?: string } {
    const now = this.clock.now();
    const ttl = Math.max(5_000, input.ttlMs ?? 30 * 60_000);
    this.expireStaleLeases(input.resourceKey);
    const existing = this.getActiveLease(input.resourceKey);
    if (existing) {
      if (existing.ownerAgentId === input.ownerAgentId && (!input.workflowId || !existing.workflowId || existing.workflowId === input.workflowId)) {
        this.db.prepare(`UPDATE orch_leases SET heartbeat_at = ?, expires_at = ?, task_id = COALESCE(?, task_id), reason = ? WHERE id = ?`)
          .run(now, now + ttl, input.taskId ?? null, input.reason ?? existing.reason, existing.id);
        const updated = toLease(this.db.prepare('SELECT * FROM orch_leases WHERE id = ?').get(existing.id) as Row);
        this.recordLeaseAudit({
          resourceKey: updated.resourceKey, leaseType: updated.leaseType, action: 'renew',
          actor: input.actor ?? input.ownerAgentId, fromOwner: updated.ownerAgentId, toOwner: updated.ownerAgentId,
          fencingToken: updated.fencingToken, detail: input.reason ?? 'renewed on re-acquire',
        });
        return { ok: true, lease: updated };
      }
      return { ok: false, holder: existing, error: `Lease "${input.resourceKey}" held by ${existing.ownerAgentId} (token=${existing.fencingToken})` };
    }
    const token = this.nextFencingToken(input.resourceKey);
    const id = randomUUID();
    this.db.prepare(
      `INSERT INTO orch_leases (id,resource_key,lease_type,owner_agent_id,workflow_id,task_id,fencing_token,acquired_at,heartbeat_at,expires_at,status,reason)
       VALUES (?,?,?,?,?,?,?,?,?,?,'active',?)`,
    ).run(id, input.resourceKey, input.leaseType, input.ownerAgentId, input.workflowId ?? null, input.taskId ?? null, token, now, now, now + ttl, input.reason ?? '');
    const lease = toLease(this.db.prepare('SELECT * FROM orch_leases WHERE id = ?').get(id) as Row);
    this.recordLeaseAudit({
      resourceKey: lease.resourceKey, leaseType: lease.leaseType, action: 'acquire',
      actor: input.actor ?? input.ownerAgentId, fromOwner: null, toOwner: lease.ownerAgentId,
      fencingToken: token, detail: input.reason ?? 'acquired',
    });
    return { ok: true, lease };
  }

  renewLease(resourceKey: string, ownerAgentId: string, fencingToken: number, ttlMs = 30 * 60_000): { ok: boolean; lease?: ExecutionLease; error?: string } {
    const check = this.validateLease(resourceKey, ownerAgentId, fencingToken);
    if (!check.valid || !check.current) return { ok: false, error: check.reason ?? 'Lease invalid' };
    const now = this.clock.now();
    this.db.prepare(`UPDATE orch_leases SET heartbeat_at = ?, expires_at = ? WHERE id = ?`).run(now, now + Math.max(5_000, ttlMs), check.current.id);
    const updated = toLease(this.db.prepare('SELECT * FROM orch_leases WHERE id = ?').get(check.current.id) as Row);
    this.recordLeaseAudit({
      resourceKey, leaseType: updated.leaseType, action: 'renew', actor: ownerAgentId,
      fromOwner: ownerAgentId, toOwner: ownerAgentId, fencingToken, detail: 'heartbeat renewed',
    });
    return { ok: true, lease: updated };
  }

  releaseLease(resourceKey: string, ownerAgentId: string, fencingToken?: number, reason = 'released'): { ok: boolean; error?: string } {
    const active = this.getActiveLease(resourceKey);
    if (!active) return { ok: true };
    if (active.ownerAgentId !== ownerAgentId) return { ok: false, error: `Lease held by ${active.ownerAgentId}, not ${ownerAgentId}` };
    if (fencingToken !== undefined && active.fencingToken !== fencingToken) {
      return { ok: false, error: `Stale fencing token ${fencingToken} (current ${active.fencingToken})` };
    }
    this.db.prepare(`UPDATE orch_leases SET status = 'released', released_at = ? WHERE id = ?`).run(this.clock.now(), active.id);
    this.recordLeaseAudit({
      resourceKey, leaseType: active.leaseType, action: 'release', actor: ownerAgentId,
      fromOwner: ownerAgentId, toOwner: null, fencingToken: active.fencingToken, detail: reason,
    });
    return { ok: true };
  }

  takeoverLease(input: {
    resourceKey: string; leaseType: LeaseType; newOwnerAgentId: string;
    workflowId?: string | null; taskId?: string | null; ttlMs?: number; actor: string; reason: string;
  }): ExecutionLease {
    const now = this.clock.now();
    const ttl = Math.max(5_000, input.ttlMs ?? 30 * 60_000);
    this.expireStaleLeases(input.resourceKey);
    const prev = this.getActiveLease(input.resourceKey);
    if (prev) {
      this.db.prepare(`UPDATE orch_leases SET status = 'revoked', released_at = ? WHERE id = ?`).run(now, prev.id);
      this.recordLeaseAudit({
        resourceKey: input.resourceKey, leaseType: prev.leaseType, action: 'revoke', actor: input.actor,
        fromOwner: prev.ownerAgentId, toOwner: input.newOwnerAgentId, fencingToken: prev.fencingToken, detail: input.reason,
      });
    }
    const token = this.nextFencingToken(input.resourceKey);
    const id = randomUUID();
    this.db.prepare(
      `INSERT INTO orch_leases (id,resource_key,lease_type,owner_agent_id,workflow_id,task_id,fencing_token,acquired_at,heartbeat_at,expires_at,status,reason)
       VALUES (?,?,?,?,?,?,?,?,?,?,'active',?)`,
    ).run(id, input.resourceKey, input.leaseType, input.newOwnerAgentId, input.workflowId ?? prev?.workflowId ?? null, input.taskId ?? null, token, now, now, now + ttl, input.reason);
    const next = toLease(this.db.prepare('SELECT * FROM orch_leases WHERE id = ?').get(id) as Row);
    this.recordLeaseAudit({
      resourceKey: input.resourceKey, leaseType: input.leaseType, action: 'takeover', actor: input.actor,
      fromOwner: prev?.ownerAgentId ?? null, toOwner: input.newOwnerAgentId, fencingToken: token, detail: input.reason,
    });
    return next;
  }

  validateLease(resourceKey: string, ownerAgentId: string, fencingToken?: number): { valid: boolean; reason?: string; current?: ExecutionLease } {
    const active = this.getActiveLease(resourceKey);
    if (!active) return { valid: false, reason: `No active lease for "${resourceKey}"` };
    if (active.ownerAgentId !== ownerAgentId) {
      this.recordLeaseAudit({
        resourceKey, leaseType: active.leaseType, action: 'reject-stale', actor: ownerAgentId,
        fromOwner: ownerAgentId, toOwner: active.ownerAgentId, fencingToken: fencingToken ?? 0,
        detail: `Owner mismatch: expected ${active.ownerAgentId} (token=${active.fencingToken}), got ${ownerAgentId}`,
      });
      return { valid: false, reason: `Lease "${resourceKey}" owned by ${active.ownerAgentId}, not ${ownerAgentId}`, current: active };
    }
    if (fencingToken !== undefined && active.fencingToken !== fencingToken) {
      this.recordLeaseAudit({
        resourceKey, leaseType: active.leaseType, action: 'reject-stale', actor: ownerAgentId,
        fromOwner: ownerAgentId, toOwner: active.ownerAgentId, fencingToken,
        detail: `Stale fencing token ${fencingToken} < current ${active.fencingToken}`,
      });
      return { valid: false, reason: `Stale fencing token ${fencingToken} (current ${active.fencingToken})`, current: active };
    }
    return { valid: true, current: active };
  }

  listLeases(opts: { activeOnly?: boolean; leaseType?: LeaseType; ownerAgentId?: string; workflowId?: string; limit?: number } = {}): ExecutionLease[] {
    const now = this.clock.now();
    const c: string[] = []; const p: any[] = [];
    if (opts.activeOnly) { c.push(`status = 'active' AND expires_at > ?`); p.push(now); }
    if (opts.leaseType) { c.push('lease_type = ?'); p.push(opts.leaseType); }
    if (opts.ownerAgentId) { c.push('owner_agent_id = ?'); p.push(opts.ownerAgentId); }
    if (opts.workflowId) { c.push('workflow_id = ?'); p.push(opts.workflowId); }
    p.push(opts.limit ?? 200);
    return (this.db.prepare(`SELECT * FROM orch_leases ${c.length ? 'WHERE ' + c.join(' AND ') : ''} ORDER BY acquired_at DESC LIMIT ?`).all(...p) as Row[]).map(toLease);
  }

  listLeaseAudit(resourceKey?: string, limit = 100): LeaseAuditRecord[] {
    const rows = resourceKey
      ? this.db.prepare('SELECT * FROM orch_lease_audit WHERE resource_key = ? ORDER BY id DESC LIMIT ?').all(resourceKey, limit)
      : this.db.prepare('SELECT * FROM orch_lease_audit ORDER BY id DESC LIMIT ?').all(limit);
    return (rows as Row[]).map(toLeaseAudit);
  }
}
