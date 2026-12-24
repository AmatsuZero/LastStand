---
title: "端侧视频超分：画质指标与实时上屏时延"
description: "把低分辨率视频放大后，静态画面确实能更清楚，但播放时每帧都有截止时间。我用 Android 真机和 iOS 接入记录拆开画质、GPU 耗时、上屏结果与文件导出，说明实时超分目前的能力边界。"
date: 2026-12-22T07:00:00+08:00
draft: false
categories: ["端侧 AI"]
tags: ["端侧 AI", "视频", "性能", "原创"]
---

同一段视频，暂停后做一帧增强，和边播放边增强，是两种压力完全不同的任务。前者可以等待，后者必须赶在画面显示前把结果交出去。项目里的超分路线正是在这两个场景中逐步展开。

## 先解释超分

超分辨率是把较小的图像放大，并估计原图里没有直接给出的细节。最普通的双线性插值只利用附近像素计算新像素。CuNNy 则是用着色器执行图像增强。清晰度评价需要原始高分辨率参照图，观看体验还要单独检查运动画面与伪影。

文件超分从输入文件读取视频帧，处理后写出新文件。实时超分从播放器拿到帧，在下一次显示期限前输出。30 帧每秒对应约 33.3 毫秒一帧，这个预算还包含解码、渲染和同步，并不能全部给 GPU。

```mermaid
flowchart TB
  SRC["同一段视频"] --> D1["文件路线<br/>可以等"]
  D1 --> D2["逐帧解码"] --> D3["CuNNy 增强"] --> D4["写出新文件"]

  SRC --> E1["实时路线<br/>每帧一个截止时间"]
  E1 --> E2["播放器取帧"] --> E3["GLES / Metal"] --> E4["CuNNy 着色器"]
  E4 --> E5{"33.3 ms 内完成？"}
  E5 -->|是| E6["上屏增强帧"]
  E5 -->|否| E7["回退原画"]
```

两条路线跑的是同一个着色器，验收结论却完全不同：文件路线看画质和文件正确性，实时路线看有没有在截止时间前交出结果。项目里“静态指标好看、实播仍回退”的组合，就是这张图上两条分支各说各话。

## 同一台 Android 真机上的两类结果

