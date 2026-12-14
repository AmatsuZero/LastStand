# CocosTennis 工程视频制作工具设计

状态：已批准，进入实施计划阶段

## 意图

把值得传播的工程文章转成能帮助观众记住“一个复杂工程如何从 0 到 1 搭建”的视频。视频不是文章配图的朗读版；每集围绕一个关键工程问题，用旁白、架构图、数据流、时间线、代码片段和实际画面解释决策与演进。

首个项目选择 CocosTennis 六篇系列文章。内容由人挑选、编排和审核；旁白可以由本地开源 TTS 引擎生成；视频完成后由人决定是否投稿。系统不自动挑文章、不自动发布。

## 目标

- 在现有 npm workspace 中建立可重复使用的视频制作工具，而不是一次性脚本。
- 用结构化制作稿把文章来源、叙事、镜头、旁白、字幕和素材引用关联起来。
- 以 CocosTennis 做第一条可复用的制作流程，能输出本地预览和成片。
- 将新生成的大型录屏、配音、音效、视频草稿与成片存到 Google Drive，不进入 Git 或 Git LFS。
- 保持每个视频观点可以追溯到具体文章、段落或已审核素材，避免生成内容替代工程事实。

## 非目标

- 自动发现或挑选值得改编的文章。
- 自动发布、排期或登录抖音等视频平台。
- 改写或迁移现有博客文章及其现存图片；已有文章图片可按仓库路径引用，不复制到视频素材库。
- 无人审核的“文章一键转视频”流水线。
- 云端渲染、团队媒体库产品、评论分析或运营数据分析。

## 已确认约束

- 工具归入当前仓库的 npm workspace，遵循 Node `>=22.16.0`。
- 代码、短文本制作描述、旁白文稿、字幕和轻量素材清单进入 Git。
- 新制作的 PPTX 分镜、逐页导出图、录屏、配音、音效、预览与成片进入 Google Drive；本地工作副本和可重建临时文件进入现有 `.cache/` 忽略区。Git 只保存 Drive 文件 ID、SHA-256 等轻量引用。
- 原始文章仍以 `content/posts/CocosTennis/part-one` 至 `part-six` 为事实来源。
- 文章选择、旁白、字幕、画面与最终投稿由人审核。
- 未经单独授权，工具不调用任何视频平台投稿接口。

## 首集叙事提案

六篇文章可先编成三集，每集讲一个可以独立记住的工程问题；分集和时长保存在项目配置中，可由制作人调整，不绑定为工具限制。

1. **为什么要做 3D 球场，以及如何选型**：Part 1–2。由图文直播的体验问题开始，解释 3D 资产、动作资产、渲染框架和弹幕引擎接入的取舍。
2. **如何把比赛数据变成可播放的导演脚本**：Part 3–4。展示事件流到回合、确定性脚本骨架、LLM 解说层，以及实时性与生成延迟的取舍。
3. **客户端如何执行脚本并达到上线质量**：Part 5–6。展示 Native 推送、队列、章节调度、状态机、Handler、Cocos 渲染，再说明稳定性与性能优化。

建议首版以短视频平台适配的 9:16 画幅、约 4–6 分钟/集作为可配置默认值。画面优先使用流程图、架构演进、真实球场画面和少量关键代码；代码只展示足以解释决策的片段。不得为压缩时长而把文章没有证明的方案描述为已上线或有效。

## 设计方案

### 仓库布局

- 新增 workspace 包 `scripts/video-studio/`，封装命令行入口、项目校验、旁白引擎适配、渲染适配和 Google Drive 存储适配。
- 在 `video-projects/cocostennis/` 保存项目元数据、分集制作稿与 Git 管理的 Drive 资产清单。制作稿引用原文章路径及对应标题/小节，并声明每个场景的目的、屏幕文字、画面类型、旁白、字幕和所需素材。
- 项目目录只存可审阅、可 diff 的文本和小型配置。音频、视频、原始录屏、渲染输出均不进入 Git。
- 工作副本与渲染缓存放在 `.cache/video-studio/<project>/<episode>/`，从配置和 Drive 清单可重新拉取或生成。

### 人工主导的制作流程

