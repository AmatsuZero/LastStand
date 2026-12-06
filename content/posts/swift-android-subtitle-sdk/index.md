---
title: "用 Swift 做 Android 字幕 SDK"
date: 2026-12-06T19:07:00+08:00
draft: false
description: "从 Kotlin 调用 Swift、用 Gradle 打包 AAR，到追查 Android 9 字幕为什么晚半秒。附同一段合成 MP4、参考 SRT 和复验命令。"
tags: ["Swift", "Android", "Kotlin", "JNI", "SwiftPM", "Gradle", "字幕"]
categories: ["工程化"]
---

Android 9 模拟器上，一段 3.5 秒的视频导出了两句字幕。字都认对了，第一句却多挂了半秒，第二句也迟了半秒才出现。用来合并文字、写出 SRT 的 Swift 代码和 iPhone 上的是同一份。要解释这半秒，得从 Kotlin 第一次调通 Swift 说起。

## 哪些代码值得两端共用

我们已有一套 Apple 端使用的字幕规则。给同一批带时间的文字，哪些行属于字幕、相邻帧何时合并、毫秒如何舍入，Android 应该得到相同的答案。于是把这些规则留在 Swift 的 `SubtitleCore`，对 Android 宿主交付 AAR。后来做标点和姓名修订，两端也共用保留词时间、拒绝无效修改的规则。

视频从哪里来、怎样得到一帧、谁来识字，则各自接系统。iOS 用 AVFoundation 取帧、Vision 做 OCR；Android 用 `MediaMetadataRetriever` 取帧、ML Kit 做 OCR。系统选片和保存由宿主处理。Android 的一部分取帧适配代码也写在 Swift 里，它通过 JNI 调用 Android 系统 API。排错时，我们沿着“帧 → 带时间的识别结果 → 字幕文件”逐段检查。

## 第一次跨过 JNI，只写一条字幕

11 月 29 日，我们先让 Kotlin 调用既有的 Swift SRT 序列化函数。把视频和识别器都移出这个用例后，只要核对一段确定的输出，就能单独验证这条桥。

```kotlin
Subtitles.toSrt(listOf(SubtitleEntry(7, 0.125, 1.5, "你好 👋")))
```

设备测试逐字节比较 UTF-8 输出，包含末尾的换行。

```text
7
00:00:00,125 --> 00:00:01,500
你好 👋
```

为什么特地写一个 👋？它在 UTF-16 中占两个码元。Kotlin 会先调用 `System.loadLibrary("SubtitleCoreAndroid")`，再调用声明为 `external` 的方法。Swift 从 JNI 的 `GetStringChars` 获取缓冲区，用 `GetStringLength` 给出的码元数解码，随后用 `ReleaseStringChars` 释放；返回时调用带显式长度的 `NewString`。只测 ASCII，很难察觉把码元数当成 UTF-8 字节数的错误。我们还实测了空列表返回空 SRT，把它和非法输入分别断言。

