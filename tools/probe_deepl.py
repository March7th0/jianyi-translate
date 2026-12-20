#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""DeepL 网页翻译接口实测探针（Python 标准库 urllib；研究用，不是插件运行时依赖）。

背景（2026-11 起）:
  * 旧 JSON-RPC 路径 https://www2.deepl.com/jsonrpc 的 LMT_handle_texts 对匿名请求仍然
    返回 HTTP 200，但把“您正在使用旧版本的 DeepL……”告示塞进 result.texts[0].text 里
    冒充译文（不是 error 字段，也不是 HTTP 错误码）。
  * 社区解法（OwO-Network/DLX #217、xixu-me/deeplx #91、WALKERKILLER/orbit-translate #6）:
    改用官方扩展/App 的无状态 oneshot 接口
        POST https://oneshot-free.www.deepl.com/v1/translate
        Authorization: None
        {"text": ["hello world"], "target_lang": "zh-Hans"}
    响应 {"translations":[{"text":"...","detected_source_language":"..."}]}。

用法（在仓库根目录执行）:
    python tools/probe_deepl.py --list
    python tools/probe_deepl.py --dry-run --group oneshot
    python tools/probe_deepl.py --only rpc_baseline --out tools/probe_deepl_results_baseline.json
    python tools/probe_deepl.py --group jsonrpc --skip rpc_baseline --log tools/probe_deepl_jsonrpc.log
    python tools/probe_deepl.py --group oneshot --log tools/probe_deepl_oneshot.log

限速纪律:
  * 任意两次 HTTP 请求之间随机 sleep 3~5 秒；
  * 收到 HTTP 429：sleep 25 秒，同一变体最多再试 1 次（每个变体总尝试次数上限 2）；
  * 同一组内只要有 1 个变体在重试后仍为 429，就停止该组余下的变体（保护出口 IP）。

