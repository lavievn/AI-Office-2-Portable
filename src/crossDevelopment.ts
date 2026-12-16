import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export type CrossTaskKey = 'N1' | 'C1' | 'N2' | 'C2';
export type ProtocolMode = 'fast-track' | 'dual-track';
export type SynthesisOutcome = 'AGREED' | 'VERIFY' | 'OWNER DECISION';
export type ReviewVerdict = 'agree' | 'disagree' | 'needs_verify' | 'needs_owner';

export class CrossDevelopmentError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.name = 'CrossDevelopmentError';
    this.statusCode = statusCode;
  }
}

export interface AcceptanceTest {
  command: string;
  description: string;
  expectedExitCode: 0;
}

export interface FinalTask {
  id: string;
  title: string;
  allowedFiles: string[];
  acceptanceTests: AcceptanceTest[];
  ownerAgentId: string;
  status: 'ready' | 'awaiting-owner' | 'executing' | 'complete';
  workspacePolicy: 'isolated-git-worktree';
  experimental: boolean;
  execution?: { branch: string; worktreePath: string; projectId: string; taskId: string };
}

export interface CrossTask {
  key: CrossTaskKey;
  agentId: string;
  prompt: string;
  status: 'ready' | 'complete';
  accessTokenHash: string;
}

export interface CrossReview {
  reviewerAgentId: string;
  missed: string;
  disagreement: string;
  evidence: string;
  finalProposal: string;
  verdict: ReviewVerdict;
  unresolvedConflicts: string[];
  acceptedPlanId?: string;
  proposedFinalTasks?: ProtocolTaskSpec[];
  submittedAt: number;
}

export interface CrossReviewInput {
  reviewerAgentId?: string;
  missed: string;
  disagreement: string;
  evidence: string;
  finalProposal: string;
  verdict?: ReviewVerdict;
  unresolvedConflicts?: string[];
  acceptedPlanId?: string;
  proposedFinalTasks?: ProtocolTaskSpec[];
}

export interface CrossTaskAuth {
  token: string;
  claimedAgentId?: string;
}

export interface CrossDevelopmentRecord {
  id: string;
  issueRepo: string;
  issueNumber: number;
  issueUrl: string;
  projectId: string | null;
  title: string;
  prompt: string;
  baseCommitSha: string;
  neonAgentId: string;
  codexAgentId: string;
  mode: ProtocolMode;
  status: 'initial-review' | 'cross-review' | 'synthesis' | 'owner-decision' | 'ready' | 'needs-specification' | 'complete';
  outcome: SynthesisOutcome | null;
  synthesisSummary?: string;
  ownerApproved: boolean;
  maxCrossReviewRounds: 1;
  reviews: Partial<Record<CrossTaskKey, CrossReview>>;
  crossTasks: Partial<Record<CrossTaskKey, CrossTask>>;
  finalTasks: FinalTask[];
  createdAt: number;
  updatedAt: number;
}

export interface ProtocolTaskSpec {
  title: string;
  allowedFiles: string[];
  acceptanceTests: AcceptanceTest[];
  ownerAgentId: string;
  experimental?: boolean;
}

export interface PreTaskInput {
  id: string;
  issueRepo: string;
  issueNumber: number;
  issueUrl: string;
  title: string;
  prompt: string;
  baseCommitSha: string;
  projectId?: string | null;
  labels: string[];
  complexity?: string;
  files: string[];
  fastTrackTask?: ProtocolTaskSpec;
  neonAgentId: string;
  codexAgentId: string;
  now?: number;
}

export interface IssuedCrossTaskTokens {
  N1?: string;
  C1?: string;
  N2?: string;
  C2?: string;
}

export interface DerivedSynthesis {
  outcome: SynthesisOutcome;
  reasons: string[];
}

const VALID_VERDICTS = new Set<ReviewVerdict>(['agree', 'disagree', 'needs_verify', 'needs_owner']);

export function hashCrossTaskToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function generateCrossTaskToken(): { token: string; tokenHash: string } {
  const token = randomBytes(24).toString('hex');
  return { token, tokenHash: hashCrossTaskToken(token) };
}

