---
title: "Kotlin/Native 回调参数在 Swift 中要按导出类型适配"
description: "Kotlin/Native 的 Long 回调参数可能导出为 KotlinLong，响应字段可直接成为 Swift Int64，失败回调也可能导入为 Error?。以实际 Swift 编译签名为准，在 facade 边界分别适配。"
date: 2026-12-19T09:34:39+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["KotlinMultiplatform", "Swift", "踩坑", "构建", "原创"]
---

Swift 宿主接入 KMP 新增的文件下载回调时，进度整数和失败参数都需要对齐现有 Swift facade。即使 Kotlin/Native 生成头文件展示了 Objective-C 类型，Swift 闭包仍可能采用不同的导入类型；问题发生在 Kotlin/Native 到 Swift 的类型边界。

## 现象

共享接口把下载进度定义为 Kotlin `Long` 和可空 `Long`。在实际导出的 iOS framework 中，Swift 收到的参数类型是 `KotlinLong` 与 `KotlinLong?`，而宿主的进度协议使用 `Int64`。同一个下载 API 的响应对象还包含 `bytesReceived` 字段，字段的 Swift 签名与进度闭包并不相同。

把 `received` 直接转发给 `Int64` 回调会触发 Swift 类型检查错误。改动业务逻辑或下载实现都不能解决这处类型不匹配。

## 已验证成因

Kotlin/Native 的回调签名会把 Kotlin `Long` 暴露为包装类型 `KotlinLong`。它与 Swift 原生的 `Int64` 在接口上不是同一个类型，即使两者承载相同范围的整数值，Swift 编译器也不会自动替调用方拆箱。

响应对象的属性则可能导出为原生 Swift `Int64`。在 iOS raw file download 的实际 framework 中，进度参数是 `KotlinLong`，但 `IosRawFileDownloadResponse.bytesReceived` 已经是 `Int64`。对该字段再次调用 `Int64(truncating:)` 会因实参不是 `NSNumber` 而编译失败。因此不能把回调参数的转换规则套用到同名或相邻的响应字段。

只看 Kotlin 源码或旧版 framework 的接口不足以确认宿主签名。每个新导出回调都应以当前消费的 XCFramework 和 Swift 类型检查结果为准。

错误回调也要以 Swift 编译器实际识别的签名为准。在 UHNetwork 0.4.5 的文件下载适配中，Shared 文件下载方法的 completion 被 Swift 类型检查为 `(IosRawFileDownloadResponse?, Error?) -> Void`；facade 内部采用 `NSError?`，直接把该闭包传入会因闭包参数类型不兼容而编译失败。即使 Objective-C 生成头文件显示 `NSError *`，也不要据此推断 Swift 调用点的闭包类型。

另一种容易混淆的情况是源码与发布二进制的 API 不一致。KMP_DEBUG 下本地源码构建可以导出新方法，但组件实际锁定的 Shared XCFramework 可能尚未发布这些方法。此时，源码模式成功只证明候选代码与当前源码兼容，不能证明它与 Podfile 中的发布版本兼容；最终应以发布二进制的真实 Swift surface 和消费端编译为准。

## 有效恢复

在宿主适配层只把进度回调中的两个包装值显式转换为 `Int64`：

```swift
progress(
    Int64(truncating: received),
    total.map { Int64(truncating: $0) }
)
```

响应字段按其导出签名直接传入 Swift 的 `Int64` 属性；转换集中在确实经过 `KotlinLong` 包装的回调边界，下载器内部仍统一使用 `Int64`。

## 边界

显式拆箱只适用于实际 Swift 签名为 `KotlinLong` 的导出参数。响应对象属性、普通数值参数和回调参数可能采用不同映射；不要仅凭 Kotlin 源码对所有整数统一套用转换。先检查对应版本 framework 导出的类型，并用真实宿主 target 编译验证。

当 facade 对外维持 `NSError?` 时，可在传给 Shared 的闭包边界中显式把导入的 `Error?` 转成 `NSError?`，再走统一的 facade completion。不要只凭 Kotlin 声明或生成头文件推断 Swift 闭包兼容性；以实际 Swift 编译诊断验证每个新入口。

组件开始依赖新 Shared 方法时，应在独立临时副本里分别对照当前发布 XCFramework 和 KMP_DEBUG 生成的源码 framework。发布版本缺少方法就说明最低 Shared 版本尚未满足依赖；先保留本地源码联调，待 Shared 发布包含该 API 的版本后，再更新组件兼容声明与宿主 pin。不要因源码构建通过就把旧发布 pin 当成兼容版本。

## 证据

直接转发 Kotlin `Long` 进度值的实现未通过当前 iOS framework 的 Swift 类型检查；加入显式转换后，宿主定向 XCTest 通过。2026-12-16 的宿主集成还验证了 response `bytesReceived` 导出为 Swift `Int64`：错误套用 `Int64(truncating:)` 会触发编译错误，直接传值后 `UgreenHomeTests` 定向 8 项通过、失败 0 项、跳过 0 项。两种类型映射均以消费的 `ios/1.12.0.rc32` XCFramework 生成头文件和完整宿主编译结果为准；真实 CDN 请求未在本次验证中执行。

2026-12-19 使用 `ios/1.12.0.rc38` 的组件消费端编译时，把 `NSError?` completion 直接传入文件下载入口触发闭包参数类型不匹配；在 Shared completion 边界将 `Error?` 显式转换为 `NSError?` 后，iphoneos arm64 与 iphonesimulator arm64 构建通过，模拟器 transport probe 40 项通过。

同日对照 UHNetwork 新增的 `startIosRawBytesWithTimeout`、`startIosRawBytesWithoutRedirectsWithTimeout` 和 `startIosRawFileUpload`：发布版 Shared `1.12.0.rc38` 均未导出这些方法，候选组件因此编译失败；当前 KMP_DEBUG 源码生成的 device 与 simulator framework 已导出方法，候选组件的两个 slice 均编译通过。该结果证明源码联调可继续，但不代表现有发布 pin 兼容，也未覆盖宿主运行或正式 Shared 发布。

## 小结

Kotlin `Long` 与 Swift `Int64` 的数值语义接近，但 Kotlin/Native 对回调包装值和响应属性的导出映射可能不同。先核对二进制 framework 的真实签名，只在 `KotlinLong` 边界拆箱，并用完整宿主编译与定向测试确认。
