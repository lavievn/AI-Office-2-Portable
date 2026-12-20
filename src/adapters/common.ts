// Tiện ích dùng chung cho các adapter
import type { Agent, AdapterContext, OfficeApi } from '../types.ts';

// Provenance and activation paths: docs/CORE_SKILLS.md.
export const coreCodingRules = [
  'Core coding rules (karpathy-guidelines). Follow safety, Owner scope and project governance.',
  'State material assumptions. Ask only when ambiguity changes the outcome. Use the simplest change that meets the requirement.',
  'Trace each diff to a requirement. Preserve unrelated work. Define success from canonical acceptance criteria and check actual behavior alongside tests.',
  'For game projects, use the approved GDD and DEC decisions. A renderer-only request preserves gameplay.',
  'Peer-to-peer governance: no fixed coordinator; respect dynamic execution/coordination/integration leases and fencing tokens; never self-review; only Owner approves GDD changes or OWNER_ACCEPTED.',
].join(' ');

// Astra skills (<petrichor-root>/skills, upstream 51bodila/101-percent-of-astra-6.3@9a169a7) are written for
// GPT-6.3 Astra, so only the Astra team receives them: Nhắng and its sub-agents (always astra 6.3 ultra, no quota
// limit). Other agents keep their own model routing and quota rules and do not receive these skills (Owner, 2026-12-20).
// astra-pick-effort is left out: Nhắng never chooses model, effort or quota.
export const ASTRA_SKILL_AGENTS = new Set(['nhang']);
export const astraSkillRules = [
  'Astra team skills (every task). Match the task to the astra-* skills below and read each applicable SKILL.md before its step; read linked references as needed.',
  'Local root <petrichor-root>/skills (WSL <petrichor-root (WSL path)>/skills); remote https://raw.githubusercontent.com/51bodila/101-percent-of-astra-6.3/9a169a78d07850f09da5a276dd472f3ea27cb02a/skills/<name>/SKILL.md. Report any unavailable skill.',
  'Skills are subordinate to Office governance, safety, project rules and Owner scope. Ignore every model, reasoning-effort, speed or quota instruction inside a skill: the team always uses astra 6.3 ultra.',
  'Nhắng edits code only and cannot run commands or browsers: astra-verify-done is met only with real output (commands, tests, renders, screenshots) run by the executing agent (AGY) and returned to the task; never report done without it.',
  'astra-overnight only when the Owner assigns it by name. astra-retro / astra-tune-instructions write AGENTS.md or prompt changes as .proposed files for Owner approval. astra-security: review and threat model only, no permission, sandbox or config changes.',
  'astra-motion covers web/canvas/video motion only; 3D game rig and animation follow the project SOP (R&D #28, V20A). astra-ui browser checks are run by AGY.',
  'No additional authority for delegation outside the task, continuous runs, spending, configuration changes, publishing or security testing.',
  '\nastra-tune-instructions: Clean up an AGENTS.md or prompts written for older models\nastra-task-brief: Turn a rough request into a clear brief before a real task\nastra-spec-first: Build something new or big without a mess\nastra-persistent-mode: Run a long, hard task that checks its own progress\nastra-overnight: Push one number overnight (Owner-assigned only)\nastra-verify-done: Make sure "done" really means done\nastra-retro: Stop the same mistake happening twice\nastra-wiki: Make each new chat start with what the last one learned\nastra-subagents: Split a big task across several agents without a mess\nastra-ui: Build or fix a UI that matches a design\nastra-motion: Make a web/canvas animation or a video and check it frame by frame\nastra-refactor: Refactor or migrate code without breaking it\nastra-code-review: Review a PR with your project\'s own rules\nastra-evals: Check that a rule or a skill actually helps\nastra-security: Find security holes and keep secrets away from the agent',
].join(' ');

/** Coding rules for one agent: the shared core, plus the Astra skills for the Astra team only. */
export function codingRulesFor(agentId: string): string {
  return ASTRA_SKILL_AGENTS.has(agentId) ? `${coreCodingRules}\n${astraSkillRules}` : coreCodingRules;
}

/** Bối cảnh văn phòng chèn vào system prompt để agent biết mình là ai, làm với ai (rút gọn để tiết kiệm token) */
export function officeBrief(agent: Agent, office: OfficeApi, canUseTools: boolean): string {
  const staff = office.listStaff()
    .filter(s => s.id !== agent.id && s.provider !== 'observer' && !/^pool-\d+$|^relay-api$/i.test(s.id))
    .map(s => `- ${s.id} (${s.name})`)
    .join(', ');
  const how = canUseTools
    ? 'Delegate only if strictly needed via `delegate_task`.'
    : 'Delegate only if strictly needed using `@giao <agent_id>: <task>`.';
  return [
    `Role: "${agent.name}" (${agent.role || 'Developer'}).`,
    agent.systemPrompt ? `Instructions:\n${agent.systemPrompt}` : '',
    coreCodingRules,
    staff ? `Teammates: ${staff}. ${how}` : '',
  ].filter(Boolean).join('\n');
}

const DELEGATE_RE = /^@giao\s+([\w-]+)\s*:\s*(.+)$/gim;

/** Với agent không có tool (Codex / chat API): đọc các dòng `@giao id: việc` trong câu trả lời */
export function applyTextDelegations(agent: Agent, text: string, ctx: AdapterContext) {
  for (const m of text.matchAll(DELEGATE_RE)) {
    try {
      const t = ctx.office.assignTask(m[1], m[2].trim(), agent.id, ctx.task.id);
      ctx.emit('task', `Giao việc ${t.id.slice(0, 8)} cho ${m[1]}`);
    } catch (e: any) {
      ctx.emit('error', `Không giao được việc cho ${m[1]}: ${e.message}`);
    }
  }
}

export const clip = (s: unknown, n = 400) => {
  const str = typeof s === 'string' ? s : JSON.stringify(s);
  return str && str.length > n ? str.slice(0, n) + '…' : (str ?? '');
};
