# 飞书（`feishu`）真机接入与 L4 验证手册

> 适用：个人单用户把飞书自建应用接进 AllBot，收到私聊/群 @ 消息并在 Web 收件箱回复。
> 实现方式：**飞书官方开放平台 API + 官方长连接协议**。没有复制任何第三方代码；长连接的
> `pbbp2.Frame` 编解码是按飞书官方 SDK 的协议定义（Apache-2.0）自行实现的最小版本，运行时零依赖。
>
> 官方依据：
> - 接收消息事件 `im.message.receive_v1`：<https://open.feishu.cn/document/server-docs/im-v1/message/events/receive>
> - 发送消息：<https://open.feishu.cn/document/server-docs/im-v1/message/create>
> - 回复消息：<https://open.feishu.cn/document/server-docs/im-v1/message/reply>
> - 上传图片：<https://open.feishu.cn/document/server-docs/im-v1/image/create>
> - 上传文件：<https://open.feishu.cn/document/server-docs/im-v1/file/create>
> - 使用长连接接收事件：<https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/event-subscription-guide/long-connection-mode>
> - 事件加密与签名：<https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/encrypt-key-encryption-configuration-case>
> - 官方 Python SDK 长连接实现（协议参考，未复制）：<https://github.com/larksuite/oapi-sdk-python>
>
> 代码：`packages/provider-feishu/`；测试：`packages/provider-feishu/tests/`。

---

## 1. 先理解这条链路

```text
飞书用户私聊机器人 / 群里 @ 机器人
  → AllBot 主动连出官方长连接（不需要公网 IP / 域名 / tunnel）
  → 收到 im.message.receive_v1 事件，3 秒内 ACK
  → 只保留 sender_type=user（机器人/应用消息过滤）
  → 页面回复 → im/v1/messages 或 /{message_id}/reply
```

两个入站模式：

| `mode` | 是否需要公网回调 | 适用场景 |
|---|---|---|
| `ws`（推荐，示例默认） | 否，只需本机可出网 | 本机 / 内网服务器 |
| `webhook` | 是，需要 HTTPS 回调 | 已有反向代理、飞书商店应用 |

- 长连接只支持**企业自建应用**；个人版飞书不能建。
- 每个应用最多 50 条长连接；同一事件只投递给其中一条连接。
- 事件必须在 3 秒内处理完并 ACK，否则平台会重投。
- `event_id` 不用于去重；AllBot 按 `message_id` 去重。

---

## 2. 平台侧准备

