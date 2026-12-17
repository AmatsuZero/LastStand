---
title: "删两个 Pod 花了两周：iOS 宿主网络从 Moya/Alamofire 迁到 KMP 的复盘"
description: "iOS 宿主网络从 Moya/Alamofire 迁到 KMP 用了两周：慢在请求合同差异、Shared 两条消费路径、反复重做的盘点和分层验证。复盘如何用合同清单与批次出口条件逐步收敛。"
date: 2026-12-17T19:19:16+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["iOS", "Swift", "KotlinMultiplatform", "迁移", "踩坑", "构建", "CI/CD", "原创"]
---

12 月 3 日，KMP 网络试点开始；12 月 17 日，提交移除宿主 Moya/Alamofire 的最终候选。两周里没有一次性的整体替换，只有一批批请求族、一次次 Shared 版本对齐和一层层验证。表面目标是删掉两个 Pod，真正难的是证明业务请求换了传输之后，合同一点没变。

> **结论**：迁移慢，不是因为请求数量多。每个请求族都带着自己的合同——参数放 query 还是 body、空值怎么序列化、取消怎么传到传输层、401 怎么刷新；再加上 Shared 的二进制与源码两条消费路径、被抓起来反复重做的全量盘点，以及本地、CI、真机三层证据互不替代，两周里写代码的时间远少于对齐和取证的时间。

## 一、起点：门面后面藏着两套 transport

`UGHttpService` 看起来已经是唯一入口，但它内部按 target、请求形态和 session 条件分流：一部分走 Moya provider 和 Alamofire session，一部分转成 Shared 请求交给 KMP，下载、签名上传等专用入口还有直接调用 `URLSession` 的。从业务调用点看过去，根本分不清一条请求到底走了哪条路。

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

图里是宿主迁移前的结构，不含已经独立使用 KMP 的 RN 通用请求。Alamofire 同时还兼着 reachability，WebSocket 的实际传输由 `URLSessionWebSocketTask` 执行——所以「删掉 Alamofire」牵动的从来不止 HTTP。

删掉 Pod 声明是一行的事，但要回答三个问题才有资格删：

- 所有生产调用点是否都已迁移？
- 迁移后的行为是否与旧路径等价？
- 旧路径是否真的没有调用方了？

这三个问题要三种不同的证据，后面的节奏基本由它们决定。

## 二、慢在哪：四类耗时

### 1. 传输库 API 一样，请求合同不一样

调用方依赖的不只是 HTTP 方法和 URL。编码器会决定参数放在 query 还是 body、空字典要不要发送 `{}`、默认 `Content-Type` 带不带 charset、布尔值和数组怎么序列化。Moya 的 callback queue、Swift async 的取消、401 刷新与重试、响应头透出、文件写入与临时文件清理，也各有各的边界。

早期对照测试抓到的差异很具体：POST 的 query 参数被塞进了 JSON body；空 JSON 参数请求丢了 `{}`，连带丢了旧的默认请求头。原始响应批次则要把 HTTP 状态、响应头、取消和 token refresh 的结果，从 Shared API 原样交回宿主。

每遇到一种请求形态，都得回到真实调用点确认旧行为。普通 JSON 的测试通过，推不出整个宿主网络已经等价。

### 2. Shared 有两条消费路径，只验一条等于没验

宿主既消费发布的 Shared XCFramework，也支持本地源码模式。只跑 CocoaPods 二进制 consumer，就会漏掉子模块 gitlink 与导出 API 不匹配导致的源码构建失败。

这次撞上的就是这种：宿主 pin 的 Shared API 已经包含文件 PUT 能力，但源码模式的 gitlink 指向的提交还没有这个 API。把 gitlink 对齐到实际发布 tag 之后，两条路径的能力才一致。

发布侧还压着一层边界：发布流水线成功，不等于最新合并的改动进了被消费的 tag。得对照合并提交、tag 指向、制品内容和宿主锁定版本，不能把「包发布成功」读成「候选 API 已发布」。

### 3. 全量盘点被反复重做

早期计划把请求族逐一展开，执行中又不断按实际调用和 Shared 已有能力调整：UHNetwork 里已经有 multipart，不该重复实现；部分 `URLSession` 下载是独立的文件生命周期，不等同于普通 HTTP；有些旧 target 没有生产构造点，迁它并不增加线上覆盖。