本脚本只读网络、不写插件源码；只有在显式传 --out / --log 时才在 tools/ 下写结果文件。
"""

from __future__ import annotations

import argparse
import gzip
import json
import random
import sys
import time
import zlib
from datetime import datetime
from http.cookiejar import CookieJar
from pathlib import Path
from urllib import error as urlerror
from urllib import request as urlrequest

# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------

RPC_URL = "https://www2.deepl.com/jsonrpc"
ONESHOT_URL = "https://oneshot-free.www.deepl.com/v1/translate"
TEST_TEXT = "hello world"
CHROME_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
WARNING_MARKERS = (
    "older version of deepl",
    "旧版本",
    "ältere version von deepl",
    "старую версию deepl",
)
DEFAULT_TIMEOUT = 30.0
MAX_ATTEMPTS = 2
RETRY_WAIT_429 = 25.0

JSON_HEADERS = {"Content-Type": "application/json"}
WEB_HEADERS = {
    "Referer": "https://www.deepl.com/",
    "Origin": "https://www.deepl.com",
    "Accept-Language": "zh-CN,zh;q=0.9",
}
# 旧版 DLX（oneshot 迁移前）用过的 iOS app profile 请求头；用来验证“是否只是缺了客户端标识”。
DLX_OLD_IOS_HEADERS = {
    "Content-Type": "application/json",
    "User-Agent": "DeepL/1627620 CFNetwork/3826.500.62.2.1 Darwin/24.4.0",
    "Accept": "*/*",
    "X-App-Os-Name": "iOS",
    "X-App-Os-Version": "18.4.0",
    "Accept-Language": "en-US,en;q=0.9",
    "X-App-Device": "iPhone16,2",
    "Referer": "https://www.deepl.com/",
    "X-Product": "translator",
    "X-App-Build": "1627620",
    "X-App-Version": "25.1",
}


# ---------------------------------------------------------------------------
# 日志
# ---------------------------------------------------------------------------

class _Log:
    def __init__(self) -> None:
        self.fh = None

    def open(self, path: str) -> None:
        if not path:
            return
        p = Path(path)
        p.parent.mkdir(parents=True, exist_ok=True)
        self.fh = open(p, "w", encoding="utf-8", newline="\n")

    def __call__(self, msg: str = "") -> None:
        s = str(msg)
        try:
            print(s, flush=True)
        except Exception:
            # 控制台编码兜底：写不出去也不能让探测中断。
            try:
                sys.stdout.buffer.write((s + "\n").encode("utf-8", "replace"))
                sys.stdout.buffer.flush()
            except Exception:
                pass
        if self.fh is not None:
            self.fh.write(s + "\n")
            self.fh.flush()

    def close(self) -> None:
        if self.fh is not None:
            self.fh.close()
            self.fh = None


LOG = _Log()


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def compact(obj) -> str:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))


# ---------------------------------------------------------------------------
# 请求体构造：旧 JSON-RPC（复现 background.js 的 deeplTranslate）
# ---------------------------------------------------------------------------

def base_rpc_body():
    """与 background.js 的 deeplTranslate() 同形的请求体（text=hello world, target=ZH）。"""
    id_ = 123456
    if (id_ + 5) % 29 == 0 or (id_ + 3) % 13 == 0:
        id_ += 1
    return {
        "jsonrpc": "2.0",
        "method": "LMT_handle_texts",
        "id": id_,
        "params": {
            "texts": [{"text": TEST_TEXT, "requestAlternatives": 0}],
            "splitting": "newlines",
            "lang": {"target_lang": "ZH", "source_lang_user_selected": "auto"},
            "timestamp": int(time.time() * 1000),
        },
    }


def _rpc_variant(
    name,
    desc,
    mutate=None,
    *,
    url=RPC_URL,
    headers=None,
    warm_url=None,
    body_fn=None,
    input_texts=None,
):
    def _default_body():
        b = base_rpc_body()
        if mutate is not None:
            mutate(b)
        return compact(b)

    v = {
        "name": name,
        "group": "jsonrpc",
        "desc": desc,
        "method": "POST",
        "url": url,
        "headers": dict(headers) if headers is not None else dict(JSON_HEADERS),
        "body_fn": body_fn or _default_body,
        "input_texts": list(input_texts) if input_texts else [TEST_TEXT],
    }
    if warm_url:
        v["warm_url"] = warm_url
    return v


# -- JSON-RPC 单变量改动函数 -------------------------------------------------

def _mut_lang_pref(b):
    b["params"]["lang"]["preference"] = {"weight": {}, "default": "default"}


def _mut_common(b, value):
    b["params"]["commonJobParams"] = value


def _mut_no_alt(b):
    b["params"]["texts"][0].pop("requestAlternatives", None)


def _mut_alt3(b):
    b["params"]["texts"][0]["requestAlternatives"] = 3


def _mut_tag_params(b):
    b["params"]["tagHandling"] = "html"


def _mut_tag_item(b):
    b["params"]["texts"][0]["tagHandling"] = "html"


def _deepl_web_algo_body():
    """仿 DeepL 网页端 / 旧版 DeepLX 的 id·timestamp·method 冒号空格算法。

    - id 取 8304162001 这种“随机段*1000+序号”的形态；
    - timestamp：iCount=文本里 'i' 的个数；若非 0，则 ts = ts - ts % (iCount+1) + (iCount+1)；
    - JSON 文本里 "method" 的冒号前后空格按 (id+5)%29 与 (id+3)%13 的命中情况切换
      （旧 DeepLX 的 formatPostString / handlerBodyMethod 技巧）。
    文本用 "this is a test"（2 个 i），才能真正触发 timestamp 的 iCount 调整。
    """
    text = "this is a test"
    i_count = text.count("i")
    ts = int(time.time() * 1000)
    if i_count:
        n = i_count + 1
        ts = ts - ts % n + n
    id_ = 8304162001
    b = base_rpc_body()
    b["id"] = id_
    b["params"]["texts"][0]["text"] = text
    b["params"]["timestamp"] = ts
    s = compact(b)
    if (id_ + 5) % 29 == 0 or (id_ + 3) % 13 == 0:
        s = s.replace('"method":"', '"method" : "', 1)
    else:
        s = s.replace('"method":"', '"method": "', 1)
    return s


# ---------------------------------------------------------------------------
# 请求体构造：oneshot（社区解法）
# ---------------------------------------------------------------------------

def _oneshot_variant(name, desc, *, texts=None, target="zh-Hans", source=None,
                     headers=None, input_texts=None):
    texts = list(texts) if texts else [TEST_TEXT]

    def body_fn():
        b = {"text": texts, "target_lang": target}
        if source:
            b["source_lang"] = source
        return compact(b)

    return {
        "name": name,
        "group": "oneshot",
        "desc": desc,
        "method": "POST",
        "url": ONESHOT_URL,
        "headers": dict(headers) if headers is not None else {
            "Content-Type": "application/json",
            "Authorization": "None",
            "Accept": "application/json",
            "User-Agent": "orbit-translate/0.1",
        },
        "body_fn": body_fn,
        "input_texts": list(input_texts) if input_texts else texts,
    }


def all_variants():
    v = []

    # ======================= 旧 JSON-RPC（www2.deepl.com/jsonrpc） =======================
    v.append(_rpc_variant(
        "rpc_baseline",
        "复现当前插件请求：仅 Content-Type；lang 无 preference；无 commonJobParams；"
        "requestAlternatives=0；id=123456；timestamp=now_ms",
    ))
    v.append(_rpc_variant(
        "rpc_lang_preference",
        "在 rpc_baseline 上给 params.lang 增加 preference={\"weight\":{},\"default\":\"default\"}",
        _mut_lang_pref,
    ))
    v.append(_rpc_variant(
        "rpc_common_browserType_1",
        "在 rpc_baseline 上增加 params.commonJobParams={\"browserType\":1}",
        lambda b: _mut_common(b, {"browserType": 1}),
    ))
    v.append(_rpc_variant(
        "rpc_common_browserType_2",
        "在 rpc_baseline 上增加 params.commonJobParams={\"browserType\":2}",
        lambda b: _mut_common(b, {"browserType": 2}),
    ))
    v.append(_rpc_variant(
        "rpc_common_dlx_classic",
        "在 rpc_baseline 上增加 params.commonJobParams={\"wasSpoken\":false,\"transcribe_as\":\"\"}"
        "（旧版 DeepLX 的经典 commonJobParams）",
        lambda b: _mut_common(b, {"wasSpoken": False, "transcribe_as": ""}),
    ))
    v.append(_rpc_variant(
        "rpc_headers_web",
        "在 rpc_baseline 上增加 Referer=https://www.deepl.com/、Origin=https://www.deepl.com、"
        "Accept-Language=zh-CN,zh;q=0.9",
        headers={**JSON_HEADERS, **WEB_HEADERS},
    ))
    v.append(_rpc_variant(
        "rpc_headers_browser_full",
        "在 rpc_baseline 上增加 Referer/Origin/Accept-Language + Chrome UA + Accept: */*（更像真实浏览器）",
        headers={
            **JSON_HEADERS,
            **WEB_HEADERS,
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
            "User-Agent": CHROME_UA,
            "Accept": "*/*",
        },
    ))
    v.append(_rpc_variant(
        "rpc_headers_dlx_ios",
        "在 rpc_baseline 上换成旧版 DLX（oneshot 迁移前）用过的 iOS app profile 请求头："
        "DeepL/1627620 CFNetwork… UA + X-App-* + Referer",
        headers=dict(DLX_OLD_IOS_HEADERS),
    ))
    v.append(_rpc_variant(
        "rpc_endpoint_www_deepl",
        "只换 endpoint：https://www.deepl.com/jsonrpc（其余同 rpc_baseline）",
        url="https://www.deepl.com/jsonrpc",
    ))
    v.append(_rpc_variant(
        "rpc_endpoint_www2_query",
        "只换 endpoint：https://www2.deepl.com/jsonrpc?client=chrome-extension,1.28.0&method=LMT_handle_texts"
        "（带 query 的形式，其余同 rpc_baseline）",
        url="https://www2.deepl.com/jsonrpc?client=chrome-extension,1.28.0&method=LMT_handle_texts",
    ))
    v.append(_rpc_variant(
        "rpc_texts_no_alternatives",
        "texts[0] 去掉 requestAlternatives 字段（其余同 rpc_baseline）",
        _mut_no_alt,
    ))
    v.append(_rpc_variant(
        "rpc_texts_alternatives_3",
        "texts[0].requestAlternatives 从 0 改成 3（其余同 rpc_baseline）",
        _mut_alt3,
    ))
    v.append(_rpc_variant(
        "rpc_tagHandling_params",
        "在 rpc_baseline 的 params 上增加 tagHandling=\"html\"",
        _mut_tag_params,
    ))
    v.append(_rpc_variant(
        "rpc_tagHandling_text_element",
        "在 rpc_baseline 的 params.texts[0] 上增加 tagHandling=\"html\"",
        _mut_tag_item,
    ))
    v.append(_rpc_variant(
        "rpc_id_timestamp_web_algo",
        "按 DeepL 网页端/旧版 DeepLX 算法：id=8304162001，文本 \"this is a test\"（2 个 i）触发 "
        "timestamp 的 iCount 调整，并按 id 命中规则改 JSON 里 method 冒号空格",
        body_fn=_deepl_web_algo_body,
        input_texts=["this is a test"],
    ))
    v.append(_rpc_variant(
        "rpc_cookie_warmup",
        "先 GET https://www.deepl.com/translator（Chrome UA）拿 Cookie，再带 Cookie 发 rpc_baseline 同形请求",
        warm_url="https://www.deepl.com/translator",
    ))

    # ======================= oneshot（社区解法） =======================
    v.append(_oneshot_variant(
        "oneshot_minimal",
        "社区最小请求：POST oneshot-free + Authorization: None + text[]/target_lang=zh-Hans；"
        "无 usage_type / app_information / cookie，UA=orbit-translate/0.1（orbit-translate 实测可用的配方）",
    ))
    v.append(_oneshot_variant(
        "oneshot_browser_ua",
        "同 oneshot_minimal 的 body，但换 Chrome UA + Origin/Referer/Accept-Language，验证是否依赖 UA",
        headers={
            "Content-Type": "application/json",
            "Authorization": "None",
            "Accept": "*/*",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
            "Origin": "https://www.deepl.com",
            "Referer": "https://www.deepl.com/",
            "User-Agent": CHROME_UA,
        },
    ))
    v.append(_oneshot_variant(
        "oneshot_with_source_lang_en",
        "oneshot_minimal 的 body 加 source_lang=\"en\"（源语言明确时可用）",
        source="en",
    ))
    v.append(_oneshot_variant(
        "oneshot_batch_3",
        "text 传 3 条（[\"hello world\",\"good morning\",\"How are you today?\"]），验证批量数组是否可用与顺序对齐",
        texts=["hello world", "good morning", "How are you today?"],
        input_texts=["hello world", "good morning", "How are you today?"],
    ))
    v.append(_oneshot_variant(
        "oneshot_target_zh_lowercase",
        "target_lang 用旧代码 \"zh\"（错误写法），验证是否 200 但原样回显原文",
        target="zh",
    ))
    over = "a" * 1501
    v.append(_oneshot_variant(
        "oneshot_over_1500_units",
        "text 为 1501 个 ASCII 字符（超过匿名 1500 UTF-16 code unit 上限），验证返回码",
        texts=[over],
        input_texts=[over],
    ))

    return v


# ---------------------------------------------------------------------------
# HTTP
# ---------------------------------------------------------------------------

def http_call(method, url, headers=None, body=None, timeout=DEFAULT_TIMEOUT):
    data = body.encode("utf-8") if isinstance(body, str) else body
    req = urlrequest.Request(url, data=data, method=method.upper())
    for k, val in (headers or {}).items():
        req.add_header(k, val)
    t0 = time.monotonic()
    status = None
    resp_headers = {}
    raw = b""
    err = None
    try:
        with urlrequest.urlopen(req, timeout=timeout) as resp:
            status = resp.status
            resp_headers = {k.lower(): v for k, v in resp.headers.items()}
            raw = resp.read()
    except urlerror.HTTPError as e:
        status = e.code
        try:
            raw = e.read()
        except Exception:
            raw = b""
        resp_headers = {k.lower(): v for k, v in e.headers.items()} if e.headers else {}
    except Exception as e:  # URLError / timeout / ssl / connection reset ...
        err = f"{type(e).__name__}: {e}"
    elapsed_ms = round((time.monotonic() - t0) * 1000)

    enc = resp_headers.get("content-encoding", "").lower()
    if raw and enc:
        try:
            if enc == "gzip":
                raw = gzip.decompress(raw)
            elif enc == "deflate":
                try:
                    raw = zlib.decompress(raw)
                except zlib.error:
                    raw = zlib.decompress(raw, -zlib.MAX_WBITS)
        except Exception:
            pass  # 保持原始字节，至少还能看到状态码/片段
    text = raw.decode("utf-8", errors="replace") if raw else ""
    keep = {}
    for k in ("content-type", "content-encoding", "set-cookie", "retry-after"):
        if k in resp_headers:
            keep[k] = resp_headers[k]
    return {
        "status": status,
        "elapsed_ms": elapsed_ms,
        "error": err,
        "text": text,
        "response_headers": keep,
    }


def warm_cookie(url, timeout):
    """GET 页面拿 cookie（用 Chrome UA；只报告，不保存）。"""
    jar = CookieJar()
    opener = urlrequest.build_opener(urlrequest.HTTPCookieProcessor(jar))
    req = urlrequest.Request(url, headers={
        "User-Agent": CHROME_UA,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    })
    status = None
    nbytes = 0
    err = None
    try:
        with opener.open(req, timeout=timeout) as resp:
            status = resp.status
            nbytes = len(resp.read())
    except urlerror.HTTPError as e:
        status = e.code
        try:
            nbytes = len(e.read())
        except Exception:
            pass
    except Exception as e:
        err = f"{type(e).__name__}: {e}"
    cookies = {}
    try:
        for c in jar:
            cookies[c.name] = c.value
    except Exception:
        pass
    cookie_header = "; ".join(f"{k}={v}" for k, v in cookies.items())
    return {
        "url": url,
        "status": status,
        "bytes": nbytes,
        "error": err,
        "cookies": cookies,
        "cookie_header": cookie_header,
    }


class Pacer:
    """请求间隔 3~5s；429 后 25s。"""

    def __init__(self, lo=3.0, hi=5.0):
        self.lo = max(0.0, float(lo))
        self.hi = max(self.lo, float(hi))
        self.last_end = None

    def before(self):
        if self.last_end is None:
            return
        gap = random.uniform(self.lo, self.hi)
        remain = gap - (time.time() - self.last_end)
        if remain > 0:
            time.sleep(remain)

    def after(self):
        self.last_end = time.time()

    def penalty(self, seconds):
        time.sleep(seconds)
        self.last_end = time.time()


# ---------------------------------------------------------------------------
# 解析 / 判定
# ---------------------------------------------------------------------------

def extract_texts(payload):
    """兼容两种响应：JSON-RPC 的 result.texts[].text 与 oneshot 的 translations[].text。"""
    if not isinstance(payload, dict):
        return []
    result = payload.get("result")
    if isinstance(result, dict) and isinstance(result.get("texts"), list):
        out = [it["text"] for it in result["texts"]
               if isinstance(it, dict) and isinstance(it.get("text"), str)]
        if out:
            return out
    trs = payload.get("translations")
    if isinstance(trs, list):
        return [it["text"] for it in trs
                if isinstance(it, dict) and isinstance(it.get("text"), str)]
    return []


def classify(variant, res):
    """返回 (verdict, extracted)。verdict == \"real_translation\" 才算拿到真实译文。"""
    status = res.get("status")
    text = res.get("text") or ""
    if status is None:
        return "network_error", {}
    if status == 429:
        return "http_429", {}
    if status != 200:
        return f"http_{status}", {}
    try:
        payload = json.loads(text)
    except Exception:
        return "non_json_body", {}
    if isinstance(payload, dict):
        err = payload.get("error")
        if err not in (None, "", [], {}, False):
            return "json_error_field", {"error": err}
    texts = extract_texts(payload)
    if not texts:
        return "no_translation_text", {}
    folded = "\n".join(texts).casefold()
    if any(marker in folded for marker in WARNING_MARKERS):
        return "warning_old_version", {"texts": texts}
    inputs = variant.get("input_texts") or []
    norm = lambda s: " ".join(str(s).split()).casefold()  # noqa: E731
    if inputs and len(texts) == len(inputs) and all(norm(a) == norm(b) for a, b in zip(texts, inputs)):
        return "echo_untranslated", {"texts": texts}
    return "real_translation", {"texts": texts}


