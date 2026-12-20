import { randomUUID } from 'node:crypto';
import express, { type ErrorRequestHandler, type Request, type RequestHandler } from 'express';
import { McpOAuth, McpOAuthError, type McpOAuthPrincipal } from './mcpOAuth.ts';
import { McpOAuthPolicy, OAUTH_TOOL_RULES } from './mcpOAuthPolicy.ts';
import { CallbackEndpointError, type McpOAuthEvents } from './mcpOAuthEvents.ts';
import type { createOAuthTools } from './mcpOAuthTools.ts';

const protocols = ['2025-11-25', '2025-06-18', '2025-03-26', '2026-07-28'];
const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

interface Options {
  oauth: McpOAuth;
  policy: McpOAuthPolicy;
  tools: ReturnType<typeof createOAuthTools>;
  agentExists: (id: string) => boolean;
  readOnly: () => boolean;
  remoteAllowed: (req: Request) => boolean;
  legacyBearer: (header: string) => boolean;
  legacyPathToken: (path: string) => boolean;
  publicLegacyAllowed: boolean;
  events?: McpOAuthEvents;
  publicLegacySse?: boolean;
  admission?: { perMinute: number; concurrent: number };
  legacy: RequestHandler;
  origins: readonly string[];
  audit?: (event: Record<string, unknown>) => void;
}

