# `onebot` — QQ 真实号（OneBot 11）

> 状态：✅ L4（真实 QQ 小号收发）｜ 方式：protocol ｜ 风险：**high**（账号控制类，有封号风险）
> 配置段：`onebot` ｜ 完整步骤：[l4-onebot-runbook.md](../l4-onebot-runbook.md)

## 1. 创建什么

准备一个 **QQ 小号**，在本机进程外运行一个 OneBot 11 协议端（NapCat / Lagrange 等），用该小号扫码登录。AllBot 只通过 OneBot HTTP/WS 协议通信，不复制协议端代码。

## 2. 在哪里创建/登录

1. 注册/准备一个 QQ 小号。
2. 安装并启动 **NapCat**（自定义许可，只作为外部进程）或 **Lagrange.Core**（无 LICENSE，只作为外部进程）。
3. 用 QQ 小号扫码登录协议端。
4. 在协议端 WebUI「网络配置」添加：
   - **HTTP Server**：端口 `3000`（出站发消息）
   - **WebSocket Server**：端口 `3001`（入站收消息）
   - 如启用 access token，记下来；没有就留空。
5. 确认协议端已登录且两个端口在监听：

```bash
curl -s "http://127.0.0.1:3000/get_login_info"
```

## 3. 配置

```json
{
  "onebot": {
    "accounts": [{
      "id": "qq-main",
      "wsUrl": "ws://127.0.0.1:3001",
      "httpUrl": "http://127.0.0.1:3000",
      "accessToken": ""
    }]
  }
}
```

| 字段 | 说明 |
|---|---|
| `wsUrl` | 协议端正向 WebSocket，入站 |
| `httpUrl` | 协议端 HTTP API，出站 |
| `accessToken` | 协议端配置了 token 才填；只放本机配置 |

## 4. 启动与验证

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

用另一个 QQ 号私聊小号，或在群里 @ 小号；页面收件箱应出现消息。开启 `message_sent` 会收到自己发的消息，代码会按 `self_id` 标记，不要让它触发自动回复。

## 5. 注意

- 协议端属于账号控制类，可能触发风控/封号；建议只用小号。
- 不要复制 NapCat / Lagrange 源码；只做外部进程调用。
- OneBot 协议参考：[OneBot 11](https://github.com/botuniverse/onebot-11)。
