---
title: "iOS KMP framework 的 Kotlin runtime 重复吗：判据与包体积符号归因"
description: "iOS 多个 KMP framework 各内嵌 Kotlin runtime：无独立 bundle、类名前缀隔离；用 CI 报告和 LinkMap 归因定量。"
date: 2026-12-18T14:35:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["iOS", "Xcode", "KotlinMultiplatform", "LinkMap", "XCFramework", "踩坑", "原创"]
---

一个同时服务双端的 KMP 共享库，在 iOS 宿主里被拆成多个 framework 交付，评审时有人担心「是不是重复打包了 Kotlin.framework」。字面检索查不到这个 bundle，但问题不能就此否定——需要分清交付产物形态与运行时内嵌，再用符号级证据回答「到底多占多少」。

## 问题：字面查不到，不等于没有多份 runtime

Kotlin/Native 2.x 把 Kotlin runtime 静态链进每个 framework 的二进制，通常**不会**产生独立的 `Kotlin.framework` bundle。所以：

```bash
find Pods -iname '*kotlin*'          # 基本只命中 tooling 元数据目录
find DerivedData -iname 'Kotlin.framework'  # 空
```

这只能证明「没有独立 bundle」，不能证明「只有一份 runtime」。要判断重复与否，分三层看。

## 三层判据

### 判据一：按二进制形态与内嵌符号逐个定性

```bash
file <framework-binary>                 # ar archive = 静态；dynamically linked shared library = 动态 dylib
nm -gU <framework-binary> | grep -i kotlin   # 看 Kotlin 符号数与类名前缀
otool -L <dynamic-dylib>                # 动态库依赖链：只依赖系统库说明 runtime 完全自带
```

逐个量下来，某次实测是 5 个 KMP framework 各自带一份 runtime：一个静态共享库、一个静态 BLE 库、一个动态引擎、两个静态 Swift 兼容库。`Kotlin/` 目录里全是 klib/module/pom/metadata，是编译器输入，不是运行时 framework。

### 判据二：ObjC 类名前缀是隔离手段，不是冲突

多个 KMP framework 共存时，各自给导出的 Kotlin 基础类加前缀：主共享库无前缀（`KotlinArray`）、动态引擎用一套前缀、BLE 库用另一套。**前缀不同即已规避同进程类名冲突**，不能把「多份」直接读成「冲突」。

### 判据三：用符号名 grep kotlin 会严重高估

这是最容易踩的坑。直接 `grep -i kotlin` 聚合体积，会命中大量 `_kfun:com.xxx.feature.*` 符号——它们只是函数签名里参数写成 `kotlin.String` / `kotlin.Function1`，实质是业务代码，不是 runtime。某次实测这批「含 kotlin 字样」的符号达 34 MB，全在共享库里；而**真正的 runtime 本体只有约 0.12 MB**：

- `__ZN6kotlin...` 这类 C++ mangled（gc / alloc / mm）约 0.08 MB
- `OBJC_CLASS_$_<前缀>KotlinArray` 这类 ObjC 基础类约 0.04 MB

两者都已大量 dead-strip。要定性，抽样打印最大的几条含 kotlin 符号看名字即可，不要拿 grep 总数当 runtime 体积。

```mermaid
flowchart TD
    A[发现多个 KMP framework] --> B{有独立 Kotlin.framework bundle?}
    B -->|有| Z[直接确认重复]
    B -->|无| C[file/nm 逐个看二进制内嵌符号]
    C --> D{ObjC 类名前缀是否互异?}
    D -->|互异| E[无类名冲突]
    D -->|相同| F[有冲突风险]
    C --> G[抽样最大 kotlin 符号定性]
    G --> H{签名含 kotlin.String 的业务函数?}
    H -->|是| I[业务代码, 不算 runtime]
    H -->|否, 是 C++ mangled/基础类| J[runtime 本体]
```

## 发布包体积的权威数据源

回答「当前包多大、某组件占多少」时，数据源优先级：

