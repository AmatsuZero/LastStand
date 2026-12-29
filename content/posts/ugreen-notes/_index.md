+++
title = "绿联工作笔记"
date = 2026-11-04T10:00:00+08:00
draft = false
tags = ["绿联", "工作笔记", "排障", "CI/CD", "GitLab", "KotlinMultiplatform", "架构"]
categories = ["绿联工作笔记"]
+++

# 绿联工作笔记

在绿联工作期间的内网工程笔记，分两类：一类是排障记录，围绕内网 GitLab、CI/CD 打包链路、iOS / RN 客户端工程化与网络代理环境；另一类是架构与工程治理复盘，比如 KMP 跨端共享的边界划分、二进制体积与符号归因、依赖与版本一致性。公司内网环境极差、外网访问几乎不可达，很多坑由此衍生，因此按主题收拢，便于回查。

## 文章列表

按时间倒序：

{{% note-index-entry "xcode27-swift-cxx-interop-pitfalls-summary" %}}
{{% note-index-entry "xcode27-libcpp-verbose-abort-ios15-dyld-crash" %}}
{{% note-index-entry "xcode27-nitromodules-ios15-exception-ptr-dyld-crash" %}}
{{% note-index-entry "mr-review-toolcall-agentic-retro" %}}
{{% note-index-entry "kmp-framework-kotlin-runtime-linkmap-attribution" %}}
{{% note-index-entry "ios-kmp-host-network-single-track-retro" %}}
{{% note-index-entry "kmp-ios-rc-publish-retro" %}}
{{% note-index-entry "swift-macro-appversionkit" %}}
- 2026-11-24 · [两台 Mac 怎样共享构建缓存：一次 NAS 迁移的取舍](./gitlab-runner-nas-cache-migration-retrospective/)
- 2026-11-04 · [UgreenHome 共享库 CI：依赖安全扫描与内网构建复盘](./ugreenhome-shared-ci-sca/)
- 2026-11-02 · [iOS MR 包体积分析实践：APPAnalyze、Link Map 与跨项目接入](./ios-mr-app-size-analysis/)
- 2026-11-02 · [UgreenHome RN iOS 组件化与调试能力重建（阶段总结）](./ugreenhome-rn-ios-modularization/)
- 2026-10-26 · [UHPlayerSDK 打 tag 打包失败复盘](./uhplayersdk-tag-build-failure/)
- 2026-10-25 · [hf auth login 粘贴 token 崩溃排查与修复](./hf-auth-login-token-crash/)
- 2026-10-22 · [Jenkins iOS Agent 的 Git LFS Checkout 失败排查](./ugreenhome-ios-jenkins-lfs/)
- 2026-10-22 · [cc-switch 切 Codex 供应商「不生效」的排查](./cc-switch-codex-provider/)
- 2026-10-21 · [UgreenHome CocoaPods Specs / 镜像 tag 故障复盘](./ugreenhome-cocoapods-spec-mirror/)
- 2026-10-21 · [UDC 镜像仓库迁移踩坑记录](./udc-mirror-migration/)
- 2026-10-19 · [GitLab macOS Runner 构建成功后卡死 27 分钟排查](./gitlab-macos-runner-hang/)
- 2026-10-18 · [UG *-bin 重发与 BLFD 踩坑总结](./ug-bin-resend-blfd/)
- 2026-10-16 · [GitLab SAST 在 ARM64 Runner 上的故障复盘](./gitlab-sast-arm64-runner/)
- 2026-10-12 · [把 GitHub 依赖迁移到内网 GitLab 的踩坑总结](./gitlab-migration-pitfalls/)
- 2026-10-07 · [rn-runtime-ios Runtime 发布与接入踩坑复盘](./rn-runtime-ios-publish/)
- 2026-09-22 · [GitLab 上 KMP 二进制的发布链路与踩坑](./gitlab-kmp-build/)
- 2026-09-17 · [Crash 收集治理：从吞异常到 iOS 27 CrashReportExtension](./crash-collection-governance/)
- 2026-09-15 · [RN Runtime：Xcode 26 ↔ 27 二进制不兼容的原因](./rn-runtime-xcode26-27-incompat/)
- 2026-09-10 · [IoT 设备通信基础：配网、MQTT 与 P2P 穿透](./iot-communication-basics/)
- 2026-09-07 · [网络 / 代理 / Gradle 问题修复记录](./network-proxy-gradle-troubleshooting/)
