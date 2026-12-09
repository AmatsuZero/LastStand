---
title: "Swift Macro 实战：给 API 加上 App 版本约束"
date: 2026-12-07T17:56:00+08:00
lastmod: 2026-12-09T21:00:00+08:00
draft: false
description: "从散落的版本判断出发，用 Swift 宏约束函数和类，用构建插件检查调用点，并通过 SwiftPM 和 CocoaPods 接入 iOS 项目。"
categories: ["绿联工作笔记"]
tags: ["Swift", "SwiftPM", "Xcode", "构建", "依赖", "原创"]
---
「这个入口只在 3.2.0 以上显示」这类判断，散在控制器里久了就会不一致。展示层和执行层各写一套条件，漏一处编译器也不会提醒。


App 迭代到一定阶段，总会有一类兼容逻辑开始重复：某个入口只在 3.2.0 及以上版本显示，某个方法只能由新版本执行，某次同一营销版本的补丁从特定 build 开始生效。最初它们通常散在控制器和业务方法里：读 Bundle、比较字符串、在每个调用点补一个 `guard`。

这种代码不难写，难的是一致。展示层和执行层容易各自维护一套条件，漏掉一处编译器也不会提醒，测试还得想办法替换全局版本来源。我们想要的是接近系统 `@available` 的声明体验，只是判断对象从操作系统版本换成当前 App 的版本：

```swift
@AppAvailable(min: "3.2.0")
func startNewFlow() {
    // 业务逻辑
}
```

AppVersionKit 最早用函数体宏生成这段检查：展开结果可以在 Xcode 里用 **Expand Macro** 查看，也可以在测试里注入版本，观察原函数体是否执行。本文以 `0.8.0` 为准，覆盖四块能力：

- **版本约束**：函数用 `@AppAvailable`，类的构造和静态方法用 `@AppAvailableClass`；
- **运行时开关**：同一版本里按业务开关启用功能，并能在不可用时上报事件；
- **构建期检查**：用一个随 App 构建执行的检查器，提示宏看不到的调用点；
- **接入方式**：SwiftPM 直接可用，CocoaPods 需要把插件单独发出去。

