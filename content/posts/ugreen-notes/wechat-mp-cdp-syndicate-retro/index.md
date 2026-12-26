---
title: "微信公众号同步管线踩坑复盘：Chrome CDP、ProseMirror 与本地 mflux 封面"
description: "个人未认证公众号无法调官方草稿接口。本文记录以独立 Chrome CDP 与本地 mflux 搭建同步管线的关键成因，覆盖粘贴误命中、假保存、引用超限、封面替换与 Mermaid 换行报错等真机问题。"
date: 2026-12-26T18:03:13+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "debug", "CLI", "macOS", "原创"]
---

给 Hugo 博客补齐微信公众号同步能力时，目标账号是个人未认证号。由于官方草稿 API 已对个人未认证号回收，只能走独立 Chrome `--user-data-dir` 持久化登录态 + 原生 CDP 自动化，并配套本地 `mflux`（`z-image-turbo`）生成无字封面底图再叠标题。管线打通并同步全站 36 篇原创文章的过程中，踩中了十余处仅靠单测无法暴露的真机行为。

## 现象

管线在真机验收和全量推送期间依次出现以下典型故障：

1. **粘贴后正文变成 9,143 字纯文本、图片 0 张**：且 `SELECTORS.editor` 已把正文选择器写在逗号列表最前面，仍未生效。
2. **粘贴后编辑器停在「从这里开始写正文」占位符，超时 45 秒失败**：同一套逻辑在无脚注的文章上正常，在含 `<sup>` 角标的文章上必现。
3. **重跑 `draft` 提示成功，但草稿箱更新时间与封面完全没变**：包括 `update_time` 停在旧时间、仍显示旧的渐变封面。
4. **重复写入已有草稿时触发「引用字数：7079/300」拦截保存**：而文章开头的原文回链框只有百余字。
5. **正文中长提示框被拦保存**：含 428 字 / 631 字 `>` 引用块的文章均触发「单次引用不得超过 300 字」。
6. **回读校验报 3 字差异**：34,176 字长文回读长度比预期多 3 个字符，但标题、代码块、表格、图片数全部吻合。
7. **声明原创、赞赏、创作来源、合集全部「点击返回成功」，重开页面仍为未设置**：其中开启赞赏后还触发「回读与预览不一致」。
8. **本地 `mflux` 拉取 Hugging Face 权重报错或极慢**：直接报缺少 `socksio`，修复后走 SOCKS 代理仅 0.5 MB/s。
9. **Mermaid 流程图渲染报错**：`splitLineToFitWidth does not support newlines in the line`。
10. **后台同步抢占键盘焦点并反复新建 Tab**：干扰正常输入。

## 已验证成因

### 1. CSS `querySelector` 逗号列表按 DOM 顺序返回

微信公众号图文编辑页同时存在**标题**和**正文**两个 `.ProseMirror` 实例。`SELECTORS.editor` 当时写作 `.rich_media_content .ProseMirror[contenteditable="true"], #js_editor .ProseMirror`。CSS 的 `querySelector` 会返回**文档顺序最早匹配任意分支的元素**，而非列表中最先出现的分支，导致稳定命中位于正文上方的标题输入框，整篇 HTML 被压成纯文本贴入标题。

### 2. `sup` 的 `line-height: 0` 触发微信「内容结构检测」弹窗

微信编辑页会在粘贴时执行内容结构检测。脚注上标样式若带 `line-height: 0;`，会弹出模态框提示「行高异常：行间距设置较小，多行文本可能存在重叠」，并提供「取消 / 继续插入」。弹窗拦截了插入，但 `dispatchEvent(paste)` 仍返回 `defaultPrevented: true`，使轮询一直空等 45 秒。

### 3. 封面弹窗抢点旧图 + 保存状态误判 + 提前关 Tab

- 已有封面的草稿打开图库弹窗后，旧封面已处于选中态且「下一步」默认可点。`setFileInputFiles` 上传新图是异步的，代码未等新图进入弹窗就点「下一步」，随后仅校验 `page.hasCover === true`（旧封面一直为 `true`），误判成功。
- 点击「保存为草稿」后，微信按钮文字会短暂变空（并非「保存中」），也不一定会弹出 toast 提示。旧逻辑轮询 2 次看到 `!saving` 即判定完成，随即打开回读页并关闭原 Tab，直接中止了在途保存请求；回读又读到旧草稿并再次通过 `hasCover === true` 校验。

### 4. ProseMirror 在 `<blockquote>` 开头删除后光标仍停在引用块内

