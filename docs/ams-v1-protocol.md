# AMS v1：AllBot 统一消息协议

## 0. 一句话

平台报文经适配器变成 AMS Message，页面和机器人只看 AMS；页面发出的 AMS Outgoing 再经适配器翻回平台报文。**适配器是唯一知道平台字段长什么样的一层。**

```text
平台报文 ──toUnified()──► AMS Message ──► 去重 / 入库 / 总线 ──► 页面（AMS 固定格式）
平台 API ◄─toPlatform()── AMS Outgoing ◄── 页面 / 机器人 / CLI（AMS 固定格式）
```

---

## 1. 范围

### 1.1 本文规定什么

1. 统一消息对象（入站与出站共享内容模型）。
2. 消息段、媒体引用、回复、提及、扩展位。
3. 会话标识与 ID 分层。
4. 适配器契约：`toUnified` / `toPlatform` / 能力声明。
5. 能力、降级与转换审计。
6. 错误模型与重试分类。
7. 页面绑定：HTTP JSON + SSE 的固定格式。
8. 自环防护与方向判定。
9. 版本与兼容规则、conformance 要求。

### 1.2 本文不规定什么

- 平台凭据如何保存（属于部署与安全决策）。
- 机器人推理、提示词、知识库。
- 计费、组织管理。
- 富媒体转码、卡片布局的像素级还原。
- 平台没有的能力（协议不创造能力）。

### 1.3 与现有代码的关系

当前 core 的消息模型是 legacy 薄模型：`platform / channel / way / accountId / messageType / sessionId / sessionKey / messageId / sender / messageStr / segments / media / timestamp / raw`。AMS 是它的**超集与规范化目标**，迁移路径见 §21。

---

## 2. 术语

| 术语 | 含义 |
|---|---|
| Provider | 一类渠道协议实现，例如 `feishu`、`onebot`、`xianyu` |
| Connection | 一个 provider 与一个真实平台账号的绑定，例如「用户 A 的飞书自建应用」 |
| Conversation | connection 下的一个私聊、群聊或线程 |
| Message | 一条已规范化的消息，有方向、发送者、段数组 |
| Segment | 消息内容的一个有序单元，带 `type` |
| MediaRef | 媒体引用对象，描述一份图片/视频/音频/文件 |
| Extension | 协议未规定、由渠道自描述的附加字段 |
| Capability | 某个 connection / conversation 实际支持的动作与内容类型 |
| Command | 一次出站发送请求及其状态机 |
| Transformation | 一次显式降级或字段改写的审计记录 |

---

## 3. 设计原则（ADR）

| # | 决定 | 理由 |
|---|---|---|
| D1 | 内容用**有序段数组**，每个段是 tagged union | 一类型一消息只是投影，会丢图文混排与 @ 位置 |
| D2 | 段类型是**小闭集**（13 个） | 平台专属内容放 `custom`，不无限扩张 |
| D3 | `message.text` 是**确定性摘要**，不是事实源 | 搜索、通知、日志、无富媒体客户端需要；不能反推富媒体 |
| D4 | 媒体统一为 **MediaRef** | URL / media_id / base64 / 上传托管只是来源不同 |
| D5 | 会话身份是**结构化自然键**，不是单个 peer id | 同一 ID 在私聊/群聊/不同账号下含义不同 |
| D6 | ID 分层：平台 ID、内部 ID、事件 ID、幂等键、去重键 | 任何一层都不足以单独承担全部职责 |
| D7 | **能力优先于平台推断** | 版本不代表账号权限；发送前必须再查 |
| D8 | 出站默认 `reject`，降级必须显式且留痕 | 静默改写会让用户以为发出去了 |
| D9 | 入站宽容、出站严格 | 未知入站段转 `unsupported`；未知出站段拒绝 |
| D10 | **扩展必须自描述** | 抖音卡片这类平台内容能进来，但必须写清是什么 |
| D11 | `raw` 不进公共对象 | 降低凭据泄漏与提示污染；诊断走 `rawRef` |
| D12 | AMS 与传输解耦 | HTTP/SSE 只是绑定；对象结构不依赖传输 |

---

## 4. 标识与会话

### 4.1 ID 规则

- 公共边界上已有的 ID 都是**非空字符串**。平台尚未分配消息 ID 时，带 `commandId` 的本地出站消息以 `nativeId: null` 表达。
- 64 位整数平台 ID 必须无损转字符串，禁止先经过 JS `Number`。
- 内部 ID 使用 `crypto.randomUUID()`，前缀只为可读性：`conn_` / `conv_` / `msg_` / `evt_` / `cmd_` / `sub_` / `app_` / `raw_`。
- 消费者不得解析内部 ID 的格式。

### 4.2 自然键

```text
connection   = (tenantId, providerId, accountId)
conversation = (tenantId, connectionId, kind, nativeConversationId, threadId)
message      = (conversationId, nativeMessageId)
event        = (source, eventId)
command      = (tenantId, botAppId, idempotencyKey)
```

- 数据库必须用复合唯一约束落实，不能只靠内存 Map。
- `threadId` 无值时为 `null`，不能省略成 `undefined` 或空串。

### 4.3 去重键

```text
dedupKey = connectionId | conversationId | nativeMessageId
```

- 平台入站草稿缺少原生消息 ID 时拒收并计数。已受理的本地出站消息由 `commandId` 关联，获得可信的原生消息 ID 后再补齐。
- 平台事件有独立 `eventId` 时，另用 `(source, eventId)` 做事件级去重。
- catbus 断线重连可能重复推送同一 `Message.id`，必须依赖持久化去重，不能依赖进程内集合。

### 4.4 legacy `sessionKey` 的处理

现有 `sessionKey = channel:messageType:sessionId` **不含账号**，不能作为持久化主键。

迁移规则：

1. 内部消息新增 `connectionId` 与 `conversation` 结构；
2. 由自然键解析或创建稳定的 `conversationId`；
3. 页面与机器人只使用 `conversationId`；
4. legacy `sessionKey` 保留给 CLI 展示，标记 deprecated；
5. 禁止新代码用 `sessionKey` 做唯一键或路由键。

---

## 5. 消息对象

### 5.1 形状

```json
{
  "protocolVersion": "1.0",
  "messageId": "msg_01J...",
  "nativeId": "99881",
  "direction": "inbound",
  "connectionId": "conn_01J...",
  "conversation": {
    "conversationId": "conv_01J...",
    "kind": "dm",
    "nativeId": "123456789",
    "threadId": null,
    "title": "张三"
  },
  "sender": {
    "senderId": "contact_01J...",
    "nativeId": "123456789",
    "name": "张三",
    "isSelf": false,
    "type": "user"
  },
  "segments": [
    { "type": "text", "text": "你好" }
  ],
  "text": "你好",
  "replyTo": null,
  "occurredAt": "2026-11-13T10:00:00.000Z",
  "receivedAt": "2026-11-13T10:00:00.120Z",
  "editedAt": null,
  "extensions": {},
  "rawRef": null
}
```

### 5.2 字段规则

