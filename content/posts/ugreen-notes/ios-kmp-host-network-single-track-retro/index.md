---
title: "删两个 Pod 花了两周：iOS 宿主网络从 Moya/Alamofire 迁到 KMP 的复盘"
description: "iOS 宿主网络从 Moya/Alamofire 迁到 KMP 用了两周：慢在请求合同、跨语言交付、文件下载合同与工具链。合入后还追了一次 fixture 误路由和一处日报原因丢失。"
date: 2026-12-18T10:44:23+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["iOS", "Swift", "KotlinMultiplatform", "迁移", "踩坑", "构建", "CI/CD", "原创"]
---

迁移从 KMP 网络试点起步，到移除宿主 Moya/Alamofire 的变更合入，再到合入后修正启动基线，前后两周。中间没有一次性的整体替换，只有一批批请求族、一次次 Shared 版本对齐和一层层验证。表面目标是删掉两个 Pod，真正难的是证明业务请求换了传输之后，合同一点没变。

> **结论**：迁移慢，不是因为请求数量多。每个请求族都带着自己的合同——参数放 query 还是 body、空值怎么序列化、取消怎么传到传输层、401 怎么刷新；跨语言交付还多一层 Result 装箱和超时语义的翻译；再加上 Shared 的二进制与源码两条消费路径、被抓起来反复重做的全量盘点，以及本地、CI、真机三层证据互不替代，两周里写代码的时间远少于对齐和取证的时间。

## 一、起点：原生只有一条 transport，KMP 那条在别处

`UGHttpService` 一直是原生业务的唯一入口。迁移之前，它后面只有一条路：Moya target 交给 Alamofire session，下载、签名上传等文件专用入口直接调 `URLSession`。

但 KMP 网络层并不是没人用。RN 的通用请求走 `NetworkRNBridge`，由原生网关转给 KMP 的 `NetworkClient`——这条线早于本次迁移，迁移期间也没有改动。所以 iOS 侧缺的不是网络能力，而是给原生宿主用的那层 Swift 入口：`startIosRaw*` 系列是迁移期间才补的，宿主的第一个适配层 `UGSharedJSONTransport` 还比它再晚一步。

迁移前，原生和 RN 各走各的：

```mermaid
flowchart LR
    App[原生业务调用方] --> Facade[UGHttpService 门面]
    Facade --> Moya[Moya target / provider]
    Moya --> AF[Alamofire session]
    Direct[部分文件专用入口] --> URLSession[URLSession]
    RN[RN 业务请求] --> Bridge[NetworkRNBridge 原生网关]
    Bridge --> KMP[Shared / KMP NetworkClient]
    AF --> Server[HTTP 服务]
    URLSession --> Server
    KMP --> Server
```

迁移期间，门面后面才多出第三条可切换的路，旧路径留着当回退：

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

所以「两套 transport」不是继承来的，是这次迁移自己造出来的：先给 Shared 补 iOS 入口，再在门面后面加一条可切换的新路，然后把请求族一族一族搬过去，每切完一批旧路径都还能回退，直到所有请求族都搬完才删掉旧依赖。

两张图都省略了一条与 HTTP 无关的线：Alamofire 还兼着 reachability——`UGNetworkMonitor` 和 `UGWebSocket.swift` 都在用它判断网络回来了没有。WebSocket 的数据传输本身走 `URLSessionWebSocketTask`，只有「断线后等网络恢复再重连」这一步依赖 Alamofire。

删掉 Pod 声明是一行的事，但要回答三个问题才有资格删：

- 所有生产调用点是否都已迁移？
- 迁移后的行为是否与旧路径等价？
- 旧路径是否真的没有调用方了？

这三个问题要三种不同的证据，后面的节奏基本由它们决定。

## 二、慢在哪：四条战线

把两周拆开看，时间主要花在四个地方：请求构造、跨语言交付、文件下载，以及不在请求路径上却同样卡人的观测与工具链。下面每一条都是实际撞出来的差异，不是推测。

### 1. 请求构造：编码规则不在 HTTP 方法里

