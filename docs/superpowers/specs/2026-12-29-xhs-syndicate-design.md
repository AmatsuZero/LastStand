# LastStand 小红书长文发布管线设计

- 日期：2026-12-29
- 目标平台：小红书创作服务平台（`creator.xiaohongshu.com`，「写长文」入口）
- 关联：[微信公众号发布设计](./2026-12-26-wechat-syndicate-design.md)、[知乎发布设计](./2026-12-09-zhihu-syndicate-design.md)、[外发内容规范](../../article-style.md)

## 1. 背景与实测前提

`scripts/syndicate` 已支持掘金（`juejin-cli`）、知乎（Safari WebDriver）、微信公众号（独立 Chrome CDP，推草稿箱）与 X Articles（独立 Chrome CDP，推草稿箱）。

用户已将小红书账号关联到微信公众号「主线程之外」，并完成 51 篇公众号已发布文章的 URL 回写（`scripts/syndicate/state/wechat/*.json`，全部 `phase: "published"`，含纯数字 `article_id` 与无 `token=` 的 `https://mp.weixin.qq.com/s/...` 公开链接）。

### 已核实的硬约束与实测结论

1. **官方 API 不可用**：小红书开放平台（`open.xiaohongshu.com`）的 `write_notes` 属于企业内测/敏感权限，无公开「导入公众号文章」或「写长文」Open API；Builder hub / 小工具（含沙箱 `postNote`）与 Red Skill 均非外部长文发布 API。
2. **「导入公众号文章」实测对比（`保留原样式` 关 vs 开）**：
   - 弹窗「保留原样式」复选框**会记住上次状态**，因此自动化脚本必须显式检查并设置勾选态，不能依赖初始 DOM 状态。
   - **关闭（默认基础排版）**：实测《给 Hugo 博客接上微信公众号同步》（含 Mermaid 转 PNG 图片、表格、行内代码、引用、列表）保留了完整 42 字标题、8 个 `h2`、2 个引用、列表、38 处加粗、108 处行内代码、1 个表格及 3 张转存至 `ros-preview.xhscdn.com/spectrum/...` 的图片；右侧提供 8 套配色、字体与标题颜色切换。但**会丢失多行 `<pre>` 代码围栏样式**。
   - **开启（推荐默认 `--keep-style` 为 `true`）**：实测《Swift Macro 实战：给 API 加上 App 版本约束》（10,817 字，含 **24 个 Swift 代码块**、2 个表格、4 张图片）：
     - **24 / 24 个 `<pre><code>` 多行代码块完整保留**（灰底圆角框、等宽字体、准确缩进）；
     - 完整保留 **10,817 字**（未在 6,000 字截断），自动分页成 39 页阅读预览；
     - 4 张图片全部自动下载并转存至 `ros-preview.xhscdn.com/spectrum/...`（`complete: true`）；
     - 2 个表格、13 个 `h2`、178 处 `code` 与文首蓝色强调引用框（`原文首发于 LastStand`）均保留；
     - 取舍：开启后右侧隐藏「切换配色」与「标题颜色」，仅保留「修改字体」（`字体-system-v1` 等 6 款字体）。由于我方 `wechat-format.js` 已输出干净的 `doocs/md` 内联样式，保留原样式对技术文章体验明显更优。
3. **「写长文」草稿箱存储在浏览器本地 IndexedDB**：
   - 点击「暂存离开」后，草稿出现在 `写长文 → 最近草稿` 列表中，实际存储于浏览器本地 IndexedDB **`new-article-drafts`**（object stores：`documents`、`drafts`，keyPath：`draftId`）。
   - Key 格式实测为 `html-article:<accountId>:<uuid>`（如 `html-article:60f42141000000000100ba3c:429b31bc-1b9b-42b7-acb1-a189dfe92841`）。
   - **关键影响**：若 `syndicate` 使用独立的 `--user-data-dir`（`.cache/syndicate/xhs/chrome-profile`），导入的草稿**只会出现在那个独立 Chrome 窗口的「最近草稿」里**，不会同步到用户日常 Chrome 浏览器中（也因此清理该 Profile 目录会丢失未发布的草稿）。
