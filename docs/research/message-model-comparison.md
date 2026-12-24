# 统一消息模型跨生态对照研究

> 状态：研究结论（2026-11-13），不改代码、不改现有契约
> 目标：为 AllBot 的页面收发固定格式与 ABP 后续版本，找出一个能覆盖尽可能多平台、又不过度设计的消息段模型与信封
> 范围：OneBot 11 / OneBot 12 / Matrix / Slack / Telegram / 飞书 / 企业微信与公众号 / CloudEvents，并补充钉钉、QQ 官方、企业微信客服、当前 AllBot 实现
> 证据纪律：官方规范或官方仓库优先；抓不到的写「未核实」；不复制三方代码，只做结构描述

---

## 0. 结论先行

| 设计问题 | 结论 | 主要理由 |
|---|---|---|
| 段数组 vs 一类型一结构 | **消息内容用有序段数组；每个段本身是带 `type` 的 tagged union。不是「一条消息只能有一个类型」** | OneBot 11/12、Slack blocks、飞书 post 都保留了混合内容与顺序；Telegram、Matrix、WeCom、MP 的「一类型一消息」是投影，会丢失图文混排 |
| 富媒体三表示 | **统一成一个「媒体引用对象」**，用 `kind` 区分 `url` / `native` / `upload` / `base64`，并携带 `mime`、`size`、尺寸、时长、`sha256`、`expiresAt` | Matrix 的 `info` 已有 mime/size/w/h/duration；WeCom/飞书的 `media_id`/`image_key` 会过期；Telegram 的 `file_id`/URL/上传三形态并存 |
| 降级策略 | **出站默认 `reject`；显式可选 `text` 或 `drop`；入站遇到未知段一律转 `unsupported`，不整条拒收** | Matrix 用 `body` 兜底、Slack 用 `fallback`/`text`、OneBot 12 用 `alt_message`；WeCom/MP 没有兜底字段，只能拒绝或改写 |
| 回复/引用 | **消息级 `replyTo` 对象，不是一个内容段**；`mode` 区分 `quote` / `thread` / `passive` | OneBot 11/12 的 reply 段本质是消息元数据；Matrix 用 `m.in_reply_to`；飞书用 `parent_id`/`root_id`；Telegram 用 `reply_parameters` |
| @ 提及 | **`mention` 段 + 独立的 `mention_all` 段** | OneBot 12 已把 `mention`/`mention_all` 拆开；Feishu/Slack/Matrix/Telegram 的 @ 都是行内语义，必须保留在段序中 |
| 编辑/撤回/已读 | **建模为事件，不是消息段**：`message.updated` / `message.deleted` / `message.read` | Matrix 的 `m.replace`/redaction/`m.read`、Slack 的 `chat.update`/`chat.delete`、飞书的 update/delete/read_users 都是独立动作 |
| 消息 ID 与幂等 | **ID 分层**：平台 `nativeMessageId`、AllBot `messageId`/`eventId`、客户端 `idempotencyKey`；去重键是 `(source,eventId)` 与 `(connection,conversation,nativeMessageId)`；自环靠 `direction`/`isSelf`/`causation`，不能只靠 messageId 去重 | 飞书 `uuid`、微信客服 `msgid`、Matrix `txnId` 有原生幂等；Telegram/OneBot 没有；OneBot/Matrix/Slack 会把自身消息回传 |
| 时间 | **RFC3339 UTC 毫秒**；`occurredAt`（平台声称）与 `receivedAt`（AllBot 接收）分离；保留平台原始时间与精度 | 平台精度从秒到毫秒不等（OneBot/Telegram/微信为秒，Feishu/DingTalk/Matrix 为毫秒，Slack 为秒.微秒字符串） |
| 信封 | **保留现有 `{protocolVersion, eventId, eventType, source, occurredAt, receivedAt, cursor, data}`**；CloudEvents 只做可选映射，不替换 | CloudEvents 有 `id/source/type/time`，但没有 `cursor`、`receivedAt`；`protocolVersion` 与 `specversion` 语义不同 |
| 传输 | **页面侧 HTTP JSON + SSE 足够**；WebSocket 只用于用户侧 connector、反向 NAT 穿透、低延迟实时增强 | SSE 单向 + POST 命令 + `Last-Event-ID` 已满足收件箱；双向低频命令不需要 WS |

---

## 1. 证据等级与读法

本文把证据分为四档，正文中用括号标注：

- **官方规范原文**：平台规范页、官方 API 文档正文。
- **官方仓库 schema**：如 Matrix 的事件 schema、CloudEvents 的 JSON format。
- **官方页面但抓取不完整**：文档站是 JS 渲染，抓到的正文可能缺字段；此时只写抓到的部分。
- **未核实**：官方页拿不到、只有社区镜像或搜索摘要；不把推测写成事实。

本地代码引用使用 `文件:行号`；外部 URL 只指到页面，不伪造行号。

---

## 2. 八家消息模型对照

### 2.1 OneBot 11

