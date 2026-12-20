// Persistent SQLite storage using Node 22 built-in node:sqlite (zero native compilation)
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, existsSync, readdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type {
  Agent, Department, McpServerConfig, ModelTotals, OfficeEvent,
  Project, TaskRecord, UsageRecord,
} from './types.ts';
import { applyNhangPromptPrefix } from './nhangPolicy.ts';

// Keep Hub records out of legacy snapshots, task logs and log pruning.
// Hub history is projected through its own identity and visibility checks.
const legacyEventFilter = "CASE WHEN kind='system' AND json_valid(data) THEN json_type(data,'$.hub.key') IS NULL ELSE 1 END";
const DB_PATH = process.env.DB_PATH ?? 'data/office.db';
mkdirSync(dirname(DB_PATH), { recursive: true });
export const db = new DatabaseSync(DB_PATH);

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = OFF;

CREATE TABLE IF NOT EXISTS departments (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  color TEXT NOT NULL,
  x REAL NOT NULL,
  z REAL NOT NULL,
  w REAL NOT NULL,
  d REAL NOT NULL,
  style TEXT
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  workspace_path TEXT NOT NULL,
  repo_url TEXT,
  docs TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  department_id TEXT NOT NULL,
  project_id TEXT,
  provider TEXT NOT NULL,
  model TEXT,
  base_url TEXT,
  cwd TEXT,
  system_prompt TEXT,
  permission_mode TEXT,
  allowed_tools TEXT,
  max_steps INTEGER,
  max_cost_usd REAL,
  session_id TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  title TEXT,
  project_id TEXT,
  agent_id TEXT NOT NULL,
  from_agent_id TEXT,
  parent_task_id TEXT,
  depends_on TEXT,
  reviewer_agent_id TEXT,
  review_task_id TEXT,
  depth INTEGER NOT NULL DEFAULT 0,
  prompt TEXT NOT NULL,
  attachments TEXT,
  status TEXT NOT NULL,
  result TEXT,
  error TEXT,
  output_files TEXT,
  tool_calls INTEGER NOT NULL DEFAULT 0,
  accepted TEXT NOT NULL DEFAULT 'pending',
  acceptance_note TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  resumes INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL,
  task_id TEXT,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  data TEXT
);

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

