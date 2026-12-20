import { labels } from './hub-words.js';
const key = 'petrichor.language';
const catalog = new Map();
for (const pair of labels) for (const text of pair) if (!catalog.has(text)) catalog.set(text, pair);
const saved = () => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
};
const valid = (value) => value === 'vi' || value === 'en';
const preference = saved();
export let language = valid(preference) ? preference : navigator.language.startsWith('vi') ? 'vi' : 'en';
export function t(text) {
  const pair = catalog.get(text);
  return pair ? pair[language === 'vi' ? 1 : 0] : text;
}
const countLabels = [
  ['Task Queue & History', 'Hàng đợi và lịch sử'],
  ['MCP Servers', 'Máy chủ MCP'],
  ['Configured Projects', 'Dự án đã cấu hình'],
  ['Agents', 'Các agent'],
  ['Tasks', 'Công việc'],
  ['Multi-Agent Review Task', 'Công việc duyệt liên agent'],
  ['Execution Logs', 'Nhật ký thực thi'],
  ['Ready to Run from Neon', 'Sẵn sàng nhận từ Neon'],
  ['Waiting for Neon', 'Đang chờ Neon'],
  ['Reviewed by Neon', 'Neon đã duyệt'],
  ['▶ Run All', '▶ Chạy tất cả'],
  ['📦 Handover Checkpoints', '📦 Mốc bàn giao'],
  ['Graphics', 'Đồ họa'],
];
function label(text) {
  const normalized = text.trim().replace(/\s+/g, ' ');
  const exact = t(normalized);
  if (exact !== normalized) return text.replace(text.trim(), () => exact);
  for (const [en, vi] of countLabels) {
    const from = language === 'vi' ? en : vi;
    if (normalized.startsWith(from + ' (') || normalized.startsWith(from + ': '))
      return text.replace(from, language === 'vi' ? vi : en);
  }
  return text;
}
// Only presentation strings are translated. Leave original messages, names, documents,
// user input, identifiers and API values intact. Never serialize or replace a form.
const exclude =
  'script,style,pre,code,[contenteditable],[translate=no],.task-row-title,.agent-name,.message-body>p,.recipient,.meta>span:not([data-delivery]):not([data-task-state]),.workflow h3,.workflow p,.artifact-heading,.safe-markdown,.text-preview,.log-line,#log,.task-title,#p-name,.mono,.speech-bubble';
