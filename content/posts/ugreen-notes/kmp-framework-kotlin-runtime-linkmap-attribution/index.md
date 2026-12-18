---
title: "iOS KMP framework 的 Kotlin runtime 重复吗：判据、符号归因与版本风险"
description: "5 个 KMP framework 各带一份 Kotlin runtime。用本地最小工程与 LinkMap 交叉验证：重复是真的，体积账只是参考，真正要治理的是依赖重复导致的状态不连通与版本矩阵。"
date: 2026-12-18T14:35:00+08:00
draft: false
categories: ["绿联工作笔记"]
tags: ["iOS", "Xcode", "KotlinMultiplatform", "LinkMap", "XCFramework", "踩坑", "原创"]
---

一个同时服务双端的 KMP 共享库，在 iOS 宿主里被拆成 5 个 framework 交付。评审时有人提出：是不是每个 framework 都内嵌了一份 Kotlin runtime，同一段运行时被重复打了五遍？

这个问题很容易被答成两个相反的极端：`find` 不到 `Kotlin.framework`，就断定没有重复；看到 5 个 framework 各带一份，就断定体积要乘以 5。两者错在同一处——把「产物里有几份」「符号会不会冲突」「状态是否共享」「体积多占多少」当成了同一个问题。

而且代价不只在体积。**只要依赖被复制，通过它传递的状态就会断成两半，这在版本完全一致时也会发生**。下面把判据逐层走一遍：用可复现的最小工程确认二进制里到底有几份 runtime，用官方文档核对哪些结论有保证、哪些只是推断，再分别划定体积与崩溃风险的边界。

## 0. 结论先放前面

| 疑问 | 答案 | 证据强度 |
|---|---|---|
| 有没有独立的 `Kotlin.framework`？ | 没有。runtime 被编进每个 framework 的二进制 | 本地实验 + 官方文档 |
| 是不是每个 framework 各带一份？ | 是。两个静态 framework 链进同一 App 后，`kotlin::` 符号数从 192 涨到 372 | 本地实验 |
| 多份会不会在链接时被合并成一份？ | 不会。runtime 符号多为局部符号，链接器不去重 | 本地实验 |
| ObjC 前缀互异能证明安全共存吗？ | 只能证明 ObjC 类名不撞，证明不了类型身份与 runtime 状态共享 | 官方文档 + 本地实验 |
| 重复多占多少体积？ | 最小工程里 +0.85 MB（接近翻倍）；线上项目按符号可识别口径约 1.92 MB / 0.6%，只是粗略参考 | 本地实验 + 口径推算 |
| 「所有 framework 同一 Kotlin 版本」够不够？ | 不够。官方明确多 framework 会复制依赖、状态不连通；版本一致只是必要条件 | 官方文档 + 本地实验 |

后面每一节都在补这张表的证据。想先弄清概念，可以直接跳到文末的「名词补充」。

## 1. 「重复」是四个问题，不是一个

混在一起的根源是「重复」这个词太笼统。拆开看，至少有四层，而且四层的答案可以完全不同：

```mermaid
flowchart TD
    Q["runtime 重复了吗"] --> L1["产物层：二进制里有几份代码"]
    Q --> L2["符号层：同名符号会不会互相顶掉"]
    Q --> L3["状态层：两套 runtime 的内存与单例是否共享"]
    Q --> L4["体积层：最终多占多少字节"]
    L1 --> M1["file / ar / lipo / otool"]
    L2 --> M2["nm 看符号类型与可见性"]
    L3 --> M3["构造跨 framework 单例实验"]
    L4 --> M4["包体积报告 + LinkMap"]
    M1 --> R1["每个 framework 各一份，静态侧不合并"]
    M2 --> R2["局部符号，链接器不去重"]
    M3 --> R3["各自一份，状态不连通"]
    M4 --> R4["可归因的只是其中一部分"]
```

最常见的误判，是**把符号层的「没冲突」直接当成状态层的「共享」**。ObjC 类名不撞，只能说明进程里能同时注册两个类；它不能说明这两个类背后是同一份 runtime，更不能说明 `object` 单例只有一份。

## 2. 背景：Kotlin 代码怎么变成 iOS 产物

### 2.1 编译链路

KMP（Kotlin Multiplatform）是一份 Kotlin 代码编到多个平台的方案：Android 方向走 JVM，iOS 方向走 Kotlin/Native。Kotlin/Native 用 LLVM 把 Kotlin 直接编成 arm64 机器码，产物是 `.framework`（头文件 + 二进制 + modulemap），给 Xcode 侧 import。

下图是简化后的链路，具体阶段与顺序以官方文档和编译器实现为准：

```mermaid
flowchart LR
    S["Kotlin 源码"] --> KL["KLIB<br/>序列化的 IR + 元数据"]
    KL --> DR["依赖解析<br/>合并各库 IR"]
    DR --> IR["IR 处理<br/>内联、优化"]
    IR --> LLVM["LLVM IR"]
    LLVM --> OPT["LLVM 优化<br/>含 LTO"]
    OPT --> MC["机器码"]
    MC --> OBJ["目标文件 .o"]
    OBJ --> BIN["静态归档 .a 或 Mach-O dylib<br/>打包成 framework"]
```

这张图解释了一件反直觉的事：**framework 的边界在源码阶段并不存在**，它是最后一步「打包」才出现的。所以同一份 runtime 被多个 framework 各自带上，是编译模型的自然结果，不是谁配置错了。

### 2.2 概念先分清

排查时最容易混的就是这几个词，它们不是同义词：

| 概念 | 主要职责 | 是否随 framework 分发 |
|---|---|---|
| Kotlin/Native Runtime | 内存管理、GC、异常、线程与原子操作等底层支撑 | 是 |
| Kotlin Standard Library | `String`、集合、`Result` 等基础 API 实现 | 是 |
| kotlinx 库（coroutines、serialization 等） | 协程调度、序列化等扩展能力，属于普通依赖 | 是 |
| 业务代码 | 项目自己的实现 | 是 |
| KLIB | 编译期中间产物，含序列化 IR 与元数据，供下游编译时读取 | 否，不参与运行时 |

把 klib 说成「编译期元数据包」只说对了一半：它同时承载序列化后的 IR，是下游重新编译的输入，而不是运行时字节。把 klib 当运行时产物统计体积，会得到完全错误的数字。

