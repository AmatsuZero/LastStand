---
title: "TextureView 同帧取图：监听器里的时间戳为什么早了一帧"
date: 2026-11-28T19:49:40+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "debug", "Android", "视频播放"]
---

### 现象

在 API 36 模拟器上，以 30 fps 解码 960×540 视频。播放器只提交到源 PTS 2.000000 秒就停住，保持解码器与显示 Surface 存活。原画、无 Google Play 服务时的原画回退、再次原画，三次取到的 1920×1080 PNG 完全相同；但取图日志全都写成 1.966666 秒。如果把“最后提交的帧”或 PNG 相等当成时间对齐，这个矛盾会被掩盖。

### 已验证的原因

测量代码在取图前后读的是应用在 `onSurfaceTextureUpdated` 中缓存的值，并没有读取取图时纹理上的时间戳。在补充了两组独立读数的版本中，同一次取图的监听器缓存仍为 1.966666 秒；在取图所在 UI 线程直接读取 `textureView.surfaceTexture?.timestamp`，取图前、后均为 2.000000 秒。首次额外的 1×1 探测读图**之前**直接读取便已是 2.000000 秒，不能声称是小图刷新了目标帧。末张 PNG 与初版相同。这定位的是测试程序读错观测对象；没有据此认定所有 TextureView 回调总慢一帧。

### 有效做法

只在解码器输出端按展示时间筛选目标帧，不按压缩输入顺序截断可能重排的 H.264。冻结目标后保持 Surface 存活，在同一个 UI 回调内顺序记录直接时间、调用 `getBitmap`、再记直接时间。单独保留源 PTS、解码器送往输出 Surface 的回调、纹理监听器历史、此刻 View 宽高和 PNG 尺寸。用原画 → 候选 → 再次原画对照；源时间不匹配、原画自身不稳定或走了回退，都不能据此宣称增强成功。

### 边界和证据

复验三轮各提交 61 个源帧。三张取图直接时间均匹配 2 秒，原画与回退逐像素相同，RGB 改变数为 0。布局初始宽高为 2400×1080，取图时实际为 1920×1080；队列请求尺寸另记。模拟器只验证取证方法。纹理时间不是物理屏幕呈现时间；某些增强器可能重写时间戳，那需要另证内容对应关系，不能放宽门槛。参见 [TextureView](https://developer.android.com/reference/android/view/TextureView) 与 [SurfaceTexture.getTimestamp](https://developer.android.com/reference/android/graphics/SurfaceTexture#getTimestamp())。
