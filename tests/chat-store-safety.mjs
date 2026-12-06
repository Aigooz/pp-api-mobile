import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createPreviewServer, listenPreview } from '../preview.mjs';

const server = createPreviewServer();
await listenPreview(server);
const base = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ headless: true });
const account = 'email:test@example.test';
const storeKey = 'pp_api_chat_store_v2:' + encodeURIComponent(account);
const recoveryKey = 'pp_api_chat_store_v2_recovery:' + encodeURIComponent(account);
const ok = data => ({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 0, data }) });
const timestamp = Date.now();

const seed = {
  version: 3,
  activeId: 'seed-session',
  sessions: [{
    id: 'seed-session',
    title: '存储安全测试',
    nodes: [{
      id: 'seed-node',
      selectIndex: 0,
      messages: [{
        id: 'seed-message',
        role: 'user',
        content: '正式数据',
        reasoning: '',
        image: '',
        error: '',
        detail: '',
        pending: false,
        stopped: false,
        createdAt: timestamp - 10000,
        finishedAt: timestamp - 10000,
        runId: ''
      }]
    }],
    model: 'model-a',
    keyId: 1,
    pinned: false,
    favorite: false,
    draft: '',
    settings: { systemPrompt: '', temperature: null, maxTokens: null, maxContext: 40 },
    createdAt: timestamp - 10000,
    updatedAt: timestamp - 10000
  }]
};

