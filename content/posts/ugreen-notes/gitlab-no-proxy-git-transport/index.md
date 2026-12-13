---
title: "NO_PROXY 让 GitLab Git 流量绕过代理：HTTPS 抓取失败与恢复"
description: "GitLab API 可访问，但 Git HTTPS 因 NO_PROXY 绕过代理而发生 TLS 错误。临时缩小绕过范围后 fetch 与 push 恢复，SSH 仍需单独验证。"
date: 2026-12-13T13:06:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["GitLab", "故障", "CI/CD"]
---

在 macOS 工作站上创建 GitLab 合并请求时，API 查询正常，Git HTTPS 抓取却报 TLS 连接错误，SSH 也连接超时。分别检查 API、Git HTTPS 与 SSH 的路由后，问题定位到代理绕过规则。

## 现象

`glab api` 能读取目标分支，但 `git fetch` 报 `LibreSSL SSL_connect: SSL_ERROR_SYSCALL`。SSH Git 连接在 22 端口超时。三个操作使用不同的传输链路，API 成功不能证明 Git Smart HTTP 或 SSH 可达。

## 已验证成因

当前 shell 的 `NO_PROXY` 包含 GitLab 服务域名，因此 Git HTTPS 连接绕过了已配置的本机 HTTP 代理，尝试走当前网络的直连路径。该直连路径握手失败。将 `NO_PROXY` 临时缩小到本机回环地址后，Git HTTPS 请求经代理成功，`fetch` 与功能分支 `push` 均完成。

这是当前工作站网络路由的观测结果，不能据此推断其他网络或 GitLab 服务都应该使用代理。SSH 端口仍然超时，因此这次恢复只确认了 HTTPS Git 传输。

## 有效恢复

只在单次命令范围内覆盖大小写两种代理绕过变量，保留当前代理配置，然后重试 Git HTTPS：

```bash
env NO_PROXY='127.0.0.1,localhost,::1' \
  no_proxy='127.0.0.1,localhost,::1' \
  HTTPS_PROXY='<本机 HTTP 代理>' \
  https_proxy='<本机 HTTP 代理>' \
  git fetch origin <branch>
```

先用只读 `git ls-remote` 或 `git fetch` 验证路径，再执行 push。若 SSH 仍不可达，应单独处理其路由或端口，不要通过关闭 TLS 校验来绕过 HTTPS 错误。

## 边界

- `glab api`、Git HTTPS 与 SSH 是不同的访问路径，分别验证其实际操作。
- 临时收窄 `NO_PROXY` 不会修复 SSH，也不应替代网络环境的长期配置决策。
- 检查 Git URL 重写配置时避免打印完整 `url.*.insteadOf` 值，因为其中可能内嵌访问凭证。

## 证据

- API 查询目标分支成功。
- 默认环境下 Git HTTPS fetch 返回 `SSL_ERROR_SYSCALL`，SSH 连接返回端口超时。
- 将 `NO_PROXY` 和 `no_proxy` 临时限制为回环地址后，Git HTTPS fetch 与 feature branch push 均成功。
