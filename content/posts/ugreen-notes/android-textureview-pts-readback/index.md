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

### 真机反例：25 个处理回调，仍可能全透明回读

用 24 fps 的 540p 实拍片冻结第 24 帧，Pixel 9a 在原画 → 超分 → 原画三场各提交 25 帧。两张原画逐字节相同，在 72 张参考中都匹配目标；取图前后的直接纹理时间都为 1 秒。增强场也收到逐项匹配源 PTS 的 25 个 SDK 回调，但取图前后的直接纹理时间都是 0。把 PNG 解码为 RGBA 后，1920×1080 的每个像素连 alpha 都是 0。这只能说明没有取得可评分的图像；不能写成播放黑屏或按黑色图像计算画质损失。

判断时先查 alpha 和有效区域内容，再匹配预先指定的参考帧。Android 的 [TextureView.getBitmap(width, height)](https://developer.android.com/reference/android/view/TextureView#getBitmap(int,int)) 允许在复制出错时返回空位图，因此“位图非空、宽高正确、回调齐全”仍不足以放行。结束时另有两个非零纹理时间，也不能倒推它们对应先前那次取图。要继续定位，需把 SDK 回调时刻、纹理更新时刻、每次读回前后时刻分开记录，并让主线程在尝试间继续处理刷新。这是复测条件，本次没有确认产出空图的底层原因。

### 边界和证据

复验三轮各提交 61 个源帧。三张取图直接时间均匹配 2 秒，原画与回退逐像素相同，RGB 改变数为 0。布局初始宽高为 2400×1080，取图时实际为 1920×1080；队列请求尺寸另记。模拟器只验证取证方法。纹理时间不是物理屏幕呈现时间；某些增强器可能重写时间戳，那需要另证内容对应关系，不能放宽门槛。参见 [TextureView](https://developer.android.com/reference/android/view/TextureView) 与 [SurfaceTexture.getTimestamp](https://developer.android.com/reference/android/graphics/SurfaceTexture#getTimestamp())。
