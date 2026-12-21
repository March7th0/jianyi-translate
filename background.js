/* 简译 · 后台服务 Worker (v1.4)
 * 免翻墙多引擎链路(均国内直连、无需 API Key),失败自动切换:
 *   整页批量:默认(auto/deepl) DeepL oneshot 批量优先 → 有道换行批量兜底;
 *            指定 youdao 时两者对调;指定 mymemory 时跳过批量,直接逐条。
 *            DeepL oneshot 批量:每批 ≤100 条且总长 ≤1500(UTF-16),响应按索引一一对齐
 *            有道换行批量 aidemo.youdao.com:每块 ≤25 行且 ≤600 字,行数严格校验
 *   单条级联:按 enginePref 偏好排序(默认 有道 → DeepL oneshot → MyMemory)
 *   enginePref 存 chrome.storage.sync(auto | youdao | deepl | mymemory),只调顺序不删引擎
 *   (指定引擎失败/不支持目标语言时,仍会降级到后续引擎)。
 * 每个 fetch 都有 8 秒超时;译文统一过守卫(旧版告示文本 / 原文回显一律判失败并降级);
 * 引擎被限流(HTTP 429、有道 errorCode 411/102)后进入冷却,
 * 冷却表尽力持久化到 chrome.storage.session(SW 重启后异步读回,读写失败均静默忽略)。
 */

const YOUDAO_URL = 'https://aidemo.youdao.com/trans';
const DEEPL_URL = 'https://oneshot-free.www.deepl.com/v1/translate';
const MYMEMORY_URL = 'https://api.mymemory.translated.net/get';

const ENGINE_NAMES = { youdao: '有道翻译', deepl: 'DeepL', mymemory: 'MyMemory' };
const ENGINE_ORDER = ['youdao', 'deepl', 'mymemory'];
const YOU_MAX_LEN = 700;

/* 引擎偏好:来自 chrome.storage.sync.enginePref,只调顺序不删引擎(指定引擎失败仍可降级)。
 * 读取 / 监听失败都静默忽略,保持 auto,绝不阻塞翻译。 */
const ENGINE_PREF_KEY = 'enginePref';
const ENGINE_PREFS = ['auto', 'youdao', 'deepl', 'mymemory'];
let enginePref = 'auto';
function normalizeEnginePref(v) {
  return ENGINE_PREFS.indexOf(v) >= 0 ? v : 'auto';
}
/* 本次实际使用的引擎顺序:auto 保持默认;指定某引擎则它排第一,其余按默认顺序跟在后面 */
function effectiveEngineOrder() {
  const pref = normalizeEnginePref(enginePref);
  if (pref === 'auto') return ENGINE_ORDER.slice();
  return [pref].concat(ENGINE_ORDER.filter((e) => e !== pref));
}
try {
  chrome.storage.sync.get({ enginePref: 'auto' }, (d) => {
    try {
      if (chrome.runtime.lastError) return;
      if (d && d.enginePref != null) enginePref = normalizeEnginePref(d.enginePref);
    } catch (e) { /* 忽略坏数据 */ }
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    try {
      if ((area && area !== 'sync') || !changes || !changes[ENGINE_PREF_KEY]) return;
      enginePref = normalizeEnginePref(changes[ENGINE_PREF_KEY].newValue);
    } catch (e) { /* 忽略 */ }
  });
} catch (e) { /* 偏好读取失败不阻塞翻译,保持 auto */ }

/* 每个引擎的 fetch 超时:到点 abort,视为该引擎失败并降级到下一个 */
const FETCH_TIMEOUT_MS = 8000;

/* DeepL oneshot 实测规格:一次最多 256 条、text 总长 ≤1500 UTF-16 code units;
 * 200 条时自动检测会退化、个别条目原样回显 → 每批控制在 ≤100 条且总长 ≤1500。
 * 这里取 100 条/批(oneshot 实测上限 256 条,100 条以内质量稳定;已有译文守卫兜底回显),
 * 大幅减少 1500+ 段页面的请求次数;单个失败块仍由后续批量/逐条阶段兜底。 */
const DEEPL_MAX_TEXTS = 100;
const DEEPL_MAX_CHARS = 1500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* 取消支持:整页翻译的每个 translateTexts 可带 reqId;cancelTranslate 把 reqId 记入
 * cancelledReqs 并立即 abort 它在途的 fetch。translateMany 在循环边界检查 aborted(),
 * 命中后直接用已拿到的部分结果提前返回。不带 reqId 的调用完全不受影响。 */
const cancelledReqs = new Set();
const activeReqControllers = new Map();

/* 可被中止信号唤醒的 sleep:没有 signal 时与 sleep 完全相同 */
function sleepAbortable(ms, signal) {
  if (!signal) return sleep(ms);
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { signal.removeEventListener('abort', finish); } catch (e) { }
      resolve();
    };
    const timer = setTimeout(finish, ms);
    try { signal.addEventListener('abort', finish, { once: true }); } catch (e) { }
  });
}

