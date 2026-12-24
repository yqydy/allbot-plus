# `bilibili` L4 真机验证步骤

> 状态：`bilibili` 已于 2026-11-14 完成 **L4**（真实账号「测试账号」扫码登录，UID 350000001 入站 → AllBot 出站），复用 [bili-cli](https://github.com/kukemc/bili-cli)（MIT）。本 runbook 保留为复现/复核步骤。
> 本 runbook 用于接真实 B 站账号完成 L4。
> 风险：非官方 Web IM，账号风控与合规风险高；建议使用小号，低频使用。

## 1. 安装与登录

需要 Python 3.10+：

```bash
uv tool install bili-agent
bili auth login
bili auth status --wait 120
```

用 B 站 App 扫码确认。可选设置主人：

```bash
bili owner set <你的UID>
```

先单独验证 bili-cli 能收发：

```bash
bili dm list --unread
bili dm send <对方UID> "bili-cli 自测"
```

> 如果 `bili dm send` 提示“对方没有给你发过私信，也不是互关好友”，先让对方给你发一条，或临时加 `--allow-new`（高风险）。

## 2. 配置 AllBot

`allbot.config.json`：

```json
{
  "bilibili": {
    "binPath": "bili",
    "accounts": [
      {
        "id": "bilibili-main",
        "pollSeconds": 20,
        "backlog": false,
        "markRead": true,
        "includeSelf": false,
        "allowNew": false
      }
    ]
  },
  "storage": { "path": "./allbot.db" }
}
```

## 3. 启动

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

`doctor` 应显示 `bilibili` 为 `implemented`。打开 <http://127.0.0.1:8788/> 完成初始化/登录后进收件箱。

## 4. 入站验证

1. 用另一个 B 站账号给被测账号发：`B站接入测试`。
2. 收件箱应出现会话，渠道为 `bilibili`，文本正确。
3. 再发一张图片，收件箱应渲染。
4. 分享视频/通知卡片应显示为 `custom` 或 fallbackText。

## 5. 出站验证

在收件箱回复：

```text
收到，B站接入测试成功
```

或 CLI：

```bash
node packages/cli/index.js send bilibili bilibili-main dm <对方UID> "收到，B站接入测试成功" --config ./allbot.config.json
```

1. 平台私信历史应出现 AllBot 发出的消息。
2. 对方账号应收到。
3. 出站状态应为 `submitted`，并记录 bili-cli 返回的 `msg_key`（有返回时）。

## 6. 留证

在 `output/artifacts/<YYYYMMDD-HHmmss>-bilibili-l4/` 放：

- `summary.md`：入站文本/图片、出站回复、`msg_key`、对方确认。
- 收件箱与 B 站私信历史截图（脱敏）。
- `serve` 日志副本（脱敏；不能含 Cookie / SESSDATA）。

然后把 `docs/verification.md` 的 `bilibili` 记录为 **L4**，并同步：

- `docs/channel-matrix.md` 状态改为「✅ 已实现（L4）」；
- `docs/channel-task-progress.md` 进度改为 `■■■■■■ 6/6`、状态「✅ 真机可用」，看板 G5 +1；
- `README.md` 渠道口径；
- `packages/planned/tests/channel-task-progress.test.mjs` 会校验三处一致。

## 7. 常见问题

| 现象 | 处理 |
|---|---|
| `找不到 bili 命令` | `uv tool install bili-agent`，确认 `bili --help` |
| `not_logged_in` / `auth_expired` | `bili auth login` 重新扫码 |
| `risk_control` / `captcha_required` | 停止调用，按 bili-cli hint 在浏览器完成验证 |
| `rate_limited` | 等待提示秒数（私信默认 10 秒/次、20 次/小时） |
| 收不到消息 | 确认对方发的是私信；`bili dm list --unread` 能否看到；推送连不上可设 `noPush: true` |
| 发送成功但平台没显示 | 可能是风控/审核；记录 `msg_key` 与时间，按 unknown 处理，不要自动重发 |
| 500 字上限 | bili-cli 限制；不要拆成多条连发，精简后再发 |

## 8. 风险提醒

- 官方开放平台没有私信能力；本实现随时可能因平台改字段/加签而失效。
- `bilibili-API-collect` 已因律师函关停；不要传播接口文档，不要用于批量骚扰/营销。
- 账号可能被限制私信或封禁；建议小号、低频、只做自用聚合。
- bili-cli 默认只能发给主人、给你发过私信的人、互关好友；`allowNew: true` 会绕过这个保护，慎用。
