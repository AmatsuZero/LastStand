---
title: "iOS worktree 复用 Pods 时要同时核对锁文件与模块缓存"
description: "隔离 iOS worktree 复用 Pods 时，锁文件不匹配会让测试发现前停止；匹配依赖并用专属 DerivedData 后，17 项定向 XCTest 通过。"
date: 2026-12-16T01:40:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["CocoaPods", "Xcode", "CompilationCache", "踩坑", "故障", "构建"]
---

在隔离 worktree 里为了复用磁盘上的 Pods，常会把 `iot/Pods` 指向另一个 checkout。只检查链接存在还不够：Pods 的安装清单必须和当前 worktree 的锁文件一致，Xcode 的模块缓存也必须对应正在使用的 XCFramework。

## 现象（symptom）

运行定向 XCTest 时，构建先报 CocoaPods sandbox 与 `Podfile.lock` 不同步，测试发现阶段没有启动。对应 xcresult 显示 `result=unknown`、总测试数为 0；这代表构建前置条件失败，不能记作测试通过或测试失败。

修正 Pods 来源后，如果仍复用切换依赖前的 DerivedData，Swift/Clang 也可能继续读取旧 XCFramework 头文件生成的 PCM，导致旧模块缓存与新 framework 不匹配。

## 已验证成因（verified cause）

失败 worktree 的 `Podfile.lock` 锁定较新的 Shared RC，但 `iot/Pods/Manifest.lock` 来自另一个较旧的 Pods 安装。CocoaPods 检查到两者不一致后，在 XCTest 开始前终止构建。

最终通过的验证使用了与当前锁文件匹配的 Pods，并为任务指定干净 DerivedData。这样可以隔离历史模块缓存影响，但这项结果本身不能证明旧 PCM 是先前失败的原因。

## 有效恢复（effective recovery）

先解析 `iot/Pods` 符号链接的实际目标，再比较该目录中的 `Manifest.lock` 与当前 `iot/Podfile.lock`。只有内容一致时才复用；否则使用项目规定的 `make pods` 流程为当前锁文件准备依赖。

更换 Pods、Shared RC 或 XCFramework 后，为当前验证使用独立且干净的 DerivedData。只清理本任务拥有的缓存，不清理其他 worktree 或 Runner 的构建目录。随后用 `UgreenHomeTests` scheme 运行目标用例，并从 xcresult 核实结果为 `Passed` 且实际发现了预期测试数。

## 边界（boundaries）

`Manifest.lock` 不匹配可以直接解释 CocoaPods sandbox 错误；它本身不能证明编译错误由模块缓存导致。干净 DerivedData 是本次成功验证采用的隔离条件，不应单独当作根因结论。若锁文件一致且干净 DerivedData 仍然失败，应继续核对实际 framework 头文件、编译目标和 Xcode 工具链，不要把不同故障归为同一个原因。

## 证据（evidence）

一次失败构建报告 `Manifest.lock` 与锁文件不一致，xcresult 中测试数为 0。改用与当前锁文件匹配的 Pods 和任务级干净 DerivedData 后，iPhone Air / iOS 26.0 模拟器上的 `UgreenHomeTests` 定向下载测试共 17 项通过、0 失败、0 跳过。实际 `Podfile.lock` 与复用 Pods 的 `Manifest.lock` 校验结果也一致。

## 小结

隔离 worktree 复用 Pods 时，要验证链接目标、`Manifest.lock` 和 `Podfile.lock` 三者属于同一套依赖解析。更换 XCFramework 后再单独处理 DerivedData 缓存；测试是否通过以真实发现数量和 xcresult 结果为准。
