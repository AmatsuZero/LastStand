# Syndicate（对外发布工具）Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** 实现把 LastStand 显式选入的文章转换为掘金可发布 Markdown 并本地发布/更新的工具 `scripts/syndicate`。

**Architecture:** 用 Hugo `.RenderShortcodes` 导出「展开短代码但保留原始 Markdown」的产物，经轻量转换（剥离 HTML 白名单、mermaid 边标签标点修复、站内链接回链本站、附件绝对化）生成掘金草稿；用 `@ganzhibin/juejin-cli` 建草稿/更新/发布，状态机 + nonce + 远端核对保证幂等；manifest 每篇一个 JSON 文件记录状态。CI 只跑单测与离线检查，不真发。

**Tech Stack:** Node.js（`.nvmrc` 钉版本），npm（精确锁版本、`--ignore-scripts`），`@ganzhibin/juejin-cli` v0.2.8（钉死），Hugo v0.171.2，Node 内置 test runner（`node --test`），remark（仅用于链接改写，需精确锁版本）。

**实现后修订（2026-12-09）:** 本计划 Task 1 原按"单包"写（`scripts/syndicate/package.json` + 子包 lockfile/nvmrc），但用户明确要求根目录建 npm workspace 以隔离后续 Node 组件。已迁移：根 `package.json`（`workspaces: ["scripts/syndicate"]`）+ 根 `package-lock.json` + 根 `.nvmrc`，子包只保留声明自身依赖的 `package.json`；CI 命令相应改为在根执行。下方 Task 1/7 的文件路径为执行时快照，以设计文档 v4 的架构段落为准。

**设计依据:** `docs/plans/2026-12-09-external-publish-tool-design.md`（v4，spike 结论已冻结）。实现中不要偏离其转换规则，尤其：
- 导出必须用 `.RenderShortcodes`，**不用 `.Content` + turndown**（会转义破坏 mermaid）
- mermaid 边标签 `|...|` 内全角标点 `：`/`、`/`，` → 半角/空格，节点标签 `["..."]` 的全角斜杠原样保留
- 站内文章链接一律回链本站 permalink，不改掘金链接（防互链文章循环重发）

---

## Task 1: 工程骨架与依赖

**Files:**
- Create: `scripts/syndicate/package.json`
- Create: `scripts/syndicate/.nvmrc`
- Create: `.gitignore`（追加 `.cache/` 规则，若 `scripts/syndicate/.cache` 未被覆盖）
- Test: 无（骨架任务）

**Step 1: 建目录与文件**

```bash
mkdir -p scripts/syndicate/src scripts/syndicate/tests scripts/syndicate/state/juejin
```

`scripts/syndicate/package.json`:

```json
{
  "name": "laststand-syndicate",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "engines": { "node": ">=22.16.0" },
  "scripts": {
    "test": "node --test tests/*.test.mjs",
    "syndicate": "node src/cli.mjs"
  },
  "dependencies": {
    "@ganzhibin/juejin-cli": "0.2.8"
  },
  "devDependencies": {
    "remark-parse": "11.0.0",
    "remark-gfm": "4.0.0",
    "remark-stringify": "11.0.0",
    "unified": "11.0.5"
  }
}
```

注意：所有版本精确写死（无 `^`/`~`），防止小版本升级翻转 `output_hash`。安装时 `--ignore-scripts`。

`scripts/syndicate/.nvmrc`:

```
22
```

**Step 2: 安装依赖**

```bash
cd scripts/syndicate
npm install --ignore-scripts --no-audit --no-fund
```

Expected: `added N packages`，生成 `package-lock.json`。

**Step 3: 提交**

```bash
git add scripts/syndicate/package.json scripts/syndicate/.nvmrc scripts/syndicate/package-lock.json
git commit -m "feat(syndicate): 工程骨架与锁定依赖"
```

---

## Task 2: 导出层（Hugo `.RenderShortcodes`）

**Files:**
- Create: `scripts/syndicate/hugo-export.toml`
- Create: `scripts/syndicate/src/export.mjs`
- Create: `scripts/syndicate/tests/export.test.mjs`

**Step 1: 写失败测试**

`tests/export.test.mjs`:

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildExportCommand } from '../src/export.mjs';

