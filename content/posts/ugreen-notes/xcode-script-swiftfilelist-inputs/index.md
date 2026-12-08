---
title: "Xcode 源码检查脚本：SwiftFileList 路径与增量构建循环"
date: 2026-12-08T09:20:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "构建", "Xcode", "CocoaPods"]
---

在 App 的 Compile Sources 之后执行 Swift 源码检查器时，我们遇到了两个只跑一次干净构建很容易错过的问题。

## 工程路径中有空格

Xcode 27.2 生成的 `<module>.SwiftFileList` 每行一个编译输入。路径里的空格会写成反斜杠加空格。把这份清单交给期望「每行一个原始路径」的校验工具，工具会把反斜杠当作路径的一部分，导致读文件失败。

这个工具的适配脚本在当前 target 的临时目录里创建临时清单，按行还原 Xcode 的反斜杠转义，保留整个路径，再把新清单传给检查器。验证时让工程目录名包含空格，覆盖无诊断、调用处报错以及修正后通过三种情况。这一步转换专用于 Xcode 生成的转义清单。消费方自己编写的原始路径清单沿用原格式。

## 首次成功，第二次构建报 Cycle inside target

开启用户脚本沙箱后，我们起初把整个 `SRCROOT` 和对象输出目录加进脚本输入。首次干净构建通过。将 Derived Data 放在工程目录下再构建时，Xcode 报告了依赖环。构建日志中的 `directoryTreeSignature` 显示检查脚本依赖整个工程目录，其子目录里恰好包含同一 target 的 `ExtractedAppShortcutsMetadata.stringsdata`。生成这个文件的命令又排在脚本之后。

修复时继续用 SwiftFileList 决定实际扫描哪些文件，沙箱的输入只声明检查工具、脚本、业务源码所在目录和所需的生成源码目录。无需把整个工程或对象输出目录加入输入。对于使用文件系统同步组的 target，声明它的源码目录可以覆盖该目录中新添加的 Swift 文件。使用传统文件引用的项目如果新建顶层源码目录，需要同步更新脚本输入。

同一个独立 iOS 工程开启脚本沙箱，在项目内保留同一份 Derived Data，连续运行三个构建。第一次版本符合条件，构建成功。第二次只覆盖营销版本，检查器在源文件的两处调用分别报 warning 和 error，构建失败。第三次恢复版本成功。这个序列同时验证了增量依赖、诊断路径和每次构建所用的版本值。

## 把同一检查器交给 SwiftPM 构建插件

在 Xcode 27.2 的 `XcodeBuildToolPlugin.createBuildCommands` 中把 `$(MARKETING_VERSION)` 当作命令参数传递，探针收到空值。改为让检查器在命令**执行时**从环境读取 `MARKETING_VERSION` 和 `CURRENT_PROJECT_VERSION`，便能收到本次构建的真实值，包括命令行覆盖值。复用 Derived Data，只降低版本，Demo 在调用行报错；随后仅把诊断级别改为警告，构建通过。通过 `swift build` 构建的独立消费包使用自己的 JSON 配置，将文件声明为插件命令的输入，修改它也会触发增量检查。

另一个失败发生在运行工具之前。我们的 executable target 与 executable product 名称不同。查找 target 名时插件拿到了路径，磁盘上的可执行文件却叫 product 名，构建报 `No such file or directory`。直接查找 product 名又报 `Plugin does not have access to a tool named`。让 executable target、product 和 `context.tool(named:)` 都采用原有 CLI 命令名后，独立 SwiftPM 消费包和启用插件的 iOS Demo 都可以运行同一个检查器。
