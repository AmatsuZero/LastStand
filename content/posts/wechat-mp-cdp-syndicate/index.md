---
title: "给 Hugo 博客接上微信公众号同步：独立 Chrome CDP、内联排版与本地 mflux 封面"
description: "个人未认证公众号无法调官方草稿接口。本文拆解基于独立 Chrome CDP 与本地 mflux 的零依赖同步管线：架构分层、内联排版转换、封面生成、状态机设计及十余个真机踩坑修复。"
date: 2026-12-26T18:06:47+08:00
draft: false
categories: ["开发工具", "工程化"]
tags: ["微信公众号", "Chrome", "CDP", "mflux", "CLI", "踩坑", "macOS", "原创"]
---

LastStand 之前已经跑通了掘金和知乎的多平台分发管线，最近新开了一个个人未认证微信公众号，自然想把全站 36 篇已发布原创文章也同步进去。问题卡在最底层：个人未认证号无法调用官方草稿箱与发布 API，只能另辟一条不依赖第三方平台、尽量少扫码、还能稳定处理代码块、Mermaid、HTML 架构图与封面图的自动化链路。

## 为什么选择独立 Chrome CDP

搭建方案前，先排除了几条看似省事的路：

- **官方 API**：个人未认证号无法使用 `draft/add` 与 `freepublish/submit` 接口，直接报权限错误。
- **Safari WebDriver**（知乎管线方案）：每次新建会话容易遇到权限与前台焦点约束，且登录态复用不如独立浏览器配置目录稳定。
- **Playwright / Puppeteer**：为了一个发布脚本引入几百 MB 的浏览器依赖和升级成本，在零依赖的小工具里过重。

最终选定的组合是：**Node 24 原生 `fetch` + `WebSocket` 直连独立 `--user-data-dir` Chrome CDP**，零第三方浏览器驱动依赖。登录态持久保存在 `.cache/syndicate/wechat/chrome-profile/`（权限 `0700`）里，只需首次扫码登录一次，后续全部后台运行、复用现有标签页、不抢占键盘焦点。

## 整体架构

整条管线沿用仓库现有的三段式工作流：`select` → `preview` → `draft`。其中 `preview` 阶段完成所有重计算（Hugo 导出、Markdown 转微信内联 HTML、图表栅格化、封面生成）并锁定 SHA-256 指纹；`draft` 阶段只校验缓存并操作浏览器写入草稿箱，绝不重复渲染封面或图表。

```mermaid
flowchart LR
    MD["Hugo 文章<br/>content/posts/**/index.md"] --> EXP["Hugo 导出与校验<br/>source_hash"]
    EXP --> FMT["wechat-format.js<br/>内联样式 / 展开折叠块 / 脚注转参考"]
    FMT --> AST["图表与本地资源<br/>Mermaid / SVG / HTML 块 / GIF"]
    AST --> REN["无头 Chrome 栅格化<br/>Retina PNG"]
    FMT --> COV["wechat-cover.js<br/>mflux q4 底图 + Chrome 900x383 叠标题"]
    REN --> CACHE[".cache/syndicate/wechat/&lt;id&gt;/<br/>preview.json + article.html + cover.png"]
    COV --> CACHE
    CACHE --> PUB["wechat-publish.js<br/>SHA-256 校验与状态机"]
    PUB --> CDP["wechat-browser.js + chrome-cdp.js<br/>独立 Chrome Profile + 原生 CDP"]
    CDP --> WX["mp.weixin.qq.com 草稿箱<br/>回读校验并写入 state/wechat/*.json"]
```

核心模块职责拆分如下：

