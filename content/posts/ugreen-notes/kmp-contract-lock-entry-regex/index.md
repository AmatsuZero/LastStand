---
title: "KMP 契约校验正则漏判带依赖的 Podfile.lock 条目"
date: 2026-12-11T21:39:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "Jenkins", "CocoaPods", "CI/CD", "构建", "KotlinMultiplatform"]
---

## 现象

某 iOS 宿主工程在 Jenkins 打包时，进入编译前的「KMP Pod 契约校验」阶段直接 fail-fast（exit 2），日志只报一句：

```
KMP contract: Podfile.lock has no recognized UgreenHomeShared source or versioned binary entry
```

后续的编译、签名、上传阶段全部被跳过。锁文件里明明有这个二进制 pod，校验却说「没有可识别的条目」，容易误判成依赖没装好或 lock 文件损坏。

## 已验证成因

校验脚本从 lock 文件推断二进制/源码模式，二进制分支用一条正则匹配版本号条目。问题出在这条正则假定了一种过窄的 CocoaPods 输出格式：

- 旧版本无依赖，PODS 段写成 `- SharedPod (1.2.3)`——行尾紧跟右括号，旧正则刚好命中。
- 新版本增加了传递依赖，CocoaPods 给 PODS 条目加上尾冒号和子依赖行：`- SharedPod (1.2.3):` 下一行是 `    - SomeDependency`。正则要求行尾是 `)`，漏判。
- 同一 lock 的 DEPENDENCIES 段对精确版本约束写的是 `- SharedPod (= 1.2.3)`，带 `= ` 前缀，旧正则同样不匹配。

两种写法都是 CocoaPods 的正常输出，却都不满足旧正则，于是 source/binary 两条分支都不认，脚本按 fail-closed 设计 exit 2。旧版无依赖、非精确版本时恰好写成无冒号无等号的形式，旧正则能命中，所以问题一直潜伏到「二进制 pod 升到带新依赖的版本」才暴露。

## 有效恢复

把二进制识别正则改为容忍这两种正常写法，同时保持对版本号的严格校验：

```bash
^[[:space:]]*-[[:space:]]+UgreenHomeShared \(=?[[:space:]]*[0-9]+\.[0-9]+\.[0-9]+(\.[0-9]+)?([.-][0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?\):?$
```

关键是只放宽格式外壳（`=?` 容忍 `= ` 前缀、尾部 `:?` 容忍尾冒号），不放宽版本号本身：`unknown`、`1.2.3broken`、`from ...` 源码条目仍必须 fail-closed。配套补一条回归测试，用「PODS 段带尾冒号 + 子依赖、DEPENDENCIES 段带 `= ` 前缀」的 lock 覆盖 `--print-mode` 和完整校验两条调用。

修复后重新跑：改动前该回归用例失败（exit 2），改动后单测全绿；拿失败构建的原始 lock/podfile/fastfile 实跑，`--print-mode` 输出 `binary`、完整校验输出二进制模式，均 exit 0。

## 边界

- 这类问题是「校验脚本的解析器假设」而不是数据错误：不要去改 lock 文件降版本或删依赖来迁就脚本，那样会破坏功能。
- 反向要验证源码模式没被误伤：源码条目（`from ...`）在脚本里优先级更高，新正则不能以「版本号像二进制」为由把它吞掉。
- 漏测原因值得记住：无依赖 + 非精确版本时旧写法也能通过，只有「带依赖」或「精确版本」其中任一条件成立才触发，回归样本必须同时带这两个特征。
- 校验脚本所在仓库的 main 被 Jenkins 直接检出，改动合入 main 后下次构建生效；不要误以为还需要给消费方改 CI include ref。

## 证据

- 改动前：用失败构建的 lock 文件实跑契约脚本，复现 `no recognized ... entry`、exit 2。
- 改动后：契约测试 10 项全过（新增用例在改动前失败、改动后通过）；同一份真实 lock 的 `--print-mode` 与完整校验均 exit 0。
- TDD 顺序：先加失败用例观测 RED，再改正则到 GREEN，最后用真实 lock 做端到端确认。
