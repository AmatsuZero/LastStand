---
title: "Android 云真机：CLI 能列出 Pixel，为什么不能预约？"
date: 2026-11-28T22:03:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "故障", "Android", "ADB"]
---

同一 Firebase Spark 项目之前在 Android Studio 预约并归还过 Pixel 9a。换用官方 Android CLI 1.1.16919734 后，Google 登录成功，机型目录也列出 `tegu/35`，但查看项目预约就收到 `PERMISSION_DENIED`。这时换机型、升级手机或重复登录，都没有针对报错所在的环节。

## 先区分机型目录和项目就绪状态

`android device remote projects --all` 会把尚不能用于串流的项目及原因也列出来。本次目标行是 `API Enabled: No / Permissions: Yes / Billing: No`。具体提示是 `Missing APIs: devicestreaming.googleapis.com`、`Billing: Disabled`。指定同一项目运行下列两个只读命令，前者列出机型，后者报 Device Streaming API 尚未使用或未启用：

```sh
android device remote --project="$PROJECT_ID" models
android device remote --project="$PROJECT_ID" list
```

目录证明服务认识这个型号；它没有检查免费分钟、实时库存或这个项目的预约资格。项目预约列表查询被拒绝，也不能解释为“列表为空”。[Google Cloud 的快速开始](https://docs.cloud.google.com/developer-device-platform/quickstart)把启用计费列为前提，和这次 CLI 就绪检查相符。此次没有尝试启用 API 或修改计费，不能据此断言只改其中一项就能修复。

## 只用免费额度时的路径

[Android Studio 的串流指南](https://developer.android.com/studio/run/android-device-streaming)说明，Spark 项目可以在免费额度内试用；[Firebase 配额页](https://firebase.google.com/docs/test-lab/usage-quotas-pricing)将其列为每项目每月 30 分钟。原项目已验证过的路径是：在 Studio 的 Device Manager 核对项目和当次余量，预约后用官方 ADB 驱动探针，取回结果后在 Studio 选择 **Return and Erase Device**。单纯断开 ADB 不证明已经归还。

没有核到当前余量就不要记作零，也不要把上次看到的数字当作本次余额。此例只确认了这版 CLI 在这个项目里的前置条件；不意味着所有项目都需要付费使用 Android Studio，也没有证明已有 CLI 预约或产生了费用。