try {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  await context.addInitScript(({ key, data, email }) => {
    localStorage.setItem('pp_api_token', JSON.stringify('fake-access'));
    localStorage.setItem('pp_api_user', JSON.stringify({ id: 1, email }));
    localStorage.setItem(key, JSON.stringify(data));
    const nativeSetItem = Storage.prototype.setItem;
    window.__nativeSetItem = nativeSetItem;
    window.__storeWrites = [];
    Storage.prototype.setItem = function (name, value) {
      if (name === key) window.__storeWrites.push(value);
      return nativeSetItem.call(this, name, value);
    };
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
      body: JSON.stringify({ data: [{ id: 'model-a' }] })
    });
    if (path === '/v1/chat/completions') {
      return route.fulfill({ status: 502, contentType: 'application/json', body: '{"error":{"message":"offline"}}' });
    }
    return route.fulfill(ok([]));
  });
  await page.goto(base + '/#/chat', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.locator('.chat-toolbar').waitFor();
  await page.waitForFunction(() => document.querySelector('.chat-toolbar .chip')?.dataset.modelState === 'ready');
  await page.waitForTimeout(120);

  const normalLoadWrites = await page.evaluate(async ({ key, data, accountId }) => {
    localStorage.setItem(key, JSON.stringify(data));
    window.__storeWrites = [];
    PagesChatStore.load(accountId);
    return window.__storeWrites.map(value => JSON.parse(value));
  }, { key: storeKey, data: seed, accountId: account });
  assert.equal(normalLoadWrites.length, 0,
    'a valid v3 store must not be rewritten during load: ' + JSON.stringify(normalLoadWrites));

  const capped = await page.evaluate(async () => {
    const now = Date.now();
    const sessions = [];
    const add = (id, updatedAt, pinned = false) => {
      const session = PagesChatStore.makeSession('model-a', 1);
      session.id = id;
      session.title = id;
      session.pinned = pinned;
      session.createdAt = updatedAt;
      session.updatedAt = updatedAt;
      sessions.push(session);
    };
    add('active-session', now - 100000);
    add('pinned-latest', now, true);
    add('pinned-second', now - 1000, true);
    for (let i = 0; i < 27; i++) add('recent-' + i, now - 100 - i);
    add('oldest-normal', now - 2000);
    const trimReport = new Promise(resolve => {
      window.addEventListener('pp:chat-sessions-trimmed', event => resolve(event.detail), { once: true });
    });
    const saved = PagesChatStore.save('email:test@example.test', {
      version: 3, activeId: 'active-session', sessions
    });
    const report = await trimReport;
    const stored = JSON.parse(localStorage.getItem(
      'pp_api_chat_store_v2:' + encodeURIComponent('email:test@example.test')
    ));
    return {
      saved,
      report,
      ids: stored.sessions.map(session => session.id)
    };
  });
  assert.equal(capped.saved, true);
  assert.equal(capped.ids.length, 30);
  assert.equal(capped.ids[0], 'active-session');
  assert.equal(capped.ids.includes('pinned-latest'), true);
  assert.equal(capped.ids.includes('pinned-second'), true);
  assert.equal(capped.ids.includes('oldest-normal'), false);
  assert.equal(capped.report.evicted[0].id, 'oldest-normal');

  const duplicateImport = await page.evaluate(() => {
    try {
      PagesChatStore.importState({ sessions: [{ id: 'duplicate' }, { id: 'duplicate' }] });
      return '';
    } catch (error) {
      return error.message;
    }
  });
  assert.match(duplicateImport, /重复的会话 ID/);

  const quotaAccount = 'email:quota@example.test';
  const quotaKey = 'pp_api_chat_store_v2:' + encodeURIComponent(quotaAccount);
  const quotaRecoveryKey = 'pp_api_chat_store_v2_recovery:' + encodeURIComponent(quotaAccount);
  const quotaResult = await page.evaluate(async ({ accountId, canonicalKey, recoveryStorageKey }) => {
    const makeSession = (id, content, updatedAt, pending = false, runId = '') => ({
      id,
      title: content,
      nodes: [{
        id: id + '-node',
        selectIndex: 0,
        messages: [{
          id: id + '-message',
          role: 'assistant',
          content,
          reasoning: '',
          image: '',
          error: '',
          detail: '',
          pending,
          stopped: false,
          createdAt: updatedAt,
          finishedAt: pending ? 0 : updatedAt,
          runId,
          model: 'model-a',
          keyName: '测试令牌',
          usage: null,
          recovery: ''
        }]
      }],
      model: 'model-a',
      keyId: 1,
      pinned: false,
      favorite: false,
      draft: '',
      settings: { systemPrompt: '', temperature: null, maxTokens: null, maxContext: 40 },
      createdAt: updatedAt,
      updatedAt
    });
    const oldAt = Date.now() - 10000;
    const oldState = {
      version: 3,
      activeId: 'old-session',
      sessions: [makeSession('old-session', '旧正式内容', oldAt)]
    };
    localStorage.setItem(canonicalKey, JSON.stringify(oldState));
    const nativeSetItem = window.__nativeSetItem;
    Storage.prototype.setItem = function (name, value) {
      if (name === canonicalKey) throw new DOMException('quota', 'QuotaExceededError');
      return nativeSetItem.call(this, name, value);
    };
    await new Promise(resolve => setTimeout(resolve, 5));
    const newAt = Date.now();
    const latestState = {
      version: 3,
      activeId: 'latest-session',
      sessions: [makeSession('latest-session', '断线前最新内容', newAt, true, 'dead-run')]
    };
    const saveResult = PagesChatStore.save(accountId, latestState);
    const recoveryStored = !!localStorage.getItem(recoveryStorageKey);
    const loaded = PagesChatStore.load(accountId);
    const loadedSession = loaded.sessions.find(session => session.id === loaded.activeId);
    const loadedMessage = loadedSession.nodes[0].messages[0];
    Storage.prototype.setItem = nativeSetItem;
    const restoredSave = PagesChatStore.save(accountId, loaded);
    return {
      saveResult,
      recoveryStored,
      loadedContent: loadedMessage.content,
      loadedPending: loadedMessage.pending,
      loadedRunId: loadedMessage.runId,
      loadedError: loadedMessage.error,
      restoredSave,
      recoveryAfterSuccess: !!localStorage.getItem(recoveryStorageKey),
      canonicalAfterSuccess: JSON.parse(localStorage.getItem(canonicalKey)).sessions[0].nodes[0].messages[0].content
    };
  }, { accountId: quotaAccount, canonicalKey: quotaKey, recoveryStorageKey: quotaRecoveryKey });

  assert.equal(quotaResult.saveResult, false);
  assert.equal(quotaResult.recoveryStored, true);
  assert.equal(quotaResult.loadedContent, '断线前最新内容');
  assert.equal(quotaResult.loadedPending, false);
  assert.equal(quotaResult.loadedRunId, '');
  assert.match(quotaResult.loadedError, /未自动续传/);
  assert.equal(quotaResult.restoredSave, true);
  assert.equal(quotaResult.recoveryAfterSuccess, false, 'successful canonical save must clear recovery data');
  assert.equal(quotaResult.canonicalAfterSuccess, '断线前最新内容');
  assert.deepEqual(errors, []);

  console.log('Chat store safety: v3 no-rewrite, session cap, duplicate IDs and quota recovery passed');
  await context.close();
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}
