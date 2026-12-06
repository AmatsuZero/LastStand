---
title: "Swift 正式支持 Android，对 SDK 开发者意味着什么？"
date: 2026-12-06T19:07:00+08:00
draft: true
description: "用一个视频字幕库完整走一遍 Swift SDK for Android：旧包要改哪里，哪些逻辑能原样跑，又怎样交付成 Kotlin 能调用的 AAR。"
tags: ["Swift", "Android", "Kotlin", "JNI", "SwiftPM", "Gradle", "SDK"]
categories: ["工程化"]
---

一部 iPhone、一台 Android 手机，同一段 3.5 秒的视频，各导出两次字幕。四份 SRT 都是 103 个字节，逐字节相同。

这份字幕能力处理的是烧进画面的硬字幕。给它一个本地视频和字幕所在区域，它把画面上的字提出来，变成带时间轴的文本，可以存成可编辑的 `.srt`。

{{< video src="captions.mp4" >}}

*3.5 秒的合成样片，没有声音，画面里依次烧进两句字幕。可以[下载样片](captions.mp4)对照[参考 SRT](expected.srt)：第一句“欢迎来到这里”在 0–1.5 秒，第二句“明天我们出发”在 2–3 秒，两条都只应该出现一次。*

第一句在画面上连续出现了好几帧，字幕文件里却只留一条。哪些帧算同一句、起止时间怎么定、毫秒怎么舍入——这些规则决定了导出的字幕长什么样，也正是这次要跨平台共享的部分。

规则只有一份，写在 Swift 里。它被交叉编译成 Android 的动态库，隔一层 JNI 交给 Kotlin；字幕怎么合并、时间码怎么算，一行都没有重写。

在官方 SDK 出现之前，把 Swift 送进 Android 应用是少数团队的活：自己搭工具链、自己写 Java 互操作、自己解决打包。2026 年 3 月，Swift 6.3 第一次把 Swift SDK for Android 放进正式发行版；今年 9 月的 6.4 又把 Android 工具链换到 LTS 版 NDK，SwiftPM 里的 Swift Build 开始支持 Android，安装完不用再补一步脚本。对写 SDK 的人来说，问题于是从“能不能跑”变成“哪一段值得搬、搬过去要付什么代价”。

我们拿 CrawlerBot 的字幕能力完整走了一遍：改包结构、交叉编译、打成 AAR、处理 Kotlin 与 Swift 的边界，最后在 Android 9 上追一个半秒的时间误差。这篇文章按这条链路回答三个问题：原有 Swift 代码要改哪里，哪些逻辑能原样跑在 Android 上，又怎样把它交到 Kotlin 手里。

先把结论放在前面：

- **能共享的**：归并、时间码、序列化这些纯规则，归并逻辑本身没有改，编成动态库后在 Android 上算出的 SRT 与原实现逐字节相同。
- **要各写一套的**：取帧和识字。iOS 用 AVFoundation 加 Vision，Android 用系统媒体 API 加 ML Kit。
- **要额外交付的**：一个 JVM 接口。Kotlin 编译时看 `classes.jar`，运行时加载对应 ABI 的 `.so`，两者一起装进 AAR。

## 一条字幕是怎么生成的

iOS 版把这件事分成两段。前半段用 AVFoundation 在指定时间取帧，再让 Vision 在字幕区域里识字，返回文字和位置；Swift 从每帧的识别行里挑出字幕文本，记下取样时间。后半段是纯计算，落在 `extractSrt` 的最后两行：

```swift
frames.sort { $0.timestamp < $1.timestamp }
return SRTWriter.serialize(entries: OCRSubtitleReducer.merge(frames: frames, endTimeLimit: duration))
```

`merge` 把连续采样里相同或足够相似的文字并成一条，把结尾限制在视频时长内；`serialize` 给每条加上序号和 SRT 时间码。走到这里，视频图像已经用完了，输入只剩“文字、位置、时间”。

这条分界线不是为移植才画的，但它决定了移植的成本。前半段依赖 AVFoundation 和 Vision，Android 上没有对应物；后半段只依赖 Foundation。如果 Android 能给出同样的识别结果和时间，后半段就能按同一套规则产出字幕。

