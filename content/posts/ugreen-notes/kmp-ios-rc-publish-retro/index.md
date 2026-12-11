---
title: "KMP iOS 发布 tag 的一波三折：从误判网络到 Nexus 额度用尽"
description: "KMP 共享库 iOS 二进制 pod 从 rc13 连续失败到 rc14 卡在上传：模拟器 slice、链接 OOM、MR 验证方式、Nexus 额度与 404 空查，逐个复盘误判依据与可复用判据。"
date: 2026-12-10T14:30:00+08:00
draft: false
categories: ["绿联工作笔记"]
tags: ["踩坑", "故障", "构建", "CI/CD", "KotlinMultiplatform", "CocoaPods", "Gradle", "Nexus", "原创"]
---

KMP 共享库的 iOS 二进制 pod 由一条独立流水线发布：给集成分支打 `ios/*` 的 rc tag，触发发布作业，真机与模拟器两个 slice 并发构建 XCFramework，生成二进制 Podspec 并上传制品仓，最后把 Podspec 推到私有 Specs。主工程要等这条流水线成功，才能把依赖升到对应版本。

这次要落地一个依赖交付方式的调整：把内部 MQTT SDK 从 vendor 二进制改成 CocoaPods 依赖，所以得打一个新 rc tag。从 rc13 连续失败，到 rc14 编译全过却卡在上传，问题分别落在构建、验证方式和制品仓三个层面。

排查主要交给 AI 助手做：它读日志、改脚本、跑对照实验，我负责给方向、拦掉明显不对的判断和最终验收。下文记的「误判」大多是它的第一反应，推翻它们的往往是一条汇总行、一个返回体，或一次能复现的对照实验。

> **结论**：这一串失败没有一个源于网络，也不是账号权限。实际的根因是架构排除缺失、Gradle 堆不足、MR 验证方式错位，以及私有仓被开源依赖的空查 404 耗尽了额度。

## 一、先定位失败发生在哪一步

发布作业每一步都会打印 `CI_TIMING step=<name> seconds=N exit_code=X`；双 slice 还会各打印一行 `CI_IOS_SLICE slice=<device|simulator> wall_s=N exit_code=X`，任一 slice 非零，整个作业就失败。

定位失败先看这两类汇总行，锁定失败步骤，再读该步骤里的具体报错。前面几十分钟的 `BUILD SUCCESSFUL` 和末尾的网络报错都不可靠。

rc13 的第一波失败日志里有明显的 `connection reset by peer` 和 `EOF`，第一反应是网络抖动、retry 就好。取证后才发现：6 次失败里 5 次是同一组确定性编译错误，只有 1 次疑似网络；那些连接重置出现在失败作业的上报阶段（`upload_artifacts_on_failure`），是失败的**结果**，不是原因。确定性失败 retry 无用。

## 二、坑 1：模拟器 slice 报 `module 'ugmqttsdk' not found`

- **现象**：`:ugiot-appsdk:cinteropUgmqttsdkIosSimulatorArm64` 报 clang `fatal error: module 'ugmqttsdk' not found`。
- **误导性线索**：xcodebuild 使用 `ARCHS = arm64 x86_64`，而该 xcframework 只有 `ios-arm64` 和 `ios-arm64-simulator` 两个 slice，看起来像缺 x86_64。
- **误判**：补一个 x86_64 slice。我当场否掉：我们本来就不需要 x86，也没有任何依赖要求这个架构。
- **成因（因果正好说反）**：`arm64 x86_64` 是 KMP synthetic 工程的 Podfile 没有排除 x86_64 造成的。宿主主工程的 pbxproj 写了 `EXCLUDED_ARCHS[sdk=iphonesimulator*] = x86_64`，synthetic Podfile 的 `post_install` 没有这条。于是 CocoaPods 的 `[CP] Copy XCFrameworks` 按双架构去找匹配 slice，找不到就把中间产物目录留空，cinterop 拿不到 modulemap，clang 报 module not found。真机 slice 走 `generic/platform=iOS` 只需要 arm64，能匹配到 slice，所以只有模拟器侧发作。
- **修复**：在 `podGenIos` 的 `doLast` 注入模板里给目标 target 补同一条 `EXCLUDED_ARCHS`（**不要**直接改生成的 Podfile，会被重写覆盖）。重跑 cinterop 通过，中间产物正常生成 modulemap，「Unable to find matching slice」警告消失。
- **边界**：若 `podBuildUgmqttsdkIosSimulator` 显示 UP-TO-DATE，需要删掉 synthetic build 目录强制重跑。