### 2.3 为什么 `find` 一定找不到

Kotlin 代码跑起来离不开 Kotlin/Native runtime。它不由 iOS 系统提供，必须跟着产物一起发出去。Kotlin/Native 的做法是把 runtime 的目标文件直接编进 framework 的二进制，而不是单独发一个 `Kotlin.framework`。

于是最直觉的检索必然落空：

```bash
find Pods -iname '*kotlin*'
find DerivedData -iname 'Kotlin.framework'
```

```text
# 第一条只命中 tooling 元数据目录，第二条为空
```

这两条命令只证明了一件事：**没有独立的 `Kotlin.framework` bundle**。它既推不出「只有一份 runtime」，也推不出「有多份 runtime」。

### 2.4 五个 framework 的形态

某次实测，5 个 KMP framework 分两种形态：

- 主 KMP 共享库：静态库；
- 蓝牙库：静态库；
- 引擎：动态库；
- 两个 Swift 兼容库：静态库。

形态决定了分析模型：静态库要回答「哪些目标文件被拉进了主二进制」，动态库要回答「它自己这个 Mach-O image 里有什么」。两套模型不能混用，混着算会让两侧的结论都失真。

另外，`Kotlin/` 目录里全是 klib / module / pom / metadata，那是编译期输入，统计运行时体积时不要算进来。

## 3. 判据一：静态库的「按需拉取」不等于 runtime 只留一份

一个很自然的推论是：静态库的目标文件在最终链接时按需拉取，同名符号未定义过才被拉进来，所以多份通常不会全部落进主二进制。

这个推论前半句对，后半句错。错在哪，用一个最小工程就能看清。

### 3.1 静态 framework 的归档里只有一个目标文件

用同一个 `common.kt`（一个 `object SharedCounter` 加一个 `class Greeter`）编出两个静态 framework，然后拆开看归档：

```bash
# 静态 framework 的二进制其实是 ar 归档
file Kna.framework/Kna
# Kna.framework/Kna: current ar archive random library

ar -t Kna.framework/Kna
# __.SYMDEF SORTED
# Kna.framework.o
```

归档里只有两个成员：符号表 `__.SYMDEF SORTED`，和**一个** `Kna.framework.o`。

这不是 framework 的特例。直接出静态库（`-p static`）也一样：

```bash
kotlinc-native common.kt -p static -o libknstatic
ar -t libknstatic.a
# __.SYMDEF SORTED
# libknstatic.a.o
```

结论很直接：**Kotlin/Native 的静态产物是一个合并过的大目标文件，拉取粒度是「整个产物」，不是「用到的函数」**。只要链接时需要它里面任何一个符号，整个 `.o` 就进二进制，包括它自带的 runtime。

在只用 CLI 产出的产物上验证过；Gradle 产出的静态 framework 是否也总是单成员，可以用同一条 `ar -t` 复核，这里按待复核处理。

### 3.2 实测：runtime 符号在同一个二进制里成对出现

把两个静态 framework 链进同一个 ObjC 可执行文件，再数符号：

```bash
# 只链一个 framework
nm main_one | grep -c '__ZN6kotlin'
# 192

# 链两个 framework（Kna + Knb，都是 Kotlin 2.2.20 编的）
nm main_same | grep -c '__ZN6kotlin'
# 372
```

`372 ≈ 192 × 2`。再看一个具体符号：

```bash
nm main_same | grep 'RWSpinLock5yieldEv'
# 0000000100005a4c t __ZN6kotlin10RWSpinLock5yieldEv
# 000000010000c1d0 t __ZN6kotlin10RWSpinLock5yieldEv
```

同一个函数，两个地址，两份实现。`same` 这个二进制里，完全同名的符号有 3887 种。

### 3.3 为什么链接器不去重

看符号类型那一列：小写 `t`，表示**局部符号**（local），不是 `T`（外部符号，external）。

链接器只对**外部符号**做「一个定义满足所有引用」的解析。局部符号在目标文件内部可见，同名也互不干扰，链接器没有理由、也没有依据把它们合并。本地产出的 Kotlin/Native 二进制里，runtime 与大部分生成代码恰好都是局部符号，于是：

- 静态链接确实在「按需拉取」；
- 但拉进来的是整包，且包内的 runtime 是局部符号；
- 所以**两个 framework 各自的 runtime 会原样共存，谁都不覆盖谁**。

「符号先到先得，只落地一套 runtime」这个说法，在 Kotlin/Native 产物上不成立。下面的示意图对比两种模型：

```mermaid
flowchart TB
    subgraph REAL["Kotlin/Native 实际情况"]
        A1["Framework A 的 .o<br/>业务代码 + runtime（局部符号）"] --> M1["主二进制"]
        B1["Framework B 的 .o<br/>业务代码 + runtime（局部符号）"] --> M1
        M1 --> R1["两套 runtime 并存<br/>符号数近乎翻倍"]
    end
    subgraph CLASSIC["C/C++ 传统静态库模型"]
        A2["a.o：foo 定义为外部符号"] --> M2["主二进制"]
        B2["b.o：foo 未定义则拉入，已定义则跳过"] --> M2
        M2 --> R2["同名外部符号只保留一份"]
    end
```

传统模型成立的前提是「定义为外部符号、且按符号粒度拉取」。这两个前提在 Kotlin/Native 静态产物上都不成立。

### 3.4 这一层事实带来的后果

- 静态侧**确实在重复**，不是「理论上重复、实际被裁掉」；
- 主二进制里的 runtime 体积不是「残量」，而是随 framework 数量近似线性增长；
- 想靠链接器自动去重是行不通的，要么减少 framework 数量，要么在源码层统一依赖（见第 10 节）。

## 4. 判据二：ObjC 前缀只解决命名，不解决身份

### 4.1 前缀从哪来

Kotlin/Native 导出到 ObjC 的类名，默认带 framework 名前缀。官方文档写得很明确：类与接口导入 ObjC 时会加前缀，前缀由 framework 名派生[^objc-prefix]。

本地实测与文档一致：