记录里使用的真机是 TECNO KM9，芯片 MT6835、GPU Mali-G57 MC2。1080p、30 fps 的强制 CuNNy 实播，在两场测量中，GPU 有效计时的 P95 分别是 **127.32 和 127.11 毫秒**，高于实验设定的 25 毫秒门槛。900 帧视频里，按时上屏的增强帧为 **0**。P95 表示 95% 的样本不超过这个数值。记录同时指出原画路径也超过整链路 33.3 毫秒的显示延迟目标，不能把全部延迟归在增强算法身上。自动模式最终回退原画。[完整播放记录](https://github.com/AmatsuZero/ondevice-ai-kit/blob/main/docs/validation/android-realtime-sr-playback.md)。

静态画质实验提供另一种信息。四个固定帧从 540p 放大到 1080p，CuNNy 平均亮度 PSNR 为 **39.5447 dB**、SSIM 为 **0.991465**，双线性分别为 **36.6491 dB**、**0.982712**。PSNR 衡量与参考图像的像素误差，SSIM 衡量局部结构相似性，两者通常越高越接近参照。这些是暂停或离屏处理的固定帧结果，没有运动盲评，也不能证明连续播放达标。同机 540p 实播虽确认过增强画面上屏，严格的按时增强门槛仍未通过。[540p 实播对照](https://github.com/AmatsuZero/ondevice-ai-kit/blob/main/docs/validation/android-realtime-sr-playback.md)。

“按时增强”“失约率”这类词很容易被读成同一个比例，wiki 的[实验记录与测量口径](https://github.com/AmatsuZero/ondevice-ai-kit/wiki/视频超分辨率-实验记录与测量口径)专门列了计数定义和常见误用，逐轮数字与原始数据入口也保存在那一页。设备覆盖范围见[Android 测试机型清单](https://github.com/AmatsuZero/ondevice-ai-kit/wiki/视频超分辨率-Android测试机型清单)。

## 双端接入走到哪里

Android 以 MediaCodec 解码并通过 GLES 渲染，iOS 播放增强走 AVPlayer、NV12 画面和 Metal。演示页可选择后端和开关增强，底层还提供文件导出能力。iOS 默认演示构建曾漏接文件超分模块，修复后模拟器可进入页面、打开并取消选片器，真机架构签名构建通过。这次接入没有新的真机成功导出，也不能据此给出 iOS 文件处理速度。[iOS 接入记录](https://github.com/AmatsuZero/ondevice-ai-kit/blob/main/docs/validation/unified-ios-file-sr-20261122.md)。

后来增加的 `FrameSRClient` 面向播放器逐帧提交与结果回调，明确区分输入/输出帧租约、超时回退与实际显示回执。随后的迭代在 `kmp-realtime-sr` 中内置了 2× 逐帧后端：Android 提供 `Spatial`（GLES / Vulkan 1.1+ `HardwareBuffer` 零拷贝）与 `CuNNy`（GLES），iOS 提供 `Spatial`（Metal）。[逐帧接口文档](https://github.com/AmatsuZero/ondevice-ai-kit/blob/main/docs/sdk/api-reference.md)。

在 TECNO KM9 的 540p、30 fps BT.709 短片复验中，`CuNNy` 的 3-pass GLES 计算零着色器/EGL 报错，但单帧耗时约 **40–73 毫秒**，超过 30 fps 实时预算，因此整段按契约回退到同帧原画；同一台设备上 `Spatial`（GLES 与新增的 Vulkan 1.1+ 后端）均已确认增强帧实际呈现。这些仍属于单机短测，不能等同于跨设备稳定帧率或主观画质评估。[CMP 真机验收记录](https://github.com/AmatsuZero/ondevice-ai-kit/blob/main/docs/validation/cmp-frame-sr-20261223.md)。

iOS 侧随后也把 `CuNNy`（Metal）和 `VideoToolbox`（2×）逐帧后端下沉进 `kmp-realtime-sr`，默认 Demo 已切换到 SDK 内置后端并移除了重复的 Swift 引擎与计算着色器副本。在 iPhone 16 Pro Max（iOS 27.3.1）上的探针与真机播放验收显示（[验收记录](https://github.com/AmatsuZero/ondevice-ai-kit/blob/main/docs/validation/ios-videotoolbox-realtime-sr-20261223.md)）：

- 按尺寸探测 `odai_realtime_sr_vt_supports_size` 在 `960×540` 返回 `1`，`1280×720 / 1600×900 / 1920×1080` 与 `< 2` 尺寸均返回 `0`（宽或高 `< 2` 直接拒绝，对齐会话创建下限）。
- 尽管代码层偏好 `420f`，该设备 `source attributes` 实际声明 `420v` 和底部 4 个扩展像素；CBridge 对 `420f` 输入做转换后在 18 ms 预算下 `60/60` 成功（P95 **10.12–10.97 ms**），同属性 `420v` 输入 `60/60` 成功（P95 **7.93–8.05 ms**）；将等待窗口缩短到 1 ms 时 `0/12` 返回空输出，恢复 18 ms 后同一会话 `12/12` 成功。
- 默认 Demo 短片实测中，原画、`Spatial`、`CuNNy` 与 `VideoToolbox` 均拿到了正且递增的 `presentedTime` 上屏回执；一轮带采样复跑记录了增强上屏 / 回退原画次数：`Spatial` **461 / 6**、`CuNNy` **221 / 3**、`VideoToolbox` **181 / 34**（相邻回执中位数均为 33.34 ms）。

`VideoToolbox` 在该轮的回退原因尚未拆到单帧超时或源帧序号；iOS 26.x 真机、会话直接选用 `420f` 的设备以及长时连续播放也仍待后续验证。

## 现在能下什么结论

固定帧画质表明增强算法有改善空间。KM9 真机上的 1080p 强制 CuNNy 播放尚未满足按时上屏要求，自动回退保障了可播放性。跨设备性能、长时间热稳定性和观看者对运动画质的判断仍需单独测量。实际选型时，我会先定目标设备、输入分辨率与帧率，再测连续上屏和功耗，不能仅凭静态指标决定上线。

这一系列的[总览](../overview/)说明 SDK 架构，[能力边界篇](../gaps/)汇总尚未闭合的验收。项目代码在 [GitHub](https://github.com/AmatsuZero/ondevice-ai-kit)。
