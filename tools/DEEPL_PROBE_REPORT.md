# DeepL 网页翻译接口实测报告（2026-12-21，Asia/Shanghai）

实测机器：本机（大陆网络出口，DeepL 页面预热时拿到 `userCountry=TW`）。
只改了 `github-jianyi-translate/tools/` 下的文件；未改 `background.js` / `content.js` / `manifest.json` 等任何插件源码。

## TL;DR

- 旧 JSON-RPC（`POST https://www2.deepl.com/jsonrpc`，`LMT_handle_texts`）已失效：**HTTP 200，但 `result.texts[0].text` 里是 29 行多语言「请更新 DeepL」告示**（1567 字符），不是 `error` 字段、不是 HTTP 错误码。16 个 JSON-RPC 变体全部失败（其中 `www.deepl.com/jsonrpc` 直接 403）。
- **可用方案：oneshot 接口** `POST https://oneshot-free.www.deepl.com/v1/translate`，body `{"text":["hello world"],"target_lang":"zh-Hans"}`，头 `Content-Type: application/json`（`Authorization: None` 建议照带，但实测去掉也 200）。
- 在**真实 Chrome 的 MV3 Service Worker 上下文**（`Origin: chrome-extension://<id>`、无 Referer、新 profile 无 deepl cookie）实测 **HTTP 200 → 「你好，世界」**。扩展现有 `host_permissions: ["<all_urls>"]` 覆盖该域名，**不需要先访问 deepl.com 拿 cookie**。
- Python `urllib` 请求同一个 oneshot 一律 **HTTP 429**（即使带 Chrome UA / Origin / Referer），而同一时间窗口真实 Chrome 200 —— **是客户端栈指纹/上下文被拒，不是按 IP 的请求次数限流**。
- 关键限制：`text` 数组 **≤256 条**；`text` 总长 **≤1500 UTF-16 code units**（JS `str.length`）；超限 400；批量返回**条数恒等于输入条数**（空字符串占位、重复不去重），顺序按索引对齐。

---

## 1. 复现当前问题（`probe_deepl.py --only rpc_baseline`）

请求（与 `background.js` `deeplTranslate` 同形；id=123456、timestamp=now_ms）：

```
POST https://www2.deepl.com/jsonrpc
Content-Type: application/json

{"jsonrpc":"2.0","method":"LMT_handle_texts","id":123456,"params":{"texts":[{"text":"hello world","requestAlternatives":0}],"splitting":"newlines","lang":{"target_lang":"ZH","source_lang_user_selected":"auto"},"timestamp":1797791065421}}
```

实际返回（HTTP **200**，`content-type: application/json`；共 3195 字节）：

```
{"jsonrpc":"2.0","id":123456,"result":{"texts":[{"text":"You're using an older version of DeepL. To continue using the app, please update to the latest version.\n\nSie verwenden eine ältere Version von DeepL. Bitte aktualisieren Sie die App, um sie weiterhin nutzen zu können.\n\nВы используете старую
```

- 位置：`result.texts[0].text`（`texts[0].keys == ['text','alternatives']`，`alternatives == []`；`result.lang == "EN"`；`result.detectedLanguages == {}`）。
- `result.texts[0].text` 长 1567 字符、29 行（空行分隔 15 种语言），包含：
  - 英文：`You're using an older version of DeepL. To continue using the app, please update to the latest version.`
  - 中文：`您正在使用旧版本的 DeepL。 如需继续使用该应用程序，请更新至最新版本。`
- 没有 `error` 字段，HTTP 状态也是 200 → 旧解析 `data.result.texts[0].text` 会把告示当译文插入页面。

`rpc_baseline` 完整原始响应见 `probe_deepl_results_baseline.json`；控制台见 `probe_deepl_baseline.log`。

### JSON-RPC 变体清单（全部失败）

每个变体都只改一处（除注明外，其余同 baseline）。16 个 warning 变体的返回片段均为 `{"jsonrpc":"2.0","id":123456,"result":{"texts":[{"text":"You're using an older version of DeepL…`。没有任何 `429`。

