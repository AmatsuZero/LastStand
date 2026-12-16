---
title: "KMP iOS CI 提速复盘：双机拆 Slice、Kotlin 2.5 升级与自建 Gradle 远端缓存"
description: "KMP iOS 发布流水线均值高达 24.5 分钟且存在 36 分钟长尾。通过修复脏工作区导致的 Link Cache 失效、双机并行拆 Slice、MR 单架构裁剪、升 Kotlin 2.5.0 及自建 NAS 远端构建缓存，将低配构建机单次 Release LTO 从 18 分钟压至 8.4 分钟。"
date: 2026-12-16T18:20:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "构建", "CI/CD", "KotlinMultiplatform", "Gradle", "XCFramework", "GitLabCI", "原创"]
---

一个同时服务 Android 与 iOS 的 Kotlin Multiplatform（KMP）共享库，iOS 二进制 Pod 发布流水线均值长期停在 24.5 分钟，落到低内存构建机上甚至飙到 36 分钟；与此同时，每次 MR 都要拉起双架构构建，导致 macOS Runner 频繁排队。拆完最近 15 次发布日志后发现，慢并不只是因为 LLVM LTO 本身，而是缓存静默失效、单机双进程争抢内存与多余同步任务叠加的结果。

## 1. 现象与基线数据

抽取连续一周的 15 次受保护 tag 发布作业与 12 次 MR Release 门禁作业，实测耗时分布如下：

| 作业类型 | 样本数 | 平均耗时 | 中位数 | 区间 |
|---|---:|---:|---:|---|
| Tag 发布构建（双架构 XCFramework） | 15 | 24.5 分钟 | 20.9 分钟 | 17.5m ~ 48.5m |
| Tag Spec 推送 | 15 | 1.6 分钟 | 1.5 分钟 | 1.4m ~ 1.9m |
| MR Release 门禁 | 12 | 22.7 分钟 | 22.1 分钟 | 16.2m ~ 32.6m |
| MR Android 编译 | 10 | 5.8 分钟 | 5.4 分钟 | 3.8m ~ 10.9m |

进一步按机器拆开看，同一份代码在两台 Apple Silicon 构建机上耗时差出近一倍：高配 Mac Studio 多在 17.5 ~ 23 分钟，而内存较小的 Mac Mini 上普遍在 25.9 ~ 36.2 分钟。

## 2. 已验证成因

逐行比对两台机器的完整构建日志，定位出四个叠加瓶颈：

1. **Link Cache 100% 静默失效**：此前已经落地了[跨提交内容寻址 Link Cache](../kmp-linkcache-content-address-key/)，但日志里每次 fetch 和 store 都在报 `requires a clean checkout (rc=2)`。根因是前置的 Python 契约单测在 `scripts/ci/` 下生成了 `__pycache__/`，而 `.gitignore` 只写了几个硬编码目录、漏掉了嵌套子目录，导致 `git status --porcelain` 非空，缓存既不命中也不回写。
2. **Tag 关键路径串行跑 3.5 分钟脚本单测**：每次 tag 发布开头都先执行全量 Python CI 契约单测（实测 209 秒），而这些单测在 MR 门禁已经跑过，不仅白占发布时间，还顺手弄脏了工作区。
3. **单机双 `-Xmx14g` 进程并发争抢内存**：为了把真机（`ios-arm64`）和模拟器（`ios-arm64-simulator`）两个 Release 链接重叠起来，构建脚本在同一台 Runner 上通过 `git worktree` 并行起两个 Gradle 进程，每个进程堆上限 14 GiB。在 Mac Mini 上双进程峰值内存直接触发 Swap，两个 slice 齐刷刷卡到 19.3 分钟（高配机为 10 分钟）。
4. **缺少跨机模块编译缓存**：CI 每次构建都是干净工作区，即使只改了 1 个业务模块，40 多个 KMP 模块的 `compileKotlinIos*` 仍要全量重编（耗时 2.5 ~ 4 分钟）。

> **注**：同时核查了架构裁剪现状——Intel 模拟器架构 `iosX64` 早已关闭，当前只剩真机 `ios-arm64` 与 Apple Silicon 模拟器 `ios-arm64-simulator`。由于 iOS 宿主日常开发仍需拉取二进制 Pod 在模拟器运行，tag 产物不能砍模拟器，只能在 MR 门禁和并行调度上做文章。

## 3. 有效恢复与架构改造

整轮优化拆成三步递进落地，互不耦合、可独立回滚。

### 3.1 修复 Link Cache 并重构双机并行流水线

先止血，再拆分：

