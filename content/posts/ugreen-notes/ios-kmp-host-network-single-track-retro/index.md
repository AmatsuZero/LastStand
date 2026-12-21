---
title: "把两条 HTTP 路并成一条：iOS 原生网络迁到 KMP 共享层的语义对齐"
description: "iOS 原生用 Moya + Alamofire，Android 与 RN 走 KMP 的 Ktor。并成一条后，参数、空值、超时与取消都要重证；收尾再把文件、图片、扩展和组件内库的请求收进同一层。"
date: 2026-12-18T10:44:23+08:00
lastmod: 2026-12-21T21:05:00+08:00
draft: false
categories: ["绿联工作笔记"]
tags: ["iOS", "Swift", "KotlinMultiplatform", "迁移", "踩坑", "原创"]
---

UgreenHome 是一个原生与 React Native 混编的工程：宿主里有 Swift 页面，也有一批 React Native 页面，业务模型、设备协议和网络客户端沉在一层 Kotlin Multiplatform（KMP）里，Android 与 iOS 共用这套共享代码。于是这个 App 的网络栈天然分成三层：Swift 门面、跨语言边界、共享传输。

网络请求因此被切成了几块。Android 一直走 KMP 里的 Ktor 客户端，RN 页面经原生桥接也进同一个客户端；唯独 iOS 原生页面自己维护着一套 Moya + Alamofire，另有几处直接调 `URLSession` 的文件下载与签名上传入口。

双轨的代价不在写代码，在所有权的分裂。同一个接口有两份实现，就同时有两个超时口径、两套取消语义、两处重试与刷新、两份观测日志：加一个请求头、改一处参数编码、调一次重定向策略，两边都要动且必须一致。线上出问题时，第一步不是看日志，而是判断这个请求从哪条路发出去——错误码、回调队列、日志位置都不同。接口一多，连接口归谁管都要翻代码确认。

作为架构师，我决定对现在这种双轨现状进行治理，目标只有一个：把 iOS 网络 transport 的所有权从宿主收到共享层，宿主只留门面与业务解码，三端共用一套请求实现、一条排查路径。对外合同必须原样保住：参数位置、空对象 `{}`、超时起点、取消生效、回调队列。这五条既是出口条件，也是这次专项的全部难点。

## 一、双轨长什么样

```mermaid
flowchart LR
    Swift[Swift 原生页面] --> Facade[UGHttpService 门面]
    Facade --> Moya[Moya target / provider]
    Moya --> AF[Alamofire session]
    Direct[文件专用入口] --> URLSession[URLSession]
    RNi[RN 页面] --> Bridge[NetworkRNBridge 原生网关]
    Kotlin[Android 页面] --> KMPNet[KMP 网络客户端<br/>Ktor]
    Bridge --> KMPNet
    AF --> API[后端接口]
    URLSession --> API
    KMPNet --> API
```

图上从 `UGHttpService` 出发的那条，是 iOS 原生页面在用的；KMP 那条并不空——RN 的通用请求早就在经 `NetworkRNBridge` 调 KMP 的 `NetworkClient`，缺的只是给 Swift 原生调用的入口。两条线打的是同一批后端接口，所以这次不是加能力，而是把一条已经能工作的路径换掉。

## 二、三套 API 与两个词

图上的三个名字对应三层实现，后面所有差异都要靠它们表述，先把各自的位置说清楚。

- **Moya** 是 iOS 侧的声明式封装。一个接口用一个枚举描述：请求方法、`task`、请求头。`task` 很关键——它不只携带参数值，还携带编码规则（参数放 query、放 JSON body、还是干脆没有 body）。Provider 负责把枚举变成 `URLRequest`、执行、把结果回调到指定队列[^moya-task]。
- **Alamofire** 是更底层的 session 与请求构造，还附带网络可达性监听（`NetworkReachabilityManager`）。Moya 的执行层就是它[^alamofire-reachability]。
- **Ktor** 是 Kotlin 侧的 HTTP 客户端。在 iOS 上它通过 Darwin engine 落到 `NSURLSession`，但超时参数是 Ktor 自己的语义，需要折算。

另外两个词需要先约定：**门面**指 `UGHttpService`，业务代码唯一调用的那层入口，它保证的东西（回调队列、错误形态、取消行为）就是所谓的「合同」；**适配层**指这次新写的 Swift 代码，把门面的请求翻译成 KMP 客户端的调用。

Kotlin 的 public API 会被导出成 Objective-C 头文件，Swift 通过 XCFramework 消费；挂起函数变成带 completion 的方法，泛型和密封类在 Objective-C 侧会退化[^kotlin-objc-interop]。跨语言交付的一切怪现象都从这一层开始[^kmp-xcframework]。

一个 Moya target 的声明（省略 `sampleData` 等必填项）：

