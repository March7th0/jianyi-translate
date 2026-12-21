#!/usr/bin/env node
/*
 * 简译 · background.js 自测（零 npm 依赖，只用 Node 内置模块）
 *
 * 运行（在仓库根目录或任意目录都可以）：
 *   node tools/selftest.mjs
 *
 * 做法：
 *   - 用 node:vm 把 background.js 原件加载进一个伪造的 Service Worker 环境；
 *   - 只通过 chrome.runtime.onMessage 的稳定消息契约驱动被测代码，
 *     不引用任何内部函数名；
 *   - fetch 完全 mock：按 URL 识别 youdao / deepl / mymemory 三个引擎
 *     （DeepL = oneshot-free.www.deepl.com/v1/translate，请求 {"text":[...],"target_lang":"..."}，
 *      响应 {"translations":[{"detected_source_language":"en","text":"…"}]}），
 *     可配置成功、HTTP 错误、回显、警告文本、挂起不返回等行为，绝不发真实网络请求；
 *   - 每个用例/子用例使用全新的沙箱（消息监听器、storage、冷却表、调用计数、定时器全部重置）。
 *
 * 退出码：全部用例通过 = 0；任一用例失败 = 1。
 *
 * 可选环境变量（仅本地调试用，默认值就是契约要求的强度）：
 *   SELFTEST_TIMEOUT_MS=30000  用例 6「请求超时」的等待上限（毫秒），默认 30000
 *   SELFTEST_VERBOSE=1         把 background.js 的 console 输出打到 stdout
 *
 * 说明：本脚本只验证行为，不修改 background.js。若背景脚本行为不符合契约，这里应当 FAIL。
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import nodeCrypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BACKGROUND_PATH = path.resolve(HERE, '..', 'background.js');
const SOURCE = fs.readFileSync(BACKGROUND_PATH, 'utf8');
const SOURCE_SHA256 = nodeCrypto.createHash('sha256').update(SOURCE, 'utf8').digest('hex');

const TARGET = 'zh-Hans';
/* 单条级联顺序取自 background.js 文件头的链路声明：有道 → DeepL → MyMemory；
 * 整页批量则是 DeepL oneshot 批量优先 → 有道换行批量兜底 → 未成功的逐条级联。 */
const ORDER = ['youdao', 'deepl', 'mymemory'];
const ENGINE_HOSTS = new Map([
  ['aidemo.youdao.com', 'youdao'],
  ['oneshot-free.www.deepl.com', 'deepl'], /* 旧 www2.deepl.com/jsonrpc 已失效并被删除，不再 mock */
  ['api.mymemory.translated.net', 'mymemory'],
]);

/* 必须被守卫拦下的「旧版 DeepL」警告：英文原文、中文原文，以及 old version / update to the latest version / 旧版本 / 请更新 等变体 */
const WARNING_TEXTS = [
  "You're using an older version of DeepL. To continue using the app, please update to the latest version.",
  '您正在使用旧版本的 DeepL。如需继续使用该应用程序，请更新至最新版本。',
  'You are using an old version of DeepL. Please update to the latest version.',
  'Please update to the latest version to continue using the app.',
  '您正在使用旧版本的应用，请更新至最新版本后重试。',
  '当前为旧版本，请更新。',
];

