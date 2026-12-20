import type { ExternalWorkerLeases } from './externalWorkerLeases.ts';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { lookup } from 'node:dns';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { McpOAuthError, type McpOAuthPrincipal, type McpOAuthConfig } from './mcpOAuth.ts';
import type { McpOAuthPolicy } from './mcpOAuthPolicy.ts';
import { hasNhangPromptPrefix } from './nhangPolicy.ts';

const assigned = 'office.task.assigned';
const message = 'office.message.created';
type EventName = typeof assigned | typeof message;
const projectId = z.string().min(1).max(128);
function filtersFor(agentId:string) { return {
  [assigned]: z.strictObject({ projectId, agentId: z.literal(agentId) }),
  [message]: z.strictObject({ projectId, recipientId: z.literal(agentId) }),
};
}
const definitionsFor = (filters:ReturnType<typeof filtersFor>) => [
  { name: assigned, description: 'A task was assigned to your inbox.', payload: filters[assigned].extend({ taskId: z.string() }) },
  { name: message, description: 'A stored message arrived in your inbox.', payload: filters[message].extend({ messageId: z.string() }) },
].map(e => ({ name: e.name, description: e.description, delivery: ['webhook'],
  inputSchema: z.toJSONSchema(filters[e.name as EventName]), payloadSchema: z.toJSONSchema(e.payload) }));

type Post = (url: URL, body: string, headers: Record<string,string>) => Promise<{ status: number; body: string }>;
const forbidden = new BlockList();
for (const range of ['0.0.0.0/8','10.0.0.0/8','100.64.0.0/10','127.0.0.0/8','169.254.0.0/16','172.16.0.0/12',
  '192.0.0.0/24','192.0.2.0/24','192.88.99.0/24','192.168.0.0/16','198.18.0.0/15','198.51.100.0/24',
  '203.0.113.0/24','224.0.0.0/4','240.0.0.0/4','2001::/23','2001:db8::/32','2002::/16','3fff::/20']) {
  const [ip, bits] = range.split('/');
  forbidden.addSubnet(ip, Number(bits), isIP(ip) === 6 ? 'ipv6' : 'ipv4');
}
function isPublic(ip: string) {
  const v = isIP(ip);
  return (v === 4 || (v === 6 && /^[23][0-9a-f]{3}:/i.test(ip))) && !forbidden.check(ip, v === 4 ? 'ipv4' : 'ipv6');
}
// The TLS connection uses the addresses returned by this lookup; there is no subsequent resolution.
const publicPost: Post = (url, body, headers) => new Promise((resolve, reject) => {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) && !isPublic(host)) return reject(Error('Invalid destination'));
  const req = request(url, { method: 'POST', headers, agent: false, rejectUnauthorized: true, signal: AbortSignal.timeout(10000),
    lookup(hostname, options, cb) {
      lookup(hostname, { all: true, verbatim: true }, (err, ips) => {
        if (err || !ips.length || !ips.every(a => isPublic(a.address))) return cb(Error('Invalid destination'), '', 4);
        if (options.all) cb(null, ips);
        else cb(null, ips[0].address, ips[0].family);
      });
    },
  }, res => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    res.on('error', reject);
    res.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > 8192) req.destroy(Error('Callback response too large'));
      else chunks.push(chunk);
    });
    res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
  });
  req.on('error', reject);
  req.end(body);
});

function vaultKey(env: NodeJS.ProcessEnv) {
  const key = env.MCP_OAUTH_EVENTS_VAULT_HEX;
  if (!key || !/^[a-f0-9]{64}$/i.test(key)) throw Error('MCP_OAUTH_EVENTS_VAULT_HEX must contain 64 hex characters');
  return Buffer.from(key, 'hex');
}
const digest = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
export class CallbackEndpointError extends Error {}
const subscription = z.object({
  name: z.enum([assigned, message]), arguments: z.unknown(), cursor: z.null().optional(),
  delivery: z.strictObject({ mode: z.literal('webhook'), url: z.string().url().max(2048),
    secret: z.string().regex(/^whsec_[A-Za-z0-9+/]{32,86}={0,2}$/) }),
});
const maxConcurrentDeliveries = 4;
const maxPendingDeliveries = 32;
let activeDeliveries = 0;
const pendingDeliveries: Array<() => void> = [];

async function scheduleDelivery(send: () => Promise<string>): Promise<string> {
  if (activeDeliveries === maxConcurrentDeliveries) {
    if (pendingDeliveries.length >= maxPendingDeliveries) return 'delivery_backpressure';
    await new Promise<void>(resolve => pendingDeliveries.push(resolve));
  } else {
    activeDeliveries++;
  }
  try {
    return await send();
  } finally {
    // Transfer the occupied slot directly to the oldest waiter.
    const next = pendingDeliveries.shift();
    if (next) next();
    else activeDeliveries--;
  }
}

