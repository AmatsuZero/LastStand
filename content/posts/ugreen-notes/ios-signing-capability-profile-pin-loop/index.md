---
title: "iOS 新增 capability 为何签名反复翻车：profile、App ID 与 pin 的三条独立同步链"
date: 2026-12-01T17:18:20+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "故障", "构建", "CI/CD", "iOS", "Xcode"]
---

## 现象

一个 iOS App 接入新能力（本文以 Siri／快捷指令为例）后，签名打包在同一条流水线上**连续失败三次**，每次修好一处又冒出下一处，前后跨了好几天：

1. 第一次：`match(readonly)` 阶段报 `No matching provisioning profiles found for 'AdHoc_<bundle>.SiriIntent.mobileprovision'`，且 `A new one cannot be created because you enabled readonly`。编译还没开始，Collect／Upload／Archive 全跳过。
2. 第二次：扩展 profile 补齐后，`match` 全绿，但 `build_app` 归档阶段报 `Provisioning profile "<主 App bundle> AdHoc ..." doesn't include the Siri capability` / `doesn't include the com.apple.developer.siri entitlement`，`** ARCHIVE FAILED **`，exit 65。
3. 第三次（穿插在版本线）：某条集成分支刚进入 Build 就报 `Match signing: signing repository main does not match the pinned SHA`，同样在编译前 fail-fast。

三次报错发生在**三个不同阶段**（profile 匹配、归档校验、pin 前置校验），看起来像三个独立 bug，其实是一条能力接入没同步完整导致的连锁反应。

## 已验证成因

核心事实：**一次 capability 接入，牵动三条彼此独立的同步链，漏任何一条都会在流水线的不同阶段报不同的错。** 逐条拆开看：

**链一：App ID 的 capability（Apple 后台）。** capability 是挂在 App ID（bundle id）上的，不是写在某个 profile 文件里。给主 App entitlements 加 `com.apple.developer.siri = true` 之后，Apple 后台那个 App ID 必须也启用对应 capability（本例为 `SIRIKIT`）。本例这一步**已经做了**，所以不是瓶颈；但排查时必须先确认，否则重建 profile 也带不上该能力。

**链二：每个受影响 bundle id 的 profile 要重新生成。** 这是翻车最集中的地方，有两个独立维度，必须同时满足：

- **维度 A：新 bundle id。** 接入能力常引入扩展 target（如 SiriIntent、SiriIntentUI），每个新 bundle id 都要在签名仓库里补齐 profile。第一次失败就是只加了 `MATCH_APP_IDENTIFIERS` 却没在签名仓库生成对应 profile；`readonly` 模式不会自动补建。
- **维度 B：既有主 App bundle id。** 给主 App 加 capability 后，主 App**原有的** profile 也必须重建才会带上该 entitlement。第二次失败正是因为只补了链 A 的两个扩展 profile，没重建主 App `com.ugreen.home` 的 profile——而 capability 变更恰恰发生在主 App 身上。
- 每个 target 还要覆盖**全部 profile 类型**（本项目约定 appstore + adhoc 两份），不能只补当前失败构建用到的那一种。

profile 是否真带某能力，不能看 `asc profiles list` 的 `entitlements` 字段（实测为空对象 `{}`）；它藏在 `profileContent`（base64 的 PKCS#7/CMS）里，要 base64 解码后在 DER 字节流中抽出 XML plist 才能读到真实的 `<key>` 列表。本例解码后才坐实：后台已有的 AppStore profile 带 `com.apple.developer.siri`，而 AdHoc profile 不带——所以 AppStore 可下载复用，AdHoc 必须新建。

**链三：pin 值（宿主仓库）。** 宿主仓库用 `EXPECTED_SIGNING_SHA` 硬编码锁定签名仓库 **main 分支的 tip commit SHA**，每次打包现读 main tip 做精确比对。签名仓库每 push 一次新 profile，main tip 就变；所有写旧 SHA 的分支**同时 fail-fast**，与该分支自身用不用这个能力无关。第三次失败就是某条版本线没跟进 pin。这条链最容易让人困惑：明明我没改这条线，为什么它挂了——因为 pin 锁的是共享仓库的 tip，不是本分支用到的那几个 profile 所在的提交。

三条链的关系可以概括成一句：**App ID 决定 capability 能不能写进 profile；profile 决定归档能不能过；pin 决定打包能不能读到最新 profile。** 三者环环相扣，任一环缺失都会让流水线在对应阶段停下。

## 有效恢复

按三条链的顺序逐条闭环，别跳步：

