---
title: "Android CI 的 APT 403 与 Gradle 下载异常"
description: "固定 SDK 镜像后，构建仍可能在安装 JDK 和下载 Gradle 时失败。通过相邻作业和冷缓存对照定位两个下载点，复用镜像中的 JDK 并按官方摘要校验分发包。"
date: 2026-12-12T13:23:44+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["GitLab", "CI/CD", "Gradle", "构建", "踩坑", "原创"]
---

前一天三个合并请求的静态检查都成功了，第二天相同的 Docker Runner 却在几秒内退出。镜像摘要和启动脚本都相同，差异要从容器启动后实际访问的地址找起。

## 现象

Runner 已成功取得 Nexus 中的 Android SDK 镜像。随后 `before_script` 将系统源改为外部 Ubuntu Ports 镜像，执行 `apt-get update`。基础、更新、回移和安全四个仓库的 `InRelease` 都返回 HTTP 403。日志同时出现 `is not signed`，作业以退出码 100 结束，尚未执行 Detekt。

前一天的三个作业都完成了 JDK 17 安装。其中两个直接生成空报告，另一个的检查任务显示 `NO-SOURCE`。即使安装成功，绿色作业也未必验证过有源码的静态检查。

## 已验证成因

固定镜像只固定了镜像内的工具。每次运行时额外安装 JDK，让编译与检查都依赖外部 APT 源当时的响应。开发机访问同一索引也收到 403。现有证据无法解释镜像站内部的拒绝策略。

去掉安装步骤后，镜像自带的 JDK 21 可以启动，但 Gradle Wrapper 在冷缓存下出现 `zip END header not found`。对照实验固定了分发包地址和版本。

| 请求路径 | 实际响应 |
| --- | --- |
| Runner 上的 JDK 21 Wrapper | 约 1 KB，解压失败 |
| 同一作业中的 Python 3.12 | HTTP 200，`application/zip`，137878901 字节 |
| 开发机上的 JDK 17，三种 User-Agent | 均返回完整 ZIP |
| 开发机上的 JDK 21，三种 User-Agent | 均返回 HTTP 200，`text/html`，986–989 字节 |

开发机上切换 User-Agent 无法消除两种 JDK 的响应差异。仅凭这些样本无法判定服务端具体按什么特征分流。内网代理的同版本 ZIP 请求也返回过 504，仅能获取摘要时仍需核实分发包本体。

## 有效恢复

1. 检查仓库的 Gradle Daemon JVM 配置与 SDK 镜像，两边均满足 JDK 21。删除运行时 APT 安装。按 Wrapper 的选择顺序检查 `JAVA_HOME/bin/java`，未设置 `JAVA_HOME` 时检查 `PATH` 中的 `java`，校验 `java.specification.version`。
2. 用镜像中的 Python 将固定版本的 Gradle 分发包下载到缓存目录内的临时文件。逐次校验官方 SHA-256，通过后原子替换。已有缓存也先校验。版本、下载地址或已有摘要发生变化时让作业明确报错。
3. 仅在本次作业的检出目录中将 `distributionUrl` 指向已验证的文件，并写入 `distributionSha256Sum`。检查任务只有实际调用 Gradle 时才准备分发包。下载脚本发生改动时，触发真实 Docker 编译。

## 边界与证据

在真实 SDK 镜像中完成了冷缓存组装、含源码且禁用构建缓存的 Detekt，以及两份报告上传。下载日志分别验证了首次下载、同一作业内复用和下一条流水线复用。静态脚本契约测试在具备 Ruby 和锁定 Python 的环境中单独执行。

该方案仍需要可用的首次下载路径。升级 Wrapper 时要同步检查版本、来源与官方摘要，避免把同一镜像返回的错误页面作为可信输入。镜像或代理的可用性需用相同工具和实际制品重新验证。

## 小结

对照前后作业时，先找到第一条失败的命令，再核对它实际下载的内容。更换 JDK 后，冷缓存下载、真实编译和有源码的静态检查各自覆盖不同的故障点。
