# `http` — 通用 HTTP webhook

> 状态：🟡 代码就绪（L3 真进程 E2E）｜ 方式：webhook ｜ 风险：none
> 配置段：`http` ｜ 说明：[channel-onboarding-guide.md](../channel-onboarding-guide.md) §3.1

## 1. 创建什么

不需要平台账号或机器人。任何能发 HTTP POST 的系统都可以接入；AllBot 在本机监听一个端口，收到 JSON 后写入收件箱，回复时 POST 到 `replyUrl`。

## 2. 在哪里创建/配置

`allbot.config.json`：

```json
{
  "http": {
    "accounts": [{
      "id": "local",
      "port": 8787,
      "path": "/inbound",
      "token": "",
      "replyUrl": "http://127.0.0.1:8788/reply"
    }]
  }
}
```

| 字段 | 说明 |
|---|---|
| `port` / `path` | 本机入站监听地址 |
| `token` | 可选；配置后请求必须带 `Authorization: Bearer <token>` 或 `?token=` |
| `replyUrl` | AllBot 出站回复 POST 的目标 |

## 3. 发消息进来

```bash
curl -s -X POST http://127.0.0.1:8787/inbound \
  -H 'content-type: application/json' \
  -d '{"id":"msg-1","conversationId":"peer-1","from":"tester","content":"你好"}'
```

字段别名兼容：`messageId`、`sessionId`/`chatId`、`sender`、`text`、`attachments`。

## 4. 启动

```bash
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

## 5. 注意

- 这是唯一零凭据可完整验证的渠道，适合先跑通整条收件箱链路。
- 如果需要公网访问，放在反向代理后面，并设置 `token`。
- 出站回复 body 带 `conversationId`、`text`、`segments`。