```swift
enum DeviceAPI {
    case algorithms(model: String)
}

extension DeviceAPI: TargetType {
    var path: String { "/algorithm/list" }
    var method: Moya.Method { .post }
    var task: Task {
        .requestParameters(parameters: ["model": model], encoding: URLEncoding.queryString)
    }
    var headers: [String: String]? { ["Content-Type": "application/json"] }
}
```

方法写着 `.post`，参数却要求进 query——编码规则藏在 `task` 里，只看方法名会读错这个请求。迁移要做的，就是把这类声明隐含的语义逐个翻译成「KMP 客户端调用 + 宿主解码」。

## 三、迁移期间：门面后面多出一条可切换的路

`UGHttpService` 是原生业务的唯一入口，也是最该被保住的那层合同。迁移之前它后面只有一条路：Moya target 交给 Alamofire session，下载、签名上传等文件专用入口直接调 `URLSession`。

迁移期间，门面后面多出可切换的一条，旧路径留作回退：

```mermaid
flowchart LR
    App[原生业务调用方] --> Facade[UGHttpService 门面]
    Facade --> Route{请求形态 / fallback 条件}
    Route -->|还没搬的请求| Moya[Moya target / provider]
    Moya --> AF[Alamofire session]
    Route -->|已切换的请求| Adapter[宿主请求适配器]
    Adapter --> Shared[Shared iOS 网络入口<br/>UgreenHomeShared / UHNetwork]
    Direct[部分文件专用入口] --> URLSession[URLSession]
    RN[RN 业务请求] --> Bridge[NetworkRNBridge 原生网关]
    Bridge --> Shared
    AF --> Server[HTTP 服务]
    URLSession --> Server
    Shared --> Server
```

两张图都省略了一条与 HTTP 无关的线：Alamofire 还兼着 reachability——`UGNetworkMonitor` 和 `UGWebSocket.swift` 都在用它判断网络回来了没有。WebSocket 的数据传输本身走 `URLSessionWebSocketTask`，只有「断线后等网络恢复再重连」这一步依赖 Alamofire。

双轨不是继承来的，是迁移过程中造出来的：先给 KMP 补 iOS 入口，再在门面后面加一条可切换的新路，然后把请求一族一族搬过去，每切完一批旧路径都还能回退，直到所有请求族都搬完才删掉旧依赖。

删掉 Pod 声明是一行的事，但要回答三个问题才有资格删：所有生产调用点是否都已迁移？迁移后的行为是否与旧路径等价？旧路径是否真的没有调用方了？三个问题对应三种证据，也决定了验证只能分层做。

## 四、请求构造：编码规则不在方法名里

三个问题里最难证的是行为等价，而行为等价从请求怎么拼出来开始。门面这一层要兑现的，是 Moya `task` 里那份声明语义：方法、参数位置、编码规则、默认头。第一处差异就出在这里——一个算法清单接口声明的是 POST 加 `URLEncoding.queryString`，方法名是 POST，参数却要拼在 URL 上。适配层只看了方法名就调用 `JSONSerialization`，型号参数于是从 URL 里消失了，服务端拿到一个空参数请求。

根子在于 Moya 的 `task` 同时带着参数值和编码规则，旧适配层只读了值，把此前已迁移接口的 JSON 规则推广到了所有 POST。修法是先写入 target 的 URL、方法和请求头，再把参数交给它自带的 encoder；鉴权重试时重建请求，也要沿用同一个编码器。

```swift
var request = URLRequest(url: endpointURL)
request.httpMethod = target.method.rawValue
request.allHTTPHeaderFields = target.headers

// task 里的 encoding 才是"参数去哪儿"的答案，method 不是
if case let .requestParameters(parameters, encoding) = target.task {
    request = try encoding.encode(request, with: parameters)
}
```

对照用例用带空格、加号、与号、斜杠和中文的型号，一次就能同时检出参数位置和转义差异。这类差异只在切换前用旧构造器对照才看得见，等业务报错再回头查，成本高得多。

第二处坑在空值。新编码器在判断编码类型之前，统一做了「参数为空就返回原请求」的短路，于是两条既有空参数请求丢了 `{}`，默认请求头也从 `application/json; charset=utf-8` 退成 `application/json`。麻烦在于两种编码规则对空值的处理本来就不一样：

| 参数状态 | URL 编码（default / queryString） | JSON 编码 |
|---|---|---|
| `nil` | 保持原请求 | 保持原请求 |
| 空字典 | 保持原请求，不追加 query、不生成表单正文 | 序列化出 `{}`，并补默认请求头 |
| 非空字典 | 追加 query | 序列化正文 |

所以短路只能放在 `nil` 这一个分支上，之后按编码类型分派；调用方显式给了 `Content-Type` 就保留原值，明确声明「没有参数」的请求也不该凭空生成 `{}`。空 JSON 的用例值得固定留一条，比只用带字段的 fixture 可靠——正是它让两条老用例把差异暴露了出来。

