// Real workspace-jailed tool execution engine for AI Office 2.0 tool-calling agents.
// Enforces path sandboxing, agent allowedTools, permissionMode approval gates, and real error reporting.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { exec, execFile } from 'node:child_process';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { AdapterContext, Agent } from './types.ts';
import { callMcpTool, listMcpTools } from './mcp.ts';
import { repo } from './db.ts';
import { getTokenSaverConfig, headTailClip } from './tokenSaver.ts';
import { recordLocalCoderCommandExit } from './localCoderCommandTracker.ts';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

const COMMAND_TIMEOUT_MS = Number(process.env.COMMAND_TIMEOUT_MS ?? 300_000);

export interface ToolDef {
  name: string;
  category: 'read' | 'write' | 'exec' | 'git' | 'github' | 'office' | 'mcp';
  description: string;
  parameters: Record<string, unknown>;
}

export const ALL_TOOLS: ToolDef[] = [
  {
    name: 'list_files',
    category: 'read',
    description: 'List files and directories inside the allowed project workspace. Always pass path: "." for workspace root.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative directory path inside workspace, e.g. "." for root' },
      },
      required: ['path'],
    },
  },
  {
    name: 'read_file',
    category: 'read',
    description: 'Read a text file from the allowed workspace with line numbers.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative path to the file inside workspace' },
        start_line: { type: 'number', description: 'Optional 1-indexed start line' },
        end_line: { type: 'number', description: 'Optional 1-indexed end line' },
      },
      required: ['path'],
    },
  },
  {
    name: 'write_file',
    category: 'write',
    description: 'Create or overwrite a file inside the allowed workspace. Creates parent directories if needed.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative file path inside workspace' },
        content: { type: 'string', description: 'Full content to write to the file' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'edit_file',
    category: 'write',
    description: 'Replace an exact target substring with replacement text in an existing file inside workspace.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative file path inside workspace' },
        target: { type: 'string', description: 'Exact existing text to replace' },
        replacement: { type: 'string', description: 'New replacement text' },
      },
      required: ['path', 'target', 'replacement'],
    },
  },
  {
    name: 'search_files',
    category: 'read',
    description: 'Search for a text substring across files in the workspace.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Text to search for (case-insensitive)' },
        path: { type: 'string', description: 'Optional relative subdirectory (default ".")' },
      },
      required: ['query'],
    },
  },
  {
    name: 'run_command',
    category: 'exec',
    description: 'Execute a shell command inside the allowed workspace directory and return stdout, stderr, and exit code.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to run inside the workspace' },
      },
      required: ['command'],
    },
  },
  {
    name: 'git_status',
    category: 'git',
    description: 'Show git status and current branch in the workspace.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'git_diff',
    category: 'git',
    description: 'Show git diff in the workspace.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Optional relative file path' },
      },
    },
  },
  {
    name: 'git_log',
    category: 'git',
    description: 'Show recent git commits in the workspace.',
    parameters: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'Number of commits (default 10)' },
      },
    },
  },
  {
    name: 'git_commit',
    category: 'write',
    description: 'Stage changes, optionally create/checkout a branch, and commit in the workspace.',
    parameters: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Commit message' },
        branch: { type: 'string', description: 'Optional new branch name to create before committing' },
      },
      required: ['message'],
    },
  },
  {
    name: 'github_list_issues',
    category: 'github',
    description: 'List GitHub issues via official gh CLI (useful for coordinating with Antigravity Neon).',
    parameters: {
      type: 'object',
      properties: {
        repo: { type: 'string', description: 'Optional owner/repo (defaults to workspace repo)' },
        state: { type: 'string', description: 'open | closed | all (default open)' },
      },
    },
  },
  {
    name: 'github_create_issue',
    category: 'write',
    description: 'Create a GitHub issue via official gh CLI.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Issue title' },
        body: { type: 'string', description: 'Issue markdown body' },
        repo: { type: 'string', description: 'Optional owner/repo' },
      },
      required: ['title', 'body'],
    },
  },
  {
    name: 'github_comment_issue',
    category: 'write',
    description: 'Add a comment to a GitHub issue via official gh CLI.',
    parameters: {
      type: 'object',
      properties: {
        number: { type: 'number', description: 'Issue number' },
        body: { type: 'string', description: 'Comment text' },
        repo: { type: 'string', description: 'Optional owner/repo' },
      },
      required: ['number', 'body'],
    },
  },
  {
    name: 'github_create_pr',
    category: 'write',
    description: 'Create a GitHub Pull Request via official gh CLI.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'PR title' },
        body: { type: 'string', description: 'PR description' },
        base: { type: 'string', description: 'Optional base branch (default main)' },
        repo: { type: 'string', description: 'Optional owner/repo' },
      },
      required: ['title', 'body'],
    },
  },
  {
    name: 'list_agents',
    category: 'office',
    description: 'List all AI agents in the office and their current status.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'delegate_task',
    category: 'office',
    description: 'Assign a subtask to another agent in the office.',
    parameters: {
      type: 'object',
      properties: {
        agent_id: { type: 'string', description: 'Target agent ID (e.g. dev, reviewer, researcher)' },
        prompt: { type: 'string', description: 'Clear task instructions for the target agent' },
        title: { type: 'string', description: 'Optional short task title' },
      },
      required: ['agent_id', 'prompt'],
    },
  },
  {
    name: 'get_task_result',
    category: 'office',
    description: 'Check status and output of a delegated task by ID.',
    parameters: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'mcp_list_tools',
    category: 'mcp',
    description: 'List tools exposed by configured MCP servers.',
    parameters: {
      type: 'object',
      properties: {
        server_name: { type: 'string', description: 'Optional MCP server name' },
      },
    },
  },
  {
    name: 'mcp_call_tool',
    category: 'exec',
    description: 'Call a tool on a configured MCP server.',
    parameters: {
      type: 'object',
      properties: {
        server_name: { type: 'string', description: 'Configured MCP server name' },
        tool_name: { type: 'string', description: 'Tool name to call' },
        arguments: { type: 'object', description: 'JSON arguments for the MCP tool' },
      },
      required: ['server_name', 'tool_name'],
    },
  },
];

