import type { DatabaseSync } from 'node:sqlite';
import type { IncomingMessage } from 'node:http';
import {
  randomBytes,
  randomUUID,
  createHash,
  createHmac,
  timingSafeEqual,
  scrypt,
  createCipheriv,
  createDecipheriv,
} from 'node:crypto';
import type { HubPrincipal } from './communicationHub.ts';
type Row = Record<string, any>;
let capturedMasterKey = process.env.HUB_AUTH_MASTER_KEY;
delete process.env.HUB_AUTH_MASTER_KEY;
export function takeHubMasterKey() {
  if (!capturedMasterKey) return undefined;
  const value = capturedMasterKey;
  capturedMasterKey = undefined;
  if (!/^[a-f0-9]{64}$/i.test(value)) throw Error('HUB_AUTH_MASTER_KEY must be 64 hex characters');
  return Buffer.from(value, 'hex');
}
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const equal = (a: string, b: string) => {
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const json = (s: unknown, fallback: any = []) => {
  try {
    return JSON.parse(String(s)) ?? fallback;
  } catch {
    return fallback;
  }
};
const KDF = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const derive = (password: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) =>
    scrypt(password, salt, 64, KDF, (error, key) => (error ? reject(error) : resolve(key))),
  );
export async function hashPassword(password: string) {
  if (typeof password !== 'string' || password.length < 12 || password.length > 256)
    throw Error('Password must contain 12–256 characters');
  const salt = randomBytes(16);
  return `scrypt$32768$8$3$${salt.toString('hex')}$${(await derive(password, salt)).toString('hex')}`;
}
export async function verifyPassword(password: string, record: string) {
  const parts = record.split('$');
  if (
    typeof password !== 'string' ||
    password.length > 256 ||
    parts.length !== 6 ||
    parts.slice(0, 4).join('$') !== 'scrypt$32768$8$3' ||
    !/^[a-f0-9]{32}$/.test(parts[4]) ||
    !/^[a-f0-9]{128}$/.test(parts[5])
  )
    return false;
  return equal(
    (await derive(String(password).slice(0, 256), Buffer.from(parts[4], 'hex'))).toString('hex'),
    parts[5],
  );
}
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32(bytes: Buffer) {
  let bits = 0,
    value = 0,
    out = '';
  for (const byte of bytes) {
    value = value * 256 + byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32[(value >>> bits) & 31];
    }
    value &= (1 << bits) - 1;
  }
  if (bits) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}