const TIMEOUT_LIMIT_MS = (() => {
  const v = Number(process.env.SELFTEST_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : 30000;
})();
const VERBOSE = process.env.SELFTEST_VERBOSE === '1';

/* ------------------------------------------------------------------ */
/* 通用小工具                                                          */
/* ------------------------------------------------------------------ */

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fmt(value, max = 300) {
  let s;
  if (typeof value === 'string') s = JSON.stringify(value);
  else {
    try { s = JSON.stringify(value); } catch { s = String(value); }
  }
  if (s === undefined) s = String(value);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function checks() {
  return {
    problems: [],
    ok(cond, message) {
      if (!cond) this.problems.push(message);
      return !!cond;
    },
    fail(message) {
      this.problems.push(message);
    },
  };
}

function isTimeout(resp) {
  return !!(resp && resp.__selftestTimeout === true);
}

function samePairs(actual, expected) {
  if (!actual || typeof actual !== 'object' || !expected || typeof expected !== 'object') return false;
  const ka = Object.keys(actual).sort();
  const kb = Object.keys(expected).sort();
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    if (ka[i] !== kb[i] || actual[ka[i]] !== expected[kb[i]]) return false;
  }
  return true;
}

/* 正常译文：给原文加一个明显不同的前缀，便于同时校验顺序 */
function translateNormal(text) {
  return `【译】${text}`;
}

/* ------------------------------------------------------------------ */
/* 引擎 mock 的响应构造器                                              */
/* ------------------------------------------------------------------ */

/* 按各引擎真实响应格式包一层，jsonSpec 的 outs 与 req.texts 一一对应 */
function jsonSpec(engine, req, outs) {
  if (engine === 'youdao') {
    return { status: 200, body: { errorCode: '0', translation: [outs.join('\n')] } };
  }
  if (engine === 'deepl') {
    /* oneshot 响应：{"translations":[{"detected_source_language":"en","text":"…"}]}，按下标与输入对齐 */
    return {
      status: 200,
      body: {
        translations: outs.map((t) => ({
          detected_source_language: 'en',
          text: t,
          is_language_detection_confident: true,
        })),
      },
    };
  }
  /* mymemory */
  return {
    status: 200,
    body: { responseData: { translatedText: outs[0], detectedLanguage: 'en' }, responseStatus: 200 },
  };
}

function httpErrorSpec(status, message) {
  return { status, body: { error: message || `simulated HTTP ${status}` } };
}

function normalHandler(engine, translate = translateNormal) {
  return (req) => jsonSpec(engine, req, req.texts.map((t) => translate(t)));
}

/* ------------------------------------------------------------------ */
/* fetch 响应对象                                                      */
/* ------------------------------------------------------------------ */

function makeFetchResponse({ status, body, headers, url }) {
  const isText = typeof body === 'string';
  const textBody = isText ? body : JSON.stringify(body === undefined ? '' : body);
  const headerMap = new Map(Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
  if (!headerMap.has('content-type')) headerMap.set('content-type', isText ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8');
  const responseHeaders = {
    get(name) { const v = headerMap.get(String(name).toLowerCase()); return v === undefined ? null : v; },
    has(name) { return headerMap.has(String(name).toLowerCase()); },
    forEach(cb) { for (const [k, v] of headerMap) cb(v, k, responseHeaders); },
    entries() { return headerMap.entries(); },
    keys() { return headerMap.keys(); },
    values() { return headerMap.values(); },
  };
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    url,
    headers: responseHeaders,
    async json() { return JSON.parse(textBody); },
    async text() { return textBody; },
    clone() { return makeFetchResponse({ status, body, headers, url }); },
  };
}

function parseRequestBody(body) {
  if (body == null) return { raw: '', params: null, json: null };
  if (typeof body === 'string') {
    const raw = body;
    let json = null;
    const trimmed = raw.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try { json = JSON.parse(raw); } catch { json = null; }
    }
    let params = null;
    if (json === null) {
      try { params = new URLSearchParams(raw); } catch { params = null; }
    }
    return { raw, params, json };
  }
  if (body instanceof URLSearchParams) {
    const raw = body.toString();
    return { raw, params: new URLSearchParams(raw), json: null };
  }
  if (typeof body === 'object') {
    const raw = JSON.stringify(body);
    return { raw, params: null, json: body };
  }
  return { raw: String(body), params: null, json: null };
}

/* ------------------------------------------------------------------ */
/* chrome.* stub                                                       */
/* ------------------------------------------------------------------ */

function createEvent() {
  const listeners = [];
  return {
    listeners,
    addListener(fn) { if (typeof fn === 'function') listeners.push(fn); },
    removeListener(fn) { const i = listeners.indexOf(fn); if (i >= 0) listeners.splice(i, 1); },
    hasListener(fn) { return listeners.includes(fn); },
  };
}

/* 内存版 chrome.storage 区域：同时支持 callback 与 Promise 两种调用形式 */
function createStorageArea(initial) {
  let data = Object.create(null);
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  if (initial && typeof initial === 'object') {
    for (const k of Object.keys(initial)) data[k] = clone(initial[k]);
  }
  const has = (k) => Object.prototype.hasOwnProperty.call(data, k);

  function resolveKeys(keys) {
    const out = {};
    if (keys == null) {
      for (const k of Object.keys(data)) out[k] = clone(data[k]);
      return out;
    }
    if (typeof keys === 'string') {
      if (has(keys)) out[keys] = clone(data[keys]);
      return out;
    }
    if (Array.isArray(keys)) {
      for (const k of keys) if (has(k)) out[k] = clone(data[k]);
      return out;
    }
    if (typeof keys === 'object') {
      for (const k of Object.keys(keys)) out[k] = has(k) ? clone(data[k]) : clone(keys[k]);
      return out;
    }
    return out;
  }

  function finish(cb) {
    if (typeof cb === 'function') {
      queueMicrotask(() => cb());
      return undefined;
    }
    return Promise.resolve();
  }

  return {
    get(keys, cb) {
      if (typeof keys === 'function') { cb = keys; keys = null; }
      let result;
      try { result = resolveKeys(keys); } catch (e) {
        if (typeof cb === 'function') { queueMicrotask(() => cb(undefined)); return undefined; }
        return Promise.reject(e);
      }
      if (typeof cb === 'function') { queueMicrotask(() => cb(result)); return undefined; }
      return Promise.resolve(result);
    },
    set(items, cb) {
      try {
        for (const k of Object.keys(items || {})) data[k] = clone(items[k]);
      } catch (e) {
        if (typeof cb === 'function') { queueMicrotask(() => cb()); return undefined; }
        return Promise.reject(e);
      }
      return finish(cb);
    },
    remove(keys, cb) {
      const list = typeof keys === 'string' ? [keys] : (Array.isArray(keys) ? keys : []);
      for (const k of list) delete data[k];
      return finish(cb);
    },
    clear(cb) {
      data = Object.create(null);
      return finish(cb);
    },
  };
}

/* ------------------------------------------------------------------ */
/* 沙箱 / 假 Service Worker 环境                                        */
/* ------------------------------------------------------------------ */

function createHarness(options) {
  const calls = []; // 所有 mock fetch 调用记录（按时间顺序）
  const counts = { youdao: 0, deepl: 0, mymemory: 0 };
  const handlers = {
    youdao: normalHandler('youdao'),
    deepl: normalHandler('deepl'),
    mymemory: normalHandler('mymemory'),
  };
  const logs = [];
  const timerIds = new Map(); // Timeout -> 'timeout' | 'interval'
  let disposed = false;

  /* ---- 沙箱定时器：全部 unref，测试收尾时统一清理，避免挂住测试进程 ---- */
  function sandboxSetTimeout(fn, ms, ...args) {
    const delay = Math.max(0, Number(ms) || 0);
    const id = setTimeout(() => {
      timerIds.delete(id);
      try { if (typeof fn === 'function') fn(...args); } catch (e) {
        logs.push({ level: 'error', text: `[selftest] setTimeout callback threw: ${(e && e.stack) || e}` });
      }
    }, delay);
    timerIds.set(id, 'timeout');
    if (typeof id.unref === 'function') id.unref();
    return id;
  }
  function sandboxClearTimeout(id) {
    timerIds.delete(id);
    clearTimeout(id);
  }
  function sandboxSetInterval(fn, ms, ...args) {
    const delay = Math.max(0, Number(ms) || 0);
    const id = setInterval(() => {
      try { if (typeof fn === 'function') fn(...args); } catch (e) {
        logs.push({ level: 'error', text: `[selftest] setInterval callback threw: ${(e && e.stack) || e}` });
      }
    }, delay);
    timerIds.set(id, 'interval');
    if (typeof id.unref === 'function') id.unref();
    return id;
  }
  function sandboxClearInterval(id) {
    timerIds.delete(id);
    clearInterval(id);
  }

  /* ---- 完全 mock 的 fetch ---- */
  function fetchMock(input, init) {
    const options = init || {};
    const url = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : String(input));
    let engine = null;
    try { engine = ENGINE_HOSTS.get(new URL(url).hostname) || null; } catch { engine = null; }
    if (!engine) {
      return Promise.reject(new Error(`[selftest] 未 mock 的 URL（禁止真实网络请求）: ${url}`));
    }

    const parsed = parseRequestBody(options.body);
    let texts = [];
    let kind = 'single';
    let targetLang = null;
    if (engine === 'youdao') {
      const q = parsed.params ? String(parsed.params.get('q') ?? '') : '';
      texts = q.split(/\r?\n/);
      kind = q.includes('\n') ? 'batch' : 'single';
    } else if (engine === 'deepl') {
      const j = parsed.json;
      /* 新 oneshot 协议：顶层 {"text":[字符串数组],"target_lang":"zh-Hans"}（text 必须是字符串数组） */
      if (j && Array.isArray(j.text)) texts = j.text.map((x) => String(x ?? ''));
      else if (j && j.params && Array.isArray(j.params.texts)) texts = j.params.texts.map((x) => (x && typeof x === 'object' ? String(x.text ?? '') : String(x)));
      else if (j && j.params && typeof j.params.text === 'string') texts = [j.params.text];
      kind = texts.length > 1 ? 'batch' : 'single';
      targetLang = j && typeof j.target_lang === 'string' ? j.target_lang : null;
    } else {
      try { texts = [String(new URL(url).searchParams.get('q') ?? '')]; } catch { texts = []; }
    }

    const rec = {
      seq: calls.length,
      engine,
      url,
      method: String(options.method || 'GET').toUpperCase(),
      kind,
      texts,
      targetLang,
      body: parsed.raw,
      requestHeaders: options.headers || null,
      callNo: ++counts[engine],
      startedAt: Date.now(),
      status: null,
      outcome: 'dispatch',
    };
    calls.push(rec);

    const handler = handlers[engine];
    let spec;
    try { spec = handler(rec, rec.callNo); } catch (e) { spec = { throw: e }; }

    return new Promise((resolve, reject) => {
      let done = false;
      let delayId = null;
      const signal = options.signal || null;
      const removeAbortListener = () => {
        if (signal && typeof signal.removeEventListener === 'function') {
          try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
        }
      };
      function settle(fn, value) {
        if (done) return;
        done = true;
        if (delayId != null) { sandboxClearTimeout(delayId); delayId = null; }
        removeAbortListener();
        fn(value);
      }
      function onAbort() {
        rec.outcome = 'aborted';
        let err = null;
        try { err = signal && signal.reason; } catch { err = null; }
        if (!err) {
          err = new Error('The operation was aborted.');
          err.name = 'AbortError';
        }
        settle(reject, err);
      }
      if (signal && signal.aborted) { onAbort(); return; }
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      if (spec === 'pending' || (spec && spec.pending === true)) {
        rec.outcome = 'pending'; // 永远不 settle；只有 signal abort 才会 reject
        return;
      }
      if (spec && spec.throw !== undefined) {
        const e = spec.throw instanceof Error ? spec.throw : new Error(String(spec.throw));
        rec.outcome = 'rejected';
        rec.error = e.message;
        queueMicrotask(() => settle(reject, e));
        return;
      }

      const status = spec && Number.isInteger(spec.status) ? spec.status : 200;
      const headers = (spec && spec.headers) || {};
      const body = spec && Object.prototype.hasOwnProperty.call(spec, 'body') ? spec.body : '';
      rec.status = status;
      rec.ok = status >= 200 && status < 300;

      const deliver = () => {
        rec.outcome = 'fulfilled';
        settle(resolve, makeFetchResponse({ status, body, headers, url }));
      };
      const delayMs = spec && Number.isFinite(spec.delayMs) ? Math.max(0, spec.delayMs) : 0;
      if (delayMs > 0) delayId = sandboxSetTimeout(deliver, delayMs);
      else queueMicrotask(deliver);
    });
  }

  /* ---- 收集 background.js 的 console 输出（不污染测试自己的 stdout） ---- */
  const sandboxConsole = {};
  const stringifyLogArg = (a) => {
    if (typeof a === 'string') return a;
    if (a instanceof Error) return a.stack || a.message;
    try { return JSON.stringify(a); } catch { return String(a); }
  };
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    sandboxConsole[level] = (...args) => {
      const text = args.map(stringifyLogArg).join(' ');
      logs.push({ level, text });
      if (VERBOSE) process.stdout.write(`      [bg:${level}] ${text}\n`);
    };
  }
  for (const fn of ['group', 'groupEnd', 'groupCollapsed', 'table', 'trace', 'dir', 'time', 'timeEnd', 'assert', 'count']) {
    sandboxConsole[fn] = () => {};
  }

  /* ---- chrome.* stub ---- */
  const runtimeOnMessage = createEvent();
  const localArea = createStorageArea();
  const sessionArea = createStorageArea();
  const syncArea = createStorageArea(options && options.syncData); // 可预置 enginePref 等偏好,模拟 SW 启动时读到的值
  const chrome = {
    runtime: {
      id: 'selftest-extension-id',
      lastError: undefined,
      onMessage: runtimeOnMessage,
      onInstalled: createEvent(),
      onStartup: createEvent(),
      onSuspend: createEvent(),
      onConnect: createEvent(),
      getURL: (p) => `chrome-extension://selftest-extension-id/${String(p ?? '')}`,
      getManifest: () => ({ manifest_version: 3, name: '简译 selftest', version: '0.0.0' }),
      sendMessage: (msg, cb) => {
        if (typeof cb === 'function') { queueMicrotask(() => cb(undefined)); return undefined; }
        return Promise.resolve(undefined);
      },
      connect: () => ({ postMessage() {}, disconnect() {}, onMessage: createEvent(), onDisconnect: createEvent() }),
    },
    storage: {
      local: localArea,
      session: sessionArea,
      sync: syncArea,
      onChanged: createEvent(),
    },
    tabs: {
      query: (queryInfo, cb) => {
        const tabs = [{ id: 1, windowId: 1, active: true, url: 'https://example.test/' }];
        if (typeof cb === 'function') { queueMicrotask(() => cb(tabs)); return undefined; }
        return Promise.resolve(tabs);
      },
      sendMessage: (tabId, msg, cb) => {
        if (typeof cb === 'function') { queueMicrotask(() => cb({ ok: true })); return undefined; }
        return Promise.resolve({ ok: true });
      },
      create: (props, cb) => {
        const tab = { id: 2, windowId: 1, ...(props || {}) };
        if (typeof cb === 'function') { queueMicrotask(() => cb(tab)); return undefined; }
        return Promise.resolve(tab);
      },
      update: (tabId, props, cb) => {
        if (typeof cb === 'function') { queueMicrotask(() => cb({ id: tabId, ...(props || {}) })); return undefined; }
        return Promise.resolve({ id: tabId, ...(props || {}) });
      },
      get: (tabId, cb) => {
        const tab = { id: tabId, windowId: 1, active: true };
        if (typeof cb === 'function') { queueMicrotask(() => cb(tab)); return undefined; }
        return Promise.resolve(tab);
      },
      onRemoved: createEvent(),
      onUpdated: createEvent(),
      onActivated: createEvent(),
    },
    scripting: {
      insertCSS: async () => {},
      executeScript: async () => [],
      removeCSS: async () => {},
    },
    action: {
      setBadgeBackgroundColor: async () => {},
      setBadgeText: async () => {},
      setTitle: async () => {},
      setIcon: async () => {},
      onClicked: createEvent(),
    },
    contextMenus: {
      create: (props, cb) => { if (typeof cb === 'function') cb(); },
      removeAll: (cb) => { if (typeof cb === 'function') cb(); },
      update: (id, props, cb) => { if (typeof cb === 'function') cb(); },
      onClicked: createEvent(),
    },
    commands: { onCommand: createEvent(), getAll: async () => [] },
    alarms: {
      create: async () => {},
      clear: async () => true,
      clearAll: async () => true,
      get: async () => undefined,
      getAll: async () => [],
      onAlarm: createEvent(),
    },
    i18n: { getMessage: (k) => k, getUILanguage: () => 'zh-CN' },
  };
  if (options && options.noTabsApi) delete chrome.tabs; // 模拟缺 chrome.tabs 的受限/旧环境,验证 reinjectAllTabs 静默跳过

  /* ---- 组装 vm 上下文并加载 background.js 原件 ---- */
  const sandbox = {
    chrome,
    console: sandboxConsole,
    fetch: fetchMock,
    setTimeout: sandboxSetTimeout,
    clearTimeout: sandboxClearTimeout,
    setInterval: sandboxSetInterval,
    clearInterval: sandboxClearInterval,
    queueMicrotask,
    Date,
    Math,
    JSON,
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    DOMException,
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    structuredClone,
    crypto: globalThis.crypto,
    performance,
    navigator: { userAgent: 'jianyi-selftest', language: 'zh-CN' },
    Response: globalThis.Response,
    Headers: globalThis.Headers,
    Request: globalThis.Request,
  };
  const context = vm.createContext(sandbox, { name: 'jianyi-selftest-sandbox' });
  vm.runInContext('globalThis.self = globalThis;', context);
  try {
    vm.runInContext(SOURCE, context, { filename: BACKGROUND_PATH, displayErrors: true });
  } catch (e) {
    throw new Error(`加载 background.js 失败: ${(e && e.stack) || e}`);
  }

  const listeners = runtimeOnMessage.listeners.slice();
  if (listeners.length === 0) {
    throw new Error('background.js 没有在 chrome.runtime.onMessage 上注册任何监听器');
  }

  /* ---- 通过消息接口驱动被测脚本 ---- */
  function send(msg, timeoutMs = 45000) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (resp) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(resp);
      };
      const timer = setTimeout(() => {
        finish({ __selftestTimeout: true, waitedMs: timeoutMs });
      }, timeoutMs);
      const sendResponse = (resp) => finish(resp);

      let threw = 0;
      let lastError = null;
      for (const listener of listeners) {
        try {
          listener(msg, {}, sendResponse);
        } catch (e) {
          threw += 1;
          lastError = e;
          logs.push({ level: 'error', text: `[selftest] onMessage listener threw: ${(e && e.stack) || e}` });
        }
      }
      if (threw === listeners.length) {
        finish({ __selftestListenerError: String((lastError && lastError.message) || lastError) });
      }
    });
  }

  function setHandler(engine, fn) {
    if (!Object.prototype.hasOwnProperty.call(handlers, engine)) throw new Error(`未知引擎 ${engine}`);
    handlers[engine] = fn;
  }

  /* 写入 chrome.storage.sync 并按 Chrome 的行为派发 storage.onChanged(area='sync') */
  async function setSync(items) {
    const keys = Object.keys(items || {});
    const before = keys.length ? await syncArea.get(keys) : {};
    await syncArea.set(items || {});
    const changes = {};
    for (const k of keys) changes[k] = { oldValue: before[k], newValue: items[k] };
    if (!keys.length) return;
    for (const fn of chrome.storage.onChanged.listeners) {
      try { fn(changes, 'sync'); } catch (e) {
        logs.push({ level: 'error', text: `[selftest] storage.onChanged listener threw: ${(e && e.stack) || e}` });
      }
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const [id, kind] of timerIds) {
      if (kind === 'interval') clearInterval(id);
      else clearTimeout(id);
    }
    timerIds.clear();
    /* 刻意不 reject 仍处于 pending 的 mock fetch：没有 handle 的挂起 Promise 不会阻止进程退出，
       也避免在用例结束后继续驱动 background.js 的异步链路。 */
  }

  return {
    send,
    setHandler,
    setSync,
    calls,
    count: (engine) => counts[engine],
    logs,
    dispose,
    listeners,
    storage: { local: localArea, session: sessionArea, sync: syncArea },
  };
}

