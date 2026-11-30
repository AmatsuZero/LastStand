---
title: "macOS 数据卷写满后恢复 Docker Desktop 和 PostgreSQL"
date: 2026-11-30T18:17:17+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "故障", "CI/CD", "macOS"]
---

## 现象

macOS 数据卷写满后，Docker Desktop 进程和 Unix socket 仍在，Docker Engine 的 `/_ping` 和容器查询超时。释放宿主机空间后，Docker Desktop 的正常重启仍超时。

## 已验证成因

Docker 后端记录 `No space left on device`，随后将虚拟机引擎标记为 `stopped`。退出命令超时并列出残留的后端和界面进程。引擎恢复后，一套 Compose 应用的 PostgreSQL 容器启动失败，日志指出运行目录中的 `.s.PGSQL.5432.lock` 为空。数据库文件保存在独立的 bind mount 中。

## 有效恢复

1. 确认宿主机数据卷已经恢复可用空间。执行 `docker desktop restart`。正常退出超时后，按照 UID 和应用包内的可执行路径核对残留进程，发出 TERM，只在确认残留进程仍未退出时结束它，再执行 `docker desktop start`。
2. 查询 Unix socket 的 `/_ping` 和原有容器状态。对仍失败的 PostgreSQL 容器，核对 Compose 配置、镜像 ID、数据挂载和 `PG_VERSION`。确认容器可写层的变化只有运行时 socket 目录后，执行 `docker compose up -d --no-deps --force-recreate --no-build --pull never <db-service>`，重建数据库容器并复用原数据挂载。
3. 检查 `pg_isready` 和依赖应用的健康状态。

## 边界

如果新旧配置、镜像或挂载存在差异，先查清差异再重建。宿主机空间、Docker Engine、容器和应用端点分别需要验证。

## 证据

恢复后 Docker Engine 的 `/_ping` 返回 `OK`，容器内 `pg_isready` 退出码为 0，依赖应用报告 `healthy`。CI 控制器登录页返回 HTTP 200。重建前后核对了数据库镜像 ID 和挂载路径一致。
