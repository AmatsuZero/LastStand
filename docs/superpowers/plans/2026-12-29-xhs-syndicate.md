# Xiaohongshu Long-Text Syndicate Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add `--platform xhs` to `scripts/syndicate` so published WeChat Official Account articles can be imported into Xiaohongshu's `写长文` draft box with preserved formatting, a native `3:4` (`1080×1440`) `mflux` + Chrome-overlay custom cover, and local IndexedDB draft UUID tracking.

**Architecture:** Reuse `scripts/syndicate/src/chrome-cdp.js` (isolated `--user-data-dir=.cache/syndicate/xhs/chrome-profile`) and shared cover helpers from `scripts/syndicate/src/wechat-cover.js`. Split Xiaohongshu logic into four focused modules mirroring `wechat`: `args.js` validation, `xhs-cover.js` (`1080×1440` cover pipeline), `xhs-publish.js` (state machine + preview cache SHA-256 verification + IndexedDB key diff), and `xhs-browser.js` (CDP automation), wired into `cli.js`.

**Tech Stack:** Node.js `>=22.16.0` (ESM, `node:test`, native `WebSocket` & `fetch`), Google Chrome CDP, existing `uv` optional group `wechat-cover` (`mflux` / `z-image-turbo`).

**Spec:** [docs/superpowers/specs/2026-12-29-xhs-syndicate-design.md](../specs/2026-12-29-xhs-syndicate-design.md)

## Global Constraints

- Zero new Node dependencies (do not modify `scripts/syndicate/package.json`) and do not modify root `pyproject.toml` default dependency group (reuse `--group wechat-cover` for `mflux`).
- Never auto-publish: `publish --platform xhs` with `--yes` or `--update` must throw `CliError`; `draft` stops at `暂存离开` (`写长文 → 最近草稿`).
- Never persist cookies, tokens, `accountId`, or query-containing URLs to Git: `state/xhs/*.json` keeps `article_id: null`, `url: null`, and `draft_id` strictly as a lowercase UUID (`html-article:<accountId>:<uuid>` suffix only).
- `--keep-style` defaults to `true` (override with `--no-keep-style`); `xhs-browser.js` must explicitly set the `保留原样式` checkbox because the modal remembers prior state.
- Corporate posts (`content/posts/ugreen-notes/`) must pass `title`, `cover_title`, `subtitle`, `tags`, `categories`, and `cover_prompt` through `sanitizeCorporate`.
- Do not change existing behavior or tests for `juejin`, `zhihu`, `wechat`, or `x`.
- `draft` must strictly read cached `.cache/syndicate/xhs/<id>/` artifacts verified by SHA-256 and never re-run `mflux`.
- Independent Chrome profile `.cache/syndicate/xhs/chrome-profile` with `0700` permissions (already gitignored under `.cache/`).

## Review Focus

1. **Modal checkbox persistence (`保留原样式`)**: If a previous manual session left the checkbox unchecked while `keep_style === true` (or vice versa), automation must click only when current `checkbox.checked !== keepStyle` rather than blindly clicking or trusting default DOM state.
2. **Non-unique IndexedDB key diff**: If `暂存离开` finishes with `0` new keys or `>1` new keys in `new-article-drafts`, `xhs-publish.js` must stay in `phase: 'creating'`, `draft_id: null` and throw instead of guessing a UUID or re-importing.
3. **Unpublished or missing WeChat source entry**: Running `select --platform xhs` when `state/wechat` lacks the `source`, is not `phase: 'published'`, or has a non-public/token-containing URL must fail with an actionable `CliError`.
4. **Tampered/stale preview cache or changed WeChat URL**: If `cover.png` bytes are modified, `preview.json` is missing SHA-256 fields, or the bound `wechat_url` / overrides changed since `preview`, `draft` must abort before launching Chrome.
5. **Broken/unloaded body images after import**: If any image inside `[role=textbox][aria-label=长文正文]` stays `!complete || naturalWidth === 0` after timeout, `xhs-browser.js` must throw so `xhs-publish.js` does not mark the entry `drafted`.