| 变体 | HTTP | 结果 |
|---|---|---|
| `rpc_baseline` | 200 | warning_old_version |
| `rpc_lang_preference`（params.lang 加 `preference: {"weight":{},"default":"default"}`） | 200 | warning_old_version |
| `rpc_common_browserType_1`（`commonJobParams:{"browserType":1}`） | 200 | warning_old_version |
| `rpc_common_browserType_2`（browserType=2） | 200 | warning_old_version |
| `rpc_common_dlx_classic`（`{"wasSpoken":false,"transcribe_as":""}`） | 200 | warning_old_version |
| `rpc_headers_web`（+ Referer https://www.deepl.com/、Origin https://www.deepl.com、Accept-Language zh-CN,zh;q=0.9） | 200 | warning_old_version |
| `rpc_headers_browser_full`（上述头 + Chrome UA + Accept */*） | 200 | warning_old_version |
| `rpc_headers_dlx_ios`（旧版 DLX 的 iOS profile 头：DeepL/1627620 CFNetwork… + X-App-*） | 200 | warning_old_version |
| `rpc_endpoint_www_deepl`（只换 `https://www.deepl.com/jsonrpc`） | **403** | 非 JSON：`error code: 1010`（Cloudflare 类 WAF 拦截） |
| `rpc_endpoint_www2_query`（`?client=chrome-extension,1.28.0&method=LMT_handle_texts`） | 200 | warning_old_version |
| `rpc_texts_no_alternatives`（去掉 requestAlternatives） | 200 | warning_old_version |
| `rpc_texts_alternatives_3`（requestAlternatives=3） | 200 | warning_old_version |
| `rpc_tagHandling_params`（params.tagHandling="html"） | 200 | warning_old_version |
| `rpc_tagHandling_text_element`（texts[0].tagHandling="html"） | 200 | warning_old_version |
| `rpc_id_timestamp_web_algo`（id=8304162001；文本 "this is a test"；timestamp 按 iCount 调整；JSON 里 `"method" : "` 空格技巧） | 200 | warning_old_version |
| `rpc_cookie_warmup`（先 GET https://www.deepl.com/translator → 200、323470B、cookie `__cflb`,`userCountry=TW`,`verifiedBot=false`；再带 Cookie POST） | 200 | warning_old_version |

结论：不是字段/头/空格算法/endpoint query 的问题——`www2.deepl.com/jsonrpc` 这条 LMT_handle_texts 路径本身被服务端下发了「旧版本」软封禁（社区一致：2026-11-02 起）。

参考：https://github.com/WALKERKILLER/orbit-translate/issues/6 、https://github.com/xixu-me/deeplx/issues/91 、https://github.com/OwO-Network/DLX/pull/217

---

## 2. 可用请求规格（oneshot）

```
POST https://oneshot-free.www.deepl.com/v1/translate
Content-Type: application/json
Authorization: None

{"text":["hello world"],"target_lang":"zh-Hans"}
```

- 在扩展 Service Worker 里就是：
  ```js
  fetch('https://oneshot-free.www.deepl.com/v1/translate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'None' },
    body: JSON.stringify({ text: [text], target_lang: 'zh-Hans' })
  })
  ```
  其余请求头（UA、Accept、Sec-Fetch-*、Origin 等）由 Chrome 自动携带。
- 响应：HTTP 200，`{"translations":[{"detected_source_language":"en","text":"你好，世界","is_language_detection_confident":false}]}`。
- 选项：`source_lang` 可省略（自动检测）；实测 `"en"` 和 `"auto"` 也都 200 正常。
- `Authorization: None` 实测可省（不带头仍 200）；但社区文档/官方客户端都带，建议照带，无害。
- `Accept: application/json` 不是必需（Chrome 默认 `Accept: */*` 成功）。

### 实测证据（真实 Chrome 159 页面 fetch，文件页 + `--disable-web-security`）

`probe_oneshot_browser.py --variant minimal`（2026-12-21 02:32:04）：

```
浏览器 fetch 结果: ok=True | HTTP=200 | 10ms(页面内) | 2.5s(总) | verdict=got_translation
RAW[:400]: {"translations":[{"detected_source_language":"en","text":"你好，世界","is_language_detection_confident":false}]}
```

批量 3 条（`batch_3`，02:32:37）：

```
RAW: {"translations":[{"detected_source_language":"en","text":"你好，世界",...},{"...":"早上好"...},{"...":"你今天好吗？"...}]}
译文 texts: ["你好，世界", "早上好", "你今天好吗？"]
```

### 跨源 / 上下文实测（`probe_oneshot_cdp.mjs`）

| 场景 | 上下文要点 | 结果 |
|---|---|---|
| `deepl_page` | CDP 打开 `https://www.deepl.com/`（跳转到 /zh），在页面里 fetch；origin=https://www.deepl.com | **HTTP 200 → 你好，世界** |
| `other_site` | 本机 `http://127.0.0.1:<port>/` 页面（跨源，正常 CORS） | **fetch_error**：发 `OPTIONS` 预检 → 204 但**没有 Access-Control-Allow-Origin** → `corsError: PreflightMissingAllowOriginHeader`。普通网页直接调不行（需要代理）；**与扩展 SW 无关** |
| `extension_sw` | Playwright Chromium 156 + 临时 MV3 扩展（host_permissions 含 oneshot-free；新 profile，无 deepl cookie；无 Referer） | **HTTP 200 → 你好，世界**，耗时 1.3s |
| 文件页 headless（`probe_oneshot_browser.py`） | `file://` 页面 + `--disable-web-security`；从未加载 deepl.com 页面、无 cookie、无 Referer | **HTTP 200**（多次） |

