import { language, t, localize } from './hub-language.js';
import { brief } from './hub-summary.js';
import { openAdministration } from './hub-admin.js';
import {
  sessionAuth,
  sessionInfo,
  sessionHeaders,
  ensureStepUp,
  logout,
  authRequest,
} from './hub-session.js';
import { createMediaWorkspace, pruneMedia } from './hub-media.js';
// Pure event projection. No chatter engine, provider SDK, inference or execution-on-read.
const TOKEN = window.__OFFICE_TOKEN__ || '';
const $ = (id) => document.getElementById(id);
const channels = [
  ['all', 'All activity', '#'],
  ['coordination', 'Coordination', '◈'],
  ['agents', 'Agent conversations', '↔'],
  ['review', 'Review & rework', '✓'],
  ['system', 'Infrastructure', '⌘'],
  ['quota', 'Quota & handover', '◷'],
  ['owner', 'Owner notifications', '◇'],
  ['blockers', 'Blockers', '!'],
];
const state = {
  channel: 'all',
  messages: [],
  cursor: null,
  older: null,
  historical: false,
  context: null,
  busy: false,
  pending: false,
  newCount: 0,
  reconnect: 0,
  request: 0,
  pendingArtifacts: [],
};
const e = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};
const label = (id) =>
  state.context?.agents.find((a) => a.id === id)?.name ??
  ({ system: 'System', owner: 'Owner', unspecified: 'Unspecified' }[id] || id);
