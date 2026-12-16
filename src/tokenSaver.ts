// Token Economy, Sliding-Window Context Compaction, and Per-Task Budget Guard for AI Office 2.0.
// Prevents quadratic O(N^2) token blowups in multi-step tool-calling loops and enforces
// Karpathy Surgical Changes + Selective Reading discipline across all cloud & Codex agents.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type OpenAI from 'openai';
import type Anthropic from '@anthropic-ai/sdk';

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return /^(1|true|yes|on)$/i.test(raw.trim());
}

function envNum(name: string, fallback: number, min = 0): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.max(min, n) : fallback;
}

export function getTokenSaverConfig() {
  const enabled = envBool('TOKEN_SAVER_MODE', true);
  return {
    enabled,
    /** Max lines read by default in read_file when start_line/end_line are omitted */
    readMaxLines: enabled ? envNum('TOOL_READ_MAX_LINES', 120, 20) : 300,
    /** Hard char cap on individual tool outputs (head+tail clipped) */
    toolOutputMaxChars: enabled ? envNum('TOOL_OUTPUT_MAX_CHARS', 4000, 800) : 8000,
    /** Number of most recent tool results kept verbatim; older tool outputs are compacted to 1-line stubs */
    keepRecentToolResults: enabled ? envNum('TOOL_KEEP_RECENT_TURNS', 3, 1) : 99,
    /** Hard per-task total token budget (input + output) for paid cloud APIs (0 = unlimited) */
    maxTaskTokens: enabled ? envNum('MAX_TASK_TOKENS', 180_000, 0) : 0,
    /** Hard per-task estimated USD cost cap when pricing.json defines model prices (0 = disabled) */
    maxTaskCostUsd: enabled ? envNum('MAX_TASK_COST_USD', 0.75, 0) : 0,
    /** Default max tool steps for paid API pool agents */
    apiPoolMaxSteps: enabled ? envNum('API_POOL_MAX_STEPS', 16, 4) : 25,
    /** Hard cap on parallel tool calls executed within a single LLM turn (stops 10+ read_file bursts) */
    maxToolCallsPerStep: enabled ? envNum('MAX_TOOL_CALLS_PER_STEP', 4, 1) : 12,
    /** Hard cap on total read/browse tool calls (list_files/search_files/read_file) per task for paid cloud agents */
    maxReadCallsPerTask: enabled ? envNum('MAX_READ_CALLS_PER_TASK', 10, 2) : 0,
    /** Max consecutive read-only steps with zero edits/commands before forcing a stop */
    maxConsecutiveReadSteps: enabled ? envNum('MAX_CONSECUTIVE_READ_STEPS', 5, 2) : 0,
    /** Default max output tokens per LLM turn (cloud) */
    cloudMaxOutputTokens: enabled ? envNum('MAX_OUTPUT_TOKENS', 4096, 256) : envNum('MAX_OUTPUT_TOKENS', 8192, 256),
    /** Default max output tokens per LLM turn (local GGUF) */
    localMaxOutputTokens: envNum('LOCAL_MAX_OUTPUT_TOKENS', 768, 128),
    /** Pull previous unrelated task chats into new tasks? OFF by default to save tokens. */
    crossTaskHistory: envBool('AGENT_CROSS_TASK_HISTORY', !enabled),
    /** Start a fresh Codex CLI thread per new independent task (only resume on restart recovery)? ON by default. */
    codexFreshThreadPerTask: envBool('CODEX_FRESH_THREAD_PER_TASK', enabled),
  };
}

/**
 * Smart head+tail clipping: preserves the beginning (file headers / command start) AND
 * the end (compiler errors / failing test assertions / summary) so agents never have to
 * re-run commands just to see the bottom of the output.
 */
