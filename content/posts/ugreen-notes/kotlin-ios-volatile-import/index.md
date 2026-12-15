---
title: "Kotlin iOS 编译报未解析的 Volatile：commonMain 注解也需要显式导入"
description: "Shared iOS 发布在 Kotlin 编译阶段因 @Volatile 未解析而失败。定位到 commonMain 文件缺少 kotlin.concurrent.Volatile 导入，补齐后分别强制编译模拟器与真机目标，避免把失败的 RC 当成可用版本。"
date: 2026-12-15T18:34:46+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "故障", "构建", "KotlinMultiplatform"]
---

Shared iOS RC 的发布流水线进入 Kotlin 编译后，模拟器与真机目标都在同一个 commonMain 文件停止。错误看起来像注解不受当前编译器支持，实际问题落在文件导入上。

## 现象

RC 构建在编译 `ugiot-appsdk` 时报告 `Unresolved reference: Volatile`，位置是 `UGIotManagedSubscription.kt` 中的 `@Volatile`。模拟器与真机 slice 都遇到相同错误，Specs 发布阶段因此没有运行。

## 已验证成因

该 commonMain 文件使用了 `@Volatile`，但没有导入注解所属的 `kotlin.concurrent` 包。Kotlin 源码不会因为注解写在 commonMain 中而自动导入它。

## 有效恢复

在文件导入区补上：

```kotlin
import kotlin.concurrent.Volatile
```

随后在仓库锁定的 Ruby 环境和项目 JDK 下，强制重跑两个 iOS 编译目标：

```bash
./gradlew :ugiot-appsdk:compileKotlinIosSimulatorArm64 \
  :ugiot-appsdk:compileKotlinIosArm64 \
  -Pugreen.enableIos=true --rerun-tasks
```

本次两个目标均以 `BUILD SUCCESSFUL` 结束。构建还输出了一条 Xcode 与 Kotlin Gradle Plugin 的兼容性提示；它与 `Volatile` 未解析错误是两条不同信息，不能把提示当作此次编译失败的根因。

## 边界

编译目标通过只证明这次源代码可被对应 Kotlin/Native target 编译，不代表整套 Shared 测试、XCFramework 发布或宿主消费已经通过。修复应先进入目标集成分支并通过对应 MR pipeline，再创建新的 iOS RC。已失败的 RC tag 不应覆盖或复用。

## 证据

- RC30 发布日志在 `UGIotManagedSubscription.kt` 的 `@Volatile` 行报告 `Unresolved reference: Volatile`，真机与模拟器编译均停止。
- 仅添加 `import kotlin.concurrent.Volatile` 后，`:ugiot-appsdk:compileKotlinIosSimulatorArm64` 与 `:ugiot-appsdk:compileKotlinIosArm64` 在 `--rerun-tasks` 下均通过。
