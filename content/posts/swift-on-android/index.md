---
title: "Swift 在 Android 上的演进：从社区试探到正式 SDK"
date: 2026-12-06T19:07:00+08:00
draft: false
description: "Swift 从社区实践走到 Android 正式 SDK 经过哪几步，官方支持覆盖了什么、又明确没有覆盖什么，以及这对 SDK 开发者意味着什么。"
tags: ["Swift", "Android", "SDK", "SwiftPM", "Kotlin", "JNI", "原创"]
categories: ["工程化"]
---

2026 年 3 月，Swift 6.3 的发布说明里多了一行过去不会出现的内容：正式发行版开始提供 Swift SDK for Android。半年后，Swift 6.4 又把它接到长期支持版 NDK 和 SwiftPM 的 Android 构建上。

对只写 App 的人来说，这只是目标平台列表里多了一项；对维护跨平台 SDK 的团队，变化要具体得多。过去想在 Android 上复用一段 Swift 代码，得自己找工具链、拼构建脚本、解决 Java 互操作；现在可以从一个官方分发、有发布说明、有示例可对照的 SDK 起步。

这篇梳理这段演进：路是谁先走通的，正式支持覆盖了什么，又明确没有覆盖什么。下一篇会把一个真实字幕库放到这条链路上，走一遍从旧包到可交付 AAR 的全过程。

## 在正式支持之前，路已经有人走过