# ---------------------------------------------------------------------------
# 单个变体执行
# ---------------------------------------------------------------------------

def run_variant(idx, total, v, args, pacer):
    LOG("")
    LOG(f"[{idx}/{total}] {v['name']} [{v['group']}]")
    LOG(f"    说明: {v['desc']}")

    extra_headers = {}
    warm_info = None
    if v.get("warm_url"):
        pacer.before()
        warm = warm_cookie(v["warm_url"], args.timeout)
        pacer.after()
        warm_info = warm
        LOG(f"    预热: GET {warm['url']} -> HTTP {warm['status']} | {warm['bytes']}B | "
            f"error={warm['error']} | cookies={list(warm['cookies'].keys())}")
        if warm.get("cookie_header"):
            extra_headers["Cookie"] = warm["cookie_header"]
            LOG(f"    预热 Cookie 头: {warm['cookie_header'][:200]}")
        if warm["status"] == 429:
            LOG(f"    预热返回 429：sleep {int(RETRY_WAIT_429)}s")
            pacer.penalty(RETRY_WAIT_429)

    body = v["body_fn"]()
    headers = dict(v["headers"])
    headers.update(extra_headers)
    LOG(f"    请求: {v['method']} {v['url']}")
    LOG("    请求头: " + "; ".join(f"{k}: {val}" for k, val in headers.items()))
    LOG(f"    请求体({len(body.encode('utf-8'))}B): {body[:360]}{'…' if len(body) > 360 else ''}")

    attempts = []
    verdict = "not_sent"
    extracted = {}
    max_attempts = max(1, min(int(getattr(args, "attempts", MAX_ATTEMPTS)), MAX_ATTEMPTS))
    for attempt in range(1, max_attempts + 1):
        pacer.before()
        res = http_call(v["method"], v["url"], headers, body, args.timeout)
        res["at"] = now_iso()
        pacer.after()
        verdict, extracted = classify(v, res)
        attempts.append(res)
        LOG(f"    尝试 {attempt}/{max_attempts}: HTTP {res['status']} | {res['elapsed_ms']}ms | "
            f"verdict={verdict} | real_translation={'YES' if verdict == 'real_translation' else 'NO'}")
        LOG(f"    RAW[:400]: {(res.get('text') or '')[:400]}")
        if res.get("error"):
            LOG(f"    网络错误: {res['error']}")
        if verdict == "http_429" and attempt < max_attempts:
            LOG(f"    HTTP 429：sleep {int(RETRY_WAIT_429)} 秒后重试（同一变体最多再试 1 次）")
            pacer.penalty(RETRY_WAIT_429)
            continue
        break

    texts = extracted.get("texts") or []
    real = verdict == "real_translation"
    if texts:
        LOG(f"    ⇒ 结果: {verdict} | texts={json.dumps(texts, ensure_ascii=False)[:300]}")
    else:
        LOG(f"    ⇒ 结果: {verdict}")

    return {
        "name": v["name"],
        "group": v["group"],
        "desc": v["desc"],
        "request": {"method": v["method"], "url": v["url"], "headers": headers, "body": body},
        "warmup": warm_info,
        "attempts": attempts,
        "verdict": verdict,
        "real_translation": real,
        "texts": texts,
    }


