# LIM JSON-RPC 2.0

独立服务在 `127.0.0.1` 监听 HTTP，`POST /rpc` 接受 `application/json`。远程访问由同机 TLS 反向代理终止连接。代理向 LIM 转发带单一 `Content-Length` 的请求，配置连接数与请求速率限制。

服务使用 [JSON-RPC 2.0](https://www.jsonrpc.org/specification) 的请求和响应对象、关联 ID、通知与批处理。业务方法接受命名参数对象。常规响应使用 HTTP 200。合法通知执行操作但省略 RPC 响应，整批只有通知时返回 HTTP 204。批处理按提交次序执行，每次调用独立提交；凭据在批次开始时解析一次，因此不要把 logout 与依赖该凭据的后续调用放进同一批次。HTTP 层拒绝不支持的方法和内容类型。

## 启动

依赖与编译器要求见 [构建与测试](../README.md#构建与测试)。HTTP 由 LIM 的路由层和 Cinatra 提供，网络 I/O 使用 standalone Asio，JSON 使用 yyjson。OpenSSL 提供 CSPRNG、scrypt 密码哈希、令牌摘要、常量时间比较及 Base64 编解码。

```sh
xmake build lim-server
xmake run lim-server --config /absolute/path/lim.json
```

配置包含恢复代次、存储、管理凭据摘要及可选的静态设备列表。`devices` 可以为 `[]`，普通账号通过 `account.register` / `account.login` 创建并自动登记设备。生成静态令牌时使用 32 字节密码学随机量，编码为 64 位小写十六进制。`*_sha256` 是该 **ASCII 字符串**的 SHA-256，小写十六进制。用 `Authorization: Bearer <token>` 传令牌。静态令牌只用于操作员和受控集成；账号版使用数据库签发的短期访问令牌与轮换刷新令牌，服务端只保存摘要。设备 `credential` 是内部 UUID，与数据库绑定，轮换静态令牌时保留该 UUID。启动时登记配置中的设备，数据库中撤销的设备重启后仍保持撤销。

```json
{
  "port": 7400,
  "generation": "6dfda533-17f4-4f29-9146-835c283a0221",
  "storage": {"backend": "sqlite", "file": "lim.db"},
  "operator_token_sha256": "<64 位小写十六进制 SHA-256>",
  "devices": [
    {
      "account": "2dad3081-2e25-4936-88b6-c47b7349ef87",
      "device": "31359d56-2638-4bc3-9912-cf6433d8f7df",
      "credential": "4346410b-31c8-4e57-8804-f44836014fee",
      "token_sha256": "<设备令牌的 SHA-256>"
    }
  ]
}
```

SQLite 路径以配置文件所在目录为基准。PostgreSQL 改用 `{"backend":"postgresql"}`，并通过 `LIM_SERVER_PG` 提供 libpq 连接信息。正常重启提供同一恢复代次。端口可设为 `0` 让系统分配，实际端口出现在启动输出中。探针为 `GET /health/live` 和 `GET /health/ready`，后者检查数据库与恢复代次。

## 邮箱与 GitHub 登录配置

密码账号可以用用户名或登录邮箱进入。注册时可选填邮箱，已有账号可在「账号与设备 → 登录方式」中添加、更换或清空。邮箱大小写等价，仅账号本人可见。当前邮箱作为密码登录别名使用，暂未提供邮件验证或密码找回。

启用 GitHub 登录需要在 GitHub 注册 OAuth App，将回调地址设为 `https://你的域名/auth/github/callback`。在服务配置根对象加入以下字段，将客户端密钥通过环境变量 `LIM_GITHUB_CLIENT_SECRET` 提供给服务进程并重启。GitHub Enterprise Server 可额外配置 `github.origin` 为实例的 HTTPS 源地址。开发环境支持回环 HTTP 地址。[GitHub OAuth App 授权流程](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps)

```json
{
  "github": {
    "client_id": "你的 OAuth App Client ID",
    "public_origin": "https://你的域名"
  }
}
```

公开站点将 `/auth/github/callback` 交给前端 SPA，`/rpc` 和 `/v1/` 转发至同一 LIM 服务。浏览器使用单标签页的随机 `state` 和 PKCE S256，回调后向 `POST /v1/auth/github/exchange` 发送 JSON `{code, verifier}`。服务端通过 GitHub 的授权码交换和用户资料接口确认数字 ID，向浏览器返回五分钟有效的 LIM 一次性票据。GitHub 访问令牌仅用于这次身份查询。已有 LIM 账号从登录设置主动绑定。首次使用 GitHub 创建账号需选择可用的 LIM 用户名。未配置 OAuth App 时，密码与设备令牌登录照常可用。

## 通行密钥

在服务配置顶层设置 `"passkey_origin": "https://chat.example.com"`。浏览器须从这个源地址打开 Web 客户端，域名同时用作 WebAuthn RP ID。开发可用 `http://localhost:5173`。已有通行密钥绑定创建时的域名，迁移站点时需保留原域名供用户登录。

`auth.providers` 在启用后返回 `passkey_origin`。注册和登录使用同一组公共 JSON-RPC 接口，计入账号认证限流。

| 方法 | 参数 | 返回 |
| --- | --- | --- |
| `account.passkey.begin` | `operation` 为 `register` 或 `login` | 一次性 Base64URL `challenge` 和站点域名 `rp_id`。注册另返回 `user_id_base64` 和服务端分配的 `username` |
| `account.passkey.finish` | `operation`、`device_id`、`device_name`、`credential_id_base64`、`client_data_base64`、`authenticator_data_base64`。注册另传 `algorithm`，支持 ES256 和 RS256。登录另传 `signature_base64` 和 `user_id_base64` | 与密码登录相同的账号、设备和访问／刷新令牌 |

后缀 `_base64` 的字段使用标准 Base64。Web 注册使用可发现凭据、要求用户验证，采用 `attestation: "none"`，从浏览器响应读取 authenticator data 和算法。挑战在 180 秒内有效。通过验证后，服务端在同一事务中消费挑战并签发会话。注册同时创建账号和绑定凭据。新设备接收 MLS 消息仍需已登记设备授权。

## 调用

账号版客户端先调用公共方法完成注册或登录，用返回的 `access_token` 发起其余请求；访问令牌 15 分钟有效，`refresh_token` 30 天有效并在每次续期时轮换。`account.register`、`account.login` 和 `account.refresh` 不需要 Authorization 头。登录参数中的 `device_id` 是客户端持久保存的稳定 UUID；同账号、同设备 ID 重复登录不会生成第二台设备。除 `session.info`、公共账号方法和 `account.logout` 外，业务方法均要求 `generation`。UUID 使用带连字符的小写文本，序号为无前导零的十进制字符串。操作员令牌与静态设备令牌路径保留兼容，但不作为普通用户入口。

| 方法 | 凭据 | 业务参数与行为 |
| --- | --- | --- |
| `auth.providers` | 公共 | 返回邮箱能力和已启用的 GitHub 授权地址、Client ID、回调地址 |
| `account.password.prove` | 公共 | `username`（用户名或邮箱）、`password`，返回 `ticket`、规范用户名和 `handle` |
| `account.ticket.login` | 公共 | `ticket`、`device_id`、`device_name`。首次 GitHub 注册还需 `username`，用户名冲突后可在票据有效期内重选 |
| `account.logins` / `account.email.set` | 账号会话 | 读取私有登录方式，或用 `email` 更新密码账号的登录邮箱。空串移除邮箱 |
| `account.github.link` / `account.github.unlink` | 账号会话 | 用 GitHub 票据主动绑定，或解除绑定。仅有 GitHub 登录的账号保留唯一的登录方式 |
| `account.register` | 公共 | 可选 `email`， `username`、`password`、`display_name`、`device_id`、`device_name`；创建账号和登录会话 |
| `account.login` | 公共 | `username` 也接受登录邮箱。 `username`、`password`、`device_id`、`device_name`；复用现有设备或登记新设备 |
| `account.refresh` | 公共 | `refresh_token`；原子轮换访问和刷新令牌，旧刷新令牌立即失效 |
| `account.logout` | 账号访问令牌 | 无；吊销当前登录会话 |
| `account.search` | 设备 | `query` 为 1–48 个 UTF-8 字节，按完整用户名、用户名前缀、昵称包含匹配排序，最多返回 20 个账号。`%`、`_` 和反斜线按字面匹配 |
| `contact.list` | 设备 | 返回联系人列表（含 `remark`、`group_tag`、`starred`、`updated_at`） |
| `contact.add` / `contact.remove` | 设备 | `account_id`，直接添加或删除联系人（向后兼容） |
| `contact.update` | 设备 | `account_id` 及可选 `remark`、`group_tag`、`starred`；更新联系人元数据 |
| `contact.request.send` | 设备 | `account_id`、可选 `note`；发送好友申请（交叉申请自动通过），被拉黑时拒绝 |
| `contact.request.list` | 设备 | 返回 `incoming` 与 `outgoing` 好友申请列表 |
| `contact.request.respond` | 设备 | `request_id`、`action`（`accept` \| `reject`）；通过时双向写入联系人 |
| `contact.block` / `contact.unblock` / `contact.blocks` | 设备 | 拉黑/解除拉黑/查看黑名单；拉黑同步取消双方待处理申请并拦截私聊、发消息与语音通话 |
| `account.prefs.get` / `account.prefs.set` | 设备 | 读取/设置 `direct_policy`（`everyone` \| `contacts_only`）与 `call_policy`（`everyone` \| `contacts_only` \| `nobody`） |
| `conversation.start` | 设备 | `account_ids` 和可选群 `title`；创建去重 `host` 私聊或小群（受拉黑与 `direct_policy` 约束）；创建 `mls` 加密会话请用 `POST /v1/conversations` |
| `device.list` | 设备 | 无；列出当前账号的设备名称、时间和撤销状态 |
| `device.remove` | 设备 | `device_id`；撤销当前账号的一台设备及其登录会话，并冻结该设备参与的 MLS 会话（`rekey_required`） |
| `session.info` | 设备 | 无，返回 `generation`、`account`、`device`；账号会话另返回用户名和昵称 |
| `conversation.create` | 操作员 | `conversation_id`、`profile: "host"`，兼容旧宿主集成 |
| `conversation.set_member` | 操作员 | `conversation_id`、`device_id`、布尔值 `active`，兼容旧设备级成员 |
| `conversation.read` | 设备 | `conversation_id`、`through`，返回账号在会话中的 `read_seq`。重复或较旧的位置不会后退，超过高水位会返回参数错误 |
| `conversation.list` | 设备 | 返回账号已读序号 `read_seq`。 可选会话 UUID `after`，逐页返回成员可读下界、会话高水位、模式（`host`/`mls`）、MLS 元数据（`group_instance_id`/`epoch`/`rekey_required`）及成员列表 |
| `message.send` | 设备 | `conversation_id`、`client_message_id`、`content_type`、正文（受双向黑名单约束） |
| `conversation.events` | 设备 | `conversation_id`、排除下界 `after`、可选固定上界 `up_to`；事件包含 `account_id`、`username`、`display_name`、`type`、`profile`、`created_at` 及 MLS 字段 |
| `conversation.expire` | 操作员 | `conversation_id`、`through`，清理截至该序号的正文并保留幂等键 |
| `device.revoke` | 操作员 | `device_id`，撤销设备、移除设备级成员资格并冻结其参与的 MLS 会话 |

`account.register`、`account.login` 和 `account.password.prove` 的密码哈希与校验运行在独立双线程 `scrypt` CPU 池（`N=32768,r=8,p=1,maxmem=64MiB`，16 字节盐与 32 字节输出），禁止放入 JSON-RPC 批处理（否则返回 `-32600`），未知账号同样执行校验以消除计时侧信道。注册在单事务内原子创建账号、设备与登录会话。MLS 端到端加密路由、二进制收发、媒体上传/Range 下载与 WebSocket 推送见 [LIM v1 协议](protocol.md)。

```json
{"jsonrpc":"2.0","id":"send-1","method":"message.send","params":{
  "generation":"6dfda533-17f4-4f29-9146-835c283a0221",
  "conversation_id":"5d22b2aa-30bd-4f4c-bba5-1ae59a53cb7c",
  "client_message_id":"ae6b2cdb-e54b-4857-b0d0-f28b5f601ded",
  "content_type":"text/plain",
  "text":"你好"
}}
```

`text/plain` 和 `application/json` 在 `text` 中发送 UTF-8 正文。JSON 正文会校验语法，并逐字节保存输入。二进制使用 `application/octet-stream` 和标准 Base64 字段 `payload_base64`。补齐结果的 `events` 对所有类型都提供 `payload_base64` 以保留原始字节。大页可改用 [二进制 HTTP](protocol.md)，直接接收原始字节。同一个设备、会话和客户端键跨两个入口共享幂等回执。第一页取得的 `up_to` 可在后续请求中固定，使用上次 `next_after` 跟进。发送返回 `seq` 和 `replayed`，重试保留原消息键、内容类型和原文字节。

标准 JSON-RPC 错误码包含解析失败 `-32700`、无效请求 `-32600`、未知方法 `-32601`、无效参数 `-32602` 和内部错误 `-32603`。业务错误放在 `-32000` 至 `-32099`，结构化字段可提供 `data.name`、`data.retryable` 和 `data.sequence`。设备凭据与账号由服务端配置解析，提交和补齐的权限由数据库事务复查。

当前限制为 8 KiB 请求头、512 KiB HTTP 正文、16 个调用一批和 2 MiB RPC 响应。HTTP 连接超时回收慢请求，服务最多同时容纳四个入队或正在回包的 RPC/就绪检查。大页提前停止在可续读的游标处。服务收到 SIGINT/SIGTERM 时关闭连接，已提交的发送仍可用同键重试。

## JSON-RPC 与 gRPC 的数据开销

用相同的事件字段计算未压缩响应体。JSON-RPC 使用本页公开的补齐字段，Protobuf 使用 `uint64` 序号、两个 16 字节 ID、内容枚举和 `bytes` 正文，用 `protoc --encode` 实际编码后计入 gRPC 的 5 字节消息前缀。省略 HTTP 头与帧开销。

| 原始正文 | JSON-RPC | Protobuf＋gRPC 前缀 | 大小比 |
| ---: | ---: | ---: | ---: |
| 128 B | 431 B | 183 B | 2.36× |
| 1,024 B | 1,627 B | 1,079 B | 1.51× |
| 65,536 B | 87,643 B | 65,593 B | 1.34× |

小正文中，字段名、字符串 UUID 和请求关联信封的固定开销明显。大正文主要由 Base64 增加传输字节。gRPC 具备生成的强类型客户端、HTTP/2 多路复用和流式调用，适合二进制补齐与长期订阅。两条传输路线都受数据库提交和写事务竞争约束。表中只有编码体积，实际延迟、吞吐和 RSS 以同库、同数据、同连接复用条件的压测为准。 [Protobuf 编码](https://protobuf.dev/programming-guides/encoding/) · [gRPC HTTP/2 帧](https://github.com/grpc/grpc/blob/master/doc/PROTOCOL-HTTP2.md) · [gRPC 性能指南](https://grpc.io/docs/guides/performance/)

## gRPC

源码构建和容器默认启用原生 gRPC 与二进制 gRPC-Web。源码构建需提供 `grpc++ >= 1.51`、`protobuf >= 3.21`、zlib，以及与库版本对应的 `protoc` 和 `grpc_cpp_plugin`。Ubuntu 24.04 的系统包使用 libstdc++，LIM 构建使用 `--runtimes=stdc++_shared`。macOS 可用 Homebrew 提供的 gRPC。需要构建仅含旧传输的独立服务时使用 `--grpc_rpc=n`。

Web 通过现有 HTTP 端口访问 gRPC-Web。原生 gRPC 绑定 `127.0.0.1`，默认由系统分配空闲端口并在启动日志中输出。需要固定端口时，可在 `lim.json` 顶层设置 `"grpc_port": 7401`。跨主机调用原生 gRPC 时使用终止 TLS 的 HTTP/2 代理。仓库的 Caddy 和 Vite 已将 `/lim.rpc.v1.Chat/*` 转交原有 HTTP 端口。

- [lim_rpc.proto](../apps/server/grpc/lim_rpc.proto) 定义 `SendMessage`、`ReadEvents` 和 `ListConversations`。调用携带 `authorization: Bearer <token>`。UUID 使用 16 字节，序号用 `uint64` 承载 LIM 的非负 63 位序号。
- Web 请求目录后读取 `LIM-RPC-Transport: grpc-web`，支持该能力时切换三个 RPC。入口缺失时仍可使用 v1。鉴权、过期游标、代次错误会直接返回。跨协议重试使用相同 `client_message_id` 和原正文。
- Host 文本及 JSON 补齐页达到 4 KiB 时可协商 gzip。`lim-code`、`lim-retryable` 和 `lim-sequence` 在错误 trailers 中保留业务语义。账号、管理和 MLS 控制沿用 v1。
- 更新协议后可运行 `pnpm --dir web gen:rpc` 更新 Web 生成文件。用 `python3 -B tests/integration/run_grpc.py <server> --backend sqlite` 或 `--backend postgresql` 验证原生及 Web 入口，需要 `grpcurl`、`protoc` 和 Python `protobuf`。
