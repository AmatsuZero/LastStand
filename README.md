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
│   ├── syndicate/        # 对外发布工具（见「同步到掘金」）
│   ├── ecool/            # ecool 站点文章导入器（macOS 本地工具）
│   ├── ecool-experiences/# 经验栏目导入器
│   └── ecool-topics/     # 专题栏目导入器
├── package.json          # npm workspace 根（统一管理 Node 工具依赖）
├── package-lock.json     # 统一锁文件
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
python3 scripts/obsidian-vault/export.py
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
python3 scripts/obsidian-vault/export.py --check
```

重新生成镜像并输出文章、资源、链接及兼容性统计：

```bash
python3 scripts/obsidian-vault/export.py --report
```

如需显式指定路径：

```bash
python3 scripts/obsidian-vault/export.py \
  --source content \
  --vault obsidian
```

导出器只依赖 Python 3 标准库。运行测试：

```bash
python3 scripts/obsidian-vault/test_export.py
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

## 📤 同步到掘金（syndicate）

把本站文章转发到[稀土掘金](https://juejin.cn)。工具在 `scripts/syndicate/`，**显式选入、默认 dry-run、不会自动全量发布**。设计文档见 `docs/plans/2026-12-09-external-publish-tool-design.md`。

### 准备

```bash
# 依赖在根 workspace 统一安装
npm ci --ignore-scripts

# 首次使用需登录掘金（会话存 ~/.config/juejin-cli/）
./node_modules/.bin/juejin auth setup   # 首次装专用 Chromium
./node_modules/.bin/juejin auth login   # 浏览器登录掘金
./node_modules/.bin/juejin auth status --json  # 确认 ok: true
```

> 登录也可直接导入浏览器 Cookie：`./node_modules/.bin/juejin auth import --file <playwright-cookies.json>`。

### 发布流程

所有命令从仓库根执行。

**1. 选入文章**（只有选入的才会发，`content/posts/ugreen-notes/**` 内部笔记被硬性排除）：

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

> **注意**：`publish --yes` 会走到 `article publish`，**公开发布**。不带 `--yes` 则只 dry-run。首次发布前必须 `preview` 过，且摘要校验通过。

### 查询平台分类/标签

标签必须是掘金已存在的精确名称或 ID，否则会被拒（实测「网络」不存在、「网络协议」才存在）：

```bash
cd scripts/syndicate
JUEJIN_AUTO_UPDATE=0 ./node_modules/.bin/juejin category list --json   # 分类及 ID
JUEJIN_AUTO_UPDATE=0 ./node_modules/.bin/juejin tag search "iOS" --json # 标签及 ID
```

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

CI 每次部署前自动跑 `npm test` 和 `status --check`，**不带凭证、不会真发**。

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
   - **若你在网页手动发布成功**：把文章 URL 里的 `article_id`（`https://juejin.cn/post/<id>` 中的数字）发回，由 `syndicate` 回写状态文件；否则工具侧会一直停在 `publishing`，重跑会再次尝试发布，造成重复。
2. **category/tags 必须是平台已存在的精确名称或 ID**，否则建草稿/发布被拒（实测「网络」不存在、「网络协议」才存在）。大小写也要注意：平台标签是 `Webkit` 不是 `WebKit`，CLI 大小写不敏感会让你误以为写对了。发布前用 `juejin tag search` / `category list` 核对。
3. **掘金不渲染裸 HTML `<video>` 标签**（防 XSS 过滤），工具已降级为可点击链接；视频 URL 本身可访问不代表能内嵌。
4. **mermaid 边标签 `|...|` 里的全角标点**（`：`/`、`/`，`）会让整块图不渲染，工具已自动替换为半角/空格。
   - **手写 HTML 架构图卡片**（`<div class="arch-diagram">` 等）掘金不渲染 CSS 样式，会显示成没有层级的裸文本。工具已自动把这些 div 降级成 Markdown 结构（`####` 层标题 + 加粗节点 + `↓` 箭头，保留全部文字信息）；博客本站不受影响，仍是彩色架构图。
5. **发布后文章可能短暂 404**：CLI 提示「提交后仍可能需要审核」，可用 `juejin article get <article_id> --json` 回读确认（`audit_status` 有值即已受理），不必因 URL 暂时 404 就重发。

### 已知边界

- 第一版只做掘金，知乎/其他平台未接入
- 不支持批量同步（避免误发），逐篇手动
- 图片回源本站绝对 URL，未上传掘金 CDN
- nonce 回读与 `article publish` 幂等性在真发中已跑通首次发布，更新场景的 article_id 稳定性由回写+告警兜底，不依赖假设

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