| 模块 | 职责 |
|---|---|
| `scripts/syndicate/src/wechat-format.js` | Markdown AST 转微信兼容内联 HTML、脚注编号化、折叠块展开、长引用降级、资产占位符抽取 |
| `scripts/syndicate/src/chrome-cdp.js` | 轻量 CDP 客户端（零依赖）、Tab 复用与后台打开、Mermaid / SVG / HTML 块 / 封面截屏渲染 |
| `scripts/syndicate/src/wechat-cover.js` | 封面优先级调度、主题 prompt 规则、`mflux` CLI 调用与 SHA-256 缓存、SVG 渐变兜底 |
| `scripts/syndicate/src/wechat-browser.js` | 微信公众号后台适配器、集中管理 `SELECTORS`、素材预传、粘贴、5 项设置、保存与回读 |
| `scripts/syndicate/src/wechat-publish.js` | `selected → creating → drafted` 幂等状态机、防重复建稿、远端漂移检测与缓存完整性校验 |

## 正文转换：把现代博客变成微信兼容 HTML

公众号编辑器不支持外部 CSS、不支持 `<details>` 折叠、不支持站内相对路径跳转，也不支持 Mermaid 源码和自定义 HTML 架构图。转换层按以下规则做确定性降级：

- **样式全内联**：标题（H1 降级为 H2）、段落、表格（包裹横向滚动容器）、代码块、引用块、列表统一写入 inline `style`。
- **可渲染视觉块转 Retina PNG**：`mermaid` 围栏、内联 SVG 以及白名单 class 的 HTML 架构块（如 `arch-diagram`、`flow-timeline`、`pc-helper-diagram`）由无头 Chrome 渲染为 2× PNG，并以 `SYNDICATE_ASSET_N` 占位符暂存。
- **折叠块展开**：原始 `<details>` 与 Hugo 短代码展开为「加粗摘要标题 + 展开内容」，Chroma `<div class="highlight">` 还原为带样式的 `<pre><code>`。
- **脚注与链接转文末参考**：GFM 脚注、外链与站内互链统一收集为文末「参考链接」编号条目，正文保留 `<sup>[n]</sup>` 角标；顶部插入纯文本「原文首发于 LastStand」回链框。
- **兼容微信校验规则**：
  - `<sup>` **不写 `line-height: 0;`**，否则触发微信「内容结构检测」弹窗拦截插入。
  - 超过 220 字的 `>` 引用块改用**外观完全一致的 `<section>`** 渲染，避开微信单次 `<blockquote>` 300 字硬限制。
  - 支持 `<p style="text-align:center;"><img ...></p>` 居中图片与本地 GIF 动图。

## 封面流水线：文生图底图 + 叠标题

为了避免直接让文生图模型渲染中文标题导致文字畸变，封面采用经典的**两段式解耦**：「无字氛围底图 + HTML 精确排版叠加」。

```mermaid
flowchart TD
    START["开始生成 900x383 封面"] --> C1{"指定 --cover ?"}
    C1 -- 是 --> FIT["等比铺满 900x383<br/>不叠标题"]
    C1 -- 否 --> C2{"指定 --cover-bg ?"}
    C2 -- 是 --> OV["HTML 叠加分类 / 标题 / 品牌"]
    C2 -- 否 --> C3{"provider == gradient ?"}
    C3 -- 是 --> SVG["确定性 SVG 渐变底图"] --> OV
    C3 -- 否 --> CACHE{"cover-bg.json<br/>SHA-256 命中 ?"}
    CACHE -- 是 --> OV
    CACHE -- 否 --> MF["mflux-generate-z-image-turbo<br/>1056x448 / 8 steps / q4"]
    MF -- 成功且 PNG 魔数合法 --> SAVE["原子写入 cover-bg.png"] --> OV
    MF -- 失败且 provider==auto --> SVG
    FIT --> OUT["cover.png (900x383)"]
    OV --> OUT
```

过程中有三个关键取舍：