async function withHarness(fn, options) {
  const h = createHarness(options);
  try {
    return await fn(h);
  } finally {
    h.dispose();
  }
}

/* ================================================================== */
/* 7 个用例                                                            */
/* ================================================================== */

/* ------------------------------------------------------------------ */
/* 1. 旧版警告守卫（最重要）：所有引擎都只返回 DeepL 旧版警告文本       */
/* ------------------------------------------------------------------ */
async function testOldVersionWarning() {
  const t = checks();
  const total = WARNING_TEXTS.length;
  let rejected = 0;
  let warnNull = 0;
  let goodOk = 0;
  let warnCountInTexts = 0;
  let failedObserved = null;

  /* 1a. translateOne：每个警告变体都要返回 ok:false（run for all engines returning that warning） */
  await withHarness(async (h) => {
    for (let i = 0; i < total; i++) {
      const warning = WARNING_TEXTS[i];
      for (const e of ORDER) h.setHandler(e, (req) => jsonSpec(e, req, req.texts.map(() => warning)));
      const r = await h.send({ type: 'translateOne', text: 'Good morning, this is a warning-guard probe.', to: TARGET }, 45000);
      if (r && r.ok === false) { rejected += 1; continue; }
      if (r && r.ok === true && r.result && r.result.text === warning) {
        t.fail(`translateOne 把旧版警告当成功译文返回（变体 ${i + 1}）：result.text === ${fmt(warning, 100)}（engine=${fmt(r.result.engine)}）`);
      } else {
        t.fail(`translateOne 对旧版警告变体 ${i + 1} 应返回 ok:false，实际 ${fmt(r, 220)}（mock 返回的警告=${fmt(warning, 90)}）`);
      }
    }
  });

  /* 1b. translateTexts：6 条警告 + 2 条正常交替，警告位必须为 null 并计入 failed，正常位不受影响 */
  await withHarness(async (h) => {
    const texts = [
      WARNING_TEXTS[0], 'Good morning, world.', WARNING_TEXTS[1], WARNING_TEXTS[2],
      'The weather is nice today.', WARNING_TEXTS[3], WARNING_TEXTS[4], WARNING_TEXTS[5],
    ];
    const warnSet = new Set(WARNING_TEXTS);
    warnCountInTexts = texts.filter((x) => warnSet.has(x)).length;
    for (const e of ORDER) {
      h.setHandler(e, (req) => jsonSpec(e, req, req.texts.map((x) => (warnSet.has(x) ? x : translateNormal(x)))));
    }
    const r = await h.send({ type: 'translateTexts', texts, to: TARGET }, 120000);
    if (isTimeout(r)) {
      t.fail('translateTexts（6 条警告 + 2 条正常）在 120s 内未返回');
    } else if (!r || r.ok !== true) {
      t.fail(`translateTexts（6 条警告 + 2 条正常）应返回 ok:true 且 2 条正常文本成功，实际 ${fmt(r, 220)}`);
    } else if (!Array.isArray(r.results) || r.results.length !== texts.length) {
      t.fail(`translateTexts 的 results 应为长度 ${texts.length} 的数组，实际 ${fmt(r.results, 160)}`);
    } else {
      failedObserved = r.failed;
      texts.forEach((src, i) => {
        const res = r.results[i];
        if (warnSet.has(src)) {
          if (res === null) warnNull += 1;
          else t.fail(`translateTexts 警告位 results[${i}] 应为 null，实际 ${fmt(res, 180)}${res && res.text === src ? '（警告文本被当成了译文）' : ''}`);
        } else if (res && res.text === translateNormal(src)) {
          goodOk += 1;
        } else {
          t.fail(`translateTexts 正常位 results[${i}] 应译为 ${fmt(translateNormal(src), 80)}，实际 ${fmt(res, 180)}`);
        }
      });
      if (r.failed !== warnCountInTexts) {
        t.fail(`translateTexts 的 failed 应等于真正失败的警告条数 ${warnCountInTexts}，实际 ${fmt(r.failed)}`);
      }
    }
  });

  return {
    problems: t.problems,
    summary: `translateOne 拒绝 ${rejected}/${total} 个警告变体；translateTexts 警告位为 null ${warnNull}/${warnCountInTexts}、failed=${fmt(failedObserved)}（期望 ${warnCountInTexts}）、正常位正确 ${goodOk}/2`,
  };
}

