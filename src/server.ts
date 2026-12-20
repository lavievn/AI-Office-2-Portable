// Petrichor HTTP + WebSocket Server
// Serves Control Dashboard at "/" and optional 3D Virtual Office at "/3d".
import 'dotenv/config';
import './log.ts';
import { startViewerSync } from './liveViewerSync.ts';
import { protectViewerSecret } from './liveViewer.ts';
import express from 'express';
import type { NextFunction, Request, Response } from 'express';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import { repo, db } from './db.ts';
import { Office, PROVIDERS } from './office.ts';
import { discoverSessions } from './observer.ts';
import { pricing } from './pricing.ts';
import { getUpload, isImage, MAX_UPLOAD, saveUpload } from './attachments.ts';
import { probeAllProviders } from './providers.ts';
import { ALL_TOOLS } from './tools.ts';
import { listMcpTools } from './mcp.ts';
import { Autopilot } from './autopilot.ts';
import { QuotaChecker } from './quotaCheck.ts';
import { OfficeOrchestration } from './orchestration/officeBridge.ts';
import { mountCommunicationHub } from './communicationRoutes.ts';
import { createOfficeBroadcast } from './communicationSocket.ts';
import { HubArtifacts } from './hubArtifacts.ts';
import { createHubRuntime } from './hubRuntime.ts';
import { mountScopedHubMcp } from './hubScopedMcp.ts';
import { McpOAuth, McpOAuthError, loadMcpOAuthConfig } from './mcpOAuth.ts';
import { McpOAuthPolicy, loadOAuthPolicyConfig } from './mcpOAuthPolicy.ts';
import { McpOAuthEvents } from './mcpOAuthEvents.ts';
import { mountExternalWorkerRecovery } from './externalWorkerRecovery.ts';
import { McpOAuthEventsGate, mountMcpOAuthEventsGate } from './mcpOAuthEventsGate.ts';
import { createOAuthIngress } from './mcpOAuthRouter.ts';
import { createOAuthTools } from './mcpOAuthTools.ts';
import { McpBridge } from './mcpBridge.ts';
import { loadApiPools, maskApiKey, syncApiPoolAgents } from './apiPools.ts';
import { fetchAllExternalClaims } from './externalClaims.ts';
import { isSmartRoutingEnabled, preferPoolOverCodex } from './modelRouter.ts';
import type { AcceptanceStatus, McpServerConfig } from './types.ts';
import { buildAutoSynthesis } from './crossDevelopment.ts';
import type { AcceptanceTest, CrossDevelopmentRecord } from './crossDevelopment.ts';
import {
  createCrossDevelopmentRouter,
  CrossDevelopmentOrchestrator,
  parseProtocolTaskSpec,
} from './crossDevelopmentOrchestrator.ts';

const execFileAsync = promisify(execFile);

const PORT = Number(process.env.PORT ?? 4800);
const HOST = process.env.HOST ?? '127.0.0.1';

// ---- Single-instance guard (runs BEFORE the Office touches the DB or the token file).
// A second launcher (e.g. an agent auto-restarting a "down" office) used to construct a full Office —
// resuming/pumping tasks on the shared DB and overwriting data/.office-token — before dying on EADDRINUSE.
const INSTANCE_LOCK = 'data/.office.pid';
async function acquireInstanceLock(): Promise<void> {
  mkdirSync('data', { recursive: true });
  const healthy = await fetch(`http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}/health`, { signal: AbortSignal.timeout(1500) }).then(r => r.ok).catch(() => false);
  if (healthy) {
    console.error(`Petrichor already running on ${HOST}:${PORT} — refusing to start a second instance (exit code 3)`);
    process.exit(3);
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try { writeFileSync(INSTANCE_LOCK, String(process.pid), { flag: 'wx' }); return; }
    catch (e: any) {
      if (e?.code !== 'EEXIST') return; // read-only FS etc. — do not block startup
      let pid = 0; let ageMs = Infinity;
      try { pid = Number(readFileSync(INSTANCE_LOCK, 'utf8').trim()); ageMs = Date.now() - statSync(INSTANCE_LOCK).mtimeMs; } catch { /* raced */ }
      let alive = false;
      try { if (pid && pid !== process.pid) { process.kill(pid, 0); alive = true; } } catch { alive = false; }
      // Alive holder that is still booting (< 3 min) → we are the duplicate. Older lock without a healthy port = stale / PID reuse.
      if (alive && ageMs < 180_000) {
        console.error(`Another Petrichor instance (pid ${pid}) is starting — refusing to start a second instance (exit code 3)`);
        process.exit(3);
      }
      try { unlinkSync(INSTANCE_LOCK); } catch { /* raced */ }
    }
  }
}
await acquireInstanceLock();
process.on('exit', () => {
  try { if (readFileSync(INSTANCE_LOCK, 'utf8').trim() === String(process.pid)) unlinkSync(INSTANCE_LOCK); } catch { /* ignore */ }
});

const TOKEN = process.env.OFFICE_TOKEN || randomBytes(24).toString('hex');
protectViewerSecret(TOKEN);
const ALLOW_TAILSCALE = /^(1|true|yes)$/i.test(process.env.ALLOW_TAILSCALE ?? '');
const DASHBOARD_USER = process.env.DASHBOARD_USER || 'admin';
const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || '';

const EXTRA_HOSTS = (process.env.ALLOWED_HOSTS ?? '')
  .split(',')
  .map(s => s.trim().toLowerCase())
  .filter(Boolean);

const LOCAL_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '[::1]',
  `localhost:${PORT}`,
  `127.0.0.1:${PORT}`,
  `[::1]:${PORT}`,
  ...EXTRA_HOSTS,
]);

function stripPort(hostHeader: string): string {
  const h = hostHeader.trim().toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end >= 0 ? h.slice(0, end + 1) : h;
  }
  const idx = h.lastIndexOf(':');
  return idx >= 0 ? h.slice(0, idx) : h;
}

function isTailscaleHost(hostHeader: string): boolean {
  const name = stripPort(hostHeader);
  if (name.endsWith('.ts.net')) return true;
  const m = /^100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(name);
  if (!m) return false;
  const [, b, c, d] = m.map(Number);
  return b >= 64 && b <= 127 && c <= 255 && d <= 255;
}

function isAllowedHost(hostHeader: string, pathname = ''): boolean {
  const h = hostHeader.trim().toLowerCase();
  if (LOCAL_HOSTS.has(h) || LOCAL_HOSTS.has(stripPort(h))) return true;
  if (ALLOW_TAILSCALE && isTailscaleHost(h)) return true;
  // Allow public tunnel hosts (Tailscale Funnel / Cloudflare Tunnel) strictly on token-gated /mcp endpoints
  const isMcpPath = pathname === '/mcp' || pathname.startsWith('/mcp/') || /^\/[0-9a-f]{32,}\/?$/i.test(pathname);
  if (isMcpPath) {
    const bare = stripPort(h);
    if (bare.endsWith('.ts.net') || bare.endsWith('.trycloudflare.com')) return true;
    const pub = (process.env.MCP_PUBLIC_URL || '').trim();
    if (pub) {
      try { if (new URL(pub).hostname.toLowerCase() === bare) return true; } catch { /* ignore */ }
    }
  }
  return false;
}

