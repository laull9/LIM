# TODO

## 总进度

- [x] 完成首版嵌入式聊天 demo
- [x] 发布独立 `lim-server`（含优化、WebSocket `lim.v1` 与 256 连接基准）
- [x] 交付 MLS 加密聊天与加密附件（服务端 Delivery Service + Web `ts-mls@1.6.4`）
- [x] 交付完整通讯录、语音消息增强与 WebRTC 1v1 语音通话（F1 / F2 / F3）
- [x] 交付图片缩略图、视频点击流播、分块续传、通话恢复及可配置的 gRPC 核心链路
- [ ] 完成公网弱网、强制 TURN、跨浏览器和启用 gRPC 的发布镜像验证
- [ ] 完成发布验证（Linux cgroup 压测、跨实现 MLS 互操作与第三方安全审查）

## 小进度

### 首版 demo

- [x] 接入 SQLite 和 PostgreSQL 的共同存储接口。
- [x] 提供 Alice、Bob 两个本地身份的初始化、发送和补齐命令。
- [x] 在双库验证跨进程补齐、原键重试与正文冲突。
- [x] 在 README 提供可直接运行的命令。

### 独立服务与发布

- [x] 实现服务入口、配置和设备认证。
- [x] 完成 JSON-RPC 2.0 会话管理、发送与补齐，双库运行端到端测试。
- [x] 接入 v1 二进制 HTTP 发送和事件补齐，验证与 JSON-RPC 共用幂等回执。
- [x] 支持按游标长轮询，验证成员移除、超时和在途请求关闭。
- [x] 复测两种后端的发送、空页补齐和二进制大页读取。
- [x] 验证 SQLite 备份和 PostgreSQL 转储的恢复代次切换、令牌轮换与历史保留。
- [x] 修复 Cinatra 连接关闭循环触发的 `read http header error: Bad file descriptor`。
- [x] 支持新账号默认「与自己对话」与「系统消息」、持久化联系人及分块媒体上传／Range 下载（双库 v3 schema）。
- [x] 实现鉴权后的 WebSocket 会话通知（`lim.v1`），验证重连、撤销断连与慢连接回收。
- [x] 选定 MLS 实现（`ts-mls@1.6.4`），实现服务端身份/KeyPackage/Welcome/Commit 与客户端密钥轮换、撤销冻结和离线恢复。
- [x] 验证 Linux xmake CI 的 Debug 和 Release 矩阵。
- [x] 实测 macOS arm64 256 在线 WebSocket 连接下的内存（21.1–24.1 MiB RSS）和延迟（P99 4.37–4.41 ms）；Linux 512 MiB cgroup 压测留待发布验证。

### Web 客户端

- [x] 接入登录邮箱和可选 GitHub 登录，提供明确的加好友、建群入口、跨设备阅读进度、本机聊天记录搜索与设备扫码授权。
- [x] 接入通行密钥免填注册和登录，换浏览器登录后沿用 MLS 设备扫码授权。

- [x] 按潮汐主题重做界面：导轨、会话目录、消息区、输入器、信息面板与涨潮／退潮外观。
- [x] 界面全部对接真实 `conversation.list`、二进制事件页、WebSocket `lim.v1`、长轮询降级与待发队列。
- [x] 用两个标签页接入 Alice／Bob 设备，验证双向实时收发与窄屏布局。
- [x] 完善联系人、与自己对话、系统消息、真实语音录制、照片／视频／文件收发、引用回复、表态、投票、代码与位置卡片。
- [x] 浏览器端实现 MLS 状态持久化、密文收发、三种身份信任状态核验与 AES-256-GCM 加密附件。

### 语音消息、语音通话与通讯录（见 `docs/voice-and-contacts.md`）

- [x] 升级通讯录：好友申请流、备注名／分组／星标、拉黑与私聊／通话拦截、前端联系人名片页（Schema v5）。
- [x] 增强语音消息：试听与取消、60s 上限、倍速／已听红点／自动连播、端侧解码兜底及 MLS 加密语音附件。
- [x] 实现 WebRTC 1v1 语音通话：WS `call.*` 临时信令、多设备停振、`GET /v1/rtc/ice-servers`、悬浮通话条与 `call_record` 记录。

### 通话、传输与媒体优化（见 [路线图](docs/roadmap.md#通话传输与媒体优化)）

- [x] 接入压缩缩略图和原图引用、共享字节预算缓存与同页分块续传。
- [x] 接入 Host 与 MLS 视频点击流播、按区间读取、取消和旧格式读取。
- [x] 并行准备 WebRTC，缓存有效 ICE 配置，支持信令重连与 ICE restart。
- [x] 接入 Native gRPC、Web 二进制 unary 和 Host 补齐页 gzip，同日志对照 v1。
- [ ] 实测 TURN UDP/TCP/TLS、切网、媒体抢带宽和播放首帧，完成 Linux 发行包验证后决定默认迁移比例。
