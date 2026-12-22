---
title: "GitLab rules:changes 尾部 /** 漏匹配嵌套源码：编译门禁形同虚设"
date: 2026-12-22T12:27:45+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "GitLab", "CI/CD", "构建", "原创"]
description: "KMP 仓库的编译门禁用 '**/src/commonMain/**' 做 rules:changes，改动全在嵌套源码目录时不触发任何编译 job，pipeline 却显示成功。记录尾部 /** 在 Ruby FNM_PATHNAME 下只匹配直接子项的语义、如何取证与修复，以及测试为何没暴露。"
---

改了源码却没有任何编译 job 被创建，流水线照样显示成功——这类"假绿灯"比编译失败更危险。一次排查发现，问题不在 GitLab 没触发流水线，而在 `rules:changes` 的路径 glob 少写了一层。

## 现象

某 KMP 共享仓的 MR 改了 `feature-playback` 模块下 8 个 `commonMain` 和 2 个 `commonTest` 的 Kotlin 文件。对应 pipeline 正常创建并在两分多钟后显示成功，job 列表里却只有 detekt、SAST、AI 评审、复杂度汇总这类轻量检查，外加三个 `when: manual` 的性能 profile job。真正承担编译验证的两个 job（`verify-android-main`、`verify-ios-xcframework`）根本没被创建。

横向对比发现规律：改了 `build.gradle.kts` 的 MR 会创建编译 job，只改 KMP 源码 `.kt` 的 MR 不会。查项目最近的 job 列表，这两个编译 job 从未在任何 pipeline 里出现过。

## 已验证成因

两个编译 job 的 `rules:changes` 用 YAML anchor 定义路径白名单，源码目录条目写成 `'**/src/<sourceSet>/**'`。GitLab 的 `changes` 用 Ruby `File.fnmatch?` 匹配；该仓库的路由测试明确声明旗标是 `FNM_PATHNAME | FNM_DOTMATCH | FNM_EXTGLOB`。

在这个语义下，`**/src/commonMain/**` 的尾部 `/**` 只匹配 `commonMain` 目录下的**直接子项**，匹配不到需要再跨一层目录的嵌套文件。用真实的 MR diff 跑 Ruby 复现：

| 路径 | `**/src/commonMain/**` | `**/src/commonMain/**/*` |
| --- | --- | --- |
| `.../src/commonMain/Login.kt`（直接子文件） | true | true |
| `.../src/commonMain/kotlin/com/.../Foo.kt`（嵌套源码） | false | true |
| `.../src/commonMain/composeResources/values/strings.xml`（嵌套资源） | false | true |

该 MR 的 10 个文件全在 `commonMain/kotlin/com/...` 这类嵌套路径下，旧 glob 命中 0/10，编译 job 自然不创建。而 detekt 的规则写的是 `**/*.kt`，10/10 命中——这正好解释了为什么轻量检查跑了、编译没跑。

测试之所以没暴露：路由单元测试用的是直接子文件 `Login.kt`，旧 glob 恰好能匹配，于是全绿。

## 有效恢复

把白名单里所有源码目录 glob 的尾部 `/**` 补成 `/**/*`。该仓库共 10 处，覆盖 `commonMain`、`nativeMain`、`androidMain`、`androidUnitTest`、`androidInstrumentedTest`、`iosMain`、`iosArm64Main`、`iosSimulatorArm64Main`。

选择 `/**/*` 而不是 `/**/*.kt`：白名单的本意是覆盖整个 source set，包含 cinterop 的 `.h`、Compose 的 `composeResources` 等非 Kotlin 构建输入；缩窄成 `*.kt` 会漏掉这些同样影响编译的文件。

同步更新 CI 合约测试：把断言里写死的旧 glob 字面值改成新值，并新增嵌套路径的路由用例，分别覆盖深层 Kotlin、平台专属源集、iOS 架构专属源集、非 `.kt` 资源。这样测试才真正锁住修复。

## 边界

- "编译 job 被创建"和"测试源码被编译"是两件事。这两个 job 执行的是 `assembleAndroidMain` 和 XCFramework 构建，不消费 `commonTest`；为了触发编译而把 `commonTest` 加进白名单，只会增加双端构建负载，不能据此认定测试代码被编译。要验证测试源码应另设消费测试 source set 的 Gradle 任务。
- 修复 MR 本身只改 CI 配置和脚本测试，会命中 `release_ci_infra_changes → when: never`，按设计它自己的 pipeline 不会跑这两个编译门禁。不能用修复 MR 自己的 pipeline 判断修复失败，要在合入后用只改嵌套源码的 MR 验证。
- `sample/src/**/*`、`gradle/**/*`、`scripts/ci/**/*` 这类本来就带 `/**/*` 的递归 glob 不受影响，无需改。
- 普通 `hugo` 构建应排除本文草稿；索引纳入草稿，commit 后检索可命中。

## 证据

- 用 MR 真实 diff（10 个文件）跑 Ruby `File.fnmatch?`（测试同款三旗标）：旧 glob 0/10、新 glob 10/10、`**/*.kt` 10/10。
- 改后 `scripts/tests` 全套单测通过（release 分支 35 项相关 + 全套，develop 分支 171 项，`OK (skipped=10)`）。
- `git diff --check` 干净；CI Lint 报 `✓ CI/CD YAML is valid!`。
- 修复发到 release 与 develop 两条分支；远端回读确认源分支各 10 处 glob 已改、无旧写法残留。
- 排查中踩过一个取证坑：用 `[a-zA-Z]+` 的正则统计 glob 会漏掉 `iosArm64Main` 这类含数字的源集名，一度以为只有 8 处、漏改 2 处，改用 `[a-zA-Z0-9]+` 才数全。
