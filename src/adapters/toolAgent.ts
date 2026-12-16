// Universal multi-step Tool-Calling Agent Adapter.
// Works with:
//   - local-openai (LM Studio, llama.cpp llama-server, vLLM, LocalAI, OpenRouter)
//   - ollama (Ollama OpenAI-compatible endpoint)
//   - gemini (Google Gemini OpenAI-compatible API via GEMINI_API_KEY)
//   - openai-agent (OpenAI API via OPENAI_API_KEY)
//   - anthropic-agent (Anthropic Messages API via ANTHROPIC_API_KEY)
import Anthropic from '@anthropic-ai/sdk';
import OpenAI from 'openai';
import type { AdapterContext, Agent, AgentAdapter, Attachment } from '../types.ts';
import { getLocalEndpoint } from '../providers.ts';
import { executeTool, getEnabledToolsForAgent, type ToolDef } from '../tools.ts';
import { estimate, estimateCostUsd } from '../pricing.ts';
import { applyTextDelegations, officeBrief } from './common.ts';
import { attachmentNote, inlineText, textOf } from '../attachments.ts';
import { repo } from '../db.ts';
import { ensureLocalModelLoaded } from '../lmsManager.ts';
import { getApiPoolByAgentId, getOpenAiFallbackKeys, maskApiKey, rankChatModels } from '../apiPools.ts';
import {
  buildTokenEconomyPrompt,
  compactAnthropicMessages,
  compactChatMessages,
  compactResponsesInput,
  getTokenSaverConfig,
} from '../tokenSaver.ts';
import {
  classifyTaskComplexity,
  extractModelFamilyPreference,
  isSmartRoutingEnabled,
  orderModelsForTier,
} from '../modelRouter.ts';
import { buildExternalClaimsPromptNotice } from '../externalClaims.ts';

const DEFAULT_MAX_STEPS = Number(process.env.DEFAULT_MAX_STEPS ?? 12);

function checkTaskBudget(params: {
  isLocal: boolean;
  model: string;
  agent: Agent;
  totalInput: number;
  totalOutput: number;
  totalCacheRead: number;
}): { state: 'ok' | 'warn' | 'exceeded'; reason?: string } {
  if (params.isLocal) return { state: 'ok' };
  const cfg = getTokenSaverConfig();
  const totalTokens = params.totalInput + params.totalOutput + params.totalCacheRead;
  if (cfg.maxTaskTokens > 0) {
    if (totalTokens >= cfg.maxTaskTokens) {
      return { state: 'exceeded', reason: `token budget reached (${totalTokens.toLocaleString()} >= ${cfg.maxTaskTokens.toLocaleString()} tokens)` };
    }
    if (totalTokens >= Math.floor(cfg.maxTaskTokens * 0.75)) {
      return { state: 'warn', reason: `${totalTokens.toLocaleString()}/${cfg.maxTaskTokens.toLocaleString()} tokens` };
    }
  }
  if (cfg.maxTaskCostUsd > 0) {
    const cost = estimateCostUsd(params.model, params.totalInput, params.totalOutput, params.totalCacheRead, 0, params.agent);
    if (cost !== null) {
      if (cost >= cfg.maxTaskCostUsd) {
        return { state: 'exceeded', reason: `cost limit reached ($${cost.toFixed(4)} >= $${cfg.maxTaskCostUsd.toFixed(2)})` };
      }
      if (cost >= cfg.maxTaskCostUsd * 0.75) {
        return { state: 'warn', reason: `$${cost.toFixed(3)}/$${cfg.maxTaskCostUsd.toFixed(2)}` };
      }
    }
  }
  return { state: 'ok' };
}

function buildSystemPrompt(agent: Agent, ctx: AdapterContext, tools: ToolDef[]): string {
  const projectBlock = ctx.project
    ? `\nProject: "${ctx.project.name}" | Workspace: ${ctx.workspace}${ctx.project.repoUrl ? ` | Repo: ${ctx.project.repoUrl}` : ''}${ctx.project.docs ? `\nNotes:\n${ctx.project.docs.slice(0, 1000)}` : ''}`
    : `\nWorkspace: ${ctx.workspace}`;

  const toolRules = tools.length
    ? `\nTools: ${tools.map(t => t.name).join(', ')}.
Rules: Always use tools to inspect/edit files or run commands (never guess). Report exact observed paths/outputs/errors.`
    : '\nNo write/exec tools enabled. Answer directly.';

  return `${officeBrief(agent, ctx.office, tools.length > 0)}${projectBlock}${toolRules}${buildTokenEconomyPrompt(ctx.workspace)}${buildExternalClaimsPromptNotice(ctx.workspace, ctx.project?.repoUrl)}`;
}

function buildUserPrompt(prompt: string, atts: Attachment[] = []): string {
  if (!atts.length) return prompt;
  const note = attachmentNote(atts, { canReadFiles: true, inlined: inlineText });
  const inlined = atts
    .filter(inlineText)
    .map(a => `\n\n--- Attachment: ${a.name} ---\n${textOf(a)}\n--- End ${a.name} ---`)
    .join('');
  return `${prompt}${note}${inlined}`;
}

const READ_BROWSE_TOOLS = new Set(['list_files', 'search_files', 'read_file']);
const PROGRESS_TOOLS = new Set(['write_file', 'edit_file', 'run_command', 'git_commit', 'github_create_pr', 'github_comment_issue', 'github_create_issue', 'delegate_task']);

const exhaustedKeyCooldowns = new Map<string, { until: number; reason: string }>();
const cachedModelsByBaseUrl = new Map<string, { until: number; models: string[] }>();

function getPoolExhaustedCooldownMs(): number {
  const min = Number(process.env.POOL_EXHAUSTED_COOLDOWN_MIN ?? 60);
  return Math.max(1, Number.isFinite(min) ? min : 60) * 60_000;
}

