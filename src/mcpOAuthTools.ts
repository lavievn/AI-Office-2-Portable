import type { ExternalWorkerLeases } from './externalWorkerLeases.ts';
import { channel } from 'node:diagnostics_channel';
import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { findActiveExternalJob, completeExternalJob } from './adapters/externalWorker.ts';
import { applyNhangPromptPrefix } from './nhangPolicy.ts';
import { z } from 'zod';
import { CommunicationHub, redact, safeLink } from './communicationHub.ts';
import type { HubArtifacts } from './hubArtifacts.ts';
import { McpOAuthError, type McpOAuthPrincipal } from './mcpOAuth.ts';
import { McpOAuthPolicy, OAUTH_TOOL_RULES, type OAuthToolName } from './mcpOAuthPolicy.ts';

const identifier = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/);
const scoped = z.strictObject({ projectId: identifier });
const list = scoped.extend({ limit: z.int().min(1).max(50).default(20) });
const key = z.string().regex(/^[\w.-]{8,100}$/);
const empty = z.strictObject({});
const shortText = (v: unknown, max = 500) => redact(String(v ?? '')
  .replace(/\bBearer\s+[\w.~+/=-]+/gi, 'Bearer [REDACTED]')
  .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, '[REDACTED]')).slice(0, max);
function denied(): never { throw new McpOAuthError('Access denied', 403); }

export type OAuthDispatch = (projectId: string, agentId: string, actor: string, title: string, prompt: string, dispatchKey: string) => { id: string; status: string };