/* 目标语言 → 各引擎的语言代码
 * DeepL oneshot 实测:zh-Hans / zh-Hant / en-US / pt-BR 及 ja ko fr de es it ru ar vi id;
 * 裸 zh、裸 pt、th 会 200 但原样回显原文 → 不映射(尤其 th 不映射到 DeepL,直接判不支持)。 */
const YOU_TO = {
  'zh-Hans': 'zh-CHS', 'zh-TW': 'zh-CHT', 'en': 'en', 'ja': 'ja', 'ko': 'ko',
  'fr': 'fr', 'de': 'de', 'ru': 'ru', 'es': 'es', 'pt': 'pt', 'it': 'it',
  'th': 'th', 'vi': 'vi', 'ar': 'ar'
};
const DEEPL_TO = {
  'zh-Hans': 'zh-Hans', 'zh-TW': 'zh-Hant', 'en': 'en-US', 'ja': 'ja', 'ko': 'ko',
  'fr': 'fr', 'de': 'de', 'ru': 'ru', 'es': 'es', 'pt': 'pt-BR', 'it': 'it',
  'ar': 'ar', 'vi': 'vi', 'id': 'id'
};
const MM_TO = {
  'zh-Hans': 'zh-CN', 'zh-TW': 'zh-TW', 'en': 'en', 'ja': 'ja', 'ko': 'ko',
  'fr': 'fr', 'de': 'de', 'ru': 'ru', 'es': 'es', 'pt': 'pt', 'it': 'it',
  'th': 'th', 'vi': 'vi', 'ar': 'ar'
};

/* ---------------- 译文守卫 ----------------
 * 旧版 DeepL 接口曾以 HTTP 200 把「请更新 DeepL」告示塞进译文;oneshot 在个别条目 / 不支持的
 * 语言码下也会原样回显原文。两者都绝不能当成译文返回:
 *   - 单条路径:视为该引擎失败,继续降级到下一个引擎;
 *   - 批量路径:该条置 null,交给后续逐条阶段重试。 */
const BAD_TRANSLATION_PATTERNS = [
  /older version of deepl/i,
  /old version of deepl/i,
  /update to the latest version/i,
  /旧版本/,
  /更新至最新版本/,
  /请更新至最新版本/
];

/* 源文本是否"看起来已经是目标语言"(逻辑与 content.js 的 looksLikeTargetLang 保持一致) */
function srcLooksLikeTarget(src, to) {
  const text = String(src == null ? '' : src);
  const base = String(to == null ? '' : to).split('-')[0];
  if (base === 'zh') {
    const hasKana = /[\u3040-\u30ff]/.test(text);
    const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
    return !hasKana && cjk > 0 && cjk / text.length > 0.2;
  }
  if (base === 'ja') return /[\u3040-\u30ff]/.test(text);
  if (base === 'ko') return /[\uac00-\ud7af]/.test(text);
  if (base === 'en') return !/[^\x00-\x7F]/.test(text) && /[A-Za-z]/.test(text);
  return false;
}

function isBadTranslation(src, dst, to) {
  if (typeof dst !== 'string') return true;
  for (let i = 0; i < BAD_TRANSLATION_PATTERNS.length; i++) {
    if (BAD_TRANSLATION_PATTERNS[i].test(dst)) return true;
  }
  const a = dst.trim();
  const b = String(src == null ? '' : src).trim();
  if (a === b && !srcLooksLikeTarget(b, to)) return true; // 原文回显(源文本本身已是目标语言则放行)
  return false;
}

/* 引擎冷却表:限流后暂停一段时间,期间自动跳到下一个引擎。
 * 内存 map 是唯一判断依据;chrome.storage.session 只是尽力而为的持久化:
 * 写入 / 启动读回都是异步且 try/catch,失败静默忽略,绝不阻塞或影响翻译主流程。 */
const COOLDOWN_KEY = 'jyCooldownUntil';
const cooldownUntil = {};
function inCooldown(e) { return (cooldownUntil[e] || 0) > Date.now(); }
function setCooldown(e, ms) {
  cooldownUntil[e] = Date.now() + ms;
  persistCooldown();
}
function persistCooldown() {
  try {
    const area = chrome && chrome.storage && chrome.storage.session;
    if (!area || typeof area.set !== 'function') return;
    const snap = {};
    const now = Date.now();
    for (const k of Object.keys(cooldownUntil)) {
      if (cooldownUntil[k] > now) snap[k] = cooldownUntil[k];
    }
    const ret = area.set({ [COOLDOWN_KEY]: snap });
    if (ret && typeof ret.catch === 'function') ret.catch(() => { });
  } catch (e) { /* 持久化失败不影响冷却与翻译 */ }
}
function restoreCooldown() {
  try {
    const area = chrome && chrome.storage && chrome.storage.session;
    if (!area || typeof area.get !== 'function') return;
    const ret = area.get(COOLDOWN_KEY);
    if (ret && typeof ret.then === 'function') {
      ret.then((d) => {
        try {
          const saved = d && d[COOLDOWN_KEY];
          if (!saved || typeof saved !== 'object') return;
          const now = Date.now();
          for (const k of Object.keys(saved)) {
            const until = Number(saved[k]);
            // 合并:只接受仍未过期且比内存里更晚的值(SW 启动期间新写入的冷却不被旧值覆盖)
            if (Number.isFinite(until) && until > now && until > (cooldownUntil[k] || 0)) cooldownUntil[k] = until;
          }
        } catch (e) { /* 忽略坏数据 */ }
      }).catch(() => { });
    }
  } catch (e) { /* SW 启动读回失败忽略 */ }
}
restoreCooldown();

