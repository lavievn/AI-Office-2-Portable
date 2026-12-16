// Tiện ích dùng chung cho các adapter
import type { Agent, AdapterContext, OfficeApi } from '../types.ts';

// Provenance and activation paths: docs/CORE_SKILLS.md.
export const coreCodingRules = [
  'Core coding rules (karpathy-guidelines). Follow safety, Owner scope and project governance.',
  'State material assumptions. Ask only when ambiguity changes the outcome. Use the simplest change that meets the requirement.',
  'Trace each diff to a requirement. Preserve unrelated work. Define success from canonical acceptance criteria and check actual behavior alongside tests.',
  'For IdleGame, use the approved GDD and DEC decisions. A renderer-only request preserves gameplay.',
  'Peer-to-peer governance: no fixed coordinator; respect dynamic execution/coordination/integration leases and fencing tokens; never self-review; only Owner approves GDD changes or OWNER_ACCEPTED.',
].join(' ');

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
