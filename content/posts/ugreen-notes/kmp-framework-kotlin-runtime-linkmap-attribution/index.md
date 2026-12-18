---
title: "iOS KMP framework 的 Kotlin runtime 重复吗：判据、符号归因与版本风险"
description: "iOS 宿主里 5 个 KMP framework 各内嵌一份 Kotlin runtime，既无独立 bundle、类名前缀也互异；用 CI 报告加 LinkMap 归因后，体积不是问题，版本不一致才是。"
date: 2026-12-18T14:35:00+08:00
draft: false
categories: ["绿联工作笔记"]
tags: ["iOS", "Xcode", "KotlinMultiplatform", "LinkMap", "XCFramework", "踩坑", "原创"]
---

一个同时服务双端的 KMP 共享库，在 iOS 宿主里被拆成 5 个 framework 交付。评审时有人提出：是不是每个 framework 都内嵌了一份 Kotlin runtime，同一段运行时被重复打了五遍？

这个问题一句话答不了，因为它混着三个层面的事：产物里到底有几份、多份会不会冲突、最终多占多少体积。只看其中一层，就会得出「搜不到就是没有」或者「有一份就多占五份体积」这两种相反的错结论。

## 0. 结论先放前面

| 疑问 | 实测结论 |
|---|---|
| 有没有独立的 `Kotlin.framework`？ | 没有。runtime 被静态链进每个 framework 的二进制 |
| 是不是每个 framework 各带一份？ | 是。5 个 framework 各一份，产物层面确实重复 |
| 多份会不会打架？ | 不会。各 framework 的 ObjC 导出类前缀互不相同 |
| 实际多占多少体积？ | 主二进制里 runtime 本体约 0.12 MB；整包 329 MB，可回收上限约 0.6% |
| 多份能长期共存吗？ | 只在同一 Kotlin 版本下安全；版本不一致会静默混搭 runtime |

后面每一节都在补这张表的证据。想先弄清概念，可以直接跳到文末的「名词补充」。

## 1. 「重复」在三个层面是三个问题

混在一起的根源是「重复」这个词太笼统。拆开看：

- **产物层面**：交付出去的 framework 二进制里，runtime 的代码有几份；
- **符号层面**：这些代码链接进同一个 App 后，会不会出现同名类、同名函数互相顶掉；
- **体积层面**：最终 `.app` 因此多出多少字节。

三层的答案可以完全不同。产物里有 5 份，符号层面可能只有 1 份生效，体积层面也可能只多出几百 KB。所以「重复了吗」必须先问清是哪一层。

落到这篇的具体问题上，三层各自对应一个判据、一条结论：

```mermaid
flowchart TD
    Q["runtime 重复了吗"] --> L1["产物层面：二进制里有几份"]
    Q --> L2["符号层面：共存会不会撞名"]
    Q --> L3["体积层面：最终多占多少字节"]
    L1 --> M1["file / nm / otool 看形态与符号"]
    L2 --> M2["比对各 framework 的 ObjC 类名前缀"]
    L3 --> M3["CI 包体积报告 + LinkMap 归因"]
    M1 --> R1["5 个 framework 各一份"]
    M2 --> R2["前缀互异，不冲突"]
    M3 --> R3["runtime 本体 0.12 MB，上限 0.6%"]
```

## 2. 背景：Kotlin 代码怎么变成 iOS 产物

KMP（Kotlin Multiplatform）是一份 Kotlin 代码编到多个平台的方案：Android 方向走 JVM，iOS 方向走 Kotlin/Native。Kotlin/Native 用 LLVM 把 Kotlin 直接编成 arm64 机器码，产物是一个 `.framework`（头文件 + 二进制 + modulemap），给 Xcode 侧 import。

Kotlin 代码跑起来离不开 Kotlin runtime：标准库，加上 GC、内存管理、异常、并发原语、字符串这些基础实现。这些不是系统自带的，必须跟着产物一起发出去。Kotlin/Native 的做法是**把 runtime 的目标文件直接编进 framework 的二进制**，而不是单独发一个 `Kotlin.framework`。

于是最直觉的检索必然落空：

