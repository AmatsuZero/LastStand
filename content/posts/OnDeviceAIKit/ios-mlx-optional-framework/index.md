---
title: "KMP SDK 如何把 MLX 做成 iOS 18 可选后端"
description: "KMP SDK 通过独立动态组件提供 MLX 单图问答。默认 iOS 15.1 包不含 MLX，启用版按 iOS 18 构建；两套开发签名归档通过预检，最低版本真机与 Apple 发行校验仍待完成。"
date: 2026-12-29T09:09:04+08:00
draft: false
categories: ["端侧 AI"]
tags: ["端侧 AI", "KotlinMultiplatform", "iOS", "SwiftPM", "MLX", "原创"]
---

[OnDevice AI Kit](https://github.com/AmatsuZero/ondevice-ai-kit) 是面向业务团队的 KMP SDK。接入方希望在 iOS 18 及以上启用 MLX 做[单图问答](../multimodal/)，同时把业务 App 的最低部署版本留在 iOS 15.1。问题落在构建边界：哪一层允许直接导入 MLX，哪一层负责在运行期判断当前设备能否加载它，以及这套方案能否过 App Store 发行门禁。

## `#available` 可以保护调用，不能包住 `import`

下面这段代码无法通过编译。即便换成没有版本冲突的系统框架 `Foundation`，Swift 也会在 `import` 所在行报错 `declaration is only valid at file scope`：

```swift
if #available(iOS 18, *) {
    import Foundation
}
```

原因在于两者的阶段不同：`import` 是必须写在文件作用域的声明，而 `if #available` 是运行时的控制流判断。文件顶层的 `#if canImport(...)` 同样解决不了问题——它属于条件编译，只在构建期决定是否包含这段代码，无法控制安装包在不同系统版本的设备上如何加载模块。[^swift-availability][^swift-statements]

就算把 `import` 移到文件顶部，直接导入的模块，其最低部署版本仍必须**低于或等于导入方目标**的最低部署版本。我用一个最低版本为 iOS 18.0 的测试模块 `Only18` 做了复现：顶层 `import Only18`，把唯一的函数调用放进 `if #available(iOS 18, *)`，iOS 15.1 目标仍会在编译期失败：

```text
compiling for iOS 15.1, but module 'Only18' has a minimum deployment target of iOS 18.0
```

把导入方的部署目标调到 iOS 18 后，同一份源码即可编译。真实项目中，MLX 后端 Swift package 声明 iOS 18，锁定的 `mlx-swift 0.32.3` 和 `mlx-swift-lm`（commit `6e338e5d…`）声明 iOS 17——即便只看上游依赖，最低版本仍高于 iOS 15.1。限制卡在 Swift 编译目标这一层，因此 KMP 基础 SDK 和业务 App 想继续保留 15.1，就必须把 `import` 隔离到另一个部署目标满足要求的独立组件里。[^mlx-package]

这与 [VideoToolbox 超分](../video-sr/)的场景不同：VideoToolbox 是系统框架，iOS 15 本身已经内置，宿主可以先导入模块，再用 `#available` 保护 iOS 26 新增的 API 调用；而 MLX 是第三方 SwiftPM 包，整套模块的最低版本都高于宿主，这里要保护的是**是否加载整个组件**。[^sr-code]

## SDK 怎么拆，接入团队需要做什么

| 层 | 职责边界 |
| --- | --- |
| KMP 基础 SDK | 由 `MultimodalClient` 提供统一的单图问答、流式输出和后端选择接口；iOS 15.1 基础层不导入 MLX。[^client-code] |
| KMP 可选适配器 | 注册 MLX provider，先检查系统版本，再从 App 的 `Frameworks/` 目录按需加载组件，解析带版本的 C ABI，把结果和错误交回 `MultimodalClient`。 |
| iOS 18 动态 framework | 内含动态库，由它直接导入 MLX Swift package，负责模型校验、加载和推理；只通过 C 接口返回结果，不向 KMP 暴露 Swift 类型。 |
| 业务 App | 需要 MLX 时引入可选适配器，把动态 framework 嵌入并随 App 签名，同时复制配套资源包。组件只嵌入、不进入宿主的链接步骤；业务 Swift 不负责加载。模型权重单独配置。 |

```mermaid
flowchart TD
    A["业务 Kotlin：查询或选择 MLX"] --> C["KMP MultimodalClient"]
    C --> P["可选 MLX provider"]
    P --> V{"系统达到 iOS 18？"}
    V -->|"否"| O["不可用：系统版本不足<br/>组件未加载"]
    V -->|"是"| L["dlopen：加载 App 包内的动态库"]
    L --> F{"加载成功且找到 C 入口？"}
    F -->|"否"| B["不可用：组件或入口不可用"]
    F -->|"是"| W{"设备与模型就绪？"}
    W -->|"否"| N["报告具体原因"]
    W -->|"是"| R["可选用 MLX 生成"]
    H["iOS App 打包：嵌入、签名、复制资源"] -. "提供组件和资源" .-> L
```

接入团队在业务代码里继续使用现有 API：选定 `BackendPreference.Explicit("mlx.smolvlm2-500m")` 后，用 `isAvailable(preference)` 判断是否向用户开放该选项，用 `listBackends()` 查看**已挂载**后端的不可用原因，用 `generateImageAsFlow(request, preference)` 提交请求。显式指定 MLX 时，严格策略下绝不会用其他后端的结果冒充成功。[^client-code]

整条链路实际包含两次选择：**构建期**决定是否把 MLX 随 App 分发，**运行期**决定当前设备能否启用它。原型中，Gradle 可以从本地 Maven 仓库拉取 KMP 适配器，但 Maven 依赖不会替 Xcode 把动态 framework 和资源包打进最终 App。由于宿主没有直接依赖该 SwiftPM 包，Xcode 也不会自动拷贝传递依赖的资源 bundle，因此打包阶段显式复制了四个 SwiftPM 资源 bundle；逐文件核对确认其中无模型权重（另行配置 14 个经过校验的文件）。Cmlx 实际从**主包**查找 `mlx-swift_Cmlx.bundle`，再读取其 `resourceURL/default.metallib`。

## 动态库什么时候加载，Kotlin 怎么调用 Swift

原型的 `DelayedMLXBridge.framework` 是一个带动态库的 framework。App 构建时把它放进 `Frameworks/` 并随包签名，但不加入宿主的链接列表（Link Binary With Libraries）。因此，二进制文件从安装起就在 App 包里，启动阶段却不会被 `dyld` 自动映射加载。

1. **先查系统，再加载。** 首次触发需要探测 MLX 的查询（例如 `isAvailable`）时，Kotlin provider 先判断系统版本。低于 iOS 18 直接返回 `REQUIRES_OS_VERSION`；达到 iOS 18，才调用 `dlopen` 打开 App 包内已签名的动态库。这里加载的是随 App 签名分发的代码而非远端下载；接受 ABI 后进程内不会再卸载（Swift / Objective-C 动态库通常不支持安全 `dlclose` 卸载），早期原型在 `dlsym` 失败时会调用 `dlclose`；后来的实现已改为在成功打开组件后保持驻留，入口不匹配也不卸载。
2. **按符号名找 C 入口。** Swift 组件用 `@_cdecl` 导出五个 `_v1` 符号（如 `odai_mlx_probe_start_v1`），目前没有按值跨界的结构体。`@_cdecl` 是带下划线的编译器属性，Swift Evolution SE-0495 已引入正式的 `@c` 属性[^se-0495]；在 Swift 6.4.4 上已编过带 C 回调的 `@c` 样例，正式迁移留到最低构建工具链支持 Swift 6.3 后进行。Kotlin 用 `dlsym` 解析符号地址并转为函数指针调用，编译期只需知道这份 C ABI。组件或入口缺失时原型复用了 `BACKEND_NOT_LINKED`。
3. **加载后再校验模型与设备，最后执行推理。** 模型和设备检查发生在 `dlopen` 之后，因此缺少模型时，动态库可能已经加载，但 `isAvailable` 仍返回 `false`。执行问答时，Kotlin 将图片路径、提示词和 C 兼容回调传入 Swift，组件调用 MLX 后再回传状态与结果。

早期真机原型只验证了最终结果回传。后续适配器的模拟器回归已观察到 `generateImageAsFlow` 的首段、唯一终态及取消后重试；真实 MLX 的慢订阅和后台／前台切换仍需实测。宿主离页或销毁时，应先取消并等待生成 Job 退出，再调用 `close()`。

## 独立的 SDK 消费工程验证到了哪里

验证分两步：先用 Swift 宿主确认组件可以延迟加载，再换成独立的 Gradle 消费工程，从本地 Maven 解析 KMP 基础模块、单图 SDK 和原型适配器。宿主 Swift 只负责启动测试，版本判断、动态库加载和单图生成全部走 Kotlin SDK。

签名成品的 `Info.plist`（`MinimumOSVersion`）和 Mach-O（`LC_BUILD_VERSION`）读数一致：宿主最低为 iOS 15.1，MLX framework 为 iOS 18.0，两者 `sdk` 均为 27.3；`otool -L/-l` 确认宿主没有指向 MLX 的 `LC_LOAD_DYLIB` 或 `LC_LOAD_WEAK_DYLIB`。审计同时发现两处需要正式化处理的构建细节：组件自身强依赖 `libswiftCompatibilitySpan.dylib`（原 Debug App 缺这个库，Release 宿主归档时由 Xcode 补齐）；且本次归档复用的是 Debug 原型组件，还需验证正式 Release 组件，并通过正常链接配置去掉残留的绝对构建路径 `LC_RPATH`。

在 iPhone 16 Pro Max（iOS 27.3.1）上做了四次独立冷启动：

| 场景（均接入适配器） | `isAvailable` | SDK 返回原因或行为 |
| --- | --- | --- |
| App 没嵌入组件 | `false` | `BACKEND_NOT_LINKED`；未加载 |
| 嵌入组件，模拟系统低于 iOS 18 | `false` | `REQUIRES_OS_VERSION`；未加载 |
| 嵌入组件，无本地模型 | `false` | `MISSING_ASSETS`；组件已加载 |
| 嵌入组件，有已校验模型 | `true` | `mlx.smolvlm2-500m` 返回单图答案，未回退 |

> **边界**：照片里只有一只杯子，模型却回答两只；本次真机结果证明 SDK 路由到了 MLX 并跑通推理，不代表准确率通过。模拟旧系统也只证明分支会跳过 `dlopen`，真实 iOS 18 以下设备的安装与冷启动仍未验证。

## App Store 发行审计与线上集成建议

为了判断能否直接用于线上 App Store 宿主，又补了一轮发行审计，结论很明确。

**1. iOS 17 已证明能编译，尚未证明能运行。** 在隔离副本中只把 `Package.swift` 和 bridge target 的部署目标降到 iOS 17（保留源码和依赖版本），arm64 设备构建输出 `BUILD SUCCEEDED`：Metal 目标为 `air64-apple-ios17.0`，`vtool` 读到 `minos 17.0 / sdk 27.3`。导入表里，两项 Swift 并发符号从 18 构建的强导入变为 17 构建的弱导入，单图主路径未发现必须无条件调用的 iOS 18 独有 API。但要正式支持 iOS 17，仍需同步模型清单与 Kotlin/Swift 门控，并在 iOS 17 真机完成冷启动、模型安装、推理和取消验证。

**2. `Archive` 成功，但 `Validate App` 尚未拿到 Apple 回执。** 归档输出 `ARCHIVE SUCCEEDED`，但 App Store 导出在签名阶段因缺少对应描述文件而停止：

```text
error: exportArchive No profiles for 'io.ondeviceai.sdkmlxprobe.optin' were found
** EXPORT FAILED **
```

因此目前没有收到 `ITMS-90208` 的通过或拒绝回执。延迟加载验证的是宿主启动时的链接行为，**不能据此推断 Apple 会接受 15.1 宿主嵌入 18.0 framework**。正式 SDK 也不应通过 `vtool` 改写 `minos` 或手改 `MinimumOSVersion` 来绕过校验。

**3. 按构建变体隔离 MLX。** 默认发行方案继续保持 iOS 15.1，无 MLX provider、动态 framework 和资源 bundle。启用版源码构建显式设置 `-PenableMlxPlugin=true`，同时在独立 Xcode target 或 scheme 嵌入并签名 MLX 组件。关闭时主包即使跑在 iOS 18 上也没有本地 MLX；需要云端兜底时由宿主显式配置，调用方明确指定 MLX 的请求不会静默切到云端。若商店版必须提供本地 MLX，则先用「宿主和 MLX 同为 iOS 18.0」的成品走发行验证（注意 App Store「最后兼容版本」仅覆盖符合条件的旧版重下载，不能当成旧系统新用户的安装保障）；iOS 17.0 待真机与 Apple 校验都通过后再定。

## 实现和验证更新

两个独立 Gradle 消费工程分别从隔离的 Maven 目录解析 `0.5.0-SNAPSHOT` 并生成 arm64 Release KMP framework，再由 Xcode 生成开发签名归档。基础归档保持 iOS 15.1，预检确认不含 MLX；启用版中宿主和 `ODAIKitMLXRuntime.framework` 均为 iOS 18.0，宿主没有指向 MLX 的强或弱启动链接。两份本地 IPA 夹具也通过了结构和签名检查，它们并非从 App Store 选项导出的 IPA。[^release-integration]

| 边界 | 实现与验证 |
| --- | --- |
| 回调与资源 | Kotlin 的 `StableRef` 统一由一次生成的生命周期释放。模拟器用替身 C ABI 验证了空句柄、取消后等待底层结束、重试以及 Flow 的首段和唯一终态。 |
| 打包预检 | 签名前按设备或模拟器平台复制四个 SwiftPM 资源 bundle 并核对摘要；`make check-ios-mlx-app` 检查最低版本、启动链接、Swift 兼容库、Metal 库、签名以及误打入的模型权重。 |
| 错误与 ABI | `runtimeLoadState()` 区分组件缺失、打开失败和 ABI 不匹配，不改变公共错误枚举。C ABI 固定五个 `_v1` 导出；真机与模拟器的 Release 切片均通过导出检查。保留 `@_cdecl`，本轮不迁移 `@c`。 |

## 小结

**2026-12-30 补记：** 独立 CMP Demo 的短视频页已使用这套 KMP MLX 运行时。iPhone 16 Pro Max 通过系统「文件」选片、取消和同进程重试，页面显示实际后端 `mlx.smolvlm2-500m`。[双端真机截图与验收范围](../video-understanding/)。这台设备不代表最低版本 iOS 18.0，App Store 校验仍未完成。

KMP SDK 和宿主可以把可用性判断放在运行期，同时在构建期明确决定要不要分发 MLX。对保留 iOS 15.1 的商店主包，当前方案是省去整个 MLX 组件；准备上线 MLX 时，可以从宿主与组件均为 iOS 18 的配置出发。最低版本 iOS 18.0 真机的推理、取消和前后台切换，以及正式签名导出和 Apple Validate App，仍是独立的交付门槛。iOS 17 仍只有编译证据。

[^swift-availability]: Swift 官方文档：[Checking API Availability](https://docs.swift.org/swift-book/documentation/the-swift-programming-language/controlflow/#Checking-API-Availability)。
[^swift-statements]: Swift 官方文档：[Conditional Compilation Block](https://docs.swift.org/swift-book/documentation/the-swift-programming-language/statements/#Conditional-Compilation-Block)。
[^mlx-package]: 项目的 [MLX Swift package 声明](https://github.com/AmatsuZero/ondevice-ai-kit/blob/main/native/apple-mlx/Package.swift)。
[^sr-code]: 项目中 [VideoToolbox 实时超分的可用性探测](https://github.com/AmatsuZero/ondevice-ai-kit/blob/main/native/apple-cbridge/realtime-sr/ODAIKitRealtimeSRCBridge.swift#L19-L27)。
[^client-code]: 项目的 [MultimodalClient](https://github.com/AmatsuZero/ondevice-ai-kit/blob/main/kmp/multimodal/src/commonMain/kotlin/io/ondeviceai/kmp/multimodal/MultimodalClient.kt#L173-L235)。
[^se-0495]: Swift Evolution SE-0495：[C compatible functions and enums](https://github.com/swiftlang/swift-evolution/blob/main/proposals/0495-cdecl.md)。
[^release-integration]: 项目的 [KMP MLX 接入与签名成品预检记录](https://github.com/AmatsuZero/ondevice-ai-kit/blob/main/docs/validation/ios-kmp-mlx-release-integration.md)。