## 这次“正式支持”，新在哪

社区很早就在做这件事。Swift 项目曾列举 Spark 邮件客户端用 Swift 在 iOS、Android 和桌面端共享代码的实例；那些先行团队证明了路走得通，也各自解决过 Java 互操作、工具链和打包的问题。[Swift 项目对早期实践的回顾](https://www.swift.org/blog/exploring-the-swift-sdk-for-android/)

今天再评估，变化不在可行性，在起点：新团队可以从正式版本分发的 Android SDK 起步，有配套工具链、发布说明，也有能打开源码对照的 Kotlin 示例。

- **2025 年 10 月 24 日**，Android 工作组放出每夜预览构建，开发者第一次有了共同的试用入口。[工作组公告](https://www.swift.org/blog/nightly-swift-sdk-for-android/)
- **2026 年 3 月 24 日**，Swift 6.3 首次在正式发行版中提供 **Swift SDK for Android**，发布说明把“让已有 Swift 包支持 Android”和“把 Swift 接入 Kotlin/Java 应用”列为用途。[Swift 6.3 发布说明](https://www.swift.org/blog/swift-6.3-released/)
- **2026 年 9 月 15 日**，Swift 6.4 的 Android SDK 换用长期支持版 NDK 30，为运行库和使用默认 NDK 的 Swift 包加上 Android API 可用性标注；SwiftPM 里的 Swift Build 也开始支持 Android，省掉了此前的一步安装后脚本。[Swift 6.4 发布说明](https://www.swift.org/blog/swift-6.4-released/)

边界也要说清楚。官方支持没有替某个 Swift 包移植依赖，没有替团队决定支持哪些 ABI 和最低系统版本，也不会把 AVFoundation、Vision 这类框架搬到 Android；官方文档写明的重点是共享业务逻辑、算法和数据模型，而不是提供一套统一的 GUI 方案。它给的是一个可信的起点，剩下的工程判断仍在自己手里。

## 把旧包编到 Android

### 先把代码分对层

原先的 `SubtitleCore` 已经有字幕条目、时间码和 SRT 写入器。我们把识别行的数据类型 `OCRLine` 和归并逻辑 `OCRSubtitleReducer` 从 Apple 的 OCR 模块移进核心，让核心只接收文字、位置和时间；调用 Vision 的代码仍留在 Apple 模块。

`OCRLine` 需要矩形坐标。我们把 `import CoreGraphics` 换成 `import Foundation`，再用 `#if canImport(CoreGraphics)` 包住原来那句。Apple 平台的行为不变，Android 上也能编译。

### 两个 product，一次交叉编译

接着改根目录的 `Package.swift`。SwiftPM 里，target 指定编译哪组源码，product 指定以什么形式把它交给调用方。这里两种产物指向同一个 target：

```swift
.library(name: "SubtitleCore", targets: ["SubtitleCore"]),
.library(name: "SubtitleCoreAndroid", type: .dynamic, targets: ["SubtitleCore"]),
```

在开发机上装好匹配的开源 Swift 工具链、目标 SDK 和 Android NDK 后，在包根目录构建 Android 那个 product。下面是项目脚本实际传给 SwiftPM 的关键参数，构建缓存放在仓库外：

```sh
swiftly run +6.4.3 swift build --product SubtitleCoreAndroid --configuration release \
  --swift-sdk swift-6.4.3-RELEASE_android --triple aarch64-unknown-linux-android28 \
  --static-swift-stdlib --scratch-path "${TMPDIR:-/tmp}/subtitle-android-build"
```

选的是 64 位 ARM 和 Android API 28，产物叫 `libSubtitleCoreAndroid.so`。

### 先让纯 Swift 调用方跑通

在接 Android App 之前，先写一个只有 Swift 的调用方，直接给它几条带时间的文字：

```swift
import SubtitleCore

let frames: [(timestamp: Double, text: String)] = [
    (0, "欢迎来到这里"), (0.5, "欢迎来到这里"), (1, "欢迎来到这里"),
    (1.5, ""), (2, "明天我们出发"), (2.5, "明天我们出发")
]
let entries = OCRSubtitleReducer.merge(frames: frames, endTimeLimit: 3)
print(SRTWriter.serialize(entries: entries), terminator: "")
```

把这段程序交叉编译后，在 **Android 9（API 28）arm64 模拟器**上从命令行运行。它加载上面的动态库，把六次手工采样并成两条字幕；取回输出，103 个字节与[参考 SRT](expected.srt)逐一相同。这一步的调用方和业务实现都是 Swift，完全没有 JVM。

这个结果只证明规则能跑，不证明真实链路能跑。输入要换成用户选的视频，还得有人在 Android 上打开媒体、取帧、识字，再把结果递进同一个动态库。我们的 App 用 Android 媒体 API 取帧、用 ML Kit 识字，中间隔一个手写的 Kotlin/JNI 接口。图中两列分别在各自的设备上从上往下执行。

![字幕 SDK 运行时架构：Android 取帧和识字后经 Kotlin 与 JNI 进入 SubtitleCore，iOS 用 AVFoundation 和 Vision 后直接调用 SubtitleCore。两端各自输出 SRT。](shared-core.png)

*图 1　深绿色部分就是刚才在 Android 命令行里跑通的字幕核心。iOS App 可以从 Swift 直接调用它；Android App 还需要一个 Kotlin 能调用的入口。*

## 交付给 Kotlin：AAR 里装了什么

建库机器上装的 Swift SDK，写 App 的同事不需要。他要的是一个能加进 Gradle、能在 Kotlin 里调用的库。这样的业务 SDK 通常交付为 AAR（Android 库归档），原因在两种产物的分工：Kotlin 编译器需要 JVM 可见的方法签名，方法体却在原生库里。AAR 把两边装在一起——`classes.jar` 提供接口，`jni/<abi>/*.so` 提供实现。

![构建与交付流程：Swift 按 ABI 编译出原生动态库，JVM 接口编成 classes.jar，两路产物进入 AAR，再由应用打包。](aar-delivery.png)

*图 2　Kotlin 编译时看见的是 `classes.jar` 里的接口。手机执行 Swift 函数时，加载的是与设备 ABI 匹配的 `.so`。*

Swift 官方用一个小应用演示了消费方能看到什么。用户往输入框里写一段文字，按一下按钮就能看到 SHA-256 摘要。界面是 Kotlin 写的，Compose 按钮的 `onClick` 里只有一行和计算有关的代码：

```kotlin
hashResult.value = SwiftHashing.hash(input.value)
```

`SwiftHashing` 是工具根据 Swift 接口生成的 Java 类。顺着 `hash` 找下去，会找到 Swift 包里的这个函数：把输入按 UTF-8 编码，交给 `swift-crypto` 算摘要，再把结果作为字符串返回。

```swift
public func hash(_ input: String) -> String {
  SHA256.hash(data: Data(input.utf8)).description
}
```

两段代码在同一台 Android 手机上执行。[按钮所在的 Kotlin 文件](https://github.com/swiftlang/swift-android-examples/blob/ff2879b577bb5cac1aec7371c049d570e750e7ec/hello-swift-java/hashing-app/src/main/java/com/example/hashingapp/MainActivity.kt#L76-L87) · [Swift 函数及其导入](https://github.com/swiftlang/swift-android-examples/blob/ff2879b577bb5cac1aec7371c049d570e750e7ec/hello-swift-java/hashing-lib/Sources/SwiftHashing/SwiftHashing.swift#L15-L24)

这个 App 模块里，去掉 Android 界面相关依赖，与这次调用直接相关的是两行：

```kotlin
implementation("org.swift.swiftkit:swiftkit-core:+")
implementation(project(":hello-swift-java-hashing-lib"))
```

第一行引入绑定使用的 SwiftKit 运行支持，`+` 是示例里的动态版本写法；第二行依赖同一 Gradle 工程里的哈希库模块。构建这个模块时，建库脚本把生成的 Java 源码交给 Android 构建系统，并把按 ABI 准备的动态库放进 `jniLibs`。[App 的依赖声明](https://github.com/swiftlang/swift-android-examples/blob/ff2879b577bb5cac1aec7371c049d570e750e7ec/hello-swift-java/hashing-app/build.gradle.kts#L56-L66) · [建库脚本](https://github.com/swiftlang/swift-android-examples/blob/ff2879b577bb5cac1aec7371c049d570e750e7ec/hello-swift-java/hashing-lib/build.gradle)

**谁需要装 Swift 编译器，取决于谁从源码构建这个库。** Android 团队拿到预制 AAR，且所需运行依赖已随包提供或由 Gradle 声明时，用现有 Android 工具链就够了。官方示例和我们的工程都从源码构建，所以构建机要准备 Swift 工具链——好处是 Debug 和 Release 两种产物都能分别验证。

在 CrawlerBot 里，Gradle 把 SwiftPM 当作外部构建步骤接进来。每个需要原生库的构建变体对应一次 `swift build`，变体的配置和 ABI 决定这次构建的参数；脚本按配置和 ABI 给每次构建安排单独的目录，Release 的 aarch64 产物不会写进 Debug 目录。

Gradle 最终要拿到的是这一次生成的 `.so`，关键是路径对齐。脚本用与目标变体相同的 `--configuration`、SDK 和 triple 再跑一次 `swift build --show-bin-path`，让 SwiftPM 报出真正的输出目录，再从这个目录把 `.so` 收进对应的 `jniLibs`。这样打包某个变体时，取到的就是为该变体编译的那份库，而不是上次构建留下的另一份。

## 桥接代码要写多少

前面那个哈希函数是可以照着试的例子：它公开一个 `String` 参数和一个 `String` 返回值，`swift-java` 的 `jextract` 能为它生成 Java 包装类和 JNI 绑定。换成字幕库自己的条目类型，生成结果还得检查是否适合调用者；这次实际交付的是手写接口。

拿“已有字幕条目，导出 SRT”这个最小接口来看，应用只传条目；库里的 `ensureNativeLibraryLoaded()` 加载 `SubtitleCoreAndroid`，`encodeEntries` 把条目编成 JSON，再交给声明为 `external` 的方法：

```kotlin
fun toSrt(entries: List<SubtitleEntry>): String {
    ensureNativeLibraryLoaded()
    return toSrtJson(encodeEntries(entries))
}

@JvmStatic
external fun toSrtJson(json: String): String
```

Swift 端沿同一个方法名找到实现。项目用 `@_cdecl` 导出 JNI 按命名约定查找的符号；这里接住 JVM 的 `jstring`，辅助函数处理字符串转换和条目解码，真正决定 SRT 格式的仍是共享库里的 `SRTWriter.serialize`：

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

为什么还要在 Kotlin 侧再测一次？下面这段断言取自 Android 设备测试。`👋` 在 UTF-16 里占两个码元；桥接层如果把长度算错，Swift 侧的格式化测试可以全绿，Android 用户拿到的字幕却会少一个字符。

```kotlin
val actual = Subtitles.toSrt(listOf(SubtitleEntry(7, 0.125, 1.5, "你好 👋")))
val expected = "7\n00:00:00,125 --> 00:00:01,500\n你好 👋\n"

assertEquals(expected, actual)
assertArrayEquals(expected.toByteArray(Charsets.UTF_8), actual.toByteArray(Charsets.UTF_8))
```

手写这层接口，也就接手了导出符号、字符串转换和 R8 混淆保留规则的维护。接口签名足够简单时，可以让工具代劳：`swift-java` 在 Android 上走 **JNI 模式**，`jextract` 生成 Java 包装类和 JNI 绑定。读文档时还会看到 `FFM`，它和 `JNI` 一样是 JVM 调 Swift，只是走外部函数接口，实现路径不同；反方向 Swift 调 Java 用的是另一组绑定，不是把 `jextract` 调个头就能用。[swift-java 0.7.0 文档](https://github.com/swiftlang/swift-java/blob/0.7.0/README.md)

不管哪种接法，调用方都需要清晰的行为约定：空输入返回什么、失败怎样传回、异步操作由谁取消。工具能省下样板代码，省不掉这些决定。

## 哪些代码值得共享

判断标准不是代码量，是依赖。字幕案例里值得共享的，是两端用户都看得见的行为：同一句话连续出现在几帧里，导出时仍然只有一条。

漫画离线书库是另一个例子。用户已经下载过一章，随后刷新两页内容，却只收到第一页；如果新清单顶掉旧清单，原本能看的章节就坏了。`ManhuarenCore` 在持锁的 `publish()` 里先做两项检查，之后才写清单、交换目录：

```swift
guard !state.closed else { throw ManhuarenLibraryError.closed }
guard state.completed == pageFiles.count else { throw ManhuarenLibraryError.incomplete }
```

Android 宿主负责取图和校验。Kotlin 测试在只写一页时尝试发布，然后重新打开书库，检查读到的仍是旧页。“是否允许半章覆盖整章”这个产品决定，只在一处 Swift 实现里维护。

同一个项目里，这条路覆盖了四类库，各自共用的部分并不相同：

| 业务能力 | 两端共用的 Swift 实现 | 仍由平台或其他库承担 |
| --- | --- | --- |
| 字幕 `SubtitleCore` | 区域估算、识别结果归并、词时间对齐和字幕序列化 | iOS、Android 各自取帧和识字 |
| HLS 点播下载 `HLSDownloadCore` | 分片下载编排、进度、取消和输出管理 | FFmpeg 重封装，宿主决定文件保存位置 |
| 直播与节目源订阅 `XPTVLivePlaylistCore` | M3U/JSON 解析和站点身份计算 | Android 用 Kotlin 管理订阅持久化与选择恢复 |
| 漫画离线书库 `ManhuarenCore` | 章节清单、旧格式兼容、整章提交规则 | 宿主取图、校验和展示，底层目录交换按平台实现 |

表里有纯计算，也有管理文件和异步任务的库，Swift 都能承担。真正决定移植成本的是**依赖关系**：文本规则只依赖能在目标平台编译的代码，迁移范围就很小；HLS 的 Swift 编排可以共用，但它调用的 FFmpeg 也必须为 Android ABI 构建。如果现有 Swift 包大部分代码都在使用 AVFoundation、Vision 或 UIKit，Android 工具链不会自动补上这些框架，团队得先找出独立于它们、值得共同维护的部分。

这也是为什么我们的独立 Android 浏览器 SDK 用 Kotlin 和 WebView，发票识别库用 Kotlin 和 ML Kit；离线语音识别由 Android 后端给出词和时间，再交给 Swift 做分段与修订；超分、插帧在 OnDeviceKit 媒体路径上做过候选实验，正式产品还没有接入。用同一个 App 展示这些功能，和用同一种语言实现它们，是两个不同的工程决定。

## 收益、包体与平台差异

**收益最容易在一次规则变更里看见。** 比如用户把“明天我们出发”改成“明天，我们出发”，我们要求保留三个词原来的起止时间与置信度；如果改成“明天下午我们出发”，凭空多出来的“下午”无法与原始语音对齐，这次修订就应整体拒绝。规则在共享 Swift 里维护，Android 通过 Kotlin 接口验证。断网真机的输出中，拒绝修订后的 SRT 与原文逐字节一致。对维护者来说，下次改规则只有一处实现和一组明确的预期；两个平台仍要各测自己的入口。

**包体要在交付层面量。** 我们实测使用 Swift 和对应 Android SDK 6.4.3、JDK 17，目标为 `arm64-v8a`、API 28 及以上。一份 Release 字幕 AAR 压缩后是 **21,629,577 字节**；解压后，单个业务库 `libSubtitleCoreAndroid.so` 是 **54,062,600 字节**——这次构建静态链接了 Swift 标准库，归档里还包含 `libc++_shared.so`。这些数字来自一份具体产物。要估算用户多下载多少，应对比同一宿主、同一 ABI 接入前后的发布包；这个差值我们没有测，Swift 与 Kotlin 在同一算法上的性能对照也没有做。

**平台差异仍要在设备上找。** 同一份 Swift 归并规则，在 Android 9 模拟器上曾导出晚半秒的字幕：样片的视频轨相对展示时间有 0.2 秒的媒体起点偏移，旧系统按另一套时钟取到了不同的帧，离散采样后在字幕边界放大成半秒。修正在取帧处，不在字幕规则里。修复后，API 28 和 API 37 两台 arm64 模拟器上的共享字幕用例全部通过。随后 iPhone 和一台 Android 15 真机（TECNO KM9）断网对同一段视频各导出两次，一次固定区域、一次自动区域，四份字幕都是 103 字节，独立读回后逐字节相同。HLS 的真机验收则打开导出的 MP4，在 0.5 秒处实际解出一帧。API 28 的结论来自 arm64 模拟器，Android 9 实体机仍待验证；API 28 也是这个项目的最低支持版本。

还有一类差异发生在页面切换的时候。早期的 React Native Demo 里，如果字幕页还在处理上一部片子，用户离开页面后马上选一部新片进来，会拿到 `E_BUSY`：上一次的解码和识别还没收尾，新的操作就撞了上去。改法写在宿主页面——让新操作先等待上一个原生任务收尾，同时用既有的请求身份核对，把已经过期的回调忽略掉。只等不忽略，旧任务迟到的回调会盖掉新预览；只忽略不等，旧任务占着资源，新操作照样起不来。共享的 Swift 归并代码不用动。

回归用的还是当初触发问题的那个手势：上一部片子还没处理完就离开字幕页，立刻选一部空白片子进来，确认新的预览里不会出现旧片子的字幕。

有些成本不必等第一份媒体出错才看得见。如果要向宿主公开异步接口，最好在试用时就问清楚“结果在哪个线程回来”。`swift-java` 的 Android 文档指出，在没有宿主集成时，切到 Swift 主执行器的任务默认不会自行跑在 Android UI 线程上；一个只暴露同步哈希函数的样例碰不到这个问题，提供 UI 回调的 SDK 会碰到。[swift-java 的 Android 集成说明](https://github.com/swiftlang/swift-java/blob/main/Sources/SwiftJavaDocumentation/Documentation.docc/Android.md)

## 如果手里已经有一个 Swift 包

可以先做三件事：

1. 从包里挑一个 Android 用户真的需要、而且团队能说清成功与失败结果的接口。
2. 读它的依赖树，尤其留意条件编译、Apple 专有框架和预编译二进制。
3. 用一个只依赖成品 AAR 的小型 Kotlin 应用，在计划支持的 ABI 和系统上调用它。

如果 Android 开发者拿到成品后还必须研究 Swift 的内部对象，或者自己收拾任务生命周期，就已经找到了下一轮接口设计该改的地方。

值得继续投入的信号很具体：**下一次业务规则发生变化时，能改一份 Swift 实现，让 Kotlin 用户通过原有接口拿到经过验证的新行为**。如果大部分工作都花在重新接入本机 UI、权限、编解码器和识别模型上，就把共享范围收在一个小库里。Swift 的 Android 支持让这个选择可以按库来做。

想实际看一次“Kotlin 按钮调用 Swift”，可以从[官方最小应用](https://github.com/swiftlang/swift-android-examples/tree/main/hello-swift-java)开始。想检验自己已有的媒体 SDK，可以用我们的[两秒明文 HLS 样本](hls-vod.zip)，或者下载[字幕视频](captions.mp4)和[参考 SRT](expected.srt)，与设备保存的结果做字节比较：

```sh
ffprobe -v error -select_streams v:0 -show_entries stream=time_base -of default=nw=1 captions.mp4
ffprobe -v trace captions.mp4 2>&1 | grep 'media time:'
cmp expected.srt actual.srt
shasum -a 256 expected.srt actual.srt
```

参考字幕的 SHA-256 是 `97475d48fedf502f3b114b5b87caf3efb2eb87607dbcb749415da2a017bc6abb`。如果 `cmp` 报差异，先打开两份 SRT，看差在文字、时间还是换行；文字一致而时间不同，就回到那个具体时刻，分别记录传给取帧器的时间和写回字幕的时间——当初那半秒就是这样找到的。