```bash
nm -gU Kna.framework/Kna | grep -E 'OBJC_CLASS_.*_(Base|Greeter|SharedCounter)'
# 000000000006c9e0 S _OBJC_CLASS_$_KnaBase
# 000000000006c6e8 S _OBJC_CLASS_$_KnaGreeter
# 000000000006c738 S _OBJC_CLASS_$_KnaSharedCounter

nm -gU Ctr.framework/Ctr | grep -E 'OBJC_CLASS_.*_(Base|Greeter|SharedCounter)'
# 000000000006e190 S _OBJC_CLASS_$_CtrBase
# 000000000006de98 S _OBJC_CLASS_$_CtrGreeter
# 000000000006dee8 S _OBJC_CLASS_$_CtrSharedCounter
```

每个 framework 一套前缀，互不冲突。

顺带澄清一个容易看错的细节：在二进制里检索到 `KotlinArray` 字样，并不等于导出类名不带前缀。按官方规则，默认导出名是 `<framework 名>KotlinArray` 这种形式，裸 `KotlinArray` 更可能是字符串检索命中了子串。原始产物不在手边，这一条按**待复核**处理，不影响后续结论。

### 4.2 前缀能证明什么，不能证明什么

```mermaid
flowchart LR
    P["ObjC 前缀互异"] --> C1["能：ObjC 类名不撞<br/>进程里可注册两个类"]
    P --> C2["不证明：类型身份一致"]
    P --> C3["不证明：runtime 状态共享"]
    P --> C4["不证明：GC 与堆同源"]
    P --> C5["不证明：重复依赖被去重"]
```

精确的表述只有一句：**前缀互异证明已检查的导出类之间不存在直接同名冲突**。它管的是命名空间，不是运行时。

前缀也挡不住两类问题：

- 不同 framework 用了**相同前缀**（比如都叫 `Shared`），导出类直接撞名，运行时会打印 `Class _Foo is implemented in both ...`，官方文档把后果描述为「虚假的类型转换失败与神秘崩溃」[^dup-class]；
- 前缀不同但**类型不同源**：Swift 侧看到两个 `KnaGreeter` 与 `KnbGreeter`，Kotlin 侧它们是两个不相干的类。跨 framework 传对象时，`is` 判断、泛型擦除后的强转、序列化都会出问题。

### 4.3 实测：同一个 `object`，两个实例

在 `common.kt` 里定义单例：

```kotlin
object SharedCounter {
    private var count = 0
    fun increment(): Int = ++count
    val value: Int get() = count
}
```

两个 framework 各自暴露一个自增接口，Swift 侧依次调用：

```text
A=hello a  B=hello b
A.counter=1  B.counter=1
sameObject=0
```

两个 framework 的 `SharedCounter` 是两个独立对象，各自从 0 开始计数。**这是版本完全一致的情况**——同一份源码、同一个 Kotlin 2.2.20 编出来的两个 framework。

这就把问题从「版本风险」扩大到了「重复本身的风险」：只要依赖被复制，通过它传递的状态就不连通。官方文档对此有直接描述：两个以上模块以独立 framework 暴露给 iOS 时，Kotlin/Native 会复制依赖，后果一是包体积膨胀，二是「同一依赖的代码结构互不兼容」，通过同一依赖传递的状态「不会被连接起来」，可能导致意外行为与 bug[^umbrella]。

## 5. 判据三：`grep kotlin` 会把体积高估两个数量级

### 5.1 业务符号为什么带 kotlin

Kotlin/Native 给每个 Kotlin 函数生成的符号名形如 `_kfun:com.xxx.feature.Foo#bar(kotlin.String;kotlin.Int)`。类型出现在**参数签名**里：业务代码只要用了字符串或函数类型，符号名里就带 `kotlin.String`、`kotlin.Function1`。它实质上是业务代码，跟 runtime 无关，但 `grep -i kotlin` 会把它全部算进去。

某次实测，这批「含 kotlin 字样」的符号合计 34 MB，且全部落在共享库里。

```mermaid
flowchart TD
    G["grep -i kotlin 命中的符号"] --> BIZ["业务函数：名字里带 kotlin.String<br/>参数签名捎带，不是 runtime"]
    G --> RT["runtime 相关：kotlin:: 命名空间、konan:: 命名空间、Kotlin_ 前缀、ObjC 基础类"]
```

### 5.2 0.12 MB 到底是什么

0.12 MB 这个数字，通常是用两条规则筛出来的：

- `__ZN6kotlin...` 这类 C++ mangled 符号，对应 GC、内存分配、内存管理；
- `OBJC_CLASS_$_<前缀>KotlinArray` 这类 ObjC 基础类。

这个口径**只覆盖了 runtime 的一部分**。反证很容易拿：打开任何一份带 `-dead_strip` 的 LinkMap，被裁掉的符号里有大量不属于 `kotlin::` 的 runtime 代码：

```text
# Dead Stripped Symbols:
<<dead>>  0x00000038  [  2] _Kotlin_getExceptionObject
<<dead>>  0x00000034  [  2] __ZN6kotlin13HasFinalizersEP9ObjHeader
<<dead>>  0x00000028  [  2] __ZN5konan36isOnThreadExitNotSetOrAlreadyStartedEv
```

`Kotlin_` 前缀与 `konan::` 命名空间都在 runtime 里，但都不在上述筛选规则内。除此之外，口径还没覆盖：

- 局部符号与隐藏符号（`nm` 默认能看，但 `nm -gU` 看不到）；
- GC、分配器、对象管理的代码与数据段；
- 类型元数据（TypeInfo、vtable、反射信息）；
- runtime 全局状态（初始化标志、线程状态、异常对象）；
- 被内联进业务函数的 runtime 实现（已经无法按符号切分）；
- 链接器生成的辅助数据（stubs、GOT、Objective-C 元数据表）。

所以 0.12 MB 的正确定义是：

> 在「`kotlin::` C++ 符号 + ObjC 基础类」两条筛选规则下，可直接识别并归因的 Kotlin/Native runtime 相关符号大小之和。

它是一个**下界样本**，不是 runtime 总体积，更不是可回收体积。

### 5.3 命令边界：`nm -S` 在 Mach-O 上拿不到大小

用 `nm -S --defined-only <binary> | sort -k2 -r | head -30` 按符号体积排序，看起来是最直接的办法，但在 macOS 上不成立：

```text
$ nm -S --defined-only main_one | head -2
warning: sizes with --print-size for Mach-O files are always zero.
```

Mach-O 的符号表本身不记录符号大小（size 属于 section 与 DWARF 的信息），`nm` 只能输出 0。符号体积要么从 LinkMap 的 size 列拿，要么用 `size` / `otool -l` 看段大小，要么解析 `__TEXT,__text` 的边界自行推算。另外 `llvm-nm` 默认不在 macOS 的 PATH 里，脚本里直接调用会失败。

