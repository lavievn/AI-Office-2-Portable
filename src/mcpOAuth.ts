/**
 * Petrichor — MCP OAuth authentication
 *
 * Auth0 JWT verification using remote JWKS.
 * Independent from legacy MCP token authentication.
 *
 * Security:
 * - RS256 only
 * - Explicit issuer and audience
 * - Explicit authorized client and subject
 * - Scope and permission intersection
 * - Fail-closed authentication
 */

import {
  createRemoteJWKSet,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from 'jose';

export const OFFICE_SCOPES = [
  'office:read',
  'office:dispatch',
  'office:manage',
  'office:communicate',
] as const;

export type OfficeScope = typeof OFFICE_SCOPES[number];

export interface McpOAuthConfig {
  communicationEnabled?: boolean;
  dispatchEnabled?: boolean;
  enabled: boolean;
  issuer: string;
  audience: string;
  clientId: string;
  allowedSubject: string;
  resourceUrl: string;
}

export interface McpOAuthPrincipal {
  id: string;
  subject: string;
  clientId: string;
  scopes: readonly OfficeScope[];
  expiresAt: number;
  authenticationType: 'oauth';
}

export class McpOAuthError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number = 401,
    public readonly requiredScope?: OfficeScope,
  ) {
    super(message);
    this.name = 'McpOAuthError';
  }
}

function isEnabled(value: string | undefined): boolean {
  return /^(1|true|yes|on)$/i.test(value ?? '');
}

