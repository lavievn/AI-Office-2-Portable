// Plain-text parsing of agent reports (no LLM). Conservative: unknown → null, never guessed as APPROVED.
import type { Verdict } from './types.ts';

/** Extract a review verdict from a reviewer's final report. OWNER_DECISION_REQUIRED / BLOCKED / CHANGES win over PASS. */
export function parseVerdict(text: string | null | undefined): Verdict | null {
  if (!text) return null;
  const t = text.replace(/[*`]/g, '');
  const explicit = /VERDICT\s*[:=]\s*(OWNER[_ ]DECISION[_ ]REQUIRED|BLOCKED|APPROVED?|PASS(?:ED)?|CHANGES[_ ]REQUESTED|ISSUES FOUND|FAIL(?:ED)?|REJECT(?:ED)?|REQUEST[_ ]CHANGES)/i.exec(t);
  const word = (explicit?.[1] ?? '').toUpperCase().replace(/\s+/g, '_');
  if (word) {
    if (word === 'OWNER_DECISION_REQUIRED') return 'OWNER_DECISION_REQUIRED';
    if (word === 'BLOCKED') return 'BLOCKED';
    return /APPROV|PASS/.test(word) ? 'APPROVED' : 'CHANGES_REQUESTED';
  }
  const head = t.slice(0, 600);
  if (/\bOWNER_DECISION_REQUIRED\b/i.test(head)) return 'OWNER_DECISION_REQUIRED';
  if (/\bBLOCKED\b/i.test(head) && /^\s*BLOCKED\b/i.test(head)) return 'BLOCKED';
  if (/\b(CHANGES[_ ]REQUESTED|REQUEST[_ ]CHANGES|ISSUES FOUND|REJECTED)\b/i.test(head)) return 'CHANGES_REQUESTED';
  if (/^\s*(FAIL|FAILED)\b/i.test(head)) return 'CHANGES_REQUESTED';
  if (/\b(APPROVED|LGTM)\b/i.test(head) || /^\s*PASS\b/i.test(head)) return 'APPROVED';
  return null;
}

/** Verification result: PASS / FAIL, else null. */
export function parsePassFail(text: string | null | undefined): 'PASS' | 'FAIL' | null {
  if (!text) return null;
  const t = text.replace(/[*`]/g, '');
  const m = /(?:VERIFICATION|RESULT|VERDICT)\s*[:=]\s*(PASS(?:ED)?|FAIL(?:ED)?)/i.exec(t);
  if (m) return /PASS/i.test(m[1]) ? 'PASS' : 'FAIL';
  const head = t.slice(0, 400);
  if (/^\s*FAIL/i.test(head)) return 'FAIL';
  if (/^\s*PASS/i.test(head)) return 'PASS';
  return null;
}

/** Coordinator decision protocol: "DECISION: REWORK | APPROVE | OWNER". */
export function parseDecision(text: string | null | undefined): 'REWORK' | 'APPROVE' | 'OWNER' | null {
  if (!text) return null;
  const m = /DECISION\s*[:=]\s*(REWORK|APPROVE|OWNER)/i.exec(text.replace(/[*`]/g, ''));
  return m ? (m[1].toUpperCase() as 'REWORK' | 'APPROVE' | 'OWNER') : null;
}

/** Commit SHA reported by an implementation step ("SHA: abc1234", "@ abc1234", "commit abc1234"). */
export function parseSha(text: string | null | undefined): string | null {
  if (!text) return null;
  const t = text.replace(/[*`]/g, '');
  const m = /\b(?:SHA|HEAD|commit)\s*[:=@]?\s*([0-9a-f]{7,40})\b/i.exec(t) ?? /@\s*([0-9a-f]{7,40})\b/i.exec(t);
  return m ? m[1].toLowerCase() : null;
}

export function shaEq(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  const x = a.toLowerCase(); const y = b.toLowerCase();
  return x.startsWith(y) || y.startsWith(x);
}
