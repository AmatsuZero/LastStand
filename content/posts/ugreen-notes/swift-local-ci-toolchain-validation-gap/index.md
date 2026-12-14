---
title: "Swift 本地构建通过、CI 编译失败：先核对工具链和实际构建输入"
date: 2026-12-14T11:11:09+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "Xcode", "CI/CD", "构建", "原创"]
description: "本地 Xcode 27.2 模拟器测试通过，CI Xcode 26.6 却因 Swift 名称遮蔽编译失败。两边工具链不同是已确认的验证差异，但未做旧版对照编译，不能据此断定版本是根因。"
---

一次请求编码器改动在本地模拟器测试通过，提交后 CI Archive 却因 Swift 编译错误失败。复盘的重点是确认失败源码、提交和编译动作是否一致，不能只凭两边的 Xcode 版本推断原因。

## 现象

本地 Xcode 27.2 / Swift 6.4.2 的模拟器 XCTest 结果为 150 项通过。CI 使用 Xcode 26.6 / build 17F113，在 iOS App Archive 编译时报告 `cannot call value of non-function type '[String]'`，定位到请求编码器中的一个参数转换调用。

## 已验证成因

失败代码先声明了名为 `queryParameters` 的局部数组，又在同一个初始化表达式中调用同名的辅助函数 `queryParameters(...)`。局部变量遮蔽了函数名，编译器因此把数组当作可调用值。将局部变量改为 `encodedParameters` 后，辅助函数调用不再冲突。

CI 与本地使用的 Xcode 版本不同是已确认的环境差异，但现有证据不足以证明版本差异导致了这条编译错误。本次没有在 Xcode 26.6 上对修复前的同一提交做对照编译，也没有建立两个环境中完全相同的构建动作与源码输入。因此应把工具链不一致记作本地验证盲区，不能写成已证实的编译器版本根因。

## 有效恢复

1. 先从 CI 错误位置检查 Swift 名称解析和局部遮蔽，按实际错误修正源码；本例将数组变量改名为 `encodedParameters`。
2. 对比 CI 与本地的提交 SHA、Xcode 版本和 build number，并核对 Xcode 调用的 workspace、scheme、configuration、destination 与编译日志。确认失败文件确实在该次构建中重新编译。
3. 若需判断工具链是否参与成因，在可用环境中用 CI 的 Xcode 对同一修复前提交执行同一构建动作，再用修复提交复跑。无法做这个对照时，保留因果边界，不把一次本地通过当成 CI 等价证明。
4. 源码修复后分别记录本地 XCTest、CI 单测和 Archive 结果。它们证明的构建路径不同，应分别报告。

## 边界与证据

CI 失败日志确认运行 Xcode 26.6 / 17F113，job 在 Archive 编译请求编码器时失败；本地 `.xcresult` 记录 Xcode 27.2 下 150 项通过、0 失败、0 跳过。修复把局部数组改名后，本地定向 XCTest 仍为 150 项通过；修复提交对应的 CI pipeline 与 `unit_tests` job 均成功。

本次记录没有证明修复后的 CI Archive job 已执行成功，也没有通过旧版 Xcode 对照实验隔离出工具链因果。若再次遇到“本地通过、CI 编译失败”，先核对同一提交与实际编译动作，再判断是否需要进一步比较工具链。Runner 版本选择和组件最低消费 Xcode 的核对方式另见 [Xcode Runner 消费版本记录](../xcode-runner-consumer-floor-ci-lint/)。

## 经验教训

“本地测试通过”只覆盖实际执行的构建路径。源文件、提交、scheme 或工具链任一项不同，都可能让它无法解释 CI 的失败；先修复日志证实的源码问题，再用同一输入做工具链对照，才能把验证盲区和根因分开。
