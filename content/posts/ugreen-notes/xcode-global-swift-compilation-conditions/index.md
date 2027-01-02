---
title: "Xcode 全局编译条件覆盖会清除 CocoaPods 子目标宏"
description: "为单个测试文件设置全局 SWIFT_ACTIVE_COMPILATION_CONDITIONS 后，Pods 子目标的 WCDB_SWIFT_TARGET 被覆盖，WCDB.swift 走错导入分支，XCTest 尚未发现即失败。移除全局覆盖后，26 项模拟器测试通过。"
date: 2026-12-16T10:44:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["Xcode", "CocoaPods", "构建", "踩坑", "故障", "原创"]
---

为了只启用一个带条件编译的测试文件，`xcodebuild` 命令加入了全局 `SWIFT_ACTIVE_COMPILATION_CONDITIONS`。构建随后在 Pods 的 `WCDB.swift` 中报模块依赖无法解析，测试发现数为 0。

## 现象（symptom）

定向 `xcodebuild test` 在编译 Pods 时出现：

```text
Unable to resolve module dependency: 'WCDB'
```

`xcresult` 中的 `totalTestCount` 为 0，说明测试没有开始。构建调用把 `SWIFT_ACTIVE_COMPILATION_CONDITIONS` 设置成 `DEBUG RN_IMAGE_PORTABLE_TESTS`，目的是编译一个受宏保护的测试文件。

## 已验证成因（verified cause）

CocoaPods 为 `WCDB.swift` 子目标单独设置了 `WCDB_SWIFT_TARGET`。这个宏控制源码导入 `WCDBSwift.Private` 还是 `WCDB.Private`。命令行的全局设置覆盖了子目标原有条件，移除了 `WCDB_SWIFT_TARGET`，源码因此选择了当前构建未提供的模块导入分支。

失败发生在宿主测试和测试发现之前。问题来自全局编译条件覆盖改变了 Pods 的编译配置。

## 有效恢复（effective recovery）

移除只为单个测试文件添加的全局条件编译宏，让该文件作为 `UgreenHomeTests` 的普通测试源码参与编译。随后只用 `-only-testing` 选择定向用例，不覆盖整个 workspace 的 `SWIFT_ACTIVE_COMPILATION_CONDITIONS`。

重新运行后，Pods 编译通过，模拟器上的定向测试实际发现并通过 26 项。用 `xcrun xcresulttool get test-results summary` 核实 `result=Passed`、`totalTestCount` 大于 0；仅看 `xcodebuild` 退出码或构建日志结尾不足以证明测试已执行。

## 边界（boundaries）

这个结论适用于命令行设置覆盖目标自身的编译条件、而 Pods 子目标依赖独立条件宏的场景。遇到模块解析错误时，应先检查失败 target 的有效编译条件以及源码的条件编译分支，不要仅凭模块名判断为依赖缺失。

如果确实需要专属条件宏，应将它限制在测试 target 的配置中，并验证不会改变 Pods target 的有效条件。该任务没有修改 CocoaPods 源码或 Shared 组件。

## 证据（evidence）

同一候选 worktree、同一 Xcode 27.3 和 iOS 26.0 模拟器上，带 workspace 级 `SWIFT_ACTIVE_COMPILATION_CONDITIONS` 覆盖的测试构建在 `WCDB.swift` 编译阶段失败，测试数为 0。移除覆盖并让生命周期测试文件常规编译后，`UgreenHomeTests` 定向测试通过 26 项，0 失败、0 跳过。

## 宿主源码迁入 LocalPod 后的条件编译

另一次拆分将启动采样的录制器从 App 移入 LocalPod。迁移后的 App 能构建，XCTest 能启动 App 并导出启动耗时和 UI 检查附件，但 App 内的就绪信号与取证按钮始终缺失。

生成的 Xcode 工程显示，启用 UI 测试的编译条件定义在宿主工程，Pod 子目标的同名构建配置没有该条件。录制器的初始化方法保留了宿主的 `#if`，所以 Pod 仍暴露该方法，方法体却为空。用同一组有效启动参数编译运行迁移后的录制器，未定义宿主宏时，样本状态为未启用。

修复把启用条件留在宿主调用点。宿主把进程参数传入 LocalPod，录制器解析参数并以同一个样本 ID 初始化耗时记录和状态证据。独立编译 Pod 源码并执行 XCTest，16 项录制器测试全部通过，其中新增用例覆盖了样本 ID 同步。该验证覆盖初始化，实际 UI 就绪和 App 附件导出仍以完整模拟器任务为准。

## 小结

为单个测试源码选择编译路径时，不要通过全局覆盖改写 workspace 所有 target 的条件宏。让测试 target 自己控制测试源码，能避免破坏 Pods 目标依赖的编译分支。
