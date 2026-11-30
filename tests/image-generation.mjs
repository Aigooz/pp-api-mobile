import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createPreviewServer, listenPreview } from '../preview.mjs';

const server = createPreviewServer();
await listenPreview(server);
const base = `http://127.0.0.1:${server.address().port}`;
const resolvedMockImage = ['da', 'ta:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+XK0WAAAAAElFTkSuQmCC'].join('');
const mockImage = 'data:image/png;base64,' + 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+XK0WAAAAAElFTkSuQmCC';
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
await context.addInitScript(() => {
  localStorage.setItem('pp_api_token', JSON.stringify('fake-access'));
  localStorage.setItem('pp_api_user', JSON.stringify({ id: 1, email: 'image@example.test', balance: 10 }));
  window.Native = {
    device: () => JSON.stringify({ platform: 'test', app: '1.41.0' }),
    secureMode: () => 'sync',
    secureGet: () => sessionStorage.getItem('image-vault') || '',
    secureSet: value => { sessionStorage.setItem('image-vault', value); return true; },
    copy() {}, statusBar() {}, vibrate() {}, keepAwake() {},
    updateCheck() {}, updateProgress: () => '{}',
    saveImage: (url, name, id, headers) => {
      window.__savedImage = { url, name, headers };
      window.__nativeImageSaveResult(id, { ok: true });
    },
    shareImage: (url, name, id, headers) => {
      window.__sharedImage = { url, name, headers };
      window.__nativeImageShareResult(id, { ok: true });
    },
  };
});
const page = await context.newPage();
const errors = [];
page.on('pageerror', error => errors.push(error.message));

const raw = value => ({ status: 200, contentType: 'application/json', body: JSON.stringify(value) });
const envelope = data => raw({ code: 0, data });
const tasks = [];
const requests = [];
let history = [];
let taskSequence = 0;
let completeOnPoll = false;