CREATE TABLE IF NOT EXISTS chat_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  ts INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id TEXT NOT NULL,
  task_id TEXT,
  ts INTEGER NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  input INTEGER NOT NULL DEFAULT 0,
  output INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0,
  cache_write INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL,
  cost_source TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS usage_baseline (
  session_id TEXT PRIMARY KEY,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mcp_servers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  transport TEXT NOT NULL,
  command TEXT,
  args TEXT,
  url TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_events_agent ON events(agent_id, id);
CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id, id);
CREATE INDEX IF NOT EXISTS idx_tasks_agent ON tasks(agent_id, created_at);
CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project_id, created_at);
CREATE INDEX IF NOT EXISTS idx_chat_agent ON chat_messages(agent_id, id);
CREATE INDEX IF NOT EXISTS idx_usage_ts ON usage(ts);
CREATE INDEX IF NOT EXISTS idx_usage_agent ON usage(agent_id, ts);
`);

// Safe forward migrations for DBs created by older versions
function ensureColumns(table: string, defs: Array<[string, string]>) {
  const existing = new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(c => c.name));
  for (const [col, def] of defs) {
    if (!existing.has(col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  }
}

ensureColumns('departments', [['style', 'TEXT']]);
ensureColumns('agents', [
  ['project_id', 'TEXT'],
  ['base_url', 'TEXT'],
  ['allowed_tools', 'TEXT'],
  ['max_steps', 'INTEGER'],
  ['max_cost_usd', 'REAL'],
  ['input_price_per_1m', 'REAL'],
  ['output_price_per_1m', 'REAL'],
  ['fallback_agent_id', 'TEXT'],
]);
ensureColumns('tasks', [
  ['title', 'TEXT'],
  ['project_id', 'TEXT'],
  ['depends_on', 'TEXT'],
  ['reviewer_agent_id', 'TEXT'],
  ['review_task_id', 'TEXT'],
  ['attachments', 'TEXT'],
  ['error', 'TEXT'],
  ['output_files', 'TEXT'],
  ['tool_calls', 'INTEGER NOT NULL DEFAULT 0'],
  ['accepted', "TEXT NOT NULL DEFAULT 'pending'"],
  ['acceptance_note', 'TEXT'],
  ['started_at', 'INTEGER'],
  ['resumes', 'INTEGER NOT NULL DEFAULT 0'],
  ['failover_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['failover_history', 'TEXT'],
  ['original_agent_id', 'TEXT'],
  ['needs_review', 'INTEGER NOT NULL DEFAULT 0'],
  ['review_reason', 'TEXT'],
]);
ensureColumns('events', [['task_id', 'TEXT']]);

type Row = Record<string, any>;

const parseJson = (v: unknown) => {
  try { return v ? JSON.parse(String(v)) : null; }
  catch { return null; }
};

const toDept = (r: Row): Department => ({
  id: r.id, name: r.name, color: r.color, x: r.x, z: r.z, w: r.w, d: r.d,
  style: parseJson(r.style),
});

const toProject = (r: Row): Project => ({
  id: r.id,
  name: r.name,
  description: r.description ?? '',
  workspacePath: r.workspace_path,
  repoUrl: r.repo_url ?? null,
  docs: r.docs ?? null,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const toAgent = (r: Row): Agent => ({
  id: r.id,
  name: r.name,
  role: r.role ?? '',
  departmentId: r.department_id,
  projectId: r.project_id ?? null,
  provider: r.provider,
  model: r.model ?? null,
  baseUrl: r.base_url ?? null,
  cwd: r.cwd ?? null,
  systemPrompt: r.system_prompt ?? null,
  permissionMode: r.permission_mode ?? 'default',
  allowedTools: parseJson(r.allowed_tools),
  maxSteps: r.max_steps ?? null,
  maxCostUsd: r.max_cost_usd ?? null,
  inputPricePer1M: r.input_price_per_1m ?? null,
  outputPricePer1M: r.output_price_per_1m ?? null,
  fallbackAgentId: r.fallback_agent_id ?? null,
  sessionId: r.session_id ?? null,
  createdAt: r.created_at,
});

const toTask = (r: Row): TaskRecord => ({
  id: r.id,
  title: r.title ?? null,
  projectId: r.project_id ?? null,
  agentId: r.agent_id,
  fromAgentId: r.from_agent_id ?? null,
  parentTaskId: r.parent_task_id ?? null,
  dependsOn: r.depends_on ?? null,
  reviewerAgentId: r.reviewer_agent_id ?? null,
  reviewTaskId: r.review_task_id ?? null,
  depth: r.depth ?? 0,
  prompt: r.prompt,
  attachments: parseJson(r.attachments) ?? undefined,
  status: r.status,
  result: r.result ?? null,
  error: r.error ?? null,
  outputFiles: parseJson(r.output_files) ?? [],
  toolCalls: r.tool_calls ?? 0,
  accepted: r.accepted ?? 'pending',
  acceptanceNote: r.acceptance_note ?? null,
  createdAt: r.created_at,
  startedAt: r.started_at ?? null,
  finishedAt: r.finished_at ?? null,
  resumes: r.resumes ?? 0,
  failoverCount: r.failover_count ?? 0,
  failoverHistory: parseJson(r.failover_history) ?? [],
  originalAgentId: r.original_agent_id ?? null,
  needsReview: Boolean(r.needs_review),
  reviewReason: r.review_reason ?? null,
});

const toEvent = (r: Row): OfficeEvent => ({
  id: r.id,
  agentId: r.agent_id,
  taskId: r.task_id ?? null,
  ts: r.ts,
  kind: r.kind,
  text: r.text,
  data: parseJson(r.data) ?? undefined,
});

const toMcp = (r: Row): McpServerConfig => ({
  id: r.id,
  name: r.name,
  transport: r.transport,
  command: r.command ?? null,
  args: parseJson(r.args) ?? [],
  url: r.url ?? null,
  enabled: Boolean(r.enabled),
  createdAt: r.created_at,
});

export const repo = {
  getDispatchReceipt(key: string): { fingerprint: string; taskId: string } | null {
    const raw = repo.getSetting(`task-dispatch:${key}`);
    return raw ? JSON.parse(raw) : null;
  },
  insertTaskOnce(t: TaskRecord, key: string, fingerprint: string): void {
    db.exec('SAVEPOINT dispatch_insert');
    try {
      if (repo.getDispatchReceipt(key)) throw new Error('Dispatch receipt already exists');
      repo.insertTask(t);
      repo.setSetting(`task-dispatch:${key}`, JSON.stringify({ fingerprint, taskId: t.id }));
      db.exec('RELEASE dispatch_insert');
    } catch (error) { db.exec('ROLLBACK TO dispatch_insert; RELEASE dispatch_insert'); throw error; }
  },
  // ---- Departments
  listDepartments: () => (db.prepare('SELECT * FROM departments ORDER BY rowid').all() as Row[]).map(toDept),
  upsertDepartment(d: Department) {
    db.prepare(`INSERT INTO departments (id,name,color,x,z,w,d,style) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,color=excluded.color,x=excluded.x,z=excluded.z,w=excluded.w,d=excluded.d,style=excluded.style`)
      .run(d.id, d.name, d.color, d.x, d.z, d.w, d.d, d.style ? JSON.stringify(d.style) : null);
  },

  // ---- Projects
  listProjects: () => (db.prepare('SELECT * FROM projects ORDER BY created_at DESC').all() as Row[]).map(toProject),
  getProject(id: string) {
    const r = db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Row | undefined;
    return r ? toProject(r) : undefined;
  },
  insertProject(p: Project) {
    db.prepare(`INSERT INTO projects (id,name,description,workspace_path,repo_url,docs,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?)`)
      .run(p.id, p.name, p.description, p.workspacePath, p.repoUrl ?? null, p.docs ?? null, p.createdAt, p.updatedAt);
  },
  updateProject(p: Project) {
    db.prepare(`UPDATE projects SET name=?,description=?,workspace_path=?,repo_url=?,docs=?,updated_at=? WHERE id=?`)
      .run(p.name, p.description, p.workspacePath, p.repoUrl ?? null, p.docs ?? null, p.updatedAt, p.id);
  },
  deleteProject(id: string) {
    db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  },

  // ---- Agents
  listAgents: () => (db.prepare('SELECT * FROM agents ORDER BY created_at').all() as Row[]).map(toAgent),
  getAgent(id: string) {
    const r = db.prepare('SELECT * FROM agents WHERE id = ?').get(id) as Row | undefined;
    return r ? toAgent(r) : undefined;
  },
  insertAgent(a: Agent) {
    db.prepare(`INSERT INTO agents (id,name,role,department_id,project_id,provider,model,base_url,cwd,system_prompt,permission_mode,allowed_tools,max_steps,max_cost_usd,input_price_per_1m,output_price_per_1m,fallback_agent_id,session_id,created_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(
        a.id, a.name, a.role, a.departmentId, a.projectId ?? null, a.provider,
        a.model ?? null, a.baseUrl ?? null, a.cwd ?? null, a.systemPrompt ?? null,
        a.permissionMode ?? 'default', a.allowedTools ? JSON.stringify(a.allowedTools) : null,
        a.maxSteps ?? null, a.maxCostUsd ?? null, a.inputPricePer1M ?? null, a.outputPricePer1M ?? null,
        a.fallbackAgentId ?? null, a.sessionId ?? null, a.createdAt,
      );
  },
  updateAgent(a: Agent) {
    db.prepare(`UPDATE agents SET name=?,role=?,department_id=?,project_id=?,provider=?,model=?,base_url=?,cwd=?,system_prompt=?,permission_mode=?,allowed_tools=?,max_steps=?,max_cost_usd=?,input_price_per_1m=?,output_price_per_1m=?,fallback_agent_id=?,session_id=? WHERE id=?`)
      .run(
        a.name, a.role, a.departmentId, a.projectId ?? null, a.provider,
        a.model ?? null, a.baseUrl ?? null, a.cwd ?? null, a.systemPrompt ?? null,
        a.permissionMode ?? 'default', a.allowedTools ? JSON.stringify(a.allowedTools) : null,
        a.maxSteps ?? null, a.maxCostUsd ?? null, a.inputPricePer1M ?? null, a.outputPricePer1M ?? null,
        a.fallbackAgentId ?? null, a.sessionId ?? null, a.id,
      );
  },
  setSessionId(agentId: string, sessionId: string) {
    db.prepare('UPDATE agents SET session_id = ? WHERE id = ?').run(sessionId, agentId);
  },
  deleteAgent(id: string) {
    db.prepare('DELETE FROM agents WHERE id = ?').run(id);
    db.prepare('DELETE FROM chat_messages WHERE agent_id = ?').run(id);
  },

  // ---- Tasks
  insertTask(t: TaskRecord) {
    if (t.agentId === 'nhang' && t.status !== 'done') {
      t.prompt = applyNhangPromptPrefix(t.agentId, t.prompt);
    }
    db.prepare(`INSERT INTO tasks (id,title,project_id,agent_id,from_agent_id,parent_task_id,depends_on,reviewer_agent_id,review_task_id,depth,prompt,attachments,status,result,error,output_files,tool_calls,accepted,acceptance_note,created_at,started_at,finished_at,resumes,failover_count,failover_history,original_agent_id,needs_review,review_reason)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(
        t.id, t.title ?? null, t.projectId ?? null, t.agentId, t.fromAgentId ?? null,
        t.parentTaskId ?? null, t.dependsOn ?? null, t.reviewerAgentId ?? null, t.reviewTaskId ?? null,
        t.depth, t.prompt, t.attachments?.length ? JSON.stringify(t.attachments) : null,
        t.status, t.result ?? null, t.error ?? null,
        t.outputFiles?.length ? JSON.stringify(t.outputFiles) : null,
        t.toolCalls ?? 0, t.accepted ?? 'pending', t.acceptanceNote ?? null,
        t.createdAt, t.startedAt ?? null, t.finishedAt ?? null, t.resumes ?? 0,
        t.failoverCount ?? 0, t.failoverHistory?.length ? JSON.stringify(t.failoverHistory) : null,
        t.originalAgentId ?? t.agentId, t.needsReview ? 1 : 0, t.reviewReason ?? null,
      );
  },
  updateTask(t: TaskRecord) {
    if (t.agentId === 'nhang' && t.status !== 'done') {
      t.prompt = applyNhangPromptPrefix(t.agentId, t.prompt);
      db.prepare(`UPDATE tasks SET agent_id=?,prompt=?,status=?,result=?,error=?,output_files=?,tool_calls=?,review_task_id=?,accepted=?,acceptance_note=?,started_at=?,finished_at=?,resumes=?,failover_count=?,failover_history=?,original_agent_id=?,needs_review=?,review_reason=? WHERE id=?`)
        .run(
          t.agentId, t.prompt, t.status, t.result ?? null, t.error ?? null,
          t.outputFiles?.length ? JSON.stringify(t.outputFiles) : null,
          t.toolCalls ?? 0, t.reviewTaskId ?? null, t.accepted ?? 'pending',
          t.acceptanceNote ?? null, t.startedAt ?? null, t.finishedAt ?? null, t.resumes ?? 0,
          t.failoverCount ?? 0, t.failoverHistory?.length ? JSON.stringify(t.failoverHistory) : null,
          t.originalAgentId ?? null, t.needsReview ? 1 : 0, t.reviewReason ?? null, t.id,
        );
      return;
    }
    db.prepare(`UPDATE tasks SET agent_id=?,status=?,result=?,error=?,output_files=?,tool_calls=?,review_task_id=?,accepted=?,acceptance_note=?,started_at=?,finished_at=?,resumes=?,failover_count=?,failover_history=?,original_agent_id=?,needs_review=?,review_reason=? WHERE id=?`)
      .run(
        t.agentId, t.status, t.result ?? null, t.error ?? null,
        t.outputFiles?.length ? JSON.stringify(t.outputFiles) : null,
        t.toolCalls ?? 0, t.reviewTaskId ?? null, t.accepted ?? 'pending',
        t.acceptanceNote ?? null, t.startedAt ?? null, t.finishedAt ?? null, t.resumes ?? 0,
        t.failoverCount ?? 0, t.failoverHistory?.length ? JSON.stringify(t.failoverHistory) : null,
        t.originalAgentId ?? null, t.needsReview ? 1 : 0, t.reviewReason ?? null, t.id,
      );
  },
  getTask(id: string) {
    const r = db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as Row | undefined;
    return r ? toTask(r) : undefined;
  },
  listTasks(filter?: { agentId?: string; projectId?: string; status?: string }, limit = 100) {
    const clauses: string[] = [];
    const params: any[] = [];
    if (filter?.agentId) { clauses.push('agent_id = ?'); params.push(filter.agentId); }
    if (filter?.projectId) { clauses.push('project_id = ?'); params.push(filter.projectId); }
    if (filter?.status) { clauses.push('status = ?'); params.push(filter.status); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    params.push(limit);
    return (db.prepare(`SELECT * FROM tasks ${where} ORDER BY created_at DESC LIMIT ?`).all(...params) as Row[]).map(toTask);
  },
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
  saveCrossDevelopment(record: { id: string; issueRepo: string; issueNumber: number; updatedAt: number }) {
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
    const row = db.prepare('SELECT 1 FROM cross_development_dispatch_claims WHERE pipeline_id = ? AND task_key = ?').get(pipelineId, taskKey);
    return Boolean(row);
  },
  releaseCrossDevelopmentDispatch(pipelineId: string, taskKey: string) {
    db.prepare('DELETE FROM cross_development_dispatch_claims WHERE pipeline_id = ? AND task_key = ?').run(pipelineId, taskKey);
  },
  saveCrossDevelopmentToken(pipelineId: string, taskKey: string, agentId: string, tokenValue: string) {
    db.prepare(`INSERT INTO cross_development_tokens (pipeline_id,task_key,agent_id,token_value,created_at) VALUES (?,?,?,?,?)
      ON CONFLICT(pipeline_id,task_key) DO UPDATE SET agent_id=excluded.agent_id,token_value=excluded.token_value,created_at=excluded.created_at`)
      .run(pipelineId, taskKey, agentId, tokenValue, Date.now());
  },
  getCrossDevelopmentToken(pipelineId: string, taskKey: string): string | undefined {
    const row = db.prepare('SELECT token_value FROM cross_development_tokens WHERE pipeline_id = ? AND task_key = ?').get(pipelineId, taskKey) as Row | undefined;
    return row ? String(row.token_value) : undefined;
  },
  deleteCrossDevelopmentToken(pipelineId: string, taskKey: string) {
    db.prepare('DELETE FROM cross_development_tokens WHERE pipeline_id = ? AND task_key = ?').run(pipelineId, taskKey);
  },
  interruptedTasks() {
    return (db.prepare(`SELECT * FROM tasks WHERE status IN ('queued','running') ORDER BY created_at`).all() as Row[]).map(toTask);
  },

  // ---- Events
  insertEvent(e: OfficeEvent) {
    const r = db.prepare('INSERT INTO events (agent_id,task_id,ts,kind,text,data) VALUES (?,?,?,?,?,?)')
      .run(e.agentId, e.taskId ?? null, e.ts, e.kind, e.text, e.data !== undefined ? JSON.stringify(e.data) : null);
    return Number(r.lastInsertRowid);
  },
  listEvents(agentId: string, limit = 200) {
    const rows = db.prepare(`SELECT * FROM events WHERE agent_id = ? AND ${legacyEventFilter} ORDER BY id DESC LIMIT ?`).all(agentId, limit) as Row[];
    return rows.reverse().map(toEvent);
  },
  listTaskEvents(taskId: string, limit = 300) {
    const rows = db.prepare(`SELECT * FROM events WHERE task_id = ? AND ${legacyEventFilter} ORDER BY id ASC LIMIT ?`).all(taskId, limit) as Row[];
    return rows.map(toEvent);
  },
  recentEvents(limit = 40) {
    const rows = db.prepare(`SELECT * FROM events WHERE ${legacyEventFilter} ORDER BY id DESC LIMIT ?`).all(limit) as Row[];
    return rows.reverse().map(toEvent);
  },

  // ---- Chat history
  addChat(agentId: string, role: 'user' | 'assistant', content: string) {
    db.prepare('INSERT INTO chat_messages (agent_id,role,content,ts) VALUES (?,?,?,?)').run(agentId, role, content, Date.now());
  },
  chatHistory(agentId: string, limit = 20): Array<{ role: 'user' | 'assistant'; content: string }> {
    const rows = db.prepare('SELECT role, content FROM chat_messages WHERE agent_id = ? ORDER BY id DESC LIMIT ?').all(agentId, limit) as Row[];
    return rows.reverse().map(r => ({ role: r.role, content: r.content }));
  },
  clearChat(agentId: string) {
    db.prepare('DELETE FROM chat_messages WHERE agent_id = ?').run(agentId);
  },

  // ---- Usage & Cost
  insertUsage(agentId: string, taskId: string | undefined, provider: string, u: UsageRecord) {
    db.prepare(`INSERT INTO usage (agent_id,task_id,ts,provider,model,input,output,cache_read,cache_write,cost_usd,cost_source)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .run(agentId, taskId ?? null, Date.now(), provider, u.model, u.input, u.output, u.cacheRead, u.cacheWrite, u.costUsd, u.costSource);
  },
  usageSummary(since: number) {
    return (db.prepare(`
      SELECT agent_id AS agentId, provider, model,
             SUM(input) AS input, SUM(output) AS output,
             SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite,
             SUM(COALESCE(cost_usd,0)) AS costUsd,
             SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END) AS unpriced,
             SUM(CASE WHEN cost_source = 'reported' THEN 1 ELSE 0 END) AS reported,
             COUNT(*) AS tasks
      FROM usage WHERE ts >= ?
      GROUP BY agent_id, provider, model
      ORDER BY costUsd DESC, (input + output) DESC
    `).all(since) as Row[]);
  },
  usageByDay(since: number) {
    return (db.prepare(`
      SELECT strftime('%Y-%m-%d', ts/1000, 'unixepoch', 'localtime') AS day,
             SUM(input) AS input, SUM(output) AS output,
             SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite,
             SUM(COALESCE(cost_usd,0)) AS costUsd, COUNT(*) AS tasks
      FROM usage WHERE ts >= ? GROUP BY day ORDER BY day
    `).all(since) as Row[]);
  },
  agentCostSince(agentId: string, since: number): number {
    const r = db.prepare('SELECT SUM(COALESCE(cost_usd,0)) AS total FROM usage WHERE agent_id = ? AND ts >= ?').get(agentId, since) as Row | undefined;
    return Number(r?.total ?? 0);
  },
  getBaseline(sessionId: string): Record<string, ModelTotals> | undefined {
    const r = db.prepare('SELECT data FROM usage_baseline WHERE session_id = ?').get(sessionId) as Row | undefined;
    return r ? parseJson(r.data) ?? undefined : undefined;
  },
  setBaseline(sessionId: string, totals: Record<string, ModelTotals>) {
    db.prepare(`INSERT INTO usage_baseline (session_id,data,updated_at) VALUES (?,?,?)
      ON CONFLICT(session_id) DO UPDATE SET data=excluded.data,updated_at=excluded.updated_at`)
      .run(sessionId, JSON.stringify(totals), Date.now());
  },

  // ---- MCP Servers
  listMcpServers: () => (db.prepare('SELECT * FROM mcp_servers ORDER BY created_at').all() as Row[]).map(toMcp),
  getMcpServer(nameOrId: string) {
    const r = db.prepare('SELECT * FROM mcp_servers WHERE id = ? OR name = ?').get(nameOrId, nameOrId) as Row | undefined;
    return r ? toMcp(r) : undefined;
  },
  upsertMcpServer(s: McpServerConfig) {
    db.prepare(`INSERT INTO mcp_servers (id,name,transport,command,args,url,enabled,created_at) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET name=excluded.name,transport=excluded.transport,command=excluded.command,args=excluded.args,url=excluded.url,enabled=excluded.enabled`)
      .run(s.id, s.name, s.transport, s.command ?? null, JSON.stringify(s.args ?? []), s.url ?? null, s.enabled ? 1 : 0, s.createdAt);
  },
  deleteMcpServer(id: string) {
    db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id);
  },

  // ---- Runtime Settings (non-secret)
  getSettings(): Record<string, string> {
    const rows = db.prepare('SELECT key, value FROM settings').all() as Row[];
    const out: Record<string, string> = {};
    for (const r of rows) out[r.key] = r.value;
    return out;
  },
  getSetting(key: string): string | undefined {
    const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as Row | undefined;
    return r?.value;
  },
  setSetting(key: string, value: string) {
    db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, value);
  },

  // ---- Housekeeping
  pruneEvents(keep = 2000) {
    let removed = 0;
    const agents = db.prepare('SELECT DISTINCT agent_id FROM events').all() as Array<{ agent_id: string }>;
    for (const { agent_id } of agents) {
      const r = db.prepare(`DELETE FROM events WHERE agent_id = ? AND ${legacyEventFilter} AND id NOT IN (SELECT id FROM events WHERE agent_id = ? AND ${legacyEventFilter} ORDER BY id DESC LIMIT ?)`).run(agent_id, agent_id, keep);
      removed += Number(r.changes);
    }
    return removed;
  },
  backup(keepDays = 7) {
    const dir = join(dirname(DB_PATH), 'backups');
    mkdirSync(dir, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    const dest = join(dir, `office-${day}.db`);
    if (existsSync(dest)) return null;
    db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
    const files = readdirSync(dir).filter(f => f.startsWith('office-') && f.endsWith('.db')).sort();
    while (files.length > keepDays) {
      try { unlinkSync(join(dir, files.shift()!)); } catch {}
    }
    return dest;
  },
};