---

## File Structure

- Modify: `scripts/syndicate/src/args.js` — add `'xhs'` platform, flags, UUID parser, override normalizer/validator
- Modify: `scripts/syndicate/src/wechat-cover.js` — export existing pure/IO helpers for reuse without changing behavior
- Create: `scripts/syndicate/src/xhs-cover.js` — `1080×1440` (`3:4`) cover generation pipeline with `mflux` `768×1024` vertical backgrounds
- Create: `scripts/syndicate/src/xhs-publish.js` — `verifyXhsPreviewCache`, `extractNewDraftUuid`, `runXhsOperation`
- Create: `scripts/syndicate/src/xhs-browser.js` — `createXhsClient` driving `creator.xiaohongshu.com` via `chrome-cdp.js`
- Modify: `scripts/syndicate/src/cli.js` — route `select`/`preview`/`draft`/`adopt`/`publish` (dry-run)/`status` (`--check` and local-only) for `xhs`
- Modify: `scripts/syndicate/tests/args.test.js`
- Create: `scripts/syndicate/tests/xhs-cover.test.js`
- Create: `scripts/syndicate/tests/xhs-publish.test.js`
- Create: `scripts/syndicate/tests/xhs-browser.test.js`
- Modify: `scripts/syndicate/tests/cli.test.js`

---

### Task 1: Add `--platform xhs` CLI argument parsing and validation

**Files:**
- Modify: `scripts/syndicate/src/args.js`
- Test: `scripts/syndicate/tests/args.test.js`

**Interfaces:**
- Consumes: existing `CliError`, `WECHAT_COVER_PROVIDERS`, `parseCommandArgs` in `scripts/syndicate/src/args.js`.
- Produces:
  - `XHS_SELECT_FLAGS = ['--title', '--cover-title', '--subtitle', '--font', '--theme', '--no-keep-style', '--cover', '--cover-bg', '--cover-prompt']`
  - `XHS_PREVIEW_FLAGS = ['--cover-provider', '--regen-cover']`
  - `XHS_FONTS = ['system-v1', 'source-han-serif-v1', 'huiwen-genwanmin-v1', 'hanchan-fangkai-v1', 'tsanger-jinkai-v1', 'dy-mingb-v1']`
  - `XHS_THEMES = ['default', 'gray', 'cream', 'green', 'blue', 'pink', 'dark-blue', 'dark-green']`
  - `XHS_DEFAULT_FONT = 'system-v1'`, `XHS_DEFAULT_THEME = 'default'`
  - `parseXhsDraftUuid(value: string): string` (lowercased UUID or throws `CliError`)
  - `xhsOverridesFromFlags(flags: string[], values: Record<string, string>): object`
  - `validateXhsOverrides(overrides: object): string[]`

- [ ] **Step 1: Write failing tests in `scripts/syndicate/tests/args.test.js`**

