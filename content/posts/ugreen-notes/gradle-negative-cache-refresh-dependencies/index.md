---
title: "curl 返回 200 但 Gradle 报 Could not find：本地负缓存要用 --refresh-dependencies 破"
date: 2026-12-17T11:38:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["Gradle", "依赖", "构建", "踩坑", "KotlinMultiplatform"]
---

## 现象

Kotlin 语言服务导入 KMP 子模块时，Gradle 报 `Could not find navigation-compose-iossimulatorarm64-2.10.0-beta01-metadata.jar`，`Searched in` 只列了一个镜像仓库地址。但同一个 URL 用 curl 请求返回 **200**，下载到的是合法的 zip（内含 `.klib` 与 module 元数据）。重新打开窗口、重新导入仍然失败，看似"依赖真的不存在"。

## 已验证成因

Gradle 会在本地缓存中记住 artifact 的**否定解析结果**（not-found），一段时间或直到强制刷新前不再向远端复核。本例中：

- 首次解析时该 beta 构件在镜像侧尚未同步完成，Gradle 缓存了"此 URL 无此 artifact"的结论。
- 后来镜像补齐、curl 已能取到 200，但 Gradle 仍用本地负结果，继续报 `Could not find`。
- 缓存目录里该 module 只有 `.module`/`.pom`/`.klib`，没有 `-metadata.jar`，正是负缓存未刷新的佐证。

这与"仓库锁定（POM 命中某 repo 后不再回退其它 repo）"是**不同**的机制：锁定的 `Searched in` 同样只有一条，但那是配置决定的固定仓库；本例的"只有一条"是因为否定结果已被缓存，根本没有真正去问远端。不要看到单条 `Searched in` 就一律归因于仓库锁定。

## 有效恢复

对触发失败的解析任务加 `--refresh-dependencies` 强制重新查询远端：

```
./gradlew :core-navigation:transformNativeMainCInteropDependenciesMetadata --refresh-dependencies
```

实测：不加该参数稳定失败，`--refresh-dependencies` 后 BUILD SUCCESSFUL，三个 `-metadata.jar` 落盘；随后**去掉参数**再跑一次为 UP-TO-DATE / BUILD SUCCESSFUL，说明自愈且可保持。IDE 侧对应地 Reload Window 重新导入即可。

## 边界

- `--refresh-dependencies` 会重新校验所有依赖，耗时较长（本例约 2 分钟），是一次性代价，不是常规构建参数。
- 若刷新后仍稳定失败，才回到"远端确实缺件"或"仓库锁定"的排查路径：curl 比对各已配仓库的 pom+jar，确认 artifact 的真实发布源。
- 此结论针对"curl 200 + Gradle 404"这一组合；若 curl 也是 404，则是真缺件或仓库未同步，不属于负缓存。
- 命令行任务名与 IDE 注入的任务名可能不同（如 IDE 的 `*ForIde` 后缀任务在命令行不存在），验证时取命令行实际存在的对应任务，本例用 `transformNativeMainCInteropDependenciesMetadata`。

## 证据

同一任务：默认参数连续两次 `Could not find ...-metadata.jar`（Searched in 单条 aliyun central）；curl 该 URL = 200、zip 内含 klib；`--refresh-dependencies` 后 BUILD SUCCESSFUL；再次默认参数 UP-TO-DATE 通过；缓存目录中三个 module 各自出现一个 `-metadata.jar`。全过程中未改动仓库配置、init 脚本、JDK 或依赖版本。