**POST 不等于 JSON body。** 一个算法清单接口声明的是 POST 加 `URLEncoding.queryString`，适配器只看方法就调用 `JSONSerialization`，型号参数从 URL 里消失了。原因是 target 的 `.requestParameters(parameters:encoding:)` 同时带着参数值和编码规则，旧适配器只读了值，把此前已迁移接口的 JSON 规则推广到了所有 POST。修法是先写入 target 的 URL、方法和请求头，再把参数交给它自带的 encoder；鉴权重试时重建请求，也要沿用同一个编码器。

```swift
var request = URLRequest(url: endpointURL)
request.httpMethod = target.method.rawValue
request.allHTTPHeaderFields = target.headers

if case let .requestParameters(parameters, encoding) = target.task {
    request = try encoding.encode(request, with: parameters)
}
```

对照用例用带空格、加号、与号、斜杠和中文的型号，一次就能同时检出参数位置和转义差异；修复后传输回归 92 项通过。这类差异只在切换前用旧构造器对照才看得见，等业务报错再回头查，成本高得多。

**空字典不等于没有参数。** 新编码器在判断编码类型之前，统一做了「参数为空就返回原请求」的短路，于是两条既有空参数请求丢了 `{}`，默认请求头也从 `application/json; charset=utf-8` 退成 `application/json`。麻烦在于三种编码规则对空值的处理本来就不一样：

| 参数状态 | URL 编码（default / queryString） | JSON 编码 |
|---|---|---|
| `nil` | 保持原请求 | 保持原请求 |
| 空字典 | 保持原请求，不追加 query、不生成表单正文 | 序列化出 `{}`，并补默认请求头 |
| 非空字典 | 追加 query | 序列化正文 |

所以短路只能放在 `nil` 这一个分支上，之后按编码类型分派；调用方显式给了 `Content-Type` 就保留原值，`.requestPlain` 也不该凭空生成 `{}`。

固定留一个空 JSON 用例，比只用带字段的 fixture 可靠——正是它让 150 项定向 XCTest 里两条老用例把差异暴露了出来。

**JSON 的等价关系不是字节相等。** 一条 PUT 用例断言两份请求体 `Data` 相等：都是 38 字节，`XCTAssertEqual` 却失败，解析后是同一个对象——差异只来自字段顺序和空白。断言要跟着合同走：JSON 对象比较解析后的语义，原始响应、签名覆盖的正文才逐字节比；解析失败要让测试失败，不能静默跳过比较。两类断言混在一起，序列化器的表示差异会被报成接口行为失败，反过来也可能掩盖真正的字节损坏。

### 2. 跨语言交付：Result 装箱、超时语义与取消

**编译通过，不代表 Swift 解得开返回值。** 回环服务器返回了 200，Swift 侧仍然拿不到响应：两个被测静态 XCFramework 把挂起函数的 Kotlin `Result<T>` 导出成了 Objective-C 通用对象，成功和失败在运行时是同一个类型，两条路径的 `NSError` 都为空。诊断文本能显示 Success 还是 Failure，但它不承诺字段和格式。

修法是在 iOS 入口导出一个结果对象，由私有构造保证 `response` 和 `error` 恰有一个带值：完整的 HTTP 响应（包括空正文的 401）带状态码和正文，传输失败保留 Darwin 原始 `NSError`，引擎把 Foundation 超时转成 Ktor 异常时，再把错误码恢复成 `NSURLErrorDomain`。

取证靠的是固定制品加回环服务：向原传输和候选传输各喂正常 JSON、直接断连、响应空闲和分块传输四类输入，逐项记录 Swift 类型转换结果、回调错误与耗时。在 iOS 26 模拟器上，两份旧制品对正常响应的类型转换都失败；新入口拿到完整的 200 正文和空正文的 401，直接断连得到 `-1005`，响应头之后停止发送约 21 秒得到 `-1001`。