function checkBasicAuth(req: Request, res: Response, next: NextFunction) {
  if (!DASHBOARD_PASSWORD) return next();
  const auth = req.headers.authorization ?? '';
  if (auth.startsWith('Basic ')) {
    const decoded = Buffer.from(auth.slice(6), 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    const user = sep >= 0 ? decoded.slice(0, sep) : '';
    const pass = sep >= 0 ? decoded.slice(sep + 1) : '';
    if (user === DASHBOARD_USER && pass === DASHBOARD_PASSWORD) return next();
  }
  res.setHeader('WWW-Authenticate', 'Basic realm="Petrichor"');
  return res.status(401).send('Authentication required');
}

// Seed initial departments, default project, and role-based agents on first run
if (process.env.HUB_AUTH_ENABLED === 'true' && !['127.0.0.1', '::1', 'localhost'].includes(HOST)) throw Error('Secure Hub backend must bind loopback behind an HTTPS proxy');
const office = new Office();
if (existsSync('office.config.json')) {
  const cfg = JSON.parse(readFileSync('office.config.json', 'utf8'));
  if (repo.listDepartments().length === 0) {
    for (const d of cfg.departments ?? []) office.upsertDepartment(d);
  }
  if (repo.listProjects().length === 0 && Array.isArray(cfg.projects)) {
    for (const p of cfg.projects) office.createProject(p);
  }
  // Office() auto-registers the 'neon' peer before this point, so an empty database
  // already holds one agent. Seed whenever no agent other than that auto peer exists.
  const existingAgents = repo.listAgents();
  if (Array.isArray(cfg.agents) && existingAgents.every(a => a.id === 'neon')) {
    const existingIds = new Set(existingAgents.map(a => a.id));
    const seeded = cfg.agents.filter((a: { id?: string }) => !existingIds.has(String(a.id)));
    for (const a of seeded) office.createAgent(a);
    console.log(`Initialized ${seeded.length} role-based agents from office.config.json`);
    // The peer was registered before 'dev' existed; give it the fallback it would normally get.
    const neon = repo.getAgent('neon');
    if (neon && !neon.fallbackAgentId && repo.getAgent('dev')) office.updateAgent('neon', { fallbackAgentId: 'dev' });
  }
}
syncApiPoolAgents(office);
if (preferPoolOverCodex()) {
  const rebalanced = office.rerouteQueuedTasks({ fromAgentIds: ['dev', 'dev-api', 'pm'] });
  if (rebalanced.count > 0) {
    console.log(`🎯 [Quota Rebalance] Re-routed ${rebalanced.count} queued task(s) from Codex to GPT/Claude Pool agents: ${rebalanced.moved.map(m => `${m.taskId.slice(0, 8)}(${m.fromAgentId}->${m.toAgentId})`).join(', ')}`);
  }
}

// Event-driven orchestration (feature flag `orchestration.enabled`; see docs/ORCHESTRATION.md)
const orchestration = new OfficeOrchestration(office);

const app = express();
// Preserve the exact webhook bytes for HMAC. Dispatch only after both access guards.
const parseJson = express.json({ limit: '4mb' });
app.use((req, res, next) => /^\/hooks\/github\/?$/i.test(req.path) ? next() : parseJson(req, res, next));
// Never echo malformed authentication payloads through Express debug pages.
app.use((error: any, req: Request, res: Response, next: NextFunction) => {
  if (/^\/(api\/communication|agent-mcp)(?:\/|$)/i.test(req.path)) {
    return res.status(error.status === 413 ? 413 : 400).json({ error: 'Invalid request body' });
  }
  next(error);
});
const hubRuntime = createHubRuntime(app, db);
const eventsGate = new McpOAuthEventsGate(db, {
  resourceUrl: process.env.MCP_OAUTH_RESOURCE_URL,
  approverPublicKey: process.env.MCP_OAUTH_EVENTS_APPROVER_PUBLIC_KEY,
  secureHubActive: !!hubRuntime.security, secureHubApproved: hubRuntime.oauthOutboundAllowed,
});

// Host guard: localhost by default, plus optional Tailscale (*.ts.net / 100.64.0.0/10) or ALLOWED_HOSTS
const hostGuard = (req: Request, res: Response, next: NextFunction) => {
  if (hubRuntime.allowHost(req) || isAllowedHost(req.headers.host ?? '', req.path)) return next();
  return res.status(403).send('Forbidden Host (set ALLOW_TAILSCALE=1 or ALLOWED_HOSTS in .env for remote access)');
};
app.use(hostGuard);
app.post('/hooks/github', express.raw({ type: '*/*', limit: '2mb' }), orchestration.webhookHandler);

const renderHtml = (file: string) =>
  readFileSync(file, 'utf8')
    .replaceAll('%%OFFICE_TOKEN%%', TOKEN)
    .replaceAll("'__OFFICE_TOKEN__'", `'${TOKEN}'`)
    .replaceAll('"__OFFICE_TOKEN__"', `"${TOKEN}"`);

if (!hubRuntime.security) {
  app.get('/', checkBasicAuth, (_req, res) => res.type('html').send(renderHtml('public/index.html')));
  app.get('/communication', checkBasicAuth, (_req, res) => res.type('html').send(renderHtml('public/communication.html')));
  app.get('/3d', checkBasicAuth, (_req, res) => res.type('html').send(renderHtml('public/3d.html')));
}
app.get('/models/manifest.json', (_req, res, next) => existsSync('public/models/manifest.json') ? next() : res.json({}));
app.use(express.static('public', { index: false }));
app.use('/vendor/three', express.static('node_modules/three'));
app.use('/vendor/fonts', express.static('node_modules/@fontsource'));

app.get('/files/:id/:name', (req, res) => {
  if (req.query.t !== TOKEN) return res.status(401).send('Invalid token');
  const a = getUpload(String(req.params.id));
  if (!a) return res.status(404).send('File not found');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', 'sandbox');
  res.type(isImage(a) ? a.mime : 'application/octet-stream');
  res.setHeader('Content-Disposition', `${isImage(a) ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(a.name)}`);
  res.sendFile(a.path);
});

// Public health check (no secrets)
app.get('/health', (_req, res) => {
  res.json({ ok: true, version: '2.0.0', uptimeSec: Math.round(process.uptime()), viewerSyncActive: process.env.LIVE_VIEWER_SYNC_ENABLED === 'true' });
});

const api = express.Router();
mountMcpOAuthEventsGate(api, eventsGate, req => orchestration.isOwner(req));
mountExternalWorkerRecovery(api,office.externalLeases,req=>orchestration.isOwner(req),id=>office.retireQueuedTask(id));
api.use((req, res, next) => {
  if (hubRuntime.apiBoundary(req, res, next)) return;
  if (req.headers['x-office-token'] !== TOKEN) return res.status(401).json({ error: 'Invalid office token' });
  next();
});

const wrap = (fn: (req: Request, res: Response) => unknown) => async (req: Request, res: Response) => {
  try {
    const r = await fn(req, res);
    if (r !== undefined && !res.headersSent) res.json(r);
  } catch (e: any) {
    const status = typeof e?.statusCode === 'number' && e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 400;
    res.status(status).json({ error: e?.message ?? String(e) });
  }
};
const id = (req: Request) => String(req.params.id);

// State & Providers
api.get('/state', wrap(() => ({
  ...office.snapshot(),
  providers: PROVIDERS,
  tools: ALL_TOOLS,
  mcpServers: repo.listMcpServers(),
  settings: repo.getSettings(),
})));
api.get('/providers', wrap(req => probeAllProviders(req.query.force === '1')));
api.get('/pools', wrap(() => loadApiPools().map(p => ({
  index: p.index,
  agentId: p.agentId,
  name: p.name,
  baseUrl: p.baseUrl,
  provider: p.provider,
  models: p.models,
  keyCount: p.keys.length,
  keys: p.keys.map(maskApiKey),
}))));
api.post('/pools/sync', wrap(() => {
  const synced = syncApiPoolAgents(office);
  return {
    ok: true,
    count: synced.length,
    pools: synced.map(p => ({
      index: p.index,
      agentId: p.agentId,
      name: p.name,
      baseUrl: p.baseUrl,
      provider: p.provider,
      models: p.models,
      keyCount: p.keys.length,
      keys: p.keys.map(maskApiKey),
    })),
  };
}));

api.get('/external-claims', wrap(req => fetchAllExternalClaims(req.query.force === '1')));

// External Peer Co-Lead (Antigravity / Neon) task sharing & handoff API
api.get('/external-worker/inbox', wrap(req => {
  const agentId = typeof req.query.agentId === 'string' && req.query.agentId.trim() ? req.query.agentId.trim() : 'neon';
  const includePeers = req.query.includePeers !== '0';
  return office.getExternalWorkerInbox(agentId, includePeers);
}));
api.post('/external-worker/claim', wrap(req =>
  office.claimExternalWorkerTask(
    req.body?.taskId ? String(req.body.taskId) : undefined,
    req.body?.agentId ? String(req.body.agentId) : 'neon',
    req.body?.workerLabel ? String(req.body.workerLabel) : 'Antigravity (Neon)',
  ),
));
api.post('/external-worker/tasks/:id/progress', wrap(req =>
  office.reportExternalWorkerProgress(
    id(req),
    String(req.body?.message ?? ''),
    Array.isArray(req.body?.outputFiles) ? req.body.outputFiles.map(String) : [],
  ),
));
api.post('/external-worker/tasks/:id/complete', wrap(req =>
  office.completeExternalWorkerTask(id(req), {
    result: String(req.body?.result ?? ''),
    status: req.body?.status === 'failed' ? 'failed' : 'done',
    outputFiles: Array.isArray(req.body?.outputFiles) ? req.body.outputFiles.map(String) : [],
    handoffAgentId: req.body?.handoffAgentId ? String(req.body.handoffAgentId) : null,
    handoffPrompt: req.body?.handoffPrompt ? String(req.body.handoffPrompt) : null,
    handoffTitle: req.body?.handoffTitle ? String(req.body.handoffTitle) : null,
  }),
));

// Projects
api.get('/projects', wrap(() => repo.listProjects()));
api.post('/projects', wrap(req => office.createProject(req.body)));
api.patch('/projects/:id', wrap(req => office.updateProject(id(req), req.body)));
api.delete('/projects/:id', wrap(req => { office.deleteProject(id(req)); return { ok: true }; }));
api.get('/projects/:id/files', wrap(req => {
  const p = repo.getProject(id(req));
  if (!p) throw new Error('Project not found');
  const root = resolve(p.workspacePath);
  mkdirSync(root, { recursive: true });
  const list = readdirSync(root, { withFileTypes: true })
    .filter(e => e.name !== '.git' && e.name !== 'node_modules')
    .slice(0, 100)
    .map(e => {
      const full = resolve(root, e.name);
      const st = statSync(full);
      return { name: e.name, isDir: e.isDirectory(), size: st.size, mtime: st.mtimeMs };
    });
  return { workspacePath: root, files: list };
}));

// Agents
api.get('/agents', wrap(() => office.snapshot().agents));
api.post('/agents', wrap(req => office.createAgent(req.body)));
api.patch('/agents/:id', wrap(req => office.updateAgent(id(req), req.body)));
api.delete('/agents/:id', wrap(req => { office.deleteAgent(id(req)); return { ok: true }; }));
api.get('/agents/:id/events', wrap(req => repo.listEvents(id(req), Number(req.query.limit ?? 200))));
api.get('/agents/:id/tasks', wrap(req => repo.listTasks({ agentId: id(req) }, 100)));
api.post('/agents/:id/tasks', wrap(req => {
  const ids: unknown[] = Array.isArray(req.body.attachments) ? req.body.attachments : [];
  const atts = ids.map(x => getUpload(String(x)));
  if (atts.some(a => !a)) throw new Error('One or more attachments are no longer available');
  const rawFrom = typeof req.body.fromAgentId === 'string' ? req.body.fromAgentId.trim() : '';
  const fromAgentId = rawFrom ? (repo.getAgent(rawFrom)?.id ?? (() => { throw new Error(`Unknown fromAgentId: ${rawFrom}`); })()) : undefined;
  return office.assignTask(id(req), String(req.body.prompt ?? ''), fromAgentId, undefined, atts as any, {
    title: req.body.title,
    projectId: req.body.projectId,
    dependsOn: req.body.dependsOn || null,
    reviewerAgentId: req.body.reviewerAgentId || null,
  });
}));
api.post('/agents/:id/stop', wrap(req => {
  office.stopAgent(id(req));
  return { cancelledQueued: office.cancelQueued(id(req)) };
}));
api.post('/agents/:id/reset', wrap(req => { office.resetSession(id(req)); return { ok: true }; }));
api.post('/agents/:id/clear-cooldown', wrap(req => { office.clearCooldown(id(req)); return { ok: true }; }));

// Tasks
api.get('/tasks', wrap(req => repo.listTasks({
  agentId: req.query.agentId ? String(req.query.agentId) : undefined,
  projectId: req.query.projectId ? String(req.query.projectId) : undefined,
  status: req.query.status ? String(req.query.status) : undefined,
}, Number(req.query.limit ?? 100))));

api.get('/router/preview', wrap(req =>
  office.routeTask(String(req.query.title ?? ''), String(req.query.prompt ?? '')),
));
api.post('/router/preview', wrap(req =>
  office.routeTask(String(req.body?.title ?? ''), String(req.body?.prompt ?? '')),
));

api.post('/tasks', wrap(req => {
  const rawAgent = String(req.body.agentId ?? '').trim();
  const agentId = rawAgent || (isSmartRoutingEnabled() ? 'auto' : '');
  if (!agentId) throw new Error('agentId is required');
  const ids: unknown[] = Array.isArray(req.body.attachments) ? req.body.attachments : [];
  const atts = ids.map(x => getUpload(String(x)));
  if (atts.some(a => !a)) throw new Error('Invalid attachment');
  const rawFrom = typeof req.body.fromAgentId === 'string' ? req.body.fromAgentId.trim() : '';
  const fromAgentId = rawFrom ? (repo.getAgent(rawFrom)?.id ?? (() => { throw new Error(`Unknown fromAgentId: ${rawFrom}`); })()) : undefined;
  return office.assignTask(agentId, String(req.body.prompt ?? ''), fromAgentId, undefined, atts as any, {
    title: req.body.title,
    projectId: req.body.projectId,
    dependsOn: req.body.dependsOn || null,
    reviewerAgentId: req.body.reviewerAgentId || null,
  });
}));

api.get('/tasks/:id', wrap(req => {
  const task = repo.getTask(id(req));
  if (!task) throw new Error('Task not found');
  const events = repo.listTaskEvents(task.id, 300);
  const reviewTask = task.reviewTaskId ? repo.getTask(task.reviewTaskId) : null;
  const reviewEvents = reviewTask ? repo.listTaskEvents(reviewTask.id, 200) : [];
  return { task, events, reviewTask, reviewEvents };
}));

api.post('/tasks/requeue-quota-failed', wrap(req => {
  const maxAgeHours = req.body?.maxAgeHours !== undefined ? Number(req.body.maxAgeHours) : 48;
  const requeued = office.requeueQuotaFailedTasks(maxAgeHours);
  return { ok: true, count: requeued.length, taskIds: requeued.map(t => t.id) };
}));

// Quota Guardian — LLM-independent per-pool quota status, observation, audited override & polling
api.get('/quota-guardian', wrap(() => office.quotaGuardian.getDashboardSnapshot()));
api.post('/quota-guardian/poll', wrap(() => office.quotaGuardian.pollLegitimateSourcesAsync({ manual: true })));
// Manual "Kiểm tra" per pool (office token). Claude probe only with { probe: true, confirm: 'spend-quota' }.
const quotaChecker = new QuotaChecker(office.quotaGuardian);
api.post('/quota-guardian/check/:poolId', wrap(req => quotaChecker.check(String(req.params.poolId), {
  probe: req.body?.probe === true,
  confirm: req.body?.confirm ? String(req.body.confirm) : undefined,
  actor: 'owner-dashboard',
})));
api.post('/quota-guardian/observe', wrap(req => {
  const poolId = String(req.body?.poolId ?? '').trim();
  if (!poolId) throw new Error('poolId is required');
  return office.quotaGuardian.recordObservation({
    poolId,
    source: String(req.body?.source ?? 'manual-api'),
    confidence: req.body?.confidence,
    observedAt: req.body?.observedAt !== undefined ? Number(req.body.observedAt) : undefined,
    windows: Array.isArray(req.body?.windows) ? req.body.windows : undefined,
    holdReason: req.body?.holdReason,
    proactiveHoldUntil: req.body?.proactiveHoldUntil !== undefined ? (req.body.proactiveHoldUntil === null ? null : Number(req.body.proactiveHoldUntil)) : undefined,
    hardLimited: typeof req.body?.hardLimited === 'boolean' ? req.body.hardLimited : undefined,
    resetAt: req.body?.resetAt !== undefined ? (req.body.resetAt === null ? null : Number(req.body.resetAt)) : undefined,
    actor: String(req.body?.actor ?? 'operator'),
    verifiedRecovery: Boolean(req.body?.verifiedRecovery),
  });
}));
api.post('/quota-guardian/override', wrap(req => {
  const poolId = String(req.body?.poolId ?? '').trim();
  if (!poolId) throw new Error('poolId is required');
  return office.quotaGuardian.setManualOverride(
    poolId,
    String(req.body?.actor ?? 'owner'),
    String(req.body?.reason ?? 'Manual override'),
    req.body?.durationMinutes !== undefined ? Number(req.body.durationMinutes) : 30,
  );
}));
api.delete('/quota-guardian/override/:poolId', wrap(req => ({
  ok: office.quotaGuardian.clearManualOverride(String(req.params.poolId ?? ''), String(req.query.actor ?? 'owner')),
})));
api.post('/quota-guardian/config', wrap(req => office.quotaGuardian.updateConfig(req.body ?? {}, String(req.body?.actor ?? 'owner'))));
api.post('/tasks/reroute-queued', wrap(req => office.rerouteQueuedTasks({
  fromAgentIds: Array.isArray(req.body?.fromAgentIds) ? req.body.fromAgentIds.map(String) : undefined,
  targetAgentId: req.body?.targetAgentId ? String(req.body.targetAgentId) : undefined,
  preferredFamily: req.body?.preferredFamily === 'claude' || req.body?.preferredFamily === 'gpt' ? req.body.preferredFamily : null,
})));
api.post('/tasks/:id/pause', wrap(req => office.pauseTask(id(req))));
api.post('/tasks/:id/resume', wrap(req => office.resumeTask(id(req))));
api.post('/tasks/:id/cancel', wrap(req => office.cancelTask(id(req))));
api.post('/tasks/:id/retry', wrap(req => office.retryTask(id(req))));
api.post('/tasks/:id/ack-review', wrap(req => office.acknowledgeTaskReview(id(req))));
api.post('/tasks/:id/accept', wrap(req => {
  const accepted = String(req.body.accepted ?? 'approved') as AcceptanceStatus;
  if (!['pending', 'approved', 'rejected'].includes(accepted)) throw new Error('Invalid acceptance status');
  return office.acceptTask(id(req), accepted, req.body.note);
}));

// Cross-Development Protocol (Token-authenticated reviews, server-derived synthesis, execution Safety Gate & isolated worktrees)
const crossDevelopment = new CrossDevelopmentOrchestrator({
  store: repo,
  extractGithubRepo,
  runner: {
    dispatchCrossTask: async packet => {
      const reviewPrompt = [
        packet.prompt,
        '',
        '--- Cross-Development Dispatch Metadata (READ-ONLY REVIEW) ---',
        `Pipeline ID: ${packet.pipelineId}`,
        `CrossTask Key: ${packet.key}`,
        `Assigned Agent: ${packet.agentId}`,
        `CrossTask Token (private to this work item): ${packet.accessToken}`,
        `Submit via: POST /api/cross-development/${packet.pipelineId}/reviews/${packet.key} with header x-cross-task-token`,
        'Do NOT modify repository files or create branches during CrossTask review.',
      ].join('\n');
      const task = office.assignTask(packet.agentId, reviewPrompt, undefined, undefined, [], {
        title: `[CrossTask ${packet.key}] Pipeline ${packet.pipelineId.slice(0, 8)}`,
        projectId: packet.projectId,
      });
      return { taskId: task.id };
    },
    dispatchFTaskExecution: async packet => {
      return office.assignTask(packet.owner.id, packet.prompt, undefined, undefined, [], {
        title: packet.ftask.title,
        projectId: packet.worktreeProjectId,
      });
    },
    autoSynthesize: record => buildAutoSynthesis(record),
    emitEvent: (agentId, kind, text, data) => {
      office.emitEvent(agentId, kind, text, data);
    },
    onOwnerDecision: async record => {
      await labelCrossDevelopment(record);
    },
    onOwnerApproved: async record => {
      await execFileAsync('gh', ['issue', 'edit', String(record.issueNumber), '-R', record.issueRepo, '--remove-label', 'needs-owner-decision'], { timeout: 15_000 }).catch(() => {});
    },
  },
});
api.use('/cross-development', createCrossDevelopmentRouter(crossDevelopment));

// Permissions & Departments
api.post('/permissions/:id', wrap(req => ({ ok: office.resolvePermission(id(req), !!req.body.allow) })));
api.post('/departments', wrap(req => { office.upsertDepartment(req.body); return { ok: true }; }));

// Uploads
api.post('/uploads', express.raw({ type: () => true, limit: MAX_UPLOAD }), wrap(req => {
  const name = decodeURIComponent(String(req.headers['x-filename'] ?? 'file'));
  const a = saveUpload(name, String(req.headers['x-mime'] ?? ''), req.body as Buffer);
  return { id: a.id, name: a.name, mime: a.mime, size: a.size };
}));

// MCP Servers
api.get('/mcp', wrap(() => repo.listMcpServers()));
api.post('/mcp', wrap(req => {
  const s: McpServerConfig = {
    id: req.body.id || randomUUID(),
    name: String(req.body.name ?? '').trim(),
    transport: req.body.transport === 'http' ? 'http' : 'stdio',
    command: req.body.command ? String(req.body.command).trim() : null,
    args: Array.isArray(req.body.args)
      ? req.body.args.map(String)
      : typeof req.body.args === 'string' && req.body.args.trim()
        ? req.body.args.trim().split(/\s+/)
        : [],
    url: req.body.url ? String(req.body.url).trim() : null,
    enabled: req.body.enabled !== false,
    createdAt: Date.now(),
  };
  if (!s.name) throw new Error('MCP server name is required');
  repo.upsertMcpServer(s);
  return s;
}));
api.delete('/mcp/:id', wrap(req => { repo.deleteMcpServer(id(req)); return { ok: true }; }));
api.post('/mcp/:id/test', wrap(async req => {
  const list = await listMcpTools(id(req));
  return { ok: true, servers: list };
}));

// Settings (non-secret runtime config)
api.get('/settings', wrap(() => repo.getSettings()));
api.patch('/settings', wrap(req => {
  const allowed = ['localLlmUrl', 'ollamaUrl', 'defaultWorkspace', 'defaultModel'];
  for (const k of allowed) {
    if (req.body[k] !== undefined) repo.setSetting(k, String(req.body[k]).trim());
  }
  return repo.getSettings();
}));

function extractGithubRepo(raw?: string | null): string | null {
  if (!raw) return null;
  const s = raw.trim().replace(/\.git$/i, '');
  const urlMatch = /github\.com[:/]([^/\s]+\/[^/\s#?]+)/i.exec(s);
  if (urlMatch) return urlMatch[1];
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s)) return s;
  return null;
}

// GitHub Issues & PR Handoffs bridge (official gh CLI — safe coordination channel with Antigravity Neon)
api.get('/github/issues', wrap(async req => {
  const args = ['issue', 'list', '--limit', '20', '--json', 'number,title,state,url,updatedAt,author,labels'];
  const ghRepo = extractGithubRepo(req.query.repo ? String(req.query.repo) : null);
  if (ghRepo) args.push('-R', ghRepo);
  const { stdout } = await execFileAsync('gh', args, { timeout: 15_000 });
  return JSON.parse(stdout || '[]');
}));

const HANDOFFS_CACHE_TTL_MS = 20_000;
const handoffsCache = new Map<string, { at: number; data: any }>();
const handoffsInFlight = new Map<string, Promise<any>>();

api.get('/github/handoffs', wrap(async req => {
  const projects = repo.listProjects();
  const availableRepos = projects
    .map(p => ({ projectId: p.id, projectName: p.name, repo: extractGithubRepo(p.repoUrl) }))
    .filter((x): x is { projectId: string; projectName: string; repo: string } => Boolean(x.repo));

  const targetRepo = extractGithubRepo(req.query.repo ? String(req.query.repo) : null)
    ?? availableRepos[0]?.repo
    ?? null;

  if (!targetRepo) {
    return { repo: null, availableRepos, needsNeon: [], neonReviewed: [], openCount: 0, note: 'Add a GitHub Repo URL to a Project to enable Neon handoff sync.' };
  }

  const force = req.query.force === '1';
  const cached = handoffsCache.get(targetRepo);
  if (!force && cached && (Date.now() - cached.at) < HANDOFFS_CACHE_TTL_MS) {
    return { ...cached.data, availableRepos };
  }
  const pending = handoffsInFlight.get(targetRepo);
  if (!force && pending) {
    const res = await pending;
    return { ...res, availableRepos };
  }

  const fetchPromise = (async () => {
    const [issuesOut, prsOut] = await Promise.all([
      execFileAsync('gh', ['issue', 'list', '-R', targetRepo, '--state', 'open', '--limit', '30', '--json', 'number,title,url,updatedAt,labels'], { timeout: 15_000 })
        .then(r => JSON.parse(r.stdout || '[]'))
        .catch(() => []),
      execFileAsync('gh', ['pr', 'list', '-R', targetRepo, '--state', 'open', '--limit', '30', '--json', 'number,title,url,updatedAt,labels,isDraft,headRefName'], { timeout: 15_000 })
        .then(r => JSON.parse(r.stdout || '[]'))
        .catch(() => []),
    ]);

    const normalize = (item: any, kind: 'issue' | 'pr') => ({
      kind,
      number: item.number,
      title: item.title,
      url: item.url,
      updatedAt: item.updatedAt,
      isDraft: Boolean(item.isDraft),
      branch: item.headRefName || null,
      labels: Array.isArray(item.labels) ? item.labels.map((l: any) => String(l.name ?? l)) : [],
    });

    const all = [
      ...issuesOut.map((i: any) => normalize(i, 'issue')),
      ...prsOut.map((p: any) => normalize(p, 'pr')),
    ].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));

    const hasLabel = (it: any, name: string) => it.labels.some((l: string) => l.toLowerCase() === name);
    const data = {
      repo: targetRepo,
      availableRepos,
      readyForOffice: all.filter(it => it.kind === 'issue' && hasLabel(it, 'ready-for-office')),
      inOffice: all.filter(it => it.kind === 'issue' && hasLabel(it, 'in-office')),
      needsNeon: all.filter(it => hasLabel(it, 'needs-neon')),
      neonReviewed: all.filter(it => hasLabel(it, 'neon-reviewed')),
      recentOpen: all.slice(0, 10),
      openCount: all.length,
    };
    handoffsCache.set(targetRepo, { at: Date.now(), data });
    return data;
  })().finally(() => {
    handoffsInFlight.delete(targetRepo);
  });

  handoffsInFlight.set(targetRepo, fetchPromise);
  return fetchPromise;
}));

