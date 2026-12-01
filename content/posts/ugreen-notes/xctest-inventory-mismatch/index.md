---
title: "XCTest 全绿后 CI 报 test inventory mismatch"
date: 2026-12-01T13:58:00+08:00
draft: true
categories: ["绿联工作笔记"]
tags: ["踩坑", "CI/CD", "GitLab"]
---

## 现象

日志显示 `TEST SUCCEEDED`，257 个用例全部通过，CI 单测任务仍以 1 退出。任务归档的 `summary.json` 同时记录了 `xcodebuild_exit_code=0` 和 `exit_code=1`。JUnit 多出一条由测试脚本写入的基础设施错误。

## 已验证成因

项目在 XCTest 结束后逐项核对实际执行的测试标识与版本库内的清单。同一个测试类从 22 个方法增加到 29 个，清单仍列 22 个。`missing=[]`，`unexpected` 中列出的七个标识与源码新增的方法逐个吻合。

## 有效恢复

核实七个方法均属于该测试目标后，按清单原有格式补齐方法名。用失败任务归档的同一份 `.xcresult` 回放项目的校验函数，可以在推送前核对集合、执行状态与计数。提交清单后，由新提交的单测任务验收。

## 边界

这项修复适用于实际执行的测试与清单发生漂移。若 `missing` 有值，要核对测试目标成员、选用的 scheme 和实际执行记录。若 XCTest 本身已经失败，应先读原始失败信息。重试同一提交会继续使用旧清单。

## 证据

使用 `xcrun xcresulttool get test-results summary` 与 `tests` 读取同一份归档。旧清单复现了原错误，补齐后的清单通过了项目原有的校验函数；实际结果为 257 个通过、0 个失败、0 个跳过。
