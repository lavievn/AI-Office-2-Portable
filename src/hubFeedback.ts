import type { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { CommunicationHub, redact, type HubPrincipal } from './communicationHub.ts';
import type { HubArtifacts } from './hubArtifacts.ts';
type Row = Record<string, any>;
const ACTIONS = [
  'COMMENT',
  'APPROVE',
  'REQUEST_CHANGES',
  'REJECT',
  'FOLLOW_UP',
  'REQUEST_REVIEW',
  'REQUEST_BUILD',
];
const parse = (v: unknown) => JSON.parse(String(v));
export class HubFeedback {
  constructor(
    readonly db: DatabaseSync,
    readonly artifacts: HubArtifacts,
    readonly deps: {
      engine: any;
      store: any;
      assignTask: (recipient: string, prompt: string, key: string, projectId: string) => { id: string };
    },
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS hub_feedback(id TEXT PRIMARY KEY,idempotency_key TEXT NOT NULL UNIQUE,fingerprint TEXT NOT NULL,actor TEXT NOT NULL,project_id TEXT NOT NULL,workflow_id TEXT,revision INTEGER,sha TEXT,action TEXT NOT NULL,payload TEXT NOT NULL,event_id INTEGER,task_id TEXT,status TEXT NOT NULL,created_at INTEGER NOT NULL,visibility TEXT NOT NULL DEFAULT 'project');
      CREATE INDEX IF NOT EXISTS idx_hub_feedback_revision ON hub_feedback(project_id,workflow_id,revision,sha,created_at);
      CREATE TABLE IF NOT EXISTS hub_feedback_recovery(feedback_id TEXT PRIMARY KEY,attempts INTEGER NOT NULL,last_attempt INTEGER NOT NULL,outcome TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS hub_current_evidence(workflow_id TEXT NOT NULL,revision INTEGER NOT NULL,sha TEXT NOT NULL,artifact_id TEXT NOT NULL,actor TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(workflow_id,revision,sha));`);
  }
  private authorize(p: HubPrincipal, projectId: string, action: string) {
    if (p.type === 'viewer' || (p.projects && !p.projects.includes(projectId)))
      throw Error('Feedback outside role/project scope');
    if (action !== 'COMMENT' && p.type !== 'owner') throw Error('Authenticated Owner decision required');
  }
  private workflow(input: Row, strict: boolean) {
    if (!input.workflowId) return null;
    const w = this.deps.store.getWorkflow(input.workflowId);
    if (!w || w.projectId !== input.projectId) throw Error('Workflow/project mismatch');
    if (strict && (input.revision !== w.revision || input.sha !== w.sha))
      throw Error('Stale revision/SHA: feedback cannot apply to a newer revision');
    return w;
  }
  async submit(p: HubPrincipal, input: Row) {
    if (
      !ACTIONS.includes(input.action) ||
      typeof input.key !== 'string' ||
      !/^[\w.-]{8,160}$/.test(input.key)
    )
      throw Error('Valid action and stable idempotency key required');
    this.authorize(p, input.projectId, input.action);
    if (typeof input.content !== 'string' || !input.content.trim() || input.content.length > 8000)
      throw Error('Feedback content required');
    const ids = [...new Set<string>(Array.isArray(input.artifactIds) ? input.artifactIds : [])].sort();
    if (!ids.length || ids.length > 10) throw Error('1–10 artifacts required');
    const annotation: Row = {};
    for (const k of ['x', 'y', 'seconds'])
      if (input.annotation?.[k] != null) {
        const value = input.annotation[k];
        if (
          typeof value !== 'number' ||
          !Number.isFinite(value) ||
          value < 0 ||
          (k === 'seconds' ? value > 86400 : value > 1)
        )
          throw Error('Invalid evidence annotation');
        annotation[k] = value;
      }
    const payload = {
      action: input.action,
      content: redact(input.content),
      projectId: input.projectId,
      workflowId: input.workflowId ?? null,
      taskId: input.taskId ?? null,
      revision: input.revision ?? null,
      sha: input.sha ?? null,
      artifactIds: ids,
      annotation,
      recipientId: input.recipientId ?? null,
      confirm: input.confirm === true,
      acceptExternalEvidence: input.acceptExternalEvidence === true,
    };
    const fingerprint = createHash('sha256').update(JSON.stringify(payload)).digest('hex'),
      key = `${p.id}:${input.key}`;
    const prior = this.db.prepare('SELECT * FROM hub_feedback WHERE idempotency_key=?').get(key) as
      Row | undefined;
    if (prior) {
      if (prior.fingerprint !== fingerprint) throw Error('Feedback idempotency conflict');
      if (prior.status === 'pending-task') await this.resumeTask(prior);
      return { ...this.view(prior.id, p), duplicate: true };
    }
    if (input.action !== 'COMMENT' && input.confirm !== true)
      throw Error('Explicit Owner confirmation required');
    const w = this.workflow(payload, !['COMMENT', 'REJECT'].includes(input.action));
    if (payload.taskId) {
      const task = this.db.prepare('SELECT project_id FROM tasks WHERE id=?').get(payload.taskId) as
        Row | undefined;
      if (!task || task.project_id !== payload.projectId) throw Error('Task/project mismatch');
    }
    if (['APPROVE', 'REQUEST_CHANGES', 'REQUEST_REVIEW'].includes(input.action) && !w)
      throw Error('Workflow required for decision');
    if (input.action === 'APPROVE' && w?.state !== 'WAITING_FOR_OWNER')
      throw Error('Approval requires the existing WAITING_FOR_OWNER gate');
    let visibility = 'project';
    for (const id of ids) {
      const a = this.artifacts.get(p, id);
      if (a.visibility === 'owner') visibility = 'owner';
      if (
        input.action !== 'COMMENT' &&
        (!a.workflowId || !a.revision || !a.sha || !/^([a-f0-9]{40})$/i.test(a.sha))
      )
        throw Error('Decision requires evidence bound to a workflow revision and full SHA');
      if (payload.taskId && a.taskId && a.taskId !== payload.taskId) throw Error('Evidence task mismatch');
      if (
        a.projectId !== payload.projectId ||
        (a.workflowId && a.workflowId !== payload.workflowId) ||
        (a.revision != null && a.revision !== payload.revision) ||
        (a.sha && a.sha !== payload.sha)
      )
        throw Error('Artifact/revision/SHA mismatch');
      if (Object.keys(annotation).length && ids.length !== 1)
        throw Error('Annotation must identify one artifact');
      if (
        ((annotation.x != null || annotation.y != null) && !a.mime.startsWith('image/')) ||
        (annotation.seconds != null && !/^(video|audio)\//.test(a.mime))
      )
        throw Error('Annotation media type mismatch');
      if (a.externalUrl) {
        if (input.action === 'APPROVE' && !payload.acceptExternalEvidence)
          throw Error('External evidence must be explicitly acknowledged; server did not fetch its bytes');
      } else await this.artifacts.verify(p, id);
    }
    // Revalidate after asynchronous integrity checks and again when the queued Owner event is consumed.
    if (visibility === 'owner' && !['COMMENT', 'REJECT'].includes(input.action))
      throw Error('Owner-only evidence cannot be forwarded into a project workflow');
    const fresh = this.workflow(payload, !['COMMENT', 'REJECT'].includes(input.action));
    if (input.action === 'APPROVE' && fresh?.state !== 'WAITING_FOR_OWNER') throw Error('Owner gate changed');
    for (const aid of ids) this.artifacts.get(p, aid);
    if (
      ['FOLLOW_UP', 'REQUEST_BUILD'].includes(input.action) &&
      !this.db.prepare('SELECT 1 FROM agents WHERE id=?').get(payload.recipientId)
    )
      throw Error('Select a known execution agent');
    const id = randomUUID(),
      decision: Record<string, string> = {
        APPROVE: 'approve',
        REQUEST_CHANGES: 'rework',
        REQUEST_REVIEW: 'review',
      };
    const transition = decision[input.action];
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const race = this.db.prepare('SELECT * FROM hub_feedback WHERE idempotency_key=?').get(key) as
        Row | undefined;
      if (race) {
        this.db.exec('ROLLBACK');
        if (race.fingerprint !== fingerprint) throw Error('Feedback idempotency conflict');
        return { ...this.view(race.id, p), duplicate: true };
      }
      this.db
        .prepare(
          'INSERT INTO hub_feedback(id,idempotency_key,fingerprint,actor,project_id,workflow_id,revision,sha,action,payload,status,created_at,visibility) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
          id,
          key,
          fingerprint,
          p.id,
          payload.projectId,
          payload.workflowId,
          payload.revision,
          payload.sha,
          input.action,
          JSON.stringify(payload),
          ['FOLLOW_UP', 'REQUEST_BUILD'].includes(input.action)
            ? 'pending-task'
            : transition
              ? 'queued'
              : 'recorded',
          Date.now(),
          visibility,
        );
      for (const aid of ids) this.db.prepare('UPDATE hub_artifacts SET evidence=1 WHERE id=?').run(aid);
      if (transition) {
        const event = this.deps.engine.emit({
          type: 'owner.decision',
          source: 'owner',
          idempotencyKey: `hub-feedback:${id}`,
          projectId: payload.projectId,
          workflowId: payload.workflowId,
          actor: p.id,
          sha: payload.sha,
          payload: {
            decision: transition,
            note: payload.content,
            revision: payload.revision,
            hubFeedbackId: id,
            artifactIds: ids,
          },
        });
        this.db.prepare('UPDATE hub_feedback SET event_id=? WHERE id=?').run(event.event.id, id);
      }
      const recipient =
        payload.recipientId && this.db.prepare('SELECT 1 FROM agents WHERE id=?').get(payload.recipientId)
          ? payload.recipientId
          : w?.responsibleAgentId &&
              this.db.prepare('SELECT 1 FROM agents WHERE id=?').get(w.responsibleAgentId)
            ? w.responsibleAgentId
            : 'owner';
      new CommunicationHub(this.db).send(p, {
        key: `feedback.${id}`,
        projectId: payload.projectId,
        recipientIds: [visibility === 'owner' ? 'owner' : recipient],
        eventType: input.action === 'COMMENT' ? 'INFO' : 'REVIEW_RESULT',
        content: `${input.action}: ${payload.content}`,
        workflowId: payload.workflowId,
        taskId: payload.taskId,
        revision: payload.revision,
        sha: payload.sha,
        correlationId: id,
        attachmentIds: ids,
        visibility,
      });
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        /* transaction already closed */
      }
      throw error;
    }
    const saved = this.db.prepare('SELECT * FROM hub_feedback WHERE id=?').get(id) as Row;
    if (saved.status === 'pending-task') await this.resumeTask(saved);
    return { ...this.view(id, p), duplicate: false };
  }
  private async resumeTask(row: Row) {
    const payload = parse(row.payload);
    try {
      this.workflow(payload, true);
      const task = this.deps.assignTask(
        payload.recipientId,
        `[Owner ${payload.action}] revision ${payload.revision ?? 'unspecified'} @ ${payload.sha ?? 'unspecified'}\n${payload.content}\nProject: ${payload.projectId}\nWorkflow: ${payload.workflowId ?? 'none'}\nEvidence IDs: ${payload.artifactIds.join(', ')}\nUse authenticated artifact access. Preserve current project/Owner gates.`,
        `hub-feedback:${row.id}`,
        payload.projectId,
      );
      this.db
        .prepare("UPDATE hub_feedback SET task_id=?,status='task-created' WHERE id=?")
        .run(task.id, row.id);
    } catch (error: any) {
      if (/Stale/.test(error.message))
        this.db.prepare("UPDATE hub_feedback SET status='stale' WHERE id=?").run(row.id);
      else throw error;
    }
  }
  async recoverPending() {
    // A failed dispatch remains pending for explicit retry or restart. Visit every prior intent once per pass.
    let cursor = 0,
      recovered = 0,
      failed = 0,
      stale = 0;
    const end = Number(this.db.prepare('SELECT max(rowid) AS n FROM hub_feedback').get()?.n ?? 0);
    const record = this.db.prepare(
      'INSERT INTO hub_feedback_recovery VALUES(?,1,?,?) ON CONFLICT(feedback_id) DO UPDATE SET attempts=attempts+1,last_attempt=excluded.last_attempt,outcome=excluded.outcome',
    );
    while (cursor < end) {
      const rows = this.db
        .prepare(
          "SELECT rowid AS seq,* FROM hub_feedback WHERE status='pending-task' AND rowid>? AND rowid<=? ORDER BY rowid LIMIT 100",
        )
        .all(cursor, end) as Row[];
      if (!rows.length) break;
      for (const row of rows) {
        cursor = row.seq;
        let outcome = 'retry-required';
        try {
          await this.resumeTask(row);
          outcome = String(this.db.prepare('SELECT status FROM hub_feedback WHERE id=?').get(row.id)?.status);
          if (outcome === 'stale') stale++;
          else recovered++;
        } catch {
          failed++;
        }
        record.run(row.id, Date.now(), outcome);
      }
      if (rows.length === 100) await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return { recovered, failed, stale };
  }
  view(id: string, p: HubPrincipal) {
    const row = this.db.prepare('SELECT * FROM hub_feedback WHERE id=?').get(id) as Row | undefined;
    if (
      !row ||
      (p.projects && !p.projects.includes(row.project_id)) ||
      (row.visibility === 'owner' && p.type !== 'owner')
    )
      throw Error('Feedback unavailable');
    const event = row.event_id
      ? (this.db.prepare('SELECT status FROM orch_events WHERE id=?').get(row.event_id) as Row | undefined)
      : null;
    return {
      id: row.id,
      actor: row.actor,
      projectId: row.project_id,
      workflowId: row.workflow_id,
      revision: row.revision,
      sha: row.sha,
      ...parse(row.payload),
      eventId: row.event_id,
      taskId: row.task_id ?? parse(row.payload).taskId,
      status: event?.status ?? row.status,
      createdAt: row.created_at,
    };
  }
  list(p: HubPrincipal, workflowId: string) {
    const ids = this.db
      .prepare(
        'SELECT id,project_id,visibility FROM hub_feedback WHERE workflow_id=? ORDER BY created_at DESC LIMIT 100',
      )
      .all(workflowId) as Row[];
    return ids
      .filter(
        (r) =>
          (r.visibility !== 'owner' || p.type === 'owner') &&
          (!p.projects || p.projects.includes(r.project_id)),
      )
      .map((r) => this.view(r.id, p));
  }
  async markCurrent(p: HubPrincipal, input: Row) {
    if (p.type !== 'owner' || input.confirm !== true)
      throw Error('Explicit authenticated Owner evidence selection required');
    this.authorize(p, input.projectId, 'APPROVE');
    this.workflow(input, true);
    const a = this.artifacts.get(p, input.artifactId);
    if (
      a.projectId !== input.projectId ||
      a.workflowId !== input.workflowId ||
      a.revision !== input.revision ||
      a.sha !== input.sha
    )
      throw Error('Evidence selection must match revision/SHA');
    if (!a.externalUrl) await this.artifacts.verify(p, a.id);
    this.workflow(input, true);
    this.artifacts.get(p, a.id);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db
        .prepare(
          'INSERT INTO hub_current_evidence VALUES(?,?,?,?,?,?) ON CONFLICT(workflow_id,revision,sha) DO UPDATE SET artifact_id=excluded.artifact_id,actor=excluded.actor,created_at=excluded.created_at',
        )
        .run(input.workflowId, input.revision, input.sha, a.id, p.id, Date.now());
      this.db.prepare('UPDATE hub_artifacts SET evidence=1 WHERE id=?').run(a.id);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { artifactId: a.id, workflowId: input.workflowId, revision: input.revision, sha: input.sha };
  }
  current(p: HubPrincipal, workflowId: string) {
    const w = this.deps.store.getWorkflow(workflowId);
    if (!w || (p.projects && !p.projects.includes(w.projectId))) throw Error('Workflow unavailable');
    const row = this.db
      .prepare('SELECT artifact_id FROM hub_current_evidence WHERE workflow_id=? AND revision=? AND sha=?')
      .get(w.id, w.revision, w.sha) as Row | undefined;
    if (!row) return null;
    try {
      return this.artifacts.get(p, row.artifact_id);
    } catch {
      return null;
    }
  }
}
