// Zero-MCP Peer Co-Lead CLI for Antigravity Local (Windows/Linux/macOS) <-> AI Office 2.0.
// Automatically reads OFFICE_TOKEN from .env or data/.office-token so local Antigravity sessions
// can share, claim, progress, complete, hand off, and smart-route tasks without MCP UI setup.
//
// Usage:
//   npm run neon:inbox
//   npm run neon:claim -- [taskId]
//   npm run neon:progress -- <taskId> "<message>"
//   npm run neon:complete -- <taskId> "<result>" [--handoff <agentId> "<prompt>"] [--failed]
//   npm run neon:route -- "<prompt>" [--title "<title>"]
import 'dotenv/config';
import { existsSync, readFileSync } from 'node:fs';

const PORT = Number(process.env.PORT ?? 4800);
const BASE_URL = (process.env.AI_OFFICE_URL || `http://127.0.0.1:${PORT}`).replace(/\/+$/, '');
const TOKEN = (process.env.OFFICE_TOKEN || '').trim()
  || (existsSync('data/.office-token') ? readFileSync('data/.office-token', 'utf8').trim() : '');

async function apiReq(path: string, method = 'GET', body?: unknown) {
  if (!TOKEN) {
    throw new Error('OFFICE_TOKEN not found in .env or data/.office-token. Start AI Office 2.0 first.');
  }
  const res = await fetch(`${BASE_URL}/api${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-office-token': TOKEN },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function getFlag(args: string[], flag: string): string | null {
  const idx = args.indexOf(flag);
  if (idx < 0 || idx + 1 >= args.length) return null;
  return args[idx + 1];
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const agentId = getFlag(rest, '--agent') || 'neon';
  const label = getFlag(rest, '--label') || 'Antigravity (Neon)';

  if (!cmd || cmd === 'help' || cmd === '--help') {
    console.log([
      'AI Office 2.0 Peer Co-Lead CLI (Zero-MCP)',
      '  npm run neon:inbox',
      '  npm run neon:claim -- [taskId]',
      '  npm run neon:progress -- <taskId> "<message>"',
      '  npm run neon:complete -- <taskId> "<result>" [--handoff <agentId> "<prompt>"] [--failed]',
      '  npm run neon:route -- "<prompt>" [--title "<title>"]',
    ].join('\n'));
    return;
  }

  if (cmd === 'inbox') {
    const data = await apiReq(`/external-worker/inbox?agentId=${encodeURIComponent(agentId)}`);
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (cmd === 'claim') {
    const taskId = rest[0] && !rest[0].startsWith('--') ? rest[0] : undefined;
    const data = await apiReq('/external-worker/claim', 'POST', { taskId, agentId, workerLabel: label });
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (cmd === 'progress') {
    const taskId = rest[0];
    const message = rest[1];
    if (!taskId || !message) throw new Error('Usage: neon:progress -- <taskId> "<message>"');
    const data = await apiReq(`/external-worker/tasks/${encodeURIComponent(taskId)}/progress`, 'POST', { message });
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (cmd === 'complete') {
    const taskId = rest[0];
    const result = rest[1];
    if (!taskId || !result) throw new Error('Usage: neon:complete -- <taskId> "<result>" [--handoff <agentId> "<prompt>"]');
    const handoffIdx = rest.indexOf('--handoff');
    const handoffAgentId = handoffIdx >= 0 ? rest[handoffIdx + 1] ?? null : null;
    const handoffPrompt = handoffIdx >= 0 ? rest[handoffIdx + 2] ?? null : null;
    const status = rest.includes('--failed') ? 'failed' : 'done';
    const data = await apiReq(`/external-worker/tasks/${encodeURIComponent(taskId)}/complete`, 'POST', {
      result,
      status,
      handoffAgentId,
      handoffPrompt,
    });
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (cmd === 'route') {
    const prompt = rest[0];
    if (!prompt) throw new Error('Usage: neon:route -- "<prompt>" [--title "<title>"]');
    const title = getFlag(rest, '--title') || '';
    const data = await apiReq('/router/preview', 'POST', { title, prompt });
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  if (cmd === 'reroute') {
    const targetAgentId = getFlag(rest, '--to') || undefined;
    const fam = getFlag(rest, '--model') || getFlag(rest, '--family') || null;
    const preferredFamily = fam === 'claude' || fam === 'gpt' ? fam : null;
    const data = await apiReq('/tasks/reroute-queued', 'POST', { targetAgentId, preferredFamily });
    console.log(JSON.stringify(data, null, 2));
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run with --help for usage.`);
}

main().catch(err => {
  console.error('neon-peer error:', err.message || err);
  process.exit(1);
});
