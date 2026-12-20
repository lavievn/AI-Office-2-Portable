// Live provider discovery and health diagnostics.
// Explicitly distinguishes: Local Free Endpoints vs Pay-per-token Cloud API Keys vs Official Subscription CLIs.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { repo } from './db.ts';

const execFileAsync = promisify(execFile);

export interface ProviderStatus {
  id: string;
  label: string;
  category: 'local' | 'cloud-api' | 'official-cli';
  authMode: string;
  online: boolean;
  endpoint?: string;
  models: string[];
  detail: string;
  supportsTools: boolean;
}

export function getLocalEndpoint(kind: 'local-openai' | 'ollama'): string {
  const settings = repo.getSettings();
  if (kind === 'ollama') {
    return (settings.ollamaUrl || process.env.OLLAMA_URL || 'http://127.0.0.1:11434/v1').replace(/\/+$/, '');
  }
  return (settings.localLlmUrl || process.env.LOCAL_LLM_URL || process.env.LM_STUDIO_URL || 'http://127.0.0.1:1234/v1').replace(/\/+$/, '');
}

async function probeOpenAiModels(baseUrl: string, apiKey?: string): Promise<{ ok: boolean; models: string[]; error?: string }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 1800);
  try {
    const headers: Record<string, string> = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
    const res = await fetch(`${baseUrl}/models`, { headers, signal: ctrl.signal });
    if (!res.ok) return { ok: false, models: [], error: `HTTP ${res.status}` };
    const json: any = await res.json();
    const list: any[] = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : [];
    const models = list.map((m: any) => String(m.id ?? m.name ?? '')).filter(Boolean);
    return { ok: true, models };
  } catch (e: any) {
    return { ok: false, models: [], error: e?.name === 'AbortError' ? 'Timeout (offline)' : (e?.cause?.code || e?.message || 'Offline') };
  } finally {
    clearTimeout(timer);
  }
}

async function checkCli(cmd: string, args: string[] = ['--version']): Promise<{ installed: boolean; version?: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      timeout: 5000,
      shell: process.platform === 'win32',
    });
    const out = (stdout || stderr || '').trim().split(/\r?\n/)[0];
    return { installed: true, version: out || 'installed' };
  } catch {
    return { installed: false };
  }
}

const PROVIDER_PROBE_TTL_MS = 30_000;
let cachedProvidersProbe: {
  at: number;
  data: {
    providers: ProviderStatus[];
    github: { installed: boolean; authenticated: boolean; detail: string };
    antigravityPolicy: string;
  };
} | null = null;
let inFlightProvidersProbe: Promise<{
  providers: ProviderStatus[];
  github: { installed: boolean; authenticated: boolean; detail: string };
  antigravityPolicy: string;
}> | null = null;

export async function probeAllProviders(force = false): Promise<{
  providers: ProviderStatus[];
  github: { installed: boolean; authenticated: boolean; detail: string };
  antigravityPolicy: string;
}> {
  if (!force && cachedProvidersProbe && (Date.now() - cachedProvidersProbe.at) < PROVIDER_PROBE_TTL_MS) {
    return cachedProvidersProbe.data;
  }
  if (!force && inFlightProvidersProbe) {
    return inFlightProvidersProbe;
  }
  const run = probeAllProvidersUncached().then(data => {
    cachedProvidersProbe = { at: Date.now(), data };
    return data;
  }).finally(() => {
    if (inFlightProvidersProbe === run) inFlightProvidersProbe = null;
  });
  inFlightProvidersProbe = run;
  return run;
}

