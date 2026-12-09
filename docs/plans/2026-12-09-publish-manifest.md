# 发布清单（32 篇，可直接交给发布 agent）

- 生成日期：2026-12-09
- 机器可读版本：`docs/plans/2026-12-09-publish-manifest.json`
- 口径：`docs/plans/2026-12-09-external-publish-inventory.md` §2（32 篇）
- 约定：正文站内互链在源文件里保持 `../part-x/`，发布时由管线改写为站点绝对地址；`description` 即掘金 brief。

## 使用方式

1. 先跑批次一（纯文字稿，除 `description` 外不需要额外处理），验证账号与接口正常。
2. 批次二含本地图片 / 短代码 / HTML 卡片，必须走 Hugo 导出后再发，不能直接取源 Markdown。
3. 掘金当前对批量发布有限流，建议每天 1–2 篇，遇「账户受限」立即整批停机。

## 批次 1（22 篇）

| # | 批次 | 分组 | 标题 | 路径 | 汉字 | 脚注 | mermaid | 需处理 |
|---|---|---|---|---|---|---|---|---|
| 1 | 1 | Cocos 3D 球场 | 3D球场项目 (五) | `CocosTennis/part-five` | 6338 | 15 | 2 | 站内相对互链需改写为站点绝对地址；mermaid 2 张需平台支持或转图 |
| 2 | 1 | 独立工程复盘 | Electron 中使用 SwiftPM 构建跨平台 TRTC Native Addon | `ElectronSwiftTRTCAddon` | 5839 | 0 | 6 | mermaid 6 张需平台支持或转图 |
| 3 | 1 | 独立工程复盘 | 我们是怎么在 iOS 上用 WKWebView 嗅探资源的？ | `wkwebview-instead-of-desktop-browser-automation` | 4477 | 0 | 1 | mermaid 1 张需平台支持或转图 |
| 4 | 1 | 独立工程复盘 | iOS 语音输入法为什么要在键盘里放一个 WKWebView？ | `ios-keyboard-webkit-microphone-boundary` | 4338 | 29 | 4 | mermaid 4 张需平台支持或转图 |
| 5 | 1 | 独立工程复盘 | 腾讯体育 Vibe Coding 实践：基于 Claude Code 的团队 AI 工作流框架落地 | `OSC-Practice-Landing` | 4075 | 0 | 0 | 无 |
| 6 | 1 | 独立工程复盘 | 「抓不到」不是一个结论：一次 iOS App 抓包排障复盘 | `ios-app-traffic-capture-postmortem` | 3869 | 0 | 0 | 无 |
| 7 | 1 | 绿联工作笔记 | 两台 Mac 怎样共享构建缓存：一次 NAS 迁移的取舍 | `ugreen-notes/gitlab-runner-nas-cache-migration-retrospective` | 3253 | 0 | 1 | mermaid 1 张需平台支持或转图 |
| 8 | 1 | Cocos 3D 球场 | 3D球场项目 (四) | `CocosTennis/part-four` | 3189 | 0 | 3 | 站内相对互链需改写为站点绝对地址；mermaid 3 张需平台支持或转图 |
| 9 | 1 | 绿联工作笔记 | iOS MR 包体积分析实践：APPAnalyze、Link Map 与跨项目接入 | `ugreen-notes/ios-mr-app-size-analysis` | 3044 | 0 | 1 | mermaid 1 张需平台支持或转图 |
| 10 | 1 | 独立工程复盘 | Android L2TP/IPsec 修复记 | `android-l2tp-ipsec-tunnelforge-postmortem` | 2889 | 0 | 1 | mermaid 1 张需平台支持或转图 |
| 11 | 1 | 绿联工作笔记 | UgreenHome RN iOS 组件化与调试能力重建（阶段总结） | `ugreen-notes/ugreenhome-rn-ios-modularization` | 2788 | 0 | 0 | 无 |
| 12 | 1 | 绿联工作笔记 | GitLab SAST 在 ARM64 Runner 上的故障复盘 | `ugreen-notes/gitlab-sast-arm64-runner` | 2565 | 0 | 1 | mermaid 1 张需平台支持或转图 |
| 13 | 1 | 绿联工作笔记 | UgreenHome 共享库 CI：依赖安全扫描与内网构建复盘 | `ugreen-notes/ugreenhome-shared-ci-sca` | 1821 | 0 | 1 | mermaid 1 张需平台支持或转图 |
| 14 | 1 | 绿联工作笔记 | rn-runtime-ios Runtime 发布与接入踩坑复盘 | `ugreen-notes/rn-runtime-ios-publish` | 1705 | 0 | 0 | 无 |
| 15 | 1 | 绿联工作笔记 | Crash 收集治理：从吞异常到 iOS 27 CrashReportExtension | `ugreen-notes/crash-collection-governance` | 1485 | 0 | 0 | 无 |
| 16 | 1 | 绿联工作笔记 | UHPlayerSDK 打 tag 打包失败复盘 | `ugreen-notes/uhplayersdk-tag-build-failure` | 1463 | 0 | 1 | mermaid 1 张需平台支持或转图 |
| 17 | 1 | 绿联工作笔记 | UG *-bin 重发与 BLFD 踩坑总结 | `ugreen-notes/ug-bin-resend-blfd` | 1426 | 0 | 0 | 无 |
| 18 | 1 | 绿联工作笔记 | GitLab 上 KMP 二进制的发布链路与踩坑 | `ugreen-notes/gitlab-kmp-build` | 1287 | 0 | 1 | mermaid 1 张需平台支持或转图 |
| 19 | 1 | 绿联工作笔记 | RN Runtime：Xcode 26 ↔ 27 二进制不兼容的原因 | `ugreen-notes/rn-runtime-xcode26-27-incompat` | 915 | 0 | 0 | 无 |
| 20 | 1 | 绿联工作笔记 | 网络 / 代理 / Gradle 问题修复记录 | `ugreen-notes/network-proxy-gradle-troubleshooting` | 914 | 0 | 0 | 无 |
| 21 | 1 | 绿联工作笔记 | Jenkins iOS Agent 的 Git LFS Checkout 失败排查 | `ugreen-notes/ugreenhome-ios-jenkins-lfs` | 884 | 0 | 1 | mermaid 1 张需平台支持或转图 |
| 22 | 1 | 绿联工作笔记 | GitLab macOS Runner 构建成功后卡死 27 分钟排查 | `ugreen-notes/gitlab-macos-runner-hang` | 879 | 0 | 1 | mermaid 1 张需平台支持或转图 |

