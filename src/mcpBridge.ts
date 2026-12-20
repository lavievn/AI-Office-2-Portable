// Built-in Remote MCP Bridge for Petrichor (Streamable HTTP + Legacy SSE, zero extra npm deps).
// Inspired by easy-mcp (MIT), hardened with Petrichor's workspace jail & destructive-command guard,
// plus native Petrichor control tools so ChatGPT / Claude / Gemini (Web & Mobile) can:
//   1. Inspect, edit, test, commit, and open PRs in the active project workspace when CLI agents hit quota.
//   2. Inspect Petrichor status/tasks/errors, assign or retry tasks, and clear cooldowns remotely.
//
// Endpoints (token-gated via /mcp/<token>, Authorization: Bearer <token>, x-mcp-token, or ?token=<token>):
//   POST   /mcp[/:token]   JSON-RPC 2.0 (initialize, notifications/initialized, ping, tools/list, tools/call)
//   GET    /mcp[/:token]   JSON status (plain GET) or legacy SSE stream (Accept: text/event-stream)
//   DELETE /mcp[/:token]   Close MCP session
import { exec, execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { Request, Response, Router } from 'express';
import express from 'express';
import { z } from 'zod';
import type { Office } from './office.ts';
import type { Autopilot } from './autopilot.ts';
import { repo, db } from './db.ts';
import { CommunicationHub, legacyHubPrincipal } from './communicationHub.ts';
import { isDangerousCommand, resolveSafePath } from './tools.ts';
import { recordLocalCoderCommandExit } from './localCoderCommandTracker.ts';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

const MCP_TOKEN_FILE = 'data/.mcp-token';
const COMMAND_TIMEOUT_MS = Number(process.env.COMMAND_TIMEOUT_MS ?? 300_000);

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return /^(1|true|yes|on)$/i.test(raw.trim());
}

function loadOrCreateMcpToken(): string {
  const fromEnv = (process.env.MCP_TOKEN || '').trim();
  if (fromEnv) return fromEnv;
  try {
    if (existsSync(MCP_TOKEN_FILE)) {
      const saved = readFileSync(MCP_TOKEN_FILE, 'utf8').trim();
      if (/^[0-9a-f]{32,}$/i.test(saved)) return saved;
    }
  } catch { /* ignore */ }
  const fresh = randomBytes(24).toString('hex');
  try {
    mkdirSync(dirname(MCP_TOKEN_FILE), { recursive: true });
    writeFileSync(MCP_TOKEN_FILE, `${fresh}\n`, { mode: 0o600 });
  } catch { /* ignore */ }
  return fresh;
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length || ba.length === 0) return false;
  return timingSafeEqual(ba, bb);
}

interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  requiresWrite?: boolean;
  requiresShell?: boolean;
}

