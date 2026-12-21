/* 简译 · 内容脚本 (v1.1):划词翻译气泡 + 整页翻译(双语对照/仅译文)
 * 支持扩展重载后自愈:旧实例失效时自动重新初始化。
 */
(() => {
  /* 每次注入都重新接管:GEN 自增让旧实例全部进入 stale 失效状态。
   * 这样扩展重载/更新后,旧页面无需刷新即可由新注入的脚本接管。 */
  window.__JY_GEN__ = (window.__JY_GEN__ || 0) + 1;
  const GEN = window.__JY_GEN__;
  const stale = () => GEN !== window.__JY_GEN__;

  /* 清掉旧实例残留的 UI */
  document.querySelectorAll('#jy-layer-root').forEach((n) => n.remove());

  /* ---------------- 设置 ---------------- */
  const settings = { target: 'zh-Hans', showBubble: true, pageMode: 'replace', autoRestore: true, autoOffer: true, autoSites: [], neverSites: [] };
  try {
    chrome.storage.sync.get({ target: 'zh-Hans', showBubble: true, pageMode: 'replace', autoRestore: true, autoOffer: true, autoSites: [], neverSites: [] }, (s) => {
      if (!stale() || !s) return;
      Object.assign(settings, s);
      tryAutoRestore(); // 设置就绪后尝试从本地缓存恢复上次翻译
      setTimeout(maybeOfferOrAutoTranslate, 1600); // 谷歌式:询问/自动翻译判定
    });
    chrome.storage.onChanged.addListener((changes) => {
      if (stale()) return;
      for (const k of ['target', 'showBubble', 'pageMode', 'autoRestore', 'autoOffer', 'autoSites', 'neverSites']) {
        if (changes[k] && changes[k].newValue != null) settings[k] = changes[k].newValue;
      }
    });
  } catch (e) { /* 忽略 */ }

  const LANG_NAMES = {
    'zh-Hans': '简体中文', 'zh-TW': '繁体中文', 'en': '英语', 'ja': '日语', 'ko': '韩语',
    'fr': '法语', 'de': '德语', 'ru': '俄语', 'es': '西班牙语', 'pt': '葡萄牙语',
    'it': '意大利语', 'th': '泰语', 'vi': '越南语', 'ar': '阿拉伯语', 'id': '印尼语', 'ms': '马来语'
  };
  const ENG_NAMES = { youdao: '有道', deepl: 'DeepL', mymemory: 'MyMemory' };
  function langName(code) {
    if (!code) return '未知';
    if (LANG_NAMES[code]) return LANG_NAMES[code];
    const base = String(code).split('-')[0];
    return LANG_NAMES[base] || code.toUpperCase();
  }

  const clamp = (v, a, b) => Math.max(a, Math.min(v, b));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /* ---------------- 后台通信 ---------------- */
  let lastBgError = null; // 最近一次后台通信失败的原因(扩展更新/重载后旧页面会报 context invalidated)
  function sendBg(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          const err = chrome.runtime.lastError;
          if (err) {
            lastBgError = String(err.message || err);
            resolve(null);
          } else resolve(res);
        });
      } catch (e) {
        lastBgError = String((e && e.message) || e); // 同步抛出(如 Extension context invalidated)
        resolve(null);
      }
    });
  }

  /* 扩展被更新/重载后,旧页面里旧内容脚本的 chrome.runtime 已失效:页面不会自己刷新,
   * 划词请求发不出去 → 给出明确的刷新提示,而不是笼统的「无法连接翻译服务」。 */
  const CONTEXT_GONE_TEXT = '扩展已更新或重载，请刷新此页面后再试（或点一下工具栏的简译图标）';
  function runtimeAlive() {
    try { return !!(chrome && chrome.runtime && chrome.runtime.id); } catch (e) { return false; }
  }
  function isContextGone() {
    return !runtimeAlive() || /context invalidated/i.test(String(lastBgError || ''));
  }
  function bgFailText(res) {
    if (res && res.error) return '翻译失败:' + res.error;
    if (isContextGone()) return CONTEXT_GONE_TEXT;
    if (lastBgError) return '翻译失败:' + lastBgError;
    return '翻译失败:无法连接翻译服务';
  }

  /* ---------------- UI 根节点 ---------------- */
  let layer = null;
  function ensureLayer() {
    if (layer && layer.isConnected) return layer;
    layer = document.createElement('div');
    layer.id = 'jy-layer-root';
    (document.documentElement || document.body).appendChild(layer);
    return layer;
  }

  /* ---------------- 悬浮提示条 ---------------- */
  /* 按 key 维护多个提示条:offer / restore / progress / done / toast 各自独立,
   * 不会互相覆盖,旧条上绑定的按钮事件也不会随 DOM 丢弃。 */
  const bars = new Map();
  /* 多条同时存在时按插入顺序纵向错开,避免同位置重叠 */
  function restackBars() {
    let i = 0;
    for (const el of bars.values()) {
      if (!el.isConnected) continue;
      el.style.top = (14 + i * 46) + 'px';
      i += 1;
    }
  }
  function showBar(html, key = 'default') {
    ensureLayer();
    let el = bars.get(key);
    if (!el || !el.isConnected) {
      el = document.createElement('div');
      el.className = 'jy-bar';
      layer.appendChild(el);
      bars.set(key, el);
    }
    el.innerHTML = html;
    el.style.display = 'flex';
    restackBars();
    return el;
  }
  function hideBar(key = 'default') {
    const el = bars.get(key);
    if (el) { el.remove(); bars.delete(key); }
    restackBars();
  }
  function hideAllBars() {
    for (const key of Array.from(bars.keys())) hideBar(key);
  }
  function toastMsg(text) {
    const b = showBar('<span class="jy-bar-text"></span>', 'toast');
    b.querySelector('.jy-bar-text').textContent = text;
    setTimeout(() => { if (!stale() && bars.get('toast') === b) hideBar('toast'); }, 4000);
  }

  /* ---------------- 划词气泡 ---------------- */
  let bubbleEl = null, triggerEl = null, scTimer = null;
  let bubblePos = null; // 上次拖动后的气泡位置(仅本页面实例内记住,不持久化)
  let bubbleDrag = null; // 拖动中的起点与气泡初始位置

  function hideBubble() { if (bubbleEl) { bubbleEl.remove(); bubbleEl = null; } }
  function hideTrigger() { if (triggerEl) { triggerEl.remove(); triggerEl = null; } }

  function currentSelection() {
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    const text = sel.toString().trim();
    if (!text) return null;
    let rect = null;
    try { rect = sel.getRangeAt(0).getBoundingClientRect(); } catch (e) { }
    return { text, rect };
  }

  function showTrigger(rect) {
    if (!settings.showBubble) return;
    ensureLayer();
    if (!triggerEl || !triggerEl.isConnected) {
      triggerEl = document.createElement('div');
      triggerEl.className = 'jy-trigger';
      triggerEl.textContent = '译';
      triggerEl.title = '翻译选中内容(Alt+T)';
      triggerEl.addEventListener('mousedown', (e) => e.preventDefault());
      triggerEl.addEventListener('click', (e) => {
        e.stopPropagation();
        if (stale()) return;
        if (!runtimeAlive()) {
          // 扩展已重载:旧页面里的 chrome.runtime 已失效。仍显示「译」按钮,点击直接给出刷新提示
          const tr = triggerEl ? triggerEl.getBoundingClientRect() : null;
          hideTrigger();
          showBubble(tr || { left: window.innerWidth / 2 - 170, bottom: 120 });
          const body = bubbleEl.querySelector('.jy-bubble-body');
          body.textContent = CONTEXT_GONE_TEXT;
          body.classList.add('jy-err');
          return;
        }
        translateSelection();
      });
      layer.appendChild(triggerEl);
    }
    const x = clamp(rect.left + rect.width / 2 - 15, 8, window.innerWidth - 38);
    const y = clamp(rect.top - 36, 8, window.innerHeight - 38);
    triggerEl.style.left = x + 'px';
    triggerEl.style.top = y + 'px';
    triggerEl.style.display = 'flex';
  }

  function copyText(text, tip) {
    const done = () => toastMsg(tip || '已复制');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, () => fallbackCopy(text, done));
    } else fallbackCopy(text, done);
  }
  function fallbackCopy(text, done) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); done(); } catch (e) { }
    ta.remove();
  }

  function showBubble(rect) {
    ensureLayer();
    hideBubble();
    bubbleEl = document.createElement('div');
    bubbleEl.className = 'jy-bubble';
    bubbleEl.innerHTML =
      '<div class="jy-bubble-head"><span class="jy-bubble-lang">…</span>' +
      '<span class="jy-bubble-actions"><button class="jy-btn jy-copy">复制</button>' +
      '<button class="jy-btn jy-close">关闭</button></span></div>' +
      '<div class="jy-bubble-body">翻译中…</div>';
    layer.appendChild(bubbleEl);
    const w = Math.min(340, window.innerWidth - 16);
    let x = null, y = null;
    if (bubblePos) {
      // 上次拖动记住的位置:气泡整体仍在视口内就沿用,否则回到选区下方
      const bw = bubbleEl.offsetWidth || w;
      const bh = bubbleEl.offsetHeight || 0;
      if (bubblePos.left >= 8 && bubblePos.top >= 8 &&
          bubblePos.left + bw <= window.innerWidth - 8 &&
          bubblePos.top + bh <= window.innerHeight - 8) {
        x = bubblePos.left; y = bubblePos.top;
      }
    }
    if (x == null) {
      x = clamp(rect.left, 8, window.innerWidth - w - 8);
      y = clamp(rect.bottom + 10, 8, window.innerHeight - 150);
    }
    bubbleEl.style.left = x + 'px';
    bubbleEl.style.top = y + 'px';
    bubbleEl.querySelector('.jy-bubble-head').addEventListener('mousedown', startBubbleDrag);
    bubbleEl.querySelector('.jy-close').addEventListener('click', hideBubble);
    bubbleEl.querySelector('.jy-copy').addEventListener('click', () => {
      if (!stale() && bubbleEl) copyText(bubbleEl.querySelector('.jy-bubble-body').textContent);
    });
  }

  /* ---- 气泡拖动:只拖标题栏(按钮除外),位置夹在视口内,拖动结束后记住最终位置 ---- */
  function startBubbleDrag(e) {
    if (e.button !== 0) return; // 只响应鼠标左键
    if (e.target && e.target.closest && e.target.closest('button')) return; // 复制/关闭按钮不触发拖动
    if (!bubbleEl || stale()) return;
    e.preventDefault(); // 阻止拖动时选中文本
    const r = bubbleEl.getBoundingClientRect();
    bubbleDrag = { startX: e.clientX, startY: e.clientY, left: r.left, top: r.top };
    bubbleEl.style.userSelect = 'none'; // 拖动期间气泡内不选字,结束后移除
    document.addEventListener('mousemove', onBubbleDragMove, true);
    document.addEventListener('mouseup', endBubbleDrag, true);
  }
  function onBubbleDragMove(e) {
    if (!bubbleDrag || !bubbleEl) return;
    e.preventDefault();
    const bw = bubbleEl.offsetWidth, bh = bubbleEl.offsetHeight;
    const left = bubbleDrag.left + (e.clientX - bubbleDrag.startX);
    const top = bubbleDrag.top + (e.clientY - bubbleDrag.startY);
    bubbleEl.style.left = clamp(left, 8, Math.max(8, window.innerWidth - bw - 8)) + 'px';
    bubbleEl.style.top = clamp(top, 8, Math.max(8, window.innerHeight - bh - 8)) + 'px';
  }
  function endBubbleDrag() {
    document.removeEventListener('mousemove', onBubbleDragMove, true);
    document.removeEventListener('mouseup', endBubbleDrag, true);
    if (!bubbleDrag) return;
    bubbleDrag = null;
    if (!bubbleEl) return;
    bubbleEl.style.userSelect = '';
    const r = bubbleEl.getBoundingClientRect();
    bubblePos = {
      left: clamp(r.left, 8, Math.max(8, window.innerWidth - r.width - 8)),
      top: clamp(r.top, 8, Math.max(8, window.innerHeight - r.height - 8))
    };
  }

  function translateSelection() {
    const s = currentSelection();
    if (!s) return;
    hideTrigger();
    if (s.text.length > 5000) {
      const rect = s.rect || { left: window.innerWidth / 2 - 170, bottom: 120 };
      showBubble(rect);
      bubbleEl.querySelector('.jy-bubble-body').textContent = '选中文本过长(>5000 字),请分次翻译';
      bubbleEl.querySelector('.jy-bubble-body').classList.add('jy-err');
      return;
    }
    const rect = s.rect || { left: window.innerWidth / 2 - 170, bottom: 120 };
    showBubble(rect);
    const body = bubbleEl.querySelector('.jy-bubble-body');
    const head = bubbleEl.querySelector('.jy-bubble-lang');
    sendBg({ type: 'translateOne', text: s.text, to: settings.target }).then((res) => {
      if (stale() || !bubbleEl) return;
      if (!res || !res.ok) {
        body.textContent = bgFailText(res);
        body.classList.add('jy-err');
        return;
      }
      const r = res.result || {};
      const eng = r.engine ? ' · ' + (ENG_NAMES[r.engine] || r.engine) : '';
      head.textContent = (r.detected ? langName(r.detected) : '自动检测') + ' → ' + langName(settings.target) + eng;
      body.textContent = r.text || '(无翻译结果)';
    });
  }

  /* ---------------- 整页翻译 ---------------- */
  const SKIP_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEXTAREA', 'PRE', 'CODE', 'KBD', 'SAMP', 'VAR',
    'IFRAME', 'SVG', 'CANVAS', 'VIDEO', 'AUDIO', 'OBJECT', 'EMBED', 'TEMPLATE',
    'INPUT', 'SELECT', 'OPTION', 'DATALIST', 'MATH'
  ]);
  const pageState = { running: false, cancel: false, records: [], done: new Set(), cache: new Map(), skipped: 0 };
  let reqSeq = 0; // 整页翻译请求的自增序号,用于给后台的 translateTexts 生成 reqId(取消时按 id 中止)

  /* 文本是否已是目标语言(避免中文页→中文之类的无谓请求) */
  function looksLikeTargetLang(text, target) {
    const base = String(target).split('-')[0];
    if (base === 'zh') {
      const hasKana = /[\u3040-\u30ff]/.test(text);
      // 不分配数组地统计 CJK 统一表意文字个数:与 /[\u4e00-\u9fff]/g 逐 UTF-16 码元匹配完全等价
      let cjk = 0;
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        if (c >= 0x4e00 && c <= 0x9fff) cjk++;
      }
      return !hasKana && cjk > 0 && cjk / text.length > 0.2;
    }
    if (base === 'ja') return /[\u3040-\u30ff]/.test(text);
    if (base === 'ko') return /[\uac00-\ud7af]/.test(text);
    if (base === 'en') return !/[^\x00-\x7F]/.test(text) && /[A-Za-z]/.test(text);
    return false;
  }

  function isTranslatableText(t) {
    const s = t.trim();
    if (s.length < 2 || s.length > 1500) return false;
    if (!/\p{L}/u.test(s)) return false; // 纯数字/符号不译
    return true;
  }

  /* 异步分片收集:过滤语义与原同步版一致(SKIP_TAGS / isContentEditable / 简译自身 UI /
   * 空白 / isTranslatableText / done / 已是目标语言 / 可见性),差异只有两点:
   * 1) 每扫描约 300 个文本节点 await 一次让出主线程(页面不再冻结,取消按钮可响应);
   * 2) 可见性结果按父元素在本次调用内缓存(大量文本节点共享同一父元素,只调一次 checkVisibility)。
   * 返回 null 表示被取消或本实例已 stale(调用方走取消分支);返回 [] 才表示确实无可译文本。 */
  async function collectTextNodes() {
    const out = [];
    const root = document.body;
    if (!root) return out;
    const visibilityCache = new Map(); // 本次调用内有效,页面结构会变,不留成模块级
    let scanned = 0;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = walker.nextNode())) {
      scanned += 1;
      const p = n.parentElement;
      if (p && !SKIP_TAGS.has(p.tagName) && !p.isContentEditable) {
        let inOwnUi = false;
        try {
          // 一次祖先链遍历同时排除进度条所在根节点与双语插入的 .jy-bi
          if (p.closest('#jy-layer-root, .jy-bi')) inOwnUi = true;
        } catch (e) { }
        if (!inOwnUi) {
          const v = n.nodeValue;
          if (v && v.trim() && isTranslatableText(v) && !pageState.done.has(n) &&
              !looksLikeTargetLang(v.trim(), settings.target)) {
            let visible = true;
            try {
              if (p.checkVisibility) {
                if (visibilityCache.has(p)) {
                  visible = visibilityCache.get(p);
                } else {
                  try {
                    // 当前标准参数名(contentVisibilityAuto / opacityProperty / visibilityProperty);
                    // display:none 由 checkVisibility 默认行为过滤。
                    visible = p.checkVisibility({ contentVisibilityAuto: true, opacityProperty: true, visibilityProperty: true });
                  } catch (e) {
                    visible = p.checkVisibility(); // 旧版 Chrome 不认新参数名时回退到无参调用
                  }
                  visibilityCache.set(p, visible);
                }
              }
            } catch (e) { visible = true; } // 与原逻辑一致:checkVisibility 抛错时不过滤该节点
            if (visible) out.push(n);
          }
        }
      }
      if (scanned % 300 === 0) {
        await new Promise((r) => setTimeout(r, 0));
        if (pageState.cancel || stale()) return null;
      }
    }
    if (pageState.cancel || stale()) return null;
    return out;
  }

  function chunkNodes(nodes) {
    const chunks = [];
    let cur = [], size = 0;
    for (const n of nodes) {
      const len = n.nodeValue.trim().length; // 与后台一样按实际发送的(去首尾空白)文本计长
      // 与后台 DeepL 批量上限对齐:每块 ≤100 条且 ≤1500 字符(UTF-16)
      if (cur.length && (size + len > 1500 || cur.length >= 100)) {
        chunks.push(cur); cur = []; size = 0;
      }
      cur.push(n); size += len;
    }
    if (cur.length) chunks.push(cur);
    return chunks;
  }

  function sameLanguage(detected, target) {
    if (!detected) return false;
    if (detected === target) return true;
    const d = String(detected).split('-')[0];
    const t = String(target).split('-')[0];
    if (d !== t) return false;
    if (d === 'zh') return detected === 'zh';
    return true;
  }

  function applyTranslation(node, translated) {
    // 收集/应用是分片的,期间节点可能因页面重渲染脱离文档:跳过,不插入、不记 records、不加入 done
    if (!node.isConnected) return false;
    // 译文与原文相同(去首尾空白比较):不插入重复内容、不记 records、不加入 done
    if (String(translated).trim() === String(node.nodeValue).trim()) return false;
    const srcKey = node.nodeValue.trim();
    if (srcKey) pageState.cache.set(srcKey, translated); // 供"显示原文/译文"切换使用
    if (settings.pageMode === 'replace') {
      pageState.records.push({ node, original: node.nodeValue });
      node.nodeValue = translated;
    } else {
      const span = document.createElement('span');
      span.className = 'jy-bi';
      span.textContent = translated;
      if (node.parentNode) node.parentNode.insertBefore(span, node.nextSibling);
      pageState.records.push({ node, original: null, inserted: span });
    }
    pageState.done.add(node);
    return true;
  }

  /* ---------------- 取消信号(模块级,所有取消入口共用) ----------------
   * 进度条「取消」按钮、Alt+P 开关、右键「恢复页面原文」都走 requestCancel():
   * 立刻 resolve 在途的 Promise.race 让前端马上返回,并通知后台中止在途请求,
   * 不必等后台把当前这一块(限流/逐条重试时可能几十秒)算完。 */
  let cancelScope = null;
  function beginCancelScope() {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    cancelScope = { resolve: resolve, promise: promise, inFlight: new Set() };
    return cancelScope;
  }
  function requestCancel() {
    pageState.cancel = true;
    const scope = cancelScope;
    if (!scope) return;
    try { scope.resolve(); } catch (e) { } // 放行所有在途等待,前端立刻返回取消分支
    for (const reqId of Array.from(scope.inFlight)) sendBg({ type: 'cancelTranslate', reqId });
    scope.inFlight.clear();
  }

  async function translatePage() {
    if (pageState.running) return;
    hideBar('offer'); // 已经开始翻译(手动或自动),外语页提示条应消失
    const scope = beginCancelScope(); // 本次翻译的取消信号与在途 reqId 集合
    const target = settings.target;
    /* 先显示进度条并进入 running 状态,再做昂贵的文本收集:点下去立刻有反馈;
     * 收集期间用户可点「取消」,自动恢复/询问也会因 running 让路。
     * pageState.cancel 必须在收集前复位,否则会误读上一次取消留下的标记。 */
    pageState.running = true;
    pageState.cancel = false;
    pageState.skipped = 0;
    const bar = showBar('<span class="jy-bar-text">准备翻译…</span><button class="jy-btn jy-cancel">取消</button>', 'progress');
    bar.querySelector('.jy-cancel').addEventListener('click', () => {
      requestCancel();
      const btn = bar.querySelector('.jy-cancel');
      if (btn) { btn.disabled = true; btn.textContent = '取消中…'; }
      const txt = bar.querySelector('.jy-bar-text');
      if (txt) txt.textContent = '正在取消…';
    });

    /* 分片收集:collectTextNodes 每约 300 个文本节点让出一次主线程,期间可能被取消或 stale。
     * 返回 null 表示收集被取消/实例失效(区别于空数组「确实没有可译文本」)。 */
    const tCollectStart = performance.now();
    const nodes = await collectTextNodes();
    const tCollect = Math.round(performance.now() - tCollectStart);
    if (nodes === null) {
      pageState.running = false;
      hideBar('progress');
      if (stale()) return;
      toastMsg('已取消(已翻译部分保留)');
      return;
    }

    /* 页面级去重:1545 段里常有大量相同文本(卡片标签/表头等)。
     * textToNodes 按文本分组并保持首次出现顺序;uniqTexts 是去重后的唯一文本清单。
     * 同一文本的多个节点只发一次请求,拿到译文后逐个节点 applyTranslation。 */
    const tDedupStart = performance.now();
    const textToNodes = new Map();
    const uniqTexts = [];
    for (const n of nodes) {
      const text = n.nodeValue.trim();
      let arr = textToNodes.get(text);
      if (!arr) { arr = []; textToNodes.set(text, arr); uniqTexts.push(text); }
      arr.push(n);
    }
    const tDedup = Math.round(performance.now() - tDedupStart);
    console.log('[简译] 整页翻译:收集到 ' + nodes.length + ' 段,去重后 ' + uniqTexts.length + ' 段');
    if (!nodes.length) {
      pageState.running = false;
      hideBar('progress'); // 进度条已提前显示,这里必须先收掉
      if (stale()) return;
      if (pageState.cancel) { toastMsg('已取消(已翻译部分保留)'); return; }
      toastMsg(pageState.records.length ? '本页已翻译,没有新增内容' : '本页无需翻译(可能已是目标语言)');
      return;
    }
    const startLen = pageState.records.length;
    let done = 0, failed = 0;
    const updateProgress = (engName) => {
      bar.querySelector('.jy-bar-text').textContent =
        '翻译中 ' + done + '/' + nodes.length + ' · 引擎:' + engName + ' · ' +
        (settings.pageMode === 'bilingual' ? '双语对照' : '仅译文');
    };
    const prepTxt = bar.querySelector('.jy-bar-text');
    if (prepTxt) prepTxt.textContent = '已收集 ' + nodes.length + ' 段,去重后 ' + uniqTexts.length + ' 段…';

    /* 缓存已命中的文本不发请求,直接应用到该文本的所有节点(计入已处理段数)。
     * 同样分片让出:每应用约 300 个节点 await 一次,让页面保持响应、取消能生效。 */
    const tCacheStart = performance.now();
    let cacheOps = 0;
    for (const text of uniqTexts) {
      if (!pageState.cache.has(text)) continue;
      const t = pageState.cache.get(text);
      for (const node of textToNodes.get(text)) {
        done += 1;
        if (!applyTranslation(node, t)) pageState.skipped += 1; // 译文==原文或节点已脱离文档:跳过计数
        cacheOps += 1;
        if (cacheOps >= 300) {
          cacheOps = 0;
          await new Promise((r) => setTimeout(r, 0));
          if (pageState.cancel || stale()) break;
        }
      }
      if (pageState.cancel || stale()) break;
    }
    const tCache = Math.round(performance.now() - tCacheStart);
    if (pageState.cancel || stale()) {
      pageState.running = false;
      hideBar('progress');
      if (stale()) return;
      toastMsg('已取消(已翻译部分保留)');
      return;
    }
    if (done > 0) updateProgress('缓存');

    /* 剩余唯一文本才进入分块:用每条文本的首个节点做代表(节点值就是该文本),
     * 仍按 chunkNodes 的「≤100 条且 ≤1500 字符」切块。 */
    const tChunkStart = performance.now();
    const pendingNodes = [];
    for (const text of uniqTexts) {
      if (!pageState.cache.has(text)) pendingNodes.push(textToNodes.get(text)[0]);
    }
    const chunks = chunkNodes(pendingNodes);
    const tChunk = Math.round(performance.now() - tChunkStart);
    console.log('[简译] 准备阶段:收集 ' + tCollect + 'ms,去重 ' + tDedup + 'ms,缓存应用 ' + tCache + 'ms,分块 ' + tChunk + 'ms');

    /* 有界并发:最多 3 个 worker,各自同步执行 nextIndex++ 领取一块,块不重不漏。
     * 每块的结果按「唯一文本 → 该文本的全部节点」展开应用;done/failed/pageState.skipped
     * 都在 await 之后的同步 chunk.forEach 里累加,中间不跨 await,不会被其它 worker 插队丢失。
     * textToNodes 只在发送前同步构建、之后只读;pageState.cache 的写入都发生在同步的
     * applyTranslation 内,同样不跨 await。
     * 取消/stale 在每次领块前与 await 返回后都检查;后台返回致命失败(res.ok=false)时
     * 置 fatal 并显示错误条,其余 worker 不再领新块(不覆盖错误条)。 */
    const CHUNK_CONCURRENCY = 3;
    let nextIndex = 0;
    let fatal = false;
    const worker = async () => {
      while (nextIndex < chunks.length) {
        if (fatal || pageState.cancel || stale()) return;
        const chunk = chunks[nextIndex++];
        const texts = chunk.map((n) => n.nodeValue.trim());
        const reqId = 'jy' + Date.now() + '-' + (++reqSeq);
        scope.inFlight.add(reqId);
        /* 请求返回(无论多晚)后把它从在途集合里移除;取消后不再发新请求,只等后台收尾 */
        const reqPromise = sendBg({ type: 'translateTexts', texts, to: target, reqId })
          .then((r) => { scope.inFlight.delete(reqId); return r; });
        const res = await Promise.race([reqPromise, scope.promise]);
        if (pageState.cancel || stale() || fatal) return;
        if (!res || !res.ok) {
          fatal = true;
          pageState.running = false;
          const b2 = showBar('<span class="jy-bar-text"></span><button class="jy-btn jy-close-bar">关闭</button>', 'progress');
          b2.querySelector('.jy-bar-text').textContent =
            '翻译失败:' + ((res && res.error) || '无法连接翻译服务(请稍后重试)');
          b2.querySelector('.jy-close-bar').addEventListener('click', () => hideBar('progress'));
          return;
        }
        const engName = res.engine ? (ENG_NAMES[res.engine] || res.engine) : '自动';
        chunk.forEach((node, i) => {
          const text = texts[i];
          const targets = textToNodes.get(text) || [];
          done += targets.length;
          const r = res.results && res.results[i];
          if (!r || !r.text) { failed += targets.length; return; } // 该文本的所有节点保持未译,可再次点击补翻
          if (sameLanguage(r.detected, target)) { pageState.skipped += targets.length; return; }
          let t = pageState.cache.get(text);
          if (t == null) t = r.text; // 真正应用时由 applyTranslation 写入 cache;译文==原文不写
          for (const n of targets) {
            if (!applyTranslation(n, t)) pageState.skipped += 1; // 译文==原文:跳过计数
          }
        });
        updateProgress(engName);
      }
    };
    await Promise.all(Array.from({ length: Math.min(CHUNK_CONCURRENCY, chunks.length) }, worker));
    if (fatal) return;

    pageState.running = false;
    if (stale()) return;
    if (pageState.cancel) { hideBar('progress'); toastMsg('已取消(已翻译部分保留)'); return; } // 取消不写缓存,避免半截译文被恢复
    hideBar('progress');
    if (pageState.records.length === startLen) {
      toastMsg(failed > 0
        ? '翻译失败:' + failed + ' 条文本未成功(引擎限流,请稍后重试)'
        : '没有需要翻译的内容(页面可能已是目标语言)');
      return;
    }
    savePageCache(); // 缓存本次翻译结果,下次打开同一页面可秒恢复
    const toggleHtml = pageState.records.length ? '<button class="jy-btn jy-toggle">显示原文</button>' : '';
    const b3 = showBar('<span class="jy-bar-text">整页翻译完成' + (failed > 0 ? '(失败 ' + failed + ' 条)' : '') +
      (pageState.skipped > 0 ? ',跳过 ' + pageState.skipped + ' 条' : '') + '</span>' + toggleHtml +
      '<button class="jy-btn jy-close-bar">关闭</button>', 'done');
    const toggleBtn = b3.querySelector('.jy-toggle');
    if (toggleBtn) toggleBtn.addEventListener('click', (e) => { if (!stale()) toggleOriginal(e.target); });
    b3.querySelector('.jy-close-bar').addEventListener('click', () => hideBar('done'));
  }

  function restorePage() {
    requestCancel(); // 翻译进行中恢复原文也要立刻取消,不能等后台跑完当前块
    for (let i = pageState.records.length - 1; i >= 0; i--) {
      const rec = pageState.records[i];
      try {
        if (rec.inserted) { if (rec.inserted.parentNode) rec.inserted.remove(); }
        else if (rec.node) rec.node.nodeValue = rec.original;
      } catch (e) { /* 节点可能已被页面移除 */ }
    }
    pageState.records = [];
    pageState.done = new Set();
    pageState.cache.clear();
    pageState.skipped = 0;
    pageState.originalShown = false;
    clearPageCache(); // 手动恢复原文后,不再自动恢复该页
    hideAllBars();
  }

  /* ---------------- 本地缓存:同一页面秒恢复上次翻译 ---------------- */
  function pageKey() {
    try {
      let key = location.origin + location.pathname + location.search;
      // hash 路由(如 #/page/2、#/list?tab=1)要区分不同视图;纯页内锚点(#section)忽略,避免缓存 miss
      const hash = location.hash;
      if (hash.length > 1 && (hash.includes('/') || hash.includes('?'))) key += hash;
      return key;
    }
    catch (e) { return String(location.href || ''); }
  }

  function buildPairs() {
    const pairs = {};
    for (const rec of pageState.records) {
      try {
        const src = String(rec.original != null ? rec.original : rec.node.nodeValue || '').trim();
        const dst = String(rec.original != null ? rec.node.nodeValue : (rec.inserted ? rec.inserted.textContent : '')).trim();
        if (src && dst && src !== dst) pairs[src] = dst;
      } catch (e) { }
    }
    return pairs;
  }

  function savePageCache() {
    if (!settings.autoRestore) return;
    try {
      const pairs = buildPairs();
      const n = Object.keys(pairs).length;
      if (n === 0) return;
      // 缓存由后台统一写入(日志出现在 Service Worker 控制台,页面跳转也不丢)
      chrome.runtime.sendMessage({ type: 'savePageCache', url: pageKey(), target: settings.target, mode: settings.pageMode, pairs: pairs }, () => void chrome.runtime.lastError);
    } catch (e) { }
  }

  function clearPageCache() {
    try {
      chrome.runtime.sendMessage({ type: 'clearPageCache', url: pageKey() }, () => void chrome.runtime.lastError);
    } catch (e) { }
  }

  async function tryAutoRestore() {
    if (!settings.autoRestore || pageState.records.length) return;
    const res = await sendBg({ type: 'getPageCache', url: pageKey(), target: settings.target });
    if (stale()) return;
    if (!res || !res.ok || !res.pairs) {
      console.log('[简译] 自动恢复:后台无匹配缓存(未缓存过/URL不同/目标语言不同)');
      return;
    }
    const pairs = res.pairs;
    const pairsN = Object.keys(pairs).length;
    let total = 0;
    // 多次尝试:动态渲染的页面正文出现较晚,越晚的尝试越可能匹配到
    for (const delay of [500, 1500, 3500, 7000]) {
      await sleep(delay);
      if (stale() || pageState.running) return; // 手动翻译已开始,交给它处理
      const applied = await applyFromCache(pairs);
      if (applied > 0) {
        total += applied;
        console.log('[简译] 自动恢复:本次应用', applied, '段,累计', total, '段(缓存共', pairsN, '段)');
        hideBar('offer'); // 已有译文恢复,外语页询问条不再需要
        const b = showBar('<span class="jy-bar-text">已恢复上次翻译(' + total + ' 段)</span>' +
          '<button class="jy-btn jy-toggle">显示原文</button><button class="jy-btn jy-close-bar">关闭</button>', 'restore');
        b.querySelector('.jy-toggle').addEventListener('click', (e) => { if (!stale()) toggleOriginal(e.target); });
        b.querySelector('.jy-close-bar').addEventListener('click', () => hideBar('restore'));
      }
    }
    if (!total) console.log('[简译] 自动恢复:缓存', pairsN, '段与页面内容无匹配(页面可能动态变化)');
  }

  async function applyFromCache(pairs) {
    const nodes = await collectTextNodes();
    if (nodes === null) return 0; // 收集中被取消或实例已 stale
    let applied = 0;
    let work = 0;
    for (const node of nodes) {
      if (pageState.cancel || pageState.running || stale()) break; // 让出期间用户开始了手动翻译/恢复原文:停手
      const src = node.nodeValue.trim();
      const t = pairs[src];
      if (t && t !== src && applyTranslation(node, t)) applied++;
      work += 1;
      if (work >= 300) {
        work = 0;
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    return applied;
  }

  /* ---------------- 谷歌式交互:外语页提示条 / 站点记忆 / 显示原文 ---------------- */
  function guessLangLocal(text) {
    if (/[\u3040-\u30ff]/.test(text)) return 'ja';
    if (/[\uac00-\ud7af]/.test(text)) return 'ko';
    if (/[\u0400-\u04ff]/.test(text)) return 'ru';
    if (/[\u4e00-\u9fff]/.test(text)) return 'zh-Hans';
    if (!/[^\x00-\x7F]/.test(text) && /[A-Za-z]/.test(text)) return 'en';
    return null;
  }

  function pageLooksForeign() {
    try {
      const sample = ((document.body && document.body.innerText) || '').slice(0, 3000).trim();
      if (sample.length < 150) return false;
      return !looksLikeTargetLang(sample, settings.target);
    } catch (e) { return false; }
  }

  function rememberSite(listName) {
    const host = location.hostname;
    if (!host) return;
    settings[listName] = Array.isArray(settings[listName]) ? settings[listName] : [];
    if (!settings[listName].includes(host)) {
      settings[listName].push(host);
      try { chrome.storage.sync.set({ [listName]: settings[listName] }, () => void chrome.runtime.lastError); } catch (e) { }
    }
  }

  function showOfferBar() {
    const sample = ((document.body && document.body.innerText) || '').slice(0, 500);
    const srcGuess = guessLangLocal(sample);
    const srcName = srcGuess ? langName(srcGuess) : '外语';
    const b = showBar('<span class="jy-bar-text">检测到' + srcName + '页面,翻译成' + langName(settings.target) + '吗?</span>' +
      '<button class="jy-btn jy-yes">翻译此页</button>' +
      '<button class="jy-btn jy-always">此站总是翻译</button>' +
      '<button class="jy-btn jy-never">此站不再询问</button>' +
      '<button class="jy-btn jy-dismiss">×</button>', 'offer');
    b.querySelector('.jy-yes').addEventListener('click', () => { hideBar('offer'); if (!stale()) translatePage(); });
    b.querySelector('.jy-always').addEventListener('click', () => { rememberSite('autoSites'); hideBar('offer'); if (!stale()) translatePage(); });
    b.querySelector('.jy-never').addEventListener('click', () => { rememberSite('neverSites'); hideBar('offer'); });
    b.querySelector('.jy-dismiss').addEventListener('click', () => hideBar('offer'));
  }

  function maybeOfferOrAutoTranslate() {
    if (stale() || pageState.running || pageState.records.length) return;
    const host = location.hostname;
    if (settings.neverSites && settings.neverSites.includes(host)) return;
    if (settings.autoSites && settings.autoSites.includes(host)) { translatePage(); return; }
    if (settings.autoOffer && pageLooksForeign()) showOfferBar();
  }

  function toggleOriginal(btn) {
    pageState.originalShown = !pageState.originalShown;
    if (pageState.originalShown) {
      for (const rec of pageState.records) {
        try {
          if (rec.inserted) rec.inserted.style.display = 'none';
          else if (rec.node) rec.node.nodeValue = rec.original;
        } catch (e) { }
      }
      if (btn) btn.textContent = '显示译文';
    } else {
      for (const rec of pageState.records) {
        try {
          if (rec.inserted) rec.inserted.style.display = '';
          else if (rec.node) {
            const t = pageState.cache.get(String(rec.original || '').trim());
            if (t != null) rec.node.nodeValue = t;
          }
        } catch (e) { }
      }
      if (btn) btn.textContent = '显示原文';
    }
  }

  function togglePageTranslate() {
    if (pageState.running) { requestCancel(); return; }
    if (pageState.records.length) restorePage();
    else translatePage();
  }

  /* ---------------- 事件 ---------------- */
  document.addEventListener('mouseup', (e) => {
    if (stale()) return;
    if (layer && layer.contains(e.target)) return;
    setTimeout(() => {
      if (stale()) return;
      const s = currentSelection();
      if (s && s.text.length <= 5000 && s.rect) showTrigger(s.rect);
      else hideTrigger();
    }, 10);
  });

  document.addEventListener('selectionchange', () => {
    if (stale()) return;
    clearTimeout(scTimer);
    scTimer = setTimeout(() => {
      if (!stale() && !currentSelection()) hideTrigger();
    }, 60);
  });

  document.addEventListener('mousedown', (e) => {
    if (stale()) return;
    if (layer && layer.contains(e.target)) return;
    hideBubble();
  }, true);

  document.addEventListener('keydown', (e) => {
    if (stale()) return;
    if (e.key === 'Escape') { hideBubble(); hideTrigger(); }
  });

  document.addEventListener('scroll', () => { if (!stale()) hideTrigger(); }, true);
  window.addEventListener('resize', () => { if (!stale()) hideTrigger(); });

  /* 前进/后退缓存(bfcache)恢复:若站点重新渲染清掉了译文,从缓存补上 */
  window.addEventListener('pageshow', (e) => {
    if (stale() || !e.persisted || !settings.autoRestore || !pageState.records.length) return;
    setTimeout(async () => {
      if (stale()) return;
      const res = await sendBg({ type: 'getPageCache', url: pageKey(), target: settings.target });
      if (res && res.ok && res.pairs) {
        const applied = await applyFromCache(res.pairs);
        if (applied > 0) console.log('[简译] bfcache 恢复:补上', applied, '段被站点重渲染清除的译文');
      }
    }, 300);
  });

  /* 接收来自右键菜单 / 快捷键 / 弹窗的指令 */
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (stale()) return undefined; // 旧实例不响应,让新实例接管
    const run = (fn) => { try { fn(); } catch (e) { toastMsg('简译出错:' + (e && e.message ? e.message : e)); } };
    try {
      if (msg.type === 'ping') { sendResponse({ ok: true }); }
      else if (msg.type === 'translateSelection') { run(translateSelection); sendResponse({ ok: true }); }
      else if (msg.type === 'translatePage') { run(translatePage); sendResponse({ ok: true }); }
      else if (msg.type === 'togglePageTranslate') { run(togglePageTranslate); sendResponse({ ok: true }); }
      else if (msg.type === 'restorePage') { run(restorePage); sendResponse({ ok: true }); }
    } catch (e) { sendResponse({ ok: false }); }
    return undefined;
  });
})();