export function markPoolKeyExhausted(baseURL: string, apiKey: string, reason: string): void {
  const k = `${baseURL}\0${apiKey}`;
  exhaustedKeyCooldowns.set(k, { until: Date.now() + getPoolExhaustedCooldownMs(), reason: reason.slice(0, 180) });
}

export function getPoolKeyCooldown(baseURL: string, apiKey: string): { until: number; reason: string } | null {
  const k = `${baseURL}\0${apiKey}`;
  const cd = exhaustedKeyCooldowns.get(k);
  if (!cd) return null;
  if (Date.now() >= cd.until) {
    exhaustedKeyCooldowns.delete(k);
    return null;
  }
  return cd;
}

export function clearPoolKeyCooldowns(): void {
  exhaustedKeyCooldowns.clear();
  cachedModelsByBaseUrl.clear();
}

function stableCallKey(name: string, args: Record<string, unknown>): string {
  const sortedKeys = Object.keys(args).sort();
  const norm: Record<string, unknown> = {};
  for (const k of sortedKeys) norm[k] = args[k];
  return `${name}:${JSON.stringify(norm)}`;
}

interface ExplorationGuard {
  readCalls: number;
  consecutiveReadSteps: number;
  hasProgress: boolean;
  readWarned: boolean;
  checkBeforeCall(name: string, args: Record<string, unknown>): { allow: true } | { allow: false; output: string };
  recordStepEnd(stepHadProgress: boolean, stepHadRead: boolean): { action: 'ok' | 'nudge' | 'abort'; message?: string };
}

function createExplorationGuard(isLocal: boolean): ExplorationGuard {
  const cfg = getTokenSaverConfig();
  const seenReads = new Set<string>();
  const maxReads = isLocal ? 0 : cfg.maxReadCallsPerTask;
  const maxConsec = isLocal ? 0 : cfg.maxConsecutiveReadSteps;

  return {
    readCalls: 0,
    consecutiveReadSteps: 0,
    hasProgress: false,
    readWarned: false,
    checkBeforeCall(name, args) {
      if (PROGRESS_TOOLS.has(name)) {
        this.hasProgress = true;
        return { allow: true };
      }
      if (!READ_BROWSE_TOOLS.has(name)) return { allow: true };
      const key = stableCallKey(name, args);
      if (seenReads.has(key)) {
        return {
          allow: false,
          output: `[Duplicate Read Blocked] You already ran ${name} with these exact arguments earlier in this task. Do NOT re-read — proceed directly to editing or executing.`,
        };
      }
      if (maxReads > 0 && this.readCalls >= maxReads) {
        return {
          allow: false,
          output: `[Read Budget Reached (${this.readCalls}/${maxReads})] Further file/directory browsing is blocked to save quota. Immediately write/edit the target files or return a concise status.`,
        };
      }
      seenReads.add(key);
      this.readCalls += 1;
      return { allow: true };
    },
    recordStepEnd(stepHadProgress, stepHadRead) {
      if (stepHadProgress) {
        this.hasProgress = true;
        this.consecutiveReadSteps = 0;
        return { action: 'ok' };
      }
      if (stepHadRead) {
        this.consecutiveReadSteps += 1;
        if (maxConsec > 0 && this.consecutiveReadSteps >= maxConsec + 2 && !this.hasProgress) {
          return {
            action: 'abort',
            message: `Stopped runaway file-browsing loop: ${this.consecutiveReadSteps} consecutive read-only steps (${this.readCalls} read calls) with 0 edits/commands.`,
          };
        }
        if (maxConsec > 0 && this.consecutiveReadSteps >= maxConsec) {
          return {
            action: 'nudge',
            message: `[Exploration Guard: ${this.consecutiveReadSteps} consecutive read-only steps (${this.readCalls}/${maxReads || '∞'} reads). STOP browsing files immediately and perform your edit/command or conclude now.]`,
          };
        }
      }
      if (maxReads > 0 && !this.readWarned && this.readCalls >= Math.ceil(maxReads * 0.7)) {
        this.readWarned = true;
        return {
          action: 'nudge',
          message: `[Read Budget Notice: ${this.readCalls}/${maxReads} read/browse calls used. Stop exploring unrelated files and begin editing now.]`,
        };
      }
      return { action: 'ok' };
    },
  };
}

/** Fetch and rank available chat/coding models from an OpenAI-compatible `/models` endpoint */
async function fetchRankedModels(baseURL: string, apiKey: string): Promise<string[]> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  try {
    const res = await fetch(`${baseURL.replace(/\/+$/, '')}/models`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
      signal: ctrl.signal,
    });
    if (!res.ok) throw new Error(`Provider at ${baseURL} returned HTTP ${res.status}`);
    const data: any = await res.json();
    const list: any[] = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : [];
    const ids = list.map((m: any) => String(m.id ?? m.name ?? '')).filter(Boolean);
    return rankChatModels(ids);
  } finally {
    clearTimeout(timer);
  }
}

/** Resolve candidate model list when configured as 'auto' or explicit list */
async function resolveOpenAiModels(baseURL: string, apiKeys: string[], requestedList: string[], isLocal: boolean): Promise<string[]> {
  const explicit = requestedList.filter(m => m && m.toLowerCase() !== 'auto');
  const wantsAuto = requestedList.length === 0 || requestedList.some(m => m.toLowerCase() === 'auto');
  if (!wantsAuto && explicit.length) return explicit;
  if (!isLocal) {
    const cached = cachedModelsByBaseUrl.get(baseURL);
    if (cached && Date.now() < cached.until) {
      return [...new Set([...explicit, ...cached.models])].slice(0, 6);
    }
  }
  let lastErr: unknown = null;
  for (const key of apiKeys) {
    if (!isLocal && getPoolKeyCooldown(baseURL, key)) continue;
    try {
      const discovered = await fetchRankedModels(baseURL, key);
      if (!isLocal && discovered.length) {
        cachedModelsByBaseUrl.set(baseURL, { until: Date.now() + 15 * 60_000, models: discovered });
      }
      const merged = [...new Set([...explicit, ...discovered])];
      if (merged.length) return merged.slice(0, isLocal ? 1 : 6);
    } catch (err) {
      lastErr = err;
    }
  }
  if (explicit.length) return explicit;
  if (isLocal) {
    if (lastErr) throw lastErr;
    throw new Error(`No models loaded at ${baseURL}. Load a model in LM Studio / Ollama / llama-server first.`);
  }
  return [process.env.DEFAULT_OPENAI_MODEL || 'gpt-4.1-mini'];
}

