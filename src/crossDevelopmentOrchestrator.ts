import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import express from 'express';
import type { Request, Response } from 'express';
import {
  approveOwnerDecision,
  approveVerification,
  assertFTaskMayExecute,
  buildAutoSynthesis,
  completeFastTrackSpec,
  createPreTaskWithTokens,
  CrossDevelopmentError,
  deriveSynthesisOutcome,
  getCrossTask,
  publicProtocolView,
  submitCrossReviewWithTokens,
  synthesize,
} from './crossDevelopment.ts';
import type {
  AcceptanceTest,
  CrossDevelopmentRecord,
  CrossReviewInput,
  CrossTask,
  CrossTaskAuth,
  CrossTaskKey,
  FinalTask,
  IssuedCrossTaskTokens,
  PreTaskInput,
  ProtocolTaskSpec,
  SynthesisOutcome,
} from './crossDevelopment.ts';
import type { Agent, Project, TaskRecord } from './types.ts';

const execFileAsync = promisify(execFile);

export interface CrossDevelopmentStore {
  getCrossDevelopment(id: string): Record<string, unknown> | undefined;
  getCrossDevelopmentByIssue(issueRepo: string, issueNumber: number): Record<string, unknown> | undefined;
  listCrossDevelopments(limit?: number): Array<Record<string, unknown>>;
  saveCrossDevelopment(record: { id: string; issueRepo: string; issueNumber: number; updatedAt: number }): void;
  claimCrossDevelopmentExecution(pipelineId: string, ftaskId: string): boolean;
  releaseCrossDevelopmentExecution(pipelineId: string, ftaskId: string): void;
  claimCrossDevelopmentDispatch(pipelineId: string, taskKey: string): boolean;
  hasCrossDevelopmentDispatch(pipelineId: string, taskKey: string): boolean;
  releaseCrossDevelopmentDispatch(pipelineId: string, taskKey: string): void;
  saveCrossDevelopmentToken(pipelineId: string, taskKey: string, agentId: string, tokenValue: string): void;
  getCrossDevelopmentToken(pipelineId: string, taskKey: string): string | undefined;
  deleteCrossDevelopmentToken(pipelineId: string, taskKey: string): void;
  getAgent(id: string): Agent | undefined;
  getProject(id: string): Project | undefined;
  insertProject(p: Project): void;
  deleteProject(id: string): void;
}

export interface CrossTaskDispatchPacket {
  pipelineId: string;
  key: CrossTaskKey;
  agentId: string;
  projectId: string | null;
  accessToken: string;
  prompt: string;
  baseCommitSha: string;
  issueUrl: string;
  readOnly: true;
}

export interface FTaskExecutionPacket {
  pipelineId: string;
  ftask: FinalTask;
  owner: Agent;
  branch: string;
  worktreePath: string;
  worktreeProjectId: string;
  prompt: string;
}

export interface CrossDevelopmentRunner {
  dispatchCrossTask(packet: CrossTaskDispatchPacket): Promise<{ taskId?: string } | void>;
  dispatchFTaskExecution(packet: FTaskExecutionPacket): Promise<{ id: string } | TaskRecord>;
  emitEvent?: (agentId: string, kind: 'task' | 'system' | 'error', text: string, data?: unknown) => void;
  onOwnerDecision?: (record: CrossDevelopmentRecord) => Promise<void> | void;
  onOwnerApproved?: (record: CrossDevelopmentRecord) => Promise<void> | void;
  autoSynthesize?: (record: CrossDevelopmentRecord) =>
    | Promise<{ outcome?: SynthesisOutcome; summary: string; specs: ProtocolTaskSpec[] } | null>
    | { outcome?: SynthesisOutcome; summary: string; specs: ProtocolTaskSpec[] }
    | null;
}

export interface CrossDevelopmentOrchestratorOptions {
  store: CrossDevelopmentStore;
  runner: CrossDevelopmentRunner;
  worktreeRootDir?: string;
  extractGithubRepo?: (raw?: string | null) => string | null;
  provisionWorktree?: (params: {
    project: Project;
    record: CrossDevelopmentRecord;
    ftask: FinalTask;
    branch: string;
    worktreePath: string;
  }) => Promise<void>;
  cleanupWorktree?: (params: {
    project: Project;
    branch: string;
    worktreePath: string;
  }) => Promise<void>;
}

export interface FTaskExecutionResult {
  pipeline: CrossDevelopmentRecord;
  task: { id: string } | TaskRecord;
  branch: string;
  worktreePath: string;
}

