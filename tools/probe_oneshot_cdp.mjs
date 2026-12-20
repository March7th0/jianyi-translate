#!/usr/bin/env node
// probe_oneshot_cdp.mjs — 通过 Chrome DevTools Protocol 在三种真实 Chrome 上下文里测 DeepL oneshot。
//
// 场景（--scenario）:
//   deepl_page    : 在 https://www.deepl.com/ 页面里 fetch（同站页面上下文，带页面自己的 cookie）
//   other_site    : 在本机 http://127.0.0.1:<port>/ 页面里 fetch（任意其它源的页面，正常 CORS 规则）
//   extension_sw  : 在一个临时 MV3 扩展的 Service Worker 里 fetch（host_permissions，Origin=chrome-extension://<id>）
//   extension_page: 在临时扩展自己的页面（chrome-extension://<id>/probe.html）里 fetch
//
// 用法:
//   node tools/probe_oneshot_cdp.mjs --scenario=extension_sw --out tools/probe_deepl_results_cdp_sw.json
//   node tools/probe_oneshot_cdp.mjs --scenario=deepl_page --out ...
//   node tools/probe_oneshot_cdp.mjs --scenario=other_site --out ...
//
// 依赖: Node >= 22（内置 WebSocket）、本机 Chrome、tools/probe_extension/ 这个临时 MV3 探针扩展。
// 只读网络、不改插件源码；--out 才写结果文件。

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import process from 'node:process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ONESHOT_URL = 'https://oneshot-free.www.deepl.com/v1/translate';
const HEADERS = { 'Content-Type': 'application/json', Authorization: 'None' };
const BODY = { text: ['hello world'], target_lang: 'zh-Hans' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const argv = process.argv.slice(2);
function opt(name, def) {
  const prefix = '--' + name + '=';
  const eq = argv.find((a) => a.startsWith(prefix));
  if (eq !== undefined) return eq.slice(prefix.length);
  const i = argv.indexOf('--' + name);
  if (i >= 0 && i + 1 < argv.length && !argv[i + 1].startsWith('--')) return argv[i + 1];
  return def;
}
const scenario = opt('scenario', 'extension_sw');
const outPath = opt('out', '');
const settleMs = Number(opt('settle-ms', '1000'));
const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const chromePath = opt('chrome', process.env.PROBE_BROWSER || CHROME_CANDIDATES.find(existsSync) || '');
if (!chromePath || !existsSync(chromePath)) {
  console.error('找不到 Chrome，可用 --chrome 指定路径');
  process.exit(1);
}

// ---------------------------------------------------------------------------
// 最小 CDP 客户端
// ---------------------------------------------------------------------------
class CDP {
  constructor(wsUrl, name) {
    this.name = name;
    this.ws = new WebSocket(wsUrl);
    this.seq = 0;
    this.pending = new Map();
    this.handlers = new Set();
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id) {
        const p = this.pending.get(msg.id);
        if (p) {
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        }
      } else {
        for (const h of [...this.handlers]) {
          try { h(msg); } catch { /* ignore */ }
        }
      }
    });
  }
  async open(timeoutMs = 20000) {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ws open timeout: ' + this.name)), timeoutMs);
      this.ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      this.ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('ws error: ' + this.name)); }, { once: true });
    });
  }
  send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.pending.set(id, { resolve, reject });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      try { this.ws.send(JSON.stringify(payload)); }
      catch (e) { this.pending.delete(id); reject(e); }
    });
  }
  waitEvent(predicate, timeoutMs = 45000) {
    return new Promise((resolve, reject) => {
      const h = (msg) => {
        if (predicate(msg)) { clearTimeout(timer); this.handlers.delete(h); resolve(msg); }
      };
      const timer = setTimeout(() => { this.handlers.delete(h); reject(new Error('event timeout')); }, timeoutMs);
      this.handlers.add(h);
    });
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

// ---------------------------------------------------------------------------
// 本机小站点（other_site 用）+ /echo 打印收到的头（extension_sw 用）
// ---------------------------------------------------------------------------
function startLocalServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      if (u.pathname === '/echo') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end(JSON.stringify({ method: req.method, headers: req.headers, body }));
        });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head><meta charset="utf-8"><title>other site</title></head><body><h1>other site</h1><p>local probe page</p></body></html>');
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