4. **自动生成的封面不可用，但支持自定义 3:4 封面**：
   - 点击「添加封面」生成的 10 套候选封面中，带图模板会抓取正文流程图截半铺底，杂乱模糊；纯文字模板（如「轻感明快」）将长标题折成多行，双列瀑布流辨识度低。
   - 右上角提供「自定义封面」按钮及隐藏的 `<input type="file" accept="image/png,image/jpeg,image/webp">`，支持直接上传自有 **3:4（`1080×1440`）** 封面图。
5. **现有封面缓存不可直接裁切复用**：
   - `.cache/syndicate/wechat/` 中 51 篇 `cover.png` 均为 `900×383`（`2.35:1`）且已合成横版标题；
   - 38 篇有 `mflux` 无字底图 `cover-bg.png`（`1056×448`），硬裁为 `3:4` 会丢失约 68% 左右画面并需纵向放大 3.2 倍；另 13 篇为 `custom` 无单独底图。
6. **本地复用资产**：
   - `scripts/syndicate/src/chrome-cdp.js`（Node 24 原生 `WebSocket` + `fetch`，已封装 `createChromeSession`、`setFileInputFiles`、`renderCoverOverlayToPng`）；
   - `scripts/syndicate/src/wechat-cover.js`（`mflux` `z-image-turbo` 默认量化 `4`、确定性 `seed`、SHA-256 缓存、`THEME_RULES`、`gradient` 兜底）；
   - `scripts/syndicate/src/cli.js` 与 `args.js`（多平台路由、`validateSchema`、`statusCheck`）。

## 2. 目标、非目标与反目标

### 目标

- 在 `scripts/syndicate` 新增 `--platform xhs`，支持 `select` / `preview` / `draft` / `adopt` / `status`（含离线 `status --check`）。
- 复用 `scripts/syndicate/state/wechat/*.json` 中已发布的 `https://mp.weixin.qq.com/s/...` 链接，通过独立 Chrome CDP 驱动小红书「写长文 → 导入公众号文章 → 一键排版」。
- 默认开启「保留原样式」（`--keep-style` 默认 `true`，可经 `--no-keep-style` 关闭），确保技术文章多行代码块完整保留。
- 新增原生 **3:4（`1080×1440`）** 小红书封面流水线：用本机 **`mflux`（`z-image-turbo`）生成原生 3:4 无字竖版底图**，再经 Chrome headless 叠加竖版大字报标题与分类角标，通过「自定义封面」上传。
- 默认停在**草稿箱（「暂存离开」）**，不自动进入最终发布。

### 非目标（第一版不做）

- **自动发布笔记**：进入「下一步」填写 ≤20 字外显标题、话题标签、发布时间与最终点击「发布」均留给用户人工确认。
- **绕过或破解小红书风控/验证码**：遇扫码登录、验证码或频率限制弹窗时停止并提示用户在 Chrome 窗口内手动处理。
- **从 Hugo 原生直出小红书「从文件导入 `.md`」或自渲染多页 3:4 图文卡片**：作为后续备选方案，首版不实现。
- **在线 `status` 启动浏览器逐篇回读远端/IndexedDB 草稿**（我方决定）：首版在线 `status` 仅输出本地状态清单，避免频繁启动浏览器或触发风控。
- **修改 `content/posts/**` 原文或 `state/wechat/*.json` 内容**：小红书只读 `state/wechat` 的已发布 URL 与元数据。
- **CI 联网操作小红书或调用 `mflux`**：CI 仅跑单测与离线 `status --check`。

### 反目标

