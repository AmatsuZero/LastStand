---
title: "iOS 宿主网络从双轨迁到 KMP：一次长周期收敛复盘"
description: "iOS 宿主网络从 Moya/Alamofire 双轨迁到 KMP 历时两周，耗时来自行为差异、Shared 二进制与源码模式边界、分批验证和设备验收缺口。复盘如何用调用清单和路线图逐步收敛。"
date: 2026-12-17T19:19:16+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["iOS", "Swift", "KotlinMultiplatform", "迁移", "踩坑", "构建", "CI/CD", "原创"]
---

从 2026 年 12 月 3 日的 KMP 网络试点，到 12 月 17 日提交移除宿主 Moya/Alamofire 的最终候选，迁移跨过了多个请求族、Shared 发布版本和宿主验证环境。表面目标是删两个 Pod，实际工作是证明业务请求在切换传输后仍保持原有合同，并确认最后一个回退点确实可以删除。

## 现象（symptom）

宿主同时存在 Moya/Alamofire 请求路径与 UgreenHomeShared/KMP 路径。即使普通 JSON 已经迁走，原始响应、上传下载、multipart、分片、测试注入、TLS evaluator、请求观察与网络可达性仍可能依赖旧路径。删除 Pod 声明本身并不能证明运行时已经单轨。

迁移从试点到最终候选用了约两周。期间路线图多次补充状态，产生了许多小 MR；下载请求尤其分成多批。推进节奏因此显得比“把所有请求换一个 client”慢得多。

### 迁移前：门面后面存在两套 HTTP transport

`UGHttpService` 已经是业务入口，但其内部根据 target、请求形态和 session 条件分流。一部分请求经 Moya provider 和 Alamofire session；另一部分已转换为 Shared 请求交给 KMP。下载、签名上传等专用入口还存在直接使用 `URLSession` 的情况。仅从业务调用点看不出底层是否单轨。

```mermaid
flowchart LR
    App[原生业务调用方] --> Facade[UGHttpService 门面]
    Facade --> Route{请求形态 / fallback 条件}
    Route -->|兼容或回退| Moya[Moya target / provider]
    Moya --> AF[Alamofire session]
    Route -->|已迁移请求| Adapter[宿主请求适配器]
    Adapter --> Shared[UgreenHomeShared / UHNetwork]
    Direct[部分文件专用入口] --> URLSession[URLSession]
    AF --> Server[HTTP 服务]
    Shared --> Server
    URLSession --> Server
```

这张图描述的是宿主请求迁移前的结构，不包括已经独立使用 KMP 的 RN 通用请求。Alamofire 还承载过 reachability；WebSocket 的实际传输仍由 `URLSessionWebSocketTask` 执行。

## 已验证成因（verified cause）

### 传输库 API 相同，不代表请求合同相同

调用方依赖的不只是 HTTP 方法和 URL。编码器会决定参数放在 query 还是 body、空字典是否发送 `{}`、默认 `Content-Type` 是否带 charset、布尔值和数组如何序列化。Moya callback queue、Swift async 取消、401 刷新与重试、响应头、文件写入与临时文件清理也分别有自己的边界。

迁移的早期请求对照测试捕获了 POST query 参数被错误放入 JSON body，以及空 JSON 参数请求丢失 `{}` 和旧默认请求头等差异。原始响应批次又需要把 HTTP 状态、响应头、取消和 token refresh 结果从 Shared API 正确交回宿主。每发现一种请求形态，就必须确认它的真实调用点和旧行为，而不能从普通 JSON 测试推断整个宿主网络已等价。

### Shared 的源码与二进制消费路径需要同时成立

宿主既消费发布的 Shared XCFramework，也支持本地源码模式。只验证 CocoaPods 二进制 consumer，会漏掉子模块 gitlink 与新导出 API 不匹配导致的源码构建失败。迁移中曾发现宿主所 pin 的 Shared API 已包含文件 PUT 能力，但源码模式的 Shared gitlink 仍指向缺少该 API 的提交。将 gitlink 对齐到实际发布 tag 后，源码模式与二进制 consumer 的能力才一致。

Shared 版本发布也有独立边界：成功的发布 pipeline 不表示最新合并的 Shared 改动已经进入被消费的 tag。需要对照合并提交、tag 指向、制品和宿主锁定版本，避免把“包发布成功”误读为“候选 API 已发布”。

### 全量盘点与分批边界在推进中反复调整

早期计划把请求族逐一展开，执行过程中又需要根据实际调用和 Shared 能力调整。例如 multipart 能力已经在 UHNetwork 中存在，不应重复实现；部分 URLSession 下载是独立文件生命周期，不等于普通 HTTP；有些旧 target 没有生产构造点，删除或迁移它们并不会增加线上覆盖。

