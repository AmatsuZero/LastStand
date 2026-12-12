# CocosTennis 视频项目

这是为人工审阅和制作准备的三集分镜初稿，内容来源是用户选定的 CocosTennis Part 1–6。当前交付包含项目配置、scene manifest 和待制作素材登记；没有生成 PPTX、PNG、旁白、音频或视频文件。

## 分集结构

- `episode-01.json`：Part 1–2，从项目目标、选型到球场和角色资产准备。
- `episode-02.json`：Part 3–4，从网球比赛事件到导演脚本与线上解说服务。
- `episode-03.json`：Part 5–6，从客户端事件编排到渲染和性能优化。

每集目前有 5 个场景，每个场景 60 秒，默认竖屏 1080 × 1920。时长与画面是审阅用初稿，可以在编辑 manifest 时调整。分镜按「从 0 到 1 搭建复杂工程」的讲解顺序组织，不代表项目原文之外的交付事实。

## 制作与校验

1. 先阅读六篇文章，再编辑 `episodes/episode-01.json` 至 `episode-03.json` 中的目的、屏幕文字、旁白、字幕和画面说明。
2. 每个事实场景的 `sourceRefs` 应指向该集已列出的文章路径、真实标题/章节锚点，并逐字摘录支撑该场景的原文。文章发生变化后，更新 `sourceSha256`。
3. 按 scene 的 `slideIndex` 在人工制作的 PPTX 中排列页面。导出 PNG 后，记录 PPTX 修订哈希以及每张 PNG 的哈希和字节数；PPTX 变化时，旧页面导出不可继续作为该版本素材。
4. 把 PPTX 与图片导出放在 `.cache/video-studio/cocostennis/<episode-id>/`，更新 `assets.json` 的元数据，确认真实文件后才把状态从 `planned` 改为 `ready`。
5. 运行校验并由制作人审片：

   ```sh
   ./node_modules/.bin/video-studio project validate cocostennis
   npm test --workspace laststand-video-studio
   ```

项目校验通过表示结构、来源与清单可以核对，不表示内容已经通过人工审片。

## 素材和版本规则

`assets.json` 当前登记 3 个 PPTX 和 15 个 PNG，共 18 项，全部为 `planned`；路径位于 `.cache/`，哈希、文件大小和 Drive ID 留空，因为文件尚未制作或同步。请勿填写估算值。

媒体文件不进入 Git，也不使用 Git LFS。Git 只保存制作稿和经过验证的轻量元数据；之后若接入云盘，通过 `driveFileId` 记录真实对象并在显式同步任务中维护。当前核心版本不提供云盘同步、TTS、视频渲染或平台投稿功能。制作仍由人工挑选文章、制作分镜并审片。
