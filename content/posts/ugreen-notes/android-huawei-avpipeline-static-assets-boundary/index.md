---
title: "Android 厂商超分：AAR 内含模型不等于设备运行"
date: 2026-11-29T15:00:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["Android", "踩坑", "依赖", "构建"]
---

## 现象

研究 Huawei AV Pipeline 视频超分时，公开 fallback AAR 可以离线下载并编译。继续检查嵌套动态模块后，还能看到 `PlayerGraphCV.xml`、`CvFilterCfg.xml`、三个模块 APK 和四个 `fsr_*.om` 模型。容易把这些文件的存在写成“设备支持视频超分”。

## 已验证成因

这些文件只证明发布包的静态内容。`PlayerGraphCV.xml` 描述了解码、CVFilter、送显和音频支路；`CvFilterCfg.xml` 列出了历史 Kirin/Baltimore 支持项；嵌套 APK 的 badging 也能确认包名、版本和 SDK。但它们没有回答运行时的关键问题：

- `DynamicModule.load` 是否能在目标零售 ROM 上成功；
- HMS、签名、注册和海外区域授权是否满足；
- 图配置能否被播放器接受并执行；
- 解码器、Surface、音频和增强帧是否连续输出。

因此，AAR 资产检查最多是 **E3 static-assets**。它不能把编译级合同提升为真机运行证据，也不能把历史配置当成当前设备白名单。

## 有效恢复

把静态检查和运行验收分开保存：记录输入 AAR 的字节数和 SHA-256，归档图与支持配置，保存嵌套模块的 badging，并只记录模型的字节摘要和 SHA-256，不执行模块加载。研究结论明确写成“包内含什么”和“设备实际运行什么”两层。

下一步只有在拿到匹配代际与区域的 EMUI/HarmonyOS 真机后，才继续模块装载、播放器初始化、真实视频、音频连续性和回退验证；没有设备时不重复做隐藏服务枚举或把静态文件当成播放结果。

## 边界

本次证据来自 `6.0.0.302` fallback AAR，验证日期为 2026-11-29。模块包内容、历史支持配置和公开版本可能随发行件变化；当前检查没有证明任何具体零售机、海外 ROM、DRM、功耗、温升或画质收益。

## 证据

隔离 Android 工程对 `MediaPlayer`、`Surface`、`MediaMeta` 图参数和 `DynamicModule` 符号的编译探针通过；随后只读检查两个 fallback AAR，确认三个嵌套动态模块、两个 XML 和四个 SR 模型，并保存了 badging 与摘要。整个过程没有连接华为设备、初始化动态模块或播放视频。
