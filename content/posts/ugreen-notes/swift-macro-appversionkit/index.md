---
title: "Swift Macro 实战：给 API 加上 App 版本约束"
date: 2026-12-07T17:56:00+08:00
lastmod: 2026-12-07T18:29:00+08:00
draft: false
description: "从散落的版本判断出发，使用 Swift 函数体宏、成员宏和运行时版本模型，为 iOS API 建立可测试的 App 版本约束。"
categories: ["绿联工作笔记"]
tags: ["Swift", "SwiftPM", "Xcode", "构建", "依赖"]
---

<link rel="stylesheet" href="./footnotes.css">
<script defer src="./footnotes.js"></script>

App 迭代到一定阶段，总会有一类兼容逻辑开始重复：某个入口只在 3.2.0 及以上版本显示，某个方法只能由新版本执行，某次同一营销版本的补丁从特定 build 开始生效。最初它们通常散在控制器和业务方法里：读 Bundle、比较字符串、在每个调用点补一个 `guard`。

这种代码不难写，难的是一致。展示层和执行层容易各自维护一套条件，漏掉一处编译器也不会提醒，测试还得想办法替换全局版本来源。我们想要的是接近系统 `@available` 的声明体验，只是判断对象从操作系统版本换成当前 App 的版本：

```swift
@AppAvailable(min: "3.2.0")
func startNewFlow() {
    // 业务逻辑
}
```

