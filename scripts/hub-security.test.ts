import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { HubSecurity, hashPassword, verifyPassword, totp, HUB_COOKIE } from '../src/hubSecurity.ts';
const password = randomBytes(24).toString('hex');
async function setup() {
  const db = new DatabaseSync(':memory:');
  db.exec(
    `CREATE TABLE projects(id TEXT PRIMARY KEY);INSERT INTO projects VALUES('project-a'),('project-b');CREATE TABLE agents(id TEXT PRIMARY KEY);INSERT INTO agents VALUES('agent-a');`,
  );
  let now = Date.UTC(2026, 11, 12, 10);
  const options = { origins: ['https://office.test'], masterKey: randomBytes(32), now: () => now };
  const security = new HubSecurity(db, options);
  const owner = await security.bootstrapOwner('owner', password);
  const login = await security.login('owner', password, 'fixture-ip');
  const token = login.cookie.split(';')[0];
  const req = (extra: Record<string, any> = {}) =>
    ({
      headers: {
        host: 'office.test',
        origin: 'https://office.test',
        cookie: token,
        'x-csrf-token': login.csrf,
        ...extra,
      },
      socket: { encrypted: true, remoteAddress: '127.0.0.1' },
    }) as any;
  return {
    db,
    security,
    owner,
    login,
    req,
    options,
    advance: (ms: number) => (now += ms),
    now: () => now,
    close: () => db.close(),
  };
}
test('passwords use distinct salted scrypt hashes and never plaintext', async () => {
  const a = await hashPassword(password),
    b = await hashPassword(password);
  assert.notEqual(a, b);
  assert.ok(a.startsWith('scrypt$32768$8$3$'));
  assert.ok(!a.includes(password));
  assert.equal(await verifyPassword(password, a), true);
  assert.equal(await verifyPassword('incorrect', a), false);
});
test('secure HttpOnly cookie sessions bind identity, expire, enforce CSRF and can revoke all sessions', async () => {
  const f = await setup();
  try {
    assert.ok(f.login.cookie.includes('Secure; HttpOnly; SameSite=Strict'));
    const s = f.security.session(f.req(), true)!;
    assert.equal(s.principal.type, 'owner');
    assert.ok(
      !JSON.stringify(f.db.prepare('SELECT * FROM hub_sessions').all()).includes(
        f.login.cookie.split('=')[1].split(';')[0],
      ),
    );
    assert.throws(() => f.security.actor(f.req({ 'x-csrf-token': '' }), true), /CSRF/);
    assert.throws(() => f.security.actor(f.req({ origin: 'https://attacker.test' }), true), /origin/);
    assert.throws(() => f.security.requireOwnerStepUp(f.req()), /confirmation/);
    await f.security.stepUp(f.req(), password);
    assert.equal(f.security.requireOwnerStepUp(f.req()).id, f.owner.id);
    await f.security.login('owner', password, 'fixture-ip2');
    f.security.logout(f.req(), true);
    assert.equal((f.db.prepare('SELECT COUNT(*) n FROM hub_sessions').get() as any).n, 0);
    assert.equal(f.security.session(f.req()), null);
  } finally {
    f.close();
  }
});
test('idle and absolute session expiry recover only through a new login', async () => {
  const f = await setup();
  try {
    f.advance(31 * 60000);
    assert.equal(f.security.session(f.req()), null);
    const next = await f.security.login('owner', password, 'fixture-ip');
    const request = f.req({ cookie: next.cookie.split(';')[0] });
    f.advance(9 * 3600000);
    assert.equal(f.security.session(request), null);
  } finally {
    f.close();
  }
});
test('Viewer and Operator cannot elevate from request fields; capabilities are purpose-bound, scoped, expiring and revocable', async () => {
  const f = await setup();
  try {
    const p = f.security.session(f.req())!.principal;
    await f.security.createUser(p, 'viewer', password, 'viewer', ['project-a'], ['task:create']);
    const login = await f.security.login('viewer', password, 'viewer-ip');
    const req = f.req({ cookie: login.cookie.split(';')[0], 'x-csrf-token': login.csrf });
    assert.deepEqual(f.security.actor(req).projects, ['project-a']);
    assert.throws(() => f.security.actor(req, true, 'task:create'), /Role/);
    assert.throws(() => f.security.requireOwnerStepUp(req), /Owner/);
    const token = 'aio_api_' + randomBytes(32).toString('base64url');
    const cap = f.security.provisionCredential(p, {
      agentId: 'agent-a',
      token,
      audience: 'agent-api',
      projects: ['project-a'],
      permissions: ['message:send', 'artifact:read', 'hub:read'],
      expiresAt: f.now() + 60000,
    });
    assert.equal(f.security.credential(token, 'mcp'), null);
    const agent = f.security.actor(
      f.req({ cookie: '', authorization: `Bearer ${token}` }),
      true,
      'message:send',
    );
    assert.equal(agent.type, 'agent');
    assert.deepEqual(agent.projects, ['project-a']);
    assert.throws(
      () => f.security.actor(f.req({ cookie: '', authorization: `Bearer ${token}` }), true, 'task:create'),
      /Capability/,
    );
    assert.ok(!JSON.stringify(f.db.prepare('SELECT * FROM hub_credentials').all()).includes(token));
    f.security.revokeCredential(p, cap.id);
    assert.equal(f.security.credential(token, 'agent-api'), null);
    assert.throws(
      () =>
        f.security.provisionCredential(agent, {
          agentId: 'agent-a',
          token,
          audience: 'agent-api',
          projects: ['project-b'],
          permissions: [],
          expiresAt: f.now() + 60000,
        }),
      /Invalid/,
    );
  } finally {
    f.close();
  }
});
test('brute force protection survives service reconstruction and audit records exclude secrets', async () => {
  const f = await setup();
  try {
    for (let i = 0; i < 5; i++)
      await assert.rejects(() => f.security.login('owner', 'bad', 'attacker-ip'), /Invalid/);
    const reopened = new HubSecurity(f.db, f.options);
    await assert.rejects(
      () => reopened.login('owner', password, 'another-ip'),
      (error) => (error as any).statusCode === 429,
    );
    const audit = JSON.stringify(f.db.prepare('SELECT * FROM hub_auth_audit').all());
    assert.ok(!audit.includes(password));
    assert.ok(!audit.includes(f.login.csrf));
    f.advance(16 * 60000);
    assert.ok((await reopened.login('owner', password, 'another-ip')).csrf);
  } finally {
    f.close();
  }
});
test('TOTP secret is encrypted; codes and recovery codes are single-use and enrollment revokes old sessions', async () => {
  const f = await setup();
  try {
    await f.security.stepUp(f.req(), password);
    const owner = f.security.requireOwnerStepUp(f.req());
    const enrolled = f.security.enrollTotp(owner);
    assert.ok(!JSON.stringify(f.db.prepare('SELECT * FROM hub_users').all()).includes(enrolled.secret));
    let code = totp(enrolled.secret, Math.floor(f.now() / 30000));
    const confirmation = f.security.confirmTotp(owner, code);
    assert.equal(f.security.session(f.req()), null);
    await assert.rejects(() => f.security.login('owner', password, 'mfa-ip'), /Invalid/);
    await assert.rejects(() => f.security.login('owner', password, 'mfa-ip', code), /Invalid/);
    f.advance(30000);
    code = totp(enrolled.secret, Math.floor(f.now() / 30000));
    await f.security.login('owner', password, 'mfa-ip', code);
    await assert.rejects(() => f.security.login('owner', password, 'mfa-ip', code), /Invalid/);
    await f.security.login('owner', password, 'mfa-ip', confirmation.recoveryCodes[0]);
    await assert.rejects(
      () => f.security.login('owner', password, 'mfa-ip', confirmation.recoveryCodes[0]),
      /Invalid/,
    );
    assert.ok(
      !JSON.stringify(f.db.prepare('SELECT * FROM hub_users').all()).includes(confirmation.recoveryCodes[0]),
    );
  } finally {
    f.close();
  }
});
test('untrusted forwarded HTTPS is rejected; remote access is fail-closed until an explicit reviewed commit gate', async () => {
  const f = await setup();
  try {
    const req = f.req();
    req.socket.encrypted = false;
    req.socket.remoteAddress = '198.51.100.1';
    req.headers['x-forwarded-proto'] = 'https';
    assert.throws(() => f.security.actor(req), /HTTPS/);
    assert.equal(f.security.remoteGateValid('a'.repeat(40)), false);
    const actor = f.security.session(f.req())!.principal;
    assert.throws(() => f.security.approveRemoteGate(actor, { confirm: 'yes' }), /evidence/);
    f.security.approveRemoteGate(actor, {
      confirm: 'ENABLE VERIFIED REMOTE ACCESS',
      commitSha: 'a'.repeat(40),
      backupDigest: 'b'.repeat(64),
      securityReview: 'fixture-review-123',
      upstreamResolution: 'fixture-upstream-resolved',
      httpsEvidence: 'fixture-https-probe',
    });
    assert.equal(f.security.remoteGateValid('a'.repeat(40)), true);
    assert.equal(f.security.remoteGateValid('c'.repeat(40)), false);
  } finally {
    f.close();
  }
});

test('host application gates raw hook and never registers legacy token pages in session mode', () => {
  const source = readFileSync('src/server.ts', 'utf8');
  const hook = source.indexOf("app.post('/hooks/github'");
  assert.ok(
    hook > 0 &&
      source.indexOf('createHubRuntime(app, db)') < hook &&
      source.indexOf('app.use(hostGuard)') < hook,
  );
  assert.match(source.slice(hook, hook + 140), /express\.raw/);
  const legacy = source.match(/if \(!hubRuntime\.security\) \{([\s\S]*?)\n\}/)?.[1];
  assert.equal(legacy?.match(/renderHtml\(/g)?.length, 3);
  assert.equal(source.match(/renderHtml\(/g)?.length, 3);
});