const attrs = ['title', 'placeholder', 'aria-label'];
// Numbers and agent names are interpolated only inside known UI widgets.
function localizedText(p, text) {
  const vi = language === 'vi';
  const result = label(text);
  if (result !== text || !vi) return result;
  if (p.matches('#filter-status option'))
    return text.replace(
      /^Status: (.*)$/,
      (_, s) =>
        'Trạng thái: ' +
        (s === 'all'
          ? 'tất cả'
          : s.startsWith('needs-review')
            ? s.replace('needs-review', 'cần duyệt')
            : t(s)),
    );
  if (p.matches('.nav-pill')) return text.replace(/^(\d+) tasks$/, '$1 việc');
  if (p.matches('h3')) return text.replace('Configure Agent:', 'Cấu hình agent:');
  if (p.matches('.meta>a')) return text.replace(/^Task /, 'Việc ').replace(/^Workflow /, 'Quy trình ');
  if (p.matches('.agent-state'))
    return text
      .replace(/^(working|idle|offline|executing|queued)\b/, (value) => t(value))
      .replace('configured coordinator', 'điều phối viên đã cấu hình');
  if (p.matches('.wf-meta'))
    return text.replace(/^Responsible:/, 'Phụ trách:').replace('SHA unspecified', 'chưa có SHA');
  if (p.matches('.review-count'))
    return text
      .replace('review responses · current revision', 'phản hồi · bản hiện tại')
      .replace('CHANGES_REQUESTED', 'CẦN SỬA')
      .replace('APPROVED', 'ĐÃ DUYỆT');
  if (p.matches('.kpi-sub,.kpi-val'))
    return text
      .replace(/^Est. cost:/, 'Chi phí ước tính:')
      .replace(
        /(\d+ )([a-z]+)/g,
        (_, n, word) => n + (word === 'error' ? 'lỗi' : word === 'review' ? 'cần duyệt' : t(word)),
      );
  if (p.closest('.qg-card'))
    return text
      .replace(
        /(\d+) pools · (\d+) held · (\d+) unknown\/stale/,
        '$1 nhóm · $2 tạm dừng · $3 chưa rõ hoặc dữ liệu cũ',
      )
      .replace(/· delivered (\d+) · ignored (\d+)\s+· held wakes/, '· đã chuyển $1 · bỏ qua $2 · đang giữ')
      .replace(/\/ total (\d+)/, '/ tổng $1')
      .replace('Last wake:', 'Lần gọi gần nhất:')
      .replace('· last tick', '· lần kiểm tra cuối');
  return text;
}
// Retain exact source labels across toggles, even where two labels share one translation.
const originals = new WeakMap();
function translateText(node) {
  const p = node.parentElement;
  if (!p || !node.data.trim() || p.tagName === 'TEXTAREA' || p.closest(exclude)) return;
  if (p.tagName === 'OPTION') {
    if (
      p.closest(
        'select[name=agentId],select[name=projectId],select[name=reviewerAgentId],select[name=dependsOn],#filter-project',
      ) &&
      p.value &&
      p.value !== 'all'
    )
      return;
    if (!p.hasAttribute('value')) p.value = p.text;
    if (
      ![
        'mobile-channel',
        'message-type',
        'action',
        'sender',
        'recipient',
        'project',
        'mobile-project',
        'compose-project',
      ].includes(p.parentElement?.id) &&
      p.value &&
      !p.closest('.main,#modal')
    )
      return;
    if (
      p.value &&
      ['sender', 'recipient', 'project', 'mobile-project', 'compose-project'].includes(p.parentElement?.id)
    )
      return;
  }
  const previous = originals.get(node);
  const source = previous?.rendered === node.data ? previous.source : node.data;
  const next = localizedText(p, source);
  if (next !== node.data) {
    originals.set(node, { source, rendered: next });
    node.data = next;
  }
}
function translateAttrs(element) {
  for (const name of attrs)
    if (element.hasAttribute(name)) {
      const value = element.getAttribute(name);
      const next = label(value);
      if (next !== value) element.setAttribute(name, next);
    }
}
export function localize(root) {
  if (root.nodeType === Node.TEXT_NODE) {
    translateText(root);
    return;
  }
  if (root.nodeType !== Node.ELEMENT_NODE || root.closest(exclude)) return;
  translateAttrs(root);
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, (node) =>
    node.nodeType === 1 && node.matches(exclude) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  );
  while (walk.nextNode()) {
    const node = walk.currentNode;
    if (node.nodeType === 3) translateText(node);
    else translateAttrs(node);
  }
}
const button = document.querySelector('.office-language');
const observer = new MutationObserver((records) => {
  for (const r of records) {
    if (r.type === 'attributes') translateAttrs(r.target);
    else if (r.type === 'characterData') translateText(r.target);
    else for (const node of r.addedNodes) if (node.isConnected) localize(node);
  }
});
function apply(next) {
  language = next;
  const vi = next === 'vi';
  document.documentElement.lang = next;
  observer.disconnect();
  if (button) {
    button.title = button.ariaLabel = vi ? 'Switch to English' : 'Chuyển sang tiếng Việt';
    const active = document.createElement('span');
    active.textContent = vi ? 'VI' : 'EN';
    button.replaceChildren(...(vi ? [active, ' / EN'] : ['VI / ', active]));
  }
  localize(document.documentElement);
  document.dispatchEvent(new Event('office-language'));
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributeFilter: attrs,
  });
}
button?.addEventListener('click', () => {
  const next = language === 'vi' ? 'en' : 'vi';
  try {
    localStorage.setItem(key, next);
  } catch {
    /* private browser session */
  }
  apply(next);
});
window.addEventListener('storage', (e) => {
  if (e.key === key && valid(e.newValue) && e.newValue !== language) apply(e.newValue);
});
apply(language);