第三处差异只在断言写法上暴露。一条 PUT 用例断言两份请求体 `Data` 相等，都是 38 字节，`XCTAssertEqual` 却失败；解析后是同一个对象，差异只来自字段顺序和空白。断言要跟着合同走：JSON 对象比较解析后的语义，原始响应、签名覆盖的正文才逐字节比；解析失败要让测试失败，不能静默跳过比较。两类断言混在一起，序列化器的表示差异会被报成接口行为失败，反过来也可能掩盖真正的字节损坏。

## 五、跨语言边界：Kotlin 的返回值到 Swift 长什么样

跨语言这一层的坑不在 HTTP 协议里，而在「Kotlin 编译成 Objective-C 再被 Swift 消费」这条缝上。

最直观的一次是编译通过、Swift 却解不开返回值。回环服务器返回了 200，Swift 侧仍然拿不到响应：两个被测静态 XCFramework 把挂起函数的 Kotlin `Result<T>` 导出成了 Objective-C 通用对象，成功和失败在运行时是同一个类型，两条路径的 `NSError` 都为空。诊断文本能显示 Success 还是 Failure，但它不承诺字段和格式。

项目里真实的 iOS 入口长这样。先看 Kotlin 侧：

```kotlin
// core-net/src/iosMain —— 给宿主的 raw HTTP 入口之一
fun NetworkClient.startIosRawBytes(
    request: RawHttpRequest,
    idleTimeoutMillis: Long,
    completion: (IosRawBytesResponse?, NSError?) -> Unit,
): IosRawHttpCall
```

导出成头文件之后，它长这样：

```objc
// UgreenHomeShared.h（XCFramework 里真实导出的声明）
- (UHSIosRawHttpCall *)startIosRawBytesRequest:(UHSRawHttpRequest *)request
                            idleTimeoutMillis:(int64_t)idleTimeoutMillis
                                   completion:(void (^)(UHSIosRawBytesResponse * _Nullable,
                                                        NSError * _Nullable))completion
    __attribute__((swift_name("startIosRawBytes(request:idleTimeoutMillis:completion:)")));
```

一行声明里能看出四件事：类名统一加框架前缀（`NetworkClient` → `UHSNetworkClient`）；Kotlin 的扩展函数在 Objective-C 里变成一个 category（`UHSNetworkClient (Extensions)`）；`Long` 变 `int64_t`；带两个返回位的函数类型变成 block。Kotlin 侧那句注释「completion 在哪个线程不确定」也一并继承下来——Swift 调用方拿到的回调可能在任意队列，这也是适配层必须显式切回主队列的原因。

`Result` 版本更糟。Kotlin 里写 `suspend fun ...: Result<RawResponse>`，导出后泛型被擦成一个 `id`，静态上成功和失败是同一个类型：

```objc
// 旧制品里的导出（示意）：成功与失败都只能从这个 id 里猜
- (void)fetchRawWithCompletion:(void (^)(id _Nullable, NSError * _Nullable))completion;
```

修法是在 iOS 入口导出一个结果对象，由私有构造保证 `response` 和 `error` 恰有一个带值。在 Kotlin 里它是一个私有构造的类，导出到 Objective-C 只有两个只读属性，Swift 侧第一次能看见「要么响应、要么错误」：`IosRawHttpResult`（`UHSIosRawHttpResult`）。它的语义是：完整的 HTTP 响应（包括空正文的 401）带状态码和正文，传输失败保留 Darwin 原始 `NSError`，引擎把 Foundation 超时转成 Ktor 异常时，再把错误码恢复成 `NSURLErrorDomain`。

取证靠的是固定制品加回环服务：向原传输和候选传输各喂正常 JSON、直接断连、响应空闲和分块传输四类输入，逐项记录 Swift 类型转换结果、回调错误与耗时。在 iOS 26 模拟器上，两份旧制品对正常响应的类型转换都失败；新入口拿到完整的 200 正文和空正文的 401，直接断连得到 `-1005`，响应头之后停止发送约 21 秒得到 `-1001`[^nsurlerror]。

超时是另一处对不上的口径：30 秒总超时和 20 秒空闲超时不是一回事。老实现装的是 30 秒总请求时限，对照组 URLSession 设的是 20 秒等待新数据。响应空闲时，前者约 30 秒才放弃、后者约 21 秒；改成一个每 5 秒发一段、持续 35 秒的响应，URLSession 完整成功，共享客户端仍在 30 秒被中止。

Ktor 3.5.1 的 Darwin engine 把 `socketTimeoutMillis` 折算成 `timeoutInterval`[^ktor-timeout]，只设它仍会继承客户端的总时限；需要空闲超时的请求要同时设置 `socketTimeoutMillis = 20_000` 和 `requestTimeoutMillis = INFINITE_TIMEOUT_MS`，缺一个，长响应就会中途断掉。

