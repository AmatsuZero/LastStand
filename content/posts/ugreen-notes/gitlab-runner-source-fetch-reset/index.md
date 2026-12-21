---
title: "GitLab Runner 检出源码时连接重置：先区分网络失败与构建失败"
description: "macOS Runner 在 get_sources 阶段因连接被重置退出，重试后同一提交继续完成构建。先按失败阶段定位，再确认重试是否恢复，避免把源码检出故障误判为代码或依赖问题。"
date: 2026-12-21T19:41:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "CI/CD", "GitLab", "GitLabRunner", "原创"]
---

同一提交触发的两个 Runner Job 都在构建开始前退出，trace 指向 `get_sources`，错误是 Git 连接被对端重置。重试后，依赖准备和 Beta IPA 构建都成功，问题发生在 Runner 检出链路，不在项目编译阶段。

## 现象

流水线 Job 在 `Getting source from Git repository` 阶段失败，脚本尚未开始。日志中的关键错误为：

```text
fatal: unable to access '<gitlab-repository>': Recv failure: Connection reset by peer
```

同一提交的另一个 Job 也在源码检出阶段遇到相同错误。此时即使 Job 名称是构建、测试或代码审查，也不能据此认定对应任务逻辑已经运行。

## 已验证成因

Runner 建立 GitLab 连接并拉取源码时，连接被重置。失败发生在 GitLab Runner 的 `get_sources` 阶段，构建命令与依赖解析均未执行。

日志能证明这次检出连接中断，但不足以定位是 Runner 到 GitLab 之间的哪一个网络设备或服务主动关闭连接。因此不要把一次重置扩展成“GitLab 故障”或“Runner 配置错误”的结论。

## 有效恢复

确认失败点仍在 `get_sources` 后，对原 Job 做一次重试。重试 Job 成功检出同一提交，随后 CocoaPods 预热、Xcode Beta Archive 与制品上传完成。

```bash
glab api -X POST projects/<project-id>/jobs/<job-id>/retry
```

重试后要核对新 Job 的提交 SHA 和完整终态。旧 Job 的失败记录会保留，不能只看流水线历史中出现过绿色 Job；也不能把源代码检出成功当作构建通过。

## 边界

- 若重试仍在 `get_sources` 失败，应继续检查 Runner 与 GitLab 的网络、代理和服务端日志，不要反复重试掩盖稳定故障。
- 若已经进入 `step_script`、Pods 安装或 Xcode 构建，再按对应阶段分析；本次恢复不能证明这些阶段正确。
- 一次重试成功只说明该提交的这次运行恢复，不能证明连接重置的基础设施原因已经消失。

## 证据

- 两次失败 trace 都在源码检出阶段出现 `Connection reset by peer`，没有执行项目脚本。
- 对其中的 Beta IPA Job 重试后，源码检出成功，Pod 依赖安装通过，Xcode 完成 Beta Archive，Job 最终成功。
- 新 Job 的编译缓存汇总由 Xcode 输出，不能用 `Compiling` 行数替代命中率。

## 经验教训

先按 Job 的失败阶段分类，再决定是否重试。源码检出阶段的瞬时连接错误可以用一次受控重试验证恢复；只有新 Job 越过失败阶段并达到目标验收终态，才算修复验证完成。
