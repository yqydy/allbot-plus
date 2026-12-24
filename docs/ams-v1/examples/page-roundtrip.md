# 页面收发完整往返示例

> 场景：第三方系统通过 `http` 渠道发来一条带图片的私信，页面看到它、回复「文本 + 图片」，平台侧收到翻译后的报文。
> 选择 `http` 渠道是因为零凭据、可真进程复现；其他渠道只是把第 1 步和第 7 步的平台报文换掉，AMS 部分完全相同。

```text
第 1 步  第三方系统 ──POST──► AllBot /webhook
第 2 步  适配器 toUnified ──► AMS Message
第 3 步  入库 + SSE ──► 页面
第 4 步  页面 GET /api/inbox、/api/conversations/:id/messages
第 5 步  页面 POST /api/messages（AMS 出站）
第 6 步  入队 + command.status
第 7 步  Outbox → 适配器 toPlatform ──POST──► replyUrl
第 8 步  出站消息入库（direction=outbound）
```

---

## 0. 前置配置

```json
{
  "http": {
    "accounts": [
      {
        "id": "local",
        "port": 8790,
        "path": "/webhook",
        "token": "demo-token",
        "replyUrl": "http://127.0.0.1:8791/receive"
      }
    ]
  }
}
```

启动：

```bash
node packages/cli/index.js serve --db ./temp/ams-demo.db --port 8788
```

---

## 1. 第三方系统 → AllBot（平台原始报文）

```http
POST http://127.0.0.1:8790/webhook
Content-Type: application/json
x-allbot-token: demo-token

{
  "id": "msg-1001",
  "conversationId": "peer-1",
  "messageType": "dm",
  "from": { "id": "u-9", "name": "张三" },
  "content": "在吗？帮我看下这张图",
  "timestamp": "2026-11-13T10:00:00.000Z",
  "attachments": [
    {
      "type": "image",
      "url": "https://example.com/a.png",
      "mime": "image/png",
      "size": 245760,
      "width": 1280,
      "height": 720
    }
  ]
}
```

响应：

```json
{ "ok": true }
```

> 这一层是**平台格式**：字段名是接入方自己的。适配器负责把它翻译成 AMS，页面永远看不到 `attachments`。

---

## 2. 适配器输出：AMS Message

```json
{
  "protocolVersion": "1.0",
  "messageId": "msg_01JMSG0000000000000000000",
  "nativeId": "msg-1001",
  "direction": "inbound",
  "connectionId": "conn_01JHTTP000000000000000000",
  "conversation": {
    "conversationId": "conv_01JCONV000000000000000000",
    "kind": "dm",
    "nativeId": "peer-1",
    "threadId": null,
    "title": "张三"
  },
  "sender": {
    "senderId": "u-9",
    "nativeId": "u-9",
    "name": "张三",
    "isSelf": false,
    "type": "user"
  },
  "segments": [
    { "type": "text", "text": "在吗？帮我看下这张图" },
    {
      "type": "image",
      "media": {
        "kind": "url",
        "url": "https://example.com/a.png",
        "mime": "image/png",
        "size": 245760,
        "width": 1280,
        "height": 720
      },
      "alt": "订单截图"
    }
  ],
  "text": "在吗？帮我看下这张图[图片]",
  "replyTo": null,
  "occurredAt": "2026-11-13T10:00:00.000Z",
  "receivedAt": "2026-11-13T10:00:00.120Z",
  "editedAt": null,
  "extensions": {},
  "rawRef": null
}
```

要点：

- `nativeId` 是平台消息 ID，`messageId` 是 AllBot 内部 ID；
- `conversation.nativeId` 是 `peer-1`，`conversation.conversationId` 是内部 ID；
- `text` 由段数组生成，页面可以直接拿它做列表预览；
- 原始报文没有进 AMS。

---

## 3. 入库后 SSE 推给页面

```http
GET /api/events
Accept: text/event-stream
Cookie: allbot_session=...
```

```text
id: 42
event: event
data: {"protocolVersion":"1.0","eventId":"evt_01JEVT0000000000000000000","eventType":"message.created","source":{"channelId":"http","connectionId":"conn_01JHTTP000000000000000000"},"occurredAt":"2026-11-13T10:00:00.000Z","receivedAt":"2026-11-13T10:00:00.120Z","cursor":42,"conversationId":"conv_01JCONV000000000000000000","messageId":"msg_01JMSG0000000000000000000","data":{"direction":"inbound","conversation":{"conversationId":"conv_01JCONV000000000000000000","kind":"dm","nativeId":"peer-1","threadId":null,"title":"张三"},"sender":{"senderId":"u-9","name":"张三","isSelf":false},"segments":[{"type":"text","text":"在吗？帮我看下这张图"},{"type":"image","media":{"kind":"url","url":"https://example.com/a.png","mime":"image/png","size":245760,"width":1280,"height":720}}],"text":"在吗？帮我看下这张图[图片]"}}
```