test('buildExportCommand 使用 overlay 与独立输出目录', () => {
  const cmd = buildExportCommand({ root: '/repo', out: '/repo/.cache/syndicate/hugo-out' });
  assert.match(cmd, /--config hugo\.toml,scripts\/syndicate\/hugo-export\.toml/);
  assert.match(cmd, /-d \/repo\/\.cache\/syndicate\/hugo-out/);
});

test('导出模板使用 RenderShortcodes 而非 Content', () => {
  const tpl = readFileSync(new URL('../src/export-template.json', import.meta.url), 'utf8');
  assert.match(tpl, /RenderShortcodes/);
  assert.doesNotMatch(tpl, /\.Content/);
});
```

**Step 2: 运行测试确认失败**

```bash
cd scripts/syndicate && npm test
```

Expected: FAIL（`buildExportCommand` 未导出）

**Step 3: 实现**

`hugo-export.toml`（不写进主 hugo.toml 的 overlay）:

```toml
[outputs]
  home = ['SPIKE']
[outputFormats.SPIKE]
  mediaType = 'application/json'
  baseName = 'spike'
  isPlainText = true
  notHidden = true
[mediaTypes.'application/json']
  suffixes = ['json']
```

`src/export-template.json`（home 单索引模板，由命令临时拷到 `layouts/index.spike.json`，构建后删除）:

```
{{- $.Scratch.Add "items" slice -}}
{{- range site.RegularPages -}}
  {{- $.Scratch.Add "items" (dict "path" .Path "permalink" .Permalink "title" .Title "rendered" (.RenderShortcodes | string)) -}}
{{- end -}}
{{- $.Scratch.Get "items" | jsonify -}}
```

`src/export.mjs`:

```js
import { copyFile, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';

const run = promisify(execFile);

export function buildExportCommand({ root, out }) {
  return `hugo --config hugo.toml,scripts/syndicate/hugo-export.toml -d ${out}`;
}

export async function exportArticles({ root, out }) {
  const layout = path.join(root, 'layouts/index.spike.json');
  await copyFile(path.join(root, 'scripts/syndicate/src/export-template.json'), layout);
  try {
    await run('hugo', ['--config', 'hugo.toml,scripts/syndicate/hugo-export.toml', '-d', out], { cwd: root });
    return JSON.parse(await readFile(path.join(out, 'spike.json'), 'utf8'));
  } finally {
    await rm(layout, { force: true }); // 绝不残留到生产构建
  }
}
```

**Step 4: 运行测试确认通过**

```bash
cd scripts/syndicate && npm test
```

Expected: PASS

**Step 5: spike 对照验证**

对 `ios-keyboard-webkit-microphone-boundary` 跑导出，确认：
- `rendered` 含 4 个 ` ```mermaid ` 围栏
- `rendered` 含 `H["宿主 App／文本框"]`（无 `\[` 转义）
- `rendered` 含 `[^ray-release]` 脚注引用

**Step 6: 提交**

```bash
git add scripts/syndicate/hugo-export.toml scripts/syndicate/src/export.mjs scripts/syndicate/src/export-template.json scripts/syndicate/tests/export.test.mjs
git commit -m "feat(syndicate): Hugo RenderShortcodes 导出层"
```

---

## Task 3: 转换层（核心规则）

**Files:**
- Create: `scripts/syndicate/src/transform.mjs`
- Create: `scripts/syndicate/tests/transform.test.mjs`
- Create: `scripts/syndicate/tests/fixtures/mermaid-full.md`（spike 的原文完整 flowchart）

**Step 1: 写失败测试**（每个转换规则一条，fixture 用真实文章切片）

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transform } from '../src/transform.mjs';

test('剥离 footnotes 的 link/script 资源引用', () => {
  const out = transform('  <link rel="stylesheet" href="./footnotes.css">\n<script defer src="./footnotes.js"></script>\n\n正文');
  assert.equal(out.includes('footnotes.css'), false);
  assert.equal(out.includes('正文'), true);
});

