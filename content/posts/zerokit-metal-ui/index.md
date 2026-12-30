---
title: "从 UIKit 到 Metal：为什么开发者总想自己造一套 UI 引擎？聊聊 ZeroKit"
description: "视频、三维场景和玻璃材质共用渲染管线时，自绘 UI 可以控制每一层如何合成。ZeroKit 用 Swift 和 Metal 实现这条路线，并接入系统输入法、无障碍与自动化验证。"
date: 2026-12-30T09:08:38+08:00
draft: true
tags: ["iOS", "macOS", "Metal", "UI 渲染", "AI Agent", "原创"]
categories: ["图形渲染"]
---

一个按钮如果要折射背后的三维场景，渲染器就得知道按钮出现前，场景里画了什么。[ZeroKit](https://github.com/OskarGroth/ZeroKit) 把常规控件和这些图形效果放进同一条 Metal 管线。能控制最终像素以后，布局、点击、文字输入和无障碍也得有人负责。[^zerokit]

## 一、一个有趣的问题：如果不使用 UIKit 控件，我们能不能自己画出整个 App？

在 iOS 开发中，我们已经习惯了 UIKit 和 SwiftUI。一个按钮可以用 `UIButton`，一个列表可以用 `UITableView`，页面由 `UIViewController` 管理，复杂一些的布局交给 Auto Layout 或 SwiftUI。这些框架帮我们解决了布局、事件响应、动画、文字排版、无障碍，以及与操作系统交互的一系列问题。

换个思路：**如果把界面交给 Metal 绘制，会发生什么？**

这意味着我们既要画出按钮，也要决定按钮该放哪里、按下时发生什么、滚动时哪些内容可以跳过，以及输入框怎样接入系统键盘和 VoiceOver。Flutter 和游戏引擎早就走过这条路。最近看到的 ZeroKit 把这个问题带回了 Apple 平台：它用 Swift 和 Metal 构建一套渲染系统，示例应用可以在一个原生视图容器内画出大部分界面。[^zerokit]

我更感兴趣的是另一个问题。Coding Agent 已经能参与底层渲染代码的编写和测试，这会怎样改变自己维护一套 UI 引擎的成本？[^author]

## 二、自己造 UI 引擎，其实早就有人这么做了

UIKit 提供 `UIButton`、`UILabel`、`UITableView`、`UIScrollView` 和 `UIStackView` 等控件。开发者用这些对象构建界面，系统负责布局和渲染。采用自绘 UI 时，应用或框架自行维护界面状态、布局与绘制指令，最后通过图形 API 把它们画出来。开发者可以介入从排版到像素合成的全过程。

### 2.1 Flutter：跨平台自绘 UI

Flutter 的 Widget 描述界面，Element 维护已挂载的实例和生命周期，RenderObject 负责布局与绘制。框架还提供手势、动画和 Semantics 无障碍语义。它能在不同平台复用这些能力，因为这整套 UI 抽象都在自己的框架里。[^flutter-arch]

Flutter 早期主要使用 Skia 绘制界面。Flutter 官方文档将 Impeller 列为 iOS 唯一受支持的渲染后端。Impeller 在构建引擎时离线编译着色器，并提前创建图形管线状态，目标之一是减少运行时临时编译带来的卡顿。[^impeller]

### 2.2 Compose Multiplatform：声明式 UI 与跨平台渲染

Compose Multiplatform 用 Composable 函数声明界面，框架管理状态、布局和绘制。在 iOS 上，Compose 使用基于 Skiko 的画布实现。Skiko 为 Kotlin 提供 Skia 的绑定和平台渲染所需的适配。Compose 与 Flutter 都通过共享 UI 抽象，让不同平台使用相近的布局和绘制逻辑。[^compose]

### 2.3 Dear ImGui：游戏和开发工具里的即时模式 UI

Dear ImGui 采用即时模式 UI。以设置面板为例，应用在每帧调用界面函数时描述要显示的控件，并在同一段代码里处理按钮触发的动作：

```cpp
ImGui::Begin("Settings");

if (ImGui::Button("Save")) {
    SaveSettings();
}

ImGui::End();
```

Dear ImGui 生成绘制数据，由 Metal、Vulkan 或 OpenGL 等后端执行。这套接口常见于游戏编辑器和调试工具。UIKit 则通过持续存在的视图对象来组织界面。[^imgui]

### 2.4 游戏引擎：界面本来就是场景的一部分

Unity、Unreal 都有自己的 UI 系统。游戏菜单和 HUD 可以由引擎负责布局、输入、动画与渲染。在这些场景里，界面常常需要和游戏画面一起更新，控制合成顺序本身就有价值。自绘从来都有用武之地，难的是长期维护一套够用的控件和平台集成。

## 三、Skia、Impeller 和 Metal 究竟是什么关系？

| 层次 | 主要职责 | 例子 |
|---|---|---|
| UI 框架 | 提供组件、状态、布局、事件、动画和无障碍语义 | UIKit、SwiftUI、Flutter、Compose |
| 渲染引擎或图形库 | 把形状、文字和图像等绘制数据转换成像素 | Skia、Impeller |
| 图形 API | 提供纹理、GPU 缓冲区、命令提交和渲染管线等接口 | Metal、Vulkan、OpenGL |

Metal 提供操作 GPU 的接口。一个应用直接用 Metal 画界面，仍然需要决定文字如何排版、什么算一次点击、点击落到哪个控件。ZeroKit 的设计把这些能力放在自己的核心与平台宿主中，并直接使用 Metal 绘制。[^skia][^impeller][^metal][^zerokit]

## 四、ZeroKit：直接使用 Metal 构建 UI

ZeroKit 作者把它形容为 Metal 版的 Radix + shadcn/ui。核心渲染和交互能力作为 Swift Package 依赖。常用控件可以直接引用，也能复制源码到自己的项目。完整页面则作为可复制的模板，方便应用按自己的交互、动画和材质调整。[^zerokit]

### 4.1 整体架构

| 模块 | 职责 |
|---|---|
| `ZeroKitCore` | Swift 和 Metal 渲染核心 |
| `ZeroKitMac` | macOS 原生宿主 |
| `ZeroKitIOS` | iOS 原生宿主 |
| `ZeroKitUI` | 可复用控件，也提供可复制的源码 |
| `ZeroKitBlocks` | 供应用复制的完整页面和功能模块，对应内部 target |
| `ZeroKitTestKit` | 渲染、着色器和交互验证工具 |
| `ZeroKitCLI` | `zerokit` 命令的实现，负责项目初始化、组件复制和验证 |

`ZeroKitCore` 可以脱离 AppKit、UIKit 和 SwiftUI 编译。它提供 Metal 合成器、Flex 布局、弹簧动画、字形图集、文本编辑状态、纹理池、虚拟列表，以及焦点、浮层和选择状态管理。平台宿主负责把这些能力接入系统。[^package][^zerokit]

### 4.2 为什么示例应用只需要一个 UIView？

传统 UIKit 页面通常维护一棵视图树，每个控件有自己的布局和事件处理。

```text
UIViewController
└── UIView
    ├── UILabel
    ├── UIButton
    └── UIScrollView
        ├── UIView
        │   ├── UIImageView
        │   └── UILabel
        └── UIView
            ├── UIImageView
            └── UILabel
```

ZeroKit 则把按钮、文字、列表和材质作为自己管理的绘制对象。以 iOS 示例的界面结构为例：

```text
UIViewController
└── ZeroKitIOSCanvasView
    └── Metal Renderer
        ├── Background
        ├── Text
        ├── Buttons
        ├── Lists
        ├── Animations
        └── Custom Materials
```

macOS 对应的画布宿主是一个 `NSView`。这种结构省去了为每个绘制对象创建一个原生视图，所有元素可以交给同一个合成器处理。原生宿主继续负责接收触控并连接输入法、系统菜单和无障碍服务。[^zerokit]

### 4.3 布局：自己实现 FlexLayout

`FlexLayout` 根据容器约束、子元素尺寸、内边距和间距计算位置。文本的固有尺寸也可以参与测量。布局还需要处理换行，以及从右到左书写时的方向。它在 ZeroKit 里承担的职责与 Flutter 的布局层相似，计算得到的矩形直接供内部绘制与交互逻辑使用。[^zerokit][^flutter-arch]

### 4.4 文字：把塑形交给 Core Text

文字绘制涉及字形选择、定位和组合，中文、阿拉伯文和 Emoji 还会触及不同的排版与栅格化路径。ZeroKit 用 Core Text 排版，由字形图集缓存栅格化结果，最后在 Metal 中绘制。[^author][^zerokit]

```text
文本内容
   ↓
Core Text：排版与字形定位
   ↓
字形栅格化与图集缓存
   ↓
Metal 纹理与 GPU 绘制
```

这条链路体现了一种分工：把成熟的排版能力交给系统，把字形怎样进入场景、如何与其他内容合成留给应用的渲染器。

### 4.5 动画与物理效果

弹簧、阻尼与回弹可以由物理模型推进。ZeroKit 还提供 `MorphGroup` 和 `HeroTransition`，用于形变和共享元素过渡，示例也演示了滚动和滑动时的橡皮筋效果。动画状态控制位置、尺寸和材质参数，合成器据此绘制当前帧。[^zerokit]

### 4.6 Liquid Glass：直接控制采样和合成顺序

我认为玻璃材质最能说明自绘的价值。要做出一块跟随内容变化的玻璃，渲染器需要知道下方场景的颜色和亮度，再计算模糊、饱和度、折射和边缘高光。ZeroKit 用 `SurfaceMaterial` 描述这些材质参数，并提供 HDR／EDR 输出路径。[^zerokit]

例如，通过 `CompositorRenderHooks`，应用可以在玻璃的模糊阶段之前，把三维场景、粒子或自定义着色器的输出画到离屏纹理。后续玻璃材质就能对它们一起采样和折射。对于游戏、视频编辑器或数据可视化，这些内容可以复用同一套场景合成流程。[^zerokit]

## 五、画出按钮以后，还要让它成为一个控件

Metal 可以画一个圆角矩形。要把它变成真正可用的输入框，还需要处理点击、焦点、光标、选区、粘贴、撤销、中文输入法、Emoji、键盘快捷键和 VoiceOver。这些功能决定了自绘界面能否与用户熟悉的系统交互一致。

### 5.1 输入法

ZeroKit 在 macOS 侧通过 `NSTextInputClient` 接入系统输入法，在 iOS 侧通过 `UITextInput` 等接口接入文本输入。以中文输入为例，输入法需要知道当前选区、组合中的文本以及候选窗口应放的位置。作者记录了一个具体问题：macOS 焦点切换时如果给输入法返回无效选区，一些中文输入法的候选窗口会消失。[^author][^zerokit]

### 5.2 无障碍

如果宿主只把一个画布交给 VoiceOver，用户就很难逐项访问画布里的按钮和文本框。ZeroKit 将内部的控件语义映射成原生无障碍元素，让系统能读取和操作这些自绘对象。一个控件同时要有正确的像素位置、点击区域和无障碍语义。[^zerokit]

### 5.3 继续复用系统能力

文件选择器、菜单、分享面板和拖放仍然可以交给 AppKit 或 UIKit。零件画在哪里、怎样合成，由渲染器决定。操作系统负责把这些界面接进用户已经习惯的交互流程。[^zerokit]

## 六、AI Agent 为什么可能改变自建 UI 引擎的成本？

从渲染管线、着色器和事件分发，到排版、动画和系统兼容，一套自绘 UI 要维护的东西不少。很多故障也很难从普通单测或一张截图里看出来。例如，透明图层可能盖住按钮的命中区域，HDR 下的某个着色器可能输出异常，滚动时文字可能错位，VoiceOver 也可能漏掉某个控件。

Coding Agent 可以协助实现、排查和补测试。ZeroKit 的设计进一步把一些原本只能目测的问题变成可读取、可断言的输出。[^zerokit][^author]

### 6.1 Agent Inspector

`--agent-inspect` 提供结构化的布局、命中区域、渲染与无障碍信息，也可以执行滚动和点击。项目还提供 MCP 接口。以透明浮层挡住按钮为例，Agent 可以检查点击落到哪一层，然后在修复后重跑同一个动作。[^zerokit]

### 6.2 Pixel Diff

Retina 像素对比可以把实际渲染结果和预期图片做比较，并输出差异热图。这让文字偏移、圆角变化或错用材质等视觉回归有了可以定位的证据。[^zerokit]

### 6.3 Shader 测试

`ShaderProbe` 可以检查 GPU 着色器的浮点输出。它与无界面渲染、像素对比互补：可以先验证关键的数学输出，再看效果放进完整场景后是否正确。[^zerokit]

### 6.4 Copy-and-Own

在可以运行 `zerokit` 的 SwiftPM 工作区里，可以列出组件，再把所需源码复制到应用中。[^zerokit]

```bash
swift run zerokit components list

swift run zerokit add button window-toolbar sidebar \
    ../MyApp/Sources/MyAppCore/Components
```

按钮的绘制、动画和材质可以随应用代码一起改。这个设计也缩小了 Agent 每次要理解和验证的范围。至于架构是否合适、性能是否达标、系统行为在真实设备上是否正确，仍需要工程师定义验收标准并检查结果。

## 七、性能一定比 UIKit 和 SwiftUI 好吗？

直接使用 Metal 可以让开发者控制合成和 GPU 资源。布局、状态更新、事件分发、文字排版和数据结构维护仍然会消耗 CPU 时间。自己写的布局或缓存如果频繁做重复工作，GPU 再快也难以弥补。

下面摘录 ZeroKit 作者公布的 100 MB 合成 Markdown 基准。环境为 Apple M5 Max（64 GB）、macOS 27.0.1、60 Hz 外接显示器，数据取三次试验的中位数。[^benchmark]

| 指标 | ZeroKit | AppKit | SwiftUI |
|---|---:|---:|---:|
| 冷打开到首帧 | 90.7 ms | 109.4 ms | 115.6 ms |
| 快速滚动帧率 | 59.5 FPS | 59.3 FPS | 12.2 FPS |
| 调整窗口大小时的帧率 | 59.7 FPS | 59.7 FPS | 2.7 FPS |
| 稳定后的内存 | 91.0 MiB | 72.9 MiB | 2348.6 MiB |

AppKit 用的是专门调优的 `NSTableView`，SwiftUI 用的是 `ScrollView + LazyVStack`。三者读取同一份合成文件，ZeroKit 与另外两组各自使用不同的文档索引实现。[^benchmark]

在这组数据里，ZeroKit 首帧更快，AppKit 稳定后的内存更低，两者在 60 Hz 下的滚动和窗口缩放帧率很接近。同一份基准的 10 MB 数据里，AppKit 的冷打开到首帧时间还短于 ZeroKit。这些结果只覆盖作者给出的实现、数据与显示环境。[^benchmark]

## 八、它适合什么样的项目？

普通电商、社交和工具类 App 的表单、列表和系统交互，可以充分利用 UIKit 与 SwiftUI。对图形能力本身就是产品价值的应用，尤其是多个内容层需要共享同一帧数据的地方，自绘更值得考虑。

| 应用类型 | 自绘 UI 的价值 |
|---|---|
| 视频播放器 | 视频帧、字幕、滤镜、控制层共享渲染管线 |
| 视频编辑器 | 时间轴、轨道、预览和动画可以统一渲染 |
| 图片编辑器 | GPU 滤镜、画布、选区与笔刷可以一起合成 |
| 数据可视化 | 自行控制大量数据点和实时图表的绘制、采样及更新 |
| 游戏 | 界面与游戏场景统一渲染 |
| AR 应用 | 在同一场景中处理三维内容、界面材质和空间关系 |

比如视频编辑器可以让画布、选区和预览特效共用渲染流程，系统导航、权限弹窗与文件选择器继续使用原生实现。这样可以把需要像素级控制的范围限制在最依赖它的界面。

## 九、小结：AI 时代，我们是否应该重新考虑 UI 技术栈？

UI 开发一直在用更高层的抽象缩减工程成本。从绘制像素到控件库，再到 UIKit、SwiftUI、Flutter 和 React Native，开发者可以把更多时间留给具体应用。Agent 带来的变化是，部分实现、排错和回归验证可以更快迭代。这样一来，有些过去很难由小团队长期承担的渲染方案，可以拿到具体需求里重新算一遍成本。

ZeroKit 给出了一种做法：用系统负责排版、输入和辅助功能，应用自己控制布局、交互状态与最终像素，同时为自绘界面提供可检查的结构和图像输出。如果界面的价值来自视频、三维内容和控件之间的合成，拥有这部分控制权可能值得承担额外的维护工作。

[^zerokit]: [ZeroKit 项目与架构说明](https://github.com/OskarGroth/ZeroKit/tree/d655663ab513943758fde83080a44662dbd38025)。
[^author]: [Oskar Groth：ZeroKit — Direct-to-Metal UI for the Agentic Era](https://oskargroth.com/blog/zerokit-metal-ui)。
[^package]: [ZeroKit 的 Swift Package 清单](https://github.com/OskarGroth/ZeroKit/blob/d655663ab513943758fde83080a44662dbd38025/Package.swift)。
[^benchmark]: [ZeroKit Markdown 基准方法与完整结果](https://github.com/OskarGroth/ZeroKit/blob/d655663ab513943758fde83080a44662dbd38025/Benchmarks/RESULTS.md)。
[^flutter-arch]: [Flutter 架构概览](https://docs.flutter.dev/resources/architectural-overview)。
[^impeller]: [Flutter Impeller 渲染引擎](https://docs.flutter.dev/perf/impeller)。
[^compose]: [JetBrains 的 Compose Multiplatform iOS 渲染说明](https://blog.jetbrains.com/kotlin/2023/05/compose-multiplatform-for-ios-is-in-alpha/)与 [Skiko 项目](https://github.com/JetBrains/skiko)。
[^skia]: [Skia 图形库](https://skia.org/)。
[^imgui]: [Dear ImGui 项目](https://github.com/ocornut/imgui)。
[^metal]: [Apple Metal 官方文档](https://developer.apple.com/metal/)。