/** Fallback parser for smaller local GGUF models that emit <tool_call>{...}</tool_call> in content */
function parseXmlToolCalls(content: string): Array<{ id: string; name: string; args: Record<string, unknown> }> {
  const out: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
  const re = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/gi;
  let idx = 0;
  for (const m of content.matchAll(re)) {
    try {
      const obj = JSON.parse(m[1]);
      if (obj && typeof obj.name === 'string') {
        const args = typeof obj.arguments === 'string' ? JSON.parse(obj.arguments) : (obj.arguments ?? {});
        out.push({ id: `xml-call-${++idx}`, name: obj.name, args });
      }
    } catch {
      // ignore malformed block
    }
  }
  return out;
}

function resolveOpenAiEndpoint(agent: Agent): {
  baseURL: string;
  apiKeys: string[];
  candidateModels: string[];
  isLocal: boolean;
} {
  switch (agent.provider) {
    case 'local-openai': {
      const baseURL = (agent.baseUrl || getLocalEndpoint('local-openai')).replace(/\/+$/, '');
      const apiKey = process.env.LOCAL_LLM_API_KEY || 'local-no-key';
      const reqModel = agent.model && agent.model !== 'auto' ? agent.model : (process.env.DEFAULT_LOCAL_MODEL || 'auto');
      return { baseURL, apiKeys: [apiKey], candidateModels: [reqModel], isLocal: true };
    }
    case 'ollama': {
      const baseURL = (agent.baseUrl || getLocalEndpoint('ollama')).replace(/\/+$/, '');
      const reqModel = agent.model && agent.model !== 'auto' ? agent.model : 'auto';
      return { baseURL, apiKeys: ['ollama'], candidateModels: [reqModel], isLocal: true };
    }
    case 'gemini': {
      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey) {
        throw new Error('Provider "gemini" requires GEMINI_API_KEY in .env (Google AI Pro web subscription is separate from API access).');
      }
      const baseURL = (agent.baseUrl || 'https://generativelanguage.googleapis.com/v1beta/openai').replace(/\/+$/, '');
      const reqModel = agent.model && agent.model !== 'auto' ? agent.model : (process.env.DEFAULT_GEMINI_MODEL || 'gemini-3.8-flash');
      return { baseURL, apiKeys: [apiKey], candidateModels: [reqModel], isLocal: false };
    }
    case 'openai-agent': {
      const pool = getApiPoolByAgentId(agent.id);
      if (pool) {
        const models = agent.model && agent.model !== 'auto' && !pool.models.includes(agent.model)
          ? [agent.model, ...pool.models]
          : pool.models;
        return { baseURL: pool.baseUrl, apiKeys: pool.keys, candidateModels: models, isLocal: false };
      }
      const apiKeys = getOpenAiFallbackKeys();
      if (!apiKeys.length) {
        throw new Error('Provider "openai-agent" requires OPENAI_API_KEY (or API_POOL_1_KEY) in .env.');
      }
      const baseURL = (agent.baseUrl || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
      const reqModel = agent.model && agent.model !== 'auto' ? agent.model : (process.env.DEFAULT_OPENAI_MODEL || 'gpt-4.1-mini');
      return { baseURL, apiKeys, candidateModels: [reqModel], isLocal: false };
    }
    default:
      throw new Error(`Unsupported OpenAI-compatible provider: ${agent.provider}`);
  }
}

const responsesOnlyEndpoints = new Set<string>();

function isTransientOverloadError(err: unknown): boolean {
  const status = Number((err as any)?.status ?? (err as any)?.code ?? 0);
  if (status === 429 || status === 502 || status === 503 || status === 504 || status === 529) return true;
  const msg = String((err as any)?.message ?? err ?? '').toLowerCase();
  return /\b(429|502|503|504|529)\b/.test(msg)
    || /overloaded|temporarily unavailable|high demand|resource_exhausted|rate[\s_-]*limit|too many requests|try again|econnreset|etimedout|fetch failed/.test(msg);
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error('Task cancelled'));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Task cancelled'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function withTransientRetry<T>(
  provider: string,
  ctx: AdapterContext,
  fn: () => Promise<T>,
): Promise<T> {
  const retries = provider === 'gemini' ? Math.max(0, Number(process.env.GEMINI_RETRY_COUNT ?? 5)) : 0;
  const delaySec = Math.max(0.05, Number(process.env.GEMINI_RETRY_DELAY_SEC ?? 30));
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (ctx.signal.aborted || attempt >= retries || !isTransientOverloadError(err)) {
        throw err;
      }
      const shortErr = String((err as any)?.message ?? err ?? '').replace(/\s+/g, ' ').slice(0, 120);
      ctx.emit(
        'system',
        `⏳ ${provider} đang tạm quá tải (${shortErr}) — đợi ${delaySec}s rồi thử lại (${attempt + 1}/${retries})…`,
      );
      await sleepAbortable(delaySec * 1000, ctx.signal);
    }
  }
}

function shouldFallbackToResponses(err: unknown): boolean {
  const msg = String((err as any)?.message ?? err ?? '').toLowerCase();
  const code = String((err as any)?.code ?? (err as any)?.error?.code ?? '').toLowerCase();
  return code.includes('chat_completions_disabled')
    || /chat_completions_disabled|chat\/completions.*(disabled|not supported|unsupported)|use\s+\/?v1\/responses|responses\s+api\s+only/.test(msg);
}

