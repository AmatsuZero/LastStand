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
- **第五次深化（运维日志揭露真正的大头不是“上传太多”，而是“空查 404 刷爆每日 10 万次请求额度”）**：
  - 最初以为只是历史 rc 按 SHA256 目录不断堆积触发了存储/组件上限，但运维导出访问统计后发现：统计期内请求总量接近 **28 万次**（第一大来源为单台 CI/CD 构建机约 16.4 万次，第二大来源为本地开发出口网关约 11.6 万次），其中 **超过 55%（13.1 万+ 次）是白白浪费额度的 404**，而 Nexus 社区版对 404 全额计入每日请求配额：

| 仓库类型（脱敏名） | 总请求量 | 404 占比 / 次数 | 主要成因 |
| --- | --- | --- | --- |
| `<project>-Maven-group`（聚合仓） | ~7.9 万 | 3.1 万+ 次 404 | 未配 `content` 白名单，被开源依赖空查 |
| `maven-<project>-release` | ~5.3 万 | 4.2 万+ 次 404（93.5%） | 与聚合仓重复挂载且排最前、无过滤 |
| `maven-public`（开源代理） | ~4.0 万 | 1.5 万弱 404 | 公网开源依赖全走 Nexus 代理而非直连公共镜像 |
| `maven-<project>-snapshot` | ~3.8 万 | 3.0 万弱 404（94.9%） | 与聚合仓重复挂载且排最前、无过滤 |
| `raw-<project>-release` | ~1.7 万 | 1.0 万+ 次 404 | iOS `Podfile` 顶层挂了全局 HTTP Spec 源 |

- **已验证的代码侧三处根因**：
  1. **CI 与本地镜像 init 脚本（`scripts/ci/tencent-repos.init.gradle`）**：该脚本不仅在 Shared CI 生效，也在 iOS 源码模式 `make pods` 和本地 IDE 镜像脚本（`make kmp-as`）中自动加载。它在 `dependencyResolutionManagement` 中把 4 个无 `content` 过滤的 Nexus 仓库（`release`、`snapshot`、`Maven-group`、`maven-public`）全部排在阿里云/腾讯公共镜像之前，并在 `pluginManagement` / `buildscript` 也把无过滤的 `release` 与 `maven-public` 排最前。每次解析几百个开源坐标（AndroidX / Google / Kotlin 等）都会把私有仓挨个刷一遍 404，再打一次 Nexus `maven-public`。
  2. **本地原生 Gradle 配置存在两处无过滤 Nexus 仓**：`build-logic/settings.gradle.kts` 把无过滤的 `maven-<project>-release` 排在 `pluginManagement` 第一位；`settings.gradle.kts` 的聚合私服未配 `content` 白名单。
  3. **iOS 宿主 `Podfile` 顶层全局 HTTP Spec 源**：顶层声明了 `source 'https://<nexus-host>/repository/raw-<project>-release/DeviceSetupSDK/specs/'`。该源实际仅提供 2 个私有 Pod（且私有 git Specs 尚未收录最新小版本），却因为挂在顶层，每次 `pod install` 解析其他 Pod 时都会撞查该 URL，刷出 1 万+ 次 404。

- **有效修复（已落地并验证）**：
  1. **Gradle 开源流量彻底切出 Nexus（0 消耗）**：从 `tencent-repos.init.gradle` 移除 `maven-public`，公网插件与开源依赖改直连阿里云镜像（`gradle-plugin` / `google` / `public`）+ 腾讯镜像 + 既有 `exclusiveContent`（如 Compose / Ktor / KiteQR 等走 Maven Central）。
  2. **私有 Maven 仓合并去重 + 强制白名单**：删除无过滤的 `release` / `snapshot` 通用仓，只保留单个聚合仓 `<project>-Maven-group` 并加精确 `content` 白名单（同时保留只存在于单仓的私有 SDK `exclusiveContent` 路由）：

```groovy
dependencyResolution.repositories.maven {
    url = uri('https://<nexus-host>/repository/<project>-Maven-group/')
    content {
        includeGroupByRegex('com\\.example\\.internal\\..*')
        includeGroupByRegex('com\\.example\\.rtc\\..*')
    }
}
```

  3. **预置插件镜像改作“末尾精确兜底”（切勿直接照搬“只留自家 group”）**：原 `maven-<project>-release` 中通过 seed 脚本预置了 `kotlin-dsl`、AGP、Kotlin/Compose/KSP/Room 等构建插件及传递依赖以防公网镜像抖动。若直接删除或只放行自家 group，弱网下会丢掉兜底能力；正确做法是把它移到阿里云/腾讯公共镜像**之后**，并加精确的预置插件 group 白名单，正常命中公网镜像时对 Nexus 零请求，公网缺包时仍可自动兜底且绝不对无关插件产生 404。
  4. **同步收敛本地原生 `settings.gradle.kts` 与 `build-logic/settings.gradle.kts`**：同样为聚合私服加私有 group 白名单，将 `build-logic` 的插件镜像移至官方源之后并加精确插件白名单。
  5. **iOS `Podfile` 就地收敛 `:source`（不开启官方 CDN）**：项目本身禁用官方 CocoaPods CDN，不能照搬「官方源优先」的通用建议。正确做法是删除顶层第 48 行全局 HTTP `source`，改为仅对实际依赖该源的主 Pod 及其传递依赖显式声明 `:source`（**关键坑点**：CocoaPods 的 `:source` 不透传给传递依赖，两个 Pod 必须成对声明，并同步更新 `Podfile.lock` 与对应的 Ruby 契约测试）：

```ruby
device_setup_version = '1.1.12'
device_setup_specs = 'https://<nexus-host>/repository/raw-<project>-release/DeviceSetupSDK/specs/'
pod 'UGDeviceSetupSDK', device_setup_version, :source => device_setup_specs
pod 'DeviceBleKit', device_setup_version, :source => device_setup_specs
```

