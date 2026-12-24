# `weibo`：微博个人机器人接入配置

> 状态：✅ **L4 真机可用（范围受限）**：2026-11-16 用真实凭证完成入站与出站。
> 方式：**official** · 微博官方 Open IM WebSocket（`open-im.api.weibo.com`）。
> **范围限制：只转发所有者本人与 @微博龙虾助手 的会话，不接收第三方用户私信。**
> 不需要公网回调、域名或反向代理；凭证由微博私信分配。

## 1. 要准备什么

| 项 | 说明 |
|---|---|
| 微博账号 | 用来私信 @微博龙虾助手 并获取凭证的账号；AllBot 接收的是该账号与龙虾助手的会话，**不是其他用户发来的私信** |
| `appId` | 微博私信 **@微博龙虾助手** 发送「连接龙虾」后，按回复内容取得 |
| `appSecret` | 同上；与 `appId` 成对，**不要提交到仓库或贴到聊天** |
| Node | ≥ 22.18；无需安装第三方依赖 |

凭证示例（值必须替换成你自己的）：

```text
appId:     1234567890
appSecret: ********************************
```

> 如果龙虾助手没有返回凭证，说明该微博账号当前没有 Open IM 接入资格。当前实现已通过 L4，但只覆盖所有者本人 ↔ @微博龙虾助手 的会话；好友/互关私信请使用独立渠道 [`weibo_web`](weibo-web.md)（PC 网页版 Cookie，L4；真实好友入站 + 出站已通过），官方企业/高级权限方案仍可另评。

## 2. 填到哪

在 `allbot.config.json` 增加 `weibo` 段：

```json
{
  "weibo": {
    "accounts": [
      {
        "id": "weibo-main",
        "appId": "<你的 appId>",
        "appSecret": "<你的 appSecret>",
        "tokenUrl": "https://open-im.api.weibo.com/open/auth/ws_token",
        "wsUrl": "wss://open-im.api.weibo.com/ws/stream"
      }
    ]
  }
}
```

- `id` 是 AllBot 内部账号 ID，可自定义；页面与 CLI 用它定位账号。
- `tokenUrl` / `wsUrl` 一般不用改；仅联调或代理时才覆盖。
- 真实配置写入 `allbot.config.json`（已 gitignore）。`allbot.config.example.json` 只保留空值契约。
- 页面「重新登录」时 AppID / AppSecret 可留空，沿用已保存值；首次绑定必须填写这两个字段。tokenUrl / wsUrl 未暴露为表单字段，默认走官方端点。

## 3. 启动与验证

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

浏览器打开 `http://127.0.0.1:8788/`，登录后进入收件箱。

验证步骤（2026-11-16 已实测）：

1. 用绑定账号在微博私信 **@微博龙虾助手** 发一条消息（例如「您好」）。不是发给自己的账号，也不是其他用户私信。
2. AllBot 收件箱出现该会话，`sessionId` 是所有者 uid，方向为入站。
3. 在页面或 CLI 回复「收到，微博 L4 测试成功」。
4. 在 **@微博龙虾助手** 会话里能看到回复。
5. 记录证据到 `output/artifacts/<批次>/`，并把 [verification.md](../verification.md) 的 `weibo` 改为 L4。

> 实测结论：另一个微博号发给龙虾助手或所有者个人账号的私信**没有**到达 AllBot；官方 Open IM 只转发所有者本人的会话。

## 4. 能力与限制

| 能力 | 当前支持 |
|---|---|
| 会话范围 | 仅所有者本人 ↔ @微博龙虾助手；**不接收第三方用户私信** |
| 私聊文本 | ✅ 入站 + 出站 |
| 私聊图片 | 出站 ✅（base64，≤10 MB）；入站转 `unsupported`，不落盘 |
| 私聊文件 | 出站 ✅（base64，≤5 MB）；入站转 `unsupported`，不落盘 |
| 群聊 | ✗ 微博私信只有单聊 |
| 长文本 | 按 2000 字符自动分块，同一 `messageId` + 递增 `chunkId` |
| 发送回执 | ✗ 参考实现没有发送端 ACK；写出成功不等于平台已投递 |
| 撤回 / 已读 | ✗ 当前未接入 |
| 公网回调 | 不需要，长连接主动连出 |

平台限制与未核实项见 [research/weibo-open-im.md](../research/weibo-open-im.md)。

## 5. 故障排查

| 现象 | 可能原因 | 处理 |
|---|---|---|
| 启动即报「微博 Open IM 缺少 appId / appSecret」 | 配置为空或字段名写错 | 检查 `weibo.accounts[0].appId/appSecret` |
| `微博 token 请求失败：HTTP 401/403` | 凭证错误或已重置 | 重新私信龙虾助手获取，确认没有多余空格 |
| 长连接反复断开，关闭码 `4002` | token 失效 | 代码会自动清缓存并重取；若持续出现，检查凭证是否被重置 |
| 能连上但收不到消息 | 消息不是从所有者账号发给 @微博龙虾助手；其他用户私信不会被转发 | 用绑定账号私信 @微博龙虾助手 再试；好友私信请改用 [`weibo_web`](weibo-web.md) |
| 发出后对方没收到 | 无发送 ACK，平台可能未投递 | 查看微博私信历史；必要时降低发送频率后重试 |
| 图片/文件入站显示 `unsupported` | 入站媒体是 base64，当前不落盘 | 已知限制；需要预览时再补 media 层 |

## 6. 官方与实现来源

- 微博开放平台 · 智能助手玩法指南：<https://open.weibo.com/wiki/智能助手玩法指南>
- 微博开放平台 · 微博龙虾助手：<https://open.weibo.com/wiki/index.php?title=微博龙虾助手>
- Open IM token 端点：`https://open-im.api.weibo.com/open/auth/ws_token`
- Open IM WebSocket：`wss://open-im.api.weibo.com/ws/stream`
- 协议取证与参考实现（MIT / 仅借协议）：[research/weibo-open-im.md](../research/weibo-open-im.md)
- 实现：`packages/provider-weibo/`；契约测试：`packages/provider-weibo/tests/provider-weibo.test.mjs`
- L4 真机步骤与取证清单：[l4-weibo-runbook.md](../l4-weibo-runbook.md)
- 2026-11-16 L4 证据：入站「您好」`5310000000000003` → 回复「收到，微博 L4 测试成功」，用户确认收到；[summary](../output/artifacts/20261116-071758-weibo-l4/summary.md)

> 本渠道不复制任何三方代码，也不依赖 catbus。catbus 0.3.0 的微博 `msg` 仍未实现。
