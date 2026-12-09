# 对外发布工具设计（掘金优先）

- 日期：2026-12-09
- 状态：设计 v3.1；三复审后结论为 **Blocked for implementation**，仅条件放行 spike；spike 结论写回后出 v4 才能进入实现
- 修订说明：v1「draft:false 全发 + CI 自动同步」推翻；v2 修正发布范围与 CI 凭证；v3 改由 Hugo 展开短代码、收窄范围；v3.1 按 Gemini 第三轮复审修正事实错误、补齐 P0/P1 门禁与 spike 清单。

## 1. 背景与目标

LastStand（Hugo + PaperMod，GitHub Pages，子路径 `/LastStand/`）的 Markdown 在本站能正确渲染，掘金不一定。目标：建一套**本地真发、CI 只离线检查**的工具，第一版只支持掘金，只服务少量显式选入的文章。

原则：**显式选入、首次人工 preview、Hugo 展开短代码、状态机 + 远端核对保证幂等、凭证只在本地、YAGNI**。

## 2. 仓库事实（已用准确方法核实）

- front matter（按文件首行）：**TOML `+++` 624 篇，YAML `---` 144 篇**，合计 768。Hugo 导出会自行解析，工具不自己解析 front matter。
- `{{< relref >}}` **1119 次**（主要在 frontend/interview 批量导入内容，大概率不外发）；`{{< ref >}}` 4 次；`{{< video >}}` 1 次、`{{< youtube >}}` 3 次；`{{< details >}}` 9 处；转义写法 0 次。
- `ugreen-notes/` 已发布 22 条：19 篇无 `draft` 字段 + 2 篇 `draft: false` + 1 个 `_index.md`。必须按**路径前缀 `content/posts/ugreen-notes/**`** 排除，不能按「缺 draft」过滤。
- `hugo list published` 输出含 90 个 section + 562 个 page，permalink 为绝对地址，大量 relref 指向 `_index.md` 栏目页。**发布候选只取 page，排除 section**；permalink 映射表须包含栏目页。
- 5 篇真实候选的构造（v3 曾写错目录名，已更正）：
  - `ios-keyboard-webkit-microphone-boundary/**`：70 处 GFM 脚注 `[^...]`、正文顶部 2 行原始 HTML（`<link>`/`<script>` 引用 footnotes 资源）、4 个 mermaid、2 处引用式链接
  - `swift-on-android/**`：2 处 `{{< ref >}}`，与 subtitle-sdk **互相引用**
  - `swift-android-subtitle-sdk/**`：2 处 `{{< ref >}}` + 1 处 `{{< video src="captions.mp4" >}}`、7 处指向非图片 Page Bundle 附件的相对链接（`captions.mp4`、`expected.srt`、`hls-vod.zip`）
  - `ios-app-traffic-capture-postmortem/**`：无特殊元素
  - `ElectronSwiftTRTCAddon/**`（目录名大小写以此为准）：43KB 长文 + 6 个 mermaid
  - `details`/KaTeX `{linenos=...}` 在这 5 篇中均为 0 次，第一版不实现。

## 3. 架构

根目录不建 workspace（YAGNI）。`scripts/syndicate/` 一个 `package.json`，`engines` + `.nvmrc` 钉死 Node（本机 v26.14.0，CI 用 LTS）。依赖精确锁版本（去掉 `^`/`~`），`npm ci --ignore-scripts`。

```
scripts/syndicate/
├── package.json / .nvmrc / package-lock.json
├── hugo-export.toml        # overlay：自定义输出格式，绝不写进 hugo.toml 主配置
├── src/{collect,export,transform,manifest,publish,cli}.mjs
├── tests/                  # 转换单测 + 状态机（假适配层 + 崩溃注入）
├── state/juejin/<id>.json  # 稳定 ID 命名，提交进仓库
└── (产物/锁在 .cache/syndicate/，gitignore)
```

## 4. 短代码与转换（管线定死）

**管线二选一已定**：`.RenderShortcodes` 展开短代码 → remark 处理纯 Markdown → 输出。**不用 `.Content`（已渲染 HTML）+ turndown**，因为会丢失链接语义；文档里删掉 turndown。

