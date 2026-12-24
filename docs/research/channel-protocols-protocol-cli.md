# 渠道协议取证：OneBot 11 / OneBot 12 / Milky / catbus（闲鱼·淘宝·小红书·抖音·京东）

> 取证日期：2026-11-13。
> 范围：只做协议与 CLI 契约取证，不改代码、不装依赖。
> 取证对象：OneBot 11 规范、OneBot 12 规范（候选）、Milky 规范 v1.3、catbus（cv-cat/catbus，MIT）的 `msg` 资源。
>
> 标记约定：
> - **[已核实]**：官方规范或上游仓库文件明确写了。
> - **[规范未定义]**：规范没有规定，属于实现自由或平台特有行为。
> - **[未核实]**：本次没有拿到可靠证据，不臆测。
>
> 所有行号均指取证时对应分支的文件行号；OneBot 11 用 `master`，OneBot 12 用 `botuniverse/onebot` 的 `master`，Milky 用 `main`，catbus 用 `master`。完整 URL 见第 4 节。

---

## 0. 结论摘要（先给统一协议设计）

1. **会话标识不能只存一个 `peer_id`。** OneBot 11 用 `message_type` 区分私聊/群聊（`onebot-11/event/message.md` L14-L16、L50-L55）；OneBot 12 用 `detail_type` + 不同 id 字段（`specs/interface/message/actions.md` L13-L20）；Milky 用 `message_scene` + `peer_id`，`peer_id` 在 friend/group/temp 三种场景下含义不同（`protocol/src/ir/common.ts` L266-L292）；catbus 的 `conversation_id` 是平台私有字符串，可能是对方用户 id、群 id、商家 id、`<uid>:<uid>` 复合串，甚至是 `group:<群 id>`（catbus 各平台文档与会话代码）。统一键至少要是 `(channel, account, scene, conversation_id)`，`peer_id` 只能作为附加字段。
2. **消息内容模型分两派。** OneBot 11 / OneBot 12 / Milky 都是 `{type, data}` 消息段数组；catbus 是扁平的 `Message {type, text, media[], ...}`，没有 @、回复、表情等段（`catbus/AGENTS.md` L815、L859）。统一协议应以“消息段数组 + 纯文本兜底 + 媒体数组”为规范模型，catbus 适配器做有损降级，不允许反向强迫所有渠道都产生段。
3. **发送语义四家都不同。** OneBot 11 分 `send_private_msg` / `send_group_msg` / `send_msg`；OneBot 12 统一 `send_message` + `detail_type`；Milky 分 `send_private_message` / `send_group_message`；catbus 是 CLI 子命令 + `--to` / `--conversation` / `--item` 等平台私有目标参数。统一出站 API 只能暴露“渠道 + 会话 + 段数组”，平台 action 名和 CLI 参数必须在 provider 内消化。
4. **富媒体上传模型不同。** OneBot 11 的 `image.file` 直接接受收到的文件名、`file://` 绝对路径、`http(s)://`、`base64://`（`onebot-11/message/segment.md` L86-L97）；Milky 的出站段用 `uri`，同样支持 `file://` / `http(s)://` / `base64://`（`protocol/src/ir/common.ts` L408-L419）；OneBot 12 的标准段只带 `file_id`，发送前必须先调 `upload_file`（`specs/interface/file/actions.md` L5-L45）；catbus 由 CLI 在 `msg send` 时用 `--image` / `--video` / `--file` 自行上传。统一协议应抽象 `MediaRef`，由适配器决定“直接 URI”还是“先上传换 file_id”。
5. **错误语义不能只看 HTTP 状态。** OneBot 11 业务失败也返回 HTTP 200，要看 `status` / `retcode`（`onebot-11/communication/http.md` L37-L65）；OneBot 12 用 `retcode` 分段（1xxxx 请求错误、2xxxx 处理器错误、3xxxx 执行错误，`specs/connect/data-protocol/action-response.md` L41-L99）；Milky 同样 HTTP 200 + `status` / `retcode`，`-403` 未登录、`-400` 参数错误（`docs/content/guide/communication.md` L48-L94）；catbus 用进程退出码 0-7 + 信封 `error{code,message,hint,detail}`（`docs/guide/output.md` L162-L176）。
6. **风控不是普通可重试错误。** catbus 明确写：`RISK_CONTROL`（退出码 5）表示验证码、限流或封禁，**不要连续重试**，否则账号可能被标记更久甚至封号（`docs/guide/faq.md` L107-L117）。本仓 `packages/provider-catbus/src/client.js` L136-L137 目前把 `RISK_CONTROL` 标成 `retryable: true`，与上游文档冲突；这是统一协议层必须修正的语义（本次只取证，不改代码）。
7. **自发消息回显是自环风险。** OneBot 11 的 `message_sent` 是 go-cqhttp/NapCat 等实现的扩展，默认不上报，开启后会把机器人自己发的消息再推进事件流（go-cqhttp 文档 event 页；NapCat 文档 basic_event）。catbus 的 `Message.from` 也可能等于账号自己；xhs 的 `msgListen` 代码没有按发送者过滤（`catbus/src/platforms/xhs/web/commands.ts` L1149-L1193）。统一层必须标记或丢弃 `self` 消息，绝不能再次进入自动回复。
8. **去重键必须自己定。** OneBot 12 事件有唯一 `id`（`specs/connect/data-protocol/event.md` L5-L13）；OneBot 11 只有 `message_id`（int32，不保证全局唯一）；Milky 只有 `message_seq`（与 scene/peer 绑定，规范没有说全局唯一）；catbus 只有 `Message.id`（平台私有，可能为 null）。统一层应使用 `(channel, account, conversation_id, message_id)` 作为主去重键，事件 `id` 作为补充；catbus 断线重连后可能重复，不能依赖其进程内 `seen` 集合。

---

## 1. 总览表

### 1.1 入站 / 出站 / 内容模型 / 群聊

| 渠道 | 入站形态 | 认证 | 出站调用 | 内容模型 | 私聊 / 群聊 | 已读 / 撤回 / 编辑 |
|---|---|---|---|---|---|---|
| `onebot`（OneBot 11） | 正向 WS 的 `/event`；反向 WS 的 Event/Universal 客户端；HTTP POST 推送 | HTTP/正向/反向 WS：access token（`Authorization: Bearer` 或 `?access_token=`）；HTTP POST：`X-Signature` 签名 | HTTP `POST /<action>` 或 WS `{action, params, echo}`；`send_private_msg` / `send_group_msg` / `send_msg` | `{type,data}` 段数组，或 CQ 码字符串；段类型丰富（text/face/image/record/video/at/reply/forward/node/xml/json 等） | 私聊、群聊都支持；私聊还有临时会话 `sub_type=group` | 撤回 `delete_msg`；已读、编辑规范未定义 |
| `onebot`（OneBot 12） | 正向 WS、反向 WS、HTTP Webhook；另有 `get_latest_events` 轮询 | access token：`Authorization: Bearer` | 统一 `send_message` + `detail_type` + `user_id`/`group_id`/`guild_id`/`channel_id` | `{type,data}` 段数组；标准段 text/mention/mention_all/image/voice/audio/video/file/location/reply；媒体用 `file_id` | 私聊、群聊、频道（guild/channel） | 撤回 `delete_message`；已读、编辑规范未定义 |
| `milky` | HTTP `/api` 发请求；事件走 WS `/event`、SSE `/event` 或 WebHook POST | `Authorization: Bearer {access_token}`；WS/SSE 也支持 `?access_token=` | `POST /api/send_private_message`、`POST /api/send_group_message` | `{type,data}` 段数组；出站 10 种、入站 14 种；媒体用 `uri`（file/http/base64） | 私聊 friend、群聊 group、临时会话 temp | 撤回 `recall_private_message` / `recall_group_message`；已读 `mark_message_as_read`；编辑未定义 |
| `catbus` / `xianyu` | CLI 子进程 `catbus xianyu msg listen -o jsonl`，stdout 每行一个 Message | 本地凭证文件，`-a <账号>` 选择；无 per-call token | `catbus xianyu msg send <text> --item/--to/--conversation ... -o json` | 扁平 `Message {id, conversation_id, from, type, text, media[], created_at}`；`type` 只有 text/image/video/card/other | 仅私聊；文档没有群聊概念 | 撤回/已读/删除均为 planned；编辑无 |
| `catbus` / `taobao` | 同上 | 同上 | `catbus taobao msg send <text> --item/--conversation ...`；**不支持 `--to`** | 同上 | 仅私聊 | 撤回/已读/删除均为 planned；编辑无 |
| `catbus` / `xhs` | 同上 | 同上 | `catbus xhs msg send <text> --to/--conversation`；**只能单聊** | 同上 | 私聊；群聊会话只能 `msg list` / `msg history`，id 为 `group:<群 id>` | 已读 `msg read`、撤回 `msg revoke`、删除 `msg delete` 已实现；编辑无 |
| `catbus` / `douyin` | 同上 | 同上 | `catbus douyin msg send <text> --to/--conversation`，可加 `--image` / `--video` / `--file` / `--share` | 同上 | 仅私聊 | 撤回/已读/列表/历史均为 planned；编辑无 |
| `catbus` / `jd` | 同上 | 同上 | `catbus jd msg send <text> --item/--conversation/--order ...`；**不支持 `--to`** | 同上 | 仅商家客服私聊 | 撤回/已读/删除均为 planned；编辑无 |

### 1.2 频控与风控

| 渠道 | 频控 / 风控语义 |
|---|---|
| OneBot 11 | 规范提供 `_rate_limited` action 后缀，排队执行；默认 `api.rate_limit_interval = 500ms`（`api/README.md` L31-L41）。没有统一的风控错误码，取决于协议端。 |
| OneBot 12 | 规范没有统一频控；执行错误用 `34xxx Platform Error` 表示平台限制（`action-response.md` L80-L99）。 |
| Milky | 文档没有写频控或限流错误码；错误码由协议端自行决定，`-403` 未登录、`-400` 参数错误（`communication.md` L48-L94）。 |
| catbus（全部平台） | 退出码 5 `RISK_CONTROL`，`detail.kind` 为 `captcha` / `rate_limit` / `blocked`；上游明确要求停一停、不要连续重试（`output.md` L174；`faq.md` L107-L117）。 |
| xianyu | 继承 catbus 风控；`msg send` 尚未真机验证，可能打扰真人（`docs/platforms/xianyu.md` L138-L144）。 |
| taobao | 继承 catbus 风控；`msg send` 尚未真机验证（`docs/platforms/taobao.md` L121-L126）。 |
| xhs | 评论/登录容易触发人机验证（HTTP 461/471）；catbus 的批量测试对 xhs 用 4 秒间隔（`AGENTS.md` L1048），但这不是文档化的 API 频控承诺；`msg send` 尚未真机验证（`docs/platforms/xhs.md` L203-L214）。 |
| douyin | 写操作受设备风控（dtrait）限制；缺少设备素材时点赞可能导致登录态被踢；`msg listen`、`msg send` 尚未真机验证（`docs/platforms/douyin.md` L208-L214）。 |
| jd | 风控较严，真机验证时测试账号被封过；`item get` 与评价接口曾被 605/403 拦住（`docs/platforms/jd.md` L165-L171）。 |

---

## 2. 逐渠道

### 2.1 `onebot`（OneBot 11）

#### A. 入站

> 协议端（NapCat / Lagrange / LLOneBot 等）在进程外运行，本仓只走协议，不复制其代码。下面只写 OneBot 11 规范定义的部分。

**传输形态**：OneBot 11 定义了四种通信方式：HTTP（OneBot 作为服务端提供 API）、HTTP POST（OneBot 作为客户端推送事件）、正向 WebSocket（OneBot 作为 WS 服务端）、反向 WebSocket（OneBot 作为 WS 客户端）（`onebot-11/communication/README.md` L3-L8）。

- 正向 WS：接受 `/api`、`/event`、`/` 三种路径；`/event` 只推事件，`/` 在同一连接上同时提供 API 和事件（`communication/ws.md` L8、L49-L59）。
- 反向 WS：协议端作为客户端连用户配置的 URL，握手头带 `X-Self-ID`（机器人 QQ 号）和 `X-Client-Role`（`API` / `Event` / `Universal`）；Universal 才是在一条连接上同时提供两种服务（`communication/ws-reverse.md` L11-L31）。
- HTTP POST：OneBot 作为客户端向配置的 URL 推送事件；本次未展开签名细节（见 `communication/http-post.md`）。