**30 秒总超时和 20 秒空闲超时不是一回事。** 老实现装的是 30 秒总请求时限，对照组 URLSession 设的是 20 秒等待新数据。响应空闲时，前者约 30 秒才放弃、后者约 21 秒；改成一个每 5 秒发一段、持续 35 秒的响应，URLSession 完整成功，共享客户端仍在 30 秒被中止。

Ktor 3.5.1 的 Darwin 引擎把 `socketTimeoutMillis` 折算成 `timeoutInterval`，只设它仍会继承客户端的总时限；需要空闲超时的请求要同时设置 `socketTimeoutMillis = 20_000` 和 `requestTimeoutMillis = INFINITE_TIMEOUT_MS`，缺一个，长响应就会中途断掉。

**`Task.cancel()` 不会自己走到传输句柄。** Swift Task 和 callback transport 分属两层，页面退出时取消 Task，底层请求照跑。做法是给「页面拥有生命周期」的请求单独开一个入口，用 `withTaskCancellationHandler` 把取消交给当前句柄；桥接状态按 attempt 记录唯一标识，取消先标记完成、摘除句柄，再取消传输并恢复 continuation，迟到或重复的回调不会再恢复一次。

这里还叠着两个所有权边界。401 刷新由 token manager 持有，多个请求可能等同一个刷新结果，页面取消只结束自己那次等待，刷新完成后 operation 仍有效才重试。登出更麻烦：早期实现先交付 `tokenExpired` 再清空取消闭包，此时底层请求还在跑，之后谁也取消不到它——测试里期望取消一次，实际记录零次。登出必须走会取消当前传输的收尾路径，并在同一同步边界里先标记结束。同步完成还藏着一个坑：不按 attempt 记录取消对象时，旧请求晚返回的句柄会把刚启动的重试一起取消，回归里看到的取消顺序是 `[1, 0]`，预期只有 `[1]`。

这些边界能用一组小而刁的用例钉住：进入前取消、传输中取消、句柄晚附加、401 刷新等待、重试取消、同步完成、重复回调，共 11 个；取消与完成的竞争再重复跑 80 轮。本批完整传输回归 111 项通过，宿主全量模拟器测试 1,760 项通过、12 项跳过。

**失败分支漏了 completion。** multipart 上传的 URL 解析失败分支只有日志和 `return`，调用方会一直 pending。另外旧上传没有指定回调队列，Moya provider 默认 `callbackQueue` 为 `nil`，实际跑在主队列，而 UHNetwork 的 `sendMultipart` 不提供队列参数——适配层要在交付结果前显式切回主队列，才算保住门面合同。测试侧对应地要用带超时的 expectation 并断言只完成一次，否则「漏回调」会变成测试自己挂住。

### 3. 文件下载：合同写在导出头里，不在方法名里

方法名带 download，不代表语义齐全。宿主锁定的 Shared `ios/1.12.0.rc32` 导出头写明：不跟随重定向；响应正文超过 `maximumBytes` 就停止写入；取消或传输失败会关闭并删除部分文件；完整响应留下文件，由调用方继续校验或移动。

它只暴露 idle timeout，没有资源总时限，所以旧请求的 30 秒总超时仍要由宿主适配器自己维护；非 2xx 和长度不一致这类业务校验失败，也由宿主删除已完成响应留下的临时文件。到了 rc34 才多出显式的 `startIosRawFileDownloadFollowingRedirects`，跨 origin 时会移除调用方提供的 header——重定向是显式选择，升级版本号不等于所有下载都开始跟随跳转。这里还有个容易写错的实现细节：克隆 `NSMutableURLRequest` 后重新给 `allHTTPHeaderFields` 赋一个过滤后的字典，并不会删掉 clone 里已有的头，必须逐个 `setValue(nil, forHTTPHeaderField:)` 才能真的把 `Authorization` 摘掉。

验证跳转策略时，别用 POST 当探针。被测 Ktor 配置下，默认策略同样会保留 POST 的 302，于是「接到了默认入口」的实现也能通过断言。改用同一客户端的两个 GET 分别指向独立目标：禁止跟随的入口必须返回原始 302、`Location` 和原始正文，默认入口必须返回目标页的 200 和目标正文，服务端再按路径和次数比对访问记录。故意换错入口时，服务端会因多收到一次目标请求而让测试失败，这才算真的验到了路线。

