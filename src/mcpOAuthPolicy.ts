/**
 * Petrichor — MCP OAuth authorization policy
 *
 * Explicit tool allowlist, project isolation,
 * identity binding and least-privilege access.
 */

import {
  McpOAuthError,
  type McpOAuthPrincipal,
  type OfficeScope,
} from './mcpOAuth.ts';

export interface OAuthPolicyConfig {
  agentId: string;
  taskIds?: readonly string[];
  projectIds: readonly string[];
  agentIds: readonly string[];
  extended: boolean;
  writes: boolean;
  dispatchEnabled?: boolean;
  communicationEnabled: boolean;
}

export interface OAuthToolRule {
  scope: OfficeScope;
  requiresWrite: boolean;
  requiresProject: boolean;
}

export const OAUTH_TOOL_RULES = Object.freeze({
  office_status: {
    scope: 'office:read',
    requiresWrite: false,
    requiresProject: false,
  },

  list_projects: {
    scope: 'office:read',
    requiresWrite: false,
    requiresProject: false,
  },

  office_list_tasks: {
    scope: 'office:read',
    requiresWrite: false,
    requiresProject: true,
  },

  office_get_task: {
    scope: 'office:read',
    requiresWrite: false,
    requiresProject: true,
  },

  office_route_task: {
    scope: 'office:read',
    requiresWrite: false,
    requiresProject: true,
  },

  office_assign_task: {
    scope: 'office:dispatch',
    requiresWrite: true,
    requiresProject: true,
  },

  office_retry_task: {
    scope: 'office:manage',
    requiresWrite: true,
    requiresProject: true,
  },

  office_worker_inbox: { scope: 'office:communicate', requiresWrite: false, requiresProject: true },
  office_worker_ack: { scope: 'office:communicate', requiresWrite: true, requiresProject: true },
  office_worker_claim: { scope: 'office:communicate', requiresWrite: true, requiresProject: true },
  office_worker_heartbeat: { scope: 'office:communicate', requiresWrite: true, requiresProject: true },
  office_worker_complete: { scope: 'office:communicate', requiresWrite: true, requiresProject: true },

  office_communication_feed: {
    scope: 'office:communicate',
    requiresWrite: false,
    requiresProject: true,
  },

  office_communication_inbox: {
    scope: 'office:communicate',
    requiresWrite: false,
    requiresProject: true,
  },

  office_communication_send: {
    scope: 'office:communicate',
    requiresWrite: true,
    requiresProject: true,
  },

  office_artifact_list: {
    scope: 'office:read',
    requiresWrite: false,
    requiresProject: true,
  },

  office_artifact_external: {
    scope: 'office:communicate',
    requiresWrite: true,
    requiresProject: true,
  },
} as const satisfies Record<string, OAuthToolRule>);

export type OAuthToolName = keyof typeof OAUTH_TOOL_RULES;

function envEnabled(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test(value ?? '');
}

export function loadOAuthPolicyConfig(
  env: NodeJS.ProcessEnv = process.env,
): OAuthPolicyConfig {
  const agentId = env.MCP_OAUTH_AGENT_ID?.trim();
  if (agentId !== 'nhang') throw Error('Explicit OAuth agent mapping to nhang required');
  const agentIds = (env.MCP_OAUTH_AGENT_IDS ?? '').split(',').map(v => v.trim()).filter(Boolean);
  if (agentIds.some(id => !/^[a-zA-Z0-9_-]{1,80}$/.test(id) || /^(owner|admin|system|operator|coordinator|unspecified)$/i.test(id)))
    throw Error('Invalid OAuth target agent');

  const projectIds = Object.freeze([
    ...new Set(
      (env.MCP_OAUTH_PROJECT_IDS ?? '')
        .split(',')
        .map(value => value.trim())
        .filter(Boolean),
    ),
  ]);

  if (projectIds.includes('*')) {
    throw new Error(
      'Wildcard OAuth project access is prohibited',
    );
  }

  return Object.freeze({
    agentId,
    taskIds: env.MCP_OAUTH_TASK_IDS === undefined ? undefined : Object.freeze(env.MCP_OAUTH_TASK_IDS.split(',').map(s=>s.trim()).filter(Boolean)),
    projectIds,

    agentIds: Object.freeze(agentIds),
    extended: envEnabled(env.MCP_OAUTH_EXTENDED_READS),
    writes: envEnabled(env.MCP_OAUTH_WRITES_ENABLED),
    dispatchEnabled: envEnabled(env.MCP_OAUTH_DISPATCH_ENABLED),

    communicationEnabled: envEnabled(
      env.MCP_OAUTH_COMMUNICATION_ENABLED,
    ),
  });
}

