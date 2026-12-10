# 修复知乎 adopt 认领已发布文章失败

> 经 codex 静态复审（gpt-6.2-astra，xhigh）逐条核查后修订。复审结论：原稿不能进入实现，本稿已按 6 点意见修正。

## 背景与目标

混元 3D 文章（知乎 ID `2114389325953634915`）由用户在知乎网页手动发布。本地状态文件 `scripts/syndicate/state/zhihu/synd-3ff93e44.json`（**实际路径** `scripts/syndicate/state/zhihu/synd-3ff93e44.json`）被手工改为 `published`，`remote_content_hash` 为 null、`images` 为 `{}`。期望用 `adopt <文章url> --platform zhihu` 正规认领以回写这两个字段，但连续 4 次失败。

目标：让 `adopt` 对已发布文章的认领稳定可靠，并在失败时给出可诊断现场；不牺牲 owner（归属）安全语义；不碰 `content/posts/**`；修复单独提交、不 push。

## 已确认事实（区分证实与推测）

**已证实：**
1. 报「知乎正式页未能回读」时，`openEditor(id)` 已成功（否则会报「编辑页未就绪」），`inspect()` 进入已发布分支，`inspectPublic(id)` 已创建 reader 标签页，失败在正式页轮询。
2. `readPage.published` 在编辑器有可见「更新」按钮时也为真；`inspectPublic` 谓词只核对 `id/published/title/text/images`，不校验路径必须是 `/p/<id>` 且 `editor === false`。同 ID 的编辑页**可能**被误收为正式页——这是源码可证的缺陷。
3. `[].every(...)` 对空数组为真，正文刚出现、图片节点尚未渲染时可能返回不完整快照。
4. `waitFor` 超时只抛固定 message，丢弃最后一次采样现场（pathname/id/login/editor/article/text/图片数）——诊断缺陷。
5. codex 复审确认：不能去掉 `openEditor`——`owned` 语义是「本次会话能打开同一 ID 的编辑器」，匿名公开页无法证明账号有编辑权限。
6. 一次底层 MCP 匿名探测在 6 秒时读到公开页全部就绪（含回链解码后精确匹配 `hit.permalink`）。**这只证明那一次采样满足条件，不代表四次失败时的 reader 采样也满足。**

**待验证（不得当作结论写入实现说明）：**
- 四次「正式页未能回读」的具体运行时诱因：错标签页、跳登录页、正文未就绪还是图片未加载。修复后的带现场错误信息才能定性。

## 根因

由两类缺陷导致，但**不宣称已定位四次失败的具体诱因**：

**A. 页面类型混淆（源码可证的缺陷）** — 见已证实 2、3。收紧谓词能拒收错页；若 reader 一直停在错页，仍会超时——两者效果不同，修复不承诺"已恢复本次故障"。

**B. 错误不带现场（诊断缺陷）** — 见已证实 4。

## 修复方案（做小：复用现有字段，在 reader 边界统一判定）

### 1. `zhihu-browser.js` — reader 边界的页面判定与回链等待

- 不新增通用页面类型框架。复用 `page.url`（`readPage` 已返回 `location.origin + location.pathname`）、目标 `id`、现有 `editor` 字段，在 `readPage` 里只补**正文容器证据**：`article`/正文根节点是否存在（当前 `root` 已计算但未返回是否为 article 根，补一个布尔即可）。
- 在 `inspectPublic` 的**同一份采样**上统一判定：
  - 正式页证据 = origin 为 `zhuanlan.zhihu.com` + pathname 为 `/p/<id>`（容忍末尾 `/`）+ 无编辑器 + 正文根节点存在。
  - 取代当前 `item.published` 作为正式页判据；`published` 布尔仍保留输出（`projected` 依赖它）。
  - `missing` 短路仍保留，但要求缺页证据归属目标（同 origin/ID 的明确缺页标记），避免错标签的 `missing:true` 被当成"目标已删除"。
- `inspectPublic(id, { sourceUrl } = {})`：提供 `sourceUrl` 时，额外要求 `shape.links.includes(sourceUrl)`（`contentShape` 已解码 `link.zhihu.com?target=`）。仅 adopt 传 `sourceUrl`。
- `inspect(id, { publicOnly, sourceUrl })` 透传 `sourceUrl`。

### 2. `zhihu-browser.js` — 失败原因来自同一采样，不建通用诊断机制

- `waitFor` 的 `test` 仍返回布尔；但为正式页判定提供一个**针对该次采样**的原因函数（同一对象输入，返回"未满足条件的简短描述"），超时时把最后一次采样的：`pathname`、`id`、`login`、`editor`、正文根节点、`textLen`、`imgsLoaded/imgsTotal`、以及该原因函数的结果，附加到错误 message。
- 最后一次为 `null`/字符串时如实标注；`pathname` 从 `url` 提取。
- 保留：`pageError` 限流优先级、传输异常原样抛出、`allowTimeout:true` 短等返回 null（提交后等待路径）。

