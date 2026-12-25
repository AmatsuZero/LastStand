---
title: "通知栏图片不展示：一次由空 baseUrl 引发的扩展 SIGABRT 复盘"
description: "通知扩展下载缩略图时进程 SIGABRT，根因是组件空 baseUrl 安装调用触发 KMP 未捕获异常；下沉激活了潜伏契约，分层日志与测试替身让问题长期漏检。"
date: 2026-12-25T08:35:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["iOS", "Swift", "KotlinMultiplatform", "故障", "踩坑", "原创"]
---

测试反馈通知栏消息正文正常、图片不展示，而图片下载代码看起来「没有相关日志」。把扩展日志、主 App 的 MetricKit 诊断和组件契约逐层对齐后，问题落在 App Extension 独立进程里的 KMP 客户端初始化，而不是图片地址或下载代码本身。

## 背景

宿主 App 的通知扩展负责在 APNs 到达后下载消息携带的远程缩略图，把它做成 `UNNotificationAttachment` 再交付通知中心。某次测试中，带 `mutable-content = 1` 与 HTTPS `image_url` 的消息只显示标题和正文，右侧没有图片；测试同学据此怀疑 `NotificationImageHandler.swift` 里「没有打印相关日志」。

用户提供的明文日志包里，扩展日志与下载回调日志给出了完全不同的图景：下载其实发起了，只是从来没有走到任何回调。

- 扩展日志共 322 条「收到通知扩展请求」= 296 条「通知未携带有效的 HTTPS 图片地址」+ 26 条「开始下载缩略图」。
- 下载回调相关的「缩略图响应成功」「缩略图下载失败」「附件创建成功或失败」「通知图片处理完成」以及「即将超时」全部为 0 条。
- 测试给出的那条 payload 精确命中日志中的「开始下载缩略图」，时间与主 App 收到该条推送的时刻在同一秒。

单看扩展日志，像是下载卡住或静默失败；但扩展进程一旦被系统杀掉，就不会再有后续日志，必须去主 App 日志里查系统回传的崩溃诊断。

## 何时引入：一条潜伏契约被下沉激活

这里有两个时间点，必须分开看。

**契约先在组件里埋下。** `UHNetwork` 0.4.9 提供了 `installRawTransportClientIfNeeded()`，面向不需要业务 API 配置的轻量入口（扩展、Siri 等），其实现是空配置安装：

```swift
public static func installRawTransportClientIfNeeded() {
    rawClientInstallationLock.lock()
    defer { rawClientInstallationLock.unlock() }
    guard NetworkHolder.shared.getOrNull() == nil else { return }
    _ = NetworkHolder.shared.install { _ in }
}
```

这个空 block 不设 `baseUrl`，与共享层 `NetworkClient.create` 的契约冲突。但它在 0.4.9 发布后一直没有在真实路径上被执行到：主 App 启动时已由 bootstrap 安装好客户端，`getOrNull() != nil` 直接返回；Siri 扩展则自己显式传了非空 `baseUrl` 先行安装，同样走不到这个分支。

**下沉提交把它带进了通知扩展。** 2026-12-20 的 `feat(ios): converge first-party HTTP on UHNetwork` 把 `NotificationImageHandler.swift` 中原有的原生 `URLSession.shared.downloadTask(with:)` 换成 `UHNetworkTransport.installRawTransportClientIfNeeded()` + `UHNetworkTransport.downloadFile`。App Extension 是独立进程，不执行主 App 的 KMP bootstrap，于是这条从未真正跑过的空配置分支，第一次在每次带图通知时被触发。2026-12-24 线上测试集中反馈图片缺失，两个日期之间正好是这条路径从「潜伏」到「必现」的窗口。

## 原因：空 baseUrl 触发 Kotlin 侧未捕获异常

崩溃形态先从主 App 的 MetricKit `handleDiagnostic(_:)` 诊断里锁定：崩溃进程为 `com.ugreen.home.NotificationService`，`exceptionType = 10`、`signal = 6`，即 **`EXC_CRASH` / `SIGABRT`（进程主动 abort）**，不是初看 `exceptionType = 10` 时容易误判的 `EXC_BAD_ACCESS`。12-24 共 26 条，与当天 26 次「开始下载缩略图」一一对应；其中一条与测试 payload 的发起日志同秒、同进程；12-23 另有 8 条。崩溃栈全是系统库帧，没有业务帧。

