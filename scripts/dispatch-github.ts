// One-command GitHub Issue -> AI Office 2.0 dispatcher (for Codex CLI / mobile remote control)
// Usage:
//   npm run dispatch            -> dispatches ALL open "ready-for-office" issues
//   npm run dispatch -- 38      -> dispatches GitHub issue #38
//   npm run dispatch -- 38 39   -> dispatches GitHub issues #38 and #39
import 'dotenv/config';
import { existsSync, readFileSync } from 'node:fs';

const PORT = Number(process.env.PORT ?? 4800);
const BASE_URL = `http://127.0.0.1:${PORT}`;
const TOKEN = process.env.OFFICE_TOKEN
  || (existsSync('data/.office-token') ? readFileSync('data/.office-token', 'utf8').trim() : '');

if (!TOKEN) {
  console.error('Error: AI Office 2.0 token not found. Make sure AI Office 2.0 is running (start-windows.bat).');
  process.exit(1);
}

async function post(path: string, body: Record<string, unknown>) {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-office-token': TOKEN },
    body: JSON.stringify(body),
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function dispatchSummary(d: any) {
  if (d.pipeline) return `#${d.issueNumber} -> Pipeline ${d.pipeline.id.slice(0, 8)} | ${d.pipeline.mode} | ${d.pipeline.status} | ${d.pipeline.title}`;
  return `#${d.issueNumber} -> Task ${d.task.id.slice(0, 8)} | Agent: ${d.task.agentId}${d.task.reviewerAgentId ? ` | Reviewer: ${d.task.reviewerAgentId}` : ''} | ${d.task.title}`;
}

async function main() {
  const args = process.argv.slice(2).filter(Boolean);
  const repoFlagIdx = args.indexOf('--repo');
  let repo: string | undefined;
  if (repoFlagIdx >= 0) {
    repo = args[repoFlagIdx + 1];
    args.splice(repoFlagIdx, 2);
  }

  const numbers = args.map(a => Number(a.replace(/^#/, ''))).filter(n => Number.isInteger(n) && n > 0);
  if (numbers.length === 0) {
    const res = await post('/api/github/dispatch-all', repo ? { repo } : {});
    if (!res.count) {
      console.log(`No open "ready-for-office" issues found in ${res.repo}.`);
      return;
    }
    console.log(`Dispatched ${res.count} issue(s) from ${res.repo}:`);
    for (const d of res.dispatched) {
      console.log(`  - ${dispatchSummary(d)}`);
    }
    if (res.errors?.length) {
      console.error('Errors:', res.errors);
      process.exitCode = 1;
    }
    return;
  }

  for (const num of numbers) {
    const d = await post('/api/github/dispatch-issue', { number: num, ...(repo ? { repo } : {}) });
    console.log(`Dispatched ${dispatchSummary(d)}`);
  }
}

main().catch(err => {
  console.error('Dispatch failed:', err.message || err);
  process.exit(1);
});