let lastEngine = null;

/* 简易语言猜测:给需要源语言的兜底引擎(如 MyMemory)提供提示 */
function guessLang(text) {
  if (/[\u3040-\u30ff]/.test(text)) return 'ja';       // 日语假名
  if (/[\uac00-\ud7af]/.test(text)) return 'ko';       // 韩文
  if (/[\u0400-\u04ff]/.test(text)) return 'ru';       // 西里尔
  if (/[\u0e00-\u0e7f]/.test(text)) return 'th';       // 泰文
  if (/[\u0600-\u06ff]/.test(text)) return 'ar';       // 阿拉伯
  if (/[\u4e00-\u9fff]/.test(text)) return 'zh-Hans';  // 汉字
  if (!/[^\x00-\x7F]/.test(text) && /[A-Za-z]/.test(text)) return 'en'; // 纯ASCII
  return null;
}

/* ---------------- 带 8 秒超时的 fetch ----------------
 * extSignal(可选):来自 translateMany 的取消信号;中止时立刻 abort 本次 fetch,
 * 让 cancelTranslate 不用等满 8 秒超时。不传时行为与原实现完全一致。 */
async function fetchWithTimeout(url, init, extSignal) {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; try { ctrl.abort(); } catch (e) { } }, FETCH_TIMEOUT_MS);
  const onExtAbort = () => { try { ctrl.abort(); } catch (e) { } };
  const hasExt = !!(extSignal && typeof extSignal.addEventListener === 'function');
  if (extSignal && extSignal.aborted) onExtAbort();
  else if (hasExt) extSignal.addEventListener('abort', onExtAbort, { once: true });
  try {
    return await fetch(url, Object.assign({}, init || {}, { signal: ctrl.signal }));
  } catch (e) {
    if (ctrl.signal && ctrl.signal.aborted) {
      throw new Error(timedOut ? '请求超时(' + (FETCH_TIMEOUT_MS / 1000) + 's)' : '请求已取消');
    }
    throw e;
  } finally {
    clearTimeout(timer);
    if (hasExt) { try { extSignal.removeEventListener('abort', onExtAbort); } catch (e) { } }
  }
}

/* ---------------- 引擎实现 ---------------- */

async function youdaoTranslate(text, to, signal) {
  if (text.length > YOU_MAX_LEN) throw new Error('有道:文本超长');
  const target = YOU_TO[to];
  if (!target) throw new Error('有道:不支持该语言');
  const res = await fetchWithTimeout(YOUDAO_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
    body: new URLSearchParams({ q: text, from: 'auto', to: target }).toString()
  }, signal);
  if (res.status === 429) { setCooldown('youdao', 45000); throw new Error('有道:请求过于频繁'); }
  if (!res.ok) throw new Error('有道:HTTP ' + res.status);
  const data = await res.json();
  const code = String(data.errorCode == null ? '' : data.errorCode);
  if (code !== '0') {
    if (code === '411' || code === '102') {
      setCooldown('youdao', 45000);
      throw new Error('有道:请求过于频繁');
    }
    throw new Error('有道:errorCode ' + code);
  }
  const t = data.translation && data.translation[0];
  if (!t) throw new Error('有道:无结果');
  if (isBadTranslation(text, String(t), to)) throw new Error('有道:译文不可用');
  return { detected: null, text: String(t) };
}

/* 有道批量:多行合并单次请求,实测逐行严格对齐(谷歌式秒翻的关键)。
 * 返回与 lines 等长的数组;被守卫拦下的行(告示/回显)为 null,不连累同块其它行。 */
async function youdaoTranslateBatch(lines, to, signal) {
  const target = YOU_TO[to];
  if (!target) throw new Error('有道:不支持该语言');
  const q = lines.join('\n');
  if (q.length > 700) throw new Error('有道:批量块超长');
  const res = await fetchWithTimeout(YOUDAO_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' },
    body: new URLSearchParams({ q: q, from: 'auto', to: target }).toString()
  }, signal);
  if (res.status === 429) { setCooldown('youdao', 45000); throw new Error('有道:请求过于频繁'); }
  if (!res.ok) throw new Error('有道:HTTP ' + res.status);
  const data = await res.json();
  const code = String(data.errorCode == null ? '' : data.errorCode);
  if (code !== '0') {
    if (code === '411' || code === '102') {
      setCooldown('youdao', 45000);
      throw new Error('有道:请求过于频繁');
    }
    throw new Error('有道:errorCode ' + code);
  }
  const t = data.translation && data.translation[0];
  if (!t) throw new Error('有道:无结果');
  const parts = String(t).split(/\r?\n/);
  if (parts.length !== lines.length) throw new Error('有道:行数不匹配(' + parts.length + '/' + lines.length + ')');
  return parts.map((p, i) => (!p || isBadTranslation(lines[i], p, to)) ? null : p);
}

