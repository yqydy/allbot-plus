# AMS v1 逐渠道映射表

> **状态**：Draft 1.0（配合 [AMS v1 协议](ams-v1-protocol.md)）
> **日期**：2026-11-17
> **用途**：回答「这个渠道的入站字段怎么变成 AMS」「AMS 的段怎么变成平台请求」「哪些能力必须降级」。
> **证据**：所有平台结论来自 [官方六渠道取证](research/channel-protocols-official.md)、[协议/CLI 取证](research/channel-protocols-protocol-cli.md)、[planned/webhook 取证](research/channel-protocols-planned-webhook.md)。

图例：`✅` 原生支持；`◐` 需要降级或仅部分支持；`✗` 不支持；`—` 渠道尚未实现（planned/unavailable）；`?` 未核实。

---

## 1. 总表

| # | 渠道 | 入站形态 | 出站形态 | 文本上限 | 频控 / 窗口 | 媒体 | 回执 / 撤回 |
|---|---|---|---|---|---|---|---|
| 1 | `qqbot` | HTTP Webhook（Ed25519）或 WS 网关 | HTTPS OpenAPI，被动回复带 `msg_id` + `msg_seq` | 未给出数值（**未核实**） | 被动 C2C 60 分钟/4 次、群 5 分钟/5 次；文字子频道 5 条/秒；主动推送受限（官方 2026-07 文档仍列每日上限，2025-04-21 曾停止） | 图片/视频/语音；文件出站暂不开放 | 无已读；频道有删除/撤回事件 |
| 2 | `wecom_kf` | 回调 XML+AES → `sync_msg` 拉取 | `kf/send_msg` | 2048 字节 | 用户消息后 48 小时/5 条；`sync_msg` token 10 分钟、可拉 3 天 | 图片/语音/视频/文件，`media_id` | 有撤回事件；无已读 |
| 3 | `wecom` | 回调 XML+AES | `message/send`（带 `agentid`） | 2048 字节 | 每应用每日额度；每成员 30 次/分、1000 次/时；回调 5 秒/重试 3 次 | 图片/语音/视频/文件/图文/卡片 | 24 小时内可撤回；无已读 |
| 4 | `feishu` | HTTP Webhook 或 WS 长连接 | `im/v1/messages` / `reply` | 文本 150 KB；卡片/富文本 30 KB | 1000 次/分、50 次/秒；单用户/群 5 QPS；`uuid` 1 小时幂等 | 图片 10 MB、文件 30 MB，先上传 | 单聊已读；有撤回事件 |
| 5 | `dingtalk` | Stream WS | 回复 POST `sessionWebhook`；主动走 `/v1.0/robot/...`；@ 仅 webhook 窗口（`at.atUserIds`），主动发送不支持 | `msgParam` ≤ 15000 字节 | 未 ACK 重推；`send.too.fast` | 图片仅公网 URL（`mediaId` 未接入）；语音/文件/视频仅入站 | 有已读查询、撤回 API |
| 6 | `onebot` | 正向/反向 WS、HTTP POST | `send_private_msg` / `send_group_msg` / `send_msg` | 协议端决定 | 默认 500ms 间隔（`_rate_limited`） | 全套段；`file` 支持文件名/`file://`/URL/base64 | 撤回 `delete_msg`；无已读/编辑 |
| 7 | `xianyu` | CLI `msg listen -o jsonl` | CLI `msg send --item/--to/--conversation` | CLI 决定 | 继承 catbus 风控 | 文字 + `--image`；**不支持视频** | 撤回/已读/删除 planned |
| 8 | `taobao` | 同上（Cookie 登录） | `msg send --item/--conversation`，**不支持 `--to`**；纯数字商品 ID / 淘宝·天猫·`tb.cn` 链接走 `--item` | 同上 | 同上 | 文字 + `--image`（可多张）；不支持视频 | 同上 |
| 9 | `xhs` | 同上 | `msg send --to/--conversation`，**只能单聊**；`group:` 会话在 provider 层直接 `UNSUPPORTED` | 同上 | 同上 | **只支持文本**；图片/视频入站无 URL 时降级 `unsupported` | 已读/撤回/删除已实现 |
| 10 | `douyin` | 桌面 IM SDK（`@alemonjs/douyin`）+ `scripts/douyin-bridge` 子进程 | bridge `send --conversation` + `--text/--image/--file` | SDK 决定 | 账号风控 | 文字 + 图片/文件；视频入站降级 | 撤回/已读/列表 planned（SDK 有历史/撤回能力，尚未接入） |
| 11 | `jd` | 同上（买家侧商家客服会话，`conversation_id` 是商家 `venderId`） | `msg send --item/--conversation/--order`，**不支持 `--to`** | 同上 | 同上 | **出站只支持文本**；入站图片/视频/卡片仍解析，`type=other` 标 system | planned |
| 12 | `http` | 本地 HTTP 监听 | `POST replyUrl` | 8000 字符（当前服务端上限） | 由接入方决定 | 由 `segments`/`attachments` 透传 | 入站事件透传（含 `message.deleted`） |
| 13 | `bilibili` | bili-cli `dm watch` JSONL（扫码登录；推送 + 20 秒兜底轮询） | bili-cli `dm send`（文字 + 最多 3 张图片） | 500 字（bili-cli 限制） | bili-cli 本地限流：私信 10 秒/次、20 次/小时；风控/验证码即停 | 入站/出站图片；分享/通知/卡片降级 `custom`；撤回降级 `unsupported` | 撤回无目标消息 ID，只能占位；无已读回执 |
| 14 | `weibo` | 官方 Open IM WebSocket | 同一条 WS 的 `send_message` 帧 | 2000 字符/块 | 官方未公开；当前按 2000 字符分块、100ms 间隔 | 图片 ≤10 MB、文件 ≤5 MB，base64 内联；入站图片/文件降级 `unsupported` | 无公开发送 ACK / 撤回 / 已读 |
| 15 | `weibo_web` | PC 网页版 WebIM 轮询（Cookie） | `POST /webim/2/direct_messages/new.json` | 2000 字符/块 | 未公开；默认 20 秒轮询 | 图片 ≤20 MB，先 `uploadx.json` 再 `fids`；入站 `pic_infos` 公开 URL，`att_ids` 降级 | `return_detail` 可能返回 id；`recall_status=1` 转撤回事件；无官方 ACK / 已读 |
| 16 | `wechat_ipad` | 本机 iPad 网关 WS `/ws/GetSyncMsg`（+ `/other/GetRedisSyncMsg` 拉取兜底） | 网关 HTTP `SendTextMessage` / `SendImageMessage` | 未核实 | 网关每 30 秒 ping；每个设备 key 只允许一条 WS；拉取兜底默认 15 秒 | 文字 + 图片 base64 出站；入站图片落盘为 `uploadId`（base64 不入库）；联系人名从 `push_content` / `mod_contact_db` 回填 | 文本逐条 `ret=0`；图片按 `imageId` 视为已接收（无逐条 ret）；无撤回/已读 |
| 17 | `wecom_aibot` | 官方 WebSocket 长连接 `aibot_msg_callback`；**群聊仅被 @ 时平台才推送** | 同一 WS 的 `aibot_send_msg`（markdown / 媒体 `media_id`） | 20480 字节（markdown 正文）；媒体分片 512 KiB、≤50 MB | 未公开；30 秒心跳，连续 2 次无 pong 主动重连 | 入站图片/文件/视频经 AES 解密后落盘 `uploadId`；出站图片/视频/语音/文件先分片上传再按 `media_id` 发送 | 发送回执 `errcode`；无入站 ACK / 撤回 / 已读 |
| 18 | `openim` | OpenIM Server webhook | REST `send_msg` | 未核实 | 由 OpenIM Server 决定 | 入站/出站媒体仅 url | after-send 回显；seq 回补；撤回/已读未映射 |
| 19 | `kook` | WebSocket 网关 `s=0` 事件 | HTTP API v3 `message/create`（群）/ `direct-message/create`（私聊） | 8000 字符 | 每日 10000 条/开发者账号；单条 8000 字符 | 入站图片/视频/文件/音频用平台 URL；出站图片先 `asset/create` 上传再发 URL | 发送返回 `msg_id`；无入站 ACK / 已读 / 撤回 |
| 20 | `wechat_selkies` | 外部 Docker 容器：只读导出 API / 纯 UI 大纲轮询 | Pelorus 桌面自动化（文本/原生引用/群聊 @/图片） | 页面编辑器决定 | 轮询默认 3s；UI 操作串行 | 入站图片；出站文本/引用/@/图片；文件/语音/视频显式拒绝 | 2026-12-11 真机通过；无撤回 |
| 21 | `taobao_merchant` | 开放平台订单增量轮询（`taobao.trades.sold.increment.get`） | 无（官方未开放买家私信/客服消息接口，出站拒绝） | — | 默认 30 秒轮询，30 分钟窗口分页；重叠 120 秒 | 无 | 订单 `tid:modified` 幂等；无买家私信/撤回/已读 |

---

## 2. 会话标识映射

