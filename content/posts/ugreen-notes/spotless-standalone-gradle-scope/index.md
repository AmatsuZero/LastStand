---
title: "独立 Spotless 构建绿了，却没扫到仓库源码"
description: "把 Kotlin 检查拆成独立 Gradle 构建后，Spotless 可能因项目目录不对而漏扫源码。将检查子项目映射到仓库根目录，再用故意违规的文件验证覆盖范围。"
date: 2026-12-27T08:24:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "Gradle", "CI/CD", "KotlinMultiplatform", "原创"]
---

只查 Kotlin 格式时，可以省掉 Android SDK 的准备过程。把检查拆出去之后，要确认独立构建的目录边界仍然覆盖原仓库的 Kotlin 源码与构建脚本。

## 现象

为了让 Kotlin lint 不依赖 Android SDK，将 Spotless 放进仓库子目录里的独立 Gradle 构建。直接从子目录引用上层源码，Spotless 会拒绝项目目录之外的文件。只重映射根项目的目录时，命令还能返回成功，但实际范围仍然只在 lint 构建目录内。

## 已验证成因

Gradle 启动构建的位置和 Spotless 用来约束目标文件的项目目录是两个边界。独立构建能隔离 Android 插件的配置过程，但如果应用 Spotless 的 Gradle 项目仍以 lint 子目录为根，源码路径就可能落在边界之外。“BUILD SUCCESSFUL”不能证明目标文件进入任务。

## 有效恢复

由独立构建的 `settings.gradle.kts` 声明一个专门的子项目。把该子项目的 `projectDir` 映射到源码仓库根目录，把 `buildFileName` 指向独立构建中的脚本。在这个子项目里应用 Spotless，显式按仓库根目录声明 Kotlin 和 Gradle 脚本的文件范围。这样原构建的版权检查仍可独立保留。

## 边界和证据

验证使用 Gradle 9.4.1、Spotless 8.1.0、ktlint 1.7.1。在两个不同的源码基线上实跑，不需要设置 Android SDK 路径。分别向一个 Demo Kotlin 文件和一个 Gradle 脚本注入行尾空格，两种 Spotless 检查都失败并点名文件；移除后恢复通过。这个探针验证了两类文件进入任务，不代表 ktlint 已启用全部规则。

## 经验教训

迁移 lint 时，除了验证正常代码能通过，还要在实际要覆盖的目录里故意放入一处违规，确认任务会失败并指向这个文件。