1. **CI 的 app-size MR 评论**（marker `ugreenhome-app-size:v1`）是权威值，含 `.app` 总大小、二进制/资源拆分、模块明细与增量。用 GitLab API 拉 MR notes 取带该 marker 的评论。
2. **本地残留的 `package_size.json` 往往不可用**：某次本机那份是旧的 Debug-iphoneos 扫描，首行路径可见 Debug、LinkMap 仅十几 KB 且 grep 不到任何 KMP 符号，不能拿来推 Release 结论。
3. job 的 artifacts 元数据可能为空、trace 只打印产物路径不含数字——**数字只在 MR 评论里**。

模块明细只列动态库：静态 framework 被链进主程序二进制，报告里看不到独立行。要拿静态库的入包贡献只能做 A/B 两个 Release 构建，或分析 LinkMap（见下）。

## LinkMap 符号归因：把静态库贡献拆出来

LinkMap 从构建产物仓库拉取（匿名可读），位置形如 `<产物根>/mr/<build-pipeline>/<App>-LinkMap.txt`，约上百 MB，几秒即可遍历一次。两个关键坑：

- **pipeline id 取 build 用的那个，不是 MR 评论顶部写的那个**。判据是分析 job 的 trace 里 `fetching MR IPA from Nexus for pipeline <id>`；用错会 404。LinkMap 头部 `# Path: .../derived_data/<build-job>/Beta/...` 能校验来自哪次构建。
- **动态 framework 不在主二进制 LinkMap 里**——它是独立 dylib、运行时加载，其体积只能从包体积报告的独立模块行拿。

归因方法（基础四段结构见[已有文章](../ios-mr-app-size-analysis/)）：

```text
# Object files:
[ 2299] /.../XCFrameworkIntermediates/DeviceBleKit/DeviceBleKit.framework/DeviceBleKit(...)
# Symbols:
0x1019E314C  0x00000018  [2299] __ZN6kotlin10RWSpinLock5yieldEv
```

按 `[N]` 把符号 size 累加到对应 framework。某次实测（Beta / arm64 / 主二进制符号段合计 160.36 MB）：

| 组件 | 链接后贡献 | 符号数 |
|---|---:|---:|
| 主 KMP 共享库 | 99.20 MB | 493305 |
| 宿主与其他 | 55.79 MB | 584699 |
| 系统库 | 2.79 MB | 111016 |
| 静态 BLE 库 | 2.22 MB | 14750 |
| 静态 Swift 兼容库 A | 0.25 MB | 4383 |
| 静态 Swift 兼容库 B | 0.10 MB | 1986 |

主共享库的 99.20 MB 主体是 Kotlin/Compose 业务代码，不是 runtime；动态引擎 1.8 MB 不在表内，只能从包体积报告拿。

> **结论**：这批数值随版本漂移，复用判据、勿复用数值。多份 runtime 的可回收上限 ≈ 动态库 1.8 MB + 静态 runtime 本体 0.12 MB，约占 329 MB 包的 0.6%。

## 边界：区分「产物形态」与「源码语言」

排查中还有一层认知坑值得记下：某个交付为 Swift framework 的 SDK，**本身可能是 KMP 项目**，Swift framework 只是它针对 iOS 的产物，能产出 klib、接入 shared。不能因为「交付物是 Swift framework」就断言「库是 Swift 写的、编不进 Kotlin framework」——前者是产物，后者是源码能力，是两件事。

同理，评估「逻辑下沉 KMP 双端一码」这类架构方案时，架构合理性（单一事实源、双端一致性）与成本收益是两个维度，别用「收益 0.6%、不划算」替代架构判断，也别把「工作量大」说成「技术上做不到」。

## 小结

- 「有没有重复 Kotlin.framework」按三层判据答：无独立 bundle + 多份内嵌 runtime + 类名前缀隔离，`Kotlin/` 目录是 tooling 不是运行时。
- runtime 本体很小（约 0.12 MB），`grep kotlin` 会把业务代码当 runtime 严重高估，须抽样定性。
- 包体积权威值取 CI MR 评论；静态库贡献靠 LinkMap 按 object 路径归因，动态库不在主二进制 LinkMap。
- 架构判断与成本收益分开讲，产物形态不等于源码语言。