const MCP_TOOLS: McpToolDef[] = [
  {name:'office_artifact_register',requiresWrite:true,description:'Snapshot an artifact from an explicitly approved local artifact root. Scoped agent capability required. No arbitrary filesystem access or model wake.',inputSchema:{type:'object',properties:{sender_token:{type:'string'},projectId:{type:'string'},name:{type:'string'},path:{type:'string'},taskId:{type:'string'},workflowId:{type:'string'},revision:{type:'number'},sha:{type:'string'}},required:['sender_token','projectId','name','path']}},
  {name:'office_artifact_external',requiresWrite:true,description:'Register a build card for an approved HTTPS provider. Does not fetch, upload to Drive or change sharing.',inputSchema:{type:'object',properties:{sender_token:{type:'string'},projectId:{type:'string'},name:{type:'string'},externalUrl:{type:'string'},sha:{type:'string'},revision:{type:'number'},buildVersion:{type:'string'},buildTimestamp:{type:'number'},testStatus:{type:'string'},checksum:{type:'string'},size:{type:'number'}},required:['sender_token','projectId','name','externalUrl']}},
  {name:'office_artifact_list',description:'List artifacts within the authenticated agent project scope, optionally by task or workflow.',inputSchema:{type:'object',properties:{sender_token:{type:'string'},projectId:{type:'string'},taskId:{type:'string'},workflowId:{type:'string'}},required:['sender_token']}},
  {name:'office_communication_feed',description:'Read actual communication events with bounded cursor pagination. Zero model calls; no task creation.',inputSchema:{type:'object',properties:{project:{type:'string'},workflow:{type:'string'},task:{type:'string'},after:{type:'string'},before:{type:'string'},limit:{type:'number'},search:{type:'string'},sender:{type:'string'},recipient:{type:'string'}}}},
  {name:'office_communication_send',requiresWrite:true,description:'Persist an agent message without waking any model. Requires a separately provisioned agent capability, which binds sender and project scope. Cannot impersonate Owner or dispatch a task.',inputSchema:{type:'object',properties:{sender_token:{type:'string'},key:{type:'string'},projectId:{type:'string'},recipientIds:{type:'array',items:{type:'string'}},eventType:{type:'string',enum:['INFO','PROGRESS','QUESTION','REQUEST','REVIEW_REQUEST','REVIEW_RESULT','BLOCKER','HANDOVER','DECISION_REQUIRED']},content:{type:'string'},taskId:{type:'string'},workflowId:{type:'string'},revision:{type:'number'},sha:{type:'string'}},required:['sender_token','key','projectId','recipientIds','eventType','content']}},
  {name:'office_communication_inbox',description:'Read durable inbox for the agent identified by a scoped capability. Reading never wakes an agent.',inputSchema:{type:'object',properties:{sender_token:{type:'string'},after:{type:'string'},before:{type:'string'},limit:{type:'number'}},required:['sender_token']}},
  {
    name: 'office_continuous_status',
    description: 'Read persistent Claude continuous-development state, changed-evidence inbox, and Supervisor questions/replies for an explicit project. No polling or model call.',
    inputSchema: { type: 'object', properties: { project_id: { type: 'string' } }, required: ['project_id'] },
  },
  {
    name: 'office_continuous_control', requiresWrite: true,
    description: 'Start/stop event-driven Claude development or answer a Supervisor question. Start requires explicit project_id and config: leadAgentId, reviewerAgentId, agentIds, brief; optional seedTaskIds, expiresAt epoch-ms (max 72h), maxTurns, maxTasks. No merges or Owner acceptance. Stop preserves running tasks.',
    inputSchema: { type: 'object', properties: {
      action: { type: 'string', enum: ['start', 'stop', 'answer'] }, project_id: { type: 'string' },
      config: { type: 'object' }, reason: { type: 'string' }, question_id: { type: 'string' }, answer: { type: 'string' },
    }, required: ['action', 'project_id'] },
  },
  // ---- Petrichor Control Tools ----
  {
    name: 'office_status',
    description: 'Get live Petrichor status: all agents (model, status, cooldown countdown), running/queued counts, quotaHold state, and Autopilot status.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'office_list_tasks',
    description: 'List recent Petrichor tasks with status, assigned agent, title, error, and result preview.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Max tasks to return (default 15, max 50)' },
        status: { type: 'string', description: 'Optional filter: queued | running | done | failed | paused | cancelled' },
      },
    },
  },
  {
    name: 'office_get_task',
    description: 'Inspect full details, prompt, result, error, and recent events for a task by full ID or 8-char prefix.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID or prefix (e.g. b2a2914e)' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'office_route_task',
    description: 'Preview which agent & model tier the Smart Complexity Router recommends for a task (conserves flagship quota by routing light/review/standard work to local or fast tiers).',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short task title' },
        prompt: { type: 'string', description: 'Task description/prompt' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'office_assign_task',
    description: 'Assign a new task to an Petrichor agent, or pass agent_id="auto" to use the Smart Complexity Router.',
    requiresWrite: true,
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Target agent ID (e.g. auto, dev, dev-api, reviewer, researcher, creative, neon)' },
        prompt: { type: 'string', description: 'Detailed task prompt' },
        title: { type: 'string', description: 'Short task title' },
        project_id: { type: 'string', description: 'Optional project ID (defaults to active MCP project)' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'office_retry_task',
    description: 'Retry a failed, paused, or cancelled Petrichor task by ID or prefix.',
    requiresWrite: true,
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID or prefix' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'office_clear_cooldown',
    description: 'Clear quota/error cooldown for one agent ID or "all" to immediately wake queued tasks.',
    requiresWrite: true,
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Agent ID or "all"' },
      },
      required: ['agent_id'],
    },
  },
  {
    name: 'office_worker_inbox',
    description: 'Peer Co-Lead (Antigravity/Neon): inspect tasks waiting for neon AND runnable queued tasks on peer agents (dev, dev-api, pm) available to co-claim/interleave.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'External worker agent ID (default "neon")' },
        include_peer_queues: { type: 'boolean', description: 'Also show queued tasks on Codex/PM peers available to co-claim (default true)' },
      },
    },
  },
  {
    name: 'office_worker_claim',
    description: 'Peer Co-Lead (Antigravity/Neon): claim a waiting task on neon OR co-claim a queued task from Codex (dev/pm) to execute in parallel/interleaved.',
    requiresWrite: true,
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Optional task ID or 8-char prefix (omit to claim next waiting/runnable task automatically)' },
        agent_id: { type: 'string', description: 'External worker agent ID (default "neon")' },
        worker_label: { type: 'string', description: 'Display label (default "Antigravity (Neon)")' },
      },
    },
  },
  {
    name: 'office_worker_progress',
    description: 'Peer Co-Lead (Antigravity/Neon): stream live progress message and modified file list onto the Petrichor Dashboard for a claimed task.',
    requiresWrite: true,
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Claimed task ID or prefix' },
        message: { type: 'string', description: 'Concise progress update' },
        output_files: { type: 'array', items: { type: 'string' }, description: 'Optional list of modified/created workspace file paths' },
      },
      required: ['task_id', 'message'],
    },
  },
  {
    name: 'office_worker_complete',
    description: 'Peer Co-Lead (Antigravity/Neon): complete a claimed task (triggers dependent tasks & GitHub reporting) and optionally hand off the next step directly to a Codex peer (dev/dev-api/pm/reviewer).',
    requiresWrite: true,
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Claimed task ID or prefix' },
        result: { type: 'string', description: 'Concise factual completion report (commit/PR/verification)' },
        status: { type: 'string', description: '"done" (default) or "failed"' },
        output_files: { type: 'array', items: { type: 'string' }, description: 'Optional list of modified/created files' },
        handoff_agent_id: { type: 'string', description: 'Optional peer agent ID (e.g. "dev", "pm", "reviewer") to receive the next interleaved step' },
        handoff_prompt: { type: 'string', description: 'Prompt for the follow-up handoff task (if handoff_agent_id is set)' },
        handoff_title: { type: 'string', description: 'Optional title for the follow-up handoff task' },
      },
      required: ['task_id', 'result'],
    },
  },
  {
    name: 'office_worker_wait',
    description: 'Event-driven long-poll for external workers (neon / neon-cloud / neon-cloud-2): blocks at OS/Node level (0 LLM tokens) until a task/handoff arrives (<1s wake-up) or explicit stop_shift signal is received. No idle cap — if continue_waiting is returned, call office_worker_wait again.',
    inputSchema: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'External worker agent ID (e.g. "neon-cloud", "neon-cloud-2", "neon")' },
        timeout_sec: { type: 'number', description: 'Long-poll window in seconds (default 300, max 540)' },
        include_peer_queues: { type: 'boolean', description: 'Also wake on runnable peer queued tasks (default false)' },
      },
    },
  },
  {
    name: 'office_shift_control',
    description: 'Start, stop, or inspect the active external-worker shift. Calling action="stop" immediately wakes all waiting office_worker_wait calls with {"action":"stop_shift"} so WSL2 workers exit cleanly.',
    requiresWrite: true,
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', description: '"status" | "start" | "stop"' },
        reason: { type: 'string', description: 'Optional reason when stopping the shift' },
      },
      required: ['action'],
    },
  },

  // ---- Project & Workspace Tools (strictly jailed to active project workspace) ----
  {
    name: 'list_projects',
    description: 'List all configured projects in Petrichor and show which project is currently active for MCP workspace tools.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'set_active_project',
    description: 'Switch the active project workspace used by file, git, and shell MCP tools.',
    inputSchema: {
      type: 'object',
      properties: {
        project_id: { type: 'string', description: 'Project ID or project name' },
      },
      required: ['project_id'],
    },
  },
  {
    name: 'list_files',
    description: 'List files and directories inside the active project workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative directory path inside workspace (default ".")' },
      },
    },
  },
  {
    name: 'read_file',
    description: 'Read a text file inside the active project workspace with 1-indexed line numbers.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative file path inside workspace' },
        start_line: { type: 'number', description: 'Optional 1-indexed start line' },
        end_line: { type: 'number', description: 'Optional 1-indexed end line' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a text file inside the active project workspace.',
    requiresWrite: true,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative file path inside workspace' },
        content: { type: 'string', description: 'Full UTF-8 file content' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit_file',
    description: 'Replace an exact substring inside an existing file in the active project workspace.',
    requiresWrite: true,
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative file path inside workspace' },
        target: { type: 'string', description: 'Exact substring to replace' },
        replacement: { type: 'string', description: 'Replacement text' },
      },
      required: ['path', 'target', 'replacement'],
    },
  },
  {
    name: 'search_files',
    description: 'Case-insensitive text search across files in the active project workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Substring to search for' },
        path: { type: 'string', description: 'Optional relative subdirectory (default ".")' },
      },
      required: ['query'],
    },
  },
  {
    name: 'run_command',
    description: 'Execute a shell command inside the active project workspace (destructive commands like force-push/rm -rf / are blocked by safety guard).',
    requiresWrite: true,
    requiresShell: true,
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute in workspace root' },
      },
      required: ['command'],
    },
  },
  {
    name: 'git_status',
    description: 'Show git status and branch in the active project workspace.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'git_diff',
    description: 'Show git diff in the active project workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Optional relative file path' },
      },
    },
  },
  {
    name: 'git_log',
    description: 'Show recent git commits in the active project workspace.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Number of commits (default 10, max 30)' },
      },
    },
  },
  {
    name: 'git_commit',
    description: 'Stage all changes, optionally checkout/create a branch, and commit inside the active project workspace.',
    requiresWrite: true,
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Commit message' },
        branch: { type: 'string', description: 'Optional branch name to create/checkout first' },
      },
      required: ['message'],
    },
  },
  {
    name: 'github_list_issues',
    description: 'List GitHub issues via gh CLI for the active project repository.',
    inputSchema: {
      type: 'object',
      properties: {
        state: { type: 'string', description: 'open | closed | all (default open)' },
        repo: { type: 'string', description: 'Optional owner/repo' },
      },
    },
  },
  {
    name: 'github_comment_issue',
    description: 'Comment on a GitHub issue via gh CLI.',
    requiresWrite: true,
    inputSchema: {
      type: 'object',
      properties: {
        number: { type: 'number', description: 'Issue number' },
        body: { type: 'string', description: 'Markdown comment body' },
        repo: { type: 'string', description: 'Optional owner/repo' },
      },
      required: ['number', 'body'],
    },
  },
  {
    name: 'github_create_pr',
    description: 'Create a GitHub Pull Request via gh CLI (defaults to Draft PR for safety).',
    requiresWrite: true,
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'PR title' },
        body: { type: 'string', description: 'PR description' },
        base: { type: 'string', description: 'Optional base branch' },
        draft: { type: 'boolean', description: 'Create as draft PR (default true)' },
        repo: { type: 'string', description: 'Optional owner/repo' },
      },
      required: ['title', 'body'],
    },
  },
];

