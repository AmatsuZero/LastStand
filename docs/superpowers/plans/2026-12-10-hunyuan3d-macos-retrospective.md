# Hunyuan3D macOS 复盘 Implementation Plan

> **For agentic workers:** Use superpowers:executing-plans for the two tasks below. Steps use checkbox syntax.

**Goal:** 在 LastStand 本地交付一篇可预览的独立中文工程复盘。

**Architecture:** 单一 Hugo page bundle 保存正文、两张原始实验图和六次运行的分段计时 CSV。沿真实时间线解释先修兼容性、再追求性能、最终用成品判断默认配置的经过。

**Tech Stack:** Hugo、Mermaid、PNG、Git。

**Spec:** [已确认的写作提纲](../specs/2026-12-10-hunyuan3d-macos-retrospective-design.md)。

## Global Constraints

位于 `content/posts/hunyuan3d-macos-mlx/`，采用 `draft: true`、50–100 字 description、GFM 脚注和末位“原创”标签。本地预览，保留现网状态。

## Review Focus

- 区分上游已有 MLX 模块与本 fork 的实现。
- 区分 10 月形状生成、12 月带材质模型和混合模式前景实验的计时范围。
- 将三张表中实测值、样本数、RSS 和质量观察与原始记录对齐。
- 核实两张图的来源、栏位、缩放与手机可读性。
- 确认流程图实际生成 SVG，普通构建排除本文。

### Task 1 — 正文与原始图

- [x] 写 `content/posts/hunyuan3d-macos-mlx/index.md`，覆盖提纲六段并给数字和推断提供可追溯的来源。
- [x] 将归档 `aloe-paired-review.png` 与 Wiki 的 `coffee-review-annotated.png` 放在同一目录，核对栏位、图例和来源哈希。
- [x] 用原始 JSON 核对三图分段计时、进程 RSS，复核 PR、超分和咖啡对照的单位。

### Task 2 — 预览与交付

- [x] 用独立临时输出目录启动 Hugo 草稿预览，验证实际文章、脚注、PNG 与 Mermaid SVG，在桌面和窄屏检查布局。
- [x] 另建普通 Hugo 输出目录，确认没有文章路由；检查 Git diff，提交这次稿件、配图和本计划，把运行中的本地预览 URL 交给作者。

本地验收复用已运行的 LastStand 草稿服务，草稿构建和普通构建各自输出到独立临时目录。桌面 1280 px 与窄屏 390 px 均生成 8 个流程节点、显示两张支持放大的原图，两个表格适应可用宽度。15 条脚注可定位；普通构建的路由、站点地图和搜索索引均排除本文。