- **修复脏工作区并增强诊断**：`.gitignore` 统一改为 `**/__pycache__/`；缓存脚本在 clean checkout 校验失败时，把 `git status --porcelain --ignore-submodules=none` 的前 5 行直接拼进错误信息，杜绝静默降级。
- **单 Slice 与 `--merge-only` 模式**：扩展构建脚本支持 `--slice device`、`--slice simulator` 与 `--merge-only`。单 slice 模式下不再创建 `git worktree`，也跳过全模块 `downloadKotlinNativeDistribution` 预热（单进程不会触发 APFS 并发解压死锁）。
- **双机显式错开调度**：查历史作业时间戳证实两台 macOS Runner 均配置了 `concurrent >= 2`，若两个并行任务共用通用 `macos` tag，仍可能同时撞到 Mac Mini 上。因此将真机与模拟器分别绑定到两台机器的独立 tag，并各自配置独立的 `resource_group`（防止并发 tag 互写覆盖缓存）。
- **跨 Job 中转走共享 MinIO 缓存而非 GitLab Artifacts**：单侧 XCFramework 压缩后约 80 ~ 150 MB，容易触发 GitLab 默认 100 MB 的 artifact 上限。两个并行编译作业分别写入独立缓存 key（`kmp-ios-link-release-device-v2` 与 `kmp-ios-link-release-simulator-v2`），并在 `store` 时按 `mtime` 自动淘汰超出上限的旧 key 目录（默认保留最新 8 个），下游轻量 publish 作业统一 `pull` 两个缓存后执行 `--merge-only` 合并并上传制品库。
- **MR 门禁收窄为单真机**：日常 MR（Debug）和改构建脚本的 MR（Release 门禁）均改为只编真机 `ios-arm64`，砍半算力与内存占用，模拟器回归由受保护 tag 的双机并行流水线兜底。

改造前后的 tag 发布拓扑如下：

```mermaid
flowchart LR
    subgraph Before["改造前：单机串行 + 双 14G 同机争抢"]
        B1["tests 3.5m"] --> B2["K/N 预热 1m"]
        B2 --> B3["同机并发 device + simulator<br/>(2 x 14G Heap, Mac Mini 19.3m)"]
        B3 --> B4["merge + zip + 上传制品库"]
        B4 --> B5["push Podspec"]
    end

    subgraph After["改造后：双机并行 + 共享 MinIO 中转"]
        A1["build-device<br/>(Mac Studio, ios-arm64)"] --> C1[("MinIO Link Cache<br/>device-v2")]
        A2["build-simulator<br/>(Mac Mini, ios-arm64-sim)"] --> C2[("MinIO Link Cache<br/>simulator-v2")]
        C1 --> A3["publish<br/>(--merge-only + zip + 上传制品库)"]
        C2 --> A3
        A3 --> A4["push Podspec"]
    end
```

### 3.2 升级 Kotlin 2.5.0（避开 2.4.20 断档并兼容旧宿主）

调研 Kotlin/Native 原生增量编译（`kotlin.incremental.native=true`）时踩出两个关键版本边界：

1. **Detekt 2.0.0 跳过了 Kotlin 2.4.20**：上游在 2.4.20 引入了 Analysis API 兼容问题，Detekt 直接从 `2.0.0-alpha.8` 起跳去对齐 **Kotlin 2.5.0**。由于仓库开启了全类型解析与自定义规则模块，直接升级到 Stable 的 Kotlin `2.5.0` + Detekt `2.0.0-alpha.8`。
2. **KSP 2.3.9 在 Kotlin 2.5.0 Native 任务报 `NoSuchMethodError`**：虽然 Android 编译能过，但执行 iOS `compileKotlinIosArm64` 时 `KspAATask` 调用 `KotlinNativeCompile.getKonanHome()` 直接崩溃；升级到 KSP `2.3.14` 后修复。
3. **Android 宿主暂不跟升的兼容方案**：Android 主工程通过 Gradle Composite Build 消费共享库，当前仍停在 Kotlin `2.4.0`。利用 Kotlin 编译器对 `+1` 次版本的向前兼容能力，同时在共享库根 `build.gradle.kts` 中显式锁定 `languageVersion = KotlinVersion.KOTLIN_2_4` 与 `apiVersion = KotlinVersion.KOTLIN_2_4`，既能吃上 2.5.0 编译器与 `kotlin.incremental.native=true` 的本地 Debug 提速，又能保证不写出 2.5 独占语法破坏宿主编译。

### 3.3 基于内网 NAS 自建 Gradle 远端构建缓存

在已有的内网 `x86_64` NAS 上用 Docker Compose 部署官方 `gradle/build-cache-node`（Develocity Build Cache Node），与现有 MinIO Link Cache 形成两级缓存分工：

