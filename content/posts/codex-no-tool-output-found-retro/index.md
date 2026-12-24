---
title: "「No tool output found」不是输出丢了：一次 Codex 会话卡死的复盘"
date: 2026-12-24T17:15:17+08:00
draft: false
description: "Codex 会话点「继续」就秒报 No tool output found，换模型也无效。工具输出一条没少，是一条 hook 提醒被写进了调用与结果之间，服务端判成悬空调用；删掉这条提醒后会话恢复。"
tags: ["Codex", "CLI", "Agent", "Harness", "ToolCall", "debug", "复盘", "原创"]
categories: ["工程化", "开发工具"]
---

同一个下午，两个 Codex 会话先后卡死，报错都指向某个固定的 `call_id`。一个来自 VSCode 插件（`originator=codex_vscode`，CLI `0.180.0-alpha.5.1`），另一个由 VSCode 拉起但走 `codex-tui`（`originator=codex-tui`，CLI `0.180.0`）。直觉上像是「切了模型把历史搞坏了」，但时间线和会话记录给出的答案不一样：工具输出一行没少，坏的是写入顺序。

## 1. 现象：点「继续」永远秒报同一个错

两个会话分别在做不同的任务，却出现了完全同构的失败：

```text
{"error":{"code":"invalid_request_error","message":"No tool output found for tool call call_00_uKQeOjxOIKLakA3BiVLz0423. (request_id: ...)"}}
```

- 会话 A（客户端 demo 联调）累计报了 9 次，每次都指向 `call_00_uKQeOjxOIKLakA3BiVLz0423`。
- 会话 B（脚本改造）报了 2 次，每次都指向 `call_00_76fHO7u5L93STaNqD5Gc0511`。

失败有个很鲜明的特点：**几乎都是 1～2 秒内返回**。点「继续」、换模型、`codex resume` 都逃不掉，因为每次都是把同一段历史重新发给服务端校验。

> **结论**：只要报错里的 `call_id` 固定不变，就不是偶发网络问题，而是历史里某一条记录稳定地不合法。

## 2. 先排除最直觉的猜测：切换模型不是直接原因

时间都在 2026-12-24，下表为 UTC（本地时间 +8）。

| 时间（UTC） | 会话 A | 会话 B |
| --- | --- | --- |
| 07:50–07:51 | 仍在 `gpt-6.2-sol` | 07:50:42 切到 `deepseek-flash` |
| 07:51:25 | 切到 `deepseek-flash` | 07:51:08 起正常执行 |
| 07:58–08:39 | 连续多个 turn 正常执行、工具调用正常 | 08:11:37 起正常执行 |
| 08:43:10 | **首次报错** | — |
| 08:46:54 | — | **首次报错** |
| 08:51:29 | 切回 `gpt-6.2-sol` | — |
| 08:51:32 / 08:51:39 | 仍报同一个 `call_00_uKQe...` | — |

两条证据直接否定了「切模型把会话弄坏了」：

1. 切到 `deepseek-flash` 后，两个会话都又正常跑了约 50 分钟、十几个 turn，工具调用并没有立刻失效。
2. 会话 A 切回 `gpt-6.2-sol` 后，同一错误依然在 1～2 秒内复现。

> **结论**：问题已经写进会话历史里，换什么模型都只是重放同一段坏顺序。

## 3. 真正原因：一条 hook 提醒插错了位置

Codex 把对话存成 `~/.codex/sessions/.../rollout-*.jsonl`，每行一条事件。把两个会话里所有 `function_call` 与 `function_call_output` 按 `call_id` 配对统计，结果是：

| 会话 | function_call | function_call_output | 缺失输出 |
| --- | --- | --- | --- |
| A | 539 | 539 | 0 |
| B | 264 | 264 | 0 |

输出一条不少。那服务端为什么报「No tool output found」？

看报错前几行的实际顺序（行号来自会话 A 的 rollout）：