| 渠道 | 私聊标识 | 群聊标识 | `threadId` | 备注 |
|---|---|---|---|---|
| `qqbot` | `author.user_openid` | `group_openid` | 频道用 `channel_id`；频道私信用 `guild_id` | `post_type` 由事件类型决定 |
| `wecom_kf` | `external_userid` + `open_kfid` | 无 | — | 会话是「客户 × 客服账号」 |
| `wecom` | `FromUserName` | 无（应用消息按用户） | — | `AgentID` 属于 connection |
| `feishu` | `chat_id`（`chat_type=p2p`） | `chat_id`（`chat_type=group`） | `root_id` / `parent_id` | 群和私聊都用 `chat_id`，必须靠 `chat_type` 区分 |
| `dingtalk` | `conversationId`（`conversationType="1"`） | `conversationId`（`"2"`） | — | `"2"` 当群聊是社区约定，官方未明确（**未核实**） |
| `onebot` | `user_id`（`message_type=private`） | `group_id` | 临时会话 `sub_type=group` | 不能只存 peer id |
| `catbus` | `conversation_id` | xhs 的 `group:<id>`（只能读） | — | 平台私有串，禁止解析 |
| `weibo` | `payload.fromUserId`（对方 uid） | 无（仅私聊） | — | 出站用 `toUserId`；入站会话键就是对方 uid |
| `weibo_web` | `sender_id`（对方 uid） | 无（仅单聊） | — | 出站用 `uid`；群聊条目（`user.type===2`）跳过 |
| `wechat_ipad` | 对方 wxid | `xxx@chatroom` | — | 自己发的消息取 `to_user_name`；群聊前缀按第一个 `:\n` 拆分 |
| `http` | `conversationId` / `sessionId` / `chatId` | 同左 | — | 别名兼容 |
| `kook` | `author_id`（私聊回复目标） | `target_id`（频道 ID） | — | PERSON 事件顶层 `target_id` 是接收方，回复用 `author_id`；官方未给出私聊示例（**未核实**） |
| `taobao_merchant` | 买家 `buyer_open_uid`，其次 `buyer_nick`；都没有时 `order:<tid>` | 无 | — | 按买家聚合订单卡片；订单本身不是聊天，出站不可用 |

**统一规则**：`conversation = (connectionId, kind, nativeId, threadId)`。任何渠道的 peer id 都只是 `nativeId`，不能单独作为键。

**显示名**：收件箱会话标题优先使用最近一条带 `sender.name` 的入站消息（store 摘要字段 `peerName`），即使最后一条是出站回复也保留；入站消息没有昵称、只有出站、或群聊拿不到群名时，回退 `nativeId`。provider 只负责把平台昵称写进入站 `sender.name`，不要伪造会话标题。私聊消息本身没带昵称时，页面气泡的发送者名会复用会话显示名，避免同一会话标题是名字、气泡里又是平台 ID。`serve` 启动时会调用 provider 的 `resolvePeerName` 补历史会话；页面右上角铅笔按钮可通过 `POST /api/conversations/:id/name` 手动命名。

### 2.1 回复能力（`capabilities.reply` 与结构化引用段）

| 渠道 | `quote` | `thread` | `passive` | 自定义引用段 | 说明 |
|---|---|---|---|---|---|
| `onebot` | ✅ | ✗ | ✗ | `onebot.quote.v1` | 出站生成 `reply` 段（11 `id` / 12 `message_id`），使用 `nativeMessageId` |
| `feishu` | ✅ | ✅ | ✗ | `feishu.quote.v1` | `thread` 调回复端点并带 `reply_in_thread` |
| `openim` | ✅ | ✗ | ✗ | `openim.quote.v1` | contentType 114；引用正文只支持文本 |
| `kook` | ✅ | ✗ | ✗ | — | 出站 `message/create` / `direct-message/create` 的 `quote` 字段；入站事件未提供引用字段 |
| `qqbot` | ✗ | ✗ | ✅ | `qqbot.quote.v1` | 被动回复必须带 `msg_id` + `msg_seq`；任意消息引用走 custom 引用块 |
| `http` / `x-*` | ✅ | ✅ | ✅ | — | 原样转发给 `replyUrl`，由对端决定是否使用 |
| `wechat_ipad` | ✅ | ✗ | ✗ | `wechat-ipad.quote.v1` | 入站引用映射为 custom；出站 `replyTo` 走 `SendAppMessage` 的 `appmsg type 57 + refermsg` 原生引用；旧版 custom 段仍编码为文本引用块 |
| `wecom` / `wecom_kf` | ✗ | ✗ | ✗ | `<provider>.quote.v1` | 出站编码为文本引用块 |
| `dingtalk` | ✗ | ✗ | ✗ | `dingtalk.quote.v1` | 入站 `repliedMsg`/`quoteMessage`；出站机器人接口不渲染原生引用，编码为文本引用块 |
| `wecom_aibot` | ✗ | ✗ | ✗ | `wecom-aibot.quote.v1` | 出站编码为 markdown 引用块 |
| catbus 四平台 / `douyin` / `bilibili` / `weibo` / `weibo_web` | ✗ | ✗ | ✗ | `<provider>.quote.v1` | 出站编码为文本引用块 |

入站映射阶段内部 `messageId` 尚不存在时，provider 把平台 ID 同时填入 `messageId` 与 `nativeMessageId`，出站以 `nativeMessageId` 为准。

入站引用口径（2026-11-27）：

- `weibo_web` 平台在 `source_msg` / `source_msg_id` 中给出被引用消息全文与平台 ID，映射为 `replyTo`（`nativeMessageId` 为平台 ID，`fallbackText` 为「引用 发送者」摘要）。出站仍按文本引用块发送。
- `wecom_aibot` 回调的 `body.quote` 只有被引用内容、没有消息 ID 和发送者，映射为 `wecom-aibot.quote.v1` custom 段，不伪造 `replyTo`。
- 其余渠道若平台不给引用字段，入站只保留本条消息正文。

出站引用口径（2026-11-26）：

- `POST /api/messages` 使用稳定的内部 `messageId` 定位同会话引用。出站目标在已有可信平台消息 ID 时可以原生引用。
- 标准 AMS 请求遵守 `reject`、`text`、`drop`。旧 Web 无版本、无显式策略时可继续生成已声明的 `*.quote.v1`，并在响应记录转换。
- 页面把 `*.quote.v1` 段渲染为引用块，provider 继续负责编码到平台消息。
- 回显归并首批覆盖 OneBot 和 HTTP。连接、会话和平台消息 ID 必须能够唯一确认关系。飞书、微信 iPad 等可拆分为多条平台消息的发送方式，后续需按每条平台回执处理。
- OneBot 发出请求后的网络或响应解析异常，以及配置型 `x-*` 回发遇到的同类异常或 HTTP 5xx，按结果未知处理。微博官方渠道的 WebSocket 写出无发送回执，记为结果未知。


---

## 3. 段支持矩阵

| 渠道 | text | @ | @@ | 图片 | 视频 | 语音 | 文件 | 表情 | 位置 | 链接 | 卡片 | 自定义 | 未知段 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `qqbot` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ◐ | ◐ | ✗ | ◐ | ✅ | ◐（仅入站） | ✅ |
| `wecom_kf` | ✅ | ✗ | ✗ | ✅ | ✅ | ✅ | ✅ | ✗ | ✅ | ✅ | ✗ | ✗ | ✅ |
| `wecom` | ✅ | ✗ | ✗ | ✅ | ✅ | ✅ | ✅ | ◐ | ◐ | ✅ | ✅ | ✗ | ✅ |
| `feishu` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✗ | ✅ | ✅ | ✅ | ✅ |
| `dingtalk` | ✅ | ✅ | ✅ | ✅ | ◐（仅入站） | ✅ | ✅ | ✗ | ✗ | ✅ | ✅ | ✗ | ✅ |
| `onebot` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ◐ | ✅ | ✅ |
| `xianyu` | ✅ | ✗ | ✗ | ✅ | ✗ | ✗ | ✗ | ✗ | ✗ | ◐ | ◐ | ◐ | ✅ |
| `taobao` | ✅ | ✗ | ✗ | ✅ | ✗ | ✗ | ✗ | ✗ | ✗ | ◐ | ◐ | ◐ | ✅ |
| `xhs` | ✅ | ✗ | ✗ | ✅ | ✅ | ✗ | ✗ | ✗ | ✗ | ◐ | ◐ | ◐ | ✅ |
| `douyin` | ✅ | ✗ | ✗ | ✅ | ◐（无可读 URL） | ✗ | ✅ | ✗ | ✗ | ✅ | ◐ | ◐ | ✅ |
| `jd` | ✅ | ✗ | ✗ | ✅ | ✗ | ✗ | ✗ | ✗ | ✗ | ◐ | ◐ | ◐ | ✅ |
| `http` | ✅ | ◐ | ◐ | ◐ | ◐ | ◐ | ◐ | ◐ | ◐ | ◐ | ◐ | ✅ | ✅ |
| `bilibili` | ✅ | ✗ | ✗ | ✅ | ✗ | ✗ | ✗ | ◐（多为 alt） | ✗ | ◐ | ◐ | ◐（仅入站） | ✅ |
| `weibo` | ✅ | ✗ | ✗ | ◐ | ✗ | ✗ | ◐ | ✗ | ✗ | ◐ | ✗ | ✗ | ✅ |
| `weibo_web` | ✅ | ✗ | ✗ | ✅ | ✗ | ✗ | ✗ | ◐ | ✗ | ◐ | ◐ | ✗ | ✅ |
| `wechat_ipad` | ✅ | ✅ | ✅ | ✅（入站落盘 `uploadId`；出站可用） | ✗ | ✗ | ✗ | ✗ | ✗ | ◐ | ◐ | ◐（仅入站） | ✅ |
| `wecom_aibot` | ✅ | ✗ | ✅ | ✅ | ✗ | ✅ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✅ |
| `taobao_merchant` | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✅（仅入站订单 card） | ✗ | ✅ |
| `kook` | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✗ | ✗ | ✗ | ◐（仅入站） | ✗ | ✅ |