`extension_sw` 里在本机 `/echo` 打回的**真实 SW 请求头**（证明确实是扩展 SW 上下文）：

```
user-agent: Mozilla/5.0 … HeadlessChrome/156.0.0.0 Safari/537.36
content-type: application/json
authorization: None
accept: */*
origin: chrome-extension://idokagimnjoobkbpadgecgkmhgmfmfbo
sec-fetch-site: none
sec-fetch-mode: cors
sec-fetch-dest: empty
accept-encoding: gzip, deflate, br, zstd
accept-language: zh-CN,zh;q=0.9
```

→ **SW 可用性 = 能用**；扩展带有 `<all_urls>` host_permissions，跨源不受 CORS 限制；**不需要先访问 deepl.com / 不需要 cookie / 不需要 Referer**。
说明：品牌版 Chrome 159 已不认 `--load-extension`（137 起移除），所以 SW 场景用本机 Playwright 的 Chromium 156 测；页面场景用 Chrome 159 测。

---

## 3. 429 归因：客户端栈被拒，不是限流

同一时间窗口交替测（`probe_deepl_results_alt_*.json`）：

| 时间(本地) | 客户端 | 结果 |
|---|---|---|
| 02:42:32 | Chrome 159 无头页面 fetch（最小请求） | **HTTP 200** `你好，世界` |
| 02:42:38 | Python 3.12 urllib 同一 body/URL | **HTTP 429** |
| 02:42:44 | Chrome 159 无头页面 fetch | **HTTP 200** `你好，世界` |
| 02:42:50 | Python 3.12 urllib 同一 body/URL | **HTTP 429** |

其它证据：
- 02:34:11 Chrome 200 → 02:34:20 Python(带 Chrome UA + Origin/Referer/Accept-Language) 429（25s 后重试仍 429）。
- 第一次 Python 429（02:26）之前确实做过 17 次 JSON-RPC 探测；但之后（02:32–02:53）Chrome 侧做了约 **40 次** oneshot 请求（其中 37 次 200、3 次是超限 400），**0 次 429**；同窗口 Python 仍是 429。→ 与「前面打太多」无关。
- Python 在本次约 16 分钟测试窗口内从未成功过（每次都是第一次即 429；25 秒后重试仍 429）。
- Chrome 侧：40 次请求，间隔多为 3–10 秒，从未 429（未做刷屏压测，避免把出口 IP 打入黑名单）。

