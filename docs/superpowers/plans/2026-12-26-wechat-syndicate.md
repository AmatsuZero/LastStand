# WeChat Official Account Syndicate Pipeline Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `--platform wechat` to `scripts/syndicate` so published LastStand articles can be converted to WeChat-compatible inline HTML with `mflux`/fallback covers, previewed with strict hash binding, and pushed to the WeChat Official Account draft box via a persistent independent Chrome CDP profile.

**Architecture:** Extend the existing `scripts/syndicate` Node ESM CLI with focused modules mirroring the Zhihu pattern (`wechat-format.js`, `wechat-cover.js`, `chrome-cdp.js`, `wechat-browser.js`, `wechat-publish.js`), reusing Hugo `.RenderShortcodes` export, `manifest.js` atomic state writes, `sanitizeCorporate` / `sanitizeSensitiveTopics`, `htmlBlockToImage.js`, and `zhihu-mermaid.js`. All local text-to-image generation (`mflux` / `z-image-turbo`) lives in an optional `wechat-cover` dependency group in root `pyproject.toml`, invoked through `scripts/uv-run.sh`.

**Tech Stack:** Node.js >=22.16 (tested on v24.22.3, native `WebSocket` & `fetch`, `node:test`), `remark-parse`/`remark-gfm`/`unified`, Hugo overlay export, local Google Chrome CDP, Python `uv` + `mflux` (Apple Silicon `darwin`/`arm64` optional group).

**Spec:** [2026-12-26-wechat-syndicate-design.md](../specs/2026-12-26-wechat-syndicate-design.md)

## Global Constraints

- Target account: **主线程之外** (personal, unverified WeChat Official Account); no official `draft/add` or `freepublish/submit` API calls.
- v1 supports draft box only: `publish --platform wechat` is dry-run only; `--yes` and `--update` must throw `CliError`.
- No new Node dependencies (zero Playwright/Puppeteer); `scripts/syndicate/package.json` dependencies remain unchanged.
- Root `pyproject.toml` `[tool.uv] default-groups = []` remains empty; `mflux` goes solely in optional group `wechat-cover` scoped to `sys_platform == 'darwin' and platform_machine == 'arm64'`, invoked via `scripts/uv-run.sh`.
- Existing Juejin and Zhihu CLI behavior, `SELECT_OVERRIDE_FLAGS`, and `state/juejin/` / `state/zhihu/` schemas must remain unchanged and passing.
- `scripts/syndicate/state/wechat/*.json` must never persist session `token=` values; `draft_id` is pure numeric `appmsgid`, `url` is `null` (or token-free identifier rejected if containing `token=`).
- `.cache/syndicate/wechat/chrome-profile/` uses mode `0700` and stays under gitignored `.cache/`; CDP binds only to `127.0.0.1`.
- Never modify `content/posts/**` source files; all transforms, sanitization, cover composition, and previews stay in `.cache/syndicate/wechat/<id>/`.
- No silent truncation: `title` > 64 chars or `digest` > 120 chars fails loudly.
- `draft` never re-runs `mflux` or Chrome rendering; it validates and uploads cached preview artifacts verified by SHA-256 and `source_hash`.
- Default author when `--author` is omitted: `主线程之外`.
- Cover canvas: `900×383` PNG (`2.35:1`).
- No `--prompt-llm ollama` flag or Ollama HTTP client in v1.
- No `--cover-provider none`; allowed values are `auto|mflux|gradient`.

## Review Focus

1. **Unicode surrogate / emoji length counting for WeChat title (64) and digest (120):** Counting UTF-16 `.length` instead of code points (`[...str].length`) rejects valid 60-character CJK+emoji titles or lets malformed lengths slip; pinned by test in Task 1.
2. **Duplicate image references & `SYNDICATE_ASSET_` collision in article body:** An article referencing the same local PNG twice or literally containing the text `SYNDICATE_ASSET_1` must not corrupt placeholder replacement or fail silently; pinned by tests in Task 2.
3. **Stale `DevToolsActivePort` file after a crashed Chrome process:** Reusing a dead port hangs or crashes CDP connection instead of falling back to spawning a fresh Chrome instance with the same `--user-data-dir`; pinned by test in Task 3.
4. **Remote draft saved with `mmbiz.qpic.cn` URLs whose query params change on reload, or empty/missing `cover`:** Comparing raw image URLs with query strings causes false readback mismatches, and failing to detect missing cover marks an incomplete draft as `drafted`; pinned by tests in Task 5.
5. **Preview cache tampering or partial deletion between `preview` and `draft`:** If `cover.png` or one `assets/*.png` is modified or deleted after `preview` while `article.html` stays unchanged, `draft` must refuse to upload and instruct re-running `preview`; pinned by test in Task 7.

---

## File Structure

