# 微博个人机器人 Open IM 取证（2026-11-14）

> 结论源提醒：本文是**协议证据**，不是渠道状态事实源。渠道状态见 [channel-matrix.md](../channel-matrix.md)，验证等级见 [verification.md](../verification.md)。
> 实现：`packages/provider-weibo/`；方式：微博官方 Open IM WebSocket；不引入第三方运行时依赖。

## 1. 结论

微博个人机器人现在有一条**官方 Open IM 长连接通道**：

- 凭证由微博官方向用户分配：在微博私信里联系 **@微博龙虾助手**，发送「连接龙虾」，按回复取得 `appId` / `appSecret`。
- `appId` + `appSecret` 调官方 token 接口换 `ws_token`，再连官方 WebSocket；主动连出，**不需要公网 IP、域名或回调地址**。
- 文本可收发；图片/文件出站走 base64 内联；入站图片/文件同样是 base64，但 AllBot 当前不落盘，降级为 `unsupported` 段。
- **范围限制（2026-11-16 实测）**：该通道只转发**所有者本人（凭证账号）与 @微博龙虾助手（uid 6808810981）**的会话；第三方用户发给龙虾助手或所有者个人账号的私信不会到达 AllBot。官方 Open IM 因此是「所有者 ↔ 助手」通道，不是通用私信收件箱。好友/互关私信另见独立渠道 `weibo_web` 与 [weibo-web-dm.md](weibo-web-dm.md)。
- catbus 当前（0.3.0）**不支持**微博私信：其平台文档把「私信」列为未实现，只有 `item` / `user` / `comment` / `media` 等能力。因此本渠道不走上游 catbus。

官方公开 wiki 没有给出帧级协议文档；端点与帧格式由**官方 OpenClaw 插件**与两个开源实现交叉核对。若微博调整协议，以官方插件和真实报文为准。

## 2. 端点与鉴权

| 项 | 值 |
|---|---|
| Token | `POST https://open-im.api.weibo.com/open/auth/ws_token` |
| WebSocket | `wss://open-im.api.weibo.com/ws/stream?app_id=<appId>&token=<ws_token>` |
| 请求头 | `content-type: application/json` |
| 凭证 | `appId` / `appSecret`（私信 @微博龙虾助手 获取） |

Token 请求：

```json
{ "app_id": "<appId>", "app_secret": "<appSecret>" }
```

Token 响应（字段名在不同实现里略有差异，以 `data.token` 为准）：

```json
{
  "code": 0,
  "message": "success",
  "data": { "uid": 1234567890, "token": "<64 字符左右>", "expire_in": 7200 }
}
```

- `data.token` 为空即失败。
- `data.expire_in` 单位为秒；官方插件在过期前 60 秒刷新。
- `data.uid` 是当前应用绑定的微博用户 ID；当前实现只记录，不用于过滤自发消息。
- WebSocket 关闭码 `4002` 表示 token 失效：清空缓存、重新取 token 再连。
- Token 接口返回 `401` / `403` 视为鉴权失败，不再重试；`408` / `425` / `429` / `5xx` 可重试。

## 3. WebSocket 帧

### 3.1 心跳

- 客户端每 30 秒发送 `{"type":"ping"}`。
- 服务端可能回裸字符串 `pong` 或 `{"type":"pong"}`，两者都忽略。
- 服务端可能主动发 `{"type":"ping"}`，客户端回 `{"type":"pong"}`。
- `{"type":"connected"}` 是连接建立通知，忽略。
- 参考实现用 40 秒 pong 超时判定死连接；当前实现用 `pongTimeoutMs`（默认 40 秒）关闭并重连。

### 3.2 入站消息

外层：

```json
{
  "type": "message",
  "payload": {
    "messageId": "m-1",
    "fromUserId": "u-1",
    "timestamp": 1750000000,
    "text": "纯文本兜底",
    "input": [
      {
        "type": "message",
        "role": "user",
        "content": [
          { "type": "input_text", "text": "看这个" },
          {
            "type": "input_image",
            "filename": "a.png",
            "source": { "type": "base64", "media_type": "image/png", "data": "..." }
          },
          {
            "type": "input_file",
            "filename": "b.pdf",
            "source": { "type": "base64", "media_type": "application/pdf", "data": "..." }
          }
        ]
      }
    ]
  }
}
```

- `messageId` 是平台消息 ID；缺失时 AllBot **拒收并计数**，不按规则合成 ID。
- `fromUserId` 是对方微博 UID；微博私信只有单聊，会话键就用它。
- `input` 存在时，`input_text` 优先于 `payload.text`；多个 `input_text` 以换行连接。
- `input_image` / `input_file` 的 `source.data` 是 base64；参考实现限制图片 10 MiB、文件 5 MiB。
- `timestamp` 在参考实现中按秒级 Unix 时间戳处理；当前实现兼容秒与毫秒。

### 3.3 出站消息

外层：

```json
{
  "type": "send_message",
  "payload": {
    "toUserId": "u-1",
    "text": "回复内容",
    "messageId": "msg_<毫秒时间戳>_<随机串>",
    "chunkId": 0,
    "done": true
  }
}
```

- 同一条消息的所有分块共用一个 `messageId`，`chunkId` 从 0 递增，最后一块 `done: true`。
- 文本按 2000 字符分块（`cc-connect` 的口径）；官方 OpenClaw 插件使用 4000 字符上限，二者不一致，当前实现取更保守的 2000。
- 分块之间建议间隔约 100ms，避免平台把连续帧当成同一条消息的重发。
- 媒体出站：

