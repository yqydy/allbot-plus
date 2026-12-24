# 微博个人机器人 `weibo` L4 真机验证 Runbook

> 目标：用真实凭证完成「所有者账号 → @微博龙虾助手 → AllBot 入库 → AllBot 回复 → 所有者收到」的 L4 验证。
> 当前状态：**L4 已完成（2026-11-16）**；证据 [20261116-071758-weibo-l4](../output/artifacts/20261116-071758-weibo-l4/summary.md)。
> **范围限制：官方 Open IM 只转发所有者本人与 @微博龙虾助手 的会话，不接收第三方用户私信。**
> 协议与限制见 [research/weibo-open-im.md](research/weibo-open-im.md)；接入配置见 [channel-setup/weibo.md](channel-setup/weibo.md)。

## 0. 前置条件

| 项 | 要求 |
|---|---|
| 微博账号 A | 用来私信 **@微博龙虾助手** 并获取凭证的账号；AllBot 接收的是该账号与龙虾助手的会话 |
| `appId` / `appSecret` | 用账号 A 私信 @微博龙虾助手，发送「连接龙虾」，按回复取得 |
| Node | ≥ 22.18；无需安装第三方依赖 |
| 网络 | 能访问 `https://open-im.api.weibo.com` 与 `wss://open-im.api.weibo.com` |

> 不需要第二个微博账号；实测另一个账号发给龙虾助手或账号 A 的私信不会到达 AllBot。

> 不要把 `appSecret` 贴到聊天、截图或文档；只写进 `allbot.config.json`（已 gitignore）。

## 1. 填充配置

在 `allbot.config.json` 增加：

```json
{
  "weibo": {
    "accounts": [{
      "id": "weibo-main",
      "appId": "<你的 appId>",
      "appSecret": "<你的 appSecret>",
      "tokenUrl": "https://open-im.api.weibo.com/open/auth/ws_token",
      "wsUrl": "wss://open-im.api.weibo.com/ws/stream"
    }]
  }
}
```

只检查是否填好（不输出密钥）：

```bash
node -e "const c=require('./allbot.config.json');const a=c.weibo?.accounts?.[0];console.log({hasWeibo:!!c.weibo,appIdLength:a?.appId?.length??0,appSecretLength:a?.appSecret?.length??0})"
```

## 2. 端点预检

用占位凭证确认网络与请求格式；预期返回 `HTTP 200` 且 `code:40003 invalid credentials`：

```bash
curl -sS -m 20 -X POST https://open-im.api.weibo.com/open/auth/ws_token \
  -H 'content-type: application/json' \
  -d '{"app_id":"probe","app_secret":"probe"}'
```

若返回 `code:0`，说明占位凭证意外可用；不要继续，先核对配置。

## 3. 启动

CLI 观察模式（推荐 L4 取证）：

```bash
node packages/cli/index.js listen --jsonl --config ./allbot.config.json --db ./allbot.db
```

或 Web 收件箱：

```bash
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

启动日志/终端应看到微博连接建立；不需要公网回调或隧道。

## 4. 真实收发步骤

1. 用账号 A 在微博私信 **@微博龙虾助手** 发一条消息，例如「您好」。
2. 确认 AllBot 出现该会话，方向为入站，文本完整；`sessionId` 是账号 A 的 uid。
3. 在 Web 收件箱或 CLI 回复「收到，微博 L4 测试成功」。
4. 在账号 A 的 **@微博龙虾助手** 会话里确认收到回复。
5. 记录时间、账号 A 的 uid（不要记录密码/Cookie）和平台消息 ID（如可用）。

> 2026-11-16 实测：入站「您好」`5310000000000003`，回复 Outbox `submitted`，用户确认收到。

## 5. 证据归档

- 截图：`output/screenshots/<YYYYMMDD-HHmmss>-weibo-l4/`（账号 B 发件、账号 A 收件、回复、账号 B 收到）。
- 日志：`logs/20261116-weibo-l4.log`（只保留脱敏后的连接与收发记录）。
- 机器可读摘要：`output/artifacts/<YYYYMMDD-HHmmss>-weibo-l4/summary.md`，至少包含：
  - `appId` 后四位（不要完整值）；
  - 账号 B UID；
  - 入站文本与时间；
  - 出站文本与时间；
  - 是否收到对方确认。

## 6. 更新台账

L4 已通过（2026-11-16），**同一提交**更新：

- `docs/verification.md`：`weibo` 从 L3 改为 **L4**，证据链接指向 `output/artifacts/<批次>/`。
- `docs/channel-matrix.md`：状态从「代码就绪」改为「✅ 已实现（L4）」，说明列补真实收发结论。
- `docs/channel-task-progress.md`：weibo 行 `■■■■■■` 6/6、状态 ✅ 真机可用，维护记录补一条。
- `README.md` / `docs/handoff-current-state.md`：L4 数量与实测测试数同步。
- 运行 `node --test --test-force-exit`，确认 `packages/planned/tests/channel-task-progress.test.mjs` 通过。

## 7. 故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| `HTTP 401/403` 或 `code:40003` | `appId`/`appSecret` 错误、被重置或含空格 | 重新私信龙虾助手获取；检查 JSON 中无多余空格 |
| WS 连接反复关闭 `4002` | token 失效 | 代码会自动清缓存重取；持续出现时核对凭证是否被重置 |
| 连接成功但收不到消息 | 消息不是从账号 A 发给 @微博龙虾助手；其他用户私信不会被转发 | 用账号 A 私信 @微博龙虾助手 再试；好友私信请改用 `weibo_web`，见 [channel-setup/weibo-web.md](channel-setup/weibo-web.md) |
| 发出后账号 A 没收到 | 官方无发送 ACK，平台可能未投递 | 查看 @微博龙虾助手 会话历史；降低发送频率后重试 |
| 图片/文件入站显示 `unsupported` | 入站媒体是 base64，当前不落盘 | 已知限制；需要预览时再补 media 层 |
| 出现 `40003` 但配置看起来正确 | 凭证绑定到了另一个微博账号 | 确认拿到凭证的账号就是 AllBot 绑定的账号 A |