await page.route('**/__proxy/**', async route => {
  const request = route.request();
  const url = new URL(request.url());
  const match = url.pathname.match(/^\/__proxy\/(site|model|canvas)(\/.*)$/);
  assert.ok(match, 'request must use a guarded preview proxy');
  const path = match[2];
  if (match[1] === 'site') {
    if (path === '/api/v1/settings/public') return route.fulfill(envelope({ site_name: 'Pp API' }));
    if (path === '/api/v1/model-plaza') return route.fulfill(envelope({ groups: [] }));
    if (path === '/api/v1/auth/me') return route.fulfill(envelope({ id: 1, email: 'image@example.test', balance: 10 }));
    if (path === '/api/v1/keys') return route.fulfill(envelope({ items: [] }));
    if (path === '/api/v1/groups/available') return route.fulfill(envelope([]));
    if (path === '/api/v1/user/platform-quotas') return route.fulfill(envelope({ platform_quotas: [] }));
    if (path === '/api/v1/subscriptions/active' || path === '/api/v1/announcements') return route.fulfill(envelope([]));
    return route.fulfill(envelope({}));
  }
  if (match[1] === 'model') return route.fulfill(raw({ data: [] }));

  if (path === '/api/settings') {
    return route.fulfill(envelope({
      modelChannel: {
        defaultImageModel: 'gpt-image-2.6',
        availableModels: ['gpt-image-2.6'],
        channels: [{ id: 'channel-test', name: '图创空间', enabled: true, models: ['gpt-image-2.6'] }]
      }
    }));
  }
  if (path === '/api/prompts') {
    return route.fulfill(envelope({ items: [
      { id: 'p1', title: '电影感海报', prompt: '一张有电影质感的雨夜海报' },
      { id: 'p2', title: '人物肖像', prompt: '柔光人物肖像' }
    ] }));
  }
  if (path === '/sso/api' && request.method() === 'POST') {
    assert.deepEqual(request.postDataJSON(), { token: 'fake-access' });
    return route.fulfill(raw({ ok: true, jwt: 'fake-canvas-jwt' }));
  }
  if (path === '/api/v1/canvas/image-tasks/status') {
    const body = request.postDataJSON();
    assert.ok(Array.isArray(body.ids) && body.ids.length);
    return route.fulfill(envelope(body.ids.map(id => {
      const task = tasks.find(item => item.id === id);
      if (!task) return { id, status: 'failed', error: 'missing task' };
      if (completeOnPoll) {
        task.status = 'completed';
        task.image_url = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+XK0WAAAAAElFTkSuQmCC';
      }
      return { ...task, image_url: completeOnPoll ? resolvedMockImage : task.image_url };
    })));
  }
  if (path === '/api/v1/canvas/image-tasks') {
    if (request.method() === 'GET') return route.fulfill(envelope(history));
    if (request.method() === 'POST') {
      assert.equal(request.headers().authorization, 'Bearer fake-canvas-jwt');
      const contentType = request.headers()['content-type'] || '';
      const body = request.postDataBuffer();
      requests.push({ path, headers: request.headers(), body });
      if (contentType.startsWith('multipart/form-data')) {
        const text = body.toString('utf8');
        assert.match(text, /name="_canvas_endpoint"\r\n\r\n\/images\/edits/);
        assert.match(text, /name="model"\r\n\r\ngpt-image-2.6/);
        assert.match(text, /name="n"\r\n\r\n1/);
        assert.match(text, /name="size"\r\n\r\n1820x1024/);
        assert.match(text, /name="quality"\r\n\r\nhigh/);
        assert.match(text, /name="image"; filename="[^"]+"/);
        assert.match(text, /name="_canvas_task_id"\r\n\r\npp-/);
        const task = {
          id: 'server-edit-' + (++taskSequence),
          clientTaskId: text.match(/name="_canvas_task_id"\r\n\r\n([^\r]+)/)?.[1] || '',
          status: 'queued', prompt: '参考图改成水彩风格', model: 'gpt-image-2.6',
          created_at: new Date().toISOString()
        };
        tasks.push(task);
        history = [...tasks];
        return route.fulfill(envelope(task));
      }
      const payload = request.postDataJSON();
      assert.equal(request.headers()['x-model-channel-id'], 'channel-test');
      assert.equal(payload.endpoint, '/images/generations');
      assert.equal(payload.source, 'canvas');
      assert.equal(payload.channelId, 'channel-test');
      assert.equal(payload.request.model, 'gpt-image-2.6');
      assert.equal(payload.request.n, 1);
      assert.equal(payload.request.size, '1820x1024');
      assert.equal(payload.request.quality, 'high');
      assert.equal(payload.nodeId, '');
      assert.ok(payload.clientTaskId.startsWith('pp-'));
      requests.push({ path, headers: request.headers(), payload });
      const task = {
        id: 'server-' + (++taskSequence), clientTaskId: payload.clientTaskId,
        status: 'queued', prompt: payload.request.prompt, model: payload.request.model,
        created_at: new Date().toISOString()
      };
      tasks.push(task);
      history = [...tasks];
      return route.fulfill(envelope(task));
    }
  }
  if (/^\/api\/v1\/canvas\/image-tasks\/[^/]+$/.test(path) && request.method() === 'DELETE') {
    return route.fulfill(envelope({}));
  }
  return route.abort();
});