说明：

- `◐` 不表示「差不多支持」，而是「必须走 §12 的降级并记录 transformation」。
- `http` 的 `◐` 表示协议层能承载，但接入方必须自己提供真实媒体，AllBot 不保证可渲染。
- `custom` 列指该渠道能否原样承载 `custom` 段；不能则只能发 `fallbackText`。
- 2026-11-17 逐渠道核对后：媒体列按 provider 实际能力更新；`✗` 表示上游没有可读字段/接口，`◐` 表示只支持部分来源或需要降级。
- 2026-11-26 媒体段收发验证：每个渠道 `segments.receive` / `segments.send` 声明的类型都有契约测试（入站用假平台报文断言 AMS 段，出站断言平台请求体），全量 1220 pass / 0 fail。已知平台降级：`mp` 的 `link` 以文本 URL 发送（客服消息没有原生 link 类型）；`onebot` 12 兼容模式不支持 `sticker` / `link` / 非引用 `custom` 出站（11 支持）；legacy `http` 声明 `custom` 但未声明具体 schema，core 会拒绝任意 custom，需改用声明了 schema 的 `x-*` 渠道。段级 `durationMs` 会自动归一化到 `media.durationMs`，音视频出站不再被误拒。
- 2026-11-26 展示保真：微博超过 256 KiB 的内联媒体改为落盘 `uploadId`（不再降级 `[图片]`）；飞书入站表情可原样转发（`sticker` + 收到的 `file_key`）；页面补齐链接缩略图/描述、位置地图链接与媒体 caption。`wecom` / `wecom_kf` / `mp` 的 native 媒体已支持页面按需用平台接口取回字节（`media/get`）。入站临时公网 URL（`qqbot`、`dingtalk`、`mp`、`openim`、`catbus`、`douyin`、`bilibili`、`kuaishou`、`pinduoduo`、`weibo_web`）在接收时落盘为 `uploadId`，平台 URL 过期后仍可预览；落盘失败保留原 URL，不丢消息。`wecom_aibot` 已支持图片/文件/视频入站（AES-256-CBC 解密）与图片/视频/语音/文件出站（分片上传 + media_id）；`dingtalk` 视频出站用 `sampleVideo`（需要封面图）。仍依赖平台提供可读字节：`wechat_ipad` 缺 `img_buf`、`douyin` 无 URL 视频/仅有 imageId 的图片、`openim` 仅有 uuid、`catbus` 仅有 mediaId 的消息无法凭空还原原图。
- `wechat_ipad` 的 @ 入站来自群聊文本中的 `@昵称` / `@所有人` 解析；出站为 `@昵称` 文本 + `AtUserList`。成员目录受网关 `member_count=0` 影响时回退最近发言成员（见 §3.1）。

### 3.1 群成员目录（@成员）

`/api/conversations/:id/directory` 决定 @ 菜单是否列出成员。实测（2026-12-10）：

| 渠道 | 目录实现 | 实测 / 条件 |
|---|---|---|
| `onebot` | `get_group_member_list` | ✅ 真实群返回 3 人；HTTP 动作必须用 `POST /{action}` |
| `kook` | 频道→服务器成员 + 角色 | ✅ 真实服务器返回 2 人 / 4 角色 |
| `feishu` | `im/v1/chats/:chat_id/members` | 代码就绪；需 bot 在群内且有成员读取权限，暂无群会话可实测 |
| `dingtalk` | `im/sceneGroups/members/batchQuery` | ⚠️ 需 `qyapi_chat_manage`；未开通时只显示 @所有人 并给出原因 |
| `qqbot` | `v2/groups/:group_openid/members` | ⚠️ 需有效 appId/appSecret 与成员接口白名单；失败原因已透传 |
| `openim` | `group/get_group_member_list` | 代码就绪；无真实群账号可实测 |
| `http` | 账号 `directoryUrl` | 可选；未配置时提示不提供成员列表 |
| `wecom_aibot` | 无 | 群聊暂只能 @所有人；官方 aibot 协议无成员列表接口，只能从回调逐个拿发言者 userid（见 [research/wecom-aibot-group-members.md](research/wecom-aibot-group-members.md)） |
| `wechat_ipad` | 网关 `POST /group/GetChatroomMemberDetail` + `MsgItem.AtUserList`；空目录回退本地最近发言者 | ◐ 代码就绪（假平台 L1 + 本地兜底）：目录与出站 @ 已实现；有效 key 下网关仍对测试群返回 `member_count=0`，页面显示最近发言成员；完整列表待网关/协议（见 [research/wechat-ipad-gateway.md](research/wechat-ipad-gateway.md) §3.2） |
| `wecom` / `wecom_kf` | 无 | 仅私聊或无群 @ 场景 |
| `catbus` / `douyin` / `bilibili` / `weibo*` | 无 | 仅私聊，@成员不适用 |

页面在目录为空时会显示具体原因（平台权限、凭据失效或「暂不提供成员列表」），不再静默只剩 @所有人。

---

## 4. 逐渠道入站字段映射

### 4.1 `qqbot`

| AMS | 平台字段 |
|---|---|
| `nativeId` | `d.id` |
| `conversation.kind` | `C2C_MESSAGE_CREATE`→`dm`；`GROUP_AT_MESSAGE_CREATE`→`group`；`AT_MESSAGE_CREATE`→`group`；`DIRECT_MESSAGE_CREATE`→`dm` |
| `conversation.nativeId` | `d.author.user_openid`（C2C）/ `d.group_openid`（群）/ `d.channel_id`（频道）/ `d.guild_id`（频道私信） |
| `conversation.threadId` | 当前实现统一为 `null` |
| `sender.nativeId` | `d.author.user_openid` / `d.author.member_openid` / `d.author.id` |
| `sender.name` | `author.username`（官方新版群/C2C 事件也可能带） |
| `occurredAt` | `d.timestamp`（RFC3339，常带 +08:00） |
| `segments` | `content` 解析 `<@id>`、`<@!id>`、`@everyone`、`<qqbot-at-everyone />`、`<#channel>`（暂存为 `unsupported`）、`<emoji:id>`；`attachments[]` → 媒体段；`ark_data` → `custom` |
| `text` | `content`（去掉前导空格） |

方向：`author.bot === true` 时 `isSelf=true`。
坑：官方 2026 文档已给出群聊 `attachments` 字段表与附件示例；主动推送仍受限，群/C2C 发送按被动回复设计。

### 4.2 `wecom_kf`

| AMS | 平台字段 |
|---|---|
| `nativeId` | `msgid` |
| `conversation.kind` | 固定 `dm` |
| `conversation.nativeId` | `external_userid`（配合 connection 的 `openKfId`） |
| `conversation.threadId` | `open_kfid`（回复时据此选择客服账号） |
| `sender.nativeId` | `external_userid` |
| `occurredAt` | `send_time`（Unix 秒） |
| `segments` | `msgtype` + 对应字段；媒体用 `media_id`；link 的 `pic_url` 映射为 `thumbnail.url` |
| `direction` | `origin=3`→`inbound`；`origin=5`→`outbound`；`origin=4`→`system` |

**已修正**：实现现在只保留 `origin=3`（客户消息），并补了 `origin=5`（接待人员）与 `origin=4`（系统事件）的过滤测试。官方文档 94670 原文：`3-微信客户发送的消息 4-系统推送的事件消息 5-接待人员在企业微信客户端发送的消息`。

**官方字段约束（2026-11-13 加固）**：
- `sync_msg` 必带 `open_kfid`，`voice_format=0`（AMR）；`has_more=1` 时 `msg_list` 可能为空，按游标继续。
- 游标按 `wecom_kf|<accountId>|<openKfId>` 落 SQLite `sync_cursors`；同一客服账号的并发回调串行拉取。
- 出站 `text.content` ≤2048 字节；实现按 UTF-8 字节切分，不破坏多字节字符。
- 出站 `link` 必须带 `thumb_media_id`（先上传缩略图），不能再用 `pic_url`；官方 96427。
- 出站 `send_msg` 可带 `msgid`（`[0-9a-zA-Z_-]`，≤32 字节）做幂等；实现用 Outbox 幂等键哈希生成，分片各自唯一。
- 媒体上限：图片/视频 10 MB、语音 2 MB（仅 AMR）、文件 20 MB；临时素材 3 天过期。

### 4.3 `wecom`

