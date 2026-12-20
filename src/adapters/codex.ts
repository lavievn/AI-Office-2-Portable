// Nhân viên = 1 thread OpenAI Codex CLI, điều khiển qua @openai/codex-sdk.
// Cần đã cài `npm i -g @openai/codex` và `codex login` (hoặc đặt CODEX_API_KEY).
// Thread lưu ở ~/.codex/sessions, mở lại bằng `codex resume <threadId>`.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { Codex, type ThreadOptions, type Input, type ModelReasoningEffort } from '@openai/codex-sdk';
import type { AgentAdapter } from '../types.ts';
import { officeBrief, applyTextDelegations, clip } from './common.ts';
import { estimate } from '../pricing.ts';
import { attachmentNote, isImage } from '../attachments.ts';
import { getApiPoolByAgentId } from '../apiPools.ts';
import { buildTokenEconomyPrompt, getTokenSaverConfig } from '../tokenSaver.ts';
import { buildExternalClaimsPromptNotice } from '../externalClaims.ts';

const VALID_EFFORTS = new Set<ModelReasoningEffort>([
  'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent',
]);

/**
 * Parse agent.model strings like:
 *   - "gpt-6-luna@max"       -> { model: "gpt-6-luna", reasoningEffort: "max" }
 *   - "gpt-6.1-sol@medium"   -> { model: "gpt-6.1-sol", reasoningEffort: "medium" }
 *   - "@medium"              -> { model: undefined (CLI default), reasoningEffort: "medium" }
 *   - "gpt-6-luna"           -> { model: "gpt-6-luna", reasoningEffort: undefined }
 *   - "auto" / "" / null     -> { model: undefined, reasoningEffort: undefined }
 */
export function parseCodexModelSpec(raw?: string | null): {
  model?: string;
  reasoningEffort?: ModelReasoningEffort;
} {
  const s = (raw ?? '').trim();
  if (!s || s.toLowerCase() === 'auto') return {};
  const at = s.lastIndexOf('@');
  if (at >= 0) {
    const modelPart = s.slice(0, at).trim();
    const effortPart = s.slice(at + 1).trim().toLowerCase() as ModelReasoningEffort;
    if (VALID_EFFORTS.has(effortPart)) {
      return {
        model: modelPart && modelPart.toLowerCase() !== 'auto' ? modelPart : undefined,
        reasoningEffort: effortPart,
      };
    }
  }
  return { model: s };
}

const codexClients = new Map<string, Codex>();

