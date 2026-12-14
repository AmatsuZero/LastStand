# CocosTennis 本地旁白与视频预览实施记录

**状态：** 第一集已生成可审阅的本地动态样片，使用 A（MeloTTS）原有五段旁白。尚未批准或生成 final。

**Goal:** 为同一 scene manifest 建立可替换的本地 TTS provider、预览渲染、人工批准和正式输出校验，生成可审阅视频。

**Architecture:** 旁白文本和轻量素材元数据保存在 Git；语音模型、WAV、PNG 工作副本和视频输出存于 `.cache/video-studio/`。预览与 final 共用 manifest 时间轴，final 只接受与当前 digest 匹配的明确批准。

**实现：** Node.js `>=22.16.0`、`sherpa-onnx-node@2.0.4` + MeloTTS 中文/英文模型、Remotion `4.0.549`、系统 `ffmpeg`/`ffprobe`。选择依据和运行证据见 `docs/superpowers/research/2026-12-12-cocostennis-video-runtime-decisions.md`。

**Spec:** `docs/superpowers/specs/2026-12-12-cocostennis-video-production-design.md`
**Depends on:** `docs/superpowers/plans/2026-12-12-cocostennis-video-studio-core.md`

## 已完成

### Task 1：选择并记录本地 TTS 与 renderer

- [x] 记录引擎和模型许可、macOS ARM64、本地普通话生成、依赖版本、Remotion 个人使用许可和 renderer 退路。
- [x] 在禁止网络的沙箱下生成本地普通话 WAV 样稿，并记录格式、时长与 SHA-256。
- [ ] 人工试听并评估自然度、术语读音和节奏；生成成功及媒体 QC 通过不等同于音质验收。

### Task 2：本地 TTS provider

- [x] 实现 provider 接口、模型缓存目录解析、仅允许写入 `.cache/video-studio/` 的 WAV 输出。
- [x] 覆盖空文本、非法输出路径、引擎错误、损坏 WAV、时长与 SHA-256 校验及可复用的合成音频缓存。
- [x] 本地真实 TTS 样稿生成成功；生成音频留在忽略的缓存目录，模型未加入 Git。

### Task 3：manifest 驱动的预览渲染与 QC

- [x] 实现场景时间轴、字幕/旁白绑定、Remotion 渲染器、H.264/AAC 预设和 QC。
- [x] 覆盖缺失/损坏 PNG 或 WAV、过期素材、渲染失败、编码/画幅/音频峰值/黑帧/时长等诊断。
- [x] 在 `.cache/video-studio/runtime-smoke/episode-01/` 以合成 PNG/WAV 完成真实 Remotion 运行时烟测；`ffprobe` 核实 H.264 1080×1920、30 fps、yuv420p、AAC 48 kHz 双声道，约 2.005 秒，QC 诊断为空。视频大小为 98,373 字节，SHA-256 为 `4b27aa0ef784bf9521a1585631cd28edb56cb976ceea56a3e9f7c7ccfdb8a2b8`。该结果仅证明合成渲染路径可运行，不是 CocosTennis 成片。
- [x] 用当前 CocosTennis manifest 验证缺少真实素材时预览会失败，且不会为项目写入媒体缓存。

### Task 4：版本绑定的人工作品批准与 final 门禁

- [x] 实现内容摘要、审核者/时间戳记录与输入变化后的过期检测。
- [x] 预览不存在、QC 未通过、批准缺失或 digest 已过期时拒绝批准/final；缺预览时在合成旁白之前拒绝。
- [x] final QC 失败时删除候选输出，不写入 final 元数据。

## 当前边界与后续工作

- 首集 PPTX 和五张 PNG 经校验后以 `local` 登记，Drive ID 留空；第二、三集仍有 12 项 `planned`。
- PPTX 由人工准备和导出。Google Drive 上传下载由独立的素材同步命令负责，详见 `scripts/video-studio/README.md`。
- 投稿/排期不在 CLI 内；输出只写本地 `.cache/`，由制作人审核并另行决定是否投稿。
- 媒体运行时版本与许可判断若发生依赖升级、制作主体变化或启用 Drive API，应重新核对其官方资料和授权范围。

## 验证记录

- `npm test`：workspace 测试通过；Video Studio 包本次单独运行 64/64 通过。
- `video-studio project validate cocostennis`：通过，报告 3 episodes、12 planned assets。
- 第一集「发球得分」预览包含 23 个镜头和四次视觉转场，画幅 1080×1920，共 3,984 帧、132.8 秒，混音目标 −16.0 LUFS。第二集仍在缺少 PNG 时阻止预览。
- 合成运行时烟测：Remotion render 和 QC 成功；容器/流属性由 `ffprobe` 独立核验。
- `git diff --check`：通过。
