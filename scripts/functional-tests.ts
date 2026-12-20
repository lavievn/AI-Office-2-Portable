import { randomUUID } from 'node:crypto';
// Phase 4 — Real Functional Test Suite (Tests 1–7)
// Runs against the LIVE Petrichor server and REAL local GGUF model (zero mocks).
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { join, resolve } from 'node:path';

const PORT = 4811;
const dashboardUser = 'fixture';
const dashboardPassword = randomUUID();
const TOKEN = 'functional-test-token-petrichor';
const BASE = `http://127.0.0.1:${PORT}`;
const TEST_DB = 'data/test-functional.db';
const TEST_WS = resolve('workspaces/test-functional');

interface TestResult {
  id: string;
  name: string;
  status: 'PASS' | 'FAIL' | 'BLOCKED';
  evidence: string;
}

const results: TestResult[] = [];

async function sleep(ms: number) {
  return new Promise(r => setTimeout(r, ms));
}

async function api(path: string, opts: { method?: string; body?: unknown } = {}) {
  const res = await fetch(`${BASE}/api${path}`, {
    method: opts.method ?? 'GET',
    headers: {
      'x-office-token': TOKEN,
      ...(opts.body ? { 'content-type': 'application/json' } : {}),
    },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${data.error ?? JSON.stringify(data)}`);
  return data;
}

// process.kill(-pid) signals a POSIX process group; on Windows it throws, which used to
// leave the test server running and break the persistence restart (Test 6).
function killServerTree(pid: number, signal: NodeJS.Signals) {
  if (process.platform === 'win32') {
    try { spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {}
    return;
  }
  try { process.kill(-pid, signal); } catch {}
}

async function startServer(): Promise<ChildProcess> {
  // Verify port is not already occupied by an orphaned server
  try {
    const r = await fetch(`${BASE}/health`);
    if (r.ok) throw new Error(`Port ${PORT} is already occupied before startServer()`);
  } catch (e: any) {
    if (String(e?.message).includes('already occupied')) throw e;
  }

  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server.ts'], {
    detached: true,
    env: {
      // This suite can run from an Office worker with production credentials in its environment.
      ...Object.fromEntries(Object.entries(process.env).filter(([name]) =>
        /^(Path|SystemRoot|ComSpec|PATHEXT|USERPROFILE|HOME|APPDATA|LOCALAPPDATA|ProgramFiles(?:\(x86\))?|OS|WINDIR|TEMP|TMP|TMPDIR)$/i.test(name))),
      MCP_OAUTH_ENABLED: 'false',
      LIVE_VIEWER_SYNC_ENABLED: 'false',
      PORT: String(PORT),
      DASHBOARD_USER: dashboardUser,
      DASHBOARD_PASSWORD: dashboardPassword,
      HOST: '127.0.0.1',
      OFFICE_TOKEN: TOKEN,
      DB_PATH: TEST_DB,
      LOCAL_LLM_URL: process.env.LOCAL_LLM_URL ?? 'http://127.0.0.1:1234/v1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr?.on('data', d => { stderr += d.toString(); });
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) return child;
    } catch {}
    await sleep(300);
  }
  if (child.pid) killServerTree(child.pid, 'SIGKILL');
  throw new Error(`Server failed to start on port ${PORT}. stderr:\n${stderr}`);
}

async function stopServer(child: ChildProcess) {
  if (!child.pid) return;
  killServerTree(child.pid, 'SIGTERM');
  await new Promise<void>(resolveDone => {
    const t = setTimeout(() => {
      if (child.pid) killServerTree(child.pid, 'SIGKILL');
      resolveDone();
    }, 3000);
    child.once('exit', () => { clearTimeout(t); resolveDone(); });
  });
  // Confirm port is actually closed
  for (let i = 0; i < 20; i++) {
    try {
      await fetch(`${BASE}/health`);
      await sleep(150);
    } catch {
      return;
    }
  }
}

async function waitForTask(taskId: string, timeoutMs = 120_000): Promise<any> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const detail = await api(`/tasks/${taskId}`);
    if (['done', 'failed', 'cancelled'].includes(detail.task.status)) return detail;
    await sleep(500);
  }
  throw new Error(`Task ${taskId} timed out after ${timeoutMs}ms`);
}

async function run() {
  // Clean slate for deterministic test DB & workspace
  for (const f of [TEST_DB, `${TEST_DB}-wal`, `${TEST_DB}-shm`]) {
    if (existsSync(f)) rmSync(f, { force: true });
  }
  if (existsSync(TEST_WS)) rmSync(TEST_WS, { recursive: true, force: true });
  mkdirSync(TEST_WS, { recursive: true });

  // Prepare real input file in test workspace
  const VERIFICATION_CODE = 'NEON-ALPHA-9472';
  writeFileSync(
    join(TEST_WS, 'project_brief.txt'),
    `Project Codename: Orion\nVerification Code: ${VERIFICATION_CODE}\nTarget Platform: Windows 11 & Linux\n`,
    'utf8',
  );

  let srv = await startServer();

  try {
    // Pre-check: Dashboard HTML & Provider probe
    const dashboard = await fetch(`${BASE}/`, {
      headers: { authorization: 'Basic ' + Buffer.from(dashboardUser + ':' + dashboardPassword).toString('base64') },
    });
    if (!dashboard.ok) throw new Error(`Dashboard HTTP ${dashboard.status}`);
    const html = await dashboard.text();
    if (!html.includes('Petrichor')) throw new Error('Dashboard HTML did not render');
    const prov = await api('/providers');
    const local = prov.providers.find((p: any) => p.id === 'local-openai');
    console.log('Provider probe local-openai:', local);
    if (!local?.online) {
      throw new Error(`Local OpenAI-compatible model server offline: ${local?.detail}`);
    }

    // Create dedicated test project
    const project = await api('/projects', {
      method: 'POST',
      body: {
        name: 'Functional Test Project',
        description: 'Automated real-tool functional verification project',
        workspacePath: TEST_WS,
      },
    });
    console.log('Created test project:', project.id);

    // Production seeds can include CLI agents. Keep execution and failover inside the local fixture.
    const localAgents = new Set(['assistant', 'dev', 'reviewer']);
    for (const agent of await api('/agents')) {
      await api('/agents/' + encodeURIComponent(agent.id), {
        method: 'PATCH',
        body: localAgents.has(agent.id)
          ? { provider: 'local-openai', baseUrl: process.env.LOCAL_LLM_URL ?? 'http://127.0.0.1:1234/v1',
              model: 'auto', fallbackAgentId: null }
          : { provider: 'observer', fallbackAgentId: null },
      });
    }
    await api('/agents/assistant', {
      method: 'PATCH',
      body: { permissionMode: 'plan', maxSteps: 4 },
    });

    // ---------------- TEST 1: Chat ----------------
    console.log('\n[Test 1] Running Chat test...');
    try {
      const t1 = await api('/tasks', {
        method: 'POST',
        body: {
          projectId: project.id,
          agentId: 'assistant',
          title: 'Test 1 - Basic Chat',
          prompt: 'Reply in one short sentence confirming you are online and state the result of 17 + 25.',
        },
      });
      const d1 = await waitForTask(t1.id);
      const ok = d1.task.status === 'done' && String(d1.task.result ?? '').includes('42');
      results.push({
        id: 'Test 1',
        name: 'Chat',
        status: ok ? 'PASS' : 'FAIL',
        evidence: `taskId=${t1.id.slice(0, 8)} status=${d1.task.status} response=${JSON.stringify(String(d1.task.result ?? '').slice(0, 180))}`,
      });
    } catch (e: any) {
      results.push({ id: 'Test 1', name: 'Chat', status: 'FAIL', evidence: e.message });
    }

    // ---------------- TEST 2: Tool Use (Read real file) ----------------
    console.log('\n[Test 2] Running Tool Use (read_file) test...');
    try {
      const t2 = await api('/tasks', {
        method: 'POST',
        body: {
          projectId: project.id,
          agentId: 'dev',
          title: 'Test 2 - Read Workspace File',
          prompt: 'Use the read_file tool to read "project_brief.txt" in the workspace and tell me the exact Verification Code and Project Codename found inside.',
        },
      });
      const d2 = await waitForTask(t2.id);
      const toolUsed = (d2.task.toolCalls ?? 0) >= 1 && d2.events.some((e: any) => e.kind === 'tool' && e.text.includes('read_file'));
      const foundCode = String(d2.task.result ?? '').includes(VERIFICATION_CODE);
      const ok = d2.task.status === 'done' && toolUsed && foundCode;
      results.push({
        id: 'Test 2',
        name: 'Tool Use',
        status: ok ? 'PASS' : 'FAIL',
        evidence: `taskId=${t2.id.slice(0, 8)} status=${d2.task.status} toolCalls=${d2.task.toolCalls} foundCode=${foundCode} result=${JSON.stringify(String(d2.task.result ?? '').slice(0, 200))}`,
      });
    } catch (e: any) {
      results.push({ id: 'Test 2', name: 'Tool Use', status: 'FAIL', evidence: e.message });
    }

    // ---------------- TEST 3: File Output (Create real file) ----------------
    console.log('\n[Test 3] Running File Output (write_file) test...');
    try {
      const t3 = await api('/tasks', {
        method: 'POST',
        body: {
          projectId: project.id,
          agentId: 'dev',
          title: 'Test 3 - Create File Output',
          prompt: 'Use the write_file tool to create a new file named "status_report.md" containing a heading "# Status Report" and the exact line "Petrichor real file creation verified." Then confirm once written.',
        },
      });
      const d3 = await waitForTask(t3.id);
      const outPath = join(TEST_WS, 'status_report.md');
      const fileExists = existsSync(outPath);
      const fileContent = fileExists ? readFileSync(outPath, 'utf8') : '';
      const ok = d3.task.status === 'done' && fileExists && fileContent.length > 10 && (d3.task.outputFiles ?? []).includes('status_report.md');
      results.push({
        id: 'Test 3',
        name: 'File Output',
        status: ok ? 'PASS' : 'FAIL',
        evidence: `taskId=${t3.id.slice(0, 8)} status=${d3.task.status} fileExists=${fileExists} outputFiles=${JSON.stringify(d3.task.outputFiles)} content=${JSON.stringify(fileContent.slice(0, 140))}`,
      });
    } catch (e: any) {
      results.push({ id: 'Test 3', name: 'File Output', status: 'FAIL', evidence: e.message });
    }

    // ---------------- TEST 4: Task Lifecycle (Create, Run, Complete, Dashboard State, Acceptance) ----------------
    console.log('\n[Test 4] Running Task Lifecycle test...');
    let persistedTaskId = '';
    try {
      const t4 = await api('/tasks', {
        method: 'POST',
        body: {
          projectId: project.id,
          agentId: 'dev',
          title: 'Test 4 - Lifecycle Verification',
          prompt: 'Use list_files to list files in the workspace and summarize what files exist.',
        },
      });
      persistedTaskId = t4.id;
      const d4 = await waitForTask(t4.id);
      const accepted = await api(`/tasks/${t4.id}/accept`, {
        method: 'POST',
        body: { accepted: 'approved', note: 'Verified by functional test suite' },
      });
      const snap = await api('/state');
      const inDashboard = snap.tasks.find((x: any) => x.id === t4.id);
      const ok = d4.task.status === 'done'
        && Boolean(d4.task.startedAt)
        && Boolean(d4.task.finishedAt)
        && accepted.accepted === 'approved'
        && inDashboard?.status === 'done'
        && inDashboard?.accepted === 'approved';
      results.push({
        id: 'Test 4',
        name: 'Task Lifecycle',
        status: ok ? 'PASS' : 'FAIL',
        evidence: `taskId=${t4.id.slice(0, 8)} status=${inDashboard?.status} accepted=${inDashboard?.accepted} events=${d4.events.length}`,
      });
    } catch (e: any) {
      results.push({ id: 'Test 4', name: 'Task Lifecycle', status: 'FAIL', evidence: e.message });
    }

    // ---------------- TEST 5: Error Handling (Real backend failure must fail cleanly) ----------------
    console.log('\n[Test 5] Running Error Handling test...');
    try {
      const brokenAgent = await api('/agents', {
        method: 'POST',
        body: {
          name: 'Broken Endpoint Agent',
          role: 'Error Test',
          departmentId: 'engineering',
          provider: 'local-openai',
          model: 'nonexistent-model',
          baseUrl: 'http://127.0.0.1:19999/v1',
          permissionMode: 'plan',
        },
      });
      const t5 = await api('/tasks', {
        method: 'POST',
        body: {
          projectId: project.id,
          agentId: brokenAgent.id,
          title: 'Test 5 - Real Error Handling',
          prompt: 'Hello, this should fail cleanly because the endpoint is unreachable.',
        },
      });
      const d5 = await waitForTask(t5.id, 20_000);
      const hasErrorEvent = d5.events.some((e: any) => e.kind === 'error');
      const ok = d5.task.status === 'failed' && Boolean(d5.task.error) && !d5.task.result && hasErrorEvent;
      results.push({
        id: 'Test 5',
        name: 'Error Handling',
        status: ok ? 'PASS' : 'FAIL',
        evidence: `taskId=${t5.id.slice(0, 8)} status=${d5.task.status} error=${JSON.stringify(d5.task.error)} hasErrorEvent=${hasErrorEvent}`,
      });
      await api(`/agents/${brokenAgent.id}`, { method: 'DELETE' });
    } catch (e: any) {
      results.push({ id: 'Test 5', name: 'Error Handling', status: 'FAIL', evidence: e.message });
    }

    // ---------------- TEST 7 (before restart): Multi-Agent Handoff & Review ----------------
    console.log('\n[Test 7] Running Multi-Agent (Developer -> Code Reviewer) test...');
    let multiAgentTaskId = '';
    try {
      const t7 = await api('/tasks', {
        method: 'POST',
        body: {
          projectId: project.id,
          agentId: 'dev',
          reviewerAgentId: 'reviewer',
          title: 'Test 7 - Multi-Agent Build & Review',
          prompt: 'Use write_file to create "math_helper.js" with a function `export function add(a, b) { return a + b; }`. Confirm when done.',
        },
      });
      multiAgentTaskId = t7.id;
      const d7 = await waitForTask(t7.id);
      if (!d7.task.reviewTaskId) {
        throw new Error(`Developer finished with status=${d7.task.status} but no reviewTaskId was spawned`);
      }
      const d7rev = await waitForTask(d7.task.reviewTaskId);
      const createdRel = (d7.task.outputFiles ?? []).find((f: string) => f.endsWith('math_helper.js'));
      const createdFull = createdRel ? join(TEST_WS, createdRel) : join(TEST_WS, 'math_helper.js');
      const fileExists = existsSync(createdFull) && readFileSync(createdFull, 'utf8').includes('add');
      const reviewerUsedTool = (d7rev.task.toolCalls ?? 0) >= 1;
      const ok = d7.task.status === 'done'
        && fileExists
        && d7rev.task.status === 'done'
        && d7rev.task.agentId === 'reviewer'
        && reviewerUsedTool;
      results.push({
        id: 'Test 7',
        name: 'Multi-Agent',
        status: ok ? 'PASS' : 'FAIL',
        evidence: `devTask=${t7.id.slice(0, 8)}(${d7.task.status}, file=${createdRel ?? 'missing'}) -> reviewTask=${d7.task.reviewTaskId.slice(0, 8)}(agent=${d7rev.task.agentId}, status=${d7rev.task.status}, toolCalls=${d7rev.task.toolCalls}, result=${JSON.stringify(String(d7rev.task.result ?? '').slice(0, 180))})`,
      });
    } catch (e: any) {
      results.push({ id: 'Test 7', name: 'Multi-Agent', status: 'FAIL', evidence: e.message });
    }

    // ---------------- TEST 6: Persistence across full server restart ----------------
    console.log('\n[Test 6] Restarting server to verify SQLite persistence...');
    try {
      await stopServer(srv);
      srv = await startServer();
      const tasksAfter = await api('/tasks');
      const projectsAfter = await api('/projects');
      const foundT4 = tasksAfter.find((x: any) => x.id === persistedTaskId);
      const foundT7 = tasksAfter.find((x: any) => x.id === multiAgentTaskId);
      const foundProj = projectsAfter.find((x: any) => x.id === project.id);
      const detailAfter = foundT4 ? await api(`/tasks/${foundT4.id}`) : null;
      const ok = Boolean(foundProj)
        && foundT4?.status === 'done'
        && foundT4?.accepted === 'approved'
        && (detailAfter?.events?.length ?? 0) > 0
        && Boolean(foundT7?.reviewTaskId);
      results.push({
        id: 'Test 6',
        name: 'Persistence',
        status: ok ? 'PASS' : 'FAIL',
        evidence: `After full restart: projectFound=${Boolean(foundProj)} totalTasks=${tasksAfter.length} t4Status=${foundT4?.status} t4Events=${detailAfter?.events?.length} t7ReviewLink=${foundT7?.reviewTaskId?.slice(0, 8)}`,
      });
    } catch (e: any) {
      results.push({ id: 'Test 6', name: 'Persistence', status: 'FAIL', evidence: e.message });
    }
  } finally {
    await stopServer(srv);
  }

  // Reorder Test 6 before Test 7 for clean display
  const ordered = ['Test 1', 'Test 2', 'Test 3', 'Test 4', 'Test 5', 'Test 6', 'Test 7']
    .map(id => results.find(r => r.id === id))
    .filter((x): x is TestResult => Boolean(x));

  console.log('\n==================== PHASE 4 FUNCTIONAL TEST RESULTS ====================');
  for (const r of ordered) {
    console.log(`${r.id} (${r.name}): ${r.status}`);
    console.log(`   Evidence: ${r.evidence}`);
  }
  const failed = ordered.filter(r => r.status !== 'PASS');
  console.log(`\nSummary: ${ordered.length - failed.length}/${ordered.length} PASSED`);
  if (failed.length) process.exit(1);
}

run().catch(err => {
  console.error('Fatal test suite error:', err);
  process.exit(1);
});
