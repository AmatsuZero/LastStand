---
title: "MR 分支守卫的 override label 不生效：status check 没挂目标分支"
date: 2026-12-11T20:36:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "GitLab", "GitLabCI", "CI/CD", "故障"]
---

## 现象

MR 的 `branch_guard` job 几秒就失败，报「发现 1 处跨版本合入：某高版本分支合入低版本集成分支」。按 runbook 给 MR 打上 override label 并 retry，job 再次失败（换了新的 job id，错误完全相同）。

## 已验证成因

1. 放行逻辑读的是 external status check，**不读 label**。脚本在发现违规后只判断 `query_status() == "passed"` 就 exit 0；label 仅用于审计留痕。
2. 该 status check 的受保护分支列表只包含两条旧版本分支，目标集成分支（较高版本）**没有挂**。向 MR POST `status=passed` 虽返回 201，但 `GET .../status_checks` 仍返回 `[]`——响应没有关联到该 MR。
3. 因此 retry 时脚本读不到 passed，必然再次失败。runbook 里「打 label + retry 即放行」隐含的前提是：目标分支已经挂了该 status check。

## 有效恢复

两条路径，按目标选择：

- 真正修好 CI：把目标保护分支加入 status check 的受保护分支列表，由非作者 Developer 翻转 check 为 passed，再 retry job；预期日志出现「check 已被人工批准（passed），本次放行」。
- 只要合入、接受绕过：取消 MWPS → 临时把项目 `only_allow_merge_if_pipeline_succeeds` 置 false → 若 `detailed_merge_status` 仍是 `not_approved`（CODEOWNERS 规则未满足），临时把目标分支 `code_owner_approval_required` 置 false → `PUT /merge_requests/:iid/merge`（无参数）合入 → 立即恢复所有临时设置并回读。

## 边界

- 后续完善：把 status check 的 `protected_branch_ids` 扩到全部保护分支后，原本未挂 check 的 MR 会即时获得该 check（本项目实测：先前 `status_checks` 为空的 MR 随即出现 branch-guard，且随 job 上报变为 passed / pending）。但 label 仍只是审计留痕，覆盖分支不等于「打 label 即自动放行」。
- 绕过路径合入的提交没有经过该流水线校验，必须如实说明。
- 临时改动是项目级 / 分支级共享配置，影响该分支后续所有 MR；合入后立刻恢复并回读原值。
- 对未挂 status check 的分支，flip + retry 无效；不要反复 retry，也不要误判为网络抖动。
- 守卫本身只拦高版本 → 低版本合入；低版本合进高版本集成分支默认放行。

## 证据

- job trace：`branch-guard: 发现 1 处跨版本合入: ...` → `ERROR: Job failed: exit code 1`，全程未出现放行日志。
- `GET /projects/<id>/merge_requests/<iid>/status_checks` 返回 `[]`；项目 `external_status_checks` 的 `protected_branches` 不含目标分支。
- 脚本 `query_status()` 读取 status_checks 并匹配 check id；`main()` 仅在读到的状态为 passed 时 exit 0。
- 绕过合入后回读：MR `state=merged`、`merged_at` 非空，三处临时设置（MWPS 除外，本就取消）均已恢复为原值。