**认证**：HTTP、正向 WS、反向 WS 都用 access token。客户端请求头加 `Authorization: Bearer <token>`；不能改头时可加 `?access_token=<token>`；反向 WS 在握手请求头里带同样的 `Authorization`（`communication/authorization.md` L7-L35）。HTTP POST 通信方式不使用 access token，而是用 `X-Signature` 签名（`communication/authorization.md` L7；`communication/http-post.md`）；本次未展开签名算法。

**事件报文结构**：所有事件都有 `time`（int64 秒）、`self_id`（机器人 QQ 号）、`post_type`（`message` / `notice` / `request` / `meta_event`）（`event/README.md` L19-L32）。消息事件分私聊与群聊。

私聊字段（`event/message.md` L6-L33）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `time` | int64 | 事件时间戳（秒） |
| `self_id` | int64 | 收到事件的机器人 QQ 号 |
| `post_type` | string | `message` |
| `message_type` | string | `private` |
| `sub_type` | string | `friend` / `group` / `other`；`group` 表示群临时会话 |
| `message_id` | int32 | 消息 ID |
| `user_id` | int64 | 发送者 QQ 号 |
| `message` | message | 消息内容；可能是 CQ 码字符串或消息段数组，取决于协议端配置 |
| `raw_message` | string | 原始消息内容（CQ 码字符串） |
| `font` | int32 | 字体 |
| `sender` | object | 发送人信息；字段是“尽最大努力提供”，不保证都有（L33） |

群聊字段（`event/message.md` L42-L84）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `message_type` | string | `group` |
| `sub_type` | string | `normal` / `anonymous` / `notice` |
| `group_id` | int64 | 群号 |
| `user_id` | int64 | 发送者 QQ 号 |
| `anonymous` | object/null | 匿名信息：`id` / `name` / `flag` |
| `sender` | object | `user_id` / `nickname` / `card` / `sex` / `age` / `area` / `level` / `role` / `title` |

私聊样例（按规范字段构造，不冒充真机抓包）：

```json
{
  "time": 1763000000,
  "self_id": 1000000006,
  "post_type": "message",
  "message_type": "private",
  "sub_type": "friend",
  "message_id": 205000001,
  "user_id": 1000000003,
  "message": [
    { "type": "text", "data": { "text": "你好" } }
  ],
  "raw_message": "你好",
  "font": 0,
  "sender": {
    "user_id": 1000000003,
    "nickname": "买家",
    "sex": "unknown",
    "age": 0
  }
}
```

群聊样例：

```json
{
  "time": 1763000001,
  "self_id": 1000000006,
  "post_type": "message",
  "message_type": "group",
  "sub_type": "normal",
  "message_id": 205000002,
  "group_id": 987654321,
  "user_id": 123456789,
  "anonymous": null,
  "message": [
    { "type": "at", "data": { "qq": "1000000006" } },
    { "type": "text", "data": { "text": " 大家好！" } }
  ],
  "raw_message": "[CQ:at,qq=1000000006] 大家好！",
  "font": 0,
  "sender": {
    "user_id": 123456789,
    "nickname": "群友A",
    "card": "管理员",
    "sex": "unknown",
    "age": 0,
    "area": "",
    "level": "1",
    "role": "admin",
    "title": ""
  }
}
```

**消息段类型与字段**（`message/segment.md` L1-L26 为总目录）：

| 段类型 | `data` 关键字段 | 备注 |
|---|---|---|
| `text` | `text` | 纯文本（L31-L48） |
| `face` | `id` | QQ 表情 ID（L50-L67） |
| `image` | `file`、`type`、`url`、`cache`、`proxy`、`timeout` | 收：`file` 文件名、`url`；发：`file` 支持文件名 / `file://` / `http(s)://` / `base64://`（L69-L97） |
| `record` | `file`、`magic`、`url`、`cache`、`proxy`、`timeout` | 发送时 `file` 形式同图片（L99-L123） |
| `video` | `file`、`url`、`cache`、`proxy`、`timeout` | 发送时 `file` 形式同图片（L125-L148） |
| `at` | `qq` | `qq` 可为 QQ 号或 `all`（L150-L167） |
| `rps` / `dice` | 无 | 猜拳 / 骰子（L169-L193） |
| `shake` | 无 | 窗口抖动快捷方式（L195-L210） |
| `poke` | `type`、`id`、`name` | 戳一戳（L212-L232） |
| `anonymous` | `ignore` | 匿名发消息（发送）（L234-L253） |
| `share` | `url`、`title`、`content`、`image` | 链接分享（L255-L276） |
| `contact` | `type`、`id` | 推荐好友 / 群（L278-L318） |
| `location` | `lat`、`lon`、`title`、`content` | 位置（L320-L341） |
| `music` | `type`、`id` / `url`、`audio`、`title` 等 | 音乐分享（L343-L389） |
| `reply` | `id` | 回复消息 ID（L391-L408） |
| `forward` | `id` | 合并转发（接收），内容需 `get_forward_msg`（L410-L427） |
| `node` | `id` / `user_id`、`nickname`、`content` | 合并转发节点（发送）（L429-L491） |
| `xml` / `json` | `data` | XML / JSON 消息（L493-L529） |

**消息格式**：数组格式与 CQ 码字符串格式在基本语义上等价；段对象固定 `{type, data}`，`data` 可为 null（`message/array.md` L6-L23）。事件里的 `message` 实际类型取决于协议端配置，支持字符串和消息段数组两种（`event/README.md` L48）；API 参数 `message` 还接受单个消息段对象（`api/README.md` L17）。

**会话标识**：私聊用 `message_type=private` + `user_id`；群聊用 `message_type=group` + `group_id`。私聊的临时会话没有单独的 `group_id` 字段，只能靠 `sub_type=group` 识别（`event/message.md` L14-L16）。统一层要把 `sub_type=group` 映射成 `temp` 场景，否则会把临时会话误当普通好友私聊。

**消息 ID / 发送者 / 时间**：`message_id` 是 int32（L17），不保证跨会话或跨账号全局唯一；发送者用 `sender.user_id` 和 `sender.nickname` / `card`，但规范明确说这些字段是尽最大努力提供、可能缺失或过期（L33、L84）；时间 `time` 是秒级 Unix 时间戳（L11）。

**去重 / 重试**：规范没有定义事件去重或至少一次/恰好一次语义，不能假设“只投递一次”。`message_id` 是唯一可用的消息级键，但只有 int32 且不保证全局唯一，去重时应与 `self_id` + 会话 id 组合。重试只能按传输层错误（HTTP 429/5xx、连接断开）做退避；`status=failed` 的业务错误规范没有说可重试。

**`message_sent` 自发消息（实现扩展）**：OneBot 11 规范本身只列 `message` / `notice` / `request` / `meta_event`（`event/README.md` L27-L32），没有 `message_sent`。go-cqhttp 文档把 `message_sent` 列为 `post_type` 的取值，字段与普通 `message` 一致，区别只是“bot 发出的消息”；默认不上报，需要开 `report-self-message`。NapCat 文档同样把 `post_type` 标成 `'message' | 'message_sent'`，但 `message_sent` 没有额外字段说明。NapCat 的 `reportSelfMessage` 默认 false；官方 issue #2106 还记录了一个坑：QQ 内核 3.2.34 之后自发消息可能因 `sendStatus` 终态为 `NOSEQ` 而被静默跳过。**统一层必须把 `message_sent` 标记为 `self=true` 并丢弃，绝不能重新进入自动回复。**

**频控**：OneBot 11 提供 `_rate_limited` action 后缀，所有 API 都可以加，主要给发送消息用；限速调用排队执行，响应 `status=async`；默认排队间隔 500ms，可配置（`api/README.md` L31-L41）。这是协议端能力，不是平台保证。

#### B. 出站

**HTTP 调用形状**：OneBot 作为 HTTP 服务端，接受路径 `/:action`（或 `/:action/`），GET 或 POST；参数可用 query、urlencoded 表单或 JSON（`communication/http.md` L7-L33）。

```http
POST /send_private_msg HTTP/1.1
Host: 127.0.0.1:5700
Content-Type: application/json

{
  "user_id": 1000010000,
  "message": "hello"
}
```

`send_private_msg` 参数：`user_id`、`message`、`auto_escape`；响应 `data.message_id`（`api/public.md` L42-L56）。`send_group_msg` 参数：`group_id`、`message`、`auto_escape`；响应 `data.message_id`（L58-L72）。`send_msg` 参数：`message_type`（`private` / `group`）、`user_id` / `group_id`、`message`、`auto_escape`；不传 `message_type` 时按传入的 id 参数判断（L74-L90）。`auto_escape` 表示把 `message` 当纯文本发送、不解析 CQ 码，只在 `message` 是字符串时有效（L50）。

**WS 调用形状**（`communication/ws.md` L12-L47）：

```json
{
  "action": "send_private_msg",
  "params": { "user_id": 10001000, "message": "你好" },
  "echo": "123"
}
```

响应与 HTTP 响应结构相同，额外带回 `echo`；WS 中 HTTP 状态码被移到 `retcode`，例如 404 对应 `retcode=1404`（L27-L47）。

**富媒体发送**：OneBot 11 不需要先上传；`image` / `record` / `video` 段的 `file` 字段直接接受收到的文件名、`file://` 绝对路径、`http(s)://` URL、`base64://` 数据（`message/segment.md` L86-L97、L123、L148）。`cache` / `proxy` / `timeout` 只对网络 URL 生效。

**撤回**：`delete_msg`，参数 `message_id`（`api/public.md` L92-L102）。规范没有已读、编辑 API。

**错误语义**：HTTP 状态码 401（未提供 token）、403（token 不符）、406（Content-Type 不支持）、400（正文格式错误）、404（API 不存在）；其余无论成败都是 200（`communication/http.md` L37-L44）。200 时 body 为 `{status, retcode, data}`：`status=ok` 且 `retcode=0` 成功；`status=async` 且 `retcode=1` 表示已异步提交、结果不可知；`status=failed` 表示失败，具体错误看协议端日志（L46-L65）。规范没有给出“哪些 retcode 可重试”的分类。

**文本长度 / 平台限制**：规范没有规定文本长度上限；实际限制在 QQ 与协议端，**[未核实]**。

#### C. 能力矩阵

| 能力 | OneBot 11 |
|---|---|
| 私聊 | 支持（`message_type=private`；含临时会话 `sub_type=group`） |
| 群聊 | 支持（`message_type=group`） |
| 频道 / Guild | 标准未定义 |
| 文本 | 支持 |
| 图片 | 支持（收/发） |
| 语音 | 支持（`record`） |
| 视频 | 支持 |
| 文件 | 标准段列表没有 `file`；群文件上传是 notice 事件；发送文件需协议端扩展（**[未核实]**） |
| @ | 支持（`at`，含 `all`） |
| 回复 | 支持（`reply`，引用 `message_id`） |
| 合并转发 | 支持（`forward` 收、`node` 发） |
| 表情 | 支持（`face`） |
| 链接 / 位置 / 音乐 | 支持（`share` / `location` / `music`） |
| 撤回 | 支持（`delete_msg`） |
| 已读 | 标准未定义 |
| 编辑 | 标准未定义 |
| 群管理 | 支持（踢人、禁言、管理员、群名片、退群等，`api/public.md` L150-L285） |

#### D. 平台特有字段与坑

- `post_type` / `message_type` / `sub_type` 三层判别；`sub_type` 的取值空间私聊和群聊不同（`event/message.md` L14-L16、L50-L55）。
- `raw_message` 是 CQ 码字符串，和 `message` 数组可能同时存在；不要把 `raw_message` 当唯一内容源。
- `sender` 字段“尽最大努力提供”，群名片 `card`、角色 `role`、头衔 `title` 都可能缺失或过期（L33、L84）。
- OneBot 11 **标准段列表没有 `file`**；群文件上传是 `notice` 事件（`event/notice.md` L15-L36），发送文件不是标准能力。部分协议端可能扩展 `file` 段，但不能当标准用（**[未核实]**）。
- `message_id` 是 int32；不同协议端/账号可能重复，不能当全局主键。
- `self_id` 必须保留，否则多账号场景无法判断事件属于哪个机器人。
- `message_sent` 默认关闭；开启后是自环源；NapCat 在 QQ 内核 3.2.34+ 还有自发消息丢失的 bug。
- 正向 WS 的 `/api` 和 `/event` 是两条连接或 `/` 一条连接；反向 WS 的 API/Event/Universal 也是不同客户端类型，接错会只收到一半（`communication/ws-reverse.md` L11-L15）。
- `_rate_limited` 是排队不是限流保证；平台侧仍可能风控。
- 规范没有已读/编辑；不要在上层暴露这两个能力。

