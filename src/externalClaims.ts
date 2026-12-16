// Shared Git Claim / Active-Workboard Reader for Multi-AI Coordination (e.g. Antigravity Neon + AI Office 2.0).
// Reads `.ai-office/active-claims.json` from:
//   1. Dedicated lightweight Git branch (`ai-office/claims` by default) via `gh api` (no pollution of main/integration)
//   2. Local project workspace (`<workspace>/.ai-office/active-claims.json`) as instant offline fallback
//
// Used by:
//   - Dashboard UI (`GET /api/external-claims`) to display what Neon / external agents are actively executing
//   - Autopilot (`pollReadyIssues`) to avoid dispatching issues currently claimed by an external agent
//   - Codex & ToolAgent prompts to prevent file/branch collisions while working in parallel
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { repo } from './db.ts';

const execFileAsync = promisify(execFile);

export interface ExternalClaim {
  id: string;
  owner: string;
  ownerLabel: string;
  status: 'in_progress' | 'done' | 'blocked';
  title: string;
  branch?: string | null;
  issue?: number | null;
  pr?: number | null;
  prUrl?: string | null;
  scope?: string[];
  summary?: string;
  updatedAt?: string;
  projectId?: string;
  repo?: string;
}

interface ClaimsFile {
  version?: number;
  updatedAt?: string;
  claims?: Partial<ExternalClaim>[];
}

const CLAIMS_FILE_PATH = '.ai-office/active-claims.json';
const CLAIMS_BRANCH = (process.env.CLAIMS_BRANCH || 'ai-office/claims').trim();
const CACHE_TTL_MS = Math.max(15_000, Number(process.env.CLAIMS_POLL_SEC ?? 45) * 1000);

let cachedClaims: ExternalClaim[] = [];
let lastFetchedAt = 0;

function extractRepoSlug(raw?: string | null): string | null {
  if (!raw) return null;
  const s = raw.trim().replace(/\.git$/i, '');
  const m = /github\.com[:/]([^/\s]+\/[^/\s#?]+)/i.exec(s);
  if (m) return m[1];
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s)) return s;
  return null;
}

function normalizeClaim(raw: Partial<ExternalClaim>, meta: { projectId?: string; repo?: string }): ExternalClaim | null {
  const id = String(raw.id ?? '').trim();
  const title = String(raw.title ?? '').trim();
  if (!id || !title) return null;
  const rawStatus = String(raw.status ?? 'in_progress').toLowerCase();
  const status: ExternalClaim['status'] =
    rawStatus === 'done' || rawStatus === 'completed' ? 'done'
      : rawStatus === 'blocked' ? 'blocked'
        : 'in_progress';
  const pr = raw.pr ? Number(raw.pr) : null;
  const prUrl = raw.prUrl || (pr && meta.repo ? `https://github.com/${meta.repo}/pull/${pr}` : null);
  return {
    id,
    owner: String(raw.owner ?? 'neon').trim().toLowerCase(),
    ownerLabel: String(raw.ownerLabel ?? 'Antigravity (Neon)').trim(),
    status,
    title,
    branch: raw.branch ? String(raw.branch).trim() : null,
    issue: raw.issue ? Number(raw.issue) : null,
    pr,
    prUrl,
    scope: Array.isArray(raw.scope) ? raw.scope.map(String).filter(Boolean) : [],
    summary: raw.summary ? String(raw.summary).trim() : undefined,
    updatedAt: raw.updatedAt ? String(raw.updatedAt) : undefined,
    projectId: meta.projectId,
    repo: meta.repo,
  };
}

function readLocalClaimsFile(workspacePath: string, meta: { projectId?: string; repo?: string }): ExternalClaim[] {
  try {
    const file = join(resolve(workspacePath), CLAIMS_FILE_PATH);
    if (!existsSync(file)) return [];
    const parsed: ClaimsFile = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed?.claims)) return [];
    return parsed.claims
      .map(c => normalizeClaim(c, meta))
      .filter((c): c is ExternalClaim => Boolean(c));
  } catch {
    return [];
  }
}