export interface McpBridgeCallLog {
  ts: number;
  tool: string;
  ok: boolean;
  ms: number;
}

export class McpBridge {
  private office: Office;
  private autopilot: Autopilot;
  private token: string;
  private enabled: boolean;
  private readOnly: boolean;
  private disableShell: boolean;
  private activeProjectId: string | null = null;
  private tailscaleDns: string | null = null;
  private mcpSessions = new Map<string, { createdAt: number }>();
  private sseSessions = new Map<string, Response>();
  private totalCalls = 0;
  private totalErrors = 0;
  private recentCalls: McpBridgeCallLog[] = [];
  private port: number;

  constructor(office: Office, autopilot: Autopilot, port: number) {
    this.office = office;
    this.autopilot = autopilot;
    this.port = port;
    this.token = loadOrCreateMcpToken();
    this.enabled = envBool('MCP_BRIDGE_ENABLED', true);
    this.readOnly = envBool('MCP_READ_ONLY', false);
    this.disableShell = envBool('MCP_DISABLE_SHELL', false);
    this.activeProjectId = repo.listProjects()[0]?.id ?? null;
    void this.detectTailscaleDns();
  }

  private async detectTailscaleDns() {
    try {
      const { stdout } = await execFileAsync('tailscale', ['status', '--json'], { timeout: 2500 });
      const data: any = JSON.parse(stdout || '{}');
      const dns = String(data?.Self?.DNSName ?? '').replace(/\.$/, '').trim();
      if (dns) this.tailscaleDns = dns;
    } catch {
      // Tailscale CLI optional
    }
  }

  private getActiveProject() {
    const projects = repo.listProjects();
    if (this.activeProjectId) {
      const found = projects.find(p => p.id === this.activeProjectId);
      if (found) return found;
    }
    const first = projects[0] ?? null;
    this.activeProjectId = first?.id ?? null;
    return first;
  }

  private resolveActiveWorkspace(): string {
    const proj = this.getActiveProject();
    const raw = proj?.workspacePath || repo.getSetting('defaultWorkspace') || 'workspaces/demo';
    const full = resolve(raw);
    mkdirSync(full, { recursive: true });
    return full;
  }

  getPublicBase(): string | null {
    const envUrl = (process.env.MCP_PUBLIC_URL || '').trim().replace(/\/+$/, '');
    if (envUrl) return envUrl;
    if (this.tailscaleDns) return `https://${this.tailscaleDns}`;
    return null;
  }