| AMS | 平台字段 |
|---|---|
| `nativeId` | `MsgId` |
| `conversation.kind` | `dm` |
| `conversation.nativeId` | `FromUserName` |
| `sender.nativeId` | `FromUserName` |
| `occurredAt` | `CreateTime`（Unix 秒） |
| `segments` | `MsgType` + 字段（`Content`/`PicUrl`+`MediaId`/`MediaId`/`Location_X,Y`/`Title`+`Url`） |
| `direction` | `inbound`；`MsgType=event` 由 provider 直接忽略，不进入 AMS |

实现口径（2026-11-13 加固）：

- 回调 POST 校验 `msg_signature`，解密后**内外层 `AgentID` 都必须与配置一致**；`MsgType=event` 直接回 `success`，不写收件箱。
- 入站视频保留 `ThumbMediaId` 为 `media.thumbnail`；链接保留 `PicUrl` 为 `thumbnail`。
- 出站 `text` 按 UTF-8 字节切到 **≤2048 字节**；`link` 发 `news`，`card` 发 `textcard`（无 `http(s)` URL 时降级文本）。
- 媒体先 `media/upload` 换 `media_id`：图片 JPG/PNG ≤10 MB、语音 AMR ≤2 MB、视频 MP4 ≤10 MB、文件 ≤20 MB；非规定格式按 `file` 发送。
- `access_token` 失效（`40001/40014/41001/42001/42007/42009`）自动刷新重试一次；`45009/45033/-1` 标记可重试。

### 4.4 `feishu`

| AMS | 平台字段 |
|---|---|
| `nativeId` | `message.message_id` |
| `conversation.kind` | `message.chat_type`：`p2p`→`dm`，`group`→`group` |
| `conversation.nativeId` | `message.chat_id` |
| `conversation.threadId` | `message.root_id` 或 `message.thread_id` |
| `sender.nativeId` | `sender.sender_id.open_id` / `union_id` / `user_id` |
| `occurredAt` | `message.create_time`（毫秒） |
| `segments` | `message_type` + `content`（**JSON 字符串**）：`text`/`post`/`image`/`file`/`audio`/`media`/`sticker`/`interactive` |
| `replyTo` | `parent_id`（`quote`）/ `root_id`（`thread`） |
| `direction` | `sender.sender_type=user`→`inbound`；`app`→`outbound` |

坑：`content` 是字符串不是对象；去重按 `message_id` 不是 `event_id`；长连接随机投递，多实例不要假设广播。

### 4.6 `dingtalk`

| AMS | 平台字段 |
|---|---|
| `nativeId` | `msgId` |
| `conversation.kind` | `conversationType="2"`→`group`，`"1"`→`dm`（`"2"` 语义**未核实**） |
| `conversation.nativeId` | `conversationId` |
| `sender.nativeId` | `senderId` / `senderStaffId` |
| `sender.name` | `senderNick` |
| `occurredAt` | `createAt`（毫秒） |
| `segments` | `msgtype` + 字段；`text.content`；媒体用 `downloadCode` 换临时链接 |
| `replyTo` | 被动回复用 `sessionWebhook`（**不是** `replyTo` 消息 ID） |

坑：`sessionWebhook` 是 per-message 且会过期（`sessionWebhookExpiredTime`）；必须存到 provider 的运行态，不能进 AMS。

### 4.7 `onebot`

| AMS | 平台字段 |
|---|---|
| `nativeId` | `message_id` |
| `conversation.kind` | `message_type`：`private`→`dm`，`group`→`group` |
| `conversation.nativeId` | `user_id` 或 `group_id`；`message_sent` 私聊取 `target_id`（对方），不要取 `user_id`（自己） |
| `sender.nativeId` | `sender.user_id` |
| `sender.name` | `sender.nickname` / `sender.card` |
| `occurredAt` | `time`（Unix 秒） |
| `segments` | `message`：`{type,data}` 数组或 CQ 码字符串；CQ 字符串按 `&#91;`/`&#93;`/`&#44;`/`&amp;` 转义解析，未闭合的 CQ 码按文本保留；`reply` 段提升为 `replyTo` |
| `direction` | `message_sent` 事件→`outbound`；`self_id` 与发送者相同→`isSelf=true` |

坑：`message_id` 是 int32，不保证全局唯一；`message_sent` 开启会自环；`message_sent` 私聊的 `user_id` 是自己，`target_id` 才是对方；CQ 码字符串里的数字参数（`file_size`/`width`/`height`/`duration`）是字符串，已统一转数字，`duration` 按秒转 `durationMs`。

通知事件（OneBot 11）：

| AMS 事件 | 平台字段 |
|---|---|
| `message.deleted`（`group_recall`） | `group_id` → `conversation.nativeId`；`message_id` → `data.nativeId`；`operator_id` → `data.operator.nativeId` |
| `message.deleted`（`friend_recall`） | `user_id` → `conversation.nativeId`；`message_id` → `data.nativeId` |

`eventId` 由 `group_recall:<group_id>:<message_id>` 或 `friend_recall:<user_id>:<message_id>` 稳定派生。其他 notice（戳一戳、成员变动等）尚未映射，属于事件扩展 P2。

### 4.7.1 `onebot`（`version: 12` 兼容模式）

| AMS | OneBot 12 字段 |
|---|---|
| `nativeId` | `message_id` |
| `conversation.kind` | `detail_type`：`private`→`dm`，`group`→`group` |
| `conversation.nativeId` | `group_id` 或 `user_id` |
| `sender.nativeId` | `user_id` |
| `sender.isSelf` | `self.user_id === user_id` |
| `occurredAt` | `time`（Unix 秒，float） |
| `segments` | `message`：`text` / `mention` / `mention_all` / `image` / `video` / `voice` / `audio` / `file` / `location` / `reply` |
| `text` 兜底 | `alt_message` |
| `replyTo` | `reply.message_id` |

坑：OneBot 12 的事件用 `type` 而不是 `post_type`，会话类型用 `detail_type`；动作是 OneBot Connect 信封 `{action,params,echo}`，出站 `send_message`，状态探测 `get_self_info`；媒体只有 `file_id`，AMS 的 `url`/`data`/`uploadId` 出站无法映射，`custom`/`card`/`link`/`sticker` 出站不支持。

### 4.8 `catbus`（五平台共用）

| AMS | 平台字段 |
|---|---|
| `nativeId` | `Message.id`（可能为 `null` ⇒ 拒收） |
| `conversation.kind` | `conversation_id` 以 `group:` 开头→`group`，否则 `dm` |
| `conversation.nativeId` | `Message.conversation_id` |
| `sender.nativeId` | `Message.from` |
| `occurredAt` | `Message.created_at` |
| `segments` | `Message.type`（`text`/`image`/`video`/`card`/`other`）+ `text` + `media[]` |
| `custom` | `type=card` 且无标准映射时，转 `custom` 段 + `payload` |

坑：`Message.from` 可能等于账号自己，必须按账号过滤；`RISK_CONTROL` 不可连续重试；退出码 6 无信封会被误判为 `CATBUS_ERROR`。

### 4.9 `http`

| AMS | 接入方字段（别名兼容） |
|---|---|
| `nativeId` | 结构化格式用 `nativeId`，简写用 `messageId` / `id` |
| `conversation.nativeId` | `conversation.nativeId`；简写用 `conversationId` / `sessionId` / `conversation` / `chatId` |
| `conversation.kind` | `conversation.kind`；简写用 `messageType` / `type`，`group:` 会话前缀可推断为群聊 |
| `sender.nativeId` | `sender.nativeId` / `sender.id` / `sender` / `from` / `fromId` |
| `segments` | `segments`；或 `text` / `content` / `message` |
| `occurredAt` | `occurredAt` / `timestamp` |
| `extensions` | `extensions`（必须符合 §9 的自描述规则） |

### 4.10 `weibo`

| AMS | 平台字段 |
|---|---|
| `nativeId` | `payload.messageId`（缺失则拒收，不合成） |
| `conversation.kind` | 固定 `dm`（微博私信只有单聊） |
| `conversation.nativeId` | `payload.fromUserId` |
| `conversation.threadId` | 当前统一为 `null` |
| `sender.nativeId` | `payload.fromUserId` |
| `sender.name` | 平台未提供昵称；当前与 UID 相同 |
| `segments` | `payload.input[].content[]`：`input_text` → text，`input_image` / `input_file` → `unsupported`；无 `input` 时用 `payload.text` |
| `occurredAt` | `payload.timestamp`（兼容秒/毫秒 Unix 时间戳） |
| `direction` | 当前统一 `inbound`；平台若回显自发消息，后续按 token 的 `uid` 过滤 |
| `extensions` | 附件下载失败时记录合法的 `weibo-web.attachments`（fids），消息不丢 |

出站：`{"type":"send_message","payload":{"toUserId":"<对方 uid>","text":"...","messageId":"...","chunkId":0,"done":true}}`；图片/文件在 `payload.input` 内用 `input_image` / `input_file` + base64 `source`。

> **范围（2026-11-16 实测）**：官方 Open IM 只转发**所有者本人（凭证账号）与 @微博龙虾助手（uid 6808810981）**的会话；第三方用户发给龙虾助手或所有者个人账号的私信不会到达 AllBot。不要把本渠道当作通用微博私信收件箱。

### 4.10.1 `weibo_web`

PC 网页版 WebIM `contacts.json` / `conversation.json` 的字段映射；协议取证见 [research/weibo-web-dm.md](research/weibo-web-dm.md)。