页面可以：

- 只读 `cursor / eventType / conversationId` 做「有新消息」提示（旧客户端行为）；
- 读 `data` 直接渲染完整消息（新客户端行为）。

---

## 4. 页面加载收件箱与会话

### 4.1 `GET /api/inbox`

```json
{
  "ok": true,
  "cursor": 42,
  "conversations": [
    {
      "conversationId": "conv_01JCONV000000000000000000",
      "connectionId": "conn_01JHTTP000000000000000000",
      "channel": "http",
      "kind": "dm",
      "title": "张三",
      "lastMessage": {
        "messageId": "msg_01JMSG0000000000000000000",
        "direction": "inbound",
        "text": "在吗？帮我看下这张图[图片]",
        "occurredAt": "2026-11-13T10:00:00.000Z"
      }
    }
  ]
}
```

### 4.2 `GET /api/conversations/conv_01JCONV000000000000000000/messages`

```json
{
  "ok": true,
  "conversation": {
    "conversationId": "conv_01JCONV000000000000000000",
    "kind": "dm",
    "nativeId": "peer-1",
    "title": "张三"
  },
  "connection": {
    "connectionId": "conn_01JHTTP000000000000000000",
    "channel": "http",
    "accountId": "local"
  },
  "messages": [
    {
      "protocolVersion": "1.0",
      "messageId": "msg_01JMSG0000000000000000000",
      "nativeId": "msg-1001",
      "direction": "inbound",
      "messageType": "dm",
      "sessionId": "peer-1",
      "sender": { "id": "u-9", "name": "张三", "isSelf": false },
      "segments": [
        { "type": "text", "text": "在吗？帮我看下这张图" },
        {
          "type": "image",
          "media": {
            "kind": "url",
            "url": "https://example.com/a.png",
            "mime": "image/png",
            "size": 245760,
            "width": 1280,
            "height": 720
          }
        }
      ],
      "text": "在吗？帮我看下这张图[图片]",
      "replyTo": null,
      "occurredAt": "2026-11-13T10:00:00.000Z",
      "receivedAt": "2026-11-13T10:00:00.120Z",
      "extensions": {},
      "rawRef": null
    }
  ]
}
```

> `messageType` / `sessionId` 是兼容字段，新代码只用 `conversation.kind` / `conversation.nativeId`。

---

## 5. 页面发送：文本 + 图片

```http
POST /api/messages
Content-Type: application/json
x-csrf-token: ...
Cookie: allbot_session=...

{
  "conversationId": "conv_01JCONV000000000000000000",
  "segments": [
    { "type": "text", "text": "收到了，图我看过了" },
    {
      "type": "image",
      "media": {
        "kind": "url",
        "url": "https://example.com/reply.png",
        "mime": "image/png",
        "size": 183442,
        "width": 720,
        "height": 1280
      },
      "alt": "回复截图"
    }
  ],
  "replyTo": { "messageId": "msg_01JMSG0000000000000000000", "mode": "quote" },
  "fallbackPolicy": "text",
  "idempotencyKey": "web:user_01J:req-1"
}
```

响应 `202`：

```json
{
  "ok": true,
  "commandId": "cmd_01JCMD0000000000000000000",
  "conversationId": "conv_01JCONV000000000000000000",
  "status": "accepted",
  "replay": false
}
```

页面立即把这条消息以 `direction=outbound`、`status=accepted` 显示在时间线里（乐观渲染）；最终状态由 SSE 的 `command.status` 更新。

---

## 6. 命令入队与状态

```text
POST /api/messages
→ 校验会话归属、segments、幂等键
→ capability 检查（http 声明支持 text/image）
→ enqueueCommand（commands + outbox 同事务）
→ 202 accepted
```

SSE：

```text
event: event
data: {"protocolVersion":"1.0","eventId":"evt_01JEVT0000000000000000011","eventType":"command.status","source":{"channelId":"http","connectionId":"conn_01JHTTP000000000000000000"},"receivedAt":"2026-11-13T10:00:05.000Z","cursor":43,"data":{"commandId":"cmd_01JCMD0000000000000000000","status":"sending","attempt":1}}
```

```text
event: event
data: {"protocolVersion":"1.0","eventId":"evt_01JEVT0000000000000000012","eventType":"command.status","source":{"channelId":"http","connectionId":"conn_01JHTTP000000000000000000"},"receivedAt":"2026-11-13T10:00:05.120Z","cursor":44,"data":{"commandId":"cmd_01JCMD0000000000000000000","status":"submitted","attempt":1,"platformMessageId":"reply-2001"}}
```

