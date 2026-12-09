# 对外发布工具设计（掘金优先）

- 日期：2026-12-09
- 状态：设计 v3，按两轮 claude-opus 复审修订，待 spike 验证后实现
- 修订说明：v1「draft:false 全发 + CI 自动同步」已推翻；v2 修正发布范围与 CI 凭证；v3 修正核心转换方案（改由 Hugo 展开短代码）、状态机、hash 模型、主键，并按 YAGNI 大幅收窄第一版范围。

## 1. 背景与目标

LastStand（Hugo + PaperMod，GitHub Pages，子路径 `/LastStand/`）的 Markdown 在本站能正确渲染，但掘金不一定能：Hugo 短代码、本地图片、mermaid、KaTeX、原始 HTML 等。

目标：建一套**本地真发、CI 只检查**的工具，第一版只支持掘金，且**只服务少量明确选入的文章**。

设计原则：**显式选入、首次人工 preview、语法树转换、状态机 + 远端核对保证幂等、凭证只在本地、YAGNI**。

## 2. 第一版范围（大幅收窄）

先选 **3–5 篇真实候选文章**（如 `ios-keyboard-webkit-microphone-boundary`、`swift-on-android`、`swift-android-subtitle-sdk`、`ios-app-traffic-capture-postmortem`、`electron-swifttrtcaddon`），**只实现它们用得到的转换规则**；其他情况（未知短代码、原始 HTML、TOML、批量 relref 等）一律报错，不实现"可能有用"的通用能力。

本仓库事实（已核实）：

- `ugreen-notes/` 下 19 篇没写 `draft` 字段（Hugo 默认当已发布），必须排除。
- `+++` TOML front matter **624 个文件**（多数），`---` YAML 436 个。
- `{{< relref >}}` **1119 次**（主要在 frontend/interview 的批量导入内容，大概率不外发）；`{{< ref >}}` 4 次；`{{< details >}}` 9 处；转义写法 `{{</*` 0 次。
- `hugo list published` 输出 90 个 section（栏目页）+ 562 个 page，permalink 是绝对地址，大量 relref 指向 `_index.md` 栏目页。

结论：发布候选来自 `hugo list published` 的 **page**（排除 section / `_index.md`），且必须显式选入。

## 3. 架构

根目录不建 workspace（YAGNI），只在 `scripts/syndicate/` 放一个 `package.json`，用 `engines` + `.nvmrc` 钉死 Node 版本。

```
scripts/syndicate/
├── package.json           # 依赖 @ganzhibin/juejin-cli、turndown/hremark 等（spike 后定）
├── .nvmrc
├── src/
│   ├── collect.mjs        # hugo list published → 候选（page，排除 section）
│   ├── export.mjs         # 调 Hugo 自定义输出格式，拿到展开短代码后的正文 + permalink + 资源
│   ├── transform.mjs      # 纯 Markdown 的增量转换（remark 语法树）
│   ├── manifest.mjs       # 状态文件读写（原子写 + 锁）
│   ├── publish.mjs        # 状态机 + 远端核对 + 分步落盘
│   └── cli.mjs            # select / preview / publish / status
├── tests/                 # 转换 / 状态机单测（假掘金适配层 + 崩溃注入）
└── state/juejin/<id>.json # 每篇一个状态文件，以稳定 ID 命名
```

工具名 `syndicate`，避开 npm 生命周期钩子 `publish`。

## 4. 短代码与转换（核心方案修正）

**放弃「remark 自己解析 Hugo 短代码」**——仓库里的 relref 几乎都以 `[文字]({{< relref "..." >}})` 形式出现，CommonMark 下 remark 不会把它解析成链接；且 Hugo 短代码在 Markdown 解析前就展开、代码块里的照样执行，转义写法 0 次。v2「只处理代码块外」的前提是错的。

正确做法（spike 验证）：

