---
title: "端侧 AI SDK 实践"
description: "从项目架构、手机上的人脸与语音能力，到视频理解、超分性能、未完成的验证和工程教训，记录 OnDevice AI Kit 的阶段性实践。"
date: 2026-12-22T07:00:00+08:00
draft: false
categories: ["端侧 AI"]
tags: ["端侧 AI", "工程实践", "原创"]
---

这组文章记录 [OnDevice AI Kit](https://github.com/AmatsuZero/ondevice-ai-kit) 的阶段性实践。先从项目全貌入手，再看各项能力在手机上的实际表现，最后回到尚未解决的问题和开发中的教训。

项目把架构说明、能力专题和逐轮实验记录整理在同名 [GitHub Wiki](https://github.com/AmatsuZero/ondevice-ai-kit/wiki) 上。本系列引用的数字都能在对应专题页找到更完整的版本，包括当时测了什么、哪些仍然没测。

## 推荐阅读路径

1. [项目总览与架构](./overview/)
2. [人脸检测与身份验证](./face/)
3. [听写、朗读和变声](./speech/)
4. [图片视觉问答](./multimodal/)
5. [视频理解与抽帧](./video-understanding/)
6. [视频超分的画质与时延](./video-sr/)
7. [未完成能力与卡点](./gaps/)
8. [八个工程教训](./lessons/)
9. [KMP SDK 如何把 MLX 做成 iOS 18 可选后端](./ios-mlx-optional-framework/)
