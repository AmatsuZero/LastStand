---
title: "从 UIKit 到 Metal：为什么开发者总想自己造一套 UI 引擎？聊聊 ZeroKit"
description: "视频、三维场景和玻璃材质共用渲染管线时，自绘 UI 可以控制每一层如何合成。ZeroKit 用 Swift 和 Metal 实现这条路线，并接入系统输入法、无障碍与自动化验证。"
date: 2026-12-30T09:08:38+08:00
draft: false
tags: ["iOS", "macOS", "Metal", "UI 渲染", "AI Agent", "原创"]
categories: ["图形渲染"]
---

一个按钮如果要折射背后的三维场景，渲染器就得知道按钮出现前，场景里画了什么。[ZeroKit](https://github.com/OskarGroth/ZeroKit) 把常规控件和这些图形效果放进同一条 Metal 管线。能控制最终像素以后，布局、点击、文字输入和无障碍也得有人负责。[^zerokit]

这里以 [v2.0.0](https://github.com/OskarGroth/ZeroKit/releases/tag/v2.0.0) 的源码为基准。这个版本把 Swift／Metal 渲染核心、原生宿主、可复制的控件与整页 Blocks，以及测试和 Agent Inspector 放在同一个工具链里。[^release][^package]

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

### 3.1 三条渲染路径

以下以 iOS 上的普通 UIKit 控件、默认 Flutter 画面和 ZeroKit 自绘画布为例。每条路径分别标出组件与布局、绘制描述，以及提交画面的环节。[^core-animation][^flutter-arch][^impeller][^zerokit]

```mermaid
flowchart LR
    subgraph UIKit[UIKit]
        direction TB
        U1[UIView 与原生控件] --> U2[UIKit 布局]
        U2 --> U3[CALayer 与图层内容]
        U3 --> U4[Core Animation 合成]
    end
    subgraph Flutter[Flutter]
        direction TB
        F1[Widget 与 Element] --> F2[RenderObject 布局和绘制]
        F2 --> F3[Flutter 场景与绘制指令]
        F3 --> F4[Impeller 经 Metal 渲染]
    end
    subgraph ZeroKit[ZeroKit]
        direction TB
        Z1[原生画布托管自绘控件] --> Z2[应用状态与 ZeroKit 布局]
        Z2 --> Z3[RenderContext 收集绘制项]
        Z3 --> Z4[Compositor 经 Metal 提交]
    end
    UIKit ~~~ Flutter ~~~ ZeroKit
```

UIKit 的控件有自己的视图和背后的图层，图层内容由 Core Animation 合成。Flutter 的 Widget 和 Element 负责界面描述与实例对应，RenderObject 才做布局和绘制，最终交给 Flutter 引擎。ZeroKit 则由应用代码或控件直接向 `RenderContext` 写入形状、文字和材质。应用可以在合成器指定的阶段插入自定义 GPU 绘制，控制哪些内容会进入后续的玻璃采样。[^core-animation][^flutter-arch][^zerokit]

## 四、ZeroKit：直接使用 Metal 构建 UI

ZeroKit 作者把它形容为 Metal 版的 Radix + shadcn/ui。[^zerokit]

> **注**：Radix Primitives 管的是控件怎么交互，例如对话框打开后焦点落在哪里、按 Esc 怎么关闭。shadcn/ui 则把组件源码交给你，可以复制到项目里，按自己的需要改。用在 ZeroKit 上，就是通过 Swift Package 复用渲染和交互底座，控件和整页模板可以复制到应用里继续改。[^radix][^shadcn][^zerokit]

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

`ZeroKitCore` 可以脱离 AppKit、UIKit 和 SwiftUI 编译。它提供 Metal 合成器、Flex 布局、弹簧动画、字形图集、文本编辑状态、纹理池、虚拟列表，以及焦点、浮层和选择状态管理。平台宿主负责把这些能力接入系统。v2.0.0 同时提供 14 个可复用组件和 16 个整页 Blocks，例如 Material Studio、终端和看板。Blocks 从 CLI 复制到应用源码，`import ZeroKitUI` 提供的是控件库。[^release][^package][^zerokit]

#### 为什么最低支持 iOS 17？

v2.0.0 在 `Package.swift` 里把部署下限设为 macOS 14 和 iOS 17。iOS 宿主 `ZeroKitIOSCanvasView` 在初始化时直接调用 iOS 17 引入的 `registerForTraitChanges`。当系统的深浅色或 Dynamic Type 字号变化时，宿主会同步外观并请求画布重绘。[^package][^ios-traits]

用 v2.0.0 源码做交叉编译检查时，`ZeroKitCore` 以 iOS 16 为目标可以生成 Swift 模块。`ZeroKitIOS` 以 iOS 16 为目标时，编译器在注册方法和两个 trait 类型处报版本错误。把宿主的目标改为 iOS 17 后，类型检查通过。这次检查覆盖源码编译，iOS 16 上的渲染和系统交互还需要运行验证。[^ios-traits]

其他 API 按各自的系统版本接入。`UIEditMenuInteraction` 和 `UIScreen` 的扩展动态范围（EDR）余量查询从 iOS 16 就能用。运行时编译 Shader 时，iOS 18 起使用 `MTLCompileOptions.mathMode = .safe`，iOS 17 则关闭 `fastMathEnabled`。iOS 26 起，宿主额外设置 `CALayer.preferredDynamicRange` 来选择图层的动态范围。[^ios-edit-edr][^shader-options][^layer-edr]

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

### 4.4 GlyphAtlas.swift：从 Core Text 排版到 GPU 字形实例

`GlyphAtlas.swift` 把整行排版和单个字形的位图分开缓存。`shapeLine` 先按文本、字体角色、字号、缩放和排版方向等参数查整行缓存。缓存未命中时，通过 Core Text 拿到各个 `CTRun` 的字形 ID、位置和实际字体。遇到中英混排或 Emoji，同一行可能用到多个字体，后续栅格化要用每个 run 对应的字体。[^glyph-shaping]

```text
文本内容
   ↓
Core Text：排版与字形定位
   ↓
CPU 栅格化缺失字形并写入图集纹理
   ↓
RenderContext 生成带屏幕矩形和纹理 UV 的实例
   ↓
Compositor 按图集页绑定纹理并实例化绘制
```

字形位图缓存还考虑字号、缩放和亚像素相位。缺失的字形由 CPU 通过 Core Graphics 和 `CTFontDrawGlyphs` 栅格化，再用 `MTLTexture.replace` 写入图集的局部区域。普通字形存在 `.r8Unorm` 纹理里，彩色字形使用 `.rgba8Unorm`。`RenderContext` 根据基线、字形偏移和裁剪区域生成 `GlyphInstanceGPU`，记录屏幕矩形和纹理 UV。合成器绑定对应的图集页，每个实例用两个三角形画出字形。滚动时重复出现的文字，可以复用图集中的字形位图。[^glyph-cache][^glyph-instances][^draw-batches]

### 4.5 动画与物理效果

弹簧、阻尼与回弹可以由物理模型推进。ZeroKit 还提供 `MorphGroup` 和 `HeroTransition`，用于形变和共享元素过渡，示例也演示了滚动和滑动时的橡皮筋效果。动画状态控制位置、尺寸和材质参数，合成器据此绘制当前帧。[^zerokit]

### 4.6 Liquid Glass：直接控制采样和合成顺序

我认为玻璃材质最能说明自绘的价值。要做出一块跟随内容变化的玻璃，渲染器需要知道下方场景的颜色和亮度，再计算模糊、饱和度、折射和边缘高光。ZeroKit 用 `SurfaceMaterial` 描述这些材质参数，并提供 HDR／EDR 输出路径。[^zerokit]

例如，通过 `CompositorRenderHooks`，应用可以在玻璃的模糊阶段之前，把三维场景、粒子或自定义着色器的输出画到离屏纹理。后续玻璃材质就能对它们一起采样和折射。对于游戏、视频编辑器或数据可视化，这些内容可以复用同一套场景合成流程。[^zerokit]

### 4.7 RenderContext.swift 与 Compositor.swift：一帧如何提交

以 iOS 画布为例，`CADisplayLink` 的回调会推进动画。需要刷新时，`ZeroKitIOSCanvasView` 调用 `beginFrame`，写入视口、屏幕缩放、主题和 RTL 等环境，再让控制器 `buildScene`，最后用 `finishScene()` 产出 `RenderScene`。[^ios-frame]

1. **收集本帧的绘制与交互数据。** `RenderContext` 把以 point 描述的矩形、圆角和裁剪换算成像素，写入分层的 `UIInstanceGPU`。`RenderScene` 还携带字形批次、命中区域和无障碍数据。常规层按形状、卡片、文字的顺序编码。需要让后面的卡片盖住前一张卡片的文字时，可以用 `withOrderedGroup` 让合成器逐组绘制。交互用的 `HitRegion.zOrder` 由命中测试单独读取。[^render-context][^draw-batches]
2. **准备缓冲区，选择绘制目标。** 宿主从 `CAMetalLayer` 取出 drawable。`Compositor.encode` 校验场景和字形图集是否仍匹配，取得可用的帧缓冲槽，然后创建 command buffer。CPU 把形状、卡片和字形批次写入共享的 `MTLBuffer`。没有离屏需求时可直接画到 drawable 的纹理。走玻璃路径时，先画入场景纹理，执行 `preGlass` hook，再按需生成模糊金字塔并合成。[^ios-frame][^compositor-submit][^frame-graph][^instance-buffers]
3. **安排呈现，提交 GPU 命令。** 普通 iOS 路径依次调用 `cmdBuf.present(drawable)` 和 `cmdBuf.commit()`。`present` 安排 drawable 的呈现，`commit` 把命令交给队列。宿主在 `wasSubmitted` 成立后才替换 `lastScene`，让触控命中与无障碍查询跟随成功提交的场景。没有取到 drawable 或提交失败时，画布保持待刷新。`wasSubmitted` 表示提交成功，实际呈现发生在后续。[^compositor-submit][^ios-frame]

## 五、画出按钮以后，还要让它成为一个控件

Metal 可以画一个圆角矩形。要把它变成真正可用的输入框，还需要处理点击、焦点、光标、选区、粘贴、撤销、中文输入法、Emoji、键盘快捷键和 VoiceOver。这些功能决定了自绘界面能否与用户熟悉的系统交互一致。

### 5.1 实例：iOS Showcase 的明暗切换按钮

iOS Showcase 顶部有一个切换明暗外观的按钮，内部 ID 是 `ios_toggle_theme`。示例可以切换不同年代的界面外观，这里走的是 `.ios7` 分支，用来复刻 iOS 7 时代的扁平设计。[^showcase-era]

在这个分支里，`buildScene` 用同一个 `themeBtn` 矩形确定图标中心和命中范围，按当前主题画月亮或太阳，再登记一个 `role: .button` 的 `HitRegion`。这样一块区域既能接收触控，也能带着 “Toggle Appearance” 标签投影给无障碍系统。[^showcase-button]

1. **触控命中。** `touchesBegan` 把坐标转换到画布，从 `lastScene` 查命中并记下按下目标。`RenderScene.hitTest` 检查区域是否可交互、是否被裁剪、是否通过模态层级限制，最后取命中的最高 `zOrder`，同层级以较晚登记的区域优先。单指抬起时，移动量须在 8 pt 内，而且当前命中的 ID 或 action ID 仍要和按下时对应，画布才调用 `handleTap`。[^ios-touch][^hit-test]
2. **更新状态。** Showcase 的 `handleTap` 收到 `ios_toggle_theme` 后，先关闭自动跟随系统外观，然后执行 `canvasView?.isLightMode.toggle()`，并给出触觉反馈。`isLightMode` 改变会触发 `didSet`，唤醒已经空闲的画布或把它标为待渲染。[^showcase-action][^ios-appearance][^ios-wake]
3. **重绘。** `buildScene` 读到新主题后重新选择图标与颜色，生成新的绘制批次。这些批次继续走 `finishScene()` → `Compositor.encode` → `present`／`commit`，登记过的按钮 ID 可以保持不变。视觉变了，点击身份仍能和上一帧对应。[^showcase-button][^ios-frame][^compositor-submit]

下面是 Showcase `handleTap` 里的对应分支。[^showcase-action]

```swift
if id == "ios_toggle_theme" {
    canvasView?.followSystemAppearance = false
    canvasView?.isLightMode.toggle()
    hapticLight.impactOccurred()
    return
}
```

排查这类按钮时，三个环节可以分别验证：命中有没有落到预期 ID，回调有没有修改主题，成功提交的下一帧有没有画出正确图标。画面上看得到按钮，只能回答第三个问题的一部分。[^ios-touch][^ios-frame]

### 5.2 输入法

ZeroKit 在 macOS 侧通过 `NSTextInputClient` 接入系统输入法，在 iOS 侧通过 `UITextInput` 等接口接入文本输入。以中文输入为例，输入法需要知道当前选区、组合中的文本以及候选窗口应放的位置。作者记录了一个具体问题：macOS 焦点切换时如果给输入法返回无效选区，一些中文输入法的候选窗口会消失。[^author][^zerokit]

### 5.3 无障碍

如果宿主只把一个画布交给 VoiceOver，用户就很难逐项访问画布里的按钮和文本框。ZeroKit 将内部的控件语义映射成原生无障碍元素，让系统能读取和操作这些自绘对象。一个控件同时要有正确的像素位置、点击区域和无障碍语义。[^zerokit]

### 5.4 继续复用系统能力

文件选择器、菜单、分享面板和拖放仍然可以交给 AppKit 或 UIKit。零件画在哪里、怎样合成，由渲染器决定。操作系统负责把这些界面接进用户已经习惯的交互流程。[^zerokit]

## 六、AI Agent 为什么可能改变自建 UI 引擎的成本？

从渲染管线、着色器和事件分发，到排版、动画和系统兼容，一套自绘 UI 要维护的东西不少。很多故障也很难从普通单测或一张截图里看出来。例如，透明图层可能盖住按钮的命中区域，HDR 下的某个着色器可能输出异常，滚动时文字可能错位，VoiceOver 也可能漏掉某个控件。

Coding Agent 可以协助实现、排查和补测试。ZeroKit 的设计进一步把一些原本只能目测的问题变成可读取、可断言的输出。[^zerokit][^author]

### 6.1 Agent Inspector

`--agent-inspect` 提供结构化的布局、命中区域、渲染与无障碍信息，也可以执行滚动和点击。macOS Inspector 的 `diagnose_click` 会检查目标及实际命中区域。例如透明浮层挡住按钮时，可以先定位是哪一个区域接住了点击，再在修复后复跑同一场景。仓库的 `Scripts/zerokit-mcp.py` 把 Inspector 能力交给 MCP 客户端调用。[^inspect][^inspect-mcp]

v2.0.0 有一个对应的 macOS 无界面回归用例。测试给 Inspector 传入重复的按钮 ID 和一个被盖住的按钮，分别断言 `ambiguousElement` 和 `targetCovered`，并检查目标和遮挡层的点击回调计数都为零。这样即便画面看起来正常，误派发点击也能被测试捕获。[^inspect-test]

### 6.2 Pixel Diff

`PixelOracle.verifyGoldenPNG` 可以把渲染结果与基准 PNG 对照，并输出差异热图。命中区域正确时，按钮图标仍可能偏几个像素。交互检查负责确认按钮能点，像素测试负责指出偏差在哪里。[^pixel-test][^zerokit]

### 6.3 Shader 测试

`ShaderProbe` 可以检查 GPU 着色器的浮点输出。v2.0.0 的测试覆盖直接检查 shader 浮点结果，以及把自定义效果接入场景后的验证。发行说明列出了 150 项自动化测试，覆盖的内容还包括布局、交互契约和原生无障碍。[^shader-test][^release]

### 6.4 Copy-and-Own

在 ZeroKit 的 SwiftPM 工作区里，可以列出组件和 Blocks，再把所需源码复制到应用。`add --dry-run --json` 会先列出将要落地的文件，包括必要的辅助源码。整页 Block 可以在初始化时指定，例如用 `material-studio` 生成一个包含材质编辑界面的项目。[^zerokit]

```bash
swift run zerokit components list
swift run zerokit blocks list

swift run zerokit add button window-toolbar sidebar \
    ../MyApp/Sources/MyAppCore/Components --dry-run --json

swift run zerokit init MyStudio ../MyStudio --block material-studio
swift run zerokit verify ../MyStudio --json
```

去掉 `--dry-run --json` 后，`add` 才会执行源码复制。项目后续可以用 `zerokit diff` 对照上游模板。`verify` 会在目标目录执行 `swift test`，并在项目的 `zerokit.json` 声明了 macOS 应用时，运行该应用的 `--agent-inspect --assert-invariants`。这让组件复制、项目内修改和自动验证形成一条可重复执行的流程。[^zerokit][^cli-verify]

## 七、性能一定比 UIKit 和 SwiftUI 好吗？

直接使用 Metal 可以让开发者控制合成和 GPU 资源。布局、状态更新、事件分发、文字排版和数据结构维护仍然会消耗 CPU 时间。自己写的布局或缓存如果频繁做重复工作，GPU 再快也难以弥补。

下面摘录 ZeroKit 作者公布的 100 MB 合成 Markdown 基准。环境为 Apple M5 Max（64 GB）、macOS 27.0.1、60 Hz 外接显示器，数据取三次试验的中位数。报告随 v2.0.0 源码附带，报告记录的跑分版本为 `89a784b-dirty`。[^benchmark]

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

[^zerokit]: [ZeroKit v2.0.0 项目与架构说明](https://github.com/OskarGroth/ZeroKit/tree/97bb6520c69d805bc5c45600f12ba9d51954476d)。
[^release]: [ZeroKit v2.0.0 发行说明](https://github.com/OskarGroth/ZeroKit/releases/tag/v2.0.0)。
[^author]: [Oskar Groth：ZeroKit — Direct-to-Metal UI for the Agentic Era](https://oskargroth.com/blog/zerokit-metal-ui)。
[^package]: [ZeroKit 的 Swift Package 清单](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Package.swift)。
[^ios-traits]: [ZeroKit iOS 宿主的 trait 注册](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Sources/ZeroKitIOS/ZeroKitIOSCanvasView.swift#L488-L500)与 [Apple WWDC23 对 iOS 17 trait 注册的说明](https://developer.apple.com/videos/play/wwdc2023/10057/)。
[^ios-edit-edr]: [Apple WWDC22 对编辑菜单的介绍](https://developer.apple.com/videos/play/wwdc2022/10071/)与 [iOS 16 EDR 示例](https://developer.apple.com/documentation/coreimage/generating-an-animation-with-a-core-image-render-destination)。
[^shader-options]: [CompositorSharedResources.swift：运行时 Shader 编译与版本分支](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Sources/ZeroKitCore/Compositor/CompositorSharedResources.swift#L1025-L1049)。
[^layer-edr]: [ZeroKit iOS 宿主的 EDR 配置](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Sources/ZeroKitIOS/ZeroKitIOSCanvasView.swift#L528-L560)。
[^benchmark]: [ZeroKit Markdown 基准方法与完整结果](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Benchmarks/RESULTS.md)。
[^flutter-arch]: [Flutter 架构概览](https://docs.flutter.dev/resources/architectural-overview)。
[^impeller]: [Flutter Impeller 渲染引擎](https://docs.flutter.dev/perf/impeller)。
[^compose]: [JetBrains 的 Compose Multiplatform iOS 渲染说明](https://blog.jetbrains.com/kotlin/2023/05/compose-multiplatform-for-ios-is-in-alpha/)与 [Skiko 项目](https://github.com/JetBrains/skiko)。
[^skia]: [Skia 图形库](https://skia.org/)。
[^imgui]: [Dear ImGui 项目](https://github.com/ocornut/imgui)。
[^metal]: [Apple Metal 官方文档](https://developer.apple.com/metal/)。
[^core-animation]: [Apple 的 Core Animation Basics](https://developer.apple.com/library/archive/documentation/Cocoa/Conceptual/CoreAnimation_guide/CoreAnimationBasics/CoreAnimationBasics.html)。
[^radix]: [Radix Primitives 官方介绍](https://www.radix-ui.com/primitives/docs/overview/introduction)。
[^shadcn]: [shadcn/ui 官方介绍](https://ui.shadcn.com/docs)。
[^render-context]: RenderContext.swift 的[场景构建](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Sources/ZeroKitCore/Compositor/RenderContext.swift#L1225-L1267)、[绘制分组](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Sources/ZeroKitCore/Compositor/RenderContext.swift#L643-L675)和[矩形实例](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Sources/ZeroKitCore/Compositor/RenderContext.swift#L2134-L2154)。
[^glyph-shaping]: [GlyphAtlas.swift：整行塑形缓存与 Core Text run](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Sources/ZeroKitCore/Typography/GlyphAtlas.swift#L1179-L1295)。
[^glyph-cache]: GlyphAtlas.swift 的[图集格式](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Sources/ZeroKitCore/Typography/GlyphAtlas.swift#L411-L423)、[缓存键与栅格化](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Sources/ZeroKitCore/Typography/GlyphAtlas.swift#L1330-L1458)和[纹理上传](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Sources/ZeroKitCore/Typography/GlyphAtlas.swift#L1623-L1644)。
[^glyph-instances]: [RenderContext.swift：生成字形实例](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Sources/ZeroKitCore/Compositor/RenderContext.swift#L3020-L3098)。
[^draw-batches]: [Compositor.swift：绑定图集与按组绘制](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Sources/ZeroKitCore/Compositor/Compositor.swift#L1805-L1869)。
[^frame-graph]: [Compositor.swift：直绘、离屏目标和玻璃渲染顺序](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Sources/ZeroKitCore/Compositor/Compositor.swift#L1024-L1245)。
[^instance-buffers]: [Compositor.swift：打包实例缓冲区](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Sources/ZeroKitCore/Compositor/Compositor.swift#L1992-L2045)。
[^compositor-submit]: [Compositor.swift：创建和提交 command buffer](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Sources/ZeroKitCore/Compositor/Compositor.swift#L443-L544)。
[^ios-frame]: [ZeroKitIOSCanvasView.swift：显示回调](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Sources/ZeroKitIOS/ZeroKitIOSCanvasView.swift#L726-L759)、[构建并提交场景](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Sources/ZeroKitIOS/ZeroKitIOSCanvasView.swift#L803-L858)。
[^ios-touch]: [ZeroKitIOSCanvasView.swift：触控开始、移动与抬手](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Sources/ZeroKitIOS/ZeroKitIOSCanvasView.swift#L999-L1072)。
[^hit-test]: [RenderContextTypes.swift：RenderScene.hitTest](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Sources/ZeroKitCore/Compositor/RenderContextTypes.swift#L1390-L1403)。
[^ios-appearance]: [ZeroKitIOSCanvasView.swift：主题属性](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Sources/ZeroKitIOS/ZeroKitIOSCanvasView.swift#L300-L309)。
[^ios-wake]: [ZeroKitIOSCanvasView.swift：请求重绘](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Sources/ZeroKitIOS/ZeroKitIOSCanvasView.swift#L700-L723)。
[^showcase-button]: [iOS Showcase：主题按钮绘制和命中登记](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Examples/iOSShowcase/ZeroKitIOSShowcaseApp.swift#L1755-L1758)。
[^showcase-era]: [iOS Showcase：按演示进度选择界面年代](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Examples/iOSShowcase/ZeroKitIOSShowcaseApp.swift#L225-L245)与 [iOS 7 扁平按钮样式](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Examples/iOSShowcase/ZeroKitIOSShowcaseApp.swift#L1376-L1386)。
[^showcase-action]: [iOS Showcase：主题按钮点击回调](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Examples/iOSShowcase/ZeroKitIOSShowcaseApp.swift#L4761-L4779)。
[^inspect]: [ZeroKitAgentInspect.swift：点击诊断](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Sources/ZeroKitMac/ZeroKitAgentInspect.swift#L771-L914)。
[^inspect-mcp]: [ZeroKit MCP Inspector 入口](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Scripts/zerokit-mcp.py)。
[^inspect-test]: [Inspector 对歧义与遮挡的回归测试](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Tests/ZeroKitTests/ZeroKitV2UpgradeTests.swift#L3632-L3664)。
[^pixel-test]: [Pixel Diff 与热图输出测试](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Tests/ZeroKitTests/ZeroKitV2UpgradeTests.swift#L2159)。
[^shader-test]: [ShaderProbe 浮点校验和 ShaderEffect 测试](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Tests/ZeroKitTests/ZeroKitV2UpgradeTests.swift#L689)。
[^cli-verify]: [ZeroKitCLI.swift：项目测试与 Inspector 检查](https://github.com/OskarGroth/ZeroKit/blob/97bb6520c69d805bc5c45600f12ba9d51954476d/Sources/ZeroKitCLI/ZeroKitCLI.swift#L135-L166)。