export function headTailClip(text: string, maxChars: number): string {
  if (!text || text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  const headLen = Math.floor(maxChars * 0.35);
  const tailLen = Math.max(200, maxChars - headLen - 90);
  return `${text.slice(0, headLen)}\n... [truncated ${omitted} chars to save tokens; use narrow line range or grep if needed] ...\n${text.slice(text.length - tailLen)}`;
}

/** Summarize an older tool result (>320 chars) into a crisp single-line stub to eliminate quadratic context growth. */
function summarizeOldToolOutput(content: string): string {
  if (!content || content.length <= 320) return content;
  if (content.startsWith('[Compacted earlier tool output')) return content;
  const firstLine = content.split(/\r?\n/).find(l => l.trim().length > 0)?.trim().slice(0, 140) || '';
  const lineCount = content.split(/\r?\n/).length;
  return `[Compacted earlier tool output (${lineCount} lines, ${content.length} chars): "${firstLine}" — re-read narrow line range only if strictly needed]`;
}

/**
 * Sliding-window compactor for OpenAI `/chat/completions` message arrays.
 * ONLY shrinks `role: 'tool'` string contents older than the last `keepRecent` tool messages.
 * Preserves all assistant messages, `tool_calls`, and vendor fields (e.g. Gemini `thought_signature`) verbatim!
 */
export function compactChatMessages(
  messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[],
  keepRecent: number,
): number {
  const toolIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === 'tool') toolIndices.push(i);
  }
  const cutoff = toolIndices.length - keepRecent;
  if (cutoff <= 0) return 0;

  let charsSaved = 0;
  for (let k = 0; k < cutoff; k++) {
    const idx = toolIndices[k];
    const msg = messages[idx] as { role: 'tool'; tool_call_id: string; content: string | unknown };
    if (typeof msg.content === 'string' && msg.content.length > 320 && !msg.content.startsWith('[Compacted earlier tool output')) {
      const compacted = summarizeOldToolOutput(msg.content);
      charsSaved += Math.max(0, msg.content.length - compacted.length);
      msg.content = compacted;
    }
  }
  return charsSaved;
}

/** Sliding-window compactor for OpenAI `/responses` input arrays (`function_call_output` items). */
export function compactResponsesInput(input: any[], keepRecent: number): number {
  const outIndices: number[] = [];
  for (let i = 0; i < input.length; i++) {
    if (input[i]?.type === 'function_call_output') outIndices.push(i);
  }
  const cutoff = outIndices.length - keepRecent;
  if (cutoff <= 0) return 0;

  let charsSaved = 0;
  for (let k = 0; k < cutoff; k++) {
    const item = input[outIndices[k]];
    if (typeof item?.output === 'string' && item.output.length > 320 && !item.output.startsWith('[Compacted earlier tool output')) {
      const compacted = summarizeOldToolOutput(item.output);
      charsSaved += Math.max(0, item.output.length - compacted.length);
      item.output = compacted;
    }
  }
  return charsSaved;
}

/** Sliding-window compactor for Anthropic Messages API (`tool_result` blocks). */
export function compactAnthropicMessages(messages: Anthropic.Messages.MessageParam[], keepRecent: number): number {
  const resultRefs: Array<{ block: any }> = [];
  for (const m of messages) {
    if (m.role === 'user' && Array.isArray(m.content)) {
      for (const b of m.content as any[]) {
        if (b?.type === 'tool_result' && typeof b.content === 'string') {
          resultRefs.push({ block: b });
        }
      }
    }
  }
  const cutoff = resultRefs.length - keepRecent;
  if (cutoff <= 0) return 0;

  let charsSaved = 0;
  for (let k = 0; k < cutoff; k++) {
    const b = resultRefs[k].block;
    if (b.content.length > 320 && !b.content.startsWith('[Compacted earlier tool output')) {
      const compacted = summarizeOldToolOutput(b.content);
      charsSaved += Math.max(0, b.content.length - compacted.length);
      b.content = compacted;
    }
  }
  return charsSaved;
}

/**
 * Inspect workspace for lightweight project rule files without dumping
 * massive docs into context. Returns a concise pointer block (<60 tokens).
 */
export function buildTokenEconomyPrompt(workspace: string): string {
  const cfg = getTokenSaverConfig();
  if (!cfg.enabled) return '';

  const hints: string[] = [];
  if (existsSync(join(workspace, 'AGENTS.md'))) {
    hints.push('Workspace has AGENTS.md: treat it strictly as a router — load ONLY the 1-2 specific rules/skills directly needed for this task, NEVER read entire Governance/Docs folders upfront.');
  }
  if (existsSync(join(workspace, 'TOKEN_RULES.md'))) {
    hints.push('Follow TOKEN_RULES.md if directly relevant.');
  }

  return [
    '\nTOKEN ECONOMY & SURGICAL EXECUTION RULES (MANDATORY):',
    `1. Strict Read Budget (max ${cfg.maxReadCallsPerTask || 10} read/browse calls per task): NEVER list or browse whole folders. Go directly to the 1-3 target files named in the task, read narrow line ranges (<=120 lines), NEVER re-read a file/range already inspected, and start editing within your first 3 steps.`,
    '2. Surgical Changes (Karpathy): Touch ONLY files strictly within task scope. No speculative refactors, no reading unrelated systems, no unnecessary abstractions.',
    '3. Diff-Matched Verification: For Markdown/docs-only tasks, check git diff --check and links only — do NOT run heavy build/test suites. For code tasks, run only targeted tests for changed modules.',
    '4. Concise Output: Limit to <=4 tool calls per step; end with a brief factual summary (changed files, commit/PR, test verdict) without verbose essays.',
    ...(hints.length ? [`5. Project Hints: ${hints.join(' ')}`] : []),
  ].join('\n');
}
