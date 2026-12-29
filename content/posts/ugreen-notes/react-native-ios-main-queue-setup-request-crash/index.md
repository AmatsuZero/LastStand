---
title: "React Native iOS 网络桥在后台调用宿主安装器崩溃"
description: "设备设置页触发 React Native 网络请求时，后台线程调用宿主安装器并命中 Swift 主线程断言。把 KMP 安装留在 App 启动阶段后，请求可直接读取已安装的客户端，并保留立即取消的顺序。"
date: 2026-12-29T20:11:47+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["iOS", "ReactNative", "KotlinMultiplatform", "踩坑", "故障", "原创"]
---

设备设置页通过 React Native 调用 iOS 网络桥，网络桥再把请求交给 Kotlin Multiplatform（KMP）。一次宿主初始化调整后，原先正常的请求开始在发送前闪退。

## 现象与成因

崩溃堆栈从 React Native 导出的 `request` 进入 Swift 请求处理，随后在宿主安装器的主线程断言处中止。安装器先断言，再判断是否已安装，所以 App 已经完成安装，后台线程重复调用时仍会崩溃。

`requiresMainQueueSetup` 声明原生模块的初始化需要主队列。导出的普通异步方法有独立的执行队列约定，这条启动声明不会把方法调用切到主队列。[^rn-ios-threading]

## 修复与边界

App 启动在主线程同步安装 KMP，根页面出现前也会确认安装。网络桥因此可以直接读取已发布的客户端。客户端缺失时，桥接层返回原有的传输不可用错误。

请求登记仍在原队列发生。若把整条请求异步派发到主队列，紧跟在请求后的取消可能先检查登记表，从而错过尚未登记的请求。需要主线程的页面会话处理继续在自己的入口切换队列。

## 验证

隔离 Swift 复现使用实际请求处理代码，替换了宿主安装器和 KMP 传输接线。测试先在主线程安装，再从工作线程提交请求。旧代码以主线程断言退出。改后有三项通过，分别覆盖后台请求继续处理、立即取消只回调一次、缺失客户端返回错误。真实设备设置页仍需走一次原操作路径。

## 小结

启动负责发布可用依赖，请求只消费已发布的依赖。定位这类崩溃时，从断言回溯到原生方法的进入队列，并检查线程断言是否排在幂等判断之前。

[^rn-ios-threading]: React Native 官方文档的 [iOS Legacy Native Modules](https://reactnative.dev/docs/legacy/native-modules-ios)，参见 Exporting Constants 和 Threading。
