# `feishu`：飞书自建应用创建与配置

> 状态：✅ L4 真机。接入方式：飞书企业自建应用；长连接（推荐）或事件订阅 v2 Webhook。
> 详细手册：[l4-feishu-runbook.md](../l4-feishu-runbook.md)
> 2026-11-14 已完成真实 Web 收件箱往返：私聊「您好」入站 → 页面回复「你也好」→ 平台返回 `message_id`；证据见 [L4 summary](../../output/artifacts/20261114-100331-feishu-l4/summary.md)。

---

## 1. 要创建什么

一个**企业自建应用**，并开启机器人能力。

- 飞书个人版不能创建企业自建应用；需要企业租户。
- 长连接只支持企业自建应用，且每个应用最多 50 条连接。

## 2. 平台侧在哪里配置

登录 <https://open.feishu.cn/>：

| 配置项 | 平台位置 | 说明 |
|---|---|---|
| App ID / App Secret | 应用 → 凭证与基础信息 | 填到 `appId` / `appSecret` |
| 机器人能力 | 应用 → 添加应用能力 → 机器人 | 必须开启 |
| 权限 | 应用 → 权限管理 | 至少开：`im:message.p2p_msg`、`im:message.group_msg` / `im:message.group_at_msg`、`im:message` 或 `im:message:send_as_bot`；图片/文件按控制台提示勾选 IM 写权限 |
| 事件订阅方式 | 应用 → 事件与订阅 | 推荐「使用长连接接收事件」 |
| 事件 | 同上 | 添加 `im.message.receive_v1`（接收消息 v2.0） |
| 版本发布 / 可用范围 | 应用 → 版本管理与发布 | 发布后机器人才可用；群聊要把机器人拉进群 |
| Webhook 加密 Key / Verification Token | 事件订阅 → 加密策略 | 只有 Webhook 模式需要 |

> 长连接模式不需要公网回调、`encryptKey`、`verificationToken`。保存「长连接接收事件」时控制台要求 AllBot 已在线，所以**先启动 AllBot，再回控制台保存**。

## 3. AllBot 配置

### 长连接（推荐）

```json
{
  "feishu": {
    "accounts": [
      {
        "id": "feishu-main",
        "appId": "cli_xxxxxxxxxxxxxxxx",
        "appSecret": "飞书应用 App Secret",
        "mode": "ws"
      }
    ]
  }
}
```

### Webhook（可选）

```json
{
  "feishu": {
    "accounts": [
      {
        "id": "feishu-main",
        "appId": "cli_xxxxxxxxxxxxxxxx",
        "appSecret": "飞书应用 App Secret",
        "mode": "webhook",
        "encryptKey": "事件加密 Key",
        "verificationToken": "Verification Token",
        "port": 8791,
        "path": "/feishu"
      }
    ]
  }
}
```

- `mode` 可写 `ws`、`webhook`、`auto`；不写时代码按 `auto`：有 `port` 走 webhook，否则走 ws。
- Webhook 反向代理：`https://<你的域名>/feishu` → `http://127.0.0.1:8791/feishu`。

## 4. 启动与验证

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

1. 用飞书账号私聊机器人发一条文字；收件箱出现会话。
2. 页面回复，飞书收到。
3. 把机器人拉进群，群里 @ 机器人 发消息；页面显示群会话并回复成功。
4. 再测图片/文件；语音只支持 OPUS，视频只支持 MP4。

### 4.1 页面内绑定与重新登录

- **首次绑定**：页面表单要求填写 **AppID + AppSecret**，两项都必填；这是飞书换取 `tenant_access_token` 的强制凭据。
- **重新登录**：已有账号时两项字段变为可选，AppID 的 placeholder 显示当前值，AppSecret 显示「已保存，留空沿用」。**全部留空即可一键重新验证**；只填其中一项时，另一项沿用已保存值。
- 提交后由服务端写回 `allbot.config.json` 并热加载，provider 不直接写配置；AppSecret 不会回显或返回页面。
- 账号 id 不变时按 id upsert；新绑定会生成稳定 id，默认 `mode: "ws"`。

## 5. 限制与坑

- 事件必须 3 秒内 ACK，否则平台重投；AllBot 按 `message_id` 去重。
- 只收 `sender_type=user`，机器人/应用自己的消息会被过滤。
- `21001 Access denied due to platform policy`：常见于飞书个人版/豆包一键登录账号，不是密钥错误；换企业租户 + 手机号飞书账号创建应用。
- `230013`：用户不在应用可用范围；`230006`：机器人能力未开启或未发布。
- 群里 @ 没反应：检查是否只开了 `group_at_msg` 但没 @，或机器人不在群。
- 长连接频繁重连：检查网络与 App ID/Secret。

## 6. 官方文档

- 接收消息事件：<https://open.feishu.cn/document/server-docs/im-v1/message/events/receive>
- 发送消息：<https://open.feishu.cn/document/server-docs/im-v1/message/create>
- 回复消息：<https://open.feishu.cn/document/server-docs/im-v1/message/reply>
- 上传图片：<https://open.feishu.cn/document/server-docs/im-v1/image/create>
- 上传文件：<https://open.feishu.cn/document/server-docs/im-v1/file/create>
- 长连接接收事件：<https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/event-subscription-guide/long-connection-mode>
- 事件加密与签名：<https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/encrypt-key-encryption-configuration-case>
