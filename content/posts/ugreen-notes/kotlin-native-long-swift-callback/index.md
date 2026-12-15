---
title: "Kotlin/Native 的 Long 回调参数要在 Swift 边界显式转换"
description: "Kotlin/Native 导出的 Long 回调参数在 Swift 中表现为 KotlinLong，直接传给 Int64 闭包会编译失败。按生成接口显式使用 Int64(truncating:) 转换，并针对实际 XCFramework 做宿主编译与模拟器测试，可以及时发现桥接差异。"
date: 2026-12-15T21:49:18+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["KotlinMultiplatform", "Swift", "踩坑", "构建", "原创"]
---

Swift 宿主接入 KMP 新增的文件下载回调时，进度值看起来都是整数，直接传给现有的 `Int64` 闭包却无法编译。问题发生在 Kotlin/Native 导出的 Swift 类型边界。

## 现象

共享接口把下载进度定义为 Kotlin `Long` 和可空 `Long`。在实际导出的 iOS framework 中，Swift 收到的参数类型是 `KotlinLong` 与 `KotlinLong?`，而宿主的进度协议使用 `Int64`。

把 `received` 直接转发给 `Int64` 回调会触发 Swift 类型检查错误。改动业务逻辑或下载实现都不能解决这处类型不匹配。

## 已验证成因

Kotlin/Native 的导出签名会把 Kotlin `Long` 暴露为包装类型 `KotlinLong`。它与 Swift 原生的 `Int64` 在接口上不是同一个类型，即使两者承载相同范围的整数值，Swift 编译器也不会自动替调用方拆箱。

只看 Kotlin 源码或旧版 framework 的接口不足以确认宿主签名。每个新导出回调都应以当前消费的 XCFramework 和 Swift 类型检查结果为准。

## 有效恢复

在宿主适配层把两个桥接值显式转换为 `Int64`，再调用 Swift 进度闭包：

```swift
progress(
    Int64(truncating: received),
    total.map { Int64(truncating: $0) }
)
```

转换集中在 Kotlin/Native 与宿主 Swift 类型的边界，下载器内部仍统一使用 `Int64`。

## 边界

此处理适用于实际 Swift 签名为 `KotlinLong` 的导出参数。不要仅凭 Kotlin 源码对所有整数参数统一套用转换；先检查对应版本 framework 导出的类型，并用真实宿主 target 编译验证。

## 证据

直接转发的实现未通过当前 iOS framework 的 Swift 类型检查；加入显式转换后，宿主定向 XCTest 在现有 iPhone Air 模拟器上通过 11 项、失败 0 项、跳过 0 项。测试消费的 Shared iOS RC 与包含该下载接口的合入版本一致。

## 小结

Kotlin `Long` 与 Swift `Int64` 的数值语义接近，但导出接口仍有桥接类型。把转换放在宿主适配边界，并对实际二进制 framework 进行编译和测试，能在集成阶段发现这类问题。
