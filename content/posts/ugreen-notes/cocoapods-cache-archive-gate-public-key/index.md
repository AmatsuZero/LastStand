---
title: "缓存归档门禁误拦二进制 SDK 内嵌公钥：精确豁免怎么做"
date: 2026-12-19T16:58:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "CocoaPods", "CI/CD", "构建"]
---

## 现象

某个预热 CocoaPods 下载缓存的 CI job 在 `pod install` 完全成功后失败：

```
ValueError: refusing credential or Git metadata in Release
```

抛自一个归档前校验脚本：它遍历缓存的 `Release`/`External`/`Specs/Release`/`Specs/External` 四棵树，遇到命中敏感文件名（`.git`/`credentials`/`id_rsa` 等）或敏感后缀（`.p8`/`.p12`/`.pfx`/`.pem`/`.key`/`.mobileprovision`）的条目就拒绝归档，防止凭据被打包进跨流水线共享的缓存。同一 MR 的源分支连续多次 retry 都在同一处挂，是确定性失败，不是网络抖动。

## 已验证成因

- 该 MR 升级了一个二进制 SDK 的版本。逐版本比对仓库文件树发现：从某个版本起，SDK 在 `Vendor.xcframework/ios-*/Client.framework/xxx-public.pem` 内嵌了一个 451 字节的 RSA-2048 公钥，`.pem` 后缀命中门禁。
- 文件性质已查明：`-----BEGIN PUBLIC KEY-----`，非私钥、非证书，是 SDK 网关请求混合加密用的公钥（RSA-OAEP 封装 AES 会话密钥 + AES-GCM 加密 body），运行时必需，删掉会破坏功能。两个切片字节一致。
- 对照旧版本无此文件 → 升级才暴露。报错文案只说 "in Release"、不打印文件名，所以要从 MR diff 里升级的 pod 反查文件树。

## 有效恢复

对这一个已知公钥做精确豁免，而不是放宽后缀黑名单。需同时满足全部条件才放行：

1. 树名 == `Release`；
2. 文件名小写精确匹配；
3. 路径**按序**含 SDK 名 / `*.xcframework` / `*.framework` 三个组件（用有序子序列匹配，不是 `set(path.parts)`，否则层级错乱也过）；
4. 合法的单段 `PUBLIC KEY` PEM armor：BEGIN 前、END 后无内容，中间严格 base64；
5. 内容 **DER SHA256** 精确匹配已知值。

关键设计点：

- 用 DER 指纹而非 PEM 文本哈希——DER 对 CRLF/LF、首尾空白、base64 行空白不敏感，指纹的是密钥本身。取法：校验 armor 后把 base64 主体 `b64decode(validate=True)`，再 `sha256(der)`。
- 要求 armor 结构是为了挡裸 base64、孤立 armor 行、以及在公钥后拼接私钥块。
- 私钥、证书、改名、换路径、裸 base64、带注释行、截断 PEM、symlink、其它树——全部仍拒绝。
- 不修改 `SENSITIVE`/`SUFFIXES`，不做纯文件名匹配。

定位手法（脚本不打印具体文件名时）：

1. 从 MR diff 找升级的二进制 pod；
2. `glab api "projects/<url-encoded-path>/repository/tree?ref=<tag>&recursive=true&per_page=200"` 拉该版本仓库全树，按敏感后缀/文件名过滤（per_page 卡 200 可能截断，必要时翻页）；
3. 同样拉旧版本 tag 对比是否新引入；
4. `glab api "projects/<encoded>/repository/files/<url-encoded-path>?ref=<ref>"` 取 raw 确认内容与大小；
5. `openssl pkey -pubin -in <file> -outform DER | openssl dgst -sha256` 取 DER 指纹。

## 边界

- 这是安全门禁改动，动手前先写方案交独立审查（本轮用 copilot 替代不可用的 codex），逐条取证采纳/驳回。审查抓到「有序路径组件」「严格 PEM armor」两点并采纳。
- 审查还指出「黑名单只按文件名/后缀、任意名字的凭据仍可漏过」——这是校验脚本的既有设计，不是本次引入，本改动不扩大该面，属于单独治理议题。
- 若 SDK 未来换 key/改名/改路径，豁免自动失效、门禁重新拒绝，这是期望的 fail-closed 行为，不是 bug。
- 验证：目标模块全量 Python 单测通过（含新增覆盖放行与所有拒绝路径的十余个用例）；另手工构造真实公钥 → 放行、同路径换私钥 → 拒绝，双重确认。
- merge_request_event 流水线 checkout 源分支 head：豁免脚本合进目标分支不会让已在跑的 MR 流水线自动通过，需源分支 rebase 或把改动追加到源分支后重跑。

## 证据

- 失败 job：CocoaPods 缓存预热，`pod install` 成功后挂于归档校验。
- 文件：二进制 SDK 的 `*.xcframework/.../<name>-public.pem`，451 字节 RSA-2048 公钥，两个切片字节一致，DER SHA256 固定。
- 修复：一个 MR 改校验脚本 + 单测，走目标集成分支；本地全量单测与手工放行/拒绝验证均通过。