```text
8097  response_item  function_call        call_id=call_00_uKQeOjxOIKLakA3BiVLz0423
8099  event_msg      item_completed
8100  response_item  message (developer)  hooks.additional_context
8101  response_item  function_call_output call_id=call_00_uKQeOjxOIKLakA3BiVLz0423
8103  event_msg      task_complete        invalid_request_error
```

8100 行是 hook 在工具结果回来那一刻写进去的一条提醒（`PostToolUse`）。原文是英文，大意是「你在反复扫同一批文件、迟迟没有推进，换一个更具体的信号：锁定一个可见目标，先跑最小验证」。

会话 B 的坏点结构完全一致，3754 行是 `function_call`，**3757 行是同一类 hook 提醒**（大意是「你在反复编辑并重跑同一个脚本」），3758 行才是 `function_call_output`。两个会话各自恰好只有 1 条这样的错位消息，且与报错的 `call_id` 一一对应。

Responses API 要求一次 tool call 的调用与输出成对相邻地重放：客户端发一个 `function_call`，紧接着必须给这个 `call_id` 的 `function_call_output`，服务端才认为这次调用闭合。中间夹进一条不带 `call_id` 的 developer 消息后，这条 `function_call` 在服务端视角就成了「没有输出」的悬空调用，于是返回 `invalid_request_error`。

> **一句话**：不是工具输出丢了，而是输出前被插了一岔，服务端配对不上。

> **类比**：调用单和回执得订在一起。中间夹了张便签，验单的人只看到调用单，就判定「没有回执」——哪怕回执就压在便签下面。

把「正常」和「故障」并排看，差别只在工具结果回来时多了一次 hook 写历史：

```mermaid
sequenceDiagram
    autonumber
    participant C as Codex CLI
    participant T as exec_command 工具
    participant H as 命令 hook
    participant A as Responses API

    Note over C,A: 正常一次工具调用
    C->>C: 写入 function_call，call_id=X
    C->>T: 执行命令
    T-->>C: 命令结束，返回输出
    C->>C: 写入 function_call_output，call_id=X
    C->>A: 重放历史 [... call(X), output(X) ...]
    A-->>C: 配对闭合，继续采样

    Note over C,A: 故障：hook 在工具结果写回前写入 additionalContext
    C->>C: 写入 function_call，call_id=Y
    C->>T: 执行命令
    C->>H: 工具完成，触发 PostToolUse hook
    H-->>C: 返回 nudge 提醒
    C->>C: record_additional_contexts 写入历史
    Note over C: call(Y) 已落盘<br/>output(Y) 尚未写回
    T-->>C: 命令结束，返回输出
    C->>C: 写入 function_call_output，call_id=Y
    C->>A: 重放历史 [... call(Y), hook 提醒, output(Y) ...]
    A-->>C: invalid_request_error: No tool output found for tool call Y
```

### 这条提醒的来历：[`TokenEconomizer`](https://github.com/microsoft/TokenEconomizer) 的 loop guard

到这里还剩一个问题：那条提醒是谁发的，为什么偏偏落在工具调用中间。

