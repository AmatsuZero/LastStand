# CocosTennis 视频制作核心与项目数据实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在现有 npm workspace 中建立可复用的 `video-studio` CLI、可校验的 CocosTennis 项目/分集制作稿，以及可追溯到文章段落的三集初始内容。

**Architecture:** 使用 Node 原生 ESM 与 `node:test`，把纯数据模型、文章来源校验、资产清单和 CLI 分开。项目与分集制作稿只保存可审阅文本和轻量引用；媒体字节保留在 `.cache/` 或后续 Drive 同步中。

**Tech Stack:** Node.js `>=22.16.0`、npm workspaces、Node `node:test`、JSON 配置。

**Spec:** `docs/superpowers/specs/2026-12-12-cocostennis-video-production-design.md`

## Global Constraints

- 只支持用户明确选择的文章，不自动发现或挑选文章。
- CocosTennis 六篇原文 `content/posts/CocosTennis/part-one` 至 `part-six` 是事实来源；每个事实性 scene 必须引用文章路径与小节，演示画面须明确标记。
- PPTX、图片导出、音频、视频、预览和成片字节不得进入 Git；Git 中仅保存制作稿、源文件路径、Drive ID、哈希和其他轻量元数据。
- 新生成媒体的本地工作副本只放 `.cache/video-studio/<project>/<episode>/`。
- 不提供自动投稿、排期、社交平台认证或发布命令。

## Review Focus

- manifest 中的路径穿越或仓库外路径：验证拒绝绝对路径、`..` 越界与符号链接逃逸。
- 重复或缺失 scene ID、缺失事实来源和缺失媒体 key：验证诊断稳定且带项目/分集/scene 定位。
- 文章标题、小节或文件内容变化：验证源引用失效或内容哈希变化可被检测。
- PPTX 修订与 PNG 导出不匹配：验证导出版本或哈希不一致时报错并阻止预览。
- 大媒体误入 Git：验证项目脚手架、测试夹具和文档只提交元数据，媒体目录仍受 `.cache/` 忽略。

---

### Task 1: 注册 workspace 包与稳定 CLI 入口

**Files:**
- Modify: `package.json`
- Modify: `package-lock.json`
- Create: `scripts/video-studio/package.json`
- Create: `scripts/video-studio/src/cli.js`
- Create: `scripts/video-studio/src/errors.js`
- Create: `scripts/video-studio/tests/cli.test.js`

**Interfaces:**
- Produces: `video-studio project validate <project>` 的 CLI 分发入口；导入 CLI 模块不会自动执行命令。
- Test command: `npm test --workspace laststand-video-studio`。

- [x] 写 CLI 测试：`--help` 返回成功并列出 `project validate`；未知命令返回非零并打印简短用法；直接执行与模块导入行为可区分。
- [x] 运行测试确认失败。
- [x] 在根 `workspaces` 注册 `scripts/video-studio`，建立私有 ESM 包 `laststand-video-studio`，实现最小 CLI 和 `CliError`。
- [x] 执行 `npm install --package-lock-only --ignore-scripts` 和 `npm test --workspace laststand-video-studio`，确认 lockfile 同步且测试通过。

### Task 2: 实现项目配置读取与安全路径校验

**Files:**
- Create: `scripts/video-studio/src/project.js`
- Create: `scripts/video-studio/src/paths.js`
- Create: `scripts/video-studio/tests/project.test.js`
- Create: `video-projects/cocostennis/project.json`

**Interfaces:**
- `loadProject(projectDir) -> Project`
- `validateProject(project, { repoRoot }) -> Diagnostic[]`
- `resolveRepoPath(repoRoot, relativePath) -> absolutePath`；只允许仓库内目标，失败时抛 `CliError`。
- `project.json` 固定包含 `schemaVersion: 1`、`id`、`title`、`sourceRoot`、`episodes: [{ id, title, sourcePaths }]`、`defaults: { width, height, targetDurationMs }`。默认首集画幅为 9:16、目标时长 4–6 分钟；目标时长可配置且不限制实际长度。