export class McpOAuthPolicy {
  constructor(
    public readonly config: OAuthPolicyConfig,
  ) {}

  private assertIdentity(
    principal: McpOAuthPrincipal,
  ): void {
    if (
      principal.authenticationType !== 'oauth' ||
      principal.id !== this.config.agentId
    ) {
      throw new McpOAuthError(
        'Unauthorized OAuth agent identity',
        403,
      );
    }

    if (principal.expiresAt <= Date.now()) {
      throw new McpOAuthError(
        'Access token expired',
        401,
      );
    }
  }

  private featureEnabled(scope: OfficeScope): boolean {
    switch (scope) {
      case 'office:read':
        return true;

      case 'office:dispatch':
        return Boolean(this.config.dispatchEnabled);

      case 'office:manage':
        return false;

      case 'office:communicate':
        return this.config.communicationEnabled;

      default:
        return false;
    }
  }

  canAccessProject(
    principal: McpOAuthPrincipal,
    projectId: string,
  ): boolean {
    this.assertIdentity(principal);

    return (
      typeof projectId === 'string' &&
      projectId.length > 0 &&
      this.config.projectIds.includes(projectId)
    );
  }

  assertProject(
    principal: McpOAuthPrincipal,
    projectId: string,
  ): void {
    if (!this.canAccessProject(principal, projectId)) {
      throw new McpOAuthError(
        'Project access denied',
        403,
      );
    }
  }

  allowedProjects(
    principal: McpOAuthPrincipal,
  ): readonly string[] {
    this.assertIdentity(principal);

    return [...this.config.projectIds];
  }

  isAvailable(name: OAuthToolName, readOnly = false): boolean {
    const rule = OAUTH_TOOL_RULES[name];
    if (!this.featureEnabled(rule.scope)) return false;
    if (rule.requiresWrite && (readOnly || !this.config.writes)) return false;
    if (['office_worker_inbox','office_worker_ack','office_worker_complete','office_worker_claim','office_worker_heartbeat'].includes(name)) return this.config.projectIds.length > 0;
    return !rule.requiresProject || (
      this.config.extended && this.config.agentIds.length > 0 && this.config.projectIds.length > 0
    );
  }

  assertTool(
    principal: McpOAuthPrincipal,
    toolName: string,
    options: { projectId?: string; readOnly?: boolean } = {},
  ): OAuthToolRule {
    this.assertIdentity(principal);
    if (!Object.hasOwn(OAUTH_TOOL_RULES, toolName)) throw new McpOAuthError('Tool denied', 403);
    const name = toolName as OAuthToolName;
    const rule = OAUTH_TOOL_RULES[name];
    if (!this.isAvailable(name, options.readOnly) || !principal.scopes.includes(rule.scope)) {
      throw new McpOAuthError('Tool denied', 403);
    }
    if (rule.requiresProject) this.assertProject(principal, options.projectId ?? '');
    return rule;
  }

  visibleTools(principal: McpOAuthPrincipal, readOnly = false): OAuthToolName[] {
    this.assertIdentity(principal);
    return (Object.keys(OAUTH_TOOL_RULES) as OAuthToolName[]).filter(name =>
      this.isAvailable(name, readOnly) && principal.scopes.includes(OAUTH_TOOL_RULES[name].scope)
    );
  }

  assertSender(
    principal: McpOAuthPrincipal,
    senderId: string,
  ): void {
    this.assertIdentity(principal);

    if (senderId !== this.config.agentId) {
      throw new McpOAuthError(
        'Agent impersonation denied',
        403,
      );
    }
  }

  toHubPrincipal(
    principal: McpOAuthPrincipal,
    readOnly = false,
  ) {
    this.assertIdentity(principal);

    const permissions = new Set<string>();

    if (principal.scopes.includes('office:read')) {
      permissions.add('hub:read');
      permissions.add('artifact:read');
    }

    if (
      principal.scopes.includes('office:communicate') &&
      this.config.communicationEnabled
    ) {
      permissions.add('hub:read');

      if (!readOnly && this.config.writes) {
        permissions.add('message:send');
        permissions.add('artifact:upload');
      }
    }

    return {
      id: this.config.agentId,
      type: 'agent' as const,
      projects: [...this.config.projectIds],
      permissions: [...permissions],
    };
  }
}