1. **让 Hugo 展开短代码**：新增自定义输出格式（如 `SYNDICATE`），模板用 `.RenderShortcodes` / `.Content` 输出「展开后的正文 + permalink + 页面资源清单」为 JSON。relref 路径解析交给 Hugo 本身；`details` 等短代码在该输出格式下用什么模板，在 spike 中验证。
2. remark 只处理 Hugo 输出后的**纯 Markdown**：代码块属性（去掉 ` ```go {linenos=...} ` 花括号）、`$$`/`\(` 公式按探针结论定、mermaid 按探针结论定、站内相对链接改绝对、文首插回链（用 Hugo 给的 permalink）。
3. **未知短代码 / 原始 HTML 一律报错**，不静默透传（掘金编辑器会过滤 HTML）。
4. 图片：Hugo 导出时带页面资源清单；上传前算 hash，状态文件存「本地图片 sha → CDN 地址」映射，避免每次更新重复上传。
5. 分类/标签：掘金分类是固定枚举、标签需平台已有 ID，用显式映射表 + 状态文件 `overrides`；摘要用 `overrides.brief`，长度按平台计数校验（非 JS `.length`）。
6. 封面图、脚注、跨文章 `#锚点`（Hugo 与掘金的标题 ID 规则不同）、链到未外发文章一律回链本站——这些在 spike 里针对 3–5 篇候选文章逐项定规则。

产物放 `.cache/syndicate/<id>/`（gitignore），不改原文。每条规则配单测，fixture 用真实文章片段。

**探针**：`--dry-run` 只校验元数据、判断不了渲染。需真建**私有草稿**、看预览、再删掉，确认后再定规则。

## 5. 选入、主键与状态文件

- `select <path>`：生成稳定 ID（如 `synd-0001`），写状态文件 `phase=selected`；同时检查排除列表。状态文件存在即表示有发布意图。
- `publish <path>`（单篇）：**默认 dry-run，必须 `--yes` 才真发**，并检查排除列表；首次发布要求 `previewed_output_hash === output_hash`（必须先 preview 过）。
- 主键 = 状态文件名的**稳定 ID**；`source` 只是指针。文章搬家改 `source`，校验不能有两个条目指向同一 `source`。
- 状态文件（固定键序、结尾换行、原子写 tmp+rename+fsync）：

```json
{
  "version": 1,
  "id": "synd-0001",
  "source": "content/posts/.../index.md",
  "phase": "published",
  "nonce": null,
  "draft_id": "...",
  "article_id": "...",
  "url": "...",
  "output_hash": "sha256:...",
  "meta_hash": "sha256:...",
  "previewed_output_hash": "sha256:...",
  "images": { "local-sha": "https://cdn..." },
  "overrides": { "brief": "...", "category": "...", "tags": ["..."], "cover": "..." }
}
```

- `output_hash` = 转换产物 hash（**上传图片之前**算，避免 CDN 地址导致 hash 不稳定）；`meta_hash` = 标题/摘要/分类/标签/封面 hash。**不再用 `source_hash` / `transform_version` 触发全量重发**——只有 `output_hash` 或 `meta_hash` 真的变了才重发，避免改一条规则就让所有文章重进审核。
- `phase`：`selected → creating → drafted → publishing → published → (审核中 / 驳回)`。远端写之前先落盘 `phase=creating` + 随机 `nonce`，崩溃后凭 nonce 去远端核对恢复；远端写成功后立即落盘下一阶段。
- `last_error` / `last_published` 不进状态文件（噪声 diff + 敏感信息）；错误输出到日志 / Job Summary。

## 6. 发布流程与幂等

```
selected
  → 远端核对：CLI 分页列出草稿/文章（能力待 spike），按 nonce 标记匹配，避免重复创建
  → 建草稿前落盘 phase=creating + nonce
  → juejin draft create → 落盘 draft_id / phase=drafted
  → juejin article publish → 落盘 article_id / url / phase=published
  → 更新：output_hash 或 meta_hash 变了 → draft update（用 draft_id）→ 重新 publish
```

- **只有幂等操作可重试**；新建超时时服务端可能已建好，必须凭 nonce 核对远端再决定，绝不盲目重试。
- 草稿 ID 与文章 ID 是两个；「重新发布后 article_id 不变」「article publish 是否幂等」都是 spike 待验证项，不作为已确认事实。
- 状态文件每步立即落盘；本地并发用锁文件（`state/juejin/.lock`）。
- 工具**不自动 git commit**；`status` 对「状态文件有未提交改动」报警，避免 A 机器发完没提交、B 机器再跑重复创建。
- 远端漂移（网页手改内容）：覆盖前比对远端内容 hash 并提示。
- 撤回：误发后手动删除掘金文章 + 状态文件回退步骤写进文档。

## 7. 命令接口

`npm run syndicate -- <command>`：

| 命令 | 作用 |
|---|---|
| `select <path>` | 显式选入，生成稳定 ID 与状态文件，检查排除列表 |
| `preview <path>` | 转换 + 产物输出到 `.cache/`，记录 `previewed_output_hash`，不写远端 |
| `publish <path> [--yes]` | 默认 dry-run；`--yes` 才真发，检查排除列表与首次 preview 门槛 |
| `status` | 列出状态与远端核对结果（未发/已发/待更新/审核中/驳回/孤儿/未提交改动） |
| `status --check` | **离线**检查（CI 用），不需要凭证：manifest 一致性、孤儿、未提交改动 |

第一版**不做 `sync`**（批量正是误发风险来源）。将来若加，需冷却时间与单次上限。

## 8. CI 与凭证

**第一版 CI 只跑单测 + `status --check`（离线、不带凭证、不调发布 API）**，不真发。理由：掘金 CLI 会话文件等于整个账号控制权，本地国内 IP 扫码 / CI 海外 IP 发文易触发风控，base64 解码值不受 Secret 自动遮盖保护。

将来若确需 CI 发布（单独设计、需用户确认）：GitHub Environment + 人工审批 + 环境级 Secret；`::add-mask::` 遮盖解码值、`umask 077`、`if: always()` 清理；`concurrency: { group: syndicate-juejin }`；钉死版本、`--ignore-scripts`、Action 按 SHA 锁定。不建议自托管 runner（公开仓库 fork PR 风险）。

Hugo 版本两处一起钉死（工具与部署 CI），否则回链/站内链接可能与线上不一致。

## 9. 安全与供应链

- `@ganzhibin/juejin-cli` 是第三方非官方 CLI：钉死版本、审过源码、本地 `npm install --ignore-scripts`（安装脚本能读会话文件和 SSH key）；非官方接口可能违反服务条款或封号，需用户知悉。
- 公开仓库状态文件只放映射/hash，不放 CLI 原始输出、请求头或 cookie。
- 首次发布必须本地 preview 人工看过，不允许 CI 首发。
- 重试仅限幂等操作；批量同步默认 dry-run + `--yes` + 限量。

## 10. 测试

- 转换单测：fixture 用 3–5 篇真实候选文章片段。
- 状态机测试：假掘金适配层 + **每一步崩溃注入**，验证 nonce 恢复不重复发文。
- 离线 `status --check` 单测。

## 11. 实现前置（spike，只验证不写正式代码）

1. 用 CLI 源码/help 验证草稿 ID/文章 ID 关系、`article publish` 幂等性、能否分页列出草稿/文章、图片上传与更新行为。
2. 验证 Hugo 自定义输出格式 + `.RenderShortcodes` 导出 2–3 篇候选文章，确认 `details`/relref/公式/mermaid 的导出形态。
3. 真建私有草稿看预览，定下 3–5 篇候选文章各自的转换规则。
4. 结论写回文档后再进入实现。

范围外提醒：`ugreen-notes/` 下 19 篇没写 `draft` 的文章目前已在 GitHub Pages 公开，外发工具排除了它们，但本站暴露问题需单独确认。
