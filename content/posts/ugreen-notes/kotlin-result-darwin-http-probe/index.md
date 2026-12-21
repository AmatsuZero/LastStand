---
title: "Swift 消费 KMP Raw HTTP：验证 Result 装箱与 Darwin 超时"
description: "Swift 接入共享网络库时，响应装箱、超时与重定向策略会影响迁移行为。通过固定制品和回环对照验证响应字节、媒体类型与跳转路径，用反例检验测试能否发现入口选错。"
date: 2026-12-11T20:04:50+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["KotlinMultiplatform", "XCFramework", "迁移", "踩坑", "原创"]
---

Swift 调用共享网络库时，编译通过后还要核对服务端收到的请求与客户端交付的结果。回环服务器能固定输入，也能记录重定向时实际访问的目标。

## 现象

一次 iOS HTTP 迁移中，Swift 能编译调用共享网络库；回环服务器也返回了 200，但完成回调的值无法转为公开的响应类型。另一个每 5 秒发送少量数据的请求在 30 秒被中止。

## 已验证成因

两个被测静态 XCFramework 把挂起函数的 Kotlin `Result<T>` 导出成 Objective-C 通用对象。成功响应和模拟断连后的失败都是同一运行时类型，Swift 回调的 NSError 在两条路径均为空。诊断文本能显示 Success 或 Failure；它没有承诺稳定的字段或格式。

被测客户端安装了 30 秒总请求超时，Raw 请求公开参数没有逐请求超时字段。对照 URLSession 把等待新数据的超时设为 20 秒。连续有新数据时，两种策略会产生不同的可见结果。

## 有效恢复

固定发布制品，校验包摘要，并从它的设备与模拟器 slice 编译同一份 Swift 调用。启动仅监听回环的服务，同时向原传输和候选传输提供正常 JSON、直接断连、响应空闲和分块传输四类输入。分别记录 Swift 类型转换结果、回调错误与耗时。

在共享库的 iOS 入口导出一个结果对象，由私有构造保证 `response` 与 `error` 恰有一个带值。收到完整的 HTTP 响应时返回状态码和正文，包括空正文的 401。传输失败时保留 Darwin 的原始 `NSError`。引擎将 Foundation 超时转为 Ktor 超时异常时，在 iOS 入口恢复 `NSURLErrorDomain` 的超时错误码。

Ktor 3.5.1 的 Darwin 引擎将请求的 `socketTimeoutMillis` 转为秒并赋给 `NSMutableURLRequest.timeoutInterval`。在同一个 `HttpClient` 上，只对需要空闲超时的请求设置 `socketTimeoutMillis = 20_000` 和 `requestTimeoutMillis = HttpTimeoutConfig.INFINITE_TIMEOUT_MS`。仅设置前者会继承客户端的 30 秒总时限，持续收包也可能中途结束。

## 边界与证据

在 iOS 26 模拟器上，两份旧发布制品对正常响应的类型转换均失败。空闲超过 20 秒时 URLSession 约 21 秒超时，共享客户端约 30 秒超时。每 5 秒发送一段、约 35 秒结束时，URLSession 完整成功，共享客户端约 30 秒超时。

在同一模拟器上用 Swift 链接本地构建的聚合 framework，新入口返回了完整的 200 正文和空正文的 401。服务端直接断连得到 `NSURLErrorDomain/-1005`。响应头后停止发送，约 21 秒得到 `NSURLErrorDomain/-1001`。每 5 秒写入一段时，新入口约 35 秒读完全部字节，同一客户端的旧入口约 30 秒就已回调。正式发布的修复制品和真机业务入口仍需各自验收。

## JSON 请求的 Content-Type 与正文编码

在 iOS 回环测试中，旧传输发出 `application/json; charset=utf-8`。Swift 传同样的请求头给 KMP Raw HTTP 后，服务端收到 `application/json`。按完整请求头字符串校验的测试服务器因此主动返回 415。

被测 Shared 版本通过 `setJsonTextBody` 设置 Ktor `TextContent`，并将媒体类型设为 `ContentType.Application.Json`。回环以严格 UTF-8 解码原始字节，确认中文、空字符串、数字和空 JSON 对象 `{}` 均可正确读取。RFC 8259 第 8.1 节说明 JSON 文本的 UTF-8 编码，第 11 节的 `application/json` 注册没有定义 `charset` 参数。