## 三、坑 2：真机 slice 的链接 OOM，调错了 JVM

- **现象**：`:app-shared:linkPodReleaseFrameworkIosArm64` 在 LTO 优化阶段由 `CallGraphBuilder.build` 抛出 `OutOfMemoryError: Java heap space`。
- **误判**：以为 Kotlin/Native 编译器跑在独立 JVM 里、默认 `-Xmx3G`，于是加 `kotlin.native.jvmArgs=-Xmx12G`。
- **成因**：K/N 编译器默认以 in-process 方式跑在 Gradle JVM 内（KGP 的 `shouldRunInProcessMode` 默认开启，对应的禁用属性默认关闭，项目也没有设置），独立 JVM 的 `-Xmx` 在 in-process 模式下根本不生效。真正被 LTO 撑爆的是 Gradle daemon 自己的 `-Xmx8g`。机器物理内存 64 GB，不是整机内存不足。
- **修复**：只在 release 构建给 Gradle JVM 加 `-Dorg.gradle.jvmargs=-Xmx14336m ...`，不动全局配置。对照实验里真机 slice 完整跑通，link 全程无 OOM。
- **边界**：`--max-workers` 无效，脚本是用 bash `&` 起两个 `gradlew`。「跑过了上次失败的时间点」不代表问题解决，要等作业终态，并横向比同名作业的历史：连续多次全 failed 就是确定性缺陷，不是本次改动引入。启动 JDK、Gradle daemon 与缓存目录三者的区分方法见 [Gradle JVM 探针](../gradle-daemon-jvm-criteria-probe/)。

## 四、坑 3：一个检查要多项修复，拆成多个 MR 就永远过不了

- **现象**：x86 排除、heap、apt 换源、依赖解析修复，被拆成几个 MR 分别验证，结果没有一个通过。
- **误判**：以为分开修、分别验证更干净，出问题也更容易定位。
- **成因**：MR pipeline 跑的是**源分支**的配置，不是目标分支的。每个单修复分支只带自己那一处改动，缺其它前置修复：只带依赖解析修复的分支仍缺 x86 排除和 heap，`verify-ios-release` 必然同时撞上坑 1 和坑 2；只带 x86 + heap 的分支仍缺 apt 换源和依赖规则，`verify-android-main` 就卡在慢速 apt 源或依赖 aar 404。
- **修复**：把所有修复合成一个 MR，基于已含其它基础设施修复的集成分支，一次验证全部。
- **两条附带的教训**：
  - 对照实验的基线必须已包含**所有**其它前置修复，否则「验证通过」会被无关失败淹没。
  - 对运行中的容器做配置热修（比如换 apt 源）无效，还可能把任务搞挂：进程启动时已经加载旧配置，中途改文件会导致索引不全，后续报 `Unable to locate package`。

## 五、坑 4：PUT 403，不是权限问题

- **现象**：rc14 的发布作业双 slice 全部 `BUILD SUCCESSFUL`、`exit_code=0`，Podspec 生成与解析也成功，最后一步 `upload-package` 报 `HTTP 403 (expected 201 or 204)`。

