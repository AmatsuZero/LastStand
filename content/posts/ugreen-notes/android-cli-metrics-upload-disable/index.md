---
title: "Android CLI 执行 init 反复刷 Failed to upload metrics：用 .androidrc 关掉上报"
date: 2026-12-16T11:58:49+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "故障", "CLI", "macOS"]
---

## 现象

在 macOS 上安装官方 Android CLI（本机版本 1.0.16261425）后执行 `android init`，命令本身没有给出失败原因，但终端持续刷同一类错误：

```
Failed to upload metrics: Failed to connect to https://play.google.com/log?format=raw: timeout: global
Failed to upload metrics: Failed to connect to https://play.google.com/log?format=raw: io: Connection reset by peer (os error 54)
```

错误在 `timeout: global` / `Connection reset by peer (os error 54)` / `Connection refused` 之间反复出现，看起来像初始化卡死。

## 已验证成因

这些行是 CLI 在使用数据（metrics / telemetry）上报阶段的报错，不是 `android init` 本身失败。上报目标是 `https://play.google.com/log?format=raw`；当所在网络到 Google 这段链路不通或被重置时，上报会反复重试并刷屏。CLI 默认开启采集，因此即使 init 逻辑已完成，也会因为上报重试看起来像「持续报错」。

## 有效恢复

用 CLI 自带的 `--no-metrics` 关闭采集。单次生效：

```sh
android --no-metrics init
```

永久生效：在 home 目录新建 `~/.androidrc`，内容一行：

```
--no-metrics
```

之后所有 `android` 子命令都会自动带上该开关。本机实测：写入配置后再次执行 `android init`，0.4 秒结束、exit 0、输出 16 行安装 skill 的日志，`Failed to upload metrics` 计数为 0。

## 边界

- `--no-metrics` 在 `android help` 的全局选项里并未列出，但 1.0.16261425 能正常解析，不会报 unrecognized option。
- `~/.androidrc` 支持按行写多个 flag；可用一个无效 flag（如 `--proveit`）验证文件确实被读取——CLI 会打印 `Warning: failed to parse .androidrc: Unrecognized option: --proveit`。验证后要删掉无效 flag，只保留真实开关。
- 关闭的是使用数据上报，不影响 SDK 安装、模拟器、项目创建等任何本地功能；若网络本身能直连 Google，这些错误也不会出现。
- 本条只验证了该版本 CLI 与 macOS（arm64）路径；其他版本若不接受该开关，需先确认其帮助与配置文件机制。

## 证据

- `android --version` → `1.0.16261425`；`android --no-metrics --version` / `android --no-metrics info` 均无报错。
- `~/.androidrc` 写入 `--proveit` 后 `android --version` 打印解析警告，证实配置文件被读取；还原为 `--no-metrics` 后警告消失。
- `timeout 90 android init` 重定向到日志：exit_code=0、输出 16 行、`grep -c "Failed to upload metrics"` = 0；输出均为 skill 安装成功日志。
- 恢复方法参考同版本 Stack Overflow 回答（Android CLI 支持 `--no-metrics`，或在 home 建 `.androidrc` 写入该 flag）。
