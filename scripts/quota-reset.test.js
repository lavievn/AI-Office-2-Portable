import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quotaReset, remaining } from '../public/js/quota-reset.js';

const now = Date.UTC(2026, 11, 12, 16, 58);
const windows = [
  { windowId: 'weekly', resetAt: now + 86400000 },
  { windowId: '5h', resetAt: now + 1000 },
];

test('shows the next window even when the hard hold lasts longer', () => {
  const pool = { state: 'HARD_LIMIT', resetAt: windows[0].resetAt, windows };
  const first = quotaReset(pool, now);
  assert.equal(first.detail, '5h');
  assert.equal(first.countdown, 'Còn 00:00:01');
  assert.equal(quotaReset(pool, now + 1000).detail, 'Tuần');
  assert.equal(quotaReset(pool, now + 86400000).label, 'Chờ xác minh');
  assert.equal(pool.state, 'HARD_LIMIT');
});

test('handles missing, expired and unlimited quotas without inventing dates', () => {
  for (const resetAt of [undefined, null, NaN, Infinity, 0, -1, 1e18, '2030-01-01']) {
    assert.equal(quotaReset({ resetAt }, now).label, 'Chưa rõ');
  }
  assert.equal(quotaReset({ state: 'UNLIMITED', windows }, now).label, 'Không giới hạn');
  assert.equal(quotaReset({ state: 'AWAITING_VERIFICATION' }, now).label, 'Chờ xác minh');
  assert.equal(quotaReset({ proactiveHoldUntil: now + 300 }, now).label, 'Chưa rõ');
});

test('pool fallback, reactive and stale times are labelled as estimates', () => {
  assert.equal(quotaReset({ resetAt: now + 500, windows }, now).detail, 'Dự kiến · Pool');
  assert.equal(quotaReset({ resetAt: now + 1000, windows }, now).detail, '5h');
  assert.equal(quotaReset({ confidence: 'reactive', windows }, now).detail, 'Dự kiến · 5h');
  assert.equal(quotaReset({ state: 'STALE', windows }, now).detail, 'Dự kiến · 5h');
});

test('countdown rounds up until the boundary and does not wrap at midnight', () => {
  assert.equal(remaining(-1), '00:00:00');
  assert.equal(remaining(1), '00:00:01');
  assert.equal(remaining(90061000), '1 ngày 01:01:01');
});
