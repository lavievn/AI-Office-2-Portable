// GitHub event source: signed webhook (preferred) or cursor-based polling with backoff + rate-limit handling.
// GitHub content is DATA: comments are audited, never interpreted as Owner/agent directives.
import { createHmac, timingSafeEqual } from 'node:crypto';
import type { OrchEventInput } from './types.ts';
import type { OrchestrationStore } from './store.ts';

/** Verify `X-Hub-Signature-256` (sha256=<hex>) over the raw request body. */
export function verifyGithubSignature(secret: string, rawBody: Buffer | string, header: string | undefined | null): boolean {
  if (!secret || !header || !header.startsWith('sha256=')) return false;
  const expected = Buffer.from('sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex'));
  const got = Buffer.from(header);
  return expected.length === got.length && timingSafeEqual(expected, got);
}

export interface SelfTriggerGuard {
  /** GitHub logins used by office agents/bots (their actions never wake workflows). */
  botLogins: string[];
  /** Marker the office puts into every comment it writes. */
  marker: string;
}

export const OFFICE_MARKER = '<!-- petrichor -->';

export function isSelfAuthored(guard: SelfTriggerGuard, login: string | null | undefined, body?: string | null): boolean {
  if (body && (body.includes(guard.marker) || body.includes(OFFICE_MARKER))) return true;
  if (!login) return false;
  const l = login.toLowerCase();
  return l.endsWith('[bot]') || guard.botLogins.some(b => b.toLowerCase() === l);
}

/**
 * Normalize one GitHub webhook delivery into zero or more orchestration events.
 * Idempotency is anchored on the GitHub delivery id + object id, so redeliveries never duplicate work.
 */
