# 语音消息、语音通话与通讯录设计

本文档定义 LIM 后续交付的**语音消息增强**、**WebRTC 实时语音通话**与**完整通讯录**的前后端协议、存储契约及 Web UI 对齐方案。所有设计均遵循 LIM 的轻量内存边界（`lim-server` 不承载媒体转发与音视频转码）和默认 MLS 端到端加密信任模型。

---

## 1. 语音消息（Voice Message）

当前 Web 端已具备基础录音（`MediaRecorder`）、波形采样、媒体上传和气泡播放器雏形。后续对齐目标如下：

### 1.1 录制与封装规范

- **编码优先级**：浏览器录制按 `audio/ogg;codecs=opus` → `audio/webm;codecs=opus` → `audio/mp4;codecs=mp4a.40.2` → `audio/webm` 顺序协商；单条语音限制最长 **60 秒**、体积上限沿用 `kMediaMaxBytes`（实际 60s Opus 约 120–240 KiB，走单请求上传即可）。
- **跨浏览器播放兼容**：`lim-server` 不做服务端 FFmpeg 转码。事件元数据显式携带 `codec` 字段；当接收端浏览器原生 `<audio>` 不支持该封装（如 Safari 播放 WebM/Opus）时，由前端按需加载轻量 WASM 解码器（如 `ogg-opus-decoder` / `webm-opus`）在端侧解码为 PCM 播放，无法解码时展示明确降级提示与下载入口。
- **富消息载荷契约（`kind: "voice"`）**：

```json
{
  "v": 1,
  "lim_msg": true,
  "kind": "voice",
  "voice": {
    "mediaId": "01900000-0000-4000-8000-000000000101",
    "mime": "audio/webm;codecs=opus",
    "codec": "opus",
    "duration": 12.4,
    "waveform": [0.12, 0.34, 0.81, 0.55],
    "encryption": {
      "alg": "AES-256-GCM",
      "key_base64": "...",
      "iv_base64": "...",
      "sha256_hex": "..."
    }
  },
  "replyTo": { "seq": "41", "sender": "Alice", "preview": "…" },
  "ts": 1730000000000
}
```

- **MLS 加密语音附件**：
  - `host` 会话可继续直传明文语音（`encryption` 字段省略）；
  - `mls` 会话**禁止明文上传语音**：客户端先用随机 256 位密钥对音频字节执行 AEAD 加密并上传盲对象（`Content-Type: application/octet-stream`，不发送明文文件名），把 `encryption` 参数连同 `mediaId`、`duration`、`waveform` 写入 MLS 加密载荷内；播放前在前端解密校验 `sha256_hex` 再喂给播放器。

### 1.2 前端交互对齐

- **输入器（`Composer.tsx`）**：录音中显示实时波形与倒计时；支持**试听后再发**、**取消丢弃**，以及超过 60 秒自动截断停录。
- **气泡播放器（`MessageBubble.tsx`）**：
  - 支持 **1x / 1.5x / 2x 倍速切换**与波形拖动定位；
  - 本地 IndexedDB 记录单条语音的**已听标记**（`listened`），未听语音展示红点；
  - 同一会话连续多条未听语音支持**播完自动连播下一条**；同时全局仅允许一条语音处于播放态（播放新语音自动暂停旧语音，通话呼入时暂停所有语音）。

---

## 2. 语音通话（WebRTC Audio Call）

### 2.1 架构原则

1. **`lim-server` 只做轻量信令，绝不转发实时音频流**：严守守护进程 ≤ 32 MiB 稳态 RSS 预算。
2. **临时信令不污染有序事件日志**：呼叫、振铃、SDP/ICE 交换全部走 WebSocket (`lim.v1`) 临时帧（Ephemeral），不写入 `lim_event`。
3. **1v1 P2P 优先 + 可选外置 TURN**：1v1 语音通话走浏览器原生 WebRTC P2P（DTLS-SRTP）；NAT 穿透通过外置 `coturn` 等标准 STUN/TURN 服务完成，由 `lim-server` 签发短期受限凭据。小群（3–8 人）语音通话留作后续接入外部轻量 SFU。

