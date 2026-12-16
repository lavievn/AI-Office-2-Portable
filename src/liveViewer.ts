// @ts-ignore Presentation data is shared with browser ES modules.
import { presentAgent } from '../public/js/agent-dialogues.js';
import { createHash, createCipheriv, pbkdf2Sync, randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
const viewerSecrets = new Set<string>();
export function protectViewerSecret(value:string) { if(value) viewerSecrets.add(value); }
// Redact sensitive spans before truncation, preserving useful prose and repository names.
export function publicText(value: unknown, limit = 80): string {
  let text = String(value ?? '');
  for(const secret of viewerSecrets) text = text.split(secret).join('[redacted-secret]');
  for (const [key, secret] of Object.entries(process.env)) {
    if (/KEY|TOKEN|SECRET|PASSWORD|PASSPHRASE|BASE_URL|ENDPOINT/i.test(key) && secret) text = text.split(secret).join('[redacted-secret]');
  }
  text = text.replace(/(["'`])(?:[A-Za-z]:[\\/]|\/(?:home|Users|var|tmp|root|mnt)\/)[^\r\n]*?\1/g, '[redacted-path]')
    .replace(/\b(?:[A-Za-z]:[\\/]|\\\\)[^\s<>"'`]+|\/(?:home|Users|usr|var|tmp|etc|opt|root|mnt|srv|private|data|workspace)(?:\/[^\s<>"'`]+)+/gi, '[redacted-path]')
    .replace(/(?<![\w:/.])\/(?!\/)[^\s<>"'`\])}]+/g, '[redacted-path]')
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-|AIza)[A-Za-z0-9_-]+|\bBearer\s+[^\s<>"'`]+/gi, '[redacted-secret]')
    .replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b|\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[\w.-]+\.(?:ts\.net|local)\b|\b[\da-f]{1,4}:(?:[\da-f:]+:)?[\da-f:]+\b/gi, '[redacted-secret]')
    .replace(/(\b(?:[A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)|token|secret|password|api_key)\s*[:= ]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[redacted-secret]')
    .replace(/(\b[A-Z][A-Z0-9_]{2,}\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/g, '$1[redacted-secret]')
    .replace(/\.env\b/gi, '[redacted-path]').split(hostname()).join('[redacted-secret]')
    .replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  return text.slice(0, limit);
}
export const publicId = (v: unknown) => 'v-' + createHash('sha256').update(String(v ?? '')).digest('hex').slice(0, 16);
const timestamp = (v: unknown) => { if (v == null) return null; const n = typeof v === 'number' ? v : Date.parse(String(v)); return Number.isFinite(n) ? new Date(n).toISOString() : null; };
const count = (v: unknown) => Math.max(0, Number(v) || 0);
const provider = (v: unknown) => /codex/i.test(String(v)) ? 'codex' : /local|ollama/i.test(String(v)) ? 'local' : 'api-pool';
const normalizeTaskStatus = (status: unknown): 'queued' | 'running' | 'paused' | 'done' | 'failed' | 'cancelled' => {
  const s = String(status ?? '').toLowerCase();
  if (s === 'working' || s === 'in-progress' || s === 'reviewing') return 'running';
  if (s === 'queued' || s === 'running' || s === 'paused' || s === 'done' || s === 'failed' || s === 'cancelled') return s;
  return 'queued';
};
const activeRank: Record<string, number> = { running: 0, queued: 1, paused: 2 };
export function sanitizeSnapshot(snapshot: any) {
  const rawTasks = snapshot.tasks ?? [];
  const event = (e: any) => ({ agentId: publicId(e.agentId), taskId: e.taskId ? publicId(e.taskId) : null, ts: Date.parse(timestamp(e.ts) ?? '') || 0, kind: ['message','result','status','task','error','system'].includes(e.kind) ? e.kind : 'status', text: publicText(e.text, 350) });
  const feed = (snapshot.feed ?? []).filter((e: any) => e.kind !== 'tool' && e.kind !== 'permission').slice(-30).map(event);
  const tasks = rawTasks.map((t: any) => {
    const review = rawTasks.find((r: any) => r.id === t.reviewTaskId);
    const status = normalizeTaskStatus(t.status);
    const rawSender = t.fromAgentId ?? t.senderAgentId ?? null;
    const rawTarget = t.targetAgentId ?? t.agentId;
    const senderId = rawSender ? publicId(rawSender) : null;
    const targetId = publicId(rawTarget);
    const createdAt = timestamp(t.createdAt);
    const startedAt = timestamp(t.startedAt);
    const finishedAt = timestamp(t.finishedAt);
    const updatedAt = timestamp(t.finishedAt ?? t.updatedAt ?? t.startedAt ?? t.createdAt);
    return {
      id: publicId(t.id),
      title: publicText(t.title, 180),
      status,
      agentId: targetId,
      targetAgentId: targetId,
      fromAgentId: senderId,
      senderAgentId: senderId,
      createdAt,
      startedAt,
      finishedAt,
      updatedAt,
      summary: publicText(t.prompt, 600),
      response: publicText(t.result ?? t.error, 1100),
      reviewerVerdict: publicText(review?.result ?? t.acceptanceNote ?? t.accepted, 400),
      durationSec: t.startedAt ? Math.max(0, Math.round(((t.finishedAt ?? Date.now()) - t.startedAt) / 1000)) : 0,
    };
  });
  const activeTasks = tasks
    .filter((t: any) => ['running', 'queued', 'paused'].includes(t.status))
    .sort((a: any, b: any) => (activeRank[a.status] ?? 9) - (activeRank[b.status] ?? 9))
    .slice(0, 10);
  const agents = (snapshot.agents ?? []).slice(0, 40).map((a: any) => {
    const messages = (a.messages ?? snapshot.agentMessages?.[a.id] ?? snapshot.feed?.filter((e: any) => e.agentId === a.id) ?? []).filter((e: any) => ['message','result','status','task','error','system'].includes(e.kind)).slice(-10).map(event);
    const display = presentAgent(a);
    return {
      id: publicId(a.id),
      name: publicText(display.name, 48),
      role: publicText(display.role, 100),
      personality: publicText(display.personality, 180),
      personaId: publicText(display.personaId, 48),
      zone: a.zone === 'cafe' ? 'cafe' : 'desk',
      departmentId: a.departmentId ? publicId(a.departmentId) : null,
      state: ['idle','queued','working','reviewing','waiting','error','offline'].includes(a.status) ? a.status : 'offline',
      activity: a.currentTask ? (/review/i.test(a.role) ? 'reviewing' : 'working') : 'idle',
      currentTaskId: a.currentTask ? publicId(a.currentTask.id) : null,
      currentTaskTitle: publicText(a.currentTask?.title, 180),
      messages,
      lastMessage: messages.at(-1)?.text ?? '',
      providerLabel: provider(a.provider),
      modelTier: provider(a.provider),
    };
  });
  const inputRate = count(process.env.ESTIMATED_INPUT_COST_PER_1M ?? 3), outputRate = count(process.env.ESTIMATED_OUTPUT_COST_PER_1M ?? 5);
  const usage = snapshot.usage?.agents ?? [];
  const costIds = [...new Set([...(snapshot.agents ?? []).map((a:any)=>a.id), ...usage.map((u:any)=>u.agentId)])].slice(0,40);
  const costs = costIds.map(agentId => {
    const u = usage.find((r:any)=>r.agentId === agentId) ?? {agentId};
    const input = count(u.input), output = count(u.output), totalTokens = Math.max(count(u.totalTokens), input + output + count(u.cacheRead) + count(u.cacheWrite));
    const estimated = !(u.costUsd > 0) || u.unpriced > 0;
    const costUsd = estimated ? (input * inputRate + output * outputRate + Math.max(0, totalTokens-input-output) * (inputRate+outputRate)/2)/1e6 : count(u.costUsd);
    return { agentId: publicId(u.agentId), input, output, totalTokens, costUsd, estimated };
  });
  const total = costs.reduce((t: any, a: any) => { for (const k of ['input','output','totalTokens','costUsd']) t[k] += a[k]; return t; }, {input:0,output:0,totalTokens:0,costUsd:0});
  const payload = { updatedAt: new Date().toISOString(), agents, activeTasks, recentTasks: tasks.filter((t: any) => ['done','failed','cancelled'].includes(t.status)).slice(0, Math.max(0, 15 - activeTasks.length)), feed, costSummary: { label: 'Ước tính (Estimated)', inputRate, outputRate, agents: costs, total } };
  // Preserve all schema fields under a hard public payload budget.
  if (Buffer.byteLength(JSON.stringify(payload)) > 150000) { for (const a of agents) a.messages = a.messages.slice(-3); }
  if (Buffer.byteLength(JSON.stringify(payload)) > 150000) throw Error('Viewer snapshot exceeds public budget');
  return payload;
}
export function encryptStatus(payload: unknown, passphrase: string) {
  const salt = randomBytes(16), iv = randomBytes(12), iterations = 210000;
  const key = pbkdf2Sync(passphrase, salt, iterations, 32, 'sha256');
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(payload), 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return { version: 1, iterations, salt: salt.toString('base64'), iv: iv.toString('base64'), data: data.toString('base64') };
}