  getInfo() {
    const proj = this.getActiveProject();
    const pubBase = this.getPublicBase();
    const localMcpUrl = `http://127.0.0.1:${this.port}/mcp/${this.token}`;
    const publicMcpUrl = pubBase ? `${pubBase}/mcp/${this.token}` : null;
    return {
      enabled: this.enabled,
      readOnly: this.readOnly,
      disableShell: this.disableShell,
      activeProject: proj ? { id: proj.id, name: proj.name, workspacePath: proj.workspacePath, repoUrl: proj.repoUrl } : null,
      localMcpUrl,
      publicMcpUrl,
      tailscaleDns: this.tailscaleDns,
      funnelCommand: `tailscale funnel --bg --set-path /mcp/ http://127.0.0.1:${this.port}/mcp/`,
      toolsCount: this.visibleTools().length,
      sessions: this.mcpSessions.size + this.sseSessions.size,
      totalCalls: this.totalCalls,
      totalErrors: this.totalErrors,
      recentCalls: this.recentCalls.slice(0, 15),
    };
  }

  /** True if pathname is exactly `/<mcp-token>` (handles reverse proxies that strip `/mcp/`). */
  matchesPathToken(pathname: string): boolean {
    const cleaned = pathname.replace(/^\/+|\/+$/g, '');
    if (!cleaned || cleaned.includes('/')) return false;
    try {
      return safeEqual(decodeURIComponent(cleaned), this.token);
    } catch {
      return false;
    }
  }

  updateSettings(patch: { enabled?: boolean; readOnly?: boolean; disableShell?: boolean; activeProjectId?: string; rotateToken?: boolean }) {
    if (typeof patch.enabled === 'boolean') this.enabled = patch.enabled;
    if (typeof patch.readOnly === 'boolean') this.readOnly = patch.readOnly;
    if (typeof patch.disableShell === 'boolean') this.disableShell = patch.disableShell;
    if (typeof patch.activeProjectId === 'string' && patch.activeProjectId.trim()) {
      const q = patch.activeProjectId.trim().toLowerCase();
      const found = repo.listProjects().find(p => p.id.toLowerCase() === q || p.name.toLowerCase() === q);
      if (!found) throw new Error(`Project not found: ${patch.activeProjectId}`);
      this.activeProjectId = found.id;
    }
    if (patch.rotateToken) {
      this.token = randomBytes(24).toString('hex');
      try {
        mkdirSync(dirname(MCP_TOKEN_FILE), { recursive: true });
        writeFileSync(MCP_TOKEN_FILE, `${this.token}\n`, { mode: 0o600 });
      } catch { /* ignore */ }
    }
    return this.getInfo();
  }

  private visibleTools(): McpToolDef[] {
    return MCP_TOOLS.filter(t => {
      if (this.readOnly && t.requiresWrite) return false;
      if (this.disableShell && t.requiresShell) return false;
      return true;
    });
  }

  get bridgeReadOnly(): boolean {
    return this.readOnly;
  }

  matchesLegacyAuthorization(header: string): boolean {
    const match = /^Bearer +([^\s]+)$/i.exec(header);
    return !!match && safeEqual(match[1], this.token);
  }

  private extractToken(req: Request): string {
    if (req.headers.authorization !== undefined) {
      return /^Bearer +([^\s]+)$/i.exec(req.headers.authorization)?.[1] ?? '';
    }
    const pathTok = typeof req.params?.token === 'string' ? decodeURIComponent(req.params.token) : '';
    if (pathTok) return pathTok;
    const hdr = String(req.headers['x-mcp-token'] || '').trim();
    if (hdr) return hdr;
    const q = typeof req.query.token === 'string' ? req.query.token.trim() : '';
    return q;
  }

  private isAuthorized(req: Request): boolean {
    const provided = this.extractToken(req);
    return Boolean(provided && safeEqual(provided, this.token));
  }

  private findTaskByIdOrPrefix(idOrPrefix: string) {
    const direct = repo.getTask(idOrPrefix);
    if (direct) return direct;
    const p = idOrPrefix.trim().toLowerCase();
    if (!p) return undefined;
    return repo.listTasks(undefined, 200).find(t => t.id.toLowerCase().startsWith(p));
  }

  private async executeMcpTool(name: string, args: Record<string, unknown> = {}): Promise<string> {
    const start = Date.now();
    const def = MCP_TOOLS.find(t => t.name === name);
    if (!def) throw new Error(`Unknown tool: ${name}`);
    if (this.readOnly && def.requiresWrite) throw new Error(`MCP Bridge is in read-only mode — "${name}" is disabled`);
    if (this.disableShell && def.requiresShell) throw new Error(`Shell execution is disabled on MCP Bridge`);

    try {
      const out = await this.runToolImpl(name, args);
      this.recordCall(name, true, Date.now() - start);
      return out;
    } catch (err) {
      this.recordCall(name, false, Date.now() - start);
      throw err;
    }
  }

  private recordCall(tool: string, ok: boolean, ms: number) {
    this.totalCalls++;
    if (!ok) this.totalErrors++;
    this.recentCalls.unshift({ ts: Date.now(), tool, ok, ms });
    if (this.recentCalls.length > 50) this.recentCalls.length = 50;
  }