| 字段 | 必填 | 规则 |
|---|---|---|
| `protocolVersion` | 是 | 固定 `"1.0"`；版本策略见 §19 |
| `messageId` | 是 | AllBot 内部 ID，重投保持不变 |
| `nativeId` | 是 | 平台消息 ID。仅带 `commandId` 的本地出站消息可为 `null` |
| `commandId` | 条件必填 | 本地发送意图 ID。待发送和发送完成后沿用同一个命令关联 |
| `direction` | 是 | `inbound` / `outbound` / `system` / `unknown` |
| `connectionId` | 是 | 账号连接 ID |
| `conversation.kind` | 是 | `dm` / `group`（频道/子频道也用 `group` + `threadId` 表达） |
| `conversation.nativeId` | 是 | 平台会话 ID |
| `conversation.threadId` | 是 | 无则 `null` |
| `sender.senderId` | 是 | AllBot 侧稳定 ID；无平台 ID 时由 `(connectionId, nativeId)` 派生 |
| `sender.nativeId` | 否 | 平台发送者 ID；`system` 消息可为 `null` |
| `sender.isSelf` | 是 | 是否当前账号自己发出；能判定就必须显式给 |
| `segments` | 是 | 非空数组；未知段转 `unsupported` |
| `text` | 是 | 由 `segments` 确定性生成，可为空串 |
| `replyTo` | 否 | 消息上的回复/引用字段值，见 §8；不放进 `segments` 数组，也不是独立消息 |
| `occurredAt` | 否 | 平台声称时间，RFC3339 UTC 毫秒；不可信时省略 |
| `receivedAt` | 是 | AllBot 接收时间，RFC3339 UTC 毫秒 |
| `extensions` | 否 | 自描述扩展，见 §9 |
| `rawRef` | 否 | 审计引用；原文不进公共对象 |
| `delivery` | 否 | 本地出站的队列状态快照。`delivery.status` 使用命令状态，`submitted` 表示平台接受 |

### 5.3 `text` 的生成规则

按段顺序拼接：

| 段 | 文本贡献 |
|---|---|
| `text` | 原样 |
| `mention` | `@` + `name`（无 name 用 `userId`）；`kind=channel` 时 `#` + `name` |
| `mention_all` | `@所有人` |
| `image` | `[图片]` |
| `video` | `[视频]` |
| `audio` | `[语音]`（`music` 用 `[音乐]`） |
| `file` | `[文件: <filename>]` |
| `sticker` | `[表情]` 或 `alt` |
| `location` | `[位置: <title 或 经纬度>]` |
| `link` | `title` 或 `url` |
| `card` | `fallbackText` |
| `custom` | `fallbackText` |
| `unsupported` | `summary` |

规则：

- 同一个生成函数必须被所有 provider、store、页面共用，不能各自实现。
- `text` 不允许包含平台原始 JSON 或 HTML。
- 消费者不得用 `text` 重建富媒体。

---

## 6. 消息段

### 6.1 通用形状

```json
{
  "type": "image",
  "id": "seg_01J...",
  "media": { "...": "MediaRef" },
  "alt": "订单截图",
  "extensions": {}
}
```

- `type` 必填；其余字段按类型定义。
- `id` 可选，段级稳定标识，只用于降级记录与编辑定位，不参与平台映射。
- 段字段**直接放在段上**，不套 `data`。映射到 OneBot 时由 provider 包装成 `{ type, data }`。
- 未知字段：消费者必须忽略，不得报错。
- 未知 `type`：入站转 `unsupported`；出站拒绝。
- 入站 `text` 的正文为字符串时，`plain` 与 `markdown` 原样接受，未知 `format` 归一化为 `plain` 并保留正文。入站自发回显同样适用。主动出站只接受已声明的格式。

### 6.2 段类型表

| # | 类型 | 字段 | 说明 |
|---|---|---|---|
| 1 | `text` | `text`；`format`=`plain`\|`markdown` | 默认 `plain`；Markdown 只承诺平台子集 |
| 2 | `mention` | `kind?`=`user`\|`role`\|`channel`；`userId?`；`nativeId?`；`name?` | `kind` 省略等价 `user`；`userId` / `nativeId` / `name` 至少一个 |
| 3 | `mention_all` | `scope?`=`all`\|`here` | 省略等价 `all`（@所有人）；`here` 表示 @在线成员 |
| 4 | `image` | `media`；`alt?`；`caption?` | `media.width`/`height` 必填 |
| 5 | `video` | `media`；`caption?`；`durationMs?` | `media.width`/`height` 必填 |
| 6 | `audio` | `media`；`audioKind`=`voice`\|`music`；`title?`；`durationMs?` | 默认 `voice` |
| 7 | `file` | `media`；`filename?`；`caption?` | `media.filename` 或段上 `filename` 至少一个 |
| 8 | `sticker` | `kind`=`face`\|`sticker`\|`emoji`；`id?`；`media?`；`alt?` | OneBot `face`、Telegram sticker |
| 9 | `location` | `latitude`；`longitude`；`title?`；`address?` | 经纬度为 number |
| 10 | `link` | `url`；`title?`；`description?`；`thumbnail?` | `thumbnail` 是 MediaRef |
| 11 | `card` | `title?`；`subtitle?`；`theme?`；`blocks[]`；`actions?`；`fallbackText` | `fallbackText` 必填 |
| 12 | `custom` | `platform`；`schema`；`description`；`payload`；`fallbackText`；`visibility?` | 平台专属内容段，见 §9.3 |
| 13 | `unsupported` | `nativeType`；`summary`；`rawRef?` | **只允许入站** |

### 6.3 `card.blocks` 的受控子集

```json
{
  "type": "card",
  "title": "订单通知",
  "subtitle": "订单 #123",
  "theme": "default",
  "blocks": [
    { "type": "text", "text": "您的订单已发货", "format": "plain" },
    { "type": "fields", "fields": [{ "label": "运单号", "value": "SF123" }] },
    { "type": "image", "media": { "...": "MediaRef" }, "alt": "商品图" },
    { "type": "divider" },
    { "type": "link", "url": "https://example.com/order/123", "title": "查看订单" }
  ],
  "actions": [
    { "id": "ack", "label": "知道了", "style": "primary", "value": "ack:123" },
    { "id": "open", "label": "打开", "style": "default", "url": "https://example.com/order/123" }
  ],
  "fallbackText": "您的订单已发货，运单号 SF123。查看：https://example.com/order/123"
}
```

- `blocks` 只允许 `text` / `fields` / `image` / `divider` / `link` 五种。
- 不支持卡片的平台：发送 `fallbackText`。
- 只支持按钮的平台：发送 `fallbackText` + `actions`。
- **不承诺**跨平台的布局、表格、轮播、颜色还原。

### 6.4 `custom` 段

用于「我们的段模型装不下、但平台确实有」的内容，例如抖音商品卡片、QQ ark、飞书 interactive 卡片。

```json
{
  "type": "custom",
  "platform": "douyin",
  "schema": "douyin.productCard.v1",
  "description": "抖音商品卡片：商品 ID、标题、价格、封面图、跳转链接",
  "payload": {
    "productId": "3600123456",
    "title": "夏季连衣裙",
    "price": "99.00",
    "cover": "https://example.com/cover.jpg",
    "jumpUrl": "https://haohuo.jinritemai.com/..."
  },
  "fallbackText": "商品：夏季连衣裙 ￥99 https://haohuo.jinritemeng.com/...",
  "visibility": "public"
}
```

规则：

1. `platform`、`schema`、`description`、`fallbackText` **必填**。
2. `description` 必须用中文写清这个字段是什么、包含哪些信息，不能写「额外信息」「其他字段」。
3. `schema` 命名 `<platform>.<name>.v<major>`；同一平台同一语义变更必须升 major。
4. `payload` 是自由 JSON，单段 ≤ 32 KiB。
5. 原样发送要求目标声明支持 `custom` 段、平台标识相同且 `capabilities.custom` 含完整 schema。其他情况按 §12 的 `fallbackPolicy` 处理。
6. `visibility`：`public`（可展示/可降级）或 `private`（只允许在原 connection 内展示，不参与跨平台转发）。
7. `payload` 不得包含凭据、Cookie、token、带签名的临时 URL；这类内容只能进 `rawRef`。

---

## 7. 媒体引用（MediaRef）

### 7.1 形状