测试替身有两处容易误判。`NSURLProtocol` 分两段发送正文时，`NSURLSession` 可能合并成一次进度回调，所以只能断言已报告字节数单调递增、终值等于总字节数，再单独校验落盘内容，不能把 fixture 的块数写成回调次数断言。要验证重定向委托，fixture 必须走 `URLProtocol(_:wasRedirectedTo:redirectResponse:)`，只回一个 302 证明的是「把原始重定向交给调用方」，不是「跟着跳了」。

还有一个真机才会遇到的窗口：下载文件已交给图片处理队列，解码却还没读它，此时文件不可读。用 `try?` 直接结束会跳过订阅者 completion，inflight 项也留在原处，后续同一资源只会继续合并到旧项。读取失败要转成脱敏的处理错误、走统一 completion 清理，并在 `defer` 里归还订阅。

### 4. 观测与工具链：不在请求路径上，但一样会卡住

**脱敏要放在检查器的统一入口。** 请求从 KMP 发出时不经过宿主注册的 `URLProtocol`，调用方另行把请求和响应塞进调试检查器；只在 URLProtocol 或传输 adapter 外层过滤，就漏掉了这条路径。凭据可能出现在查询参数、认证头和正文里，所以要在检查器保存记录之前统一处理：遮盖 URL 里的用户信息和敏感参数、按字段名过滤认证类 header、对 JSON 正文递归处理敏感键、对非结构化文本处理 Bearer/JWT 值。顺带确认一条 raw 请求只落一条记录——宿主拦截层和传输 adapter 各记一次，既误导排障，也把同一份敏感内容暴露两遍。

**worktree 里先确认 JDK 和 Gradle 项目名。** 独立 checkout 看不到宿主的 `.toolchains`，`java` 直接报找不到 Runtime；补上 JDK 后，把磁盘目录 `core/core-net` 拼成 `:core:core-net` 又会被拒绝，因为根项目里 `core` 这个名字有歧义，实际注册名是 `:core-net`。做法是从宿主根解析受管 JDK 作为单次命令的 `JAVA_HOME`，项目路径从该 checkout 的 `settings.gradle.kts` 读：

```bash
JAVA_HOME="<宿主仓库>/.toolchains/jdk/<managed-jdk>/Contents/Home" \
  ./gradlew :core-net:iosSimulatorArm64Test \
  -Pugreen.enableIos=true --no-daemon --console=plain --rerun-tasks
```

`./gradlew --version` 里 Launcher 和 Daemon 可以是两个不同 JDK，`--rerun-tasks` 则保证这次真的重编重跑，而不是读上一次 up-to-date。最后必须看 `build/test-results/` 下 XML 的测试、失败、错误与跳过计数，退出码 0 证明不了目标测试跑过——命令在测试任务启动前退出，也是 0。

**Ruby 会串味。** `make pods` 偶发失败，日志里 `pod` 指向 RVM 的 binstub，shebang 是 `#!/usr/bin/env ruby`，在 Xcode script phase 的干净 PATH 下落回系统 Ruby 2.6，gem 里当然没有 cocoapods。

三个条件同时具备才会炸：`local.properties` 里钉了 RVM 的 pod 绝对路径（plugin 自己的报错提示就是让人 `which pod` 写进去）、外部一旦给了值就绕过 wrapper、script phase 的 PATH 里没有 RVM。修法是不动 plugin 的显式配置语义，在 wrapper 里 source 宿主锁定的 Ruby 环境再 `exec gradlew`：

```sh
RUBY_ENV="$REPO_ROOT/../../iot/fastlane/ruby_env.sh"
if [ -f "$RUBY_ENV" ]; then
  export UG_REQUIRE_PINNED_RUBY=true
  . "$RUBY_ENV"
fi
exec "$GRADLEW" "$@"
```

