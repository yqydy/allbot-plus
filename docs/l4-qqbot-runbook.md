# QQ 官方机器人（`qqbot`）真机接入与 L4 验收

> 实现方式：**纯官方协议实现**，直接调用 QQ 开放平台 OpenAPI 与 WebSocket/Webhook，不引入第三方 SDK、不复制任何三方代码。
> 参考文档（官方）：[API v2 入口](https://bot.q.qq.com/wiki/develop/api-v2/)、[消息收发概述](https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/overview.html)、[Webhook 签名](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/interface-framework/sign.html)、[变更记录](https://bot.q.qq.com/wiki/develop/api-v2/changelog.html)。
> 官方 SDK 仅作对照参考，本项目不依赖：`tencent-connect/botpy`、`tencent-connect/botgo`、`tencent-connect/qqbot-nodejs`。

---

## 1. 准备

1. 在 [QQ 开放平台](https://q.qq.com/) 创建机器人，拿到 `AppID` 与 `AppSecret`。
2. 按使用场景订阅事件：
   - 群聊 @ 机器人：`GROUP_AT_MESSAGE_CREATE`，intent `1<<25`（33554432）。
   - 单聊：`C2C_MESSAGE_CREATE`，intent `1<<25`。
   - QQ 频道：`AT_MESSAGE_CREATE`（`1<<30`）、`DIRECT_MESSAGE_CREATE`（`1<<12`）。
3. 群机器人需要把机器人拉进群；群聊只推送 @ 机器人的消息。
4. 2026-08-10 起生产域名统一为 `https://api.bot.qq.com`；沙箱仍用 `https://sandbox.api.sgroup.qq.com`。

## 2. 配置

复制示例配置后只保留 `qqbot` 段：

```bash
cp allbot.config.example.json allbot.config.json
```

最小 WebSocket 配置（不需要公网回调）：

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

Webhook 配置（官方推荐、需要公网 HTTPS）：

```json
{
  "qqbot": {
    "accounts": [
      {
        "id": "qqbot-main",
        "appId": "你的 AppID",
        "appSecret": "你的 AppSecret",
        "botSecret": "开放平台 Webhook 验签密钥",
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

- `botSecret` 缺省时回退用 `appSecret` 做 Ed25519 验签。回调地址端口只允许 `80/443/8080/8443`，本机端口通过反向代理/tunnel 暴露。
- 回调地址填 `https://<你的域名>/qqbot`；平台会先发 `op=13` 校验，AllBot 返回 `plain_token + signature`。
- `paths` 可覆盖四种发送端点：`group`、`c2c`、`guildChannel`、`guildDm`。
- `allowActive` 默认 `false`：群/C2C 没有被动上下文时直接拒绝发送。只有确认账号有主动消息额度时才设为 `true`。

## 3. 启动与冒烟

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

浏览器打开 `http://127.0.0.1:8788/`，登录后：

1. 在 QQ 群里 @ 机器人发送一条消息，或在 QQ 单聊里给它发消息。
2. 收件箱应出现该会话，消息带发送者 openid 与文本；附件（官方群事件 `attachments[]`）转成 AMS 媒体段。
3. 在页面回复：
   - 群聊 5 分钟内、单聊 60 分钟内，AllBot 自动带入站 `msg_id` 与递增的 `msg_seq`。
   - 超过窗口或没有入站上下文时，页面/队列会显示「只能被动回复」，不会静默改发主动消息。

CLI 冒烟：

```bash
node packages/cli/index.js listen --jsonl --config ./allbot.config.json --db ./temp/qqbot.db
# 另开终端，先让机器人收到一条消息，再入队：
node packages/cli/index.js send qqbot qqbot-main group <group_openid> "收到" --db ./temp/qqbot.db
```

## 4. 验收清单（L4）

- [ ] 群 @ 机器人收到一条真实消息，页面显示发送者与文本。
- [ ] 在 5 分钟窗口内从页面回复，QQ 群收到。
- [ ] 单聊收到一条真实消息，60 分钟窗口内回复成功。
- [ ] 同一条消息连续回复两次，`msg_seq` 递增且第二次不被平台判重。
- [ ] 无被动上下文时发送返回明确错误，不产生主动消息。
- [ ] Webhook 模式完成 `op=13` 校验，正常事件返回 `{ "op": 12, "d": 0 }`。
- [ ] 截图与日志存到 `output/artifacts/<YYYYMMDD-HHmmss>-qqbot-l4/`，并更新 [verification.md](verification.md) 的 `qqbot` 行到 **L4**。

## 5. 已知限制

- 群/C2C 不能主动发起消息；只有被动回复窗口内的发送可用。
- 富媒体上传接口只接受公网 URL；本地附件（uploadId）暂不能直接发到 QQ。
- 频道只支持图片 URL 出站；文件出站官方未开放。
- 群/C2C 的附件接收以官方 2026 字段表为准；旧文档曾写「群聊接收为 -」，若真机收不到附件，以真机结果为准并记录到台账。
- `msg_seq` 与被动上下文保存在进程内；进程重启后，窗口内未过期的消息需要重新收到一条入站消息才能继续被动回复。

## 6. 本次 L4 结果

- 时间：2026-11-13 18:19–18:20（+08:00）
- 环境：生产 `https://api.bot.qq.com`，`transport: websocket`，`intents: 33554432`
- 入站：真实单聊「您好」，`C2C_MESSAGE_CREATE`
- 出站：自动回复「收到：您好」，QQ 返回平台消息 ID
- 群聊：真实群 @「您好」，`GROUP_AT_MESSAGE_CREATE`；自动回复走 `/v2/groups/{group_openid}/messages`，QQ 返回平台消息 ID
- 证据：[output/artifacts/20261113-182045-qqbot-l4/verification.md](../output/artifacts/20261113-182045-qqbot-l4/verification.md)
- 说明：首次自动回复暴露了“被动上下文写入晚于监听器”的顺序 bug；已修复并新增单测，随后单聊与群聊真机自动回复均通过。Webhook 模式与媒体出站本次未做真机验证。
