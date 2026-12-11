---
title: "JAVA_HOME 设为 17，任务里还是 21：分清 Gradle 的三个 JVM 与缓存目录"
description: "设了 JAVA_HOME=17 任务里仍是 21：执行 JVM 由 daemon criteria 决定。用最小探针任务核对 Launcher、Daemon、任务内 JVM 与缓存目录。"
date: 2026-11-23T14:21:20+08:00
draft: false
categories: ["绿联工作笔记"]
tags: ["Gradle", "构建", "踩坑", "JDK", "原创"]
---

CI 上把 `JAVA_HOME` 指到 JDK 17，任务里打印出来的 `java.version` 还是 21。这类偏差通常不是环境变量没生效，而是「启动 Wrapper 的 JVM」「跑构建的 JVM」「任务里读到的 JVM」本来就不是同一个。用一条不需要任何插件的探针任务，可以把这三层和缓存目录一次问清楚。

## 现象：设了 17，跑出来 21

给 Gradle Wrapper 设置 `JAVA_HOME` 指向 JDK 17，并显式设置 `GRADLE_USER_HOME`。依赖和日志确实落在预期缓存目录，任务内读取的 Java 版本却是 21。

容易被忽略的一点：把这些设置搬到只复制 Wrapper 的最小工程里，结果就正常了。原工程还有别的配置在影响选择。

## 成因：daemon criteria 决定执行 JVM

原工程提交了 `gradle/gradle-daemon-jvm.properties`，其中 `toolchainVersion=21`。Gradle 9.4.1 按这份 criteria 选择执行构建的 JVM，环境变量只是候选之一。

于是同一次构建里至少有四个独立观测值：启动 Wrapper 的 Java（Launcher JVM）、执行构建的 Java（Daemon JVM）、任务内读到的 Java，以及缓存目录——它由 `GRADLE_USER_HOME` 或 `gradle.user.home` 决定落在哪里。

## 探针：用一条任务问清四件事

在临时工程的 `build.gradle` 里注册一个不依赖任何插件的任务，把任务进程里的取值打出来：

```groovy
tasks.register('probeRuntime') {
    doLast {
        println("java.version=" + System.getProperty('java.version'))
        println("java.home=" + System.getProperty('java.home'))
        println("gradle.user.home=" + gradle.gradleUserHomeDir)
    }
}
```

入口那一层先用 `./gradlew --version` 看：它会分别给出 Launcher JVM 和 Daemon JVM。任务那一层再用下面的命令核对，`--no-daemon` 让这次的守护进程只服务本次构建，避免复用旧进程读到上一轮的环境：

```bash
./gradlew --offline --no-daemon -q probeRuntime
```

离线运行需要预先缓存 Wrapper 分发包，并准备符合 criteria 的 JDK。复现时要把项目锁定的 Wrapper 和 daemon criteria 一起复制过去：只复制 Wrapper 的最小工程会漏掉 criteria，反而得出「设置生效了」的结论，这正是我们第一次踩到的偏差。

在 macOS 上带原 criteria 做离线复测，四项取值是这样：

- Launcher JVM：17
- Daemon JVM：21
- 任务内 `java.version`：21
- Gradle User Home：显式指定的目录

比较两个入口时，两端都记录这四项，再决定要不要换 JDK，而不是反复调 `JAVA_HOME` 试。

## 边界：探针只覆盖 Gradle 运行时

这个探针只验证 Gradle 构建运行时。Android Studio 的 Sync 要单独触发并取证；编译器 toolchain 也要按具体编译任务核对——Java 编译任务用的 toolchain 与 daemon 的 JVM 是两件事。

### IDE 已运行时，`GRADLE_USER_HOME` 不会切换

- **现象**：启动脚本里设置了 `GRADLE_USER_HOME`，再请求系统用 Android Studio 打开项目。如果 IDE 已经运行，下一次 Sync 仍可能用旧缓存目录。
- **成因**：环境变量只在进程启动时确定，复用已有 IDE 进程不会重新注入。Android Studio 2026.2.2 把项目的 Gradle User Home 存进内部 `$CACHE_FILE$` 的 `GradleLocalSettings`；执行时优先读项目设置，未设置才依次回退到 JVM 属性 `gradle.user.home`、环境变量 `GRADLE_USER_HOME` 和 `~/.gradle`。这个内部缓存没有可供仓库脚本依赖的热重载契约。
- **恢复**：在当前窗口进入 **Settings → Build, Execution, Deployment → Build Tools → Gradle**，填写 **Gradle User Home** 后 Apply，再执行一次新的 **Sync Project with Gradle Files**。Apply 更新的是项目的内存设置，新的 Sync 才会重新计算 execution 参数；已经跑起来的 Sync 或任务不会中途换目录。
- **验收**：设置页显示目标路径只证明配置写进去了。要从 IDE 发起新的 Sync，再到目标目录里检查本次 daemon 日志或新建的缓存痕迹。终端探针、脚本输出和设置页截图都不能替代 IDE Sync 的证据。外部脚本直接修改 `cache-state.xml` 属于依赖内部实现，不能当稳定方案。
- **证据**：对已安装 Android Studio 2026.2.2 的 Gradle 插件做字节码检查，确认 `GradleLocalSettings.myGradleUserHome` 是项目级设置，且 Gradle task 启动时会清理对应的 build-layout 参数缓存。

## 小结

要判断一次构建用的是哪个 JDK，先确认问的是哪一层：Launcher、Daemon、任务内，还是 IDE 自己的 execution 参数。四者各有独立来源，用环境变量去统一，往往只统一了第一层。

探针任务的价值不在命令本身，而在于把每层的实际取值写进日志。设置页显示什么、环境变量写了什么，都只能说明意图，说明不了这一次构建真正用了什么。