// External Peer Worker Adapter (e.g., Antigravity / Neon running locally on Windows with Unity
// or connected via Petrichor's built-in MCP Bridge / REST API).
//
// Gives Antigravity (Neon) first-class peer authority equal to Codex (PM / Dev):
//   - Tasks assigned directly to `neon`, delegated via `@giao neon:` / `delegate_task`,
//     or claimed/stolen from peer queues (`dev` / `pm`) enter an active wait handle here.
//   - Live task packets are also mirrored to `data/external-inbox/<agentId>.json`.
//   - When Antigravity claims, streams progress, or completes the task via MCP Bridge
//     (`office_worker_claim` / `office_worker_progress` / `office_worker_complete`) or REST API,
//     this adapter resolves cleanly so dependent tasks, GitHub Autopilot reports, and
//     interleaved handoffs back to Codex (`dev` / `pm`) execute automatically.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AdapterContext, Agent, AgentAdapter } from '../types.ts';
import { repo } from '../db.ts';
import { applyNhangPromptPrefix, stripNhangPromptLines } from '../nhangPolicy.ts';
import { codingRulesFor } from './common.ts';

/** Persist the real execution state: an inbox job is 'queued' until a worker claims it (never shown as running). */
function persistExecutionState(ctx: AdapterContext, claimed: boolean): void {
  try {
    const t = ctx.task;
    if (claimed) {
      if (t.status === 'running' && t.startedAt) return;
      t.status = 'running';
      t.startedAt = Date.now();
    } else {
      t.status = 'queued';
      t.startedAt = null;
    }
    repo.updateTask(t);
  } catch {
    // non-fatal: in-memory job handle stays authoritative
  }
}

export interface ActiveExternalJob {
  taskId: string;
  agentId: string;
  title: string;
  prompt: string;
  workspace: string;
  projectId: string | null;
  projectName: string | null;
  repoUrl: string | null;
  createdAt: number;
  claimedAt: number | null;
  workerLabel: string | null;
}

interface InternalJobHandle {
  job: ActiveExternalJob;
  ctx: AdapterContext;
  resolve: (result: string) => void;
  reject: (err: Error) => void;
}

const activeJobs = new Map<string, InternalJobHandle>();
const INBOX_DIR = join('data', 'external-inbox');

function persistInboxSnapshot(agentId: string): void {
  try {
    mkdirSync(INBOX_DIR, { recursive: true });
    const list = [...activeJobs.values()]
      .filter(h => h.job.agentId === agentId)
      .map(h => h.job);
    writeFileSync(
      join(INBOX_DIR, `${agentId}.json`),
      JSON.stringify({ agentId, updatedAt: new Date().toISOString(), jobs: list }, null, 2) + '\n',
      'utf8',
    );
  } catch {
    // non-fatal disk mirror
  }
}

export function listActiveExternalJobs(agentId?: string): ActiveExternalJob[] {
  const all = [...activeJobs.values()].map(h => h.job);
  return agentId ? all.filter(j => j.agentId === agentId) : all;
}

export function findActiveExternalJob(taskIdOrPrefix: string): ActiveExternalJob | null {
  const exact = activeJobs.get(taskIdOrPrefix);
  if (exact) return exact.job;
  const p = taskIdOrPrefix.trim().toLowerCase();
  if (!p) return null;
  for (const h of activeJobs.values()) {
    if (h.job.taskId.toLowerCase().startsWith(p)) return h.job;
  }
  return null;
}

function getHandle(taskIdOrPrefix: string): InternalJobHandle | null {
  const exact = activeJobs.get(taskIdOrPrefix);
  if (exact) return exact;
  const p = taskIdOrPrefix.trim().toLowerCase();
  if (!p) return null;
  for (const h of activeJobs.values()) {
    if (h.job.taskId.toLowerCase().startsWith(p)) return h;
  }
  return null;
}

export function markExternalJobClaimed(taskIdOrPrefix: string, workerLabel = 'Antigravity (Neon)'): ActiveExternalJob | null {
  const h = getHandle(taskIdOrPrefix);
  if (!h) return null;
  h.job.claimedAt = Date.now();
  h.job.workerLabel = workerLabel;
  persistExecutionState(h.ctx, true);
  h.ctx.setStatus('working');
  h.ctx.emit('status', `⚡ Claimed by ${workerLabel} — executing task ${h.job.taskId.slice(0, 8)}`, {
    taskId: h.job.taskId,
    workerLabel,
  });
  persistInboxSnapshot(h.job.agentId);
  return h.job;
}

