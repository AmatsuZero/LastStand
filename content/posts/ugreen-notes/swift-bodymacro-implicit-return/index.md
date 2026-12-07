---
title: "Swift BodyMacro 加入 guard 后，怎样保留单表达式函数的隐式返回"
date: 2026-12-07T11:06:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "Xcode", "构建"]
---

## 现象

泛型函数原本可以用一行表达式返回值。附加函数体宏后，编译器报 `missing return in global function expected to return 'T'`。

```swift
func get<T>(_ value: T) async throws -> T {
    try await source(value)
}
```

## 已验证成因

用 SwiftSyntax 把一条入口 `guard` 加在 `body.statements` 前，表达式还在展开结果里，函数体却已经有两条语句。原来适用的单表达式隐式返回规则随之失效。失败分支调用 `preconditionFailure` 只处理退出分支，成功分支仍要返回原表达式的值。

## 有效恢复

在插入检查之前识别原函数体的结构。此次验证的函数有显式泛型返回类型，原函数体恰好只有一条表达式。生成入口检查并把该表达式放进显式 `return`，保留表达式携带的 `try await`。已有显式 `return` 的多语句函数继续使用原语句序列。

## 边界

此实验覆盖普通调用表达式。返回 Void、表达式形式的 if/switch、result builder 以及条件编译分支各有自己的语义，需要独立编译用例才能判断支持范围。

## 证据

Xcode 27.2、Apple Swift 6.4.2，用同一份泛型消费者分别加载两种展开方式。直接拼接语句的版本编译失败。补回返回值的版本成功编译并执行，断言取得整数 42，抛错分支捕获到原错误。另一方法中的嵌套闭包、显式返回和 defer 按预期记录副作用，Void 方法的提前返回跳过了副作用。使用 `swiftc -Xfrontend -dump-macro-expansions` 可对照实际展开文本。

## 后续验证：显式 return 与 Never

同一工具链上，`func f() -> Int { stop() }` 可以编译，其中 `stop() -> Never`。机械改成 `return stop()` 后编译器报类型不匹配。把含显式 return 的 if 语句整体改成 return if 也会报不能转移控制流。条件编译还可能让多条语法节点在当前编译配置下只剩一条表达式。

在有返回值的函数中，将原始完整代码块作为外层 if 的成功分支，把返回 Never 的失败策略放入 else，让整个 if 构成唯一的函数体语句。这样可保留编译器的控制流分析。实测泛型 async throws、显式 return 的分支、if/switch 表达式、用户定义的 Never 函数以及两个独立 #if 区块通过实际消费者编译。Void 提前返回仍可使用前置 guard。
