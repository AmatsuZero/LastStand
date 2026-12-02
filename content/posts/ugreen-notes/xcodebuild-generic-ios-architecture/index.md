---
title: "xcodebuild 真机归档的 destination 与架构参数"
date: 2026-12-02T15:40:13+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "构建", "Xcode", "CI/CD"]
---

## 现象

iOS CI 完成依赖安装后启动真机归档，Xcode 在构建前返回这一错误。

```text
xcodebuild: error: destination implies architecture, architecture must not also be specified.
```

## 已验证成因

调用同时传入 `-destination "generic/platform=iOS"` 和 `-arch arm64`。Xcode 用 destination 解析构建架构，同时指定 `-arch` 时拒绝该调用。

## 有效恢复

保留 generic iOS destination，通过 `ARCHS=arm64` 为该次构建设置架构。

```sh
xcodebuild -workspace App.xcworkspace -scheme App -configuration Beta \
  -sdk iphoneos -destination "generic/platform=iOS" \
  ARCHS=arm64 CODE_SIGNING_ALLOWED=NO -showBuildSettings -json
```

## 边界

`ARCHS` 应与目标 SDK 和仓库支持的架构相符。对真机包体积分析，可在归档后检查 App 的平台和 Link Map 的架构。

## 证据

Xcode 27.2 的 macOS CI 在传入两种命令行参数时复现原错误。使用上面的设置读取配置成功，App target 输出 `PLATFORM_NAME=iphoneos`、`ARCHS=arm64` 和 `CODE_SIGNING_ALLOWED=NO`。