范围一变就重做一次全量盘点，方向没错，但反复吃掉实现时间。后来的做法是把路线图当成唯一状态源，每个 MR 只更新受影响的行；只有碰到依赖边界变化（删 Pod、改 Shared pin）时，才重新跑对应的全量搜索。

### 4. 每层证据只回答一个问题

| 证据层 | 能回答什么 | 替代不了什么 |
|---|---|---|
| 定向 XCTest | 门面与调用语义的合同是否等价 | 真实网络、真机资源占用 |
| Release build 与链接产物 | 该配置确实编译，且没有链进旧模块 | 运行时行为、依赖安装 |
| CI 流水线 | Runner 上的依赖安装、测试与策略检查 | 本地环境差异、真机业务 |
| 真机业务请求 | 真实网络、服务端、证书挑战、大文件内存与后台生命周期 | 边界条件的快速回归 |

任何一层都不能替另一层下结论。这次就有反例：源码 Pod 验证一度卡在受管 JDK 下载返回空内容，SwiftLint job 又遇到 Runner 拉源码时连接重置。这两个作业根本没跑到代码检查，不能记成「lint 通过」或「源码构建通过」。这类误记最容易骗过自己。

## 三、怎么收敛：分批迁移，每批可回退

策略是按请求形态逐批切换，每批都留回退点：先固定 Foundation 请求的编码并与旧行为对照，再依次迁普通 endpoint JSON、原始响应、multipart、预签名文件 PUT 与分片、下载资源，然后替换 Alamofire 的 reachability，最后清理 provider、适配器、fixture fallback、死代码和 Pods。`UGHttpService` 继续做业务门面，RN 通用请求不重做，Android 不进范围。

每批的动作固定成两步：

- 先从生产调用点找入口，再写合同测试；
- 测试比较新旧传输收到的 URL、headers、body、status、response headers、错误和取消次数。

没有生产调用证据的 API 标为待确认；Shared 已有能力直接复用，不把新增的进度或取消接口包装成「兼容性修复」。

Shared 侧走独立项目流程：合并、发布不可变 RC、宿主更新锁定版本。宿主验证同时覆盖已发布的二进制和实际需要的源码模式。清理旧依赖之前，再搜一遍生产 import、fallback、provider、插件、Pod lock 和链接产物。

```mermaid
flowchart LR
    A[12 月 3 日<br/>Shared HTTP 试点与行为基线] --> B[12 月 11 日至 14 日<br/>JSON、原始响应、multipart]
    B --> C[12 月 15 日至 16 日<br/>上传下载、分片、观测与 reachability]
    C --> D[12 月 17 日<br/>删除 Moya/Alamofire 的宿主候选]
    D --> E[CI 验证<br/>单测通过 · UI test 运行中 · lint 重试排队]
    D --> F[设备验收<br/>网络切换 · WebSocket · 真实 OSS · RSS]
```

时间线把代码迁移的阶段和最后的依赖清理分开画。每个节点都是若干批可单独回退的改动，末端两条验证线仍然各自独立。

### 迁移之后是什么样

12 月 17 日的最终候选（下称 8d 候选）保留了宿主门面和业务解码边界，由门面把支持的 HTTP 形态统一交给 Shared/UHNetwork。业务层还是调用熟悉的入口，不直接依赖 KMP 类型。reachability 换成 `NWPathMonitor`，WebSocket 继续由 Foundation 承载。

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

图里的「单轨」专指本次范围内的业务 HTTP transport。这张图画的是 8d 候选的代码形态；截至本文日期最终 MR 仍是 Draft、CI 没跑完，所以别把它当成已合入的状态来读。

## 四、散落在各篇里的踩坑记录

这次的行为差异和工程问题分散在多篇短记录里。下面把它们连回主线：需要细节时按行点进去，复盘正文不再重复排障过程。