/* DeepL oneshot:POST oneshot-free.www.deepl.com/v1/translate
 * body {"text":[字符串数组],"target_lang":"..."};响应 translations 与输入按下标一一对齐。
 * detected_source_language 是小写基础码(如 en / zh)。 */
function deeplDetected(item) {
  const raw = item && item.detected_source_language;
  if (!raw) return null;
  return String(raw).toLowerCase().split('-')[0] || null;
}

async function deeplRequest(texts, target, signal) {
  const res = await fetchWithTimeout(DEEPL_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'None' },
    body: JSON.stringify({ text: texts, target_lang: target })
  }, signal);
  if (res.status === 429) { setCooldown('deepl', 25000); throw new Error('DeepL:请求过于频繁'); }
  if (!res.ok) throw new Error('DeepL:HTTP ' + res.status);
  let data = null;
  try { data = await res.json(); } catch (e) { throw new Error('DeepL:响应不是 JSON'); }
  const arr = data && data.translations;
  if (!Array.isArray(arr)) throw new Error('DeepL:无结果');
  if (arr.length !== texts.length) throw new Error('DeepL:返回条数不匹配(' + arr.length + '/' + texts.length + ')');
  return arr;
}

async function deeplTranslate(text, to, signal) {
  const target = DEEPL_TO[to];
  if (!target) throw new Error('DeepL:不支持该语言');
  if (text.length > DEEPL_MAX_CHARS) throw new Error('DeepL:文本超长');
  const arr = await deeplRequest([text], target, signal);
  const item = arr && arr[0];
  const t = item && typeof item.text === 'string' ? item.text : '';
  if (!t) throw new Error('DeepL:无结果');
  if (isBadTranslation(text, t, to)) throw new Error('DeepL:译文不可用');
  return { detected: deeplDetected(item), text: t };
}

/* DeepL 批量:内部按「≤100 条且总长 ≤1500(UTF-16 code units)」切块,逐块请求。
 * 某块失败(HTTP 错误/超时/条数不匹配/限流)只把该块置 null 并继续下一块(限流冷却则不再发后续块)。
 * 返回与 texts 等长的数组,每项为 {engine,detected,text} 或 null。 */
async function deeplTranslateBatch(texts, to, signal, shouldStop) {
  const target = DEEPL_TO[to];
  if (!target) throw new Error('DeepL:不支持该语言');
  const out = new Array(texts.length).fill(null);
  const chunks = [];
  let cur = [], size = 0;
  for (let i = 0; i < texts.length; i++) {
    const t = String(texts[i] == null ? '' : texts[i]);
    if (t.length > DEEPL_MAX_CHARS) continue; // 单条自身超限:无法走批量,留给后续逐条路径
    if (cur.length && (cur.length >= DEEPL_MAX_TEXTS || size + t.length > DEEPL_MAX_CHARS)) {
      chunks.push(cur); cur = []; size = 0;
    }
    cur.push({ i: i, t: t });
    size += t.length;
  }
  if (cur.length) chunks.push(cur);

  for (let ci = 0; ci < chunks.length; ci++) {
    if (shouldStop && shouldStop()) break; // 每个批量块之前:已取消就不再发新块
    if (inCooldown('deepl')) break;
    const chunk = chunks[ci];
    try {
      const arr = await deeplRequest(chunk.map((c) => c.t), target, signal);
      chunk.forEach((c, j) => {
        const item = arr[j];
        const t = item && typeof item.text === 'string' ? item.text : '';
        if (!t) return;
        if (isBadTranslation(c.t, t, to)) return; // 该条置 null,留给逐条阶段重试
        out[c.i] = { engine: 'deepl', detected: deeplDetected(item), text: t };
      });
    } catch (e) {
      console.warn('[简译] DeepL 批量块失败(' + ((e && e.message) || e) + '),该块 ' + chunk.length + ' 条留给逐条/其它引擎');
      continue; // 失败块不连坐:后续块继续走批量
    }
    if (shouldStop && shouldStop()) break;
    if (ci < chunks.length - 1) await sleepAbortable(120 + Math.random() * 130, signal);
  }
  return out;
}

async function mymemoryTranslate(text, to, hint, signal) {
  const target = MM_TO[to];
  if (!target) throw new Error('MyMemory:不支持该语言');
  const srcCode = (hint && MM_TO[hint]) ? hint : guessLang(text);
  const source = (srcCode && MM_TO[srcCode]) ? MM_TO[srcCode] : 'Autodetect';
  const url = MYMEMORY_URL +
    '?q=' + encodeURIComponent(text) +
    '&langpair=' + encodeURIComponent(source + '|' + target) +
    '&de=jianyi-translate%40example.com';
  const res = await fetchWithTimeout(url, null, signal);
  if (res.status === 429) { setCooldown('mymemory', 30000); throw new Error('MyMemory:请求过于频繁'); }
  if (!res.ok) throw new Error('MyMemory:HTTP ' + res.status);
  const data = await res.json();
  const t = data && data.responseData && data.responseData.translatedText;
  if (!t) throw new Error('MyMemory:无结果');
  if (isBadTranslation(text, String(t), to)) throw new Error('MyMemory:译文不可用');
  return { detected: srcCode || null, text: String(t) };
}

