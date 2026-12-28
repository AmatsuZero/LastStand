---
title: "Git worktree 的 Hook 路径要区分共享配置和生效配置"
description: "Git 工作树可以用独立的 Hook 路径覆盖仓库的共享默认值。一次安装器回滚暴露了两层配置混读的问题。修复后分别验证生效路径与共享配置是否变化，并保留原有 Hook。"
date: 2026-12-28T10:46:57+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["Git", "踩坑", "构建", "原创"]
---

在一个已有 Git LFS 钩子的 iOS 工程里，提交校验器成功下载并写入文件，却在最后检查时回滚。工作树的 `.githooks` 明明已经生效，错误却是 `CONFLICT shared hook path changed`。

## 先看 Git 实际用哪个路径

```bash
git config --show-scope --show-origin --get-all core.hooksPath
git config --local --includes --get-all core.hooksPath
git rev-parse --git-path hooks/commit-msg
```

第一条显示各配置作用域及来源。第二条只读仓库共享配置。第三条给出当前工作树的实际 Hook 路径；还要检查目标文件是否存在、是否可执行，并用真实提交确认它被调用。

这个样本已启用 `extensions.worktreeConfig`。共享配置给出一个旧的绝对路径，工作树配置覆盖为 `.githooks`。安装器把共享值与生效路径直接比较，误判共享值在安装期间发生了变化。两处值可以同时存在，且从头到尾都没有变化。

## 把两个检查分开

修复后，安装前记录共享 Hook 配置，验证阶段只判断它有没有变化；同时独立核对 Git 实际解析到的路径、已安装脚本与可执行位。共享值真的被并发修改时，仍停止或回滚。

旧版在实际 iOS 工作树上复现回滚。同一机器上，修复候选用本地 Git 镜像冷装并在禁用网络传输后重跑，均核验了实际 Hook。原有 Git LFS 钩子与两份配置的摘要一致。严格模式下，缺任务关联的提交被拒绝，HEAD 未变；符合豁免规则的提交正常完成。这个结果覆盖了本机工作树，远端版本分发和 CI 分开验收。

## 经验教训

定位多工作树配置问题时，分别回答两个问题：当前工作树用的是哪个值，安装期间哪个值发生了变化。不要为了让检查通过去改共享 `core.hooksPath`，否则可能影响同仓库的其他工作树。