将回环断言改为校验实际媒体类型和 UTF-8 JSON 内容后，五个 POST 均返回 200，每条请求只收到一次。回环覆盖固定版本的客户端传输。若目标服务或网关约定了更严格的请求头格式，需在该环境单独验收。

## Data 返回值的字节与媒体类型边界

宿主的通用 GET/POST 门面允许调用者请求 `Data`，成功时交付完整 JSON envelope。迁移这类调用时，文本响应接口会增加字符集解码与重新编码的步骤，原始字节保真需要选择共享库的字节响应接口。

本次回归向传输注入带 UTF-16 LE BOM 的合法 JSON，以及包含空白、中文和大整数的 UTF-8 envelope，断言最终返回的 `Data` 与输入逐字节相同。同时验证业务码检查、一次 token 刷新、底层错误、主队列回调和退出登录后的迟到响应处理。

请求正文还受共享库的 `setJsonTextBody` 约束。存在 JSON 正文且显式指定自定义 `Content-Type` 的请求，需要继续使用宿主编码路径，避免媒体类型被覆盖。无正文的 GET/POST 可以携带自定义媒体类型进入字节响应路径。注入测试分别覆盖这两个分支，并验证 OTA 请求参数与旧编码器生成的 JSON 内容一致。

这些结果来自宿主的注入传输测试与共享库源码核对。本轮尚待真机 OTA 入口和目标服务环境验收，已有回环证据的适用范围仍按前文记录。

## 共用 Raw 请求构造的修复

后续把兼容处理移到共享库的共用 Raw 请求构造。原始 String 正文显式转换成 UTF-8 字节，用默认 `contentType = null` 的 Ktor `ByteArrayContent` 发送，沿用请求头中的媒体类型。正文存在且调用者省略 Content-Type 时，继续补 `application/json`。正文为空字符串时仍按存在正文处理。

正文载体改变后，SID 拦截器原先仅识别 String、CharSequence 和 TextContent，无法从 ByteArrayContent 读取明文。为 SID 明文提取补充字节载体分支后，再使用原来的 JSON 替换方法发出加密 envelope。typed JSON 请求和加密替换继续明确设置 JSON 媒体类型。

新增 Swift/Darwin 回环共检查 20 组请求，分别使用文本响应和字节响应入口，覆盖 Content-Type 的大小写与参数、自定义类型、POST/PUT/PATCH/DELETE、无正文 GET/POST 和空字符串。旧实现有 14 组头值断言失败，修复后均通过，服务端逐字节核对 UTF-8 正文。SID 新用例也经历失败到通过，受影响模块的 30 项 iOS 测试全部通过。加上原有取消、HTTP 错误和超时对照，回环共取得 38 条观察。

该验证使用本地构建的 CoreNetKit，两种 arm64 SDK 均完成 Swift 类型检查。公开请求参数仍为 String 正文，显式 charset 头随请求保留，正文沿用既有 UTF-8 编码契约。正式聚合制品发布和宿主消费验收继续单独记录，宿主兼容分流待消费新制品后移除。

## 聚合制品的依赖与回环复验

同一份 Swift 探针改为链接已发布的聚合 XCFramework 时，首次编译出现外部原生 SDK 的 undefined symbols。聚合制品把该 SDK 作为独立 Pod 依赖交付，宿主通过 CocoaPods 链接它。独立探针也需要补齐相应 framework 的搜索目录和链接项。

为探针追加实际 SDK 的 `-F <framework-dir>` 与 `-framework <native-sdk>` 后，固定旧聚合制品跑出 14 组媒体类型覆盖失败。安装包含共用构造修复的新聚合制品后，以相同探针、SDK 依赖和回环断言复验，38 条观察全部通过，其中包括 20 组请求媒体类型用例。设备 slice 的 Swift 类型检查也通过。

