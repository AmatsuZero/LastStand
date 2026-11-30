---
title: "iOS Assets.car 大资源定位：assetutil 展开到具体图片"
date: 2026-11-30T09:30:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "CI/CD", "macOS", "构建"]
---

## 现象

包体积预检把某个资源 bundle 报成单个 `Assets.car`（百 MB 级），只能说"这个 bundle 大"，答不出"哪张图片变大"。该 bundle 由外部 Pod 以编译好的二进制资源包引入，主工程源码树里没有原始 `xcassets`，MR 源 diff 也检不出具体图片。

另一个发作形态：只改了 CI 配置文件的 MR 也被报出 2.2 MB 的资源告警，而报告列的仍是 `xxx.imageset` 聚合项、不是具体图片。这同时暴露两个问题——告警判定只看绝对值、不看增量；主 App 自身的 car 展开结果从未注入。

## 已验证成因

asset catalog 编译期会把一个 bundle 里所有 imageset 合并成单个 `.car`，包分析工具的 JSON 对 bundle 只能给出 `files: [{name: Assets.car, size: ...}]`，看不到内部条目。

macOS 自带的 `assetutil --info <Assets.car>` 输出 JSON 数组，每个 rendition 含 `AssetType`、`Name`、`RenditionName`、`SizeOnDisk`、`SHA1Digest`。实测某真实 car：6295 个 rendition、808 个唯一 `Name`，`SizeOnDisk` 聚合 125.5 MiB，与 126 MB 的 car 文件体积吻合。说明按 `Name` 聚合可以还原"每张图多大"，`SHA1Digest` 还能判断同一张图内容是否变化。

## 有效恢复

1. 解包 IPA 后，对 `.app` 内**所有** `.car`（不按 car 体积、也不按单图大小过滤）跑 `assetutil --info`，按 `Name` 聚合 `SizeOnDisk`，**全量**写回包分析 JSON 对应 bundle 的 `carImages`（含 size / renditions / sha1s）。
2. 当前分支与目标分支基线在**同一处**生成该字段，报告就能按图片名比对大小增长，定位"哪张变大"。
3. **采集全量、告警按变化**：数据层全量入库（实测 5 个 car / 上千张图），保证任一资源日后变大都可检出；告警判定只在「相对基线新增或变大且 ≥2 MiB」时触发，稳定的大资源不重复报。否则用「当前体积 Top N」代替变化判定，会让稳定的大图每次 MR 都出现在报告里，等于「大于阈值就报」的噪音。阈值是噪音过滤，不是告警依据。
4. **「变大」必须判增量，不能只看绝对值**：新增资源（基线无此项）按绝对值 ≥2 MiB 告警；已有资源需相对基线**变大 ≥1 MiB 且总量 ≥2 MiB** 才告警。否则一个稳定的 2.2 MB 资源，两次独立构建间波动约 100 KB 就会被误报——只改 CI 文件的 MR 正因此中招。增量阈值做成可配参数并写入结果 JSON，便于核查与调参。
5. 关键实现点：
   - 从 `.bundle` 路径取 bundle 名要用 `stem` 而非带后缀的 `name`，否则与包分析 JSON 里的 bundle 名匹配不上，展开会**静默失效**（本地测试捕获到这个坑）。
   - **主 App 根目录的 `Assets.car` 要映射到包分析 JSON 里主 App component 下的 `Main` bundle，而不是 `.app` 目录名**：这是同一个"名字匹配不上导致静默失效"的坑，且主 App 的 car 通常是最大的一个（实测约 58 MB）。修复 `.bundle` 时若只处理了 `.bundle` 后缀、漏了 `.app` 根目录，同类 bug 会二次发作。
   - **映射主 App 不能用裸 `Main`**：几乎所有 framework component 都有一个同名 `Main` bundle，若展开图以裸 `Main` 为键、注入时按 bundle 名全局匹配，会被注入到每个 component 的 `Main`（实测 18 个 module 都拿到同一张 4.4 MB 图并重复告警）。要用带 component 前缀的专属键（如 `<app_dir.stem>/Main`）只命中主 App 那一个 bundle，其余 bundle 仍按裸名匹配。
   - `assetutil` 不在 PATH 时跳过展开、不阻塞主流程。
   - 重复执行要按图片名去重，保证幂等。

## 边界

- `SizeOnDisk` 是 rendition **解包后的落盘字节数**，不是入包体积：car 有压缩与去重，不能拿它解释 IPA 增量。
- 同一 `Name` 的多个 scale / idiom / appearance 变体会合并成一条，这是"一张图"的合理粒度，但不是单个 rendition 的大小。
- 历史基线没有 `carImages` 时，**不应把当前所有图片当成"新增"告警**（否则又变成一次性噪音洪流）；此时跳过图片告警，重建一次基线后才能按图判定新增/变大。判断要**按 (module, bundle) 粒度**做，而不是全局「任意 bundle 有明细就算有」：基线可能只有部分 bundle（如外部 Pod 的资源包）有明细，而主 App bundle 没有；此时首次展开主 App 会把它的所有大图误判为新增。缺哪个 bundle 的明细就跳过哪个 bundle，待基线重建后再按图比对。
- 「变大 1 字节」不等于值得告警：CI 每次 push 都重新打完整包，稳定资源在两次构建间会有字节级波动。必须给"变大"设增量门槛（如 1 MiB），否则报告与钉钉通知会被同一批稳定大资源反复触发。判断某条告警是否为误报，先看 JSON 里该项的当前绝对值与基线值之差，而不是只看当前绝对值。
- 图片名是编译后的 imageset 名（源文件常为 pdf/png，如 `cct_home_small` ← `cct_home_small_light.pdf`），来自二进制 Pod bundle，主工程源码里 grep 不到，要报出来源提示，避免开发者白找。
- `assetutil` 仅 macOS 自带；非 macOS 环境需另找解析手段（如第三方 car 解包库）。

## 证据

- 实测 `assetutil --info`：6295 rendition / 808 唯一 Name / `SizeOnDisk` 总和 125.5 MiB vs car 文件 126 MB；真机包共 5 个 car（`UHCommonImages` 126 MiB / `UHCareImages` 3.5 MiB / 3 个小 car），全量展开约 1300 张图。
- 端到端验证告警语义：全量入库后，稳定不变 → 0 告警；新增 9 MB json → 报出；某图变大 5 MB → 报出该图；基线无 car 明细 → 0 图片告警。
- 聚合单测、全量注入（含小图）幂等测试、真实 car 解析测试均通过；bundle 名后缀导致注入失败的问题由测试捕获并修复。
- 增量阈值端到端验证：2.18 MB 资源波动 50/100 KB 均 0 告警，增量恰达 1 MiB 才报出；新增 2.5 MB 资源不受增量阈值影响；car_image 变大同理。
- 主 App car 映射回归验证：对 7 类真实 car 路径（主 App 根 `.app`、5 个 `.bundle`、1 个 `.appex`）的 bundle 名映射全部正确，并补了"主 App 展开图确实写进 Main bundle"的注入测试。
- 同名 `Main` 污染的实测与修复：裸 `Main` 映射导致 18 个 component 的 `Main` 各拿到 862 张相同图片、同一张 4.4 MB 图被报 18 次；改用 component 限定键后，用真实 package 结构回放确认只有主 App component 拿到展开图。
- 最终 CI 端到端：修复全落地后的 MR pipeline 跑 analyze 成功，评论从「18 module × 862 图」变为「未检出 ≥2MiB 的新增或变大资源」，结果 JSON `count=0`。