function requireHttpsUrl(
  value: string,
  name: string,
): string {
  let url: URL;

  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be a valid URL`);
  }

  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error(`${name} must be a secure HTTPS URL`);
  }

  return url.toString();
}

export function loadMcpOAuthConfig(
  env: NodeJS.ProcessEnv = process.env,
): McpOAuthConfig {
  const enabled = isEnabled(env.MCP_OAUTH_ENABLED);

  const config: McpOAuthConfig = {
    enabled,
    issuer: (env.MCP_OAUTH_ISSUER ?? '').trim(),
    communicationEnabled: /^(1|true|yes|on)$/i.test(env.MCP_OAUTH_COMMUNICATION_ENABLED ?? ''),
    dispatchEnabled: isEnabled(env.MCP_OAUTH_DISPATCH_ENABLED),
    audience: (env.MCP_OAUTH_AUDIENCE ?? '').trim(),
    clientId: (env.MCP_OAUTH_CLIENT_ID ?? '').trim(),
    allowedSubject:
      (env.MCP_OAUTH_ALLOWED_SUBJECT ?? '').trim(),
    resourceUrl:
      (env.MCP_OAUTH_RESOURCE_URL ?? '').trim(),
  };

  if (!enabled) {
    return config;
  }

  for (const [key, value] of Object.entries(config)) {
    if (typeof value === 'string' && !value) {
      throw new Error(
        `Missing required MCP OAuth configuration: ${key}`,
      );
    }
  }

  config.issuer = requireHttpsUrl(
    config.issuer,
    'MCP_OAUTH_ISSUER',
  );

  if (new URL(config.issuer).pathname !== '/') {
    throw new Error('Invalid Auth0 issuer path');
  }

  config.resourceUrl = requireHttpsUrl(
    config.resourceUrl,
    'MCP_OAUTH_RESOURCE_URL',
  );

  if (config.audience !== config.resourceUrl) {
    throw new Error(
      'MCP OAuth audience must match the resource URL',
    );
  }

  return config;
}

export class McpOAuth {
  private readonly jwks?: JWTVerifyGetKey;

  constructor(
    public readonly config: McpOAuthConfig,
    resolveKey?: JWTVerifyGetKey,
  ) {
    if (config.enabled) {
      const jwksUrl = new URL(
        '.well-known/jwks.json',
        config.issuer,
      );

      this.jwks = resolveKey ?? createRemoteJWKSet(jwksUrl, {
        timeoutDuration: 5000,
        cooldownDuration: 30000,
        cacheMaxAge: 600000,
      });
    }
  }

  get enabled(): boolean {
    return this.config.enabled;
  }

  get metadataUrl(): string {
    const resource = new URL(this.config.resourceUrl);

    return (
      resource.origin +
      '/.well-known/oauth-protected-resource' +
      resource.pathname
    );
  }

  getResourceMetadata() {
    if (!this.enabled) {
      throw new McpOAuthError(
        'MCP OAuth is disabled',
        503,
      );
    }

    const scopesSupported: string[] = ['office:read'];
    if (this.config.communicationEnabled) {
      scopesSupported.push('office:communicate');
    }
    if (this.config.dispatchEnabled) {
      scopesSupported.push('office:dispatch');
    }
    // Not an Office permission: lets the authorization server issue a refresh token (RFC 6749/OIDC).
    // Access control still depends only on OFFICE_SCOPES present in both scope and permissions.
    scopesSupported.push('offline_access');

    return {
      resource: this.config.resourceUrl,
      authorization_servers: [
        this.config.issuer,
      ],
      scopes_supported: scopesSupported,
      bearer_methods_supported: ['header'],
    };
  }

  getChallenge(): string {
    return (
      `Bearer resource_metadata="${this.metadataUrl}", scope="office:read offline_access"`
    );
  }

  async authenticate(
    authorization: string | undefined,
  ): Promise<McpOAuthPrincipal> {
    if (!this.enabled || !this.jwks) {
      throw new McpOAuthError(
        'MCP OAuth is disabled',
        503,
      );
    }

    const header = authorization ?? '';

    const match = /^Bearer\s+(\S+)$/i.exec(header);

    if (!match) {
      throw new McpOAuthError(
        'Bearer access token required',
      );
    }

    const token = match[1];

    if (token.length > 16384) {
      throw new McpOAuthError(
        'Invalid access token',
      );
    }

    let payload: JWTPayload;

    try {
      const verified = await jwtVerify(
        token,
        this.jwks,
        {
          issuer: this.config.issuer,
          audience: this.config.audience,
          algorithms: ['RS256'],
          requiredClaims: [
            'iss',
            'sub',
            'aud',
            'exp',
            'iat',
          ],
          clockTolerance: 0,
        },
      );

      payload = verified.payload;
    } catch {
      throw new McpOAuthError(
        'Invalid or expired access token',
      );
    }

    if (
      typeof payload.sub !== 'string' ||
      payload.sub !== this.config.allowedSubject
    ) {
      throw new McpOAuthError(
        'Identity is not authorized',
        403,
      );
    }

    const authorizedParty =
      typeof payload.azp === 'string'
        ? payload.azp
        : undefined;

    const clientIdClaim =
      typeof payload.client_id === 'string'
        ? payload.client_id
        : undefined;

    if (
      authorizedParty &&
      clientIdClaim &&
      authorizedParty !== clientIdClaim
    ) {
      throw new McpOAuthError(
        'Conflicting client identity',
        403,
      );
    }

    const clientId =
      authorizedParty ?? clientIdClaim ?? '';

    const malformedClientClaim = [payload.azp, payload.client_id].some(
      value => value !== undefined && (typeof value !== 'string' || value.length === 0),
    );
    if (
      payload.sub.endsWith('@clients') ||
      payload.gty === 'client-credentials' ||
      malformedClientClaim ||
      clientId !== this.config.clientId
    ) {
      throw new McpOAuthError(
        'OAuth client is not authorized',
        403,
      );
    }

    const tokenScopes = new Set(
      typeof payload.scope === 'string'
        ? payload.scope.split(/\s+/).filter(Boolean)
        : [],
    );

    if ((Array.isArray(payload.aud) && !payload.aud.every(v => typeof v === 'string')) ||
        (Array.isArray(payload.permissions) && !payload.permissions.every(v => typeof v === 'string'))) {
      throw new McpOAuthError('Invalid signed claims', 401);
    }
    const tokenPermissions = new Set(Array.isArray(payload.permissions) ? payload.permissions : []);

    // A permission must exist in both the delegated
    // OAuth scope and the Auth0 RBAC permissions.
    const scopes = Object.freeze(
      OFFICE_SCOPES.filter(
        scope =>
          tokenScopes.has(scope) &&
          tokenPermissions.has(scope),
      ),
    );

    if (scopes.length === 0) {
      throw new McpOAuthError(
        'No authorized Petrichor permissions',
        403,
        'office:read',
      );
    }

    if (typeof payload.exp !== 'number') {
      throw new McpOAuthError(
        'Invalid token expiration',
      );
    }

    return Object.freeze({
      id: 'nhang',
      subject: payload.sub,
      clientId,
      scopes,
      expiresAt: payload.exp * 1000,
      authenticationType: 'oauth' as const,
    });
  }

  requireScope(
    principal: McpOAuthPrincipal,
    scope: OfficeScope,
  ): void {
    if (principal.expiresAt <= Date.now()) {
      throw new McpOAuthError(
        'Access token expired',
        401,
      );
    }

    if (!principal.scopes.includes(scope)) {
      throw new McpOAuthError(
        `Required permission: ${scope}`,
        403,
      );
    }
  }
}