function resolveAgentCodexHome(agentId?: string): string | undefined {
  if (!agentId) return undefined;
  const customRoot = (process.env.CODEX_HOMES_DIR || join(homedir(), '.petrichor', 'codex-homes')).trim();
  const candidates = [
    customRoot ? join(customRoot, agentId) : '',
    join(homedir(), `.codex-${agentId}`),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return undefined;
}

function getCodexClient(customBaseUrl?: string | null, agentId?: string): Codex {
  const pool = agentId ? getApiPoolByAgentId(agentId) : null;
  const normalizedUrl = (pool?.baseUrl || customBaseUrl || '').trim().replace(/\/+$/, '');
  const agentCodexHome = !normalizedUrl ? resolveAgentCodexHome(agentId) : undefined;
  const key = pool
    ? `pool:${pool.agentId}:${normalizedUrl}`
    : (normalizedUrl || (agentCodexHome ? `oauth:${agentId}:${agentCodexHome}` : '__default__'));
  let client = codexClients.get(key);
  if (client) return client;

  const codexPathOverride = (process.env.CODEX_PATH || '').trim() || undefined;
  // On Windows, external Node processes launching Codex CLI in sandbox mode can fail with
  // "registered Core launch requires an installed app" when ~/.codex/config.toml uses the
  // Store-app elevated/registered-Core backend. Default to `unelevated` on Windows unless overridden.
  const winSandbox = (process.env.CODEX_WINDOWS_SANDBOX || 'unelevated').trim();
  const winConfig = process.platform === 'win32' && winSandbox && winSandbox.toLowerCase() !== 'inherit'
    ? { windows: { sandbox: winSandbox } }
    : undefined;

  if (normalizedUrl) {
    const apiKey = pool?.keys[0] || process.env.OPENAI_API_KEY || process.env.CODEX_API_KEY;
    if (!apiKey) {
      throw new Error('Codex agent with custom Base URL requires OPENAI_API_KEY (or API_POOL_N_KEY / CODEX_API_KEY) in .env');
    }
    // Use an explicit HTTPS/SSE custom model_provider with supports_websockets=false and
    // disable_response_storage=true so 3rd-party Codex relays (e.g. xingchiapi) receive
    // store=false over HTTP SSE without touching the user's global ~/.codex/config.toml.
    client = new Codex({
      apiKey,
      codexPathOverride,
      config: {
        ...(winConfig ?? {}),
        disable_response_storage: true,
        model_provider: 'custom_https',
        model_providers: {
          custom_https: {
            name: 'Custom HTTPS Responses Relay',
            base_url: normalizedUrl,
            model_catalog_url: `${normalizedUrl}/models`,
            wire_api: 'responses',
            supports_websockets: false,
            env_key: 'CODEX_API_KEY',
          },
        },
      },
    });
  } else {
    // Keep default Codex CLI on its own OAuth/CODEX_API_KEY even when OPENAI_API_KEY / OPENAI_BASE_URL
    // are set in .env for custom gateway agents.
    const cleanEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined) continue;
      if (!process.env.CODEX_API_KEY && (k === 'OPENAI_API_KEY' || k === 'OPENAI_BASE_URL')) continue;
      cleanEnv[k] = v;
    }
    if (agentCodexHome) {
      cleanEnv.CODEX_HOME = agentCodexHome;
    }
    const codexTemp = process.env.PETRICHOR_CODEX_TEMP;
    if (process.platform === 'win32' && codexTemp && existsSync(codexTemp)) {
      cleanEnv.TEMP = codexTemp;
      cleanEnv.TMP = codexTemp;
    }
    client = new Codex({
      env: cleanEnv,
      codexPathOverride,
      ...(winConfig ? { config: winConfig } : {}),
    });
  }
  codexClients.set(key, client);
  return client;
}

/** Map quyền kiểu Claude sang sandbox của Codex */
function sandboxFor(mode?: string | null): ThreadOptions['sandboxMode'] {
  if (mode === 'plan') return 'read-only';
  if (mode === 'bypassPermissions') return 'danger-full-access';
  const envSandbox = (process.env.CODEX_SANDBOX_MODE || '').trim();
  if (envSandbox === 'danger-full-access' || envSandbox === 'workspace-write') {
    return envSandbox;
  }
  return 'workspace-write';
}

