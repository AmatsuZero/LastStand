# 对外发布工具设计（掘金优先）

- 日期：2026-12-09
- 状态：**设计 v4，spike 全部完成，结论已冻结，可进入实现**
- 修订说明：v1「全发+CI自动同步」推翻；v2 修正范围/凭证；v3 改由 Hugo 展开短代码；v3.1 按 Gemini 复审补事实与门禁；**v4 把三轮 spike 的实测结论写回，管线与转换规则已定死**。

## 1. 目标与原则

LastStand（Hugo + PaperMod，GitHub Pages 子路径 `/LastStand/`）的 Markdown 在本站能渲染，掘金不一定。建一套**本地真发、CI 只离线检查**的工具，第一版只支持掘金，只服务显式选入的少量文章。

原则：显式选入、首次人工 preview、Hugo 展开短代码、状态机 + 远端核对幂等、凭证只在本地、YAGNI。

## 2. 仓库事实（已核实）

- front matter（文件首行）：TOML `+++` **624**，YAML `---` **144**，合计 768。Hugo 导出自行解析，工具不自己解析。
- `{{< relref >}}` **1119 次**（主要在 frontend/interview 批量导入内容，大概率不外发）；`{{< ref >}}` 4 次；`{{< video >}}` 1、`{{< youtube >}}` 3、`{{< details >}}` 9；转义写法 0 次。
- `ugreen-notes/` 已发布 22 条（19 篇无 draft + 2 篇 `draft:false` + 1 个 `_index.md`），按**路径前缀 `content/posts/ugreen-notes/**`** 排除。
- `hugo list published`：90 个 section + 562 个 page，permalink 绝对地址。**候选只取 page，排除 section**；permalink 映射含栏目页。
- 5 篇候选：`ios-keyboard-webkit-microphone-boundary`（70 脚注 + 2 行原始 HTML + 4 mermaid）、`swift-on-android` 与 `swift-android-subtitle-sdk`（互链，后者含 `video` 短代码 + 7 处非图片附件相对链接）、`ios-app-traffic-capture-postmortem`（无特殊元素）、`ElectronSwiftTRTCAddon`（43KB + 6 mermaid，目录名大小写以此为准）。
- `details`/KaTeX `{linenos=...}` 在这 5 篇中 0 次，第一版不实现。

## 3. 架构

根目录建 **npm workspace**：根 `package.json` 声明 `workspaces: ["scripts/syndicate"]`，根 `package-lock.json` 统一锁所有依赖，`node_modules` 提升到根；`.nvmrc` 在根。后续新增 Node 工具只需在 workspaces 加一个子包 `package.json`，不用各自维护 lockfile/node_modules。依赖精确锁版本（无 `^`/`~`），`npm ci --ignore-scripts`。

```
package.json / package-lock.json / .nvmrc   # 根 workspace
scripts/syndicate/
├── package.json            # workspace 子包，仅声明自身依赖
├── hugo-export.toml        # overlay，绝不写进主 hugo.toml
├── src/{collect,export,transform,manifest,publish,cli}.mjs
├── tests/                  # 转换单测 + 状态机（假适配层 + 崩溃注入）
├── state/juejin/<id>.json  # 稳定 ID 命名，提交进仓库
└── (产物/锁在 .cache/syndicate/，gitignore)
```

## 4. 转换管线（spike 定死）

**管线**：Hugo `.RenderShortcodes` 导出 Markdown → 剥离白名单 HTML → mermaid 边标签标点修复 → 加回链 → 掘金 CLI。**不用 `.Content` + turndown**。

### 4.1 导出（Spike 1 结论）

home 单索引 JSON 模板 + overlay 配置 + 独立输出目录：

```
hugo --config hugo.toml,scripts/syndicate/hugo-export.toml -d .cache/syndicate/hugo-out
```

