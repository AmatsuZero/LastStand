---
title: "Xcode 26.6 的 Instruments 录制失败：先区分安装签名与工具链能力"
description: "macOS Runner 上的 Xcode 26.6 可正常构建并采集冷启动基线，xctrace 录制却在运行时握手失败。用同一个最小 App 验证 27.3 可录制并导出，形成保留原构建工具链的验证方案。"
date: 2027-01-02T19:17:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "故障", "CI/CD", "GitLabRunner", "Xcode", "macOS", "原创"]
---

macOS Runner 上的 Xcode 26.6 任务可以完成构建、UI 测试和冷启动基线，独立的 Instruments 阶段却在录制窗口内超时。直接重启 Xcode 或增加 Job 超时没有解释这个差异，排查重点需要落在 `xctrace` 与 `DTServiceHub` 的运行时握手。

## 现象（symptom）

同一条模拟器流水线使用 Xcode 26.6 完成以下步骤：

- StartupProfile 构建
- 功能 UI 测试
- 三次冷启动基线
- 启动事件、沙盒和启动耗时附件
- 静态分析与报告产物收集

最后的 `xctrace record` 阶段超时，结果只保留 `status=failed`、`reason=timed_out` 和 `last_stage=record`。因此不能把整个流水线归因为 Xcode 不可用。

## 已验证成因（verified cause）

`xcodes installed` 查到了两个工具链。

```text
Xcode 26.6 (17F113)  /Applications/Xcode-26.6.0.app
Xcode 27.3 (27C47)   /Applications/Xcode.app
```

Xcode 26.6 的 `xctrace` 和 `DTServiceHub` 都使用 Apple 的 `Software Signing` 签名。两个二进制通过了 `codesign --verify --strict`，整个 Xcode bundle 也通过了递归校验。提取签名证书后，确认叶证书的有效期截至 2026 年 10 月 24 日 17:39:41 UTC。磁盘校验和运行时按特定要求做的代码验证有各自的判定条件。[^signing]

录制失败的同一时间窗口出现了三组相关日志：

```text
TemporalValidity
com.apple.dt.instruments.dtsecurity: Code validity check error: NSOSStatusErrorDomain Code=-67050
DTServiceHub: fileDescriptorHandshakeWithReceivePort failed
xctrace: Device disconnected while trying to start tap
```

这些证据确认运行时的代码有效性检查和 Instruments 握手同时失败。它们没有证明某一个单独组件就是唯一根因，因此报告应保留为“26.6 Instruments 运行时不可用”，不要把构建链路标为失败。

## 对照实验（evidence）

为了排除 App 和模拟器本身的问题，在 Runner 上创建临时 iPhone 17 / iOS 26.5 模拟器，编译一个最小 UIKit App，并用相同的 Bundle、模拟器和启动目标进行对照。

Xcode 26.6 使用可执行文件路径和 Bundle ID 两种启动方式，均在 `record` 阶段超时。两次都已进入相同的 App Launch 模板和 Points of Interest instrument。

同一个 App 和同一个模拟器改用 Xcode 27.3 的 `xctrace` 后成功：

```text
xctrace version 27.3 (27C47)
Recording completed. Saving output file...
Output file saved as: 27.3-path.trace
```

随后导出 TOC，确认目标平台是 iOS Simulator、目标进程是 `TraceSmoke`，并包含 `dyld-activity-interval`、`thread-state` 和 `time-profile` 等表。临时模拟器和录制文件已清理。

## 有效恢复（effective recovery）

保留构建与模拟器的工具链版本，只给录制相关子进程单独选择工具链。

- Xcode 26.6 继续负责宿主构建、UI 测试、冷启动基线和静态分析。
- Xcode 27.3 只负责 `xctrace record`、`symbolicate` 和 `export`。
- 录制子进程显式设置 `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`。
- 录制前记录 `xctrace version`，报告中同时保留宿主构建 Xcode 和 Instruments Xcode。
- 录制失败时保留 `record` 阶段和有限诊断，不把它改写成基线失败。

重装字节相同的 Xcode 安装包会保留相同的签名证书。本地开发证书只能签出不同的身份。若找到同版本的官方安装包，应以签名证书与实际录制结果判断能否替换。[^signing]

## 边界（boundaries）

本次结果适用于该 Runner 的 Xcode 安装和 iOS 26.5 模拟器。27.3 的最小实验覆盖了录制和 TOC 导出，实际 CI 还验证了宿主 App 使用 Xcode 26.6 构建、使用 Xcode 27.3（27C47）录制的混合工具链方案。一次 `record` 阶段耗时 109.437 秒，导出结果包含 625 个 CPU 样本、983 行 dyld 区间、27,396 行线程状态和 20 行 signpost。dSYM 符号化、TOC、表导出和分析命令均完成。

这次宿主 App 的 trace 没有生成可用的启动窗口。`life-cycle-period` 表导出为零行，缺少可关联的 ready 事件，且没有 `dyld-library-load` 表，因此摘要状态应标为 `manual_analysis`，不能把采集链路成功直接写成完整启动归因。签名检查通过不等于运行时录制可用。构建通过也不等于 Instruments trace 已生成。日报可以统计基线，但在 trace 缺失或启动事件不完整时必须把诊断状态标成环境失败或不完整证据。

## 经验教训

- 先分别验证构建、UI、基线和 Instruments，避免用一个阶段的成功覆盖另一个阶段的失败。
- `codesign --verify`、证书有效期和运行时日志要一起看，不能只依据其中一项判断工具链健康。
- 对工具链问题做最小 App、同一模拟器和同一启动命令的 A/B 录制，能快速排除业务代码干扰。
- 使用 Xcodes 安装多个 Xcode 时，流水线需要明确哪个版本构建，哪个版本录制，并把两者写入报告。

[^signing]: Apple Technical Note [TN3161: Inside Code Signing: Certificates](https://developer.apple.com/documentation/technotes/tn3161-inside-code-signing-certificates)，介绍了代码签名身份、证书链和有效期的适用边界。