**消息形状**：事件里的 `message` 字段可以是 CQ 码字符串，也可以是消息段数组；每个段是 `{"type": "...", "data": {...}}`。发送 API 的 `message` 参数同样接受字符串、段数组或单个段对象。规范见 [OneBot 11 message/segment](https://github.com/botuniverse/onebot-11/blob/master/message/segment.md)。

**段类型与字段**（官方段页）：

| 段 | 字段 | 说明 |
|---|---|---|
| `text` | `text` | 纯文本 |
| `face` | `id` | QQ 表情 ID |
| `image` | `file`, `type`（`flash`）, `url`（仅接收）, `cache`, `proxy`, `timeout` | `file` 可为已收文件名、`file://` 绝对路径、HTTP URL、`base64://` |
| `record` | `file`, `magic`, `url`, `cache`, `proxy`, `timeout` | 语音 |
| `video` | `file`, `url`, `cache`, `proxy`, `timeout` | 视频 |
| `at` | `qq`（QQ 号或 `all`） | @ |
| `rps` / `dice` / `shake` | 无 | 猜拳/骰子/戳一戳快捷方式 |
| `poke` | `type`, `id`, `name`（仅接收） | 戳一戳 |
| `anonymous` | 无；发送时可选 `ignore` | 匿名 |
| `share` | `url`, `title`, `content?`, `image?` | 链接分享 |
| `contact` | `type`（`qq`/`group`）, `id` | 推荐好友/群 |
| `location` | `lat`, `lon`, `title?`, `content?` | 位置 |
| `music` | 平台分享：`type`（`qq`/`163`/`xm`）, `id`；自定义：`type=custom`, `url`, `audio`, `title`, `content?`, `image?` | 音乐 |
| `reply` | `id` | 被引用消息 ID，收发双向 |
| `forward` | `id` | 合并转发，仅接收；用 `get_forward_msg` 取内容 |
| `node` | `id` 或 `user_id`/`nickname`/`content` | 合并转发节点 |
| `xml` / `json` | `data` | 平台结构化报文 |

**媒体表示**：没有统一的 `media_id` 概念；图片/语音/视频/文件都用 `file`，并且接受远程 URL、本地绝对路径、已收文件名、base64 四种形态。接收侧额外给 `url`，但规范没有 `mime`、`size`、宽高、时长字段。

**回复**：`reply` 段，`data.id` 为被引用消息 ID，收发都可用。

**编辑/撤回/已读**：没有编辑段或编辑 API；撤回通过 notice 的 `group_recall` / `friend_recall` 事件表达，`delete_msg` 可删除消息；`mark_msg_as_read` 属于隐藏 API（未核实）。

**时间**：事件公共字段 `time` 为 int64；规范页只写「时间戳」，没有写单位。社区实现和示例使用 Unix 秒，本文按「秒，未逐字核实」处理。

**消息 ID**：`message_id` 为 int32；发送 API 返回 `message_id`；没有客户端幂等键。发送 API 字段见 [OneBot 11 api/public](https://github.com/botuniverse/onebot-11/blob/master/api/public.md)。

**事件字段**：`time`、`self_id`、`post_type`、`message_type`（`private`/`group`）、`sub_type`、`message_id`、`user_id`、`group_id`（群）、`message`、`raw_message`、`font`、`sender`。见 [OneBot 11 event/message](https://github.com/botuniverse/onebot-11/blob/master/event/message.md)。

### 2.2 OneBot 12

**消息形状**：消息段数组是事件和动作响应中的唯一形态；动作请求可以是段数组、单个段对象或字符串（字符串按单个 `text` 段理解）。事件还提供 `alt_message` 纯文本备选。见 [OneBot 12 message/type](https://12.onebot.dev/interface/message/type/)。

**标准段只有 10 种**（官方段页 [12.onebot.dev/interface/message/segments](https://12.onebot.dev/interface/message/segments/)）：

| 段 | 字段 |
|---|---|
| `text` | `text` |
| `mention` | `user_id` |
| `mention_all` | 无 |
| `image` | `file_id` |
| `voice` | `file_id` |
| `audio` | `file_id` |
| `video` | `file_id` |
| `file` | `file_id` |
| `location` | `latitude`, `longitude`, `title`, `content` |
| `reply` | `message_id`, `user_id`（发送时可省略） |

**与 OneBot 11 的关键差异**：

1. `at` 拆成 `mention` 与 `mention_all`，@ 所有人有了独立类型。
2. 媒体统一为 `file_id`，不再在段里塞 URL/`base64://`/本地路径；上传是单独动作。
3. 11 的 `face`、`rps`、`dice`、`shake`、`poke`、`anonymous`、`share`、`contact`、`music`、`forward`、`node`、`xml`、`json` 不在 12 的 10 个标准段里；平台扩展用 `<prefix>.` 命名空间。
4. 12 有 `alt_message`，11 没有；12 的事件 `time` 明确为 float64 Unix 秒（见 [OneBot 12 event](https://12.onebot.dev/connect/data-protocol/event/)）。

**媒体表示**：只有 `file_id`，由实现侧管理上传与过期；标准段不带 `mime`、`size`、宽高、时长。

**回复**：`reply` 段，字段为 `message_id` 和可选 `user_id`；规范提示某些平台回复会自动附带 mention，实现应把 mention 合并进 reply 段。

**编辑/撤回/已读**：标准段页没有编辑/撤回/已读段；通知事件是否覆盖撤回，本次未逐字核实（未核实）。

**消息 ID**：消息事件有 `message_id`；事件本身有 `id`。没有标准客户端幂等键。

### 2.3 Matrix

**消息形状**：一个 `m.room.message` 事件一个 `msgtype`，`content` 里放 `msgtype`、`body` 和类型专属字段。它不是段数组；混合内容要靠 HTML `formatted_body` 或多条事件。规范入口 [Matrix Client-Server API](https://spec.matrix.org/latest/client-server-api/)。

**msgtype 与字段**：

| msgtype | 关键字段 | 说明 |
|---|---|---|
| `m.text` | `body`；可选 `format` + `formatted_body` | 纯文本或 HTML |
| `m.emote` | `body` | 动作消息 |
| `m.notice` | `body` | 通知 |
| `m.image` | `body`, `url`, `info` | `url` 通常是 `mxc://` |
| `m.file` | `body`, `filename`, `url`, `info` | 文件 |
| `m.audio` | `body`, `url`, `info` | 音频 |
| `m.video` | `body`, `url`, `info` | 视频 |
| `m.location` | `body`, `geo_uri` | 位置（未逐字抓取 schema） |

`m.image` 的官方 schema 明确必填 `msgtype`、`body`、`url`；`info` 可选，包含 `mimetype`、`size`、`w`、`h`；`thumbnail_url` 和 `thumbnail_info` 可选。见 [m.image schema](https://github.com/matrix-org/matrix-spec-proposals/blob/5b12e2cfef515d917d36375f925472e990d0d2eb/event-schemas/schema/m.room.message%23m.image)。`duration` 在视频/音频的 `info` 示例中出现，不是 `m.image` schema 的字段。

**媒体表示**：`mxc://<server-name>/<media-id>`，`media-id` 只允许 `A-Za-z0-9_-`；通过 content repository 上传和下载。见 [Matrix content repo](https://github.com/matrix-org/matrix-spec/blob/b9c3d5ed3b0b46b2b025b4a427119036bc9ed71a/content/client-server-api/modules/content_repo.md)。

**回复**：`content["m.relates_to"]["m.in_reply_to"]["event_id"]`；旧版 fallback 会在 `body` 里以 `> ` 前缀重复被引用消息，客户端应剥离。见 [rich replies](https://github.com/matrix-org/matrix-spec/blob/main/content/client-server-api/modules/rich_replies.md)。

**编辑**：`m.relates_to.rel_type = "m.replace"`，`event_id` 指向原事件，`content["m.new_content"]` 放新内容；原事件内容不被替换，服务端做聚合。见 [event replacements](https://github.com/matrix-org/matrix-spec/blob/main/content/client-server-api/modules/event_replacements.md)。

**撤回/已读**：撤回用 redaction；已读用 `m.receipt` 的 `m.read` / `m.read.private`，端点 `POST /rooms/{roomId}/receipt/{receiptType}/{eventId}`。见 [receipts](https://github.com/matrix-org/matrix-spec/blob/main/content/client-server-api/modules/receipts.md)。

**@ 提及**：`m.mentions.user_ids`；`@room` 需要权限（未逐字核实）。

**时间**：`origin_server_ts` 为毫秒。

**消息 ID / 幂等**：`event_id` 由服务端生成；发送用 `txnId` 幂等，同 `txnId` + 路径重发返回原 `event_id`。自己的事件会出现在 `/sync`，需要 `sender`/`isSelf` 过滤。

### 2.4 Slack

**消息形状**：一条消息由顶层 `text`（fallback）、`blocks`（Block Kit 数组）和可选的 legacy `attachments` 数组组成。`blocks` 是结构化块，不是线性消息段；一条消息最多 50 个 block。见 [Block Kit blocks](https://docs.slack.dev/reference/block-kit/blocks)。

**Block 类型**（当前官方页列出 22 种）：`actions`、`alert`、`card`、`carousel`、`container`、`context`、`context_actions`、`data_table`、`data_visualization`、`divider`、`file`、`header`、`image`、`input`、`layout`、`markdown`、`plan`、`rich_text`、`section`、`table`、`task_card`、`video`。

**section 块字段**：`type`、`text`、`fields`、`accessory`、`expand`、`block_id`；`text` 1–3000 字符，`fields` 最多 10 项、每项最多 2000 字符。见 [section block](https://docs.slack.dev/reference/block-kit/blocks/section-block)。

**文本对象**：`plain_text`（`type`, `text`, 可选 `emoji`）与 `mrkdwn`（`type`, `text`；支持 `*bold*`、`_italic_` 等）。

**legacy attachments 字段**：`fallback`、`color`、`pretext`、`author_name`、`author_link`、`author_icon`、`title`、`title_link`、`text`、`fields`（每项 `title`/`value`/`short`）、`image_url`、`thumb_url`、`footer`、`footer_icon`、`ts`。没有 `blocks` 时，`fallback` 与 `text` 至少有一个。见 [legacy attachments](https://docs.slack.dev/legacy/legacy-messaging/legacy-secondary-message-attachments/)。

**媒体表示**：`image` block 用 `image_url`、`alt_text`、`title`；`file` block 用 `external_id`、`source`；文件本身走单独上传，消息里不出现 `media_id`。

**回复**：Slack 的原生「回复」是线程 `thread_ts`，不是引用任意消息；具体字段本次未逐字抓取（未核实）。

**编辑/撤回/已读**：`chat.update` 修改自己发的消息，需要 `channel`、`ts`、`text`/`blocks`/`attachments`；`chat.delete` 删除自己发的消息，需要 `channel`、`ts`。见 [chat.update](https://docs.slack.dev/reference/methods/chat.update)、[chat.delete](https://docs.slack.dev/reference/methods/chat.delete)。未见 bot 已读回执 API（未核实）。

**时间**：`ts` 是字符串时间戳，官方示例为 `"1405894322.002768"`（秒.微秒）。

**消息 ID / 幂等**：消息 ID 是 `channel` + `ts`；没有显式客户端幂等键（`client_msg_id` 未核实）。bot 自己的消息可能出现在事件流中（未核实），需要 `bot_id`/`subtype` 过滤。

### 2.5 Telegram Bot API

**消息形状**：**一方法一类型**。发文本用 `sendMessage`，发图片用 `sendPhoto`，发文件用 `sendDocument`，发视频用 `sendVideo`，发语音用 `sendVoice`，发贴纸用 `sendSticker`，发位置用 `sendLocation`，发联系人用 `sendContact`，发投票用 `sendPoll`，发骰子用 `sendDice`，发相册用 `sendMediaGroup`。见 [Telegram Bot API](https://core.telegram.org/bots/api)。

**sendPhoto 关键参数**：`chat_id`、`message_thread_id`、`photo`（`file_id` 字符串 / HTTP URL / multipart 上传）、`caption`（0–1024 字符）、`parse_mode`、`caption_entities`、`reply_parameters`、`reply_markup`、`protect_content`、`message_effect_id`。照片最大 10 MB、宽高和不超过 10000、比例不超过 20。

**sendDocument 关键参数**：与 `sendPhoto` 类似，文件字段是 `document`，最大 50 MB；`document` 可用 `file_id`、HTTP URL（仅 PDF/ZIP）或 multipart 上传；额外有 `thumbnail`、`disable_content_type_detection`。

**Message 字段**：`message_id`（同一 chat 内唯一）、`date`（Unix 秒）、`chat`（`id`/`type`/`title`/`username`/`first_name`/`last_name`）、`text`、`entities`、`caption`、`photo`（多个 `PhotoSize`）、`document`、`reply_to_message`、`edit_date`。

**文本格式**：`parse_mode`（MarkdownV2/HTML）或 `entities`；实体 `offset`/`length` 以 **UTF-16 code units** 计。

**回复**：`reply_parameters.message_id`；可选 `chat_id`（跨会话）、`allow_sending_without_reply`、`quote`、`quote_parse_mode`、`quote_entities`。

**编辑/撤回/已读**：API 提供 `editMessageText`、`editMessageCaption`、`deleteMessage`；未见 bot 已读回执方法（未核实）。

**媒体表示**：`file_id`（复用 Telegram 已有文件，推荐）、HTTP URL、multipart 上传；一次方法只发一个主类型，多图用 `sendMediaGroup`。

**时间**：`date` 为 Unix 秒；`edit_date` 为最后编辑时间。

**消息 ID / 幂等**：`message_id` 只在 chat 内唯一；没有客户端幂等键；bot 是否收到自己发送的消息，本次未核实（未核实）。

### 2.6 飞书

**消息形状**：发送时 `msg_type` + `content`；`content` 是 **JSON 序列化后的字符串**，不是对象。见 [飞书消息内容 JSON](https://open.feishu.cn/document/server-docs/im-v1/message-content-description/create_json)。

**msg_type 与 content**：

| msg_type | content 关键字段 |
|---|---|
| `text` | `text`；支持 `<at user_id="ou_xxx">Name</at>`、`<at user_id="all"></at>`、`**bold**`、`<i>`、`<u>`、`<s>`、`[text](url)`、`\n` |
| `post` | `zh_cn` 或 `en_us`；`title?`；`content` 为段落数组，每段是节点数组 |
| `image` | `image_key` |
| `file` | `file_key` |
| `audio` | `file_key` |
| `media` | `file_key`，可选 `image_key` 封面 |
| `sticker` | `file_key`（必须是机器人收到的贴纸） |
| `interactive` | `{"type":"card","data":{"card_id":...}}` 或模板 `{template_id, template_version_name, template_variable}` 或卡片 JSON |
| `share_chat` | `chat_id` |
| `share_user` | `user_id`（open_id） |
| `system` | `type` 只能是 `divider`；`params.divider_text`、`options.need_rollup` |

`post` 的节点 `tag` 包括：`text`（`text`、`style`、`un_escape`）、`a`（`text`、`href`、`style`）、`at`（`user_id`、`style`）、`img`（`image_key`）、`media`（`file_key`、`image_key?`）、`emotion`（`emoji_type`）、`code_block`（`language?`、`text`）、`hr`、`md`（`text`）。`md` 支持 CommonMark 0.31 + GFM 和飞书扩展。

**接收事件**（`im.message.receive_v1`）：`header` 有 `event_id`、`event_type`、`create_time`（毫秒）、`tenant_key`、`token`、`app_id`；`event.message` 有 `message_id`、`root_id?`、`parent_id?`、`create_time`（毫秒）、`update_time`、`chat_id`、`thread_id?`、`chat_type`（`p2p`/`group`）、`message_type`、`content`、`mentions`；`sender` 有 `sender_id`（`open_id`/`user_id`/`union_id`）和 `sender_type`（`user`/`bot`）。见 [飞书接收消息事件](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive)。

**mentions 字段**：`key`（如 `@_user_1`）、`id`（`open_id`/`user_id`/`union_id`）、`mentioned_type`（`user`/`bot`）、`name`、`tenant_key`。

**回复**：`POST /open-apis/im/v1/messages/:message_id/reply`；响应返回 `root_id` 与 `parent_id`；`reply_in_thread` 可发话题回复。话题内回复都是回复根消息，因此 `root_id` 与 `parent_id` 都等于根消息 ID。见 [飞书回复消息](https://open.larksuite.com/document/server-docs/im-v1/message/reply)。

**编辑/撤回/已读**：`PATCH /open-apis/im/v1/messages/:message_id` 编辑文本/富文本；`DELETE /open-apis/im/v1/messages/:message_id` 撤回；`GET /open-apis/im/v1/messages/:message_id/read_users` 查已读（仅机器人自己发的、7 天内、单条查询）。见 [编辑消息](https://open.larkoffice.com/document/server-docs/im-v1/message/update)、[已读状态](https://open.feishu-pre.cn/document/server-docs/im-v1/message/read_users)。

**幂等**：发送与回复请求体支持 `uuid`，最长 50 字符；相同 `uuid` 在 1 小时内至多成功执行一次；内容不同必须换 `uuid`。见 [飞书发送消息](https://open.feishu.cn/document/server-docs/im-v1/message/create)。

**媒体表示**：`image_key` / `file_key`，来自素材上传；消息内容里不放远程 URL。

**时间**：`create_time` / `update_time` 为毫秒。

**消息 ID**：`om_` 前缀；官方要求用 `message_id` 去重，不要依赖 `event_id`。

### 2.7 企业微信与微信公众号

#### 2.7.1 企业微信应用消息

**出站形状**：`POST /cgi-bin/message/send`，公共字段 `touser`、`toparty`、`totag`、`agentid`，加一个 `msgtype` 与同名内容对象。见 [企业微信应用消息](https://developer.work.weixin.qq.com/document/path/90236)。

**msgtype**：`text`、`image`、`voice`、`video`、`file`、`textcard`、`news`、`mpnews`、`markdown`、`miniprogram_notice`、`template_card`。

关键字段：

- `text.content` 最大 2048 字节，超出截断。
- `image.media_id`、`voice.media_id`、`video.media_id` + `title`/`description`、`file.media_id`。
- `textcard.title`/`description`/`url`/`btntxt`。
- `news.articles` 1–8 条，每条 `title` 必填，`description`/`url`/`picurl` 可选。
- `mpnews.articles` 每条 `title`/`thumb_media_id`/`content`。
- `markdown.content` 最大 2048 字节，只支持子集。
- `miniprogram_notice`：`appid`、`title`、`page?`、`description?`、`content_item`。
- `template_card`：`card_type`（`text_notice`/`news_notice`/`button_interaction`/`vote_interaction`/`multiple_interaction`）及各区块。

**入站形状**：应用回调是 XML；`MsgType` 为 `text`/`image`/`voice`/`video`/`location`/`link`/`event`；公共字段 `ToUserName`、`FromUserName`、`CreateTime`、`MsgType`、`MsgId`、`AgentID`。图片有 `PicUrl`、`MediaId`；语音有 `MediaId`、`Format`；视频有 `MediaId`、`ThumbMediaId`；位置有 `Location_X`/`Location_Y`/`Scale`/`Label`；链接有 `Title`/`Description`/`Url`/`PicUrl`。官方页为 `path/90239`；本次抓取到的是社区镜像字段，未逐字核对官方正文（未核实部分见 §7）。

**媒体表示**：`media_id`，来自上传临时素材；入站图片 `MediaId` 标称 3 天有效。消息里不带 mime/size/宽高/时长。

**回复/引用**：没有原生引用；应用消息是 1:1 通知，不存在群聊 @。群机器人 Webhook 是另一个产品，有 `mentioned_list`/`mentioned_mobile_list`（未逐字核实）。

**编辑/撤回/已读**：没有编辑；撤回应用消息 `POST /cgi-bin/message/recall`，请求 `{"msgid": "..."}`，仅 24 小时内、仅企业微信端数据。见 [撤回应用消息](https://developer.work.weixin.qq.com/document/path/94947)。已读回执未核实。

**时间**：`CreateTime` 为 Unix 秒。

**消息 ID / 幂等**：入站 `MsgId`；出站返回 `msgid`；`enable_duplicate_check` 与 `duplicate_check_interval`（默认 1800 秒，最大 4 小时）提供内容级去重。

#### 2.7.2 企业微信客服

**出站形状**：`POST /cgi-bin/kf/send_msg`，公共 `touser`、`open_kfid`、`msgid?`、`msgtype`。见 [微信客服发送消息](https://developer.work.weixin.qq.com/document/path/94677)。

**msgtype**：`text`、`image`、`voice`、`video`、`file`、`link`、`miniprogram`、`msgmenu`、`location`、`ca_link`。

- `text.content` 最大 2048 字节。
- `image/voice/video/file.media_id`。
- `link.title`/`desc`/`url`/`thumb_media_id`。
- `miniprogram.appid`/`title`/`thumb_media_id`/`pagepath`。
- `msgmenu.head_content`/`list`/`tail_content`；`list` 最多 50 项，click/view/miniprogram 合计不超过 10 项。
- `location.name`/`address`/`latitude`/`longitude`。
- `ca_link.link_url`。

**msgid**：调用方可不填；填了则在客服账号内唯一、最长 32 字节、字符集 `[0-9a-zA-Z_-]`；重复 `msgid` 报错；响应回显 `msgid`。发送成功不代表送达；48 小时内最多 5 条。

**入站**：客服回调先回 200，再 `sync_msg` 拉取；项目代码只转 `origin=5` 的客户消息（`packages/provider-wecom-kf/index.js:39-52`）。消息条目有 `msgid`、`msgtype`、`send_time`、`text.content`、`media_id` 等。

**回复/引用**：没有原生引用；1:1 客服会话。

**编辑/撤回/已读**：未核实（见 §7）。

**时间**：项目按 `send_time` 秒转换；官方单位未逐字核对。

**消息 ID / 幂等**：`msgid` 是原生幂等键；这是少数可由调用方指定 ID 的平台。

#### 2.7.3 微信公众号

**入站形状**：XML。公共字段 `ToUserName`、`FromUserName`、`CreateTime`、`MsgType`、`MsgId`。见 [公众号接收普通消息](https://developers.weixin.qq.com/doc/service/guide/product/message/Receiving_standard_messages.html)。

`MsgType` 与字段：

- `text`：`Content`
- `image`：`PicUrl`、`MediaId`
- `voice`：`MediaId`、`Format`（`amr`/`speex`）、`MediaId16K`、`Recognition?`
- `video`：`MediaId`、`ThumbMediaId`
- `shortvideo`：`MediaId`、`ThumbMediaId`
- `location`：`Location_X`、`Location_Y`、`Scale`、`Label`
- `link`：`Title`、`Description`、`Url`
- `event`：`MsgType=event`，用 `Event` 字段区分

**被动回复**：在 5 秒内以 XML 响应；微信最多重试 3 次；支持 `text`、`image`、`news`、`voice`、`video`、`music`。文本用 `Content`；图片/语音/视频用 `MediaId`；音乐用 `Title`/`Description`/`MusicUrl`/`HQMusicUrl`/`ThumbMediaId`；图文用 `ArticleCount`/`Articles`。超时或返回空串会触发重试。见 [被动回复用户消息](https://developers.weixin.qq.com/doc/service/guide/product/message/Passive_user_reply_message)。

**媒体表示**：`MediaId`，来自素材管理上传；回复图片不支持 GIF。

**回复/引用**：被动回复本质上是对本条入站消息的同步回复，但没有可引用的 `message_id` 字段；没有群聊 @。

**编辑/撤回/已读**：没有编辑/撤回/已读 API（未核实是否有新接口）。

**时间**：`CreateTime` 为 Unix 秒。

**消息 ID / 幂等**：`MsgId` 为 64 位整数；普通消息用 `MsgId` 去重；事件消息用 `FromUserName + CreateTime` 去重。

### 2.8 CloudEvents

CloudEvents 是**事件信封规范**，不是消息内容模型。核心属性（[CloudEvents spec](https://github.com/cloudevents/spec/blob/main/cloudevents/spec.md)）：

| 属性 | 必填 | 说明 |
|---|---|---|
| `id` | 是 | 生产者范围内唯一；与 `source` 组合唯一 |
| `source` | 是 | 事件发生的上下文，URI-reference；推荐绝对 URI |
| `specversion` | 是 | CloudEvents 版本，固定 `1.0` |
| `type` | 是 | 事件类型，建议反向域名前缀 |
| `datacontenttype` | 否 | 数据的媒体类型 |
| `dataschema` | 否 | 数据 schema 的 URI |
| `subject` | 否 | 事件主题 |
| `time` | 否 | RFC3339 时间戳 |
| `data` / `data_base64` | 否 | 载荷；二者互斥 |

JSON format 规则：必填和未省略的可选属性都成为 JSON 成员；二进制放 `data_base64`；JSON 内容类型放原生 JSON 值；非 JSON 内容类型放字符串；无 `datacontenttype` 时按 JSON 处理。见 [CloudEvents JSON format](https://github.com/cloudevents/spec/blob/main/cloudevents/formats/json-format.md)。

CloudEvents 没有 `cursor`、`receivedAt`、`protocolVersion`。它适合做跨系统事件互操作，不适合单独承担 AllBot 的「可回放收件箱」语义。

### 2.9 汇总对照表

**表 A：消息形状、类型、媒体、回复**

| 模型 | 消息形状 | 段/类型清单（摘要） | 媒体表示 | 回复/引用 |
|---|---|---|---|---|
| OneBot 11 | CQ 字符串或 `{type,data}` 数组 | text, face, image, record, video, at, rps, dice, shake, poke, anonymous, share, contact, location, music, reply, forward, node, xml, json | `file`：文件名 / `file://` / URL / `base64://`；接收有 `url`；无 mime/size/宽高/时长 | `reply` 段 `id` |
| OneBot 12 | 段数组；请求可为字符串/单段/数组；有 `alt_message` | text, mention, mention_all, image, voice, audio, video, file, location, reply | 统一 `file_id`；上传单独动作；无 URL/base64 标准字段 | `reply` 段 `message_id` + 可选 `user_id` |
| Matrix | 一个事件一个 `msgtype` | m.text, m.emote, m.notice, m.image, m.file, m.audio, m.video, m.location | `mxc://<server>/<media-id>`；`info` 有 mimetype/size/w/h，音视频有 duration | `m.relates_to.m.in_reply_to.event_id` |
| Slack | `text` + `blocks[]` + legacy `attachments[]` | 22 种 Block：section/header/divider/image/actions/context/input/file/video/rich_text/markdown/... | image block `image_url`；file block `external_id`/`source`；文件单独上传 | 线程 `thread_ts`（未逐字核实） |
| Telegram | 一方法一类型 | sendMessage/sendPhoto/sendDocument/sendVideo/sendVoice/sendSticker/sendLocation/sendContact/sendPoll/sendDice/sendMediaGroup | `file_id` / HTTP URL / multipart；photo 10MB，document 50MB | `reply_parameters.message_id` |
| 飞书 | `msg_type` + `content`（JSON 字符串） | text, post, image, file, audio, media, sticker, interactive, share_chat, share_user, system | `image_key` / `file_key`；素材上传 | reply API 的 `message_id`；响应 `root_id`/`parent_id`；`reply_in_thread` |
| 企业微信应用 | `msgtype` + 同名对象；入站 XML | text, image, voice, video, file, textcard, news, mpnews, markdown, miniprogram_notice, template_card | `media_id`；临时素材 | 无原生引用；1:1 通知 |
| 企业微信客服 | `msgtype` + 同名对象 | text, image, voice, video, file, link, miniprogram, msgmenu, location, ca_link | `media_id`；临时素材 | 无原生引用 |
| 微信公众号 | 入站 XML；被动回复 XML | text, image, voice, video, shortvideo, location, link, event；回复 text/image/news/voice/video/music | `MediaId`；素材上传 | 被动同步回复，无 message_id 引用 |
| 钉钉 | 入站 JSON；出站 `msgtype` + 同名对象 | 入站 text/richText/picture/audio/video/file；出站 text/markdown/link/actionCard/feedCard | 入站 `picture`/`file`；出站 `picUrl`/`messageUrl`；无统一 media_id | `sessionWebhook` 回到会话，不是消息级引用 |
| QQ 官方 | 出站 `msg_type` + 字段；入站 `message_type` + `attachments` | 0 text, 2 markdown, 7 media；入站 0/3/103 | `file_info`/`attachments`；先上传 | 被动回复 `msg_id` + `msg_seq`；入站 103 引用消息 |
| CloudEvents | 事件信封，无消息类型 | 无 | `data` / `data_base64` | 无 |

**表 B：编辑、撤回、已读、时间、ID 与幂等**

| 模型 | 编辑 | 撤回/删除 | 已读 | 时间 | 消息 ID / 幂等 / 自环 |
|---|---|---|---|---|---|
| OneBot 11 | 无 | notice `group_recall`/`friend_recall`；`delete_msg` | `mark_msg_as_read` 隐藏 API（未核实） | `time` int64；规范未写单位，实现为秒（未核实） | `message_id` int32；无幂等；`self_id`；自身消息可能回传（未核实事件名） |
| OneBot 12 | 标准段未定义 | 标准段未定义（未核实 notice） | 未核实 | `time` float64 Unix 秒 | `message_id`；事件 `id`；无幂等 |
| Matrix | `m.replace` + `m.new_content` | redaction | `m.receipt` 的 `m.read` / `m.read.private` | `origin_server_ts` 毫秒 | `event_id` 服务端生成；`txnId` 幂等；自身事件出现在 `/sync` |
| Slack | `chat.update` | `chat.delete` | 未见 bot API（未核实） | `ts` 字符串，示例 `秒.微秒` | `channel`+`ts`；无显式幂等（`client_msg_id` 未核实）；自身消息可能在事件流（未核实） |
| Telegram | `editMessageText`/`editMessageCaption` | `deleteMessage` | 未见 bot API（未核实） | `date` Unix 秒；`edit_date` | `message_id` 仅 chat 内唯一；无幂等；自身消息是否回传未核实 |
| 飞书 | `PATCH /im/v1/messages/:id` | `DELETE /im/v1/messages/:id`；`im.message.recalled_v1` | `read_users`（自己发的、7 天内） | `create_time`/`update_time` 毫秒 | `message_id` `om_...`；`uuid` 1 小时/50 字符幂等；自身消息用 `sender_type=bot` 过滤 |
| 企业微信应用 | 无 | `message/recall`，24 小时内 | 未核实 | `CreateTime` 秒 | 入站 `MsgId`；出站 `msgid`；`enable_duplicate_check` |
| 企业微信客服 | 无 | 未核实 | 未核实 | `send_time` 秒（项目代码） | `msgid` 调用方可指定、唯一、32 字节；原生幂等；`origin=5` 过滤自环 |
| 微信公众号 | 无 | 无（未核实） | 无 | `CreateTime` 秒 | `MsgId` 64 位；用 `MsgId` 去重；无自环 |
| 钉钉 | 未核实 | 未核实 | 未核实 | `createAt` 毫秒 | `msgId` 加密；无幂等（未核实）；`sessionWebhook` 约 1 小时 |
| QQ 官方 | 未核实 | 未核实 | 未核实 | `timestamp`（项目按 >1e12 为毫秒，否则秒；官方格式未核实） | 事件 `d.id` 即 `msg_id`；`msg_seq` 与 `msg_id` 组合去重；5 分钟被动回复 |
| CloudEvents | 无 | 无 | 无 | `time` RFC3339 | `id` + `source` 唯一；无 cursor/幂等 |

---

## 3. 八个设计问题

### 3.1 统一消息应该用「段数组」还是「一类型一结构」？

**结论：用有序段数组；每个段是带 `type` 的 tagged union。不要用「一条消息一个类型」作为统一模型。**

理由与证据：

1. **混合内容在段数组里是自然的**。OneBot 11/12 的 `message` 就是段数组，文本、@、图片、回复可以按顺序混排；Slack 的 `blocks` 也是数组，飞书 `post` 的 `content` 是段落数组。段数组是这些平台的共同结构。
2. **「一类型一结构」是投影，不是母模型**。Telegram 的 `sendPhoto` 一次只能发一个主类型，图文混排要靠 `caption`；Matrix 一个 `msgtype` 一个事件；WeCom/MP 一个 `msgtype` 一条消息。把这些平台当成统一模型，会强迫你把图文混排拆成多条消息，或者把多段内容塞进一个不透明的 `content`。
3. **顺序和 @ 位置需要段数组**。@ 在文本中的位置会影响渲染；Feishu 用 `@_user_1` 占位符，Telegram 用 UTF-16 偏移，Slack 用 `<@U123>`。如果统一模型只有「文本 + mentions 数组」而不保留段序，映射到这些平台时就要重新计算偏移，容易错。
4. **段数组更容易做逐段降级**。一张图片发不出去，可以只把该段降级为链接，保留前后的文本；一类型模型只能整条拒绝或整条改写。

**损耗点对照**：

| 方向 | 损耗点 | 处理 |
|---|---|---|
| 段数组 → Telegram | 一条消息只能一个主类型；多图要 `sendMediaGroup`；文本在图片后要变成 caption 或另发 | 选「主段」+ caption；多图合并为 album；其余文本段按顺序拆分或拒绝 |
| 段数组 → Matrix | 一个事件一个 `msgtype`；混合内容要拼 HTML 或多事件 | 多条文本拼成一个 `m.text` 的 `formatted_body`；媒体单独事件；或整条转 `card`/`custom` |
| 段数组 → WeCom/MP | 一个 `msgtype`；MP 被动回复 5 秒/3 次 | 选择主类型；其余内容转文本；超时走客服消息 |
| 段数组 → Slack | blocks 是嵌套结构，不是线性段 | 线性段映射为 section/context/image/actions；复杂布局用 `card` 段 |
| 一类型 → OneBot | 没有「类型」字段，必须合成段 | 按类型生成单个段；图文混排需要拆多条或生成 `node` |
| 一类型 → Slack | 类型无法表达 block 树 | 用 `card` 段或 `custom` 段承载 block 树 |

**推荐规则**：

- `message.segments` 是唯一内容事实源；`message.text` 只是纯文本摘要（搜索、日志、通知、`alt_message` 对应物），不能反过来重建富媒体。
- 段类型是**小闭集**，平台专属内容放 `custom`，未知入站段放 `unsupported`。
- 消息级元数据（`replyTo`、`causation`、`direction`）不放进段数组；段数组只表达「内容及顺序」。
- 卡片/Block 树是「一个段」，不是「段数组的替代」；`card` 段内部可以有自己的块数组，这是受控的嵌套，不是无限递归。

### 3.2 富媒体的三种表示如何统一？

**结论：需要独立的「媒体引用对象」。远程 URL、平台 media_id、base64/本地文件不是三种段类型，而是同一个媒体引用的三种 `kind`。**

三种表示的证据与问题：

| 表示 | 代表平台 | 优点 | 问题 |
|---|---|---|---|
| 远程 URL | OneBot `image.url`/`file` URL、Telegram HTTP URL、Slack `image_url`、DingTalk `picUrl` | 简单、跨系统可读 | 会过期、可能被防盗链、SSRF/内网探测风险、无 mime/size 保证 |
| 平台 media_id | 企业微信 `media_id`、飞书 `image_key`/`file_key`、QQ `file_info`、Telegram `file_id`、OneBot 已收文件名 | 平台侧已审核/转码，发送快 | 绑定账号/连接，可能过期（企业微信临时素材标称 3 天），不能跨平台复用 |
| base64/本地文件 | OneBot `base64://`、`file://`、Telegram multipart、Slack 文件上传 | 不依赖外部 URL | 体积大、跨信任边界危险、本地路径不可移植 |

**媒体引用对象建议字段**：

```json
{
  "kind": "url | native | upload | base64",
  "url": "https://example.com/a.jpg",
  "native": {
    "platform": "wecom",
    "connectionId": "conn_01J...",
    "id": "media_id_or_file_key",
    "expiresAt": "2026-11-13T12:00:00.000Z"
  },
  "uploadId": "upl_01J...",
  "data": "base64...",
  "mime": "image/jpeg",
  "size": 12345,
  "width": 800,
  "height": 600,
  "durationMs": 3200,
  "sha256": "hex...",
  "filename": "photo.jpg",
  "expiresAt": "2026-11-13T12:00:00.000Z",
  "thumbnail": { "kind": "url", "url": "https://example.com/a-thumb.jpg", "mime": "image/jpeg" }
}
```

字段必要性：

- **必须有**：`kind` + 恰好一个引用（`url` / `native` / `uploadId` / `data`）；`mime`；`size`（字节）。没有 mime/size 的 URL 在发送前必须探测或拒绝。
- **按类型必填**：`image`/`video` 的 `width`/`height`；`audio`/`video` 的 `durationMs`；`file` 的 `filename`。
- **存储时必填**：`sha256`（AllBot 落盘/缓存/去重时）。
- **会过期就必填**：`expiresAt`（`native` 和临时 `url`）。
- **可选**：`thumbnail`；`alt`/`caption` 放在段上，不放在媒体引用里。

**解析顺序**（provider 侧）：

1. 同一 connection 的 `native` 且未过期：直接复用。
2. `uploadId`：AllBot 已托管的上传，转平台素材。
3. `url`：下载/转存/直接传 URL（按平台能力）。
4. `base64`：仅小文件、仅受信本地机器人；超过阈值拒绝。

**安全边界**：公共协议不允许 `file://` 或任意本地路径；本地文件必须先走 AllBot 上传得到 `uploadId`。`url` 下载要限制协议、目标地址、大小、MIME、重定向；`sha256` 用于校验和缓存。`native` 必须带 `connectionId`，禁止把 A 账号的 media_id 发给 B 账号。

### 3.3 降级策略：拒绝、文本降级还是丢弃？

**结论：出站默认 `reject`；显式可选 `text` 或 `drop`；入站未知段一律 `unsupported`，不整条拒收。**

业界做法：

- **Matrix**：`body` 是必填的纯文本 fallback；客户端不能渲染 `msgtype` 时显示 `body`。这是「整条消息保留，富媒体降级为文本」。
- **Slack**：legacy attachments 在没有 `blocks` 时要求 `fallback` 或 `text`；Block Kit 也有顶层 `text` 作为通知/降级。
- **OneBot 12**：事件带 `alt_message`，不能解析段数组的消费者可以读纯文本。
- **Telegram**：没有通用 fallback；`caption` 是媒体的文本说明，类型不支持时方法直接失败。
- **飞书**：`post` 和 `text` 是两种消息类型；卡片有 `interactive`，降级通常由发送方选择 `text`/`post`，不是协议自动完成。
- **企业微信/公众号**：没有 fallback 字段；`text` 超长截断，类型不支持则 API 报错或被动回复失败。

**推荐的 `fallbackPolicy`**：

```json
{
  "fallbackPolicy": {
    "mode": "reject | text | drop",
    "perType": {
      "card": "text",
      "video": "drop"
    },
    "textTemplate": "[{type}]",
    "allowPartial": false,
    "truncate": false
  }
}
```

语义：

- `reject`：任一必填段无法映射就拒绝整条命令，返回 `UNSUPPORTED_CAPABILITY`，不调用平台。**默认值**，避免静默丢内容。
- `text`：把不支持段转成文本占位；优先用段自带的 `alt`/`caption`/`fallbackText`，否则用 `textTemplate`。媒体可附 URL/文件名。
- `drop`：跳过该段，继续发送其余段；只允许用于装饰性内容（表情、分割线、非关键卡片）。
- `perType`：按段类型覆盖全局模式；例如卡片必须降级为文本，视频可丢弃。
- `allowPartial`：是否允许「部分段发送成功」；默认 `false`，避免调用方误以为整条成功。
- `truncate`：是否允许按平台长度上限截断；默认 `false`，超长返回 `TEXT_TOO_LONG`，由调用方决定。

**必须回传降级记录**：命令结果里加 `transformations: [{segmentIndex, from, to, reason}]`，让调用方知道哪些段被改写/丢弃。不能只在日志里记。

**入站不对称**：入站收到未知段时，不要拒收整条消息；转成：

```json
{ "type": "unsupported", "nativeType": "market_face", "summary": "[暂不支持的消息段]" }
```

这样新平台段不会导致消息丢失；`message.text` 仍可用于搜索和简单规则。

### 3.4 回复/引用：哪些平台有原生 reply，统一怎么表示？

**平台支持**：

| 平台 | 原生回复 | 形式 | 备注 |
|---|---|---|---|
| OneBot 11 | 是 | `reply` 段 `id` | 收发双向 |
| OneBot 12 | 是 | `reply` 段 `message_id` + 可选 `user_id` | 某些平台回复会自动带 mention，建议合并 |
| Matrix | 是 | `m.relates_to.m.in_reply_to.event_id` | 旧 fallback 用 `> ` 引用行 |
| Telegram | 是 | `reply_parameters.message_id` | 支持 `quote`、`allow_sending_without_reply` |
| 飞书 | 是 | reply API 的 `message_id`；响应 `root_id`/`parent_id`；`reply_in_thread` | 话题回复都回复根消息 |
| QQ 官方 | 是（被动） | `msg_id` + `msg_seq`；入站 103 引用消息 | `msg_id` 来自事件 `d.id`，5 分钟内有效 |
| Slack | 部分 | 线程 `thread_ts` | 是线程，不是任意消息引用（未逐字核实） |
| 钉钉 | 否（消息级） | `sessionWebhook` 回到会话 | 没有可引用的 message_id；是否支持 quote 未核实 |
| 企业微信应用 | 否 | 无 | 1:1 通知 |
| 企业微信客服 | 否 | 无 | 1:1 客服 |
| 微信公众号 | 部分 | 被动回复本条入站消息 | 5 秒内同步回复，无 message_id 引用 |

**统一表示**：消息级 `replyTo`，不是段：

```json
{
  "replyTo": {
    "messageId": "msg_01J...",
    "nativeMessageId": "99881",
    "mode": "quote | thread | passive",
    "rootId": "msg_01J...",
    "expiresAt": "2026-11-12T10:05:00.000Z",
    "fallbackText": "> 原消息摘要"
  }
}
```

- `messageId` 用 AllBot 内部 ID；`nativeMessageId` 仅诊断，不跨平台。
- `mode=quote`：平台有消息级引用；`mode=thread`：平台只有线程；`mode=passive`：只能同步回复本条入站消息。
- `rootId` 用于飞书话题/Matrix 线程。
- `expiresAt` 用于 QQ 5 分钟、MP 5 秒、钉钉 sessionWebhook 约 1 小时等；过期返回 `REPLY_CONTEXT_EXPIRED`。
- `fallbackText` 用于平台不支持引用时，把引用内容作为文本前缀（可选，受 `fallbackPolicy` 控制）。

**为什么不把 reply 当段**：OneBot 11/12 把它放在段数组里是历史形态；但回复是「对整条消息的元数据」，不参与内容顺序。统一模型放消息级，映射到 OneBot 时 provider 再生成 `reply` 段；从 OneBot 入站时把 `reply` 段提升为 `replyTo`，从 `segments` 中移除。多个 reply 段只取第一个，其余转 `unsupported` 或拒绝。

### 3.5 @ 提及如何统一？要不要单独段类型？

**平台表示**：

| 平台 | 表示 | 备注 |
|---|---|---|
| OneBot 11 | `at` 段 `qq`（QQ 号或 `all`） | @所有人用 `all` |
| OneBot 12 | `mention` 段 `user_id`；`mention_all` 段 | 标准已拆分 |
| 飞书 | 文本里 `<at user_id="ou_xxx">Name</at>`；`mentions` 元数据 | `@_user_1` 占位符 + id/name/type |
| 钉钉 | `at.atUserIds` / `at.atMobiles` / `at.isAtAll` | markdown 中 @手机号还要在文本里写 `@手机号` 才生效 |
| Slack | `mrkdwn` 里的 `<@U123>`、`<!channel>`、`<!here>` | 文本内联 |
| Matrix | `m.mentions.user_ids`；`@room` 需权限 | 事件级 mentions |
| Telegram | `entities` 的 `mention`/`text_mention`；UTF-16 偏移 | 没有 mention_all |
| QQ 官方 | markdown 中的 @ 语法（未核实） | 需查官方 markdown 文档 |
| 企业微信应用 | 无（1:1） | 群机器人 Webhook 是另一个产品 |
| 企业微信客服 | 无（1:1） | — |
| 微信公众号 | 无（1:1） | — |

**结论：单独段类型，拆成 `mention` 与 `mention_all`。**

```json
{ "type": "mention", "userId": "user_01J...", "name": "张三" }
{ "type": "mention_all" }
```

理由：

1. **@ 是行内语义**，位置影响渲染；放段数组能保留顺序。
2. **@所有人是独立能力**，很多平台有权限限制（Matrix `@room`、Slack `<!channel>`、Telegram 不支持）；独立类型让 capability 检查更直接，避免 `userId="all"` 这种魔法值。
3. **避免文本偏移**：协议层不保存 `@` 的字符偏移；provider 渲染时再生成平台语法（Feishu 占位符、Telegram entity、Slack `<@>`）。
4. **1:1 会话降级**：`mention` 在 1:1 上下文无意义，按 `fallbackPolicy` 转文本 `@name` 或丢弃；`mention_all` 在无权限/不支持时同理。

**capability 建议**：

```json
{
  "mentions": {
    "users": true,
    "all": false,
    "requiresGroup": true
  }
}
```

### 3.6 编辑/撤回/已读：哪些平台支持，事件如何表达？

**支持矩阵**：

| 平台 | 编辑 | 撤回/删除 | 已读 |
|---|---|---|---|
| OneBot 11 | 无 | `group_recall`/`friend_recall`；`delete_msg` | `mark_msg_as_read` 隐藏 API（未核实） |
| OneBot 12 | 标准未定义 | 标准未定义（未核实） | 未核实 |
| Matrix | `m.replace` | redaction | `m.read` / `m.read.private` |
| Slack | `chat.update` | `chat.delete` | 未见 bot API（未核实） |
| Telegram | `editMessageText`/`editMessageCaption` | `deleteMessage` | 未见 bot API（未核实） |
| 飞书 | `PATCH /im/v1/messages/:id` | `DELETE /im/v1/messages/:id`；`im.message.recalled_v1` | `read_users`（自己发的、7 天内） |
| 企业微信应用 | 无 | `message/recall`，24 小时内 | 未核实 |
| 企业微信客服 | 无 | 未核实 | 未核实 |
| 微信公众号 | 无 | 无（未核实） | 无 |
| 钉钉 | 未核实 | 未核实 | 未核实 |
| QQ 官方 | 未核实 | 未核实 | 未核实 |

**统一建模：事件，不是段。**

```json
{
  "eventType": "message.updated",
  "data": {
    "messageId": "msg_01J...",
    "nativeMessageId": "99881",
    "revision": 2,
    "occurredAt": "2026-11-13T10:00:00.000Z",
    "segments": [{ "type": "text", "text": "改后的内容" }],
    "text": "改后的内容"
  }
}
```

- `message.updated`：携带**完整替换内容**，不是 diff；`revision` 单调递增；旧 revision 丢弃。Matrix 的 `m.new_content`、Slack 的整条 `text`/`blocks`、Telegram 的编辑后文本都适合这种「整条替换」语义。
- `message.deleted`：墓碑事件，只带 `messageId`、`nativeMessageId`、`operator?`、`occurredAt`；不保留被删内容（或只保留 `rawRef`）。
- `message.read`：`{ messageId, userId, readAt, upToMessageId? }`；Matrix 的 `m.read` 是「读到某个事件为止」，`upToMessageId` 正好表达。
- 不要用新的 `message.created` 模拟编辑/撤回；这会让消费者重复触发机器人回复。

**出站命令**（后续版本）：`message.edit`、`message.delete`、`message.markRead`。每个命令带 `idempotencyKey`、`target.messageId`、`expectedRevision?`、`expiresAt?`。能力不足返回 `UNSUPPORTED_CAPABILITY`，不要静默成功。

**0.1 范围建议**：ABP 0.1 已明确不做编辑/撤回/已读；本文建议在 0.2 先冻结事件名和字段，不要求所有 provider 实现。不要把「平台没有」写成「协议没有」。

### 3.7 消息 ID 与幂等：平台 ID、客户端幂等键、去重键三者关系

**三套 ID，职责不同**：

```text
平台原生 ID (nativeMessageId)
  └─ provider 翻译 → AllBot 领域消息 ID (messageId, msg_uuid)
       └─ 事件 ID (eventId, evt_uuid) —— 去重键 (source, eventId)

客户端幂等键 (idempotencyKey)
  └─ 命令去重键 (tenant, botAppId, idempotencyKey) + payloadHash
       └─ 平台原生幂等（如果有）→ 否则 unknown 不自动重发
```

| 平台 | 平台消息 ID | 客户端幂等 | 自环风险 |
|---|---|---|---|
| OneBot 11 | `message_id` int32 | 无 | `self_id`；自身消息可能回传（事件名未核实） |
| OneBot 12 | `message_id`；事件 `id` | 无 | 同上（未核实） |
| Matrix | `event_id` 服务端生成 | `txnId` | 自身事件出现在 `/sync` |
| Slack | `channel` + `ts` | 无显式（`client_msg_id` 未核实） | 自身消息出现在事件流 |
| Telegram | `message_id` 仅 chat 内唯一 | 无 | bot 是否收到自身消息未核实 |
| 飞书 | `message_id` `om_...` | `uuid`，1 小时/50 字符 | 用 `sender_type=bot` 过滤 |
| 企业微信应用 | 入站 `MsgId`；出站 `msgid` | `enable_duplicate_check` | 无（回调只推用户消息） |
| 企业微信客服 | `msgid`，调用方可指定 | 原生 `msgid` | `origin=5` 过滤客服/系统消息 |
| 微信公众号 | `MsgId` 64 位 | 无 | 无 |
| 钉钉 | `msgId` 加密 | 无（未核实） | 无（回调只推用户消息） |
| QQ 官方 | 事件 `d.id` = `msg_id` | `msg_id` + `msg_seq` 去重 | 被动回复，无自发回传 |

**去重键建议**：

- 入站消息：`(tenantId, connectionId, conversationId, nativeMessageId)` 唯一；这是「同一条平台消息只入账一次」。
- 入站事件：`(tenantId, source, eventId)` 唯一；`source` 至少包含 connection，避免不同账号同 ID 碰撞。
- 出站命令：`(tenantId, botAppId, idempotencyKey)` 唯一，并保存 `payloadHash`；同键不同 payload 返回冲突。
- 不要用 `nativeMessageId` 单独做全局去重；不同会话可能复用同一个 ID（尤其 Telegram/OneBot）。
- 不要用 `eventId` 代替 `messageId`；一个消息可能产生多个事件（created/updated/deleted）。

**自环防护**：

- 事件里显式带 `direction`（`inbound`/`outbound`/`system`/`unknown`）和 `sender.isSelf`。
- OneBot 用 `self_id` 比较；Matrix 用当前用户 ID；Slack 用 `bot_id`/`subtype`；飞书用 `sender_type=bot`；Telegram 用 bot id；微信客服用 `origin=5`。
- 机器人路由默认不处理 `outbound` 或 `isSelf=true` 的消息；跨平台桥接必须带 `causation.eventId`、`causation.originAppId`、`hopCount` 和已访问路由。
- 不能只靠 messageId 去重阻止回声：回声可能是同一条消息的另一个事件，ID 不同；也可能平台重新生成了 ID。

**客户端幂等键的语义**：

- 由调用方生成，作用域是 `(tenant, botApp)`；AllBot 不解析内容。
- 相同键 + 相同规范化 payload：返回原命令（replay）。
- 相同键 + 不同 payload：`409 IDEMPOTENCY_CONFLICT`。
- 平台有原生幂等就映射（飞书 `uuid`、微信客服 `msgid`、Matrix `txnId`、企业微信 `enable_duplicate_check`、QQ `msg_id`+`msg_seq`）；没有就进入 `unknown`，不自动重发。

### 3.8 时间：精度、时区、可信度，统一用什么格式？

**平台时间格式**：

| 平台 | 字段 | 精度/格式 |
|---|---|---|
| OneBot 11 | `time` | int64；规范未写单位，实现为 Unix 秒（未核实） |
| OneBot 12 | `time` | float64 Unix 秒（可带小数） |
| Matrix | `origin_server_ts` | 毫秒 |
| Slack | `ts` | 字符串 `秒.微秒`，如 `"1405894322.002768"` |
| Telegram | `date`、`edit_date` | Unix 秒 |
| 飞书 | `create_time`、`update_time` | 毫秒（字符串） |
| 企业微信应用 | `CreateTime` | Unix 秒 |
| 企业微信客服 | `send_time` | Unix 秒（项目代码） |
| 微信公众号 | `CreateTime` | Unix 秒 |
| 钉钉 | `createAt` | 毫秒（字符串） |
| QQ 官方 | `timestamp` | 项目按 >1e12 为毫秒，否则秒；官方格式未核实 |
| CloudEvents | `time` | RFC3339 |

**统一格式**：

- 用 **RFC3339 UTC 毫秒**：`2026-11-13T10:00:00.000Z`。
- 秒级平台补 `.000Z`，不伪造毫秒精度；额外带 `timePrecision: "s" | "ms" | "us"`。
- 保留 `nativeTime` 原始字符串/数字，诊断时可见。
- `occurredAt` 是平台声称的时间；`receivedAt` 是 AllBot 接收时间，必填。
- 平台时间可能时钟漂移、批量拉取乱序、同一毫秒多条；排序/回放用 `cursor` 和 `receivedAt`，`occurredAt` 只用于展示和同会话内的近似排序。
- 如果平台只给本地时间且无时区（本次调研的平台基本都是 Unix 时间戳或毫秒，不涉及），必须带 `timezone: "unknown"` 并保留原始值，不能猜。

**可信度标记**：可选 `timeSource: "platform" | "allbot" | "inferred"`。`occurredAt` 缺失时不要用 `receivedAt` 冒充；ABP 已允许 `occurredAt` 缺失，这是对的。

---

## 4. 信封与传输

### 4.1 现有 envelope 与 CloudEvents 对照

现有 ABP 事件信封（`docs/abp-v0.1-design.md` §9.1）：

```json
{
  "protocolVersion": "0.1",
  "eventId": "evt_01J...",
  "eventType": "message.created",
  "source": { "channelId": "onebot", "connectionId": "conn_01J..." },
  "occurredAt": "2026-11-12T10:00:00.000Z",
  "receivedAt": "2026-11-12T10:00:00.120Z",
  "cursor": "1842",
  "data": {}
}
```

| CloudEvents | 现有 envelope | 差异与建议 |
|---|---|---|
| `id` | `eventId` | 语义相同；确保 `(source, eventId)` 唯一。保留 `eventId` 名字 |
| `source` | `source` 对象 | CloudEvents 要求 URI-reference；严格绑定时映射为 `allbot://connections/<connectionId>`，`channelId` 放扩展属性 |
| `specversion` | `protocolVersion` | **语义不同**：`specversion` 是 CloudEvents 版本，`protocolVersion` 是 ABP 版本。严格绑定需同时带两个 |
| `type` | `eventType` | 语义相同；可加反向域名前缀，如 `cn.allbot.message.created` |
| `time` | `occurredAt` | 语义相同；`receivedAt` 是 CloudEvents 没有的扩展 |
| `subject` | 无 | 建议加，值用 `conversationId` 或 `messageId` |
| `datacontenttype` | 无 | 建议默认 `application/json` |
| `dataschema` | 无 | 建议加，指向事件 JSON Schema |
| `data` | `data` | 相同 |
| 无 | `cursor` | CloudEvents 没有；这是 AllBot 回放/ACK 的核心，保留为扩展 |
| 无 | `receivedAt` | 保留为扩展 |

**结论**：现有 envelope 比 CloudEvents 多了 `protocolVersion`、`receivedAt`、`cursor` 和结构化 `source`；少了 `specversion`、`datacontenttype`、`dataschema`、`subject`。**不要用 CloudEvents 替换现有信封**，因为：

1. CloudEvents 没有 `cursor`，无法表达 AllBot 的单调事件位置和断点续传。
2. `protocolVersion` 与 `specversion` 不是一回事；混用会让「ABP 0.1」和「CloudEvents 1.0」互相冒充。
3. 现有 `source` 是结构化对象，对多租户/多连接更直观；CloudEvents 的 URI 形式需要额外编码。

**建议**：保留现有信封，增加可选字段 `subject`、`datacontenttype`、`dataschema`；提供 `cloudEvents` 兼容模式，把 `eventId` 映射 `id`、`eventType` 映射 `type`、`occurredAt` 映射 `time`、`source` 映射 URI、`cursor`/`receivedAt` 作为扩展属性。严格 CloudEvents 绑定放到后续版本，不作为 0.1 的前置条件。

### 4.2 HTTP JSON + SSE 是否足够？

**页面侧足够。** 当前实现（`packages/server/src/sse.js:36-73`）：

- SSE 帧：`id: <cursor>`、`event: event`、`data: {cursor, eventType, conversationId, messageId, receivedAt}`。
- 支持 `afterCursor` / `Last-Event-ID` 回放；`ready` 事件带当前 cursor；心跳 `: ping`；`retry: 3000`。
- 轮询 `event_log`，每 750ms 一次；不是平台推送，但对人工收件箱足够。

SSE 的优点：

- 单向服务器推送，浏览器 `EventSource` 自动重连；`Last-Event-ID` 天然适配 cursor。
- HTTP 基础设施友好，代理/鉴权/Cookie 都可复用；实现简单。
- 页面侧的命令本来就是「POST 一条命令 + 等结果」，不需要双向长连接。

已知限制与处理：

- `EventSource` 不能自定义 `Authorization` 头；当前用 Cookie 会话，正好规避。若用 Bearer token，需要 query token（注意日志脱敏）或改用 fetch-stream。
- 浏览器同域 HTTP/1.1 连接数有限；SSE 占一个长连接，页面其他请求要控制。HTTP/2 下不是问题。
- 代理可能缓冲；当前已设 `x-accel-buffering: no`、`cache-control: no-transform`。
- SSE 没有应用层 ACK；当前用 cursor + 事件日志，业务处理完成需要单独的 ACK/游标（ABP 已有 `/ack` 设计）。
- 当前 SSE 只推摘要，不推完整消息；页面需要再拉消息。这是有意的轻量设计，不是缺陷；如果要做「零刷新」，可以把 `message.created` 的完整 `data` 放进 SSE。

**结论**：页面收件箱、机器人 Gateway、低频命令都用 HTTP JSON + SSE；不需要为了「实时」上 WebSocket。

### 4.3 WebSocket 在什么情况下才需要？

需要 WebSocket 的场景：

1. **用户侧 connector 反向接入**：个人账号渠道（OneBot、catbus 五平台、wechat_auto）在用户 NAT 后面，服务器无法主动连；反向 WebSocket 是唯一可行方向。项目已在 `web-deployment-decisions.md` 决定。
2. **高频双向实时增强**：typing indicator、presence、光标/已读的亚秒级同步；SSE + POST 也能做，但每条命令一个 HTTP 请求，开销和延迟更高。
3. **二进制/大文件流**：媒体分片、屏幕共享、语音流；HTTP 上传/下载通常更合适，但双向流需要 WS/WebRTC。
4. **多路复用与低延迟 fanout**：一个连接承载多个订阅/频道，服务器主动推大量小事件；SSE 每个页面一个连接也可，但连接数多时 WS 更省。
5. **平台侧要求长连接**：OneBot 正向/反向 WS、钉钉 Stream、QQ 网关——这些是 **southbound provider 内部**，不是页面协议，不应成为 ABP 页面传输的理由。

**结论**：ABP 页面侧先只做 HTTP JSON + SSE；WebSocket 作为后续可选 binding，优先用于 connector 和实时增强。不要因为「聊天软件都用 WS」就上 WS；当前瓶颈是消息模型，不是传输。

---

## 5. 建议的统一段类型清单

### 5.1 设计原则

1. **小闭集**：标准段类型控制在 12–14 个；平台专属内容用 `custom`，不无限扩张。
2. **段是 tagged union**：每个段有 `type` 和该类型的字段；未知字段忽略，未知类型入站转 `unsupported`、出站拒绝。
3. **段数组有序**：顺序就是渲染顺序；`text` 与 `mention` 可以交替。
4. **消息级元数据独立**：`replyTo`、`direction`、`causation` 不放进段。
5. **媒体引用独立**：所有媒体段共享同一个 `media` 对象。
6. **能力优先**：发送前查 capability，发送时再查；不靠「平台名 + 版本」推断。
7. **入站宽容、出站严格**：入站未知段不丢消息；出站未知段默认拒绝。
8. **纯文本摘要必填**：`message.text` 从段数组确定性生成，供搜索/通知/`alt_message`。

### 5.2 通用形状

```json
{
  "type": "image",
  "id": "seg_01J...",
  "media": { "...": "媒体引用对象" },
  "alt": "一张示意图",
  "caption": "图 1"
}
```

- `id` 可选，段级稳定标识，用于降级记录/编辑定位；不参与平台映射。
- 段类型字段直接放在段上（与 OneBot 的 `data` 嵌套不同）；映射 OneBot 时 provider 再包成 `{type, data}`。这样公共模型更扁平，避免所有段都套一层 `data`。

### 5.3 段类型表

| 段类型 | 字段 | 无损映射到 | 需要降级/有损 |
|---|---|---|---|
| `text` | `text`；`format?`（`plain` 默认 / `markdown`） | 所有平台（纯文本）；Markdown 在 Slack mrkdwn、飞书 post/md、钉钉 markdown、Telegram MarkdownV2/HTML、Matrix formatted_body 可部分保留 | 企业微信/微信客服/公众号/OneBot 纯文本；Markdown 方言差异大，需按平台子集转换，失败降 plain |
| `mention` | `userId`；`name?` | OneBot 11/12、飞书、钉钉、Slack、Matrix、Telegram（entities）、QQ 官方（待核实） | 企业微信应用/客服、公众号（1:1）降为 `@name` 文本或丢弃；无群上下文时丢弃 |
| `mention_all` | 无 | OneBot 11/12、飞书、钉钉、Slack、Matrix（需权限）、QQ 官方（待核实） | Telegram 不支持；企业微信/客服/公众号不支持；降为文本 `@all` 或丢弃 |
| `image` | `media`；`alt?`；`caption?` | OneBot 11/12、Matrix、Telegram、飞书、企业微信应用/客服、公众号、Slack（image block/文件） | 钉钉 Webhook 无 image（API 有）；Slack 无文件上传时只能用 URL；都需 mime/size 探测 |
| `video` | `media`；`caption?`；`durationMs?` | OneBot、Matrix、Telegram、飞书、企业微信应用/客服、公众号、Slack（video block） | 钉钉 Webhook 无 video；QQ 频道不支持文件/视频（部分） |
| `audio` | `media`；`kind?`（`voice` 默认 / `music`）；`title?`；`durationMs?` | OneBot（record）、Matrix（m.audio）、Telegram（voice/audio）、飞书（audio）、企业微信（voice）、企业微信客服（voice）、公众号（voice） | Slack 无原生音频（文件上传）；钉钉只有入站 audio，出站无；QQ 支持语音但文件/音乐形态不同 |
| `file` | `media`；`filename?`；`caption?` | Matrix（m.file）、Telegram（document）、飞书（file）、企业微信（file）、企业微信客服（file）、Slack（文件上传）、OneBot（file 扩展） | 公众号无文件；钉钉 Webhook 无文件；QQ 频道不支持文件；需文件名/大小 |
| `sticker` | `kind`（`face`/`sticker`/`emoji`）；`id?`；`media?`；`alt?` | OneBot（face）、Telegram（sticker）、飞书（sticker）、QQ 官方（face，待核实） | Matrix 无标准 sticker（可转 image）；Slack/企业微信/公众号降为图片或文本 emoji |
| `location` | `latitude`；`longitude`；`title?`；`address?` | OneBot、Matrix（m.location）、Telegram、企业微信应用/客服 | 飞书无原生 location（用卡片/链接/文本）；Slack 用文本/链接；公众号只入站；钉钉用文本/链接 |
| `link` | `url`；`title?`；`description?`；`thumbnail?` | 企业微信应用（link）、企业微信客服（link）、钉钉（link）、公众号（入站 link）、Slack（attachment/unfurl）、飞书（post `a`/卡片）、Matrix（文本 HTML）、Telegram（文本+预览）、OneBot（share 段） | 部分平台只能转 `text` + URL；预览不可控；卡片式 link 需 `card` |
| `card` | `title?`；`subtitle?`；`theme?`；`blocks[]`；`actions?`；`fallbackText` | Slack Block Kit（子集）、飞书 interactive（子集）、钉钉 actionCard（子集）、Telegram inline keyboard（仅 actions）、企业微信 template_card（子集） | Matrix/OneBot/公众号/企业微信客服降为 `text`；QQ ark 仅入站、出站需转文本；`card` 的布局/表格/轮播不承诺跨平台 |
| `custom` | `platform`；`schema`；`payload`；`fallbackText` | 仅同一平台原样透传（provider 声明支持时） | 跨平台必须降级为 `fallbackText` 或拒绝；不能假装通用 |
| `unsupported` | `nativeType`；`summary`；`rawRef?` | 仅入站 | 出站禁止；只用于保留未知平台段 |

**关于 `card` 的边界**：`card.blocks` 只建议以下子集，避免变成第二个 Block Kit：

```json
{
  "type": "card",
  "title": "订单通知",
  "subtitle": "订单 #123",
  "theme": "default",
  "blocks": [
    { "type": "text", "text": "您的订单已发货", "format": "plain" },
    { "type": "fields", "fields": [{ "label": "运单号", "value": "SF123" }] },
    { "type": "image", "media": { "...": "..." }, "alt": "商品图" },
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

不支持卡片的平台，直接发 `fallbackText`；只支持按钮的平台（Telegram inline keyboard），发 `fallbackText` + `actions`。

### 5.4 媒体引用对象（最终建议）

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

**必须包含**（协议校验）：

- `kind`；
- 恰好一个引用：`url` / `native` / `uploadId` / `data`；
- `mime`；
- `size`（字节）。

**按段类型/场景必填**：

- `image`/`video`：`width`、`height`；
- `audio`/`video`：`durationMs`；
- `file`：`filename`；
- AllBot 落盘/缓存：`sha256`；
- `native` 或临时 `url`：`expiresAt`；
- 可选：`thumbnail`、`native.connectionId`（`native` 时必填）。

**明确禁止**：

- 公共协议中的 `file://` 或本地绝对路径；
- 把 A connection 的 `native` 引用发给 B connection；
- 无 `mime`/`size` 的 `base64`；
- 超过大小阈值的 `base64`（建议 256 KiB 上限，具体值由配置决定）。

### 5.5 消息级字段：`replyTo` 与文本摘要

```json
{
  "messageId": "msg_01J...",
  "nativeId": "99881",
  "direction": "inbound",
  "sender": {
    "senderId": "contact_01J...",
    "nativeId": "123456789",
    "displayName": "测试账号",
    "isSelf": false
  },
  "segments": [
    { "type": "mention", "userId": "user_01J...", "name": "张三" },
    { "type": "text", "text": " 你看下这张图" },
    { "type": "image", "media": { "...": "..." }, "alt": "订单截图" }
  ],
  "text": "@张三 你看下这张图[图片]",
  "replyTo": {
    "messageId": "msg_01H...",
    "nativeMessageId": "99880",
    "mode": "quote",
    "fallbackText": "> 上一张订单截图"
  }
}
```

- `text` 是确定性摘要：`text` 段原样、`mention` 转 `@name`、媒体转 `[图片]`/`[视频]`/`[语音]`/`[文件]`、`card` 用 `fallbackText`、`custom` 用 `fallbackText`、`unsupported` 用 `summary`。
- `segments` 是事实源；`text` 不能反向重建段。
- `replyTo` 是消息级；从 OneBot 的 `reply` 段提升，映射回去时再生成段。
- 不再单独维护 `media[]`；如需索引，可由 `segments` 派生，写入存储时冗余一份供查询。

### 5.6 事件类型建议

在现有 `message.created`、`command.status`、`connection.status` 基础上，预留：

| 事件 | 载荷 | 说明 |
|---|---|---|
| `message.updated` | `messageId`, `nativeMessageId`, `revision`, `segments`, `text`, `occurredAt` | 整条替换，不是 diff |
| `message.deleted` | `messageId`, `nativeMessageId`, `operator?`, `occurredAt` | 墓碑，不保留内容 |
| `message.read` | `messageId`, `userId`, `readAt`, `upToMessageId?` | 已读回执 |
| `message.reaction` | `messageId`, `userId`, `emoji`, `action`（add/remove） | 可选，后续版本 |
| `connection.status` | `connectionId`, `state`, `reason?` | 已有设计 |
| `command.status` | `commandId`, `status`, `attempt?`, `error?` | 已有设计 |

规则：

- 未知事件类型：记录并跳过，不中断订阅（ABP 已有）。
- 编辑/撤回/已读不能用 `message.created` 模拟。
- `message.updated` 的 `revision` 必须单调；乱序到达的旧 revision 丢弃。
- `message.deleted` 后不再接受 `message.updated`；迟到的更新按 tombstone 处理。

### 5.7 capability 建议

在现有 `defineProvider` 的 `capabilities.chatTypes` + `media.inbound/outbound` 基础上扩展（不要求一次实现）：

```json
{
  "capabilities": {
    "chatTypes": ["dm", "group"],
    "segments": {
      "send": ["text", "image", "file"],
      "receive": ["text", "image", "file", "unsupported"]
    },
    "mentions": { "users": true, "all": false, "requiresGroup": true },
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

- `maxTextLength.unit` 必须声明：`codepoints` / `utf16` / `bytes`。Telegram 的 entity 偏移是 UTF-16；企业微信是字节；OneBot 通常按字符。不声明单位就会在边界上错。
- `media` 的 mime 列表用 `*` 表示任意；不要用空数组表示「未知」。
- 能力是动态交集：provider 声明 ∩ 实现版本 ∩ 账号权限 ∩ 会话上下文 ∩ 路由策略；发送前必须再查。

### 5.8 平台映射速查

| 段 | OneBot 11 | OneBot 12 | Matrix | Slack | Telegram | 飞书 | 企业微信 | 公众号 | 钉钉 | QQ 官方 |
|---|---|---|---|---|---|---|---|---|---|---|
| `text` | text | text | m.text | section/mrkdwn | sendMessage | text/post | text | text | text/markdown | 0 |
| `mention` | at | mention | m.mentions | `<@U>` | entities | `<at>` | 无 | 无 | at | 待核实 |
| `mention_all` | at all | mention_all | @room | `<!channel>` | 无 | `<at all>` | 无 | 无 | isAtAll | 待核实 |
| `image` | image | image | m.image | image block | sendPhoto | image | image | image | API image | 7 media |
| `video` | video | video | m.video | video block | sendVideo | media | video | video | 无（Webhook） | 7 media |
| `audio` | record | voice/audio | m.audio | 文件上传 | sendVoice/sendAudio | audio | voice | voice | 入站 audio | 7 media |
| `file` | file | file | m.file | 文件上传 | sendDocument | file | file | 无 | 无（Webhook） | 7 media |
| `sticker` | face | 扩展 | 转 image | 转 image | sendSticker | sticker | 转图片/文本 | 文本 | 无 | face（待核实） |
| `location` | location | location | m.location | 文本/链接 | sendLocation | 卡片/文本 | location | 入站 | 文本/链接 | 待核实 |
| `link` | share | 扩展 | 文本 HTML | attachment | 文本+预览 | post `a`/card | link | 入站 link | link | 待核实 |
| `card` | 扩展 | 扩展 | custom | blocks | inline keyboard（部分） | interactive | template_card | 无 | actionCard | ark（入站） |
| `custom` | 同平台 | 同平台 | 同平台 | 同平台 | 同平台 | 同平台 | 同平台 | 同平台 | 同平台 | 同平台 |

「原样」仅在同一平台/同一 provider 内成立；跨平台必须 `fallbackText`。

### 5.9 不建议进入 0.1 的类型

- `divider` 作为顶层段：放进 `card.blocks`；很多平台没有独立分割线。
- `reaction` 作为段：它是动作/事件，不是消息内容。
- `poke`/`shake`/`dice`/`rps`：平台专属互动，放 `custom` 或后续扩展。
- `forward`/`node`：合并转发结构复杂，先用 `custom` 或 `messageIds` 引用；等有真实需求再标准化。
- `contact`/`share_chat`/`share_user`：用 `card` 或 `custom`；不要为每个平台加段。
- `html`：不要作为段类型；HTML 是渲染格式，放 `text.format` 或 `card` 的受控子集；直接传 HTML 有 XSS 风险。
- `file://`/本地路径：永远不进公共协议。

---

## 6. 与当前 AllBot 代码的差距

### 6.1 现有实现

- `packages/core/index.js:102-142`：`normalizeInbound` 保留 `segments` 原样数组，`media` 原样数组；`messageStr` 是纯文本；没有段类型校验。
- `packages/core/index.js:325-344`：`send` 只调用 `provider.outbound.sendText`，没有段发送。
- `packages/provider-onebot/index.js:5-30`：`segmentsToText` 把段转文本，`toDraft` 在 `:46` 把原始 OneBot 段数组放进 `segments`；这是目前唯一保留原始段的 provider。
- `packages/provider-feishu/index.js:49-70`：只取 `text`，其他类型转 `[类型]` 占位。
- `packages/provider-dingtalk/index.js:5-17`：只取 `text.content`，其他转占位。
- `packages/provider-wecom-kf/index.js:40-52`：只取 `text.content`，其他转占位。
- `packages/provider-mp/index.js:40-54`：只取 `text` 的 `Content`，其他转占位。
- `packages/provider-qqbot/index.js:14-28`：只取 `content`，附件没有进 `segments`。
- `packages/store-sqlite/index.js:432-455`：`segments_json` / `media_json` 原样存；没有 schema 校验。
- `packages/server/src/sse.js:39-59`：SSE 只推摘要（`cursor`/`eventType`/`conversationId`/`messageId`/`receivedAt`），页面再拉消息。

### 6.2 建议的迁移顺序（研究建议，不是本轮实施）

1. **冻结 schema**：先写段类型 JSON Schema + 黄金样本；不改 provider；用 conformance 测试保证现有 290 条不退化。
2. **OneBot 11 归一化**：把 OneBot 段映射到统一段（text/mention/mention_all/image/audio/video/file/sticker/location/link/replyTo）；保留 `raw`。
3. **入站媒体引用**：飞书/企业微信/公众号/钉钉/QQ 把 `image_key`/`media_id`/`MediaId`/`picUrl` 转成 `media.native` 或 `media.url`；补 mime/size（能拿到就填，拿不到标记 `unknown`）。
4. **出站段发送**：先 OneBot（段数组最自然），再 Telegram/Matrix（一类型一方法时选主段），再飞书/企业微信（media_id 上传）。
5. **fallbackPolicy**：先在 Gateway/命令层实现 `reject`/`text`/`drop` 和 `transformations` 记录；provider 只负责声明能力。
6. **卡片/自定义**：`card` 子集先支持 Slack/飞书/钉钉 actionCard；`custom` 只做同平台透传。
7. **编辑/撤回/已读**：先冻结事件名和字段，按 provider 能力逐个实现；不要把不支持写成支持。
8. **测试**：每个段类型至少一组「无损映射」和一组「降级」契约测试；补自环、幂等、时间归一化、媒体过期、未知段、超长文本。

### 6.3 不要做的事

- 不要把所有平台都塞进 OneBot 的 `{type,data}` 形状；那是映射目标，不是统一模型。
- 不要把 `message.text` 当富媒体事实源；它只是摘要。
- 不要为「支持卡片」引入完整 Block Kit/飞书卡片 schema；只做子集 + `custom`。
- 不要在 provider 里做去重/重试/路由；这些仍归 core。
- 不要在没有 capability 检查的情况下「尝试发送，失败再降级」；那会把平台错误当成降级信号。

---

## 7. 未核实清单

以下条目在本次调研中没有拿到官方原文或只拿到社区镜像，正式实现前必须补证：

1. **OneBot 11 `time` 单位**：规范页只写时间戳，未写秒/毫秒；社区实现和示例为秒。**未核实**。
2. **OneBot 11 `mark_msg_as_read`**：属于隐藏 API，官方公开 API 页未列。**未核实**。
3. **OneBot 12 撤回/编辑通知事件**：标准段页未定义，notice 页未逐字核对。**未核实**。
4. **Matrix `m.location` 字段**：只确认 msgtype 名称，`geo_uri` 结构未逐字抓取。**未核实**。
5. **Matrix `@room` 权限规则**：未逐字核对 power level 要求。**未核实**。
6. **Slack `thread_ts` 回复语义**：未在抓取页逐字确认；线程回复与任意消息引用的区别需补证。**未核实**。
7. **Slack bot 已读回执 / `client_msg_id` 幂等**：未找到官方 API。**未核实**。
8. **Telegram bot 是否收到自身发送的消息**：官方页未逐字说明。**未核实**。
9. **Telegram 已读回执**：Bot API 未见方法。**未核实**。
10. **飞书 interactive card 的 fallback 字段**：卡片 JSON 是否有官方 fallback 字段，未逐字核对。**未核实**。
11. **飞书 `uuid` 超过 1 小时后的行为**：官方只说 1 小时内至多一次，之后是否可复用未说明。**未核实**。
12. **企业微信入站 XML 字段**：本次抓取到社区镜像，官方 `path/90239` 正文未逐字核对。**未核实**。
13. **企业微信出站 `media_id` 有效期**：入站图片标称 3 天；出站临时素材是否同为 3 天，未逐字核对。**未核实**。
14. **企业微信已读回执**：未找到官方 API。**未核实**。
15. **企业微信客服撤回/已读**：未找到官方 API。**未核实**。
16. **公众号客服消息 48 小时窗口**：搜索结果提到异步走客服消息，官方正文未逐字核对。**未核实**。
17. **公众号撤回**：未找到官方 API。**未核实**。
18. **钉钉消息撤回/编辑/已读/幂等**：官方页未逐字核对。**未核实**。
19. **钉钉 `sessionWebhook` 有效期**：社区/文档说约 1 小时，`sessionWebhookExpiredTime` 字段明确存在；具体时长以返回值为准。**部分核实**。
20. **QQ 官方 markdown @ 语法、撤回、时间格式**：官方消息类型页未覆盖，需补证。**未核实**。

---

## 8. 参考来源清单

### 官方规范与文档

- OneBot 11 消息段：<https://github.com/botuniverse/onebot-11/blob/master/message/segment.md>
- OneBot 11 公开 API：<https://github.com/botuniverse/onebot-11/blob/master/api/public.md>
- OneBot 11 消息事件：<https://github.com/botuniverse/onebot-11/blob/master/event/message.md>
- OneBot 11 通知事件：<https://github.com/botuniverse/onebot-11/blob/master/event/notice.md>
- OneBot 12 消息段：<https://12.onebot.dev/interface/message/segments/>
- OneBot 12 消息数据类型：<https://12.onebot.dev/interface/message/type/>
- OneBot 12 事件：<https://12.onebot.dev/connect/data-protocol/event/>
- Matrix Client-Server API：<https://spec.matrix.org/latest/client-server-api/>
- Matrix `m.image` schema：<https://github.com/matrix-org/matrix-spec-proposals/blob/5b12e2cfef515d917d36375f925472e990d0d2eb/event-schemas/schema/m.room.message%23m.image>
- Matrix content repository：<https://github.com/matrix-org/matrix-spec/blob/b9c3d5ed3b0b46b2b025b4a427119036bc9ed71a/content/client-server-api/modules/content_repo.md>
- Matrix rich replies：<https://github.com/matrix-org/matrix-spec/blob/main/content/client-server-api/modules/rich_replies.md>
- Matrix event replacements：<https://github.com/matrix-org/matrix-spec/blob/main/content/client-server-api/modules/event_replacements.md>
- Matrix receipts：<https://github.com/matrix-org/matrix-spec/blob/main/content/client-server-api/modules/receipts.md>
- Slack Block Kit blocks：<https://docs.slack.dev/reference/block-kit/blocks>
- Slack section block：<https://docs.slack.dev/reference/block-kit/blocks/section-block>
- Slack legacy attachments：<https://docs.slack.dev/legacy/legacy-messaging/legacy-secondary-message-attachments/>
- Slack `chat.update`：<https://docs.slack.dev/reference/methods/chat.update>
- Slack `chat.delete`：<https://docs.slack.dev/reference/methods/chat.delete>
- Telegram Bot API：<https://core.telegram.org/bots/api>
- 飞书消息内容 JSON：<https://open.feishu.cn/document/server-docs/im-v1/message-content-description/create_json>
- 飞书发送消息：<https://open.feishu.cn/document/server-docs/im-v1/message/create>
- 飞书接收消息事件：<https://open.feishu.cn/document/server-docs/im-v1/message/events/receive>
- 飞书回复消息：<https://open.larksuite.com/document/server-docs/im-v1/message/reply>
- 飞书编辑消息：<https://open.larkoffice.com/document/server-docs/im-v1/message/update>
- 飞书消息已读状态：<https://open.feishu-pre.cn/document/server-docs/im-v1/message/read_users>
- 企业微信应用消息：<https://developer.work.weixin.qq.com/document/path/90236>
- 企业微信接收消息：<https://developer.work.weixin.qq.com/document/path/90239>
- 企业微信客服发送消息：<https://developer.work.weixin.qq.com/document/path/94677>
- 企业微信撤回应用消息：<https://developer.work.weixin.qq.com/document/path/94947>
- 公众号接收普通消息：<https://developers.weixin.qq.com/doc/service/guide/product/message/Receiving_standard_messages.html>
- 公众号被动回复用户消息：<https://developers.weixin.qq.com/doc/service/guide/product/message/Passive_user_reply_message>
- 钉钉机器人接收消息：<https://open.dingtalk.com/document/robots/receive-message>
- 钉钉消息类型与数据格式：<https://open.dingtalk.com/document/group/message-types-and-data-format>
- 钉钉机器人回复/发送消息：<https://help.dingtalk.io/zh/open/dingstart/robot-reply-and-send-messages>
- QQ 官方消息类型：<https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/type/overview.html>
- QQ 官方发送单聊消息：<https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_openid_messages.post.html>
- CloudEvents 核心规范：<https://github.com/cloudevents/spec/blob/main/cloudevents/spec.md>
- CloudEvents JSON format：<https://github.com/cloudevents/spec/blob/main/cloudevents/formats/json-format.md>
- WHATWG Server-Sent Events：<https://html.spec.whatwg.org/multipage/server-sent-events.html>
- RFC 6455 WebSocket：<https://www.rfc-editor.org/rfc/rfc6455>

### 本地代码与文档

- `docs/abp-v0.1-design.md`：事件信封、Command、Capability、fallbackPolicy、SSE 绑定
- `docs/handoff-current-state.md`：当前状态与下一步
- `packages/core/index.js:102-142`：`normalizeInbound`
- `packages/core/index.js:325-344`：`send`（仅 `sendText`）
- `packages/provider-onebot/index.js:5-52`：OneBot 段转文本与原始段保留
- `packages/provider-feishu/index.js:49-70`：飞书只取 text
- `packages/provider-dingtalk/index.js:5-17`：钉钉只取 text
- `packages/provider-wecom-kf/index.js:40-52`：微信客服只取 text
- `packages/provider-mp/index.js:40-54`：公众号只取 text
- `packages/provider-qqbot/index.js:14-28`：QQ 官方只取 content
- `packages/store-sqlite/index.js:432-455`：`segments_json` / `media_json`
- `packages/server/src/sse.js:39-59`：SSE 摘要帧
