# `feishu` — 飞书

> 状态：✅ L4（2026-11-14 真实企业自建应用私聊收发）
> 方式：official ｜ 风险：none ｜ 配置段：`feishu`
> 完整步骤：[l4-feishu-runbook.md](../l4-feishu-runbook.md)

## 1. 创建什么

在飞书开放平台创建一个**企业自建应用**，开启机器人能力。推荐使用官方长连接（`mode: "ws"`），不需要公网回调；Webhook 模式才需要 HTTPS。

## 2. 在哪里创建

1. 登录 [飞书开放平台](https://open.feishu.cn/)。
2. 创建**企业自建应用**（个人版飞书不能建）。
3. 「凭证与基础信息」拿 **App ID** / **App Secret**。
4. 「添加应用能力」开启**机器人**。
5. 「权限管理」至少开通：
   - `im:message.p2p_msg`（单聊消息）
   - `im:message.group_msg` / `im:message.group_at_msg`（群消息/群 @）
   - `im:message` 或 `im:message:send_as_bot`（发消息）
   - 图片/文件上传所需 IM 写权限
6. 「事件与订阅」：
   - 订阅方式选**使用长连接接收事件**（推荐）
   - 添加事件 `im.message.receive_v1`
7. 发布应用版本；群聊需要把机器人拉进群。

## 3. 配置

```json
{
  "feishu": {
    "accounts": [{
      "id": "feishu-main",
      "appId": "cli_...",
      "appSecret": "飞书应用 App Secret",
      "mode": "ws"
    }]
  }
}
```

Webhook 模式：

```json
{
  "feishu": {
    "accounts": [{
      "id": "feishu-main",
      "appId": "cli_...",
      "appSecret": "...",
      "encryptKey": "Encrypt Key",
      "verificationToken": "Verification Token",
      "mode": "webhook",
      "port": 8791,
      "path": "/feishu"
    }]
  }
}
```

## 4. 启动

```bash
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

长连接模式下，先启动 AllBot，再去飞书后台保存「使用长连接接收事件」；否则控制台会提示没有在线连接。Webhook 模式把 `https://<域名>/feishu` 反代到 `http://127.0.0.1:8791/feishu`。

## 5. 注意

- 只收 `sender_type=user`，机器人自己的消息会被过滤。
- 文本 150 KB；卡片/富文本 30 KB；`uuid` 1 小时幂等。
- 语音只支持 OPUS，视频只支持 MP4。
- 官方文档：[长连接](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/event-subscription-guide/long-connection-mode)、[发送消息](https://open.feishu.cn/document/server-docs/im-v1/message/create)。