---

### 2.2 `onebot`（OneBot 12）

> OneBot 12 是 OneBot 标准的下一代候选规范，仓库为 `botuniverse/onebot` 的 `specs/`，文档站 `12.onebot.dev`。它与 OneBot 11 不是兼容关系，字段名、事件模型、发送动作都变了。

#### A. 入站

**传输形态**：OneBot Connect 定义四种通信方式：HTTP、HTTP Webhook、正向 WebSocket、反向 WebSocket（`specs/connect/index.md` L8-L13）。事件由实现主动推送；动作请求由应用端发起（L17-L21）。WebSocket 服务器接受路径 `/`，事件与动作响应都走 JSON 文本帧；二进制 MessagePack 可选（`specs/connect/communication/websocket.md` L15-L32）。

**认证**：配置了非空 `access_token` 时，WebSocket 在协议 upgrade 前按与 HTTP 相同的方式鉴权；失败返回 401（`specs/connect/communication/websocket.md` L17-L19、L36-L40）。HTTP/Webhook 的具体头格式见 `specs/connect/communication/http.md`（本次未逐行展开）。

**事件信封**（`specs/connect/data-protocol/event.md` L5-L25）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | 事件唯一标识符 |
| `time` | float64 | Unix 时间戳（秒），优先用平台时间 |
| `type` | string | `meta` / `message` / `notice` / `request` |
| `detail_type` | string | 事件详细类型 |
| `sub_type` | string | 详细类型的下一级，可为空字符串 |
| `self` | object | 非元事件必须；`{platform, user_id}` |

私聊消息事件（`12.onebot.dev/interface/user/message-events/`）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `detail_type` | string | `private` |
| `message_id` | string | 消息唯一 ID |
| `message` | message | 消息段数组 |
| `alt_message` | string | 纯文本替代表示，可为空 |
| `user_id` | string | 发送者用户 ID |

群聊消息事件（`12.onebot.dev/interface/group/message-events/`）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `detail_type` | string | `group` |
| `message_id` | string | 消息唯一 ID |
| `message` | message | 消息段数组 |
| `alt_message` | string | 纯文本替代表示 |
| `group_id` | string | 群 ID |
| `user_id` | string | 发送者用户 ID |

**注意：OneBot 12 标准消息事件没有 `sender` 对象，也没有昵称/群名片字段。** 昵称、角色等需要实现用带前缀的扩展字段提供（`12.onebot.dev/interface/rules/` 的扩展规则；消息事件页只列 `user_id`）。这是和 OneBot 11 最大的字段差异之一。

私聊样例（规范示例，`specs/connect/data-protocol/event.md` L30-L54）：

```json
{
  "id": "b6e65187-5ac0-489c-b431-53078e9d2bbb",
  "self": { "platform": "qq", "user_id": "123234" },
  "time": 1632847927.599013,
  "type": "message",
  "detail_type": "private",
  "sub_type": "",
  "message_id": "6283",
  "message": [
    { "type": "text", "data": { "text": "OneBot is not a bot" } }
  ],
  "alt_message": "OneBot is not a bot",
  "user_id": "123456788"
}
```

群聊样例（按规范字段构造）：

```json
{
  "id": "0d6f6f4e-7f3a-4a3e-9f3e-2f5c1d7a8b90",
  "self": { "platform": "qq", "user_id": "123234" },
  "time": 1632847928.123456,
  "type": "message",
  "detail_type": "group",
  "sub_type": "",
  "message_id": "6284",
  "message": [
    { "type": "mention", "data": { "user_id": "123234" } },
    { "type": "text", "data": { "text": " 大家好" } }
  ],
  "alt_message": "@机器人 大家好",
  "group_id": "12345",
  "user_id": "123456788"
}
```

**消息段类型**（`specs/interface/message/segments.md` L1-L202）：

| 段类型 | `data` 字段 | 备注 |
|---|---|---|
| `text` | `text` | 纯文本（L1-L18） |
| `mention` | `user_id` | @ 某人；OneBot 11 叫 `at`（L20-L37） |
| `mention_all` | 无 | @ 全体（L39-L52） |
| `image` | `file_id` | 图片文件 ID（L54-L71） |
| `voice` | `file_id` | 语音（L73-L90） |
| `audio` | `file_id` | 音频（与语音区分，L92-L113） |
| `video` | `file_id` | 视频（L115-L132） |
| `file` | `file_id` | 文件（L134-L151） |
| `location` | `latitude`、`longitude`、`title`、`content` | 位置（L153-L176） |
| `reply` | `message_id`、`user_id` | 回复；发送时 `user_id` 可不传（L178-L201） |

**消息数据类型的三种形态**：事件和动作响应里，`message` 必须是消息段数组；动作请求参数里，数组是推荐形式，单个段对象或纯字符串也允许，字符串理解为单个纯文本段（`12.onebot.dev/interface/message/type/`）。`alt_message` 是事件里的纯文本替代表示，例如 `"OneBot is not a bot[图片]"`。

**会话标识**：`detail_type` + id 字段。`private` 用 `user_id`；`group` 用 `group_id`；`channel` 用 `guild_id` + `channel_id`；扩展类型可以用 `qq.discuss` + `qq.discuss_id` 这类带前缀的 `detail_type`（`specs/interface/message/actions.md` L3-L9、L13-L20）。`self` 对象区分多机器人账号（`self.platform` + `self.user_id`）。

**消息 ID / 发送者 / 时间**：`message_id` 是 string（`actions.md` L24-L27），事件还有独立的 `id` 用于事件去重（`event.md` L5-L13）。发送者只有 `user_id`，没有标准昵称；时间 `time` 是 float64 秒（`event.md` L10）。

**去重 / 重试**：事件 `id` 是唯一标识符，适合做事件级去重；`message_id` 是消息级标识。动作请求可以带 `echo`（string）用于唯一标识一次请求，响应原样返回（`specs/connect/data-protocol/action-request.md` L16-L20；`action-response.md` L18-L24）。规范没有定义事件重投语义；重试应按 `retcode` 分类。

**频控**：规范没有统一频控；`34xxx Platform Error` 表示平台侧限制（`action-response.md` L80-L99）。

**自发消息**：OneBot 12 规范没有定义 `message_sent` 或等价的“机器人自发消息”事件；是否上报由实现决定，**[未核实]**。

#### B. 出站

**统一动作 `send_message`**（`specs/interface/message/actions.md` L1-L61）：

| 参数 | 类型 | 说明 |
|---|---|---|
| `detail_type` | string | `private` / `group` / `channel` 或扩展类型 |
| `user_id` | string | `detail_type=private` 时必填 |
| `group_id` | string | `detail_type=group` 时必填 |
| `guild_id` | string | `detail_type=channel` 时必填 |
| `channel_id` | string | `detail_type=channel` 时必填 |
| `message` | message | 消息内容（段数组推荐） |

响应：`message_id`（string）+ `time`（float64 秒）（L24-L27）。

请求示例（L31-L47）：

```json
{
  "action": "send_message",
  "params": {
    "detail_type": "group",
    "group_id": "12467",
    "message": [
      { "type": "text", "data": { "text": "我是文字巴拉巴拉巴拉" } }
    ]
  }
}
```

响应示例（L49-L61）：

```json
{
  "status": "ok",
  "retcode": 0,
  "data": { "message_id": "2452352435", "time": 1632847927.599013 },
  "message": ""
}
```

**富媒体发送必须先上传**：标准 `image` / `voice` / `audio` / `video` / `file` 段只带 `file_id`（`segments.md` L54-L151）。发送前先调 `upload_file`：

| 参数 | 说明 |
|---|---|
| `type` | `url` / `path` / `data` 或扩展 |
| `name` | 文件名 |
| `url` / `path` / `data` | 按 `type` 三选一 |
| `sha256` | 可选，原始二进制 SHA256 |

响应 `data.file_id`（`specs/interface/file/actions.md` L5-L45）。另有 `upload_file_fragmented` 分片上传（L51 起）。这意味着 OneBot 12 适配器不能像 OneBot 11 那样把 `http://` 直接塞进图片段，必须先走上传动作。

**撤回**：`delete_message`，参数 `message_id`（`actions.md` L63-L96）。规范没有已读、编辑动作（`actions.md` 全文件只有 `send_message` 与 `delete_message`）。

**错误语义**（`specs/connect/data-protocol/action-response.md` L41-L99）：

| retcode 段 | 含义 | 典型处理 |
|---|---|---|
| `0` | 成功 | — |
| `10001`-`10102` | 动作请求错误（Bad Request / Unsupported Action / Bad Param / Unsupported Param / Unsupported Segment / Bad Segment Data / Unsupported Segment Data / Who Am I / Unknown Self） | 不重试，修请求 |
| `20001`-`20002` | 动作处理器错误 | 可重试，但要看实现 |
| `31xxx`-`36xxx` | 执行错误：Database / Filesystem / Network / Platform / Logic / I Am Tired | `33xxx` 网络可退避重试；`34xxx` 平台错误看具体；`35xxx` 逻辑错误不重试 |
| `4xxxx`-`5xxxx` | 保留段 | 不使用 |
| `6xxxx`-`9xxxx` | 其它错误段 | 实现自定义 |

**文本长度 / 平台限制**：规范没有规定；**[未核实]**。

#### C. 能力矩阵

| 能力 | OneBot 12 |
|---|---|
| 私聊 | 支持（`detail_type=private`） |
| 群聊 | 支持（`detail_type=group`） |
| 频道 / Guild | 支持（`detail_type=channel`，`guild_id` + `channel_id`） |
| 文本 | 支持 |
| 图片 / 语音 / 音频 / 视频 / 文件 | 支持，但都要 `file_id`，发送前 `upload_file` |
| @ | 支持（`mention` / `mention_all`） |
| 回复 | 支持（`reply.message_id`） |
| 位置 | 支持（`location`） |
| 合并转发 | 标准段列表里没有 `forward` / `node`；需要扩展 |
| 表情 | 标准段列表里没有 `face`；需要扩展 |
| 撤回 | 支持（`delete_message`） |
| 已读 | 标准未定义 |
| 编辑 | 标准未定义 |

#### D. 平台特有字段与坑

- `id` 是事件唯一标识，`message_id` 是消息标识，两者不要混用。
- `self` 是对象，不是字符串；多账号共用一个连接时必须带 `self`，否则实现可以返回 `10101 Who Am I`（`action-request.md` L22-L30）。
- `action` 请求可以带 `echo`（string）；响应会原样返回，适合做请求关联（L16-L20、`action-response.md` L18-L24）。
- 没有标准 `sender` 对象；昵称、群名片、角色只能走扩展字段，统一层必须允许这些字段缺失。
- 媒体段只有 `file_id`；不要试图把 OneBot 11 的 `file://` / `base64://` 直接放进 OneBot 12 段。
- `message` 在事件里必须是数组，在动作请求里可以是字符串/单段/数组；解析器要兼容三种输入（`12.onebot.dev/interface/message/type/`）。
- OneBot 12 仍是候选规范，协议端实现覆盖度不如 OneBot 11；新渠道接入前要确认协议端版本支持哪些段和动作。
- 规范没有已读/编辑；不要在上层暴露。

---

### 2.3 `milky`

> Milky 是 QQ 机器人接口标准，仓库 `SaltifyDev/milky`（MIT），文档站 `milky.ntqqrev.org`，当前稳定版 v1.3。它和 OneBot 11/12 一样用 `{type,data}` 段数组，但字段名、事件名、会话模型都不同。

#### A. 入站

**传输形态**：协议端必须开启一个 HTTP 服务器，提供两个端点（`docs/content/guide/communication.md` L3-L5）：

