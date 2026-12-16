// Quota Guardian exposes epoch milliseconds. A reset is not proof of recovery.
const labels = new Map([
  ['5h', '5h'],
  ['weekly', 'Tuần'],
  ['daily', 'Ngày'],
  ['weekly-opus', 'Tuần Opus'],
  ['weekly-sonnet', 'Tuần Sonnet'],
  ['3p-5h', '5h (3P)'],
  ['3p-weekly', 'Tuần (3P)'],
]);
const pad = (n) => String(n).padStart(2, '0');

export function remaining(ms) {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  const days = Math.floor(seconds / 86400);
  return (
    (days ? days + ' ngày ' : '') +
    [Math.floor(seconds / 3600) % 24, Math.floor(seconds / 60) % 60, seconds % 60].map(pad).join(':')
  );
}

export function quotaReset(pool, now) {
  if (pool.state === 'UNLIMITED') return { label: 'Không giới hạn' };
  let next = Infinity;
  let label;
  let passed = false;
  function consider(at, name) {
    if (!Number.isSafeInteger(at) || at <= 0 || at > 8640000000000000) return;
    if (at <= now) passed = true;
    else if (at < next) {
      next = at;
      label = name;
    }
  }
  for (const w of pool.windows ?? []) consider(w.resetAt, labels.get(w.windowId) ?? w.windowId);
  // Keep the specific window label when its timestamp also appears on the pool.
  consider(pool.resetAt, 'Pool');
  if (!Number.isFinite(next)) {
    return { label: passed || pool.state === 'AWAITING_VERIFICATION' ? 'Chờ xác minh' : 'Chưa rõ' };
  }
  const estimated =
    label === 'Pool' || pool.confidence === 'reactive' || pool.state === 'STALE' || pool.state === 'UNKNOWN';
  const date = new Date(next);
  const time = pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds());
  return {
    at: next,
    label: time + ' · ' + pad(date.getDate()) + '/' + pad(date.getMonth() + 1),
    detail: (estimated ? 'Dự kiến · ' : '') + label,
    countdown: 'Còn ' + remaining(next - now),
  };
}

export function updateQuotaResets(pools, now = Date.now(), locale = 'vi') {
  const byId = new Map(pools.map((p) => [p.poolId, p]));
  for (const cell of document.querySelectorAll('[data-qg-reset]')) {
    const pool = byId.get(cell.dataset.qgReset);
    if (!pool) continue;
    const reset = quotaReset(pool, now);
    if (locale === 'en') {
      reset.label =
        { 'Không giới hạn': 'Unlimited', 'Chờ xác minh': 'Awaiting verification', 'Chưa rõ': 'Unknown' }[
          reset.label
        ] ?? reset.label;
      reset.detail = reset.detail
        ?.replace('Dự kiến', 'Estimated')
        .replace('Tuần', 'Week')
        .replace('Ngày', 'Day');
      if (reset.countdown)
        reset.countdown =
          reset.countdown.slice(4).replace(/(\d+) ngày/, (_, d) => d + (d === '1' ? ' day' : ' days')) +
          ' left';
    }
    if (
      cell.dataset.at !== String(reset.at) ||
      cell.firstElementChild.textContent !== reset.label ||
      cell.children[1].textContent !== (reset.detail ?? '')
    ) {
      cell.dataset.at = String(reset.at);
      cell.firstElementChild.textContent = reset.label;
      cell.children[1].textContent = reset.detail ?? '';
      cell.title = reset.at
        ? new Date(reset.at).toString() +
          (locale === 'vi'
            ? ' · Mốc reset không xác nhận quota đã phục hồi.'
            : ' · Reset time does not confirm recovery.')
        : reset.label;
    }
    if (cell.lastElementChild.textContent !== (reset.countdown ?? ''))
      cell.lastElementChild.textContent = reset.countdown ?? '';
  }
}
