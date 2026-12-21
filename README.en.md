# JianYi Translate · jianyi-translate

[简体中文](README.md) | **English**

![License](https://img.shields.io/badge/license-MIT-green)
![Version](https://img.shields.io/badge/version-1.5.0-blue)
![Platform](https://img.shields.io/badge/Chrome%20%2F%20Edge-Manifest%20V3-orange)

A VPN-free web page translator for Chrome / Edge: selection translation, full-page translation, an automatic offer bar on foreign pages, and instant restore when you revisit a translated page.

Powered by Youdao / DeepL / MyMemory with automatic engine failover — **works in mainland China directly. No proxy, no API key.**

## Features

| Feature | Description |
| --- | --- |
| Selection translation | Select text → click the floating “译” button (or press `Alt+T`) to see the result in a bubble, one-click copy |
| Full-page translation | Press `Alt+P` or click “翻译本页” in the popup. Defaults to **translation-only** (switchable to bilingual in the popup); toggle **Show original / Show translation** anytime after it finishes |
| Instant restore | Translated pages are cached locally — revisit one and the translation is restored instantly, no re-translation needed |
| Auto offer bar | Opening a foreign-language page shows a Google-style offer bar, with per-site “always translate” / “never ask” memory |
| Fast batched requests | **Page-level de-duplication** (identical text is translated once and applied everywhere) + DeepL string-array batching (≤100 segments and ≤1500 chars per request) + 3-way concurrency — a 1545-segment listing page drops from 60+ requests to single digits |
| Engine choice | Pick Auto / Youdao (fast) / DeepL (best quality) / MyMemory (fallback) in the popup; it only reorders engines, so a failing preferred engine still falls back automatically |
| Quick translation | Type in the popup and translate instantly |

## Translation engines (automatic failover, all VPN-free)

Three free engines, reachable from mainland China, no API key. **Batching and single-item translation use different orders**, and the chain switches automatically whenever an engine is rate-limited or fails:

| Scenario | Order | Notes |
| --- | --- | --- |
| Full-page batching | ① DeepL oneshot → ② Youdao newline batch | DeepL takes a **string array** (responses are strictly index-aligned, ≤25 segments and ≤1500 chars per request); leftovers go to Youdao |
| Single item / selection | ① Youdao → ② DeepL oneshot → ③ MyMemory | Cascading, first success wins |

| Engine | Endpoint | Notes |
| --- | --- | --- |
| Youdao | `aidemo.youdao.com/trans` | Fast; ~700 chars per item, bursts may be rate-limited |
| DeepL | `oneshot-free.www.deepl.com/v1/translate` | Best quality, array batching; strict rate limits; `th` target not supported |
| MyMemory | `api.mymemory.translated.net` | Fallback that guarantees a result |

### Reliability safeguards

- **Translation guard**: any engine output containing an "old version / please update to the latest version" notice, or **echoing the source text verbatim** (when the source is not already the target language), is treated as an engine failure and the chain falls through — such text **never reaches the page**.
- **8-second timeout** on every request, so a hanging engine can never freeze a full-page translation.
- **Rate-limit cooldown**: HTTP 429 / Youdao `errorCode 411|102` puts that engine in cooldown and the chain skips it; cooldowns are best-effort persisted in `chrome.storage.session` so they survive a service-worker restart.
- **No batch collateral damage**: a failing batch block only affects that block; later blocks still use batching.
- **Automatic retry**: items that fail in the first pass are retried once with the learned language hint.
- **Self-test**: `node tools/selftest.mjs` covers guard, failover, cooldown, batching, timeout, cache and engine preference in 8 cases with mocked fetch; CI runs it on every push.

## Installation (3 steps, no store required)

1. Open `chrome://extensions` in Chrome
2. Turn on **Developer mode** (top-right)
3. Click **Load unpacked** and select this repository folder (the one containing `manifest.json`)

> Also works on Edge: `edge://extensions` → Developer mode → Load unpacked.
> To translate local files (file:// HTML), enable “Allow access to file URLs” on the extension details page.

## Tips

- **Selection**: after selecting text, a blue “译” button appears above it; `Alt+T` works too.
- **Full page**: `Alt+P` toggles translate/restore; click “Show original” afterwards to compare anytime.
- **Auto restore**: can be turned off in the popup.
- **Shortcuts**: configure at `chrome://extensions/shortcuts`.
- **Popup “测试服务”**: one click to check the engine chain.

## Build from source

Clone the repo and load it as above (Manifest V3 — no dependencies, no build step).
To regenerate icons: `pip install pillow && python tools/gen_icons.py`.
Run the dispatcher self-test: `node tools/selftest.mjs` (zero dependencies, fully mocked fetch, no network).

## Project layout

```
jianyi-translate/
├─ manifest.json      Extension manifest (Manifest V3)
├─ background.js      Service worker: Youdao/DeepL/MyMemory dispatch (batching, cooldowns, failover, cache)
├─ content.js         In-page: selection bubble, full-page translate/restore, offer bar, site memory
├─ content.css        In-page UI styles
├─ popup.html/.js     Toolbar popup: quick translation, settings, page actions
├─ icons/             Icons
├─ tools/
│   ├─ selftest.mjs          Dispatcher self-test (zero deps, mocked fetch)
│   ├─ gen_icons.py          Icon generator script
│   ├─ DEEPL_PROBE_REPORT.md DeepL endpoint probe report (why the endpoint changed)
│   └─ probe_*.py|mjs        Re-runnable probe scripts
├─ docs/release-notes/ Hand-written release notes (named per tag, consumed by the release workflow)
├─ .github/workflows/ CI: self-test, tag-driven releases, icon generation
├─ CONTRIBUTING.md    Contributing guide
├─ README.en.md       English readme
└─ README.md
```

## FAQ

- **Which pages can't be translated?** Browser-internal pages (`chrome://`, settings, new tab), Chrome Web Store and other protected pages cannot be injected; content rendered inside Shadow DOM is not covered yet.
- **Why the “read and change all your data on websites” permission?** Required by the Manifest V3 scripting API to inject the translation script. The extension only reads page text when you trigger a translation and collects nothing else.
- **Translation fails?** Free endpoints have quotas and burst limits; the extension already paces requests, switches engines and retries. Use the popup's “测试服务” to check the chain anytime.
- **Why did DeepL change endpoint?** The old `www2.deepl.com/jsonrpc` was retired and now returns an "You're using an older version of DeepL…" notice *as the translation*. v1.4.0 switched to `oneshot-free.www.deepl.com/v1/translate` (verified inside a real MV3 service worker) and added the translation guard as a safety net. See [tools/DEEPL_PROBE_REPORT.md](tools/DEEPL_PROBE_REPORT.md).
- **Do Chinese pages get translated?** They are detected and skipped when the text is already the target language; Simplified/Traditional Chinese are still converted between each other.
- **Privacy**: only text you explicitly translate is sent to the corresponding engine (Youdao/DeepL/MyMemory). Translation caches live only in your browser's local storage and are never uploaded.

## Contributing

Issues and pull requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md) (in Chinese).

## Disclaimer

- This project is for learning and personal use only; do not use it commercially.
- It relies on free public endpoints (Youdao aidemo, DeepL oneshot, MyMemory) — please respect their terms of service and avoid abuse.
- Use at your own risk.

## License

[MIT](LICENSE)

## Changelog

**v1.5.2 · Instant feedback**

- The progress bar now appears before the text scan, so clicking "translate page" responds immediately
- Scanning and cache application yield to the main thread every 300 nodes, so the page stays responsive and cancel works at any time
- Visibility checks are cached per parent element instead of per text node
- Added per-phase timing logs for the preparation stage

**v1.5.1 · Instant cancel**

- Cancelling no longer waits for the in-flight batch: the UI returns immediately and the service worker aborts the running requests
- `Alt+P` and the "restore original" context-menu entry use the same fast path
- Self-test extended to 9 cases (new "cancel abort" case)

**v1.5.0 · Speed and comfort**

- Page-level de-duplication (identical text is translated once) + batch size 25→100 + 3-way concurrency + trimmed artificial waits
- Automatic re-injection after an extension reload, fixing selection translation
- Draggable selection bubble that remembers its position
- Engine picker in the popup; self-test extended to 8 cases

**v1.4.0 · Fixed the retired DeepL endpoint**

- The old endpoint now returns a "please update DeepL" notice *as the translation* → switched to the oneshot array-batching endpoint
- Added translation guard (notice/echo treated as failure), 8s request timeouts, no batch collateral damage, Youdao 429 cooldown, persisted cooldowns
- Content-script fixes: overlapping bars, cache writes on cancel, broken invisible-element filtering, SPA route cache collisions
- First dispatcher self-test + CI

**Earlier releases**

- **v1.3.0** · Google-style rework: translation-only default, auto offer bar + per-site memory, show original/translation toggle, Youdao newline batching, cache moved to the service worker
- **v1.2.1** · Auto restore retries with delays (0.5–7 s) for dynamically rendered pages; full-chain logging; bfcache re-apply
- **v1.2.0** · Local translation cache for instant restore on revisit
- **v1.1.5** · Page-level language hints, automatic retry of failed items, client-side language guessing
- **v1.1.4** · Added `<all_urls>` host permission (fixes re-injection on tabs opened before a reload)
- **v1.1.3** · Surface the exact injection failure reason
- **v1.1.2** · Popup page actions routed through the service worker; SW console diagnostics
- **v1.1.1** · Fixed stale content scripts not taking over after an extension reload
- **v1.1.0** · Multi-engine failover (Youdao → DeepL → MyMemory)
- **v1.0.0** · First release