AppVersionKit 0.2.0 做的就是这件事。宏在编译期只做三件事——解析标注上的参数、检查用法、把原函数体搬进生成的分支；当前版本仍要到运行时才读得到。展开结果可以在 Xcode 里用 **Expand Macro** 看，也可以在测试里指定版本、执行同一个方法，观察它有没有进入原函数体。[AppVersionKit 源码和 Demo](https://github.com/AmatsuZero/AppVersionKit/tree/0.2.0)

## 背景：Swift 宏是什么

宏是 Swift 5.9 引入、随 Xcode 15 落地的一项编译期能力，2023 年发布，到今天仍算新。它补的是一类长期靠脚本或手写填补的空白：有些样板代码没法用泛型、协议或属性包装器表达，比如「给一批方法加上同一段前置检查」。[^swift-59]

一个宏分成两半。调用侧在源码里写 `#foo(...)` 或 `@Foo`；实现侧是一个跑在构建机器上的 Swift 插件，接收 SwiftSyntax 语法树，返回新的语法树。编译器把返回的代码当普通源码继续做类型检查。展开结束后，二进制里没有「宏」这个实体，它只是提前写好的代码。

按调用方式，宏分两类：

- **独立宏**用 `#` 触发，可以出现在表达式位置（`#stringify(x)`），也可以在声明位置生成一组声明。[^se-0382][^se-0397]
- **附着宏**用 `@` 写在声明上，不替换声明本身，而是在旁边加东西。角色决定加什么：`peer` 加同级声明、`member` 加成员、`accessor` 加访问器、`extension` 加扩展、`conformance` 实现协议；Swift 6.0 新增的 `body` 则直接替换函数体。[^se-0389][^se-0415]

和更早的做法比，差别在三个地方。脚本生成（Sourcery、gyb 这类）是离线产物，容易和源码走散，改一次参数就得重跑；属性包装器只能包属性，拿不到函数体，还带运行时开销；系统 `@available` 判断的是平台版本，管不到 App 自己的营销版本。宏则嵌在源码里、由编译器按需展开、结果参与类型检查，调用方看到的仍是原签名。

工程上，宏的标准分发方式是 Swift Package：包里一个 `.macro` target 放插件、一个普通 target 放运行时代码，消费方解析依赖时会顺带构建插件。本篇的主工程用 CocoaPods，这条路要绕一下，后面单独说。

它也有明确的边界：展开发生在编译期，读不到运行时状态，也不能改变调用方看到的签名。这些特征落到实战里就是三条约束，后面会反复碰到——能力受角色限制，想改函数体只能用 `body`；实现是构建期产物，分发时要考虑构建机而不只是 App；展开结果是可读的普通 Swift，出问题可以直接看。

## 为什么只能用 body 角色

系统 `@available` 只能回答「这个 API 在当前系统版本上能不能用」。App 自己的营销版本写在包元数据里，编译时并不知道用户装的是哪个版本，只能在运行时读。所以这层判断必须是一段「编译期生成、运行时执行」的代码，正好落在上一节说的宏上。

接下来的问题是选哪个角色。要改的不是某个表达式的值，而是函数进入之后走不走业务逻辑，属于控制流；表达式宏、`peer`、`member` 都碰不到函数体，只有 `body` 能拿到原始函数体，并返回替换后的完整函数体。

这里有个容易想当然的地方：不能只前置一个 `guard`。原始业务语句不会被编译器自动追加到 `guard` 后面，必须由宏把原函数体整体搬进去。

还有一点决定了它的运行方式。同一份源代码会打成多个 App 版本，所以插件只能把规则编进二进制，真正的比较发生在运行时。这也解释了一个看着矛盾的现象：**能顺利编译的调用，运行时仍可能被跳过。**

于是这个库自然分成两半：一半决定版本怎么比，一半决定函数体怎么改。先看前者，因为宏生成的代码也要用它。

## 版本模型：先让字符串变得可比较

宏参数是字符串字面量，运行时比较却不能按字符串做：`3.10.0` 在字符串排序里会排在 `3.2.0` 前面，显然不是版本语义。

AppVersionKit 把营销版本定义为三个无符号整数字段，运行时这样解析和比较：

```swift
let installed = AppVersion(3, 2, 0)
let offered = try AppVersion(parsing: "3.10.0")
let shouldOfferUpdate = offered > installed  // true
```

`init(parsing:)` 只接受 `major.minor.patch` 三段 ASCII 数字。空字段、额外字段、空格、预发布标识和溢出都会失败。字段按数值逐段比较，所以 `3.10.0 > 3.2.0`。

两种输入的错误处理方式不同。服务器返回的字符串，由调用方处理解析失败；写在源码里的 `@AppAvailable(min: "3.2")` 则不同——缺一段这种事在编译期就已知，插件可以直接报错。

运行时还有一个入口，只负责提供当前值和查询规则：

```swift
let allowed = AppVersionRuntime.isAvailable(
    min: .init(3, 2, 0),
    max: .init(4, 0, 0)
)
```

区间是 `min <= current < max`。它不是宏的旁路：宏生成的代码和这个 Bool API 用同一套比较规则。展示按钮、选择页面路径这类场景可以先查询、再决定是否创建或调用受限对象，这样「是否显示」和「实际执行」不会变成两份规则。

默认 Provider 从主 Bundle 读营销版本。测试不必改全局单例，用 `TaskLocal` 就能在同步或异步闭包里覆盖：

```swift
struct FixedVersion: AppVersionProvider {
    let currentVersion: AppVersion
}

let visible = AppVersionRuntime.withProvider(
    FixedVersion(currentVersion: .init(3, 2, 0))
) {
    AppVersionRuntime.isAvailable(min: .init(3, 2, 0))
}
```

范围化覆盖会随闭包返回或抛错恢复，也能被继承任务上下文的子任务读到，测试之间不会互相污染。

## 宏内部：替换整个函数体

公开的函数宏声明很短：

```swift
@attached(body)
public macro AppAvailable(
    min: String? = nil,
    minBuild: UInt? = nil,
    max: String? = nil,
    onUnavailable: AppAvailabilityFailurePolicy = .assert
) = #externalMacro(module: "AppVersionMacros", type: "AppAvailableMacro")
```

实现里不用正则解析函数声明，而是读 `FunctionDeclSyntax`、属性参数和原始 `CodeBlockSyntax`。用法约束全部放在编译期，违反就直接产生诊断：

- 只接受唯一的 `min`、`max`、`minBuild` 和 `onUnavailable` 标签；
- 版本号必须是字面量；
- `minBuild` 必须和 `min` 配对；
- 有限区间必须满足 `min < max`。

用法检查通过后，宏才生成函数体。失败时的行为由 `onUnavailable` 决定，而它受返回值类型约束。

### Void 函数：`.skip` 直接返回

```swift
@AppAvailable(min: "3.2.0", onUnavailable: .skip)
func refresh() {
    loadData()
}

// 展开后的结构
func refresh() {
    guard AppVersionKit.AppVersionRuntime.isAvailable(min: .init(3, 2, 0), max: nil) else {
        return
    }
    loadData()
}
```

`.skip` 只允许 Void 返回值。对 `Int`、`Data` 这类返回值，宏不知道业务上正确的备用值是什么，硬生成一个默认值只会把兼容错误藏起来。

### 非 Void 函数：默认 `.assert`，还要处理隐式返回

非 Void 函数默认用 `.assert`。这里有个容易漏掉的细节：单表达式函数的隐式返回。如果只是把 `guard` 插到原函数体前面，原本唯一的表达式就变成第二条语句，编译器不再推断返回值。

AppVersionKit 的做法是把原函数体整体放进 `if` 的成功分支，把 `preconditionFailure` 放进失败分支：

```swift
@AppAvailable(min: "3.2.0")
func value() -> Int { 42 }

// 展开后的结构
func value() -> Int {
    if AppVersionKit.AppVersionRuntime.isAvailable(min: .init(3, 2, 0), max: nil) {
        42
    } else {
        Swift.preconditionFailure("value requires App version >= 3.2.0")
    }
}
```

`preconditionFailure` 返回 `Never`，失败分支满足控制流要求；成功分支则完整保留原有的 `return`、`throw`、`try await`、泛型推断、条件编译和 `defer`。宏本身不增加 `async` 或 `throws`，这些效果仍由原函数声明决定。

系统 `@available` 可以和 `@AppAvailable` 一起用。前者负责系统 SDK 的静态可用性诊断，后者在函数进入时检查 App 版本。两者判断时机不同，所以调用较高系统版本的 API 时，调用点仍然要满足 Swift 的可用性规则。

## 类不能用同一个宏

最初很自然会试着把同一个 `@AppAvailable` 写在类上。编译器直接报 `'body' macro cannot be attached to class`：它在插件运行前就校验角色和目标声明，实现里根本没有按类型分派的机会。把 `body` 和其它角色写进同一个宏声明，或者拆成同名同参数的两个声明，都绕不过这道检查——类仍然过不了 `body` 这一关。

所以类能力换了宏名，也换了角色：

```swift
@attached(member, names: arbitrary)
public macro AppAvailableClass(
    min: String? = nil, minBuild: UInt? = nil, max: String? = nil
) = #externalMacro(module: "AppVersionMacros", type: "AppAvailableClassMacro")
```

`member` 角色不碰已有声明，只往类型里加成员。宏注入一个私有存储属性，版本检查放在它的初始化表达式里：

```swift
@AppAvailableClass(min: "1.11.0")
final class PaymentSession {}

// 展开后的结构，属性名由宏生成唯一后缀
final class PaymentSession {
    nonisolated(unsafe) private var __appVersionCheck_xxxx: Swift.Never? = {
        guard AppVersionKit.AppVersionRuntime.isAvailable(min: .init(1, 11, 0), max: nil) else {
            Swift.preconditionFailure("PaymentSession requires App version >= 1.11.0")
        }
        return nil
    }()
}
```

三个选择值得说明：

- **为什么放在属性初始化表达式里**：普通 Swift 构造一定会初始化存储属性，检查因此跟着每次实例化执行。不用逐个初始化器标注，继承初始化器的子类也能直接标注。
- **为什么类型是 `Never?`**：这个属性只可能是 nil，不携带任何业务状态；合成的 Codable 不会为它增加字段，解码时可能初始化它，之后没有代码会改写。
- **为什么加 `nonisolated(unsafe)`**：属性只写一次，严格并发检查下要显式说明它不参与 actor 隔离，否则部分模型编译不过。

宏本身还有两道防线：只接受类声明，别的形态直接给诊断；`min` 和 `max` 都没给时返回空数组，不往类里塞成员。属性名经 `makeUniqueName` 生成，不会和已有成员冲突。

低版本创建实例时，检查调用 `preconditionFailure`。这个行为在 Debug 和普通 Release 优化下成立，但边界要说清：

- 检查发生在初始化表达式里，所以实参、排在它前面的属性初始化表达式、便利初始化器委托前的语句，都可能先执行；
- 用 `-Ounchecked` 时，编译器可以去掉前置条件检查；
- 只引用类型名、调用静态方法、访问已有实例，都不会触发构造检查；
- 新增的存储属性会参与合成协议实现，Codable 编码和严格并发编译都要用真实模型验证，不能只看空类。

如果低版本应该走另一条页面或流程，入口还是先调 Bool 查询更稳妥。

## 同一营销版本里的 build 门槛

营销版本相同、补丁分批发放时，只看 `1.11.0` 不够。库把 build 条件做成营销版本下限的附属条件：

```swift
@AppAvailable(min: "1.11.0", minBuild: 1200)
func pay() {}
```

判断顺序是先看营销版本是否落在区间内，只有当前版本恰好等于下限时，才去读 `CFBundleVersion`。于是：

| 当前版本 | 是否满足 |
| --- | --- |
| `1.11.0 (1199)` | 否，build 低于 1200 |
| `1.11.0 (1200)` | 是 |
| `1.11.1 (1)` | 是，营销版本已高于下限，不再看 build |
| `2.0.0`，另配 `max: "2.0.0"` | 否，`max` 是开区间 |

## 支持 CocoaPods：插件跟着 Pod 一起发

CocoaPods 没有宏 target 这个概念。它只认源文件和编译参数，所以接入的关键是把两件事拆开：哪些代码编进 App，哪个可执行文件留在构建机上跑。

SwiftPM 里这层关系是现成的：`.macro` target 依赖 `SwiftCompilerPlugin`、`SwiftSyntaxMacros` 和解析器模块，消费方解析 Package 时会自动构建插件。换成 CocoaPods，就得手工把同样的事补一遍。

### 源码并成一个模块

Package 里是四个 target：模型、运行时、宏声明、宏实现。打包时只把前三个目录放进 zip 的 `Sources/`，宏实现不进 Pod 源码；Pod 再用 `source_files` 一把收走：

```ruby
s.source_files = 'Sources/**/*.swift'
```

这样调用方 `import AppVersionKit` 就能同时拿到声明和运行时。声明文件开头的 `#if !COCOAPODS` 和 `import AppVersionRuntime` 就是为这个场景准备的：走 SwiftPM 时它们是独立模块，走 CocoaPods 时已经并在一起，不需要也不该再 import。

### 插件在构建机上编译，随包下发

插件是 macOS 可执行文件，不能进 iOS App，也不该让每台开发机、每条 CI 各自编一遍。打包脚本在构建 Mac 上跑一次 SwiftPM：

```bash
swift build -c release --product AppVersionKit
plugin="$(swift build -c release --show-bin-path)/AppVersionMacros"
lipo -archs "$plugin"   # 必须包含 arm64
```

随后把 `Sources/`、`Plugins/AppVersionMacros` 和 SwiftSyntax 的 LICENSE 打进 zip，算 sha256，用模板生成 podspec。`preserve_paths` 要显式写上插件路径——它不参与编译，只有声明为保留，安装后才稳定地留在 Pod 目录里；`source` 指向 zip 和校验和，Pod 下载后就能拿到可执行文件。

```ruby
s.preserve_paths = ['Plugins/AppVersionMacros', 'ThirdPartyNotices/swift-syntax-LICENSE.txt']
```

这样做的收益是消费方不必再拉 SwiftSyntax，也不必在本地编译插件。代价是插件和工具链绑死：SwiftSyntax 与编译器接口对不上时，只能重新发版。

### Pod 和 App 两侧都要传

编译器默认不知道插件在哪，需要显式告诉它：

```
-load-plugin-executable "<可执行文件路径>#AppVersionMacros"
```

同一个插件，在两个位置路径不一样：编译 Pod 自己时用 `$(PODS_TARGET_SRCROOT)`，编译 App target 时用 `$(PODS_ROOT)`。所以 podspec 要分别配：

```ruby
s.pod_target_xcconfig = {
  'OTHER_SWIFT_FLAGS' => '$(inherited) -load-plugin-executable "$(PODS_TARGET_SRCROOT)/Plugins/AppVersionMacros#AppVersionMacros"'
}
s.user_target_xcconfig = {
  'OTHER_SWIFT_FLAGS' => '$(inherited) -load-plugin-executable "$(PODS_ROOT)/AppVersionKit/Plugins/AppVersionMacros#AppVersionMacros"'
}
```

### 业务 Pod 要自己再传一遍

这是实际踩到的坑。业务 Pod 是独立的 Swift 编译目标，App target 的 `OTHER_SWIFT_FLAGS` 传不进去。它自己的 podspec 里必须重复一次：

```ruby
s.dependency 'AppVersionKit'
s.pod_target_xcconfig = {
  'OTHER_SWIFT_FLAGS' => '$(inherited) -load-plugin-executable "$(PODS_ROOT)/AppVersionKit/Plugins/AppVersionMacros#AppVersionMacros"'
}
```

漏掉这一处，症状很有迷惑性：主工程能展开，业务 Pod 能 import，但一在方法上使用宏就报 `external macro implementation type ... could not be found`。排查时别只看 App 的编译设置，去 Pods 生成的 xcconfig 里确认业务 Pod 自己的 `OTHER_SWIFT_FLAGS`。

### 验证与环境

独立消费 Demo 已经移除 Swift Package 引用，只走 Pod。验证要覆盖三件事：业务 Pod 里能展开宏、App 包里不出现插件或 SwiftSyntax、低版本进程仍按预期终止。

当前验证环境是 CocoaPods 1.17.0、静态 framework、Apple Silicon、Xcode 27.2、Swift 6.4.2。发版时还要单独考虑插件的交付位置、开发机和 CI 的架构（必须含 arm64）、可执行权限，以及 SwiftSyntax 与编译器的版本匹配。升级 Xcode 或 Swift 后，先重跑展开测试和真实消费者编译，别只看 Package 自己的单元测试。

公开仓里有 SwiftPM 源码，也有本地 Pod 打包和消费样例。[Demo](https://github.com/AmatsuZero/AppVersionKit/tree/0.2.0/Demo) · [Pod 消费样例](https://github.com/AmatsuZero/AppVersionKit/tree/0.2.0/Tests/PodConsumer)

## 测试：展开、运行、消费者

宏测试至少要覆盖三件不同的事。

- **展开测试**直接断言生成的 Swift 代码，覆盖参数诊断、`minBuild`、Void 的提前返回、带返回值的隐式返回和类成员生成。它最适合发现原函数体被替换或漏拼接。
- **运行时测试**用固定 Provider 覆盖版本区间、build 边界、错误恢复和异步任务作用域。它证明的是比较规则，不是某段展开文本。
- **消费者测试**用真实编译器构建带宏调用的函数、类和独立模块，覆盖插件发现、与系统 `@available` 共存、`async throws` 和泛型——这些只有类型检查才能验证。

举个具体的例子。验证低版本误创建类时，测试脚本把样例编译成独立的 Release 进程，给它一个低于门槛的 Bundle 版本，检查终止信号和初始化方法里的业务输出。只有这样才能抓到「宏展开里有检查、某条构造路径却没执行」的情况。

主工程升级时，我们另外在模拟器跑了两个已有场景：配网关闭按钮的显示与点击用同一条版本规则；升级提示能区分服务器返回的较新版本和无效输入。[消费者验证脚本](https://github.com/AmatsuZero/AppVersionKit/blob/0.2.0/Scripts/check-consumer.sh)

## 边界

AppVersionKit 目前只覆盖两种形态：有实现体的 Swift 方法用 `@AppAvailable`，class 构造用 `@AppAvailableClass`。初始化器、属性访问器、下标、闭包、Objective-C 声明和 result builder 函数体都不在支持范围，一个函数也只能叠加一个函数体宏。

回到开头那类需求，选哪个入口，其实由「失败时应该发生什么」决定：按钮先用 Bool 查询决定是否展示；允许安静跳过的 Void 操作用 `.skip`；低版本创建某个对象就意味着走错路径时，在类上标构造约束。三个入口共用同一个版本模型，用户在旧版本上看到什么，仍然由业务决定。

## 参考资料

[^swift-59]: [Swift 5.9 发布说明](https://www.swift.org/blog/swift-5.9-released/)

[^se-0382]: [SE-0382 表达式宏](https://github.com/swiftlang/swift-evolution/blob/main/proposals/0382-expression-macros.md)

[^se-0397]: [SE-0397 独立声明宏](https://github.com/swiftlang/swift-evolution/blob/main/proposals/0397-freestanding-declaration-macros.md)

[^se-0389]: [SE-0389 附着宏](https://github.com/swiftlang/swift-evolution/blob/main/proposals/0389-attached-macros.md)

[^se-0415]: [SE-0415 函数体宏](https://github.com/swiftlang/swift-evolution/blob/main/proposals/0415-function-body-macros.md)
