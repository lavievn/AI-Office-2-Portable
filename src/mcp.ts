// Real MCP Client Manager using @modelcontextprotocol/sdk
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { repo } from './db.ts';
import type { McpServerConfig } from './types.ts';

async function withMcpClient<T>(cfg: McpServerConfig, fn: (client: Client) => Promise<T>): Promise<T> {
  if (!cfg.enabled) throw new Error(`MCP server "${cfg.name}" is disabled`);
  const client = new Client({ name: 'ai-office-2', version: '2.0.0' }, { capabilities: {} });
  let transport: StdioClientTransport | StreamableHTTPClientTransport;
  if (cfg.transport === 'stdio') {
    if (!cfg.command) throw new Error(`MCP server "${cfg.name}" missing command`);
    transport = new StdioClientTransport({
      command: cfg.command,
      args: cfg.args ?? [],
    });
  } else if (cfg.transport === 'http') {
    if (!cfg.url) throw new Error(`MCP server "${cfg.name}" missing url`);
    transport = new StreamableHTTPClientTransport(new URL(cfg.url));
  } else {
    throw new Error(`Unsupported MCP transport: ${cfg.transport}`);
  }
  try {
    await client.connect(transport);
    return await fn(client);
  } finally {
    try { await client.close(); } catch {}
  }
}

export async function listMcpTools(serverName?: string): Promise<Array<{ server: string; tools: Array<{ name: string; description?: string }> }>> {
  const servers = serverName
    ? [repo.getMcpServer(serverName)].filter((x): x is McpServerConfig => Boolean(x))
    : repo.listMcpServers().filter(s => s.enabled);

  if (serverName && servers.length === 0) {
    throw new Error(`MCP server "${serverName}" not found`);
  }

  const results: Array<{ server: string; tools: Array<{ name: string; description?: string }> }> = [];
  for (const s of servers) {
    const list = await withMcpClient(s, async (client) => {
      const res = await client.listTools();
      return (res.tools ?? []).map(t => ({ name: t.name, description: t.description }));
    });
    results.push({ server: s.name, tools: list });
  }
  return results;
}

export async function callMcpTool(serverName: string, toolName: string, args: Record<string, unknown> = {}): Promise<string> {
  const cfg = repo.getMcpServer(serverName);
  if (!cfg) throw new Error(`MCP server "${serverName}" not found`);
  return withMcpClient(cfg, async (client) => {
    const res = await client.callTool({ name: toolName, arguments: args });
    return JSON.stringify(res.content ?? res, null, 2);
  });
}