wrapper 的 shebang 必须是 bash，因为 RVM 脚本在 `/bin/sh` 下 source 不进函数；`ruby_env.sh` 也要从 bash 加载，它靠 `BASH_SOURCE` 定位宿主的 `.ruby-version`。`[ -f ]` 守卫则让没有宿主目录的 standalone checkout 自动跳过，交给 `bundled-pod.sh` 兜底。换成 Homebrew 那份 pod 也能不报错，但那不是项目锁定的版本，可能和锁文件不一致。

**缓冲上传的调试日志会漏签名信息。** 业务拦截器的 bypass 标记只作用于自定义拦截器链，启用 Ktor 内置 `Logging` 之后，预签名 PUT 路径照样把签名 URL、签名头和二进制正文打到标准输出。既有流式上传靠文件传输属性过滤日志，把同一属性加到缓冲二进制路径上才盖住；传输失败的诊断则只记错误域和错误码。验证要往正文里塞独立标记，同时查标准输出和错误输出，去掉过滤属性做反向验证时必须能看到泄漏断言失败。

**发布成功不等于 API 已发布。** 发布流水线绿了，最新合并的改动不一定在被消费的 tag 里。这次就是宿主 pin 的 API 已经包含文件 PUT 能力，源码模式的 gitlink 却还指向缺少该 API 的提交，把 gitlink 对齐到实际发布 tag 之后两条路径才一致。合并提交、tag 指向、制品内容、宿主锁定版本，四样对上才算数。

## 三、怎么收敛：分批迁移，每批可回退

策略是按请求形态逐批切换，每批都留回退点：先固定 Foundation 请求的编码并与旧行为对照，再依次迁普通 endpoint JSON、原始响应、multipart、预签名文件 PUT 与分片、下载资源，然后替换 Alamofire 的 reachability，最后清理 provider、适配器、fixture fallback、死代码和 Pods。`UGHttpService` 继续做业务门面，RN 通用请求不重做，Android 不进范围。

每批的动作固定成两步：

- 先从生产调用点找入口，再写合同测试；
- 测试比较新旧传输收到的 URL、headers、body、status、response headers、错误和取消次数。

没有生产调用证据的 API 标为待确认；Shared 已有能力直接复用，不把新增的进度或取消接口包装成「兼容性修复」。

前面那些差异最后收敛成一份清单。它按「调用方实际能感知到的东西」分组，而不是按 GET/POST，因为同一族请求里，参数位置、头的默认值和取消语义都可能各自不同：

| 检查项 | 切换前要对齐的边界 | 取证方式 |
|---|---|---|
| 参数位置 | 由 target 的编码规则决定，POST 不默认 JSON body | 旧 target 走 `defaultEndpointMapping(...).urlRequest()` 对照 |
| 空值 | `nil`、空字典、非空字典分别对照；JSON 空字典要发 `{}` | 固定一条空 JSON 用例 |
| 默认请求头 | `Content-Type` 是否带 charset；调用方显式头是否保留 | 断言的完整头字符串 |
| 序列化细节 | 布尔、数组、大整数、中文的文本形式 | 带特殊字符的参数，比对语义与字节 |
| 状态码与响应头 | 非 2xx、空正文 401、3xx 是否交给调用方 | 回环服务造出每种响应 |
| 取消 | Task 取消是否传到当前 attempt；句柄晚附加、同步完成 | 进入前取消、传输中取消、重复回调用例 |
| 刷新与重试 | 401 刷新的所有权；重试是否沿用同一编码器与头 | 一次刷新后重试的断言 |
| 回调队列 | 每个门面原有的队列合同（主队列或直接回调） | XCTest 断言 completion 的线程 |
| 上传 | 二进制正文、签名头、自定义 `Content-Type`、进度 | 先查导出头的签名，再跑字节级回环 |
| 下载 | 跳转策略、字节上限、总时限、临时文件清理 | 分别为「拒绝跳转」和「跟随跳转」建用例 |
| 观测 | 脱敏入口在哪；一条请求只落一条记录 | 注入合成凭据，断言原文不进存储 |
| 资源 | 大文件内存、后台生命周期、迟到回调 | 真机与长响应，模拟器只能覆盖状态机 |

