---
title: "iOS 网络迁移要保留 POST query 编码"
description: "将 iOS 请求适配到共享网络层时，按 POST 方法统一生成 JSON 会丢失既有 URL 查询参数。复用 target 的参数编码器，并对照旧请求检查 URL、正文和请求头，可以在切换传输前检出这类契约差异。"
date: 2026-12-11T11:46:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["Swift", "KotlinMultiplatform", "迁移", "踩坑", "原创"]
---

一次 iOS 网络迁移中，业务接口通过 Moya target 描述请求，再由宿主适配到共享网络层。准备接入一个算法清单接口时，发现它同时声明了 POST 方法与 `URLEncoding.queryString`。请求的参数位置由 target 编码规则决定。

## 现象（symptom）

旧请求把型号参数写进 URL 查询字符串。适配器仅根据 POST 方法调用 `JSONSerialization`，生成了 JSON 正文，得到的 URL 缺少该参数。

切换前先增加请求对照测试。使用包含空格、加号、与号、斜杠和中文的型号，直接比较适配器请求与 `MoyaProvider.defaultEndpointMapping(...).urlRequest()` 的结果，URL 与正文检查均失败。该接口当时尚未接入适配器，问题在测试阶段被检出。

## 已验证成因（verified cause）

target 的 `.requestParameters(parameters:encoding:)` 同时包含参数值和编码规则。原适配器只读取参数值，忽略了 `encoding`，把此前已迁移接口采用的 JSON 规则推广到了所有 POST 请求。

`URLEncoding.queryString` 会把参数写入 URL。HTTP 方法仍为 POST。请求编码和 HTTP 方法需要分别保留。

## 有效恢复（effective recovery）

构造 `URLRequest` 时先写入 target 的 URL、HTTP 方法和请求头，再按 task 处理正文或参数。对 `.requestParameters` 调用其自带的 `encoding.encode`，然后把编码后的 URL、请求头和 UTF-8 正文交给共享传输。

```swift
var request = URLRequest(url: endpointURL)
request.httpMethod = target.method.rawValue
request.allHTTPHeaderFields = target.headers

if case let .requestParameters(parameters, encoding) = target.task {
    request = try encoding.encode(request, with: parameters)
}
```

代码片段展示参数任务的处理。实际实现还处理 `.requestPlain`、`.requestData` 和不支持的 task。

鉴权重试每次重新构造请求，继续沿用该 target 的编码器。业务错误交给已有解码层处理。

## 边界（boundaries）

本次验证覆盖已接入的 JSON 请求，以及新增的 POST query 请求。共享接口的正文仍采用 UTF-8 文本表示。二进制、multipart、表单正文、自定义签名和上传进度需要按各自的传输合同验收。

## 证据（evidence）

修改前运行 4 项聚焦测试，4 项失败。其中直接传输测试检出了 URL 查询参数缺失，另外 3 项检出了新接口尚未路由到共享传输的状态。

修改后传输回归共 92 项通过、0 项失败、0 项跳过。新增 6 项覆盖 POST query 对照、算法列表解码、业务拒绝、一次 token 刷新后的重试、宿主信任配置回退，以及另一个未接入 target 的原路径。这里的结果来自宿主模拟器测试，真实服务的算法清单业务验收仍需单独执行。

## 小结

后续迁移可从 target 的 task 和编码器筛选代表用例，再分别检查 URL、请求头与正文。特殊字符输入能检出参数位置和转义差异，刷新测试则检查第二次请求是否继续遵守同一规则。
