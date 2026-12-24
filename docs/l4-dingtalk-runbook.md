# 钉钉渠道接入与 L4 验证记录

> 适用渠道：`dingtalk`（钉钉开放平台 Stream 模式）。
> 配置段名与 channel id 一致：`dingtalk`。
> 事实源：[渠道矩阵](channel-matrix.md)、[AMS 映射](ams-v1-channel-mapping.md)、[验证台账](verification.md)。

---

## 1. 实现方式与来源（维护必读）

| 项 | 内容 |
|---|---|
| 实现方式 | **按官方 Stream 协议自研**，零第三方运行时依赖；未拉取、未复制任何第三方渠道代码 |
| 官方协议 | [Stream 协议描述](https://open-dingtalk.github.io/developerpedia/docs/learn/stream/protocol/) |
| 官方消息格式 | [机器人消息类型与数据格式](https://open-dingtalk.github.io/developerpedia/docs/learn/bot/message/) |
| 官方回复说明 | [机器人回复/发送消息](https://open-dingtalk.github.io/developerpedia/docs/learn/bot/appbot/reply/) |
| 官方 Node SDK（行为对照，未复制代码） | [open-dingtalk/dingtalk-stream-sdk-nodejs](https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs) |
| 官方 Python SDK（行为对照，未复制代码） | [open-dingtalk/dingtalk-stream-sdk-python](https://github.com/open-dingtalk/dingtalk-stream-sdk-python) |
| 主动发送 API | `POST /v1.0/robot/oToMessages/batchSend`（单聊）、`POST /v1.0/robot/groupMessages/send`（群聊） |
| 访问凭据 | `POST /v1.0/oauth2/accessToken`，`expireIn` 默认 7200 秒，本地缓存并提前 60 秒刷新 |
| 媒体下载（当前未落盘） | `POST /v1.0/robot/messageFiles/download`，用 `downloadCode + robotCode` 换临时 `downloadUrl` |

> 代码位置：`packages/provider-dingtalk/index.js`、`packages/provider-dingtalk/src/client.js`。
> 如果将来改为引用第三方实现，必须在此记录项目地址、LICENSE 与改动范围；当前没有。

---

## 2. 协议要点（实现已覆盖）

| 要点 | 行为 |
|---|---|
| 注册连接 | `POST https://api.dingtalk.com/v1.0/gateway/connections/open`，必须带 `Accept: application/json`，否则返回 XML |
| ticket | **90 秒有效、只能建一条连接**；每次重连都重新申请，绝不复用 |
| SYSTEM ping | 原样回显 `headers` 与 `data`（`opaque`），`code=200` |
| SYSTEM disconnect | 先回 ACK，再主动关闭连接，随后重新注册、重连 |
| CALLBACK ACK | `{code:200,headers:{messageId,contentType},message:"OK",data:"{\"response\":null}"}` |
| EVENT ACK | `data` 为 `{"status":"SUCCESS"}` |
| 半开连接 | 90 秒收不到任何帧就主动关闭并重连（服务端 ping 约 30 秒一次） |
| 凭据错误 | 4xx（429 除外）视为配置错误，停止重连并打印原因，避免刷日志 |
| 被动回复 | 入站消息体里的 `sessionWebhook`，有效期约 1.5 小时 |
| 主动发送 | webhook 缺失/过期/报 `300001 session 不存在` 时，改用 OpenAPI |
| 单聊主动发送 | 需要 `senderStaffId`；应用未发布上线可能拿不到该字段 |
| 群聊主动发送 | `openConversationId` 即入站 `conversationId` |

### 2.1 入站字段映射

| AMS | 钉钉字段 |
|---|---|
| `nativeId` | `msgId` |
| `conversation.kind` | `conversationType="2"` → `group`，其他 → `dm` |
| `conversation.nativeId` | `conversationId`（群聊即 `openConversationId`） |
| `sender.nativeId` | `senderStaffId` 优先，退回 `senderId` |
| `sender.name` | `senderNick` |
| `occurredAt` | `createAt`（毫秒） |
| `segments` | `text` → `text.content`；`richText` → `content.richText[]`；`picture`/`audio`/`video`/`file` → `content.downloadCode` |
| `replyTo` | 被动回复用 `sessionWebhook`，**不是**消息 ID |

`richText` 的数组元素：`{text}` 是文本，`{type:"picture",downloadCode,pictureDownloadCode}` 是图片。
`file` 的 `content.fileName` 会带到 `media.filename`；`video.duration` 是**字符串秒数**，转成 `durationMs`。

### 2.2 出站能力

| AMS 段 | sessionWebhook | OpenAPI 主动发送 |
|---|---|---|
| `text` | `msgtype=text` | `sampleText` |
| `text`（`format=markdown`） | `msgtype=markdown` | `sampleMarkdown` |
| `image`（仅 `media.kind=url`） | `msgtype=image` | `sampleImageMsg` |
| `link` | `msgtype=link` | `sampleLink` |
| `card` | `msgtype=actionCard` | `sampleActionCard`（无按钮时降级 `sampleMarkdown`） |
| `video` / `audio` / `file` | 不支持，明确返回 `UNSUPPORTED_CAPABILITY` | 同左 |

> 本地附件（`uploadId`）不能直接发：钉钉图片要求公网可访问 URL，或先走媒体上传换 `media_id`。当前实现选择**明确拒绝**，不静默降级为文本。

---

## 3. 接入步骤（L4）

### 3.1 钉钉侧准备

1. 钉钉开放平台创建**企业内部应用**，拿到 `Client ID` / `Client Secret`。
2. 在应用里添加「机器人」，接收方式选择 **Stream 模式**（不是 HTTP 回调）。
3. 给应用开通机器人相关权限（消息接收/发送），并**发布上线**（未上线可能拿不到 `senderStaffId`）。
4. 把机器人加到单聊或群聊；群里需要 **@ 机器人**才会收到消息。

### 3.2 AllBot 配置

编辑 `allbot.config.json`（该文件已 gitignore）：

```json
{
  "dingtalk": {
    "accounts": [
      {
        "id": "dingtalk-main",
        "clientId": "<Client ID>",
        "clientSecret": "<Client Secret>",
        "robotCode": "<可选：机器人 robotCode>"
      }
    ]
  }
}
```

- `robotCode` 可不填：入站消息体里会带，运行态自动记住；填了之后重启后也能主动发群消息。
- `apiBase` 只在企业内网/代理环境需要覆盖，默认 `https://api.dingtalk.com`。

### 3.3 启动

```bash
node packages/cli/index.js doctor --config ./allbot.config.json
node packages/cli/index.js serve --config ./allbot.config.json --port 8788
```

`doctor` 应显示 `dingtalk` 为 `implemented`。浏览器打开 `http://127.0.0.1:8788/`，注册/登录后进入收件箱。

### 3.4 验收标准（L4）

满足以下三条才算 L4：

1. 用真实钉钉账号给机器人发一条**文本**消息，页面收件箱出现该会话与消息。
2. 在页面回复，钉钉侧收到，且页面时间线出现自己发出的消息。
3. 群聊里 @ 机器人发一条消息，页面能收到并在群里回复成功。

把截图放 `output/screenshots/<YYYYMMDD-HHmmss>-dingtalk-l4/`，日志副本放 `output/artifacts/<同批次>/`，然后更新 [verification.md](verification.md) 的 `dingtalk` 行为 **L4**。

---

## 4. 常见问题

| 现象 | 原因 | 处理 |
|---|---|---|
| 启动即报 `invalidClientIdOrSecret` 并停止 | Client ID / Secret 错误，或应用未开通机器人 | 核对凭据；修正后重启。实现按 4xx 视为配置错误，不会无限重连 |
| Stream 连上但收不到消息 | 机器人接收方式不是 Stream；群里没 @ | 控制台改 Stream；群里 @ 机器人 |
| 回复报 `缺少 robotCode` | 从未收到过该会话消息，且配置没填 `robotCode` | 先让对方发一条，或在配置里填 `robotCode` |
| 单聊回复报 `MISSING_STAFF_ID` | 应用未发布上线，回调里没有 `senderStaffId` | 发布应用；或先等对方再发一条消息刷新运行态 |
| 回复报 `session 不存在` | `sessionWebhook` 已过期（约 1.5 小时） | 实现会自动改走 OpenAPI；若仍失败，检查 `robotCode` / 单聊 `senderStaffId` |
| 发图片报 `MEDIA_UNRESOLVED` | 用了本地附件或 `uploadId` | 改发可公网访问的 URL；或后续接入媒体上传 |
| 钉钉限流 | `send too fast` / `flowControlledStaffIdList` | 已标记可重试，交给 Outbox 退避；不要连续手动重试 |
| 日志里反复重连 | 网络抖动 / 半开连接 | 正常退避（1s 起，最多 60s）；持续出现先检查网络与代理 |

---

## 5. 当前验证等级

| 项 | 状态 |
|---|---|
| 代码 | 已完成（官方 Stream 协议自研） |
| 测试 | `packages/provider-dingtalk/tests/provider-dingtalk.test.mjs`，26 条假平台测试 |
| 等级 | **L1**（假平台契约测试） |
| 真机 L4 | **待接真实钉钉应用后补**；完成 §3.4 后更新台账 |

> 「代码就绪」「测试通过」都不等于「能用」。没有 L4 记录前，渠道矩阵里 `dingtalk` 保持 🟡。