```json
{
  "kind": "native",
  "native": {
    "platform": "feishu",
    "connectionId": "conn_01J...",
    "id": "img_v3_xxx",
    "expiresAt": "2026-11-16T10:00:00.000Z"
  },
  "mime": "image/jpeg",
  "size": 245760,
  "width": 1280,
  "height": 720,
  "durationMs": null,
  "sha256": "9f2c...",
  "filename": "photo.jpg",
  "expiresAt": "2026-11-16T10:00:00.000Z",
  "thumbnail": {
    "kind": "url",
    "url": "https://example.com/photo-thumb.jpg",
    "mime": "image/jpeg",
    "size": 8192,
    "width": 320,
    "height": 180
  }
}
```

### 7.2 `kind` 与唯一来源

| `kind` | 唯一来源字段 | 适用 |
|---|---|---|
| `url` | `url` | 公网 http(s) URL；可能过期、可能防盗链 |
| `native` | `native` | 平台素材 ID；必须带 `connectionId` |
| `uploadId` | `uploadId` | AllBot 托管的上传，发送时再转平台素材 |
| `data` | `data` | base64；仅小文件，≤ 256 KiB |

### 7.3 强制规则

1. `kind` 与**恰好一个**来源字段必填，禁止同时给两个来源。
2. **入站宽松、出站严格**：入站允许 `mime` / `size` / 宽高 / 时长 / 文件名缺失（OneBot、企微、钉钉等平台常常不给）；**出站必须完整**，发送前不知道就探测，探测失败则拒绝。
3. 出站时 `image` / `video` 必须有 `width`、`height`；`audio` / `video` 必须有 `durationMs`；`file` 必须有 `filename`。入站缺失时保留字段为空，不臆造。
4. `native` 必须带 `connectionId`；**禁止把 A 账号的 native 引用发给 B 账号**。
5. `native` 与临时 `url` 必须带 `expiresAt`；过期后 provider 必须重新上传或拒绝。
6. AllBot 落盘/缓存时必须补 `sha256`。
7. 公共协议**禁止** `file://`、本地绝对路径、内网地址。
8. `url` 下载必须限制协议、目标地址、大小、MIME 与重定向次数（防 SSRF）。

### 7.4 provider 解析顺序

1. 同一 connection 的 `native` 且未过期 → 直接复用；
2. `uploadId` → 从 AllBot 托管存储转平台素材；
3. `url` → 按平台能力直接传 URL，或先下载再上传；
4. `data` → 解码后上传；
5. 都不满足 → 返回 `MEDIA_UNRESOLVED`，按 `fallbackPolicy` 处理。

### 7.5 格式与转码