/* ------------------------------------------------------------------ */
/* 2. 回显守卫：引擎返回与原文完全相同的文本（echo）不得当译文          */
/* ------------------------------------------------------------------ */
async function testEchoGuard() {
  const t = checks();
  const SRC = 'Good morning, this is a test.';
  let a = null; // translateOne，所有引擎回显
  let b = null; // translateOne，仅 youdao 回显
  let c = null; // translateTexts，所有引擎回显
  let d = null; // translateTexts，1 条回显 + 1 条正常

  /* 2a. translateOne：三个引擎都返回原文 → 必须 ok:false */
  await withHarness(async (h) => {
    for (const e of ORDER) h.setHandler(e, normalHandler(e, (x) => x));
    a = await h.send({ type: 'translateOne', text: SRC, to: TARGET }, 45000);
    if (a && a.ok === true && a.result && a.result.text === SRC) {
      t.fail(`translateOne 把原文回显当成功译文返回（engine=${fmt(a.result.engine)}，result.text 与原文完全相同）`);
    } else if (!(a && a.ok === false)) {
      t.fail(`所有引擎都回显原文时 translateOne 应返回 ok:false，实际 ${fmt(a, 220)}`);
    }
  });

  /* 2b. translateOne：第 1 个引擎回显、第 2 个正常 → 回显必须判失败并降级到 DeepL */
  await withHarness(async (h) => {
    h.setHandler('youdao', normalHandler('youdao', (x) => x));
    b = await h.send({ type: 'translateOne', text: SRC, to: TARGET }, 45000);
    if (!(b && b.ok === true && b.result && b.result.engine === 'deepl' && b.result.text === translateNormal(SRC))) {
      t.fail(`有道回显原文时应判定该引擎失败并降级到 DeepL，实际 ${fmt(b, 220)}`);
    }
    if (h.count('youdao') !== 1) {
      t.fail(`回显降级子用例中有道应只被调用 1 次，实际 ${h.count('youdao')} 次`);
    }
  });

  /* 2c. translateTexts：三个引擎都回显 → 全 null + failed=3，或整体 ok:false */
  await withHarness(async (h) => {
    for (const e of ORDER) h.setHandler(e, normalHandler(e, (x) => x));
    const texts = ['Echo one.', 'Echo two.', 'Echo three.'];
    c = await h.send({ type: 'translateTexts', texts, to: TARGET }, 90000);
    if (isTimeout(c)) {
      t.fail('translateTexts 回显用例在 90s 内未返回');
    } else if (c && c.ok === false) {
      /* 全部失败时返回 ok:false 可接受：没有把 echo 当译文 */
    } else if (c && c.ok === true) {
      if (!Array.isArray(c.results) || c.results.length !== texts.length) {
        t.fail(`translateTexts 回显用例的 results 形状错误：${fmt(c, 260)}`);
      } else {
        c.results.forEach((res, i) => {
          if (res !== null) {
            t.fail(`translateTexts 回显用例 results[${i}] 应为 null，实际 ${fmt(res, 180)}${res && res.text === texts[i] ? '（原文回显被当作译文）' : ''}`);
          }
        });
        if (c.failed !== texts.length) {
          t.fail(`translateTexts 回显用例 failed 应为 ${texts.length}，实际 ${fmt(c.failed)}`);
        }
      }
    } else {
      t.fail(`translateTexts 回显用例既未 ok:false，也没有给出可校验的 ok:true 结果：${fmt(c, 220)}`);
    }
  });

  /* 2d. translateTexts：1 条回显 + 1 条正常 → 回显位 null，正常位成功，failed=1 */
  await withHarness(async (h) => {
    const ECHO = 'Echo this sentence.';
    const NORMAL = 'Translate this sentence.';
    for (const e of ORDER) h.setHandler(e, normalHandler(e, (x) => (x === ECHO ? x : translateNormal(x))));
    d = await h.send({ type: 'translateTexts', texts: [ECHO, NORMAL], to: TARGET }, 90000);
    if (isTimeout(d)) {
      t.fail('translateTexts「1 条回显 + 1 条正常」在 90s 内未返回');
    } else if (!(d && d.ok === true)) {
      t.fail(`translateTexts「1 条回显 + 1 条正常」应返回 ok:true（正常的那条要成功），实际 ${fmt(d, 220)}`);
    } else if (!Array.isArray(d.results) || d.results.length !== 2) {
      t.fail(`translateTexts「1 条回显 + 1 条正常」的 results 长度应为 2：${fmt(d, 220)}`);
    } else {
      if (d.results[0] !== null) {
        t.fail(`translateTexts 回显位 results[0] 应为 null，实际 ${fmt(d.results[0], 180)}${d.results[0] && d.results[0].text === ECHO ? '（原文回显被当作译文）' : ''}`);
      }
      if (!(d.results[1] && d.results[1].text === translateNormal(NORMAL))) {
        t.fail(`translateTexts 正常位 results[1] 译文错误，实际 ${fmt(d.results[1], 180)}`);
      }
      if (d.failed !== 1) {
        t.fail(`translateTexts「1 条回显 + 1 条正常」failed 应为 1，实际 ${fmt(d.failed)}`);
      }
    }
  });

  const aState = a && a.ok === false ? 'ok:false' : (a && a.ok === true ? `ok:true(text=${fmt(a.result && a.result.text, 40)})` : fmt(a, 60));
  const bState = b && b.ok === true ? `降级到 ${fmt(b.result && b.result.engine)}` : `ok=${fmt(b && b.ok)}`;
  let cState;
  if (c && c.ok === false) cState = 'ok:false';
  else if (c && c.ok === true && Array.isArray(c.results)) cState = `null ${c.results.filter((x) => x === null).length}/${c.results.length}，failed=${fmt(c.failed)}`;
  else cState = fmt(c, 80);
  let dState;
  if (d && d.ok === true && Array.isArray(d.results)) {
    dState = `回显位${d.results[0] === null ? 'null' : `非null(${fmt(d.results[0] && d.results[0].text, 30)})`}，failed=${fmt(d.failed)}`;
  } else dState = fmt(d, 80);

  return {
    problems: t.problems,
    summary: `translateOne 全回显=${aState}；有道回显后=${bState}；translateTexts 全回显=${cState}；混合回显=${dState}`,
  };
}

/* ------------------------------------------------------------------ */
/* 3. 引擎降级：第 1 个引擎 HTTP 500，第 2 个引擎正常                   */
/* ------------------------------------------------------------------ */
async function testEngineFallback() {
  const t = checks();
  let engineObserved = null;
  let okObserved = false;
  await withHarness(async (h) => {
    h.setHandler('youdao', () => httpErrorSpec(500, 'simulated youdao HTTP 500'));
    const src = 'Engine fallback check.';
    const r = await h.send({ type: 'translateOne', text: src, to: TARGET }, 45000);
    okObserved = !!(r && r.ok === true);
    engineObserved = r && r.result ? r.result.engine : null;
    if (!(r && r.ok === true && r.result)) {
      t.fail(`有道 HTTP 500 时 translateOne 应降级成功，实际 ${fmt(r, 220)}`);
      return;
    }
    t.ok(r.result.engine === 'deepl', `有道 HTTP 500 后结果应来自第 2 个引擎 deepl，实际 engine=${fmt(r.result.engine)}`);
    t.ok(r.result.text === translateNormal(src), `降级后的译文应来自 DeepL mock：期望 ${fmt(translateNormal(src), 100)}，实际 ${fmt(r.result.text, 100)}`);
    t.ok(Object.prototype.hasOwnProperty.call(r.result, 'detected'), 'translateOne 的 result 缺少 detected 字段');
    t.ok(h.count('youdao') === 1, `有道应被调用 1 次，实际 ${h.count('youdao')} 次`);
    t.ok(h.count('deepl') === 1, `DeepL 应被调用 1 次，实际 ${h.count('deepl')} 次`);
    t.ok(h.count('mymemory') === 0, `MyMemory 不应被调用，实际 ${h.count('mymemory')} 次`);

    const info = await h.send({ type: 'engineInfo' }, 5000);
    t.ok(
      info && info.ok === true && info.engine === 'deepl' && typeof info.name === 'string' && info.name.length > 0,
      `engineInfo 在结果来自 DeepL 后应报告 engine=deepl 且 name 为非空字符串，实际 ${fmt(info)}`
    );
  });
  return {
    problems: t.problems,
    summary: `youdao HTTP 500 → translateOne ${okObserved ? 'ok:true' : '未成功'}，engine=${fmt(engineObserved)}（期望 deepl）`,
  };
}

