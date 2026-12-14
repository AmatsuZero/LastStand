---
title: "iOS workspace 中的 XCTest 目标必须选对 scheme"
description: "在 iOS workspace 里，App scheme 和 XCTest scheme 可能分开。测试命令选错 scheme 会在用例发现前退出；先列出 workspace schemes，再确认目标 test bundle 对应的 scheme，避免把配置错误当成测试结果。"
date: 2026-12-14T12:19:35+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["Xcode", "构建", "踩坑"]
---

iOS workspace 可能同时包含 App scheme 与独立的 XCTest scheme。若把测试 target 路径传给不包含它的 App scheme，\`xcodebuild\` 会在测试用例发现前退出；应先检查当前 workspace 的 scheme 清单。

## 现象

针对宿主测试 target 执行定向测试时，命令选用了 \`UgreenHome\` scheme，并通过 \`-only-testing:UgreenHomeTests/...\` 指定测试。Xcode 报告 \`UgreenHome\` scheme 不包含 \`UgreenHomeTests\`，测试没有开始。

## 已验证成因

当前 workspace 的 scheme 清单分别包含 \`UgreenHome\` 和 \`UgreenHomeTests\`。它们是不同的 scheme；测试 target 名称出现在 \`-only-testing\` 中，不会自动把 App scheme 转换成测试 scheme。

## 有效恢复

先在实际测试使用的 workspace 中列出 scheme：

\`\`\`bash
xcodebuild -list -workspace iot/UgreenHome.xcworkspace
\`\`\`

选择包含目标测试 bundle 的 scheme，再执行测试。例如：

\`\`\`bash
xcodebuild test \\
  -workspace iot/UgreenHome.xcworkspace \\
  -scheme UgreenHomeTests \\
  -destination 'platform=iOS Simulator,id=<simulator-udid>' \\
  -only-testing:UgreenHomeTests/UGAppSystemAPIUpgradeTransportTests
\`\`\`

若 scheme 列表与预期不符，先核对 workspace 路径和该 scheme 的 Test Action，不要通过重复运行同一命令来判断测试是否通过。

## 边界

scheme 选择正确只表示测试能够启动，不代表用例通过。必须继续检查 \`xcodebuild\` 退出码和 \`.xcresult\` 中的实际测试数量、失败与跳过。scheme 名称由项目定义，其他 workspace 不能照搬这里的名称。

## 证据

本次 workspace 枚举同时列出了 \`UgreenHome\` 与 \`UgreenHomeTests\`。使用测试 scheme 的 XCTest 结果记录为 \`UgreenHomeTests\` 的 \`Test Scheme Action\`，并实际启动了 4 个定向用例；这些用例因当前路由缺口而失败，证明测试已进入执行阶段，但不构成通过证据。
