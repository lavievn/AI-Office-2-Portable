// Shared domain types for AI Office 2.0 (extended from linhvvn/ai-office MIT)

export type Provider =
  | 'local-openai'    // LM Studio, llama.cpp GGUF server, vLLM, or any OpenAI-compatible local endpoint (with real tools)
  | 'ollama'          // Ollama local OpenAI-compatible endpoint (with real tools)
  | 'gemini'          // Google Gemini API (GEMINI_API_KEY) with real workspace tools
  | 'openai-agent'    // OpenAI API (OPENAI_API_KEY) with real workspace tools
  | 'anthropic-agent' // Anthropic API (ANTHROPIC_API_KEY) with real workspace tools
  | 'claude-code'     // Official Claude Code CLI via @anthropic-ai/claude-agent-sdk
  | 'codex'           // Official OpenAI Codex CLI via @openai/codex-sdk
  | 'muse'            // Meta Muse Code CLI (`muse exec --json`)
  | 'anthropic-chat'  // Anthropic Messages API (chat-only)
  | 'openai-chat'     // OpenAI Responses API (chat-only)
  | 'external-worker' // Peer co-lead agent (e.g. Antigravity / Neon) claiming & completing tasks via MCP Bridge / REST
  | 'observer';       // Passive observer for existing Claude Code / Codex CLI sessions

export type AgentStatus = 'idle' | 'queued' | 'working' | 'waiting' | 'error' | 'offline';
export type PermissionMode = 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions';
export type DeptShape = 'zone' | 'lounge' | 'room' | 'cafe' | 'game';
export type ScreenTheme = 'code' | 'design' | 'charts' | 'media' | 'video' | 'docs';

export interface DeptStyle {
  shape?: DeptShape;
  screenTheme?: ScreenTheme;
  label?: string;
  seed?: number;
}

export interface Department {
  id: string;
  name: string;
  color: string;
  x: number;
  z: number;
  w: number;
  d: number;
  style?: DeptStyle | null;
}

export interface Project {
  id: string;
  name: string;
  description: string;
  workspacePath: string;
  repoUrl?: string | null;
  docs?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface McpServerConfig {
  id: string;
  name: string;
  transport: 'stdio' | 'http';
  command?: string | null;
  args?: string[];
  url?: string | null;
  enabled: boolean;
  createdAt: number;
}

export interface Agent {
  id: string;
  name: string;
  role: string;
  personality?: string;
  personaId?: string;
  departmentId: string;
  projectId?: string | null;
  provider: Provider;
  model?: string | null;
  baseUrl?: string | null;
  cwd?: string | null;
  systemPrompt?: string | null;
  permissionMode?: PermissionMode | null;
  allowedTools?: string[] | null;
  maxSteps?: number | null;
  maxCostUsd?: number | null;
  inputPricePer1M?: number | null;
  outputPricePer1M?: number | null;
  fallbackAgentId?: string | null;
  sessionId?: string | null;
  createdAt: number;
}

export interface Attachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  path: string;
}

export type TaskStatus = 'queued' | 'paused' | 'running' | 'done' | 'failed' | 'cancelled';
export type AcceptanceStatus = 'pending' | 'approved' | 'rejected';

export interface TaskRecord {
  id: string;
  title?: string | null;
  projectId?: string | null;
  agentId: string;
  fromAgentId?: string | null;
  parentTaskId?: string | null;
  dependsOn?: string | null;
  reviewerAgentId?: string | null;
  reviewTaskId?: string | null;
  depth: number;
  prompt: string;
  attachments?: Attachment[];
  status: TaskStatus;
  result?: string | null;
  error?: string | null;
  outputFiles?: string[];
  toolCalls?: number;
  accepted?: AcceptanceStatus;
  acceptanceNote?: string | null;
  createdAt: number;
  startedAt?: number | null;
  finishedAt?: number | null;
  resumes?: number;
  failoverCount?: number;
  failoverHistory?: string[];
  originalAgentId?: string | null;
  needsReview?: boolean;
  reviewReason?: string | null;
}

export interface PermissionResult {
  allow: boolean;
  reason: string;
}

export type EventKind = 'status' | 'message' | 'tool' | 'result' | 'error' | 'task' | 'permission' | 'system';

export interface OfficeEvent {
  id?: number;
  agentId: string;
  taskId?: string | null;
  ts: number;
  kind: EventKind;
  text: string;
  data?: unknown;
}

export interface PermissionRequest {
  id: string;
  agentId: string;
  taskId?: string | null;
  tool: string;
  input: unknown;
  createdAt: number;
}

export interface AssignTaskOptions {
  dispatchKey?: string;
  workKey?: string;
  attempt?: number;
  title?: string;
  projectId?: string | null;
  fromAgentId?: string;
  parentTaskId?: string;
  dependsOn?: string | null;
  reviewerAgentId?: string | null;
  attachments?: Attachment[];
}

export interface OfficeApi {
  acceptTask?(taskId: string, accepted: AcceptanceStatus, note?: string): TaskRecord;
  askSupervisor?(question: string, context: string, questionId: string): unknown;
  listStaff(): Array<Pick<Agent, 'id' | 'name' | 'role' | 'departmentId' | 'provider' | 'model'> & { department: string; status: AgentStatus }>;
  assignTask(toAgentId: string, prompt: string, fromAgentId?: string, parentTaskId?: string, attachments?: Attachment[], opts?: AssignTaskOptions): TaskRecord;
  getTask(taskId: string): TaskRecord | undefined;
  getProject(projectId: string): Project | undefined;
}

export interface UsageRecord {
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number | null;
  costSource: 'reported' | 'estimated' | 'none';
}

export interface ModelTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
}

export interface AdapterContext {
  task: TaskRecord;
  workspace: string;
  project?: Project;
  office: OfficeApi;
  emit(kind: EventKind, text: string, data?: unknown): void;
  setStatus(status: AgentStatus): void;
  setSessionId(id: string): void;
  requestPermission(tool: string, input: unknown): Promise<PermissionResult>;
  recordUsage(rec: UsageRecord): void;
  recordOutputFile(relPath: string): void;
  incrementToolCalls(): void;
  getBaseline(sessionId: string): Record<string, ModelTotals> | undefined;
  setBaseline(sessionId: string, totals: Record<string, ModelTotals>): void;
  /** Provider plan rate-limit telemetry seen during the run (e.g. Claude SDK rate_limit_event). Zero-LLM. */
  reportRateLimit?(info: unknown): void;
  signal: AbortSignal;
}

export interface AgentAdapter {
  run(agent: Agent, prompt: string, ctx: AdapterContext): Promise<string>;
}