- 不引入 Playwright / Puppeteer 等重型 Node 依赖，不污染默认 Python 依赖组（复用现有 `wechat-cover` 可选依赖组中的 `mflux`）。
- 不把中文标题交给文生图模型直接“烧”进底图。
- 不因导入超时或报错盲目重试点击「一键排版」，避免产生重复草稿。
- 不持久化任何小红书 Cookie、Token、accountId 或登录凭证到 Git。
- 不影响掘金、知乎、微信公众号、X Articles 的既有行为与状态文件。

## 3. 方案选择（Approaches）

### 内容导入路径

| 方案 | 取舍 | 结论 |
| --- | --- | --- |
| 方案 1：**导入已关联公众号链接 + 保留原样式一键排版 + 自定义 3:4 封面** | 接入最轻、复用 51 篇已回写的公众号公开链接与官方图片转存/阅读预览；实测 24/24 Swift 代码块、10,817 字、表格与图片全部保留；依赖公众号先发布 | **选用（用户确认）** |
| 方案 2：从 Hugo 生成 `.md` 走「从文件导入」 | 不依赖公众号先发布，但需额外处理本地/外链图片与样式适配，存量 51 篇反而多绕一圈 | 暂不选 |
| 方案 3：自渲染多张 3:4 卡片 PNG 走「上传图文」 | 视觉与代码/图表 100% 可控，但需新建分页渲染模板，开发与维护成本最高，用不上「写长文」阅读体验 | 留作备选 |

### 封面生成路径

| 方案 | 取舍 | 结论 |
| --- | --- | --- |
| A：纯 HTML/CSS 竖版大字报 | 秒出、锐利、零生图耗时，但缺少视觉氛围图 | 暂不选（作为 `gradient` 离线兜底） |
| B：**`mflux` 重跑原生 3:4 无字底图 + Chrome 叠大字标题** | 画面清晰度与竖版构图最佳，直接复用现有 `mflux` + `renderCoverOverlayToPng` 管线；存量 51 篇需一次性补跑 | **选用（用户确认）** |
| C：复用现有 38 张 `2.35:1` `cover-bg.png` 做局部装饰 + 13 篇纯 CSS | 不重跑模型，但底图分辨率与构图不匹配 3:4 | 暂不选 |

## 4. 架构与模块划分

### 4.1 复用与新增文件

- `scripts/syndicate/src/args.js`：
  - `PLATFORMS` 增加 `'xhs'`；
  - `xhs` 的 `select` 支持 `--title`（长文标题覆写）、`--cover-title`（仅封面大字标题，避免与长文标题耦合）、`--subtitle`（封面底部副标题）、`--font`（阅读预览字体，可选 `system-v1|source-han-serif-v1|huiwen-genwanmin-v1|hanchan-fangkai-v1|tsanger-jinkai-v1|dy-mingb-v1`，默认 `system-v1`）、`--theme`（仅 `--no-keep-style` 时生效，默认 `default`，可选 `default|gray|cream|green|blue|pink|dark-blue|dark-green`）、`--no-keep-style`（布尔，关闭「保留原样式」；默认开启）、`--cover`、`--cover-bg`、`--cover-prompt`；
  - `xhs` 的 `preview` 支持 `--cover-provider auto|mflux|gradient`、`--regen-cover`；
  - `xhs` 的 `publish` 若传 `--yes` / `--update` 显式报错（首版仅支持 dry-run 与 `draft`）；
  - `draft` / `adopt` / `status` 支持 `--platform xhs`。
