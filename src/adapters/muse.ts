// Nhân viên = 1 phiên Meta Muse Code CLI (`muse exec --json`), chạy non-interactively.
// Cần đã cài Muse CLI (`irm https://dev.meta.ai/install.ps1 | iex`) và đăng nhập (`muse login`).
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentAdapter } from '../types.ts';
import { officeBrief, applyTextDelegations, clip } from './common.ts';
import { estimate } from '../pricing.ts';
import { attachmentNote, isImage } from '../attachments.ts';
import { parseCodexModelSpec } from './codex.ts';
import { buildTokenEconomyPrompt } from '../tokenSaver.ts';
import { buildExternalClaimsPromptNotice } from '../externalClaims.ts';

export function resolveMuseCommand(): string {
  const fromEnv = (process.env.MUSE_PATH || '').trim();
  if (fromEnv) return fromEnv;
  if (process.platform === 'win32') {
    const localCmd = join(process.env.LOCALAPPDATA || '', 'Programs', 'muse', 'muse.cmd');
    if (localCmd && existsSync(localCmd)) return localCmd;
  }
  return 'muse';
}

export const museAdapter: AgentAdapter = {
  async run(agent, prompt, ctx) {
    const museCmd = resolveMuseCommand();
    const spec = parseCodexModelSpec(agent.model);
    const cwd = agent.cwd || process.cwd();
    const modelLabel = [spec.model || 'muse-default', spec.reasoningEffort].filter(Boolean).join(' @ ');

    const projectBlock = ctx.project
      ? `\nProject: ${ctx.project.name} (${ctx.workspace})${ctx.project.repoUrl ? `\nRepo: ${ctx.project.repoUrl}\nNeon Handoff: When you need Antigravity (Neon) to review or assist, create/comment on a GitHub Issue or Draft PR with label "needs-neon" via gh CLI.` : ''}${ctx.project.docs ? `\nReference Notes:\n${ctx.project.docs.slice(0, 1200)}` : ''}`
      : '';
    const tokenBlock = buildTokenEconomyPrompt(ctx.workspace);
    const claimsBlock = buildExternalClaimsPromptNotice(ctx.workspace, ctx.project?.repoUrl);
    const atts = ctx.task.attachments ?? [];
    const fullPrompt = `${officeBrief(agent, ctx.office, false)}${projectBlock}${tokenBlock}${claimsBlock}\n\n---\nTask:\n${prompt}`
      + attachmentNote(atts, { canReadFiles: true, inlined: isImage });

    const tmpDir = mkdtempSync(join(tmpdir(), 'petrichor-muse-'));
    const promptPath = join(tmpDir, 'prompt.txt');
    writeFileSync(promptPath, fullPrompt, 'utf8');

    const args: string[] = [
      'exec',
      '--json',
      '--prompt-file', promptPath,
      '--workspace', cwd,
      '--trust-workspace',
      '--disable-request-user-input',
    ];

    if (spec.model) args.push('--model', spec.model);
    if (spec.reasoningEffort) args.push('--reasoning-effort', spec.reasoningEffort);
    if (agent.maxSteps && agent.maxSteps > 0) args.push('--max-model-steps', String(agent.maxSteps));
    if (agent.baseUrl) args.push('--base-url', agent.baseUrl.trim());

    if (agent.permissionMode === 'plan') {
      args.push('--approval-mode', 'never', '--disable-write', '--disable-shell');
    } else if (agent.permissionMode === 'bypassPermissions') {
      args.push('--yolo');
    } else {
      args.push('--approval-mode', 'never', '--disable-approval');
    }

    for (const att of atts) {
      if (isImage(att)) args.push('--image', att.path);
    }

    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) cleanEnv[k] = v;
    }

    try {
      const finalText = await new Promise<string>((resolve, reject) => {
        const child = spawn(museCmd, args, {
          cwd,
          env: cleanEnv,
          shell: process.platform === 'win32',
          stdio: ['ignore', 'pipe', 'pipe'],
        });

        let stdoutBuf = '';
        let stderrBuf = '';
        let resultText = '';
        let terminalStatus = '';
        let terminalReason = '';
        let sessionAnnounced = false;
        let settled = false;

        const onAbort = () => {
          try { child.kill(); } catch { /* ignore */ }
        };
        ctx.signal.addEventListener('abort', onAbort, { once: true });

        const handleLine = (line: string) => {
          const trimmed = line.trim();
          if (!trimmed || !trimmed.startsWith('{')) return;
          let evt: any;
          try { evt = JSON.parse(trimmed); } catch { return; }

          if (!sessionAnnounced && evt?.stream?.kind === 'session' && evt?.stream?.id) {
            sessionAnnounced = true;
            const sid = String(evt.stream.id);
            ctx.setSessionId(sid);
            ctx.emit('system', `Muse session ${sid.slice(0, 8)} · ${modelLabel}`);
          }

          const p = evt?.payload;
          if (!p) return;

          if (p.kind === 'task_lifecycle' && p.event?.kind === 'started' && p.event?.task_kind) {
            ctx.emit('tool', `Muse: ${p.event.task_kind}`, { tool: String(p.event.task_kind) });
          } else if (p.kind === 'run_usage' && Array.isArray(p.models)) {
            let inputTokens = 0;
            let cachedTokens = 0;
            let outputTokens = 0;
            for (const m of p.models) {
              inputTokens += Number(m?.input_tokens ?? 0);
              cachedTokens += Number(m?.cached_tokens ?? 0);
              outputTokens += Number(m?.output_tokens ?? 0) + Number(m?.reasoning_tokens ?? 0);
            }
            ctx.recordUsage(estimate({
              model: spec.model || 'muse-spark-1.3',
              input: Math.max(0, inputTokens - cachedTokens),
              output: outputTokens,
              cacheRead: cachedTokens,
              cacheWrite: 0,
            }, agent));
            ctx.emit('result', `Xong · ${inputTokens} in / ${outputTokens} out tokens`, { usage: p });
          } else if (p.kind === 'run_terminal') {
            terminalStatus = String(p.terminal ?? '');
            terminalReason = String(p.reason ?? '');
            if (typeof p.text === 'string' && p.text) {
              resultText = p.text;
              ctx.emit('message', resultText);
            }
          }
        };

        child.stdout.on('data', (chunk: Buffer) => {
          stdoutBuf += chunk.toString('utf8');
          const lines = stdoutBuf.split(/\r?\n/);
          stdoutBuf = lines.pop() ?? '';
          for (const l of lines) handleLine(l);
        });

        child.stderr.on('data', (chunk: Buffer) => {
          stderrBuf += chunk.toString('utf8');
        });

        child.on('error', (err) => {
          if (settled) return;
          settled = true;
          ctx.signal.removeEventListener('abort', onAbort);
          reject(err);
        });

        child.on('close', (code) => {
          if (settled) return;
          settled = true;
          ctx.signal.removeEventListener('abort', onAbort);
          if (stdoutBuf.trim()) handleLine(stdoutBuf);
          if (ctx.signal.aborted) {
            reject(new Error('Task aborted'));
            return;
          }
          if (code !== 0 || (terminalStatus && terminalStatus !== 'completed')) {
            const msg = terminalReason || stderrBuf.trim() || `Muse exited with code ${code}`;
            reject(new Error(clip(msg, 600)));
            return;
          }
          resolve(resultText || '(Muse completed with empty output)');
        });
      });

      applyTextDelegations(agent, finalText, ctx);
      return finalText;
    } finally {
      try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  },
};