`nm -gU` 也有边界：`-g` 只保留外部符号，`-U` 只保留已定义符号，两者叠加会漏掉第 3 节里那些关键的局部符号——恰恰是判断「是否重复」最需要的证据。要数局部符号，用 `nm <binary>` 后再过滤，而不是 `nm -gU`。

## 6. 定量之前，先确认数据源的权威性

回答「当前包多大、某组件占多少」时，数据源优先级如下：

1. **CI 的 app-size MR 评论**（带 marker `ugreenhome-app-size:v1`）是权威值，含 `.app` 总大小、二进制 / 资源拆分、模块明细与增量。用 GitLab API 拉 MR notes，取带该 marker 的那条。
2. **本地残留的 `package_size.json` 往往不可用**：某次本机那份是旧的 Debug-iphoneos 扫描，首行路径里能看到 Debug，LinkMap 只有十几 KB 且 grep 不到任何 KMP 符号，不能拿来推 Release 结论。
3. job 的 artifacts 元数据可能为空、trace 只打印产物路径不含数字——**数字只在 MR 评论里**。

还有一个口径限制：模块明细只列动态库。静态 framework 没有独立文件，字节已经链进主程序二进制，报告里看不到它的独立行。要拿静态库的入包贡献，只有两条路：做 A/B 两次 Release 构建，或者分析 LinkMap。

### 6.1 五种「大小」不是一回事

| 口径 | 含义 | 常见误用 |
|---|---|---|
| 符号 size 之和 | LinkMap 里 `# Symbols` 的 size 累加，只覆盖被链接器计入符号的代码与数据 | 当成 Mach-O 文件大小 |
| Mach-O 文件大小 | 单架构二进制的磁盘字节，含 header、对齐填充、`__LINKEDIT` | 当成 `.app` 增量 |
| `.app` 目录大小 | 解压后所有文件之和 | 当成用户下载体积 |
| IPA 压缩后大小 | 传输体积，受压缩率影响 | 当成安装占用 |
| App Store 下载大小 | 按设备切片、再压缩后的结果 | 与本地构建数字直接对比 |

本地实测可以直观看到差异：一个 9078 条符号的二进制，`# Symbols` 的 size 累加是 886,556 字节（0.85 MB），而文件本身是 1,740,888 字节（1.66 MB）。差值来自各段对齐、`__LINKEDIT`、未计入符号的填充与元数据。**符号之和永远小于文件大小，文件大小又小于 `.app` 与安装体积**。

## 7. LinkMap 归因：能做与不能做

### 7.1 结构

LinkMap 是链接器生成的文本文件，实际有五段；带 `-dead_strip` 时最后一段是被裁符号清单：

```text
# Path: main_same_ds
# Arch: arm64
# Object files:
# Sections:
# Symbols:
# Dead Stripped Symbols:
```

五段各自的用途：

- `# Path` / `# Arch`：这份 LinkMap 来自哪次构建、哪个架构，用来校验身份；
- `# Object files`：参与链接的所有目标文件，每个带一个编号 `[N]`，路径里能看到它属于哪个 framework；
- `# Sections`：最终各段的地址与大小，用来交叉校验符号统计是否漏算；
- `# Symbols`：每个符号的地址、size 和来源编号 `[N]`；
- `# Dead Stripped Symbols`：被裁掉的符号，格式为 `<<dead>> size [N] name`，**不能与保留符号混在一起统计**。

### 7.2 归因流程

按 `[N]` 把 size 累加到对应 framework，就得到每个静态库的链接后贡献。符号行里的编号是唯一的连接键：

```text
# Object files:
[ 2299] /.../XCFrameworkIntermediates/DeviceBleKit/DeviceBleKit.framework/DeviceBleKit(...)
# Symbols:
0x1019E314C  0x00000018  [2299] __ZN6kotlin10RWSpinLock5yieldEv
```

上面这行的意思是：这个 runtime 符号在二进制里占 24 字节（`0x18`），来自 2299 号目标文件，也就是蓝牙库。基础四段结构见[已有文章](../ios-mr-app-size-analysis/)。

```mermaid
flowchart LR
    subgraph LM["LinkMap 五段"]
        P["# Path / # Arch<br/>校验来自哪次构建"]
        O["# Object files<br/>[2299] …/DeviceBleKit.framework/…"]
        S["# Symbols<br/>size + 来源编号 [2299]"]
        D["# Dead Stripped<br/>被裁符号，单独统计"]
        SEC["# Sections<br/>交叉校验总大小"]
    end
    S --> J{"按编号查归属"}
    O --> J
    J --> AGG["把 size 累加到所属 framework"]
    AGG --> RES["主共享库 99.20 MB<br/>宿主 55.79 MB<br/>蓝牙库 2.22 MB"]
    SEC -. 校验 .-> RES
    D -. 排除 .-> RES
```

要注意 `# Object files` 的路径才是归属依据：同一个 framework 的多个目标文件会占多个编号，累加时要按路径前缀合并，不能按编号数平均。

LinkMap 从构建产物仓库拉取（匿名可读），位置形如 `<产物根>/mr/<build-pipeline>/<App>-LinkMap.txt`，约上百 MB，遍历一次几秒钟。两个坑：

- **pipeline id 要取 build 用的那个，不是 MR 评论顶部写的那个**。判据是分析 job 的 trace 里 `fetching MR IPA from Nexus for pipeline <id>` 这一行；用错会 404。LinkMap 头部 `# Path: .../derived_data/<build-job>/Beta/...` 也能反查来自哪次构建。
- **动态 framework 不在主二进制 LinkMap 里**。它是独立 dylib、运行时加载，体积只能从包体积报告的独立模块行拿。它自己链接时也会生成一份独立 LinkMap，那份才属于它的归因范围。

### 7.3 六条统计边界

1. **`# Dead Stripped Symbols` 必须单列**，混进 `# Symbols` 会把已删除的字节算成实际占用；
2. **对齐与填充无法归因到模块**：段内 padding、`__LINKEDIT`、符号表、重定位信息不对应任何业务符号；
3. **`__LINKEDIT` 不能按业务符号切分**，它装的是符号表、字符串表、重定位等链接元数据；
4. **zero-fill 段（`__bss`）在磁盘上不占字节**，但在内存里占；体积与内存要分开算；
5. **LTO 与内联会改变归属**：源码里的函数可能被内联进调用方，最终记在后者的目标文件编号下；
6. **符号 size 之和 ≠ Mach-O 文件大小 ≠ IPA 下载大小**，三者见 6.1 节。

