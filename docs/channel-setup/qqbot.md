# QQ 官方机器人（`qqbot`）接入配置

> 状态：✅ L4 真机。实现方式：QQ 开放平台官方 OpenAPI + WebSocket/Webhook，零第三方运行时依赖。
> 详细跑通记录：[l4-qqbot-runbook.md](../l4-qqbot-runbook.md)。

## 1. 要创建什么

一个 **QQ 官方机器人应用**，并把它加到要测试的群或单聊里。

## 2. 在哪创建（控制台 → 帮助中心 → 渠道绑定指南）

控制台内路径：**帮助中心 → 渠道绑定指南 → QQ 官方机器人 → 「读取图文绑定指南」**；指南不在渠道卡片内直接展开，而是点击后以阅读弹窗打开。绑定抽屉里的「读取图文绑定指南」入口会自动打开该弹窗（`/app/accounts/:accountId/console/help/channels?channel=qqbot&read=1`）。图文数据定义在 `unified-console/adapter/src/channels/catalog.mjs` 的 `guide` 字段，截图位于 `unified-console/ui/public/channel-guides/qqbot/`（已裁剪并脱敏）。

1. 打开 **Sky智能客服 → 渠道账号 → QQ 官方机器人**，点击「绑定账号」，再点击抽屉里的「打开 QQ 开放平台」。
2. 用要创建机器人的 QQ 账号**扫码登录** QQ 开放平台。
3. 登录后点击左侧或首页的「机器人」入口。
4. 在「我的机器人」页点击「去创建或管理我的 QQ 机器人」，填写头像、昵称和简介并点击「创建机器人」；创建完成后点击「稍后接入」。
5. 在机器人列表中点击刚创建好的机器人，进入左侧「开发设置」。
6. 复制 **AppID**，生成或复制 **AppSecret**，回到 Sky智能客服的绑定抽屉填写这两项并点击「提交绑定」。

随后按场景订阅事件（平台侧配置）：

- 群聊 @ 机器人：`GROUP_AT_MESSAGE_CREATE`
- 单聊：`C2C_MESSAGE_CREATE`
- 频道：`AT_MESSAGE_CREATE` / `DIRECT_MESSAGE_CREATE`

群聊需要把机器人拉进群；群消息只在 @ 机器人时推送。

> Web 页面「重新登录」时 AppID / AppSecret / BotSecret 都可以留空，沿用本机已保存的凭据；只有首次绑定或更换应用时才需要重新填写。

## 3. 要拿到的值

| 配置字段 | 填什么 | 在哪 |
|---|---|---|
| `appId` | 机器人 AppID | QQ 开放平台 → 机器人 → 开发设置 |
| `appSecret` | 机器人 AppSecret | 同上 |
| `botSecret` | Webhook 验签密钥（可选，缺省回退 `appSecret`） | 开放平台 → Webhook 配置 |
| `sandbox` | 是否沙箱 | 开发/生产环境选择 |
| `intents` | 群/单聊用 `33554432`（`1<<25`）；频道另加 `1<<30` / `1<<12` | 按订阅事件填 |

## 4. AllBot 配置

WebSocket 模式（不需要公网回调，本次 L4 使用；官方推荐 Webhook，长期可迁移）：

```json
{
  "qqbot": {
    "accounts": [
      {
        "id": "qqbot-main",
        "appId": "你的 AppID",
        "appSecret": "你的 AppSecret",
        "sandbox": true,
        "transport": "websocket",
        "intents": 33554432
      }
    ]
  }
}
```

Webhook 模式（官方推荐，需要公网 HTTPS）：

```json
{
  "qqbot": {
    "accounts": [
      {
        "id": "qqbot-main",
        "appId": "你的 AppID",
        "appSecret": "你的 AppSecret",
        "botSecret": "Webhook 验签密钥",
        "sandbox": false,
        "transport": "webhook",
        "intents": 33554432,
        "port": 8794,
        "path": "/qqbot"
      }
    ]
  }
}
```

- Webhook 回调端口只允许 `80/443/8080/8443`，本机端口用反向代理/tunnel 暴露。
- 回调地址填 `https://<你的域名>/qqbot`。
- `allowActive` 默认 `false`；没有被动上下文时不会静默改发主动消息。
- 生产环境 `sandbox: false`，接口域名 `https://api.bot.qq.com`；测试环境才用沙箱 `https://sandbox.api.sgroup.qq.com`。

## 5. 启动与验证

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

1. 用真实 QQ 号私聊机器人，页面收件箱出现消息。
2. 页面回复，QQ 收到。
3. 群里 @ 机器人发消息，页面收到并能在群里回复。

## 6. 限制与常见错误

- 被动回复必须带 `msg_id` + 递增 `msg_seq`；C2C 60 分钟/4 次、群 5 分钟/5 次。
- 主动推送受限（官方 2026-07 文档仍列每日上限，2025-04-21 曾停止）；默认 `allowActive: false`。
- 富媒体先上传换 `file_info`；上传接口只接受公网 URL，本地附件（uploadId）发不出去。
- 群消息只在 @ 机器人时推送。
- Web 群聊 @ 选择器使用 `GET /v2/groups/{group_openid}/members`；该接口当前是内邀白名单，未授权返回 `11253` 时只显示 `@全体`。
- Web 出站 @ 使用文本 `<@member_openid>`。该语法尚未在真实群验证是否触发平台通知，下一轮 QQ 真机验证需确认；未通过前不把它当成可靠的 @ 能力。

## 7. 官方文档

- API v2：<https://bot.q.qq.com/wiki/develop/api-v2/>
- 消息收发：<https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/overview.html>
- Webhook 签名：<https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/interface-framework/sign.html>

## 8. 复用评估

官方 Node SDK [tencent-connect/qqbot-nodejs](https://github.com/tencent-connect/qqbot-nodejs)（MIT）覆盖 WS/Webhook，但会引入运行时依赖；当前 provider 已 L4 且保持零运行时依赖，**保留自研，官方 SDK 仅作字段/行为对照**。详见 [reuse-registry.md](../reuse-registry.md) §3。
