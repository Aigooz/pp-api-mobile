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
  var PREFERRED_IMAGE_MODEL = 'gpt-image-2.6';
  var PREFERRED_IMAGE_GROUP = '图创空间';
  var FALLBACK_MODEL = PREFERRED_IMAGE_MODEL;
  // Keep the official remote-channel implementation in place so it can be
  // re-enabled centrally when the upstream service is healthy again.
  var SHOW_OFFICIAL_IMAGE_CHANNEL = false;
  var IMAGE_MODEL_RE = /(gpt-image|dall-?e|flux|seedream|imagen|wanx|qwen-image|nano-banana|midjourney|ideogram|recraft)/i;
  var IMAGE_GROUP_RE = /(图创|图像|绘图|生图|image|canvas|gpt-image)/i;
  var WORKFLOW_PROTOCOLS = ['comfyui', 'runninghub'];
  var TERMINAL = ['completed', 'complete', 'done', 'succeeded', 'success'];
  var FAILED = ['failed', 'error', 'cancelled', 'canceled'];
  var PENDING = ['queued', 'pending', 'submitted', 'starting'];
  var RUNNING = ['running', 'processing', 'in_progress', 'in-progress', 'generating'];
  var LOCAL_TASK_LIMIT = 30;
  var localTaskTrimNotice = 0;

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

  function configDataOf(config) {
    return config && config.data || config || {};
  }

  function modelChannelOf(config) {
    var data = configDataOf(config);
    return data.modelChannel || data.model_channel || {};
  }

  function isWorkflowProtocol(protocol) {
    return WORKFLOW_PROTOCOLS.indexOf(safeText(protocol).toLowerCase()) >= 0;
  }

  function userModelConfigOf(userConfig) {
    var data = configDataOf(userConfig);
    var nested = data.config || {};
    var modelConfig = data.modelConfig || data.model_config ||
      nested.modelConfig || nested.model_config || {};
    if (modelConfig && typeof modelConfig === 'object' &&
        (modelConfig.localChannels || modelConfig.local_channels || modelConfig.channelMode || modelConfig.channel_mode)) {
      return modelConfig;
    }
    if (data.localChannels || data.local_channels || data.channelMode || data.channel_mode) return data;
    return modelConfig && typeof modelConfig === 'object' ? modelConfig : {};
  }

  function accountChannelsOf(userConfig) {
    var modelConfig = userModelConfigOf(userConfig);
    var raw = listOf(modelConfig.localChannels || modelConfig.local_channels);
    var channels = raw.map(function (channel, index) {
      if (!channel || typeof channel !== 'object') return null;
      // The Canvas client also normalizes legacy IDs. Never retain API keys or
      // other credentials returned by the account config.
      return {
        id: safeText(channel.id || channel.channelId || channel.channel_id) || 'local-' + (index + 1),
        name: safeText(channel.name || channel.title) || '本地渠道 ' + (index + 1),
        remark: safeText(channel.remark || channel.description),
        protocol: safeText(channel.protocol) || 'openai',
        baseUrl: safeText(channel.baseUrl || channel.base_url),
        enabled: channel.enabled,
        disabled: channel.disabled,
        models: modelNames(channel.models || channel.availableModels || channel.imageModels),
        modelCapabilities: channel.modelCapabilities || channel.model_capabilities || {},
        channelMode: 'local'
      };
    }).filter(Boolean);
    if (!raw.length && (modelConfig.baseUrl || modelConfig.base_url ||
        modelNames(modelConfig.models || modelConfig.imageModels).length)) {
      channels.push({
        id: 'local-default',
        name: '本地直连',
        protocol: 'openai',
        baseUrl: safeText(modelConfig.baseUrl || modelConfig.base_url),
        models: modelNames(modelConfig.models || modelConfig.imageModels),
        modelCapabilities: modelConfig.modelCapabilities || modelConfig.model_capabilities || {},
        channelMode: 'local'
      });
    }
    return channels.filter(function (channel) { return !isWorkflowProtocol(channel.protocol); });
  }

  function canvasUserOf(identity) {
    var data = configDataOf(identity);
    if (data.user && typeof data.user === 'object') return data.user;
    return data && typeof data === 'object' ? data : {};
  }

  function allowRemoteChannels(config, identity) {
    if (!SHOW_OFFICIAL_IMAGE_CHANNEL) return false;
    var channelConfig = modelChannelOf(config);
    var user = canvasUserOf(identity);
    return safeText(user.role).toLowerCase() === 'admin' ||
      channelConfig.allowUserRemoteChannel === true ||
      channelConfig.allow_user_remote_channel === true;
  }

  function accountChannelMode(config, identity, userConfig) {
    if (!allowRemoteChannels(config, identity)) return 'local';
    var channelConfig = modelChannelOf(config);
    var allowCustom = channelConfig.allowCustomChannel === true ||
      channelConfig.allow_custom_channel === true;
    if (!allowCustom) return 'remote';
    var modelConfig = userModelConfigOf(userConfig);
    var preferred = safeText(modelConfig.channelMode || modelConfig.channel_mode).toLowerCase();
    return preferred === 'local' ? 'local' : 'remote';
  }

  function listOf(value) {
    if (Array.isArray(value)) return value;
    if (value && Array.isArray(value.items)) return value.items;
    return value === null || value === undefined || value === '' ? [] : [value];
  }

  function uniqueText(values) {
    var seen = Object.create(null);
    return values.map(safeText).filter(function (value) {
      var key = value.toLowerCase();
      if (!value || seen[key]) return false;
      seen[key] = true;
      return true;
    });
  }

  function modelNames(value) {
    return uniqueText(listOf(value).map(function (item) {
      if (typeof item === 'string') return item;
      return item && (item.name || item.id || item.model);
    }));
  }

  function sameText(left, right) {
    return safeText(left).toLowerCase() === safeText(right).toLowerCase();
  }

  function hasImageMode(value) {
    if (!value || typeof value !== 'object') return false;
    var pricing = value.pricing || {};
    return [value.mode, value.type, value.billing_mode, pricing.billing_mode].some(function (mode) {
      return /^image(?:$|[-_\s])/i.test(safeText(mode));
    });
  }

  function isImageModel(value) {
    var name = typeof value === 'string' ? value : value && (value.name || value.id || value.model);
    return hasImageMode(value) || IMAGE_MODEL_RE.test(safeText(name)) || sameText(name, PREFERRED_IMAGE_MODEL);
  }

  function channelModels(channel) {
    var models = modelNames(channel && (channel.models || channel.availableModels || channel.imageModels));
    var capabilities = channel && (channel.modelCapabilities || channel.model_capabilities);
    if (capabilities && typeof capabilities === 'object' && !Array.isArray(capabilities)) {
      models = uniqueText(models.concat(Object.keys(capabilities)));
    }
    return models;
  }

  function imageCapabilityOf(channel, model) {
    var capabilities = channel && (channel.modelCapabilities || channel.model_capabilities);
    if (!capabilities || typeof capabilities !== 'object' || Array.isArray(capabilities) ||
        !Object.prototype.hasOwnProperty.call(capabilities, model)) return null;
    return capabilities[model];
  }

  function isImageCapability(value) {
    if (Array.isArray(value)) return value.some(isImageCapability);
    if (value && typeof value === 'object') {
      value = value.capability || value.type || value.mode || '';
    }
    return /^image(?:$|[-_\s])/i.test(safeText(value));
  }

  function isChannelImageModel(channel, model) {
    var capability = imageCapabilityOf(channel, model);
    if (capability !== null) return isImageCapability(capability);
    return isImageModel(model);
  }

  function isChannelEnabled(channel) {
    if (!channel) return false;
    return channel.enabled !== false && channel.enabled !== 0 && channel.enabled !== 'false' &&
      channel.disabled !== true;
  }

  function isImageChannel(channel) {
    if (!channel) return false;
    if (isWorkflowProtocol(channel.protocol)) return false;
    if (IMAGE_GROUP_RE.test(safeText(channel.name || channel.remark))) return true;
    return channelModels(channel).some(function (model) {
      return isChannelImageModel(channel, model);
    });
  }

  function plazaGroups(plaza) {
    var data = plaza && (plaza.groups ? plaza : plaza.data) || plaza || {};
    return Array.isArray(data.groups) ? data.groups : [];
  }

  function isImageGroup(group) {
    if (!group) return false;
    if (sameText(group.name, PREFERRED_IMAGE_GROUP) || hasImageMode(group)) return true;
    if (IMAGE_GROUP_RE.test([group.name, group.description, group.remark].map(safeText).join(' '))) return true;
    return listOf(group.models).some(isImageModel);
  }

  function channelSupports(channel, model) {
    var models = channelModels(channel);
    if (models.length) return models.some(function (name) {
      return sameText(name, model) && isChannelImageModel(channel, name);
    });
    return isImageChannel(channel);
  }

  function bestChannelFor(groupName, model, channels) {
    return channels.filter(function (channel) {
      return safeText(channel.id) && isChannelEnabled(channel) && channelSupports(channel, model);
    }).sort(function (left, right) {
      function score(channel) {
        var value = 0;
        if (channel.channelMode === 'local') value += 240;
        if (sameText(channel.name, PREFERRED_IMAGE_GROUP)) value += 120;
        if (sameText(channel.name, groupName)) value += 80;
        if (channelModels(channel).some(function (name) { return sameText(name, model); })) value += 40;
        if (isImageChannel(channel)) value += 20;
        return value;
      }
      return score(right) - score(left);
    })[0] || null;
  }

  function resolveImageTarget(config, plaza, options) {
    options = options || {};
    var channelConfig = modelChannelOf(config);
    var publicChannels = listOf(channelConfig.channels).map(function (channel) {
      return Object.assign({}, channel || {}, { channelMode: 'remote' });
    }).filter(function (channel) { return !isWorkflowProtocol(channel.protocol); });
    var localChannels = Array.isArray(options.localChannels) ? options.localChannels : [];
    var channels = (options.allowRemote === true ? publicChannels : localChannels).filter(function (channel) {
      return channel && safeText(channel.id) && isChannelEnabled(channel) &&
        !isWorkflowProtocol(channel.protocol);
    });
    var preferredModel = safeText(options.preferredModel);
    var preferredChannelId = safeText(options.preferredChannelId);
    var availableModels = modelNames(channelConfig.availableModels);
    var defaultModels = modelNames([
      channelConfig.defaultImageModel, channelConfig.default_image_model,
      channelConfig.defaultModel
    ]).filter(isImageModel);
    var groups = plazaGroups(plaza).filter(isImageGroup);
    var candidates = [];
    var candidateKeys = Object.create(null);

    function addCandidate(group, model, channel) {
      if (!channel || !model) return;
      var groupName = safeText(group && group.name) || safeText(channel.name) || PREFERRED_IMAGE_GROUP;
      var key = [safeText(channel.channelMode), safeText(channel.id), groupName.toLowerCase(), model.toLowerCase()].join(':');
      if (candidateKeys[key]) return;
      candidateKeys[key] = true;
      var score = 0;
      if (sameText(model, preferredModel)) score += 2200;
      if (sameText(model, PREFERRED_IMAGE_MODEL)) score += preferredModel ? 500 : 1000;
      if (sameText(channel.id, preferredChannelId)) score += 1000;
      if (sameText(groupName, PREFERRED_IMAGE_GROUP)) score += 500;
      if (isImageModel(model)) score += 100;
      if (isImageGroup(group)) score += 40;
      if (sameText(channel.name, PREFERRED_IMAGE_GROUP)) score += 200;
      if (sameText(channel.name, groupName)) score += 80;
      if (defaultModels.some(function (name) { return sameText(name, model); })) score += 60;
      if (availableModels.some(function (name) { return sameText(name, model); })) score += 30;
      if (channelModels(channel).some(function (name) { return sameText(name, model); })) score += 20;
      candidates.push({
        model: model,
        groupName: groupName,
        groupId: safeText(group && group.id),
        channelId: safeText(channel.id),
        channelName: safeText(channel.name) || safeText(groupName),
        channelMode: channel.channelMode === 'remote' ? 'remote' : 'local',
        channel: channel,
        group: group || null,
        score: score
      });
    }

    groups.forEach(function (group) {
      var names = modelNames(group.models);
      if (!names.length && isImageGroup(group)) {
        names = uniqueText([PREFERRED_IMAGE_MODEL].concat(defaultModels, availableModels));
      }
      names.filter(isImageModel).forEach(function (name) {
        addCandidate(group, name, bestChannelFor(group.name, name, channels));
      });
    });

    channels.forEach(function (channel) {
      var names = channelModels(channel);
      if (!names.length && isImageChannel(channel)) {
        names = uniqueText([PREFERRED_IMAGE_MODEL].concat(defaultModels, availableModels));
      }
      names.filter(function (name) {
        return isChannelImageModel(channel, name) ||
          defaultModels.some(function (item) { return sameText(item, name); }) ||
          availableModels.some(function (item) { return sameText(item, name); });
      }).forEach(function (name) {
        var group = groups.filter(function (item) {
          return modelNames(item.models).some(function (model) { return sameText(model, name); });
        })[0] || groups.filter(function (item) {
          return sameText(item.name, channel.name);
        })[0] || null;
        addCandidate(group || { name: channel.name }, name, channel);
      });
    });

    candidates.sort(function (left, right) {
      return right.score - left.score || left.model.localeCompare(right.model) ||
        left.groupName.localeCompare(right.groupName) || left.channelName.localeCompare(right.channelName);
    });
    return candidates[0] || null;
  }

  function configModel(config) {
    var target = resolveImageTarget(config, null, { allowRemote: SHOW_OFFICIAL_IMAGE_CHANNEL });
    if (target) return target.model;
    var data = configDataOf(config);
    var channel = data.modelChannel || data.model_channel || {};
    var models = modelNames(channel.availableModels || channel.models).filter(isImageModel);
    return safeText(channel.defaultImageModel || channel.default_image_model ||
      channel.defaultModel || models[0]);
  }

  function channelOf(config) {
    var target = resolveImageTarget(config, null, { allowRemote: SHOW_OFFICIAL_IMAGE_CHANNEL });
    return target && target.channel || null;
  }

  function aspectOf(size) {
    var pair = String(size || '').split('x').map(Number);
    return pair[0] > 0 && pair[1] > 0 ? pair[0] / pair[1] : 1;
  }

  function localTaskKey() {
    return 'image_tasks:' + (global.Api.AUTH.currentId() || 'guest');
  }

  function trimLocalTasks(tasks) {
    var source = Array.isArray(tasks) ? tasks : [];
    var valid = source.filter(function (task) {
      return task && (isRunning(task) || isFailed(task));
    });
    var runningCount = valid.filter(isRunning).length;
    var retainedOther = Math.max(0, LOCAL_TASK_LIMIT - runningCount);
    var kept = [];
    var dropped = 0;
    valid.forEach(function (task) {
      if (isRunning(task)) {
        kept.push(task);
      } else if (retainedOther > 0) {
        retainedOther--;
        kept.push(task);
      } else {
        dropped++;
      }
    });
    if (dropped) localTaskTrimNotice += dropped;
    return { tasks: kept, dropped: dropped, removed: source.length - kept.length };
  }

  function consumeLocalTaskTrimNotice() {
    var count = localTaskTrimNotice;
    localTaskTrimNotice = 0;
    return count;
  }

  function loadLocalTasks() {
    var list = U.store.get(localTaskKey(), []);
    if (!Array.isArray(list)) return [];
    var sanitized = list.filter(function (task) { return task && (task.id || task.status); }).map(function (task) {
      // Keep only metadata locally. Remote image URLs stay in the server history.
      var clone = Object.assign({}, task);
      delete clone.image_urls;
      delete clone.image_url;
      delete clone.url;
      delete clone.result_url;
      return clone;
    });
    var trimmed = trimLocalTasks(sanitized);
    if (trimmed.removed) U.store.set(localTaskKey(), trimmed.tasks);
    return trimmed.tasks;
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
    var trimmed = trimLocalTasks(tasks);
    U.store.set(localTaskKey(), trimmed.tasks);
    return trimmed;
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
    var target = options.target || resolveImageTarget(options.config, options.plaza, {
      localChannels: options.localChannels,
      allowRemote: options.allowRemote === true
    });
    var model = safeText(options.model) || target && target.model;
    var size = safeText(options.size) || '1024x1024';
    var quality = safeText(options.quality) || 'auto';
    var clientTaskId = safeText(options.clientTaskId) ||
      'pp-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    var channelId = safeText(options.channelId || target && target.channelId);
    if (!model || !channelId) return Promise.reject(new Error('未找到可用的生图模型与渠道'));
    var payload = {
      endpoint: options.reference ? '/images/edits' : '/images/generations',
      nodeId: '', source: 'canvas', sourceId: '', clientTaskId: clientTaskId,
      prompt: prompt, channelId: channelId,
      request: { model: model, prompt: prompt, n: 1, size: size }
    };
    if (quality && quality !== 'auto') payload.request.quality = quality;
    var task = options.reference
      ? global.Api.canvasEdit(options.jwt, payload, options.reference, channelId, target.channelMode)
      : global.Api.canvasCreateTask(options.jwt, payload, channelId, target.channelMode);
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

    var target = null;
    var model = '';
    var configData = null;
    var plazaData = null;
    var accountChannels = [];
    var remoteChannelsAllowed = false;
    var settingsKey = 'image_settings:' + (global.Api.AUTH.currentId() || 'guest');
    var started = false;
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
      target: 'loading',
      error: '',
      localTrimNotice: 0
    };
    function saveSettings() {
      U.store.set(settingsKey, { size: size.key, count: count, quality: quality.key });
    }
    var pollTimer = 0;
    var pollInFlight = false;
    var disposed = false;
    var pageActive = false;
    var pollingPausedAt = 0;
    var pollEpoch = 0;
    var pollDelay = 1800;
    var pollWatches = Object.create(null);
    var visibleSyncInFlight = false;
    var pageGeneration = 0;
    var POLL_MAX_DELAY = 30000;
    var POLL_REQUEST_TIMEOUT = 45000;
    var POLL_TOTAL_TIMEOUT = 30 * 60 * 1000;
    var POLL_STALL_TIMEOUT = 10 * 60 * 1000;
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
      class: 'image-prompt', rows: '6', maxlength: '4000',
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
    }, h('span', { class: 'image-attach-icon', html: U.ic('plus', 19) }),
      h('span', { class: 'image-attach-copy' },
        h('strong', null, '添加参考图'),
        h('small', null, '支持 PNG、JPG、WebP')),
      h('span', { class: 'image-attach-action' }, '选择'));
    var modelName = h('strong', { class: 'image-target-model' }, '正在匹配生图模型');
    var targetMeta = h('small', { class: 'image-target-meta' }, '正在读取模型广场与生图设置…');
    var targetStatus = h('span', { class: 'image-target-state' }, '连接中');
    var targetHost = h('div', { class: 'image-target' },
      h('span', { class: 'image-target-icon', html: U.ic('image', 20) }),
      h('span', { class: 'image-target-copy' }, modelName, targetMeta),
      targetStatus);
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
    var historyHint = h('small', null, '任务会自动刷新');
    var examplesHost = h('div', { class: 'image-examples' });
    var statusHost = h('div', { class: 'image-status' });
    var submitError = h('div', { class: 'image-submit-error', hidden: true });
    var promptCount = h('small', { class: 'image-prompt-count' }, '0 / 4000');

    function updateComposer() {
      var hasPrompt = !!safeText(promptInput.value);
      var targetReady = !!(target && target.model && target.channelId);
      generateButton.disabled = !hasPrompt || state.submitting || !targetReady ||
        !global.Api.AUTH.isLogged() || state.auth !== 'ready';
      generateButton.classList.toggle('is-loading', state.submitting);
      generateButton.setAttribute('aria-busy', state.submitting ? 'true' : 'false');
      generateButton.lastElementChild.textContent = state.submitting ? '生成中' : '生成';
      if (state.submitting) generateButton.firstElementChild.innerHTML = U.ic('clock', 18);
      else generateButton.firstElementChild.innerHTML = U.ic('sparkle', 18);
      promptCount.textContent = promptInput.value.length + ' / 4000';
      submitError.hidden = !!state.submitting || !state.error;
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
          h('span', null, '当前使用'),
          h('strong', { class: 'image-current-model' }, model || '未匹配'),
          h('small', { class: 'image-current-group' }, '分组 · ' + (target && target.groupName || '等待模型广场')),
          h('small', { class: 'image-current-channel' },
            '渠道 · ' + (target && target.channelName || '等待生图渠道') +
            (target && target.channelId ? ' · ' + target.channelId : '')))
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
      var card = h('article', {
        class: 'image-card',
        'data-task-id': id,
        role: urls.length ? 'button' : null,
        tabindex: urls.length ? '0' : null,
        'aria-label': urls.length ? '查看生成结果' : null
      });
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
      } else if (isFailed(task)) {
        visual.appendChild(h('div', { class: 'image-broken' },
          h('span', { html: U.ic('alert', 24) }), h('strong', null, '生成失败'),
          h('small', null, safeText(task.error && (task.error.message || task.error) || '可以调整提示词后重试'))));
      } else if (isRunning(task)) {
        visual.appendChild(h('div', { class: 'image-pending' },
          h('span', { class: 'image-spinner' }),
          h('strong', null, PENDING.indexOf(status) >= 0 ? '等待生成' : '正在生成'),
          h('small', null, fromHistory ? '任务仍在处理，稍后自动刷新' : '结果会自动出现在这里')));
      } else {
        visual.appendChild(h('div', { class: 'image-card-broken' },
          h('span', { html: U.ic('image', 24) }), '结果已过期'));
      }
      card.appendChild(visual);
      var copy = h('div', { class: 'image-card-copy' },
        h('strong', { title: taskPrompt(task) }, taskPrompt(task)),
        h('small', null, [safeText(task.model || model), safeText(task.groupName || task.group_name),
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
      if (urls.length) {
        var openCard = function (event) {
          if (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Spacebar') return;
          event.preventDefault();
          event.stopPropagation();
          openResult(task, task, deleteTask);
        };
        card.addEventListener('click', openCard);
        card.addEventListener('keydown', openCard);
      }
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
      var trimmed = consumeLocalTaskTrimNotice();
      if (trimmed) state.localTrimNotice += trimmed;
      historyHint.textContent = state.localTrimNotice ?
        '已清理 ' + state.localTrimNotice + ' 条较早记录，进行中的任务会保留' : '任务会自动刷新';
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

    function isAuthError(error) {
      return !!error && (error.status === 401 || error.code === 'CANVAS_AUTH' ||
        error.code === 'UNAUTHORIZED');
    }

    function isDocumentHidden() {
      return !!(global.document && (global.document.hidden ||
        global.document.visibilityState === 'hidden'));
    }

    function isTaskPollingActive() {
      return !disposed && started && pageActive && !isDocumentHidden();
    }

    function clearPollTimer() {
      if (pollTimer) clearTimeout(pollTimer);
      pollTimer = 0;
    }

    function cancelTaskPolling() {
      clearPollTimer();
      pollEpoch++;
    }

    function pauseTaskPolling() {
      if (!pollingPausedAt) pollingPausedAt = Date.now();
      cancelTaskPolling();
    }

    function resumePollClock() {
      if (!pollingPausedAt) return;
      var pausedFor = Math.max(0, Date.now() - pollingPausedAt);
      pollingPausedAt = 0;
      Object.keys(pollWatches).forEach(function (key) {
        var watch = pollWatches[key];
        if (!watch) return;
        watch.startedAt += pausedFor;
        watch.lastProgressAt += pausedFor;
      });
    }

    function resetPollBackoff() {
      pollDelay = 1800;
    }

    function growPollBackoff() {
      pollDelay = Math.min(POLL_MAX_DELAY, Math.max(1800, pollDelay * 2));
      return pollDelay;
    }

    function withTimeout(promise, timeoutMs) {
      return new Promise(function (resolve, reject) {
        var timer = setTimeout(function () {
          reject({ code: 'POLL_TIMEOUT', message: '进度刷新请求超时' });
        }, timeoutMs);
        Promise.resolve(promise).then(function (value) {
          clearTimeout(timer);
          resolve(value);
        }, function (error) {
          clearTimeout(timer);
          reject(error);
        });
      });
    }

    function setPollStatus(message, failed) {
      statusHost.textContent = message || '';
      statusHost.classList.toggle('active', !!message && !failed);
      statusHost.classList.toggle('error', !!failed);
    }

    function markTaskAuthError(error) {
      cancelTaskPolling();
      state.auth = 'error';
      state.history = 'error';
      state.error = errorMessage(error || { status: 401 });
      paint();
      setPollStatus(state.error + '，请点刷新或重试恢复', true);
    }

    function pollWatchKey(task) {
      return clientTaskId(task) || taskId(task) || taskKeys(task)[0] || '';
    }

    function pollProgressSignature(task) {
      if (!task) return '';
      return JSON.stringify([
        statusOf(task),
        safeText(task.updated_at || task.updatedAt || task.progress_updated_at),
        safeText(task.progress || task.progress_text || task.percent || task.progress_percent),
        imageUrls(task),
        safeText(task.error && (task.error.message || task.error))
      ]);
    }

    function pollWatch(task, now) {
      var key = pollWatchKey(task);
      if (!key) return null;
      var watch = pollWatches[key];
      if (!watch) {
        watch = {
          startedAt: now,
          lastProgressAt: now,
          signature: pollProgressSignature(task)
        };
        pollWatches[key] = watch;
      }
      return watch;
    }

    function updatePollWatches(values, now) {
      var progressed = false;
      state.tasks.filter(isRunning).forEach(function (task) {
        var responseTask = values.filter(function (value) {
          return sameTask(value, task);
        })[0] || task;
        var watch = pollWatch(task, now);
        if (!watch) return;
        var signature = pollProgressSignature(responseTask);
        if (watch.signature !== signature) {
          watch.signature = signature;
          watch.lastProgressAt = now;
          progressed = true;
        }
      });
      var liveKeys = Object.create(null);
      state.tasks.filter(isRunning).forEach(function (task) {
        var key = pollWatchKey(task);
        if (key) liveKeys[key] = true;
      });
      Object.keys(pollWatches).forEach(function (key) {
        if (!liveKeys[key]) delete pollWatches[key];
      });
      return progressed;
    }

    function expireStalledTasks(now) {
      var expired = [];
      state.tasks.slice().forEach(function (task) {
        if (!isRunning(task)) return;
        var watch = pollWatch(task, now);
        if (!watch) return;
        var totalAge = now - watch.startedAt;
        var stalledFor = now - watch.lastProgressAt;
        if (totalAge < POLL_TOTAL_TIMEOUT && stalledFor < POLL_STALL_TIMEOUT) return;
        var reason = totalAge >= POLL_TOTAL_TIMEOUT ?
          '任务等待时间过长，已停止自动刷新' :
          '任务长时间没有新的进度，已停止自动刷新';
        expired.push(mergeTaskRecords(task, {
          status: 'failed',
          error: reason + '，点击刷新继续查询',
          pollTimedOut: true,
          updated_at: new Date(now).toISOString()
        }));
        var key = pollWatchKey(task);
        if (key) delete pollWatches[key];
      });
      expired.forEach(updateTask);
      return expired.length;
    }

    function loadHistory(jwt) {
      if (!target || !target.channelId) return Promise.resolve();
      pageGeneration++;
      var generation = pageGeneration;
      state.history = 'loading';
      paintHistory();
      return global.Api.canvasTasks(jwt, target.channelId, target.channelMode).then(function (tasks) {
        if (disposed || generation !== pageGeneration) return;
        state.tasks = mergeTasks(tasks);
        state.history = 'ready';
        paintHistory();
        resumeTasks(jwt, { reset: true });
      }).catch(function (error) {
        if (disposed || generation !== pageGeneration) return;
        state.history = 'error';
        state.tasks = mergeTasks([]);
        if (isAuthError(error)) {
          markTaskAuthError(error);
          return;
        }
        paintHistory();
        setPollStatus('生图记录同步失败，稍后自动重试', true);
        if (isTaskPollingActive() && state.tasks.some(isRunning)) {
          growPollBackoff();
          resumeTasks(jwt, { delay: pollDelay });
        }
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
      if (!isRunning(task)) {
        var key = pollWatchKey(task);
        if (key) delete pollWatches[key];
      }
    }

    function deleteTask(task) {
      var id = taskId(task);
      if (!id) return;
      var taskRecord = task;
      function removeLocal() {
        var watchKey = pollWatchKey(taskRecord);
        if (watchKey) delete pollWatches[watchKey];
        state.tasks = state.tasks.filter(function (item) { return !sameTask(item, taskRecord); });
        saveLocalTasks(loadLocalTasks().filter(function (item) { return !sameTask(item, taskRecord); }));
        U.closeOverlay();
        paintHistory();
        U.toast('已删除记录', 'ok');
      }
      if (!global.Api.AUTH.isLogged() || (task.localOnly && isFailed(task)) || /^local:/.test(id)) {
        removeLocal();
        return;
      }
      if (!target || !target.channelId) {
        U.toast('生图渠道尚未就绪，请稍后再试', 'err');
        return;
      }
      global.App.canvasSession().then(function (jwt) {
        return global.Api.canvasDeleteTask(jwt, id, target.channelId, target.channelMode);
      }).then(removeLocal)
        .catch(function (error) { U.toast(errorMessage(error), 'err'); });
    }

    function resumeTasks(jwt, options) {
      options = options || {};
      clearPollTimer();
      if (!isTaskPollingActive() || !target || !target.channelId) return;
      if (options.reset) resetPollBackoff();
      var ids = state.tasks.filter(isRunning).map(taskId).filter(Boolean);
      setPollStatus(ids.length ? '正在等待 ' + ids.length + ' 个生成任务' : '', false);
      if (!ids.length) return;
      if (!jwt) {
        setPollStatus('生图登录状态尚未就绪，请点刷新重试', true);
        return;
      }
      statusHost.classList.add('active');
      var epoch = pollEpoch;
      var delay = typeof options.delay === 'number' && isFinite(options.delay) ? options.delay : pollDelay;
      pollTimer = setTimeout(function () {
        pollTimer = 0;
        poll(jwt, ids, epoch);
      }, delay);
    }

    function poll(jwt, ids, epoch) {
      if (!isTaskPollingActive() || epoch !== pollEpoch) return;
      if (pollInFlight) {
        resumeTasks(jwt, { delay: 1800 });
        return;
      }
      pollInFlight = true;
      withTimeout(Promise.resolve().then(function () {
        return global.Api.canvasTaskStatus(jwt, ids, target && target.channelId,
          target && target.channelMode);
      }), POLL_REQUEST_TIMEOUT).then(function (tasks) {
        if (disposed || epoch !== pollEpoch || !isTaskPollingActive()) return;
        var values = arrOf(tasks);
        values.forEach(updateTask);
        var now = Date.now();
        var progressed = updatePollWatches(values, now);
        var expired = expireStalledTasks(now);
        var pending = state.tasks.filter(isRunning).length;
        paintHistory();
        if (expired && !pending) {
          setPollStatus('任务刷新等待超时，已停止自动刷新，请点刷新继续查询', true);
          return;
        }
        if (expired) {
          setPollStatus(expired + ' 个任务刷新超时；正在继续等待 ' + pending + ' 个任务', true);
          growPollBackoff();
          resumeTasks(jwt, { delay: pollDelay });
        } else if (pending) {
          if (progressed) resetPollBackoff();
          else growPollBackoff();
          setPollStatus('正在等待 ' + pending + ' 个生成任务', false);
          resumeTasks(jwt, { delay: pollDelay });
        } else {
          resetPollBackoff();
          U.haptic();
          if (values.some(function (task) { return isComplete(task) && !imageUrls(task).length; })) {
            setPollStatus('正在同步生成结果', false);
            loadHistory(jwt);
          } else {
            setPollStatus('', false);
          }
        }
      }).catch(function (error) {
        if (disposed || epoch !== pollEpoch || !isTaskPollingActive()) return;
        if (isAuthError(error)) {
          return Promise.resolve().then(function () {
            return global.App.canvasSession(true);
          }).then(function (fresh) {
            if (disposed || epoch !== pollEpoch || !isTaskPollingActive()) return;
            if (!fresh) throw { status: 401, code: 'CANVAS_AUTH', message: '登录状态刷新失败' };
            state.auth = 'ready';
            state.error = '';
            resetPollBackoff();
            resumeTasks(fresh, { reset: true });
          }).catch(function (authError) {
            if (disposed || epoch !== pollEpoch) return;
            markTaskAuthError(authError);
          });
        }
        growPollBackoff();
        var expired = expireStalledTasks(Date.now());
        paintHistory();
        if (expired && !state.tasks.some(isRunning)) {
          setPollStatus('任务刷新等待超时，已停止自动刷新，请点刷新继续查询', true);
          return;
        }
        setPollStatus('进度刷新失败，' + Math.round(pollDelay / 1000) + ' 秒后自动重试', true);
        if (state.tasks.some(isRunning)) resumeTasks(jwt, { delay: pollDelay });
      }).then(function () {
        pollInFlight = false;
      });
    }

    function syncTaskHistory(force) {
      if (disposed || !global.Api.AUTH.isLogged() || !target || !target.channelId) return Promise.resolve();
      return Promise.resolve().then(function () {
        return App.canvasSession(!!force);
      }).then(function (jwt) {
        if (disposed) return;
        if (!jwt) throw { status: 401, code: 'CANVAS_AUTH', message: '登录状态刷新失败' };
        return loadHistory(jwt);
      }).catch(function (error) {
        if (disposed) return;
        if (isAuthError(error)) {
          markTaskAuthError(error);
          return;
        }
        growPollBackoff();
        setPollStatus('生图记录同步失败，' + Math.round(pollDelay / 1000) + ' 秒后自动重试', true);
        if (isTaskPollingActive() && state.tasks.some(isRunning)) {
          clearPollTimer();
          var epoch = pollEpoch;
          pollTimer = setTimeout(function () {
            pollTimer = 0;
            if (epoch === pollEpoch && isTaskPollingActive()) syncTaskHistory(false);
          }, pollDelay);
        }
      });
    }

    function syncVisibleOnce() {
      if (!isTaskPollingActive() || !started || state.auth !== 'ready') return;
      if (visibleSyncInFlight) return;
      visibleSyncInFlight = true;
      cancelTaskPolling();
      resumePollClock();
      syncTaskHistory(false).then(function () {
        visibleSyncInFlight = false;
      }, function () {
        visibleSyncInFlight = false;
      });
    }

    function recoverTaskPolling() {
      if (disposed) return Promise.resolve();
      if (!global.Api.AUTH.isLogged()) {
        paint();
        return Promise.resolve();
      }
      if (state.auth === 'error') {
        bootstrap(true);
        return Promise.resolve();
      }
      cancelTaskPolling();
      resetPollBackoff();
      pollWatches = Object.create(null);
      return syncTaskHistory(true);
    }

    function loadAccountScope(jwt) {
      var identity = global.Api.AUTH.currentId();
      return Promise.all([
        global.Api.canvasAuthMe(jwt).catch(function () { return {}; }),
        global.Api.canvasUserConfig(jwt)
      ]).then(function (values) {
        if (identity !== global.Api.AUTH.currentId()) throw new Error('账号已切换');
        var mode = accountChannelMode(configData, values[0], values[1]);
        var userConfig = userModelConfigOf(values[1]);
        return {
          identity: identity,
          channelMode: mode,
          localChannels: mode === 'local' ? accountChannelsOf(values[1]) : [],
          preferredModel: safeText(userConfig.imageModel || userConfig.image_model),
          preferredChannelId: safeText(userConfig.imageChannelId || userConfig.image_channel_id ||
            userConfig.activeChannelId || userConfig.active_channel_id)
        };
      });
    }

    function applyAccountScope(scope) {
      accountChannels = scope && Array.isArray(scope.localChannels) ? scope.localChannels : [];
      remoteChannelsAllowed = !!(scope && scope.channelMode === 'remote');
      target = resolveImageTarget(configData, plazaData, {
        localChannels: accountChannels,
        allowRemote: remoteChannelsAllowed,
        preferredModel: scope && scope.preferredModel,
        preferredChannelId: scope && scope.preferredChannelId
      });
      model = target && target.model || '';
      state.target = target ? 'ready' : 'error';
      state.config = 'ready';
      state.error = target ? '' : '账号配置中没有可用的生图渠道，请稍后重试';
      return target;
    }

    function submit() {
      var prompt = safeText(promptInput.value);
      if (!prompt || state.submitting) return;
      if (!target || !target.model || !target.channelId) {
        submitError.hidden = false;
        submitError.textContent = state.target === 'error' ? '未找到可用的生图模型与渠道，请重新匹配。' :
          '正在匹配可用的生图模型与渠道，请稍候。';
        return;
      }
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
        return loadAccountScope(jwt).then(function (scope) {
          if (disposed) throw new Error('生图工作台已关闭');
          applyAccountScope(scope);
          paint();
          if (!target || !target.model || !target.channelId) {
            throw new Error('账号中没有可用的生图渠道，请稍后重试');
          }
          var jobs = [];
          for (var i = 0; i < countValue; i++) jobs.push(createOne(jwt, prompt, selectedSize, i));
          return Promise.all(jobs.map(function (job) {
            return job.catch(function (error) {
              return { error: error };
            });
          }));
        });
      }).then(function (results) {
        state.submitting = false;
        var success = results.filter(function (result) { return result && !result.error; });
        var failed = results.filter(function (result) { return result && result.error; });
        if (success.length) {
          success.forEach(function (task) { updateTask(task); });
          U.haptic();
          statusHost.textContent = success.length + ' 个任务已提交';
        }
        paintHistory();
        if (failed.length) {
          submitError.hidden = false;
          submitError.textContent = failed.length + ' 个任务提交失败：' + errorMessage(failed[0].error);
          if (!success.length) U.toast(submitError.textContent, 'err');
        }
        updateComposer();
        if (success.length && success.some(isRunning)) {
          resumeTasks(App.__canvasJwt, { reset: true });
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
      var selected = target;
      var clientTaskId = 'pp-' + Date.now() + '-' + index + '-' + Math.random().toString(36).slice(2, 7);
      var taskBase = {
        clientTaskId: clientTaskId,
        id: clientTaskId,
        source: 'canvas',
        status: 'queued',
        prompt: prompt,
        model: selected.model,
        groupName: selected.groupName,
        channelName: selected.channelName,
        channelId: selected.channelId,
        created_at: new Date().toISOString(),
        localOnly: true
      };
      updateTask(taskBase);
      paintHistory();
      var payload = {
        endpoint: reference ? '/images/edits' : '/images/generations',
        nodeId: '', source: 'canvas', sourceId: '', clientTaskId: clientTaskId,
        prompt: prompt, channelId: selected.channelId,
        request: { model: selected.model, prompt: prompt, n: 1, size: selectedSize }
      };
      if (quality.key !== 'auto') payload.request.quality = quality.key;
      if (reference) {
        payload.endpoint = '/images/edits';
        return global.Api.canvasEdit(jwt, payload, reference, selected.channelId, selected.channelMode).then(function (task) {
          var normalized = Object.assign({}, task || {}, {
            clientTaskId: clientTaskId,
            id: task && taskId(task) || clientTaskId,
            prompt: task && task.prompt || prompt, model: task && task.model || selected.model,
            status: task && task.status || 'queued'
          });
          updateTask(normalized);
          return normalized;
        }).catch(function (error) {
          var failed = Object.assign({}, taskBase, { status: 'failed', error: errorMessage(error) });
          updateTask(failed);
          paintHistory();
          throw error;
        });
      }
      return global.Api.canvasCreateTask(jwt, payload, selected.channelId, selected.channelMode).then(function (task) {
        var normalized = Object.assign({}, task || {}, {
          clientTaskId: clientTaskId,
          id: task && taskId(task) || clientTaskId,
          prompt: task && task.prompt || prompt, model: task && task.model || selected.model,
          status: task && task.status || 'queued'
        });
        updateTask(normalized);
        return normalized;
      }).catch(function (error) {
        var failed = Object.assign({}, taskBase, { status: 'failed', error: errorMessage(error) });
        updateTask(failed);
        paintHistory();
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
      settingsHost.append(settingsButton, countButton);
      modelName.textContent = model || '正在匹配生图模型';
      var targetLabels = target ? [target.groupName, target.channelName]
        .map(safeText)
        .filter(function (label, index, list) {
          return label && list.indexOf(label) === index;
        }) : [];
      targetMeta.textContent = targetLabels.length ? targetLabels.join(' · ') :
        state.target === 'error' ? '模型广场与生图设置暂未匹配' : '正在读取模型广场与生图设置…';
      targetHost.classList.toggle('is-ready', !!(target && target.model && target.channelId));
      targetHost.classList.toggle('is-error', state.target === 'error');
      targetStatus.textContent = target && target.model && target.channelId ? '已匹配' :
        state.target === 'error' ? '未匹配' : '连接中';
      settingsButton.querySelector('b').textContent = size.label + ' · ' + quality.label;
      countButton.querySelector('b').textContent = String(count);
      authHost.innerHTML = '';
      if (!global.Api.AUTH.isLogged()) {
        authHost.appendChild(h('div', { class: 'image-auth-note' },
          h('span', { html: U.ic('lock', 18) }),
          h('span', null, '登录后使用你的账户生成图片'),
          h('button', { type: 'button', class: 'btn btn-primary', onclick: authLogin }, '登录')));
      } else if (state.config === 'loading' || state.auth === 'loading' || state.target === 'loading') {
        authHost.appendChild(h('div', { class: 'image-auth-note image-auth-loading' },
          h('span', { class: 'image-spinner small' }), h('span', null, '正在匹配模型与生图渠道…')));
      } else if (state.auth === 'error') {
        authHost.appendChild(h('div', { class: 'image-auth-note error' },
          h('span', { html: U.ic('alert', 18) }), h('span', null, state.error),
          h('button', { type: 'button', class: 'image-retry', onclick: function () { bootstrap(true); } }, '重试')));
      }
      generateButton.hidden = !global.Api.AUTH.isLogged();
      updateComposer();
      renderPromptExamples();
    }

    function clearTaskScope() {
      cancelTaskPolling();
      pollWatches = Object.create(null);
      pollingPausedAt = 0;
      state.tasks = [];
      state.history = 'loading';
      paintHistory();
    }

    function bootstrap(force) {
      var revision = ++state.bootRevision;
      var identity = global.Api.AUTH.currentId();
      state.auth = global.Api.AUTH.isLogged() ? 'loading' : 'guest';
      state.config = 'loading';
      state.target = 'loading';
      state.error = '';
      target = null;
      model = '';
      setPollStatus('', false);
      paint();
      Promise.all([global.Api.canvasConfig(),
        C.plazaModels ? global.Api.plaza().catch(function () { return null; }) : Promise.resolve(null)])
        .then(function (values) {
        if (disposed || revision !== state.bootRevision) return;
        configData = values[0];
        plazaData = values[1];
        state.config = 'ready';
        clearTaskScope();
        paint();
        if (!global.Api.AUTH.isLogged()) return null;
        return App.canvasSession(!!force).then(function (jwt) {
          if (disposed || revision !== state.bootRevision) return;
          if (identity !== global.Api.AUTH.currentId()) throw new Error('账号已切换');
          return loadAccountScope(jwt).then(function (scope) {
            if (disposed || revision !== state.bootRevision) return null;
            if (identity !== global.Api.AUTH.currentId()) throw new Error('账号已切换');
            applyAccountScope(scope);
            if (!target) {
              state.auth = 'error';
              paint();
              statusHost.textContent = state.error;
              statusHost.classList.add('error');
              return null;
            }
            state.auth = 'ready';
            paint();
            loadHistory(jwt);
            return jwt;
          });
        });
      }).catch(function (error) {
        if (disposed || revision !== state.bootRevision) return;
        state.config = 'error';
        state.target = 'error';
        state.auth = 'error';
        state.error = errorMessage(error);
        paint();
        statusHost.textContent = state.error;
        statusHost.classList.add('error');
      });
    }

    var composer = h('section', { class: 'image-composer', 'aria-label': '生图工作台' },
      h('div', { class: 'image-workbench-head' },
        h('div', null, h('strong', null, '图像创作'), h('small', null, '当前账号 · 生图工作台')),
        h('button', { type: 'button', class: 'image-prompt-refresh', 'aria-label': '换一组提示词灵感',
          onclick: function () { loadPrompts(); } }, h('span', { html: U.ic('refresh', 15) }), '换灵感')),
      targetHost,
      h('div', { class: 'image-prompt-field' },
        h('div', { class: 'image-field-head' },
          h('label', { for: 'image-prompt-input' }, '画面描述'),
          promptCount),
        promptInput,
        h('small', { class: 'image-prompt-hint' }, '描述主体、构图、光线与风格，细节越具体越好。')),
      h('div', { class: 'image-reference-field' },
        h('div', { class: 'image-field-head' },
          h('span', null, '参考图'),
          h('small', { class: 'image-optional' }, '可选')),
        promptButton,
        referenceHost),
      h('div', { class: 'image-option-field' },
        h('div', { class: 'image-field-head' },
          h('span', null, '生成设置'),
          h('small', null, '尺寸、质量与数量')),
        settingsHost),
      h('div', { class: 'image-generate-zone' }, generateButton,
        h('small', { class: 'image-generate-hint' }, '生成结果会保留在当前账号的历史记录中')));
    promptInput.id = 'image-prompt-input';
    page.appendChild(composer);
    page.appendChild(authHost);
    page.appendChild(submitError);
    page.appendChild(h('div', { class: 'image-status-line' }, statusHost,
      h('button', { type: 'button', class: 'image-refresh', 'aria-label': '刷新生图记录',
        onclick: function () { recoverTaskPolling().catch(function () {}); } },
        h('span', { html: U.ic('refresh', 15) }), '刷新')));
    page.appendChild(h('section', { class: 'image-section' },
      h('div', { class: 'image-section-head' }, h('h2', null, '最近生成'),
        historyHint),
      historyHost));
    page.appendChild(h('section', { class: 'image-section image-inspiration-section' },
      h('div', { class: 'image-section-head' }, h('h2', null, '提示词灵感'), h('button', {
        type: 'button', class: 'image-section-link', onclick: function () { global.Api.AUTH.isLogged() ? loadPrompts() : U.toast('登录后查看提示词库', 'err'); }
      }, '换一组 ›')),
      examplesHost));

    page.addEventListener('pp:page-activate', function () {
      pageActive = true;
      if (!isDocumentHidden()) resumePollClock();
      if (!started) {
        started = true;
        bootstrap(false);
        loadPrompts();
        return;
      }
      if (!global.Api.AUTH.isLogged()) {
        paint();
        return;
      }
      if (state.auth === 'ready') syncVisibleOnce();
      else if (state.auth === 'guest' || state.auth === 'error') bootstrap(false);
    });
    page.addEventListener('pp:page-dispose', function () {
      pageActive = false;
      disposed = true;
      pauseTaskPolling();
      if (global.document) {
        global.document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    });
    page.addEventListener('pp:page-deactivate', function () {
      pageActive = false;
      pauseTaskPolling();
    });

    function handleVisibilityChange() {
      if (isDocumentHidden()) {
        pauseTaskPolling();
      } else if (pageActive) {
        resumePollClock();
        syncVisibleOnce();
      }
    }
    if (global.document) {
      global.document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    paint();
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