/* ------------------------------------------------------------------ */
/* 4. 限流冷却：某引擎 HTTP 429 后，第二次请求不再调用它                */
/* ------------------------------------------------------------------ */
async function testRateLimitCooldown() {
  const t = checks();
  const trace = [];
  for (let badIdx = 0; badIdx < ORDER.length; badIdx++) {
    const bad = ORDER[badIdx];
    const later = ORDER.slice(badIdx + 1);
    await withHarness(async (h) => {
      ORDER.forEach((e, i) => {
        if (i < badIdx) h.setHandler(e, () => httpErrorSpec(500, `simulated ${e} 500`));
        else if (i === badIdx) h.setHandler(e, () => httpErrorSpec(429, `simulated ${e} 429`));
      });

      const textA = `Cooldown probe A for ${bad}.`;
      const textB = `Cooldown probe B for ${bad}.`;
      const r1 = await h.send({ type: 'translateOne', text: textA, to: TARGET }, 45000);
      const afterFirst = h.count(bad);
      const r2 = await h.send({ type: 'translateOne', text: textB, to: TARGET }, 45000);
      const afterSecond = h.count(bad);
      trace.push(`${bad}: ${afterFirst}→${afterSecond}`);

      t.ok(afterFirst === 1, `${bad} 被限流时 mock 首次应只收到 1 次 ${bad} 请求，实际 ${afterFirst} 次`);
      if (afterSecond !== afterFirst) {
        t.fail(`${bad} 返回 HTTP 429 后没有进入冷却：第 2 次 translateOne 再次调用了 ${bad}（调用累计 ${afterFirst}→${afterSecond}，期望保持 ${afterFirst}）`);
      }
      if (later.length) {
        t.ok(r1 && r1.ok === true && r1.result && r1.result.engine === later[0],
          `${bad} 首次 429 后，第 1 次请求应由下一个引擎 ${later[0]} 返回结果，实际 ${fmt(r1, 200)}`);
        t.ok(r2 && r2.ok === true && r2.result && r2.result.engine === later[0] && r2.result.text === translateNormal(textB),
          `${bad} 冷却期间，第 2 次请求应直接由 ${later[0]} 返回正确译文，实际 ${fmt(r2, 220)}`);
      } else {
        t.ok(r1 && r1.ok === false, `全部引擎失败（${bad} 为 429）时第 1 次 translateOne 应返回 ok:false，实际 ${fmt(r1, 200)}`);
        t.ok(r2 && r2.ok === false, `全部引擎失败（${bad} 仍在冷却，其它引擎 500）时第 2 次 translateOne 应返回 ok:false，实际 ${fmt(r2, 200)}`);
      }
    });
  }
  return {
    problems: t.problems,
    summary: `HTTP 429 后第 2 次请求对同一引擎的调用累计：${trace.join('，')}（期望均为 1→1；1→2 表示未进入冷却）`,
  };
}

/* ------------------------------------------------------------------ */
/* 5. 批量块失败不连坐：300 条，第 2 次批量请求（块）失败
 *    新架构下批量顺序 = DeepL oneshot 批量优先 → DeepL 没拿下的余量走有道批量兜底 → 逐条。
 *    300 条短文本 = DeepL 100 / 100 / 100 三块；第 2 块（DeepL）失败 → 第 3 块（DeepL）仍走批量成功，
 *    失败块（100 条）随后由有道批量兜底（按 25 行/块切成 4 个兜底批量；本 mock 让这些兜底批量整体失败）
 *    → 最终只剩失败块逐条。 */
/* ------------------------------------------------------------------ */
async function testBatchChunkIsolation() {
  const t = checks();
  let r = null;
  let batchSummary = '未发出批量请求';
  let correct = 0;
  let failedObserved = null;
  let outsideCount = -1;
  let resultsLen = -1;

  await withHarness(async (h) => {
    /* 每条都很短，确保批量按 100 条分块时 300 条 = 100 / 100 / 100 三块（不被字符上限打乱） */
    const texts = Array.from({ length: 300 }, (_, i) => `Text ${String(i).padStart(2, '0')}`);

    let deeplBatchSeen = 0; // 只数 DeepL 批量块：300 条 = 3 块，失败的是第 2 块
    let failedChunkTexts = null; // 第 2 块（失败块）的全部文本
    let doomedText = null; // 第 2 块的首条：让它在所有引擎/所有重试上都失败，用来校验 failed 计数
    const makeHandler = (engine) => (req) => {
      if (req.kind === 'batch') {
        if (engine === 'deepl') {
          const batchOrdinal = deeplBatchSeen;
          deeplBatchSeen += 1;
          if (batchOrdinal === 1) {
            failedChunkTexts = new Set(req.texts);
            if (doomedText == null) doomedText = req.texts[0];
            return httpErrorSpec(500, 'simulated batch chunk #2 failure');
          }
        } else if (failedChunkTexts && req.texts.some((x) => failedChunkTexts.has(x))) {
          /* 失败块的 100 条会被有道按 25 行切成 4 个兜底批量；让它们整体失败，
           * 这样失败块的全部条目都会逐条重试（与原 25 条单块时的语义一致）。 */
          return httpErrorSpec(500, 'simulated fallback batch failure for the failed chunk');
        }
      }
      if (doomedText != null && req.texts.includes(doomedText)) return httpErrorSpec(500, 'simulated permanent failure for one text');
      return jsonSpec(engine, req, req.texts.map(translateNormal));
    };
    for (const e of ORDER) h.setHandler(e, makeHandler(e));

    r = await h.send({ type: 'translateTexts', texts, to: TARGET }, 180000);
    if (isTimeout(r)) {
      t.fail('translateTexts 300 条用例在 180s 内未返回');
      batchSummary = '超时';
      return;
    }

    const batches = h.calls.filter((c) => c.kind === 'batch');
    const singles = h.calls.filter((c) => c.kind === 'single');
    batchSummary = `批量请求 ${batches.length} 次，状态 [${batches.map((b) => b.status).join(', ')}]`;

    if (!batches.length) {
      t.fail('没有观察到任何批量请求：300 条文本应优先走批量接口');
    } else {
      if (batches.length < 3) {
        t.fail(`批量请求只发出 ${batches.length} 次（状态 [${batches.map((b) => b.status).join(', ')}]）：第 2 块失败后，第 3 块不再走批量（期望 ≥3 次且后续批量成功）`);
      } else {
        t.ok(batches[0].status === 200, `第 1 块批量应成功，实际状态 ${batches[0].status}`);
        t.ok(batches[1].status === 500, `第 2 块批量应失败（mock 返回 500），实际状态 ${batches[1].status}`);
        const after = batches.slice(2);
        const okAfter = after.filter((b) => b.status === 200);
        t.ok(okAfter.length >= 1, `第 2 块失败后的后续批量请求应至少成功一次（第 3 块仍走批量），实际状态 [${after.map((b) => b.status).join(', ')}]`);
      }

      const failedBatch = batches.length >= 2 ? batches[1] : null;
      const failedTexts = new Set(failedBatch ? failedBatch.texts : []);
      if (failedBatch) {
        /* 只有第 2 块允许走逐条；其它文本若出现在单条请求里，说明它们被"连坐"降级了 */
        const outside = singles.filter((c) => c.texts.some((x) => !failedTexts.has(x)));
        outsideCount = outside.length;
        if (outside.length) {
          const sample = outside[0].texts.find((x) => !failedTexts.has(x));
          t.fail(`第 2 块之外的文本也降级成了逐条请求：${outside.length} 次逐条请求涉及块外文本（例：${fmt(sample)}，engine=${outside[0].engine}）`);
        }
        const singleTexts = new Set(singles.flatMap((c) => c.texts));
        const fallbackCount = failedBatch.texts.filter((x) => singleTexts.has(x)).length;
        t.ok(fallbackCount === failedBatch.texts.length,
          `第 2 块的 ${failedBatch.texts.length} 条应全部降级逐条重试，实际只有 ${fallbackCount} 条有逐条请求`);
      }

      /* 批量成功应覆盖除第 2 块外的所有文本 */
      const successBatchTexts = new Set(batches.filter((b) => b.status === 200).flatMap((b) => b.texts));
      const expectedSuccess = texts.filter((x) => !failedTexts.has(x));
      const missingFromBatch = expectedSuccess.filter((x) => !successBatchTexts.has(x));
      t.ok(missingFromBatch.length === 0,
        `除第 2 块外的 ${expectedSuccess.length} 条应全部由成功的批量请求覆盖，实际缺 ${missingFromBatch.length} 条（例：${fmt(missingFromBatch[0])}）`);

      /* ---- 以下为新增断言（适配新架构：DeepL oneshot 批量优先 + 有道批量兜底），既有断言未改动 ---- */
      t.ok(batches[0].engine === 'deepl',
        `第 1 个批量请求应由 DeepL oneshot 批量承担（批量优先），实际 engine=${fmt(batches[0].engine)}`);
      const deeplBatches = batches.filter((b) => b.engine === 'deepl');
      const deeplSizes = deeplBatches.map((b) => `${b.texts.length}条/${b.texts.reduce((n, x) => n + x.length, 0)}字`);
      t.ok(deeplBatches.length >= 1 && deeplBatches.every((b) => b.texts.length <= 100 && b.texts.reduce((n, x) => n + x.length, 0) <= 1500),
        `DeepL 批量请求必须每批 ≤100 条且总长 ≤1500：实际 ${deeplSizes.join('，')}`);
      t.ok(deeplBatches.every((b) => b.targetLang === 'zh-Hans'),
        `DeepL oneshot 的 target_lang 应为 zh-Hans（zh-Hans→zh-Hans），实际 ${fmt(deeplBatches.map((b) => b.targetLang))}`);
      const youdaoBatches = batches.filter((b) => b.engine === 'youdao');
      t.ok(youdaoBatches.length >= 1 && youdaoBatches.every((b) => b.texts.every((x) => failedTexts.has(x))),
        `DeepL 拿不下时才走有道批量兜底：有道批量的文本应全部来自失败块，实际有道批量 ${youdaoBatches.length} 次、含块外文本 ${youdaoBatches.filter((b) => b.texts.some((x) => !failedTexts.has(x))).length} 次`);
    }

    if (!r || r.ok !== true) {
      t.fail(`translateTexts 300 条用例应返回 ok:true（多数条目成功），实际 ${fmt(r, 220)}`);
      return;
    }
    if (!Array.isArray(r.results)) {
      t.fail(`translateTexts 缺少 results 数组：${fmt(r, 220)}`);
      return;
    }
    resultsLen = r.results.length;
    failedObserved = r.failed;
    t.ok(r.results.length === texts.length, `results 长度应为 ${texts.length}，实际 ${r.results.length}`);
    if (r.results.length === texts.length) {
      let failedPositions = 0;
      for (let i = 0; i < texts.length; i++) {
        const res = r.results[i];
        if (doomedText != null && texts[i] === doomedText) {
          if (res === null) failedPositions += 1;
          else t.fail(`永久失败的文本 ${fmt(texts[i])}（index ${i}，位于第 2 块）在 results 中应为 null，实际 ${fmt(res, 160)}`);
        } else if (res && res.text === translateNormal(texts[i]) && typeof res.engine === 'string'
          && Object.prototype.hasOwnProperty.call(res, 'detected')) {
          correct += 1;
        } else {
          t.fail(`results[${i}] 顺序或译文错误：期望 ${fmt(translateNormal(texts[i]), 80)}，实际 ${fmt(res, 160)}`);
        }
      }
      t.ok(r.failed === failedPositions, `failed 应等于真正失败的条数 ${failedPositions}，实际 ${fmt(r.failed)}`);
    }
    t.ok(typeof r.engine === 'string' && r.engine.length > 0, `translateTexts 返回的 engine 应为非空字符串，实际 ${fmt(r.engine)}`);
  });

  return {
    problems: t.problems,
    summary: `${batchSummary}；results 长度 ${resultsLen}、译文正确 ${correct}/300、failed=${fmt(failedObserved)}（期望 1）、块外逐条请求 ${outsideCount} 次（期望 0）`,
  };
}