Add tests asserting:
- `parseCommandArgs('select', ['content/posts/a/index.md', '--platform', 'xhs', '--cover-title', '短标题', '--subtitle', '副标题', '--font', 'source-han-serif-v1', '--theme', 'dark-blue', '--no-keep-style', '--cover-prompt', 'minimal'])` returns `platform: 'xhs'`, `flags` containing `'--no-keep-style'`, and all value flags in `values`.
- `parseCommandArgs('preview', ['content/posts/a/index.md', '--platform', 'xhs', '--cover-provider', 'gradient', '--regen-cover'])` succeeds.
- `parseCommandArgs('publish', ['content/posts/a/index.md', '--platform', 'xhs', '--yes'])` and `--update` throw `CliError` matching `/草稿箱/`.
- `parseCommandArgs('adopt', ['content/posts/a/index.md', '429b31bc-1b9b-42b7-acb1-a189dfe92841', '--platform', 'xhs'])` succeeds.
- `parseXhsDraftUuid` accepts valid lowercase UUID, rejects `html-article:acct:uuid` or uppercase/malformed strings.
- `xhsOverridesFromFlags([], {})` sets `{ keep_style: true, font: 'system-v1', theme: 'default' }`; passing `['--no-keep-style']` sets `keep_style: false`.
- `validateXhsOverrides` accepts valid overrides and reports invalid `font`, invalid `theme`, non-boolean `keep_style`, and blank `title`/`cover_title`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test scripts/syndicate/tests/args.test.js`
Expected: FAIL (missing exports / `'xhs'` rejected as invalid platform).

- [ ] **Step 3: Implement `xhs` support in `scripts/syndicate/src/args.js`**

Add `'xhs'` to `PLATFORMS`, wire `allowedFlagsFor` / `valueFlagsFor` (`--no-keep-style` is a boolean flag, NOT in `valueFlagsFor` or `ALL_VALUE_FLAGS`), reject `--yes`/`--update` for `xhs` `publish`, update the platform error message to include `xhs`, and export the constants and three helpers above.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test scripts/syndicate/tests/args.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/syndicate/src/args.js scripts/syndicate/tests/args.test.js
git commit -m "feat(syndicate): add xhs platform argument parsing and validation"
```

---

### Task 2: Export shared cover helpers and build `xhs-cover.js` (`1080×1440` 3:4)

**Files:**
- Modify: `scripts/syndicate/src/wechat-cover.js` (add `export` keyword only on existing helpers; zero behavior change)
- Create: `scripts/syndicate/src/xhs-cover.js`
- Test: `scripts/syndicate/tests/xhs-cover.test.js`

**Interfaces:**
- Consumes: `THEME_RULES`, `GRADIENT_PALETTES`, `appendNoTextConstraint`, `deriveCoverSeed`, `readImageAsDataUrl`, `detectMime`, `isPngBuffer`, `readCachedBg`, `MFLUX_MODEL` from `./wechat-cover.js`; `WECHAT_COVER_PROVIDERS`, `WECHAT_DEFAULT_AUTHOR` from `./args.js`; `renderCoverOverlayToPng` from `./chrome-cdp.js`.
- Produces (from `scripts/syndicate/src/xhs-cover.js`):
  - `XHS_COVER_WIDTH = 1080`, `XHS_COVER_HEIGHT = 1440`, `XHS_COVER_RENDER_VERSION = '1'`, `XHS_MFLUX_BG_WIDTH = 768`, `XHS_MFLUX_BG_HEIGHT = 1024`
  - `buildXhsCoverPrompt({ title, digest, tags, categories, customPrompt }): string`
  - `buildXhsGradientCoverSvg({ title, category, seed }): string`
  - `buildXhsCoverOverlayHtml({ title, subtitle, category, brand, bgDataUrl }): string`
  - `generateXhsCover({ outDir, source, title, subtitle, digest, tags, categories, coverPath, coverBgPath, coverPrompt, provider, regenCover, root, run, renderOverlay }): Promise<{ coverPng, coverFile, bgFile, resolvedProvider, prompt, seed, warning }>`

- [ ] **Step 1: Write failing tests in `scripts/syndicate/tests/xhs-cover.test.js`**

Tests covering:
- `buildXhsCoverPrompt` matches `THEME_RULES`, includes `vertical 3:4`, `upper half`, and `no text, no letters, no watermark, no logo`, and contains **neither** `wide cinematic` nor `left for layout balance`.
- `buildXhsCoverPrompt` preserves `customPrompt` and appends the no-text constraint.
- `buildXhsCoverOverlayHtml` uses `1080px` × `1440px`, escapes HTML in `title`, `subtitle`, and `category`, and renders `subtitle` only when non-empty.
- `generateXhsCover` 4-tier priority:
  1. `coverPath` → `resolvedProvider: 'custom'`, `bgFile: null`, `renderOverlay` called with `{ width: 1080, height: 1440, scale: 1 }`;
  2. `coverBgPath` → `resolvedProvider: 'cover-bg'`, overlay contains escaped `title`/`subtitle`;
  3. `provider: 'mflux'` (mocked `run`) → invokes `scripts/uv-run.sh` with `--group wechat-cover`, `--width 768`, `--height 1024`, caches `cover-bg.png` + `cover-bg.json`, skips `run` on cache hit, re-runs when `regenCover: true`;
  4. `provider: 'gradient'` and `provider: 'auto'` when `run` throws → `resolvedProvider: 'gradient'`, `warning` non-null on fallback.
