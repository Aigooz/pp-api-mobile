import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createPreviewServer, listenPreview } from '../preview.mjs';

const server = createPreviewServer();
await listenPreview(server);
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
await context.addInitScript(() => {
  localStorage.setItem('pp_api_token', JSON.stringify('fake-access'));
  localStorage.setItem('pp_api_user', JSON.stringify({ id: 1, email: 'test@example.test' }));
});
const page = await context.newPage();
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const ok = data => ({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 0, data }) });
const calls = { settings: 0, plaza: 0, dashboard: 0, trend: 0, keys: 0, models: 0, status: 0 };
const trendQueries = [];

await page.route('**/__proxy/**', async route => {
  const url = new URL(route.request().url());
  const path = url.pathname.replace(/^\/__proxy\/(site|model)/, '');
  if (path === '/api/v1/settings/public') { calls.settings++; return route.fulfill(ok({ site_name: 'Pp API' })); }
  if (path === '/api/v1/model-plaza') {
    calls.plaza++;
    return route.fulfill(ok({ groups: [{ id: 1, name: '测试分组', platform: 'openai',
      models: Array.from({ length: 20 }, (_, index) => ({ name: '预加载模型' + index, mode: 'token' })) }] }));
  }
  if (path === '/api/v1/auth/me') return route.fulfill(ok({ id: 1, email: 'test@example.test', balance: 3 }));
  if (path === '/api/v1/usage/dashboard/stats') { calls.dashboard++; return route.fulfill(ok({ total_api_keys: 1, active_api_keys: 1, today_requests: 1 })); }
  if (path === '/api/v1/usage/dashboard/trend') {
    calls.trend++;
    trendQueries.push(url.search);
    return route.fulfill(ok({ trend: [] }));
  }
  if (path === '/api/v1/usage/dashboard/models') return route.fulfill(ok({ models: [] }));
  if (path === '/api/v1/usage') return route.fulfill(ok({ items: [], total: 0 }));
  if (path === '/api/v1/user/platform-quotas') return route.fulfill(ok({ platform_quotas: [] }));
  if (path === '/api/v1/keys') { calls.keys++; return route.fulfill(ok({ items: [{ id: 1, name: '测试令牌', key: 'fake-key', status: 'active' }] })); }
  if (path === '/v1/models') { calls.models++; return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: [{ id: '预加载模型0' }] }) }); }
  if (path === '/api/public/channel-status') {
    calls.status++;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ updatedAt: new Date().toISOString(),
      items: [{ model: '预加载模型0', group: '测试分组', status: 'operational', availability: 99 }] }) });
  }
  return route.fulfill(ok([]));
});

