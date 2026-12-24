# 通用 HTTP webhook（`http`）接入配置

> 配置段：`http` ｜ 方式：webhook ｜ 状态：🟡 代码就绪（L3，真进程 E2E）
> 唯一零平台凭据、可本地完整验证的渠道。

## 1. 要创建什么

不需要平台账号。只要一个能向 AllBot 发 HTTP POST 的系统或脚本。

## 2. 在哪配置

配置的是 AllBot 自己监听的地址：

```json
{
  "http": {
    "accounts": [
      {
        "id": "local",
        "port": 8787,
        "path": "/inbound",
        "token": "可选，自定义",
        "replyUrl": "http://127.0.0.1:8788/reply"
      }
    ]
  }
}
```

| 字段 | 说明 |
|---|---|
| `port` / `path` | 本机监听地址，默认 `8787` / `/inbound` |
| `token` | 可选；填了就必须带 `x-allbot-token` 请求头或 `?token=` |
| `replyUrl` | AllBot 出站时 POST 到这里；不填则只入站 |
| `directoryUrl` | 可选；群聊 @ 选择器从这里 GET 成员/角色目录 |

## 3. 外部成员目录（可选）

如果外部系统要支持群聊 @ 选择器，配置 `directoryUrl`：

```json
{
  "directoryUrl": "http://127.0.0.1:9000/allbot/directory"
}
```

AllBot 会带账号 token 发起 GET：

```text
GET {directoryUrl}?conversationId=<会话ID>&messageType=group&threadId=<可选>
Authorization: Bearer <账号 token>
```

外部系统返回：

```json
{
  "users": [{ "id": "u1", "name": "张三", "avatar": "https://...", "bot": false }],
  "roles": [{ "id": "r1", "name": "管理员" }],
  "special": ["all", "here"]
}
```

不实现或返回空数组时，页面只显示该渠道支持的 `@全体` / 空目录。

## 3. 入站格式

```bash
curl -X POST http://127.0.0.1:8787/inbound \
  -H "content-type: application/json" \
  -H "x-allbot-token: 你的 token" \
  -d '{
    "messageId": "demo-1",
    "conversationId": "peer-1",
    "sender": { "id": "user-1", "name": "张三" },
    "text": "你好"
  }'
```

兼容字段：`id`、`sessionId` / `chatId`、`from`、`content` / `message`、`attachments`、`segments`。
群聊用 `conversationId: "group:<id>"` 或 `messageType: "group"`。

## 4. 出站格式

AllBot 会 POST 到 `replyUrl`：

```json
{
  "conversationId": "peer-1",
  "text": "回复内容",
  "segments": [{ "type": "text", "text": "回复内容" }]
}
```

## 5. 验证

```bash
node packages/cli/index.js listen --jsonl --config ./allbot.config.json
# 另一个终端
node packages/cli/index.js send http local dm peer-1 "hello"
```

`listen` 应打印入站/出站；`send` 返回 `status:"accepted"`。没有接收端时出站会按失败分类。

## 6. 常见问题

| 现象 | 处理 |
|---|---|
| 401 | 配置了 `token` 但请求没带 `x-allbot-token` 或 `?token=` |
| 收不到 | 检查端口、路径、content-type |
| 回复失败 | `replyUrl` 未启动或不可达；这是出站失败，不是入站问题 |

## 7. 用配置接入独立外部渠道

把下面的对象加入本机 `allbot.config.json` 的 `http.channels` 数组，然后重启 AllBot。ID 使用 `x-` 前缀并保持唯一，每个账号使用自己的 token 和监听端口。默认监听 `127.0.0.1`，示例中的 token 仅为占位。

```json
{
  "id": "x-acme-orders",
  "label": "订单系统",
  "accounts": [
    {
      "id": "shop",
      "port": 8789,
      "token": "REPLACE_WITH_YOUR_TOKEN",
      "replyUrl": "http://127.0.0.1:8790/reply"
    }
  ],
  "capabilities": {
    "chatTypes": ["dm"],
    "segments": { "receive": ["text", "custom"], "send": ["text", "custom"] },
    "custom": ["x-acme-orders.card.v1"],
    "extensions": { "send": ["x-acme.order-id"] }
  }
}
```

外部系统用 `x-allbot-token` 请求头向账号的 `/inbound` 提交 JSON。结构化入站用 `nativeId`、`conversation.nativeId`、`conversation.kind` 和非空 `segments`，可附 `conversation.threadId`、`sender`、`occurredAt`、`replyTo` 和 `extensions`。可选的 `protocolVersion` 为 `"1.0"`。也接受 §3 的简写。通用适配器以本地绑定的渠道和账号认定来源。重复提交返回成功，格式或校验错误返回 `400` 或 `422`，存储失败返回 `503`。

```json
{
  "nativeId": "order-message-1",
  "conversation": { "nativeId": "customer-7", "kind": "dm" },
  "sender": { "nativeId": "customer-7", "name": "客户 7" },
  "segments": [{ "type": "text", "text": "订单发货了吗？" }],
  "extensions": {
    "x-acme.order-id": {
      "description": "订单系统的订单编号",
      "value": "ACME-42"
    }
  }
}
```

### 自定义入站字段

接入方可以自行定义原始报文。通用 HTTP 端点接收上面的结构化格式和 §3 的简写。原协议如果使用 `mid`、`customer_key` 等字段名，由接入方的适配器把它们映射到 `nativeId` 与 `conversation.nativeId`，AllBot 据此定位消息和会话。

订单状态、工单编号等自定义业务数据放在消息级或段级 `extensions`，例如 `x-acme.order-state`。每项提供 `description`，`value` 可以是任意 JSON 值，内容结构由接入方定义。需要按消息顺序呈现的自定义内容可使用 `custom` 段，填写渠道 `platform`、自定义 `schema` 和 `payload`，以及 `description` 和 `fallbackText`。时间线和 SSE 会保留这些扩展与自定义段。

入站 `text.format` 可以携带接入方的格式名。例如 `format: "html"` 会按纯文本接收，正文原样保留，时间线和 SSE 返回 `format: "plain"`。需要保留原格式名时，可同时提交段级扩展 `x-acme.source-format`。

回发使用 §4 的 `replyUrl`。队列交付附带 `channelId`、`protocolVersion`、`commandId`、`idempotencyKey` 与存在时的 `threadId`、`replyTo`、`extensions`。对端可用 `commandId` 去重，并在响应 JSON 中用 `messageId` 返回平台消息 ID。省略 `platform` 时用渠道 ID 匹配 `custom.platform`。能力与降级规则见 [AMS v1](../ams-v1-protocol.md#12-降级与转换审计)。

配置型渠道的结构化入站使用字符串 `nativeId`。可用独立的字符串 `eventId` 去重。若外部系统把自己发出的消息回推，可携带回发请求中的 `commandId`，并设置 `direction: "outbound"`、`sender.isSelf: true`。AllBot 在同一认证账号和会话内核对命令归属。该回显可确认响应丢失的命令，并补齐平台消息 ID。发送受理返回的 AllBot `messageId` 与对端分配的 `nativeId` 各自独立。
