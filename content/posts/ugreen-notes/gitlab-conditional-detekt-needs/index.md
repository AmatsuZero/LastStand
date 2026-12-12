---
title: "GitLab CI 只改 Swift 时缺少 Detekt 作业"
description: "项目接入多语言评审时，强制依赖仅对 Kotlin 触发的 Detekt，导致纯 Swift 改动无法创建作业。追溯引入历史，再用 CI Lint 和真实流水线验证可选依赖与触发规则修复。"
date: 2026-12-12T13:23:44+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["GitLab", "CI/CD", "构建", "故障", "原创"]
---

一次回环测试只修改了 Swift 探针和 Python 服务端，合并请求的流水线创建后立即失败，作业列表为空。之前改 Kotlin 的请求可以进入评审，差异出现在 GitLab 创建作业依赖图时。

## 现象

流水线 API 的 `yaml_errors` 为空，也没有可供查看的 Runner 日志。用原分支与目标分支的实际差异模拟触发条件，CI Lint 报出两个评审作业都需要一个未创建的 `detekt` 作业。

## 已验证成因

合并模板后，代码评审和复杂度摘要都对 Swift、Objective-C 及 Kotlin 文件生效。项目里的 `detekt` 只匹配 `.kt` 和 `.kts`。两个下游作业都声明了 `needs: [detekt]`。只有 Swift 命中评审规则时，GitLab 在调度前就遇到缺失的依赖。

Git 历史显示，2026 年 10 月 29 日创建、10 月 30 日合入的首次接入提交，就同时加入了只匹配 Kotlin 的 Detekt 和强制依赖它的 `ai_code_review`。评审模板原有的 Swift 与 Objective-C 规则被继承下来，接入方没有同步处理依赖缺席的情况。包含 Kotlin 改动的合并请求会同时创建两个作业，因此能够正常运行。

2026 年 11 月 3 日接入复杂度汇总时，项目又将模板原本带 `optional: true` 的依赖列表覆盖为 `needs: [detekt]`，同时继承多语言触发规则，增加了第二处缺失依赖。两处问题均来自项目的模板接入配置，修复时应分别核对继承的规则和覆盖后的依赖。

## 有效恢复

先核实下游对报告的实际处理。通用代码评审能在缺少报告时继续检查源码，可以将该依赖标为可选。复杂度摘要必须读取报告，因此直接复用生成报告的规则。以下片段只展示依赖关系。

```yaml
detekt:
  rules: &detekt_rules
    - if: '$CI_PIPELINE_SOURCE == "merge_request_event"'
      changes: ["**/*.kt", "**/*.kts"]

ai_code_review:
  needs:
    - job: detekt
      optional: true

post_complexity_summary:
  needs: [detekt]
  rules: *detekt_rules
```

`optional: true` 允许上游作业缺席。上游存在时，下游仍按 `needs` 等待它。上游运行失败是否阻断流水线由失败策略控制，修改 `allow_failure` 无法补齐创建阶段缺少的作业。

## 边界与证据

用 GitLab CI Lint 取得展开后的 YAML，提取三个作业的阶段、规则和依赖。为了使用分支 dry-run，将事件条件映射为推送，并用 `changes:compare_to` 指定实际基准，执行脚本替换为 `true`。

| 变更样本 | 配置 | 三个作业的模拟结果 |
| --- | --- | --- |
| Swift 与 Python | 原配置 | 两处缺少 `detekt`，依赖图无效 |
| Swift 与 Python | 修复后 | 仅通用评审，依赖图有效 |
| 包含 Kotlin | 修复后 | 三个作业齐全，依赖图有效 |

模拟覆盖了所选作业的创建条件与依赖关系。修复合入后，将目标分支正常合并回只改 Swift 与 Python 的测试分支。真实 MR 流水线成功创建并执行了通用评审和 SAST，两项均通过，Detekt 与复杂度摘要按文件规则没有创建。该分支的 iOS 模拟器回环同时通过 51 项观察。

## 小结

排查零作业失败时，核对模板展开后每个下游作业命中的文件类型。需要报告的作业与报告生产者共享条件，可以独立运行的作业显式允许报告缺席。