function extractResponsesText(res: any): string {
  if (typeof res?.output_text === 'string' && res.output_text.trim()) return res.output_text.trim();
  const parts: string[] = [];
  for (const item of Array.isArray(res?.output) ? res.output : []) {
    if (item?.type === 'message' && Array.isArray(item.content)) {
      for (const c of item.content) {
        if (typeof c?.text === 'string' && c.text) parts.push(c.text);
      }
    }
  }
  return parts.join('\n').trim();
}

async function runWithResponsesApi(params: {
  client: OpenAI;
  agent: Agent;
  ctx: AdapterContext;
  model: string;
  isLocal: boolean;
  systemPrompt: string;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  userContent: string;
  tools: ToolDef[];
  maxSteps: number;
  maxTokens: number;
  state?: { toolsExecuted: number };
}): Promise<{ finalAnswer: string; abortedReason: string; totalInput: number; totalOutput: number; totalCacheRead: number }> {
  const { client, agent, ctx, model, isLocal, systemPrompt, history, userContent, tools, maxSteps, maxTokens } = params;
  const tsCfg = getTokenSaverConfig();

  const responseTools: any[] = tools.map(t => ({
    type: 'function',
    name: t.name,
    description: t.description,
    parameters: t.parameters as Record<string, unknown>,
    strict: false,
  }));

  const input: any[] = [
    ...history.map(m => ({ role: m.role, content: m.content })),
    { role: 'user', content: userContent },
  ];

  let totalInput = 0;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let finalAnswer = '';
  let abortedReason = '';
  let budgetWarned = false;
  const explore = createExplorationGuard(isLocal);

  for (let step = 1; step <= maxSteps; step++) {
    if (ctx.signal.aborted) throw new Error('Task cancelled');
    if (step > 1 && tsCfg.enabled) {
      compactResponsesInput(input, tsCfg.keepRecentToolResults);
    }

    const res: any = await client.responses.create(
      {
        model,
        instructions: systemPrompt,
        input,
        ...(responseTools.length ? { tools: responseTools } : {}),
        max_output_tokens: maxTokens,
        store: false,
      } as any,
      { signal: ctx.signal },
    );

    const usage = res?.usage;
    if (usage) {
      const cached = usage.input_tokens_details?.cached_tokens ?? 0;
      totalCacheRead += cached;
      totalInput += Math.max(0, (usage.input_tokens ?? 0) - cached);
      totalOutput += usage.output_tokens ?? 0;
    }

    const outputItems: any[] = Array.isArray(res?.output) ? res.output : [];
    const fnCalls = outputItems.filter(it => it?.type === 'function_call');

    if (fnCalls.length > 0) {
      const budget = checkTaskBudget({ isLocal, model, agent, totalInput, totalOutput, totalCacheRead });
      if (budget.state === 'exceeded') {
        const notice = `[Token Budget Guard] Stopped further tool calls because ${budget.reason}. Partial workspace progress is preserved — inspect git status before continuing.`;
        ctx.emit('system', `🛑 ${notice}`);
        finalAnswer = notice;
        break;
      }

      for (const it of outputItems) {
        if (it?.type === 'function_call') {
          input.push({
            type: 'function_call',
            call_id: it.call_id,
            name: it.name,
            arguments: typeof it.arguments === 'string' ? it.arguments : JSON.stringify(it.arguments ?? {}),
          });
        }
      }

      let stepHadProgress = false;
      let stepHadRead = false;
      const capPerStep = tsCfg.maxToolCallsPerStep;
      for (let idx = 0; idx < fnCalls.length; idx++) {
        const fc = fnCalls[idx];
        if (idx >= capPerStep) {
          const skipMsg = `[Step Tool Cap (${capPerStep}/step)] Skipped extra parallel call ${fc.name} to save quota. Batch <=${capPerStep} targeted calls per step.`;
          ctx.emit('system', skipMsg);
          input.push({ type: 'function_call_output', call_id: fc.call_id, output: skipMsg });
          continue;
        }
        let parsed: Record<string, unknown> = {};
        try {
          parsed = typeof fc.arguments === 'string' ? JSON.parse(fc.arguments || '{}') : (fc.arguments ?? {});
        } catch {
          parsed = {};
        }
        if (PROGRESS_TOOLS.has(fc.name)) stepHadProgress = true;
        if (READ_BROWSE_TOOLS.has(fc.name)) stepHadRead = true;
        const guard = explore.checkBeforeCall(fc.name, parsed);
        if (!guard.allow) {
          ctx.emit('system', `🛑 ${guard.output}`);
          input.push({ type: 'function_call_output', call_id: fc.call_id, output: guard.output });
          continue;
        }
        const toolRes = await executeTool(agent, fc.name, parsed, ctx);
        ctx.emit(toolRes.ok ? 'tool' : 'error', `Result ${fc.name}: ${toolRes.output.slice(0, 400)}`);
        if (params.state) params.state.toolsExecuted += 1;
        input.push({
          type: 'function_call_output',
          call_id: fc.call_id,
          output: toolRes.output,
        });
      }

      const stepCheck = explore.recordStepEnd(stepHadProgress, stepHadRead);
      if (stepCheck.action === 'abort' && stepCheck.message) {
        ctx.emit('error', `🛑 ${stepCheck.message}`);
        abortedReason = stepCheck.message;
        break;
      }
      if (stepCheck.action === 'nudge' && stepCheck.message) {
        input.push({ role: 'user', content: stepCheck.message });
      }

      if (budget.state === 'warn' && !budgetWarned) {
        budgetWarned = true;
        input.push({
          role: 'user',
          content: `[Token Budget Notice: ${budget.reason} used. Stop exploring — finish your final edit/check and give a concise summary now.]`,
        });
      }
      continue;
    }

    finalAnswer = extractResponsesText(res) || '(Completed with no text output)';
    break;
  }

  return { finalAnswer, abortedReason, totalInput, totalOutput, totalCacheRead };
}