```bash
find Pods -iname '*kotlin*'
find DerivedData -iname 'Kotlin.framework'
```

```text
# 第一条只命中 tooling 元数据目录，第二条为空
```

这两条命令只证明了一件事：**没有独立的 `Kotlin.framework` bundle**。它既推不出「只有一份 runtime」，也推不出「有多份 runtime」。真正的判据在后面。

把编译到链接的路径画出来，「多份」在哪一步产生、又在哪一步被抵消就清楚了。下图略去两个静态 Swift 兼容库，路径与 BLE 库相同：

```mermaid
flowchart LR
    SRC["Kotlin 源码<br/>shared / BLE / 引擎"] --> KN["Kotlin/Native 编译"]
    KN --> F1["共享库框架（静态）<br/>runtime 目标文件已编入"]
    KN --> F2["BLE 框架（静态）<br/>runtime 目标文件已编入"]
    KN --> F3["引擎框架（动态）<br/>runtime 目标文件已编入"]
    F1 --> LINK["App 链接：静态目标文件按需拉取<br/>再 dead-strip 掉无引用部分"]
    F2 --> LINK
    LINK --> MAIN["主二进制：runtime 只剩残量 0.12 MB"]
    F3 --> DYLIB["包内独立 dylib：整份随包"]
    MAIN --> APP["最终 .app"]
    DYLIB --> APP
```

读图注意两个分叉：静态库的目标文件在最终链接时按需拉取，同名符号未定义过才被拉进来，所以产物层面的多份通常不会全部落进主二进制；动态库是独立文件，链接器管不到它内部，那份 runtime 必然整份随包。

## 3. 判据一：看二进制形态，再数内嵌符号

这里要引入「符号」这个概念：代码编译、链接之后，函数、全局变量、类都会在二进制里留下一个带名字的条目，体积统计和链接都是按符号为单位做的。

三个命令分别回答三个不同的问题：

| 命令 | 回答的问题 |
|---|---|
| `file <framework-binary>` | 这个 framework 是静态库还是动态库 |
| `nm -gU <binary> \| grep -i kotlin` | 导出了多少带 kotlin 字样的符号、类名前缀是什么 |
| `otool -L <dynamic-dylib>` | 动态库还依赖谁；只依赖系统库说明 runtime 完全自带 |

`file` 的两种结果要能对上号：输出 `current ar archive` 是静态库归档（内部是一堆 `.o` 目标文件）；输出 `Mach-O ... dynamically linked shared library` 是动态库。`otool -L` 只对动态库有意义，静态库没有依赖链。

逐个量下来，某次实测是 5 个 KMP framework 各自带一份 runtime：

- 主 KMP 共享库：静态库；
- BLE 库：静态库；
- 引擎：动态库；
- 两个 Swift 兼容库：静态库。

形态决定了后面体积怎么算：静态库的目标文件在最终链接时**按需拉取**，字节混进主二进制；动态库是包里一个独立文件，运行时加载，谁都不掺。

另外，`Kotlin/` 目录里全是 klib / module / pom / metadata，那是给其他模块编译时用的元数据，属于编译期输入，不是运行时 framework，统计体积时不要算进来。

## 4. 判据二：类名前缀是隔离手段，不是冲突

ObjC 的类名是**进程级全局唯一**的：谁先把 `KotlinArray` 这个名字注册进去，后面同名类就注册不上，行为不可预期。Kotlin 导出到 ObjC 的每个类（`KotlinArray`、`KotlinBase` 这类基础类也在其中）都是真实存在的 ObjC 类，所以这一步必须查。

Kotlin/Native 允许给导出的类加前缀，用前缀把不同 framework 的同名类区分开。实测这三个 framework 里：主共享库不带前缀（`KotlinArray`），动态引擎一套前缀，BLE 库另一套。

**前缀互异，就说明多份 runtime 在同一个进程里共存是安全的**。所以「有 5 份」不能直接读成「有 5 个冲突」——冲突风险看的是前缀是否重复，不是份数。

## 5. 判据三：`grep kotlin` 会把体积高估两个数量级

这是最容易踩的坑，也是「看起来体积暴涨」的主要来源。