function safeHashEqual(expectedHex: string, actualHex: string): boolean {
  if (!expectedHex || !actualHex || expectedHex.length !== actualHex.length) return false;
  try {
    return timingSafeEqual(Buffer.from(expectedHex, 'hex'), Buffer.from(actualHex, 'hex'));
  } catch {
    return false;
  }
}

export function verifyCrossTaskAuth(
  record: CrossDevelopmentRecord,
  key: CrossTaskKey,
  auth: CrossTaskAuth,
): CrossTask {
  const task = record.crossTasks[key];
  const rawToken = typeof auth?.token === 'string' ? auth.token.trim() : '';
  if (!rawToken) {
    throw new CrossDevelopmentError('CrossTask authentication token is required', 401);
  }
  const providedHash = hashCrossTaskToken(rawToken);
  if (!task) {
    throw new CrossDevelopmentError(`CrossTask ${key} is not available`, 403);
  }

  // Check if caller presented another work-item's valid token (cross-agent / cross-item impersonation)
  if (!safeHashEqual(task.accessTokenHash, providedHash)) {
    const matchedOther = (Object.values(record.crossTasks) as Array<CrossTask | undefined>)
      .find(other => other && other.key !== key && safeHashEqual(other.accessTokenHash, providedHash));
    if (matchedOther) {
      throw new CrossDevelopmentError(`Token belongs to ${matchedOther.key} (${matchedOther.agentId}), not ${key} (${task.agentId})`, 403);
    }
    throw new CrossDevelopmentError('Invalid CrossTask authentication token', 401);
  }

  const claimed = typeof auth.claimedAgentId === 'string' ? auth.claimedAgentId.trim() : '';
  if (claimed && claimed !== task.agentId) {
    throw new CrossDevelopmentError(`Caller identity mismatch: token is bound to ${task.agentId}, not ${claimed}`, 403);
  }
  return task;
}

export function classifyPreTask(input: Pick<PreTaskInput, 'labels' | 'complexity' | 'files'>): ProtocolMode {
  const labels = input.labels.map(label => label.toLowerCase());
  if (labels.includes('fast-track')) return 'fast-track';
  if (input.complexity?.toLowerCase() === 'low' && input.files.some(file => file.trim())) return 'fast-track';
  return 'dual-track';
}

function normalizeTask(spec: ProtocolTaskSpec, index: number, status: FinalTask['status']): FinalTask {
  return {
    id: `FT-${index + 1}`,
    title: spec.title.trim(),
    allowedFiles: [...new Set(spec.allowedFiles.map(file => file.trim()).filter(Boolean))],
    acceptanceTests: spec.acceptanceTests.map(test => ({
      ...test,
      command: test.command.trim(),
      description: test.description.trim(),
      expectedExitCode: 0,
    })),
    ownerAgentId: spec.ownerAgentId.trim(),
    status,
    workspacePolicy: 'isolated-git-worktree',
    experimental: spec.experimental === true,
  };
}

export function isValidFinalTask(task: FinalTask): boolean {
  return Boolean(
    task.id.trim() && task.title.trim() && task.allowedFiles.length > 0 &&
    task.allowedFiles.every(file => !file.startsWith('/') && !/^[a-z]:/i.test(file) && !/(^|\/)\.\.(\/|$)/.test(file) && !file.includes('\\')) &&
    task.acceptanceTests.length > 0 && task.acceptanceTests.every(test => test.command && test.description && test.expectedExitCode === 0) &&
    task.ownerAgentId.trim() && task.workspacePolicy === 'isolated-git-worktree',
  );
}

