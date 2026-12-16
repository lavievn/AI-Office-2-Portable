import type { Request, Response, Router } from 'express';
import { open } from 'node:fs/promises';
import type { HubPrincipal } from './communicationHub.ts';
import { redact } from './communicationHub.ts';
import type { HubArtifacts, ArtifactInput } from './hubArtifacts.ts';
export function mountArtifactRoutes(
  api: Router,
  deps: {
    store: HubArtifacts;
    actor: (req: Request, write?: boolean) => HubPrincipal;
    stepUp: (req: Request) => void;
    wrap: (fn: (req: Request, res: Response) => unknown) => any;
  },
) {
  const { store, actor, stepUp, wrap } = deps;
  api.get(
    '/communication/artifacts',
    wrap((req) => store.list(actor(req), req.query as any)),
  );
  api.post(
    '/communication/artifacts/upload',
    wrap(async (req) => {
      const p = actor(req, true);
      if (!req.is('application/octet-stream')) throw Error('Upload raw bytes as application/octet-stream');
      let input: ArtifactInput;
      try {
        input = JSON.parse(decodeURIComponent(String(req.headers['x-artifact-metadata'] ?? '')));
      } catch {
        throw Error('Artifact metadata header required');
      }
      return store.ingest(
        p,
        input,
        req,
        req.headers['content-length'] ? Number(req.headers['content-length']) : undefined,
      );
    }),
  );
  api.post(
    '/communication/artifacts/register',
    wrap((req) => store.registerLocal(actor(req, true), req.body, String(req.body?.path ?? ''))),
  );
  api.post(
    '/communication/artifacts/external',
    wrap((req) => store.external(actor(req, true), req.body)),
  );
  api.get(
    '/communication/artifacts/storage',
    wrap((req) => {
      const p = actor(req);
      if (p.type !== 'owner' && p.type !== 'operator') throw Error('Storage administration required');
      return { ...store.storage(p), stalled: p.type === 'owner' ? store.stalled(p) : [] };
    }),
  );
  api.get(
    '/communication/artifacts/:id',
    wrap((req) => store.get(actor(req), String(req.params.id))),
  );
  api.get(
    '/communication/artifacts/:id/content',
    wrap((req, res) => {
      const p = actor(req),
        id = String(req.params.id),
        a = store.get(p, id),
        path = store.content(p, id);
      res.setHeader('Content-Type', a.mime);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      res.setHeader(
        'Content-Disposition',
        `${req.query.download === '1' ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(a.name)}`,
      );
      if (a.mime === 'application/pdf')
        res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(a.name));
      res.sendFile(
        path,
        { acceptRanges: true, cacheControl: false, lastModified: false, etag: false },
        (error) => {
          if (error && !res.headersSent) res.status((error as any).statusCode ?? 404).end();
        },
      );
    }),
  );
  api.get(
    '/communication/artifacts/:id/text',
    wrap(async (req) => {
      const p = actor(req),
        id = String(req.params.id),
        a = store.get(p, id);
      if (!a.mime.startsWith('text/') && a.mime !== 'application/json')
        throw Error('Text preview unavailable');
      const handle = await open(store.content(p, id), 'r');
      try {
        const buffer = Buffer.alloc(256 * 1024);
        const r = await handle.read(buffer, 0, buffer.length, 0);
        return {
          text: redact(buffer.subarray(0, r.bytesRead).toString('utf8')),
          truncated: a.size > r.bytesRead || buffer.subarray(0, r.bytesRead).toString('utf8').length > 12000,
          mime: a.mime,
        };
      } finally {
        await handle.close();
      }
    }),
  );
  api.post(
    '/communication/artifacts/:id/verify',
    wrap((req) => store.verify(actor(req), String(req.params.id))),
  );
  api.post(
    '/communication/artifacts/:id/preserve',
    wrap((req) => {
      stepUp(req);
      if (typeof req.body?.preserved !== 'boolean') throw Error('Explicit preservation flag required');
      return store.preserve(actor(req, true), String(req.params.id), req.body.preserved);
    }),
  );
  api.get(
    '/communication/artifacts/policy/:project',
    wrap((req) => {
      if (actor(req).type !== 'owner') throw Error('Owner required');
      return store.policy(String(req.params.project));
    }),
  );
  api.post(
    '/communication/artifacts/policy',
    wrap((req) => {
      stepUp(req);
      return store.configure(String(req.body?.projectId ?? ''), req.body?.policy ?? {}, actor(req, true));
    }),
  );
  api.post(
    '/communication/artifacts/cleanup/plan',
    wrap((req) => {
      stepUp(req);
      return store.planCleanup(actor(req, true), Array.isArray(req.body?.ids) ? req.body.ids : []);
    }),
  );
  api.post(
    '/communication/artifacts/cleanup/confirm',
    wrap((req) => {
      stepUp(req);
      return store.cleanup(
        actor(req, true),
        String(req.body?.planId ?? ''),
        String(req.body?.confirmation ?? ''),
      );
    }),
  );
  api.post(
    '/communication/artifacts/orphans/:id/recover',
    wrap((req) => {
      stepUp(req);
      return store.recoverOrphan(
        actor(req, true),
        String(req.params.id),
        String(req.body?.confirmation ?? ''),
      );
    }),
  );
  api.post(
    '/communication/artifacts/staged/:id/recover',
    wrap((req) => {
      stepUp(req);
      return store.recoverStaged(
        actor(req, true),
        String(req.params.id),
        String(req.body?.confirmation ?? ''),
      );
    }),
  );
}