- `scripts/syndicate/src/cli.js`：
  - 接入 `xhs` 的 `select` / `preview` / `draft` / `adopt` / `publish`（仅 dry-run）/ `status`（含离线 `--check`）；
  - `previewDir('xhs', id)` 指向 `.cache/syndicate/xhs/<id>`；
  - `xhsChromeProfileDir` 指向 `.cache/syndicate/xhs/chrome-profile`（目录权限 `0700`，已 gitignore）；
  - `XHS_PHASES = new Set(['selected', 'creating', 'drafted'])`；
  - `validateSchema(e, 'xhs')`（我方决定）：不改写共享 `ENTRY_KEYS`；`article_id` 恒为 `null`、`url` 恒为 `null`（写长文草稿无稳定公网 URL 且避免落盘 `accountId`）；`draft_id` 为 `null` 或标准小写 UUID（`/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/`），对应 IndexedDB key `html-article:<accountId>:<uuid>` 中的 `<uuid>` 段。
- 新增 `scripts/syndicate/src/xhs-cover.js`：
  - 复用 `wechat-cover.js` 抽离的 `THEME_RULES`、`deriveCoverSeed`、`readImageAsDataUrl`、`MFLUX_MODEL` 与 `chrome-cdp.js` 的 `renderCoverOverlayToPng`；
  - 输出固定 `1080×1440`（`3:4`）PNG；
  - `mflux` 生成无字竖版底图（对齐 `3:4` 且满足模型整除约束，如 `768×1024` 或 `864×1152`），缓存键含 `prompt + model + width + height + seed + quantize + renderVersion`，落盘于 `.cache/syndicate/xhs/<id>/cover-bg.png`；
  - 优先级：`--cover` 直出 → `--cover-bg` 叠标题 → `mflux` 原生 3:4 底图 + 叠标题 → 纯代码竖版渐变几何底图兜底（终端显式提示）。
- 新增 `scripts/syndicate/src/xhs-browser.js`：
  - 复用 `chrome-cdp.js` 的 `createChromeSession`，连接独立 `--user-data-dir=.cache/syndicate/xhs/chrome-profile`（**待用户确认是否改用其他浏览器接入方式**）；
  - 登录检测：打开 `https://creator.xiaohongshu.com/publish/publish?source=official&from=tab_switch`，若跳到登录页则保持窗口前台、提示用户扫码并轮询等待；
  - 导入流程：
    1. 读取 IndexedDB `new-article-drafts` 的 `drafts` store 现有 key 集合作为 `beforeKeys`；
    2. 切到「写长文」→ 点击「导入文章」→ 在 `在输入框内粘贴链接` 填入对应的 `mp.weixin.qq.com/s/...` 链接；
    3. **显式检查并设置「保留原样式」checkbox 状态**（与 `keep_style` 一致，默认 `true`）；
    4. 点击「一键排版」→ 等待 `[role=textbox][aria-label=长文正文]` 出现（超时失败立即中止，不重复点击）；
  - 可选字体/配色与封面：
    - 点击 `字体-<font>` 按钮（如非 `system-v1`）；若 `keep_style === false` 且 `theme !== 'default'`，点击 `配色-<theme>`；
    - 点击「添加封面」→ 定位「自定义封面」对应的 `<input type="file" accept="image/png,image/jpeg,image/webp">` 并通过 `DOM.setFileInputFiles` 上传 `cover.png`，确认预览已切换；
    - 若 `overrides.title` 与导入标题不同，更新 `[placeholder=输入标题]`；
  - 校验与暂存：等待正文图片全部 `complete === true` 且 `naturalWidth > 0`、等待 `自动保存于` 状态稳定后点击「暂存离开」；返回 `写长文 → 最近草稿` 后再次读取 IndexedDB `new-article-drafts` 的 key 集合 `afterKeys`，取新增的唯一 key 提取 UUID 作为 `draft_id`（若新增数为 0 或大于 1，则抛出明确错误，不猜测绑定）。
  - `inspectDraft(uuid)`（供 `adopt` 使用）：在当前 Chrome Profile 的 `new-article-drafts` 中查找后缀为 `:<uuid>` 的记录，确认存在并返回更新时间戳与标题摘要。
