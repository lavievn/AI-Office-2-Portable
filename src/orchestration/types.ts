// Event-driven orchestration — shared types.
// Nothing in this folder calls an LLM. The only thing that can lead to model usage is a
// dispatched "wake", which always passes the Quota Guardian gate first (see engine.ts).

export type WorkflowState =
  | 'IMPLEMENTING'            // responsible agent is producing a revision
  | 'WAITING_FOR_REVIEW'      // reviews requested for the current revision/SHA, waiting for quorum
  | 'REWORK_REQUIRED'         // consolidated review requested changes; rework wake issued
  | 'WAITING_FOR_COORDINATOR' // conflicting reviews / failed step; coordinator decides
  | 'INTEGRATING'             // all reviews approved; integration step running
  | 'VERIFYING'               // verification/test step running
  | 'WAITING_FOR_QUOTA'       // a wake is held by Quota Guardian; resumes on verified recovery
  | 'WAITING_FOR_AGENT'       // wake is sitting in a durable inbox of an offline / inbox-only agent
  | 'WAITING_FOR_OWNER'       // real Owner decision required (rework limit, ready for acceptance, escalation)
  | 'DONE'                    // Owner approved via authenticated decision (never sets OWNER_ACCEPTED)
  | 'CANCELLED'
  | 'FAILED';

export const TERMINAL_STATES: ReadonlySet<WorkflowState> = new Set(['DONE', 'CANCELLED', 'FAILED']);
export const WAIT_STATES: ReadonlySet<WorkflowState> = new Set([
  'WAITING_FOR_REVIEW', 'WAITING_FOR_COORDINATOR', 'WAITING_FOR_QUOTA', 'WAITING_FOR_AGENT', 'WAITING_FOR_OWNER',
]);

export type Verdict = 'APPROVED' | 'CHANGES_REQUESTED' | 'BLOCKED' | 'OWNER_DECISION_REQUIRED' | 'COMMENT';
export type DynamicRole = 'initiator' | 'implementer' | 'reviewer' | 'coordinator' | 'integrator' | 'verifier' | 'recovery';
export type LeaseType = 'task' | 'coordination' | 'integration' | 'worktree' | 'build' | 'unity' | 'save_migration' | 'deployment';
export type LeaseStatus = 'active' | 'released' | 'expired' | 'revoked';
export type TaskPriority = 'P0' | 'P1' | 'P2' | 'P3';
export type WakeKind = 'implement' | 'rework' | 'review' | 'coordinate' | 'integrate' | 'verify';
export type WakeStatus = 'pending' | 'held-quota' | 'dispatched' | 'completed' | 'failed' | 'superseded';
export type ProviderClass = 'cli' | 'external-worker' | 'inbox-only' | 'api' | 'local' | 'unknown';

export type EventSource = 'internal' | 'github' | 'owner' | 'coordinator' | 'reconciler' | 'timer' | 'api';
export type EventStatus = 'pending' | 'processing' | 'delivered' | 'ignored' | 'dead';

export type OrchEventType =
  | 'workflow.created'
  | 'task.completed'
  | 'task.claimed'
  | 'task.adopted'
  | 'implementation.completed'
  | 'review.submitted'
  | 'review.consolidated'
  | 'revision.pushed'
  | 'checks.completed'
  | 'quota.recovered'
  | 'agent.online'
  | 'reviewer.timeout'
  | 'owner.decision'
  | 'coordinator.decision'
  | 'handover.requested'
  | 'coordinator.failover'
  | 'lease.expired'
  | 'github.comment';

export interface OrchEventInput {
  type: OrchEventType;
  source: EventSource;
  idempotencyKey: string;
  projectId?: string | null;
  workflowId?: string | null;
  parentId?: string | null;
  relatedIds?: string[];
  actor?: string | null;
  target?: string | null;
  githubRef?: string | null;
  sha?: string | null;
  payload?: Record<string, unknown>;
  maxAttempts?: number;
}

export interface OrchEvent extends Required<Omit<OrchEventInput, 'maxAttempts'>> {
  id: number;
  status: EventStatus;
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: number;
  lastError: string | null;
  createdAt: number;
  deliveredAt: number | null;
}

export interface ReviewPolicy {
  reviewers: string[];          // agents asked to review every revision
  quorum: number;               // verdicts needed (for the current SHA) before consolidation
  fallbackReviewers: string[];  // used when a reviewer times out / fails
  reviewTimeoutMs: number;
  reworkLimit: number;          // max automatic rework rounds before WAITING_FOR_OWNER
  coordinatorAgentId: string | null; // preferred acting coordinator; dynamic fallback selects another peer if unavailable
  fallbackCoordinators?: string[];    // peer coordinators eligible to take over temporary coordination lease
  integratorAgentId: string | null;  // null → skip INTEGRATING
  fallbackIntegrators?: string[];    // peer integrators eligible if primary integrator unavailable
  verifierAgentId: string | null;    // null → skip VERIFYING
  maxDelegationDepth?: number;       // default 4; prevents infinite peer delegation chains
}