逐层对齐源码后的根因链：

```mermaid
flowchart TD
    A[NotificationImageHandler 发起缩略图下载] --> B[UHNetworkTransport.installRawTransportClientIfNeeded]
    B --> C[NetworkHolder.shared.install 空 block]
    C --> D[NetworkConfig.baseUrl 保持空字符串]
    D --> E[NetworkClient.create 的 require 校验失败]
    E --> F[Kotlin IllegalArgumentException 未被 Swift 捕获]
    F --> G[Kotlin/Native abort 与 SIGABRT]
    G --> H[扩展进程死亡 系统交付无附件原文]
```

三个关键点解释了为什么是「必崩」而不是「偶发失败」：

1. **共享层要求非空 `baseUrl` 是合理的。** `NetworkClient.buildHttpClient` 安装了 Ktor `defaultRequest { url(config.baseUrl) }`，主 App 业务 API 用相对路径调用；空字符串会让 `defaultRequest` 解析失败，所以 `create()` 首句用 `require(config.baseUrl.isNotBlank())` fail-fast。该中文断言文案在宿主锁定的 XCFramework 二进制中确有命中，确认线上二进制带此校验。
2. **冲突属于组件契约 bug。** 下沉后的链路是宿主 `UHNetworkTransport.downloadFile` 转发到共享层 `NetworkClient.startIosRawFileDownloadFollowingRedirects`，而共享层 iOS actual 实现（`IosRawFileDownloadPriority.kt`）用原生 `NSURLSession` 直接按绝对 URL 创建 `NSURLSessionDataTask`，不经过 Ktor 的 `defaultRequest`。因此「请求已全部转发到 KMP」与「底层走原生 `NSURLSession`」并不矛盾：KMP 的 iOS raw file download 本身就是基于 `NSURLSession` 实现，只是绕过了 Ktor 的默认请求配置层；但它仍与业务 API 复用同一个 `NetworkClient`，于是被 `create()` 的非空 `baseUrl` 校验挡住。0.4.9 为「轻量安装」提供的空配置与共享层的不变量直接矛盾。
3. **Kotlin/Native 异常跨边界不映射为 Swift `Error`。** 未捕获 `Throwable` 直接 `abort()`，异常文本只写 stderr，不进入 App Group 扩展文件日志。这解释了为什么扩展日志停在「开始下载缩略图」，没有错误行，也没有回调行。

顺带澄清行号：测试提到的 `NotificationImageHandler.swift` 第 48 行是 `guard let self else`，本来就没有日志；发起日志在 37 行，结果日志在回调分支里。「L48 没有日志」并不代表那一行没执行。

## 当时为什么没能发现

把漏检拆成五层，每一层都是独立可以补上的关口。

**第一层：这条分支的调用面被「恰好安全」掩盖。** 0.4.9 的空配置安装方法在发布时没有任何生产调用方真正走到它——主 App 已有 bootstrap 安装，Siri 自己先装好非空客户端。组件自身的编译与常规主链路测试自然不会触发扩展独立进程里的首次安装。

**第二层：下沉按「等价替换」验收，缺扩展真实运行时。** 从 `URLSession.shared.downloadTask` 换到 `UHNetworkTransport.downloadFile`，构建通过、主 App 网络请求正常，容易被判定为行为等价。但两者在「安装客户端」这一步并不等价：旧路径不需要任何全局客户端，新路径要求先有一个合法的 `NetworkClient`。通知带图这一条路径没有被纳入下沉后的真实触发验证。

**第三层：日志形态把崩溃伪装成静默失败。** 未捕获异常只写 stderr，不进业务日志，扩展日志里只有「开始下载缩略图」这一行。如果只盯扩展日志，会往「图片地址失效 / 下载超时 / 回调没回来」方向查；必须交叉读取主 App 日志里的 MetricKit `handleDiagnostic(_:)`，才能看到 `bundleIdentifier`、`exceptionType` 与 `signal`。

**第四层：契约测试替身没有复现共享层不变量。** Siri 的 CI 契约测试用 stub 整体替换 `UHNetwork`，`NetworkHolder` stub 只按调用方传入的值保存配置，没有复现 `NetworkClient.create` 的 `require(config.baseUrl.isNotBlank())`。因此测试替身越「宽容」，越检不出空配置契约冲突。