/* ------------------------------------------------------------------ */
/* 6. 请求超时不挂死：所有引擎 fetch 永远 pending                       */
/* ------------------------------------------------------------------ */
async function testRequestTimeout() {
  const t = checks();
  const limit = TIMEOUT_LIMIT_MS;
  let elapsed = 0;
  let outcome = '未执行';

  await withHarness(async (h) => {
    for (const e of ORDER) h.setHandler(e, () => ({ pending: true }));
    const started = performance.now();
    const r = await h.send({ type: 'translateOne', text: 'Timeout probe: every engine hangs forever.', to: TARGET }, limit + 2000);
    elapsed = performance.now() - started;

    if (isTimeout(r)) {
      outcome = `在 ${(elapsed / 1000).toFixed(1)}s 上限内仍未返回`;
      t.fail(`所有引擎 fetch 永久 pending 时，translateOne 在 ${(elapsed / 1000).toFixed(1)}s 内仍未返回（上限 ${(limit / 1000).toFixed(1)}s）：background.js 没有请求超时，调用方会永久挂起`);
    } else if (!(r && r.ok === false)) {
      outcome = `返回 ${fmt(r, 100)}`;
      t.fail(`所有引擎 fetch 永久 pending 时 translateOne 应返回 {ok:false}，实际 ${fmt(r, 200)}（耗时 ${(elapsed / 1000).toFixed(1)}s）`);
    } else if (elapsed > limit) {
      outcome = `ok:false，但耗时 ${(elapsed / 1000).toFixed(1)}s`;
      t.fail(`translateOne 在 ${(elapsed / 1000).toFixed(1)}s 后才返回 ok:false，超过上限 ${(limit / 1000).toFixed(1)}s`);
    } else {
      outcome = `ok:false（耗时 ${(elapsed / 1000).toFixed(2)}s）`;
    }
    const tried = h.count('youdao') + h.count('deepl') + h.count('mymemory');
    t.ok(tried >= 1, '超时用例应至少向一个引擎发出过 fetch');

    /* ---- 以下为新增断言：验证 8 秒 fetch 超时真正生效 ----
     * 三个引擎的 fetch 都是永久 pending，只有到 8s 被 abort 才会降级到下一个引擎，
     * 因此相邻两次引擎 fetch 的发起间隔应约等于 8000ms（+ translateSingle 失败后的 120ms 小睡）。 */
    t.ok(h.count('youdao') === 1 && h.count('deepl') === 1 && h.count('mymemory') === 1,
      `超时用例应依次尝试 3 个引擎各 1 次，实际 ${h.count('youdao')}/${h.count('deepl')}/${h.count('mymemory')}`);
    if (h.calls.length >= 3) {
      const gapYouDeep = h.calls[1].startedAt - h.calls[0].startedAt;
      const gapDeepMy = h.calls[2].startedAt - h.calls[1].startedAt;
      t.ok(gapYouDeep >= 7500 && gapYouDeep <= 10000,
        `有道 fetch 永久 pending 后应约 8s 超时再降级到 DeepL，实际间隔 ${gapYouDeep}ms`);
      t.ok(gapDeepMy >= 7500 && gapDeepMy <= 10000,
        `DeepL fetch 永久 pending 后应约 8s 超时再降级到 MyMemory，实际间隔 ${gapDeepMy}ms`);
    } else {
      t.fail(`超时用例应观察到 3 次引擎 fetch（有道/DeepL/MyMemory），实际 ${h.calls.length} 次`);
    }
  });

  return {
    problems: t.problems,
    summary: `translateOne 结果：${outcome}（上限 ${(limit / 1000).toFixed(1)}s）`,
  };
}

/* ------------------------------------------------------------------ */
/* 7. 页面缓存读写 + target 不匹配 + 清除 + 最近 30 页 LRU              */
/* ------------------------------------------------------------------ */
async function testCacheCrudAndLru() {
  const t = checks();
  let crudOk = false;
  let lruOk = false;
  let touchOk = false;

  await withHarness(async (h) => {
    const urlA = 'https://example.test/article-a';
    const pairsA = { 'Hello world': '你好，世界', 'Good morning': '早上好', 'Second paragraph': '第二段' };

    /* --- 7a. 写入 / 命中 / target 不匹配 / 清除 --- */
    const saveA = await h.send({ type: 'savePageCache', url: urlA, target: TARGET, mode: 'replace', pairs: pairsA }, 5000);
    t.ok(saveA && saveA.ok === true, `savePageCache 应返回 {ok:true}，实际 ${fmt(saveA)}`);
    const getA = await h.send({ type: 'getPageCache', url: urlA, target: TARGET }, 5000);
    if (!(getA && getA.ok === true)) t.fail(`getPageCache 应命中并返回 ok:true，实际 ${fmt(getA)}`);
    else t.ok(samePairs(getA.pairs, pairsA), `getPageCache 返回的 pairs 应与保存的一致，实际 ${fmt(getA.pairs)}`);
    const getWrong = await h.send({ type: 'getPageCache', url: urlA, target: 'ja' }, 5000);
    t.ok(getWrong && getWrong.ok === false, `target 不匹配（ja vs zh-Hans）应未命中并返回 ok:false，实际 ${fmt(getWrong, 200)}`);
    const getAgain = await h.send({ type: 'getPageCache', url: urlA, target: TARGET }, 5000);
    t.ok(getAgain && getAgain.ok === true && samePairs(getAgain.pairs, pairsA), `target 不匹配的查询不应清除缓存：再次用 zh-Hans 查询应仍命中，实际 ${fmt(getAgain, 200)}`);
    const clearA = await h.send({ type: 'clearPageCache', url: urlA }, 5000);
    t.ok(clearA && clearA.ok === true, `clearPageCache 应返回 {ok:true}，实际 ${fmt(clearA)}`);
    const getCleared = await h.send({ type: 'getPageCache', url: urlA, target: TARGET }, 5000);
    t.ok(getCleared && getCleared.ok === false, `clearPageCache 之后应未命中（ok:false），实际 ${fmt(getCleared, 200)}`);
    crudOk = t.problems.length === 0;

    /* --- 7b. 连写 35 页，只应保留最近 30 页 --- */
    const pages = [];
    let writeFailed = false;
    for (let i = 1; i <= 35; i++) {
      const url = `https://example.test/lru-${i}`;
      const pairs = { [`source ${i}`]: `译文 ${i}` };
      const sv = await h.send({ type: 'savePageCache', url, target: TARGET, mode: 'bilingual', pairs }, 5000);
      if (!(sv && sv.ok === true)) {
        t.fail(`LRU 写入第 ${i} 页失败：${fmt(sv)}`);
        writeFailed = true;
        break;
      }
      pages.push({ url, pairs });
      await realSleep(4); /* 让 Date.now() 能区分写入先后，避免同毫秒并列歧义 */
    }

    if (!writeFailed) {
      const oldStillHit = [];
      const recentMissed = [];
      for (let i = 0; i < 5; i++) {
        const g = await h.send({ type: 'getPageCache', url: pages[i].url, target: TARGET }, 5000);
        if (!(g && g.ok === false)) oldStillHit.push(i + 1);
      }
      for (let i = 5; i < 35; i++) {
        const g = await h.send({ type: 'getPageCache', url: pages[i].url, target: TARGET }, 5000);
        if (!(g && g.ok === true && samePairs(g.pairs, pages[i].pairs))) recentMissed.push(i + 1);
      }
      t.ok(oldStillHit.length === 0, `LRU：写满 35 页后最旧的 5 页应被淘汰，但第 ${oldStillHit.join(',')} 页仍命中（应只保留最近 30 页）`);
      t.ok(recentMissed.length === 0, `LRU：写满 35 页后最近 30 页应全部命中且 pairs 一致，但第 ${recentMissed.join(',')} 页未命中/不一致`);
      lruOk = oldStillHit.length === 0 && recentMissed.length === 0;

      /* --- 7c. 命中应刷新 LRU：读 p6 后再写 p36，应淘汰 p7 而不是 p6 --- */
      await realSleep(6);
      const touch = await h.send({ type: 'getPageCache', url: pages[5].url, target: TARGET }, 5000);
      const touchHit = !!(touch && touch.ok === true);
      if (!touchHit) t.fail(`LRU 命中刷新前置：p6 应命中却被判未命中：${fmt(touch, 200)}`);
      await realSleep(6);
      const p36 = { url: 'https://example.test/lru-36', pairs: { 'source 36': '译文 36' } };
      const sv36 = await h.send({ type: 'savePageCache', url: p36.url, target: TARGET, mode: 'bilingual', pairs: p36.pairs }, 5000);
      t.ok(sv36 && sv36.ok === true, `LRU：再写入第 36 页应成功，实际 ${fmt(sv36)}`);
      if (touchHit && sv36 && sv36.ok === true) {
        const g7 = await h.send({ type: 'getPageCache', url: pages[6].url, target: TARGET }, 5000);
        const g6 = await h.send({ type: 'getPageCache', url: pages[5].url, target: TARGET }, 5000);
        const g36 = await h.send({ type: 'getPageCache', url: p36.url, target: TARGET }, 5000);
        const ok7 = !!(g7 && g7.ok === false);
        const ok6 = !!(g6 && g6.ok === true && samePairs(g6.pairs, pages[5].pairs));
        const ok36 = !!(g36 && g36.ok === true && samePairs(g36.pairs, p36.pairs));
        t.ok(ok7, 'LRU：p6 被 getPageCache 读取刷新后，再写 p36 应淘汰最久未使用的 p7，但 p7 仍命中');
        t.ok(ok6, 'LRU：刚被 getPageCache 读取过的 p6 不应被淘汰，但 p6 未命中/不一致');
        t.ok(ok36, 'LRU：最新写入的 p36 应命中且 pairs 一致');
        touchOk = ok7 && ok6 && ok36;
      } else {
        t.ok(false, 'LRU 命中刷新子步骤未能执行（前置步骤失败）');
      }
    }
  });

  return {
    problems: t.problems,
    summary: `读写/目标语言不匹配/清除后未命中：${crudOk ? '通过' : '有失败'}；写入 35 页只保留最近 30 页：${lruOk ? '通过' : '有失败'}；命中刷新后写 p36 应淘汰 p7 并保留 p6/p36：${touchOk ? '通过' : '有失败或未执行'}`,
  };
}