这条接口按固定 JNI 名导出符号，AAR 带有保留相应类和 native 方法名的 consumer 混淆规则。少量字幕条目在桥内用 JSON 传输，Kotlin 调用方看到的仍是 `SubtitleEntry`。视频本身通过文件接口传递。关于字符串和引用的约束，可查 [Android NDK 的 JNI 指南](https://developer.android.com/ndk/guides/jni-tips)。

## 让 Gradle 为每个构建变体生成 AAR

11 月 30 日，我们把 Swift 源码构建接入 Gradle。根 `Package.swift` 让 `SubtitleCoreAndroid` 动态库与 Apple 产品引用同一个 `SubtitleCore` target。本次制库用 Swift 6.4.3、同版本的 Swift SDK for Android、NDK 30.0.16138531 和 JDK 17。Android 基线由两处共同表达：Gradle 的 `minSdk` 是 28，Swift 编译的目标三元组是 `aarch64-unknown-linux-android28`。清单里的 Apple 部署版本可以原样保留。工具链的安装步骤见 [Swift 官方入门](https://www.swift.org/documentation/articles/swift-sdk-for-android-getting-started.html)。

制库脚本给 SwiftPM 指定 `--swift-sdk`、`--triple`、`--product SubtitleCoreAndroid` 和 `--static-swift-stdlib`。要找产物位置，用同一组构建参数加 `--show-bin-path` 查询。这样 Debug、Release 或目标 ABI 变化后，Gradle 都能取得这次实际生成的库。

Gradle 给每个构建变体注册生成 `jniLibs` 的任务，SwiftPM 的构建目录按配置和 ABI 分开。`--static-swift-stdlib` 描述的是 Swift 标准库的链接方式。宿主加载的业务库仍是动态 `.so`，本项目还随同一个 ABI 打包了 NDK 的 `libc++_shared.so`。下面是对一份实际 Release AAR 执行 `unzip -l swift-subtitle-release.aar` 所见的三个条目。

| 条目 | 解压大小（字节） |
| --- | --- |
| classes.jar | 36,035 |
| jni/arm64-v8a/libSubtitleCoreAndroid.so | 54,062,600 |
| jni/arm64-v8a/libc++_shared.so | 1,423,696 |

整个压缩 AAR 为 21,629,577 字节。表里的 54,062,600 字节是单个业务库解压后的大小。若要回答“接入后用户要多下载多少”，还需要同一宿主接入前后的分 ABI 发布产物，这次没有测这个数。

## Android 9 上多出来的半秒

在 Android 9 的 arm64 模拟器上，首轮共享字幕仪器测试 28/28 通过，OCR 套件只有 9/13。打开实际导出的 SRT，第一句应在 0–1.5 秒显示，结果是 0–2 秒；第二句应在 2–3 秒，结果是 2.5–3.5 秒。这些现象值得先查上游取到了哪一帧，单凭通过数还无法定位故障。

这段 MP4 只有一条视频轨。用 FFprobe 查看轨道时间基是 `1/10240`，再看 edit list 的媒体起点是 `2048`、速率是 `1.0`。也就是说，播放器展示时间为零时，轨道内的媒体时间已走过 0.2 秒。在受测 Android 9 镜像上，这条缩放取帧路径按媒体时间取图。原来直接传展示时间，会取到另一个时刻的画面，再把画面里的字记在请求的时间上。经过离散采样，字幕边界上可见的误差达到半秒。

修复只发生在取帧请求处。例如要看展示时间 2.0 秒的画面，这个样本向取帧器请求 2.2 秒；归并时仍把识别结果记在 2.0 秒。解析器只处理单视频轨、单条常速 edit 的可识别形式，其他结构保留原取帧行为。直接把 0.2 秒加到导出的每一条字幕上，会连原本正确的展示时间一起改掉。

修复后，API 28、API 37 两台 arm64 模拟器各自通过共享字幕 28/28、OCR 13/13。API 28 固定区域和自动区域导出的两份 SRT 均与参考文件逐字节一致。旋转样片的时间也对了，但识别结果仍有一个“来／來”的差别。时间轴和识别文字值得分别断言。Android 9 的这些结果来自模拟器，实体机仍待验证。

## 返回页面以后，解码器还在工作

Android 系统选择器返回 `content://` URI。我们的取帧入口需要可重复打开的本地文件，于是宿主用 `ContentResolver` 打开描述符，在复制过程中执行大小限制。若提供方给出了长度，再核对副本是否完整。这样 Swift 拿到的是宿主管理的工作文件，文件权限和临时副本都有明确的负责人。

一个 140 秒的合成片暴露了第二处问题。识别中返回上一页，马上选一段空白视频，旧版会报 `E_BUSY`。页面已经退出，上一轮解码与识别仍在收尾。修复后，新一轮选片会等前一个操作结束；回调也要核对当前请求和输入，才能更新预览。回归测试重复原来的手势，第二次选片成功，空白片得到空结果。用户取消系统的“另存为”时，则应回到还能继续保存的预览。

## 从用户保存的位置读回字幕

最后在 iPhone 16 Pro Max 和 TECNO KM9（Android 15，API 35）上做断网验收。我们先确认系统没有可用的默认网络，再从文件选择器打开同一段合成 H.264 视频。每台手机各做一次固定区域、一次自动区域识别，经系统保存，再从设备独立读回。四份 SRT 都是 103 字节，内容逐字节相同。这个结果覆盖了从文件授权到真正落盘的流程；自然视频的识别准确率需要另外的数据集。

后来加入离线语音转写和词级修订后，我们又在同一台 TECNO 前台断网运行了 14 项语音识别和 33 项共享字幕测试，全部通过。其中一项从 WAV 重新识别出“明天”“我们”“出发”，允许用户在“明天”后加逗号，同时保留三个词原来的时间和置信度。尝试凭空插入“下午”时，修订被拒，导出的 SRT 与原文逐字节一致。这个用例把识别器的职责和共享 Swift 规则的职责分别验到了。

### 拿同一个样本复验

下载[合成视频 captions.mp4](captions.mp4) 和[参考字幕 expected.srt](expected.srt)。视频长 3.5 秒，640 × 360，10 fps，无音轨。把视频送进自己的识别流程，从系统文件选择器保存为 `actual.srt`，再把文件取回到电脑。下面的命令分别检查视频时间基、edit list 和最终字幕。

```sh
ffprobe -v error -select_streams v:0 -show_entries stream=time_base -of default=nw=1 captions.mp4
ffprobe -v trace captions.mp4 2>&1 | grep 'media time:'
cmp expected.srt actual.srt
shasum -a 256 expected.srt actual.srt
```

参考字幕的 SHA-256 是 `97475d48fedf502f3b114b5b87caf3efb2eb87607dbcb749415da2a017bc6abb`。如果 `cmp` 报差异，先打开两份 SRT，看差在文字、时间还是换行。文字一致而时间不同，就回到那个具体时刻，分别记录传给取帧器的时间和写回字幕的时间。这个检查帮我们找到了那半秒。
