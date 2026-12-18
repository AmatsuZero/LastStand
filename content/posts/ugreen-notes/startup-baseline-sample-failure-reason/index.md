---
title: "启动基线只显示 execution_failed：样本失败原因没有汇总到 run.json"
description: "启动基线样本失败时，错误码原本只写入样本 manifest，daily 编排器读取 run.json 顶层字段后只报 execution_failed；将首个失败码汇总到 run.json，并用跨层回归测试验证。"
date: 2026-12-18T10:01:01+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["CI/CD", "踩坑", "故障"]
---

一次模拟器启动基线中，UI 功能测试已通过，但三个启动样本都因状态审计失败。样本详情保留了具体错误，daily 状态却只显示通用的 `execution_failed`，排查结果被编排层丢失。

## 现象（symptom）

启动报告中的每个样本都有 `unresolved_state_scope`，说明首页 readiness 和导航检查已通过，失败点是启动状态审计。外层 `daily-status.json` 的 baseline 分支却标记为 `execution_failed`，无法直接看出应检查哪项状态。

## 已验证成因（verified cause）

`measure_run` 把失败码写进每个样本的 `manifest.json`，但结束时只更新 `run.json` 的采样阶段状态，没有把样本失败码放到 `run.json` 顶层。daily 编排器的 `_reason` 只读取 `run.json.failure`，找不到字段就回退成 `execution_failed`。

所以样本本身已准确记录失败；丢失发生在样本报告汇总到 daily 状态的边界。

## 有效恢复（effective recovery）

采样完成后，将第一个失败样本的受控失败码写入 `run.json.failure`。各样本 manifest 继续保存自己的完整原因，JUnit 也继续逐个样本报告失败；顶层字段只负责让 daily 编排器给出可读的首要原因。

回归测试先运行真实 `measure_run` 产生样本失败，再调用 daily 的原因解析函数，断言 `unresolved_state_scope` 从样本一路传到 daily 状态。修改前测试得到 `execution_failed`，修改后得到实际原因。

## 边界（boundaries）

这项修复只改进失败原因传递，不会改变启动是否通过，也不会掩盖样本失败。多个样本出现不同错误时，顶层字段只展示第一个；需要比较全部失败时，仍以样本 manifest 和 JUnit 为准。

它也不负责修复设备平台映射。若样本因 fixture 字段或产品路由而失败，应依据请求计数、原始响应和 mapper 输入继续查根因。

## 证据（evidence）

旧模拟器运行的三个样本都出现 `kmp_iot_configuration_request=3`，RTCX register 与 private-service 计数为零；样本失败原因为 `unresolved_state_scope`，daily baseline 却降级为 `execution_failed`。根因调查另确认 fixture 缺少 `productPlatform`，使型号兜底把设备路由到 UGIOT。补齐场景需要的显式平台后，三个新样本均通过，IoT 配置请求计数为零。

新增跨层回归测试按 TDD 先在旧实现下失败。`make test-py MEMBER=ios-ci` 随后通过 979 项，跳过 1 项；其中 12 条 Python 标准库归档提醒来自既有 JDK 测试，没有失败用例。

## 经验教训

- 样本错误码已存在，不代表外层 daily 状态会自动继承它；应沿着 manifest、run summary、daily status 各边界确认字段是否传播。
- 业务原因与报告原因分开判断。先用样本的请求计数和状态审计找业务路径，再修复汇总层的信息丢失。
- 用跨层测试验证最终消费者看到的原因，单测只断言样本 manifest 会漏掉编排器的读取契约。