async function fetchRemoteClaimsFile(repoSlug: string, meta: { projectId?: string; repo?: string }): Promise<ExternalClaim[]> {
  try {
    const { stdout } = await execFileAsync(
      'gh',
      ['api', `repos/${repoSlug}/contents/${CLAIMS_FILE_PATH}?ref=${encodeURIComponent(CLAIMS_BRANCH)}`, '--jq', '.content'],
      { timeout: 10_000 },
    );
    const b64 = (stdout || '').replace(/\s+/g, '');
    if (!b64) return [];
    const parsed: ClaimsFile = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
    if (!Array.isArray(parsed?.claims)) return [];
    return parsed.claims
      .map(c => normalizeClaim(c, meta))
      .filter((c): c is ExternalClaim => Boolean(c));
  } catch {
    return [];
  }
}

/** Refresh external claims across all configured projects (remote `ai-office/claims` branch + local fallback). */
export async function fetchAllExternalClaims(force = false): Promise<{ updatedAt: number; claims: ExternalClaim[]; branch: string }> {
  const now = Date.now();
  if (!force && lastFetchedAt > 0 && now - lastFetchedAt < CACHE_TTL_MS) {
    return { updatedAt: lastFetchedAt, claims: cachedClaims, branch: CLAIMS_BRANCH };
  }

  const projects = repo.listProjects();
  const seenRepos = new Set<string>();
  const merged = new Map<string, ExternalClaim>();

  for (const p of projects) {
    const slug = extractRepoSlug(p.repoUrl);
    const meta = { projectId: p.id, repo: slug ?? undefined };
    for (const c of readLocalClaimsFile(p.workspacePath, meta)) {
      merged.set(`${slug ?? p.id}::${c.id}`, c);
    }
    if (slug && !seenRepos.has(slug)) {
      seenRepos.add(slug);
      const remote = await fetchRemoteClaimsFile(slug, meta);
      for (const c of remote) {
        // Remote `ai-office/claims` branch is authoritative when present
        merged.set(`${slug}::${c.id}`, c);
      }
    }
  }

  cachedClaims = [...merged.values()].sort((a, b) => {
    const rank = (s: ExternalClaim['status']) => s === 'in_progress' ? 0 : s === 'blocked' ? 1 : 2;
    return rank(a.status) - rank(b.status) || a.id.localeCompare(b.id);
  });
  lastFetchedAt = Date.now();
  return { updatedAt: lastFetchedAt, claims: cachedClaims, branch: CLAIMS_BRANCH };
}

/** Fast synchronous read of latest cached claims (for adapters / prompt injection). */
export function getCachedExternalClaims(): ExternalClaim[] {
  return cachedClaims;
}

/** Check whether a GitHub issue is actively claimed (`in_progress`) by an external AI (e.g. Neon). */
export function isIssueClaimedExternally(repoSlug: string, issueNumber: number, title?: string): ExternalClaim | null {
  const normRepo = repoSlug.toLowerCase();
  for (const c of cachedClaims) {
    if (c.status !== 'in_progress') continue;
    if (c.repo && c.repo.toLowerCase() !== normRepo) continue;
    if (c.issue && Number(c.issue) === issueNumber) return c;
    if (title && c.id && new RegExp(`\\b${c.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(title)) {
      return c;
    }
  }
  return null;
}

/** Compact prompt notice (~60 tokens) telling Codex/agents which branches/files Neon currently owns. */
export function buildExternalClaimsPromptNotice(workspace: string, repoUrl?: string | null): string {
  const slug = extractRepoSlug(repoUrl);
  const local = readLocalClaimsFile(workspace, { repo: slug ?? undefined });
  const map = new Map<string, ExternalClaim>();
  for (const c of [...local, ...cachedClaims]) {
    if (c.status !== 'in_progress') continue;
    if (slug && c.repo && c.repo.toLowerCase() !== slug.toLowerCase()) continue;
    map.set(c.id, c);
  }
  const active = [...map.values()];
  if (!active.length) return '';
  const lines = active.slice(0, 8).map(c =>
    `- ${c.id} (${c.ownerLabel}): ${c.title}${c.branch ? ` [branch: ${c.branch}]` : ''}${c.scope?.length ? ` [files: ${c.scope.slice(0, 3).join(', ')}]` : ''}`,
  );
  return `\nACTIVE EXTERNAL AI CLAIMS (DO NOT DUPLICATE OR EDIT THESE BRANCHES/FILES):\n${lines.join('\n')}`;
}
