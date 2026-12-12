# CocosTennis 本地旁白与视频预览实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为同一 scene manifest 建立本地 TTS provider、预览渲染、人工批准和正式输出校验，产出可审阅的视频文件。

**Architecture:** TTS 与渲染以可替换接口接入核心项目；所有旁白文本留在 Git，模型权重、音频和渲染结果进入 `.cache/` 或经单独命令同步到 Drive。预览和成片共享 manifest 时间轴，正式渲染仅接受当前获批的 manifest 与素材哈希。

**Tech Stack:** Node.js `>=22.16.0`、本地开源 TTS、FFmpeg；Remotion 仅在许可核验符合免费使用条件时启用。

**Spec:** `docs/superpowers/specs/2026-12-12-cocostennis-video-production-design.md`
**Depends on:** `docs/superpowers/plans/2026-12-12-cocostennis-video-studio-core.md`

## Global Constraints

- 不把旁白文本默认发送到外部服务；模型与运行依赖的许可证须逐项记录。
- 真实 PPTX 页面导出图是视觉稿，manifest 是唯一场景顺序/时间轴来源；不得从 PPTX 动画推断镜头。
- 先生成本地预览；正式输出需要制作人对当前版本执行显式批准。
- 分镜、旁白、字幕、文章内容、PPTX 修订或媒体哈希改变后，旧批准立即失效。
- 若 Remotion 免费资格不能从使用主体与人数中确认，或需要未批准费用，使用独立 renderer contract 的 FFmpeg 路径。

## Review Focus

- TTS 文本/模型实际外发：测试 provider 不执行网络请求，配置不允许隐式远端 provider。
- 渲染次序与时间轴漂移：测试 scene 顺序、切点、字幕起止与音频片段映射来自同一 manifest。
- 修改输入后仍使用旧批准：测试所有影响画面的输入变更都会使 approval digest 失效。
- 混合画幅或缺失媒体：测试拒绝缺失文件、尺寸不符和过期 PNG 导出，而不是生成黑屏成片。
- 正式输出 QC 失败：测试编码/音量/字幕时长/黑帧等错误会阻止标记为 final 的文件。

---

### Task 1: 选定并记录本地 TTS 与 renderer 实现依据

**Files:**
- Create: `docs/superpowers/research/2026-12-12-cocostennis-video-runtime-decisions.md`

- [ ] 用当前官方文档核对 TTS 引擎代码许可、模型许可、普通话语音、macOS ARM64/本地运行和可批处理能力；按同一段 20 秒普通话旁白记录试听结果与运行环境。
- [ ] 用 Remotion 当前官方许可、定价和 `renderMedia()` 文档核对自动化定义及免费资格。若组织总人数/资格不能确认或需要付费，不安装 Remotion，记录 FFmpeg renderer 选择。
- [ ] 记录 TTS 与渲染实现、许可、版本/模型来源、测量结果、启用条件和退路；不保留付费服务密钥。

### Task 2: 实现本地 TTS provider contract

**Files:**
- Create: `scripts/video-studio/src/tts/provider.js`
- Create: `scripts/video-studio/src/tts/local-provider.js`
- Create: `scripts/video-studio/tests/tts/provider.test.js`
- Modify: `scripts/video-studio/package.json`（仅添加经过 Task 1 选定的本地引擎依赖）

**Interfaces:**
- `synthesize({ text, outputPath, voice }) -> { outputPath, durationMs, sampleRateHz, channels, sha256 }`
- Provider 只写入调用方给定的 `.cache/video-studio/` 路径，不写 Git 管理目录。

- [ ] 写测试覆盖空文本拒绝、非缓存输出路径拒绝、引擎失败保留可定位错误，以及成功输出具有 WAV 头、时长与 SHA-256。
- [ ] 运行 TTS 测试确认失败。
- [ ] 实现本地 provider，按 Task 1 记录的引擎调用；执行期间禁用网络访问，不把模型二进制放进仓库。
- [ ] 运行 TTS 测试并对同一测试旁白做一次本地生成；仅保存音频在 `.cache/`，Git diff 只出现代码和文本。

### Task 3: 实现 manifest 驱动的预览渲染

**Files:**
- Create: `scripts/video-studio/src/render/renderer.js`
- Create: `scripts/video-studio/src/render/ffmpeg-renderer.js`（或 Task 1 核验允许时的 Remotion 实现）
- Create: `scripts/video-studio/src/render/qc.js`
- Create: `scripts/video-studio/tests/render/timeline.test.js`
- Create: `scripts/video-studio/tests/render/renderer.test.js`
- Create: `scripts/video-studio/tests/render/qc.test.js`

**Interfaces:**
- `renderEpisode({ project, episode, assets, outputPath, mode }) -> { outputPath, durationMs, width, height, sha256 }`
- `inspectRender({ outputPath, episode, assets }) -> Diagnostic[]`

- [ ] 写时间轴测试：scene 数组顺序稳定、停留时间累加为确定切点、字幕及旁白严格绑定 scene ID。
- [ ] 写渲染测试：缺 PNG/音频、损坏媒体和 renderer 子进程失败均返回非零诊断，不留下可误认的 final 文件。
- [ ] 写 QC 测试：编码、画幅、音频存在及峰值、字幕起止、黑帧和结尾时长不符时报告明确 scene/time。
- [ ] 实现 `episode preview` 命令；预览输出写入 `.cache/video-studio/<project>/<episode>/`，读取 PPTX 页面导出 PNG 与 scene 旁白。
- [ ] 运行 renderer 与 QC 测试，并对合成测试素材生成可播放预览；确认视频文件不进入 Git。

### Task 4: 实现版本绑定的人工批准与正式输出门禁

**Files:**
- Create: `scripts/video-studio/src/approval.js`
- Create: `scripts/video-studio/tests/approval.test.js`
- Modify: `scripts/video-studio/src/cli.js`

- [ ] 写测试覆盖未经批准不可 final、批准 digest 不匹配不可 final、批准后任何关联来源/scene/旁白/字幕/PPTX PNG/媒体 SHA 改动会撤销批准。
- [ ] 定义 `approvalDigest(project, episode, assets, sourceHashes) -> string`，使用 SHA-256 和稳定序列化，排除非内容字段（例如日志时间）。
- [ ] 实现本地显式批准记录与 `episode render --quality final`；批准记录只写 manifest digest、审核者标识可选和时间戳，不上传远端。
- [ ] 所有 QC 通过后写 final artifact metadata；失败时返回非零且不把文件登记为成片。
- [ ] 运行全包测试并对批准前后及输入变更场景执行端到端 fixture 测试。

