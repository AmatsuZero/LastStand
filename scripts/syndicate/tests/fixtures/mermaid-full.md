```mermaid
flowchart TD
    H["宿主 App／文本框"] <-->|UIKit 输入界面| U["键盘扩展／WebKit UI Process"]
    U <-->|WebKit IPC：页面、策略、事件| W["WebContent Process／DOM 与 JavaScript"]
    W <-->|资源请求| N["Network Process／网络与存储"]
    U -.-> G["GPU Process／图形及部分媒体工作"]
    W -.-> G
    G -.-> S["系统媒体服务／设备与会话"]
    S --- M["麦克风"]
```
