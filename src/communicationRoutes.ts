import type { Router, Request } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import {
  CommunicationHub,
  legacyHubPrincipal,
  type HubQuery,
  type HubPrincipal,
  redact,
} from './communicationHub.ts';
import type { HubArtifacts } from './hubArtifacts.ts';
import { mountArtifactRoutes } from './hubArtifactRoutes.ts';
import { HubFeedback } from './hubFeedback.ts';

export function mountCommunicationHub(
  api: Router,
  deps: {
    db: DatabaseSync;
    office: any;
    orchestration: any;
    wrap: (fn: (req: Request, ...args: any[]) => unknown) => any;
    artifacts?: HubArtifacts;
    actor?: (req: Request, write?: boolean, permission?: string) => HubPrincipal;
    stepUp?: (req: Request) => void;
  },
) {
  const { db, office, orchestration } = deps;
  const wrap = (fn: (req: Request, ...args: any[]) => unknown) =>
    deps.wrap(async (req, ...args) => {
      try {
        return await fn(req, ...args);
      } catch (e: any) {
        if (e.code) throw Error('Hub operation unavailable');
        throw e;
      }
    });
  const hub = new CommunicationHub(db);
  orchestration.store.onChange = () => office.emit('changed');
  const principal = (req: Request): HubPrincipal => {
    if (deps.actor) return deps.actor(req, !['GET', 'HEAD'].includes(req.method));
    if (orchestration.isOwner(req)) return { id: 'owner', type: 'owner' };
    const agent = legacyHubPrincipal(
      String(req.headers['x-hub-agent-token'] ?? ''),
      (id) => !!db.prepare('SELECT 1 FROM agents WHERE id=?').get(id),
    );
    if (!agent) {
      const e: any = Error('Owner token or scoped agent capability required');
      e.statusCode = 403;
      throw e;
    }
    return agent;
  };
  if (deps.artifacts) {
    office.hubArtifacts = deps.artifacts;
    mountArtifactRoutes(api, {
      store: deps.artifacts,
      actor: (req, write) =>
        deps.actor ? deps.actor(req, write, write ? 'artifact:upload' : 'artifact:read') : principal(req),
      stepUp:
        deps.stepUp ??
        ((req) => {
          if (!orchestration.isOwner(req)) throw Error('Owner authorization required');
        }),
      wrap: wrap as any,
    });
    const feedback = new HubFeedback(db, deps.artifacts, {
      engine: orchestration.engine,
      store: orchestration.store,
      assignTask: (recipient, prompt, key, projectId) =>
        office.assignTask(recipient, prompt, 'owner', undefined, [], {
          title: 'Owner feedback follow-up',
          projectId,
          dispatchKey: key,
        }),
    });
    const actor = (req: Request, write = false) => (deps.actor ? deps.actor(req, write) : principal(req));
    const ownerStep = (req: Request) => {
      if (deps.stepUp) deps.stepUp(req);
      else if (!orchestration.isOwner(req)) throw Error('Owner authorization required');
    };
    api.post(
      '/communication/feedback',
      wrap((req) => {
        const p = deps.actor ? deps.actor(req, true, 'feedback:comment') : actor(req, true);
        if (req.body?.action !== 'COMMENT') ownerStep(req);
        return feedback.submit(p, req.body ?? {}).then((r) => {
          office.emit('changed');
          return r;
        });
      }),
    );
    api.get(
      '/communication/feedback',
      wrap((req) =>
        feedback.list(
          deps.actor ? deps.actor(req, false, 'hub:read') : actor(req),
          String(req.query.workflowId ?? ''),
        ),
      ),
    );
    api.post(
      '/communication/evidence/current',
      wrap((req) => {
        ownerStep(req);
        return feedback.markCurrent(actor(req, true), req.body ?? {});
      }),
    );
    api.get(
      '/communication/evidence/current',
      wrap((req) =>
        feedback.current(
          deps.actor ? deps.actor(req, false, 'artifact:read') : actor(req),
          String(req.query.workflowId ?? ''),
        ),
      ),
    );
    office.hubFeedback = feedback;
    void feedback
      .recoverPending()
      .then((r) => {
        if (r.failed) console.warn('[Hub] Some pending follow-ups require retry:', r.failed);
      })
      .catch(() => console.warn('[Hub] Pending feedback execution requires operator recovery'));
  }
  api.get(
    '/communication/feed',
    wrap((req) => hub.page(req.query as unknown as HubQuery, deps.actor?.(req, false, 'hub:read'))),
  );
  api.get(
    '/communication/records',
    wrap((req) => ({
      messages: hub.records(
        String(req.query.ids ?? '')
          .split(',')
          .filter(Boolean),
        deps.actor?.(req, false, 'hub:read'),
      ),
    })),
  );
  api.get(
    '/communication/inbox',
    wrap((req) => {
      const p = deps.actor ? deps.actor(req, false, 'hub:read') : principal(req);
      return hub.page({ ...req.query, recipient: p.id } as HubQuery, p);
    }),
  );
  api.post(
    '/communication/messages',
    wrap((req) => {
      const p = deps.actor
        ? deps.actor(req, true, req.body?.action === 'execute' ? 'task:create' : 'message:send')
        : principal(req);
      if (req.body?.action === 'execute' && p.type === 'owner') deps.stepUp?.(req);
      const r = hub.send(p, req.body ?? {}, (request) =>
        office.assignTask(
          request.recipientIds[0],
          request.prompt,
          p.type === 'owner' ? 'owner' : 'operator:' + p.id,
          undefined,
          [],
          { title: request.content.slice(0, 100), projectId: request.projectId, dispatchKey: request.key },
        ),
      );
      if (!r.duplicate) office.emit('changed');
      return r;
    }),
  );
  api.get(
    '/communication/tasks/:id',
    wrap((req) => {
      const p = deps.actor?.(req, false, 'hub:read');
      const task = db.prepare('SELECT * FROM tasks WHERE id=?').get(String(req.params.id)) as any;
      if (!task || (p?.projects && !p.projects.includes(task.project_id))) throw Error('Task unavailable');
      return {
        id: task.id,
        title: redact(task.title ?? ''),
        projectId: task.project_id,
        agentId: task.agent_id,
        status: task.status,
        dependsOn: task.depends_on,
        startedAt: task.started_at,
        finishedAt: task.finished_at,
        accepted: task.accepted,
        artifacts:
          p?.type === 'agent' && !p.permissions?.includes('artifact:read')
            ? []
            : (deps.artifacts?.list(p ?? { id: 'local-operator', type: 'operator' }, { taskId: task.id }) ??
              []),
      };
    }),
  );
  api.post(
    '/communication/tasks/:id/control',
    wrap((req) => {
      const action = String(req.body?.action ?? '');
      if (!['pause', 'resume', 'cancel'].includes(action) || req.body?.confirm !== true)
        throw Error('Explicit task control required');
      const p = deps.actor
        ? deps.actor(req, true, action === 'resume' ? 'task:resume' : 'task:pause')
        : principal(req);
      if (!['owner', 'operator'].includes(p.type)) throw Error('Task control permission required');
      const task = db.prepare('SELECT project_id FROM tasks WHERE id=?').get(String(req.params.id)) as any;
      if (!task || (p.projects && !p.projects.includes(task.project_id))) throw Error('Task unavailable');
      if (action === 'cancel') {
        if (p.type !== 'owner') throw Error('Owner required');
        deps.stepUp?.(req);
      }
      const method = action === 'resume' ? 'resumeTask' : action === 'pause' ? 'pauseTask' : 'cancelTask';
      if (typeof office[method] !== 'function') throw Error('Task control unavailable');
      const updated = office[method](String(req.params.id));
      return { id: updated.id, status: updated.status };
    }),
  );
  api.get(
    '/communication/context',
    wrap((req) => {
      const p = deps.actor?.(req, false, 'hub:read');
      const allowed = (projectId: string) => !p?.projects || p.projects.includes(projectId);
      const snapshot = office.snapshot();
      const views = orchestration.executionViews();
      const pools = office.quotaGuardian.getDashboardSnapshot().pools;
      const allActiveWorkflows = orchestration.store.listWorkflows({ active: true, limit: 200 });
      const wfProjectById = new Map<string, string | null>(allActiveWorkflows.map((w: any) => [w.id, w.projectId ?? null]));
      const workflows = allActiveWorkflows.filter((w: any) => allowed(w.projectId));
      const leaseAllowed = (l: any): boolean => {
        if (!p?.projects) return true;
        if (l.workflowId) {
          const proj = wfProjectById.get(l.workflowId) ?? orchestration.store.getWorkflow(l.workflowId)?.projectId ?? null;
          return Boolean(proj && allowed(proj));
        }
        if (l.leaseType === 'integration' && typeof l.resourceKey === 'string') {
          const parts = l.resourceKey.split(':');
          return parts.length >= 2 && allowed(parts[1]);
        }
        return false;
      };
      const activeLeases = (typeof orchestration.store.listLeases === 'function'
        ? orchestration.store.listLeases({ activeOnly: true, limit: 200 })
        : []).filter(leaseAllowed);
      return {
        agents: snapshot.agents.map((a: any) => {
          const agentLeases = activeLeases.filter((l: any) => l.ownerAgentId === a.id);
          const coordIds = [
            ...new Set([
              ...workflows
                .filter((w: any) => (w.coordinatorAgentId ?? w.policy.coordinatorAgentId) === a.id)
                .map((w: any) => w.id),
              ...agentLeases.filter((l: any) => l.leaseType === 'coordination' && l.workflowId).map((l: any) => l.workflowId),
            ]),
          ];
          const integrationLeases = agentLeases
            .filter((l: any) => l.leaseType === 'integration')
            .map((l: any) => ({ resourceKey: l.resourceKey, fencingToken: l.fencingToken, workflowId: l.workflowId }));
          return {
            id: a.id,
            name: a.name,
            provider: a.provider,
            status: a.status,
            taskId: a.currentTask && allowed(a.currentTask.projectId) ? a.currentTask.id : null,
            taskTitle: a.currentTask && allowed(a.currentTask.projectId) ? redact(a.currentTask.title) : '',
            executions: views
              .filter(
                (v: any) =>
                  v.agentId === a.id &&
                  allowed(
                    (db.prepare('SELECT project_id FROM tasks WHERE id=?').get(v.taskId) as any)?.project_id,
                  ),
              )
              .map((v: any) => ({ taskId: v.taskId, view: v.view })),
            quotaState: pools.find((p: any) => p.agentIds.includes(a.id))?.state ?? 'UNKNOWN',
            lastSeen: orchestration.store.lastSeen(a.id),
            coordinatorFor: coordIds,
            integrationLeases,
            activeLeases: agentLeases.map((l: any) => ({
              resourceKey: l.resourceKey,
              leaseType: l.leaseType,
              fencingToken: l.fencingToken,
              expiresAt: l.expiresAt,
              workflowId: l.workflowId,
            })),
            ownership: agentLeases.length
              ? agentLeases.map((l: any) => `${l.leaseType}:${l.resourceKey}#${l.fencingToken}`).join(', ')
              : coordIds.length
                ? `coordinator:${coordIds.map((id: string) => id.slice(0, 8)).join(',')}`
                : 'No active temporary lease',
          };
        }),
        projects: (db.prepare('SELECT id,name FROM projects ORDER BY name').all() as any[]).filter(
          (project) => allowed(project.id),
        ),
        leases: activeLeases.map((l: any) => ({
          id: l.id,
          resourceKey: l.resourceKey,
          leaseType: l.leaseType,
          ownerAgentId: l.ownerAgentId,
          workflowId: l.workflowId,
          fencingToken: l.fencingToken,
          acquiredAt: l.acquiredAt,
          expiresAt: l.expiresAt,
        })),
        workflows: workflows.map((w: any) => ({
          id: w.id,
          title: redact(w.title),
          projectId: w.projectId,
          state: w.state,
          revision: w.revision,
          sha: w.sha,
          initiatorAgentId: w.initiatorAgentId ?? null,
          responsibleAgentId: w.responsibleAgentId,
          coordinatorAgentId: w.coordinatorAgentId ?? w.policy.coordinatorAgentId ?? null,
          coordinatorFencingToken: w.coordinatorFencingToken ?? 0,
          roleAssignments: w.roleAssignments ?? {},
          blocker: w.blocker ? redact(w.blocker) : null,
          checkpoint: w.checkpoint ?? null,
          nextAction: redact(w.nextAction),
          waitingReason: redact(w.waitingReason),
          updatedAt: w.updatedAt,
          quorum: w.policy.quorum,
          reviews: orchestration.store
            .reviewsFor(w.id, w.revision, w.sha)
            .map((r: any) => ({ reviewer: r.reviewer, verdict: r.verdict, submittedAt: r.submittedAt })),
        })),
        auth: deps.actor
          ? { role: p?.type, projects: p?.projects }
          : {
              readScope: 'Existing office-wide authenticated operator access',
              sendRequires: 'Owner token or separately scoped agent capability',
            },
      };
    }),
  );
  return hub;
}
