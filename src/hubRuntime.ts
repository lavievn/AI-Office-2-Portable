import type { Express, Request, Response, NextFunction } from 'express';
import type { IncomingMessage } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { HubSecurity, takeHubMasterKey } from './hubSecurity.ts';
import { mountSecurityRoutes, securityHeaders } from './hubSecurityRoutes.ts';
export function localRequest(req: IncomingMessage) {
  let hostname = '';
  try {
    hostname = new URL('http://' + req.headers.host).hostname.replace(/^\[|\]$/g, '');
  } catch {
    return false;
  }
  return (
    ['localhost', '127.0.0.1', '::1'].includes(hostname) &&
    ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') &&
    !req.headers['x-forwarded-for']
  );
}
export function createHubRuntime(
  app: Express,
  db: DatabaseSync,
  config?: {
    enabled: boolean;
    origins: string[];
    masterKey?: Buffer;
    remoteEnabled?: boolean;
    commitSha?: string;
    clean?: boolean;
    trustProxy?: boolean;
    pdfBuild?: string;
  },
) {
  const suppliedKey = takeHubMasterKey();
  const enabled = config?.enabled ?? process.env.HUB_AUTH_ENABLED === 'true';
  const security = enabled
    ? new HubSecurity(db, {
        origins: config?.origins ?? (process.env.HUB_HTTPS_ORIGINS ?? '').split(',').filter(Boolean),
        masterKey: config?.masterKey ?? suppliedKey,
        trustLoopbackProxy: config?.trustProxy ?? process.env.HUB_TRUST_LOOPBACK_PROXY === 'true',
      })
    : undefined;
  const remoteEnabled = config?.remoteEnabled ?? process.env.HUB_REMOTE_ENABLED === 'true';
  let commitSha = config?.commitSha ?? '',
    clean = config?.clean ?? false;
  if (security && !config) {
    try {
      commitSha = execFileSync('git', ['rev-parse', 'HEAD'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      clean = !execFileSync('git', ['status', '--porcelain'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      /* public gate remains closed */
    }
  }
  const remoteReleaseApproved = () => !!(security && remoteEnabled && clean && security.remoteGateValid(commitSha));
  const gateOpen = (req: IncomingMessage) => localRequest(req) || remoteReleaseApproved();
  if (!security)
    app.use((req, res, next) => {
      if (!localRequest(req) && /^\/(?:api\/)?communication(?:[./]|$)/i.test(req.path))
        return res.sendStatus(403);
      next();
    });
  if (security) {
    if (config?.trustProxy ?? process.env.HUB_TRUST_LOOPBACK_PROXY === 'true')
      app.set('trust proxy', 'loopback');
    app.use((req, res, next) => {
      securityHeaders(res);
      if (security.secure(req)) res.setHeader('Strict-Transport-Security', 'max-age=15552000');
      if (!gateOpen(req))
        return res.status(503).json({ error: 'Remote access is closed pending release approval' });
      if (!localRequest(req)) {
        try {
          security.assertTransport(req);
        } catch {
          return res.sendStatus(403);
        }
        // Positive list. Do not pass unknown paths, legacy dashboards, file service or MCP aliases to the host app.
        if (
          !/^\/(?:|communication|hub-login|agent-mcp|api\/communication\/[a-zA-Z0-9_/-]+|(?:js|css)\/(?:communication|hub-[a-z-]+)\.(?:js|css)|vendor\/hub-pdf\/pdf(?:\.worker)?\.mjs|vendor\/fonts\/[\w./-]+)$/.test(
            req.path,
          ) ||
          req.path.includes('..')
        )
          return res.sendStatus(403);
      }
      if (
        ['/', '/index.html', '/3d', '/3d.html', '/communication.html'].includes(
          req.path.toLowerCase().replace(/\/+$/, '') || '/',
        )
      )
        return res.redirect('/communication');
      next();
    });
    mountSecurityRoutes(app, security);
    app.get('/hub-login', (req, res) => {
      try {
        security.assertTransport(req);
        res.type('html').send(readFileSync('public/hub-login.html', 'utf8'));
      } catch (error: any) {
        res.status(error.statusCode ?? 403).send('Use the configured HTTPS address.');
      }
    });
    app.get('/communication', (req, res) => {
      try {
        if (!security.session(req)) return res.redirect('/hub-login');
        const html = readFileSync('public/communication.html', 'utf8')
          .replace(/<script>\s*window\.__OFFICE_TOKEN__\s*=.*?<\/script>/s, '')
          .replace('</head>', '<meta name="hub-auth" content="session"></head>');
        if (html.includes('%%OFFICE_TOKEN%%') || !html.includes('name="hub-auth"'))
          throw Error('Invalid Hub template');
        res.type('html').send(html);
      } catch (error: any) {
        res.status(error.statusCode ?? 403).send('Use the configured HTTPS address.');
      }
    });
  }
  for (const asset of ['pdf.mjs', 'pdf.worker.mjs']) {
    app.get('/vendor/hub-pdf/' + asset, (_req, res) =>
      res
        .type('text/javascript')
        .sendFile(asset, { root: resolve(config?.pdfBuild ?? 'node_modules/pdfjs-dist/build') }),
    );
  }
  return {
    security,
    oauthOutboundAllowed: () => remoteReleaseApproved(),
    oauthRemoteAllowed: (req: Request) => {
      if (!security) return true;
      if (!gateOpen(req)) return false;
      try { security.assertTransport(req); return true; } catch { return false; }
    },
    allowHost: (req: Request) =>
      !!security && security.secure(req) && security.origins.has(`https://${req.headers.host}`),
    apiBoundary: (req: Request, res: Response, next: NextFunction) => {
      if (!security) return false;
      if (req.path.startsWith('/communication/')) {
        try {
          security.actor(req, !['GET', 'HEAD'].includes(req.method));
          next();
        } catch (error: any) {
          res.status(error.statusCode ?? 403).json({ error: error.message });
        }
        return true;
      }
      if (!localRequest(req)) {
        res.status(403).json({ error: 'Legacy administrative API is not exposed to remote sessions' });
        return true;
      }
      return false;
    },
    socketAllowed: (req: IncomingMessage, url: URL) => {
      if (!security)
        return url.searchParams.get('channel') === 'communication' && !localRequest(req) ? false : null;
      if (!gateOpen(req)) return false;
      try {
        if (url.searchParams.get('channel') === 'communication') {
          security.assertTransport(req, true);
          return !!security.session(req);
        }
        return localRequest(req) ? null : false;
      } catch {
        return false;
      }
    },
  };
}