function unbase32(text: string) {
  let bits = 0,
    value = 0;
  const out = [];
  for (const c of text) {
    const n = BASE32.indexOf(c);
    if (n < 0) throw Error('Invalid authenticator secret');
    value = value * 32 + n;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 255);
    }
    value &= (1 << bits) - 1;
  }
  return Buffer.from(out);
}
export function totp(secret: string, step: number) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac('sha1', unbase32(secret)).update(counter).digest(),
    offset = digest[19] & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1000000).padStart(6, '0');
}
export const HUB_COOKIE = '__Host-petrichor-hub';
export type HubSession = {
  principal: HubPrincipal;
  sessionHash: string;
  csrf: string;
  expiresAt: number;
  stepUpUntil: number;
  username: string;
};
export class HubSecurity {
  private hashing = 0;
  readonly origins: Set<string>;
  readonly now: () => number;
  private key?: Buffer;
  constructor(
    readonly db: DatabaseSync,
    readonly options: {
      origins: string[];
      trustLoopbackProxy?: boolean;
      masterKey?: Buffer;
      sessionMs?: number;
      idleMs?: number;
      now?: () => number;
    },
  ) {
    this.origins = new Set(
      options.origins.map((raw) => {
        const u = new URL(raw);
        if (u.protocol !== 'https:' || u.username || u.password || u.pathname !== '/' || u.search || u.hash)
          throw Error('Explicit HTTPS origin required');
        return u.origin;
      }),
    );
    this.now = options.now ?? Date.now;
    if (options.masterKey) {
      if (options.masterKey.length !== 32) throw Error('Authentication master key must be 32 bytes');
      this.key = Buffer.from(options.masterKey);
    }
    db.exec(`CREATE TABLE IF NOT EXISTS hub_users(id TEXT PRIMARY KEY,username TEXT NOT NULL UNIQUE,password_hash TEXT NOT NULL,role TEXT NOT NULL,projects TEXT NOT NULL,permissions TEXT NOT NULL,disabled INTEGER NOT NULL DEFAULT 0,totp_cipher TEXT,pending_totp TEXT,pending_totp_until INTEGER,recovery_hashes TEXT NOT NULL DEFAULT '[]',last_totp_step INTEGER NOT NULL DEFAULT -1,created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS hub_sessions(token_hash TEXT PRIMARY KEY,user_id TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,last_seen INTEGER NOT NULL,step_up_until INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS idx_hub_sessions_user ON hub_sessions(user_id);
      CREATE TABLE IF NOT EXISTS hub_credentials(id TEXT PRIMARY KEY,token_hash TEXT NOT NULL UNIQUE,agent_id TEXT NOT NULL,audience TEXT NOT NULL,projects TEXT NOT NULL,permissions TEXT NOT NULL,expires_at INTEGER NOT NULL,revoked INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS hub_auth_limits(bucket TEXT PRIMARY KEY,window_start INTEGER NOT NULL,count INTEGER NOT NULL,blocked_until INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS hub_auth_audit(id INTEGER PRIMARY KEY AUTOINCREMENT,ts INTEGER NOT NULL,actor TEXT NOT NULL,action TEXT NOT NULL,result TEXT NOT NULL,ip_hash TEXT);
      CREATE TABLE IF NOT EXISTS hub_remote_gate(id INTEGER PRIMARY KEY CHECK(id=1),actor TEXT NOT NULL,commit_sha TEXT NOT NULL,security_review TEXT NOT NULL,backup_digest TEXT NOT NULL,upstream_resolution TEXT NOT NULL,https_evidence TEXT NOT NULL,approved_at INTEGER NOT NULL);`);
  }
  configured() {
    return (
      !!this.db.prepare("SELECT 1 FROM hub_users WHERE role='owner' AND disabled=0").get() &&
      this.origins.size > 0
    );
  }
  private audit(actor: string, action: string, result: string, ip?: string) {
    this.db
      .prepare('INSERT INTO hub_auth_audit(ts,actor,action,result,ip_hash) VALUES(?,?,?,?,?)')
      .run(this.now(), actor, action, result, ip ? hash(ip) : null);
  }
  private limit(bucket: string, max: number, windowMs = 15 * 60000) {
    const now = this.now(),
      r = this.db.prepare('SELECT * FROM hub_auth_limits WHERE bucket=?').get(bucket) as Row | undefined;
    if (r && r.blocked_until > now)
      throw Object.assign(Error('Too many authentication attempts; try later'), { statusCode: 429 });
    const fresh = !r || now - r.window_start >= windowMs,
      count = fresh ? 1 : r.count + 1;
    this.db
      .prepare(
        'INSERT INTO hub_auth_limits VALUES(?,?,?,?) ON CONFLICT(bucket) DO UPDATE SET window_start=excluded.window_start,count=excluded.count,blocked_until=excluded.blocked_until',
      )
      .run(bucket, fresh ? now : r.window_start, count, count > max ? now + windowMs : 0);
    if (count > max)
      throw Object.assign(Error('Too many authentication attempts; try later'), { statusCode: 429 });
  }
  private async passwordCheck(password: string, record?: string) {
    if (this.hashing >= 2)
      throw Object.assign(Error('Authentication busy; retry shortly'), { statusCode: 429 });
    this.hashing++;
    try {
      return await verifyPassword(
        password,
        record ?? `scrypt$32768$8$3$${'0'.repeat(32)}$${'0'.repeat(128)}`,
      );
    } finally {
      this.hashing--;
    }
  }
  private principal(user: Row): HubPrincipal {
    return {
      id: user.id,
      type: user.role,
      projects: user.role === 'owner' ? undefined : json(user.projects),
      permissions: user.role === 'owner' ? undefined : json(user.permissions),
    };
  }
  private cookie(req: IncomingMessage) {
    const pairs = String(req.headers.cookie ?? '')
      .split(';')
      .map((s) => s.trim());
    const values = pairs.filter((p) => p.startsWith(HUB_COOKIE + '='));
    if (values.length !== 1) return '';
    const token = values[0].slice(HUB_COOKIE.length + 1);
    return /^[a-zA-Z0-9_-]{43}$/.test(token) ? token : '';
  }
  secure(req: IncomingMessage) {
    if ((req.socket as any).encrypted) return true;
    return (
      this.options.trustLoopbackProxy === true &&
      ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') &&
      req.headers['x-forwarded-proto'] === 'https'
    );
  }
  assertTransport(req: IncomingMessage, write = false) {
    if (!this.secure(req)) throw Object.assign(Error('HTTPS required'), { statusCode: 403 });
    const host = String(req.headers.host ?? '');
    if (!this.origins.has(`https://${host}`))
      throw Object.assign(Error('Unapproved origin'), { statusCode: 403 });
    if (write && req.headers.origin !== `https://${host}`)
      throw Object.assign(Error('Same-origin request required'), { statusCode: 403 });
  }
  session(req: IncomingMessage, write = false): HubSession | null {
    this.assertTransport(req, write);
    const token = this.cookie(req);
    if (!token) return null;
    const tokenHash = hash(token),
      r = this.db
        .prepare(
          'SELECT s.*,u.username,u.role,u.projects,u.permissions,u.disabled FROM hub_sessions s JOIN hub_users u ON u.id=s.user_id WHERE token_hash=?',
        )
        .get(tokenHash) as Row | undefined;
    if (
      !r ||
      r.disabled ||
      r.expires_at <= this.now() ||
      r.last_seen + (this.options.idleMs ?? 30 * 60000) <= this.now()
    )
      return null;
    const csrf = hash(`hub-csrf:${token}`);
    if (write && !equal(String(req.headers['x-csrf-token'] ?? ''), csrf))
      throw Object.assign(Error('CSRF check failed'), { statusCode: 403 });
    if (this.now() - r.last_seen > 60000)
      this.db.prepare('UPDATE hub_sessions SET last_seen=? WHERE token_hash=?').run(this.now(), tokenHash);
    return {
      principal: this.principal({ ...r, id: r.user_id }),
      sessionHash: tokenHash,
      csrf,
      expiresAt: r.expires_at,
      stepUpUntil: r.step_up_until,
      username: r.username,
    };
  }
  actor(req: IncomingMessage, write = false, permission?: string): HubPrincipal {
    const auth = String(req.headers.authorization ?? '');
    if (auth.startsWith('Bearer ')) {
      this.assertTransport(req);
      if (req.headers.origin && !this.origins.has(String(req.headers.origin)))
        throw Object.assign(Error('Unapproved origin'), { statusCode: 403 });
      const p = this.credential(auth.slice(7), 'agent-api');
      if (!p) throw Object.assign(Error('Unauthorized'), { statusCode: 401 });
      if (permission && !p.permissions?.includes(permission))
        throw Object.assign(Error('Capability denied'), { statusCode: 403 });
      return p;
    }
    const s = this.session(req, write);
    if (!s) throw Object.assign(Error('Sign in required'), { statusCode: 401 });
    if (
      write &&
      (s.principal.type === 'viewer' ||
        (permission && s.principal.type !== 'owner' && !s.principal.permissions?.includes(permission)))
    )
      throw Object.assign(Error('Role permission denied'), { statusCode: 403 });
    return s.principal;
  }
  requireOwnerStepUp(req: IncomingMessage) {
    const s = this.session(req, true);
    if (!s || s.principal.type !== 'owner' || s.stepUpUntil <= this.now())
      throw Object.assign(Error('Owner password confirmation required'), { statusCode: 403 });
    return s.principal;
  }
  private cipher(secret: string) {
    if (!this.key) throw Error('TOTP requires an operator-provisioned authentication master key');
    const iv = randomBytes(12),
      c = createCipheriv('aes-256-gcm', this.key, iv);
    const encrypted = Buffer.concat([c.update(secret, 'utf8'), c.final()]);
    return [iv, c.getAuthTag(), encrypted].map((b) => b.toString('base64url')).join('.');
  }
  private decipher(value: string) {
    if (!this.key) throw Error('TOTP key unavailable');
    const [iv, tag, data] = value.split('.').map((s) => Buffer.from(s, 'base64url'));
    const d = createDecipheriv('aes-256-gcm', this.key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]).toString('utf8');
  }
  private verifyTotp(user: Row, code: string, consume = true) {
    user = this.db.prepare('SELECT * FROM hub_users WHERE id=?').get(user.id) as Row;
    if (!user.totp_cipher) return true;
    const recovery = json(user.recovery_hashes) as string[],
      digest = hash(code);
    const index = recovery.findIndex((v) => equal(v, digest));
    if (index >= 0) {
      if (consume) {
        recovery.splice(index, 1);
        return (
          Number(
            this.db
              .prepare('UPDATE hub_users SET recovery_hashes=? WHERE id=? AND recovery_hashes=?')
              .run(JSON.stringify(recovery), user.id, user.recovery_hashes).changes,
          ) === 1
        );
      }
      return true;
    }
    if (!/^\d{6}$/.test(code)) return false;
    const step = Math.floor(this.now() / 30000),
      secret = this.decipher(user.totp_cipher);
    for (const t of [step - 1, step, step + 1])
      if (t > user.last_totp_step && equal(totp(secret, t), code)) {
        if (consume)
          return (
            Number(
              this.db
                .prepare('UPDATE hub_users SET last_totp_step=? WHERE id=? AND last_totp_step<?')
                .run(t, user.id, t).changes,
            ) === 1
          );
        return true;
      }
    return false;
  }
  async login(username: string, password: string, ip: string, otp = '') {
    const normalized = String(username).trim().toLowerCase().slice(0, 100);
    this.limit(`ip:${hash(ip)}`, 30);
    this.limit(`user:${hash(normalized)}`, 5);
    const user = this.db.prepare('SELECT * FROM hub_users WHERE username=?').get(normalized) as
      Row | undefined;
    const valid = await this.passwordCheck(String(password), user?.password_hash);
    const current = user
      ? (this.db.prepare('SELECT disabled,password_hash FROM hub_users WHERE id=?').get(user.id) as
          Row | undefined)
      : null;
    if (
      !user ||
      !current ||
      current.disabled ||
      current.password_hash !== user.password_hash ||
      !valid ||
      !this.verifyTotp(user, String(otp))
    ) {
      this.audit(user?.id ?? hash(normalized), 'login', 'denied', ip);
      throw Object.assign(Error('Invalid credentials'), { statusCode: 401 });
    }
    this.db.prepare('DELETE FROM hub_auth_limits WHERE bucket=?').run(`user:${hash(normalized)}`);
    const token = randomBytes(32).toString('base64url'),
      now = this.now(),
      expiresAt = now + (this.options.sessionMs ?? 8 * 3600000);
    this.db
      .prepare('INSERT INTO hub_sessions VALUES(?,?,?,?,?,?)')
      .run(hash(token), user.id, now, expiresAt, now, user.totp_cipher ? now + 300000 : 0);
    this.audit(user.id, 'login', 'success', ip);
    return {
      cookie: `${HUB_COOKIE}=${token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${Math.floor((expiresAt - now) / 1000)}`,
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        projects: json(user.projects),
        permissions: json(user.permissions),
      },
      csrf: hash(`hub-csrf:${token}`),
      expiresAt,
    };
  }
  logout(req: IncomingMessage, all = false) {
    const s = this.session(req, true);
    if (s) {
      this.db
        .prepare(
          all ? 'DELETE FROM hub_sessions WHERE user_id=?' : 'DELETE FROM hub_sessions WHERE token_hash=?',
        )
        .run(all ? s.principal.id : s.sessionHash);
      this.audit(s.principal.id, all ? 'revoke-sessions' : 'logout', 'success');
    }
    return `${HUB_COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0`;
  }
  async stepUp(req: IncomingMessage, password: string, otp = '') {
    const s = this.session(req, true);
    if (!s) throw Object.assign(Error('Sign in required'), { statusCode: 401 });
    this.limit(`step:${s.principal.id}`, 5);
    const user = this.db.prepare('SELECT * FROM hub_users WHERE id=?').get(s.principal.id) as Row;
    if (!(await this.passwordCheck(password, user.password_hash)) || !this.verifyTotp(user, otp)) {
      this.audit(user.id, 'step-up', 'denied');
      throw Object.assign(Error('Invalid credentials'), { statusCode: 401 });
    }
    this.db.prepare('DELETE FROM hub_auth_limits WHERE bucket=?').run(`step:${s.principal.id}`);
    this.db
      .prepare('UPDATE hub_sessions SET step_up_until=? WHERE token_hash=?')
      .run(this.now() + 5 * 60000, s.sessionHash);
    this.audit(user.id, 'step-up', 'success');
    return { validForSeconds: 300 };
  }
  async bootstrapOwner(username: string, password: string) {
    if (this.db.prepare('SELECT 1 FROM hub_users LIMIT 1').get())
      throw Error('Initial Owner already provisioned; use authenticated administration');
    return this.createUser({ id: 'offline-bootstrap', type: 'owner' }, username, password, 'owner', []);
  }
  async createUser(
    actor: HubPrincipal,
    username: string,
    password: string,
    role: string,
    projects: string[],
    permissions: string[] = [],
  ) {
    if (
      actor.type !== 'owner' ||
      !['owner', 'operator', 'viewer'].includes(role) ||
      !/^[a-z0-9][a-z0-9_.-]{2,79}$/i.test(username)
    )
      throw Error('Owner and valid account/role required');
    const safePermissions = [
      'message:send',
      'task:create',
      'task:pause',
      'task:resume',
      'artifact:upload',
      'feedback:comment',
      'hub:read',
    ];
    if (
      !Array.isArray(projects) ||
      projects.some((id) => !this.db.prepare('SELECT 1 FROM projects WHERE id=?').get(id)) ||
      !Array.isArray(permissions) ||
      permissions.some((v) => !safePermissions.includes(v))
    )
      throw Error('Unknown project or permission');
    const id = randomUUID(),
      record = await hashPassword(password);
    if (actor.id === 'offline-bootstrap' && this.db.prepare('SELECT 1 FROM hub_users LIMIT 1').get())
      throw Error('Initial Owner already provisioned');
    this.db
      .prepare(
        'INSERT INTO hub_users(id,username,password_hash,role,projects,permissions,created_at) VALUES(?,?,?,?,?,?,?)',
      )
      .run(
        id,
        username.toLowerCase(),
        record,
        role,
        JSON.stringify(projects),
        JSON.stringify(role === 'viewer' ? [] : permissions),
        this.now(),
      );
    this.audit(actor.id, 'create-user', `${role}:${id}`);
    return { id, username: username.toLowerCase(), role, projects };
  }
  provisionCredential(
    actor: HubPrincipal,
    input: {
      agentId: string;
      token: string;
      audience: 'agent-api' | 'mcp';
      projects: string[];
      permissions: string[];
      expiresAt: number;
    },
  ) {
    const prefix = input.audience === 'mcp' ? 'aio_mcp_' : 'aio_api_';
    if (
      actor.type !== 'owner' ||
      ['owner', 'system', 'unspecified', 'coordinator'].includes(input.agentId) ||
      !this.db.prepare('SELECT 1 FROM agents WHERE id=?').get(input.agentId) ||
      !['agent-api', 'mcp'].includes(input.audience) ||
      !input.token?.startsWith(prefix) ||
      !/^[A-Za-z0-9_-]{32,128}$/.test(input.token.slice(prefix.length)) ||
      !Array.isArray(input.projects) ||
      input.projects.some((id) => !this.db.prepare('SELECT 1 FROM projects WHERE id=?').get(id)) ||
      !Number.isSafeInteger(input.expiresAt) ||
      input.expiresAt <= this.now() ||
      input.expiresAt > this.now() + 90 * 86400000
    )
      throw Error('Invalid scoped credential');
    const allowed = ['message:send', 'artifact:upload', 'artifact:read', 'feedback:comment', 'hub:read'];
    if (!Array.isArray(input.permissions) || input.permissions.some((p) => !allowed.includes(p)))
      throw Error('Invalid agent permission');
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO hub_credentials VALUES(?,?,?,?,?,?,?,0)')
      .run(
        id,
        hash(input.token),
        input.agentId,
        input.audience,
        JSON.stringify(input.projects),
        JSON.stringify(input.permissions),
        input.expiresAt,
      );
    this.audit(actor.id, 'credential-create', `${input.audience}:${id}`);
    return { id, agentId: input.agentId, audience: input.audience, expiresAt: input.expiresAt };
  }
  credential(token: string, audience: 'agent-api' | 'mcp'): HubPrincipal | null {
    const prefix = audience === 'mcp' ? 'aio_mcp_' : 'aio_api_';
    if (!token.startsWith(prefix) || !/^[A-Za-z0-9_-]{32,128}$/.test(token.slice(prefix.length))) return null;
    const r = this.db
      .prepare(
        'SELECT * FROM hub_credentials WHERE token_hash=? AND audience=? AND revoked=0 AND expires_at>?',
      )
      .get(hash(token), audience, this.now()) as Row | undefined;
    return r && this.db.prepare('SELECT 1 FROM agents WHERE id=?').get(r.agent_id)
      ? { id: r.agent_id, type: 'agent', projects: json(r.projects), permissions: json(r.permissions) }
      : null;
  }

  revokeCredential(actor: HubPrincipal, id: string) {
    if (actor.type !== 'owner' || !/^[a-f0-9-]{36}$/.test(id))
      throw Error('Owner and credential ID required');
    this.db.prepare('UPDATE hub_credentials SET revoked=1 WHERE id=?').run(id);
    this.audit(actor.id, 'credential-revoke', id);
    return { revoked: true };
  }
  enrollTotp(actor: HubPrincipal) {
    if (actor.type !== 'owner') throw Error('Owner required');
    const user = this.db.prepare('SELECT username FROM hub_users WHERE id=?').get(actor.id) as
      Row | undefined;
    if (!user) throw Error('Account unavailable');
    const secret = base32(randomBytes(20));
    this.db
      .prepare('UPDATE hub_users SET pending_totp=?,pending_totp_until=? WHERE id=?')
      .run(this.cipher(secret), this.now() + 300000, actor.id);
    this.audit(actor.id, 'totp-enroll', 'pending');
    return {
      secret,
      uri: `otpauth://totp/${encodeURIComponent('Petrichor:' + user.username)}?secret=${secret}&issuer=AI%20Office&algorithm=SHA1&digits=6&period=30`,
    };
  }
  confirmTotp(actor: HubPrincipal, code: string) {
    if (actor.type !== 'owner') throw Error('Owner required');
    const u = this.db.prepare('SELECT * FROM hub_users WHERE id=?').get(actor.id) as Row;
    if (!u.pending_totp || u.pending_totp_until < this.now()) throw Error('Enrollment expired');
    const secret = this.decipher(u.pending_totp),
      step = Math.floor(this.now() / 30000);
    const accepted = [-1, 0, 1].find((offset) => equal(totp(secret, step + offset), code));
    if (!/^\d{6}$/.test(code) || accepted === undefined) throw Error('Invalid authenticator code');
    const recoveryCodes = Array.from({ length: 8 }, () => randomBytes(12).toString('hex'));
    this.db
      .prepare(
        'UPDATE hub_users SET totp_cipher=pending_totp,pending_totp=NULL,pending_totp_until=NULL,recovery_hashes=?,last_totp_step=? WHERE id=?',
      )
      .run(JSON.stringify(recoveryCodes.map(hash)), step + accepted, actor.id);
    this.db.prepare('DELETE FROM hub_sessions WHERE user_id=?').run(actor.id);
    this.audit(actor.id, 'totp-enroll', 'confirmed');
    return { recoveryCodes, signInAgain: true };
  }
  approveRemoteGate(actor: HubPrincipal, i: Row) {
    if (
      actor.type !== 'owner' ||
      i.confirm !== 'ENABLE VERIFIED REMOTE ACCESS' ||
      !/^[a-f0-9]{40}$/i.test(i.commitSha) ||
      !/^[a-f0-9]{64}$/i.test(i.backupDigest) ||
      ['securityReview', 'upstreamResolution', 'httpsEvidence'].some(
        (k) => typeof i[k] !== 'string' || i[k].length < 8 || i[k].length > 500,
      )
    )
      throw Error('Owner confirmation and concrete gate evidence required');
    this.db
      .prepare(
        'INSERT INTO hub_remote_gate VALUES(1,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET actor=excluded.actor,commit_sha=excluded.commit_sha,security_review=excluded.security_review,backup_digest=excluded.backup_digest,upstream_resolution=excluded.upstream_resolution,https_evidence=excluded.https_evidence,approved_at=excluded.approved_at',
      )
      .run(
        actor.id,
        i.commitSha,
        i.securityReview,
        i.backupDigest,
        i.upstreamResolution,
        i.httpsEvidence,
        this.now(),
      );
    this.audit(actor.id, 'remote-gate', 'approved');
    return { recorded: true };
  }
  remoteGateValid(commitSha: string) {
    return (
      this.configured() &&
      !!this.db.prepare('SELECT 1 FROM hub_remote_gate WHERE id=1 AND commit_sha=?').get(commitSha)
    );
  }
}