取消更容易被想当然：`Task.cancel()` 不会自己走到传输句柄。Swift Task 和 callback transport 分属两层：页面退出时取消 Task，底层请求照跑，只是没人再听结果。做法是给「页面拥有生命周期」的请求单独开一个入口，用 `withTaskCancellationHandler` 把取消交给当前句柄[^task-cancellation]；桥接状态按 attempt 记录唯一标识，取消先标记完成、摘除句柄，再取消传输并恢复 continuation，迟到或重复的回调不会再恢复一次。

这里还叠着两个所有权边界。401 刷新由 token manager 持有，多个请求可能等同一个刷新结果，页面取消只结束自己那次等待，刷新完成后 operation 仍有效才重试。登出更麻烦：早期实现先交付 `tokenExpired` 再清空取消闭包，此时底层请求还在跑，之后谁也取消不到它——测试里期望取消一次，实际记录零次。登出必须走会取消当前传输的收尾路径，并在同一同步边界里先标记结束。同步完成还藏着一个坑：不按 attempt 记录取消对象时，旧请求晚返回的句柄会把刚启动的重试一起取消，回归里看到的取消顺序是 `[1, 0]`，预期只有 `[1]`。

这些边界靠一组细碎的用例钉住：进入前取消、传输中取消、句柄晚附加、401 刷新等待、重试取消、同步完成、重复回调，共 11 个；取消与完成的竞争再重复跑 80 轮。

还有两处不在协议里、调用方却能立刻感觉到的问题。multipart 上传的 URL 解析失败分支只有日志和 `return`，调用方会一直 pending。另外旧上传没有指定回调队列，Moya provider 默认 `callbackQueue` 为 `nil`，实际跑在主队列，而 KMP 侧的上传接口不提供队列参数——适配层要在交付结果前显式切回主队列，才算保住门面合同。测试侧对应地要用带超时的 expectation 并断言只完成一次，否则「漏回调」会变成测试自己挂住。

## 六、文件下载：合同写在导出头里

文件这一类的问题更隐蔽：方法名带 download，不代表语义齐全。当时宿主锁定的那版 Shared 导出头写明：不跟随重定向；响应正文超过 `maximumBytes` 就停止写入；取消或传输失败会关闭并删除部分文件；完整响应留下文件，由调用方继续校验或移动。

它只暴露 idle timeout，没有资源总时限，所以旧请求的 30 秒总超时仍要由宿主适配器自己维护；非 2xx 和长度不一致这类业务校验失败，也由宿主删除已完成响应留下的临时文件。到了 rc34 才多出显式的「下载并跟随重定向」入口，跨 origin 时会移除调用方提供的 header——重定向是显式选择，升级版本号不等于所有下载都开始跟随跳转。

这里还有个容易写错的实现细节：克隆 `NSMutableURLRequest` 后重新给 `allHTTPHeaderFields` 赋一个过滤后的字典，并不会删掉 clone 里已有的头，必须逐个 `setValue(nil, forHTTPHeaderField:)` 才能真的把 `Authorization` 摘掉。

验证跳转策略时，别用 POST 当探针。被测 Ktor 配置下，默认策略同样会保留 POST 的 302，于是「接到了默认入口」的实现也能通过断言。改用同一客户端的两个 GET 分别指向独立目标：禁止跟随的入口必须返回原始 302、`Location` 和原始正文，默认入口必须返回目标页的 200 和目标正文，服务端再按路径和次数比对访问记录。故意换错入口时，服务端会因多收到一次目标请求而让测试失败，这才算真的验到了路线。

测试替身有两处容易误判。`NSURLProtocol` 分两段发送正文时，`NSURLSession` 可能合并成一次进度回调，所以只能断言已报告字节数单调递增、终值等于总字节数，再单独校验落盘内容，不能把 fixture 的块数写成回调次数断言。要验证重定向委托，fixture 必须走 `URLProtocol(_:wasRedirectedTo:redirectResponse:)`[^urlprotocol-redirect]，只回一个 302 证明的是「把原始重定向交给调用方」，不是「跟着跳了」。

还有一个真机才会遇到的窗口：下载文件已交给图片处理队列，解码却还没读它，此时文件不可读。用 `try?` 直接结束会跳过订阅者 completion，inflight 项也留在原处，后续同一资源只会继续合并到旧项。读取失败要转成脱敏的处理错误、走统一 completion 清理，并在 `defer` 里归还订阅。

## 七、观测：脱敏入口与日志