// One loopback listener, in the existing Office process. No dashboard, static file or upgrade handler.
export function createOAuthIngress(opts: Options) {
  const app = express();
  app.disable('x-powered-by');
  const { oauth } = opts;
  if (!oauth.enabled) {
    app.use((_req, res) => res.sendStatus(404));
    return app;
  }
  const resource = new URL(oauth.config.resourceUrl);
  if (resource.pathname !== '/mcp/') throw Error('Expected canonical /mcp/ resource');
  const metadata = new URL(oauth.metadataUrl).pathname;
  const legacy = express.Router();
  legacy.use(express.json({ limit: '4mb' }), opts.legacy);
  legacy.use((_req,res) => res.sendStatus(404));
  const audit = opts.audit ?? (event => console.info('[mcp-oauth-audit]', JSON.stringify(event)));
  // One configured subject/client pair shares this per-process budget across all access tokens.
  const admission = opts.admission ?? { perMinute: 300, concurrent: 12 };
  let checks = 0;
  let admitted = 0;
  let denials = 0;
  function auditDenial(event: Record<string, unknown>) {
    if (++denials <= 12) audit(event);
  }
  let minute = -1;
  let calls = 0;
  let writes = 0;
  app.use((req,res,next) => {
    res.locals.requestId = randomUUID();
    res.set('X-Request-Id',res.locals.requestId);
    res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    if (!req.url.startsWith('/') || req.url.startsWith('//') || req.headers.host?.toLowerCase() !== resource.host || !opts.remoteAllowed(req)) return res.sendStatus(403);
    const now = Math.floor(Date.now() / 60000);
    if (minute !== now) {
      minute = now;
      admitted = denials = calls = writes = 0;
    }
    if (++admitted > admission.perMinute || checks >= admission.concurrent) {
      auditDenial({ actor: 'unauthenticated', result: 'rate_limited' });
      return res.set('Retry-After', '60').sendStatus(429);
    }
    res.vary('Origin');
    const origin = req.headers.origin;
    if (origin !== undefined) {
      if (origin === '*' || !opts.origins.includes(origin)) return res.sendStatus(403);
      res.set('Access-Control-Allow-Origin', origin);
      res.set('Access-Control-Expose-Headers', 'Mcp-Session-Id, WWW-Authenticate');
    }
    if (req.path === metadata || req.path === metadata.replace(/\/$/, '')) {
      if (req.method !== 'GET' || req.url.includes('?')) return res.sendStatus(404);
      return res.json(oauth.getResourceMetadata());
    }
    const header = req.headers.authorization;
    const authCount = req.rawHeaders.filter((h,i) => i % 2 === 0 && h.toLowerCase() === 'authorization').length;
    if (authCount > 1 || Object.hasOwn(req.query,'access_token')) return res.sendStatus(400);
    const root = /^\/mcp\/*$/.test(req.path);
    const suffix = req.path.replace(/^\/mcp\/+/, '/');
    const tokenPath = !root && opts.legacyPathToken(suffix);
    const ssePath = ['/sse', '/mcp/sse'].includes(req.path) &&
      (req.method === 'GET' || (req.method === 'OPTIONS' && opts.publicLegacySse && opts.publicLegacyAllowed));
    if (!root && !tokenPath && !ssePath) return res.sendStatus(404);
    if (req.method === 'OPTIONS') {
      return res.set({ 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS, DELETE, HEAD',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Session-Id, X-Mcp-Token, MCP-Protocol-Version, MCP-Method, MCP-Name' }).status(204).end();
    }
    const exact = req.path === resource.pathname;
    const legacyAuth = header !== undefined ? opts.legacyBearer(header)
      : tokenPath || req.headers['x-mcp-token'] !== undefined || typeof req.query.token === 'string' || ssePath;
    if (legacyAuth || (!exact && header === undefined)) {
      if (!opts.publicLegacyAllowed) return res.sendStatus(403);
      const token = (typeof req.headers['x-mcp-token'] === 'string' && req.headers['x-mcp-token'].trim()) ||
        (typeof req.query.token === 'string' && req.query.token.trim());
      const valid = header !== undefined ? opts.legacyBearer(header) : tokenPath || (!!token && opts.legacyBearer('Bearer ' + token));
      if (!valid) return res.sendStatus(401);
      if ((req.method === 'GET' || req.method === 'HEAD') && (ssePath || /text\/event-stream/i.test(req.headers.accept ?? ''))) {
        if (!opts.publicLegacySse) return res.sendStatus(405);
        req.headers.accept = 'text/event-stream';
      }
      const query = req.url.indexOf('?');
      req.url = (root || ssePath ? '/' : suffix) + (query < 0 ? '' : req.url.slice(query));
      return legacy(req,res,next);
    }
    if (!exact) return res.sendStatus(401);
    if (req.url.includes('?') || req.headers['x-mcp-token'] !== undefined || req.headers['mcp-session-id'] !== undefined)
      return res.sendStatus(400);
    next();
  });
  app.use(async (req,res,next) => {
    try {
      checks++;
      let p: McpOAuthPrincipal;
      try { p = await oauth.authenticate(req.headers.authorization); }
      finally { checks--; }
      if (!opts.agentExists(p.id)) throw new McpOAuthError('Agent unavailable',403);
      res.locals.actor = p;
      if (req.method !== 'POST') return res.set('Allow','POST').sendStatus(405);
      if (++calls > 90) {
        auditDenial({ actor: p.id, result: 'rate_limited' });
        return res.set('Retry-After', '60').sendStatus(429);
      }
      if (!req.is('application/json')) return res.sendStatus(415);
      next();
    } catch (e) { next(e); }
  });
  app.use(express.json({ limit: '32kb', inflate: false }));
  app.use(async (req,res) => {
    const body = req.body;
    const id = body?.id;
    const invalid = (message: string) => res.status(400).json(rpcError(null,-32600,message));
    if (!object(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string' ||
      (id !== undefined && !(typeof id === 'string' || Number.isSafeInteger(id))) ||
      (body.params !== undefined && !object(body.params))) return invalid('Invalid request');
    const params = body.params ?? {};
    const header = req.headers['mcp-protocol-version'];
    if (header !== undefined && (typeof header !== 'string' || !protocols.includes(header)))
      return invalid('Unsupported protocol revision');
    if (id === undefined) return body.method.startsWith('notifications/') ? res.status(202).end() : invalid('Missing request ID');
    const reply = (result: unknown) => res.json({ jsonrpc: '2.0', id, result });
    res.locals.rpcId = id;
    const p: McpOAuthPrincipal = res.locals.actor;
    const allowed = opts.policy.visibleTools(p,opts.readOnly());
    const capabilities = { tools:{}, ...(opts.events ? { events:{} } : {}) };
    switch (body.method) {
      case 'events/list':
      case 'events/subscribe':
      case 'events/unsubscribe':
        if (!opts.events) return res.json(rpcError(id,-32601,'Method not found'));
        try { return reply(await opts.events.rpc(body.method, params, p)); }
        catch (e) {
          if (e instanceof CallbackEndpointError) return res.json({ jsonrpc:'2.0', id,
            error:{ code:-32015, message:'Callback verification failed', data:{ reason:'challenge_failed' } } });
          throw e;
        }
      case 'server/discover':
        return reply({ resultType:'complete', supportedVersions:protocols, capabilities, serverInfo:{ name:'Petrichor OAuth', version:'1.0' } });
      case 'initialize':
        if (typeof params.protocolVersion !== 'string') return invalid('Missing protocol revision');
        return reply({ protocolVersion: protocols.includes(params.protocolVersion) ? params.protocolVersion : protocols[0],
          capabilities, serverInfo: { name: 'Petrichor OAuth', version: '1.0' } });
      case 'ping': return reply({});
      case 'tools/list': return reply({ tools: opts.tools.filter(t => allowed.includes(t.name)).map(t => t.definition) });
      case 'tools/call': {
        const tool = opts.tools.find(t => t.name === params.name);
        if (!tool || !opts.policy.isAvailable(tool.name, opts.readOnly())) {
          throw new McpOAuthError('Tool denied', 403);
        }
        res.locals.tool = tool.name;
        const rule = OAUTH_TOOL_RULES[tool.name];
        if (!p.scopes.includes(rule.scope)) {
          res.set('WWW-Authenticate', `Bearer resource_metadata="${oauth.metadataUrl}", error="insufficient_scope", scope="${rule.scope}"`);
          throw new McpOAuthError('Insufficient scope',403);
        }
        if (!allowed.includes(tool.name)) throw new McpOAuthError('Tool denied',403);
        if (rule.requiresWrite && ++writes > 6) {
          auditDenial({ actor: p.id, tool: tool.name, result: 'rate_limited' });
          return res.set('Retry-After','60').sendStatus(429);
        }
        const args = params.arguments === undefined ? {} : params.arguments;
        if (object(args) && typeof args.projectId === 'string' && opts.policy.config.projectIds.includes(args.projectId))
          res.locals.projectId = args.projectId;
        const value = tool.call(args,p,opts.readOnly());
        audit({ requestId:res.locals.requestId, actor:p.id, tool:tool.name, projectId:res.locals.projectId, result:'allowed' });
        return reply({ content: [{ type:'text', text:JSON.stringify(value) }] });
      }
      default: return res.json(rpcError(id,-32601,'Method not found'));
    }
  });
  const onError: ErrorRequestHandler = (e,_req,res,_next) => {
    const status = e instanceof McpOAuthError ? e.statusCode : e?.status === 413 ? 413 : 400;
    if (status === 401) res.set('WWW-Authenticate',oauth.getChallenge());
    if (status === 403 && e instanceof McpOAuthError && e.requiredScope) {
      res.set('WWW-Authenticate', `Bearer resource_metadata="${oauth.metadataUrl}", error="insufficient_scope", scope="${e.requiredScope}"`);
    }
    auditDenial({ requestId:res.locals.requestId, actor:res.locals.actor?.id ?? 'unauthenticated', tool:res.locals.tool, projectId:res.locals.projectId, result:'denied' });
    if (res.locals.rpcId !== undefined) {
      const safeMessage = status === 403 ? (res.hasHeader('WWW-Authenticate') ? 'Insufficient scope' : 'Tool or resource access denied')
        : status === 409 ? 'Task state or idempotency conflict'
        : status === 503 ? 'Tool temporarily unavailable'
        : e instanceof McpOAuthError && status === 400 ? 'Invalid tool arguments'
        : 'Tool request failed';
      res.status(status).json(rpcError(res.locals.rpcId,
        e instanceof McpOAuthError && status === 400 ? -32602 : -32000, safeMessage));
      return;
    }
    res.status(status).json({ error: 'Request denied' });
  };
  app.use(onError);
  return app;
}