| File | Responsibility |
| --- | --- |
| `scripts/syndicate/src/export-template.json` | Add `description`, `tags`, `categories` to Hugo export payload (backward compatible). |
| `pyproject.toml` | Add optional `[dependency-groups] wechat-cover` (`mflux`, `darwin`/`arm64`). |
| `scripts/syndicate/src/args.js` | Platform routing for `wechat`, `WECHAT_SELECT_FLAGS`, `WECHAT_PREVIEW_FLAGS`, `parseWechatAppMsgId`, `validateWechatOverrides`, `wechat` rules for `draft`/`adopt`/`publish`. |
| `scripts/syndicate/src/wechat-format.js` | Hugo `.RenderShortcodes` Markdown → inline-CSS WeChat HTML, numbered link/footnote references, asset extraction (`image`, `svg`, `mermaid`, `html-block`), strict HTML/URL/shortcode validation, sanitization. |
| `scripts/syndicate/src/chrome-cdp.js` | Persistent independent Chrome `--user-data-dir` launcher/connector via Node 24 native `WebSocket` + `fetch`, tab ops, `DOM.setFileInputFiles`, headless SVG/HTML/Mermaid rendering helpers (reusing `zhihu-mermaid.js`). |
| `scripts/syndicate/src/wechat-cover.js` | 4-tier cover pipeline (`--cover`, `--cover-bg`, `mflux` `z-image-turbo`, SVG gradient fallback), deterministic no-text prompt builder, SHA-256 background cache, `900×383` Chrome headless title overlay. |
| `scripts/syndicate/src/wechat-browser.js` | `mp.weixin.qq.com` editor driver (login detection & QR wait, draft create/open/write/upload/save/reopen readback, `listDrafts`, rate-limit/captcha abort, pure `wechatContentShape` & `wechatFingerprint`). |
| `scripts/syndicate/src/wechat-publish.js` | State machine (`selected → creating → drafted`), drift/missing-draft guards, `creating` stall recovery guard, `adopt`, cached preview artifact verification. |
| `scripts/syndicate/src/cli.js` | Wire `--platform wechat` commands (`select`, `preview`, `draft`, `adopt`, `publish` dry-run, `status` online & `--check`), `validateSchema` extensions for `wechat`. |
| Tests | `args.test.js`, `export.test.js`, `wechat-format.test.js`, `chrome-cdp.test.js`, `wechat-cover.test.js`, `wechat-browser.test.js`, `wechat-publish.test.js`, `cli.test.js`. |

---

### Task 1: Export Metadata, Optional `wechat-cover` Dependency Group, and CLI Args Contract

**Files:**
- Modify: `scripts/syndicate/src/export-template.json`
- Modify: `pyproject.toml`
- Modify: `scripts/syndicate/src/args.js`
- Test: `scripts/syndicate/tests/export.test.js`
- Test: `scripts/syndicate/tests/args.test.js`

**Interfaces:**
- Produces in `args.js`:
  - `WECHAT_SELECT_FLAGS = ['--title', '--digest', '--author', '--cover', '--cover-bg', '--cover-prompt']`
  - `WECHAT_PREVIEW_FLAGS = ['--cover-provider', '--regen-cover']`
  - `WECHAT_DEFAULT_AUTHOR = '主线程之外'`
  - `WECHAT_TITLE_MAX = 64`
  - `WECHAT_DIGEST_MAX = 120`
  - `WECHAT_COVER_PROVIDERS = ['auto', 'mflux', 'gradient']`
  - `parseWechatAppMsgId(value: string) -> string` (accepts pure digits `/^[1-9]\d{0,24}$/`, throws `CliError` otherwise)
  - `wechatOverridesFromFlags(values: Record<string, string>) -> object`
  - `validateWechatOverrides(overrides: object) -> string[]` (checks code-point lengths `[...str].length` for `title` <= 64 and `digest` <= 120; rejects empty `title`; rejects mutually conflicting invalid flags if needed)
  - `parseCommandArgs(cmd, args)` accepts `--platform wechat`, preserves existing `SELECT_OVERRIDE_FLAGS` for Juejin, rejects `--yes`/`--update` for `wechat` `publish`, allows `draft` and `adopt` for `zhihu|wechat`, validates `preview --cover-provider` against `WECHAT_COVER_PROVIDERS` and `--regen-cover` boolean flag only on `wechat`.

- [ ] **Step 1: Write failing tests in `scripts/syndicate/tests/export.test.js` and `scripts/syndicate/tests/args.test.js`**

Add to `export.test.js`:
- `test('导出模板包含 description、tags、categories 且仍使用 RenderShortcodes', ...)`: asserts `export-template.json` matches `/description/`, `/tags/`, `/categories/`, `/RenderShortcodes/`, and does not match `/\.Content/`.

Add to `args.test.js`:
- `test('wechat platform parses select, preview, draft, adopt and rejects yes/update on publish', ...)`:
  - `select content/a.md --platform wechat --title T --digest D --author A --cover c.png --cover-bg bg.png --cover-prompt P` returns `platform: 'wechat'` and all 6 keys in `values`.
  - `preview content/a.md --platform wechat --cover-provider mflux --regen-cover` returns `flags: ['--cover-provider', '--regen-cover']` and `values: { 'cover-provider': 'mflux' }`.
  - `preview content/a.md --platform wechat --cover-provider none` throws `CliError` mentioning `auto`.
  - `preview content/a.md --cover-provider gradient` (default juejin) throws `CliError`.
  - `draft content/a.md --platform wechat` and `adopt content/a.md 10000123 --platform wechat` succeed.
  - `publish content/a.md --platform wechat --yes` and `--update` throw `CliError` mentioning `草稿箱`.
  - `select content/a.md --platform wechat --brief B` throws `CliError`.