补充修复时先只是把替身改严格：`NetworkHolder.install` 增加 `baseUrl` 非空断言，`sendJSONAsync` 增加前置安装断言，并在组件仓加了源码探针断言安装函数体包含 `config.baseUrl =`；这些都不执行真实组件代码。随后另补了不依赖网络与真实二进制的纯逻辑契约单测（见「有效恢复」），才真正覆盖这一层不变量。

**第五层：真正缺的是「系统经 APNs 拉起扩展并渲染附件」这一环，不是模拟器条件缺位。** 完整 App 在 Apple Silicon 模拟器上完全可跑：CI 的 `unit_tests` 用 `UgreenHomeTests` scheme 持续跑通；本机 Xcode 27.3 指定**具体 arm64 模拟器设备**作为 destination 后，不传 `ARCHS`、也不在 Podfile 额外排除 x86_64，完整 `UgreenHome` 构建即 `BUILD SUCCEEDED`（134.134 s），并能安装、启动，`UgreenHomeTests` 2179 个用例全绿（12 skipped / 0 failures）。此前用 `-destination 'generic/platform=iOS Simulator'`（通用模拟器目标）构建失败，是因为通用目标保留了 `ARCHS = arm64 x86_64`，而 `ReactNativeCore` 的 `RCTFabric.xcframework` 只有 arm64 的 `ios-arm64-simulator` slice，`select_slice` 匹配失败后又沿用了上一个 framework 的 `ios-arm64_x86_64-simulator`——这仅是构建 destination 的选择问题，既不是 device-only 依赖阻断，也不需要为此在 Podfile 显式排除 x86_64，更不是本次 bug 的漏检原因。真正让「APNs → 系统拉起扩展 → 附件渲染」在本地留空的是另外三件事：模拟器 `simctl push` 不拉起 `UNNotificationServiceExtension`、无头模拟器 QuickLook 无法生成缩略图，以及本机 APNs key 配额已满且已有 key 的一次性私钥不可再下载。

## 有效恢复

**组件层根治。** 把 `installRawTransportClientIfNeeded()` 的空 block 改为传入 RFC 2606 保留域占位值 `https://placeholder.invalid`，并发布 0.4.10 到私有 Specs 源。占位值满足非空校验，且不会被解析为真实主机；raw 下载走绝对 URL 与原生 `NSURLSession`，不经过 `defaultRequest`，占位值不会被用于拼请求。`NetworkHolder.install` 是 `clear()` 后重建的覆盖语义，因此不会永久占用客户端。主工程升级到 0.4.10，撤销了初版在主工程里的本地占位绕过，恢复直接调用组件方法。

**相邻入口加固。** Siri 扩展三处 `sendJSONAsync` 入口都补上前置安装保护，不再依赖运行时必先经过某一条路径兜底；契约测试的替身补齐 `baseUrl` 非空断言与前置安装断言；组件仓增加源码探针，断言安装函数体包含对 `config.baseUrl` 的赋值，防止改回空 block。

**纯逻辑契约单测。** 空 `baseUrl` 是组件与共享层之间的纯逻辑契约问题，不必依赖真实网络、模拟器、Pods 或 XCFramework 来回归。组件仓新增 `Tests/test_raw_transport_contract.py` 与 `Tests/fixtures/raw_transport_contract/`：将 `Sources/` 下 5 个真实源码的 `import UgreenHomeShared` 替换为最小契约 stub（其中 `NetworkHolder.install` 复现 `NetworkClient.create` 的 `require(config.baseUrl.isNotBlank())` 与 `clear()` 后重建语义），编译并直接运行真实 `installRawTransportClientIfNeeded()`。断言默认安装使用保留占位 `baseUrl`、重复调用不覆盖、已有业务客户端保持不变；负例把占位赋值替换为空 block，确认被非空契约断言拦下，证明测试能捕获 0.4.9 回归。该测试已作为 fail-fast 步骤接入组件仓 `verify-ug-component` 流水线。

**顺带修掉既有隐患。** 通知图片下载补上 `NSLock` + 单调递增 `requestID` 保护并发状态机，覆盖回调先于赋值、取消后晚到回调、连续调用与旧请求清理；下载上限从无限制改为 10 MiB，保留 15 s 空闲超时并增加 20 s 总超时防慢速滴流，失败、取消与超时路径统一清理临时文件。

