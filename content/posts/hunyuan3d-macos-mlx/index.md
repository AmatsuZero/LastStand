---
title: "在 Apple Silicon 上重写混元 3D：完整生成从 319 秒到 175 秒"
description: "混元 3D 把 macOS 列入支持平台，安装说明却在 A100 上。补齐 MPS 推理、把 15 步去噪搬进 MLX 后，完整生成从 319 秒降到 154–178 秒；更快的抠图被杯壁浅斑否决。"
date: 2026-12-10T14:08:00+08:00
draft: false
categories: ["工程化"]
tags: ["Apple Silicon", "MLX", "Metal", "计算机视觉", "3D", "原创"]
---

混元 3D 的 README 把 macOS 写进了支持平台，同一页的安装说明却在 NVIDIA A100 上跑，贴图用的光栅器还要直接编译 `.cu` 文件。

想在 Apple Silicon 上走完「一张照片 → 带材质的 GLB」，得先把这条流水线里跑不动的那几段换掉。这篇记录换的过程：两处推理路径的修复、一次把 15 步去噪整体搬进 MLX 的改写，以及一次被肉眼可见的色斑否决的优化。

这次移植的代码和 macOS 安装步骤都在我们的 GitHub 仓库 [AmatsuZero/Hunyuan3D-2.1-macOS](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS)。

> **结论**：M5 Pro、48 GB 统一内存上，三张图的完整生成从 319 秒降到 154–178 秒，收益的大头来自把 15 步去噪留在 MLX（贴图推理 189 → 73 秒），另有约 18 秒来自不再加载 Torch 权重。混合模式仍默认 rembg，因为 Vision 抠图的成品在杯壁上有可复现的浅斑。

## 一条照片到 GLB 的流水线

