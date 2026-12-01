---
title: "KMP synthetic Pod 安装失败：宿主脚本搬迁后，子模块仍调用旧路径"
date: 2026-12-01T15:54:31+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "构建", "CocoaPods", "KotlinMultiplatform", "Xcode"]
---

## 现象

iOS 宿主切到 KMP 源码调试后，Xcode 在 `:core-udc:podInstallSyntheticIos` 停止。Gradle 反复打印同一个 CocoaPods 包装脚本退出码。展开第一段 `What went wrong`，可以看到 Ruby、Bundler 和 CocoaPods 的版本都已正确输出，接下来才出现“找不到 podspec 补丁脚本”。

## 已验证成因

宿主将 `patch-shared-source-podspec.rb` 原样移入 `cocoapods/`。宿主自己的安装预检也改用了新路径，因此预检仍能生成并修补 Podspec。等到 Xcode 调用 Gradle，子模块的 `bundled-pod.sh` 会在 synthetic Pod 安装前再次修补重新生成的 Podspec。这个调用方位于单独的 Git 仓库，仍以固定的宿主旧路径查找脚本。宿主锁定的子模块版本和故障机本地检出的版本都使用这个路径。

## 有效恢复

从正常工作的开发分支移植旧路径的相对符号链接。链接指向 `cocoapods/patch-shared-source-podspec.rb`，由 Git 以模式 `120000` 记录。从 synthetic Pod 所在目录用 Ruby 调用旧路径时，仍执行同一份实现，使用原来的两个参数。两条维护分支都漏掉了这个链接。只需移植该入口和对应回归测试，同一次开发分支提交里的其他流水线改动有各自的适用范围。

## 边界

这里的错误发生在包装脚本主动检查文件存在性的时候。如果第一条底层错误来自 RubyGems、Specs 解析或 Maven TLS 握手，应跟随相应错误排查。单跑宿主的准备脚本只覆盖第一次修补，无法检验子模块用到的路径。

## 证据

回归用例在临时目录生成带有 Gradle 调用的 Podspec，然后从子模块工作目录用旧入口传入 Podspec 和宿主同步脚本。两条维护分支修复前都报旧路径不存在，修复后都能改写为宿主同步脚本，第二次运行保持 Podspec 内容一致。使用故障机 Xcode 同一份受管 JDK 和 Gradle 用户目录，显式重跑 `:core-udc:podInstallSyntheticIos --rerun`，Gradle 在 7 秒内成功完成。