const lastWorkingPoolCombo = new Map<string, { apiKey: string; model: string }>();

function isKeyAuthOrQuotaError(err: unknown): boolean {
  const status = Number((err as any)?.status ?? (err as any)?.code ?? 0);
  if (status === 401 || status === 402 || status === 403) return true;
  const msg = String((err as any)?.message ?? err ?? '').toLowerCase();
  return /invalid[\s_-]*api[\s_-]*key|incorrect api key|unauthorized|invalid[\s_-]*token|revoked|expired|insufficient[\s_-]*quota|quota[\s_-]*exceeded|usage[\s_-]*limit|billing|credit|balance|payment required|resource_exhausted|account.*(disabled|suspended|deactivated)/.test(msg);
}

function isModelUnavailableError(err: unknown): boolean {
  const status = Number((err as any)?.status ?? (err as any)?.code ?? 0);
  if (status === 404) return true;
  const msg = String((err as any)?.message ?? err ?? '').toLowerCase();
  return /model[\s_-]*not[\s_-]*found|does not exist|unsupported model|not supported|no available channel|unknown model|invalid model/.test(msg);
}

async function runSingleOpenAiAttempt(params: {
  agent: Agent;
  ctx: AdapterContext;
  baseURL: string;
  apiKey: string;
  model: string;
  isLocal: boolean;
  systemPrompt: string;
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
  userContent: string;
  tools: ToolDef[];
  openAiTools: OpenAI.Chat.Completions.ChatCompletionTool[];
  maxSteps: number;
  maxTokens: number;
  allowRotation: boolean;
  state: { toolsExecuted: number };
}): Promise<{ finalAnswer: string; abortedReason: string; totalInput: number; totalOutput: number; totalCacheRead: number }> {
  const {
    agent, ctx, baseURL, apiKey, model, isLocal, systemPrompt, history,
    userContent, tools, openAiTools, maxSteps, maxTokens, allowRotation, state,
  } = params;
  const tsCfg = getTokenSaverConfig();

  const client = new OpenAI({
    baseURL,
    apiKey,
    // When multiple keys/models are available in the pool, fail fast instead of stalling on SDK retries
    maxRetries: agent.provider === 'gemini' || allowRotation ? 0 : 1,
    timeout: Number(process.env.LLM_STEP_TIMEOUT_MS ?? 120_000),
  });

  const preferResponses = agent.provider === 'openai-agent'
    && (
      /^(responses)$/i.test(process.env.OPENAI_WIRE_API ?? '')
      || responsesOnlyEndpoints.has(baseURL)
    );

  const keyTag = isLocal ? '' : ` · key ${maskApiKey(apiKey)}`;
  ctx.emit('system', `Connected to ${agent.provider} (${model} @ ${baseURL}${keyTag}${preferResponses ? ' · /responses' : ''})`);

  let totalInput = 0;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let finalAnswer = '';
  let abortedReason = '';
  let budgetWarned = false;
  const explore = createExplorationGuard(isLocal);

  if (preferResponses) {
    return await runWithResponsesApi({ client, agent, ctx, model, isLocal, systemPrompt, history, userContent, tools, maxSteps, maxTokens, state });
  }

  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: 'system', content: systemPrompt },
    ...history,
    { role: 'user', content: userContent },
  ];

  for (let step = 1; step <= maxSteps; step++) {
    if (ctx.signal.aborted) throw new Error('Task cancelled');
    if (step > 1 && tsCfg.enabled) {
      compactChatMessages(messages, tsCfg.keepRecentToolResults);
    }

    let completion: OpenAI.Chat.Completions.ChatCompletion;
    try {
      completion = await withTransientRetry(agent.provider, ctx, () =>
        client.chat.completions.create(
          {
            model,
            messages,
            max_tokens: maxTokens,
            ...(openAiTools.length ? { tools: openAiTools, tool_choice: 'auto' } : {}),
            temperature: 0.2,
            ...(isLocal ? { frequency_penalty: 0.2 } : {}),
          },
          { signal: ctx.signal },
        ),
      );
    } catch (err) {
      if (step === 1 && agent.provider === 'openai-agent' && shouldFallbackToResponses(err)) {
        responsesOnlyEndpoints.add(baseURL);
        ctx.emit('system', `Endpoint disables /chat/completions — automatically switching to OpenAI /responses API`);
        return await runWithResponsesApi({ client, agent, ctx, model, isLocal, systemPrompt, history, userContent, tools, maxSteps, maxTokens, state });
      }
      throw err;
    }

    const usage: any = completion.usage;
    if (usage) {
      const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
      totalCacheRead += cached;
      totalInput += Math.max(0, (usage.prompt_tokens ?? 0) - cached);
      totalOutput += usage.completion_tokens ?? 0;
    }

    const choice = completion.choices?.[0];
    if (!choice?.message) {
      throw new Error(`Provider returned empty completion at step ${step}`);
    }

    const msg = choice.message;
    const textContent = (msg.content ?? '').trim();

    // Check native OpenAI tool_calls first, then fallback XML tags
    let calls: Array<{ id: string; name: string; args: Record<string, unknown>; rawArgs: string }> = [];
    const nativeFunctionCalls = (msg.tool_calls ?? []).filter(tc => tc.type === 'function');
    if (nativeFunctionCalls.length > 0) {
      for (const tc of nativeFunctionCalls) {
        const rawArgs = tc.function.arguments || '{}';
        let parsed: Record<string, unknown> = {};
        try { parsed = JSON.parse(rawArgs); } catch { parsed = {}; }
        calls.push({ id: tc.id, name: tc.function.name, args: parsed, rawArgs });
      }
    } else if (textContent.includes('<tool_call>')) {
      const xmlCalls = parseXmlToolCalls(textContent);
      calls = xmlCalls.map(c => ({ ...c, rawArgs: JSON.stringify(c.args) }));
    }

    if (calls.length > 0) {
      const budget = checkTaskBudget({ isLocal, model, agent, totalInput, totalOutput, totalCacheRead });
      if (budget.state === 'exceeded') {
        const notice = `[Token Budget Guard] Stopped further tool calls because ${budget.reason}. Partial workspace progress is preserved — inspect git status before continuing.`;
        ctx.emit('system', `🛑 ${notice}`);
        finalAnswer = notice;
        break;
      }

      if (nativeFunctionCalls.length > 0) {
        // Preserve raw assistant message + vendor fields on tool_calls (e.g. Gemini 3.x
        // `extra_content.google.thought_signature` and reasoning fields) verbatim so
        // subsequent tool-calling turns pass provider validation.
        messages.push({
          ...(msg as unknown as Record<string, unknown>),
          role: 'assistant',
          content: msg.content ?? null,
          tool_calls: nativeFunctionCalls,
        } as unknown as OpenAI.Chat.Completions.ChatCompletionMessageParam);
      } else {
        messages.push({
          role: 'assistant',
          content: msg.content ?? null,
          tool_calls: calls.map(c => ({
            id: c.id,
            type: 'function' as const,
            function: { name: c.name, arguments: c.rawArgs },
          })),
        });
      }

      let stepHadProgress = false;
      let stepHadRead = false;
      const capPerStep = tsCfg.maxToolCallsPerStep;
      for (let idx = 0; idx < calls.length; idx++) {
        const c = calls[idx];
        if (idx >= capPerStep) {
          const skipMsg = `[Step Tool Cap (${capPerStep}/step)] Skipped extra parallel call ${c.name} to save quota. Batch <=${capPerStep} targeted calls per step.`;
          ctx.emit('system', skipMsg);
          messages.push({ role: 'tool', tool_call_id: c.id, content: skipMsg });
          continue;
        }
        if (PROGRESS_TOOLS.has(c.name)) stepHadProgress = true;
        if (READ_BROWSE_TOOLS.has(c.name)) stepHadRead = true;
        const guard = explore.checkBeforeCall(c.name, c.args);
        if (!guard.allow) {
          ctx.emit('system', `🛑 ${guard.output}`);
          messages.push({ role: 'tool', tool_call_id: c.id, content: guard.output });
          continue;
        }
        const toolRes = await executeTool(agent, c.name, c.args, ctx);
        state.toolsExecuted += 1;
        ctx.emit(toolRes.ok ? 'tool' : 'error', `Result ${c.name}: ${toolRes.output.slice(0, 400)}`);
        messages.push({
          role: 'tool',
          tool_call_id: c.id,
          content: toolRes.output,
        });
      }

      const stepCheck = explore.recordStepEnd(stepHadProgress, stepHadRead);
      if (stepCheck.action === 'abort' && stepCheck.message) {
        ctx.emit('error', `🛑 ${stepCheck.message}`);
        abortedReason = stepCheck.message;
        break;
      }
      if (stepCheck.action === 'nudge' && stepCheck.message) {
        messages.push({ role: 'user', content: stepCheck.message });
      }

      if (budget.state === 'warn' && !budgetWarned) {
        budgetWarned = true;
        messages.push({
          role: 'user',
          content: `[Token Budget Notice: ${budget.reason} used. Stop exploring — finish your final edit/check and give a concise summary now.]`,
        });
      }
      continue;
    }

    finalAnswer = textContent || '(Completed with no text output)';
    break;
  }

  return { finalAnswer, abortedReason, totalInput, totalOutput, totalCacheRead };
}