每次范围变化后重新做全量盘点，虽然能避免漏项，却反复占用了实现时间。更合适的做法是把路线图作为唯一状态源，每个 MR 只更新受影响的行；只有进入依赖边界变化（如删 Pod 或改 Shared pin）时，才重新运行对应的全量搜索。

### 本地、CI 与设备证据回答的是不同问题

定向 XCTest 能快速证明合同；Release build 与链接产物能证明特定配置确实编译且没有旧模块；CI 能验证 Runner 上的依赖安装、测试和策略检查；真机业务请求才能覆盖真实网络、服务端、证书挑战、大文件内存与后台生命周期。任何一层都不能替另一层作结论。

在本次工作中，源码 Pod 验证一度受受管 JDK 下载返回空内容影响，SwiftLint job 也遇到 Runner 拉取源代码时连接重置。此类作业没有执行到代码检查，不应记成 lint 或源码构建通过。当前最终候选的模拟器 UI 测试仍在 CI 中运行，设备网络切换、WebSocket 重连、真实对象存储请求与大文件 RSS 也尚未以本次候选的真机证据关闭。

## 有效恢复（effective recovery）

迁移采用了按请求形态逐步切换、每批保持可回退的路线：先固定 Foundation 请求编码与旧行为对照，再迁普通 endpoint JSON、原始响应、multipart、预签名文件 PUT 和分片、下载资源，随后替换 Alamofire reachability，并依次清理 provider、适配器、fixture fallback、死代码和 Pods。`UGHttpService` 保留为业务门面；RN 通用请求不重做；Android 不纳入范围。

每批先从生产调用点找入口，再写合同测试。测试优先比较旧构造结果和新传输收到的 URL、headers、body、status、response headers、错误与取消次数。没有生产调用证据的 API 标记为待确认；现存能力已满足时复用它，不把新增进度或取消接口包装成“兼容性修复”。

Shared 改动按独立项目流程合并、发布不可变 RC，再由宿主更新锁定版本；宿主验证同时覆盖已发布二进制与实际需要的源码模式。清除旧依赖前，再次搜索生产 import、fallback、provider、插件、Pod lock 和链接产物。

路线图维护阶段、MR、测试结果、pipeline 和开放的设备验收。评审只处理 Critical，Warning/Info 保留记录，不为了“清零”扩大范围。工具和环境失败先定位执行边界：检查实际 scheme、Xcode/Ruby/JDK 版本及 Runner 日志，再决定重试还是改代码。不能将未启动的测试、被中断的命令或连接失败写成通过。

下面的时间线把代码迁移阶段与最后的依赖清理区分开。每个节点代表多批可单独回退的改动；末端验证仍包含独立的 CI 和设备工作。

```mermaid
flowchart LR
    A[12月3日<br/>Shared HTTP 试点与行为基线] --> B[12月11日至14日<br/>JSON、原始响应、multipart]
    B --> C[12月15日至16日<br/>上传下载、分片、观测与 reachability]
    C --> D[12月17日<br/>删除 Moya/Alamofire 的宿主候选]
    D --> E[CI 验证<br/>单测通过 · UI test 运行中 · lint 重试排队]
    D --> F[设备验收<br/>网络切换 · WebSocket · 真实 OSS · RSS]
```

### 迁移后：业务 HTTP 在门面后统一到 KMP

8d 候选的目标结构是保留宿主门面和业务解码边界，由门面把支持的 HTTP 形态统一交给 Shared/UHNetwork。业务层仍调用熟悉的入口，不直接依赖 KMP 类型。reachability 改用 `NWPathMonitor`；WebSocket 继续由 Foundation 承载，因此图中的“单轨”专指本次范围内的业务 HTTP transport。

```mermaid
flowchart LR
    App[原生业务调用方] --> Facade[UGHttpService 业务门面]
    Facade --> Contract[宿主请求合同与业务解码]
    Contract --> KMP[UgreenHomeShared / UHNetwork]
    KMP --> HTTP[HTTP 服务]
    RN[RN 通用请求] --> KMP
    Monitor[NWPathMonitor] -. 网络状态 .-> App
    WS[WebSocket] --> Foundation[URLSessionWebSocketTask]
```

该图表达 8d 候选的代码形态；截至本文日期，最终 MR 仍为 Draft，CI 尚未全部结束，不能把目标图当作已合入的发布状态。

### 中间踩坑与对应记录

这次迁移里发现的行为差异和工程问题分散在多篇短记录中。把它们连回主线，比在复盘里重复一遍所有排障细节更方便后续查阅。

