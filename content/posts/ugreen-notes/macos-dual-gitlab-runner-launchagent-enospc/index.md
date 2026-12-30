---
title: "macOS 双 gitlab-runner LaunchAgent 共用配置导致并发翻倍与爆盘"
date: 2026-12-30T17:55:00+08:00
draft: true
description: "一台 macOS 构建机同时加载两个 gitlab-runner LaunchAgent 共用同一 config.toml，导致并发上限翻倍并写入两套独立 builds/cache 目录，绕过每日清理并打满磁盘，还连带 Docker 后端僵死。"
categories: ["绿联工作笔记"]
tags: ["踩坑", "故障", "CI/CD", "GitLabRunner", "macOS", "构建"]
---

## 现象

macOS shell Runner 连续出现单元测试与缓存解压任务 `No space left on device` 失败（如 `build.db: database or disk is full`、`errno=28`）。同机每日清理任务虽然报告成功，但在凌晨执行时尚有约 100 GiB 可用空间，次日下午却在短时间内耗尽并出现 5 个任务同时并发执行（超过配置文件中的 `concurrent = 3`）。部分被取消的任务长期停在 `canceling`，同机 Docker Desktop 后端无响应，依赖其运行的 Linux Docker Runner 也停止上报心跳。

## 已验证成因

1. **双份 LaunchAgent 共用同一配置**：该主机同时加载了手动注册时创建的 `gitlab-runner.plist`（指定 `--working-directory <home>/<ci-dir>`）与后续通过 Homebrew 服务启动的 `sh.brew.gitlab-runner.plist`（默认工作目录 `<home>`）。两者共用同一份 `~/.gitlab-runner/config.toml`（`concurrent = 3`、`limit = 3`）和同一个 Runner token，导致实际并发上限翻倍为 `6`。
2. **两套构建与缓存目录绕过清理**：每日清理脚本只扫描 `<home>/builds` 与 `<home>/cache`，旧 LaunchAgent 写入的 `<home>/<ci-dir>/builds`（含重复的 Xcode CAS 编译缓存）与 `<home>/<ci-dir>/cache`（旧的依赖缓存本地副本）长期无人回收，累计占去约 225 GiB。
3. **磁盘耗尽引发连锁故障**：
   - Runner 的临时 trace 文件写入返回 ENOSPC（`Failed to read trace buffer bytes`），本机已无活跃构建进程时，服务端仍显示 `running` 或 `canceling`。
   - 宿主机 `Docker.raw` 所在数据卷满盘后，Docker Desktop 后端僵死，常规 quit 与 `SIGTERM` 均无法退出，连带容器内的 Linux Runner 失联。
   - 另有任务在写入文件变量失败时触发错误输出，需单独排查并脱敏日志。

## 有效恢复

1. 在服务端暂停受影响 Runner 接新单，核对本机 `xcodebuild`、模拟器及 Runner 子进程清单，取消并发超额或已卡死的任务。
2. 核查 `launchctl list`、`pgrep -lf gitlab-runner` 与 `~/Library/LaunchAgents/`，确认是否存在重复 LaunchAgent。备份并 `bootout` 重复项（移出 `LaunchAgents` 目录避免重启复发），只保留与每日清理路径一致的单一服务，然后 `launchctl kickstart -k` 重启以清除死锁的 trace 缓冲；对已确认无本机进程的残留 `canceling` 任务执行 force cancel。
3. 核对目标路径无打开句柄（`lsof +D`）后，精确清理已失败任务的残留 DerivedData、临时缓存，以及已停用旧实例对应的重复 `builds`/`cache` 目录，不触碰同目录下的仓库脚本与其他业务数据。
4. 空间恢复后，如 Docker 后端僵死，依次尝试正常退出、`SIGTERM` 与 `SIGKILL`，再重新启动 Docker Desktop 并复核所有容器和 Docker Runner 心跳。
5. 手动触发一次正式的每日清理任务，确认日志中出现真实完成标记（而非活跃构建导致的 `SKIP`）及实测释放字节数与 `df` 余量。
6. 恢复 Runner 接单，仅重试确认因 ENOSPC 或止损取消而中断的任务，跳过由 lockfile、鉴权或网络等其他原因失败的任务。

## 边界

- 不能仅凭清理任务退出码 `0` 判断清理生效，需确认日志未命中 `SKIP`。
- 清理 Docker 时只针对已退出的调试/CI 临时容器、`<none>` 悬空镜像、构建缓存及确认无业务引用的 `runner-*-cache-*` 悬空卷；保留数据库、Jenkins、评审等业务卷，避免盲跑全局 `docker volume prune`。
- 宿主机 `df` 余量不会总是与 Docker 内部卷释放量等比立现，需分别记录 `docker system df` 与 `df -h`。
- 涉及 Runner 历史 `Archives`、受管 JDK、活跃 `compilation_cache` 和模型目录时，需单独确认保留策略，不随故障止损一并删除。

## 证据

排查前数据卷剩余空间跌至约 107 MiB（100%）。下线重复 LaunchAgent、精确清理已失败任务残留及两份重复 `builds`/`cache` 目录（共约 225 GiB）后，数据卷恢复至约 241 GiB 可用（73%）。重启 Docker Desktop 后约 15 秒就绪，容器内 Linux Runner 恢复在线心跳。随后实跑一次正式清理任务，日志记录正常完成并额外回收约 6.63 GiB 过期依赖缓存；再精确清理 63 个悬空 `runner-*-cache-*` Docker 卷、已退出的调试与 CI 临时容器、悬空镜像、构建缓存及旧实验缓存后，可用空间升至约 286 GiB（68%）。
