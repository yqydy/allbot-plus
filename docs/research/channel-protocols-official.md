# 官方六渠道协议取证：QQ / 企微客服 / 企微应用 / 公众号 / 飞书 / 钉钉

> 取证日期：2026-11-13。范围：`qqbot`、`wecom_kf`、`wecom`、`mp`、`feishu`、`dingtalk` 六个 official 渠道的入站、出站、能力与平台特有字段。
>
> 方法：优先抓取官方文档正文；官方文档站为 SPA 时，改用官方/官方维护的 SDK 源码与可抓取的 `.md` 正文。每条结论后标注来源编号，编号对应第 9 节「参考来源清单」。源码引用写到 `仓库/文件:行号`。
>
> 标记约定：
> - **已核实**：本次直接读到官方文档正文或官方 SDK 源码。
> - **未核实**：官方文档未给出明确数值/字段，本文不臆测；只记录“没找到”。
> - **文档漂移**：同一份官方文档内部，或文档与当前产品策略不一致。遇到时并列写出两处，不替官方做选择。
>
> 未特别标注的条目，均为本次直接读到官方正文或官方 SDK 源码的已核实结论；标 **未核实** 的条目除外。
>
> 本文只做协议取证，不改任何代码；所有样例均为按官方字段名构造的最小样例，不是从三方代码复制。
>
> **2026-12-11 说明**：`mp` 渠道已从产品移除；本文第 4 节保留为历史协议取证，当前渠道以 [channel-matrix.md](../channel-matrix.md) 为准。

---

## 0. 一页总览

| 渠道 | 入站形态 | 出站形态 | 文本长度 | 频控 / 时间窗 | 媒体能力 | 回执 / 撤回 |
|---|---|---|---|---|---|---|
| `qqbot` | HTTP Webhook（HTTPS，Ed25519 验签）；WebSocket 网关已宣布逐步下线 [Q3][Q4] | HTTPS OpenAPI；被动回复带 `msg_id`，富媒体先换 `file_info` | 官方字段表未标上限；autogen 页有 `40054018`“消息过长或异常”，但未给数值（**未核实**） | 被动：C2C 60 分钟/5 次，群 5 分钟/5 次；文字子频道 5 条/秒；主动推送 2025-04-21 起停止 [Q4] | 入站 `attachments[].url`；出站图片/视频/语音（文件“暂不开放”）[Q5][Q11] | 无已读；频道有删除/撤回事件，群/C2C 撤回事件未见（**未核实**） |
| `wecom_kf` | HTTP 回调（XML + AES），回调只给 `Token`/`OpenKfId`；再调 `sync_msg` 拉取 [W8] | HTTPS `kf/send_msg`，媒体先传临时素材 | 2048 字节 [W9] | 用户发消息后 48 小时内最多 5 条；`sync_msg` 的 token 10 分钟有效、消息可拉最近 3 天 [W8][W9] | 图片/语音/视频/文件均用 `media_id`；临时素材 3 天 [W5][W9] | 有撤回事件 `user_recall_msg`/`servicer_recall_msg`；无已读 [W8] |
| `wecom` | HTTP 回调（XML + AES，GET 验证 URL）[W4] | HTTPS `message/send`，带 `agentid` | 2048 字节 [W2] | 每应用每天「账号上限数×200 人次」；每成员 30 次/分钟、1000 次/小时；回调 5 秒超时、重试 3 次 [W2][W4] | 图片/语音/视频/文件/图文/卡片；临时素材 3 天 [W2][W5] | 有撤回 API（24 小时内、按 `msgid`）；无已读 [W10] |
| `mp` | HTTP 回调（XML；明文/兼容/安全三模式）[M1][M7] | 直接 HTTP 响应做被动回复，或 HTTPS 客服消息接口 | 客服消息 2048 字节（历史口径；当前官方页未标注，**未核实**） | 用户发消息后 48 小时/5 条；菜单/关注/扫码 3 条/1 分钟；回调 5 秒/重试 3 次 [M3][M4] | 图片/语音/视频/音乐/图文；临时素材 3 天 [M6] | 无已读/无撤回（本次核查的接收消息与客服消息文档中未出现） |
| `feishu` | HTTP Webhook 或 WebSocket 长连接（企业自建应用）[F1][F11] | HTTPS `im/v1/messages` 或 `.../{message_id}/reply` | 文本 150 KB；卡片/富文本 30 KB [F2][F3] | 1000 次/分钟、50 次/秒；单用户/单群 5 QPS；`uuid` 1 小时内幂等 [F2][F3] | 图片 10 MB、文件 30 MB，先上传拿 `image_key`/`file_key` [F5][F6] | 已读事件仅单聊；撤回事件 `im.message.recalled_v1` [F7][F8] |
| `dingtalk` | Stream WebSocket（主动连出）；也支持 HTTP 回调签名模式 [D1][D9] | 回复 POST 到 `sessionWebhook`；主动发走 `/v1.0/robot/...` | `msgParam` ≤ 15000 字节；文本正文无官方明确上限 [D4] | Stream 事件未 ACK 会重推；机器人回调 fire-and-forget；限流错误 `send.too.fast` [D9] | 入站 `downloadCode` 换临时下载链接；出站图片 URL 或媒体上传换 `mediaId`（语音/文件/视频仅单聊入站）[D1][D6][D7] | 有已读查询、撤回 API（按 `processQueryKey`）；无推送式已读事件 [D11][D12] |

一句话：**六家都能收文本，但没有一家在“消息 ID、会话 ID、回复窗口、媒体引用、幂等键”上使用同一套语义；统一协议必须把这些差异显式建模，不能只留一个 `text` 字段。**

**账号配置最小集**

| 渠道 | 必填配置 | 用途 |
|---|---|---|
| `qqbot` | `appId`、`appSecret`（OpenAPI 请求体字段名 `clientSecret`）、bot secret（Webhook 验签） | 换 access_token + Ed25519 验签 |
| `wecom_kf` | `corpId`、`corpSecret`、`token`、`encodingAESKey`、`openKfId` | 换 access_token、回调验签/解密、指定客服账号 |
| `wecom` | `corpId`、`corpSecret`、`agentId`、`token`、`encodingAESKey` | 换 access_token、回调验签/解密、应用身份 |
| `mp` | `appId`、`appSecret`、`token`、`encodingAESKey` | 换 access_token、回调验签/解密 |
| `feishu` | `appId`、`appSecret`、`verificationToken`、`encryptKey`（可选但建议） | 换 tenant_access_token、事件 token 校验、签名/解密 |
| `dingtalk` | `clientId`（AppKey）、`clientSecret`（AppSecret）、`robotCode` | 换 access_token、Stream 建连、机器人发送 |

---

## 1. `qqbot`：QQ 官方机器人

### 1.1 传输形态与接入

- **Webhook 是当前主路径**。开放平台支持 HTTPS 回调，回调地址端口只允许 `80 / 443 / 8080 / 8443` [Q3]。
- **WebSocket 已宣布下线**。官方原文：“websocket 事件推送链路将在 24 年年底前逐步下线，后续官方不再维护。已接入 websocket 链路的机器人，请迁移至 webhook 链路” [Q3]。
- Webhook 与 WebSocket 使用同一个 `Payload` 信封：`{ id, op, d, s, t }`；`op=0` 为事件推送，`t` 为事件类型，`d` 为事件体。顶层 `id` 是**事件 ID**，消息 ID 在 `d.id` [Q3][Q6]。
- 回调地址验证使用 `op=13`：平台 POST `{"d":{"plain_token":"...","event_ts":"..."},"op":13}`，机器人返回 `{"plain_token":"...","signature":"..."}` [Q3]。
- Webhook 回包使用 `op=12`（HTTP Callback ACK），仅表示“机器人收到了平台推送的数据”；官方 opcode 表给出了语义，但本次未读到完整响应体样例（**未核实**具体 body 结构）[Q3][Q9]。
- **文档漂移**：群聊/C2C 事件字段页的“推送方式”仍写 `Websocket` [Q6]，而 event-emit 页已宣布 WebSocket 逐步下线并推荐 Webhook [Q3]。接入时以开放平台后台实际可配置的方式为准，不能只信字段页。

### 1.2 认证与验签（Ed25519）

- HTTP Header：`X-Signature-Ed25519`（十六进制签名，64 字节）与 `X-Signature-Timestamp` [Q2]。
- 密钥派生：把 Bot Secret 反复 `repeat` 到 `ed25519.SeedSize`（32 字节）作为 seed，再生成 Ed25519 公私钥 [Q2]。
- 验签内容：`timestamp + HTTP Body`，按此顺序拼接后 `ed25519.Verify(publicKey, msg, sig)` [Q2]。
- 回调地址验证的签名内容是 `event_ts + plain_token`，不是 `timestamp + body` [Q3]。
- OpenAPI 鉴权：先 `POST https://bots.qq.com/app/getAppAccessToken`，请求体 `{appId, clientSecret}`，响应 `{access_token, expires_in}`（约 7200 秒）；之后请求头使用 `Authorization: QQBot <ACCESS_TOKEN>` [Q8]。

### 1.3 入站报文

#### 私聊（C2C）

事件类型：`C2C_MESSAGE_CREATE`，intents `1<<25`（`GROUP_AND_C2C_EVENT`）[Q6]。

```json
{
  "id": "event_id",
  "op": 0,
  "s": 42,
  "t": "C2C_MESSAGE_CREATE",
  "d": {
    "id": "ROBOT1.0_.b6nx.CVryAO0nR58RXuU6SC.m92gc19j02qKqdm8ek!",
    "author": { "user_openid": "E4F4AEA33253A2797FB897C50B81D7ED" },
    "content": "123",
    "timestamp": "2023-11-06T13:37:18+08:00"
  }
}
```

来源：官方事件字段表与示例 [Q6]。

#### 群聊（仅 @ 机器人）

事件类型：`GROUP_AT_MESSAGE_CREATE`，intents `1<<25` [Q6]。

```json
{
  "id": "event_id",
  "op": 0,
  "s": 43,
  "t": "GROUP_AT_MESSAGE_CREATE",
  "d": {
    "id": "ROBOT1.0_eBIyWnxpmSu6uLQ7u7fU0eGloKGYg4eEa737vRyKnMCgyZjKi7JLYkQ9B0VapbiY",
    "author": { "member_openid": "E4F4AEA33253A2797FB897C50B81D7ED" },
    "content": " 123",
    "group_openid": "C9F778FE6ADF9D1D1DBE395BF744A33A",
    "timestamp": "2023-11-06T13:37:18+08:00"
  }
}
```

来源：官方事件字段表与示例 [Q6]。注意 `content` 示例带前导空格，接入方通常需要 trim。

#### 频道（guild / 子频道 / 频道私信）

- `AT_MESSAGE_CREATE`：频道内 @ 机器人；`d` 含 `guild_id`、`channel_id`、`author.id`、`author.username`、`content`、`timestamp`、`seq` [Q6]。
- `DIRECT_MESSAGE_CREATE`：频道私信；`guild_id` 用作私信会话定位 [Q6]。
- 频道消息有 `seq`，官方明确“不保证严格有序”，需要严格顺序时自行按 `seq` 缓冲排序 [Q6]。
- intents：频道消息 `1<<30`（`PUBLIC_GUILD_MESSAGES`）、频道私信 `1<<12`（`DIRECT_MESSAGE`）、群聊/C2C `1<<25`（`GROUP_AND_C2C_EVENT`）[Q3][Q6]。接群聊/C2C 时必须单独订阅 `1<<25`，不能只开频道位。

#### 消息类型与媒体表示

- 入站文本统一放在 `content`，内嵌格式为字符串标记：`<@user_id>` / `<@!user_id>` 表示 @ 用户，`@everyone` 表示 @ 所有人，`<#channel_id>` 表示子频道，`<emoji:id>` 表示系统表情 [Q10]。
- 富媒体在 `attachments[]` 中，字段：`content_type`（如 `image/jpeg`、`image/png`、`image/gif`、`file`、`video/mp4`、`voice`）、`filename`、`height`、`width`、`size`、`url` [Q6]。
- **文档漂移**：群聊事件字段表声明有 `attachments` [Q6]；但消息类型支持表写“图片/语音/视频/文件：群聊接收为 `-`” [Q11]。两者冲突，需真机验证；“群聊能收到附件”不能仅凭字段表下结论。
- 单聊文件接收仅支持 `pdf / doc / txt` [Q11]。

#### 会话、发送者、时间、消息 ID

| 语义 | 私聊 | 群聊 | 频道 |
|---|---|---|---|
| 会话 ID | `author.user_openid`（发送者 openid） | `group_openid` | `guild_id` + `channel_id`（频道私信为 `guild_id`） |
| 发送者 ID | `author.user_openid` | `author.member_openid` | `author.id` |
| 发送者昵称 | 事件体未给（频道给 `author.username`） | 事件体未给 | `author.username` |
| 消息 ID | `d.id`（顶层 `id` 是事件 ID） | `d.id` | `d.id` |
| 时间 | `timestamp`，RFC3339 字符串 | 同左 | 同左 |
| 回复序号 | 无 | 无 | `seq`（仅排序，不是回复序号） |

#### 回执、已读、撤回

- 无已读回执。
- 频道有 `MESSAGE_DELETE`（私域）与 `PUBLIC_MESSAGE_DELETE`（公域）事件；`DIRECT_MESSAGE_DELETE` 也在 intents 列表中 [Q3]。
- 群聊/C2C 的撤回事件未在本次抓取的事件列表中见到（**未核实**）。

#### 平台重试与去重

- 官方明确：“极端情况下，相同的 msg_id 的消息会有概率重复推送”；被动回复必须按 `msg_id` 存储排重 [Q6]。
- 被动回复引入 `msg_seq`：相同的 `msg_id + msg_seq` 重复发送会失败 [Q4][Q6]。这是 QQ 的原生回复幂等键。

#### 频率限制、时间窗口

