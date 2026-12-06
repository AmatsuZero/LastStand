---
title: "Swift 正式支持 Android，对 SDK 开发者意味着什么？"
date: 2026-12-06T19:07:00+08:00
draft: true
description: "用一个视频字幕库看 Swift SDK for Android：原有 Swift 代码要改哪里，哪些逻辑能直接在 Android 上跑，又怎样交付给 Kotlin 调用。"
tags: ["Swift", "Android", "Kotlin", "JNI", "SwiftPM", "Gradle", "SDK"]
categories: ["工程化"]
---

手头有一份用 Swift 写的库，现在要让 Kotlin 那边调用，先要做一个选择：把里面的逻辑在 Kotlin 里照着重写一遍，还是只留一份 Swift 源码，分别给两个平台编译？

Swift 6.3 首次在正式发行版中提供了 Swift SDK for Android。我们拿 CrawlerBot 的一段字幕能力来试。它处理的是烧进画面的硬字幕。给一个本地视频文件和字幕所在的区域，SDK 把画面上的字提出来，变成带时间轴的文本，可以存成可编辑的 `.srt` 文件。

在 iOS 上，取帧识字和把连续识别结果合成字幕，这两步都已经用 Swift 实现了。**一行 Kotlin 或 Java 都不手写，能把这份 Swift 字幕能力搬到 Android 上多少？**

{{< video src="captions.mp4" >}}

*这段 3.5 秒的合成样片没有声音，画面里依次烧进两句字幕。可以[下载样片](captions.mp4)对照[参考 SRT](expected.srt)，两条字幕依次是“欢迎来到这里”（0–1.5 秒）和“明天我们出发”（2–3 秒）。*

第一句话在画面上连续出现好几帧，字幕文件里却只应该留一条。这份 Swift 的归并规则和起止时间怎么定，要看的就是现在这份 SDK 的实现。

## 原来的 Swift 实现怎样从画面里读出字幕？

iOS 版把这件事分成了前后两段。前半段用 AVFoundation 在指定时间取帧，再让 Vision 在字幕区域里识字，返回文字和位置。Swift 从每帧的识别行里挑出字幕文本，并记下取样时间。到了 `extractSrt` 的最后两行，视频图像已经用完了：

```swift
frames.sort { $0.timestamp < $1.timestamp }
return SRTWriter.serialize(entries: OCRSubtitleReducer.merge(frames: frames, endTimeLimit: duration))
```

`merge` 把连续采样里相同或足够相似的文字归并为一条字幕，把结尾限制在视频时长内。`serialize` 给每条加上序号和 SRT 时间码，返回字符串。如果 Android 也能给这段 Swift 相同的识别结果和时间，它就能按同一套规则生成字幕。

## Swift 早就能在 Android 上跑，这次新在哪里？