[AppVersionKit 0.8.0 源码和 Demo](https://github.com/AmatsuZero/AppVersionKit/tree/0.8.0)

## 背景：Swift 宏是什么

宏是 Swift 5.9 引入、随 Xcode 15 落地的一项编译期能力，2023 年发布，到今天仍算新。它补的是一类长期靠脚本或手写填补的空白：有些样板代码没法用泛型、协议或属性包装器表达，比如「给一批方法加上同一段前置检查」。[^swift-59]

一个宏分成两半。调用侧在源码里写 `#foo(...)` 或 `@Foo`；实现侧是一个跑在构建机器上的 Swift 插件，接收 SwiftSyntax 语法树，返回新的语法树。编译器把返回的代码当普通源码继续做类型检查。展开结束后，二进制里没有「宏」这个实体，它只是提前写好的代码。

按调用方式，宏分两类：

- **独立宏**用 `#` 触发，可以出现在表达式位置（`#stringify(x)`），也可以在声明位置生成一组声明。[^se-0382][^se-0397]
- **附着宏**用 `@` 写在声明上，不替换声明本身，而是在旁边加东西。角色决定加什么：`peer` 加同级声明、`member` 加成员、`memberAttribute` 给已有成员追加属性、`accessor` 加访问器、`extension` 加扩展、`conformance` 实现协议；Swift 6.0 新增的 `body` 则直接替换函数体。[^se-0389][^se-0415]

和更早的做法比，差别在三个地方。脚本生成（Sourcery、gyb 这类）是离线产物，容易和源码走散，改一次参数就得重跑；属性包装器只能包属性，拿不到函数体，还带运行时开销；系统 `@available` 判断的是平台版本，管不到 App 自己的营销版本。宏则嵌在源码里、由编译器按需展开、结果参与类型检查，调用方看到的仍是原签名。

工程上，宏的标准分发方式是 Swift Package：包里一个 `.macro` target 放插件、一个普通 target 放运行时代码，消费方解析依赖时会顺带构建插件。本篇的主工程用 CocoaPods，这条路要绕一下，后面单独说。

它也有明确的边界：展开发生在编译期，读不到运行时状态，也不能改变调用方看到的签名。这些特征落到实战里就是三条约束，后面会反复碰到——能力受角色限制，想改函数体只能用 `body`；实现是构建期产物，分发时要考虑构建机而不只是 App；展开结果是可读的普通 Swift，出问题可以直接看。

## 为什么只能用 body 角色

系统 `@available` 只能回答「这个 API 在当前系统版本上能不能用」。App 自己的营销版本写在包元数据里，编译时并不知道用户装的是哪个版本，只能在运行时读。所以这层判断必须是一段「编译期生成、运行时执行」的代码，正好落在上一节说的宏上。

接下来的问题是选哪个角色。要改的不是某个表达式的值，而是函数进入之后走不走业务逻辑，属于控制流；表达式宏、`peer`、`member` 都碰不到函数体，只有 `body` 能拿到原始函数体，并返回替换后的完整函数体。

这里有个容易想当然的地方：不能只前置一个 `guard`。原始业务语句不会被编译器自动追加到 `guard` 后面，必须由宏把原函数体整体搬进去。

还有一点决定了它的运行方式。同一份源代码会打成多个 App 版本，所以插件只能把规则编进二进制，真正的比较发生在运行时。这也解释了一个看着矛盾的现象：**能顺利编译的调用，运行时仍可能被跳过。**

于是这个库先得把「版本怎么比」定下来，宏生成的代码也要用这套规则。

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

## 函数宏：替换整个函数体

公开的函数宏声明很短：

```swift
@attached(body)
public macro AppAvailable(
    min: String? = nil,
    minBuild: UInt? = nil,
    max: String? = nil,
    feature: String? = nil,
    onUnavailable: AppAvailabilityFailurePolicy = .assert,
    severity: AppAvailabilityDiagnosticSeverity = .error
) = #externalMacro(module: "AppVersionMacros", type: "AppAvailableMacro")
```

`feature` 和 `severity` 分别用于运行时开关和构建诊断，含义放到后面两节，这里先看门控本身。

实现里不用正则解析函数声明，而是读 `FunctionDeclSyntax`、属性参数和原始 `CodeBlockSyntax`。用法约束全部放在编译期，违反就直接产生诊断：

- 参数标签不能重复，版本、build 和开关键需使用对应的字面量；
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

// 简化后的控制流，省略失败事件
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

// 简化后的控制流，SDK 通过 Runtime 报告事件后终止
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

## 类宏：换宏名，也换角色

最初很自然会试着把同一个 `@AppAvailable` 写在类上。编译器直接报 `'body' macro cannot be attached to class`：它在插件运行前就校验角色和目标声明，实现里根本没有按类型分派的机会。把 `body` 和其它角色写进同一个宏声明，或者拆成同名同参数的两个声明，都绕不过这道检查——类仍然过不了 `body` 这一关。

所以类能力换了宏名，也换了角色。它需要两个附着角色，一个负责构造，一个负责静态方法：

```swift
@attached(memberAttribute)
@attached(member, names: arbitrary)
public macro AppAvailableClass(
    min: String? = nil, minBuild: UInt? = nil, max: String? = nil,
    feature: String? = nil, severity: AppAvailabilityDiagnosticSeverity = .error,
    checkStaticMethods: Bool = true
) = #externalMacro(module: "AppVersionMacros", type: "AppAvailableClassMacro")
```

### 构造检查：一个私有存储属性

`member` 角色增加类型成员，构造检查放在一个私有存储属性的初始化表达式里：

```swift
@AppAvailableClass(min: "1.11.0")
final class PaymentSession {}

// 简化后的构造检查，省略可用性查询和失败事件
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

属性名经 `makeUniqueName` 生成，以避开已有成员。宏只接受类声明；没有版本或开关约束时，会省略这个存储属性。

除了成员，宏还生成一个静态属性 `Type.isAppAvailable`，让调用方在创建对象之前用同一套规则判断。后面静态方法和构建期检查都会用到它：

```swift
guard PaymentSession.isAppAvailable else { return }
```

低版本创建实例时，检查调用 `preconditionFailure`。这个行为在 Debug 和普通 Release 优化下成立，但边界要说清：

- 检查发生在初始化表达式里，所以实参、排在它前面的属性初始化表达式、便利初始化器委托前的语句，都可能先执行；
- 用 `-Ounchecked` 时，编译器可以去掉前置条件检查；
- 引用类型名或访问已有实例时，不会触发构造检查；
- 新增的存储属性会参与合成协议实现，Codable 编码和严格并发编译都要用真实模型验证，不能只看空类。

### 静态方法和类方法

静态调用没有实例化过程，藏在属性初始化里的检查碰不到它。`memberAttribute` 角色补这一块：给类体内直接声明的 `static func` 和 `class func` 追加函数体宏，生成的函数体先查询 `Self.isAppAvailable`，再执行方法。如果方法本身已经写了 `@AppAvailable`，两个宏会在一次展开里合并，先检查类规则，再检查方法规则。

`checkStaticMethods` 在 `0.6.0` 引入时默认关闭，`0.7.0` 起默认开启。需要在低版本保留静态调用时，显式传 `checkStaticMethods: false`。

覆盖范围有明确的边：实例方法、访问器、扩展中的方法，以及子类自己实现的 override，都不会自动获得这段函数体检查。

## 运行时开关与失败事件

版本号能表达「什么时候交付」，表达不了「这次交付给谁」。这两件事分别由开关和事件承担，都发生在运行时。

### 用 feature 参数挂业务开关

从 `0.3.0` 起，要给函数、类或 Bool 查询加业务开关，就在宏参数里写 `feature`：

```swift
@AppAvailable(min: "1.11.0", minBuild: 1200, feature: "NewPayment", onUnavailable: .skip)
func showPaymentEntry() {}
```

运行时先检查营销版本和 build，再同步查询宿主安装的 `FeatureFlagProvider`。也可以只指定 `feature`，让版本区间不设限。几点约束值得记住：

- Provider 由宿主提供，可以只查已加载到内存的配置——库自己不发网络请求；
- 未安装 Provider 时，开关按关闭处理；
- 测试用 `withFeatureFlagProvider` 在当前作用域临时注入开关状态，和版本覆盖是同一套思路。

### 不可用时上报事件

从 `0.5.0` 起，函数或类走到不可用分支时，宿主可以通过 `AppVersionRuntime.configureAvailabilityEventHandler` 收到 `AppAvailabilityEvent`。事件里带着声明、源码位置、版本与 build 要求、开关键和失败策略——足够定位是哪条规则拦下了哪个调用。

回调在调用线程执行，接着按 `onUnavailable` 收尾：`.skip` 返回，`.assert` 触发 `preconditionFailure`。注意单纯查询 Bool 或 `Type.isAppAvailable` 不会上报事件，这正是设计意图：查询是用来「决定要不要走另一条路」的，不该刷出失败告警。

[Feature Flag API](https://github.com/AmatsuZero/AppVersionKit/tree/0.8.0#feature-flag) · [不可用事件 API](https://github.com/AmatsuZero/AppVersionKit/tree/0.8.0#运行时不可用事件)

## 构建期检查：宏看不到的调用点

函数体宏只能看到被标注的声明。给类加上 `@AppAvailableClass` 之后，展开阶段手里没有整份 App 源码，不知道谁会在低版本上调用它；函数也一样，`@AppAvailable` 只保护自己那一段函数体，拦不住别处直接调用。这个缺口靠另一个工具补：`app-availability-check` 在构建时读取目标的 Swift 源文件、营销版本和 build，把诊断定位到调用行。

### 报错长什么样

先看函数。设备分享在旧版本已经可用，只有新流程从 `1.13.0` 起启用，入口按版本分流之前长这样：

```swift
func openDeviceSharing() {
    openNewSharingFlow()
}

@AppAvailable(min: "1.13.0")
private func openNewSharingFlow() {
    // 启动新版分享流程。
}
```

目标版本低于 `1.13.0` 时，调用行直接标红，报错里连改法一起给了：

![Xcode 报错：openNewSharingFlow() 需要 App 版本不低于 1.13.0，建议在调用前查询 AppVersionRuntime.isAvailable(min:)，或给外层方法加 @AppAvailable](xcode-check-function-error.png)

照提示在入口分流，红线消失。这个判断同时是运行时保护，低版本真的不会走进新流程：

```swift
func openDeviceSharing() {
    if AppVersionRuntime.isAvailable(min: .init(1, 13, 0)) {
        openNewSharingFlow()
    } else {
        openLegacySharingFlow()
    }
}
```

![Xcode 无报错：入口按版本分流后，低版本走原有分享流程，达到 1.13.0 才进入新流程](xcode-check-function-fixed.png)

类的情况一样。静态调用没有实例化过程，藏在属性初始化表达式里的检查碰不到它：

```swift
@AppAvailableClass(min: "1.13.0")
final class SharingSession {
    static func start() {
        // 启动新版分享会话。
    }
}

func startSharingIfAvailable() {
    SharingSession.start()
}
```

![Xcode 报错：start() 需要 App 版本不低于 1.13.0，建议先查询 SharingSession.isAppAvailable](xcode-check-class-error.png)

补上查询后通过。这个 `guard` 同样在运行时生效：

```swift
func startSharingIfAvailable() {
    guard SharingSession.isAppAvailable else { return }
    SharingSession.start()
}
```

![Xcode 无报错：先查询 SharingSession.isAppAvailable，再调用 start()](xcode-check-class-fixed.png)

如果中间封装了一层函数，把满足原要求的 `@AppAvailable` 标在包装函数上，检查器会接着检查它的直接调用点。

版本和 build 达标后，纯版本约束的诊断自然消失，但动态开关仍要在运行时查询——检查器读的是构建期配置，不是用户手机里的开关。

**诊断级别**默认是 `error`，构建会失败。函数和类可以各自指定 `severity: .warning` 或 `.error`；宿主还能用 `APP_AVAILABILITY_SEVERITY` 调整未指定级别的声明。这个设置只影响构建诊断，不改变运行时行为：函数仍按 `onUnavailable`，类仍照常执行构造和静态方法检查。

**识别能力**是一层语法分析。它能识别直接构造、按名称和参数标签定位的调用，以及简单的 `if` 和 `guard`。重载、类型别名、工厂方法、协议派发、跨模块调用和复杂的条件编译可能超出范围。所以它和宏是互补的两道网：宏负责运行时兜底，检查器负责把没人兜的地方提前暴露出来。

### 它怎么跑起来：挂在构建阶段

检查器不是编译器插件，没法像宏那样用 `-load-plugin-executable` 挂到编译参数上。它需要源码清单、营销版本和 build，只能在目标构建时执行一次，所以要由工程侧的一个构建阶段驱动。两家包管理器各有一套接法。

SwiftPM 用构建工具插件，`AppVersionKitAvailability` 就是这样声明的：

```swift
.target(name: "App", plugins: ["AppVersionKitAvailability"])
```

| 场景 | 配置 |
| --- | --- |
| Xcode 里的 App target | 在 **Build Phases → Run Build Tool Plug-ins** 选择 `AppVersionKitAvailability`。插件运行时读取当前 target 的 `MARKETING_VERSION` 和 `CURRENT_PROJECT_VERSION`。 |
| 命令行 SwiftPM | 在消费目标的 `plugins` 中添加 `AppVersionKitAvailability`，并在消费包的 `Package.swift` 旁放一份 `AppVersionKit.json`，例如 `{"version":"1.15.0","build":"3"}`。修改 JSON 会触发增量检查。 |

Xcode 这条路的好处是版本号直接来自工程设置，不用再维护一份 JSON；命令行没有 Xcode 的构建设置，才需要那个外部文件。

CocoaPods 没有构建工具插件这个概念，改用一个 gem 代劳：

```ruby
# Gemfile
gem 'cocoapods-appversionkit'

# Podfile
plugin 'cocoapods-appversionkit'
```

`pod install` 时，它为依赖了 AppVersionKit 的 App target 添加 `[CP-User] Check AppVersionKit availability` 阶段。

这里有个时序限制值得单独说：`prepare_command` 发生在安装阶段，那时还没有当次构建的源码清单和版本设置，所以安装时只能生成阶段入口，不能直接跑检查。真正执行发生在 Xcode 构建时——该阶段调用 Pods 目录里的脚本，脚本读取当前 target 的 `SwiftFileList`、还原其中的路径转义，再执行随 Pod 分发的检查器。重新安装会复用已有阶段，不会重复添加。

## 装进工程：打包与分发

到这里，这个库有两个构建期产物：展开函数的宏插件，和扫描调用点的检查器。上一节说了检查器怎么被构建阶段调用，这一节说两者怎么随包分发：SwiftPM 能直接表达，CocoaPods 得手工补。

### SwiftPM：宏插件跟随 Package 构建

`.macro` target 依赖 `SwiftCompilerPlugin`、`SwiftSyntaxMacros` 和解析器模块，消费方解析 Package 时会自动编译插件，不需要额外配置。

### CocoaPods：源码并成一个模块

CocoaPods 没有宏 target 这个概念，只认源文件和编译参数。AppVersionKit 的代码分在模型、运行时、宏声明和宏实现四个 target，打包时把前三个放进 zip 的 `Sources/`，由 Pod 编译进同一个模块：

```ruby
s.source_files = 'Sources/**/*.swift'
```

这样调用方 `import AppVersionKit` 就能同时拿到声明和运行时。声明文件开头的 `#if !COCOAPODS` 和 `import AppVersionRuntime` 就是为这个场景准备的：走 SwiftPM 时它们是独立模块，走 CocoaPods 时已经并在一起，不需要也不该再 import。

### CocoaPods：可执行文件随包下发

两个可执行文件都不能进 iOS App，也不该让每台开发机、每条 CI 各自编一遍。打包脚本在构建 Mac 上跑一次 SwiftPM：

```bash
swift build -c release
plugin="$(swift build -c release --show-bin-path)/AppVersionMacros"
lipo -archs "$plugin"   # 必须包含 arm64
```

随后把 `Sources/`、宏插件 `Plugins/AppVersionMacros`、调用点检查器 `Plugins/app-availability-check` 和 SwiftSyntax 的许可证打进 zip，podspec 的 `source` 记录归档地址和 SHA-256。两个可执行文件都由 `preserve_paths` 保留在安装目录，供 macOS 构建机执行：

```ruby
s.preserve_paths = [
  'Plugins/AppVersionMacros',
  'Plugins/app-availability-check',
  'ThirdPartyNotices/swift-syntax-LICENSE.txt'
]
```

收益是消费方不必再拉 SwiftSyntax，也不必在本地编译插件。代价是插件和工具链绑死：SwiftSyntax 与编译器接口对不上时，只能重新发版。

### CocoaPods：Pod 和 App 两侧都要传

编译器默认不知道宏插件在哪，需要显式告诉它：

```text
-load-plugin-executable "<可执行文件路径>#AppVersionMacros"
```

同一个文件，两个位置路径不一样：编译 Pod 自己时用 `$(PODS_TARGET_SRCROOT)`，编译 App target 时用 `$(PODS_ROOT)`。所以 podspec 要分别配：

```ruby
s.pod_target_xcconfig = {
  'OTHER_SWIFT_FLAGS' => '$(inherited) -load-plugin-executable "$(PODS_TARGET_SRCROOT)/Plugins/AppVersionMacros#AppVersionMacros"'
}
s.user_target_xcconfig = {
  'OTHER_SWIFT_FLAGS' => '$(inherited) -load-plugin-executable "$(PODS_ROOT)/AppVersionKit/Plugins/AppVersionMacros#AppVersionMacros"'
}
```

**业务 Pod 要自己再传一遍**，这是实际踩到的坑。业务 Pod 是独立的 Swift 编译目标，App target 的 flags 传不进去，它自己的 podspec 里必须重复一次：

```ruby
s.dependency 'AppVersionKit'
s.pod_target_xcconfig = {
  'OTHER_SWIFT_FLAGS' => '$(inherited) -load-plugin-executable "$(PODS_ROOT)/AppVersionKit/Plugins/AppVersionMacros#AppVersionMacros"'
}
```

漏掉这一处，症状很有迷惑性：主工程能展开，业务 Pod 能 import，但一在方法上使用宏就报 `external macro implementation type ... could not be found`。排查时别只看 App 的编译设置，去 Pods 生成的 xcconfig 里确认业务 Pod 自己的 `OTHER_SWIFT_FLAGS`。

公开仓提供 SwiftPM 源码、本地 Pod 打包脚本和消费样例。[完整接入步骤](https://github.com/AmatsuZero/AppVersionKit/tree/0.8.0#在构建时检查调用点)

## 测试与验证环境

宏测试要覆盖四件不同的事。

- **展开测试**直接断言生成的 Swift 代码，覆盖参数诊断、`minBuild`、Void 的提前返回、带返回值的隐式返回和类成员生成。它最适合发现原函数体被替换或漏拼接。
- **运行时测试**用固定 Provider 覆盖版本区间、build 边界、开关状态、失败事件、错误恢复和异步任务作用域。
- **消费者测试**用真实编译器构建带宏调用的函数、类和独立模块，覆盖插件发现、与系统 `@available` 共存、`async throws` 和泛型——这些只有类型检查才能验证。
- **构建插件测试**复用同一个消费目标的构建目录，验证只改版本、build 或诊断级别时会重新检查，再单独改源码确认增量输入生效。[SwiftPM 消费测试脚本](https://github.com/AmatsuZero/AppVersionKit/blob/0.8.0/Scripts/check-swiftpm-plugin.sh)

举个具体的例子。验证低版本误创建类时，测试脚本把样例编译成独立的 Release 进程，给它一个低于门槛的 Bundle 版本，检查终止信号和初始化方法里的业务输出。只有这样才能抓到「宏展开里有检查、某条构造路径却没执行」的情况。

首次接入主工程时，我们在模拟器验证了两个已有场景：配网关闭按钮的显示与点击共用版本规则，升级提示能区分服务器返回的较新版本和无效输入。发布 `0.8.0` 时，另用独立 SwiftPM 工程从 GitHub 标签拉包、编译并执行带宏的函数，CocoaPods 链路则用独立 iOS 工程验证安装和调用。[消费者验证脚本](https://github.com/AmatsuZero/AppVersionKit/blob/0.8.0/Scripts/check-consumer.sh)

独立消费 Demo 已经移除 Swift Package 引用，只走 Pod。验证要覆盖三件事：业务 Pod 里能展开宏、App 包里不出现插件或 SwiftSyntax、低版本进程仍按预期终止。

当前验证环境是 CocoaPods 1.17.0、静态 framework、Apple Silicon、Xcode 27.2、Swift 6.4.2。`0.8.0` 的公开 SwiftPM 包使用 Swift tools 6.4 和 SwiftSyntax 604.0.0，最低部署版本为 iOS / iPadOS 15.1、macOS 12——工具链版本约束的是构建环境，最低部署版本约束的是 App 的运行环境。

发版时还要单独考虑插件的交付位置、开发机和 CI 的架构（必须含 arm64）、可执行权限，以及 SwiftSyntax 与编译器的版本匹配。升级 Xcode 或 Swift 后，先重跑展开测试和真实消费者编译，别只看 Package 自己的单元测试。[Demo](https://github.com/AmatsuZero/AppVersionKit/tree/0.8.0/Demo) · [Pod 消费样例](https://github.com/AmatsuZero/AppVersionKit/tree/0.8.0/Tests/PodConsumer)

## 边界

有实现体的普通 Swift 函数和方法可以直接用 `@AppAvailable`，类的构造和类体内的静态方法由 `@AppAvailableClass` 覆盖。单独标注初始化器、属性访问器、下标、闭包、Objective-C 声明和 result builder 函数体仍超出支持范围。一个函数只能使用一个函数体宏。

构建期检查是一层语法分析，不是编译器本身，前面列的识别边界同样要算进来。

回到开头的场景：按钮可以先用 Bool 查询决定是否展示，允许跳过的 Void 操作可以用 `.skip`，低版本误建对象或误调静态方法时可以由类宏拦截。启用构建插件后，开发者还能在调用行收到提示，决定是补上运行时分支，还是把约束传给上一层。

## 参考资料

[^swift-59]: [Swift 5.9 发布说明](https://www.swift.org/blog/swift-5.9-released/)

[^se-0382]: [SE-0382 表达式宏](https://github.com/swiftlang/swift-evolution/blob/main/proposals/0382-expression-macros.md)

[^se-0397]: [SE-0397 独立声明宏](https://github.com/swiftlang/swift-evolution/blob/main/proposals/0397-freestanding-declaration-macros.md)

[^se-0389]: [SE-0389 附着宏](https://github.com/swiftlang/swift-evolution/blob/main/proposals/0389-attached-macros.md)

[^se-0415]: [SE-0415 函数体宏](https://github.com/swiftlang/swift-evolution/blob/main/proposals/0415-function-body-macros.md)