const recoveryActive = () => !!document.querySelector('dialog[open][data-recovery]');
async function api(path, opts = {}) {
  const r = await fetch(`/api/communication/${path}`, {
    ...opts,
    credentials: 'same-origin',
    headers: {
      ...(!sessionAuth ? { 'x-office-token': TOKEN } : {}),
      ...sessionHeaders(opts.method || 'GET'),
      ...(opts.body ? { 'content-type': 'application/json' } : {}),
      ...opts.headers,
    },
  });
  const data = await r.json();
  if (r.status === 401 && sessionAuth && !recoveryActive()) location.assign('/hub-login');
  if (!r.ok) throw Error(data.error || `HTTP ${r.status}`);
  return data;
}
function notice(text) {
  $('notice').textContent = text;
  $('notice').classList.toggle('hidden', !text);
}
function query() {
  const q = new URLSearchParams({ limit: '100', channel: state.channel });
  for (const id of ['project', 'sender', 'recipient', 'task', 'workflow', 'eventType', 'search'])
    if ($(id).value.trim()) q.set(id, $(id).value.trim());
  for (const id of ['since', 'until']) if ($(id).value) q.set(id, String(new Date($(id).value).getTime()));
  return q;
}
function drawChannels() {
  const nav = $('channels');
  nav.replaceChildren(
    ...channels.map(([id, name, symbol]) => {
      const b = e('button', id === state.channel ? 'active' : '');
      b.type = 'button';
      b.append(e('span', 'symbol', symbol), e('span', '', name));
      b.onclick = () => {
        state.channel = id;
        mobileChannel.value = id;
        $('channel-title').textContent = t(name);
        drawChannels();
        load();
      };
      return b;
    }),
  );
}
function updateFeedLabels() {
  const vi = language === 'vi';
  const channel = channels.find(([id]) => id === state.channel);
  $('channel-title').textContent = t(channel[1]);
  $('feed-summary').textContent = vi
    ? state.messages.length + ' sự kiện · ' + (state.historical ? 'lịch sử' : 'trực tiếp')
    : state.messages.length + ' events in this page · ' + (state.historical ? 'history' : 'live window');
}
function updateBrief(row, m) {
  const workflowTitle = m.taskId ? null : state.context?.workflows?.find((w) => w.id === m.workflowId)?.title;
  const summary = row.querySelector('.brief');
  if (summary)
    summary.textContent = brief(
      { ...m, workflowTitle },
      (id) => (id === 'owner' ? t('Owner') : label(id)),
      language,
    );
}
document.addEventListener('office-language', () => {
  const feed = $('feed');
  const atEnd = feed.scrollHeight - feed.clientHeight - feed.scrollTop < 60;
  updateFeedLabels();
  updateUnread();
  const byId = new Map(state.messages.map((m) => [m.id, m]));
  for (const row of feed.querySelectorAll('.message')) {
    const m = byId.get(row.dataset.id);
    if (m) updateBrief(row, m);
  }
  if (atEnd)
    queueMicrotask(() => {
      feed.scrollTop = feed.scrollHeight;
    });
});
function message(m) {
  const row = e('article', 'message');
  row.dataset.id = m.id;
  const outgoing = m.senderType === 'owner' || m.senderType === 'operator';
  if (outgoing) row.classList.add('outgoing');
  if (m.senderType === 'system') row.classList.add('system');
  const sender = outgoing ? (m.senderType === 'owner' ? 'Owner' : 'Operator') : label(m.senderId);
  const avatar = e(
    'div',
    `avatar ${m.senderType}`,
    m.senderType === 'system'
      ? '◈'
      : sender
          .split(/[ -]/)
          .map((x) => x[0])
          .join('')
          .slice(0, 2)
          .toUpperCase(),
  );
  row.append(avatar);
  const body = e('div', 'message-body');
  row.append(body);
  const head = e('div', 'message-head');
  const name = e('strong', '', sender);
  if (m.senderType === 'agent') name.translate = false;
  name.title = m.senderId;
  head.append(
    name,
    e(
      'span',
      'recipient',
      m.recipientIds.length ? '→ ' + m.recipientIds.map(label).join(', ') : 'No recorded recipient',
    ),
    e('span', `tag ${m.severity}`, m.eventType.replaceAll('.', ' ').toUpperCase()),
  );
  const time = e(
    'time',
    '',
    new Date(m.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
  );
  time.title = new Date(m.timestamp).toLocaleString();
  if (m.senderType === 'system') {
    // The orchestration target is not necessarily the recipient of a chat.
    head.querySelector('.recipient')?.remove();
  }
  head.append(time);
  const compact = !outgoing;
  const text = e('p', compact ? 'brief' : '', compact ? '' : m.content);
  text.translate = false;
  body.append(head, text);
  if (compact) updateBrief(row, m);
  const meta = e('div', 'meta');
  if (m.taskId) {
    const a = e('a', '', `Task ${m.taskId.slice(0, 8)} ↗`);
    a.href = sessionAuth
      ? `/communication?task=${encodeURIComponent(m.taskId)}`
      : `/?task=${encodeURIComponent(m.taskId)}`;
    if (sessionAuth)
      a.onclick = (event) => {
        event.preventDefault();
        openTask(m.taskId);
      };
    meta.append(a);
  }
  if (m.workflowId) {
    const b = e('a', '', `Workflow ${m.workflowId.slice(0, 8)}`);
    b.href = '#';
    b.onclick = (ev) => {
      ev.preventDefault();
      $('workflow').value = m.workflowId;
      load();
    };
    meta.append(b);
  }
  if (m.revision !== null) meta.append(e('span', '', `Revision ${m.revision}`));
  if (m.sha) meta.append(e('span', '', m.sha.slice(0, 8)));
  if (m.projectId)
    meta.append(
      e('span', '', state.context?.projects.find((p) => p.id === m.projectId)?.name ?? m.projectId),
    );
  if (m.taskStatus) {
    const t = e('span', '', m.taskStatus);
    t.dataset.taskState = '';
    meta.append(t);
  }
  if (m.deliveryState) {
    const t = e('span', '', m.deliveryState === 'stored' ? 'Stored · no automatic wake' : m.deliveryState);
    t.dataset.delivery = '';
    meta.append(t);
  }
  for (const url of m.artifactLinks) {
    try {
      const u = new URL(url);
      if (u.protocol !== 'https:') continue;
      const a = e('a', '', `${u.hostname} ↗`);
      a.href = u.href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      meta.append(a);
    } catch {
      /* deny */
    }
  }
  if (!compact) body.append(meta);
  for (const artifact of m.attachments ?? []) body.append(mediaWorkspace.card(artifact));
  const detail = e('details');
  detail.append(e('summary', '', compact ? 'Details' : 'Message source'));
  if (compact) {
    const original = e('p', 'original', m.content);
    original.translate = false;
    detail.append(original, meta);
  }
  detail.append(
    e(
      'div',
      '',
      `Sender: ${m.senderId}\nRecipient / target: ${m.recipientIds.join(', ') || 'unspecified'}\nSource: ${m.sourceRef}\nRecorded actor (not authenticated sender): ${m.reportedActor ?? 'unspecified'}\nEvent: ${m.eventId} · Correlation: ${m.correlationId ?? 'unspecified'}\n${m.technical ? 'Technical content withheld; use the authorized task view.' : 'Only recorded fields are displayed.'}`,
    ),
  );
  body.append(detail);
  // Finalize line wrapping before the live cursor checks the bottom of the feed.
  localize(row);
  return row;
}
function render(keep = false) {
  const feed = $('feed'),
    top = feed.scrollTop,
    nearEnd = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 70;
  const existing = new Map(
    keep ? [...feed.querySelectorAll('.message')].map((row) => [row.dataset.id, row]) : [],
  );
  const next = state.messages.map((m) => existing.get(m.id) ?? message(m));
  for (const child of [...feed.children])
    if (!next.includes(child)) {
      for (const media of child.querySelectorAll('video,audio')) media.pause();
      child.remove();
    }
  next.forEach((node, index) => {
    if (feed.children[index] !== node) feed.insertBefore(node, feed.children[index] ?? null);
  });
  if (!state.messages.length) {
    const n = e('div', 'empty');
    n.append(
      e('strong', '', 'A little quiet here.'),
      e('span', '', 'No recorded events match these filters. New activity will appear here.'),
    );
    feed.append(n);
  }
  pruneMedia();
  $('older').disabled = !state.older;
  updateFeedLabels();
  if (!keep || ($('follow').checked && nearEnd)) feed.scrollTop = feed.scrollHeight;
  else feed.scrollTop = top;
}
let filterTimer;
function reloadSoon() {
  clearTimeout(filterTimer);
  filterTimer = setTimeout(() => load(), 250);
}
async function load(before) {
  const request = ++state.request;
  try {
    notice('');
    const q = query();
    if (before) q.set('before', before);
    const data = await api(`feed?${q}`);
    if (request !== state.request) return;
    state.messages = data.messages;
    state.cursor = data.cursor;
    state.older = data.older;
    state.historical = !!before;
    state.newCount = 0;
    updateUnread();
    render();
    if (data.scanLimited)
      notice(
        'Search paused after a bounded scan. Use Earlier to continue, or narrow the project/time filters.',
      );
  } catch (err) {
    notice(err.message);
  }
}
function updateUnread() {
  $('unread').textContent =
    language === 'vi' ? `${state.newCount} sự kiện mới ↓` : `${state.newCount} new events ↓`;
  $('unread').classList.toggle('hidden', !state.newCount);
}
async function recover() {
  if (recoveryActive()) return;
  if (state.busy) {
    state.pending = true;
    return;
  }
  if (!state.cursor) return;
  state.busy = true;
  const request = state.request;
  try {
    let more = true;
    let rounds = 0;
    while (more && rounds++ < 20) {
      const q = query();
      q.set('after', state.cursor);
      const data = await api(`feed?${q}`);
      if (request !== state.request) return;
      const ids = new Set(state.messages.map((m) => m.id));
      const added = data.messages.filter((m) => !ids.has(m.id));
      if (added.length) {
        state.newCount += added.length;
        if (
          state.newCount === added.length &&
          !state.historical &&
          $('follow').checked &&
          $('feed').scrollHeight - $('feed').scrollTop - $('feed').clientHeight < 70 &&
          ![...$('feed').querySelectorAll('video,audio')].some((m) => !m.paused)
        ) {
          state.messages = [...state.messages, ...added]
            .sort(
              (a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id, undefined, { numeric: true }),
            )
            .slice(-100);
          render(true);
          if (
            $('follow').checked &&
            $('feed').scrollHeight - $('feed').scrollTop - $('feed').clientHeight < 70
          )
            state.newCount = 0;
        }
        updateUnread();
      }
      state.cursor = data.cursor;
      if (!state.historical && state.messages.length) {
        const oldest = state.messages[0];
        const c = JSON.parse(atob(state.cursor.replaceAll('-', '+').replaceAll('_', '/')));
        c.edge = [oldest.timestamp, ...oldest.id.split(':').map(Number)];
        state.older = btoa(JSON.stringify(c)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
        $('older').disabled = false;
      }
      more = data.hasMore;
    }
    if (more) state.pending = true;
    await context();
    const updates = await api('records?ids=' + encodeURIComponent(state.messages.map((m) => m.id).join(',')));
    if (request === state.request) {
      const byId = new Map(updates.messages.map((m) => [m.id, m]));
      const previous = new Map(state.messages.map((m) => [m.id, m]));
      state.messages = state.messages.map((m) => byId.get(m.id) ?? m);
      for (const row of $('feed').querySelectorAll('.message')) {
        const m = byId.get(row.dataset.id);
        if (!m) continue;
        const before = previous.get(m.id);
        if (
          before?.outcome !== m.outcome ||
          before?.reviewRecipient !== m.reviewRecipient ||
          before?.taskTitle !== m.taskTitle
        )
          updateBrief(row, m);
        const delivery = row.querySelector('[data-delivery]');
        if (delivery)
          delivery.textContent =
            m.deliveryState === 'stored' ? 'Stored · no automatic wake' : m.deliveryState;
        const task = row.querySelector('[data-task-state]');
        if (task) task.textContent = m.taskStatus ?? 'unspecified';
      }
    }
  } catch (err) {
    notice(err.message);
  } finally {
    state.busy = false;
    if (state.pending) {
      state.pending = false;
      setTimeout(recover, 250);
    }
  }
}
function options(id, rows, initial) {
  const select = $(id),
    value = select.value;
  select.replaceChildren();
  if (initial) {
    const n = e('option', '', initial);
    n.value = '';
    select.append(n);
  }
  for (const row of rows) {
    const n = e('option', '', row.name);
    n.value = row.id;
    select.append(n);
  }
  select.value = value;
}
async function context() {
  const c = await api('context');
  state.context = c;
  options('project', c.projects, 'All projects');
  options('mobile-project', c.projects, 'All projects');
  $('mobile-project').value = $('project').value;
  options('compose-project', c.projects, 'Choose project');
  options(
    'sender',
    [{ id: 'system', name: 'System' }, { id: 'owner', name: 'Owner' }, ...c.agents],
    'All senders',
  );
  options('recipient', c.agents, 'All recipients');
  const selected = new Set([...$('target').selectedOptions].map((x) => x.value));
  options('target', c.agents);
  for (const option of $('target').options) option.selected = selected.has(option.value);
  $('agent-count').textContent = String(c.agents.length);
  $('agents').replaceChildren(
    ...c.agents.map((a) => {
      const row = e('div', 'agent');
      row.append(e('div', 'avatar', a.name.slice(0, 2).toUpperCase()));
      const text = e('div');
      text.append(e('div', 'agent-name', a.name));
      let status = a.executions.map((x) => x.view).join(', ');
      if (['HOLD', 'HARD_LIMIT', 'AWAITING_VERIFICATION'].includes(a.quotaState))
        status = `Quota ${a.quotaState}`;
      if (!status)
        status =
          a.provider === 'external-worker'
            ? a.lastSeen && Date.now() - a.lastSeen < 180000
              ? 'available · heartbeat fresh'
              : 'offline · no fresh heartbeat'
            : `${a.status} · ${a.provider}`;
      if (a.coordinatorFor.length) status += ' · configured coordinator';
      text.append(e('div', 'agent-state', status));
      row.title = `${status}\nOwnership: ${a.ownership}`;
      row.append(
        text,
        e(
          'span',
          `agent-dot ${status.includes('executing') ? 'executing' : status.includes('Quota') ? 'hold' : ''}`,
        ),
      );
      row.onclick = () => {
        $('sender').value = a.id;
        load();
      };
      return row;
    }),
  );
  drawWorkflows();
}
function drawWorkflows() {
  const list = state.context.workflows.filter(
    (w) =>
      (!$('project').value || w.projectId === $('project').value) &&
      (!$('workflow').value || w.id === $('workflow').value),
  );
  $('workflows').replaceChildren(
    ...list.slice(0, 20).map((w) => {
      const card = e('article', 'workflow');
      card.append(
        e('h3', '', w.title),
        e('span', `tag ${w.waitingReason ? 'warning' : ''}`, w.state.replaceAll('_', ' ')),
        e('div', 'wf-meta', `REV ${w.revision} · ${w.sha?.slice(0, 8) ?? 'SHA unspecified'}`),
      );
      const decisive = w.reviews.filter((r) => ['APPROVED', 'CHANGES_REQUESTED'].includes(r.verdict)).length;
      const bar = e('div', 'progress-track'),
        fill = e('div', 'progress-fill');
      fill.style.width = `${Math.min(100, (decisive / Math.max(1, w.quorum)) * 100)}%`;
      bar.append(fill);
      card.append(
        bar,
        e('div', 'review-count', `${decisive}/${w.quorum} review responses · current revision`),
        e('p', '', w.waitingReason || w.nextAction),
        e(
          'div',
          'wf-meta',
          `Responsible: ${label(w.responsibleAgentId)} · ${new Date(w.updatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`,
        ),
      );
      for (const r of w.reviews) card.append(e('div', 'review-count', `${label(r.reviewer)} · ${r.verdict}`));
      const button = e('button', '', 'Follow workflow →');
      button.onclick = () => {
        $('workflow').value = w.id;
        $('advanced').classList.remove('hidden');
        load();
      };
      card.append(button);
      return card;
    }),
  );
  if (!list.length) $('workflows').append(e('p', 'details-caption', 'No active workflows in this view.'));
}
let refreshTimer;
function connect() {
  if (recoveryActive()) {
    setTimeout(connect, 3000);
    return;
  }
  const socket = new WebSocket(
    `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws?channel=communication${sessionAuth ? '' : '&token=' + encodeURIComponent(TOKEN)}`,
  );
  socket.onopen = () => {
    state.reconnect = 0;
    $('connection').textContent = 'Connected to office';
    document.querySelector('.live-dot').classList.add('online');
    recover();
  };
  socket.onmessage = () => {
    if (!refreshTimer)
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        recover();
      }, 200);
  };
  socket.onclose = () => {
    $('connection').textContent = 'Reconnecting · history preserved';
    document.querySelector('.live-dot').classList.remove('online');
    setTimeout(connect, Math.min(30000, 1000 * 2 ** state.reconnect++));
  };
  socket.onerror = () => socket.close();
}
for (const id of ['project', 'sender', 'recipient', 'task', 'workflow', 'eventType', 'since', 'until'])
  $(id).onchange = () => {
    if (id === 'project') $('mobile-project').value = $('project').value;
    load();
    if (state.context) drawWorkflows();
  };