### 2.2 ICE 配置接口

- `GET /v1/rtc/ice-servers`（需 `Authorization: Bearer <token>` + `LIM-Generation`）：
  - 服务配置支持可选 `rtc.stun_urls`、`rtc.turn_urls`、`rtc.turn_shared_secret`、`rtc.turn_ttl_seconds`（默认 600s）；
  - 使用 RFC 8489 / coturn 兼容的临时 HMAC-SHA1 凭据（`username = "<expiry>:<account_prefix>"`）签发短期 ICE 配置，返回：

```json
{
  "ice_servers": [
    { "urls": ["stun:stun.example.com:3478"] },
    { "urls": ["turn:turn.example.com:3478"], "username": "...", "credential": "..." }
  ],
  "ttl_seconds": 600
}
```

### 2.3 WebSocket (`lim.v1`) 临时信令帧

所有通话信令复用已认证的 `/v1/ws` 连接。服务端转发前校验发送方与目标方具备该 `conversation_id` 的有效成员资格且未被对方拉黑；单条信令帧上限 32 KiB，超频触发限流。

| `type` | 方向 | 关键字段 | 语义 |
| --- | --- | --- | --- |
| `call.invite` | 发起方 → 服务端 → 对端全部在线设备 | `call_id`, `conversation_id`, `media: "audio"`, `sdp`, `mls_epoch?` | 发起语音呼叫；服务端为 `call_id` 建立 45s 振铃超时状态 |
| `call.ringing` | 被叫设备 → 服务端 → 主叫设备 | `call_id`, `conversation_id`, `device_id` | 告知主叫对方设备已收到振铃 |
| `call.accept` | 被叫设备 → 服务端 → 主叫设备 | `call_id`, `conversation_id`, `sdp`, `device_id` | 接听并回传 SDP Answer；服务端同时向被叫同账号其余在线设备广播 `call.answered_elsewhere` |
| `call.answered_elsewhere` | 服务端 → 被叫其余设备 | `call_id`, `conversation_id`, `accepted_by_device` | 停止同账号其他设备的振铃 |
| `call.reject` | 被叫设备 → 服务端 → 主叫与同账号其余设备 | `call_id`, `conversation_id`, `reason` (`declined` \| `busy`) | 拒绝来电或占线 |
| `call.ice` | 双向转发（绑定到已确认对端设备或呼叫会话） | `call_id`, `conversation_id`, `candidate` | Trickle ICE 候选地址交换 |
| `call.hangup` | 任一方 → 服务端 → 对端 | `call_id`, `conversation_id`, `reason` (`normal` \| `cancel` \| `timeout` \| `failed`) | 挂断、取消呼叫或网络失败终止 |

- **服务端内存状态约束**：内存中仅维护活跃呼叫表（上限如 64 路并发呼叫，每路仅存 `call_id`、会话 ID、主/被叫设备与超时时间，不缓存 SDP/ICE 历史），超时自动清理。
- **MLS 端到端语音加密增强**：基础传输依赖 WebRTC DTLS-SRTP；在 `mls` 会话中，后续可通过 WebRTC Encoded Transform（Insertable Streams）从当前 MLS epoch 导出通话帧密钥（`MLS-Exporter("lim-call-media-v1", call_id, 32)`）对音频帧做二次加密，并借助 `call.invite` 中的 `mls_epoch` 绑定会话信任锚点。

### 2.4 通话记录持久化（`kind: "call_record"`）

通话结束（挂断、拒接、取消或 45 秒未接超时）后，由结束方（或主叫方在超时/取消时）向会话事件日志追加一条结构化消息，使历史记录与多端保持一致：

```json
{
  "v": 1,
  "lim_msg": true,
  "kind": "call_record",
  "call": {
    "callId": "01900000-0000-4000-8000-000000000201",
    "media": "audio",
    "outcome": "completed",
    "duration": 192
  },
  "ts": 1730000000000
}
```

