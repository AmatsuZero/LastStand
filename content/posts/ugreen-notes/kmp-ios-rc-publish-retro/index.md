---
title: "KMP iOS 发布 tag 的一波三折：从误判网络到 Nexus 容量上限"
description: "一次 KMP 共享库 iOS 二进制 pod 发布，从 rc13 连续失败到 rc14 编译通过却卡在上传，复盘多次把根因判反的过程，并沉淀可复用的判据。"
date: 2026-12-10T14:30:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "故障", "构建", "CI/CD", "KotlinMultiplatform", "CocoaPods", "Gradle", "Nexus"]
---

KMP 共享库的 iOS 二进制 pod，由一条独立发布流水线负责：给集成分支打 `ios/*` 的 rc tag → 触发发布作业（真机 + 模拟器双 slice 并发构建 XCFramework、生成二进制 Podspec、上传制品仓）→ 推送 Podspec 到私有 Specs。主工程只有在这条流水线成功后，才能把依赖升到对应版本。

这次为了让一个依赖交付方式调整（把内部 MQTT SDK 从 vendor 二进制改为 CocoaPods 依赖）落地，需要打一个新 rc tag。从 rc13 连续失败到 rc14 编译通过却卡在上传，前后踩了一串坑，而且**多次把根因判反**。本文按事件顺序复盘，并把可复用的判据抽出来。

## 一、先认清失败发生在哪一步

发布作业每一步都会打印 `CI_TIMING step=<name> seconds=N exit_code=X`；双 slice 还会各打印一行 `CI_IOS_SLICE slice=<device|simulator> wall_s=N exit_code=X`，任一 slice 非零整个作业就失败。

**判据**：定位失败先看这两类汇总行，锁定失败步骤，再看该步骤内的具体报错。不要被前面几十分钟的 `BUILD SUCCESSFUL` 或后面的网络报错带偏。

第一波里日志有明显的 `connection reset by peer` / `EOF`，第一反应是「网络抖动，retry 就好」。取证后发现：连续 6 次失败里 5 次是**同一组确定性编译错误**，只有 1 次疑似网络；那些连接重置出现在失败作业的上报产物阶段（`upload_artifacts_on_failure`），是失败**结果**不是原因。确定性失败 retry 无用。

## 二、坑 1：模拟器 slice 的 `module 'ugmqttsdk' not found`

- **现象**：`:ugiot-appsdk:cinteropUgmqttsdkIosSimulatorArm64` 报 clang `fatal error: module 'ugmqttsdk' not found`。
- **误导性线索**：xcodebuild 的 `ARCHS = arm64 x86_64`，而该 xcframework 只有 `ios-arm64` 与 `ios-arm64-simulator` 两个 slice，看起来像「缺 x86_64 slice」。
- **第一次误判**：要补 x86_64 slice。使用者当场反驳：「我们本来就不需要 x86，为什么需要 x86」。
- **已验证成因（因果正好说反）**：`arm64 x86_64` 是 KMP synthetic 工程的 Podfile **没有排除 x86_64** 造成的。宿主主工程的 pbxproj 明确写了 `EXCLUDED_ARCHS[sdk=iphonesimulator*] = x86_64`，但 synthetic Podfile 的 `post_install` 没有这条。于是 CocoaPods 的 `[CP] Copy XCFrameworks` 按双架构去找匹配 slice，找不到 → 中间产物目录为空 → cinterop 找不到 modulemap → clang 报错。真机 slice 走 `generic/platform=iOS` 只需 arm64，能匹配到 slice，所以只在模拟器侧发作。
- **有效恢复**：在 `podGenIos` 的 `doLast` 注入模板里（**不要**直接改生成的 Podfile，会被重写覆盖）给目标 target 加 `EXCLUDED_ARCHS[sdk=iphonesimulator*] = x86_64`。重跑 cinterop 通过，中间产物目录正常生成 modulemap，不再有 "Unable to find matching slice" 警告。
- **边界**：若 `podBuildUgmqttsdkIosSimulator` 显示 UP-TO-DATE，需删掉 synthetic build 目录强制重跑。

## 三、坑 2：真机 slice 的 K2 link OOM

- **现象**：`:app-shared:linkPodReleaseFrameworkIosArm64` 在 LTO 优化阶段 `CallGraphBuilder.build` 报 `OutOfMemoryError: Java heap space`。
- **第二次误判**：以为是 Kotlin/Native compiler 独立 JVM 默认 `-Xmx3G`，试图用 `kotlin.native.jvmArgs=-Xmx12G` 修。
- **已验证成因**：K/N compiler **默认 in-process 跑在 Gradle JVM 内**（KGP 源码中 `shouldRunInProcessMode` 默认开启，对应的禁用属性默认关闭，项目也没设置），独立 JVM 的 `-Xmx` 在 in-process 模式根本不生效。真凶是 Gradle daemon 自身的 `-Xmx8g`，被 LTO 撑爆。机器物理内存充足（64 GB），不是整机不足。
- **有效恢复**：只在 release 构建给 Gradle JVM 加 `-Dorg.gradle.jvmargs=-Xmx14336m ...`，不改全局配置。对照实验实测真机 slice 完整跑通、link 全程无 OOM。
- **边界**：`--max-workers` 无效（脚本用 bash `&` 起两个 gradlew）。「中途跑过了上次失败的时间点」不代表问题解决——必须等作业**终态**，并横向比同名作业的历史（连续多次全 failed 即确定性缺陷，非本次改动引入）。