`submitted` 只表示平台接受了请求，不等于对方已读。

---

## 7. 适配器翻译回平台请求

`http` 渠道的 `toPlatform` 输出：

```http
POST http://127.0.0.1:8791/receive
Content-Type: application/json

{
  "conversationId": "peer-1",
  "messageType": "dm",
  "text": "收到了，图我看过了[图片]",
  "messageId": "cmd_01JCMD0000000000000000000",
  "replyTo": "msg-1001",
  "segments": [
    { "type": "text", "text": "收到了，图我看过了" },
    {
      "type": "image",
      "url": "https://example.com/reply.png",
      "mime": "image/png",
      "size": 183442
    }
  ]
}
```

平台返回：

```json
{ "ok": true, "messageId": "reply-2001" }
```

---

## 8. 出站消息写入时间线

发送成功后，AllBot 写入一条出站消息：

```json
{
  "protocolVersion": "1.0",
  "messageId": "msg_01JMSGOUT00000000000000000",
  "nativeId": "reply-2001",
  "direction": "outbound",
  "connectionId": "conn_01JHTTP000000000000000000",
  "conversation": {
    "conversationId": "conv_01JCONV000000000000000000",
    "kind": "dm",
    "nativeId": "peer-1",
    "threadId": null
  },
  "sender": {
    "senderId": "user_01J",
    "name": "我",
    "isSelf": true,
    "type": "user"
  },
  "segments": [
    { "type": "text", "text": "收到了，图我看过了" },
    {
      "type": "image",
      "media": {
        "kind": "url",
        "url": "https://example.com/reply.png",
        "mime": "image/png",
        "size": 183442,
        "width": 720,
        "height": 1280
      }
    }
  ],
  "text": "收到了，图我看过了[图片]",
  "replyTo": { "messageId": "msg_01JMSG0000000000000000000", "nativeMessageId": "msg-1001", "mode": "quote" },
  "occurredAt": "2026-11-13T10:00:05.100Z",
  "receivedAt": "2026-11-13T10:00:05.120Z",
  "extensions": {},
  "rawRef": null
}
```

页面通过 `direction=outbound` / `sender.isSelf=true` 区分左右气泡。

---

## 9. 变体：旧页面只发文本（兼容写法）

```json
{
  "conversationId": "conv_01JCONV000000000000000000",
  "text": "收到"
}
```

等价于：

```json
{
  "conversationId": "conv_01JCONV000000000000000000",
  "segments": [{ "type": "text", "text": "收到" }]
}
```

`segments` 与 `text` 同时出现 ⇒ `INVALID_INPUT`，避免歧义。

---

## 10. 变体：目标渠道不支持图片

假设同一会话被路由到 `xhs`（只支持文本），页面仍发文本 + 图片，`fallbackPolicy=text`：

```json
{
  "ok": true,
  "commandId": "cmd_01JCMD0000000000000000001",
  "status": "accepted",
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

平台实际收到：

```json
{ "conversationId": "peer-1", "text": "收到了，图我看过了[图片]" }
```

若 `fallbackPolicy=reject`，则返回：

```json
{
  "ok": false,
  "error": {
    "code": "UNSUPPORTED_CAPABILITY",
    "category": "capability",
    "message": "当前连接不支持发送 image 段",
    "retryable": false,
    "outcomeKnown": true
  }
}
```

---

## 11. 变体：平台卡片（自描述扩展）

抖音适配器收到一张商品卡片，AMS 里是一个 `custom` 段：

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
    "jumpUrl": "https://haohuo.jinritemai.com/example"
  },
  "fallbackText": "商品：夏季连衣裙 ￥99 https://haohuo.jinritemai.com/example"
}
```

页面显示 `fallbackText` + 「平台卡片」标记，可展开只读的 `payload`。转发到其他平台时默认只发 `fallbackText`，不会把抖音结构塞给飞书。

---

## 12. 本地复现命令

```bash
# 终端 1：启动页面与 http 渠道
node packages/cli/index.js serve --db ./temp/ams-demo.db --port 8788

# 终端 2：模拟第三方系统入站
curl -s -X POST http://127.0.0.1:8790/webhook \
  -H "content-type: application/json" \
  -H "x-allbot-token: demo-token" \
  -d '{"id":"msg-1001","conversationId":"peer-1","messageType":"dm","from":{"id":"u-9","name":"张三"},"content":"在吗？帮我看下这张图","timestamp":"2026-11-13T10:00:00.000Z","attachments":[{"type":"image","url":"https://example.com/a.png","mime":"image/png","size":245760,"width":1280,"height":720}]}'
```

页面打开 `http://127.0.0.1:8788/`，登录后应看到「张三」的会话与这条图文消息；回复文本 + 图片后，`replyUrl` 接收端应收到第 7 步的报文。
