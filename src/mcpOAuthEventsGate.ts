import { execFileSync } from 'node:child_process';
import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Request, Router } from 'express';
import { localRequest } from './hubRuntime.ts';

const fullSha = /^[0-9a-f]{40}$/i;
const rootConfigExtensions = ['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '.json'];
const maxLifetime = 7 * 24 * 60 * 60 * 1000;
class InvalidApproval extends Error {}

export function inspectGitReleaseState(cwd = resolve(import.meta.dirname, '..')) {
  const git = (...args: string[]) => execFileSync('git', args, {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
  });
  try {
    const commitSha = git('rev-parse', 'HEAD').trimEnd();
    const status = git('status', '--porcelain=v1', '--untracked-files=normal', '--ignore-submodules=none');
    const rootPaths = readdirSync(cwd, { withFileTypes: true })
      .filter(entry => {
        if (entry.isDirectory()) return false;
        const lower = entry.name.toLowerCase();
        return lower === '.npmrc' || rootConfigExtensions.some(ext => lower.endsWith(ext));
      })
      .map(entry => ':(top,literal)' + entry.name);
    const wtPath = resolve(cwd, '.worktrees');
    const st = lstatSync(wtPath, { throwIfNoEntry: false });
    const validWorktrees = st && !st.isSymbolicLink() && st.isDirectory() &&
      realpathSync(wtPath) === realpathSync(cwd) + sep + '.worktrees';
    const clean = fullSha.test(commitSha) && (!st || validWorktrees === true) &&
      status.split(/\r?\n/).every(line => line === '' ||
        (validWorktrees && (line === '?? .worktrees/' || line === '?? .worktrees'))) &&
      git('ls-files', '--', ':(top).worktrees') === '' &&
      git('ls-files', '-v').trimEnd().split(/\r?\n/).every(line => line.startsWith('H ')) &&
      git('status', '--porcelain=v1', '--untracked-files=all', '--ignored=traditional', '--ignore-submodules=none',
        '--', 'src', 'scripts', 'public', 'package.json', 'package-lock.json', 'tsconfig.json') === '' &&
      (rootPaths.length === 0 || git('status', '--porcelain=v1', '--untracked-files=all', '--ignored=matching',
        '--ignore-submodules=none', '--', ...rootPaths) === '') &&
      git('diff', '--raw', 'HEAD') === '' && git('diff', '--cached', '--raw', 'HEAD') === '';
    return { commitSha, clean };
  } catch {
    return { commitSha: '', clean: false };
  }
}

function pinnedKey(value?: string) {
  if (!value) return;
  try {
    const encoded = value.trim();
    let key: KeyObject;
    if (encoded.startsWith('-----BEGIN PUBLIC KEY-----')) {
      key = createPublicKey(encoded);
    } else {
      key = createPublicKey({key: Buffer.from(encoded, 'base64'), format: 'der', type: 'spki'});
      if (key.export({format: 'der', type: 'spki'}).toString('base64') !== encoded) return;
    }
    if (key.asymmetricKeyType === 'ed25519') return key;
  } catch { /* Missing or malformed trust anchor closes the gate. */ }
}

function verifiedPayload(key: KeyObject | undefined, input: unknown, signature: unknown) {
  if (!key || !input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).length !== 7 || typeof signature !== 'string' || signature.length !== 88) return;
  const {version, scope, commitSha, resourceUrl, issuedAt, expiresAt, nonce} = input as Record<string, unknown>;
  if (version !== 1 || scope !== 'mcp-oauth-events' || typeof commitSha !== 'string' || !fullSha.test(commitSha) ||
      typeof resourceUrl !== 'string' || !resourceUrl || typeof nonce !== 'string' || !/^[a-z\d]{16,64}$/i.test(nonce) ||
      typeof issuedAt !== 'number' || !Number.isSafeInteger(issuedAt) || typeof expiresAt !== 'number' ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= issuedAt || expiresAt - issuedAt > maxLifetime) return;
  const payload = {version, scope, commitSha, resourceUrl, issuedAt, expiresAt, nonce};
  const bytes = Buffer.from(signature, 'base64');
  if (bytes.length === 64 && bytes.toString('base64') === signature &&
      verify(null, Buffer.from(JSON.stringify(payload)), key, bytes)) return payload;
}

export class McpOAuthEventsGate {
  private readonly startup: ReturnType<typeof inspectGitReleaseState>;
  private readonly publicKey: KeyObject | undefined;
  private readonly resourceUrl: string | undefined;

