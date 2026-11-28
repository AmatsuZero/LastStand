---
title: "Android 云真机探针回读超时：先找同一次运行的结果，再判断超分能力"
date: 2026-11-28T19:18:36+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "故障", "debug", "Android", "ADB"]
---

## 现象

在 Android Device Streaming 的 Pixel 9a 上验证 Google Media Enhancement 时，APK 已安装，Activity 已启动，主机脚本却返回 `ERROR`。此时直接换手机、升级系统或重跑，都可能丢掉最有用的证据。

## 已验证成因

异常发生在主机用 `adb exec-out` 读取结果文件的环节：单次读取超过脚本设定的 5 秒，脚本就退出。随后从手机读回了原运行编号的完整 JSON。可以确定主机把**回读超时**记成了整次运行错误；没有证据定位这 5 秒具体花在网络、隧道还是设备调度上。

## 有效恢复

先保存主机错误，保留活动预约。对同一个 ADB serial、同一个测试包、同一个 runId，从调试包的私有目录补读。不要再次启动 Activity：重新启动得到的结果无法证明上一次发生了什么。

```sh
adb -s "$SERIAL" shell run-as "$PROBE_PACKAGE" cat "files/sr-google/$RUN_ID.json"
```

这条路径是该探针的约定，其他应用按其真实落盘位置替换。检查 JSON 的 `runId`、请求尺寸、`state` 和 `detail`，同时保留原主机回执。保存后在 Device Manager 的预约行选择 **Return and Erase Device**。本次单点 **Disconnect** 后仍显示预约到期时间和 **Connect**；真正归还后，活动预约行消失，机型目录恢复 **Acquire**。

## 边界与证据

本次为 Android 15 / API 35、Google Play services 26.44.32、增强 SDK `16.0.0-beta09`。在 1920×1080 请求中，探针先检查设备支持，再查模块是否安装。同一 runId 补读得到 `MODULE_NOT_READY`，详情为 `The enhancement module is not installed.` 这是测试应用定义的状态名。它说明该次设备检查通过、模块未就绪；它不说明型号不受支持，也不能说明模块能安装、视频画面已增强，或额度已经退回。

证据链分别是：主机错误里的回读命令及超时值、设备文件里匹配的 runId 与尺寸、归还前后可区分的预约状态。本文不收录账号、工程名、真实运行编号和设备连接地址。参见 [Android Device Streaming](https://developer.android.com/studio/run/android-device-streaming) 与 [Google 媒体增强接入指南](https://developer.android.com/media/ai-enhancement/get-started)。
