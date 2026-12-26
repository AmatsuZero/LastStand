---
title: "iOS 扩展链接失败：KMP 测试源 Pod 漏声明原生依赖"
description: "宿主 App 已经安装原生 SDK，通知和 Siri 扩展却在模拟器链接时缺少 C 符号。比较生产与测试生成的 Podspec，补齐传递依赖，再用扩展实际产物验证符号是否进入链接结果。"
date: 2026-12-26T18:36:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "故障", "构建", "CI/CD", "CocoaPods", "KotlinMultiplatform", "原创"]
---

一次定时模拟器作业没有进入 UI 测试，先在通知扩展的 Debug 动态库链接处失败。宿主 App 已经安装提供缺失函数的 SDK，问题却出在测试模式生成的 CocoaPods 依赖图。

## 现象

链接器对同一组 C API 报 `Undefined symbols for architecture arm64`。用 `nm` 检查下载的原生 SDK，所需符号均已存在于 arm64 模拟器 slice；因此不能仅凭报错把它判为 SDK 缺 slice。对照另一个常见故障：缺 slice 往往更早表现为 [模块导入失败](../kmp-ios-rc-publish-retro/)。

## 已验证成因

生产共享模块在 Podspec 里声明了原生 SDK，而 UI 测试使用另一个 KMP 模块生成同名 source Pod。该测试镜像漏了 `spec.dependency`。主 App target 在 Podfile 里直接声明 SDK，但独立扩展只传递依赖共享 Pod；主 App target 的链接参数不会替代扩展自己的参数。

## 有效恢复

长期应让两个发布入口声明一致；宿主暂不能升级 Shared 时，也可在现有生成后预处理里，仅对测试源 Pod 补一条缺失声明。宿主约束版本，补丁不另钉版本，也不覆盖已有声明。用回归锁定缺失补齐、重复执行、已有声明及普通源码模式四种行为。不要手改会被重新生成的 Podspec 或发布锁文件。

## 证据与边界

- 先检查安装后 Podspec，再检查两个扩展对应配置下的 `OTHER_LDFLAGS`。安装成功只能证明依赖解析，不等于真的链接。
- 使用 arm64 模拟器目标构建。两个扩展都产生了真实 Debug 动态库，并用 `nm` 逐项对照：原报错的 17 个符号在两份产物中均有定义。
- 两个扩展链接成功不代表完整 App 构建成功。宿主随后仍可能因共享 API 不匹配而无法编译；也不能把构建失败后的空 JUnit 当作测试通过。启动采样与 UI 用例仍需在同一条实际模拟器作业中验证。

## 小结

排查顺序是「SDK 对应 slice 是否定义该符号 → 失败 target 的生成态依赖图是否包含 SDK → 实际扩展产物是否链接进该符号」。不要从主 App 的 Podfile 或整个 pipeline 的状态反推某个扩展已经通过。