原草稿正文以 `<blockquote>原文首发于 ...</blockquote>` 开头时，执行 `selectAll` + `delete` 后，ProseMirror 仍保留一个空 `<blockquote>`。紧接着粘贴整篇 HTML，全文都会被嵌套进该引用块，触发微信「引用字数：7079/300」并阻断保存。

### 5. 微信强校验单次 `<blockquote>` 不超过 300 字

即使没有嵌套，正文中超过 300 字的提示/说明引用块（例如 428 字、631 字）也会在保存时被拦截。

### 6. 先压平空白再剥离占位符导致贪婪吞数字

`extractHtmlShape` / `projectDomShape` 原逻辑先执行 `normalizeText`（移除换行与空格），再执行 `.replace(/SYNDICATE_ASSET_\d+/g, '')`。当占位符后紧跟数字小节标题（如 `SYNDICATE_ASSET_2\n2.2 GameController`）时，压平后变为 `SYNDICATE_ASSET_22.2GameController`，`\d+` 贪婪吞掉了小节号的 `2`。

### 7. 文章设置弹窗的隐藏状态、Vue 异步 tick 与作者同步

- **原文链接**：并非勾选 checkbox 即生效，输入 `input[name="source_url"]` 后必须点击 `.popover_inner .btn_primary.jsPopoverBt`「确定」按钮才会提交。
- **原创声明**：已声明后隐藏节点 `.js_unset_original_title` 仍保留文本「未声明」，必须按 `getClientRects().length` 可见性判断是否已声明。
- **赞赏、创作来源、合集**：在同一 JS tick 里选中单选框/账户并点击「确定/确认」，Vue 尚未完成响应式更新，弹窗不会关闭；合集下拉列表在输入关键词后先空置再出现「加载中...」，过早判定会误报 `not_found`。
- **赞赏账户 DOM 与作者联动**：赞赏弹窗中「最近绑定」标签是 `<label>`，对应可点账户项在 `.recent-select div`；且一旦开启赞赏，微信后台会自动将 `#author` 同步为绑定的赞赏账户名，导致仍按默认作者名做严格比对的回读校验误报失败。

### 8. `mflux` 模型拉取与 SOCKS 代理

- 环境配置了 SOCKS 代理时，`huggingface_hub` / `httpx` 会因缺失 `socksio` 直接报 `ImportError`。
- `z-image-turbo-mflux-q8` 体积 10.24 GB，`q4` 体积 5.50 GB（实测单张生成 21–34 秒）。经代理拉取官方 Hugging Face 仅 0.5 MB/s，直连 `hf-mirror.com` 配合 4 线程可达 67.7 MB/s 均速（2 分 07 秒下完）。
- 合集简介触发内容风控（「人脸核验」字样被拦保存且页面无弹窗报错，仅停留在编辑页并显示内联提示）。

### 9. Mermaid `htmlLabels: false` 与 `<br/>`

为了安全栅格化 SVG 避免 `<foreignObject>`，渲染器固定 `htmlLabels: false`。此时节点文本里的 `<br/>` 会被转成换行符，触发 Mermaid 内部 `splitLineToFitWidth does not support newlines in the line`。

## 有效恢复

### 编辑器与同步状态机（`scripts/syndicate/src/wechat-browser.js`）

- `SELECTORS.editor` 移除 `#js_editor .ProseMirror` 与 `#js_editor [contenteditable="true"]` 兜底，仅匹配 `.rich_media_content .ProseMirror`。
- 正文图片上传前移：进入编辑页前先经 `POST /cgi-bin/filetransfer?action=upload_material` 批量上传（按 SHA-256 去重），拿到 `mmbiz.qpic.cn` 地址后直接替换进 HTML，再用仅含 `text/html` 的 `ClipboardEvent('paste')` 一次性粘贴。
- 清空已有正文时，在 `selectAll + delete` 后循环退格跳出残余 `<blockquote>`；同时把「引用字数」检查从 `assertNoBlock` 挪到保存失败分支，避免覆盖旧草稿时自锁。
- 封面上传弹窗在 `setFileInputFiles` 前记录首图标识，等待新图出现且 loading 消失后再点「下一步」→「确认」，并强制校验 `coverUrl !== beforeCoverUrl`。
- 保存确认改为轮询 `/cgi-bin/appmsg?action=list_card&f=json` 校验 **`update_time > beforeUpdateTime`**，确认落盘后再打开后台回读 Tab。
- `extractHtmlShape`、`projectDomShape`、`wechatContentShape` 统一改为**先剥离 `SYNDICATE_ASSET_\d+` 再压平空白**；回读阶段等待所有图片 `complete && naturalWidth > 0`，失败时打印逐字段差异。
- `ensureTab` 通过 `listTabs()` 复用已有微信/空白 Tab；移除 `writeDraft()` 中的 `bringToFront`，且 `openTab` 支持 `{ background: true }`，仅在需要扫码登录时前置窗口。

