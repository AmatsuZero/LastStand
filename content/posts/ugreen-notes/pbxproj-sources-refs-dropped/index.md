---
title: "MR 提交误删 pbxproj 构建引用：源码存在仍编译找不到类型"
date: 2026-12-01T16:00:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "CI/CD", "构建", "Xcode"]
---

## 现象

单测 job 在 Swift 模块编译阶段失败，日志出现一批 `Cannot find type '<Type>' in scope`，随后 `TEST FAILED`、退出码 65；但是在同一提交的源码树里，定义这些类型的 Swift 文件确实存在、内容完整。失败与目标分支的同类 job（绿）形成对照。

## 已验证成因

MR 最新一次「顺手改依赖版本」的提交，在工程文件里删除了 29 条 `PBXBuildFile` 定义；而该提交的父提交本身又已经缺少对应的 29 条 `... in Sources` 构建阶段引用。两类删除叠加后，`PBXFileReference`、group 条目、磁盘源文件都还在，唯独 build phase 不再引用它们，编译器因此看不到这些类型。

判据（不需要 Xcode 即可确认是「纯缺失」而非「分支分叉」）：

1. 把源分支工程文件与目标分支工程文件**排序后 comm**：源分支独有行 = 0，目标分支独有行 = 58（29 条构建定义 + 29 条 Sources 引用）。
2. **未排序 diff** 中源分支侧行数 = 0 → 没有任何重排或独有配置，目标文件内容就是源文件的超集。
3. 逐条按 `PBXFileReference` 的 `path`（注意源码根对齐，不要按文件名猜目录）检查文件实体，29 个全部存在。

## 有效恢复

从目标分支精确补回这 58 行，**不做整文件覆盖**：

- 用 `difflib.SequenceMatcher` 对两个文件逐行比对，只取 `insert` 类型的 opcode，把目标侧新增行插回源文件对应位置，并断言补完结果与目标文件完全一致。
- 补完 `git diff --stat` 应为 `N insertions, 0 deletions`；`plutil -lint` 通过。
- 用 xcodeproj gem 加载工程，确认生产文件进入逻辑 target、测试文件进入测试 target，两部分合计覆盖全部 29 个文件。
- 提交推送后，回读远端分支的工程文件，确认关键引用数恢复；MR head sha 更新，并确认新提交触发了新的流水线。

## 边界

- 补引用前必须逐个核实文件实体是否存在；若文件已被删除，补引用会引入幽灵引用，导致 `Build input files cannot be found` 这类另一种失败。
- 若源分支工程文件存在独有行（分支确实分叉过），不能整体替换成目标文件，只能补缺失块并保留源分支配置。
- 本地 worktree 没有安装依赖目录时无法端到端跑 `xcodebuild`；此时的验证边界是「工程结构校验 + 远端 CI 实测」，不要把结构校验当成端到端通过。
- 同一类反例见「Xcode UI 测试文件存在不代表已编入 target」：那篇是新增文件忘加 target membership，本篇是已有 membership 被提交误删，成因相反但检查手段相同。

## 证据

- 失败 job trace：SwiftEmitModule 阶段 `Cannot find type ...`，测试未开始即 `TEST FAILED`，退出码 65。
- 排序 comm：源分支独有 0 行、目标分支独有 58 行；未排序 diff 源分支侧 0 行。
- 结构验证：工程文件 lint OK；xcodeproj 显示两个 target 分别命中 18/29 与 11/29 个文件，无遗漏。
- 推送后回读：远端工程文件关键类型引用由 0 恢复为 5，MR head 更新为新提交，新流水线已创建。
