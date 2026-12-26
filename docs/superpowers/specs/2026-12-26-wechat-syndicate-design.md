# LastStand 微信公众号发布管线设计

- 日期：2026-12-26
- 目标账号：**主线程之外**（个人主体、未认证公众号）
- 关联：[知乎发布设计](./2026-12-09-zhihu-syndicate-design.md)、[外发内容规范](../../article-style.md)、[外部发布工具设计](../../plans/2026-12-09-external-publish-tool-design.md)

## 1. 背景与目标

`scripts/syndicate` 已支持掘金（`@ganzhibin/juejin-cli`）与知乎（Safari MCP）。用户新开通个人未认证公众号「主线程之外」，希望在同一套 CLI 里增加 `--platform wechat`，沿用统一的选入资格检查、预览哈希门禁、脱敏规则与状态机，把已发布的原创文章同步到公众号草稿箱。

### 硬约束（已实测核实）

1. **官方 API 不可用**：按微信官方接口政策，自 2025 年 7 月起，个人主体及企业未认证账号的草稿箱（`draft/add`）与发布（`freepublish/submit`）接口权限已被回收，调用会报 `48001`。本方案不走官方 API。
2. **后台登录态上限**：`mp.weixin.qq.com` 网页扫码登录态的服务端绝对寿命约为 **3–4 天**，保活无法永久续期。
3. **正文外链与格式限制**：个人未认证公众号正文不支持原生 Markdown，且正文中的外部超链接通常无法点击；草稿保存通常要求封面图。
4. **本地硬件与环境**：
   - Apple M5 Pro / 48 GB 统一内存；
   - `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` 可用；
   - Node `v24.22.3`（内置 `WebSocket` 与 `fetch`，无需引入 Playwright / Puppeteer）；
   - 本机 Ollama `0.40.25` 实测**不支持文生图**（二进制含 `image generation models are not currently supported`，且无 `z-image` / `flux2-klein` / `/api/images` 符号，CLI 亦无宽高/种子/输出文件参数），但已有 `qwen4:latest` 等本地 LLM 在运行；
   - 仓库根 `pyproject.toml` 已采用 `uv` + Apple Silicon `mlx` 管理本地模型依赖。
5. **导出模板缺元数据**：当前 `scripts/syndicate/src/export-template.json` 仅导出 `path`、`permalink`、`baseURL`、`title`、`rendered`，不含 `description`、`tags`、`categories`。

## 2. 目标、非目标与反目标

### 目标

- 在 `scripts/syndicate` 新增 `--platform wechat`，支持 `select` / `preview` / `draft` / `status`（含离线 `status --check`）。
- 通过 **Chrome 独立 `--user-data-dir` + CDP** 操作 `mp.weixin.qq.com` 编辑器，持久化登录态，避免每次跑命令都重新扫码（目标为 3–4 天扫一次）。
- 复用 Hugo `.RenderShortcodes` 导出、绿联脱敏（`sanitizeCorporate` / `sanitizeSensitiveTopics`）与标记 class HTML 块转 PNG（`htmlBlockToImage.js`）。
- 在本地生成兼容微信编辑器的内联 CSS HTML、将 Mermaid 渲染为 PNG、将外链与脚注转为文末可复制的编号参考列表、将正文图片转存为微信图片（`mmbiz.qpic.cn`）。
- 将「**文生图无字底图 + Chrome HTML 叠清晰中文标题**」做成管线内置步骤，默认用 **`mflux`（`z-image-turbo`）** 生成 `2.35:1` 无字底图，再由 Chrome headless 叠标题输出 `900×383` PNG；支持 `--cover-bg`、`--cover` 和无依赖的纯代码渐变兜底。

### 非目标（第一版不做）

- **自动群发 / 自动发布**：个人订阅号每日群发额度有限，原创声明、摘要与封面终审留给用户在公众号后台手动点击。
- **绕过或破解微信风控/验证码**：遇登录失效、扫码或安全校验时暂停并提示用户在打开的 Chrome 窗口内手动完成。
- **修改 `content/posts/**` 原文**：所有转换、脱敏、图片化与封面合成均发生在产物层和 `.cache/syndicate/wechat/`。
- **CI 联网发文或跑文生图模型**：CI 只跑单测与离线 `status --check`。
- **接入官方 API 或第三方中转 SaaS**：不存储账号密码，凭证仅留在本地独立 Chrome Profile。