```json
{
  "type": "send_message",
  "payload": {
    "toUserId": "u-1",
    "text": "",
    "messageId": "img_<毫秒时间戳>_<随机串>",
    "chunkId": 0,
    "done": true,
    "input": [{
      "type": "message",
      "role": "assistant",
      "content": [{
        "type": "input_image",
        "filename": "a.png",
        "source": { "type": "base64", "media_type": "image/png", "data": "..." }
      }]
    }]
  }
}
```

- 文件把 `input_image` 换成 `input_file`，MIME 默认 `application/octet-stream`。
- 参考实现没有发送端 ACK：帧写出后即认为成功，平台侧是否投递没有确认。当前实现同样返回 `ok: true`，不伪造 `platformMessageId`；这是已知可靠性缺口。

## 4. 参考实现与许可

| 项目 | 许可 | 用途 |
|---|---|---|
| [微博开放平台 · 智能助手玩法指南](https://open.weibo.com/wiki/智能助手玩法指南) | 官方 wiki | 确认 @微博龙虾助手、`appId` / `appSecret`、Open IM 域名为官方能力 |
| [微博开放平台 · 微博龙虾助手](https://open.weibo.com/wiki/index.php?title=微博龙虾助手) | 官方 wiki | 确认「连接龙虾」获取凭证、插件配置 `channels.weibo.appId/appSecret` |
| [`@louxiu/weibo-openclaw-plugin`](https://www.npmjs.com/package/@louxiu/weibo-openclaw-plugin)（MIT） | MIT | 官方 wiki 指向 `@wecode-ai/weibo-openclaw-plugin`；本包为同一协议的 JS 实现，用于核对端点、心跳、出入站字段 |
| [kangjinshan/weibo-ai-bridge](https://github.com/kangjinshan/weibo-ai-bridge)（MIT） | MIT | 核对 token 请求/响应、`send_message` 帧、分块与重连；其 `platform/weibo/client.go`、`message.go` |
| [chenhg5/cc-connect](https://github.com/chenhg5/cc-connect) | 仓库未声明 LICENSE | **只借协议事实，不复制代码**；核对 2000 字符分块、图片/文件 `input` 帧、4002 语义 |
| [catbus · platforms/weibo.md](https://github.com/cv-cat/catbus/blob/master/.agents/skills/catbus/platforms/weibo.md) | MIT | 确认 catbus 微博 `msg` 未实现，排除 cli 路线 |

AllBot 未引入上述项目的运行时依赖，也没有复制其源码；只按协议自行实现 `packages/provider-weibo/`。

**复用评估结论（2026-11-14）**：官方没有独立的 Node SDK；官方 wiki 指向的 `@wecode-ai/weibo-openclaw-plugin` 是 OpenClaw 插件形态，依赖 `ws`/`zod`；`weibo-ai-bridge` 是 Go 程序，需要额外二进制；`cc-connect` 未声明 LICENSE；catbus 未实现微博 `msg`。因此保留零依赖自研客户端，登记见 [reuse-registry.md](../reuse-registry.md) §3。若官方后续发布独立 Node SDK，或 MIT 插件提供可依赖的库形态，再重新评估替换。

## 5. 未核实与风险

1. **没有公开的帧级官方文档**：端点与字段来自官方插件和 MIT 参考实现，微博可能随时调整。
2. **没有发送 ACK**：`send_message` 写出后无法确认平台已投递；失败只能靠用户反馈或后续入站对账。
3. **文本上限不一致**：2000 vs 4000 字符；当前取 2000，超长自动分块。
4. **频控/风控未知**：官方未公开私信频控窗口；连续高频发送可能被限制。
5. **自发消息是否回显未知**：当前把所有 `type=message` 标为 `inbound`；若平台回显自己发出的消息，需要后续按 `uid` 过滤。
6. **token 响应字段名**：不同实现分别读 `code` / `error_code` / `message`；当前只以 `data.token` 是否存在判定成功，HTTP 状态参与重试分类。
7. **媒体入站不落盘**：base64 内联媒体当前转为 `unsupported` 段；若要做图片预览，需要在 media 层增加受控落盘，不能在 SQLite 存大段 base64。
8. **凭证可得性**：`appId` / `appSecret` 由微博私信分配；没有凭证时只能做到 L3（本地 Open IM 桩 + 真 CLI 子进程），不能宣称 L4。

## 6. 当前实现与验证

- 实现：`packages/provider-weibo/index.js`、`src/client.js`、`src/mapper.js`。
- 契约测试：`packages/provider-weibo/tests/provider-weibo.test.mjs`（14 条），覆盖：
  - 官方端点、token 请求体、WS URL 参数；
  - 入站文本、`input` 文本/图片/文件、时间戳归一化；
  - 缺 `messageId` 由 core 拒收；
  - ping/pong 心跳；
  - 出站文本、2000 字符分块、图片 base64 帧；
  - 不支持段拒绝、临时连接复用 token、4002 重连、401 鉴权失败。
- 集成测试：`provider-weibo-integration.test.mjs`（真实 HTTP token + 真实 Node WebSocket 往返）。
- 真 CLI E2E：`provider-weibo-cli-e2e.test.mjs`（本地 Open IM 桩 → 真 `allbot listen` 子进程 → SQLite → JSONL）。
- 验证等级：**L4**（2026-11-16 真实凭证）：所有者账号私信 @微博龙虾助手「您好」→ AllBot 入库 `5310000000000003` → 回复「收到，微博 L4 测试成功」→ 用户确认收到；证据 [20261116-071758-weibo-l4](../output/artifacts/20261116-071758-weibo-l4/summary.md)。范围仅限所有者本人 ↔ 龙虾助手，不接收第三方私信。
- 复现步骤：[l4-weibo-runbook.md](../l4-weibo-runbook.md)。