Kotlin/Native 给每个 Kotlin 函数生成的符号名形如 `_kfun:com.xxx.feature.Foo#bar(kotlin.String;kotlin.Int)`。类型出现在**参数签名**里：业务代码只要用了字符串或函数类型，符号名里就带 `kotlin.String`、`kotlin.Function1`。它实质上是业务代码，跟 runtime 无关，但 `grep -i kotlin` 会把它全部算进去。

某次实测，这批「含 kotlin 字样」的符号合计 34 MB，且全部落在共享库里；而真正的 runtime 本体只有约 0.12 MB。两类符号长这样：

```mermaid
flowchart TD
    G["grep -i kotlin 命中的符号"] --> BIZ["业务函数：名字里带 kotlin.String<br/>参数签名捎带，不是 runtime"]
    G --> RT["runtime 本体：kotlin 命名空间下的 C++ 符号<br/>与 KotlinArray 这类 ObjC 基础类"]
```

runtime 本体的两块构成是：

- `__ZN6kotlin...` 这类 C++ mangled 符号（名字修饰后的 C++ 符号，可读形式是 `kotlin::RWSpinLock::yield()`），对应 GC、内存分配、内存管理，约 0.08 MB；
- `OBJC_CLASS_$_<前缀>KotlinArray` 这类 ObjC 基础类，约 0.04 MB。

两者都已大量 dead-strip（链接器把没人引用的函数和数据整段删掉），所以留在最终二进制里的只是残量。

定性方法很简单：按符号大小排序，抽样看最大的几十条名字，而不是拿 grep 的总数当 runtime 体积。

```bash
nm -S --defined-only <framework-binary> | sort -k2 -r | head -30
```

## 6. 定量之前，先确认数据源的权威性

回答「当前包多大、某组件占多少」时，数据源优先级如下：

1. **CI 的 app-size MR 评论**（带 marker `ugreenhome-app-size:v1`）是权威值，含 `.app` 总大小、二进制 / 资源拆分、模块明细与增量。用 GitLab API 拉 MR notes，取带该 marker 的那条。
2. **本地残留的 `package_size.json` 往往不可用**：某次本机那份是旧的 Debug-iphoneos 扫描，首行路径里能看到 Debug，LinkMap 只有十几 KB 且 grep 不到任何 KMP 符号，不能拿来推 Release 结论。
3. job 的 artifacts 元数据可能为空、trace 只打印产物路径不含数字——**数字只在 MR 评论里**。

还有一个口径限制：模块明细只列动态库。静态 framework 没有独立文件，字节已经链进主程序二进制，报告里看不到它的独立行。要拿静态库的入包贡献，只有两条路：做 A/B 两次 Release 构建，或者分析 LinkMap。

## 7. LinkMap 归因：把静态库的贡献从主二进制里拆出来

LinkMap 是链接器生成的文本文件，结构固定，三段就够用：

- `# Path`：这份 LinkMap 来自哪次构建，用来校验身份；
- `# Object files`：参与链接的所有目标文件，每个带一个编号 `[N]`，路径里能看到它属于哪个 framework；
- `# Symbols`：每个符号的地址、size 和来源编号 `[N]`。

所以按 `[N]` 把 size 累加到对应 framework，就得到了每个静态库的链接后贡献：

```text
# Object files:
[ 2299] /.../XCFrameworkIntermediates/DeviceBleKit/DeviceBleKit.framework/DeviceBleKit(...)
# Symbols:
0x1019E314C  0x00000018  [2299] __ZN6kotlin10RWSpinLock5yieldEv
```

上面这行的意思是：这个 runtime 符号在二进制里占 24 字节（`0x18`），来自 2299 号目标文件，也就是 BLE 库。基础四段结构见[已有文章](../ios-mr-app-size-analysis/)。

把三段串起来，就是完整的归因流程 —— 符号行里的编号是唯一的连接键：

```mermaid
flowchart LR
    subgraph LM["LinkMap 三段"]
        P["# Path<br/>校验来自哪次构建"]
        O["# Object files<br/>[2299] …/DeviceBleKit.framework/…"]
        S["# Symbols<br/>size + 来源编号 [2299]"]
    end
    S --> J{"按编号查归属"}
    O --> J
    J --> AGG["把 size 累加到所属 framework"]
    AGG --> RES["主共享库 99.20 MB<br/>宿主 55.79 MB<br/>BLE 2.22 MB"]
```