### 7.4 一次实测

某次实测（Beta / arm64，主二进制符号段合计 160.36 MB）：

| 组件 | 链接后贡献 | 符号数 |
|---|---:|---:|
| 主 KMP 共享库 | 99.20 MB | 493305 |
| 宿主与其他 | 55.79 MB | 584699 |
| 系统库 | 2.79 MB | 111016 |
| 静态蓝牙库 | 2.22 MB | 14750 |
| 静态 Swift 兼容库 A | 0.25 MB | 4383 |
| 静态 Swift 兼容库 B | 0.10 MB | 1986 |

这里的 99.20 MB 是**该 framework 全部目标文件贡献的符号 size 之和**，主体是 Kotlin/Compose 业务代码，但也包含它自带的那份 runtime、stdlib 与公共依赖。把它读成「业务代码体积」或「runtime 体积」都不对。

还要强调一句：这张表说明的是静态库的入包贡献，不是「重复体积」。真正重复的那部分，被混在每一行的 runtime 与公共依赖里，LinkMap 无法直接拆开。

## 8. 这份「重复」值多少钱

### 8.1 这组数字是怎么来的

项目里早先按这个口径估算过：动态引擎整块 1.80 MB，加上静态侧可识别 runtime 符号 0.12 MB，合计约 1.92 MB；整包 329 MB，占比约 0.58%。

算术没错，但它不是「可回收上限」，原因有四：

- 1.80 MB 是**整个动态引擎**，不是其中 runtime 的部分，把它全算成收益等于假设整块都能删；
- 0.12 MB 只是**下界样本**（见 5.2），漏掉的 GC、元数据、全局状态没有计入；
- 合并 framework 会改变代码裁剪、导出范围与优化结果，收益不是简单相加；
- 未做 A/B 构建，缺实测基线。

所以 1.92 MB / 0.6% 的定位应改为：**按现有口径估算的粗略参考值**，用于判断量级，不能用于承诺收益。

### 8.2 最小工程的对照数据

在最小工程里，把第二个静态 framework 加进同一个可执行文件，成本是这样的：

| 产物 | 组成 | 大小 |
|---|---|---:|
| `main_one` | 1 个静态 framework | 888,728 B |
| `main_same` | 2 个静态 framework（同版本） | 1,740,888 B |
| `main_mixed` | 2 个静态 framework（2.2.20 + 2.4.0） | 1,679,352 B |

第二个 framework 带来 **+852 KB**，接近翻倍。这个数字不能外推到线上项目（业务规模完全不同），但它说明一件事：**重复成本与 framework 里装了多少 runtime、stdlib、公共依赖成正比，不是固定的 0.12 MB**。

### 8.3 所以治理的意义不在体积

省 1–2 MB 对 329 MB 的包没有吸引力，这个判断依然成立。但把治理动机写成「省体积」会得出「不值得做」的结论，而真正的问题在第 4 节已经出现：**状态不连通**。体积只是最容易被测量的那一面。

## 9. 版本不一致到底会怎样

先把结论说清楚：**统一 Kotlin 版本是必要的短期措施，但它不是多 framework 安全共存的充分条件。**

### 9.1 五层兼容性，别混着说

| 层次 | 含义 | 是否有官方保证 |
|---|---|---|
| 源码兼容 | 同一份 Kotlin 源码能否被新编译器编译 | 大体保证，有弃用周期 |
| KLIB 兼容 | 新编译器能否读取旧版本产出的 klib | 1.9.20 起后向兼容，向前不保证[^klib] |
| Kotlin/Native ABI | 已编译代码之间的调用约定、对象布局、GC 协议 | 无跨版本共存保证 |
| ObjC / Swift 导出接口 | 导出的类名、方法签名、类型映射 | 无跨版本共存保证 |
| Runtime 状态 | 堆、GC、单例、调度器是否共享 | 独立 framework 之间不共享（官方与实测） |

最容易犯的错，是把第二层的保证延伸到第三层：klib 能读，不代表两个已编译的 framework 能安全地跑在一个进程里。klib 是编译期输入，framework 是已经生成的机器码，两者不是同一件事。

另外，cinterop 产出的 klib 仍是 Beta，没有跨版本兼容承诺；这条常被忽略，因为它在依赖树里不显眼。

### 9.2 官方立场：不要在一个 App 里链多个 KMP framework

JetBrains 的文档写得很直接：一个 iOS App 应当只链接一个由 Kotlin/Native 产出的 framework，以避免复制 Kotlin runtime 及其依赖[^umbrella-placement]。同一套文档还列出了「多个 Kotlin framework 落进同一个 App」的具体成因——某个 KMP SDK 以 XCFramework 分发时，已经链接了自己 framework 的 App 就会同时拥有两套 runtime。

`Module configurations` 页面把后果写得更细：复制依赖会导致包体积膨胀，且「一个依赖的代码结构与复制出来的那份不兼容」，通过同一依赖传递的状态「不会被连接起来」[^umbrella]。

注意这句话没有限定版本。**同版本也会发生**，第 4.3 节的实验就是同版本。

### 9.3 实测：跨版本并不「必然崩」

构造两个只有 `SharedCounter` 与 `Greeter` 的 framework，一个用 2.2.20，一个用 2.4.0，链进同一个 ObjC 可执行文件：

```bash
# 链接：无 duplicate symbol，无告警
# 运行：
A=hello a  C=hello c
sameObject=0
```

能链接、能运行、单例依然各自一份。这说明「不同版本必然链不上或必崩」是过度断言。

但也不能反过来说「跨版本没问题」：

- 这个工程只有两个类、没有协程、没有 Compose、没有跨 framework 传对象，覆盖不到真正的风险面；
- 官方没有任何跨版本共存的兼容承诺；
- 一旦 runtime 内部结构变化（GC 协议、对象头、异常对象布局），局部符号不会报错，只会在运行时出问题。

正确的表述是：**跨版本共存没有任何保证，最小工程里可能侥幸跑通，真实项目里不可依赖。**

### 9.4 故障机制：分级，而不是一律断言