- `/api`：应用端向协议端发 API 请求，`POST /api/:api`，JSON body（L17-L22）。
- `/event`：协议端向应用端推事件，支持 SSE、WebSocket、WebHook 三种（L106-L112）。
  - SSE：`GET /event`，`Content-Type: text/event-stream`，帧格式 `event: milky_event` + `data: <JSON>` + 空行（L116-L158）。
  - WebSocket：`ws://{IP}:{端口}/event`，每个 JSON 事件一条消息（L160-L201）。
  - WebHook：协议端向配置的多个 URL POST，body 与 WS 相同（L203-L231）。
  - 协议端用 `Upgrade: websocket` 头区分 WS 与 SSE（L110-L112）。

**认证**：配置了 `access_token` 时，`/api` 请求头带 `Authorization: Bearer {access_token}`（L17-L20）；SSE/WS 也支持 `?access_token=`（L116、L168-L176）；WebHook 由应用端校验 `Authorization: Bearer {access_token}`，token 配在协议端（L203-L207）。

**事件信封**（`protocol/src/ir/common.ts` L14-L21）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `event_type` | string | 事件类型，21 种 |
| `time` | int64 | 事件 Unix 时间戳（秒） |
| `self_id` | int64 | 机器人 QQ 号 |
| `data` | object | 事件负载，形状由 `event_type` 决定 |

`message_receive` 的 `data` 是 `IncomingMessage`（`common.ts` L21）。`IncomingMessage` 是按 `message_scene` 区分的 union（L266-L292）：

| `message_scene` | 额外字段 | 说明 |
|---|---|---|
| `friend` | `friend: FriendEntity` | 好友私聊 |
| `group` | `group: GroupEntity`、`group_member: GroupMemberEntity` | 群聊 |
| `temp` | `group?: GroupEntity` | 临时会话，可选来源群 |

三种场景共有字段：

| 字段 | 类型 | 说明 |
|---|---|---|
| `peer_id` | int64 | 好友 QQ 号或群号 |
| `message_seq` | int64 | 消息序列号 |
| `sender_id` | int64 | 发送者 QQ 号 |
| `time` | int64 | 消息 Unix 时间戳（秒） |
| `segments` | IncomingSegment[] | 消息段列表 |

私聊样例（文档示例，`communication.md` L180-L201）：

```json
{
  "time": 1234567890,
  "self_id": 123456789,
  "event_type": "message_receive",
  "data": {
    "message_scene": "friend",
    "peer_id": 123456789,
    "message_seq": 23333,
    "sender_id": 123456789,
    "time": 1234567890,
    "segments": [
      { "type": "text", "data": { "text": "Hello, world!" } }
    ]
  }
}
```

群聊样例（按 `IncomingMessage` 字段构造）：

```json
{
  "time": 1234567891,
  "self_id": 123456789,
  "event_type": "message_receive",
  "data": {
    "message_scene": "group",
    "peer_id": 987654321,
    "message_seq": 23334,
    "sender_id": 123456788,
    "time": 1234567891,
    "segments": [
      { "type": "mention", "data": { "user_id": 123456789, "name": "机器人" } },
      { "type": "text", "data": { "text": " 大家好" } }
    ],
    "group": {
      "group_id": 987654321,
      "group_name": "测试群",
      "member_count": 10,
      "max_member_count": 200
    },
    "group_member": {
      "user_id": 123456788,
      "nickname": "群友A",
      "sex": "unknown",
      "group_id": 987654321,
      "card": "",
      "title": "",
      "level": 1,
      "role": "member",
      "join_time": 1700000000,
      "last_sent_time": 1763000000
    }
  }
}
```

**接收消息段（IncomingSegment，14 种）**（`common.ts` L314-L384）：

| 段类型 | `data` 字段 |
|---|---|
| `text` | `text` |
| `mention` | `user_id`、`name`（v1.2 起） |
| `mention_all` | 无 |
| `face` | `face_id`、`is_large`（v1.1 起） |
| `reply` | `message_seq`、`sender_id`（v1.2）、`sender_name?`（仅合并转发）、`time`（v1.2）、`segments`（v1.2） |
| `image` | `resource_id`、`temp_url`、`width`、`height`、`summary`、`sub_type`（normal/sticker） |
| `record` | `resource_id`、`temp_url`、`duration` |
| `video` | `resource_id`、`temp_url`、`width`、`height`、`duration` |
| `file` | `file_id`、`file_name`、`file_size`、`file_hash?`（仅私聊） |
| `forward` | `forward_id`、`title`（v1.1）、`preview[]`（v1.1）、`summary`（v1.1） |
| `market_face` | `emoji_package_id`、`emoji_id`、`key`、`summary`、`url` |
| `light_app` | `app_name`、`json_payload` |
| `xml` | `service_id`、`xml_payload` |
| `markdown` | `content`（v1.3） |

**发送消息段（OutgoingSegment，10 种）**（`common.ts` L393-L430）：

| 段类型 | `data` 字段 |
|---|---|
| `text` | `text` |
| `mention` | `user_id` |
| `mention_all` | 无 |
| `face` | `face_id`、`is_large`（默认 false） |
| `reply` | `message_seq` |
| `image` | `uri`（`file://` / `http(s)://` / `base64://`）、`sub_type`（normal/sticker）、`summary?` |
| `record` | `uri`（同上三种） |
| `video` | `uri`、`thumb_uri?` |
| `forward` | `messages: OutgoingForwardedMessage[]`、`title?`、`preview?`（1-4 条）、`summary?`、`prompt?` |
| `light_app` | `json_payload`（v1.2） |

**发送段与接收段不对称**：接收段有 `file` / `market_face` / `xml` / `markdown`，发送段没有；发送段的媒体用 `uri`，接收段的媒体给的是 `resource_id` + `temp_url`。适配器转发收到的媒体时，应使用 `temp_url` 或先下载，**不能假定 `resource_id` 可以直接当 `uri`**（规范没有这样写；[未核实] 是否某些协议端支持）。

**会话标识**：`message_scene` + `peer_id`。`peer_id` 在 friend 场景是好友 QQ 号，在 group 场景是群号，在 temp 场景是临时会话对方；因此 `peer_id` 单独不能唯一标识会话，必须带 `message_scene`。群信息在 `group` 实体，成员信息在 `group_member` 实体（`common.ts` L158-L182、L266-L292）。

**消息 ID / 发送者 / 时间**：没有 `message_id`，只有 `message_seq`（int64）。规范没有说 `message_seq` 全局唯一；它和 `message_scene` + `peer_id` 绑定，回复段也用 `message_seq` 引用（L327-L333、L405-L407）。发送者是 `sender_id`；昵称、群名片在 `friend` / `group_member` 实体里。时间 `time` 是秒级 int64（L271）。

**去重 / 重试**：事件没有独立 `id`，去重键应是 `(self_id, message_scene, peer_id, message_seq)`。规范没有定义事件重投语义；重试按 retcode 分类。

**自发消息**：Milky 规范没有定义“机器人自发消息”事件；`message_receive` 没有 `is_self` 字段。协议端是否回推自发消息，**[未核实]**。统一层仍应按 `sender_id == self_id` 做防御性丢弃。

**频控**：文档没有写频控或限流错误码；**[未核实]**。

#### B. 出站

**API 调用形状**：`POST /api/:api`，JSON body；即使无参数也要传 `{}`；认证头 `Authorization: Bearer {access_token}`（`communication.md` L17-L40）。

**发送 API**（`milky.ntqqrev.org/api/message`）：

| 动作 | 参数 | 响应 |
|---|---|---|
| `send_private_message` | `user_id`（int64）、`message`（OutgoingSegment[]） | `{message_seq, time}` |
| `send_group_message` | `group_id`（int64）、`message`（OutgoingSegment[]） | `{message_seq, time}` |

请求示例（`communication.md` L22-L40）：

```http
POST /api/send_private_message
Content-Type: application/json
Authorization: Bearer 123456

{
  "user_id": 123456789,
  "message": [
    { "type": "text", "data": { "text": "Hello, world!" } }
  ]
}
```

成功响应（L62-L70）：

```json
{
  "status": "ok",
  "retcode": 0,
  "data": { "message_seq": 23333, "time": 1234567890 }
}
```

**其它消息 API**（`milky.ntqqrev.org/api/message`）：

- `recall_private_message`：按 `user_id` + `message_seq` 撤回私聊。
- `recall_group_message`：按 `group_id` + `message_seq` 撤回群聊。
- `get_message`：按 scene / peer_id / message_seq 取单条。
- `get_history_messages`：从 `start_message_seq` 往更早取，最多 30 条，默认 20，返回 `next_message_seq`。
- `get_resource_temp_url`：把 `resource_id` 换成短期下载链接。
- `get_forwarded_messages`：按 `forward_id` 取合并转发内容。
- `mark_message_as_read`：把指定消息及之前标记为已读，支持 friend/group/temp。
- **没有编辑消息 API。**

**富媒体发送**：出站 `image` / `record` / `video` 的 `uri` 支持 `file://`、`http(s)://`、`base64://`（`common.ts` L408-L419），不需要像 OneBot 12 那样先 `upload_file`。但接收端的 `resource_id` 不能直接当 `uri` 用（见上）。

**错误语义**（`communication.md` L48-L94）：

- HTTP 401：鉴权凭据未提供或不匹配。
- HTTP 404：API 不存在。
- HTTP 415：Content-Type 不支持。
- 其余一律 HTTP 200，body 为 `{status, retcode, data|message}`。
- 成功：`status=ok`、`retcode=0`。
- 失败：`status=failed`；`retcode=-403` 表示协议端未登录；`-400` 表示参数解析失败；其余错误 retcode 由协议端自行决定（L78-L94）。
- 无输出参数的 API 也必须返回空对象 `data: {}`（L96-L104）。

**文本长度 / 平台限制**：规范没有规定；**[未核实]**。

#### C. 能力矩阵

| 能力 | Milky |
|---|---|
| 私聊 | 支持（`message_scene=friend`，`send_private_message`） |
| 群聊 | 支持（`message_scene=group`，`send_group_message`） |
| 临时会话 | 支持（`message_scene=temp`；发送 API 只分私聊/群聊，temp 如何发送规范未展开，**[未核实]**） |
| 文本 | 支持 |
| 图片 | 支持（出站 uri，入站 resource_id/temp_url） |
| 语音 / 视频 | 支持 |
| 文件 | 入站支持（`file` 段）；出站段没有 `file`，**[未核实]** 是否有其它发送方式 |
| @ | 支持（`mention` / `mention_all`） |
| 回复 | 支持（`reply.message_seq`） |
| 合并转发 | 支持（入站 `forward`，出站 `forward`） |
| 表情 | 支持（`face`；入站另有 `market_face`） |
| XML / Markdown / 小程序 | 入站支持；出站只有 `light_app`，没有 `xml` / `markdown` |
| 撤回 | 支持（`recall_private_message` / `recall_group_message`） |
| 已读 | 支持（`mark_message_as_read`） |
| 编辑 | 不支持 |
| 群管理 | 规范有群 API（管理员、禁言、精华、公告、文件等，见 `/api/group`）；本次未逐一取证 |

#### D. 平台特有字段与坑

- `message_scene` 必须和 `peer_id` 一起作为会话键；只存 `peer_id` 会把好友、群、临时会话混在一起。
- `message_seq` 不是全局消息 ID；回复段用 `message_seq`，不是 `message_id`。
- 事件没有独立 `id`；去重只能用 scene + peer + message_seq。
- 出站段是入站段的子集；不要假设收到什么段就能原样发回去。
- 入站媒体是 `resource_id` + `temp_url`，出站媒体是 `uri`；转发时要换字段，必要时先下载。
- 错误码只有 `-403` / `-400` 是文档化的；其余 retcode 由协议端决定，不能硬编码。
- 没有编辑 API；不要在上层暴露编辑能力。
- `access_token` 可以走 header 或 query；WebHook 的 token 校验方向与 API 相反（应用端校验协议端发来的头），容易配反。
- SSE 与 WS 共用 `/event`，靠 `Upgrade` 头区分；反向代理可能改写该头，部署时要验证。

---

### 2.4 `catbus`（闲鱼 / 淘宝 / 小红书 / 抖音 / 京东）

