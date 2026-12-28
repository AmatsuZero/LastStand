# Last Stand

基于 [Hugo](https://gohugo.io/) + [PaperMod](https://github.com/adityatelange/hugo-PaperMod) 主题搭建的个人技术博客。

> 站点地址：<https://amatsuzero.github.io/LastStand/>

---

## 📁 目录结构

```
LastStand/
├── archetypes/           # 新文章模板
├── assets/
│   └── css/extended/     # 自定义 CSS（PaperMod 自动加载）
│       └── details.css   # 折叠块样式
├── content/posts/        # 文章正文（每篇一个目录，含同目录图片资源）
├── layouts/
│   ├── _markup/          # 自定义 markdown 渲染钩子（如 mermaid）
│   ├── partials/         # 局部模板（如 footer 注入 mermaid 脚本）
│   └── shortcodes/       # 自定义 shortcode（如 details 折叠块）
├── obsidian/             # Obsidian 知识层（Library 为本地生成镜像）
├── public/               # Hugo 构建产物（`hugo` 命令生成）
├── scripts/
│   ├── obsidian-vault/   # 知识库导出器与测试
│   ├── syndicate/        # 掘金与知乎发布工具
│   ├── ecool/            # ecool 站点文章导入器（macOS 本地工具）
│   ├── ecool-experiences/# 经验栏目导入器
│   └── ecool-topics/     # 专题栏目导入器
├── package.json          # npm workspace 根（统一管理 Node 工具依赖）
├── package-lock.json     # Node 依赖锁文件
├── pyproject.toml         # Python 工具项目与可选依赖组
├── uv.lock                # Python 依赖锁文件
├── .python-version        # Python 版本约束
├── .nvmrc                # Node 版本（22）
├── themes/PaperMod/      # PaperMod 主题
└── hugo.toml             # 站点配置
```

---

## 🚀 本地开发

```bash
# 启动 dev server，包含草稿，端口 1313
hugo server --buildDrafts

# 仅构建静态文件到 public/
hugo

# 新建一篇文章
hugo new content posts/MyArticle/index.md
```

文章默认 `draft = true`，发布前请改为 `false`。

### Node 工具（npm workspace）

`scripts/` 下的 Node 工具统一由根 `package.json` 的 workspace 管理，共享 `package-lock.json` 与提升后的 `node_modules/`；新增工具只需在 `workspaces` 加一个子包目录（子包只声明自身依赖，`type: module` 用 `.js` 后缀）：

```bash
npm ci --ignore-scripts   # 安装所有 workspace 依赖
npm test                  # 跑全部 workspace 测试
```

CI 的 Syndicate checks 步骤只做离线检查（装依赖 + 测试 + `status --check`），**不发文章、不带凭证**。

### Python 工具（uv）

仓库中的 Python 工具统一使用根目录 `.python-version`、`pyproject.toml` 和 `uv.lock`，包括 shell、Node.js 和 Git hook 调用的 Python 子进程。需要先安装 `uv`；日常命令通过 `uv run --locked` 执行。普通脚本只用标准库；MLX、PyTorch 等较重的依赖放在用途明确的可选组，不会随默认命令安装：

可复用的仓库工具放在 `scripts/` 下，并使用同一套 uv 项目与锁文件。被文章或 Obsidian 笔记以相对路径引用的示例/附件脚本保留在原位置，避免搬迁后链接失效；运行时仍通过根项目的 uv 环境，不另建 `requirements.txt` 或独立虚拟环境。

```bash
uv run --locked python scripts/obsidian-vault/export.py --check
uv run --locked python scripts/test_kb.py
uv run --locked python -m unittest discover -s scripts/ugreen-kb -p 'test*.py'
uv run --locked python scripts/obsidian-vault/test_export.py

# Apple Silicon 本地 Qwen 旁白试听
UV_PROJECT_ENVIRONMENT=.cache/video-studio/runtimes/mlx-tts uv sync --locked --group video-tts
node scripts/video-studio/experiments/tts/audition.mjs

# Hunyuan3D 文章中的 PyTorch 探针（需要时再安装）
uv run --locked --group hunyuan3d-research python content/posts/hunyuan3d-macos-mlx/dino-position-probe.py --help
```

`video-tts` 试听环境和 Hugging Face 模型缓存固定放在 `.cache/video-studio/`；依赖版本统一记入根级 `uv.lock`，不再维护单独的 requirements 锁文件。

> **平台限制**：`scripts/ecool/importer.js` 用 macOS 专属的 `renameatx_np`（`RENAME_EXCL | RENAME_NOFOLLOW_ANY`）做防竞态的原子目录提交，Linux 无等价 API。依赖这条路径的 9 个测试在非 macOS 上会自动跳过；其余测试照跑。该导入器是 macOS 本地工具（依赖浏览器 CDP 会话），无需在 Linux 上做跨平台改造。

---

## 🧠 Obsidian 知识库

仓库同时提供基于 Obsidian 核心功能的学习知识层。Hugo 的 `content/` 仍是博客原文的唯一事实源；`obsidian/Library/` 是由脚本生成的本地只读镜像。

### 目录结构

```text
obsidian/
├── Home.md               # 知识库首页
├── MOCs/                 # 前端、iOS、AI、项目实践、面试等主题入口
├── Notes/                # 个人理解、问题与总结
├── Templates/            # 学习笔记模板
├── Views/                # Obsidian Bases 视图
├── .obsidian/            # 可复现的核心配置
└── Library/              # 从 content/ 生成，不提交 Git
```

### 生成并打开知识库

在仓库根目录运行：

```bash
uv run --locked python scripts/obsidian-vault/export.py
```

随后在 Obsidian 中将仓库里的 `obsidian/` 目录作为 Vault 打开，并从 `Home.md` 开始浏览。

> `Library/` 会在重新导出时被替换，请勿直接修改。博客原文写入 `content/`，个人学习内容写入 `Notes/`。

### 日常工作流

1. 从 `Home.md` 或 `MOCs/` 选择主题和原文。
2. 使用 `Templates/学习笔记.md` 在 `Notes/` 中创建笔记。
3. 在笔记的 `source_notes` 属性中链接对应的 `Library/` 原文。
4. 修改博客内容后重新运行导出命令。

检查本地镜像是否最新且链接、资源完整：

```bash
uv run --locked python scripts/obsidian-vault/export.py --check
```

重新生成镜像并输出文章、资源、链接及兼容性统计：

```bash
uv run --locked python scripts/obsidian-vault/export.py --report
```

如需显式指定路径：

```bash
uv run --locked python scripts/obsidian-vault/export.py \
  --source content \
  --vault obsidian
```

导出器只依赖 Python 3 标准库。运行测试：

```bash
uv run --locked python scripts/obsidian-vault/test_export.py
```

---

## ✍️ 写作功能与约定

### 1. Front Matter

每篇文章顶部必须有：

```toml
+++
date = '2026-05-30T10:00:00+08:00'
draft = true
title = '文章标题'
tags = ['Cocos', 'iOS']
categories = ['前端开发']
+++
```

- `tags`、`categories` 写中文或英文都可以，会自动生成索引页
- 单篇文章目录名建议用 PascalCase；系列文章建议使用父目录 + kebab-case 子目录（如 `CocosTennis/part-two/`）

### 2. 图片与本地资源

建议每篇文章一个独立目录（page bundle 模式）：

```
content/posts/MyArticle/
├── index.md
├── cover.png
└── diagram.svg
```

在文章里直接相对引用：

```markdown
![alt text](cover.png)
```

### 3. 代码块折叠（自定义 shortcode）

文章里有超长代码块时，使用 `details` shortcode 包裹，浏览器会渲染成可折叠的块：

```markdown
{{</* details summary="点击展开完整代码" */>}}
​```cpp
// 你的代码...
​```
{{</* /details */>}}
```

参数：
- `summary`（可选）：折叠标题，默认 "展开/收起"
- `open="true"`（可选）：默认展开，例如 `{{</* details summary="重要说明" open="true" */>}}`
- 简写：`{{</* details "标题" */>}}`（位置参数）

实现见 `layouts/shortcodes/details.html` + `assets/css/extended/details.css`，
配套样式自动跟随 PaperMod 浅色/深色主题切换。

### 4. Mermaid 图表

在 markdown 里直接写：

````markdown
```mermaid
flowchart TD
    A --> B
```
````

实现机制：
- `layouts/_markup/render-codeblock-mermaid.html` 把 ` ```mermaid ` 代码块渲染为 `<pre class="mermaid">`
- `layouts/partials/extend_footer.html` 在使用了 mermaid 的页面动态加载 `mermaid.esm.min.mjs`（CDN）
- 主题感知：`document.documentElement[data-theme]` 切换 dark/default 主题

⚠️ Mermaid 对**深度嵌套子图 + 多个 LR direction**布局不稳定，遇到这种"分层架构图"时建议改用纯 HTML/CSS 静态卡片（参考 `CocosTennis/part-two/index.md` 的 `.arch-diagram` 和 `.flow-timeline` 实现）。

### 5. 内联 HTML / CSS

`hugo.toml` 已开启 `[markup.goldmark.renderer] unsafe = true`，可以在 markdown 里直接写 HTML/CSS：

```markdown
<div class="my-component">
  <style>.my-component { ... }</style>
  ...
</div>
```

适合写复杂的架构图、时间线等 Mermaid 难以胜任的可视化。

### 6. 标签与分类

- `tags = ['xxx']` → 自动生成 `/tags/xxx/`
- `categories = ['yyy']` → 自动生成 `/categories/yyy/`
- 多个标签/分类同时存在，文章会出现在所有对应索引页

### 7. 文章间相对链接

```markdown
[前文](../part-one/)
```

---

## 🎨 自定义扩展

### 添加新的 CSS

放在 `assets/css/extended/` 下任意 `.css` 文件，PaperMod 会自动 `resources.Match "css/extended/*.css"` 合并打包。

### 添加新的 Shortcode

新建 `layouts/shortcodes/<name>.html`，使用：

```markdown
{{</* name param1="value" */>}}
内容
{{</* /name */>}}
```

模板内可用：
- `.Get "param1"` 或 `.Get 0`（位置参数）
- `.Inner`（块内文本）
- `.Page.RenderString` 把 Inner 当 markdown 渲染

### 添加新的 Markdown 渲染钩子

放在 `layouts/_markup/`：
- `render-codeblock-<lang>.html` — 自定义某语言代码块渲染
- `render-image.html` — 自定义图片渲染
- `render-link.html` — 自定义链接渲染

---

## 🛠️ 站点配置（hugo.toml）

主要字段：

```toml
baseURL = 'https://amatsuzero.github.io/LastStand/'
locale = 'zh-cn'
title = 'Last Stand'
theme = 'PaperMod'

[markup.goldmark.renderer]
unsafe = true              # 允许内联 HTML（必须开启）

[taxonomies]
tag = 'tags'
category = 'categories'
```

如需更多 PaperMod 配置项（如导航、SEO、评论、社交链接），参考 [PaperMod Wiki](https://github.com/adityatelange/hugo-PaperMod/wiki/Variables)。

---

## 📤 同步到掘金和知乎（syndicate）

在 `scripts/syndicate/` 中逐篇选入、预览和发布本站文章。两平台都接受已发布的 Hugo 正文页，包括已发布的 `ugreen-notes`，并拦截草稿和栏目页。省略 `--platform` 默认为掘金。 [知乎接入设计](docs/superpowers/specs/2026-12-09-zhihu-syndicate-design.md)

### 掘金准备

```bash
# 依赖在根 workspace 统一安装
npm ci --ignore-scripts

# 首次使用需登录掘金（会话存 ~/.config/juejin-cli/）
./node_modules/.bin/juejin auth setup   # 首次装专用 Chromium
./node_modules/.bin/juejin auth login   # 浏览器登录掘金
./node_modules/.bin/juejin auth status --json  # 确认 ok: true
```

> 登录也可直接导入浏览器 Cookie：`./node_modules/.bin/juejin auth import --file <playwright-cookies.json>`。

### 掘金发布流程

所有命令从仓库根执行。

**1. 选入已发布的正文页**

```bash
npm run syndicate -- select content/posts/ios-keyboard-webkit-microphone-boundary/index.md \
  --title "iOS 语音输入法为什么要在键盘里放一个 WKWebView？" \
  --brief "50–100 字摘要，概括问题、方法和结果" \
  --category iOS \
  --tags "iOS,WebKit"
```

| 参数 | 说明 |
|---|---|
| `--title` | 掘金文章标题（必填，导出模板只有正文、无 H1 可推断） |
| `--brief` | 50–100 字摘要（必填，长度按平台计数） |
| `--category` | 掘金分类名或 ID，见下方查询 |
| `--tags` | 逗号分隔的标签名或 ID，必须是平台已存在的 |
| `--cover` | 可选，封面图路径或 URL |

选入后生成 `scripts/syndicate/state/juejin/synd-<8位hex>.json`，记录文章与掘金文章的映射。该文件**需提交进仓库**（`status --check` 会拒绝未提交的状态文件，防止多机重复创建）。

**2. 预览转换结果**：

```bash
npm run syndicate -- preview content/posts/ios-keyboard-webkit-microphone-boundary/index.md
```

产物在 `.cache/syndicate/<id>/article.md`（gitignore）。工具会处理：
- 文首插入「本文首发于」回链
- 剥离本站脚注的 `<link>`/`<script>` 资源引用
- 修复 mermaid 边标签里的全角标点（`：`/`、`/`，`→ 半角），否则掘金不渲染整块图
- 本站短代码由 Hugo 展开；站内链接回链本站 permalink
- 附件（mp4/srt/zip/图片）改绝对 URL；`<video>` 降级为可点击链接（掘金不渲染裸 HTML video）
- 非白名单原始 HTML 报错

**3. 查看真实渲染（强烈建议）**：本地产物不等于掘金渲染效果。先用 CLI 建**私有草稿**（只有自己可见，不会公开）：

```bash
cd scripts/syndicate
# 把 preview 产物加上 frontmatter 后建草稿
JUEJIN_AUTO_UPDATE=0 ./node_modules/.bin/juejin draft create <草稿文件> --json
# 返回 preview_url，去掘金网页看 mermaid/脚注/表格/链接的真实效果
```

> mermaid、脚注、video 等渲染坑只能靠私有草稿发现，本地校验看不出来。CLI 没有删除草稿命令，看完需在掘金网页手动删。

**4. 正式发布**（看过渲染效果后）：

```bash
npm run syndicate -- publish content/posts/ios-keyboard-webkit-microphone-boundary/index.md --yes
```

`publish --yes` 会公开发布，`publish --update` 更新已登记的文章。省略两个标志时输出 dry-run。提交需要当前预览和有效摘要。

### 查询平台分类/标签

标签必须是掘金已存在的精确名称或 ID，否则会被拒（实测「网络」不存在、「网络协议」才存在）：

```bash
cd scripts/syndicate
JUEJIN_AUTO_UPDATE=0 ./node_modules/.bin/juejin category list --json   # 分类及 ID
JUEJIN_AUTO_UPDATE=0 ./node_modules/.bin/juejin tag search "iOS" --json # 标签及 ID
```

### 掘金专栏对齐（与公众号合集一致）

掘金已创建 5 个个人专栏，归类规则与 [scripts/syndicate/src/cli.js](scripts/syndicate/src/cli.js) 中的 `defaultWechatCollection` 保持一致：

| 专栏名称 | `column_id` | 适用范围 |
|---|---|---|
| `3D 球场项目` | `7723616472900091942` | `content/posts/CocosTennis/**` |
| `PC 开播与音视频` | `7723804410740031514` | `PCHelper/**`、`ElectronSwiftTRTCAddon/**` |
| `KMP 与跨平台` | `7723798138158514185` | `KMM/**`、`KMMAIReadPractice/**`、`swift-on-android/**`、`swift-android-subtitle-sdk/**`、`ugreen-notes/*kmp*` |
| `端侧 AI SDK` | `7723714947998122022` | `content/posts/OnDeviceAIKit/**` |
| `工程化与排障手记` | `7723582310915014706` | 其余原创工程与排障文章 |

> **注意**：当前 `npm run syndicate -- publish` **尚未**自动传递 `--columns`。发布已有掘金草稿时，请直接调用 `juejin` CLI 并显式带上 `--columns <column_id>`（否则文章不会进入专栏），同时记得在发布完成后回写对应的 `scripts/syndicate/state/juejin/synd-*.json`：
>
> ```bash
> JUEJIN_AUTO_UPDATE=0 JUEJIN_AUTO_INSTALL_SKILL=0 ./node_modules/.bin/juejin article publish \
>   --draft <draft_id> --columns <column_id> --json
> ```
>
> 截至 2026-12-28，剩余 12 篇待发草稿归属为：`KMP 与跨平台`（`7723798138158514185`，4 篇 `ugreen-notes/*kmp*`）和 `端侧 AI SDK`（`7723714947998122022`，8 篇 `OnDeviceAIKit`）。
>
> **已有文章补收录**：`juejin-cli` v0.2.8 没有独立的「将已发布文章收录进专栏」命令；请勿用重发草稿替代（会占每日发文额度）。直接在掘金网页端「创作者中心 → 内容管理 → 专栏管理 → 管理内容 → 添加文章」勾选收录即可。
>
> **查询与维护专栏**：
> ```bash
> JUEJIN_AUTO_UPDATE=0 JUEJIN_AUTO_INSTALL_SKILL=0 ./node_modules/.bin/juejin column list --json
> JUEJIN_AUTO_UPDATE=0 JUEJIN_AUTO_INSTALL_SKILL=0 ./node_modules/.bin/juejin column update <column_id> --cover <path> --json
> ```

### 更新已发文章

原文改动后，先重新 `preview`，再用 `--update` 更新（复用已记录的 `draft_id`，不会重复发文）：

```bash
npm run syndicate -- preview content/posts/ios-keyboard-webkit-microphone-boundary/index.md
npm run syndicate -- publish content/posts/ios-keyboard-webkit-microphone-boundary/index.md --update
```

> `--update` 与 `--yes` 互斥：首次发布用 `--yes`，更新用 `--update`。更新后回写 `article_id`；若 ID 发生变化会记入 `previous_article_id` 并打印告警——工具不假设「重新发布后 article_id 不变」。

### 状态检查

```bash
npm run syndicate -- status          # 联网核对（需登录），看已发/待更新/孤儿
npm run syndicate -- status --check  # 离线检查（CI 用），发现状态文件问题则非零退出
```

CI 每次部署前执行 `npm test` 和两平台的离线 `status --check`。

### 脱敏外发绿联工作笔记

`content/posts/ugreen-notes/**` 原本被硬性排除（含公司语境）。确认要外发时，工具会在**发布产物层**自动脱敏（源文件不动、博客本站保留完整版）：公司名/项目名/内网域名等专有名词替换为通用名（`UgreenHome→mainapp`、`ugreeniot.com→corp.example.com`、`ugreen001→builduser`），通用技术词（内网/Nexus/BLFD/MR 编号）保留。文首回链的完整 URL 受保护，不会被脱敏改坏。

```bash
npm run syndicate -- select content/posts/ugreen-notes/<slug>/index.md \
  --title "..." --brief "..." --category 后端 --tags "CI/CD,GitLab"
npm run syndicate -- preview content/posts/ugreen-notes/<slug>/index.md
# 检查 .cache/syndicate/<id>/article.md 无公司名残留后再发
npm run syndicate -- publish content/posts/ugreen-notes/<slug>/index.md --yes
```

批量发布清单见 `docs/plans/2026-12-09-publish-manifest.md`（32 篇）；其中 category/tags 需用平台精确名，掘金没有「游戏开发」分类，Cocos 系列归「前端」。

### 掘金发布限制（实测，务必注意）

1. **短时间连续发布会触发账号限流**：实测连续发布 3 篇时，第 3 篇被掘金 API 拒绝——「抱歉，您的账户目前受到限制，暂时无法发布文章」。遇到这个错误时**不要立刻重跑**（会加重限制），等几小时到一天再发；工具会把状态停在 `publishing`，恢复后重跑同一条命令会复用已落盘的 `draft_id`，不会重复建草稿。
   - **恢复后仍要控节奏**：实测账号恢复后发 1 篇成功、紧接着发第 2 篇立刻又受限。限流按"短窗口内发布次数"计，批量发布时**每篇之间要留足间隔**（清单建议每天 1–2 篇），不要一篇成功后马上连发。
   - **这是账号级限制，不是 CLI 的问题**：实测网页端点「发布」同样报这句话。所以遇到后不要换途径重试，CLI 和网页都发不了，只能等。
   - **不要用 `--dry-run` 判断限制是否解除**：`juejin article publish --draft <id> --dry-run` 是只读、不触发真实发布接口，即使账号仍受限也返回 `ok: true`，会误导。唯一可靠的验证是真发。
   - 公开提交超时会保留 `publishing` 或 `republishing` 状态。先到网页核对草稿和已发文章，再根据结果修正状态记录。CLI 会拦截这类结果未知的重复提交。
2. **category/tags 必须是平台已存在的精确名称或 ID**，否则建草稿/发布被拒（实测「网络」不存在、「网络协议」才存在）。大小写也要注意：平台标签是 `Webkit` 不是 `WebKit`，CLI 大小写不敏感会让你误以为写对了。发布前用 `juejin tag search` / `category list` 核对。
3. **掘金不渲染裸 HTML `<video>` 标签**（防 XSS 过滤），工具已降级为可点击链接；视频 URL 本身可访问不代表能内嵌。
4. **mermaid 边标签 `|...|` 里的全角标点**（`：`/`、`/`，`）会让整块图不渲染，工具已自动替换为半角/空格。
   - **手写 HTML 架构图卡片**（`<div class="arch-diagram">` 等）掘金不渲染 CSS 样式，会显示成没有层级的裸文本。工具已自动把这些 div 降级成 Markdown 结构（`####` 层标题 + 加粗节点 + `↓` 箭头，保留全部文字信息）；博客本站不受影响，仍是彩色架构图。
5. **发布后文章可能短暂 404**：CLI 提示「提交后仍可能需要审核」，可用 `juejin article get <article_id> --json` 回读确认（`audit_status` 有值即已受理），不必因 URL 暂时 404 就重发。

### 已知边界

- 发布和更新按篇确认
- 掘金图片回源本站绝对 URL
- nonce 回读与 `article publish` 幂等性在真发中已跑通首次发布，更新场景的 article_id 稳定性由回写+告警兜底，不依赖假设

### 知乎发布流程

在仓库根运行 `npm ci --ignore-scripts`。本地选入、预览和离线校验需要 Node 与 Hugo。远端操作需要支持 `--mcp` 的 macOS Safari WebDriver。CLI 启动自己的 Safari 会话，看到知乎登录页时，在该窗口扫码登录并把编辑页留在前台。命令会等待页面准备就绪。Safari 决定后续命令能否复用登录态。

```bash
article=content/posts/swift-on-android/index.md
npm run syndicate -- select "$article" --platform zhihu
npm run syndicate -- preview "$article" --platform zhihu
npm run syndicate -- draft "$article" --platform zhihu
npm run syndicate -- publish "$article" --platform zhihu --yes
```

预览 HTML 位于 `.cache/syndicate/zhihu/<id>/article.html`。Mermaid 在提交草稿时渲染成 PNG，PNG 和 JPG 站内图片会上传到知乎图床。站外图片可下载到对应 Hugo 资源目录后再选入。视频以样片链接展示，简单脚注转成知乎注释，复杂脚注保留为文末参考。草稿命令重新打开编辑页核对后会返回真实的草稿链接。

```bash
# 已在知乎手动发布或存草稿时，先核对并登记现有链接
npm run syndicate -- adopt "$article" https://zhuanlan.zhihu.com/p/2114047854075565007 --platform zhihu

# 原文修改后，在原知乎文章上更新
npm run syndicate -- preview "$article" --platform zhihu
npm run syndicate -- publish "$article" --platform zhihu --update

npm run syndicate -- status --platform zhihu
npm run syndicate -- status --platform zhihu --check
```

知乎状态保存在 `scripts/syndicate/state/zhihu/`，按篇提交到 Git。遇到风控提示，CLI 保留草稿和已有文章 ID。出现提交结果未知时，先回读远端，同一预览哈希回读匹配后补记发布结果。也可检查远端后使用 `adopt` 更新映射。确认远端手工改动再认领，可以把该版本作为下一次更新的基线。平台提示重试时间时按提示恢复。

### 知乎专栏对齐（与公众号 / 掘金一致）

知乎已创建 5 个个人专栏（与 `defaultWechatCollection` 规则一致，已配齐定制封面）。当前 [scripts/syndicate/src/zhihu-browser.js](scripts/syndicate/src/zhihu-browser.js) 尚未自动选择专栏，新发文章后需在知乎专栏页「收录内容」或文章发布设置中手动归类：

| 专栏名称 | 专栏 ID | 链接 |
|---|---|---|
| `3D 球场项目` | `c_2120798309061222434` | https://www.zhihu.com/column/c_2120798309061222434 |
| `PC 开播与音视频` | `c_2120798385833763160` | https://www.zhihu.com/column/c_2120798385833763160 |
| `KMP 与跨平台` | `c_2120798521498649733` | https://www.zhihu.com/column/c_2120798521498649733 |
| `端侧 AI SDK` | `c_2120798425243506226` | https://www.zhihu.com/column/c_2120798425243506226 |
| `工程化与排障手记` | `c_2120798464644748946` | https://www.zhihu.com/column/c_2120798464644748946 |

> 注：截至 2026-12-28 已收录 49/50 篇；`synd-a16e3a5d`（《网络 / 代理 / Gradle 问题修复记录》）线上已 404（疑因代理相关内容被删除），暂不处理。

---

## 📦 部署

GitHub Pages 自动部署到 `gh-pages` 分支或 `/docs` 目录，构建命令：

```bash
hugo --minify
```

产物在 `public/`。

---

## 🔗 相关文档

- [Hugo 官方文档](https://gohugo.io/documentation/)
- [PaperMod Wiki](https://github.com/adityatelange/hugo-PaperMod/wiki)
- [Mermaid 文档](https://mermaid.js.org/intro/)
- [Goldmark Markdown](https://github.com/yuin/goldmark)（Hugo 默认 markdown 引擎）
