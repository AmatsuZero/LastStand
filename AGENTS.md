# AGENTS / 项目协作指引

本仓库是开发经验博客（Hugo），沉淀了大量踩坑笔记。

## 遇到工程化问题时先检索知识库

在回答以下类型的问题前，**先检索本地知识库**，避免重复踩坑：

- 构建报错、依赖管理（CocoaPods / Gradle / SwiftPM / Nexus / PackageRegistry）
- CI/CD、GitLab、GitLab Runner、Jenkins、LFS
- 迁移、调试（debug）、故障排查
- 安全扫描（Semgrep / SAST / SCA / SBOM）
- 用户提到「之前踩过坑 / 之前记录过 / 查一下经验库」

### 检索方式

```bash
# 检索（中英文均可，空格分词，多词为「与」）
"$KB_HOME/scripts/uv-run.sh" python "$KB_HOME/scripts/kb.py" search "GitLab LFS"
"$KB_HOME/scripts/uv-run.sh" python "$KB_HOME/scripts/kb.py" search "CocoaPods 私有源"

# 查看命中笔记全文（id 来自 search 结果的 [id]）
"$KB_HOME/scripts/uv-run.sh" python "$KB_HOME/scripts/kb.py" show <id>

# 按标签浏览
"$KB_HOME/scripts/uv-run.sh" python "$KB_HOME/scripts/kb.py" tags --tag 凭证
```

### 流程

1. 从用户问题提取 1-3 个关键术语，运行 `"$KB_HOME/scripts/uv-run.sh" python "$KB_HOME/scripts/kb.py" search`。
2. 命中后用 `"$KB_HOME/scripts/uv-run.sh" python "$KB_HOME/scripts/kb.py" show <id>` 读全文，把解决方案 / 命令 / 注意事项纳入回答。
3. 无命中时，`kb` 会提示「知识库无相关记录」，按通用知识正常回答，不要臆造。

### 备注

- 索引 `kb.db` 为本地生成（gitignore），首次或缺失时 `search` 会自动构建。
- 纳入范围由根目录 `kb.toml` 的 `include_categories` / `include_tags` 控制。
- 安装自动重建 hook：`"$KB_HOME/scripts/uv-run.sh" python "$KB_HOME/scripts/kb.py" init`（实际触发条件与验证方法见下文）。

## Python 工具与依赖

- 仓库 Python 工具共用根目录 `.python-version`、`pyproject.toml`、`uv.lock` 和 `scripts/uv-run.sh`；新增依赖放入用途明确的依赖组并更新锁文件，不新增独立 requirements 锁文件。
- 可复用工具放在 `scripts/` 下。文章示例或 Obsidian 附件若已被内容引用，应保留原位并通过根 uv 项目运行，避免搬迁造成链接损坏。
- 日常运行和测试使用 `uv run --locked`；从其他目录或嵌套工具启动 Python 时使用 `scripts/uv-run.sh`，并保留调用方当前目录语义。

## 文章写作与外发规范

- 新增或改写 `content/posts/**` 下的文章前，先读 `docs/article-style.md`，按其中的摘要、导语、标题层级、引用、角标、代码块、原创标签、脱敏口径写。
- 硬约束：front matter 必须有 `description`（50–100 字，同时作为掘金 Summary），不要用 `summary` 字段；正文不写 H1；参考角标用 GFM 脚注 `[^label]`，不用 `[1]` 或 `<sup>`；原创工程文章在 `tags` 末尾加 `原创`；站内互链写相对路径（`../part-five/`），外发时由发布脚本改写为站点绝对地址。
- 可外发的原创文章池与进度见 `docs/plans/2026-12-09-external-publish-inventory.md`。

## 新增与修订经验文章

- 写回时机：确认了可复用的成因与恢复方法，或发现会影响实现的 API/测量契约后，在当前修复验证完成、进入下一独立子任务或结束本轮交接前写回，不等待整个功能完成。未证实的猜测先留在任务台账，不写成知识库结论。
- 先检索去重：已有同一结论时复用原文；新增关键边界或反例时修订原文，独立问题再新增文章。主代理负责完成沉淀，helper 的台账或建议不等于已写回。
- 完成凭据：在任务台账或交接中保留文章路径、本地 commit 和 commit 后的检索结果；若写回受阻，列出具体待写结论与阻塞。无新增可复用经验时无需凑文章。
- 路径使用 `content/posts/ugreen-notes/<slug>/index.md`，沿用正文的现象、已验证成因、有效恢复、边界、证据结构，并对公开仓库内容脱敏。
- 经验文章默认保留为草稿，未经明确要求不要发布。使用以下 YAML front matter；Hugo 同时支持 TOML，但当前 `scripts/kb.py` 的解析器仅识别 `---` 包围的 YAML，不要直接改成 TOML。

