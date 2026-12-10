---
title: "极狐 GitLab 项目 artifacts 过期设置的读取盲区与批量清理"
date: 2026-12-10T10:00:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "GitLab", "CI/CD", "CLI", "原创"]
description: "极狐 GitLab 读不到项目级 artifacts 过期天数，keep_latest_artifact 让每个 ref 最新报告永不过期；关掉保留策略并批量删旧 archive 才能降下来，统计异步刷新不能作清理判据。"
---

一个 iOS 主工程项目的 GitLab 存储涨到 10G+，其中 artifacts 占了七成。想核对「项目设置里的过期天数」时，API 和 GraphQL 都拿不到这个值；按 CI 里写的 7 天排查，旧报告却一份没少。问题出在读取盲区和保留策略的叠加，不在 CI 配置。

## 现象

项目 `statistics` 显示 `storage_size` 约 10.37 GiB，其中 `job_artifacts_size` 约 7.24 GiB。CI 配置里大部分 job 明确写了 `expire_in: 7 days`，包体积分析报告同样是 7 天，但两项过期设置都读不到，历史报告也没有被清掉。

## 已验证成因

**项目级过期天数在 API 层不可读**。用当前 token 查了四个入口：`GET /projects/:id` 返回的 artifacts 相关字段只有 `keep_latest_artifact` 和 `max_artifacts_size`，没有 `build_artifacts_expiry_in_days`；GraphQL 查询 `project.buildArtifactsExpiryInDays` 报字段不存在；`GET application/settings` 返回 403；组 `GET /groups/<group>` 同样没有该字段。极狐 18.9.2-jh 的 API 不暴露这个值。

**PUT 能写但不回显**。用 `glab api -X PUT projects/:id -F keep_latest_artifact=false -F build_artifacts_expiry_in_days=7` 提交，HTTP 200；但回执和随后的 GET 里都没有 `build_artifacts_expiry_in_days`，写入结果无法直接验证，只能靠请求成功推断。

**真正让旧报告不过期的是 `keep_latest_artifact = True`**。这个设置会让每个 ref（每个 MR 分支）最近一次成功 pipeline 的 artifacts 永久保留，即使过了 `expire_in`。91 份包体积分析报告正好对应约 91 个 MR 分支，每份约 20 MB，堆出 1.69 GiB。

**artifacts 里不全是报告**。按 `file_type` 拆分，`archive`（artifacts.zip）占 2.31 GiB，`trace`（job.log）占 1.59 GiB，另有少量 codequality、sast、junit。`trace` 是每个 job 的构建日志，不受 `artifacts: expire_in` 控制，也不能通过删除 artifacts 的端点删除。

## 有效恢复

先关保留策略，再设项目级过期天数：

```bash
NO_PROXY= no_proxy= glab api -X PUT "projects/<encoded-path>" \
  -F "keep_latest_artifact=false" \
  -F "build_artifacts_expiry_in_days=7"
```

单独 GET 回读 `keep_latest_artifact` 确认为 `false`；过期天数因 API 不回显，按 PUT 成功推断。

批量清理旧 archive：先分页拉 jobs，筛出目标 job 及其 `archive` 类型的 artifact，再逐个调用删除端点。

```bash
NO_PROXY= no_proxy= glab api -X DELETE "projects/<id>/jobs/<job_id>/artifacts"
```

本次清理 184 个 job 的 archive + metadata，释放约 1.74 GiB。

## 边界

> **边界**：删除 artifacts 的端点只清 `archive` 和 `metadata`，`trace`（job.log）保留。要减少日志占用只能靠项目级过期策略，不能单独删。

> **边界**：删除后项目 `statistics` 不会立即刷新，仍是旧数值。判据用「GET job 的 `artifacts[].file_type` 不再含 archive」和「下载 artifact 返回 404」，不要用 `job_artifacts_size`。

> **边界**：MR 评论里的「下载报告」直链指向 artifacts，清理后历史 MR 的链接会失效。只清确实不再需要回看的旧报告。

## 证据

- 清理前抽样 job 的 `artifacts` 为 `['archive', 'metadata', 'trace']`，清理后为 `['trace']`。
- 下载已删 artifact 返回 `{"message": "404 Not Found"}`。
- 删除 184 份后连续两次读 `statistics`，`job_artifacts_size` 均仍为 7,775,612,804 字节，说明统计由后台异步重算。
- 抽样的 `archive` 解压后只有单个分析报告 zip，体积约 20 MB。

## 小结

极狐 GitLab 上「项目级 artifacts 过期天数」是个读取盲区，排查时别反复试 API、GraphQL 和实例设置。真正导致旧报告堆积的往往是 `keep_latest_artifact = True`，它让 `expire_in` 对每个 ref 的最新一份失效。清理时记住两条判据：删除端点不碰 `trace`，项目统计异步刷新——验证要看 job 的 artifact 类型和下载 404。