export function defaultExtractGithubRepo(raw?: string | null): string | null {
  if (!raw) return null;
  const s = raw.trim().replace(/\.git$/i, '');
  const urlMatch = /github\.com[:/]([^/\s]+\/[^/\s#?]+)/i.exec(s);
  if (urlMatch) return urlMatch[1];
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s)) return s;
  return null;
}

export function parseProtocolTaskSpec(value: unknown, fallbackOwner: string): ProtocolTaskSpec | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const spec = value as Record<string, unknown>;
  const acceptanceTests: AcceptanceTest[] = Array.isArray(spec.acceptanceTests)
    ? spec.acceptanceTests
      .filter((test): test is Record<string, unknown> => Boolean(test && typeof test === 'object'))
      .map(test => ({
        command: String(test.command ?? ''),
        description: String(test.description ?? ''),
        expectedExitCode: 0,
      }))
    : [];
  return {
    title: String(spec.title ?? ''),
    allowedFiles: Array.isArray(spec.allowedFiles) ? spec.allowedFiles.map(String) : [],
    acceptanceTests,
    ownerAgentId: String(spec.ownerAgentId ?? fallbackOwner),
    experimental: spec.experimental === true,
  };
}

export function extractBearerOrHeaderToken(req: Request): string {
  const headerToken = req.headers['x-cross-task-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) return headerToken.trim();
  const auth = req.headers.authorization;
  if (typeof auth === 'string' && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return '';
}

export class CrossDevelopmentOrchestrator {
  private store: CrossDevelopmentStore;
  private runner: CrossDevelopmentRunner;
  private worktreeRootDir: string;
  private extractGithubRepoFn: (raw?: string | null) => string | null;
  private provisionWorktreeFn: NonNullable<CrossDevelopmentOrchestratorOptions['provisionWorktree']>;
  private cleanupWorktreeFn: NonNullable<CrossDevelopmentOrchestratorOptions['cleanupWorktree']>;

  constructor(opts: CrossDevelopmentOrchestratorOptions) {
    this.store = opts.store;
    this.runner = opts.runner;
    this.worktreeRootDir = opts.worktreeRootDir ?? resolve('data', 'cross-development-worktrees');
    this.extractGithubRepoFn = opts.extractGithubRepo ?? defaultExtractGithubRepo;
    this.provisionWorktreeFn = opts.provisionWorktree ?? this.defaultProvisionWorktree.bind(this);
    this.cleanupWorktreeFn = opts.cleanupWorktree ?? this.defaultCleanupWorktree.bind(this);
  }

  private getRecordOrThrow(pipelineId: string): CrossDevelopmentRecord {
    const raw = this.store.getCrossDevelopment(pipelineId) as unknown as CrossDevelopmentRecord | undefined;
    if (!raw) throw new CrossDevelopmentError('Cross-Development record not found', 404);
    return raw;
  }

  private persistIssuedTokens(record: CrossDevelopmentRecord, issued: IssuedCrossTaskTokens) {
    for (const key of ['N1', 'C1', 'N2', 'C2'] as const) {
      const token = issued[key];
      const task = record.crossTasks[key];
      if (token && task) {
        this.store.saveCrossDevelopmentToken(record.id, key, task.agentId, token);
      }
    }
  }

  private async dispatchCrossTaskIfUnclaimed(record: CrossDevelopmentRecord, key: CrossTaskKey): Promise<boolean> {
    const workItem = record.crossTasks[key];
    if (!workItem || workItem.status !== 'ready') return false;
    if (!this.store.claimCrossDevelopmentDispatch(record.id, key)) return false;

    const accessToken = this.store.getCrossDevelopmentToken(record.id, key);
    if (!accessToken) {
      this.store.releaseCrossDevelopmentDispatch(record.id, key);
      throw new CrossDevelopmentError(`Missing access token for CrossTask ${key}`, 500);
    }

    try {
      this.runner.emitEvent?.(workItem.agentId, 'task', `CrossTask ${key} dispatched for read-only review`, {
        pipelineId: record.id,
        crossTaskKey: key,
        issueUrl: record.issueUrl,
        baseCommitSha: record.baseCommitSha,
        readOnly: true,
      });
      await this.runner.dispatchCrossTask({
        pipelineId: record.id,
        key,
        agentId: workItem.agentId,
        projectId: record.projectId,
        accessToken,
        prompt: workItem.prompt,
        baseCommitSha: record.baseCommitSha,
        issueUrl: record.issueUrl,
        readOnly: true,
      });
      return true;
    } catch (err) {
      this.store.releaseCrossDevelopmentDispatch(record.id, key);
      throw err;
    }
  }

  private async dispatchReadyFinalTasks(record: CrossDevelopmentRecord): Promise<{
    record: CrossDevelopmentRecord;
    executions: FTaskExecutionResult[];
  }> {
    let current = record;
    const executions: FTaskExecutionResult[] = [];
    const authorized = (current.outcome === 'AGREED' || current.ownerApproved) && current.status === 'ready';
    if (!authorized) return { record: current, executions };

    for (const ftask of current.finalTasks) {
      if (ftask.status !== 'ready') continue;
      const execResult = await this.executeFTask(current.id, ftask.id);
      executions.push(execResult);
      current = this.getRecordOrThrow(current.id);
    }
    return { record: current, executions };
  }

  async startPreTask(input: PreTaskInput): Promise<{
    pipeline: CrossDevelopmentRecord;
    created: boolean;
    executions: FTaskExecutionResult[];
  }> {
    const existing = this.store.getCrossDevelopmentByIssue(input.issueRepo, input.issueNumber) as unknown as CrossDevelopmentRecord | undefined;
    if (existing) {
      return { pipeline: publicProtocolView(existing), created: false, executions: [] };
    }

    const { record, issuedTokens } = createPreTaskWithTokens(input);
    this.store.saveCrossDevelopment(record);
    this.persistIssuedTokens(record, issuedTokens);

    let executions: FTaskExecutionResult[] = [];
    if (record.mode === 'dual-track') {
      await Promise.all([
        this.dispatchCrossTaskIfUnclaimed(record, 'N1'),
        this.dispatchCrossTaskIfUnclaimed(record, 'C1'),
      ]);
    } else if (record.status === 'ready') {
      const dispatched = await this.dispatchReadyFinalTasks(record);
      executions = dispatched.executions;
    }

    const latest = this.getRecordOrThrow(record.id);
    return { pipeline: publicProtocolView(latest), created: true, executions };
  }

  listPipelines(): CrossDevelopmentRecord[] {
    return this.store.listCrossDevelopments().map(raw => publicProtocolView(raw as unknown as CrossDevelopmentRecord));
  }

  getPipeline(pipelineId: string): CrossDevelopmentRecord {
    return publicProtocolView(this.getRecordOrThrow(pipelineId));
  }

  getWorkItem(pipelineId: string, key: CrossTaskKey, auth: CrossTaskAuth): Omit<CrossTask, 'accessTokenHash'> {
    const record = this.getRecordOrThrow(pipelineId);
    return getCrossTask(record, key, auth);
  }

  async submitReview(
    pipelineId: string,
    key: CrossTaskKey,
    review: CrossReviewInput,
    auth: CrossTaskAuth,
  ): Promise<{ pipeline: CrossDevelopmentRecord; executions: FTaskExecutionResult[] }> {
    const record = this.getRecordOrThrow(pipelineId);
    const { record: next, issuedTokens } = submitCrossReviewWithTokens(record, key, review, auth);
    this.store.saveCrossDevelopment(next);
    this.store.deleteCrossDevelopmentToken(record.id, key);
    this.persistIssuedTokens(next, issuedTokens);

    let executions: FTaskExecutionResult[] = [];

    if (record.status === 'initial-review' && next.status === 'cross-review') {
      await Promise.all([
        this.dispatchCrossTaskIfUnclaimed(next, 'N2'),
        this.dispatchCrossTaskIfUnclaimed(next, 'C2'),
      ]);
    } else if (record.status === 'cross-review' && next.status === 'synthesis') {
      this.runner.emitEvent?.(next.codexAgentId, 'task', 'CrossTask N2/C2 complete; FTask synthesis is ready', {
        pipelineId: next.id,
        issueUrl: next.issueUrl,
        baseCommitSha: next.baseCommitSha,
      });

      const synthFn = this.runner.autoSynthesize === undefined
        ? (r: CrossDevelopmentRecord) => buildAutoSynthesis(r)
        : this.runner.autoSynthesize;
      if (synthFn) {
        const synthesized = await synthFn(next);
        if (synthesized) {
          const res = await this.synthesizePipeline(next.id, synthesized.outcome, synthesized.summary, synthesized.specs);
          executions = res.executions;
        }
      } else {
        const derived = deriveSynthesisOutcome(next);
        if (derived.outcome === 'OWNER DECISION') {
          await this.synthesizePipeline(next.id, 'OWNER DECISION', derived.reasons.join('; '), []);
        }
      }
    }

    const latest = this.getRecordOrThrow(pipelineId);
    return { pipeline: publicProtocolView(latest), executions };
  }

  async synthesizePipeline(
    pipelineId: string,
    requestedOutcome: SynthesisOutcome | undefined,
    summary: string,
    specs: ProtocolTaskSpec[],
    autoExecute = true,
  ): Promise<{ pipeline: CrossDevelopmentRecord; executions: FTaskExecutionResult[] }> {
    const record = this.getRecordOrThrow(pipelineId);
    const next = synthesize(record, requestedOutcome, summary, specs);
    this.store.saveCrossDevelopment(next);

    if (next.outcome === 'OWNER DECISION') {
      await this.runner.onOwnerDecision?.(next);
      return { pipeline: publicProtocolView(next), executions: [] };
    }

    let executions: FTaskExecutionResult[] = [];
    if (autoExecute && next.outcome === 'AGREED' && next.status === 'ready') {
      const dispatched = await this.dispatchReadyFinalTasks(next);
      executions = dispatched.executions;
    }

    const latest = this.getRecordOrThrow(pipelineId);
    return { pipeline: publicProtocolView(latest), executions };
  }

  async approveOwnerDecisionPipeline(
    pipelineId: string,
    specs: ProtocolTaskSpec[],
    autoExecute = true,
  ): Promise<{ pipeline: CrossDevelopmentRecord; executions: FTaskExecutionResult[] }> {
    const record = this.getRecordOrThrow(pipelineId);
    const next = approveOwnerDecision(record, specs);
    this.store.saveCrossDevelopment(next);
    await this.runner.onOwnerApproved?.(next);

    let executions: FTaskExecutionResult[] = [];
    if (autoExecute) {
      const dispatched = await this.dispatchReadyFinalTasks(next);
      executions = dispatched.executions;
    }

    const latest = this.getRecordOrThrow(pipelineId);
    return { pipeline: publicProtocolView(latest), executions };
  }

  async approveVerificationPipeline(
    pipelineId: string,
    autoExecute = true,
  ): Promise<{ pipeline: CrossDevelopmentRecord; executions: FTaskExecutionResult[] }> {
    const record = this.getRecordOrThrow(pipelineId);
    const next = approveVerification(record);
    this.store.saveCrossDevelopment(next);

    let executions: FTaskExecutionResult[] = [];
    if (autoExecute) {
      const dispatched = await this.dispatchReadyFinalTasks(next);
      executions = dispatched.executions;
    }

    const latest = this.getRecordOrThrow(pipelineId);
    return { pipeline: publicProtocolView(latest), executions };
  }

  async completeFastTrackPipeline(
    pipelineId: string,
    spec: ProtocolTaskSpec,
    autoExecute = true,
  ): Promise<{ pipeline: CrossDevelopmentRecord; executions: FTaskExecutionResult[] }> {
    const record = this.getRecordOrThrow(pipelineId);
    const next = completeFastTrackSpec(record, spec);
    this.store.saveCrossDevelopment(next);

    let executions: FTaskExecutionResult[] = [];
    if (autoExecute) {
      const dispatched = await this.dispatchReadyFinalTasks(next);
      executions = dispatched.executions;
    }

    const latest = this.getRecordOrThrow(pipelineId);
    return { pipeline: publicProtocolView(latest), executions };
  }

  private async defaultProvisionWorktree(params: {
    project: Project;
    record: CrossDevelopmentRecord;
    ftask: FinalTask;
    branch: string;
    worktreePath: string;
  }) {
    const { project, record, branch, worktreePath } = params;
    mkdirSync(this.worktreeRootDir, { recursive: true });
    const originUrl = (await execFileAsync('git', ['-C', project.workspacePath, 'remote', 'get-url', 'origin'], { timeout: 15_000 })).stdout.trim();
    const originRepo = this.extractGithubRepoFn(originUrl);
    const expectedRepo = this.extractGithubRepoFn(project.repoUrl) ?? record.issueRepo;
    if (originRepo && originRepo.toLowerCase() !== expectedRepo.toLowerCase()) {
      throw new CrossDevelopmentError('FTask project origin does not match the target GitHub repository', 409);
    }
    const verifyBaseCommit = () => execFileAsync('git', ['-C', project.workspacePath, 'cat-file', '-e', `${record.baseCommitSha}^{commit}`], { timeout: 15_000 });
    try {
      await verifyBaseCommit();
    } catch {
      await execFileAsync('git', ['-C', project.workspacePath, 'fetch', 'origin', record.baseCommitSha], { timeout: 60_000 });
      await verifyBaseCommit();
    }
    await execFileAsync('git', ['-C', project.workspacePath, 'worktree', 'add', '-b', branch, worktreePath, record.baseCommitSha], { timeout: 60_000 });
  }

  private async defaultCleanupWorktree(params: { project: Project; branch: string; worktreePath: string }) {
    const { project, branch, worktreePath } = params;
    await execFileAsync('git', ['-C', project.workspacePath, 'worktree', 'remove', '--force', worktreePath], { timeout: 30_000 }).catch(() => {});
    await execFileAsync('git', ['-C', project.workspacePath, 'branch', '-D', branch], { timeout: 15_000 }).catch(() => {});
  }

  async executeFTask(pipelineId: string, ftaskId: string): Promise<FTaskExecutionResult> {
    const record = this.getRecordOrThrow(pipelineId);

    // Execution-layer Safety Gate: blocks worktree creation, workspace grants, and coder dispatch before valid FTask
    const ftask = assertFTaskMayExecute(record, ftaskId);

    const owner = this.store.getAgent(ftask.ownerAgentId);
    if (!owner) throw new CrossDevelopmentError(`Unknown FTask owner: ${ftask.ownerAgentId}`, 400);

    const localCoder = owner.provider === 'local-openai' || /local.?coder/i.test(`${owner.id} ${owner.name}`);
    if (localCoder && (!ftask.experimental || process.env.LOCAL_CODER_TOOL_BENCHMARK_PASSED !== 'true')) {
      throw new CrossDevelopmentError('Local-Coder is experimental and requires the tool-call benchmark before execution', 403);
    }
    if (!localCoder && ![record.neonAgentId, record.codexAgentId].includes(owner.id)) {
      throw new CrossDevelopmentError('This protocol version can execute FTasks only with the configured Neon or Codex agent', 403);
    }
    if (!record.projectId) throw new CrossDevelopmentError('FTask execution requires a configured project workspace', 400);
    const project = this.store.getProject(record.projectId);
    if (!project) throw new CrossDevelopmentError('FTask project workspace not found', 404);

    // Acquire atomic claim BEFORE creating any git worktree or writable workspace
    const claimAcquired = this.store.claimCrossDevelopmentExecution(record.id, ftask.id);
    if (!claimAcquired) {
      throw new CrossDevelopmentError('This FTask has already been claimed for execution', 409);
    }

    const token = randomUUID();
    const safePipelineId = record.id.replace(/[^a-z0-9-]/gi, '').slice(0, 30) || 'pipeline';
    const safeFTaskId = ftask.id.replace(/[^a-z0-9-]/gi, '').slice(0, 20) || 'ftask';
    const branch = `ai-office/${safePipelineId}-${safeFTaskId}-${token.slice(0, 8)}`;
    const worktreePath = resolve(this.worktreeRootDir, `${safePipelineId}-${safeFTaskId}-${token}`);
    const worktreeProjectId = `ftask-${token}`;

    let worktreeCreated = false;
    let projectInserted = false;
    let taskAssigned = false;

    try {
      await this.provisionWorktreeFn({ project, record, ftask, branch, worktreePath });
      worktreeCreated = true;

      const worktreeProject: Project = {
        ...project,
        id: worktreeProjectId,
        name: `${project.name} ${ftask.id}`,
        description: `Isolated worktree for ${ftask.id} from pipeline ${record.id}`,
        workspacePath: worktreePath,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      this.store.insertProject(worktreeProject);
      projectInserted = true;

      const latestBeforeAssign = this.getRecordOrThrow(record.id);
      const next: CrossDevelopmentRecord = {
        ...latestBeforeAssign,
        finalTasks: latestBeforeAssign.finalTasks.map(candidate => candidate.id === ftask.id
          ? { ...candidate, status: 'executing' as const, execution: { branch, worktreePath, projectId: worktreeProjectId, taskId: '' } }
          : candidate),
        updatedAt: Date.now(),
      };
      this.store.saveCrossDevelopment(next);

      const prompt = [
        `Execute FTask ${ftask.id}: ${ftask.title}`,
        `Allowed files only: ${ftask.allowedFiles.join(', ')}`,
        `Worktree branch: ${branch}`,
        'Do not modify files outside the allowed list.',
        'Run every listed acceptance command. Each command must exit 0.',
        ...ftask.acceptanceTests.map(test => `- ${test.command} — ${test.description} (expected exit ${test.expectedExitCode})`),
        `Source issue: ${record.issueUrl}`,
        `Base commit: ${record.baseCommitSha}`,
      ].join('\n');

      const task = await this.runner.dispatchFTaskExecution({
        pipelineId: record.id,
        ftask,
        owner,
        branch,
        worktreePath,
        worktreeProjectId,
        prompt,
      });
      taskAssigned = true;

      const latestAfterAssign = this.getRecordOrThrow(record.id);
      const started: CrossDevelopmentRecord = {
        ...latestAfterAssign,
        finalTasks: latestAfterAssign.finalTasks.map(candidate => candidate.id === ftask.id
          ? { ...candidate, status: 'executing' as const, execution: { branch, worktreePath, projectId: worktreeProjectId, taskId: task.id } }
          : candidate),
        updatedAt: Date.now(),
      };
      this.store.saveCrossDevelopment(started);
      return { pipeline: publicProtocolView(started), task, branch, worktreePath };
    } catch (error) {
      if (!taskAssigned) {
        const current = this.store.getCrossDevelopment(record.id) as unknown as CrossDevelopmentRecord | undefined;
        if (current) {
          const rolledBack: CrossDevelopmentRecord = {
            ...current,
            finalTasks: current.finalTasks.map(candidate => candidate.id === ftask.id
              ? { ...candidate, status: 'ready' as const, execution: undefined }
              : candidate),
            updatedAt: Date.now(),
          };
          this.store.saveCrossDevelopment(rolledBack);
        }
        this.store.releaseCrossDevelopmentExecution(record.id, ftask.id);
        if (projectInserted) this.store.deleteProject(worktreeProjectId);
        if (worktreeCreated) await this.cleanupWorktreeFn({ project, branch, worktreePath });
      }
      throw error;
    }
  }

  /**
   * Recover in-flight pipelines after server restart without duplicating already-dispatched work items.
   */
  async recoverPendingPipelines(): Promise<{
    scanned: number;
    dispatchedCrossTasks: string[];
    dispatchedFTasks: string[];
  }> {
    const records = this.store.listCrossDevelopments(200) as unknown as CrossDevelopmentRecord[];
    const dispatchedCrossTasks: string[] = [];
    const dispatchedFTasks: string[] = [];

    for (const record of records) {
      if (record.status === 'initial-review') {
        for (const key of ['N1', 'C1'] as const) {
          if (await this.dispatchCrossTaskIfUnclaimed(record, key)) {
            dispatchedCrossTasks.push(`${record.id}:${key}`);
          }
        }
      } else if (record.status === 'cross-review') {
        for (const key of ['N2', 'C2'] as const) {
          if (await this.dispatchCrossTaskIfUnclaimed(record, key)) {
            dispatchedCrossTasks.push(`${record.id}:${key}`);
          }
        }
      } else if (record.status === 'synthesis') {
        const synthFn = this.runner.autoSynthesize === undefined
          ? (r: CrossDevelopmentRecord) => buildAutoSynthesis(r)
          : this.runner.autoSynthesize;
        const synthesized = synthFn ? await synthFn(record) : null;
        if (synthesized) {
          const res = await this.synthesizePipeline(record.id, synthesized.outcome, synthesized.summary, synthesized.specs);
          for (const exec of res.executions) {
            const matched = res.pipeline.finalTasks.find(t => t.execution?.branch === exec.branch);
            if (matched) dispatchedFTasks.push(`${record.id}:${matched.id}`);
          }
        }
      } else if (record.status === 'ready' && (record.outcome === 'AGREED' || record.ownerApproved)) {
        for (const ftask of record.finalTasks) {
          if (ftask.status !== 'ready') continue;
          try {
            await this.executeFTask(record.id, ftask.id);
            dispatchedFTasks.push(`${record.id}:${ftask.id}`);
          } catch (err) {
            if (err instanceof CrossDevelopmentError && err.statusCode === 409) continue;
            throw err;
          }
        }
      }
    }

    return { scanned: records.length, dispatchedCrossTasks, dispatchedFTasks };
  }
}

export function createCrossDevelopmentRouter(orchestrator: CrossDevelopmentOrchestrator): express.Router {
  const router = express.Router();
  const handle = (fn: (req: Request, res: Response) => unknown) => async (req: Request, res: Response) => {
    try {
      res.json(await fn(req, res));
    } catch (e: any) {
      const status = typeof e?.statusCode === 'number' && e.statusCode >= 400 && e.statusCode < 600 ? e.statusCode : 400;
      res.status(status).json({ error: e?.message ?? String(e) });
    }
  };
  const paramId = (req: Request) => String(req.params.id ?? '');

  router.get('/', handle(() => orchestrator.listPipelines()));

  router.get('/:id', handle(req => orchestrator.getPipeline(paramId(req))));

  router.get('/:id/work-items/:key', handle(req => {
    const token = extractBearerOrHeaderToken(req);
    const claimedAgentId = typeof req.query.agentId === 'string' && req.query.agentId.trim()
      ? req.query.agentId.trim()
      : undefined;
    return orchestrator.getWorkItem(paramId(req), String(req.params.key) as CrossTaskKey, { token, claimedAgentId });
  }));

  router.post('/:id/reviews/:key', handle(async req => {
    const token = extractBearerOrHeaderToken(req);
    const body = req.body ?? {};
    const claimedAgentId = typeof body.reviewerAgentId === 'string' && body.reviewerAgentId.trim()
      ? body.reviewerAgentId.trim()
      : undefined;
    const record = orchestrator.getPipeline(paramId(req));
    const rawProposed = Array.isArray(body.proposedFinalTasks) ? body.proposedFinalTasks : undefined;
    const proposedFinalTasks = rawProposed
      ? rawProposed
        .map((task: unknown) => parseProtocolTaskSpec(task, record.codexAgentId))
        .filter((task: ProtocolTaskSpec | undefined): task is ProtocolTaskSpec => Boolean(task))
      : undefined;
    const result = await orchestrator.submitReview(
      paramId(req),
      String(req.params.key) as CrossTaskKey,
      {
        reviewerAgentId: claimedAgentId,
        missed: String(body.missed ?? ''),
        disagreement: String(body.disagreement ?? ''),
        evidence: String(body.evidence ?? ''),
        finalProposal: String(body.finalProposal ?? ''),
        verdict: body.verdict,
        unresolvedConflicts: Array.isArray(body.unresolvedConflicts) ? body.unresolvedConflicts.map(String) : undefined,
        acceptedPlanId: typeof body.acceptedPlanId === 'string' ? body.acceptedPlanId : undefined,
        proposedFinalTasks,
      },
      { token, claimedAgentId },
    );
    return result.pipeline;
  }));

  router.post('/:id/synthesize', handle(async req => {
    const body = req.body ?? {};
    const record = orchestrator.getPipeline(paramId(req));
    const rawOutcome = body.outcome !== undefined && body.outcome !== null && String(body.outcome).trim() !== ''
      ? String(body.outcome).trim() as SynthesisOutcome
      : undefined;
    const rawTasks = Array.isArray(body.finalTasks) ? body.finalTasks : [];
    const specs = rawTasks
      .map((task: unknown) => parseProtocolTaskSpec(task, record.codexAgentId))
      .filter((task: ProtocolTaskSpec | undefined): task is ProtocolTaskSpec => Boolean(task));
    const autoExecute = body.autoExecute !== false;
    const result = await orchestrator.synthesizePipeline(paramId(req), rawOutcome, String(body.summary ?? ''), specs, autoExecute);
    return result.pipeline;
  }));

  router.post('/:id/owner-approval', handle(async req => {
    const body = req.body ?? {};
    const record = orchestrator.getPipeline(paramId(req));
    const rawTasks = Array.isArray(body.finalTasks) ? body.finalTasks : [];
    const specs = rawTasks
      .map((task: unknown) => parseProtocolTaskSpec(task, record.codexAgentId))
      .filter((task: ProtocolTaskSpec | undefined): task is ProtocolTaskSpec => Boolean(task));
    const autoExecute = body.autoExecute !== false;
    const result = await orchestrator.approveOwnerDecisionPipeline(paramId(req), specs, autoExecute);
    return result.pipeline;
  }));

  router.post('/:id/verification-approval', handle(async req => {
    const autoExecute = req.body?.autoExecute !== false;
    const result = await orchestrator.approveVerificationPipeline(paramId(req), autoExecute);
    return result.pipeline;
  }));

  router.post('/:id/fast-track-spec', handle(async req => {
    const body = req.body ?? {};
    const record = orchestrator.getPipeline(paramId(req));
    const spec = parseProtocolTaskSpec(body.finalTask ?? body, record.codexAgentId);
    if (!spec) throw new CrossDevelopmentError('Fast-Track FTask specification is required', 400);
    const autoExecute = body.autoExecute !== false;
    const result = await orchestrator.completeFastTrackPipeline(paramId(req), spec, autoExecute);
    return result.pipeline;
  }));

  router.post('/:id/ftasks/:ftaskId/execute', handle(async req => {
    return orchestrator.executeFTask(paramId(req), String(req.params.ftaskId ?? ''));
  }));

  return router;
}

/**
 * Standalone SQLite-backed store factory using the exact same schema as `src/db.ts`.
 * Enables crash/restart recovery tests against real SQLite files without mutating the default DB.
 */
export function openSqliteCrossDevelopmentStore(
  dbPath: string,
  opts: { agents: Agent[]; projects: Project[] },
): { store: CrossDevelopmentStore; close: () => void } {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS cross_development (
      id TEXT PRIMARY KEY,
      issue_repo TEXT NOT NULL,
      issue_number INTEGER NOT NULL,
      payload TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS cross_development_issue ON cross_development (issue_repo,issue_number);
    CREATE TABLE IF NOT EXISTS cross_development_execution_claims (
      pipeline_id TEXT NOT NULL,
      ftask_id TEXT NOT NULL,
      claimed_at INTEGER NOT NULL,
      PRIMARY KEY (pipeline_id,ftask_id)
    );
    CREATE TABLE IF NOT EXISTS cross_development_dispatch_claims (
      pipeline_id TEXT NOT NULL,
      task_key TEXT NOT NULL,
      dispatched_at INTEGER NOT NULL,
      PRIMARY KEY (pipeline_id,task_key)
    );
    CREATE TABLE IF NOT EXISTS cross_development_tokens (
      pipeline_id TEXT NOT NULL,
      task_key TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      token_value TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (pipeline_id,task_key)
    );
  `);

  const agentMap = new Map(opts.agents.map(a => [a.id, a]));
  const projectMap = new Map(opts.projects.map(p => [p.id, p]));

  type Row = Record<string, unknown>;
  const store: CrossDevelopmentStore = {
    getCrossDevelopment(id: string) {
      const row = db.prepare('SELECT payload FROM cross_development WHERE id = ?').get(id) as Row | undefined;
      return row ? JSON.parse(String(row.payload)) as Record<string, unknown> : undefined;
    },
    getCrossDevelopmentByIssue(issueRepo: string, issueNumber: number) {
      const row = db.prepare('SELECT payload FROM cross_development WHERE issue_repo = ? AND issue_number = ?').get(issueRepo, issueNumber) as Row | undefined;
      return row ? JSON.parse(String(row.payload)) as Record<string, unknown> : undefined;
    },
    listCrossDevelopments(limit = 100) {
      return (db.prepare('SELECT payload FROM cross_development ORDER BY updated_at DESC LIMIT ?').all(limit) as Row[])
        .map(row => JSON.parse(String(row.payload)) as Record<string, unknown>);
    },
    saveCrossDevelopment(record) {
      db.prepare(`INSERT INTO cross_development (id,issue_repo,issue_number,payload,updated_at) VALUES (?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at`)
        .run(record.id, record.issueRepo, record.issueNumber, JSON.stringify(record), record.updatedAt);
    },
    claimCrossDevelopmentExecution(pipelineId: string, ftaskId: string) {
      const result = db.prepare('INSERT OR IGNORE INTO cross_development_execution_claims (pipeline_id,ftask_id,claimed_at) VALUES (?,?,?)')
        .run(pipelineId, ftaskId, Date.now());
      return result.changes === 1;
    },
    releaseCrossDevelopmentExecution(pipelineId: string, ftaskId: string) {
      db.prepare('DELETE FROM cross_development_execution_claims WHERE pipeline_id = ? AND ftask_id = ?').run(pipelineId, ftaskId);
    },
    claimCrossDevelopmentDispatch(pipelineId: string, taskKey: string) {
      const result = db.prepare('INSERT OR IGNORE INTO cross_development_dispatch_claims (pipeline_id,task_key,dispatched_at) VALUES (?,?,?)')
        .run(pipelineId, taskKey, Date.now());
      return result.changes === 1;
    },
    hasCrossDevelopmentDispatch(pipelineId: string, taskKey: string) {
      return Boolean(db.prepare('SELECT 1 FROM cross_development_dispatch_claims WHERE pipeline_id = ? AND task_key = ?').get(pipelineId, taskKey));
    },
    releaseCrossDevelopmentDispatch(pipelineId: string, taskKey: string) {
      db.prepare('DELETE FROM cross_development_dispatch_claims WHERE pipeline_id = ? AND task_key = ?').run(pipelineId, taskKey);
    },
    saveCrossDevelopmentToken(pipelineId: string, taskKey: string, agentId: string, tokenValue: string) {
      db.prepare(`INSERT INTO cross_development_tokens (pipeline_id,task_key,agent_id,token_value,created_at) VALUES (?,?,?,?,?)
        ON CONFLICT(pipeline_id,task_key) DO UPDATE SET agent_id=excluded.agent_id,token_value=excluded.token_value,created_at=excluded.created_at`)
        .run(pipelineId, taskKey, agentId, tokenValue, Date.now());
    },
    getCrossDevelopmentToken(pipelineId: string, taskKey: string) {
      const row = db.prepare('SELECT token_value FROM cross_development_tokens WHERE pipeline_id = ? AND task_key = ?').get(pipelineId, taskKey) as Row | undefined;
      return row ? String(row.token_value) : undefined;
    },
    deleteCrossDevelopmentToken(pipelineId: string, taskKey: string) {
      db.prepare('DELETE FROM cross_development_tokens WHERE pipeline_id = ? AND task_key = ?').run(pipelineId, taskKey);
    },
    getAgent(id: string) { return agentMap.get(id); },
    getProject(id: string) { return projectMap.get(id); },
    insertProject(p: Project) { projectMap.set(p.id, p); },
    deleteProject(id: string) { projectMap.delete(id); },
  };

  return { store, close: () => db.close() };
}