| AMS | 平台字段 |
|---|---|
| `nativeId` | `direct_messages[].idstr` / `mid` / `id`（缺失则拒收，不合成） |
| `conversation.kind` | 固定 `dm`（只收单聊；`contacts[].user.type===2` 的群聊跳过） |
| `conversation.nativeId` | 对方 uid：对方消息取 `sender_id`；自发消息取 `recipient_id` |
| `conversation.threadId` | 当前统一为 `null` |
| `sender.nativeId` | `sender_id` |
| `sender.name` | `sender_screen_name`；缺失时用 `contacts.json` 的 remark / screen_name / name；再缺失回退 uid |
| `segments` | `text` → text；`media_type=1/15` 且有公开 `pic_infos` URL → image/url；只有 `att_ids` 时用账号 Cookie 下载 `mss/msget` 落盘为 image/uploadId（单图 ≤8 MiB、最多 9 张）；视频 `10` / 语音 `4` / 其他未知类型 → unsupported；`9` 有文本用文本，否则 unsupported；`11` 用文本或 `url_objects` 长链；`13/14` 有文本用文本，否则 unsupported；`recall_status=1` → system + `[消息已撤回]` |
| `occurredAt` | `created_at`（北京时间，缺时区按 `+08:00`）或 `time`（秒） |
| `direction` | `sender_id === self uid` → `outbound`；默认不把自发消息入库（`includeSelf=false`） |
| `extensions` | 附件下载失败时记录合法的 `weibo-web.attachments`（fids），消息不丢 |

出站：`POST /webim/2/direct_messages/new.json`（form-urlencoded），参数 `source=209678993`、`uid`、`text`、`content`、`media_type=0`、`annotations={"webchat":1,"clientid":"..."}`、`extensions={"clientid":"..."}`、`is_encoded=0`、`decodetime=1`、`return_detail=1`；图片先 `POST /webim/uploadx.json` 拿 `fid`，再以 `media_type=1&fids=<fid>` 发送，文本固定「分享图片」。

### 4.10 `bilibili`

