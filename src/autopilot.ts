// Autonomous Autopilot & Notification Controller for AI Office 2.0.
// Features:
//   1. Auto GitHub Issue Reporter: comments results/errors & updates labels (`office-done` / `office-failed`)
//      for every task dispatched from a GitHub Issue (triggers native GitHub Mobile push notifications).
//   2. Optional Phone Push Notifications: supports ntfy.sh, Discord webhook, Telegram Bot, or generic JSON webhook.
//   3. GitHub `ready-for-office` Auto-Poller: automatically dispatches newly queued GitHub Issues without human clicks.
//   4. Self-Healing Supervisor Recovery: when a task still fails after all failover hops, spawns at most ONE
//      bounded `[Autopilot Recovery]` decision task on a healthy Supervisor agent (Codex/PM) with strict loop guards.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Office } from './office.ts';
import { repo } from './db.ts';
import { continuousTaskState } from './continuousPolicy.ts';
import { ContinuousDevelopment } from './continuousDevelopment.ts';
import type { Agent, TaskRecord } from './types.ts';
import { fetchAllExternalClaims, isIssueClaimedExternally } from './externalClaims.ts';

const execFileAsync = promisify(execFile);

export interface AutopilotConfig {
  enabled: boolean;
  githubReport: boolean;
  autoPollGithub: boolean;
  autoRecover: boolean;
  pollSec: number;
  supervisorAgentId: string;
}

export interface AutopilotAction {
  ts: number;
  kind: 'github-report' | 'github-poll' | 'notify' | 'supervisor-recovery';
  summary: string;
  ok: boolean;
}

export interface SourceGithubIssue {
  repo: string;
  number: number;
  url: string;
}