## 边界与证据

验证分布在几个层次，各自能证明的范围不同，不能互相替代。

- **静态与构建**：组件 0.4.10 发布流水线通过；主工程 `make pods` 无 lock 漂移，`UgreenHome`、`NotificationService`、`UgreenHomeSiriIntent` 三个 scheme 真机 SDK 构建均 SUCCEEDED；SwiftLint 0 警告，SwiftFormat 仅剩基线既有问题。
- **纯逻辑契约单测**：`python3 Tests/test_raw_transport_contract.py -v` → 2 tests OK（正例 + 0.4.9 空配置负例），只依赖本机 `swiftc`；`.gitlab-ci.yml` YAML 校验通过。
- **并发状态机**：独立 harness 编译真实 `NotificationImageHandler.swift` 加轻量替身，15/15 通过，覆盖同步完成竞态、取消后晚到回调、连续调用、早退路径与超时幂等。
- **完整 App 模拟器验证（具体 arm64 设备 destination，不传 `ARCHS`、不排除 x86_64）**：`UgreenHome` Debug 构建 `BUILD SUCCEEDED`（134.134 s），主二进制为 arm64，内嵌通知与 Siri 扩展；`simctl install` + `launch` 成功，`pluginkit` 确认 `NotificationService` 已注册，内嵌扩展的 debug dylib 含占位 `baseUrl` 字符串，证实 0.4.10 修复进入真实扩展产物。`UgreenHomeTests` scheme 在模拟器上 `TEST SUCCEEDED`（196.080 s），2179 个用例、12 个跳过、0 失败。用原始故障 payload 执行 `simctl push` 到完整 App，横幅正确显示其标题与正文（该横幅无缩略图，不作为图片展示证据）。
- **真实运行时链路**：为聚焦通知图片链路并更快迭代，在已启动模拟器内用 `simctl spawn` 运行精简 probe，链接共享层模拟 slice、真实 `UHNetwork` 源码与真实 `NotificationImageHandler.swift`。安装调用返回 `install=true`，不再 SIGABRT；把用户提供的原始故障 payload 直接喂给 `loadAttachment(from:)`，同一条 HTTPS 图片下载 16436 字节并创建出真实 `UNNotificationAttachment`；本地 fixture 补测 11 MiB 超限与慢速滴流超时，均按预期失败并清理。
- **未覆盖**：「真实 APNs → 系统拉起 `NotificationService` → 通知栏渲染缩略图」的完整串联尚未跑通，图片展示仍为待验证项。`simctl push` 不拉起通知扩展（SpringBoard 日志显示消息直接 `pipelineState: completed`，扩展文件日志无记录），且无头 iOS 27.3 模拟器的 QuickLook 在合法 JPEG/PNG 附件上报 `QLThumbnailErrorDomain Code=0 "Could not generate a thumbnail"`；本机 APNs key 配额已满、已有 key 的一次性私钥不可再下载，未擅自吊销任何已有 key，需服务端用现有 key 经 sandbox APNs 下发完成最终确认。

> **说明**：模拟器上「横幅无图」与线上「通知栏无图」是两个独立成因。前者是模拟器推送机制与 QuickLook 限制，后者已由 MetricKit 崩溃与根因链证实为扩展 SIGABRT。

## 小结

这次故障不是图片资源、地址或下载库的问题，而是组件给「轻量安装」提供的空配置契约与共享层「`baseUrl` 必填」不变量冲突；下沉提交把这条此前无人真正走过的分支带进了独立进程的通知扩展，Kotlin/Native 未捕获异常又让崩溃在业务日志里隐形。

复盘里有三条可复用的判断：下沉网络入口时，要逐条核对旧路径「无需全局初始化」而新路径「有全局不变量」的差异；扩展进程不共享主 App bootstrap，任何 `install...IfNeeded` 都要按独立进程首次启动来验；扩展日志停在「开始发起」而没有任何回调时，先查主 App 日志里的 MetricKit `exceptionType` 与 `signal`，别把 `SIGABRT` 当成下载卡住。测试替身如果放宽了上游校验，就再也替真实契约把不了关。
