---
title: "Shared KMP worktree 的 iOS 测试先确认 JDK 与 Gradle 项目名"
description: "Shared worktree 的 iOS 测试要解析宿主 JDK，并按 Gradle 项目名选任务；目录映射不直观时，命令会在测试前退出。通过版本输出和 JUnit 计数核实 JVM 与测试结果。"
date: 2026-12-15T15:12:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["KotlinMultiplatform", "Gradle", "构建", "踩坑", "原创"]
---

在独立 checkout 里运行 Shared 的 iOS 测试时，Gradle Wrapper 需要 Java 启动环境，但 Shared worktree 不一定带有宿主仓库的本地工具链目录。即使补上 JDK，按文件夹层级猜 Gradle 项目路径也可能在测试开始前失败；这两类问题要分别检查。

## 现象

第一次执行目标测试时，系统 `java` 入口报告找不到 Java Runtime，Gradle 尚未启动。设置宿主仓库的受管 JDK 后，Wrapper 能启动，但把磁盘目录 `core/core-net` 拼成 `:core:core-net` 会因根项目中 `core` 名称有歧义而拒绝任务选择，测试仍没有开始。

这两种启动失败都不能当作测试失败或通过；需要先让目标任务真实执行。

## 已验证成因

独立 Shared worktree 位于宿主仓库之外，所以看不到宿主 checkout 的 `.toolchains`。宿主仓库已有受管 JDK；从宿主根目录通过维护脚本解析并传给 Shared Wrapper，可以使用该工具链而不改全局 `PATH` 或 shell 配置。

Gradle 项目路径由 `settings.gradle.kts` 中的项目包含关系决定，不保证和磁盘目录层级相同。本次 checkout 的 `core/core-net` 在 Gradle 中注册为 `:core-net`。此外，Wrapper Launcher 与 Gradle Daemon 可使用不同 JDK：`./gradlew --version` 显示 Launcher 使用 JDK 17，Daemon 按仓库 criteria 使用 JDK 21。

## 有效恢复

先从宿主根目录取得受管 JDK，再将其作为单次命令的 `JAVA_HOME` 传给 Shared Wrapper。确认版本输出中的 Launcher 与 Daemon 后，按 Gradle 项目名运行定向测试：

```bash
JAVA_HOME="<宿主仓库>/.toolchains/jdk/<managed-jdk>/Contents/Home" \
  ./gradlew --version

JAVA_HOME="<宿主仓库>/.toolchains/jdk/<managed-jdk>/Contents/Home" \
  ./gradlew :core-net:iosSimulatorArm64Test \
  -Pugreen.enableIos=true --no-daemon --console=plain --rerun-tasks
```

`--rerun-tasks` 让本次验证重新编译并执行测试，而不是只读取已有的 Gradle up-to-date 结果。完成后检查 `build/test-results/iosSimulatorArm64Test/TEST-*.xml` 的测试、失败、错误与跳过计数，并核对目标测试类自身的计数。

## 边界

受管 JDK 的位置取决于宿主 checkout 与本机工具链配置；不要把该路径写死进 Shared worktree，也不要在缺少 Java 时直接安装或修改全局环境。不同 Shared checkout 的项目名和测试任务可能变化，始终检查该 checkout 的 `settings.gradle.kts` 和可用任务。一次命令退出为零仍不足以证明目标测试运行过，必须确认报告中有预期测试数量。

## 证据

2026 年 12 月 15 日，在 Shared 独立 worktree 中使用宿主仓库受管 JDK 后，`./gradlew --version` 显示 Launcher 为 JDK 17.0.20.1、Daemon 为 JDK 21。执行 `:core-net:iosSimulatorArm64Test -Pugreen.enableIos=true --no-daemon --console=plain --rerun-tasks` 成功；JUnit XML 合计 39 项，0 失败、0 错误、0 跳过，其中新增下载测试 5 项全部通过。此前缺少 Java 与错误项目路径的命令均在测试任务启动前退出。

## 经验教训

先从宿主仓库解析受管 JDK，再从 Shared 的 Gradle 配置确认项目路径。最后以真实任务退出状态和 XML 报告计数共同确认测试已执行，不能把命令启动成功、任务匹配失败或 up-to-date 输出混为一谈。
