# Video Studio 的 Google Drive 接入决定

2026-12-14 核对。项目要求 Node ≥22.16.0。固定使用 [googleapis 191.0.0](https://www.npmjs.com/package/googleapis/v/191.0.0)（npm engines 要求 ≥22）和 Drive v3。使用 SDK 处理 OAuth、文件夹、查询和下载，分块请求通过同一个 OAuth 客户端发出，按 Drive 返回的范围自行控制恢复。

## 个人账号配置

按 [Node.js quickstart](https://developers.google.com/workspace/drive/api/quickstart/nodejs) 启用 Drive API，配置 OAuth 同意屏幕。如应用还在测试，添加自己的账号作为测试用户。创建 Desktop app 类型的客户端，下载 JSON 到仓库外的 `~/.config/laststand-video-studio/client.json`，限制为本人可读。只读取 `installed.client_id` 和 `installed.client_secret`。换机时使用同一应用和账号。

只请求 [drive.file](https://developers.google.com/workspace/drive/api/guides/api-specific-auth)。执行 `drive auth` 时开启 [桌面应用回环授权](https://developers.google.com/identity/protocols/oauth2/native-app)，使用随机端口、state 和 PKCE，刷新令牌由 macOS 登录钥匙串保管。拒绝授权或返回不同范围均终止。

## 文件与恢复

- 用应用标记和父目录限定[文件查询](https://developers.google.com/workspace/drive/api/guides/search-files)。[私有属性](https://developers.google.com/workspace/drive/api/guides/properties)每项键值合计不超过 124 字节，分别写入 assetKey 和 sha256。出现歧义时停止。
- 按[可续传上传协议](https://developers.google.com/workspace/drive/api/guides/manage-uploads)从初始化响应的 Location 获取会话地址，有效期约一周。分块大小为 256 KiB 的整数倍，最后一块可缩短。断线后用空 PUT 查询进度。308 取 Range 末字节加一，缺失时从零开始。200 或 201 表示完成。会话失效先重查同一 key，确认尚无成品再新建。禁用传输层自动重放分块，限制 401 刷新及限流、服务错误的重试次数。
- [下载](https://developers.google.com/workspace/drive/api/guides/manage-downloads)限可下载的二进制文件，使用 alt=media。显式请求 [File 元数据](https://developers.google.com/workspace/drive/api/reference/rest/v3/files)中的大小、SHA-256 和 MD5。优先比对 SHA-256，缺失时比对本地算出的 MD5。两者都没有时拒绝登记。恢复文件还须独立通过 Git 清单中的 SHA-256 校验。
