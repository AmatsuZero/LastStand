---
title: "iOS 15 的 App 怎么带上 iOS 18 的 MLX？从 #available 说起"
description: "同一个 iOS 15.1 App 可以按系统版本使用 VideoToolbox 超分，直接导入 MLX 却过不了编译。拆开 API 与模块的版本限制，记录随包加载的做法和真机结果。"
date: 2026-12-29T09:09:04+08:00
draft: true
categories: ["端侧 AI"]
tags: ["端侧 AI", "iOS", "SwiftPM", "MLX", "原创"]
---

在 [OnDevice AI Kit](https://github.com/AmatsuZero/ondevice-ai-kit) 的共享 Demo 里，我想保留一个最低支持 iOS 15.1 的 App，同时让 iOS 18 及以上的用户选择 MLX 做[单图问答](../multimodal/)。项目的 [VideoToolbox 超分](../video-sr/)已经能在同一个 App 里按系统版本开关；把同样的判断加到 MLX 调用上，编译器却先在 `import` 那行报错。这里碰到的是两种不同的版本限制。

## 为什么 VideoToolbox 的写法能用

iOS 15 已经有 VideoToolbox。用包含新 API 的 SDK 编译时，宿主可以 **导入原本就存在的系统框架**，再用 `#available` 保护 **iOS 26 才新增的超分 API**。在旧系统上，程序进到这段代码时会走另一条分支。项目里确实这样做：低于 iOS 26 就报告系统版本不足；达到 iOS 26 后，再查超分配置是否支持当前设备。[^swift-availability][^sr-code]

| 检查 | VideoToolbox 超分 | 直接接入目前的 MLX 后端 |
| --- | --- | --- |
| iOS 15.1 宿主能导入模块吗？ | 能，系统已有 VideoToolbox 框架 | 不能，项目的 MLX Swift 模块整体要求 iOS 18 |
| 设备何时能执行功能？ | iOS 26 及以上，且设备支持超分 | iOS 18 及以上，且组件能加载、设备和本地模型可用 |
| `#available` 能保护哪一步？ | 调用新增的超分 API | 可以保护运行时的组件加载；无法让直接导入通过编译 |

我用一个很小的 Swift package 复现了这个区别。让它声明最低 iOS 18，再由 iOS 15.1 的 App 导入。即使唯一一处函数调用放在 `if #available(iOS 18, *)` 里面，Xcode 27.3 仍报 `compiling for iOS 15.1, but module 'Only18' has a minimum deployment target of iOS 18.0`。这个错误出现在编译宿主的 `import Only18` 时。只把实验宿主的目标改为 iOS 18，同一份源码就能编译。

这里说的是**整套模块按什么最低版本编译**。把判断写在函数调用旁边，不能改变已编译模块的最低版本。正式的 MLX 包也声明了 iOS 18，锁定的部分依赖另有自己的最低版本，因此不能只改一行包的版本声明就把旧系统兼容视为完成。[^mlx-package]

## 把版本判断放到加载组件之前

我把实验拆成两个构建目标，仍然只产出一个 App：

1. **宿主 App，最低 iOS 15.1。** 把 MLX 组件放进 App 的 `Frameworks/`，但宿主不导入、不直接链接该组件。探针项目里对应 `embed: true`、`link: false`。打包负责把组件带到设备上，宿主启动时可以不加载它。
2. **内嵌动态 framework，最低 iOS 18。** 由它导入并链接真实的 SwiftPM MLX 后端。宿主先检查系统版本，再通过 `Bundle.loadAndReturnError()` 加载随 App 签名的组件。探针通过 Objective-C 可见的入口调用它，宿主不用在编译时引用里面的 Swift 类型。[^bundle-load]

```mermaid
flowchart TD
    A["一个签名 App<br/>宿主最低 iOS 15.1，随包带 MLX 组件"] --> V{"宿主检查：iOS 18 或以上？"}
    V -->|"否"| O["跳过加载<br/>MLX 不可用：系统版本不足"]
    V -->|"是"| L["按需加载内嵌 framework<br/>该组件最低 iOS 18"]
    L -->|"加载失败"| E["报告组件加载失败"]
    L -->|"加载成功"| M{"设备和本地模型可用？"}
    M -->|"否"| N["报告具体原因，例如缺模型"]
    M -->|"是"| Y["MLX 可供调用方选择"]
```

另一个坑在资源。第一次构建已经把 framework 放进包了，却没有自动把它依赖的 SwiftPM 资源包带进去。真实推理还要读模型清单和 Cmlx 编译出的 Metal 着色器。我在签名前把固定依赖图生成的资源包复制到 App 资源目录，再查成品里是否真的有清单与 `default.metallib`。**权重另行配置**，测试包不内置模型权重。

## 同一个包装到 iPhone 后，验证到哪一步

我检查了签名和 Mach-O（iOS 可执行文件格式）的加载记录：宿主的最低版本仍是 iOS 15.1，组件是 iOS 18.0，宿主没有指向该组件的启动链接项。随后在 iPhone 16 Pro Max（iOS 27.3.1）上用同一个签名包做了三次冷启动：

| 测试 | 结果 |
| --- | --- |
| 强制走模拟的旧系统分支 | 返回 `false`，组件未加载 |
| 正常路径，未配置模型 | 按需加载成功、读到固定模型清单，返回 `false`，原因为缺模型 |
| 正常路径，配置已校验的模型 | `mlx.smolvlm2-500m` 可用，实际执行了一次单图推理并返回文字 |

这次问的是图里有几个杯子。画面里只有一只，模型答了两只。这条回执证明签名包里的 MLX 能工作；回答是否准确是另一项验收。同样，模拟旧系统分支只能证明**跳过加载的路径**有效，整个包还没有在 iOS 18 以下实测安装和冷启动。

## 接回 CMP 时，isAvailable 负责什么

这轮跑通的是独立测试包，还没把它接进默认的 Compose Multiplatform Demo。接入时，可以沿用已有的 `MultimodalClient`：调用方用 `isAvailable(BackendPreference.Explicit("mlx.smolvlm2-500m"))` 查询这一项，再通过后端列表查看不可用原因。预期行为是 iOS 18 以下返回“系统版本不足”，新系统上分别报告“缺模型”“不支持设备”或“组件加载失败”，只有就绪时才让用户选用。[^client-code]

## 小结

VideoToolbox 的版本判断保护的是一个新 API；这次 MLX 的版本判断保护的是加载整个组件。把 MLX 的依赖留在 iOS 18 的 framework，宿主才可以继续用 iOS 15.1 构建。新系统上的签名安装、按需加载和推理都已验证，旧系统是否能安装并正常冷启动仍需实机确认。

[^swift-availability]: Swift 官方文档：[Checking API Availability](https://docs.swift.org/swift-book/documentation/the-swift-programming-language/controlflow/#Checking-API-Availability)。
[^sr-code]: 项目中 [VideoToolbox 实时超分的可用性探测](https://github.com/AmatsuZero/ondevice-ai-kit/blob/main/native/apple-cbridge/realtime-sr/ODAIKitRealtimeSRCBridge.swift#L19-L27)。
[^mlx-package]: 项目的 [MLX Swift package 声明](https://github.com/AmatsuZero/ondevice-ai-kit/blob/main/native/apple-mlx/Package.swift)。
[^bundle-load]: Apple Foundation：[Bundle.loadAndReturnError()](https://developer.apple.com/documentation/foundation/bundle/loadandreturnerror())。
[^client-code]: 项目的 [MultimodalClient](https://github.com/AmatsuZero/ondevice-ai-kit/blob/main/kmp/multimodal/src/commonMain/kotlin/io/ondeviceai/kmp/multimodal/MultimodalClient.kt#L173-L201)。
