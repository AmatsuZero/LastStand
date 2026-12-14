# CocosTennis Google Drive 媒体存储实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 通过 Google 官方 Node.js SDK 和显式 `assets push/pull` 命令，把大媒体安全地存到 Drive 并以轻量清单追踪，同时让同步过程可恢复、可去重、可验证。

**Architecture:** 把 Google Drive 访问封装成 `DriveStore`，核心流程只依赖该接口；测试用内存 fake 覆盖失败恢复与重复执行。OAuth 使用最小 `drive.file` scope，refresh token 存 macOS Keychain；续传 URI 等短期敏感状态只在权限受限 `.cache/` 中保存并在完成后删除。

**Tech Stack:** Node.js `>=22.16.0`、npm workspace、Google 官方 `googleapis` Node.js SDK、Google Drive API v3、macOS Keychain `security` CLI、Node 原生测试。

**Spec:** `docs/superpowers/specs/2026-12-12-cocostennis-video-production-design.md`
**Depends on:** `docs/superpowers/plans/2026-12-12-cocostennis-video-studio-core.md` and `docs/superpowers/plans/2026-12-12-cocostennis-video-studio-media.md`

## Global Constraints

- 仅用 `drive.file` scope 与应用专用根目录；不扫描或管理用户整个 Drive。
- 只通过显式 `assets push` / `assets pull` 同步；preview 和 render 不隐式产生云端写入。
- 所有文件按 asset key 不可变；相同 key 对应内容冲突时失败关闭，不覆盖远端文件。
- 上传前与下载后本地计算 SHA-256；优先验证 Drive SHA-256，字段缺失时使用已验证的 MD5 辅助校验。
- OAuth token、授权码和 resumable session URI 不进入 Git、制作稿或普通日志；媒体字节不进入 Git。

## Review Focus

- 已成功上传但清单未落盘：重试按专用父目录与 asset key 识别远端已存在对象，不重复创建。
- resumable session 过期、偏移错误或中断：清除失效 session 并安全重开；绝不把短期 URI 写入日志。
- 本地/Drive checksum 缺失或不一致：字段适用性判断正确；损坏文件不落入本地清单。
- OAuth scope/授权拒绝：不尝试更宽 scope，不在失败时写入或下载用户全盘文件。
- 路径重复、同 key 不同内容或远端同名异 key：不覆盖，不静默采用错误对象。

---

### Task 1: 核验 Drive API 与 Node SDK 的当前合同

**Files:**
- Create: `docs/superpowers/research/2026-12-12-cocostennis-google-drive-runtime-decisions.md`

- [x] 查 Google 官方 Node.js quickstart、`drive.file` scope、Drive v3 `appProperties`、可续传上传、下载和 checksum 文档。
- [x] 记录 SDK/Node 版本支持、OAuth desktop flow 的当前要求、resumable chunk/session 语义、二进制字段可用条件、错误及重试边界。
- [x] 定义本仓库只启用 `drive.file` 的 OAuth 配置字段与人工完成 OAuth client 创建/下载配置的操作说明；不得把秘密复制到仓库。

### Task 2: 实现安全资产清单与 `DriveStore` 测试替身

**Files:**
- Create: `scripts/video-studio/src/drive/asset-ledger.js`
- Create: `scripts/video-studio/src/drive/store.js`
- Create: `scripts/video-studio/src/drive/memory-store.js`
- Create: `scripts/video-studio/tests/drive/asset-ledger.test.js`
- Create: `scripts/video-studio/tests/drive/store-contract.test.js`

**Interfaces:**
- `DriveStore` methods: `ensureProjectFolders(projectId)`, `findByAssetKey(parentId, assetKey)`, `upload({ parentId, assetKey, path, metadata, resumeState })`, `download({ fileId, outputPath })`, `getMetadata(fileId)`。
- Ledger entry fields: `assetKey, driveFileId, projectId, episodeId, category, relativePath, mimeType, sizeBytes, sha256, source, createdAt`。