export const DEFAULT_POLICY: ReviewPolicy = {
  reviewers: [],
  quorum: 1,
  fallbackReviewers: [],
  reviewTimeoutMs: 6 * 3600_000,
  reworkLimit: 3,
  coordinatorAgentId: null,
  fallbackCoordinators: [],
  integratorAgentId: null,
  fallbackIntegrators: [],
  verifierAgentId: null,
  maxDelegationDepth: 4,
};

export interface WorkflowCheckpoint {
  branch: string | null;
  sha: string | null;
  worktreePath: string | null;
  diffSummary: string;
  testsStatus: string;
  nextAction: string;
  updatedBy: string;
  updatedAt: number;
}

export interface ExecutionLease {
  id: string;
  resourceKey: string;
  leaseType: LeaseType;
  ownerAgentId: string;
  workflowId: string | null;
  taskId: string | null;
  fencingToken: number;
  acquiredAt: number;
  heartbeatAt: number;
  expiresAt: number;
  releasedAt: number | null;
  status: LeaseStatus;
  reason: string;
}

export interface LeaseAuditRecord {
  id: number;
  ts: number;
  resourceKey: string;
  leaseType: LeaseType;
  action: 'acquire' | 'renew' | 'release' | 'expire' | 'takeover' | 'revoke' | 'reject-stale';
  actor: string;
  fromOwner: string | null;
  toOwner: string | null;
  fencingToken: number;
  detail: string;
}

export interface Workflow {
  id: string;
  projectId: string | null;
  title: string;
  taskType: string;
  state: WorkflowState;
  resumeState: WorkflowState | null; // where to return after WAITING_FOR_QUOTA / WAITING_FOR_AGENT
  revision: number;
  sha: string | null;
  branch: string | null;
  githubRef: string | null;          // "owner/repo#123"
  acceptanceCriteria: string;
  brief: string;
  policy: ReviewPolicy;
  reworkCount: number;
  responsibleAgentId: string;
  fallbackAgentIds: string[];
  nextAction: string;
  nextExpectedEvent: string | null;
  waitingReason: string | null;
  lastWakeAt: number | null;
  lastWakeReason: string | null;
  parentWorkflowId: string | null;
  initiatorAgentId?: string | null;
  coordinatorAgentId?: string | null;
  coordinatorFencingToken?: number;
  worktreePath?: string | null;
  fileScope?: string[];
  priority?: TaskPriority;
  requiredCapabilities?: string[];
  dependencies?: string[];
  relatedGdd?: string | null;
  blocker?: string | null;
  checkpoint?: WorkflowCheckpoint | null;
  fingerprint?: string | null;
  delegationDepth?: number;
  roleAssignments?: Partial<Record<DynamicRole, string>>;
  createdAt: number;
  updatedAt: number;
}

export interface ReviewRecord {
  workflowId: string;
  revision: number;
  sha: string | null;
  reviewer: string;
  verdict: Verdict;
  summary: string;
  taskId: string | null;
  source: EventSource;
  submittedAt: number;
}

export interface WakeRecord {
  id: string;
  idempotencyKey: string;
  workflowId: string;
  agentId: string;
  kind: WakeKind;
  revision: number;
  sha: string | null;
  reason: string;
  context: string;          // compact wake-up prompt
  status: WakeStatus;
  taskId: string | null;
  providerClass: ProviderClass;
  intendedState: WorkflowState; // workflow state once this wake is actually dispatched
  createdAt: number;
  dispatchedAt: number | null;
  completedAt: number | null;
  attempts: number;
}

/** Plain-code ports the engine depends on. Production wires them to Office; tests mock them. */
export interface AgentInfo {
  exists: boolean;
  providerClass: ProviderClass;
  online: boolean; // CLI/API agents: true when the office can spawn them; external: fresh heartbeat
  capabilities?: string[];
  activeTasks?: number;
}

export interface QuotaDecision {
  allowed: boolean;
  poolId: string;
  state: string;
  reason: string;
  waitUntil: number | null;
}

export interface ExecutionPort {
  agentInfo(agentId: string): AgentInfo;
  quota(agentId: string): QuotaDecision;
  /** Create (idempotently, keyed by wake.idempotencyKey) the task that wakes an agent. Returns task id. */
  dispatch(wake: WakeRecord, wf: Workflow): string;
}

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): { cancel(): void };
}
