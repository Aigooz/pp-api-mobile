import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from 'playwright';
import { createPreviewServer, listenPreview } from '../preview.mjs';

const appVersion = JSON.parse(await readFile(new URL('../version.json', import.meta.url), 'utf8')).version;
const server = createPreviewServer();
await listenPreview(server);
const base = `http://127.0.0.1:${server.address().port}`;
const resolvedMockImage = ['da', 'ta:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+XK0WAAAAAElFTkSuQmCC'].join('');
const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
await context.addInitScript(version => {
  localStorage.setItem('pp_api_token', JSON.stringify('fake-access'));
  localStorage.setItem('pp_api_user', JSON.stringify({ id: 1, email: 'image@example.test', balance: 10 }));
  localStorage.setItem('pp_test_enable_image_workbench', '1');
  localStorage.setItem('pp_api_chat_store_v2:' + encodeURIComponent('email:image@example.test'), JSON.stringify({
    activeId: 'saved-chat', sessions: [{ id: 'saved-chat', title: '保存的文本对话', model: 'text-model', keyId: 1, draft: '对话草稿保持独立',
      messages: [{ role: 'user', content: '之前的问题' }, { role: 'assistant', content: '<svg viewBox="0 0 24 24"><path d="M0 0"/></svg>' }] }]
  }));
  window.Native = {
    device: () => JSON.stringify({ platform: 'test', app: version }),
    secureMode: () => 'sync',
    secureGet: () => sessionStorage.getItem('image-vault') || '',
    secureSet: value => { sessionStorage.setItem('image-vault', value); return true; },
    copy() {}, statusBar() {}, vibrate() {}, keepAwake() {}, updateCheck() {}, updateProgress: () => '{}',
    saveImage: (url, name, id, headers) => {
      window.__savedImage = { url, name, headers };
      window.__nativeImageSaveResult(id, { ok: true });
    },
    shareImage: (url, name, id, headers) => {
      window.__sharedImage = { url, name, headers };
      window.__nativeImageShareResult(id, { ok: true });
    }
  };
}, appVersion);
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
let failCreate = false;
const deletedTaskIds = [];
let userConfigRequests = 0;
let userConfigVariant = 'local';
const expectedAccountChannel = () => userConfigVariant === 'legacy' ? 'local-default' : 'user-channel-test';
const expectedAccountModel = () => userConfigVariant === 'legacy' ? 'legacy-image-model' : 'gpt-image-2.6';