| 阶段 | 已验证的问题 | 经验记录 |
|---|---|---|
| Shared 试点 | 编译通过不代表 Swift 能解开 Kotlin 返回值；旧 RC 的 Result 装箱和 30 秒总超时与宿主预期不符，需用固定制品和回环服务验证响应与超时。 | [Swift 消费 KMP Raw HTTP：验证 Result 装箱与 Darwin 超时](../kotlin-result-darwin-http-probe/) |
| JSON 请求构造 | POST 方法本身不能决定参数放置位置；空字典也不能一概短路。请求和测试还必须区分 JSON 语义相等与原始字节相等。 | [保留 POST query 编码](../ios-http-post-query-encoding/)、[保留空 JSON 请求体](../ios-http-empty-json-parameter-encoding/)、[区分 JSON 语义与字节](../ios-json-transport-semantic-parity/) |
| 原始响应与回调 | Swift Task 的取消必须传到当前传输 attempt；共享 401 刷新与单个页面请求有不同生命周期。回调队列也要按旧门面合同核对。 | [iOS 原始 HTTP async 门面的取消边界](../ios-async-raw-http-cancellation-boundary/) |
| 上传与下载 | 复用已有 multipart 能力比重复造 API 更稳；文件下载还要分别确认跳转、字节上限、总超时、取消和临时文件清理。 | [KMP iOS 文件下载边界](../kmp-ios-file-download-contract/) |
| 请求观察 | 传输路径切换后，日志/检查器会接触更多请求；敏感 header 和 body 必须在进入持久化边界前统一脱敏。 | [iOS HTTP 调试检查器的存储边界脱敏](../ios-http-inspector-sensitive-data-redaction/) |
| Shared 与源码模式 | 二进制 Pod 通过不证明源码模式通过；worktree 中的 JDK、Gradle 项目路径与 Ruby/CocoaPods 环境都要在真实命令边界验证。Shared 发布成功也要继续核对 tag 与制品是否包含所需提交。 | [Shared worktree 的 JDK 与 Gradle 项目路径](../shared-kmp-worktree-gradle-test/)、[Ruby 环境串味](../xcode-script-rvm-toolchain-injection/)、[KMP iOS RC 发布复盘](../kmp-ios-rc-publish-retro/) |

这些记录对应不同层次，不能互相替代：回环服务验证 Shared transport，宿主 XCTest 验证门面和调用语义，Runner 验证 CI 环境，真实设备验证业务网络和资源占用。

## 经验教训

**把“删除依赖”定义为可测量的出口条件。** 除了 Podfile 与 lockfile，还要检查生产源码、测试 target、生成的 Pods 工程、Debug/Release/UI-test 构建、链接 map 和最终二进制。每项结果都有单独的证据。

**先定义请求合同，再分批迁移。** 一份可复用的合同清单应覆盖参数位置与序列化、默认回调队列、取消、refresh/retry、状态码、响应头、上传下载进度、临时文件与内存。按调用方逐项映射，比按“GET/POST”分类更接近真实风险。

**路线图记录状态，不重复发现状态。** MR 合并后更新对应阶段和目标分支基线；如果没有新代码或依赖变化，不重复全仓盘点。明确哪些批次是代码迁移、哪些是验证、哪些仅等待设备条件，可以减少看起来一直在同一阶段打转的感觉。

**评审必须拿到真实 diff，finding 要复现。** 独立审查前确认审查工具看到的是目标分支与候选分支之间的实际 diff。模型提出的编译问题先用编译器和最小复现核验；既不能因模型结论直接修改，也不能因本地测试通过就跳过 CI。

**给设备验收留明确的尾项。** 模拟器可以验证路由、错误和生命周期测试，但不能替代真实 OSS、网络切换、WebSocket 或大文件 RSS。代码单轨可以阶段性收尾，运行环境验收要另列开放项，不能用“迁移完成”掩盖证据缺口。

## 边界与证据（boundaries and evidence）

截至 2026 年 12 月 17 日，最终宿主清理候选已从 Podfile/lock 移除 Moya 与 Alamofire，并删除生产适配层。候选分支的四个定向 XCTest 类共 160 项通过；iPhone Air arm64 Release build、`make pods`、`make verify-lock`、静态扫描及 Release 链接产物依赖检查通过。独立 Copilot Critical 审核与 GitLab AI Review 均为 Critical 0。

最终 MR 仍处于 Draft，GitLab pipeline 尚未结束：`unit_tests`、AI Review、branch guard 与安全扫描已成功；模拟器 UI tests 正在运行，SwiftLint 重试 job 仍在排队。因此本文记录的是迁移过程和截至当前的候选证据，不表示最终 MR 已合入，也不表示所有设备验收完成。MR 状态、pipeline 结果或设备结论变化后，应更新本文和路线图。

## 小结

这次长周期并非单纯的 API 替换，而是围绕请求语义、共享库发布、源码与二进制消费、宿主兼容边界和多层验证逐步消除双轨。做得最有效的部分是把实际调用和可复核合同放到每批出口条件里；最该改进的是更早建立稳定的路线图状态源，减少重复盘点，并在计划中把代码完成、CI 通过和真机验收分开表达。
