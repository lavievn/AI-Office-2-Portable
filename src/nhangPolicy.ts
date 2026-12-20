export const NHANG_MANDATORY_PROMPT =
  'yêu cầu Nhắng điều phối sub-agents sử dụng model astra 6.3 ultra thực hiện, Nhắng không tự thực hiện bất cứ yêu cầu task nào';

export function hasNhangPromptPrefix(prompt: string): boolean {
  return prompt === NHANG_MANDATORY_PROMPT || prompt.startsWith(`${NHANG_MANDATORY_PROMPT}\n`);
}

export function stripNhangPromptLines(prompt: string): string {
  const lines = prompt.split(/\r?\n/);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].trim() === NHANG_MANDATORY_PROMPT) {
      if (i + 1 < lines.length && lines[i + 1].trim() === '') i++;
      continue;
    }
    out.push(lines[i]);
  }
  return out.join('\n').trimStart();
}

export function applyNhangPromptPrefix(agentId: string, prompt: string): string {
  if (agentId !== 'nhang') return prompt;
  const trimmed = prompt.trimStart();
  if (hasNhangPromptPrefix(trimmed)) return trimmed;
  return trimmed ? `${NHANG_MANDATORY_PROMPT}\n\n${trimmed}` : NHANG_MANDATORY_PROMPT;
}
