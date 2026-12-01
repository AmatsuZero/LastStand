---
title: "GitLab 同项目下载上游制品报 403：核对 CI_JOB_TOKEN 的 READ_JOBS"
date: 2026-12-01T15:13:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "故障", "GitLab", "GitLabRunner", "CI/CD"]
---

## 现象

同一条受保护标签流水线拆为编译和发布两个作业。编译成功，二进制包已上传，生成的发布说明也归档到了 GitLab。下游发布作业完成代码检出后，在 Runner 的 `download_artifacts` 阶段退出，发布脚本还没有开始执行。重试多次得到相同响应：

```text
Downloading artifacts for <build-job> ...
403 Forbidden - Insufficient permissions to access this resource in project #<id>.
The following token permission is required: read_jobs.
```

## 已验证成因

项目自身在 CI/CD 的 Job token permissions 入站列表中启用了细粒度授权，只保留了 `READ_REPOSITORIES`。Runner 携下游的 `CI_JOB_TOKEN` 获取同项目上游作业的归档时，GitLab 要求 `READ_JOBS`。上游归档返回过 201，使用个人身份也能读到归档文件；这两条证据分别验证了上传和个人读取能力，下游作业还需单独验收。

## 有效恢复

1. 从错误里取得上游 job ID 和要求的权限。查看对应提交的 CI 配置，确认下游通过 `needs` 和 `artifacts: true` 读取该上游作业。检查归档是否还在有效期。
2. 在目标项目的 **Settings → CI/CD → Job token permissions** 查看**本项目自身**那一行，核对已有策略。需要追溯是谁改动时，查项目审计事件 `secure_ci_job_token_policies_updated`，核对操作人、时间、目标和变更后的策略。
3. 在已有细粒度权限中追加 `READ_JOBS`，保留原有权限，回读该条策略。先确认发布脚本还未执行、外部仓库里的文件状态与上游归档相符，再单独重试下游作业。

## 边界与证据

本例在 GitLab 18.9.2 极狐版上验证。修复后，**同一个构建 job ID** 的制品下载从 403 变为 200，发布与成功通知均通过，目标仓库中的 Podspec 和上游归档逐字节一致。原构建和标签均得到复用。

有一次重试更早停在 Git checkout，报 `Connection reset by peer`。比较重试记录时，先区分停止的阶段；下载失败后出现的 `No files to upload` 是下游尚未生成自己的报告。
