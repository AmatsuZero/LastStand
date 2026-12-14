# CocosTennis 视频运行时选择与验证

日期：2026-12-13（Asia/Shanghai）

## 结论

- 本地旁白：`sherpa-onnx-node` 2.0.4 + 已缓存的 `vits-melo-tts-zh_en`，默认不调用网络服务。
- 视频渲染：Remotion 4.0.549。用户已明确这是个人技术博客；安装包内的 Remotion license 将个人列入免费许可对象，并允许非商业或商业创作。免费许可资格以个人作者身份为前提；若视频制作日后改由需企业许可的实体开展，需重新核对。
- 生成视频、WAV、模型和 Remotion 临时产物保存在 `.cache/video-studio/`，Git 只保存工具代码、旁白/字幕文本、清单及轻量 QC/审批元数据。
- 首版 renderer 使用固定 30 fps 的 9:16 Remotion Composition；scene 顺序、每段时长、字幕和旁白绑定都来自 episode manifest。真实 PPTX/PNG 视觉素材仍需制作后才能生成真实分集预览。

## 许可与技术依据

- `sherpa-onnx-node@2.0.4` 的已安装 `package.json` 标注 Apache-2.0，且 optional dependency 提供 `sherpa-onnx-darwin-arm64@2.0.4`。
- `.cache/video-studio/models/unpack/vits-melo-tts-zh_en/README.md` 说明该目录模型由 MyShell MeloTTS 转换，中文/英文模型包含一个女声；同目录 `LICENSE` 为 MyShell.ai MIT 许可。模型和声音权重不提交 Git。
- `@remotion/bundler`、`@remotion/renderer`、`remotion` 均锁定 4.0.549；Remotion renderer 的已安装 `LICENSE.md` 对个人创作提供免费许可。renderer 类型/实现包含 `bundle()` 的 `publicDir`、`selectComposition()` 与 `renderMedia()`，并可通过 `licenseKey: 'free-license'` 表明适用的免费许可。
- 官方参考（与设计文档一致）：[Remotion renderMedia](https://www.remotion.dev/docs/renderer/render-media)、[Remotion 许可](https://www.remotion.dev/docs/license)、[Remotion 定价](https://www.remotion.dev/docs/license/pricing)、[Remotion terms](https://www.remotion.dev/docs/terms)。实现时以锁文件中的确切版本为准；若升级 Remotion，重查许可和 API。

## 本地 TTS 冒烟测量

在 macOS ARM64 上使用 Node.js v26.15.0、`sherpa-onnx-node@2.0.4` 和本地 182 MB 模型目录执行普通话样稿。命令使用 macOS `sandbox-exec` 的 `(allow default) (deny network*)` 沙箱，因此此生成过程没有网络访问权限。

- 输出：`.cache/video-studio/cocostennis/runtime-sample/narration.wav`
- WAV：PCM s16le、44,100 Hz、单声道，时长 17.345918 秒，大小 1,529,954 字节
- provider 返回时长：17,346 ms
- SHA-256：`61b5e8a7bba3999cfd34ee058ab08adaa1f95e3023bf991342dc41d2c4670454`
- 本轮验证为“可本地生成、WAV 可读”；声音的自然度、术语读音和节奏尚未人工试听确认，不将其描述为已通过音质验收。

## 退路与启用门槛

- 不可用或不满足 Remotion 许可时，保留 renderer contract 并改用 FFmpeg；不让工具隐式发送内容到云端。
- TTS 只写调用方指定的 `.cache/video-studio/` WAV 文件；模型缺失、引擎错误、无效 WAV 或非缓存输出路径均应失败并报告诊断。
- `episode preview` 必须因真实 PNG 缺失而拒绝当前 CocosTennis 分集；合成图像只用于测试渲染器和 QC，不登记成正式项目素材。
- 预览通过 QC 后才允许对当前内容摘要执行人工批准；final 渲染要求摘要仍一致且 QC 通过。
## Remotion 运行时烟测（合成输入）

2026-12-13 在独立缓存目录 `.cache/video-studio/runtime-smoke/episode-01/` 完成一次真实 Remotion preview render。输入 PNG 为单色测试画面，WAV 为合成音频；渲染帧中显示 `Synthetic renderer test`，不包含 CocosTennis 场景内容。

- Renderer 返回：1080×1920、2,000 ms，SHA-256 `4b27aa0ef784bf9521a1585631cd28edb56cb976ceea56a3e9f7c7ccfdb8a2b8`。
- `ffprobe`：MP4 容器，H.264/yuv420p 1080×1920 30 fps 视频流，AAC 48 kHz 双声道音频流，容器时长 2.005 秒，大小 98,373 字节。
- QC：`diagnostics: []`；生成帧已人工目视确认文字可见。
- 这项烟测只证明本地合成、Remotion 渲染与媒体 QC 链路可运行。它不验证 CocosTennis 真实素材、完整约 5 分钟分集的性能、旁白音质或投稿效果。
