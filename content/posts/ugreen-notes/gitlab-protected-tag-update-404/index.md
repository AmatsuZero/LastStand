---
title: "GitLab 保护 tag 权限改不动：该实例无 update 端点，只能删掉通配规则重建"
date: 2026-12-01T11:22:19+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "GitLab", "CLI"]
---

## 现象（symptom）

私有 GitLab 组件仓要放开 Developer 打 tag 的权限。当前通配保护 tag `*` 的 create 权限是 Maintainer(40)，想用 API 直接把它改成 Developer(30)：

- `glab api -X PATCH "projects/<encoded>/protected_tags/%2A" -F 'allowed_to_create=[...]'` → `404 Not Found`
- 换成 `-X PUT` → 仍然 `404 Not Found`
- 但同一个 URL 用 GET 查询 → `200`，能正常返回该保护 tag 的详情

同时，另一个现象容易混淆：同一仓库的**保护分支** merge 权限改起来是正常的（`PATCH .../protected_branches/main` 返回 200）。

## 已验证成因（verified cause）

该实例（GitLab 18.9.2-jh 系）的 protected tags REST API 只实现了 `GET` 列表、`GET` 单条、`POST` 创建、`DELETE` 删除四个端点，**没有 update（PUT/PATCH）端点**。所以任何想更新保护 tag 权限的 PUT/PATCH 都命中不到路由，返回 404——与 token 权限、URL 编码都无关。

两个容易误判的细节：

- 通配符 tag 名在 URL 路径里必须用 `%2A`。实测 GET 用 `%2A` 返回 200；字面 `*` 和双重编码 `%252A` 都返回 404。
- 保护分支恰好相反，是有 update 端点的，但参数形式有坑：`-F merge_access_level=30` 这种单数简写对本实例无效（返回 200 但规则不变），必须传数组 `-F 'allowed_to_merge=[{"id":<现有记录id>,"access_level":40},{"access_level":30}]'`（带 id 改现有、不带 id 新增）。

## 有效恢复（effective recovery）

保护 tag 权限只能「删除后重建」：

```bash
# 1. 删除原通配保护 tag 规则（删完到重建之间有一小段窗口）
glab api -X DELETE "projects/<encoded>/protected_tags/%2A"

# 2. 按 Developer 可创建重建；30 是最低信任级别，自动包含 Maintainer
glab api -X POST "projects/<encoded>/protected_tags" \
  -F 'name=*' -F 'create_access_level=30'

# 3. 回读确认
glab api "projects/<encoded>/protected_tags/%2A"
```

期望 `create_access_levels` 为 `[{"access_level":30,"access_level_description":"Developers + Maintainers"}]`。

保护分支 merge 权限则用 PATCH，并回读 `developers_can_merge`：

```bash
glab api -X PATCH "projects/<encoded>/protected_branches/main" \
  -F 'allowed_to_merge=[{"id":<现有记录id>,"access_level":40},{"access_level":30}]'
glab api "projects/<encoded>/repository/branches/main" | jq '.developers_can_merge'
```

## 边界（boundaries）

- 结论只针对 protected tags API；protected branches 有 update 端点，不要套用「只能删了重建」。
- `create_access_level=30` 表示最低可创建级别为 Developer，自动包含 Maintainer/Owner，无需再显式保留 40 那条；`40` 才是仅 Maintainer。
- `%2A` 只对通配符 tag 名必要，普通 tag 名直接写字面即可。
- DELETE 与 POST 之间存在极短的无保护窗口，尽量连续执行、不要中途插入其它操作。
- **必须保留保护 tag**：若为了「让谁都能打 tag」而直接删掉通配规则，依赖 protected tag 注入的 CI 变量（如私有制品仓凭据）将不再注入，发布流水线会失败。
- 该结论来自实测实例；上游后续版本可能补齐 update 端点，动手前先用 GET 同 URL 探测，再决定走 update 还是删建。

## 证据（evidence）

- `GET .../protected_tags/%2A` 返回 200；同 URL 的 `PATCH` 与 `PUT` 均返回 404；字面 `*` 与 `%252A` 的 GET 均 404。
- `DELETE` + `POST create_access_level=30` 返回 `id` 变化、`access_level: 30`、`access_level_description: "Developers + Maintainers"`；随后 GET 回读结果一致。
- 分支 `PATCH allowed_to_merge` 后，`GET .../repository/branches/main` 返回 `developers_can_merge: true`、`protected: true`、`developers_can_push: false`。
- GitLab 官方 Protected tags API 文档列出的端点只有列表、单条 GET、POST、DELETE，无更新端点；与实测一致。