  constructor(private db: DatabaseSync, private options: {
    secureHubActive: boolean;
    secureHubApproved: () => boolean;
    resourceUrl: string | undefined;
    approverPublicKey: string | undefined;
    cwd?: string;
  }) {
    this.startup = inspectGitReleaseState(options.cwd);
    this.publicKey = pinnedKey(options.approverPublicKey);
    this.resourceUrl = options.resourceUrl;
    db.exec(`CREATE TABLE IF NOT EXISTS mcp_oauth_events_release_gate (
      id INTEGER PRIMARY KEY CHECK (id = 1), commit_sha TEXT NOT NULL, approved_by TEXT NOT NULL,
      approved_at INTEGER NOT NULL, note TEXT NOT NULL, payload_json TEXT, signature TEXT)`);
    // Existing unsigned approvals stay closed until the Owner signs this release.
    const columns = db.prepare('PRAGMA table_info(mcp_oauth_events_release_gate)').all();
    for (const name of ['payload_json', 'signature']) {
      if (!columns.some(column => column.name === name))
        db.exec(`ALTER TABLE mcp_oauth_events_release_gate ADD COLUMN ${name} TEXT`);
    }
  }

  private cleanRunningTree() {
    const current = inspectGitReleaseState(this.options.cwd);
    return this.startup.clean && current.clean && this.startup.commitSha === current.commitSha;
  }

  private matchesRelease(payload: NonNullable<ReturnType<typeof verifiedPayload>>) {
    const now = Date.now();
    return payload.commitSha === this.startup.commitSha && payload.resourceUrl === this.resourceUrl &&
      payload.issuedAt <= now && now < payload.expiresAt;
  }

  status() {
    const clean = this.cleanRunningTree();
    const runningCommitSha = this.startup.commitSha;
    const secureHubActive = this.options.secureHubActive;
    let payload: ReturnType<typeof verifiedPayload>;
    let approved = false;
    try {
      const row = this.db.prepare('SELECT payload_json, signature FROM mcp_oauth_events_release_gate WHERE id = 1').get();
      if (typeof row?.payload_json === 'string')
        payload = verifiedPayload(this.publicKey, JSON.parse(row.payload_json), row.signature);
      approved = !!payload && clean && this.matchesRelease(payload) && (!secureHubActive || this.options.secureHubApproved());
    } catch { /* Unreadable or malformed persisted state cannot authorize delivery. */ }
    return {approved, clean, runningCommitSha, approvedCommitSha: payload?.commitSha ?? null,
      approvedBy: payload ? 'owner' : null, approvedAt: payload?.issuedAt ?? null, secureHubActive};
  }

  isApproved() { return this.status().approved; }

  approve(input: unknown, signature: unknown) {
    const payload = verifiedPayload(this.publicKey, input, signature);
    if (!payload || typeof signature !== 'string' || !this.cleanRunningTree() || !this.matchesRelease(payload))
      throw new InvalidApproval('A current Owner signature for this resource and clean running commit is required');
    this.db.prepare(`INSERT OR REPLACE INTO mcp_oauth_events_release_gate
      (id, commit_sha, approved_by, approved_at, note, payload_json, signature) VALUES (1, ?, 'owner', ?, '', ?, ?)`)
      .run(payload.commitSha, payload.issuedAt, JSON.stringify(payload), signature);
    console.info('[mcp-oauth-audit]', { action: 'events-gate-approved', commitSha: payload.commitSha, approvedBy: 'owner' });
  }

  revoke(revokedBy: string) {
    this.db.prepare('DELETE FROM mcp_oauth_events_release_gate WHERE id = 1').run();
    console.info('[mcp-oauth-audit]', { action: 'events-gate-revoked', revokedBy });
  }
}

export function mountMcpOAuthEventsGate(api: Router, gate: McpOAuthEventsGate, isOwner: (req: Request) => boolean) {
  const route = api.route('/mcp-oauth/events-gate');
  route.all((req, res, next) => {
    if (!localRequest(req) || !req.get('x-owner-token') || !isOwner(req)) return res.sendStatus(403);
    next();
  });
  route.get((_req, res) => res.json(gate.status()));
  route.post((req, res) => {
    try {
      gate.approve(req.body?.payload, req.body?.signature);
    } catch (error) {
      if (!(error instanceof InvalidApproval)) throw error;
      return res.status(403).json({ error: error.message });
    }
    res.json(gate.status());
  });
  route.delete((_req, res) => {
    gate.revoke('owner');
    res.sendStatus(204);
  });
}
