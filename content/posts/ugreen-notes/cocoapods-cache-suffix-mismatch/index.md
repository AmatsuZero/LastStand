---
title: "CocoaPods 缓存约一半 MISS：一次把构建拆进子流水线引发的 key 后缀错配"
description: "iOS 合并请求约一半构建读不到 CocoaPods 缓存：构建拆进子流水线后，缓存生产与消费分处两条流水线，后缀对不上。修复让子流水线自建 warm，build 等待后同上下文配对，恢复命中。"
date: 2026-12-16T19:01:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "CocoaPods", "CI/CD", "GitLab", "构建", "原创"]
---

一次 iOS 合并请求的流水线里，签名 IPA 构建 job 约有一半概率读不到 CocoaPods 下载缓存，从命中时的十几秒退化成逐 pod 重下、多花几分钟。问题持续了一个多月，跨过了两代修复。最终定位到不是缓存损坏、不是预热不足，而是把构建拆进子流水线后，缓存的生产者和消费者落进了不同的 protected 上下文。

## 起点：从哪次改动开始

这条线索要分两段看。

第一段是 2026-11-23 引入 `cocoapods-review-v1` 缓存命名空间的改动（把 CocoaPods 下载缓存跨 macOS runner 共享）。它带来的问题是同一条流水线内 warm 与 build 并行、build 在新 key 写入对象存储前就去读，必然扑空。这一段在 11-30 已经用「给 build 加 `needs: warm`（optional）」修掉。

第二段才是本文的主角。2026-12-07 的一次 CI 改动（把必需单测固定到一台 Mac，把包体积报告改到另一台 Mac 后台运行）引入了 `start_mr_size` trigger 和一个新的子流水线配置文件 `app-size-mr.yml`，并把 `build_mr_ipa` 定义成了 `needs: []` 的裸版本放进子流水线。从这天起，一个普通 MR 会拆成两条流水线：

```mermaid
flowchart TD
  MR[一次普通 MR] --> MAIN[主流水线<br/>source=merge_request_event]
  MR --> SUB[子流水线<br/>source=parent_pipeline<br/>由 start_mr_size trigger]
  MAIN --> WARM[warm_cocoapods_review<br/>锁文件变化时上传缓存]
  MAIN --> UT[unit_tests / review 等]
  SUB --> BUILD[build_mr_ipa<br/>needs 为空，直接读缓存]
  SUB --> SIZE[analyze_app_size_mr]
  WARM -. 缓存对象 .-> BUILD
```

注意那条虚线：生产缓存的 warm 在父流水线，读缓存的 build 在子流水线。两者不在同一条流水线里，之前加在父流水线 build 上的 `needs: warm` 修复自然覆盖不到这里。这就是问题真正开始的时间点——12-07，不是更早的 11-23。

## 现象与排查

现象很稳定：批量抽样半个月里每天每台 runner 的 build job，约一半报 `Failed to extract cache`，另一半 `Successfully extracted cache`。失败的 trace 是：

```text
Checking cache for cocoapods-review-v1-<hash>-non_protected...
WARNING: file does not exist
Failed to extract cache
```

presigned URL 正常、没有 tar 错误，`WARNING: file does not exist` 的含义是**这个 key 的对象在对象存储里不存在**，不是归档损坏、不是网络超时。缓存扑空时 RN 组件从命中时的约两秒变成逐个 git 预下载的两百多秒。

先排除了几个想当然的原因：不是 runner 分配（两台 runner 同期都这样）、不是排队变长、不是构建路径变多。真正有用的取证是把 job 按它所属的流水线分组：

- 同一 MR 的 warm 跑在 `merge_request_event` 主流水线（如 pipeline A），build 跑在 `parent_pipeline` 子流水线（如 pipeline B），两者同一 commit、同一 ref。
- 子流水线的 job 列表里**只有** build 和包体积分析，**没有 warm**。
- build job 的 `needs` 字段是空的——11-30 那批 `needs: warm` 修复只加在父流水线那份 build 上，子流水线这份压根没加上。
- 同一个 lock hash，warm 上传的 key 后缀是 `-protected`，子流水线 build 读的是 `-non_protected`。

> **结论**：直接触发点是缓存 key 的生产者与消费者不在同一条流水线；先前加的 `needs` 依赖跨不过流水线边界，且 key 的有效后缀在两个上下文里对不上。

## 一次被推翻的根因判断

排查中我最初写下的根因是「`CI_PIPELINE_SOURCE` 不同导致 protected 后缀不同，所以 warm 传 `-protected`、build 读 `-non_protected`」，并把这个因果链当成闭环写进了排查记录。方案交给独立审查后，其中三条判断被推翻：

1. 「pipeline source 不同导致后缀分叉」证据不足。缓存配置里早有注释说明，维护者的 MR 流水线也会拿到与受保护 ref 相同的后缀；后缀还取决于触发者身份、权限、ref 的保护状态，不能只看 source 下结论。
2. 「子流水线没有 warm，所以 build 必然 MISS」不成立。缓存是跨流水线持久的，历史流水线写过相同有效 key 时仍能命中；反过来，即使有 warm，也可能因为后缀、上传失败或时序而 MISS。
3. 「后缀错配解释了全部约一半 MISS」尚未证明。它解释了观测到的样本，但没有证据排除其它贡献因素。

修正后的根因表述克制得多：

> **根因**：普通 MR 的子流水线 build 缺少同一缓存命名空间内可靠的生产者，以及明确的生产—消费顺序。已观察到父子流水线缓存后缀错配，但后缀计算的具体决定因素及其对整体 MISS 的贡献比例仍待验证。