- Invalid `provider` throws.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test scripts/syndicate/tests/xhs-cover.test.js`
Expected: FAIL (`xhs-cover.js` does not exist).

- [ ] **Step 3: Export helpers in `wechat-cover.js` and implement `scripts/syndicate/src/xhs-cover.js`**

- In `scripts/syndicate/src/wechat-cover.js`, export `THEME_RULES`, `GRADIENT_PALETTES`, `appendNoTextConstraint`, `deriveCoverSeed`, `readImageAsDataUrl`, `detectMime`, `isPngBuffer`, `readCachedBg` (no logic edits).
- In `scripts/syndicate/src/xhs-cover.js`:
  - `buildXhsCoverPrompt`: reuse `THEME_RULES` matching logic, prefix with `vertical 3:4 editorial technology illustration backdrop, ${scene}, deep slate navy palette, generous calm negative space at the upper half for title balance, shallow depth of field, high contrast subtle lighting`.
  - `buildXhsCoverOverlayHtml`: `1080×1440` vertical layout with top category pill, upper-middle adaptive large bold title (`title-short` / `title-medium` / `title-long`), optional bottom subtitle, and `主线程之外` brand badge over a vertical gradient scrim.
  - `buildXhsFitCoverHtml`: `1080×1440` `object-fit: cover` without text overlay for `--cover`.
  - `buildXhsGradientCoverSvg`: `1080×1440` deterministic geometric vertical SVG using `GRADIENT_PALETTES`.
  - `generateXhsCover`: mirrors `generateWechatCover` using `XHS_MFLUX_BG_WIDTH = 768`, `XHS_MFLUX_BG_HEIGHT = 1024`, `XHS_COVER_RENDER_VERSION`, writing `cover.png`, `cover-bg.png`, `cover-bg.json`.

- [ ] **Step 4: Run `xhs-cover` and `wechat-cover` tests**

Run: `node --test scripts/syndicate/tests/xhs-cover.test.js scripts/syndicate/tests/wechat-cover.test.js`
Expected: PASS for both.

- [ ] **Step 5: Commit**

```bash
git add scripts/syndicate/src/wechat-cover.js scripts/syndicate/src/xhs-cover.js scripts/syndicate/tests/xhs-cover.test.js
git commit -m "feat(syndicate): add 3:4 xhs cover pipeline reusing mflux helpers"
```

---

### Task 3: Build `xhs-publish.js` (preview cache verifier, key diff, state machine)

**Files:**
- Create: `scripts/syndicate/src/xhs-publish.js`
- Test: `scripts/syndicate/tests/xhs-publish.test.js`

**Interfaces:**
- Consumes: `CliError`, `parseXhsDraftUuid` from `./args.js`; `listEntries`, `saveEntry` from `./manifest.js`.
- Produces:
  - `extractNewDraftUuid(beforeKeys: string[], afterKeys: string[]): string` (diffs unique new key, splits trailing `:<uuid>`, validates with `parseXhsDraftUuid`; throws `CliError` when `0` or `>1` new keys or malformed)
  - `verifyXhsPreviewCache({ preview, previewDir, expectedSourceHash }): Promise<{ coverFile, previewedOutputHash, wechatUrl, keepStyle, font, theme, title }>` (checks confinement inside `realpath(previewDir)`, `source_hash`, `previewed_output_hash`, `cover_sha256`, and valid public `https://mp.weixin.qq.com/s/...` `wechat_url`)
  - `runXhsOperation({ dir, entry, client, action, bundle, previewHash, remoteId }): Promise<object>` (`action: 'draft' | 'adopt'`)