1. **为什么不用 Ollama**：实测本机 `ollama 0.40.25` 二进制明确提示 `"image generation models are not currently supported"`，因此直接切到本地 `mflux`（`z-image-turbo`），通过仓库根目录 `scripts/uv-run.sh --group wechat-cover` 以 CLI 方式调用，生成结束进程即退出、不常驻占内存。
2. **模型选 `q4` + 镜像加速**：`z-image-turbo-mflux-q8` 体积 10.24 GB，而 `q4` 仅 5.50 GB，叠加暗色遮罩与标题后肉眼画质几乎无差别。首次拉取遇到 SOCKS 代理缺少 `socksio`（已在 `pyproject.toml` 的 `wechat-cover` 组补齐），走代理只有 0.5 MB/s；切换直连 `hf-mirror.com` 4 线程并发后达到 67.7 MB/s 均速，2 分 07 秒落盘，后续全离线运行，单张生成约 21–34 秒。
3. **每篇只匹配 1 条核心主题规则**：最初允许多条视觉规则拼进同一段 prompt，结果「3D 球场项目 (二)」因摘要提到「弹幕引擎」，画面把 3D 网球场和广播音频波形混在了一起。改为**按优先级只取 1 条最核心规则**后，场景立刻干净聚焦。

## 浏览器同步时序与安全边界

单篇草稿同步的完整交互时序如下：

```mermaid
sequenceDiagram
    participant CLI as syndicate draft
    participant State as state/wechat/*.json
    participant CDP as 独立 Chrome Tab
    participant WX as mp.weixin.qq.com

    CLI->>State: 校验 preview 缓存 SHA-256 与 source_hash
    CLI->>CDP: 复用已有微信/空白 Tab（不抢焦点）
    CDP->>WX: 检查登录态并仅在内存提取 token
    alt 首次新建草稿
        CDP->>WX: 打开新建页填标题并保存
        WX-->>CDP: 分配纯数字 appmsgid
        CLI->>State: 立即落盘 creating + draft_id
    end
    loop 正文资产（按 sha256 去重）
        CDP->>WX: POST /cgi-bin/filetransfer?action=upload_material
        WX-->>CDP: 返回 mmbiz.qpic.cn 地址
    end
    CDP->>WX: 替换占位符并打开 type=77 编辑页
    CDP->>WX: 清空旧正文（含跳出残余 blockquote）后纯 text/html 粘贴
    CDP->>WX: 填写标题/作者/摘要、上传新封面并等新图入库
    CDP->>WX: 设置原创 / 赞赏 / 原文链接 / AI 来源 / 合集
    CDP->>WX: 点击「保存为草稿」
    loop 轮询 list_card JSON 接口
        CDP->>WX: 确认 update_time > beforeUpdateTime
    end
    CDP->>WX: 后台打开新 Tab 回读校验（等待全部图片解码）
    CLI->>State: 落盘 drafted + remote_content_hash（url 恒为 null）
```

> **安全边界**：会话 `token=` 严格只驻留内存，所有错误消息均做 `token=[REDACTED]` 脱敏；状态文件里 `url` 恒为 `null`，`draft_id` 只存纯数字 `appmsgid`。同时绝不在后台同步时调用 `bringToFront`，仅在需要扫码登录或发表确认时前置窗口。

## 真机验收踩过的 9 个坑

几乎所有最棘手的问题都只会在真实 `mp.weixin.qq.com` 编辑页上暴露，单元测试很难提前覆盖：

