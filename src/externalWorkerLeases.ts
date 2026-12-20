import { randomUUID, createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { McpOAuthError } from './mcpOAuth.ts';

export interface WorkerIdentity { agentId:string; projectId:string; subject:string; clientId:string; taskIds?:readonly string[] }
export interface WorkerLease { taskId:string; leaseId:string; fence:number; expiresAt:number; deadline:number }
export type Admission = (taskId:string, agentId:string) => void;
const fail = (message:string):never => { throw new McpOAuthError(message,409); };
export const MAX_WORKER_DURATION = 12 * 60 * 60 * 1000;

/** Extends the existing tasks database. No background polling and no automatic reassignment. */
export class ExternalWorkerLeases {
  constructor(readonly db:DatabaseSync, readonly agents:readonly string[], readonly capacity=1,
    readonly ttl=15*60*1000, readonly now=Date.now, readonly admission:Admission=()=>{}, readonly testMode=false) {
    if (!Number.isInteger(capacity) || capacity < 1 || ttl < 1000 || ttl > MAX_WORKER_DURATION) throw Error('Invalid external worker limits');
    db.exec(`CREATE TABLE IF NOT EXISTS external_worker_leases (
      task_id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, project_id TEXT NOT NULL, owner TEXT NOT NULL,
      claim_key TEXT NOT NULL, lease_id TEXT NOT NULL UNIQUE, fence INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('active','recovery','completed')), started INTEGER NOT NULL,
      expires INTEGER NOT NULL, deadline INTEGER NOT NULL, completion_hash TEXT, response TEXT);
      CREATE UNIQUE INDEX IF NOT EXISTS external_worker_agent_slot ON external_worker_leases(agent_id) WHERE state IN ('active','recovery');
      CREATE TABLE IF NOT EXISTS external_worker_outbox (
      task_id TEXT PRIMARY KEY, event_id TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS external_worker_test_scope(agent_id TEXT PRIMARY KEY, task_id TEXT NOT NULL UNIQUE);
      CREATE TABLE IF NOT EXISTS external_worker_migrations(version INTEGER PRIMARY KEY);
      INSERT OR IGNORE INTO external_worker_migrations VALUES(1);`);
  }
  manages(agentId:string) { return this.agents.includes(agentId); }
  describe(agentId:string) {
    const row=this.db.prepare("SELECT task_id,state,expires,deadline FROM external_worker_leases WHERE agent_id=? AND state IN ('active','recovery')").get(agentId);
    return row?{taskId:String(row.task_id),executing:row.state==='active' && Number(row.expires)>this.now() && Number(row.deadline)>this.now()}:null;
  }
  taskScope(agentId:string):readonly string[]|undefined {
    if (!this.testMode) return undefined;
    const row=this.db.prepare('SELECT task_id FROM external_worker_test_scope WHERE agent_id=?').get(agentId);
    return row?[String(row.task_id)]:[];
  }
  bindAck(agentId:string,taskId:string) {
    if (!this.testMode || !this.manages(agentId)) return fail('ACK mode not enabled');
    return this.transaction(()=>{
      const task=this.db.prepare(`SELECT t.title,t.status FROM tasks t JOIN external_worker_outbox o ON o.task_id=t.id
        WHERE t.id=? AND t.agent_id=?`).get(taskId,agentId);
      if (!task || task.status!=='queued' || !/^ACK(?:\b|[\s—-])/i.test(String(task.title)) || taskId==='53850a08-e5d2-4956-86f2-f8b13d5246fd') return fail('Only a queued ACK can be bound');
      const old=this.db.prepare('SELECT t.status,s.task_id FROM external_worker_test_scope s JOIN tasks t ON t.id=s.task_id WHERE s.agent_id=?').get(agentId);
      if (old && old.task_id!==taskId && !['done','failed','cancelled'].includes(String(old.status))) return fail('Previous scoped ACK must be closed first');
      this.db.prepare('INSERT OR REPLACE INTO external_worker_test_scope VALUES(?,?)').run(agentId,taskId);
      this.db.prepare("UPDATE external_worker_outbox SET state='pending',next_at=0 WHERE task_id=?").run(taskId);
      return {agentId,taskId};
    });
  }
  private transaction<T>(run:()=>T):T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const value=run(); this.db.exec('COMMIT'); return value; }
    catch(error) { this.db.exec('ROLLBACK'); throw error; }
  }
  private owner(p:WorkerIdentity) { return createHash('sha256').update(JSON.stringify([p.agentId,p.subject,p.clientId])).digest('hex'); }
  private task(p:WorkerIdentity,taskId:string) {
    if ((this.taskScope(p.agentId) && !this.taskScope(p.agentId)!.includes(taskId)) || !this.manages(p.agentId) || (p.taskIds && !p.taskIds.includes(taskId))) throw new McpOAuthError('Task access denied',403);
    const task=this.db.prepare(`SELECT t.* FROM tasks t JOIN agents a ON a.id=t.agent_id
      JOIN projects p ON p.id=t.project_id WHERE t.id=? AND t.agent_id=? AND t.project_id=?
      AND a.provider='external-worker' AND (a.project_id IS NULL OR a.project_id=t.project_id)`)
      .get(taskId,p.agentId,p.projectId);
    if (!task) throw new McpOAuthError('Task access denied',403);
    return task;
  }
  enqueue(taskId:string) {
    this.db.prepare("INSERT OR IGNORE INTO external_worker_outbox(task_id,event_id,state) VALUES(?,?,'pending')").run(taskId,randomUUID());
  }
  private audit(taskId:string,agentId:string,kind:string,fence:number,evidenceDigest?:string) {
    this.db.prepare("INSERT INTO events(agent_id,task_id,ts,kind,text,data) VALUES(?,?,?,'system',?,?)")
      .run(agentId,taskId,this.now(),kind,JSON.stringify({taskId,fence,kind,evidenceDigest}));
  }
  private view(row:Record<string,unknown>):WorkerLease { return {taskId:String(row.task_id),leaseId:String(row.lease_id),fence:Number(row.fence),expiresAt:Number(row.expires),deadline:Number(row.deadline)}; }
  claim(p:WorkerIdentity,taskId:string,key:string):WorkerLease {
    return this.transaction(()=>{
      const task=this.task(p,taskId), owner=this.owner(p), now=this.now();
      const prior=this.db.prepare('SELECT * FROM external_worker_leases WHERE task_id=?').get(taskId);
      if (prior) {
        if (prior.owner===owner && prior.claim_key===key && prior.state==='active' && Number(prior.expires)>now && Number(prior.deadline)>now && task.status==='running') return this.view(prior);
        return fail('Task lease exists; expired or uncertain work requires reconciliation');
      }
      if (task.status!=='queued') return fail('Task is not assigned and queued');
      // Historic claims cannot be inferred safe solely from a queued flag.
      if (Number(task.started_at)>0 || Number(task.resumes)>0 || this.db.prepare("SELECT 1 FROM events WHERE task_id=? AND kind='status' AND text LIKE '%Claimed by%' LIMIT 1").get(taskId)) return fail('Existing work requires reconciliation');
      if (task.depends_on && this.db.prepare("SELECT status FROM tasks WHERE id=?").get(String(task.depends_on))?.status!=='done') return fail('Dependency not completed');
      this.admission(taskId,p.agentId);
      const slots=this.db.prepare("SELECT count(*) n FROM external_worker_leases WHERE state IN ('active','recovery')").get()!;
      const uncertain=this.db.prepare("SELECT 1 FROM tasks t WHERE t.agent_id IN (SELECT value FROM json_each(?)) AND t.status IN ('queued','running') AND (t.status='running' OR t.started_at>0 OR t.resumes>0) AND NOT EXISTS(SELECT 1 FROM external_worker_leases l WHERE l.task_id=t.id) LIMIT 1").get(JSON.stringify(this.agents));
      if (uncertain) return fail('Untracked legacy execution requires reconciliation');
      if (Number(slots.n)>=this.capacity) return fail('External scheduler capacity exhausted');
      if (this.db.prepare("SELECT 1 FROM external_worker_leases WHERE agent_id=? AND state IN ('active','recovery')").get(p.agentId)) return fail('Agent already holds a slot');
      const leaseId=randomUUID(), deadline=now+MAX_WORKER_DURATION, expires=Math.min(now+this.ttl,deadline);
      this.db.prepare("INSERT INTO external_worker_leases(task_id,agent_id,project_id,owner,claim_key,lease_id,fence,state,started,expires,deadline) VALUES(?,?,?,?,?,?,1,'active',?,?,?)")
        .run(taskId,p.agentId,p.projectId,owner,key,leaseId,now,expires,deadline);
      const changed=this.db.prepare("UPDATE tasks SET status='running',started_at=? WHERE id=? AND status='queued'").run(now,taskId);
      if (!changed.changes) return fail('Concurrent task state change');
      this.db.prepare("UPDATE external_worker_outbox SET state='claimed' WHERE task_id=?").run(taskId);
      this.audit(taskId,p.agentId,'external-lease-claimed',1);
      return {taskId,leaseId,fence:1,expiresAt:expires,deadline};
    });
  }
  private owned(p:WorkerIdentity,taskId:string,leaseId:string,fence:number) {
    this.task(p,taskId);
    const row=this.db.prepare('SELECT * FROM external_worker_leases WHERE task_id=? AND owner=? AND lease_id=? AND fence=?').get(taskId,this.owner(p),leaseId,fence);
    if (!row) throw new McpOAuthError('Lease ownership denied',403);
    return row;
  }
  heartbeat(p:WorkerIdentity,taskId:string,leaseId:string,fence:number) {
    return this.transaction(()=>{
      const row=this.owned(p,taskId,leaseId,fence), now=this.now();
      if (row.state!=='active' || Number(row.expires)<=now || Number(row.deadline)<=now) return fail('Lease expired; reconciliation required');
      if (this.db.prepare('SELECT status FROM tasks WHERE id=?').get(taskId)?.status!=='running') return fail('Task no longer running');
      const expires=Math.min(now+this.ttl,Number(row.deadline));
      this.db.prepare('UPDATE external_worker_leases SET expires=? WHERE task_id=?').run(expires,taskId);
      return {...this.view(row),expiresAt:expires};
    });
  }
  complete(p:WorkerIdentity,taskId:string,leaseId:string,fence:number,status:'done'|'failed',result:string) {
    return this.transaction(()=>{
      const row=this.owned(p,taskId,leaseId,fence);
      const hash=createHash('sha256').update(JSON.stringify([status,result])).digest('hex');
      if (row.state==='completed') {
        if (row.completion_hash!==hash) return fail('Completion conflict');
        return JSON.parse(String(row.response));
      }
      if (row.state!=='active' || Number(row.expires)<=this.now() || Number(row.deadline)<=this.now()) return fail('Lease expired; reconciliation required');
      const changed=this.db.prepare("UPDATE tasks SET status=?,result=?,error=?,finished_at=? WHERE id=? AND status='running' AND agent_id=? AND project_id=?")
        .run(status,result,status==='failed'?result:null,this.now(),taskId,p.agentId,p.projectId);
      if (!changed.changes) return fail('Task already closed or changed');
      const response={taskId,status,result};
      this.db.prepare("UPDATE external_worker_leases SET state='completed',completion_hash=?,response=? WHERE task_id=?").run(hash,JSON.stringify(response),taskId);
      this.db.prepare("UPDATE external_worker_outbox SET state='pending',next_at=0 WHERE state='waiting'").run();
      this.audit(taskId,p.agentId,'external-lease-completed',fence);
      return response;
    });
  }
  /** Startup is an uncertainty boundary. Never reissue an existing execution grant. */
  recover() {
    return this.transaction(()=>{
      for (const task of this.db.prepare(`SELECT t.* FROM tasks t JOIN agents a ON a.id=t.agent_id
        WHERE a.provider='external-worker' AND t.agent_id IN (SELECT value FROM json_each(?))
        AND t.status IN ('queued','running') AND (t.status='running' OR t.started_at>0 OR t.resumes>0 OR
        EXISTS(SELECT 1 FROM events e WHERE e.task_id=t.id AND e.kind='status' AND e.text LIKE '%Claimed by%'))`).all(JSON.stringify(this.agents))) {
        // One reservation per legacy agent; conflicting legacy tasks remain unclaimable by their task status/history.
        this.db.prepare("INSERT OR IGNORE INTO external_worker_leases(task_id,agent_id,project_id,owner,claim_key,lease_id,fence,state,started,expires,deadline) VALUES(?,?,?,'legacy','legacy',?,1,'recovery',0,0,0)")
          .run(task.id,task.agent_id,task.project_id,randomUUID());
      }
      this.db.prepare("UPDATE external_worker_leases SET state='recovery' WHERE state='active'").run();
      this.db.prepare("UPDATE external_worker_outbox SET state='pending',next_at=0 WHERE state='waiting'").run();
    });
  }
  /** Only the authenticated Owner route may call this, after inspecting actual side effects. */
  reconcile(taskId:string,fence:number,status:'done'|'failed'|'cancelled',result:string,note:string) {
    if (!note.trim() || !result.trim()) return fail('Reconciliation evidence required');
    return this.transaction(()=>{
      const row=this.db.prepare("SELECT * FROM external_worker_leases WHERE task_id=? AND fence=? AND state='recovery'").get(taskId,fence);
      if (!row) return fail('Recovery state changed');
      const changed=this.db.prepare("UPDATE tasks SET status=?,result=?,error=?,finished_at=? WHERE id=? AND status IN ('running','queued','paused','cancelled')")
        .run(status,result,status==='done'?null:result,this.now(),taskId);
      if (!changed.changes) return fail('Task state changed');
      this.db.prepare("UPDATE external_worker_leases SET state='completed',fence=fence+1,response=? WHERE task_id=?").run(JSON.stringify({taskId,status,result}),taskId);
      this.db.prepare("UPDATE external_worker_outbox SET state='pending',next_at=0 WHERE state='waiting'").run();
      this.audit(taskId,String(row.agent_id),'external-lease-owner-reconciled',fence+1,createHash('sha256').update(note).digest('hex'));
      return {taskId,status};
    });
  }
  expire() { this.db.prepare("UPDATE external_worker_leases SET state='recovery' WHERE state='active' AND (expires<=? OR deadline<=?)").run(this.now(),this.now()); }
  pending() {
    return this.db.prepare(`SELECT o.*,t.agent_id,t.project_id FROM external_worker_outbox o JOIN tasks t ON t.id=o.task_id
      WHERE o.state IN ('pending','waiting') AND o.next_at<=? AND t.status='queued' ORDER BY t.created_at,t.id`).all(this.now());
  }
  delivered(taskId:string,ok:boolean) {
    this.db.prepare("UPDATE external_worker_outbox SET state=?,attempts=attempts+1,next_at=? WHERE task_id=? AND state IN ('pending','waiting')")
      .run(ok?'notified':'waiting',this.now()+(ok?60000:30000),taskId);
  }
}
