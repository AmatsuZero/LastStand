---
title: "iOS 原始 HTTP async 门面的取消边界"
description: "iOS 原始 HTTP 迁到 KMP 后，Swift Task 与传输句柄各有生命周期。记录 callback 终态、页面请求取消、401 共享刷新和回调队列边界。"
date: 2026-12-12T21:19:52+08:00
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

## Raw PUT completion 的线程约定

UHNetwork 0.3.0 的 Swift `sendRawPut` 将 completion 直接交给 Shared。Shared 1.12.0.rc23 的 `startIosRawPut` 复用 `startIosRawBytes` 的交换逻辑，公开合同明确 completion 可能运行在线程未指定的上下文。Kotlin 实现以 `Dispatchers.IO` 启动协程，但调用方应依赖公开合同，不绑定当前 dispatcher 的线程行为。

宿主服务需要特定回调队列时，应在 Swift 门面明确切换。`UGUserService.uploadFileToSignedUrl` 在 completion 前切到主队列，`UGHttpService.uploadFile` 和 `UGSystemFileUploadService.uploadPartToURL` 保留直接回调。迁移审查应按每个门面已有的队列合同逐一核对。需要业务取消时，应保留返回的 `UHNetworkCall` 并由请求所有者调用取消。

这条边界由 Shared `ios/1.12.0.rc23` 的 API 注释与实现确认。宿主模拟器 XCTest 为 1,870 项通过、12 项跳过、0 项失败，改动入口未增加线程保证。

## Multipart 上传的失败终态

把 `UGHttpService.uploadFile` 的 multipart 传输接到 UHNetwork 时，URL 解析失败分支只有日志和 `return`，没有调用 completion。调用方若在等待回调，错误输入会让这次操作一直 pending。

URL 无效时应通过原有 completion 返回 `.invalidURL`。锁定的 `Moya-static-bin 15.0.0.3` 模块接口显示 provider 的 `callbackQueue` 默认是 `nil`。Moya 15.0.0 上游源码说明，这会使用 Alamofire 默认回调队列，也就是主队列。旧上传调用未指定回调队列，因此 completion 在主队列执行。[^moya-callback]

UHNetwork 的 `sendMultipart` 不提供回调队列参数，也没有指定回调线程。为了保留 `UGHttpService.uploadFile` facade 的主线程 completion 合同，适配层在交付结果前显式切到主队列。需要使用其他队列的业务应在自己的边界另行调度。

回归用 XCTest expectation 设置超时并校验只完成一次，避免无效 URL 再次漏回调时测试本身无限等待。异步 transport 传回的请求快照通过锁保护读写，测试也断言 facade completion 在主线程执行。

验证证据为 `UGHttpMultipartUploadTests` 在 iPhone 18 Pro Max 模拟器上的 5 项通过、0 失败。代码检查也确认 UHNetwork request 的 headers、fields、文件信息和 20 秒 idle timeout 被原样构建。

[^moya-callback]: [Moya 15.0.0 的 callbackQueue 默认行为](https://github.com/Moya/Moya/blob/15.0.0/Sources/Moya/MoyaProvider.swift#L80-L89)

## 小结

callback-based 网络库接入 Swift async/await 时，`Task` 与传输句柄的生命周期要有明确的交接点。沿用既有回调合同、为请求所有者提供显式取消入口，并把共享刷新交给独立 manager，可以让取消、重试和多请求等待各自遵循清楚的所有权。
