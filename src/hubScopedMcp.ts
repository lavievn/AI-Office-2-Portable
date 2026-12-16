import type { Express, Request } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import { CommunicationHub } from './communicationHub.ts';
import type { HubSecurity } from './hubSecurity.ts';
export function mountScopedHubMcp(app: Express, security: HubSecurity, db: DatabaseSync, office: any) {
  const hub = new CommunicationHub(db);
  const definitions = [
    {
      name: 'office_communication_feed',
      description: 'Scoped, bounded actual event history. Observation never wakes an agent.',
      inputSchema: {
        type: 'object',
        properties: {
          after: { type: 'string' },
          before: { type: 'string' },
          project: { type: 'string' },
          workflow: { type: 'string' },
          limit: { type: 'number' },
        },
      },
    },
    {
      name: 'office_communication_send',
      description:
        'Persist a message as the authenticated agent, with optional artifact IDs. Notification only; no execution.',
      inputSchema: {
        type: 'object',
        properties: {
          key: { type: 'string' },
          projectId: { type: 'string' },
          recipientIds: { type: 'array', items: { type: 'string' } },
          eventType: { type: 'string' },
          content: { type: 'string' },
          workflowId: { type: 'string' },
          taskId: { type: 'string' },
          revision: { type: 'integer' },
          sha: { type: 'string' },
          attachmentIds: { type: 'array', items: { type: 'string' } },
        },
        required: ['key', 'projectId', 'recipientIds', 'eventType', 'content'],
      },
    },
    {
      name: 'office_artifact_register',
      description:
        'Snapshot a file inside an operator-approved artifact directory. No arbitrary filesystem access.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          name: { type: 'string' },
          path: { type: 'string' },
          taskId: { type: 'string' },
          workflowId: { type: 'string' },
          revision: { type: 'number' },
          sha: { type: 'string' },
        },
        required: ['projectId', 'name', 'path'],
      },
    },
    {
      name: 'office_artifact_external',
      description:
        'Register an approved-provider HTTPS build card without fetching content or changing sharing.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          name: { type: 'string' },
          externalUrl: { type: 'string' },
        },
        required: ['projectId', 'name', 'externalUrl'],
      },
    },
    {
      name: 'office_artifact_list',
      description: 'Read artifact metadata within the authenticated project scope.',
      inputSchema: {
        type: 'object',
        properties: {
          projectId: { type: 'string' },
          taskId: { type: 'string' },
          workflowId: { type: 'string' },
        },
      },
    },
  ];
  app.post('/agent-mcp', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      security.assertTransport(req);
      if (req.headers.origin && !security.origins.has(String(req.headers.origin)))
        throw Object.assign(Error('Origin denied'), { statusCode: 403 });
      const auth = String(req.headers.authorization ?? '');
      const p = auth.startsWith('Bearer ') ? security.credential(auth.slice(7), 'mcp') : null;
      if (!p) throw Object.assign(Error('Scoped MCP credential required'), { statusCode: 401 });
      const body = req.body;
      if (
        !body ||
        body.jsonrpc !== '2.0' ||
        Array.isArray(body) ||
        !['string', 'number', 'undefined'].includes(typeof body.id)
      )
        throw Error('Invalid JSON-RPC request');
      const reply = (result: unknown) => res.json({ jsonrpc: '2.0', id: body.id ?? null, result });
      if (body.method === 'initialize')
        return reply({
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: { name: 'AI Office scoped Hub MCP', version: '1.0' },
        });
      if (body.method === 'notifications/initialized') return res.status(202).end();
      if (body.method === 'ping') return reply({});
      if (body.method === 'tools/list') return reply({ tools: definitions });
      if (body.method !== 'tools/call')
        return res.json({
          jsonrpc: '2.0',
          id: body.id ?? null,
          error: { code: -32601, message: 'Method not found' },
        });
      const name = String(body.params?.name ?? ''),
        args = body.params?.arguments ?? {};
      const permissions: Record<string, string> = {
        office_communication_feed: 'hub:read',
        office_communication_send: 'message:send',
        office_artifact_register: 'artifact:upload',
        office_artifact_external: 'artifact:upload',
        office_artifact_list: 'artifact:read',
      };
      if (!Object.hasOwn(permissions, name) || !p.permissions?.includes(permissions[name]))
        throw Object.assign(Error('Tool/capability denied'), { statusCode: 403 });
      let value: unknown;
      if (
        process.env.MCP_READ_ONLY === 'true' &&
        !['office_communication_feed', 'office_artifact_list'].includes(name)
      )
        throw Object.assign(Error('MCP is read-only'), { statusCode: 403 });

      if (name === 'office_communication_feed') value = hub.page(args, p);
      else if (name === 'office_communication_send') {
        value = hub.send(p, { ...args, action: 'notify' });
        office.emit('changed');
      } else {
        const store = office.hubArtifacts;
        if (!store) throw Error('Artifact service unavailable');
        value =
          name === 'office_artifact_list'
            ? store.list(p, args)
            : name === 'office_artifact_external'
              ? store.external(p, args)
              : await store.registerLocal(p, args, String(args.path ?? ''));
      }
      return reply({ content: [{ type: 'text', text: JSON.stringify(value) }], isError: false });
    } catch (error: any) {
      res
        .status(error.statusCode ?? 400)
        .json({
          jsonrpc: '2.0',
          id: req.body?.id ?? null,
          error: { code: -32000, message: error.code ? 'Artifact I/O rejected' : error.message },
        });
    }
  });
}
