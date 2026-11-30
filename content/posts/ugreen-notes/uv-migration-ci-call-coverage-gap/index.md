---
title: "CI Python 切 uv 的统计盲区：只扫单文件会漏掉脚本内部与 local include"
date: 2026-11-30T12:19:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "CI/CD", "GitLab", "构建", "依赖"]
---

## 现象

CI Python 统一切到受控 uv 的迁移完成后，结论报告称"CI 里所有 Python 调用都已切换"，但事后核查发现仓库里仍存在写死的 Homebrew Python 绝对路径，以及大量裸 `python3 <script>` 调用——它们都在真实的 CI 执行路径上。

## 已验证成因

迁移的统计口径是**单个 CI 配置文件**里 `python3` 的出现次数，漏掉了两类实际执行路径：

1. CI 里 `bash xxx.sh`，shell 脚本内部再调用 `python3`——不在被扫描的那一个文件里。
2. 通过 local include 引入的独立 YAML 文件——它们是另外的文件，同样没被统计。

还有一类反例要分清：自举期调用（如 provisioning 阶段装 JDK 的脚本）是有意保留裸 `python3` 的，不能因为发现"还有遗留"就把这些豁免也一并改掉；但也不能拿这些豁免当借口，把真正的盲区视而不见。

## 有效恢复

1. 按**执行路径**全仓扫描：CI 主文件 + 所有 include 进来的 YAML + 被 CI 直接 `bash` / `make` 调用的 shell、Makefile / Rakefile，而不是只 grep 一个文件。判据是"谁会被 CI 真正执行"，不是"哪个文件看起来像 CI 配置"。
2. 改完后本地实跑受影响的单测，不要只靠 `bash -n` 或 CI lint——lint 只校验 YAML 结构，不执行 shell。
3. 测试沙箱常把项目根指向临时目录、没有 wrapper 脚本，需在被调用脚本里加显式 fallback 到 `python3`；真实 CI 里 wrapper 一定存在，严格走 uv。注意 fallback 的定义要放在项目根变量赋值**之后**，否则变量还没定义就判断，真实环境也会误降级。
4. 对多行 shell / heredoc，要加载配置后断言字符串里保留换行；`glab ci lint` 通过只说明结构合法。

## 边界

- wrapper 对 `-u`、`- <<'PY'` heredoc、`-m <module>` 三种形式都兼容，可放心替换裸 `python3` 的等价写法。
- YAML list item 若以引号开头、后面还跟额外 token（形如 `- "..." arg`），是非法 YAML，解析会报 `did not find expected '-' indicator`；改用 `>-` 折叠块保持 shell 语义。
- 本地开发脚本（不在 CI 执行路径）是否切换 uv 按需决定，不必为了"全仓一致"扩大改动面。
- 有意豁免的调用要在文档与 MR 描述里写明理由，避免下一轮重复排查。

## 证据

- 收口改动覆盖 10 个文件（2 处硬编码路径、约 20 处脚本内调用、若干 CI 配置调用），本地全量 945 项测试通过、1 项跳过，与基线一致。
- 参数兼容性实跑：wrapper 的 `-u`、heredoc、脚本+参数三种形式均正常，解释器为锁定的 3.12。
- 首次改动曾因 fallback 定义位置错误、测试沙箱缺 wrapper、YAML 引号开头三项问题导致 11+2 项测试失败，均靠本地实跑发现并修正后才提交——再次印证"本地验证生效"是提交前的硬门槛。
