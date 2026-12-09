# Zhihu Syndicate Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Extend the current CLI to prepare and verify Zhihu drafts, publish explicitly, and update the same article ID.

**Architecture:** Share Hugo page qualification, state IO and publication intent with the existing CLI. Produce deterministic article HTML and asset inputs in a local formatter, drive the Zhihu editor through a Safari MCP client, and handle unknown remote results in a small state machine.

**Tech Stack:** Node 22+, Hugo, locked remark/GFM packages, macOS `safaridriver --mcp`.

**Spec:** [LastStand 知乎发布设计](../specs/2026-12-09-zhihu-syndicate-design.md)

## Global Constraints

- Manual selection of a production Hugo page on both platforms. Write operations use a current preview and explicit intent.
- Preserve the default Juejin command interface. CI only performs offline checks.
- Use the platform login UI. Persist no browser credentials. Keep new npm dependencies out of the workspace.
- Limit one active publication per platform locally. Reconcile unknown outcomes on the same remote ID before allowing another submission.

## Review Focus

- Rate-limit responses and transport failures have distinct outcomes. A repeated command after an unknown result does not click Publish again.
- The browser validates the destination article ID, title, body and links after reload. A local paste or a transient success toast is insufficient.
- Footnotes and diagram assets influence preview verification. Relative images are read from the current Hugo build and changes invalidate the preview.
- A published `ugreen-notes` page is accepted on both platforms and its section and draft neighbors are rejected.
- The browser login requirement is explicit on an isolated Safari session. Familiar account state from another session is not assumed.

---

### Task 1. Render a Zhihu article

**Files:** `scripts/syndicate/src/zhihu-format.js`, `scripts/syndicate/tests/zhihu-format.test.js`.

**Interfaces:** `prepareZhihuArticle(markdown, {title, permalink, assetDir})` returns a promise of `{title, html, assets, warnings}`. Each asset carries a unique `marker` and either `{kind:'mermaid', source}` or `{kind:'image', filename, mime, base64}`. `writeZhihuPreview(article)` returns complete local HTML. `assetDir` is the site output root matching the configured base URL.

- [x] Test real shapes for tables, code blocks, repeated GFM references, Mermaid and video. Cover local image byte changes and unsafe raw input.
- [x] Run `node --test scripts/syndicate/tests/zhihu-format.test.js` and observe failing assertions.
- [x] Implement conversion with the locked Markdown/GFM parser. Resolve production links, preserve repeated footnote identity and validate media inputs.
- [x] Run the formatter tests and report any context the browser still must validate.

### Task 2. Drive Safari MCP and the Zhihu editor

**Files:** `scripts/syndicate/src/zhihu-browser.js`, `scripts/syndicate/tests/zhihu-browser.test.js`, any narrowly scoped browser-side functions under `scripts/syndicate/src/`.

**Interfaces:** `createZhihuClient({cwd})` returns an object with async `createDraft(title)`, `writeDraft(id, article, {update})`, `publish(id, article, {update})`, `inspect(id, {publicOnly})`, `matches(snapshot, article)` and `close()`. `createDraft` returns the ID string as soon as the browser assigns it. `inspect` returns `{id,url,published,owned,title,links,fingerprint,...}` or `null` for a confirmed missing public article. `matches` returns a boolean. Use error code `ZHIHU_RATE_LIMIT` for an explicit rate-limit rejection.

- [x] Test MCP JSON-RPC behavior using a fake transport and cover browser state projections and error classification.
- [x] Run `node --test scripts/syndicate/tests/zhihu-browser.test.js` and observe the contract failure before implementation.
- [x] Implement documented Safari MCP tool calls. Wait for browser login and visible editor, upload rendered media, and verify the actual remote document after writing or publishing.
- [x] Run the browser unit tests. Any live smoke is read-only unless independently authorized.

### Task 3. Wire the CLI and publication state

**Files:** `scripts/syndicate/src/args.js`, `cli.js`, `export.js`, `zhihu-publish.js`, related tests, `README.md`, `.github/workflows/deploy.yml`, workspace dependency classification if needed.

**Interfaces:** CLI commands `select`, `preview`, `draft`, `publish`, `status`, `adopt` from the spec. `runZhihuOperation({entry,dir,client,article,action,sourceUrl,...})` uses the established JSON manifest schema and returns the persisted state. Trigger real Juejin update with the existing `--update` flag.

- [x] Test shared input qualification, explicit update routing and stale previews. Inject a fake browser to cover draft reuse, publish and same-ID update, a rate-limit rejection, adoption and unknown-result reconciliation.
- [x] Run `node --test scripts/syndicate/tests/*.test.js` and confirm the new assertions fail for the intended reasons.
- [x] Implement platform dispatch, locked state transitions, and safe reuse of the existing Hugo export. Align README and the CI checks with the executable behavior.
- [x] Run `npm test`, both offline `status --check` commands, a Zhihu preview of a published green-work note and the real multimedia fixtures, and `git diff --check`.

## Verification record

- `npm test` passed across 173 workspace tests. Both platform state checks and the Hugo production build passed.
- Real Hugo previews covered `gitlab-kmp-build` on both platforms, then the keyboard article and subtitle SDK article on Zhihu. Real Safari rendered all four Mermaid diagrams from the keyboard article into PNGs.
- The independent Safari adapter read the existing public article and matched its body, table and original links against freshly generated Hugo content. The first additional draft or public submit using the standalone CLI belongs to the selected publishing batch.
