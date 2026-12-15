---
title: "KMP iOS 文件下载：重定向、大小限制与临时文件边界"
description: "iOS 宿主迁移 Shared 流式下载时，生成头文件明确了重定向、写入上限与取消清理合同。把总超时、状态码和文件完整性校验留在宿主，才能保留原请求行为。"
date: 2026-12-16T00:29:04+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["KotlinMultiplatform", "踩坑", "迁移", "原创"]
---

iOS 宿主将远程媒体下载迁到 Shared 的 file-backed API 时，需要确认重定向、大小上限和取消后的残文件行为。当前结论来自宿主锁定的 Shared iOS RC 导出头与定向 XCTest，适用边界在共享传输和宿主生命周期适配之间。

## 现象（symptom）

旧宿主用 ephemeral `URLSession` 下载安装引导媒体，并拒绝重定向、限制空闲与总时长、校验 2xx 响应后再读取数据。切换到 KMP 后，若只看到方法名包含 “download” 就假设这些语义都由共享库处理，可能遗漏重定向、总超时或 HTTP 响应文件的清理。

## 已验证成因（verified cause）

宿主锁定的 Shared `ios/1.12.0.rc32` XCFramework 导出 `startIosRawFileDownload`，并提供带 `maximumBytes` 的重载。生成的 iOS 头文件说明：请求不会跟随重定向；响应正文在超过上限前停止写入；取消或传输失败会关闭并删除部分文件；完整 HTTP 响应会留下文件，由调用方继续校验或移动。

该 API 暴露 idle timeout，但没有资源总时限参数。因此，旧请求的总超时仍需由宿主适配器独立维护。完整 HTTP 响应与传输失败是两个不同的清理边界：非 2xx、文件长度不一致等业务校验失败，需要由宿主删除已完成响应留下的临时文件。

## 进度回调测试边界

`NSURLProtocol` 测试替身分别发送两段正文时，`NSURLSession` 数据代理可能把它们合并为一次进度回调。因此，fixture 发送的块数不代表进度回调次数，也不应把每个模拟块都写成固定的回调断言。测试应验证已报告字节数单调递增、最终值等于收到的总字节数，并单独校验落盘正文；这不能推导真实网络的回调频率。

要验证 `NSURLSession` 的重定向委托，`NSURLProtocol` fixture 需要通过 `URLProtocol(_:wasRedirectedTo:redirectResponse:)` 通知 URL Loading System 新请求。只调用 `didReceiveResponse` 并返回状态码 302，覆盖的是把原始重定向响应交给调用方，不能证明下载跟随了跳转。模拟器测试分别保留原始 302 用例和 opt-in 跟随用例，并检查最终路径、响应头及文件内容。

跟随重定向时，调用方提供的请求头应在跨 origin 跳转后移除，避免把授权信息发送给另一个主机。只克隆 `NSMutableURLRequest` 后给 `allHTTPHeaderFields` 赋过滤后的字典并不会删除 clone 中已有的头；需要对每个调用方头显式调用 `setValue(nil, forHTTPHeaderField:)`。fixture 应同时验证跨 origin 时 `Authorization` 和自定义 token 消失、同 origin 时仍保留。

## 有效恢复（effective recovery）

在宿主适配器中生成唯一临时路径，把既有 idle timeout 和最大字节数传入 Shared；另设总时限，到期时取消共享请求并删除临时文件。收到完成回调后，在后台队列验证响应为 2xx、实际文件长度与 Shared 回报的字节数一致，再读取文件数据；无论校验或读取成功与否，都删除临时文件，并将业务 completion 派发到主队列。

视图停用、会话失效或释放时取消下载。定向测试覆盖精确字节回传、重定向拒绝、超限、传输错误清理、超时、取消迟到回调、启动期间取消以及 loader 释放。

## 边界（boundaries）

以上行为对应 `ios/1.12.0.rc32` 的公开 iOS 导出合同；升级或更换 XCFramework 时，应重新核对实际导出头和宿主编译结果。模拟器定向 XCTest 使用可控传输 stub，能验证宿主适配器状态机，但不能替代真实 CDN 响应、弱网中断、真机内存测量或服务端重定向策略验收。

## 证据（evidence）

检查了 Shared `ios/1.12.0.rc32` 的 arm64 与 simulator `UgreenHomeShared.h` 导出头，确认下载方法签名、上限重载和文件清理说明。宿主使用 iPhone Air / iOS 26.0 模拟器运行 `UgreenHomeTests/OnboardingMediaLoaderTests`，8 项通过、0 失败、0 跳过；结果保存在 `/tmp/uhnetwork-onboarding-media-final2-20261216.xcresult`。agy `gemini-4-neon-high` Critical 审核未发现 Critical；真实网络与真机行为未测。

Shared NSURLSession transport fixture 以 `ab` 与 `cde` 两段正文验证进度，完整 core-net 模拟器任务 57 项通过、0 失败、0 跳过。断言校验进度单调并最终报告 5/5，且落盘正文精确为 `abcde`。重定向 fixture 通过 `wasRedirectedToRequest:redirectResponse:` 触发 URLSession delegate 路径；原始 302、opt-in 跟随、同源认证头保留、跨 origin 认证头剔除均有覆盖，下载 transport 类 5 项通过。

## 小结

Shared 文件下载负责流式落盘、字节上限和传输取消清理；宿主仍需保留总超时、HTTP 状态与文件完整性校验，并在业务拒绝或处理结束后清理已完成响应文件。迁移前后应按这条边界逐项对照实际请求合同。