export const ALL_TOOL_NAMES = ALL_TOOLS.map(t => t.name);

export function getEnabledToolsForAgent(agent: Agent): ToolDef[] {
  const allowed = agent.allowedTools?.length ? new Set(agent.allowedTools) : null;
  const mode = agent.permissionMode ?? 'default';
  const hasMcp = repo.listMcpServers().length > 0;
  return ALL_TOOLS.filter(t => {
    if (allowed && !allowed.has(t.name)) return false;
    if (mode === 'plan' && (t.category === 'write' || t.category === 'exec')) return false;
    if (!hasMcp && (t.name === 'mcp_list_tools' || t.name === 'mcp_call_tool')) return false;
    return true;
  });
}

export function resolveSafePath(workspace: string, relPath = '.'): string {
  const root = resolve(workspace);
  mkdirSync(root, { recursive: true });
  let cleaned = relPath.trim();
  const strippedWs = cleaned.replace(/^\.?[\\/]+workspace[\\/]+/i, '').replace(/^workspace[\\/]+/i, '');
  if (strippedWs !== cleaned && !existsSync(resolve(root, 'workspace'))) {
    cleaned = strippedWs;
  }
  const target = isAbsolute(cleaned) ? resolve(cleaned) : resolve(root, cleaned);
  const rel = relative(root, target);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Access denied: path "${relPath}" escapes allowed workspace "${root}"`);
  }
  return target;
}

const DANGEROUS_CMD_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+(\/|[a-z]:\\|~|\$HOME)(\s|$)/i, reason: 'recursive delete outside workspace' },
  { re: /\b(del|erase|rd|rmdir)\s+.*(\/s|\/q).*([a-z]:\\|\\\\)/i, reason: 'recursive Windows delete on root/drive path' },
  { re: /\b(format|mkfs|diskpart|bcdedit|shutdown|reboot|halt|poweroff)\b/i, reason: 'system-level destructive command' },
  { re: /\bdd\s+if=/i, reason: 'raw block device write' },
  { re: /\bgit\s+push\b[^\n]*(\s--force(\s|$)|\s-f(\s|$)|\s--mirror\b)/i, reason: 'git force push is forbidden' },
  { re: /\bgit\s+reset\s+--hard\s+(origin\/)?(main|master)\b/i, reason: 'hard reset to main/master is forbidden' },
];

export function isDangerousCommand(cmd: string): string | null {
  for (const p of DANGEROUS_CMD_PATTERNS) {
    if (p.re.test(cmd)) return p.reason;
  }
  return null;
}

const ACCEPT_EDITS_AUTO_TOOLS = new Set([
  'write_file',
  'edit_file',
  'git_commit',
  'github_create_pr',
  'github_comment_issue',
  'github_create_issue',
]);

async function checkPermission(agent: Agent, tool: ToolDef, args: Record<string, unknown>, ctx: AdapterContext): Promise<void> {
  const mode = agent.permissionMode ?? 'default';
  if (tool.category === 'read' || tool.category === 'git' || tool.category === 'github' || tool.category === 'office' || tool.category === 'mcp') {
    return;
  }
  if (mode === 'plan') {
    throw new Error(`Permission denied: agent "${agent.id}" is in read-only (plan) mode and cannot run "${tool.name}"`);
  }
  const envAutoApprove = /^(1|true|yes)$/i.test(process.env.AUTO_APPROVE_WORKSPACE_TOOLS ?? '');
  if (mode === 'bypassPermissions' || envAutoApprove) return;
  if (mode === 'acceptEdits' && ACCEPT_EDITS_AUTO_TOOLS.has(tool.name)) {
    return;
  }
  const decision = await ctx.requestPermission(tool.name, args);
  if (!decision.allow) {
    throw new Error(`Permission denied for ${tool.name}: ${decision.reason}`);
  }
}

const IGNORED_DIRS = new Set([
  '.git', 'node_modules', 'Library', 'Temp', 'Obj', 'Logs', 'Build', 'Builds',
  'UserSettings', '.vs', '.idea', 'dist', 'data', '__pycache__',
]);
const BINARY_OR_NOISE_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|tga|psd|wav|mp3|ogg|flac|mp4|mov|webm|ttf|otf|woff2?|zip|7z|tar|gz|dll|exe|pdb|so|dylib|a|lib|asset|unitypackage|fbx|obj|glb|gltf)$/i;

export async function executeTool(
  agent: Agent,
  name: string,
  rawArgs: Record<string, unknown>,
  ctx: AdapterContext,
): Promise<{ ok: boolean; output: string; fatal?: boolean }> {
  if (ctx.signal.aborted) throw new Error('Task cancelled');
  const tool = ALL_TOOLS.find(t => t.name === name);
  if (!tool) {
    return { ok: false, output: `Error: Unknown tool "${name}". Available tools: ${getEnabledToolsForAgent(agent).map(t => t.name).join(', ')}` };
  }
  if (agent.allowedTools?.length && !agent.allowedTools.includes(name)) {
    return { ok: false, output: `Error: Tool "${name}" is not allowed for agent "${agent.id}".` };
  }

  ctx.incrementToolCalls();
  ctx.emit('tool', `Tool ${name}(${JSON.stringify(rawArgs).slice(0, 260)})`, { tool: name, args: rawArgs });
  const tsCfg = getTokenSaverConfig();

  try {
    await checkPermission(agent, tool, rawArgs, ctx);
    const workspace = resolve(ctx.workspace);
    mkdirSync(workspace, { recursive: true });

    switch (name) {
      case 'list_files': {
        const dir = resolveSafePath(workspace, String(rawArgs.path ?? '.'));
        if (!existsSync(dir)) return { ok: false, output: `Error: Directory not found: ${rawArgs.path ?? '.'}` };
        const filtered = readdirSync(dir, { withFileTypes: true })
          .filter(e => !IGNORED_DIRS.has(e.name) && !(tsCfg.enabled && e.name.endsWith('.meta')));
        const maxEntries = tsCfg.enabled ? 80 : 200;
        const entries = filtered
          .slice(0, maxEntries)
          .map(e => `${e.isDirectory() ? '[DIR] ' : '[FILE]'} ${e.name}`);
        const suffix = filtered.length > maxEntries
          ? `\n... (${filtered.length - maxEntries} more entries omitted; pass a narrower subdirectory path)`
          : '';
        return { ok: true, output: entries.length ? `${entries.join('\n')}${suffix}` : '(empty directory)' };
      }

      case 'read_file': {
        const rel = String(rawArgs.path ?? '');
        if (!rel) return { ok: false, output: 'Error: path is required' };
        const full = resolveSafePath(workspace, rel);
        if (!existsSync(full)) {
          const rootEntries = readdirSync(workspace).filter(n => !IGNORED_DIRS.has(n)).slice(0, 30);
          return { ok: false, output: `Error: File not found: ${rel}. Files in workspace root: ${rootEntries.join(', ') || '(empty)'}` };
        }
        const st = statSync(full);
        if (st.isDirectory()) return { ok: false, output: `Error: "${rel}" is a directory, use list_files` };
        if (st.size > 512 * 1024) return { ok: false, output: `Error: File too large (${st.size} bytes, limit 512 KB)` };
        const lines = readFileSync(full, 'utf8').split(/\r?\n/);
        const start = Math.max(1, Number(rawArgs.start_line ?? 1));
        const maxSpan = tsCfg.readMaxLines;
        const requestedEnd = rawArgs.end_line !== undefined ? Number(rawArgs.end_line) : start + maxSpan - 1;
        const end = Math.min(lines.length, Math.max(start, Math.min(requestedEnd, start + maxSpan - 1)));
        const slice = lines.slice(start - 1, end).map((l, i) => `${start + i}: ${l}`).join('\n');
        const moreNote = end < lines.length
          ? `\n[Showing lines ${start}-${end} of ${lines.length}. Pass start_line/end_line if you need another section.]`
          : '';
        const header = `File: ${relative(workspace, full)} (lines ${start}-${end} of ${lines.length})\n`;
        return { ok: true, output: headTailClip(`${header}${slice}${moreNote}`, tsCfg.toolOutputMaxChars) };
      }

      case 'write_file': {
        const rel = String(rawArgs.path ?? '');
        const content = String(rawArgs.content ?? '');
        if (!rel) return { ok: false, output: 'Error: path is required' };
        const full = resolveSafePath(workspace, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content, 'utf8');
        const normRel = relative(workspace, full).replace(/\\/g, '/');
        ctx.recordOutputFile(normRel);
        return { ok: true, output: `Wrote ${Buffer.byteLength(content, 'utf8')} bytes to ${normRel}` };
      }

      case 'edit_file': {
        const rel = String(rawArgs.path ?? '');
        const target = String(rawArgs.target ?? '');
        const replacement = String(rawArgs.replacement ?? '');
        if (!rel || !target) return { ok: false, output: 'Error: path and target are required' };
        const full = resolveSafePath(workspace, rel);
        if (!existsSync(full)) return { ok: false, output: `Error: File not found: ${rel}` };
        const cur = readFileSync(full, 'utf8');
        if (!cur.includes(target)) return { ok: false, output: `Error: Target text not found in ${rel}` };
        const updated = cur.replace(target, replacement);
        writeFileSync(full, updated, 'utf8');
        const normRel = relative(workspace, full).replace(/\\/g, '/');
        ctx.recordOutputFile(normRel);
        return { ok: true, output: `Updated ${normRel}` };
      }

      case 'search_files': {
        const query = String(rawArgs.query ?? '').toLowerCase();
        if (!query) return { ok: false, output: 'Error: query is required' };
        const root = resolveSafePath(workspace, String(rawArgs.path ?? '.'));
        const includeMeta = query.includes('guid') || query.includes('.meta');
        const maxMatches = tsCfg.enabled ? 25 : 40;
        const maxLineChars = tsCfg.enabled ? 120 : 160;
        const matches: string[] = [];
        const walk = (dir: string, depth = 0) => {
          if (depth > 5 || matches.length >= maxMatches) return;
          for (const e of readdirSync(dir, { withFileTypes: true })) {
            if (IGNORED_DIRS.has(e.name)) continue;
            const p = join(dir, e.name);
            if (e.isDirectory()) walk(p, depth + 1);
            else {
              if (!includeMeta && e.name.endsWith('.meta')) continue;
              if (BINARY_OR_NOISE_EXT_RE.test(e.name)) continue;
              if (statSync(p).size <= 256 * 1024) {
                const txt = readFileSync(p, 'utf8');
                const lines = txt.split(/\r?\n/);
                lines.forEach((line, idx) => {
                  if (matches.length < maxMatches && line.toLowerCase().includes(query)) {
                    matches.push(`${relative(workspace, p)}:${idx + 1}: ${line.trim().slice(0, maxLineChars)}`);
                  }
                });
              }
            }
          }
        };
        if (existsSync(root)) walk(root);
        return { ok: true, output: matches.length ? matches.join('\n') : `No matches for "${rawArgs.query}"` };
      }

      case 'run_command': {
        const cmd = String(rawArgs.command ?? '').trim();
        if (!cmd) return { ok: false, output: 'Error: command is required' };
        const danger = isDangerousCommand(cmd);
        if (danger) {
          return { ok: false, output: `Blocked by safety guard (${danger}): ${cmd}` };
        }
        try {
          const { stdout, stderr } = await execAsync(cmd, {
            cwd: workspace,
            timeout: COMMAND_TIMEOUT_MS,
            maxBuffer: 1024 * 1024,
          });
          recordLocalCoderCommandExit(workspace, cmd, 0);
          const combined = `Exit 0\n${stdout}${stderr ? `\nSTDERR:\n${stderr}` : ''}`.trim();
          return { ok: true, output: headTailClip(combined, tsCfg.toolOutputMaxChars) };
        } catch (e: any) {
          if (typeof e.code === 'number') recordLocalCoderCommandExit(workspace, cmd, e.code);
          const out = `Command failed (exit ${e.code ?? 'error'}): ${e.message}\n${e.stdout ?? ''}\n${e.stderr ?? ''}`.trim();
          return { ok: false, output: headTailClip(out, tsCfg.toolOutputMaxChars) };
        }
      }

      case 'git_status': {
        const { stdout } = await execFileAsync('git', ['status', '-sb'], { cwd: workspace, timeout: 10_000 });
        return { ok: true, output: headTailClip(stdout.trim() || '(clean)', tsCfg.toolOutputMaxChars) };
      }

      case 'git_diff': {
        const args = ['diff', '--stat'];
        if (rawArgs.path) args.push('--', relative(workspace, resolveSafePath(workspace, String(rawArgs.path))));
        const { stdout } = await execFileAsync('git', args, { cwd: workspace, timeout: 10_000 });
        return { ok: true, output: headTailClip(stdout.trim() || '(no diff)', tsCfg.toolOutputMaxChars) };
      }

      case 'git_log': {
        const limit = Math.min(30, Math.max(1, Number(rawArgs.limit ?? 10)));
        const { stdout } = await execFileAsync('git', ['log', `-n`, String(limit), '--oneline'], { cwd: workspace, timeout: 10_000 });
        return { ok: true, output: stdout.trim() || '(no commits)' };
      }

      case 'git_commit': {
        const message = String(rawArgs.message ?? '').trim();
        if (!message) return { ok: false, output: 'Error: commit message is required' };
        if (rawArgs.branch) {
          await execFileAsync('git', ['checkout', '-B', String(rawArgs.branch)], { cwd: workspace, timeout: 10_000 });
        }
        await execFileAsync('git', ['add', '-A'], { cwd: workspace, timeout: 10_000 });
        const { stdout } = await execFileAsync('git', ['commit', '-m', message], { cwd: workspace, timeout: 15_000 });
        return { ok: true, output: stdout.trim() };
      }

      case 'github_list_issues': {
        const args = ['issue', 'list', '--state', String(rawArgs.state ?? 'open'), '--limit', '20', '--json', 'number,title,state,author,url'];
        if (rawArgs.repo) args.push('-R', String(rawArgs.repo));
        const { stdout } = await execFileAsync('gh', args, { cwd: workspace, timeout: 15_000 });
        return { ok: true, output: stdout.trim() || '[]' };
      }

      case 'github_create_issue': {
        const args = ['issue', 'create', '--title', String(rawArgs.title ?? ''), '--body', String(rawArgs.body ?? '')];
        if (rawArgs.repo) args.push('-R', String(rawArgs.repo));
        const { stdout } = await execFileAsync('gh', args, { cwd: workspace, timeout: 15_000 });
        return { ok: true, output: stdout.trim() };
      }

      case 'github_comment_issue': {
        const args = ['issue', 'comment', String(rawArgs.number), '--body', String(rawArgs.body ?? '')];
        if (rawArgs.repo) args.push('-R', String(rawArgs.repo));
        const { stdout } = await execFileAsync('gh', args, { cwd: workspace, timeout: 15_000 });
        return { ok: true, output: stdout.trim() || 'Comment added' };
      }

      case 'github_create_pr': {
        const args = ['pr', 'create', '--title', String(rawArgs.title ?? ''), '--body', String(rawArgs.body ?? '')];
        if (rawArgs.base) args.push('--base', String(rawArgs.base));
        if (rawArgs.repo) args.push('-R', String(rawArgs.repo));
        const { stdout } = await execFileAsync('gh', args, { cwd: workspace, timeout: 20_000 });
        return { ok: true, output: stdout.trim() };
      }

      case 'list_agents': {
        const staff = ctx.office.listStaff();
        return { ok: true, output: JSON.stringify(staff, null, 2) };
      }

      case 'delegate_task': {
        const targetId = String(rawArgs.agent_id ?? '').trim();
        const prompt = String(rawArgs.prompt ?? '').trim();
        if (!targetId || !prompt) return { ok: false, output: 'Error: agent_id and prompt are required' };
        const t = ctx.office.assignTask(targetId, prompt, agent.id, ctx.task.id, [], {
          title: rawArgs.title ? String(rawArgs.title) : undefined,
          projectId: ctx.task.projectId,
        });
        return { ok: true, output: JSON.stringify({ task_id: t.id, agent_id: t.agentId, status: t.status }) };
      }

      case 'get_task_result': {
        const t = ctx.office.getTask(String(rawArgs.task_id ?? ''));
        if (!t) return { ok: false, output: `Task "${rawArgs.task_id}" not found` };
        return {
          ok: true,
          output: JSON.stringify({
            id: t.id,
            agentId: t.agentId,
            status: t.status,
            result: t.result,
            error: t.error,
            outputFiles: t.outputFiles,
          }, null, 2),
        };
      }

      case 'mcp_list_tools': {
        const list = await listMcpTools(rawArgs.server_name ? String(rawArgs.server_name) : undefined);
        return { ok: true, output: JSON.stringify(list, null, 2) };
      }

      case 'mcp_call_tool': {
        const out = await callMcpTool(
          String(rawArgs.server_name ?? ''),
          String(rawArgs.tool_name ?? ''),
          (rawArgs.arguments as Record<string, unknown>) ?? {},
        );
        return { ok: true, output: out.slice(0, 8000) };
      }

      default:
        return { ok: false, output: `Unsupported tool: ${name}` };
    }
  } catch (e: any) {
    const msg = e?.message ?? String(e);
    ctx.emit('error', `Tool ${name} error: ${msg}`);
    return { ok: false, output: `Error: ${msg}` };
  }
}
