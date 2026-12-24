# `kook`：KOOK 机器人创建与配置

> 状态：✅ L4 真机（2026-12-10，真实入站 + 出站，证据 [summary](../../output/artifacts/20261210-111500-kook-l4/summary.md)）。接入方式：KOOK 官方 HTTP API v3 + WebSocket 网关（主动连出，不需要公网回调）。
> 协议取证：[research/kook-protocol.md](../research/kook-protocol.md)
> 控制台内路径：**帮助中心 → 渠道绑定指南 → KOOK → 「读取图文绑定指南」**（`/app/accounts/:accountId/console/help/channels?channel=kook&read=1`）；图文数据定义在 `unified-console/adapter/src/channels/catalog.mjs` 的 `guide` 字段，截图位于 `unified-console/ui/public/channel-guides/kook/`（已裁剪并脱敏）。

---

## 1. 要创建什么

一个 **KOOK 机器人**，拿到 **Bot Token**。

- 机器人通过 WebSocket 网关接收消息，不需要公网 HTTPS 回调。
- 机器人只能收到已加入服务器的频道消息，以及用户主动发起的私聊。

## 2. 平台侧在哪里配置

登录 <https://developer.kookapp.cn/>（KOOK 开发者中心）：

| 配置项 | 平台位置 | 说明 |
|---|---|---|
| Bot Token | 应用 → 机器人（连接模式保持 websocket） | 点击 Token 右侧「复制」，填到 `token` |
| 消息事件 | 机器人 → 消息过滤 | 保持「频道消息相关事件」「私聊消息相关事件」勾选，否则收不到消息 |
| 权限 | 机器人 → 邀请链接 → 角色权限设置 | 至少勾选「查看文字、语音频道」和「发布消息」 |
| 邀请链接 | 机器人 → 邀请链接 | 复制链接并在浏览器打开，把机器人加入你的服务器 |

## 3. AllBot 配置

```json
{
  "kook": {
    "accounts": [
      {
        "id": "kook-main",
        "token": "你的 Bot Token",
        "baseUrl": "https://www.kookapp.cn"
      }
    ]
  }
}
```

- `baseUrl` 默认 `https://www.kookapp.cn`，只有私有化部署才需要改。
- 页面「重新登录」时，已有 Token **可以留空沿用已保存值**；首次绑定必须填写。

## 4. 启动与验证

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

1. 用真实 KOOK 账号私聊机器人发一条文字；收件箱出现会话。
2. 页面回复，KOOK 收到。
3. 在机器人已加入的频道里发一条消息，页面收到并回复成功。

## 5. 限制与坑

- **不需要公网回调**：AllBot 主动连 KOOK WebSocket 网关。
- **配额**：每个开发者账号下所有机器人每天 10,000 条消息，北京时间中午 12:00 重置；发送失败不计入。
- **文本上限**：单条消息 8000 字符；AllBot 会自动分块发送。
- **私聊标识**：KOOK 私聊事件的 `target_id` 是接收方（通常是机器人），回复时使用发送者 `author_id`；AllBot 已按此处理。
- **媒体**：入站图片/视频/文件/音频使用平台 URL；出站目前只支持图片（先 `asset/create` 上传，再按 URL 发送），其他媒体与 `link` 段返回 `UNSUPPORTED_SEGMENT`，不做静默降级。
- **@ 出站**：`mention` / `mention_all` 编码为 KMarkdown `(met)/(rol)/(chn)/(met)all`；Web 输入框目前没有 @ 选择器，需由 AMS API 或跨渠道转发触发。
- **消息过滤**：系统消息（type 255）与其他机器人消息会被跳过，避免机器人互回；如果确实需要处理其他机器人消息，需要另立需求。
- **@ 显示**：KMarkdown 的用户 @ 映射为 AMS mention，角色 @ 显示为 `@角色名`，@全体 映射为 mention_all。
- **@ 选择器**：群聊输入框有 @ 按钮，读取服务器成员、角色、`@全体`、`@在线`；私聊不显示。
- **自身回显**：KOOK 会把机器人自己发出的消息再推送一次；AllBot 会按平台 `msg_id` 与本地出站合并，不会出现两条。
- **断线**：当前重连会重新获取网关，不做 resume；断线期间的消息可能丢失。后续可按官方 `resume=1&sn=...&session_id=...` 补齐。
- **机器人消息必须过滤**：官方明确提示两个机器人可能互相回复导致封号；AllBot 已默认过滤。