**429 响应体原文**（HTTP 429，`content-type: application/json`）：

```
{ "code": 429, "message": "Too many requests. Please slow down and try again later." }
```

建议解析：`res.status === 429` 时 `await res.json()` 取 `code`/`message`（消息文案是通用的，不能用来判断原因；不要只看 message 决定退避策略）。Python urllib 错误样本：`probe_deepl_results_alt_python1.json`。
归因：服务端按 TLS/HTTP2 指纹 + 浏览器自动头组合识别客户端；普通网页 `Origin: http://...` 被 CORS 拒是另一回事（见上）。**不是需要冷却的 IP 配额**。

---

## 4. 请求头最小集

| 头 | 结论 | 证据 |
|---|---|---|
| `Content-Type: application/json` | 必须（JSON body） | 所有 200 都有它 |
| `Authorization: None` | **非必须**，建议照带 | `no_auth`（只带 Content-Type，经 Chrome）→ HTTP 200 「你好，世界」 |
| `Accept: application/json` | 不需要 | Chrome minimal 没设（Chrome 自动 `Accept: */*`）→ 200 |
| `User-Agent` | 不是决定因素 | Chrome 用 `orbit-translate/0.1`（`--ua` 覆盖）→ 200；Python 用 Chrome UA → 仍 429 |
| `Origin` / `Referer` | 不用设；SW 场景 Chrome 自动带 `Origin: chrome-extension://<id>`、无 Referer 即可 | `extension_sw` → 200；Python 带 `Origin: https://www.deepl.com` + Referer 仍 429 |
| 其它浏览器头 | Chrome 自动带，无需手设 | `extension_sw` 的 /echo 实际头见上 |

没有发现「有害的头」。扩展 SW 里不要手设 `Origin`/`Referer`/`User-Agent`（也不该设）；只要 `Content-Type`（+ 可选 `Authorization: None`）。

---

## 5. 批量规格（`text` 数组）

| 测试 | 输入 | HTTP | 输出条数 | 结果 |
|---|---|---|---|---|
| `batch_3` | 3 条不同句子 | 200 | 3 | 顺序对齐 ["你好，世界","早上好","你今天好吗？"] |
| `batch_empty` | ["hello world","","good morning"] | 200 | **3** | ["你好，世界","","早上好"]，空串原样占位，不错位 |
| `batch_dup` | ["hello world","hello world","Good morning"] | 200 | **3** | ["你好，世界","你好，世界","早上好"]，**不去重** |
| `batch_50` | "Hello number 0."…49 | 200 | 50 | 50/50 顺序按编号对齐；检测全 en；0 回显 |
| `batch_100` | "hi 0"…"hi 99" | 200 | 100 | 100/100 顺序；检测全 en；4 条回显（hi 24/53/57/60）——其中 "hi 24" 单条发也回显，属输入特有 |
| `batch_200` | "hi 0"…"hi 199" | 200 | 200 | 条数/顺序仍在；但 index 100–199 的 `detected_source_language` 从 en 变成 **ts**（自动检测退化）；带 `source_lang:"en"` 后同样如此 |
| `batch_256` | 256 个不同 2 字母 token | 200 | 256 | 上限边界通过（token 本身歧义大，167 条原样，质量测试不可用） |
| `batch_500` | 500 条 | **400** | - | `errors.text:["Maximum supported texts size exceeded. Only up to 256 texts are supported."]` |
| `batch_sum_over` | ["a"*750,"b"*751] 合计 1501 | **400** | - | `errors.text:["text exceeds maximum length"]` + `text_character_limit:1500` → 按数组总长算 |
| `over1500` | 单条 1501 | **400** | - | 同上 |
| `batch_total_1500` | 750+750 正好 1500 | 200 | 2 | 边界通过 |
| `cjk_1500` | 1500 个中文字符（UTF-8 4500 字节） | 200 | 1 | 上限**不是按字节** |
| `emoji_751` | 751 个 emoji（UTF-16 计 1502 单元） | **400** | - | 上限按 **UTF-16 code unit**（JS `.length`）计 |