- [x] 写 fake store contract tests：asset key 去重、相同 key/不同内容冲突、损坏下载不写入 ledger、上传成功后 ledger 重建不重复。
- [x] 运行 contract tests 确认失败。
- [x] 实现 ledger 的原子写入和唯一 key 校验；使用不同内容生成不同不可变 asset key。
- [x] 运行 Drive store contract tests 与核心 workspace tests。

### Task 3: 实现 OAuth 凭据与 Google Drive SDK 适配

**Files:**
- Create: `scripts/video-studio/src/drive/auth.js`
- Create: `scripts/video-studio/src/drive/google-drive-store.js`
- Create: `scripts/video-studio/tests/drive/auth.test.js`
- Create: `scripts/video-studio/tests/drive/google-drive-store.test.js`
- Modify: `scripts/video-studio/package.json`（添加 `googleapis`）

- [x] 写测试覆盖 `drive.file` scope、授权拒绝失败关闭、token 不打印/不序列化到普通配置，以及 401/429/5xx 可分类重试。
- [x] 运行 OAuth/SDK 适配测试确认失败。
- [x] 按 Task 1 的官方文档使用 `googleapis` 与最小 scope；用 macOS Keychain 保存/读取 refresh token，配置只从仓库外文件读取。
- [x] 对超过 5 MiB 或显式要求可恢复的文件使用 resumable upload；会话 URI 与已确认字节范围只以权限受限方式写入 `.cache/`，成功后清理。
- [x] 上传写入 asset key 与 SHA-256 到 `appProperties`；重试先在项目专用父目录内按 key 查询；校验远端大小与可用 checksum 后才更新 ledger。
- [ ] 单测通过后再运行授权 smoke test；无 OAuth client 或用户授权时将 live test 标为阻塞，不伪称真实 API 已验证。

### Task 4: 实现显式 Drive 同步 CLI 与恢复验收

**Files:**
- Create: `scripts/video-studio/src/drive/push.js`
- Create: `scripts/video-studio/src/drive/pull.js`
- Create: `scripts/video-studio/tests/drive/sync.test.js`
- Modify: `scripts/video-studio/src/cli.js`
- Modify: `scripts/video-studio/README.md`

- [x] 写 CLI 测试：只 `assets push` 上传、只 `assets pull` 下载；`project validate`、`episode preview` 与 `episode render` 不调用 Drive 写/读。
- [x] 写恢复测试：上传中断后从已确认字节范围恢复、过期会话重新发起、上传成功但 ledger 写入中断时按 key 找回、不重复文件。
- [x] 运行测试确认失败。
- [x] 实现 `assets push/pull <project> <episode>`；显示选中的文件清单、目标目录和逐文件结果，不输出敏感 token/session URI。
- [x] 使用 fake store 运行完整同步验收并确认媒体不进入 Git diff。
- [ ] 在凭据已可用时运行真实 Drive smoke test：创建专用目录、上传小型测试媒体、下载并核对 SHA-256、删除测试目录中的临时对象；只验证应用目录，不请求全盘 scope。
- [x] 执行 `npm test --workspace laststand-video-studio`、`git diff --check` 与状态检查；若 OAuth 未配置，最终报告这一项为待授权验证。

## 2026-12-14 本地验收

- 首集试运行选中 12 项，共 33,926,925 字节。用内存存储和独立临时副本验证，丢失登记表后重试未增加对象，清空副本后恢复的 12 项与原件逐字节一致，5 份旁白缓存信息一致。
- 只备份媒体和轻量引用。恢复后可播放样片，重新批准前需要本机预览与 QC。Drive 登记表与制作稿分离，备份不会改变批准摘要。
- 当前机器未配置 Desktop OAuth client。回环授权、异常处理与分块续传通过模拟测试，Google 账号实测与真实上传下载留待配置后验证。