前面几类都在请求路径上，脱敏和日志不在，却同样属于门面合同的一部分。最容易被漏掉的是脱敏入口：宿主网络调试器靠注册 `URLProtocol` 抓包，但请求一旦从 KMP 发出，就不再经过宿主注册的那层；调用方另行把请求和响应塞进调试检查器。只在 `URLProtocol` 或适配层外层过滤，就漏掉了这条路径。凭据可能出现在查询参数、认证头和正文里，所以要在检查器保存记录之前统一处理：遮盖 URL 里的用户信息和敏感参数、按字段名过滤认证类 header、对 JSON 正文递归处理敏感键、对非结构化文本处理 Bearer/JWT 值。顺带确认一条 raw 请求只落一条记录——宿主拦截层和适配层各记一次，既误导排障，也把同一份敏感内容暴露两遍。

日志这条线也会漏。业务拦截器的 bypass 标记只作用于自定义拦截器链，启用 Ktor 内置 `Logging` 之后，预签名 PUT 路径照样把签名 URL、签名头和二进制正文打到标准输出。既有流式上传靠文件传输属性过滤日志，把同一属性加到缓冲二进制路径上才盖住；传输失败的诊断则只记错误域和错误码。验证要往正文里塞独立标记，同时查标准输出和错误输出，去掉过滤属性做反向验证时必须能看到泄漏断言失败。

第三个容易漏的地方在跨仓版本。宿主 pin 的 Shared API 已包含文件 PUT 能力，源码模式的 gitlink 却还指向缺少该 API 的提交——「发布成功」只说明 tag 存在，不说明被消费的那份制品里有这个接口。合并提交、tag 指向、制品内容、宿主锁定版本，四样对上才算一致。

Shared iOS RC 发布中如何分辨编译、链接、上传与 Specs 阶段，见[KMP iOS RC 发布复盘](../kmp-ios-rc-publish-retro/)。

## 八、差异清单

把散在前面几处差异按调用方能感知的东西归类，比按 GET/POST 分组更贴近真实的差异面：同一族请求里，参数位置、头的默认值和取消语义都可能各自不同。第三列是新实现最容易写错的地方，第四列是把它验出来的手段。这张表也是这次专项留下的东西——以后换传输、升级共享层版本，按行核对就能判断改动有没有越界。

| 检查项 | 旧实现的可观察行为 | 新实现容易怎么错 | 怎么验 |
|---|---|---|---|
| 参数位置 | Moya 的 `task` 决定参数进 query 还是 body，POST 也可能走 query | 只看请求方法，一律序列化成 JSON body | 用旧 target 生成一次 `URLRequest`，比对 URL 与 body |
| 空值 | URL 编码下 `nil`/空字典都不发正文；JSON 编码下空字典要发 `{}` | 统一短路「参数为空就跳过」，把 `{}` 也跳掉 | 固定一条「空字典 + JSON」用例 |
| 默认请求头 | `Content-Type` 带 `charset=utf-8`；调用方显式头优先 | 手写头常量，覆盖或丢掉 charset | 断言完整的头字符串 |
| 序列化细节 | 布尔、数组、大整数、中文的文本形式由旧序列化器决定 | 换库后逐字节比较，或反过来只比语义 | 对象比语义，签名正文比字节 |
| 状态码 | 非 2xx、空正文 401、3xx 都原样交给调用方 | 新客户端自动跟随 3xx、把 401 吞成通用错误 | 回环服务按需造出每种响应 |
| 取消 | 取消 Swift Task 后，底层请求随之停止 | 只取消 Task，传输继续跑到完成 | 进入前取消、传输中取消、句柄晚附加 |
| 刷新与重试 | 401 由 token 管理器统一刷新，多请求等同一结果 | 每个请求各自刷新，或重试用错编码器 | 一次刷新后重试的断言 |
| 回调队列 | 门面 completion 固定在主队列 | 新客户端在后台队列回调，UI 更新炸线程 | XCTest 里断言 completion 所在线程 |
| 上传 | multipart 正文、签名头、自定义 `Content-Type` | 上传接口没有队列参数，进度语义也不同 | 先读导出头，再跑字节级回环 |
| 下载 | 不跟随重定向、字节上限、失败删半截文件 | 默认跟随跳转，失败后留下残文件 | 分别给「拒绝跳转」「跟随跳转」建用例 |
| 图片下载 | 头像、设备卡片、相册等经 Kingfisher 直连，解码与缓存由它负责 | 换传输时把解码、缓存一起搬走，或漏掉某类 URL source | adapter probe 验请求映射与生命周期，真机看缓存命中与失败重试 |
| 组件内下载 | 相册库自带下载器直连网络，状态码由库自己校验 | 只换宿主调用点，库内部仍自建 session，或漏掉视频预览链路 | 真机存图与存视频；保存弹窗超时后确认底层请求已停 |
| 观测 | 一条请求只落一条记录，凭据不进存储 | KMP 请求绕过 `URLProtocol`，脱敏被跳过 | 注入合成凭据，断言原文不进存储 |
| 资源 | 大文件不整包读进内存，支持后台生命周期 | 一次性读进内存，或没有后台任务兜底 | 真机长响应；模拟器只能覆盖状态机 |

