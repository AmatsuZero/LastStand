---
title: "GitLab Runner 接入 S3 后 CocoaPods 缓存 ZIP 仍占本机磁盘"
date: 2026-12-03T08:26:20+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "CI/CD", "GitLabRunner", "CocoaPods"]
---

## 现象

一台 macOS Shell Runner 启用了 S3 分布式缓存，每日维护也执行成功。本机的 CocoaPods 缓存归档仍积累到约 42 GiB，压缩包位于 Runner 的项目缓存目录。检查归档输出目录所在卷，确认这些文件和构建产物占用同一卷。

## 已验证成因

CI 按锁文件生成 CocoaPods 下载缓存键，MR 和受保护分支使用各自的前缀。Runner 上传 S3 后仍保留本地 `cache.zip`。现有本机维护规则匹配旧的包体积缓存和 XCFramework 缓存，宿主工程的 CocoaPods 下载缓存键积累在这些规则之外。

## 有效恢复

1. 从实际运行服务的配置确认缓存根目录，从任务日志确认对象键。盘点每个 ZIP 的大小和最近访问时间。实测以归档输出目录所在卷的 `df` 为准。
2. 选出一批较久未访问的下载缓存。使用现有 Runner 身份对对应 S3 对象发签名的只读 HEAD 请求。逐个对比对象长度与本地文件长度，并在本次后端提供普通 MD5 ETag 的对象上校验本地字节。
3. 持有本机维护锁，检查无运行中的任务、构建进程和打开句柄，重新确认候选路径、inode、大小、时间戳及远端对象。只删除核验通过的本地 ZIP，然后复测卷余量。

## 边界

保留近期命中的归档及远端副本缺失或内容不一致的键。S3 ETag 随上传方式和存储后端而异，遇到 multipart ETag 或无法确认校验语义时，先做完整回读比对或保留本地副本。这个清理范围限于依赖下载缓存，Xcode CAS、发布归档和作业交接文件有各自的保留条件。

## 证据

18 份较旧的 ZIP 在签名 HEAD、对象大小和内容校验均通过后完成本地清理，归档卷实测释放约 17.8 GiB。最近写入的 19 份 ZIP 仍在本地。此次校验了远端对象并复测磁盘，未额外触发流水线测量旧缓存从 S3 恢复的耗时。

## 接入每日清理

每日任务按最后读取或写入时间保留 36 小时。构建卷低于 60 GiB 时可清理至少 24 小时未读写的缓存，先处理最旧的文件，回到 60 GiB 后恢复正常保留时间。每次删除仍需通过 S3 校验。

在一台主机上，定时入口能读取 NAS 并保留校验不一致的 ZIP。另一台主机的 SSH 入口可读 NAS，使用同一版本脚本实际删除 36 份 ZIP、释放约 36.7 GiB。该主机的 launchd 入口访问同一地址返回 `errno=65`，用 Python 和系统 curl 的只读探针均复现。验收定时清理应查看真实 LaunchAgent 日志。遇到网络差异时，定时任务保留未校验的 ZIP。

进一步用实际清理时间和临时只读 LaunchAgent 的 PID 对齐统一日志。内核记录 `reason: NECP`、`error: 65`，TCP 握手的 `SYN in/out` 为 `0/0`。同机 SSH 发同一个匿名 HEAD，收到 S3 的 HTTP 403，另一台主机的 LaunchAgent 也收到 HTTP 403。故障主机短时间内两次启动探针，十次连接均被拦截。同期 `nehelper` 报告 Python 的本地网络偏好为允许，具体拦截规则仍待确认。排查时应同时核对内核 TCP 日志和应用的授权日志，优先复测真实 LaunchAgent 的访问结果。

用同一个 Python 进程调用 Network.framework 的 `NWConnection`，故障主机的 LaunchAgent 报 `NWPath.unsatisfiedReason = localNetworkDenied`，系统日志同时记录 `Local network prohibited`。同机 SSH 和另一台主机的 LaunchAgent 都返回 `ready`。给临时 LaunchAgent 显式设置 `AssociatedBundleIdentifiers`，或直接使用该版本 Python.app 内的可执行文件，均未恢复访问。可据此确定本地网络隐私策略实际拦截了连接；偏好日志出现 `allowed` 时，仍需确认当前登录账号和应用身份对应的授权是否生效。

同一登录账号的「本地网络」设置显示 Python 已允许。用内核拦截的 PID 和 Mach-O UUID 对齐 `UserEventAgent` 的日志，可确认系统识别到了当前版本的 Python bundle，`nehelper` 也读取到允许状态。直接由 launchd 启动系统 curl 或 Apple 签名的 Python，两者都收到匿名 HEAD 的 HTTP 403；由受影响的 Homebrew Python 启动它们时，仍然无法连接。反过来，用 shell 或 Apple 签名 Python 启动 Homebrew Python，同样返回 `errno=65`。这些对照将问题缩小到该 Homebrew Python 进程的权限执行。正常主机的 Homebrew Python 同样使用临时签名，因此签名类型本身不足以解释差异。

独立 LaunchAgent 直接运行系统 curl 时，使用现有签名逻辑生成的只读 HEAD 请求取得了 HTTP 200。返回的对象长度与本机 ZIP 一致，ETag 符合单段 MD5 格式。探针通过仅本用户可读的管道传递签名请求头。这次验证覆盖远端元数据读取；实际删除仍需要本地内容比对、文件占用检查和删除前的远端复核。

随后在定时任务的 Python 环境里，让独立 LaunchAgent 执行签名 HEAD，并把结果交给已安装的清理脚本。用同一真实归档的两份 APFS 克隆试跑删除流程。改动一个字节的克隆保持原长度，脚本在 MD5 检查后保留了它。内容一致的克隆通过两次 HTTP 200 校验，脚本确认远端元数据稳定后将它删除。另有一份实际缓存恰好和远端长度一致但内容摘要不同，也按规则保留。试跑前后核对了原始归档的 inode、大小和修改时间，生产缓存全部保留。

## 验收退出码

在同一台主机上，清理任务先报告已释放构建文件空间，再报告远端校验因网络错误中断，最后的进程退出码仍为 0。上层只传出了前一段 shell 清理的退出码。通过完整维护入口做回归，让测试对象存储先返回 HTTP 503，再对同一个键返回 404。两次都应保留本地归档，503 应向调度器报告失败，404 则可以继续扫描。检查调度器记录的退出码和本次新增的校验日志，也要区分因构建繁忙跳过的执行。
