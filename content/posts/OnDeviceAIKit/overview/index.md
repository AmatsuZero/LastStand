---
title: "端侧 AI SDK 设计：分层架构、后端选择与资源租约"
description: "一个 AI 功能能在演示程序里运行，离多个 App 稳定调用还有多远？我把视频、语音、人脸和多模态实验收束为跨端 SDK，记录架构、能力边界与真机验证方法，说明现阶段哪些结果可以复用。"
date: 2026-12-22T07:00:00+08:00
draft: false
categories: ["端侧 AI"]
tags: ["端侧 AI", "KotlinMultiplatform", "SDK", "原创"]
---

拿起手机识别一张脸、转写一段录音，或者处理一段视频，看似只是调用一次模型。真正放进不同 App 后，还要面对系统版本、模型文件、权限、内存和后端选择。这个项目目前解决到了哪一步，得从这些边界讲起。

## 为什么做这个项目

端侧 AI 指模型或系统智能能力在手机、电脑等用户设备上执行。输入可以留在本机，也可以减少对网络的依赖，但计算、存储和耗电由设备承担。它并不自动等于完全离线。例如系统语音识别是否联网，要看平台和选择的识别后端。

我希望把能力封装成可复用的 SDK，让业务应用调用统一接口，按需装入视频、语音、人脸等模块。目前项目以 Android API 26+ 和 iOS 15+ 为目标平台。Kotlin Multiplatform（KMP）让两端业务共享 Kotlin 接口和一部分逻辑，真正处理像素或声音的代码仍可能各走 Android 与 Apple 原生实现。Compose Multiplatform（CMP）演示程序让两端用近似的页面验证功能。

## 一次调用经过哪些层