要注意 `# Object files` 的路径才是归属依据：同一个 framework 的多个目标文件会占多个编号，累加时要按路径前缀合并，不能按编号数平均。

LinkMap 从构建产物仓库拉取（匿名可读），位置形如 `<产物根>/mr/<build-pipeline>/<App>-LinkMap.txt`，约上百 MB，遍历一次几秒钟。两个坑：

- **pipeline id 要取 build 用的那个，不是 MR 评论顶部写的那个**。判据是分析 job 的 trace 里 `fetching MR IPA from Nexus for pipeline <id>` 这一行；用错会 404。LinkMap 头部 `# Path: .../derived_data/<build-job>/Beta/...` 也能反查来自哪次构建。
- **动态 framework 不在主二进制 LinkMap 里**。它是独立 dylib、运行时加载，体积只能从包体积报告的独立模块行拿。

某次实测（Beta / arm64，主二进制符号段合计 160.36 MB）：

| 组件 | 链接后贡献 | 符号数 |
|---|---:|---:|
| 主 KMP 共享库 | 99.20 MB | 493305 |
| 宿主与其他 | 55.79 MB | 584699 |
| 系统库 | 2.79 MB | 111016 |
| 静态 BLE 库 | 2.22 MB | 14750 |
| 静态 Swift 兼容库 A | 0.25 MB | 4383 |
| 静态 Swift 兼容库 B | 0.10 MB | 1986 |

主共享库那 99.20 MB 的主体是 Kotlin/Compose 业务代码，不是 runtime；动态引擎 1.8 MB 不在表内，只能从包体积报告拿。

## 8. 这份「重复」值多少钱

把三层的账合起来算：动态引擎整块 1.8 MB，加上静态侧残留的 runtime 本体 0.12 MB，合计约 1.92 MB。

> **结论**：数值随版本漂移，复用判据、勿复用数值。可回收上限约 1.9 MB，占 329 MB 包的 0.6%。

注意这是**上限口径**：1.8 MB 是整个动态引擎的体积，不是其中 runtime 的部分，等于假设整块都能省掉。即便这样也只到 0.6%，说明这件事不构成一个值得立项的优化项 —— 同一份报告里主共享库占 99.20 MB，那才是体积的真正抓手。

但体积只是这件事的一半。这 5 份 runtime 能不能长期共存，取决于另一个更硬的前提：它们是不是同一个 Kotlin 版本编出来的。

## 9. 比体积更危险的是版本不一致

同版本、且导出前缀互异的多份，是纯体积问题；跨版本的多份，是运行时一致性问题。

### 9.1 链接器不认版本

每个 framework 自带的 runtime 目标文件里，符号名是 C++ mangled（`__ZN6kotlin...`），名字里不含版本号。链接器只按符号名匹配，不关心这个符号是哪个编译器产出的。

静态库的目标文件按需拉取，谁先满足符号谁生效。于是同一个链接动作会有两种结果：

| 版本关系 | 链接结果 | 后果 |
|---|---|---|
| 符号集合基本一致 | 只落地一套 runtime，另一套被跳过 | 链接成功，另一个 framework 运行在别人的 runtime 上 |
| 版本引入了新增或改名符号 | 两套 runtime 各有一批目标文件被拉进来 | 轻则 `duplicate symbol` 报错，重则两套运行时状态并存 |

第二种会报错，反而是好事——它至少把问题暴露在构建阶段。真正麻烦的是第一种：零告警、能启动、能跑通测试，只在特定路径上偶发崩溃。

```mermaid
flowchart TD
    A["framework A：Kotlin 2.0 编出"] --> RA["自带 runtime 目标文件 A"]
    B["framework B：Kotlin 2.2 编出"] --> RB["自带 runtime 目标文件 B"]
    RA --> L{"链接器按符号名匹配<br/>名字里没有版本号"}
    RB --> L
    L -->|"符号集合一致"| S1["先满足者生效，另一套被跳过"]
    S1 --> S2["主二进制只有一套 runtime"]
    S2 --> S3["B 的业务代码跑在 A 的 runtime 上<br/>链接零告警"]
    L -->|"版本引入新增或改名符号"| S4["两套各被拉进一部分"]
    S4 --> S5["duplicate symbol 报错<br/>或两套运行时状态并存"]
```

