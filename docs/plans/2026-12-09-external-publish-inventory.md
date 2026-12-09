# 「自己的工作」外发内容盘点（v3）

- 日期：2026-12-09
- 口径调整：只收原创工程实践与项目复盘；面经题集、OC 源码学习笔记、AI Agent 书、AITools 这类学习笔记全部排除
- 上一版（全站盘点含 OC / AI 书）作废，以本版为准
- v3：38 篇已完成发布前整备（摘要 / 导语 / 原创标签 / 格式 / 脱敏），规范见 `docs/article-style.md`

## 1. 池子：38 篇

| 分组 | 篇数 | 站内状态 |
|---|---|---|
| 绿联工作笔记 | 21 | 已发布（另 115 篇仍是草稿，不进池） |
| 独立工程复盘（腾讯体育 / 绿联项目） | 11 | 已发布 |
| Cocos 3D 球场项目系列（原公司项目） | 6 | 已发布 |

排除：OC 源码分析 17（objc4 学习笔记）、AI Agent 书 18、Cocos 引擎渲染解析 1、AITools（Function Calling 学习笔记）1。

## 2. 已整备、可直接发（38 篇）

### 绿联工作笔记 21 篇

`crash-collection-governance`、`gitlab-runner-nas-cache-migration-retrospective`、`ios-mr-app-size-analysis`、`swift-macro-appversionkit`、`gitlab-sast-arm64-runner`、`ug-bin-resend-blfd`、`ugreenhome-rn-ios-modularization`、`ugreenhome-shared-ci-sca`、`uhplayersdk-tag-build-failure`、`gitlab-macos-runner-hang`、`udc-mirror-migration`、`gitlab-kmp-build`、`hf-auth-login-token-crash`、`rn-runtime-xcode26-27-incompat`、`rn-runtime-ios-publish`、`ugreenhome-cocoapods-spec-mirror`、`ugreenhome-ios-jenkins-lfs`、`iot-communication-basics`、`cc-switch-codex-provider`、`gitlab-migration-pitfalls`、`network-proxy-gradle-troubleshooting`

（这批体量 1–9KB，结构统一为「现象 → 已验证成因 → 恢复动作 → 边界」，本身就是可发的复盘体。）

### 独立工程复盘 11 篇（含 KMM、PCHelper）

| 文章 | 体量 | 内容 |
|---|---|---|
| `ElectronSwiftTRTCAddon` | 29KB | SwiftPM 构建 TRTC Node Addon |
| `swift-on-android` | 4KB | Swift 上 Android 的演进梳理（配下篇） |
| `swift-android-subtitle-sdk` | 11KB | 字幕 SDK 旧包到 AAR |
| `ios-keyboard-webkit-microphone-boundary` | 13KB | 键盘扩展里的 WKWebView 麦克风边界 |
| `wkwebview-instead-of-desktop-browser-automation` | 11KB | 用 WKWebView 替代桌面浏览器做嗅探 |
| `ios-app-traffic-capture-postmortem` | 8KB | App 抓包排障复盘 |
| `android-l2tp-ipsec-tunnelforge-postmortem` | 7KB | L2TP/IPsec 修复记 |
| `KMM` | 36KB | KMM 基础 + ovCompose iOS/鸿蒙落地 |
| `KMMAIReadPractice` | 20KB | AIRead 语音播报双端链路 |
| `OSC-Practice-Landing` | 15KB | 团队 Claude Code 工作流落地 |
| `PCHelper` | 22KB | PC 开播助手比赛陪看改造 |

## 3. 内容整备结果（2026-12-09）

1. `network-proxy-gradle-troubleshooting`：内网域名与私服段改为「公司内网域名」「192.168.0.0/16 网段内」，其余段落无地址。
2. `PCHelper`：标题改为「PC 开播助手的比赛陪看改造：Electron + OBS Node 接入 TRTC」，截图裁掉黄V号与用户 ID。
3. `KMM`：`[1]–[7]` 角标与两处参考文献合并为 10 条全文脚注，2.4.10 / 3.8 两个参考小节移除，未拆篇。
4. `CocosTennis` 六篇：补摘要、导语（一）、原创标签；未标语言代码块补 `text`。互链保持 `../part-x/` 相对路径，发布阶段再改写。

## 4. 关于脱敏的更正

上一版把正文里讨论 token / 账号 / `192.168.x.x` 的段落误判成泄露。实际这 21 篇多数自己写了「本文不收录账号、工程名、真实运行编号和设备连接地址」，`gitlab-host`、`<内部域名>` 也都是占位。真正残留只有上面第 1 条。

其余是产品与仓库命名：`UgreenHome`、`ugreenhome-shared`、`UDC`、`UG *-bin`、`UHPlayerSDK`、`ugreenhomespecs`、`projects/279`。这属于「要不要公开公司产品名」的选择，不是泄密。

## 5. 草稿 115 篇

全是绿联笔记草稿，中位数 1KB，属于「现象 + 成因」的排障记录，还没成文。主题集中在 CI/CD 66、构建 62、Xcode 37、GitLab 27、依赖 16。要扩量得先按主题定稿，不是直接发。

## 6. 下一步

1. 发布：38 篇按分组排期（绿联 21 → 独立 11 → Cocos 6），摘要直接取 front matter 的 `description`。
2. 可选拆篇：`KMM`（36KB）、`CocosTennis` part-five（56KB、30 图），拆篇会牵动图片与脚注，单独排期。
3. 草稿 115 篇先定稿，再谈发布。