export const openAiToolAgentAdapter: AgentAdapter = {
  async run(agent, prompt, ctx) {
    const cfg = resolveOpenAiEndpoint(agent);
    const tsCfg = getTokenSaverConfig();
    if (agent.provider === 'local-openai') {
      await ensureLocalModelLoaded(cfg.baseURL, agent.model, (m) => ctx.emit('system', m));
    }

    // Fast-fail BEFORE making any API or /models calls if every key in this pool is already in exhausted cooldown
    const activeApiKeys = cfg.isLocal
      ? cfg.apiKeys
      : cfg.apiKeys.filter(k => !getPoolKeyCooldown(cfg.baseURL, k));
    if (!cfg.isLocal && activeApiKeys.length === 0) {
      const sampleCd = getPoolKeyCooldown(cfg.baseURL, cfg.apiKeys[0]);
      const waitMin = sampleCd ? Math.max(1, Math.round((sampleCd.until - Date.now()) / 60_000)) : 60;
      throw new Error(`Insufficient quota / balance: all ${cfg.apiKeys.length} key(s) in ${agent.id} are in exhausted cooldown (~${waitMin}m remaining${sampleCd ? `: ${sampleCd.reason}` : ''})`);
    }

    const rawCandidateModels = await resolveOpenAiModels(cfg.baseURL, activeApiKeys, cfg.candidateModels, cfg.isLocal);
    const taskTier = (!cfg.isLocal && isSmartRoutingEnabled() && rawCandidateModels.length > 1)
      ? classifyTaskComplexity(ctx.task.title ?? '', prompt)
      : null;
    const preferredFamily = (!cfg.isLocal && isSmartRoutingEnabled() && rawCandidateModels.length > 1)
      ? extractModelFamilyPreference(ctx.task.title ?? '', prompt)
      : null;
    const candidateModels = taskTier
      ? orderModelsForTier(rawCandidateModels, taskTier.tier, preferredFamily)
      : rawCandidateModels;
    if (taskTier && candidateModels[0] !== rawCandidateModels[0]) {
      ctx.emit('system', `🎯 [Smart Model Tier] ${taskTier.tier}${preferredFamily ? ` (${preferredFamily})` : ''} -> prioritizing ${candidateModels[0]} over ${rawCandidateModels[0]} (${taskTier.reason})`);
    }
    const tools = getEnabledToolsForAgent(agent);
    const defaultSteps = cfg.isLocal ? DEFAULT_MAX_STEPS : tsCfg.apiPoolMaxSteps;
    const maxSteps = Math.max(1, Math.min(40, agent.maxSteps ?? defaultSteps));

    const openAiTools: OpenAI.Chat.Completions.ChatCompletionTool[] = tools.map(t => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters as Record<string, unknown>,
      },
    }));

    // Start fresh per task by default (prevents dragging 6,000+ chars from unrelated previous tasks)
    const history = (cfg.isLocal || !tsCfg.crossTaskHistory)
      ? []
      : repo.chatHistory(agent.id, 4).map(m => ({
          role: m.role as 'user' | 'assistant',
          content: m.content.length > 1500 ? m.content.slice(0, 1500) + '…' : m.content,
        }));

    const systemPrompt = buildSystemPrompt(agent, ctx, tools);
    const userContent = buildUserPrompt(prompt, ctx.task.attachments);
    const maxTokens = cfg.isLocal ? tsCfg.localMaxOutputTokens : tsCfg.cloudMaxOutputTokens;

    // Build deduplicated (apiKey, model) rotation queue, prioritizing last known working combo for this pool & tier
    const comboCacheKey = `${agent.id}|${cfg.baseURL}|${taskTier?.tier ?? 'default'}|${preferredFamily ?? 'any'}`;
    const cached = lastWorkingPoolCombo.get(comboCacheKey);
    const attempts: Array<{ apiKey: string; model: string }> = [];
    const seen = new Set<string>();
    const enqueue = (apiKey: string, model: string) => {
      const k = `${apiKey}\0${model}`;
      if (!seen.has(k)) {
        seen.add(k);
        attempts.push({ apiKey, model });
      }
    };
    if (cached && activeApiKeys.includes(cached.apiKey) && candidateModels.includes(cached.model)) {
      enqueue(cached.apiKey, cached.model);
    }
    for (const apiKey of activeApiKeys) {
      for (const model of candidateModels) {
        enqueue(apiKey, model);
      }
    }

    const maxAttempts = Math.min(attempts.length, 12);
    const allowRotation = attempts.length > 1;
    const deadKeys = new Set<string>();
    const deadModels = new Set<string>();

    let usedModel = attempts[0].model;
    let totalInput = 0;
    let totalOutput = 0;
    let totalCacheRead = 0;
    let finalAnswer = '';
    let abortedReason = '';
    let lastError: unknown = null;
    let succeeded = false;
    let executedAttempts = 0;

    for (let i = 0; i < attempts.length && executedAttempts < maxAttempts; i++) {
      const { apiKey, model } = attempts[i];
      if (deadKeys.has(apiKey) || deadModels.has(model)) continue;
      if (ctx.signal.aborted) throw new Error('Task cancelled');

      executedAttempts += 1;
      const state = { toolsExecuted: 0 };
      try {
        const res = await runSingleOpenAiAttempt({
          agent,
          ctx,
          baseURL: cfg.baseURL,
          apiKey,
          model,
          isLocal: cfg.isLocal,
          systemPrompt,
          history,
          userContent,
          tools,
          openAiTools,
          maxSteps,
          maxTokens,
          allowRotation,
          state,
        });
        usedModel = model;
        finalAnswer = res.finalAnswer;
        abortedReason = res.abortedReason;
        totalInput = res.totalInput;
        totalOutput = res.totalOutput;
        totalCacheRead = res.totalCacheRead;
        if (allowRotation) {
          lastWorkingPoolCombo.set(comboCacheKey, { apiKey, model });
        }
        succeeded = true;
        break;
      } catch (err) {
        lastError = err;
        const shortErr = String((err as any)?.message ?? err ?? '').replace(/\s+/g, ' ').slice(0, 140);
        if (cached && cached.apiKey === apiKey && cached.model === model) {
          lastWorkingPoolCombo.delete(comboCacheKey);
        }
        // Always mark depleted/unauthorized keys in persistent cooldown — even if the error occurred mid-task!
        if (!cfg.isLocal && isKeyAuthOrQuotaError(err)) {
          deadKeys.add(apiKey);
          markPoolKeyExhausted(cfg.baseURL, apiKey, shortErr);
          ctx.emit('system', `⏸️ Marked key ${maskApiKey(apiKey)} exhausted in cooldown (${shortErr})`);
        } else if (isModelUnavailableError(err)) {
          deadModels.add(model);
        }
        if (ctx.signal.aborted || state.toolsExecuted > 0 || !allowRotation) {
          throw err;
        }

        const hasNext = attempts.slice(i + 1).some(a => !deadKeys.has(a.apiKey) && !deadModels.has(a.model));
        if (!hasNext || executedAttempts >= maxAttempts) {
          throw err;
        }
        ctx.emit(
          'system',
          `🔄 Pool rotation: ${model} (${maskApiKey(apiKey)}) failed [${shortErr}] — trying next key/model in pool…`,
        );
      }
    }

    if (!succeeded) {
      throw lastError ?? new Error(`All configured keys/models failed for ${agent.id}`);
    }

    const usageRec = cfg.isLocal
      ? { model: usedModel, input: totalInput, output: totalOutput, cacheRead: totalCacheRead, cacheWrite: 0, costUsd: 0, costSource: 'reported' as const }
      : estimate({ model: usedModel, input: totalInput, output: totalOutput, cacheRead: totalCacheRead, cacheWrite: 0 }, agent);
    ctx.recordUsage(usageRec);

    if (abortedReason) {
      throw new Error(abortedReason);
    }

    if (!finalAnswer) {
      throw new Error(`Reached maximum step limit (${maxSteps}) without completing task — stopped to prevent runaway browsing/quota burn.`);
    }

    repo.addChat(agent.id, 'user', prompt);
    repo.addChat(agent.id, 'assistant', finalAnswer);

    const costTag = usageRec.costUsd != null && usageRec.costUsd > 0 ? ` · ~$${usageRec.costUsd.toFixed(4)}` : '';
    const cacheTag = totalCacheRead > 0 ? ` (+${totalCacheRead} cached)` : '';
    ctx.emit('message', finalAnswer);
    ctx.emit('result', `Completed · ${totalInput} in${cacheTag} / ${totalOutput} out tokens${costTag} · ${usedModel}`, {
      model: usedModel,
      tokens: { input: totalInput, output: totalOutput, cacheRead: totalCacheRead },
      costUsd: usageRec.costUsd,
    });
    applyTextDelegations(agent, finalAnswer, ctx);
    return finalAnswer;
  },
};

