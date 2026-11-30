---
title: "iOS Xcode CAS 远端快照不命中：门禁、兼容键与取证口径的四层坑"
date: 2026-11-30T12:18:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "构建", "CI/CD", "GitLab", "Xcode", "macOS"]
---

## 现象

Xcode 编译缓存的远端快照方案（本机 CAS + S3 中心 bucket）看起来已全部配齐：总开关、S3 端点、bucket、读写两组身份、写入开关都设置在项目变量里；对象存储上 bucket 存在，用生产脚本的 curl 写法实测 PUT/GET 均成功。但实际流水线里：

- job trace 中从未出现包装器的日志前缀，说明包装器从未真正执行；
- 编译命中率没有任何提升，主模块仍每次全量重编。

## 已验证成因

### 1. 包装器有两道门禁，日常 MR 根本走不到

- CI 配置里把 Python 解释器的绝对路径写死成 `/opt/homebrew/opt/python@3.12/...` 作为包装器的执行条件，而部分 runner 的 Homebrew 不在该路径，条件恒假，直接走裸构建。
- 包装器的角色判定要求 detached MR 的 `CI_MERGE_REQUEST_TARGET_PROJECT_ID == CI_PROJECT_ID`；极狐 18.9.2-jh 上该变量为空串，门禁失败，reader 直接 fallback 到本机构建。

### 2. 兼容键把物理路径写进 key，跨 runner 永不命中

兼容键曾把 checkout 绝对路径与 Xcode 安装绝对路径一起算进去。两台 runner 的 checkout 目录含各自 token hash、Xcode 安装路径也不同，于是 writer 与 reader 算出的 key 不同，读远端永远 miss。早期想改 runner 配置把物理路径对齐是不可行的：checkout 目录的 hash 段由 runner token 决定、不可配置，Xcode 安装路径也因机器而异。

### 3. CI 环境取证用错 shell，误判 SDK 版本不同

用 SSH 默认 shell 跑 `xcrun --sdk iphoneos --show-sdk-build-version`，两台机器得到不同 SDK 版本，据此误判"版本不兼容、跨机复用危险"。实际上 SSH 默认 shell 的 `xcode-select` 指向系统 Xcode（27.x），而 CI job 用的是 runner 配置注入的 `DEVELOPER_DIR`（26.6）。用 CI 实际环境重测，两台 SDK 完全一致。

### 4. SigV4 PUT 403 是测试 curl 写法问题，不是权限问题

临时验证用简化 curl（带 `--user`、不带 `x-amz-content-sha256`）对对象存储 PUT，返回 403，差点去改身份权限。复刻生产脚本的 curl 写法（带 `x-amz-content-sha256` 与 `x-amz-meta-sha256`、凭据走 stdin）后 PUT 成功。

### 5. GitLab 变量批量写入静默失败

用批量输入文件配合 API 写变量时，循环里静默失败、输出为空，看起来像权限问题。改成逐条 `-F key=... -F value=... -F masked=false -F protected=false -F environment_scope=*` 后全部成功。

### 6. 写入门禁只选默认分支时，版本线有独立兼容键也不会预热

受保护版本线的基线 job 已经在 push 后运行，但包装器默认只选择主开发分支写入，另一条写入资格还依赖硬编码的旧版本号。新版分支的锁文件和子模块提交与主开发分支不同，兼容键因此不同。主开发分支发布成功也填不满这些版本线的键。

将默认写入资格扩展到受保护的主开发分支与版本集成分支，保留明确的单分支限制和现有 job、项目、pipeline source 门禁。合入后的签名构建可以发布，MR 构建仍然只读。共用 bucket 按 UTC 周与兼容键存储，输入不同的分支无需拆桶。回归测试验证版本线进入 writer 路径、签名成功后上传，以及未受保护的 push、MR 和普通开发分支无法写入。

## 有效恢复

1. 包装器入口：硬编码解释器绝对路径改为统一 wrapper（内部 `brew --prefix` 动态探测，找不到回退 uv 缓存的受控版本）；角色判定对 detached MR 的空目标项目 ID 放行，非空时仍必须同项目。
2. 兼容键归一化：checkout 字段从物理绝对路径改为项目名，移除裸 Xcode 安装路径字段；Xcode/SDK 版本、Podfile 与 lock 的 hash、KMP gitlink、xcconfig 字段全部保留，安全边界不降。连带把宿主目录的物理路径校验放宽为"项目 basename 匹配 + 是已解析的真实路径"。
3. 取证口径：所有 CI 环境判断一律用 runner 注入的 `DEVELOPER_DIR` 下的 `xcodebuild` / `xcrun`，不要用 SSH 默认 shell。
4. PUT 验证：复刻生产脚本的 curl 签名写法，不要用简化 curl 下结论。
5. 变量写入：逐条写，别用批量输入文件。

## 边界

- 只要本机 CAS 非空就直接走本机命中、不读远端；只有冷启动（新 runner 或显式清缓存）才可能读远端快照。不要期待每个 MR 都变快。
- 写入方只在保护分支 push、写入开关打开、指定 job 成功时才产出快照；首个快照产出前读取方读不到任何东西。
- 更激进的远端编译缓存方案需要所有 runner 升到指定 Xcode 版本，当前版本下不要把它当短期方案。
- 临时验证容器必须保证 hostname 与内部监听 IP 一致，否则卷服务 DNS 解析失败会伪装成 500。

## 证据

- 门禁修复后有专门的回归单测覆盖 detached MR 空目标项目 ID 仍可读取；本地全量 945 项测试通过、1 项跳过。
- 用 CI 实际 `DEVELOPER_DIR` 重测两台 runner，SDK 版本一致；compat key 归一化后不同物理路径、同工具链生成相同 key，SDK 或 Pods 变化则生成不同 key。
- 早期手工定点实验在物理路径完全对齐时命中约 97%，热构建省约 10%——说明机制本身有效，日常不命中的障碍是门禁与兼容键，不是机制失效。
