---
title: "GitLab 18.9 MR approval_rules 不返回项目级继承规则：必须改读 approval_state"
date: 2026-12-22T18:10:00+08:00
draft: true
description: "GitLab 18.9.2-jh 中 MR 的 approval_rules 接口不会返回从项目级继承的受保护分支审批规则，自动指派 Reviewer 或校验必审规则时必须改读 approval_state 接口的 rules 数组。"
categories: ["绿联工作笔记"]
tags: ["踩坑", "GitLab", "CI/CD", "CLI"]
---

## 现象

在自托管 GitLab 18.9.2-jh 上，为某受保护分支新增项目级 Approval Rule（`rule_type: "regular"`、`approvals_required: 1`、指定 `protected_branch_ids` 与 `users`）作为 Branch Owner 后：

- 在项目级 `GET /projects/<project_id>/approval_rules` 可以看到新建规则；
- 但在目标分支指向该受保护分支的 MR 上，调用 `GET /projects/<project_id>/merge_requests/<mr_iid>/approval_rules?per_page=100` 只返回 MR 级规则（如 `code_owner`、`any_approver`），**不包含**刚创建的项目级受保护分支规则；
- 结果 CI 自动指派 Reviewer 脚本读不到 Branch Owner，静默跳过指派。

## 已验证成因

在 GitLab 18.9.2-jh 上：

1. `GET /projects/<project_id>/merge_requests/<mr_iid>/approval_rules` 仅返回挂在该 MR 自身的规则（例如 `code_owner` 规则、MR 级手动覆盖的 `any_approver` / `regular` 规则），不包含从项目级继承下来的 Protected Branch Approval Rule。
2. `GET /projects/<project_id>/merge_requests/<mr_iid>/approval_state` 才会返回当前 MR 实际生效的完整规则集，结构为 `{"approval_rules_overwritten": <bool>, "rules": [...]}`，其中 `rules` 内的规则对象同样包含 `id`、`name`、`rule_type`、`approvals_required`、`overridden`、`users`（含 `id`、`username`、`state`）与 `eligible_approvers`。
3. 同一项目下 `approval_rules_overwritten: true` 的 MR（曾被人工在 MR 层面覆盖过审批规则）即使在 `approval_state` 中也不会再继承项目级 Protected Branch 规则。

## 有效恢复

- 将读取 MR 生效审批规则的接口从 `GET /projects/<project_id>/merge_requests/<mr_iid>/approval_rules?per_page=100&page={page}` 切换为：

```text
GET /projects/<project_id>/merge_requests/<mr_iid>/approval_state
```

- 校验响应为 `dict` 且 `rules` 为 `list` 后，从 `rules` 中筛选：
  - `rule_type == "regular"`
  - `approvals_required > 0`（且非 `bool`）
  - `not rule.get("overridden")`
  - 仅提取显式配置的 `users`（要求 `id` 为非 `bool` 整数、`username` 非空字符串，且若带 `state` 字段须为 `"active"`），避免误把 `code_owner`、`any_approver`、`report_approver` 或大组 `eligible_approvers` 全量拉为 Reviewer。
- 无需再为该接口维护多页 `per_page=100&page={page}` 分页循环。

## 边界

- **MR 级覆盖会绕过项目级继承**：当项目设置 `disable_overriding_approvers_per_merge_request` 为 `false` 时，已有或新建的 MR 若触发了规则覆盖（`approval_rules_overwritten: true`），`approval_state.rules` 中也不会出现项目级 Protected Branch 规则。若业务要求严禁绕过，需单独评估关闭该选项。
- **作者自审边界**：项目开启 `merge_requests_author_approval: true` 时，规则里只配 1 名负责人不会卡死其本人发起的 MR；若关闭作者自审，规则需配至少 2 人（主负责人 + 备份人，`approvals_required: 1`）。
- **审批权与合入权分离**：Approval Rule 只控制 Merge 按钮是否解禁；负责人 Approve 后，所有具备保护分支 `Allowed to merge` 权限的成员仍可点 Merge。
- **`glab api` 传数组字段坑**：较新版本 `glab api` 默认以 JSON body 发送 `-f` / `-F` 参数，传 `-F "user_ids[]=<user_id>"` 会报错 `a field name containing a bracket is not supported in a JSON request body`。应改用 JSON 数组语法：

```bash
glab api -X POST "projects/<project_id>/approval_rules" \
  -f name="Branch Owner - <target-branch>" \
  -F approvals_required=1 \
  -F 'user_ids=[<user_id>]' \
  -F 'protected_branch_ids=[<protected_branch_id>]'
```

- **非 `regular` 规则过滤**：GitLab 18.9.2-jh 也会在 `approval_rules` / `approval_state.rules` 中一并返回 `rule_type: "code_owner"`（注意：`approval_rules` 中 `approvals_required` 可能显示为 `0`，而 `approval_state` 中显示实际要求的 `1`），因此若同时解析 `CODEOWNERS` 文件，必须按 `rule_type == "regular"` 过滤避免重复。
- **未验证范围**：尚未验证被 blocked/deactivated 账号在 `PUT /merge_requests/<mr_iid>` 中传入 `reviewer_ids` 是否会整批报错，当前实现已防御性地在 `approval_state` 提取阶段跳过 `state != "active"` 用户。

## 证据

- 对照同一未覆盖规则的 MR（`approval_rules_overwritten: false`）执行只读查询：
  - `approval_rules` 仅返回 `code_owner` 条目，不含新建的项目级 `regular` 规则；
  - `approval_state` 的 `rules` 中同时包含新建的项目级 `regular` 规则（`approvals_required: 1`、`overridden: false`、`users` 含 `id`/`username`/`state: "active"`）与 `code_owner` 条目。
- 对照另一条已覆盖规则的 MR（`approval_rules_overwritten: true`）执行只读查询：`approval_state.rules` 中不含该新建项目级规则。
- 将真实 `approval_state` 响应传入解析函数后，正确提取 `[(<user_id>, '<owner>')]`。
- 单元测试覆盖 `approval_state` 响应结构、非 `dict`/非 `list` 异常处理、`users` 非 list 防御与非 `active` 用户过滤，全量通过。