export function createOAuthTools(db: DatabaseSync, policy: McpOAuthPolicy, artifacts: HubArtifacts,
  suggest: (prompt: string, candidates: string[]) => string, retireQueuedTask?: (taskId: string) => void, leases?: ExternalWorkerLeases, dispatch?: OAuthDispatch) {
  const scopeIds=()=>{const test=leases?.taskScope(policy.config.agentId);return test===undefined?policy.config.taskIds:policy.config.taskIds?test.filter(id=>policy.config.taskIds!.includes(id)):test;};
  const hub = new CommunicationHub(db);
  const projects = (p: McpOAuthPrincipal) => db.prepare(
    'SELECT id,name FROM projects WHERE id IN (SELECT value FROM json_each(?)) AND EXISTS ' +
    '(SELECT 1 FROM agents WHERE id=? AND (project_id IS NULL OR project_id=projects.id)) ORDER BY id'
  ).all(JSON.stringify(policy.allowedProjects(p)), p.id).map(r => ({ id: String(r.id), name: shortText(r.name) }));
  const agents = (projectId: string) => db.prepare(
    'SELECT id FROM agents WHERE (project_id IS NULL OR project_id=?) AND id IN (SELECT value FROM json_each(?))'
  ).all(projectId, JSON.stringify(policy.config.agentIds)).map(r => String(r.id));

  function tool<T extends z.ZodObject>(name: OAuthToolName, description: string, schema: T,
    execute: (args: z.output<T>, p: McpOAuthPrincipal, readOnly: boolean) => unknown) {
    const rule = OAUTH_TOOL_RULES[name];
    const securitySchemes = [{ type: 'oauth2', scopes: [rule.scope] }];
    return {
      name,
      definition: { name, description, inputSchema: z.toJSONSchema(schema, { io: 'input' }), securitySchemes,
        _meta: { securitySchemes }, annotations: { readOnlyHint: !rule.requiresWrite, destructiveHint: false, openWorldHint: false } },
      call(args: unknown, p: McpOAuthPrincipal, readOnly: boolean) {
        if (scopeIds() && !['office_status','list_projects','office_list_tasks','office_get_task','office_worker_inbox','office_worker_ack','office_worker_claim','office_worker_heartbeat','office_worker_complete'].includes(name)) denied();
        const parsed = schema.safeParse(args);
        if (!parsed.success) throw new McpOAuthError('Invalid tool arguments', 400);
        const projectId = parsed.data.projectId as string | undefined;
        policy.assertTool(p, name, { projectId, readOnly });
        if (projectId && !projects(p).some(r => r.id === projectId)) denied();
        if (scopeIds() && parsed.data.taskId && !scopeIds()!.includes(String(parsed.data.taskId))) denied();
        return execute(parsed.data, p, readOnly);
      },
    };
  }
  function hubActor(p: McpOAuthPrincipal, projectId: string, permission: string, readOnly: boolean) {
    const actor = policy.toHubPrincipal(p, readOnly);
    if (!actor.permissions.includes(permission)) denied();
    return { ...actor, projects: [projectId] };
  }
  const taskFields = 'SELECT id, project_id AS projectId, agent_id AS agentId, from_agent_id AS assignedBy, status, created_at AS createdAt FROM tasks';
  const trustedAssigner = (projectId: string, raw: unknown, allowed?: string[]) => {
    const id = typeof raw === 'string' && raw.trim() ? raw.trim() : null;
    if (!id) return null;
    return (allowed ?? agents(projectId)).includes(id) ? id : null;
  };
  const feed = (p: McpOAuthPrincipal, projectId: string, limit: number, inbox: boolean) => {
    hubActor(p, projectId, 'hub:read', true);
    return hub.storedAgentMessages(projectId, [p.id, ...agents(projectId)], inbox ? p.id : null, limit)
      .map(m => ({ ...m, content: shortText(m.content) }));
  };
  db.exec(`CREATE TABLE IF NOT EXISTS mcp_oauth_write_receipts (
    actor TEXT, project TEXT, operation TEXT, key TEXT, fingerprint TEXT NOT NULL, response TEXT NOT NULL,
    PRIMARY KEY(actor,project,operation,key))`);
  function once<T extends object>(actor: string, project: string, operation: string, key: string, fields: string[], write: () => T, authorize?: () => void): T {
    const identity = [actor, project, operation, key];
    const hash = createHash('sha256').update(JSON.stringify(fields)).digest('hex');
    db.exec('BEGIN IMMEDIATE');
    try {
      authorize?.();
      const receipt = db.prepare('SELECT fingerprint,response FROM mcp_oauth_write_receipts WHERE actor=? AND project=? AND operation=? AND key=?').get(...identity);
      if (receipt && hash !== receipt.fingerprint) throw new McpOAuthError('Idempotency conflict', 409);
      const response = receipt ? JSON.parse(String(receipt.response)) : write();
      if (!receipt) db.prepare('INSERT INTO mcp_oauth_write_receipts VALUES(?,?,?,?,?,?)').run(...identity, hash, JSON.stringify(response));
      db.exec('COMMIT');
      return response;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  const identity = (p:McpOAuthPrincipal, projectId:string) => ({agentId:p.id,projectId,subject:p.subject,clientId:p.clientId,taskIds:scopeIds()});
  const tools = [
    tool('office_status', 'Read task counts for each authorized project.', empty, (_, p) =>
      projects(p).map(({ id }) => ({ projectId: id, tasks: db.prepare('SELECT count(*) AS n FROM tasks WHERE project_id=?').get(id)!.n }))),
    tool('list_projects', 'List explicitly authorized projects.', empty, (_, p) => ({ projects: projects(p) })),
    tool('office_list_tasks', 'List task identifiers and statuses for allowed project agents.', list, a => {
      const allowed = agents(a.projectId);
      return db.prepare(taskFields + ' WHERE project_id=? AND agent_id IN (SELECT value FROM json_each(?)) AND (? IS NULL OR id IN (SELECT value FROM json_each(?))) ORDER BY created_at DESC,id LIMIT ?')
        .all(a.projectId, JSON.stringify(allowed),scopeIds()?JSON.stringify(scopeIds()):null,JSON.stringify(scopeIds()??[]), a.limit)
        .map(row => ({ ...row, assignedBy: trustedAssigner(a.projectId, row.assignedBy, allowed) }));
    }),
    tool('office_get_task', 'Read the status of a task in its stored project.', scoped.extend({ taskId: identifier }), a => {
      const allowed = agents(a.projectId);
      const task = db.prepare(taskFields + ' WHERE id=? AND project_id=?').get(a.taskId, a.projectId);
      if (!task || !allowed.includes(String(task.agentId))) denied();
      return { ...task, assignedBy: trustedAssigner(a.projectId, task.assignedBy, allowed) };
    }),
    tool('office_route_task', 'Suggest an eligible project agent without scheduling work.', scoped.extend({ prompt: z.string().min(1).max(2000) }), a => {
      const candidates = agents(a.projectId);
      if (!candidates.length) denied();
      const candidate = suggest(a.prompt, candidates);
      return { agentId: candidates.includes(candidate) ? candidate : null };
    }),
    tool('office_assign_task', 'Assign a task to an authorized agent in an authorized project.', scoped.extend({
      key, agentId: identifier, title: z.string().trim().min(1).max(200), prompt: z.string().trim().min(1).max(8000),
    }), (a, p) => {
      if (['auto','smart'].includes(a.agentId.toLowerCase()) || !agents(a.projectId).includes(a.agentId) || scopeIds() !== undefined) denied();
      if (!dispatch) throw new McpOAuthError('Task dispatch unavailable', 503);
      const dispatchKey = createHash('sha256').update(JSON.stringify(['oauth', p.id, a.projectId, a.key])).digest('hex');
      const task = dispatch(a.projectId, a.agentId, p.id, shortText(a.title, 200), applyNhangPromptPrefix(a.agentId, a.prompt), 'oauth:' + dispatchKey);
      return { taskId: task.id, projectId: a.projectId, agentId: a.agentId, status: task.status };
    }),
    tool('office_worker_inbox', 'Read your assigned work in this project.', list, (a,p) => {
      const allowed = agents(a.projectId);
      return db.prepare(`SELECT id AS taskId,project_id AS projectId,from_agent_id AS assignedBy,title,prompt,status,created_at AS createdAt
        FROM tasks WHERE project_id=? AND agent_id=? AND status IN ('queued','running')
        AND (? IS NULL OR id IN (SELECT value FROM json_each(?))) ORDER BY created_at,id LIMIT ?`).all(a.projectId,p.id,scopeIds()?JSON.stringify(scopeIds()):null,JSON.stringify(scopeIds()??[]),a.limit).map(row => {
        const job = findActiveExternalJob(String(row.taskId));
        const claimedAt = job && job.taskId === row.taskId && job.agentId === p.id && job.projectId === a.projectId ? job.claimedAt : null;
        return { ...row, assignedBy: trustedAssigner(a.projectId, row.assignedBy, allowed), title: shortText(row.title), prompt: shortText(applyNhangPromptPrefix(p.id, String(row.prompt ?? '')), 2000), claimedAt };
      });
    }),
    tool('office_worker_ack', 'Acknowledge receipt of an assigned task; the server routes the ACK to the trusted assigner without claiming or completing the task.', scoped.extend({
      taskId: identifier, key, note: z.string().trim().min(1).max(500).optional(),
    }), (a,p,ro) => {
      const actor = hubActor(p, a.projectId, 'message:send', ro);
      const task = db.prepare('SELECT id,project_id,agent_id,from_agent_id,status FROM tasks WHERE id=? AND project_id=? AND agent_id=?').get(a.taskId, a.projectId, p.id);
      if (!task) denied();
      if (!['queued','running'].includes(String(task.status))) throw new McpOAuthError('Task already closed', 409);
      const assignedBy = trustedAssigner(a.projectId, task.from_agent_id);
      if (!assignedBy) throw new McpOAuthError('Task has no authorized assigner to acknowledge', 409);
      const sent = hub.send(actor, {
        projectId: a.projectId,
        key: a.projectId + '.ack.' + a.key,
        eventType: 'INFO',
        action: 'notify',
        taskId: a.taskId,
        recipientIds: [assignedBy],
        content: shortText(a.note ?? `ACK received task ${a.taskId}`),
      });
      return { ...sent, taskId: a.taskId, projectId: a.projectId, assignedBy, acknowledgedBy: p.id, status: String(task.status) };
    }),
    tool('office_worker_claim', 'Acquire execution ownership; a notification never grants execution.', scoped.extend({taskId:identifier,key}), (a,p) => {
      if (!leases?.manages(p.id)) throw new McpOAuthError('Lease worker not enabled',409);
      return leases.claim(identity(p,a.projectId),a.taskId,a.key);
    }),
    tool('office_worker_heartbeat', 'Renew an owned execution lease within the 12 hour deadline.', scoped.extend({taskId:identifier,leaseId:z.uuid(),fence:z.int().positive()}), (a,p) => {
      if (!leases?.manages(p.id)) throw new McpOAuthError('Lease worker not enabled',409);
      return leases.heartbeat(identity(p,a.projectId),a.taskId,a.leaseId,a.fence);
    }),
    tool('office_worker_complete', 'Complete your assigned task.', scoped.extend({
      taskId: identifier, key, leaseId:z.uuid().optional(), fence:z.int().positive().optional(), status: z.enum(['done','failed']), result: z.string().trim().min(1).max(2000),
    }), (a,p) => {
      const permitted = scopeIds();
      if (permitted && !permitted.includes(a.taskId)) denied();
      if (leases?.manages(p.id)) {
        if (!a.leaseId || !a.fence) throw new McpOAuthError('Execution lease required',409);
        const response=leases.complete(identity(p,a.projectId),a.taskId,a.leaseId,a.fence,a.status,shortText(a.result,2000));
        retireQueuedTask?.(a.taskId);
        channel('office.external-worker.capacity').publish({db});
        return response;
      }
      const job = findActiveExternalJob(a.taskId);
      const active = job?.taskId === a.taskId;
      if (active && (job.agentId !== p.id || job.projectId !== a.projectId)) denied();
      const result = shortText(a.result, 2000);
      let completed = false;
      const response = once(p.id,a.projectId,'complete',a.key,[a.taskId,a.status,a.result],() => {
        const changed = db.prepare(`UPDATE tasks SET status=?,result=?,error=?,finished_at=?
          WHERE id=? AND project_id=? AND agent_id=? AND status IN ('queued','running')`)
          .run(a.status,result,a.status === 'failed' ? result : null,Date.now(),a.taskId,a.projectId,p.id);
        if (!changed.changes) throw new McpOAuthError('Task already closed',409);
        completed = true;
        return { taskId: a.taskId, status: a.status, result };
      }, () => {
        if (!db.prepare('SELECT 1 FROM tasks WHERE id=? AND project_id=? AND agent_id=?').get(a.taskId,a.projectId,p.id)) denied();
      });
      if (completed) {
        if (active) completeExternalJob(a.taskId, { status: a.status, result, terminal: true });
        else retireQueuedTask?.(a.taskId);
      }
      return response;
    }),
    tool('office_communication_feed', 'Read permitted project messages.', list, (a,p) => feed(p,a.projectId,a.limit,false)),
    tool('office_communication_inbox', 'Read permitted messages addressed to this agent.', list, (a,p) => feed(p,a.projectId,a.limit,true)),
    tool('office_communication_send', 'Store a notification for one authorized agent.', scoped.extend({
      key: z.string().regex(/^[\w.-]{8,100}$/), recipientId: identifier, content: z.string().trim().min(1).max(500),
    }), (a,p,ro) => {
      if (!agents(a.projectId).includes(a.recipientId)) denied();
      return hub.send(hubActor(p,a.projectId,'message:send',ro), { projectId: a.projectId, key: a.projectId + '.' + a.key,
        eventType: 'INFO', action: 'notify', recipientIds: [a.recipientId], content: shortText(a.content) });
    }),
    tool('office_artifact_list', 'List permitted artifact cards.', list, (a,p) =>
      artifacts.list(hubActor(p,a.projectId,'artifact:read',true),a).map(r => ({ id: r.id, name: shortText(r.name) }))),
    tool('office_artifact_external', 'Register an HTTPS reference on a project-approved provider.', scoped.extend({
      key, name: z.string().min(1).max(180), externalUrl: z.url({ protocol: /^https$/ }).max(2048),
    }), (a,p,ro) => {
      const url = new URL(a.externalUrl);
      if (url.search || url.hash || !safeLink(a.externalUrl)) denied();
      const actor = hubActor(p,a.projectId,'artifact:upload',ro);
      return once(p.id,a.projectId,'artifact',a.key,[a.name,a.externalUrl],() => ({ id: artifacts.external(actor,a).id }));
    }),
  ];
  return tools.filter(t => !['office_worker_claim','office_worker_heartbeat'].includes(t.name) || leases?.manages(policy.config.agentId));
}