其它观察：
- 所有 200 的批量响应 `translations.length === text.length`；空项、重复都保持条数与位置。
- `is_language_detection_confident` 字段存在；`source_lang:"en"` 不能修复 200 条时的 `ts` 检测退化。
- 个别输入即使单条也回显原文（"hi 24" → HTTP 200 text 仍是 "hi 24"，`detected_source_language:"en"`）；因此**必须逐条做「译文===原文」守卫**（源语言≠目标语言时），回显条重试或回退其它引擎。
- 大批量（200 条）已观察到检测/译文质量退化 → **建议每请求 ≤50 条**（50 条实测干净），且别超过 1500 UTF-16 units。
- 400 错误体统一是 RFC 7807 风格：`{"type":"https://tools.ietf.org/html/rfc9110#section-15.5.1","title":"One or more validation errors occurred.","status":400,"errors":{"text":["…"]},"traceId":"…"}`，字符超限时多一个 `"text_character_limit":1500`。

---

## 6. 语言码实测（源文为英文长句；`en` 用中文「你好，世界」）

| target_lang | 结果 | 返回示例 |
|---|---|---|
| `zh-Hans` | ✅ | "你好，世界" / "早上好" |
| `zh-Hant` | ✅ | "你好，世界，你好嗎？" |
| `en` | ✅ | 中文→"Hello, World"（裸 en 实测可用） |
| `en-US` | ✅ | "Hello, World" |
| `ja` | ✅ | "ハロー・ワールド" |
| `ko` | ✅ | "좋은 아침입니다. 오늘은 어떻게 지내세요?" |
| `fr` | ✅ | "Bonjour, comment vas-tu aujourd'hui ?" |
| `de` | ✅ | "Guten Morgen, wie geht es dir heute?" |
| `es` | ✅ | "Buenos días, ¿qué tal estás hoy?" |
| `it` | ✅ | "Buongiorno, come stai oggi?" |
| `ru` | ✅ | "Доброе утро, как у вас дела сегодня?" |
| `ar` | ✅ | "صباح الخير، كيف حالك اليوم؟" |
| `vi` | ✅ | "Chào buổi sáng, hôm nay bạn khỏe không?" |
| `id` | ✅ | "Selamat pagi, bagaimana kabarmu hari ini?" |
| `pt-BR` | ✅ | "Bom dia, como você está hoje?" |
| `pt-PT` | ✅ | "Bom dia, como estás hoje?" |
| **`pt`** | ❌ **200 但原样回显** | "Good morning, how are you today?" |
| **`th`** | ❌ **200 但原样回显** | "Good morning, how are you today?" |
| **`zh`** | ❌ **200 但原样回显** | "hello world" |

- 守卫建议：请求成功（200、translations 非空）之后仍要检查「`translations[i].text` 是否等于输入」；命中则视为未翻译（除非源语言本来就等于目标语言）。用已知不支持/易回显的码（`zh`,`pt`,`th`）做过验证。
- `detected_source_language` 是**小写基础码**：英文 → `en`；中文 → `zh`（不是 `zh-Hans`）；还见过 `ts`/`wo`/`om`（大批量/异常文本时的检测抖动）。响应里的 `is_language_detection_confident` 为 bool。
- 映射建议（与社区一致）：`zh-Hans → zh-Hans`、`zh-TW → zh-Hant`、`en → en-US`（虽然 `en` 实测可用，建议用 `en-US` 更稳）、`pt → pt-BR`、`ja/ko/fr/de/es/it/ru/ar/vi/id` 小写基础码；`th` 在 oneshot **不可用**（当前插件 DEEPL_TO 也没有 th，无需新增）。

---

## 7. 源语言字段