$('search').oninput = reloadSoon;
$('more-filters').onclick = () => $('advanced').classList.toggle('hidden');
$('older').onclick = () => load(state.older);
$('latest').onclick = () => load();
$('unread').onclick = () => {
  load();
  state.newCount = 0;
  updateUnread();
};
$('action').onchange = () => {
  $('execution-confirm').classList.toggle('hidden', $('action').value !== 'execute');
  $('send').textContent = $('action').value === 'execute' ? 'Create task ↗' : 'Send message ➤';
};
let pendingKey = null;
$('composer').onsubmit = async (event) => {
  event.preventDefault();
  const button = $('send');
  button.disabled = true;
  try {
    if (!($('compose-project').value || $('project').value))
      throw Error('Select an explicit message project first.');
    const recipientIds = [...$('target').selectedOptions].map((x) => x.value);
    if (!recipientIds.length) throw Error('Select one or more agents.');
    if (sessionAuth && sessionInfo.role === 'owner' && $('action').value === 'execute') await ensureStepUp();
    pendingKey ??= crypto.randomUUID();
    const input = {
      key: pendingKey,
      projectId: $('compose-project').value || $('project').value,
      recipientIds,
      eventType: $('message-type').value,
      content: $('content').value,
      action: $('action').value,
      confirmExecution: $('confirm-execution').checked,
      taskId: $('task').value || null,
      workflowId: $('workflow').value || null,
      attachmentIds: state.pendingArtifacts.map((a) => a.id),
    };
    const result = await api('messages', {
      method: 'POST',
      headers: { 'x-owner-token': $('owner-token').value },
      body: JSON.stringify(input),
    });
    $('compose-result').textContent = result.dispatch
      ? 'Task created through office policy'
      : 'Stored · no agent wake';
    $('content').value = '';
    $('confirm-execution').checked = false;
    $('action').value = $('action').options[0].disabled ? 'execute' : 'notify';
    $('action').onchange();
    state.pendingArtifacts = [];
    drawPending();
    pendingKey = null;
    recover();
  } catch (err) {
    $('compose-result').textContent = err.message;
  } finally {
    button.disabled = false;
  }
};
$('composer').addEventListener('change', () => (pendingKey = null));
$('content').oninput = () => {
  pendingKey = null;
};
$('follow').onchange = () => {
  if ($('follow').checked && state.newCount) load();
};
$('compose-project').onchange = () => {
  pendingKey = null;
};