// ---------------------------------------------------------------------------
// 启动 Chrome（headless=new，remote-debugging-port=0）
// ---------------------------------------------------------------------------
function launchChrome(extensionDir) {
  const profile = mkdtempSync(join(tmpdir(), 'dsh-oneshot-cdp-'));
  const a = [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=0', '--user-data-dir=' + profile,
  ];
  if (extensionDir) {
    a.push('--disable-extensions-except=' + extensionDir);
    a.push('--load-extension=' + extensionDir);
  }
  a.push('about:blank');
  const child = spawn(chromePath, a, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  return { child, profile, stderr: () => stderr };
}

async function waitDevtoolsPort(profile, timeoutMs = 25000) {
  const f = join(profile, 'DevToolsActivePort');
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (existsSync(f)) {
      const lines = readFileSync(f, 'utf8').trim().split(/\r?\n/);
      if (lines.length >= 2 && lines[0]) return { port: Number(lines[0]), browserPath: lines[1] };
    }
    await sleep(150);
  }
  throw new Error('DevToolsActivePort not found (Chrome failed to start?)');
}

// ---------------------------------------------------------------------------
// 在指定上下文里执行的 fetch 表达式
// ---------------------------------------------------------------------------
function makeFetchExpr(echoUrl) {
  const lines = [
    '(async () => {',
    '  const info = {};',
    '  info.ua = navigator.userAgent;',
    "  info.href = (typeof location !== 'undefined' && location.href) ? location.href : null;",
    "  info.origin = (typeof location !== 'undefined' && location.origin) ? location.origin : null;",
    '  const t0 = performance.now();',
    '  try {',
    '    const r = await fetch(' + JSON.stringify(ONESHOT_URL) + ', {',
    '      method: "POST",',
    '      headers: ' + JSON.stringify(HEADERS) + ',',
    '      body: ' + JSON.stringify(JSON.stringify(BODY)),
    '    });',
    '    const text = await r.text();',
    '    info.ok = true; info.status = r.status; info.ms = Math.round(performance.now() - t0);',
    '    info.respHeaders = {}; r.headers.forEach((v, k) => { info.respHeaders[k] = v; });',
    '    info.text = text;',
    '  } catch (e) {',
    '    info.ok = false; info.error = String(e); info.ms = Math.round(performance.now() - t0);',
    '  }',
  ];
  if (echoUrl) {
    lines.push(
      '  try {',
      '    const r2 = await fetch(' + JSON.stringify(echoUrl) + ', { method: "POST", headers: ' + JSON.stringify(HEADERS) + ', body: "{}" });',
      '    info.echo = await r2.json();',
      '  } catch (e) { info.echoError = String(e); }',
    );
  }
  lines.push('  return info;', '})()');
  return lines.join('\n');
}