export function createPreTaskWithTokens(input: PreTaskInput): { record: CrossDevelopmentRecord; issuedTokens: IssuedCrossTaskTokens } {
  if (!input.baseCommitSha.trim()) throw new CrossDevelopmentError('baseCommitSha is required', 400);
  if (!input.neonAgentId.trim() || !input.codexAgentId.trim() || input.neonAgentId === input.codexAgentId) {
    throw new CrossDevelopmentError('Distinct Neon and Codex agent IDs are required', 400);
  }
  const now = input.now ?? Date.now();
  const mode = classifyPreTask(input);
  const issuedTokens: IssuedCrossTaskTokens = {};
  let crossTasks: Partial<Record<CrossTaskKey, CrossTask>> = {};

  if (mode === 'dual-track') {
    const n1Tok = generateCrossTaskToken();
    const c1Tok = generateCrossTaskToken();
    issuedTokens.N1 = n1Tok.token;
    issuedTokens.C1 = c1Tok.token;
    crossTasks = {
      N1: {
        key: 'N1',
        agentId: input.neonAgentId,
        status: 'ready',
        accessTokenHash: n1Tok.tokenHash,
        prompt: `CrossTask N1 — independent architecture review\nBase commit: ${input.baseCommitSha}\nIssue: ${input.title}\n\n${input.prompt}\n\nAnalyze affected files, architecture constraints, and risks. Do not modify files. Do not seek or reference another review. Return findings only.`,
      },
      C1: {
        key: 'C1',
        agentId: input.codexAgentId,
        status: 'ready',
        accessTokenHash: c1Tok.tokenHash,
        prompt: `CrossTask C1 — independent runtime feasibility review\nBase commit: ${input.baseCommitSha}\nIssue: ${input.title}\n\n${input.prompt}\n\nAssess runtime feasibility, likely failures, and alternatives. Do not modify files. Do not seek or reference another review. Return findings only.`,
      },
    };
  }

  const record: CrossDevelopmentRecord = {
    id: input.id,
    issueRepo: input.issueRepo,
    issueNumber: input.issueNumber,
    issueUrl: input.issueUrl,
    projectId: input.projectId ?? null,
    title: input.title,
    prompt: input.prompt,
    baseCommitSha: input.baseCommitSha,
    neonAgentId: input.neonAgentId,
    codexAgentId: input.codexAgentId,
    mode,
    status: mode === 'fast-track' ? 'needs-specification' : 'initial-review',
    outcome: null,
    ownerApproved: false,
    maxCrossReviewRounds: 1,
    reviews: {},
    crossTasks,
    finalTasks: [],
    createdAt: now,
    updatedAt: now,
  };

  if (mode === 'fast-track' && input.fastTrackTask) {
    const task = normalizeTask(input.fastTrackTask, 0, 'ready');
    if (isValidFinalTask(task)) {
      record.finalTasks = [task];
      record.outcome = 'AGREED';
      record.status = 'ready';
    }
  }
  return { record, issuedTokens };
}

export function createPreTask(input: PreTaskInput): CrossDevelopmentRecord {
  return createPreTaskWithTokens(input).record;
}

