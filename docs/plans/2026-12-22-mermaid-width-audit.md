# Mermaid 宽图审计与第一批收窄（2026-12-22）

## 结论

- 全站 **172 篇**含图文章、**667 张** mermaid 图。
- 正文栏原来固定 720px，宽屏右侧大片留白；现在随视口变宽，上限 960px（1512px 屏上是 912px）。
- 修复前：**115 张**图的缩放比低于 0.5，正文里字高约 5–7px；另有 4 张 gantt 的 `viewBox` 被算成 `33554440` 宽，实际显示为空白。
- 修复后（1728px 视口实测）：**587 张（88%）** 缩放比 ≥ 0.62，中位数 0.97；**27 张**低于 0.5，最差 0.21。这些图不再横向滚动，按比例缩到栏宽内，需要细节时点右上角放大。

## 审计口径

1. `hugo -D` 构建到临时目录，用本地 baseURL 起静态服务。
2. 从构建产物里抓出每页 `pre.mermaid` 的源码顺序，保证与页面上的测量顺序一致。
3. 无头 Chrome 逐页打开，等所有图渲染完成后读 `svg.viewBox.baseVal.width`（自然宽）与 `pre.clientWidth`（可用宽），比值即实际缩放比。

审计脚本与被测页面清单留在临时目录（`/tmp/mmv`），不随仓库提交。

## 站点级修改

涉及 `layouts/partials/extend_footer.html`、`assets/css/extended/mermaid-zoom.css`、`assets/css/extended/layout-width.css`。

1. **viewBox 按内容撑开**：mermaid 算出的 `viewBox` 有时比实际绘制内容矮一截，序列图底部参与者框会被裁掉。渲染后按真实 bbox 取并集并留 6px padding，只扩不缩；对渲染中间态（尺寸未稳定、修正幅度超过 2.5 倍）直接放弃，避免把图算成天文数字——那 4 张空白 gantt 就是这个原因。
2. **正文栏随视口加宽**：`--main-width: min(960px, max(720px, calc(100vw - 600px)))`。左侧目录栏固定 220px、偏移 252px，正文最多能占到 `vw - 600`，所以这个公式不会让正文压到目录。1366px 屏是 766px，1440px 是 840px，1512px 是 912px，1600px 起封顶 960px。
3. **窄栏时缩放而不是滚动**：宽图统一按比例缩到栏宽内，右上角保留放大按钮，灯箱支持拖动与缩放。之前试过横向滚动容器，读图要来回拖，观感比缩小更差，已撤掉。
4. **延迟渲染重试**：mermaid 会在字体就绪后二次渲染并替换整个 SVG，导致放大按钮和 viewBox 修正一起失效。改为观察 8 秒，发现 SVG 被替换就重新注入。

## 内容级第一批：横向流水线改纵向

这类图都是"一串节点排成一行"，横排自然宽 2000–3600px，即使 960px 栏宽也只能缩到 0.25–0.35。改成 `flowchart TB` 后变成竖条，宽度降到 250–1000px，能按接近原字号显示。

| 文章 | 图 | 原尺寸（宽×高） | 现尺寸（宽×高） |
| --- | --- | --- | --- |
| KMM 全景流程图 | 编译/运行时/工程化三段 | 3607×435 | 1001×1588 |
| Swift 宏 | 分类与 role | 3602×329 | 697×1750 |
| Instruments 详解 | 工具链 | 2434×78 | 260×958 |
| WebView 底层原理 | 渲染流水线 | 2621×170 | 350×1270 |
| iOS APM 指标体系 | 指标分层 | 2349×78 | 222×1118 |
| Bazel 方案 | 构建链路 | 1984×78 | 260×830 |
| KMP 跨平台 | 编译产物 | 2019×334 | 802×1182 |
| React Native | 运行时链路 | 2130×148 | 341×1052 |
| crash 治理 | 崩溃处理流程 | 2341×422 | 570×1435 |
| power 检测 | 耗电排查 | 2770×153 | 280×1710 |
| gitlab-kmp-build | CI 步骤 | 2374×78 | 260×958 |
| uhplayersdk tag 构建失败 | 排查步骤 | 2052×78 | 260×822 |
| Cocos 球场 part-four | 渲染链路 | 2824×386 | 874×1554 |
| 前端 Agent 面试 | 调度链路 | 2249×158 | 511×990 |

同步把 WebView 那篇正文里的"下图最左边"改成"最上方"，与改向后的图保持一致。

## 仍然偏小的图（缩放 < 0.5，共 27 张）

| 缩放 | 自然宽 | 图 |
| --- | --- | --- |
| 0.21 | 2424 | frontend/interview-experiences/experience-53/round-77 #0 |
| 0.21 | 2424 | frontend/interview-experiences/experience-25/round-27 #0、#1 |
| 0.28 | 3391 | ios-advanced/oop-pop-aop #4 |
| 0.30 | 3190 | ugreen-notes/gitlab-sast-arm64-runner #0 |
| 0.30 | 3178 | ios-performance/power-原理 #3 |
| 0.31 | 3057 | ios-cross-platform/动态化dsl #1 |
| 0.32 | 2985 | cocosengine-ios-rendering #0（sequenceDiagram，高 5214） |
| 0.34 | 2852 | KMM #5（sequenceDiagram） |
| 0.34 | 2848 | cocoapods-架构总览 #1（sequenceDiagram，高 3250） |
| 0.34 | 2808 | SnapKit源码导读 #2（sequenceDiagram） |
| 0.35 | 2714 | ios-basics/static关键字详解 #0 |

## 遗留与建议

- 剩余 27 张里，flowchart 类（oop-pop-aop、gitlab-sast、power-原理、动态化dsl、static关键字）还有重排空间；sequenceDiagram 类（cocos、cocoapods、SnapKit、KMM）宽高都在 3000 上下，调布局救不了，得按主题拆图。
- 移动端（< 900px）不滚动也不加宽，仍按比例缩小 + 放大按钮。
- 审计脚本 250ms 采样，个别页面延迟渲染会让测量略早；以页面稳定后的截图核对为准。
- 三张图在纯 mermaid 环境里因源码含 `&lt;` 实体解析失败（`Pods/&lt;name&gt;`），页面上由 Hugo 反转义后正常显示，不影响阅读。