- 单聊被动回复：**60 分钟**内有效，每条消息最多回复 **5 次** [Q4]。
- 群聊被动回复：**5 分钟**内有效，每条消息最多回复 **5 次** [Q4]。
- 文字子频道：主动/被动合计 **5 条/秒/子频道**；被动回复有效期 5 分钟 [Q4]。
- 频道私信：每天每用户 2 条主动、每天累计 200 条主动；被动回复 5 分钟 [Q4]。
- **主动推送已停止**：官方 danger 提示“主动推送能力于 2025 年 4 月 21 日起不再提供，接口调用时会收到错误信息” [Q4]。文档里“每月 4 条主动消息”等描述是策略调整前的历史口径，不应再作为设计前提。

### 1.4 出站

#### 端点与鉴权

| 场景 | 方法与路径 | 说明 |
|---|---|---|
| 单聊 | `POST /v2/users/{openid}/messages` | `openid` 来自入站作者 [Q4] |
| 群聊 | `POST /v2/groups/{group_openid}/messages` | `group_openid` 来自入站 [Q4] |
| 文字子频道 | `POST /channels/{channel_id}/messages` | 详细参数与频道消息模型一致 [Q4] |
| 频道私信 | `POST /dms/{guild_id}/messages` | 参数与文字子频道一致 [Q4] |

Base URL：`https://api.sgroup.qq.com`；Header：`Authorization: QQBot <ACCESS_TOKEN>` [Q8]。

#### 请求体（单聊/群聊）

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `content` | string | 否 | 文本内容；`msg_type=7` 时仍需填一个空格之类的值 [Q4] |
| `msg_type` | int | 是 | `0` 文本、`2` markdown、`3` ark、`4` embed、`7` media [Q4] |
| `markdown` | object | 否 | `{content}` 或 `{custom_template_id, params}` [Q12] |
| `keyboard` | object | 否 | 按钮：最多 5 行、每行最多 5 个按钮 [Q12] |
| `ark` | object | 否 | `{template_id, kv}` [Q12] |
| `embed` | object | 否 | `{title, prompt, thumbnail, fields}` [Q12] |
| `media` | object | 否 | `{file_info: "<上传返回的 file_info>"}` [Q5] |
| `message_reference` | object | 否 | 官方标注“暂未支持” [Q4] |
| `event_id` | string | 否 | 前置事件 ID，用于被动消息 [Q4] |
| `msg_id` | string | 否 | 前置消息 ID，用于被动回复 [Q4] |
| `msg_seq` | int | 否 | 与 `msg_id` 联合使用，默认 1 [Q4] |

最小文本回复：

```json
{
  "content": "收到",
  "msg_type": 0,
  "msg_id": "ROBOT1.0_xxx",
  "msg_seq": 1
}
```

响应：`{ "id": "消息唯一ID", "timestamp": 1234567890 }` [Q4]。

#### 富媒体：先上传换 `file_info`

- 单聊上传：`POST /v2/users/{openid}/files`
- 群聊上传：`POST /v2/groups/{group_openid}/files`
- 请求：`file_type`（`1` 图片、`2` 视频、`3` 语音、`4` 文件，官方标注文件“暂不开放”）、`url`、`srv_send_msg`（建议 `false`，不直接发送、不占主动频次）[Q5]。
- 响应：`file_uuid`、`file_info`、`ttl`（剩余秒数；`0` 表示可长期使用）、`id`（仅 `srv_send_msg=true` 时返回）[Q5]。
- 单聊上传的 `file_info` 只能发单聊，群聊上传的只能发群聊；一个 `file_info` 可复用到多个同场景接收者 [Q5]。
- 发送时：`msg_type=7`，`media: {file_info}`，并带 `msg_id`/`msg_seq` 走被动回复 [Q4][Q5]。

#### 被动回复窗口与主动消息

- 被动回复窗口见 1.3；`msg_id` 必须来自入站事件，`msg_seq` 从 1 递增 [Q4]。
- 主动推送已于 2025-04-21 停止 [Q4]；`srv_send_msg=true` 会占用“主动消息频次”，在当前策略下应视为不可用或高风险 [Q4][Q5]。

#### 文本长度、频控、错误码、幂等

- 文本长度：官方发送字段表未标上限；autogen 页有 `40054018`“消息过长或异常”，但没有给出最大字符/字节数（**未核实**）。
- 频控：`22009 msg limit exceed`（消息发送超频）；`304082/304083`（富媒体拉取/转换失败，可重试）[Q4]。
- 可重试分类：HTTP `429`/`5xx`、`304082`/`304083` 可退避重试；`22009` 应等待配额恢复；参数错误/内容超长（如 `40054018`）不可重试 [Q4][Q14]。
- 幂等：`msg_id + msg_seq` 原生去重；没有任意客户端幂等键 [Q4]。

### 1.5 能力矩阵

| 能力 | 私聊 | 群聊 | 文字子频道 | 频道私信 | 来源 |
|---|---|---|---|---|---|
| 文本 | 收/发 | 收（仅 @）/发 | 收/发 | 收/发 | [Q11] |
| 图片 | 收/发 | 发（接收见文档冲突） | 发 | 收/发 | [Q11] |
| 语音 | 收/发 | 发（接收 `-`） | 发 `-` | 收 `-` | [Q11] |
| 视频 | 收/发 | 发（接收 `-`） | 发 | 收/发 | [Q11] |
| 文件 | 收（pdf/doc/txt）/发未开放 | 未开放 | `-` | `-` | [Q11] |
| Markdown | 发 | 发 | 发 | 发 | [Q4][Q12] |
| Ark / Embed | 发 | 发 | 发 | 发 | [Q4][Q12] |
| 按钮 keyboard | 发 | 发 | 发 | 发 | [Q12] |
| @ / 提及 | `content` 内嵌 | `content` 内嵌 | `content` 内嵌 | `content` 内嵌 | [Q10] |
| 引用回复 | `message_reference` 暂未支持 | 同左 | 同左 | 同左 | [Q4] |
| 已读 | 无 | 无 | 无 | 无 | [Q3] |
| 撤回事件 | 未见 | 未见 | 有删除事件 | 有删除事件 | [Q3] |

### 1.6 无法归一的平台特有字段

- `group_openid`：QQ 群聊的会话 ID，不是群号。
- `author.user_openid` / `author.member_openid`：同一用户在不同场景的 openid 不同；`member_openid` 只在群内有效。
- `guild_id` / `channel_id`：QQ 频道体系；`channel_id` 是子频道，`guild_id` 是服务器。
- `msg_seq`：QQ 独有的被动回复序号，与 `msg_id` 组成幂等键。
- `keyboard.rows[].buttons[].action`：QQ 按钮的动作模型（跳转/回调/指令），与飞书卡片、钉钉 ActionCard 不通用。
- `ark.template_id` / `embed`：QQ 频道富消息模板。
- `attachments[].content_type` 使用 MIME 风格字符串（`image/jpeg`、`video/mp4`、`voice`），与其他家的 `msgtype` 枚举不同。

### 1.7 坑

1. **WebSocket 路线已被官方劝退**；现有实现若仍走网关，应视为迁移项，不是长期方案 [Q3]。本地现状：`packages/provider-qqbot/src/client.js:52-151` 仍是 `getGatewayUrl` + WebSocket，且 `index.js:85` 只处理 `AT_MESSAGE_CREATE`/`DIRECT_MESSAGE_CREATE`，尚未接 C2C/群聊事件。
2. **主动消息已停**；任何依赖“每月 4 条主动消息”的设计都已过期 [Q4]。
3. **群聊只收 @ 机器人**；不要把群内全量消息当能力 [Q6]。
4. **附件能力文档自相矛盾**；群聊是否真能收图片/语音/视频/文件，需要真机验证 [Q6][Q11]。
5. **`msg_type=7` 要求 `content` 非空**（填空格），否则可能报错 [Q4]。
6. **频道消息不保证严格有序**；有严格顺序需求要按 `seq` 缓冲 [Q6]。
7. **同一 `msg_id` 可能重复推送**；被动回复必须做 `msg_id + msg_seq` 排重 [Q6]。

### 1.8 2026-11-13 复核（保留原取证，下面以新证据为准）