export function submitCrossReviewWithTokens(
  record: CrossDevelopmentRecord,
  key: CrossTaskKey,
  review: CrossReviewInput,
  auth: CrossTaskAuth,
  now = Date.now(),
): { record: CrossDevelopmentRecord; issuedTokens: IssuedCrossTaskTokens } {
  const initial = key === 'N1' || key === 'C1';
  if (record.mode !== 'dual-track') throw new CrossDevelopmentError('Fast-Track does not accept CrossTask reviews', 400);
  if (record.reviews[key]) throw new CrossDevelopmentError(`${key} has already been submitted`, 409);
  if (initial && record.status !== 'initial-review') throw new CrossDevelopmentError('Initial reviews are closed', 409);
  if (!initial && record.status !== 'cross-review') throw new CrossDevelopmentError('Cross-review is not open', 409);

  const verifiedTask = verifyCrossTaskAuth(record, key, {
    token: auth.token,
    claimedAgentId: auth.claimedAgentId ?? review.reviewerAgentId,
  });

  if (![review.missed, review.disagreement, review.finalProposal].every(value => typeof value === 'string' && value.trim())) {
    throw new CrossDevelopmentError('Each review must answer all three required questions', 400);
  }
  if (review.disagreement.trim().toLowerCase() !== 'none' && !review.evidence.trim()) {
    throw new CrossDevelopmentError('A disagreement must include code or commit evidence', 400);
  }

  let verdict: ReviewVerdict;
  if (review.verdict !== undefined) {
    if (!VALID_VERDICTS.has(review.verdict)) {
      throw new CrossDevelopmentError('Invalid review verdict; expected agree, disagree, needs_verify, or needs_owner', 400);
    }
    verdict = review.verdict;
  } else if (!initial) {
    throw new CrossDevelopmentError('Cross-review (N2/C2) requires an explicit structured verdict (agree | disagree | needs_verify | needs_owner)', 400);
  } else {
    verdict = review.disagreement.trim().toLowerCase() === 'none' ? 'agree' : 'disagree';
  }

  const unresolvedConflicts = Array.isArray(review.unresolvedConflicts)
    ? review.unresolvedConflicts.map(item => String(item).trim()).filter(Boolean)
    : [];
  const acceptedPlanId = typeof review.acceptedPlanId === 'string' && review.acceptedPlanId.trim()
    ? review.acceptedPlanId.trim()
    : undefined;

  if (!initial && verdict === 'agree' && (unresolvedConflicts.length > 0 || review.disagreement.trim().toLowerCase() !== 'none')) {
    throw new CrossDevelopmentError('Cannot submit verdict "agree" while unresolved conflicts or disagreements remain', 400);
  }

  const proposedFinalTasks = Array.isArray(review.proposedFinalTasks) && review.proposedFinalTasks.length > 0
    ? review.proposedFinalTasks.map(spec => ({
      title: String(spec.title ?? '').trim(),
      allowedFiles: [...new Set((Array.isArray(spec.allowedFiles) ? spec.allowedFiles : []).map(f => String(f).trim()).filter(Boolean))],
      acceptanceTests: (Array.isArray(spec.acceptanceTests) ? spec.acceptanceTests : []).map(test => ({
        command: String(test.command ?? '').trim(),
        description: String(test.description ?? '').trim(),
        expectedExitCode: 0 as const,
      })),
      ownerAgentId: String(spec.ownerAgentId ?? '').trim(),
      experimental: spec.experimental === true,
    }))
    : undefined;

  const storedReview: CrossReview = {
    reviewerAgentId: verifiedTask.agentId,
    missed: review.missed.trim(),
    disagreement: review.disagreement.trim(),
    evidence: review.evidence.trim(),
    finalProposal: review.finalProposal.trim(),
    verdict,
    unresolvedConflicts,
    ...(acceptedPlanId ? { acceptedPlanId } : {}),
    ...(proposedFinalTasks ? { proposedFinalTasks } : {}),
    submittedAt: now,
  };

  const issuedTokens: IssuedCrossTaskTokens = {};
  const next: CrossDevelopmentRecord = {
    ...record,
    reviews: { ...record.reviews, [key]: storedReview },
    crossTasks: { ...record.crossTasks, [key]: { ...verifiedTask, status: 'complete' } },
    updatedAt: now,
  };

  if (initial && next.reviews.N1 && next.reviews.C1) {
    const n2Tok = generateCrossTaskToken();
    const c2Tok = generateCrossTaskToken();
    issuedTokens.N2 = n2Tok.token;
    issuedTokens.C2 = c2Tok.token;
    next.status = 'cross-review';
    next.crossTasks = {
      ...next.crossTasks,
      N2: {
        key: 'N2',
        agentId: record.crossTasks.N1!.agentId,
        status: 'ready',
        accessTokenHash: n2Tok.tokenHash,
        prompt: `CrossTask N2 — one cross-review only\nBase commit: ${record.baseCommitSha}\nReview C1 and answer: (1) important finding missed, (2) disagreement with code/commit evidence, (3) final proposal, plus structured verdict (agree | disagree | needs_verify | needs_owner) and unresolvedConflicts[]. Do not make further review rounds.\n\nC1 assessment:\n${next.reviews.C1!.finalProposal}\n${next.reviews.C1!.missed}\n${next.reviews.C1!.disagreement}\n${next.reviews.C1!.evidence}`,
      },
      C2: {
        key: 'C2',
        agentId: record.crossTasks.C1!.agentId,
        status: 'ready',
        accessTokenHash: c2Tok.tokenHash,
        prompt: `CrossTask C2 — one cross-review only\nBase commit: ${record.baseCommitSha}\nReview N1 and answer: (1) important finding missed, (2) disagreement with code/commit evidence, (3) final proposal, plus structured verdict (agree | disagree | needs_verify | needs_owner) and unresolvedConflicts[]. Do not make further review rounds.\n\nN1 assessment:\n${next.reviews.N1!.finalProposal}\n${next.reviews.N1!.missed}\n${next.reviews.N1!.disagreement}\n${next.reviews.N1!.evidence}`,
      },
    };
  }

  if (!initial && next.reviews.N2 && next.reviews.C2) {
    next.status = 'synthesis';
  }
  return { record: next, issuedTokens };
}