```yaml
---
title: "经验文章标题"
date: 2026-11-10T10:00:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "构建"]
---
```

- `date` 使用真实撰写时间及明确时区，不得晚于当前时间；上面的时间仅为格式示例。标签从 `kb.toml` 的纳入范围选取。
- 用 `hugo server --buildDrafts` 验证文章 URL 和「绿联工作笔记」栏目列表；`--buildDrafts` 包含草稿，未来时间另受 `--buildFuture` 控制，不要靠开启后者掩盖误填时间。
- 首页按栏目聚合，栏目文章自动分页列出；新增草稿不必出现在首页，也不要把草稿链接加入生产可见的手写目录。还应确认普通 `hugo` 构建不生成草稿页。
- 写完后仅暂存本轮文章及约定文件，执行本地 commit，保留其他人的改动；不要只留下大量未跟踪文章。push 是单独的远端同步/发布动作，不是本地索引生效的前提。
- `kb.db` 是被 Git 忽略的本地生成物，索引纳入范围不按 `draft` 过滤，草稿也可被经验检索使用。已安装且生效的 `post-commit` 在 commit 后重建，`post-merge` 在合并后重建（包括产生合并或快进的 pull）。仅 fetch、push、无需更新的 pull 或 rebase 路径不保证触发这些钩子。
- 钩子未安装、被 `core.hooksPath` 改道，或尚未 commit 时，执行 `"$KB_HOME/scripts/uv-run.sh" python "$KB_HOME/scripts/kb.py" build`。已有索引不会在每次 search 时自动刷新；缺失时才自动构建。钩子为避免阻断 Git 会忽略构建失败，commit 后仍需检索新文章确认命中。
- 索引更新回归：`"$KB_HOME/scripts/uv-run.sh" python -m unittest discover -s "$KB_HOME/scripts" -p test_kb.py`，覆盖已索引草稿修改、移出纳入范围、真实 commit 钩子和 worktree；不要仅用空数据库首建成功判断增量更新可用。

## 知乎发布（syndicate 远端命令）

远端命令（`draft` / `publish` / `adopt` / `status` 联网回读）经 Safari WebDriver 操作知乎网页编辑器，`select` / `preview` / `status --check` 是纯本地操作、不在此列。

- **三个运行期前置条件**（缺一即失败，README 与源码注释均未写全）：① Safari 设置 → 开发者 → 打开「允许远程自动化」，否则建 session 报 `WebDriverErrorDomain Code=6`；② 编辑页必须保持在 Safari 前台（`document.visibilityState === 'visible'`），否则等待就绪超时；③ 登录必须发生在工具自己弹出的那个 Safari 窗口，在别处登录不算——工具窗口读回仍是登录页、正文 shape 全 0。
- **遇到模糊错误先停手目视核对**：「回读/编辑稿与预览不一致」「编辑页未就绪」这类报错可能是误报（草稿其实已写好）。先记录草稿 ID 与报错原文，请用户在目标平台看编辑器截图确认真实状态；不要反复重跑命令、更不要连开多个诊断会话。
- **诊断脚本必须成对 `create_tab` / `close_tab`**：收尾时清理残留的 `safaridriver --mcp` 进程和多余标签页，别只开不关。
- **中断恢复看 `draft_id` 不看 `phase`**：状态文件 `phase=creating` 时，若 `draft_id` 非空说明草稿已真实建立，绝不回退成 `selected` 重跑（会重复建草稿），直接重跑 `draft` 复用原草稿或 `adopt` 认领；仅当 `draft_id` 为空且产物全空才回退 `selected`。重跑前确认操作锁里的 PID 已死再删锁；文章在 preview 之后改过必须重新 `preview`，否则哈希不匹配被拦。
- **`draft` 只建私有草稿，`publish --yes` 才公开发布**：正式发布须用户看过草稿真实渲染并明确授权，不要代为发布。