**Hugo 导出用 overlay 配置 + 独立输出目录**，绝不写进主 `hugo.toml`：生产 `hugo --minify` 若带上自定义输出格式，会把全部 562 篇的 `.syndicate.json` 发布到 GitHub Pages。导出命令形如：

```
hugo --config hugo.toml,scripts/syndicate/hugo-export.toml -d .cache/syndicate/hugo-out
```

**spike 必须验证的结构性陷阱**：
- `ref` 在自定义 JSON 输出格式下可能解析到 `syndicate.json` URL 而非 HTML permalink；`isPlainText=true` 调用 HTML 短代码模板（`video.html`/`details.html`）可能构建失败。若 `page` 级输出格式有这些问题，改用「home 单索引 JSON 模板」读取目标页 `.Permalink` + `.RenderShortcodes`（参考仓库现有 `layouts/index.json`）。
- `{{< video src="captions.mp4" >}}` 展开后要无 HTML 残留地降级为 Markdown 链接。
- 本站增强型 `<link>`/`<script>`（footnotes 资源）走**剥离白名单**，不能「原始 HTML 一律报错」，否则键盘文章第一步就失败。
- 键盘文章 70 个脚注、Electron 43KB+6 mermaid 的真实渲染效果要私有草稿实测。

**转换规则（针对真实候选）**：
- 所有站内文章链接（含互链的 swift-on-android ↔ subtitle-sdk）**一律回链 LastStand 原文 permalink**，不改掘金链接——避免循环重发依赖。
- 非图片 Page Bundle 附件相对链接（`captions.mp4`/`expected.srt`/`hls-vod.zip`）→ 改写为本站绝对 URL，不走图片上传 CDN。
- 图片：上传前算 hash；`images` 存「本地 sha → CDN 地址」映射，每成功一张原子落盘。
- 掘金分类固定枚举、标签需平台 ID：显式映射表 + `overrides`；摘要 `overrides.brief`（5 篇候选摘要来源不一，Electron 两者皆无，需定 fallback/报错策略）。
- 未知短代码 / 非白名单原始 HTML：报错，不静默透传。

## 5. 选入、主键、状态文件

- `select <path>`：生成**短随机 ID**（`synd-<8位hex>`/ULID，避免自增撞号），写状态文件 `phase=selected`；`source` 取 `hugo list published` 的**精确路径**（macOS 大小写不敏感、CI 敏感）；按路径前缀检查排除列表。
- `publish <path> [--yes]`：默认 dry-run；`--yes` 才真发；检查排除列表、文章仍在 `hugo list published` 的 page 中（防止回退 draft 后被推）、首次 preview 门槛（`previewed_output_hash` 放 `.cache/`，不进 Git 跟踪的状态文件）。
- 主键 = 状态文件名稳定 ID；`source` 为指针；校验无两个条目指向同一 `source`。无 `rebind` 命令（第一版），改路径视为孤儿。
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

- `output_hash` = 上传前正文 + **按路径排序的引用图片/封面 local_sha256 列表**一起哈希（解决原地改图盲区），驱动是否重发。
- `remote_content_hash` = 替换 CDN 链接后实际发给掘金（或刚发完回读）的规范化正文 hash，**专用于漂移检测**——与 `output_hash` 分开，否则含图文章必然误报。
- 远端异步状态（审核中/驳回）**不写进 Git 跟踪的 `phase`**，`status` 时实时查询展示。
- 原子写 + 锁文件放 `.cache/syndicate/juejin.lock`（不进 Git 目录，避免未提交告警）。

## 6. 状态机与幂等

```
selected
 → 写前落盘 phase=creating + nonce
 → 远端核对（凭 nonce 匹配草稿/文章；能力待 spike）
 → draft create → 落盘 draft_id / drafted
 → 写前落盘 phase=publishing
 → article publish → 落盘 article_id/url/published + remote_content_hash
更新链：published → updating → draft update → republishing → article publish → published
（pending_output_hash / pending_meta_hash 记录目标，失败时不丢）
```

