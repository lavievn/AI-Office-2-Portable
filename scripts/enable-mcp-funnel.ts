// One-command Tailscale Funnel setup for AI Office 2.0 Remote MCP Bridge.
// Exposes ONLY `/mcp/` subtree via Tailscale Funnel (keeping `/` Dashboard and `/3d` private on Tailnet),
// persists/reads `data/.mcp-token`, live-verifies the public HTTPS endpoint (GET + POST initialize),
// prints the ready-to-paste MCP URL, and copies it to clipboard.
import 'dotenv/config';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const PORT = Number(process.env.PORT ?? 4800);
const TOKEN_FILE = 'data/.mcp-token';

function loadOrCreateToken(): string {
  const fromEnv = (process.env.MCP_TOKEN || '').trim();
  if (fromEnv) return fromEnv;
  if (existsSync(TOKEN_FILE)) {
    const saved = readFileSync(TOKEN_FILE, 'utf8').trim();
    if (/^[0-9a-f]{32,}$/i.test(saved)) return saved;
  }
  const fresh = randomBytes(24).toString('hex');
  mkdirSync(dirname(TOKEN_FILE), { recursive: true });
  writeFileSync(TOKEN_FILE, `${fresh}\n`, { mode: 0o600 });
  return fresh;
}

function copyClipboard(text: string): boolean {
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('clip', [], { input: text, stdio: ['pipe', 'ignore', 'ignore'] });
      return r.status === 0;
    }
    if (process.platform === 'darwin') {
      const r = spawnSync('pbcopy', [], { input: text, stdio: ['pipe', 'ignore', 'ignore'] });
      return r.status === 0;
    }
  } catch { /* ignore */ }
  return false;
}

async function selfTestEndpoint(url: string, label: string): Promise<{ ok: boolean; detail: string }> {
  try {
    const getRes = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (!getRes.ok) {
      const body = (await getRes.text().catch(() => '')).slice(0, 160);
      return { ok: false, detail: `${label} GET returned HTTP ${getRes.status}: ${body}` };
    }
    const postRes = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'self-test', version: '1.0' } } }),
      signal: AbortSignal.timeout(8000),
    });
    if (!postRes.ok) {
      const body = (await postRes.text().catch(() => '')).slice(0, 160);
      return { ok: false, detail: `${label} POST initialize returned HTTP ${postRes.status}: ${body}` };
    }
    const data: any = await postRes.json().catch(() => ({}));
    const srvName = data?.result?.serverInfo?.name;
    if (!srvName) {
      return { ok: false, detail: `${label} POST returned unexpected JSON: ${JSON.stringify(data).slice(0, 160)}` };
    }
    return { ok: true, detail: `${label} OK (${srvName})` };
  } catch (e: any) {
    return { ok: false, detail: `${label} failed: ${e?.message ?? String(e)}` };
  }
}

async function main() {
  console.log('============================================================');
  console.log('  AI Office 2.0 - Remote MCP Bridge (Tailscale Funnel)');
  console.log('  Chi mo nhanh /mcp/ cho ChatGPT / Claude / Gemini (Web & Mobile)');
  console.log('  Dashboard / va /3d van giu rieng tu trong mang Tailnet!');
  console.log('============================================================\n');

  const token = loadOrCreateToken();

  // Check local AI Office server first
  const localUrl = `http://127.0.0.1:${PORT}/mcp/${token}`;
  const localCheck = await selfTestEndpoint(localUrl, 'Local AI Office');
  if (!localCheck.ok) {
    console.error(`[LOI] ${localCheck.detail}`);
    console.error('Hay chac chan ban da restart AI Office 2.0 (start-windows.bat) sau khi git pull!');
    process.exit(1);
  }
  console.log(`[OK]  ${localCheck.detail}`);

  let dns = '';
  try {
    const raw = execFileSync('tailscale', ['status', '--json'], { encoding: 'utf8', timeout: 8000 });
    const parsed = JSON.parse(raw || '{}');
    dns = String(parsed?.Self?.DNSName ?? '').replace(/\.$/, '').trim();
  } catch (e: any) {
    console.error('[LOI] Khong goi duoc lenh `tailscale status --json`:', e?.message ?? String(e));
    console.error('Hay kiem tra Tailscale da cai dat va dang nhap chua.');
    process.exit(1);
  }

  if (!dns) {
    console.error('[LOI] Khong doc duoc ten mien Tailscale (*.ts.net). Hay kiem tra MagicDNS da bat tren Tailscale chua.');
    process.exit(1);
  }

  // Clean up old exact-match `/mcp` route (without trailing slash) that caused 404 on `/mcp/<token>`
  spawnSync('tailscale', ['funnel', '--set-path', '/mcp', 'off'], { stdio: 'ignore' });

  // IMPORTANT: trailing slash `/mcp/` registers a Go ServeMux subtree so `/mcp/<token>` matches!
  const target = `http://127.0.0.1:${PORT}/mcp/`;
  console.log(`[1/3] Dang mo Tailscale Funnel RIENG cho /mcp/ -> ${target} ...`);
  const res = spawnSync('tailscale', ['funnel', '--bg', '--set-path', '/mcp/', target], {
    stdio: 'inherit',
  });

  if (res.status !== 0) {
    console.error('\n[CANH BAO] Tailscale Funnel chua bat xong (exit ' + res.status + ').');
    console.error('Neu Tailscale in ra link https://login.tailscale.com/f/funnel?... o tren,');
    console.error('hay mo link do tren trinh duyet bam Enable 1 lan, roi chay lai file nay!');
    process.exit(1);
  }

  const mcpUrl = `https://${dns}/mcp/${token}`;
  console.log('\n[2/3] Dang tu kiem tra ket noi HTTPS cong khai qua Tailscale Funnel...');
  await new Promise(r => setTimeout(r, 1200));
  const pubCheck = await selfTestEndpoint(mcpUrl, 'Public Funnel');
  if (!pubCheck.ok) {
    console.error(`[CANH BAO] ${pubCheck.detail}`);
    console.error('\nTrang thai Tailscale Funnel hien tai:');
    spawnSync('tailscale', ['funnel', 'status'], { stdio: 'inherit' });
    console.error('\nGoi y: neu van bi 404 do route / cu dang chiem cong 443, hay chay:');
    console.error(`  tailscale funnel --bg ${PORT}`);
    console.error('(nho dat DASHBOARD_PASSWORD trong .env neu mo ca cong 443).');
    process.exit(1);
  }

  const copied = copyClipboard(mcpUrl);
  console.log(`[OK]  ${pubCheck.detail}`);
  console.log('\n[3/3] THANH CONG!' + (copied ? ' (Da tu dong copy link vao Clipboard!)' : ''));
  console.log('      LUU Y: KHONG de lo link chua token nay len man hinh livestream!\n');
  console.log(`  MCP URL: ${mcpUrl}\n`);
  console.log('Cach dan vao ChatGPT (Web / App dien thoai) hoac Claude Web:');
  console.log('  1. Vao Settings -> Apps / Connectors -> Add MCP Server (Create as a plugin)');
  console.log('  2. Dan MCP URL o tren vao o Server URL');
  console.log('  3. Authentication: chon "No authentication" (token bi mat da nam trong link)');
  console.log('  4. Tick "I understand and want to continue" -> bam "Create as a plugin"');
  console.log('\nDe tat Funnel bat cu luc nao: tailscale funnel --set-path /mcp/ off');
}

main().catch(err => {
  console.error('[LOI]', err?.message ?? err);
  process.exit(1);
});