> catbus 是 cv-cat 的 TypeScript CLI（`catbus-cli`，MIT），本仓只把它当外部可执行文件，通过子进程调用，不引入其依赖。下面先写五个平台共用的 CLI 契约，再逐平台写差异。

#### 2.4.1 catbus 共性

**传输形态**：provider 边界上是 CLI 子进程，不是网络协议。监听用：

```bash
catbus <platform> msg listen -o jsonl -a <account>
```

stdout 每行一个 JSON 对象（`Message`），直到 Ctrl-C 或 `--duration` 到期；断线自动重连；退出码 0（`catbus/AGENTS.md` L447；`docs/guide/output.md` L37-L50）。stderr 只放日志、提示、二维码；`--help` 是唯一把帮助写到 stdout 的例外（`output.md` L3-L5）。

**输出信封**：`-o json` 时 stdout 恰好一个信封（`output.md` L9-L32）：

```json
{
  "ok": true,
  "platform": "xianyu",
  "endpoint": "web",
  "resource": "msg",
  "action": "send",
  "account": "default",
  "data": { "...": "Message" },
  "page": null,
  "error": null
}
```

| 字段 | 说明 |
|---|---|
| `ok` | 是否成功 |
| `platform` / `endpoint` / `resource` / `action` | 执行的命令；平台用规范 id |
| `account` | 使用的账号名 |
| `data` | 结果；失败时为 null |
| `page` | 分页命令为 `{cursor, has_more}`，其它为 null |
| `error` | 失败时为 `{code, message, hint, detail}`，成功时为 null |

`-o jsonl` 时 stdout 每行一个 `data` 条目；列表命令边翻页边输出；长连接命令（`msg listen`）总是 jsonl；结束时在 **stderr** 写一行摘要信封，`data` 为 null，带 `page` 和 `error`（`output.md` L37-L50）。

**发送命令**：`catbus <platform> msg send <text> [--to <user> | --conversation <id> | --item <item>] ... -o json -a <account>`（`AGENTS.md` L332）。`msg send` 的 `data` 是 `Message`（`AGENTS.md` L916）。`--image` / `--video` 可附加；具体支持看平台。

**归一化 Message 类型**（`AGENTS.md` L815、L859；`output.md` L89-L104）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | 消息 ID；字段总是存在，取不到为 null |
| `conversation_id` | string | 会话 ID；平台私有，不透明 |
| `from` | UserRef / null | 发送者；`UserRef` 为 `{id, name, url, avatar}` |
| `type` | string | `text` / `image` / `video` / `card` / `other` |
| `text` | string / null | 可读文本 |
| `media` | Media[] | `{id, type, url, width, height, duration}` |
| `created_at` | string / null | 带时区的 ISO 8601 |

catbus 对 Message 的约定：ID 一律字符串（包括 64 位整数，不丢精度）；时间用带时区的 ISO 8601；字段总是存在，取不到为 null 或 `[]`（`output.md` L109-L112）。因此 `id` 或 `created_at` 可能为 null；统一层不能假设一定有值，`messageId` 为 null 时必须拒收并计数（本仓 `core` 的规则）。

**认证**：catbus 自己管理本地登录态。默数据目录 `~/.catbus/`，可用 `CATBUS_HOME` 覆盖；凭证在 `auth/<platform>/<endpoint>/<account>.json`，权限 0700/0600；命令用 `-a <account>` 选账号，不带时用当前账号（`docs/guide/configuration.md` L9-L35；`docs/guide/login.md` L202-L217、L252-L260）。provider 每次 spawn 时把 `-a` 传进去；没有 per-call token。

**会话标识**：`conversation_id` 是平台私有字符串，不能解析成用户 id / 群 id。各平台格式见下。唯一有群前缀约定的是 xhs：`group:<群 id>`（`docs/platforms/xhs.md` L111-L112、L169；`src/platforms/xhs/web/commands.ts` L969-L977）。

**消息 ID / 发送者 / 时间**：

| 平台 | 消息 ID 来源 | 发送者 | 时间 |
|---|---|---|---|
| xianyu | `m.messageId` / `m.uuid`（`xianyu/web/normalize.ts` L104） | `extension.senderUserId` + `reminderTitle`（L106） | `m.createAt`（L108） |
| taobao | `m.messageId` / `m.uuid`（`taobao/web/normalize.ts` L60） | `m.sender.uid` + `extension.sender_nick`（L61） | `m.createAt`（L64） |
| xhs | `message_id` / `id` / `mid`（`xhs/web/commands.ts` L1073） | `sender_id` / `sender` / `is_self` + `sender_info.nickname`（L1069-L1075） | `created_at` / `create_time` / `ts`（L1078） |
| douyin | `server_message_id`（`douyin/web/live.ts` L202） | `m.sender`（L204，`n.userRef({id})`，昵称可能没有） | `imFrame` 没有设置 `created_at`（L200-L208），字段可能为 null |
| jd | `p.id` / `p.mid` / `p.msgId`（`jd/web/normalize.ts` L349） | `from.pin` + `from.nickname`（L350） | `timestamp` / `datetime` / `time`（L354） |

**消息类型映射**：

| 平台 | 映射 |
|---|---|
| xianyu | contentType 1 -> text，2 -> image，其余 -> card/other（`xianyu/web/normalize.ts` L81-L95） |
| taobao | contentType 文本 -> text，图片 -> image，其余 -> card/other（`taobao/web/normalize.ts` L45-L55） |
| xhs | content_type 1 -> text，2 -> image，3 -> card，4 -> video，其余 -> other（`xhs/web/commands.ts` L1058-L1062） |
| douyin | 7 -> text，27 -> image，30 -> video，8/77/25/26 -> card，其余 -> other（`douyin/web/live.ts` L180） |
| jd | text -> text，image/img -> image，video -> video，template2/card -> card，其余 -> other；系统消息/撤回/会话开关也输出 `type=other`（`jd/web/normalize.ts` L301、L312-L358） |

**富媒体**：catbus 在 `msg send` 时用 `--image` / `--video` / `--file` 参数，由 CLI 负责上传；`Message.media[]` 输出的是 URL/尺寸/时长。各平台支持不同（见下）。抖音 `--file` 明确接受“路径或 URL”（`docs/platforms/douyin.md` L157）；其它平台是否接受远程 URL，文档没有逐一说明，**[未核实]**。

**文本长度**：catbus 文档没有给出各平台文本长度上限，**[未核实]**。抖音文件上限 10MB 是文档化的（`docs/platforms/douyin.md` L157）。

**错误语义**（`output.md` L162-L176；`AGENTS.md` L934-L945）：

| 退出码 | code | 含义 | 建议 |
|---|---|---|---|
| 0 | — | 成功 | — |
| 1 | `ERROR` | 未分类错误 | 看 message；可 `-v` 重跑 |
| 2 | `USAGE` / `UNSUPPORTED` / `CONFIRM_REQUIRED` | 参数错误 / 平台或端不支持 / 危险操作未确认 | 修参数或加 `-y`；不支持的不重试 |
| 3 | `AUTH_REQUIRED` / `AUTH_EXPIRED` | 未登录 / 登录态失效 | 重新登录 |
| 4 | `NOT_IMPLEMENTED` | planned 的端或能力 | 不重试 |
| 5 | `RISK_CONTROL` | 验证码、限流或封禁；`detail.kind` 为 `captcha` / `rate_limit` / `blocked` | **停一停，不要连续重试** |
| 6 | `NETWORK` | 网络 / 代理错误 | 检查网络后重试 |
| 7 | `UPSTREAM` | 平台返回业务错误；原始错误码在 `detail` | 看 detail，不盲目重试 |

失败信封里的 `error.code` 不一定和退出码一一对应；解析时优先用 `error.code`，没有再看退出码。本仓 `packages/provider-catbus/src/client.js` L118-L144 目前：

- 只把退出码 5 映射为 `RISK_CONTROL`；退出码 6 如果 stdout 没有 JSON 信封，会落到 `CATBUS_ERROR`，不会被识别为 `NETWORK`。
- 把 `RISK_CONTROL` 标成 `retryable: true`（L136-L137），与上游 FAQ 的“不要连续重试”冲突。
- 把 `NETWORK` 标成可重试（L137），这个方向正确，但需要能识别退出码 6。

**去重 / 重试**：

- catbus 不承诺 `msg listen` 的事件只投递一次；长连接断线自动重连（`AGENTS.md` L447），重连后可能重复。
- xhs 的 `msgListen` 在单次进程内用 `seen` 集合按 `messageId`/`mid` 去重；`seen` 在 `reconnecting` 外创建（`xhs/web/commands.ts` L1171-L1180），跨重连保留，但进程重启后丢失，且集合没有上限。因此它只能算进程内尽力去重，不能作为持久去重。
- 统一层必须用 `(platform, account, conversation_id, Message.id)` 做持久去重；`Message.id` 为 null 时拒收并计数。
- 重试策略：`NETWORK` 退避重试；`RISK_CONTROL` 不连续重试；`AUTH_*` 重新登录；`NOT_IMPLEMENTED` / `UNSUPPORTED` 不重试；`UPSTREAM` 看 `detail`；`ERROR` 看 message。

**自发消息 / 自环**：

- catbus 的 `Message` 没有方向字段；`from` 是发送者。xhs 的历史消息归一化会用 `is_self` 判断（`xhs/web/commands.ts` L1069），但 `msgListen` 没有按 `from == self` 过滤（L1149-L1193）。如果平台把自发消息也推下来，会作为普通 Message 输出。
- 统一层必须把 `from.id == 账号自身 id` 的消息标记为 `self` 或直接丢弃；不能依赖 catbus 过滤。
- jd 的 `msg listen` 还会把系统消息、撤回、会话建立/结束输出成 `type=other` 的 Message（`jd/web/normalize.ts` L312-L358）；这些不是用户消息，统一层要按 `type` 和文本过滤，或单独做事件类型。

**频控**：catbus 自己会在批量测试时给命令之间加间隔（默认 1.5 秒，xhs 4 秒），但这是测试脚本的节奏，不是 API 合同（`AGENTS.md` L1048）。运行时遇到 `RISK_CONTROL` 按 FAQ 停止重试（`docs/guide/faq.md` L107-L117）。

#### 2.4.2 `xianyu`（闲鱼）

**入站**：`catbus xianyu msg listen -o jsonl`，stdout 每行一个 Message。底层是钉钉 IMPaaS 的 WSS 长连（`src/platforms/xianyu/web/im.ts` L1-L10），但 provider 只看到 CLI 的 JSONL 契约。

样例（按归一化字段构造）：

```json
{
  "id": "x1",
  "conversation_id": "user-1",
  "from": { "id": "user-1", "name": "买家", "url": null, "avatar": null },
  "type": "text",
  "text": "你好",
  "media": [],
  "created_at": "2026-11-12T00:00:00+08:00"
}
```

**发送**（`docs/platforms/xianyu.md` L101-L110）：

| 写法 | 效果 |
|---|---|
| `catbus xianyu msg send <text> --item <商品>` | 买家联系卖家：取商品详情里的卖家，就这件商品建会话再发 |
| `catbus xianyu msg send <text> --to <用户> --item <商品>` | 就这件商品联系指定用户；卖家可以借此主动联系买家 |
| `catbus xianyu msg send <text> --to <用户>` | 按上游写死的默认商品建会话再发（`DEFAULT_ITEM_ID`，`im.ts` L39） |
| `catbus xianyu msg send <text> --conversation <会话 ID>` | 发到已有会话 |

文字和 `--image` 可以一起给，依次发送，返回最后一条；不支持视频（`docs/platforms/xianyu.md` L110）。

**能力**：私聊；文本、图片；`msg history`、`msg send`、`msg listen`、`msg list`（planned）、`msg read`（planned）、`msg revoke`（planned）、`msg delete`（planned）；无群聊；无编辑（`docs/platforms/xianyu.md` L55-L63）。

**坑**：

- 会话 id 是 `plainId(cid)`，会去掉 `@goofish` 后缀；`conversation_id` 不是用户 id（`xianyu/web/normalize.ts` L105）。
- `--to` 不带 `--item` 时用的是上游写死的默认商品 `891198795482`，不是“任意用户私聊”（`im.ts` L39）。
- `msg send` 没有真机验证；`msg history` 的游标格式是推断的（`docs/platforms/xianyu.md` L138-L144）。
- 只支持文字和图片；视频不支持。