interface DispatchMeta {
  agentId?: string;
  reviewerAgentId?: string | null;
  project?: string;
  projectId?: string;
  title?: string;
  dependsOn?: string | null;
  pipeline?: string;
  complexity?: string;
  fileScope?: string[];
  allowedFiles?: string[];
  acceptanceTests?: AcceptanceTest[];
  ownerAgentId?: string;
}

function parseDispatchBlock(body: string): { meta: DispatchMeta; prompt: string } {
  const m = body.match(/<!--\s*petrichor-dispatch\s*([\s\S]*?)-->/i);
  if (!m) return { meta: {}, prompt: body.trim() };
  let meta: DispatchMeta = {};
  try { meta = JSON.parse(m[1].trim()); } catch { meta = {}; }
  const cleaned = body.replace(m[0], '').trim();
  return { meta, prompt: cleaned || body.trim() };
}

function resolveDispatchAgent(hint?: string | null, fallbackDefault = 'dev'): string {
  const agents = repo.listAgents().filter(a => a.provider !== 'observer');
  if (!agents.length) throw new Error('No executable agents configured in Petrichor');
  const q = (hint ?? '').trim().toLowerCase();
  if (q) {
    const byId = agents.find(a => a.id.toLowerCase() === q);
    if (byId) return byId.id;
    const byName = agents.find(a => a.name.toLowerCase() === q || a.name.toLowerCase().includes(q));
    if (byName) return byName.id;
    // Smart alias for API coder (matches custom-baseUrl codex or openai-agent/anthropic-agent/gemini non-plan coder)
    if (q === 'dev-api' || q === 'api' || q.includes('api developer')) {
      const apiCoder = agents.find(a =>
        ((a.provider === 'codex' && Boolean(a.baseUrl)) || ['openai-agent', 'anthropic-agent', 'gemini'].includes(a.provider))
        && a.permissionMode !== 'plan'
        && !/review/i.test(a.id + ' ' + a.role),
      );
      if (apiCoder) return apiCoder.id;
    }
    if (q.includes('review')) {
      const rev = agents.find(a => /review/i.test(a.id + ' ' + a.name + ' ' + a.role));
      if (rev) return rev.id;
    }
    if (q.includes('creative') || q.includes('writer') || q.includes('lore')) {
      const cr = agents.find(a => /creative/i.test(a.id + ' ' + a.name + ' ' + a.role));
      if (cr) return cr.id;
    }
    if (q.includes('research')) {
      const rs = agents.find(a => /research/i.test(a.id + ' ' + a.name + ' ' + a.role));
      if (rs) return rs.id;
    }
  }
  const def = agents.find(a => a.id === fallbackDefault) ?? agents[0];
  return def.id;
}