`outcome` 取值为 `completed`（已通话）、`missed`（未接听）、`declined`（已拒接）、`canceled`（已取消）和 `failed`（未能接通）。对端振铃后手动拒接，由被叫保存「已拒接」。呼叫在振铃前被服务端结束时，由主叫保存「未能接通」，对方的隐私设置保持私密。

### 2.5 前端 UI 对齐

- **入口（`ChatHeader.tsx`）**：在 `direct` 会话头部右上角提供「语音通话」按钮（`system` / `self` 会话不显示；已被拉黑或未建立 WS 连接时禁用并提示原因）。
- **全局通话管理器（`web/src/chat/call.ts` + 悬浮通话条）**：
  - 独立于具体聊天路由挂载在工作区顶层，切换会话或浏览通讯录时通话不中断；
  - 来电时弹出统一振铃浮层（显示来电人、备注名、会话加密模式、接听/拒接按钮）；
  - 通话中支持**静音开关、输入/输出音频设备切换、通话计时、实时电平波形、折叠为顶部迷你条**。

---

## 3. 通讯录与社交关系（Contacts & Social Graph）

当前 `lim_contact(owner, contact, created_at)` 仅是单向收藏表，且任何人可直接拉陌生人建聊。后续升级为完整的通讯录与防骚扰体系：

### 3.1 数据模型扩展（Schema 增量）

1. **扩展 `lim_contact`**：
   - 新增 `remark TEXT NOT NULL DEFAULT ''`（备注名，最长 48 字节有效 UTF-8）；
   - 新增 `group_tag TEXT NOT NULL DEFAULT ''`（分组标签，最长 32 字节）；
   - 新增 `starred INTEGER NOT NULL DEFAULT 0 CHECK (starred IN (0, 1))`（星标置顶）；
   - 新增 `updated_at INTEGER NOT NULL DEFAULT 0`。
2. **新增 `lim_contact_request`（好友申请表）**：
   - `id BLOB PRIMARY KEY CHECK (length(id) = 16)`
   - `from_account BLOB NOT NULL REFERENCES lim_account(id)`
   - `to_account BLOB NOT NULL REFERENCES lim_account(id)`
   - `note TEXT NOT NULL DEFAULT ''`（验证附言，最长 160 字节）
   - `status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'rejected', 'canceled'))`
   - `created_at INTEGER NOT NULL`、`updated_at INTEGER NOT NULL`
   - 约束：同一对 `(from_account, to_account)` 仅允许存在一条 `pending` 申请。
3. **新增 `lim_block`（拉黑表）**：
   - `owner BLOB NOT NULL REFERENCES lim_account(id)`
   - `blocked BLOB NOT NULL REFERENCES lim_account(id)`
   - `created_at INTEGER NOT NULL`
   - `PRIMARY KEY (owner, blocked)`
4. **账号隐私偏好（扩展 `lim_account` 或独立 `lim_account_prefs`）**：
   - `direct_policy TEXT NOT NULL DEFAULT 'everyone' CHECK (direct_policy IN ('everyone', 'contacts_only'))`
   - `call_policy TEXT NOT NULL DEFAULT 'contacts_only' CHECK (call_policy IN ('everyone', 'contacts_only', 'nobody'))`

### 3.2 服务端接口与拦截规则

所有接口均走已认证会话（JSON-RPC 或对称 `/v1/contacts*` REST）：