表里每一行都可能对应一次返工。工作量不在「把请求换一个 client」这一步，而在这十四行各自的对齐与取证。

## 九、四处边界判断：换、删、复用、不动

专项里真正需要架构决定的，不只是「怎么迁」，还有四处边界怎么划：哪些能力换实现、哪些直接删、哪些复用现有 API、哪些明确不碰。判断标准是同一条——有没有调用方，以及这个语义该归谁。

**换实现：可达性。** reachability 有真实调用方，不能跟着实现一起删。`UGNetworkMonitor` 里 `NetworkReachabilityManager(host: "www.baidu.com")` 换成 `NWPathMonitor`，能力保留，实现换掉。

**删代码：WebSocket。** 换 reachability 时顺手查了调用链：`LXWebSocket` 和 `LXWebSocketProtocol` 在全仓零引用，唯一还提到 WebSocket 的地方是 `UGAppConfigManager` 里一个直接返回 `nil`、也没有调用者的 `currentWebSocketURL()`。它不属于「要迁移的能力」，而是死代码——445 行的类型文件整份删掉，也没有为「三端统一」在 KMP 里预先造 Socket API；Shared 的 Kotlin 源码和 RN 侧同样搜不到 Socket 客户端。

**复用而不是重设计：UHNetwork 的公共 API。** 专项期间没有重写共享层接口，也没有把宿主解码和登录生命周期整体下沉。三端共用一层的前提是这层稳定；迁移和重设计压在同一窗口里，风险会叠在一起，出问题时也分不清是哪一头引入的。宿主保留门面与业务解码，Shared 的 `feature-auth` 继续承载可共享的会话与 token 策略，iOS coordinator 负责原生登录与系统集成。

**明确不动：证书信任。** iOS 的 trust policy 要 Darwin challenge 和 C interop，Android 用系统默认 TLS 信任，没有等价的自定义绕过逻辑可以搬。能共享的只是策略数据与规则，判定仍由两端分别执行、分别验证。这类「看着能统一、实际是平台语义」的边界要提前划出去，否则会在迁移后期变成一次没有产出的重构。

同样是「Alamofire 相关」或「跨端一致」的说法，落到代码上可能是四种完全不同的动作。判断依据是调用链和所有权，不是清单上的措辞。

## 十、验证：四层证据各回答什么

上一张表第四列写的只是手段名，落到证据上还得分层。四层证据互不替代，因为它们回答的是四个不同所有者的问题：合同归业务，依赖归构建，流水线归 CI 配置，真实网络与资源归发布前的设备验证。

| 证据层 | 能回答什么 | 替代不了什么 |
|---|---|---|
| 定向 XCTest | 门面与调用语义的合同是否等价 | 真实网络、真机资源占用 |
| Release build 与链接产物 | 该配置确实编译，且没有链进旧模块 | 运行时行为、依赖安装 |
| CI 流水线 | Runner 上的依赖安装、测试与策略检查 | 本地环境差异、真机业务 |
| 真机业务请求 | 真实网络、服务端、证书挑战、大文件内存与后台生命周期 | 边界条件的快速回归 |

报告指错层时，这张表能立刻给出该去哪一层核对。有一次启动基线失败，报告写的是「状态审计不完整」，顺着查下去很容易得出「审计契约没跟上 KMP 惰性初始化」的结论——但「没观察到旧事件」既不能证明启动没向 KMP 要过配置，也不能证明审计模型过期。核对请求计数和 fixture 才找到真因：样本里的墨水屏型号 `0C0001` 缺少 `productPlatform` 字段，Shared 对这类存量型号按设计回退到 UGIOT。mapper 的行为是对的，是 fixture 没描述清楚它要模拟的 RTCX 设备，「模拟 RTCX」于是变成了「访问 IoT 配置」。

修法从两头下手：fixture 补上明确的 `productPlatform: "rtcx"`；审计边界改成精确统计 Shared 的 `platform=iot` 配置请求，启动期间必须为零，同时继续要求 RTCX 注册和私有服务访问为零。改完三个样本的 `kmp_iot_configuration_request`、`rtcx_register`、`rtcx_private_service` 都是 0——不是把失败改名，是真的没有再发那条请求。

同一轮里还有一处诊断盲区：失败码其实已经写在每个样本的 `manifest.json` 里，但没有汇总到日报读取的 `run.json.failure`，上层只看到通用的 `execution_failed`。报表修复把首个受控失败码汇总到顶层，同时保留样本 manifest 和 JUnit 明细。

「删干净」本身也要可测量：除了 Podfile 与 lockfile，还要查生产源码、测试 target、生成的 Pods 工程、Debug/Release/UI-test 三种构建、链接 map 和最终二进制，每一项都得有自己的结果。