- 新增 `scripts/syndicate/src/xhs-publish.js`：
  - 状态机：`selected` → `creating` → `drafted`，复用 `manifest.js` 原子写；
  - 校验 `.cache/syndicate/xhs/<id>/preview.json` 与 `cover.png` SHA-256 及源公众号 URL / 元数据哈希一致性，`draft` 阶段**绝不重跑 `mflux`**；
  - 若 `phase === 'creating'` 且 `draft_id === null`（上次中断或未提取到唯一新增 key），保持 `creating` / `draft_id: null` 并报错中止，提示用户先去该 Chrome 窗口的「最近草稿」核对并执行 `adopt <path> <uuid> --platform xhs`，绝不盲目重复导入；
  - 若 `phase === 'drafted'` 且已有 `draft_id`，默认拒绝静默覆盖重复导入，提示先在后台核对或人工处理。
- 状态目录：`scripts/syndicate/state/xhs/synd-<8hex>.json`。

## 5. CLI 接口

均通过 `npm run syndicate --` 调用：

```text
select <path> --platform xhs [--title <title>] [--cover-title <text>] [--subtitle <text>] [--font <name>] [--theme <name>] [--no-keep-style] [--cover <path>] [--cover-bg <path>] [--cover-prompt <prompt>]
preview <path> --platform xhs [--cover-provider auto|mflux|gradient] [--regen-cover]
draft <path> --platform xhs
adopt <path> <uuid> --platform xhs
publish <path> --platform xhs         # 仅 dry-run；--yes / --update 显式报错说明首版只落草稿箱
status --platform xhs [--check]
```

### 关键校验

- `select` 必须能找到同一 `source` 在 `scripts/syndicate/state/wechat/*.json` 中的条目，且 `phase === 'published'` 并有合法的 `https://mp.weixin.qq.com/s/...` 公开链接；否则显式报错提示先发布并回写公众号链接。
- 复用 `isPublishedArticle` 资格检查（拦住 draft 与 `_index.md`）。
- 绿联文章对封面标题、副标题、tags、categories 与 prompt 执行 `sanitizeCorporate`（防止公司名漏到封面与生图 prompt）。
- `preview` 生成 `.cache/syndicate/xhs/<id>/cover.png`（`1080×1440`）与 `preview.json`（含 `wechat_url`、`wechat_article_id`、`cover_sha256`、`cover_title`、`subtitle`、`font`、`theme`、`keep_style`、`resolved_cover_provider`、`source_hash`、`previewed_output_hash`）。
- `draft` 校验 `preview.json` 未过期、文件 SHA-256 匹配，执行 Chrome CDP 导入与封面上传并落盘草稿 UUID。
- `adopt` 校验 `<uuid>` 格式合法、未被其他本地 `state/xhs/*.json` 占用，且在当前 Chrome Profile 的 `new-article-drafts` IndexedDB 中真实存在，然后写入 `phase: 'drafted'` 与 `draft_id: <uuid>`。
- `status`（无 `--check`）：仅输出本地 `state/xhs/*.json` 列表（`phase`、`draft_id`、关联公众号 URL），不启动浏览器。
- `status --check`：离线校验 schema、源文件存在性、未回退 draft、无重复 `source`、无重复 `draft_id` 与 git 工作区干净。

## 6. 竖版 3:4 封面视觉规范（`xhs-cover.js`）

- 画布：`1080×1440`（`3:4`），竖版上下构图：
  - **底图**：`mflux` 原生 `3:4` 无字科技氛围插画（居中或下半部保留主体，整体叠渐变暗角/遮罩确保高对比度文字清晰可读）。
  - **顶部**：分类小角标 pill（取脱敏后的首个 category，例如 `iOS 开发` / `工程化` / `AI 实践`）。
  - **中上部主标题**：优先使用 `--cover-title`，否则取 Hugo/WeChat 标题并做中文安全换行与自适应大字号（短标题更大、长标题收敛但不截断），目标 2–4 行，手机双列瀑布流 0.5 秒可读。
  - **底部**：可选 `--subtitle`（缺省可取精简摘要或留空）+ 轻品牌署名 `主线程之外`。
