import { repo } from './db.ts';
import type { TaskRecord } from './types.ts';

export interface ContinuousState {
  enabled: boolean; runId: string; projectId: string; leadAgentId: string; agentIds: string[];
  reviewerAgentId: string; brief: string; expiresAt: number; maxTurns: number; maxTasks: number;
  usageSince: number; maxRecordedTokens: number;
  supervisorChat?: { title: string; threadId: string; url: string };
  turns: number; trackedTaskIds: string[]; pending: string[]; seen: Record<string, string>;
  leadTaskId: string | null; stopReason: string | null; questions: Array<{ id: string; taskId: string; question: string; context: string; answer?: string }>;
}
export const continuousKey = (projectId: string) => `claude-continuous:${projectId}`;
export function getContinuousState(projectId?: string | null): ContinuousState | null {
  if (!projectId) return null;
  const raw = repo.getSetting(continuousKey(projectId));
  return raw ? JSON.parse(raw) : null;
}
export function saveContinuousState(state: ContinuousState) {
  repo.setSetting(continuousKey(state.projectId), JSON.stringify(state));
  repo.setSetting(`continuous-run:${state.runId}`, JSON.stringify(state));
}
export function continuousRecordedTokens(state: ContinuousState): number {
  return repo.usageSummary(state.usageSince).filter(row => row.provider === 'claude-code')
    .reduce((sum, row) => sum + Number(row.input || 0) + Number(row.output || 0) + Number(row.cacheRead || 0) + Number(row.cacheWrite || 0), 0);
}
export function continuousTaskState(task?: TaskRecord): ContinuousState | null {
  if (!task) return null;
  const state = getContinuousState(task.projectId);
  if (!state) return null;
  const visited = new Set<string>();
  let current: TaskRecord | undefined = task;
  for (let depth = 0; current && depth < 12 && !visited.has(current.id); depth++) {
    visited.add(current.id);
    if (current.fromAgentId === `continuous:${state.runId}` || state.trackedTaskIds.includes(current.id)) return state;
    if (current.fromAgentId?.startsWith('continuous:')) {
      const archived = repo.getSetting(`continuous-run:${current.fromAgentId.slice('continuous:'.length)}`);
      if (archived) return JSON.parse(archived);
    }
    current = current.parentTaskId ? repo.getTask(current.parentTaskId) : undefined;
  }
  return null;
}
export function requireContinuousAgent(state: ContinuousState, agentId: string) {
  if (!state.enabled || Date.now() >= state.expiresAt) throw new Error('Continuous development is stopped or expired');
  if (continuousRecordedTokens(state) >= state.maxRecordedTokens) throw new Error('Continuous development recorded-token budget reached');
  if (!state.agentIds.includes(agentId) || repo.getAgent(agentId)?.provider !== 'claude-code') throw new Error('Continuous development is restricted to the explicitly enabled Claude roster');
}