还没关闭的是设备侧：真机网络切换、真实对象存储上传下载和大文件 RSS 仍需设备与服务条件，模拟器能验路由、错误和生命周期，但替代不了这些。

## 十一、收尾：把所有发起点收进同一层

主工程删掉 Moya 和 Alamofire 之后，再扫一遍全仓，仍有十几个文件能搜到 `URLSession`。这些命中不能一起算成「漏网」：按 owner 分，只有一类是需要迁的产品请求，另两类是没人调用的死代码，以及本来就不该由门面承载的平台实现。

先收干净文件这一族。文件 PUT、multipart 上传和下载 adapter 原先各自直接调 Shared 的底层文件入口，自建一层胶水去接 `startIosRaw*` 那类方法；收尾时都改成走 UHNetwork 的类型化 transport，门面与业务解码的边界不动，底层只留一条实现。主 App 之外还有两个活跃消费者：通知服务扩展要下载通知里的图片附件，Siri Intent 要发快捷指令请求并自己处理 token 刷新。它们只把执行器换成 UHNetwork，session store、刷新与 401 重试仍留在 extension 里，认证的 owner 没有跟着搬家。

图片这条链路是最后一个。Kingfisher 不是 HTTP 客户端，而是图像 pipeline：请求、解码、缓存、处理混在一个 `ImageDownloader` 里。所以没有替换它，只在它的 `sessionConfiguration` 首位插一个 `URLProtocol`，把请求交给 UHNetwork 的传输执行，解码、缓存和图片结果仍归 Kingfisher。这样「依赖 Kingfisher」和「请求还走它自己的网络栈」就分开了，也不必把图像处理搬进 KMP。

adapter 先在宿主写、跑通，再上移进组件做成可选 subspec：它单独带 Kingfisher 依赖，不需要图片适配的消费者仍然只依赖核心。

组件里也有一条双轨，只是藏得更深。自有 UI 组件库里内嵌了一份 ZLPhotoBrowser，相册预览里「把远程图片或视频存到相册」走的是它自带的下载器。处理方式不是把图像处理搬进共享层，而是把这份源码拆成独立 pod，把下载做成注入点：库只负责拿 URL、校验状态码、按图片或视频的 PhotoKit 生命周期管理临时文件，真正的传输交给 `UHNetwork/ZLPhotoBrowser` adapter——流式落盘到调用方给的新文件，保留状态码、headers、进度和取消句柄，保存弹窗超时能取消到底层请求。

拆完之后，这个 fork 的源码里不再有自建 session；依赖方向也写进了 podspec——相册库的核心 subspec 直接依赖 UHNetwork 的相册 adapter，宿主不必再为它单独接线。组件内的网络并没有因此完全统一：远程图片 loader 仍由宿主注入，远程视频预览仍走 `AVURLAsset` 的读取路径，这两条不在这次边界内，也没有被算成已完成。

依赖图在这轮收尾里崩了两次，都不是请求运行时的问题。第一次出在形态混用：宿主先只给主 target 用 subspec、扩展仍用核心，而组件把默认核心声明成 `default_subspecs = :none`，同一个 pod 同时以 root 和 subspec 出现在不同 target 上，CocoaPods 就会生成互相冲突的变体。

第二次是多 adapter：图片适配和相册适配并存，0.4.8 的两个 adapter subspec 各自带一份核心源码，App 选 Kingfisher、扩展选另一种组合时，CocoaPods 1.17.0 的多 variant 解析直接崩掉，Xcode 最后报的是多个命令都要产出同名 `UHNetwork.framework`。

修法一半在组件、一半在宿主：组件把默认核心整理成具名 `Core`，两个 adapter 改为依赖它，解析器回到数组路径；宿主在公共依赖入口里让每个直接消费 UHNetwork 的 target 同时声明 `UHNetwork/Kingfisher` 与 `UHNetwork/ZLPhotoBrowser`，ZLPhotoBrowser 本体仍由 App 显式依赖。这样 Specs 和本地源码联调走同一套依赖图，不用逐 target 补 subspec。锁文件校验、本机 Archive、打包流水线和它产出的 IPA 都过，重复 framework 的报错消失。

扫尾删掉的都是没有调用方的入口：宿主里一个自带的 RN 网络客户端、一个只在原型里用过的 bundle 下载方法、`downloadFirmware`，以及 E-Ink 相册那套自建的图片下载与缓存服务。它们能被静态搜到，但没有任何生产调用点。留下的 `UGNetworkURLProtocol` 是网络检查器的转发与记录层，也是全仓唯一还在构造 `URLSession` 的生产代码；Debug 探针、RTCX data channel、WebView 导航同样按职责排除。分清「漏网」和「本来就该留在别的层」，比追求「零 URLSession」更有意义。