1. 制作人显式选择文章和分集主题；工具检查来源路径有效，并提取标题、小节与本地图片引用供编排使用。
2. 制作人按故事线制作并审核 PPTX 分镜，每页对应一个可理解的工程步骤或关键画面。PPTX 与逐页 PNG 导出图是视频的视觉稿，保存在 Drive。
3. 制作人维护轻量 episode manifest，将稳定的 scene ID 映射到逐页 PNG、旁白文本、字幕、停留时间/转场、文章路径及可选的真实录屏。每个事实性场景都指回文章来源或标明是演示画面。
4. 本地 TTS 适配器按场景生成旁白片段；旁白文本和字幕保留在 Git，音频保存在本地缓存并可显式上传 Drive。
5. Remotion 渲染器按 manifest 顺序读取 PNG 与视频素材，叠加字幕、旁白和有限的镜头运动，先生成预览；制作人审片并调整分镜/时间轴后，显式批准当前 manifest 版本，再执行正式渲染。任何分镜、旁白、字幕或媒体变化都会使该批准失效。视频不解析 PPTX 内嵌动画。PPTX 有修改时，必须重新导出 PNG，manifest 用内容哈希检查导出图是否过期。
6. 工具只在明确的资产同步命令下上传/下载选定素材。上传完成后，资产清单记录 Drive 文件 ID、路径、MIME 类型、大小、SHA-256、角色、分集、来源和创建时间；下载时重新校验哈希。
7. PPTX、逐页导出图、配音、预览、录屏与成片按项目/分集/类别归档在 Drive。发布动作留给制作人在线下完成。

### Google Drive 接入

- 使用 Google 官方 Node.js `googleapis` 客户端；首次授权后由工具创建视频项目专用 Drive 根目录及子目录，所有新媒体由应用放入该目录。
- 请求最小 `drive.file` scope；它可管理应用创建的文件，或用户明确通过应用/文件选择器交给应用的文件，不用它扫描个人云盘。
- OAuth refresh token 保存于当前 macOS 工作站的 Keychain；客户端设置等非密钥配置放仓库外。任何 token、授权码和续传会话 URI 不得进入 Git、制作稿或日志。
- 大于 5 MB 或易受网络中断影响的媒体使用 Drive resumable upload。续传 URI 与已确认字节范围只保存在权限受限的 `.cache/video-studio/` 状态文件；Drive 会话最长一周后过期，过期后可重新发起上传。
- 上传前本地计算 SHA-256，并为每个不可变素材版本生成稳定 asset key；将 asset key 与 SHA-256 写入 Drive 私有 `appProperties`。重试时按专用父文件夹和 asset key 查找已上传文件，避免“上传已成功但本地清单尚未写回”造成重复。相同 key 的文件若大小/校验和不符则失败关闭，不覆盖远端文件；新内容使用新 key。
- Google Drive v3 文件元数据当前提供 `size`、`md5Checksum` 与可用时的 `sha256Checksum`；仅对 Drive 内二进制内容保证这些校验字段适用。客户端在上传前、下载后本地计算 SHA-256，优先与 Drive 返回的 SHA-256 比对，缺失时再用 MD5 辅助核验；SHA-256 与 asset key 写入本地清单及 Drive 私有 `appProperties`。Drive 资产清单只存元数据和引用，不存字节。

### 旁白与渲染

- 旁白接口与制作流程解耦，先定义本地 TTS provider contract；引擎选择以普通话自然度、运行条件、模型/代码许可和可复现性为准。语音文本不得默认发送到外部 TTS 服务。
- 渲染接口支持预览与正式输出；scene manifest 是渲染时间轴的唯一结构化输入，PPTX 导出的 PNG 是对应场景的视觉素材。每集不得各自复制一套渲染脚本。
- Remotion 是首选候选实现，其 `renderMedia()` 可接收 bundle、composition 与输入属性进行渲染；renderer contract 仍保持可替换。
- 许可是实现前置核验：Remotion 按自己的许可与条款分发，不应仅因代码公开就当作 MIT/Apache 等开源许可。现行 FAQ 将程序化调用 `renderMedia()` 纳入 automation；个人或不超过 3 人的组织/团队可在 Free License 下免费自动渲染。Company License 资格按所属组织总人数判断，即使只有一人实际使用；符合特定豁免的非营利组织等另行处理。需要 Company License 的自动化当前按 $0.01/次计价，最低 $100/月。本地渲染不自动豁免许可。实施前须结合实际使用主体、组织总人数及豁免条件核实；未核清前不启用 Remotion。若不符合免费条件或费用不合适，保留 renderer contract 并评估本地 FFmpeg 组合静态页、旁白和字幕的降级实现。
- 工具不得绕过人工审片。正式输出前本地检查编码、画幅、音量、字幕时间、黑帧、片尾、manifest 与素材哈希，以及事实场景的来源覆盖。

