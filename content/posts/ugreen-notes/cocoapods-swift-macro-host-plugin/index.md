---
title: "CocoaPods 接入 Swift 宏时，使用宏的业务 Pod 也需要加载宿主插件"
date: 2026-12-07T14:50:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["CocoaPods", "构建", "踩坑"]
---

## 现象

在 iOS 工程中，宿主 App 能编译一个 Swift 函数体宏。同一工程里的业务 Pod 可以导入声明宏的 Swift 模块，但在方法上使用该宏会出现 `external macro implementation type … could not be found` 和 `plugin for module … not found`。

## 已验证成因

业务 Pod 是独立的 Swift 编译目标。移除它自己的插件加载参数，同时保留宿主 App 和宏声明模块的参数，错误稳定出现在业务 Pod 的宏调用点。仅检查最终 App 的编译设置无法发现此问题。

## 有效恢复

将运行时代码与宏声明按原模块关系集成为 iOS Pod，单独准备能在构建 Mac 上运行的宏插件。让声明和使用宏的目标在编译时收到 `-load-plugin-executable "<path-to-macos-executable>#<MacroModule>"`。验证时从生成的 Pods xcconfig 检查业务 Pod 本身的 `OTHER_SWIFT_FLAGS`，再通过 workspace 编译客户端与测试。

## 边界

验证使用 CocoaPods 1.17.0、静态 framework、Apple Silicon、Xcode 27.2 和 Swift 6.4.2。测试中使用本机编译的插件；发版仍需考虑可执行文件的交付位置、开发机及 CI 架构、执行权限和工具链兼容性。

## 证据

独立消费 Demo 移除了项目的 Swift Package 引用。iOS 26.0 模拟器的四项测试通过，分别覆盖 Bundle 营销版本、区间边界、系统可用性和自定义宏的两种属性顺序，以及跨模块调用业务 Pod 中带宏的方法。仅移除业务 Pod 的插件参数后，在新构建目录重现缺少插件的错误。测试 App 包内未发现宏插件或 SwiftSyntax 文件。
