---
title: "Android 视频超分预研：系统 Codec、显示增强和推理 SDK 不能互相替代"
date: 2026-11-30T08:05:25+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["Android", "视频", "超分", "API", "踩坑"]
---

## 现象

Android 设备宣传页或芯片资料常同时出现硬件解码、NPU、视频画质增强、游戏 upscaler 和图片超分。若直接按品牌、SoC 或系统开关启用播放器超分，容易把系统显示后处理、游戏渲染能力或单图模型误判为普通第三方播放器 API。

## 已验证边界

官方 Android `MediaCodec` 参考页描述的是 codec 的 buffer、`Surface` 输入输出和视频缩放模式；没有标准的公开视频超分或增强开关。这个结论只覆盖公开 Framework 合同，不排除 OEM/SoC 私有 codec 参数、显示合成后处理或系统白名单。

Google Media Enhancement 是不同的公开路线：它有能力/模块检查、Surface 输入输出和视频放大选项，普通 APK 可在满足设备与模块条件时建立会话。它仍然需要逐设备验证，不能从 API 存在推导覆盖率或 30 FPS。

Samsung 的公开 Video brightness/Video enhancer 资料描述亮度和色彩改善及部分应用/机型开关，没有给出第三方播放器的 Surface/MediaCodec 超分 SDK 或增强帧回读合同。它应记录为系统显示线索，不能当成可主动调用的 SR provider。

Qualcomm Snapdragon GSR 和 Adreno Neural Fusion 的官方定位是游戏渲染 upscaler；它们依赖游戏渲染输入或运动/深度信息，不提供视频解码播放器合同。QAI AppBuilder 的 Android 示例是图片超分推理，可以作为逐帧模型对照，但不能当成时序视频管线或端到端播放 FPS 证据。需要申请 key/license 的增强 SDK 只能先记为合作伙伴路线，不能在没有合同的情况下纳入普通 APK 能力或覆盖率。

## 有效做法

荣耀 Video Kit 提供了一个具体的厂商解码器参数。官方示例在 HEVC 的 `MediaFormat` 上设置 `honor.video.aisr.enable`，再调用 `MediaCodec.configure`。同一个开关会随输入分辨率选择处理方式。指南把 360p 及以下列为智能超分，把 360p 至 720p 列为自适应锐化。若只用 540p 片源看到轮廓变清晰，实验验证的是锐化。可以用同场景的 288p 和 540p 避开 360p 的交界，各自在同机上比较关、开、再关，按同一帧判断输出变化。[荣耀接入指南](https://developer.honor.com/cn/docs/11023/guides/ai-video-enhance-guide)

该能力的系统条件为 MagicOS 7.2 起，Video Kit 的公开服务地区表只列中国大陆。项目若使用 H.264，还应单独实测 AVC 解码器是否执行该参数。这三项都会影响是否值得为目标地区和片源接入。[能力介绍](https://developer.honor.com/cn/docs/11023/guides/introduction) · [服务地区](https://developer.honor.com/cn/docs/11023/guides/support-regions)

每条候选先拆成四个问题：

1. 是否有公开 API/SDK 合同，而不是产品宣传或系统菜单；
2. 是否允许普通第三方包调用，还是要求签名、白名单、合作伙伴账号或系统权限；
3. 输入输出是否真的连接到视频解码、Surface、PTS 和音频生命周期；
4. 是否有同设备同素材的真实呈现证据。

只有四项都得到证据，才能把路线写进可部署 Provider。否则保留为资料线索或商务询证，并以原画硬解作为默认回退。编译通过、AAR 内含模型、Binder 服务已注册、系统设置可见，都不能单独升级为视频超分运行证据。

## 边界

海外零售机还需要一个本地播放器对照。小米的英国视频工具箱指南把 VLC 列为 Upscale 的支持示例，并说明可用性取决于机型和应用。可让 VLC 和自研播放器使用相同的低清本地文件，在每个播放器内分别比较开、关效果。这样能区分三个问题：应用能否打开工具箱、是否出现 Upscale 选项、该选项是否改变输出。POCO F7 Ultra 和 F8 Ultra 产品页把 Dual-core Visuals 限定在 YouTube、Netflix 的特定场景，选择本地测试机时应查看具体功能的脚注。[工具箱支持说明](https://www.mi.com/uk/support/faq/details/KA-733477/) · [F7 Ultra](https://www.mi.com/global/product/poco-f7-ultra/) · [F8 Ultra](https://www.mi.com/global/product/poco-f8-ultra/)

- Framework 参考页没有某个能力，不等于厂商私有接口不存在；负向结论必须限定为“没有公开标准合同”。
- 单图超分模型的推理耗时不等于视频端到端帧率；还要测颜色转换、拷贝、排队、呈现、PTS 和丢帧。
- 系统显示后处理可能发生在应用输出之后，应用截图未必能观察到；应单独设计外部采集或明确记为不可观测。
- Google、Huawei、商业 SDK 和 OEM 显示增强不能共享一个“Android 支持”开关；每条路线独立记录授权、设备、地区和证据等级。

## 证据

2026-11-30，基于 Android `MediaCodec`、Google Media Enhancement、Media3 `EnhancementSessionDecorator`、Samsung 显示设置、Qualcomm GSR/ANF、QAI AppBuilder 和 Enhanced SDK 的官方资料完成范围核验。研究包内的完整来源、证据等级和仍待确认项见 `android-vsr-research/docs/android-framework-api-boundary-20261130.md`。该核验没有修改业务播放器，也没有把未运行的 OEM/SoC 路线写成真机通过。