这类故障有个很好用的特征：**症状随链接顺序变化**。调换 Pod / framework 的链接顺序，问题就好或坏，基本可以确诊是两套 runtime 混搭。

### 9.2 坏在哪几层

编译期最先撞上的是 klib 兼容性。klib 自 1.9.20 起向后兼容，但向前不保证：2.0 编译器能读 1.9.2x 产出的 klib，2.1 产出的不保证被 2.0 读[^klib]。上游仓库先升级，下游直接编不过；platform library 的映射也会随版本变化，表现为「源码没动、编译失败」。

链接与运行期撞上的是 ObjC 类名。`KotlinBase`、`KotlinArray` 这类类名同样不带版本，撞上会得到 `Class ... is implemented in both ...`；Kotlin 官方在动态 framework 的文档里记录过这个告警，并说明它会带来「看似类型正确却转换失败」和原因不明的崩溃[^dup-class]。

运行期则是三处状态各一份：

- **GC 与内存管理**：对象在一个 runtime 分配、被另一个 runtime 扫描或释放，堆直接损坏，崩溃栈全是 runtime 内部帧，符号化后看不到业务代码；
- **线程与协程调度**：两套 worker 和调度器，`Dispatchers` 行为不一致，表现为任务丢失或主线程卡顿；
- **全局单例**：Compose 的 Snapshot 系统是进程级全局状态，两份 runtime 就是两套快照，表现为「改了状态界面不刷新」。

还有一层慢性的：某个版本修掉的 runtime bug（GC、内存管理类）只在一部分 framework 里生效，症状是「同样的写法 A 模块稳定、B 模块偶发崩溃」，排查时几乎不会怀疑到版本上。

### 9.3 排查四步

1. **拉版本矩阵**：每个 framework 由哪个 Kotlin 版本构建（Gradle catalog、CI 日志、klib manifest 里的 `compiler_version`）；
2. **搜链接日志**：`is implemented in both`、`duplicate symbol`；
3. **比对符号集合**：对每份 framework 跑 `nm -gU`，比较 `__ZN6kotlin` 前缀的符号集合，集合有差异即版本不同；
4. **看崩溃栈的镜像分布**：`kotlin_*` 帧落在两个不同镜像或两段地址区间，基本可确认两套 runtime 并存。

### 9.4 治理：一条硬规则加三条约束

1. **所有 KMP framework 用同一个 Kotlin 版本**，CI 里校验，不齐直接卡住合并。这条比任何事后排查都便宜；
2. **能合就合**：公共层编进一个 framework，业务按 klib / module 拆，runtime 只留一份——多仓库不等于多 framework；
3. **前缀必须互异**，即使版本相同，否则即使不崩也会持续收到 duplicate class 告警，类型判断还会串；
4. **跨 framework 边界不传 Kotlin 对象**，只走 Swift / ObjC 原生类型或纯数据接口，把 runtime 耦合切断。

> **结论**：体积账只有 0.6%，但版本账是把 ABI 当赌注——这条规则要进 CI，不能靠评审时记得。

## 10. 两条容易越界的判断

排查中还有一层认知坑。某个交付为 Swift framework 的 SDK，**本身可能就是 KMP 项目**，Swift framework 只是它针对 iOS 的产物，能产出 klib、被 shared 依赖。不能因为「交付物是 Swift framework」就断言「这个库是 Swift 写的、编不进 Kotlin framework」——前者是产物形态，后者是源码能力，是两件事。

同理，评估「逻辑下沉 KMP、双端一码」这类架构方案时，架构合理性（单一事实源、双端一致性）与成本收益是两个维度。别用「runtime 收益只有 0.6%、不划算」去替代架构判断，也别把「工作量大」说成「技术上做不到」。

## 小结

