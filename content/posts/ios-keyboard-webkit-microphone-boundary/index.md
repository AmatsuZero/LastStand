---
title: "iOS 语音输入法为什么要在键盘里放一个 WKWebView？"
date: 2026-12-07T10:08:36+08:00
lastmod: 2026-12-07T17:30:00+08:00
draft: false
aliases: ["/posts/ugreen-notes/ios-keyboard-webkit-microphone-boundary/"]
categories: ["iOS开发"]
tags: ["iOS", "Keyboard Extension", "WKWebView", "WebKit", "隐私", "RTC"]
summary: "从 Raycast 少掉的一次 App 切换说起：为什么第三方键盘很容易把字写进去，却很难拿到第一段声音？"
---

<link rel="stylesheet" href="./footnotes.css">
<script defer src="./footnotes.js"></script>

在备忘录里写到一半，点一下键盘上的麦克风，说完，文字出现在刚才的光标处。用惯了系统听写，很容易忽略第三方输入法过去要多做的一个动作：打开自己的 App 开始录音，再让用户回到备忘录。2026 年 11 月 19 日，Raycast 在 iOS 1.5.5 的更新说明里专门宣布，这次往返可以省了。[^ray-release]

为什么为这么一个按钮引入 [WKWebView](https://developer.apple.com/documentation/webkit/wkwebview)？**第三方键盘本来就能把文字写进输入框，缺的是用户按下按钮时的那段声音。** Apple 限制键盘扩展直接使用麦克风。[^keyboard-archive]WebKit 为视频会议、语音聊天等网页提供了经用户授权的媒体采集。

KeyboardKit 的维护者报告，把这条 Web 媒体路径用于键盘后，用户可以留在原 App 开始听写。[^kk-observation]Raycast 也写明，首次授权可能打开主 App。键盘内录音不可用时仍会回退。[^ray-manual]

## 同一个输入框，谁能写字，谁能听声音？

以备忘录为例，三个角色各做一件事：

- 备忘录是这次输入的 **宿主 App**（host app），拥有文档、输入框和光标。
- **键盘扩展（Keyboard Extension）**：iOS 在独立进程中运行它，把键盘界面呈现在输入框下方。扩展通过 [UIInputViewController.textDocumentProxy](https://developer.apple.com/documentation/uikit/uiinputviewcontroller/textdocumentproxy) 取得文本代理。用户点下一个字，扩展调用 [insertText(_:)](https://developer.apple.com/documentation/uikit/uikeyinput/inserttext%28_:%29)，字就出现在当前插入点。
- **主 App（containing app）**：这里是随键盘一起安装的 Raycast。用户使用键盘打字时，主 App 可以根本没有运行。[^extension]

录音的边界更窄。Apple 在 iOS 8 时代的自定义键盘指南中明确写过键盘无法访问设备麦克风。今天 UIKit 仍把麦克风列入键盘沙盒的限制。用户开启「允许完全访问」后，键盘可以联网、向已配置的 App Group 共享容器写入数据；默认配置对该容器只读。[^open-access][hasFullAccess](https://developer.apple.com/documentation/uikit/uiinputviewcontroller/hasfullaccess) 能回答键盘是否取得这组能力。即使它返回真，麦克风仍有自己的授权决定。[^mic-privacy]

这种区分在输入法上尤其重要。键盘上一秒还在写工作邮件，下一秒就可能进入私人对话，麦克风还会收进旁边人的声音。系统听写由 iOS 管理，用户可以在设置中单独启用。[^dictate]UIKit 允许第三方键盘用 [hasDictationKey](https://developer.apple.com/documentation/uikit/uiinputviewcontroller/hasdictationkey) 告诉系统“我已经有听写键了”，以免显示两个按钮。[^keyboard-ui]这个属性只管按钮的显示，麦克风授权另有机制。安全文本框和部分电话键盘会由系统接管，宿主也可以禁用第三方键盘。[^keyboard-archive]

## 以前为什么要打开主 App？

主 App 有一条常规的原生录音路径。用户同意后，主 App 通过 [AVAudioSession](https://developer.apple.com/documentation/avfaudio/avaudiosession) 管理音频会话和路由，从 [AVAudioEngine.inputNode](https://developer.apple.com/documentation/avfaudio/avaudioengine/inputnode) 接收声音。之后就可以做自动语音识别（ASR），把本次会话标识和识别文本放进 App Group[^app-ext]，等键盘取回并写入输入框。[^shared-data]这里共享的是数据。共享容器不会替已挂起的主 App 继续录音。

```mermaid
flowchart TD
    H["宿主 App 的输入框"] <-->|文本上下文与插入| K["Keyboard Extension"]
    M["麦克风"] --> A["主 App：音频会话与输入节点"]
    A -->|音频| R["本地或云端 ASR"]
    R -->|识别文本| A
    A -->|最终文本、会话标识| G["App Group 共享容器"]
    G -->|取回匹配的结果| K
```

对着光标正要说话时，用户却要先切换界面；回来时，焦点也可能已经落到另一个输入框。一种折中是在主 App 的真实录音会话还有效时，让它短时间继续在后台工作。Raycast 的回退模式默认把会话保留五分钟，期间再次听写可以少一次切换。[^ray-manual]用户能提前结束会话，来电等事件也会打断录音。[^audio-session]会话保留得越久，就越值得关注麦克风实际占用多久、何时释放。

## WKWebView 怎样省掉这次往返？

平常我们用 WKWebView 显示网页，有时也会在网页中开视频会议。会议页面调用 [`getUserMedia()`][w3c] 请求设备输入；许可成功后，页面得到带音频轨道的 `MediaStream`。WebKit 早在介绍 iOS 14.3 beta 时就解释过普通 WKWebView 的这个能力，并把它与嵌入 App 的原生采集能力和用户提示联系起来。那份公告没有给第三方键盘列出支持版本。[^wk-history]

对语音输入法来说，值得引入 WebKit 的就是这条采集路径。原生方案必须找到一个能持有录音会话的主 App；Web 路径把请求交给有独立进程分工的 WebKit，由它协调网页许可与媒体输入。KeyboardKit 在 2026 年 11 月 20 日把这个思路归于 Raycast 开发者 Johan Thorell[^kk-observation]，次日又说明自己的 11.3 实验引擎用 Web View 录音，沿用原有识别器。[^kk-release]**换了取得声音的方式，听写就少了一次 App 切换，连识别器都可以沿用。**

下图画出用户点下麦克风后的两种走向。虚线是社区对 WebKit 采集部分的解释；回退到主 App、转写完成后直接插入或先预览，均有 Raycast 手册可查。[^ray-manual]

```mermaid
flowchart TD
    U["用户在宿主 App 的输入框点听写"] --> K["Raycast 键盘：开始、结束、取消"]
    K -.-> W["嵌入的 WKWebView／Web 媒体采集"]
    W -.-> R["听写处理：ASR 与可选润色"]
    K --> A["直接录音不可用时：主 App 会话"]
    A --> R
    R --> T["最终文本／可先预览"]
    T --> D["键盘经文本代理写入当前输入框"]
```

这也解释了为什么“键盘能原地听写”仍不足以确定录音进程。以备忘录中的键盘为例，持有 WKWebView 的扩展承担 WebKit 的 **UI Process** 角色；**WebContent Process** 执行页面 JavaScript 和 DOM；**Network Process** 处理联网与缓存[^wk-intro]；**GPU Process** 可承担图形及部分媒体工作。系统媒体服务管理受保护设备。WebKit 的历史变更有过从 UI 或 GPU 进程通知 Web 进程消费音频样本的记录。[^wk-samples]它说明采集和消费可以在不同进程发生；要判定某个 iOS build 上的实际采集者，还缺真机证据。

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

## 拿到声音之后，怎样变回光标处的一行字？

音频轨道提供连续的声音，ASR 将它转成文字，润色才涉及补标点、去口头语或调整措辞。这三步可以独立选择。使用 Apple Speech 的某些识别接口还涉及单独的语音识别许可[^speech]；选择云端识别则要向用户解释音频发送给谁。Raycast 手册披露了 ElevenLabs 转录服务及保留策略。[^ray-manual]KeyboardKit 对自己识别器的说明、Stephan Cilliers 的独立键盘示例[^community]，各自能说明一种实现；两者都不能充当 Raycast 的源码。

网页和 Swift 之间可以通过 JavaScript Bridge 通信。Apple 为原生侧接收网页消息提供了 [WKScriptMessageHandler](https://developer.apple.com/documentation/webkit/wkscriptmessagehandler)。桥上传声音、音量还是最终文本，决定了哪一侧要维护音频缓冲。键盘上显示一道波形，只能说明界面拿到了足以绘制它的信息。公开资料未披露 Raycast 的桥接载荷、编码格式或上传组件。用户确认后，键盘通过 [UITextDocumentProxy](https://developer.apple.com/documentation/uikit/uitextdocumentproxy) 把识别文本写到当前光标处，和用户手动输入一串字符用的是同一个接口。[^ray-manual]

```mermaid
flowchart TD
    M["用户授权的麦克风输入"] --> T["Web 媒体音频轨道／MediaStream"]
    T -->|音频样本| S["ASR／所在进程待确认"]
    S --> F["识别文本／可选润色"]
    F --> I["键盘经 UITextDocumentProxy 插入文本"]
    T -.->|可能传递音量或采集状态| B["JavaScript Bridge／实际载荷待确认"]
    B -.->|状态反馈| K["键盘聆听界面"]
```

## 这是麦克风权限绕过吗？

要判断“绕过”了什么，先问两个不同的问题：**键盘能否通过系统组件拿到本来不能直接采集的输入？用户按下拒绝后，这个组件还能否录到声音？** 社区对前一个问题报告了成功。对后一个问题，Raycast 记载了首次授权[^ray-manual]，KeyboardKit 也说明了用户许可的要求[^kk-release]；这些资料没有显示拒绝或撤销后仍能取得有效音频。

| 边界 | 在这次听写中管什么 |
| --- | --- |
| App Sandbox、Sandbox Profile、Entitlement | 各进程都有自己的资源访问策略与签名能力声明。[^sandbox]键盘还受扩展点约束；主 App 的能力不会因同属一个安装包而自动赋给扩展。[^app-ext] |
| TCC（Transparency, Consent, and Control） | 用户对麦克风的决定可在设置中查看和撤销。提示上显示谁、系统按谁的身份记账、哪个进程消费音频，需要分别取证。[^mic-privacy] |
| Web 媒体许可 | 请求还受安全上下文、页面来源、适用的文档权限策略与用户决定约束。以往的决定可能被复用，弹窗次数不能用来推算检查次数。[^w3c] |
| 跨进程代理 | 应验证原始请求者、所请求的资源和数据接收方。IPC 泛指进程间通信；XPC 是 Apple 提供的一种机制，可校验对端签名或 entitlement。架构图上的箭头不指定实际传输机制。[^xpc] |

在 WebKit 上游修订 [a1549020][wk-delegate] 中，[WKUIDelegate](https://developer.apple.com/documentation/webkit/wkuidelegate) 收到的媒体许可请求带有来源、发起请求的 frame 和采集类型；[UserMediaPermissionRequestProxy][wk-request] 分别保存请求文档与顶层文档的来源。这些字段能回答“哪个页面发起请求”。它们没有交代特定 iOS 发行版如何核对键盘扩展身份，也没有给出 TCC 的最终授权主体。

```mermaid
flowchart TD
    K["请求者：签名身份、键盘扩展类型"] --> D["能否向这次请求交付音频？"]
    E["进程沙盒、entitlement 与服务策略"] --> D
    W["WebKit：页面来源、frame、资源类型"] --> D
    U["用户：麦克风决定、撤销、录音状态"] --> D
    D -->|许可有效| T["向获准会话交付音频"]
    D -->|拒绝或撤销| X["不交付或停止，保留普通输入"]
```

如果服务误用自己的权限，违背原本的策略把资源交给权限较低的调用者，就符合 **Confused Deputy（混淆代理）** 的分析模型。[^deputy]要在本案中坐实权限检查遗漏或 Sandbox Bypass，需要找出被违反的策略和实际获得未授权数据的主体。截至 2026-12-07，以键盘扩展、WebKit、麦克风、听写和 Raycast 等关键词交叉检索，没有找到直接对应的 Apple 安全公告[^apple-security]或 CVE。[^nvd]现有证据足以解释产品选择，还不足以作出漏洞定性。

## 少一次跳转，工程上换来了什么？

| 维度 | 系统听写 | 主 App 录音 | WKWebView 键盘内采集 |
| --- | --- | --- | --- |
| 采集与用户决定 | iOS 管理麦克风，用户启用系统听写 | 主 App 获录音许可，依识别方案另行授权 | 涉及 Web 媒体许可和系统麦克风决定，扩展自行联网还受 Full Access 约束 |
| 是否切换 App | 在输入处使用 | 启动会话时可能需要切换，已有后台会话可复用 | 通常留在输入处，首次授权或回退时可能切换 |
| 实时性 | 支持边说边显示 | 冷启动、切换和回填耗时；识别可流式进行 | 省去常规切换；首帧音频、首字、最终落字仍有各自的延迟 |
| 内存 | 系统管理 | 音频缓冲与模型主要在主 App | 另有扩展、WebKit 辅助进程和跨进程缓冲 |
| 功耗 | 随设备和听写时长变化 | 留意听写结束后的后台会话 | 还要计入进程唤醒、编码、识别与上传 |
| 兼容性 | 受系统、语言与设备制约 | 受音频中断、后台策略和键盘回收影响 | 多一层系统 WebKit 和网页生命周期，缺少版本支持矩阵 |
| 审核 | Apple 提供的系统功能 | 需说明后台录音用途和结束方式 | 还需说明扩展内媒体采集的用途与用户告知；KeyboardKit 标为实验性 |
| 维护 | 跟随系统设置 | 处理会话恢复、重复投递、输入框失焦 | 另需处理 WebContent 终止、授权变化及回退 |

真正值得测的是从点按到**第一个有效音频样本**的时间。如果开头的“明天”没有被采到，识别器再快也还原不出整句话。内存和功耗同样要用相同设备、语料和网络条件比较。Apple 说明键盘内存限额随机型变化，收起键盘也不保证扩展立即退出。即使键盘界面仍在，WebContent 也可能已经终止。收到 [webViewWebContentProcessDidTerminate(_:)](https://developer.apple.com/documentation/webkit/wknavigationdelegate/webviewwebcontentprocessdidterminate%28_:%29) 时应作废旧会话，避免迟到的文字写进另一个文档。[^create-keyboard]

**Apple 能否收紧这条路径？** 可以单独调整键盘场景的媒体策略，而让正常网页会议继续工作。也可能先通过审核约束具体用法，或将来正式提供按次启停的第三方听写接口。后两种分别会影响新版本上架和长期 API 选择，目前都没有可据以排期的承诺。[^kk-release]现行审核指南已有明确要求：4.4.1 涉及无完全访问时的基本输入和键盘启动其他 App 的限制，2.5.4 与 2.5.14 涉及后台用途和录制提示，2.5.1 涉及 API 的预期用途，5.1.2(i) 涉及向第三方 AI 分享个人数据前的说明与同意。[^review]

## 延伸阅读：代理能看到什么，调用方能拿到什么？

照片选择器给出了一个熟悉的对照。用户在 App 内看得到整个照片库，系统在另一个进程展示选择器，App 只拿到用户选中的项目。[^photo-picker]Safari Services 的 [SFSafariViewController](https://developer.apple.com/documentation/safariservices/sfsafariviewcontroller) 同样能显示完整网页，同时隔离网页交互和自动填充数据。App Intents 可以为特定操作声明认证策略[^intent]，Shortcuts 则为数据访问提供按次、持续允许和撤销的选择。[^shortcuts]

回到键盘上的那枚麦克风按钮。如果系统只把用户确认过的一句文字交给键盘，键盘能接触的就是那句话；如果服务交付的是持续的音频轨道，接收方还可能听到说话前后的环境声。因此，即便两种设计都能让同一句话出现在光标处，授权也应说清楚谁能拿到声音、何时停止。WKWebView 帮语音输入法省去了打开主 App 的动作，也让这两个问题值得单独检视。

### 主 App 录音的对照时序

主 App 录音的典型时序如下。这里假设用户主动打开主 App。[^extension]回到键盘后核对会话，可以避免焦点已改变时自动投递旧结果。[^ray-manual]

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

回到开头那句“缺真机证据”。创建及资料核实日期为 **2026-12-07**，同日在 **iPhone 16 Pro Max / iOS 27.2.1（24B156）** 上做了一轮最小实验：键盘扩展内嵌 WKWebView 调用 `getUserMedia({audio:true})`，确认能取得音频轨道并把声音变成输入，用户实测麦克风工作、文本落在光标处。工程见 [AmatsuZero/ios-keyboard-mic-probe](https://github.com/AmatsuZero/ios-keyboard-mic-probe)。

这轮实验把前面留的几处“缺证据”换成了具体记录，但只覆盖一个 build、一台设备、一个自建扩展，不能替 Raycast 的回答。下面顺着正文的疑问逐条交代。

**在哪个版本可用？** 只在 iOS 27.2.1 上确认。普通 WKWebView 在 14.3 beta 就支持媒体采集[^wk-history]，不能拿来当键盘环境的起点；最早版本仍要逐版记录。

**实际走哪条路径？** 自建扩展证明键盘内 Web 采集在这个 build 上走得通，也证明把自己写的 `getUserMedia` 声音交给识别、再由文本代理落字是可行的。但这是我们的扩展，不是 Raycast。Raycast 正式版此刻是直接听写、回退主 App，还是复用已活跃的后台会话，这轮没有区分。

**用户授权归谁？哪个进程采集？** 实验记录了扩展进程持有 WKWebView 时，WebKit 同时运行 WebProcess、NetworkProcess 与 GPUProcess；同一时刻 `audiomxd` 里有 `corespeechd` 的 `PlayAndRecord` / `SpeechRecognition` 会话，路由是 `MicrophoneBuiltIn`。这印证了采集和消费可以分进程，但进程名不是样本来源的证明——日志没有指出音频样本在哪个进程被消费。首次提示、设置项、控制中心显示与撤销行为，这轮没逐项对齐。

**系统执行了哪些跨进程检查？** 这部分并非无从取证。sysdiagnose 里留着可核对的痕迹：TCC 在 17:10:44.968 收到一次 `kTCCServiceMicrophone` 的 preflight 查询；同一秒扩展进程为 WebKit 子进程十余次成功创建 sandbox extension，其中一次针对 `.appex` 自身路径的 `sandbox_extension_issue_file` 被拒（`Operation not permitted`）；紧接着 `WebPageProxy::setMediaCapability` 为两个 WebContent 进程建立媒体能力，环境标识写成 `2226-1-com.amatsuzero.KeyboardMicProbe.Keyboard` 与 `2226-3-...`，把这次媒体能力绑定到键盘扩展的身份。同期内核还拒绝了 WebContent 读取 lockdown 状态与磁盘空间、拒绝扩展查询对方代码签名。**这些是有边界的观察**：能看到检查发生、身份被带上、部分路径被拒，但看不到内部策略如何逐条裁定，也不能据此断言撤销授权后的行为。要坐实具体规则，仍需匹配发行 build 的源码或 Apple 说明。

**Apple 是否正式支持或已作更改？** 截至核实日未发现专门针对键盘采集的公开支持声明；官方口径仍停留在键盘完全访问与一般媒体许可。明确的支持矩阵或安全公告[^apple-security]仍待发布。

实验过程还带出一个与主题相邻的坑：第三方键盘必须在 `NSExtensionAttributes` 里声明 `PrimaryLanguage`。放在 Info.plist 顶层时，宿主 App 在切换键盘的瞬间崩溃，栈顶是 `TIGetDefaultDictationLanguagesForKeyboardLanguage` 用 nil 作字典 key；移到正确层级后消失。对照实验中，切系统键盘和其他第三方键盘都不崩，只有这个扩展触发。这说明崩溃来自扩展的语言声明，不是 WKWebView 或麦克风本身。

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

[hasFullAccess]: undefined
[w3c]: https://www.w3.org/TR/mediacapture-streams/
[wk-delegate]: https://github.com/WebKit/WebKit/blob/a1549020ff9ffb3550817e0af6f41461f729b7b9/Source/WebKit/UIProcess/API/Cocoa/WKUIDelegate.h#L157-L165
[wk-request]: https://github.com/WebKit/WebKit/blob/a1549020ff9ffb3550817e0af6f41461f729b7b9/Source/WebKit/UIProcess/UserMediaPermissionRequestProxy.h#L80-L86
