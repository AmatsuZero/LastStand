---
title: "Xcode 模拟器 Debug App 资源统计避开主程序 debug dylib"
date: 2026-12-02T19:34:33+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "CI/CD", "macOS", "构建"]
---

## 现象

复用宿主单测构建的 `Debug / iphonesimulator / arm64` App 做 CI 资源预检时，APPAnalyze 的资源清单出现了数百 MB 的 `<App>.debug.dylib`。

## 已验证成因

Debug 构建把主程序代码放入 App 根目录的 `<App>.debug.dylib`。该文件是 Mach-O，实际采集的 APPAnalyze JSON 把这个路径列在资源文件中，直接读取资源总量会把它重复归到资源预算。

## 有效恢复

从已有的模拟器 App 直接枚举资源，按 Mach-O 文件头排除代码，并跳过 Debug 专用依赖、签名文件和 XCTest bundle。按 bundle 路径记录文件大小，用 `assetutil --info` 展开编译后的 `Assets.car`。文件大小计入总量，图片 rendition 用于定位具体增长。

## 边界

模拟器构建可比较同一 Xcode build、Simulator SDK build 和架构下的包内资源趋势。签名 IPA 的正式包体积继续从归档产物测量。基线缺失或构建口径变化时只报告当前量，图片展开失败时报告缺失范围。

## 证据

在 Xcode 27.2 的一份 arm64 模拟器产物上，`<App>.debug.dylib` 为 409,618,768 B。资源专用采集器约 1 秒完成，记录 220,119,601 B、6 个 catalog、2,612 个图片名称，无 catalog 展开错误。回放相同快照无增量，注入一个新增视频和一个 catalog 图片条目后均被识别。