CocoaPods 的独立 `test_spec` 也是单独的链接 target。即使验证 Podfile 顶层安装了 vendor SDK，test bundle 仍可能因 Shared 静态 framework 引用该 SDK 符号而报 `undefined symbols`。把 SDK 声明为 `test_spec.dependency` 后，CocoaPods 才将其加到测试 target 的依赖与链接项；移除 Podfile 顶层直接依赖后，8 个组件生命周期测试仍全部通过。测试专用链接依赖应留在 `test_spec`，不扩展到产品依赖。

发布记录、包摘要与宿主安装版本需要同时核对。回环验证覆盖发布制品的传输行为，页面登录、设备列表和 OTA 的真机业务结果继续单独验收。

## 预签名 PUT 的二进制正文和调试日志

预签名 PUT 需要传递任意二进制正文，并完整保留调用方提供的签名头、URL 查询串和响应 ETag。既有 String 请求正文继续使用 UTF-8 编码。新增 iOS 入口以 `NSData` 接收已有内存数据，经 `ByteArrayContent` 发送，并复用已有的类型化字节响应、取消句柄和空闲超时处理。

集成正式发布的 Shared XCFramework 时，Kotlin/Native 导出的 `NSData` 参数在 Swift 调用处映射为 `Data`，可空的 Kotlin 错误回调映射为 `Error?`。实现应以消费端实际导入的 Swift 声明为准，而不是只按 Kotlin 声明推断 Swift 签名。修正类型后，iOS 设备与模拟器 arm64 构建均通过。

锁定的 Ktor 3.5.1 源码中，`ByteArrayContent` 的 `contentType` 默认值为 `null`。回环服务器逐项记录请求方法、完整请求目标、Content-Type 的全部值和原始正文，验证省略类型时头集合为空，显式指定的类型及参数保持原值。普通业务默认头和业务拦截器同时注入哨兵值，服务端确认上传路径仅携带显式传入的应用头。

调试验证发现，业务拦截器的 bypass 标记仅作用于自定义拦截器链。启用 Ktor 内置 `Logging` 后，新增 PUT 路径仍会输出签名 URL、签名头和二进制正文。现有流式上传通过文件传输属性过滤调试日志，将同一属性应用于缓冲二进制路径后，日志过滤也覆盖该入口。传输失败的诊断继续只记录错误域与错误码。

回归在正文中加入独立的 ASCII 标记，同时检查标准输出和错误输出中的查询串、签名头和正文标记。移除过滤属性的反向验证会命中三项泄漏断言，恢复属性后再运行相同探针。完整探针取得 49 条观察，新增的 11 条 PUT 观察覆盖空正文、二进制、显式类型、200/204/401/503、断连、空闲超时、立即取消、在途取消和无效超时。服务端还核对了带转义字符的签名查询串与底层连接取消。

该入口接收已有内存数据，会额外复制一份 Kotlin 字节数组，容量受 `Int` 上限约束。文件流和上传进度继续沿用各自的传输能力。本轮证据来自本地构建的 arm64 framework、两种 SDK 的 Swift 类型检查、30 项共享库 iOS 测试及模拟器回环，正式制品和宿主上传业务仍需继续验收。

## 用 GET 区分两种重定向策略

最初用 POST 验证禁止跟随跳转的入口，只断言客户端收到原始 302。在被测 Ktor 配置下，默认策略也会保留该 POST 的 302。即使接到了默认入口，测试仍然可能通过。

改用同一客户端发起两条 GET，各自使用独立的跳转目标。禁止跟随的入口必须返回原始 302、`Location` 和原始正文，默认入口必须返回目标页的 200 和目标正文。两次完成回调都应只发生一次。服务端按路径和次数比对访问记录，允许两条并发请求的先后顺序发生变化。

在 iOS 26 模拟器上链接本地构建的共享网络 framework，完整回环取得 51 条观察。服务端只收到两个起始请求和默认入口的目标请求。在临时副本中把禁止跟随的入口换回默认入口，服务端多收到一次 `/redirect-target`，测试按预期失败。这组证据覆盖本地 framework 的 GET 跳转策略，正式聚合制品和宿主入口还需分别验证。

## 小结

跨语言 HTTP 迁移需要分别核对导出结果、超时语义、响应字节与正文媒体类型。固定制品的回环对照负责验证实际传输，宿主注入测试负责验证门面路由和完成回调契约，真机业务入口继续单独验收。
