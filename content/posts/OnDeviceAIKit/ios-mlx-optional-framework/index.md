---
title: "KMP SDK 如何把 MLX 做成 iOS 18 可选后端"
description: "KMP SDK 保留 iOS 15.1 并可选提供 MLX 单图问答：把 MLX 隔离进独立动态 framework 按需加载，跑通真机推理；结合发行审计给出线上物理隔离方案与 P0 收口清单。"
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

1. **先查系统，再加载。** 首次触发需要探测 MLX 的查询（例如 `isAvailable`）时，Kotlin provider 先判断系统版本。低于 iOS 18 直接返回 `REQUIRES_OS_VERSION`；达到 iOS 18，才调用 `dlopen` 打开 App 包内已签名的动态库。这里加载的是随 App 签名分发的代码而非远端下载；接受 ABI 后进程内不会再卸载（Swift / Objective-C 动态库通常不支持安全 `dlclose` 卸载），但当前原型在 `dlsym` 失败分支仍会调用 `dlclose`，后续应按驻留策略收口。
2. **按符号名找 C 入口。** Swift 组件用 `@_cdecl` 导出五个 `_v1` 符号（如 `odai_mlx_probe_start_v1`），目前没有按值跨界的结构体。`@_cdecl` 是带下划线的编译器属性，Swift Evolution SE-0495 已引入正式的 `@c` 属性[^se-0495]；在 Swift 6.4.4 上已编过带 C 回调的 `@c` 样例，正式迁移留到最低构建工具链支持 Swift 6.3 后进行。Kotlin 用 `dlsym` 解析符号地址并转为函数指针调用，编译期只需知道这份 C ABI。组件或入口缺失时原型复用了 `BACKEND_NOT_LINKED`。
3. **加载后再校验模型与设备，最后执行推理。** 模型和设备检查发生在 `dlopen` 之后，因此缺少模型时，动态库可能已经加载，但 `isAvailable` 仍返回 `false`。执行问答时，Kotlin 将图片路径、提示词和 C 兼容回调传入 Swift，组件调用 MLX 后再回传状态与结果。

适配器代码里已有 `generateImageAsFlow` 的更新路径，但本次真机原型只验证了最终结果回传；逐段流式、慢订阅、终态唯一、切后台、销毁以及取消后重试仍待端到端回归，且 `close()` 本身不会发起取消。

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

**3. 近期线上集成采用物理隔离（方案 B）。** 线上主包继续保持 iOS 15.1，通过成对的构建开关（候选 `-PenableMlxPlugin=true` 与 Xcode target / scheme）完全排除 MLX provider、动态 framework 和资源 bundle。关闭时主包即使跑在 iOS 18 上也没有本地 MLX；需要云端兜底时由宿主显式配置，调用方明确指定 MLX 的请求不会静默切到云端。若商店版必须提供本地 MLX，则先用「宿主和 MLX 同为 iOS 18.0」的成品走发行验证（注意 App Store「最后兼容版本」仅覆盖符合条件的旧版重下载，不能当成旧系统新用户的安装保障）；iOS 17.0 待真机与 Apple 校验都通过后再定。

正式交付前，按优先级收口以下四项边界：

| 优先级 | 边界与收口建议 |
| --- | --- |
| P0 | **回调与资源生命周期。** 源码审计发现 Kotlin 适配器在启动抛错或返回空句柄时会重复释放 `StableRef`（尚未真机复现）。需统一单点释放、取消后等 native 排空再清理并保留原始异常；补齐 `generateImageAsFlow` 端到端回归。 |
| P0 | **资源与成品 CI。** 用签名前 Xcode 阶段按平台自动复制 SwiftPM 资源 bundle；CI 扫描启用/禁用两种 Archive 和导出的 IPA，核对宿主无强/弱启动链接、plist 与 Mach-O 一致、启用版 MLX framework 与宿主同下限、Swift 兼容库与 `default.metallib` 齐全且无模型权重混入。 |
| P1 | **错误码拆分。** 保留 `BackendNotRegistered`、`REQUIRES_OS_VERSION`、`MISSING_ASSETS`、`UNSUPPORTED_DEVICE`，把共用的 `BACKEND_NOT_LINKED` 拆成 `COMPONENT_MISSING`、`COMPONENT_LOAD_FAILED` 和 `ABI_MISMATCH`（可先内部细化，避免直接影响消费方的穷举 `when`）。 |
| P1 / P2 | **C ABI 与卸载边界。** 固定 C 头与调用测试；未来引入结构体或函数表时再加 `abi_version` / `struct_size`。收口 `dlsym` 失败分支的 `dlclose`，并待最低工具链支持 Swift 6.3 后再迁移 `@c`。 |

## 小结

把 MLX 隔进独立动态 framework 并由 KMP SDK 按需加载，已经在独立消费者和真机上跑通了职责分工：接入团队继续调用统一多模态 API，不需要手写加载逻辑。

但对线上 App Store 应用来说，「能延迟加载」还不等于「能安全上架」。近期更稳的做法是在构建期物理隔离（默认主包保持 iOS 15.1 且不带 MLX），同时先补齐 `StableRef` 单点释放、资源自动化与 CI 成品扫描，等同版本成品拿到 Apple 校验回执（以及必要时的 iOS 17 真机验证）后，再决定商店版的本地 MLX 支持下限。

[^swift-availability]: Swift 官方文档：[Checking API Availability](https://docs.swift.org/swift-book/documentation/the-swift-programming-language/controlflow/#Checking-API-Availability)。
[^swift-statements]: Swift 官方文档：[Conditional Compilation Block](https://docs.swift.org/swift-book/documentation/the-swift-programming-language/statements/#Conditional-Compilation-Block)。
[^mlx-package]: 项目的 [MLX Swift package 声明](https://github.com/AmatsuZero/ondevice-ai-kit/blob/main/native/apple-mlx/Package.swift)。
[^sr-code]: 项目中 [VideoToolbox 实时超分的可用性探测](https://github.com/AmatsuZero/ondevice-ai-kit/blob/main/native/apple-cbridge/realtime-sr/ODAIKitRealtimeSRCBridge.swift#L19-L27)。
[^client-code]: 项目的 [MultimodalClient](https://github.com/AmatsuZero/ondevice-ai-kit/blob/main/kmp/multimodal/src/commonMain/kotlin/io/ondeviceai/kmp/multimodal/MultimodalClient.kt#L173-L235)。
[^se-0495]: Swift Evolution SE-0495：[C compatible functions and enums](https://github.com/swiftlang/swift-evolution/blob/main/proposals/0495-cdecl.md)。
