---
title: "判断编译缓存命中率必须用官方诊断数字，别用 Compiling 行数间接推测"
date: 2026-11-30T14:56:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "构建", "CI/CD", "Xcode", "CompilationCache"]
---

## 现象

排查 iOS 构建使用编译缓存（CAS）的效果时，长期看不到命中数字，于是用「构建日志里有多少 `Compiling` 行」「Swift 主模块编译的静默期有多长」这类间接指标推断，得出「日常基本冷编译、命中率很低」的结论，并据此推动更复杂的远端缓存方案。

打开诊断开关后拿到官方数字，结论被推翻：同一台 runner 上本机 CAS 命中率其实约 81%，绝大多数编译任务都从缓存回放。

## 已验证成因

1. **间接指标与真实命中不等价**：一个签名构建的真实官方输出是 `note: 2234 hits / 2748 cacheable tasks (81%)`；而此前数 `Compiling` 行的口径在同一类构建里会随输出格式变化（日志被工具美化成带前缀的行后，老词频统计直接得到 0），完全不能反映命中率。
2. **诊断开关没开就没有官方数字**：Xcode 编译缓存的命中汇总只在 build setting `COMPILATION_CACHE_ENABLE_DIAGNOSTIC_REMARKS = YES` 时输出，日常默认 NO。它由 CI 环境变量 `CI_COMPILATION_CACHE_DIAGNOSTIC_REMARKS` 经共享模板生成到 xcconfig，不是直接的环境变量，也不是代码写死。
3. **状态日志不等于命中日志**：宿主包装器打印的 `state=local-hit` 只表示「本机缓存目录非空、包装器短路、不读远端」，不代表编译任务命中；远端恢复才可能出现 `nas-hit`。把包装器状态当成命中率会得出完全相反的结论。
4. **抓取时机与缓冲**：诊断 remark 与编译 warning 一样由日志工具缓冲，构建还在运行时抓 trace 可能一条都拿不到；必须等 job 终态为 success 再抓。

## 有效恢复

1. 在 CI 项目变量设 `CI_COMPILATION_CACHE_DIAGNOSTIC_REMARKS=YES`（无需改代码，共享模板生成 xcconfig 时读取）。该开关只多输出日志、不改缓存读写逻辑，也不会拖慢构建。
2. 等一个全新的构建 job 跑完，在 trace 里搜两类行：
   - 汇总：`note: N hits / M cacheable tasks (P%)`；
   - 逐条：`note: replayed cache hit: llvmcas://<digest>` 与 `note: cache miss: llvmcas://<digest>`。
3. 抓取脚本要同时匹配两种格式，并且只在 job 成功后读取 trace；不要把 `Compiling` 行数或包装器 `state=` 当命中数据。
4. 若某项优化「效果不好」的结论来自没有诊断数据时的间接推测，开诊断后必须重新验证再下结论。

## 边界

- 本机 CAS 命中率高只说明同 runner 复用充分；远端缓存/x8 类的价值在跨 runner 冷启动场景，不能用热机命中率否定，也不能用冷启动案例推断热机表现。
- 诊断日志量大，长期全开会增加 trace 体积，适合取证阶段开启、拿到样本后按需关闭。
- `COMPILATION_CACHE_ENABLE_DIAGNOSTIC_REMARKS` 是 Xcode build setting（写在 xcconfig），`CI_COMPILATION_CACHE_DIAGNOSTIC_REMARKS` 才是 CI 侧环境变量，两者别混。

## 证据

- 同一工程此前用间接指标判断「命中率低、日常冷编译」；设诊断变量后的第一个新签名构建官方输出 `2234 hits / 2748 cacheable tasks (81%)`，构建正常成功、耗时未异常。
- 同一 trace 的 xcconfig 段显示 `COMPILATION_CACHE_ENABLE_DIAGNOSTIC_REMARKS = YES`，证明项目变量确实传导到构建；包装器状态为 `local-hit`，与「本机命中率高」一致，与「编译冷启动」相反。
- 构建仍在进行时抓 trace 拿不到诊断汇总；等 job 成功后两类日志行都出现，且该 job 的旧口径 `Compiling` 计数为 0，反证间接指标失效。

### 2026-11-30 流水线实测复核

项目变量 `CI_COMPILATION_CACHE_DIAGNOSTIC_REMARKS=YES`（作用域 `*`），两个终态成功 job 的 trace 取到官方汇总，可缓存任务分母均为 2748：

| job 类型 | 包装器状态 | 官方汇总 | 逐条备注 命中 / 缺失 |
| --- | --- | ---: | ---: |
| MR 构建 | `local-hit` | `2224 hits / 2748 cacheable tasks (81%)` | 1757 / 310 |
| push 分析 | `isolated-writer` | `0 hits / 2748 cacheable tasks (0%)` | 0 / 2067 |

- 同一工程、同一分母下，热机 `local-hit` 与隔离冷启动 `isolated-writer` 命中率差异完全来自缓存是否在位，不能互推。
- 逐条备注行（`replayed cache hit` / `cache miss`）合计少于 2748，印证备注受日志缓冲、去重影响；命中率只以汇总行为准。
- 单测、性能采集类 job 的 trace 没有编译汇总，不代表诊断未生效，而是该入口未触发归档构建的备注输出。