- 模板形如 `layouts/index.spike.json`（spike 时临时放仓库，实现时纳入工具目录并由命令拼装），遍历 `site.RegularPages`，对选入文章输出：
  - `page.RenderShortcodes` → **展开短代码但保留原始 Markdown 的产物**（实测：mermaid 的 `H["..."]` 原样保留、脚注 `[^label]` 保留、4 个 ```mermaid 围栏完整）
  - `page.Permalink` → 绝对链接
  - 页面资源清单
- **不用 `.Content`**：它是渲染后的 HTML。spike 证明 `.Content` + turndown 会把 `H["..."]` 转义成 `H\["..."]`，破坏 mermaid 语法。
- **不写进主 `hugo.toml`**：否则生产 `hugo --minify` 会把全部 562 篇的 `.syndicate.json` 发布到 GitHub Pages。
- `{{< ref >}}` 实测解析成正确 HTML permalink（读 `.Permalink`，不是 page 级输出格式），复审担心的 `syndicate.json` URL 未发生。
- `{{< video src="captions.mp4" >}}` 在 `.RenderShortcodes` 里展开为视频引用；资源相对路径由 Hugo 带出。

### 4.2 转换规则（Spike 3 实测）

| 元素 | 处理 |
|---|---|
| 原始 `<link>`/`<script>`（footnotes 资源） | 剥离白名单（实测 2 行），不能"原始 HTML 一律报错"，否则键盘文章第一步就失败 |
| GFM 脚注 `[^label]` + 定义 | 实测 `.RenderShortcodes` 保留 41 处引用 + 29 条定义，掘金官方支持 Footnotes，原样透传 |
| mermaid 块 | 4 个 ```mermaid 围栏完整保留；**边标签 `|...|` 内的全角标点 `：`/`、`/`，` 必须替换成半角或空格**（见 4.3） |
| 站内文章链接（含 swift 两篇互链） | 一律指向 LastStand 原文 permalink，不改掘金链接，避免循环重发依赖 |
| 非图片 Page Bundle 附件相对链接（`captions.mp4`/`expected.srt`/`hls-vod.zip`） | 改写为本站绝对 URL，不走图片上传 CDN |
| 未知短代码 / 非白名单原始 HTML | 报错，不静默透传 |
| 分类/标签 | 掘金分类固定枚举（iOS=`6809635626661445640`）、标签需平台 ID，显式映射表 + `overrides`；`--brief` 实测需 50–100 字，短了/超了都报错 |
| 摘要来源 | 5 篇候选不一（Electron 两者皆无），`overrides.brief` 兜底 |

产物放 `.cache/syndicate/<id>/`（gitignore），不改原文。每条规则配单测，fixture 用真实文章切片。

### 4.3 mermaid 边标签标点修复（spike 决定性结论）

掘金 mermaid 对**边标签 `|...|` 里的中文标点**解析失败，失败时整块消失（不是显示代码）。经 4 轮对照测试定位：

| 测试 | 结果 |
|---|---|
| 边标签含 `：` 和 `、`（原文） | ❌ |
| 只把 `：`→半角（`、` 仍在） | ❌ |
| 边标签去掉所有斜杠/标点、保留中文 | ✅ |
| 标签纯 ASCII | ✅ |
| 去掉边标签文字 `|...|`、节点标签保留全角斜杠 | ✅ |
| `：`→半角 + `、`→空格（节点标签全角斜杠原样） | ✅ |

**规则**：只在 mermaid 块内，把边标签 `|...|` 中的全角冒号 `：`、顿号 `、`、全角逗号 `，` 替换为半角/空格；节点标签 `["..."]` 里的全角斜杠 `／` 等原样保留（实测无问题）。

## 5. 掘金 CLI 能力（Spike 2 结论，实测）

`@ganzhibin/juejin-cli` v0.2.8，复审担心的 5 项能力**全部具备**：

1. `--json` 结构化输出
2. `draft list` / `article list` 分页列表
3. **正文回读**：`draft get <id>`、`article get <id> --format markdown`（读 `mark_content`）
4. nonce 载体：正文可回读，可嵌标记核对
5. 审核态：SDK 有 `audit_status` 字段

草稿/文章 ID 关系：`ArticleInfo` 同时含 `article_id` 与 `draft_id`，`Draft.id` ↔ `ArticleInfo.draft_id`；`article publish --draft <id>` 入参 draft_id、返回 article_id。CLI **无删除草稿命令**（验证草稿需网页手动删）。

登录：`auth setup`（装 Chromium）+ `auth login`（浏览器登录），或 `auth import --file` 导入 Playwright cookies/storageState（需 `sessionid`/`sessionid_ss`）。

## 6. 选入、主键、状态文件