这段反复值得单独记一笔：**不要因为现象能自洽就把因果写成闭环**。尤其是「A 和 B 同时出现，所以 A 导致 B」这类推断，在缓存、权限、调度这类多因素系统里极易翻车。

## 修复：在同一条流水线内生产并消费

既然问题出在生产者与消费者分处两条流水线，修复方向就是让它们回到同一条流水线。最终采纳的方案是：

1. 父流水线的 trigger job 在锁文件变化时，用一个显式标志 `APP_SIZE_WARM_COCOAPODS=1` 传给子流水线。判断锁文件变化放在父流水线，因为父流水线是 `merge_request_event`，diff 基准明确；子流水线是 `parent_pipeline`，`rules:changes` 的基准不确定、可能恒匹配，于是子流水线只读标志、不自己判断变化。
2. 子流水线给 warm job 增加一条规则：当来源是 `parent_pipeline` 且带这个标志时才创建 warm。
3. 子流水线的 build 用 `needs` 指向这个 warm（`optional: true` 保证没有 warm 的 MR 仍能构建），确保缓存上传完再读。

```mermaid
sequenceDiagram
  participant P as 父流水线 trigger
  participant S as 子流水线
  participant W as 子流水线 warm
  participant B as 子流水线 build
  participant O as 对象存储缓存

  P->>S: 锁变化，传标志 APP_SIZE_WARM_COCOAPODS=1
  S->>W: 标志命中，创建 warm
  Note over W,B: 同一 parent_pipeline、不同构建机<br/>缓存挂在共享对象存储，靠相同 key 后缀命中
  W->>O: 上传 key = cocoapods-review-v1-HASH-后缀A
  W-->>S: warm 完成
  S->>B: needs warm 满足，开始构建
  B->>O: 读 key = cocoapods-review-v1-HASH-后缀A
  O-->>B: Successfully extracted cache
```

关键点在于：warm 和 build 现在处在同一条 `parent_pipeline` 里、用同一份缓存模板，因此拿到相同的有效 key 后缀。**修复的正确性不依赖于搞清后缀到底由什么决定**，只依赖于「同一流水线内生产者与消费者拿到相同 key」这一已验证的事实。这是绕开不确定因素的设计思路：与其控制一个你搞不清的变量，不如让双方在完全相同的上下文里取值。

这里要澄清一个容易误解的点：上面说的「同一条流水线」指的是同一个 `parent_pipeline`，**不是同一台构建机**。验证时实测到，warm 被调度到跑单测的那台 Mac，build 却被调度到跑包体积分析的那台 Mac，两者并不在同一台机器上。缓存之所以仍能跨机命中，是因为这类下载缓存挂在 runner 级的共享对象存储上，两台 Mac 读写同一个命名空间，只要 key 相同就能取到同一份归档。

> **说明**：这次修复真正依赖的是「warm 与 build 在同一个 `parent_pipeline` 里、protected 上下文相同、key 后缀相同」，而不是「生产者和消费者在同一台机器」。反过来，即便把两台机器的缓存路径凑成一样、却让两者留在两条不同流水线，后缀仍会分叉、依然 MISS——机器维度不是这次修复的关键变量。

## 验证

验证必须用改动后的真实产物，不能拿改动前的旧样本。做法是在含修复的分支上临时改一下 `Gemfile.lock`（在 PLATFORMS 段加一个无害的旧平台声明，`bundle check` 实测通过），让父流水线的 `rules:changes` 命中，从而把标志传下去。验证 MR 验完即关。

trace 给出的决定性证据：

```text
# 子流水线 warm（修复前根本没有这个 job）
Uploading cache.zip to .../cocoapods-review-v1-<hash>-protected
Created cache

# 子流水线 build
Checking cache for cocoapods-review-v1-<hash>-protected...
Successfully extracted cache
```

同一个 hash、后缀一致、缓存命中。修复前同一场景是 build 读 `-non_protected` 然后 `Failed to extract cache`。

## 经验教训

- **拆流水线要成对迁移生产—消费关系**。把一个 job 从主流水线挪进 trigger 子流水线时，不能只挪 job 本身；它的 `needs`、缓存生产者和消费者、以及那些判断锁文件变化的 `rules:changes` 都要一起审视。本次的 bug 就是 job 挪走了、`needs: warm` 还留在主流水线那份上。
- **`needs` 不跨流水线边界**。写在父流水线 job 上的依赖，对子流水线里的同名 job 无效。同名不等于同一份定义——这个项目里 `build_mr_ipa` 在主、子流水线各定义一次，是两份独立配置。
- **跨流水线的 `rules:changes` 基准不可靠**。判断文件是否变化，放在 diff 基准明确的 `merge_request_event` 主流水线；子流水线用父级传来的显式标志，比自己猜 diff 基准稳。
- **先质疑因果，再下结论**。三个被推翻的判断都源于「观测到了相关性就写成因果」。独立审查的价值在于逼你逐条拿代码和证据核对，而不是接受一个讲得通的故事。
- **绕开不确定变量，而不是控制它**。后缀由什么决定始终没完全搞清，但只要让生产者和消费者在同一上下文取值，修复就成立。能绕开的不确定性，不必强行攻克。
- **验证要触发真实路径**。本次修复只在「锁文件变化」时生效，不改锁文件的 MR 走的是老路径、跑全绿也不能证明修复有效。构造一个命中条件的临时 MR，比对改动前后的 trace，才是端到端证据。