先排除一个同名的坑。本机还装了 [OMX（oh-my-codex）](https://github.com/Yeachan-Heo/oh-my-codex)——一套给 Codex 加壳的工具包，用 native hook 接管会话事件，附带团队编排、状态栏这些周边功能。它里面有个叫 `autoNudge` 的防打转机制[^omx-autonudge]，名字和用途都对得上，但它挂在 `Stop` 事件上：判定输入是「这一轮结束时助手说了什么」，命中后返回 `decision: "block"` 让本轮继续，产出的是 stop-block reason，不是 `additionalContext`。而这次消息出现的当口，正有一次工具调用没闭合，`Stop` 还没轮到，所以不是它。

真正发出这条的是 `TokenEconomizer`——微软开源的 Codex 插件，用一个独立的裁判模型（judge），判断这一轮是不是卡在失败循环里打转，命中就插一条改向提示，也就是 loop guard。本机 `config.toml` 启用了 `tokeneconomizer@tokeneconomizer`，它的 `hooks/codex-hooks.json` 把 `PostToolUse` 挂到 `scripts/te-hook` 上[^te-hooks]，功能就是「把卡在失败循环里的一轮拉回来」[^te-readme]。

| 层面 | 名字 | 说明 |
| --- | --- | --- |
| 机制 | loop guard（`tokeneconomizer`） | 判断这一轮是否在原位打转，命中就写一条改向提示 |
| 挂载 | `hooks/codex-hooks.json` → `scripts/te-hook --host codex` | 事件是 `PostToolUse`，工具结果回来的那一刻执行 |
| 判定 | 一次模型调用（judge） | 所以每次措辞都不同，编辑数、文件数、验证次数由插件自己的状态算出 |
| 产物 | `hooks.additional_context` | Codex 侧按 `HookAdditionalContext` 落库，角色 `developer`，不带 `call_id` |

这条链路有直接对账的证据。会话 A 的 judge 请求里写着 `distinct_edit_files=24`、`test_runs=0`、`repeated_identical_failures=6`，judge 在 09:40:35（UTC）返回 `stuck: true`；两秒后 09:40:37，rollout 里落下一条「45 edits across 24 file(s) … 0 verification(s) … recurred 6 time(s)」的提醒。数字一一对上，这条消息就是 loop guard 的 redirect。

这也解释了为什么两个会话的提醒措辞完全不同：一条在讲反复 `sed` / `rg` / `git show`，另一条在讲反复编辑并重跑脚本——它每次都是现场生成的，不存在固定模板。

也就是说，它不执行命令、不改代码，内容本身是善意且无害的。出问题的不是它说了什么，而是它**被写进历史的时机**——这正是下一节源码核对要回答的部分。

> **说明**：这里不给「具体函数名」，是因为提示文案由 judge 现场生成，本机插件可见代码里搜不到那几段原文，配置里也没有；能核实到的是「哪个插件的哪个事件、经哪条通道落库」这三层。

### 源码核对：写入点在工具处理内部

rollout 里那条消息带着 `content_item_kinds: ["hooks.additional_context"]` 与 `provenance: {type: "harness", hook: true}`。消息类型由 `HookAdditionalContext` 定义，角色固定为 `developer`[^hook-context]；`hook: true` 来自命令型 hook 的元数据构造函数[^metadata]。这些只说明「它来自 hook」，说明不了时机。

时机要看调用链。`PostToolUse` 跑完，hook 返回的 `additionalContext` 在**工具还没把结果交给调用方之前**就已经落库：`tools/registry.rs` 的 `apply_post_tool_use` 先跑 hook，紧接着调用 `record_additional_contexts`[^post-hook]：

```rust
// codex-rs/core/src/tools/registry.rs:1310-1330
async fn apply_post_tool_use(
    invocation: &ToolInvocation,
    payload: Option<PostToolUsePayload>,
) -> Result<Option<codex_hooks::PostToolUseOutcome>, FunctionCallError> {
    let outcome = run_post_tool_use_hooks(
        &invocation.session, invocation.step_context.as_ref(), payload,
        &invocation.environments.hook_ids(),
    ).await?;
    record_additional_contexts(
        &invocation.session,
        &invocation.step_context.turn,
        outcome.additional_contexts.clone(),
    ).await?;
    Ok(Some(outcome))
}
```

而 `function_call_output` 这一项，要等工具 handler 返回、调用方拿到结果之后才能写进历史。于是顺序变成：`function_call` → 工具执行完 → hook 上下文落库 → `function_call_output`。

`record_additional_contexts` 自己只做一件事：把 developer 消息追加到历史末尾，不检查当前有没有未闭合的 `function_call`[^record-ctx]：

```rust
// codex-rs/core/src/hook_runtime.rs:907-919
pub(crate) async fn record_additional_contexts(
    sess: &Arc<Session>,
    turn_context: &Arc<TurnContext>,
    additional_contexts: Vec<codex_hooks::HookContext>,
) {
    let developer_messages = additional_context_messages(additional_contexts);
    if developer_messages.is_empty() {
        return;
    }
    sess.record_conversation_items(
        turn_context,
        turn_context.model_info(),
        developer_messages.as_slice(),
    ).await;
}
```

同样的缺口在 `PreToolUse` 的 `Publish` 分支也存在——`hook_runtime.rs:270-275` 直接调用同一个函数[^hook-runtime]。也就是说，问题不在哪个事件，而在这条「hook 上下文落库」与「工具输出写回」之间没有排序或互斥。对比之下，异步 hook 路径反而刻意避开了这个窗口：`turn.rs` 里只在采样及其工具结束后处理[^turn-rs]。

> **结论**：这是 Codex CLI 的时序缺陷——hook 上下文在工具调用未闭合时就写进历史，`PreToolUse`、`PostToolUse` 都会踩。提醒本身是 TokenEconomizer 的 loop guard 给的，写坏历史的则是这条调用链。源码核对在 0.180.0 上完成；会话记录里 0.177 / 0.178 也留着同样的错位，说明这条路径至少从那时就存在（未逐版本核对源码）。截至 `rust-v0.181.0-alpha.15`，`Publish` 分支逻辑未变。

### 不是巧合：13 天里 6 个会话都留过同样的错位

把本机全部会话记录扫一遍，按「注入消息的前后两项是什么」分类，结果很干净：

| 注入来源 | 条数 | 落在 `call` 与 `output` 之间 |
| --- | --- | --- |
| `TokenEconomizer` loop guard（`PostToolUse`） | 10 | 10 |
| OMX `SessionStart` | 73 | 0 |
| OMX `UserPromptSubmit` | 7 | 0 |

10 条 loop guard 提醒分布在 6 个会话里，跨 12 月 13 日到 12 月 24 日，**没有一条落在正确位置**；而另外 80 条在工具调用之外触发的注入，**没有一条**插进调用中间。这就排除了「偶发竞态」：只要 hook 在工具调用未闭合时返回，顺序必然错。

同一批记录还留了个反例：12 月 13 日到 21 日的那几个会话（0.177 / 0.178）带着同样的错位继续跑了好几天，请求仍然被接受；到 12 月 24 日的 0.180 才一碰就死。所以「错位」是必然的，「错位之后下一轮就报错」则和版本或后端校验有关，本地记录分不出是哪一边。

那「一条错位就足以让会话无法继续」能不能直接验？可以：把会话 B 的损坏备份复制成一份新会话（换个会话 ID，不动原件），`codex exec resume` 一跑，返回的就是 `No tool output found for tool call call_00_76fH…`——正是被插断的那一条调用。原件保持原样。

> **说明**：原计划再拿另一个模型跑同一份副本做对照，判断「哪个后端更严格」。该模型已下线，这项对照没有做，所以这里只写到「错位单独足以致命」，不推断后端差异。

### 为什么两个会话各自中招

这是最容易困惑的地方：两个会话对应两个独立的 `rollout-*.jsonl`，各自坏在自己文件里，并不存在「一个会话把另一个带坏」。查备份文件得到的数据如下。

| 会话 | 工具调用次数 | `hooks.additional_context` 条数 | 错位条数 | 首次报错（UTC） |
| --- | --- | --- | --- | --- |
| A（`codex-tui`，0.180.0） | 539 | 1 | 1 | 08:43:10 |
| B（`codex_vscode`，0.180.0-alpha.5.1） | 264 | 1 | 1 | 08:46:54 |

两个会话各自只触发过**一次**这条 loop guard 提示，而那唯一一次都撞进了 `function_call` 与 `function_call_output` 之间。原因有三层：

1. **共用同一份配置与同一段缺陷代码**：两个会话读的是同一份 `hooks.json`、跑的是同一个 `codex-native-hook.js`，又都是 0.180.0 系列，写入路径完全一致。
2. **触发条件正好压在缺陷窗口上**：loop guard 只在「连续大量工具调用、反复同类操作」时出现，那一刻工具调用一定还开着，`PostToolUse` 回调必然发生在输出写回之前。会话 B 里 hook 消息与 `function_call_output` 的时间戳只差 1 毫秒，会话 A 里两者落在同一毫秒——不是抢跑，是代码顺序如此。
3. **两条提醒内容各自对应自己的行为**：会话 A 收到的是「反复扫文件」，会话 B 收到的是「反复编辑并重跑同一个脚本」，相隔不到 4 分钟各自独立触发，不是同一个错误在会话间传播。

> **说明**：这不是「两个会话都中招很巧」，而是触发 loop guard 的场景（密集重复工具调用）与缺陷窗口（工具调用未闭合）高度重合——只要在两个会话里都进入这种状态，就会各自独立命中一次。

### 复发：只修历史并不根治

会话 A 在第一次修复后继续使用，从 8159 行跑到 9544 行，于 17:40:38（UTC 09:40:38）**再次报同一个错**，这次指向 `call_01_CxXKD4m5xhIqOT8wM5sN1135`。坏点顺序如下（行号来自复发时的 rollout）：

```text
9535  function_call        call_00_3TuBqqqkxcgZBFS3hnZJ6513   ← 并行调用 1
9537  function_call        call_01_CxXKD4m5xhIqOT8wM5sN1135   ← 并行调用 2（报错的那个）
9539  response_item  message (developer)  hooks.additional_context
9540  function_call_output call_00_3TuBqqqkxcgZBFS3hnZJ6513
9542  function_call_output call_01_CxXKD4m5xhIqOT8wM5sN1135   ← 输出其实没丢
9544  task_complete        invalid_request_error: No tool output found for call_01_CxXKD...
```

这次还多出两条证据：

- **并行工具调用也会被插穿**：两个 `function_call` 连续发出，提醒插在第二个调用与它自己的输出之间，输出在 9542 行完整存在，只是顺序被隔开。
- **文案确实是动态生成的**：这次的提醒换成了「Process check (automated)：已做 45 次编辑、覆盖 24 个文件、0 次验证，同一失败重现 6 次，建议换一个实质不同的假设」，与前两次的措辞完全不同；12 月 13 日、19 日的历史会话里也出现过同类提醒。全文件依然只有 1 条 `hooks.additional_context`，且 1/1 错位。

> **结论**：这不是一次性损坏，而是可复现的时序缺陷。删掉错位消息能恢复当前会话，但只要 loop guard 仍在、`codex` 仍是 0.180.0，后续高密度工具调用中还会再次写坏历史。

### 责任怎么分：Codex 的缺陷，插件只是踩到了它

这里容易混淆：既然是本机装的 `oh-my-codex` 发出的提醒，锅是不是它的？从源码路径看，不是。

- **写坏历史的动作在 Codex**：`record_additional_contexts` 是 Codex 自己的代码，写入时不看当前有没有未闭合的 `function_call`，直接往历史末尾追加。这条判断缺失与提醒内容、与 hook 是谁写的都无关。
- **插件只是按规范用了这个通道**：`PostToolUse` 返回 `additionalContext` 是 Codex 支持的 hook 输出，它没有写历史，也没有碰会话文件；它做的是「在合适的时候说了一句正常的话」。
- **换任何在调用期间触发的 hook 都会踩**：只要某个 hook 在工具调用还没闭合时返回 `additionalContext`（`PreToolUse`、`PostToolUse` 都算），就会走同一个函数、落在同一个窗口里——提醒是一句「hello world」也一样。反过来，在工具调用之外触发的 hook（`SessionStart`、`UserPromptSubmit`）不会，本机 80 条这类注入没有一条错位。把 loop guard 关掉就不会中招，这才是它看起来像「插件的 bug」的原因。
- **两侧能做的事不同**：Codex 侧要补排序或互斥（写入等工具结束后再发，像异步 hook 那样）；插件侧只能绕，比如单独关掉 loop guard，或等上游修好。

所以准确的归因是：**缺陷属于 Codex CLI 0.180.0 的 hook 上下文写入路径，`TokenEconomizer` 的 loop guard 是稳定复现它的触发条件**。把这条边界写清楚，才不会下次升级完发现还在复现。

## 4. 那模型切换到底起了什么作用

把因果链拆开，模型切换充其量是**间接诱因**：

1. 切到 `deepseek-flash` 后，Agent 的排查节奏变了——会话 A 反复用 `sed` / `rg` / `git show` 扫文件，会话 B 反复编辑并重跑同一个脚本。
2. 这种「重复同类操作」被 `TokenEconomizer` 的 loop guard 判定为打转，在 `PostToolUse` 时生成了一条 `additionalContext`。
3. 这个 guard 在 `PostToolUse` 返回，Codex 在工具结果交给调用方之前就把它写进了历史。
4. 此时 `function_call` 已落盘、`function_call_output` 尚未写回，提醒消息就插在了两者之间，破坏了下一次请求重放时的配对顺序。

所以「切模型 → 卡死」只是时间上的相关，不是必然因果：换模型本身不会破坏历史；是换模型后的行为触发了 hook，hook 又撞上工具调用的写入窗口。把会话 B 的损坏副本换个模型去 resume，报的仍是同一条错位调用——错位一旦落盘，跟当前用哪个模型无关；而历史修好之后，换哪个模型都能继续。

## 5. 恢复：备份、删错位消息、验证

处理顺序很直接：

1. 先关掉 VSCode 里卡住的会话窗口，避免扩展与命令行并发写同一个 jsonl。
2. 备份两个 `rollout-*.jsonl`（`.bak` 后缀不会被 Codex 当作会话加载）。
3. 删除那条错位的 `hooks.additional_context` 消息——它只是一条防打转提醒，不含任务内容；其余行原样保留，原有报错事件留在日志里不影响后续请求。
4. 校验配对是否齐全、有没有错位注入。下面这段对任何一份 rollout 都能跑，重点看最后两个数字，`错位` 必须是 0：

```bash
ROLLOUT=~/.codex/sessions/2026/12/24/rollout-xxx.jsonl python3 - <<'PY'
import json, os

seq = []
for n, line in enumerate(open(os.environ["ROLLOUT"], encoding="utf-8"), 1):
    ev = json.loads(line)
    if ev.get("type") != "response_item":
        continue
    p = ev["payload"]
    md = p.get("internal_chat_message_metadata_passthrough") or {}
    is_hook = "hooks.additional_context" in (md.get("content_item_kinds") or [])
    seq.append((n, p.get("type"), p.get("call_id"), is_hook))

calls = [x for x in seq if x[1] in ("function_call", "custom_tool_call")]
outs = [x for x in seq if x[1] in ("function_call_output", "custom_tool_call_output")]
pending = set()
bad = []
for n, kind, cid, hook in seq:
    if kind in ("function_call", "custom_tool_call"):
        pending.add(cid)
    elif kind in ("function_call_output", "custom_tool_call_output"):
        pending.discard(cid)
    elif hook and pending:
        bad.append(n)

print(f"调用={len(calls)} 输出={len(outs)} 缺失输出={len(set(x[2] for x in calls) - set(x[2] for x in outs))} hook注入={sum(1 for x in seq if x[3])} 错位={len(bad)}")
for n in bad:
    print(f"  错位在第 {n} 行")
PY
```

判据是「hook 消息出现时是否还有未闭合的 `function_call`」，而不是只看紧邻的前后两项：2026-12-25 会话 A 第三次复发时，4 个并行调用连续发出、hook 提醒插在第 1 个输出之前，紧邻判据会漏报成 `错位=0`，未闭合集合判据才能稳定命中。损坏时输出是 `hook注入=1 错位=1`，还直接告诉你错在第几行；修好后是 `hook注入=0 错位=0`，会话 A、B 分别统计到 539 对与 815 对（B 修复后又跑了一段，所以比报错时的 264 多）。

会话 A 复发时按同样流程处理：备份后删第 9539 行，校验 `769/769` 配对齐全、错位 0 条。2026-12-25 第三次复发（报错 `call_03_Km86323o9PjnWTED9YS55388`），同样备份后删第 14369 行，校验 `2110/2110` 配对齐全、hook 注入 0 条；再次印证只要 loop guard 还开着，修历史只是止血。

用 `codex exec resume <session_id>` 做恢复验证时，这几个会话都不再 1～2 秒秒报原错误，请求已被 API 接受并进入模型响应阶段。

> **说明**：当时自定义 provider 自身响应挂起（一个会话等 10 分钟无返回，另一个 90 秒超时并出现 `Reconnecting... 1/5`），所以没拿到模型实际回复。要把「会话历史已修好」和「provider 当前可用」分开判断，不要因为拿不到回复就回去继续改会话文件。

验证用的测试 prompt 会作为新 turn 追加进 rollout，验证完应把文件截回修复后的行数，避免原对话里留下一条没有回复的测试消息。

## 6. 边界与预防

- 同一条 loop guard 提示已在会话 A 实测复发：只删错位消息只是止血，根治办法是先关掉这个 guard，或等上游修复 hook 上下文写入与工具输出写回的排序（截至 `rust-v0.181.0-alpha.15` 该路径未变）。2026-12-25 本机采用的配置级根治是把 `config.toml` 的 `[features] hooks` 设为 `false`（全局停用 Codex hooks，覆盖所有会在工具调用期间返回 `additionalContext` 的插件；插件自身的 `enabled` 不必改），代价是其它 hook 也一并停用，且需重启已运行的 Codex 会话/daemon 才生效。
- 遇到 `No tool output found for tool call <call_id>`，不要反复点「继续」或轮换模型。先按 `call_id` 检查 rollout 里 `function_call` 与 `function_call_output` 之间是否被插入了其他 `response_item`，再决定是否修历史。
- 若不想改动本地会话文件，尽早止损，用新会话或独立 agent 按仓库现状接手，比在损坏历史上反复重试更省时间。

## 小结

这次卡死的直接原因不是工具输出丢失，也不是模型切换本身，而是 loop guard 在 `PostToolUse` 返回的 `additionalContext`，被 Codex 在工具结果写回历史之前就追加了进去，插在 `function_call` 与 `function_call_output` 中间，破坏了 Responses API 的 tool call 配对。缺陷在 Codex 这条写入路径，本机 `TokenEconomizer` 的 loop guard 只是稳定复现它的触发条件。切换模型只是让 Agent 走进了触发 loop guard 的行为模式；真正让会话「永久卡住」的，是那段已经落盘的顺序错位。删掉那一条提醒后，两个会话都恢复了可重放状态；但会话 A 在继续使用中再次命中同一缺陷，说明修历史只是止血，根治要关掉 loop guard 或等 Codex 上游修复写入排序。

[^hook-context]: [codex-rs/core/src/context/hook_additional_context.rs:19–25](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/context/hook_additional_context.rs#L19-L25)
[^metadata]: [codex-rs/protocol/src/models/item_metadata.rs:123–127](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/protocol/src/models/item_metadata.rs#L123-L127)
[^hook-runtime]: [codex-rs/core/src/hook_runtime.rs:270–275](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/hook_runtime.rs#L270-L275)
[^record-ctx]: [codex-rs/core/src/hook_runtime.rs:907–919](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/hook_runtime.rs#L907-L919)
[^turn-rs]: [codex-rs/core/src/session/turn.rs:780–781](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/session/turn.rs#L780-L781)
[^omx-autonudge]: [oh-my-codex `src/scripts/notify-hook/auto-nudge.ts`（v0.28.5）](https://github.com/Yeachan-Heo/oh-my-codex/blob/v0.28.5/src/scripts/notify-hook/auto-nudge.ts)
[^te-hooks]: [TokenEconomizer `plugin/hooks/codex-hooks.json`](https://github.com/microsoft/TokenEconomizer/blob/main/plugin/hooks/codex-hooks.json)
[^te-readme]: [TokenEconomizer `plugin/README.md`（loop guard 说明）](https://github.com/microsoft/TokenEconomizer/blob/main/plugin/README.md)
[^post-hook]: [codex-rs/core/src/tools/registry.rs:1305–1330](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/core/src/tools/registry.rs#L1305-L1330)
