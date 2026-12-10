# 《在 Mac 上跑混元 3D，从两个 PR 开始》写作提纲

2026 年 12 月 10 日。读者是想在 Apple Silicon 上跑图像生成 3D、也想知道移植是否值得的开发者。写成一篇可以从头读完的中文工程复盘。

## 选定的写法

作者选择按亲历顺序写。clone 的直接原因是仓库声明支持 Mac；随后遇到推理兼容问题，继续做 fork 的动力是性能。作者当时看到的第一次报错没有原始记录，不虚构终端现场。用两个公开 PR 作第一个可以复核的现场。另一种按抠图、形状、贴图、导出逐模块写的方案便于查实现，却会把两次 PR 和后续迁移的因果拆散。正文保留一张流程图承担查阅功能。

## 叙事与证据

1. **仓库写着支持 Mac，推理模式却跑不通。** 上游 3 月的版本已有 MPS、Metal、MLX 形状 DiT 和 VAE 解码器，以及贴图 inner UNet 加速。10 月 26 日两个 PR 来自同一轮实机分析。#1 给 DiT 补上 `eval()`，并用 MPS 支持的 `index_add_` 做专家输出累加；一次 FP32 DiT 前向逐位一致。#2 用固定容量的专家路由移除逐层 GPU 回读。PR #2 记录为 48 GB 的 M 系列 Ultra，fp16，串行独占。这组计时只跑形状生成，止于白模；其中 MLX DiT + MLX 解码器同配置两轮从 165.8 / 655.7 秒变为 70.3 / 74.6 秒。两项 PR 在上游以未合并状态关闭，提交进入作者 fork 的 main。说明较小容量曾发生溢出，避免把这个修复写成没有代价的普适公式。
2. **为什么接着改写去噪循环。** 原混合贴图在 Torch 里处理首步和参考图缓存，后续借 MLX 跑内层 UNet。10 月的工作将中间张量、无分类器引导（CFG）和 UniPC 调度历史留在 MLX，减少迭代间的跨框架往返。配一个选择失误作为转折：同一张 512 像素贴图放大四倍，MLX RealESRGAN 的三个稳态样本为 2.131、2.135、2.159 秒，Torch/MPS 为 0.859、0.865、0.940 秒。输出接近仍不足以让它接管混合模式的默认超分。
3. **12 月补齐从照片到模型的独立推理。** 按一张照片的去向说明：Shape 复用已有 DiT/MoE，接入 DINOv2-L 图像条件、FlowMatch 调度和 ShapeVAE 几何解码，经过八叉树采样与等值面提取得到白模。CPU 重网格化并展开 UV，Metal 先把几何渲染为六视角的法线与位置图，供 Paint 使用。Paint 补齐 DINOv2-giant、参考 UNet、贴图 VAE 编解码及多视图去噪，再把各视角生成的基础色与金属度/粗糙度烘焙回 UV 图集，导出带材质的 GLB。图中标注 CPU 重网格化、UV 展开与 GPU 神经推理。独立 CLI 和 Gradio 可在无 Torch 的环境运行，原始权重一次性离线转换仍需 Torch，主入口默认仍是混合模式。
4. **时间究竟省在哪里。** 用下面三行做正文表，单位秒，每格顺序为纯 Torch/MPS → 独立 MLX。M5 Pro、48 GB，每张图每条路径各一次，关闭抠图，Torch 对照关闭 MLX 加速，两边均使用 Metal 光栅器；默认混合后端留给后续三方对照。配对初始噪声，Shape 30 步、Paint 15 步、六视角，同样经过导出。两端 Shape 和 Paint 均排除单独计时的模型加载，端到端另含模型加载、网格处理、烘焙、导出和预览。三组中 Paint 的耗时降幅都超过 Shape。以咖啡为例，MLX 的 80.09 秒 Paint 推理里，69.51 秒仍用在 15 步去噪上，给下一轮性能分析留下了具体入口。进程峰值 RSS 单列，避免和框架记录的 GPU 分配峰值混算。PR、三图对照、Vision 抠图实验各用独立表注。

   三图配对，纯 Torch/MPS → 独立 MLX，每图每后端一次，耗时单位为秒。

   | 输入 | Shape | Paint | 端到端 |
   |---|---:|---:|---:|
   | 机器人 | 94.62 → 66.51 | 188.96 → 73.49 | 317.88 → 154.26 |
   | 咖啡 | 86.85 → 79.79 | 195.80 → 80.09 | 318.98 → 178.12 |
   | 芦荟 | 86.15 → 81.66 | 199.62 → 77.66 | 319.20 → 175.01 |

