---
title: "键盘扩展缺少 PrimaryLanguage 声明：切键盘时宿主 App 崩溃"
date: 2026-12-07T17:18:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "debug", "故障", "Xcode"]
---

一个只含 WKWebView 的最小键盘扩展装到真机后，用户在备忘录里切到它，宿主 App 立刻崩溃。键盘扩展自己没有崩溃记录——崩溃发生在宿主进程。

## 现象

崩溃异常为 `EXC_CRASH / SIGABRT`，原因：

```
*** -[__NSDictionaryM setObject:forKey:]: key cannot be nil
```

崩溃线程栈顶（精简）：

```
-[__NSDictionaryM setObject:forKey:]
TIGetDefaultDictationLanguagesForKeyboardLanguage
-[UIKeyboardInputModeController defaultDictationLanguages:]
-[UIKeyboardInputMode dictationLanguage]
+[UIDictationController _resolvedIsDictationPossible]
+[UIDictationController keyboardDidUpdateOnScreenStatus]
...
UIInputSwitcherView didSelectItemAtIndex
```

触发点是用户点击键盘切换器选择这个扩展。对照实验：切系统键盘、切其他第三方键盘都不崩，只有这个扩展崩。因此不是宿主 App 在该系统版本上的普遍问题。

## 已验证成因

自定义键盘必须让系统知道它用哪种语言，系统据此计算听写语言。这个键盘扩展的 Info.plist 没有声明语言，系统在 `defaultDictationLanguages` 里拿到 nil 当字典 key，向 `NSMutableDictionary` 插入 nil key 抛出 `NSInvalidArgumentException`，未被捕获导致宿主进程 abort。

关键是声明的位置：`PrimaryLanguage` 必须放在 **`NSExtensionAttributes`** 字典里。Apple 的 `UIInputViewController.primaryLanguage` 文档说该运行时属性会覆盖 Info.plist 的 `PrimaryLanguage` 键，但没有强调层级。把它放在 Info.plist 顶层时系统读不到，行为和完全没写一样。

```xml
<key>NSExtension</key>
<dict>
  <key>NSExtensionAttributes</key>
  <dict>
    <key>RequestsOpenAccess</key>
    <true/>
    <key>PrimaryLanguage</key>
    <string>en-US</string>
  </dict>
  <key>NSExtensionPointIdentifier</key>
  <string>com.apple.keyboard-service</string>
</dict>
```

真实键盘工程（KeyboardKit Demo、多个开源输入法）都是这个层级，可作为对照。

## 有效恢复

把 `PrimaryLanguage` 放进 `NSExtensionAttributes`，重建、重装扩展后，切换键盘不再崩溃；随后键盘内 WKWebView 的 `getUserMedia({audio:true})` 也正常工作。

## 已验证无效的做法

- 只设置 `UIInputViewController.primaryLanguage` 或只在 Info.plist 顶层写 `PrimaryLanguage`：重装后仍崩。
- 设置 `hasDictationKey = true`：试图让系统不为第三方键盘显示自带听写键，重装后仍崩。

这两项本身并非错误配置，但不能替代 `NSExtensionAttributes.PrimaryLanguage`。

## 边界

- 只在 iOS 27.2.1（24B156）真机、一个最小键盘扩展上验证；其他系统版本和宿主 App 未覆盖。
- 崩溃与 WKWebView、麦克风权限无关：扩展里即使没有 WebView，只要语言声明缺失，切换时同样会走听写语言解析。
- 崩溃记录在宿主进程，排查时不要只翻扩展自身的日志；用 `devicectl device info files --domain-type systemCrashLogs` 取宿主崩溃日志。

## 证据

- 实验工程与复现步骤：<https://github.com/AmatsuZero/ios-keyboard-mic-probe>
- 修复提交：该仓库 `7074f42`（`Declare keyboard language in NSExtensionAttributes to fix dictation crash`）
- 崩溃日志 5 份、修复前后截图、`sysdiagnose` 归档保存在实验工程 `evidence/` 目录；公开仓库不收录该目录。
- 对照实验记录：切系统键盘与切其他第三方键盘均不崩，仅该扩展触发。
