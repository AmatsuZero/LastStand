---
title: "SwiftFormat 与 SwiftLint 尾逗号规则要显式对齐"
description: "SwiftFormat 默认保留集合尾逗号，而 SwiftLint 的 trailing_comma 规则会报告同一写法，导致改动文件无法同时通过格式与 lint。显式关闭格式器尾逗号并只校验本次改动文件，可消除规则冲突而不批量重写旧代码。"
date: 2026-12-19T10:45:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["Xcode", "踩坑", "构建"]
---

在一个 iOS 下载迁移 MR 中，改动文件通过 SwiftFormat 后，SwiftLint strict 又报告集合尾逗号；删除尾逗号后，SwiftFormat lint 反过来要求加回。问题出在两套默认规则没有对齐，而不是传输实现本身。

## 现象

SwiftFormat 的 `trailingCommas` 默认启用并按 `--trailing-commas always` 处理；仓库没有在配置中覆盖该默认值。SwiftLint 的 `trailing_comma` 规则则要求集合字面量不带尾逗号。自动格式化后的字典或数组因此同时触发另一工具的告警。

## 已验证成因

在同一组改动文件上，SwiftFormat lint 报告 0 个文件需要格式化时，SwiftLint strict 仍指出尾逗号；切换成 `--trailing-commas never` 后，SwiftFormat 与 SwiftLint strict 均通过。仓库还需要兼容较旧的 Xcode，因此项目选择禁止生成尾逗号，并把选择写入根 `.swiftformat`，避免靠每次人工修补维持一致。

## 有效恢复

在 `.swiftformat` 显式加入 `--trailing-commas never`，对本次改动的 Swift 文件运行 SwiftFormat，再对相同文件运行 SwiftLint strict。这样两套工具使用一致的尾逗号策略。

全仓 SwiftFormat lint 可能同时暴露大量历史格式差异或被遍历到的依赖源码。不要据此自动格式化全仓；先按项目约定校验改动文件，避免把无关代码和 vendored 文件带入 MR。

## 边界

这次记录证明的是格式器与 linter 规则不一致及其修复，不代表所有 Swift 源码都已符合当前 SwiftFormat 版本，也不推断每个 Xcode 版本对尾逗号的具体编译行为。工具配置或支持的 Xcode 范围变化后，应重新核对两套规则和真实构建。

## 证据

- 根 `.swiftformat` 明确设置 `--trailing-commas never` 后，3 个改动 Swift 文件的 `swiftformat --lint` 通过。
- 同一组文件的 `swiftlint lint --strict` 通过。
- 格式调整后的 iPhone Air / iOS Simulator 定向 XCTest 为 25 passed、0 failed、0 skipped。
- 全仓格式检查仍发现既有格式差异，未执行全仓格式化。

## 经验教训

格式与静态检查的默认值不一定相同。遇到一边格式化后另一边立即报错，先核对配置规则，再修复共同策略；不要通过关闭 lint 规则掩盖冲突，也不要顺手重写整个代码库。
