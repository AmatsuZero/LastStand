---
title: "Swift 宏如何读取 #if 中的属性"
date: 2026-12-08T07:19:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["Swift", "构建", "踩坑"]
---

一个类宏可以给静态方法附加函数体宏。我们希望函数同时遵守类上的最低版本和方法自己的更高门槛。在 Swift 6.4.2 上，把条件编译写在属性两侧，源文件仍能编译，展开结果却可能少一道检查。

```swift
@AppAvailableClass(min: "1.15.0", checkStaticMethods: true)
class Session {
    #if os(macOS)
    @AppAvailable(min: "1.16.0")
    #endif
    static func start() -> Int { 4 }
}
```

在 macOS 上，版本 1.15.0 应能使用这个类，调用 `start()` 仍需等到 1.16.0。最初实现遍历 `function.attributes`，把每项转为 `AttributeSyntax`，判断开发者是否已经标注了方法。条件块在这份列表里是一个 `IfConfigDeclSyntax`。转换时整个块被过滤掉，于是类宏又给方法附加了一个函数体宏。实际展开只留下类的检查。

修复时用 SwiftSyntax 604.0.0 附带的 SwiftIfConfig，按编译器传给插件的目标配置展开属性列表，然后在生效的属性中查找方法宏。读取外围类的标注时做相同处理。如果工具没有提供编译配置，应对无法判定的条件属性给出诊断，引导使用方把整个声明放进 `#if`。

```swift
let resolved = attributes.removingInactive(in: configuration)
for diagnostic in resolved.diagnostics { context.diagnose(diagnostic) }
let active = resolved.result.cast(AttributeListSyntax.self)
```

用 `swiftc -typecheck -Xfrontend -dump-macro-expansions` 检查上述示例，修复后的方法入口先判断 `Self.isAppAvailable`，再判断方法自身的 1.16.0。另一个用例只用 `#if` 包住类的标注，确认类门槛依然出现在静态方法入口。普通方法和整个声明包在条件块中的写法应分别测试。这里验证的是编译器插件得到的活动分支，独立运行的源码扫描器需要另行提供目标构建配置才能作出相同判断。