  private async runToolImpl(name: string, args: Record<string, unknown>): Promise<string> {
    const workspace = this.resolveActiveWorkspace();
    switch (name) {
      case 'office_communication_feed': return JSON.stringify(new CommunicationHub(db).page(args));
      case 'office_artifact_register':
      case 'office_artifact_external':
      case 'office_artifact_list':
      case 'office_communication_inbox':
      case 'office_communication_send': {
        const p=legacyHubPrincipal(String(args.sender_token??''),id=>!!repo.getAgent(id));
        if(!p)throw Error('Scoped agent capability required; shared MCP token cannot assert sender');
        if(name.startsWith('office_artifact_')){
          const store=(this.office as any).hubArtifacts;if(!store)throw Error('Artifact service unavailable');
          if(name==='office_artifact_list')return JSON.stringify(store.list(p,args));
          if(name==='office_artifact_external')return JSON.stringify(store.external(p,args));
          return JSON.stringify(await store.registerLocal(p,args,String(args.path??'')));
        }
        const hub=new CommunicationHub(db);
        if(name==='office_communication_inbox')return JSON.stringify(hub.page({...args,recipient:p.id},p));
        const result=hub.send(p,{...args,action:'notify'});
        if(!result.duplicate)this.office.emit('changed');
        return JSON.stringify(result);
      }
      case 'office_continuous_status': {
        const input = z.object({ project_id: z.string().min(1) }).strict().parse(args);
        return JSON.stringify(this.autopilot.continuous.status(input.project_id));
      }
      case 'office_continuous_control': {
        const input = z.object({ action: z.enum(['start', 'stop', 'answer']), project_id: z.string().min(1),
          config: z.object({ leadAgentId: z.string().min(1), reviewerAgentId: z.string().min(1),
            agentIds: z.array(z.string().min(1)).min(2).max(8), brief: z.string().min(1).max(16000),
            seedTaskIds: z.array(z.string()).max(100).optional(), expiresAt: z.number().int().optional(),
            maxTurns: z.number().int().optional(), maxTasks: z.number().int().optional(),
            usageSince: z.number().int().optional(), maxRecordedTokens: z.number().int().optional(),
            supervisorChat: z.object({ title: z.string().min(1).max(200), threadId: z.string(), url: z.string() }).strict().optional() }).strict().optional(),
          reason: z.string().max(2000).optional(), question_id: z.string().optional(), answer: z.string().max(16000).optional() }).strict().parse(args);
        if (input.action === 'start') {
          if (!input.config) throw new Error('Explicit start config required');
          return JSON.stringify(this.autopilot.continuous.start({ ...input.config, projectId: input.project_id }));
        }
        if (input.action === 'stop') return JSON.stringify(this.autopilot.continuous.stop(input.project_id, input.reason || 'Stopped by authorized operator'));
        return JSON.stringify(this.autopilot.continuous.answer(input.project_id, input.question_id || '', input.answer || ''));
      }
      case 'office_status': {
        const snap = this.office.snapshot();
        const qg = this.office.quotaGuardian.getDashboardSnapshot();
        const poolByAgent = new Map<string, (typeof qg.pools)[number]>();
        for (const p of qg.pools) {
          for (const aid of p.agentIds) poolByAgent.set(aid, p);
        }
        const coordinatorAlerts = qg.pools
          .filter(p => p.state === 'HOLD' || p.state === 'HARD_LIMIT' || p.state === 'AWAITING_VERIFICATION' || p.state === 'CONSERVE' || p.state === 'CAUTION')
          .map(p => ({
            poolId: p.poolId,
            agentIds: p.agentIds,
            state: p.state,
            minRemainingPct: p.minRemainingPct,
            action: (p.state === 'HOLD' || p.state === 'HARD_LIMIT' || p.state === 'AWAITING_VERIFICATION')
              ? 'DO_NOT_DISPATCH_HANDOVER'
              : 'CONSERVE_PREPARE_HANDOVER',
            reason: p.holdReason ?? (p.minRemainingPct !== null ? `Remaining ${p.minRemainingPct}%` : p.state),
            resetAt: p.resetAt,
          }));
        return JSON.stringify({
          activeProject: this.getActiveProject(),
          limits: snap.limits,
          quotaHold: snap.quotaHold,
          quotaGuardian: {
            summary: qg.summary,
            coordinatorAlerts,
            pendingCheckpoints: qg.checkpoints,
            pools: qg.pools.map(p => ({
              poolId: p.poolId,
              agentIds: p.agentIds,
              accountTier: p.accountTier ?? null,
              state: p.state,
              minRemainingPct: p.minRemainingPct,
              windows: p.windows.map(w => ({ windowId: w.windowId, remainingPct: w.remainingPct, resetAt: w.resetAt })),
              holdReason: p.holdReason,
              resetAt: p.resetAt,
              source: p.source,
            })),
          },
          autopilot: this.autopilot.getStatus(),
          agents: snap.agents.map(a => {
            const pool = poolByAgent.get(a.id);
            return {
              id: a.id,
              name: a.name,
              provider: a.provider,
              model: a.model,
              baseUrl: a.baseUrl,
              status: a.status,
              queued: a.queued,
              currentTaskTitle: a.currentTask?.title ?? null,
              cooldownMinLeft: a.cooldownUntil && a.cooldownUntil > Date.now()
                ? Math.ceil((a.cooldownUntil - Date.now()) / 60_000)
                : 0,
              cooldownReason: a.cooldownReason,
              quotaPool: pool?.poolId ?? null,
              quotaState: pool?.state ?? 'UNKNOWN',
              quotaMinPct: pool?.minRemainingPct ?? null,
            };
          }),
        }, null, 2);
      }

      case 'office_list_tasks': {
        const limit = Math.min(50, Math.max(1, Number(args.limit ?? 15)));
        const statusFilter = typeof args.status === 'string' ? args.status.trim().toLowerCase() : '';
        let list = repo.listTasks(undefined, 100);
        if (statusFilter) list = list.filter(t => t.status === statusFilter);
        return JSON.stringify(list.slice(0, limit).map(t => ({
          id: t.id.slice(0, 8),
          fullId: t.id,
          title: t.title,
          agentId: t.agentId,
          status: t.status,
          failoverCount: t.failoverCount ?? 0,
          error: t.error ? t.error.slice(0, 220) : null,
          resultPreview: t.result ? t.result.slice(0, 220) : null,
        })), null, 2);
      }

      case 'office_get_task': {
        const task = this.findTaskByIdOrPrefix(String(args.task_id ?? ''));
        if (!task) throw new Error(`Task not found: ${args.task_id}`);
        const events = repo.listTaskEvents(task.id, 30)
          .slice(-20)
          .map(e => ({ kind: e.kind, text: e.text.slice(0, 400), ts: e.ts }));
        return JSON.stringify({ task, recentEvents: events }, null, 2);
      }

      case 'office_route_task': {
        const prompt = String(args.prompt ?? '').trim();
        if (!prompt) throw new Error('prompt is required');
        const title = typeof args.title === 'string' ? args.title : '';
        return JSON.stringify(this.office.routeTask(title, prompt), null, 2);
      }

      case 'office_assign_task': {
        const agentId = String(args.agent_id ?? 'auto').trim() || 'auto';
        const prompt = String(args.prompt ?? '').trim();
        if (!prompt) throw new Error('prompt is required');
        const projectId = typeof args.project_id === 'string' && args.project_id.trim()
          ? args.project_id.trim()
          : this.getActiveProject()?.id ?? null;
        const t = this.office.assignTask(agentId, prompt, 'mcp-bridge', undefined, [], {
          title: typeof args.title === 'string' ? args.title : undefined,
          projectId,
        });
        return JSON.stringify({ ok: true, id: t.id, agentId: t.agentId, status: t.status, title: t.title }, null, 2);
      }

      case 'office_retry_task': {
        const found = this.findTaskByIdOrPrefix(String(args.task_id ?? ''));
        if (!found) throw new Error(`Task not found: ${args.task_id}`);
        const retried = this.office.retryTask(found.id);
        return JSON.stringify({ ok: true, id: retried.id, agentId: retried.agentId, status: retried.status }, null, 2);
      }

      case 'office_clear_cooldown': {
        const target = String(args.agent_id ?? '').trim();
        if (!target) throw new Error('agent_id is required');
        if (target.toLowerCase() === 'all') {
          for (const a of repo.listAgents()) this.office.clearCooldown(a.id);
          return 'Cleared cooldown for all agents.';
        }
        this.office.clearCooldown(target);
        return `Cleared cooldown for agent "${target}".`;
      }

      case 'office_worker_inbox': {
        const agentId = typeof args.agent_id === 'string' && args.agent_id.trim() ? args.agent_id.trim() : 'neon';
        const includePeers = args.include_peer_queues !== false;
        return JSON.stringify(this.office.getExternalWorkerInbox(agentId, includePeers), null, 2);
      }

      case 'office_worker_claim': {
        const taskId = typeof args.task_id === 'string' && args.task_id.trim() ? args.task_id.trim() : undefined;
        const agentId = typeof args.agent_id === 'string' && args.agent_id.trim() ? args.agent_id.trim() : 'neon';
        const label = typeof args.worker_label === 'string' && args.worker_label.trim() ? args.worker_label.trim() : 'Antigravity (Neon)';
        const res = await this.office.claimExternalWorkerTask(taskId, agentId, label);
        return JSON.stringify(res, null, 2);
      }

      case 'office_worker_progress': {
        const taskId = String(args.task_id ?? '').trim();
        const message = String(args.message ?? '').trim();
        if (!taskId || !message) throw new Error('task_id and message are required');
        const files = Array.isArray(args.output_files) ? args.output_files.map(String) : [];
        return JSON.stringify(this.office.reportExternalWorkerProgress(taskId, message, files), null, 2);
      }

      case 'office_worker_complete': {
        const taskId = String(args.task_id ?? '').trim();
        const result = String(args.result ?? '').trim();
        if (!taskId || !result) throw new Error('task_id and result are required');
        const status = args.status === 'failed' ? 'failed' : 'done';
        const files = Array.isArray(args.output_files) ? args.output_files.map(String) : [];
        const handoffAgentId = typeof args.handoff_agent_id === 'string' && args.handoff_agent_id.trim() ? args.handoff_agent_id.trim() : null;
        const handoffPrompt = typeof args.handoff_prompt === 'string' && args.handoff_prompt.trim() ? args.handoff_prompt.trim() : null;
        const handoffTitle = typeof args.handoff_title === 'string' && args.handoff_title.trim() ? args.handoff_title.trim() : null;
        return JSON.stringify(
          this.office.completeExternalWorkerTask(taskId, {
            result,
            status,
            outputFiles: files,
            handoffAgentId,
            handoffPrompt,
            handoffTitle,
          }),
          null,
          2,
        );
      }

      case 'office_worker_wait': {
        const agentId = typeof args.agent_id === 'string' && args.agent_id.trim() ? args.agent_id.trim() : 'neon';
        const timeoutSec = Number(args.timeout_sec ?? 300);
        const includePeers = args.include_peer_queues === true;
        const res = await this.office.waitForExternalWorkerTask(agentId, timeoutSec, includePeers);
        return JSON.stringify(res, null, 2);
      }

      case 'office_shift_control': {
        const action = String(args.action ?? 'status').trim().toLowerCase();
        const reason = typeof args.reason === 'string' ? args.reason : null;
        if (action === 'stop') return JSON.stringify(this.office.setShiftStopped(true, reason), null, 2);
        if (action === 'start') return JSON.stringify(this.office.setShiftStopped(false, null), null, 2);
        return JSON.stringify(this.office.getShiftStatus(), null, 2);
      }

      case 'list_projects': {
        const active = this.getActiveProject();
        return JSON.stringify({
          activeProjectId: active?.id ?? null,
          projects: repo.listProjects().map(p => ({
            id: p.id,
            name: p.name,
            workspacePath: p.workspacePath,
            repoUrl: p.repoUrl,
          })),
        }, null, 2);
      }

      case 'set_active_project': {
        const info = this.updateSettings({ activeProjectId: String(args.project_id ?? '') });
        return JSON.stringify({ ok: true, activeProject: info.activeProject }, null, 2);
      }

      case 'list_files': {
        const dir = resolveSafePath(workspace, String(args.path ?? '.'));
        if (!existsSync(dir)) throw new Error(`Directory not found: ${args.path ?? '.'}`);
        const entries = readdirSync(dir, { withFileTypes: true })
          .filter(e => e.name !== '.git' && e.name !== 'node_modules')
          .slice(0, 250)
          .map(e => `${e.isDirectory() ? '[DIR] ' : '[FILE]'} ${e.name}`);
        return entries.length ? entries.join('\n') : '(empty directory)';
      }

      case 'read_file': {
        const rel = String(args.path ?? '');
        if (!rel) throw new Error('path is required');
        const full = resolveSafePath(workspace, rel);
        if (!existsSync(full)) throw new Error(`File not found: ${rel}`);
        const st = statSync(full);
        if (st.isDirectory()) throw new Error(`"${rel}" is a directory — use list_files`);
        if (st.size > 512 * 1024) throw new Error(`File too large (${st.size} bytes, limit 512 KB)`);
        const lines = readFileSync(full, 'utf8').split(/\r?\n/);
        const start = Math.max(1, Number(args.start_line ?? 1));
        const end = Math.min(lines.length, Number(args.end_line ?? Math.min(lines.length, start + 299)));
        const body = lines.slice(start - 1, end).map((l, i) => `${start + i}: ${l}`).join('\n');
        return `File: ${relative(workspace, full)} (lines ${start}-${end} of ${lines.length})\n${body}`;
      }

      case 'write_file': {
        const rel = String(args.path ?? '');
        const content = String(args.content ?? '');
        if (!rel) throw new Error('path is required');
        const full = resolveSafePath(workspace, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content, 'utf8');
        return `Wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${relative(workspace, full).replace(/\\/g, '/')}`;
      }

      case 'edit_file': {
        const rel = String(args.path ?? '');
        const target = String(args.target ?? '');
        const replacement = String(args.replacement ?? '');
        if (!rel || !target) throw new Error('path and target are required');
        const full = resolveSafePath(workspace, rel);
        if (!existsSync(full)) throw new Error(`File not found: ${rel}`);
        const cur = readFileSync(full, 'utf8');
        if (!cur.includes(target)) throw new Error(`Target text not found in ${rel}`);
        writeFileSync(full, cur.replace(target, replacement), 'utf8');
        return `Updated ${relative(workspace, full).replace(/\\/g, '/')}`;
      }

      case 'search_files': {
        const query = String(args.query ?? '').toLowerCase();
        if (!query) throw new Error('query is required');
        const root = resolveSafePath(workspace, String(args.path ?? '.'));
        const matches: string[] = [];
        const walk = (dir: string, depth = 0) => {
          if (depth > 5 || matches.length >= 50) return;
          for (const e of readdirSync(dir, { withFileTypes: true })) {
            if (e.name === '.git' || e.name === 'node_modules') continue;
            const p = resolve(dir, e.name);
            if (e.isDirectory()) walk(p, depth + 1);
            else if (statSync(p).size <= 256 * 1024) {
              const lines = readFileSync(p, 'utf8').split(/\r?\n/);
              lines.forEach((line, idx) => {
                if (matches.length < 50 && line.toLowerCase().includes(query)) {
                  matches.push(`${relative(workspace, p)}:${idx + 1}: ${line.trim().slice(0, 160)}`);
                }
              });
            }
          }
        };
        if (existsSync(root)) walk(root);
        return matches.length ? matches.join('\n') : `No matches for "${args.query}"`;
      }

      case 'run_command': {
        const cmd = String(args.command ?? '').trim();
        if (!cmd) throw new Error('command is required');
        const danger = isDangerousCommand(cmd);
        if (danger) throw new Error(`Blocked by safety guard (${danger})`);
        try {
          const { stdout, stderr } = await execAsync(cmd, {
            cwd: workspace,
            timeout: COMMAND_TIMEOUT_MS,
            maxBuffer: 1024 * 1024,
          });
          recordLocalCoderCommandExit(workspace, cmd, 0);
          return `Exit 0\n${stdout}${stderr ? `\nSTDERR:\n${stderr}` : ''}`.trim().slice(0, 12000);
        } catch (e: any) {
          if (typeof e.code === 'number') recordLocalCoderCommandExit(workspace, cmd, e.code);
          return `Command failed (exit ${e.code ?? 'error'}): ${e.message}\n${e.stdout ?? ''}\n${e.stderr ?? ''}`.trim().slice(0, 12000);
        }
      }

      case 'git_status': {
        const { stdout } = await execFileAsync('git', ['status', '-sb'], { cwd: workspace, timeout: 10_000 });
        return stdout.trim() || '(clean)';
      }

      case 'git_diff': {
        const gArgs = ['diff', '--stat'];
        if (args.path) gArgs.push('--', relative(workspace, resolveSafePath(workspace, String(args.path))));
        const { stdout } = await execFileAsync('git', gArgs, { cwd: workspace, timeout: 10_000 });
        return stdout.trim().slice(0, 10000) || '(no diff)';
      }

      case 'git_log': {
        const limit = Math.min(30, Math.max(1, Number(args.limit ?? 10)));
        const { stdout } = await execFileAsync('git', ['log', '-n', String(limit), '--oneline'], { cwd: workspace, timeout: 10_000 });
        return stdout.trim() || '(no commits)';
      }

      case 'git_commit': {
        const message = String(args.message ?? '').trim();
        if (!message) throw new Error('message is required');
        if (args.branch) {
          await execFileAsync('git', ['checkout', '-B', String(args.branch)], { cwd: workspace, timeout: 10_000 });
        }
        await execFileAsync('git', ['add', '-A'], { cwd: workspace, timeout: 10_000 });
        const { stdout } = await execFileAsync('git', ['commit', '-m', message], { cwd: workspace, timeout: 15_000 });
        return stdout.trim();
      }

      case 'github_list_issues': {
        const gArgs = ['issue', 'list', '--state', String(args.state ?? 'open'), '--limit', '20', '--json', 'number,title,state,labels,url'];
        if (args.repo) gArgs.push('-R', String(args.repo));
        const { stdout } = await execFileAsync('gh', gArgs, { cwd: workspace, timeout: 15_000 });
        return stdout.trim() || '[]';
      }

      case 'github_comment_issue': {
        const gArgs = ['issue', 'comment', String(args.number), '--body', String(args.body ?? '')];
        if (args.repo) gArgs.push('-R', String(args.repo));
        const { stdout } = await execFileAsync('gh', gArgs, { cwd: workspace, timeout: 15_000 });
        return stdout.trim() || 'Comment added';
      }

      case 'github_create_pr': {
        const gArgs = ['pr', 'create', '--title', String(args.title ?? ''), '--body', String(args.body ?? '')];
        if (args.draft !== false) gArgs.push('--draft');
        if (args.base) gArgs.push('--base', String(args.base));
        if (args.repo) gArgs.push('-R', String(args.repo));
        const { stdout } = await execFileAsync('gh', gArgs, { cwd: workspace, timeout: 20_000 });
        return stdout.trim();
      }

      default:
        throw new Error(`Unsupported MCP tool: ${name}`);
    }
  }

