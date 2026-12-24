# `qqbot` — QQ 官方机器人

> 状态：✅ L4（2026-11-13 生产环境单聊 + 群 @ 真机往返）
> 方式：official ｜ 风险：none ｜ 配置段：`qqbot`
> 完整步骤：[l4-qqbot-runbook.md](../l4-qqbot-runbook.md)

## 1. 创建什么

在 QQ 开放平台创建一个**机器人应用**，拿到 `AppID` / `AppSecret`。群聊机器人还需要把机器人拉进 QQ 群，并在开放平台配置群 @ 消息事件。

## 2. 在哪里创建

1. 打开 [QQ 开放平台](https://q.qq.com/)，用 QQ 登录。
2. 进入「机器人 / 应用管理」→ 创建机器人。
3. 「开发设置 / 开发管理」拿：
   - `AppID`
   - `AppSecret`（只显示一次，保存好）
4. 「功能配置 / 事件订阅」勾选：
   - 群 @ 消息 `GROUP_AT_MESSAGE_CREATE`
   - 单聊消息 `C2C_MESSAGE_CREATE`
   - 如需频道：`AT_MESSAGE_CREATE` / `DIRECT_MESSAGE_CREATE`
5. 「沙箱配置」添加测试群和测试成员；把机器人拉进群。
6. 仅 Webhook 模式才需要：开发设置 → 回调/Webhook 配置，填 `https://<域名>/qqbot`，拿 `botSecret`。

## 3. 配置

```json
{
  "qqbot": {
    "accounts": [{
      "id": "qqbot-main",
      "appId": "你的 AppID",
      "appSecret": "你的 AppSecret",
      "botSecret": "",
      "sandbox": false,
      "transport": "websocket",
      "allowActive": false,
      "intents": 33554432,
      "port": 0,
      "path": "/qqbot"
    }]
  }
}
```

| 字段 | 说明 |
|---|---|
| `sandbox` | 测试环境填 `true`；真实群/单聊填 `false`（本次 L4 用生产） |
| `transport` | `websocket` 不需要公网；`webhook` 需要公网 HTTPS + `botSecret` |
| `intents` | 群/C2C 必填 `33554432`（`1<<25`）；频道另加 `1<<30` / `1<<12` |
| `allowActive` | 默认 `false`；群/C2C 无被动上下文时拒绝发送。确认有主动消息额度才改 `true` |
| `paths` | 一般不用填；需要覆盖端点时见 [runbook](../l4-qqbot-runbook.md) |

## 4. 启动

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

## 5. 注意

- 群/C2C 必须被动回复：C2C 60 分钟/4 次，群 5 分钟/5 次；频道不用 `msg_seq`。
- 富媒体上传只接受公网 URL；本地附件暂不能直接发。
- 服务域名：生产 `https://api.bot.qq.com`，沙箱 `https://sandbox.api.sgroup.qq.com`。
- 官方文档：[API v2](https://bot.q.qq.com/wiki/develop/api-v2/)、[消息收发](https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/overview.html)、[Webhook 签名](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/interface-framework/sign.html)。