/* ---------------- 引擎调度 ---------------- */

async function translateSingle(text, to, hint, signal) {
  let lastErr = null;
  for (const eng of effectiveEngineOrder()) {
    if (signal && signal.aborted) throw new Error('请求已取消');
    if (inCooldown(eng)) continue;
    try {
      let r;
      if (eng === 'youdao') r = await youdaoTranslate(text, to, signal);
      else if (eng === 'deepl') r = await deeplTranslate(text, to, signal);
      else r = await mymemoryTranslate(text, to, hint, signal);
      if (!r || typeof r.text !== 'string' || !r.text) throw new Error((ENGINE_NAMES[eng] || eng) + ':无结果');
      if (isBadTranslation(text, r.text, to)) throw new Error((ENGINE_NAMES[eng] || eng) + ':译文不可用'); // 守卫兜底
      lastEngine = eng;
      return { engine: eng, detected: r.detected, text: r.text };
    } catch (e) {
      lastErr = e;
      if (signal && signal.aborted) throw e; // 取消:不再降级到下一个引擎
      if (!inCooldown(eng)) await sleep(120);
    }
  }
  throw lastErr || new Error('所有翻译引擎均不可用');
}

/* 并发池:limit 个 worker 消费队列,每条之间留间隔 */
async function pooledMap(items, limit, fn, gapMin, gapMax, shouldStop) {
  const out = new Array(items.length).fill(null);
  let idx = 0;
  const stopped = () => !!(shouldStop && shouldStop());
  async function worker() {
    while (idx < items.length) {
      if (stopped()) return; // 取下一条之前:已取消就不再领新条目
      const i = idx++;
      try {
        out[i] = await fn(items[i], i);
        if (stopped()) return;
        await sleep(gapMin + Math.random() * (gapMax - gapMin));
      } catch (e) {
        out[i] = null;
        console.warn('[简译] 条目失败:' + ((e && e.message) ? e.message : e));
        if (stopped()) return;
        await sleep(400);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  return out;
}

async function translateMany(texts, to, reqId) {
  const uniq = [...new Set(texts)];
  console.log('[简译] 批量翻译开始:' + uniq.length + ' 条去重文本 → ' + to);
  const out = new Array(uniq.length).fill(null);
  let engine = null;

  /* 取消上下文:只有带 reqId 的调用才登记,方便 cancelTranslate 立即 abort 在途 fetch。
   * aborted() 在每个循环边界调用;命中后 finishEarly() 用已拿到的 out 组装结果提前返回。 */
  const reqCtrl = reqId != null ? new AbortController() : null;
  if (reqCtrl) activeReqControllers.set(reqId, reqCtrl);
  const signal = reqCtrl ? reqCtrl.signal : undefined;
  const aborted = () => (signal && signal.aborted) || (reqId != null && cancelledReqs.has(reqId));
  const cleanupReq = () => {
    if (reqId == null) return;
    cancelledReqs.delete(reqId);
    activeReqControllers.delete(reqId);
  };
  const finishEarly = () => {
    cleanupReq();
    let engineOut = engine;
    out.forEach((r) => { if (r && !engineOut) engineOut = r.engine; });
    const map = new Map();
    uniq.forEach((t, i) => map.set(t, out[i]));
    const results = texts.map((t) => map.get(t));
    let failed = 0;
    for (let i = 0; i < results.length; i++) { if (!results[i]) failed++; }
    console.log('[简译] 批量翻译已取消:提前返回部分结果,已译 ' + (results.length - failed) + '/' + results.length + ' 条');
    return { engine: engineOut, failed, results: results };
  };
  if (!uniq.length) { cleanupReq(); return { engine: null, failed: 0, results: [] }; }
  if (aborted()) return finishEarly();

  /* 批量阶段顺序尊重引擎偏好:
   *   auto / deepl → DeepL oneshot 批量优先,有道换行批量兜底(默认链路);
   *   youdao       → 先有道换行批量,DeepL 批量兜底;
   *   mymemory     → 跳过两个批量阶段,直接进入阶段 2 逐条(逐条顺序里 MyMemory 排第一)。 */
  const pref = normalizeEnginePref(enginePref);
  const batchPlan = pref === 'mymemory' ? [] : (pref === 'youdao' ? ['youdao', 'deepl'] : ['deepl', 'youdao']);
  for (const beng of batchPlan) {
    if (aborted()) return finishEarly(); // 每个批量阶段之前
    if (beng === 'deepl') {
      /* 阶段1a:DeepL oneshot 批量(≤100 条/批且总长 ≤1500,响应按索引一一对齐)。
       * 只处理尚未拿到译文的条目(有道优先时这里就是余量)。 */
      if (inCooldown('deepl')) continue;
      const pending = [];
      out.forEach((r, i) => { if (!r) pending.push(i); });
      if (!pending.length) continue;
      try {
        /* 每个 DeepL 批量块之前由 shouldStop(aborted) 检查是否已取消 */
        const rs = await deeplTranslateBatch(pending.map((i) => uniq[i]), to, signal, aborted);
        let got = 0;
        rs.forEach((r, j) => { if (r) { out[pending[j]] = r; got++; } });
        if (aborted()) return finishEarly();
        if (got) { engine = engine || 'deepl'; await sleepAbortable(120 + Math.random() * 130, signal); }
      } catch (e) {
        if (aborted()) return finishEarly();
        console.warn('[简译] DeepL 批量不可用(' + ((e && e.message) || e) + '),余量转有道批量/逐条');
      }
    } else {
      /* 阶段1b:余量 → 有道换行批量(每块 ≤25 行且 ≤600 字符,行数严格校验)。
       * 某块失败只影响该块:其条目留给阶段 2 逐条/另一个批量,后续块继续走批量(continue,不 break)。 */
      if (inCooldown('youdao')) continue;
      const rest = [];
      out.forEach((r, i) => { if (!r) rest.push(i); });
      if (!rest.length) continue;
      const chunks = [];
      let cur = [], size = 0;
      for (const i of rest) {
        const t = uniq[i];
        if (cur.length && (cur.length >= 25 || size + t.length > 600)) { chunks.push(cur); cur = []; size = 0; }
        cur.push({ i: i, t: t }); size += t.length;
      }
      if (cur.length) chunks.push(cur);
      for (const chunk of chunks) {
        if (aborted()) return finishEarly(); // 每个有道批量块之前
        if (inCooldown('youdao')) break;
        try {
          const parts = await youdaoTranslateBatch(chunk.map((c) => c.t), to, signal);
          let got = 0;
          chunk.forEach((c, j) => {
            const t = parts[j];
            if (typeof t === 'string' && t) { out[c.i] = { engine: 'youdao', detected: null, text: t }; got++; }
          });
          if (got) engine = engine || 'youdao';
          if (aborted()) return finishEarly();
          await sleepAbortable(450 + Math.random() * 300, signal);
        } catch (e) {
          if (aborted()) return finishEarly();
          console.warn('[简译] 批量块失败(' + ((e && e.message) || e) + '),该块余量转逐条');
          continue;
        }
      }
    }
  }
  if (aborted()) return finishEarly();

  /* 阶段2:剩余文本逐条级联(顺序由 effectiveEngineOrder() 决定,偏好引擎排第一) */
  let hint = null; // 页面级语言提示:任一条检测出语言后,供兜底引擎使用
  out.forEach((r) => { if (r && r.detected && !hint) hint = r.detected; });
  const learn = (r) => { if (r && r.detected && !hint) hint = r.detected; };
  const todo = [];
  uniq.forEach((t, i) => { if (!out[i]) todo.push(i); });
  if (todo.length) {
    const res2 = await pooledMap(todo, 2, async (i) => {
      const r = await translateSingle(uniq[i], to, hint, signal);
      learn(r);
      return r;
    }, 250, 500, aborted);
    res2.forEach((r, j) => { out[todo[j]] = r; });
    if (aborted()) return finishEarly(); // 阶段 2 之后:不再进入重试
  }

  /* 阶段3:失败自动重试一轮(冷却中的引擎会自动跳过,此时语言提示已就绪) */
  const failedIdx = [];
  out.forEach((r, i) => { if (!r) failedIdx.push(i); });
  if (failedIdx.length) {
    if (aborted()) return finishEarly(); // sleep(1500) 之前:已取消就不再等
    console.log('[简译] 自动重试 ' + failedIdx.length + ' 条失败文本…');
    await sleepAbortable(1500, signal);
    for (const i of failedIdx) {
      if (aborted()) return finishEarly(); // 每条之前
      try {
        const r = await translateSingle(uniq[i], to, hint, signal);
        learn(r);
        out[i] = r;
        if (aborted()) return finishEarly(); // sleep(700) 之前
        await sleepAbortable(700, signal);
      } catch (e) {
        if (aborted()) return finishEarly(); // sleep(900) 之前
        await sleepAbortable(900, signal);
      }
    }
    if (aborted()) return finishEarly();
  }

  if (aborted()) return finishEarly(); // 兜底:不再进入最后的"全失败试探"
  let failedUnique = 0, lastErr = null;
  out.forEach((r) => { if (!r) failedUnique++; else if (!engine) engine = r.engine; });
  console.log('[简译] 批量翻译完成:引擎 ' + (engine || '?') + ',唯一失败 ' + failedUnique + '/' + uniq.length);
  if (failedUnique >= uniq.length) {
    try { await translateSingle(uniq[0], to, hint, signal); } catch (e) { lastErr = e; }
    if (aborted()) return finishEarly();
    cleanupReq();
    throw lastErr || new Error('所有翻译引擎均不可用');
  }
  cleanupReq();
  const map = new Map();
  uniq.forEach((t, i) => map.set(t, out[i]));
  const results = texts.map((t) => map.get(t));
  /* failed 恒等于 results 中 null 的个数(输入有重复文本时也成立) */
  let failed = 0;
  for (let i = 0; i < results.length; i++) { if (!results[i]) failed++; }
  return { engine, failed, results: results };
}

/* ---------------- 消息处理 ---------------- */

/* 页面翻译缓存(供返回页面时秒恢复),由后台统一读写 */
async function getCacheEntries() {
  const d = await chrome.storage.local.get({ jyPageCache: {} });
  return (d && d.jyPageCache) || {};
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (msg && msg.type === 'translateOne' && typeof msg.text === 'string') {
        const r = await translateSingle(msg.text.trim(), msg.to || 'zh-Hans', null);
        sendResponse({ ok: true, result: r });
      } else if (msg && msg.type === 'translateTexts' && Array.isArray(msg.texts)) {
        const r = await translateMany(msg.texts, msg.to || 'zh-Hans', msg.reqId);
        sendResponse({ ok: true, engine: r.engine, failed: r.failed, results: r.results });
      } else if (msg && msg.type === 'cancelTranslate') {
        /* 中止在途的整页翻译:登记 reqId 让循环边界检查命中,并立即 abort 它在途的 fetch。
         * 集合超过 200 条时直接清空,避免长时间不清理造成泄漏。 */
        if (msg.reqId != null) {
          cancelledReqs.add(msg.reqId);
          const ctrl = activeReqControllers.get(msg.reqId);
          if (ctrl) { try { ctrl.abort(); } catch (e) { } }
          if (cancelledReqs.size > 200) cancelledReqs.clear();
        }
        sendResponse({ ok: true });
      } else if (msg && msg.type === 'engineInfo') {
        sendResponse({ ok: true, engine: lastEngine, name: lastEngine ? ENGINE_NAMES[lastEngine] : null });
      } else if (msg && msg.type === 'reinjectAll') {
        // 弹窗打开时调用:把内容脚本重新注入所有标签页(旧页面里的旧脚本可能已因扩展重载而失效)
        reinjectAllTabs(); // 异步逐个处理,不阻塞响应;内部已静默吞掉所有失败
        sendResponse({ ok: true });
      } else if (msg && msg.type === 'savePageCache' && msg.url && msg.pairs) {
        const pairs = msg.pairs;
        const n = Object.keys(pairs).length;
        if (n === 0 || n > 4000) { sendResponse({ ok: false }); return; }
        const entries = await getCacheEntries();
        entries[msg.url] = { t: Date.now(), target: msg.target || 'zh-Hans', mode: msg.mode || 'replace', pairs: pairs };
        const keys = Object.keys(entries);
        if (keys.length > 30) { // LRU:只保留最近 30 页
          keys.sort((a, b) => (entries[a].t || 0) - (entries[b].t || 0));
          for (const k of keys.slice(0, keys.length - 30)) delete entries[k];
        }
        await chrome.storage.local.set({ jyPageCache: entries });
        console.log('[简译] 已缓存本页 ' + n + ' 段译文(当前共缓存 ' + keys.length + ' 页)→ ' + msg.url);
        sendResponse({ ok: true });
      } else if (msg && msg.type === 'getPageCache' && msg.url) {
        const entries = await getCacheEntries();
        const entry = entries[msg.url];
        if (entry && entry.pairs && entry.target === (msg.target || 'zh-Hans')) {
          entry.t = Date.now(); // 命中即刷新 LRU 时间戳
          await chrome.storage.local.set({ jyPageCache: entries });
          console.log('[简译] 缓存命中 ' + Object.keys(entry.pairs).length + ' 段 → ' + msg.url);
          sendResponse({ ok: true, pairs: entry.pairs });
        } else {
          console.log('[简译] 缓存未命中 → ' + msg.url);
          sendResponse({ ok: false });
        }
      } else if (msg && msg.type === 'clearPageCache' && msg.url) {
        const entries = await getCacheEntries();
        if (entries[msg.url]) {
          delete entries[msg.url];
          await chrome.storage.local.set({ jyPageCache: entries });
          console.log('[简译] 已清除页面缓存 → ' + msg.url);
        }
        sendResponse({ ok: true });
      } else if (msg && msg.type === 'pageAction') {
        // 弹窗按钮走这里:先确保页面已注入脚本,再转发指令
        const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
        const tab = tabs && tabs[0];
        if (!tab || typeof tab.id !== 'number') {
          sendResponse({ ok: false, error: '未找到活动标签页' });
          return;
        }
        const inj = await ensureInjected(tab.id);
        if (!inj.ok) {
          badgeFail(tab.id);
          sendResponse({ ok: false, error: inj.error || '此页面类型无法注入翻译脚本' });
          return;
        }
        console.log('[简译] 页面指令 ' + msg.action + ' → tab ' + tab.id);
        try {
          chrome.tabs.sendMessage(tab.id, { type: msg.action }, () => void chrome.runtime.lastError);
          sendResponse({ ok: true });
        } catch (e) {
          sendResponse({ ok: false, error: '指令发送失败' });
        }
      }
    } catch (e) {
      sendResponse({ ok: false, error: (e && e.message) ? e.message : String(e) });
    }
  })();
  return true; // 异步响应
});