function artifactHeaders() {
  return !sessionAuth && $('owner-token').value ? { 'x-owner-token': $('owner-token').value } : {};
}
function artifactContext() {
  const projectId = $('compose-project').value || $('project').value;
  if (!projectId) throw Error('Select an explicit message project.');
  const workflow = state.context?.workflows.find((w) => w.id === $('workflow').value);
  return {
    projectId,
    taskId: $('task').value || undefined,
    workflowId: workflow?.id,
    revision: workflow?.revision,
    sha: workflow?.sha,
  };
}
function drawPending() {
  $('pending-artifacts').replaceChildren(
    ...state.pendingArtifacts.map((a) => {
      const n = e('span', '', a.name + ' ×');
      n.onclick = () => {
        state.pendingArtifacts = state.pendingArtifacts.filter((x) => x.id !== a.id);
        pendingKey = null;
        drawPending();
      };
      return n;
    }),
  );
}
function mediaDialog(title) {
  const d = e('dialog', 'media-dialog'),
    head = e('header', 'media-dialog-head'),
    close = e('button', '', 'Close ×');
  close.type = 'button';
  close.onclick = () => d.close();
  head.append(e('strong', '', title), close);
  d.append(head);
  document.body.append(d);
  d.onclose = () => {
    d.remove();
    pruneMedia();
  };
  d.showModal();
  return d;
}
async function openFeedback(artifact, annotation) {
  const d = mediaDialog('Evidence feedback'),
    form = e('form', 'feedback-form');
  form.append(
    e(
      'p',
      'review-context',
      artifact.name +
        ' · revision ' +
        (artifact.revision ?? '?') +
        ' · ' +
        (artifact.sha ?? 'SHA unspecified'),
    ),
  );
  const action = e('select');
  for (const value of [
    'COMMENT',
    'APPROVE',
    'REQUEST_CHANGES',
    'REJECT',
    'FOLLOW_UP',
    'REQUEST_REVIEW',
    'REQUEST_BUILD',
  ]) {
    const option = e(
      'option',
      '',
      value === 'REJECT' ? 'Reject evidence (keep workflow open)' : value.replaceAll('_', ' '),
    );
    option.value = value;
    option.disabled =
      value !== 'COMMENT' && (!artifact.workflowId || (sessionAuth && sessionInfo.role !== 'owner'));
    action.append(option);
  }
  const text = e('textarea');
  text.required = true;
  text.placeholder = 'Feedback bound to this artifact and revision';
  const recipient = e('select');
  recipient.append(new Option('Workflow recipient', ''));
  for (const a of state.context?.agents ?? []) {
    const option = e('option', '', a.name);
    option.value = a.id;
    recipient.append(option);
  }
  const step = e('label'),
    ack = e('input');
  ack.type = 'checkbox';
  if (artifact.externalUrl)
    step.append(
      ack,
      document.createTextNode(' I checked this external build independently. The server did not fetch it.'),
    );
  const submit = e('button', '', 'Save feedback');
  submit.type = 'submit';
  const result = e('p');
  let feedbackKey = crypto.randomUUID();
  text.oninput = () => (feedbackKey = crypto.randomUUID());
  form.append(action, text, recipient, step, submit, result);
  form.onsubmit = async (event) => {
    event.preventDefault();
    submit.disabled = true;
    try {
      if (action.value !== 'COMMENT') await ensureStepUp();
      await api('feedback', {
        method: 'POST',
        headers: artifactHeaders(),
        body: JSON.stringify({
          key: feedbackKey,
          action: action.value,
          artifactIds: [artifact.id],
          projectId: artifact.projectId,
          workflowId: artifact.workflowId,
          taskId: artifact.taskId,
          revision: artifact.revision,
          sha: artifact.sha,
          content: text.value,
          acceptExternalEvidence: ack.checked,
          recipientId: recipient.value,
          annotation,
          confirm: action.value !== 'COMMENT',
        }),
      });
      result.textContent = 'Feedback recorded for this revision.';
      step.value = '';
      recover();
    } catch (error) {
      result.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  };
  d.append(form);
}
const mediaWorkspace = createMediaWorkspace({
  loadText: (id) => api('artifacts/' + id + '/text', { headers: artifactHeaders() }),
  feedback: sessionAuth && sessionInfo.role === 'viewer' ? null : openFeedback,
  markEvidence:
    sessionAuth && sessionInfo.role !== 'owner'
      ? null
      : async (a) => {
          await ensureStepUp();
          return api('evidence/current', {
            method: 'POST',
            headers: artifactHeaders(),
            body: JSON.stringify({
              artifactId: a.id,
              projectId: a.projectId,
              workflowId: a.workflowId,
              revision: a.revision,
              sha: a.sha,
              confirm: true,
            }),
          });
        },
  onError: notice,
});
$('artifact-files').onchange = async () => {
  const files = [...$('artifact-files').files];
  $('send').disabled = true;
  try {
    if (state.pendingArtifacts.length + files.length > 10) throw Error('At most 10 attachments per message.');
    for (const file of files) {
      const input = { ...artifactContext(), name: file.name };
      const a = await api('artifacts/upload', {
        method: 'POST',
        headers: {
          ...artifactHeaders(),
          'content-type': 'application/octet-stream',
          'x-artifact-metadata': encodeURIComponent(JSON.stringify(input)),
        },
        body: file,
      });
      state.pendingArtifacts.push(a);
      pendingKey = null;
      drawPending();
    }
    $('compose-result').textContent = 'Evidence stored · no agent wake';
  } catch (error) {
    $('compose-result').textContent = error.message;
  } finally {
    $('artifact-files').value = '';
    $('send').disabled = false;
  }
};
$('external-artifact').onclick = () => {
  const d = mediaDialog('External build artifact'),
    form = e('form', 'feedback-form');
  const fields = {};
  for (const [name, placeholder] of [
    ['name', 'Build name'],
    ['externalUrl', 'Approved HTTPS build URL'],
    ['buildVersion', 'Build version'],
    ['testStatus', 'Test status'],
    ['checksum', 'SHA-256 checksum (optional)'],
    ['buildTimestamp', 'Build timestamp (ISO 8601)'],
    ['size', 'Build size in bytes'],
    ['releaseNotes', 'Release notes'],
  ]) {
    const input = e('input');
    input.name = name;
    input.placeholder = placeholder;
    input.required = ['name', 'externalUrl'].includes(name);
    fields[name] = input;
    form.append(input);
  }
  const submit = e('button', '', 'Register build link');
  submit.type = 'submit';
  const result = e('p');
  form.append(submit, result);
  form.onsubmit = async (event) => {
    event.preventDefault();
    try {
      const input = { ...artifactContext() };
      for (const [name, n] of Object.entries(fields))
        if (n.value)
          input[name] =
            name === 'size' ? Number(n.value) : name === 'buildTimestamp' ? Date.parse(n.value) : n.value;
      const a = await api('artifacts/external', {
        method: 'POST',
        headers: artifactHeaders(),
        body: JSON.stringify(input),
      });
      state.pendingArtifacts.push(a);
      drawPending();
      d.close();
    } catch (error) {
      result.textContent = error.message;
    }
  };
  d.append(form);
};

if (sessionAuth) {
  document.querySelector('.composer>small').textContent =
    'Choose a project. Task and workflow filters provide context.';
  document.querySelector('.topbar>a').remove();
  document.querySelectorAll('.rail a.rail-mark').forEach((n) => n.remove());
  document.querySelector('.composer-heading strong').textContent =
    sessionInfo.role === 'owner' ? 'Owner message' : 'Operator message';
  $('owner-token').classList.add('hidden');
  const area = e('div', 'session-controls');
  area.append(e('span', '', sessionInfo.username + ' · ' + sessionInfo.role));
  const out = e('button', '', 'Sign out');
  out.type = 'button';
  out.onclick = () => logout().catch((error) => notice(error.message));
  area.append(out);
  if (sessionInfo.role === 'owner') {
    const admin = e('button', '', 'Manage');
    admin.type = 'button';
    admin.onclick = () =>
      openAdministration({ api, mediaDialog, e, projects: state.context?.projects ?? [] });
    area.append(admin);
    const all = e('button', '', 'Revoke sessions');
    all.type = 'button';
    all.onclick = () => logout(true).catch((error) => notice(error.message));
    area.append(all);
  }
  document.querySelector('.topbar').append(area);
  if (
    sessionInfo.role === 'viewer' ||
    (sessionInfo.role === 'operator' &&
      !sessionInfo.permissions.some((x) => ['task:create', 'message:send'].includes(x)))
  )
    $('composer').classList.add('hidden');
  if (sessionInfo.role === 'operator') {
    const rights = sessionInfo.permissions;
    for (const option of $('action').options)
      option.disabled = !rights.includes(option.value === 'notify' ? 'message:send' : 'task:create');
    if (!rights.includes('message:send')) {
      $('action').value = 'execute';
      $('action').onchange();
    }
    if (!rights.includes('artifact:upload'))
      document.querySelector('.attachment-compose').classList.add('hidden');
  }
}

async function openTask(id) {
  try {
    const task = await api('tasks/' + encodeURIComponent(id));
    const d = mediaDialog('Task ' + task.id.slice(0, 8)),
      body = e('div', 'feedback-form');
    body.append(
      e('strong', '', task.title || task.id),
      e('p', '', task.status + ' · responsible ' + label(task.agentId)),
    );
    for (const artifact of task.artifacts) body.append(mediaWorkspace.card(artifact));
    if (sessionInfo?.role === 'owner' || sessionInfo?.role === 'operator')
      for (const action of ['pause', 'resume', 'cancel']) {
        if (sessionInfo.role === 'operator' && !sessionInfo.permissions.includes('task:' + action)) continue;
        if (
          (action === 'pause' && task.status !== 'queued') ||
          (action === 'resume' && task.status !== 'paused')
        )
          continue;
        const b = e('button', '', action + ' task');
        b.type = 'button';
        b.onclick = async () => {
          try {
            if (action === 'cancel') {
              if (!confirm('Cancel this task?')) return;
              await ensureStepUp();
            }
            await api('tasks/' + encodeURIComponent(id) + '/control', {
              method: 'POST',
              body: JSON.stringify({ action, confirm: true }),
            });
            b.textContent = action + ' requested';
            recover();
          } catch (error) {
            notice(error.message);
          }
        };
        body.append(b);
      }
    d.append(body);
  } catch (error) {
    notice(error.message);
  }
}
const mobileChannel = e('select', 'mobile-pool-button');
mobileChannel.id = 'mobile-channel';
mobileChannel.setAttribute('aria-label', 'Select channel');
for (const [id, name] of channels) mobileChannel.append(new Option(name, id));
mobileChannel.onchange = () => {
  $('channels').children[mobileChannel.selectedIndex]?.click();
};
document.querySelector('.filters').append(mobileChannel);
const mobileProject = e('select', 'mobile-pool-button');
mobileProject.id = 'mobile-project';
mobileProject.setAttribute('aria-label', 'Filter project');
mobileProject.onchange = () => {
  $('project').value = mobileProject.value;
  $('project').onchange();
};
document.querySelector('.filters').append(mobileProject);
const poolButton = e('button', 'mobile-pool-button', 'Agents / workflows');
poolButton.type = 'button';
poolButton.onclick = () => {
  const d = mediaDialog('Office execution state');
  for (const a of state.context?.agents ?? [])
    d.append(
      e(
        'p',
        '',
        label(a.id) + ' · ' + a.quotaState + ' · ' + (a.executions.map((v) => v.view).join(', ') || a.status),
      ),
    );
  for (const w of state.context?.workflows ?? []) {
    d.append(
      e('strong', '', w.title),
      e('p', '', w.state + ' · rev ' + w.revision + ' · ' + (w.waitingReason || w.nextAction)),
    );
    const follow = e('button', '', 'Follow workflow');
    follow.type = 'button';
    follow.onclick = () => {
      $('workflow').value = w.id;
      load();
      d.close();
    };
    d.append(follow);
  }
};
document.querySelector('.filters').append(poolButton);
const queryTask = new URLSearchParams(location.search).get('task');
if (queryTask && /^[a-f0-9-]{36}$/i.test(queryTask)) {
  $('task').value = queryTask;
  $('advanced').classList.remove('hidden');
}

const compact = matchMedia('(max-width:760px)');
const composeToggle = e('button', 'mobile-pool-button', '');
composeToggle.type = 'button';
const fold = (collapsed) => {
  const feed = $('feed');
  const follow = $('follow').checked && feed.scrollHeight - feed.scrollTop - feed.clientHeight < 40;
  $('composer').classList.toggle('folded', collapsed);
  composeToggle.textContent = collapsed ? 'Write a message ＋' : 'Minimize';
  composeToggle.setAttribute('aria-expanded', String(!collapsed));
  if (follow) feed.scrollTop = feed.scrollHeight;
};
composeToggle.onclick = () => fold(!$('composer').classList.contains('folded'));
document.querySelector('.composer-heading').append(composeToggle);
fold(compact.matches);
compact.onchange = () => fold(compact.matches);
drawChannels();
updateFeedLabels();
await context().catch((err) => notice(err.message));
await load();
connect();
