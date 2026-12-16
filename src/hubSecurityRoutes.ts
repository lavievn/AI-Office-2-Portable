import type { Express, Request, Response } from 'express';
import type { HubSecurity } from './hubSecurity.ts';
export const HUB_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self'; connect-src 'self'; worker-src 'self'; frame-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
export function securityHeaders(res: Response) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Content-Security-Policy', HUB_CSP);
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
}
export function mountSecurityRoutes(app: Express, security: HubSecurity) {
  const wrap = (fn: (req: Request, res: Response) => unknown) => async (req: Request, res: Response) => {
    securityHeaders(res);
    try {
      const value = await fn(req, res);
      if (value !== undefined && !res.headersSent) res.json(value);
    } catch (error: any) {
      res.status(error.statusCode ?? 400).json({ error: error.message });
    }
  };
  const prefix = '/api/communication/auth';
  app.post(
    prefix + '/login',
    wrap(async (req, res) => {
      security.assertTransport(req, true);
      if (!security.configured())
        throw Object.assign(Error('Owner provisioning and HTTPS origin configuration are required'), {
          statusCode: 503,
        });
      const result = await security.login(
        req.body?.username,
        req.body?.password,
        req.ip ?? req.socket.remoteAddress ?? 'unknown',
        req.body?.totp,
      );
      res.setHeader('Set-Cookie', result.cookie);
      return { user: result.user, csrf: result.csrf, expiresAt: result.expiresAt };
    }),
  );
  app.get(
    prefix + '/session',
    wrap((req) => {
      const s = security.session(req);
      if (!s) throw Object.assign(Error('Sign in required'), { statusCode: 401 });
      return {
        user: {
          id: s.principal.id,
          username: s.username,
          role: s.principal.type,
          projects: s.principal.projects,
          permissions: s.principal.permissions,
        },
        csrf: s.csrf,
        expiresAt: s.expiresAt,
        stepUpUntil: s.stepUpUntil,
      };
    }),
  );
  app.post(
    prefix + '/logout',
    wrap((req, res) => {
      res.setHeader('Set-Cookie', security.logout(req));
      return { loggedOut: true };
    }),
  );
  app.post(
    prefix + '/revoke-sessions',
    wrap((req, res) => {
      security.requireOwnerStepUp(req);
      res.setHeader('Set-Cookie', security.logout(req, true));
      return { revoked: true };
    }),
  );
  app.post(
    prefix + '/step-up',
    wrap((req) => security.stepUp(req, String(req.body?.password ?? ''), String(req.body?.totp ?? ''))),
  );
  app.post(
    prefix + '/users',
    wrap((req) =>
      security.createUser(
        security.requireOwnerStepUp(req),
        String(req.body?.username ?? ''),
        String(req.body?.password ?? ''),
        String(req.body?.role ?? ''),
        req.body?.projects ?? [],
        req.body?.permissions ?? [],
      ),
    ),
  );
  app.get(
    prefix + '/users',
    wrap((req) => {
      const p = security.actor(req);
      if (p.type !== 'owner') throw Object.assign(Error('Owner required'), { statusCode: 403 });
      return security.db
        .prepare(
          'SELECT id,username,role,projects,permissions,disabled,totp_cipher IS NOT NULL AS mfaEnabled FROM hub_users ORDER BY created_at',
        )
        .all();
    }),
  );
  app.post(
    prefix + '/credentials',
    wrap((req) => security.provisionCredential(security.requireOwnerStepUp(req), req.body ?? {})),
  );
  app.post(
    prefix + '/credentials/:id/revoke',
    wrap((req) => security.revokeCredential(security.requireOwnerStepUp(req), String(req.params.id))),
  );
  app.get(
    prefix + '/audit',
    wrap((req) => {
      const p = security.actor(req);
      if (p.type !== 'owner') throw Object.assign(Error('Owner required'), { statusCode: 403 });
      return security.db
        .prepare('SELECT id,ts,actor,action,result FROM hub_auth_audit ORDER BY id DESC LIMIT 100')
        .all();
    }),
  );
  app.post(
    prefix + '/totp/enroll',
    wrap((req) => security.enrollTotp(security.requireOwnerStepUp(req))),
  );
  app.post(
    prefix + '/totp/confirm',
    wrap((req) => security.confirmTotp(security.requireOwnerStepUp(req), String(req.body?.code ?? ''))),
  );
  app.post(
    prefix + '/remote-gate',
    wrap((req) => security.approveRemoteGate(security.requireOwnerStepUp(req), req.body ?? {})),
  );
}