- 竖版 Prompt 约束：在复用 `THEME_RULES` 场景描述的基础上，改为 `vertical 3:4 editorial technology illustration backdrop, generous calm negative space at the upper half for title balance, ...`，明确排除 `no text, no letters, no watermark, no logo`。

## 7. 测试与验收

### 离线单测（`npm test`）

- `args.test.js`：覆盖 `--platform xhs` 参数校验、禁止 `--yes`/`--update`、`--font` / `--theme` / `--no-keep-style` / `--cover-title` / `--subtitle` 及 `adopt` UUID 校验。
- `xhs-cover.test.js`：覆盖 4 级优先级（`--cover` / `--cover-bg` / `mflux` mock / `gradient`）、竖版 prompt（无 `wide` / `left negative space` 横版措辞）、缓存命中与 `--regen-cover`、输出尺寸 `1080×1440` 校验。
- `xhs-publish.test.js`：假浏览器适配层验证 `selected → creating → drafted`、缺失公众号已发布 URL 拦截、缓存 SHA-256 校验（`draft` 不重跑 `mflux`）、IndexedDB key diff 提取 UUID（0 个或 >1 个新增时保持 `creating` 且不误标 `drafted`）、`adopt` 恢复与冲突检测、图片未加载完成不误标 `drafted`、登录/风控异常干净中止。
- `cli.test.js`：覆盖 `validateSchema(entry, 'xhs')`、`previewDir('xhs', id)`、`xhsChromeProfileDir` 及 `statusCheck('xhs')`。

### 实机验收（本机）

1. **自定义封面上传验证**：验证「添加封面 → 自定义封面」隐藏 `<input type="file">` 经 `DOM.setFileInputFiles` 上传 `1080×1440` PNG 后，在编辑器与预览中正常生效。
2. **存量抽样与批量推进**：先跑通 1–3 篇（含纯文字、Mermaid 图、多行代码、绿联脱敏文章）进入草稿箱并目视核对（并顺手确认「写长文」超过 10,000 字/18 页进入「下一步」是否有硬限制），再决定是否分批推进其余存量文章（注意控制导入节奏，避免触发频率风控）。

## 8. 留给实现的细节（Builder 可自行决定）

- `xhs-browser.js` 的具体 DOM 选择器、等待超时、弹窗确认与 `new-article-drafts` 两个 store（`documents` / `drafts`）中以哪个作为主判据（以实机验证为准）。
- `xhs-cover.js` 的 `mflux` 竖版生成像素尺寸（对齐 `3:4` 与模型整除约束，如 `768×1024` 或 `864×1152`）及 HTML/CSS 大字报具体字号与遮罩参数。
- 从 `wechat-cover.js` 抽离共享 helper（如 `THEME_RULES`、`readImageAsDataUrl`、`deriveCoverSeed`）的方式（不改变微信封面现有输出与测试）。
- `xhs-cover.js` 的 `gradient` 兜底 SVG 竖版几何模板细节。

## 9. 实机发布与封面更新补记（2026-12-30）

1. **后台标签页节流导致 `图片生成或上传超时`**：
   - 在编辑/发布页进入「下一步」做分页出图时，如果 Chrome 窗口失焦或标签页处于 `document.visibilityState === "hidden"`，Chromium 会节流渲染，持续触发 `图片生成或上传超时`（并非网络故障）。
   - 保持标签页前台可见（调用 `Page.bringToFront`）后，实测约 2.5 秒即可完成分页出图并点亮发布按钮；`xhs-browser.js` 已在 `readState()` 中检测 `visibilityState === 'hidden'` 时自动拉回前台。
