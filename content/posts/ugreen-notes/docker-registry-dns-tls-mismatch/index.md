---
title: "Docker Runner 拉取镜像时，错误 DNS 如何导致 TLS 主机名校验失败"
description: "多个 Registry 的镜像拉取同时报 TLS 主机名错误。对照 Docker Engine、宿主 DNS 和证书发现，网关把两个域名解析到同一个错误地址。重启宿主后解析恢复，三个失败任务重跑通过。"
date: 2026-12-09T15:47:39+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "故障", "CI/CD", "GitLab", "GitLabRunner", "原创"]
---

一台 Mac 同时运行 macOS Shell Runner 和 Linux Docker Runner。单测继续运行，分支门禁和两项扫描则在拉取镜像时退出。两个执行器共用宿主，故障出在 Docker 拉取镜像所用的网络路径。

## 现象

三个 Job 在脚本开始前因 `runner_system_failure` 退出。Docker 报 `x509: certificate is not valid for any names`，两次尝试结果一致。两个镜像仓库分别是私有服务与公开服务。

## 已验证成因

按 GitLab 的 Runner Manager 身份核对配置目录和容器，确认失败任务由同一台 Mac 上的 Docker Runner 执行。再调用该 Docker Engine 的只读镜像元数据接口，从现有 daemon 复现两处 `x509`。

宿主当前使用的网关 DNS 对两个 Registry 都返回同一个错误地址，TTL 为 0。分别带各自的 SNI 连接时，两处都得到同一张没有域名 SAN 的网络设备证书。另一台客户端解析出各自正常地址，HTTPS `/v2/` 经证书验证后返回 401。宿主向另一个内部解析器查询时也取得正常地址。

## 有效恢复

宿主重启后，同一个网关 DNS 对两个名称均返回正常地址。以原主机名访问两处 `/v2/` 都通过 TLS 校验并返回 401。随后在原流水线上重试三个失败任务，均由原 Docker Runner 执行并通过。

## 边界

重启前，宿主保留原 SNI 和 TLS 校验、仅临时指定正常地址时，公开 Registry 返回 401，私有 Registry 仍出现连接超时。错误 DNS 足以解释两处已有的证书主机名错误。当前证据未定位网关为何给出错误地址，也未证明只换 DNS 就能恢复全部连接。`/v2/` 返回 401 只验证到达 Registry 的 HTTPS 接口，镜像拉取和任务完成以重跑记录为准。

## 证据

| 观察点 | 重启前 | 重启后 |
| --- | --- | --- |
| 宿主的网关 DNS | 两个名称返回同一错误地址 | 两个名称均取得正常地址 |
| HTTPS `/v2/` | 两处均收到无域名 SAN 的同一证书 | 两处均为 401，证书校验通过 |
| 原 Docker Runner 任务 | 分支门禁及两项扫描在拉取阶段失败 | 同一流水线中的三个任务均通过 |

## 小结

多个 Registry 同时出现相同的 TLS 错误时，先对照 Docker daemon 的请求、宿主的 DNS 应答和实际收到的证书。恢复后用原流水线重跑确认，TLS 校验全程开启。