- [ ] **Step 1: Write failing tests in `scripts/syndicate/tests/xhs-publish.test.js`**

Tests covering:
- `extractNewDraftUuid` extracts UUID from `['html-article:acct:aaa...']` → `['html-article:acct:aaa...', 'html-article:acct:429b31bc-1b9b-42b7-acb1-a189dfe92841']`.
- `extractNewDraftUuid` throws `CliError` on `0` new keys, `2` new keys, or key without valid UUID suffix.
- `verifyXhsPreviewCache` passes for valid `cover.png` + matching SHA-256 + matching `expectedSourceHash`; rejects tampered `cover.png`, missing `cover_sha256`, path traversal (`../cover.png`), mismatched `expectedSourceHash`, or `wechat_url` containing `token=`.
- `runXhsOperation` (`draft`): transitions `selected → creating → drafted`, persists `draft_id` (UUID), keeps `article_id: null` and `url: null`, records `output_hash: previewHash`.
- `runXhsOperation` (`draft`): when `client.importArticle` throws (or returns `0`/`2` new keys), leaves `phase: 'creating'`, `draft_id: null` and throws; subsequent `draft` call refuses to re-import until `adopt` resolves it.
- `runXhsOperation` (`draft`): when `entry.phase === 'drafted'` and `entry.draft_id` exists, refuses silent overwrite/re-import with `CliError`.
- `runXhsOperation` (`adopt`): validates UUID, rejects UUID already bound to another entry in `dir`, verifies `client.inspectDraft(uuid)` returns truthy, sets `phase: 'drafted'`, `draft_id: uuid`, `article_id: null`, `url: null`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test scripts/syndicate/tests/xhs-publish.test.js`
Expected: FAIL (`xhs-publish.js` not found).

- [ ] **Step 3: Implement `scripts/syndicate/src/xhs-publish.js`**

Follow `wechat-publish.js` conventions: `readConfinedFile` + `realpath` check for `cover_file`, atomic `saveEntry`, `article_id = null`, `url = null` strictly enforced on every write.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test scripts/syndicate/tests/xhs-publish.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/syndicate/src/xhs-publish.js scripts/syndicate/tests/xhs-publish.test.js
git commit -m "feat(syndicate): add xhs draft state machine and cache verifier"
```

---

### Task 4: Build `xhs-browser.js` Chrome CDP adapter

**Files:**
- Create: `scripts/syndicate/src/xhs-browser.js`
- Test: `scripts/syndicate/tests/xhs-browser.test.js`

**Interfaces:**
- Consumes: `createChromeSession` from `./chrome-cdp.js`; `CliError`, `parseXhsDraftUuid` from `./args.js`; `extractNewDraftUuid` from `./xhs-publish.js`.
- Produces:
  - `XHS_PUBLISH_URL = 'https://creator.xiaohongshu.com/publish/publish?source=official&from=tab_switch'`
  - `XHS_INDEXED_DB_NAME = 'new-article-drafts'`
  - `createXhsClient({ profileDir, sessionFactory, timeout, pollIntervalMs, sleep }): { ensureLoggedIn(), importArticle(bundle), inspectDraft(uuid), close() }`
  - `bundle` shape: `{ wechatUrl, title, coverFile, keepStyle, font, theme }`
  - `importArticle(bundle)` returns `{ draftId, title, imageCount, wordCount }`.

- [ ] **Step 1: Write failing tests in `scripts/syndicate/tests/xhs-browser.test.js`**