1. 登录[飞书开放平台](https://open.feishu.cn/)，创建一个**企业自建应用**。
2. 「凭证与基础信息」拿到 **App ID** 与 **App Secret**。
3. 「添加应用能力」开启**机器人**能力。
4. 「权限管理」至少开通：
   - 读取用户发给机器人的单聊消息：`im:message.p2p_msg`
   - 获取群组中所有消息，或仅获取群中 @ 机器人的消息：`im:message.group_msg` / `im:message.group_at_msg`
   - 以应用身份发消息：`im:message` 或 `im:message:send_as_bot`
   - 上传图片/文件：按控制台提示勾选对应 IM 写权限
5. 「事件与订阅」→ 订阅方式选 **使用长连接接收事件**。保存时控制台要求本机 AllBot 已经在线，所以先启动 AllBot，再回来保存。
6. 「事件与订阅」添加事件：**接收消息 v2.0（`im.message.receive_v1`）**。
7. 发布应用版本，并确认机器人在应用可用范围内；群聊需要把机器人拉进群。

> 长连接模式不需要 `encryptKey` / `verificationToken`，也不需要公网回调地址。

---

## 3. AllBot 配置

`allbot.config.json` 只保留需要接的渠道，飞书段如下：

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

- channel id 与配置段名都是 `feishu`。
- `mode` 可选 `ws`（默认推荐）、`webhook`、`auto`；不写时代码默认 `auto`：有 `port` 走 webhook，否则走 ws。
- 凭据只进 `allbot.config.json`；该文件已被 gitignore，不要写进文档、截图或日志。
- 出站媒体：图片 ≤10 MB；文件 ≤30 MB；语音只支持 **OPUS**，视频只支持 **MP4**。

启动：

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

`doctor` 应显示飞书为 implemented。长连接在线后，飞书开发者后台的「使用长连接接收事件」才能保存成功。

---

## 4. L4 验证步骤

> 已完成：2026-11-14，真实企业自建应用私聊「聊天打招呼」→ 长连接入站 → `im/v1/messages` 出站成功并返回平台 `message_id`；证据见 [output/artifacts/20261114-100331-feishu-l4/summary.md](../output/artifacts/20261114-100331-feishu-l4/summary.md)。

1. 用飞书个人账号私聊机器人，发送一条文本；页面收件箱应出现新会话。
2. 在页面回复，飞书应收到机器人回复。
3. 把机器人拉进一个群，在群里 @ 机器人 发消息；页面应显示群会话，回复应回到该群。
4. 发送一张图片/一个文件，确认入站段为 `image` / `file`；页面回复图片（URL 或上传附件）确认出站。
5. 记录证据：
   - 飞书客户端收发截图
   - `serve` 控制台日志（不要包含凭据）
   - 页面收件箱截图
   - 放到 `output/artifacts/<YYYYMMDD-HHmmss>-feishu-l4/` 与 `output/screenshots/` 同批次目录
6. 在 [verification.md](verification.md) 中把 `feishu` 标为 **L4**，写明日期与证据路径（2026-11-14 已完成，证据见 [L4 summary](../output/artifacts/20261114-100331-feishu-l4/summary.md)）。

「代码通过测试」不等于「真机可用」；完成上面 1–4 才能写 L4。

---

## 5. Webhook 模式（可选）

如果必须用 Webhook：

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

- 回调地址填 `https://你的域名/feishu`，反向代理转到 `http://127.0.0.1:8791/feishu`。
- 控制台开启加密时，`encryptKey` 必填；签名是 `sha256(timestamp + nonce + encryptKey + rawBody)`，`timestamp` / `nonce` 从 `X-Lark-Request-Timestamp` / `X-Lark-Request-Nonce` 请求头读取。
- 回调必须在 3 秒内返回 200；AllBot 收到事件后立即交给 core，再回 `{"code":0}`。

---

## 6. 常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| 控制台无法保存「长连接接收事件」 | 当前没有在线长连接 | 先启动 AllBot，再看控制台是否显示连接在线 |
| 启动后没有任何消息 | 没订阅 `im.message.receive_v1`，或应用未发布/不在可用范围 | 检查事件订阅、版本发布、可用范围 |
| token 报 `21001 Access denied due to platform policy` | 账号/租户被飞书平台策略拦截；常见于飞书个人版或豆包一键登录账号。用错误 secret 对比会得到 `10014 app secret invalid`，所以 `21001` 不是密钥错 | 换**企业飞书租户 + 手机号飞书账号**创建自建应用；或让租户管理员/飞书支持解除策略，工单附 `X-Tt-Logid`。长连接握手可能仍成功，但出站 token 不可用 |
| 群里 @ 机器人没反应 | 只开了 `im:message.group_at_msg` 但没 @，或机器人不在群 | 在群里 @ 机器人，或改开 `im:message.group_msg`；把机器人拉进群 |
| 页面回复报 230013 | 用户不在应用可用范围 / 已离职 | 调整应用可用范围 |
| 页面回复报 230006 | 机器人能力未开启或未发布 | 开启机器人能力并发布版本 |
| 语音回复失败 | 飞书只收 OPUS | 转成 ogg/opus，或改发文件 |
| 视频回复失败 | 飞书只收 MP4 | 转成 MP4 |
| 长连接频繁重连 | 网络不稳定 / 应用凭据错误 | 看日志；403/514 是鉴权失败，检查 App ID/Secret |
| 收到自己的消息 | 事件里机器人消息的 `sender_type` 不是 `user` | 实现已过滤，不要放开 |

---

## 7. 实现边界

- 入站：文本、富文本（post）、图片、文件、语音、视频、表情、卡片；`@` 占位符结合 `mentions` 转 AMS `mention` 段；不支持的类型转 `unsupported`，不丢消息。
- 出站：文本、@、链接、图片、视频、语音（OPUS）、文件、卡片、飞书原生卡片 JSON。
- 不做：消息撤回/编辑/已读事件、群管理、审批、通讯录同步；这些不属于「私信聚合」当前范围。
- 长连接协议字段来自官方 SDK 的 `pbbp2.proto`；如官方升级帧格式，按 [handoff-current-state.md](handoff-current-state.md) 的纪律先讨论再改。