应用发起请求，KMP 接口选择后端，再交给 Android 原生模块或 iOS 静态 CBridge，最终由系统框架、着色器或本地模型执行。CBridge 是供 Kotlin/Native 调用 Apple 原生代码的一层 C 接口，iOS 消费方无需自己复制 Swift 胶水。重型运行时放在独立按需启用的插件模块里，仓库也已收敛为单一 `kmp/` 对外门面（彻底移除了早期过渡的 `kmp-binding` 回调桥接层），底层原生实现统一收拢到 `native/` 下。[架构和模块表见项目文档](https://github.com/AmatsuZero/ondevice-ai-kit/blob/main/docs/sdk/architecture.md)，整理后的版本在 wiki 的 [SDK 架构设计](https://github.com/AmatsuZero/ondevice-ai-kit/wiki/SDK架构设计)。

```mermaid
flowchart TD
  subgraph BIZ["业务侧"]
    APP["业务 App<br/>拍照 / 相册 / 播放"]
    DEMO["CMP 演示程序<br/>两端近似页面"]
  end

  subgraph API["共享接口层（KMP）"]
    KMP["统一门面<br/>face · speech<br/>multimodal<br/>video · sr<br/>identity"]
    SEL(["后端选择<br/>指定或优先顺序"])
  end

  subgraph PLAT["平台实现层"]
    AND["Android 原生模块<br/>ML Kit · MediaCodec<br/>GLES · Vulkan"]
    IOS["iOS 静态 CBridge<br/>Vision · AVPlayer<br/>Metal"]
  end

  subgraph EXEC["执行层"]
    SYS["系统框架<br/>Vision · Speech<br/>MediaCodec"]
    GPU["GPU 着色器<br/>CuNNy · Spatial 增强"]
    MODEL["本地模型运行时<br/>MLX · LiteRT<br/>Sherpa"]
  end

  APP --> KMP
  DEMO --> KMP
  KMP --> SEL
  SEL -->|Android| AND
  SEL -->|iOS| IOS
  AND --> SYS
  AND --> GPU
  AND --> MODEL
  IOS --> SYS
  IOS --> GPU
  IOS --> MODEL
```

这张图里有三处容易混淆的“层”。业务侧只看到 KMP 接口；后端选择发生在接口层内部，调用方给出的是偏好而不是平台细节；真正干活的系统框架、着色器和模型运行时都在最底层，可以按模块单独裁剪。

后端是实际执行任务的引擎。它可能是系统框架、GPU 着色器，也可能是模型推理引擎。调用方可指定具体后端或优先顺序。默认的严格策略会在指定后端不可用时明确返回错误，避免界面显示增强已开，实际却播放原画。

在 2026 年 12 月的协议收口中，`kmp-core` 抽出了统一的根协议：`CapabilityBackendProvider`、`CapabilityClient` 与 `CapabilityExecutionMetadata`，并用基于组合的 `CapabilityExecutor<P>` 收敛了各能力客户端重复的锁、关闭排空和解析逻辑（避免在 Kotlin/Native 导出层引入泛型父类继承，也兼容包含 TTS/ASR 双子能力的 `SpeechClient`）。同时统一了查询语义：`listBackends()` 返回全部已注册后端及不可用原因，供诊断和 UI 提示；`availableBackends()` 只返回当前 `AVAILABLE` 的后端；对不可用后端发起调用时在严格模式下直接抛出 `OnDeviceAIError.BackendUnavailable`。视频文件超分的 `process()` 与 `processAsFlow()` 也补齐了取消、关闭或提前截断时对未移交输出租约的自动回收。

```mermaid
sequenceDiagram
  autonumber
  participant App as 业务 App
  participant API as KMP 统一接口
  participant BE as 后端（系统框架 / 着色器 / 模型）

  App->>API: 提交请求（后端偏好 + 输入引用）
  API->>API: 选择后端，取得输入与模型租约
  API->>BE: 执行任务
  BE-->>API: 流式更新 / 最终结果

  alt 调用方取消
    App->>API: cancel()
    API->>BE: 通知停止
    BE-->>API: 任务结束
    API->>API: 释放租约，不交付最终结果
  else 正常完成
    API-->>App: 输出文件 / 文字结果
    API->>API: 关闭客户端前等待在途任务
    App->>API: 释放输出文件
  end

  Note over API,BE: 严格策略下，后端不可用时直接报错，不回退成“看起来成功”
```

输出文件由调用方释放，关闭客户端时也要等正在执行的任务结束。这两条资源规则和模型本身一样影响可靠性。图中“租约”是指任务期间对输入和模型资源的持有权：租约未释放前，输入文件不能被删除。

## 2026-12-24 更新：CMP 统一接入 SDK

2026-12-24，统一 CMP Demo 的图像理解、视频理解和身份与活体页面已改为始终持有 SDK 的 `MultimodalClient` / `IdentityClient`，并在页面中显示真实后端、可用性与校准状态。默认 Android 与 iOS 构建注入空 provider，`isAvailable()` 返回 `false`，页面显示 `BACKEND_NOT_LINKED`，不再用冻结预览或伪 `READY` 代替 SDK 结果。

Android 显式开启的 LiteRT-LM 图像后端在 TECNO KM9 真机通过模型页与真实图像生成验证；OpenCV 身份适配器可以注册，但保持 `UNVERIFIED`，缺少模型时显示 `MISSING_ASSETS`，不会输出身份结论。iOS 默认仍为空 provider；iPhone 16 Pro Max 真机与模拟器通过统一页面的探索、模型、记录和不可用身份状态测试。内部快照版本随本轮推进到 `0.5.0-SNAPSHOT`，并通过持续集成发布为 `0.5.0-20261224.125939-1` 到内部 Nexus；生产身份校准、PAD、自然质量和长期资源门槛仍开放。

## 阶段能力地图

下表概括当前本地开发阶段的完成度。有接口只说明可以集成，能否达到业务要求仍需按设备与输入验证。

| 能力 | 已建立的路径 | 现阶段要特别留意 |
| --- | --- | --- |
| 人脸检测 | Android ML Kit 插件，iOS Vision | 检出人脸不等于确认身份，详见[人脸篇](../face/) |
| 语音识别和朗读 | Android / iOS 系统后端 | 是否离线、首段等待和权限依赖后端，详见[语音篇](../speech/) |
| 变声 | 双端音频处理接口 | 处理模式与实时通话链路的验收不同 |
| 图片与文本多模态 | 流式接口及平台实现探索 | 需记录模型加载、生成速度和内存，详见[多模态篇](../multimodal/) |
| 视频理解 | 演示链路和真机实验 | 抽帧可能遗漏短事件，详见[视频理解篇](../video-understanding/) |
| 视频超分 | 文件导出与播放增强路径 | 画质提升不保证实时达标，详见[超分篇](../video-sr/) |
| 身份与活体 | 接口及默认未验证状态 | 尚需完成验证闭环，详见[边界篇](../gaps/) |

超分是用算法把低分辨率图像放大并补充细节。多模态是把图片、文字或视频等不同形式的输入用于同一任务。流式表示生成过程中陆续交付结果，用户不必等整段回答完成。这些词各有实现边界，后面的文章会以具体输入和输出解释。

表里每一行在 wiki 上都有对应专题页，汇总入口是[交付与验收状态](https://github.com/AmatsuZero/ondevice-ai-kit/wiki/交付与验收状态)，那里按“已接受证据 / 仍缺的门槛”分列，比这张能力地图更细。

## 怎样读后面的性能数字

一个耗时五秒的结果，缺少设备、模型、输入和计时起点就很难复用。视频处理还要区分文件导出与边播放边增强。后者必须在下一帧到来之前完成，30 帧每秒的视频每帧间隔约 33.3 毫秒。模拟器通过、真机通过和正式发布，也属于不同阶段。

## 小结

这一阶段把六类能力收束成一套跨端接口，并在少量真机与固定输入上跑通了关键链路。可以复用的是分层方式、后端选择、资源租约和验证方法；某一组跑分只对当时的设备与素材成立，画质、准确率和资源边界要到后面各篇里看。

这个系列优先写原始实验能支持的结论。没有合适的样本和计时数据，就说明验证缺口。项目有本地实验和持续更新，公开代码以 [GitHub 仓库](https://github.com/AmatsuZero/ondevice-ai-kit) 可见版本为准。系列后面还有[未完成能力](../gaps/)和[踩坑复盘](../lessons/)。