#### 2.4.3 `taobao`（淘宝千牛）

**入站**：`catbus taobao msg listen -o jsonl`；底层与闲鱼共用 IMPaaS，参数不同（`src/platforms/_shared/impaas.ts`）。

样例：

```json
{
  "id": "t1",
  "conversation_id": "123456.1-789012.1#11001",
  "from": { "id": "789012", "name": "卖家", "url": null, "avatar": null },
  "type": "text",
  "text": "在的",
  "media": [],
  "created_at": "2026-11-12T00:00:00+08:00"
}
```

**发送**（`docs/platforms/taobao.md` L88-L96）：

| 写法 | 效果 |
|---|---|
| `catbus taobao msg send <text> --item <商品>` | 打开商品页取卖家，建会话再发 |
| `catbus taobao msg send <text> --conversation <会话 ID>` | 回复已有会话 |
| `catbus taobao msg send <text> --to <用户>` | **不支持**：淘宝没有按用户发起会话的接口，报 `UNSUPPORTED` |

文字和 `--image` 可以一起给，依次发送，返回最后一条；不支持视频（L96）。

**能力**：私聊；文本、图片；`msg history`、`msg send`、`msg listen`；`msg list` / `msg read` / `msg revoke` / `msg delete` planned；无群聊；无编辑（`docs/platforms/taobao.md` L48-L55）。

**坑**：

- 会话 id 形如 `<我的用户 id>.1-<对方用户 id>.1#11001`，可带 `@cntaobao` 后缀；`plainId` 会去掉后缀（`docs/platforms/taobao.md` L86；`taobao/web/normalize.ts` L61）。
- 不支持 `--to`；只能通过商品或已有会话发起（L94）。
- 没有商品详情/搜索/评价接口；`item get` 等是 planned（L121-L126）。
- `msg send` 没有真机验证；中文昵称 `sender_nick` 不解码的情况未验证（L121-L126）。

#### 2.4.4 `xhs`（小红书）

**入站**：`catbus xhs msg listen -o jsonl`。`msg list` 会包含群聊，群聊会话 id 为 `group:<群 id>`；`msg history` 支持传 `group:<群 id>`。`msg listen` 的文档没有单独说明群聊推送是否覆盖（[未核实]），适配器不要把“有群会话”误当成“监听流一定有群消息”（`docs/platforms/xhs.md` L111-L112）。

单聊样例：

```json
{
  "id": "xhs-1",
  "conversation_id": "5f3a...24位用户id",
  "from": { "id": "5f3a...", "name": "用户A", "url": null, "avatar": null },
  "type": "text",
  "text": "你好",
  "media": [],
  "created_at": "2026-11-12T00:00:00+08:00"
}
```

群聊样例：

```json
{
  "id": "xhs-2",
  "conversation_id": "group:g1",
  "from": { "id": "u3", "name": "群友" },
  "type": "text",
  "text": "群消息",
  "media": [],
  "created_at": "2026-11-12T00:00:02+08:00"
}
```

**发送**（`docs/platforms/xhs.md` L107-L117）：

- `msg send` 只支持文本；`--to <用户>` 或 `--conversation <对方 id>`，**只能单聊**。
- 群聊会话只支持 `msg list`、`msg history`；`msg send` / `msg read` / `msg revoke` 对群聊会报 `UNSUPPORTED`（`xhs/web/commands.ts` L969-L977、L1103-L1114）。
- `msg read` 标记已读；`msg revoke` 撤回（危险操作，需要确认）；`msg delete` 删除会话（危险操作，需要确认）（`docs/platforms/xhs.md` L115-L117）。

**能力**：私聊 + 群聊（群聊只读）；文本、图片、视频、卡片（入站 type 映射，`xhs/web/commands.ts` L1058-L1062）；`msg send` 只文本；`msg listen`、`msg history`、`msg list`、`msg read`、`msg revoke`、`msg delete` 已实现；无编辑。

**坑**：

- 群聊 id 是 `group:<群 id>`，不是裸群 id；单聊 id 是对方用户 id（24 位十六进制），也不是会话 id（`docs/platforms/xhs.md` L169）。
- `msg send` 只支持单聊文本；不要看到 `group:` 就以为能发群消息（L113；`commands.ts` L976-L977）。
- 登录/评论容易触发人机验证（HTTP 461/471）；`msg send` / `msg listen` 等还没有真机验证（`docs/platforms/xhs.md` L203-L214）。
- 群聊字段名参考了第三方代码，上游没有样本（L211）。

#### 2.4.5 `douyin`（抖音）

**入站**：`catbus douyin msg listen -o jsonl`；底层是抖音 IM 推送（`douyin/web/live.ts` L213 起）。

样例（`imFrame` 字段，`created_at` 可能为 null）：

```json
{
  "id": "dy-1",
  "conversation_id": "0:1:123456:789012",
  "from": { "id": "123456", "name": null, "url": null, "avatar": null },
  "type": "text",
  "text": "你好",
  "media": [],
  "created_at": null
}
```

**发送**（`docs/platforms/douyin.md` L113-L119、L157）：

- `msg send <text> --to <用户>` 或 `--conversation <会话 ID>`；会话 ID 形如 `0:1:<uid>:<uid>`（L175）。
- 可加 `--image`、`--video`（视频必须用 `--image` 给封面）、`--file`（≤10MB）、`--share`（作品/用户/网页卡片）。
- 私信需要 bd-ticket-guard 私钥；扫码登录时自动生成，cookie 导入时要在 JSON 里一并给出（L117、L25）。

**能力**：仅私聊；文本、图片、视频、文件、分享卡片；`msg send`、`msg listen` 已实现；`msg list` / `msg history` / `msg read` / `msg revoke` / `msg delete` planned；无群聊；无编辑（`docs/platforms/douyin.md` L113-L119）。

**坑**：

- 写操作受设备风控（dtrait）限制；缺少设备素材时点赞可能导致登录态被踢；发布仍失败（L208-L214）。
- `msg send` / `msg listen` 还没有真机验证（L214）。
- `imFrame` 没有设置 `created_at`；统一层要允许时间为空（`douyin/web/live.ts` L200-L208）。
- 会话 id 是 `0:1:<uid>:<uid>` 复合串，不是用户 id（`docs/platforms/douyin.md` L175）。
- 文件上限 10MB（L157）。

#### 2.4.6 `jd`（京东咚咚）

**入站**：`catbus jd msg listen -o jsonl`；底层是咚咚 WS，`ChatClient` 连上后只发心跳，不自动向京东自营发起咨询（`jd/web/commands.ts` L559-L575）。

样例（普通聊天）：

```json
{
  "id": "jd-1",
  "conversation_id": "10086",
  "from": { "id": "customer-pin", "name": "customer-pin", "url": null, "avatar": null },
  "type": "text",
  "text": "请问什么时候发货？",
  "media": [],
  "created_at": "2026-11-12T00:00:00+08:00"
}
```

系统/撤回/会话事件也会输出成 `type=other` 的 Message（`jd/web/normalize.ts` L312-L358），例如：

```json
{
  "id": "jd-sys-1",
  "conversation_id": "10086",
  "from": null,
  "type": "other",
  "text": "会话建立：商家 10086，客服 -",
  "media": [],
  "created_at": "2026-11-12T00:00:00+08:00"
}
```

**发送**（`docs/platforms/jd.md` L71-L79、L119、L129-L136）：

- `msg send <text> --item <商品>`：按商品联系卖家/客服。
- `msg send <text> --conversation <商家 venderId>`：直接给商家客服发；京东自营客服是 `1`。
- `msg send <text> --order <订单>`：按订单咨询客服，可和 `--item` / `--conversation` 之一一起用；单独用时联系京东自营客服。
- **不支持 `--to`**；只支持文本；不支持图片/视频（L77、L171）。

**能力**：仅商家客服私聊；文本；`msg list`、`msg history`、`msg send`、`msg listen` 已实现；`msg read` / `msg revoke` / `msg delete` planned；无群聊；无编辑（`docs/platforms/jd.md` L71-L79）。

**坑**：

- 会话 id 是商家 `venderId`，不是用户 id；京东自营是 `1`（L135）。
- 只支持文本；不支持 `--to`（L171）。
- `msg listen` 会把系统消息、撤回、会话建立/结束输出成 `type=other`，不是用户消息；统一层要过滤（`jd/web/normalize.ts` L312-L358）。
- 风控较严，测试账号被封过；`item get`/评价曾被 605/403 拦住（`docs/platforms/jd.md` L165-L171）。
- `msg send` 会等回执 5 秒；超时只在 stderr 警告“消息可能没有送达”，不抛错（`jd/web/commands.ts` L517-L557）。统一层不能把“命令成功”等同于“对方收到”。

---

## 3. 四方对照与统一协议约束

### 3.1 段模型

| 维度 | OneBot 11 | OneBot 12 | Milky | catbus |
|---|---|---|---|---|
| 基本结构 | `{type,data}` 数组；也支持 CQ 码字符串 | `{type,data}` 数组；动作请求可字符串/单段/数组 | `{type,data}` 数组；入站/出站两个 union | 扁平 `Message {type,text,media[]}`，无段 |
| 文本 | `text.text` | `text.text` | `text.text` | `Message.text` |
| @ | `at.qq`（QQ 号或 `all`） | `mention.user_id` / `mention_all` | `mention.user_id` / `mention_all` | 无；只能在 `text` 里出现 |
| 回复 | `reply.id`（消息 ID） | `reply.message_id` | `reply.message_seq` | 无 |
| 图片 | `image.file`，支持文件名/`file://`/http/base64 | `image.file_id`，先 `upload_file` | `image.uri`，支持 file/http/base64 | `media[]` URL；发送用 `--image` |
| 语音 | `record` | `voice` / `audio` | `record` | 无专用类型；多数平台不支持 |
| 视频 | `video` | `video` | `video` | `Message.type=video`；发送看平台 |
| 文件 | 标准段无 `file`；群文件是 notice | `file` | 入站 `file`；出站无 | 抖音 `--file`；其它多不支持 |
| 表情 | `face` | 标准段无，需扩展 | `face`；入站 `market_face` | 无 |
| 合并转发 | `forward` / `node` | 标准段无，需扩展 | `forward` | 无 |
| XML/JSON/卡片 | `xml` / `json` | 标准段无，需扩展 | 入站 `xml` / `light_app`；出站 `light_app` | `Message.type=card`，text 里放摘要 |
| 未知段 | 保留 `type/data` | 保留 `type/data` | 保留 `type/data` | 无法表达，只能 `type=other` + text |

**结论**：统一协议不能以 catbus 为模型；必须以 OneBot/Milky 的段数组为规范模型，catbus 适配器做有损降级（text + media + card/other）。反过来，如果统一协议只做扁平 Message，会永久丢失 @、回复、表情、合并转发等结构，后续无法升级。

### 3.2 会话标识

| 维度 | OneBot 11 | OneBot 12 | Milky | catbus |
|---|---|---|---|---|
| 判别字段 | `message_type` | `detail_type` | `message_scene` | 无；只有 `conversation_id` |
| 私聊 id | `user_id` | `user_id` | `peer_id`（scene=friend） | `conversation_id`（平台私有） |
| 群聊 id | `group_id` | `group_id` | `peer_id`（scene=group） | `conversation_id`，xhs 为 `group:<id>` |
| 临时会话 | `message_type=private` + `sub_type=group` | 标准未定义，需扩展 | `message_scene=temp` + `peer_id` | 平台私有 |
| 频道 | 标准未定义 | `guild_id` + `channel_id` | 无 | 无 |
| 多账号 | `self_id` | `self` 对象 | `self_id` | `-a <account>` + `Message` 里没有 self |

**结论**：统一会话键建议：

```text
(channel, accountId, scene, conversationId)
```

其中 `scene` ∈ `dm | group | temp | channel`；`conversationId` 是适配器给的不透明字符串；`peerId` / `groupId` 只作为可选展示字段，不参与键。这样：

- OneBot 11：`scene` 由 `message_type` + `sub_type` 得出，`conversationId` 用 `user_id` 或 `group_id`。
- OneBot 12：`scene` 由 `detail_type` 得出，`conversationId` 用 `user_id` / `group_id` / `guild_id+channel_id`。
- Milky：`scene` 由 `message_scene` 得出，`conversationId` 用 `peer_id`；`scene` 必须参与键。
- catbus：`scene` 由平台适配器判断（xhs `group:` -> group，JD 客服 -> dm，其它 -> dm），`conversationId` 原样保留，不解析。