export function emitExternalJobProgress(
  taskIdOrPrefix: string,
  message: string,
  outputFiles: string[] = [],
): ActiveExternalJob | null {
  const h = getHandle(taskIdOrPrefix);
  if (!h) return null;
  if (!h.job.claimedAt) {
    h.job.claimedAt = Date.now();
    persistExecutionState(h.ctx, true);
    h.ctx.setStatus('working');
  }
  for (const f of outputFiles) {
    if (typeof f === 'string' && f.trim()) h.ctx.recordOutputFile(f.trim());
  }
  h.ctx.emit('tool', `[Peer Progress] ${message.slice(0, 1000)}`, {
    taskId: h.job.taskId,
    outputFiles,
  });
  persistInboxSnapshot(h.job.agentId);
  return h.job;
}

export class ExternalWorkerTerminalFailureError extends Error {}

export function completeExternalJob(
  taskIdOrPrefix: string,
  opts: { status?: 'done' | 'failed'; terminal?: boolean; result: string; outputFiles?: string[] },
): ActiveExternalJob | null {
  const h = getHandle(taskIdOrPrefix);
  if (!h) return null;
  activeJobs.delete(h.job.taskId);
  for (const f of opts.outputFiles ?? []) {
    if (typeof f === 'string' && f.trim()) h.ctx.recordOutputFile(f.trim());
  }
  persistInboxSnapshot(h.job.agentId);
  const summary = (opts.result || '').trim() || '(Completed by external peer worker)';
  if (opts.status === 'failed') {
    h.ctx.emit('error', `Peer worker reported failure: ${summary.slice(0, 500)}`, { taskId: h.job.taskId });
    h.reject(opts.terminal ? new ExternalWorkerTerminalFailureError(summary) : new Error(summary));
  } else {
    h.ctx.emit('message', summary, { taskId: h.job.taskId });
    h.ctx.emit('result', `Completed by ${h.job.workerLabel || 'Antigravity (Neon)'}`, { taskId: h.job.taskId });
    h.resolve(summary);
  }
  return h.job;
}

export const externalWorkerAdapter: AgentAdapter = {
  async run(agent: Agent, prompt: string, ctx: AdapterContext): Promise<string> {
    if (agent.id === 'nhang' && ctx.task.status !== 'done') {
      ctx.task.prompt = applyNhangPromptPrefix(agent.id, ctx.task.prompt);
    }
    const body = agent.id === 'nhang' ? stripNhangPromptLines(prompt) : prompt;
    const job: ActiveExternalJob = {
      taskId: ctx.task.id,
      agentId: agent.id,
      title: ctx.task.title || prompt.slice(0, 80),
      prompt: applyNhangPromptPrefix(agent.id, `${codingRulesFor(agent.id)}\n\nTask:\n${body}`),
      workspace: ctx.workspace,
      projectId: ctx.project?.id ?? ctx.task.projectId ?? null,
      projectName: ctx.project?.name ?? null,
      repoUrl: ctx.project?.repoUrl ?? null,
      createdAt: Date.now(),
      claimedAt: null,
      workerLabel: null,
    };

    ctx.setStatus('waiting');
    persistExecutionState(ctx, false);
    ctx.emit(
      'system',
      `🟣 Queued in Peer Inbox for "${agent.name}" (${agent.id}) — claim via MCP \`office_worker_claim("${job.taskId.slice(0, 8)}")\` or REST API`,
      { taskId: job.taskId, externalWorker: true },
    );

    return await new Promise<string>((resolve, reject) => {
      const onAbort = () => {
        activeJobs.delete(job.taskId);
        persistInboxSnapshot(agent.id);
        reject(new Error('Task cancelled'));
      };
      if (ctx.signal.aborted) {
        onAbort();
        return;
      }
      ctx.signal.addEventListener('abort', onAbort, { once: true });

      activeJobs.set(job.taskId, {
        job,
        ctx,
        resolve: (val) => {
          ctx.signal.removeEventListener('abort', onAbort);
          resolve(val);
        },
        reject: (err) => {
          ctx.signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      });
      persistInboxSnapshot(agent.id);
    });
  },
};