1. **确认 App ID capability。** 用签名 CLI 列出目标 bundle id 的 capabilities，确认目标 capability 已启用；没启用先在 Apple 后台开，再谈 profile。
2. **重建/补齐全部需要的 profile。** 列一张「bundle id × profile 类型（adhoc/appstore）」矩阵：
   - 新扩展 bundle id：新建两份 profile；
   - 主 App 既有 bundle id：只要 capability 变了，两份也要重建；
   - 优先复用后台已有的、已带目标 capability 的 profile（能下载就直接下载），只新建确实没有的那份。
   - 创建时注意传的是**资源 ID**（bundle id 资源 ID、证书资源 ID、设备资源 ID），不是人读的标识；设备列表排除 TV／Watch／Mac。创建后解码 profileContent 复核能力、证书指纹、有效期、设备数（Apple 侧设备数可能被规范化，数量对不上不一定是漏配）。
   - 把明文 profile 按仓库约定加密后提交（本项目为 Match v2 的 `MatchFileEncryption.encrypt(..., version: 2)`），**解密回读做逐字节哈希校验**，确认往返无损。口令从受管的 CI 变量读取，用完即清，不写进任何文件／日志／提交。
3. **同步所有消费分支的 pin。** 签名仓库 main tip 变更后，把每一个消费该仓库的集成分支的 `EXPECTED_SIGNING_SHA` 更新为新 tip，逐分支只改这一行、跑对应测试、推送后回读远端确认。注意不同分支的 pin 文件位置可能已分叉（有的在顶层、有的在子目录），旧值也可能不同，别机械 cherry-pick 或整文件覆盖。
4. **端到端验收。** 用真实打包流水线重跑一次，确认 `match`、归档、上传全绿。前面每一步的本地校验都替代不了这一步。

一条实用的排查口诀：**先看报错在哪个阶段**——profile 匹配阶段查链二维度 A，归档阶段查链二维度 B 与链一，pin 前置校验阶段查链三。阶段定位对了，能省掉大量在错误方向上的往返。

## 边界

- 本文结论来自具体的 Match + Fastlane + 该项目 CI 约定；capability 的启用方式、profile 的存储/加密格式、pin 机制都随团队方案变化，换方案后要重新确认机制，不要照搬命令。
- 「主 App profile 必须重建」的前提是**该 capability 写进了主 App 的 entitlements**。若能力只存在于独立扩展、主 App entitlements 未变，则主 App profile 无需因此重建——判定依据是 entitlements 的实际 diff，不是「接入了新功能」这个笼统事实。
- 复用后台已有 profile 时，仍要以解码后的能力集、证书指纹、有效期为准，不能只看 profile 名字或 `ACTIVE` 状态。
- pin 是 fail-closed 设计：tip 不匹配就拒绝打包，这是保护机制不是 bug。看到 `does not match the pinned SHA` 应当去同步 pin，而不是放宽校验。
- 多分支同步时，本次按优先级只更新了当前在打包的几条集成分支，其余分支暂缓——这意味着暂缓的分支一旦触发打包仍会 fail-fast。是否全量同步由团队按发布计划决定，但「已知会挂却暂缓」必须显式记录，不能当成已修复。

## 证据

- 三次失败分别对应生产日志中的：`No matching provisioning profiles found for 'AdHoc_<bundle>.SiriIntent.mobileprovision'`（match 阶段）；`Provisioning profile "<主 App bundle> AdHoc ..." doesn't include the com.apple.developer.siri entitlement` + `ARCHIVE FAILED` exit 65（归档阶段）；`Match signing: signing repository main does not match the pinned SHA`（pin 前置校验阶段）。
- capability 变更的源头提交：主 App entitlements 增加 Siri capability 的功能提交；随后依次为「MR 归档为 Siri 扩展签名」「更新签名仓库 pin（Siri adhoc profiles）」「bump signing pin（app store profiles）」等修复提交——修复分散在多个提交、跨多日，正是「反复修」的直接证据。
- profile 能力的判定方法：`asc profiles list --output json` 的 `entitlements` 为空；对 `profileContent` 做 base64 解码、抽 XML plist，读 `<key> com.apple.developer.siri` 的有无。App ID 侧用能力列表确认 `SIRIKIT` 已启用。
- 最终修复：新建/复用带 Siri 的主 App profile（adhoc + appstore 两份），Match v2 加密提交，解密回读哈希逐字节一致；签名仓库 main tip 推进到新 commit；三条在打包的集成分支 pin 同步更新，远端回读确认。