### 反目标

- 不因频繁或盲目重试草稿创建导致重复建稿或触发账号风控。
- 不把中文标题交给文生图模型直接“烧”进底图（易错字、难改标题）。
- 不引入 Playwright / Puppeteer 等重型 Node 依赖，也不污染根 `pyproject.toml` 的默认依赖组。
- 不改动掘金、知乎现有行为与状态文件结构。

## 3. 方案选择（Approaches）

### 发文路径对比

| 方案 | 取舍 | 结论 |
| --- | --- | --- |
| 微信官方草稿箱/发布 API（`wenyan-cli` 等） | 个人未认证号无权限（`48001`） | 排除 |
| 纯手动复制粘贴（`doocs/md`） | 零风控、最稳，但每篇需手动贴正文/填标题/传封面 | 不符合同步管线目标 |
| `Wechatsync` 浏览器扩展 | 复用日常浏览器 Cookie，但多了外部插件依赖，且 `syndicate` 无法统一管理状态与草稿 ID 回填 | 不选 |
| Safari WebDriver（`/usr/bin/safaridriver --mcp`） | 与知乎同构，但隔离会话默认不持久化 Cookie，可能每次命令都要重新扫码 | 不选（用户偏好减少扫码） |
| **Chrome 独立 `--user-data-dir` + CDP** | 登录态落盘持久化（受限于微信自身 3–4 天 TTL），不干扰日常浏览器；Node 24 原生 `WebSocket` 直连，零新增 Node 依赖 | **选用（用户确认）** |

### 封面生成对比

| 方案 | 取舍 | 结论 |
| --- | --- | --- |
| 仅接受 `--cover` 手动传图 | 每篇都要先找图/做图 | 不够自动化 |
| 文生图直接生成带中文标题的封面 | 易出现错字、变形，改标题需重跑模型 | 不选 |
| Ollama 原生文生图（`x/z-image-turbo`） | 本机 `0.40.25` 二进制确认不支持，且 CLI 无宽高/种子控制 | 排除 |
| **`mflux`（`z-image-turbo`）出 `2.35:1` 无字底图 + Chrome HTML 叠标题** | 原生 Apple Silicon MLX（与仓库 `pyproject.toml` 一致），可精确指定宽高比与 seed，字形锐利可重复渲染 | **选用（用户确认）** |

## 4. 架构与模块划分

### 4.1 复用与新增文件

- `scripts/syndicate/src/export-template.json`：向后兼容地补充 `description`、`tags`、`categories`（不影响现有掘金/知乎字段读取）。
- `scripts/syndicate/src/args.js`：
  - `--platform` 允许 `wechat`；
  - `select` 在 `wechat` 下接受 `--title`、`--digest`、`--author`、`--cover`、`--cover-bg`、`--cover-prompt`（按公众号需要校验）；
  - `draft` 与 `adopt` 同时支持 `--platform zhihu|wechat`；
  - `publish` 在 `wechat` 下若传 `--yes` / `--update` 显式报错（第一版仅支持 dry-run 与 `draft`）。
- `scripts/syndicate/src/cli.js`：接入 `wechat` 的 `select` / `preview` / `draft` / `adopt` / `publish`（仅 dry-run）/ `status`（在线与离线 `--check`）路由。
- 新增 `scripts/syndicate/src/wechat-format.js`：Hugo `.RenderShortcodes` Markdown → 微信内联样式 HTML + 图片/Mermaid 资产清单 + 文末参考链接表 + digest/title 校验。
- 新增 `scripts/syndicate/src/wechat-cover.js`：封面流水线（`--cover` 直传 → `--cover-bg` 叠标题 → `mflux` 无字底图 + 叠标题 → 纯代码渐变几何底图兜底），支持可选缓存与 Chrome headless 合成 `900×383` PNG。
- 新增 `scripts/syndicate/src/chrome-cdp.js`：启动/连接独立 `--user-data-dir` Chrome 的轻量 CDP 客户端（Node 24 原生 `WebSocket` + HTTP `/json`），提供 tab 管理、`Runtime.evaluate`、导航、剪贴板/文件上传、Mermaid PNG 渲染（复用或抽离 `zhihu-mermaid.js` 的纯页面逻辑）。
- 新增 `scripts/syndicate/src/wechat-browser.js`：操作 `mp.weixin.qq.com` 登录检测、新建图文草稿、填标题/作者/摘要、上传封面、注入正文 HTML、逐张上传/粘贴图片、点击保存草稿并回读核对。
- 新增 `scripts/syndicate/src/wechat-publish.js`：wechat 状态机（`selected` → `creating` → `drafted`，复用 `manifest.js` 原子写与防重复建稿逻辑）。
- 新增 `pyproject.toml` 可选依赖组 `wechat-cover`（仅 `darwin` + `arm64` 下安装 `mflux`），通过 `scripts/uv-run.sh` 调用，默认依赖组保持空。
- 状态目录：`scripts/syndicate/state/wechat/synd-<8hex>.json`。
- 缓存与独立 Profile（均在 `.cache/`，已 gitignore）：
  - `.cache/syndicate/wechat/chrome-profile/`（独立持久化登录态，目录权限 `0700`）
  - `.cache/syndicate/wechat/<id>/`（`preview.json`、`article.html`、`cover.png`、`cover-bg.png`、`assets/`）

