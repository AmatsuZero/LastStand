---
title: "Ktor 流式下载把失败 EOF 当成功：检查 ByteReadChannel.closedCause"
description: "Ktor 流式下载可能把带失败原因的 channel 关闭当作正常 EOF，造成截断文件误报成功。检查 `ByteReadChannel.closedCause` 并验证残文件清理，可保留传输错误。"
date: 2026-12-15T16:41:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["KotlinMultiplatform", "踩坑", "故障", "原创"]
---

KMP 文件下载需要逐块写入目标文件，避免先把大响应缓存在内存里。排查一次截断文件被报告为下载成功的问题时，边界落在 Ktor `ByteReadChannel` 的 EOF 与关闭原因语义。

## 现象（symptom）

流式读取循环以 `readAvailable()` 返回 `-1` 作为正常 EOF。若响应正文已经消费了部分字节，底层 channel 随后因传输错误关闭，旧循环仍可能正常退出并返回成功，留下内容不完整的文件。

## 已验证成因（verified cause）

项目锁定的 Ktor 3.5.1 源码中，`ByteReadChannel.readAvailable()` 在 channel 已关闭时返回 `-1`；接口同时公开 `closedCause`。因此，单看返回值无法区分正常 EOF 与带失败原因的关闭，调用方若把两种情况都当作正常结束，会吞掉正文传输失败。

## 有效恢复（effective recovery）

把重复的正文读取循环收敛到一个内部函数：每次读取后保留既有写入、进度与协程取消检查；遇到 `-1` 时先检查 `closedCause`，非空则抛出原关闭原因，只有正常关闭才完成读取。外层文件下载失败处理随后删除部分文件并回传错误。

回归测试分两层：用可控 `ByteChannel` 在消费一块数据后注入失败，断言读取函数传播异常；再走 iOS 文件下载入口，断言回调返回错误且目标残文件被删除。

## 边界（boundaries）

该判断适用于当前使用 Ktor 3.5.1 `ByteReadChannel` 的流式响应路径。正常 EOF 的 `closedCause` 为空；这项检查不能替代对声明长度、业务校验或文件格式完整性的单独验证。模拟 channel 测试证明了关闭原因传播，端到端入口测试证明了失败清理，但不等于真实网络故障注入或所有服务端行为验收。

## 证据（evidence）

Ktor 3.5.1 本机 sources jar 的接口定义和 `readAvailable()` 实现均与上述行为一致。Shared iOS Simulator Gradle 测试共 41 项通过、0 失败、0 错误、0 跳过，其中 `IosFileDownloadTest` 7 项通过；MR !180 对应 Pipeline 12755 通过，独立 agy Critical 审核为 0。