- `test('wechat overrides validate code-point lengths and default author', ...)`:
  - `validateWechatOverrides({ title: '测'.repeat(64), digest: '摘'.repeat(120) })` returns `[]`.
  - `validateWechatOverrides({ title: '😀'.repeat(33) })` (66 UTF-16 code units, 33 code points) returns `[]` (Review Focus #1).
  - `validateWechatOverrides({ title: '测'.repeat(65) })` returns array matching `/64/`.
  - `validateWechatOverrides({ digest: '摘'.repeat(121) })` returns array matching `/120/`.
  - `wechatOverridesFromFlags({})` includes `{ author: '主线程之外' }`.
  - `parseWechatAppMsgId('100001234')` returns `'100001234'`; rejects `'0'`, `'abc'`, `'https://mp.weixin.qq.com/cgi-bin/appmsg?appmsgid=123&token=999'`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npm --prefix scripts/syndicate test -- tests/export.test.js tests/args.test.js`
Expected: FAIL with missing `description`/`tags`/`categories` and missing exports/platform support.

- [ ] **Step 3: Update `export-template.json`, `pyproject.toml`, and `args.js`**

- In `scripts/syndicate/src/export-template.json`, add `"description" .Description "tags" (.Params.tags | default slice) "categories" (.Params.categories | default slice)` to the `dict`.
- In `pyproject.toml`, add under `[dependency-groups]`:
  ```toml
  wechat-cover = [
      "mflux; sys_platform == 'darwin' and platform_machine == 'arm64'",
  ]
  ```
- In `scripts/syndicate/src/args.js`, keep `SELECT_OVERRIDE_FLAGS` unchanged and add the exported constants and functions listed in Interfaces; extend `ALLOWED_FLAGS` / `VALUE_FLAGS` so `preview` accepts `WECHAT_PREVIEW_FLAGS` only when `platform === 'wechat'`, `select` accepts `WECHAT_SELECT_FLAGS` when `platform === 'wechat'`, `draft`/`adopt` accept `zhihu|wechat`, and `publish` rejects `--yes`/`--update` when `platform === 'wechat'`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `npm --prefix scripts/syndicate test -- tests/export.test.js tests/args.test.js`
Expected: PASS (all existing Juejin/Zhihu tests and new WeChat tests green).

- [ ] **Step 5: Commit**

```bash
git add scripts/syndicate/src/export-template.json pyproject.toml scripts/syndicate/src/args.js scripts/syndicate/tests/export.test.js scripts/syndicate/tests/args.test.js
git commit -m "feat(syndicate): add wechat export metadata, args contract, and mflux dep group"
```

---

### Task 2: WeChat HTML Formatter (`wechat-format.js`)

**Files:**
- Create: `scripts/syndicate/src/wechat-format.js`
- Test: `scripts/syndicate/tests/wechat-format.test.js`

**Interfaces:**
- Consumes:
  - `sanitizeCorporate`, `isAnglePlaceholder` from `./transform.js`
  - `sanitizeSensitiveTopics` from `./sanitizeSensitive.js`
  - `extractHtmlBlocks`, `DEFAULT_HTML_BLOCK_CLASSES` from `./htmlBlockToImage.js`
  - `validateWechatOverrides`, `WECHAT_DEFAULT_AUTHOR` from `./args.js`
- Produces:
  - `WECHAT_FORMAT_VERSION = '1'`
  - `prepareWechatArticle(markdown, opts)` -> `Promise<{ title, digest, author, tags, categories, html, assets, references, warnings }>`
    - `opts`: `{ title, sourceTitle, digest, author, tags, categories, permalink, baseURL, assetDir, sanitizeCorporateFlag, htmlBlockClasses }`
    - `assets`: Array of `{ marker, kind: 'image' | 'svg' | 'mermaid' | 'html-block', filename, mime, base64?, source?, html?, sha? }`
    - `references`: Array of `{ index, label, url }`
    - `html`: single `<section style="...">...</section>` wrapping inline-styled WeChat-safe elements (`<h2>`–`<h4>`, `<p>`, `<blockquote>`, `<ul>`/`<ol>`/`<li>`, `<pre><code>`, `<table>`, `<hr>`, `<img>` placeholders as `<p>SYNDICATE_ASSET_N</p>`, backlink box at top, `参考链接` section at bottom when `references.length > 0`).
  - `sanitizeWechatMetadata({ title, digest, tags, categories }, isCorporateNote)` -> `{ title, digest, tags, categories }`
  - `buildWechatPreviewHtml(article, { coverDataUrl } = {}) -> string` (standalone HTML wrapper for human browser preview).

- [ ] **Step 1: Write failing tests in `scripts/syndicate/tests/wechat-format.test.js`**

Cover:
- Headings (`h1` demoted to `h2`, `h2`–`h4` styled inline without `<h1>`), paragraphs, strong/em/del, inline code, fenced code blocks (preserving newlines, escaped HTML), tables with inline borders & header fill, blockquotes, lists, `<hr>`.
- Backlink box at top contains plain-text `原文首发于 LastStand` and full permalink URL (no `<a>` tag in body).
- Internal relative links, external `http(s)` links, and GFM footnotes `[^ref]` all convert to inline `<sup>[n]</sup>` and deduplicated bottom `参考链接` entries with full URLs; `<video src="demo.mp4">` and YouTube iframe degrade to text + reference entry.
- Local PNG/JPG/JPEG/GIF/WebP images produce `kind: 'image'` assets with `base64`; local `.svg` produces `kind: 'svg'` asset (with `source` SVG text/bytes); Mermaid fence produces `kind: 'mermaid'` asset; `<div class="arch-diagram">...</div>` produces `kind: 'html-block'` asset via `extractHtmlBlocks`.
- External `https://example.com/a.png` image throws error mentioning `下载`.
- Duplicate reference to the same local image reuses the same asset marker/file instead of emitting duplicate upload entries, and body text already containing `SYNDICATE_ASSET_1` throws explicit reservation error (Review Focus #2).
- `sanitizeCorporate` runs on `title`, `digest`, `tags`, `categories`, and body when `sanitizeCorporateFlag` is true (preserving full `https://` URLs).
- `sanitizeSensitiveTopics` runs on ALL matching permalinks including `/posts/cocostennis/part-three/` and `network-proxy-gradle-troubleshooting` regardless of `sanitizeCorporateFlag`.
- Unknown shortcode (`{{< foo >}}`), dangerous raw HTML (`<script>`, `<style>`, `<iframe>` non-youtube, `<form>`), and over-limit `title`/`digest` throw errors.
- Footnote `<link href="./footnotes.css">` / `<script src="./footnotes.js">` are stripped cleanly outside fenced code blocks.

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix scripts/syndicate test -- tests/wechat-format.test.js`
Expected: FAIL (`Cannot find module '../src/wechat-format.js'`).

- [ ] **Step 3: Implement `scripts/syndicate/src/wechat-format.js`**

Use `unified` + `remark-parse` + `remark-gfm` (same AST parser as `zhihu-format.js`). Key details:
- Run `stripFootnoteAssets` → `rejectUnknownShortcodes` → `downgradeVideoTag` / `downgradeYoutubeIframe` → `extractHtmlBlocks` (with a unique internal token so `SYNDICATE_ASSET_` check only catches literal user text) → `sanitizeCorporate` (when flag true) → `sanitizeSensitiveTopics` (always by `permalink`) before AST rendering.
- Collect links/footnotes into a `Map` keyed by canonical `url` (or `label+url` only if distinct URLs) so repeated links share the same `[n]`.
- Emit clean inline CSS inspired by `doocs/md` (crisp slate/blue accent, light code box with `overflow-x: auto`, `white-space: pre`, monospace stack, dark/light-readable neutral colors, no `<style>` tags in body output).
- Deduplicate local images by resolved absolute file path and SHA-256 while preserving each `<p>SYNDICATE_ASSET_N</p>` position in HTML (Wait: if the same image appears twice, record each slot or map `marker -> asset` cleanly so `wechat-browser.js` uploads once or fills each slot; specify `assets` entries with unique `marker` per slot and shared `sha` so upload cache/dedupe is unambiguous).
- Enforce 8 MiB per local image and allowed extensions `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`, `.svg`.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm --prefix scripts/syndicate test -- tests/wechat-format.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/syndicate/src/wechat-format.js scripts/syndicate/tests/wechat-format.test.js
git commit -m "feat(syndicate): add wechat inline HTML formatter and reference numbering"
```

---

### Task 3: Chrome CDP Client & Headless Rendering Helpers (`chrome-cdp.js`)

**Files:**
- Create: `scripts/syndicate/src/chrome-cdp.js`
- Test: `scripts/syndicate/tests/chrome-cdp.test.js`

**Interfaces:**
- Consumes:
  - `renderMermaid` from `./zhihu-mermaid.js`
- Produces:
  - `defaultChromePath() -> string` (`process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'`)
  - `readActivePort(profileDir: string) -> Promise<{ port: number, wsPath?: string } | null>`
  - `createChromeSession({ profileDir, chromePath, headless, spawnProcess, fetchImpl, WebSocketImpl, timeout }) -> Promise<ChromeSession>`
    - Enforces `profileDir` mode `0700` on creation (`mkdir` + `chmod(profileDir, 0o700)`).
    - Checks `DevToolsActivePort` and verifies `http://127.0.0.1:<port>/json/version`; if dead/stale, removes stale `DevToolsActivePort` and spawns fresh Chrome with `--user-data-dir=<profileDir>`, `--remote-debugging-port=0`, `--no-first-run`, `--no-default-browser-check` (`127.0.0.1` only).
    - `ChromeSession` exposes:
      - `openTab(url: string) -> Promise<string>` (returns `targetId`)
      - `selectTab(targetId: string) -> Promise<void>`
      - `closeTab(targetId: string) -> Promise<void>`
      - `navigate(url: string, targetId?: string) -> Promise<void>`
      - `evaluate(expression: string, targetId?: string) -> Promise<any>`
      - `setFileInputFiles(selector: string, files: string[], targetId?: string) -> Promise<void>` (via `DOM.getDocument` → `DOM.querySelector` → `DOM.setFileInputFiles`)
      - `captureScreenshot({ width, height, scale }, targetId?: string) -> Promise<Buffer>`
      - `bringToFront(targetId?: string) -> Promise<void>`
      - `close() -> Promise<void>` (closes WebSockets; when `disconnectOnly: true` leaves Chrome running, otherwise kills spawned process while preserving `profileDir`).
  - `renderMermaidWithChrome(source: string, session?: ChromeSession) -> Promise<Buffer>` (adapts `ChromeSession` to `zhihu-mermaid.js`'s `{ openTab, evaluate, closeTab }`, returns PNG `Buffer`).
  - `renderSvgToPng(svgText: string, session?: ChromeSession, { maxWidth = 1600, scale = 2 } = {}) -> Promise<Buffer>`
  - `renderHtmlBlockToPng(html: string, session?: ChromeSession, { width = 1000, scale = 2, css = '', background = '#ffffff' } = {}) -> Promise<Buffer>`
  - `renderCoverOverlayToPng(html: string, session?: ChromeSession, { width = 900, height = 383, scale = 1 } = {}) -> Promise<Buffer>` (fixed `900×383` viewport, waits for `load` and image decode).

- [ ] **Step 1: Write failing tests in `scripts/syndicate/tests/chrome-cdp.test.js`**

Cover with injected `spawnProcess`, `fetchImpl`, `WebSocketImpl`:
- Creates `profileDir` with `0o700` permissions (on POSIX) and spawns Chrome with `--remote-debugging-port=0`, `--user-data-dir=<profileDir>`, `--no-first-run`, `--no-default-browser-check`.
- Reuses an existing live `DevToolsActivePort` without spawning a new process.
- Stale `DevToolsActivePort` pointing to a dead port (fetch rejects) is removed and falls back cleanly to spawning a fresh Chrome instance (Review Focus #3).
- `openTab` / `evaluate` / `setFileInputFiles` / `closeTab` issue exact CDP commands (`Target.createTarget` or `/json/new`, `Runtime.evaluate`, `DOM.getDocument`, `DOM.querySelector`, `DOM.setFileInputFiles`).
- `renderMermaidWithChrome` delegates to `zhihu-mermaid.js` and returns decoded PNG `Buffer` (and closes its temporary tab even on error).
- `renderSvgToPng` rejects SVG containing `<script>` or empty output and closes its tab.

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix scripts/syndicate test -- tests/chrome-cdp.test.js`
Expected: FAIL (`Cannot find module '../src/chrome-cdp.js'`).

- [ ] **Step 3: Implement `scripts/syndicate/src/chrome-cdp.js`**

Keep the CDP wrapper minimal and clean:
- Use Node 24 native `globalThis.WebSocket` and `globalThis.fetch` by default, injectable for tests.
- Parse `DevToolsActivePort` line 1 as port number, validate `Number.isInteger(port) && port > 0 && port < 65536`.
- Note: `zhihu-mermaid.js` expects `browser.evaluate('return ...')` (function body syntax), so the adapter inside `renderMermaidWithChrome` wraps the snippet as `(() => { ${expr} })()` (or `(async () => { ${expr} })()`) when passing to `Runtime.evaluate({ expression, awaitPromise: true, returnByValue: true })`!
- Use isolated temporary `--user-data-dir` (cleaned in `finally`) when headless rendering helpers are called without an existing `session`, and reuse `session` (in a dedicated temporary tab closed in `finally`) when provided.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm --prefix scripts/syndicate test -- tests/chrome-cdp.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/syndicate/src/chrome-cdp.js scripts/syndicate/tests/chrome-cdp.test.js
git commit -m "feat(syndicate): add lightweight Chrome CDP client and render helpers"
```

---

### Task 4: Cover Image Pipeline (`wechat-cover.js`)

**Files:**
- Create: `scripts/syndicate/src/wechat-cover.js`
- Test: `scripts/syndicate/tests/wechat-cover.test.js`

**Interfaces:**
- Consumes:
  - `renderCoverOverlayToPng` from `./chrome-cdp.js`
  - `scripts/uv-run.sh` (when invoking `mflux-generate-z-image-turbo`)
- Produces:
  - `COVER_WIDTH = 900`
  - `COVER_HEIGHT = 383`
  - `COVER_RENDER_VERSION = '1'`
  - `MFLUX_MODEL = process.env.SYNDICATE_MFLUX_MODEL || 'z-image-turbo'`
  - `buildCoverPrompt({ title, digest, tags, categories, customPrompt }) -> string` (always appends explicit no-text constraint: `no text, no letters, no watermark, no logo, clean minimal editorial tech atmosphere`).
  - `deriveCoverSeed(source: string, prompt: string) -> number` (deterministic 31-bit unsigned int from SHA-256).
  - `buildGradientCoverSvg({ title, category, seed }) -> string` (`900×383` clean geometric dark-tech gradient SVG, deterministic from `seed`).
  - `buildCoverOverlayHtml({ title, category, brand = '主线程之外', bgDataUrl }) -> string` (fixed `900×383`, dark scrim gradient for contrast, category pill, adaptive 2–3 line Chinese title wrapping, bottom brand badge).
  - `generateWechatCover({ outDir, source, title, digest, tags, categories, coverPath, coverBgPath, coverPrompt, provider = 'auto', regenCover = false, root, run = execFile, renderOverlay = renderCoverOverlayToPng }) -> Promise<{ coverPng: Buffer, coverFile: string, bgFile: string | null, resolvedProvider: 'custom' | 'cover-bg' | 'mflux' | 'gradient', prompt: string | null, seed: number | null, warning: string | null }>`

- [ ] **Step 1: Write failing tests in `scripts/syndicate/tests/wechat-cover.test.js`**

Cover:
- Priority order:
  1. `coverPath` provided → `resolvedProvider === 'custom'`, `run` (`mflux`) never called, `renderOverlay` receives `coverPath` image as straight fit-to-`900×383` (without title overlay!).
  2. `coverBgPath` provided (no `coverPath`) → `resolvedProvider === 'cover-bg'`, `mflux` never called, `renderOverlay` receives HTML containing the base64 data URL and `title`.
  3. `provider: 'mflux'` (or `'auto'` when `mflux` succeeds) → invokes `scripts/uv-run.sh` with `--group`, `wechat-cover`, `mflux-generate-z-image-turbo`, `--width`, `1056`, `--height`, `448`, `--seed`, `<seed>`, `--output`, `<bgFile>`, caches metadata JSON alongside `cover-bg.png`.
  4. Second call with same inputs hits cache (`run` called only once); `regenCover: true` forces re-running `mflux`.
  5. `provider: 'auto'` when `mflux` fails/unavailable falls back to `'gradient'` with non-null `warning`; `provider: 'mflux'` throws explicit error when `mflux` fails (no silent fallback when explicitly requested!).
  6. `provider: 'gradient'` uses `buildGradientCoverSvg` and never calls `mflux`.
- `buildCoverPrompt` includes no-text constraints and handles customPrompt override while still ensuring no-text reminder.
- `buildCoverOverlayHtml` escapes HTML special characters in `title`/`category` and renders adaptive font-size classes for short vs long titles.

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix scripts/syndicate test -- tests/wechat-cover.test.js`
Expected: FAIL (`Cannot find module '../src/wechat-cover.js'`).

- [ ] **Step 3: Implement `scripts/syndicate/src/wechat-cover.js`**

- Store background cache metadata in `<outDir>/cover-bg.json` with `{ key: sha256(prompt + model + width + height + seed + quantize + COVER_RENDER_VERSION), file: 'cover-bg.png' }`.
- For `mflux` invocation, call `path.join(root, 'scripts/uv-run.sh')` with `['--group', 'wechat-cover', 'mflux-generate-z-image-turbo', '--model', model, '--prompt', prompt, '--width', '1056', '--height', '448', '--steps', '8', '--seed', String(seed), '--quantize', process.env.SYNDICATE_MFLUX_QUANTIZE || '8', '--output', bgFile]` (`scripts/uv-run.sh` expands directly to `uv run --locked --project "$REPO_ROOT" "$@"`).
- Write final `cover.png` to `<outDir>/cover.png` and return metadata.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm --prefix scripts/syndicate test -- tests/wechat-cover.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/syndicate/src/wechat-cover.js scripts/syndicate/tests/wechat-cover.test.js
git commit -m "feat(syndicate): add decoupled wechat cover generator with mflux and gradient fallback"
```

---

### Task 5: WeChat Browser Adapter (`wechat-browser.js`)

**Files:**
- Create: `scripts/syndicate/src/wechat-browser.js`
- Test: `scripts/syndicate/tests/wechat-browser.test.js`

**Interfaces:**
- Consumes:
  - `ChromeSession` contract from `./chrome-cdp.js`
  - `parseWechatAppMsgId` from `./args.js`
- Produces:
  - `WECHAT_ORIGIN = 'https://mp.weixin.qq.com'`
  - `extractToken(url: string) -> string | null` (extracts session `token=` query param, strictly kept in memory)
  - `buildEditUrl(token: string, appmsgid?: string) -> string` (builds `mp.weixin.qq.com/cgi-bin/appmsg?t=media/appmsg_edit_v2&action=edit&...` in memory only)
  - `wechatContentShape(rootOrSnapshot)` / `wechatFingerprint({ title, digest, author, shape, hasCover }) -> string` (normalizes whitespace/zero-width chars, strips query strings from `mmbiz.qpic.cn` URLs before hashing — Review Focus #4!)
  - `createWechatClient({ session, timeout = 90_000, interval = 1_000, onWaitLogin } = {})` -> `{ ensureLogin, listDrafts, createDraft, writeDraft, inspectDraft, matches, close }`
    - `ensureLogin() -> Promise<string>` (returns active `token`; if on login page, brings tab to front, calls `onWaitLogin?.()`, polls until `token=` appears or timeout throws `CliError`).
    - `listDrafts() -> Promise<Array<{ id: string, title: string }>>`
    - `createDraft(title: string) -> Promise<string>` (returns pure numeric `appmsgid`; throws `WECHAT_BEFORE_CREATE` error if failure happened before creating a draft).
    - `writeDraft(appmsgid: string, bundle: { title, digest, author, html, coverFile, assets }) -> Promise<DraftSnapshot>`
      - `bundle.assets`: resolved local files `{ marker, filePath, filename, mime }`.
      - Uploads cover via `setFileInputFiles` (and waits for cover preview), fills title/author/digest, injects `html` via `DataTransfer` + `ClipboardEvent('paste')`, replaces each `SYNDICATE_ASSET_N` placeholder by uploading/pasting local image and verifying `mmbiz.qpic.cn` image loaded, clicks save draft, reopens edit page via `buildEditUrl(token, appmsgid)` in memory, returns `DraftSnapshot`.
    - `inspectDraft(appmsgid: string) -> Promise<DraftSnapshot | null>` (returns `null` if draft no longer exists in draft box).
    - `matches(snapshot: DraftSnapshot, expected: { title, digest, author, html, assetCount }) -> boolean` (requires `snapshot.hasCover === true`, zero leftover `SYNDICATE_ASSET_` markers, matching normalized text/headings/tables/code/images count with `mmbiz.qpic.cn` host).
    - Rate-limit / captcha / security-dialog detection sets `error.code = 'WECHAT_RATE_LIMIT'` or `'WECHAT_SECURITY_CHECK'` and throws immediately without retry.

- [ ] **Step 1: Write failing tests in `scripts/syndicate/tests/wechat-browser.test.js`**

Cover with fake `session` implementing `ChromeSession`:
- `extractToken` extracts `token` from `https://mp.weixin.qq.com/cgi-bin/home?t=home/index&token=12345&lang=zh_CN` and returns `null` on login page.
- `ensureLogin` returns token immediately when logged in; waits & polls when redirected from login page after QR scan; brings window to front; throws on timeout.
- `wechatFingerprint` ignores query parameters (`?wx_fmt=png&tp=webp#imgIndex=0`) on `mmbiz.qpic.cn` image URLs (Review Focus #4).
- `matches` returns `false` when `hasCover` is `false` even if body text and images match (Review Focus #4), and returns `false` if any `SYNDICATE_ASSET_` marker remains or non-`mmbiz.qpic.cn` image exists.
- `writeDraft` uploads cover, pastes HTML, uploads assets, saves, reopens edit URL with in-memory `token`, verifies readback snapshot, and returns it (without leaking `token` into snapshot `id` or any persisted field).
- Rate-limit notice (`操作过于频繁` / `安全验证` / `验证码`) throws `CliError` with `code: 'WECHAT_RATE_LIMIT'` or `'WECHAT_SECURITY_CHECK'` immediately without retry.
- `inspectDraft` returns `null` when draft box reports missing/deleted `appmsgid`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix scripts/syndicate test -- tests/wechat-browser.test.js`
Expected: FAIL (`Cannot find module '../src/wechat-browser.js'`).

- [ ] **Step 3: Implement `scripts/syndicate/src/wechat-browser.js`**

Isolate all `mp.weixin.qq.com` DOM selectors in a single `SELECTORS` constant at the top of the file so live-acceptance DOM tuning touches one block only. Reuse the `contentShape` projection pattern from `zhihu-browser.js`, adapted for WeChat (`section` / `#js_editor` / `.ProseMirror`, `mmbiz.qpic.cn` check, query-string stripping on image URLs, cover element presence check).

- [ ] **Step 4: Run test to verify it passes**

Run: `npm --prefix scripts/syndicate test -- tests/wechat-browser.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/syndicate/src/wechat-browser.js scripts/syndicate/tests/wechat-browser.test.js
git commit -m "feat(syndicate): add wechat mp.weixin.qq.com browser adapter"
```

---

### Task 6: WeChat State Machine & Preview Artifact Verification (`wechat-publish.js`)

**Files:**
- Create: `scripts/syndicate/src/wechat-publish.js`
- Test: `scripts/syndicate/tests/wechat-publish.test.js`

**Interfaces:**
- Consumes:
  - `saveEntry`, `listEntries` from `./manifest.js`
  - `CliError`, `parseWechatAppMsgId` from `./args.js`
- Produces:
  - `verifyWechatPreviewCache({ preview, previewDir, expectedSourceHash }) -> Promise<{ html, coverFile, assets, previewedOutputHash }>`
    - Verifies `preview.source_hash === expectedSourceHash`.
    - Reads and verifies SHA-256 of `article.html`, `cover.png`, and every entry in `preview.assets` (`filePath` confined inside `previewDir`). Throws `CliError('预览产物已缺失或被修改，请重新 preview')` on any mismatch/missing file (Review Focus #5).
  - `runWechatOperation({ dir, entry, client, action, bundle, previewHash, remoteId }) -> Promise<entry>`
    - `action`: `'draft' | 'adopt'`.
    - Strict invariants:
      - `url` always stays `null` (never stores session `token=`).
      - `draft_id` always passes `parseWechatAppMsgId`.
      - On `draft`:
        - If `entry.phase === 'creating' && !entry.draft_id`, throw `CliError` instructing user to find `appmsgid` in backend and run `adopt`.
        - If `!entry.draft_id`: persist `phase='creating'`, call `client.createDraft(bundle.title)` (revert to `'selected'` only if `error.code === 'WECHAT_BEFORE_CREATE'`), persist `draft_id` immediately.
        - If `entry.draft_id` exists: call `client.inspectDraft(entry.draft_id)`. If `null`, throw `CliError` (deleted/published manually — refuse to silently create duplicate!). If `entry.remote_content_hash && current.fingerprint !== entry.remote_content_hash`, throw `CliError` (manual remote edit drift — refuse to overwrite, tell user to run `adopt`).
        - If `entry.phase === 'drafted' && entry.output_hash === previewHash && client.matches(current, bundle)`, return `entry` as no-op.
        - Otherwise persist `phase='creating'`, call `client.writeDraft(entry.draft_id, bundle)`, check `client.matches(verified, bundle)`, persist `phase='drafted'`, `output_hash=previewHash`, `remote_content_hash=verified.fingerprint`, `images` map (normalized `mmbiz.qpic.cn` keys).
      - On `adopt`:
        - Validate `remoteId` via `parseWechatAppMsgId`.
        - Reject if bound to another local entry in `dir`, or if `entry.draft_id` already differs.
        - Inspect remote draft; throw if missing.
        - Persist `draft_id=remoteId`, `url=null`, `phase='drafted'`, `output_hash=null`, `remote_content_hash=current.fingerprint`, `images`.

- [ ] **Step 1: Write failing tests in `scripts/syndicate/tests/wechat-publish.test.js`**

Cover:
- `selected → creating → drafted` persists `draft_id` immediately after `createDraft` (crash injection during `writeDraft` leaves `phase='creating'` + non-null `draft_id`, and re-running reuses the same `draft_id` without calling `createDraft` again).
- Crash before `createDraft` with `WECHAT_BEFORE_CREATE` reverts to `selected`; generic timeout leaves `creating` + `draft_id=null` and re-running refuses to create a second draft, instructing `adopt`.
- Re-running `draft` on unchanged `drafted` entry is a no-op (does not call `writeDraft`).
- Re-running `draft` when remote `fingerprint` drifted throws error without calling `writeDraft`.
- Re-running `draft` when `inspectDraft` returns `null` (deleted/published) throws error without calling `createDraft`.
- `adopt` binds existing `appmsgid`, rejects duplicate `appmsgid` across two state files, rejects non-existent `appmsgid`, and keeps `url === null`.
- `verifyWechatPreviewCache` passes when all SHAs match; throws when `cover.png` is altered, an asset file is deleted, or `source_hash` differs (Review Focus #5).
- Rate-limit error from `client.writeDraft` preserves `draft_id` and rethrows immediately without retry.

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix scripts/syndicate test -- tests/wechat-publish.test.js`
Expected: FAIL (`Cannot find module '../src/wechat-publish.js'`).

- [ ] **Step 3: Implement `scripts/syndicate/src/wechat-publish.js`**

Use `node:crypto` SHA-256 and `path.resolve` containment check inside `verifyWechatPreviewCache`. Keep `entry.url = null` and use `saveEntry` for every phase transition.

- [ ] **Step 4: Run test to verify it passes**

Run: `npm --prefix scripts/syndicate test -- tests/wechat-publish.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/syndicate/src/wechat-publish.js scripts/syndicate/tests/wechat-publish.test.js
git commit -m "feat(syndicate): add wechat draft state machine and preview cache verifier"
```

---

### Task 7: CLI Wiring, Schema Validation, and Offline Integration Tests (`cli.js`, `cli.test.js`)

**Files:**
- Modify: `scripts/syndicate/src/cli.js`
- Test: `scripts/syndicate/tests/cli.test.js`

**Interfaces:**
- Consumes: Tasks 1–6 modules (`args.js`, `wechat-format.js`, `chrome-cdp.js`, `wechat-cover.js`, `wechat-browser.js`, `wechat-publish.js`).
- Produces:
  - `previewDir('wechat', id)` -> `.cache/syndicate/wechat/<id>/`
  - `chromeProfileDir` -> `.cache/syndicate/wechat/chrome-profile/`
  - `validateSchema(entry, platform)`:
    - For `platform === 'wechat'`:
      - `article_id` must be `null`.
      - `draft_id` when non-null must pass `parseWechatAppMsgId`.
      - `url` must be `null` (or contain no `token=` query param — reject `/[?&]token=/i`).
      - `phase` must be in `['selected', 'creating', 'drafted']`.
  - `status --platform wechat --check`:
    - Validates schema, source existence, not reverted to draft, no duplicate `source`, no duplicate `draft_id`, `state/wechat` clean in git. Never spawns Chrome or `mflux`.
  - `select` / `preview` / `draft` / `adopt` / `publish` (dry-run only) / `status` (online) dispatch for `--platform wechat`.
  - `preview`: exports via Hugo (under `hugo-export` lock), runs `prepareWechatArticle`, renders HTML blocks / Mermaid / SVGs to PNG files inside `.cache/syndicate/wechat/<id>/assets/` (using one shared headless Chrome session per preview), calls `generateWechatCover`, writes `article.html`, `preview.html` (human viewable), and `preview.json` with `{ version: 1, id, source, source_hash, previewed_output_hash, resolved_cover_provider, cover_file, cover_sha256, title, digest, author, assets, previewed_at }`.
  - `draft`: re-exports via Hugo solely to compute `source_hash` (no `mflux`, no Chrome render!), calls `verifyWechatPreviewCache`, opens persistent `chromeProfileDir` Chrome session, calls `client.ensureLogin()`, runs `runWechatOperation({ action: 'draft', ... })`, closes session cleanly.

- [ ] **Step 1: Write failing tests in `scripts/syndicate/tests/cli.test.js`**

Read the end of `scripts/syndicate/tests/cli.test.js` first to match its style, then add:
- `validateSchema` accepts valid `wechat` `selected` and `drafted` entries (`draft_id: '10000123'`, `article_id: null`, `url: null`).
- `validateSchema` rejects `wechat` entry with `token=` in `url`, non-numeric `draft_id`, non-null `article_id`, or `phase: 'published'`.
- `previewDir` / `status --check` handles empty or populated `state/wechat/` without launching Chrome or `mflux` and detects duplicate `draft_id`.
- `preview` + tampered `cover.png` causes `verifyWechatPreviewCache` (exercised through helper or CLI test) to reject `draft` without invoking browser.

- [ ] **Step 2: Run test to verify it fails**

Run: `npm --prefix scripts/syndicate test -- tests/cli.test.js`
Expected: FAIL (`validateSchema` rejects valid wechat `draft_id`/`url` or missing `wechat` routing).

- [ ] **Step 3: Wire `--platform wechat` into `scripts/syndicate/src/cli.js`**

Keep existing Juejin and Zhihu code paths untouched:
- Update `previewDir` to return `path.join(CACHE_DIR, 'wechat', id)` for `platform === 'wechat'`.
- Add `wechatSourceHash(article, overrides)` covering `article.rendered`, `article.permalink`, `article.title`, `article.description`, `article.tags`, `article.categories`, `overrides`, `WECHAT_FORMAT_VERSION`, and `COVER_RENDER_VERSION` plus local referenced image source SHAs.
- Handle `wechat` inside `selectArticle`, `previewCommand`, `publishCommand` (dry-run only), `draftCommand`, `adoptCommand`, `statusOnline`, `statusCheck`, and `validateSchema`.
- Use dynamic `import()` for `wechat-format.js`, `chrome-cdp.js`, `wechat-cover.js`, `wechat-browser.js`, `wechat-publish.js` (same pattern as Zhihu) so Juejin/Zhihu/CI offline runs don't even load WeChat modules.

- [ ] **Step 4: Run full test suite and offline status checks**

Run:
```bash
npm --prefix scripts/syndicate test
npm --prefix scripts/syndicate run syndicate -- status --check --platform juejin
npm --prefix scripts/syndicate run syndicate -- status --check --platform zhihu
npm --prefix scripts/syndicate run syndicate -- status --check --platform wechat
```
Expected: All unit tests PASS and all three `status --check` commands exit 0.

- [ ] **Step 5: Commit**

```bash
git add scripts/syndicate/src/cli.js scripts/syndicate/tests/cli.test.js
git commit -m "feat(syndicate): wire wechat platform commands and schema validation"
```

---

## Live Acceptance Checklist (Post-Implementation, Manual)

Not part of automated unit tests — run on this Mac after Tasks 1–7 pass:

1. **Install optional `mflux` group:** `uv sync --group wechat-cover` (verify default env stays clean).
2. **Cover smoke test:** `npm --prefix scripts/syndicate run syndicate -- select content/posts/ios-app-traffic-capture-postmortem/index.md --platform wechat && npm --prefix scripts/syndicate run syndicate -- preview content/posts/ios-app-traffic-capture-postmortem/index.md --platform wechat` → inspect `.cache/syndicate/wechat/<id>/cover.png` (`900×383`) and `preview.html`.
3. **First login & draft creation:** Run `draft`, scan QR code once in the independent Chrome window, confirm draft appears in WeChat backend with title, author, digest, cover, and body formatting; run `status --check --platform wechat` to verify no `token=` leaked into `state/wechat/`.
4. **Login persistence check:** Close the Chrome window, run `preview` + `draft` on a second post (one containing Mermaid / local images / table / footnotes / `ugreen-notes/` sanitization), confirm **no QR re-scan needed** and verify mobile preview in WeChat backend.
5. **Tune `SELECTORS` in `wechat-browser.js`** if any live `mp.weixin.qq.com` editor selector changed, then re-run `npm --prefix scripts/syndicate test`.
