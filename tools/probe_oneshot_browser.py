#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""用本机真实 Chrome（--headless=new）的 fetch 复核 DeepL oneshot 请求。

背景:
  * 2026-12-21 用 Python urllib 按社区最小配方请求 oneshot-free，返回 HTTP 429
    {"code": 429, "message": "Too many requests. Please slow down and try again later."}；
    25 秒后重试仍 429。
  * 但插件真正运行在 Chrome Service Worker 里：TLS/HTTP2 指纹、默认请求头都与 Python 不同。
  * DLX 的维护记录也把 oneshot 的 429 归因于 TLS 指纹 / 客户端 profile 不一致
    （OwO-Network/DLX #236、#248、PR #250）。
本脚本不改插件代码，只用真实 Chrome 的无头页面 fetch 同一个请求，把 HTTP 状态码和
响应原文写进 DOM，再解析回来。用来判断「429 是不是 Python urllib 指纹导致」。

用法：
    python tools/probe_oneshot_browser.py --variant minimal
    python tools/probe_oneshot_browser.py --variant minimal --out tools/probe_deepl_results_browser.json
    python tools/probe_oneshot_browser.py --list

说明：
  * 无头 Chrome 默认 UA 带 "HeadlessChrome"；脚本默认用 --user-agent 换成普通 Chrome UA。
  * 页面来自 file://（opaque origin），Chrome 加 --disable-web-security 以绕过 CORS
    （只是探针页面；DeepL 服务端收到的仍是真实 Chrome 的 TLS + HTTP/2 + fetch 头）。