function normalizeProjectKey(value?: string | null): string {
  return (value ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function resolveDispatchProject(repoSlug: string, hint?: string | null): string | null {
  const projects = repo.listProjects();
  if (hint && hint.trim()) {
    const q = hint.trim().toLowerCase();
    const qNorm = normalizeProjectKey(hint);
    const byExact = projects.find(p =>
      p.id.toLowerCase() === q
      || p.name.toLowerCase() === q
      || extractGithubRepo(p.repoUrl)?.toLowerCase() === q,
    );
    if (byExact) return byExact.id;

    const byRepoName = projects.find(p => {
      const slug = extractGithubRepo(p.repoUrl)?.toLowerCase() ?? '';
      const repoName = slug.split('/')[1] ?? '';
      return repoName === q || normalizeProjectKey(repoName) === qNorm;
    });
    if (byRepoName) return byRepoName.id;

    const byNormalized = projects.find(p => {
      const wsBase = p.workspacePath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
      return normalizeProjectKey(p.id) === qNorm
        || normalizeProjectKey(p.name) === qNorm
        || normalizeProjectKey(wsBase) === qNorm
        || (qNorm.length >= 4 && normalizeProjectKey(p.name).includes(qNorm));
    });
    if (byNormalized) return byNormalized.id;
  }
  const byRepo = projects.find(p => extractGithubRepo(p.repoUrl)?.toLowerCase() === repoSlug.toLowerCase());
  return byRepo?.id ?? projects[0]?.id ?? null;
}

function resolveProtocolAgents() {
  const agents = repo.listAgents().filter(agent => agent.provider !== 'observer');
  const neon = agents.find(agent => /neon|antigravity/i.test(`${agent.id} ${agent.name}`));
  const codex = agents.find(agent => agent.id !== neon?.id && agent.provider === 'codex' && agent.permissionMode !== 'plan');
  if (!neon || !codex) throw new Error('Cross-Development requires configured Neon and Codex agents');
  return { neon, codex };
}

async function githubBaseCommitSha(targetRepo: string): Promise<string> {
  const branch = (await execFileAsync('gh', ['api', `repos/${targetRepo}`, '--jq', '.default_branch'], { timeout: 15_000 })).stdout.trim();
  if (!branch) throw new Error(`Could not resolve default branch for ${targetRepo}`);
  const sha = (await execFileAsync('gh', ['api', `repos/${targetRepo}/commits`, '-f', `sha=${branch}`, '--jq', '.[0].sha'], { timeout: 15_000 })).stdout.trim();
  if (!/^[0-9a-f]{40}$/i.test(sha)) throw new Error(`Could not resolve base commit SHA for ${targetRepo}`);
  return sha;
}

async function labelCrossDevelopment(record: CrossDevelopmentRecord) {
  if (record.outcome !== 'OWNER DECISION') return;
  await execFileAsync('gh', ['label', 'create', 'needs-owner-decision', '-R', record.issueRepo, '--color', 'D93F0B', '--force'], { timeout: 10_000 }).catch(() => {});
  await execFileAsync('gh', ['issue', 'edit', String(record.issueNumber), '-R', record.issueRepo, '--add-label', 'needs-owner-decision'], { timeout: 15_000 }).catch(() => {});
}

async function dispatchGithubIssue(targetRepo: string, issueNumber: number, overrides?: { agentId?: string; reviewerAgentId?: string | null; projectId?: string }) {
  const { stdout } = await execFileAsync(
    'gh',
    ['issue', 'view', String(issueNumber), '-R', targetRepo, '--json', 'number,title,body,url,state,labels'],
    { timeout: 15_000 },
  );
  const issue = JSON.parse(stdout || '{}');
  if (!issue?.number) throw new Error(`GitHub Issue #${issueNumber} not found in ${targetRepo}`);
  if (String(issue.state || '').toUpperCase() !== 'OPEN') {
    throw new Error(`GitHub Issue #${issueNumber} is already ${issue.state}`);
  }

  const { meta, prompt } = parseDispatchBlock(String(issue.body ?? ''));
  const title = (meta.title || issue.title || `Issue #${issueNumber}`).trim();
  const requestedAgent = (overrides?.agentId ?? meta.agentId ?? '').trim();
  const useSmartRoute = isSmartRoutingEnabled() && (!requestedAgent || /^(auto|smart)$/i.test(requestedAgent));
  const agentId = useSmartRoute
    ? office.routeTask(title, prompt).agentId
    : resolveDispatchAgent(requestedAgent, 'dev');
  const rawRev = overrides?.reviewerAgentId !== undefined ? overrides.reviewerAgentId : meta.reviewerAgentId;
  const reviewerAgentId = rawRev ? resolveDispatchAgent(rawRev, '') : null;
  const projectId = overrides?.projectId ?? resolveDispatchProject(targetRepo, meta.projectId ?? meta.project);
  const fullPrompt = `${prompt}\n\n[Source GitHub Dispatch Issue: #${issue.number} — ${issue.url}]`;

  const labels = Array.isArray(issue.labels) ? issue.labels.map((label: any) => String(label?.name ?? '').toLowerCase()) : [];
  const isPreTask = labels.includes('pipeline:pretask') || String(meta.pipeline ?? '').toLowerCase() === 'pretask';
  if (isPreTask) {
    const { neon, codex } = resolveProtocolAgents();
    const scope = meta.allowedFiles ?? meta.fileScope;
    const allowedFiles = Array.isArray(scope) ? scope.map(String) : [];
    const resolvedProject = projectId ? repo.getProject(projectId) : undefined;
    const targetCodeRepo = extractGithubRepo(resolvedProject?.repoUrl) ?? targetRepo;
    const baseCommitSha = await githubBaseCommitSha(targetCodeRepo);
    const inputSpec = parseProtocolTaskSpec({
      title,
      allowedFiles,
      acceptanceTests: meta.acceptanceTests,
      ownerAgentId: meta.ownerAgentId ?? codex.id,
    }, codex.id);
    const started = await crossDevelopment.startPreTask({
      id: randomUUID(),
      issueRepo: targetRepo,
      issueNumber: Number(issue.number),
      issueUrl: String(issue.url),
      title,
      prompt: fullPrompt,
      projectId,
      baseCommitSha,
      labels,
      complexity: typeof meta.complexity === 'string' ? meta.complexity : undefined,
      files: allowedFiles,
      fastTrackTask: inputSpec,
      neonAgentId: neon.id,
      codexAgentId: codex.id,
    });
    if (!started.created) {
      return { ok: true, repo: targetRepo, issueNumber: issue.number, issueUrl: issue.url, pipeline: started.pipeline };
    }
    const protocol = started.pipeline;
    await execFileAsync('gh', ['label', 'create', 'in-office', '-R', targetRepo, '--color', 'FBCA04', '--force'], { timeout: 10_000 }).catch(() => {});
    await execFileAsync('gh', ['issue', 'edit', String(issueNumber), '-R', targetRepo, '--remove-label', 'ready-for-office', '--add-label', 'in-office'], { timeout: 15_000 }).catch(() => {});
    const next = protocol.status === 'needs-specification'
      ? 'Fast-Track FTask needs complete file scope and passing test commands before it can execute.'
      : protocol.mode === 'fast-track'
        ? `Fast-Track FTask ${protocol.finalTasks[0]?.id} auto-dispatched for execution (${started.executions[0]?.branch ?? 'worktree'}).`
        : 'Independent CrossTasks N1 and C1 dispatched. Their reviews remain isolated until both submit.';
    await execFileAsync('gh', ['issue', 'comment', String(issueNumber), '-R', targetRepo,
      '--body', `Cross-Development ${protocol.mode} initialized (Pipeline \`${protocol.id}\`, base \`${protocol.baseCommitSha}\`). ${next}`], { timeout: 15_000 }).catch(() => {});
    return { ok: true, repo: targetRepo, issueNumber: issue.number, issueUrl: issue.url, pipeline: protocol };
  }

  const task = office.assignTask(agentId, fullPrompt, undefined, undefined, [], {
    title,
    projectId,
    dependsOn: meta.dependsOn || null,
    reviewerAgentId: reviewerAgentId && reviewerAgentId !== agentId ? reviewerAgentId : null,
  });

  // Transition GitHub labels ready-for-office -> in-office and comment (best-effort)
  await execFileAsync('gh', ['label', 'create', 'in-office', '-R', targetRepo, '--color', 'FBCA04', '--force'], { timeout: 10_000 }).catch(() => {});
  await execFileAsync(
    'gh',
    ['issue', 'edit', String(issueNumber), '-R', targetRepo, '--remove-label', 'ready-for-office', '--add-label', 'in-office'],
    { timeout: 15_000 },
  ).catch(() => {});
  await execFileAsync(
    'gh',
    ['issue', 'comment', String(issueNumber), '-R', targetRepo, '--body', `Dispatched to **Petrichor** (Task \`${task.id.slice(0, 8)}\` · Agent: \`${agentId}\`${task.reviewerAgentId ? ` · Reviewer: \`${task.reviewerAgentId}\`` : ''}).`],
    { timeout: 15_000 },
  ).catch(() => {});

  return { ok: true, repo: targetRepo, issueNumber: issue.number, issueUrl: issue.url, task };
}

api.post('/github/dispatch-issue', wrap(async req => {
  const projects = repo.listProjects();
  const targetRepo = extractGithubRepo(req.body?.repo)
    ?? projects.map(p => extractGithubRepo(p.repoUrl)).find(Boolean)
    ?? null;
  if (!targetRepo) throw new Error('No GitHub repo configured on any Project.');
  const num = Number(req.body?.number);
  if (!Number.isInteger(num) || num <= 0) throw new Error('Valid GitHub issue number is required.');
  return dispatchGithubIssue(targetRepo, num, {
    agentId: req.body?.agentId || undefined,
    reviewerAgentId: req.body?.reviewerAgentId,
    projectId: req.body?.projectId || undefined,
  });
}));

api.post('/github/dispatch-all', wrap(async req => {
  const projects = repo.listProjects();
  const targetRepo = extractGithubRepo(req.body?.repo)
    ?? projects.map(p => extractGithubRepo(p.repoUrl)).find(Boolean)
    ?? null;
  if (!targetRepo) throw new Error('No GitHub repo configured on any Project.');

  const { stdout } = await execFileAsync(
    'gh',
    ['issue', 'list', '-R', targetRepo, '--state', 'open', '--label', 'ready-for-office', '--limit', '20', '--json', 'number,title'],
    { timeout: 15_000 },
  );
  const issues: Array<{ number: number; title: string }> = JSON.parse(stdout || '[]');
  // Dispatch in ascending issue number order so earlier tasks queue first
  issues.sort((a, b) => a.number - b.number);
  const dispatched: any[] = [];
  const errors: Array<{ number: number; error: string }> = [];
  for (const iss of issues) {
    try {
      dispatched.push(await dispatchGithubIssue(targetRepo, iss.number));
    } catch (e: any) {
      errors.push({ number: iss.number, error: e?.message ?? String(e) });
    }
  }
  return { ok: true, repo: targetRepo, count: dispatched.length, dispatched, errors };
}));

const autopilot = new Autopilot(office, {
  dispatchIssue: (targetRepo, num) => dispatchGithubIssue(targetRepo, num),
  extractGithubRepo,
});

const mcpBridge = new McpBridge(office, autopilot, PORT);
app.use((req, _res, next) => {
  if (req.url.startsWith('/mcp//')) {
    req.url = req.url.replace(/^\/mcp\/+/, '/mcp/');
  } else if (mcpBridge.matchesPathToken(req.path)) {
    req.url = `/mcp${req.url}`;
  }
  next();
});
app.use('/mcp', mcpBridge.router());

orchestration.mountRoutes(api, wrap);

api.get('/autopilot', wrap(() => autopilot.getStatus()));
api.post('/autopilot', wrap(req => autopilot.updateConfig(req.body ?? {})));
api.post('/autopilot/poll', wrap(async () => autopilot.pollReadyIssues()));

api.get('/mcp-bridge', wrap(() => mcpBridge.getInfo()));
api.post('/mcp-bridge', wrap(req => mcpBridge.updateSettings(req.body ?? {})));

api.post('/tasks/:id/escalate-neon', wrap(async req => {
  const task = repo.getTask(id(req));
  if (!task) throw new Error('Task not found');
  const project = task.projectId ? repo.getProject(task.projectId) : undefined;
  const targetRepo = extractGithubRepo(req.body?.repo || project?.repoUrl);
  if (!targetRepo) throw new Error('This task project has no GitHub Repo URL configured. Add a GitHub Repo URL in Projects first.');

  const reviewTask = task.reviewTaskId ? repo.getTask(task.reviewTaskId) : undefined;
  const issueTitle = `[needs-neon] ${task.title || task.prompt.slice(0, 60)}`;
  const bodyLines = [
    `## Petrichor -> Antigravity (Neon) Handoff`,
    `- **Task ID:** \`${task.id}\``,
    `- **Project:** ${project?.name ?? task.projectId ?? 'default'}`,
    `- **Executed By:** \`${task.agentId}\` (status: \`${task.status}\`)`,
    task.outputFiles?.length ? `- **Output Files:** ${task.outputFiles.map(f => `\`${f}\``).join(', ')}` : '',
    '',
    '### Original Prompt',
    task.prompt,
    '',
    task.error ? `### Error\n\`\`\`\n${task.error}\n\`\`\`\n` : '',
    task.result ? `### Agent Output\n${task.result.slice(0, 3000)}\n` : '',
    reviewTask?.result ? `### Code Reviewer Output (\`${reviewTask.agentId}\`)\n${reviewTask.result.slice(0, 1500)}\n` : '',
    req.body?.note ? `### Additional Note\n${String(req.body.note)}\n` : '',
    '---',
    '_Created from Petrichor. When Antigravity (Neon) finishes reviewing, remove `needs-neon` and add `neon-reviewed`._',
  ].filter(Boolean).join('\n');

  // Ensure label exists (best-effort)
  await execFileAsync('gh', ['label', 'create', 'needs-neon', '-R', targetRepo, '--color', 'D93F0B', '--force'], { timeout: 10_000 }).catch(() => {});
  const { stdout } = await execFileAsync(
    'gh',
    ['issue', 'create', '-R', targetRepo, '--title', issueTitle, '--body', bodyLines, '--label', 'needs-neon'],
    { timeout: 20_000 },
  );
  const url = stdout.trim();
  office.emitEvent(task.agentId, 'task', `Escalated task ${task.id.slice(0, 8)} to Antigravity Neon: ${url}`, { url, repo: targetRepo }, task.id);
  return { ok: true, repo: targetRepo, url };
}));