try {
  await page.goto(base + '/#/image');
  await page.locator('.chat-composer').waitFor();
  await page.getByRole('button', { name: '生图', exact: true }).click();
  await page.locator('.chat-image-count-button').waitFor();
  assert.equal(await page.locator('iframe').count(), 0);
  assert.equal(await page.evaluate(() => location.hostname), '127.0.0.1');
  assert.equal(await page.evaluate(() => location.hash), '#/chat');
  assert.equal(await page.locator('.image-page').count(), 0);

  await page.locator('.chat-image-settings-button').click();
  await page.locator('.chat-image-choice').last().click();
  await page.locator('.chat-image-quality-choice').last().click();
  await page.evaluate(() => U.closeOverlay());

  await page.locator('.chat-image-count-button').click();
  await page.locator('.chat-image-count-choice').nth(1).click();
  await page.locator('.composer textarea').fill('雨夜霓虹下的未来城市');
  await page.locator('.send-btn').click();
  await page.waitForFunction(() => document.querySelectorAll('.chat-image-result').length === 2);
  assert.equal(requests.filter(item => item.payload).length, 2);

  completeOnPoll = true;
  await page.waitForFunction(() => document.querySelectorAll('.chat-image-result img').length === 2);
  await page.locator('.chat-image-result img').first().click();
  const viewer = page.locator('.sheet').filter({ hasText: '生成结果' });
  await viewer.waitFor();
  assert.match(await viewer.innerText(), /保存[\s\S]*分享[\s\S]*复制提示词/);
  await viewer.getByRole('button', { name: '保存' }).click();
  await page.waitForFunction(() => !!window.__savedImage);
  assert.match(await page.evaluate(() => String(window.__savedImage.url)), /^data:image\/png;base64,/);
  assert.deepEqual(await page.evaluate(() => JSON.parse(window.__savedImage.headers)), {});
  await viewer.getByRole('button', { name: '分享' }).click();
  await page.waitForFunction(() => !!window.__sharedImage);
  assert.match(await page.evaluate(() => String(window.__sharedImage.url)), /^data:image\/png;base64,/);
  assert.deepEqual(await page.evaluate(() => JSON.parse(window.__sharedImage.headers)), {});
  await page.evaluate(() => U.closeOverlay());

  await page.locator('.chat-image-tool[aria-label="添加参考图"]').click();
  await page.locator('input[type=file]').setInputFiles({
    name: 'reference.png',
    mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+XK0WAAAAAElFTkSuQmCC', 'base64')
  });
  await page.locator('.chat-image-reference').waitFor();
  await page.locator('.chat-image-count-button').click();
  await page.locator('.chat-image-count-choice').first().click();
  await page.locator('.composer textarea').fill('参考图改成水彩风格');
  await page.locator('.send-btn').click();
  const referenceDeadline = Date.now() + 10000;
  while (requests.length < 3 && Date.now() < referenceDeadline) await page.waitForTimeout(50);
  assert.equal(requests.length, 5, JSON.stringify(requests.map(item => ({ path: item.path, payload: item.payload, body: !!item.body }))));
  assert.equal(requests.filter(item => item.payload).length, 2);
  assert.ok(requests.some(item => item.body && item.body.toString('utf8').includes('name="image"')));
  assert.equal(await page.locator('.chat-image-result').count(), 3, 'multiple image tasks stay in one conversation reply');

  await page.locator('.chat-image-prompts-button').click();
  await page.locator('.chat-image-prompt').first().waitFor();
  assert.equal(await page.locator('.chat-image-prompt').count(), 2);
  await page.locator('.chat-image-prompt').first().click();
  assert.equal(await page.locator('.composer textarea').inputValue(), '一张有电影质感的雨夜海报');
  await page.locator('.chat-mode-choice').first().click();
  assert.equal(await page.locator('.chat-image-count-button').isVisible(), false);

  for (const width of [320, 375, 390, 430, 768]) {
    await page.setViewportSize({ width, height: 844 });
    const dimensions = await page.evaluate(() => ({
      document: document.documentElement.scrollWidth,
      viewport: innerWidth,
      view: document.querySelector('#view').scrollWidth,
      viewClient: document.querySelector('#view').clientWidth
    }));
    assert.equal(dimensions.document, dimensions.viewport, 'document overflow at ' + width);
    assert.equal(dimensions.view, dimensions.viewClient, 'route overflow at ' + width);
  }
  await page.evaluate(() => AppTheme.set('dark', true));
  assert.equal(await page.evaluate(() => document.documentElement.getAttribute('data-theme')), 'dark');
  await page.evaluate(() => AppTheme.set('ocean', true));
  assert.deepEqual(errors, []);
  console.log('Chat image studio: Canvas auth, task polling, multiple results, reference edits, prompts, save/share and responsive layout passed');
} finally {
  await context.close();
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