- `select <path>`：短随机 ID（`synd-<8位hex>`），状态文件 `phase=selected`；`source` 取 `hugo list published` 精确路径（macOS 不敏感/CI 敏感），按路径前缀查排除列表。
- `publish <path> [--yes]`：默认 dry-run；`--yes` 才真发；检查排除列表、文章仍是 page、首次 preview 门槛（`previewed_output_hash` 放 `.cache/`，不进 Git）。
- 主键 = 文件名稳定 ID，`source` 为指针；校验无两个条目指向同一 source。
- 状态文件（固定键序、结尾换行、原子写 `fsync(tmp)→rename→fsync(dir)`）：

```json
{
  "version": 1, "id": "synd-a1b2c3d4", "source": "content/posts/.../index.md",
  "phase": "selected", "nonce": null,
  "draft_id": null, "article_id": null, "url": null,
  "output_hash": null, "meta_hash": null, "pending_output_hash": null,
  "remote_content_hash": null, "images": {}, "overrides": {}
}
```

- `output_hash` = 转换产物（上传图片前）+ 按路径排序的引用图片/封面 local_sha256 一起哈希（解决原地改图盲区），驱动是否重发。
- `remote_content_hash` = 替换 CDN 后实际发出/回读的规范化正文 hash，专用于漂移检测（与 output_hash 分开，否则含图文章必然误报）。
- 远端异步状态（审核中/驳回）不写进 Git 跟踪的 `phase`，`status` 时实时查询。
- 锁文件 `.cache/syndicate/juejin.lock`（不进 Git 目录）。

## 7. 状态机与幂等

```
selected
 → 落盘 phase=creating + nonce
 → 远端核对（凭 nonce，CLI 能力见第 5 节）
 → draft create → 落盘 draft_id/drafted
 → 落盘 phase=publishing
 → article publish → 落盘 article_id/url/published + remote_content_hash
更新：published → updating → draft update → republishing → article publish → published
```

- 只有幂等操作可重试；新建超时凭 nonce 远端核对，绝不盲重试。
- 每步远端写后立即原子落盘；多图逐张落盘 `images` 映射。
- 工具不自动 git commit；`status` 报未提交改动（防多机重复创建）。
- 误发撤回：网页手动删掘金文章 + 状态文件回退，写进文档。

## 8. 命令接口

`npm run syndicate -- <command>`：`select <path>` / `preview <path>` / `publish <path> [--yes]` / `status`（联网，需凭证）/ `status --check`（离线，CI 用）。第一版不做 `sync`。

`status --check` 失败条件：孤儿、重复 source、id 与文件名不符、命中排除列表、已回退 draft、schema 非法、转换报错。「未发/待更新」绝不报错。

## 9. CI 与凭证

第一版 CI 只跑单测 + `status --check`（离线、无凭证、不调发布 API）。CI 同时钉死 Hugo（deploy.yml 当前 `latest`，本地 v0.171.2）与 Node（`.nvmrc` + `npm ci --ignore-scripts`）。

将来若需 CI 真发（单独设计 + 用户确认）：GitHub Environment + 人工审批 + 环境级 Secret；`::add-mask::`、`umask 077`、`if: always()` 清理；`concurrency` 组；版本钉死、Action 按 SHA 锁定。不建议自托管 runner。

`@ganzhibin/juejin-cli` 是第三方非官方 CLI：钉死版本、审源码、本地也 `--ignore-scripts`；非官方接口可能违反服务条款或封号，需用户知悉。

## 10. 测试

- 转换单测：5 篇真实候选切片快照；**mermaid 边标签标点修复**单独成测（spike 6 个变体作为 fixture）。
- 状态机：假掘金适配层 + 每步崩溃注入，验证 nonce 恢复不重复发文。
- `status --check` 单测。依赖精确锁版本，防止 remark 小版本翻转 output_hash。

## 11. 待实现的前置确认（非阻塞，实现中处理）

- `article publish` 幂等性（同草稿发两次是否两篇）与 `article_id` 稳定性：spike 未真发文章（只建草稿），实现时首次真发前再确认，或 documented 为"只发一次、后续走 update"。
- 图片上传与更新行为（含重复上传）：实现时实测，落 `images` 映射。
- 脚注锚点跳转效果：用户预览确认脚注渲染为正文引用 + 文末列表（掘金支持 Footnotes），锚点跳转细节实现后如需要再调。
