---
title: "Android 视频帧都标了准时，为什么播放仍不到 30 FPS"
date: 2026-11-30T16:36:19+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "测量", "Android", "视频"]
---

在同一台 Pixel 上播放 30 fps 编号片，关闭录屏，28 秒稳态内原画窗口关联了 840 次呈现，增强只有 764 次。按进程、图层和 surface token 对照 Perfetto 的 expected/actual，增强这 764 个窗口帧却**全部准时且无 jank**。显示 token 的间隔里有 76 段达到 55 毫秒或更长。问题在于分母：窗口实际记录了多少帧，与这些帧各自有没有赶上截止时间，是两项不同的测量。

改用直接输出到 SurfaceView 的播放器时，先确认所看的图层是否承载视频。在一个隔离、无 GMS 的 Android 16 模拟器上，原画首帧和自然结束均正常；30 秒的 FrameTimeline 对视频 BLAST 子图层只留下 1 条实际记录。父窗口也只有几条。这不能证明视频只更新了一次。

我们从 SurfaceFlinger 列出的图层里找到唯一匹配播放器 Activity 的视频 BLAST 子层，并按层读取呈现历史。这里有个易漏的细节：该 Android 版本的 `--list` 打印的是 `RequestedLayerState{…}` 调试串；`--latency` 却按精确层名查找。不去掉外壳和父层说明，或者把层名最后的 `#编号` 一并删掉，都只得到一行刷新周期。匹配正确才出现时间记录。AOSP 的 [SurfaceFlinger](https://android.googlesource.com/platform/frameworks/native/+/2827a4a16b0340ecd07c2d5a6c89991799b362bb/services/surfaceflinger/SurfaceFlinger.cpp) 和 [FrameTracker](https://android.googlesource.com/platform/frameworks/native/+/2827a4a16b0340ecd07c2d5a6c89991799b362bb/services/surfaceflinger/FrameTracker.cpp) 分别给出了名称匹配和三列时间的实现。

每隔八秒抽一次，三次各有 127 个不同的有限呈现时间，但彼此无重叠，合计 381 个，不能据此算全程。另一次每秒查询，同一子层的相邻有效结果均有重叠；对第二列剔除 0 和最大有符号 64 位数，去重后得到 883 个时间，首末相距 29.993 秒。层号改变就另起一段，采样不重叠就标缺口。保留源 PTS 与帧内编号：时间记录本身不能证明 883 张不同的源画面出现在物理面板上。

因此，播放器测试要分别报告源帧、窗口期限和目标视频图层。模拟器验证的是采集方法，不能替真机证明超分吞吐或功耗。[Perfetto FrameTimeline 官方说明](https://perfetto.dev/docs/data-sources/frametimeline)也给出了窗口轨道的含义与 SurfaceView 的支持边界。