- 不传 `source_lang`：自动检测正常（英文→`detected_source_language:"en"`；中文→`"zh"`）。
- 传 `source_lang:"en"`：200，译文一致（`source_en`）。
- 传 `source_lang:"auto"`：也 200，自动检测正常（`source_auto`）——不是错误，但文档推荐省略。
- 传 `source_lang:"en"` 不能修复 200 条批量的 `ts` 检测抖动（`batch_200_src_en` 结果与 `batch_200` 相同）。
- 当前插件对 DeepL 是单条调用、未传源语言：保持省略即可。

---

## 8. 给实现者的建议（不含代码改动）

1. `deeplTranslate` 的 URL、body、解析全部换成 oneshot：URL 如上；body `{text:[text], target_lang: <映射后的码>}`；取 `data.translations[0].text`；`detected` 取 `data.translations[0].detected_source_language`（小写）。
2. 语言码重映射整张 `DEEPL_TO`（见第 6 节）；对 `zh`/`pt`/`th` 这类会回显的码做守卫。
3. **逐条回显守卫**：若 `译文.trim() === 原文.trim()` 且源≠目标（或不确定），当作未翻译（throw/重试/切下一个引擎）。另外检测「older version of deepl / 旧版本」告示（防止未来旧接口式软封禁再现）。
4. 长度：按 JS `String.length`（UTF-16 code units）切块，单次 `text` 数组总和 ≤1500；数组 ≤256；**建议 ≤50 条/次**（100 条开始出现输入特有回显；200 条检测抖动）。超限返回 400（错误体见上）；插件当前对单条文本不限长，需要新增切分/跳过或回退。
5. 429：解析 `res.status === 429` + JSON `{code,message}`；可退避重试。**注意**：不要因为 Python 端 429 就以为 Chrome 插件也会被限（实测 Chrome 很稳）。若 Chrome 扩展未来真遇到 429，照常 fallback 到有道/MyMemory 即可。
6. 不需要预热 www.deepl.com，不需要 cookie；扩展 `<all_urls>` host_permissions 已覆盖 `https://oneshot-free.www.deepl.com/*`，无需改 manifest。
7. 这是非官方协议，随时可能变；保留多引擎 fallback。

---

## 9. 产物 / 复跑命令

```
python tools/probe_deepl.py --list
python tools/probe_deepl.py --only rpc_baseline --out tools/probe_deepl_results_baseline.json --log tools/probe_deepl_baseline.log
python tools/probe_deepl.py --group jsonrpc --skip rpc_baseline --out tools/probe_deepl_results_jsonrpc.json --log tools/probe_deepl_jsonrpc.log
python tools/probe_deepl.py --group oneshot --out tools/probe_deepl_results_oneshot.json   # urllib：本机会 429
python tools/probe_oneshot_browser.py --variant minimal --out tools/probe_deepl_results_browser_minimal.json   # 真实 Chrome 页面 fetch（200）
python tools/probe_oneshot_cdp.mjs --scenario=extension_sw --chrome "<Playwright chromium.exe>" --out tools/probe_deepl_results_cdp_sw.json
python tools/probe_oneshot_cdp.mjs --scenario=deepl_page --out tools/probe_deepl_results_cdp_deepl_page.json
python tools/probe_oneshot_cdp.mjs --scenario=other_site --out tools/probe_deepl_results_cdp_other_site.json
```

- `tools/probe_deepl.py`：标准库 urllib 探针；JSON-RPC 16 变体 + oneshot 6 变体；3–5s 间隔、429 等 25s、每变体最多 2 次、同组重试后仍 429 就停组；`--attempts 1` 可做交替对照。
- `tools/probe_oneshot_browser.py`：真实 Chrome headless 页面 fetch；variant 包括 `minimal`、`batch_*`、`lang_*`、`over1500`、`cjk_1500`、`emoji_751`、`no_auth`、`source_*` 等；`--ua` 可覆盖 UA。
- `tools/probe_oneshot_cdp.mjs` + `tools/probe_extension/`：CDP 在 deepl 页 / 其它站 / MV3 SW 上下文测试。
- 结果 JSON：`tools/probe_deepl_results_*.json`（约 50 个）；控制台日志：`probe_deepl_*.log`、`probe_lang_matrix.log`、`probe_batch_matrix.log`。