try {
  await page.goto(base + '/#/home');
  await page.getByText('用量分析').waitFor();
  for (let i = 0; i < 40 && !calls.models; i++) await page.waitForTimeout(100);
  assert.ok(calls.models > 0, 'eager pages should finish their initial requests');
  assert.ok(calls.status >= 1, 'channel status should be at least prefetched');
  const initialCalls = { ...calls };
  const initialDashboard = await page.evaluate(() => {
    window.__cachedDashboard = document.querySelector('.dashboard');
    return { node: !!window.__cachedDashboard, top: document.querySelector('main').scrollTop };
  });
  assert.equal(initialDashboard.node, true);

  await page.getByRole('button', { name: '模型', exact: true }).click();
  await page.getByText('预加载模型0', { exact: true }).waitFor();
  assert.equal(calls.plaza, initialCalls.plaza, 'eager plaza should be ready before navigation');
  const plazaCalls = calls.plaza;
  const plazaScroll = await page.evaluate(() => {
    document.querySelector('main').scrollTop = 180;
    return document.querySelector('main').scrollTop;
  });
  assert.ok(plazaScroll > 0);

  await page.getByRole('button', { name: '首页', exact: true }).click();
  await page.getByText('用量分析').waitFor();
  assert.equal(await page.evaluate(() => document.querySelector('.dashboard') === window.__cachedDashboard), true);
  assert.equal(await page.evaluate(() => document.querySelector('main').scrollTop), initialDashboard.top);
  assert.ok(calls.plaza >= plazaCalls, 'cache navigation must not clear the model catalog');

  await page.getByRole('button', { name: '模型', exact: true }).click();
  await page.getByText('预加载模型0', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.querySelector('main').scrollTop), plazaScroll);
  await page.getByRole('button', { name: '渠道状态', exact: true }).click();
  await page.getByText('监控模型').waitFor();
  assert.equal(await page.getByText('正在加载渠道状态…').count(), 0);
  await page.getByRole('searchbox', { name: '搜索渠道' }).fill('预加载模型');
  await page.evaluate(() => { window.__cachedChannel = document.querySelector('.channel-page'); });
  await page.getByRole('button', { name: '模型广场', exact: true }).click();
  await page.getByRole('button', { name: '渠道状态', exact: true }).click();
  await page.getByRole('searchbox', { name: '搜索渠道' }).waitFor();
  assert.equal(await page.evaluate(() => document.querySelector('.channel-page') === window.__cachedChannel), true);
  assert.equal(await page.getByRole('searchbox', { name: '搜索渠道' }).inputValue(), '预加载模型');
  assert.ok(calls.status >= initialCalls.status, 'channel cache must keep the loaded status view');

  await page.locator('.tabbar .tab[data-tab="chat"]').click();
  await page.locator('.composer textarea').fill('保留的对话草稿');
  await page.getByRole('button', { name: '首页', exact: true }).click();
  await page.locator('.tabbar .tab[data-tab="chat"]').click();
  assert.equal(await page.locator('.composer textarea').inputValue(), '保留的对话草稿');
  const toolbarIcons = await page.locator('.chat-toolbar .tool-btn').evaluateAll(items => items.map(item => {
    const box = item.getBoundingClientRect();
    const icon = item.querySelector('svg').getBoundingClientRect();
    return {
      width: box.width,
      height: box.height,
      iconWidth: icon.width,
      iconHeight: icon.height,
      offsetX: Math.abs((icon.left + icon.right) / 2 - (box.left + box.right) / 2),
      offsetY: Math.abs((icon.top + icon.bottom) / 2 - (box.top + box.bottom) / 2)
    };
  }));
  assert.equal(toolbarIcons.length, 2);
  assert.ok(toolbarIcons.every(item => item.width >= 39.5 && item.height >= 39.5 &&
    item.iconWidth >= 17.5 && item.iconHeight >= 17.5 && item.offsetX < .5 && item.offsetY < .5), JSON.stringify(toolbarIcons));
  await page.getByRole('button', { name: '首页', exact: true }).click();
  await page.getByRole('navigation').getByRole('button', { name: '令牌', exact: true }).click();
  await page.getByText('测试令牌', { exact: false }).waitFor();
  await page.getByRole('button', { name: '首页', exact: true }).click();
  await page.getByText('用量分析').waitFor();
  assert.equal(calls.keys, initialCalls.keys + 1, 'first entry should load keys once');
  assert.equal(calls.models, initialCalls.models, 'cached navigation must not refetch models');

  const initialTrend = calls.trend;
  const appliedTrendQuery = trendQueries.at(-1);
  await page.getByRole('button', { name: '更多时间设置' }).click();
  await page.getByLabel('开始时间', { exact: true }).fill('10:15');
  await page.evaluate(() => {
    const now = Date.now;
    Date.now = () => now() + 61000;
    document.querySelector('.dashboard').dispatchEvent(new CustomEvent('pp:page-activate'));
    Date.now = now;
  });
  for (let i = 0; i < 20 && calls.trend === initialTrend; i++) await page.waitForTimeout(50);
  assert.equal(calls.trend, initialTrend + 1);
  assert.equal(trendQueries.at(-1), appliedTrendQuery, 'background refresh must use the applied range');
  assert.equal(await page.getByLabel('开始时间', { exact: true }).inputValue(), '10:15');

  const actionLabels = await page.locator('.appbar-actions .icon-btn').evaluateAll(items =>
    items.filter(item => getComputedStyle(item).display !== 'none').map(item => item.getAttribute('aria-label')));
  assert.deepEqual(actionLabels.map(label => label.indexOf('切换到') === 0 ? '切换明暗' : label),
    ['刷新当前页面', '平台公告', '切换明暗']);
  assert.equal(await page.locator('.appbar-account').count(), 0);
  const buttons = await page.locator('.appbar-actions .icon-btn').evaluateAll(items => items.filter(item => getComputedStyle(item).display !== 'none').map(item => {
    const rect = item.getBoundingClientRect();
    const icon = item.querySelector('svg').getBoundingClientRect();
    return { width: rect.width, height: rect.height, iconWidth: icon.width, iconHeight: icon.height,
      offsetX: Math.abs((icon.left + icon.right) / 2 - (rect.left + rect.right) / 2),
      offsetY: Math.abs((icon.top + icon.bottom) / 2 - (rect.top + rect.bottom) / 2) };
  }));
  assert.equal(buttons.length, 3);
  assert.ok(buttons.every(item => item.width >= 44 && item.height >= 44 && item.iconWidth >= 22 && item.iconHeight >= 22 &&
    item.offsetX < .5 && item.offsetY < .5), JSON.stringify(buttons));
  await page.evaluate(() => {
    window.__refreshEvents = 0;
    const original = window.__ppLiveRefresh;
    window.__ppLiveRefresh = reason => {
      if (reason === 'manual') window.__refreshEvents++;
      return original(reason);
    };
  });
  await page.getByRole('button', { name: '刷新当前页面' }).click();
  await page.waitForFunction(() => window.__refreshEvents === 1);

  const routeBeforeBack = await page.evaluate(() => location.hash);
  await page.evaluate(() => {
    U.sheet({ title: '背景弹层' });
    App.go('#/announcements/7');
  });
  assert.equal(await page.evaluate(() => window.__ppBack()), true);
  await page.waitForFunction(() => location.hash === '#/announcements/7');
  await page.waitForFunction(() => document.querySelector('#view').textContent.includes('公告不存在'));

  await page.evaluate(() => {
    U.sheet({ title: '下层详情', body: '第一层' });
    U.sheet({ title: '上层详情', body: '第二层' });
  });
  assert.equal(await page.locator('.sheet').count(), 2);
  assert.equal(await page.evaluate(() => window.__ppBack()), true);
  assert.equal(await page.locator('.sheet').count(), 1);
  assert.match(await page.locator('.sheet').innerText(), /下层详情/);
  assert.equal(await page.evaluate(() => window.__ppBack()), true);
  assert.equal(await page.locator('.sheet').count(), 0);
  await page.waitForFunction(() => location.hash === '#/announcements/7');
  assert.equal(await page.evaluate(() => location.hash), '#/announcements/7');
  await page.evaluate(() => {
    U.sheet({ title: '层级一', body: '外层' });
    U.sheet({ title: '层级二', body: '中层' });
    U.sheet({ title: '层级三', body: '内层' });
  });
  assert.equal(await page.locator('.sheet').count(), 3);
  assert.equal(await page.evaluate(() => window.__ppBack()), true);
  assert.equal(await page.evaluate(() => window.__ppBack()), true);
  assert.equal(await page.locator('.sheet').count(), 1);
  assert.match(await page.locator('.sheet').innerText(), /层级一/);
  assert.equal(await page.evaluate(() => window.__ppBack()), true);
  assert.equal(await page.locator('.sheet').count(), 0);
  const hashBeforeLastBack = await page.evaluate(() => location.hash);
  assert.equal(await page.evaluate(() => window.__ppBack()), true);
  await page.waitForFunction(expected => location.hash === expected, routeBeforeBack);
  assert.equal(await page.evaluate(() => location.hash), routeBeforeBack);
  assert.deepEqual(errors, []);
  console.log('Navigation cache: preload, DOM reuse, scroll, drafts, layered back, header order and icon alignment passed');
} finally {
  await context.close();
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
