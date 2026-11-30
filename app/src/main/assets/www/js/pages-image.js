/* Native Canvas image workspace.
   Talks to Canvas task APIs through the same guarded native transport as the
   rest of the app. Results are rendered as app UI, never embedded as a site. */
(function (global) {
  'use strict';
  var h = global.PagesCore.h;
  var U = global.U;
  var C = global.PagesCore;

  var SIZES = [
    { key: 'square', label: '1:1', size: '1024x1024' },
    { key: 'portrait', label: '3:4', size: '1024x1365' },
    { key: 'portraitTall', label: '9:16', size: '1024x1820' },
    { key: 'landscape', label: '4:3', size: '1365x1024' },
    { key: 'landscapeWide', label: '16:9', size: '1820x1024' }
  ];
  var QUALITIES = [
    { key: 'auto', label: '自动' },
    { key: 'low', label: '低' },
    { key: 'medium', label: '中' },
    { key: 'high', label: '高' }
  ];
  var FALLBACK_MODEL = 'gpt-image-2.6';
  var TERMINAL = ['completed', 'complete', 'done', 'succeeded', 'success'];
  var FAILED = ['failed', 'error', 'cancelled', 'canceled'];
  var PENDING = ['queued', 'pending', 'submitted', 'starting'];
  var RUNNING = ['running', 'processing', 'in_progress', 'in-progress', 'generating'];

  function arrOf(value) {
    if (Array.isArray(value)) return value;
    if (value && Array.isArray(value.items)) return value.items;
    return [];
  }

  function statusOf(task) {
    return String(task && task.status || '').trim().toLowerCase();
  }

  function isComplete(task) {
    return TERMINAL.indexOf(statusOf(task)) >= 0;
  }

  function isFailed(task) {
    return FAILED.indexOf(statusOf(task)) >= 0 || !!(task && task.error);
  }

  function isRunning(task) {
    var status = statusOf(task);
    return PENDING.indexOf(status) >= 0 || RUNNING.indexOf(status) >= 0 || (!status && task);
  }

  function taskId(task) {
    return task && String(task.id || task.task_id || task.taskId || '') || '';
  }

  function clientTaskId(task) {
    return task && String(task.clientTaskId || task.client_task_id || '') || '';
  }

  function taskKeys(task) {
    var keys = [];
    var id = taskId(task);
    var client = clientTaskId(task);
    if (id && !/^local:/.test(id)) keys.push('id:' + id);
    if (client) keys.push('client:' + client);
    if (!keys.length) {
      var stamp = task && (task.created_at || task.updated_at || '');
      var prompt = safeText(task && (task.prompt || task.request && task.request.prompt));
      if (stamp || prompt) keys.push('local:' + prompt.slice(0, 80) + ':' + stamp);
    }
    return keys;
  }

  function sameTask(left, right) {
    if (left === right) return true;
    var a = taskKeys(left);
    var b = taskKeys(right);
    return a.some(function (key) { return b.indexOf(key) >= 0; });
  }

  function imageUrls(task) {
    var urls = [];
    if (task && Array.isArray(task.image_urls)) urls = task.image_urls.map(function (url) {
      return typeof url === 'string' ? url : url && (url.url || url.image_url);
    });
    if (!urls.length && task) urls.push(task.image_url || task.url || task.result_url);
    return urls.filter(function (url, index) {
      return typeof url === 'string' && url && urls.indexOf(url) === index;
    });
  }

  function imageSrc(url) {
    if (!url) return '';
    try {
      var parsed = new URL(String(url), global.Api.CANVAS + '/');
      if (parsed.protocol === 'https:') return parsed.href;
      if (parsed.protocol === 'blob:' || parsed.protocol === 'data:') return parsed.href;
    } catch (e) {}
    return '';
  }

  function imageRequestHeaders(url) {
    var headers = {};
    try {
      var parsed = new URL(String(url), global.Api.CANVAS + '/');
      var jwt = global.App && global.App.__canvasJwt;
      var canvasHost = parsed.hostname === global.location.hostname || parsed.hostname === 'canvas.ipkey.vip';
      if (parsed.protocol === 'https:' && canvasHost && jwt) {
        headers.Authorization = 'Bearer ' + jwt;
      }
    } catch (e) {}
    return JSON.stringify(headers);
  }

  function safeText(value) {
    return String(value === null || value === undefined ? '' : value).trim();
  }

  function localDateTimeSeconds(value) {
    var d = new Date(value);
    if (!value || isNaN(d.getTime())) return '';
    return U.datetimeSeconds(d);
  }

  function configModel(config) {
    var data = config && config.data || config || {};
    var channel = data.modelChannel || data.model_channel || {};
    var models = Array.isArray(channel.availableModels) ? channel.availableModels : [];
    return safeText(channel.defaultImageModel || channel.defaultModel ||
      channel.default_image_model || models[0] || FALLBACK_MODEL);
  }

  function channelOf(config) {
    var data = config && config.data || config || {};
    var channel = data.modelChannel || data.model_channel || {};
    var channels = Array.isArray(channel.channels) ? channel.channels : [];
    return channels.filter(function (item) { return item && item.enabled !== false; })[0] || null;
  }

  function aspectOf(size) {
    var pair = String(size || '').split('x').map(Number);
    return pair[0] > 0 && pair[1] > 0 ? pair[0] / pair[1] : 1;
  }

  function localTaskKey() {
    return 'image_tasks:' + (global.Api.AUTH.currentId() || 'guest');
  }

  function loadLocalTasks() {
    var list = U.store.get(localTaskKey(), []);
    if (!Array.isArray(list)) return [];
    return list.filter(function (task) { return task && (task.id || task.status); }).map(function (task) {
      // Keep only metadata locally. Remote image URLs stay in the server history.
      var clone = Object.assign({}, task);
      delete clone.image_urls;
      delete clone.image_url;
      delete clone.url;
      delete clone.result_url;
      return clone;
    }).slice(0, 30);
  }

  function mergeTaskRecords(left, right) {
    var merged = Object.assign({}, left || {}, right || {});
    var leftUrls = imageUrls(left);
    var rightUrls = imageUrls(right);
    if (rightUrls.length) merged.image_urls = rightUrls;
    else if (leftUrls.length) merged.image_urls = leftUrls;
    if (right && !clientTaskId(right) && clientTaskId(left)) merged.clientTaskId = clientTaskId(left);
    if (right && !taskId(right) && taskId(left)) merged.id = taskId(left);
    if (!isRunning(merged) && !isFailed(merged)) delete merged.localOnly;
    return merged;
  }

  function saveLocalTasks(tasks) {
    U.store.set(localTaskKey(), tasks.filter(function (task) {
      return task && (isRunning(task) || isFailed(task));
    }).slice(0, 30));
  }

  function taskPrompt(task) {
    return safeText(task && (task.prompt || task.request && task.request.prompt)) || '未填写提示词';
  }

  function taskTime(task) {
    return task && (task.updated_at || task.created_at || task.started_at) || '';
  }

  function errorMessage(error) {
    if (!error) return '生成失败，请稍后重试';
    if (error.status === 401 || error.code === 'UNAUTHORIZED' || error.code === 'CANVAS_AUTH') {
      return '生图登录已失效，请重新登录';
    }
    if (error.status === 429) return '请求过于频繁，请稍后再试';
    if (error.status === 413) return '参考图文件过大，请换一张更小的图片';
    return safeText(error.message || error) || '生成失败，请稍后重试';
  }

  function resultAction(opts) {
    return U.el('button', {
      type: 'button', class: 'btn image-action', onclick: opts.onclick,
      'aria-label': opts.label
    }, U.el('span', { html: U.ic(opts.icon, 17) }), U.el('span', null, opts.label));
  }

  function openResult(task, source, onDelete, initialIndex) {
    var urls = imageUrls(task);
    if (!urls.length && task && task.dataUrl) urls = [task.dataUrl];
    if (!urls.length) {
      U.toast('这张图片暂时无法读取', 'err');
      return;
    }
    var current = Math.max(0, Math.min(urls.length - 1, Number(initialIndex) || 0));
    var image = U.el('img', {
      class: 'image-viewer-img', alt: '生成结果', src: imageSrc(urls[0]),
      referrerpolicy: 'no-referrer'
    });
    var counter = U.el('span', { class: 'image-viewer-counter' }, urls.length > 1 ? (current + 1) + ' / ' + urls.length : '');
    var details = U.el('div', { class: 'image-viewer-details' },
      U.el('p', null, taskPrompt(task)),
      U.el('small', null,
        [safeText(task.model || '图片模型'), localDateTimeSeconds(taskTime(task)), safeText(task.status || '已完成')]
          .filter(Boolean).join(' · ')));
    var body = U.el('div', { class: 'image-viewer' },
      U.el('div', { class: 'image-viewer-frame' }, image, counter),
      details,
      U.el('div', { class: 'image-viewer-actions' },
        resultAction({ label: '保存', icon: 'download', onclick: function () { saveResult(urls[current]); } }),
        resultAction({ label: '分享', icon: 'share', onclick: function () { shareResult(urls[current]); } }),
        resultAction({ label: '复制提示词', icon: 'copy', onclick: function () { U.copy(taskPrompt(task)); } }),
        source && source.id ? resultAction({ label: '删除', icon: 'trash', onclick: function () {
          if (onDelete) onDelete(task);
        } }) : null
      )
    );
    if (urls.length > 1) {
      var strip = U.el('div', { class: 'image-viewer-strip' });
      urls.forEach(function (url, index) {
        strip.appendChild(U.el('button', {
          type: 'button', class: 'image-viewer-thumb' + (index === current ? ' active' : ''),
          'aria-label': '查看第 ' + (index + 1) + ' 张图片', onclick: function () {
            current = index;
            image.src = imageSrc(url);
            counter.textContent = (index + 1) + ' / ' + urls.length;
            Array.prototype.forEach.call(strip.children, function (button, i) {
              button.classList.toggle('active', i === index);
            });
          }
        }, U.el('img', { src: imageSrc(url), alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' })));
      });
      body.appendChild(strip);
    }
    U.sheet({ title: '生成结果', body: body });
  }

  function imageFileName(name, url) {
    var base = safeText(name) || 'Pp-' + Date.now();
    base = base.replace(/\.[a-z0-9]{1,8}$/i, '');
    var ext = '.png';
    try {
      var parsed = new URL(url);
      var match = /\.(png|jpe?g|webp|gif)$/i.exec(parsed.pathname);
      if (match) ext = '.' + match[1].toLowerCase().replace('jpeg', 'jpg');
    } catch (e) {}
    return base.replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 80) + ext;
  }

  var imagePickWaiters = Object.create(null);
  var imageOperationWaiters = Object.create(null);
  var imagePickSequence = 0;

  function settleImageOperation(id, kind, payload) {
    var waiter = imageOperationWaiters[String(id)];
    if (!waiter) return false;
    delete imageOperationWaiters[String(id)];
    clearTimeout(waiter.timer);
    var value = payload;
    if (typeof value === 'string') {
      try { value = JSON.parse(value); } catch (e) { value = { error: value }; }
    }
    value = value && typeof value === 'object' ? value : {};
    if (value.cancelled) { waiter.resolve(value); return true; }
    if (value.ok === false || value.error) waiter.reject(new Error(errorMessage(value.error || '图片操作失败')));
    else waiter.resolve(value);
    return true;
  }

  global.__nativeImagePickResult = function (id, payload) {
    var waiter = imagePickWaiters[String(id)];
    if (!waiter) return;
    delete imagePickWaiters[String(id)];
    clearTimeout(waiter.timer);
    var value = payload;
    if (typeof value === 'string') {
      try { value = JSON.parse(value); } catch (e) { value = { error: value }; }
    }
    value = value && typeof value === 'object' ? value : {};
    if (value.cancelled) {
      waiter.resolve(null);
      return;
    }
    if (value.error || !value.dataUrl) {
      waiter.reject(new Error(value.error || '参考图读取失败'));
      return;
    }
    waiter.resolve(value);
  };
  function invokeImageOperation(kind, action, url, name) {
    return new Promise(function (resolve, reject) {
      if (!(global.Native && typeof global.Native[action] === 'function')) {
        reject(new Error('当前版本不支持图片' + (kind === 'save' ? '保存' : '分享')));
        return;
      }
      var id = 'image-' + kind + '-' + Date.now() + '-' + (++imagePickSequence);
      imageOperationWaiters[id] = {
        resolve: resolve,
        reject: reject,
        timer: setTimeout(function () {
          delete imageOperationWaiters[id];
          reject(new Error('图片操作超时'));
        }, 180000)
      };
      try {
        global.Native[action](url, name, id, imageRequestHeaders(url));
      } catch (error) {
        clearTimeout(imageOperationWaiters[id].timer);
        delete imageOperationWaiters[id];
        reject(error);
      }
    });
  }

  global.__nativeImageSaveResult = function (id, payload) {
    settleImageOperation(id, 'save', payload);
  };
  global.__nativeImageShareResult = function (id, payload) {
    settleImageOperation(id, 'share', payload);
  };

  function pickNativeImage() {
    return new Promise(function (resolve, reject) {
      if (!(global.Native && typeof global.Native.pickImage === 'function')) {
        reject(new Error('当前版本不支持系统相册选择'));
        return;
      }
      var id = 'pick-' + Date.now() + '-' + (++imagePickSequence);
      imagePickWaiters[id] = {
        resolve: resolve,
        reject: reject,
        timer: setTimeout(function () {
          delete imagePickWaiters[id];
          reject(new Error('选择参考图超时'));
        }, 180000)
      };
      try {
        global.Native.pickImage(id);
      } catch (error) {
        delete imagePickWaiters[id];
        reject(error);
      }
    });
  }

  function validateReference(file) {
    if (!file) return null;
    var mime = String(file.mime || file.type || '');
    if (!/^image\/(png|jpe?g|webp)$/i.test(mime)) throw new Error('请选择 PNG、JPG 或 WebP 图片');
    if (Number(file.size) > 12 * 1024 * 1024) throw new Error('参考图不能超过 12 MB');
    if (!file.dataUrl) throw new Error('参考图读取失败');
    return {
      dataUrl: String(file.dataUrl),
      mime: mime,
      name: safeText(file.name) || 'reference.' + (mime.indexOf('png') >= 0 ? 'png' : 'jpg'),
      type: mime,
      size: Number(file.size) || 0
    };
  }

  function createCanvasTask(options) {
    options = options || {};
    var prompt = safeText(options.prompt);
    var model = safeText(options.model) || FALLBACK_MODEL;
    var size = safeText(options.size) || '1024x1024';
    var quality = safeText(options.quality) || 'auto';
    var clientTaskId = safeText(options.clientTaskId) ||
      'pp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    var channelId = safeText(options.channelId || channelOf(options.config) && channelOf(options.config).id);
    var payload = {
      endpoint: options.reference ? '/images/edits' : '/images/generations',
      nodeId: '', source: 'canvas', sourceId: '', clientTaskId: clientTaskId,
      prompt: prompt, channelId: channelId,
      request: { model: model, prompt: prompt, n: 1, size: size }
    };
    if (quality && quality !== 'auto') payload.request.quality = quality;
    var task = options.reference ? global.Api.canvasEdit(options.jwt, payload, options.reference) :
      global.Api.canvasCreateTask(options.jwt, payload);
    return task.then(function (result) {
      return Object.assign({}, result || {}, {
        clientTaskId: clientTaskId,
        id: result && taskId(result) || clientTaskId,
        prompt: result && result.prompt || prompt,
        model: result && result.model || model,
        status: result && result.status || 'queued'
      });
    });
  }

  function openChatResult(task, initialIndex) {
    openResult(task, null, null, initialIndex);
  }

  function saveResult(url, task) {
    if (global.Native && global.Native.saveImage) {
      U.toast('正在保存图片…', 'ok');
      invokeImageOperation('save', 'saveImage', imageSrc(url), imageFileName('Pp-' + Date.now(), url))
        .catch(function (error) { U.toast(errorMessage(error), 'err'); });
      return;
    }
    var a = U.el('a', { href: imageSrc(url), download: imageFileName('Pp-' + Date.now(), url), target: '_blank' });
    document.body.appendChild(a);
    a.click();
    a.remove();
    U.toast('已打开图片下载', 'ok');
  }

  function shareResult(url, task) {
    if (global.Native && global.Native.shareImage) {
      invokeImageOperation('share', 'shareImage', imageSrc(url), imageFileName('Pp-' + Date.now(), url))
        .catch(function (error) { U.toast(errorMessage(error), 'err'); });
      return;
    }
    if (navigator.share) {
      navigator.share({ title: 'Pp API 生图', url: imageSrc(url) }).catch(function () {});
      return;
    }
    U.copy(imageSrc(url));
    U.toast('已复制图片链接', 'ok');
  }

  function render() {
    var page = h('div', { class: 'page image-page' });
    page.appendChild(C.modelTabs('image'));

    var model = FALLBACK_MODEL;
    var configData = null;
    var settingsKey = 'image_settings:' + (global.Api.AUTH.currentId() || 'guest');
    var savedSettings = U.store.get(settingsKey, {});
    var size = SIZES.filter(function (item) { return item.key === savedSettings.size; })[0] || SIZES[0];
    var count = Math.max(1, Math.min(4, Math.floor(Number(savedSettings.count) || 1)));
    var quality = QUALITIES.filter(function (item) { return item.key === savedSettings.quality; })[0] || QUALITIES[0];
    var reference = null;
    var state = {
      auth: global.Api.AUTH.isLogged() ? 'loading' : 'guest',
      bootRevision: 0,
      config: 'loading',
      history: 'loading',
      submitting: false,
      tasks: [],
      promptExamples: [],
      promptsState: 'loading',
      error: ''
    };
    function saveSettings() {
      U.store.set(settingsKey, { size: size.key, count: count, quality: quality.key });
    }
    var pollTimer = 0;
    var pollInFlight = false;
    var disposed = false;
    var pageGeneration = 0;
    var fileInput = U.el('input', {
      type: 'file', accept: 'image/png,image/jpeg,image/webp', hidden: true,
      'aria-label': '选择参考图', onchange: function (event) {
        var file = event.target.files && event.target.files[0];
        event.target.value = '';
        if (!file) return;
        var reader = new FileReader();
        reader.onload = function () {
          try {
            setReference(validateReference({
              dataUrl: String(reader.result || ''),
              mime: file.type,
              name: file.name,
              size: file.size
            }));
          } catch (error) {
            U.toast(error.message, 'err');
          }
        };
        reader.onerror = function () { U.toast('参考图读取失败', 'err'); };
        reader.readAsDataURL(file);
      }
    });
    page.appendChild(fileInput);

    var promptInput = h('textarea', {
      class: 'image-prompt', rows: '4', maxlength: '4000',
      placeholder: '描述你想生成的画面…',
      'aria-label': '生图提示词',
      oninput: function () { updateComposer(); }
    });
    promptInput.value = U.store.get('image_prompt:' + (global.Api.AUTH.currentId() || 'guest'), '');
    promptInput.addEventListener('input', function () {
      U.store.set('image_prompt:' + (global.Api.AUTH.currentId() || 'guest'), promptInput.value);
    });

    var referenceHost = h('div', { class: 'image-reference-host' });
    var settingsHost = h('div', { class: 'image-compose-settings' });
    function chooseReference() {
      if (!(global.Native && typeof global.Native.pickImage === 'function')) {
        fileInput.click();
        return;
      }
      pickNativeImage().then(function (image) {
        if (!image) return;
        setReference(validateReference(image));
      }).catch(function (error) {
        U.toast(safeText(error && error.message) || '参考图读取失败', 'err');
      });
    }
    var promptButton = h('button', {
      type: 'button', class: 'image-attach', title: '添加参考图', 'aria-label': '添加参考图',
      onclick: chooseReference
    }, h('span', { html: U.ic('image', 19) }));
    var modelLabel = h('span', null, '正在读取模型');
    var settingsButton = h('button', {
      type: 'button', class: 'image-setting', 'aria-label': '生成设置',
      onclick: function () { openSettings(); }
    }, h('span', { class: 'image-setting-label' }, '比例 · 质量'), h('b', null, size.label + ' · ' + quality.label),
      h('span', { html: U.ic('down', 14) }));
    var countButton = h('button', {
      type: 'button', class: 'image-setting', 'aria-label': '生成数量',
      onclick: function () { openCount(); }
    }, h('span', { class: 'image-setting-label' }, '数量'), h('b', null, String(count)),
      h('span', { html: U.ic('down', 14) }));
    var generateButton = h('button', {
      type: 'button', class: 'btn btn-primary image-generate', 'aria-label': '开始生成',
      onclick: function () { submit(); }
    }, h('span', { html: U.ic('sparkle', 18) }), h('span', null, '生成'));
    var authHost = h('div', { class: 'image-auth' });
    var historyHost = h('div', { class: 'image-history' });
    var examplesHost = h('div', { class: 'image-examples' });
    var statusHost = h('div', { class: 'image-status' });
    var submitError = h('div', { class: 'image-submit-error', hidden: true });

    function updateComposer() {
      var hasPrompt = !!safeText(promptInput.value);
      generateButton.disabled = !hasPrompt || state.submitting || !global.Api.AUTH.isLogged() || state.auth !== 'ready';
      generateButton.classList.toggle('is-loading', state.submitting);
      generateButton.setAttribute('aria-busy', state.submitting ? 'true' : 'false');
      generateButton.lastElementChild.textContent = state.submitting ? '生成中' : '生成';
      if (state.submitting) generateButton.firstElementChild.innerHTML = U.ic('clock', 18);
      else generateButton.firstElementChild.innerHTML = U.ic('sparkle', 18);
    }

    function openSettings() {
      var grid = h('div', { class: 'image-size-grid' });
      function paintChoices() {
        Array.prototype.forEach.call(grid.children, function (button) {
          var active = button.getAttribute('data-size') === size.key;
          button.classList.toggle('active', active);
          button.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
        Array.prototype.forEach.call(qualityGrid.children, function (button) {
          var active = button.getAttribute('data-quality') === quality.key;
          button.classList.toggle('active', active);
          button.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
      }
      SIZES.forEach(function (item) {
        grid.appendChild(h('button', {
          'data-size': item.key,
          type: 'button', class: 'image-size-choice' + (size.key === item.key ? ' active' : ''),
          'aria-pressed': size.key === item.key ? 'true' : 'false', onclick: function () {
            size = item;
            paintChoices();
          }
        }, h('span', { class: 'image-size-shape image-size-' + item.key }), h('b', null, item.label), h('small', null, item.size)));
      });
      var qualityGrid = h('div', { class: 'image-quality-grid' });
      QUALITIES.forEach(function (item) {
        qualityGrid.appendChild(h('button', {
          type: 'button', class: 'image-quality-choice' + (quality.key === item.key ? ' active' : ''),
          'data-quality': item.key, 'aria-pressed': quality.key === item.key ? 'true' : 'false', onclick: function () {
            quality = item;
            saveSettings();
            paintChoices();
          }
        }, item.label));
      });
      U.sheet({ title: '生成设置', body: h('div', { class: 'image-settings-sheet' },
        h('div', { class: 'image-sheet-label' }, '画面比例'), grid,
        h('div', { class: 'image-sheet-label' }, '生成质量'), qualityGrid,
        h('div', { class: 'image-model-readout' },
          h('span', null, '当前模型'), h('strong', null, model),
          h('small', null, channelOf(configData) && channelOf(configData).name || '平台默认渠道'))
      ), actions: [{ label: '完成', onClick: function () { saveSettings(); paint(); updateComposer(); } }] });
    }

    function openCount() {
      var choices = h('div', { class: 'image-count-grid' });
      for (var n = 1; n <= 4; n++) (function (value) {
        choices.appendChild(h('button', {
          type: 'button', class: 'image-count-choice' + (count === value ? ' active' : ''),
          'aria-label': '生成 ' + value + ' 张', 'aria-pressed': count === value ? 'true' : 'false',
          onclick: function () { count = value; saveSettings(); U.closeOverlay(); paint(); updateComposer(); }
        }, h('b', null, String(value)), h('span', null, value === 1 ? '张' : '张图片')));
      })(n);
      U.sheet({ title: '生成数量', body: h('div', null, choices,
        h('p', { class: 'image-sheet-hint' }, '每个结果单独生成，按张计入平台用量。')) });
    }

    function setReference(image) {
      reference = image;
      paint();
    }

    function removeReference() {
      reference = null;
      paint();
    }

    function authLogin() { App.go('#/login'); }

    function renderPromptExamples() {
      examplesHost.innerHTML = '';
      if (state.promptsState === 'loading') {
        examplesHost.appendChild(h('div', { class: 'image-example-skeleton' }));
        return;
      }
      if (!state.promptExamples.length) {
        examplesHost.appendChild(h('button', {
          type: 'button', class: 'image-example-empty', onclick: function () {
            state.promptsState = 'loading'; paint(); loadPrompts();
          }
        }, '灵感暂时加载失败 · 点击重试'));
        return;
      }
      state.promptExamples.slice(0, 4).forEach(function (item) {
        var prompt = safeText(item.prompt);
        var title = safeText(item.title) || '提示词';
        examplesHost.appendChild(h('button', {
          type: 'button', class: 'image-example', onclick: function () {
            promptInput.value = prompt;
            updateComposer();
            promptInput.focus();
            U.toast('示例提示词已填入', 'ok');
          }
        }, h('span', { class: 'image-example-icon', html: U.ic('sparkle', 17) }), h('span', null, title)));
      });
    }

    function taskCard(task, fromHistory) {
      var urls = imageUrls(task);
      var status = statusOf(task);
      var id = taskId(task);
      var card = h('article', { class: 'image-card', 'data-task-id': id });
      var visual = h('div', { class: 'image-card-visual' + (urls.length ? ' has-image' : '') });
      if (urls.length) {
        var img = h('img', {
          src: imageSrc(urls[0]), alt: taskPrompt(task), loading: 'lazy',
          referrerpolicy: 'no-referrer'
        });
        visual.appendChild(img);
        if (urls.length > 1) visual.appendChild(h('span', { class: 'image-card-count' }, String(urls.length) + ' 张'));
        img.addEventListener('error', function () {
          visual.innerHTML = '';
          visual.appendChild(h('div', { class: 'image-card-broken' }, h('span', { html: U.ic('image', 24) }), '图片无法载入'));
        });
      } else if (isRunning(task)) {
        visual.appendChild(h('div', { class: 'image-pending' },
          h('span', { class: 'image-spinner' }),
          h('strong', null, PENDING.indexOf(status) >= 0 ? '等待生成' : '正在生成'),
          h('small', null, fromHistory ? '任务仍在处理，稍后自动刷新' : '结果会自动出现在这里')));
      } else if (isFailed(task)) {
        visual.appendChild(h('div', { class: 'image-broken' },
          h('span', { html: U.ic('alert', 24) }), h('strong', null, '生成失败'),
          h('small', null, safeText(task.error && (task.error.message || task.error) || '可以调整提示词后重试'))));
      } else {
        visual.appendChild(h('div', { class: 'image-card-broken' },
          h('span', { html: U.ic('image', 24) }), '结果已过期'));
      }
      card.appendChild(visual);
      var copy = h('div', { class: 'image-card-copy' },
        h('strong', { title: taskPrompt(task) }, taskPrompt(task)),
        h('small', null, [safeText(task.model || model),
          localDateTimeSeconds(taskTime(task)) || U.ago(taskTime(task))].filter(Boolean).join(' · ')));
      card.appendChild(copy);
      if (isFailed(task)) {
        card.appendChild(h('button', {
          type: 'button', class: 'image-card-delete', 'aria-label': '删除失败任务',
          onclick: function (event) { event.stopPropagation(); deleteTask(task); }
        }, h('span', { html: U.ic('close', 15) })));
      } else if (isRunning(task)) {
        statusHost.textContent = '有任务正在生成';
        statusHost.classList.add('active');
      }
      if (urls.length) card.addEventListener('click', function () { openResult(task, task, deleteTask); });
      return card;
    }

    function mergeTasks(remote) {
      var records = [];
      function add(task) {
        if (!task) return;
        var index = records.findIndex(function (record) { return sameTask(record.task, task); });
        if (index >= 0) {
          records[index] = { task: mergeTaskRecords(records[index].task, task) };
        } else {
          records.push({ task: Object.assign({}, task) });
        }
      }
      loadLocalTasks().forEach(function (task) { task.localOnly = true; add(task); });
      arrOf(remote).forEach(add);
      return records.map(function (record) { return record.task; }).filter(function (task) {
        return task && (imageUrls(task).length || isRunning(task) || isFailed(task));
      });
    }

    function paintHistory() {
      historyHost.innerHTML = '';
      var tasks = state.tasks.slice().sort(function (a, b) {
        var at = new Date(taskTime(a)).getTime() || 0;
        var bt = new Date(taskTime(b)).getTime() || 0;
        return bt - at;
      });
      if (state.history === 'loading' && !tasks.length) {
        historyHost.appendChild(h('div', { class: 'image-gallery-skeleton' },
          [0, 1, 2, 3].map(function () { return h('span', { class: 'skeleton' }); })));
      } else if (!tasks.length) {
        historyHost.appendChild(h('div', { class: 'image-empty' },
          h('span', { html: U.ic('image', 34) }),
          h('strong', null, '还没有生成图片'),
          h('small', null, '输入一段描述，第一张作品会出现在这里。')));
      } else {
        var gallery = h('div', { class: 'image-gallery' });
        tasks.forEach(function (task) { gallery.appendChild(taskCard(task, true)); });
        historyHost.appendChild(gallery);
      }
    }

    function loadHistory(jwt) {
      pageGeneration++;
      var generation = pageGeneration;
      state.history = 'loading';
      paintHistory();
      return global.Api.canvasTasks(jwt).then(function (tasks) {
        if (disposed || generation !== pageGeneration) return;
        state.tasks = mergeTasks(tasks);
        state.history = 'ready';
        paintHistory();
        resumeTasks(jwt);
      }).catch(function (error) {
        if (disposed || generation !== pageGeneration) return;
        state.history = 'error';
        state.error = errorMessage(error);
        state.tasks = mergeTasks([]);
        paintHistory();
        statusHost.textContent = state.error;
        statusHost.classList.add('error');
      });
    }

    function loadPrompts() {
      if (!global.Api.AUTH.isLogged()) return;
      state.promptsState = 'loading';
      renderPromptExamples();
      global.Api.canvasPrompts(1, 12).then(function (result) {
        if (disposed) return;
        state.promptExamples = arrOf(result);
        state.promptsState = 'ready';
        renderPromptExamples();
      }).catch(function () {
        if (disposed) return;
        state.promptExamples = [];
        state.promptsState = 'error';
        renderPromptExamples();
      });
    }

    function saveTask(task) {
      if (!task) return;
      var local = loadLocalTasks();
      var index = local.findIndex(function (item) { return sameTask(item, task); });
      if (isRunning(task) || isFailed(task)) {
        var metadata = Object.assign({}, task);
        delete metadata.image_urls;
        delete metadata.image_url;
        delete metadata.url;
        delete metadata.result_url;
        if (metadata.imageStorage) metadata.imageStorage = metadata.imageStorage.map(function (item) {
          return item && item.storageKey ? { storageKey: item.storageKey } : null;
        }).filter(Boolean);
        if (index >= 0) local[index] = mergeTaskRecords(local[index], metadata);
        else local.unshift(metadata);
        saveLocalTasks(local);
      } else if (index >= 0) {
        local.splice(index, 1);
        saveLocalTasks(local);
      }
    }

    function updateTask(task) {
      var index = state.tasks.findIndex(function (item) { return sameTask(item, task); });
      if (index >= 0) state.tasks[index] = mergeTaskRecords(state.tasks[index], task);
      else state.tasks.unshift(task);
      saveTask(task);
    }

    function deleteTask(task) {
      var id = taskId(task);
      if (!id) return;
      var target = task;
      function removeLocal() {
        state.tasks = state.tasks.filter(function (item) { return !sameTask(item, target); });
        saveLocalTasks(loadLocalTasks().filter(function (item) { return !sameTask(item, target); }));
        U.closeOverlay();
        paintHistory();
        U.toast('已删除记录', 'ok');
      }
      if (!global.Api.AUTH.isLogged() || /^local:/.test(id)) {
        removeLocal();
        return;
      }
      global.App.canvasSession().then(function (jwt) { return global.Api.canvasDeleteTask(jwt, id); }).then(removeLocal)
        .catch(function (error) { U.toast(errorMessage(error), 'err'); });
    }

    function resumeTasks(jwt) {
      clearTimeout(pollTimer);
      if (disposed) return;
      var ids = state.tasks.filter(isRunning).map(taskId).filter(Boolean);
      statusHost.classList.remove('active', 'error');
      statusHost.textContent = ids.length ? '正在等待 ' + ids.length + ' 个生成任务' : '';
      if (!ids.length || !jwt) return;
      pollTimer = setTimeout(function () { poll(jwt, ids); }, 1800);
    }

    function poll(jwt, ids) {
      if (disposed || pollInFlight) return;
      pollInFlight = true;
      global.Api.canvasTaskStatus(jwt, ids).then(function (tasks) {
        if (disposed) return;
        var values = arrOf(tasks);
        values.forEach(updateTask);
        var pending = state.tasks.filter(isRunning).length;
        paintHistory();
        if (pending) statusHost.textContent = '正在等待 ' + pending + ' 个生成任务';
        else {
          statusHost.textContent = '';
          statusHost.classList.remove('active');
          U.haptic();
          if (values.some(function (task) { return isComplete(task) && !imageUrls(task).length; })) {
            statusHost.textContent = '正在同步生成结果';
            loadHistory(jwt);
          }
        }
        saveLocalTasks(loadLocalTasks());
        if (pending) resumeTasks(jwt);
      }).catch(function (error) {
        if (disposed) return;
        if (error.status === 401 || error.code === 'CANVAS_AUTH') {
          global.App.canvasSession(true).then(function (fresh) { resumeTasks(fresh); });
        } else {
          statusHost.textContent = '进度刷新稍后重试';
          statusHost.classList.add('error');
          pollTimer = setTimeout(function () { poll(jwt, ids); }, 5000);
        }
      }).then(function () {
        pollInFlight = false;
      });
    }

    function syncTaskHistory() {
      if (disposed || !global.Api.AUTH.isLogged()) return Promise.resolve();
      return App.canvasSession().then(function (jwt) {
        if (disposed) return;
        return loadHistory(jwt);
      });
    }

    function submit() {
      var prompt = safeText(promptInput.value);
      if (!prompt || state.submitting) return;
      if (!global.Api.AUTH.isLogged()) {
        U.sheet({ title: '登录后生图', body: h('div', { class: 'image-login-note' },
          h('span', { html: U.ic('sparkle', 30) }),
          h('p', null, '使用你的 Pp API 账号生成图片，额度和账单会同步到账户。')),
          actions: [{ label: '稍后' }, { label: '去登录', kind: 'primary', onClick: authLogin }] });
        return;
      }
      state.submitting = true;
      state.error = '';
      submitError.hidden = true;
      updateComposer();
      var countValue = count;
      var selectedSize = size.size;
      App.canvasSession().then(function (jwt) {
        var jobs = [];
        for (var i = 0; i < countValue; i++) jobs.push(createOne(jwt, prompt, selectedSize, i));
        return Promise.all(jobs.map(function (job) {
          return job.catch(function (error) {
            return { error: error };
          });
        }));
      }).then(function (results) {
        state.submitting = false;
        var success = results.filter(function (result) { return result && !result.error; });
        var failed = results.filter(function (result) { return result && result.error; });
        if (success.length) {
          success.forEach(function (task) { updateTask(task); });
          paintHistory();
          U.haptic();
          statusHost.textContent = success.length + ' 个任务已提交';
        }
        if (failed.length) {
          submitError.hidden = false;
          submitError.textContent = failed.length + ' 个任务提交失败：' + errorMessage(failed[0].error);
          if (!success.length) U.toast(submitError.textContent, 'err');
        }
        updateComposer();
        if (success.length && success.some(isRunning)) {
          resumeTasks(App.__canvasJwt);
        }
        if (success.some(isComplete) && global.Api.AUTH.isLogged()) {
          App.canvasSession().then(function (fresh) { loadHistory(fresh); }).catch(function () {});
        }
      }).catch(function (error) {
        state.submitting = false;
        submitError.hidden = false;
        submitError.textContent = errorMessage(error);
        U.toast(state.error = errorMessage(error), 'err');
        updateComposer();
      });
    }

    function createOne(jwt, prompt, selectedSize, index) {
      var channel = channelOf(configData);
      var clientTaskId = 'pp-' + Date.now() + '-' + index + '-' + Math.random().toString(36).slice(2, 7);
      var taskBase = {
        clientTaskId: clientTaskId,
        id: clientTaskId,
        source: 'canvas',
        status: 'queued',
        prompt: prompt,
        model: model,
        created_at: new Date().toISOString(),
        localOnly: true
      };
      updateTask(taskBase);
      paintHistory();
      var payload = {
        endpoint: reference ? '/images/edits' : '/images/generations',
        nodeId: '', source: 'canvas', sourceId: '', clientTaskId: clientTaskId,
        prompt: prompt, channelId: channel && channel.id || '',
        request: { model: model, prompt: prompt, n: 1, size: selectedSize }
      };
      if (quality.key !== 'auto') payload.request.quality = quality.key;
      if (reference) {
        payload.endpoint = '/images/edits';
        return global.Api.canvasEdit(jwt, payload, reference).then(function (task) {
          var normalized = Object.assign({}, task || {}, {
            clientTaskId: clientTaskId,
            id: task && taskId(task) || clientTaskId,
            prompt: task && task.prompt || prompt, model: task && task.model || model,
            status: task && task.status || 'queued'
          });
          updateTask(normalized);
          return normalized;
        }).catch(function (error) {
          var failed = Object.assign({}, taskBase, { status: 'failed', error: errorMessage(error) });
          updateTask(failed);
          throw error;
        });
      }
      return global.Api.canvasCreateTask(jwt, payload).then(function (task) {
        var normalized = Object.assign({}, task || {}, {
          clientTaskId: clientTaskId,
          id: task && taskId(task) || clientTaskId,
          prompt: task && task.prompt || prompt, model: task && task.model || model,
          status: task && task.status || 'queued'
        });
        updateTask(normalized);
        return normalized;
      }).catch(function (error) {
        var failed = Object.assign({}, taskBase, { status: 'failed', error: errorMessage(error) });
        updateTask(failed);
        throw error;
      });
    }

    function paint() {
      referenceHost.innerHTML = '';
      if (reference) {
        referenceHost.appendChild(h('div', { class: 'image-reference' },
          h('img', { src: reference.dataUrl, alt: '参考图' }),
          h('div', { class: 'image-reference-copy' }, h('strong', null, reference.name),
            h('small', null, (reference.size / 1024).toFixed(0) + ' KB · 将作为编辑参考')),
          h('button', {
            type: 'button', class: 'icon-btn image-reference-remove', 'aria-label': '移除参考图',
            onclick: removeReference
          }, h('span', { html: U.ic('close', 17) }))
        ));
      }
      settingsHost.innerHTML = '';
      settingsHost.append(modelLabel, settingsButton, countButton);
      modelLabel.textContent = model;
      settingsButton.querySelector('b').textContent = size.label + ' · ' + quality.label;
      countButton.querySelector('b').textContent = String(count);
      authHost.innerHTML = '';
      if (!global.Api.AUTH.isLogged()) {
        authHost.appendChild(h('div', { class: 'image-auth-note' },
          h('span', { html: U.ic('lock', 18) }),
          h('span', null, '登录后使用你的账户生成图片'),
          h('button', { type: 'button', class: 'btn btn-primary', onclick: authLogin }, '登录')));
      } else if (state.config === 'loading' || state.auth === 'loading') {
        authHost.appendChild(h('div', { class: 'image-auth-note image-auth-loading' },
          h('span', { class: 'image-spinner small' }), h('span', null, '正在连接生图服务…')));
      } else if (state.auth === 'error') {
        authHost.appendChild(h('div', { class: 'image-auth-note error' },
          h('span', { html: U.ic('alert', 18) }), h('span', null, state.error),
          h('button', { type: 'button', class: 'image-retry', onclick: function () { bootstrap(true); } }, '重试')));
      }
      generateButton.hidden = !global.Api.AUTH.isLogged();
      updateComposer();
      renderPromptExamples();
    }

    function bootstrap(force) {
      var revision = ++state.bootRevision;
      state.auth = global.Api.AUTH.isLogged() ? 'loading' : 'guest';
      state.config = 'loading';
      state.error = '';
      paint();
      global.Api.canvasConfig().then(function (config) {
        if (disposed || revision !== state.bootRevision) return;
        configData = config;
        model = configModel(config);
        state.config = 'ready';
        paint();
        if (!global.Api.AUTH.isLogged()) return null;
        return App.canvasSession(!!force).then(function (jwt) {
          if (disposed || revision !== state.bootRevision) return;
          state.auth = 'ready';
          paint();
          loadHistory(jwt);
          return jwt;
        });
      }).catch(function (error) {
        if (disposed || revision !== state.bootRevision) return;
        state.config = 'error';
        state.auth = 'error';
        state.error = errorMessage(error);
        paint();
        statusHost.textContent = state.error;
        statusHost.classList.add('error');
      });
    }

    var composer = h('section', { class: 'image-composer' },
      h('div', { class: 'image-composer-head' },
        h('div', null, h('strong', null, '创作用于当前账号'), h('small', null, '模型与额度跟随平台同步')),
        h('button', { type: 'button', class: 'image-prompt-refresh', 'aria-label': '换一组提示词灵感',
          onclick: function () { loadPrompts(); } }, h('span', { html: U.ic('refresh', 15) }), '灵感')),
      promptInput,
      referenceHost,
      h('div', { class: 'image-composer-foot' },
        promptButton,
        h('div', { class: 'image-compose-meta' }, settingsHost),
        h('div', { class: 'image-compose-main' }, generateButton))
    );
    page.appendChild(composer);
    page.appendChild(authHost);
    page.appendChild(submitError);
    page.appendChild(h('div', { class: 'image-status-line' }, statusHost,
      h('button', { type: 'button', class: 'image-refresh', 'aria-label': '刷新生图记录',
        onclick: function () { syncTaskHistory().catch(function () {}); } },
        h('span', { html: U.ic('refresh', 15) }), '刷新')));
    page.appendChild(h('section', { class: 'image-section' },
      h('div', { class: 'image-section-head' }, h('h2', null, '最近生成'),
        h('small', null, '任务会自动刷新')),
      historyHost));
    page.appendChild(h('section', { class: 'image-section image-inspiration-section' },
      h('div', { class: 'image-section-head' }, h('h2', null, '提示词灵感'), h('button', {
        type: 'button', class: 'image-section-link', onclick: function () { global.Api.AUTH.isLogged() ? loadPrompts() : U.toast('登录后查看提示词库', 'err'); }
      }, '换一组 ›')),
      examplesHost));

    page.addEventListener('pp:page-activate', function () {
      if (!global.Api.AUTH.isLogged()) {
        paint();
        return;
      }
      if (state.auth === 'ready') syncTaskHistory().catch(function () {});
      else if (state.auth === 'guest' || state.auth === 'error') bootstrap(false);
    });
    page.addEventListener('pp:page-dispose', function () {
      disposed = true;
      clearTimeout(pollTimer);
    });
    page.addEventListener('pp:page-deactivate', function () {
      clearTimeout(pollTimer);
    });

    paint();
    bootstrap(false);
    loadPrompts();
    return page;
  }

  global.PagesImage = {
    render: render,
    imageUrls: imageUrls,
    imageSrc: imageSrc,
    statusOf: statusOf,
    taskId: taskId,
    modelOf: configModel,
    sizes: SIZES.slice(),
    channelOf: channelOf,
    validateReference: validateReference,
    pickNativeImage: pickNativeImage,
    createTask: createCanvasTask,
    openResult: openChatResult,
    errorMessage: errorMessage
  };
})(window);