"""

from __future__ import annotations

import argparse
import html
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import datetime
from pathlib import Path

ONESHOT_URL = "https://oneshot-free.www.deepl.com/v1/translate"
PLAIN_CHROME_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36"
)
CHROME_CANDIDATES = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
]


def now_iso():
    return datetime.now().astimezone().isoformat(timespec="seconds")


def find_browser(explicit=""):
    if explicit:
        return explicit
    env = os.environ.get("PROBE_BROWSER", "")
    if env and Path(env).exists():
        return env
    for p in CHROME_CANDIDATES:
        if Path(p).exists():
            return p
    raise SystemExit("找不到 Chrome/Edge，可用 --browser 指定 chrome.exe 路径")


def _two_letter_tokens(n):
    letters = "abcdefghijklmnopqrstuvwxyz"
    return [letters[(i // 26) % 26] + letters[i % 26] for i in range(n)]


def make_variant(name):
    headers = {"Content-Type": "application/json", "Authorization": "None"}
    if name.startswith("lang_"):
        code = name[len("lang_"):]
        src_text = "你好，世界" if code == "en" else "Good morning, how are you today?"
        body = {"text": [src_text], "target_lang": code}
        desc = f"语言码测试：target_lang={code!r}（源文 {src_text!r} → 期望是目标语言、不是原文）"
    elif name == "minimal":
        body = {"text": ["hello world"], "target_lang": "zh-Hans"}
        desc = "oneshot 最小请求体（与社区 orbit-translate/xixu-me 相同），头只带 Content-Type + Authorization: None"
    elif name == "single_hi24":
        body = {"text": ["hi 24"], "target_lang": "zh-Hans"}
        desc = "单条发送 batch_100 里出现原样回显的 'hi 24'，确认回显是输入特有还是批量导致"
    elif name == "batch_empty":
        body = {"text": ["hello world", "", "good morning"], "target_lang": "zh-Hans"}
        desc = "批量里夹一个空字符串，验证条数是否保持、空项是否原样占位"
    elif name == "batch_dup":
        body = {"text": ["hello world", "hello world", "Good morning"], "target_lang": "zh-Hans"}
        desc = "批量里重复同一文本，验证是否按输入条数返回（会不会去重）"
    elif name == "batch_50":
        body = {"text": [f"Hello number {i}." for i in range(50)], "target_lang": "zh-Hans"}
        desc = "批量 50 条（各不相同、带编号），验证条数与顺序"
    elif name == "batch_200":
        body = {"text": [f"hi {i}" for i in range(200)], "target_lang": "zh-Hans"}
        desc = "批量 200 条（各不相同、带编号，总长约 1090 字符），找条数上限"
    elif name == "batch_100":
        body = {"text": [f"hi {i}" for i in range(100)], "target_lang": "zh-Hans"}
        desc = "批量 100 条（各不相同、带编号），找大批量时自动检测退化的阈值"
    elif name == "batch_256":
        body = {"text": _two_letter_tokens(256), "target_lang": "zh-Hans"}
        desc = "批量正好 256 条（错误消息声明的上限），验证是否 200"
    elif name == "batch_500":
        body = {"text": _two_letter_tokens(500), "target_lang": "zh-Hans"}
        desc = "批量 500 条（各不相同的两字母 token，总计 1000 字符），找条数上限"
    elif name == "batch_200_src_en":
        body = {"text": [f"hi {i}" for i in range(200)], "target_lang": "zh-Hans", "source_lang": "en"}
        desc = "同 batch_200，但显式带 source_lang=en；验证能否修复大批量时自动检测抖动"
    elif name == "batch_sum_over":
        body = {"text": ["a" * 750, "b" * 751], "target_lang": "zh-Hans"}
        desc = "两条合计 1501 字符（750+751），验证 1500 上限按数组总长计算"
    elif name == "batch_total_1500":
        body = {"text": ["a" * 750, "b" * 750], "target_lang": "zh-Hans"}
        desc = "两条合计正好 1500 字符，验证边界是否 200"
    elif name == "batch_3":
        body = {"text": ["hello world", "good morning", "How are you today?"], "target_lang": "zh-Hans"}
        desc = "批量：text 三条，验证是否一次请求返回 3 条且顺序一致"
    elif name == "source_en":
        body = {"text": ["hello world"], "target_lang": "zh-Hans", "source_lang": "en"}
        desc = "带 source_lang=en"
    elif name == "source_auto":
        body = {"text": ["hello world"], "target_lang": "zh-Hans", "source_lang": "auto"}
        desc = "把旧接口的 auto 哨兵直接写进 source_lang（应省略该字段才是自动检测）"
    elif name == "ja":
        body = {"text": ["hello world"], "target_lang": "ja"}
        desc = "目标日语 ja（验证非中英语言的小写基础码）"
    elif name == "no_auth":
        body = {"text": ["hello world"], "target_lang": "zh-Hans"}
        desc = "故意不带 Authorization 头，验证字面量 None 是否必需"
    elif name == "zh_hant":
        body = {"text": ["hello world, how are you?"], "target_lang": "zh-Hant"}
        desc = "目标繁体 zh-Hant（用较长文本便于区分简繁）"
    elif name == "target_zh_old":
        body = {"text": ["hello world"], "target_lang": "zh"}
        desc = "错误目标语言码 zh（旧 JSON-RPC 用 ZH），验证是否 200 但回显原文"
    elif name == "cjk_1500":
        body = {"text": ["你好世界" * 375], "target_lang": "en-US"}
        desc = "1500 个中文字符（UTF-16 计 1500 单元、UTF-8 计 4500 字节）：若 200 则上限不是按字节"
    elif name == "emoji_751":
        body = {"text": ["\U0001F600" * 751], "target_lang": "zh-Hans"}
        desc = "751 个 emoji（码点 751、UTF-16 计 1502 单元）：若 400 则上限按 UTF-16 code unit"
    elif name == "over1500":
        body = {"text": ["a" * 1501], "target_lang": "zh-Hans"}
        desc = "1501 个 ASCII 字符，验证匿名 1500 上限的返回码"
    elif name == "en_us":
        body = {"text": ["你好，世界"], "target_lang": "en-US"}
        desc = "中译英，目标 en-US（验证目标码 en-US 而非 en）"
    else:
        raise SystemExit(f"未知 variant: {name}")
    if name == "no_auth":
        headers = {"Content-Type": "application/json"}
    return {"name": name, "desc": desc, "url": ONESHOT_URL, "headers": headers, "body": body}


def make_html(cfg):
    cfg_json = json.dumps(cfg, ensure_ascii=False).replace("<", "\\u003c")
    lines = [
        "<!doctype html>",
        '<html><head><meta charset="utf-8"><title>oneshot probe</title></head><body>',
        '<pre id="out">PENDING</pre>',
        "<script>",
        "(async () => {",
        "  const out = document.getElementById('out');",
        "  const cfg = " + cfg_json + ";",
        "  const info = { ua: navigator.userAgent };",
        "  const t0 = performance.now();",
        "  try {",
        "    const r = await fetch(cfg.url, { method: 'POST', headers: cfg.headers, body: JSON.stringify(cfg.body) });",
        "    const txt = await r.text();",
        "    info.ok = true; info.status = r.status; info.ms = Math.round(performance.now() - t0);",
        "    info.respHeaders = {}; r.headers.forEach((v, k) => { info.respHeaders[k] = v; });",
        "    info.text = txt;",
        "  } catch (e) {",
        "    info.ok = false; info.error = String(e); info.ms = Math.round(performance.now() - t0);",
        "  }",
        "  out.textContent = JSON.stringify(info);",
        "})();",
        "</script></body></html>",
    ]
    return "\n".join(lines)


def run_chrome(browser, html_path, headless=True, ua=PLAIN_CHROME_UA, budget_ms=30000):
    profile = tempfile.mkdtemp(prefix="dsh-oneshot-chrome-")
    args = [
        browser,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-gpu",
        "--disable-web-security",
        "--allow-file-access-from-files",
        "--disable-extensions",
        "--user-data-dir=" + profile,
        "--dump-dom",
        "--virtual-time-budget=" + str(budget_ms),
    ]
    if headless:
        args.append("--headless=new")
    if ua:
        args.append("--user-agent=" + ua)
    args.append(Path(html_path).resolve().as_uri())
    t0 = time.time()
    try:
        proc = subprocess.run(args, capture_output=True, timeout=90)
    except subprocess.TimeoutExpired:
        shutil.rmtree(profile, ignore_errors=True)
        return {"error": "chrome subprocess timeout (90s)", "elapsed_s": round(time.time() - t0, 1)}
    finally:
        pass
    shutil.rmtree(profile, ignore_errors=True)
    out = proc.stdout.decode("utf-8", errors="replace")
    err = proc.stderr.decode("utf-8", errors="replace")
    m = re.search(r'<pre id="out">(.*?)</pre>', out, re.S)
    if not m:
        return {
            "error": "no <pre id=out> in DOM dump",
            "rc": proc.returncode,
            "elapsed_s": round(time.time() - t0, 1),
            "dom_tail": out[-800:],
            "stderr_tail": err[-800:],
        }
    payload_text = html.unescape(m.group(1))
    try:
        payload = json.loads(payload_text)
    except Exception as e:
        return {"error": f"JSON parse of DOM payload failed: {e}", "payload_text": payload_text[:1000]}
    payload["chrome_elapsed_s"] = round(time.time() - t0, 1)
    payload["subprocess_rc"] = proc.returncode
    return payload


def classify(res, inputs=None):
    if "error" in res and "status" not in res:
        return "probe_error", []
    status = res.get("status")
    text = res.get("text") or ""
    if status == 429:
        return "http_429", []
    if status != 200:
        return f"http_{status}", []
    try:
        payload = json.loads(text)
    except Exception:
        return "non_json_body", []
    if isinstance(payload, dict) and payload.get("error") not in (None, "", [], {}):
        return "json_error_field", []
    trs = payload.get("translations") if isinstance(payload, dict) else None
    texts = [t.get("text", "") for t in trs if isinstance(t, dict)] if isinstance(trs, list) else []
    if not texts:
        return "no_translation_text", []
    folded = "\n".join(texts).casefold()
    if "older version of deepl" in folded or "旧版本" in folded:
        return "warning_old_version", texts
    inputs = inputs or []
    norm = lambda s: " ".join(str(s).split()).casefold()  # noqa: E731
    if inputs and len(texts) == len(inputs) and all(norm(a) == norm(b) for a, b in zip(texts, inputs)):
        return "echo_untranslated", texts
    return "got_translation", texts


def main(argv=None):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    ap = argparse.ArgumentParser(description="用真实 Chrome fetch 复核 DeepL oneshot 请求")
    ap.add_argument("--variant", default="minimal")
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--browser", default="")
    ap.add_argument("--headful", action="store_true", help="不开 --headless=new（会弹窗口，默认不用）")
    ap.add_argument("--raw-ua", action="store_true", help="不覆盖 UA（保留 HeadlessChrome UA，仅作对照）")
    ap.add_argument("--ua", default="", help="自定义 --user-agent 字符串（默认用普通 Chrome UA）")
    ap.add_argument("--budget-ms", type=int, default=30000)
    ap.add_argument("--out", default="")
    args = ap.parse_args(argv)

    names = ["minimal", "single_hi24", "batch_3", "batch_empty", "batch_dup", "batch_50", "batch_100",
             "batch_200", "batch_256", "batch_500", "batch_200_src_en", "batch_sum_over",
             "batch_total_1500", "source_en", "source_auto", "target_zh_old", "over1500",
             "cjk_1500", "emoji_751", "zh_hant", "en_us", "ja", "no_auth"]
    if args.list:
        for n in names:
            print(n, "|", make_variant(n)["desc"])
        return 0
    if args.variant not in names and not args.variant.startswith("lang_"):
        raise SystemExit(f"未知 variant: {args.variant}")

    browser = find_browser(args.browser)
    v = make_variant(args.variant)
    print("=" * 90)
    print(f"probe_oneshot_browser.py | {now_iso()} | variant={v['name']} | browser={browser}")
    print(f"说明: {v['desc']}")
    print(f"POST {v['url']}")
    print("请求头(页面 JS 设置; Chrome 还会自动加 UA/Accept/Origin 等): "
          + "; ".join(f"{k}: {val}" for k, val in v["headers"].items()))
    body_text = json.dumps(v["body"], ensure_ascii=False, separators=(",", ":"))
    print(f"请求体({len(body_text.encode('utf-8'))}B): {body_text[:300]}")
    print("=" * 90)

    tmpdir = tempfile.mkdtemp(prefix="dsh-oneshot-html-")
    html_path = Path(tmpdir) / "probe.html"
    cfg = {"url": v["url"], "headers": v["headers"], "body": v["body"]}
    html_path.write_text(make_html(cfg), encoding="utf-8")
    try:
        ua = None if args.raw_ua else (args.ua or PLAIN_CHROME_UA)
        res = run_chrome(browser, html_path, headless=not args.headful,
                         ua=ua, budget_ms=args.budget_ms)
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)

    verdict, texts = classify(res, v["body"].get("text"))
    print(f"浏览器 fetch 结果: ok={res.get('ok')} | HTTP={res.get('status')} | {res.get('ms')}ms(页面内) | "
          f"{res.get('chrome_elapsed_s')}s(总) | verdict={verdict}")
    if res.get("error"):
        print("错误: " + str(res.get("error")))
    if res.get("ua"):
        print("页面 UA: " + res["ua"])
    if res.get("respHeaders"):
        print("响应头: " + json.dumps(res["respHeaders"], ensure_ascii=False)[:500])
    raw = res.get("text") or ""
    print("RAW[:400]: " + raw[:400])
    if texts:
        if len(texts) > 8:
            print(f"译文 texts (共 {len(texts)} 条): "
                  + json.dumps(texts[:4], ensure_ascii=False) + " ... "
                  + json.dumps(texts[-3:], ensure_ascii=False))
        else:
            print("译文 texts: " + json.dumps(texts, ensure_ascii=False))

    doc = {
        "tool": "probe_oneshot_browser.py",
        "generated_at": now_iso(),
        "variant": v,
        "result": res,
        "verdict": verdict,
        "texts": texts,
    }
    if args.out:
        p = Path(args.out)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
        print("结果 JSON 已写入: " + str(p.resolve()))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