Use a fake CDP `session` object (mocking `openTab`, `navigate`, `evaluate`, `setFileInputFiles`, `close`) to assert:
- **Checkbox sync (Review Focus #1)**: When modal `保留原样式` starts unchecked and `bundle.keepStyle === true`, the script clicks it once; when it starts checked and `bundle.keepStyle === true`, it does **not** toggle it off. Same in reverse for `keepStyle === false`.
- **Login / risk-control detection**: When URL redirects to login or risk-control dialog text is detected, `ensureLoggedIn` throws/waits cleanly without clicking `一键排版`.
- **Full import sequence**: Reads `beforeKeys` from `new-article-drafts`, switches to `写长文`, opens `导入文章`, fills `bundle.wechatUrl`, sets `keep_style`, clicks `一键排版` **once** (no retry on timeout), waits for `[role=textbox][aria-label=长文正文]`, selects `字体-<font>` (and `配色-<theme>` only when `!bundle.keepStyle`), clicks `添加封面` and calls `setFileInputFiles` with `[bundle.coverFile]`, waits for all images `complete && naturalWidth > 0`, clicks `暂存离开`, reads `afterKeys`, and returns `{ draftId }` from `extractNewDraftUuid`.
- **Broken image guard (Review Focus #5)**: If an imported body image remains `!complete || naturalWidth === 0` after wait timeout, `importArticle` throws before clicking `暂存离开`.
- **Title override**: If `bundle.title` differs from the imported title input value, updates `[placeholder=输入标题]` with input/change events.
- **`inspectDraft(uuid)`**: Queries `new-article-drafts` for key ending `:${uuid}`, returns `{ uuid, updatedAt }` or `null`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test scripts/syndicate/tests/xhs-browser.test.js`
Expected: FAIL (`xhs-browser.js` not found).

- [ ] **Step 3: Implement `scripts/syndicate/src/xhs-browser.js`**

Keep DOM expressions cleanly separated as small pure expression builders (easy to inspect and test), connect via `createChromeSession({ profileDir, headless: false })`, guard `XHS_PUBLISH_URL` login & `验证码`/`操作频繁` risk banners, never retry clicking `一键排版`, and never log cookies/tokens.

- [ ] **Step 4: Run tests to verify they pass**

Run: `node --test scripts/syndicate/tests/xhs-browser.test.js`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/syndicate/src/xhs-browser.js scripts/syndicate/tests/xhs-browser.test.js
git commit -m "feat(syndicate): add xhs Chrome CDP browser adapter"
```

---

### Task 5: Wire `--platform xhs` into `cli.js` and verify full suite

**Files:**
- Modify: `scripts/syndicate/src/cli.js`
- Test: `scripts/syndicate/tests/cli.test.js`

**Interfaces:**
- Consumes: Task 1–4 exports (`XHS_DEFAULT_FONT`, `XHS_DEFAULT_THEME`, `parseXhsDraftUuid`, `xhsOverridesFromFlags`, `validateXhsOverrides`, `generateXhsCover`, `verifyXhsPreviewCache`, `runXhsOperation`, `createXhsClient`).
- Produces (exported from `cli.js` for tests): `xhsChromeProfileDir`, `xhsSourceHash`, updated `previewDir`, `validateSchema`, `statusCheck`, and CLI commands:
  - `select <path> --platform xhs [...]`
  - `preview <path> --platform xhs [--cover-provider auto|mflux|gradient] [--regen-cover]`
  - `draft <path> --platform xhs`
  - `adopt <path> <uuid> --platform xhs`
  - `publish <path> --platform xhs` (dry-run only)
  - `status --platform xhs [--check]` (online is local-only)

- [ ] **Step 1: Write failing tests in `scripts/syndicate/tests/cli.test.js`**

Tests covering:
- `validateSchema(entry, 'xhs')`: accepts `selected`, `creating`, `drafted` with valid lowercase UUID `draft_id`, `article_id: null`, `url: null`.
- `validateSchema(entry, 'xhs')`: rejects `phase: 'published'`, non-null `article_id`, non-null `url`, and non-UUID `draft_id`.
- `previewDir('xhs', 'synd-11112222')` returns `.cache/syndicate/xhs/synd-11112222`; `xhsChromeProfileDir` returns `.cache/syndicate/xhs/chrome-profile`.
- `statusCheck('xhs', ...)` passes on empty dir and detects duplicate `draft_id` UUIDs and non-null `url`.
- `verifyXhsPreviewCache` integration check: refuses missing `preview.json` or changed `wechat_url`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `node --test scripts/syndicate/tests/cli.test.js`
Expected: FAIL.

- [ ] **Step 3: Wire `xhs` routes into `scripts/syndicate/src/cli.js`**

- Constants: `XHS_PHASES = new Set(['selected', 'creating', 'drafted'])`, `xhsChromeProfileDir = path.join(CACHE_DIR, 'xhs', 'chrome-profile')`, `previewDir('xhs', id) = path.join(CACHE_DIR, 'xhs', id)`.
- Helper `requirePublishedWechatEntry(source)`: reads `state/wechat/*.json`, asserts matching `source` has `phase === 'published'`, pure numeric `article_id`, and clean `https://mp.weixin.qq.com/s/...` `url` without `token=`.
- `select`: enforces `isPublishedArticle` + `requirePublishedWechatEntry`, applies `sanitizeCorporate` to `ugreen-notes/` overrides, validates with `validateXhsOverrides`.
- `preview`: exports Hugo metadata (title, description, tags, categories), sanitizes corporate fields, computes `xhsSourceHash({ article, wechatUrl, wechatArticleId, overrides, coverRenderVersion })`, runs `generateXhsCover` (`1080×1440`), writes `.cache/syndicate/xhs/<id>/preview.json`.
- `draft`: reads `preview.json`, calls `verifyXhsPreviewCache` against current `xhsSourceHash`, launches `createXhsClient({ profileDir: xhsChromeProfileDir })`, runs `runXhsOperation({ action: 'draft', ... })`.
- `adopt`: validates `<uuid>` with `parseXhsDraftUuid`, launches `createXhsClient`, runs `runXhsOperation({ action: 'adopt', remoteId: uuid })`.
- `publish`: prints dry-run summary pointing users to `draft --platform xhs`.
- `statusOnline('xhs')`: local-only listing (`id`, `phase`, `source`, `draft_id`), does **not** launch Chrome.
- `statusCheck('xhs')`: checks `validateSchema`, `draft_id` uniqueness, source eligibility, git cleanliness.
- Update usage string to include `xhs`.

- [ ] **Step 4: Run the full syndicate test suite**

Run: `npm --prefix scripts/syndicate test`
Expected: ALL tests pass (0 failures).

- [ ] **Step 5: Commit**

```bash
git add scripts/syndicate/src/cli.js scripts/syndicate/tests/cli.test.js
git commit -m "feat(syndicate): wire xhs platform into CLI and schema validation"
```

---

## Self-Review Check

- **Spec coverage:** §1–§2 (`--platform xhs`, draft-only, no auto-publish, local-only online `status`, no credentials in Git) → Tasks 1, 3, 4, 5. §4 (`args.js`, `xhs-cover.js`, `xhs-browser.js`, `xhs-publish.js`, `cli.js`) → Tasks 1–5. §5 (CLI flags, `requirePublishedWechatEntry`, `adopt`, `status --check`) → Tasks 1, 5. §6 (`1080×1440` vertical `mflux` cover + overlay) → Task 2. §7 (unit tests) → Tasks 1–5.
- **Type & interface consistency:** `parseXhsDraftUuid`, `generateXhsCover`, `extractNewDraftUuid`, `verifyXhsPreviewCache`, `runXhsOperation`, `createXhsClient`, `xhsChromeProfileDir`, `xhsSourceHash` match identically across every task.
- **Review Focus:** All 5 failure modes have explicit tests assigned in Tasks 3, 4, and 5.
- **Manual live verification (after Task 5):** Run `select` / `preview` / `draft` on 1–3 articles (including one `ugreen-notes` article with multi-line code blocks), verify custom `1080×1440` cover upload in the Chrome window, and inspect `最近草稿` before batching the remaining articles.