## 批次 2（10 篇）

| # | 批次 | 分组 | 标题 | 路径 | 汉字 | 脚注 | mermaid | 需处理 |
|---|---|---|---|---|---|---|---|---|
| 1 | 2 | 独立工程复盘 | KMM 跨平台落地：从基础认知到 ovCompose iOS/鸿蒙实践 | `KMM` | 13500 | 9 | 8 | 本地图片 10 张需上传换外链；短代码 relref 需 Hugo 导出展开；mermaid 8 张需平台支持或转图 |
| 2 | 2 | Cocos 3D 球场 | 3D球场项目 (六)：客户端工程化与优化 | `CocosTennis/part-six` | 5934 | 16 | 0 | 本地图片 1 张需上传换外链；站内相对互链需改写为站点绝对地址 |
| 3 | 2 | 绿联工作笔记 | Swift Macro 实战：给 API 加上 App 版本约束 | `ugreen-notes/swift-macro-appversionkit` | 5786 | 5 | 0 | 本地图片 4 张需上传换外链 |
| 4 | 2 | 独立工程复盘 | 用 Swift 写 Android 字幕 SDK：从旧包到可交付 AAR | `swift-android-subtitle-sdk` | 4293 | 0 | 0 | 本地图片 2 张需上传换外链；短代码 ref/video 需 Hugo 导出展开；video 短代码需降级为链接 |
| 5 | 2 | Cocos 3D 球场 | 3D球场项目 (一) | `CocosTennis/part-one` | 4166 | 0 | 0 | 本地图片 30 张需上传换外链；短代码 youtube 需 Hugo 导出展开；youtube 短代码需降级为链接 |
| 6 | 2 | 独立工程复盘 | PC 开播助手的比赛陪看改造：Electron + OBS Node 接入 TRTC | `PCHelper` | 3579 | 0 | 2 | 本地图片 2 张需上传换外链；mermaid 2 张需平台支持或转图 |
| 7 | 2 | 独立工程复盘 | AIRead 实战拆解：KMM 语音播报 SDK 从 start 到双端播放链路 | `KMMAIReadPractice` | 3134 | 0 | 1 | 短代码 relref 需 Hugo 导出展开；mermaid 1 张需平台支持或转图 |
| 8 | 2 | Cocos 3D 球场 | 3D球场项目 (二) | `CocosTennis/part-two` | 2546 | 0 | 1 | 本地图片 1 张需上传换外链；站内相对互链需改写为站点绝对地址；短代码 details 需 Hugo 导出展开；mermaid 1 张需平台支持或转图；HTML 流程卡片（含 <code>）需转 Markdown 或 mermaid |
| 9 | 2 | 独立工程复盘 | Swift 在 Android 上的演进：从社区试探到正式 SDK | `swift-on-android` | 1997 | 0 | 0 | 短代码 ref 需 Hugo 导出展开 |
| 10 | 2 | Cocos 3D 球场 | 3D球场项目 (三) | `CocosTennis/part-three` | 921 | 0 | 0 | 站内相对互链需改写为站点绝对地址；短代码 details 需 Hugo 导出展开 |