/* ---------------- 页面注入(扩展更新/重载后,旧页面无需手动刷新) ---------------- */

function pingTab(tabId) {
  return new Promise((resolve) => {
    try {
      chrome.tabs.sendMessage(tabId, { type: 'ping' }, (res) => {
        void chrome.runtime.lastError;
        resolve(!!(res && res.ok));
      });
    } catch (e) { resolve(false); }
  });
}

async function ensureInjected(tabId) {
  if (await pingTab(tabId)) return { ok: true };
  let err = null;
  try {
    await chrome.scripting.insertCSS({ target: { tabId }, files: ['content.css'] });
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
  } catch (e) {
    err = e;
  }
  if (err) {
    const msg = (err && err.message) ? err.message : String(err);
    console.warn('[简译] 注入失败, tab ' + tabId + ':', msg);
    return { ok: false, error: msg };
  }
  if (await pingTab(tabId)) return { ok: true };
  console.warn('[简译] 注入后脚本无响应, tab ' + tabId + '(请刷新页面重试)');
  return { ok: false, error: '注入后脚本无响应,请刷新页面后重试' };
}

/* 扩展安装/更新/重载后,旧标签页里的内容脚本 chrome.runtime 已失效(划词会报无法连接翻译服务)。
 * 这里遍历所有标签页,逐个走 ensureInjected:能 ping 通就跳过,否则重新注入 content.js 让新实例接管。
 * 单个标签页失败(chrome://、商店页、PDF 等)静默忽略,绝不影响其它标签页和扩展加载;
 * tabs / query API 缺失时也安全跳过(自测 stub 或旧环境)。 */
