---
title: "KMP SDK 如何把 MLX 做成 iOS 18 可选后端"
description: "KMP SDK 要保留 iOS 15.1，同时给接入团队提供 MLX 单图问答。把 MLX 放到独立组件，由 SDK 检查系统、按需加载和路由；用独立消费者验证从依赖到真机推理的链路。"
date: 2026-12-29T09:09:04+08:00
draft: true
categories: ["端侧 AI"]
tags: ["端侧 AI", "KotlinMultiplatform", "iOS", "SwiftPM", "MLX", "原创"]
---

[OnDevice AI Kit](https://github.com/AmatsuZero/ondevice-ai-kit) 是给其他团队接入的 KMP SDK。接入方想在 iOS 18 及以上选用 MLX 做[单图问答](../multimodal/)，同时保留业务 App 的 iOS 15.1 最低版本。关键是划清构建边界：哪一层可以导入 MLX，哪一层负责判断当前设备能不能用。

## `#available` 可以保护调用，不能包住 `import`

下面的写法不能编译。即使用最低版本没有冲突的 `Foundation`，Swift 也会在 `import` 那行报 `declaration is only valid at file scope`：

```swift
if #available(iOS 18, *) {
    import Foundation
}
```

`import` 必须写在文件作用域；`if #available` 是运行时的系统版本判断。把 `import` 移到文件顶部后，直接导入的模块仍必须与**导入它的目标**的最低部署版本兼容。文件顶层的 `#if canImport(...)` 属于条件编译，检查当前构建是否能导入模块，不能决定安装后的 App 在哪台设备上加载 MLX。[^swift-availability][^swift-statements]

我用一个最低版本为 iOS 18 的测试模块 `Only18` 做了第二次复现：导入写在文件顶部，唯一的函数调用放进 `if #available(iOS 18, *)`。iOS 15.1 目标仍在编译导入时失败：

```text
compiling for iOS 15.1, but module 'Only18' has a minimum deployment target of iOS 18.0
```

把导入方的部署目标改为 iOS 18，同一份源码即可编译。真实项目的 MLX 后端 Swift package 声明 iOS 18，锁定的 `mlx-swift` 和 `mlx-swift-lm` 声明 iOS 17；iOS 15.1 的目标不能直接导入这组依赖。这里的限制落在 Swift 构建目标上：KMP 基础 SDK 和业务 App 可以保留 15.1，只要把导入移到另一个符合要求的目标。[^mlx-package]

[VideoToolbox 超分](../video-sr/)的情况不同：iOS 15 已有 VideoToolbox，宿主可以先导入系统模块，再用 `#available` 保护 iOS 26 新增的 API。这里要保护的是一次调用；接 MLX 时，要保护的是加载整个组件。[^sr-code]

## SDK 怎么拆，接入团队需要做什么

| 层 | 负责的事 |
| --- | --- |
| KMP 基础 SDK | `MultimodalClient` 提供统一的单图问答、流式输出和后端选择。iOS 15.1 的基础部分不导入 MLX。[^client-code] |
| KMP 可选适配器 | 提供 MLX provider。先查系统版本，再从 App 自己的 `Frameworks/` 目录按需加载组件，解析带版本的 C ABI（约定好的二进制入口），把结果和错误交回 `MultimodalClient`。 |
| iOS 18 动态 framework | 内部是动态库，由它直接导入 MLX Swift package，负责模型校验、加载和推理；通过 C 接口返回结果，不向 KMP 暴露 Swift 类型。 |
| 业务 App | 需要 MLX 时，加入可选适配器，把组件嵌入并随 App 签名，同时复制配套资源。组件只嵌入，不进入宿主的链接步骤；业务 Swift 不负责加载。权重单独配置。 |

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

接入团队在业务代码里继续用已有 API。选择了 `BackendPreference.Explicit("mlx.smolvlm2-500m")` 后，用 `isAvailable(preference)` 决定是否让用户选 MLX；用 `listBackends()` 查看**已挂载**后端的不可用原因；提交请求用 `generateImageAsFlow(request, preference)`，收取文字更新和完成事件。显式指定 MLX 时，不能用其他后端的结果冒充成功。[^client-code]

这里有两次选择：构建时决定是否把 MLX 随 App 分发，运行时决定这台设备能否使用它。原型里 Gradle 能从本地 Maven 仓库取到 KMP 适配器，但 Maven 依赖不会替 Xcode 把动态组件和资源包嵌入最终 App。我们显式复制了四个 SwiftPM 资源 bundle，其中包括 Cmlx 的 `default.metallib`；模型权重未打进 App，另行配置了 14 个经过校验的文件。

## 动态库什么时候加载，Kotlin 怎么调用 Swift

原型的 `DelayedMLXBridge.framework` 是一个带动态库的 framework。App 构建时把它放入 `Frameworks/` 并签名，但宿主不直接链接它。因此，文件从安装起就在 App 包里，App 启动时不会因此加载它。

1. **先查系统，再加载。** 第一次执行需要探测 MLX 的查询（例如 `isAvailable`）时，Kotlin provider 先检查系统版本。低于 iOS 18 就返回 `REQUIRES_OS_VERSION`；达到 iOS 18，才用 `dlopen` 打开 App 包内的动态库。
2. **按名字找函数。** Swift 组件用 `@_cdecl` 导出 `odai_mlx_probe_start_v1` 等入口。Kotlin 用 `dlsym` 查到函数地址，再按双方约定的签名调用。这里的 C ABI 就是函数名、参数和返回类型等二进制约定；Kotlin 编译时只需要知道这些约定。组件或入口找不到时，原型返回 `BACKEND_NOT_LINKED`。
3. **组件判断模型是否可用，再执行问答。** 模型和设备检查发生在动态库加载之后。因此缺模型时，动态库可以已经加载，`isAvailable` 仍返回 `false`。生成时，Kotlin 把图片路径、提示词和回调传给 Swift；组件内部调用 MLX，再通过回调把状态和最终答案交回 Kotlin。

这次原型验证的是最终结果回传。基础 SDK 已有 `generateImageAsFlow`，但把 MLX 的逐段输出接入该接口，还需要正式适配器实现和验证。

## 独立的 SDK 消费工程验证到了哪里

第一步用 Swift 宿主证明组件可以延迟加载。第二步换成独立的 Gradle 消费工程：从本地 Maven 解析 KMP 基础模块、单图 SDK 和原型适配器。宿主 Swift 只启动测试；检查版本、加载组件和生成都走 Kotlin SDK。签名成品中，宿主 plist 和 Mach-O 的最低版本均为 iOS 15.1，组件为 iOS 18.0；宿主没有指向 MLX 组件的启动链接项。

在 iPhone 16 Pro Max（iOS 27.3.1）上做了四次独立冷启动：

| 场景（均接入适配器） | `isAvailable` | SDK 返回原因或行为 |
| --- | --- | --- |
| App 没嵌入组件 | false | `BACKEND_NOT_LINKED`；未加载 |
| 嵌入组件，模拟系统低于 iOS 18 | false | `REQUIRES_OS_VERSION`；未加载 |
| 嵌入组件，无本地模型 | false | `MISSING_ASSETS`；组件已加载 |
| 嵌入组件，有已校验模型 | true | `mlx.smolvlm2-500m` 返回了单图答案，未回退 |

照片里只有一只杯子，模型回答两只。这次真机结果证明 SDK 路由到了 MLX，并跑通了推理，不代表答题准确率通过。模拟旧系统也只证明 SDK 会跳过加载；同一个签名包在真实 iOS 18 以下的安装和冷启动仍未验证。

## 小结

接入团队继续调用 KMP 的多模态 API。SDK 负责判断版本、按需加载和后端选择；业务 App 在选用 MLX 时做一次嵌入、签名和资源配置。独立消费者已经验证了这条分工，下一步是收敛为可交付的适配模块和组件，再补真实旧系统、发行成品与流式取消回归。原型坐标和二进制接口还不是正式 SDK 契约。

[^swift-availability]: Swift 官方文档：[Checking API Availability](https://docs.swift.org/swift-book/documentation/the-swift-programming-language/controlflow/#Checking-API-Availability)。
[^swift-statements]: Swift 官方文档：[Conditional Compilation Block](https://docs.swift.org/swift-book/documentation/the-swift-programming-language/statements/#Conditional-Compilation-Block)。
[^mlx-package]: 项目的 [MLX Swift package 声明](https://github.com/AmatsuZero/ondevice-ai-kit/blob/main/native/apple-mlx/Package.swift)。
[^sr-code]: 项目中 [VideoToolbox 实时超分的可用性探测](https://github.com/AmatsuZero/ondevice-ai-kit/blob/main/native/apple-cbridge/realtime-sr/ODAIKitRealtimeSRCBridge.swift#L19-L27)。
[^client-code]: 项目的 [MultimodalClient](https://github.com/AmatsuZero/ondevice-ai-kit/blob/main/kmp/multimodal/src/commonMain/kotlin/io/ondeviceai/kmp/multimodal/MultimodalClient.kt#L173-L235)。