```mermaid
flowchart TD
    Dev["本地开发机<br/>(可选匿名只读)"] -->|HTTP GET| GBC
    MR["MR 验证任务<br/>(push=false)"] -->|HTTP GET| GBC
    Tag["受保护 Tag / 完整构建<br/>(push=true, Basic Auth)"] -->|HTTP GET/PUT| GBC
    Tag -->|Slice Cache| MinIO

    GBC[("NAS Gradle Build Cache Node<br/>:5071 | 80 GB LRU<br/>缓存多模块 compile / ksp")]
    MinIO[("NAS MinIO Link Cache<br/>:18333 | 按 Slice 分桶<br/>缓存 LTO 链接产物")]
```

配置要点：

- **容量与单制品上限**：`targetSize` 设为固定 `81920` MiB（80 GB LRU 自动淘汰）；`maxArtifactSize` 从默认 `5` MiB 调高到 `100` MiB，避免较大的 KMP `klib` / Compose 编译产物被拒收。
- **权限分层**：`anonymousLevel: read`（MR 任务和本地开发机零配置只读），专用写账号 `level: readwrite`（凭据存入 GitLab Protected + Masked 变量，仅受保护发布任务开启 `GRADLE_REMOTE_CACHE_PUSH=true`）。
- **冷探针隔离与一键回滚**：通过独立 init script `scripts/ci/remote-build-cache.init.gradle` 按 `GRADLE_REMOTE_CACHE_URL` 环境变量开关接入；冷缓存探针显式置空该变量保证基线纯净，线上异常时置空变量即可无代码回滚。

## 4. 边界与注意事项

- **`kotlin.incremental.native=true` 救不了 CI 上的 Release LTO**：它主要加速本地 Debug 增量链接；CI 上每次清工作区的 Release 全量链接瓶颈仍在 LLVM LTO，真正压低 LTO 耗时要靠 Link Cache 命中、双机拆分以及后续收敛导出模块列表。
- **双机绑定 tag 的可用性权衡**：把 `device` 与 `simulator` 显式钉到两台固定 Runner 后，如果其中一台离线，对应 slice 会等待机器恢复；这是在 `concurrent >= 2` 环境下防止同机内存争抢的必要权衡。
- **Android 远端缓存预热**：若仓库的 Android 编译只在 MR 触发而没有受保护 tag 任务，远端缓存的 Android 条目不会自动写入，需要按需为 Android 补一个受保护写入口。
- **宿主 Kotlin 版本长期对齐**：共享库锁 `languageVersion/apiVersion = 2.4` 是过渡方案，主工程 `kotlin-reflect` 若长期停在更旧版本（如 2.3.x），跨多代反射仍有隐患，仍建议在下个迭代将主工程同步对齐到 `2.5.0`。

## 5. 实测证据

- **单机 Release 门禁耗时腰斩（Mac Mini 实测）**：改造前同机跑双 slice 需 25.9 ~ 36.2 分钟（`link_task_sum_s = 1085s`）；改造后叠加 Kotlin 2.5.0 首次冷启下载（含 81.5s 配置与 K/N 2.5.0 工具链下载）整作业仅 **12.5 分钟（752s）**，其中 **`link_task_sum_s` 降至 502s（8.4 分钟，快了 2.16 倍）**，Link Cache 成功打包 111 MB 并写回 MinIO，无 `clean checkout` 警告。
- **Android 宿主 2.4.0 兼容性验证**：未改动的 Android 宿主（Kotlin `2.4.0`）通过 Composite Build 消费 Kotlin `2.5.0` 共享库，核心业务模块 `:core-device:compileDebugKotlin` 与 `:domain:compileDebugKotlin` 35 秒零报错通过。
- **NAS 远端缓存权限实测**：匿名 GET 缺失 key 返回 `404`，匿名 PUT 返回 `403`，鉴权 PUT 返回 `200`，随后匿名 GET 命中返回 `200` 且字节一致。
- **CI 契约测试**：全量 204 项脚本与 YAML 契约单测全部通过。

## 6. 小结

> **一句话**：KMP iOS CI 提速要按真实耗时拆账——先用日志抓出静默失效的缓存和单机内存争抢，再把编译缓存（Gradle Build Cache Node）和链接缓存（Link Cache）分层治理，最后再把 Kotlin 2.5 增量编译用在对的地方（本地开发与增量构建）。

这次复盘最大的收获不是某一个参数，而是先看真实 trace 再动手：原本以为 25 分钟全是 LTO 硬开销，扒完日志才发现 3.5 分钟在重复跑单测、Link Cache 因一个未忽略的 `__pycache__` 100% 失效、Mac Mini 因为同机跑两个 14G 进程把 8 分钟的链接拖成了 18 分钟。把这几层水分挤干后，再去谈编译器升级和远端缓存，每一步的收益才都是可量化、可验证的。