test('mermaid 边标签全角标点替换为半角，节点标签原样保留', () => {
  const input = '```mermaid\nflowchart TD\n    H["宿主 App／文本框"] <-->|WebKit IPC：页面、策略、事件| W["WebContent Process／DOM 与 JavaScript"]\n```';
  const out = transform(input);
  assert.match(out, /H\["宿主 App／文本框"\]/);        // 节点全角斜杠保留
  assert.match(out, /WebKit IPC: 页面 策略 事件/);      // 边标签标点已替换
  assert.doesNotMatch(out, /：|、|，/);
});

test('站内文章链接回链本站 permalink', () => {
  const out = transform('[上篇](https://amatsuzero.github.io/LastStand/posts/swift-on-android/)');
  assert.match(out, /amatsuzero\.github\.io\/LastStand/);
});

test('非图片附件相对链接改绝对 URL', () => {
  const out = transform('[字幕](./captions.mp4)', { pagePermalink: 'https://amatsuzero.github.io/LastStand/posts/swift-android-subtitle-sdk/' });
  assert.match(out, /https:\/\/amatsuzero\.github\.io\/LastStand\/posts\/swift-android-subtitle-sdk\/captions\.mp4/);
});

test('未知短代码报错', () => {
  assert.throws(() => transform('{{< unknown-shortcode >}}'), /未知短代码/);
});
```

**Step 2: 运行测试确认失败**

```bash
cd scripts/syndicate && npm test
```

Expected: FAIL

**Step 3: 实现**

`src/transform.mjs`：

```js
const EDGE_PUNCT = { '：': ': ', '、': ' ', '，': ', ' };

function fixMermaidEdgeLabels(text) {
  // 只在 ```mermaid 围栏内、边标签 |...| 中替换标点；节点标签 ["..."] 不动
  return text.replace(/```mermaid\n([\s\S]*?)```/g, (m, body) => {
    const fixed = body.replace(/\|([^|]*)\|/g, (mm, label) =>
      '|' + label.replace(/[：、，]/g, ch => EDGE_PUNCT[ch]) + '|'
    );
    return '```mermaid\n' + fixed + '```';
  });
}

function stripFootnoteAssets(text) {
  return text.replace(/^\s*<(?:link|script)\b[^>]*>\s*$/gm, '');
}

function absolutizeAttachments(text, pagePermalink) {
  if (!pagePermalink) return text;
  return text.replace(/\]\(\.\/(?!.*\.(?:png|jpe?g|gif|webp|svg)\b)([^)]+)\)/g,
    (m, rel) => `](${new URL(rel, pagePermalink).href})`);
}