5. **删掉依赖后，把模型转过来看。** 独立路径用 Vision 做前景，Accelerate 做掩膜膨胀，C++ 处理缩放、深度边缘和 UV 补洞，Pillow 编码材质图。讲清怎样用旧输出检查结果。12 月 10 日的混合路径实验中，咖啡原图前景 IoU 为 0.99364，成品转到侧面却能看到红杯壁上的浅斑。说明先排除了连续请求的缓存串图，又固定 Shape 和 Paint 的 RGBA 来源。咖啡是新配对，芦荟成品来自归档，透明机器人只验证了输入与透传。混合模式继续默认 rembg，独立模式已用 Vision；保留单图背面缺少真值的限制。
6. **接下来值得做的实验。** 优先做两个。其一，在混合路径固定原始照片、种子和相机，交叉使用两引擎的形状与贴图条件，补上同引擎复跑，用相同角度的材质和轮廓定位咖啡色斑。其二，对同一组输入分别重复测独立 MLX、纯 Torch/MPS 和默认混合，分开冷启动、稳态、Shape、Paint、完整耗时和进程峰值 RSS；先找占时最大的阶段，再选择优化对象。两项均作为后续提案。

## 配图、来源与本地预览

用一张 Mermaid 图说明一次生成中哪些步骤转到 MLX，以及 Metal 和 CPU 各负责什么。正文放一张三图实测表、一张来源可核验的后端成品对照图，以及 Wiki 已标注的咖啡杯原图与双引擎四视图；标明栏目、视角和测试条件。编辑决定是以咖啡为主例、用芦荟保留薄叶差异，架构缩写在第一次出现时解释。素材沿用实测归档。

正文拟放在 `content/posts/hunyuan3d-macos-mlx/index.md`，使用 LastStand 独立文章目录和 `draft: true`。本地验证包括 Hugo 草稿预览、图表和图片渲染、窄屏查看、普通构建排除草稿。预览交作者审阅，发布另行决定。

- [上游的 MLX 基线](https://github.com/noahcorona/Hunyuan3D-2.1-macOS/tree/e644522)、[MPS 修复 PR](https://github.com/noahcorona/Hunyuan3D-2.1-macOS/pull/1)、[MLX 路由 PR](https://github.com/noahcorona/Hunyuan3D-2.1-macOS/pull/2)、[10 月形状生成的原始评估口径](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/blob/e897ff3/docs/handoffs/2026-shape-demos/HANDOFF-mlx-evaluation.md)
- [RealESRGAN 试验](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/blob/e897ff3/docs/handoffs/HANDOFF-r2-realesrgan-20261028.md)、[驻留去噪循环](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/blob/e897ff3/docs/handoffs/HANDOFF-r3-resident-loop-20261028.md)
- [独立环境和推理链](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/blob/e897ff3/docs/mlx-torch-free-runtime.md)、[三图配对与质量记录](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/blob/e897ff3/docs/mlx-productization-plan.md)。阶段数据来自该文标记的 `productization/paired-summary.json`，三张 `*-paired-review.png` 是同一批运行。
- [原生图像算子对照](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/blob/e897ff3/docs/macos-native-image-operations.md)、[Vision 与 rembg 四视图、原始数据与成品](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/wiki/Vision-rembg-macOS-2026-12-10)