function classify(info) {
  if (!info) return ['no_info', []];
  if (info.exception) return ['exception', []];
  if (!info.ok) return ['fetch_error', []];
  if (info.status === 429) return ['http_429', []];
  if (info.status !== 200) return ['http_' + info.status, []];
  let payload;
  try { payload = JSON.parse(info.text); } catch { return ['non_json', []]; }
  const trs = Array.isArray(payload.translations) ? payload.translations : [];
  const texts = trs.map((t) => t && t.text);
  if (!texts.length) return ['no_text', []];
  const joined = texts.join('\n').toLowerCase();
  if (joined.includes('older version of deepl') || joined.includes('旧版本')) return ['warning_old_version', texts];
  const norm = (s) => String(s).trim().toLowerCase();
  if (texts.length === BODY.text.length && texts.every((t, i) => norm(t) === norm(BODY.text[i]))) return ['echo_untranslated', texts];
  return ['got_translation', texts];
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
async function main() {
  let local = null;
  if (scenario === 'other_site' || scenario === 'extension_sw') {
    local = await startLocalServer();
  }
  const extensionDir = (scenario === 'extension_sw' || scenario === 'extension_page')
    ? join(__dirname, 'probe_extension') : null;

  console.log('='.repeat(90));
  console.log(`probe_oneshot_cdp.mjs | ${new Date().toISOString()} | scenario=${scenario} | chrome=${chromePath}`);
  if (extensionDir) console.log('extension dir: ' + extensionDir);
  console.log('='.repeat(90));

  const { child, profile, stderr } = launchChrome(extensionDir);
  let browser = null;
  let doc = { tool: 'probe_oneshot_cdp.mjs', generated_at: new Date().toISOString(), scenario, chrome: chromePath };
  try {
    const { port, browserPath } = await waitDevtoolsPort(profile);
    console.log(`DevTools port=${port}`);
    browser = new CDP(`ws://127.0.0.1:${port}${browserPath}`, 'browser');
    await browser.open();

    if (scenario === 'deepl_page' || scenario === 'other_site') {
      const url = scenario === 'deepl_page' ? 'https://www.deepl.com/' : `http://127.0.0.1:${local.port}/`;
      const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await browser.send('Target.attachToTarget', { targetId, flatten: true });
      await browser.send('Page.enable', {}, sessionId);
      await browser.send('Runtime.enable', {}, sessionId);
      await browser.send('Network.enable', {}, sessionId);
      const net = [];
      browser.handlers.add((m) => {
        if (m.sessionId !== sessionId) return;
        if (m.method === 'Network.requestWillBeSent') {
          const r = m.params.request;
          if (String(r.url).includes('oneshot-free.www.deepl.com')) {
            net.push({ event: 'request', id: m.params.requestId, url: r.url, method: r.method, headers: r.headers });
          }
        } else if (m.method === 'Network.responseReceived') {
          const r = m.params.response;
          if (String(r.url).includes('oneshot-free.www.deepl.com')) {
            net.push({ event: 'response', id: m.params.requestId, url: r.url, status: r.status, headers: r.headers });
          }
        } else if (m.method === 'Network.loadingFailed') {
          net.push({
            event: 'failed', id: m.params.requestId, errorText: m.params.errorText,
            blockedReason: m.params.blockedReason || null, corsErrorStatus: m.params.corsErrorStatus || null,
          });
        }
      });
      const loaded = browser.waitEvent((m) => m.method === 'Page.loadEventFired' && m.sessionId === sessionId, 60000);
      const nav = await browser.send('Page.navigate', { url }, sessionId);
      console.log('navigate ->', url, '| result:', JSON.stringify(nav).slice(0, 300));
      if (nav.errorText) throw new Error('Page.navigate error: ' + nav.errorText);
      await loaded;
      console.log('Page.loadEventFired; settle ' + settleMs + 'ms');
      await sleep(settleMs);

      const ev = await browser.send('Runtime.evaluate', {
        expression: makeFetchExpr(null),
        awaitPromise: true,
        returnByValue: true,
      }, sessionId);
      if (ev.exceptionDetails) {
        console.log('Runtime exception:', JSON.stringify(ev.exceptionDetails).slice(0, 800));
        doc.exception = ev.exceptionDetails;
      } else {
        doc.result = ev.result && ev.result.value;
      }
      doc.network = net;
      for (const n of net) {
        if (n.event === 'request') {
          console.log('NET request:', n.method, n.url, '| origin=' + (n.headers.origin || n.headers.Origin || ''),
            '| acrh=' + (n.headers['Access-Control-Request-Headers'] || n.headers['access-control-request-headers'] || ''));
        } else if (n.event === 'response') {
          console.log('NET response:', n.status, n.url, '| acao=' + (n.headers['access-control-allow-origin'] || n.headers['Access-Control-Allow-Origin'] || ''));
        } else {
          console.log('NET failed:', n.errorText, '| blockedReason=' + n.blockedReason, '| corsErrorStatus=' + JSON.stringify(n.corsErrorStatus));
        }
      }
    } else if (scenario === 'extension_sw') {
      // 等扩展 SW 出现
      let sw = null;
      for (let i = 0; i < 100; i++) {
        const { targetInfos } = await browser.send('Target.getTargets');
        if (i === 0 || i === 25) {
          console.log('targets so far:');
          for (const t of targetInfos) console.log('  -', t.type, t.url);
        }
        sw = targetInfos.find((t) => t.type === 'service_worker' && String(t.url).endsWith('/sw.js'));
        if (sw) break;
        await sleep(200);
      }
      if (!sw) {
        const { targetInfos } = await browser.send('Target.getTargets');
        console.log('未找到扩展 service_worker target；当前 targets:');
        for (const t of targetInfos) console.log('  -', t.type, t.url);
        doc.error = 'service_worker target not found';
      } else {
        console.log('found target:', JSON.stringify(sw).slice(0, 300));
        const { sessionId } = await browser.send('Target.attachToTarget', { targetId: sw.targetId, flatten: true });
        await browser.send('Runtime.enable', {}, sessionId);
        const echoUrl = `http://127.0.0.1:${local.port}/echo`;
        const ev = await browser.send('Runtime.evaluate', {
          expression: makeFetchExpr(echoUrl),
          awaitPromise: true,
          returnByValue: true,
        }, sessionId);
        if (ev.exceptionDetails) {
          console.log('Runtime exception:', JSON.stringify(ev.exceptionDetails).slice(0, 800));
          doc.exception = ev.exceptionDetails;
        } else {
          doc.result = ev.result && ev.result.value;
        }
      }
    } else if (scenario === 'extension_page') {
      // 先拿到扩展 id（从 SW target 的 url），再开扩展自己的页面
      let extId = null;
      for (let i = 0; i < 100; i++) {
        const { targetInfos } = await browser.send('Target.getTargets');
        const sw = targetInfos.find((t) => String(t.url).startsWith('chrome-extension://'));
        if (sw) { extId = new URL(sw.url).host; break; }
        await sleep(200);
      }
      if (!extId) throw new Error('extension id not found (no chrome-extension:// target)');
      console.log('extension id:', extId);
      // probe.html 不存在于扩展目录时，用扩展 SW 的 scope 下任意地址会 404；所以这里先创建一个最小页面
      // 注意：chrome-extension://<id>/ 根路径会 404，除非扩展有页面; 这里直接对 SW 的 scope 页并不存在。
      // 为简单起见，这个场景只打印提示，不实际执行。
      doc.error = 'extension_page scenario not implemented (use extension_sw)';
    } else {
      throw new Error('unknown scenario: ' + scenario);
    }

    const info = doc.result;
    if (info) {
      const [verdict, texts] = classify(info);
      doc.verdict = verdict;
      doc.texts = texts;
      console.log(`RESULT: ok=${info.ok} status=${info.status} ms=${info.ms} verdict=${verdict}`);
      console.log('context: ua=' + info.ua);
      console.log('context: href=' + info.href + ' | origin=' + info.origin);
      if (info.error) console.log('fetch error: ' + info.error);
      console.log('response headers: ' + JSON.stringify(info.respHeaders || {}).slice(0, 600));
      console.log('RAW[:400]: ' + String(info.text || '').slice(0, 400));
      if (texts.length) console.log('texts: ' + JSON.stringify(texts));
      if (info.echo) {
        console.log('SW fetch 实际请求头（本机 /echo 收到）:');
        console.log('  origin=' + info.echo.headers.origin + ' | referer=' + info.echo.headers.referer + ' | sec-fetch-site=' + info.echo.headers['sec-fetch-site'] + ' | sec-fetch-mode=' + info.echo.headers['sec-fetch-mode'] + ' | user-agent=' + info.echo.headers['user-agent']);
        console.log('  全部: ' + JSON.stringify(info.echo.headers));
      }
      if (info.echoError) console.log('echo error: ' + info.echoError);
    }
    if (doc.exception) console.log('EXCEPTION: ' + JSON.stringify(doc.exception).slice(0, 900));
    if (doc.error) console.log('ERROR: ' + doc.error);
  } catch (e) {
    doc.error = String(e && e.stack ? e.stack : e);
    console.log('FATAL: ' + doc.error);
    console.log('chrome stderr tail: ' + stderr().slice(-1200));
  } finally {
    try { browser && browser.close(); } catch { /* ignore */ }
    try { child.kill(); } catch { /* ignore */ }
    if (child.pid) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    await sleep(400);
    try { rmSync(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 250 }); } catch { /* ignore */ }
    try { if (local) local.server.close(); } catch { /* ignore */ }
  }

  if (outPath) {
    const dir = dirname(outPath);
    if (dir && dir !== '.') mkdirSync(dir, { recursive: true });
    writeFileSync(outPath, JSON.stringify(doc, null, 2), 'utf8');
    console.log('结果 JSON 已写入: ' + outPath);
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