- [x] 写测试覆盖有效项目、缺字段、未知版本、仓库外绝对路径、`..` 越界及指向仓库外的符号链接。
- [x] 运行项目测试确认失败。
- [x] 实现版本化项目配置；配置列出项目 ID、事实文章文件、分集 ID、画幅和输出默认值，但不保存秘密或媒体字节。
- [x] 运行项目测试与 CLI workspace 测试，确认配置错误可定位到字段。

### Task 3: 实现分集 manifest、文章来源和素材清单校验

**Files:**
- Create: `scripts/video-studio/src/episode.js`
- Create: `scripts/video-studio/src/assets.js`
- Create: `scripts/video-studio/tests/episode.test.js`
- Create: `scripts/video-studio/tests/assets.test.js`
- Create: `video-projects/cocostennis/assets.json`
- Create: `video-projects/cocostennis/episodes/episode-01.json`
- Create: `video-projects/cocostennis/episodes/episode-02.json`
- Create: `video-projects/cocostennis/episodes/episode-03.json`

**Interfaces:**
- `loadEpisode(projectDir, episodeId) -> Episode`
- `validateEpisode(project, episode, { repoRoot }) -> Diagnostic[]`
- `hashFile(path) -> { algorithm: 'sha256', value: string }`
- Scene 顺序由 manifest 的 `scenes` 数组决定；scene ID 在单集内唯一。
- Episode 固定包含 `schemaVersion: 1`、`id`、`title`、`scenes`；每个 scene 包含 `id`、`purpose`、`sourceRefs`、`visual`、`narrationText`、`captions`、`durationMs` 和 `transition`。`sourceRefs` 项为 `{ path, heading, claimText }`；`visual` 为 `{ type, assetKey, slideIndex, pptxSha256, exportSha256, status }`；`captions` 项为 `{ text, startMs, endMs }`，时间相对 scene 起点。`status` 取 `planned` 或 `ready`；`ready` 必须有素材路径、哈希和匹配的 PPTX 修订哈希。演示 scene 使用 `visual.type: "demo"` 并填写 `demonstrationReason`，可没有文章来源。
- 资产清单每项包含 `key, kind, status, relativePath, driveFileId, mimeType, sizeBytes, sha256, episodeId, slideIndex, pptxSha256`；未制作文件用 `status: "planned"`，不得写虚构文件 ID 或哈希。

- [x] 写测试覆盖重复 scene ID、时间小于零、字幕/旁白缺失、无来源的事实性 scene、无演示标记的演示 scene、断开的素材 key、过期/缺失 PNG 导出哈希，以及来源文件不存在或小节标题不存在。
- [x] 运行测试确认失败。
- [x] 实现分集与资产清单格式。每个 scene 至少含稳定 ID、叙事目的、屏幕文字、旁白、字幕、停留时间、画面类型、素材 key 和来源引用；来源引用由相对文章路径与小节标题组成。
- [x] 按文章原文建立三集初始制作稿：第一集覆盖选型与资产，第二集覆盖比赛事件到导演脚本，第三集覆盖客户端调度、渲染和性能；逐条为事实性 scene 标注原文小节，不把未证实的方案写成已上线成果。
- [x] 为导出素材记录 PPTX 修订 SHA-256 与每页 PNG SHA-256；在没有真实导出稿时，资产清单保持明确的待制作状态，禁止用伪造 ID/哈希填充。
- [x] 运行项目、分集、资产测试；运行 `video-studio project validate cocostennis` 并确认三集的结构检查通过或只报告明确的待制作素材。

### Task 4: 建立内容审阅与贡献文档

**Files:**
- Create: `scripts/video-studio/README.md`
- Create: `video-projects/cocostennis/README.md`
- Modify: `package.json`（仅在需要暴露根级简写命令时）

- [x] 文档写明安装、验证、编辑分集制作稿、来源引用格式、PPTX/PNG 修订关系和媒体不入 Git 约束。
- [x] 文档给出可复制的项目校验命令及预期错误示例；不写 OAuth 秘密或要求自动投稿。
- [x] 运行 `npm test --workspace laststand-video-studio`、`git diff --check`，检查 `git status --short` 中无媒体产物。
