# `dingtalk`：钉钉企业内部应用创建与配置

> 状态：✅ L4 真机。接入方式：钉钉开放平台 Stream 模式（主动连出，不需要公网回调）。
> 详细手册：[l4-dingtalk-runbook.md](../l4-dingtalk-runbook.md)

---

## 1. 要创建什么

一个**钉钉企业内部应用**，并添加机器人能力。

- 机器人接收方式必须选 **Stream 模式**，不是 HTTP 回调。
- 应用要发布上线；未上线可能拿不到 `senderStaffId`，单聊主动发送会失败。

## 2. 平台侧在哪里配置

登录 <https://open-dev.dingtalk.com/>（开放平台）：

| 配置项 | 平台位置 | 说明 |
|---|---|---|
| Client ID / Client Secret | 应用详情 → 凭证与基础信息 | 填到 `clientId` / `clientSecret` |
| 机器人能力 | 应用 → 添加应用能力 → 机器人 | 开启机器人 |
| 机器人接收方式 | 机器人配置 | 选 **Stream 模式** |
| 权限 | 应用 → 权限管理 | 开通消息接收/发送相关权限；成员接口需要 `qyapi_chat_manage`（当前 Web @ 选择器因平台 @ 语法待取证而关闭） |
| robotCode | 机器人配置 | 可选；不填时从入站消息里自动记住 |
| 发布上线 | 应用 → 版本管理与发布 | 必须发布 |

把机器人加到单聊或群聊；群里需要 **@ 机器人** 才会收到消息。Web 群聊输入框的 @ 选择器已开启：入站会按 `isInAtList`/`atUsers` 补出“@机器人”标记；出站 @ 使用 `sessionWebhook` 的 `at.atUserIds`，**只在收到消息后的回复窗口内有效**，没有 webhook 时主动发送会返回 `MENTION_REQUIRES_WEBHOOK`，不会静默退化成纯文本。成员接口 `sceneGroups/members/batchQuery` 已实现，需要 `qyapi_chat_manage`。

## 6.1 收不到消息 / 发不出去时先看这里

- **群聊只有 @机器人 的消息才会推送**。群里普通聊天不会进入 AllBot；确认消息里真的 @ 了机器人。
- 账号页的“在线”以 **Stream 连接** 为准：只拿到 access_token 但 Stream 断开时会显示“未知/Stream 未连接”，不是在线。
- 首次绑定后如果还没有收到过任何 @消息，`robotCode` 可能为空：此时只能回复本次入站携带的会话。收到第一条 @消息后会自动记住 `robotCode` 并写回配置，之后重启也能主动发群消息。
- 钉钉主动发送 API 不支持 @；只有在收到消息后的回复窗口内（`sessionWebhook` 未过期）才能 @ 成员或 @所有人。
- Stream 模式必须在钉钉开放平台把机器人接收方式设为 Stream，并给应用开通消息接收/发送权限；否则 WebSocket 可连上但平台不会推送消息。

## 3. AllBot 配置

```json
{
  "dingtalk": {
    "accounts": [
      {
        "id": "dingtalk-main",
        "clientId": "你的 Client ID",
        "clientSecret": "你的 Client Secret",
        "robotCode": ""
      }
    ]
  }
}
```

- `robotCode` 可不填；填了之后重启也能主动发群消息。
- `apiBase` 只在企业内网/代理环境需要覆盖，默认 `https://api.dingtalk.com`。
- 页面「重新登录」时，已有的 Client ID / Client Secret **可以留空沿用已保存值**；只有轮换密钥时才需要重填。首次绑定仍必须填写这两项，`robotCode` 始终可选。

## 4. 启动与验证

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

1. 用真实钉钉账号给机器人发一条文字；收件箱出现会话。
2. 页面回复，钉钉收到。
3. 群里 @ 机器人 发消息，页面收到并回复成功。

## 5. 限制与坑

- Stream 连接不需要公网回调；但应用必须已发布、机器人接收方式必须是 Stream。
- 被动回复走消息体里的 `sessionWebhook`，约 1.5 小时过期；实现会在过期/缺失时改走 OpenAPI。
- 单聊主动发送需要 `senderStaffId`；应用未发布可能没有。
- 图片只支持公网 URL；本地附件（uploadId）不能直接发。
- 视频/语音/文件出站当前不支持，会明确返回 `UNSUPPORTED_CAPABILITY`。
- `invalidClientIdOrSecret`：凭据错误或应用未开通机器人；4xx 会停止重连，修正后重启。
- `send too fast` / `flowControlledStaffIdList`：限流，可退避重试。

## 6. 官方文档

- Stream 协议：<https://open-dingtalk.github.io/developerpedia/docs/learn/stream/protocol/>
- 机器人消息类型：<https://open-dingtalk.github.io/developerpedia/docs/learn/bot/message/>
- 机器人回复/发送：<https://open-dingtalk.github.io/developerpedia/docs/learn/bot/appbot/reply/>
- 官方 Node SDK（仅行为对照，未复制）：<https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs>