表里每一行都可能对应一次返工，但它们是可枚举的；这比「把所有请求换一个 client」这句计划更接近实际工作量。

范围本身也要钉住，否则盘点会反复重做。UHNetwork 里已经有 multipart，就不该再实现一套；部分 `URLSession` 下载是独立的文件生命周期，不等同于普通 HTTP；有些旧 target 没有生产构造点，迁它并不增加线上覆盖。早期每变一次范围就重跑一次全量搜索，方向没错，但反复吃掉实现时间。后来的做法是把路线图当成唯一状态源，每个 MR 只更新受影响的行，只有碰到依赖边界变化（删 Pod、改 Shared pin）时才重跑对应的全量搜索。

范围里最后划掉的一项，是 WebSocket。

它原本和 reachability 一起被排进「删 Alamofire 之前要先处理的依赖」。换 reachability 的那一刻确实动到了它：`UGWebSocket.swift` 里那句 `NetworkReachabilityManager(host: "www.baidu.com")` 被换成了 `NWPathMonitor`。换完顺手查调用链，才发现这个类型根本没有调用方——`LXWebSocket` 和 `LXWebSocketProtocol` 在全仓零引用，唯一还提到 WebSocket 的地方是 `UGAppConfigManager` 里一个直接返回 `nil`、也没有调用者的 `currentWebSocketURL()`。

它不属于「要迁移的能力」，而是死代码：445 行的类型文件在合入后的收尾清理里整份删掉，也没有为「三端统一」在 KMP 里预先造 Socket API。Shared 的 Kotlin 源码和 RN 侧同样搜不到 Socket 客户端——所谓「三端统一」，当时没有一端的生产代码在用。

reachability 那条相反：有真实消费者，换成 `NWPathMonitor` 留下来。两件事在计划里都写成「Alamofire 依赖」，实际一个是换实现、一个是整份删除，判断依据是调用链，不是计划里的措辞。

Shared 侧走独立项目流程：合并、发布不可变 RC、宿主更新锁定版本。宿主验证同时覆盖已发布的二进制和实际需要的源码模式。清理旧依赖之前，再搜一遍生产 import、fallback、provider、插件、Pod lock 和链接产物。

```mermaid
flowchart LR
    A[起点<br/>试点、行为基线与 iOS 入口] --> B[第一批<br/>JSON、原始响应、multipart]
    B --> C[第二批<br/>上传下载、分片、观测与 reachability]
    C --> D[代码单轨<br/>删除 Moya/Alamofire]
    D --> E[合入后<br/>修正 fixture 平台 · 启动基线 3/3 通过]
    E --> F[设备验收<br/>网络切换 · 真实 OSS · 大文件 RSS]
```

时间线把代码迁移、合入后的基线修复和设备验收分开画。每个节点都是若干批可单独回退的改动；设备验收从基线修复之后单独起一条，并没有因为基线通过就算完成。

按提交量看，重心很清楚：网络层的三个源文件前后被改了 60 次，而删掉 Moya/Alamofire 是压轴的那一个提交——31 个文件、净删一千多行。真正的工时不在最后那一下。

### 迁移之后是什么样

合入的依赖清理保留了宿主门面和业务解码边界，由门面把支持的 HTTP 形态统一交给 Shared/UHNetwork。业务层还是调用熟悉的入口，不直接依赖 KMP 类型；reachability 使用 `NWPathMonitor`；WebSocket 不在图里，因为它已经不在了。

```mermaid
flowchart LR
    App[原生业务调用方] --> Facade[UGHttpService 业务门面]
    Facade --> Contract[宿主请求合同与业务解码]
    Contract --> KMP[UgreenHomeShared / UHNetwork]
    KMP --> HTTP[HTTP 服务]
    RN[RN 通用请求] --> KMP
    Monitor[NWPathMonitor] -. 网络状态 .-> App
```

图里的「单轨」专指本次范围内的业务 HTTP transport。