社区很早就在做这件事。Swift 项目曾回顾 Spark 邮件客户端用 Swift 在 iOS、Android 和桌面端共享代码的实践：业务逻辑写一份，各平台只保留界面和系统能力的适配层。[Swift 项目对早期实践的回顾](https://www.swift.org/blog/exploring-the-swift-sdk-for-android/)

这类先行案例证明的不只是“能编译”，还有更难的一点——共享核心在真实产品里可以长期维护。代价也写在这些案例里：Java 互操作要自己设计，工具链要自己维护，打包方式要自己摸索。每个团队都能走通，但每一步都要重新付一次成本。

官方 SDK 要解决的正是这部分：把“可行”变成“可复用”。

## 三步：从每夜预览到工程化补齐

| 时间 | 动作 | 变化 |
| --- | --- | --- |
| 2025 年 10 月 24 日 | Android 工作组放出每夜预览构建 | 有了共同的试用入口 |
| 2026 年 3 月 24 日 | Swift 6.3 正式提供 Swift SDK for Android | 从“社区能编”变成“发行版承诺” |
| 2026 年 9 月 15 日 | Swift 6.4 换用 NDK 30 LTS，Swift Build 支持 Android | 构建链并入 SwiftPM，少一步安装后脚本 |

**每夜预览解决的是“能不能一起试”。** 在此之前，每个团队的 Swift-on-Android 工具链都是自制件，出了问题无法复现；有了共同入口，工具链缺陷和 ABI 问题才开始作为公共问题被修，而不是各自在 issue 里描述一套不同的环境。[工作组公告](https://www.swift.org/blog/nightly-swift-sdk-for-android/)

**正式发布解决的是“能不能承诺”。** Swift 6.3 的发布说明把用途写成两条：让已有 Swift 包支持 Android，以及把 Swift 接入 Kotlin/Java 应用。前者面向库作者，后者面向应用集成，也基本划定了 SDK 开发者的工作范围——把自己的核心编过去，再给 JVM 侧一个像样的入口。[Swift 6.3 发布说明](https://www.swift.org/blog/swift-6.3-released/)

**6.4 解决的是“能不能顺手”。** Android SDK 换用长期支持版 NDK 30，为运行库和使用默认 NDK 的 Swift 包加上 Android API 可用性标注；SwiftPM 里的 Swift Build 也开始支持 Android，省掉了此前的一步安装后脚本。前两项降低的是“能跑在哪些系统上”的不确定性，后一项把 Android 构建并进了 SwiftPM 原本的工作流。[Swift 6.4 发布说明](https://www.swift.org/blog/swift-6.4-released/)

三级台阶，回答的是三个不同的问题：能不能一起试、能不能承诺、能不能顺手。到今天，三个问题都有了答案。

## “正式支持”具体支持了什么

把发布说明拆开看，能落到手上的能力大致是四块：

- **可分发的工具链与目标 SDK**：编译到 Android 所需的 Swift 工具链、目标 SDK 和运行时，由官方版本分发，并配有发布说明。
- **语言与运行时可用**：标准库、并发运行时能按官方支持的 ABI 和 API 级别交叉编译。支持哪些 ABI、最低系统版本定在哪，仍由开发者自己选。
- **与 JVM 的桥接工具**：`swift-java` 的 `jextract` 能为 Swift 接口生成 Java 包装类和 JNI 绑定，Android 上走 JNI 模式；`FFM` 是另一条实现路径，同样用于 JVM 调 Swift。反方向 Swift 调 Java 是另一组绑定，不是把同一套工具调个头。[swift-java 文档](https://github.com/swiftlang/swift-java/blob/0.7.0/README.md)
- **构建系统集成**：SwiftPM 侧，Swift Build 从 6.4 起支持 Android；Android 侧，把 SwiftPM 当作 Gradle 的外部构建步骤接进来，是当前通行做法。

最后一条的措辞值得留意：是“接进来”，不是“原生支持”。Android 工程的构建入口是 Gradle，这个事实没有改变，也决定了后面所有打包细节。

## 明确没有覆盖的部分

官方文档把边界写得很清楚，值得逐条读：

- 不替某个 Swift 包移植依赖。一个库若依赖 Apple 专有框架或预编译二进制，工具链不会自动补上。
- 不替团队决定支持哪些 ABI 和最低系统版本。这既是兼容性决策，也是包体决策。
- 不会把 AVFoundation、Vision、UIKit 这类框架搬到 Android。取帧、识字、相机、权限、界面，仍由各平台自己的实现承担。
- 官方写明的重点是共享业务逻辑、算法和数据模型，而不是提供一套统一的 GUI 方案。

一句话概括：**它交付的是“Swift 语言能到 Android”，不是“平台能力能跨平台”。** 把这两件事分开，后面的判断才不会跑偏。

## 对 SDK 开发者意味着什么

给 Android 交付一个库，过去基本只有两条路：Kotlin/Java 各写一份，或者 C++ 写核心、两边各包一层 JNI。Swift 支持 Android 之后，多了第三条：核心用 Swift 写，交叉编译成各 ABI 的动态库，再通过一层桥接交给 Kotlin。

第三条路的适用范围很窄，但正好覆盖 SDK 里最贵的那部分——决定行为一致的规则。以字幕为例：同一句话连续出现在几帧里，导出时只留一条；起止时间怎么定，毫秒怎么舍入。这些逻辑与平台无关，却直接决定用户看到的结果，适合只维护一份。取帧和识字依赖 AVFoundation、Vision，或者 Android 的媒体 API 与 ML Kit，只能各写一套。

选这条路之前，先把成本摊开：

- **包体**：Swift 运行库要随产物走。静态链接后，单个业务 `.so` 可能到几十 MB，一份 Release AAR 压缩后也在 20 MB 量级（[下篇有实测数字]({{< ref "/posts/swift-android-subtitle-sdk" >}})）。
- **构建链**：从源码构建的机器要装匹配的 Swift 工具链和 Android NDK；只消费成品 AAR 的 Android 团队，用现有工具链即可。
- **桥接维护**：导出符号、字符串编码（UTF-16 代理对是常见坑）、R8 混淆保留规则、异步回调在哪个线程回来，都得有人负责。
- **平台差异**：同一套规则，时钟、媒体起点、页面生命周期在不同系统上仍会制造差异，最后要靠设备上的字节比对收口。

## 什么时候值得走这条路

判断标准不是代码量，是依赖，也是收益出现的方式。

值得继续投入的信号很具体：**下一次业务规则变化时，能改一份 Swift 实现，让 Kotlin 用户通过原有接口拿到经过验证的新行为。** 如果大部分工作都花在重新接入 UI、权限、编解码器和识别模型上，就把共享范围收在一个小库里。

反过来，如果一个 Swift 包的大部分代码都在调用 AVFoundation、Vision 或 UIKit，移植成本会远高于收益；这时更现实的选择是用 Kotlin 重写那一层，或者干脆不共享。

这也是为什么同一个项目里，不同能力会选不同路线：字幕核心、HLS 下载编排、直播源解析、漫画离线书库共用 Swift；独立浏览器 SDK 用 Kotlin 和 WebView，发票识别用 Kotlin 和 ML Kit；离线语音识别由 Android 后端给出词和时间，再交给 Swift 做分段与修订。用同一个 App 展示这些功能，和用同一种语言实现它们，是两个工程决定。

## 下一篇：把它落到一个真实项目上

概念到这里就够了。真正难的都在细节里：`Package.swift` 要加什么，交叉编译的参数怎么给，AAR 里到底装了什么，JNI 桥接要写多少行，那半秒的误差从哪里来。

下一篇用 CrawlerBot 的字幕 SDK 走完整条链路，给出可以直接复验的产物和命令：[用 Swift 写 Android 字幕 SDK：从旧包到可交付 AAR]({{< ref "/posts/swift-android-subtitle-sdk" >}})。