export function submitCrossReview(
  record: CrossDevelopmentRecord,
  key: CrossTaskKey,
  review: CrossReviewInput,
  auth: CrossTaskAuth,
  now = Date.now(),
): CrossDevelopmentRecord {
  return submitCrossReviewWithTokens(record, key, review, auth, now).record;
}

export function getCrossTask(record: CrossDevelopmentRecord, key: CrossTaskKey, auth: CrossTaskAuth): Omit<CrossTask, 'accessTokenHash'> {
  const task = verifyCrossTaskAuth(record, key, auth);
  if (task.status !== 'ready') throw new CrossDevelopmentError('CrossTask is already complete', 409);
  const { accessTokenHash: _hidden, ...safeTask } = task;
  return safeTask;
}

export function publicProtocolView(record: CrossDevelopmentRecord): CrossDevelopmentRecord {
  const hideReviewResults = record.status === 'initial-review' || record.status === 'cross-review';
  const crossTasks = Object.fromEntries(
    Object.entries(record.crossTasks).map(([key, task]) => [
      key,
      task ? { ...task, prompt: '', accessTokenHash: '' } : task,
    ]),
  ) as CrossDevelopmentRecord['crossTasks'];
  return { ...record, crossTasks, reviews: hideReviewResults ? {} : record.reviews };
}

export function deriveSynthesisOutcome(record: CrossDevelopmentRecord): DerivedSynthesis {
  const n2 = record.reviews.N2;
  const c2 = record.reviews.C2;
  if (!n2 || !c2) {
    throw new CrossDevelopmentError('Both N2 and C2 cross-reviews are required to derive synthesis outcome', 409);
  }

  const reasons: string[] = [];

  if (n2.verdict === 'needs_owner' || c2.verdict === 'needs_owner') {
    reasons.push('At least one reviewer requested OWNER DECISION');
    return { outcome: 'OWNER DECISION', reasons };
  }

  if (n2.verdict === 'disagree' && c2.verdict === 'disagree') {
    reasons.push('Both reviewers remain in disagreement after the single cross-review round');
    return { outcome: 'OWNER DECISION', reasons };
  }

  if (n2.verdict === 'needs_verify' || c2.verdict === 'needs_verify') {
    reasons.push('At least one reviewer requested targeted technical verification');
  }
  if (n2.verdict === 'disagree' || c2.verdict === 'disagree') {
    reasons.push('One reviewer reported a technical disagreement requiring verification');
  }
  if (n2.unresolvedConflicts.length > 0 || c2.unresolvedConflicts.length > 0) {
    reasons.push(`Unresolved conflicts remain (${n2.unresolvedConflicts.length + c2.unresolvedConflicts.length})`);
  }
  if (n2.disagreement.trim().toLowerCase() !== 'none' || c2.disagreement.trim().toLowerCase() !== 'none') {
    reasons.push('Non-empty technical disagreement reported in cross-review');
  }
  if (n2.acceptedPlanId && c2.acceptedPlanId && n2.acceptedPlanId !== c2.acceptedPlanId) {
    reasons.push(`Accepted plan mismatch: N2=${n2.acceptedPlanId} vs C2=${c2.acceptedPlanId}`);
  }

  if (reasons.length > 0) {
    return { outcome: 'VERIFY', reasons };
  }

  return { outcome: 'AGREED', reasons: ['Both N2 and C2 submitted verdict "agree" with zero unresolved conflicts'] };
}