# ---------------------------------------------------------------------------
# 入口
# ---------------------------------------------------------------------------

def select_variants(variants, args):
    if args.group != "all":
        variants = [v for v in variants if v["group"] == args.group]
    only = [s.strip() for s in args.only.split(",") if s.strip()]
    skip = {s.strip() for s in args.skip.split(",") if s.strip()}
    if only:
        known = {v["name"] for v in variants}
        unknown = [n for n in only if n not in known]
        if unknown:
            raise SystemExit(f"未知变体名（或不在所选 group 内）: {unknown}")
        variants = [v for v in variants if v["name"] in only]
    variants = [v for v in variants if v["name"] not in skip]
    return variants


def main(argv=None):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

    ap = argparse.ArgumentParser(description="DeepL 网页翻译接口实测探针（旧 JSON-RPC vs oneshot）")
    ap.add_argument("--group", choices=("all", "jsonrpc", "oneshot"), default="all")
    ap.add_argument("--only", default="", help="逗号分隔的变体名，只跑这些")
    ap.add_argument("--skip", default="", help="逗号分隔的变体名，跳过")
    ap.add_argument("--list", action="store_true", help="只列变体，不发请求")
    ap.add_argument("--dry-run", action="store_true", help="只打印请求，不发请求")
    ap.add_argument("--delay-min", type=float, default=3.0)
    ap.add_argument("--delay-max", type=float, default=5.0)
    ap.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT)
    ap.add_argument("--max-429-variants", type=int, default=1,
                    help="同组内多少个变体重试后仍 429 就停掉该组（默认 1）")
    ap.add_argument("--attempts", type=int, default=MAX_ATTEMPTS,
                    help="每个变体最多尝试次数（默认 2，上限 2）；交替对照测试时可用 1")
    ap.add_argument("--out", default="", help="把结果 JSON 写到这个文件")
    ap.add_argument("--log", default="", help="把控制台输出同步写到这个文件")
    args = ap.parse_args(argv)

    allv = all_variants()
    if args.list:
        for v in allv:
            print(f"{v['name']:<32} [{v['group']:<7}] {v['desc']}")
        return 0

    variants = select_variants(allv, args)
    if not variants:
        print("没有选中的变体。用 --list 查看。")
        return 1

    LOG.open(args.log)
    records = []
    try:
        LOG("=" * 100)
        LOG("probe_deepl.py — DeepL 网页翻译接口实测")
        LOG(f"时间: {now_iso()} | Python {sys.version.split()[0]} | group={args.group} | "
            f"delay={args.delay_min}~{args.delay_max}s | timeout={args.timeout}s | "
            f"dry_run={args.dry_run}")
        LOG("=" * 100)

        if args.dry_run:
            for i, v in enumerate(variants, 1):
                body = v["body_fn"]()
                LOG("")
                LOG(f"[{i}/{len(variants)}] {v['name']} [{v['group']}] -- {v['desc']}")
                LOG(f"    {v['method']} {v['url']}")
                LOG("    头: " + "; ".join(f"{k}: {val}" for k, val in v["headers"].items()))
                LOG(f"    体({len(body.encode('utf-8'))}B): {body[:500]}{'…' if len(body) > 500 else ''}")
                if v.get("warm_url"):
                    LOG(f"    (先 GET {v['warm_url']} 拿 Cookie 再发上面的 POST)")
            LOG("\n[dry-run] 未发任何网络请求。")
            return 0

        pacer = Pacer(args.delay_min, args.delay_max)
        throttled_groups = set()
        busy_groups = set()
        current_group = None
        consecutive_429 = 0
        total_requests = 0

        for i, v in enumerate(variants, 1):
            g = v["group"]
            if g != current_group:
                if current_group in throttled_groups:
                    LOG(f"\n上一组 [{current_group}] 被 429 保护跳过，切换组前先冷却 30 秒…")
                    pacer.penalty(30.0)
                current_group = g
                consecutive_429 = 0
            if g in busy_groups:
                LOG("")
                LOG(f"[{i}/{len(variants)}] {v['name']} [{g}] -> 跳过：该组已触发 429 保护")
                records.append({
                    "name": v["name"], "group": g, "desc": v["desc"],
                    "request": None, "warmup": None, "attempts": [],
                    "verdict": "skipped_group_429", "real_translation": False, "texts": [],
                })
                continue
            rec = run_variant(i, len(variants), v, args, pacer)
            records.append(rec)
            total_requests += len(rec["attempts"])
            if rec.get("warmup"):
                total_requests += 1
            if rec["verdict"] == "http_429":
                consecutive_429 += 1
                if consecutive_429 >= args.max_429_variants:
                    busy_groups.add(g)
                    throttled_groups.add(g)
                    LOG(f"!!! 组 [{g}] 有 {consecutive_429} 个变体在重试后仍返回 429：停止该组余下变体，保护 IP。")
            else:
                consecutive_429 = 0

        LOG("")
        LOG("=" * 100)
        LOG("汇总")
        LOG("=" * 100)
        for rec in records:
            st = ""
            if rec.get("attempts"):
                st = str(rec["attempts"][-1].get("status"))
            prev = ""
            if rec.get("texts"):
                prev = " | " + " / ".join(
                    str(t).replace("\n", " ")[:80] for t in rec["texts"])
            LOG(f"{rec['name']:<32} HTTP={st:<5} {rec['verdict']:<22} real={rec['real_translation']}{prev}")

        reals = [r for r in records if r["real_translation"]]
        LOG("")
        if reals:
            LOG("真实译文证据:")
            for r in reals:
                LOG(f"  - {r['name']}: {json.dumps(r['texts'], ensure_ascii=False)}")
        else:
            LOG("没有任何变体拿到真实译文。")

        LOG("")
        LOG(f"本次共发出 HTTP 请求(含重试/预热): {total_requests}")

        doc = {
            "tool": "probe_deepl.py",
            "generated_at": now_iso(),
            "python": sys.version.split()[0],
            "config": {
                "group": args.group,
                "only": args.only,
                "skip": args.skip,
                "delay_min": args.delay_min,
                "delay_max": args.delay_max,
                "timeout": args.timeout,
                "max_429_variants": args.max_429_variants,
            },
            "total_requests": total_requests,
            "records": records,
        }
        if args.out:
            p = Path(args.out)
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
            LOG(f"结果 JSON 已写入: {p.resolve()}")
        return 0
    finally:
        LOG.close()


if __name__ == "__main__":
    raise SystemExit(main())