### 用户可见命令形态

以下是 CLI 能力草图，具体命令命名交给实现阶段统一：

```text
video-studio project validate cocostennis
video-studio episode preview cocostennis episode-01
video-studio episode render cocostennis episode-01 --quality final
video-studio assets push cocostennis episode-01
video-studio assets pull cocostennis episode-01
```

资产上传/下载必须由独立、显式命令触发；渲染命令不投稿，也不隐式改写 Drive 内容。每条命令提供明确的文件清单和失败原因。

## 方案比较

1. **所选：人工审核的 PPTX 分镜 + scene manifest + workspace CLI + Drive SDK + 可替换渲染器。** 制作人仍用熟悉的幻灯片流程组织视觉叙事；工具把导出的页面、逐段旁白、字幕、转场与来源校验装配成视频。可复用并保留人审，但 PPTX 导出与时间轴映射需纳入清单。
2. **直接用 Remotion/React 编排每个场景，不经过 PPTX。** 预览与渲染输入一致、动画控制更强，但画面编辑会转为代码/结构化数据，不符合用户提出的先用 PPT 组织画面的工作习惯。
3. **逐集手工用剪辑软件完成。** 初集启动快、视觉控制直接，但旁白、素材追踪、字幕时序和导出流程难以复用；不满足 workspace 工程化目标。

Google Drive SDK 而非桌面同步目录已由用户确认；采用 `drive.file`、专用应用目录和显式 push/pull 是本设计的最小权限实现选择。

## 验收标准

- CocosTennis 三集制作稿可由人编辑 PPTX 分镜和 scene manifest；校验器能验证文章引用、scene ID、素材键以及每页 PNG 与对应 PPTX 版本是否一致。
- 同一 manifest 可通过 TTS/渲染适配器生成可观看的本地预览；仅当前版本通过人工审片并显式批准后才能导出成片，来源内容变更会撤销该批准；同一输入保证场景顺序、切点和字幕映射一致。
- 通过模拟 Drive 接口测试上传状态恢复、过期会话重建、按 asset key 去重和下载哈希校验；真实 API 验证留到 OAuth 配置完成后进行。
- 上传/下载后的媒体具有可核对的 Drive 文件 ID、大小与 SHA-256；音视频字节不出现在 Git diff 中。
- 常规项目测试覆盖配置校验、文章来源失效、素材缺失、授权失败、可续传恢复、重复上传、损坏下载和渲染失败。
- CLI 不包含自动投稿命令；任何社交平台投稿流程独立于本项目。

## 实施阶段仍需决定的事项

- 选定符合普通话质量、许可和本地硬件条件的 TTS 引擎；先用同一段旁白做可比较的本地试听。
- 在依赖落地前，结合使用主体、规模与 CLI 的内部/外部使用方式核验 Remotion 许可；若归类不清或有未批准费用，先选 FFmpeg 本地 renderer。
- 实施时设置 Google OAuth 客户端与 macOS Keychain；验证 `drive.file` 仅能访问应用目录内素材，不要求全盘 Drive 权限。
- 制作人可在配置中调整分集、时长和画幅；首版默认采用本文提案，不需要增加通用剪辑器或图形 UI。

## 参考资料

以下是本设计核对的官方资料；Google 和 Remotion 许可/接口可能更新，实施前需复核。

- [Google Drive API Node.js quickstart](https://developers.google.com/workspace/drive/api/quickstart/nodejs)
- [Drive API OAuth scopes](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)
- [Drive resumable uploads](https://developers.google.com/workspace/drive/api/guides/manage-uploads)
- [Drive file search and `appProperties`](https://developers.google.com/workspace/drive/api/guides/search-files)
- [Drive v3 File metadata](https://developers.google.com/workspace/drive/api/reference/rest/v3/files)
- [Remotion terms and conditions](https://www.remotion.dev/docs/terms)
- [Remotion renderMedia API](https://www.remotion.dev/docs/renderer/render-media)
- [Remotion license and pricing](https://www.remotion.dev/pricing)

## 实施边界

设计已获用户批准。当前交付转为分阶段实施计划；在计划确认前不新增 workspace 包、不安装依赖、不创建 OAuth 客户端、不连接或写入 Google Drive、不生成旁白/视频素材，也不实现自动投稿。
