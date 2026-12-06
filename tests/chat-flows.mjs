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
let mode = 'stream';
let nonStreamRequests = 0;
await page.route('**/__proxy/**', async route => {
  const p = new URL(route.request().url()).pathname.replace(/^\/__proxy\/(site|model)/, '');
  if (p === '/api/v1/settings/public') return route.fulfill(ok({ site_name: 'Pp API' }));
  if (p === '/api/v1/model-plaza') return route.fulfill(ok({ groups: [] }));
  if (p === '/api/v1/auth/me') return route.fulfill(ok({ id: 1, email: 'test@example.test', balance: 3 }));
  if (p === '/api/v1/keys') return route.fulfill(ok({ items: [{ id: 1, name: '测试令牌', key: 'fake-key', status: 'active' }] }));
  if (p === '/v1/models') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ data: [{ id: 'demo-model' }, { id: 'gpt-image-2' }] }) });
  if (p === '/v1/chat/completions') {
    const body = route.request().postDataJSON();
    if (body.stream === false) {
      nonStreamRequests++;
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ choices: [{ message: { content: '非流式回复' } }] }) });
    }
    if (mode === 'error') return route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: { message: 'model not allowed' } }) });
    if (mode === 'fallback') return route.fulfill({ status: 502, contentType: 'text/plain', body: 'gateway error' });
    return route.fulfill({ status: 200, contentType: 'text/event-stream', body: 'data: {"choices":[{"delta":{"content":"流式回复"}}]}\n\ndata: [DONE]\n\n' });
  }
  return route.fulfill(ok([]));
});
try {
  await page.goto(base + '/#/chat', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.getByText('demo-model').first().waitFor();
  await page.locator('.composer textarea').fill('你好');
  await page.locator('.send-btn').click();
  await page.getByText('流式回复').waitFor();
  mode = 'error';
  await page.locator('.composer textarea').fill('错误测试');
  await page.locator('.send-btn').click();
  await page.locator('.err-box').waitFor();
  assert.match(await page.locator('.err-box').innerText(), /model not allowed/);
  mode = 'fallback';
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await page.locator('.err-box').filter({ hasText: /gateway error/ }).waitFor();
  assert.match(await page.locator('.err-box').innerText(), /未自动重试，请检查计费状态/);
  assert.equal(nonStreamRequests, 0, 'stream failure must not automatically issue a non-stream request');
  await page.getByRole('button', { name: '非流式重试', exact: true }).click();
  await page.getByText('非流式回复').waitFor();
  assert.equal(nonStreamRequests, 1, 'explicit non-stream retry must issue exactly one request');
  await page.locator('.chat-toolbar .chip').first().click();
  const modelPicker = page.locator('.chat-model-picker');
  await modelPicker.waitFor();
  assert.equal(await modelPicker.getByText('gpt-image-2', { exact: true }).count(), 0);
  assert.equal(await modelPicker.getByText('demo-model', { exact: true }).count(), 1);
  await page.evaluate(() => U.closeOverlay());
  const chunkTest = await page.evaluate(async () => {
    const savedFetch = window.fetch;
    const encoder = new TextEncoder();
    window.fetch = async () => new Response(new ReadableStream({ start(controller) {
      for (const chunk of ['data: {"choices":[{"delta":', '{"content":"分段"}}]}\n', '\ndata: [DO', 'NE]\n\n']) controller.enqueue(encoder.encode(chunk));
      controller.close();
    } }), { status: 200 });
    try {
      return await new Promise((resolve, reject) => {
        let result = '', doneCount = 0;
        Api.chatStream({ stream: true }, 'fake-key', {
          onEvent: event => { result += event.choices[0].delta.content; },
          onDone: () => { doneCount++; setTimeout(() => resolve({ result, doneCount }), 50); },
          onError: reject
        });
      });
    } finally { window.fetch = savedFetch; }
  });
  assert.deepEqual(chunkTest, { result: '分段', doneCount: 1 });
  const parserFailures = await page.evaluate(async () => {
    const savedFetch = window.fetch;
    function streamed(body, signal) {
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
        if (!signal) controller.close();
      } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    try {
      window.fetch = async (_url, options) => streamed('data: {bad json}\n\n');
      const malformed = await new Promise(resolve => Api.chatStream({ stream: true }, 'fake-key', {
        onDone: () => resolve('done'),
        onError: error => resolve('error:' + error)
      }));
      window.fetch = async () => streamed('data: {"choices":[{"delta":{"content":"part"}}]}\n\n');
      const truncated = await new Promise(resolve => Api.chatStream({ stream: true }, 'fake-key', {
        onDone: () => resolve('done'),
        onError: error => resolve('error:' + error)
      }));
      let aborted = false;
      window.fetch = async (_url, options) => {
        options.signal.addEventListener('abort', () => { aborted = true; });
        return streamed('data: [DONE]\n\n', true);
      };
      await new Promise(resolve => Api.chatStream({ stream: true }, 'fake-key', {
        onDone: resolve,
        onError: resolve
      }));
      await new Promise(resolve => setTimeout(resolve, 30));
      return { malformed, truncated, aborted };
    } finally {
      window.fetch = savedFetch;
    }
  });
  assert.match(parserFailures.malformed, /格式无效/);
  assert.match(parserFailures.truncated, /中断/);
  assert.equal(parserFailures.aborted, true, '[DONE] must cancel an open stream');

  const nonStreamBefore = nonStreamRequests;
  await page.evaluate(() => {
    const savedFetch = window.fetch;
    window.__restoreDropFetch = () => { window.fetch = savedFetch; };
    window.fetch = async (url, options) => {
      if (String(url).includes('/v1/chat/completions')) {
        const encoder = new TextEncoder();
        return new Response(new ReadableStream({ start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"部分回答"}}]}\n\n'));
          setTimeout(() => controller.error(new Error('network dropped')), 50);
        } }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
      }
      return savedFetch.call(window, url, options);
    };
  });
  await page.locator('.composer textarea').fill('部分流测试');
  await page.locator('.send-btn').click();
  await page.getByText('部分回答').waitFor();
  await page.locator('.err-box').waitFor();
  assert.equal(nonStreamRequests, nonStreamBefore,
    'partial streams must not trigger a billable fallback');
  await page.evaluate(() => window.__restoreDropFetch());
  assert.deepEqual(errors, []);
  console.log('Chat flows: text streaming, no automatic fallback, explicit non-stream retry, text-only model selection and split SSE passed');
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