复用 [bili-cli](https://github.com/kukemc/bili-cli)（MIT）：入站 `bili dm watch` 的 JSONL，出站 `bili dm send`。只接私聊；bili-cli 负责扫码登录、推送/轮询、限流与风控。

| AMS | bili-cli 字段 |
|---|---|
| `nativeId` | `uid:seqno`（CLI 不输出 `msg_key`；`seqno` 是会话内平台序号，与 uid 组合稳定；缺 `seqno` 拒收） |
| `conversation.kind` | 固定 `dm` |
| `conversation.nativeId` | `uid`（对方 mid） |
| `conversation.threadId` | 当前统一为 `null` |
| `sender.nativeId` | `from="me"` 时用 `ready.me`；否则 `uid` |
| `sender.name` | `name`（对方昵称）；自己消息用配置 `selfName` |
| `segments` | `type=text` → text；`image` → image（从 `text` 的 `[图片] URL` 提取）；`video_share` / `notification` / `card` → custom；`withdrawn` → unsupported |
| `occurredAt` | `time`（ISO） |
| `direction` | `from="me"` 且非 `auto_reply` → `outbound`；`auto_reply` / `withdrawn` → `system`；其余 `inbound` |
| `extensions` | 附件下载失败时记录合法的 `weibo-web.attachments`（fids），消息不丢 |

出站：`bili dm send <uid> --file - --image <path>...`；文字通过 stdin 传入，避免以 `-` 开头的文本被当成选项。文本 ≤500 字；图片最多 3 张、单张 ≤20MB、png/jpg/jpeg/gif/webp；`allowNew: true` 时追加 `--allow-new`。本地 `uploadId` / URL / base64 先由 provider 落成临时文件，发送后删除。视频/文件/卡片返回 `UNSUPPORTED_SEGMENT`。

### 4.14 `wechat_ipad`

本机 iPad 协议网关（`stay-windows-amd64.exe`）的 WS 推送帧 → AMS。协议取证见 [research/wechat-ipad-gateway.md](research/wechat-ipad-gateway.md)。

| AMS | 网关字段 |
|---|---|
| `nativeId` | `msg_id` + `:` + `new_msg_id`（两者一起做去重键；缺 `msg_id` 拒收） |
| `conversation.kind` | `sessionId` 含 `@chatroom` → `group`；否则 `dm` |
| `conversation.nativeId` | 单聊对方 wxid；群聊 `xxx@chatroom`；自己发的消息取 `to_user_name` |
| `conversation.threadId` | 当前统一为 `null` |
| `sender.nativeId` | 单聊取 `from_user_name`；群聊按第一个 `:\n` 拆出群成员 wxid |
| `sender.name` | 单聊优先取 `push_content` 前缀（如「昵称 : 正文」）；历史会话由 `resolvePeerName` 读网关 `mod_contact_db`（备注 > 昵称 > 别名）；都没有时回退 nativeId，不伪造 |
| `occurredAt` | `create_time`（Unix 秒） |
| `segments` | `msg_type=1` → text；`msg_type=3` → image（保存为 `uploadId` 媒体，段里不存 base64；帧里 `img_buf` 只有 `len` 时优先用图片 XML 的 `aeskey + cdn url` 调 `POST /message/SendCdnDownload` 直连下载，失败再按 `msg_id` 调 `POST /message/GetMsgBigImg`，仍失败才降级 `unsupported [图片]`）；`msg_type=49` → `<type>57</type>` 引用消息取最外层 `<title>` 为 text，并附 `wechat-ipad.quote.v1` custom 段（被引用者 + 原文），其它 appmsg 取 title 或降级 `unsupported`；`49` 且含 `<type>6</type>` 直接丢弃 |
| `direction` | `from_user_name === selfWxid` → `outbound`（默认 `includeSelf=false`，不入库）；其余 `inbound` |

出站：`SendTextMessage`（`{MsgItem:[{TextContent,ToUserName}]}`）与 `SendImageMessage`（`{MsgItem:[{ImageContent:<base64>,MsgType:2,ToUserName}]}`）。文本判定不能只看外层 `Code=200`：必须逐条 `Data[*].resp.chat_send_ret_list[*].ret === 0`；`4294967294`（好友/会话/风控）与 `4294967295`（未知/入参）按失败处理，`isSendSuccess` 无判别力。图片端点没有逐条 `ret`，网关只回 `imageId`：有 `imageId` 视为已接收（`confirmed=false`），没有才按未确认失败。

出站接受 `text` / `link`（降级为文本）/ `image`。原生引用走 `POST /message/SendAppMessage`，请求体 `{AppList:[{ToUserName, ContentXML, ContentType:57}]}`；`ContentXML` **只放内层 `<appmsg appid="" sdkver="0">…</appmsg>`，不能带 `<msg>` 包裹**（真实网关对完整 `<msg>` 返回 `ret=-2`，内层 XML 返回 `ret=0`）。`refermsg.svrid` 取 `replyTo.nativeMessageId` 的 `new_msg_id` 段，`displayname` / `content` / `createtime` 优先用服务端补充的 `senderName` / `quotedText` / `quotedAt`，`chatusr`/`fromusr` 用被引用者 wxid。回执读每条 `retCode` / `resp.BaseResponse.ret`。`replyTo` 且没有正文时返回 `UNSUPPORTED_REPLY`；`mention` 与其它未声明段返回 `UNSUPPORTED_SEGMENT`，在发请求前拒绝，不静默降级。

限制：每个设备 key 只允许一条 WS（`wsSingle`），探活必须走 HTTP `/login/CheckLoginStatus`；发送不需要 WS；网关硬依赖 Redis，缺 Redis 时表现为「网关照跑但收不到消息」。

---

### 4.15 `openim`

| AMS | OpenIM 字段 |
|---|---|
| `nativeId` | `serverMsgID`（缺失时退 `clientMsgID`） |
| `conversation.kind` | `sessionType`：1→dm，3→group，4→system（当前按 dm） |
| `conversation.nativeId` | 群聊 `groupID`；单聊对方 `sendID`/`recvID`（自发取对方） |
| `sender.nativeId` | `sendID` |
| `sender.name` | `senderNickname` |
| `sender.isSelf` | `sendID === 绑定账号 userId` |
| `direction` | 自发→`outbound`；`msgFrom=200`→`system` |
| `occurredAt` | `sendTime`（毫秒） |
| `replyTo` | contentType 114 的 `quoteMessage.serverMsgID` |
| `segments` | contentType 101/102/103/104/105/106/109/110/114/115/117；107/108 转 `custom` |
| `extensions` | `ex` 包成 `openim.ex` 自描述扩展 |

出站：

- 文本→101；@→106（`AtAllTag`）；图片→102；语音→103；视频→104；文件→105；位置→109；自定义→110；引用→114。
- 媒体只支持 `url`；`native`/`uploadId`/`data` 返回 `MEDIA_UNRESOLVED`。
- 多段、卡片、链接、贴纸返回 `UNSUPPORTED_SEGMENT`。
- webhook 的 `content` 是 JSON 字符串；与 AMS 映射时由 provider 解析。
- 已实现 `/msg/newest_seq` + `/msg/pull_msg_by_seq` 按会话 seq 回补；撤回/已读尚未映射到 AMS 事件，webhook 仍不能作为唯一持久化来源。

---

### 4.16 `kook`

| AMS | KOOK 字段 |
|---|---|
| `nativeId` | `d.msg_id` |
| `conversation.kind` | `d.channel_type`：`PERSON`→dm，`GROUP`/`BROADCAST`→group |
| `conversation.nativeId` | 私聊 `d.author_id`（回复目标）；群聊 `d.target_id`（频道 ID） |
| `sender.nativeId` | `d.author_id` |
| `sender.name` | `d.extra.author.nickname` / `username` |
| `direction` | 全部入站；`author_id` 等于机器人自身或 `author.bot=true` 时跳过 |
| `occurredAt` | `d.msg_timestamp`（毫秒） |
| `segments` | type 1→text；9→KMarkdown（用户 `(met)`→`mention kind=user`、`@全体`→`mention_all`、角色 `(rol)`→`mention kind=role`、频道 `(chn)`→`mention kind=channel`）；2→image(url)；3→video(url)；4→file(url)；8→audio(url)；10/12/其他→`unsupported`；255 系统消息跳过 |
| `replyTo` | 入站事件未提供引用字段；出站支持 `quote` |

出站：

- 群聊 `POST /api/v3/message/create`，`target_id` 为频道 ID；私聊 `POST /api/v3/direct-message/create`，`target_id` 为用户 ID。
- 文本按 8000 字符分块，`type=1`；Markdown 文本用 `type=9`；引用用 `quote`（`replyTo.nativeMessageId` 优先）。
- `mention` / `mention_all` 走 KMarkdown：用户 `(met)id(met)`、角色 `(rol)id(rol)`、频道 `(chn)id(chn)`、全体 `(met)all(met)`；缺少平台 ID 时用 `@name`/`#name` 文本兜底。
- 图片先 `POST /api/v3/asset/create`（multipart `file`）拿 `url`，再 `type=2` 发送。
- 视频/语音/文件/卡片/位置/链接出站返回 `UNSUPPORTED_SEGMENT`，不做静默降级。
- 官方每日 10000 条配额；断线重连不做 resume（当前限制）。
- KOOK 会回显机器人自己发出的消息；store 用平台 `msg_id` 把自身回显与本地出站合并成一条。
- 页面 @ 选择器通过 `provider.directory.list`：`channel/view` 取 guild_id，`guild/user-list` 取成员，`guild-role/list` 取角色；`@全体` / `@在线` 作为 special 返回。私聊不返回目录。
### 4.17 `wechat_selkies`

外部 Docker 容器（wechat-selkies）跑官方微信 Linux 客户端；只读导出 API 收消息，Pelorus 桌面 API 发消息。导出字段 → AMS：

| AMS | 导出字段 |
|---|---|
| `nativeId` | `server_id` 按字符串保留（19 位安全）；缺失或为 `0` 时拒收 `MISSING_MESSAGE_ID` |
| `conversation.kind` | `chat_id` 以 `@chatroom` 结尾 → `group`；否则 `dm` |
| `conversation.nativeId` | `chat_id` |
| `conversation.threadId` | 当前统一为 `null` |
| `sender.nativeId` | `sender_id` |
| `sender.name` | `sender`（导出已解析昵称） |
| `occurredAt` | `timestamp`（Unix 秒 → ISO） |
| `segments` | `type=text` → text；`type=system` → text（正文或「系统消息」）；image/voice/video/file/link/card → `unsupported` 并带 `[图片]` 等 summary |

纯 UI 模式（`inboundMode:"ui"`）：`conversation.nativeId` 用会话显示名；`conversation.kind` 由聊天标题 `名字(N)` 判定群聊，否则单聊；`messageId` 为合成的 `ui:<dm|group>:<显示名>:<轮询会话令牌>:<序号>`（令牌每次启动不同，避免重启后序号归零与旧库去重键碰撞）；`sender` 用会话显示名（UI 大纲没有发送者/方向字段）。同名单聊/群聊按类型分别维护已读状态与序号。引用气泡的大纲文本 `<正文> 引用 <被引用人> 的消息 : <被引用内容>` 会解析为 `wechat-selkies.quote.v1` custom 段（`payload.quoteUser/quoteText`）+ 正文 text 段，页面渲染成引用块。群聊 @ 解析为 `mention kind=user`（微信原生零宽 token 或纯文本 `@名字`），页面渲染为蓝色 chip。

图片消息：优先读取渲染副本 `cache/*/Message/*/ImageTemp/*_mid_temp_convert`（按 mtime 从旧到新消费，副本数是这一批图片数的权威来源）；副本是微信 `wxgf`（HEVC）容器时用容器内 ffmpeg 转 PNG 再落盘。副本缺失时才右键气泡「复制」读取 `text/uri-list` 指向的解密原图，最后截取气泡区域。字节落盘为 uploadId 并发 `image` 段；全部失败才降级为 text「图片」。消息列表只暴露可视区几条，图片会占满一屏：发现视窗被新内容整体替换时向上补扫，把滚出视窗的图片重新渲染出来，避免三张图片只入站一张。

出站（Pelorus `look/click/type/key`）：支持 `text`、**原生引用**（`replyTo`：按控件树 bounds 定位被引用气泡 → 右键「引用」→ 输入发送）、**群聊** `mention` 与**图片**（uploadId → 容器内 xclip 写剪贴板 → ctrl+v → 输入框出现 U+FFFC 图片对象后发送）。mention 段带 `kind/nativeId/name`，provider 按 `name` 映射；输入 `@` + 成员名过滤后优先点选微信独立成员选择器，选择器空白时保留「@名字」纯文本发送；单聊上的 mention 返回 `UNSUPPORTED_SEGMENT`。`mention_all` 需要群主/管理员且未真机验证，能力声明为 false。被引用消息必须在当前可见消息列表里，否则返回 `QUOTE_TARGET_NOT_FOUND`；file/audio/video 及其它 custom schema 返回 `UNSUPPORTED_SEGMENT`，在发请求前拒绝，不静默降级。发送点击后输入框仍是本次内容时清理草稿并返回可重试的 `SEND_NOT_TRIGGERED`；上次失败残留的纯图片对象（U+FFFC）也会在下次发送前自动清理。

群成员目录：`provider.directory.list` 打开群聊信息面板读取「聊天成员」，服务端 `GET /api/conversations/:id/directory` 返回 `users`，页面 @ 按钮据此选择成员并发送 `mention{kind,nativeId,name}`。

限制：没有推送，只能轮询；UI 只能按显示名定位，同名单聊/群聊依赖标题成员数消歧，否则拒绝发送；原生引用只能引用当前可见消息；UI 轮询状态只在内存，服务停机期间到达的消息不会自动补录；容器依赖 Docker，首次抓数据库密钥需 `--cap-add SYS_PTRACE`；验证等级 L1（文本/群聊成员 @/原生引用/群成员目录/出站图片/入站图片已真机通过）。

### 4.18 `message.deleted` 跨渠道撤回映射

撤回统一走 AMS `message.deleted` 事件，时间线按 `messageRef.nativeId` 找到原消息并标 `deletedAt`。平台只给原始消息 ID、不给会话时，store 会按当前连接反查消息与会话。

| 渠道 | 平台信号 | 映射 | 状态 |
|---|---|---|---|
| `onebot` | `group_recall` / `friend_recall` | `message_id` → `messageRef.nativeId`；operator 进 `data.operator` | ✅ L4（真实群撤回） |
| `feishu` | `im.message.recalled_v1` | `event.message_id` → `messageRef.nativeId`；`recall_time` → `occurredAt`；`recall_type` → `data.recallType` | ✅ L1（假平台；需在事件订阅里勾选该事件） |
| `wecom_kf` | `sync_msg` 的 `user_recall_msg` / `servicer_recall_msg` | `event.recall_msgid` → `messageRef.nativeId`；`external_userid` + `open_kfid` → 会话 | ✅ L1（假平台；真机待验证） |
| `qqbot` | 频道 `MESSAGE_DELETE` / `PUBLIC_MESSAGE_DELETE` / `DIRECT_MESSAGE_DELETE` | `d.id` → `messageRef.nativeId`；`channel_id`/`guild_id` → 会话；`op_user.id` → `data.operator` | ◐ L1（仅频道；群/C2C 无撤回事件；账号 intents 需包含频道事件位） |
| `weibo_web` | 消息对象 `recall_status=1` | 消息 ID → `messageRef.nativeId`；发送者/接收者 → 会话 | ◐ L1（轮询到该消息时才发事件，非实时） |
| `http` / `x-*` | 入站 body 直接带 `eventType: "message.deleted"` + `messageRef` | 原样透传；由接入方保证字段 | ✅ L1（契约测试） |
| `dingtalk` | 只有撤回 API，无入站撤回推送 | — | ✗ 平台不可用 |
| `wecom` | 只有 24 小时撤回 API，无入站撤回推送 | — | ✗ 平台不可用 |
| `wecom_aibot` | 官方无入站撤回事件 | — | ✗ 平台不可用 |
| `kook` | 未发现入站删除/撤回事件 | — | ✗ 平台不可用 |
| `openim` | webhook 未提供撤回回调 | — | ✗ 待取证 |
| `wechat_ipad` | 网关撤回事件未核实 | — | ✗ 待取证（不做假设） |
| `wechat_selkies` | 导出只有 `type=system` 系统消息，不带被撤回消息 ID | — | ✗ 原始消息不可关联 |
| `bilibili` | `withdrawn` 事件不带目标 `msg_key`（研究记录：type 5 的目标 key 当前未开放） | — | ✗ 只能保留 `[消息已撤回]` 占位 |
| `xianyu` / `taobao` / `xhs` / `douyin` / `jd` | catbus `type=other` 系统事件，不带被撤回消息 ID | — | ✗ 原始消息不可关联 |

`eventId` 由各 provider 按平台事件稳定派生（如 `feishu_recall:<message_id>`、`user_recall_msg:<open_kfid>:<recall_msgid>`、`qqbot:<event_type>:<message_id>`），重复推送由 `inbox_events` 去重。

### 4.19 `taobao_merchant`

| AMS | 平台字段 |
|---|---|
| `nativeId` / `messageId` | `tid:modified`（订单状态变化生成新卡片；无 `modified` 时退回 `tid`；无 `tid` 拒收） |
| `conversation.kind` | 固定 `dm` |
| `conversation.nativeId` | `buyer_open_uid` → `buyer_nick` → `order:<tid>` |
| `sender.nativeId` / `sender.name` | 买家标识 / `buyer_nick`（无买家时 `taobao-order` / `淘宝订单通知`） |
| `direction` | 固定 `system` |
| `occurredAt` | `modified`（缺失时 `created`），按 GMT+8 转 UTC ISO |
| `segments` | 单个 AMS `card`：标题 `淘宝订单`，`blocks` 含订单号/状态/金额/买家/商品/运单号，`fallbackText` 为摘要 |
| 出站 | 不提供；`outbound.send` / `sendText` 返回 `UNSUPPORTED_CAPABILITY`（官方不开放买家私信/客服消息接口） |

## 5. 媒体格式与出站要求

### 5.1 媒体格式白名单

> 协议能表达任意 MIME；下表是**平台实际接受**的格式。不在白名单内 ⇒ `UNSUPPORTED_CAPABILITY`，默认拒绝，不自动转码。

| 渠道 | 图片 | 视频 | 语音 / 音频 | 文件 |
|---|---|---|---|---|
| `qqbot` | JPEG / PNG / GIF（入站 `content_type`） | MP4 | voice（具体编码**未核实**） | 出站暂不开放；单聊入站仅 pdf/doc/txt |
| `wecom_kf` | JPG / PNG，≤10 MB | MP4，≤10 MB | **AMR**，≤2 MB、≤60 秒 | 任意素材，`media_id` |
| `wecom` | JPG / PNG / BMP / GIF | MP4 | **AMR** | txt/pdf/doc/docx/ppt/pptx/xls/xlsx/xml/jpg/jpeg/png/bmp/gif |
| `feishu` | 图片 ≤10 MB（格式未逐一核实） | MP4 | **OPUS**（`file_type=opus`） | ≤30 MB；`opus`/`mp4`/`pdf`/`doc`/`xls`/`ppt`/`stream` |
| `dingtalk` | JPG / GIF / PNG / BMP，≤20 MB | MP4，≤20 MB | **AMR / MP3 / WAV**，≤2 MB | doc/docx/xls/xlsx/ppt/pptx/zip/pdf/rar，≤20 MB |
| `onebot` | 任意（协议端能力决定） | 任意 | 任意 | 任意；`file` 是扩展段 |
| `douyin` | JPG / PNG（未逐一核实） | MP4 | ✗ | ≤10 MB；路径或 URL |
| `xianyu` | JPG / PNG（未逐一核实） | ✗ | ✗ | ✗ |
| `taobao` | JPG / PNG（未逐一核实） | ✗ | ✗ | ✗ |
| `xhs` | ✗（只支持文本） | ✗ | ✗ | ✗ |
| `jd` | ✗（只支持文本） | ✗ | ✗ | ✗ |
| `weibo` | 入站 JPEG/PNG/GIF/WebP base64；出站任意 MIME（默认 `image/png`），≤10 MB | ✗ | ✗ | 入站 base64；出站任意 MIME（默认 `application/octet-stream`），≤5 MB |
| `bilibili` | 入站 URL；出站 png/jpg/jpeg/gif/webp，单张 ≤20MB、最多 3 张（bili-cli 负责上传） | ✗ | ✗ | ✗ |
| `kook` | 入站 URL；出站 PNG/JPEG/GIF 等先 `asset/create` 上传（大小上限**未核实**） | 入站 URL；出站暂不支持 | 入站 URL；出站暂不支持 | 入站 URL；出站暂不支持 |
| `http` | 接入方决定 | 接入方决定 | 接入方决定 | 接入方决定 |

直接回答两个常见问题：

- **PNG**：协议与全部官方渠道都支持（`image/png`）；飞书的图片格式白名单本次未逐一核实。
- **MP4**：`qqbot`、`wecom_kf`、`wecom`、`feishu`、`dingtalk`、`onebot`、`douyin` 都支持；catbus 的闲鱼/淘宝仅图片，小红书/京东仅文本。
- **MP3**：`dingtalk` 的原生语音支持 MP3；`wecom_kf` / `wecom` 只收 AMR，`feishu` 要求 OPUS，catbus 无音频。发 MP3 到这些渠道会得到 `UNSUPPORTED_CAPABILITY`，需要调用方自行转码或改发 `file`（若该渠道支持该文件类型）。

### 5.2 逐渠道出站

| 渠道 | 调用 | 目标 | 媒体处理 | 窗口 / 额度 | 关键限制 |
|---|---|---|---|---|---|
| `qqbot` | `POST /v2/users/{openid}/messages`、`/v2/groups/{group_openid}/messages`、`/channels/{channel_id}/messages`、`/dms/{guild_id}/messages` | openid / group_openid / channel_id / guild_id | 先 `POST .../files` 换 `file_info`，再 `msg_type=7` | 被动回复必须带 `msg_id` + `msg_seq`；C2C 60 分钟/4 次，群 5 分钟/5 次 | 群/C2C 无被动上下文时拒绝发送；`file_info` 分单聊/群聊场景，不能混用 |
| `wecom_kf` | `POST kf/send_msg` | `touser` + `open_kfid` | 先传临时素材拿 `media_id` | 48 小时/5 条 | 文本 2048 字节；素材 3 天过期 |
| `wecom` | `POST message/send` | `touser` + `agentid` | 同上 | 应用日额度；30 次/分、1000 次/时 | `45009` 可重试；撤回 24 小时内 |
| `feishu` | `POST /open-apis/im/v1/messages` 或 `.../{message_id}/reply` | `receive_id`（`open_id`/`chat_id`） | 先上传拿 `image_key`/`file_key` | 1000 次/分、50 次/秒；`uuid` 1 小时幂等 | 文本 150 KB；卡片 30 KB |
| `dingtalk` | `POST {sessionWebhook}` 或 `/v1.0/robot/...` | `sessionWebhook`（被动，约 1.5h）/ `openConversationId`（群主动）/ `userIds`（单聊主动，需 `senderStaffId`） | 公网 URL 走 sessionWebhook；其余 `media/upload` 拿 `media_id`（图片/语音/文件）；视频出站不支持 | 未 ACK 重推；`send.too.fast` | `msgParam` ≤ 15000 字节；主动发送需 `robotCode`；图片 20MB、语音 2MB、文件 20MB |
| `onebot` | `send_private_msg` / `send_group_msg` / `send_msg` | `user_id` / `group_id` | `file` 支持文件名/`file://`/URL/base64 | 默认 500ms 间隔，可用 `_rate_limited` | 群聊需 @；`message_sent` 要过滤 |
| `xianyu` | `catbus xianyu msg send <text> --item/--to/--conversation` | 会话或商品 | `--image`；不支持视频 | 风控 | `--to` 不带 `--item` 会用默认商品 |
| `taobao` | `catbus taobao msg send <text> --item/--conversation` | 会话或商品 | `--image`；不支持视频 | 风控 | 不支持 `--to` |
| `xhs` | `catbus xhs msg send <text> --to/--conversation` | 单聊用户或 `group:` 会话 | 无 | 风控 | 只能单聊；只支持文本；群聊会话只读，发送直接 `UNSUPPORTED`；单聊 `conversation_id` 就是对方用户 id |
| `douyin` | bridge `send`（`scripts/douyin-bridge`） | 用户或会话 | 图片/文件（`url`/`uploadId`/`data`）；视频/音频出站不支持 | 风控 | 文件 ≤10MB；`native` 入站引用不能直接上传 |
| `jd` | `catbus jd msg send <text> --conversation <商家 venderId>`（也支持 `--item`/`--order`） | 商家 venderId（或商品/订单） | 无 | 风控 | 买家侧咚咚；不支持 `--to`；出站只支持文本，媒体段在 provider 层 `UNSUPPORTED_SEGMENT` |
| `weibo` | WebSocket `send_message` 帧 | `toUserId`（对方微博 uid） | base64 `input_image` / `input_file`；图片 ≤10 MB、文件 ≤5 MB | 未公开；文本 2000 字符/块 | 仅私聊；无发送 ACK，写出成功不代表平台已投递 |
| `weibo_web` | `POST /webim/2/direct_messages/new.json`（form） | `uid`（对方微博 uid） | 先 `POST /webim/uploadx.json` 拿 `fid`，再 `media_type=1&fids=...`；图片 ≤20 MB | 未公开；默认 20 秒轮询；频繁发送可能风控 | 仅好友/互关单聊；必须带 `annotations` + `return_detail=1`；无官方发送 ACK |
| `bilibili` | `bili dm send <uid> --file - --image <path>` | 对方 UID | provider 落临时文件后传 `--image`；bili-cli 负责上传 | 私信 10 秒/次、20 次/小时；风控即停 | 仅私聊；文本 500 字；最多 3 图；默认只能回复联系过你/互关的人，`--allow-new` 慎用 |
| `kook` | `POST /api/v3/message/create`（群）或 `/api/v3/direct-message/create`（私聊） | 频道 ID 或用户 ID | 图片先 `POST /api/v3/asset/create` 拿 `url`，再 `type=2` 发送 | 每日 10000 条/开发者账号；单条 8000 字符 | Bot Token 鉴权；系统/机器人消息过滤；8 秒内 `reply_msg_id` 可打折计费 |
| `http` / `x-*` | `POST replyUrl` | `conversationId`，有线程时附 `threadId` | 由 `segments` 透传 | 由接入方决定 | 独立渠道可声明出站扩展键和自定义 schema |
| `taobao_merchant` | 无出站 | — | 无 | — | 官方不开放买家私信/客服消息接口；出站直接返回 `UNSUPPORTED_CAPABILITY` |

---

## 6. 错误与重试映射

| 渠道 | 平台信号 | AMS `code` | `retryable` | `outcomeKnown` |
|---|---|---|---|---|
| 全部 | 网络错误/连接重置 | `UPSTREAM_UNAVAILABLE` | 是 | 发出前 `true`，发出后 `false` |
| `wecom` | `errcode=45009` | `RATE_LIMITED` | 是 | 是 |
| `feishu` | 429 / `230025`（超长） | `RATE_LIMITED` / `INVALID_REQUEST` | 是 / 否 | 是 |
| `dingtalk` | `send.too.fast` | `RATE_LIMITED` | 是 | 是 |
| `qqbot` | `22009` | `RATE_LIMITED` | 是（等配额恢复） | 是 |
| `qqbot` | `304082` / `304083` | `UPSTREAM_UNAVAILABLE` | 是 | 是 |
| `qqbot` | `40054018`（超长） | `INVALID_REQUEST` | 否 | 是 |
| `onebot` | `status=failed` + `retcode` | 按 retcode 分类 | 视 retcode | 通常 `true` |
| `onebot` 12 | `1xxxx`/`2xxxx`/`3xxxx` | `INVALID_REQUEST`/`INTERNAL_ERROR`/`UPSTREAM_UNAVAILABLE` | 前两类否 | `true` |
| `catbus` | 退出码 5 / `RISK_CONTROL` | `RISK_CONTROL` | **否** | `true` |
| `catbus` | 退出码 6 / `NETWORK` | `UPSTREAM_UNAVAILABLE` | 是 | 否 |
| `catbus` | 退出码 4 / `UNSUPPORTED` | `UNSUPPORTED_CAPABILITY` | 否 | 是 |
| `weibo` | HTTP 401 / 403（token） | `AUTH_FAILED` | 否 | 是 |
| `weibo` | WebSocket 关闭码 4002 | 重新取 token 后重连 | 是 | 是 |
| `weibo` | 无发送 ACK | — | 否 | **不可确认** |
| `weibo_web` | `error_code=21301` / HTTP 401/403/302 | `AUTH` | 否 | 是 |
| `weibo_web` | `error_code=100005` / HTTP 429 | `RATE_LIMITED` | 是 | 是 |
| `weibo_web` | `error_code=100001` | `NEED_PERMISSION` | 否 | 是 |
| `weibo_web` | `error_code=100007` | `CONTENT_REJECTED` | 否 | 是 |
| `weibo_web` | HTTP 418 | `RISK_CONTROL` | 否 | 是 |
| `weibo_web` | HTTP 5xx / 网络错误 | `NETWORK` | 是 | 否 |
| `bilibili` | bili-cli `not_logged_in` / `auth_expired` | `AUTH` | 否 | 是 |
| `bilibili` | bili-cli `rate_limited` | `RATE_LIMITED` | 是（从提示解析秒数，默认 10 秒） | 是 |
| `bilibili` | bili-cli `risk_control` / `captcha_required` | `RISK_CONTROL` | 否 | 是 |
| `bilibili` | bili-cli `invalid_argument`（无联系/非互关） | `NEED_ALLOW_NEW` | 否 | 是 |
| `bilibili` | bili-cli `network_error` | `NETWORK` | 是 | `false` |
| `bilibili` | 找不到 `bili` 命令 | `UPSTREAM_UNAVAILABLE` | 是 | 是 |
| 全部 | 请求已发出但响应丢失 | `UPSTREAM_RESULT_UNKNOWN` | 否（先对账） | `false` |

---

## 7. 已知缺陷与漂移（本次取证发现，未修）

| # | 位置 | 事实 | 状态 |
|---|---|---|---|
| 1 | `packages/provider-wecom-kf/index.js` | 原来只保留 `origin=5`（接待人员），官方语义是 3=客户、5=接待人员 | **已修**：改为 `origin=3`，补了 3/4/5 的过滤测试 |
| 2 | `packages/provider-catbus/src/client.js` | `RISK_CONTROL` 标为可重试 | **已修**：只有 `NETWORK` 可重试 |
| 3 | `packages/provider-catbus/src/client.js` | 退出码 6 且无信封时归为 `CATBUS_ERROR` | **已修**：按退出码映射 `NETWORK`/`AUTH_EXPIRED`/`NOT_IMPLEMENTED`/`UPSTREAM` |
| 4 | `packages/provider-qqbot/index.js` | 走 WS 网关；官方已宣布 WS 逐步下线、推荐 Webhook | **未修**：迁移到 Webhook，保留 WS 作为兼容 |
| 5 | `packages/provider-qqbot/index.js` | 群/C2C 发送端点用 `config.paths` 兜底；官方现已给出 `/v2/users/...`、`/v2/groups/...` | **未修**：用官方端点替换并保留覆盖位 |
| 6 | `docs/handoff-rebuild-from-zero.md` §5.5 | 原文写「只转 `origin=5`（客户发的）」 | 历史规格写错；以本表与当前实现为准 |

**2026-11-17 媒体核对后的已知限制**：

- `dingtalk` 入站媒体先换临时 `downloadUrl`，页面过一段时间后图片可能失效；当前不落盘。
- `douyin` 的 `native` 图片/文件引用没有可访问 URL，Web 页面只能显示文件名/[图片]占位；视频/语音入站没有可读地址，保持 `unsupported`。
- `weibo` 入站 base64 媒体受 AMS 256 KiB 内联上限约束，更大的媒体只能 `unsupported`。
- `catbus` 上游只提供 text/image/video/card/other，没有 audio/file/sticker/location/link 字段，这些类型不做假映射。
- `bilibili` 的 type=6 自定义表情通常没有可下载 URL，只能显示 `[表情]` alt。
- 群聊标题：`catbus`、`bilibili` 等上游不提供群名，页面继续显示「群聊 · nativeId」。

---

## 8. 未核实清单（不要当成已知）

1. `qqbot` 文本长度上限；群聊是否能收到 `attachments`；群/C2C 撤回事件。
2. `wecom` 出站是否支持 `location`。
3. `feishu` 群聊已读；`dingtalk` `conversationType="2"` 的官方语义。
4. `onebot` 协议端实现差异（NapCat / Lagrange / LLOneBot 的段支持与频控）。
6. catbus 各平台是否接受远程 URL 作为 `--image`/`--video`。
7. 2 个 planned + 1 个 unavailable 渠道的官方能力结论均基于本次检索；平台随时可能开放或收紧。
8. `weibo` Open IM 的帧级协议没有公开官方文档；文本上限（2000 vs 4000）、频控、自发消息是否回显、发送是否投递均未核实。
9. `bilibili` 复用 bili-cli（MIT）：真实账号 L4 未做；`dm watch` 的 `seqno` 稳定性、`dm send` 的 `msg_keys`、500 字/3 图限制、白名单与限流窗口均需真机复核；bili-cli 升级后先复核输出契约。

---

## 9. 落地顺序建议

| 顺序 | 渠道 | 理由 |
|---|---|---|
| 1 | `http` | 零凭据，可直接用真进程验证 AMS 全链路 |
| 2 | `onebot` | 已有 L4 真机；段模型最丰富，能验证 13 段中的大多数 |
| 3 | `feishu` | 官方渠道能力最全；验证卡片刻、@、线程 |
| 4 | `wecom` / `wecom_kf` | 验证字节长度、素材过期、`origin` 方向 |
| 6 | `dingtalk` | 验证 `sessionWebhook` 运行态与 ACK |
| 7 | `qqbot` | 验证被动回复窗口与 ark |
| 8 | catbus 五平台 | 验证有损降级与 `custom` 卡片 |
