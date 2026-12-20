import { channel } from 'node:diagnostics_channel';
// Read model over the existing event history. No provider, scheduler or model dependencies.
import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { createHash, timingSafeEqual } from 'node:crypto';

type Row = Record<string, any>;
const parse = (v: unknown, fallback: any = {}) => {
  try {
    return JSON.parse(String(v ?? ''));
  } catch {
    return fallback;
  }
};
const TYPES = [
  'INFO',
  'PROGRESS',
  'QUESTION',
  'REQUEST',
  'REVIEW_REQUEST',
  'REVIEW_RESULT',
  'BLOCKER',
  'HANDOVER',
  'DECISION_REQUIRED',
] as const;
export function redact(value: unknown): string {
  let text = String(value ?? '');
  for (const [key, secret] of Object.entries(process.env))
    if (/KEY|TOKEN|SECRET|PASSWORD|PASSPHRASE|VAULT_HEX/i.test(key) && secret && secret.length >= 6)
      text = text.split(secret).join('[REDACTED]');
  for (const c of Object.values(capturedCapabilities) as any[])
    if (typeof c?.token === 'string' && c.token.length >= 6) text = text.split(c.token).join('[REDACTED]');
  return text
    .replace(/\bwhsec_[A-Za-z0-9+/]{32,86}={0,2}/g, '[REDACTED]')
    .slice(0, 12000)
    .replace(/\baio_(?:api|mcp)_[A-Za-z0-9_-]{32,128}/g, '[REDACTED]')
    .replace(/(__Host-petrichor-hub=)[A-Za-z0-9_-]+/g, '$1[REDACTED]')
    .replace(/\b(?:sk|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{12,}/gi, '[REDACTED]')
    .replace(/(Bearer|Basic)\s+[A-Za-z0-9+/_.=-]+/gi, '$1 [REDACTED]')
    .replace(
      /((?:api[_ -]?key|token|password|secret|authorization)["']?\s*[=:]\s*["']?)([^\s,"'}]+)/gi,
      '$1[REDACTED]',
    )
    .replace(/(\/mcp\/)[a-f0-9]{32,}/gi, '$1[REDACTED]')
    .replace(/([?&](?:t|token|key)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/\b[a-f0-9]{48,}\b/gi, '[REDACTED]');
}
export function safeLink(value: unknown): string | null {
  try {
    const u = new URL(String(value));
    return u.protocol === 'https:' &&
      !u.username &&
      !u.password &&
      !/\/mcp\//i.test(u.pathname) &&
      !/[?&](?:token|key|t)=/i.test(u.search) &&
      redact(u.href) === u.href
      ? u.href
      : null;
  } catch {
    return null;
  }
}
export interface HubMessage {
  id: string;
  eventId: number;
  timestamp: number;
  senderId: string;
  recipientIds: string[];
  senderType: string;
  eventType: string;
  projectId: string | null;
  taskId: string | null;
  workflowId: string | null;
  correlationId: string | null;
  revision: number | null;
  sha: string | null;
  content: string;
  severity: string;
  deliveryState: string;
  sourceRef: string;
  artifactLinks: string[];
  channel: string;
  technical: boolean;
  taskStatus: string | null;
  taskTitle: string | null;
  outcome: 'done' | 'failed' | 'cancelled' | null;
  eventAgentId: string | null;
  reviewRecipient: string | null;
  reportedActor: string | null;
  attachments: Record<string, any>[];
}
export interface HubQuery {
  after?: string;
  before?: string;
  limit?: number;
  project?: string;
  workflow?: string;
  task?: string;
  sender?: string;
  recipient?: string;
  eventType?: string;
  channel?: string;
  search?: string;
  since?: number;
  until?: number;
}
type Cursor = { ids: number[]; edge?: [number, number, number] };
function decode(value: string): Cursor {
  const c = parse(Buffer.from(value.slice(0, 2048), 'base64url').toString(), null);
  if (
    !c ||
    !Array.isArray(c.ids) ||
    c.ids.length !== 3 ||
    c.ids.some((n: unknown) => !Number.isSafeInteger(n) || Number(n) < 0) ||
    (c.edge &&
      (!Array.isArray(c.edge) ||
        c.edge.length !== 3 ||
        c.edge.some((n: unknown) => !Number.isSafeInteger(n))))
  )
    throw Error('Invalid cursor');
  return c;
}
const encode = (c: Cursor) => Buffer.from(JSON.stringify(c)).toString('base64url');
export type HubPrincipal = {
  id: string;
  type: 'owner' | 'agent' | 'operator' | 'viewer';
  projects?: string[];
  permissions?: string[];
};
export class CommunicationHub {
  private readonly messageTask;
  constructor(readonly db: DatabaseSync) {
    // Older installations may not have a title. Never read prompts as a substitute.
    const columns = new Set((db.prepare('PRAGMA table_info(tasks)').all() as Row[]).map((c) => c.name));
    const projectFields = ['title', 'agent_id', 'started_at', 'finished_at', 'review_task_id'].map((field) =>
      columns.has(field) ? field : 'NULL AS ' + field,
    );
    this.messageTask = db.prepare(
      `SELECT status, ${projectFields.join(', ')} FROM tasks WHERE id=? AND project_id IS ?`,
    );
    // Additive index only. Messages use the legacy durable events table, not a second queue.
    db.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_events_hub_key ON events(json_extract(data,'$.hub.key')) WHERE json_valid(data) AND json_extract(data,'$.hub.key') IS NOT NULL`,
    );
    db.exec('CREATE INDEX IF NOT EXISTS idx_events_hub_time ON events(ts,id)');
    if (this.has('orch_events'))
      db.exec('CREATE INDEX IF NOT EXISTS idx_orch_events_hub_time ON orch_events(created_at,id)');
    if (this.has('orch_audit'))
      db.exec('CREATE INDEX IF NOT EXISTS idx_orch_audit_hub_time ON orch_audit(ts,id)');
    if (this.has('orch_wakes'))
      db.exec(
        'CREATE INDEX IF NOT EXISTS idx_orch_wakes_hub_task_time ON orch_wakes(task_id,created_at DESC)',
      );
  }
  private has(table: string) {
    return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table);
  }
  private visible(r: Row, p?: HubPrincipal) {
    const h = parse(r.payload)?.hub;
    if (
      r.src === 0 &&
      r.type === 'system' &&
      h?.senderId === r.agent_id &&
      h?.senderType === 'owner' &&
      h?.visibility === 'owner' &&
      p?.type !== 'owner'
    )
      return false;
    return (
      r.src !== 0 ||
      ['task', 'system', 'status', 'error', 'result'].includes(r.type) ||
      (r.type === 'tool' && String(r.content).startsWith('[Peer Progress] '))
    );
  }
  private sources(): string[] {
    const wakes = this.has('orch_wakes');
    const j = (path: string) => `CASE WHEN json_valid(e.data) THEN json_extract(e.data,'${path}') END`;
    const authored = `e.kind='system' AND ${j('$.hub.senderId')}=e.agent_id AND ${j('$.hub.key')} LIKE (${j('$.hub.senderType')} || ':' || e.agent_id || ':%')`;
    const office = `SELECT e.id,0 AS src,e.ts,e.agent_id,e.kind AS type,e.text AS content,e.data AS payload,e.task_id,COALESCE(t.project_id,CASE WHEN ${authored} THEN ${j('$.hub.projectId')} ELSE ${j('$.projectId')} END) AS project_id,COALESCE(${wakes ? 'ow.workflow_id' : 'NULL'},CASE WHEN ${authored} THEN ${j('$.hub.workflowId')} ELSE ${j('$.workflowId')} END) AS workflow_id,NULL AS actor,NULL AS target,NULL AS sha,NULL AS status FROM events e LEFT JOIN tasks t ON t.id=e.task_id ${wakes ? 'LEFT JOIN orch_wakes ow ON ow.id=(SELECT id FROM orch_wakes WHERE task_id=e.task_id ORDER BY created_at DESC LIMIT 1)' : ''}`;
    const sources = [office, '', ''];
    if (this.has('orch_events'))
      sources[1] = `SELECT oe.id,1 AS src,oe.created_at AS ts,NULL AS agent_id,oe.source AS origin,oe.type,NULL AS content,oe.payload,CASE WHEN json_valid(oe.payload) THEN json_extract(oe.payload,'$.taskId') END AS task_id,COALESCE(w.project_id,oe.project_id) AS project_id,oe.workflow_id,oe.actor,oe.target,oe.sha,oe.status FROM orch_events oe LEFT JOIN orch_workflows w ON w.id=oe.workflow_id`;
    if (this.has('orch_audit'))
      sources[2] = `SELECT a.id,2 AS src,a.ts,NULL AS agent_id,a.action AS type,a.detail AS content,NULL AS payload,NULL AS task_id,w.project_id,a.workflow_id,a.actor,NULL AS target,NULL AS sha,NULL AS status FROM orch_audit a LEFT JOIN orch_workflows w ON w.id=a.workflow_id`;
    return sources;
  }
  private normalize(r: Row, principal?: HubPrincipal): HubMessage {
    const p = parse(r.payload) ?? {};
    const candidate = p.hub;
    const h =
      r.src === 0 &&
      r.type === 'system' &&
      candidate &&
      typeof candidate === 'object' &&
      candidate.senderId === r.agent_id &&
      ['owner', 'agent', 'operator'].includes(candidate.senderType) &&
      typeof candidate.key === 'string' &&
      candidate.key.startsWith(`${candidate.senderType}:${candidate.senderId}:`) &&
      Array.isArray(candidate.recipientIds) &&
      candidate.recipientIds.every((id: unknown) => typeof id === 'string') &&
      typeof candidate.content === 'string'
        ? candidate
        : null;
    // Legacy events identify the emitting agent, not a recipient. Direction only from explicit source fields.
    let senderId = 'system',
      recipientIds: string[] = [],
      senderType = 'system';
    if (h) {
      senderId = h.senderId;
      recipientIds = h.recipientIds;
      senderType = h.senderType;
    } else if (r.src === 0 && r.type === 'task' && Object.hasOwn(p, 'fromAgentId')) {
      senderId = p.fromAgentId || 'unspecified';
      senderType =
        p.fromAgentId === 'owner'
          ? 'owner'
          : String(p.fromAgentId).startsWith('operator:')
            ? 'operator'
            : p.fromAgentId
              ? 'agent'
              : 'unspecified';
      recipientIds = [r.agent_id];
    } else if (r.src > 0) {
      recipientIds = r.target ? [r.target] : [];
    }
    const linkedId = r.task_id ?? h?.taskId;
    const task = linkedId
      ? (this.messageTask.get(String(linkedId), r.project_id ?? null) as Row | undefined)
      : undefined;
    const completion =
      r.src === 1 && r.type === 'task.completed' && ['internal', 'reconciler'].includes(r.origin);
    // A result can also be routed to a parent or belong to a previous attempt.
    const ownResult =
      r.src === 0 &&
      r.type === 'result' &&
      task?.status === 'done' &&
      task.agent_id === r.agent_id &&
      (!p.taskId || p.taskId === r.task_id) &&
      task.started_at != null &&
      task.finished_at != null &&
      task.started_at <= r.ts &&
      r.ts <= task.finished_at;
    const reviewHandoff =
      r.src === 0 &&
      r.type === 'task' &&
      task?.review_task_id &&
      p.reviewTaskId === task.review_task_id &&
      task.agent_id === r.agent_id;
    const eventType = h?.eventType ?? (r.type === 'tool' ? 'PROGRESS' : r.type);
    const technical = r.src === 0 && ['result', 'error'].includes(r.type);
    // Never expose raw tool traces, chain-of-thought, prompts, or arbitrary event payloads.
    const content =
      h?.content ??
      (technical
        ? `${r.type === 'result' ? 'Task result available' : 'Execution error recorded'} — open the authorized task view for details.`
        : (r.content ??
          p.summary ??
          p.reason ??
          p.verdict ??
          `${eventType}${p.status ? ` · ${p.status}` : ''}`));
    const combined = `${eventType} ${content}`.toLowerCase();
    const channel =
      h?.senderType === 'owner' || h?.recipientIds.includes('owner') || /^owner\./.test(eventType)
        ? 'owner'
        : /quota|handover|failover/.test(combined)
          ? 'quota'
          : /review|rework|approval|changes.requested/.test(combined)
            ? 'review'
            : /coordinat|workflow|integration|revision|wake|progress/.test(combined)
              ? 'coordination'
              : h && h.senderType === 'agent'
                ? 'agents'
                : 'system';
    return {
      id: `${r.src}:${r.id}`,
      eventId: r.id,
      timestamp: r.ts,
      senderId,
      recipientIds,
      senderType,
      eventType,
      projectId: r.project_id ?? null,
      taskId: r.task_id ?? null,
      workflowId: r.workflow_id ?? null,
      correlationId: redact(h?.correlationId ?? p.parentId ?? '') || null,
      revision: h?.revision ?? p.revision ?? null,
      sha: h?.sha ?? r.sha ?? p.sha ?? null,
      content: redact(content),
      severity: /blocker|fail|error|dead/.test(combined)
        ? 'error'
        : /hold|changes|wait/.test(combined)
          ? 'warning'
          : 'info',
      deliveryState: h ? (h.action === 'execute' ? 'task-created' : 'stored') : (r.status ?? 'recorded'),
      sourceRef: `${['events', 'orch_events', 'orch_audit'][r.src]}:${r.id}`,
      artifactLinks:
        principal?.type === 'agent' &&
        principal.permissions &&
        !principal.permissions.includes('artifact:read')
          ? []
          : (Array.isArray(h?.artifactLinks) ? h.artifactLinks : []).map(safeLink).filter(Boolean),
      channel,
      technical,
      taskStatus: task?.status ?? null,
      taskTitle: task?.title ? redact(task.title).slice(0, 200) : null,
      outcome: ownResult
        ? 'done'
        : completion && ['done', 'failed', 'cancelled'].includes(p.status)
          ? p.status
          : null,
      eventAgentId:
        ownResult || reviewHandoff
          ? redact(r.agent_id)
          : completion && task && r.target
            ? redact(r.target)
            : null,
      reviewRecipient:
        reviewHandoff && task
          ? ((this.messageTask.get(task.review_task_id, r.project_id) as Row | undefined)?.agent_id ?? null)
          : null,
      reportedActor: r.src > 0 && r.actor ? redact(r.actor) : null,
      attachments:
        (principal?.type !== 'agent' ||
          !principal.permissions ||
          principal.permissions.includes('artifact:read')) &&
        Array.isArray(h?.attachmentIds) &&
        h.attachmentIds.length <= 10 &&
        this.has('hub_artifacts')
          ? h.attachmentIds.flatMap((id: string) => {
              const a = this.db
                .prepare(
                  'SELECT id,project_id,task_id,workflow_id,uploader,created_at,name,mime,size,checksum,revision,sha,external_url,visibility,build_meta FROM hub_artifacts WHERE id=? AND project_id=? AND deleted=0',
                )
                .get(id, r.project_id) as Row | undefined;
              return a && (a.visibility !== 'owner' || principal?.type === 'owner')
                ? [
                    {
                      id: a.id,
                      projectId: a.project_id,
                      taskId: a.task_id,
                      workflowId: a.workflow_id,
                      uploader: a.uploader,
                      createdAt: a.created_at,
                      build: parse(a.build_meta, null),
                      name: redact(a.name),
                      mime: a.mime,
                      size: a.size,
                      checksum: a.checksum,
                      revision: a.revision,
                      sha: a.sha,
                      externalUrl: safeLink(a.external_url),
                      contentUrl: a.external_url ? null : `/api/communication/artifacts/${a.id}/content`,
                    },
                  ]
                : [];
            })
          : [],
    };
  }
  records(ids: string[], principal?: HubPrincipal) {
    if (ids.length > 100 || ids.some((id) => !/^[0-2]:[1-9][0-9]*$/.test(id)))
      throw Error('At most 100 valid source IDs required');
    if (!ids.length) return [];
    return this.sources().flatMap((source, src) => {
      if (!source) return [];
      const own = ids.filter((id) => Number(id.split(':')[0]) === src).map((id) => Number(id.split(':')[1]));
      if (own.some((n) => !Number.isSafeInteger(n))) throw Error('Invalid source ID');
      return own.length
        ? (
            this.db
              .prepare(`SELECT * FROM (${source}) WHERE id IN (${own.map(() => '?').join(',')}) LIMIT 100`)
              .all(...own) as Row[]
          )
            .filter(
              (r) =>
                this.visible(r, principal) &&
                (!principal?.projects || principal.projects.includes(r.project_id)),
            )
            .map((r) => this.normalize(r, principal))
        : [];
    });
  }
  storedAgentMessages(project: string, allowed: string[], recipient: string | null, limit: number) {
    const actors = JSON.stringify(allowed);
    const rows = this.db.prepare(`WITH authored AS (
      SELECT e.id,e.ts,e.agent_id,t.project_id AS task_project,
        CASE WHEN json_valid(e.data) THEN json_extract(e.data,'$.hub') END AS h
      FROM events e LEFT JOIN tasks t ON t.id=e.task_id WHERE e.kind='system'
    )
    SELECT id,ts,agent_id,json_extract(h,'$.recipientIds') AS recipients,json_extract(h,'$.content') AS content
    FROM authored WHERE CASE WHEN json_valid(h) THEN (
      json_extract(h,'$.projectId')=? AND (task_project IS NULL OR task_project=?)
      AND json_extract(h,'$.senderType')='agent' AND json_extract(h,'$.senderId')=agent_id
      AND instr(json_extract(h,'$.key'), 'agent:' || agent_id || ':')=1
      AND json_extract(h,'$.action')='notify' AND json_extract(h,'$.visibility') IS NOT 'owner'
      AND json_type(h,'$.content')='text' AND json_type(h,'$.recipientIds')='array'
      AND agent_id IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM json_each(h,'$.recipientIds') WHERE type<>'text' OR value NOT IN (SELECT value FROM json_each(?)))
      AND (? IS NULL OR EXISTS (SELECT 1 FROM json_each(h,'$.recipientIds') WHERE value=?))
    ) END ORDER BY ts DESC,id DESC LIMIT ?`).all(project, project, actors, actors, recipient, recipient, limit);
    return rows.map(r => ({ id: `0:${r.id}`, timestamp: r.ts, senderId: r.agent_id,
      recipientIds: JSON.parse(String(r.recipients)), content: r.content }));
  }

  page(q: HubQuery = {}, principal?: HubPrincipal) {
    if (q.after && q.before) throw Error('Use after or before');
    for (const key of ['since', 'until'] as const)
      if (q[key] !== undefined && !Number.isFinite(Number(q[key]))) throw Error('Invalid timestamp');
    if ((q.search?.length ?? 0) > 500) throw Error('Search too long');
    const limit = Math.max(1, Math.min(100, Math.floor(Number(q.limit) || 50)));
    const watermark = [0, 1, 2].map((_, i) => {
      const table = ['events', 'orch_events', 'orch_audit'][i];
      return this.has(table)
        ? Number((this.db.prepare(`SELECT COALESCE(MAX(id),0) n FROM ${table}`).get() as Row).n)
        : 0;
    });
    const cursor = q.after ? decode(q.after) : q.before ? decode(q.before) : { ids: watermark };
    const args: SQLInputValue[] = [];
    const where: string[] = [];
    if (principal?.projects && !principal.projects.length)
      return { messages: [], cursor: encode({ ids: watermark }), older: null, hasMore: false };
    if (q.since) {
      where.push('ts>=?');
      args.push(Number(q.since));
    }
    if (q.until) {
      where.push('ts<=?');
      args.push(Number(q.until));
    }
    // Each source walks its own indexed keyset; there is no combined-history sort in SQLite.
    const messages: HubMessage[] = [];
    let edge = cursor.edge;
    let scanned = 0;
    let exhausted = false;
    const ids = [...cursor.ids];
    while (messages.length <= limit && scanned < 5000) {
      const candidates = this.sources().flatMap((source, src) => {
        if (!source) return [];
        const clauses = [...where, 'id<=?'];
        const values = [...args, q.after ? watermark[src] : cursor.ids[src]];
        if (q.after) {
          clauses.push('id>?');
          values.push(ids[src]);
        } else if (edge) {
          const [ts, s, id] = edge;
          if (src === s) {
            clauses.push('(ts,id)<(?,?)');
            values.push(ts, id);
          } else {
            clauses.push(src < s ? 'ts<=?' : 'ts<?');
            values.push(ts);
          }
        }
        // Filtering is applied after this bounded indexed slice, so rare matches cannot scan the entire DB.
        return this.db
          .prepare(
            `SELECT * FROM (${source}) WHERE ${clauses.join(' AND ')} ORDER BY ${q.after ? 'id ASC' : 'ts DESC,id DESC'} LIMIT 200`,
          )
          .all(...values) as Row[];
      });
      candidates.sort((a, b) =>
        q.after ? a.src - b.src || a.id - b.id : b.ts - a.ts || b.src - a.src || b.id - a.id,
      );
      const rows = candidates.slice(0, Math.min(200, 5000 - scanned));
      if (!rows.length) {
        exhausted = true;
        break;
      }
      for (const r of rows) {
        scanned++;
        edge = [r.ts, r.src, r.id];
        if (!this.visible(r, principal)) {
          if (q.after) ids[r.src] = Math.max(ids[r.src], r.id);
          continue;
        }
        const m = this.normalize(r, principal);
        if (
          (!q.project || m.projectId === q.project) &&
          (!q.workflow || m.workflowId === q.workflow) &&
          (!q.task || m.taskId === q.task) &&
          (!principal?.projects || principal.projects.includes(m.projectId ?? '')) &&
          (!q.sender || m.senderId === q.sender || (q.sender === 'owner' && m.senderType === 'owner')) &&
          (!q.recipient || m.recipientIds.includes(q.recipient)) &&
          (!q.eventType || m.eventType === q.eventType) &&
          (!q.channel ||
            q.channel === 'all' ||
            m.channel === q.channel ||
            (q.channel === 'agents' &&
              m.senderType === 'agent' &&
              m.recipientIds.some((id) => id !== 'owner')) ||
            (q.channel === 'blockers' && m.severity === 'error')) &&
          (!q.search ||
            `${m.content} ${m.taskId} ${m.workflowId}`.toLowerCase().includes(q.search.toLowerCase()))
        ) {
          messages.push(m);
          if (messages.length > limit) break;
        }
        if (q.after) ids[r.src] = Math.max(ids[r.src], r.id);
      }
      if (candidates.length < 200) {
        exhausted = true;
        break;
      }
    }
    const hasMore = messages.length > limit || !exhausted;
    if (messages.length > limit) messages.pop();
    // Incremental high water only advances on returned records, or to current maxima after a complete scan.
    if (q.after && !hasMore) ids.splice(0, 3, ...watermark);
    const sorted = messages.sort(
      (a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id, undefined, { numeric: true }),
    );
    const oldest = sorted[0];
    const olderEdge = oldest
      ? ([oldest.timestamp, ...oldest.id.split(':').map(Number)] as [number, number, number])
      : edge;
    return {
      messages: sorted,
      cursor: encode({ ids: q.after ? ids : cursor.ids }),
      older: hasMore && olderEdge ? encode({ ids: cursor.ids, edge: olderEdge }) : null,
      hasMore,
      scanLimited: scanned >= 5000,
    };
  }
  send(principal: HubPrincipal, input: Record<string, any>, dispatch?: (request: Row) => { id: string }) {
    if (principal.type === 'viewer') throw Error('Viewer cannot send or execute');
    if (
      (input.visibility && input.visibility !== 'project' && input.visibility !== 'owner') ||
      (input.visibility === 'owner' && principal.type !== 'owner')
    )
      throw Error('Invalid message visibility');
    if (!TYPES.includes(input.eventType)) throw Error('Invalid eventType');
    const recipients = [
      ...new Set<string>(Array.isArray(input.recipientIds) ? input.recipientIds : []),
    ].sort();
    if (
      !recipients.length ||
      recipients.length > 20 ||
      recipients.some(
        (x) =>
          typeof x !== 'string' ||
          (x !== 'owner' && !this.db.prepare('SELECT 1 FROM agents WHERE id=?').get(x)),
      )
    )
      throw Error('Known recipients required (1–20)');
    if (typeof input.content !== 'string' || !input.content.trim() || input.content.length > 8000)
      throw Error('Content required (max 8000)');
    if (typeof input.key !== 'string' || !/^[\w.-]{8,160}$/.test(input.key))
      throw Error('Stable idempotency key required');
    if (
      input.correlationId != null &&
      (typeof input.correlationId !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,159}$/.test(input.correlationId) ||
        redact(input.correlationId) !== input.correlationId)
    )
      throw Error('Correlation must be a safe identifier');
    const projectId = input.projectId;
    if (typeof projectId !== 'string' || !this.db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId))
      throw Error('Explicit known project required');
    if (principal.projects && !principal.projects.includes(projectId))
      throw Error('Project outside capability scope');
    const attachmentIds = [
      ...new Set<string>(Array.isArray(input.attachmentIds) ? input.attachmentIds : []),
    ].sort();
    if (
      attachmentIds.length > 10 ||
      attachmentIds.some((id) => typeof id !== 'string' || !/^[a-f0-9-]{36}$/i.test(id))
    )
      throw Error('At most 10 attachment IDs');
    for (const id of attachmentIds) {
      const a = this.has('hub_artifacts')
        ? (this.db.prepare('SELECT * FROM hub_artifacts WHERE id=? AND deleted=0').get(id) as Row | undefined)
        : undefined;
      if (
        !a ||
        a.project_id !== projectId ||
        (a.visibility === 'owner' && principal.type !== 'owner') ||
        (input.workflowId && a.workflow_id && a.workflow_id !== input.workflowId) ||
        (input.revision && a.revision && a.revision !== input.revision) ||
        (input.sha && a.sha && a.sha !== input.sha)
      )
        throw Error('Attachment scope/revision mismatch');
    }
    for (const key of ['taskId', 'workflowId'])
      if (input[key]) {
        const table = key === 'taskId' ? 'tasks' : 'orch_workflows';
        const linked = this.has(table)
          ? (this.db.prepare(`SELECT project_id FROM ${table} WHERE id=?`).get(input[key]) as Row)
          : undefined;
        if (!linked || linked.project_id !== projectId) throw Error(`${key} must belong to project`);
      }
    if (input.action && input.action !== 'notify' && input.action !== 'execute')
      throw Error('Invalid action');
    const execute = input.action === 'execute';
    if (execute && input.visibility === 'owner')
      throw Error('Private notes cannot be forwarded for execution');
    if (
      execute &&
      (!(
        principal.type === 'owner' ||
        (principal.type === 'operator' && principal.permissions?.includes('task:create'))
      ) ||
        input.confirmExecution !== true ||
        recipients.length !== 1 ||
        recipients[0] === 'owner' ||
        !dispatch)
    )
      throw Error('Explicit authenticated Owner execution required');
    const canonical = {
      senderId: principal.id,
      senderType: principal.type,
      recipientIds: recipients,
      eventType: input.eventType,
      projectId,
      content: redact(input.content.trim()),
      taskId: input.taskId ?? null,
      workflowId: input.workflowId ?? null,
      correlationId: input.correlationId ?? null,
      revision: Number.isSafeInteger(input.revision) ? input.revision : null,
      sha: /^[a-f0-9]{7,40}$/i.test(input.sha ?? '') ? input.sha : null,
      artifactLinks: (Array.isArray(input.artifactLinks) ? input.artifactLinks : [])
        .map(safeLink)
        .filter(Boolean),
      action: execute ? 'execute' : 'notify',
    };
    for (const id of attachmentIds)
      if (
        (this.db.prepare('SELECT visibility FROM hub_artifacts WHERE id=?').get(id) as Row).visibility ===
          'owner' &&
        input.visibility !== 'owner'
      )
        throw Error('Owner-only evidence requires an Owner-only message');
    Object.assign(canonical, { attachmentIds, visibility: input.visibility ?? 'project' });
    const fingerprint = createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
    const key = `${principal.type}:${principal.id}:${input.key}`;
    const prior = this.db
      .prepare(`SELECT * FROM events WHERE json_valid(data) AND json_extract(data,'$.hub.key')=?`)
      .get(key) as Row | undefined;
    if (prior) {
      const h = parse(prior.data).hub;
      if (h.fingerprint !== fingerprint) throw Error('Idempotency key conflicts with previous content');
      return { id: `0:${prior.id}`, duplicate: true, taskId: h.taskId, dispatch: execute };
    }
    const task = execute
      ? dispatch!({
          ...canonical,
          key: `hub:${key}`,
          prompt:
            canonical.content +
            (attachmentIds.length
              ? '\nEvidence IDs (authenticated access): ' + attachmentIds.join(', ')
              : ''),
        })
      : null;
    const hub = { ...canonical, key, fingerprint, taskId: task?.id ?? canonical.taskId };
    this.db.exec('SAVEPOINT hub_message');
    try {
      const r = this.db
        .prepare(`INSERT INTO events(agent_id,task_id,ts,kind,text,data) VALUES(?,?,?,'system',?,?)`)
        .run(principal.id, hub.taskId, Date.now(), hub.content, JSON.stringify({ hub }));
      for (const id of attachmentIds)
        this.db
          .prepare('INSERT OR IGNORE INTO hub_artifact_links(artifact_id,message_id) VALUES(?,?)')
          .run(id, `0:${r.lastInsertRowid}`);
      this.db.exec('RELEASE hub_message');
      const id = '0:' + r.lastInsertRowid;
      if (!execute && principal.type === 'agent' && input.visibility !== 'owner' && recipients.includes('nhang')) {
        channel('office.hub.message-stored').publish({ db:this.db, projectId, senderId:principal.id, recipientIds:recipients, messageId:id });
      }
      return { id, duplicate: false, taskId: hub.taskId, dispatch: execute };
    } catch (error) {
      this.db.exec('ROLLBACK TO hub_message; RELEASE hub_message');
      throw error;
    }
  }
}

// A shared MCP/office token cannot prove which agent is speaking. Require a separately scoped capability.
export function agentPrincipal(
  token: string,
  capabilities: Record<string, { token: string; projects: string[] }>,
  knownAgent: (id: string) => boolean,
): HubPrincipal | null {
  if (!token) return null;
  for (const [id, c] of Object.entries(capabilities)) {
    if (!c || typeof c.token !== 'string') continue;
    const a = Buffer.from(token),
      b = Buffer.from(c.token ?? '');
    if (
      !['owner', 'system', 'coordinator', 'unspecified'].includes(id) &&
      Array.isArray(c.projects) &&
      c.projects.every((p) => typeof p === 'string') &&
      a.length >= 24 &&
      a.length === b.length &&
      timingSafeEqual(a, b) &&
      knownAgent(id)
    )
      return { id, type: 'agent', projects: c.projects };
  }
  return null;
}
let capturedCapabilities: Record<string, { token: string; projects: string[] }> = {};
export function captureLegacyHubCapabilities() {
  if (process.env.HUB_AGENT_CAPABILITIES !== undefined) {
    const raw = parse(process.env.HUB_AGENT_CAPABILITIES) ?? {};
    capturedCapabilities = typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    delete process.env.HUB_AGENT_CAPABILITIES;
  }
}
captureLegacyHubCapabilities();
export function legacyHubPrincipal(token: string, knownAgent: (id: string) => boolean) {
  return agentPrincipal(token, capturedCapabilities, knownAgent);
}