function specsEquivalent(a: ProtocolTaskSpec[], b: ProtocolTaskSpec[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const left = a[i];
    const right = b[i];
    if (left.ownerAgentId.trim() !== right.ownerAgentId.trim()) return false;
    const leftFiles = [...new Set(left.allowedFiles.map(f => f.trim()).filter(Boolean))].sort();
    const rightFiles = [...new Set(right.allowedFiles.map(f => f.trim()).filter(Boolean))].sort();
    if (leftFiles.length !== rightFiles.length || leftFiles.some((f, idx) => f !== rightFiles[idx])) return false;
  }
  return true;
}

export function buildAutoSynthesis(record: CrossDevelopmentRecord): {
  outcome: SynthesisOutcome;
  summary: string;
  specs: ProtocolTaskSpec[];
} | null {
  if (record.mode !== 'dual-track' || record.status !== 'synthesis') return null;
  const n2 = record.reviews.N2;
  const c2 = record.reviews.C2;
  if (!n2 || !c2) return null;

  const derived = deriveSynthesisOutcome(record);
  const summary = derived.reasons.join('; ');

  if (derived.outcome === 'OWNER DECISION') {
    return { outcome: 'OWNER DECISION', summary, specs: [] };
  }

  const n2Specs = n2.proposedFinalTasks ?? [];
  const c2Specs = c2.proposedFinalTasks ?? [];

  if (derived.outcome === 'VERIFY') {
    const candidateSpecs = n2Specs.length > 0 ? n2Specs : c2Specs;
    const narrowVerifySpecs = candidateSpecs.filter((spec, idx) =>
      spec.allowedFiles.length === 1
      && /verify|check|test/i.test(spec.title)
      && isValidFinalTask(normalizeTask(spec, idx, 'awaiting-owner')),
    );
    if (!narrowVerifySpecs.length) return null;
    return { outcome: 'VERIFY', summary, specs: narrowVerifySpecs };
  }

  // AGREED: require valid agreed specs (if both proposed specs, they must agree on file scopes & owners)
  if (n2Specs.length > 0 && c2Specs.length > 0 && !specsEquivalent(n2Specs, c2Specs)) {
    return null;
  }
  const chosenSpecs = n2Specs.length > 0 ? n2Specs : c2Specs;
  if (!chosenSpecs.length) return null;
  if (chosenSpecs.some((spec, idx) => !isValidFinalTask(normalizeTask(spec, idx, 'ready')))) {
    return null;
  }
  return { outcome: 'AGREED', summary, specs: chosenSpecs };
}

const OUTCOME_SEVERITY: Record<SynthesisOutcome, number> = {
  AGREED: 0,
  VERIFY: 1,
  'OWNER DECISION': 2,
};