export function normalizeGithubWebhook(eventName: string, deliveryId: string, body: any, guard: SelfTriggerGuard): OrchEventInput[] {
  const repo: string | undefined = body?.repository?.full_name;
  if (!repo) return [];
  const sender: string | undefined = body?.sender?.login;
  const out: OrchEventInput[] = [];
  const base = { source: 'github' as const, actor: sender ?? null };
  if (eventName === 'pull_request_review' && body.action === 'submitted') {
    const pr = body.pull_request?.number;
    const state = String(body.review?.state ?? '').toLowerCase();
    const verdict = state === 'approved' ? 'APPROVED' : state === 'changes_requested' ? 'CHANGES_REQUESTED' : 'COMMENT';
    const login = body.review?.user?.login;
    if (isSelfAuthored(guard, login, body.review?.body)) return [];
    out.push({ ...base, type: 'review.submitted', idempotencyKey: `gh:review:${repo}:${body.review?.id ?? deliveryId}`, githubRef: `${repo}#${pr}`, sha: body.review?.commit_id ?? null,
      payload: { reviewer: `github:${login}`, verdict, summary: String(body.review?.body ?? '').slice(0, 2000), prNumber: pr } });
  } else if (eventName === 'pull_request' && ['synchronize', 'opened', 'reopened'].includes(body.action)) {
    const pr = body.pull_request?.number;
    const sha = body.pull_request?.head?.sha;
    out.push({ ...base, type: 'revision.pushed', idempotencyKey: `gh:pr-head:${repo}#${pr}:${sha}`, githubRef: `${repo}#${pr}`, sha,
      payload: { branch: body.pull_request?.head?.ref, sha, prNumber: pr } });
  } else if (eventName === 'push') {
    const branch = String(body.ref ?? '').replace(/^refs\/heads\//, '');
    out.push({ ...base, type: 'revision.pushed', idempotencyKey: `gh:push:${repo}:${branch}:${body.after}`, githubRef: null, sha: body.after,
      payload: { branch, sha: body.after, repo } });
  } else if (eventName === 'check_suite' && body.action === 'completed') {
    out.push({ ...base, type: 'checks.completed', idempotencyKey: `gh:checks:${repo}:${body.check_suite?.id}:${body.check_suite?.head_sha}`, sha: body.check_suite?.head_sha,
      payload: { conclusion: body.check_suite?.conclusion, branch: body.check_suite?.head_branch, repo } });
  } else if (eventName === 'issue_comment' && body.action === 'created') {
    if (isSelfAuthored(guard, body.comment?.user?.login, body.comment?.body)) return [];
    // Audit only — never parsed for commands.
    out.push({ ...base, type: 'github.comment', idempotencyKey: `gh:comment:${repo}:${body.comment?.id}`, githubRef: `${repo}#${body.issue?.number}`,
      payload: { author: body.comment?.user?.login, url: body.comment?.html_url, length: String(body.comment?.body ?? '').length } });
  }
  return out;
}

/** Resolve the workflow an event belongs to (by PR ref, then branch). */
export function attachWorkflow(store: OrchestrationStore, e: OrchEventInput): OrchEventInput {
  if (e.workflowId) return e;
  let wf = e.githubRef ? store.findWorkflowByRef(e.githubRef)[0] : undefined;
  const branch = (e.payload as any)?.branch;
  if (!wf && branch) wf = store.findWorkflowsByBranch(String(branch))[0];
  return wf ? { ...e, workflowId: wf.id, projectId: wf.projectId } : e;
}

// ---------------- Polling fallback (no webhook secret configured)
export interface GithubFetchResult {
  status: number;            // 200, 304, 403, 429 …
  headers: Record<string, string>;
  body: any;
}
export type GithubFetcher = (path: string, etag?: string) => Promise<GithubFetchResult>;

export interface PollOutcome { repo: string; status: number; events: number; nextPollAt: number; error?: string; baseline?: boolean }

/**
 * Poll `/repos/{repo}/events` with ETag cursor (304 = free, no rate-limit cost),
 * honour `X-Poll-Interval`, `Retry-After` and `X-RateLimit-Reset`, exponential backoff on errors.
 */
export async function pollRepoEvents(
  repo: string, store: OrchestrationStore, fetcher: GithubFetcher, guard: SelfTriggerGuard, now: number,
  emit: (e: OrchEventInput) => void,
): Promise<PollOutcome> {
  const key = `gh-poll:${repo}`;
  const cursor = JSON.parse(store.getCursor(key) ?? '{}') as { etag?: string; lastId?: string; nextPollAt?: number; failures?: number };
  if (cursor.nextPollAt && now < cursor.nextPollAt) return { repo, status: 0, events: 0, nextPollAt: cursor.nextPollAt };
  let res: GithubFetchResult;
  try {
    res = await fetcher(`repos/${repo}/events?per_page=50`, cursor.etag);
  } catch (e: any) {
    const failures = (cursor.failures ?? 0) + 1;
    const next = now + Math.min(30 * 60_000, 60_000 * 2 ** Math.min(failures, 5));
    store.setCursor(key, JSON.stringify({ ...cursor, failures, nextPollAt: next }));
    return { repo, status: -1, events: 0, nextPollAt: next, error: String(e?.message ?? e).slice(0, 200) };
  }
  const h = Object.fromEntries(Object.entries(res.headers).map(([k, v]) => [k.toLowerCase(), v]));
  const pollSec = Math.max(60, Number(h['x-poll-interval'] ?? 60));
  if (res.status === 403 || res.status === 429) {
    const reset = Number(h['x-ratelimit-reset'] ?? 0) * 1000;
    const retryAfter = Number(h['retry-after'] ?? 0) * 1000;
    const next = Math.max(now + 60_000, reset || 0, retryAfter ? now + retryAfter : 0);
    store.setCursor(key, JSON.stringify({ ...cursor, nextPollAt: next, failures: (cursor.failures ?? 0) + 1 }));
    return { repo, status: res.status, events: 0, nextPollAt: next, error: 'rate-limited' };
  }
  if (res.status === 304) {
    const next = now + pollSec * 1000;
    store.setCursor(key, JSON.stringify({ ...cursor, nextPollAt: next, failures: 0 }));
    return { repo, status: 304, events: 0, nextPollAt: next };
  }
  if (res.status !== 200 || !Array.isArray(res.body)) {
    const failures = (cursor.failures ?? 0) + 1;
    const next = now + Math.min(30 * 60_000, 60_000 * 2 ** Math.min(failures, 5));
    store.setCursor(key, JSON.stringify({ ...cursor, failures, nextPollAt: next }));
    return { repo, status: res.status, events: 0, nextPollAt: next, error: `unexpected ${res.status}` };
  }
  // First successful poll only records a baseline: history before the listener existed is never replayed
  // (replaying old pushes/reviews would wake agents for work that is already handled).
  if (!cursor.lastId) {
    const next = now + pollSec * 1000;
    store.setCursor(key, JSON.stringify({ etag: h['etag'] ?? cursor.etag, lastId: res.body[0] ? String(res.body[0].id) : '0', nextPollAt: next, failures: 0 }));
    return { repo, status: 200, events: 0, nextPollAt: next, baseline: true };
  }
  // Events come newest-first; process only those newer than the cursor, oldest-first.
  const fresh: any[] = [];
  for (const ev of res.body) { if (cursor.lastId && String(ev.id) === cursor.lastId) break; fresh.push(ev); }
  let n = 0;
  for (const ev of fresh.reverse()) {
    const mapped = mapPolledEvent(repo, ev, guard);
    for (const e of mapped) { emit(e); n++; }
  }
  const next = now + pollSec * 1000;
  store.setCursor(key, JSON.stringify({ etag: h['etag'] ?? cursor.etag, lastId: res.body[0] ? String(res.body[0].id) : cursor.lastId, nextPollAt: next, failures: 0 }));
  return { repo, status: 200, events: n, nextPollAt: next };
}

function mapPolledEvent(repo: string, ev: any, guard: SelfTriggerGuard): OrchEventInput[] {
  const p = ev.payload ?? {};
  const actor = ev.actor?.login ?? null;
  switch (ev.type) {
    case 'PullRequestReviewEvent':
      return normalizeGithubWebhook('pull_request_review', `poll-${ev.id}`, { ...p, action: p.action === 'created' ? 'submitted' : p.action, repository: { full_name: repo }, sender: { login: actor } }, guard);
    case 'PullRequestEvent':
      return normalizeGithubWebhook('pull_request', `poll-${ev.id}`, { ...p, repository: { full_name: repo }, sender: { login: actor } }, guard);
    case 'PushEvent':
      return normalizeGithubWebhook('push', `poll-${ev.id}`, { ...p, after: p.head ?? p.after, repository: { full_name: repo }, sender: { login: actor } }, guard);
    case 'IssueCommentEvent':
      return normalizeGithubWebhook('issue_comment', `poll-${ev.id}`, { ...p, repository: { full_name: repo }, sender: { login: actor } }, guard);
    default:
      return [];
  }
}
