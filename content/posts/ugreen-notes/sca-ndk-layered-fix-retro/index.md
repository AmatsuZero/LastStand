---
title: "定时依赖扫描连续失败复盘：从仓库路由到 Android NDK 的分层闭环"
description: "定时依赖扫描连续两天两次红灯、两轮修复：先修仓库路由再补 Android NDK，两层缺口逐层暴露；复盘引入路径、第一轮为何未闭环、跨仓执行拓扑核对与带版本路径内网化的完整修法。"
date: 2026-12-28T09:52:52+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "构建", "CI/CD", "依赖", "SCA", "Gradle", "原创"]
---

定时依赖扫描连续两天两次红灯、经过两轮修复才闭环：第一轮修仓库路由后，下一次定时任务换了个地方失败，第二轮补 Android NDK 后才全绿。两层缺口不是同一个组件，而是全模块组装范围扩大后依次暴露出来的。

## 背景

KMP 共享库有一条每日定时流水线，链路为 Gradle 全模块导出依赖图 → [CycloneDX](https://cyclonedx.org/) [SBOM（软件物料清单）](https://en.wikipedia.org/wiki/Software_bill_of_materials) → [Grype](https://github.com/anchore/grype) 漏洞扫描 → 项目 Wiki 发布与通知。导出脚本会对每个定义了 `assembleAndroidMain` 的子模块建立 `dependsOn`，因此它组装的模块比普通 MR 的 Android 构建更广，后者只组装 `:app-shared`。这套链路最初在内网搭建时的背景与验收过程见 [UgreenHome 共享库 CI：依赖安全扫描与内网构建复盘](../ugreenhome-shared-ci-sca/)。

三个 [SCA（软件成分分析）](https://en.wikipedia.org/wiki/Software_composition_analysis) Job 都配了 `allow_failure: true`。所以流水线总状态显示 `success`（passed with warnings）时，SBOM 导出、扫描和 Wiki 更新可能全都没做成，只有通知消息发出。

> **结论**：判断这类定时流水线是否成功，必须逐一看 export → scan → publish 的 Job 终态与 trace，不能只看 pipeline 总状态。

## 一图看懂：四个阶段分别卡在哪一步

沿着同一条定时链路，把四个阶段的五个步骤对齐排开，`✗` 就是该阶段真正失败的那一步：

```mermaid
flowchart TB
  subgraph P0["① 引入问题前｜12-26 及之前 · 定时全绿"]
    direction LR
    P0A["1 依赖解析<br/>✓ 常规仓库"] --> P0B["2 全模块组装<br/>✓ 无 sample native"] --> P0C["3 NDK 工具链<br/>✓ 不需要"] --> P0D["4 SBOM + Grype<br/>✓ 正常产出"] --> P0E["5 Wiki + 通知<br/>✓ 正常发布"]
  end
  subgraph P1["② 引入问题后｜12-27 流水线 14899 · 第一次红灯"]
    direction LR
    P1A["1 依赖解析<br/>✗ 找不到 kmp-core / kmp-video<br/>:ondevice-sr-adapter:checkAndroidMainAarMetadata"] --> P1B["2 全模块组装<br/>未到达"] --> P1C["3 NDK 工具链<br/>未到达"] --> P1D["4 SBOM + Grype<br/>✗ scan: missing SBOM"] --> P1E["5 Wiki + 通知<br/>△ 空跑：跳过 Wiki，只发通知"]
  end
  subgraph P2["③ 第一次修复 !217 后｜12-28 流水线 14962 · 换一步失败"]
    direction LR
    P2A["1 依赖解析<br/>✓ checkAndroidMainAarMetadata 通过"] --> P2B["2 全模块组装<br/>✓ 进入 :sample:buildSampleEglTimingNative"] --> P2C["3 NDK 工具链<br/>✗ ERROR: Android NDK not found"] --> P2D["4 SBOM + Grype<br/>✗ scan: missing SBOM"] --> P2E["5 Wiki + 通知<br/>△ 空跑：跳过 Wiki，只发通知"]
  end
  subgraph P3["④ 第二次修复 ci !180 + shared !218 后｜12-28 流水线 14970 · 全绿"]
    direction LR
    P3A["1 依赖解析<br/>✓"] --> P3B["2 全模块组装<br/>✓"] --> P3C["3 NDK 工具链<br/>✓ install-ndk.sh 补 amd64 运行时<br/>两个 ABI 的 .so 编出"] --> P3D["4 SBOM + Grype<br/>✓ 665 components"] --> P3E["5 Wiki + 通知<br/>✓ Wiki 更新 + 钉钉 200"]
  end
  P0 --> P1 --> P2 --> P3
  classDef fail fill:#ffe4e4,stroke:#c0392b,stroke-width:2px,color:#7b1d1d
  classDef pass fill:#e6f7ea,stroke:#1e8449,color:#145a32
  classDef skip fill:#f4f4f4,stroke:#999,color:#666
  classDef warn fill:#fff4d6,stroke:#b7950b,color:#7d6608
  class P1A,P1D,P2C,P2D fail
  class P0A,P0B,P0C,P0D,P0E,P2A,P2B,P3A,P3B,P3C,P3D,P3E pass
  class P1B,P1C skip
  class P1E,P2E warn
```

读图要点：

- **两次 `✗` 不在同一步**：12-27 的 14899 卡在步骤 1（私有 Snapshot 依赖解析），`:sample` 的 native 任务根本没被调度到；12-28 的 14962 已经越过步骤 1（`checkAndroidMainAarMetadata` 在 trace 里通过），才在步骤 3 撞上 `ERROR: Android NDK not found`。不是第一次修坏了，而是第一层修通后，Gradle 才继续往前走到第二层。
- **步骤 4、5 是连锁结果，不是新根因**：export 没产出 `kmp-sbom.cdx.json`，所以 `kmp_dependency_scan` 报 `missing SBOM from export job`；`kmp_dependency_publish` 因无报告跳过 Wiki 更新、只发了钉钉通知，Job 终态仍是 `success`。再叠加 `allow_failure: true`，于是三次运行（`success` / `failed` / `success`）在失败当天的流水线总状态都显示为 `success`。

## 问题是怎么引入的

12 月 24 日的提交 `42449b27` 引入 AndroidFrameSRAdapter 与独立双端 sample，其中 `sample/build.gradle.kts` 注册了 `buildSampleEglTimingNative`，并通过任务匹配把它挂到所有 `JniLib` 任务上；`sample/native/egl-timing/build.sh` 直接调用 Android NDK 的 `aarch64-linux-android26-clang` 与 `x86_64-linux-android26-clang` 编译一个 EGL timing 的 JNI 库。

共享库的 develop 直到 12 月 26 日才推进到包含这批改动的提交，12 月 27 日与 28 日的定时扫描成为首次真正组装 sample 的两次运行。而 SCA 使用的 Android SDK 镜像虽然已内网化到 Nexus（10 月 29 日 `6bd0d6a0` 从外部镜像仓转入），镜像里既没有 NDK，也没有设置 `ANDROID_NDK_HOME`。12 月 26 日及之前的定时流水线全绿，是因为当时还没有这个 native 任务。

**为什么 iOS 主工程只用 `app-shared`，SCA 却会组装 sample？** 主工程确实只消费 `app-shared`（`iot/Podfile.lock` 固定二进制 Shared pod），主工程的构建和五条定时任务都不会组装 sample；把 sample 拖进来的是共享库仓自己的定时 SCA。export Job 命令行里的 `SCA_GRADLE_ASSEMBLE_TASKS` 只写了 `:app-shared:assembleAndroidMain`，但 `-I` 注入的 `export-sca-dependencies.gradle.kts` 在 `projectsEvaluated` 里遍历 `root.subprojects`，对每个定义了 `assembleAndroidMain` 的子模块都给 `exportScaDependencyGraph` 加 `dependsOn`，于是 `:sample:assembleAndroidMain` 被隐式拉入；再经 `sample/build.gradle.kts` 的 `JniLib` 任务匹配触发 `buildSampleEglTimingNative`。这样设计是因为 SCA 的合规口径是导出「整个共享库仓库」的依赖清单，不只是主工程实际引用的那部分，而读取解析后的 Maven 坐标必须先完成 Android 组装。

## 第一轮修复（!217）：为什么 12-28 的定时任务又失败了

对应上图的 ②→③，这是两轮修复中的第一轮。12 月 27 日的失败（流水线 14899）并不是 NDK，而是 `:ondevice-sr-adapter:checkAndroidMainAarMetadata` 报 `Could not find io.ondeviceai:kmp-core` / `kmp-video`。根因是接入适配器的 MR 给私有依赖组配置了 Nexus Snapshot 独占仓库（`exclusiveContent`），而 CI 初始化脚本在 `settingsEvaluated` 中调用 `repositories.clear()` 重建仓库列表，把独占规则绑定的原仓库对象移除了；规则仍排除其他仓库，于是 Gradle 根本没向该 Snapshot 仓发请求。

当天的修复 MR !217 在清空前保存原仓库对象、清空后先加回再注册镜像，验证也做得很实：本地 HTTP Maven fixture 的三种情况、从内网仓实际下载原失败版本的两个 POM 和两个 AAR、完整 CI 脚本单测。

> **说明**：!217 没有回退，也没有修错。它的验证只覆盖到「依赖仓库路由」这一层，合入后并没有重跑定时 SCA 的 export → scan → publish 全链路（流水线 14962 的定时触发排在合入之前），于是 12 月 28 日的下一次定时运行越过仓库路由，直接撞上原生构建工具链这一层的 NDK 缺失。

换句话说，两次失败是同一批新模块暴露出的两层独立缺陷：第一层是私有 Snapshot 仓库路由，第二层是 arm64 容器里的 x86_64 NDK 工具链。只修第一层并只验第一层，自然无法让定时任务一次转绿。

## 执行拓扑核对：为什么主工程不用同步

修复过程中两次被问到「主工程要不要同步」「主工程子模块节点没更新，定时任务岂不是还会失败」。把三层拓扑逐层核清后才敢下结论：

```mermaid
flowchart LR
  subgraph host[主工程宿主仓]
    G[develop 子模块 gitlink a04bf250]
    S1[5 条定时任务]
  end
  subgraph shared[共享库仓]
    T[schedule 6: KMP SCA daily]
    H[develop HEAD 87cdedb2]
    P[include.ref 与 SCA_CICD_CI_REF 952b065a]
  end
  subgraph ci[共享 CI 仓]
    M[模板 kmp-sca-template.yml]
  end
  S1 --> G
  T --> H
  H --> P
  P --> M
```

- **CI 模板 pin**：`kmp-sca-template.yml` 的 `include.ref` 与 `SCA_CICD_CI_REF` 在共享库仓两处指向同一个 commit；主工程没有 include 这个模板，也没有 SCA 相关变量。
- **定时任务 checkout ref**：失败的 SCA 属于共享库仓自己的 schedule 6（`KMP SCA daily`，develop，`SCA_PIPELINE=1`），checkout 共享库仓 develop HEAD，不经过主工程子模块 gitlink。
- **子模块 gitlink**：主工程 develop 的 gitlink 停在 `a04bf250`（12 月 24 日），确实没有跟到共享库 develop HEAD `87cdedb2`；但 `a04bf250` 下连 `sample/native/egl-timing/build.sh` 都不存在，主工程 Podfile.lock 也固定使用二进制 Shared pod，不执行 SCA 的导出脚本。

主工程五条定时任务逐条核对如下：

| Schedule | 触发 | checkout ref | 子模块依赖 | 最近一次运行 |
|---|---|---|---|---|
| runner-disk-doctor | 每周日 05:10，已停用 | ci/runner-maint | 无，仅 runner 磁盘巡检 | 14961 success |
| runner-cleanup | 每日 04:00 | ci/runner-maint | 无，`GIT_SUBMODULE_STRATEGY: none` | 14961 success |
| ios dead-code scan | 每周日 02:00 | develop | `scan_dead_code_daily` 继承 `.ios_build`，依赖 gitlink；`publish_dead_code_wiki` 不依赖 | 14896 success |
| ios simulator UI tests | 每日 03:00 | develop | `simulator_ui_tests` 开 `UI_TESTS=1`，依赖 gitlink 与嵌套子模块 | 14960 success |
| ios build performance | 每日 06:00 | develop | `build_performance` 编译宿主 App，依赖 gitlink | 14963 success |

三条 develop 线确实依赖主工程 gitlink，但它们都不跑 `export-sca-dependencies.gradle.kts`，不会触发 `:sample:buildSampleEglTimingNative`；另外三条不是 SCA 链路。因此两轮修复都不需要改动主工程，也不需要为修 SCA 单独推进主工程 gitlink。

## 第二轮修复（ci !180 + shared !218/!219）：补齐 Android NDK 并验证闭环

对应上图的 ③→④，针对 12 月 28 日流水线 14962 暴露的 NDK 缺口。

**先本地实验，再上传不可逆制品。** 内网制品仓上传后无法删除，且历史组件堆积会触发社区版容量上限，所以没有直接拿线上试传。

本地验证分两步。第一步用本机 NDK 28.2.13676358 跑 `build.sh`，显式设 `ANDROID_NDK_HOME` 与放到 `ANDROID_HOME/ndk/` 下自动发现两种方式都产出 `arm64-v8a` 与 `x86_64` 两个 `.so`，但这一步用的是 macOS 的 `darwin-x86_64` 工具链，还不足以证明 CI 的 arm64 容器能跑。

第二步下载官方 Linux NDK 包，在 Ubuntu 24.04 arm64 容器（等价 CI 镜像）里实测，连续暴露两个坑：

1. 官方 NDK 只有 `linux-x86_64` host 工具链，其 `clang` 是动态链接的 x86_64 ELF。arm64 容器缺少 `/lib64/ld-linux-x86-64.so.2`，先报 `qemu-x86_64: Could not open '/lib64/ld-linux-x86-64.so.2'`；补 `libc6:amd64` 后又报 `libz.so.1` 缺失。给原 arm64 apt 源限定 `Architectures: arm64`，另加 amd64 源安装 `libc6:amd64 zlib1g:amd64 libstdc++6:amd64 libgcc-s1:amd64` 后编译通过。
2. 用 Python 标准库 `zipfile` 解压会丢符号链接与可执行位：`clang` 的 zip 元数据是 `0o120777` 符号链接、`clang-19` 是 `0o100755`，解压后变成 0644 普通文件，必然 `Permission denied`。改用 `unzip` 后恢复正常。

**带版本路径内网化与配置传播。** 把 `android-ndk-r28c-linux.zip`（28.2.13676358，722261334 字节，sha256 `dfb20d396df28ca02a8c708314b814a4d961dc9074f9a161932746f815aa552f`）连同 `.sha256` sidecar 传到内网制品仓的 `tools/android-ndk/28.2.13676358/` 版本路径下。共享 CI 仓新增 manifest 与 `install-ndk.sh`（照 Grype 内网镜像范式：从内网下载、sha256 校验、按需补 amd64 运行时、`unzip` 解压、`source` 到 CI shell 导出 `ANDROID_NDK_HOME`、已解压目录幂等复用），在 export Job 的 `before_script` 里调用，通过 MR !180 合入 main，再由共享库仓 MR !218（develop）与 !219（release/1.12.0）把两处 pin 更新到对应 commit。

**真实定时流水线收口。** 用定时任务重放触发流水线 14970（develop，sha `87cdedb2`），四个 Job 全绿：export 605s、scan 105s、publish 8s、semgrep-sast 44s。trace 里完整留下 `install-ndk: provisioning amd64 runtime libraries` → `ANDROID_NDK_HOME=.../28.2.13676358/android-ndk-r28c` → `Built .../arm64-v8a/libsample_egl_timing.so` 与 `x86_64/...` → `23290 entries` → `665 components → kmp-sbom.cdx.json` → Wiki 更新与通知 HTTP 200。

## 边界与证据

- 本次容器实验用 Docker Desktop 的 arm64 Linux 容器模拟 CI 镜像；访问内网制品仓需要为测试容器注入代理，CI 真实 runner 的网络路径与此不同。
- 静态链接的 x86_64 ELF 可能在 arm64 容器内直接可执行，不能用它推断动态链接的 clang 也能跑；必须用真实工具链完成一次编译。
- 完整 `linux-x86_64` NDK zip 的端到端验证（真实内网下载、sha256、补 amd64 运行时、解压、编译两个 ABI）已在本地容器跑通，并在真实定时流水线 14970 上复现成功。
- release/1.11.0 分支仍使用旧模板 pin，用户明确暂不同步；该分支不在本次修复范围。
- **为什么不收窄 SCA 的组装范围**：因为全仓库依赖导出是合规口径，本次没有把 `exportScaDependencyGraph` 的 `dependsOn` 收窄到 `:app-shared`，也没有排除 sample 的 native 任务，而是补齐 NDK 让全链路跑通。日后把超分能力正式导出、不再由 `sample` 的 EGL timing native 编译承载时，这套 `install-ndk.sh`、NDK 制品与 arm64 容器补 amd64 运行时的兼容处理就没有存在必要，可以一并撤掉，无需继续维护。

## 经验教训

- **按层验证而不是按提交验证**：改动 CI 初始化脚本后，只验仓库路由会漏掉下一层原生工具链缺口；门禁类定时任务修复后，应重跑 export → scan → publish 全链路再宣布闭环。
- **警惕 `allow_failure` 的绿色假象**：总状态 success 不代表产物生成或报告发布，SCA 这类定时流水线要把三个 Job 的终态和关键日志作为验收标准。
- **跨仓同步先画执行拓扑**：区分 CI 模板 pin、定时任务 checkout ref、宿主子模块 gitlink 三层，逐层给出取证值，再回答「某处不用改」。
- **不可逆制品先本地实跑**：上传前在等价容器里把下载、校验、解压、编译整条链路跑通，避免把大包传到无法删除的制品仓后才发现跑不起来。