2. **已发布笔记更新的跳转路径与瞬态提示**：
   - 访问 `https://creator.xiaohongshu.com/publish/update?id=<24hex>` 更新已发布笔记时，点击闭合 Shadow DOM 组件 `<xhs-publish-btn>` 提交后，接口 `POST /web_api/sns/capa/postgw/note/update` 返回 `200`，页面会先跳转至 **`/publish/editSuccess`**（而非新发笔记的 `/publish/success`），数秒后再自动跳回 `/new/note-manager`。
   - 分页刚就绪时立即点击「发布」可能出现瞬态提示 **`图片上传中，请稍后`**，等待数秒后重试即可通过。`xhs-browser.js` 已导出 `XHS_EDIT_SUCCESS_PATH`、`XHS_UPLOADING_HINT`、`XHS_UPLOAD_TIMEOUT_HINT` 与 `isXhsPublishSuccess()` 固化该契约。
3. **封面双比例裁切实测**：
   - 长文「封面裁剪」弹窗固定 **`9:15`（`1080×1800`）** 并默认略微内收裁切；双列瀑布流与个人主页卡片会继续居中裁切为 **`3:4`**。
   - 当前 `padding: 260px 96px 260px`（`XHS_COVER_RENDER_VERSION = '3'`）可保住 6 篇已发布笔记的分类角标、标题与 `主线程之外` 署名不被裁掉，但上下边缘余量仅数像素；后续批量生成剩余文章时可视情况调整到 `300px–320px` 增加呼吸感。
4. **其它已验证发布约束**：
   - 「下一步」外显笔记标题硬限 **20 字宽**（中文 1、英文/数字/空格 0.5），超长会被静默截断。
   - 「保留原样式」导入会带入微信外层 `text-align: justify`，已在 `buildPatchDraftAlignLeftExpr()` 中于 IndexedDB `documents` 层改写为 `left`。
   - 简介、话题标签（≤1000 字）与「原创声明」弹窗不从公众号自动带入。

## 10. 反自动化处置教训与人工发布硬边界（2027-01-01）

1. **已发生的处置记录**：
   - `2026-12-30` 第一批共 **6 篇**（短时间内完成 6 次新发 + 6 次改封面重提交，均经 CDP 自动化点击 `<xhs-publish-btn>`）于 **`2026-12-31 20:49–20:50`** 被集中判为 **`未通过`**（`该篇笔记已不可被他人查看`）。
   - 处置原文：**`笔记存在利用AI托管进行发文/互动的内容`**——「涉及利用AI工具托管运营账号的行为……平台严格禁止任何利用技术手段模拟真人、进行非真实内容创作或互动的行为。」
   - 处置为**延迟批量回溯扫盘**（距发布约 35 小时），因此即使发布当下过审且有自然浏览，也仍可能在后续被回溯隐藏。
   - 受影响 `noteId`：`6b345682000000001203c0e1`、`6b345ae200000000040196b7`、`6b345c8d0000000004019e29`、`6b345cd7000000000a03f422`、`6b345d60000000000401a275`、`6b345d87000000001203de1a`。
   - 截至 `2027-01-01 07:20`，第二批（`12-31`，4 篇）仍正常在线，第三批（`01-01`，4 篇）2 篇已过审、2 篇审核中；均需继续观察是否被回溯扫盘。
2. **硬边界调整（即日起执行）**：
   - **禁止使用脚本自动点击「发布」或批量重提交已发布笔记的「修改」**，也不要通过增加随机延时/拟人轨迹尝试规避平台检测。
   - 自动化边界严格收回到设计 v1：**`select` + `preview`（本地 `mflux` 生成 `1080×1800` 封面并整理短标题/简介/话题）**，最多辅助导入本地草稿箱（`draft`）；**最终进入「下一步」、填写信息与点击「发布」全部由账号本人手动完成**。
   - 若本人选择就第一批 6 篇发起申诉，走官方入口（小红书 App → 帮助与客服 → 笔记申诉）提供个人原创技术博客/公众号链接作证；暂不删稿重发，避免二次触发风控。