  private async handleRpc(msg: any): Promise<any | null> {
    const { id, method, params } = msg || {};
    const reply = (result: unknown) => ({ jsonrpc: '2.0', id, result });
    const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });

    switch (method) {
      case 'initialize':
        return reply({
          protocolVersion: params?.protocolVersion || '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'Petrichor MCP Bridge', version: '2.0.0' },
        });
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return null;
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({
          tools: this.visibleTools().map(t => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        });
      case 'tools/call': {
        try {
          const text = await this.executeMcpTool(String(params?.name ?? ''), (params?.arguments as Record<string, unknown>) ?? {});
          return reply({ content: [{ type: 'text', text }], isError: false });
        } catch (err: any) {
          return reply({ content: [{ type: 'text', text: `Error: ${err?.message ?? String(err)}` }], isError: true });
        }
      }
      default:
        return id === undefined ? null : fail(-32601, `Method not found: ${method}`);
    }
  }

  router({ ingressCors = false } = {}): Router {
    const r = express.Router();

    const applyCors = (_req: Request, res: Response) => {
      if (ingressCors) return;
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, DELETE, HEAD');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id, x-mcp-token, mcp-protocol-version, *');
      res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
      res.setHeader('Access-Control-Max-Age', '86400');
    };

    const handleOptions = (req: Request, res: Response) => {
      applyCors(req, res);
      res.status(204).end();
    };

    const handlePost = async (req: Request, res: Response) => {
      applyCors(req, res);
      if (!this.enabled) return res.status(503).json({ error: 'MCP Bridge is disabled' });
      if (!this.isAuthorized(req)) return res.status(401).json({ error: 'Unauthorized MCP token' });

      const parsed = req.body;
      if (!parsed || typeof parsed !== 'object') {
        return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
      const streamId = req.query.sessionId;
      if (streamId !== undefined && (typeof streamId !== 'string' || !this.sseSessions.has(streamId))) {
        return res.status(404).json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'SSE session expired' } });
      }
      const messages = Array.isArray(parsed) ? parsed : [parsed];
      const isInit = messages.some(m => m && m.method === 'initialize');
      let sessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : '';
      if (!isInit && sessionId && !this.mcpSessions.has(sessionId)) {
        return res.status(404).json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'MCP session expired' } });
      }
      if (isInit && !streamId) {
        sessionId = randomBytes(16).toString('hex');
        this.mcpSessions.set(sessionId, { createdAt: Date.now() });
        if (this.mcpSessions.size > 100) {
          const oldest = this.mcpSessions.keys().next().value;
          if (oldest) this.mcpSessions.delete(oldest);
        }
      }

      const outs: any[] = [];
      for (const m of messages) {
        const out = await this.handleRpc(m);
        if (out) outs.push(out);
      }
      if (!outs.length) return res.status(202).end();

      const payload = Array.isArray(parsed) ? outs : outs[0];
      const sseId = typeof streamId === 'string' ? streamId : '';
      const sseRes = sseId ? this.sseSessions.get(sseId) : undefined;
      if (sseRes) {
        sseRes.write(`event: message\ndata: ${JSON.stringify(payload)}\n\n`);
        return res.status(202).end();
      }
      if (sessionId) res.setHeader('Mcp-Session-Id', sessionId);
      return res.status(200).json(payload);
    };

    const handleGet = (req: Request, res: Response) => {
      applyCors(req, res);
      if (!this.enabled) return res.status(503).json({ error: 'MCP Bridge is disabled' });
      if (!this.isAuthorized(req)) return res.status(401).json({ error: 'Unauthorized MCP token' });

      const accept = String(req.headers.accept || '');
      if (!accept.includes('text/event-stream')) {
        return res.status(200).json({
          status: 'online',
          service: 'Petrichor MCP Bridge',
          protocolVersion: '2025-03-26',
          activeProject: this.getActiveProject()?.name ?? null,
          readOnly: this.readOnly,
          toolsCount: this.visibleTools().length,
          tools: this.visibleTools().map(t => t.name),
        });
      }

      if (req.socket) {
        req.socket.setKeepAlive(true, 10_000);
        req.socket.setNoDelay(true);
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      // A same-origin endpoint survives reverse proxies without trusting forwarded host fields.
      const sseId = randomBytes(16).toString('hex');
      const endpointPath = req.headers.authorization || req.headers['x-mcp-token'] ? '/mcp/' : `/mcp/${this.token}`;
      const endpointUri = `${endpointPath}?sessionId=${sseId}`;
      res.write(`: ${' '.repeat(2048)}\n\n`);
      res.write(`event: endpoint\ndata: ${endpointUri}\n\n`);
      this.sseSessions.set(sseId, res);
      const ping = setInterval(() => {
        try { res.write(': ping\n\nevent: ping\ndata: {}\n\n'); } catch { /* ignore */ }
      }, 15_000);
      const cleanup = () => { clearInterval(ping); this.sseSessions.delete(sseId); };
      req.on('close', cleanup);
      res.on('close', cleanup);
    };

    const handleDelete = (req: Request, res: Response) => {
      applyCors(req, res);
      if (!this.isAuthorized(req)) return res.status(401).json({ error: 'Unauthorized MCP token' });
      const sessionId = typeof req.headers['mcp-session-id'] === 'string' ? req.headers['mcp-session-id'] : '';
      if (sessionId) this.mcpSessions.delete(sessionId);
      res.status(200).end();
    };

    // Support both /mcp and /mcp/:token (one-paste link without query string for ChatGPT / Claude Web)
    r.options('/', handleOptions);
    r.options('/:token', handleOptions);
    r.post('/', handlePost);
    r.post('/:token', handlePost);
    r.get('/', handleGet);
    r.get('/:token', handleGet);
    r.delete('/', handleDelete);
    r.delete('/:token', handleDelete);

    return r;
  }
}
