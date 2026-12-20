import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { createServer, request } from 'node:http';
import { EventEmitter, once } from 'node:events';
import { createHmac, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import express from 'express';
import { createHubRuntime } from '../src/hubRuntime.ts';
import { McpOAuthEvents } from '../src/mcpOAuthEvents.ts';
import { inspectGitReleaseState, McpOAuthEventsGate, mountMcpOAuthEventsGate } from '../src/mcpOAuthEventsGate.ts';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from 'jose';
import { McpOAuth, loadMcpOAuthConfig } from '../src/mcpOAuth.ts';
import { McpOAuthPolicy, loadOAuthPolicyConfig } from '../src/mcpOAuthPolicy.ts';
import { createOAuthIngress } from '../src/mcpOAuthRouter.ts';
import { HubArtifacts } from '../src/hubArtifacts.ts';
import { NHANG_MANDATORY_PROMPT, applyNhangPromptPrefix, hasNhangPromptPrefix } from '../src/nhangPolicy.ts';

test('OAuth ingress with a local JWKS, SQLite memory database and the real legacy router', async t => {
  const original = process.cwd();
  const temp = mkdtempSync(resolve(original,'.test-mcp-oauth-'));
  assert.equal(dirname(temp), original);
  process.chdir(temp);
  t.after(() => { process.chdir(original); rmSync(temp,{ recursive:true, force:true }); });
  // This test runs in its own Node test process. No dotenv, provider CLI or production bridge.
  process.env.DB_PATH = ':memory:';
  const gitPath = process.env.PATH!;
  process.env.PATH = temp;
  process.env.MCP_TOKEN = 'legacy-fixture-opaque';
  process.env.MCP_BRIDGE_ENABLED = 'true';
  const { db, repo } = await import('../src/db.ts');
  function releaseFixture(tt: TestContext) {
    process.env.PATH = gitPath;
    tt.after(() => { process.env.PATH = temp; });
    const cwd = mkdtempSync(resolve(temp, 'git-'));
    const git = (...args: string[]) => execFileSync('git', ['-c','user.name=Fixture','-c','user.email=test@invalid',
      '-c','commit.gpgSign=false','-c','core.hooksPath=disabled-hooks', ...args], {cwd,encoding:'utf8',windowsHide:true}).trimEnd();
    git('init','--quiet');
    mkdirSync(resolve(cwd,'src'));
    writeFileSync(resolve(cwd,'src/server.ts'),'export {};\n');
    writeFileSync(resolve(cwd,'.gitignore'),'src/hidden.ts\n/shadow.mjs\n/shadow\u2028.mjs\n/shadow.json\n/.npmrc\n/.env\n/.viewer-daemon.lock\n/.viewer-publish/\n');
    const configs = ['package.json','package-lock.json','tsconfig.json','office.config.json','pricing.json'];
    for (const name of configs) writeFileSync(resolve(cwd,name),'{}\n');
    git('add','src/server.ts','.gitignore',...configs);
    git('commit','-qm','fixture');
    return {cwd,git,sha:git('rev-parse','HEAD')};
  }
  t.after(() => db.close());
  const { createOAuthTools } = await import('../src/mcpOAuthTools.ts');
  const { McpBridge } = await import('../src/mcpBridge.ts');
  const bridge = new McpBridge({} as never, {} as never, 0);
  db.exec(`INSERT INTO projects(id,name,workspace_path,created_at,updated_at) VALUES
    ('alpha','Alpha','private-path',0,0),('beta','Private beta','never-expose',0,0);
    INSERT INTO agents(id,name,department_id,provider,project_id,created_at) VALUES
    ('nhang','N','dev','fixture','alpha',0),('writer','W','dev','fixture','alpha',0),('other','O','dev','fixture','beta',0);
    INSERT INTO tasks(id,project_id,agent_id,prompt,status,created_at) VALUES
    ('mine','alpha','writer','private-prompt','queued',1),('hidden','beta','other','never-expose','done',2);`);
  const store = new HubArtifacts(db,resolve(temp,'artifacts'));
  const env = { MCP_OAUTH_ENABLED:'true', MCP_OAUTH_ISSUER:'https://tenant.invalid/',
    MCP_OAUTH_AUDIENCE:'https://office.invalid/mcp/', MCP_OAUTH_RESOURCE_URL:'https://office.invalid/mcp/',
    MCP_OAUTH_CLIENT_ID:'fixture-client', MCP_OAUTH_ALLOWED_SUBJECT:'auth0|fixture', MCP_OAUTH_AGENT_ID:'nhang',
    MCP_OAUTH_PROJECT_IDS:'alpha', MCP_OAUTH_AGENT_IDS:'writer,nhang,other' };
  const config = loadMcpOAuthConfig(env);
  const ownerKeys = generateKeyPairSync('ed25519');
  const trust = {resourceUrl:env.MCP_OAUTH_RESOURCE_URL,
    approverPublicKey:ownerKeys.publicKey.export({format:'der',type:'spki'}).toString('base64')};
  function signed(commitSha:string, overrides:Record<string,unknown> = {}, key = ownerKeys.privateKey) {
    const now = Date.now();
    const payload = {version:1,scope:'mcp-oauth-events',commitSha,resourceUrl:trust.resourceUrl,
      issuedAt:now,expiresAt:now+3_600_000,nonce:randomBytes(16).toString('hex'),...overrides};
    const signature = sign(null,Buffer.from(JSON.stringify(payload)),key).toString('base64');
    return {payload,signature};
  }
  function approveRelease(gate:McpOAuthEventsGate, sha:string) {
    const {payload,signature} = signed(sha);
    gate.approve(payload,signature);
  }
  const keys = await generateKeyPair('RS256');
  const jwks = createLocalJWKSet({keys:[{...await exportJWK(keys.publicKey),kid:'local',alg:'RS256'}]});
  const oauth = new McpOAuth(config,jwks);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const timestamp = Math.floor(Date.now()/1000);
  const claims: JWTPayload = { iss:config.issuer, aud:config.audience, sub:config.allowedSubject, azp:config.clientId,
    iat:timestamp, exp:timestamp+600, scope:'office:read office:communicate', permissions:['office:read','office:communicate'] };
  const token = (overrides: JWTPayload = {}) => new SignJWT({...claims,...overrides}).setProtectedHeader({alg:'RS256',kid:'local'}).sign(keys.privateKey);
  const jwt = await token();
  const audit: Record<string,unknown>[] = [];
  let readOnly = false, gate = true;
  type ListenerOptions = Pick<Parameters<typeof createOAuthIngress>[0], 'admission' | 'events' | 'publicLegacySse'> & {
    dispatch?: import('../src/mcpOAuthTools.ts').OAuthDispatch;
    retireQueuedTask?: (taskId: string) => void;
  };
  async function listen(extra: NodeJS.ProcessEnv = {}, enabled = true, options: ListenerOptions = {}) {
    const policy = new McpOAuthPolicy(loadOAuthPolicyConfig({...env,...extra}));
    const ingress = createOAuthIngress({...options, oauth: enabled ? new McpOAuth(loadMcpOAuthConfig({...env,...extra}),jwks) : new McpOAuth(loadMcpOAuthConfig({})),policy,
      tools:createOAuthTools(db,policy,store,(_prompt,ids) => { assert.deepEqual([...ids].sort(),['nhang','writer']); return 'writer'; },options.retireQueuedTask,(options as any).leases,options.dispatch),
      agentExists:id => !!db.prepare('SELECT id FROM agents WHERE id=?').get(id),
      legacyBearer:h => bridge.matchesLegacyAuthorization(h), legacyPathToken:p => bridge.matchesPathToken(p),
      publicLegacyAllowed:true, legacy:bridge.router({ ingressCors: true }), readOnly:() => readOnly, remoteAllowed:() => gate,
      origins:['https://allowed.invalid'], audit:e => audit.push(e) });
    const server = createServer(ingress).listen(0,'127.0.0.1');
    await once(server,'listening');
    t.after(() => new Promise<void>(r => server.close(() => r())));
    return httpClient(server,'office.invalid');
  }
  function httpClient(server: ReturnType<typeof createServer>, host = '127.0.0.1') {
    const addr = server.address();
    assert(addr && typeof addr !== 'string');
    return async (path: string, method='GET', headers: Record<string,string>={}, body?: string) =>
      await new Promise<{status:number; headers:import('node:http').IncomingHttpHeaders; text:string}>((ok,fail) => {
        const req = request({hostname:'127.0.0.1', port:addr.port, path, method,
          headers:{host,'content-type':'application/json',...headers}}, res => {
          let text = ''; res.setEncoding('utf8'); res.on('data',c => { text += c; });
          res.on('end',() => ok({status:res.statusCode!,headers:res.headers,text}));
        });
        req.on('error',fail); req.end(body);
      });
  }
  const minimal = await listen();
  const http = await listen({MCP_OAUTH_EXTENDED_READS:'true', MCP_OAUTH_COMMUNICATION_ENABLED:'true', MCP_OAUTH_WRITES_ENABLED:'true'});
  const bearer = {authorization:'Bearer '+jwt};
  const rpc = (method: string, params:unknown={}, endpoint=http, headers=bearer) =>
    endpoint('/mcp/','POST',headers,JSON.stringify({jsonrpc:'2.0',id:1,method,params}));
  const call = (name:string,args:unknown,endpoint=http) => rpc('tools/call',{name,arguments:args},endpoint);
  const result = (r: {status:number;text:string}) => { assert.equal(r.status,200); return JSON.parse(r.text).result; };
  const value = (r: {status:number;text:string}) => JSON.parse(result(r).content[0].text);

  await t.test('scoped dispatch uses the persistence key and returns correlated denials', async () => {
    const flags = { MCP_OAUTH_DISPATCH_ENABLED:'true', MCP_OAUTH_EXTENDED_READS:'true', MCP_OAUTH_WRITES_ENABLED:'true', MCP_OAUTH_COMMUNICATION_ENABLED:'true' };
    const endpoint = await listen(flags);
    const auth = {authorization:'Bearer '+await token({scope:'office:read office:communicate office:dispatch',
      permissions:['office:read','office:communicate','office:dispatch']})};
    const names = result(await rpc('tools/list',{},endpoint,auth)).tools.map((tool:any) => tool.name);
    assert(names.includes('office_assign_task'));
    assert(!names.includes('office_shell'));
    const input = {projectId:'alpha',agentId:'writer',key:'dispatch-26',title:'Fixture',prompt:'Return fixture result'};
    const send = (args:unknown,headers=auth) => rpc('tools/call',{name:'office_assign_task',arguments:args},endpoint,headers);
    const denied = await send(input,bearer);
    assert.equal(denied.status,403);
    assert.equal(JSON.parse(denied.text).id,1);
    assert.equal(JSON.parse(denied.text).error.message,'Insufficient scope');
    assert.equal((await send({...input,agentId:'unlisted'})).status,403);
    assert.equal((await send({...input,projectId:'unlisted'})).status,403);
    assert.equal((await send({...input,key:undefined})).status,400);
    assert.equal((await send(input)).status,503);
    const seen: string[] = [];
    const accepting = await listen(flags,true,{dispatch:(project,agent,actor,title,prompt,key) => {
      assert.deepEqual([project,agent,actor,title],['alpha','nhang','nhang','Fixture']);
      assert(prompt.endsWith('Return fixture result'));
      seen.push(key);
      return {id:'fixture-assignment',status:'queued'};
    }});
    for (let i=0;i<2;i++) {
      const r=await rpc('tools/call',{name:'office_assign_task',arguments:{...input,agentId:'nhang'}},accepting,auth);
      assert.equal(value(r).taskId,'fixture-assignment');
    }
    assert.equal(seen[0],seen[1]);
  });

  await t.test('disabled, explicit mapping and resource equality',async () => {
    assert.equal(loadMcpOAuthConfig({}).enabled,false);
    assert.throws(() => loadMcpOAuthConfig({...env,MCP_OAUTH_AUDIENCE:config.audience.slice(0,-1)}));
    for (const id of ['', 'owner', 'else']) assert.throws(() => loadOAuthPolicyConfig({...env,MCP_OAUTH_AGENT_ID:id}));
    assert.throws(() => loadOAuthPolicyConfig({...env,MCP_OAUTH_AGENT_IDS:'*'}));
    assert.throws(() => loadOAuthPolicyConfig({...env,MCP_OAUTH_PROJECT_IDS:'*'}));
    const disabled = await listen({},false);
    assert.equal((await disabled('/.well-known/oauth-protected-resource/mcp/')).status,404);
  });

  await t.test('resource discovery, exact host, gate and dashboard isolation',async () => {
    const challenge = await http('/mcp/');
    assert.equal(challenge.status,401);
    assert.equal(challenge.headers['www-authenticate'],`Bearer resource_metadata="${oauth.metadataUrl}", scope="office:read offline_access"`);
    const meta = await http(new URL(oauth.metadataUrl).pathname);
    assert.equal(meta.status,200);
    assert.deepEqual(JSON.parse(meta.text), {resource:config.audience,authorization_servers:[config.issuer],
      scopes_supported:['office:read','office:communicate','offline_access'],bearer_methods_supported:['header']});
    assert.deepEqual(JSON.parse((await minimal(new URL(oauth.metadataUrl).pathname)).text).scopes_supported,['office:read','offline_access']);
    for (const path of ['/','/api','/index.html','/ws','/communication','/agent-mcp','/.well-known/other','/mcp/../api']) {
      assert.equal((await http(path,'GET',bearer)).status,404,path);
    }
    assert.equal((await http('/mcp/','POST',{...bearer,host:'other.invalid','x-forwarded-host':'office.invalid'})).status,403);
    gate=false; assert.equal((await http('/mcp/','GET',bearer)).status,403); gate=true;
  });

  for (const [name,overrides,status] of [
    ['issuer',{iss:'https://other.invalid/'},401],['audience',{aud:config.audience.slice(0,-1)},401],
    ['client',{azp:'other'},403],['conflicting client',{client_id:'other'},403],['subject',{sub:'other'},403],
    ['future nbf',{nbf:timestamp+120},401], ['mixed permissions',{permissions:['office:read',1]},401],
    ['mixed audience',{aud:[config.audience,1] as unknown as string[]},401],
    ['client credentials',{gty:'client-credentials'},403],['expired',{exp:timestamp-60},401],
    ['missing expiration',{exp:undefined},401],['scope',{scope:'other'},403],['missing RBAC',{permissions:undefined},403],
    ['no intersection',{scope:'office:read',permissions:['office:communicate']},403],
  ] as const) await t.test('rejects '+name,async () => {
    const res = await http('/mcp/','POST',{authorization:'Bearer '+await token({...overrides})});
    assert.equal(res.status,status);
  });
  await t.test('client_id mapping and mutually granted permissions', async () => {
    // offline_access never grants Office access and never appears in a principal's scopes.
    const withOffline = await oauth.authenticate('Bearer ' + await token({ scope: 'office:read offline_access', permissions: ['office:read', 'offline_access'] }));
    assert.deepEqual([...withOffline.scopes], ['office:read']);
    await assert.rejects(oauth.authenticate('Bearer ' + await token({ scope: 'offline_access', permissions: ['offline_access'] })));
    const access = await token({ azp: undefined, client_id: config.clientId, permissions: ['office:read', 'office:manage'] });
    const p = await oauth.authenticate('Bearer ' + access);
    assert.equal((await oauth.authenticate('Bearer ' + await token({aud:['other',config.audience]}))).id,'nhang');
    assert.equal(p.id, 'nhang');
    assert.deepEqual(p.scopes, ['office:read']);
    const empty = await listen({ MCP_OAUTH_PROJECT_IDS: '' });
    assert.deepEqual(value(await call('list_projects', {}, empty)), { projects: [] });
    const scoped = await listen({ MCP_OAUTH_PROJECT_IDS: 'alpha,beta' });
    assert.deepEqual(value(await call('list_projects', {}, scoped)), { projects: [{ id: 'alpha', name: 'Alpha' }] });
  });

  await t.test('wrong signature and signing algorithm',async () => {
    const otherKeys = await generateKeyPair('RS256');
    const unsigned = Buffer.from(JSON.stringify({alg:'none'})).toString('base64url') + '.' + jwt.split('.')[1] + '.';
    for (const bad of [unsigned,await new SignJWT(claims).setProtectedHeader({alg:'RS256',kid:'local'}).sign(otherKeys.privateKey),
      await new SignJWT(claims).setProtectedHeader({alg:'HS256'}).sign(new Uint8Array(32))]) {
      assert.equal((await http('/mcp/','POST',{authorization:'Bearer '+bad})).status,401);
    }
  });

  await t.test('stateless negotiation, schemas and initial two tools',async () => {
    for (const revision of ['2025-03-26','2025-06-18','2025-11-25','future']) {
      const r=await rpc('initialize',{protocolVersion:revision});
      assert.equal(result(r).protocolVersion,revision==='future'?'2025-11-25':revision);
      assert.equal(r.headers['mcp-session-id'],undefined);
    }
    assert.equal((await http('/mcp/','POST',{...bearer,'mcp-protocol-version':'unknown'},JSON.stringify({id:1,jsonrpc:'2.0',method:'ping'}))).status,400);
    assert.equal((await http('/mcp/','POST',bearer,JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'}))).status,202);
    const tools = result(await rpc('tools/list',{},minimal)).tools;
    assert.deepEqual(tools.map((t:any) => t.name),['office_status','list_projects']);
    for (const def of tools) { assert.equal(def.inputSchema.additionalProperties,false); assert.deepEqual(def.securitySchemes[0].scopes,['office:read']); }
    assert.deepEqual(value(await call('office_status',{},minimal)),[{projectId:'alpha',tasks:1}]);
    assert.deepEqual(value(await call('list_projects',{},minimal)),{projects:[{id:'alpha',name:'Alpha'}]});
    assert.equal((await call('office_list_tasks',{projectId:'alpha'},minimal)).status,403);
  });

  await t.test('DB-bound task and agent scope, route preview and write denial',async () => {
    assert.equal(value(await call('office_list_tasks',{projectId:'alpha'})).length,1);
    const task=value(await call('office_get_task',{projectId:'alpha',taskId:'mine'}));
    assert.deepEqual(Object.keys(task).sort(),['agentId','assignedBy','createdAt','id','projectId','status']);
    assert.equal(task.assignedBy,null);
    for (const [projectId,taskId] of [['alpha','hidden'],['beta','hidden']])
      assert.equal((await call('office_get_task',{projectId,taskId})).status,403);
    assert.deepEqual(value(await call('office_route_task',{projectId:'alpha',prompt:'fixture'})),{agentId:'writer'});
    for (const name of ['office_assign_task','office_retry_task','office_shell','office_active_project','__proto__'])
      assert.equal((await call(name,{})).status,403);
  });

  await t.test('hub notification, recipient allowlist, inbox and artifact policies',async () => {
    const send={projectId:'alpha',recipientId:'nhang',content:'fixture note',key:'fixture-key'};
    assert.equal((await call('office_communication_send',{...send,senderId:'owner'})).status,400);
    assert.equal((await call('office_communication_send',{...send,recipientId:'other'})).status,403);
    const sent=value(await call('office_communication_send',send));
    assert.equal(sent.dispatch,false);
    assert.equal(value(await call('office_communication_send',send)).duplicate,true);
    // More unrelated records than the Hub's general-purpose scan window.
    db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<5002)
      INSERT INTO events(agent_id,ts,kind,text,data)
      SELECT 'other',9999999999999+i,'system','unrelated',json_object('hub',json_object(
        'senderType','agent','senderId','other','projectId','beta','key','agent:other:'||i,
        'recipientIds',json_array('nhang'),'action','notify','content','unrelated')) FROM n`);
    const stored = JSON.parse(String(db.prepare("SELECT data FROM events WHERE agent_id='nhang'").get()!.data)).hub;
    for (const [i, change] of [{senderId:'other'}, {action:'execute'}, {senderType:'owner'}, {recipientIds:['other','nhang']}].entries()) {
      const hub = { ...stored, ...change, key: (change.senderType ?? 'agent') + ':' + (change.senderId ?? 'nhang') + ':new' + i };
      db.prepare("INSERT INTO events(agent_id,ts,kind,text,data) VALUES(?,9999999999999,'system','',?)")
        .run(hub.senderId,JSON.stringify({hub}));
    }
    for (const name of ['office_communication_feed','office_communication_inbox']) {
      const messages=value(await call(name,{projectId:'alpha',limit:1}));
      assert.equal(messages[0].senderId,'nhang'); assert.equal(messages[0].content,'fixture note');
    }
    const card={key:'fixture-artifact',projectId:'alpha',name:'fixture.pdf',externalUrl:'https://drive.google.com/example'};
    assert.equal((await call('office_artifact_external',{...card,externalUrl:'https://bad.invalid/file'})).status,400);
    const created=value(await call('office_artifact_external',card));
    assert.deepEqual(value(await call('office_artifact_list',{projectId:'alpha'})),[{id:created.id,name:card.name}]);
    assert.equal((await call('office_communication_send',send)).status,429);
    const replay = await listen({MCP_OAUTH_EXTENDED_READS:'true',MCP_OAUTH_COMMUNICATION_ENABLED:'true',MCP_OAUTH_WRITES_ENABLED:'true'});
    assert.deepEqual(value(await call('office_artifact_external',card,replay)),created);
    assert.equal((await call('office_artifact_external',{...card,name:'changed'},replay)).status,409);
    assert.equal((await call('office_artifact_external',{...card,key:'short'},replay)).status,400);
    readOnly=true; assert.equal((await call('office_communication_send',send)).status,403); readOnly=false;
    const noWrites = await listen({MCP_OAUTH_EXTENDED_READS:'true',MCP_OAUTH_COMMUNICATION_ENABLED:'true'});
    assert.equal((await call('office_communication_send',send,noWrites)).status,403);
    assert.equal((await rpc('tools/call',{name:'office_communication_feed',arguments:{projectId:'alpha'}},http,
      {authorization:'Bearer '+await token({permissions:['office:read']})})).headers['www-authenticate']?.includes('insufficient_scope'),true);
    assert.equal(db.prepare('SELECT count(*) n FROM tasks').get()!.n,2);
  });

  await t.test('CORS and authenticated parsing on the public legacy ingress',async () => {
    const allowed = { origin:'https://allowed.invalid' };
    const legacy = { 'x-mcp-token':process.env.MCP_TOKEN! };
    const ping = JSON.stringify({ id:2, jsonrpc:'2.0', method:'ping' });
    for (const path of ['/mcp/', '/mcp/' + legacy['x-mcp-token']]) {
      const preflight = await http(path,'OPTIONS',allowed);
      assert.equal(preflight.status,204);
      assert.equal(preflight.headers['access-control-allow-origin'],allowed.origin);
      assert.match(String(preflight.headers.vary),/Origin/i);
      assert.equal((await http(path,'OPTIONS',{origin:'https://foreign.invalid'})).status,403);
    }
    const sse = await listen({},true,{ publicLegacySse:true });
    for (const path of ['/sse','/mcp/sse']) {
      const res = await sse(path,'OPTIONS',allowed);
      assert.equal(res.status,204);
      assert.equal(res.headers['access-control-allow-origin'],allowed.origin);
      assert.equal((await sse(path,'OPTIONS',{origin:'https://foreign.invalid'})).status,403);
      assert.equal((await http(path,'OPTIONS',allowed)).status,404);
    }
    for (const headers of [bearer,legacy]) {
      const accepted = await http('/mcp/','POST',{ ...allowed,...headers },ping);
      assert.equal(accepted.status,200);
      assert.equal(accepted.headers['access-control-allow-origin'],allowed.origin);
      assert.match(String(accepted.headers.vary),/Origin/i);
      assert.equal((await http('/mcp/','POST',headers,ping)).headers['access-control-allow-origin'],undefined);
      assert.equal((await http('/mcp/','POST',{...headers,origin:'https://foreign.invalid'},ping)).status,403);
    }
    for (const [path, headers] of [['/mcp/',{'x-mcp-token':'invalid'}],['/mcp/?token=invalid',{}]] as const) {
      assert.equal((await http(path,'POST',headers,'{')).status,401);
    }
    assert.equal((await http('/mcp/','POST',legacy,'{')).status,400);
    for (const path of ['/sse','/mcp/sse','/mcp/','/mcp/'+legacy['x-mcp-token']]) {
      assert.equal((await http(path,'GET',{ ...legacy,accept:'text/event-stream' })).status,405);
    }
  });

  await t.test('legacy SSE accepts authenticated POST and delivers one correlated response on the stream', async () => {
    const server = createServer(createOAuthIngress({
      oauth:new McpOAuth(loadMcpOAuthConfig(env),jwks),policy:new McpOAuthPolicy(loadOAuthPolicyConfig(env)),
      tools:[],agentExists:()=>true,readOnly:()=>true,remoteAllowed:()=>true,
      legacyBearer:h=>bridge.matchesLegacyAuthorization(h),legacyPathToken:p=>bridge.matchesPathToken(p),
      publicLegacyAllowed:true,publicLegacySse:true,legacy:bridge.router({ingressCors:true}),origins:[],
    })).listen(0,'127.0.0.1');
    await once(server,'listening');
    const http = httpClient(server,'office.invalid');
    const address = server.address();
    assert(address && typeof address !== 'string');
    const headers = {host:'office.invalid',authorization:'Bearer '+process.env.MCP_TOKEN};
    const requestStream = request({hostname:'127.0.0.1',port:address.port,path:'/mcp/sse',headers:{...headers,accept:'text/event-stream'}});
    try {
      const gotResponse = once(requestStream,'response');
      requestStream.end();
      const [stream] = await gotResponse;
      assert.equal(stream.statusCode,200);
      let data = '';
      const frames = new EventEmitter();
      stream.on('data',(chunk:Buffer) => { data += chunk.toString(); frames.emit('changed'); });
      const frame = async (predicate:()=>boolean, label:string) => {
        const signal = AbortSignal.timeout(4000);
        try { while (!predicate()) await once(frames,'changed',{signal}); }
        catch { assert.fail('Missing SSE '+label+' frame'); }
      };
      await frame(()=>data.includes('event: endpoint') && data.trimEnd().includes('?sessionId='),'endpoint');
      const endpoint = /^data: (.+)$/m.exec(data)![1].trim();
      assert.match(endpoint,/^\/mcp\/\?sessionId=[0-9a-f]+$/);
      const post = await http(endpoint,'POST',headers,JSON.stringify({jsonrpc:'2.0',id:26,method:'tools/list'}));
      assert.equal(post.status,202);
      await frame(()=>data.includes('"id":26'),'message');
      assert.equal(post.text,'');
      const stale = JSON.stringify({jsonrpc:'2.0',id:27,method:'tools/list'});
      assert.equal((await http('/mcp/?sessionId=unknown','POST',headers,stale)).status,404);
      assert.equal((await http('/mcp/','POST',{...headers,'mcp-session-id':'unknown'},stale)).status,404);
      assert(data.includes('"tools"'));
      stream.destroy();
    } finally {
      requestStream.destroy();
      server.closeAllConnections();
      await new Promise<void>(resolve=>server.close(()=>resolve()));
    }
  });

  await t.test('pre-auth budgets bound verifier calls, concurrency and denial audit volume',async tt => {
    const endpoint = await listen({},true,{ admission:{ perMinute:2, concurrent:1 } });
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const original = McpOAuth.prototype.authenticate;
    const verifier = tt.mock.method(McpOAuth.prototype,'authenticate',async function(this:McpOAuth, header?:string) {
      entered.resolve();
      await release.promise;
      return original.call(this,header);
    });
    const first = rpc('ping',{},endpoint);
    await entered.promise;
    try { assert.equal((await rpc('ping',{},endpoint)).status,429); }
    finally { release.resolve(); }
    assert.equal((await first).status,200);
    const start = audit.length;
    for (let i=0;i<16;i++) assert.equal((await endpoint('/mcp/','POST',{},'{')).status,429);
    assert.equal(verifier.mock.callCount(),1);
    assert(audit.length-start <= 12);
  });

  await t.test('database-only completion is atomic, self scoped and replayable',async () => {
    const flags = { MCP_OAUTH_COMMUNICATION_ENABLED:'true', MCP_OAUTH_WRITES_ENABLED:'true' };
    const endpoint = await listen(flags);
    db.prepare("INSERT INTO tasks(id,agent_id,project_id,prompt,status,created_at) VALUES(?,'nhang','alpha','work','running',1)").run('db-only');
    const args = {projectId:'alpha',taskId:'db-only',key:'db-completion',status:'failed',result:'Unable to finish'};
    const first = value(await call('office_worker_complete',args,endpoint));
    const again = await listen(flags);
    assert.deepEqual(value(await call('office_worker_complete',args,again)),first);
    assert.equal((await call('office_worker_complete',{...args,key:'terminal-task'},again)).status,409);
    assert.equal((await call('office_worker_complete',{...args,status:'done'},again)).status,409);
    assert.deepEqual({...db.prepare('SELECT status,result,error FROM tasks WHERE id=?').get(args.taskId)},
      {status:'failed',result:args.result,error:args.result});
    assert(!value(await call('office_worker_inbox',{projectId:'alpha'},again)).some((row:any) => row.taskId===args.taskId));
  });

  await t.test('Office retires DB completions, drops stale queue entries and keeps a terminal failure on nhang',async tt => {
    const { Office } = await import('../src/office.ts');
    const { findActiveExternalJob } = await import('../src/adapters/externalWorker.ts');
    // Use the real pump and executor without starting the Office background services.
    const office = Object.assign(Object.create(Office.prototype), {
      queue:[], running:new Map(), status:new Map(), cooldowns:new Map(), lastFailureReason:new Map(), quotaWaits:new Map(),
      quotaGuardian:{ canDispatch:() => ({allowed:true}), releaseVerificationRun:() => {} },
    });
    const failover = tt.mock.method(office,'tryAutoFailover',() => false);
    const defer = tt.mock.method(office,'tryDeferForQuotaReset',() => false);
    const retire = tt.mock.method(office,'retireQueuedTask');
    const flags = {MCP_OAUTH_COMMUNICATION_ENABLED:'true', MCP_OAUTH_WRITES_ENABLED:'true'};
    const endpoint = await listen(flags,true,{retireQueuedTask:id => office.retireQueuedTask(id)});
    db.exec("UPDATE agents SET provider='external-worker' WHERE id='nhang'");
    tt.after(() => db.exec("UPDATE agents SET provider='fixture' WHERE id='nhang'"));
    for (const id of ['retired-job','stale-job','terminal-job']) {
      db.prepare("INSERT INTO tasks(id,agent_id,project_id,prompt,status,created_at) VALUES(?,'nhang','alpha','task','queued',1)").run(id);
      office.queue.push(repo.getTask(id)!);
    }
    // Simulate a DB completion made by a writer without a scheduler hook.
    db.exec("UPDATE tasks SET status='done',result='previous result' WHERE id='stale-job'");
    const args = {projectId:'alpha',taskId:'retired-job',key:'retire-queued',status:'done',result:'already finished'};
    value(await call('office_worker_complete',args,endpoint));
    assert.deepEqual(retire.mock.calls.map(c => c.arguments),[['retired-job']]);
    for (const id of ['retired-job','stale-job']) {
      assert.equal(repo.getTask(id)?.status,'done');
      assert.equal(findActiveExternalJob(id),null);
      assert.equal(db.prepare('SELECT count(*) n FROM events WHERE task_id=?').get(id)!.n,0);
    }
    assert.equal(office.queue.length,0);
    assert.equal(findActiveExternalJob('terminal-job')?.agentId,'nhang');
    const secrets = [jwt,'whsec_' + randomBytes(32).toString('base64'),'temporary~bearer','sk-0123456789abcdefgh'];
    const failure = 'quota exceeded ' + secrets[0] + ' ' + secrets[1] + ' Bearer ' + secrets[2] + ' ' + secrets[3];
    const finished = once(office,'task-finished',{signal:AbortSignal.timeout(3000)});
    const completion = value(await call('office_worker_complete',{...args,taskId:'terminal-job',key:'terminal-failure',status:'failed',result:failure},endpoint));
    await finished;
    const task = repo.getTask('terminal-job')!;
    assert.equal(task.agentId,'nhang');
    assert.equal(task.status,'failed');
    assert.equal(task.result,completion.result);
    assert.equal(task.error,completion.result);
    assert.equal(failover.mock.callCount(),0);
    assert.equal(defer.mock.callCount(),0);
    const events = db.prepare("SELECT text FROM events WHERE task_id='terminal-job' AND kind='error'").all();
    assert(events.some(row => String(row.text).includes('Peer worker reported failure')));
    assert.equal(completion.result,'quota exceeded [REDACTED] [REDACTED] Bearer [REDACTED] [REDACTED]');
    const receipt = db.prepare("SELECT response FROM mcp_oauth_write_receipts WHERE key='terminal-failure'").get();
    for (const secret of secrets) assert(!JSON.stringify([task,events,receipt,completion]).includes(secret));
  });

  await t.test('busy nhang publishes persisted assignment before adapter execution',async tt => {
    const { Office } = await import('../src/office.ts');
    const { channel } = await import('node:diagnostics_channel');
    const office = Object.assign(Object.create(Office.prototype), {
      queue:[], running:new Map([['nhang',{task:{id:'blocked-production-task'}}]]), status:new Map(),
    });
    tt.mock.method(office,'pump',() => {});
    tt.mock.method(office,'emitEvent',() => {});
    db.exec("UPDATE agents SET provider='external-worker' WHERE id='nhang'");
    tt.after(() => db.exec("UPDATE agents SET provider='fixture' WHERE id='nhang'"));
    const seen:any[] = [];
    const jobs = channel('office.external-worker.assigned');
    const onTask = (data:any) => {
      assert.equal(repo.getTask(data.taskId)?.status,'queued');
      seen.push(data);
    };
    jobs.subscribe(onTask); tt.after(() => jobs.unsubscribe(onTask));
    const task = office.assignTask('nhang',NHANG_MANDATORY_PROMPT + '\nACK', 'mcp-bridge',undefined,[],{projectId:'alpha',dispatchKey:'busy-nhang-notify'});
    const repeated = office.assignTask('nhang',NHANG_MANDATORY_PROMPT + '\nACK', 'mcp-bridge',undefined,[],{projectId:'alpha',dispatchKey:'busy-nhang-notify'});
    assert.equal(repeated.id,task.id);
    assert.equal(office.queue.length,1);
    await Promise.resolve();
    assert.deepEqual(seen,[{db,agentId:'nhang',projectId:'alpha',taskId:task.id}]);
    assert.equal(office.running.get('nhang')?.task.id,'blocked-production-task');
    assert.equal(repo.getTask(task.id)?.status,'queued');
    db.prepare('DELETE FROM tasks WHERE id=?').run(task.id);
  });

  await t.test('OAuth lease admission and ACK-only boundary deny W1 read, claim and completion',async tt => {
    const {ExternalWorkerLeases}=await import('../src/externalWorkerLeases.ts');
    const leases=new ExternalWorkerLeases(db,['nhang']);
    db.exec("UPDATE agents SET provider='external-worker' WHERE id='nhang'");
    for(const id of ['lease-ack','lease-w1']) db.prepare("INSERT INTO tasks(id,agent_id,project_id,prompt,status,created_at) VALUES(?,'nhang','alpha',?,'queued',1)").run(id,NHANG_MANDATORY_PROMPT);
    tt.after(()=>{db.exec("DELETE FROM external_worker_leases; DELETE FROM external_worker_outbox; DELETE FROM events WHERE task_id IN ('lease-ack','lease-w1'); DELETE FROM tasks WHERE id IN ('lease-ack','lease-w1'); UPDATE agents SET provider='fixture' WHERE id='nhang'");});
    const endpoint=await listen({MCP_OAUTH_EXTENDED_READS:'true',MCP_OAUTH_COMMUNICATION_ENABLED:'true',MCP_OAUTH_WRITES_ENABLED:'true',MCP_OAUTH_TASK_IDS:'lease-ack'},true,{leases} as any);
    const args={projectId:'alpha',taskId:'lease-ack',key:'lease-claim-key'};
    const inbox=value(await call('office_worker_inbox',{projectId:'alpha'},endpoint));
    assert.deepEqual(inbox.map((r:any)=>r.taskId),['lease-ack']);
    for(const name of ['office_get_task','office_worker_claim','office_worker_complete']) {
      const extra=name==='office_worker_complete'?{status:'done',result:'OK'}:{};
      assert.equal((await call(name,{...(name==='office_get_task'?{projectId:'alpha'}:args),...extra,taskId:'lease-w1'},endpoint)).status,403);
    }
    assert.equal((await call('office_worker_complete',{...args,status:'done',result:'OK'},endpoint)).status,409);
    const lease=value(await call('office_worker_claim',args,endpoint));
    assert.deepEqual(value(await call('office_worker_claim',args,endpoint)),lease);
    const finish={...args,leaseId:lease.leaseId,fence:lease.fence,status:'done',result:'OK'};
    assert.equal(value(await call('office_worker_complete',finish,endpoint)).result,'OK');
    const reconnected=await listen({MCP_OAUTH_EXTENDED_READS:'true',MCP_OAUTH_COMMUNICATION_ENABLED:'true',MCP_OAUTH_WRITES_ENABLED:'true',MCP_OAUTH_TASK_IDS:'lease-ack'},true,{leases} as any);
    assert.equal(value(await call('office_worker_complete',{...finish,key:'another-complete-key'},reconnected)).result,'OK');
    assert.equal(repo.getTask('lease-w1')?.status,'queued');
  });

  await t.test('durable outbox waits for subscription and suppresses repeat wakes without executing',async tt=>{
    const {ExternalWorkerLeases}=await import('../src/externalWorkerLeases.ts');
    const {channel}=await import('node:diagnostics_channel');
    const leases=new ExternalWorkerLeases(db,['nhang']);
    db.exec("UPDATE agents SET provider='external-worker' WHERE id='nhang'");
    db.prepare("INSERT INTO tasks(id,agent_id,project_id,prompt,status,created_at) VALUES('outbox-ack','nhang','alpha',?,'queued',1)").run(NHANG_MANDATORY_PROMPT);
    const flags={MCP_OAUTH_COMMUNICATION_ENABLED:'true',MCP_OAUTH_WRITES_ENABLED:'true',MCP_OAUTH_TASK_IDS:'outbox-ack'};
    const policy=new McpOAuthPolicy(loadOAuthPolicyConfig({...env,...flags}));
    const notices=new EventEmitter(),received:any[]=[], secret=randomBytes(32);
    const events=new McpOAuthEvents(db,policy,config,{MCP_OAUTH_EVENTS_VAULT_HEX:randomBytes(32).toString('hex')},e=>notices.emit(String(e.result),e),()=>true,
      async(_url,body,headers)=>{
        const value=JSON.parse(body);
        if(value.type==='verification')return {status:200,body:JSON.stringify({challenge:value.challenge})};
        assert.equal(headers['webhook-signature'],'v1,'+createHmac('sha256',secret).update([headers['webhook-id'],headers['webhook-timestamp'],body].join('.')).digest('base64'));
        received.push(value);return {status:200,body:''};
      },leases);
    leases.enqueue('outbox-ack');
    const missing=once(notices,'no_active_subscription',{signal:AbortSignal.timeout(2000)});
    const stop=events.watch();tt.after(()=>{stop();db.exec("DELETE FROM external_worker_outbox; DELETE FROM tasks WHERE id='outbox-ack'; DELETE FROM mcp_oauth_event_subscriptions; UPDATE agents SET provider='fixture' WHERE id='nhang'");});
    await missing;
    let messageDispatches = 0;
    notices.on('no_active_subscription', event => {
      if (event.name === 'office.message.created') messageDispatches++;
    });
    channel('office.hub.message-stored').publish({
      db, projectId: 'alpha', senderId: 'nhang', recipientIds: ['nhang'], messageId: 'unscoped-message',
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(messageDispatches, 0, 'an ACK-only grant cannot wake the worker for a message');
    const endpoint=await listen(flags,true,{events,leases} as any);
    const delivered=once(notices,'delivered_2xx',{signal:AbortSignal.timeout(2000)});
    result(await rpc('events/subscribe',{name:'office.task.assigned',arguments:{projectId:'alpha',agentId:'nhang'},delivery:{mode:'webhook',url:'https://receiver.invalid',secret:'whsec_'+secret.toString('base64')}},endpoint));
    await delivered;await new Promise(r=>setImmediate(r));
    assert.equal(repo.getTask('outbox-ack')?.status,'queued');
    assert.equal(db.prepare("SELECT state FROM external_worker_outbox WHERE task_id='outbox-ack'").get()!.state,'notified');
    channel('office.external-worker.capacity').publish({db});
    await new Promise(r=>setImmediate(r));
    assert.equal(received.length,1);
    assert.equal(repo.getTask('outbox-ack')?.status,'queued');
  });

  await t.test('managed worker never starts adapter through pump or legacy claim',async tt=>{
    const {Office}=await import('../src/office.ts');
    const {ExternalWorkerLeases}=await import('../src/externalWorkerLeases.ts');
    const leases=new ExternalWorkerLeases(db,['nhang']);
    db.exec("UPDATE agents SET provider='external-worker' WHERE id='nhang'");
    db.prepare("INSERT INTO tasks(id,agent_id,project_id,prompt,status,created_at) VALUES('scheduler-ack','nhang','alpha',?,'queued',1)").run(NHANG_MANDATORY_PROMPT);
    const office:any=Object.assign(Object.create(Office.prototype),{externalLeases:leases,queue:[repo.getTask('scheduler-ack')],running:new Map(),status:new Map(),cooldowns:new Map(),quotaGuardian:{canDispatch:()=>({allowed:true})}});
    const execute=tt.mock.method(office,'execute',async()=>{});
    office.pump();assert.equal(execute.mock.callCount(),0);assert.equal(office.queue.length,1);
    await assert.rejects(()=>office.claimExternalWorkerTask('scheduler-ack','nhang'),/lease claim/);
    assert.equal(repo.getTask('scheduler-ack')?.status,'queued');
    db.exec("DELETE FROM tasks WHERE id='scheduler-ack'; UPDATE agents SET provider='fixture' WHERE id='nhang'");
  });

  await t.test('Events requires a provisioned 32-byte hexadecimal vault key',() => {
    const policy = new McpOAuthPolicy(loadOAuthPolicyConfig(env));
    for (const key of [undefined,'','0'.repeat(63),'0'.repeat(65),'z'.repeat(64)]) {
      assert.throws(() => new McpOAuthEvents(db,policy,config,{MCP_OAUTH_EVENTS_ENABLED:'true',MCP_OAUTH_EVENTS_VAULT_HEX:key},
        () => {},() => true),/MCP_OAUTH_EVENTS_VAULT_HEX/);
    }
  });

  await t.test('production webhook transport rejects non-public addresses before connection',async () => {
    const flags = { MCP_OAUTH_COMMUNICATION_ENABLED:'true' };
    const policy = new McpOAuthPolicy(loadOAuthPolicyConfig({...env,...flags}));
    const events = new McpOAuthEvents(db,policy,config,{MCP_OAUTH_EVENTS_VAULT_HEX:randomBytes(32).toString('hex')},e => audit.push(e),() => true);
    const endpoint = await listen(flags,true,{events});
    const secret = 'whsec_' + randomBytes(32).toString('base64');
    for (const host of ['127.0.0.1','[::1]','169.254.1.1','[fe80::1]']) {
      const r = await rpc('events/subscribe',{name:'office.task.assigned',arguments:{projectId:'alpha',agentId:'nhang'},
        delivery:{mode:'webhook',url:'https://'+host,secret}},endpoint);
      assert.equal(JSON.parse(r.text).error.code,-32015);
    }
    assert.equal(db.prepare('SELECT COUNT(*) n FROM mcp_oauth_event_subscriptions').get()!.n,0);
  });


  await t.test('signed task assignment, self-scoped worker completion and subscription lifecycle',async tt => {
    const flags = { MCP_OAUTH_COMMUNICATION_ENABLED:'true',MCP_OAUTH_WRITES_ENABLED:'true' };
    const policy = new McpOAuthPolicy(loadOAuthPolicyConfig({...env,...flags}));
    const secret = randomBytes(32);
    const hookSecret = 'whsec_' + secret.toString('base64');
    const receipts: Array<{ body:any; id:string; sub:string }> = [];
    const notifications = new EventEmitter();
    const onAudit = (e:Record<string,unknown>) => {
      audit.push(e); notifications.emit(String(e.result),e);
    };
    let responseStatus = 200;
    let attempt = 0;
    let echoChallenge = true;
    const callback = createServer(async (req,res) => {
      const chunks:Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString();
      const id = String(req.headers['webhook-id']), ts = String(req.headers['webhook-timestamp']);
      assert.equal(req.method,'POST'); assert.match(ts,/^\d+$/);
      assert.equal(req.headers['webhook-signature'],'v1,' + createHmac('sha256',secret).update([id,ts,raw].join('.')).digest('base64'));
      const body = JSON.parse(raw);
      receipts.push({ body,id,sub:String(req.headers['x-mcp-subscription-id']) });
      if (body.type === 'verification') return res.end(JSON.stringify({challenge:echoChallenge ? body.challenge : 'incorrect'}));
      assert.equal(body.eventId,id);
      res.writeHead(attempt++ === 0 ? 503 : responseStatus).end();
    }).listen(0,'127.0.0.1');
    await once(callback,'listening');
    tt.after(() => new Promise<void>(r => callback.close(() => r())));
    const addr = callback.address(); assert(addr && typeof addr !== 'string');
    const transport: NonNullable<ConstructorParameters<typeof McpOAuthEvents>[6]> = async (url,body,headers) => {
      assert.equal(url.origin,'https://receiver.invalid');
      const res = await fetch('http://127.0.0.1:' + addr.port + url.pathname,{method:'POST',body,headers,redirect:'error',signal:AbortSignal.timeout(10000)});
      return {status:res.status,body:await res.text()};
    };
    const vault = { MCP_OAUTH_EVENTS_VAULT_HEX:randomBytes(32).toString('hex'), MCP_OAUTH_EVENTS_ALLOWED_CALLBACK_HOSTS:'receiver.invalid' };
    const events = new McpOAuthEvents(db,policy,config,vault,onAudit,() => true,transport);
    const stop = events.watch(); tt.after(stop);
    const endpoint = await listen(flags,true,{events});
    const deniedEndpoint = await listen({MCP_OAUTH_COMMUNICATION_ENABLED:'true'},true,{events});
    const subscribed = { name:'office.task.assigned',arguments:{projectId:'alpha',agentId:'nhang'},
      delivery:{mode:'webhook',url:'https://receiver.invalid/assigned',secret:hookSecret},cursor:null };
    const send = (method:string,params:unknown={}) => rpc(method,params,endpoint);
    for (const method of ['initialize','server/discover']) {
      assert.deepEqual(result(await send(method,{protocolVersion:'2026-07-28'})).capabilities,{tools:{},events:{}});
    }
    assert.equal(result(await send('initialize',{protocolVersion:'2026-07-28'})).protocolVersion,'2026-07-28');
    assert(result(await send('server/discover')).supportedVersions.includes('2026-07-28'));
    assert.deepEqual(result(await send('events/list')).events.map((e:any) => e.name),['office.task.assigned','office.message.created']);
    assert.equal(JSON.parse((await rpc('events/list',{},minimal)).text).error.code,-32601);
    assert.equal((await rpc('events/list',{},endpoint,{authorization:'Bearer '+await token({permissions:['office:read']})})).status,403);
    for (const change of [{arguments:{projectId:'beta',agentId:'nhang'}},{arguments:{projectId:'alpha',agentId:'writer'}},
      {delivery:{...subscribed.delivery,mode:'poll'}},{delivery:{...subscribed.delivery,secret:'short'}},
      {delivery:{...subscribed.delivery,url:'http://receiver.invalid'}},{delivery:{...subscribed.delivery,url:'https://unapproved.invalid'}}]) {
      assert([400,403].includes((await send('events/subscribe',{...subscribed,...change})).status));
    }
    for (const invalid of [hookSecret.slice(0,-1), hookSecret + '=']) {
      assert.equal((await send('events/subscribe',{...subscribed,delivery:{...subscribed.delivery,secret:invalid}})).status,400);
    }
    assert.equal(receipts.length,0);
    const unsub = { ...subscribed, delivery:{mode:'webhook',url:subscribed.delivery.url} };
    echoChallenge = false;
    assert.equal(JSON.parse((await send('events/subscribe',subscribed)).text).error.code,-32015);
    assert.equal(db.prepare('SELECT count(*) n FROM mcp_oauth_event_subscriptions').get()!.n,0);
    echoChallenge = true;
    const sub = result(await send('events/subscribe',subscribed));
    assert(sub.id); assert.notEqual(receipts[0].body.challenge,receipts[1].body.challenge);
    assert.equal(receipts[1].sub,sub.id);
    assert.deepEqual(result(await send('events/subscribe',subscribed)),sub);
    assert.equal(receipts.length,2);
    const row = db.prepare('SELECT sealed FROM mcp_oauth_event_subscriptions WHERE id=?').get(sub.id)!;
    assert(!Buffer.from(row.sealed as Uint8Array).includes(secret));

    // Reopen a file-backed snapshot with the same identity and vault, without resubscribing.
    const { DatabaseSync, backup } = await import('node:sqlite');
    db.prepare("INSERT INTO tasks(id,project_id,agent_id,prompt,status,created_at) VALUES('restart-ack','alpha','nhang',?,'queued',1)").run(NHANG_MANDATORY_PROMPT);
    const restoredPath = resolve(temp,'restored-events.db');
    await backup(db,restoredPath);
    const restoredDb = new DatabaseSync(restoredPath);
    let restoredPosts = 0;
    try {
      const restoredEvents = new McpOAuthEvents(restoredDb,policy,config,vault,onAudit,() => true,async (_url,raw,headers) => {
        restoredPosts++;
        assert.equal(headers['webhook-signature'],'v1,' + createHmac('sha256',secret).update([headers['webhook-id'],headers['webhook-timestamp'],raw].join('.')).digest('base64'));
        return {status:200,body:''};
      });
      await restoredEvents.deliver('office.task.assigned',{projectId:'alpha',agentId:'nhang',taskId:'restart-ack'});
      assert.equal(restoredPosts,1);
    } finally { restoredDb.close(); }
    db.prepare("DELETE FROM tasks WHERE id='restart-ack'").run();

    const { externalWorkerAdapter, findActiveExternalJob } = await import('../src/adapters/externalWorker.ts');
    const put = (id:string,project:string,prompt:string) => db.prepare(
      "INSERT INTO tasks(id,project_id,agent_id,title,prompt,status,created_at) VALUES(?,?,'nhang','Assignment',?,'queued',?)"
    ).run(id,project,prompt,Date.now());
    const controller = new AbortController();
    tt.after(() => controller.abort());
    function enqueue(id:string) {
      const task = repo.getTask(id)!;
      const pending = externalWorkerAdapter.run(repo.getAgent('nhang')!,task.prompt,{
        task,workspace:temp,signal:controller.signal,project:null,setStatus:() => {},emit:() => {},recordOutputFile:() => {},
      } as never);
      // Assignment now belongs to Office.assignTask, not adapter startup.
      void import('node:diagnostics_channel').then(({channel}) => channel('office.external-worker.assigned').publish({ db,agentId:'nhang',projectId:task.projectId,taskId:id}));
      return pending;
    }
    const done = { projectId:'alpha',taskId:'assigned-job',key:'complete-assigned',status:'done',result:' OK ' };
    put('assigned-job','alpha',process.env.MCP_TOKEN! + ' ' + 'x'.repeat(2100));
    put('another-project','beta','private beta');
    const delivered = once(notifications,'delivered_2xx',{signal:AbortSignal.timeout(5000)});
    const running = enqueue(done.taskId);
    const [outcome] = await delivered;
    assert.equal(outcome.taskId,done.taskId);
    assert.equal(receipts.length,4);
    assert.equal(receipts[2].id,receipts[3].id);
    assert.equal(receipts[3].sub,sub.id);
    assert.deepEqual(receipts[3].body.data,{ projectId:'alpha',agentId:'nhang',taskId:done.taskId });
    const jobPrompt = findActiveExternalJob(done.taskId)!.prompt;
    assert.equal(hasNhangPromptPrefix(jobPrompt), true);
    assert.equal(jobPrompt.split(NHANG_MANDATORY_PROMPT).length - 1, 1);
    const inbox = value(await call('office_worker_inbox',{ projectId:'alpha' },endpoint));
    assert.deepEqual(inbox.map((row:any) => row.taskId),[done.taskId]);
    assert.deepEqual(Object.keys(inbox[0]).sort(),['assignedBy','claimedAt','createdAt','projectId','prompt','status','taskId','title']);
    assert.equal(inbox[0].assignedBy,null);
    assert.equal(inbox[0].prompt.length,2000); assert.equal(hasNhangPromptPrefix(inbox[0].prompt),true); assert.match(inbox[0].prompt,/\n\n\[REDACTED\]/);
    assert.equal((await call('office_worker_inbox',{projectId:'beta'},endpoint)).status,403);
    assert.equal((await call('office_worker_complete',done,deniedEndpoint)).status,403);
    readOnly = true;
    try { assert.equal((await call('office_worker_complete',done,endpoint)).status,403); } finally { readOnly=false; }
    for (const taskId of ['mine','another-project','assigned']) assert.equal((await call('office_worker_complete',{...done,taskId},endpoint)).status,403);
    const completed = value(await call('office_worker_complete',done,endpoint));
    assert.equal(await running,'OK');
    assert.deepEqual({...db.prepare('SELECT status,result FROM tasks WHERE id=?').get(done.taskId)}, {status:'done',result:'OK'});
    assert.deepEqual(value(await call('office_worker_complete',done,endpoint)),completed);
    assert.equal((await call('office_worker_complete',{...done,result:'changed'},endpoint)).status,409);
    assert.deepEqual(result(await send('events/unsubscribe',unsub)),{});
    assert.deepEqual(result(await send('events/unsubscribe',unsub)),{});
    put('no-subscriber','alpha','next');
    const absent = once(notifications,'no_active_subscription',{signal:AbortSignal.timeout(2000)});
    const unobserved = enqueue('no-subscriber');
    assert.equal((await absent)[0].taskId,'no-subscriber');
    const fresh = await listen(flags);
    value(await call('office_worker_complete',{...done,taskId:'no-subscriber',key:'complete-next'},fresh));
    assert.equal(await unobserved,'OK');
    assert.equal(receipts.length,4);

    const msgSub = { ...subscribed,name:'office.message.created',arguments:{projectId:'alpha',recipientId:'nhang'} };
    const msgId = result(await send('events/subscribe',msgSub)).id;
    responseStatus = 410;
    const gone = once(notifications,'delivery_failed',{signal:AbortSignal.timeout(2000)});
    const old = await listen({...flags,MCP_OAUTH_EXTENDED_READS:'true'});
    const note = value(await call('office_communication_send',{projectId:'alpha',key:'message-event',recipientId:'nhang',content:'hello'},old));
    assert.equal((await gone)[0].subscriptionId,msgId);
    assert.deepEqual(receipts.at(-1)!.body.data,{ projectId:'alpha',recipientId:'nhang',messageId:note.id });
    assert.equal(db.prepare('SELECT id FROM mcp_oauth_event_subscriptions WHERE id=?').get(msgId),undefined);
    assert(!JSON.stringify(audit).includes(hookSecret));
  });

  await t.test('trusted assignedBy exposure and server-routed office_worker_ack', async () => {
    const flags = { MCP_OAUTH_EXTENDED_READS:'true', MCP_OAUTH_WRITES_ENABLED:'true', MCP_OAUTH_COMMUNICATION_ENABLED:'true' };
    const endpoint = await listen(flags);
    db.exec(`INSERT INTO tasks(id,project_id,agent_id,from_agent_id,title,prompt,status,created_at) VALUES
      ('ack-trusted','alpha','nhang','writer','[PING E2E] Trusted','Ping body','queued',50),
      ('ack-untrusted','alpha','nhang','other','[PING E2E] Untrusted','Ping body','queued',51),
      ('ack-owner','alpha','nhang','owner','[PING E2E] Owner','Ping body','queued',52),
      ('ack-closed','alpha','nhang','writer','[PING E2E] Closed','Ping body','done',53);`);
    const inbox = value(await call('office_worker_inbox',{ projectId:'alpha' },endpoint));
    const byId = Object.fromEntries(inbox.map((r:any) => [r.taskId, r]));
    assert.equal(byId['ack-trusted'].assignedBy, 'writer');
    assert.equal(byId['ack-untrusted'].assignedBy, null);
    assert.equal(byId['ack-owner'].assignedBy, null);
    assert.equal(value(await call('office_get_task',{ projectId:'alpha', taskId:'ack-trusted' },endpoint)).assignedBy, 'writer');
    assert.equal(value(await call('office_get_task',{ projectId:'alpha', taskId:'ack-untrusted' },endpoint)).assignedBy, null);

    // Server-routed ACK delivers to trusted assigner without claiming or completing the task.
    const ackArgs = { projectId:'alpha', taskId:'ack-trusted', key:'ack-key-01', note:'Received at 15:45 ICT' };
    const ack = value(await call('office_worker_ack', ackArgs, endpoint));
    assert.equal(ack.taskId, 'ack-trusted');
    assert.equal(ack.assignedBy, 'writer');
    assert.equal(ack.acknowledgedBy, 'nhang');
    assert.equal(ack.status, 'queued');
    assert.equal(ack.dispatch, false);
    assert.equal(db.prepare('SELECT status FROM tasks WHERE id=?').get('ack-trusted')!.status, 'queued');
    // Idempotent replay with same key & note.
    assert.equal(value(await call('office_worker_ack', ackArgs, endpoint)).duplicate, true);
    // Verify Comm Hub stored message addressed to writer with taskId linked.
    const feed = value(await call('office_communication_feed', { projectId:'alpha', limit:20 }, endpoint));
    const ackMsg = feed.find((m:any) => m.id === ack.id);
    assert(ackMsg);
    assert.equal(ackMsg.senderId, 'nhang');
    assert.deepEqual(ackMsg.recipientIds, ['writer']);
    assert.equal(ackMsg.content, 'Received at 15:45 ICT');
    assert.equal(db.prepare('SELECT task_id FROM events WHERE id=?').get(Number(String(ack.id).split(':')[1]))!.task_id, 'ack-trusted');

    // Reject untrusted/missing assigner, closed tasks, non-owned tasks, and readOnly mode.
    assert.equal((await call('office_worker_ack', { projectId:'alpha', taskId:'ack-untrusted', key:'ack-key-02' }, endpoint)).status, 409);
    assert.equal((await call('office_worker_ack', { projectId:'alpha', taskId:'ack-owner', key:'ack-key-03' }, endpoint)).status, 409);
    assert.equal((await call('office_worker_ack', { projectId:'alpha', taskId:'ack-closed', key:'ack-key-04' }, endpoint)).status, 409);
    assert.equal((await call('office_worker_ack', { projectId:'alpha', taskId:'mine', key:'ack-key-05' }, endpoint)).status, 403);
    readOnly = true;
    try {
      assert.equal((await call('office_worker_ack', { projectId:'alpha', taskId:'ack-trusted', key:'ack-key-06' }, endpoint)).status, 403);
    } finally { readOnly = false; }
  });


  await t.test('release inspection permits only an untracked top-level .worktrees directory', tt => {
    const {cwd,git,sha} = releaseFixture(tt);
    db.exec(`CREATE TABLE mcp_oauth_events_release_gate (
      id INTEGER PRIMARY KEY CHECK (id = 1), commit_sha TEXT NOT NULL, approved_by TEXT NOT NULL,
      approved_at INTEGER NOT NULL, note TEXT NOT NULL)`);
    db.prepare("INSERT INTO mcp_oauth_events_release_gate VALUES (1,?,'owner',0,'old approval')").run(sha);
    const gate = new McpOAuthEventsGate(db,{...trust,cwd,secureHubActive:false,secureHubApproved:() => false});
    const migrated = gate.status();
    assert.deepEqual(migrated,{approved:false,clean:true,runningCommitSha:sha,approvedCommitSha:null,
      approvedBy:null,approvedAt:null,secureHubActive:false});
    approveRelease(gate,sha);
    mkdirSync(resolve(cwd,'.worktrees'));
    writeFileSync(resolve(cwd,'.worktrees/fixture'),'other workspace');
    writeFileSync(resolve(cwd,'.env'),'FIXTURE=true');
    writeFileSync(resolve(cwd,'.viewer-daemon.lock'),'fixture');
    mkdirSync(resolve(cwd,'.viewer-publish'));
    writeFileSync(resolve(cwd,'.viewer-publish/shadow.mjs'),'fixture');
    assert.deepEqual(inspectGitReleaseState(cwd),{commitSha:sha,clean:true});
    assert.equal(gate.isApproved(),true);
    const dirty = () => {
      assert.deepEqual(inspectGitReleaseState(cwd),{commitSha:sha,clean:false});
      assert.throws(() => approveRelease(gate,sha),/clean running commit/);
      assert.equal(gate.isApproved(),false);
    };
    git('config','status.showUntrackedFiles','no');
    for (const path of ['src/new.ts','foo.txt']) {
      writeFileSync(resolve(cwd,path),'new'); dirty(); rmSync(resolve(cwd,path));
    }
    writeFileSync(resolve(cwd,'src/server.ts'),'dirty'); dirty();
    git('add','src/server.ts'); dirty();
    git('restore','--source=HEAD','--staged','--worktree','src/server.ts');
    rmSync(resolve(cwd,'src/server.ts')); dirty();
    git('restore','src/server.ts');
    git('add','-f','.worktrees/fixture');
    git('commit','-qm','tracked worktree fixture');
    assert.equal(inspectGitReleaseState(cwd).clean,false);
    assert.equal(inspectGitReleaseState(resolve(cwd,'missing')).clean,false);
    gate.revoke('owner');
  });

  await t.test('offline CLI approval matches the verifier with SPKI base64 and PEM trust anchors', tt => {
    const {cwd,sha} = releaseFixture(tt);
    const dir = mkdtempSync(resolve(tmpdir(),'offline-events-test-'));
    tt.after(() => rmSync(dir,{recursive:true,force:true}));
    const key = resolve(dir,'fixture.pem');
    const cli = (...args:string[]) => execFileSync(process.execPath,
      ['--import','tsx','scripts/sign-oauth-events-approval.ts',...args],
      {cwd:original,encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe']}).trim();
    assert.throws(() => cli('--keygen','--key',resolve(cwd,'private.pem')));
    const der = cli('--keygen','--key',key);
    assert.throws(() => cli('--keygen','--key',key));
    const {payload,signature} = JSON.parse(cli('--sign','--key',key,'--sha',sha,
      '--resource',trust.resourceUrl,'--ttl-hours','2'));
    assert.equal(payload.expiresAt-payload.issuedAt,2*3_600_000);
    tt.mock.method(Date,'now',() => payload.issuedAt);
    for (const approverPublicKey of [der,`-----BEGIN PUBLIC KEY-----\n${der}\n-----END PUBLIC KEY-----`]) {
      const gate = new McpOAuthEventsGate(db,{...trust,cwd,approverPublicKey,secureHubActive:false,secureHubApproved:() => false});
      gate.approve(payload,signature);
      assert.equal(gate.isApproved(),true);
      gate.revoke('owner');
    }
  });

  async function gateDashboard(tt:TestContext, gate:McpOAuthEventsGate) {
    const { OfficeOrchestration } = await import('../src/orchestration/officeBridge.ts');
    const ownerToken = randomBytes(24).toString('hex');
    const owner = Object.assign(Object.create(OfficeOrchestration.prototype),{ownerToken}) as InstanceType<typeof OfficeOrchestration>;
    const api = express.Router();
    mountMcpOAuthEventsGate(api,gate,req => owner.isOwner(req));
    const app = express().use(express.json()).use('/api',api);
    const server = app.listen(0,'127.0.0.1');
    await once(server,'listening');
    tt.after(() => new Promise<void>(done => server.close(() => done())));
    const dashboard = httpClient(server);
    const path = '/api/mcp-oauth/events-gate';
    const send = (method:string, headers:Record<string,string>, body?:unknown) =>
      dashboard(path,method,headers,body === undefined ? undefined : JSON.stringify(body));
    return {path,send,valid:{'x-owner-token':ownerToken}};
  }

  await t.test('only a loopback Owner can inspect, approve or revoke the dashboard Events gate', async tt => {
    const {cwd,sha} = releaseFixture(tt);
    const gate = new McpOAuthEventsGate(db,{...trust,cwd,secureHubActive:false,secureHubApproved:() => false});
    const {path,send,valid} = await gateDashboard(tt,gate);
    for (const method of ['GET','POST','DELETE']) {
      for (const headers of [{}, {'x-owner-token':'incorrect'}, {...valid,host:'office.invalid'}, {...valid,'x-forwarded-for':'192.0.2.1'}] as Record<string,string>[])
        assert.equal((await send(method,headers)).status,403);
      assert.equal((await minimal(path,method,valid)).status,404);
    }
    const approval = signed(sha);
    for (const body of [{commitSha:sha}, {...approval,signature:'forged'},signed('c'.repeat(40)),
      signed(sha,{resourceUrl:trust.resourceUrl+'other'}),signed(sha,{},generateKeyPairSync('ed25519').privateKey)]) {
      assert.equal((await send('POST',valid,body)).status,403);
      assert.equal(gate.isApproved(),false);
    }
    assert.equal((await send('POST',valid,approval)).status,200);
    assert.equal(JSON.parse((await send('GET',valid)).text).approvedCommitSha,sha);
    assert.equal((await send('DELETE',{})).status,403);
    assert.equal(gate.isApproved(),true);
    assert.equal((await send('DELETE',valid)).status,204);
    assert.equal(gate.isApproved(),false);
  });

  await t.test('webhook challenges, deliveries and retries require the running SHA and any active Secure Hub gate',async tt => {
    const {cwd,git,sha} = releaseFixture(tt);
    const flags = {MCP_OAUTH_COMMUNICATION_ENABLED:'true'};
    const policy = new McpOAuthPolicy(loadOAuthPolicyConfig({...env,...flags}));
    const vault = {MCP_OAUTH_EVENTS_VAULT_HEX:randomBytes(32).toString('hex')};
    const release = {enabled:true,remoteEnabled:true,clean:true,commitSha:sha,origins:['https://office.invalid'],masterKey:randomBytes(32)};
    const disabled = createHubRuntime(express(),db,{...release,enabled:false});
    const hubRuntime = createHubRuntime(express(),db,release);
    const security = hubRuntime.security!;
    const owner = await security.bootstrapOwner('owner',randomBytes(24).toString('hex'));
    const approve = (commitSha:string) => security.approveRemoteGate({id:owner.id,type:'owner'},{
      confirm:'ENABLE VERIFIED REMOTE ACCESS',commitSha,backupDigest:'b'.repeat(64),
      securityReview:'fixture review',upstreamResolution:'fixture upstream',httpsEvidence:'fixture HTTPS',
    });
    let posts = 0;
    let onDelivery: () => number | Promise<number> = () => 204;
    const transport: NonNullable<ConstructorParameters<typeof McpOAuthEvents>[6]> = async (_url,raw) => {
      posts++;
      const body = JSON.parse(raw);
      if (body.type === 'verification') return {status:200,body:JSON.stringify({challenge:body.challenge})};
      return {status:await onDelivery(),body:''};
    };
    const gateFor = (runtime:typeof hubRuntime) => new McpOAuthEventsGate(db,{
      ...trust,cwd,secureHubActive:!!runtime.security,secureHubApproved:runtime.oauthOutboundAllowed,
    });
    const standalone = gateFor(disabled), combined = gateFor(hubRuntime);
    const dashboard = await gateDashboard(tt,standalone);
    const eventsFor = (gate:McpOAuthEventsGate) => new McpOAuthEvents(db,policy,config,vault,e => audit.push(e),() => gate.isApproved(),transport);
    const events = eventsFor(combined), disabledEvents = eventsFor(standalone);
    const endpoint = await listen(flags,true,{events});
    const disabledEndpoint = await listen(flags,true,{events:disabledEvents});
    const sub = {name:'office.task.assigned',arguments:{agentId:'nhang',projectId:'alpha'},
      delivery:{mode:'webhook',url:'https://receiver.invalid/retry',secret:'whsec_'+randomBytes(32).toString('base64')}};
    for (const [runtime,listener] of [[disabled,disabledEndpoint],[hubRuntime,endpoint]] as const) {
      assert.equal(runtime.oauthOutboundAllowed(),false);
      const response = await rpc('events/subscribe',sub,listener);
      assert.deepEqual(JSON.parse(response.text).error,{
        code:-32015,message:'Callback verification failed',data:{reason:'challenge_failed'},
      });
      assert.equal(posts,0);
    }
    assert.throws(() => approveRelease(standalone,'c'.repeat(40)),/running commit/);
    assert.equal((await dashboard.send('POST',dashboard.valid,signed(sha))).status,200);
    assert.equal(JSON.parse((await rpc('events/subscribe',sub,endpoint)).text).error.data.reason,'challenge_failed');
    assert.equal(posts,0);
    assert(result(await rpc('events/subscribe',sub,disabledEndpoint)).id);
    approve(release.commitSha);
    assert.equal(hubRuntime.oauthOutboundAllowed(),true);
    assert.equal(disabled.oauthOutboundAllowed(),false);
    for (const change of [{remoteEnabled:false},{clean:false},{commitSha:'c'.repeat(40)}])
      assert.equal(createHubRuntime(express(),db,{...release,...change}).oauthOutboundAllowed(),false);
    assert(result(await rpc('events/subscribe',sub,endpoint)).id);
    const messageSub = {...sub,name:'office.message.created',arguments:{recipientId:'nhang',projectId:'alpha'}};
    const messageId = result(await rpc('events/subscribe',messageSub,endpoint)).id;
    assert(messageId);
    assert.equal(posts,2);
    const taskId = 'retry-job';
    db.prepare("INSERT INTO tasks(id,agent_id,project_id,prompt,status,created_at) VALUES(?,'nhang','alpha',?,'queued',1)").run(taskId, applyNhangPromptPrefix('nhang', 'task'));
    const data = {taskId, agentId:'nhang', projectId:'alpha'};
    standalone.revoke('owner');
    assert.equal(combined.isApproved(),false);
    await disabledEvents.deliver('office.task.assigned',data);
    assert.equal(audit.at(-1)?.result,'remote_gate_closed');
    assert.equal(audit.at(-1)?.taskId,taskId);
    await disabledEvents.deliver('office.message.created',{projectId:'alpha',recipientId:'nhang',messageId:'gate-test'});
    assert.equal(audit.at(-1)?.result,'remote_gate_closed');
    assert.equal(audit.at(-1)?.messageId,'gate-test');
    assert.equal(posts,2);
    db.prepare('DELETE FROM mcp_oauth_event_subscriptions WHERE id=?').run(messageId);
    approveRelease(standalone,sha);
    async function blockedDelivery(gate:McpOAuthEventsGate) {
      const before = posts;
      assert.equal(gate.isApproved(),false);
      await eventsFor(gate).deliver('office.task.assigned',data);
      assert.equal(audit.at(-1)?.result,'remote_gate_closed');
      assert.equal(posts,before);
    }
    for (const approverPublicKey of [undefined,'invalid',generateKeyPairSync('x25519').publicKey.export({format:'pem',type:'spki'}).toString()]) {
      const gate = new McpOAuthEventsGate(db,{...trust,cwd,secureHubActive:false,secureHubApproved:() => true,approverPublicKey});
      assert.throws(() => approveRelease(gate,sha));
      await blockedDelivery(gate);
    }
    const approved = signed(sha);
    const now = Date.now();
    const forged = db.prepare(`INSERT OR REPLACE INTO mcp_oauth_events_release_gate
      (id,commit_sha,approved_by,approved_at,note,payload_json,signature) VALUES(1,?,'owner',?,'',?,?)`);
    for (const entry of [
      {...approved,signature:randomBytes(64).toString('base64')},
      signed(sha,{},generateKeyPairSync('ed25519').privateKey),
      {...approved,payload:{...approved.payload,expiresAt:approved.payload.expiresAt+1}},
      signed(sha,{resourceUrl:trust.resourceUrl.slice(0,-1)}),signed('b'.repeat(40)),
      signed(sha,{issuedAt:now-1000,expiresAt:now}),signed(sha,{issuedAt:now+1}),
      signed(sha,{expiresAt:now+7*86_400_000+1}),signed(sha,{nonce:'short'}),
    ]) {
      forged.run(sha,now,JSON.stringify(entry.payload),entry.signature);
      await blockedDelivery(standalone);
    }
    forged.run(sha,now,'{broken',approved.signature);
    await blockedDelivery(standalone);
    approveRelease(standalone,sha);
    for (const flag of ['assume-unchanged','skip-worktree']) {
      git('update-index','--'+flag,'src/server.ts');
      writeFileSync(resolve(cwd,'src/server.ts'),'suppressed');
      assert.equal(standalone.status().clean,false);
      assert.throws(() => approveRelease(standalone,sha));
      await blockedDelivery(standalone);
      git('update-index','--no-'+flag,'src/server.ts');
      git('restore','src/server.ts');
    }
    for (const name of ['src/hidden.ts','shadow.mjs','shadow\u2028.mjs','shadow.json','.npmrc']) {
      const ignored = resolve(cwd,name);
      writeFileSync(ignored,'ignored');
      assert.deepEqual(inspectGitReleaseState(cwd),{commitSha:sha,clean:false},name);
      assert.throws(() => approveRelease(standalone,sha));
      await blockedDelivery(standalone);
      rmSync(ignored);
    }
    const link = resolve(cwd,'.worktrees');
    const target = mkdtempSync(resolve(temp,'junction-target-'));
    writeFileSync(resolve(target,'fixture'),'external');
    symlinkSync(target,link,process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(standalone.status().clean,false);
    assert.throws(() => approveRelease(standalone,sha));
    await blockedDelivery(standalone);
    rmSync(link);
    writeFileSync(resolve(cwd,'foo.txt'),'dirty');
    await disabledEvents.deliver('office.task.assigned',data);
    assert.equal(audit.at(-1)?.result,'remote_gate_closed');
    assert.equal(posts,2);
    rmSync(resolve(cwd,'foo.txt'));
    await disabledEvents.deliver('office.task.assigned',data);
    assert.equal(audit.at(-1)?.result,'delivered_2xx');
    assert.equal(posts,3);
    for (const reason of ['gate-cleared','different-sha','reassigned','finished']) {
      const before = posts;
      db.prepare("UPDATE tasks SET agent_id='nhang', status='running' WHERE id=?").run(taskId);
      onDelivery = () => {
        if (reason === 'gate-cleared') db.exec('DELETE FROM hub_remote_gate');
        if (reason === 'different-sha') approve('c'.repeat(40));
        if (reason === 'reassigned') db.prepare("UPDATE tasks SET agent_id='writer' WHERE id=?").run(taskId);
        if (reason === 'finished') db.prepare("UPDATE tasks SET status='done' WHERE id=?").run(taskId);
        return 503;
      };
      await events.deliver('office.task.assigned',data);
      assert.equal(posts,before+1);
      const closed = reason === 'gate-cleared' || reason === 'different-sha';
      assert.equal(hubRuntime.oauthOutboundAllowed(),!closed);
      assert.equal(audit.at(-1)?.result,closed ? 'remote_gate_closed' : 'stale_assignment');
      if (closed) approve(release.commitSha);
    }
    db.prepare("UPDATE tasks SET agent_id='nhang', status='running' WHERE id=?").run(taskId);
    for (const reason of ['revoked','new-commit']) {
      const before = posts;
      onDelivery = async () => {
        if (reason === 'revoked') assert.equal((await dashboard.send('DELETE',dashboard.valid)).status,204);
        else git('commit','--allow-empty','-qm','next release');
        return 503;
      };
      await disabledEvents.deliver('office.task.assigned',data);
      assert.equal(posts,before+1);
      assert.equal(audit.at(-1)?.result,'remote_gate_closed');
      if (reason === 'revoked') approveRelease(standalone,sha);
    }
    const restarted = gateFor(disabled);
    assert.equal(restarted.status().runningCommitSha,git('rev-parse','HEAD'));
    assert.equal(restarted.status().approvedCommitSha,sha);
    const before = posts;
    await eventsFor(restarted).deliver('office.task.assigned',data);
    assert.equal(posts,before);
    assert.equal(audit.at(-1)?.result,'remote_gate_closed');
    approveRelease(restarted,git('rev-parse','HEAD'));
    assert.equal(standalone.isApproved(),false);
    restarted.revoke('owner');
  });

  await t.test('delivery slots and pending capacity are shared across Events instances',async () => {
    const flags = {MCP_OAUTH_COMMUNICATION_ENABLED:'true'};
    const policy = new McpOAuthPolicy(loadOAuthPolicyConfig({...env,...flags}));
    const vault = {MCP_OAUTH_EVENTS_VAULT_HEX:randomBytes(32).toString('hex')};
    const release = Promise.withResolvers<void>();
    let active = 0, peak = 0;
    const sent:string[] = [];
    const transport: NonNullable<ConstructorParameters<typeof McpOAuthEvents>[6]> = async (_url,raw) => {
      const body = JSON.parse(raw);
      if (body.type === 'verification') return {status:200,body:JSON.stringify({challenge:body.challenge})};
      sent.push(body.data.messageId);
      peak = Math.max(peak,++active);
      await release.promise;
      active--;
      return {status:204,body:''};
    };
    const instances = [0,1].map(() => new McpOAuthEvents(db,policy,config,vault,e => audit.push(e),() => true,transport));
    const endpoint = await listen(flags,true,{events:instances[0]});
    const sub = {name:'office.message.created',arguments:{recipientId:'nhang',projectId:'alpha'},
      delivery:{mode:'webhook',url:'https://receiver.invalid/bound',secret:'whsec_'+randomBytes(32).toString('base64')}};
    assert(result(await rpc('events/subscribe',sub,endpoint)).id);
    const other = {...sub,delivery:{...sub.delivery,url:'https://receiver.invalid/bound-2'}};
    assert(result(await rpc('events/subscribe',other,endpoint)).id);
    const start = audit.length;
    const jobs = Array.from({length:19},(_,i) => instances[i%2].deliver('office.message.created',{
      projectId:'alpha',recipientId:'nhang',messageId:String(i),
    }));
    try {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(sent.length,4);
      assert.deepEqual(audit.slice(start).filter(e => e.result==='delivery_backpressure').map(e => e.messageId),['18','18']);
    } finally {
      release.resolve();
      await Promise.all(jobs);
    }
    assert.equal(peak,4);
    assert.deepEqual(sent,Array.from({length:36},(_,i) => String(Math.floor(i/2))));
    assert.equal(audit.slice(start).filter(e => e.result==='delivered_2xx').length,36);
  });

  await t.test('tasks assigned or reassigned to nhang enforce mandatory delegation prefix', async () => {
    const baseTask = (id: string, agentId: string, prompt: string, status: 'queued' | 'done' = 'queued') => ({
      id, title: id, projectId: 'alpha', agentId, depth: 0, prompt, status,
      outputFiles: [], toolCalls: 0, accepted: 'pending' as const, createdAt: Date.now(), resumes: 0,
    });
    const {ExternalWorkerLeases} = await import('../src/externalWorkerLeases.ts');
    const outbox = new ExternalWorkerLeases(db,['nhang']);
    for (const commit of [false,true]) {
      db.exec('BEGIN IMMEDIATE');
      repo.insertTaskOnce(baseTask('scoped-dispatch','nhang','Fixture'),'oauth:fixture','fixture-fingerprint');
      outbox.enqueue('scoped-dispatch');
      db.exec(commit ? 'COMMIT' : 'ROLLBACK');
      assert.equal(Boolean(repo.getDispatchReceipt('oauth:fixture')),commit);
      assert.equal(Boolean(repo.getTask('scoped-dispatch')),commit);
      assert.equal(Boolean(db.prepare('SELECT 1 FROM external_worker_outbox WHERE task_id=?').get('scoped-dispatch')),commit);
    }
    // 1. Direct insert for nhang auto-prepends exact clause
    const direct = baseTask('nhang-direct', 'nhang', 'Do alpha task');
    repo.insertTask(direct);
    assert.equal(repo.getTask('nhang-direct')?.prompt, `${NHANG_MANDATORY_PROMPT}\n\nDo alpha task`);
    // 2. Idempotent when already prefixed
    const pre = baseTask('nhang-idempotent', 'nhang', `${NHANG_MANDATORY_PROMPT}\n\nAlready prefixed`);
    repo.insertTask(pre);
    assert.equal(repo.getTask('nhang-idempotent')?.prompt, `${NHANG_MANDATORY_PROMPT}\n\nAlready prefixed`);
    // 3. Reassignment / failover from another agent to nhang persists prefix to SQLite
    const moved = baseTask('nhang-failover', 'writer', 'Original writer prompt');
    repo.insertTask(moved);
    assert.equal(repo.getTask('nhang-failover')?.prompt, 'Original writer prompt');
    moved.agentId = 'nhang';
    repo.updateTask(moved);
    assert.equal(repo.getTask('nhang-failover')?.prompt, `${NHANG_MANDATORY_PROMPT}\n\nOriginal writer prompt`);
    // 3b. Failover dispatch banner + guarded task prompt emits clause once at char 0 while preserving banner
    const { externalWorkerAdapter, findActiveExternalJob, completeExternalJob } = await import('../src/adapters/externalWorker.ts');
    const failoverBanner = '[Auto-Failover Notice] Previous agent (writer) hit a limit/error.\n\n';
    const failoverRun = externalWorkerAdapter.run(repo.getAgent('nhang')!, `${failoverBanner}${moved.prompt}`, {
      workspace: temp, task: moved, project: repo.getProject('alpha'),
      emit: () => {}, setStatus: () => {}, signal: new AbortController().signal,
    });
    const foJobPrompt = findActiveExternalJob('nhang-failover')!.prompt;
    assert.equal(hasNhangPromptPrefix(foJobPrompt), true);
    assert.equal(foJobPrompt.split(NHANG_MANDATORY_PROMPT).length - 1, 1);
    assert(foJobPrompt.includes('[Auto-Failover Notice] Previous agent (writer) hit a limit/error.'));
    assert(foJobPrompt.includes('Original writer prompt'));
    completeExternalJob('nhang-failover', { status: 'done', result: 'ok', terminal: true });
    await failoverRun;
    moved.status = 'queued';
    repo.updateTask(moved);
    // 4. Historical done record for nhang & non-nhang prompts are NOT overwritten by updateTask
    const historical = baseTask('nhang-done-hist', 'nhang', 'Historical result prompt', 'done');
    repo.insertTask(historical);
    assert.equal(repo.getTask('nhang-done-hist')?.prompt, 'Historical result prompt');
    historical.prompt = 'stale overwrite attempt';
    repo.updateTask(historical);
    assert.equal(repo.getTask('nhang-done-hist')?.prompt, 'Historical result prompt');
    const otherAgent = baseTask('writer-keep', 'writer', 'Writer original prompt');
    repo.insertTask(otherAgent);
    otherAgent.prompt = 'stale writer overwrite';
    repo.updateTask(otherAgent);
    assert.equal(repo.getTask('writer-keep')?.prompt, 'Writer original prompt');
    // 5. Raw unguarded DB rows (missing clause + leading whitespace): inbox still prefixes, event delivery fails closed (0 POSTs)
    db.prepare("INSERT INTO tasks(id,agent_id,project_id,prompt,status,created_at) VALUES('nhang-raw-unguarded','nhang','alpha','raw unguarded','queued',1)").run();
    db.prepare("INSERT INTO tasks(id,agent_id,project_id,prompt,status,created_at) VALUES('nhang-leading-ws','nhang','alpha',?,'queued',1)").run(` ${NHANG_MANDATORY_PROMPT}\n\nleading space`);
    const inbox = value(await call('office_worker_inbox', { projectId: 'alpha' }, http));
    const rawItem = inbox.find((r: any) => r.taskId === 'nhang-raw-unguarded');
    assert(rawItem && rawItem.prompt === `${NHANG_MANDATORY_PROMPT}\n\nraw unguarded`);
    const wsItem = inbox.find((r: any) => r.taskId === 'nhang-leading-ws');
    assert(wsItem && wsItem.prompt === `${NHANG_MANDATORY_PROMPT}\n\nleading space`);
    let posts = 0;
    const evFlags = { MCP_OAUTH_COMMUNICATION_ENABLED: 'true' };
    const evPolicy = new McpOAuthPolicy(loadOAuthPolicyConfig({...env, ...evFlags}));
    const ev = new McpOAuthEvents(db, evPolicy, config,
      {MCP_OAUTH_EVENTS_VAULT_HEX: randomBytes(32).toString('hex')}, e => audit.push(e), () => true,
      async (_url, raw) => {
        const b = JSON.parse(raw);
        if (b.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: b.challenge }) };
        posts++;
        return { status: 200, body: '{}' };
      });
    const evEndpoint = await listen(evFlags, true, { events: ev });
    const subRes = result(await rpc('events/subscribe', {
      name: 'office.task.assigned', arguments: { projectId: 'alpha', agentId: 'nhang' },
      delivery: { mode: 'webhook', url: 'https://guard-test.invalid/hook', secret: 'whsec_' + randomBytes(32).toString('base64') },
    }, evEndpoint));
    await ev.deliver('office.task.assigned', { projectId: 'alpha', agentId: 'nhang', taskId: 'nhang-raw-unguarded' });
    assert.equal(posts, 0);
    assert.equal(audit.at(-1)?.result, 'unguarded_prompt');
    await ev.deliver('office.task.assigned', { projectId: 'alpha', agentId: 'nhang', taskId: 'nhang-leading-ws' });
    assert.equal(posts, 0);
    assert.equal(audit.at(-1)?.result, 'unguarded_prompt');
    await ev.deliver('office.task.assigned', { projectId: 'alpha', agentId: 'nhang', taskId: 'nhang-failover' });
    assert.equal(posts, 1);
    assert.equal(audit.at(-1)?.result, 'delivered_2xx');
    db.prepare('DELETE FROM mcp_oauth_event_subscriptions WHERE id=?').run(subRes.id);
    db.prepare("DELETE FROM tasks WHERE id IN ('nhang-direct','nhang-idempotent','nhang-failover','nhang-done-hist','writer-keep','nhang-raw-unguarded','nhang-leading-ws')").run();
  });

  await t.test('malformed inputs, legacy bridge regression and credential isolation',async () => {
    const old=process.env.MCP_TOKEN!;
    const ping=JSON.stringify({id:1,jsonrpc:'2.0',method:'ping'});
    for (const [path,headers] of [['/mcp/',{authorization:'Bearer '+old}],['/mcp/',{'x-mcp-token':old}],
      ['/mcp/?token='+old,{}],['/mcp/'+old,{}],['/'+old,{}]] as Array<[string,Record<string,string>]>) {
      assert.deepEqual(result(await http(path,'POST',headers,ping)),{});
    }
    for(const path of ['/mcp/'+old,'/mcp/?token='+old,'/mcp/']) {
      const denied=await http(path,'GET',{authorization:'Basic malformed','x-mcp-token':old,accept:'text/event-stream'});
      assert([400,401].includes(denied.status)); assert(!denied.text.includes(old));
    }
    for(const method of ['GET','DELETE']) {
      const r=await http('/mcp/',method,{...bearer,accept:'text/event-stream'});
      assert.equal(r.status,405); assert(!r.text.includes(old));
    }
    assert.equal((await http('/mcp/','POST',{...bearer,origin:'https://foreign.invalid'},ping)).status,403);
    assert.equal((await http('/mcp/','POST',{...bearer,'mcp-session-id':'fixture'},ping)).status,400);
    for (const bad of ['{secret-fixture','[]','null','{"jsonrpc":"2.0","id":{},"method":"ping"}']) {
      const r=await http('/mcp/','POST',bearer,bad); assert.equal(r.status,400); assert(!r.text.includes('secret-fixture'));
    }
    assert.equal((await call('office_status',{sender_token:old})).status,400);
    assert(audit.some(e=>e.actor==='nhang' && e.tool==='office_communication_send' && e.projectId==='alpha' && e.result==='allowed'));
    assert(audit.some(e=>e.result==='denied')); const log=JSON.stringify(audit);
    for(const secret of [jwt,old,'fixture note','secret-fixture',config.allowedSubject]) assert(!log.includes(secret));
    db.prepare('DELETE FROM agents WHERE id=?').run('nhang');
    assert.equal((await rpc('tools/list')).status,403);
  });
});
