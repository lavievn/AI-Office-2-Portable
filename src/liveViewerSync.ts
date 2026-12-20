import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cp, mkdir, mkdtemp, rm, writeFile, readdir, lstat } from 'node:fs/promises';
import { readFileSync, writeFileSync, unlinkSync, existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { sanitizeSnapshot, encryptStatus } from './liveViewer.ts';
const exec = promisify(execFile);
const statusRepositories = new Map<string, string>();

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (err: any) { return err?.code === 'EPERM'; }
}

/** Single-instance PID lock with atomic creation and automatic stale-lock recovery after crashes/restarts. */
export function acquireViewerSyncLock(lockPath = resolve('.viewer-daemon.lock'), pid = process.pid): boolean {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lockPath, String(pid), { encoding: 'utf8', flag: 'wx' });
      return true;
    } catch (err: any) {
      if (err?.code !== 'EEXIST') return false;
      try {
        const existingPid = Number(readFileSync(lockPath, 'utf8').trim());
        if (existingPid && existingPid !== pid && isPidAlive(existingPid)) return false;
        if (existingPid === pid) return true;
        unlinkSync(lockPath);
      } catch {
        try { unlinkSync(lockPath); } catch { return false; }
      }
    }
  }
  return false;
}

export function releaseViewerSyncLock(lockPath = resolve('.viewer-daemon.lock'), pid = process.pid): void {
  try {
    if (!existsSync(lockPath)) return;
    const existingPid = Number(readFileSync(lockPath, 'utf8').trim());
    if (!existingPid || existingPid === pid) unlinkSync(lockPath);
  } catch { /* ignore */ }
}

