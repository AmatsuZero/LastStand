---
title: "iOS 原始 HTTP async 门面的取消边界"
description: "iOS 原始 HTTP 请求迁到 KMP 传输时，Swift Task 与网络句柄各有生命周期。记录旧 async API 的回调合同、页面请求的显式取消，以及 401 共享刷新的所有权边界。"
date: 2026-12-11T10:39:42+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["Swift", "KotlinMultiplatform", "迁移", "踩坑", "构建", "原创"]
---

把 iOS 原始响应请求切换到 KMP HTTP 实现后，宿主仍需把结果从 callback 交给 Swift async/await。迁移验证发现，调用生命周期横跨 Swift Task、单次传输句柄和 token manager 的共享 401 刷新，问题位于宿主 async 门面与底层取消句柄的交接处。

## 现象（symptom）

`Task.cancel()` 更新 Swift task 的取消状态。callback-based transport 自己持有网络请求句柄，两者之间需要显式的取消传递。

现有 `requestRawDataAsync` 的合同是在网络 callback 完成后交付结果。页面所有者调用 `requestRawDataCancellableAsync`，页面退出时需要终止当前传输，并让等待中的 continuation 只完成一次。401 刷新与重试又引入一个所有权边界，单个请求的等待状态和 token manager 管理的共享刷新分别有各自的生命周期。

## 已验证成因

Swift Task 与底层网络请求句柄由不同层持有。Task 被取消时，callback transport 不会自动收到句柄的 `cancel()` 调用。

请求句柄在 `startRequest` 返回后才可交给桥接层，而传输可能同步完成，或在句柄附加时与取消竞争。每次 401 重试都会创建新的传输尝试，因此完成回调需要识别对应的 attempt，避免旧尝试影响当前 continuation。

共享 token 刷新由 manager 管理，多个请求可能等待同一个刷新结果。页面请求的取消只更新自己的 operation 状态，刷新 manager 继续向等待者交付结果。

## 有效恢复

为不同调用者定义明确的入口合同。`requestRawDataAsync` 在 callback 完成时返回结果。`requestRawDataCancellableAsync` 通过 `withTaskCancellationHandler` 将页面 Task 的取消传给当前传输句柄。

桥接状态按 attempt 保存唯一标识和可选取消闭包。取消先把 operation 标记完成并摘除当前句柄，再调用句柄的取消函数并恢复 continuation。完成回调核对 attempt 标识和 operation 状态，迟到或重复的回调不会再次恢复 continuation。刷新由 token manager 持有，刷新完成后 operation 仍有效才开始重试。

UHNetwork 与 Moya 请求句柄都适配为 `() -> Void` 取消闭包。这个轻量接口让桥接状态只管理传输取消动作，测试 double 也能直接记录取消次数。

## 边界与证据

适用范围是 `UGHttpService` 的原始响应 callback bridge，以及由页面拥有生命周期的读取请求。调用方应根据请求所有权选择对应入口，token manager 管理共享刷新生命周期。

`UGHttpRawDataCancellationTests` 有 11 个用例，覆盖进入前取消、传输中取消、句柄晚附加、401 刷新等待、重试取消、同步完成和重复回调。取消与完成竞争用例重复执行 80 轮。合并请求流水线在模拟器宿主测试中 1,731 项通过、12 项跳过、0 项失败。

本组证据来自模拟器测试与 CI。设备业务验收按目标页面和登录环境单独执行。

## 回调门面的登出收尾

后续迁移通知配置的 typed callback 时，独立审查在候选实现中发现另一个终态边界。登出观察者先向上交付 `tokenExpired`，随后清空 operation 保存的取消闭包。底层 KMP 请求仍在运行，调用者之后再取消句柄也无法触达该请求。问题在合入前通过测试复现，断言期望取消一次，实际记录为零次。

已确认的成因是完成回调和停止传输使用了不同的收尾选项。普通成功完成会释放句柄；登出需要先在同一同步边界把 operation 标记结束、摘除观察者与当前句柄，再调用该句柄的取消动作。同步取消可能立即触发底层 completion，完成标记必须先可见，避免重复交付。

修复让登出进入会取消当前传输的收尾路径。新增回归在请求挂起时发送登出通知，核对上层只收到一次 `tokenExpired`、底层只取消一次，并继续投递迟到成功响应确认没有二次回调。该用例修改前失败，修复后通过。

同步完成还需要按 attempt 记录取消对象。如果旧请求同步返回过期、立即进入重试，又在重试启动中发生登出，全局 `cancelled` 标记会让旧请求晚返回的句柄也被取消。回归记录到取消顺序为 `[1, 0]`，预期为当前重试的 `[1]`。改为记录被取消的 attempt 标识后，晚返回句柄只在标识匹配时执行取消。

最终完整传输回归为 111 项通过、0 失败、0 跳过，其中本批新增 19 项覆盖通知配置读取与保存、回调队列、刷新头、同步重试和取消边界。宿主全量模拟器测试为 1,760 项通过、12 项跳过、0 项失败。

这组证据来自注入传输的宿主模拟器测试。登出清理只拥有当前业务请求的传输句柄，共享 token 刷新的生命周期继续由 manager 管理。通知设置页面的真实设备业务验收仍需单独执行。

## 小结

callback-based 网络库接入 Swift async/await 时，`Task` 与传输句柄的生命周期要有明确的交接点。沿用既有回调合同、为请求所有者提供显式取消入口，并把共享刷新交给独立 manager，可以让取消、重试和多请求等待各自遵循清楚的所有权。