api.get('/discover', wrap(() => discoverSessions(40)));

// Token & Cost Usage
api.get('/usage', wrap(req => {
  const range = String(req.query.range ?? 'today');
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const since = range === 'all' ? 0 : range === '30d' ? start.getTime() - 29 * 864e5 : range === '7d' ? start.getTime() - 6 * 864e5 : start.getTime();
  const rows = repo.usageSummary(since);
  const agents: Record<string, any> = {};
  for (const r of rows) {
    const a = agents[r.agentId] ??= { agentId: r.agentId, provider: r.provider, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, unpriced: 0, reported: 0, tasks: 0, models: [] };
    for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'costUsd', 'unpriced', 'reported', 'tasks'] as const) a[k] += r[k] ?? 0;
    a.models.push(r);
  }
  const list = Object.values(agents).sort((x: any, y: any) => y.costUsd - x.costUsd || (y.input + y.output) - (x.input + x.output));
  const total = list.reduce(
    (t: any, a: any) => {
      for (const k of ['input', 'output', 'cacheRead', 'cacheWrite', 'costUsd', 'unpriced', 'tasks']) t[k] += a[k];
      return t;
    },
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, unpriced: 0, tasks: 0 },
  );
  return { range, since, agents: list, total, byDay: repo.usageByDay(since), usdToVnd: pricing().usdToVnd ?? null };
}));