### 3.3 发送语义

| 维度 | OneBot 11 | OneBot 12 | Milky | catbus |
|---|---|---|---|---|
| 调用形态 | HTTP `POST /<action>` 或 WS `{action,params,echo}` | HTTP/WS `{action:"send_message",params}` | `POST /api/<action>` | CLI 子命令 |
| 私聊动作 | `send_private_msg` | `send_message` + `detail_type=private` | `send_private_message` | `msg send --to/--conversation/--item` |
| 群聊动作 | `send_group_msg` | `send_message` + `detail_type=group` | `send_group_message` | 仅 xhs 有群会话，但只能读不能发；其它无群 |
| 目标参数 | `user_id` / `group_id` | `user_id` / `group_id` / `guild_id`+`channel_id` | `user_id` / `group_id` | `--to` / `--conversation` / `--item` / `--order`，各平台不同 |
| 内容参数 | `message`（字符串/数组/单段） | `message`（字符串/单段/数组） | `message`（OutgoingSegment[]） | 位置参数 `<text>` + `--image`/`--video`/`--file`/`--share` |
| 返回 | `data.message_id` | `data.message_id` + `data.time` | `data.message_seq` + `data.time` | `data` = 完整 Message；`msg send` 返回 Message |
| 富媒体 | 段里直接给 file URI | 先 `upload_file` 换 `file_id` | 段里直接给 `uri` | CLI 负责上传 |
| 文本转义 | `auto_escape` 控制是否解析 CQ 码 | 无 CQ 码；字符串按纯文本段 | 无 CQ 码 | 无；CLI 参数 |
| 频控 | `_rate_limited` 后缀排队，默认 500ms | 无标准 | 无文档 | 平台风控，退出码 5 |

**结论**：统一出站 API 只暴露：

```text
send({ channel, accountId, conversation: {scene, conversationId, peerId?}, segments, replyTo? })
→ { platformMessageId, time, raw }
```

平台 action 名、`detail_type`、`--to/--conversation/--item` 全部在 provider 内映射。适配器必须先做能力检查：不支持的段降级为 text，仍不支持则返回 `UNSUPPORTED`，不能静默丢内容。

### 3.4 错误语义

| 维度 | OneBot 11 | OneBot 12 | Milky | catbus |
|---|---|---|---|---|
| 传输错误 | HTTP 401/403/406/400/404 有特殊状态码；其余 200 | HTTP/WS 自己的错误；retcode 区分 | HTTP 401/404/415；其余 200 | 进程退出码 + 信封 |
| 业务成功 | `status=ok` + `retcode=0` | `status=ok` + `retcode=0` | `status=ok` + `retcode=0` | `ok=true` + `error=null` |
| 业务失败 | `status=failed` + `retcode`；具体看协议端 | `status=failed` + `retcode` 分段 | `status=failed` + `retcode`；`-403` 未登录、`-400` 参数 | `ok=false` + `error{code,message,hint,detail}` + 退出码 |
| 不可重试 | 参数/动作不存在等 | `1xxxx` 请求错误；`35xxx` 逻辑错误 | `-400` 参数错误；`-403` 未登录（需重登） | `USAGE` / `UNSUPPORTED` / `NOT_IMPLEMENTED` |
| 可重试 | 传输 429/5xx；连接断开 | `33xxx` 网络；部分 `2xxxx` | 网络错误；协议端自定义瞬时错误 | `NETWORK`（退出码 6） |
| 风控 | 无标准；看协议端 retcode | `34xxx` 平台错误 | 协议端自定义 | `RISK_CONTROL`（退出码 5），**不要连续重试** |

**结论**：统一错误对象建议：

```text
{ class: auth | risk_control | rate_limit | unsupported | invalid | network | platform | unknown,
  retryable: boolean, code: string, message: string, detail: any }
```

映射规则：

- OneBot 11：HTTP 401/403 -> `auth`；HTTP 429 -> `rate_limit`；HTTP 5xx / 连接错误 -> `network`；`status=failed` -> `platform`（默认不重试）。
- OneBot 12：`1xxxx` -> `invalid`（不重试）；`2xxxx` -> `platform`（看情况）；`33xxx` -> `network`（重试）；`34xxx` -> `platform`（看情况）；`35xxx` -> `invalid`（不重试）。
- Milky：`-403` -> `auth`；`-400` -> `invalid`；HTTP 401 -> `auth`；网络错误 -> `network`；其它 -> `platform`。
- catbus：`AUTH_*` -> `auth`；`RISK_CONTROL` -> `risk_control`（不重试）；`NETWORK` -> `network`（重试）；`USAGE`/`UNSUPPORTED`/`NOT_IMPLEMENTED` -> `invalid`/`unsupported`（不重试）；`UPSTREAM` -> `platform`；`ERROR` -> `unknown`。

### 3.5 统一协议应吸收什么

1. **OneBot 12 的事件信封**：`id` + `time` + `type` + `detail_type` + `sub_type` + `self`。这套字段比 OneBot 11 的 `post_type` / `message_type` / `sub_type` 更清晰，也比 Milky 的 `event_type` + `data` 更容易做事件级去重。
2. **Milky 的显式场景判别**：`message_scene` + `peer_id` 把“场景”和“对象 id”分开，避免 OneBot 11 用 `message_type` 隐式判别、catbus 用 `conversation_id` 隐式编码群聊的问题。
3. **消息段数组 + 纯文本兜底**：保留 `{type,data}` 结构，所有渠道都能降级到 `text`；`alt_message` 这类纯文本替代表示要保留。
4. **不透明 ID**：`messageId` / `conversationId` 一律当字符串、不解析、不假设数字或全局唯一；`messageId` 必填，事件 `eventId` 可选。
5. **能力矩阵**：每个渠道声明 `chatTypes`、`segments`（in/out）、`media`、`read` / `recall` / `edit`、`group` 等；发送前按矩阵降级或拒绝。
6. **错误分类**：`auth` / `risk_control` / `rate_limit` / `unsupported` / `invalid` / `network` / `platform` / `unknown` + `retryable`；风控单独一类，不能和网络错误共用退避。
7. **自发消息标记**：`self` 布尔字段；适配器负责识别，统一层负责丢弃/审计。
8. **媒体抽象**：`MediaRef { kind, uri?, fileId?, mime?, width?, height?, duration?, name?, size? }`；由适配器决定直接 URI 还是先上传；不要把 OneBot 11 的 `file://` 直接塞给 OneBot 12。
9. **时间统一**：内部统一 ISO 8601 UTC；适配器把秒级 int、float 秒、带时区 ISO 都转过来；允许缺失。
10. **账号维度**：`accountId` 必须进会话键和消息键；OneBot 的 `self_id`、Milky 的 `self_id`、catbus 的 `-a` 都要映射到同一个账号概念。

### 3.6 统一协议应避开什么

1. **不要用单一 `peer_id` 当会话键**：Milky 的 `peer_id` 在 friend/group/temp 下含义不同；catbus 的 `conversation_id` 可能是用户 id、群 id、商家 id、复合串。
2. **不要把 `conversation_id` 解析成用户/群 id**：catbus 的 taobao `<my>.1-<peer>.1#11001`、douyin `0:1:<uid>:<uid>`、jd `venderId` 都不是“对方用户 id”；解析会把平台差异泄漏到 core。
3. **不要把 `message_id` 当全局唯一**：OneBot 11 是 int32；Milky 是 `message_seq`；catbus 可能为 null；必须和渠道/账号/会话组合。
4. **不要假设所有渠道都有消息段**：catbus 只有扁平 Message；统一层要允许 `segments=[]` + `text` + `media[]`。
5. **不要假设所有渠道都有昵称/群名片**：OneBot 12 没有 `sender` 对象；OneBot 11 的 `sender` 是 best-effort；catbus 的 `from.name` 可能为 null。
6. **不要假设时间一定存在或一定是秒**：catbus 的 `created_at` 可能是 null；douyin `imFrame` 没有设置 `created_at`；OneBot 12 是 float 秒；catbus 是 ISO 8601。
7. **不要把 `RISK_CONTROL` 当普通可重试错误**：catbus FAQ 明确要求停止连续重试；本仓当前 `provider-catbus/src/client.js` 的 `retryable: true` 需要修正。
8. **不要暴露平台 action 名 / CLI 参数**：`send_private_msg`、`send_group_message`、`--to`、`--conversation`、`--item`、`--order` 都应在 provider 内消化。
9. **不要假设已读/撤回/编辑可用**：OneBot 11/12 没有已读/编辑；Milky 有已读没有编辑；catbus 只有 xhs 的已读/撤回/删除已实现；所有渠道都没有编辑。
10. **不要假设群聊可发**：catbus 只有 xhs 有群会话，而且只能 `msg list` / `msg history`，`msg send` 对群聊报 `UNSUPPORTED`；其它 catbus 平台没有群聊。

### 3.7 建议的最小统一模型（字段级）

```text
Message {
  channel: string                 // onebot / milky / xianyu / taobao / xhs / douyin / jd
  accountId: string
  eventId?: string                // OneBot 12 event.id；其它渠道可缺
  messageId: string               // 必填；平台消息 id，不透明
  scene: "dm" | "group" | "temp" | "channel"
  conversationId: string          // 适配器给的会话键；原样保留
  peerId?: string                 // 展示用，不参与键
  groupId?: string                // 展示用
  sender: { id: string, name?: string, avatar?: string, role?: string }
  time: string | null             // ISO 8601 UTC
  segments: Array<{ type: string, data: Record<string, unknown> }>
  text: string                    // 必填，segments 的纯文本兜底
  media: Array<MediaRef>
  self: boolean                   // 自发消息标记
  raw: unknown                    // 仅审计
}

MediaRef {
  kind: "image" | "audio" | "video" | "file" | "other"
  uri?: string                    // http(s) / file / base64
  fileId?: string                 // OneBot 12 等需要先上传的渠道
  mime?: string
  name?: string
  size?: number
  width?: number
  height?: number
  duration?: number
}
```

约束：

- `messageId` 缺失时拒收并计数，不编造（本仓规则）。
- `segments` 为空时允许，但 `text` 或 `media` 至少有一个；否则视为空消息。
- 未知段保留 `type=data`，不要丢弃；`text` 兜底里用可读占位。
- `self=true` 的消息只进审计/出站回执，不进自动回复。
- `raw` 不参与业务逻辑，只用于审计和排障。

### 3.8 已知未核实项

- OneBot 11 / OneBot 12 / Milky / catbus 各平台的**文本长度上限**：规范/文档没有统一写，未逐一实测。
- OneBot 12 的实际协议端覆盖度（哪些实现支持哪些段/动作）：规范是候选，未逐实现核对。
- Milky 的**自发消息回显**行为：规范没有定义，未实测。
- Milky `resource_id` 是否可被某些协议端直接当 `uri` 使用：规范没有写，未核实。
- catbus `msg send` 的真机验证状态：xianyu / taobao / xhs / douyin 的 `msg send` 文档均写“尚未真机验证”或未通过；jd 有回执但风控严。本报告只按文档与源码取证，不冒充真机结果。
- catbus 各平台是否接受远程 URL 作为 `--image` / `--video` 参数：抖音 `--file` 明确接受路径或 URL；其它平台未逐一核实。
- catbus `msg listen` 是否在所有平台都会回推自发消息：xhs 代码没有过滤，但平台是否推送未实测；统一层按 `from == self` 防御即可。
- OneBot 11 `message_sent` 在不同协议端的字段差异（尤其私聊接收方用 `target_id` 还是 `user_id`）：go-cqhttp 文档把 `target_id`/`temp_source` 列为私聊上报字段，NapCat 文档没有展开；未逐实现核对。
- OneBot 12 群消息事件的完整字段以 `12.onebot.dev/interface/group/message-events/` 为准；本次抓取的是页面摘要，未拿到原始 markdown 行号。

---

## 4. 参考来源

> 说明：GitHub 链接使用 `blob/<branch>/<path>#Lx-Ly`，行号对应取证时文件内容；文档站链接没有行号。

### 4.1 OneBot 11