| 阶段 | 已验证的问题 | 经验记录 |
|---|---|---|
| Shared 试点 | 编译通过不代表 Swift 能解开 Kotlin 返回值；旧 RC 的 Result 装箱和 30 秒总超时与宿主预期不符，需用固定制品和回环服务验证响应与超时。 | [Swift 消费 KMP Raw HTTP：验证 Result 装箱与 Darwin 超时](../kotlin-result-darwin-http-probe/) |
| JSON 请求构造 | POST 方法本身不能决定参数放置位置；空字典也不能一概短路。请求和测试还必须区分 JSON 语义相等与原始字节相等。 | [保留 POST query 编码](../ios-http-post-query-encoding/)、[保留空 JSON 请求体](../ios-http-empty-json-parameter-encoding/)、[区分 JSON 语义与字节](../ios-json-transport-semantic-parity/) |
| 原始响应与回调 | Swift Task 的取消必须传到当前传输 attempt；共享 401 刷新与单个页面请求有不同生命周期。回调队列也要按旧门面合同核对。 | [iOS 原始 HTTP async 门面的取消边界](../ios-async-raw-http-cancellation-boundary/) |
| 上传与下载 | 复用已有 multipart 能力比重复造 API 更稳；文件下载还要分别确认跳转、字节上限、总超时、取消和临时文件清理。 | [KMP iOS 文件下载边界](../kmp-ios-file-download-contract/) |
| 请求观察 | 传输路径切换后，日志/检查器会接触更多请求；敏感 header 和 body 必须在进入持久化边界前统一脱敏。 | [iOS HTTP 调试检查器的存储边界脱敏](../ios-http-inspector-sensitive-data-redaction/) |
| Shared 与源码模式 | 二进制 Pod 通过不证明源码模式通过；worktree 中的 JDK、Gradle 项目路径与 Ruby/CocoaPods 环境都要在真实命令边界验证。Shared 发布成功也要继续核对 tag 与制品是否包含所需提交。 | [Shared worktree 的 JDK 与 Gradle 项目路径](../shared-kmp-worktree-gradle-test/)、[Ruby 环境串味](../xcode-script-rvm-toolchain-injection/)、[KMP iOS RC 发布复盘](../kmp-ios-rc-publish-retro/) |

这些记录不在同一个层次上，混着看会得出错误结论：回环服务验的是 Shared transport，宿主 XCTest 验的是门面和调用语义，Runner 验的是 CI 环境，真机验的是业务网络和资源占用。

## 五、当前证据与未关闭项

截至 2026 年 12 月 17 日，已经拿到的证据：

- Podfile 与 lockfile 中已无 Moya、Alamofire，生产适配层已删除；
- 候选分支四个定向 XCTest 类共 160 项通过；
- iPhone Air arm64 Release build、`make pods`、`make verify-lock`、静态扫描与 Release 链接产物依赖检查通过；
- 独立 Copilot Critical 审核与 GitLab AI Review 都是 Critical 0。

还没关闭的：

- 最终 MR 仍是 Draft。`unit_tests`、AI Review、branch guard 与安全扫描已成功，模拟器 UI tests 正在跑，SwiftLint 重试 job 仍在排队；
- 真机上的网络切换、WebSocket 重连、真实对象存储请求和大文件 RSS，都还没有用本次候选关闭。

所以本文记的是迁移过程和截至当前的证据，不是「迁移完成」。MR 状态、pipeline 结果或设备结论有变化时，本文和路线图都要跟着改。

## 六、经验教训

**把「删除依赖」定义成可测量的出口条件。** 除了 Podfile 与 lockfile，还要查生产源码、测试 target、生成的 Pods 工程、Debug/Release/UI-test 三种构建、链接 map 和最终二进制。每一项都得有自己的结果。

**先定义请求合同，再分批迁移。** 一份能复用的合同清单要覆盖参数位置与序列化、默认回调队列、取消、refresh/retry、状态码、响应头、上传下载进度、临时文件与内存。按调用方逐项映射，比按 GET/POST 分类更贴近真实风险。

**路线图只记状态，不重新发现状态。** MR 合并后更新对应阶段和目标基线；没有代码或依赖变化就不重跑全仓盘点。把代码迁移、验证、等设备条件这三类批次分开标注，能少掉很多「怎么还在原地」的错觉。

**评审要拿到真实 diff，问题要能复现。** 独立审查前先确认审查工具看到的是目标分支与候选分支之间的实际 diff。模型报的编译问题，先用编译器和最小复现核验；既不能照模型结论直接改，也不能因为本地测试过了就跳过 CI。

**给设备验收留明确尾项。** 模拟器能验路由、错误和生命周期，但替代不了真实 OSS、网络切换、WebSocket 和大文件 RSS。代码单轨可以阶段性收尾，运行环境验收单列开放项，别用「迁移完成」把证据缺口盖住。

## 小结

这两周不是 API 替换，是围绕请求语义、共享库发布、源码与二进制双消费、宿主兼容边界和多层验证，把双轨一点点消掉。做得最有效的是把真实调用点和可复核的合同写进每批的出口条件；最该改的是更早建立稳定的路线图状态源、少做重复盘点，并在计划里把「代码完成」「CI 通过」「真机验收」当成三件事分开写。