## 四、合入之后：失败报告先指向了错误的层

依赖清理合入之后，启动基线 job 失败，报告写的是状态审计不完整。顺着这个名字查，很容易得出「审计契约没跟上 KMP 新生命周期」的结论——KMP 侧 IoT session 已改成按需初始化，启动时只注册惰性 provider，配置要到首次业务请求才取，旧审计等的那个事件自然不再出现。

但「没观察到旧事件」既不能证明启动没向 KMP 要过配置，也不能证明审计模型过期。继续核对请求计数和 fixture，真因在测试数据：样本里的墨水屏型号 `0C0001` 缺少 `productPlatform` 字段，Shared 对这类存量型号按设计回退到 UGIOT。mapper 的行为是对的，是 fixture 没有描述清楚它要模拟的 RTCX 设备，「模拟 RTCX」于是变成了「访问 IoT 配置」。

修复从两头下手：fixture 补上明确的 `productPlatform: "rtcx"`；审计边界改成精确统计 Shared 的 `platform=iot` 配置请求，启动期间必须为零，同时继续要求 RTCX 注册和私有服务访问为零。合入后模拟器的 build、baseline、functional 三项检查全部通过，基线 3/3 样本有效，每个样本的 `kmp_iot_configuration_request`、`rtcx_register`、`rtcx_private_service` 都是 0。这不是把失败改名，是真的没有再发那条请求。

另一个问题独立存在：失败码其实已经写在每个样本的 `manifest.json` 里，但没有汇总到 daily reader 读的 `run.json.failure`，上层只看到通用的 `execution_failed`。随后的报表修复把首个受控失败码汇总到顶层，同时保留样本 manifest 和 JUnit 明细；它只改善诊断，不决定基线通过。合入后的 pipeline 成功，`unit_tests` 报告 2,086 项通过、0 项失败。

这两件事都不在 HTTP 传输里，却都发生在「代码已经合入」之后。一次误判加一处诊断盲区，正好说明下一节那张表为什么要按层列：报告说「审计失败」，实际是测试数据错；报告说 `execution_failed`，实际是明细没有上浮。

## 五、当前证据与未关闭项

前面每一层的结论，只能由对应的那一层来回答：

| 证据层 | 能回答什么 | 替代不了什么 |
|---|---|---|
| 定向 XCTest | 门面与调用语义的合同是否等价 | 真实网络、真机资源占用 |
| Release build 与链接产物 | 该配置确实编译，且没有链进旧模块 | 运行时行为、依赖安装 |
| CI 流水线 | Runner 上的依赖安装、测试与策略检查 | 本地环境差异、真机业务 |
| 真机业务请求 | 真实网络、服务端、证书挑战、大文件内存与后台生命周期 | 边界条件的快速回归 |

这次有三个反例。前两个是「没跑到检查却记成通过」：源码 Pod 验证卡在受管 JDK 下载返回空内容，SwiftLint job 遇到 Runner 拉源码时连接重置，两个作业都没执行到代码检查。第三个是「报告指错了层」，也就是上一节的 fixture 误路由——它既不是 Shared mapper 的错，也不是传输的错。

截至本文写作时，已经拿到的证据：

- Podfile 与 lockfile 中已无 Moya、Alamofire，生产适配层已删除；
- 候选分支四个定向 XCTest 类共 160 项通过；
- iPhone Air arm64 Release build、`make pods`、`make verify-lock`、静态扫描与 Release 链接产物依赖检查通过；
- 独立 Copilot Critical 审核与 GitLab AI Review 都是 Critical 0；
- 合入后的模拟器 UI job 与启动基线通过，三次样本的 KMP IoT 配置请求均为 0；
- 报表修复的原因回归与必需 CI 通过，`unit_tests` 2,086 项零失败。

还没关闭的只有设备侧：真机网络切换、真实对象存储上传下载和大文件 RSS 仍需设备与服务条件，模拟器替代不了。

### 范围之外：这次没有做的三件事