> [!NOTE]
> `scripts/syndicate/src/cli.js` 中的 `ENTRY_KEYS` 与 `validateSchema` 需同步兼容 `wechat`：
> - `article_id` 允许为 `null`（首版不自动发布）；
> - `draft_id` 严格只存**不含会话凭证的纯数字 `appmsgid`**；
> - `url` 在 Git 跟踪的状态文件中固定为 `null` 或不含 `token=` 的标识，`validateSchema` 显式拒绝任何包含 `token=` 的 URL；实时 `token=` 仅在 `draft` / 在线 `status` 运行期于内存中拼入编辑页地址，绝不落盘到 Git。

## 5. CLI 接口

均通过 `npm run syndicate --` 调用：

```text
select <path> --platform wechat [--title <title>] [--digest <text>] [--author <name>] [--cover <path>] [--cover-bg <path>] [--cover-prompt <prompt>]
preview <path> --platform wechat [--cover-provider auto|mflux|gradient] [--regen-cover]
draft <path> --platform wechat
adopt <path> <appmsgid> --platform wechat
publish <path> --platform wechat        # 仅 dry-run；--yes / --update 显式报错说明首版只推草稿箱
status --platform wechat [--check]
```

- `select`：复用 `isPublishedArticle` 资格检查（含已发布的 `ugreen-notes/`，拦住 draft 与 `_index.md`）。默认 `title` 取 Hugo title，`digest` 默认取 front matter `description`（缺失时允许留空并提示，或由 `--digest` 补齐），**`author` 默认 `主线程之外`**（我方决定，可经 `--author` 覆盖）。**超长校验（我方决定）**：`title` > 64 字或 `digest` > 120 字时在 `select` / `preview` 显式报错，**不做静默截断**，避免截断半句话。绿联文章对 `title`、`digest`、`tags`、`categories` 均执行 `sanitizeCorporate`（防止公司名漏到封面标签与 prompt）。
- `preview`：
  1. Hugo 导出（带 `hugo-export` 锁）；
  2. 生成微信内联 HTML、渲染 HTML 卡片与 Mermaid 为本地 PNG、生成/合成封面 `cover.png`（`900×383`）；
  3. 写入 `.cache/syndicate/wechat/<id>/article.html`、`cover.png`、`assets/*` 和 `preview.json`（记录 `previewed_output_hash`、源内容与元数据哈希 `source_hash`、实际解析出的 `cover_provider`、封面/各资产文件 SHA-256 及渲染版本）；
  4. **预览哈希与产物绑定（我方决定）**：`preview.json` 锁定本次产物的精确字节 SHA-256。`draft` **直接读取并上传 `.cache/syndicate/wechat/<id>/` 中的缓存产物**，校验各文件 SHA-256 与 `preview.json` 一致且重新导出的源内容/元数据 `source_hash` 未变化；`draft` **绝不重新调用 `mflux` 或 Chrome 渲染**（避免慢和字节级非确定性破坏哈希门禁）。移除 `--cover-provider none`，因为微信草稿通常强依赖封面且 `gradient` 已可零依赖兜底。
