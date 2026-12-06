/* Chat persistence and message-tree operations. */
(function (global) {
  'use strict';

  var U = global.U;
  var STORE = 'chat_store_v2';
  var LEGACY_STORE = 'chat_messages';
  var LEGACY_OWNER = 'chat_legacy_owner';
  var MAX_SESSIONS = 30;
  var MAX_IMPORT_SESSIONS = 30;
  var RECOVERY_STORE = STORE + '_recovery';
  var COMPACT_SESSIONS = 6;
  var COMPACT_NODES = 12;

  function now() { return Date.now(); }
  function uid(prefix) {
    return (prefix || 'c') + now().toString(36) + Math.random().toString(36).slice(2, 8);
  }
  function clone(value) { return JSON.parse(JSON.stringify(value)); }
  function textOfContent(value) {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) {
      return value.map(function (part) {
        if (typeof part === 'string') return part;
        return part && (part.text || part.content || '') || '';
      }).join('');
    }
    return value == null ? '' : String(value);
  }
  function compact(value, max) {
    return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max || 120);
  }
  function messageText(message) {
    if (!message) return '';
    return textOfContent(message.content) || message.image || '';
  }
  function messageRole(message) {
    if (message && (message.role === 'user' || message.role === 'assistant' || message.role === 'system')) return message.role;
    return 'assistant';
  }
  function selected(node) {
    if (!node || !Array.isArray(node.messages) || !node.messages.length) return null;
    node.selectIndex = Math.max(0, Math.min(node.messages.length - 1, Number(node.selectIndex) || 0));
    return node.messages[node.selectIndex] || node.messages[0];
  }
  function flattenMessages(session) {
    var out = [];
    (session && session.nodes || []).forEach(function (node) {
      var message = selected(node);
      if (message) out.push(message);
    });
    return out;
  }

  function normalizeSettings(raw) {
    var old = raw || {};
    var maxContext = Number(old.maxContext);
    return {
      systemPrompt: String(old.systemPrompt || ''),
      temperature: old.temperature === null || old.temperature === undefined || old.temperature === ''
        ? null : Math.max(0, Math.min(2, Number(old.temperature))),
      maxTokens: old.maxTokens === null || old.maxTokens === undefined || old.maxTokens === ''
        ? null : Math.max(1, Math.floor(Number(old.maxTokens))),
      maxContext: maxContext > 0 ? Math.max(2, Math.floor(maxContext)) : 40
    };
  }

  function normalizeMessage(raw, fallbackRole) {
    if (!raw || typeof raw !== 'object') return null;
    var role = messageRole(raw.role ? raw : { role: fallbackRole });
    var message = {
      id: raw.id || uid('m'),
      role: role,
      content: textOfContent(raw.content),
      reasoning: String(raw.reasoning || raw.reasoning_content || ''),
      image: String(raw.image || ''),
      error: raw.error ? String(raw.error) : '',
      detail: raw.detail ? String(raw.detail) : '',
      pending: !!raw.pending,
      stopped: !!raw.stopped,
      favorite: !!raw.favorite,
      imageUrls: Array.isArray(raw.imageUrls) ? raw.imageUrls.filter(Boolean).map(String).slice(0, 8) : [],
      imageTaskIds: Array.isArray(raw.imageTaskIds) ? raw.imageTaskIds.filter(Boolean).map(String).slice(0, 8) : [],
      imageResults: Array.isArray(raw.imageResults) ? raw.imageResults.slice(0, 4).map(function (item) {
        return {
          taskId: String(item && item.taskId || ''),
          clientTaskId: String(item && item.clientTaskId || ''),
          url: String(item && item.url || ''),
          status: String(item && item.status || 'queued'),
          error: String(item && item.error || '')
        };
      }) : [],
      imagePrompt: String(raw.imagePrompt || ''),
      imageSource: String(raw.imageSource || ''),
      imageSize: String(raw.imageSize || ''),
      imageQuality: String(raw.imageQuality || ''),
      imageCount: Math.max(0, Math.min(4, Math.floor(Number(raw.imageCount) || 0))),
      model: String(raw.model || ''),
      imageModel: String(raw.imageModel || ''),
      keyName: String(raw.keyName || ''),
      usage: raw.usage && typeof raw.usage === 'object' ? clone(raw.usage) : null,
      createdAt: Number(raw.createdAt) || now(),
      finishedAt: Number(raw.finishedAt) || 0,
      runId: String(raw.runId || ''),
      pendingSince: Number(raw.pendingSince) || (raw.pending ? (Number(raw.createdAt) || now()) : 0),
      recovery: String(raw.recovery || '')
    };
    if (!message.content && !message.image && !message.error && !message.pending && !message.reasoning) {
      message.content = '';
    }
    return message;
  }

  function nodeFromMessage(message) {
    return { id: uid('n'), messages: [message], selectIndex: 0 };
  }

  // Pair a user message with the following assistant answer. Consecutive
  // assistant messages are grouped as alternate answers to the same prompt.
  function nodesFromLegacy(messages) {
    var nodes = [];
    (messages || []).forEach(function (raw) {
      var message = normalizeMessage(raw, 'assistant');
      if (!message) return;
      var last = nodes[nodes.length - 1];
      if (message.role === 'assistant') {
        if (last && last._assistant && selected(last).role === 'assistant') {
          last.messages.push(message);
          last.selectIndex = last.messages.length - 1;
          return;
        }
        nodes.push({ id: uid('n'), messages: [message], selectIndex: 0, _assistant: true });
        return;
      }
      nodes.push(nodeFromMessage(message));
    });
    return nodes.map(function (node) {
      delete node._assistant;
      return node;
    });
  }

  function normalizeNode(raw, fallbackRole) {
    if (!raw) return null;
    if (Array.isArray(raw.messages)) {
      var group = raw.messages.map(function (message) { return normalizeMessage(message, fallbackRole); }).filter(Boolean);
      if (!group.length) return null;
      return {
        id: raw.id || uid('n'),
        messages: group,
        selectIndex: Math.max(0, Math.min(group.length - 1, Number(raw.selectIndex) || 0))
      };
    }
    var message = normalizeMessage(raw, fallbackRole);
    return message ? nodeFromMessage(message) : null;
  }

  function normalizeSession(raw, model, keyId) {
    var session = raw || {};
    var nodes = Array.isArray(session.nodes)
      ? session.nodes.map(function (node) { return normalizeNode(node, 'assistant'); }).filter(Boolean)
      : nodesFromLegacy(session.messages);
    return {
      id: session.id || uid('c'),
      title: String(session.title || '新对话'),
      nodes: nodes,
      model: String(session.model || model || ''),
      keyId: session.keyId || keyId || 0,
      pinned: !!session.pinned,
      favorite: !!session.favorite,
      draft: String(session.draft || ''),
      settings: normalizeSettings(session.settings),
      createdAt: Number(session.createdAt) || now(),
      updatedAt: Number(session.updatedAt) || now()
    };
  }

  function recoverPending(session) {
    var changed = false;
    ((session && session.nodes) || []).forEach(function (node) {
      (node.messages || []).forEach(function (message) {
        if (!message || message.role !== 'assistant' || !message.pending) return;
        var hasPartial = message.content || message.reasoning || message.image;
        if (!message.pendingSince) message.pendingSince = message.createdAt || now();
        message.pending = false;
        message.stopped = true;
        message.finishedAt = now();
        message.runId = '';
        message.recovery = 'manual-only';
        message.error = hasPartial ?
          '响应已中断，已保留部分内容；未自动续传，可检查计费状态后手动重试' :
          '生成已中断；未自动续传，可检查计费状态后手动重试';
        changed = true;
      });
    });
    return changed;
  }

  function makeSession(model, keyId) {
    return normalizeSession({ model: model, keyId: keyId }, model, keyId);
  }

  function titleOf(session) {
    var first = flattenMessages(session).filter(function (message) {
      return message.role === 'user' && compact(message.content, 80);
    })[0];
    return first ? compact(first.content, 22) || '新对话' : '新对话';
  }

  function hydrateSession(session) {
    if (!session) return session;
    session.nodes = Array.isArray(session.nodes) ? session.nodes : [];
    Object.defineProperty(session, 'messages', {
      configurable: true,
      enumerable: false,
      get: function () { return flattenMessages(session); },
      set: function (messages) {
        session.nodes = nodesFromLegacy(Array.isArray(messages) ? messages : []);
      }
    });
    return session;
  }

  function serializeState(state) {
    return {
      version: 3,
      activeId: state.activeId || '',
      sessions: (state.sessions || []).map(function (session) {
        return {
          id: session.id,
          title: session.title,
          nodes: session.nodes,
          model: session.model,
          keyId: session.keyId,
          pinned: !!session.pinned,
          favorite: !!session.favorite,
          draft: String(session.draft || ''),
          settings: normalizeSettings(session.settings),
          createdAt: session.createdAt,
          updatedAt: session.updatedAt
        };
      })
    };
  }

  function sortedSessions(sessions) {
    return (sessions || []).slice().sort(function (a, b) {
      return (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0) || b.updatedAt - a.updatedAt;
    });
  }

  function capSessions(sessions, activeId) {
    var ordered = sortedSessions(sessions);
    if (!ordered.length) return { sessions: [], activeId: '', report: null };
    var active = ordered.filter(function (session) { return session.id === activeId; })[0];
    if (!active) active = ordered[0];
    activeId = active.id;

    if (ordered.length <= MAX_SESSIONS) {
      return { sessions: ordered, activeId: activeId, report: null };
    }

    var selected = [active];
    var seen = Object.create(null);
    seen[String(active.id)] = true;
    ordered.forEach(function (session) {
      if (selected.length >= MAX_SESSIONS || seen[String(session.id)]) return;
      seen[String(session.id)] = true;
      selected.push(session);
    });
    var kept = Object.create(null);
    selected.forEach(function (session) { kept[String(session.id)] = true; });
    var evicted = ordered.filter(function (session) { return !kept[String(session.id)]; });
    return {
      sessions: selected,
      activeId: activeId,
      report: {
        limit: MAX_SESSIONS,
        before: ordered.length,
        after: selected.length,
        activeId: activeId,
        evictedPinned: evicted.filter(function (session) { return session.pinned; }).length,
        evicted: evicted.map(function (session) {
          return {
            id: session.id,
            title: session.title,
            pinned: !!session.pinned,
            updatedAt: session.updatedAt
          };
        })
      }
    };
  }

  function emitEvent(name, detail) {
    global.setTimeout(function () {
      try {
        global.dispatchEvent(new CustomEvent(name, { detail: detail }));
      } catch (e) {}
    }, 0);
  }

  function storageKey(name, accountId) {
    return 'pp_api_' + name + ':' + encodeURIComponent(accountId);
  }

  function isValidState(state) {
    return !!state && Array.isArray(state.sessions);
  }

  function latestUpdatedAt(state) {
    return (state && state.sessions || []).reduce(function (latest, session) {
      return Math.max(latest, Number(session && session.updatedAt) || 0);
    }, 0);
  }

  function recoveryIsNewer(state, recovery) {
    if (!isValidState(recovery)) return false;
    return Number(recovery.recoveryAt) > latestUpdatedAt(state);
  }

  function compactState(state) {
    var capped = capSessions(state.sessions, state.activeId);
    return serializeState({
      activeId: capped.activeId,
      sessions: capped.sessions.slice(0, COMPACT_SESSIONS).map(function (session) {
        var copy = serializeState({ sessions: [session] }).sessions[0];
        copy.nodes = copy.nodes.slice(-COMPACT_NODES);
        return copy;
      })
    });
  }

  function load(accountId) {
    var key = STORE + ':' + encodeURIComponent(accountId);
    var recoveryKey = RECOVERY_STORE + ':' + encodeURIComponent(accountId);
    var state = U.store.get(key, null);
    var recovery = U.store.get(recoveryKey, null);
    var changed = false;
    var recovered = false;

    if (recoveryIsNewer(state, recovery)) {
      state = recovery;
      changed = true;
      recovered = true;
    }

    if (!isValidState(state)) {
      if (isValidState(recovery)) {
        state = recovery;
        changed = true;
        recovered = true;
      } else {
        var legacyOwner = U.store.get(LEGACY_OWNER, '');
        var canMigrate = !!legacyOwner && legacyOwner === accountId;
        state = canMigrate ? U.store.get(STORE, null) : null;
        if (!isValidState(state)) {
          state = { activeId: '', sessions: [] };
          changed = true;
        }
        var legacy = canMigrate && !state.sessions.length ? U.store.get(LEGACY_STORE, []) : [];
        if (Array.isArray(legacy) && legacy.length) {
          var migrated = makeSession();
          migrated.nodes = nodesFromLegacy(legacy);
          migrated.title = titleOf(migrated);
          state.sessions.push(migrated);
          state.activeId = migrated.id;
          changed = true;
        }
      }
    }

    if (Number(state.version || 0) !== 3) changed = true;
    var seenIds = Object.create(null);
    var sessions = (state.sessions || []).map(function (session) {
      var normalized = normalizeSession(session);
      var sessionId = String(normalized.id);
      if (seenIds[sessionId]) {
        normalized.id = uid('c');
        sessionId = String(normalized.id);
        changed = true;
      }
      seenIds[sessionId] = true;
      if (!Array.isArray(session.nodes)) changed = true;
      if (recoverPending(normalized)) changed = true;
      hydrateSession(normalized);
      return normalized;
    });
    var capped = capSessions(sessions, state.activeId);
    if (capped.report || capped.activeId !== (state.activeId || '')) changed = true;
    state = { activeId: capped.activeId, sessions: capped.sessions };
    if (changed) save(accountId, state, capped.report);
    if (recovered) {
      emitEvent('pp:chat-storage-recovery-loaded', {
        accountId: accountId,
        recoveryKey: storageKey(RECOVERY_STORE, accountId)
      });
    }
    return state;
  }

  function clearRecovery(accountId) {
    U.store.del(RECOVERY_STORE + ':' + encodeURIComponent(accountId));
  }

  function preserveRecovery(accountId, state, error) {
    var recoveryKey = storageKey(RECOVERY_STORE, accountId);
    var recovery = compactState(state);
    recovery.recoveryAt = now();
    recovery.compact = true;
    try {
      localStorage.removeItem(recoveryKey);
      localStorage.setItem(recoveryKey, JSON.stringify(recovery));
      emitEvent('pp:chat-storage-warning', {
        accountId: accountId, error: error, compact: true, preserved: true, recoveryKey: recoveryKey
      });
      return true;
    } catch (recoveryError) {
      emitEvent('pp:chat-storage-warning', {
        accountId: accountId, error: error, compact: false, preserved: false,
        recoveryError: recoveryError
      });
      return false;
    }
  }

  function save(accountId, state, knownReport) {
    if (!state || !Array.isArray(state.sessions)) return false;
    var capped = capSessions(state.sessions, state.activeId);
    state.sessions = capped.sessions;
    state.activeId = capped.activeId;
    var capacityReport = knownReport || capped.report;
    if (capacityReport) {
      capacityReport.accountId = accountId;
      emitEvent('pp:chat-sessions-trimmed', capacityReport);
    }
    var serialized = serializeState(state);
    try {
      localStorage.setItem(storageKey(STORE, accountId), JSON.stringify(serialized));
      clearRecovery(accountId);
      return true;
    } catch (error) {
      // Never replace the canonical store with a lossy fallback. The compact
      // copy is diagnostic/recovery data only and lives under a separate key.
      preserveRecovery(accountId, state, error);
      return false;
    }
  }

  function saveDraft(accountId, state, sessionId, draft) {
    var session = (state.sessions || []).filter(function (item) { return item.id === sessionId; })[0];
    if (!session) return false;
    session.draft = String(draft || '');
    session.updatedAt = now();
    return save(accountId, state);
  }

  function activeSession(state) {
    return (state.sessions || []).filter(function (session) { return session.id === state.activeId; })[0] ||
      (state.sessions || [])[0] || null;
  }

  function appendUserNode(session, content, meta) {
    var message = normalizeMessage(Object.assign({}, meta || {}, {
      role: 'user', content: content, createdAt: now()
    }), 'user');
    var node = { id: uid('n'), messages: [message], selectIndex: 0 };
    session.nodes.push(node);
    if (!session.title || session.title === '新对话') session.title = titleOf(session);
    session.updatedAt = now();
    return node;
  }

  function appendAssistantNode(session, promptNode, meta) {
    var message = normalizeMessage(Object.assign({}, meta || {}, {
      role: 'assistant', content: '', pending: true, createdAt: now()
    }), 'assistant');
    var node = { id: uid('n'), messages: [message], selectIndex: 0 };
    var index = session.nodes.indexOf(promptNode);
    if (index < 0) index = session.nodes.length - 1;
    session.nodes.splice(index + 1, 0, node);
    session.updatedAt = now();
    return node;
  }

  function replaceAfter(session, node, message) {
    var index = session.nodes.indexOf(node);
    if (index < 0) return null;
    session.nodes = session.nodes.slice(0, index + 1);
    return appendAssistantNode(session, node, message || {});
  }

  function addCandidate(node, message) {
    if (!node || !Array.isArray(node.messages)) return null;
    var normalized = normalizeMessage(message, 'assistant');
    if (!normalized) return null;
    node.messages.push(normalized);
    node.selectIndex = node.messages.length - 1;
    return normalized;
  }

  function selectCandidate(node, index) {
    if (!node || !node.messages || !node.messages.length) return null;
    node.selectIndex = Math.max(0, Math.min(node.messages.length - 1, Number(index) || 0));
    return selected(node);
  }

  function removeCandidate(node, message) {
    if (!node || !Array.isArray(node.messages)) return false;
    var index = node.messages.indexOf(message);
    if (index < 0) return false;
    node.messages.splice(index, 1);
    if (!node.messages.length) return true;
    node.selectIndex = Math.min(node.selectIndex, node.messages.length - 1);
    return false;
  }

  function removeNode(session, node, message) {
    var index = session.nodes.indexOf(node);
    if (index < 0) return;
    message = message || selected(node);
    session.nodes.splice(index, 1);
    if (message && message.role === 'user') {
      var next = session.nodes[index];
      var nextMessage = next && selected(next);
      if (nextMessage && nextMessage.role === 'assistant') session.nodes.splice(index, 1);
    }
    session.updatedAt = now();
  }

  function clearSession(session) {
    session.nodes = [];
    session.title = '新对话';
    session.draft = '';
    session.updatedAt = now();
  }

  function contextMessages(session, upto, settings) {
    var opts = settings || session.settings || {};
    var visible = flattenMessages(session);
    if (upto !== undefined && upto !== null) visible = visible.slice(0, upto);
    var sendable = visible.filter(function (message) {
      return message && message.role && (String(message.content || '').length || message.image);
    });
    var maxMessages = Number(opts.maxContext) > 0 ? Math.floor(Number(opts.maxContext)) : 0;
    var omitted = 0;
    if (maxMessages && sendable.length > maxMessages) {
      var start = sendable.length - maxMessages;
      // Do not start the model context with an orphaned assistant turn.
      while (start < sendable.length && sendable[start].role === 'assistant') start++;
      omitted = start;
      sendable = sendable.slice(start);
    }
    var mapped = sendable.map(function (message) {
      var item = { role: message.role, content: textOfContent(message.content) };
      if (message.image && message.role === 'user') item.content = (item.content ? item.content + '\n' : '') + message.image;
      return item;
    });
    if (Object.prototype.hasOwnProperty.call(opts, 'systemPrompt') && opts.systemPrompt) {
      mapped.unshift({ role: 'system', content: String(opts.systemPrompt) });
    }
    return { messages: mapped, omitted: omitted, total: visible.length };
  }

  function allText(session) {
    return flattenMessages(session).map(function (message) { return messageText(message); }).join('\n');
  }

  function sessionCount(state, session) {
    return flattenMessages(session).length;
  }

  function importState(raw) {
    if (!raw || !Array.isArray(raw.sessions)) throw new Error('JSON 中没有 sessions 数组');
    if (raw.sessions.length > MAX_IMPORT_SESSIONS) {
      throw new Error('一次最多导入 ' + MAX_IMPORT_SESSIONS + ' 个会话，请拆分文件后再导入');
    }
    var seenIds = Object.create(null);
    var imported = raw.sessions.map(function (session) {
      var normalized = normalizeSession(session);
      var sessionId = String(normalized.id);
      if (seenIds[sessionId]) throw new Error('导入文件中存在重复的会话 ID，请修正后再导入');
      seenIds[sessionId] = true;
      recoverPending(normalized);
      hydrateSession(normalized);
      return normalized;
    });
    return { activeId: imported[0] ? imported[0].id : '', sessions: imported };
  }

  function remove(accountId) {
    U.store.del(STORE + ':' + encodeURIComponent(accountId));
    U.store.del(RECOVERY_STORE + ':' + encodeURIComponent(accountId));
    if (U.store.get(LEGACY_OWNER, '') === accountId) {
      U.store.del(STORE);
      U.store.del(LEGACY_STORE);
      U.store.del(LEGACY_OWNER);
    }
  }

  global.PagesChatStore = {
    STORE: STORE,
    RECOVERY_STORE: RECOVERY_STORE,
    MAX_SESSIONS: MAX_SESSIONS,
    uid: uid,
    clone: clone,
    compact: compact,
    messageText: messageText,
    messageRole: messageRole,
    selected: selected,
    flattenMessages: flattenMessages,
    normalizeMessage: normalizeMessage,
    normalizeSettings: normalizeSettings,
    recoverPending: recoverPending,
    makeSession: makeSession,
    titleOf: titleOf,
    load: load,
    save: save,
    saveDraft: saveDraft,
    activeSession: activeSession,
    appendUserNode: appendUserNode,
    appendAssistantNode: appendAssistantNode,
    replaceAfter: replaceAfter,
    addCandidate: addCandidate,
    selectCandidate: selectCandidate,
    removeCandidate: removeCandidate,
    removeNode: removeNode,
    clearSession: clearSession,
    contextMessages: contextMessages,
    allText: allText,
    sessionCount: sessionCount,
    importState: importState,
    remove: remove
  };
})(window);
