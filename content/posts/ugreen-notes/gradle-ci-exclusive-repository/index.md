---
title: "Gradle CI 重建仓库列表时如何保留 exclusiveContent"
description: "定时依赖扫描报找不到依赖，私有 Maven 仓却能正常返回对应制品。CI 初始化脚本清空仓库列表时移除了独占仓库，重新注册原仓库对象后，Gradle 恢复了依赖解析。"
date: 2026-12-27T06:39:11+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "Gradle", "CI/CD", "依赖", "SCA", "原创"]
---

项目在 `settings.gradle.kts` 里为私有依赖组指定 Snapshot 仓。定时依赖扫描首次组装新接入的 Android 子模块时，报 `Could not find`，但直接请求同一版本的 POM、Gradle 模块元数据和 AAR 都返回了 HTTP 200。

## 成因

Gradle 的 `exclusiveContent` 把依赖组绑定到声明时注册的仓库对象。CI 初始化脚本在 `settingsEvaluated` 中调用 `repositories.clear()`，再注册镜像。原 Snapshot 仓被移除后，独占规则仍会把该组排除在其他仓库之外。因此 Gradle 在报错前没有向 Maven 仓发请求。

## 恢复与验证

在 CI 脚本清空列表前取出独占仓库对象，清空后先把同一个对象加回，再注册镜像。修复沿用既有的组过滤条件。

用 Gradle 9.4.1 和本地 HTTP Maven fixture 验证了三种情况。直接用项目仓库解析成功，加载原 CI 脚本后解析失败且服务端收到零次请求，加回原仓库对象后重新下载到 POM 和制品。回归测试同时检查普通镜像没有收到这个依赖组的请求。

## 边界

普通 MR 只组装应用依赖的模块。这个扫描任务会组装每个有 `assembleAndroidMain` 任务的子模块，所以只在示例中引用的适配器也会参与扫描。定位时先对照实际 Gradle 任务图，再核对仓库请求。局部解析验证覆盖仓库路由，完整验收还需要看到组件清单生成、扫描完成和报告发布。