// No shell interpolation, no credentials in arguments/logs, no source checkout mutations.
export async function publishViewer(payload: unknown, env = process.env, run = exec, statusOnly = false, assetRoot = resolve('viewer-dist')) {
  const remote = env.LIVE_VIEWER_GIT_REMOTE ?? '';
  const branch = env.LIVE_VIEWER_GIT_BRANCH || 'gh-pages';
  if (branch !== 'gh-pages' || !/^(https:\/\/github\.com\/[^\s/@]+\/[^\s?#@]+|git@github\.com:[^\s/]+\/[^\s?#]+)$/.test(remote)) throw Error('Viewer requires a GitHub remote and gh-pages branch');
  const root = resolve('.viewer-publish'); await mkdir(root, { recursive: true });
  const directory = statusOnly && statusRepositories.get(remote) || await mkdtemp(join(root, 'publish-'));
  if (statusOnly) statusRepositories.set(remote, directory);
  const git = (...args: string[]) => run('git', ['-c', 'core.autocrlf=false', '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', ...args], { cwd: directory, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, timeout: 180000, maxBuffer: 16 * 1024 * 1024 });
  try {
    await git('init', '--initial-branch=gh-pages');
    await git('remote', 'remove', 'origin').catch(() => {});
    await git('remote', 'add', 'origin', remote);
    const listing = await git('ls-remote', '--heads', 'origin', `refs/heads/${branch}`);
    const previous = listing.stdout.trim().split(/\s/)[0];
    if (previous) { await git('fetch', '--depth=1', 'origin', branch); await git('reset', '--hard', 'FETCH_HEAD'); }
    if (!statusOnly) {
      // Export only known build outputs. Never copy the backend or source repository.
      for (const name of ['index.html','viewer-mode.js','viewer-layout.json','js','models','vendor']) {
        const source = resolve(assetRoot, name);
        const check = async (path: string): Promise<void> => {
          const stat = await lstat(path);
          if (stat.isSymbolicLink()) throw Error('Symlink in viewer build');
          if (stat.isDirectory()) for (const child of await readdir(path)) await check(join(path, child));
        };
        await check(source); await cp(source, join(directory, name), { recursive: true });
      }
    }
    await rm(join(directory, 'live-status.json'), { force: true });
    await rm(join(directory, 'live-status.enc.json'), { force: true });
    const pass = env.LIVE_VIEWER_PASSPHRASE;
    await writeFile(join(directory, pass ? 'live-status.enc.json' : 'live-status.json'), JSON.stringify(pass ? encryptStatus(payload, pass) : payload));
    await writeFile(join(directory, '.nojekyll'), '');
    await git('add', '--all');
    const tree = (await git('write-tree')).stdout.trim();
    // Honor the workstation's no-force-push policy. Initial publish is orphan;
    // subsequent publishes are fast-forward commits until owner policy changes.
    const args = ['-c','user.name=Live Viewer','-c','user.email=viewer@users.noreply.github.com','commit-tree',tree, '-m','Update read-only live viewer'];
    if (previous) args.push('-p', previous);
    const commit = (await git(...args)).stdout.trim();
    await git('push', 'origin', `${commit}:refs/heads/${branch}`);
  } finally {
    if (!statusOnly) await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EBUSY') throw error;
      // A Windows lock must not turn a successful remote push into a failed publish.
      console.warn('[live-viewer] Owned temporary checkout still locked; retained under .viewer-publish');
    });
  }
}
/** Remove owned `publish-*` staging checkouts not used by this process. Best effort. */
export async function sweepStaleViewerCheckouts(root = resolve('.viewer-publish')): Promise<number> {
  const inUse = new Set([...statusRepositories.values()].map(p => resolve(p)));
  let removed = 0;
  let entries: string[];
  try { entries = await readdir(root); } catch { return 0; }
  for (const name of entries) {
    if (!name.startsWith('publish-')) continue;
    const path = resolve(root, name);
    if (inUse.has(path)) continue;
    try {
      if (!(await lstat(path)).isDirectory()) continue;
      await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      removed++;
    } catch { /* locked on Windows: retry on next start */ }
  }
  if (removed) console.log(`[live-viewer] Removed ${removed} stale staging checkout(s) from .viewer-publish`);
  return removed;
}

export function startViewerSync(snapshot: () => unknown | Promise<unknown>, env = process.env, publish = publishViewer) {
  if (env.LIVE_VIEWER_SYNC_ENABLED !== 'true') return () => {};
  const lockPath = env.LIVE_VIEWER_LOCK_PATH ? resolve(env.LIVE_VIEWER_LOCK_PATH) : resolve('.viewer-daemon.lock');
  if (!acquireViewerSyncLock(lockPath)) {
    console.warn('[live-viewer] Another live viewer sync publisher is already active; skipping duplicate publisher.');
    return () => {};
  }
  // Holding the lock means no other publisher owns a staging checkout. Checkouts left by
  // earlier processes (one status repo per restart, or EBUSY-retained full publishes)
  // are never reused, so remove them instead of letting .viewer-publish grow forever.
  const configured = Number(env.LIVE_VIEWER_INTERVAL_SEC ?? 15);
  const interval = Number.isFinite(configured) ? Math.max(10, configured) * 1000 : 15000;
  const configuredHeartbeat = Number(env.LIVE_VIEWER_HEARTBEAT_SEC ?? 180);
  const heartbeatMs = Number.isFinite(configuredHeartbeat) && configuredHeartbeat > 0 ? Math.max(30, configuredHeartbeat) * 1000 : 0;
  // busy stays true until the sweep finishes so no tick creates a checkout mid-sweep.
  let previous = '', busy = true, lastPublishAt = 0;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const payload = sanitizeSnapshot(await snapshot());
      const signature = JSON.stringify({ ...payload, updatedAt: null, activeTasks: payload.activeTasks.map((t: any) => ({ ...t, durationSec: 0 })) });
      const heartbeatDue = heartbeatMs > 0 && lastPublishAt > 0 && (Date.now() - lastPublishAt >= heartbeatMs);
      if (signature !== previous || heartbeatDue) {
        await publish(payload, env, exec, true);
        previous = signature;
        lastPublishAt = Date.now();
      }
    } catch { console.error('[live-viewer] Publish failed; will retry (details suppressed to protect credentials)'); }
    finally { busy = false; }
  };
  const timer = setInterval(tick, interval); timer.unref();
  void sweepStaleViewerCheckouts().catch(() => 0).finally(() => { busy = false; void tick(); });
  return () => { clearInterval(timer); releaseViewerSyncLock(lockPath); };
}