## 四、坑 3：修复拆成多个 MR，每个都过不了 CI

把 X86 排除、heap、apt 换源、依赖解析修复拆成几个 MR，分别跑 MR pipeline，结果每个都失败。

- **第三次误判**：以为分开修、分别验证即可。
- **已验证成因**：**MR pipeline 跑的是源分支的配置，不是目标分支的配置**。每个单修复 MR 的源分支只带自己那一处改动，缺少其它前置修复：只带依赖解析修复的分支仍缺 X86 + heap，`verify-ios-release` 必然同时撞前两个坑；只带 X86 + heap 的分支仍缺 apt 换源 + 依赖规则，`verify-android-main` 必然卡在慢速 apt 源或依赖 aar 404。
- **有效恢复**：把所有修复合成一个 MR（基于已含其它基础设施修复的集成分支），一次验证全部。
- **顺带教训**：
  - 对照实验的基线必须已含**所有**其它前置修复，否则「验证通过」会被无关失败淹没。
  - 对运行中容器做配置热修（如换 apt 源）无效，还可能把任务搞挂：进程启动时已加载旧配置，中途改文件会导致索引不全，后续 `Unable to locate package`。

## 五、坑 4：rc14 编译全过，卡在上传 403

新 tag 的发布作业双 slice 全部 `BUILD SUCCESSFUL`、`exit_code=0`，Podspec 生成与解析也成功，最后一步 `upload-package` 报 `HTTP 403 (expected 201 or 204)`。

- **第四次误判**：用「GET status 200 + PUT 任意路径 403」推断成「账号无写权限 / 密码轮换但 CI 变量没更新」。
- **真因（用户实查返回体）**：`This instance of Nexus Repository Community Edition has exceeded its usage limit. New components can no longer be added.` —— Nexus 社区版实例**用量已达上限**，拒绝任何新 component。
- **判据**：GET status 200 只能证明**认证有效**，不能区分「账号权限不足」与「实例容量上限」。当任何路径的 PUT 都返回 403 时，必须查实例用量或返回体，不要直接归因到账号权限。
- **为什么 rc 版本特别容易触发**：上传路径用 ZIP 的 SHA256 做目录，每次发布都是一个**新 component**；历史 rc 版本按 SHA256 目录不断堆积，很快触顶。
- **恢复**：需要制品仓管理员清理旧 component 或扩容。容量恢复后 **tag 不用重打、代码不用改**，直接 retry 失败作业即可。
- **边界**：「打 iOS tag 只发 iOS」指发布物是 iOS-only 的 XCFramework（无 Android AAR），不是要换目标仓库；rc 预发布版本发到 snapshots 仓是设计如此，别往改发布路径的方向排查。

## 六、目标漂移的反省

为了让 MR 全绿，一度去修 Android 检查作业的 apt 源和依赖解析，偏离了「成功打 iOS 包」的目标，被一句「谁让你打安卓的包了」纠正。

**判据**：发布 tag 的流水线只跑 iOS 相关作业；MR 的其它检查作业不是发布前提。当目标是「发布产物可用」时，先确认发布链路本身（编译 → 上传 → Specs），不要把「MR 合入条件」误当成「发布条件」。

## 七、可复用的判据清单

1. 发布作业 failure，先看 `CI_TIMING` / `CI_IOS_SLICE` 汇总行定位失败步骤，再读具体报错；失败后上报阶段的连接重置是结果不是原因。
2. 连续多次相同报错 = 确定性失败，retry 无用；横向比同名作业历史区分「本次引入」与「既有缺陷」。
3. xcodebuild 出现 `ARCHS = arm64 x86_64` 且报 module not found，先查 synthetic Podfile 是否漏了 `EXCLUDED_ARCHS`，而不是想着补 slice。
4. Kotlin/Native in-process 编译时，`kotlin.native.jvmArgs` 的 `-Xmx` 不生效；OOM 要调 Gradle JVM 的 `org.gradle.jvmargs`。
5. MR pipeline 用**源分支**配置：一个需要多项修复才能通过的检查，必须把所有修复放进同一个 MR。
6. 对照实验基线必须包含所有前置修复，否则验证结果无效。
7. `GET 200 + PUT 403` 不能证明是权限问题；制品仓 403 要查返回体与实例用量。
8. 按内容哈希做目录的发布路径，每次都是新 component，要定期清理历史版本。
9. 发布目标是「产物可用」时，不要被 MR 的其它检查作业带偏，先守住发布链路本身。

## 八、证据

- 发布作业 trace 的 `CI_TIMING step=upload-package ... exit_code=1` 与双 slice 的 `CI_IOS_SLICE ... exit_code=0`。
- 本地修改 `podGenIos` 注入模板后重跑 cinterop，中间产物正常生成；直接改生成的 Podfile 会被重写覆盖。
- KGP 源码中 K/N compiler in-process 模式的默认行为，以及 14g heap 下真机 slice 完整 link 成功的对照实验。
- Nexus 返回的 usage limit 原文；期间任何路径 PUT 均 403、而 GET status 为 200。
- Git 历史取证：vendor 二进制的引入与移除、各修复的落点，确认 rc tag 的实际代码来源。