### 3. 保留既有语义，不全局收紧

- `openEditor` 保持两条入口：`createDraft` 无 ID → `/write`；有 ID → `/p/<id>/edit`。**不改**为统一 `/p/<id>/edit`，否则 `createDraft` 永远等不到就绪。
- 编辑器上 `published:true` 的既有语义不变（`writeDraft(update)` 与更新提交依赖它）。
- `projected` 不改（正式页仍输出布尔 `published:true`、`shape` 来自文章正文）。
- `checkSnapshot` 不全局收紧为正式页 URL：更新稿合法使用 `/edit` + `published:true`。精确回链检查在 `adopt()` 里仍于 `checkSnapshot` **之后**进行，保留（也覆盖草稿认领）。
- `cli.js` 不改（已传 `sourceUrl = hit.permalink`）；状态 schema/fingerprint 算法不改。

### 4. `zhihu-publish.js` — adopt 接受快照的就绪依据

- `adopt()` 调 `client.inspect(remoteId, { sourceUrl })`；`checkSnapshot` 的 `owner:true` 与回链检查顺序不变；通过后才 `finish(..., null)`。
- `finish` 写正式页 `fingerprint`/图片键/`output_hash:null`。**注意**：回链在正文开头，必须覆盖"回链先到、三图后到"——就绪依据以 `sourceUrl` + 正文非空 + 已出现的图片逐张校验为准，不能把"三张图"写成通用门槛（合法无图文章也要成功）。若快照仍缺图导致 `images:{}`，靠超时现场暴露，不静默接受为最终基线——实现时以 `inspectPublic` 的图片全部就绪为准，确认后再 `finish`。

### 5. 测试

**`tests/zhihu-browser.test.js`**
- 重构 `fakeTransport`：按 handle 保存页面，**每个 handle 独立采样序列**（模拟同一标签从登录→编辑、从缺回链→有回链）；`switch_tab` 改变当前 handle，`evaluate_javascript` 读当前页；重新打开同一 URL 分配新 handle。
- 多帧用例给正 `timeout`（默认 `timeout:0` 只采一次）；`matches()` 的独立 HTML 投影求值不消耗页面序列。
- 让测试**执行与生产相同的页面判定**，不手填 `publicPage:true`。覆盖：`/write`、`/edit/`、错 origin、错 ID、同 ID 编辑页冒充正式页（拒收）、真实缺页（归属目标）、无图文章成功、回链先到三图后到。
- 归属反例：浏览器层构造"另一个 ID 的编辑器"，断言 `owned` 不成立。

**`tests/zhihu-publish.test.js`**
- 用本次本地初态（同 ID、`published`、`remote_content_hash:null`、`images:{}`、`output_hash:null`）做 adopt 回归：成功时核对持久化的正式页 fingerprint、图片键、两个 ID、正式 URL、`output_hash` 仍 null；断言传给 `inspect` 的 `sourceUrl` 精确为 `hit.permalink`。
- 反例：`owned:false`、权限证据属另一 ID、正式页缺回链 → 不改写状态文件（比对失败前后磁盘内容一致）。

### 6. 验收

- `cd scripts/syndicate && npm test` 全绿。
- 离线 `npm run syndicate -- status --platform zhihu --check`：注意它容许 `remote_content_hash:null`/`images:{}`，且状态目录有未提交改动时会失败——安排在干净工作树阶段运行。
- 真机 adopt（需工具窗口登录态）：以当前已绑定同 ID 的 `published` 记录为起点，成功后核对同一正式页的 fingerprint、对应图片键、两个 ID、正式 URL，以及仍为 null 的 `output_hash`/`pending_output_hash`；失败时核对状态文件未变，并记录最后采样现场说明了什么。
- 明确状态回写是否纳入提交（单独 commit），不 push。

## 明确不做

- 不去掉 `openEditor`；不改 `/write`、`/edit` + `published:true` 语义。
- 不改 `cli.js`、`content/posts/**`、状态 schema、fingerprint 算法。
- 不建通用诊断机制、不引入新依赖、不 push。

## 风险与权衡

- 收紧 `inspectPublic` 判定会影响 publish/update/status 的正式页回读：它们都从编辑页跳到公开页，判定本应成立；靠全量单测兜底。
- 现场信息使错误消息变长：只附加精简字段，且不覆盖 `pageError` 限流错误。
- `fakeTransport` 重构影响全部浏览器层用例：必须全量跑测试，不接受只跑新增用例。
- 本修复**不承诺**直接恢复本次故障：收紧谓词能拒收错页，reader 停在错页的超时仍需现场信息在下一次定性。