await page.route('**/__proxy/**', async route => {
  const request = route.request();
  const url = new URL(request.url());
  const match = url.pathname.match(/^\/__proxy\/(site|model|canvas)(\/.*)$/);
  assert.ok(match, 'request must use a guarded preview proxy');
  const path = match[2];
  if (match[1] === 'site') {
    if (path === '/api/v1/settings/public') return route.fulfill(envelope({ site_name: 'Pp API' }));
    if (path === '/api/v1/model-plaza') return route.fulfill(envelope({ groups: [
      { id: 8, name: '文本模型组', models: [
        { name: 'text-model', pricing: { billing_mode: 'token' } }
      ] },
      { id: 27, name: '图创空间', description: 'GPT-Image 文生图 / 图生图', models: [
        { name: 'gpt-image-2.6', pricing: { billing_mode: 'token' } }
      ] }
    ] }));
    if (path === '/api/v1/auth/me') return route.fulfill(envelope({ id: 1, email: 'image@example.test', balance: 10 }));
    if (path === '/api/v1/keys') return route.fulfill(envelope({ items: [{ id: 1, name: 'Image test key', key: 'sk-image-test', status: 'active' }] }));
    if (path === '/api/v1/groups/available') return route.fulfill(envelope([]));
    if (path === '/api/v1/user/platform-quotas') return route.fulfill(envelope({ platform_quotas: [] }));
    if (path === '/api/v1/subscriptions/active' || path === '/api/v1/announcements') return route.fulfill(envelope([]));
    return route.fulfill(envelope({}));
  }
  if (match[1] === 'model') {
    if (path === '/v1/models') return route.fulfill(raw({ data: [
      { id: 'text-model', mode: 'token' }, { id: 'gpt-image-2.6' }, { id: 'studio-alias', mode: 'image' }
    ] }));
    return route.fulfill(raw({ data: [] }));
  }

  if (path === '/api/settings') {
    return route.fulfill(envelope({
      modelChannel: {
        defaultImageModel: 'gpt-image-2.6',
        availableModels: ['gpt-image-2.6'],
        allowUserRemoteChannel: true,
        allowCustomChannel: false,
        channels: [
          { id: 'channel-text', name: '文本渠道', enabled: true, models: ['text-model'] },
          { id: 'channel-test', name: '图创空间', enabled: true, models: ['gpt-image-2.6'] }
        ]
      }
    }));
  }
  if (path === '/api/auth/me') {
    assert.equal(request.headers().authorization, 'Bearer fake-canvas-jwt');
    return route.fulfill(envelope({ user: { id: 1, email: 'image@example.test', role: 'admin' } }));
  }
  if (path === '/api/v1/user-config') {
    userConfigRequests++;
    assert.equal(request.headers().authorization, 'Bearer fake-canvas-jwt');
    if (userConfigVariant === 'legacy') {
      return route.fulfill(envelope({
        modelConfig: {
          baseUrl: 'https://legacy.example.test/v1', apiKey: 'must-never-render',
          models: ['gpt-image-2.6', 'legacy-image-model'],
          modelCapabilities: { 'legacy-image-model': 'image' },
          imageModel: 'legacy-image-model', imageChannelId: 'local-default'
        }
      }));
    }
    return route.fulfill(envelope({
      modelConfig: {
        localChannels: [
          {
            id: 'workflow-channel-test', name: '图创空间', protocol: 'comfyui',
            baseUrl: 'https://workflow.example.test', apiKey: 'must-never-render',
            models: ['gpt-image-2.6']
          },
          {
            id: 'user-channel-test', name: '图创空间', protocol: 'openai',
            baseUrl: 'https://ipkey.vip/v1', apiKey: 'must-never-render',
            models: [], modelCapabilities: { 'gpt-image-2.6': 'image' }
          }
        ]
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
    assert.equal(request.headers()['x-user-model-channel-id'], expectedAccountChannel());
    assert.equal(request.headers()['x-model-channel-id'], undefined);
    return route.fulfill(envelope(body.ids.map(id => {
      const task = tasks.find(item => item.id === id);
      if (!task) return { id, status: 'failed', error: 'missing task' };
      if (completeOnPoll) {
        task.status = 'completed';
        task.image_url = resolvedMockImage;
      }
      return { ...task, image_url: completeOnPoll ? resolvedMockImage : task.image_url };
    })));
  }
  if (path === '/api/v1/canvas/image-tasks') {
    if (request.method() === 'GET') {
      assert.equal(request.headers()['x-user-model-channel-id'], expectedAccountChannel());
      assert.equal(request.headers()['x-model-channel-id'], undefined);
      return route.fulfill(envelope(history));
    }
    if (request.method() === 'POST') {
      if (failCreate) return route.fulfill(raw({ code: 502, message: 'forced create failure' }));
      assert.equal(request.headers().authorization, 'Bearer fake-canvas-jwt');
      const contentType = request.headers()['content-type'] || '';
      const body = request.postDataBuffer();
      requests.push({ path, headers: request.headers(), body });
      if (contentType.startsWith('multipart/form-data')) {
        const text = body.toString('utf8');
        assert.equal(request.headers()['x-user-model-channel-id'], expectedAccountChannel());
        assert.equal(request.headers()['x-model-channel-id'], undefined);
        assert.match(text, /name="_canvas_endpoint"\r\n\r\n\/images\/edits/);
        assert.match(text, /name="_canvas_channel_id"\r\n\r\nuser-channel-test/);
        assert.match(text, /name="model"\r\n\r\ngpt-image-2\.6/);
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
      assert.equal(request.headers()['x-user-model-channel-id'], expectedAccountChannel());
      assert.equal(request.headers()['x-model-channel-id'], undefined);
      assert.equal(payload.endpoint, '/images/generations');
      assert.equal(payload.source, 'canvas');
      assert.equal(payload.channelId, expectedAccountChannel());
      assert.equal(payload.request.model, expectedAccountModel());
      assert.equal(payload.request.n, 1);
      assert.equal(payload.request.size, '1820x1024');
      assert.equal(payload.request.quality, 'high');
      assert.equal(payload.nodeId, '');
      assert.ok(payload.clientTaskId.startsWith('pp-'));
      requests[requests.length - 1].payload = payload;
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
    assert.equal(request.headers().authorization, 'Bearer fake-canvas-jwt');
    assert.equal(request.headers()['x-user-model-channel-id'], expectedAccountChannel());
    assert.equal(request.headers()['x-model-channel-id'], undefined);
    deletedTaskIds.push(decodeURIComponent(path.split('/').pop()));
    return route.fulfill(envelope({}));
  }
  return route.abort();
});

try {
  await page.goto(base + '/#/image');
  await page.locator('.image-page').waitFor();
  await page.locator('.image-prompt').waitFor();
  assert.equal(await page.locator('.image-page .model-tabs button').count(), 4);
  await page.getByRole('button', { name: '生图', exact: true }).waitFor();
  assert.equal(await page.locator('.composer').count(), 0, 'image workbench must not mount the chat composer');
  assert.equal(await page.locator('.chat-toolbar').count(), 0);
  assert.equal(await page.locator('iframe').count(), 0);
  assert.equal(await page.evaluate(() => location.hash), '#/image');
  assert.equal(await page.locator('.image-quick-row').count(), 0, 'settings are not repeated in a shortcut row');
  assert.equal(await page.locator('.image-setting').count(), 2, 'workbench owns ratio/quality and count controls');
  assert.equal(await page.locator('.image-target-model').innerText(), 'gpt-image-2.6');
  assert.match(await page.locator('.image-target-meta').innerText(), /图创空间/);
  assert.equal(await page.locator('.image-target-state').innerText(), '已匹配');
  assert.ok(userConfigRequests > 0, 'workspace resolves channels from the authenticated account config');
  assert.equal(await page.locator('.image-target-meta').innerText().then(text => text.includes('channel-test')), false,
    'official remote channels stay hidden from the workbench');
  assert.deepEqual(await page.evaluate(() => Api.canvasChannelHeaders('account-channel', 'local')),
    { 'X-User-Model-Channel-ID': 'account-channel' });
  assert.deepEqual(await page.evaluate(() => Api.canvasChannelHeaders('system-channel', 'remote')),
    { 'X-Model-Channel-ID': 'system-channel' });
  assert.deepEqual(await page.evaluate(() => Api.canvasChannelHeaders('', 'local')), {});
  assert.equal(await page.locator('body').getByText('must-never-render', { exact: true }).count(), 0,
    'account channel credentials must never be rendered');
  await page.waitForFunction(() => {
    const node = document.querySelector('.image-generate');
    if (!node) return false;
    const style = getComputedStyle(node);
    return style.width === '100%' ||
      Math.abs(node.getBoundingClientRect().width - node.parentElement.clientWidth) < 1;
  }, null, { timeout: 5000 });
  if (process.env.PP_TEST_SCREENSHOTS) {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(process.env.PP_TEST_SCREENSHOTS, { recursive: true });
    await page.screenshot({ path: process.env.PP_TEST_SCREENSHOTS + '/image-workbench-mobile.png', fullPage: true });
  }

  await page.locator('.image-setting[aria-label="生成设置"]').click();
  await page.locator('.image-size-choice').last().click();
  await page.locator('.image-quality-choice[data-quality="high"]').click();
  await page.getByRole('button', { name: '完成', exact: true }).click();
  await page.locator('.image-setting[aria-label="生成数量"]').click();
  await page.locator('.image-count-choice[aria-label="生成 2 张"]').click();
  await page.locator('.image-prompt').fill('雨夜霓虹下的未来城市');
  await page.evaluate(() => {
    const page = document.querySelector('.image-page');
    page.__chatBefore = localStorage.getItem('pp_api_chat_store_v2:' + encodeURIComponent('email:image@example.test'));
  });
  completeOnPoll = true;
  await page.getByRole('button', { name: '开始生成' }).click();
  await page.waitForFunction(() => document.querySelectorAll('.image-card img').length === 2, null, { timeout: 10000 });
  assert.equal(requests.filter(item => item.payload).length, 2);
  assert.equal(await page.locator('.image-prompt').inputValue(), '雨夜霓虹下的未来城市', 'prompt remains in the workbench');
  assert.equal(await page.evaluate(() => document.querySelector('.image-page').__chatBefore), await page.evaluate(() =>
    localStorage.getItem('pp_api_chat_store_v2:' + encodeURIComponent('email:image@example.test'))), 'image tasks must not alter chat state');

  await page.locator('.image-card img').first().click();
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
  await viewer.getByRole('button', { name: '删除' }).click();
  await page.waitForFunction(() => !document.querySelector('.sheet'));
  assert.equal(deletedTaskIds.length, 1, 'opening a result and deleting it uses the Canvas task API');
  assert.match(deletedTaskIds[0], /^server-\d+$/);
  await page.evaluate(() => U.closeOverlay());

  await page.locator('.image-setting[aria-label="生成数量"]').click();
  await page.locator('.image-count-choice[aria-label="生成 1 张"]').click();
  failCreate = true;
  const deletesBeforeFailure = deletedTaskIds.length;
  await page.locator('.image-prompt').fill('提交失败后仍可删除');
  await page.getByRole('button', { name: '开始生成' }).click();
  const failedCard = page.locator('.image-card')
    .filter({ has: page.locator('.image-broken') })
    .filter({ hasText: '提交失败后仍可删除' });
  await failedCard.waitFor();
  await failedCard.getByRole('button', { name: '删除失败任务' }).click();
  await failedCard.waitFor({ state: 'detached' });
  assert.equal(deletedTaskIds.length, deletesBeforeFailure, 'local-only failures must not call the remote delete API');
  assert.equal(await page.getByText('提交失败后仍可删除', { exact: true }).count(), 0);
  failCreate = false;

  await page.locator('.image-attach[aria-label="添加参考图"]').click();
  await page.locator('input[type=file]').setInputFiles({
    name: 'reference.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+XK0WAAAAAElFTkSuQmCC', 'base64')
  });
  await page.locator('.image-reference').waitFor();
  await page.locator('.image-setting[aria-label="生成数量"]').click();
  await page.locator('.image-count-choice[aria-label="生成 1 张"]').click();
  await page.locator('.image-prompt').fill('参考图改成水彩风格');
  await page.getByRole('button', { name: '开始生成' }).click();
  const referenceDeadline = Date.now() + 10000;
  while (requests.length < 3 && Date.now() < referenceDeadline) await page.waitForTimeout(50);
  assert.equal(requests.length, 3);
  assert.ok(requests.some(item => item.body && item.body.toString('utf8').includes('name="image"')));

  await page.evaluate(() => { App.go('#/chat'); });
  await page.locator('.chat-toolbar').waitFor();
  assert.equal(await page.locator('.chat-image-tool, .chat-mode-choice, .chat-image-result').count(), 0, 'chat must not contain image tools or task results');
  assert.equal(await page.locator('.image-prompt').count(), 0);
  assert.equal(await page.locator('.composer textarea').inputValue(), '对话草稿保持独立');
  await page.locator('.chat-toolbar .chip').first().click();
  await page.locator('.chat-model-picker').waitFor();
  assert.equal(await page.locator('.chat-model-picker').getByText('gpt-image-2.6', { exact: true }).count(), 0, 'image models cannot be picked for text chat');
  assert.equal(await page.locator('.chat-model-picker').getByText('text-model', { exact: true }).count(), 1);
  await page.evaluate(() => U.closeOverlay());
  assert.equal(await page.locator('.bubble-row').count(), 2, 'saved chat messages remain intact');
  const legacySvg = page.locator('.bubble-text').filter({ hasText: '原始 SVG 源码已隐藏' });
  await legacySvg.waitFor();
  assert.equal(await page.locator('.bubble-text svg').count(), 0, 'legacy raw SVG is hidden as text');
  assert.equal(await page.locator('.bubble-text').filter({ hasText: '<path d="M0 0"' }).count(), 0, 'raw SVG source never appears');

  userConfigVariant = 'legacy';
  await page.evaluate(() => App.go('#/image', true));
  await page.locator('.image-target-state').waitFor();
  await page.waitForFunction(() => document.querySelector('.image-target-state').textContent === '已匹配');
  assert.equal(await page.locator('.image-target-model').innerText(), 'legacy-image-model',
    'legacy capability-only model respects the account model preference');
  const requestCount = requests.length;
  await page.locator('.image-prompt').fill('使用账号选中的自定义图片模型');
  await page.getByRole('button', { name: '开始生成' }).click();
  const legacyDeadline = Date.now() + 10000;
  while (requests.length === requestCount && Date.now() < legacyDeadline) await page.waitForTimeout(50);
  assert.equal(requests.length, requestCount + 1);
  const legacyRequest = requests.at(-1);
  assert.equal(legacyRequest.headers['x-user-model-channel-id'], 'local-default');
  assert.equal(legacyRequest.headers['x-model-channel-id'], undefined);
  assert.equal(legacyRequest.payload.channelId, 'local-default');
  assert.equal(legacyRequest.payload.request.model, 'legacy-image-model');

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
  console.log('Image workbench: local workflow filtering, legacy account channels, create/edit/status/history/delete, independent route and text chat isolation passed');
} finally {
  await context.close();
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