async function reinjectAllTabs() {
  try {
    if (!chrome.tabs || typeof chrome.tabs.query !== 'function') return;
    const tabs = await chrome.tabs.query({});
    if (!Array.isArray(tabs)) return;
    for (const tab of tabs) {
      if (!tab || typeof tab.id !== 'number') continue;
      try { await ensureInjected(tab.id); } catch (e) { /* 单个标签页失败静默忽略 */ }
    }
  } catch (e) { /* 查询/遍历失败静默忽略,不阻塞扩展加载 */ }
}

function badgeFail(tabId) {
  try {
    chrome.action.setBadgeBackgroundColor({ tabId, color: '#d4380d' });
    chrome.action.setBadgeText({ tabId, text: '!' });
    chrome.action.setTitle({ tabId, title: '简译:此页面类型无法注入翻译脚本' });
    setTimeout(() => { try { chrome.action.setBadgeText({ tabId, text: '' }); } catch (e) { } }, 5000);
  } catch (e) { }
}

async function sendToTab(tabId, msg) {
  const inj = await ensureInjected(tabId);
  if (!inj.ok) {
    badgeFail(tabId);
    console.warn('[简译] 无法向 tab ' + tabId + ' 发送指令' + (inj.error ? ':' + inj.error : ''));
    return;
  }
  console.log('[简译] 页面指令 ' + msg.type + ' → tab ' + tabId);
  try {
    chrome.tabs.sendMessage(tabId, msg, () => void chrome.runtime.lastError);
  } catch (e) { /* 忽略 */ }
}