这些机制常被笼统地当成确定结论，但证据强度并不一样。按现有证据分级：

| 机制 | 机理是否成立 | 证据 | 状态 |
|---|---|---|---|
| ObjC 类同名冲突 | 成立 | 官方文档原话：`Class _Foo is implemented in both ...`，可能导致虚假转换失败与神秘崩溃[^dup-class] | 官方确认 |
| 依赖状态不连通（单例、缓存） | 成立 | 官方文档 + 本地实验（`sameObject=0`） | 官方 + 实测 |
| 类型身份不一致（跨 framework 传对象） | 成立 | 官方文档「代码结构不兼容」 | 官方确认 |
| GC 跨 runtime 操作导致堆损坏 | 机理上可能 | 未构造出复现；两套 runtime 各有独立堆，正常路径下对象不会跨堆 | 合理推断，待验证 |
| 两套协程调度器导致任务丢失 | 机理上可能 | coroutines 是普通依赖，不是 runtime 本体；未见复现 | 合理推断，待验证 |
| 两套 Compose Snapshot 导致 UI 不刷新 | 机理上可能 | Compose 同样是依赖而非 runtime；Snapshot 是进程级全局状态，两份实现互不可见 | 合理推断，待验证 |
| 调换链接顺序症状变化 | 在 Kotlin/Native 产物上不成立 | runtime 符号是局部符号，不存在「先到先得」；本地未复现 | 已否定 |
| `duplicate symbol` 链接失败 | 仅在存在同名外部符号时可能 | 同版本与跨版本的最小工程均未出现 | 条件成立，未复现 |

这张表最重要的两行是最后两行。「链接顺序」与「duplicate symbol」是最容易被当成诊断依据和必然后果的两条，但在 Kotlin/Native 的产物形态下都缺乏依据。

### 9.5 排查四步

1. **拉版本矩阵**：每个 framework 由哪个 Kotlin 版本构建。优先读 klib manifest 的 `compiler_version` 或随产物分发的构建元数据（见 10.1），不要靠猜；
2. **搜链接日志**：`is implemented in both`、`duplicate symbol`、`Undefined symbols`；
3. **数局部符号**：`nm <binary> | grep -c '__ZN6kotlin'`，再按地址看是否有成对实现。注意**不能用符号集合差异反推编译器版本**——同一版本在不同业务代码、不同编译参数、不同优化配置下也会产出不同符号集合；
4. **看崩溃栈的镜像分布**：同名 `kotlin::` 帧落在两个不同镜像或两段地址区间，可以确认两套 runtime 并存。

第 3 条很容易做错：符号集合差异只能证明「产物不同」，不能证明「编译器版本不同」。

## 10. 治理：从「统一版本」到「统一依赖边界」

### 10.1 短期：版本矩阵 + 构建元数据

统一 Kotlin 版本仍然要做，因为它是成本最低的一道闸。但它只能消除「工具链差异」这一类风险，消除不了重复依赖。

要让版本矩阵可校验，建议在产出 XCFramework 时同时生成一份构建元数据（例如 `build-info.json`），随产物一起分发。字段分两类：

| 字段 | 来源 | 性质 |
|---|---|---|
| `schemaVersion` | 自定义 | 设计建议 |
| `frameworkName` | Gradle 配置 `baseName` | 可直接获取 |
| `kotlinVersion` | Kotlin Gradle 插件版本 | 可直接获取 |
| `nativeVersion` | Kotlin/Native 编译器版本 | 可直接获取 |
| `xcodeVersion` | `xcodebuild -version` | 可直接获取 |
| `targets` | 构建目标列表（`iosArm64` 等） | 可直接获取 |
| `buildType` | Debug / Release | 可直接获取 |
| `linkage` | `isStatic` 的取值 | 可直接获取 |
| `memoryManager` | 运行时内存管理选项 | 可直接获取 |
| `dependencies` | 关键依赖及版本（coroutines、Compose 等） | 可从依赖解析结果导出 |
| `gitCommit` | CI 环境变量 | 可直接获取 |
| `artifactChecksum` | 产物哈希 | 可直接获取 |

CI 侧只需要一个检查任务：收集所有 KMP 产物的 `build-info.json`，比对 `kotlinVersion` / `nativeVersion` / `linkage` / `memoryManager`，出现分歧就告警。这一步不要求改业务流水线结构，先在现有的 GitLab CI 里加一个校验 job 即可。

### 10.2 长期：Umbrella Framework

官方给出的方案是 umbrella framework：把多个 Kotlin 模块聚合成一个 framework，让整个 App 只有一份 runtime 与一份公共依赖。

```mermaid
flowchart TB
    subgraph NOW["现状：多 framework"]
        S1["共享库 framework<br/>runtime + stdlib + coroutines"]
        S2["蓝牙库 framework<br/>runtime + stdlib + coroutines"]
        S3["引擎 framework（动态）<br/>runtime + stdlib + coroutines"]
        S1 --> APP1["App"]
        S2 --> APP1
        S3 --> APP1
        APP1 --> N1["3 份 runtime<br/>3 份 coroutines<br/>状态互不连通"]
    end
    subgraph TARGET["目标：umbrella framework"]
        U["umbrella module<br/>只声明依赖与版本"]
        L1["共享库 klib"] --> U
        L2["蓝牙库 klib"] --> U
        L3["引擎 klib"] --> U
        U --> F["单一 framework<br/>runtime × 1<br/>公共依赖 × 1"]
        F --> APP2["App"]
    end
```

几个关键点，全部来自官方文档：

- **源码模块边界不等于二进制边界**。模块可以拆得很细，但编到 iOS 只应产出一个 framework；
- umbrella module 可以放在 iOS App 仓库，用 version catalog 固定各库版本，构建时从 klib 现场链接。这是官方推荐的多团队方案，好处是各库独立发版、App 侧一次只适配一个库的变更[^umbrella-placement]；
- **导出依赖会关闭该依赖的死代码消除**。因此只 `export()` 真正需要暴露给 Swift 的库，其余用普通依赖引入；被导出的库必须是 `api()` 依赖；
- **命名冲突要靠约定**。ObjC 没有包的概念，两个库里有同名类时编译器会重命名，而重命名算法可能随版本变化；官方建议各库约定前缀，或用 `@ObjCName` 固定名字；
- **不要在一个 App 里放多个 umbrella framework**；
- **klib 消费方要与之兼容的 Kotlin 版本**，这又回到版本矩阵。

