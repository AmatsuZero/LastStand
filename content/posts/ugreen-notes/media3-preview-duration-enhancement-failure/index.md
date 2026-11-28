---
title: "Media3 播放增强报错：先区分时间线组装失败和设备不支持"
date: 2026-11-28T20:45:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "Android", "debug"]
---

在 AndroidX Media3 1.12.0-rc01，用普通应用播放本地 MP4，可以给 `CompositionPlayer.Builder.setFrameProcessorFactory` 传入增强装饰器的工厂。它与导出用的 Transformer 是两个入口。做“原画／增强”对照时，两组都可能在首帧前结束，但失败的阶段决定要改哪一层。

**第一层：还没走到增强。** 同一个 30 秒 MP4，两组都在位置 0 报 `durationUs must be set via EditedMediaItem.Builder.setDurationUs() for CompositionPlayer.`。该版本的 EditedMediaItem 在计算 composition 时间线时会检查显式时长。即便 MP4 元数据有时长，也不能假设这一调用会自动填入。先核对源视频轨、音轨和容器时长；本例均为 30.000000 秒，再给这个固定素材设置 `setDurationUs(30_000_000L)`。其他片源须用其自身时长。修正后，同一 Android 16 无 GMS 模拟器的原画组报告首帧、就绪和播放结束。

**第二层：已经走到增强，但设备不支持。** 更正时长后，增强组仍在位置 0 收到 `ERROR_CODE_VIDEO_FRAME_PROCESSING_FAILED`。播放器的外层消息只有“Error processing video frames”，同一次日志的 cause 才明确是 `Device not supported for Google Play services video enhancement`。没有首帧，也没有观察到这条路径自动改播原画。先核对是否能播相同素材的原画，再按错误类别决定重建普通播放管线；调整素材时长不能修复不支持的设备。

**边界。** 这组对照验证了指定发布件上的接入契约、原画基线和一种错误路径。它不证明所有物理设备都不支持增强，不证明运行中切换可无缝续播，也不证明音画同步。构建门槛亦应单列：本例 rc01 的 AAR 要求 compileSdk ≥37，这与测试设备的运行系统版本不同。

**播放中回退如何证明续在原处。** 在这一版里，单参数 `setComposition(composition)` 委托给起点为 0 的重载。要在切换失败后恢复，先保存旧播放器的媒体位置；发生处理错误后释放该播放器，重建原画，并调用 `setComposition(composition, startPositionMs)`。同一 Activity 的实验以三张带帧号的图核对结果：一次在 3,008 ms 尝试切换，错误后由应用自动重建原画，切换前、恢复后、继续播放读到第 92、91、128 帧。这里证实恢复在原位置附近，也保留了倒退一帧的事实。单看播放器报告的 3,008 ms 会漏掉这个区别。

**结束事件和终点位置分开记。** 同一场确实收到 `STATE_ENDED`，但回调后立即读取的位置为 30,049 ms，而音轨、视频轨、容器都是 30,000 ms。可以报告播完，不能报告结束位置精确相等。该观察未定位偏差成因；它也不能测量切换时的声音空隙或物理黑屏时间。

参考：Android Developers 的 [CompositionPlayer](https://developer.android.com/reference/androidx/media3/transformer/CompositionPlayer)、[CompositionPlayer.Builder](https://developer.android.com/reference/androidx/media3/transformer/CompositionPlayer.Builder) 和 [EditedMediaItem.Builder](https://developer.android.com/reference/androidx/media3/transformer/EditedMediaItem.Builder)。
