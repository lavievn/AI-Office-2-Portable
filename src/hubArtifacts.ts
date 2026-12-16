import type { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import {
  createReadStream,
  constants,
  existsSync,
  realpathSync,
  lstatSync,
  statSync,
  mkdirSync,
} from 'node:fs';
import { open, mkdir, link, unlink, realpath, stat } from 'node:fs/promises';
import {
  resolve,
  relative,
  isAbsolute,
  dirname,
  extname,
  basename,
  join,
  parse as parsePath,
} from 'node:path';
import { safeLink, redact, type HubPrincipal } from './communicationHub.ts';

type Row = Record<string, any>;
// A tombstone alone never protects a newly uploaded copy of the same bytes.
const retainedReference = '(deleted=0 OR preserved=1 OR evidence=1)';
export type ArtifactInput = {
  projectId: string;
  name: string;
  mime?: string;
  taskId?: string;
  workflowId?: string;
  revision?: number;
  sha?: string;
  visibility?: 'project' | 'owner';
  externalUrl?: string;
  buildVersion?: string;
  buildTimestamp?: number;
  testStatus?: string;
  releaseNotes?: string;
  checksum?: string;
  size?: number;
};
export type ArtifactPolicy = {
  imageBytes: number;
  videoBytes: number;
  audioBytes: number;
  documentBytes: number;
  totalBytes: number;
  concurrentUploads: number;
  retentionDays: number | null;
  allowedMimes: string[];
  allowedRoots: string[];
  externalHosts: string[];
};
const MB = 1024 * 1024;
const MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.pdf': 'application/pdf',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.json': 'application/json',
};
export const DEFAULT_ARTIFACT_POLICY: ArtifactPolicy = {
  imageBytes: 20 * MB,
  videoBytes: 100 * MB,
  audioBytes: 30 * MB,
  documentBytes: 20 * MB,
  totalBytes: 2 * 1024 * MB,
  concurrentUploads: 2,
  retentionDays: null,
  allowedMimes: [...new Set(Object.values(MIME))],
  allowedRoots: [],
  externalHosts: ['drive.google.com'],
};
const within = (root: string, path: string) => {
  const rel = relative(root, path);
  return (
    !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + (process.platform === 'win32' ? '\\' : '/'))
  );
};
const json = (v: any, fallback: any = {}) => {
  try {
    return JSON.parse(String(v)) ?? fallback;
  } catch {
    return fallback;
  }
};
const identifier = (v: unknown) => typeof v === 'string' && /^[\w.-]{1,160}$/.test(v);
export function signatureMatches(mime: string, head: Buffer): boolean {
  if (mime === 'image/png') return head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (mime === 'image/jpeg') return head[0] === 255 && head[1] === 216 && head[2] === 255;
  if (mime === 'image/gif') return /^GIF8[79]a/.test(head.subarray(0, 6).toString());
  if (mime === 'image/webp')
    return head.subarray(0, 4).toString() === 'RIFF' && head.subarray(8, 12).toString() === 'WEBP';
  if (mime === 'video/mp4') return head.subarray(4, 8).toString() === 'ftyp';
  if (mime === 'video/webm') return head.subarray(0, 4).equals(Buffer.from([26, 69, 223, 163]));
  if (mime === 'audio/mpeg')
    return head.subarray(0, 3).toString() === 'ID3' || (head[0] === 255 && (head[1] & 0xe0) === 0xe0);
  if (mime === 'audio/wav')
    return head.subarray(0, 4).toString() === 'RIFF' && head.subarray(8, 12).toString() === 'WAVE';
  if (mime === 'audio/ogg') return head.subarray(0, 4).toString() === 'OggS';
  if (mime === 'application/pdf') return head.subarray(0, 5).toString() === '%PDF-';
  return false;
}
export class HubArtifacts {
  readonly root: string;
  private busyKeys = new Set<string>();
  private active = 0;
  private liveUploads = new Set<string>();
  constructor(
    readonly db: DatabaseSync,
    root: string,
    readonly defaults: ArtifactPolicy = { ...DEFAULT_ARTIFACT_POLICY },
  ) {
    mkdirSync(root, { recursive: true });
    this.root = realpathSync(root);
    db.exec(`CREATE TABLE IF NOT EXISTS hub_artifacts(id TEXT PRIMARY KEY,project_id TEXT NOT NULL,task_id TEXT,workflow_id TEXT,uploader TEXT NOT NULL,name TEXT NOT NULL,mime TEXT NOT NULL,size INTEGER NOT NULL,checksum TEXT,storage_key TEXT,external_url TEXT,created_at INTEGER NOT NULL,preview_path TEXT,sha TEXT,revision INTEGER,visibility TEXT NOT NULL DEFAULT 'project',preserved INTEGER NOT NULL DEFAULT 0,evidence INTEGER NOT NULL DEFAULT 0,deleted INTEGER NOT NULL DEFAULT 0,build_meta TEXT);
      CREATE INDEX IF NOT EXISTS idx_hub_artifacts_scope ON hub_artifacts(project_id,workflow_id,task_id,created_at);
      CREATE INDEX IF NOT EXISTS idx_hub_artifacts_storage ON hub_artifacts(storage_key);
      CREATE INDEX IF NOT EXISTS idx_hub_artifacts_cursor ON hub_artifacts(created_at,id);
      CREATE INDEX IF NOT EXISTS idx_hub_artifacts_content ON hub_artifacts(project_id,checksum,deleted);
      CREATE TABLE IF NOT EXISTS hub_artifact_links(artifact_id TEXT NOT NULL,message_id TEXT NOT NULL,PRIMARY KEY(artifact_id,message_id));
      CREATE TABLE IF NOT EXISTS hub_artifact_policies(project_id TEXT PRIMARY KEY,policy TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS hub_artifact_blobs(storage_key TEXT PRIMARY KEY,project_id TEXT NOT NULL,size INTEGER NOT NULL,checksum TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending');
      CREATE TABLE IF NOT EXISTS hub_upload_reservations(id TEXT PRIMARY KEY,project_id TEXT NOT NULL,size INTEGER NOT NULL,created_at INTEGER NOT NULL);
      INSERT OR IGNORE INTO hub_artifact_blobs SELECT storage_key,project_id,MAX(size),checksum,'stored' FROM hub_artifacts WHERE storage_key IS NOT NULL AND deleted=0 GROUP BY storage_key;
      CREATE TABLE IF NOT EXISTS hub_cleanup_plans(id TEXT PRIMARY KEY,actor TEXT NOT NULL,ids TEXT NOT NULL,expires_at INTEGER NOT NULL,consumed INTEGER NOT NULL DEFAULT 0);`);
  }
  policy(projectId: string): ArtifactPolicy {
    return {
      ...this.defaults,
      ...json(
        (
          this.db.prepare('SELECT policy FROM hub_artifact_policies WHERE project_id=?').get(projectId) as
            Row | undefined
        )?.policy,
      ),
    };
  }
  configure(projectId: string, patch: Partial<ArtifactPolicy>, actor: HubPrincipal) {
    if (actor.type !== 'owner') throw Error('Owner required');
    this.project(actor, projectId);
    const p = { ...this.policy(projectId), ...patch };
    for (const k of ['imageBytes', 'videoBytes', 'audioBytes', 'documentBytes', 'totalBytes'] as const)
      if (!Number.isSafeInteger(p[k]) || p[k] < 1 || p[k] > 20 * 1024 * MB)
        throw Error('Invalid storage limit');
    if (
      !Number.isInteger(p.concurrentUploads) ||
      p.concurrentUploads < 1 ||
      p.concurrentUploads > 8 ||
      (p.retentionDays !== null && (!Number.isInteger(p.retentionDays) || p.retentionDays < 1))
    )
      throw Error('Invalid retention/concurrency');
    if (!Array.isArray(p.allowedMimes) || p.allowedMimes.some((x) => !Object.values(MIME).includes(x)))
      throw Error('MIME policy cannot enable executable/unsupported content');
    if (
      !Array.isArray(p.allowedRoots) ||
      p.allowedRoots.some(
        (x) =>
          typeof x !== 'string' ||
          !isAbsolute(x) ||
          resolve(x) === parsePath(resolve(x)).root ||
          !statSync(x).isDirectory(),
      )
    )
      throw Error('Artifact source roots must be explicit subdirectories');
    if (
      !Array.isArray(p.externalHosts) ||
      p.externalHosts.some((x) => typeof x !== 'string' || !/^[a-z0-9][a-z0-9.-]+$/i.test(x))
    )
      throw Error('Invalid approved external host');
    this.db
      .prepare(
        'INSERT INTO hub_artifact_policies VALUES(?,?) ON CONFLICT(project_id) DO UPDATE SET policy=excluded.policy',
      )
      .run(projectId, JSON.stringify(p));
    return p;
  }
  private project(p: HubPrincipal, id: string, write = false) {
    if (!identifier(id) || !this.db.prepare('SELECT 1 FROM projects WHERE id=?').get(id))
      throw Error('Unknown project');
    if (p.projects && !p.projects.includes(id)) throw Error('Project outside authorization scope');
    if (write && (p as any).type === 'viewer') throw Error('Viewer cannot upload');
  }
  private validate(p: HubPrincipal, i: ArtifactInput) {
    this.project(p, i.projectId, true);
    if (
      typeof i.name !== 'string' ||
      !i.name ||
      i.name.length > 180 ||
      basename(i.name) !== i.name ||
      /[\\/\x00-\x1f<>:"|?*]/.test(i.name) ||
      i.name.startsWith('.')
    )
      throw Error('Invalid artifact filename');
    if (i.visibility && i.visibility !== 'owner' && i.visibility !== 'project')
      throw Error('Invalid visibility');
    if (i.visibility === 'owner' && p.type !== 'owner')
      throw Error('Owner required for private Owner evidence');
    if (
      i.buildTimestamp != null &&
      (!Number.isSafeInteger(i.buildTimestamp) || i.buildTimestamp < 0 || i.buildTimestamp > 8640000000000000)
    )
      throw Error('Invalid build timestamp');
    if (i.sha != null && !/^[a-f0-9]{40}$/i.test(i.sha)) throw Error('Full commit SHA required');
    if (i.revision != null && (!Number.isInteger(i.revision) || i.revision < 1))
      throw Error('Invalid revision');
    if (i.taskId) {
      const t = this.db.prepare('SELECT project_id FROM tasks WHERE id=?').get(i.taskId) as Row | undefined;
      if (!t || t.project_id !== i.projectId) throw Error('Task/project mismatch');
    }
    if (i.workflowId) {
      const w = this.db
        .prepare('SELECT project_id,revision,sha FROM orch_workflows WHERE id=?')
        .get(i.workflowId) as Row | undefined;
      if (!w || w.project_id !== i.projectId || i.revision !== w.revision || i.sha !== w.sha)
        throw Error('Workflow evidence must bind current revision and SHA');
    }
  }
  private public(r: Row) {
    return {
      id: r.id,
      cursor: r.created_at + ':' + r.id,
      projectId: r.project_id,
      taskId: r.task_id,
      workflowId: r.workflow_id,
      uploader: r.uploader,
      name: redact(r.name),
      mime: r.mime,
      size: r.size,
      checksum: r.checksum,
      createdAt: r.created_at,
      sha: r.sha,
      revision: r.revision,
      visibility: r.visibility,
      preserved: !!r.preserved,
      evidence: !!r.evidence,
      externalUrl: r.external_url,
      build: json(r.build_meta, null),
      contentUrl: r.storage_key ? `/api/communication/artifacts/${r.id}/content` : null,
    };
  }
  get(p: HubPrincipal, id: string) {
    const r = this.db.prepare('SELECT * FROM hub_artifacts WHERE id=? AND deleted=0').get(id) as
      Row | undefined;
    if (!r) throw Error('Artifact unavailable');
    this.project(p, r.project_id);
    if (r.visibility === 'owner' && p.type !== 'owner') throw Error('Owner-only artifact');
    return this.public(r);
  }
  list(
    p: HubPrincipal,
    q: {
      projectId?: string;
      workflowId?: string;
      taskId?: string;
      before?: number | string;
      limit?: number;
    } = {},
  ) {
    const where = ['deleted=0'];
    const args: any[] = [];
    if (p.type !== 'owner') where.push("visibility='project'");
    if (p.projects) {
      if (!p.projects.length) return [];
      where.push(`project_id IN (${p.projects.map(() => '?').join(',')})`);
      args.push(...p.projects);
    }
    for (const [k, col] of [
      ['projectId', 'project_id'],
      ['workflowId', 'workflow_id'],
      ['taskId', 'task_id'],
    ] as const)
      if (q[k]) {
        where.push(`${col}=?`);
        args.push(q[k]);
      }
    if (q.before) {
      const match = /^(\d{1,15})(?::([a-f0-9-]{36}))?$/.exec(String(q.before));
      if (!match) throw Error('Invalid artifact cursor');
      where.push('(created_at,id)<(?,?)');
      args.push(Number(match[1]), match[2] ?? '');
    }
    args.push(Math.max(1, Math.min(100, Number(q.limit) || 50)));
    return (
      this.db
        .prepare(
          `SELECT * FROM hub_artifacts WHERE ${where.join(' AND ')} ORDER BY created_at DESC,id DESC LIMIT ?`,
        )
        .all(...args) as Row[]
    ).map((r) => this.public(r));
  }
  private persist(
    p: HubPrincipal,
    i: ArtifactInput,
    mime: string,
    size: number,
    checksum: string | null,
    key: string | null,
  ) {
    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO hub_artifacts(id,project_id,task_id,workflow_id,uploader,name,mime,size,checksum,storage_key,external_url,created_at,sha,revision,visibility,build_meta) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        i.projectId,
        i.taskId ?? null,
        i.workflowId ?? null,
        p.id,
        i.name,
        mime,
        size,
        checksum,
        key,
        i.externalUrl ?? null,
        Date.now(),
        i.sha ?? null,
        i.revision ?? null,
        i.visibility ?? 'project',
        JSON.stringify({
          version: redact(i.buildVersion),
          timestamp: i.buildTimestamp ?? null,
          testStatus: redact(i.testStatus),
          releaseNotes: redact(i.releaseNotes),
        }),
      );
    return this.get(p, id);
  }
  async ingest(
    p: HubPrincipal,
    i: ArtifactInput,
    stream: AsyncIterable<Uint8Array>,
    declaredSize?: number,
    validateSource?: () => Promise<void>,
  ) {
    this.validate(p, i);
    if (i.externalUrl != null) throw Error('Use approved external registration');
    const policy = this.policy(i.projectId),
      mime = MIME[extname(i.name).toLowerCase()];
    if (!mime || !policy.allowedMimes.includes(mime) || (i.mime && i.mime !== mime))
      throw Error('Extension/MIME not allowed');
    const max = mime.startsWith('image/')
      ? policy.imageBytes
      : mime.startsWith('video/')
        ? policy.videoBytes
        : mime.startsWith('audio/')
          ? policy.audioBytes
          : policy.documentBytes;
    if (
      declaredSize !== undefined &&
      (!Number.isSafeInteger(declaredSize) || declaredSize < 1 || declaredSize > max)
    )
      throw Error('Upload size exceeds policy');
    const used = Number(
        (this.db.prepare('SELECT COALESCE(SUM(size),0) n FROM hub_artifact_blobs').get() as Row).n,
      ),
      projectUsed = Number(
        (
          this.db
            .prepare('SELECT COALESCE(SUM(size),0) n FROM hub_artifact_blobs WHERE project_id=?')
            .get(i.projectId) as Row
        ).n,
      );
    const reserved = Number(
        (this.db.prepare('SELECT COALESCE(SUM(size),0) n FROM hub_upload_reservations').get() as Row).n,
      ),
      projectReserved = Number(
        (
          this.db
            .prepare('SELECT COALESCE(SUM(size),0) n FROM hub_upload_reservations WHERE project_id=?')
            .get(i.projectId) as Row
        ).n,
      );
    const reservation = declaredSize ?? max;
    if (
      this.active >= Math.min(this.defaults.concurrentUploads, policy.concurrentUploads) ||
      used + reserved + reservation > this.defaults.totalBytes ||
      projectUsed + projectReserved + reservation > policy.totalBytes
    )
      throw Error('Storage/concurrency limit reached');
    const uploadId = randomUUID();
    this.db
      .prepare('INSERT INTO hub_upload_reservations VALUES(?,?,?,?)')
      .run(uploadId, i.projectId, reservation, Date.now());
    this.liveUploads.add(uploadId);
    this.active++;
    let publishing: string | undefined;
    let temporary: string | undefined;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      if ((await realpath(this.root)) !== this.root) throw Error('Storage root changed');
      const staging = join(this.root, '.incoming');
      await mkdir(staging, { recursive: true });
      if (!within(this.root, await realpath(staging))) throw Error('Storage junction escape');
      temporary = join(staging, uploadId);
      handle = await open(temporary, 'wx', 0o600);
      const hash = createHash('sha256');
      let size = 0;
      let head = Buffer.alloc(0);
      const text = mime.startsWith('text/') || mime === 'application/json';
      const decoder = text ? new TextDecoder('utf-8', { fatal: true }) : null;
      let jsonText = '';
      for await (const raw of stream) {
        const chunk = Buffer.from(raw);
        size += chunk.length;
        if (size > max || size > reservation) throw Error('Upload size exceeds policy');
        if (head.length < 512) head = Buffer.concat([head, chunk.subarray(0, 512 - head.length)]);
        if (text) {
          const decoded = decoder!.decode(chunk, { stream: true });
          if (decoded.includes('\0')) throw Error('Binary content in text artifact');
          if (mime === 'application/json') jsonText += decoded;
        }
        hash.update(chunk);
        await handle.writeFile(chunk);
      }
      if (!size || (declaredSize !== undefined && size !== declaredSize)) throw Error('Incomplete upload');
      if (text) {
        const tail = decoder!.decode();
        if (mime === 'application/json') JSON.parse(jsonText + tail);
      } else if (!signatureMatches(mime, head)) throw Error('File signature does not match MIME');
      await handle.sync();
      await handle.close();
      handle = undefined;
      if (validateSource) await validateSource();
      this.validate(p, i);
      const checksum = hash.digest('hex'),
        projectKey = createHash('sha256').update(i.projectId).digest('hex').slice(0, 24),
        directory = join(this.root, projectKey);
      await mkdir(directory, { recursive: true });
      if (!within(this.root, await realpath(directory))) throw Error('Storage junction escape');
      const key = `${projectKey}/${checksum}`,
        destination = join(this.root, key);
      if (this.busyKeys.has(key)) throw Error('Blob busy; retry upload');
      this.busyKeys.add(key);
      publishing = key;
      this.db
        .prepare(
          'INSERT OR IGNORE INTO hub_artifact_blobs(storage_key,project_id,size,checksum) VALUES(?,?,?,?)',
        )
        .run(key, i.projectId, size, checksum);
      if (existsSync(destination)) {
        const real = await realpath(destination);
        if (real !== destination || !within(this.root, real) || !lstatSync(real).isFile())
          throw Error('Storage file escape');
        const existingHash = createHash('sha256');
        for await (const chunk of createReadStream(real)) existingHash.update(chunk);
        if (existingHash.digest('hex') !== checksum) throw Error('Immutable blob checksum mismatch');
      } else
        try {
          await link(temporary, destination);
        } catch (error: any) {
          if (error.code !== 'EEXIST') throw error;
          const linked = await realpath(destination);
          if (linked !== destination || !within(this.root, linked)) throw Error('Storage link escape');
          const check = createHash('sha256');
          for await (const chunk of createReadStream(linked)) check.update(chunk);
          if (check.digest('hex') !== checksum) throw Error('Concurrent blob checksum mismatch');
        }
      this.db.prepare("UPDATE hub_artifact_blobs SET state='stored' WHERE storage_key=?").run(key);
      this.validate(p, i);
      return this.persist(p, i, mime, size, checksum, key);
    } catch (error: any) {
      if (error instanceof SyntaxError) throw Error('Invalid JSON artifact');
      if (error.code) throw Error(`Artifact I/O rejected (${error.code})`);
      throw error;
    } finally {
      if (publishing) this.busyKeys.delete(publishing);
      if (handle) await handle.close().catch(() => {});
      if (temporary) await unlink(temporary).catch(() => {});
      this.db.prepare('DELETE FROM hub_upload_reservations WHERE id=?').run(uploadId);
      this.liveUploads.delete(uploadId);
      this.active--;
    }
  }
  async registerLocal(p: HubPrincipal, i: ArtifactInput, path: string) {
    this.validate(p, i);
    const roots = this.policy(i.projectId).allowedRoots.filter((root) =>
      within(resolve(root), resolve(path)),
    );
    if (
      !isAbsolute(path) ||
      !roots.length ||
      /^[/\\]{2}/.test(path) ||
      path.slice(2).includes(':') ||
      path.split(/[\\/]/).includes('..')
    )
      throw Error('Local artifact outside approved roots');
    let actual: string;
    try {
      actual = realpathSync(path);
      if (
        !roots.some((root) => realpathSync(root) === resolve(root) && within(resolve(root), actual)) ||
        lstatSync(actual).nlink !== 1 ||
        extname(actual).toLowerCase() !== extname(i.name).toLowerCase()
      )
        throw Error();
    } catch {
      throw Error('Local artifact outside approved roots or unavailable');
    }
    const before = statSync(actual);
    if (!before.isFile()) throw Error('Regular artifact file required');
    const handle = await open(actual, 'r');
    try {
      const opened = await handle.stat();
      if (opened.dev !== before.dev || opened.ino !== before.ino || (await realpath(path)) !== actual)
        throw Error('Local file changed during registration');
      return await this.ingest(p, i, handle.createReadStream({ autoClose: false }), opened.size, async () => {
        let stable = false;
        try {
          const after = await stat(actual);
          stable =
            after.dev === opened.dev &&
            after.ino === opened.ino &&
            after.nlink === 1 &&
            after.size === opened.size &&
            after.mtimeMs === opened.mtimeMs &&
            (await realpath(path)) === actual;
        } catch {
          /* unavailable */
        }
        if (!stable) throw Error('Local file changed during registration');
      });
    } finally {
      await handle.close();
    }
  }
  external(p: HubPrincipal, i: ArtifactInput) {
    this.validate(p, i);
    const url = safeLink(i.externalUrl);
    if (!url || !this.policy(i.projectId).externalHosts.includes(new URL(url).hostname))
      throw Error('External provider not approved');
    if (i.checksum && !/^[a-f0-9]{64}$/i.test(i.checksum)) throw Error('Invalid checksum');
    if (i.size != null && (!Number.isSafeInteger(i.size) || i.size < 0)) throw Error('Invalid size');
    return this.persist(
      p,
      { ...i, externalUrl: url },
      'application/x-external-artifact',
      i.size ?? 0,
      i.checksum ?? null,
      null,
    );
  }
  content(p: HubPrincipal, id: string) {
    this.get(p, id);
    const r = this.db.prepare('SELECT storage_key FROM hub_artifacts WHERE id=?').get(id) as Row;
    if (!r.storage_key) throw Error('External artifact has no local bytes');
    const path = resolve(this.root, r.storage_key);
    if (
      realpathSync(this.root) !== this.root ||
      !within(this.root, path) ||
      !within(this.root, realpathSync(path)) ||
      realpathSync(path) !== path ||
      !lstatSync(path).isFile()
    )
      throw Error('Artifact storage escape');
    return path;
  }
  preserve(p: HubPrincipal, id: string, preserved: boolean) {
    if (p.type !== 'owner') throw Error('Owner required');
    this.get(p, id);
    this.db.prepare('UPDATE hub_artifacts SET preserved=? WHERE id=?').run(preserved ? 1 : 0, id);
    return this.get(p, id);
  }
  async verify(p: HubPrincipal, id: string) {
    const a = this.get(p, id);
    if (a.externalUrl)
      return { id, verified: false, reason: 'External checksum supplied by uploader; bytes not fetched' };
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(this.content(p, id))) hash.update(chunk);
    if (hash.digest('hex') !== a.checksum) throw Error('Artifact integrity mismatch');
    return { id, verified: true, checksum: a.checksum };
  }
  stalled(p: HubPrincipal) {
    if (p.type !== 'owner') throw Error('Owner required');
    return (this.db.prepare('SELECT * FROM hub_upload_reservations').all() as Row[])
      .filter((r) => !this.liveUploads.has(r.id))
      .map((r) => ({ id: r.id, projectId: r.project_id, reservedBytes: r.size, createdAt: r.created_at }));
  }
  async recoverStaged(p: HubPrincipal, id: string, confirmation: string) {
    if (
      p.type !== 'owner' ||
      !/^[a-f0-9-]{36}$/i.test(id) ||
      confirmation !== `REMOVE STAGED ${id}` ||
      this.liveUploads.has(id)
    )
      throw Error('Explicit Owner confirmation for inactive upload required');
    if (!this.stalled(p).some((r) => r.id === id)) throw Error('Staged upload unavailable');
    const path = join(this.root, '.incoming', id);
    if (existsSync(path)) {
      if (realpathSync(path) !== path || !within(this.root, realpathSync(path)) || !lstatSync(path).isFile())
        throw Error('Staged upload escape');
      await unlink(path);
    }
    this.db.prepare('DELETE FROM hub_upload_reservations WHERE id=?').run(id);
    return { recovered: true };
  }
  private async releaseUnused(key: string): Promise<number> {
    if (!/^[a-f0-9]{24}\/[a-f0-9]{64}$/.test(key) || this.busyKeys.has(key))
      throw Error('Cleanup pending; retry plan');
    this.busyKeys.add(key);
    try {
      if (
        this.db.prepare(`SELECT 1 FROM hub_artifacts WHERE storage_key=? AND ${retainedReference}`).get(key)
      )
        return 0;
      const blob = this.db.prepare('SELECT size FROM hub_artifact_blobs WHERE storage_key=?').get(key) as
        Row | undefined;
      if (!blob) return 0;
      const path = join(this.root, key);
      if (realpathSync(this.root) !== this.root || realpathSync(dirname(path)) !== dirname(path))
        throw Error('Unsafe blob directory');
      try {
        if (realpathSync(path) !== path || !lstatSync(path).isFile()) throw Error('Unsafe blob path');
        await unlink(path);
      } catch (e: any) {
        if (e.code !== 'ENOENT') throw Error('Cleanup pending; retry plan');
      }
      this.db.prepare('DELETE FROM hub_artifact_blobs WHERE storage_key=?').run(key);
      return Number(blob.size);
    } finally {
      this.busyKeys.delete(key);
    }
  }
  private unreferenced() {
    return (
      this.db
        .prepare(
          `SELECT b.storage_key,b.project_id,b.size FROM hub_artifact_blobs b WHERE NOT EXISTS (SELECT 1 FROM hub_artifacts a WHERE a.storage_key=b.storage_key AND ${retainedReference}) LIMIT 100`,
        )
        .all() as Row[]
    )
      .filter((r) => !this.busyKeys.has(r.storage_key))
      .map((r) => ({
        recoveryId: createHash('sha256').update(r.storage_key).digest('hex'),
        projectId: r.project_id,
        size: r.size,
        key: r.storage_key,
      }));
  }
  async recoverOrphan(p: HubPrincipal, id: string, confirmation: string) {
    if (p.type !== 'owner' || confirmation !== 'REMOVE ORPHAN ' + id)
      throw Error('Explicit Owner confirmation required');
    const row = this.unreferenced().find((r) => r.recoveryId === id);
    if (!row) throw Error('Orphan unavailable');
    return { reclaimedBytes: await this.releaseUnused(row.key) };
  }
  storage(p: HubPrincipal) {
    const artifacts = this.list(p, { limit: 100 });
    const scope = p.projects;
    const where = scope ? `WHERE project_id IN (${scope.map(() => '?').join(',') || "''"})` : '';
    return {
      usedBytes: Number(
        (
          this.db
            .prepare(`SELECT COALESCE(SUM(size),0) n FROM hub_artifact_blobs ${where}`)
            .get(...(scope ?? [])) as Row
        ).n,
      ),
      maxBytes: this.defaults.totalBytes,
      activeUploads: this.active,
      retentionAutomatic: false,
      orphans: p.type === 'owner' ? this.unreferenced().map(({ key, ...info }) => info) : [],
      pendingCleanup:
        p.type === 'owner'
          ? this.db.prepare('SELECT id FROM hub_cleanup_plans WHERE consumed=1 AND actor=?').all(p.id)
          : [],
      artifacts,
    };
  }
  planCleanup(p: HubPrincipal, ids: string[]) {
    if (p.type !== 'owner' || ids.length < 1 || ids.length > 100)
      throw Error('Owner and 1–100 artifacts required');
    for (const id of ids) {
      const a = this.get(p, id);
      if (a.preserved || a.evidence) throw Error('Preserved/review evidence cannot be deleted');
    }
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO hub_cleanup_plans VALUES(?,?,?,?,0)')
      .run(id, p.id, JSON.stringify(ids), Date.now() + 300000);
    return { planId: id, artifactIds: ids, confirmation: `DELETE ${id}`, expiresInSeconds: 300 };
  }
  async cleanup(p: HubPrincipal, id: string, confirmation: string) {
    if (p.type !== 'owner' || confirmation !== `DELETE ${id}`)
      throw Error('Explicit Owner confirmation required');
    const plan = this.db
      .prepare(
        'SELECT * FROM hub_cleanup_plans WHERE id=? AND actor=? AND (consumed=1 OR (consumed=0 AND expires_at>?))',
      )
      .get(id, p.id, Date.now()) as Row | undefined;
    if (!plan) throw Error('Cleanup plan unavailable');
    const ids = json(plan.ids, []) as string[];
    if (!plan.consumed) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        for (const aid of ids) {
          const a = this.get(p, aid);
          if (a.preserved || a.evidence) throw Error('Evidence became protected');
          this.db.prepare('UPDATE hub_artifacts SET deleted=1 WHERE id=?').run(aid);
        }
        this.db.prepare('UPDATE hub_cleanup_plans SET consumed=1 WHERE id=?').run(id);
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    }
    // Stage 1 is durable. A retry after interruption resumes unlink only for unreferenced blobs.
    const keys = new Set(
      ids
        .map(
          (aid) =>
            (
              this.db
                .prepare('SELECT storage_key FROM hub_artifacts WHERE id=? AND deleted=1')
                .get(aid) as Row
            )?.storage_key,
        )
        .filter(Boolean),
    );
    let reclaimedBytes = 0;
    for (const key of keys) reclaimedBytes += await this.releaseUnused(key);
    this.db.prepare('UPDATE hub_cleanup_plans SET consumed=2 WHERE id=?').run(id);
    return { deletedMetadata: ids.length, reclaimedBytes };
  }
}