- **边界与跨仓协同**：
  - 已经存进 Nexus 的开源插件/历史文件，只要客户端不再请求它们，本身不消耗每日 10 万次请求额度；优先改客户端路由止血，无需立刻删库。
  - 若同台 CI 构建机还跑着 Android 宿主等其他工程，需同步清理重复仓库、移除 `maven-public` 并补白名单，同时确认构建机 `~/.gradle/caches` 与 `~/Library/Caches/CocoaPods` 持久化缓存生效；动态 `-SNAPSHOT` 依赖后续也应固定为正式版或时间戳版本以减少 `maven-metadata.xml` 轮询。
  - 制品仓额度恢复（或管理员清理/扩容）后，**已打好的 tag 不用重打**，直接 retry 失败作业即可；rc 预发布版本发到 snapshots 仓是设计如此，别往改发布路径的方向排查。

### PUT 已成功，匿名回读仍是 404

同一发布步骤还可能在写入之后失败。一次实测中，ZIP 与校验文件的两次写入都通过，下载端访问正式地址却持续得到 404。对同一对象使用新的查询参数能匿名取回完整 ZIP，计算的 SHA-256 与发布时记录及校验文件一致。对照版本的正式地址可以正常访问。单凭响应中的服务器名称，无法确定哪一层保存了旧结果。

发布脚本在上传前会匿名 GET 来检查同名对象是否已存在，预期结果正是 404。若读链路按完整 URL 保留这个结果，上传完成后马上访问相同 URL 就会读到旧的 404。本地 HTTP 回环测试模拟了按 URL 保留首次缺失结果，复现了两次 PUT 成功、随后正式地址回读失败的顺序。给请求加 `Cache-Control: no-cache` 在本次现场没有改变结果。

修复在预检和写入结果不确定的核对请求上使用独立的一次性查询参数，避免预检影响使用方的地址。最终匿名校验仍从 Podspec 声明的原始 URL 下载 ZIP 和校验文件，遇到短时 404 有限重试；持续 404 就保留发布失败，不推进 Specs。对已上传的版本，等正式地址可用或由缓存维护者清理对应路径后，使用 `publish-ios-pod.sh --resume` 复核原制品。临时查询地址返回 200 只证明对象存在，不能替代这一验收。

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
8. Nexus 社区版对 404 全额计入每日请求额度：任何私有 Maven 仓都必须配 `content` / `exclusiveContent` 白名单，且公网开源依赖应直连公共镜像而非经过自建 Nexus `maven-public`。
9. 预置到私有仓的构建插件镜像不要排在公共镜像前面，应放在末尾并加精确 group 白名单兜底；iOS `Podfile` 中仅服务个别 Pod 的 HTTP Spec 源不要挂在顶层，改用按 Pod 显式声明 `:source`（注意 `:source` 不透传给传递依赖）。
10. 按内容哈希做目录的发布路径，每次都是新 component，要定期清理历史版本。
11. 发布目标是「产物可用」时，不要被 MR 的其它检查作业带偏，先守住发布链路本身。

## 八、证据

- 发布作业 trace 的 `CI_TIMING step=upload-package ... exit_code=1` 与双 slice 的 `CI_IOS_SLICE ... exit_code=0`。
- 本地修改 `podGenIos` 注入模板后重跑 cinterop，中间产物正常生成；直接改生成的 Podfile 会被重写覆盖。
- KGP 源码中 K/N compiler in-process 模式的默认行为，以及 14g heap 下真机 slice 完整 link 成功的对照实验。
- Nexus 返回的 usage limit 原文与运维访问统计（总请求 ~28 万次，其中 55%+ 为 404，私有 release/snapshot 仓 404 占比均超 93%）。
- 仓库路由改造后的离线/本地 HTTP 探针回归测试（`test_ci_repositories.py` 13/13 通过，验证开源依赖对 Nexus 请求数为 0、私有 group 精确命中聚合仓、预置插件兜底仅响应白名单 group），以及真实 Gradle `:core-util:dependencies --info` 零 Nexus 请求验证。
- 主仓移除顶层 HTTP Spec 源并改为成对显式 `:source` 后，`make pods`、`make verify-lock` 与更新后的 `device_setup_debug_test.rb` 全部通过，且 `Podfile.lock` 仅增加 1 行传递依赖声明。
- Git 历史取证：vendor 二进制的引入与移除、各修复的落点，确认 rc tag 的实际代码来源。

### 二进制回读通过后，Podspec lint 找不到私有依赖

同一条发布链随后遇到另一处失败。ZIP 与校验文件均已能从 Podspec 中的正式地址匿名下载，SHA-256 与构建结果一致。作业停在 `pod spec lint`，报错指向一个私有传递依赖。独立查看私有 Specs 仓时能找到该依赖的目标版本。

保留作业生成的原始 Podspec、CocoaPods 版本和 Xcode 配置，只向 lint 显式传入 `--sources=<private-specs-url>`，同一文件即通过验证。发布脚本现在从隔离的 CocoaPods 目录调用 `publish-ios-spec.sh --lint-only`，复用 Specs 发布阶段的 URL 和认证；该入口不会推送 Podspec。干净环境中要验证 CocoaPods 自己启动的 Git 子进程也能读取私有源。

恢复已有版本时，先核对正式 ZIP 的摘要及校验文件，再用原始 Podspec 完成只续发 Specs 的步骤。远端文件逐字节核对通过，新的消费目录能够同时安装共享库和它的私有依赖。二进制 Pod 的 lint 有时会提示无源码可编译，实际验收另用两种 arm64 SDK 链接独立消费端，并在模拟器上运行请求回环。