const hubArtifacts = new HubArtifacts(db, resolve('data/artifacts'));
mountCommunicationHub(api, { db, office, orchestration, wrap, artifacts: hubArtifacts,
  actor: hubRuntime.security ? (req, write, permission) => hubRuntime.security!.actor(req, write, permission) : undefined,
  stepUp: hubRuntime.security ? req => { hubRuntime.security!.requireOwnerStepUp(req); } : undefined,
});
if (hubRuntime.security) mountScopedHubMcp(app, hubRuntime.security, db, office);
app.use('/api', api);

// WebSocket server
const server = createServer(app);
const wss = new WebSocketServer({ noServer: true });
const hubSubscribers = new WeakSet<WebSocket>();
server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', 'http://x');
  const scopedHub = hubRuntime.socketAllowed(req, url);
  if (url.pathname !== '/ws' || scopedHub === false || (scopedHub !== true && url.searchParams.get('token') !== TOKEN) || !(hubRuntime.allowHost(req as Request) || isAllowedHost(req.headers.host ?? ''))) {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, ws => {
    if (url.searchParams.get('channel') === 'communication') hubSubscribers.add(ws);
    wss.emit('connection', ws, req);
  });
});

const broadcast = createOfficeBroadcast(wss, hubSubscribers);

office.on('event', ev => broadcast('event', ev));
office.on('status', s => broadcast('status', s));
office.on('permission', p => broadcast('permission', p));
office.on('permission-resolved', p => broadcast('permission-resolved', p));
office.on('usage', u => broadcast('usage', u));
let changedTimer: NodeJS.Timeout | undefined;
office.on('changed', () => {
  clearTimeout(changedTimer);
  changedTimer = setTimeout(() => broadcast('changed', null), 100);
});