2025 年 6 月 13 日，腾讯开源了 [Hunyuan3D-2.1](https://github.com/Tencent-Hunyuan/Hunyuan3D-2.1)，给它一张照片，就能生成带材质的三维模型。拿后来实测的咖啡杯来说，Shape 先生成杯身和杯托的网格，Paint 再给杯壁上色，并生成描述勺子金属度和粗糙度的贴图。我想在自己的 Mac 上跑完这两步，把杯子转个角度，看看照片里看不到的那一面。[^tencent-release]

首发版把 macOS 列进了支持平台，但安装说明写的测试机器是 [NVIDIA A100](https://www.nvidia.com/en-us/data-center/a100/)，第一条命令装的是为 [CUDA](https://developer.nvidia.com/cuda-zone) 12.4 构建的 PyTorch。再往下，贴图用的光栅器直接调用 `CUDAExtension` 编译 `.cu` 文件。Apple Silicon 的 GPU 用不了这套 CUDA 扩展，照着首发说明，走不完从照片到带材质模型的流程。[^tencent-install][^tencent-raster]

2026 年 3 月，noahcorona 在腾讯代码的基础上做了 [Hunyuan3D-2.1-macOS](https://github.com/noahcorona/Hunyuan3D-2.1-macOS/tree/e644522)：[PyTorch](https://github.com/pytorch/pytorch) 通过 [MPS（Metal Performance Shaders）后端](https://docs.pytorch.org/docs/2.5/notes/mps.html) 使用苹果 GPU，光栅器有了 [Metal](https://developer.apple.com/metal/) 实现，后来还用 [MLX](https://ml-explore.github.io/mlx/build/html/index.html) 加速了部分形状和贴图计算。

README 里列着在 M4 Max 上生成贴图的分段计时，我于是把这份代码克隆到了自己的 Mac 上。[^mac-port][^upstream]

到 12 月，这条流水线在自己的 fork 里已经能整段跑通。中间有六段计算，每段落在不同的执行单元上：

```mermaid
flowchart TD
    I["输入照片或透明 PNG"] --> F["准备前景 RGBA"]
    F --> S["MLX · Shape 生成白模"]
    S --> U["CPU · 整理网格、展开 UV"]
    U --> R["Metal · 渲染六视角法线和位置"]
    F --> P["MLX · Paint 生成六视角材质"]
    R --> P
    P --> B["投影到 UV、补洞并烘焙"]
    U --> B
    B --> G["GLB · 网格与内嵌材质"]
```

Shape 侧用 [DINOv2-L](https://github.com/facebookresearch/dinov2) 从输入照片提取特征，作为 [DiT（Diffusion Transformer）](https://openaccess.thecvf.com/content/ICCV2023/html/Peebles_Scalable_Diffusion_Models_with_Transformers_ICCV_2023_paper.html) 的图像条件。DiT 用 [Transformer](https://arxiv.org/abs/1706.03762) 的注意力机制建模形状各部分之间的关系：每一步读取当前形状表示、时间步和照片特征，预测这一轮该怎样调整；调度器据此更新表示，最后由[变分自编码器（VAE）](https://arxiv.org/abs/1312.6114)的解码器还原成几何。

网络回答的是「空间里哪些位置构成物体表面」，八叉树采样和 [Marching Cubes 等值面提取](https://scikit-image.org/docs/stable/api/skimage.measure.html#skimage.measure.marching_cubes)把这些答案变成三角网格。[^shape][^runtime]

中间那段由 CPU 和 Metal 接手：整理网格并[展开 UV](https://docs.blender.org/manual/en/latest/editors/uv/introduction.html)，给表面的每个位置分配纹理坐标；Metal 再从六个相机角度画出法线图和位置图，告诉贴图网络各处表面朝哪儿、在哪里。

Paint 侧是扩散模型的常规结构：参考 [U-Net](https://lmb.informatik.uni-freiburg.de/people/ronneber/u-net/) 的编码器逐层缩小特征图，解码器逐层放大，并通过跳跃连接取回编码时同一分辨率的细节，它预测的是每一步贴图去噪要去掉的噪声。15 步去噪结束后，六个视角各输出一张基础色图和一张金属度／粗糙度图，烘焙回同一套 UV，和网格一起写进 [GLB（二进制 glTF）](https://github.com/KhronosGroup/glTF/blob/main/specification/2.0/Specification.adoc#binary-gltf-layout)，能直接交给 3D 查看器。

走到这一步，独立命令行和网页界面都能在没有安装 Torch 的环境里完成推理；只有把原始权重转成 MLX 格式的一次性步骤仍用 Torch。[^upstream][^loop][^paint][^runtime]

## 第一个问题：漏掉的 eval() 和一个不存在的算子

我遇到的第一个问题出在形状生成：用 PyTorch 的 MPS 后端跑，代码能生成网格，可一把模型切到推理模式，程序就在第一层[混合专家网络（MoE）](https://arxiv.org/abs/1701.06538)报错。

MoE 会把表示形状的一组向量（token）分给不同的专家子网络，再汇总结果。查下来才知道，先前能出网格，是因为这层一直走训练分支——代码漏掉了一次 [`model.eval()`](https://docs.pytorch.org/docs/2.5/generated/torch.nn.Module.html#torch.nn.Module.eval)。真正的推理分支要用 [`scatter_reduce_`](https://docs.pytorch.org/docs/2.5/generated/torch.Tensor.scatter_reduce_.html) 把各个专家的结果按行加回来，而当时的 PyTorch 2.5.1 没有实现对应的 MPS 算子。两个问题恰好把彼此藏住了：不修 `eval()`，就永远走不到那个跑不了的算子。[^pr1]

修法是补上 `eval()`，把同一项求和改写为 MPS 支持的 [`index_add_`](https://docs.pytorch.org/docs/2.5/generated/torch.Tensor.index_add_.html)。为防止「能跑了，形状却悄悄变了」，我拿同一批 4,096 个 token 跑了一次完整的单精度（FP32）DiT 前向计算：六层 MoE 全部经过，两条分支的最大绝对差为 **0**，余弦相似度为 1.0。[^pr1][^shape-bench]

这次修复还顺带换来一次提速。训练分支要对隐状态做 `repeat_interleave` 再 `index_put`，换成推理分支后，纯 MPS 的端到端生成从约 250 秒降到 171 秒，DiT 单步从约 21.3 秒降到 13.4 秒。这组数字在另一台 M 系列 Ultra（48 GB 统一内存）上测得，PyTorch 2.5.1、DiT 10 步，与下表 30 步的 Shape 推理不是同一口径。[^pr1][^shape-bench]

这一步也没有踩到后面企鹅贴图里的坑。Shape 的 DINOv2-L 读入 518 × 518 图像，每 14 × 14 像素切一个 patch，得到 37 × 37 网格，正好与预训练位置编码同尺寸，直接使用原表；`37 × 37 → 16 × 16` 的插值在这组白模计时里没有执行。[^shape-pos]

## 第二个问题：同一份配置，一次 165.8 秒，一次 655.7 秒

形状生成的第二个问题出在 MLX 版 MoE 上。同一份「MLX DiT + MLX 解码器」的配置，串行独占 GPU 跑两次，一次用了 **165.8 秒**，另一次用了 **655.7 秒**。

MLX 用统一内存，CPU 和 GPU 访问同一份数组，省掉了显存到主存的复制；可它取结果时仍有等待成本。MLX 采用[延迟求值](https://ml-explore.github.io/mlx/build/html/usage/lazy_evaluation.html)，写下一串数组运算时先记下它们之间的依赖，等 Python 要把结果读成列表，相关运算就必须完成。原来的实现正好踩在这上面：每层都按专家把 token 排序，再用 `.tolist()` 把「每个专家分到了多少 token」从 GPU 读回 CPU，一个去噪步要等六次。每个专家紧接着跑一次行数取决于这个数字的矩阵乘法，形状随每一步的分配变化，CFG 的 batch 一放大，GPU 流水线就不断被主机同步打断。[^pr2]

单独测 DiT 前向，问题比端到端更清楚。半精度下沿用原来的路由，batch 1/2/3 分别用了 2055、8308、**60612 毫秒**；同样宽度的普通前馈层只用了约 1700–5600 毫秒，接近线性。路由路径从 batch 1 到 batch 3 退化了 **29 倍**。[^pr2]

改法是给每个专家预留固定数量的槽位，让 GPU 自己完成分配：所有形状在前向之间保持一致，主机同步归零，MLX 也能复用编译好的 kernel。容量得拿真权重试——实际路由倾斜得厉害，单个专家最多能吃掉约 27% 的槽位；余量系数设为 2.0 时，有一层的 16,388 次分配溢出了 113 次；调到 2.5，真实流水线才不再丢槽位。[^pr2]

改完后，同样的半精度形状配置在串行独占 GPU 的两轮里分别用了 **70.3 秒和 74.6 秒**，波动从 4.4 倍收到 6% 左右，计时到白模为止。与旧实现在真实权重下对照，batch 1/2/3 的最大相对差分别是 9.5e-5、5.3e-4、2.4e-4，属于半精度舍入量级。[^pr2][^shape-bench]

两处修改都是 10 月 26 日向上游提的 PR。上游仓库的 Issues 是关闭的，bug 报告只能写在 PR 描述里；两个 PR 一直没有 reviewer，12 月 9 日我自己把它们关掉，改动全部留在 fork 的主分支上。[^pr1][^pr2][^fork]

## 把 15 步去噪整体搬进 MLX

白模决定杯子长什么样，贴图决定转动它时能不能看到杯壁的红色、杯托的花纹和金属勺子的反光。上游已经把贴图的内层 U-Net 搬到了 MLX：第 1 步由 PyTorch 建立参考图缓存，第 2 到 15 步可以用 MLX 做内层预测。可一次预测算完，下一步还要用预测结果更新中间图像表示，也就是 latent。只加速 U-Net，中间数据仍会在框架之间往返。[^upstream][^loop]

于是我先把权重离线转成 MLX 能直接加载的文件，随后把[无分类器引导（CFG）](https://arxiv.org/abs/2207.12598)和 [UniPC](https://github.com/wl-zhao/UniPC) 调度器也搬过去：前者组合不同条件下的预测，让生成结果贴近参考图；后者利用当前和前几步的预测，算出下一步的 latent。这样在第 2 到 15 步之间，latent、预测结果和求解器需要的前几步历史都留在 MLX；这一版仍由 Torch 准备外层参考条件，最后再把 latent 交回原有图像解码器。把范围限制在循环内部，好处是能固定输入，从第一个出现偏差的步骤往回查。[^weights][^loop]

同样的思路也试过用在 [Real-ESRGAN](https://github.com/xinntao/Real-ESRGAN) 上——用这个单图像超分模型把一张 512 × 512 的基础色贴图放大到 2048 × 2048。与 Torch/MPS 对照，8 位颜色通道的平均绝对误差只有 0.114；可看三次稳态计时，MLX 用了 **2.131、2.135、2.159 秒**，Torch/MPS 只用了 **0.859、0.865、0.940 秒**。这次移植留下了可用的实现和对照样本，混合模式仍沿用原来的超分路径，后续精力投给了每次贴图都会重复执行的去噪循环。[^sr]

## 招牌上的红色 3

改写完要先证明结果没变。用来对照的是一只举着「HY3D」招牌的企鹅：参考图里三个字母是黑的，只有数字 3 是红的。它先暴露出来的问题，跟 MLX 没有关系。

PyTorch 2.5.1 生成的 GLB 有网格、有 UV，两张材质图也都能解码，打开却发现四个字符全黑。沿着参考图往下查，Paint 的 DINOv2-giant 读入 224 × 224 图像，需要把预训练的 37 × 37 位置编码网格缩到 16 × 16。旧版 MPS 确实提示这次双三次插值会回退到 CPU。但回退本身不是问题，问题在进插值之前：用真实权重逐步对照，网格重排后两端的值还完全一致，在 MPS 上把这个非连续视图从 fp16 转成 fp32 时，交给插值的数值就已经变了。最后的插值结果与 CPU 参考的余弦相似度是 −0.00143。只改一处，在类型转换前调用 `.contiguous()`，同一个回退算子就得到与 CPU 逐元素一致的结果。升到 2.14.1，原写法的转换也逐元素一致，插值结果的余弦相似度接近 1。[^sign-upgrade][^sign-layout]

换了环境，纯 Torch 已经能画对招牌，让 MLX 接手内层预测的混合模式却把三个字母也染红了。两版 Torch 即使用同一个 seed，MPS 生成的初始噪声相关系数也只有 0.00777。我把实际噪声存下来重放，再把参考条件和相机也固定住，两条路径的第 1 步完全相同，到 MLX 接手的第 2 步才分开。原模型先把基础色与金属度／粗糙度两组通道拼在一起，再分给各个注意力头；MLX 实现提前分了头，每个头读到的通道就变了。恢复原顺序，三个字母都变回了黑色。随后又补上加载器漏掉的一层上采样卷积权重，固定条件跑两遍，15 步的中间结果和最终 12 张图才逐项对上。[^sign-noise][^sign-upgrade]

![企鹅招牌在四个阶段的颜色对照](hy3d-sign-color.png)

*上排是参考图和旧 GLB 的原始基础色图集裁切，中排对照两次混合贴图的正面基础色输出，下排是修复后从 Blender 渲染的完整模型。*

颜色对上之后，这套改写才有了能拿去做速度对照的基准。

## 收益：三张图，六次生成

我在 **M5 Pro、48 GB 统一内存**上测了金属机器人、咖啡杯和细叶芦荟。每张图在纯 Torch/MPS 和独立 MLX 上各跑一次，两边都关闭抠图、配对初始噪声，使用相同的 Metal 光栅器，Shape 30 步、Paint 15 步、六个视角，Torch 对照关闭 MLX 加速。[^pairs]

先看混合模式本身。同一份白模和实际初始噪声，新旧两套混合环境各跑三次完整贴图，耗时中位数从 **196.74 秒降到 117.71 秒**。新环境同时换了 Torch、修了 MLX 权重与通道顺序，还把一段烘焙移回 MPS，所以这组数字衡量的是整套改动；它从已有白模开始计时，也不包含与纯 Torch、独立 MLX 的同机三方对照。[^paint-stack]

下表单位为秒，每格为 **纯 Torch/MPS → 独立 MLX**。三组 Torch 对照均使用 PyTorch 2.14.1。Shape 和 Paint 两列只计各自推理；完整生成另含模型加载、网格处理、渲染、烘焙、导出和预览。[下载六次运行的分段计时（含模型加载）和进程驻留内存（CSV）](paired-measurements.csv)

| 输入 | Shape 推理 | Paint 推理 | 完整生成 |
|---|---:|---:|---:|
| 机器人 | 94.62 → 66.51 | 188.96 → 73.49 | 317.88 → 154.26 |
| 咖啡 | 86.85 → 79.79 | 195.80 → 80.09 | 318.98 → 178.12 |
| 芦荟 | 86.15 → 81.66 | 199.62 → 77.66 | 319.20 → 175.01 |

三张图都是 **Paint 省下的时间最多**。咖啡在 Shape 上省了约 7 秒，在 Paint 上省了约 116 秒；改完以后，80.09 秒贴图推理中仍有 **69.51 秒**用在那 15 步去噪上。

扣掉两段推理，三张图每次还省了 17.75–20.03 秒，其中最固定的一项来源是模型加载。纯 Torch/MPS 每次都要从原始检查点加载权重并构建网络，独立 MLX 直接读取预先转换好的权重。

拿咖啡来说，Shape 模型加载从 16.66 秒降到 0.53 秒，Paint 模型加载从 5.40 秒降到 1.73 秒。两次加载合计省了 **19.80 秒**，其余非推理环节反而合计多用了 1.70 秒（三张图在 0.79–2.83 秒之间），因此推理之外净省 **18.10 秒**。Torch 对照是在 `import torch` 之后才开始计时的。

同一组运行里，按机器人、咖啡、芦荟的顺序，纯 Torch/MPS 的[进程峰值 RSS](https://docs.python.org/3/library/resource.html#resource.getrusage) 为 17.59、16.46、17.95 GiB，独立 MLX 为 7.91、7.91、7.94 GiB。这里测的是进程的驻留内存，GPU 分配器有自己的统计口径。[^pairs]

![同一张芦荟照片在两种后端的成品](aloe-paired-review.png)

*从左到右是原图、独立 MLX、纯 Torch/MPS。两边都关闭了抠图。对着花盆上沿看，两边都把盆做出来了；沿着细叶往叶尖看，轮廓已有分岔。*

## 质量：从网格闭合到逐像素一致

六次运行都导出了基础色和金属度／粗糙度纹理，质量检查还揪出了计时表看不见的问题。最初的 MLX 芦荟白模没通过网格闭合检查；修掉退化三角形后，三个 MLX 白模复跑都通过了。芦荟在修复前后的四个固定视角轮廓逐像素相同，而它与 Torch 白模之间的叶缘差异仍在。网格是否闭合、叶尖是否像照片，是两件可以分别检查的事。[^pairs]

机器人又暴露出一个不同的问题。同一份网格连续渲染 12 次，背面法线图出现了两个版本，只有盾牌边上的 3 个像素不同，单通道最多差 2/255。把两套条件图分别送进同一套 Paint，各自都能精确重现对应的 12 张输出，成品预览的单通道峰值却差到 87/255。追到 Metal 光栅器才发现，两个三角形在同一像素上的量化深度相等时，原来谁最后写入，谁就赢。独立后端改为在同深度下固定选面编号最小的三角形，两个新进程重新生成的机器人贴图逐像素一致。[^metal-ties]

![机器人背面法线图与成品差值对照](robot-metal-depth-tie.png)

*左上框出背面法线图的 3 个差异像素所在区域，右上框出成品差值最大的区域。下排前两格取自同一位置。最右格把每个像素最大的 RGB 通道绝对差放大 4 倍，越亮表示差异越大。*

## 代价：杯壁上的一块浅斑

有了可重复运行的成品，最后一轮优化想把混合模式的默认抠图也从 rembg/ONNX 换成 Vision。第一轮先撞上一个跟抠图无关的故障：在同一个 Gradio 进程里先传咖啡、再传芦荟，第二次已经算出了芦荟的图像特征，出来的顶点和面索引却还是咖啡的。直接喂抠好的图片也能复现。DiT 条件缓存和几何解码器缓存都改为按请求重置后，「咖啡 → 芦荟 → 咖啡」才逐次对上各自的新进程基准，修复前那组芦荟结果也从引擎对照里剔除了。[^cache][^vision]

还有一个容易漏掉的变量。旧 CLI 的 rembg 路径通常让 Paint 读原图，Vision 候选让它读抠好的图。于是重跑咖啡时，让每个引擎先保存自己的 RGBA，再让 Shape 和 Paint 都读这一份。两套结果各由一个新进程从原始照片跑到成品，固定种子 42，Shape 50 步（比主表多 20 步，用来放大差异）。rembg 的前景提取使用 ONNX Runtime 的 CPU 后端。[^vision]

| 咖啡，各一次 | rembg | Vision |
|---|---:|---:|
| 前景提取（秒） | 2.95 | 0.62 |
| 完整生成（秒） | 398.92 | 426.86 |
| 峰值 RSS（GiB） | 21.46 | 14.87 |

这一次 Vision 抠图快了 2.33 秒，完整生成却多花了约 28 秒；单次计时不足以给两种引擎排快慢。两张输入掩膜的交并比（[IoU](https://scikit-learn.org/stable/modules/generated/sklearn.metrics.jaccard_score.html)）高达 **0.99364**，这个数是用交集面积除以并集面积得到的。只看抠图和内存，Vision 很有吸引力。但把两份成品转到相同角度，差异就在杯壁上。

![咖啡原图、rembg 成品和 Vision 成品](coffee-review-annotated.png)

*左为咖啡原图，中为 rembg，右为 Vision。看右栏下排两个红框，同一块浅斑在一个角度位于杯壁右缘，换个角度出现在左缘。中栏相同角度没有这块斑。*

Vision 成品的网格、UV 和两张内嵌纹理都与历史 Vision 成品一致，这块浅斑可以复现。单张照片没有背面真值，能确认的是一项肉眼可见的外观风险：一个快 2.33 秒、省约 6.6 GiB 内存、掩膜 IoU 0.99364 的方案，被一块斑挡在了默认路径之外。芦荟沿用核过哈希的归档成品；透明机器人只验证了原始 alpha 透传，以及送给 Paint 的参考图逐像素一致。按当时定下的成品验收条件，**混合模式继续默认 rembg，独立 MLX 保留 Vision**。想自己转动咖啡杯，可以从实验 Wiki 下载两份 GLB、固定机位的四视图和测量数据。[^vision]

## 让它在别人的机器上也跑得起来

最初 clone 下来，上游的 Mac 安装说明要分几次用 [`pip`](https://pip.pypa.io/en/stable/) 装 Torch、项目依赖和 MLX。命令行能跑 `demo.py`，但输入写死为 `assets/demo.png`，输出写死为 `demo.glb` 和 `demo_textured.glb`。想接连试三张图，就得改脚本或替换示例文件，还要记得挪走上一次的结果。[^upstream][^old-demo]

我把 Mac 上的 Python 版本、依赖和入口统一交给 [uv](https://docs.astral.sh/uv/) 管：`.python-version` 固定为 3.11.16，`pyproject.toml` 区分形状、贴图、界面和独立 MLX 等依赖组，`uv.lock` 记录各组解析到的版本。默认的 Torch/MPS 混合环境放在 `.venv`，独立 MLX 放在 `.venv-mlx-runtime`。新的命令行入口 `cli` 里，图片、后端和输出目录都可以通过参数指定；想在浏览器里上传图片、查看模型，就用 `app` 启动 Gradio。用户通过 `--backend mlx-standalone` 选择独立路径，默认入口继续使用 Torch/MPS 混合模式。[^env][^launch][^runtime]

省掉的依赖不是随手删的。上游把 Gradio、OpenCV、抠图库 [rembg](https://github.com/danielgatis/rembg) 和运行抠图模型的推理引擎 [ONNX Runtime](https://onnxruntime.ai/docs/) 列在同一份安装清单里。

独立模式把前景换成 Apple Vision 之后，同一台 M5 Pro 上两份**都带 Gradio 的独立 MLX 环境**，此前用 ONNX 抠图的装了 **87 个 Python 包**，新装的 72 个，净少 15 个：`rembg`、`onnxruntime` 及一批间接依赖退出，新增的是 Vision 等三个 [PyObjC](https://pyobjc.readthedocs.io/en/latest/) 桥接包，也省去了单独下载 [U²-Net](https://github.com/xuebinqin/U-2-Net) 抠图权重的步骤。[^old-deps][^deps]

再往下是 OpenCV。macOS 14 及以上，独立模式调用 Apple [Vision 的前景实例掩膜接口](https://developer.apple.com/documentation/vision/vngenerateforegroundinstancemaskrequest)提取不透明照片的前景，遇到已有有效 alpha 的 PNG 就保留透明度。

过去经 [OpenCV](https://github.com/opencv/opencv) 处理的操作逐个核对：用 [Accelerate](https://developer.apple.com/accelerate/) 做掩膜膨胀，在 72 次真实烘焙调用中与原实现一致，原生 C++ 内核负责形状输入缩放、深度边缘和 UV 补洞，[Pillow](https://pillow.readthedocs.io/en/stable/) 负责最终的 JPEG 编码。[^imageops]

苹果框架里有现成的 [Canny 边缘检测器](https://developer.apple.com/documentation/coreimage/cicannyedgedetector)，我也试过。把它用在深度图上，即使调整阈值，实际模型上仍有一部分纹理像素改变了「这个视角能否给它上色」的判断；UV 补洞如果简单取最近的已知颜色，也会改写材质。最后保留了原算法的行为，移植必要的 C++ 路径：三种模型的六张基础色和材质图，共 **75,497,472 个通道值**，补洞结果全部和归档对上。[^imageops]

这样独立 CLI 和 UI 才去掉了 OpenCV 安装依赖。旧版 arm64 wheel 下载大小为 **35.6 MiB**，解包后文件合计 **97.6 MiB**；替代它所需算子的本地图像动态库，在测试机编译出来是 **69,616 字节**，模型权重另计。仓库也提供了轻量检出方式，初次试跑只取默认输入和一张界面示例图，其余示例与训练样本按需获取。[^imageops][^launch]

准备好模型和对应的环境后，在仓库根目录就能这样跑。每张输入指定自己的输出目录，生成结果可以直接留给后续脚本比较：

```bash
# 默认混合后端：只生成白模
uv run --locked cli --image assets/demo.png \
  --output-dir outputs/demo-shape --no-texture

# 独立 MLX：从同一张图生成带材质的模型
UV_PROJECT_ENVIRONMENT=.venv-mlx-runtime \
  uv run --no-sync cli --backend mlx-standalone \
  --image assets/demo.png --output-dir outputs/demo-mlx
```

## 小结

性能上，下一轮最值得先补默认混合模式的数据。用相同的三张原图、步数和初始噪声，把它与纯 Torch/MPS、独立 MLX 放到同机比较；分别记录新进程首轮和同进程后续请求的 Shape、Paint、整机耗时及峰值 RSS。然后固定咖啡的贴图输入，再拆那 69.51 秒的去噪计时，才能决定下一处值得移植或优化的计算。

质量上，咖啡杯留下了一个比「再换一种分割模型」更小的问题：可以用两种前景各生成一份固定白模，再给每份白模分别喂 rembg 和 Vision 的贴图参考，组成四种组合。固定随机种子、视角和光照，重跑同引擎作对照，观察浅斑是随着白模变化，还是随着贴图参考变化。等说得清杯壁上那块颜色从哪一步出现，再决定混合模式要不要换默认引擎。

[^tencent-release]: [腾讯首发 README 中的 2.1 发布记录](https://github.com/Tencent-Hunyuan/Hunyuan3D-2.1/blob/c88bee648e11067d3be6676beb0ea2f3b9afbb8f/README.md#L25-L27)；[从输入图片生成网格、再生成材质的官方示例](https://github.com/Tencent-Hunyuan/Hunyuan3D-2.1/blob/c88bee648e11067d3be6676beb0ea2f3b9afbb8f/README.md#L104-L120)
[^tencent-install]: [腾讯首发安装说明，同一页的平台声明、A100 测试环境和 CUDA 安装命令](https://github.com/Tencent-Hunyuan/Hunyuan3D-2.1/blob/c88bee648e11067d3be6676beb0ea2f3b9afbb8f/README.md#L84-L100)
[^tencent-raster]: [首发版光栅器的构建脚本，直接编译 CUDA 内核](https://github.com/Tencent-Hunyuan/Hunyuan3D-2.1/blob/c88bee648e11067d3be6676beb0ea2f3b9afbb8f/hy3dpaint/custom_rasterizer/setup.py#L15-L28)
[^mac-port]: [noahcorona 加入 Apple Silicon 的 MPS 与 Metal 支持的提交](https://github.com/noahcorona/Hunyuan3D-2.1-macOS/commit/8c866a2c8a6ccc7aee15a8317a96a01e00cc1090)
[^upstream]: [接手时社区 macOS 版的 README，含形状与贴图的混合 MLX 路径](https://github.com/noahcorona/Hunyuan3D-2.1-macOS/blob/e644522/README.md)
[^old-demo]: [接手时的命令行示例及写死的输入、输出路径](https://github.com/noahcorona/Hunyuan3D-2.1-macOS/blob/e644522/demo.py)
[^old-deps]: [接手时上游共用的安装清单](https://github.com/noahcorona/Hunyuan3D-2.1-macOS/blob/e644522/requirements.txt)
[^env]: [项目的 uv 依赖组、互斥环境与命令入口定义](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/blob/e897ff3/pyproject.toml)
[^launch]: [仓库的轻量检出、混合与独立后端安装和启动示例](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/blob/e897ff3/README.md)
[^deps]: [同机独立 MLX + UI 从 ONNX 转为 Vision 的安装对照](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/blob/e897ff3/docs/mlx-productization-plan.md#macos-vision-and-windows-dependencies)
[^pr1]: [上游 PR #1：DiT 的推理模式与 MPS 专家输出累加](https://github.com/noahcorona/Hunyuan3D-2.1-macOS/pull/1)
[^pr2]: [上游 PR #2：MLX MoE 固定容量路由与两轮运行记录](https://github.com/noahcorona/Hunyuan3D-2.1-macOS/pull/2)
[^shape-bench]: [10 月 26 日形状生成的硬件、配置与计时范围](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/blob/e897ff3/docs/handoffs/2026-shape-demos/HANDOFF-mlx-evaluation.md)
[^fork]: [本 fork 的主分支历史，截至本次复盘](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/commits/e897ff3/)
[^weights]: [MLX 权重离线转换、加载和校验](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/blob/e897ff3/docs/handoffs/HANDOFF-r1-mlx-weight-bundle-20261028.md)
[^loop]: [中间张量驻留在 MLX 的 15 步去噪实验](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/blob/e897ff3/docs/handoffs/HANDOFF-r3-resident-loop-20261028.md)
[^sr]: [Real-ESRGAN 四倍超分在同一张贴图上的像素对照和稳态计时](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/blob/e897ff3/docs/handoffs/HANDOFF-r2-realesrgan-20261028.md)
[^shape]: [独立 Shape 实现与验证](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/commit/1f26867)
[^paint]: [独立 Paint 实现与验证](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/commit/0fc1c4b)
[^runtime]: [从原始权重到独立 CLI、Gradio 和 GLB](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/blob/e897ff3/docs/mlx-torch-free-runtime.md)
[^pairs]: [三图配对实测、网格闭合修复及固定视角复验](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/blob/e897ff3/docs/mlx-productization-plan.md#step-2-evidence)
[^imageops]: [独立 MLX 环境的原生图像算子与 OpenCV 对照](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/blob/e897ff3/docs/macos-native-image-operations.md)
[^cache]: [按请求隔离混合模式 Shape 缓存的修复](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/commit/e897ff3)
[^vision]: [Vision 与 rembg 三图实机对照，含原图、四视图、GLB 与证据包](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/wiki/Vision-rembg-macOS-2026-12-10)
[^shape-pos]: [Shape 权重配置中的输入尺寸和 patch 尺寸](https://huggingface.co/tencent/Hunyuan3D-2.1/blob/0b94677654c57bb9a6b6845cd7b704ccf551d327/hunyuan3d-dit-v2-1/config.yaml#L46-L68)、[Transformers 4.46.0 在正方形输入且 patch 数匹配时直接返回原位置编码](https://github.com/huggingface/transformers/blob/v4.46.0/src/transformers/models/dinov2/modeling_dinov2.py#L88-L93)
[^sign-upgrade]: [DINO 位置编码、固定条件下的颜色定位、上采样权重修复与 Blender 四视图复验](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/blob/e897ff3/docs/handoffs/HANDOFF-torch-mps-upgrade.md#L125-L169)
[^sign-layout]: [下载真实 DINOv2-giant 权重的位置编码对照脚本](dino-position-probe.py)。脚本逐项比较重排后的 fp16 网格、转成 fp32 的插值输入和缩放后的输出，另跑一组在转换前使内存连续的对照。
[^sign-noise]: [同 seed 跨版本采样与初始噪声重放记录](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/blob/e897ff3/docs/torch-upgrade-validation-20261027.md#L130-L142)
[^paint-stack]: [固定白模、初始噪声与缓存策略的三轮贴图测试](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/blob/e897ff3/docs/handoffs/HANDOFF-p5-performance-memory-20261028.md#L5-L16)
[^metal-ties]: [机器人法线重放、同深度选面与独立进程成品对照](https://github.com/AmatsuZero/Hunyuan3D-2.1-macOS/blob/e897ff3/docs/mlx-productization-plan.md#standalone-metal-depth-ties)
