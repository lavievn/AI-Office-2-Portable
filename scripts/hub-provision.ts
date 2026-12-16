// Offline CLI. No db singleton, server, adapters, credentials in arguments or default DB path.
import { backup, DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdtempSync, realpathSync, statSync } from 'node:fs';
import { resolve, join, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { HubSecurity } from '../src/hubSecurity.ts';
export async function backupOffice(path: string, parent: string) {
  if (!isAbsolute(path) || !isAbsolute(parent) || !statSync(path).isFile() || !statSync(parent).isDirectory())
    throw Error('Explicit absolute source and protected backup directory required');
  const source = new DatabaseSync(realpathSync(path), { readOnly: true });
  const target = join(mkdtempSync(join(realpathSync(parent), 'office-backup-')), 'office.db');
  try {
    source.prepare('SELECT id FROM events LIMIT 1').get();
    await backup(source, target);
  } finally {
    source.close();
  }
  const check = new DatabaseSync(target, { readOnly: true });
  try {
    if (check.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok')
      throw Error('Backup integrity failure');
  } finally {
    check.close();
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(target)) hash.update(chunk);
  return { target, sha256: hash.digest('hex') };
}
async function main() {
  const [mode, path, parent] = process.argv.slice(2);
  if (!['--backup', '--bootstrap-offline'].includes(mode) || !path || !parent || !existsSync(path))
    throw Error('Explicit mode, source DB and backup directory required');
  if (mode === '--bootstrap-offline' && process.stdin.isTTY)
    throw Error('Use redirected input from an approved secret manager');
  const result = await backupOffice(path, parent);
  console.log(JSON.stringify(result));
  if (mode === '--backup') return;
  let data = '';
  for await (const chunk of process.stdin) {
    data += chunk;
    if (data.length > 4096) throw Error('Invalid input');
  }
  const input = JSON.parse(data);
  data = '';
  if (input.confirm !== 'PROVISION OFFLINE OWNER' || typeof input.password !== 'string')
    throw Error('Explicit offline confirmation required');
  const db = new DatabaseSync(realpathSync(path));
  try {
    const auth = new HubSecurity(db, { origins: [] });
    await auth.bootstrapOwner(input.username, input.password);
    console.log('Initial Owner provisioned. Remote access remains disabled by default.');
  } finally {
    db.close();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch(() => {
    console.error(
      'Provisioning failed. Verify paths, backup, offline state and input. No credentials printed.',
    );
    process.exitCode = 1;
  });
