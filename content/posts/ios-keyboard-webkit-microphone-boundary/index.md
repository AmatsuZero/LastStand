---
title: "iOS 语音输入法为什么要在键盘里放一个 WKWebView？"
date: 2026-12-07T10:08:36+08:00
lastmod: 2026-12-07T17:40:00+08:00
draft: false
aliases: ["/posts/ugreen-notes/ios-keyboard-webkit-microphone-boundary/"]
categories: ["iOS开发"]
tags: ["iOS", "Keyboard Extension", "WKWebView", "WebKit", "隐私", "RTC"]
summary: "从 Raycast 少掉的一次 App 切换说起：为什么第三方键盘很容易把字写进去，却很难拿到第一段声音？"
---

<link rel="stylesheet" href="./footnotes.css">
<script defer src="./footnotes.js"></script>

在备忘录里写到一半，点一下键盘上的麦克风，说完，文字落在刚才的光标处。用惯了系统听写，很容易忽略第三方输入法过去要多做的一步：打开自己的 App 开始录音，再让用户切回备忘录。2026 年 11 月 19 日，Raycast 在 iOS 1.5.5 的更新说明里宣布，这次往返可以省掉了。[^ray-release]

省掉它的办法，是在键盘扩展里塞一个 [WKWebView](https://developer.apple.com/documentation/webkit/wkwebview)。这个选择初看很怪，细想却顺：**键盘本来就能把字写进输入框，缺的从来不是输入能力，而是用户按下按钮时的那段声音。** Apple 不允许键盘扩展直接使用麦克风[^keyboard-archive]，而 WebKit 早已为网页提供了经用户授权的媒体采集。

后面几节依次回答：声音从哪来、怎么变回光标处的一行字、这样做算不算绕过权限。文中的实测结论只有一个来源——2026-12-07 在 iPhone 16 Pro Max / iOS 27.2.1 上写的一个最小键盘扩展。Raycast 自己的实现，仍只能依据公开资料推断。

## 一个字写得进去，一段声音进不来

以备忘录为例，三个角色各管一段：

- **宿主 App（host app）**：备忘录本身，拥有文档、输入框和光标。
- **键盘扩展（Keyboard Extension）**：iOS 在独立进程里运行它，把键盘界面画在输入框下方。它通过 [UIInputViewController.textDocumentProxy](https://developer.apple.com/documentation/uikit/uiinputviewcontroller/textdocumentproxy) 拿到文本代理，用户每点一个字，扩展调用 [insertText(_:)](https://developer.apple.com/documentation/uikit/uikeyinput/inserttext%28_:%29)，字就落在当前插入点。
- **主 App（containing app）**：随键盘一起安装的 Raycast。用户用键盘打字时，主 App 可以根本没有运行。[^extension]

写字这条路是现成的：有正式接口，跨进程，光标由系统代管。缺口只在麦克风。

而这个缺口补不上。Apple 在 iOS 8 时代的自定义键盘指南里就写明键盘无法访问设备麦克风，今天的 UIKit 仍把麦克风列在键盘沙盒的限制里。用户开启「允许完全访问」后，键盘可以联网、向已配置的 App Group 共享容器写入数据，默认配置对该容器只读。[^open-access] [`hasFullAccess`](https://developer.apple.com/documentation/uikit/uiinputviewcontroller/hasfullaccess) 只回答键盘有没有拿到这组能力，就算返回真，麦克风仍有自己的一道授权。[^mic-privacy]

这道限制对输入法尤其要紧：键盘上一秒在写工作邮件，下一秒可能进入私人对话，麦克风还会收进旁边人的声音。系统听写由 iOS 管理，用户可以在设置里单独启用。[^dictate] UIKit 允许第三方键盘用 [`hasDictationKey`](https://developer.apple.com/documentation/uikit/uiinputviewcontroller/hasdictationkey) 告诉系统「我已经有听写键了」，免得显示两个按钮——它只管按钮显示，不管麦克风授权。[^keyboard-ui] 安全文本框和部分电话键盘由系统接管，宿主也可以直接禁用第三方键盘。[^keyboard-archive]

## 旧办法：借主 App 的录音会话

主 App 才有一条常规的原生录音路径。用户同意后，主 App 用 [AVAudioSession](https://developer.apple.com/documentation/avfaudio/avaudiosession) 管理音频会话和路由，从 [AVAudioEngine.inputNode](https://developer.apple.com/documentation/avfaudio/avaudioengine/inputnode) 取声音，交给 ASR，再把会话标识和识别文本放进 App Group[^app-ext]，等键盘取回并写入输入框。[^shared-data] 注意共享的只是数据——共享容器不会替一个已经挂起的主 App 继续录音。

```mermaid
sequenceDiagram
    actor U as 用户
    participant K as 当前键盘
    participant A as 主 App
    participant OS as iOS 音频与隐私服务
    participant G as 共享容器
    U->>A: 打开主 App 并开始听写
    A->>OS: 请求录音并激活会话
    opt 尚未作出授权选择
        OS->>U: 显示麦克风授权
        U-->>OS: 允许或拒绝
    end
    alt 允许且收到音频
        OS-->>A: 音频输入
        A->>G: 识别完成，保存本次会话与文本
        U->>K: 返回原输入框
        K->>G: 读取结果并核对会话
        K-->>U: 在当前光标处插入或请用户确认
    else 拒绝或会话中断
        A-->>U: 提示本次听写未完成
    end
```

对着光标正要说话，人却要先切界面；回来时焦点可能已经落到另一个输入框。一种折中是让主 App 的真实录音会话多活一会儿：会话还有效时，它就继续在后台工作。Raycast 的回退模式默认保留五分钟，期间再次听写能少一次切换。[^ray-manual] 用户能提前结束会话，来电等事件也会打断录音。[^audio-session] 会话留得越久，就越值得追问麦克风实际占用多久、什么时候释放。

换句话说，回退路径并没有消除切换，只是把切换摊薄到了五分钟里。

## 新办法：把采集请求交给 WebKit

WKWebView 平时用来显示网页，网页里也能开视频会议。会议页面调用 `getUserMedia()` 请求设备输入，许可通过后拿到带音频轨道的 `MediaStream`。[^w3c] WebKit 在介绍 iOS 14.3 beta 时就解释过普通 WKWebView 的这个能力，并把它与嵌入 App 的原生采集、用户提示放在一起讲；那份公告没有给第三方键盘列出支持版本。[^wk-history]

语音输入法要借的就是这条现成的采集路径。原生方案必须先找到一个能持有录音会话的主 App；Web 路径把请求交给 WebKit，由它协调网页许可和媒体输入。KeyboardKit 的维护者在 2026-11-20 把这个思路归于 Raycast 开发者 Johan Thorell[^kk-observation]，次日说明自己的 11.3 实验引擎用 Web View 录音、沿用原有识别器。[^kk-release] **换了取得声音的方式，听写就少一次 App 切换，连识别器都可以不动。**

不过这条路径也不是无条件可用。Raycast 的手册写明了两种例外：首次授权可能打开主 App；键盘内录音不可用时，仍会回退到主 App 的会话。[^ray-manual] 也就是说，WKWebView 是主路径，主 App 是兜底。

那这段录音在键盘里到底由谁执行？持有 WKWebView 的扩展充当 WebKit 的 **UI Process**；**WebContent Process** 执行页面脚本和 DOM；**Network Process** 处理联网与缓存[^wk-intro]；**GPU Process** 可承担图形和部分媒体工作，系统媒体服务则管着受保护设备。

```mermaid
flowchart TD
    H["宿主 App／文本框"] <-->|UIKit 输入界面| U["键盘扩展／WebKit UI Process"]
    U <-->|WebKit IPC：页面、策略、事件| W["WebContent Process／DOM 与 JavaScript"]
    W <-->|资源请求| N["Network Process／网络与存储"]
    U -.-> G["GPU Process／图形及部分媒体工作"]
    W -.-> G
    G -.-> S["系统媒体服务／设备与会话"]
    S --- M["麦克风"]
```

WebKit 的历史变更有过「从 UI 或 GPU 进程通知 Web 进程消费音频样本」的记录[^wk-samples]，说明采集和消费可以分在不同进程。但那只是能力上的可能性；落到某个具体 iOS build，还得看真机。

### 实测：这条路在这个 build 上走得通

2026-12-07，在 iPhone 16 Pro Max / iOS 27.2.1（24B156）上写了一个最小键盘扩展：内嵌 WKWebView，调用 `getUserMedia({audio:true})`。结果是能取得音频轨道，能把声音变成文字，文字落在光标处。工程见 [AmatsuZero/ios-keyboard-mic-probe](https://github.com/AmatsuZero/ios-keyboard-mic-probe)。

结论的适用范围要和结论一起看：

- **版本**：只在 iOS 27.2.1 上确认。普通 WKWebView 从 14.3 beta 起就支持媒体采集[^wk-history]，但那不能当作键盘环境的起点，最早可用版本仍需逐版记录。
- **路径**：证明的是「自建扩展里这条路走得通」，不是 Raycast 的做法。Raycast 正式版此刻是直接听写、回退主 App，还是复用后台会话，这轮没有区分。
- **进程**：扩展持有 WKWebView 时，WebKit 同时跑着 WebProcess、NetworkProcess 与 GPUProcess；同一时刻 `audiomxd` 里有 `corespeechd` 的 `PlayAndRecord` / `SpeechRecognition` 会话，路由为 `MicrophoneBuiltIn`。这印证了采集和消费可以分进程，但进程名不是样本来源的证明。
- **授权**：首次提示、设置项、控制中心显示与撤销行为，这轮没有逐项对齐。

### 日志里留下的检查

跨进程检查并非无从取证，sysdiagnose 里留着可核对的痕迹：

- 17:10:44.968，TCC 收到一次 `kTCCServiceMicrophone` 的 preflight 查询；
- 同一秒，扩展进程为 WebKit 子进程十几次成功创建 sandbox extension，其中一次针对 `.appex` 自身路径的 `sandbox_extension_issue_file` 被拒（`Operation not permitted`）；
- 紧接着 `WebPageProxy::setMediaCapability` 为两个 WebContent 进程建立媒体能力，环境标识写成 `2226-1-com.amatsuzero.KeyboardMicProbe.Keyboard` 与 `2226-3-...`——这次媒体能力被绑到了键盘扩展的身份上；
- 同期内核还拒绝了 WebContent 读取 lockdown 状态与磁盘空间，以及扩展查询对方代码签名。

这些是有边界的观察：能看到检查发生、身份被带上、部分路径被拒，看不到内部策略如何逐条裁定，也不能据此推断撤销授权后的行为。要坐实具体规则，仍需匹配发行 build 的源码或 Apple 说明。截至核实日，也没有专门针对键盘采集的公开支持声明——官方口径仍停在键盘完全访问与一般媒体许可，明确的支持矩阵或安全公告[^apple-security]仍待发布。

实验过程还踩到一个与本节主题无关的坑，顺手记一笔：第三方键盘必须在 `NSExtensionAttributes` 里声明 `PrimaryLanguage`。放在 Info.plist 顶层时，宿主 App 会在切换键盘的瞬间崩溃，栈顶是 `TIGetDefaultDictationLanguagesForKeyboardLanguage` 拿 nil 当字典 key；移到正确层级后消失。切系统键盘和其他第三方键盘都不崩，只有这个扩展触发，可见崩溃来自语言声明，与 WKWebView、麦克风都无关。

## 从音频轨道到光标处的一行字

音频轨道给的是连续的声音。ASR 把它转成文字，润色才涉及补标点、去口头语、调措辞——这三步可以各自取舍。用 Apple Speech 的某些接口还涉及单独的语音识别许可[^speech]；选云端识别则要向用户交代音频发给了谁，Raycast 手册披露了 ElevenLabs 转录服务及其保留策略。[^ray-manual] KeyboardKit 对自己识别器的说明、Stephan Cilliers 的独立键盘示例[^community]，各自能说明一种实现，但都不能当成 Raycast 的源码。

网页和 Swift 之间靠 JavaScript Bridge 通信，Apple 为原生侧接收网页消息提供了 [WKScriptMessageHandler](https://developer.apple.com/documentation/webkit/wkscriptmessagehandler)。桥上传的是声音、音量还是最终文本，决定了哪一侧要维护音频缓冲。键盘上画出一道波形，只说明界面拿到了够画它的信息；公开资料没有披露 Raycast 的桥接载荷、编码格式或上传组件。用户确认后，键盘通过 [UITextDocumentProxy](https://developer.apple.com/documentation/uikit/uitextdocumentproxy) 把文字写到光标处——和用户手敲一串字符用的是同一个接口。[^ray-manual]

```mermaid
flowchart TD
    M["用户授权的麦克风输入"] --> T["Web 媒体音频轨道／MediaStream"]
    T -->|音频样本| S["ASR／所在进程待确认"]
    S --> F["识别文本／可选润色"]
    F --> I["键盘经 UITextDocumentProxy 插入文本"]
    T -.->|可能传递音量或采集状态| B["JavaScript Bridge／实际载荷待确认"]
    B -.->|状态反馈| K["键盘聆听界面"]
```

## 这算不算绕过麦克风权限

链路走到这里就清楚了，剩下的争议集中在一个问法上：这算不算绕过麦克风权限。要判断「绕过」了什么，先拆成两个问题：**键盘能不能通过系统组件，拿到本来不能直接采集的输入？用户按下拒绝后，这个组件还能不能录到声音？** 前一个问题，社区报告了成功；后一个问题，Raycast 记载了首次授权[^ray-manual]，KeyboardKit 也说明了需要用户许可[^kk-release]，这些资料都没有显示拒绝或撤销之后仍能取得有效音频。

真正要分开看的是四类边界：

| 边界 | 在这次听写里管什么 |
| --- | --- |
| App Sandbox / Entitlement | 每个进程有自己的资源策略和签名能力；键盘还受扩展点约束，主 App 的能力不会因为同属一个安装包就自动赋给扩展。[^sandbox][^app-ext] |
| TCC | 用户对麦克风的决定可在设置里查看和撤销；提示上显示谁、按谁的身份记账、哪个进程消费音频，需要分别取证。[^mic-privacy] |
| Web 媒体许可 | 还受安全上下文、页面来源和文档权限策略约束；以往的许可可能被复用，弹窗次数推不出检查次数。[^w3c] |
| 跨进程代理 | 要验证原始请求者、所请求的资源和数据接收方；XPC 能校验对端签名或 entitlement，但架构图上的箭头不指定实际传输机制。[^xpc] |

上游修订还能说明系统问了什么。在 WebKit 的 [a1549020][wk-delegate] 里，[WKUIDelegate](https://developer.apple.com/documentation/webkit/wkuidelegate) 收到的媒体许可请求带有来源、发起请求的 frame 和采集类型；[UserMediaPermissionRequestProxy][wk-request] 分别保存请求文档与顶层文档的来源。这些字段能回答「哪个页面发起请求」，但没有交代特定 iOS 发行版如何核对键盘扩展的身份，也没有给出 TCC 的最终授权主体。

```mermaid
flowchart TD
    K["请求者：签名身份、键盘扩展类型"] --> D["能否向这次请求交付音频？"]
    E["进程沙盒、entitlement 与服务策略"] --> D
    W["WebKit：页面来源、frame、资源类型"] --> D
    U["用户：麦克风决定、撤销、录音状态"] --> D
    D -->|许可有效| T["向获准会话交付音频"]
    D -->|拒绝或撤销| X["不交付或停止，保留普通输入"]
```

如果服务误用自己的权限，把资源交给权限更低的调用者，就符合 **Confused Deputy（混淆代理）** 的分析模型。[^deputy] 要在本案坐实权限检查遗漏或 Sandbox Bypass，需要找出被违反的策略和实际获得未授权数据的主体。截至 2026-12-07，用键盘扩展、WebKit、麦克风、听写和 Raycast 交叉检索，没有找到直接对应的 Apple 安全公告[^apple-security]或 CVE。[^nvd] 现有证据足以解释产品选择，还不足以作出漏洞定性。

## 省下的那一次跳转，代价在哪里

| 维度 | 系统听写 | 主 App 录音 | WKWebView 键盘内采集 |
| --- | --- | --- | --- |
| 采集与授权 | iOS 管理麦克风，用户启用系统听写 | 主 App 拿录音许可，识别方案另行授权 | 叠加 Web 媒体许可与系统麦克风决定，扩展自行联网还受 Full Access 约束 |
| 是否切 App | 在输入处直接使用 | 启动会话时可能要切，已有后台会话可复用 | 通常留在输入处，首次授权或回退时可能切 |
| 延迟 | 边说边显示 | 冷启动、切换、回填各有一段耗时，识别可流式 | 省掉常规切换，但首帧音频、首字、最终落字仍各有延迟 |
| 内存与功耗 | 由系统管理，随设备和时长变化 | 缓冲与模型主要在主 App，留意听写结束后的后台会话 | 多出扩展、WebKit 辅助进程和跨进程缓冲，还要计入进程唤醒、编码与上传 |
| 兼容与维护 | 跟随系统设置 | 受音频中断、后台策略、键盘回收影响，要处理会话恢复与重复投递 | 多一层 WebKit 与网页生命周期，要处理 WebContent 终止、授权变化和回退，且缺少版本支持矩阵 |
| 审核 | Apple 提供的系统功能 | 需说明后台录音用途和结束方式 | 还需说明扩展内媒体采集的用途与用户告知；KeyboardKit 标为实验性 |

真正值得测的指标只有一个：从点按到**第一个有效音频样本**的时间。开头的「明天」没被采到，识别器再快也还原不出整句话。内存和功耗同样要在相同设备、相同语料、相同网络条件下比。

还有几处运行时细节会改变结论。Apple 说明键盘内存限额随机型变化，收起键盘也不保证扩展立即退出；即使键盘界面还在，WebContent 也可能已经终止。收到 [webViewWebContentProcessDidTerminate(_:)](https://developer.apple.com/documentation/webkit/wknavigationdelegate/webviewwebcontentprocessdidterminate%28_:%29) 时应作废旧会话，避免迟到的文字写进另一个文档。[^create-keyboard]

**Apple 会不会收紧这条路径？** 可以只调整键盘场景的媒体策略，让普通网页会议照常工作；也可能先用审核约束具体用法，或将来正式提供按次启停的第三方听写接口。后两种分别影响新版本上架和长期 API 选型，目前都没有可据以排期的承诺。[^kk-release] 现行指南已经划了线：4.4.1 管无完全访问时的基本输入和键盘启动其他 App，2.5.4 与 2.5.14 管后台用途和录制提示，2.5.1 管 API 的预期用途，5.1.2(i) 管把个人数据交给第三方 AI 前的说明与同意。[^review]

## 回到那枚麦克风按钮

「把完整数据留在另一个进程，只交付用户确认过的那一点」其实是个老思路。照片选择器就是这样：用户在 App 里看得到整个照片库，系统在另一个进程展示选择器，App 只拿到选中的项目。[^photo-picker] SFSafariViewController 能显示完整网页，同时隔离网页交互和自动填充数据；App Intents 可为特定操作声明认证策略[^intent]，Shortcuts 则给数据访问提供按次允许、持续允许和撤销三个档位。[^shortcuts]

键盘上的麦克风按钮落在同一类问题里，只是这次交付的可能是一整条音频轨道。如果系统只把用户确认过的一句话交给键盘，键盘能接触的就是那句话；如果交付的是持续的声音，接收方还可能听到说话前后的环境声。WKWebView 帮语音输入法省掉了打开主 App 的动作，也让「谁能拿到声音、什么时候停止」这两个问题更值得单独检视。

## 参考资料

[^ray-release]: [Raycast 1.5.5 发布说明](https://www.raycast.com/changelog/ios/1-5-5)

[^keyboard-archive]: [Apple《App Extension Programming Guide》：Custom Keyboard](https://developer.apple.com/library/archive/documentation/General/Conceptual/ExtensibilityPG/CustomKeyboard.html)

[^kk-observation]: [KeyboardKit：免跳转键盘听写的独立观察](https://keyboardkit.com/blog/2026/11/20/raycast-has-solved-keyboard-dictation-without-main-app-round-trip)

[^ray-manual]: [Raycast 听写手册（iOS 会话、回退与隐私说明）](https://manual.raycast.com/ai/dictation)

[^extension]: [Apple：App Extension 的生命周期与通信方式](https://developer.apple.com/library/archive/documentation/General/Conceptual/ExtensibilityPG/ExtensionOverview.html)

[^open-access]: [Apple：配置自定义键盘的完全访问权限](https://developer.apple.com/documentation/uikit/configuring-open-access-for-a-custom-keyboard)

[^mic-privacy]: [Apple：iPhone 隐私控制](https://support.apple.com/en-us/102515)

[^dictate]: [Apple：系统听写隐私说明](https://www.apple.com/legal/privacy/data/en/ask-siri-dictation/)

[^keyboard-ui]: [Apple：配置自定义键盘界面](https://developer.apple.com/documentation/uikit/configuring-a-custom-keyboard-interface)

[^app-ext]: [Apple：App 与扩展的资源边界及共享容器](https://developer.apple.com/documentation/technologyoverviews/app-extensions)

[^shared-data]: [Apple TN2408：协调访问共享容器](https://developer.apple.com/library/archive/technotes/tn2408/)

[^audio-session]: [Apple：录音类别与中断（AVAudioSession.Category.record）](https://developer.apple.com/documentation/avfaudio/avaudiosession/category-swift.struct/record)

[^wk-history]: [WebKit：WKWebView 媒体采集的原始公告](https://webkit.org/blog/11353/mediarecorder-api/)

[^kk-release]: [KeyboardKit 11.3 发布说明](https://keyboardkit.com/blog/2026/11/21/keyboardkit-11-3-improved-dictation-system-shortcuts-and-more)

[^wk-intro]: [WebKit 进程架构](https://docs.webkit.org/Getting%20Started/Introduction.html)

[^wk-samples]: [WebKit r277256：跨进程通知音频消费者](https://github.com/WebKit/WebKit/commit/2fe1c36b3e4af6dd8a45aa1d331fb19ff6e89d63)

[^speech]: [Apple：请求语音识别授权](https://developer.apple.com/documentation/speech/asking-permission-to-use-speech-recognition)

[^community]: [Stephan Cilliers 的独立键盘示例（GitHub 仓库记录）](https://api.github.com/repos/stephancill/ios-keyboard-dictation)

[^sandbox]: [Apple Platform Security：运行时进程安全](https://help.apple.com/pdf/security/en_US/apple-platform-security-guide.pdf#page=117)

[^w3c]: [W3C《Media Capture and Streams》](https://www.w3.org/TR/mediacapture-streams/)

[^xpc]: [Apple：校验 XPC 对端的 entitlement](https://developer.apple.com/documentation/xpc/xpc_connection_set_peer_entitlement_exists_requirement(_:_:))

[^deputy]: [MITRE CWE-441：混淆代理](https://cwe.mitre.org/data/definitions/441.html)

[^apple-security]: [Apple 安全更新与公告](https://support.apple.com/en-us/100100)

[^nvd]: [NVD：键盘扩展与麦克风相关 CVE 检索](https://services.nvd.nist.gov/rest/json/cves/2.0?keywordSearch=keyboard%20extension%20microphone)

[^create-keyboard]: [Apple：自定义键盘的内存限制](https://developer.apple.com/documentation/uikit/creating-a-custom-keyboard)

[^review]: [Apple《App Review Guidelines》](https://developer.apple.com/app-store/review/guidelines/)

[^photo-picker]: [Apple：进程外照片选择器](https://developer.apple.com/documentation/photokit/selecting-photos-and-videos-in-ios)

[^intent]: [Apple：App Intent 的认证策略](https://developer.apple.com/documentation/appintents/appintent/authenticationpolicy)

[^shortcuts]: [Apple：Shortcuts 隐私控制](https://support.apple.com/en-tj/guide/shortcuts/apd961a4fc65/ios)

[wk-delegate]: https://github.com/WebKit/WebKit/blob/a1549020ff9ffb3550817e0af6f41461f729b7b9/Source/WebKit/UIProcess/API/Cocoa/WKUIDelegate.h#L157-L165
[wk-request]: https://github.com/WebKit/WebKit/blob/a1549020ff9ffb3550817e0af6f41461f729b7b9/Source/WebKit/UIProcess/UserMediaPermissionRequestProxy.h#L80-L86
