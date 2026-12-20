// Petrichor Control Dashboard Client
// Strictly reflects real backend state over REST + WebSocket (zero simulated data).

import { presentAgent } from './agent-dialogues.js?v=office-fun-r2b';
import { DialogueDirector, installSpeechStyle, updateBubble } from './agent-speech.js?v=office-fun-r2b';
import { updateQuotaResets } from './quota-reset.js';
import { language } from './hub-language.js';
import { officeBrief } from './hub-summary.js';
const speech = new DialogueDirector();
const TOKEN = window.__OFFICE_TOKEN__;

const state = {
  view: /^[a-f0-9-]{36}$/i.test(new URLSearchParams(location.search).get('task') || '') ? 'tasks' : 'overview',
  snapshot: null,
  providersInfo: null,
  usage: null,
  selectedTaskId: /^[a-f0-9-]{36}$/i.test(new URLSearchParams(location.search).get('task') || '') ? new URLSearchParams(location.search).get('task') : null,
  selectedTaskDetail: null,
  selectedAgentId: null,
  selectedProjectId: null,
  taskStatusFilter: 'all',
  taskProjectFilter: 'all',
  handoffs: null,
  handoffRepo: '',
  externalClaims: null,
};

const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

const fmtTime = (ts) => ts ? new Date(ts).toLocaleTimeString() : '-';
const fmtDateTime = (ts) => ts ? new Date(ts).toLocaleString() : '-';