1. **`querySelector` 逗号列表按 DOM 顺序返回**：微信编辑页同时有标题和正文两个 `.ProseMirror`。原本 `SELECTORS.editor` 写成 `.rich_media_content .ProseMirror[contenteditable="true"], #js_editor .ProseMirror`，`querySelector` 返回的是文档中**最早匹配任意分支**的元素，结果稳定命中标题栏，整篇 HTML 被当成纯文本贴进了标题。修复：移除 `#js_editor` 兜底。
2. **`sup` 的 `line-height: 0` 触发「内容结构检测」**：粘贴含脚注的文章时会弹出模态框拦截插入，而 `dispatchEvent(paste)` 仍返回 `defaultPrevented: true`，导致白等 45 秒。修复：移除 `line-height: 0`，并在 `assertNoBlock` 中对该弹窗快速失败。
3. **封面弹窗抢点 + 假保存 + 提前关 Tab**：已有封面的草稿打开图库弹窗后，旧封面本身处于选中态且「下一步」可点，异步上传还没完成就会误选旧图；保存时按钮文字会短暂变空（不是「保存中」）且无 toast，旧逻辑轮询 2 次就以为完成并关闭了原 Tab，中止了保存请求。修复：等弹窗首图变化且 loading 消失后再点「下一步」，并校验 `coverUrl !== beforeCoverUrl`；保存改为轮询接口确认 `update_time > beforeUpdateTime`。
4. **ProseMirror 在开头 `<blockquote>` 删除后光标仍留在引用块内**：重复写入已有草稿时，全文被粘贴进空 `<blockquote>`，触发「引用字数：7079/300」拦截保存。修复：清空后若仍有残余 `blockquote`，循环退格跳出。
5. **微信强校验单次 `<blockquote>` 不超过 300 字**：428 字、631 字的长提示框都会被拦。修复：超过 220 字的引用块改用同样式 `<section>` 渲染。
6. **先压平空白再剥离占位符导致贪婪吞数字**：`SYNDICATE_ASSET_2\n2.2 GameController` 压平后变成 `SYNDICATE_ASSET_22.2GameController`，`\d+` 把小节号 `2` 吞掉，造成回读差 3 个字符。修复：在 `extractHtmlShape`、`projectDomShape`、`wechatContentShape` 中全部改为先剥离占位符再压平空白。
7. **文章设置弹层的三个隐藏细节**：
   - 原文链接需点击 `.popover_inner .btn_primary.jsPopoverBt`「确定」才会提交；
   - 原创声明完成后隐藏 span `.js_unset_original_title` 仍保留文字「未声明」，必须按可见性判断；
   - 赞赏、创作来源、合集受 Vue 异步更新影响，选中后需等待约 400 ms 再点确认；赞赏账户项位于 `.recent-select div`，且开启赞赏后微信会自动把 `#author` 同步为赞赏账户名，回读校验需兼容这一点。
8. **合集简介触发风控**：创建 `端侧 AI SDK` 合集时简介含「人脸核验」被静默拦截保存，仅在页面内联提示「该合集简介无法发布」。调整表述后创建成功。
9. **Mermaid `htmlLabels: false` 不接受 `<br/>`**：为避免 `<foreignObject>` 安全风险固定关闭了 HTML 标签渲染，节点内的 `<br/>` 会触发 `splitLineToFitWidth does not support newlines in the line`。修复：在 `renderMermaidWithChrome` 中将 `<br/>` 归一化为空格，保持知乎管线不受影响。

## 落地结果

按上述方案，全站 **36/36 篇已发布原创文章**已全部同步进草稿箱并按主题归入 5 个文章合集，随后逐篇关闭「群发通知」完成正式发表：

- `3D 球场项目`：6 篇（含单篇 30 张图、28 处 `<details>` 与 GIF 动图）
- `PC 开播与音视频`：2 篇
- `工程化与排障手记`：11 篇（一次通过，零失败零重试）
- `端侧 AI SDK`：8 篇
- `KMP 与跨平台`：9 篇

发表阶段也确认了一道平台硬约束：即使关闭「群发通知」（仅展示在主页与合集），微信目前对**每一篇**发表仍强制要求管理员手机扫码（`safeqrcode`），无法静默无人值守批量发表；好在前面的填表单、关通知、点确认全部自动停在二维码一步，人只需顺手扫完即可。

回归校验方面，197/197 单元测试全部通过，掘金（34）、知乎（34）、微信（36）三个平台的 `status --check` 均通过且零 `token=` 泄漏。

## 小结

对于个人未认证公众号，没有官方 API 并不意味着只能手工复制粘贴。用独立 Chrome Profile + 原生 CDP 配合确定性的内联排版与本地 `mflux` 封面生成，同样可以做出零依赖、低打扰、可校验的同步管线。真正决定可靠性的不是把主流程写通，而是**把每一步异步状态都锚定在服务端真实变化上**——新封面必须看到 URL 变化、保存必须看到 `update_time` 推进、写入后必须重新打开 Tab 解码完图片再比对指纹。后续新增原创文章，只需执行 `select` → `preview` → `draft --platform wechat` 三步即可自动入库；你现在看到的这篇复盘本身，也已经走通了同一条链路。
