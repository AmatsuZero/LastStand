---
title: "iOS worktree 复用 Pods 要核对锁文件、workspace 和模块缓存"
description: "隔离 worktree 复用 Pods 时，锁文件与模块缓存之外还要检查 workspace；CocoaPods 可能把符号链接目标写入项目引用，需恢复生成差异并使用独立 Pods 路径。"
date: 2026-12-20T10:24:59+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["CocoaPods", "Xcode", "CompilationCache", "踩坑", "故障", "构建", "原创"]
---

在隔离 worktree 里为了复用磁盘上的 Pods，常会把 `iot/Pods` 指向另一个 checkout。只检查链接存在还不够：Pods 的安装清单必须和当前 worktree 的锁文件一致，Xcode 的模块缓存也必须对应正在使用的 XCFramework。

## 现象（symptom）

运行定向 XCTest 时，构建先报 CocoaPods sandbox 与 `Podfile.lock` 不同步，测试发现阶段没有启动。对应 xcresult 显示 `result=unknown`、总测试数为 0；这代表构建前置条件失败，不能记作测试通过或测试失败。

修正 Pods 来源后，如果仍复用切换依赖前的 DerivedData，Swift/Clang 也可能继续读取旧 XCFramework 头文件生成的 PCM，导致旧模块缓存与新 framework 不匹配。

## 已验证成因（verified cause）

失败 worktree 的 `Podfile.lock` 锁定较新的 Shared RC，但 `iot/Pods/Manifest.lock` 来自另一个较旧的 Pods 安装。CocoaPods 检查到两者不一致后，在 XCTest 开始前终止构建。

最终通过的验证使用了与当前锁文件匹配的 Pods，并为任务指定干净 DerivedData。这样可以隔离历史模块缓存影响，但这项结果本身不能证明旧 PCM 是先前失败的原因。

## 有效恢复（effective recovery）

先解析 `iot/Pods` 符号链接的实际目标，再比较该目录中的 `Manifest.lock` 与当前 `iot/Podfile.lock`。只有内容一致时才复用；否则使用项目规定的 `make pods` 流程为当前锁文件准备依赖。

更换 Pods、Shared RC 或 XCFramework 后，为当前验证使用独立且干净的 DerivedData。只清理本任务拥有的缓存，不清理其他 worktree 或 Runner 的构建目录。随后用 `UgreenHomeTests` scheme 运行目标用例，并从 xcresult 核实结果为 `Passed` 且实际发现了预期测试数。

如果 `iot/Pods` 链接到另一个 worktree，`make verify-lock` 即使成功，也可能把解析后的外部 Pods 路径追加到当前 `UgreenHome.xcworkspace/contents.xcworkspacedata`。执行前后都检查 Git 状态；确认该 workspace 文件原先干净且改动由本次命令产生后，只恢复这项生成改动，别把链接目标路径带进提交。需要保留该 worktree 可独立打开时，应让它使用自己的 Pods 路径，而不是长期依赖跨 worktree 链接。

在宿主仓库含有脏 Shared 子模块工作分支时，`make pods` 和 `make verify-lock` 还会先运行 `git submodule update`，把 Shared HEAD 移到宿主 gitlink 指向的提交，可能使工作分支变为 detached HEAD。运行前记录子模块分支、HEAD 和完整状态；运行后检查 `git status --short --branch`、`git rev-parse HEAD` 与 `git reflog`。只有确认工作分支目标不会覆盖已改文件，才用 `git switch --no-recurse-submodules <原分支>` 恢复分支；如果有路径冲突，先停下并保存/核对差异，不能强制切换、重置或清理。是否保留嵌套子模块指针也要单独核对。

## 边界（boundaries）

`Manifest.lock` 不匹配可以直接解释 CocoaPods sandbox 错误；它本身不能证明编译错误由模块缓存导致。干净 DerivedData 是本次成功验证采用的隔离条件，不应单独当作根因结论。若锁文件一致且干净 DerivedData 仍然失败，应继续核对实际 framework 头文件、编译目标和 Xcode 工具链，不要把不同故障归为同一个原因。

## 证据（evidence）

一次失败构建报告 `Manifest.lock` 与锁文件不一致，xcresult 中测试数为 0。改用与当前锁文件匹配的 Pods 和任务级干净 DerivedData 后，iPhone Air / iOS 26.0 模拟器上的 `UgreenHomeTests` 定向下载测试共 17 项通过、0 失败、0 跳过。实际 `Podfile.lock` 与复用 Pods 的 `Manifest.lock` 校验结果也一致。

2026-12-16 的 reachability worktree 验证中，`make verify-lock` 退出码为 0，但在 workspace 中多写了一条指向另一个 worktree Pods 项目的引用；检查确认 `Podfile.lock` 与 Shared gitlink 均未变化。恢复本次生成的 workspace 差异并移除临时 `iot/Pods` 链接后，主 worktree 的 Pods 目录没有受影响。

2026-12-20 在 Shared 有三个未提交源码文件和一个嵌套 strings gitlink 改动时，宿主 `make pods` 与 `make verify-lock` 都把 Shared HEAD 切到父仓库记录的提交。三个源码文件的目标分支 blob 与 pin 相同，因此 diff 保留；恢复原分支后，strings gitlink 也仍指向原本的本地提交。两次命令的 CocoaPods/lock 校验都成功，但这不表示工作分支保持不变。用 `git switch --no-recurse-submodules` 恢复到原分支后，确认 Shared HEAD、三个源码 diff 与嵌套 gitlink 均回到预期状态；没有强制覆盖或清理文件。

## 小结

隔离 worktree 复用 Pods 时，要验证链接目标、`Manifest.lock` 和 `Podfile.lock` 三者属于同一套依赖解析。更换 XCFramework 后再单独处理 DerivedData 缓存；测试是否通过以真实发现数量和 xcresult 结果为准。
