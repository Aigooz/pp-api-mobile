/* Transport + Pp API client.
   Mobile shells use a native HTTPS bridge; plain browsers use fetch(). */
(function (global) {
  'use strict';

  var ORIGIN = 'https://ipkey.vip';
  var API = ORIGIN + '/api/v1';
  var V1 = 'https://api.ipkey.vip/v1';
  var CANVAS = 'https://canvas.ipkey.vip';
  var RANKINGS_PAGE = ORIGIN + '/rankings.html';
  var RANKINGS_TIMEOUT_MS = 15000;
  var RANKINGS_SNAPSHOT_TTL_MS = 30000;

  function browserUrl(url) {
    if (global.location.hostname !== '127.0.0.1') return url;
    if (url === ORIGIN + '/api/public/channel-status') return '/__proxy/site/api/public/channel-status';
    if (url.indexOf(ORIGIN + '/api/rankings') === 0) return '/__proxy/site' + url.slice(ORIGIN.length);
    if (url === RANKINGS_PAGE) return '/__proxy/page/rankings.html';
    if (url.indexOf(ORIGIN + '/api/daycard/') === 0) return '/__proxy/site' + url.slice(ORIGIN.length);
    if (url.indexOf(API + '/') === 0) return '/__proxy/site' + url.slice(ORIGIN.length);
    if (url.indexOf(V1 + '/') === 0) return '/__proxy/model' + url.slice('https://api.ipkey.vip'.length);
    if (url.indexOf(CANVAS + '/') === 0) return '/__proxy/canvas' + url.slice(CANVAS.length);
    return url;
  }

  // ---------- base64 helpers ----------
  function dec(b64) {
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8').decode(bytes);
    var out = '';
    for (var j = 0; j < bytes.length; j++) out += String.fromCharCode(bytes[j]);
    return decodeURIComponent(escape(out));
  }

  // ---------- transport ----------
  var seq = 0;
  var pending = {};
  var streams = {};

  function nativeHttp(method, url, headers, body, timeoutMs, signal) {
    var id = 'r' + (++seq);
    var timer = 0;
    var rejectPromise = null;
    var abortListener = null;
    var settled = false;
    var started = false;

    function cleanupAbortListener() {
      if (!signal || !abortListener || typeof signal.removeEventListener !== 'function') return;
      signal.removeEventListener('abort', abortListener);
      abortListener = null;
    }

    function abortRequest() {
      if (settled) return;
      settled = true;
      cleanupAbortListener();
      clearTimeout(timer);
      delete pending[id];
      if (started) {
        try { global.Native.abort(id); } catch (e) {}
      }
      if (rejectPromise) rejectPromise(mkErr(0, 'ABORTED', '请求已取消'));
    }

    var promise = new Promise(function (resolve, reject) {
      rejectPromise = reject;
      timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        cleanupAbortListener();
        delete pending[id];
        try { global.Native.abort(id); } catch (e) {}
        reject(mkErr(0, 'TIMEOUT', '请求超时，请检查网络'));
      }, timeoutMs || 45000);
      pending[id] = function (status, text, hdrs) {
        if (settled) return;
        settled = true;
        cleanupAbortListener();
        clearTimeout(timer);
        delete pending[id];
        if (status === 0) {
          var msg = '网络连接失败';
          try { var h = JSON.parse(hdrs || '{}'); if (h.error) msg = h.error; } catch (e) {}
          reject(mkErr(0, 'NETWORK', msg));
          return;
        }
        resolve({ status: status, text: text, headers: hdrs });
      };
      if (signal && signal.aborted) {
        abortRequest();
        return;
      }
      if (signal && typeof signal.addEventListener === 'function') {
        abortListener = abortRequest;
        signal.addEventListener('abort', abortListener, { once: true });
      }
      try {
        started = true;
        global.Native.http(id, method, url, JSON.stringify(headers || {}), body || null);
      } catch (e) {
        if (!settled) {
          settled = true;
          cleanupAbortListener();
          clearTimeout(timer);
          delete pending[id];
          reject(mkErr(0, 'BRIDGE', String(e)));
        }
      }
    });
    promise.abort = abortRequest;
    return promise;
  }

  function nativeCanvasUpload(url, headers, fields, image, timeoutMs) {
    return new Promise(function (resolve, reject) {
      if (!(global.Native && global.Native.canvasUpload)) {
        reject(mkErr(0, 'BRIDGE', '当前版本不支持参考图上传'));
        return;
      }
      var id = 'r' + (++seq);
      var timer = setTimeout(function () {
        if (!pending[id]) return;
        delete pending[id];
        try { global.Native.abort(id); } catch (e) {}
        reject(mkErr(0, 'TIMEOUT', '参考图上传超时，请检查网络'));
      }, timeoutMs || 180000);
      pending[id] = function (status, text, hdrs) {
        clearTimeout(timer);
        delete pending[id];
        if (status === 0) {
          var message = '参考图上传失败';
          try { var parsed = JSON.parse(hdrs || '{}'); if (parsed.error) message = parsed.error; } catch (e) {}
          reject(mkErr(0, 'NETWORK', message));
          return;
        }
        resolve({ status: status, text: text, headers: hdrs });
      };
      try {
        var encoded = String(image.dataUrl || '');
        var comma = encoded.indexOf(',');
        var base64 = encoded.indexOf('data:') === 0 && comma >= 0 ? encoded.slice(comma + 1) : image.base64;
        global.Native.canvasUpload(id, url, JSON.stringify(headers || {}), JSON.stringify(fields || {}),
          base64 || '', image.mime, image.name || 'reference');
      } catch (e) {
        clearTimeout(timer);
        delete pending[id];
        reject(mkErr(0, 'BRIDGE', String(e)));
      }
    });
  }

  function fetchHttp(method, url, headers, body, timeoutMs, signal) {
    var target = browserUrl(url);
    var requestHeaders = Object.assign({}, headers || {});
    if (target !== url) requestHeaders['X-Pp-Preview'] = '1';
    var opt = { method: method, headers: requestHeaders };
    if (body) opt.body = body;
    var controller = new AbortController();
    var timer = 0;
    var timedOut = false;
    var abortedBySignal = false;
    var abortListener = null;
    function cleanupSignal() {
      if (!signal || !abortListener || typeof signal.removeEventListener !== 'function') return;
      signal.removeEventListener('abort', abortListener);
      abortListener = null;
    }
    function abort() {
      abortedBySignal = true;
      clearTimeout(timer);
      try { controller.abort(); } catch (e) {}
    }
    if (signal) {
      if (signal.aborted) abort();
      else if (typeof signal.addEventListener === 'function') {
        abortListener = abort;
        signal.addEventListener('abort', abortListener, { once: true });
      }
    }
    opt.signal = controller.signal;
    if (!abortedBySignal) {
      timer = setTimeout(function () {
        timedOut = true;
        try { controller.abort(); } catch (e) {}
      }, timeoutMs || 45000);
    }
    var promise = fetch(target, opt).then(function (r) {
      return r.text().then(function (t) {
        cleanupSignal();
        return { status: r.status, text: t, headers: '{}' };
      });
    }).catch(function (error) {
      cleanupSignal();
      if (abortedBySignal || ((error && error.name === 'AbortError') && controller.signal.aborted && !timedOut)) {
        throw mkErr(0, 'ABORTED', '请求已取消');
      }
      if (timedOut) throw mkErr(0, 'TIMEOUT', '请求超时，请检查网络');
      throw error;
    }).then(function (value) {
      clearTimeout(timer);
      return value;
    }, function (error) {
      clearTimeout(timer);
      throw error;
    });
    promise.abort = function () {
      clearTimeout(timer);
      abortedBySignal = true;
      try { controller.abort(); } catch (e) {}
    };
    return promise;
  }

  function request(method, url, headers, body, timeoutMs, signal) {
    if (global.Native && global.Native.http) return nativeHttp(method, url, headers, body, timeoutMs, signal);
    return fetchHttp(method, url, headers, body, timeoutMs, signal);
  }

  // Background route preloading can be invalidated before its fetch settles.
  // Chromium silently ignores that cancellation; WebKit reports it as an
  // access-control error even though no application request failed.
  function settlePreload(promise) {
    try {
      Promise.resolve(promise).catch(function () {});
    } catch (e) {}
    return promise;
  }

  var MSG_MAP = [
    ['invalid email or password', '邮箱或密码错误'],
    ['invalid credentials', '邮箱或密码错误'],
    ['email not verified', '邮箱尚未验证，请先完成邮箱验证'],
    ['email already', '该邮箱已注册'],
    ['user not found', '账号不存在'],
    ['account is disabled', '账号已被禁用'],
    ['account has been banned', '账号已被封禁'],
    ['invalid verification code', '验证码不正确'],
    ['verification code expired', '验证码已过期'],
    ['invalid or expired', '验证码无效或已过期'],
    ['too many requests', '请求过于频繁，请稍后再试'],
    ['rate limit', '请求过于频繁，请稍后再试'],
    ['insufficient balance', '余额不足，请先充值'],
    ['insufficient quota', '额度不足'],
    ['quota exceeded', '额度已用尽'],
    ['invalid token', '令牌无效或已停用'],
    ['token is disabled', '令牌已停用'],
    ['token expired', '令牌已过期'],
    ['not found', '资源不存在'],
    ['internal server error', '服务异常，请稍后再试']
  ];
  function localize(msg) {
    var raw = String(msg || '').trim();
    var low = raw.toLowerCase();
    for (var i = 0; i < MSG_MAP.length; i++) {
      if (low.indexOf(MSG_MAP[i][0]) >= 0) return MSG_MAP[i][1];
    }
    return raw;
  }

  function mkErr(status, code, message) {
    var e = new Error(message || '请求失败');
    e.status = status;
    e.code = code;
    e.message = message || '请求失败';
    return e;
  }

  // ---------- auth state ----------
  var secureMode = '';
  var secureValues = {};
  var secureSequence = 0;
  var persistQueue = Promise.resolve();
  var vault = { version: 1, activeId: '', accounts: [] };
  var authGeneration = 0;
  var sessionRevision = 0;
  var passwordRevision = -1;
  var lastPersistOk = null;
  try {
    if (global.Native && global.Native.secureMode) secureMode = global.Native.secureMode();
  } catch (e) { secureMode = 'unavailable'; }

  global.__nativeSecure = function (id, ok) {
    var pendingSecure = secureValues[id];
    if (!pendingSecure) return;
    delete secureValues[id];
    clearTimeout(pendingSecure.timer);
    pendingSecure.resolve(!!ok);
  };

  function parseVault(raw) {
    try {
      var value = JSON.parse(raw);
      if (value && value.version === 1 && Array.isArray(value.accounts)) {
        value.accounts = value.accounts.filter(function (a) { return a && typeof a.id === 'string' && typeof a.email === 'string'; });
        if (!value.accounts.some(function (a) { return a.id === value.activeId; })) value.activeId = '';
        return value;
      }
    } catch (e) {}
    return null;
  }

  function loadVault() {
    if (secureMode === 'sync' || secureMode === 'async') {
      try {
        var raw = global.Native.secureGet();
        if (raw === null || raw === undefined) { secureMode = 'unavailable'; return; }
        if (raw) {
          var parsed = parseVault(String(raw));
          if (!parsed) { secureMode = 'unavailable'; return; }
          vault = parsed;
        }
      } catch (e) { secureMode = 'unavailable'; }
    }
  }
  loadVault();

  function secureWrite(snapshot) {
    if (secureMode === 'sync') {
      try { return Promise.resolve(global.Native.secureSet(snapshot) === true); }
      catch (e) { return Promise.resolve(false); }
    }
    if (secureMode === 'async') {
      return new Promise(function (resolve) {
        var id = 'secure' + (++secureSequence);
        var timer = setTimeout(function () { delete secureValues[id]; resolve(false); }, 5000);
        secureValues[id] = { resolve: resolve, timer: timer };
        try { global.Native.secureSet(id, snapshot); }
        catch (e) { clearTimeout(timer); delete secureValues[id]; resolve(false); }
      });
    }
    return Promise.resolve(false);
  }

  function persistVault() {
    var snapshot = JSON.stringify(vault);
    persistQueue = persistQueue.catch(function () {}).then(function () { return secureWrite(snapshot); })
      .then(function (ok) { lastPersistOk = ok; return ok; });
    return persistQueue;
  }

  function account(id) {
    return vault.accounts.filter(function (item) { return item.id === id; })[0] || null;
  }
  function activeAccount() { return account(vault.activeId); }
  function accountId(email, user) {
    if (email) return 'email:' + String(email).trim().toLowerCase();
    if (user && user.id != null) return 'user:' + String(user.id);
    return '';
  }
  function authChanged(reason) {
    authGeneration++;
    if (typeof global.CustomEvent === 'function') {
      global.dispatchEvent(new CustomEvent('pp:auth-changed', { detail: { reason: reason } }));
    }
  }
  function expiredError() { return mkErr(401, 'UNAUTHORIZED', '登录已过期，请重新登录'); }
  function switchedError() { return mkErr(0, 'ACCOUNT_CHANGED', '账号已切换'); }
  function authContext() { return { id: vault.activeId, generation: authGeneration }; }
  function contextMatches(context) { return context.id === vault.activeId && context.generation === authGeneration; }
  function notPersistedError(message) {
    return mkErr(0, 'AUTH_NOT_PERSISTED', message || '登录状态未能安全保存，请重试');
  }

  function sanitizeUser(user) {
    if (!user || typeof user !== 'object') return null;
    try {
      return JSON.parse(JSON.stringify(user, function (key, value) {
        return /password|passwd|^pwd$/i.test(key) ? undefined : value;
      }));
    } catch (e) { return null; }
  }

  function applySession(item, data) {
    if (!data) return;
    sessionRevision++;
    if (data.access_token) item.token = String(data.access_token);
    if (data.refresh_token) item.refresh = String(data.refresh_token);
    if (data.expires_in != null) {
      var ttl = Number(data.expires_in);
      item.expiresAt = ttl > 0 ? Date.now() + ttl * 1000 : 0;
    }
    if (data.user) item.user = sanitizeUser(data.user);
    item.expired = false;
  }

  var AUTH = {
    token: function () { var a = activeAccount(); return a && a.token || ''; },
    refresh: function () { var a = activeAccount(); return a && a.refresh || ''; },
    user: function () { var a = activeAccount(); return a && a.user || null; },
    currentId: function () { return vault.activeId; },
    context: authContext,
    matches: contextMatches,
    accounts: function () {
      return vault.accounts.map(function (a) {
        var user = a.user && typeof a.user === 'object' ? a.user : {};
        return {
          id: a.id,
          email: a.email,
          active: a.id === vault.activeId,
          expired: !!a.expired || !a.token,
          name: user.name || user.display_name || user.nickname || '',
          username: user.username || '',
          rememberPassword: !!a.rememberPassword,
          hasPassword: a.rememberPassword && typeof a.savedPassword === 'string'
        };
      });
    },
    remembered: function (email) {
      var id = accountId(String(email || '').trim());
      var item = id && account(id);
      return item && item.rememberPassword && typeof item.savedPassword === 'string'
        ? { enabled: true, password: item.savedPassword } : { enabled: false, password: '' };
    },
    secureAvailable: function () { return secureMode === 'sync' || secureMode === 'async'; },
    storageWarning: function () {
      if (!AUTH.secureAvailable()) return '设备安全存储不可用，关闭应用后账号无法保留。';
      if (lastPersistOk === false) return '设备安全存储写入失败，账号更改可能不会在重启后保留。';
      return '';
    },
    isLogged: function () { return !!AUTH.token(); },
    commit: function (data, email, credentials) {
      var user = data && data.user || null;
      var address = String(email || user && user.email || '').trim();
      var id = accountId(address, user);
      if (!id || !data || !data.access_token) throw mkErr(0, 'BAD_SESSION', '登录结果缺少账号或会话信息');
      var existing = account(id);
      if (!existing) {
        existing = { id: id, email: address, token: '', refresh: '', user: null, expired: false };
        vault.accounts.push(existing);
      }
      existing.email = address || existing.email;
      existing.token = '';
      existing.refresh = '';
      existing.expiresAt = 0;
      applySession(existing, data);
      if (AUTH.secureAvailable() && credentials && credentials.rememberPassword && credentials.password) {
        existing.rememberPassword = true;
        existing.savedPassword = String(credentials.password);
      } else {
        existing.rememberPassword = false;
        delete existing.savedPassword;
      }
      vault.activeId = id;
      authChanged('commit');
      return persistVault();
    },
    setUser: function (u, context) {
      if (!u || context && !contextMatches(context)) return Promise.resolve(false);
      var current = activeAccount();
      if (!current) return Promise.resolve(false);
      var previous = JSON.stringify(current.user || null);
      current.user = sanitizeUser(u);
      if (JSON.stringify(current.user || null) === previous) return Promise.resolve(true);
      return persistVault();
    },
    expire: function (id, reason, forgetPassword) {
      var item = account(id);
      if (!item) return Promise.resolve(false);
      var previous = JSON.parse(JSON.stringify(vault));
      var wasActive = vault.activeId === id;
      item.token = '';
      item.refresh = '';
      item.expiresAt = 0;
      item.user = null;
      item.expired = true;
      if (reason === 'logout' || forgetPassword) {
        item.rememberPassword = false;
        delete item.savedPassword;
      }
      if (wasActive) vault.activeId = '';
      return persistVault().then(function (saved) {
        if (!saved) vault = previous;
        else if (wasActive) authChanged(reason || 'expired');
        return !!saved;
      }, function () {
        vault = previous;
        return false;
      });
    },
    switchTo: function (id) {
      var item = account(id);
      if (!item || !item.token) return Promise.reject(mkErr(0, 'ACCOUNT_UNAVAILABLE', '该账号需要重新登录'));
      if (vault.activeId === id) return Promise.resolve(lastPersistOk !== false && AUTH.secureAvailable());
      var previousId = vault.activeId;
      vault.activeId = id;
      authChanged('switch');
      return persistVault().then(function (saved) {
        if (!saved && vault.activeId === id) {
          vault.activeId = previousId;
          authChanged('switch');
        }
        return saved;
      });
    },
    remove: function (id) {
      var item = account(id);
      if (!item) return Promise.resolve(false);
      var previous = JSON.parse(JSON.stringify(vault));
      var wasActive = vault.activeId === id;
      vault.accounts = vault.accounts.filter(function (item) { return item.id !== id; });
      if (wasActive) vault.activeId = '';
      return persistVault().then(function (saved) {
        if (!saved) vault = previous;
        else if (wasActive) authChanged('remove');
        return !!saved;
      }, function () {
        vault = previous;
        return false;
      });
    },
    updateRememberedPassword: function (password, context) {
      if (!contextMatches(context)) return Promise.reject(switchedError());
      var item = activeAccount();
      if (!item || !item.rememberPassword) return Promise.resolve(true);
      item.savedPassword = String(password || '');
      return persistVault().then(function (saved) {
        if (!saved) throw notPersistedError('密码已更新，但本机安全保存失败，请重新登录');
        return true;
      }, function () {
        throw notPersistedError('密码已更新，但本机安全保存失败，请重新登录');
      });
    },
    forgetPassword: function (email) {
      var id = accountId(String(email || '').trim());
      if (!id || !account(id)) return Promise.resolve(true);
      return AUTH.expire(id, 'password-reset', true);
    },
    clear: function () { return AUTH.expire(vault.activeId); }
  };

  var legacyKeys = ['token', 'refresh', 'user', 'expires_at'];
  var legacyToken = U.store.get('token', '');
  var legacyUser = U.store.get('user', null);
  var legacyEmail = legacyUser && legacyUser.email;
  if (legacyToken && legacyEmail && !U.store.get('chat_legacy_owner', '')) {
    U.store.set('chat_legacy_owner', accountId(legacyEmail, legacyUser));
  }
  if (legacyToken && legacyEmail && !vault.accounts.length) {
    var legacyId = accountId(legacyEmail, legacyUser);
    vault.accounts.push({ id: legacyId, email: legacyEmail, token: legacyToken, refresh: U.store.get('refresh', ''),
      user: sanitizeUser(legacyUser), expiresAt: U.store.get('expires_at', 0), expired: false });
    vault.activeId = legacyId;
    authChanged('migration');
    persistVault().then(function (saved) {
      if (saved) legacyKeys.forEach(function (key) { U.store.del(key); });
    }, function () {});
  } else if (vault.accounts.length) {
    legacyKeys.forEach(function (key) { U.store.del(key); });
  }

  var refreshing = {};
  var passwordRelogins = {};
  var recovering = {};
  function reloginWithSavedPassword(context) {
    if (!contextMatches(context)) return Promise.reject(switchedError());
    var key = context.id + ':' + context.generation;
    if (passwordRelogins[key]) return passwordRelogins[key];
    var item = account(context.id);
    if (!item || !item.rememberPassword || !item.savedPassword) {
      return AUTH.expire(context.id).then(function () { throw expiredError(); });
    }
    var email = item.email;
    var password = item.savedPassword;
    passwordRelogins[key] = Api.requireLoginAgreement().then(function () {
      if (!contextMatches(context)) throw switchedError();
      return request('POST', API + '/auth/login', {
        'Content-Type': 'application/json', 'Accept': 'application/json',
        'Accept-Language': 'zh', 'X-User-UI-Request': '1'
      }, JSON.stringify({ email: email, password: password }));
    }).then(function (res) {
      if (!contextMatches(context)) throw switchedError();
      if (res.status === 0) throw mkErr(0, 'NETWORK', '网络连接失败');
      if (res.status === 429 || res.status >= 500) throw mkErr(res.status, 'SERVER', '服务暂不可用，请稍后再试');
      var data = handle(res, parse(res));
      if (!data || !data.access_token) {
        return AUTH.expire(context.id).then(function () { throw expiredError(); });
      }
      // Renew the same account in place: do not reset pages or invalidate in-flight reads.
      item.token = '';
      item.refresh = '';
      item.expiresAt = 0;
      applySession(item, data);
      passwordRevision = sessionRevision;
      return persistVault().then(function (saved) {
        if (!saved) throw notPersistedError();
        return { password: true };
      }, function () {
        throw notPersistedError();
      });
    }).then(function (result) {
      delete passwordRelogins[key];
      return result;
    }, function (error) {
      delete passwordRelogins[key];
      if (contextMatches(context) && error.code === 'LOGIN_AGREEMENT_REQUIRED') {
        return AUTH.expire(context.id, 'agreement').then(function () { throw error; });
      }
      if (contextMatches(context) && (error.status === 400 || error.status === 401 || error.status === 403)) {
        var badPassword = /invalid (email or password|credentials)|邮箱或密码错误/i.test(error.message || '');
        return AUTH.expire(context.id, 'expired', badPassword).then(function () { throw expiredError(); });
      }
      throw error;
    });
    return passwordRelogins[key];
  }
  function refreshToken(context) {
    if (!contextMatches(context)) return Promise.reject(switchedError());
    var key = context.id + ':' + context.generation;
    if (refreshing[key]) return refreshing[key];
    var item = account(context.id);
    var rt = item && item.refresh;
    if (!rt) return Promise.reject(expiredError());
    refreshing[key] = request('POST', API + '/auth/refresh', {
      'Content-Type': 'application/json', 'Accept': 'application/json',
      'Accept-Language': 'zh', 'X-User-UI-Request': '1'
    }, JSON.stringify({ refresh_token: rt })).then(function (res) {
      if (!contextMatches(context)) throw switchedError();
      if (res.status === 0) throw mkErr(0, 'NETWORK', '网络连接失败');
      if (res.status === 429 || res.status >= 500) throw mkErr(res.status, 'SERVER', '服务暂不可用，请稍后再试');
      var j = parse(res);
      if (res.status === 400 || res.status === 401 || res.status === 403) throw expiredError();
      if (!j) throw mkErr(res.status, 'BAD_JSON', '刷新登录状态失败，请稍后再试');
      if ((j.code !== 0 && j.code !== 'SUCCESS' && j.code !== 200) &&
          /token|unauthorized|expired/i.test(String(j.code) + ' ' + String(j.message || j.error || ''))) throw expiredError();
      var refreshed = handle(res, j);
      if (!refreshed || !refreshed.access_token) throw mkErr(res.status, 'BAD_SESSION', '刷新登录状态失败，请稍后再试');
      applySession(item, refreshed);
      return persistVault().then(function (saved) {
        if (!saved) throw notPersistedError('登录状态已更新，但本机安全保存失败，请重新登录');
        return refreshed;
      }, function () {
        throw notPersistedError('登录状态已更新，但本机安全保存失败，请重新登录');
      });
    }).then(function (d) { delete refreshing[key]; return d; }, function (e) { delete refreshing[key]; throw e; });
    return refreshing[key];
  }

  function recoverSession(context, revision, passwordOnly) {
    if (!contextMatches(context)) return Promise.reject(switchedError());
    var key = context.id + ':' + context.generation;
    if (recovering[key]) return recovering[key];
    // A late 401 may belong to the token that another request already renewed.
    if (revision !== sessionRevision) return Promise.resolve({ password: passwordRevision === sessionRevision });
    var operation = passwordOnly ? reloginWithSavedPassword(context) : refreshToken(context).then(function () {
      return { password: false };
    }).catch(function (error) {
      if (!contextMatches(context)) throw switchedError();
      if (error.code !== 'UNAUTHORIZED') throw error;
      return reloginWithSavedPassword(context);
    });
    recovering[key] = operation.then(function (value) {
      delete recovering[key];
      return value;
    }, function (error) {
      delete recovering[key];
      throw error;
    });
    return recovering[key];
  }

  function parse(res) {
    try { return JSON.parse(res.text); } catch (e) { return null; }
  }

  // ---------- JSON API ----------
  function api(path, opts) {
    opts = opts || {};
    var context = authContext();
    var tracked = opts.trackAuth !== false && opts.auth !== false;
    var method = opts.method || 'GET';
    var url = (opts.daycard ? ORIGIN : API) + path;
    if (opts.query) {
      var qs = [];
      Object.keys(opts.query).forEach(function (k) {
        var v = opts.query[k];
        if (v === undefined || v === null || v === '') return;
        qs.push(encodeURIComponent(k) + '=' + encodeURIComponent(v));
      });
      if (qs.length) url += (url.indexOf('?') >= 0 ? '&' : '?') + qs.join('&');
    }
    var headers = { 'Accept': 'application/json', 'Accept-Language': 'zh' };
    if (path.indexOf('/admin/') !== 0 && path !== '/admin') {
      headers['X-User-UI-Request'] = '1';
    }
    var body = null;
    if (opts.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(opts.body);
    }
    if (opts.auth !== false) {
      var t = AUTH.token();
      if (t) headers['Authorization'] = 'Bearer ' + t;
    }
    if (opts.headers) Object.assign(headers, opts.headers);

    function attempt(retries, passwordAttempted) {
      var revision = sessionRevision;
      var attemptHeaders = Object.assign({}, headers);
      if (retries) attemptHeaders.Authorization = 'Bearer ' + AUTH.token();
      return request(method, url, attemptHeaders, body, opts.timeoutMs, opts.signal).then(function (res) {
        if (tracked && !contextMatches(context)) throw switchedError();
        var j = parse(res);
        if (res.status === 0) {
          var message = '网络连接失败';
          try { var errHeaders = JSON.parse(res.headers || '{}'); if (errHeaders.error) message = errHeaders.error; } catch (e) {}
          throw mkErr(0, 'NETWORK', message);
        }
        if (res.status === 401 && opts.auth !== false && opts.recoverAuth !== false && context.id) {
          if (retries >= 2 || passwordAttempted) {
            if (revision !== sessionRevision) throw expiredError();
            return AUTH.expire(context.id).then(function () { throw expiredError(); });
          }
          return recoverSession(context, revision, retries > 0).then(function (recovery) {
            if (!contextMatches(context)) throw switchedError();
            return attempt(retries + 1, recovery.password);
          });
        }
        return opts.daycard ? handleDaycard(res, j) : handle(res, j);
      });
    }
    return attempt(0);
  }

  function handle(res, j) {
    var raw = String(res.text || '').trim();
    var message = j && (j.message || j.error || j.msg || (typeof j.code === 'string' ? j.code : ''));
    if (res.status >= 400) {
      throw mkErr(res.status, j && j.code || 'HTTP_' + res.status,
        localize(message) || '服务暂不可用 (' + res.status + ')');
    }
    if (!j) {
      if (!raw) return {};
      throw mkErr(res.status, 'BAD_JSON', '接口返回无法解析：' + raw.slice(0, 200));
    }
    if (j.code === 0 || j.code === 'SUCCESS' || j.code === 200) return j.data;
    throw mkErr(res.status, j.code || 'API_ERROR', localize(message) || '请求失败');
  }

  function canvasRequest(method, path, opts) {
    opts = opts || {};
    var headers = {
      'Accept': 'application/json',
      'Accept-Language': 'zh'
    };
    if (opts.token) headers.Authorization = 'Bearer ' + opts.token;
    if (opts.headers) Object.assign(headers, opts.headers);
    if (opts.body !== undefined && opts.body !== null) {
      headers['Content-Type'] = opts.body instanceof Blob ? opts.body.type :
        (typeof opts.body === 'string' ? 'text/plain;charset=UTF-8' : 'application/json');
    }
    return request(method, CANVAS + path, headers,
      opts.body === undefined || opts.body === null ? null :
        (opts.body instanceof Blob || typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body)),
      opts.timeoutMs || 120000);
  }

  function canvasChannelHeaders(channelId, channelMode) {
    var id = channelId === undefined || channelId === null ? '' : String(channelId).trim();
    if (!id) return {};
    return channelMode === 'remote'
      ? { 'X-Model-Channel-ID': id }
      : { 'X-User-Model-Channel-ID': id };
  }

  function canvasJson(res, fallback) {
    var j = parse(res);
    if (res.status === 0) throw mkErr(0, 'NETWORK', '网络连接失败');
    if (!j) throw mkErr(res.status, 'CANVAS_RESPONSE', res.status >= 400
      ? '生图服务暂不可用 (' + res.status + ')' : (fallback || '生图服务返回不完整'));
    if (res.status >= 200 && res.status < 300 && (j.code === 0 || j.code === 'SUCCESS' || j.code === 200)) {
      return j.data;
    }
    var message = j.message || j.msg || j.error && (j.error.message || j.error) ||
      (res.status >= 400 ? '生图服务请求失败 (' + res.status + ')' : fallback || '生图服务请求失败');
    throw mkErr(res.status >= 400 ? res.status : 400, j.code || 'CANVAS_ERROR', localize(message));
  }

  function rankingsSnapshot(res) {
    if (res.status < 200 || res.status >= 300) {
      throw mkErr(res.status, 'RANKINGS_SNAPSHOT', '平台快照加载失败');
    }
    var html = String(res.text || '');
    var marker = 'const DATA = ';
    var markerAt = html.indexOf(marker);
    var start = markerAt < 0 ? -1 : html.indexOf('{', markerAt + marker.length);
    if (start < 0) throw mkErr(res.status, 'RANKINGS_SNAPSHOT', '平台快照格式已变化');
    var depth = 0, quoted = false, escaped = false, end = -1;
    for (var i = start; i < html.length; i++) {
      var ch = html.charAt(i);
      if (quoted) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') quoted = false;
      } else if (ch === '"') {
        quoted = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}' && --depth === 0) {
        end = i + 1;
        break;
      }
    }
    if (end <= start) throw mkErr(res.status, 'RANKINGS_SNAPSHOT', '平台快照格式已变化');
    var parsed;
    try {
      parsed = JSON.parse(html.slice(start, end));
    } catch (error) {
      throw mkErr(res.status, 'RANKINGS_SNAPSHOT', '平台快照解析失败');
    }
    if (!parsed || typeof parsed !== 'object') {
      throw mkErr(res.status, 'RANKINGS_SNAPSHOT', '平台快照为空');
    }
    return parsed;
  }

  var rankingsInFlight = Object.create(null);
  var rankingsSnapshotInFlight = null;
  var rankingsSnapshotCache = null;
  var keysInFlight = Object.create(null);

  function handleDaycard(res, value) {
    if (res.status < 200 || res.status >= 300) {
      var message = value && (value.error || value.message);
      throw mkErr(res.status, 'DAYCARD_HTTP_' + res.status, localize(message) || '日卡服务暂不可用 (' + res.status + ')');
    }
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.error) {
      // The site answers business rejections (余额不足, 已持有订阅 …) with HTTP 200 + {error}.
      // Those are definite answers, so mark them as final instead of leaving the payment in doubt.
      var failure = mkErr(value && value.error ? 400 : res.status, 'DAYCARD_RESPONSE',
        localize(value && value.error) || '日卡服务返回不完整');
      failure.final = true;
      throw failure;
    }
    return value;
  }

  // ---------- public ----------
  var cache = {};
  var cacheGeneration = 0;
  function cached(key, ttl, loader) {
    var hit = cache[key];
    var now = Date.now();
    if (hit && now - hit.at < ttl) return Promise.resolve(hit.value);
    var generation = cacheGeneration;
    return loader().then(function (v) {
      if (generation === cacheGeneration) cache[key] = { at: now, value: v };
      return v;
    });
  }
  function clearCache() {
    cache = {};
    cacheGeneration++;
    rankingsInFlight = Object.create(null);
    rankingsSnapshotInFlight = null;
    rankingsSnapshotCache = null;
    keysInFlight = Object.create(null);
  }

  var agreementRequest = null, agreementConsent = U.store.get('pp_login_agreement_consent', '');
  function loginAgreement() {
    if (agreementRequest) return agreementRequest;
    agreementRequest = api('/settings/public', { auth: false }).then(function (settings) {
      if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('条款配置不可用');
      if (settings.login_agreement_enabled !== true) return null;
      var documents = (Array.isArray(settings.login_agreement_documents) ? settings.login_agreement_documents : []).filter(function (doc) {
        return doc && typeof doc.title === 'string' && doc.title.trim() && /^[a-z0-9-]+$/.test(doc.id || '');
      });
      var updated = String(settings.login_agreement_updated_at || '');
      var revision = String(settings.login_agreement_revision || (updated + ':' + documents.map(function (doc) { return doc.id + ':' + doc.title; }).join('|')));
      if (!documents.length) throw new Error('站端条款未完整返回');
      return { revision: revision, updated: updated, mode: settings.login_agreement_mode, documents: documents };
    }).finally(function () { agreementRequest = null; });
    return agreementRequest;
  }

  var Api = {
    ORIGIN: ORIGIN, API: API, V1: V1, CANVAS: CANVAS, AUTH: AUTH, base: api, clearCache: clearCache,
    canvasChannelHeaders: canvasChannelHeaders,
    settings: function () { return cached('settings', 5 * 60e3, function () { return api('/settings/public', { auth: false }); }); },
    loginAgreement: loginAgreement,
    hasLoginAgreement: function (agreement) { return !agreement || agreementConsent === agreement.revision; },
    acceptLoginAgreement: function (agreement) {
      if (!agreement || !agreement.revision) return;
      agreementConsent = agreement.revision;
      U.store.set('pp_login_agreement_consent', agreementConsent);
    },
    requireLoginAgreement: function () {
      return loginAgreement().then(function (agreement) {
        if (!Api.hasLoginAgreement(agreement)) {
          var error = mkErr(0, 'LOGIN_AGREEMENT_REQUIRED', '请先确认最新版服务条款');
          error.agreement = agreement;
          throw error;
        }
        return agreement;
      });
    },
    plaza: function (force) {
      if (force) {
        delete cache.plaza;
        return api('/model-plaza').then(function (value) { cache.plaza = { at: Date.now(), value: value }; return value; });
      }
      return cached('plaza', 10 * 60e3, function () { return api('/model-plaza'); });
    },
    channelStatus: function () {
      return settlePreload(request('GET', ORIGIN + '/api/public/channel-status', { 'Accept': 'application/json' })).then(function (res) {
        var data = parse(res);
        if (res.status < 200 || res.status >= 300 || !data || !Array.isArray(data.items)) {
          throw mkErr(res.status, 'CHANNEL_STATUS', '渠道状态加载失败，请稍后重试');
        }
        return data;
      });
    },
    rankings: function (period, step) {
      if (['today', 'week', 'month', 'year', 'rt'].indexOf(period) < 0) period = 'today';
      if (['10s', '1m', '5m'].indexOf(step) < 0) step = '';
      var url = ORIGIN + '/api/rankings?period=' + encodeURIComponent(period) +
        (period === 'rt' && step ? '&step=' + encodeURIComponent(step) : '');
      var key = period + ':' + (period === 'rt' ? step : '');
      if (rankingsInFlight[key]) return rankingsInFlight[key];
      var task = request('GET', url, { 'Accept': 'application/json' }, null, RANKINGS_TIMEOUT_MS).then(function (res) {
        var data = parse(res);
        if (res.status < 200 || res.status >= 300 || !data || !Array.isArray(data.labels) || !data.summary) {
          throw mkErr(res.status, 'RANKINGS', '平台数据加载失败，请稍后重试');
        }
        return data;
      });
      rankingsInFlight[key] = task.then(function (data) {
        delete rankingsInFlight[key];
        return data;
      }, function (error) {
        delete rankingsInFlight[key];
        throw error;
      });
      return rankingsInFlight[key];
    },
    rankingsCached: function (period, step) {
      if (['today', 'week', 'month', 'year', 'rt'].indexOf(period) < 0) period = 'today';
      if (['10s', '1m', '5m'].indexOf(step) < 0) step = '';
      var key = period + ':' + (period === 'rt' ? step : '');
      return rankingsInFlight[key] || null;
    },
    rankingsSnapshot: function (period) {
      function pick(snapshots) {
        var data = snapshots && snapshots[period];
        if (!data || !Array.isArray(data.labels) || !data.summary) {
          throw mkErr(0, 'RANKINGS_SNAPSHOT', '所选周期暂无站点快照');
        }
        return data;
      }
      if (rankingsSnapshotCache &&
          Date.now() - rankingsSnapshotCache.at < RANKINGS_SNAPSHOT_TTL_MS) {
        return Promise.resolve(rankingsSnapshotCache.value).then(pick);
      }
      if (rankingsSnapshotInFlight) return rankingsSnapshotInFlight.then(pick);
      var now = Date.now();
      var task = request('GET', RANKINGS_PAGE, {
        'Accept': 'text/html',
        'Accept-Language': 'zh'
      }, null, RANKINGS_TIMEOUT_MS).then(rankingsSnapshot);
      rankingsSnapshotInFlight = task.then(function (snapshots) {
        rankingsSnapshotCache = { at: now, value: snapshots };
        rankingsSnapshotInFlight = null;
        return snapshots;
      }, function (error) {
        rankingsSnapshotInFlight = null;
        throw error;
      });
      return rankingsSnapshotInFlight.then(pick);
    },
    // Stable-content fingerprint used by the live refresh layer to
    // announce newly published model groups without polling the whole plaza.
    modelPlazaVersion: function () { return Api.plaza(true).then(function (plaza) {
      var raw = plaza && typeof plaza === 'object' ? plaza : {};
      var stamp = raw.updated_at || raw.updatedAt || raw.version;
      if (stamp) return String(stamp);
      return JSON.stringify((raw.groups || []).map(function (group) {
        return [group.id, group.name, group.platform, group.subscription_type || '', (group.models || []).map(function (model) {
          return model && (model.name || model.id);
        }).filter(Boolean).sort().join(',')].join(':');
      }).sort());
    }); },
    announcements: function () {
      if (!AUTH.isLogged()) return Promise.resolve([]);
      return api('/announcements');
    },
    locale: function () { return api('/locale/default', { auth: false }).catch(function () { return { locale: 'zh' }; }); },

    login: function (email, password, extra, rememberPassword) {
      var body = Object.assign({ email: email, password: password }, extra || {});
      var context = authContext();
      return Api.requireLoginAgreement().then(function () {
        if (!contextMatches(context)) throw switchedError();
        return api('/auth/login', { method: 'POST', body: body, auth: false, trackAuth: false });
      }).then(function (d) {
        if (!contextMatches(context)) throw switchedError();
        return AUTH.commit(d, email, { rememberPassword: !!rememberPassword, password: password }).then(function (saved) { return { data: d, saved: saved }; });
      }).then(function (result) {
        clearCache();
        return result;
      });
    },
    login2fa: function (payload, rememberPassword) {
      var context = authContext();
      return Api.requireLoginAgreement().then(function () {
        if (!contextMatches(context)) throw switchedError();
        return api('/auth/login/2fa', { method: 'POST', body: payload, auth: false, trackAuth: false });
      }).then(function (d) {
        if (!contextMatches(context)) throw switchedError();
        return AUTH.commit(d, payload.email, { rememberPassword: !!rememberPassword, password: payload.password })
          .then(function (saved) { clearCache(); return { data: d, saved: saved }; });
      });
    },
    register: function (payload) {
      var context = authContext();
      return api('/auth/register', { method: 'POST', body: payload, auth: false, trackAuth: false }).then(function (d) {
        if (!contextMatches(context)) throw switchedError();
        return AUTH.commit(d, payload.email).then(function (saved) { clearCache(); return { data: d, saved: saved }; });
      });
    },
    sendCode: function (payload) {
      return api('/auth/send-verify-code', { method: 'POST', body: payload, auth: false });
    },
    forgot: function (payload) {
      return api('/auth/forgot-password', { method: 'POST', body: payload, auth: false });
    },
    reset: function (payload) {
      return api('/auth/reset-password', { method: 'POST', body: payload, auth: false });
    },
    me: function (options) {
      var context = authContext();
      return api('/auth/me').then(function (d) {
        if (!contextMatches(context)) throw switchedError();
        var u = d && d.user ? d.user : d;
        if (options && options.balanceOnly) {
          var merged = Object.assign({}, AUTH.user() || {}, u);
          return AUTH.setUser(merged, context).then(function () { return merged; });
        }
        return AUTH.setUser(u, context).then(function () { return u; });
      });
    },
    logout: function () {
      var context = authContext();
      var remote = api('/auth/logout', {
        method: 'POST', trackAuth: false, recoverAuth: false, timeoutMs: 12000
      }).then(function () {
        return { confirmed: true, error: null };
      }, function (error) {
        return { confirmed: false, error: error };
      });
      var local = AUTH.expire(context.id, 'logout').then(function (saved) {
        return { saved: !!saved, error: null };
      }, function (error) {
        return { saved: false, error: error };
      });
      return Promise.all([remote, local]).then(function (results) {
        var remoteResult = results[0];
        var localResult = results[1];
        return {
          saved: localResult.saved,
          loggedOut: localResult.saved,
          remote: remoteResult.confirmed ? 'confirmed' : 'unconfirmed',
          remoteError: remoteResult.error ? (remoteResult.error.message || String(remoteResult.error)) : '',
          error: localResult.error || null
        };
      });
    },

    keys: function (page, size, filters) {
      var query = Object.assign({ page: page || 1, page_size: size || 50 }, filters || {});
      var key = (AUTH.currentId() || 'guest') + ':' + JSON.stringify(query);
      if (keysInFlight[key]) return keysInFlight[key];
      var task = api('/keys', { query: query });
      keysInFlight[key] = task.then(function (data) {
        delete keysInFlight[key];
        return data;
      }, function (error) {
        delete keysInFlight[key];
        throw error;
      });
      return keysInFlight[key];
    },
    keyCreate: function (payload) { return api('/keys', { method: 'POST', body: payload }); },
    keyUpdate: function (id, payload) { return api('/keys/' + id, { method: 'PUT', body: payload }); },
    keyDelete: function (id) { return api('/keys/' + id, { method: 'DELETE' }); },
    groups: function () { return api('/groups/available'); },

    usageStats: function (query) { return api('/usage/stats', { query: query }); },
    usageDashboard: function () { return api('/usage/dashboard/stats'); },
    usageTrend: function (query) { return api('/usage/dashboard/trend', { query: query }); },
    usageModels: function (query) { return api('/usage/dashboard/models', { query: query }); },
    platformQuotas: function () { return api('/user/platform-quotas'); },
    usageLogs: function (query) { return api('/usage', { query: query }); },
    usageErrors: function (query) { return api('/usage/errors', { query: query }); },
    usageDetail: function (id, error) { return api('/usage/' + (error ? 'errors/' : '') + encodeURIComponent(id)); },

    profileUpdate: function (payload) { return api('/user', { method: 'PUT', body: payload }); },
    changePassword: function (oldP, newP) {
      var context = authContext();
      return api('/user/password', { method: 'PUT', body: { old_password: oldP, new_password: newP } }).then(function (result) {
        return AUTH.updateRememberedPassword(newP, context).then(function () { return result; });
      });
    },
    aff: function () { return api('/user/aff'); },
    affTransfer: function () { return api('/user/aff/transfer', { method: 'POST' }); },

    redeemHistory: function () { return api('/redeem/history'); },
    redeem: function (code) { return api('/redeem', { method: 'POST', body: { code: code } }); },

    paymentConfig: function () { return api('/payment/config'); },
    paymentPlans: function () { return api('/payment/plans'); },
    paymentInfo: function () { return api('/payment/checkout-info'); },
    paymentLimits: function () { return api('/payment/limits'); },
    createOrder: function (payload) { return api('/payment/orders', { method: 'POST', body: payload }); },
    myOrders: function (query) { return api('/payment/orders/my', { query: query }); },
    paymentOrder: function (id) { return api('/payment/orders/' + encodeURIComponent(id)); },
    cancelOrder: function (id) { return api('/payment/orders/' + encodeURIComponent(id) + '/cancel', { method: 'POST' }); },
    verifyOrder: function (outTradeNo) { return api('/payment/orders/verify', { method: 'POST', body: { out_trade_no: outTradeNo } }); },
    daycardInfo: function (groupId) {
      return api('/api/daycard/info', { daycard: true, query: groupId === undefined || groupId === null ? null : { group_id: groupId } });
    },
    daycardBuy: function (groupId) {
      return api('/api/daycard/buy', { method: 'POST', daycard: true,
        body: groupId === undefined || groupId === null ? {} : { group_id: Number(groupId) } });
    },

    subscriptions: function () { return api('/subscriptions/active'); },
    // ---- raw OpenAI-compatible calls (used by chat fallbacks & images) ----
    v1Post: function (path, key, payload, timeoutMs, signal) {
      var requestPromise = request('POST', V1 + path, {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'Accept-Language': 'zh',
        'X-User-UI-Request': '1',
        'Authorization': 'Bearer ' + key
      }, JSON.stringify(payload), timeoutMs || 120000, signal);
      var transportPromise = requestPromise.then(function (res) {
        var j = parse(res);
        if (res.status >= 400) throw mkErr(res.status, 'HTTP_' + res.status, readError(j, res.text));
        if (!j) throw mkErr(res.status, 'BAD_JSON', '接口返回无法解析：' + String(res.text || '').slice(0, 200));
        if (j.error && !j.choices && !j.data) throw mkErr(res.status, 'API_ERROR', readError(j, res.text));
        return j;
      });
      transportPromise.abort = function () {
        if (requestPromise && typeof requestPromise.abort === 'function') requestPromise.abort();
      };
      return transportPromise;
    },
    chatOnce: function (key, payload, options) {
      var body = Object.assign({}, payload);
      body.stream = false;
      return Api.v1Post('/chat/completions', key, body, 150000, options && options.signal);
    },
    generateImage: function (key, payload) {
      return Api.v1Post('/images/generations', key, payload, 180000);
    },
    modelsWithKey: function (key) {
      return request('GET', V1 + '/models', {
        'Authorization': 'Bearer ' + key, 'Accept': 'application/json',
        'Accept-Language': 'zh', 'X-User-UI-Request': '1'
      }, null)
        .then(function (res) {
          var j = parse(res);
          var message = j && (
            typeof j.error === 'string' ? j.error :
              j.error && (j.error.message || j.error.msg || j.error.code) ||
              j.message || j.msg || ''
          );
          if (!j || res.status >= 400) throw mkErr(res.status, 'MODELS', localize(message) || '无法获取模型列表');
          if (Array.isArray(j)) return j;
          if (Array.isArray(j.data)) return j.data;
          if (Array.isArray(j.models)) return j;
          throw mkErr(res.status, 'MODELS', localize(message) || '接口未返回有效模型列表');
        });
    },

    // ---- Canvas image generation ----
    // Production keeps the implementation but blocks every Canvas entry point.
    // The local preview override exists only to cover the preserved code.
    imageWorkbenchEnabled: !!(global.PpFeatures && global.PpFeatures.imageWorkbench),
    canvasConfig: function () {
      if (!Api.imageWorkbenchEnabled) return Promise.reject(mkErr(0, 'IMAGE_DISABLED', '生图工作台暂未开放'));
      return settlePreload(canvasRequest('GET', '/api/settings', { timeoutMs: 30000 }))
        .then(function (res) { return canvasJson(res, '生图配置加载失败'); });
    },
    canvasAuthMe: function (jwt) {
      if (!Api.imageWorkbenchEnabled) return Promise.reject(mkErr(0, 'IMAGE_DISABLED', '生图工作台暂未开放'));
      return settlePreload(canvasRequest('GET', '/api/auth/me', {
        token: jwt, timeoutMs: 30000
      })).then(function (res) {
        var j = parse(res);
        if (res.status === 0) throw mkErr(0, 'NETWORK', '网络连接失败');
        if (!j || res.status >= 400) throw mkErr(res.status, 'CANVAS_AUTH',
          localize(j && (j.msg || j.message)) || '生图账号验证失败');
        return j.data || j.user || j;
      });
    },
    canvasUserConfig: function (jwt) {
      if (!Api.imageWorkbenchEnabled) return Promise.reject(mkErr(0, 'IMAGE_DISABLED', '生图工作台暂未开放'));
      return settlePreload(canvasRequest('GET', '/api/v1/user-config', {
        token: jwt, timeoutMs: 30000,
        headers: { 'X-User-UI-Request': '1' }
      })).then(function (res) { return canvasJson(res, '生图账号配置加载失败'); });
    },
    canvasPrompts: function (page, size, category) {
      if (!Api.imageWorkbenchEnabled) return Promise.reject(mkErr(0, 'IMAGE_DISABLED', '生图工作台暂未开放'));
      var query = ['page=' + encodeURIComponent(page || 1), 'pageSize=' + encodeURIComponent(size || 8)];
      if (category) query.push('category=' + encodeURIComponent(category));
      return settlePreload(canvasRequest('GET', '/api/prompts?' + query.join('&'), { timeoutMs: 30000 }))
        .then(function (res) { return canvasJson(res, '提示词加载失败'); });
    },
    canvasExchange: function () {
      if (!Api.imageWorkbenchEnabled) return Promise.reject(mkErr(0, 'IMAGE_DISABLED', '生图工作台暂未开放'));
      var token = AUTH.token();
      if (!token) return Promise.reject(mkErr(401, 'UNAUTHORIZED', '请先登录后再使用生图'));
      return settlePreload(canvasRequest('POST', '/sso/api', {
        body: { token: token }, timeoutMs: 30000
      })).then(function (res) {
        var j = parse(res);
        if (res.status === 0) throw mkErr(0, 'NETWORK', '网络连接失败');
        if (!j || !j.ok || !j.jwt) {
          throw mkErr(res.status >= 400 ? res.status : 401, 'CANVAS_AUTH',
            localize(j && j.msg) || '生图登录状态同步失败，请重新登录');
        }
        return String(j.jwt);
      });
    },
    canvasCreateTask: function (jwt, body, channelId, channelMode) {
      if (!Api.imageWorkbenchEnabled) return Promise.reject(mkErr(0, 'IMAGE_DISABLED', '生图工作台暂未开放'));
      channelId = body && body.channelId || channelId;
      return settlePreload(canvasRequest('POST', '/api/v1/canvas/image-tasks', {
        token: jwt, body: body, timeoutMs: 180000,
        headers: canvasChannelHeaders(channelId, channelMode)
      })).then(function (res) { return canvasJson(res, '生图任务提交失败'); });
    },
    canvasEdit: function (jwt, payload, image, channelId, channelMode) {
      if (!Api.imageWorkbenchEnabled) return Promise.reject(mkErr(0, 'IMAGE_DISABLED', '生图工作台暂未开放'));
      channelId = payload && payload.channelId || channelId;
      var clientTaskId = payload && payload.clientTaskId || '';
      var fields = {
        _canvas_endpoint: '/images/edits',
        _canvas_source: 'canvas',
        _canvas_node_id: '',
        _canvas_source_id: '',
        _canvas_task_id: typeof clientTaskId === 'string' ? clientTaskId : '',
        _canvas_prompt: payload.prompt,
        model: payload.request && payload.request.model || payload.model,
        prompt: payload.prompt,
        n: String(payload.request && payload.request.n || payload.n || 1),
        size: payload.request && payload.request.size || payload.size || '1024x1024'
      };
      var quality = payload.request && payload.request.quality || payload.quality;
      if (quality && quality !== 'auto') fields.quality = quality;
      if (channelId) fields._canvas_channel_id = channelId;
      var headers = Object.assign({
        'Accept': 'application/json',
        'Authorization': 'Bearer ' + jwt,
        'X-User-UI-Request': '1'
      }, canvasChannelHeaders(channelId, channelMode));
      if (global.Native && global.Native.canvasUpload) {
        return settlePreload(nativeCanvasUpload(CANVAS + '/api/v1/canvas/image-tasks', headers, fields, image, 180000))
          .then(function (res) { return canvasJson(res, '参考图任务提交失败'); });
      }
      var form = new FormData();
      Object.keys(fields).forEach(function (key) { form.append(key, fields[key]); });
      var bytes;
      try {
        var raw = String(image.dataUrl || '').split(',')[1] || image.base64 || '';
        var bin = atob(raw);
        bytes = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      } catch (e) {
        return Promise.reject(mkErr(0, 'IMAGE', '参考图读取失败'));
      }
      form.append('image', new Blob([bytes], { type: image.mime }), image.name || 'reference');
      var target = browserUrl(CANVAS + '/api/v1/canvas/image-tasks');
      var requestHeaders = Object.assign({}, headers);
      delete requestHeaders['Content-Type'];
      if (target !== CANVAS + '/api/v1/canvas/image-tasks') requestHeaders['X-Pp-Preview'] = '1';
      return fetch(target, { method: 'POST', headers: requestHeaders, body: form })
        .then(function (r) {
          return r.text().then(function (text) {
            return canvasJson({ status: r.status, text: text }, '参考图任务提交失败');
          });
        });
    },
    canvasTaskStatus: function (jwt, ids, channelId, channelMode) {
      if (!Api.imageWorkbenchEnabled) return Promise.reject(mkErr(0, 'IMAGE_DISABLED', '生图工作台暂未开放'));
      var list = (ids || []).map(String).filter(Boolean);
      if (!list.length) return Promise.resolve([]);
      return settlePreload(canvasRequest('POST', '/api/v1/canvas/image-tasks/status', {
        token: jwt, body: { ids: list }, timeoutMs: 30000,
        headers: canvasChannelHeaders(channelId, channelMode)
      })).then(function (res) {
        var value = canvasJson(res, '生图进度查询失败');
        return Array.isArray(value) ? value : [];
      });
    },
    canvasTasks: function (jwt, channelId, channelMode) {
      if (!Api.imageWorkbenchEnabled) return Promise.reject(mkErr(0, 'IMAGE_DISABLED', '生图工作台暂未开放'));
      return settlePreload(canvasRequest('GET',
        '/api/v1/canvas/image-tasks?source=canvas&source=image-workbench&source=workflow', {
          token: jwt, timeoutMs: 30000,
          headers: canvasChannelHeaders(channelId, channelMode)
        })).then(function (res) {
        var value = canvasJson(res, '生图历史加载失败');
        return Array.isArray(value) ? value : [];
      });
    },
    canvasDeleteTask: function (jwt, id, channelId, channelMode) {
      if (!Api.imageWorkbenchEnabled) return Promise.reject(mkErr(0, 'IMAGE_DISABLED', '生图工作台暂未开放'));
      return settlePreload(canvasRequest('DELETE',
        '/api/v1/canvas/image-tasks/' + encodeURIComponent(id), {
          token: jwt, timeoutMs: 30000,
          headers: canvasChannelHeaders(channelId, channelMode)
        })).then(function (res) { return canvasJson(res, '删除生图记录失败'); });
    }
  };

  // ---------- streaming (chat completions) ----------
  // Native bridge pushes base64 lines. Falls back to fetch streaming in browsers.
  function chatStream(payload, key, handlers) {
    handlers = handlers || {};
    var lifecycle = null;
    var watchdog = 0;
    var ctrl = null;
    var reader = null;
    var idleMs = Math.max(10000, Number(handlers.idleTimeoutMs) || 90000);
    var finished = false;

    function stopTransport() {
      try {
        if (global.Native && global.Native.stream) global.Native.abort(id);
        else if (ctrl) ctrl.abort();
      } catch (e) {}
      var activeReader = reader;
      reader = null;
      if (activeReader) {
        try {
          var cancelled = activeReader.cancel();
          if (cancelled && typeof cancelled.catch === 'function') cancelled.catch(function () {});
        } catch (e) {}
        try { activeReader.releaseLock(); } catch (e) {}
      }
      delete streams[id];
    }

    function armWatchdog() {
      if (finished || idleMs <= 0) return;
      clearTimeout(watchdog);
      watchdog = setTimeout(function () {
        if (finished) return;
        finished = true;
        stopTransport();
        if (handlers.onError) handlers.onError('流式响应超时，请重试', 0);
      }, idleMs);
    }

    function settle(kind, value) {
      if (finished) return;
      if (kind === 'error') {
        finished = true;
        clearTimeout(watchdog);
        stopTransport();
        if (handlers.onError) handlers.onError(value && value.message || value || '请求失败', value && value.status);
        return;
      }
      finished = true;
      clearTimeout(watchdog);
      stopTransport();
      if (kind === 'done' && handlers.onDone) handlers.onDone();
    }

    var id = 's' + (++seq);
    var headers = {
      'Content-Type': 'application/json',
      'Accept': 'text/event-stream',
      'Accept-Language': 'zh',
      'X-User-UI-Request': '1',
      'Authorization': 'Bearer ' + key
    };
    var parser = makeSseParser({
      onEvent: function (value) {
        if (finished) return;
        armWatchdog();
        if (handlers.onEvent) handlers.onEvent(value);
      },
      onDone: function () { settle('done'); },
      onError: function (message, status) { settle('error', { message: message, status: status }); }
    });
    streams[id] = parser;
    lifecycle = {
      abort: function () {
        finished = true;
        clearTimeout(watchdog);
        stopTransport();
      }
    };
    armWatchdog();

    if (!(global.Native && global.Native.stream)) {
      // browser fallback
      ctrl = new AbortController();
      var streamUrl = browserUrl(V1 + '/chat/completions');
      if (streamUrl !== V1 + '/chat/completions') headers['X-Pp-Preview'] = '1';
      fetch(streamUrl, {
        method: 'POST', headers: headers, body: JSON.stringify(payload), signal: ctrl.signal
      }).then(function (r) {
        if (finished) return;
        if (!r.ok) {
          return r.text().then(function (t) {
            parser.error(t || ('HTTP ' + r.status), r.status);
          });
        }
        if (!r.body) throw new Error('接口未返回流式内容');
        reader = r.body.getReader();
        var dec2 = new TextDecoder();
        function pump() {
          var activeReader = reader;
          if (finished || !activeReader) return Promise.resolve();
          return activeReader.read().then(function (res) {
            if (finished) return;
            if (res.done) { parser.push(dec2.decode()); parser.end(); return; }
            var chunk = dec2.decode(res.value, { stream: true });
            parser.push(chunk);
            if (finished) return;
            return pump();
          });
        }
        return pump();
      }).catch(function (e) {
        if (!finished && e.name !== 'AbortError' && e.code !== 'ABORTED') parser.error(e.message);
      })
        .then(function () { delete streams[id]; });
      return {
        abort: function () {
          try { ctrl.abort(); } catch (e) {}
          if (lifecycle && lifecycle.abort) lifecycle.abort();
        }
      };
    }

    global.Native.stream(id, 'POST', V1 + '/chat/completions', JSON.stringify(headers), JSON.stringify(payload));
    return lifecycle;
  }

  function makeSseParser(h) {
    var maxEventChars = Number(global.__PP_SSE_MAX_EVENT_CHARS) > 0
      ? Number(global.__PP_SSE_MAX_EVENT_CHARS) : 1048576;
    var maxTotalChars = Number(global.__PP_SSE_MAX_TOTAL_CHARS) > 0
      ? Number(global.__PP_SSE_MAX_TOTAL_CHARS) : 16777216;
    var buffer = '', dataLines = [], eventChars = 0, totalChars = 0;
    var finished = false, doneSeen = false;

    function fail(message) {
      if (finished) return;
      finished = true;
      if (h.onError) h.onError(message, 0);
    }

    function finish() {
      if (finished) return;
      finished = true;
      if (!doneSeen) {
        if (h.onError) h.onError('流式响应中断，请重试', 0);
        return;
      }
      if (h.onDone) h.onDone();
    }

    function dispatch() {
      if (finished || !dataLines.length) return;
      var data = dataLines.join('\n');
      dataLines = [];
      eventChars = 0;
      if (!data) return;
      if (data.trim() === '[DONE]') {
        doneSeen = true;
        finish();
        return;
      }
      try {
        var value = JSON.parse(data);
      } catch (e) {
        fail('流式响应格式无效，请重试');
        return;
      }
      if (h.onEvent) h.onEvent(value);
    }

    function line(text) {
      if (finished) return;
      if (!text) {
        dispatch();
        return;
      }
      if (text.charAt(0) === ':') return;
      var colon = text.indexOf(':');
      var field = colon < 0 ? text : text.slice(0, colon);
      if (field !== 'data') return;
      var value = colon < 0 ? '' : text.slice(colon + 1);
      if (value.charAt(0) === ' ') value = value.slice(1);
      eventChars += value.length + (dataLines.length ? 1 : 0);
      if (eventChars > maxEventChars) {
        fail('单个流式响应事件过大，已停止接收');
        return;
      }
      dataLines.push(value);
    }

    function drain(final) {
      while (!finished) {
        var lf = buffer.indexOf('\n');
        var cr = buffer.indexOf('\r');
        var index = lf < 0 ? cr : (cr < 0 || lf < cr ? lf : cr);
        if (index < 0) break;
        if (buffer.charAt(index) === '\r' && index + 1 === buffer.length && !final) break;
        var width = buffer.charAt(index) === '\r' && buffer.charAt(index + 1) === '\n' ? 2 : 1;
        var text = buffer.slice(0, index);
        buffer = buffer.slice(index + width);
        line(text);
      }
      if (!finished && buffer.length + eventChars > maxEventChars) {
        fail('单个流式响应事件过大，已停止接收');
      }
    }

    return {
      push: function (chunk) {
        if (finished) return;
        var text = String(chunk || '');
        totalChars += text.length;
        if (totalChars > maxTotalChars) {
          fail('流式响应累计内容过大，已停止接收');
          return;
        }
        buffer += text;
        drain(false);
      },
      end: function () {
        if (finished) return;
        drain(true);
        if (finished) return;
        if (buffer) {
          var rest = buffer;
          buffer = '';
          line(rest);
        }
        if (!finished) dispatch();
        if (!finished) finish();
      },
      error: function (msg, status) {
        if (finished) return;
        finished = true;
        if (h.onError) h.onError(msg, status);
      }
    };
  }

  global.__nativeHttp = function (id, status, b64, headers) {
    var cb = pending[id];
    if (!cb) return;
    var text = '';
    try { text = b64 ? dec(b64) : ''; } catch (e) {}
    cb(status, text, headers);
  };

  global.__nativeChunk = function (id, b64) {
    var s = streams[id];
    if (!s) return;
    var line;
    try { line = dec(b64); } catch (e) { return; }
    s.push(line + '\n');
  };

  global.__nativeEnd = function (id, err, status) {
    var s = streams[id];
    if (!s) return;
    delete streams[id];
    if (err) {
      var msg = err;
      try {
        var j = JSON.parse(err);
        if (j && (j.message || j.error)) msg = (j.error && j.error.message) || j.message;
      } catch (e) {}
      s.error(typeof msg === 'string' ? localize(msg) : '请求失败', status);
    } else {
      s.end();
    }
  };

  Api.chatStream = chatStream;
  function readError(j, raw) {
    var msg = '';
    if (j) {
      if (j.error) msg = typeof j.error === 'string' ? j.error : (j.error.message || j.error.msg || j.error.code || '');
      else msg = j.message || j.msg || '';
    }
    if (!msg) msg = String(raw || '').trim().slice(0, 300);
    return localize(msg) || ('请求失败 (' + (raw || '').slice(0, 80) + ')');
  }

  global.Api = Api;
  global.Api.dec = dec;
})(window);
