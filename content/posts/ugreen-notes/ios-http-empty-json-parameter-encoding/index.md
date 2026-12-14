---
title: "iOS 参数编码迁移要保留空 JSON 请求体"
description: "将 Moya/Alamofire 参数编码换成 Foundation 时，空字典容易被统一短路，导致 `{}` 请求体和 charset 请求头消失。用旧构造器做对照，并分别验证 URL 编码与 JSON 编码，可以在切换前发现差异。"
date: 2026-12-14T10:17:24+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["Swift", "KotlinMultiplatform", "迁移", "踩坑", "原创"]
---

把 iOS 网络请求的参数编码从 Alamofire 切到 Foundation 后，普通 JSON 和 URL 参数测试都通过了，空参数请求却少了请求体。问题出在把几种编码方式共用一个空字典短路判断上。

## 现象（symptom）

旧请求通过 Moya target 描述为 JSON 参数任务，参数字典为空。迁移后，宿主共享传输收到了没有正文的请求；旧请求构造结果则包含两个字节的 `{}`，默认 `Content-Type` 也从 `application/json; charset=utf-8` 变成了 `application/json`。

一次模拟器定向测试里，两条使用空参数的业务请求分别暴露了正文差异。单独对照一组非空参数不足以发现这个问题。

## 已验证成因（verified cause）

新编码器在判断编码类型之前统一执行「参数为空就返回原请求」。Alamofire 的 `JSONEncoding.default` 会把非 nil 的空字典交给 JSON 序列化，生成 `{}`；它还会在调用方没有提供 `Content-Type` 时写入 `application/json; charset=utf-8`。

URL 编码器对空字典则不追加 query，也不生成表单正文。因此三种规则不能共用同一个空字典分支。参数为 `nil` 与参数为非 nil 的空字典也需要分别处理。

## 有效恢复（effective recovery）

先只对 `nil` 参数直接返回。之后按编码类型处理：URL-default 和 query-string 在字典为空时保持原请求；JSON 编码仍序列化空字典。设置 JSON 默认请求头时保留旧编码器的完整值，并继续尊重调用方已经提供的请求头。

迁移测试应把旧 Moya 请求构造器当作对照，分别检查 URL、请求体和请求头。固定增加一个空 JSON 用例，可避免只用有字段的 fixture 时漏掉这个差异。

## 边界（boundaries）

这个行为只适用于 `.requestParameters` 的 JSON 参数编码。`.requestPlain` 仍然不应自动生成 `{}`；URL 编码、原始 `Data`、multipart 和文件上传也各有自己的正文契约，需要独立验证。若目标显式传入 `Content-Type`，编码器应保留该值。

## 证据（evidence）

切换后首次运行的 transport 回归中，两条既有空参数请求测试因正文缺失而失败；详细断言分别显示请求正文为 `nil`，以及预期与实际正文不相等。修复后在 iPhone Air / iOS 26.0 模拟器运行 150 项定向 XCTest，150 通过、0 失败、0 跳过；包含空 JSON 正文和请求头对照、URL 编码行为以及相关 endpoint transport 测试。

## 小结

参数值为空不代表不同编码规则具有相同结果。迁移请求构造器时，应按编码类型验证 `nil`、空字典和非空字典，并比较旧路径生成的 URL、正文和请求头。