这条边界最终写进了仓库 README：主工程、扩展和自有组件的 HTTP 统一走 UHNetwork，新增请求不再另建 Moya、Alamofire、独立图片下载或裸 `URLSession`；确需例外时说明原因，并同步更新设计说明。

证据仍然分层：组件 probe 证明请求映射、文件族与图片 adapter 的生命周期，宿主 consumer 测试证明门面合同，打包流水线证明这些 target 能一起安装、编译、产出 IPA。相册保存这条要真机存图、存视频才算过，它和设备侧那几项一起，仍旧是没有关闭的部分。

## 十二、小结：单轨之后的职责边界

删掉旧依赖之后，宿主留下的是门面和业务解码边界：门面把支持的 HTTP 形态统一交给 Shared/UHNetwork，业务层还是调熟悉的入口，不直接接触 KMP 类型。reachability 换成 `NWPathMonitor`，WebSocket 整份删除，图里只剩 HTTP 与网络状态。

```mermaid
flowchart LR
    App[原生业务调用方] --> Facade[UGHttpService 业务门面]
    Facade --> Contract[宿主请求合同与业务解码]
    Contract --> KMP[UgreenHomeShared / UHNetwork]
    KMP --> HTTP[HTTP 服务]
    RN[RN 通用请求] --> KMP
    Monitor[NWPathMonitor] -. 网络状态 .-> App
```

三层的归属因此很清楚：门面在宿主，负责业务合同；请求合同与业务解码也在宿主，负责把共享层的结果落回业务模型；传输在共享层，负责连接、超时、重定向与文件生命周期。组件与扩展通过 adapter 复用同一条传输，不再各自养一个下载器。这次换掉的是最下面那层，不是上面两层。

判断换得对不对，看的也是门面合同有没有被破坏：同一个接口，参数还在原来的位置、头还是那几个头、错误码还能落到同一个域、回调还在原来的队列、取消还是取消得掉。业务代码一行没改，才是这次迁移成功的标志。

至于共享层接下来往哪走——响应元数据与回调队列约定的进一步统一、证书信任里可共享的策略数据——都是下一阶段的独立议题，不挂在这次专项上。

写这几节时翻过的原始记录里，有些在站点上仍是草稿，所以直接链接到仓库原文，免得公开文章指向不可见页面：

- [POST query 参数位置](https://github.com/AmatsuZero/LastStand/blob/master/content/posts/ugreen-notes/ios-http-post-query-encoding/index.md)
- [空 JSON 请求体](https://github.com/AmatsuZero/LastStand/blob/master/content/posts/ugreen-notes/ios-http-empty-json-parameter-encoding/index.md)
- [原始 HTTP async 取消边界](https://github.com/AmatsuZero/LastStand/blob/master/content/posts/ugreen-notes/ios-async-raw-http-cancellation-boundary/index.md)
- [文件下载合同](https://github.com/AmatsuZero/LastStand/blob/master/content/posts/ugreen-notes/kmp-ios-file-download-contract/index.md)
- [HTTP 检查器脱敏](https://github.com/AmatsuZero/LastStand/blob/master/content/posts/ugreen-notes/ios-http-inspector-sensitive-data-redaction/index.md)

已发布的 [KMP iOS RC 发布复盘](../kmp-ios-rc-publish-retro/) 可以直接在站点阅读。

[^moya-task]: Moya 的 `Task` 与编码规则：<https://github.com/Moya/Moya/blob/master/docs/Endpoints.md>
[^alamofire-reachability]: Alamofire 的网络可达性监听：<https://github.com/Alamofire/Alamofire/blob/master/Documentation/AdvancedUsage.md#network-reachability>
[^kotlin-objc-interop]: Kotlin/Native 与 Objective-C 互操作，含类型映射与标准库类型的导出方式：<https://kotlinlang.org/docs/native-objc-interop.html>
[^kmp-xcframework]: 构建 XCFramework 作为跨端交付单位：<https://kotlinlang.org/docs/multiplatform-build-native-binaries.html#build-xcframeworks>
[^ktor-timeout]: Ktor 客户端超时，`HttpTimeout` 区分请求、连接与 socket 三个口径：<https://ktor.io/docs/client-timeout.html>
[^nsurlerror]: `NSURLError` 错误码，`-1001` 为超时、`-1005` 为连接中断：<https://developer.apple.com/documentation/foundation/nsurlerrordomain>
[^task-cancellation]: `withTaskCancellationHandler(operation:onCancel:)`：<https://developer.apple.com/documentation/swift/withtaskcancellationhandler(operation:oncancel:)>
[^urlprotocol-redirect]: `URLProtocol`（重定向委托见 `wasRedirectedTo(_:redirectResponse:)`）：<https://developer.apple.com/documentation/foundation/urlprotocol>