export function synthesize(
  record: CrossDevelopmentRecord,
  requestedOutcome: SynthesisOutcome | undefined,
  summary: string,
  specs: ProtocolTaskSpec[],
  now = Date.now(),
): CrossDevelopmentRecord {
  if (record.mode !== 'dual-track' || record.status !== 'synthesis') {
    throw new CrossDevelopmentError('Both independent cross-reviews must be complete before synthesis', 409);
  }
  if (!summary.trim()) throw new CrossDevelopmentError('Synthesis summary is required', 400);

  const derived = deriveSynthesisOutcome(record);
  const outcome: SynthesisOutcome = requestedOutcome ?? derived.outcome;

  if (!['AGREED', 'VERIFY', 'OWNER DECISION'].includes(outcome)) {
    throw new CrossDevelopmentError('Invalid synthesis outcome', 400);
  }

  // Prevent caller from forging a more permissive outcome than the derived review state allows
  if (OUTCOME_SEVERITY[outcome] < OUTCOME_SEVERITY[derived.outcome]) {
    throw new CrossDevelopmentError(
      `Cannot synthesize as ${outcome}: cross-reviews require at least ${derived.outcome} (${derived.reasons.join('; ')})`,
      409,
    );
  }

  if (outcome === 'OWNER DECISION') {
    if (specs.length) throw new CrossDevelopmentError('Owner decision must not contain executable FTasks', 400);
    return {
      ...record,
      outcome,
      status: 'owner-decision',
      ownerApproved: false,
      synthesisSummary: summary.trim(),
      finalTasks: [],
      updatedAt: now,
    };
  }
  if (!specs.length) throw new CrossDevelopmentError('At least one FTask is required', 400);
  if (outcome === 'VERIFY' && specs.some(spec => spec.allowedFiles.length !== 1 || !/verify|check|test/i.test(spec.title))) {
    throw new CrossDevelopmentError('VERIFY may create only narrow verification FTasks', 400);
  }
  const taskStatus: FinalTask['status'] = outcome === 'VERIFY' ? 'awaiting-owner' : 'ready';
  const tasks = specs.map((spec, index) => normalizeTask(spec, index, taskStatus));
  if (tasks.some(task => !isValidFinalTask(task))) {
    throw new CrossDevelopmentError('Every FTask must have a scoped file list, passing test command, and single owner', 400);
  }
  return {
    ...record,
    outcome,
    status: 'ready',
    synthesisSummary: summary.trim(),
    finalTasks: tasks,
    updatedAt: now,
  };
}

export function completeFastTrackSpec(record: CrossDevelopmentRecord, spec: ProtocolTaskSpec, now = Date.now()): CrossDevelopmentRecord {
  if (record.mode !== 'fast-track' || record.status !== 'needs-specification') {
    throw new CrossDevelopmentError('This Fast-Track pipeline does not need a specification', 409);
  }
  const task = normalizeTask(spec, 0, 'ready');
  if (!isValidFinalTask(task)) {
    throw new CrossDevelopmentError('Fast-Track FTask requires scoped files, passing test commands, and one owner', 400);
  }
  return { ...record, status: 'ready', outcome: 'AGREED', finalTasks: [task], updatedAt: now };
}

export function approveOwnerDecision(record: CrossDevelopmentRecord, specs: ProtocolTaskSpec[], now = Date.now()): CrossDevelopmentRecord {
  if (record.status !== 'owner-decision' || record.outcome !== 'OWNER DECISION') {
    throw new CrossDevelopmentError('There is no owner decision pending', 409);
  }
  if (!specs.length) throw new CrossDevelopmentError('Owner approval must include complete FTask specifications', 400);
  const finalTasks = specs.map((spec, index) => normalizeTask(spec, index, 'ready'));
  if (finalTasks.some(task => !isValidFinalTask(task))) {
    throw new CrossDevelopmentError('Owner-approved FTasks must be valid before execution', 400);
  }
  return { ...record, ownerApproved: true, status: 'ready', finalTasks, updatedAt: now };
}

export function approveVerification(record: CrossDevelopmentRecord, now = Date.now()): CrossDevelopmentRecord {
  if (record.mode !== 'dual-track' || record.outcome !== 'VERIFY' || record.status !== 'ready') {
    throw new CrossDevelopmentError('There is no verification FTask pending owner approval', 409);
  }
  return {
    ...record,
    ownerApproved: true,
    finalTasks: record.finalTasks.map(task => ({ ...task, status: 'ready' })),
    updatedAt: now,
  };
}

export function assertFTaskMayExecute(record: CrossDevelopmentRecord, ftaskId: string): FinalTask {
  const task = record.finalTasks.find(candidate => candidate.id === ftaskId);
  if (!task || !isValidFinalTask(task)) {
    throw new CrossDevelopmentError('Safety Gate: a valid FTask is required before execution', 409);
  }
  const authorized = (record.outcome === 'AGREED' || record.ownerApproved) && record.status === 'ready';
  if (!authorized || task.status !== 'ready') {
    throw new CrossDevelopmentError('Safety Gate: execution requires AGREED synthesis or Owner approval', 409);
  }
  return task;
}
