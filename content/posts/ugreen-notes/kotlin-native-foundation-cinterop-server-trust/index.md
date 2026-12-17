---
title: "Kotlin/Native Foundation 缺少信任 API 绑定时，用 cinterop 先做最小验证"
description: "Kotlin/Native 的 iOS Foundation KLIB 缺少 TLS trust 绑定。Shared 用 cinterop wrapper 接入；先查目标 KLIB，再以最小探针验证。"
date: 2026-12-17T12:00:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "构建", "KotlinMultiplatform", "XCFramework", "原创"]
---

Shared 的 iOS Darwin 客户端需要对一个精确 host 使用自定义 TLS trust policy。Apple SDK 头文件里有对应 API，但 Kotlin 代码无法直接调用，最终通过小型 Objective-C cinterop wrapper 接入。问题出在 Kotlin/Native 实际生成并供目标编译器使用的 Foundation 绑定，而不是 API 是否存在于 Apple SDK。

## 现象

Ktor Darwin 的 challenge 回调拿到 `NSURLProtectionSpace` 后，需要访问 `serverTrust`，并用该 trust 创建 `NSURLCredential`。当前 Apple SDK 的 Foundation 头文件声明了这些成员，但 Kotlin/Native 2.5.0 面向 iOS Simulator 的 Foundation KLIB `dump-signatures` 清单没有列出 `serverTrust` 与 `credentialForTrust`。

仅确认 Apple 文档或 SDK 头文件存在这些 API，不足以证明当前 Kotlin/Native 目标能直接调用它们。实现需要同时满足 Kotlin/Native 绑定可见性、目标编译和最终 framework 链接。

## 已验证成因

问题在 Kotlin/Native 目标的可见绑定范围：Foundation KLIB 暴露了 `NSURLProtectionSpace.host` 和 `authenticationMethod`，却没有暴露这次策略需要的 trust 属性与 credential 工厂方法。Apple SDK 头文件仍声明了后两者，因此平台 API 的存在与 KLIB 绑定的完整度并不相同。

这也解释了为什么只读 Apple API 文档容易漏掉障碍：文档说明平台 API 合同，不能替代对指定 Kotlin/Native 版本、目标和生成绑定的检查。

## 有效恢复

在 Shared 中增加两个小型 Objective-C wrapper，让 Kotlin/Native 通过 cinterop 访问 `serverTrust` 并创建 trust credential；cinterop 定义链接 Foundation 与 Security。策略仍由 Kotlin 代码执行：默认 allowlist 为空，只有精确 host 上的 server-trust challenge 使用 trust credential，其余 challenge 交回 URLSession 默认处理。

同一策略安装在常规 Darwin client 与独立的 raw-file download client。wrapper 只跨越缺失的绑定，不接管 host 判定、challenge 决策或业务请求生命周期。

## 调查中可以提前做的检查

设计定稿前先查看当前 Kotlin/Native 版本和目标实际生成的 KLIB 签名，确认所需成员是否可见。若缺失，立即做最小 iOS Simulator cinterop smoke compile：通过拟用 wrapper 读取 `serverTrust`、创建 credential，并确认目标 framework 链接成功。

这个探针比先完成生产实现再遇到编译边界更小，也能区分绑定问题与策略逻辑问题。它仍然只证明绑定和链接路径可用，不证明真实 TLS 握手行为。

## 边界

- Shared 测试覆盖了 allowlist 与 challenge 决策；设备和模拟器目标编译、framework 链接及 Swift 导出 API 类型检查均通过。
- 没有执行使用无效证书的真实 TLS 握手，因此不能据此声称运行时握手行为已验证。
- 没有保留可核实的最初编译错误原文，复盘不推断具体错误信息或曾经发生过的失败步骤。
- cinterop wrapper 解决的是 KLIB 缺少绑定的问题，不应被泛化成“Foundation API 都需要 Objective-C wrapper”。

## 证据

- Kotlin/Native 2.5.0 iOS Simulator Foundation KLIB 的 `dump-signatures` 清单：有 `host`、`authenticationMethod`，无 `serverTrust`、`credentialForTrust`。
- 当前 Apple SDK Foundation 头文件包含相应的 trust 属性与 credential 工厂 API 声明。
- Shared iOS Simulator 定向测试 60 项通过；iOS device target Kotlin 编译通过；Simulator framework 链接及 Swift 导出 API 类型检查通过。
- 包含该变更的 Shared RC 发布流水线成功，真机和模拟器 XCFramework 构建与 Podspec 发布作业均通过。
- Copilot 独立只读审查确认了上述证据边界，并建议把最小 cinterop smoke compile 前移到方案定稿之前。

## 小结

Kotlin/Native 的平台互操作能力应以目标编译器实际看到的 KLIB 绑定为准。遇到平台头文件有 API、Kotlin 调用却缺成员的情况，先查目标 KLIB，再用最小 cinterop 编译和链接探针验证方案；最后仍需把运行时行为测试作为独立证据。