server.on('error', (e: NodeJS.ErrnoException) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`\nPort ${PORT} is already in use -> http://localhost:${PORT} (exit code 3)`);
    process.exit(3);
  }
  console.error('[server]', e);
  process.exit(1);
});

startViewerSync(async () => {
  const snapshot = office.snapshot();
  const usage = await fetch(`http://127.0.0.1:${PORT}/api/usage?range=today`, {headers:{'x-office-token':TOKEN}}).then(r => { if (!r.ok) throw Error('Usage unavailable'); return r.json(); });
  return {...snapshot, usage, agentMessages: Object.fromEntries(snapshot.agents.map(a => [a.id, repo.listEvents(a.id,10)]))};
});
void crossDevelopment.recoverPendingPipelines().catch(err => {
  console.warn('[cross-development] startup recovery warning:', err?.message ?? String(err));
});

const oauth = new McpOAuth(loadMcpOAuthConfig());
if (oauth.enabled) {
  const policy = new McpOAuthPolicy(loadOAuthPolicyConfig());
  const port = Number(process.env.MCP_OAUTH_PORT ?? 4819);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === PORT) throw Error('Invalid OAuth ingress port');
  const tools = createOAuthTools(db, policy, hubArtifacts, (prompt,candidateIds) =>
    office.routeTask('', prompt, { candidateIds }).agentId, taskId => office.retireQueuedTask(taskId), office.externalLeases,
    (projectId, agentId, actor, title, prompt, dispatchKey) => {
      try {
        return office.assignTask(agentId, prompt, actor, undefined, [], { projectId, title, dispatchKey });
      } catch (error) {
        if (error instanceof Error && error.message === 'Dispatch key reused for a different request') {
          throw new McpOAuthError('Idempotency conflict', 409);
        }
        throw error;
      }
    });
  const events = process.env.MCP_OAUTH_EVENTS_ENABLED === 'true'
    ? new McpOAuthEvents(db,policy,oauth.config,process.env,event => console.info('[mcp-oauth-audit]',JSON.stringify(event)), () => eventsGate.isApproved(), undefined, office.externalLeases) : undefined;
  const ingress = createOAuthIngress({
    events,
    oauth, policy, tools,
    agentExists: id => !!repo.getAgent(id),
    readOnly: () => mcpBridge.bridgeReadOnly || process.env.MCP_READ_ONLY === 'true',
    remoteAllowed: hubRuntime.oauthRemoteAllowed,
    legacyBearer: header => mcpBridge.matchesLegacyAuthorization(header),
    legacyPathToken: path => mcpBridge.matchesPathToken(path),
    publicLegacySse: process.env.MCP_OAUTH_PUBLIC_LEGACY_SSE === 'true',
    publicLegacyAllowed: !hubRuntime.security,
    legacy: mcpBridge.router({ ingressCors: true }),
    origins: (process.env.MCP_OAUTH_ALLOWED_ORIGINS ?? '').split(',').map(v => v.trim()).filter(Boolean),
  });
  const listener = createServer(ingress);
  listener.on('error', () => console.error('[mcp-oauth] Ingress unavailable; verify loopback port'));
  listener.once('listening', () => {
    const stopEvents = events?.watch();
    if (stopEvents) listener.once('close', stopEvents);
  });
  listener.listen(port, '127.0.0.1');
  server.once('close', () => listener.close());
}

server.listen(PORT, HOST, () => {
  // Token file is written only by the instance that actually owns the port.
  try {
    mkdirSync('data', { recursive: true });
    writeFileSync('data/.office-token', TOKEN, { mode: 0o600 });
  } catch { /* ignore if read-only */ }
  console.log(`\n🏢 Petrichor Control Dashboard: http://localhost:${PORT}`);
  console.log(`   3D Virtual Office (optional):   http://localhost:${PORT}/3d`);
  console.log(`   Health endpoint:                http://localhost:${PORT}/health`);
  const mcp = mcpBridge.getInfo();
  if (mcp.enabled) {
    console.log(`   Remote MCP Bridge:              ENABLED (${mcp.toolsCount} tools · token saved in data/.mcp-token)`);
    console.log(`   Expose /mcp via Tailscale:      run enable-mcp-funnel.bat (keeps Dashboard private, exposes /mcp only)`);
  }
});

process.on('SIGINT', () => { console.log('\nShutting down Petrichor...'); process.exit(0); });
process.on('SIGTERM', () => { console.log('\nShutting down Petrichor...'); process.exit(0); });