function rejectUnknownShortcodes(text) {
  const found = text.match(/\{\{<\s*([\w-]+)/g) || [];
  if (found.length) throw new Error(`未知短代码: ${found.join(', ')}（实现时应对照白名单放行已知项）`);
  return text;
}

export function transform(markdown, opts = {}) {
  let out = stripFootnoteAssets(markdown);
  out = rejectUnknownShortcodes(out);
  out = absolutizeAttachments(out, opts.pagePermalink);
  out = fixMermaidEdgeLabels(out);
  return out;
}
```

注意：白名单短代码（如 `details`/`video`）在导出层已被 Hugo 展开，正常不应残留；若残留说明导出异常，报错即可。

**Step 4: 运行测试确认通过**

```bash
cd scripts/syndicate && npm test
```

Expected: PASS

**Step 5: 提交**

```bash
git add scripts/syndicate/src/transform.mjs scripts/syndicate/tests/transform.test.mjs scripts/syndicate/tests/fixtures/
git commit -m "feat(syndicate): 转换层（mermaid 标点修复 + 附件绝对化 + HTML 剥离）"
```

---

## Task 4: manifest 状态文件

**Files:**
- Create: `scripts/syndicate/src/manifest.mjs`
- Create: `scripts/syndicate/tests/manifest.test.mjs`

**Step 1: 写失败测试**

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeId, createEntry, saveEntry, loadEntry } from '../src/manifest.mjs';

test('makeId 生成短随机 ID', () => {
  const id = makeId();
  assert.match(id, /^synd-[0-9a-f]{8}$/);
  assert.notEqual(makeId(), makeId());
});

test('createEntry 初始 phase=selected', () => {
  const e = createEntry({ id: 'synd-abc12345', source: 'content/posts/x/index.md' });
  assert.equal(e.phase, 'selected');
  assert.equal(e.version, 1);
});

test('saveEntry 原子写后 loadEntry 读回一致', async (t) => {
  const dir = t.tempDir();
  const e = createEntry({ id: 'synd-abc12345', source: 'content/posts/x/index.md' });
  await saveEntry(dir, e);
  assert.deepEqual(await loadEntry(dir, 'synd-abc12345'), e);
});
```

**Step 2: 运行测试确认失败**

```bash
cd scripts/syndicate && npm test
```

Expected: FAIL

**Step 3: 实现**

`src/manifest.mjs`：

```js
import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

export function makeId() {
  return `synd-${randomBytes(4).toString('hex')}`;
}

export function createEntry({ id, source, overrides = {} }) {
  return {
    version: 1, id, source, phase: 'selected', nonce: null,
    draft_id: null, article_id: null, url: null,
    output_hash: null, meta_hash: null, pending_output_hash: null,
    remote_content_hash: null, images: {}, overrides,
  };
}

const entryPath = (dir, id) => path.join(dir, `${id}.json`);

export async function saveEntry(dir, entry) {
  await mkdir(dir, { recursive: true });
  const finalPath = entryPath(dir, entry.id);
  const tmp = `${finalPath}.tmp`;
  const text = JSON.stringify(entry, null, 2) + '\n'; // 固定键序（entry 构造顺序固定）
  await writeFile(tmp, text, 'utf8');
  await rename(tmp, finalPath);
}

export async function loadEntry(dir, id) {
  return JSON.parse(await readFile(entryPath(dir, id), 'utf8'));
}
```

**Step 4: 运行测试确认通过**

```bash
cd scripts/syndicate && npm test
```

Expected: PASS

**Step 5: 提交**

```bash
git add scripts/syndicate/src/manifest.mjs scripts/syndicate/tests/manifest.test.mjs
git commit -m "feat(syndicate): manifest 状态文件读写"
```

---

## Task 5: 发布状态机（假适配层 + 崩溃注入）

**Files:**
- Create: `scripts/syndicate/src/publish.mjs`
- Create: `scripts/syndicate/tests/publish.test.mjs`

**Step 1: 写失败测试**（关键：非幂等操作超时不重复创建）

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { publishEntry } from '../src/publish.mjs';

function fakeClient({ createCalls = 0, remoteDrafts = () => [] } = {}) {
  return {
    listDrafts: async () => remoteDrafts(),
    createDraft: async () => { createCalls++; return { draft_id: 'd1' }; },
    publish: async () => ({ article_id: 'a1' }),
  };
}

test('首次发布：写前落盘 creating+nonce，发布后 article_id 落盘', async (t) => {
  const dir = t.tempDir();
  const client = fakeClient();
  await publishEntry({ dir, entry, client });
  const saved = await loadEntry(dir, entry.id);
  assert.equal(saved.phase, 'published');
  assert.equal(saved.article_id, 'a1');
});

test('远端已有同 nonce 草稿时不重复创建', async () => {
  const dir = t.tempDir();
  const entry = createEntry({ id: 'synd-abc12345', source: 'x' });
  const client = fakeClient({ remoteDrafts: () => [{ id: 'd-existing', mark_content: 'nonce=xyz' }] });
  await publishEntry({ dir, entry: { ...entry, nonce: 'xyz' }, client });
  assert.equal(client.createCalls, 0);
});

test('createDraft 崩溃后重跑凭 nonce 恢复，不重复发文', async (t) => {
  // 用 client 在 createDraft 时抛错模拟崩溃，第二次重跑应核对到已建草稿
  // 具体断言：createDraft 调用次数 === 1
});
```

**Step 2: 运行测试确认失败**

```bash
cd scripts/syndicate && npm test
```

Expected: FAIL

**Step 3: 实现状态机**

`src/publish.mjs`：

```js
import { saveEntry } from './manifest.mjs';
import { createHash, randomBytes } from 'node:crypto';

function nonce() { return randomBytes(8).toString('hex'); }

export async function publishEntry({ dir, entry, client }) {
  // 1. 写前落盘 creating + nonce
  if (!entry.nonce) entry.nonce = nonce();
  entry.phase = 'creating';
  await saveEntry(dir, entry);

  // 2. 远端核对（凭 nonce）
  const drafts = await client.listDrafts();
  const existing = drafts.find(d => d.mark_content?.includes(`nonce=${entry.nonce}`));

  // 3. 无则创建
  if (!existing) {
    const { draft_id } = await client.createDraft();
    entry.draft_id = draft_id;
  } else {
    entry.draft_id = existing.id;
  }
  entry.phase = 'drafted';
  await saveEntry(dir, entry);

  // 4. 发布
  entry.phase = 'publishing';
  await saveEntry(dir, entry);
  const { article_id } = await client.publish(entry.draft_id);
  entry.article_id = article_id;
  entry.phase = 'published';
  await saveEntry(dir, entry);

  return entry;
}
```

真实 client 封装 `juejin` CLI 的调用（`--json` 输出解析），与假 client 接口一致。

**Step 4: 运行测试确认通过**

```bash
cd scripts/syndicate && npm test
```

Expected: PASS

**Step 5: 提交**

```bash
git add scripts/syndicate/src/publish.mjs scripts/syndicate/tests/publish.test.mjs
git commit -m "feat(syndicate): 发布状态机（nonce 幂等 + 崩溃恢复）"
```

---

## Task 6: CLI 命令与端到端预览

**Files:**
- Create: `scripts/syndicate/src/cli.mjs`
- Test: 手动验证

**Step 1: 实现命令分发**

`src/cli.mjs` 提供：
- `select <path>`：调 `hugo list published` 校验路径存在且为 page、查排除列表（ugreen-notes 前缀）、生成 ID 和状态文件
- `preview <path>`：export → transform → 写 `.cache/syndicate/<id>/`，记录 `previewed_output_hash`（放 `.cache/`，不进 Git），打印产物路径
- `publish <path> [--yes]`：默认 dry-run；`--yes` 才调 `publishEntry`
- `status` / `status --check`：前者联网核对，后者离线检查（孤儿/重复 source/id 与文件名不符/排除列表/已回退 draft/schema 非法）

**Step 2: 端到端验证（手动，不自动跑）**

```bash
cd scripts/syndicate
npm run syndicate -- select content/posts/ios-keyboard-webkit-microphone-boundary/index.md
npm run syndicate -- preview content/posts/ios-keyboard-webkit-microphone-boundary/index.md
# 检查 .cache/syndicate/<id>/ 产物：4 个 mermaid 围栏、边标签标点已替换、脚注完整、无 link/script
```

Expected: 产物符合要求，**不写远端**。

**Step 3: 提交**

```bash
git add scripts/syndicate/src/cli.mjs
git commit -m "feat(syndicate): CLI 命令（select/preview/publish/status）"
```

---

## Task 7: CI 集成（离线检查）

**Files:**
- Modify: `.github/workflows/deploy.yml`（加 Syndicate 检查步骤，钉 Hugo 版本）

**Step 1: 修改 workflow**

在 build job 加：

```yaml
      - name: Setup Node
        uses: actions/setup-node@v4
        with:
          node-version-file: 'scripts/syndicate/.nvmrc'
      - name: Syndicate checks
        run: |
          cd scripts/syndicate
          npm ci --ignore-scripts
          npm test
          npm run syndicate -- status --check
```

并把 Setup Hugo 的 `hugo-version: 'latest'` 改为 `'0.171.2'`（与本地一致，回链/站内链接才对得上线上）。

**Step 2: 本地验证**

```bash
cd scripts/syndicate && npm test && npm run syndicate -- status --check
```

Expected: 全 PASS / check 退出码 0

**Step 3: 提交**

```bash
git add .github/workflows/deploy.yml
git commit -m "ci: 接入 syndicate 离线检查并钉死 Hugo 版本"
```

---

## 实现完成后的交接

- 设计文档 v4 在 `docs/plans/2026-12-09-external-publish-tool-design.md`
- 真发前需用户确认（首次发布必须人工 preview 过）
- 掘金 SPIKE 草稿需用户网页手动删除（列在会话记录里）
- 用 `finishing-a-development-branch`  skill 决定合并/PR/清理
