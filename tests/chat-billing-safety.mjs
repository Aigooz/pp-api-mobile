import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createPreviewServer, listenPreview } from '../preview.mjs';

const server = createPreviewServer();
await listenPreview(server);
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });
const account = 'email:test@example.test';
const storeKey = 'pp_api_chat_store_v2:' + encodeURIComponent(account);
const ok = data => ({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 0, data }) });
const timestamp = Date.now();

function message(id, role, content, extra = {}) {
  return {
    id, role, content, reasoning: '', image: '', error: '', detail: '',
    pending: false, stopped: false, createdAt: timestamp, finishedAt: timestamp, ...extra
  };
}

function state(nodes = []) {
  return {
    version: 3,
    activeId: 'session-1',
    sessions: [{
      id: 'session-1',
      title: '状态安全测试',
      model: 'model-a',
      keyId: 1,
      pinned: false,
      favorite: false,
      draft: '',
      settings: { systemPrompt: '', temperature: null, maxTokens: null, maxContext: 40 },
      createdAt: timestamp,
      updatedAt: timestamp,
      nodes
    }]
  };
}

async function openChat(seed) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await context.addInitScript(({ key, data, email }) => {
    localStorage.setItem('pp_api_token', JSON.stringify('fake-access'));
    localStorage.setItem('pp_api_user', JSON.stringify({ id: 1, email }));
    localStorage.setItem(key, JSON.stringify(data));
  }, { key: storeKey, data: seed, email: account.slice(6) });
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/__proxy/**', async route => {
    const path = new URL(route.request().url()).pathname.replace(/^\/__proxy\/(site|model)/, '');
    if (path === '/api/v1/settings/public') return route.fulfill(ok({ site_name: 'Pp API' }));
    if (path === '/api/v1/model-plaza') return route.fulfill(ok({ groups: [] }));
    if (path === '/api/v1/auth/me') return route.fulfill(ok({ id: 1, email: account.slice(6), balance: 10 }));
    if (path === '/api/v1/keys') return route.fulfill(ok({ items: [
      { id: 1, name: '测试令牌', key: 'fake-key', status: 'active' }
    ] }));
    if (path === '/v1/models') return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ data: [{ id: 'model-a' }, { id: 'model-b' }] })
    });
    if (path === '/v1/chat/completions') {
      return route.fulfill({
        status: 502,
        contentType: 'application/json',
        body: JSON.stringify({ error: { message: 'gateway error' } })
      });
    }
    return route.fulfill(ok([]));
  });
  await page.goto(base + '/#/chat', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.locator('.chat-toolbar').waitFor();
  await page.waitForFunction(() => document.querySelector('.chat-toolbar .chip')?.dataset.modelState === 'ready');
  return { context, page, errors };
}

function storedSession(page) {
  return page.evaluate(key => {
    const data = JSON.parse(localStorage.getItem(key));
    return data.sessions.find(session => session.id === data.activeId);
  }, storeKey);
}

async function openMessageMenu(page, text) {
  const row = page.locator('.bubble-row').filter({ hasText: text }).first();
  await row.waitFor();
  const id = await row.getAttribute('data-message-id');
  await page.locator(`.msg-actions[data-message-id="${id}"]`)
    .getByRole('button', { name: '更多消息操作' }).click();
  await page.locator('.sheet').waitFor();
}

try {
  {
    const seed = state([
      { id: 'question-node', selectIndex: 0, messages: [message('question', 'user', '需要删除的问题')] },
      { id: 'answer-node', selectIndex: 0, messages: [message('answer', 'assistant', '需要删除的回答', { model: 'model-a' })] }
    ]);
    const { context, page, errors } = await openChat(seed);
    try {
      await openMessageMenu(page, '需要删除的问题');
      await page.getByRole('button', { name: '从对话中删除', exact: true }).click();
      await page.getByRole('heading', { name: '删除消息' }).waitFor();
      await page.locator('.sheet').getByRole('button', { name: '删除', exact: true }).click();
      await page.waitForFunction(() => document.querySelectorAll('.bubble-row').length === 0);
      assert.equal(await page.getByText('需要删除的问题', { exact: true }).count(), 0);
      assert.equal(await page.getByText('需要删除的回答', { exact: true }).count(), 0);
      assert.equal((await storedSession(page)).nodes.length, 0);
      assert.deepEqual(errors, []);
      console.log('chat-billing-safety: user delete cascade passed');
    } finally {
      await context.close();
    }
  }

  {
    const seed = state([
      { id: 'retry-question', selectIndex: 0, messages: [message('retry-question', 'user', '显式非流式问题')] },
      { id: 'retry-answer', selectIndex: 0, messages: [message('retry-answer', 'assistant', '请求失败', {
        error: '需要手动重试', model: 'model-a'
      })] }
    ]);
    const { context, page, errors } = await openChat(seed);
    try {
      await page.evaluate(() => {
        window.__onceCalls = [];
        window.__onceSignal = null;
        Api.chatOnce = function (key, payload, options) {
          window.__onceCalls.push({ key, payload, hasOptions: !!options });
          window.__onceSignal = options && options.signal;
          return new Promise(resolve => { window.__resolveOnce = resolve; });
        };
      });
      await page.getByRole('button', { name: '非流式重试', exact: true }).click();
      await page.waitForFunction(() => window.__onceCalls?.length === 1);
      assert.equal(await page.evaluate(() => window.__onceCalls[0].hasOptions), true);
      assert.equal(await page.evaluate(() => !!window.__onceSignal), true);
      await page.locator('.send-btn').click();
      await page.waitForFunction(() => window.__onceSignal?.aborted === true);
      await page.evaluate(() => window.__resolveOnce({
        choices: [{ message: { content: '不应出现的迟到回答' } }]
      }));
      await page.waitForTimeout(80);
      assert.equal(await page.locator('.send-btn').getAttribute('aria-label'), '发送消息');
      assert.equal(await page.locator('.typing').count(), 0);
      assert.equal(await page.getByText('不应出现的迟到回答', { exact: true }).count(), 0);
      const retryNode = (await storedSession(page)).nodes.at(-1);
      const messageRecord = retryNode.messages[retryNode.selectIndex];
      assert.equal(messageRecord.pending, false);
      assert.deepEqual(errors, []);
      console.log('chat-billing-safety: explicit non-stream abort passed');
    } finally {
      await context.close();
    }
  }

  {
    const { context, page, errors } = await openChat(state());
    try {
      await page.evaluate(() => {
        window.__fallbackCount = 0;
        Api.chatOnce = function () {
          window.__fallbackCount++;
          return Promise.resolve({ choices: [{ message: { content: '不应自动重试' } }] });
        };
        Api.chatStream = function (payload, key, handlers) {
          setTimeout(() => {
            handlers.onEvent({ choices: [{ delta: { content: '已保留的部分回答' } }] });
            handlers.onError(new Error('网络中断'), 0);
          }, 0);
          return { abort() {} };
        };
      });
      await page.getByLabel('输入消息').fill('部分输出测试');
      await page.locator('.send-btn').click();
      await page.getByText('已保留的部分回答', { exact: true }).waitFor();
      await page.locator('.err-box').waitFor();
      assert.equal(await page.evaluate(() => window.__fallbackCount), 0);
      assert.equal(await page.getByRole('button', { name: '重试', exact: true }).isVisible(), true);
      assert.match(await page.locator('.err-box').innerText(), /网络中断|流式请求中断/);
      assert.match(await page.locator('.err-box').innerText(), /未自动重试/);
      const messageRecord = (await storedSession(page)).nodes.at(-1).messages[0];
      assert.equal(messageRecord.content, '已保留的部分回答');
      assert.equal(messageRecord.pending, false);
      assert.deepEqual(errors, []);
      console.log('chat-billing-safety: partial output no retry passed');
    } finally {
      await context.close();
    }
  }

  {
    const { context, page, errors } = await openChat(state());
    try {
      await page.evaluate(() => {
        window.__heldStream = null;
        Api.chatStream = function (payload, key, handlers) {
          const held = { payload, handlers, aborted: false };
          window.__heldStream = held;
          return { abort() { held.aborted = true; } };
        };
      });
      await page.getByLabel('输入消息').fill('模型保护测试');
      await page.locator('.send-btn').click();
      await page.waitForFunction(() => !!window.__heldStream);
      await page.evaluate(() => window.__heldStream.handlers.onEvent({
        choices: [{ delta: { content: '检查点回答' } }]
      }));
      await page.waitForFunction(key => {
        const data = JSON.parse(localStorage.getItem(key));
        const session = data.sessions.find(item => item.id === data.activeId);
        return session?.nodes.at(-1)?.messages[0]?.content === '检查点回答';
      }, storeKey);
      await page.evaluate(() => {
        window.__heldStream.handlers.onEvent({ choices: [{ delta: { content: '，立即保存' } }] });
        window.dispatchEvent(new Event('pagehide'));
      });
      const checkpoint = (await storedSession(page)).nodes.at(-1).messages[0];
      assert.equal(checkpoint.content, '检查点回答，立即保存');
      assert.equal(checkpoint.pending, true);
      await page.locator('.chat-toolbar .chip').first().click();
      assert.equal(await page.locator('.chat-model-picker').count(), 0);
      await page.evaluate(() => {
        window.__heldStream.handlers.onEvent({ choices: [{ delta: { content: '，旧模型完成' } }] });
        window.__heldStream.handlers.onDone();
      });
      await page.getByText(/检查点回答，立即保存，旧模型完成/).waitFor();
      assert.equal(await page.evaluate(() => window.__heldStream.aborted), false);
      assert.equal(await page.locator('.chat-toolbar .chip').first().innerText(), 'model-a');
      const completed = await storedSession(page);
      assert.equal(completed.model, 'model-a');
      assert.equal(completed.nodes.at(-1).messages[0].model, 'model-a');
      assert.deepEqual(errors, []);
      console.log('chat-billing-safety: model guard and checkpoint passed');
    } finally {
      await context.close();
    }
  }

  {
    const seed = state([
      { id: 'pending-question', selectIndex: 0, messages: [message('pending-question', 'user', '待恢复问题')] },
      { id: 'pending-answer', selectIndex: 0, messages: [message('pending-answer', 'assistant', '断线前部分内容', {
        pending: true, stopped: false, finishedAt: 0, model: 'model-a', runId: 'dead-run'
      })] }
    ]);
    const { context, page, errors } = await openChat(seed);
    try {
      await page.getByText('断线前部分内容', { exact: true }).waitFor();
      assert.equal(await page.locator('.typing').count(), 0);
      assert.match(await page.locator('.err-box').innerText(), /响应已中断，已保留部分内容/);
      assert.match(await page.locator('.err-box').innerText(), /未自动续传/);
      assert.equal(await page.getByRole('button', { name: '重试', exact: true }).isVisible(), true);
      const recovered = (await storedSession(page)).nodes.at(-1).messages[0];
      assert.equal(recovered.pending, false);
      assert.equal(recovered.stopped, true);
      assert.ok(recovered.finishedAt > 0);
      assert.equal(recovered.runId, '');
      const imported = await page.evaluate(() => {
        const importedState = PagesChatStore.importState({ sessions: [{
          id: 'imported',
          model: 'model-a',
          nodes: [
            { messages: [{ role: 'user', content: '导入问题' }] },
            { messages: [{ role: 'assistant', content: '', pending: true, runId: 'import-run' }] }
          ]
        }] });
        const importedMessage = importedState.sessions[0].nodes[1].messages[0];
        return {
          pending: importedMessage.pending,
          stopped: importedMessage.stopped,
          error: importedMessage.error,
          runId: importedMessage.runId,
          recovery: importedMessage.recovery
        };
      });
      assert.deepEqual(imported, {
        pending: false,
        stopped: true,
        error: '生成已中断；未自动续传，可检查计费状态后手动重试',
        runId: '',
        recovery: 'manual-only'
      });
      assert.deepEqual(errors, []);
      console.log('chat-billing-safety: pending recovery passed');
    } finally {
      await context.close();
    }
  }

  console.log('Chat billing safety: all focused scenarios passed');
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