/* ------------------------------------------------------------------ */
/* 8. 引擎偏好 enginePref：指定引擎排第一，失败/不支持目标语言时仍可降级 */
/* ------------------------------------------------------------------ */
async function testEnginePref() {
  const t = checks();
  const trace = [];
  const TEXTS = ['Alpha engine preference probe.', 'Beta engine preference probe.', 'Gamma engine preference probe.'];
  const allNormal = (r) => r && r.ok === true && Array.isArray(r.results) && r.results.length === TEXTS.length
    && r.results.every((x, i) => x && x.text === translateNormal(TEXTS[i]));

  /* 8a. 启动时从 chrome.storage.sync 读入偏好：预置 youdao → 批量第一发必须是有道 */
  await withHarness(async (h) => {
    await realSleep(10); // 等 background 启动时的 chrome.storage.sync.get 回调执行
    const r = await h.send({ type: 'translateTexts', texts: TEXTS, to: TARGET }, 30000);
    const first = h.calls[0] || null;
    trace.push(`启动预置 youdao → 首请求 ${first && first.engine}/${first && first.kind}`);
    t.ok(first && first.engine === 'youdao' && first.kind === 'batch',
      `启动读取 enginePref='youdao' 后，批量第一发应为有道批量，实际 ${fmt(first && { engine: first.engine, kind: first.kind })}`);
    t.ok(allNormal(r), `enginePref='youdao' 时有道批量应直接完成全部 ${TEXTS.length} 条且顺序正确，实际 ${fmt(r, 240)}`);
    t.ok(h.count('deepl') === 0, `enginePref='youdao' 且有道批量成功时不应调用 DeepL，实际 ${h.count('deepl')} 次`);
  }, { syncData: { enginePref: 'youdao' } });

  /* 8b. 运行时通过 storage.onChanged 切到 youdao：有道批量排第一，失败后 DeepL 批量兜底 */
  await withHarness(async (h) => {
    await h.setSync({ enginePref: 'youdao' });
    h.setHandler('youdao', () => httpErrorSpec(500, 'simulated youdao batch 500'));
    h.setHandler('deepl', normalHandler('deepl'));
    const r = await h.send({ type: 'translateTexts', texts: TEXTS, to: TARGET }, 30000);
    const first = h.calls[0] || null;
    const second = h.calls[1] || null;
    trace.push(`youdao 失败 → ${second && second.engine}/${second && second.kind}`);
    t.ok(first && first.engine === 'youdao' && first.kind === 'batch',
      `enginePref='youdao' 时第 1 个批量请求应为有道，实际 ${fmt(first && { engine: first.engine, kind: first.kind })}`);
    t.ok(second && second.engine === 'deepl' && second.kind === 'batch',
      `有道批量失败后应由 DeepL 批量兜底(排在有道之后)，实际 ${fmt(second && { engine: second.engine, kind: second.kind })}`);
    t.ok(allNormal(r), `youdao 偏好下有道失败后 DeepL 兜底的 results 应完整且顺序正确，实际 ${fmt(r, 240)}`);
  });

  /* 8c. 运行时切到 mymemory：跳过两个批量阶段，直接逐条且 MyMemory 排第一 */
  await withHarness(async (h) => {
    await h.setSync({ enginePref: 'mymemory' });
    const r = await h.send({ type: 'translateTexts', texts: TEXTS, to: TARGET }, 30000);
    const batches = h.calls.filter((c) => c.kind === 'batch');
    const engines = [...new Set(h.calls.map((c) => c.engine))];
    trace.push(`mymemory 偏好 → 批量 ${batches.length} 次,逐条引擎 [${engines.join(',')}]`);
    t.ok(batches.length === 0, `enginePref='mymemory' 应跳过两个批量阶段，实际批量请求 ${batches.length} 次`);
    t.ok(h.calls.length > 0 && h.calls.every((c) => c.engine === 'mymemory'),
      `enginePref='mymemory' 时逐条应全部先走 MyMemory，实际引擎 ${fmt(engines)}`);
    t.ok(r && r.ok === true && Array.isArray(r.results) && r.results.length === TEXTS.length
      && r.results.every((x, i) => x && x.text === translateNormal(TEXTS[i])) && r.engine === 'mymemory',
      `enginePref='mymemory' 时 results/engine 应正确，实际 ${fmt(r, 240)}`);
  });

  /* 8d. 指定引擎不支持目标语言(DeepL + 泰语)：不报错中断，自然落到后续引擎 */
  await withHarness(async (h) => {
    await h.setSync({ enginePref: 'deepl' });
    const src = 'Engine preference fallback probe.';
    const r = await h.send({ type: 'translateOne', text: src, to: 'th' }, 30000);
    trace.push(`deepl+th → ${r && r.result && r.result.engine}`);
    t.ok(r && r.ok === true && r.result && r.result.engine === 'youdao' && r.result.text === translateNormal(src),
      `enginePref='deepl' + 目标 th 时 DeepL 不支持该语言，应自然降级到有道成功，实际 ${fmt(r, 240)}`);
    t.ok(h.count('deepl') === 0, `DeepL 不支持 th 时不应发出 DeepL 请求，实际 ${h.count('deepl')} 次`);
  });

  /* 附：4.1 reinjectAll 消息契约 —— 自测 stub 下安全执行 / 缺 tabs API 时安全跳过，不抛错 */
  await withHarness(async (h) => {
    const rr = await h.send({ type: 'reinjectAll' }, 5000);
    t.ok(rr && rr.ok === true, `reinjectAll 应返回 {ok:true}，实际 ${fmt(rr)}`);
    await realSleep(10); // 等后台异步 reinjectAllTabs() 在 stub 下走完(ping 返回 ok → 不执行注入)
  });
  await withHarness(async (h) => {
    const rr = await h.send({ type: 'reinjectAll' }, 5000);
    t.ok(rr && rr.ok === true, `缺 chrome.tabs API 时 reinjectAll 仍应返回 {ok:true}，实际 ${fmt(rr)}`);
    await realSleep(10);
  }, { noTabsApi: true });
  trace.push('reinjectAll → ok(stub 有/无 chrome.tabs 均不抛错)');

  return {
    problems: t.problems,
    summary: `enginePref 顺序：${trace.join('；')}`,
  };
}