| 方法 | 参数 | 行为 |
| --- | --- | --- |
| `contact.list` | `generation` | 返回完整通讯录（含 `remark`, `group_tag`, `starred`, `updated_at`） |
| `contact.update` | `generation`, `account_id`, `remark?`, `group_tag?`, `starred?` | 更新已有联系人的备注、分组与星标 |
| `contact.request.send` | `generation`, `account_id`, `note?` | 发起好友申请；被对方拉黑时拒绝（返回 `not_found_or_forbidden`）；若对方已向自己发过 `pending` 申请则直接互相接受成为双向联系人；推送 `catalog.changed` |
| `contact.request.list` | `generation` | 列出收到的与发出的好友申请 |
| `contact.request.respond` | `generation`, `request_id`, `action: "accept" \| "reject"` | 通过申请时在单事务内双向写入 `lim_contact` 并更新申请状态，向双方推 `catalog.changed` |
| `contact.block` / `contact.unblock` | `generation`, `account_id` | 加入/移出黑名单；拉黑同时取消双方待处理申请 |
| `contact.blocks` | `generation` | 列出当前账号黑名单 |
| `account.prefs.get` / `account.prefs.set` | `generation`, `direct_policy?`, `call_policy?` | 查询/更新隐私策略 |

- **服务端强制拦截点**：
  - `conversation.start` / `POST /v1/conversations`（私聊）：若目标方拉黑了发起方，或目标方设为 `contacts_only` 且发起方不在对方 `lim_contact` 中，直接拒绝；
  - `message.send` / `POST /v1/conversations/{id}/messages`（`direct` 私聊）：若对端已拉黑发送方，返回 `not_found_or_forbidden`；
  - `call.invite`（WS 信令）：校验拉黑表与对端 `call_policy`，不满足直接回复 `call.reject(reason: "declined")` 且不向被叫推送振铃。

### 3.3 前端 UI 对齐

- **导轨（`Rail.tsx`）**：保留「联系人」导航，角标改为优先提示**未处理的好友申请数**（无未处理申请时可选不显示红点或显示弱化总数）。
- **通讯录侧栏（`Sidebar.tsx`）**：
  - 顶部区域增加固定快捷入口：**「新的朋友（含待处理申请角标）」**、**「我的群聊」**、**「黑名单」**；
  - 联系人列表支持按「星标置顶 + 分组标签 / 名称首字母」分组展示，搜索同时匹配 `remark`（备注名）、`display_name` 和 `username`；
  - 全站会话列表、消息气泡、通话浮层中的对方显示名统一优先级：**备注名（`remark`） > 对方昵称（`display_name`） > `@username`**。
- **右侧通讯录名片页（主内容区新视图）**：
  - 在「联系人」视图下选中某个联系人时，右侧展示专属**联系人详情卡**：头像、主显示名、可内联编辑的备注名与分组标签、星标切换、共同群聊列表、**MLS 身份公钥指纹与核验状态（首次信任 / 已核验 / 身份变更）**；
  - 底部主操作栏：**发起加密私聊 / 语音通话 / 拉黑 / 删除联系人**；
  - 选中「新的朋友」时，右侧展示待处理好友申请列表与「同意 / 拒绝」操作。

---

## 4. 实施阶段与验收标准

| 阶段 | 交付内容 | 验收标准 |
| --- | --- | --- |
| **F1：通讯录关系与防骚扰** | Schema 迁移（扩展 `lim_contact` + `lim_contact_request` + `lim_block` + 隐私偏好）、服务端 RPC 与拦截逻辑、前端通讯录名片页/好友申请/备注名全站生效 | 双库集成测试覆盖申请/通过/拒绝/拉黑拦截私聊与发消息；前端可完成完整加好友、设备注、拉黑和解除拉黑闭环 |
| **F2：语音消息增强与加密附件** | 前端录音试听/取消/60s 上限、倍速/连播/已听红点、MLS 会话语音附件客户端 AEAD 加密与校验、跨端播放兜底 | MLS 会话抓包/查库确认语音 `lim_media_chunk` 为密文且无明文文件名；端到端录音、播放、连播与解密校验单测通过 |
| **F3：WebRTC 1v1 语音通话** | WS `lim.v1` `call.*` 临时信令转发与 45s 超时管理、`GET /v1/rtc/ice-servers`、前端 WebRTC 通话引擎与全局悬浮通话条、`call_record` 落盘 | 双浏览器端真实语音呼通、静音/挂断、多设备振铃 `answered_elsewhere`、拒接与拉黑拦截集成测试通过；确认服务端无音频流驻留且 RSS 无异常抬升 |
