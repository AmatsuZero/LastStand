---
title: "KMP iOS link cache 跨提交不命中：key 里写了 commit"
description: "KMP iOS 发布包耗时在 4–17 分钟波动，因三层 Link Cache key 均含 commit。改为全量内容寻址并保留隔离后，同内容跨提交可命中。"
date: 2026-12-01T10:57:22+08:00
draft: false
categories: ["绿联工作笔记"]
tags: ["踩坑", "构建", "CI/CD", "KotlinMultiplatform", "Gradle", "XCFramework", "原创"]
---

KMP 共享库的 iOS 发布包每次打新 rc tag 都要重跑近 9 分钟的全量链接，即便相邻提交间源码一个字节没改。排查后发现，问题出在三层缓存 key 都把 `commit` 编了进去，让原本为复用意图设计的机制在跨提交场景下彻底失效。

## 现象

KMP 子模块的 iOS 发布包（`release-ios-pod-build`）耗时在 4~17 分钟之间剧烈波动。拉真实 CI trace 发现：

- 缓存命中的 job 总耗时约 272s；未命中的同类型 job 约 651~1038s。
- 脚本自带的 profile 埋点给出决定性证据：`gradle_total_s=673 configuration_s=5.7 compile_task_sum_s=215 link_task_sum_s=558.6`——**链接 558s 是编译 215s 的 2.6 倍，占构建 83%**。
- 每打一个新 rc tag 就必然走一次 9 分钟的全量链接，即使相邻 rc 之间源码一个字节没改。

## 已验证成因

缓存 key 里写了 `commit`。这套工程有三层 key，全部按 commit 寻址：

1. Runner 外层 cache key：`kmp-ios-link-<scope>-v1-$CI_COMMIT_SHA`；
2. 主后端的 Python `build_key()`：`commit` 直接进 JSON hash；
3. fallback 的 shell `compute_base_key()`：同样含 commit。

具体走查：今天打 rc6，把编好的 framework 存进缓存，key = H；明天打 rc7，源码没变但 commit 变了 → 算出 key = H' ≠ H → 判定"新输入" → MISS → 重新链接 9 分钟。最近 8 个发布 job 的统计是 **5 MISS / 3 HIT**，HIT 的全部是同 commit 重跑或重复 tag。

代码里本来有个好意：`VERSION_NAME` 被排除在 key 外，想让"同一次构建先打 rc、再打 release"复用同一份 framework。但 commit 没排除——rc tag 和 release tag 即使源码完全一样也是两个不同 commit，这条路实际没走到。

## 有效恢复

把 key 从"commit 寻址"改为"输入内容寻址"：

- **全量 tracked 文件按字节哈希**：`git ls-files -s -z` 的全部文件，按 `路径 + git mode（覆盖 exec bit 与 symlink）+ 字节长度 + 字节` 写入 sha256；不按扩展名筛白名单（人工清单必然漏 native header / 静态库 / 构建脚本 / 资源文件）。子模块递归哈希自己的 `git ls-files`，覆盖未提交 checkout 差异。只排除 `VERSION_NAME` 一行（podspec-only）。
- **Runner cache key 去掉 commit，保留 scope 隔离**：`kmp-ios-link-<scope>-v2`。scope 隔离（MR 验证 vs tag 发布分成两个缓存包）恰好挡住"MR job 写入污染正式发布"的信任风险，必须保留。
- **mode 纳入 key**：debug/release 不能共 base key；fallback 侧原本只传 slice 不传 mode，补上 mode 与 SDK build version。
- 两套后端（Python/shell）同步升 schema，一次可接受的冷启动。

验证不能只靠 mock：**两个不同 commit 的独立 checkout，同内容算出同 key；一个 store 后另一个 fetch 命中并解包出 framework**——这是本方案的核心验收，用 `file://` 后端本地实测即可，不需要真 runner。

## 边界（别夸大收益）

- **跨分支"能"复用，但实际只有同输入集才命中**：key 不含分支名/commit，但不同分支源码通常不同（内容 hash 不同），所以绝大多数 rc 之间仍各编各的。24 个历史 tag 里只有 1 个与当日集成分支输入集一致。能稳定命中的是同分支内的重试、重复 tag、rc→release（同 commit）。不承诺普遍提速。
- **外部依赖假 HIT 是既有风险，不是内容寻址新引入**：宿主 Podfile、私有 SDK tag、SNAPSHOT 依赖都不在本仓 `git ls-files` 里。外部产物变化但本仓源码不变时，旧 key 和新 key 都会误命中拿到旧产物。现状 commit key 同样感知不到。彻底解法要解析后的依赖 lock / 制品 sha256 / immutable provenance，属于另一个改动。
- **slice 并发的墙钟是 max 不是 sum**：真机与模拟器两个 Gradle 进程本来就并发启动、逐个 `wait`，砍掉模拟器 slice 不会把墙钟减半（实测 full 双 slice 641~791s 与 device-only 651~937s 区间重叠）。别把"去掉一个 slice"当提速主手段。
- **工作区必须干净**：内容寻址要求"被哈希的输入 = 实际构建输入"，不干净就直接拒绝、宁可冷构建。但 clean 断言只能有一处——重复断言会多消耗一次 mocked `output()` 调用，让按旧调用顺序写的单测 side_effect 错位；这类测试应改为 patch 掉内容指纹函数，只让 side_effect 喂被测函数自己的调用。
- **squash merge 后 `git cherry` 全 `+` 不代表没合入**：commit hash 变了，`is-ancestor` 也会判否。判定要以 MR state=merged + 关键文件逐字节比对为准，别只看这两个信号就保留分支。

## 小结

> **一句话**：缓存 key 应该哈希“真正决定产物的输入内容”，而不是会随每次提交和打 tag 改变的 `commit`；同时要守住干净工作区、scope 隔离和 mode 隔离三条边界，才不会把提速做成假命中。

## 证据

- 发布 job 耗时与缓存命中统计（8 个 job，5 MISS / 3 HIT）；
- profile 埋点 `CI_IOS_SLICE_PROFILE` 的 link/compile 分解；
- 端到端 `file://` 实测：不同 commit 同内容 → 同 key → 跨 checkout fetch HIT；
- codex 方案评审给出 4 个阻塞项，逐条取证后采纳 3 项（Runner cache commit、mode 隔离、生效 CI 输入被排除），驳回 1 项（外部依赖属既有边界）；
- 修复落地后 CI `verify-ios-ci` / `verify-ios-release` / `semgrep-sast` 全绿。