- `draft`：校验预览未过期 → 检查独立 Chrome Profile 登录态（未登录则保持窗口前台、提示用户扫码并等待登录完成）→ 新建或刷新已登记的草稿 → 逐项回读核对（标题、正文关键结构、图片数量与 `mmbiz.qpic.cn` 托管状态、封面已设置）→ 原子落盘 `state/wechat/<id>.json`。
- `adopt`（我方决定纳入首版，与知乎同构）：将公众号后台已存在的某篇草稿 `appmsgid` 认领绑定到本地条目。需在已登录浏览器中回读确认该 `appmsgid` 存在于草稿箱、未被其他本地条目占用，仅写本地映射与 `remote_content_hash`，用于恢复 `creating` 中断或人工在后台改稿后的状态对账。
- `status --check`（离线，CI）：检查 schema（含禁止 `token=`）、源文件存在性、未回退 draft、无重复 source、无重复 `draft_id`、`state/wechat` 无未提交改动，绝不启动浏览器或模型。
- `status`（在线）：列出本地状态；若已有登录态，可打开草稿箱列表核对已记录的 `draft_id` 是否仍存在。

## 6. 正文转换规则（`wechat-format.js`）

| 输入元素 | 微信输出 |
| --- | --- |
| 标题（`h2`–`h4`） | 带内联样式的 `<section>` / `<h2>`–`<h4>`（左竖线或简洁底线，克制配色，不使用 H1） |
| 段落、加粗、斜体、删除线、引用、列表、分隔线 | 全部使用微信白名单标签与内联 `style`，确保粘贴后样式不丢失（主题灵感同 `doocs/md` 默认简洁技术风） |
| 代码块 | 内联样式深/浅底横向滚动 `<pre><code>`，保留换行与等宽字体；行内代码用浅灰底 + 强调色 `<span>`/`<code>` |
| 表格 | 内联样式 `<table>`，含 `border-collapse`、表头底色与横向滚动容器 |
| 站内互链、普通外链、GFM 脚注 `[^label]` | **统一编号化**：正文位置插上标 `[n]`（去掉可点击外链依赖），文末生成「参考链接」段落列出 `[n] 标题或文本：https://...`（完整 URL，方便读者复制） |
| 文首回链 | 简洁引用框：`原文首发于 LastStand` + 完整 URL（纯文本） |
| 标记 class HTML 块（`arch-diagram` 等） | 复用 `htmlBlockToImage.js` 由 Chrome headless 渲染为 PNG，作为本地图片资产上传微信（不再走 GitHub CDN） |
| Mermaid 围栏 | 使用 Chrome headless + 固定版本 Mermaid 11 渲染为高分辨率白底 PNG，作为本地图片资产上传微信 |
| `<video>` / `youtube` 短代码 | 降级为带完整 URL 的提示文字（进入文末参考链接） |
| 本地图片 | 从 Hugo 临时输出目录读取，校验格式（PNG/JPG/JPEG/GIF/WebP）与大小上限，以占位符标记，由编辑器上传转存为 `mmbiz.qpic.cn`。**本地 `.svg`（我方决定）**：用同一 Chrome headless 栅格化为白底 PNG 后上传 |
| 外部图片（`http(s)://`） | **显式报错（我方决定，与知乎一致）**：提示先下载到 Hugo Page Bundle 目录，避免防盗链导致公众号正文缺图 |
| 未知短代码 / 危险 HTML（`script`/`style`/`iframe`/`form`） | 显式报错 |
| 脱敏与主题级改写 | 绿联笔记的 `title`、`digest`、`tags`、`categories` 与正文均复用 `sanitizeCorporate`（保护完整 URL）；**`sanitizeSensitiveTopics` 对所有命中 permalink 的文章生效（我方决定，含 `network-proxy-gradle-troubleshooting` 与 `cocostennis/part-three/`）**，因为微信审核口径更严 |

## 7. 封面流水线（`wechat-cover.js`）

采用与 `baoyu-cover-image` 一致的**解耦设计**：底图与标题叠层分离。

### 优先级

