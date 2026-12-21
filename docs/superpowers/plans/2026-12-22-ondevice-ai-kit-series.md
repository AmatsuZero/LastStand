# OnDevice AI Kit 系列实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在 LastStand 完成八篇可供公开审阅的端侧 AI 阶段复盘草稿。

**Architecture:** 每篇是独立 Markdown 文章，系列互链。以 ondevice-ai-kit 本地仓库提交、路线图和验证记录为事实基础，LastStand 既有文章作去重参考。

**Tech Stack:** Hugo, Markdown, YAML

**Spec:** docs/superpowers/specs/2026-12-22-ondevice-ai-kit-series-design.md

## Global Constraints

- 阶段截点为 2026-12-22，本地 HEAD 36f5d57e。
- 面向无端智能背景的公开读者。
- 只用 GitHub 项目链接，草稿保留 draft: true。
- 性能指标需标注设备、输入、模型、计时条件和证据缺口。
- 遵守 docs/article-style.md 与 AGENTS.md。
- 保留原有脏工作区的其他文件。

## Review Focus

- 本地功能超前公开仓库时，文章需说明阶段截点。
- 单次测量不得推断总体准确率。
- iOS/Android 状态不得混写。
- 私有地址及内部身份不得外泄。
- 旧路线图的待办需与新提交核对。

---

### Task 1: 项目总览

**Files:**
- Create: content/posts/ugreen-notes/ondevice-ai-kit-overview/index.md

- [ ] 查 README、架构、模块和最新提交。
- [ ] 写背景、架构、能力地图及名词解释。
- [ ] 核对链接与格式。

### Task 2: 人脸和多模态

**Files:**
- Create: content/posts/ugreen-notes/ondevice-ai-kit-face/index.md
- Create: content/posts/ugreen-notes/ondevice-ai-kit-multimodal/index.md

- [ ] 查 face、identity、multimodal 与对应验证。
- [ ] 写两个专题，数据无来源则不写数值。
- [ ] 核对状态、证据和格式。

### Task 3: 语音和视频理解

**Files:**
- Create: content/posts/ugreen-notes/ondevice-ai-kit-speech/index.md
- Create: content/posts/ugreen-notes/ondevice-ai-kit-video-understanding/index.md

- [ ] 查 W3、W6、W8、W9 和实测文件。
- [ ] 写两个专题，解释实时性与抽帧。
- [ ] 核对数字的条件。

### Task 4: 视频超分

**Files:**
- Create: content/posts/ugreen-notes/ondevice-ai-kit-video-sr/index.md

- [ ] 查播放、文件处理、画质与逐帧 API 证据。
- [ ] 写专题并标明双端范围。
- [ ] 核对数据与格式。

### Task 5: 能力边界和踩坑

**Files:**
- Create: content/posts/ugreen-notes/ondevice-ai-kit-gaps/index.md
- Create: content/posts/ugreen-notes/ondevice-ai-kit-lessons/index.md

- [ ] 将路线图待办与最新实现交叉核对。
- [ ] 查事故记录与提交，写两个专题。
- [ ] 核对不夸大未完成状态。

### Task 6: 集成验证

- [ ] 所有文章互链且 description、日期、原创标签合规。
- [ ] 运行 Hugo 含草稿构建与普通构建。
- [ ] 检查脱敏、外链、知识库搜索。
- [ ] 仅提交本轮文件。
