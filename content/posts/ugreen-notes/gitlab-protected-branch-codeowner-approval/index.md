---
title: "GitLab 保护分支开 CODEOWNERS 强制审批：更新用 PATCH 不是 PUT，DELETE+POST 也能重建"
date: 2026-12-08T16:50:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "GitLab", "CLI"]
---

## 现象（symptom）

要给组件仓默认分支开启 `code_owner_approval_required`，让 CODEOWNERS 从「只显示 owner」变成「真正卡审批」。同一个 URL 用 GET 查询正常返回 200（能看到 `code_owner_approval_required=false`），但用 PUT 更新一律 404：

- 项目路径用 URL 编码：`PUT projects/<encoded>/protected_branches/main` → `{"error":"404 Not Found"}`
- 换成项目数字 ID：同样 404
- `-f`、`-F`、`--input <json>` 三种传参形式都试过，仍 404

## 已验证成因（verified cause）

该私有 GitLab（18.9.2-jh 系）的 protected branches 更新端点是 **PATCH**，不是 PUT。PUT 命中不到路由，所以 404——与 token 权限、URL 编码、项目 ID 形式都无关，不要往这些方向排查。

容易混淆的一点：protected tags 是**完全没有** update 端点（PUT/PATCH 都 404，只能删了重建，见 `gitlab-protected-tag-update-404`）；protected branches 则是有 update 端点的，只是方法名是 PATCH。两件事结论不同，别互相套用。

另外 `code_owner_approval_required` 是简单布尔字段，PATCH 可直接传；不像 `allowed_to_merge` 需要带记录 id 的数组形式。

## 有效恢复（effective recovery）

推荐用 PATCH，原地更新、无无保护窗口：

```bash
glab api -X PATCH -F code_owner_approval_required=true \
  "projects/<项目>/protected_branches/<分支>"

# 回读确认
glab api "projects/<项目>/protected_branches/<分支>" | jq '.code_owner_approval_required'
```

DELETE + POST 重建也可行（实测有效），但要照原样保留 merge/push 权限，且两次调用之间有极短的无保护窗口：

```bash
glab api -X DELETE "projects/<项目>/protected_branches/<分支>"
glab api -X POST -F name=<分支> -F merge_access_level=40 -F push_access_level=40 \
  -F code_owner_approval_required=true "projects/<项目>/protected_branches"
```

默认分支此前未保护时，直接 POST 创建即可，建的时候带上 `code_owner_approval_required=true`。

## 边界（boundaries）

- 前置条件：CODEOWNERS 文件已经在目标分支生效（承载它的 MR 已合入）。否则开关开了也没有 owner 规则可命中，白开。
- 顺序：先合 CODEOWNERS 代码、再开开关。反过来开会让按旧行为产生的对象被新规则挡住。
- `PUT` 对 protected tags 和 protected branches 都会 404，但成因不同：tags 无 update 端点、branches 方法名是 PATCH。动手前先用 GET 探同 URL，再决定是 PATCH 还是删建。
- 若 owner 名单只有一人，该仓之后所有 MR 都等这一个人批，是单点瓶颈；补 owner 要改 CODEOWNERS 并走 MR。
- 本结论来自实测实例；上游后续版本若补齐 PUT 路由，以实际探测为准。

## 证据（evidence）

- 同一 protected branch URL：GET 返回 200 且 `code_owner_approval_required=false`；PUT 在路径编码、数字 ID、`-f`/`-F`/`--input` 三种形式下均返回 404。
- `PATCH -F code_owner_approval_required=false` 回执 `code_owner=false`、GET 回读 `false`；随后 `PATCH ...=true` 回执 `code_owner=true`、GET 回读 `true`——PATCH 端点可用且直接生效。
- `POST` 创建临时保护分支带 `code_owner_approval_required=true`，GET 回读 `code_owner=true`，证明创建接口也支持该字段。
- `DELETE` + `POST merge_access_level=40 push_access_level=40 code_owner_approval_required=true` 重建后，GET 回读 merge/push 权限与开关开启前一致，`code_owner=true`。