**UHNetwork 公共 API 的重设计。** 本次只保留 `UGHttpService` 门面和业务解码边界，复用现有 Shared HTTP API；没有重新设计整套 UHNetwork 接口，也没有把宿主解码和登录生命周期整体下沉。Shared 的 `feature-auth` 已承载可共享的认证会话与 token 策略，iOS coordinator 继续负责原生登录与系统集成。往下走是独立的架构议题，不是这次单轨的验收缺口。

**WebSocket 的三端统一。** 这一项是划掉，不是延后：iOS 的类与协议全仓零引用，Shared 的 Kotlin 和 RN 也没有 Socket 客户端，iOS 侧 445 行已整份删除。为「三端统一」预先造 API，等于给不存在的需求定合同；真出现调用时，再先定义连接、消息、鉴权、重连与生命周期。

**证书信任的跨端共享。** iOS 的 Shared trust policy 仍要 Darwin challenge 和 C interop，Android 用系统默认 TLS 信任，没有等价的自定义绕过逻辑可以搬。能共享的是策略数据与规则，判定仍由各平台分别执行、分别验证。

因此，原定的 iOS HTTP 单轨代码迁移和模拟器基线修复已经完成，真机网络与文件验收仍开放；WebSocket 不属于未完成项，UHNetwork 的进一步扩展是下一阶段的独立选择。

## 六、经验教训

**把「删除依赖」定义成可测量的出口条件。** 除了 Podfile 与 lockfile，还要查生产源码、测试 target、生成的 Pods 工程、Debug/Release/UI-test 三种构建、链接 map 和最终二进制。每一项都得有自己的结果。

**先定义请求合同，再分批迁移。** 合同清单要在写第一行代码之前就有（本文第三节的表），并且每一项都配一个取证方式；没有取证方式的行，到了验证阶段一定会变成争论。

**跨语言边界以导出头为准。** Result 怎么装箱、超时折算成什么、取消从哪个入口传下去、completion 跑在哪个队列，都要从实际消费的 XCFramework 导出声明和公开合同里读，不能按 Kotlin 声明推断，更不能靠「编译通过」下判断。

**路线图只记状态，不重新发现状态。** MR 合并后更新对应阶段和目标基线；没有代码或依赖变化就不重跑全仓盘点。把代码迁移、验证、等设备条件这三类批次分开标注，能少掉很多「怎么还在原地」的错觉。

**验证失败先分清是契约过时、测试数据错了，还是报告失真。** 审计锚点要跟着当前层的边界事件走；fixture 必须显式标出它模拟的平台，漏字段会让存量型号 fallback 到另一条路径，这时该改 fixture，而不是改正确的 mapper；日报要把样本失败码传到顶层，否则根因会被压成通用错误。

**工具链失败先证明命令真的跑到了目标。** JDK 是 Launcher 的还是 Daemon 的、Gradle 项目名是不是磁盘目录、Ruby 从哪来、测试报告里有没有预期计数——这几件事对上了，才谈得上「构建通过」或「测试通过」。

**评审要拿到真实 diff，问题要能复现。** 独立审查前先确认审查工具看到的是目标分支与候选分支之间的实际 diff。模型报的编译问题，先用编译器和最小复现核验；既不能照模型结论直接改，也不能因为本地测试过了就跳过 CI。

**给设备验收留明确尾项。** 模拟器能验路由、错误和生命周期，但替代不了真实 OSS、网络切换和大文件 RSS。没有生产调用的能力不该留成设备验收项——WebSocket 这次是换 reachability 时顺手查调用链、发现零引用后整份删掉；代码单轨和运行环境验收要分别记状态。

## 小结

这两周不是 API 替换，是围绕请求语义、跨语言交付边界、共享库发布、源码与二进制双消费和多层验证，把双轨一点点消掉。合入之后还有一次 fixture 误路由和一处日报盲区，提醒「删掉依赖」只是代码层的终点。真正省时间的是三件事：把真实调用点和可复核的合同写进每批的出口条件；把路线图当唯一状态源，少做重复盘点；在计划里就把「代码完成」「CI 通过」「真机验收」拆成三件事写。
