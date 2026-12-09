---
title: "bootstrap 不能经 bundle exec rake：安装依赖任务的先有鸡还是先有蛋"
date: 2026-12-09T10:50:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "构建", "依赖", "CI/CD"]
---

## 现象

执行项目统一入口 `make bootstrap` 报错：

```
Could not find <some-gem>-<version> in locally installed gems (Bundler::GemNotFound)
```

但在同一目录直接执行 `bundle install` 成功，并且确实能把报错里点名的那个 gem 装上。

## 已验证成因

工程把散落的 Ruby 调用收口到 Rakefile 时，把 bootstrap 目标从直接 `bundle install` 改成了 `bundle exec rake bootstrap`——而这个 rake task 的职责恰恰是执行 `bundle install`。

关键在于 `bundle exec` 的启动顺序：它在加载 rake、执行任何 task 之前，先调用 `Bundler.setup → validate_runtime!`，要求 Gemfile.lock 里列出的全部 gem 都已装在本地，否则在 `bundler/definition.rb` 的 `materialize` 抛 `Bundler::GemNotFound`。于是形成死循环：

1. bootstrap 的目的是安装尚未安装的 gem；
2. 但进入 bootstrap 之前，`bundle exec` 已经要求所有 gem 都装好了；
3. 结果 rake task 里那句 `bundle install` 永远没有机会执行。

触发点通常是 Gemfile 刚新增了依赖（本次是一个 CocoaPods 插件），开发者本机还没装它——全新 checkout 或较旧的机器都会中招。报错点名的 gem 就是那个「新加入但还没装」的依赖；若多个 gem 缺失，Bundler 会一次列全。

## 有效恢复

安装类任务必须绕过 `bundle exec`，直接调用安装命令：

```make
bootstrap:
	cd $(IOS_DIR) && bash -c '. ./fastlane/ruby_env.sh && bundle install'
```

保留 `ruby_env.sh` 的 source（仍锁定 Ruby / Bundler 版本），只是不再用 `bundle exec` 包裹。Rakefile 里的 bootstrap task 可以留作可发现入口，但不要再当 make 入口；同时加注释防止未来又被「收编进 rake」。

临时规避（不改代码）：先手动跑一次 `bundle install`，之后 `make bootstrap` 就能过。

## 边界

- 只有「职责是安装缺失依赖」的任务才有这个鸡生蛋问题。打包、pod install、锁校验等 task 以「gem 已装好」为前提，经 `bundle exec` 是正确用法；它们在缺 gem 时报同类错是前置条件未满足，不是同一个 bug。
- 不要试图改成裸 `rake bootstrap` 来绕开 `bundle exec`：这类入口通常有环境门禁依赖 `bundle exec` 注入的 `BUNDLE_GEMFILE`，从干净状态裸调同样会挂。
- 判断某条命令是否中招，看它「经 bundle exec 包裹」和「task 内部做安装」这两点是否同时成立，而不是看报错里出现了哪个 gem。

## 证据

- `bundle exec` 的校验发生在 `bundler/definition.rb:703` 的 `materialize`：缺失时 `raise GemNotFound, "Could not find ..."`。
- 受控复现：把 `BUNDLE_PATH` 指向空目录（模拟 gem 未安装），旧写法 `bundle exec rake bootstrap` 精确复现 `Could not find ... in locally installed gems (Bundler::GemNotFound)`；改为直接 `bundle install` 后进入安装阶段并成功。
- 改后真实运行统一入口输出 `Bundle complete! ... 133 gems now installed.`。