1. `--cover <path>`（成图直传）：仅缩放/居中裁剪为 `900×383` PNG（或直接复用合规尺寸），跳过底图生成与叠标题。
2. `--cover-bg <path>`（外部无字底图，如对话里 `image-generator` 产出）：跳过生图，直接进入 Chrome headless 叠标题。
3. **本地文生图 `mflux`（`z-image-turbo`）**：
   - 依赖放在根 `pyproject.toml` 的 `[dependency-groups] wechat-cover`（仅 `darwin` + `arm64`），通过 `scripts/uv-run.sh` 调用；
   - 默认参数：模型 `z-image-turbo`（8-bit 量化优先，M5 Pro 48 GB 内存轻松承载；可经环境变量覆盖量化位数或本地模型路径）、直出 `2.35:1` 近似比例（如 `1056×448` 或 builder 按模型步长对齐）、固定 `steps` 与由 `source + prompt` 派生的确定性 `seed`、负向/约束词明确要求 **无任何文字/字母/水印**；
   - Prompt 构造：首版**仅使用确定性规则**把（脱敏后的）文章 `title` / `description` / `tags` / `categories` 映射到英文无字视觉氛围描述，也支持 `--cover-prompt` 手动覆盖（**我方决定：将可选的 Ollama `qwen4:latest` prompt 改写延后到 v2**，减少首版额外 HTTP 依赖与测试面）；
   - **缓存**：底图按 `sha256(prompt + model + width + height + seed + version)` 缓存在 `.cache/syndicate/wechat/<id>/cover-bg.png`，改标题不会重跑文生图；`--regen-cover` 可强制重生成。
4. **纯代码渐变几何兜底**：当 `mflux` 未安装或 `--cover-provider gradient` 时，用内置 SVG 几何科技风渐变底图进入叠标题，保证管线始终可离线跑通（并在终端显式提示本次使用了兜底底图）。

### Chrome headless 叠标题

- 固定画布 `900×383`（`2.35:1`，公众号头条标准比例）。
- 底层：底图 `object-fit: cover` + 暗角/线性渐变遮罩（确保浅色文字在任意底图上都有高对比度）。
- 前景：右上或左上分类小标签（如 `iOS 开发` / `工程实践`）、主标题（最多 2–3 行自适应字号，中文安全断行）、底部轻品牌角标 `主线程之外`。
- 输出：`.cache/syndicate/wechat/<id>/cover.png`，使用 `htmlBlockToImage.js` 相同的 Chrome headless 截图机制。

## 8. Chrome CDP 与登录态管理

- 启动参数：独立 `--user-data-dir=.cache/syndicate/wechat/chrome-profile`、`--remote-debugging-port=0`（读取 `DevToolsActivePort` 或 stdout 端口，避免端口冲突）、`--no-first-run`、`--no-default-browser-check`、非无头模式（便于首次扫码与人工目视核对）。
- **连接策略**：启动前检测 `DevToolsActivePort` 是否已有存活的独立 Chrome 实例，有则复用，无则拉起；命令结束默认**断开 WebSocket 而保留可选策略或优雅关闭**——关闭 Chrome 会自动保留 `--user-data-dir` 中的 Cookie 与 localStorage，下次运行直接复用登录态直到微信服务端 3–4 天 TTL 到期。
- **登录检测**：打开 `mp.weixin.qq.com` 后判断 URL 是否含 `token=` 且进入后台；若停在扫码登录页，输出提示并轮询等待用户在窗口内扫码（超时干净退出，不写入脏状态）。
- **编辑器操作**：通过 CDP 执行 DOM 注入、模拟剪贴板富文本粘贴（参考 `zhihu-browser.js` 的 `DataTransfer` + `ClipboardEvent('paste')` 思路）与文件上传（`DOM.setFileInputFiles` 上传封面与本地图片，若微信编辑器图片上传走剪贴板/按钮则实测后二选一，写入后统一校验 `mmbiz.qpic.cn`）。
- **安全性**：只连接 `127.0.0.1` 调试端口；独立 Profile 目录设为 `0700` 且确保被 `.gitignore` 覆盖；不读取或导出用户日常 Chrome 的任何数据。

## 9. 状态机、幂等与风险控制