社区很早就在做这件事。Swift 项目曾列举 Spark 邮件客户端用 Swift 在 iOS、Android 和桌面端共享代码的实例。那些先行团队证明了这条路走得通，也自己解决过 Java 互操作等问题。今天再评估这条路，有一个条件已经变了：新的团队可以从 Swift 项目随正式版本分发的 Android SDK 起步。[Swift 项目对早期实践的回顾](https://www.swift.org/blog/exploring-the-swift-sdk-for-android/)

- **2025 年 10 月 24 日**，Swift Android 工作组推出 Android SDK 的每夜预览构建，开发者有了共同的试用入口。[工作组公告](https://www.swift.org/blog/nightly-swift-sdk-for-android/)
- **2026 年 3 月 24 日**，Swift 6.3 首次正式发布 **Swift SDK for Android**。发布说明明确把“让已有 Swift 包支持 Android”和“把 Swift 接入 Kotlin/Java 应用”列为用途。[Swift 6.3 发布说明](https://www.swift.org/blog/swift-6.3-released/)
- **2026 年 9 月 15 日**，Swift 6.4 的 Android SDK 改用长期支持版 NDK 30，并为运行库和使用默认 NDK 的 Swift 包提供 Android API 可用性标注。SwiftPM 中的 Swift Build 也支持了 Android，省去了此前的一步安装后脚本。[Swift 6.4 发布说明](https://www.swift.org/blog/swift-6.4-released/)

“正式支持”首先改变的是建库团队的起点。现在有可配套安装的编译工具、有发布说明、有能打开源码对照的 Kotlin 消费示例。它没有顺带为某个具体 Swift 包的所有依赖提供 Android 移植，也没有替团队决定支持哪些手机。

## 现有的 Swift 包要改哪里？

先顺着依赖把代码放到合适的 target。原先的 `SubtitleCore` 已有字幕条目、时间码和 SRT 写入器。我们把识别行的数据类型 `OCRLine` 和归并逻辑 `OCRSubtitleReducer` 从 Apple 的 OCR 模块移进核心。这样核心只接收文字、位置和时间，调用 Vision 的代码仍留在 Apple 模块。`OCRLine` 需要矩形坐标，我们给它加上 `import Foundation`，用 `#if canImport(CoreGraphics)` 包住原来的 `import CoreGraphics`。

接着改根目录的 `Package.swift`。SwiftPM 里，target 指定编译哪组源码，product 指定以什么形式把它交给调用方。这里两种产物都指向同一个 target：

```swift
.library(name: "SubtitleCore", targets: ["SubtitleCore"]),
.library(name: "SubtitleCoreAndroid", type: .dynamic, targets: ["SubtitleCore"]),
```

接下来才用到 **Swift SDK for Android**。在开发机上装好匹配的开源 Swift 工具链、目标 SDK 和 Android NDK 后，在包根目录构建刚定义的 product。以下是项目脚本实际传给 SwiftPM 的关键参数，示例把构建缓存放在仓库外。[Swift 官方入门](https://www.swift.org/documentation/articles/swift-sdk-for-android-getting-started.html)

```sh
swiftly run +6.4.3 swift build --product SubtitleCoreAndroid --configuration release \
  --swift-sdk swift-6.4.3-RELEASE_android --triple aarch64-unknown-linux-android28 \
  --static-swift-stdlib --scratch-path "${TMPDIR:-/tmp}/subtitle-android-build"
```

这里选的是 64 位 ARM 和 Android API 28，产物叫 `libSubtitleCoreAndroid.so`。要知道它是否真的能用，可以先写一个只有 Swift 的调用方，直接给它几条带时间的文字：

```swift
import SubtitleCore

let frames: [(timestamp: Double, text: String)] = [
    (0, "欢迎来到这里"), (0.5, "欢迎来到这里"), (1, "欢迎来到这里"),
    (1.5, ""), (2, "明天我们出发"), (2.5, "明天我们出发")
]
let entries = OCRSubtitleReducer.merge(frames: frames, endTimeLimit: 3)
print(SRTWriter.serialize(entries: entries), terminator: "")
```

我们把这段程序交叉编译后，在 **Android 9（API 28）arm64 模拟器**上从命令行运行。它实际加载上面的动态库，把六次手工给定的采样归并为两条字幕。取回输出，103 个字节与[参考 SRT](expected.srt)逐一相同。从给定识别结果到字幕文本，这一步的调用方和业务实现都用 Swift，也完全用不到 JVM。

把输入换回用户选的视频，还要有人在 Android 上打开媒体、取帧和识字。我们的 App 用 Android 媒体 API 取帧、用 ML Kit 识字，再通过一个手写的 Kotlin/JNI 接口把识别结果交给同一份 Swift。图中两列分别在各自的设备上从上往下执行。

![字幕 SDK 运行时架构：Android 取帧和识字后经 Kotlin 与 JNI 进入 SubtitleCore，iOS 用 AVFoundation 和 Vision 后直接调用 SubtitleCore。两端各自输出 SRT。](shared-core.png)

*图 1　深绿色部分就是刚才在 Android 命令行里跑通的字幕核心。iOS App 可以从 Swift 直接调用它，Android App 还需要一个 Kotlin 能调用的入口。*

## 怎样把跑通的 Swift 库交给 Android 应用？

上一步的 Swift SDK for Android 装在建库的机器上。轮到写 App 的同事，他需要的是一个能加进 Gradle、能在 Kotlin 中调用的字幕库。这样的业务 SDK 通常交付为 AAR，即 Android 库归档。图中两路产物解释了为什么单独给他一个 `.so` 还不够。

![构建与交付流程：Swift 按 ABI 编译出原生动态库，JVM 接口编成 classes.jar，两路产物进入 AAR，再由应用打包。](aar-delivery.png)

*图 2　Kotlin 编译时看见的是 `classes.jar` 里的接口。手机执行 Swift 函数时，加载的是与设备 ABI 匹配的 `.so`。*

Swift 官方用一个小应用演示了 Kotlin 消费方能看到什么。用户往输入框里写一段文字，按一下按钮就能看到 SHA-256 摘要。界面是 Kotlin 写的。Compose 按钮的 `onClick` 里只有一行和计算有关的代码：

```kotlin
hashResult.value = SwiftHashing.hash(input.value)
```

顺着 `hash` 找下去，会找到 Swift 包里的这个函数。它把输入字符串按 UTF-8 编码，交给 `swift-crypto` 计算摘要，再把结果作为字符串返回。

```swift
public func hash(_ input: String) -> String {
  SHA256.hash(data: Data(input.utf8)).description
}
```

两段代码在同一台 Android 手机上执行。`SwiftHashing` 是工具根据 Swift 接口生成的 Java 类，Kotlin 可以直接调用它。[按钮所在的 Kotlin 文件](https://github.com/swiftlang/swift-android-examples/blob/ff2879b577bb5cac1aec7371c049d570e750e7ec/hello-swift-java/hashing-app/src/main/java/com/example/hashingapp/MainActivity.kt#L76-L87) · [Swift 函数及其导入](https://github.com/swiftlang/swift-android-examples/blob/ff2879b577bb5cac1aec7371c049d570e750e7ec/hello-swift-java/hashing-lib/Sources/SwiftHashing/SwiftHashing.swift#L15-L24)

在这个 App 模块里，去掉 Android 界面相关依赖，`build.gradle.kts` 中与这次调用直接相关的是这两行：

```kotlin
implementation("org.swift.swiftkit:swiftkit-core:+")
implementation(project(":hello-swift-java-hashing-lib"))
```

第一行引入绑定使用的 SwiftKit 运行支持，`+` 是该示例的动态版本写法。第二行依赖同一 Gradle 工程里的哈希库模块。构建这个模块时，建库脚本把生成的 Java 源码交给 Android 构建系统，并把按 ABI 准备的动态库加入 `jniLibs`。[App 的依赖声明](https://github.com/swiftlang/swift-android-examples/blob/ff2879b577bb5cac1aec7371c049d570e750e7ec/hello-swift-java/hashing-app/build.gradle.kts#L56-L66) · [建库脚本](https://github.com/swiftlang/swift-android-examples/blob/ff2879b577bb5cac1aec7371c049d570e750e7ec/hello-swift-java/hashing-lib/build.gradle)

**谁需要安装 Swift 编译器，取决于谁从源码构建这个库。** Android 团队拿到预制 AAR，且所需运行依赖已随包提供或由 Gradle 声明时，可以只用现有 Android 工具链。官方示例和 CrawlerBot 的开发工程都从源码构建库。这种接法要求构建机准备 Swift 工具链；我们也因此可以分别验证 Debug 和 Release 两种产物。

在 CrawlerBot 里，Gradle 构建脚本把 SwiftPM 当作外部构建步骤接进来。工程里每个需要原生库的构建变体都对应一次 `swift build`，变体的配置和 ABI 决定这次构建的参数。为了让不同产物互不覆盖，脚本按配置和 ABI 给每次构建安排单独的目录，Release 的 aarch64 产物不会写进 Debug 的目录里。

Gradle 最终要拿到的是这次生成的 `.so`，关键是路径要对齐。脚本用与目标变体相同的 `--configuration`、SDK 和 triple 再跑一次 `swift build --show-bin-path`，让 SwiftPM 报出这一次真正的输出目录，再从这个目录把 `.so` 收进对应的 `jniLibs`。这样 Gradle 打包某个变体时，取到的就是为该变体编译的那份库，而不是上次构建留下的另一份。

## Kotlin 和 Swift 之间，要自己写多少桥接代码？

如果还希望库作者连 Java 包装也不用手写，刚才的哈希函数给了一个可以照着试的例子。它公开一个 Swift `String` 参数和一个 `String` 返回值，`swift-java` 的 `jextract` 为它生成 Java 包装类和 JNI 绑定。这里的调用方向是 Java/Kotlin 调 Swift，在 Android 上选 **JNI 模式**。换成字幕库自己的条目类型，还需要检验生成的接口是否适合调用者；我们这次实际交付的是下面的手写接口。[swift-java 0.7.0 文档](https://github.com/swiftlang/swift-java/blob/0.7.0/README.md)

读文档时还会看到 `FFM`，它和 `JNI` 一样属于 JVM 调 Swift 这个方向，只是走的是外部函数接口，实现路径不同。反方向 Swift 调 Java 用的是另一组绑定，不是把 `jextract` 调个头就能用。

回到字幕库。上面的纯 Swift 程序可以直接 `import SubtitleCore`，而 Kotlin 编译器需要 JVM 可见的方法。拿“已有字幕条目，导出 SRT”这个最小接口来看，应用只传条目；库内的 `ensureNativeLibraryLoaded()` 加载 `SubtitleCoreAndroid`，`encodeEntries` 把条目编成 JSON，再交给声明为 `external` 的方法。下面两处摘录来自 Kotlin 的 `Subtitles` 对象：

```kotlin
fun toSrt(entries: List<SubtitleEntry>): String {
    ensureNativeLibraryLoaded()
    return toSrtJson(encodeEntries(entries))
}

@JvmStatic
external fun toSrtJson(json: String): String
```

到 Swift 端，可以沿着同一个方法名找到实现。项目用 `@_cdecl` 导出 JNI 按命名约定查找的符号。这里接受 JVM 的 `jstring`；辅助函数处理字符串转换和条目解码，真正决定 SRT 格式的是共享库里的 `SRTWriter.serialize`。

```swift
@_cdecl("Java_org_crawlerbot_subtitle_Subtitles_toSrtJson")
public func subtitlesToSrtJson(
    env: UnsafeMutablePointer<JNIEnv?>,
    clazz: jclass,
    json: jstring
) -> jstring? {
    serializeSubtitleEntries(env, json, using: SRTWriter.serialize)
}
```

为什么还要在 Kotlin 侧测一次？下面的断言取自 Android 设备测试。`👋` 在 UTF-16 中占两个码元；如果桥接层用错长度，Swift 里的格式化测试可以全绿，Android 用户拿到的字幕仍可能少一个字符。

```kotlin
val actual = Subtitles.toSrt(listOf(SubtitleEntry(7, 0.125, 1.5, "你好 👋")))
val expected = "7\n00:00:00,125 --> 00:00:01,500\n你好 👋\n"

assertEquals(expected, actual)
assertArrayEquals(expected.toByteArray(Charsets.UTF_8), actual.toByteArray(Charsets.UTF_8))
```

手写这层接口，也就接手了导出符号、字符串转换和 R8 混淆保留规则的维护。能由工具生成的绑定可以省下这部分手工工作。对两种接法，调用者都需要清晰的行为约定，例如空输入返回什么、失败怎样传回、异步操作由谁取消。

## 哪些 Swift 代码值得带过去？

字幕案例里，值得共享的是用户在两端都看得见的行为：同一句话连续出现在三帧里，导出时仍然只有一条。换成漫画离线书库，这样的规则也很好找。用户已经下载过一章，随后刷新两页内容，却只收到第一页。如果新清单顶掉旧清单，原本能看的章节就坏了。`ManhuarenCore` 在持锁的 `publish()` 中，先执行下面两项检查，之后才写清单并交换目录：

```swift
guard !state.closed else { throw ManhuarenLibraryError.closed }
guard state.completed == pageFiles.count else { throw ManhuarenLibraryError.incomplete }
```

Android 宿主负责取图并校验。Kotlin 测试在只写一页时尝试发布，然后重新打开书库，检查读到的仍是旧页。是否允许半章覆盖整章，这个产品决定只需在一处 Swift 实现里维护。

在同一个项目里，这条路覆盖了四类库，各自共用的部分并不相同。

| 业务能力 | 两端共用的 Swift 实现 | 仍由平台或其他库承担 |
| --- | --- | --- |
| 字幕 `SubtitleCore` | 区域估算、识别结果归并、词时间对齐和字幕序列化 | iOS、Android 各自取帧和识字 |
| HLS 点播下载 `HLSDownloadCore` | 分片下载编排、进度、取消和输出管理 | FFmpeg 重封装，宿主决定文件保存位置 |
| 直播与节目源订阅 `XPTVLivePlaylistCore` | M3U/JSON 解析和站点身份计算 | Android 用 Kotlin 管理订阅持久化与选择恢复 |
| 漫画离线书库 `ManhuarenCore` | 章节清单、旧格式兼容、整章提交规则 | 宿主取图、校验和展示，底层目录交换按平台实现 |

表里有纯计算，也有管理文件和异步任务的库。Swift 可以承担后两类工作。决定移植成本的往往是**依赖关系**：文本规则只依赖能在目标平台编译的代码，迁移范围就很小；HLS 的 Swift 编排可以共用，但它调用的 FFmpeg 也必须为 Android ABI 构建。如果现有 Swift 包大部分代码都在使用 AVFoundation、Vision 或 UIKit，Android 工具链不会自动提供对应框架。团队首先要找出独立于这些框架、值得共同维护的部分。

这也是为什么我们的独立 Android 浏览器 SDK 采用 Kotlin 和 WebView，发票识别库采用 Kotlin 和 ML Kit。离线语音识别由 Android 后端提供词和时间，再交给 Swift 做分段与修订。超分、插帧在 OnDeviceKit 媒体路径上做过候选实验，正式产品尚未接入。用同一个 App 展示这些功能，和用同一种语言实现它们，是两个不同的工程决定。

## 收益可以拿什么证明，成本又该怎么算？

**收益最容易在一次规则变更里看见。** 比如用户把“明天我们出发”改成“明天，我们出发”，我们要求保留三个词原来的起止时间与置信度。若改成“明天下午我们出发”，凭空多出来的“下午”无法与原始语音对齐，这次修订应整体拒绝。这条规则在共享 Swift 中维护，Android 通过 Kotlin 接口验证。断网真机的输出中，拒绝修订后的 SRT 与原文逐字节一致。对维护者来说，下次改规则有一处实现和一组明确的预期；两个平台仍要各测自己的入口。

**包体要在交付层面量。** 我们实测使用 Swift 和对应 Android SDK 6.4.3、JDK 17，支持目标为 `arm64-v8a`、API 28 及以上。一份 Release 字幕 AAR 压缩后是 **21,629,577 字节**。解压后，单个业务库 `libSubtitleCoreAndroid.so` 是 **54,062,600 字节**；这次构建静态链接了 Swift 标准库，归档里还包含 `libc++_shared.so`。这些数字来自一份具体产物。若要估算用户多下载多少，应对比同一宿主、同一 ABI 接入前后的发布包。我们没有测这个差值，也没有 Swift 与 Kotlin 在同一算法上的性能对照。

**操作系统的差异仍要在设备上找。** 同一份 Swift 归并规则，在 Android 9 模拟器上曾导出晚半秒的字幕。最终查到，样片的视频轨相对展示时间有 0.2 秒的媒体起点偏移，旧系统按另一套时钟取到了不同的帧，离散采样后在字幕边界表现为半秒。修正在取帧处。随后，iPhone 和 Android 15 真机断网对同一段视频各导出两次，一次固定区域、一次自动区域。四份字幕都是 103 字节，独立读回后逐字节相同。HLS 的真机验收则打开导出的 MP4，在 0.5 秒处实际解出一帧。这里 API 28 的结论来自 arm64 模拟器，Android 9 实体机仍待验证；API 28 也是这个项目的最低支持版本。

还有一类差异发生在页面切换的时候。在早期的 React Native Demo 里，如果字幕页还在处理上一部片子，用户离开页面后马上选一部新片进来，会拿到 `E_BUSY`。上一次的解码和识别还没收尾，页面已经切走，新的操作就撞了上去。改法写在宿主页面：让新操作先等待上一个原生任务收尾，同时用既有的请求身份核对把已经过期的回调忽略掉，免得旧结果回来写进新片子的预览。等待和忽略缺一不可——只等不忽略，旧任务迟到的回调还会盖掉新预览；只忽略不等，旧任务占着的资源不释放，新操作照样起不来。共享的 Swift 归并代码不用动，等待和核对都留在页面这一层。

回归用的还是当初触发问题的那个手势。在上一部片子还没处理完时离开字幕页，立刻选一部空白片子进来，确认新的预览里不会出现旧片子的字幕。

有些成本甚至不必等第一份媒体出错才看得见。如果要向宿主公开异步接口，最好在试用时就问清楚“结果在哪个线程回来”。例如 `swift-java` 的 Android 文档指出，在没有宿主集成时，切到 Swift 主执行器的任务默认不会自行在 Android UI 线程上运行。一个只暴露同步哈希函数的样例碰不到这个问题，提供 UI 回调的 SDK 会碰到。决定要维护哪些接口，也就决定了下一次升级时要验证什么。[swift-java 的 Android 集成说明](https://github.com/swiftlang/swift-java/blob/main/Sources/SwiftJavaDocumentation/Documentation.docc/Android.md)

## 如果手里已经有一个 Swift 包

可以先从包里挑一个 Android 用户真的需要，而且团队已经能说清成功、失败结果的接口。先读它的依赖树，尤其留意条件编译、Apple 专有框架和预编译二进制。再用一个只依赖成品 AAR 的小型 Kotlin 应用，在计划支持的 ABI 和系统上调用它。如果 Android 开发者拿到成品后还必须研究 Swift 的内部对象或自行收拾任务生命周期，就已经找到了下一轮接口设计该改的地方。

值得继续投入的信号很具体：**下一次业务规则发生改变时，能改一份 Swift 实现，让 Kotlin 用户仍通过原有接口得到经过验证的新行为**。若大多数工作都花在重新接入本机 UI、权限、编解码器和识别模型上，团队也可以把共享范围收在其中一个小库。Swift 的 Android 支持让这个选择可以按库来做。

想实际看一次“Kotlin 按钮调用 Swift”，可以从[官方最小应用](https://github.com/swiftlang/swift-android-examples/tree/main/hello-swift-java)开始。想检验自己已有的媒体 SDK，可以用我们的[两秒明文 HLS 样本](hls-vod.zip)，或者下载[字幕视频](captions.mp4)和[参考 SRT](expected.srt)，与设备保存的结果做字节比较。
