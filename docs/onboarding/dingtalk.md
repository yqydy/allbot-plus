# `dingtalk` — 钉钉

> 状态：✅ L4（2026-11-13 真实企业内部应用机器人私聊收发）
> 方式：official ｜ 风险：none ｜ 配置段：`dingtalk`
> 完整步骤：[l4-dingtalk-runbook.md](../l4-dingtalk-runbook.md)

## 1. 创建什么

在钉钉开放平台创建**企业内部应用**，添加机器人，接收方式选 **Stream 模式**。Stream 是主动连出，不需要公网回调，也没有公网 IP 要求。

## 2. 在哪里创建

1. 登录 [钉钉开放平台](https://open-dev.dingtalk.com/)。
2. 创建**企业内部应用**。
3. 「凭证与基础信息」拿：
   - **Client ID**
   - **Client Secret**
4. 在应用里添加「机器人」，接收方式选择 **Stream 模式**（不是 HTTP 回调）。
5. 开通机器人消息接收/发送权限，并**发布上线**；未上线可能拿不到 `senderStaffId`。
6. 把机器人加到单聊或群聊；群里需要 **@ 机器人**才会收到消息。

## 3. 配置

```json
{
  "dingtalk": {
    "accounts": [{
      "id": "dingtalk-main",
      "clientId": "ding...",
      "clientSecret": "...",
      "robotCode": ""
    }]
  }
}
```

| 字段 | 说明 |
|---|---|
| `clientId` / `clientSecret` | 应用凭证 |
| `robotCode` | 可选；不填时从入站消息自动记住，重启后主动发群消息建议填 |
| `apiBase` | 默认 `https://api.dingtalk.com`，仅内网/代理时覆盖 |

## 4. 启动

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

## 5. 注意

- 回复优先走消息体里的 `sessionWebhook`，约 1.5 小时过期；过期后实现会改走 OpenAPI。
- 单聊回复依赖 `senderStaffId`；应用未发布时可能缺失。
- 官方文档：[Stream 模式](https://open.dingtalk.com/document/orgapp/stream)、[机器人发送消息](https://open.dingtalk.com/document/orgapp/chatbots-send-one-on-one-chat-messages-in-batches)。