AMS 本身不限制媒体格式：`mime` 是自由字符串，PNG（`image/png`）、MP4（`video/mp4`）、MP3（`audio/mpeg`）都能表达。**能不能发出去取决于目标平台的白名单**（逐渠道见[映射表 §5.1](ams-v1-channel-mapping.md#51-媒体格式白名单)）。

规则：

1. `mime` 必须与真实内容一致；声明 `image/png` 实际却是 JPEG，属于接入方错误。
2. **AMS v1 不做自动转码。** 目标平台不接受该 MIME ⇒ `UNSUPPORTED_CAPABILITY`；`fallbackPolicy=text` 时降为 `[图片]`/`[视频]`/`[语音]`/`[文件]`。
3. 同一媒体大类内的容器转换（例如 MP3 → AMR、MP4 → GIF）属于**未来转码服务**，不在 v1；不要由 provider 私自转换。
4. `audio` 与 `file` 语义不同：需要内联播放用 `audio`，只需要把文件传过去用 `file`。平台不支持 `audio` 时，调用方可以显式改发 `file` 段，但这不是协议的自动降级。
5. 常见 MIME：`image/png`、`image/jpeg`、`image/gif`、`image/webp`、`video/mp4`、`audio/mpeg`（MP3）、`audio/amr`、`audio/ogg`（OPUS）、`application/pdf`。
6. 平台对单文件大小、时长、分辨率另有上限，见映射表；超限按 `INVALID_REQUEST` 拒绝，不做静默裁剪。

---

## 8. 回复、提及与线程

### 8.1 `replyTo` 是消息上的字段

`replyTo` 描述两条消息之间的关系，是 Message（以及 Outgoing）上的一个字段，值是引用对象；它不是一个独立的消息、独立的 JSON 文档，也不是 `segments` 里的一种段。

```json
{
  "replyTo": {
    "messageId": "msg_01H...",
    "nativeMessageId": "99880",
    "mode": "quote",
    "fallbackText": "> 上一张订单截图"
  }
}
```

| `mode` | 含义 | 平台例子 |
|---|---|---|
| `quote` | 引用某条消息 | OneBot `reply` 段、飞书 `parent_id` |
| `thread` | 线程回复 | 飞书 `root_id`、Matrix relation |
| `passive` | 被动回复窗口内回复 | QQ `msg_id`、公众号 5 秒被动回复 |

规则：

- `replyTo` 不进段数组；从 OneBot `reply` 段提升而来，映射回去时再生成段。
- 入站映射时内部 `messageId` 尚不存在：provider 可把平台消息 ID 暂填 `messageId` 以通过 schema，但**必须同时给出 `nativeMessageId`**；出站以 `nativeMessageId` 为准。平台只给引用内容、不给 ID 时（如微信引用），用 `custom` 自描述段，不伪造 `replyTo`。
- 出站前必须查目标 `capabilities.reply`：声明支持该 `mode` 才原样发送；未声明或未支持时按 `fallbackPolicy` 处理——`reject` 返回 `UNSUPPORTED_CAPABILITY`，`text` 把 `fallbackText` 作为 `text` 段前缀并记录 transformation，`drop` 省略并记录。provider 不得静默丢弃 `replyTo`。
- `passive` 有平台时间窗口，`expiresAt` 必须由 provider 给出；已知窗口过期返回 `REPLY_CONTEXT_EXPIRED`。
- 带版本的标准请求以内部 `replyTo.messageId` 定位同一会话的引用目标，同时提供的 `nativeMessageId` 须与原生目标一致。原生引用无法解析时按显式降级策略处理。引用摘要只从允许公开的消息段生成。
- 旧 Web 的无版本、无显式降级策略请求可继续使用已声明的 `*.quote.v1` 结构化引用。显式 `custom` 引用段沿用普通段能力校验。

### 8.2 提及

- 行内 `mention` 段保留位置；不额外维护顶层 `mentions[]`。
- 平台用占位符（飞书 `@_user_1`）或偏移（Telegram UTF-16）时，由 provider 负责换算。
- 平台不支持 @ ⇒ 降级为 `@name` 文本或丢弃该段，必须记录 transformation。

---

## 9. 扩展机制（协议未规定字段的入口）

> 目标：平台特有内容（如抖音卡片）能进我们的协议，但**必须写清楚这个字段是什么**；core 不解释，页面可展示，跨平台默认不转发。

### 9.1 两个入口

| 入口 | 用途 | 是否参与段顺序 |
|---|---|---|
| `custom` 段 | 有内容、需要按位置渲染的平台块（卡片、ark、interactive） | 是 |
| `extensions` 对象 | 消息级或段级的附加元数据，不影响正文渲染 | 否 |

### 9.2 `extensions` 形状

```json
{
  "extensions": {
    "douyin.card": {
      "description": "抖音商品卡片：商品 ID、标题、价格、封面图、跳转链接",
      "schema": "douyin.card.v1",
      "docUrl": "https://example.com/docs/douyin-card",
      "value": {
        "productId": "3600123456",
        "title": "夏季连衣裙",
        "price": "99.00",
        "cover": "https://example.com/cover.jpg",
        "jumpUrl": "https://haohuo.jinritemai.com/..."
      },
      "fallbackText": "商品：夏季连衣裙 ￥99",
      "visibility": "public"
    }
  }
}
```

### 9.3 强制规则

1. **键名必须带命名空间**：`<namespace>.<name>`。`namespace` 取 provider id（`douyin`、`feishu`）或 `x-<vendor>`；禁止无前缀的裸键。
2. **`description` 必填**，中文，写清「这个字段是什么、包含哪些信息、从哪来」。禁止「额外信息」「其他」「raw」这类无信息量的描述。
3. `schema` 可选；给就必须是 `<namespace>.<name>.v<major>` 或绝对 URL。
4. `value` 可以是任意 JSON，单个扩展 ≤ 32 KiB，整条消息的 `extensions` 总和 ≤ 128 KiB。
5. core **必须原样保留、存储、透传给页面**，**不得解释、不得据此路由、不得据此自动回复**。
6. 出站扩展通过 `Outgoing.extensions` 或段级 `extensions` 显式提交。目标通过 `capabilities.extensions.send` 声明接受的完整键名。发送时应用 §12 的策略，引用与回复不自动复制入站扩展。
7. `visibility=private` 仅供原连接的授权视图读取，禁止进入外部交付、导出和机器人事件。出站允许传递的扩展包括显式标记为 `public` 的条目和省略 `visibility` 的条目。
8. 未知扩展键对消费者不是错误：忽略即可，但必须保留到存储，避免刷新后丢失。
9. **禁止**在 `extensions` 或 `custom.payload` 中放凭据、Cookie、token、带签名参数的临时 URL；这类内容只能进 `rawRef`（需审计权限）。

### 9.4 选型规则（给适配器作者）

- 内容需要**按顺序渲染**、有媒体或按钮 ⇒ 用 `custom` 段。
- 只是附加信息、页面可作为「更多信息」折叠展示 ⇒ 用 `extensions`。
- 接入方自行定义原协议及业务字段，由适配器映射消息 ID、会话 ID 等身份字段。业务字段放进消息级或段级 `extensions` 的 `value`，其 JSON 结构由接入方定义。需要保留原始正文格式时，可以把格式名作为段级扩展提交。
- 平台原始报文、调试字段、密钥 ⇒ 用 `rawRef`，不要塞进这两个入口。

---

## 10. 出站命令

### 10.1 命令对象

```json
{
  "protocolVersion": "1.0",
  "idempotencyKey": "web:user_01J:6f2c...",
  "target": {
    "connectionId": "conn_01J...",
    "conversationId": "conv_01J..."
  },
  "segments": [
    { "type": "text", "text": "收到" }
  ],
  "replyTo": {
    "messageId": "msg_01J...",
    "mode": "quote"
  },
  "fallbackPolicy": "reject",
  "expiresAt": "2026-11-13T10:05:00.000Z"
}
```

| 字段 | 必填 | 规则 |
|---|---|---|
| `idempotencyKey` | 是 | 调用方生成；同一调用方内唯一；建议 24 小时内不重复 |
| `target.connectionId` | 是 | 必须属于当前认证主体 |
| `target.conversationId` | 是 | 必须属于该 connection |
| `segments` | 是 | 非空；出站只允许 §6.2 的 1–12 类 |
| `replyTo` | 否 | 见 §8 |
| `fallbackPolicy` | 是 | `reject`（默认）/ `text` / `drop` |
| `expiresAt` | 否 | 过期后不得再调用平台 |
| `extensions` | 否 | 消息级自描述扩展，见 §9 |

### 10.2 命令状态机

```text
accepted → queued → sending → submitted
                       ├──► retry_wait ──► queued
                       ├──► failed
                       └──► unknown
queued / retry_wait → expired
queued → cancelled
```

| 状态 | 含义 | 终态 |
|---|---|---|
| `accepted` | 已校验并持久化 | 否 |
| `queued` | 已进入发送队列 | 否 |
| `sending` | 正在调用平台 | 否 |
| `retry_wait` | 可安全重试，等待下一次 | 否 |
| `submitted` | 平台已接受发送请求 | 是 |
| `failed` | 已确认失败，不再自动执行 | 是 |
| `unknown` | 可能已成功，无法安全判定 | 否，需对账或人工 |
| `expired` | 命令或回复上下文过期 | 是 |
| `cancelled` | 平台调用前被取消 | 是 |

### 10.3 语义

- `submitted` **不等于** `delivered`；`delivered` **不等于** `read`。
- 平台没有回执能力时，`deliveryStatus` 恒为 `unknown`。
- 请求已发出但响应丢失，或发送中的租约已过期且缺少结果证据，进入 `unknown`。可信回显可补齐原生 ID 并推进为 `submitted`。
- 同一调用方用相同 `idempotencyKey` 重放同一意图时，返回原命令 ID、消息 ID、当前状态和首次受理的转换。重放以动作、目标、内容、引用、降级策略和到期时间为比较范围。
- 同键与不同意图组合返回 `IDEMPOTENCY_CONFLICT`。

---

## 11. 能力声明（Capability）

```json
{
  "capabilities": {
    "chatTypes": ["dm", "group"],
    "segments": {
      "receive": ["text", "mention", "image", "file", "unsupported"],
      "send": ["text", "image", "file", "custom"]
    },
    "custom": ["douyin.productCard.v1"],
    "mentions": { "users": true, "all": false, "here": false, "requiresGroup": true },
    "reply": { "quote": true, "thread": false, "passive": false },
    "edit": false,
    "delete": true,
    "read": false,
    "maxTextLength": { "value": 2000, "unit": "utf16" },
    "maxSegments": 10,
    "media": {
      "image": { "maxBytes": 10485760, "mime": ["image/jpeg", "image/png"] },
      "file": { "maxBytes": 52428800, "mime": ["*"] }
    },
    "reliability": {
      "eventReplay": true,
      "nativeIdempotency": false,
      "deliveryReceipt": false,
      "readReceipt": false
    }
  }
}
```

### 11.1 规则

1. `maxTextLength.unit` 必须声明：`codepoints` / `utf16` / `bytes`。企业微信按字节、Telegram 偏移按 UTF-16、OneBot 常按字符，不声明单位必然在边界出错。
2. 媒体上限必须给 `maxBytes`；`mime` 用 `["*"]` 表示任意，**不要用空数组**表示未知。
3. 能力是**动态交集**：provider 声明 ∩ 实现版本 ∩ 账号权限 ∩ 会话上下文 ∩ 路由策略。
4. 发送前必须再查一次；预检结果可能在真正发送前失效。
5. 无法确认的能力省略，不能默认 `true`。
6. `extensions.send` 可选。列表使用完整的命名空间键，适用于消息级和段级扩展。

### 11.2 事件能力（v1 增量）

非消息事件通过 `events` 声明：

```json
{
  "events": {
    "receive": ["message.created", "message.deleted"],
    "interactions": []
  },
  "edit": false,
  "delete": true,
  "read": false
}
```

- `events.receive` 只列 provider 实际可能发出的事件类型；缺失时视为只有 `message.created`。
- `events.interactions` 只列 `interaction.received.kind` 的取值。
- `edit` / `delete` / `read` 分别表示能否发出 `message.updated` / `message.deleted` / `message.read`。
- 完整事件扩展（reaction、成员、卡片交互、平台专属事件）见 [ams-v1-event-extension-design.md](ams-v1-event-extension-design.md)。

---

## 12. 降级与转换审计

### 12.1 `fallbackPolicy`

| 值 | 行为 |
|---|---|
| `reject` | 目标能力不足 ⇒ 整条拒绝，返回 `UNSUPPORTED_CAPABILITY` |
| `text` | 把不支持的段降级为 `text`（用 §5.3 的规则生成），保留支持的段 |
| `drop` | 丢弃不支持的段，其余照发 |

- 默认 `reject`。未知类型或 `unsupported` 段在命令入口拒绝。
- `custom` 能力不足时按策略拒绝、使用 `fallbackText` 或省略。公开扩展未获目标声明时同样按策略处理，选择 `text` 须有明确的 `fallbackText`。
- 私有扩展或私有 `custom` 在 `reject` 下拒绝，选择 `text` 或 `drop` 时省略，且不使用其降级文本。整条命令处理后至少保留一个可发送段。

### 12.2 `transformations[]`

每次降级必须记录：

```json
{
  "transformations": [
    {
      "segmentIndex": 1,
      "from": "image",
      "to": "text",
      "reason": "target capability has no image",
      "text": "[图片]"
    }
  ]
}
```

- 记录进 `commands` 或 `attempts`，随结果返回给调用方。
- 页面必须能显示「有内容被降级」，不能假装完整发送。
- provider 不得私自降级而不上报；真正的段改写归 core。

---

## 13. 错误模型

### 13.1 形状

```json
{
  "error": {
    "code": "UNSUPPORTED_CAPABILITY",
    "category": "capability",
    "message": "当前连接不支持发送 image 段",
    "retryable": false,
    "outcomeKnown": true,
    "retryAfterMs": null,
    "platformCode": null,
    "traceId": "trace_01J...",
    "details": {}
  }
}
```

| 字段 | 规则 |
|---|---|
| `code` | 稳定错误码，调用方可分支 |
| `category` | `validation` / `auth` / `capability` / `rate_limit` / `transport` / `platform` / `conflict` / `internal` |
| `message` | 可安全展示；不含密钥与原始响应全文 |
| `retryable` | 错误类别是否允许重试，不等于立即可重发 |
| `outcomeKnown` | 是否确认平台未执行或已执行 |
| `retryAfterMs` | 平台给出的等待时间或 Hub 计算值 |
| `platformCode` | 脱敏后的平台错误码 |
| `traceId` | 关联日志与 attempt |
| `details` | 受控机器可读附加信息 |

### 13.2 最小错误码

```text
INVALID_REQUEST           参数/结构错误
UNAUTHENTICATED           未认证
FORBIDDEN                 越权
CONNECTION_NOT_FOUND      连接不存在
CONVERSATION_NOT_FOUND    会话不存在
UNSUPPORTED_CAPABILITY    能力不支持
UNSUPPORTED_SEGMENT       出站段类型不支持
MEDIA_UNRESOLVED          媒体无法解析
REPLY_CONTEXT_EXPIRED     回复窗口过期
IDEMPOTENCY_CONFLICT      幂等冲突
RATE_LIMITED              限流
UPSTREAM_UNAVAILABLE      平台不可用
UPSTREAM_RESULT_UNKNOWN   结果未知
RISK_CONTROL              风控（不可连续重试）
CURSOR_EXPIRED            游标过期
INTERNAL_ERROR            未分类内部错误
```

### 13.3 重试分类

| 情况 | `retryable` | 说明 |
|---|---|---|
| 网络错误、连接重置 | 是 | 先判 `outcomeKnown`；未知则进 `unknown` 而非直接重发 |
| 平台限流（企微 `45009`、飞书 429、钉钉 `send.too.fast`） | 是 | 用 `retryAfterMs` 退避 |
| catbus `RISK_CONTROL`（退出码 5） | **否** | 验证码/限流/封禁；连续重试会加重风控 |
| 参数错误、段不支持 | 否 | `validation` / `capability` |
| 公众号 `45015`（48h 窗口关闭） | 否 | 窗口过期 |
| 平台 5xx | 视 `outcomeKnown` | 请求未发出可重试；已发出进 `unknown` |
| 未知异常 | 否（先人工） | 不得自动重发 |

---

## 14. 事件信封与 SSE

### 14.1 信封

```json
{
  "protocolVersion": "1.0",
  "eventId": "evt_01J...",
  "eventType": "message.created",
  "source": { "channelId": "onebot", "connectionId": "conn_01J..." },
  "occurredAt": "2026-11-13T10:00:00.000Z",
  "receivedAt": "2026-11-13T10:00:00.120Z",
  "cursor": "1842",
  "data": {}
}
```

### 14.2 事件类型

| 事件 | `data` | 说明 |
|---|---|---|
| `message.created` | 完整 AMS Message | 入站与出站消息都发 |
| `message.updated` | `messageId`, `nativeId`, `revision`, `segments`, `text`, `occurredAt` | 整条替换，非 diff |
| `message.deleted` | `messageId`, `nativeId`, `operator?`, `occurredAt` | 墓碑，不保留内容 |
| `message.read` | `messageId`, `senderId`, `readAt`, `upToMessageId?` | 已读回执 |
| `command.status` | `commandId`, `messageId`, `nativeId`, `status`, `attempt?`, `error?`, `transformations?` | 同一出站消息的队列状态更新，`error.code` 为对外错误码 |
| `message.merged` | `messageId`, `mergedMessageId` | 已确认的重复回显归并，后者为前者的别名 |
| `connection.status` | `connectionId`, `state`, `reason?` | 连接状态 |

规则：

- 未知事件类型：记录并跳过，不中断订阅。
- 编辑/撤回/已读不能用 `message.created` 模拟。
- `message.updated` 的 `revision` 单调递增；旧 revision 丢弃。
- `message.deleted` 后不接受 `message.updated`。

> 当前实现只发送已定义的事件类型；reaction、成员、卡片交互与平台专属事件属于 v1 增量，设计与分阶段见 [ams-v1-event-extension-design.md](ams-v1-event-extension-design.md)。

### 14.3 SSE 帧

```text
id: 1842
event: event
data: {"protocolVersion":"1.0","eventId":"evt_01J...","eventType":"message.created","cursor":1842,"occurredAt":"...","receivedAt":"...","data":{...}}

```

- `id` 与 `Last-Event-ID` 只用于恢复传输位置，不代表业务已处理。
- 业务处理完成必须单独 ACK（页面目前不需要；机器人订阅需要）。
- 心跳用注释行 `: ping`。

---

## 15. 适配器契约

### 15.1 职责

| 层 | 职责 |
|---|---|
| provider | 平台报文 ↔ AMS 的**纯翻译**；平台连接与鉴权 |
| core | 规范化、去重、会话键、能力检查、降级、路由、统计 |
| store | 持久化、唯一约束、事件日志、命令与 outbox |
| 页面/机器人 | 只消费 AMS，不读平台原始字段 |

### 15.2 接口

```js
{
  id, label, platform, way, status, risk,
  login,
  capabilities,                    // §11
  accounts: { listAccountIds(), resolveAccount(accountId) },

  // 可选：群聊成员/角色目录，供页面 @ 选择器使用；私聊可返回空。
  directory: {
    async list(accountId, target) {
      // target = { id, messageType: 'dm'|'group', threadId }
      // -> { users: [{ id, name, avatar?, bot? }], roles: [{ id, name }], special: ['all'|'here'] }
    },
  },

  inbound: {
    // 长任务；abort 时清理并 resolve
    async start(accountId, emit, signal) {},
  },

  outbound: {
    // 返回 { ok:true, platformMessageId? } 或 { ok:false, error, retryable, outcomeKnown?, retryAfterMs? }
    async send(accountId, target, outgoing, signal) {},
  },
}
```

- `directory.list` 是可选能力：页面在群聊里调用它展示成员/角色/`@全体`/`@在线`；平台拿不到成员列表时返回空 `users/roles` 和可用的 `special`，不要伪造成员。
- `inbound.start` 必须**同步返回**给 core（core 侧不 await 长任务）。
- `start` 在 `await` 之后必须复查 `signal.aborted`。
- `emit(draft)` 发消息；`emit.event(draft)` 发非消息事件。`emit.event` 是可选的，旧 provider 不调用时行为不变。
- `message.created` 只能走 `emit(draft)`；用 `emit.event` 发 `message.created` 会被 core 以 `INVALID_EVENT_TYPE` 拒收。
- `emit(draft)` 允许缺字段；缺 `messageId` 时由 core 拒收并计数，provider 不许私吞。
- 出站入参 `outgoing.segments` 已经过 core 的能力检查与降级；provider **不得再次静默丢弃**，遇到不认识的段必须返回 `UNSUPPORTED_SEGMENT`。
- 平台 action 名、CLI 参数、`peer_id` 变义等只在 provider 内部出现，禁止泄漏到 AMS。

### 15.3 入站 draft 的最小要求

provider 至少提供：

```json
{
  "messageId": "平台消息 ID",
  "sessionId": "平台会话 ID",
  "messageType": "dm | group",
  "sender": { "id": "...", "name": "..." },
  "messageStr": "纯文本兜底",
  "segments": [],
  "media": [],
  "timestamp": "ISO8601",
  "direction": "inbound | outbound | system | unknown",
  "isSelf": false,
  "threadId": null,
  "raw": {}
}
```

core 补齐 `platform/channel/way/accountId/conversationId/messageId/sessionKey/text` 等派生物。

非消息事件的 draft 至少提供：

```json
{
  "eventId": "平台事件 ID",
  "eventType": "message.deleted",
  "conversation": { "kind": "dm | group", "nativeId": "...", "threadId": null },
  "messageRef": { "nativeId": "..." },
  "occurredAt": "ISO8601",
  "data": {}
}
```

`eventId` 必填且必须对重投稳定；core 补齐 `source/connectionId/cursor/receivedAt`。事件不写入消息表，也不触发聊天/自动回复。

### 15.4 新增渠道的 conformance 清单

- 15 个字段级测试：段映射、会话键、方向、媒体、回复、@、错误分类、能力声明、未知段、扩展描述。
- 假平台测试，不碰网络、不要凭据。
- 至少 L1；写代码不等于能用。

### 15.5 配置已有 HTTP 传输的外部渠道

在 `http.channels` 中登记以 `x-` 开头的独立渠道。实例所有者为各账号配置监听地址、token、回发地址和渠道能力。启动时由同一个 HTTP provider 工厂生成各渠道实例，Hub 按渠道与账号隔离会话与去重。外部提交可以使用结构化 `nativeId`、`conversation`、`sender`、`segments` 和 `extensions`。具体字段与回发格式见[通用 HTTP 接入](channel-setup/http.md)。

---

## 16. 页面绑定（固定格式）

### 16.1 兼容策略

**增量兼容**：保留现有 `text` 简写与现有字段；新增字段全部可选。旧页面与旧测试不需要改。

### 16.2 `POST /api/messages`

请求：

```json
{
  "conversationId": "conv_01J...",
  "segments": [
    { "type": "text", "text": "收到" }
  ],
  "replyTo": { "messageId": "msg_01J...", "mode": "quote" },
  "fallbackPolicy": "reject",
  "idempotencyKey": "web:user_01J:..."
}
```

兼容写法：

```json
{
  "conversationId": "conv_01J...",
  "text": "收到"
}
```

等价于 `segments: [{ "type": "text", "text": "收到" }]`。

新建会话仍支持：

```json
{
  "channel": "onebot",
  "accountId": "onebot-main",
  "peerId": "123456789",
  "kind": "dm",
  "text": "你好"
}
```

规则：

- 显式提交 `protocolVersion: "1.0"` 时按 §10 的 `Outgoing` 校验，须提交 `target`、`segments`、`fallbackPolicy` 和 `idempotencyKey`。目标连接须与会话匹配，合法的 `expiresAt` 随命令保存。
- 无版本的既有 Web 请求继续接受本节的兼容形状。显式提交未知版本时，验证错误返回 `supportedVersions`。
- `segments` 与 `text` 同时出现 ⇒ `INVALID_INPUT`（避免歧义）。
- `segments` 为空数组 ⇒ `TEXT_REQUIRED`。
- `text` 长度上限先按 8000 字符校验；最终按目标渠道 `maxTextLength` 再校验。
- 出站段里出现 `unsupported` ⇒ 拒绝。

响应 `202`：

```json
{
  "ok": true,
  "commandId": "cmd_01J...",
  "conversationId": "conv_01J...",
  "messageId": "msg_01J...",
  "status": "accepted",
  "replay": false
}
```

### 16.3 `GET /api/conversations/:id/messages`

```json
{
  "ok": true,
  "conversation": { "...": "会话对象" },
  "connection": { "...": "连接对象" },
  "messages": [
    {
      "protocolVersion": "1.0",
      "messageId": "msg_01J...",
      "nativeId": "99881",
      "direction": "inbound",
      "messageType": "dm",
      "sessionId": "123456789",
      "sender": { "id": "123456789", "name": "张三", "isSelf": false },
      "segments": [{ "type": "text", "text": "你好" }],
      "text": "你好",
      "replyTo": null,
      "occurredAt": "2026-11-13T10:00:00.000Z",
      "receivedAt": "2026-11-13T10:00:00.120Z",
      "extensions": {},
      "rawRef": null
    }
  ]
}
```

兼容字段 `messageType` / `sessionId` / `text` 保留；`messageStr` 可作为 `text` 的别名返回一段时间。

### 16.4 `GET /api/inbox`

会话摘要新增：

```json
{
  "conversationId": "conv_01J...",
  "lastMessage": {
    "messageId": "msg_01J...",
    "direction": "inbound",
    "text": "你好",
    "segments": [{ "type": "text", "text": "你好" }],
    "occurredAt": "2026-11-13T10:00:00.000Z"
  }
}
```

旧字段（最后一条文本、时间、未读数）全部保留。

### 16.5 SSE

`GET /api/events` 的 `data` 改为完整事件信封（§14.1），但**顶层保留**：

```json
{
  "protocolVersion": "1.0",
  "eventId": "evt_01J...",
  "eventType": "message.created",
  "cursor": 1842,
  "conversationId": "conv_01J...",
  "messageId": "msg_01J...",
  "receivedAt": "2026-11-13T10:00:00.120Z",
  "data": { "...": "完整消息或事件载荷" }
}
```

旧客户端只读 `cursor/eventType/conversationId/messageId/receivedAt` 仍然工作。

### 16.6 页面渲染摘要

完整、规范的客户端渲染规则见 §16.7。

- 优先按 `segments` 渲染；无 `segments` 时回退 `text`。
- 不认识的段 ⇒ 显示 `unsupported.summary`，不隐藏整条消息。
- `custom` ⇒ 显示 `fallbackText` + 「平台卡片」标记；可展开 `payload`（只读）。
- `extensions` ⇒ 折叠在「更多信息」；`visibility=private` 不展示给其他用户。
- 被降级的消息 ⇒ 显示「部分内容已降级为文本」。

### 16.7 展示约定（客户端渲染）

#### 16.7.1 范围与原则

本节规定 Web 收件箱、CLI 富文本输出以及未来客户端如何把 AMS Message 渲染成人能看的内容。它不规定像素样式、字体、间距，也不规定平台报文；传输与模型见 §5~§8，平台映射见 [ams-v1-channel-mapping.md](ams-v1-channel-mapping.md)。

1. **只消费 AMS**：客户端不得读取 `raw`、`rawRef`、平台原始字段或 provider 内部结构。
2. **一段一渲染**：同一 `segments[]` 在每个客户端得到相同的语义结构；渠道差异只能体现为数据缺失，不能体现为渲染分支。
3. **先段后文**：有 `segments` 按段渲染；没有时才回退 `text` / `messageStr`。
4. **不丢消息**：未知段、媒体失败、引用目标缺失都必须留下可见占位，不能隐藏整条消息。
5. **不伪造**：发送者、名称、消息 ID、引用关系与送达状态只能来自 AMS；缺失时留空或显示占位。

#### 16.7.2 段渲染

| 段 | 必须显示 | 缺失/失败时 | 禁止 |
|---|---|---|---|
| `text` | 正文；`format=markdown` 只用 §6.2 承诺的子集 | 空文本不显示气泡 | 渲染原始 HTML；把 Markdown 当任意 HTML |
| `mention` | 行内 @ 芯片或 `@名称`，保持段位置 | 无 `name` 时依次用 `nativeId` / `userId`，再退回 `@成员` | 移到消息末尾或单独汇总成一行 |
| `mention_all` | `@所有人`；`scope=here` 显示 `@在线成员` | — | 当作普通文本 |
| `image` | 图片；`alt` / `caption` 作为替代文本或说明 | 加载中骨架；失败显示 `alt` / `caption`，再退回 `[图片]` | 因加载失败隐藏整条消息 |
| `video` | 播放器或封面；`caption`、`durationMs` | 失败显示封面或 `[视频]` | 自动带声播放 |
| `audio` | 语音/音乐条；`title`、`durationMs` | 失败显示 `[语音]` / `[音频]` | — |
| `file` | 文件名与大小；可下载时给下载入口 | 无文件名显示 `[文件]` | 把文件内容直接内联 |
| `link` | 标题、描述、缩略图、域名 | 缺标题用 URL；缩略图失败不影响正文 | 自动打开链接 |
| `card` | 标题、`blocks` 中已声明子集、`actions` | 无法渲染时用 `fallbackText` | 渲染未声明的 block |
| `sticker` | 表情图或 `alt` | 无图时显示 `alt` / `[表情]` | — |
| `location` | 标题/地址；可点开地图链接 | 缺地址显示经纬度 | 自动定位 |
| `custom` | `*.quote.v1` 按 §16.7.3；其他显示 `fallbackText` + 平台卡片标记，`payload` 只读展开 | `fallbackText` 缺失本身非法（§6.4） | 向无权用户展示 `visibility=private`；执行 `payload` 中的脚本 |
| `unsupported` | `summary` + 「暂不支持」标记 | — | 当作正文拼接；隐藏整条消息 |

`custom` 的平台卡片标记至少包含 `platform` 与 `description`；`payload` 只在用户主动展开时显示，格式化后展示，不执行。

#### 16.7.3 引用渲染

引用只有两种来源：消息级 `replyTo`（§8.1），以及平台只给引用内容、不给消息 ID 时的 `*.quote.v1` custom 段（§6.4）。

1. 同一条消息**最多渲染一个引用块**。`replyTo` 存在时以它为准；同一目标的消息级 `replyTo` 与 `*.quote.v1` 重复时只画一次。
2. 引用块至少显示：发送者名称（有则显示）、被引用摘要（`fallbackText` 或段内 `text`），以及可定位入口。
3. 点击引用块时按 `replyTo.messageId` 优先、`nativeMessageId` 次之定位同会话原消息；不在已加载范围时按需拉取，拉不到就保持不可点击并说明「原消息不可用」。
4. 平台降级产生的文本前缀（`> 发送者: 原文` 或 `「引用 发送者」原文`）已经并入 `text` 段，客户端**不得**再额外生成引用块。
5. `visibility=private` 的引用段只在原 connection 内展示；跨渠道转发、导出、机器人提示中必须移除。
6. 引用不改变消息方向、发送者和时间；引用是消息上的关系，不是独立消息。

交互细节（hover、跳转高亮）见 [ams-v1-quote-display-design.md](ams-v1-quote-display-design.md)。

#### 16.7.4 媒体渲染

媒体按 `MediaRef`（§7）解析，客户端只通过服务端拿可显示的 URL 或字节：

1. 解析顺序：`uploadId` → AllBot 托管地址；`url` → 直接加载；`native` → 由服务端 `media.fetch` 换取临时地址；`data` → 解码为 Blob（仅小文件）。
2. `native` 绑定 connection；客户端不得跨账号拼 URL，也不得直接调用平台接口。
3. 入站允许缺 `width` / `height`；有值时预留宽高比，避免布局跳动。出站缺必需尺寸由 core 拒绝（§7.3），客户端不需要补偿。
4. 加载失败、URL 过期、防盗链失败都显示占位（`alt` / `caption` / `[图片]` 等），不隐藏消息，不无限重试。
5. 缩略图失败只降级缩略图，不影响正文和链接。
6. `filename`、`mime`、`size` 只用于展示；不要根据 MIME 自动执行任何内容。

#### 16.7.5 降级、私有与状态

- `transformations[]` 非空时，消息上显示统一提示（例如「部分内容已降级为文本」）；不展示内部堆栈或平台原始错误。
- `command.status` 的 `queued` / `sending` / `submitted` / `retry_wait` / `failed` / `unknown` / `expired` 按 §10.2 的语义展示；`unknown` 不得显示为成功。
- `extensions` 默认折叠在「更多信息」；`visibility=private` 的扩展不展示给其他用户，不参与导出或转发。
- 未知字段忽略；未知段类型按 `unsupported` 展示。
- 平台错误正文不得直接当用户可读信息展示；使用稳定错误码与脱敏摘要。

#### 16.7.6 客户端禁止事项

1. 不伪造发送者、名称、消息 ID、引用关系或送达状态。
2. 不读取 `raw` / `rawRef` / 平台原始 JSON 来补 UI 字段。
3. 不在前端拼平台引用、@ 或媒体上传；这些由 provider 完成。
4. 不按渠道写渲染分支；渠道差异只通过 AMS 字段表达。
5. 不向无权查看的用户展示 `private` 段或扩展。
6. 不把消息正文当 HTML 或命令执行；正文是不可信输入。
7. 不隐藏整条消息来掩盖未知段、媒体失败或引用丢失。

#### 16.7.7 一致性与验收

同一份 AMS Message 在 Web、CLI 与未来客户端上必须得到相同的语义结构：

- 段类型、顺序、提及位置一致；
- 引用块数量一致（0 或 1）；
- 媒体占位与失败提示一致；
- `unsupported` 与降级提示一致。

验收使用黄金样本做结构断言（角色、段顺序、引用块数量、占位文本），不做像素截图比对。新增段类型必须同时补：协议表、渲染规则、至少一个黄金样本、一个客户端结构测试。旧客户端遇到未知段按 `unsupported` 处理，保证前向兼容。

---

## 17. 方向与自环

### 17.1 方向判定

| `direction` | 含义 |
|---|---|
| `inbound` | 外部用户发给当前账号 |
| `outbound` | 当前账号发出 |
| `system` | 平台系统消息/事件 |
| `unknown` | 无法可靠判断 |

provider 必须显式设置 `isSelf`，不能只凭「发送者 ID 看起来不同」推断。

### 17.2 各渠道判定依据

| 渠道 | 判定依据 | 风险 |
|---|---|---|
| `wecom_kf` | `origin`：3=客户、5=接待人员 | **现有实现过滤反了**（详见映射表 §7） |
| `wecom` | `MsgType≠event` | event 会形成自环 |
| `mp` | `MsgType` 与 `FromUserName` | 被动回复不当会重复 |
| `feishu` | `sender_type=user` | `app` 会形成自环 |
| `dingtalk` | 消息体与机器人自身 ID | — |
| `qqbot` | `author` 与机器人 openid | 被动回复窗口 |
| `onebot` | `message_sent` 事件 / `self_id` | 开启回显会自环 |
| `catbus` | `Message.from` 与当前账号 | xhs 代码未按发送者过滤 |
| `http` | `from` 与 `isSelf` 字段 | 由接入方负责 |

### 17.3 规则

- `direction=outbound` 或 `sender.isSelf=true` 的消息：入库、展示，但**不得触发自动回复**。
- 跨平台转发必须设置 `hopCount` 上限；不能只靠 `messageId` 去重阻止回声。
- 出站消息同样写入 `messages` 与事件日志，页面才能看到完整时间线。

---

## 18. 安全与隐私

1. `raw` 不进 AMS；诊断走 `rawRef`，需要独立权限与审计。
2. `rawRef` 写入前必须脱敏：token、Cookie、Authorization、带签名的临时 URL。
3. `native` 媒体绑定 connection，禁止跨账号使用。
4. `url` 抓取限制协议、地址、大小、MIME、重定向；禁止内网与 metadata 地址。
5. `base64` 有大小上限；超过阈值要求走上传。
6. `extensions` / `custom.payload` 禁止放凭据；`visibility=private` 不参与导出与跨平台转发。
7. 消息正文是**不可信输入**：不能解释为管理命令，不默认进入 AI 提示。
8. 页面/机器人不能从请求体自报 `tenantId` / `botAppId`；由认证上下文绑定。
9. 日志只记录内部 ID 与脱敏引用，不记录完整 raw、token、Cookie。

---

## 19. 版本与兼容

- 当前 HTTP 和 SSE 使用 `protocolVersion: "1.0"`。版本反馈通过 `supportedVersions` 返回。
- 可通过可选字段和新事件扩展此版本。待发送消息的 `nativeId: null` 是对出站占位的明确语义，调用方使用 `messageId` 作为消息主键。新增显式版本号前须发布协商规则。
- 未知字段：忽略。
- 未知入站段类型：转 `unsupported`。
- 未知出站段类型：拒绝。
- 未知事件类型：跳过。
- major 不兼容：拒绝并返回支持版本列表。
- 0.x 阶段允许带迁移说明的字段调整；1.0 后按上述规则。

---

## 20. Conformance 要求

| # | 检查 | 判据 |
|---|---|---|
| 1 | Schema 校验 | 所有黄金样本通过；非法样本被拒 |
| 2 | 段映射 | 每个 provider 的入站样例映射到 AMS 后字段正确 |
| 3 | 会话键 | 两账号相同原生会话 ID 不串；dm/group 同 ID 不串 |
| 4 | 方向 | `isSelf` / `direction` 正确；自发消息不触发自动回复 |
| 5 | 媒体 | `native` 跨 connection 被拒；过期素材被拒；`file://` 被拒 |
| 6 | 回复 | `replyTo` 三种 mode；过期返回 `REPLY_CONTEXT_EXPIRED` |
| 7 | 提及 | `mention` 位置保留；不支持时降级有记录 |
| 8 | 降级 | `reject` / `text` / `drop` 三种行为可复现；`transformations[]` 非空 |
| 9 | 扩展 | 无 `description` 的扩展被拒；未知键被保留；`private` 不跨平台 |
| 10 | 错误 | 重试分类与 `RISK_CONTROL` 不可重试 |
| 11 | 幂等 | 同键同 payload replay；同键不同 payload 409 |
| 12 | 页面兼容 | 旧 `text` 写法与旧 SSE 字段仍工作 |
| 13 | 展示约定 | 黄金样本的段结构、引用块数量（0/1）、媒体占位与 `unsupported` 提示一致 |

---

## 21. 迁移路径

| 阶段 | 内容 | 不改变 |
|---|---|---|
| P0 | 本文 + Schema + 映射表 + 黄金样本 | 代码 |
| P1 | core 增加 AMS 归一化器与校验；legacy 字段保留 | provider |
| P2 | 逐 provider 增加 `capabilities` 与 AMS 段映射；先 onebot，再官方渠道 | 页面 |
| P3 | server 页面 API 接受 `segments` 并返回 AMS Message；SSE 带完整信封 | 旧字段 |
| P4 | 机器人接入直接使用 AMS；不再新增协议 | — |

legacy → AMS 字段对照：

| legacy | AMS |
|---|---|
| `channel` | `source.channelId` / `connection.providerId` |
| `platform` | `connection.platform`（不直接出现在 Message） |
| `way` | provider 元数据 |
| `accountId` | `connectionId` 的组成部分 |
| `messageType` | `conversation.kind` |
| `sessionId` | `conversation.nativeId` |
| `sessionKey` | deprecated，不进入 AMS |
| `messageId` | `messageId`（内部）/ `nativeId`（平台） |
| `messageStr` | `text` |
| `segments` | `segments`（规范化后） |
| `media` | 由 `segments` 派生 |
| `timestamp` | `occurredAt` |
| `raw` | `rawRef` |

---

## 22. 未决事项

1. `senderId`（AllBot 侧 contact ID）如何跨 connection 合并、是否允许用户手动合并。
2. `uploadId` 的存储与配额、清理策略。
3. `card` 的跨平台降级是否要提供内置模板。
4. `custom` 段是否允许同一平台 provider 之间的跨账号转发。
5. `message.updated` / `message.deleted` 的平台支持矩阵需要逐渠道真机确认。
6. 页面是否需要富媒体上传入口（当前只有文本）。
7. `extensions` 的展示 UI 与隐私开关。
8. 多租户下 `visibility=private` 的导出规则。

---

## 附录 A：字段速查

```text
Message: protocolVersion, messageId, nativeId, direction, connectionId,
         conversation{conversationId,kind,nativeId,threadId,title},
         sender{senderId,nativeId,name,isSelf,type}, segments[], text,
         replyTo?, occurredAt?, receivedAt, editedAt?, extensions?, rawRef?

Segment: type, id?, extensions? + 类型字段
   text{text,format?} mention{userId?,nativeId?,name?} mention_all{}
   image{media,alt?,caption?} video{media,caption?,durationMs?}
   audio{media,audioKind?,title?,durationMs?} file{media,filename?,caption?}
   sticker{kind,id?,media?,alt?} location{latitude,longitude,title?,address?}
   link{url,title?,description?,thumbnail?}
   card{title?,subtitle?,theme?,blocks[],actions?,fallbackText}
   custom{platform,schema,description,payload,fallbackText,visibility?}
   unsupported{nativeType,summary,rawRef?}

MediaRef: kind, (url|native|uploadId|data), mime, size, width?, height?,
          durationMs?, sha256?, filename?, expiresAt?, thumbnail?

Outgoing: protocolVersion, idempotencyKey, target{connectionId,conversationId},
          segments[], replyTo?, fallbackPolicy, expiresAt?, extensions?
```

## 附录 B：黄金样本索引

见 [ams-v1/examples/](ams-v1/examples/)：

| 文件 | 用途 |
|---|---|
| `message-text.json` | 最小文本消息 |
| `message-rich.json` | 文本 + @ + 图片 + 回复 |
| `message-complex.json` | 回复 + 文本 + @ + 图片 + 文件 + 表情 + 卡片 + custom 的完整消息 |
| `message-custom-card.json` | 抖音商品卡片（custom 段） |
| `message-extension.json` | 未规定字段的自描述扩展 |
| `message-custom-quote.json` | 出站引用：`<provider>.quote.v1` custom 段 + 正文 |
| `outgoing-text.json` | 页面发送文本 |
| `outgoing-mixed.json` | 混合段 + 降级策略 |
| `error-capability.json` | 能力不足错误 |
| `invalid-*` | 反例：缺 messageId、双来源媒体、无 description 扩展 |
| [page-roundtrip.md](ams-v1/examples/page-roundtrip.md) | 页面收发的完整往返：入站报文 → AMS → SSE → 页面发送 → 平台出站 |

## 附录 C：调研证据索引

- 官方六渠道：`docs/research/channel-protocols-official.md`
- OneBot 11/12、Milky、catbus：`docs/research/channel-protocols-protocol-cli.md`
- planned 渠道与通用 webhook：`docs/research/channel-protocols-planned-webhook.md`
- 跨生态消息模型：`docs/research/message-model-comparison.md`
