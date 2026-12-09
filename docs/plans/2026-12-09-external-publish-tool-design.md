# 对外发布工具设计（掘金优先）

- 日期：2026-12-09
- 状态：设计已确认，待实现

## 1. 背景与目标

LastStand（Hugo + PaperMod，GitHub Pages）的 Markdown 在本站能正确渲染，但掘金/知乎不一定能直接渲染：自定义脚注（`footnotes.css/js`）、Hugo `{{< ref >}}` 短代码、本地相对路径图片、mermaid/KaTeX 等，都是本站专属写法。

目标：建立一套**本地优先、CI 可复用**的对外发布工具，统一负责「转换 → 发布 → 状态记录」，第一版只支持掘金，后续可扩展知乎。同一套工具可接入 GitHub Actions，实现文章发布/更新后的自动同步。

设计原则：工具无关的内核（转换 + 状态）+ 平台适配层；凭证不写进仓库；YAGNI，不做不需要的平台和能力。

## 2. 整体架构

根目录新增 `package.json` / `package-lock.json`，用 npm workspace 统一管理 Node 工具依赖（仓库里已有 `scripts/ecool/` 一批 `.mjs` 脚本，后续 Node 化的工具直接加入 workspace）：

```json
{ "name": "laststand-tools", "private": true, "workspaces": ["scripts/publish"] }
```

```
package.json                     # 根 workspace 配置
package-lock.json                # 全局锁定
.gitignore                       # 加 node_modules/
scripts/publish/
├── package.json                 # workspace 子包，依赖 @ganzhibin/juejin-cli
├── src/
│   ├── transform.mjs            # 本站 Markdown → 掘金 Markdown
│   ├── manifest.mjs             # 文章 ↔ 掘金 article_id 映射（读写）
│   ├── publish.mjs              # 调 juejin CLI 建草稿/更新/发布
│   └── cli.mjs                  # 命令入口
├── tests/                       # 转换与 manifest 单测
└── state/manifest.json          # 映射数据，提交进仓库
```

CI 里 `npm ci` 一次装齐所有 workspace 依赖。

数据流：

```
Hugo 文章（draft:false）
  → transform：转成掘金可接受的 Markdown
  → manifest：查是否有 article_id
      └─ 无 → 建草稿 → 发布
      └─ 有且 hash 未变 → 跳过
      └─ 有且 hash 变了 → draft update 更新同一篇
  → 回写 manifest（article_id / url / content_hash / last_published）
```

## 3. 转换规则（由探针实验定稿）

第一版不凭猜测定稿 mermaid/KaTeX/脚注的最终降级方式，而是：

1. 最小转换器只做**确定无误**的转换：
   - front matter → 掘金字段：`title`、`summary`/`description` → `brief`（50–100 字，不足报错让人补）、`categories` → `category`、`tags` → `tags`
   - `{{< ref "..." >}}` 短代码 → 按 `baseURL` 拼成绝对链接
   - 剥离 `<link>` / `<script>` 等自定义 head 资源引用
   - 本地图片 `![](./xxx.png)` 保留相对路径，由 juejin CLI 的 `draft create` 自动上传换 CDN 链接
   - 文首插回链：「本文首发于 https://amatsuzero.github.io/LastStand/...」
2. 存疑元素（自定义脚注、mermaid、KaTeX）先原样透传。
3. 用代表文章（如 `ios-keyboard-webkit-microphone-boundary`，含自定义脚注 + 代码块）做探针：转换后跑 `juejin draft create <file> --dry-run --json`，看 CLI 校验反馈；再根据真实草稿预览，决定各元素的降级形式，**把结论写回转换规则和单测**。

产物放 `.cache/publish/<slug>/`（gitignore），不改原文。每条规则配单测，fixture 用真实文章片段。

## 4. manifest 与命令接口

`scripts/publish/state/manifest.json` 示例：

```json
{
  "version": 1,
  "articles": [
    {
      "slug": "ios-keyboard-webkit-microphone-boundary",
      "source": "content/posts/ios-keyboard-webkit-microphone-boundary/index.md",
      "juejin": {
        "article_id": "7712047094928343078",
        "url": "https://juejin.cn/post/7712047094928343078",
        "content_hash": "sha256:...",
        "last_published": "2026-12-09T11:30:00+08:00"
      }
    }
  ]
}
```

`content_hash` 是正文（去 front matter）的 SHA-256，用于幂等判断。manifest 提交进仓库，CI 与本地共享同一份状态。

命令（`npm run publish -- <command>`）：

| 命令 | 作用 |
|---|---|
| `preview <slug>` | 只转换 + dry-run，产物输出到 `.cache/publish/`，不写远端 |
| `publish <slug>` | 转换 → 查 manifest → 建草稿/更新 → 发布 → 回写 manifest |
| `status` | 列出所有文章同步状态（未发/已发/有更新待发） |
| `sync` | 遍历所有 `draft:false` 文章，按 hash 增量同步（CI 用） |

## 5. CI 集成与凭证

**待验证的技术不确定点**：掘金 CLI 登录靠浏览器扫码、会话存在 `~/.config/juejin-cli/`，CI 无法扫码。落地前必须验证：

1. 掘金 CLI 是否支持 Cookie/token 直接注入（环境变量或配置），绕过扫码？
2. 若只能靠会话文件，能否把本地登录后的会话文件加密存成 GitHub Secret，CI 运行时还原到 `~/.config/juejin-cli/`？会话多久过期？

设计上先按「会话文件注入」假设，CI 步骤：

```yaml
- uses: actions/setup-node@v4
  with: { node-version: '22' }
- run: npm ci
- name: Restore juejin session
  run: |
    mkdir -p ~/.config/juejin-cli
    echo "$JUEJIN_SESSION" | base64 -d > ~/.config/juejin-cli/session.json
  env: { JUEJIN_SESSION: ${{ secrets.JUEJIN_SESSION }} }
- run: npm run publish -- sync
```

凭证只走 GitHub Secrets，绝不写进仓库。`sync` 幂等，重复运行不重复发布。触发方式：默认手动（`workflow_dispatch` / 本地命令），设计上保留将来改成 push 触发的能力。

## 6. 错误处理与测试

- 单篇失败不中断整批，记录到 manifest 的 `last_error`，`status` 可见。
- 网络/限流类错误可重试；业务校验错误（摘要长度、分类/标签不合法）跳过等人改。
- 测试：转换规则单测 + manifest 读写测试；CI 跑单测，`sync` 只在手动触发时真发。
- 第一版不支持知乎（官方 CLI 只读，发布需第三方 CLI/浏览器自动化，稳定性差），后续单独设计。

## 7. 实现前置步骤

1. 调研掘金 CLI 会话/Cookie 能否在 CI 中注入（见第 5 节）。
2. 安装 workspace 依赖，跑通 `juejin auth status`、一次 `draft create --dry-run`。
3. 用探针文章确定转换规则，再写实现。
