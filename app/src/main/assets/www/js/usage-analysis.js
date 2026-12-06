/* Exact time ranges are assembled from complete paginated usage records. */
(function (global) {
  'use strict';
  var U = global.U;
  var PAGE_SIZE = 500;
  var MAX_RECORDS = 20000;
  var PAGE_CONCURRENCY = 4;
  var MAX_PAGE_REQUESTS = 100;
  var TOTAL_TIMEOUT_MS = 60000;

  function parseRange(startDate, startTime, endDate, endTime) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate) ||
        !/^\d{2}:\d{2}$/.test(startTime) || !/^\d{2}:\d{2}$/.test(endTime)) throw new Error('请选择完整的日期和时间');
    var start = new Date(startDate + 'T' + startTime + ':00');
    var end = new Date(endDate + 'T' + endTime + ':00');
    function matches(date, day, time) {
      return isFinite(date.getTime()) && U.ymd(date) === day &&
        String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0') === time;
    }
    if (!matches(start, startDate, startTime) || !matches(end, endDate, endTime) || start > end) {
      throw new Error('请选择有效的起止时间');
    }
    return { start: start, endExclusive: new Date(end.getTime() + 60000), startDate: startDate, endDate: endDate,
      wholeDays: startTime === '00:00' && endTime === '23:59' && start.getTimezoneOffset() === -480 && end.getTimezoneOffset() === -480 };
  }

  function failure(message) { return new Error(message); }
  function metricValue(value) {
    if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'object') return null;
    if (typeof value === 'string' && !value.trim()) return null;
    var number = Number(value);
    return isFinite(number) && number >= 0 ? number : null;
  }
  function metricNumber(row, names) {
    if (!row) return null;
    for (var i = 0; i < names.length; i++) {
      var value = row[names[i]];
      var number = metricValue(value);
      if (number !== null) return number;
    }
    return null;
  }
  function requiredMetric(row, field) {
    var value = metricNumber(row, [field]);
    if (value === null) throw failure('调用记录包含无效的 ' + field + '，无法准确统计');
    return value;
  }
  var IP_FIELDS = ['ip_address', 'client_ip', 'ip', 'ipAddress', 'clientIp', 'client_ip_address', 'request_ip',
    'requestIp', 'remote_ip', 'remoteIp', 'source_ip', 'sourceIp', 'x_forwarded_for', 'xForwardedFor',
    'forwarded_for', 'forwardedFor', 'x-forwarded-for', 'x-real-ip', 'address'];
  function ipValue(value, depth) {
    if (value === null || value === undefined || value === '') return null;
    depth = depth || 0;
    if (depth > 3) return null;
    if (Array.isArray(value)) {
      for (var i = 0; i < value.length; i++) {
        var item = ipValue(value[i], depth + 1);
        if (item) return item;
      }
      return null;
    }
    if (typeof value === 'object') {
      for (var j = 0; j < IP_FIELDS.length; j++) {
        var nested = ipValue(value[IP_FIELDS[j]], depth + 1);
        if (nested) return nested;
      }
      return null;
    }
    var text = String(value).trim();
    if (!text || text === '-' || text === '—') return null;
    if ((text.charAt(0) === '{' && text.charAt(text.length - 1) === '}') ||
        (text.charAt(0) === '[' && text.charAt(text.length - 1) === ']')) {
      try {
        var parsed = ipValue(JSON.parse(text), depth + 1);
        if (parsed) return parsed;
      } catch (error) {}
    }
    text = text.split(',')[0].trim().replace(/^["']|["']$/g, '');
    if (!text || /^(?:unknown|n\/a|null)$/i.test(text)) return null;
    var mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(text);
    if (mapped) text = mapped[1];
    return text.length > 80 ? text.slice(0, 80) + '…' : text;
  }
  function recordIp(row) {
    if (!row) return null;
    for (var i = 0; i < IP_FIELDS.length; i++) {
      var direct = ipValue(row[IP_FIELDS[i]], 0);
      if (direct) return direct;
    }
    var containers = ['client', 'request', 'metadata', 'meta', 'context', 'other', 'details', 'headers', 'request_headers'];
    for (var j = 0; j < containers.length; j++) {
      var nested = ipValue(row[containers[j]], 0);
      if (nested) return nested;
    }
    return null;
  }
  function recordStatus(row) {
    var code = metricNumber(row, ['status_code', 'http_status', 'statusCode']);
    var text = String(row.status == null ? '' : row.status).trim().toLowerCase();
    if (!(code >= 100 && code <= 599) && /^\d{3}$/.test(text)) code = Number(text);
    if (code >= 400 && code <= 599) return 'error';
    if (code >= 200 && code < 300) return 'success';
    if (/error|fail|exception|timeout|cancel|reject/.test(text) || row.success === false) return 'error';
    if (/^(success|succeeded|ok|complete|completed)$/.test(text) || row.success === true) return 'success';
    return 'unknown';
  }
  function isErrorRecord(row) { return recordStatus(row) === 'error'; }
  function fetchRecords(range, options) {
    options = options || {};
    function abnormal(message, code) {
      var error = failure(message);
      error.code = code;
      return error;
    }
    function cancelledError(message) {
      var error = abnormal(message || '查询已取消', 'ABORTED');
      error.cancelled = true;
      return error;
    }
    function timeoutError() {
      var error = abnormal('查询超时，请缩小时间范围后重试', 'TIMEOUT');
      error.timeout = true;
      return error;
    }
    if (!range || !range.start || !range.endExclusive ||
        !isFinite(range.start.getTime()) || !isFinite(range.endExclusive.getTime()) ||
        range.start >= range.endExclusive) {
      var invalid = Promise.reject(failure('请选择有效的起止时间'));
      invalid.cancel = function () {};
      invalid.abort = invalid.cancel;
      return invalid;
    }

    var requestedLimit = metricValue(options.maxRecords);
    var limitRecords = requestedLimit === null ? MAX_RECORDS : Math.min(Math.max(1, Math.floor(requestedLimit)), MAX_RECORDS);
    var requestedTimeout = metricValue(options.timeoutMs);
    var timeoutMs = requestedTimeout === null ? TOTAL_TIMEOUT_MS : Math.min(Math.max(1, requestedTimeout), TOTAL_TIMEOUT_MS);
    var deadlineAt = Date.now() + timeoutMs;
    var state = { cancelled: false, error: null, finished: false };
    var waiters = [], activeRequests = [], deadlineTimer = null, externalSignal = options.signal, abortListener = null;
    // The service filters dates in its own timezone. Pad both sides, then filter instants locally.
    var q = { start_date: range.wholeDays ? range.startDate : U.ymd(new Date(range.start.getTime() - 86400000)),
      end_date: range.wholeDays ? range.endDate : U.ymd(new Date(range.endExclusive.getTime() + 86400000)), page_size: PAGE_SIZE };
    var records = [], seen = Object.create(null), scanned = 0;
    var expected = null, expectedPageSize = null, totalPages = null, pagesRequested = 0;
    var snapshotSeen = null, hasSnapshot = false, usedCursors = Object.create(null);
    var orderDirection = 0, previousLastTime = null;
    var aggregateGranularity = options.aggregate ? (options.aggregate === true ? 'day' : String(options.aggregate)) : null;
    var accumulator = aggregateGranularity ? createAccumulator(aggregateGranularity) : null;

    function removeWaiter(waiter) {
      var index = waiters.indexOf(waiter);
      if (index >= 0) waiters.splice(index, 1);
    }
    function cancel(error) {
      if (state.cancelled || state.finished) return;
      state.cancelled = true;
      state.error = error;
      clearTimeout(deadlineTimer);
      activeRequests.slice().forEach(function (request) {
        if (request && typeof request.abort === 'function') {
          try { request.abort(); } catch (ignored) {}
        }
      });
      activeRequests = [];
      var pending = waiters.slice();
      waiters = [];
      pending.forEach(function (waiter) {
        waiter.active = false;
        waiter.reject(error);
      });
    }
    function checkActive() {
      if (state.cancelled) throw state.error;
      if (Date.now() > deadlineAt) {
        var expired = timeoutError();
        cancel(expired);
        throw expired;
      }
      if (options.current && !options.current()) {
        var stopped = cancelledError();
        cancel(stopped);
        throw stopped;
      }
    }
    function waitFor(work) {
      if (state.cancelled) return Promise.reject(state.error);
      return new Promise(function (resolve, reject) {
        var waiter = { active: true, reject: reject };
        waiters.push(waiter);
        function settle(callback, value) {
          if (!waiter.active) return;
          waiter.active = false;
          removeWaiter(waiter);
          callback(value);
        }
        Promise.resolve(work).then(function (value) { settle(resolve, value); }, function (error) { settle(reject, error); });
      });
    }
    function snapshotKey(data) {
      var names = ['snapshot_id', 'snapshot_token', 'snapshot', 'data_version', 'revision'];
      for (var i = 0; i < names.length; i++) {
        var value = data[names[i]];
        if (value === null || value === undefined || value === '') continue;
        if (typeof value === 'object') {
          try { return JSON.stringify(value); } catch (ignored) { return String(value); }
        }
        return String(value);
      }
      return null;
    }
    function nextCursor(data) {
      var value = data.next_cursor != null ? data.next_cursor : data.nextCursor;
      return value === null || value === undefined || value === '' ? null : String(value);
    }
    function pageData(data, page) {
      if (!data || !Array.isArray(data.items) || !Number.isSafeInteger(Number(data.total)) || Number(data.total) < 0 ||
          Number(data.page) !== page || !Number.isSafeInteger(Number(data.page_size)) || Number(data.page_size) <= 0) {
        throw failure('调用记录分页信息不完整，无法准确统计');
      }
      var total = Number(data.total);
      var size = Number(data.page_size);
      if (size > PAGE_SIZE) throw failure('调用记录分页大小异常，请重新查询');
      if (total > limitRecords) {
        var limit = failure('所选时段超过 ' + limitRecords + ' 条记录，请缩小时间范围后再检索');
        limit.recordLimit = true;
        throw limit;
      }
      if (expected === null) {
        expected = total;
        expectedPageSize = size;
        totalPages = Math.max(1, Math.ceil(total / size));
        if (totalPages > MAX_PAGE_REQUESTS) throw failure('调用记录分页数量异常，请缩小时间范围后再检索');
      } else if (total !== expected || size !== expectedPageSize) {
        throw failure('记录在查询期间发生变化，请重新查询');
      }
      if (page > totalPages) throw failure('调用记录分页范围异常，请重新查询');
      var pageCount = total === 0 ? 0 : Math.min(size, Math.max(0, total - (page - 1) * size));
      if (data.items.length !== pageCount) throw failure('调用记录未完整返回，请重新查询');
      var snapshot = snapshotKey(data);
      if (snapshot !== null) {
        if (hasSnapshot && snapshot !== snapshotSeen) throw failure('记录快照在查询期间发生变化，请重新查询');
        snapshotSeen = snapshot;
        hasSnapshot = true;
      }
      return { total: total, size: size };
    }
    function acceptPage(page, data) {
      var info = pageData(data, page);
      var firstTime = null, lastTime = null;
      data.items.forEach(function (row) {
        if (!row || row.id == null || seen[String(row.id)]) throw failure('调用记录不完整或重复，请重新查询');
        seen[String(row.id)] = true;
        var timeText = String(row.created_at == null ? '' : row.created_at);
        var when = new Date(row.created_at).getTime();
        if (!timeText || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(timeText) || !isFinite(when)) {
          throw failure('调用记录缺少带时区的有效时间，无法准确统计');
        }
        if (firstTime === null) firstTime = when;
        lastTime = when;
        if (when >= range.start.getTime() && when < range.endExclusive.getTime() && (!options.match || options.match(row))) {
          if (accumulator) accumulator.add(row);
          else records.push(row);
          if (typeof options.onRecord === 'function') options.onRecord(row);
        }
      });
      if (previousLastTime !== null && firstTime !== null) {
        var boundary = firstTime === previousLastTime ? 0 : firstTime > previousLastTime ? 1 : -1;
        if (orderDirection && boundary && boundary !== orderDirection) throw failure('调用记录分页边界顺序异常，请重新查询');
        if (!orderDirection && boundary) orderDirection = boundary;
      }
      if (firstTime !== null && lastTime !== null && firstTime !== lastTime) {
        var inside = lastTime > firstTime ? 1 : -1;
        if (orderDirection && inside !== orderDirection) throw failure('调用记录分页顺序发生变化，请重新查询');
        if (!orderDirection) orderDirection = inside;
      }
      if (lastTime !== null) previousLastTime = lastTime;
      scanned += data.items.length;
      if (scanned > info.total) throw failure('记录在查询期间发生变化，请重新查询');
      if (options.progress) options.progress(scanned, expected);
    }
    function loadPage(page, cursor) {
      checkActive();
      pagesRequested++;
      if (pagesRequested > MAX_PAGE_REQUESTS) throw failure('调用记录分页数量异常，请缩小时间范围后再检索');
      var query = Object.assign({}, q, { page: page });
      if (cursor !== null) query.cursor = cursor;
      var list = options.list || (global.Api && global.Api.usageLogs);
      if (typeof list !== 'function') throw failure('调用记录接口不可用');
      var work;
      try { work = list(query); } catch (error) { return Promise.reject(error); }
      activeRequests.push(work);
      function release() {
        var index = activeRequests.indexOf(work);
        if (index >= 0) activeRequests.splice(index, 1);
      }
      return waitFor(work).then(function (data) {
        release();
        checkActive();
        return data;
      }, function (error) {
        release();
        throw error;
      });
    }
    function finish() {
      checkActive();
      if (expected === null || scanned !== expected) throw failure('调用记录未完整返回，请重新查询');
      return accumulator ? accumulator.finish([]) : records;
    }
    function followCursor(page, cursor) {
      if (page > totalPages) return finish();
      if (usedCursors[cursor]) throw failure('调用记录分页游标重复，请重新查询');
      usedCursors[cursor] = true;
      return loadPage(page, cursor).then(function (data) {
        acceptPage(page, data);
        var next = nextCursor(data);
        if (next === null) throw failure('调用记录分页游标在查询期间发生变化，请重新查询');
        if (next === cursor) throw failure('调用记录分页游标未前进，请重新查询');
        return followCursor(page + 1, next);
      });
    }
    function fetchBatch(start) {
      if (start > totalPages) return Promise.resolve();
      var end = Math.min(totalPages, start + PAGE_CONCURRENCY - 1), pages = [];
      for (var page = start; page <= end; page++) pages.push(page);
      return Promise.all(pages.map(function (page) { return loadPage(page, null); })).then(function (batch) {
        batch.forEach(function (data, index) { acceptPage(pages[index], data); });
        return fetchBatch(end + 1);
      });
    }
    function run() {
      checkActive();
      return loadPage(1, null).then(function (data) {
        acceptPage(1, data);
        var cursor = nextCursor(data);
        if (totalPages <= 1) return finish();
        if (cursor !== null) return followCursor(2, cursor);
        return fetchBatch(2).then(finish);
      });
    }

    deadlineTimer = setTimeout(function () { cancel(timeoutError()); }, timeoutMs);
    if (externalSignal) {
      abortListener = function () { cancel(cancelledError()); };
      if (externalSignal.aborted) cancel(cancelledError());
      else if (typeof externalSignal.addEventListener === 'function') externalSignal.addEventListener('abort', abortListener, { once: true });
    }
    var promise = Promise.resolve().then(run).then(function (value) {
      state.finished = true;
      clearTimeout(deadlineTimer);
      if (externalSignal && abortListener && typeof externalSignal.removeEventListener === 'function') {
        externalSignal.removeEventListener('abort', abortListener);
      }
      return value;
    }, function (error) {
      state.finished = true;
      clearTimeout(deadlineTimer);
      if (externalSignal && abortListener && typeof externalSignal.removeEventListener === 'function') {
        externalSignal.removeEventListener('abort', abortListener);
      }
      throw error;
    });
    promise.cancel = function (message) { cancel(cancelledError(message)); };
    promise.abort = promise.cancel;
    return promise;
  }

  function createAccumulator(granularity) {
    var models = Object.create(null), buckets = Object.create(null), totals = { total_requests: 0, total_input_tokens: 0, total_output_tokens: 0,
      total_cache_creation_tokens: 0, total_cache_read_tokens: 0, total_actual_cost: 0, total_cost: 0,
      total_errors: 0, success_requests: 0, status_known: 0 };
    var fields = ['input_tokens', 'output_tokens', 'cache_creation_tokens', 'cache_read_tokens', 'actual_cost', 'total_cost'];
    function addNumber(base, field, value) {
      var next = base[field] + value;
      if (!isFinite(next) || next < 0) throw failure('调用记录 ' + field + ' 汇总异常，无法准确统计');
      base[field] = next;
    }
    function add(row) {
      if (!row || typeof row !== 'object') throw failure('调用记录格式异常，无法准确统计');
      var numbers = {};
      fields.forEach(function (field) { numbers[field] = requiredMetric(row, field); });
      var date = new Date(row.created_at);
      if (!row.created_at || !isFinite(date.getTime())) throw failure('调用记录缺少有效时间，无法准确统计');
      var bucket = U.ymd(date) + (granularity === 'hour' ? ' ' + String(date.getHours()).padStart(2, '0') + ':00' : '');
      var name = String(row.model || '未知模型');
      if (!models[name]) models[name] = { model: name, requests: 0, input_tokens: 0, output_tokens: 0, cache_creation_tokens: 0, cache_read_tokens: 0, total_tokens: 0, cost: 0, actual_cost: 0 };
      if (!buckets[bucket]) buckets[bucket] = { date: bucket, requests: 0, input_tokens: 0, output_tokens: 0, cache_creation_tokens: 0, cache_read_tokens: 0, total_tokens: 0, cost: 0, actual_cost: 0 };
      var m = models[name], b = buckets[bucket];
      if (!Number.isSafeInteger(m.requests + 1) || !Number.isSafeInteger(b.requests + 1) ||
          !Number.isSafeInteger(totals.total_requests + 1)) throw failure('调用请求数汇总异常，无法准确统计');
      m.requests++; b.requests++; totals.total_requests++;
      var status = recordStatus(row);
      if (status === 'error') totals.total_errors++;
      if (status === 'success') totals.success_requests++;
      if (status !== 'unknown') totals.status_known++;
      ['input_tokens', 'output_tokens', 'cache_creation_tokens', 'cache_read_tokens'].forEach(function (field) {
        var n = numbers[field];
        addNumber(m, field, n); addNumber(b, field, n); addNumber(totals, 'total_' + field, n);
        addNumber(m, 'total_tokens', n); addNumber(b, 'total_tokens', n);
      });
      addNumber(m, 'cost', numbers.total_cost); addNumber(b, 'cost', numbers.total_cost);
      addNumber(totals, 'total_cost', numbers.total_cost);
      addNumber(m, 'actual_cost', numbers.actual_cost); addNumber(b, 'actual_cost', numbers.actual_cost);
      addNumber(totals, 'total_actual_cost', numbers.actual_cost);
    }
    function finish(records) {
      if (totals.status_known !== totals.total_requests || !totals.total_requests) {
        totals.total_errors = null;
        totals.success_requests = null;
      }
      return { stats: totals, trend: Object.keys(buckets).sort().map(function (key) { return buckets[key]; }),
        models: Object.keys(models).map(function (key) { return models[key]; }), records: records };
    }
    return { add: add, finish: finish };
  }
  function aggregate(records, granularity) {
    if (!Array.isArray(records)) throw failure('调用记录格式异常，无法准确统计');
    var accumulator = createAccumulator(granularity);
    records.forEach(accumulator.add);
    records.sort(function (a, b) { return new Date(b.created_at) - new Date(a.created_at); });
    return accumulator.finish(records);
  }

  function values(stats) {
    stats = stats || {};
    var requests = metricNumber(stats, ['total_requests', 'requests', 'request_count', 'count']);
    if (requests === null) requests = 0;
    var errors = metricNumber(stats || {}, ['total_errors', 'error_count', 'errors', 'failed_requests', 'failed_count']);
    var successRate = metricNumber(stats || {}, ['success_rate', 'request_success_rate']);
    if (successRate != null && successRate <= 1) successRate *= 100;
    var known = metricNumber(stats || {}, ['status_known']);
    var successes = metricNumber(stats || {}, ['success_requests', 'successful_requests']);
    if (known !== null && known < requests) { errors = null; successes = null; }
    if (known !== null && known > requests) { known = null; errors = null; successes = null; }
    if (errors !== null && errors > requests) errors = null;
    if (successes !== null && successes > requests) successes = null;
    if (successRate == null && requests > 0) {
      if (successes != null && successes >= 0 && successes <= requests) successRate = successes / requests * 100;
      else if (errors != null && errors >= 0 && errors <= requests) successRate = (requests - errors) / requests * 100;
    }
    var input = metricNumber(stats, ['total_input_tokens', 'input_tokens']) || 0;
    var write = metricNumber(stats, ['total_cache_creation_tokens', 'cache_creation_tokens']) || 0;
    var read = metricNumber(stats, ['total_cache_read_tokens', 'cache_read_tokens']) || 0;
    var base = input + write + read;
    if (!isFinite(base) || base < 0) base = 0;
    var hitRate = metricNumber(stats || {}, ['cache_hit_rate', 'cache_rate']);
    if (hitRate != null && hitRate <= 1) hitRate *= 100;
    if (hitRate == null && base > 0) hitRate = read / base * 100;
    return { successRate: successRate, cacheHitRate: hitRate, errors: errors };
  }

  // Per-request latency view. The service sends duration_ms and first_token_ms; TPS is the
  // output rate after the first token, which is what the site's 输出 TPS column reports.
  function latency(row) {
    if (!row) return null;
    var total = metricNumber(row, ['duration_ms', 'duration', 'latency_ms']);
    var first = metricNumber(row, ['first_token_ms', 'ttft_ms', 'first_byte_ms']);
    var output = metricNumber(row, ['output_tokens']);
    if (total !== null && total < 0) total = null;
    if (first !== null && first < 0) first = null;
    var tps = metricNumber(row, ['output_tps', 'tps', 'tokens_per_second']);
    if (tps === null && row.stream !== false && output !== null && first !== null && total !== null && total > first) {
      tps = output / ((total - first) / 1000);
    }
    if (total === null && first === null && !(tps > 0)) return null;
    return { first: first, total: total, output: output, tps: tps && isFinite(tps) && tps > 0 ? tps : null };
  }
  // Sub2API-style latency bands. First-token and total-duration colors are
  // independent because a fast stream can still finish slowly, and vice versa.
  // TPS is informational only and does not participate in either color.
  function latencyBand(value, warning, orange, danger) {
    var number = Number(value);
    if (value === null || value === undefined || !isFinite(number) || number < 0) return '';
    if (number > danger) return 'bad';
    if (number > orange) return 'orange';
    if (number > warning) return 'warn';
    return 'good';
  }
  function latencyLevels(latency) {
    if (!latency) return { first: '', total: '', overall: '' };
    var first = latencyBand(latency.first, 10000, 30000, 60000);
    var total = latencyBand(latency.total, 60000, 180000, 300000);
    var values = [first, total].filter(Boolean);
    var order = { good: 0, warn: 1, orange: 2, bad: 3 };
    var overall = values.reduce(function (current, value) {
      return !current || order[value] > order[current] ? value : current;
    }, '');
    return { first: first, total: total, overall: overall };
  }
  function latencyLevel(latency) {
    return latencyLevels(latency).overall;
  }
  function tokenBreakdown(row) {
    var input = metricNumber(row, ['input_tokens']) || 0;
    var output = metricNumber(row, ['output_tokens']) || 0;
    var cache = (metricNumber(row, ['cache_read_tokens']) || 0) + (metricNumber(row, ['cache_creation_tokens']) || 0);
    if (!isFinite(cache) || cache < 0) cache = null;
    var total = metricNumber(row, ['total_tokens']);
    if (total === null) {
      total = cache === null ? null : input + output + cache;
      if (!isFinite(total) || total < 0) total = null;
    }
    return { input: input, output: output, cache: cache, total: total };
  }
  function ms(value) {
    var n = metricValue(value);
    if (n === null) return '—';
    if (n < 1000) return Math.round(n) + 'ms';
    if (n < 60000) return (n / 1000).toFixed(n < 10000 ? 2 : 1) + 's';
    return Math.floor(n / 60000) + 'm ' + Math.round(n % 60000 / 1000) + 's';
  }

  global.UsageAnalysis = { parseRange: parseRange, fetchRecords: fetchRecords, aggregate: aggregate, values: values,
    isErrorRecord: isErrorRecord, recordStatus: recordStatus, metricNumber: metricNumber,
    recordIp: recordIp,
    latency: latency, latencyLevel: latencyLevel, latencyLevels: latencyLevels,
    tokenBreakdown: tokenBreakdown, ms: ms };
})(window);
