// Runs the real Overview with local fixtures only. No office process or provider requests.
import { chromium } from 'playwright';
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';

const now = Date.parse('2026-12-12T16:58:00+07:00');
const pools = [
  {
    poolId: 'codex',
    agentIds: ['codex-1', 'codex-2'],
    state: 'NORMAL',
    accountTier: 'pro',
    source: 'codex-app-server',
    windows: [
      { windowId: '5h', resetAt: now + 3725000, remainingPct: 78 },
      { windowId: 'weekly', resetAt: now + 300000000, remainingPct: 67 },
    ],
    minRemainingPct: 67,
    observedAt: now,
    checkSource: { kind: 'cli' },
  },
  {
    poolId: 'claude',
    agentIds: ['claude'],
    state: 'CONSERVE',
    source: 'claude-statusline',
    windows: [
      { windowId: '5h', resetAt: now + 8000000, remainingPct: 80 },
      { windowId: 'weekly', resetAt: now + 2000, remainingPct: 15 },
    ],
    minRemainingPct: 15,
    observedAt: now,
    providerFamily: 'claude',
    checkSource: { kind: 'cli' },
  },
  { poolId: 'neon', agentIds: ['neon-4'], state: 'STALE', resetAt: now + 96000000, source: 'agy-cli:usage' },
  {
    poolId: 'pending',
    agentIds: ['agent-5'],
    state: 'AWAITING_VERIFICATION',
    resetAt: now - 5,
    minRemainingPct: null,
  },
  { poolId: 'local', agentIds: ['local'], state: 'UNLIMITED' },
];
const browser = await chromium.launch({ channel: process.env.HUB_BROWSER_CHANNEL });
try {
  const page = await browser.newPage({
    locale: 'vi-VN',
    timezoneId: 'Asia/Ho_Chi_Minh',
    viewport: { width: 1440, height: 900 },
  });
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const requests: string[] = [];
  await page.clock.install({ time: now - 10000 });
  await page.clock.pauseAt(now);
  await page.routeWebSocket('**/*', () => {});
  await page.route('**/*', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({ path: 'public/index.html' });
    if (/^\/(js|css)\/[a-z0-9-]+\.(js|css)$/.test(path)) return route.fulfill({ path: 'public' + path });
    requests.push(path);
    if (path === '/api/state')
      return route.fulfill({
        json: { agents: [], tasks: [], projects: [], departments: [], tools: [], feed: [] },
      });
    if (path === '/api/quota-guardian')
      return route.fulfill({
        json: { pools, summary: { totalPools: pools.length, heldCount: 1, unknownOrStaleCount: 1 } },
      });
    return route.fulfill({ body: 'null', contentType: 'application/json' });
  });
  await page.goto('http://dashboard.invalid/');
  const cells = page.locator('.qg-reset');
  await cells.first().waitFor({ timeout: 5000 });
  assert.equal(await cells.count(), pools.length);
  assert.equal(await cells.first().locator('strong').textContent(), '18:00:05 · 12/12');
  assert.equal(await cells.nth(1).locator('span').textContent(), 'Tuần');
  assert.equal(await cells.nth(2).locator('small').textContent(), 'Còn 1 ngày 02:40:00');
  assert.equal(await cells.nth(3).textContent(), 'Chờ xác minh');
  assert.equal(await cells.last().textContent(), 'Không giới hạn');
  await mkdir('.verify/communication', { recursive: true });
  await page.locator('.qg-card:not(.orch-card)').screenshot({ path: '.verify/communication/quota.png' });
  await page.screenshot({ path: '.verify/communication/overview-vi.png' });
  const count = requests.length;
  await page.locator('.office-language').click();
  assert.equal(await page.locator('.page-head h2').first().innerText(), 'Overview');
  assert.equal(await cells.last().textContent(), 'Unlimited');
  await page.locator('.office-language').click();
  assert.equal(await page.locator('.page-head h2').first().innerText(), 'Tổng quan');
  assert.equal(await cells.last().textContent(), 'Không giới hạn');
  await page.clock.runFor(2000);
  assert.equal(await cells.first().locator('small').textContent(), 'Còn 01:02:03');
  assert.equal(await cells.nth(1).locator('span').textContent(), '5h');
  assert.equal(requests.length, count);
  assert.equal(await page.locator('.err-box').count(), 0);
  await page.setViewportSize({ width: 980, height: 768 });
  assert.ok(
    await page
      .locator('.qg-scroll')
      .evaluate((el) => el.clientWidth < el.scrollWidth && getComputedStyle(el).overflowX === 'auto'),
  );
  const scroll = page.locator('.qg-scroll');
  await scroll.evaluate((el) => {
    el.scrollLeft = 80;
  });
  await page.locator('#btn-refresh').click();
  await page.waitForFunction(() => document.querySelector('.qg-scroll')?.scrollLeft === 80);
  for (const [view, label] of [
    ['projects', 'Dự án'],
    ['agents', 'Các agent (0)'],
    ['tasks', 'Công việc và nhật ký'],
    ['settings', 'Cài đặt, nhà cung cấp và MCP'],
  ]) {
    await page.locator('[data-view="' + view + '"]').click();
    assert.equal(
      await page
        .locator('#view-' + view + ' h2')
        .first()
        .innerText(),
      label,
    );
  }
  await page.locator('.office-language').click();
  assert.equal(await page.locator('#view-settings h2').innerText(), 'Settings, Providers & MCP');
  await page.reload();
  await page.locator('.qg-reset').first().waitFor({ timeout: 5000 });
  assert.equal(await page.locator('html').getAttribute('lang'), 'en');
  assert.deepEqual(errors, []);
  console.log(
    'PASS Overview: local time, five pools, live countdown, rollover, narrow layout, no extra requests',
  );
} finally {
  await browser.close();
}