export function parseSourceGithubIssue(prompt: string): SourceGithubIssue | null {
  const m = prompt.match(/\[Source GitHub Dispatch Issue:\s*#(\d+)\s*[—–-]\s*(https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/\d+)\]/i);
  if (!m) return null;
  return {
    number: Number(m[1]),
    url: m[2],
    repo: m[3],
  };
}

export function extractPrUrls(text: string): string[] {
  const matches = text.match(/https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/g) ?? [];
  return [...new Set(matches)];
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return /^(1|true|yes|on)$/i.test(raw.trim());
}

export class Autopilot {
  readonly continuous: ContinuousDevelopment;
  private office: Office;
  private dispatchFn: (targetRepo: string, issueNumber: number) => Promise<unknown>;
  private extractRepoFn: (url?: string | null) => string | null;
  private config: AutopilotConfig;
  private pollTimer?: NodeJS.Timeout;
  private polling = false;
  private lastPollAt: number | null = null;
  private lastPollError: string | null = null;
  private dispatchingIssues = new Set<string>();
  private recoveredTaskIds = new Set<string>();
  private recentActions: AutopilotAction[] = [];

  constructor(
    office: Office,
    opts: {
      dispatchIssue: (targetRepo: string, issueNumber: number) => Promise<unknown>;
      extractGithubRepo: (url?: string | null) => string | null;
    },
  ) {
    this.office = office;
    this.continuous = new ContinuousDevelopment(office);
    this.dispatchFn = opts.dispatchIssue;
    this.extractRepoFn = opts.extractGithubRepo;

    const masterEnabled = envBool('AUTOPILOT_ENABLED', false);
    this.config = {
      enabled: masterEnabled,
      githubReport: envBool('AUTOPILOT_GITHUB_REPORT', true),
      autoPollGithub: envBool('AUTOPILOT_POLL_GITHUB', masterEnabled),
      autoRecover: envBool('AUTOPILOT_SUPERVISOR', masterEnabled),
      pollSec: Math.max(20, Number(process.env.AUTOPILOT_POLL_SEC ?? 60)),
      supervisorAgentId: (process.env.AUTOPILOT_SUPERVISOR_AGENT || 'dev').trim(),
    };

    this.office.on('task-failover', (ev: { task: TaskRecord; fromAgent: Agent; toAgent: Agent; reason: string; kind: string }) => {
      void this.onTaskFailover(ev);
    });
    this.office.on('task-finished', (ev: { task: TaskRecord; agent: Agent }) => {
      void this.onTaskFinished(ev);
    });

    this.restartPollTimer();
  }

  private record(kind: AutopilotAction['kind'], summary: string, ok = true) {
    this.recentActions.unshift({ ts: Date.now(), kind, summary, ok });
    if (this.recentActions.length > 40) this.recentActions.length = 40;
  }

  getStatus() {
    const channels: string[] = [];
    if (this.config.githubReport) channels.push('github-issue');
    if (process.env.NOTIFY_WEBHOOK_URL) channels.push('webhook');
    if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) channels.push('telegram');
    return {
      ...this.config,
      continuous: this.continuous.summary(),
      channels,
      lastPollAt: this.lastPollAt,
      lastPollError: this.lastPollError,
      recoveredCount: this.recoveredTaskIds.size,
      recentActions: this.recentActions.slice(0, 15),
    };
  }

  updateConfig(patch: Partial<AutopilotConfig>) {
    if (patch.enabled !== undefined) {
      this.config.enabled = Boolean(patch.enabled);
      if (patch.autoPollGithub === undefined) this.config.autoPollGithub = this.config.enabled;
      if (patch.autoRecover === undefined) this.config.autoRecover = this.config.enabled;
    }
    if (patch.githubReport !== undefined) this.config.githubReport = Boolean(patch.githubReport);
    if (patch.autoPollGithub !== undefined) this.config.autoPollGithub = Boolean(patch.autoPollGithub);
    if (patch.autoRecover !== undefined) this.config.autoRecover = Boolean(patch.autoRecover);
    if (patch.pollSec !== undefined && Number.isFinite(Number(patch.pollSec))) {
      this.config.pollSec = Math.max(20, Number(patch.pollSec));
    }
    if (patch.supervisorAgentId !== undefined && patch.supervisorAgentId.trim()) {
      this.config.supervisorAgentId = patch.supervisorAgentId.trim();
    }
    this.restartPollTimer();
    return this.getStatus();
  }

  private restartPollTimer() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (!this.config.autoPollGithub) return;
    const ms = this.config.pollSec * 1000;
    this.pollTimer = setInterval(() => { void this.pollReadyIssues(); }, ms).unref();
    // Run an initial check shortly after startup/toggle
    setTimeout(() => { void this.pollReadyIssues(); }, 4000).unref();
  }

  async pollReadyIssues(): Promise<{ dispatched: number; errors: string[] }> {
    if (this.polling) return { dispatched: 0, errors: [] };
    this.polling = true;
    let dispatched = 0;
    const errors: string[] = [];
    try {
      await fetchAllExternalClaims(true).catch(() => {});
      const repos = [...new Set(
        repo.listProjects()
          .map(p => this.extractRepoFn(p.repoUrl))
          .filter((r): r is string => Boolean(r)),
      )];
      for (const targetRepo of repos) {
        try {
          const { stdout } = await execFileAsync(
            'gh',
            ['issue', 'list', '-R', targetRepo, '--state', 'open', '--label', 'ready-for-office', '--limit', '10', '--json', 'number,title'],
            { timeout: 15_000 },
          );
          const issues: Array<{ number: number; title: string }> = JSON.parse(stdout || '[]');
          issues.sort((a, b) => a.number - b.number);
          for (const iss of issues) {
            const extClaim = isIssueClaimedExternally(targetRepo, iss.number, iss.title);
            if (extClaim) {
              this.record('github-poll', `Skipped ${targetRepo}#${iss.number} — actively claimed by ${extClaim.ownerLabel} (${extClaim.id})`);
              continue;
            }
            const key = `${targetRepo}#${iss.number}`;
            if (this.dispatchingIssues.has(key)) continue;
            this.dispatchingIssues.add(key);
            try {
              await this.dispatchFn(targetRepo, iss.number);
              dispatched++;
              this.record('github-poll', `Auto-dispatched ${key}: ${iss.title}`);
            } catch (e: any) {
              const msg = `${key}: ${e?.message ?? String(e)}`;
              errors.push(msg);
              this.record('github-poll', `Dispatch failed ${msg}`, false);
            } finally {
              setTimeout(() => this.dispatchingIssues.delete(key), 30_000).unref();
            }
          }
        } catch (e: any) {
          errors.push(`${targetRepo}: ${e?.message ?? String(e)}`);
        }
      }
      this.lastPollAt = Date.now();
      this.lastPollError = errors.length ? errors[0] : null;
    } finally {
      this.polling = false;
    }
    return { dispatched, errors };
  }

  private async onTaskFailover(ev: { task: TaskRecord; fromAgent: Agent; toAgent: Agent; reason: string; kind: string }) {
    const title = ev.task.title || ev.task.id.slice(0, 8);
    await this.notify(
      `AI Office Failover: ${title}`,
      `${ev.fromAgent.id} -> ${ev.toAgent.id} (${ev.kind}): ${ev.reason.slice(0, 180)}`,
      'failover',
    );
  }

  private async onTaskFinished(ev: { task: TaskRecord; agent: Agent }) {
    const { task, agent } = ev;
    if (task.status === 'cancelled') return;

    const title = task.title || task.id.slice(0, 8);
    const srcIssue = parseSourceGithubIssue(task.prompt);
    let recoveryTask: TaskRecord | null = null;

    if (task.status === 'failed' && this.config.autoRecover && !continuousTaskState(task)) {
      recoveryTask = this.maybeSpawnSupervisorRecovery(task, agent, srcIssue);
    }

    if (srcIssue && this.config.githubReport) {
      await this.reportTaskToGithub(task, agent, srcIssue, recoveryTask);
    }

    const prs = extractPrUrls(task.result ?? '');
    const statusIcon = task.status === 'done' ? 'DONE' : 'FAILED';
    const body = task.status === 'done'
      ? `Agent: ${agent.id}${prs.length ? `\nPR: ${prs[0]}` : ''}\n${(task.result ?? '').slice(0, 220)}`
      : `Agent: ${agent.id}\nError: ${(task.error ?? 'Unknown error').slice(0, 220)}${recoveryTask ? `\nAuto-recovery spawned on ${recoveryTask.agentId} (${recoveryTask.id.slice(0, 8)})` : ''}`;
    await this.notify(`AI Office [${statusIcon}]: ${title}`, body, task.status);
  }

  private pickHealthySupervisor(failedAgentId: string): Agent | null {
    const preferred = [this.config.supervisorAgentId, 'dev', 'pm', 'dev-api'].filter(Boolean);
    const seen = new Set<string>();
    for (const id of preferred) {
      if (seen.has(id)) continue;
      seen.add(id);
      const a = repo.getAgent(id);
      if (!a || a.provider === 'observer' || a.permissionMode === 'plan') continue;
      if (this.office.getCooldown(a.id)) continue;
      // Prefer a different agent from the one that just failed if available
      if (a.id !== failedAgentId) return a;
    }
    // Second pass: allow preferred supervisor even if it was the same agent as long as not in cooldown
    const fallbackSup = repo.getAgent(this.config.supervisorAgentId);
    if (fallbackSup && fallbackSup.provider !== 'observer' && fallbackSup.permissionMode !== 'plan' && !this.office.getCooldown(fallbackSup.id)) {
      return fallbackSup;
    }
    return null;
  }

  private maybeSpawnSupervisorRecovery(task: TaskRecord, failedAgent: Agent, srcIssue: SourceGithubIssue | null): TaskRecord | null {
    if (task.title?.startsWith('[Autopilot Recovery]')) return null;
    if ((task.depth ?? 0) >= 2) return null;
    if (this.recoveredTaskIds.has(task.id)) return null;
    if (/token budget|cost limit|budget guard/i.test(task.error ?? '')) {
      this.record('supervisor-recovery', `Skipped recovery for ${task.id.slice(0, 8)}: stopped by token/cost budget guard`, false);
      return null;
    }

    const supervisor = this.pickHealthySupervisor(failedAgent.id);
    if (!supervisor) {
      this.record('supervisor-recovery', `Skipped recovery for ${task.id.slice(0, 8)}: no healthy supervisor available`, false);
      return null;
    }

    this.recoveredTaskIds.add(task.id);
    const failoverTrail = [...(task.failoverHistory ?? []), failedAgent.id].join(' -> ');
    const recoveryPrompt = [
      `[AI Office 2.0 Autonomous Supervisor Recovery]`,
      `Task "${task.title || task.id.slice(0, 8)}" failed after failover chain: ${failoverTrail}.`,
      `Error:\n${(task.error ?? 'Unknown error').slice(0, 1200)}`,
      srcIssue ? `Source GitHub Issue: #${srcIssue.number} (${srcIssue.url})` : '',
      `Original Task Prompt:\n${task.prompt}`,
      `---`,
      `Decision Protocol (Autonomous Mode):`,
      `1. First inspect git status, worktrees, branches, and any partial progress in the workspace.`,
      `2. If the failure is fixable locally (e.g. tool/API error on previous agent, branch/worktree state, build/test fix), resolve it and complete the original task cleanly (commit + Draft PR if requested).`,
      `3. If genuinely blocked by a missing human decision, missing secret, or external outage, DO NOT loop or force-push — instead comment clearly on the GitHub issue (if linked) with label/note "needs-human" explaining the exact blocker and stop cleanly.`,
    ].filter(Boolean).join('\n\n');

    try {
      const rec = this.office.assignTask(supervisor.id, recoveryPrompt, failedAgent.id, task.id, [], {
        title: `[Autopilot Recovery] ${task.title || task.id.slice(0, 8)}`,
        projectId: task.projectId,
        reviewerAgentId: task.reviewerAgentId,
      });
      this.office.emitEvent(
        supervisor.id,
        'task',
        `🤖 Autopilot spawned recovery task ${rec.id.slice(0, 8)} for failed task ${task.id.slice(0, 8)}`,
        { sourceTaskId: task.id, recoveryTaskId: rec.id },
        rec.id,
      );
      this.record('supervisor-recovery', `Spawned ${rec.id.slice(0, 8)} on ${supervisor.id} for failed task ${task.id.slice(0, 8)}`);
      return rec;
    } catch (e: any) {
      this.record('supervisor-recovery', `Failed to spawn recovery: ${e?.message ?? String(e)}`, false);
      return null;
    }
  }

  private async reportTaskToGithub(
    task: TaskRecord,
    agent: Agent,
    src: SourceGithubIssue,
    recoveryTask: TaskRecord | null,
  ) {
    const durationSec = task.startedAt && task.finishedAt
      ? Math.max(1, Math.round((task.finishedAt - task.startedAt) / 1000))
      : null;
    const failoverTrail = task.failoverHistory?.length
      ? `${task.failoverHistory.join(' -> ')} -> ${agent.id}`
      : agent.id;
    const prs = extractPrUrls(task.result ?? '');

    const lines = [
      `## AI Office 2.0 Report — ${task.status === 'done' ? '✅ Completed' : '❌ Failed'}`,
      task.needsReview ? `> 🚨 **NEEDS DIRECT REVIEW:** ${task.reviewReason || 'Technical/escalation issue requiring human review.'}` : '',
      `- **Task:** \`${task.id.slice(0, 8)}\` (${task.title || 'Untitled'})`,
      `- **Agent / Chain:** \`${failoverTrail}\`${durationSec ? ` · **Duration:** ${durationSec}s` : ''}`,
      prs.length ? `- **Pull Request(s):** ${prs.join(', ')}` : '',
      task.status === 'done'
        ? `\n### Summary\n${(task.result ?? '(no output)').slice(0, 1800)}`
        : `\n### Error\n\`\`\`\n${(task.error ?? 'Unknown error').slice(0, 1200)}\n\`\`\``,
      recoveryTask
        ? `\n> 🤖 **Autopilot Recovery:** Spawned autonomous recovery task \`${recoveryTask.id.slice(0, 8)}\` on \`${recoveryTask.agentId}\`.`
        : '',
    ].filter(Boolean).join('\n');

    const addLabel = task.status === 'done' ? 'office-done' : 'office-failed';
    const labelColor = task.status === 'done' ? '0E8A16' : 'B60205';
    try {
      await execFileAsync('gh', ['label', 'create', addLabel, '-R', src.repo, '--color', labelColor, '--force'], { timeout: 10_000 }).catch(() => {});
      if (task.needsReview) {
        await execFileAsync('gh', ['label', 'create', 'needs-human-review', '-R', src.repo, '--color', 'D93F0B', '--force'], { timeout: 10_000 }).catch(() => {});
      }
      const editArgs = ['issue', 'edit', String(src.number), '-R', src.repo, '--remove-label', 'in-office', '--add-label', addLabel];
      if (task.needsReview) editArgs.push('--add-label', 'needs-human-review');
      await execFileAsync('gh', editArgs, { timeout: 15_000 }).catch(() => {});
      await execFileAsync(
        'gh',
        ['issue', 'comment', String(src.number), '-R', src.repo, '--body', lines],
        { timeout: 15_000 },
      );
      this.record('github-report', `Reported ${task.status} to ${src.repo}#${src.number}`);
    } catch (e: any) {
      this.record('github-report', `Failed reporting to ${src.repo}#${src.number}: ${e?.message ?? String(e)}`, false);
    }
  }

  async notify(title: string, message: string, event: string): Promise<void> {
    const webhookUrl = (process.env.NOTIFY_WEBHOOK_URL || '').trim();
    const tgToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
    const tgChat = (process.env.TELEGRAM_CHAT_ID || '').trim();

    if (webhookUrl) {
      try {
        const isDiscord = /discord(app)?\.com\/api\/webhooks\//i.test(webhookUrl);
        const isNtfy = /ntfy\.sh\/|\/ntfy\b/i.test(webhookUrl);
        const res = await fetch(webhookUrl, {
          method: 'POST',
          headers: isNtfy
            ? { Title: title.slice(0, 120), Tags: event === 'failed' ? 'warning' : 'robot' }
            : { 'Content-Type': 'application/json' },
          body: isNtfy
            ? message
            : isDiscord
              ? JSON.stringify({ content: `**${title}**\n${message}`.slice(0, 1900) })
              : JSON.stringify({ title, message, event, ts: Date.now() }),
          signal: AbortSignal.timeout(8000),
        });
        this.record('notify', `Webhook (${res.status}): ${title}`, res.ok);
      } catch (e: any) {
        this.record('notify', `Webhook error: ${e?.message ?? String(e)}`, false);
      }
    }

    if (tgToken && tgChat) {
      try {
        const res = await fetch(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: tgChat,
            text: `${title}\n\n${message}`.slice(0, 3900),
            disable_web_page_preview: true,
          }),
          signal: AbortSignal.timeout(8000),
        });
        this.record('notify', `Telegram (${res.status}): ${title}`, res.ok);
      } catch (e: any) {
        this.record('notify', `Telegram error: ${e?.message ?? String(e)}`, false);
      }
    }
  }
}
