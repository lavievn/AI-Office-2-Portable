#!/usr/bin/env node
// Claude Code statusline command → AI Office Quota Guardian (zero LLM calls).
//
// Claude Code pipes its documented statusline JSON to this script on stdin. For Pro/Max/Ultra plans that JSON
// carries `rate_limits.five_hour` / `rate_limits.seven_day` with `used_percentage` (0..100) and
// `resets_at` (epoch seconds), after the session's first API response. This script keeps ONLY those
// fields plus a timestamp, writes them atomically to the office snapshot file, and prints a short status line.
//
// Opt-in (the Owner enables it; the office never edits ~/.claude/settings.json):
//   "statusLine": { "type": "command",
//     "command": "node \"<AI-Office-2-Root>/scripts/claude-statusline-quota.mjs\"" }
// Override the target with env AI_OFFICE_CLAUDE_RATE_FILE.
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const target = resolve(process.env.AI_OFFICE_CLAUDE_RATE_FILE || join(here, '..', 'data', 'claude-rate-limits.json'));

let raw = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { raw += d; });
process.stdin.on('end', () => {
  let j = {};
  try { j = JSON.parse(raw || '{}'); } catch { /* ignore malformed input */ }
  const rl = j && typeof j.rate_limits === 'object' && j.rate_limits ? j.rate_limits : null;
  const pick = (w) => (w && typeof w.used_percentage === 'number' ? { used_percentage: w.used_percentage, resets_at: w.resets_at ?? null } : undefined);
  const parts = [];
  if (rl) {
    const snap = { observedAt: Date.now(), rate_limits: { five_hour: pick(rl.five_hour), seven_day: pick(rl.seven_day) } };
    if (snap.rate_limits.five_hour || snap.rate_limits.seven_day) {
      try {
        mkdirSync(dirname(target), { recursive: true });
        const tmp = `${target}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify(snap));
        renameSync(tmp, target);
      } catch { /* statusline must never fail */ }
    }
    if (snap.rate_limits.five_hour) parts.push(`5h ${Math.round(snap.rate_limits.five_hour.used_percentage)}%`);
    if (snap.rate_limits.seven_day) parts.push(`7d ${Math.round(snap.rate_limits.seven_day.used_percentage)}%`);
  }
  const model = j?.model?.display_name ? `${j.model.display_name}` : 'Claude';
  process.stdout.write(parts.length ? `${model} · ${parts.join(' · ')}` : model);
});
