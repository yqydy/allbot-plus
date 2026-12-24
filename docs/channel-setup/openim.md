# `openim`：OpenIM Server 接入

> 状态：🟢 L3 收口（真实 OpenIM Server v3.8.3 联调通过；未接真实用户 SDK 客户端，不宣称 L4）。证据：[summary](../../output/artifacts/20261124-052147-openim-live/summary.md)。接入方式：OpenIM Server 回调（webhook）入站 + REST `send_msg` 出站。
> 风险：low（自建服务，不涉及第三方账号风控）；但 OpenIM 是 **AGPL-3.0 / 商业双许可**，只能进程外调用，不能复制其代码。
> 复用登记：[reuse-registry.md](../reuse-registry.md) §1。

---

## 1. 要创建什么

1. 一个 **OpenIM Server** 实例（官方 Docker Compose 或二进制部署），记下 API 地址，例如 `http://127.0.0.1:10002`。
2. 一个 AllBot 专用的 OpenIM 用户，例如 `allbot`。
3. **管理员 token**：平台 API `send_msg` 需要 admin token；普通用户 token 只用于客户端 SDK 登录，实测用 user token 调 `send_msg` 返回 `NoPermission`。
4. 在 OpenIM Server 的 `config/webhooks.yml` 打开消息回调：

```yaml
url: http://<allbot-host>:8798/openim
afterSendSingleMsg:
  enable: true
  timeout: 5
afterSendGroupMsg:
  enable: true
  timeout: 5
```

OpenIM 会 POST 到 `{url}/callbackAfterSendSingleMsgCommand` 和 `{url}/callbackAfterSendGroupMsgCommand`。

5. 如果要把图片/文件发送到 OpenIM，配置对象存储（MinIO / OSS / COS / Kodo）。
6. 单聊需要对方是好友；群聊需要把 `allbot` 拉进群。

> OpenIM 社区版 webhook 没有签名。建议把 `webhook.path` 设成带随机串的路径（例如 `/openim/9f3c...`），只绑 `127.0.0.1`，或由反向代理注入 `x-allbot-token`。

## 2. AllBot 配置

```json
{
  "openim": {
    "apiUrl": "http://127.0.0.1:10002",
    "seqPollMs": 5000,
    "seqInitialLookback": 20,
    "webhook": {
      "host": "127.0.0.1",
      "port": 8798,
      "path": "/openim",
      "token": ""
    },
    "accounts": [
      {
        "id": "openim-main",
        "userId": "allbot",
        "token": "",
        "nickname": "AllBot"
      }
    ]
  }
}
```

- `token`：OpenIM **管理员 token**（平台 API 必需），请求时放在 `token` 头；`userId` 是消息的 `sendID`，管理员 token 可以代该用户发送。
- `seqPollMs`：按会话 `seq` 回补漏消息的轮询间隔，`0` 关闭；示例 `5000`。
- `seqInitialLookback`：首次启动/重启时每个会话回看多少条，`0` 表示从最新 seq 开始；核心按 `serverMsgID` 去重，重复拉取不会重复入库。
- `webhook.token`：可选；配置后 AllBot 要求 `x-allbot-token` 或 `Authorization: Bearer`。
- 当前版本按一个 OpenIM 账号设计；多账号会共用同一个 webhook 端口，暂不支持。

## 3. 验证

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

1. 用另一个 OpenIM 用户私聊 `allbot`，消息应出现在 Web 收件箱，`sessionKey=openim:dm:<对方 userId>`。
2. 在收件箱回复，OpenIM 客户端应收到；CLI 可用：

```bash
node packages/cli/index.js send openim openim-main dm <对方 userId> "OpenIM 测试"
```

3. 群聊把 `dm` 换成 `group`，peer 换成群 ID。

## 4. 当前限制

- **webhook 仍可能丢**：after-send 回调是异步的；已实现 `/msg/newest_seq` + `/msg/pull_msg_by_seq` 按会话 seq 回补，但依赖 `seqPollMs` 开启且 `conversationID` 推导与目标 OpenIM 版本一致。
- **撤回/已读未映射**：`delete` / `read` 能力当前声明为 `false`；这两类回调需要 core 的事件入口，当前先不生成系统消息，避免伪造消息 ID。
- **媒体只支持 URL**：入站图片/语音/视频/文件按 OpenIM content 的 URL 映射；出站 `url` 可用，`native`/`uploadId`/`data` 返回 `MEDIA_UNRESOLVED`。
- **一条消息一个内容**：OpenIM 只有一个 `contentType`；AMS 多段消息、卡片、链接、贴纸出站返回 `UNSUPPORTED_SEGMENT`。
- **引用只支持文本正文**：出站 114 quote 使用 `quoteMessage.serverMsgID`；引用+媒体会返回 `UNSUPPORTED_CAPABILITY`。
- **无线程**：`threadId` 恒为 `null`。
- 已完成真实 OpenIM Server L3（入站 webhook、出站 `send_msg`、after-send 回显、seq 回补）；**L4 需要真实用户 SDK/客户端**，本次未覆盖。
- 本次联调用 admin token 模拟用户发送，OpenIM 将 `msgFrom` 标为 `200`，入站方向为 `system`；真实用户客户端消息应为 `msgFrom=100`、`inbound`，该分支由契约测试覆盖。

## 5. 官方文档

- OpenIM Server：<https://github.com/openimsdk/open-im-server>
- OpenIM 文档：<https://docs.openim.io/>
- 发送消息 API：<https://docs.openim.io/platform-api/message/sending-messages/send-msg>
- Webhook 总览：<https://docs.openim.io/platform-api/webhooks/overview>
- 消息内容类型：<https://docs.openim.io/platform-api/message/message-content-types>
