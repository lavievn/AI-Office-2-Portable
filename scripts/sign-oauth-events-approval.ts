import { createPrivateKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

function main() {
  const {values} = parseArgs({options: {
    keygen: {type: 'boolean'}, sign: {type: 'boolean'}, key: {type: 'string'},
    sha: {type: 'string'}, resource: {type: 'string'}, 'ttl-hours': {type: 'string'},
  }});
  if (!!values.keygen === !!values.sign || !values.key)
    throw new Error('Use --keygen --key <new-private-key-path> or --sign --key <path> --sha <sha> --resource <url> --ttl-hours <n>');

  const requested = resolve(values.key);
  const keyPath = values.keygen ? join(realpathSync(dirname(requested)), basename(requested)) : realpathSync(requested);
  if (/^\.env(?:\.|$)/i.test(basename(keyPath))) throw new Error('Choose a dedicated private key file');
  for (let dir = dirname(keyPath); ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git')) || dir === realpathSync(resolve(import.meta.dirname, '..')))
      throw new Error('Keep the private key outside the repository');
    if (dir === dirname(dir)) break;
  }
  if (values.keygen) {
    const {publicKey, privateKey} = generateKeyPairSync('ed25519');
    writeFileSync(keyPath, privateKey.export({format: 'pem', type: 'pkcs8'}), {flag: 'wx', mode: 0o600});
    console.log(publicKey.export({format: 'der', type: 'spki'}).toString('base64'));
    return;
  }

  const commitSha = values.sha;
  const resourceUrl = values.resource;
  const ttl = Number(values['ttl-hours']) * 3_600_000;
  if (!commitSha || !/^[0-9a-f]{40}$/i.test(commitSha) || !resourceUrl ||
      new URL(resourceUrl).protocol !== 'https:' || !Number.isSafeInteger(ttl) || ttl <= 0 || ttl > 7 * 86_400_000)
    throw new Error('Supply a full commit SHA, an HTTPS resource URL and a positive TTL of at most 168 hours');
  const key = createPrivateKey(readFileSync(keyPath));
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected an Ed25519 private key');
  const issuedAt = Date.now();
  const payload = {version: 1, scope: 'mcp-oauth-events', commitSha, resourceUrl, issuedAt,
    expiresAt: issuedAt + ttl, nonce: randomBytes(16).toString('hex')};
  const signature = sign(null, Buffer.from(JSON.stringify(payload)), key).toString('base64');
  console.log(JSON.stringify({payload, signature}));
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Signing failed');
  process.exitCode = 1;
}