- **API 域名**：官方 changelog 写明 2026-08-10 起所有接口统一为 `https://api.bot.qq.com`；沙箱仍用 `https://sandbox.api.sgroup.qq.com`。实现已切到新域名并保留 `apiBase` 覆盖。
- **回复次数**：官方“消息收发概述”（2026-07-21 更新）写明单聊 60 分钟/**4 次**、群聊 5 分钟/5 次；原取证里的 C2C 5 次已过期。
- **群附件**：官方 `GROUP_AT_MESSAGE_CREATE` 字段表已包含 `attachments` 并给出图片示例；原“文档自相矛盾”的结论按新字段表更新，但仍需真机确认。
- **传输**：Webhook 是官方主路径；WS 仍出现在官方事件文档中。实现同时支持 `transport: "websocket"`（本地默认）与 `transport: "webhook"`（Ed25519 验签 + `op=13` 校验 + `op=12` ACK）。
- **代码现状**：`packages/provider-qqbot` 已处理 `GROUP_AT_MESSAGE_CREATE` / `C2C_MESSAGE_CREATE`，并按场景分路 `/v2/groups`、`/v2/users`；频道仍走 `/channels`、`/dms`。

---

## 2. `wecom_kf`：微信客服

### 2.1 传输形态与接入

- 企业微信把“有新消息”作为**回调事件** POST 到开发者 URL；回调本身不带消息正文，只带 `Token` 和 `OpenKfId`，开发者必须再调用 `sync_msg` 拉取 [W8][W12]。
- 回调 XML 形如：

```xml
<xml>
  <ToUserName><![CDATA[ww12345678910]]></ToUserName>
  <CreateTime>1348831860</CreateTime>
  <MsgType><![CDATA[event]]></MsgType>
  <Event><![CDATA[kf_msg_or_event]]></Event>
  <Token><![CDATA[ENCApHxnGDNAVNY4AaSJKj4Tb5mwsEMzxhFmHVGcra996NR]]></Token>
  <OpenKfId><![CDATA[wkxxxx]]></OpenKfId>
</xml>
```

字段名以官方/官方 SDK 为准：`ToUserName`、`CreateTime`、`MsgType=event`、`Event=kf_msg_or_event`、`Token`、`OpenKfId` [W8][W12]。

- 回调消息体是加密 XML：外层含 `ToUserName`、`AgentID`、`Encrypt`；`Encrypt` 解密后才是上面的明文 [W3][W4]。

### 2.2 认证与验签

- 与企业微信回调共用一套加解密：
  - `msg_signature = sha1(sort(token, timestamp, nonce, msg_encrypt))`，按字典序排序后直接拼接、SHA-1、小写十六进制 [W3]。
  - `AESKey = Base64_Decode(EncodingAESKey + "=")`，32 字节，即 AES-256 [W3]。
  - AES-CBC；IV 为 `AESKey` 前 16 字节；PKCS#7 填充到 32 字节的倍数 [W3]。
  - 明文结构：`random(16B) + msg_len(4B, 网络字节序) + msg + receiveid`；企业自建应用 `receiveid` 为 `corpid` [W3]。
- URL 验证：GET 带 `msg_signature`、`timestamp`、`nonce`、`echostr`；校验签名后解密 `echostr`，1 秒内返回明文 [W4]。
- 拉取消息的 `sync_msg` 还需要回调里的 `Token`；该 token **10 分钟内有效** [W8][W12]。

### 2.3 入站报文

#### 回调与拉取的关系

`sync_msg` 请求：

```json
{
  "cursor": "",
  "token": "<回调里的 Token>",
  "limit": 1000,
  "voice_format": 0,
  "open_kfid": "wkxxxx"
}
```

字段与约束：`cursor` 上一次返回的 `next_cursor`（首次不填，≤64 字节）；`token` 回调 token（≤128 字节，10 分钟有效，不填会触发严格频控）；`limit` 默认/最大 1000；`voice_format` 0=AMR、1=SILK；`open_kfid` 指定客服账号 [W8][W12]。

响应：

```json
{
  "errcode": 0,
  "errmsg": "ok",
  "next_cursor": "CURSOR",
  "has_more": 0,
  "msg_list": [
    {
      "msgid": "MSGID",
      "open_kfid": "wkxxxx",
      "external_userid": "wmxxxx",
      "send_time": 1690000000,
      "origin": 3,
      "msgtype": "text",
      "text": { "content": "你好" }
    }
  ]
}
```

- `has_more=1` 时即使 `msg_list` 为空也要继续拉；不能以空列表判断结束 [W8][W12]。
- `sync_msg` 返回最近 **3 天**的数据；通过发送接口发出的消息不会再被 `sync_msg` 拉回 [W8]。
- `origin`：`3` 微信客户发送、`4` 系统推送事件、`5` 接待人员在企业微信客户端发送 [W8][W12]。**注意：AllBot 现有实现只保留 `origin=5`（本地现状：`packages/provider-wecom-kf/index.js:86`），这与官方语义相反；本次只取证，不改代码，但这是一个需要单独确认的缺陷。**

#### 消息类型与媒体

- `msgtype`：`text`、`image`、`voice`、`video`、`file`、`location`、`link`、`business_card`、`miniprogram`、`msgmenu`、`event`；另有 `channels_shop_product`、`channels_shop_order`、`channels`、`merged_msg`、`meeting`、`calendar`、`note` 等 [W8]。
- 媒体统一用 `media_id`：
  - `image.media_id`
  - `voice.media_id`
  - `video.media_id`
  - `file.media_id`
  - `link` 有 `title/desc/url/pic_url`
  - `miniprogram` 有 `appid/title/thumb_media_id/pagepath`
  - `location` 有 `latitude/longitude/name/address`
- **媒体本身不随报文 AES 加密**：AES 只包住回调 XML/JSON；图片/语音/视频/文件用 `media_id` 引用，需再调素材下载/上传接口 [W8][W12]。
- 媒体大小限制：图片/语音 2 MB、视频 10 MB、文件 20 MB；超过限制会以文本提示返回 [W8]。

#### 会话、发送者、时间、消息 ID

| 语义 | 字段 |
|---|---|
| 消息 ID | `msgid` |
| 会话/客户 | `external_userid`（客户 UserID） |
| 客服账号 | `open_kfid` |
| 发送者 | `external_userid`（客户）或 `servicer_userid`（接待人员） |
| 时间 | `send_time`，Unix 秒 |
| 来源 | `origin`（3/4/5） |

微信客服**没有群聊**；会话是“客户 × 客服账号”的 1:1 会话 [W8]。因此群聊样例为 **N/A**，统一协议应把该渠道的 `chat.type` 固定为 `dm`。

#### 事件类型

- `enter_session`：用户进入会话；可带 `scene`、`scene_param`、`welcome_code`、视频号场景字段 [W8]。
- `msg_send_fail`：发送失败；`fail_msgid`、`fail_type`（0 未知、1 客服账号删除、2 应用关闭、4 会话过期超 48 小时、5 会话关闭、6 超过 5 条限制、8 主体未验证、10 用户拒收等）[W8]。
- `servicer_status_change`：接待人员状态变化（1 接待中、2 停止接待）[W8]。
- `session_status_change`：会话状态变化（1 接入、2 转接、3 结束、4 重新进入）；`msg_code` 可用于发事件响应消息 [W8]。
- `user_recall_msg` / `servicer_recall_msg`：撤回事件，带 `recall_msgid` [W8]。
- `reject_customer_msg_switch_change`：拒收开关变化 [W8]。

#### 重试与去重

- 回调是“通知 + 拉取”模式：先快速返回 `success`，再由 `sync_msg` 按 `cursor` 增量拉取；`cursor` 必须持久化，丢失会导致从头拉取或延迟 [W8][W12]。
- 微信侧通用的 5 秒/重试 3 次规则适用于微信回调；微信客服页面本身未单独写明这一点（**未核实**，实现上应按 5 秒内 ACK 设计）。
- 消息去重按 `msgid`；`sync_msg` 可能重复返回同一条消息 [W8][W12]。

### 2.4 出站

#### 端点与请求体

`POST https://qyapi.weixin.qq.com/cgi-bin/kf/send_msg?access_token=ACCESS_TOKEN` [W9]。

公共字段：

| 字段 | 必填 | 说明 |
|---|---|---|
| `touser` | 是 | 客户 `external_userid` |
| `open_kfid` | 是 | 客服账号 ID |
| `msgid` | 否 | ≤32 字节，字符集 `[0-9a-zA-Z_-]*`；指定后原样返回；必须在客服账号内唯一 [W9] |
| `msgtype` | 是 | 见下 |

`msgtype`：`text`、`image`、`voice`、`video`、`file`、`link`、`miniprogram`、`msgmenu`、`location`、`ca_link` [W9]。

各类型要点：

- `text.content`：≤2048 字节，超出截断 [W9]。
- `image/voice/video/file.media_id`：必填，来自上传临时素材接口 [W9]。
- `link`：`title` ≤128 字节、`desc` ≤512 字节、`url` ≤2048 字节且必须带 http/https、`thumb_media_id` 必填 [W9]。
- `miniprogram`：`appid`、`thumb_media_id`、`pagepath`（必须以 `.html` 结尾）必填；`title` ≤64 字节 [W9]。
- `location`：`latitude`、`longitude` 必填；`name`、`address` 可选 [W9]。
- `msgmenu`：`head_content`/`tail_content` 各 ≤1024 字节；`list` 最多 50 项，其中 click/view/miniprogram 合计最多 10 项 [W9]。
- `ca_link`：`link_url` 必填，以卡片形式展示 [W9]。

示例：

```json
{
  "touser": "wmxxxx",
  "open_kfid": "wkxxxx",
  "msgtype": "text",
  "text": { "content": "收到" }
}
```

响应：`{ "errcode": 0, "errmsg": "ok", "msgid": "MSG_ID" }` [W9]。

#### 媒体上传

`POST https://qyapi.weixin.qq.com/cgi-bin/media/upload?access_token=ACCESS_TOKEN&type=TYPE`，`multipart/form-data`，文件字段名 `media` [W5]。

| type | 上限 | 格式 |
|---|---|---|
| `image` | 10 MB | JPG/PNG |
| `voice` | 2 MB | AMR，播放不超过 60 秒 |
| `video` | 10 MB | MP4 |
| `file` | 20 MB | 不限（按接口） |

响应：`type`、`media_id`、`created_at`；`media_id` **仅 3 天有效**，同企业内应用可共享 [W5]。

#### 被动回复窗口与主动消息额度

- 只有在客户“新接入待处理”或“由智能助手接待”状态下才能发送 [W9]。
- 客户主动发消息后 **48 小时内最多 5 条**；客户再次发消息可再次获得额度 [W9]。
- 事件响应消息走另一个接口 `send_msg_on_event`，用事件里的 `code`/`welcome_code`/`msg_code`；不同事件场景的条数和 code 有效期不同（欢迎语 1 条/20 秒；排队提示 1 条/48 小时；结束语 1 条/20 秒）[W12]。

#### 文本长度、频控、错误码、幂等

- 文本 2048 字节；超出截断 [W9]。
- `msgid` 只是“客服账号内唯一”的客户端消息 ID；官方**没有**给出按 `msgid` 去重的时间窗（**未核实**），不能假设“同 msgid 5 分钟内只发一次”。
- 错误码：`45009` 接口调用超过限制（等待窗口/降频）；`45033` 并发超过限制；`-1` 系统繁忙（最多重试 3 次）；`42001` access_token 过期；`40001` secret 不合法；`60020` IP 不在可信列表；`81013` 收件人全部非法 [W6]。
- 可重试分类：`-1`、`45009`、`45033` 可退避/降并发后重试；`42001` 刷新 token 后重试；`40001`/`60020`/`81013` 属于配置/权限/收件人问题，不应盲目重试 [W6]。

### 2.5 能力矩阵

| 能力 | 入站 | 出站 | 说明 |
|---|---|---|---|
| 文本 | 是 | 是 | 2048 字节上限 |
| 图片 | 是 | 是 | `media_id` |
| 语音 | 是 | 是 | AMR；上传 2 MB/60 秒 |
| 视频 | 是 | 是 | MP4；上传 10 MB |
| 文件 | 是 | 是 | 上传 20 MB |
| 链接 | 是 | 是 | `link` |
| 小程序 | 是 | 是 | `miniprogram` |
| 菜单消息 | 是 | 是 | `msgmenu`，按钮交互 |
| 位置 | 是 | 是 | `location` |
| 名片 | 是 | 否 | 入站 `business_card` |
| 合并消息 | 是 | 否 | `merged_msg` |
| 视频号商品/订单 | 是 | 否 | `channels_*` |
| 群聊 | 否 | 否 | 微信客服无群聊 |
| 已读 | 否 | 否 | 无已读事件 |
| 撤回 | 是（事件） | 否 | `user_recall_msg`/`servicer_recall_msg` |

来源：[W8][W9]。

### 2.6 无法归一的平台特有字段

- `open_kfid`：客服账号 ID；同一企业可有多个客服账号，会话键必须包含它。
- `external_userid`：客户 ID，不是微信 openid；不同企业/客服账号下可能不同。
- `servicer_userid`：接待人员 userid，仅在 `origin=5` 或客服状态事件中出现。
- `origin`：消息来源枚举（3/4/5）。
- `Token`（回调 token）：只用于 `sync_msg` 的短期凭证，10 分钟有效。
- `cursor` / `next_cursor`：增量拉取游标，不是消息 ID。
- `welcome_code` / `msg_code`：事件响应消息的一次性凭证。
- `fail_type`：发送失败原因枚举。

### 2.7 坑

1. **回调不带正文**；必须 `sync_msg`，且要持久化 `cursor` [W8]。
2. **`has_more=1` 时 `msg_list` 可能为空**；不能提前停止 [W8][W12]。
3. **`origin=5` 是接待人员，不是客户**；过滤客户消息应取 `origin=3` [W8][W12]。
4. **48 小时/5 条**；超过窗口或条数会收到 `msg_send_fail` 事件，`fail_type=4/6` [W8][W9]。
5. **`msgid` 没有公开的去重时间窗**；业务侧仍需自己做幂等 [W9]。
6. **媒体 `media_id` 3 天过期**；落库时不要把它当永久引用 [W5]。
7. **回调应尽快 ACK**；KF 页面未单独写 5 秒时限，但微信通用回调是 5 秒/重试 3 次，工程上按此基线把 `sync_msg` 放到异步任务，避免超时重推 [W4]。

---

## 3. `wecom`：企业微信自建应用

### 3.1 传输形态与接入

- HTTP 回调：企业微信 POST 加密 XML 到应用 URL；URL 验证用 GET + `echostr` [W4]。
- 外层 XML：

```xml
<xml>
  <ToUserName><![CDATA[wwxxxx]]></ToUserName>
  <AgentID>1000002</AgentID>
  <Encrypt><![CDATA[BASE64_CIPHERTEXT]]></Encrypt>
</xml>
```

- 解密后的消息 XML（官方文本样例）：

```xml
<xml>
  <ToUserName><![CDATA[toUser]]></ToUserName>
  <FromUserName><![CDATA[fromUser]]></FromUserName>
  <CreateTime>1348831860</CreateTime>
  <MsgType><![CDATA[text]]></MsgType>
  <Content><![CDATA[this is a test]]></Content>
  <MsgId>1234567890123456</MsgId>
  <AgentID>1</AgentID>
</xml>
```

来源：[W1][W4]。

- 自建应用是“成员 ↔ 应用”的 1:1 消息；**没有群聊入站**。企业微信群聊需要另走 `appchat` 或客户群 API，不属于本渠道 [W1]。因此群聊样例为 **N/A**。

### 3.2 认证与验签

与企业微信客服完全相同的 `msg_signature + AES-256-CBC + PKCS#7` 方案；`receiveid` 为 `corpid` [W3]。URL 验证与回调处理步骤见 [W4]。

### 3.3 入站报文

#### 消息类型与字段

官方消息类型：文本、图片、语音、视频、位置、链接 [W1]。

| MsgType | 额外字段 |
|---|---|
| `text` | `Content` |
| `image` | `PicUrl`、`MediaId`（MediaId 仅 3 天有效） |
| `voice` | `MediaId`、`Format`（amr/speex 等） |
| `video` | `MediaId`、`ThumbMediaId` |
| `location` | `Location_X`、`Location_Y`、`Scale`、`Label`、`AppType`（企业微信固定 `wxwork`） |
| `link` | `Title`、`Description`、`Url`、`PicUrl` |

公共字段：`ToUserName`（corpid）、`FromUserName`（成员 userid）、`CreateTime`（Unix 秒）、`MsgType`、`MsgId`（64 位整数）、`AgentID` [W1]。

#### 会话、发送者、时间、消息 ID

| 语义 | 字段 |
|---|---|
| 会话 ID | `FromUserName`（成员 userid） |
| 发送者 ID | `FromUserName` |
| 接收应用 | `AgentID` |
| 消息 ID | `MsgId` |
| 时间 | `CreateTime`，Unix 秒 |

#### 事件

- `MsgType=event`，公共字段同上；事件类型包括 `subscribe`/`unsubscribe`、`enter_agent`、`click`、`view`、`LOCATION`、`scancode_push`/`scancode_waitmsg`、`pic_sysphoto`/`pic_photo_or_album`/`pic_weixin`、`location_select` 等 [W11]。
- `click` 事件带 `EventKey`；`view` 的 `EventKey` 是跳转 URL [W11]。

#### 回执、已读、撤回

- 无已读事件。
- 撤回通过 API：`POST /cgi-bin/message/recall?access_token=...`，body `{"msgid":"..."}`；只能撤回 24 小时内通过应用消息接口发送的消息，且只能撤回企业微信客户端数据，微信插件数据不能撤回 [W10]。

#### 重试与去重

- 5 秒内无响应会断开并重试，总共 3 次；200 表示成功，其他状态视为失败 [W4]。
- 去重：有 `MsgId` 的消息按 `MsgId`；事件按 `FromUserName + CreateTime` [W4]。
- 不需要回复时返回 200 + 空 body [W4]。

### 3.4 出站

#### 端点与请求体

`POST https://qyapi.weixin.qq.com/cgi-bin/message/send?access_token=ACCESS_TOKEN` [W2]。

公共字段：

| 字段 | 必填 | 说明 |
|---|---|---|
| `touser` | 否 | 成员 ID，最多 1000 个，竖线分隔；特殊值 `@all` |
| `toparty` | 否 | 部门 ID，最多 100 个 |
| `totag` | 否 | 标签 ID，最多 100 个 |
| `msgtype` | 是 | 见下 |
| `agentid` | 是 | 应用 ID |
| `safe` | 否 | 0/1/2；`2` 仅 `mpnews` 支持 |
| `enable_duplicate_check` | 否 | 0/1，默认 0 |
| `duplicate_check_interval` | 否 | 默认 1800 秒，最大 4 小时 |

`touser`/`toparty`/`totag` 不能同时为空 [W2]。

`msgtype`：`text`、`image`、`voice`、`video`、`file`、`textcard`、`news`、`mpnews`、`markdown`、`miniprogram_notice`、`template_card` [W2]。

要点：

- `text.content` ≤2048 字节，超出截断；支持 `\n` 与 `<a>` 链接 [W2]。
- `markdown.content` ≤2048 字节，UTF-8 [W2]。
- `image/voice/video/file.media_id` 必填；`file` 支持 txt/pdf/doc/docx/ppt/pptx/xls/xlsx/xml/jpg/jpeg/png/bmp/gif [W2]。
- `video` 带 `title` ≤128 字节、`description` ≤512 字节 [W2]。
- `textcard`：`title` ≤128 字符、`description` ≤512 字符、`url` ≤2048 字节、`btntxt` 默认“详情”≤4 字符 [W2]。
- `news`：1–8 条；`title` ≤128 字节、`description` ≤512 字节、`url` ≤2048 字节、`picurl` ≤2048 字节 [W2]。
- `template_card`：类型 `text_notice`/`news_notice`/`button_interaction`/`vote_interaction`/`multiple_interaction`；`response_code` 72 小时有效且只能使用一次 [W2]。

示例：

```json
{
  "touser": "zhangsan",
  "msgtype": "text",
  "agentid": 1000002,
  "text": { "content": "收到" }
}
```

响应：`errcode`、`errmsg`、`invaliduser`、`invalidparty`、`invalidtag`、`unlicenseduser`、`msgid`、`response_code` [W2]。

#### 媒体上传

同微信客服：`/cgi-bin/media/upload`，`type=image|voice|video|file`；图片 10 MB、语音 2 MB/60 秒、视频 10 MB、文件 20 MB；`media_id` 3 天有效 [W5]。

#### 频率限制

- 每应用每天：`账号上限数 × 200 人次/天` [W2]。
- 每成员：超过 `30 次/分钟、1000 次/小时` 会被静默丢弃 [W2]。
- 建议不要在整点 `:00` 或 `:30` 发送 [W2]。

#### 文本长度、错误码、幂等

- 文本 2048 字节；`enable_duplicate_check` + `duplicate_check_interval` 是原生内容去重，默认 1800 秒、最大 4 小时 [W2]。
- `45009` 接口调用超过限制、`45033` 并发超过限制、`-1` 系统繁忙、`42001` token 过期、`40001` secret 不合法、`60020` IP 不在可信列表、`81013` 收件人全部非法 [W6]。
- 可重试分类：`-1`/`45009`/`45033` 可退避重试；`42001` 刷新 token；`40001`/`60020`/`81013` 不重试，先修配置/权限 [W6]。

### 3.5 能力矩阵

| 能力 | 入站 | 出站 | 说明 |
|---|---|---|---|
| 文本 | 是 | 是 | 2048 字节 |
| 图片 | 是 | 是 | `MediaId`/`media_id` |
| 语音 | 是 | 是 | AMR 等 |
| 视频 | 是 | 是 | `MediaId` |
| 文件 | 否 | 是 | 出站支持多种文档格式 |
| 位置 | 是 | 否 | 入站 `location` |
| 链接 | 是 | 否 | 入站有 `link`；出站没有独立 `link` msgtype，链接通过 `textcard`/`news`/`mpnews`/`text` 承载 |
| 图文 | 否 | 是 | `news`/`mpnews` |
| Markdown | 否 | 是 | `markdown` |
| 卡片 | 否 | 是 | `template_card` |
| 群聊 | 否 | 否 | 自建应用无群聊入站 |
| 已读 | 否 | 否 | 无 |
| 撤回 | 否 | 是（API） | 24 小时内按 `msgid` |

来源：[W1][W2][W10]。

### 3.6 无法归一的平台特有字段

- `AgentID`：应用 ID，入站/出站都必须带。
- `FromUserName`：成员 userid，不是 openid；企业内部身份。
- `enable_duplicate_check` / `duplicate_check_interval`：企业微信原生的内容去重参数。
- `safe`：保密消息/水印；`safe=2` 仅 `mpnews`。
- `template_card.response_code`：卡片交互回执，72 小时一次性。
- `invaliduser`/`invalidparty`/`invalidtag`/`unlicenseduser`：部分失败时的收件人诊断字段。

### 3.7 坑

1. **只支持 1:1**；不要拿它做群聊 [W1]。
2. **回调 5 秒/3 次**；处理慢要异步化 [W4]。
3. **`safe=2` 仅 mpnews**；别把保密参数套到所有类型 [W2]。
4. **`touser` 大小写会被统一转小写**；返回的 `invaliduser` 也是小写 [W2]。
5. **每天额度按“账号上限数×200 人次”算**，不是简单的每分钟固定值 [W2]。
6. **撤回只有 24 小时窗口**，且微信插件数据不可撤回 [W10]。

---

## 4. `mp`：微信公众号（仅服务号）

### 4.1 传输形态与接入

- 微信服务器把用户消息/事件以 XML POST 到开发者 URL；开发者在 HTTP 响应体里直接返回被动回复 XML [M1][M3]。
- 三种消息模式：明文、兼容、安全；兼容/安全模式下 URL 带 `encrypt_type=aes` 与 `msg_signature` [M7]。
- URL 验证：GET 带 `signature`、`timestamp`、`nonce`、`echostr`；安全模式还要 `msg_signature`、`encrypt_type=aes` [M7]。

### 4.2 认证与验签

- 明文模式：`signature = sha1(sort(token, timestamp, nonce))` [M7][M10]。
- 安全模式：`msg_signature = sha1(sort(token, timestamp, nonce, Encrypt))`；**不要用 `signature` 验证** [M7]。
- AES：`AESKey = Base64_Decode(EncodingAESKey + "=")`，32 字节；AES-CBC；PKCS#7；明文 `random(16B) + msg_len(4B) + msg + appid` [M7]。官方加密页未明写 IV；微信标准样例以 `AESKey` 前 16 字节为 IV（**未核实**，实现时按官方样例代码核对）。
- 被动回复加密：用请求的 `token/timestamp/nonce/Encrypt` 同样排序 SHA-1；回复包为 `{Encrypt, MsgSignature, TimeStamp, Nonce}`（XML 或 JSON）[M7]。

### 4.3 入站报文

#### 文本（明文）

```xml
<xml>
  <ToUserName><![CDATA[gh_xxxx]]></ToUserName>
  <FromUserName><![CDATA[o_xxxx]]></FromUserName>
  <CreateTime>1348831860</CreateTime>
  <MsgType><![CDATA[text]]></MsgType>
  <Content><![CDATA[this is a test]]></Content>
  <MsgId>1234567890123456</MsgId>
</xml>
```

来源：官方文本样例 [M1]。

#### 安全模式外层

```xml
<xml>
  <ToUserName><![CDATA[gh_xxxx]]></ToUserName>
  <Encrypt><![CDATA[BASE64_CIPHERTEXT]]></Encrypt>
</xml>
```

#### 消息类型与媒体

| MsgType | 额外字段 |
|---|---|
| `text` | `Content` |
| `image` | `PicUrl`、`MediaId` |
| `voice` | `MediaId`、`Format`（amr/speex）、`MediaId16K` |
| `video` | `MediaId`、`ThumbMediaId` |
| `shortvideo` | `MediaId`、`ThumbMediaId` |
| `location` | `Location_X`、`Location_Y`、`Scale`、`Label` |
| `link` | `Title`、`Description`、`Url` |

公共字段：`ToUserName`（公众号微信号）、`FromUserName`（用户 OpenID）、`CreateTime`（Unix 秒）、`MsgType`、`MsgId`（64 位整数）、`MsgDataId`/`Idx`（来自图文时出现）[M1]。

**媒体本身不随报文 AES 加密**：安全模式只加密整段 XML；图片/语音/视频用 `PicUrl` + `MediaId` 引用，需要再调素材下载接口 [M1][M7]。

#### 事件

- `subscribe` / `unsubscribe`
- `SCAN`（已关注用户扫码）
- `LOCATION`（上报地理位置）
- `CLICK`（菜单点击，带 `EventKey`）
- `VIEW`（菜单跳转，`EventKey` 是 URL）
- 其他菜单事件：`scancode_push`、`scancode_waitmsg`、`pic_sysphoto`、`pic_photo_or_album`、`pic_weixin`、`location_select`、`view_miniprogram` [M2]。

事件公共字段：`ToUserName`、`FromUserName`、`CreateTime`、`MsgType=event`、`Event` [M2]。

#### 会话、发送者、时间、消息 ID

| 语义 | 字段 |
|---|---|
| 会话 ID | `FromUserName`（用户 OpenID） |
| 发送者 ID | `FromUserName` |
| 公众号 ID | `ToUserName`（`gh_` 开头） |
| 消息 ID | `MsgId`（64 位整数） |
| 时间 | `CreateTime`，Unix 秒 |

公众号**没有群聊**；所有消息都是公众号与用户 1:1 [M1]。因此群聊样例为 **N/A**。

#### 回执、已读、撤回

- 无已读回执。
- 无撤回事件/接口（在本次核查的接收消息、接收事件、被动回复、客服消息文档中均未出现）。

#### 重试与去重

- 5 秒内无响应会断开并重试，总共 3 次 [M1][M3]。
- 去重：有 `MsgId` 的消息按 `MsgId`；事件按 `FromUserName + CreateTime` [M1][M3]。
- 不能在 5 秒内回复时，返回 `success` 或空字符串；微信不处理也不重试 [M3]。
- 5 秒内没有回复或返回异常数据（如 JSON），微信会给用户下发“该公众号暂时无法提供服务” [M3]。

### 4.4 出站

#### 方式一：被动回复（HTTP 响应）

- 在收到 POST 的同一个 HTTP 响应里返回 XML；5 秒内必须完成 [M3]。
- 回复 XML 公共字段：`ToUserName`（用户 OpenID）、`FromUserName`（公众号微信号）、`CreateTime`、`MsgType` [M3]。
- 类型：`text`（`Content`）、`image`（`Image/MediaId`）、`voice`（`Voice/MediaId`）、`video`（`Video/MediaId` + 可选 `Title`/`Description`）、`music`（`Music/ThumbMediaId` 等）、`news`（`ArticleCount` + `Articles/item`）[M3]。
- 图文条数：用户发文本/图片/语音/视频/图文/位置这六类消息时只能回 1 条；其他场景最多 8 条；超出静默丢弃 [M3]。
- 媒体类回复需要先上传素材（临时或永久均可）[M3]。

示例：

```xml
<xml>
  <ToUserName><![CDATA[o_xxxx]]></ToUserName>
  <FromUserName><![CDATA[gh_xxxx]]></FromUserName>
  <CreateTime>1348831860</CreateTime>
  <MsgType><![CDATA[text]]></MsgType>
  <Content><![CDATA[收到]]></Content>
</xml>
```

#### 方式二：客服消息（异步、48 小时窗）

`POST https://api.weixin.qq.com/cgi-bin/message/custom/send?access_token=ACCESS_TOKEN`；官方注明公众号/服务号需为“仅认证”账号 [M4]。

公共字段：`touser`（OpenID）、`msgtype`；可选 `customservice.kf_account`、`aimsgcontext.is_ai_msg`、`businessid` [M4]。

`msgtype`：`text`、`image`、`voice`、`video`、`music`、`news`、`mpnews`、`mpnewsarticle`、`msgmenu`、`wxcard`、`miniprogrampage` [M4]。

要点：

- `text.content`：当前官方页未给上限；历史口径/多数 SDK 注释为 2048 字节（**未核实**，需以实测为准）。
- `image/voice`：`media_id`。
- `video`：`media_id`、`thumb_media_id`、`title`、`description`。
- `news`：`articles` 最多 1 条。
- `mpnews`：已废弃，超过 1 篇返回 45008 [M4]。
- `mpnewsarticle`：`article_id`。
- `msgmenu`：`list`、`head_content`、`tail_content`。
- `miniprogrampage`：`title`、`appid`、`pagepath`、`thumb_media_id`（建议 520×416）。

示例：

```json
{
  "touser": "o_xxxx",
  "msgtype": "text",
  "text": { "content": "收到" }
}
```

#### 主动消息额度（48 小时窗）

| 用户动作 | 可下发条数 | 有效期 |
|---|---|---|
| 发送消息 | 5 条 | 48 小时 |
| 点击自定义菜单 | 3 条 | 1 分钟 |
| 关注服务号 | 3 条 | 1 分钟 |
| 扫描二维码 | 3 条 | 1 分钟 |

菜单点击只算菜单事件的 3 条/1 分钟，不会产生“用户发消息”的 48 小时额度 [M4][M5]。

#### 媒体上传

`POST https://api.weixin.qq.com/cgi-bin/media/upload?access_token=ACCESS_TOKEN&type=TYPE`，`multipart/form-data`，字段名 `media` [M6]。

| type | 上限 | 格式 |
|---|---|---|
| `image` | 10 MB（页面概览另写 2 MB，官方自身矛盾） | PNG/JPEG/JPG/GIF |
| `voice` | 2 MB | AMR/MP3，播放不超过 60 秒 |
| `video` | 10 MB | MP4 |
| `thumb` | 64 KB | JPG |

响应：`type`、`media_id`、`created_at`；`media_id` 3 天有效 [M6]。

#### 文本长度、频控、错误码、幂等

- 客服消息文本 2048 字节（历史口径；当前官方页未标注，**未核实**）。
- 客服消息日限额：新账号 500000 次/天（测试号 50000）；超限返回 `45009` [M9]。
- 错误码：`45009` 接口调用超过限制；`45015` 回复时间超过限制（48 小时窗关闭/用户取消关注）；`45047` 客服接口下行条数超过上限；`48001` API 未授权；`-1` 系统繁忙；`40001` access_token 无效 [M8]。
- 可重试分类：`-1` 可短暂重试；`45009` 等待日配额恢复；`45015`/`45047`/`48001` 不可重试，需等用户互动、等额度或补权限；`40001` 刷新 token 后重试 [M8][M9]。
- 幂等：公众号客服消息没有客户端幂等键；不要假设重复请求只会发一次（**未核实**，文档未提供幂等参数）。

### 4.5 能力矩阵

| 能力 | 入站 | 出站（被动/客服） | 说明 |
|---|---|---|---|
| 文本 | 是 | 是/是 | 客服消息 2048 字节（历史口径） |
| 图片 | 是 | 是/是 | `MediaId`/`media_id` |
| 语音 | 是 | 是/是 | AMR/MP3 等 |
| 视频 | 是 | 是/是 | `MediaId`/`media_id` |
| 小视频 | 是 | 否 | `shortvideo` 仅入站 |
| 位置 | 是 | 否 | 入站 `location` |
| 链接 | 是 | 否 | 入站 `link`；出站用图文/文本承载 |
| 图文 | 否 | 是/是 | 被动 `news`；客服 `news`/`mpnews`/`mpnewsarticle` |
| 音乐 | 否 | 是/是 | 被动 `music`；客服 `music` |
| 菜单消息 | 否 | 否/是 | 客服 `msgmenu` |
| 小程序卡片 | 否 | 否/是 | 客服 `miniprogrampage` |
| 卡券 | 否 | 否/是 | 客服 `wxcard` |
| Markdown | 否 | 否 | 公众号不支持 |
| 群聊 | 否 | 否 | 公众号无群聊 |
| 已读 | 否 | 否 | 无 |
| 撤回 | 否 | 否 | 无 |

来源：[M1][M2][M3][M4]。

### 4.6 无法归一的平台特有字段

- `ToUserName`：公众号微信号（`gh_` 开头）；`FromUserName`：用户 OpenID。
- `MsgId`：64 位整数；事件没有 `MsgId`，用 `FromUserName + CreateTime` 去重。
- `MsgDataId` / `Idx`：来自图文消息时的数据 ID 与文章序号 [M1]。
- `EventKey` / `Ticket`：菜单/扫码事件参数。
- `MediaId16K`：16K 采样率语音。
- `ArticleCount` / `Articles/item`：被动回复图文结构。
- `customservice.kf_account`：指定客服账号发送。
- `aimsgcontext.is_ai_msg`：AI 生成内容标识。

### 4.7 坑

1. **被动回复只有 5 秒**；超时必须回 `success` 再走客服消息异步回复 [M3]。
2. **48 小时窗只由“用户发消息”触发**；菜单/关注/扫码只有 1 分钟 3 条 [M5]。
3. **`45015` 是窗口关闭**；不要当普通限流重试 [M8]。
4. **`45009` 是日限额**；重试要等窗口/清零，不能立即重试 [M8][M9]。
5. **安全模式必须用 `msg_signature`**；用 `signature` 验签会失败 [M7]。
6. **`mpnews` 已废弃**；不要再作为新设计的主路径 [M4]。
7. **图片上传大小官方自相矛盾**：概览写 2 MB，明细写 10 MB；以实测/后台为准 [M6]。

---

## 5. `feishu`：飞书自建应用

### 5.1 传输形态与接入

- 两种方式：HTTP Webhook（请求 URL）或 WebSocket 长连接；长连接只支持企业自建应用，不需要公网 IP/域名 [F11]。
- 长连接：每个客户端一条连接；事件按集群随机投递到其中一条连接，不是广播；事件需在 3 秒内处理，否则触发超时重推；单应用最多 50 条连接 [F11]。
- Webhook：配置请求 URL，平台 POST 事件 JSON；支持 Encrypt Key 加密 [F1][F9]。

### 5.2 认证与验签

- 事件订阅 v2 的签名头：`X-Lark-Signature`。
- 签名算法：`sha256(X-Lark-Request-Timestamp + X-Lark-Request-Nonce + encrypt_key + raw_body)`，十六进制；必须用**原始请求体**，不能反序列化后再算 [F9]。
- AES 解密：`key = sha256(encrypt_key)` 取 32 字节；Base64 解码 `encrypt` 后，前 16 字节是 IV，其余是 AES-256-CBC 密文 [F9]。
- URL 验证：平台发送 `{"type":"url_verification","challenge":"...","token":"..."}`，原样返回 `{"challenge":"..."}` [F1][F12]。
- 事件 v2 信封：`schema`、`header`、`event`；`header` 含 `event_id`、`event_type`、`create_time`、`token`、`app_id`、`tenant_key` [F1]。
- 应用鉴权：`POST https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal`，body `{app_id, app_secret}`，响应 `{code, tenant_access_token, expire}`；之后 `Authorization: Bearer <token>` [F10]。

### 5.3 入站报文

#### 群聊（官方样例，节选）

```json
{
  "schema": "2.0",
  "header": {
    "event_id": "5e3702a84e847582be8db7fb73283c02",
    "event_type": "im.message.receive_v1",
    "create_time": "1608725989000",
    "token": "rvaYgkND1GOiu5MM0E1rncYC6PLtF7JV",
    "app_id": "cli_9f5343c580712544",
    "tenant_key": "2ca1d211f64f6438"
  },
  "event": {
    "sender": {
      "sender_id": {
        "union_id": "on_8ed6...",
        "user_id": "e33ggbyz",
        "open_id": "ou_84aad..."
      },
      "sender_type": "user",
      "tenant_key": "736588c9260f175e"
    },
    "message": {
      "message_id": "om_5ce6d572455d361153b7cb51da133945",
      "root_id": "om_5ce6d572455d361153b7cb5xxfsdfsdfdsf",
      "parent_id": "om_5ce6d572455d361153b7cb5xxfsdfsdfdsf",
      "create_time": "1609073151345",
      "update_time": "1687343654666",
      "chat_id": "oc_5ce6d572455d361153b7xx51da133945",
      "thread_id": "omt_d4be107c616",
      "chat_type": "group",
      "message_type": "text",
      "content": "{\"text\":\"@_user_1 hello\"}",
      "mentions": [
        {
          "key": "@_user_1",
          "id": { "union_id": "on_8ed6...", "user_id": "e33ggbyz", "open_id": "ou_84aad..." },
          "mentioned_type": "user",
          "name": "Tom",
          "tenant_key": "736588c9260f175e"
        }
      ]
    }
  }
}
```

来源：官方事件样例 [F1]。

#### 私聊

同一事件 `im.message.receive_v1`，差异：

- `message.chat_type` 为 `p2p`。
- `message.chat_id` 仍是 `oc_` 开头的会话 ID。
- 发送者仍是 `sender.sender_id.open_id`。
- `mentions` 通常为空。

按官方字段构造的最小私聊样例：

```json
{
  "schema": "2.0",
  "header": {
    "event_id": "event_xxx",
    "event_type": "im.message.receive_v1",
    "create_time": "1609073151345",
    "token": "verification_token",
    "app_id": "cli_xxx",
    "tenant_key": "tenant_xxx"
  },
  "event": {
    "sender": {
      "sender_id": { "open_id": "ou_xxx" },
      "sender_type": "user",
      "tenant_key": "tenant_xxx"
    },
    "message": {
      "message_id": "om_xxx",
      "create_time": "1609073151345",
      "chat_id": "oc_xxx",
      "chat_type": "p2p",
      "message_type": "text",
      "content": "{\"text\":\"你好\"}"
    }
  }
}
```

（字段语义来自官方文档对 `chat_type` 的 `p2p`/`group` 枚举与事件字段表 [F1]。）

#### 消息类型与媒体

`message_type` 与 `content`（`content` 是 **JSON 字符串**）：

| message_type | content JSON |
|---|---|
| `text` | `{"text":"..."}` |
| `post` | `{"zh_cn":{"title":"...","content":[[{"tag":"text","text":"..."}, ...]]}}` |
| `image` | `{"image_key":"img_v2_xxx"}` |
| `file` | `{"file_key":"file_v2_xxx"}` |
| `audio` | `{"file_key":"file_v2_xxx"}` |
| `media` | `{"file_key":"file_v2_xxx","image_key":"img_v2_xxx"}` |
| `sticker` | `{"file_key":"file_v2_xxx"}` |
| `interactive` | `{"type":"card","data":{"card_id":"..."}}` 或 `{"type":"template","data":{...}}` 或原始卡片 JSON |

来源：[F4]。

- `content` 里文本支持 `\n`、`<at user_id="ou_xxx">Name</at>`、`<at user_id="all">所有人</at>`、`**bold**`、`<i>`、`<u>`、`<s>`、`[label](url)` [F4]。
- `post` 的节点标签：`text`、`a`、`at`、`img`、`media`、`emotion`、`hr`、`code_block`、`md` [F4]。
- 图片/文件必须先上传拿 `image_key`/`file_key` [F5][F6]。

#### 会话、发送者、时间、消息 ID

| 语义 | 字段 |
|---|---|
| 消息 ID | `message.message_id`（`om_` 开头） |
| 会话 ID | `message.chat_id`（`oc_` 开头） |
| 会话类型 | `message.chat_type`：`p2p` / `group` |
| 发送者 ID | `sender.sender_id.open_id`（推荐）；另有 `union_id`/`user_id` |
| 发送者类型 | `sender.sender_type`：`user` / `bot` |
| 时间 | `message.create_time`，毫秒字符串 |
| 回复关系 | `message.root_id` / `message.parent_id`（仅回复消息有） |
| 话题 | `message.thread_id`（仅话题消息有） |
| 提及 | `message.mentions[]`：`key`、`id`、`mentioned_type`、`name`、`tenant_key` |

- `sender.sender_type` 为 `user` 或 `bot`；接入方应显式过滤（现有实现只处理 `user`，见 `packages/provider-feishu/index.js:163`）。

#### 回执、已读、撤回

- 已读事件：`im.message.message_read_v1`，仅当用户阅读机器人发送的**单聊**消息时触发；`event.reader.reader_id`、`event.read_time`、`event.message_id_list[]` [F7]。
- 撤回事件：`im.message.recalled_v1`；`event.message_id`、`event.chat_id`、`event.recall_time`、`event.recall_type`（`message_owner`/`group_owner`/`group_manager`/`enterprise_manager`）[F8]。

#### 重试与去重

- 官方明确：重复推送可能发生，**按 `message_id` 去重，不要依赖 `event_id`** [F1]。
- 长连接事件 3 秒内未处理会超时重推；Webhook 也应快速返回 200 [F11]。
- 事件处理失败可返回非 2xx 让平台重试（具体重试策略以事件订阅配置为准；**未核实**细粒度次数）。

### 5.4 出站

#### 发送消息

`POST https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=...` [F2]。

| 字段 | 位置 | 必填 | 说明 |
|---|---|---|---|
| `receive_id_type` | query | 是 | `open_id`/`union_id`/`user_id`/`email`/`chat_id` |
| `receive_id` | body | 是 | 与 type 匹配；用户推荐 `open_id` |
| `msg_type` | body | 是 | `text`/`post`/`image`/`file`/`audio`/`media`/`sticker`/`interactive`/`share_chat`/`share_user`/`system` |
| `content` | body | 是 | JSON 字符串；文本 ≤150 KB，卡片/富文本 ≤30 KB |
| `uuid` | body | 否 | 幂等键：相同值 1 小时内最多成功一次；≤50 字符 |

示例：

```json
{
  "receive_id": "oc_xxxx",
  "msg_type": "text",
  "content": "{\"text\":\"收到\"}",
  "uuid": "allbot-msg-123"
}
```

响应：`code`、`msg`、`data.message_id`、`data.chat_id`、`data.msg_type`、`data.create_time` 等 [F2]。

#### 回复消息

`POST https://open.feishu.cn/open-apis/im/v1/messages/{message_id}/reply` [F3]。

字段：`msg_type`、`content`、`reply_in_thread`、`uuid`；`uuid` 同样 1 小时内幂等 [F3]。

#### 媒体上传

- 图片：`POST https://open.feishu.cn/open-apis/im/v1/images`，multipart `image_type=message` + `image`；最大 10 MB；返回 `data.image_key` [F5]。
- 文件：`POST https://open.feishu.cn/open-apis/im/v1/files`，multipart `file_type`（`opus`/`mp4`/`pdf`/`doc`/`xls`/`ppt`/`stream`）+ `file_name` + `file`；≤30 MB；返回 `data.file_key` [F6]。
- `file_type=opus` 要求音频先转 OPUS；其他未知格式用 `stream` [F6]。

#### 频率限制、错误码、幂等

- 发送消息：1000 次/分钟、50 次/秒；单用户/单群 5 QPS（群内所有机器人共享）[F2]。
- `uuid` 1 小时内幂等 [F2][F3]。
- 常见错误：`230001` 参数无效、`230002` 机器人不在群、`230006` 机器人能力关闭、`230013` 不在可用范围/离职、`230020` 触发限流、`230022` 内容敏感、`230025` 内容过长、`230027` 缺少权限、`230034` receive_id 错误、`230035` 发送权限不足 [F2]。
- 可重试：`230020`（限流，退避）、HTTP 429/5xx；不可重试：`230002`/`230006`/`230013`/`230025`/`230027`/`230034`/`230035`。

### 5.5 能力矩阵

| 能力 | 私聊 | 群聊 | 说明 |
|---|---|---|---|
| 文本 | 收/发 | 收/发 | `text` |
| 富文本 post | 收/发 | 收/发 | `post`，含 `md` 节点 |
| 图片 | 收/发 | 收/发 | `image_key` |
| 文件 | 收/发 | 收/发 | `file_key`；上传 30 MB |
| 语音 audio | 收/发 | 收/发 | `file_key`，OPUS |
| 视频 media | 收/发 | 收/发 | `file_key` + `image_key` 封面 |
| 表情 sticker | 收/发 | 收/发 | 只能发机器人收到过的表情 |
| 卡片 interactive | 收/发 | 收/发 | 卡片 JSON/模板 |
| 分享群/用户 | 发 | 发 | `share_chat`/`share_user` |
| @ 提及 | 收/发 | 收/发 | 文本 `<at>` 或 post `at` 节点 |
| 引用回复 | 收/发 | 收/发 | `root_id`/`parent_id` + reply 端点 |
| 话题 thread | 收/发 | 收/发 | `thread_id` + `reply_in_thread` |
| 已读 | 收（事件） | 否 | 仅单聊 |
| 撤回 | 收（事件） | 收（事件） | `im.message.recalled_v1` |

来源：[F1][F2][F3][F4][F7][F8]。

### 5.6 无法归一的平台特有字段

- `message_id`（`om_`）、`chat_id`（`oc_`）、`thread_id`（`omt_`）、`root_id`/`parent_id`：飞书的回复/话题树。
- `sender.sender_id` 三件套：`open_id` / `union_id` / `user_id`；跨应用稳定的是 `union_id`，应用内推荐 `open_id` [F1]。
- `mentions[].key`：正文里的占位符（如 `@_user_1`），需要与 `id` 映射。
- `message.content` 是 JSON **字符串**，不是对象。
- `uuid`：飞书原生幂等键（1 小时）。
- `event_id` 不能用于消息去重，官方明确要用 `message_id` [F1]。
- `tenant_key`：租户标识。
- `reply_in_thread` / `thread_id`：话题回复。

### 5.7 坑

1. **`content` 是字符串**；直接当对象取字段会失败 [F4]。
2. **去重按 `message_id`，不是 `event_id`** [F1]。
3. **长连接是随机投递，不是广播**；多实例部署时不要假设每个实例都能收到同一条事件 [F11]。
4. **事件 3 秒处理窗口**；慢业务要异步化 [F11]。
5. **已读回执只支持单聊**；群聊没有 [F7]。
6. **`uuid` 1 小时幂等**；超过 1 小时的重复请求仍可能重发 [F2]。
7. **文本 150 KB、卡片 30 KB**；超长错误 `230025` [F2][F3]。

---

## 6. `dingtalk`：钉钉 Stream 模式

### 6.1 传输形态与接入

- Stream 模式：应用主动向钉钉建立 WebSocket 长连接，不需要公网回调；也支持 HTTP 回调（带 `timestamp`/`sign` 头）[D1][D9]。
- 建连：
  1. `POST https://api.dingtalk.com/v1.0/gateway/connections/open`
  2. body：`clientId`、`clientSecret`、`subscriptions[]`（`{type, topic}`）、`ua`、可选 `localIp`
  3. 返回 `endpoint` + `ticket`；`ticket` 90 秒有效且只能使用一次
  4. WebSocket 连接 `GET {endpoint}?ticket={ticket}`，`Upgrade: websocket`
- 机器人消息 topic：`/v1.0/im/bot/messages/get`；卡片回调 topic：`/v1.0/card/instances/callback`；事件订阅 topic 用 `*` [D9][D13]。

来源：[D9]；SDK 常量与实现见 [D13]。

### 6.2 认证与验签

- Stream 模式：TLS + `clientId`/`clientSecret` 换 `ticket`；推送帧本身不额外签名 [D9]。
- HTTP 回调模式：请求头 `timestamp`（毫秒）与 `sign`；签名算法：
  - 待签串 `timestamp + "\n" + appSecret`
  - 用 `appSecret` 作 key 做 `HmacSHA256`
  - 结果 Base64
  - 时间戳与当前时间相差超过 1 小时拒绝 [D1]。
- 企业内部应用 token：`POST https://api.dingtalk.com/v1.0/oauth2/accessToken`，body `{appKey, appSecret}`，响应 `{accessToken, expireIn}`（默认 7200 秒）；请求头 `x-acs-dingtalk-access-token` [D8]。

### 6.3 入站报文

#### Stream 帧结构

```json
{
  "specVersion": "1.0",
  "type": "CALLBACK",
  "headers": {
    "topic": "/v1.0/im/bot/messages/get",
    "contentType": "application/json",
    "messageId": "213d841d_972_1898bb26334_70a7",
    "time": 1695199269062
  },
  "data": "{\"conversationId\":\"cid...\",\"msgtype\":\"text\",...}"
}
```

- `type`：`SYSTEM` / `EVENT` / `CALLBACK` [D9]。
- `data` 是 JSON **字符串**，不是对象 [D9]。
- `headers.messageId` 必须在 ACK 中原样回传 [D9]。

ACK：

```json
{
  "code": 200,
  "message": "OK",
  "headers": {
    "messageId": "213d841d_972_1898bb26334_70a7",
    "contentType": "application/json"
  },
  "data": "{\"response\":null}"
}
```

- 机器人回调的 `data` 不使用，返回 `{"response":null}`；事件订阅的 `data` 为 `{"status":"SUCCESS"}` 或 `{"status":"LATER"}` [D9]。
- `code`：200 成功、404 topic 不存在（仅诊断）、500 内部错误 [D9]。

#### 群聊机器人消息（官方样例，节选）

```json
{
  "conversationId": "cidjMOsz******AhS4Jg==",
  "atUsers": [{ "dingtalkId": "$:LWCP_v1:$v*********f1+2ow21Zzg" }],
  "chatbotCorpId": "ding9f50*****6741",
  "chatbotUserId": "$:LWCP_v1:$v*********1+2ow21Zzg",
  "msgId": "msg2*****p+w==",
  "senderNick": "小钉",
  "isAdmin": true,
  "senderStaffId": "452523285939877041",
  "sessionWebhookExpiredTime": 1695204671648,
  "createAt": 1695199269062,
  "conversationType": "2",
  "senderId": "$:LWCP_v1:$C*********pnNGsP0HS+",
  "conversationTitle": "统一应用模型-测试群",
  "isInAtList": true,
  "sessionWebhook": "https://oapi.dingtalk.io/robot/sendBySession?session=...",
  "text": { "content": " 你好" },
  "robotCode": "ding1f*******dabddc",
  "msgtype": "text"
}
```

来源：官方接收消息字段与示例 [D1]。

#### 私聊

同一结构，差异：

- `conversationType` 为 `"1"`（单聊）[D1]。
- `conversationTitle` 不返回（仅群聊有）[D1]。
- 语音/文件/视频仅单聊可入站；群聊 @ 场景不支持这三类 [D1]。

按官方字段构造的最小私聊样例：

```json
{
  "conversationId": "cid_xxx",
  "msgId": "msg_xxx",
  "senderId": "$:LWCP_v1:$xxx",
  "senderStaffId": "452523285939877041",
  "senderNick": "小钉",
  "conversationType": "1",
  "createAt": 1695199269062,
  "sessionWebhook": "https://oapi.dingtalk.io/robot/sendBySession?session=...",
  "sessionWebhookExpiredTime": 1695204671648,
  "text": { "content": "你好" },
  "msgtype": "text",
  "robotCode": "ding_xxx"
}
```

#### 消息类型与媒体

- 入站 `msgtype`：`text`、`richText`、`picture`、`audio`、`video`、`file` [D1]。
- `text.content.content`：文本。
- `richText.content.richText[]`：文本项 `text`，图片项 `downloadCode` + `type:"picture"`。
- `picture.content.downloadCode`。
- `audio.content`：`duration`、`downloadCode`、`recognition`（语音转文字）。
- `video.content`：`duration`、`downloadCode`、`videoType`。
- `file.content`：`downloadCode`、`fileName`。
- 所有 `downloadCode` 通过 `POST https://api.dingtalk.com/v1.0/robot/messageFiles/download` 换取 `downloadUrl` 临时链接；请求体 `{downloadCode, robotCode}` [D7]。
- **群聊 @ 限制**：语音、文件、视频在群聊 @ 场景不支持；图片和富文本可以 [D1]。

#### 会话、发送者、时间、消息 ID

| 语义 | 字段 |
|---|---|
| 消息 ID | `msgId` |
| 会话 ID | `conversationId` |
| 会话类型 | `conversationType`：`"1"` 单聊、`"2"` 群聊 |
| 群名 | `conversationTitle`（仅群聊） |
| 发送者 ID | `senderId`（加密）；企业内部成员用 `senderStaffId`（userid） |
| 发送者昵称 | `senderNick` |
| 企业 | `senderCorpId`；机器人企业 `chatbotCorpId` |
| 时间 | `createAt`，毫秒 |
| 是否 @ 机器人 | `isInAtList` |
| @ 列表 | `atUsers[]`：官方只列 `dingtalkId`（加密发送者 ID）；`staffId` 未在官方接收消息页出现（**未核实**） |
| 会话 webhook | `sessionWebhook` |
| webhook 过期 | `sessionWebhookExpiredTime`，毫秒 |
| 机器人 | `robotCode` |

#### 回执、已读、撤回

- 本次核查的接收消息/Stream 协议未给出推送式已读事件；已读通过 API 按 `processQueryKey` 查询（如“批量查询机器人单聊消息是否已读”）[D11]。是否存在单独的已读事件订阅，**未核实**。
- 撤回通过 API 按 `processQueryKey` 批量撤回群聊/单聊消息；撤回后查询已读状态可能返回 `RECALLED` [D12]。
- `processQueryKey` 是发送接口返回的加密消息 ID，用于已读/撤回 [D4][D5]。

#### 重试与去重

- 事件订阅：未 ACK 或超时会重推；即使 ACK，网络抖动仍可能重复，需要按 `eventId`/`messageId` 幂等 [D9]。
- 机器人消息回调：官方明确是 **fire-and-forget**，不会因超时重推 [D9]。
- 其他推送：ACK 主要用于诊断，不回复不影响业务 [D9]。

### 6.4 出站

#### 方式一：sessionWebhook 回复

- 机器人消息体带 `sessionWebhook`；直接 POST 到该 URL 即可回复，有效期以消息体中的 `sessionWebhookExpiredTime`（毫秒时间戳）为准 [D1][D2]。官方 SDK 示例在 POST 时还带了 `x-acs-dingtalk-access-token`；该头是否必需，官方接收消息页未明确说明（**未核实**）。
- 支持的消息类型（企业内部机器人）：`text`、`link`、`markdown`、`actionCard`、`feedCard` [D2]。

文本：

```json
{
  "msgtype": "text",
  "text": { "content": "收到" },
  "at": {
    "atMobiles": ["180xxxxxx"],
    "atUserIds": ["user123"],
    "isAtAll": false
  }
}
```

- `at` 可选；要真正 @ 到人，`text.content` 里还要包含 `@手机号` 或 `@userId` [D2]。
- link：`{msgtype:"link", link:{text,title,picUrl,messageUrl}}`；`title/text/messageUrl` 必填，`picUrl` 可选 [D2]。
- markdown：`{msgtype:"markdown", markdown:{title,text}}`；`title` 是会话列表预览，`text` 是 markdown 正文 [D2]。
- actionCard：整体跳转 `{title,text,singleTitle,singleURL}`；独立跳转 `{title,text,btnOrientation,btns:[{title,actionURL}]}` [D2]。
- feedCard：`{feedCard:{links:[{title,messageURL,picURL}]}}` [D2]。
- **注意**：`sessionWebhook` 回复只支持上述 5 类；图片/语音/视频/文件必须走 OpenAPI 的 `sampleImageMsg`/`sampleAudio`/`sampleVideo`/`sampleFile`（`msgKey` + `msgParam`）[D2][D3]。

#### 方式二：OpenAPI 主动发送

- 群聊：`POST https://api.dingtalk.com/v1.0/robot/groupMessages/send`；body：`robotCode`、`openConversationId`、`msgKey`、`msgParam`（JSON 字符串，≤15000 字节）[D4]。
- 单聊批量：`POST https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend`；body：`robotCode`、`userIds`（每次最多 20 个）、`msgKey`、`msgParam` [D5]。
- Header：`x-acs-dingtalk-access-token` [D4][D5]。
- `msgKey` 常用：`sampleText`、`sampleMarkdown`、`sampleImageMsg`、`sampleLink`、`sampleActionCard`（1–6）、`sampleAudio`、`sampleFile`、`sampleVideo` [D3]。
- `msgParam` 示例：`sampleText` → `{"content":"..."}`；`sampleMarkdown` → `{"title":"...","text":"..."}`；`sampleImageMsg` → `{"photoURL":"..."}`；`sampleFile` → `{"mediaId":"...","fileName":"...","fileType":"..."}` [D3]。
- 响应：`processQueryKey`；批量单聊还会返回 `invalidStaffIdList`、`flowControlledStaffIdList` [D4][D5]。

#### 媒体上传

`POST https://oapi.dingtalk.com/media/upload?access_token=...`，multipart，字段名 `media`，body `type` [D6]。

| type | 上限 | 格式 |
|---|---|---|
| `image` | 20 MB | jpg/gif/png/bmp |
| `voice` | 2 MB | amr/mp3/wav |
| `video` | 20 MB | mp4 |
| `file` | 20 MB | doc/docx/xls/xlsx/ppt/pptx/zip/pdf/rar |

响应：`errcode`、`errmsg`、`type`、`media_id`、`created_at`；`media_id` 可复用，但仅能在钉钉客户端内使用 [D6]。

#### 频率限制、错误码、幂等

- `msgParam` ≤15000 字节 [D4]。
- 限流错误：`send.too.fast`、`send.byToken.tooFast`、`too.many.group`、`too.many.people`；批量单聊每次最多 20 个 userId [D4][D5]。
- **文档漂移**：批量单聊正文写“每次最多传 20 个”，但同一页的 `invalidParameter.userIds.overMax` 错误说明又写上限 100 [D5]。按更保守的 20 个设计。
- 可重试：`system.error`（HTTP 500）、`send.too.fast`（退避）、`token.invalid`（刷新 token 后重试）；不可重试：`invalidParameter.*`、`miss.param.*`、`bot.stopped`、`bot.forbidden.sendMessage`、`conversation.org.notMatch` [D4][D5]。
- 幂等：发送接口没有客户端幂等键；`processQueryKey` 是响应产物，不是请求幂等键 [D4][D5]。

### 6.5 能力矩阵

| 能力 | 单聊 | 群聊 | 说明 |
|---|---|---|---|
| 文本 | 收/发 | 收（@）/发 | sessionWebhook / sampleText |
| 富文本 richText | 收 | 收（@） | 入站；出站用 markdown |
| 图片 | 收/发 | 收（@）/发 | 入站 `downloadCode`；出站 `sampleImageMsg` 用 `photoURL` |
| 语音 | 收/发 | 收 `-` | 语音在群聊 @ 不支持入站；出站 `sampleAudio` |
| 视频 | 收/发 | 收 `-` | 视频在群聊 @ 不支持入站；出站 `sampleVideo` |
| 文件 | 收/发 | 收 `-` | 文件在群聊 @ 不支持入站；出站 `sampleFile` |
| 链接 | 收（richText）/发 | 收/发 | 出站 `link` |
| Markdown | 否 | 发 | `markdown` / `sampleMarkdown` |
| ActionCard | 否 | 发 | 1–6 个按钮 |
| FeedCard | 否 | 发 | `links[]` |
| @ 提及 | 收/发 | 收/发 | `atUsers` / `at.atUserIds` |
| 引用回复 | 否 | 否 | 无原生引用 |
| 已读 | 查询 API | 查询 API | 按 `processQueryKey` |
| 撤回 | API | API | 按 `processQueryKey` |

来源：[D1][D2][D3][D4][D5][D11][D12]。

### 6.6 无法归一的平台特有字段

- `sessionWebhook` / `sessionWebhookExpiredTime`：会话级临时回复 URL，是钉钉机器人最独特的回复通道。
- `conversationType`：字符串 `"1"`/`"2"`，不是数字。
- `senderId` 是加密 ID；`senderStaffId` 才是企业内部 userid。
- `conversationId` 与 `openConversationId`：Stream 入站用 `conversationId`，OpenAPI 主动发群消息用 `openConversationId`；两者关系需要转换/确认（**未核实**，文档未在同一页给出映射规则）。
- `chatbotCorpId` / `chatbotUserId` / `robotCode`：机器人身份三件套。
- `processQueryKey`：发送后用于已读/撤回的加密消息 ID。
- `msgKey` + `msgParam`：模板化消息，不是直接传 `msgtype` 对象。
- `downloadCode`：入站媒体临时下载码，需再换 `downloadUrl`。
- `isInAtList` / `atUsers`：群聊 @ 状态。

### 6.7 坑

1. **`data` 是 JSON 字符串**；要先 `JSON.parse` [D9]。
2. **ACK 必须回传 `messageId`**；否则事件会重推 [D9]。
3. **机器人回调不重推**；不要依赖“没收到会再来一次” [D9]。
4. **群聊 @ 不支持语音/文件/视频入站**；设计统一媒体能力时必须按会话类型降级 [D1]。
5. **sessionWebhook 有有效期**；过期后必须改走 OpenAPI 主动发送 [D1][D2]。
6. **`msgParam` 是字符串**，且 ≤15000 字节；不是对象 [D4]。
7. **`senderId` 不是 userid**；要拿企业内部身份用 `senderStaffId` [D1]。
8. **`conversationId` 与 `openConversationId` 不要混用**；入站/出站字段名不同 [D1][D4]。

---

## 7. 跨渠道共性结论

### 7.1 六家都有的字段（可以作为统一协议的最小公共集）

| 统一语义 | QQ | 企微客服 | 企微应用 | 公众号 | 飞书 | 钉钉 |
|---|---|---|---|---|---|---|
| 平台消息 ID | `d.id`（顶层 `id` 是事件 ID） | `msgid` | `MsgId` | `MsgId` | `message.message_id` | `msgId` |
| 会话 ID | `group_openid` / `user_openid` / `channel_id` | `external_userid` + `open_kfid` | `FromUserName` | `FromUserName` | `message.chat_id` | `conversationId` |
| 发送者 ID | `author.*_openid` / `author.id` | `external_userid` / `servicer_userid` | `FromUserName` | `FromUserName` | `sender.sender_id.open_id` | `senderId` / `senderStaffId` |
| 时间 | `timestamp`（RFC3339） | `send_time`（秒） | `CreateTime`（秒） | `CreateTime`（秒） | `create_time`（毫秒） | `createAt`（毫秒） |
| 文本 | `content` | `text.content` | `Content` | `Content` | `content` JSON 字符串里的 `text` | `text.content` |
| 消息类型 | `msg_type`（出站）/事件类型（入站） | `msgtype` | `MsgType` | `MsgType` | `message_type` | `msgtype` |
| 会话类型 | 由事件类型区分 | 固定 1:1 | 固定 1:1 | 固定 1:1 | `chat_type` | `conversationType` |
| 回复目标 | `msg_id` | 48 小时窗内直接发 | 无回复上下文 | 被动回复在同一 HTTP 响应 | `root_id`/`parent_id` | `sessionWebhook` |

结论：**只有“消息 ID、发送者 ID、会话 ID、时间、文本、消息类型”是六家都有的；连“会话类型”都不是六家都有（三家只有 1:1）。**

### 7.2 各家独有、无法无损归一的字段

| 渠道 | 独有概念 | 为什么不能硬塞进通用字段 |
|---|---|---|
| QQ | `msg_seq`、`group_openid`、`member_openid`、`guild_id`/`channel_id`、`keyboard`、`ark`、`embed`、`attachments[].content_type` | `msg_seq` 是 QQ 被动回复幂等键；频道/群/私聊是三套 ID 体系 |
| 企微客服 | `open_kfid`、`origin`、`cursor`/`next_cursor`、`welcome_code`/`msg_code`、`servicer_userid`、`fail_type` | 会话是“客户 × 客服账号”，拉取是游标增量模型 |
| 企微应用 | `AgentID`、`enable_duplicate_check`、`safe`、`template_card.response_code`、`invaliduser`/`invalidparty` | 应用身份与内容去重是企业微信特有 |
| 公众号 | `ToUserName`（`gh_`）、`MsgDataId`/`Idx`、`EventKey`/`Ticket`、`MediaId16K`、`customservice.kf_account` | 64 位 `MsgId`、事件去重键、图文数据 ID 都是微信生态特有 |
| 飞书 | `root_id`/`parent_id`/`thread_id`、`sender_id` 三件套、`mentions[].key`、`uuid`、`tenant_key` | 回复/话题树、提及占位符、幂等键是飞书消息模型的核心 |
| 钉钉 | `sessionWebhook`、`conversationType` 字符串、`senderStaffId`、`processQueryKey`、`msgKey`+`msgParam`、`downloadCode`、`isInAtList` | 回复靠临时 webhook；发送是模板化；媒体靠临时下载码 |

### 7.3 必须做能力降级的点

| 能力 | 支持方 | 不支持/受限方 | 降级建议 |
|---|---|---|---|
| 群聊 | QQ（仅 @）、飞书、钉钉 | 企微客服、企微应用、公众号（均无群聊） | 统一 `chat.type=dm`；群聊消息只投递给支持群聊的渠道 |
| 已读回执 | 飞书（仅单聊） | 其余五家 | 统一 `message.read` 事件，只有飞书产生；其他渠道不承诺 |
| 撤回 | 飞书（事件）、企微客服（事件）、企微应用（API）、钉钉（API） | QQ 群/C2C 未见、公众号无 | 统一 `message.deleted`；无能力的渠道入站不产生，出站拒绝或记录 |
| Markdown | QQ、企微应用、钉钉、飞书（post/md） | 企微客服、公众号 | 降级为纯文本；按平台子集转换，失败回 plain |
| 卡片/按钮 | QQ keyboard/ark、企微应用 template_card、飞书 interactive、钉钉 actionCard | 企微客服、公众号 | 降级为 `fallbackText`；或按渠道能力只发文本+链接 |
| 文件 | 企微客服、企微应用、飞书、钉钉（单聊） | QQ（出站未开放）、公众号（无文件） | 有文件能力才发；否则转链接/文本提示 |
| 语音 | QQ、企微客服、企微应用、公众号、飞书、钉钉 | 钉钉群聊 @ 不支持入站 | 按 `chat.type` 和渠道能力降级 |
| 视频 | QQ、企微客服、企微应用、公众号、飞书、钉钉 | 钉钉群聊 @ 不支持入站 | 同上 |
| 主动消息 | 飞书、钉钉 | QQ 已停止主动推送；企微客服/公众号 48 小时窗；企微应用有日额度 | 统一 `send` 返回 `retryable/blocked`，不要假设随时可发 |
| 原生幂等 | QQ `msg_id+msg_seq`、企微应用 duplicate check、飞书 `uuid` | 企微客服（仅唯一性，无时间窗）、公众号、钉钉（无请求幂等键） | 统一层生成 `idempotencyKey`，渠道不支持时由 AllBot 侧去重 |

**媒体表示对照（补充）**

| 渠道 | 入站媒体 | 出站媒体 | 传输加密与媒体的关系 |
|---|---|---|---|
| QQ | `attachments[].url` | 先上传换 `file_info`，再 `media.file_info` | URL/`file_info`，无报文级 AES |
| 企微客服 | `media_id` | 先传临时素材得 `media_id` | XML 整体 AES；媒体用 `media_id` |
| 企微应用 | `PicUrl` + `MediaId` | 先传临时素材得 `media_id` | XML 整体 AES；媒体用 URL/`MediaId` |
| 公众号 | `PicUrl` + `MediaId` | 先传临时素材得 `media_id` | XML 整体 AES；媒体用 URL/`MediaId` |
| 飞书 | `image_key` / `file_key` | 先上传得 `image_key`/`file_key` | 事件可加密；媒体 key 不加密 |
| 钉钉 | `downloadCode` → `downloadUrl` | `photoURL` 或 `mediaId` | 无报文级加密；媒体用临时链接/`media_id` |



### 7.4 统一协议必须包含的字段清单

结合六家证据，建议统一消息至少包含以下字段（命名与现有 `message-model-comparison.md` 的建议保持一致）：

**消息级**

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `messageId` | string | 是 | AllBot 内部消息 ID |
| `nativeId` | string | 是 | 平台消息 ID；QQ `d.id`、企微 `msgid`/`MsgId`、飞书 `message_id`、钉钉 `msgId` |
| `platform` | string | 是 | `qqbot`/`wecom_kf`/`wecom`/`mp`/`feishu`/`dingtalk` |
| `accountId` | string | 是 | AllBot 账号 |
| `direction` | `inbound`/`outbound` | 是 | 方向 |
| `chat` | object | 是 | `{id, type, nativeId, name?, threadId?}` |
| `sender` | object | 是 | `{id, nativeId, name?, type, tenantId?}` |
| `occurredAt` | ISO string | 是 | 平台时间；秒/毫秒统一转 ISO |
| `receivedAt` | ISO string | 是 | AllBot 接收时间 |
| `segments` | array | 是 | 有序段数组；文本、图片、文件、卡片等 |
| `text` | string | 是 | 确定性纯文本摘要，供搜索/通知/降级 |
| `replyTo` | object? | 否 | `{messageId?, nativeMessageId?, rootId?, parentId?, threadId?, mode}` |
| `mentions` | array | 否 | `[{id?, nativeId?, name?, key?, isAll?}]` |
| `event` | object? | 否 | 事件消息：`{type, subtype, data}` |
| `raw` | object | 是 | 平台原始报文（脱敏后） |
| `dedupKey` | string | 是 | 入站去重键；优先平台消息 ID |
| `idempotencyKey` | string? | 否 | 出站幂等键；渠道支持时映射到 `msg_seq`/`uuid`/duplicate check |

**`chat` 子对象**

- `chat.id`：统一会话 ID。
- `chat.type`：`dm` / `group` / `channel`。
- `chat.nativeId`：平台会话 ID（QQ `group_openid`/`channel_id`、企微客服 `external_userid+open_kfid`、企微应用/公众号 `FromUserName`、飞书 `chat_id`、钉钉 `conversationId`）。
- `chat.name`：群名/标题（钉钉 `conversationTitle`、飞书群名等）。
- `chat.threadId`：话题/线程（飞书 `thread_id`）。

**`sender` 子对象**

- `sender.id`：统一联系人 ID。
- `sender.nativeId`：平台 ID。
- `sender.name`：昵称/群名片。
- `sender.type`：`user` / `bot` / `system`。
- `sender.tenantId`：企业/租户（飞书 `tenant_key`、企微 `corpid`、钉钉 `senderCorpId`）。

**媒体引用（所有媒体段共用）**

- `kind`：`url` / `native` / `uploadId` / `data`，四选一。
- `url` / `native.id` / `uploadId` / `data`：恰好一个。
- `mime`、`size`：必填。
- `filename`：文件段必填。
- `width`/`height`：图片/视频。
- `durationMs`：音频/视频。
- `expiresAt`：平台临时链接/`media_id`/`file_info` 的过期时间（QQ `ttl`、企微 3 天、飞书 key、钉钉 `downloadUrl` 过期）。
- `sha256`：落盘/缓存时必填。
- `thumbnail`：可选。

**必须建模的“渠道能力”元数据**

- `capabilities.chatTypes`：`dm`/`group`/`channel`。
- `capabilities.segments.inbound/outbound`：支持哪些段。
- `capabilities.media.maxBytes`：按段类型。
- `capabilities.reply.windowMs`：QQ 60 分钟/5 分钟、企微客服/公众号 48 小时、飞书/钉钉无固定窗口。
- `capabilities.reply.maxReplies`：QQ 5 次、企微客服 5 条。
- `capabilities.idempotency`：`native` / `none`。
- `capabilities.events`：`read`/`recall`/`enter_session` 等。

**不建议放进统一协议的字段**

- QQ `keyboard`/`ark`/`embed` 的完整结构、企微 `template_card` 的完整结构、飞书卡片 JSON、钉钉 `msgParam` 模板：这些应放 `custom` 段或 `raw`，不要试图抽象成通用卡片。
- `sessionWebhook`、`cursor`、`Token`、`welcome_code`、`processQueryKey`：这些是渠道连接/游标/凭证，属于 provider 内部状态，不应进入消息模型。

### 7.5 会话与回复语义对照

| 渠道 | 会话键 | 回复方式 | 回复有效期 | 是否需要回复目标 ID |
|---|---|---|---|---|
| QQ | `group_openid` / `user_openid` / `channel_id` | 发送时带 `msg_id` + `msg_seq` | C2C 60 分钟/5 次；群 5 分钟/5 次 | 是 |
| 企微客服 | `open_kfid + external_userid` | `kf/send_msg` | 用户发消息后 48 小时/5 条 | 否（窗内直接发） |
| 企微应用 | `FromUserName` + `AgentID` | `message/send` | 无平台回复窗口；有日额度/频控 | 否 |
| 公众号 | `FromUserName` | 被动回复（同一 HTTP 响应）或客服消息 | 被动 5 秒；客服 48 小时/5 条 | 被动回复靠上下文，客服消息否 |
| 飞书 | `chat_id` | `im/v1/messages` 或 `.../{message_id}/reply` | 无固定窗口；有频控 | 回复端点用 `message_id`；普通发送不用 |
| 钉钉 | `conversationId` / `openConversationId` | `sessionWebhook` 或 OpenAPI | 以 `sessionWebhookExpiredTime` 为准 | 回复用 `sessionWebhook`；主动发不用 |

### 7.6 去重、幂等、重试对照

| 渠道 | 平台重试 | 入站去重键 | 出站幂等 |
|---|---|---|---|
| QQ | 同 `msg_id` 可能重复推送 | `d.id`（消息 ID；顶层 `id` 是事件 ID） | `msg_id + msg_seq` 原生去重 |
| 企微客服 | 回调重推；`sync_msg` 游标增量 | `msgid` | `msgid` 仅唯一性约束，无公开时间窗 |
| 企微应用 | 5 秒/3 次 | `MsgId`；事件 `FromUserName+CreateTime` | `enable_duplicate_check` + `duplicate_check_interval`（默认 1800 秒，最大 4 小时） |
| 公众号 | 5 秒/3 次 | `MsgId`；事件 `FromUserName+CreateTime` | 无 |
| 飞书 | 事件超时重推 | `message_id`（官方明确不要用 `event_id`） | `uuid` 1 小时 |
| 钉钉 | 事件未 ACK 重推；机器人回调不重推 | `eventId`/`messageId`（官方建议） | 无请求幂等键；`processQueryKey` 仅响应产物 |

---

## 8. 统一协议落地建议（基于取证的取舍）

1. **消息 ID 分两层**：`nativeId` 保留平台原值，`messageId` 由 AllBot 生成；不要拿平台 ID 当主键。
2. **会话键分三层**：`chat.id`（统一）、`chat.nativeId`（平台原值）、`chat.type`（dm/group/channel）。企微客服的 `open_kfid` 必须进入 `chat.nativeId` 或独立 `channelAccountId`，否则同一客户在不同客服账号下会被合并。
3. **回复上下文单独建模**：QQ 的 `msg_id/msg_seq`、飞书的 `root_id/parent_id`、钉钉的 `sessionWebhook` 都不能塞进文本；用 `replyTo` + provider 内部状态。
4. **媒体统一为引用对象**：`media_id`/`file_info`/`image_key`/`downloadCode` 都是“平台原生引用”，必须带 `expiresAt`；不要把临时引用写成永久 URL。
5. **能力矩阵必须按“渠道 × 会话类型”二维声明**：同一渠道私聊和群聊能力不同（QQ、钉钉最明显）。
6. **幂等键分“平台原生”和“AllBot 生成”**：有原生键（QQ `msg_seq`、飞书 `uuid`、企微 duplicate check）就映射；没有就由 AllBot 侧去重。
7. **事件不能模拟成消息**：已读、撤回、进入会话、会话状态变化应走独立事件类型（`message.read`、`message.deleted`、`chat.enter` 等），不要塞进 `message.created`。

---

## 9. 参考来源清单

### 9.1 QQ 官方机器人

- [Q1] QQ 机器人官方文档入口：https://bot.q.qq.com/wiki/develop/api-v2/
- [Q2] `tencent-connect/bot-docs`：`docs/develop/api-v2/dev-prepare/interface-framework/sign.md:15-16,45-87`（Ed25519 验签）
- [Q3] 同仓库：`docs/develop/api-v2/dev-prepare/interface-framework/event-emit.md:11-30,57-155,159`（Payload、Webhook、op=13、WS 下线）
- [Q4] 同仓库：`docs/develop/api-v2/server-inter/message/send-receive/send.md:4,18,21,54,76,84,102,117,139,147,161`（发送端点、msg_type、msg_seq、窗口、22009）
- [Q5] 同仓库：`docs/develop/api-v2/server-inter/message/send-receive/rich-media.md:5-7,45-56,95-106`（file_info、ttl、file_type）
- [Q6] 同仓库：`docs/develop/api-v2/server-inter/message/send-receive/event.md:24-79,100-149,172-`（C2C/群聊/频道私信事件）
- [Q7] 同仓库：`docs/develop/api-v2/server-inter/group/manage/event.md:1-120`（GROUP_ADD_ROBOT 等群事件）
- [Q8] 同仓库：`docs/develop/api-v2/dev-prepare/interface-framework/api-use.md:20,37,43-44,84-98`（getAppAccessToken、QQBot 鉴权头）
- [Q9] 同仓库：`docs/develop/api-v2/dev-prepare/interface-framework/opcode.md:7-16`（opcode 表）
- [Q10] 同仓库：`docs/develop/api-v2/server-inter/message/message_format.md:12-17`（@、子频道、emoji 内嵌格式）
- [Q11] 同仓库：`docs/develop/api-v2/server-inter/message/type/text.md`、`image.md`、`file.md`、`video.md`、`audio.md`（各场景收发支持表）
- [Q12] 同仓库：`docs/develop/api-v2/server-inter/message/type/markdown.md:106-184`、`ark.md:88-114`、`embed.md:8-46`、`trans/msg-btn.md:1-120`（Markdown/Ark/Embed/按钮）
- [Q13] QQ 机器人官方文档（搜索命中，正文未抓取）：https://bot.q.qq.com/wiki/develop/api-v2/server-inter/message/rich-media.html
- [Q14] QQ 机器人官方文档：https://bot.q.qq.com/wiki/develop/api-v2/autogen/api/v2_users_user_openid_messages.post.html（错误码 `40054018`“消息过长或异常”的出处）

### 9.2 企业微信（客服 + 自建应用）

- [W1] 企业微信「接收消息」：https://developer.work.weixin.qq.com/document/path/90239
- [W2] 企业微信「发送应用消息」：https://developer.work.weixin.qq.com/document/path/90236
- [W3] 企业微信「加解密方案说明」：https://developer.work.weixin.qq.com/document/path/90968
- [W4] 企业微信「回调配置/概述」：https://developer.work.weixin.qq.com/document/path/90238
- [W5] 企业微信「上传临时素材」：https://developer.work.weixin.qq.com/document/path/90253
- [W6] 企业微信「全局错误码」：https://developer.work.weixin.qq.com/document/path/90313
- [W7] 企业微信「获取 access_token」：https://developer.work.weixin.qq.com/document/path/91039
- [W8] 微信客服「接收消息和事件」：https://developer.work.weixin.qq.com/document/path/94670
- [W9] 微信客服「发送消息」：https://developer.work.weixin.qq.com/document/path/94677
- [W10] 微信客服/应用「撤回应用消息」：https://developer.work.weixin.qq.com/document/path/94867（搜索命中，正文未逐字抓取）
- [W11] 企业微信「事件格式」：https://developer.work.weixin.qq.com/document/path/90240
- [W12] `silenceper/wechat`（Go SDK）：`work/kf/syncmsg/message.go:4-11,13-30,83-111,127-165`、`work/kf/sendmsg/message.go:4-17,19-65,67-128`、`work/kf/sendmsg.go:10-28`、`work/kf/syncmsg.go:12-33`、`work/kf/callback.go:47-61`、`work/message/message.go:12-57,107-126`（字段名与端点的交叉核对）
- [W13] `silenceper/wechat`：`credential/default_access_token.go:14-18`（`gettoken` 端点）
- [W14] `silenceper/wechat`：`officialaccount/server/server.go:89-128`、`util/signature.go:11-21`、`util/crypto.go:25-130`（SHA-1 与 AES 实现，交叉核对）

### 9.3 微信公众号

- [M1] 微信「接收普通消息」：https://developers.weixin.qq.com/doc/service/guide/product/message/Receiving_standard_messages.html
- [M2] 微信「接收事件推送」：https://developers.weixin.qq.com/doc/service/guide/product/message/Receiving_event_pushes.html
- [M3] 微信「被动回复用户消息」：https://developers.weixin.qq.com/doc/service/guide/product/message/Passive_user_reply_message
- [M4] 微信「发送客服消息」：https://developers.weixin.qq.com/doc/service/api/customer/message/api_sendcustommessage
- [M5] 微信「客服消息介绍（48 小时额度）」：https://developers.weixin.qq.com/doc/service/guide/product/kf/intro.html
- [M6] 微信「新增临时素材」：https://developers.weixin.qq.com/doc/subscription/api/material/temporary/api_uploadtempmedia
- [M7] 微信「消息加解密说明」：https://developers.weixin.qq.com/doc/oplatform/developers/dev/push/encryption.html
- [M8] 微信「全局错误码」：https://developers.weixin.qq.com/doc/oplatform/developers/errCode/
- [M9] 微信「接口限制说明」：https://developers.weixin.qq.com/doc/subscription/guide/dev/api/limit（搜索命中；500000 次/天为页面摘要）
- [M10] `silenceper/wechat`：`officialaccount/message/message.go:106-127,269-302`、`officialaccount/message/customer_message.go:28-42`、`officialaccount/material/media.go:26-58`（字段名与端点交叉核对）

### 9.4 飞书

- [F1] 飞书「接收消息事件 `im.message.receive_v1`」：https://open.feishu.cn/document/server-docs/im-v1/message/events/receive
- [F2] 飞书「发送消息」：https://open.feishu.cn/document/server-docs/im-v1/message/create
- [F3] 飞书「回复消息」：https://open.feishu.cn/document/server-docs/im-v1/message/reply
- [F4] 飞书「消息内容 JSON 结构」：https://open.feishu.cn/document/server-docs/im-v1/message-content-description/create_json
- [F5] 飞书「上传图片」：https://open.feishu.cn/document/server-docs/im-v1/image/create
- [F6] 飞书「上传文件」：https://open.feishu.cn/document/server-docs/im-v1/file/create
- [F7] 飞书「消息已读事件」：https://open.feishu.cn/document/server-docs/im-v1/message/events/message_read
- [F8] 飞书「消息撤回事件」：https://open.feishu.cn/document/server-docs/im-v1/message/events/recalled
- [F9] 飞书「事件加密与签名」：https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/encrypt-key-encryption-configuration-case
- [F10] 飞书「tenant_access_token」：https://open.feishu.cn/document/server-docs/authentication-management/access-token/tenant_access_token_internal
- [F11] 飞书「使用长连接接收事件」：https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/request-url-configuration-case
- [F12] `larksuite/oapi-sdk-nodejs`：`packages/core/src/tools/decrypt.ts:3-22`、`packages/event/src/core/handlers/handlers.ts:35-62`、`packages/event/src/core/model/event.ts:37-53`、`packages/card/src/handlers/handlers.ts:85-90`（解密、token 校验、v2 信封交叉核对）

### 9.5 钉钉

- [D1] 钉钉「机器人接收消息」：https://open.dingtalk.com/document/robots/receive-message.md
- [D2] 钉钉「企业内部机器人支持的消息类型」：https://open.dingtalk.com/document/robots/message-types-supported-by-enterprise-internal-robots.md
- [D3] 钉钉「机器人发送消息的类型」：https://open.dingtalk.com/document/orgapp/types-of-messages-sent-by-robots.md
- [D4] 钉钉「机器人发送群聊消息」：https://open.dingtalk.com/document/orgapp/the-robot-sends-a-group-message.md
- [D5] 钉钉「批量发送单聊消息」：https://open.dingtalk.com/document/orgapp/chatbots-send-one-on-one-chat-messages-in-batches.md
- [D6] 钉钉「上传媒体文件」：https://open.dingtalk.com/document/orgapp/upload-media-files.md
- [D7] 钉钉「下载机器人接收消息的文件内容」：https://open.dingtalk.com/document/orgapp/download-the-file-content-of-the-robot-receiving-message.md
- [D8] 钉钉「获取企业内部应用 accessToken」：https://open.dingtalk.com/document/orgapp/obtain-the-access_token-of-an-internal-app（搜索命中，正文未逐字抓取）
- [D9] 钉钉开发者百科「Stream 协议描述」：https://open-dingtalk.github.io/developerpedia/docs/learn/stream/protocol/
- [D10] 钉钉开发者百科「Stream FAQ」：https://open-dingtalk.github.io/developerpedia/docs/learn/stream/faq/
- [D11] 钉钉「批量查询机器人单聊消息是否已读」：https://open.dingtalk.com/document/robots/chatbot-batch-query-the-read-status-of-messages（搜索命中，正文未逐字抓取）
- [D12] 钉钉「批量撤回群聊消息」：https://open.dingtalk.com/document/robots/send-back-group-messages-to-chatbots-in-batches（搜索命中，正文未逐字抓取）
- [D13] `open-dingtalk/dingtalk-stream-sdk-nodejs`：`src/constants.ts:1-52`、`src/client.ts:51-68,281-313,670-683`、`README.md:52-72`、`example/index.ts:18-54`（gateway、topic、帧结构、ACK 交叉核对）

---

## 10. 未核实清单（明确不装懂）

以下项目在本次取证中没有拿到官方正文或明确数值，统一标为未核实，后续要么补文档，要么真机验证：

1. QQ 文本 `content` 的官方最大长度；官方错误码 `40054018` 只说明“消息过长或异常”，未给数值。
2. QQ 群聊是否真的能接收图片/语音/视频/文件（事件字段表与消息类型表冲突）。
3. QQ 群聊/C2C 是否有撤回事件。
4. 企微客服回调是否严格 5 秒/3 次重试（微信通用规则，但客服页面未单独写）。
5. 企微客服 `msgid` 是否有隐藏的去重时间窗。
6. 微信公众号客服消息文本的官方现行上限（2048 字节是历史口径）。
7. 微信公众号是否有撤回事件/接口。
8. 飞书 Webhook 模式的具体重试次数/间隔。
9. 钉钉 `conversationId` 与 `openConversationId` 的官方映射规则。
10. 钉钉文本正文的官方最大长度（只确认 `msgParam` ≤15000 字节）。

---

## 11. 给统一协议设计的 5 条硬结论

1. **统一协议的最小公共集是“消息 ID + 会话 ID + 发送者 ID + 时间 + 文本 + 类型”**；不要假设每家都有群聊、已读、撤回。
2. **回复语义必须按渠道建能力矩阵**：QQ 是 `msg_id+msg_seq`，企微客服/公众号是 48 小时窗，飞书是 `message_id` reply，钉钉是 `sessionWebhook`，企微应用没有回复上下文。
3. **媒体必须用“带过期时间的引用”**：QQ `file_info`、企微 `media_id` 3 天、飞书 `image_key/file_key`、钉钉 `downloadCode` 都是临时引用，不能当永久 URL。
4. **幂等必须是“渠道原生优先 + AllBot 兜底”**：QQ `msg_seq`、飞书 `uuid`、企微 duplicate check 可直接映射；公众号/钉钉没有请求幂等键，必须由 AllBot 生成 `idempotencyKey` 并在本地去重。
5. **平台特有结构放 `custom`/`raw`，不要硬抽象**：QQ keyboard/ark/embed、企微 template_card、飞书卡片、钉钉 msgKey/msgParam 都只是各自生态的 UI 描述，统一协议只承诺 `fallbackText` 和少量通用 card 子集。