### 排版与封面（`wechat-format.js` / `wechat-cover.js` / `chrome-cdp.js`）

- `sup` 移除 `line-height: 0;`；在 `assertNoBlock` 中对「内容结构检测」快速失败报错。
- 超过 220 字的长 `>` 引用块改用同样式 `<section>` 渲染；支持 `<p style="text-align:center;"><img ...></p>` 居中图片与 GIF；展开 `<details>` 与 Hugo Chroma 代码高亮块。
- `renderMermaidWithChrome` 在调用 `renderMermaid` 前将 `/<br\s*\/?>/gi` 归一化为空格（不改 `zhihu-mermaid.js`，避免影响知乎缓存）。
- `wechat-cover.js` 默认量化级别改为 `q4`，每篇仅匹配 1 条核心主题视觉规则（防止摘要词汇混搭出不相干意象），在 `pyproject.toml` 的 `wechat-cover` 组补充 `socksio>=1.0.0`。

### 文章设置自动化（`wechat-browser.js` / `cli.js`）

- 自动按 `tags.includes('原创')` 声明文字原创；按 Hugo `permalink` 填原文链接并点击 `.popover_inner .btn_primary.jsPopoverBt`；开启原创后自动勾选「赞赏」（点选 `.recent-select div` 并在开启赞赏时跳过默认作者名比对）；使用 `mflux` 封面时默认勾选创作来源「含AI生成内容」（`value="1"`）；按目录前缀自动归入 5 个文章合集。
- 各弹窗的「选中」与「确定/确认」之间留 400 ms 给 Vue 完成响应式更新；合集下拉等待 `li.select-opt-li` 出现后再匹配点击。

## 边界

- **个人未认证号权限**：无法调用官方 `draft/add`、`freepublish/submit` 接口，v1 仅支持写入草稿箱与回读校验，发表须在后台人工目视确认后操作。
- **会话凭证隔离**：`token=` 仅驻留内存，所有状态文件严格保持 `url: null`、`draft_id` 为纯数字 `appmsgid`。
- **外部 URL 限制**：原文链接目前在未认证个人号草稿保存与重开回读中已确认生效；正式发表后的客户端跳转行为需在首篇发表后二次核对。
- **本地文生图前提**：当前 `ollama 0.40.25` 不支持图像生成（二进制内置 `"image generation models are not currently supported"`），封面本地文生图统一走 `mflux` CLI（`scripts/uv-run.sh --group wechat-cover`），并受 `[tool.uv] conflicts` 与 `hunyuan3d-research`、`video-tts` 隔离。

## 证据

- 本地验证提交（`master`）：
  - `bcb825d`：修复 `SELECTORS.editor` 误命中标题栏、`sup` `line-height: 0` 触发结构检测、移除后台同步 `bringToFront` 与新增后台 `openTab`。
  - `ff7c4f4`：`pyproject.toml` 增加 `socksio>=1.0.0`，`wechat-cover.js` 切换 `q4` 默认值与单规则主题 prompt。
  - `3c36aa1`：封面弹窗等新图入库、保存等待 `update_time` 推进、清空逻辑循环跳出残余 `<blockquote>`。
  - `3eceb36` / `9ee559f`：接入原创、原文链接、赞赏、AI 创作来源与合集自动归集。
  - `a636af4` / `76e4d29` / `d1597a3`：长引用改 `<section>`、占位符剥离顺序修复、Mermaid `<br/>` 归一化，全站 36/36 篇已发布原创文章同步至 5 个合集草稿箱。
- 回归与离线检查：
  - `node --test scripts/syndicate/tests/*.test.js`：197/197 通过。
  - `status --check --platform juejin`（34）、`zhihu`（34）、`wechat`（36）全部通过，`scripts/syndicate/state/wechat/` 无 `token=` 泄漏。
  - `mflux-community/z-image-turbo-mflux-q4` 下载：直连 `hf-mirror.com` 4 线程耗时 2 分 07 秒（均速 67.7 MB/s），离线生成封面单张约 21–34 秒。