/* ------------------------------------------------------------------ */
/* 9. 取消中止：cancelTranslate 让在途 translateTexts 提前返回部分结果，   */
/*    并且不影响随后使用新 reqId 的请求（旧 reqId 在取消后也已清理）         */
/* ------------------------------------------------------------------ */
async function testCancelTranslate() {
  const t = checks();
  const texts = [
    'Cancel probe: DeepL batch handles this sentence.',
    'Cancel probe: DeepL batch handles this sentence too.',
    'Cancel probe: fallback batch hangs forever one.',
    'Cancel probe: fallback batch hangs forever two.',
  ];
  const OLD_REQ = 'selftest-cancel-' + Date.now();
  const NEW_REQ = 'selftest-cancel-new-' + Date.now();
  const CANCEL_LIMIT_MS = 5000;
  let youdaoBatchStarted = false;
  let cancelElapsedMs = null;
  let cancelResult = null;
  let newResult = null;
  let reuseOldResult = null;
  let cancelledTook = '未执行';

  await withHarness(async (h) => {
    const deeplTexts = new Set([texts[0], texts[1]]);
    /* DeepL 批量:前两条正常译出;后两条回显原文(被守卫判失败,留给有道批量)。
     * 延迟 600ms 让取消有机会落在"还在等"的窗口里。 */
    h.setHandler('deepl', (req) => {
      const spec = jsonSpec('deepl', req, req.texts.map((x) => (deeplTexts.has(x) ? translateNormal(x) : x)));
      return Object.assign({}, spec, { delayMs: 600 });
    });
    /* 有道批量、逐条(有道/DeepL/MyMemory)全部永久 pending:模拟后台卡死。 */
    h.setHandler('youdao', () => ({ pending: true }));
    h.setHandler('mymemory', () => ({ pending: true }));

    const pendingReq = h.send({ type: 'translateTexts', texts, to: TARGET, reqId: OLD_REQ }, CANCEL_LIMIT_MS);

    /* 等到有道批量真正发出(说明 DeepL 批量已经成功返回、余量进入卡住的兜底阶段) */
    const waitStart = performance.now();
    while (!h.calls.some((c) => c.engine === 'youdao' && c.kind === 'batch')) {
      if (performance.now() - waitStart > 10000) break;
      await realSleep(5);
    }
    youdaoBatchStarted = h.calls.some((c) => c.engine === 'youdao' && c.kind === 'batch');

    const cancelSentAt = performance.now();
    const cancelAck = await h.send({ type: 'cancelTranslate', reqId: OLD_REQ }, 5000);
    cancelResult = await pendingReq;
    cancelElapsedMs = performance.now() - cancelSentAt;
    cancelledTook = `取消后 ${(cancelElapsedMs / 1000).toFixed(2)}s 返回`;

    t.ok(cancelAck && cancelAck.ok === true, `cancelTranslate 应返回 {ok:true}，实际 ${fmt(cancelAck)}`);
    t.ok(youdaoBatchStarted, '前置条件未满足：没有观察到进入 pending 的有道批量请求（DeepL 批量后的余量应走有道批量）');
    if (isTimeout(cancelResult)) {
      t.fail(`cancelTranslate 后 translateTexts 在 ${(CANCEL_LIMIT_MS / 1000).toFixed(1)}s 内仍未返回（后台没有中止在途任务）`);
    } else if (!(cancelResult && cancelResult.ok === true)) {
      t.fail(`取消后的 translateTexts 应返回 ok:true 与部分结果，实际 ${fmt(cancelResult, 240)}`);
    } else {
      t.ok(Array.isArray(cancelResult.results) && cancelResult.results.length === texts.length,
        `取消后 results 长度应仍等于输入长度 ${texts.length}，实际 ${fmt(cancelResult.results, 200)}`);
      if (Array.isArray(cancelResult.results) && cancelResult.results.length === texts.length) {
        t.ok(cancelResult.results[0] && cancelResult.results[0].text === translateNormal(texts[0])
          && cancelResult.results[1] && cancelResult.results[1].text === translateNormal(texts[1]),
          `取消前 DeepL 批量已译出的前 2 条应保留在部分结果里，实际 ${fmt(cancelResult.results.slice(0, 2), 240)}`);
        t.ok(cancelResult.results[2] === null && cancelResult.results[3] === null,
          `取消时还卡在有道批量的后 2 条应为 null（不能编造译文），实际 ${fmt(cancelResult.results.slice(2), 240)}`);
        t.ok(cancelResult.failed === 2,
          `取消后 failed 应等于 null 的个数 2，实际 ${fmt(cancelResult.failed)}`);
      }
      t.ok(typeof cancelElapsedMs === 'number' && cancelElapsedMs <= CANCEL_LIMIT_MS,
        `cancelTranslate 后应在 ${CANCEL_LIMIT_MS}ms 内返回，实际 ${cancelElapsedMs == null ? '未知' : Math.round(cancelElapsedMs) + 'ms'}`);
    }

    /* --- 场景 B:取消之后再用新 reqId 发请求,必须完全正常(没被误中止/没被冷却污染) --- */
    for (const e of ORDER) h.setHandler(e, normalHandler(e));
    newResult = await h.send({ type: 'translateTexts', texts, to: TARGET, reqId: NEW_REQ }, 45000);
    if (!(newResult && newResult.ok === true) || !Array.isArray(newResult.results) || newResult.results.length !== texts.length) {
      t.fail(`取消后用新 reqId 的 translateTexts 应正常返回 ok:true 且 results 长度 ${texts.length}，实际 ${fmt(newResult, 240)}`);
    } else {
      texts.forEach((src, i) => {
        const r = newResult.results[i];
        if (!(r && r.text === translateNormal(src))) {
          t.fail(`取消后用新 reqId 的 results[${i}] 应正常译出 ${fmt(translateNormal(src), 80)}，实际 ${fmt(r, 180)}`);
        }
      });
    }

    /* --- 清理校验:取消过的旧 reqId 已从 cancelledReqs 删除,再次使用同一 reqId 也应正常 --- */
    reuseOldResult = await h.send({ type: 'translateTexts', texts, to: TARGET, reqId: OLD_REQ }, 45000);
    if (!(reuseOldResult && reuseOldResult.ok === true) || !Array.isArray(reuseOldResult.results)
      || reuseOldResult.results.some((r, i) => !(r && r.text === translateNormal(texts[i])))) {
      t.fail(`取消结束后旧 reqId 应已清理，再次用同一 reqId 应正常翻译，实际 ${fmt(reuseOldResult, 260)}`);
    }
  });

  return {
    problems: t.problems,
    summary: `有道批量 pending 时取消：${cancelledTook}（上限 ${CANCEL_LIMIT_MS / 1000}s）；新 reqId 正常=${fmt(newResult && newResult.ok)}，旧 reqId 复用正常=${fmt(reuseOldResult && reuseOldResult.ok)}`,
  };
}

/* ================================================================== */
/* 运行器                                                              */
/* ================================================================== */

const TESTS = [
  { name: '旧版警告守卫', run: testOldVersionWarning },
  { name: '回显守卫', run: testEchoGuard },
  { name: '引擎降级', run: testEngineFallback },
  { name: '限流冷却（HTTP 429）', run: testRateLimitCooldown },
  { name: '批量块失败不连坐', run: testBatchChunkIsolation },
  { name: '请求超时不挂死', run: testRequestTimeout },
  { name: '页面缓存读写与 LRU', run: testCacheCrudAndLru },
  { name: '引擎偏好（enginePref）', run: testEnginePref },
  { name: '取消中止', run: testCancelTranslate },
];

async function main() {
  console.log('简译 background.js 自测（零依赖，全程 mock fetch，不访问真实网络）');
  console.log(`被测文件: ${BACKGROUND_PATH}`);
  console.log(`SHA-256 : ${SOURCE_SHA256}`);
  console.log(`Node    : ${process.version} · 超时用例上限 ${(TIMEOUT_LIMIT_MS / 1000).toFixed(1)}s`);

  let pass = 0;
  let fail = 0;
  const started = Date.now();

  for (let i = 0; i < TESTS.length; i++) {
    const { name, run } = TESTS[i];
    const t0 = performance.now();
    let result = null;
    try {
      result = await run();
    } catch (e) {
      result = { summary: '', problems: [`用例执行异常: ${(e && e.stack) || e}`] };
    }
    const ms = Math.round(performance.now() - t0);
    const problems = (result && result.problems) || [];
    const summary = (result && result.summary) || '';
    const took = `(${(ms / 1000).toFixed(1)}s)`;

    if (problems.length === 0) {
      pass += 1;
      console.log(`\n[${i + 1}/${TESTS.length}] ${name} ... PASS ${took} — ${summary}`);
    } else {
      fail += 1;
      console.log(`\n[${i + 1}/${TESTS.length}] ${name} ... FAIL ${took} — ${summary}`);
      for (const p of problems.slice(0, 12)) console.log(`    • ${p}`);
      if (problems.length > 12) console.log(`    • …另有 ${problems.length - 12} 项未列出`);
    }
  }

  console.log('\n============================================================');
  console.log(`汇总: ${pass} PASS / ${fail} FAIL（共 ${TESTS.length} 个用例，用时 ${((Date.now() - started) / 1000).toFixed(1)}s）`);
  console.log(fail === 0 ? '结果: 全部通过' : '结果: 存在失败用例（退出码 1）');
  process.exitCode = fail === 0 ? 0 : 1;

  /* 兜底：若被测代码留下 ref 的句柄，确保打印完成后进程仍能退出（不改变退出码） */
  const bail = setTimeout(() => process.exit(process.exitCode || 0), 1000);
  if (typeof bail.unref === 'function') bail.unref();
}

main().catch((e) => {
  console.error('自测脚本自身异常:');
  console.error((e && e.stack) || e);
  process.exitCode = 1;
});