export const codexAdapter: AgentAdapter = {
  async run(agent, prompt, ctx) {
    const codex = getCodexClient(agent.baseUrl, agent.id);
    const spec = parseCodexModelSpec(agent.model);
    const opts: ThreadOptions = {
      workingDirectory: agent.cwd || process.cwd(),
      skipGitRepoCheck: true,
      model: spec.model,
      modelReasoningEffort: spec.reasoningEffort,
      sandboxMode: sandboxFor(agent.permissionMode),
      approvalPolicy: 'never', // chạy headless: không có ai bấm duyệt trong terminal
    };
    const tsCfg = getTokenSaverConfig();
    // Fresh thread per independent task prevents carrying 100k+ stale tokens from previous tasks.
    // Only resume an existing thread when recovering an interrupted task (`resumes > 0`) or when opted out.
    const shouldResume = Boolean(agent.sessionId) && (!tsCfg.codexFreshThreadPerTask || (ctx.task.resumes ?? 0) > 0);
    const isNew = !shouldResume;
    const thread = isNew ? codex.startThread(opts) : codex.resumeThread(agent.sessionId!, opts);
    const modelLabel = [spec.model || 'codex-default', spec.reasoningEffort].filter(Boolean).join(' @ ');

    const projectBlock = ctx.project
      ? `\nProject: ${ctx.project.name} (${ctx.workspace})${ctx.project.repoUrl ? `\nRepo: ${ctx.project.repoUrl}\nNeon Handoff: When you need Antigravity (Neon) to review or assist, create/comment on a GitHub Issue or Draft PR with label "needs-neon" via gh CLI.` : ''}${ctx.project.docs ? `\nReference Notes:\n${ctx.project.docs.slice(0, 1200)}` : ''}`
      : '';
    const tokenBlock = buildTokenEconomyPrompt(ctx.workspace);
    const claimsBlock = buildExternalClaimsPromptNotice(ctx.workspace, ctx.project?.repoUrl);
    // Codex SDK chưa có system prompt riêng → gửi bối cảnh văn phòng ở lượt đầu
    const atts = ctx.task.attachments ?? [];
    const text = (isNew ? `${officeBrief(agent, ctx.office, false)}${projectBlock}${tokenBlock}${claimsBlock}\n\n---\nTask:\n${prompt}` : prompt)
      + attachmentNote(atts, { canReadFiles: true, inlined: isImage });
    // Ảnh gửi dạng local_image để Codex nhìn được; tệp khác Codex tự đọc theo đường dẫn
    const input: Input = atts.length
      ? [{ type: 'text', text }, ...atts.filter(isImage).map(a => ({ type: 'local_image' as const, path: a.path }))]
      : text;
    const { events } = await thread.runStreamed(input, { signal: ctx.signal });

    let finalText = '';
    for await (const e of events) {
      switch (e.type) {
        case 'thread.started':
          ctx.setSessionId(e.thread_id);
          ctx.emit('system', `Thread ${e.thread_id.slice(0, 8)} · ${modelLabel}${isNew ? ' (fresh)' : ' (resumed)'}`);
          break;
        case 'item.completed': {
          const it: any = e.item;
          if (it.type === 'agent_message') { finalText = it.text; ctx.emit('message', it.text); }
          else if (it.type === 'command_execution') ctx.emit('tool', `$ ${clip(it.command, 200)} → exit ${it.exit_code ?? '?'}`, { tool: 'shell' });
          else if (it.type === 'file_change') ctx.emit('tool', `Sửa file: ${it.changes?.map((c: any) => c.path).join(', ')}`, { tool: 'edit' });
          else if (it.type === 'mcp_tool_call') ctx.emit('tool', `${it.server}.${it.tool}`, { tool: it.tool });
          else if (it.type === 'web_search') ctx.emit('tool', `Tìm web: ${it.query}`, { tool: 'web_search' });
          else if (it.type === 'error') ctx.emit('error', it.message);
          break;
        }
        case 'turn.completed':
          if (e.usage) {
            const u: any = e.usage;
            ctx.recordUsage(estimate({
              model: agent.model || 'codex-mac-dinh',
              input: Math.max(0, (u.input_tokens ?? 0) - (u.cached_input_tokens ?? 0)),
              output: u.output_tokens ?? 0,
              cacheRead: u.cached_input_tokens ?? 0,
              cacheWrite: u.cache_write_input_tokens ?? 0,
            }, agent));
          }
          ctx.emit('result', `Xong · ${e.usage?.input_tokens ?? 0} in / ${e.usage?.output_tokens ?? 0} out tokens`, { usage: e.usage });
          break;
        case 'turn.failed':
          throw new Error(e.error?.message ?? 'Codex turn failed');
        case 'error': {
          const em = String(e.message ?? '');
          // Codex CLI emits `error` events for transient retry notices ("Reconnecting... 1/5 (...)").
          // Do NOT throw on those — let Codex finish its built-in retry loop; only throw on fatal errors or turn.failed.
          if (/^reconnecting\b/i.test(em)) {
            ctx.emit('system', em);
            break;
          }
          throw new Error(em || 'Codex stream error');
        }
      }
    }
    if (thread.id) ctx.setSessionId(thread.id);
    applyTextDelegations(agent, finalText, ctx);
    return finalText;
  },
};