### 10.3 成本与限制

umbrella 不是免费的：

- iOS 构建要跑 Gradle，首次构建会下载 Kotlin/Native 工具链，Release 链接明显变慢（官方建议开启 release caches）；
- 多 App 场景下每个 App 各自维护 umbrella，库升级要逐个 App 适配，库团队需要更长时间支持旧版本；
- 统一 framework 会带来版本耦合：一个库的破坏性变更可能阻塞其他库的升级；
- **第三方只提供编译好的 XCFramework 时，不能靠「把二进制合进去」实现去重**。只有厂商同时发布 klib，才能并入 umbrella；否则它仍是独立的一份 runtime。

所以这一节不是要求立刻迁移。合理的顺序是：先做版本矩阵与构建元数据（低成本、可回滚），再用最小实验评估 umbrella 的构建成本，最后才谈迁移。

## 11. 可复现实验

### 11.1 已在本机执行的实验

环境：macOS 27.3 / arm64，Xcode 27.3，Kotlin/Native 2.2.20 与 2.4.0，JDK 17。

| 实验 | 命令要点 | 结果 |
|---|---|---|
| 静态 framework 形态 | `file`、`ar -t` | `current ar archive`；仅 2 个成员（`__.SYMDEF SORTED` + 单个 `.o`） |
| 纯静态库形态 | `kotlinc-native -p static` + `ar -t` | 同样只有单个 `.o`，拉取粒度是整个产物 |
| 同版本双静态 framework | 两个 2.2.20 framework 链同一 App | 链接成功；`kotlin::` 符号 192 → 372；`RWSpinLock::yield` 两个地址；3887 种符号重名 |
| 跨版本双静态 framework | 2.2.20 + 2.4.0 | 链接成功、运行正常，无 duplicate symbol |
| 单例是否共享 | `SharedCounter` 自增 | 两个 framework 各自从 0 开始，`sameObject=0` |
| 动态 framework 依赖 | `otool -L` | 依赖 `@rpath/...`、libSystem、libc++、libobjc、Foundation |
| ObjC 导出命名 | `nm -gU \| grep OBJC_CLASS` | `KnaBase` / `CtrBase` 等，前缀与 framework 名一致 |
| `nm -S` 是否给 size | `nm -S --defined-only` | 告警：Mach-O 上 size 恒为 0 |
| LinkMap 结构 | `clang -Wl,-map` | 五段；带 `-dead_strip` 时出现 `# Dead Stripped Symbols` |
| 符号和 vs 文件大小 | 解析 LinkMap | 886,556 B vs 1,740,888 B |

### 11.2 待验证

| 编号 | 实验 | 目的 | 状态 |
|---|---|---|---|
| C | 两个动态 framework（同版本） | 看 dyld 加载两份 image 时的类注册与绑定行为 | 未做 |
| D | 两个动态 framework（不同版本） | 观察 `is implemented in both` 是否出现 | 未做 |
| F | 单一 umbrella framework | 对比体积、符号数与单例唯一性 | 未做 |
| G | 跨 framework 传 Kotlin 对象 | 验证类型身份不一致的实际表现（`is` 判断、强转） | 未做 |
| H | Release + LTO 构建 | 看内联与裁剪对符号归因的影响 | 未做 |

Gradle 产出的静态 framework 是否同样是单目标文件归档，也需要用 `ar -t` 在真实产物上复核一次，本文按 CLI 产物结论表述。

## 12. 总结：坏处清单与治理顺序

### 12.1 坏处，按「是否一定发生」分三档

**一定发生**（有官方说明或本地实测）：

- **全局状态被复制**。单例、计数器、缓存各有一份。同版本、同源码的两个 framework，`SharedCounter` 各自从 0 开始计数，`sameObject=0`。
- **类型身份分裂**。同一个 Kotlin 类在两个 framework 里是两个不相干的类型，跨边界传对象时，`is` 判断、强转、序列化都按各自镜像的元数据走。官方把这描述为「代码结构不兼容」。
- **体积随 framework 数量增长**。最小工程里加第二份静态 framework，二进制从 888,728 B 涨到 1,740,888 B；线上项目那份 99.20 MB 的静态贡献里，也混着每份 framework 自带的 runtime 与公共依赖。
- **公共依赖一起复制**。coroutines、serialization、Compose runtime 都会各来一份，且互不共享状态。

**条件发生**（触发条件明确，但需要特定组合）：

- **ObjC 类名冲突**。两个 framework 用了相同前缀或相同 framework 名时，运行时打印 `Class _Foo is implemented in both ...`，官方说明后果是虚假的类型转换失败与神秘崩溃。
- **版本漂移导致 ABI 无保证**。不同 Kotlin/Native 版本编出的 framework 同进程共存，官方没有任何兼容承诺。最小工程能跑通，不代表真实工程安全。
- **排查成本**。症状出现在 GC、协程、UI 刷新这些远端位置，崩溃栈里看不到「两套 runtime」这个根因。

**未证实但需要防**：

- **跨 runtime 传对象后的内存管理问题**。机理上可能（各自的堆与 GC 协议），但我没有构造出可复现案例，本文按待验证处理。

### 12.2 治理，先做便宜的

| 顺序 | 措施 | 治哪一档 | 成本 |
|---|---|---|---|
| 1 | 统一 Kotlin/Native 版本，CI 里校验版本矩阵 | 版本漂移 | 小时级 |
| 2 | 跨 framework 边界只传原生类型或纯数据接口 | 类型身份、内存管理 | 约定级，靠评审 |
| 3 | 产物随附 `build-info.json`，CI 比对工具链与链接方式 | 版本漂移、排查成本 | 天级 |
| 4 | 加一条单例唯一性冒烟测试，Swift 侧断言同一个 `object` 只初始化一次 | 状态复制 | 天级 |
| 5 | 收敛 framework 数量：能合成一个 umbrella module 就合 | 体积、状态、类型身份 | 周至月级，需评估构建成本 |
| 6 | 第三方 XCFramework 单独记账，不假设能靠合并二进制去重 | 体积误判 | 政策级 |

前四条是「今天就能做」的部分：成本低、可回滚、不改变现有交付结构。第 5 条才是架构动作，官方推荐，但要先算清 Release 构建时间与版本耦合的代价。