- 要回答「runtime 重复吗」，必须分三层：产物里几份、符号会不会冲突、体积多占多少。只看一层就会得出相反结论。
- 没有独立的 `Kotlin.framework`，只因 Kotlin/Native 把 runtime 静态编进了每个 framework 二进制；`find` 查不到不等于没有重复。
- 多份不等于冲突：ObjC 类名全局唯一，抗冲突靠各 framework 的导出前缀互异。
- `grep -i kotlin` 会把带 `kotlin.String` 的业务符号当成 runtime，实测高估两个数量级（34 MB 对 0.12 MB）；定性要按 size 抽样看符号名。
- 包体积权威值取 CI 的 MR 评论；静态库贡献只能用 LinkMap 按目标文件编号归因，动态库不在主二进制 LinkMap 里。
- 可回收上限约 1.9 MB、占整包 0.6%，为省体积不值得立项。
- 真正的治理理由是版本一致性：链接器按符号先到先得，跨版本会把一套 runtime 装配上另一版本编出的业务代码，只能靠「所有 framework 同一 Kotlin 版本」这条硬规则挡住。
- 同时别把产物形态当成源码语言，也别用成本收益替代架构判断。

## 名词补充

- **KMP（Kotlin Multiplatform）**：一份 Kotlin 代码编到多个平台的方案。Android 方向编到 JVM 字节码，iOS 方向经 Kotlin/Native 编成机器码。
- **Kotlin/Native**：Kotlin 的 native 后端，基于 LLVM 直接产出机器码和 `.framework` / 静态库，不经过 JVM。
- **Kotlin runtime**：Kotlin 代码运行所依赖的运行时支撑，含标准库、GC、内存管理、异常、并发原语等。它不是 iOS 系统组件，必须随产物一起分发。
- **framework / XCFramework**：iOS 的产物封装，`.framework` 是一个目录，含头文件、二进制、modulemap。XCFramework 是把多架构 / 多平台切片打成一个包的分发格式。
- **静态库 / 动态库**：静态库（`.a` 或静态 framework，`file` 显示 `ar archive`）在链接时把用到的目标文件复制进主二进制；动态库（dylib）是包里独立文件，运行时加载，多个进程 / 多个 App 可共用。
- **klib**：Kotlin 库的编译期元数据包，供其他 Kotlin 模块编译时读取接口信息，不是运行时产物。
- **符号（symbol）**：二进制里给函数、全局变量、类留下的名字条目，链接器靠它解决引用，体积统计也以它为单位。
- **名字修饰（mangled name）**：编译器把命名空间、类、参数类型编码进符号名的规则，C++ 修饰后形如 `__ZN6kotlin10RWSpinLock5yieldEv`；Kotlin 函数用 `_kfun:` 前缀。
- **ObjC 类名冲突**：ObjC 运行时按名字全局注册类，两个同名类只有一个能注册成功，另一个行为不可预期。KMP 靠给导出类加前缀规避。
- **dead-strip**：链接阶段把没有任何引用的函数、数据整段删除，是最终二进制远小于 framework 原始体积的主要原因之一。
- **LinkMap**：链接器生成的文本清单，记录目标文件清单、符号地址与大小、来源目标文件编号，用于把主二进制字节归因到具体静态库或模块。
- **ABI（应用二进制接口）**：已经编译好的代码之间相互调用的约定，涵盖符号命名、参数传递、对象内存布局等。ABI 不兼容的两份代码可以在链接期拼到一起，但运行结果不可预期。
- **重复符号（duplicate symbol）**：同一个符号被两个目标文件定义且都被拉进链接，链接器报错；静态库场景下只有两个目标文件同时被需要时才会出现。

[^klib]: Kotlin 演进原则：klib 自 1.9.20 起向后兼容，向前兼容不做保证。<https://kotlinlang.org/docs/kotlin-evolution-principles.html>

[^dup-class]: Kotlin 文档《Adding Swift packages as dependencies to KMP modules》记录了动态 framework 场景下的 duplicate ObjC class 告警，以及由此引发的类型转换失败与原因不明的崩溃。<https://kotlinlang.org/docs/multiplatform/multiplatform-spm-import.html>