export class McpOAuthEvents {
  private readonly key: Buffer;
  private readonly hosts: Set<string>;
  private readonly owner: string;
  // Unsubscribe can arrive while a callback challenge is still in flight.
  private readonly verifying = new Map<string,{ cancelled:boolean }>();
  constructor(private db: DatabaseSync, private policy: McpOAuthPolicy, config: McpOAuthConfig,
    env: NodeJS.ProcessEnv, private audit: (event: Record<string,unknown>) => void,
    private outboundAllowed: () => boolean, private post: Post = publicPost, private outbox?: ExternalWorkerLeases) {
    this.key = vaultKey(env);
    this.owner = digest(config.issuer, config.allowedSubject, config.clientId, policy.config.agentId);
    this.hosts = new Set((env.MCP_OAUTH_EVENTS_ALLOWED_CALLBACK_HOSTS ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
    db.exec(`CREATE TABLE IF NOT EXISTS mcp_oauth_event_subscriptions (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, project TEXT NOT NULL, name TEXT NOT NULL, url TEXT NOT NULL,
      sealed BLOB NOT NULL, verified INTEGER NOT NULL, expires INTEGER NOT NULL)`);
  }
  watch() {
    const jobs = channel('office.external-worker.assigned');
    const messages = channel('office.hub.message-stored');
    let stopped=false, flushing=false, requested=false;
    const flush = async () => {
      if (stopped || !this.outbox) return;
      if (flushing) { requested=true; return; }
      requested=false;
      flushing=true;
      try {
        for (const row of this.outbox.pending()) {
          if (this.outbox.taskScope(this.policy.config.agentId) && !this.outbox.taskScope(this.policy.config.agentId)!.includes(String(row.task_id))) continue;
          if (this.policy.config.taskIds && !this.policy.config.taskIds.includes(String(row.task_id))) continue;
          if (row.agent_id!==this.policy.config.agentId || !this.authorized(String(row.project_id))) continue;
          const ok=await this.deliver(assigned,{agentId:String(row.agent_id),projectId:String(row.project_id),taskId:String(row.task_id)},String(row.event_id));
          this.outbox.delivered(String(row.task_id),ok===true);
        }
      } catch {
        this.audit({ name: assigned, result: 'outbox_flush_failed' });
      } finally {
        flushing=false;
        if (requested && !stopped) queueMicrotask(()=>void flush());

      }
    };
    const capacity=channel('office.external-worker.capacity');
    const onCapacity=(value:unknown)=>{if ((value as {db:unknown}).db===this.db) { this.outbox?.db.prepare("UPDATE external_worker_outbox SET state='pending',next_at=0 WHERE state IN ('pending','waiting')").run(); void flush(); }};
    const ready=channel('office.external-worker.subscription-ready');
    const dispatch = (name: EventName, data: Record<string,string>) => {
      void this.deliver(name,data).catch(() => this.audit({ name, projectId:data.projectId, result:'delivery_failed' }));
    };
    const onTask = (value: unknown) => {
      const { agentId, taskId, projectId } = value as Record<string,string>;
      if ((value as { db?: DatabaseSync }).db !== this.db || !this.authorized(projectId) ||
          (this.policy.config.taskIds && !this.policy.config.taskIds.includes(taskId))) return;
      if (this.outbox?.manages(agentId)) { void flush(); return; }
      if (agentId === this.policy.config.agentId && projectId) dispatch(assigned,{ agentId,taskId,projectId });
    };
    const onMessage = (value: unknown) => {
      const event = value as { db: DatabaseSync; projectId:string; senderId:string; recipientIds:string[]; messageId:string };
      // Message events carry no task ID and cannot be authorized by an ACK-only grant.
      if (this.policy.config.taskIds || this.outbox?.taskScope(this.policy.config.agentId)) return;
      if (event.db !== this.db || !event.recipientIds.includes(this.policy.config.agentId) || !this.authorized(event.projectId)) return;
      const allowed = this.db.prepare('SELECT id FROM agents WHERE (project_id IS NULL OR project_id=?) AND id IN (SELECT value FROM json_each(?))')
        .all(event.projectId,JSON.stringify(this.policy.config.agentIds)).map(row => row.id);
      allowed.push(this.policy.config.agentId);
      if (allowed.includes(event.senderId) && event.recipientIds.every(id => allowed.includes(id))) {
        dispatch(message,{ projectId:event.projectId, recipientId:this.policy.config.agentId, messageId:event.messageId });
      }
    };
    capacity.subscribe(onCapacity); ready.subscribe(onCapacity);
    void flush();
    jobs.subscribe(onTask);
    messages.subscribe(onMessage);
    return () => { stopped=true; capacity.unsubscribe(onCapacity); ready.unsubscribe(onCapacity); jobs.unsubscribe(onTask); messages.unsubscribe(onMessage); };
  }
  private authorized(project: string) {
    return this.policy.config.communicationEnabled && this.policy.config.projectIds.includes(project) &&
      !!this.db.prepare('SELECT 1 FROM projects p JOIN agents a ON a.id=? WHERE p.id=? AND (a.project_id IS NULL OR a.project_id=p.id)').get(this.policy.config.agentId, project);
  }
  private destination(raw: string) {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash ||
        (this.hosts.size && !this.hosts.has(url.hostname.toLowerCase()))) throw new McpOAuthError('Invalid callback',400);
    return url;
  }
  private seal(id: string, secret: Buffer) {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(id));
    const encrypted = Buffer.concat([cipher.update(secret), cipher.final()]);
    return Buffer.concat([iv,cipher.getAuthTag(),encrypted]);
  }
  private open(id: string, sealed: Uint8Array) {
    const cipher = createDecipheriv('aes-256-gcm',this.key,sealed.subarray(0,12));
    cipher.setAAD(Buffer.from(id));
    cipher.setAuthTag(sealed.subarray(12,28));
    return Buffer.concat([cipher.update(sealed.subarray(28)),cipher.final()]);
  }
  private signed(id: string, url: URL, secret: Buffer, webhookId: string, raw: string) {
    if (Buffer.byteLength(raw) > 256 * 1024) throw Error('Event too large');
    const ts = String(Math.floor(Date.now()/1000));
    const mac = createHmac('sha256',secret).update([webhookId,ts,raw].join('.')).digest('base64');
    return this.post(url,raw,{'content-type':'application/json','webhook-id':webhookId,'webhook-timestamp':ts,
      'webhook-signature':'v1,' + mac,'X-MCP-Subscription-Id':id});
  }
  async rpc(method: string, params: Record<string,unknown>, p: McpOAuthPrincipal) {
    const filters=filtersFor(this.policy.config.agentId);
    this.policy.allowedProjects(p);
    if (!this.policy.config.communicationEnabled || !p.scopes.includes('office:communicate'))
      throw new McpOAuthError('Events access denied',403,'office:communicate');
    if (method === 'events/list') return { events: this.policy.config.projectIds.some(id => this.authorized(id)) ? definitionsFor(filters) : [] };
    if (method === 'events/unsubscribe') {
      const target = subscription.extend({ delivery: z.strictObject({ mode:z.literal('webhook'), url:z.url().max(2048) }) }).parse(params);
      const args = filters[target.name].parse(target.arguments);
      const id = digest(this.owner,new URL(target.delivery.url).href,target.name,args.projectId);
      const verification = this.verifying.get(id);
      if (verification) verification.cancelled = true;
      this.db.prepare('DELETE FROM mcp_oauth_event_subscriptions WHERE id=? AND owner=?').run(id,this.owner);
      return {};
    }
    const sub = subscription.parse(params);
    const args = filters[sub.name].parse(sub.arguments);
    if (!this.authorized(args.projectId)) throw new McpOAuthError('Project denied',403);
    const url = this.destination(sub.delivery.url);
    const key = Buffer.from(sub.delivery.secret.slice(6),'base64');
    if (key.length < 24 || key.length > 64 || key.toString('base64') !== sub.delivery.secret.slice(6))
      throw new McpOAuthError('Invalid subscription secret',400);
    const id = digest(this.owner,url.href,sub.name,args.projectId);
    const now = Date.now();
    this.db.prepare('DELETE FROM mcp_oauth_event_subscriptions WHERE expires<=?').run(now);
    const prior = this.db.prepare('SELECT sealed, verified FROM mcp_oauth_event_subscriptions WHERE id=?').get(id);
    const cached = prior && Number(prior.verified) > now - 300000 && this.open(id,prior.sealed as Uint8Array).equals(key);
    if (this.verifying.has(id)) throw new McpOAuthError('Verification pending',429);
    if (!cached) {
      if (this.verifying.size >= 3 || (!prior && Number(this.db.prepare('SELECT count(*) AS n FROM mcp_oauth_event_subscriptions WHERE owner=?').get(this.owner)!.n) + this.verifying.size >= 32))
        throw new McpOAuthError('Subscription limit',429);
      const verification = { cancelled:false };
      this.verifying.set(id,verification);
      try {
        const challenge = randomBytes(32).toString('base64url');
        if (!this.outboundAllowed()) throw new CallbackEndpointError();
        const res = await this.signed(id,url,key,randomUUID(),JSON.stringify({ type:'verification', challenge }));
        const echo = res.status >= 200 && res.status < 300 && JSON.parse(res.body)?.challenge;
        if (typeof echo !== 'string' || Buffer.byteLength(echo) !== challenge.length || !timingSafeEqual(Buffer.from(echo),Buffer.from(challenge)))
          throw Error();
      } catch { throw new CallbackEndpointError(); }
      finally { this.verifying.delete(id); }
      if (verification.cancelled) throw new McpOAuthError('Subscription cancelled',409);
    }
    this.policy.assertProject(p,args.projectId);
    if (!this.authorized(args.projectId)) throw new McpOAuthError('Project denied',403);
    const expires = now + 86400000;
    this.db.prepare('INSERT OR REPLACE INTO mcp_oauth_event_subscriptions VALUES(?,?,?,?,?,?,?,?)')
      .run(id,this.owner,args.projectId,sub.name,url.href,cached ? prior.sealed : this.seal(id,key),cached ? Number(prior.verified) : now,expires);
    channel('office.external-worker.subscription-ready').publish({db:this.db});
    return { id, refreshBefore:new Date(expires).toISOString(), cursor:null, truncated:false };
  }
  async deliver(name: EventName, data: Record<string,string>, eventId: string = randomUUID()) {
    const testScope=this.outbox?.taskScope(this.policy.config.agentId);
    if (name===message && (testScope!==undefined || this.policy.config.taskIds!==undefined)) return false;
    if (name===assigned && ((testScope && !testScope.includes(data.taskId)) || (this.policy.config.taskIds && !this.policy.config.taskIds.includes(data.taskId)))) return false;
    if (!this.authorized(data.projectId)) return;
    if (name === assigned && data.agentId !== this.policy.config.agentId) return;
    if (name === message && data.recipientId !== this.policy.config.agentId) return;
    const rows = this.db.prepare('SELECT id,url,sealed FROM mcp_oauth_event_subscriptions WHERE owner=? AND project=? AND name=? AND expires>?')
      .all(this.owner,data.projectId,name,Date.now());
    const raw = JSON.stringify({ eventId,name,timestamp:new Date().toISOString(),data,cursor:null });
    const entry = { actor:this.policy.config.agentId, projectId:data.projectId, name, eventId, ...data };
    if (!rows.length) this.audit({ ...entry, result:'no_active_subscription' });
    const results = await Promise.all(rows.map(async row => {
      const id = String(row.id);
      const result = await scheduleDelivery(async () => {
        const url = this.destination(String(row.url));
        const key = this.open(id,row.sealed as Uint8Array);
        for (let attempt = 0; attempt < 3; attempt++) {
          const ackScope = this.outbox?.taskScope(this.policy.config.agentId);
          if (name === message && (ackScope || this.policy.config.taskIds)) return 'stale_assignment';
          if (name === assigned && ackScope && !ackScope.includes(data.taskId)) return 'stale_assignment';
          if (!this.authorized(data.projectId) || !this.db.prepare('SELECT 1 FROM mcp_oauth_event_subscriptions WHERE id=? AND sealed=? AND expires>?').get(id,row.sealed,Date.now())) break;
          let taskPrompt: string | null = null;
          if (name === assigned) {
            const taskRow = this.db.prepare(
              "SELECT prompt FROM tasks WHERE id=? AND agent_id=? AND project_id=? AND status IN ('queued','running')"
            ).get(data.taskId,this.policy.config.agentId,data.projectId) as { prompt?: unknown } | undefined;
            if (!taskRow) return 'stale_assignment';
            taskPrompt = String(taskRow.prompt ?? '');
          }
          if (!this.outboundAllowed()) {
            return 'remote_gate_closed';
          }
          if (name === assigned && data.agentId==='nhang' && !hasNhangPromptPrefix(taskPrompt ?? '')) {
            return 'unguarded_prompt';
          }
          const r = await this.signed(id,url,key,eventId,raw);
          this.audit({ ...entry, subscriptionId:id, result:'delivery_attempt', attempt:attempt + 1, httpStatus:r.status });
          if (r.status >= 200 && r.status < 300) return 'delivered_2xx';
          if (r.status === 410) this.db.prepare('DELETE FROM mcp_oauth_event_subscriptions WHERE id=? AND sealed=?').run(id,row.sealed);
          if (attempt === 2 || (r.status !== 408 && r.status !== 429 && r.status < 500)) break;
          await delay(250 * (attempt + 1));
        }
        return 'delivery_failed';
      }).catch(() => 'delivery_failed');
      this.audit({ ...entry, subscriptionId:id, result });
      return result;
    }));
    return rows.length>0 && results.every(result=>result==='delivered_2xx');
  }
}