一个粗略的判断阈值：framework 不超过 2 个、且没有跨边界传 Kotlin 对象时，第 1 到 4 条基本够用；到 3 个以上，或公共依赖版本开始分叉、状态不连通的症状已经出现，就该认真评估 umbrella。

### 12.3 一句话

统一版本是闸，能挡住工具链差异；统一依赖边界才是治本，因为它决定了 runtime 与公共依赖到底有几份。

## 小结

- 先分四层：产物里有几份、符号会不会冲突、状态是否共享、体积多占多少。四层答案可以完全不同。
- `find` 查不到 `Kotlin.framework` 是正常的，runtime 被编进了每个 framework 二进制。
- 静态 framework 是单目标文件归档，runtime 是局部符号、链接器不去重，所以静态侧同样会重复落地。
- ObjC 前缀由 framework 名派生，互异只保证导出类不撞名，不保证类型身份与状态共享。
- `grep -i kotlin` 会把带 `kotlin.String` 的业务签名算成 runtime；`nm -S` 在 Mach-O 上给不出符号大小。
- LinkMap 要把 `# Symbols` 与 `# Dead Stripped Symbols` 分开统计，并用 `# Sections` 校验；符号之和既不等于文件大小，也不等于下载体积。
- 体积账只能当量级参考，不是收益上限；真正的代价是状态不连通、类型身份分裂与版本无保证。

## 名词补充

- **KMP（Kotlin Multiplatform）**：一份 Kotlin 代码编到多个平台的方案。Android 方向编到 JVM 字节码，iOS 方向经 Kotlin/Native 编成机器码。
- **Kotlin/Native**：Kotlin 的 native 后端，基于 LLVM 直接产出机器码和 `.framework` / 静态库，不经过 JVM。
- **Kotlin/Native Runtime**：Kotlin 代码运行所依赖的底层支撑，含 GC、内存管理、异常、原子操作等。它不是 iOS 系统组件，必须随产物一起分发，且每个独立 framework 各带一份。
- **framework / XCFramework**：iOS 的产物封装，`.framework` 是一个目录，含头文件、二进制、modulemap。XCFramework 是把多架构 / 多平台切片打成一个包的分发格式。
- **静态库 / 动态库**：静态库（`.a` 或静态 framework）在链接时被复制进主二进制；动态库（dylib）是包里独立文件，运行时由 dyld 加载，拥有独立的 Mach-O image。
- **归档成员（archive member）**：静态库本质是 `ar` 归档，链接器以成员为单位提取。Kotlin/Native 的静态产物在本机实验中只有一个成员，因此「按需拉取」实际是整包拉取。
- **符号可见性**：外部符号（`nm` 显示大写，如 `T`）参与跨目标文件的解析；局部符号（小写，如 `t`）只在目标文件内可见，链接器不会合并同名局部符号。
- **Mach-O two-level namespace**：macOS / iOS 默认的符号绑定方式，每个引用记录「来自哪个库」，同名符号在不同 image 里互不覆盖。它与静态链接的解析规则是两套模型。
- **klib**：Kotlin 库的编译期中间产物，含序列化 IR 与元数据，供下游重新编译，不参与运行时。
- **符号（symbol）**：二进制里给函数、全局变量、类留下的名字条目，链接器靠它解决引用。
- **名字修饰（mangled name）**：编译器把命名空间、类、参数类型编码进符号名的规则，C++ 修饰后形如 `__ZN6kotlin10RWSpinLock5yieldEv`；Kotlin 函数用 `_kfun:` 前缀。
- **ObjC 类名冲突**：ObjC 运行时按名字全局注册类，两个同名类只有一个能注册成功，另一个行为不可预期。KMP 默认用 framework 名前缀规避。
- **dead-strip**：链接阶段删除从入口与导出符号不可达的函数、数据，是最终二进制远小于 framework 原始体积的主要原因之一；被删符号在 LinkMap 的 `# Dead Stripped Symbols` 里可查。
- **LTO（Link Time Optimization）**：把优化推迟到链接阶段，跨目标文件内联与裁剪，会改变符号的归属与存在性。
- **LinkMap**：链接器生成的文本清单，记录目标文件清单、段布局、符号地址与大小、来源目标文件编号，用于把主二进制字节归因到具体静态库或模块。
- **Umbrella Framework**：把多个 Kotlin 模块聚合成单一 framework 的官方方案，让 App 里只有一份 runtime 与一份公共依赖。
- **ABI（应用二进制接口）**：已经编译好的代码之间相互调用的约定，涵盖符号命名、参数传递、对象内存布局、GC 协议等。ABI 不兼容的两份代码可以在链接期拼到一起，但运行结果不可预期。
- **重复符号（duplicate symbol）**：同一个外部符号被两个目标文件定义且都被拉进链接，链接器报错；只对同名外部符号成立，局部符号不会触发。

[^klib]: Kotlin 演进原则：klib 自 1.9.20 起向后兼容，向前兼容不做保证；cinterop klib 仍为 Beta。<https://kotlinlang.org/docs/kotlin-evolution-principles.html>

[^objc-prefix]: Kotlin 官方文档《Interoperability with Objective-C》：类与接口导入 ObjC 时会加前缀，前缀由 framework 名派生；同 framework 内同名不同包的类会被重命名，且算法不稳定。<https://kotlinlang.org/docs/native-objc-interop.html>

[^dup-class]: 官方文档记录了动态 framework 场景下的告警原文：`Class _Foo is implemented in both ... This may cause spurious casting failures and mysterious crashes.`<https://kotlinlang.org/docs/multiplatform/multiplatform-spm-import.html>

[^umbrella]: Kotlin 官方文档《Module configurations》：不推荐在一个 App 中链接多个 KMP framework；两个以上模块共享同一依赖时，编译器会复制依赖，导致包体积膨胀与代码结构不兼容，通过同一依赖传递的状态不会被连接。<https://kotlinlang.org/docs/multiplatform/multiplatform-project-module-configurations.html>

[^umbrella-placement]: Kotlin 官方文档《Umbrella module placement for iOS apps》：一个 iOS App 应只链接一个 Kotlin/Native 产出的 framework；推荐把 umbrella module 放在 App 仓库，用 version catalog 固定版本；导出依赖会关闭该依赖的死代码消除。<https://kotlinlang.org/docs/multiplatform/multiplatform-ios-umbrella-module-placement.html>
