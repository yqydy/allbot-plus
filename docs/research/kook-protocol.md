# KOOK 协议取证（G1）

> 日期：2026-12-10
> 状态：证据记录，不是最终结论；实现以 `packages/provider-kook/` 与官方文档为准。
> 官方入口：<https://developer.kookapp.cn/>

## 1. 鉴权与返回结构

- 机器人请求头：`Authorization: Bot <token>`（OAuth2 为 `Bearer`）。
- Base URL：`https://www.kookapp.cn/api/v3`。
- 统一返回：`{ code, message, data }`，`code=0` 成功。POST 默认 JSON。
- 来源：<https://developer.kookapp.cn/doc/reference>

## 2. WebSocket 网关

- `GET /api/v3/gateway/index?compress=0` 返回 `data.url`。
- 信令：`s=0` 消息事件（带 `sn`）、`s=1` HELLO（`d.code`、`d.session_id`）、`s=2` 客户端 ping、`s=3` pong、`s=4` resume、`s=5` 要求重连、`s=6` resume ack。
- 心跳：25–35 秒；6 秒未收到 pong 进入重连；ping 携带最后处理的 `sn`。
- 默认 zlib(deflate) 压缩；`compress=0` 时不压缩。客户端发送不压缩。
- 重连：2s、4s 重试后重新取 gateway；resume 用 `?resume=1&sn=...&session_id=...`。
- 来源：<https://developer.kookapp.cn/doc/websocket>

## 3. 消息事件（s=0 的 d）

公共字段：

| 字段 | 说明 |
|---|---|
| `channel_type` | `GROUP` / `PERSON` / `BROADCAST` |
| `type` | 1 文本、2 图片、3 视频、4 文件、8 音频、9 KMarkdown、10 卡片、12 道具、255 系统 |
| `target_id` | 频道消息为频道 ID；GROUP + 255 时为 guild ID |
| `author_id` | 发送者 ID；`1` 表示系统 |
| `content` | 文本/KMarkdown；图片/视频/文件为 URL；卡片/道具可能为 JSON/对象 |
| `msg_id` | 消息 ID（UUID） |
| `msg_timestamp` | 毫秒时间戳 |
| `extra` | 作者、频道、mention、attachments 等；type=255 时 `type` 为字符串事件名 |

- 来源：<https://developer.kookapp.cn/doc/event/event-introduction>、<https://developer.kookapp.cn/doc/event/message>
- **未核实**：官方消息事件页没有 PERSON 示例；私聊 `target_id` 语义按社区实践理解为「接收方用户 ID」，回复时使用 `author_id`。AllBot 采用 `author_id` 作为私聊会话与回复目标。

## 4. 发送消息

### 4.1 频道消息

`POST /api/v3/message/create`

| 字段 | 必填 | 说明 |
|---|---|---|
| `target_id` | 是 | 频道 ID |
| `content` | 是 | 消息正文 |
| `type` | 否 | 默认 9（KMarkdown）；10 为卡片；图片示例用 2 |
| `quote` | 否 | 被回复消息 `msg_id` |
| `nonce` | 否 | 原样返回 |
| `temp_target_id` | 否 | 临时消息，仅指定用户可见 |
| `reply_msg_id` | 否 | 5 分钟内首次回复可打折计费 |

返回 `msg_id`、`msg_timestamp`、`nonce`。文本上限 8000 字符。图片/视频必须由机器人先上传，否则报「找不到资源」。

### 4.2 私聊消息

`POST /api/v3/direct-message/create`

- `target_id`（目标用户 ID）与 `chat_code` 至少一个；传 `target_id` 时后端自动建会话。
- `content` 必填；`type` 默认 1（文本），9 KMarkdown、10 卡片。
- `quote` 为被回复消息 `msg_id`。
- 返回 `msg_id`、`msg_timestamp`、`nonce`。

### 4.3 资源上传

`POST /api/v3/asset/create`，`multipart/form-data` 字段 `file`，返回 `data.url`。

- 来源：<https://developer.kookapp.cn/doc/http/message>、<https://developer.kookapp.cn/doc/http/direct-message>、<https://developer.kookapp.cn/doc/http/asset>

## 5. 配额与限制

- 每个开发者账号下所有机器人每天 10,000 条消息，北京时间中午 12:00 重置；失败消息不计入。
- 单条消息 8000 字符。
- 官方提示：过滤机器人自身消息，避免两个机器人互相回复导致封号。
- 来源：<https://developer.kookapp.cn/doc/http/message>

## 6. 未核实清单

- PERSON 私聊事件的 `target_id` 精确语义（官方事件页未给示例）。
- 消息事件是否携带引用信息（事件页未出现 `quote`；`message/view` 有 `quote`）。
- type 8 音频事件的 `extra` 结构（事件页未列出音频类型）。
- 图片/视频/文件出站的实际接受格式与大小上限（文档未给数值）。
- WebSocket 断线 resume 的真实行为（当前实现未使用 resume）。

## 7. 复用评估

- 官方 `@kookapp/js-sdk`（npm 0.1.4）存在，但会引入运行时依赖，且许可证未核实。
- 社区 `kook-sdk` 为 MIT，但同样引入独立 SDK 依赖。
- 本实现只按官方 HTTP/WS 文档自研，未复制任何 SDK 代码；结论同步到 [reuse-registry.md](../reuse-registry.md) §3。