export const anthropicToolAgentAdapter: AgentAdapter = {
  async run(agent, prompt, ctx) {
    if (!process.env.ANTHROPIC_API_KEY) {
      throw new Error('Provider "anthropic-agent" requires ANTHROPIC_API_KEY in .env (Claude Pro web subscription is separate from API access).');
    }
    const tsCfg = getTokenSaverConfig();
    const baseURL = (agent.baseUrl || process.env.ANTHROPIC_BASE_URL || '').replace(/\/+$/, '') || undefined;
    const client = new Anthropic(baseURL ? { baseURL } : {});
    const model = (agent.model && agent.model !== 'auto' ? agent.model : null) || process.env.DEFAULT_ANTHROPIC_MODEL || 'claude-sonnet-4-5';
    const tools = getEnabledToolsForAgent(agent);
    const maxSteps = Math.max(1, Math.min(40, agent.maxSteps ?? tsCfg.apiPoolMaxSteps));

    const anthropicTools: Anthropic.Messages.Tool[] = tools.map(t => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters as Anthropic.Messages.Tool.InputSchema,
    }));

    const history = tsCfg.crossTaskHistory
      ? repo.chatHistory(agent.id, 4).map(m => ({
          role: m.role as 'user' | 'assistant',
          content: m.content.length > 1500 ? m.content.slice(0, 1500) + '…' : m.content,
        }))
      : [];

    const messages: Anthropic.Messages.MessageParam[] = [
      ...history,
      { role: 'user', content: buildUserPrompt(prompt, ctx.task.attachments) },
    ];

    let totalInput = 0;
    let totalOutput = 0;
    let totalCacheRead = 0;
    let finalAnswer = '';
    let budgetWarned = false;

    for (let step = 1; step <= maxSteps; step++) {
      if (ctx.signal.aborted) throw new Error('Task cancelled');
      if (step > 1 && tsCfg.enabled) {
        compactAnthropicMessages(messages, tsCfg.keepRecentToolResults);
      }

      const res = await client.messages.create(
        {
          model,
          max_tokens: tsCfg.cloudMaxOutputTokens,
          system: buildSystemPrompt(agent, ctx, tools),
          messages,
          ...(anthropicTools.length ? { tools: anthropicTools } : {}),
        },
        { signal: ctx.signal },
      );

      const au: any = res.usage ?? {};
      totalInput += au.input_tokens ?? 0;
      totalOutput += au.output_tokens ?? 0;
      totalCacheRead += au.cache_read_input_tokens ?? 0;

      const toolUses = res.content.filter((b): b is Anthropic.Messages.ToolUseBlock => b.type === 'tool_use');
      const textBlocks = res.content.filter((b): b is Anthropic.Messages.TextBlock => b.type === 'text').map(b => b.text).join('\n').trim();

      if (toolUses.length > 0) {
        const budget = checkTaskBudget({ isLocal: false, model, agent, totalInput, totalOutput, totalCacheRead });
        if (budget.state === 'exceeded') {
          const notice = `[Token Budget Guard] Stopped further tool calls because ${budget.reason}. Partial workspace progress is preserved — inspect git status before continuing.`;
          ctx.emit('system', `🛑 ${notice}`);
          finalAnswer = notice;
          break;
        }

        messages.push({ role: 'assistant', content: res.content });
        const resultBlocks: Anthropic.Messages.ToolResultBlockParam[] = [];
        for (const tu of toolUses) {
          const toolRes = await executeTool(agent, tu.name, (tu.input as Record<string, unknown>) ?? {}, ctx);
          ctx.emit(toolRes.ok ? 'tool' : 'error', `Result ${tu.name}: ${toolRes.output.slice(0, 400)}`);
          resultBlocks.push({
            type: 'tool_result',
            tool_use_id: tu.id,
            content: toolRes.output,
            is_error: !toolRes.ok,
          });
        }
        if (budget.state === 'warn' && !budgetWarned) {
          budgetWarned = true;
          resultBlocks.push({
            type: 'text',
            text: `[Token Budget Notice: ${budget.reason} used. Stop exploring — finish your final edit/check and give a concise summary now.]`,
          } as any);
        }
        messages.push({ role: 'user', content: resultBlocks });
        continue;
      }

      finalAnswer = textBlocks || '(Completed with no text output)';
      break;
    }

    const usageRec = estimate({ model, input: totalInput, output: totalOutput, cacheRead: totalCacheRead, cacheWrite: 0 }, agent);
    ctx.recordUsage(usageRec);
    if (!finalAnswer) {
      throw new Error(`Reached maximum step limit (${maxSteps}) without completing task — stopped to prevent runaway browsing/quota burn.`);
    }
    repo.addChat(agent.id, 'user', prompt);
    repo.addChat(agent.id, 'assistant', finalAnswer);
    const costTag = usageRec.costUsd != null && usageRec.costUsd > 0 ? ` · ~$${usageRec.costUsd.toFixed(4)}` : '';
    ctx.emit('message', finalAnswer);
    ctx.emit('result', `Completed · ${totalInput} in / ${totalOutput} out tokens${costTag} · ${model}`);
    applyTextDelegations(agent, finalAnswer, ctx);
    return finalAnswer;
  },
};