- 只有幂等操作可重试；新建超时必须凭 nonce 远端核对，绝不盲重试。
- 非幂等能力强依赖第三方 CLI 5 项：结构化输出、草稿/文章分页列表、**正文回读**、可回读的 nonce 载体、审核态查询。**spike 必须逐项核验**；缺任一项时明确兜底（借用登录态自封装接口 / 裁减特性），写回文档。
- 每步远端写后立即原子落盘；多图逐张落盘；工具不自动 git commit，`status` 报未提交改动。
- 误发撤回：手动删掘金文章 + 状态文件回退，写进文档。

## 7. 命令接口

`npm run syndicate -- <command>`：

| 命令 | 作用 |
|---|---|
| `select <path>` | 显式选入，随机 ID + 状态文件，检查排除列表 |
| `preview <path>` | 转换 + 产物到 `.cache/`，记 `previewed_output_hash`，不写远端 |
| `publish <path> [--yes]` | 默认 dry-run；`--yes` 真发；检查排除列表/首次 preview 门槛 |
| `status` | 联网（需凭证）：状态 + 远端核对（未发/已发/待更新/审核中/驳回/孤儿/未提交） |
| `status --check` | **离线**（CI 用，无凭证）：schema、孤儿、重复 source、id 与文件名不符、命中排除列表、已回退 draft 则报错；「未发/待更新」绝不报错 |

第一版不做 `sync`。将来加需冷却时间与单次上限。

## 8. CI 与凭证

第一版 CI 只跑单测 + `status --check`（离线、无凭证、不调发布 API）。CI 同时钉死 Hugo（当前 deploy.yml 是 `latest`，本地 v0.171.2）和 Node（`.nvmrc` + `npm ci --ignore-scripts`）。

将来若需 CI 真发（单独设计 + 用户确认）：GitHub Environment + 人工审批 + 环境级 Secret；`::add-mask::`、`umask 077`、`if: always()` 清理；`concurrency` 组；版本钉死、Action 按 SHA 锁定。不建议自托管 runner。

## 9. 安全与供应链

- `@ganzhibin/juejin-cli` 第三方非官方 CLI：钉死版本、审源码、本地也 `--ignore-scripts`；非官方接口可能违反服务条款或封号，需用户知悉。
- 状态文件只放映射/hash，不放 CLI 输出、请求头、cookie。
- 首次发布必须本地 preview 人工看过；重试仅限幂等操作。

## 10. 测试

- 转换单测：5 篇真实候选切片快照（锁 remark 依赖精确版本，避免小版本升级翻转全部 output_hash）。
- 状态机：假掘金适配层 + **每步崩溃注入**，验证 nonce 恢复不重复发文。
- `status --check` 单测。

## 11. 实现前置 spike（条件放行，只验证不写正式代码）

按第三轮复审修订的 4 项清单执行：

1. **Hugo 导出验证**：用 `--config` overlay + `-d .cache/...` 确认不污染生产构建；对比「home 单索引 JSON 模板」与「page 自定义输出格式」，实测 swift-on-android ↔ subtitle-sdk 的 `{{< ref >}}` 是否为正确 HTML permalink、`{{< video >}}` 如何无 HTML 残留降级。
2. **掘金 CLI 硬能力核验 + 备选决策**：结构化输出、草稿/文章分页列表、正文回读、图片上传与更新、`article publish` 幂等性与 article_id 稳定性、审核态查询；实测 nonce 载体在创建/回读/发布后的留存；缺能力时定「借用登录态自封装接口」或「裁减特性」。
3. **掘金私有草稿实测**：键盘文章 70 脚注 + 中文标点 mermaid、Electron 43KB + 6 mermaid 的实际预览效果。
4. **v4 冻结门禁**：spike 结论写回文档，补齐 P0-3（图片/封面 sha 入 hash + remote_content_hash）与 P1（publishing + 更新态机 + 审核态剥离 + 逐图落盘 + 非自增 ID + 精确路径 + .lock 进 .cache + 站内链接统一回链 + 排除列表与 status --check 失败条件）后再进入实现。