- 沿用 `manifest.js` 的 `fsync(tmp) → rename → fsync(dir)` 原子写与 `withLock` 并发锁（`hugo-export`、`wechat-draft`、`wechat-<sourceSha>`）。
- 第一版状态流：`selected` → `creating` → `drafted`。
  - **写前落盘**：新建草稿前先写 `phase=creating`；编辑器产生草稿 ID（纯数字 `appmsgid`）后立即落盘 `draft_id`（`url` 保持 `null`），再写正文与上传图片/封面。
  - **既有草稿漂移与消失保护（我方决定，与知乎一致）**：
    - 重跑 `draft` 更新 `phase=drafted` 条目时，先打开对应 `draft_id` 核对 `remote_content_hash`；若远端草稿已被人工改过，**中止覆盖**并提示核对后用 `adopt` 同步本地记录。
    - 若已记录的 `draft_id` 在草稿箱中已不存在（被人工发表或删除），**显式报错中止**，绝不静默另建一篇重复草稿。
  - **回读核对**：保存草稿后重新打开编辑页（运行期内存拼入 `token=`），核对标题、正文纯文本归一化形状、图片数量与托管域名、封面状态；一致后落盘 `phase=drafted`、`output_hash` 与 `remote_content_hash`。
  - **中断恢复**：若 `phase=creating` 且 `draft_id` 为空，绝不盲目自动新建第二篇，报错提示人工去后台查到 `appmsgid` 后用 `adopt <path> <appmsgid> --platform wechat` 认领；若 `draft_id` 非空，直接复用原草稿继续刷新写入。
  - **风控提示**：检测到微信后台返回操作频繁 / 登录异常 / 安全验证弹窗时立即停止本次提交，保留已有 `draft_id` 与本地状态，不重试。

## 10. 测试与验收

### 离线单测（`npm test`，CI 必跑）

- `args.test.js`：覆盖 `--platform wechat` 参数校验、禁止 `--yes`/`--update`、封面与 `adopt` 相关 flag、标题/摘要超长报错。
- `wechat-format.test.js`：覆盖标题/段落/代码块/表格/引用、外链与 GFM 脚注编号转换、`video`/`youtube` 降级、脱敏与 URL 保护（含 `sanitizeSensitiveTopics` 命中非绿联文章与 `sanitizeCorporate` 覆盖 tags/categories）、外部图片报错与本地 `.svg` 栅格化标记、HTML 卡片与 Mermaid 占位符、危险 HTML/未知短代码拦截。
- `wechat-cover.test.js`：覆盖 4 级优先级（`--cover` / `--cover-bg` / `mflux` mock / `gradient`）、底图缓存命中与 `--regen-cover`、prompt 构造与无文字约束、输出尺寸校验。
- `wechat-publish.test.js`：假浏览器适配层 + 崩溃注入，验证 `selected → creating → drafted`、复用缓存产物不重跑 `mflux`、既有草稿漂移中止与缺失报错、`adopt` 恢复、登录未就绪退出、回读不一致不误标 `drafted`、风控拒绝停止重试。
- `cli.test.js`：`status --check` 覆盖 `wechat` 状态目录（含拒绝 `token=` 与重复 `draft_id`），确保无 Chrome/无 `mflux` 也能离线通过。

### 实机验收（本机）

1. **Chrome CDP 独立 Profile 登录复用**：首次运行 `draft` 扫码登录保存草稿；关闭 Chrome 后隔天/重启再跑第二篇，确认无需重新扫码直接复用登录态。
2. **`mflux` 封面生成实测**：在 M5 Pro 上安装 `wechat-cover` 依赖组，生成一张 `2.35:1` 无字底图 + 叠标题成 `900×383` PNG，目视核对构图、对比度和中文断行。
3. **真实文章草稿回读**：选 1 篇纯文字稿 + 1 篇含本地图片/Mermaid/表格/脚注/外链的稿件（如带脱敏规则的绿联笔记），推入公众号草稿箱，在后台手机预览与编辑器里核对排版、代码框滑动、图片清晰度、文末参考链接与封面裁切效果。

## 11. 留给实现的细节（Builder 可自行决定）

- `mp.weixin.qq.com` 编辑器当前 DOM 选择器、草稿保存按钮、封面上传交互与 `appmsgid` 提取方式（以实机打开的后台为准）。
- `wechat-format.js` 的具体配色与字号微调（保持简洁技术风、深浅色模式可读）。
- `mflux` 调用时按模型维度对齐的具体像素宽高（满足 `2.35:1` 附近且符合模型整除约束），以及 `uv` 环境中的具体版本号锁定。
- `zhihu-mermaid.js` 与 Chrome headless Mermaid 渲染之间的代码复用/抽离方式（不破坏知乎已有行为）。
- 封面标题叠层 HTML/CSS 模板的具体排版参数。