- **误判**：用「GET status 200 + PUT 任意路径 403」推出「账号没有写权限 / 密码轮换了但 CI 变量没更新」。
- **真因**：我直接把返回体拉出来看，写着——[`This instance of Nexus Repository Community Edition has exceeded its usage limit. New components can no longer be added.`](https://help.sonatype.com/en/usage-center.html) 社区版的上限是 4 万个组件或每天 10 万次请求，超限后不再接受新 component。
- **判据**：GET 200 只证明认证有效，区分不了「账号权限不足」和「实例已达上限」。当任意路径的 PUT 都返回 403 时，先看返回体和实例用量，别直接归因到权限。

## 六、坑 4 的根因：额度被 404 空查吃掉

对额度告急最省事的解释是「历史 rc 按 SHA256 分目录，版本越堆越多」。运维导出访问统计后，这个解释只对了一小半：统计期内总请求约 28 万次，其中约 13 万次是 404，接近一半；而社区版把 404 全额计入每日 10 万次的请求配额。

下表按仓聚合，只列请求量与 404 次数。逐仓占比需要同一统计窗口内的精确分母，跨仓混算容易得出自相矛盾的数，定位问题看量级和排序就够了。

| 仓库（脱敏） | 请求量 | 404 次数 | 主要成因 |
| --- | --- | --- | --- |
| `<project>-Maven-group`（聚合仓） | 约 7.9 万 | 3.1 万+ | 未配 `content` 白名单，被开源依赖空查 |
| `maven-<project>-release` | 约 5.3 万 | 4.2 万+ | 与聚合仓重复挂载且排在最前，无过滤 |
| `maven-public`（开源代理） | 约 4.0 万 | 1.5 万 | 公网开源依赖全走 Nexus 代理，没直连公共镜像 |
| `maven-<project>-snapshot` | 约 3.8 万 | 3.0 万 | 与聚合仓重复挂载且排在最前，无过滤 |
| `raw-<project>-release` | 约 1.7 万 | 1.0 万+ | iOS `Podfile` 顶层挂了全局 HTTP Spec 源 |

请求来源也很集中：单台 CI/CD 构建机约 16.4 万次，本地开发出口网关约 11.6 万次，两者之和就是总量的量级。五个仓的 404 次数加总约 12.8 万次，与总 404 量吻合，说明额度基本是被这几条路由空查掉的。换句话说，绝大多数 404 不是「有人在上传」，而是构建时把几百个开源坐标挨个往私有仓问了一遍。

### 三处代码侧根因

1. **CI 与本地共用的镜像 init 脚本**（`scripts/ci/tencent-repos.init.gradle`）：它不只作用于 Shared CI，iOS 源码模式的 `make pods`、本地 IDE 的 `make kmp-as` 也会加载。脚本在 `dependencyResolutionManagement` 里把 4 个没有 `content` 过滤的 Nexus 仓（`release`、`snapshot`、`Maven-group`、`maven-public`）排在阿里云/腾讯公共镜像之前，在 `pluginManagement` 和 `buildscript` 里也把无过滤的 `release` 与 `maven-public` 排最前。每次解析开源依赖都会把私有仓挨个刷一遍 404。
2. **本地原生 Gradle 配置有两处无过滤 Nexus 仓**：`build-logic/settings.gradle.kts` 把无过滤的 `maven-<project>-release` 放在 `pluginManagement` 第一位；`settings.gradle.kts` 的聚合私服没配 `content` 白名单。
3. **iOS 宿主 `Podfile` 顶层挂了全局 HTTP Spec 源**：`source 'https://<nexus-host>/repository/raw-<project>-release/DeviceSetupSDK/specs/'`。这个源实际只提供 2 个私有 Pod，挂在顶层后每次 `pod install` 解析其他 Pod 都会撞它一次，刷出 1 万+ 次 404。

### 修复：开源流量切出去，私有仓加白名单

1. **开源流量彻底切出 Nexus**：从 `tencent-repos.init.gradle` 移除 `maven-public`，公网插件与开源依赖改直连阿里云（`gradle-plugin` / `google` / `public`）和腾讯镜像，已有 `exclusiveContent`（Compose、Ktor、KiteQR 等走 Maven Central）保持不变。
2. **私有 Maven 仓合并去重 + 强制白名单**：删掉无过滤的 `release` / `snapshot` 通用仓，只留单个聚合仓 `<project>-Maven-group`，并加精确 `content` 白名单；只存在于单仓的私有 SDK 继续用 `exclusiveContent` 路由。

```groovy
dependencyResolution.repositories.maven {
    url = uri('https://<nexus-host>/repository/<project>-Maven-group/')
    content {
        includeGroupByRegex('com\\.example\\.internal\\..*')
        includeGroupByRegex('com\\.example\\.rtc\\..*')
    }
}
```

3. **预置插件镜像改成末尾兜底**：`maven-<project>-release` 里用 seed 脚本预置了 `kotlin-dsl`、AGP、Kotlin/Compose/KSP/Room 等构建插件，防的是公网镜像抖动。直接删掉、或者只放行自家 group，弱网下就丢了兜底能力。正确做法是把它挪到公共镜像**之后**，再加精确的预置插件 group 白名单：正常命中公网镜像时对 Nexus 零请求，公网缺包时仍能兜底。
4. **本地原生配置同步收敛**：`settings.gradle.kts` 的聚合私服加私有 group 白名单；`build-logic/settings.gradle.kts` 的插件镜像移到官方源之后，同样加精确白名单。
5. **`Podfile` 就地收敛 `:source`**：项目本身禁用了官方 CocoaPods CDN，所以不能照搬「官方源优先」。删掉顶层第 48 行的全局 `source`，改为只对真正依赖它的 Pod 及其传递依赖显式声明。这里有个关键点：**`:source` 不会透传给传递依赖**，两个 Pod 必须成对声明。

```ruby
device_setup_version = '1.1.12'
device_setup_specs = 'https://<nexus-host>/repository/raw-<project>-release/DeviceSetupSDK/specs/'
pod 'UGDeviceSetupSDK', device_setup_version, :source => device_setup_specs
pod 'DeviceBleKit', device_setup_version, :source => device_setup_specs
```

改完后 `Podfile.lock` 只多了一行传递依赖声明。

### 边界

- 已经存进 Nexus 的开源插件和历史文件，只要客户端不再请求，就不再消耗每日额度。先改客户端路由止血，不必立刻删库；但按内容哈希分目录的发布路径每次都是新 component，历史版本仍要定期清理。
- 同台构建机如果还跑 Android 宿主等其它工程，也要同步清重复仓、移除 `maven-public`、补白名单，并确认构建机的 `~/.gradle/caches` 与 `~/Library/Caches/CocoaPods` 持久化缓存生效。动态 `-SNAPSHOT` 依赖后续应固定为正式版或时间戳版本，减少 `maven-metadata.xml` 轮询。
- 额度恢复（清理组件、把请求降回阈值，或由管理员扩容）后，**已经打好的 tag 不用重打**，直接 retry 失败的作业。rc 预发布版本发到 snapshots 仓是设计如此，别往改发布路径的方向排查。可用的几种做法见 Sonatype 的[用量恢复说明](https://www.sonatype.com/products/nexus-repository-community/how-to-restore-usage)。

## 七、坑 5：写进去了，正式地址还是 404

- **现象**：同一个上传步骤也可能在写入之后失败。一次实测中，ZIP 与校验文件的两次 PUT 都通过，下载端访问正式地址却持续 404；对同一对象换一个新的查询参数，能匿名取回完整 ZIP，SHA-256 与发布时记录、校验文件一致，对照版本的正式地址也正常。
- **假设**：发布脚本上传前会先匿名 GET 探测同名对象，预期本来就是 404；如果读链路按完整 URL 保留了这个结果，上传完成后立刻访问同一地址，就会读到旧的 404。
- **验证**：用 HTTP 回环模拟「按 URL 保留首次缺失结果」，复现了两次 PUT 成功、随后正式地址回读失败的顺序。给请求加 `Cache-Control: no-cache` 在本次现场没有改变结果。单凭响应里的服务器名称，仍然判断不了是哪一层留了旧结果。
- **修复**：预检和对写入结果不确定的核对请求改用独立的一次性查询参数，避免预检污染使用方要访问的地址；最终验收仍从 Podspec 声明的原始 URL 匿名下载 ZIP 与校验文件，短时 404 做有限重试，持续 404 就保持发布失败、不推进 Specs。
- **边界**：对已经上传的版本，等正式地址可用、或由缓存维护者清理对应路径后，用 `publish-ios-pod.sh --resume` 复核原制品。临时查询地址返回 200 只能证明对象存在，替代不了这一步验收。

## 八、坑 6：二进制能下载了，`pod spec lint` 仍找不到私有依赖

- **现象**：同一条链路随后又断了一次。ZIP 与校验文件已经能从 Podspec 里的正式地址匿名下载，SHA-256 与构建结果一致，作业却停在 `pod spec lint`，报错指向一个私有传递依赖；单独打开私有 Specs 仓，能查到该依赖的目标版本。
- **判断**：lint 在隔离的 CocoaPods 目录里执行，所用源集合中没有私有 Specs，私有传递依赖自然看不到。
- **修复**：保留作业生成的原始 Podspec、CocoaPods 版本和 Xcode 配置，只向 lint 显式传 `--sources=<private-specs-url>`，同一份文件即通过。发布脚本现在从隔离的 CocoaPods 目录调用 `publish-ios-spec.sh --lint-only`，复用 Specs 发布阶段的 URL 与认证，这个入口不会推送 Podspec。
- **边界**：干净环境里还要确认 CocoaPods 自己启动的 Git 子进程也能读到私有源。恢复已有版本时，先核对正式 ZIP 的摘要与校验文件，再用原始 Podspec 走只续发 Specs 的步骤；远端文件逐字节核对通过、新的消费目录能同时装上共享库和它的私有依赖，才算完成。二进制 Pod 的 lint 有时会提示无源码可编译，实际验收另用两种 arm64 SDK 链接独立消费端，并在模拟器上跑一次请求回环。

## 九、判据清单

1. 发布作业失败，先看 `CI_TIMING` / `CI_IOS_SLICE` 汇总行定位失败步骤，再读具体报错；失败上报阶段的连接重置是结果，不是原因。
2. 连续多次相同报错就是确定性失败，retry 无用；横向比同名作业历史，区分「本次引入」和「既有缺陷」。
3. 看到 `ARCHS = arm64 x86_64` 且报 module not found，先查 synthetic Podfile 是不是漏了 `EXCLUDED_ARCHS`，不要想着补 slice。
4. K/N 以 in-process 方式编译时，`kotlin.native.jvmArgs` 的 `-Xmx` 不生效，OOM 要调 Gradle JVM 的 `org.gradle.jvmargs`。
5. MR pipeline 用源分支配置：一个需要多项修复才能通过的检查，必须把所有修复放进同一个 MR；对照实验的基线也要包含全部前置修复。
6. `GET 200 + PUT 403` 证明不了权限问题，先看返回体和实例用量。
7. 私有 Maven 仓一律配 `content` / `exclusiveContent` 白名单；开源依赖直连公共镜像，别绕自家 Nexus 的 `maven-public`。
8. 预置插件镜像放在公共镜像之后做末尾兜底；只服务个别 Pod 的 HTTP Spec 源不要挂在 `Podfile` 顶层，按 Pod 显式声明 `:source`，注意它不透传给传递依赖。
9. 验收以「消费端能装、能用」为准：临时查询地址返回 200、lint 单次通过，都替代不了原始 URL 回读和独立消费端的验证。
10. 目标是「产物可用」时，别被 MR 的其它检查作业带偏，先守住发布链路本身：编译 → 上传 → Specs。
11. 无论结论来自谁，都要落到可复核的证据上：某一层的日志、返回体，或一次能复现的对照实验。解释自洽不等于成立。

## 小结：被判反的都是「第一层解释」

六个坑最后都通了，形状却很像：症状出现的第一层总能找到一个自洽的解释——网络抖动、缺架构、账号权限、依赖没发出去。这些解释都便宜，也都缺少当场可验证的证据；真正推翻它们的，是某一层的日志、返回体或者一次能复现的对照实验。

这次排查基本由 AI 助手执行，误判也基本来自它的第一反应。有意思的是，它给的解释读起来都很顺，代价是错得也很顺：判反一次，就要再等一轮几十分钟的构建。人在这类排查里的作用，更多是限定目标、要求每个判断都落到证据上，以及在结论太顺的时候反问一句「如果真是这样，还有什么会同时成立」。

还有一个和排查无关、但更要命的偏差：为了让 MR 全绿，它中途去修了 Android 检查作业的 apt 源和依赖解析，我一句「谁让你打安卓的包了」把它拉回来。发布 tag 的流水线只跑 iOS 相关作业，MR 的其它检查作业不是发布前提。

现在这条发布链路能跑通了，路由改造后本地探针与真实 Gradle 解析对 Nexus 的请求数都是 0，额度不再是发布的不确定因素。下次再遇到同类问题，希望这份判据清单能省掉那几次判反。

## 证据

- 发布作业 trace：`CI_TIMING step=upload-package ... exit_code=1`，以及双 slice 的 `CI_IOS_SLICE ... exit_code=0`。
- 本地修改 `podGenIos` 注入模板后重跑 cinterop，中间产物正常生成 modulemap；直接改生成的 Podfile 会被重写覆盖。
- KGP 源码中 K/N in-process 模式的默认行为，以及 `-Xmx14336m`（14 GB）下真机 slice 完整 link 成功的对照实验。
- Nexus 返回的 usage limit 原文，运维访问统计（统计期内总请求约 28 万次，404 约 13 万次，按仓与来源的分布见上表）。
- 路由改造后的离线与本地 HTTP 探针回归（`test_ci_repositories.py` 13/13 通过：开源依赖对 Nexus 请求为 0、私有 group 精确命中聚合仓、预置插件兜底只响应白名单 group），以及真实 Gradle `:core-util:dependencies --info` 的零 Nexus 请求验证。
- 主仓移除顶层 HTTP Spec 源、改为成对显式 `:source` 后，`make pods`、`make verify-lock` 与更新后的 `device_setup_debug_test.rb` 全部通过，`Podfile.lock` 只多一行传递依赖声明。
- 回读 404 的本地 HTTP 回环复现，以及 `publish-ios-pod.sh --resume`、`publish-ios-spec.sh --lint-only` 两个入口的现场复核。
- Git 历史取证：vendor 二进制的引入与移除、各修复的落点，确认 rc tag 的实际代码来源。