| 编号 | 来源 | 用途 |
|---|---|---|
| OB11-API | https://github.com/botuniverse/onebot-11/blob/master/api/public.md | `send_private_msg` L42-L56；`send_group_msg` L58-L72；`send_msg` L74-L90；`delete_msg` L92-L102；群管理 L150-L285 |
| OB11-SEG | https://github.com/botuniverse/onebot-11/blob/master/message/segment.md | 段类型总目录 L1-L26；text L31-L48；face L50-L67；image L69-L97；record L99-L123；video L125-L148；at L150-L167；reply L391-L408；forward/node L410-L491；xml/json L493-L529 |
| OB11-ARR | https://github.com/botuniverse/onebot-11/blob/master/message/array.md | 数组格式与 CQ 码等价 L6-L23；段结构 L12-L23；数组示例 L42-L81 |
| OB11-EVT | https://github.com/botuniverse/onebot-11/blob/master/event/message.md | 私聊字段 L6-L33；群聊字段 L42-L84 |
| OB11-EVT-README | https://github.com/botuniverse/onebot-11/blob/master/event/README.md | `time`/`self_id`/`post_type` L19-L32；`message` 类型 L48 |
| OB11-NOTICE | https://github.com/botuniverse/onebot-11/blob/master/event/notice.md | 通知事件类型（群文件、管理员、成员增减、禁言、好友、撤回、戳一戳等）L1-L170 |
| OB11-REQ | https://github.com/botuniverse/onebot-11/blob/master/event/request.md | 加好友/加群请求 L1-L43 |
| OB11-META | https://github.com/botuniverse/onebot-11/blob/master/event/meta.md | 生命周期/心跳 L1-L30 |
| OB11-HTTP | https://github.com/botuniverse/onebot-11/blob/master/communication/http.md | 请求 L7-L33；响应状态码与 body L37-L65 |
| OB11-HTTP-POST | https://github.com/botuniverse/onebot-11/blob/master/communication/http-post.md | HTTP POST 事件推送与 `X-Signature` 签名 |
| OB11-WS | https://github.com/botuniverse/onebot-11/blob/master/communication/ws.md | 正向 WS 路径 L8；`/api` 请求 L12-L25；响应/retcode L27-L47；`/event` L49-L55 |
| OB11-WSR | https://github.com/botuniverse/onebot-11/blob/master/communication/ws-reverse.md | 反向 WS 客户端类型 L11-L15；握手头 L17-L31；重连 L33-L46 |
| OB11-AUTH | https://github.com/botuniverse/onebot-11/blob/master/communication/authorization.md | HTTP/正向 WS 鉴权 L9-L25；反向 WS 鉴权 L27-L35 |
| OB11-API-README | https://github.com/botuniverse/onebot-11/blob/master/api/README.md | `message` 参数类型 L17；异步/限速 L23-L41 |
| GOCQ-EVENT | https://docs.go-cqhttp.org/event/ | `message_sent` 是 `post_type` 取值；默认不上报，需 `report-self-message`；字段与 `message` 一致 |
| NAPCAT-EVENT | https://napneko.pages.dev/onebot/basic_event | NapCat 的 `post_type` 含 `message_sent`；私聊/群聊字段表 |
| NAPCAT-ISSUE-2106 | https://github.com/NapNeko/NapCatQQ/issues/2106 | QQ 内核 3.2.34+ 自发消息可能因 `NOSEQ` 被跳过 |

### 4.2 OneBot 12

| 编号 | 来源 | 用途 |
|---|---|---|
| OB12-SEND | https://github.com/botuniverse/onebot/blob/master/specs/interface/message/actions.md | `send_message` L1-L61；`delete_message` L63-L96 |
| OB12-SEG | https://github.com/botuniverse/onebot/blob/master/specs/interface/message/segments.md | 标准段 text/mention/mention_all/image/voice/audio/video/file/location/reply L1-L202 |
| OB12-TYPE | https://github.com/botuniverse/onebot/blob/master/specs/interface/message/type.md | 消息数据类型；事件必须数组、动作请求可字符串/单段/数组；`alt_message` |
| OB12-EVENT | https://github.com/botuniverse/onebot/blob/master/specs/connect/data-protocol/event.md | 事件信封 L5-L25；私聊示例 L30-L54 |
| OB12-REQ | https://github.com/botuniverse/onebot/blob/master/specs/connect/data-protocol/action-request.md | 动作请求 `action`/`params`/`echo`/`self` L5-L55 |
| OB12-RESP | https://github.com/botuniverse/onebot/blob/master/specs/connect/data-protocol/action-response.md | 动作响应 L5-L24；retcode 分段 L41-L99 |
| OB12-FILE | https://github.com/botuniverse/onebot/blob/master/specs/interface/file/actions.md | `upload_file` L5-L45；分片上传 L51 起 |
| OB12-HTTP | https://github.com/botuniverse/onebot/blob/master/specs/connect/communication/http.md | HTTP 动作调用与鉴权 |
| OB12-WS | https://github.com/botuniverse/onebot/blob/master/specs/connect/communication/websocket.md | 正向 WS、鉴权、JSON/MessagePack L15-L40 |
| OB12-WSR | https://github.com/botuniverse/onebot/blob/master/specs/connect/communication/websocket-reverse.md | 反向 WS |
| OB12-WEBHOOK | https://github.com/botuniverse/onebot/blob/master/specs/connect/communication/http-webhook.md | HTTP Webhook |
| OB12-PRIVATE-EVT | https://12.onebot.dev/interface/user/message-events/ | 私聊消息事件字段与示例 |
| OB12-GROUP-EVT | https://12.onebot.dev/interface/group/message-events/ | 群聊消息事件字段 |
| OB12-META | https://12.onebot.dev/interface/meta/events/ | 元事件 `connect` / `heartbeat` / `status_update` |
| OB12-INDEX | https://github.com/botuniverse/onebot/blob/master/specs/index.md | OneBot 标准定位、RFC 2119 用词 |

### 4.3 Milky

| 编号 | 来源 | 用途 |
|---|---|---|
| MILKY-COMM | https://github.com/SaltifyDev/milky/blob/main/docs/content/guide/communication.md | `/api` L17-L60；响应/retcode L48-L94；事件推送 L106-L112；SSE L116-L158；WS L160-L201；WebHook L203-L231 |
| MILKY-COMMON | https://github.com/SaltifyDev/milky/blob/main/protocol/src/ir/common.ts | Event 信封 L14-L21；`message_receive` L21；`IncomingMessage` L266-L292；`IncomingSegment` L314-L384；`OutgoingSegment` L393-L430；`GroupEntity` L158-L168；`GroupMemberEntity` L170-L182 |
| MILKY-API-MSG | https://milky.ntqqrev.org/api/message | `send_private_message` / `send_group_message`；`recall_*`；`get_message`；`get_history_messages`；`get_resource_temp_url`；`get_forwarded_messages`；`mark_message_as_read`；无编辑 |
| MILKY-OUTSEG | https://milky.ntqqrev.org/struct/OutgoingSegment | 出站 10 种段及字段 |
| MILKY-INSEG | https://milky.ntqqrev.org/struct/IncomingSegment | 入站 14 种段及字段 |
| MILKY-EVENT | https://milky.ntqqrev.org/struct/Event | 事件信封、`event_type` 列表、`message_receive` |
| MILKY-INMSG | https://milky.ntqqrev.org/struct/IncomingMessage | `message_scene` / `peer_id` / `message_seq` / `sender_id` / `time` / `segments` |
| MILKY-REPO | https://github.com/SaltifyDev/milky | 仓库、MIT、v1.3 文档入口 |

### 4.4 catbus

| 编号 | 来源 | 用途 |
|---|---|---|
| CATBUS-OUT | https://github.com/cv-cat/catbus/blob/master/docs/guide/output.md | 信封 L9-L32；json/jsonl L37-L50；`--raw` L54-L60；归一化类型 L84-L116；ID/时间约定 L109-L112；退出码 L162-L176 |
| CATBUS-AGENTS | https://github.com/cv-cat/catbus/blob/master/AGENTS.md | 命令语法 L83-L90；msg 位置参数 L332；Message 类型 L815；Message.type L859；msg listen/send 输出 L891/L916；退出码 L934-L945；长连接重连 L447；测试间隔 L1048 |
| CATBUS-FAQ | https://github.com/cv-cat/catbus/blob/master/docs/guide/faq.md | `RISK_CONTROL` 处理 L107-L117 |
| CATBUS-CONFIG | https://github.com/cv-cat/catbus/blob/master/docs/guide/configuration.md | 数据目录/凭证文件 L9-L35 |
| CATBUS-LOGIN | https://github.com/cv-cat/catbus/blob/master/docs/guide/login.md | 多账号 `-a` L202-L217；凭证位置 L252-L260 |
| CATBUS-XY | https://github.com/cv-cat/catbus/blob/master/docs/platforms/xianyu.md | 登录 L15-L24；msg 命令 L55-L63；发送形式 L101-L110；限制 L138-L144 |
| CATBUS-TB | https://github.com/cv-cat/catbus/blob/master/docs/platforms/taobao.md | msg 命令 L48-L55；会话格式 L86；发送形式 L88-L96；限制 L121-L126 |
| CATBUS-XHS | https://github.com/cv-cat/catbus/blob/master/docs/platforms/xhs.md | msg 命令 L107-L117；会话格式 L169；限制 L203-L214 |
| CATBUS-DY | https://github.com/cv-cat/catbus/blob/master/docs/platforms/douyin.md | msg 命令 L113-L119；私有选项 L157；会话格式 L175；限制 L208-L214 |
| CATBUS-JD | https://github.com/cv-cat/catbus/blob/master/docs/platforms/jd.md | msg 命令 L71-L79；`--order` L119；参数格式 L129-L136；限制 L165-L171 |
| CATBUS-XY-NORM | https://github.com/cv-cat/catbus/blob/master/src/platforms/xianyu/web/normalize.ts | 内容映射 L81-L95；history L98-L112；push L119-L136 |
| CATBUS-XY-IM | https://github.com/cv-cat/catbus/blob/master/src/platforms/xianyu/web/im.ts | 发送帧 L39-L80；默认商品 L39 |
| CATBUS-TB-NORM | https://github.com/cv-cat/catbus/blob/master/src/platforms/taobao/web/normalize.ts | 内容映射 L45-L55；history L56-L70；push L72-L95 |
| CATBUS-XHS-CMD | https://github.com/cv-cat/catbus/blob/master/src/platforms/xhs/web/commands.ts | 群前缀 L969-L977；类型映射 L1058-L1062；messageOf L1067-L1081；msgSend 仅单聊 L1103-L1114；inbound L1149-L1164；msgListen L1166-L1193 |
| CATBUS-DY-LIVE | https://github.com/cv-cat/catbus/blob/master/src/platforms/douyin/web/live.ts | 类型映射 L180；imFrame L183-L211；listenMessages L213 起 |
| CATBUS-JD-NORM | https://github.com/cv-cat/catbus/blob/master/src/platforms/jd/web/normalize.ts | 类型映射 L301；chatEvent/message L312-L358 |
| CATBUS-JD-CMD | https://github.com/cv-cat/catbus/blob/master/src/platforms/jd/web/commands.ts | msgSend L493-L515；回执等待 L517-L557；msgListen L560-L575 |

### 4.5 本仓实现（仅对照，不作为上游事实源）

| 编号 | 来源 | 用途 |
|---|---|---|
| ALLBOT-CATBUS-CLIENT | `packages\provider-catbus\src\client.js` | 监听/发送参数 L17-L80；信封解析 L118-L144；`RISK_CONTROL` 可重试标记 L136-L137；退出码 5 映射 L136 |
| ALLBOT-CATBUS-PROVIDER | `packages\provider-catbus\index.js` | 平台参数化 L6-L12；`group:` 判断 L28-L32；消息草稿 L26-L45 |
| ALLBOT-ONEBOT | `packages\provider-onebot\index.js` | 只处理 `post_type=message` L116；段转文本 L5-L30；发送 `send_private_msg`/`send_group_msg` L124-L163 |
| ALLBOT-CHANNEL-MATRIX | `docs\channel-matrix.md` | 渠道状态与风险 |
| ALLBOT-VERIFICATION | `docs\verification.md` | L0-L4 验证等级 |