/* ---------------- 右键菜单 ---------------- */

chrome.runtime.onInstalled.addListener(() => {
  const done = () => void chrome.runtime.lastError;
  chrome.contextMenus.create({ id: 'jy-selection', title: '翻译选中文字', contexts: ['selection'] }, done);
  chrome.contextMenus.create({ id: 'jy-page', title: '翻译整个页面', contexts: ['page'] }, done);
  chrome.contextMenus.create({ id: 'jy-restore', title: '恢复页面原文', contexts: ['page'] }, done);
  reinjectAllTabs(); // 安装/更新/重载后,把已打开标签页里的旧内容脚本换成新实例
});

chrome.runtime.onStartup.addListener(() => {
  reinjectAllTabs(); // 浏览器启动时同样补注入一次(失败静默忽略)
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab || typeof tab.id !== 'number') return;
  if (info.menuItemId === 'jy-selection') sendToTab(tab.id, { type: 'translateSelection' });
  else if (info.menuItemId === 'jy-page') sendToTab(tab.id, { type: 'togglePageTranslate' });
  else if (info.menuItemId === 'jy-restore') sendToTab(tab.id, { type: 'restorePage' });
});

/* ---------------- 快捷键 ---------------- */

chrome.commands.onCommand.addListener((cmd) => {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const tab = tabs && tabs[0];
    if (!tab || typeof tab.id !== 'number') return;
    if (cmd === 'translate-selection') sendToTab(tab.id, { type: 'translateSelection' });
    else if (cmd === 'toggle-page-translate') sendToTab(tab.id, { type: 'togglePageTranslate' });
  });
});