async function probeAllProvidersUncached(): Promise<{
  providers: ProviderStatus[];
  github: { installed: boolean; authenticated: boolean; detail: string };
  antigravityPolicy: string;
}> {
  const localUrl = getLocalEndpoint('local-openai');
  const ollamaUrl = getLocalEndpoint('ollama');

  const [localProbe, ollamaProbe, claudeCli, codexCli, museCli, ghCli] = await Promise.all([
    probeOpenAiModels(localUrl, process.env.LOCAL_LLM_API_KEY),
    probeOpenAiModels(ollamaUrl),
    checkCli('claude', ['--version']),
    checkCli('codex', ['--version']),
    checkCli(process.platform === 'win32' && !process.env.MUSE_PATH ? `${process.env.LOCALAPPDATA}\\Programs\\muse\\muse.cmd` : (process.env.MUSE_PATH || 'muse'), ['--version']),
    checkCli('gh', ['auth', 'status']),
  ]);

  const providers: ProviderStatus[] = [
    {
      id: 'local-openai',
      label: 'Local OpenAI-Compatible (LM Studio / llama.cpp GGUF)',
      category: 'local',
      authMode: 'Local server — $0 API cost',
      online: localProbe.ok,
      endpoint: localUrl,
      models: localProbe.models,
      detail: localProbe.ok
        ? `Online (${localProbe.models.length} model${localProbe.models.length === 1 ? '' : 's'} loaded)`
        : `Offline at ${localUrl} (${localProbe.error}). Start LM Studio Local Server or llama-server.`,
      supportsTools: true,
    },
    {
      id: 'ollama',
      label: 'Ollama Local',
      category: 'local',
      authMode: 'Local server — $0 API cost',
      online: ollamaProbe.ok,
      endpoint: ollamaUrl,
      models: ollamaProbe.models,
      detail: ollamaProbe.ok
        ? `Online (${ollamaProbe.models.length} model${ollamaProbe.models.length === 1 ? '' : 's'})`
        : `Not running at ${ollamaUrl} (${ollamaProbe.error}). Optional if LM Studio / llama.cpp is used.`,
      supportsTools: true,
    },
    {
      id: 'gemini',
      label: 'Google Gemini API',
      category: 'cloud-api',
      authMode: 'GEMINI_API_KEY (separate from Google AI Pro web subscription)',
      online: Boolean(process.env.GEMINI_API_KEY),
      endpoint: 'https://generativelanguage.googleapis.com/v1beta/openai',
      models: [process.env.DEFAULT_GEMINI_MODEL || 'gemini-3.8-flash', 'gemini-3.8-pro'],
      detail: process.env.GEMINI_API_KEY
        ? 'GEMINI_API_KEY configured in environment'
        : 'Not configured (set GEMINI_API_KEY in .env to enable; Google AI Pro subscription is not an API key)',
      supportsTools: true,
    },
    {
      id: 'openai-agent',
      label: 'OpenAI API (Tool Agent)',
      category: 'cloud-api',
      authMode: 'OPENAI_API_KEY (+ optional OPENAI_BASE_URL for 3rd-party relays)',
      online: Boolean(process.env.OPENAI_API_KEY),
      endpoint: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
      models: [process.env.DEFAULT_OPENAI_MODEL || 'gpt-4.1-mini', 'gpt-4.1', 'o4-mini'],
      detail: process.env.OPENAI_API_KEY
        ? `OPENAI_API_KEY configured (${process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1'})`
        : 'Not configured (set OPENAI_API_KEY in .env)',
      supportsTools: true,
    },
    {
      id: 'anthropic-agent',
      label: 'Anthropic API (Tool Agent)',
      category: 'cloud-api',
      authMode: 'ANTHROPIC_API_KEY (+ optional ANTHROPIC_BASE_URL for 3rd-party relays)',
      online: Boolean(process.env.ANTHROPIC_API_KEY),
      endpoint: process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com',
      models: [process.env.DEFAULT_ANTHROPIC_MODEL || 'claude-sonnet-4-5', 'claude-haiku-4-5'],
      detail: process.env.ANTHROPIC_API_KEY
        ? `ANTHROPIC_API_KEY configured (${process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com'})`
        : 'Not configured (set ANTHROPIC_API_KEY in .env)',
      supportsTools: true,
    },
    {
      id: 'claude-code',
      label: 'Claude Code CLI (Official SDK)',
      category: 'official-cli',
      authMode: 'Official Claude Code login or ANTHROPIC_API_KEY',
      online: claudeCli.installed || Boolean(process.env.ANTHROPIC_API_KEY),
      models: ['claude-sonnet-4-5', 'claude-opus-4-5'],
      detail: claudeCli.installed
        ? `CLI installed (${claudeCli.version})`
        : 'Claude Code CLI not installed on this host',
      supportsTools: true,
    },
    {
      id: 'codex',
      label: 'OpenAI Codex CLI (Official SDK)',
      category: 'official-cli',
      authMode: 'Official Codex CLI login or OPENAI_API_KEY',
      online: codexCli.installed || Boolean(process.env.OPENAI_API_KEY),
      models: ['@medium', 'gpt-6.2-sol@medium', 'gpt-6.1-sol@medium', 'gpt-6-luna@max', 'gpt-6-luna@medium', 'gpt-6.2-astra@high'],
      detail: codexCli.installed
        ? `CLI installed (${codexCli.version})`
        : 'OpenAI Codex CLI not installed on this host',
      supportsTools: true,
    },
    {
      id: 'muse',
      label: 'Meta Muse Code CLI (muse exec)',
      category: 'official-cli',
      authMode: 'Official Muse CLI login (`muse login`)',
      online: museCli.installed,
      models: ['muse-spark-1.3@medium', 'muse-wonder-1.0@medium', 'muse-ember-1.0@medium', 'muse-spark-1.2@medium'],
      detail: museCli.installed
        ? `CLI installed (${museCli.version})`
        : 'Muse CLI not installed on this host',
      supportsTools: true,
    },
    {
      id: 'external-worker',
      label: 'Antigravity / Neon Peer Co-Lead (MCP Bridge & Local Unity)',
      category: 'local',
      authMode: 'Official Antigravity app — claims/shares tasks via MCP Bridge (/mcp) or REST API',
      online: true,
      endpoint: '/api/external-worker/inbox',
      models: ['antigravity-local', 'antigravity-cloud'],
      detail: 'Ready — peer Co-Lead equal to Codex (PM/Dev); claims, shares & interleaves tasks via MCP/REST',
      supportsTools: true,
    },
  ];

  const ghInstalled = ghCli.installed || (await checkCli('gh', ['--version'])).installed;
  const github = {
    installed: ghInstalled,
    authenticated: ghCli.installed,
    detail: ghCli.installed
      ? 'GitHub CLI (gh) installed and authenticated'
      : ghInstalled
        ? 'GitHub CLI (gh) installed — run `gh auth login` to authenticate'
        : 'GitHub CLI (gh) not installed',
  };

  return {
    providers,
    github,
    antigravityPolicy: 'Antigravity Neon operates inside the official Antigravity app (no hidden wrapper or OAuth proxy) and collaborates as an equal Peer Co-Lead (agent `neon`, provider `external-worker`) via Petrichor MCP Bridge, REST API, and shared Git claims.',
  };
}