async function api(path, opts = {}) {
  const res = await fetch(`/api${path}`, {
    ...opts,
    headers: {
      'x-office-token': TOKEN,
      ...(opts.body && !(opts.body instanceof ArrayBuffer) ? { 'content-type': 'application/json' } : {}),
      ...(opts.headers ?? {}),
    },
    body: opts.body && typeof opts.body === 'object' && !(opts.body instanceof ArrayBuffer)
      ? JSON.stringify(opts.body)
      : opts.body,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

const formDrafts = new Map();

function getFormKey(form) {
  if (!form?.id) return null;
  if (form.id === 'agent-form') return `agent-form:${state.selectedAgentId || 'new'}`;
  return form.id;
}

function saveFormDraft(form) {
  const key = getFormKey(form);
  if (!key) return;
  const data = {};
  const multi = {};
  for (const el of form.elements) {
    if (!el.name) continue;
    if (el.type === 'checkbox') {
      multi[el.name] ??= [];
      if (el.checked) multi[el.name].push(el.value);
    } else if (el.type === 'radio') {
      if (el.checked) data[el.name] = el.value;
    } else {
      data[el.name] = el.value;
    }
  }
  formDrafts.set(key, { data, multi });
}

function clearFormDraft(form) {
  const key = getFormKey(form);
  if (key) formDrafts.delete(key);
}

function restoreFormDrafts(container) {
  if (!container) return;
  for (const form of container.querySelectorAll('form[id]')) {
    const key = getFormKey(form);
    const saved = key && formDrafts.get(key);
    if (!saved) continue;
    for (const el of form.elements) {
      if (!el.name) continue;
      if (el.type === 'checkbox' && saved.multi[el.name]) {
        el.checked = saved.multi[el.name].includes(el.value);
      } else if (el.type === 'radio' && saved.data[el.name] !== undefined) {
        el.checked = el.value === saved.data[el.name];
      } else if (saved.data[el.name] !== undefined) {
        el.value = saved.data[el.name];
      }
    }
  }
}

function isEditingActiveView() {
  const viewEl = document.getElementById(`view-${state.view}`);
  if (!viewEl) return false;
  const active = document.activeElement;
  if (active && viewEl.contains(active) && ['INPUT', 'TEXTAREA', 'SELECT'].includes(active.tagName)) {
    return true;
  }
  for (const form of viewEl.querySelectorAll('form[id]')) {
    const key = getFormKey(form);
    if (key && formDrafts.has(key)) return true;
  }
  return false;
}

document.querySelector('.main')?.addEventListener('input', (e) => {
  const form = e.target?.closest?.('form[id]');
  if (form) saveFormDraft(form);
});
document.querySelector('.main')?.addEventListener('change', (e) => {
  const form = e.target?.closest?.('form[id]');
  if (form) saveFormDraft(form);
});

async function loadHandoffs(repoName, force = false) {
  const params = new URLSearchParams();
  if (repoName) params.set('repo', repoName);
  if (force) params.set('force', '1');
  const q = params.toString() ? `?${params.toString()}` : '';
  state.handoffs = await api(`/github/handoffs${q}`).catch(err => ({ error: err.message, needsNeon: [], neonReviewed: [], availableRepos: [] }));
  if (state.handoffs?.repo) state.handoffRepo = state.handoffs.repo;
}

let auxRefreshInFlight = null;
let lastAuxRefreshAt = 0;
const AUX_REFRESH_TTL_MS = 45_000;

function refreshAuxiliary(force = false) {
  const needsInit = !state.providersInfo || !state.handoffs || !state.externalClaims;
  const stale = (Date.now() - lastAuxRefreshAt) >= AUX_REFRESH_TTL_MS;
  if (!force && !needsInit && !stale) return auxRefreshInFlight;
  if (auxRefreshInFlight && !force) return auxRefreshInFlight;

  const jobs = [];
  if (force || !state.externalClaims || stale) {
    jobs.push(
      api(`/external-claims${force ? '?force=1' : ''}`)
        .then(claims => { if (claims) state.externalClaims = claims; })
        .catch(() => null),
    );
  }
  if (force || !state.providersInfo || stale) {
    jobs.push(
      api(`/providers${force ? '?force=1' : ''}`)
        .then(info => { if (info) state.providersInfo = info; })
        .catch(() => null),
    );
  }
  if (force || !state.handoffs || stale) {
    jobs.push(loadHandoffs(state.handoffRepo, force).catch(() => null));
  }
  if (!jobs.length) return null;

  const p = Promise.allSettled(jobs).then(() => {
    lastAuxRefreshAt = Date.now();
    render(false);
  }).finally(() => {
    if (auxRefreshInFlight === p) auxRefreshInFlight = null;
  });
  auxRefreshInFlight = p;
  return p;
}

async function refreshAll(includeProviders = false, force = true) {
  try {
    const [snap, usage, qg, orch, workflows, selectedDetail] = await Promise.all([
      api('/state'),
      api('/usage?range=today').catch(() => null),
      api('/quota-guardian').catch(() => null),
      api('/orchestration/status').catch(() => null),
      api('/orchestration/workflows').catch(() => null),
      state.selectedTaskId ? api(`/tasks/${state.selectedTaskId}`).catch(() => null) : Promise.resolve(null),
    ]);
    state.snapshot = snap;
    state.usage = usage;
    if (qg) state.quotaGuardian = qg;
    if (orch) state.orchestration = orch;
    if (workflows) state.orchWorkflows = workflows;
    if (state.selectedTaskId) state.selectedTaskDetail = selectedDetail;
    render(force);
    // Hydrate slower external services (GitHub handoffs, provider CLI probes, external claims) in background
    void refreshAuxiliary(includeProviders);
  } catch (err) {
    const box = document.getElementById('perm-container');
    if (box) {
      box.innerHTML = `<div class="err-box" style="margin-bottom:12px">Backend API error: ${esc(err.message)} — <button class="btn sm" onclick="location.reload()">Reload</button></div>`;
    }
  }
}

function connectWs() {
  const el = document.getElementById('ws-status');
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws?token=${encodeURIComponent(TOKEN)}`);
  ws.onopen = () => {
    el.innerHTML = `<span class="dot ok"></span><span>Live connected</span>`;
  };
  ws.onclose = () => {
    el.innerHTML = `<span class="dot warn"></span><span>Reconnecting…</span>`;
    setTimeout(connectWs, 2000);
  };
  ws.onmessage = (ev) => {
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === 'event' && state.snapshot) {
        state.snapshot.feed = [...(state.snapshot.feed ?? []), msg.payload].slice(-60);
        if (state.selectedTaskDetail && msg.payload.taskId === state.selectedTaskId) {
          state.selectedTaskDetail.events.push(msg.payload);
        }
        render(false);
      } else if (msg.type === 'status' && state.snapshot) {
        const a = state.snapshot.agents.find(x => x.id === msg.payload.agentId);
        if (a) a.status = msg.payload.status;
        render(false);
      } else if (msg.type === 'changed' || msg.type === 'permission' || msg.type === 'permission-resolved') {
        void refreshAll(false, false);
      }
    } catch {}
  };
}

function setView(view) {
  state.view = view;
  document.querySelectorAll('.nav-btn[data-view]').forEach(b => {
    b.classList.toggle('active', b.dataset.view === view);
  });
  document.querySelectorAll('.view').forEach(v => v.classList.add('hidden'));
  document.getElementById(`view-${view}`)?.classList.remove('hidden');
  render(true);
}

function renderPermissions() {
  const perms = state.snapshot?.permissions ?? [];
  const box = document.getElementById('perm-container');
  if (!perms.length) { box.innerHTML = ''; return; }
  box.innerHTML = perms.map(p => `
    <div class="perm-banner">
      <div class="space-between">
        <div>
          <strong>Approval Required</strong> — Agent <span class="mono">${esc(p.agentId)}</span> requests tool <span class="mono">${esc(p.tool)}</span>
          <div class="mono muted" style="margin-top:4px">${esc(JSON.stringify(p.input).slice(0, 300))}</div>
        </div>
        <div class="flex-row">
          <button class="btn ok sm" data-perm-allow="${esc(p.id)}">Approve</button>
          <button class="btn danger sm" data-perm-deny="${esc(p.id)}">Deny</button>
        </div>
      </div>
    </div>
  `).join('');
  box.querySelectorAll('[data-perm-allow]').forEach(btn => btn.onclick = async () => {
    await api(`/permissions/${btn.dataset.permAllow}`, { method: 'POST', body: { allow: true } });
    await refreshAll();
  });
  box.querySelectorAll('[data-perm-deny]').forEach(btn => btn.onclick = async () => {
    await api(`/permissions/${btn.dataset.permDeny}`, { method: 'POST', body: { allow: false } });
    await refreshAll();
  });
}

function quotaAgeText(ts) {
  if (!ts) return 'chưa có dữ liệu';
  const min = Math.max(0, Math.round((Date.now() - ts) / 60_000));
  return min < 1 ? 'vừa xong' : min < 120 ? `cách đây ${min} phút` : `cách đây ${Math.round(min / 60)} giờ`;
}

function renderQuotaCheckCell(p) {
  const src = p.checkSource || { kind: 'none', detail: '' };
  const pct = p.state === 'UNLIMITED' ? '∞' : (p.minRemainingPct !== null && p.minRemainingPct !== undefined ? `${Math.round(p.minRemainingPct)}%` : '—');
  const age = `<span class="muted" style="font-size:11px">${esc(quotaAgeText(p.observedAt))}</span>`;
  if (p.state === 'UNMANAGED') return `<span class="muted" title="${esc(src.detail)}">đã tắt quản lý</span>`;
  if (src.kind === 'none') return `<span class="muted" title="${esc(src.detail)}">không hỗ trợ</span>`;
  const isClaude = p.providerFamily === 'claude';
  const gate = p.probeGate;
  const tip = isClaude
    ? `Statusline snapshot first (0 token). If there is none, it asks before running one minimal haiku request (spends a little quota). ${gate ? `Today ${gate.usedToday}/${gate.dailyCap}${gate.allowed ? '' : ' · ' + gate.reason}` : ''}`
    : `${src.detail} · 0 token`;
  return `<div style="display:flex;gap:6px;align-items:center;white-space:nowrap">
    <button class="btn sm qg-check-btn" data-pool="${esc(p.poolId)}" data-claude="${isClaude ? '1' : ''}" title="${esc(tip)}">Kiểm tra${isClaude ? ' *' : ''}</button>
    <b>${esc(pct)}</b> ${age}
  </div>${isClaude ? '<div class="muted" style="font-size:10px">* có thể tốn ít quota (hỏi trước)</div>' : ''}`;
}

async function runQuotaCheck(btn) {
  const poolId = btn.dataset.pool;
  btn.disabled = true; const label = btn.textContent; btn.textContent = 'Đang kiểm tra…';
  try {
    let r = await api(`/quota-guardian/check/${encodeURIComponent(poolId)}`, { method: 'POST', body: {} });
    if (btn.dataset.claude && !(r.updated && r.method === 'statusline')) {
      const g = r.probeAvailable;
      if (g && !g.allowed) {
        alert(`Không có snapshot statusline mới, và chưa được thăm dò lúc này: ${g.reason}`);
      } else if (confirm(`Claude (${poolId}): không có snapshot statusline mới.\n\nChạy 1 yêu cầu haiku tối thiểu để đọc hạn mức? Việc này TỐN MỘT ÍT QUOTA của tài khoản Claude.\n(Hôm nay: ${g ? g.usedToday : 0}/${g ? g.dailyCap : '?'} lần, cách nhau ít nhất 10 phút.)`)) {
        r = await api(`/quota-guardian/check/${encodeURIComponent(poolId)}`, { method: 'POST', body: { probe: true, confirm: 'spend-quota' } });
      }
    }
    if (r.error) alert(`Kiểm tra ${poolId}: ${r.error}`);
    else if (!r.supported) alert(`${poolId}: không hỗ trợ (${r.source})`);
  } catch (e) {
    alert(`Kiểm tra ${poolId} lỗi: ${e.message}`);
  } finally {
    state.quotaGuardian = await api('/quota-guardian').catch(() => state.quotaGuardian);
    btn.textContent = label; btn.disabled = false;
    render(true);
  }
}

function renderQuotaBar(win, isUnlimited) {
  if (isUnlimited) {
    return `<div class="qg-bar-wrap"><div class="qg-bar"><div class="qg-fill unlimited" style="width:100%"></div></div><span class="qg-pct">∞</span></div>`;
  }
  if (!win || win.remainingPct === null || win.remainingPct === undefined) {
    return `<div class="qg-bar-wrap"><div class="qg-bar"><div class="qg-fill unknown" style="width:0%"></div></div><span class="qg-pct muted">—</span></div>`;
  }
  const pct = Math.max(0, Math.min(100, Number(win.remainingPct)));
  const cls = pct <= 10 ? 'crit' : pct <= 20 ? 'low' : pct <= 30 ? 'warn' : 'ok';
  const resetTitle = win.resetAt ? `Reset: ${new Date(win.resetAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : '';
  return `<div class="qg-bar-wrap" title="${esc(resetTitle)}"><div class="qg-bar"><div class="qg-fill ${cls}" style="width:${pct}%"></div></div><span class="qg-pct">${Math.round(pct)}%</span></div>`;
}

function renderOrchestrationCard() {
  const o = state.orchestration;
  if (!o) return '';
  const fmtT = (ms) => ms ? new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—';
  const L = o.listener || {};
  const healthy = o.enabled && L.running && L.lastTickAt && (Date.now() - L.lastTickAt) < 30_000;
  const q = o.queue || {};
  const wfs = Array.isArray(state.orchWorkflows) ? state.orchWorkflows : [];
  const reasons = Object.entries(o.workflows?.waitingByReason || {});
  const views = Object.entries(o.executionViews || {});
  const stateCls = (s) => s.startsWith('WAITING_FOR_OWNER') ? 'failed' : s.startsWith('WAITING') ? 'working' : s === 'DONE' ? 'done' : 'idle';
  return `
    <div class="card qg-card orch-card">
      <div class="space-between" style="margin-bottom:8px">
        <div>
          <strong>⚡ Event Orchestration — chờ không tốn token</strong>
          <span class="muted" style="font-size:12px; margin-left:8px">
            ${o.enabled ? 'ENABLED' : 'DISABLED (feature flag)'} · listener <span class="badge ${healthy ? 'done' : o.enabled ? 'failed' : 'idle'}">${healthy ? 'healthy' : o.enabled ? 'stale' : 'off'}</span>
            · GitHub ${esc(o.githubMode || 'off')}
          </span>
        </div>
      </div>
      <div class="muted" style="font-size:12px; margin-bottom:6px">
        Queue: pending <b>${q.pending ?? 0}</b> · retrying <b>${q.failedRetrying ?? 0}</b> · DLQ <b>${q.dead ?? 0}</b> · delivered ${q.delivered ?? 0} · ignored ${q.ignored ?? 0}
        · held wakes <b>${o.heldWakes ?? 0}</b> · LLM calls caused by events: today <b>${o.llmCallsCausedByEvents?.today ?? 0}</b> / total ${o.llmCallsCausedByEvents?.total ?? 0}
      </div>
      <div class="muted" style="font-size:12px; margin-bottom:6px">
        Last wake: ${o.lastWake ? `${esc(o.lastWake.kind)} → <b>${esc(o.lastWake.agentId)}</b> at ${fmtT(o.lastWake.at)} — ${esc(String(o.lastWake.reason || '').slice(0, 80))}` : '—'}
        · last tick ${fmtT(L.lastTickAt)}${L.lastError ? ` · last error: ${esc(String(L.lastError).slice(0, 80))}` : ''}
        ${o.lastReconcile ? ` · reconcile ${fmtT(o.lastReconcile.at)}: ${o.lastReconcile.findings} finding(s)` : ''}
      </div>
      ${views.length ? `<div style="font-size:12px; margin-bottom:6px">Execution truth: ${views.map(([k, n]) => `<span class="qg-alert-chip">${esc(k)}: <b>${n}</b></span>`).join(' ')}</div>` : ''}
      ${reasons.length ? `<div style="font-size:12px; margin-bottom:6px">Waiting: ${reasons.map(([k, n]) => `<span class="qg-alert-chip">${esc(k)}: <b>${n}</b></span>`).join(' ')}</div>` : ''}
      ${wfs.length ? `
        <table class="qg-table">
          <thead><tr><th>Workflow</th><th>State</th><th>Rev / Rework</th><th>Next expected</th><th>Last wake</th></tr></thead>
          <tbody>
            ${wfs.slice(0, 12).map(w => `
              <tr>
                <td title="${esc(w.id)}"><strong translate="no">${esc(String(w.title).slice(0, 48))}</strong><div class="muted mono" style="font-size:11px">${esc(w.id.slice(0, 8))} · ${esc(w.responsibleAgentId)}${w.sha ? ` @ ${esc(String(w.sha).slice(0, 8))}` : ''}</div></td>
                <td><span class="badge ${stateCls(w.state)}">${esc(w.state)}</span>${w.waitingReason ? `<div class="muted" style="font-size:11px">${esc(String(w.waitingReason).slice(0, 70))}</div>` : ''}</td>
                <td>r${w.revision} · ${w.reworkCount}/${w.policy?.reworkLimit ?? '?'}</td>
                <td class="muted qg-note">${esc(String(w.nextExpectedEvent || '—').slice(0, 60))}</td>
                <td class="muted qg-note">${w.lastWakeAt ? `${fmtT(w.lastWakeAt)} · ${esc(String(w.lastWakeReason || '').slice(0, 50))}` : '—'}</td>
              </tr>`).join('')}
          </tbody>
        </table>` : '<div class="muted" style="font-size:12px">No active workflows.</div>'}
    </div>
  `;
}

function renderQuotaGuardianCard() {
  const qg = state.quotaGuardian;
  if (!qg || !Array.isArray(qg.pools) || !qg.pools.length) return '';
  const pools = qg.pools;
  const alerts = pools.filter(p => ['HOLD', 'HARD_LIMIT', 'AWAITING_VERIFICATION', 'CONSERVE'].includes(p.state));
  const checkpoints = Array.isArray(qg.checkpoints) ? qg.checkpoints : [];
  const stateClass = (s) => {
    if (s === 'NORMAL' || s === 'UNLIMITED' || s === 'UNMANAGED') return 'done';
    if (s === 'CAUTION' || s === 'CONSERVE' || s === 'AWAITING_VERIFICATION') return 'working';
    if (s === 'HOLD' || s === 'HARD_LIMIT') return 'failed';
    return 'idle';
  };
  return `
    <div class="card qg-card">
      <div class="space-between" style="margin-bottom:8px">
        <div>
          <strong>🛡️ Quota Guardian — Hạn mức từng Agent</strong>
          <span class="muted" style="font-size:12px; margin-left:8px">${qg.summary.totalPools} pools · ${qg.summary.heldCount} held · ${qg.summary.unknownOrStaleCount} unknown/stale</span>
        </div>
        <button class="btn sm" id="btn-poll-quota">Poll Live Quota</button>
      </div>
      ${alerts.length ? `
        <div class="qg-alert">
          <strong>⚠️ Cảnh báo điều phối (ngừng giao / chuẩn bị handover):</strong>
          ${alerts.map(a => `<span class="qg-alert-chip"><b>${esc(a.agentIds.join(', '))}</b>: ${esc(a.state)}${a.minRemainingPct !== null ? ` (${Math.round(a.minRemainingPct)}%)` : ''}</span>`).join(' ')}
        </div>
      ` : ''}
      <div class="qg-scroll" role="region" aria-label="Hạn mức từng agent" tabindex="0">
      <table class="qg-table qg-quota">
        <thead>
          <tr>
            <th>Agent / Pool</th>
            <th>Trạng thái</th>
            <th>Cửa sổ 5h</th>
            <th>Cửa sổ Tuần</th>
            <th title="Giờ địa phương trên thiết bị">Reset tiếp theo<br>Thời gian còn lại</th>
            <th>Ghi chú / Nguồn</th>
            <th>Kiểm tra</th>
          </tr>
        </thead>
        <tbody>
          ${pools.map(p => {
            const w5h = (p.windows || []).find(w => w.windowId === '5h');
            const wWk = (p.windows || []).find(w => w.windowId === 'weekly');
            const isUnlim = p.state === 'UNLIMITED';
            const tierBadge = p.accountTier ? ` <span class="qg-tier">${esc(p.accountTier)}</span>` : '';
            const baseNote = p.holdReason || p.source || '—';
            const fullNote = p.accountEmail ? `${p.accountEmail} · ${baseNote}` : baseNote;
            const noteHtml = p.accountEmail
              ? `<span style="color:var(--text);font-weight:500">${esc(p.accountEmail)}</span><br><span class="muted">${esc(baseNote.slice(0, 56))}</span>`
              : esc(baseNote.slice(0, 64));
            return `
              <tr>
                <td><strong>${esc(p.agentIds.join(', ') || p.poolId)}</strong>${tierBadge}</td>
                <td><span class="badge ${stateClass(p.state)}">${esc(p.state)}</span></td>
                <td>${renderQuotaBar(w5h, isUnlim)}</td>
                <td>${renderQuotaBar(wWk, isUnlim)}</td>
                <td class="qg-reset" data-qg-reset="${esc(p.poolId)}"><strong></strong><span></span><small></small></td>
                <td class="muted qg-note" title="${esc(fullNote)}">${noteHtml}</td>
                <td>${renderQuotaCheckCell(p)}</td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
      </div>
      ${checkpoints.length ? `
        <div class="qg-checkpoints">
          <strong>📦 Handover Checkpoints (${checkpoints.length}):</strong>
          ${checkpoints.slice(0, 4).map(cp => `
            <div class="qg-cp-row">
              <span class="mono">${esc(cp.taskId.slice(0, 8))}</span> · ${esc(cp.fromAgentId)} → ${esc(cp.toAgentId || 'WAIT_QUOTA')} · ${esc(cp.nextAction || '')}
            </div>
          `).join('')}
        </div>
      ` : ''}
    </div>
  `;
}

// Keep event text and timestamps paired when a refresh is deferred during form editing.
let displayedEvents = [];
function renderOverview() {
  const snap = state.snapshot;
  displayedEvents = (snap.feed ?? []).slice().reverse();
  const tasks = snap.tasks ?? [];
  const running = tasks.filter(t => t.status === 'running').length;
  const queued = tasks.filter(t => t.status === 'queued' || t.status === 'paused').length;
  const done = tasks.filter(t => t.status === 'done').length;
  const failed = tasks.filter(t => t.status === 'failed').length;
  const onlineProviders = (state.providersInfo?.providers ?? []).filter(p => p.online);
  const totalTok = (state.usage?.total?.input ?? 0) + (state.usage?.total?.output ?? 0) + (state.usage?.total?.cacheRead ?? 0) + (state.usage?.total?.cacheWrite ?? 0);
  const totalCost = state.usage?.total?.costUsd ?? 0;
  const reviewTasks = tasks.filter(t => t.needsReview);

  const el = document.getElementById('view-overview');
  const quotaScrollLeft = el.querySelector('.qg-scroll')?.scrollLeft;
  el.innerHTML = `
    <div class="page-head">
      <h2>Overview</h2>
      <div class="flex-row">
        <button class="btn sm" id="btn-refresh">Refresh</button>
      </div>
    </div>

    <div class="grid-4">
      <div class="card">
        <div class="kpi-label">Agents</div>
        <div class="kpi-val">${snap.agents.length}</div>
        <div class="kpi-sub">${snap.agents.filter(a => a.status === 'working').length} working · ${snap.agents.filter(a => a.status === 'error').length} error</div>
      </div>
      <div class="card">
        <div class="kpi-label">Tasks</div>
        <div class="kpi-val">${running} running</div>
        <div class="kpi-sub">${queued} queued · ${done} done · ${failed} failed${reviewTasks.length ? ` · ⚠️ ${reviewTasks.length} review` : ''}</div>
      </div>
      <div class="card">
        <div class="kpi-label">Online Providers</div>
        <div class="kpi-val">${state.providersInfo ? onlineProviders.length : '…'}</div>
        <div class="kpi-sub">${state.providersInfo ? (onlineProviders.map(p => p.id).join(', ') || 'None detected') : 'Checking providers in background…'}</div>
      </div>
      <div class="card">
        <div class="kpi-label">Today Usage</div>
        <div class="kpi-val">${totalTok.toLocaleString()} tok</div>
        <div class="kpi-sub">Est. cost: $${totalCost.toFixed(4)}</div>
      </div>
    </div>

    ${renderOrchestrationCard()}
    ${renderQuotaGuardianCard()}

    ${reviewTasks.length ? `
      <div class="card" style="border-color:rgba(245,158,11,.55); background:rgba(245,158,11,.08); margin-bottom:14px">
        <div class="space-between" style="margin-bottom:6px">
          <strong style="color:#fbbf24">🚨 Cần bạn review trực tiếp (${reviewTasks.length} task lỗi kỹ thuật / cần quyết định)</strong>
          <button class="btn sm" id="btn-open-review-tasks">Mở danh sách Review</button>
        </div>
        ${reviewTasks.slice(0, 4).map(rt => `
          <div style="font-size:12px; padding:4px 0; border-top:1px solid rgba(255,255,255,.08)">
            <strong translate="no">${esc(rt.title || rt.prompt.slice(0, 60))}</strong>
            <span class="mono muted">(${esc(rt.id.slice(0, 8))} · ${esc(rt.agentId)})</span> —
            <span class="muted">${esc(rt.reviewReason || rt.error || 'Needs direct review')}</span>
          </div>
        `).join('')}
      </div>
    ` : ''}

    ${(state.externalClaims?.claims?.length) ? `
      <div class="card" style="border-color:rgba(56,189,248,.45); background:rgba(56,189,248,.06); margin-bottom:14px">
        <div class="space-between" style="margin-bottom:6px">
          <strong style="color:#38bdf8">⚡ Antigravity (Neon) — Task đang chạy song song (${state.externalClaims.claims.filter(c => c.status === 'in_progress').length} active / ${state.externalClaims.claims.length} total · branch <span class="mono">${esc(state.externalClaims.branch || 'petrichor/claims')}</span>)</strong>
          <button class="btn sm" id="btn-sync-claims">Sync Git Claims</button>
        </div>
        ${state.externalClaims.claims.map(c => `
          <div class="space-between" style="font-size:12px; padding:5px 0; border-top:1px solid rgba(255,255,255,.08)">
            <div>
              <span class="badge ${c.status === 'done' ? 'done' : c.status === 'blocked' ? 'failed' : 'working'}">${esc(c.status)}</span>
              <strong style="margin-left:6px">${esc(c.id)}</strong> — ${esc(c.title)}
              ${c.branch ? `<span class="mono muted"> [${esc(c.branch)}]</span>` : ''}
              ${c.scope?.length ? `<div class="muted" style="font-size:11px; margin-top:2px">Scope: <span class="mono">${esc(c.scope.join(', '))}</span></div>` : ''}
            </div>
            <div>
              ${c.prUrl ? `<a class="btn sm" href="${esc(c.prUrl)}" target="_blank" rel="noopener">PR #${esc(c.pr)}</a>` : ''}
            </div>
          </div>
        `).join('')}
      </div>
    ` : ''}

    <div class="grid-2">
      <div class="card">
        <h3>Dispatch New Task</h3>
        <form id="quick-task-form">
          <div class="form-row">
            <div>
              <label>Project</label>
              <select name="projectId">
                ${snap.projects.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')}
              </select>
            </div>
            <div>
              <label>Assigned Agent</label>
              <select name="agentId">
                ${snap.agents.filter(a => a.provider !== 'observer').map(a => `<option value="${esc(a.id)}">${esc(a.name)} (${esc(a.provider)})</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="form-row">
            <div>
              <label>Optional Code Reviewer (Multi-Agent Handoff)</label>
              <select name="reviewerAgentId">
                <option value="">None</option>
                ${snap.agents.filter(a => a.provider !== 'observer').map(a => `<option value="${esc(a.id)}">${esc(a.name)} (${esc(a.role)})</option>`).join('')}
              </select>
            </div>
            <div>
              <label>Depends On Task (Optional)</label>
              <select name="dependsOn">
                <option value="">None (run immediately)</option>
                ${tasks.slice(0, 20).map(t => `<option value="${esc(t.id)}">${esc(t.id.slice(0, 8))} · ${esc(t.title || t.prompt.slice(0, 35))} [${esc(t.status)}]</option>`).join('')}
              </select>
            </div>
          </div>
          <label>Title</label>
          <input type="text" name="title" placeholder="Short summary (optional)" />
          <label>Task Instructions</label>
          <textarea name="prompt" required placeholder="Describe a real task (e.g. Read README.md and create summary.md in the project workspace)"></textarea>
          <div class="flex-row" style="margin-top:10px">
            <button class="btn primary" type="submit">Run Task</button>
            <span id="quick-task-msg" class="muted"></span>
          </div>
        </form>
      </div>

      <div class="card">
        <h3>Live Execution Activity</h3>
        <div style="max-height:360px; overflow-y:auto">
          ${displayedEvents.map((ev, index) => `
            <div class="log-line">
              <span class="log-ts">${fmtTime(ev.ts)}</span>
              <span class="log-kind ${esc(ev.kind)}">${esc(ev.kind)}</span>
              <span data-brief="${index}">${esc(officeBrief(ev,snap,language))}</span>
            </div>
          `).join('') || '<div class="muted">No events recorded yet.</div>'}
        </div>
      </div>
    </div>

    <div class="card">
      <div class="space-between" style="margin-bottom:10px">
        <div>
          <h3 style="margin:0">GitHub Handoffs — Antigravity (Neon) Sync</h3>
          <div class="muted" style="font-size:12px">Neon creates <code>ready-for-office</code> Issues (1-tap Run or <code>npm run dispatch</code>); agents tag PRs/Issues <code>needs-neon</code> → Neon marks <code>neon-reviewed</code>.</div>
        </div>
        <div class="flex-row">
          ${(state.handoffs?.availableRepos?.length) ? `
            <select id="handoff-repo-select" style="width:auto">
              ${state.handoffs.availableRepos.map(r => `<option value="${esc(r.repo)}" ${state.handoffs.repo === r.repo ? 'selected' : ''}>${esc(r.projectName)} (${esc(r.repo)})</option>`).join('')}
            </select>
          ` : ''}
          <button class="btn sm" id="btn-refresh-github">Sync GitHub</button>
        </div>
      </div>
      ${state.handoffs === null ? `<div class="muted">Syncing GitHub handoffs in background…</div>` : state.handoffs?.error ? `<div class="err-box">${esc(state.handoffs.error)}</div>` : !state.handoffs?.repo ? `
        <div class="muted">${esc(state.handoffs?.note || 'Add a GitHub Repo URL to a Project (e.g. https://github.com/example-org/game) to sync handoffs.')}</div>
      ` : `
        <div style="margin-bottom:14px; padding-bottom:12px; border-bottom:1px solid rgba(255,255,255,.08)">
          <div class="space-between" style="margin-bottom:6px">
            <strong>Ready to Run from Neon (<code>ready-for-office</code>)</strong>
            <div class="flex-row">
              <span class="badge ${(state.handoffs.readyForOffice?.length) ? 'queued' : 'idle'}">${state.handoffs.readyForOffice?.length ?? 0}</span>
              ${(state.handoffs.readyForOffice?.length) ? `<button class="btn primary sm" id="btn-dispatch-all-gh">▶ Run All (${state.handoffs.readyForOffice.length})</button>` : ''}
              <span id="gh-dispatch-msg" class="muted" style="font-size:12px"></span>
            </div>
          </div>
          ${(state.handoffs.readyForOffice ?? []).map(it => `
            <div class="list-item" style="cursor:default">
              <div class="space-between">
                <a href="${esc(it.url)}" target="_blank" rel="noopener" style="color:#fbbf24;text-decoration:none;font-weight:600">#${it.number} ${esc(it.title)}</a>
                <button class="btn primary sm" data-dispatch-gh="${it.number}">▶ Run</button>
              </div>
              <div class="mono muted" style="font-size:11px;margin-top:3px">ISSUE · updated ${fmtDateTime(it.updatedAt)}</div>
            </div>
          `).join('') || '<div class="muted" style="font-size:12.5px">No queued <code>ready-for-office</code> Issues from Neon right now.</div>'}
        </div>
        <div class="grid-2">
          <div>
            <div class="space-between" style="margin-bottom:6px">
              <strong>Waiting for Neon (<code>needs-neon</code>)</strong>
              <span class="badge ${state.handoffs.needsNeon.length ? 'waiting' : 'idle'}">${state.handoffs.needsNeon.length}</span>
            </div>
            ${state.handoffs.needsNeon.map(it => `
              <div class="list-item" style="cursor:default">
                <div class="space-between">
                  <a href="${esc(it.url)}" target="_blank" rel="noopener" style="color:#93c5fd;text-decoration:none;font-weight:600">#${it.number} ${esc(it.title)}</a>
                  <span class="nav-pill">${esc(it.kind.toUpperCase())}${it.isDraft ? ' DRAFT' : ''}</span>
                </div>
                <div class="mono muted" style="font-size:11px;margin-top:3px">${it.branch ? `branch: ${esc(it.branch)} · ` : ''}updated ${fmtDateTime(it.updatedAt)}</div>
              </div>
            `).join('') || '<div class="muted" style="font-size:12.5px">No items waiting for Neon right now.</div>'}
          </div>
          <div>
            <div class="space-between" style="margin-bottom:6px">
              <strong>Reviewed by Neon (<code>neon-reviewed</code>)</strong>
              <span class="badge ${state.handoffs.neonReviewed.length ? 'done' : 'idle'}">${state.handoffs.neonReviewed.length}</span>
            </div>
            ${state.handoffs.neonReviewed.map(it => `
              <div class="list-item" style="cursor:default">
                <div class="space-between">
                  <a href="${esc(it.url)}" target="_blank" rel="noopener" style="color:#86efac;text-decoration:none;font-weight:600">#${it.number} ${esc(it.title)}</a>
                  <span class="nav-pill">${esc(it.kind.toUpperCase())}</span>
                </div>
                <div class="mono muted" style="font-size:11px;margin-top:3px">${it.branch ? `branch: ${esc(it.branch)} · ` : ''}updated ${fmtDateTime(it.updatedAt)}</div>
              </div>
            `).join('') || '<div class="muted" style="font-size:12.5px">No recently reviewed handoffs.</div>'}
          </div>
        </div>
      `}
    </div>

    <div class="card">
      <div class="space-between" style="margin-bottom:8px">
        <h3 style="margin:0">Recent Tasks</h3>
        <button class="btn sm" id="btn-all-tasks">View All Tasks →</button>
      </div>
      <table>
        <thead>
          <tr><th>Task</th><th>Agent</th><th>Status</th><th>Tools</th><th>Acceptance</th><th>Updated</th></tr>
        </thead>
        <tbody>
          ${tasks.slice(0, 8).map(t => `
            <tr style="cursor:pointer" data-open-task="${esc(t.id)}">
              <td><strong translate="no">${esc(t.title || t.prompt.slice(0, 50))}</strong><div class="mono muted">${esc(t.id.slice(0, 8))}</div></td>
              <td>${esc(t.agentId)}</td>
              <td><span class="badge ${esc(t.status)}">${esc(t.status)}</span></td>
              <td class="mono">${t.toolCalls ?? 0}</td>
              <td><span class="badge ${esc(t.accepted || 'pending')}">${esc(t.accepted || 'pending')}</span></td>
              <td class="muted">${fmtTime(t.finishedAt || t.startedAt || t.createdAt)}</td>
            </tr>
          `).join('') || '<tr><td colspan="6" class="muted">No tasks yet.</td></tr>'}
        </tbody>
      </table>
    </div>
  `;

  document.getElementById('btn-refresh').onclick = () => refreshAll(true, true);
  document.querySelectorAll('.qg-check-btn').forEach(b => { b.onclick = () => runQuotaCheck(b); });
  const quotaScroll = el.querySelector('.qg-scroll');
  if (quotaScroll && quotaScrollLeft) quotaScroll.scrollLeft = quotaScrollLeft;
  refreshQuotaClocks();
  const pollQuotaBtn = document.getElementById('btn-poll-quota');
  if (pollQuotaBtn) pollQuotaBtn.onclick = async () => {
    pollQuotaBtn.disabled = true;
    pollQuotaBtn.textContent = 'Polling…';
    try {
      await api('/quota-guardian/poll', { method: 'POST' });
      state.quotaGuardian = await api('/quota-guardian').catch(() => state.quotaGuardian);
    } finally {
      render(true);
    }
  };
  document.getElementById('btn-all-tasks').onclick = () => setView('tasks');
  const openRevBtn = document.getElementById('btn-open-review-tasks');
  if (openRevBtn) openRevBtn.onclick = () => { state.taskStatusFilter = 'needs-review'; setView('tasks'); };
  const syncClaimsBtn = document.getElementById('btn-sync-claims');
  if (syncClaimsBtn) syncClaimsBtn.onclick = async () => {
    syncClaimsBtn.disabled = true;
    state.externalClaims = await api('/external-claims?force=1').catch(() => state.externalClaims);
    render(true);
  };
  const ghBtn = document.getElementById('btn-refresh-github');
  if (ghBtn) ghBtn.onclick = async () => { await loadHandoffs(state.handoffRepo, true); render(true); };
  const ghSel = document.getElementById('handoff-repo-select');
  if (ghSel) ghSel.onchange = async (e) => { state.handoffRepo = e.target.value; await loadHandoffs(state.handoffRepo, true); render(true); };
  const dispatchAllBtn = document.getElementById('btn-dispatch-all-gh');
  if (dispatchAllBtn) dispatchAllBtn.onclick = async () => {
    const msg = document.getElementById('gh-dispatch-msg');
    dispatchAllBtn.disabled = true;
    if (msg) msg.textContent = 'Dispatching...';
    try {
      const r = await api('/github/dispatch-all', { method: 'POST', body: { repo: state.handoffs?.repo } });
      if (msg) msg.textContent = `Started ${r.count} task(s)!`;
      await loadHandoffs(state.handoffRepo);
      await refreshAll(false, true);
    } catch (err) {
      if (msg) msg.textContent = `Error: ${err.message}`;
      dispatchAllBtn.disabled = false;
    }
  };
  el.querySelectorAll('[data-dispatch-gh]').forEach(btn => btn.onclick = async () => {
    const num = Number(btn.dataset.dispatchGh);
    const msg = document.getElementById('gh-dispatch-msg');
    btn.disabled = true;
    if (msg) msg.textContent = `Dispatching #${num}...`;
    try {
      const r = await api('/github/dispatch-issue', { method: 'POST', body: { repo: state.handoffs?.repo, number: num } });
      if (msg) msg.textContent = `Started #${num} on ${r.task.agentId}!`;
      await loadHandoffs(state.handoffRepo);
      await refreshAll(false, true);
    } catch (err) {
      if (msg) msg.textContent = `Error: ${err.message}`;
      btn.disabled = false;
    }
  });
  el.querySelectorAll('[data-open-task]').forEach(row => row.onclick = async () => {
    state.selectedTaskId = row.dataset.openTask;
    state.selectedTaskDetail = await api(`/tasks/${state.selectedTaskId}`).catch(() => null);
    setView('tasks');
  });

  document.getElementById('quick-task-form').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const msg = document.getElementById('quick-task-msg');
    try {
      const created = await api('/tasks', {
        method: 'POST',
        body: {
          projectId: fd.get('projectId') || null,
          agentId: fd.get('agentId'),
          reviewerAgentId: fd.get('reviewerAgentId') || null,
          dependsOn: fd.get('dependsOn') || null,
          title: fd.get('title') || undefined,
          prompt: fd.get('prompt'),
        },
      });
      clearFormDraft(e.target);
      msg.textContent = `Task ${created.id.slice(0, 8)} queued!`;
      state.selectedTaskId = created.id;
      await refreshAll(false, true);
      setView('tasks');
    } catch (err) {
      msg.textContent = `Error: ${err.message}`;
    }
  };
}

function renderProjects() {
  const snap = state.snapshot;
  const el = document.getElementById('view-projects');
  el.innerHTML = `
    <div class="page-head">
      <h2>Projects</h2>
    </div>
    <div class="grid-2">
      <div class="card">
        <h3>Configured Projects (${snap.projects.length})</h3>
        ${snap.projects.map(p => {
          const pTasks = snap.tasks.filter(t => t.projectId === p.id);
          return `
            <div class="list-item">
              <div class="space-between">
                <strong translate="no">${esc(p.name)}</strong>
                <div class="flex-row">
                  <span class="nav-pill">${pTasks.length} tasks</span>
                  <button class="btn sm" data-inspect-files="${esc(p.id)}">Files</button>
                  <button class="btn danger sm" data-del-project="${esc(p.id)}">Delete</button>
                </div>
              </div>
              <div class="muted" style="margin-top:4px">${esc(p.description || 'No description')}</div>
              <div class="mono muted" style="margin-top:4px">Workspace: ${esc(p.workspacePath)}</div>
              ${p.repoUrl ? `<div class="mono muted">Repo: ${esc(p.repoUrl)}</div>` : ''}
              ${p.docs ? `<div class="muted" style="margin-top:4px; font-size:12px">Notes: ${esc(p.docs.slice(0, 140))}</div>` : ''}
              <div id="proj-files-${esc(p.id)}" class="mono muted" style="margin-top:6px"></div>
            </div>
          `;
        }).join('') || '<div class="muted">No projects yet.</div>'}
      </div>

      <div class="card">
        <h3>Add New Project</h3>
        <form id="new-project-form">
          <label>Project Name</label>
          <input type="text" name="name" required placeholder="e.g. Web API Service" />
          <label>Workspace Directory Path (relative or absolute)</label>
          <input type="text" name="workspacePath" required placeholder="workspaces/my-project" />
          <label>Git Repository URL (Optional)</label>
          <input type="text" name="repoUrl" placeholder="https://github.com/owner/repo" />
          <label>Description</label>
          <input type="text" name="description" placeholder="What this project does" />
          <label>Reference Notes / Docs</label>
          <textarea name="docs" placeholder="Architecture notes, conventions, constraints..."></textarea>
          <div class="flex-row" style="margin-top:10px">
            <button class="btn primary" type="submit">Create Project</button>
            <span id="proj-msg" class="muted"></span>
          </div>
        </form>
      </div>
    </div>
  `;

  el.querySelectorAll('[data-inspect-files]').forEach(btn => btn.onclick = async () => {
    const pid = btn.dataset.inspectFiles;
    const out = document.getElementById(`proj-files-${pid}`);
    try {
      const res = await api(`/projects/${pid}/files`);
      out.textContent = res.files.length
        ? `Files (${res.files.length}): ${res.files.map(f => f.isDir ? f.name + '/' : f.name).join(', ')}`
        : '(workspace directory is empty)';
    } catch (e) {
      out.textContent = `Error: ${e.message}`;
    }
  });

  el.querySelectorAll('[data-del-project]').forEach(btn => btn.onclick = async () => {
    if (!confirm('Delete this project record? (Files on disk will NOT be deleted)')) return;
    await api(`/projects/${btn.dataset.delProject}`, { method: 'DELETE' });
    await refreshAll();
  });

  document.getElementById('new-project-form').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const msg = document.getElementById('proj-msg');
    try {
      await api('/projects', {
        method: 'POST',
        body: {
          name: fd.get('name'),
          workspacePath: fd.get('workspacePath'),
          repoUrl: fd.get('repoUrl'),
          description: fd.get('description'),
          docs: fd.get('docs'),
        },
      });
      clearFormDraft(e.target);
      e.target.reset();
      msg.textContent = 'Project created.';
      await refreshAll(false, true);
    } catch (err) {
      msg.textContent = `Error: ${err.message}`;
    }
  };
}

function renderAgents() {
  const snap = state.snapshot;
  const editing = snap.agents.find(a => a.id === state.selectedAgentId) || null;
  const tools = snap.tools ?? [];
  const usageByAgent = new Map((state.usage?.agents ?? []).map(u => [u.agentId, u]));
  const fmtTokShort = (n) => n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n || 0);

  const el = document.getElementById('view-agents');
  el.innerHTML = `
    <div class="page-head">
      <h2>Agents (${snap.agents.length})</h2>
      <button class="btn primary sm" id="btn-new-agent">+ New Agent</button>
    </div>

    <div class="grid-2">
      <div class="card">
        <h3>Agent Roster</h3>
        ${snap.agents.map(a => {
          const cdMins = a.cooldownUntil && a.cooldownUntil > Date.now()
            ? Math.max(1, Math.ceil((a.cooldownUntil - Date.now()) / 60000))
            : 0;
          const u = usageByAgent.get(a.id);
          const tokToday = u ? (u.input + u.output + (u.cacheRead || 0) + (u.cacheWrite || 0)) : 0;
          const costToday = u?.costUsd ?? 0;
          const hasPrice = a.inputPricePer1M != null || a.outputPricePer1M != null;
          return `
          <div class="list-item ${editing?.id === a.id ? 'selected' : ''}" data-select-agent="${esc(a.id)}">
            <div class="space-between">
              <div>
                <strong translate="no">${esc(a.name)}</strong> <span class="mono muted">(${esc(a.id)})</span>
                <div class="muted" style="font-size:12px">${esc(a.personality)}</div>
                <div class="office-bubble office-card-speech quiet" data-speech-agent="${esc(a.id)}" aria-hidden="true"><span></span></div>
                <div class="muted" style="font-size:12px">${esc(a.role || 'Agent')} · ${esc(a.provider)} / ${esc(a.model || 'auto')}</div>
              </div>
              <span class="badge ${esc(a.status)}">${esc(a.status)}</span>
            </div>
            <div class="flex-row" style="margin-top:8px">
              <span class="nav-pill">Mode: ${esc(a.permissionMode || 'default')}</span>
              <span class="nav-pill">Max steps: ${a.maxSteps ?? 16}</span>
              <span class="nav-pill">Tools: ${(a.allowedTools?.length ?? tools.length)}</span>
              ${hasPrice ? `<span class="nav-pill">Rate: $${a.inputPricePer1M ?? 0}/$${a.outputPricePer1M ?? (a.inputPricePer1M ?? 0)} /1M</span>` : ''}
              ${a.maxCostUsd ? `<span class="nav-pill">Cap: $${a.maxCostUsd}/d</span>` : ''}
              ${tokToday > 0 ? `<span class="nav-pill">Today: ${fmtTokShort(tokToday)} tok${costToday > 0 ? ` · $${costToday.toFixed(4)}` : ''}</span>` : ''}
              ${a.fallbackAgentId ? `<span class="nav-pill">Fallback → ${esc(a.fallbackAgentId)}</span>` : ''}
              ${cdMins ? `<span class="badge waiting">Cooldown ${cdMins}m</span>` : ''}
              ${a.queued ? `<span class="nav-pill">${a.queued} queued</span>` : ''}
            </div>
          </div>`;
        }).join('')}
      </div>

      <div class="card">
        <div class="space-between">
          <h3>${editing ? `Configure Agent: ${esc(editing.name)}` : 'Create New Agent'}</h3>
          ${editing ? `
            <div class="flex-row">
              ${editing.cooldownUntil && editing.cooldownUntil > Date.now() ? `<button class="btn primary sm" id="btn-agent-clear-cd">Clear Cooldown</button>` : ''}
              <button class="btn sm" id="btn-agent-reset">Reset Session</button>
              <button class="btn sm" id="btn-agent-stop">Stop</button>
              <button class="btn danger sm" id="btn-agent-del">Delete</button>
            </div>
          ` : ''}
        </div>
        <form id="agent-form">
          <div class="form-row">
            <div>
              <label>Name</label>
              <input type="text" name="name" required value="${esc(editing?.name ?? '')}" placeholder="e.g. Backend Developer (API)" />
            </div>
            <div>
              <label>Role</label>
              <input type="text" name="role" value="${esc(editing?.role ?? '')}" placeholder="Software Developer" />
            </div>
          </div>
          <div class="form-row">
            <div>
              <label>Provider</label>
              <select name="provider">
                ${(snap.providers ?? []).map(p => `<option value="${esc(p)}" ${editing?.provider === p ? 'selected' : ''}>${esc(p)}</option>`).join('')}
              </select>
            </div>
            <div>
              <label>Model (use "auto" for local)</label>
              <input type="text" name="model" value="${esc(editing?.model ?? 'auto')}" placeholder="auto" />
            </div>
          </div>
          <div class="form-row">
            <div>
              <label>Permission Mode</label>
              <select name="permissionMode">
                ${['default', 'acceptEdits', 'plan', 'bypassPermissions'].map(m => `<option value="${m}" ${(editing?.permissionMode || 'default') === m ? 'selected' : ''}>${m}</option>`).join('')}
              </select>
            </div>
            <div>
              <label>Max Tool Steps</label>
              <input type="number" name="maxSteps" min="1" max="40" value="${editing?.maxSteps ?? 16}" />
            </div>
            <div>
              <label>Max Daily Cost (USD, optional)</label>
              <input type="number" step="0.01" min="0" name="maxCostUsd" value="${editing?.maxCostUsd ?? ''}" placeholder="e.g. 2.00" />
            </div>
          </div>
          <div class="form-row">
            <div>
              <label>Input Price ($ / 1M tokens)</label>
              <input type="number" step="0.001" min="0" name="inputPricePer1M" value="${editing?.inputPricePer1M ?? ''}" placeholder="e.g. 3.00 (blank = pricing.json)" />
            </div>
            <div>
              <label>Output Price ($ / 1M tokens)</label>
              <input type="number" step="0.001" min="0" name="outputPricePer1M" value="${editing?.outputPricePer1M ?? ''}" placeholder="e.g. 15.00 (blank = pricing.json)" />
            </div>
          </div>
          <div class="form-row">
            <div>
              <label>Fallback Agent (Auto-Failover on Quota / 429)</label>
              <select name="fallbackAgentId">
                <option value="">None (no auto-failover)</option>
                ${snap.agents.filter(a => !editing || a.id !== editing.id).map(a => `<option value="${esc(a.id)}" ${(editing?.fallbackAgentId || '') === a.id ? 'selected' : ''}>${esc(a.name)} (${esc(a.id)} · ${esc(a.provider)})</option>`).join('')}
              </select>
            </div>
            <div>
              <label>Custom Endpoint URL (optional)</label>
              <input type="text" name="baseUrl" value="${esc(editing?.baseUrl ?? '')}" placeholder="https://api.example.com/v1 or leave blank for .env" />
            </div>
          </div>
          <label>Default Workspace / CWD (optional)</label>
          <input type="text" name="cwd" value="${esc(editing?.cwd ?? '')}" placeholder="workspaces/demo" />
          <label>System Prompt</label>
          <textarea name="systemPrompt" placeholder="Role instructions...">${esc(editing?.systemPrompt ?? '')}</textarea>

          <label>Allowed Tools</label>
          <div class="tool-grid">
            ${tools.map(t => {
              const checked = !editing?.allowedTools || editing.allowedTools.includes(t.name);
              return `<label class="tool-chk"><input type="checkbox" name="tools" value="${esc(t.name)}" ${checked ? 'checked' : ''} /> <span>${esc(t.name)}</span></label>`;
            }).join('')}
          </div>

          <div class="flex-row" style="margin-top:12px">
            <button class="btn primary" type="submit">${editing ? 'Save Changes' : 'Create Agent'}</button>
            <span id="agent-form-msg" class="muted"></span>
          </div>
        </form>
      </div>
    </div>
  `;

  document.getElementById('btn-new-agent').onclick = () => { state.selectedAgentId = null; renderAgents(); };
  el.querySelectorAll('[data-select-agent]').forEach(item => item.onclick = () => {
    state.selectedAgentId = item.dataset.selectAgent;
    renderAgents();
  });

  if (editing) {
    const clearCdBtn = document.getElementById('btn-agent-clear-cd');
    if (clearCdBtn) clearCdBtn.onclick = async () => {
      await api(`/agents/${editing.id}/clear-cooldown`, { method: 'POST' });
      await refreshAll(false, true);
    };
    document.getElementById('btn-agent-reset').onclick = async () => {
      await api(`/agents/${editing.id}/reset`, { method: 'POST' });
      await refreshAll();
    };
    document.getElementById('btn-agent-stop').onclick = async () => {
      await api(`/agents/${editing.id}/stop`, { method: 'POST' });
      await refreshAll();
    };
    document.getElementById('btn-agent-del').onclick = async () => {
      if (!confirm(`Delete agent "${editing.name}"?`)) return;
      await api(`/agents/${editing.id}`, { method: 'DELETE' });
      state.selectedAgentId = null;
      await refreshAll();
    };
  }

  document.getElementById('agent-form').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const selectedTools = fd.getAll('tools').map(String);
    const numOrNull = (key) => {
      const raw = String(fd.get(key) ?? '').trim();
      return raw === '' ? null : Number(raw);
    };
    const payload = {
      name: fd.get('name'),
      role: fd.get('role'),
      departmentId: editing?.departmentId ?? (snap.departments[0]?.id || 'engineering'),
      provider: fd.get('provider'),
      model: fd.get('model') || null,
      baseUrl: fd.get('baseUrl') || null,
      cwd: fd.get('cwd') || null,
      permissionMode: fd.get('permissionMode'),
      maxSteps: Number(fd.get('maxSteps') || 16),
      maxCostUsd: numOrNull('maxCostUsd'),
      inputPricePer1M: numOrNull('inputPricePer1M'),
      outputPricePer1M: numOrNull('outputPricePer1M'),
      fallbackAgentId: fd.get('fallbackAgentId') || null,
      systemPrompt: fd.get('systemPrompt') || null,
      allowedTools: selectedTools,
    };
    const msg = document.getElementById('agent-form-msg');
    try {
      clearFormDraft(e.target);
      if (editing) {
        await api(`/agents/${editing.id}`, { method: 'PATCH', body: payload });
        msg.textContent = 'Saved.';
      } else {
        const created = await api('/agents', { method: 'POST', body: payload });
        state.selectedAgentId = created.id;
        msg.textContent = 'Created.';
      }
      await refreshAll(false, true);
    } catch (err) {
      msg.textContent = `Error: ${err.message}`;
    }
  };
}

function renderTasks() {
  const snap = state.snapshot;
  const allTasks = snap.tasks ?? [];
  const reviewQueue = allTasks.filter(item => item.needsReview);
  let tasks = allTasks;
  if (state.taskStatusFilter === 'needs-review') tasks = tasks.filter(t => t.needsReview);
  else if (state.taskStatusFilter !== 'all') tasks = tasks.filter(t => t.status === state.taskStatusFilter);
  if (state.taskProjectFilter !== 'all') tasks = tasks.filter(t => t.projectId === state.taskProjectFilter);

  const detail = state.selectedTaskDetail;
  const t = detail?.task;

  const el = document.getElementById('view-tasks');
  el.innerHTML = `
    <div class="page-head">
      <h2>Tasks &amp; Execution Logs</h2>
      <div class="flex-row">
        <button class="btn sm" id="btn-requeue-quota" title="Đưa các task từng bị failed do hết quota/balance quay lại hàng chờ">♻️ Requeue Quota-Failed</button>
        <span id="requeue-quota-msg" class="muted" style="font-size:12px"></span>
        <select id="filter-status" style="width:auto">
          ${['all', 'needs-review', 'running', 'queued', 'paused', 'done', 'failed', 'cancelled'].map(s => `<option value="${s}" ${state.taskStatusFilter === s ? 'selected' : ''}>Status: ${s === 'needs-review' ? `needs-review (${reviewQueue.length})` : s}</option>`).join('')}
        </select>
        <select id="filter-project" style="width:auto">
          <option value="all">All Projects</option>
          ${snap.projects.map(p => `<option translate="no" value="${esc(p.id)}" ${state.taskProjectFilter === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
        </select>
      </div>
    </div>

    ${reviewQueue.length ? `
      <div class="card" style="border-color:rgba(245,158,11,.55); background:rgba(245,158,11,.08); margin-bottom:14px">
        <div class="space-between" style="margin-bottom:6px">
          <strong style="color:#fbbf24">🚨 Cần bạn review trực tiếp (${reviewQueue.length} task lỗi kỹ thuật / cần quyết định)</strong>
          <span class="muted" style="font-size:12px">Các task hết quota tự xếp lại cuối hàng chờ — đây chỉ là các task cần bạn kiểm tra.</span>
        </div>
        ${reviewQueue.slice(0, 6).map(rt => `
          <div class="space-between" style="padding:6px 0; border-top:1px solid rgba(255,255,255,.08)">
            <div>
              <strong>${esc(rt.title || rt.prompt.slice(0, 60))}</strong>
              <span class="mono muted">(${esc(rt.id.slice(0, 8))} · ${esc(rt.agentId)})</span>
              <div class="muted" style="font-size:12px">${esc(rt.reviewReason || rt.error || 'Needs review')}</div>
            </div>
            <div class="flex-row">
              <button class="btn sm" data-jump-task="${esc(rt.id)}">Inspect</button>
              <button class="btn sm" data-ack-review="${esc(rt.id)}">Đã review</button>
            </div>
          </div>
        `).join('')}
      </div>
    ` : ''}

    <div class="split-tasks">
      <div class="card" style="max-height:76vh; overflow-y:auto">
        <h3>Task Queue &amp; History (${tasks.length})</h3>
        ${tasks.map(item => `
          <div class="list-item ${state.selectedTaskId === item.id ? 'selected' : ''}" data-select-task="${esc(item.id)}">
            <div class="space-between">
              <strong style="font-size:13px">${esc(item.title || item.prompt.slice(0, 48))}</strong>
              <div class="flex-row">
                ${item.needsReview ? `<span class="badge waiting">⚠️ Review</span>` : ''}
                <span class="badge ${esc(item.status)}">${esc(item.status)}</span>
              </div>
            </div>
            <div class="muted" style="font-size:12px; margin-top:3px">
              Agent: <span class="mono">${esc(item.agentId)}</span> · Tools: ${item.toolCalls ?? 0}
              ${item.failoverCount ? ` · ⚡ Failover ×${item.failoverCount}` : ''}
              ${item.reviewTaskId ? ' · Reviewed' : ''}
            </div>
            <div class="mono muted" style="font-size:11px; margin-top:2px">${esc(item.id.slice(0, 8))} · ${fmtDateTime(item.createdAt)}</div>
          </div>
        `).join('') || '<div class="muted">No matching tasks.</div>'}
      </div>

      <div class="card">
        ${t ? `
          <div class="space-between" style="margin-bottom:10px">
            <div>
              <h3 translate="no" style="margin:0">${esc(t.title || 'Task Detail')}</h3>
              <div class="mono muted" style="margin-top:2px">ID: ${esc(t.id)} · Agent: ${esc(t.agentId)} · Project: ${esc(t.projectId || 'default')}${t.failoverCount ? ` · ⚡ Failover ×${t.failoverCount} (${esc((t.failoverHistory || []).join(' → '))} → ${esc(t.agentId)})` : ''}</div>
            </div>
            <div class="flex-row">
              ${t.needsReview ? `<span class="badge waiting">⚠️ Needs Review</span>` : ''}
              <span class="badge ${esc(t.status)}">${esc(t.status)}</span>
              <span class="badge ${esc(t.accepted || 'pending')}">Acceptance: ${esc(t.accepted || 'pending')}</span>
            </div>
          </div>

          <div class="flex-row" style="margin-bottom:12px">
            ${t.status === 'queued' ? `<button class="btn sm" data-act="pause">Pause</button>` : ''}
            ${t.status === 'paused' ? `<button class="btn primary sm" data-act="resume">Resume</button>` : ''}
            ${['queued', 'paused', 'running'].includes(t.status) ? `<button class="btn danger sm" data-act="cancel">Cancel</button>` : ''}
            ${['done', 'failed', 'cancelled'].includes(t.status) ? `<button class="btn sm" data-act="retry">Retry</button>` : ''}
            ${t.needsReview ? `<button class="btn ok sm" data-ack-review="${esc(t.id)}">✓ Đánh dấu đã review</button>` : ''}
            ${t.status === 'done' ? `
              <button class="btn ok sm" data-accept="approved">Approve Output</button>
              <button class="btn danger sm" data-accept="rejected">Reject</button>
            ` : ''}
            <button class="btn primary sm" id="btn-escalate-neon">Escalate to Neon (GitHub)</button>
            <span id="escalate-neon-msg" class="muted" style="font-size:12px"></span>
          </div>

          <label>Prompt</label>
          <div class="pre-box">${esc(t.prompt)}</div>

          ${t.error ? `<label>Error</label><div class="err-box">${esc(t.error)}</div>` : ''}

          ${t.result ? `<label>Result Output</label><div class="pre-box">${esc(t.result)}</div>` : ''}

          ${(t.outputFiles?.length) ? `
            <label>Created / Modified Files</label>
            <div class="flex-row">${t.outputFiles.map(f => `<span class="nav-pill mono">${esc(f)}</span>`).join('')}</div>
          ` : ''}

          ${detail.reviewTask ? `
            <label>Multi-Agent Review Task (${esc(detail.reviewTask.agentId)} · <span class="badge ${esc(detail.reviewTask.status)}">${esc(detail.reviewTask.status)}</span>)</label>
            <div class="pre-box">${esc(detail.reviewTask.result || detail.reviewTask.error || 'Review in progress...')}</div>
            <button class="btn sm" style="margin-top:6px" data-jump-task="${esc(detail.reviewTask.id)}">Open Review Task Detail</button>
          ` : ''}

          <label>Execution Logs (${detail.events.length})</label>
          <div class="pre-box" style="max-height:260px">
            ${detail.events.map(ev => `[${fmtTime(ev.ts)}] [${ev.kind.toUpperCase()}] ${esc(ev.text)}`).join('\n') || '(no events yet)'}
          </div>
        ` : '<div class="muted">Select a task on the left to inspect its prompt, logs, output files, and controls.</div>'}
      </div>
    </div>
  `;

  document.getElementById('filter-status').onchange = (e) => { state.taskStatusFilter = e.target.value; renderTasks(); };
  document.getElementById('filter-project').onchange = (e) => { state.taskProjectFilter = e.target.value; renderTasks(); };

  const rqBtn = document.getElementById('btn-requeue-quota');
  if (rqBtn) rqBtn.onclick = async () => {
    const msg = document.getElementById('requeue-quota-msg');
    msg.textContent = 'Checking...';
    try {
      const r = await api('/tasks/requeue-quota-failed', { method: 'POST', body: { maxAgeHours: 72 } });
      msg.textContent = r.count ? `Đã xếp lại ${r.count} task vào hàng chờ!` : 'Không có task nào fail do quota.';
      await refreshAll(false, true);
    } catch (err) {
      msg.textContent = `Error: ${err.message}`;
    }
  };

  el.querySelectorAll('[data-ack-review]').forEach(btn => btn.onclick = async () => {
    await api(`/tasks/${btn.dataset.ackReview}/ack-review`, { method: 'POST' });
    await refreshAll(false, true);
  });

  el.querySelectorAll('[data-select-task], [data-jump-task]').forEach(btn => btn.onclick = async () => {
    state.selectedTaskId = btn.dataset.selectTask || btn.dataset.jumpTask;
    state.selectedTaskDetail = await api(`/tasks/${state.selectedTaskId}`).catch(() => null);
    renderTasks();
  });

  if (t) {
    el.querySelectorAll('[data-act]').forEach(btn => btn.onclick = async () => {
      const act = btn.dataset.act;
      const res = await api(`/tasks/${t.id}/${act}`, { method: 'POST' });
      if (act === 'retry' && res?.id) state.selectedTaskId = res.id;
      await refreshAll();
    });
    el.querySelectorAll('[data-accept]').forEach(btn => btn.onclick = async () => {
      await api(`/tasks/${t.id}/accept`, { method: 'POST', body: { accepted: btn.dataset.accept } });
      await refreshAll(false, true);
    });
    const escBtn = document.getElementById('btn-escalate-neon');
    if (escBtn) escBtn.onclick = async () => {
      const msg = document.getElementById('escalate-neon-msg');
      const note = prompt('Optional note for Antigravity (Neon) (leave blank to send task output as-is):');
      if (note === null) return;
      msg.textContent = 'Creating GitHub Issue...';
      try {
        const r = await api(`/tasks/${t.id}/escalate-neon`, { method: 'POST', body: { note } });
        msg.innerHTML = `Created <a href="${esc(r.url)}" target="_blank" rel="noopener" style="color:#93c5fd">${esc(r.url)}</a>`;
        await loadHandoffs(r.repo);
      } catch (err) {
        msg.textContent = `Error: ${err.message}`;
      }
    };
  }
}

function renderSettings() {
  const snap = state.snapshot;
  const info = state.providersInfo;
  const settings = snap.settings ?? {};
  const mcps = snap.mcpServers ?? [];

  const el = document.getElementById('view-settings');
  el.innerHTML = `
    <div class="page-head">
      <h2>Settings, Providers &amp; MCP</h2>
      <button class="btn sm" id="btn-reprobe">Probe Providers Now</button>
    </div>

    <div class="card">
      <h3>Provider Connectivity &amp; Auth Distinction</h3>
      <p class="muted" style="margin-top:0">${esc(info?.antigravityPolicy || '')}</p>
      <table>
        <thead>
          <tr><th>Provider</th><th>Type / Auth</th><th>Status</th><th>Models / Detail</th></tr>
        </thead>
        <tbody>
          ${(info?.providers ?? []).map(p => `
            <tr>
              <td><strong>${esc(p.label)}</strong><div class="mono muted">${esc(p.id)}</div></td>
              <td><span class="nav-pill">${esc(p.category)}</span><div class="muted" style="font-size:12px;margin-top:3px">${esc(p.authMode)}</div></td>
              <td><span class="badge ${p.online ? 'ok' : 'offline'}">${p.online ? 'Online' : 'Offline'}</span></td>
              <td>
                <div>${esc(p.detail)}</div>
                ${p.models?.length ? `<div class="mono muted" style="margin-top:3px">Models: ${esc(p.models.join(', '))}</div>` : ''}
              </td>
            </tr>
          `).join('')}
          ${info?.github ? `
            <tr>
              <td><strong>GitHub CLI (gh)</strong></td>
              <td><span class="nav-pill">official-cli</span><div class="muted" style="font-size:12px">Issues / PRs / Neon coordination</div></td>
              <td><span class="badge ${info.github.authenticated ? 'ok' : 'offline'}">${info.github.authenticated ? 'Authenticated' : 'Not Auth'}</span></td>
              <td>${esc(info.github.detail)}</td>
            </tr>
          ` : ''}
        </tbody>
      </table>
    </div>

    <div class="grid-2">
      <div class="card">
        <h3>Local Endpoints &amp; Default Workspace</h3>
        <form id="settings-form">
          <label>Local OpenAI-Compatible URL (LM Studio / llama.cpp GGUF)</label>
          <input type="text" name="localLlmUrl" value="${esc(settings.localLlmUrl || 'http://127.0.0.1:1234/v1')}" />
          <label>Ollama OpenAI-Compatible URL</label>
          <input type="text" name="ollamaUrl" value="${esc(settings.ollamaUrl || 'http://127.0.0.1:11434/v1')}" />
          <label>Default Workspace Directory</label>
          <input type="text" name="defaultWorkspace" value="${esc(settings.defaultWorkspace || 'workspaces/demo')}" />
          <div class="flex-row" style="margin-top:10px">
            <button class="btn primary" type="submit">Save Settings</button>
            <span id="settings-msg" class="muted"></span>
          </div>
          <div class="muted" style="font-size:12px; margin-top:8px">
            Note: Cloud API keys (<code>OPENAI_API_KEY</code>, <code>ANTHROPIC_API_KEY</code>, <code>GEMINI_API_KEY</code>) are configured in <code>.env</code> and never exposed to the browser.
          </div>
        </form>
      </div>

      <div class="card">
        <h3>MCP Servers (${mcps.length})</h3>
        ${mcps.map(m => `
          <div class="list-item">
            <div class="space-between">
              <strong>${esc(m.name)}</strong>
              <div class="flex-row">
                <span class="nav-pill">${esc(m.transport)}</span>
                <button class="btn sm" data-test-mcp="${esc(m.id)}">Test</button>
                <button class="btn danger sm" data-del-mcp="${esc(m.id)}">Remove</button>
              </div>
            </div>
            <div class="mono muted" style="margin-top:4px">${esc(m.transport === 'stdio' ? `${m.command} ${(m.args ?? []).join(' ')}` : m.url)}</div>
            <div id="mcp-res-${esc(m.id)}" class="mono muted" style="margin-top:4px"></div>
          </div>
        `).join('') || '<div class="muted" style="margin-bottom:10px">No external MCP servers configured yet.</div>'}

        <form id="mcp-form" style="margin-top:10px; border-top:1px solid var(--border); padding-top:10px">
          <div class="form-row">
            <div>
              <label>Server Name</label>
              <input type="text" name="name" required placeholder="e.g. filesystem" />
            </div>
            <div>
              <label>Transport</label>
              <select name="transport">
                <option value="stdio">stdio</option>
                <option value="http">http</option>
              </select>
            </div>
          </div>
          <label>Command (for stdio) or URL (for http)</label>
          <input type="text" name="target" required placeholder="npx or http://127.0.0.1:8080/mcp" />
          <label>Args (space-separated, stdio only)</label>
          <input type="text" name="args" placeholder="-y @modelcontextprotocol/server-memory" />
          <button class="btn sm primary" style="margin-top:8px" type="submit">Add MCP Server</button>
        </form>
      </div>
    </div>
  `;

  document.getElementById('btn-reprobe').onclick = () => refreshAll(true);

  document.getElementById('settings-form').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    await api('/settings', {
      method: 'PATCH',
      body: {
        localLlmUrl: fd.get('localLlmUrl'),
        ollamaUrl: fd.get('ollamaUrl'),
        defaultWorkspace: fd.get('defaultWorkspace'),
      },
    });
    clearFormDraft(e.target);
    document.getElementById('settings-msg').textContent = 'Saved.';
    await refreshAll(true, true);
  };

  document.getElementById('mcp-form').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const transport = fd.get('transport');
    const target = String(fd.get('target') || '').trim();
    await api('/mcp', {
      method: 'POST',
      body: {
        name: fd.get('name'),
        transport,
        command: transport === 'stdio' ? target : null,
        args: transport === 'stdio' ? String(fd.get('args') || '') : [],
        url: transport === 'http' ? target : null,
      },
    });
    clearFormDraft(e.target);
    await refreshAll(false, true);
  };

  el.querySelectorAll('[data-del-mcp]').forEach(btn => btn.onclick = async () => {
    await api(`/mcp/${btn.dataset.delMcp}`, { method: 'DELETE' });
    await refreshAll();
  });

  el.querySelectorAll('[data-test-mcp]').forEach(btn => btn.onclick = async () => {
    const out = document.getElementById(`mcp-res-${btn.dataset.testMcp}`);
    out.textContent = 'Connecting...';
    try {
      const r = await api(`/mcp/${btn.dataset.testMcp}/test`, { method: 'POST' });
      const names = (r.servers ?? []).flatMap(s => s.tools.map(t => t.name));
      out.textContent = `Connected! Tools (${names.length}): ${names.join(', ') || '(none)'}`;
    } catch (err) {
      out.textContent = `Failed: ${err.message}`;
    }
  });
}

function render(force = true) {
  if (!state.snapshot) return;
  const snap = state.snapshot;
  snap.agents = snap.agents.map(presentAgent);
  document.getElementById('pill-running').textContent = String(snap.tasks.filter(t => t.status === 'running').length);
  document.getElementById('pill-projects').textContent = String(snap.projects.length);
  document.getElementById('pill-agents').textContent = String(snap.agents.length);
  document.getElementById('pill-tasks').textContent = String(snap.tasks.length);
  document.getElementById('pill-providers').textContent = state.providersInfo
    ? String((state.providersInfo.providers ?? []).filter(p => p.online).length)
    : '…';

  renderPermissions();
  if (!force && isEditingActiveView()) return;

  if (state.view === 'overview') renderOverview();
  else if (state.view === 'projects') renderProjects();
  else if (state.view === 'agents') renderAgents();
  else if (state.view === 'tasks') renderTasks();
  else if (state.view === 'settings') renderSettings();

  restoreFormDrafts(document.getElementById(`view-${state.view}`));
}

document.querySelectorAll('.nav-btn[data-view]').forEach(btn => {
  btn.onclick = () => setView(btn.dataset.view);
});

document.addEventListener('office-language', () => {
  refreshQuotaClocks();
  const snap = state.snapshot;
  if (!snap) return;
  for (const line of document.querySelectorAll('[data-brief]')) {
    const event = displayedEvents[Number(line.dataset.brief)];
    if (event) line.textContent = officeBrief(event, snap, language);
  }
});
function refreshQuotaClocks() {
  if (!document.hidden && state.view === 'overview' && state.quotaGuardian?.pools?.length)
    updateQuotaResets(state.quotaGuardian.pools, Date.now(), language);
}
document.addEventListener('visibilitychange', refreshQuotaClocks);
setInterval(refreshQuotaClocks, 1000);

connectWs();
void refreshAll(false, true);
setInterval(() => void refreshAll(false, false), 15000);

installSpeechStyle();
setInterval(() => {
  if (!state.snapshot) return;
  const agents=state.snapshot.agents.map(a=>{const task=state.snapshot.tasks.find(t=>t.agentId===a.id);return {...a,lastTaskStatus:task?.status,lastTaskId:task?.id};});
  const voices=speech.tick(agents,performance.now());
  for (const el of document.querySelectorAll('[data-speech-agent]')) {const v=voices.get(el.dataset.speechAgent);if(v){updateBubble(el,v);el.classList.toggle('quiet',v.hidden || performance.now()>=v.until);}}
},500);
