# 架构与踩过的坑

本文件记录「为什么这么设计」和已经踩过的坑。渠道进度看 `channel-matrix.md`，验证等级看 `verification.md`，复刻步骤看 `handoff-rebuild-from-zero.md`。

完整代码目录、依赖白名单和文件归属见 [代码组织与模块边界规范](code-organization.md)。原交接文档是九轮历史基线；当前产品形态以 [产品与部署决策](web-deployment-decisions.md) 为准。

## 0. 当前目标架构（2026-11-13）

当前产品是**一个部署、一个实例所有者**的多渠道 Web 收件箱：所有者绑定自己的多个平台账号，在浏览器统一查看并手动回复。QQ 官方机器人属于平台身份，OneBot/catbus 属于账号接入方式；AI/规则自动回复不属于当前核心范围。

### 0.1 运行分层

```text
Web 收件箱
  ↕ HTTP JSON + SSE
Server：认证、传输、请求映射
  ↕
Application：账号连接、收件箱、提交发送、媒体授权
  ↕
Core：AMS、去重、状态与调度规则
  ├─ SQLite：消息、事件、Command / Outbox / Attempt
  ├─ Media：受控资源引用与字节存储
  └─ Provider：官方 API / OneBot / CLI / webhook
```

这是模块化单体，逻辑边界不要求拆成微服务。当前同机运行账号控制渠道；确需跨机器时再增加 connection 级 connector。

### 0.2 渠道与公共层

- 每种接入协议独立 provider：`provider-onebot`、`provider-qqbot`、`provider-feishu` 等。
- 多个平台共用同一上游协议时可以共包，例如 catbus；平台差异放 mapper/配置表。
- 同一 provider 的不同账号使用 connection/config 区分，不复制源码目录。
- provider 只做平台连接、字段映射、能力和错误解释；去重、重试、串行、路由与持久化归公共层。
- AMS v1 是页面、CLI、存储和 provider 的统一消息契约；渠道能力决定可接收、可获取、可预览和可发送的消息类型。

### 0.3 单用户身份

- 首次初始化走受控 bootstrap，由服务端生成真实唯一 `ownerUserId`；初始化完成后没有普通注册入口。
- 不使用 `default` 用户/租户，也不允许缺失身份自动回退。
- 现有哨兵身份属于待迁移实现；迁移必须原子更新引用、校验完整性并禁止重新写入。
- 未来如需多用户，另立产品决策、授权模型和数据库迁移，不在当前实现预埋开关。

### 0.4 可靠发送

```text
用户发送 → 认证与能力检查 → 原子写 Command + Outbox + pending 投影
         → worker 调平台 → submitted / retry_wait / failed / unknown
```

- 幂等意图必须包含 action、target 和 payload。
- `submitted` 只表示平台接受；送达/已读需要真实回执。
- 请求发出后超时、崩溃或租约过期可能已经产生平台副作用，缺乏原生幂等/对账时进入 `unknown`，不能盲目重发。
- 媒体按渠道实际能力处理；不能静默丢掉不支持的段后报告完整成功。

## 1. 三层结构

```text
provider（只做平台翻译）
   ↓ 统一草稿 draft
core.Hub（去重 / 会话键 / 总线 / 串行 / 统计）
   ↓ 统一消息 model
CLI / 未来的 UI
```

- **provider 只做翻译**：把平台报文转成草稿，把出站请求发给平台。重试、去重、会话键、路由一律不写进 provider，否则同一件事每个 provider 的结论都会不同。
- **`messageId` 必填**：它是去重与幂等的事实源。拿不到就生成草稿时留空，由 `core.ingest` 统一拒收并计入 `rejected`，provider 不许编造 id。
- **非法消息也交给 core**：provider 如果自己吞掉坏消息，`rejected` 永远是 0，问题会被藏起来。

## 2. 统一消息模型

`core.normalizeInbound` 的产出：

```js
{
  platform, channel, way, accountId,
  messageType,      // 'dm' | 'group'
  sessionId,
  sessionKey,       // `${channel}:${messageType}:${sessionId}`
  messageId,        // 必填
  sender: { id, name? },
  messageStr,       // 纯文本降级，给不出就 ''
  segments,         // 可选段链
  media: [],        // { kind, url|path }
  timestamp,        // ISO8601
  raw               // 只许审计，禁入模型提示
}
```

会话键用**三元组**而不是「平台 + 会话 id」：在群聊与私聊 id 空间重叠的平台上，二元组会串会话。

## 3. 四个进程级约束（第 1 轮就已修掉）

1. **`startChannel` 同步返回**：`inbound.start` 是跑到 abort 的长任务，`await` 会把 CLI 和测试挂死。Hub 返回 `{ ok, promise }`，内部给 promise 挂 `.catch()`。
2. **`stopChannel` 可能早于启动**：provider 在第一个 `await` 之后必须再查一次 `signal.aborted`，已 abort 就不建连接、不监听端口，避免「停了又起来」的僵尸连接。
3. **HTTP server 关闭必须 `closeAllConnections()`**：fetch 的 keep-alive 连接会让 `server.close()` 一直等，`node --test` 永不退出。测试命令固定带 `--test-force-exit`。
4. **长任务的 promise 必须挂 `.catch()`**：未处理的 rejection 会直接杀掉进程。

## 4. catbus 为什么走 CLI 子进程

catbus 是 MIT，但它带 `assets-jd` / `assets-ocr` 约 115 MB 的 onnx 模型。把它当 npm 依赖，会让「每个渠道都拖 100 MB」。因此：

- 只把 catbus 当**外部可执行文件**，`stdout` 的 JSONL 就是稳定契约；
- 入站：`catbus <platform> msg listen -o jsonl -a <account>` 逐行解析；
- 出站：`catbus <platform> msg send <text> --conversation <id> -o json -a <account>`，解析 `{ok,data,error}` 信封；
- 坏行不毁整条流；单条缺 `id` 仍然交给 core 拒收；
- 退出码 `5 = RISK_CONTROL` **不可连续重试**（会加重风控）；只有 `NETWORK` 可重试；
- 小红书（xhs）的差异集中在 `packages/provider-catbus/src/xhs.js`：群聊 `group:` 只读、单聊自发消息按 `from.id`/`conversation_id` 识别、图片/视频入站没有 URL 时降级 `unsupported`；
- 上游契约与升级检查点见 [research/xhs-catbus-msg-contract.md](research/xhs-catbus-msg-contract.md)；catbus 地址：<https://github.com/cv-cat/catbus>。

测试用 `binPath: process.execPath` + `script: tests/fake-catbus.mjs` 注入假 CLI，不碰网络与真实账号。

## 5. 出站错误分类

统一返回 `{ ok: true, platformMessageId? }` 或 `{ ok: false, error, retryable }`。

可重试：网络错误、频率限制（后续轮次的企微 `45009`、catbus `RISK_CONTROL`）。
不可重试：参数错误、窗口过期（后续轮次的公众号 `45015`）、空文本。

## 6. 已登记的已知漂移

- `README.md` 的进度表以本仓实际轮次为准。
- 无 `allbot.config.json` 时只注册已配置渠道（第 2 轮起还会注册 planned 登记表）；这是「没配置就零渠道」的设计，不是实现丢失。

## 7. QQ 官方机器人（第 2 轮）

### 链路

```text
POST https://bots.qq.com/app/getAppAccessToken
  → GET {apiBase}/gateway
  → WebSocket Identify（op 2）
  → op 0 事件（AT_MESSAGE_CREATE / DIRECT_MESSAGE_CREATE）
  → Hub
  → POST {apiBase}/channels/{channel_id}/messages
    或 POST {apiBase}/dms/{guild_id}/messages
```

### 已核实的一手事实（tencent-connect/bot-docs）

- access token 请求体字段是 **`clientSecret`**；配置契约沿用交接文档的 `appSecret`，在客户端映射。
- 鉴权头格式是 **`QQBot <access_token>`**。
- 网关接口是 `GET /gateway`，返回 `{ url }`。
- 频道消息：`POST /channels/{channel_id}/messages`；频道私信：`POST /dms/{guild_id}/messages`。
- 被动回复带 `msg_id`，有效期 5 分钟；频道消息 1 秒最多 5 条，主动消息每子频道每天 20 条。
- intents：`GUILD_MESSAGES = 1<<9`（仅私域）、`DIRECT_MESSAGE = 1<<12`、`GROUP_AND_C2C_EVENT = 1<<25`、`PUBLIC_GUILD_MESSAGES = 1<<30`。
- Identify 的 `token` 也是 `QQBot <access_token>`，`shard: [0, 1]`。

### 本轮的取舍

- 默认 intents 是 `1<<12 | 1<<30`（频道私信 + 公共频道消息）；私域机器人或群/C2C 需要在账号配置里覆盖 `intents`。
- 群聊/单聊发送端点没有官方正文，按交接文档做成 `config.paths.fallback` 配置位，不硬编码。
- 沙箱域名 `https://sandbox.api.sgroup.qq.com` 来自交接文档；本次查到的 bot-docs 页面只写了正式域名，沙箱域名仍属未核实项。
- 本轮只做「token → 网关 → WS → 事件 → 出站」；断线重连、token 到期主动刷新、心跳异常处理留到后续轮次。token 只在过期前 60 秒重新获取。
- `startChannel` 仍然同步返回；`inbound.start` 在 token 与网关两个 `await` 之后都检查 `signal.aborted`，避免「停了又起来」。

### planned 登记表

- `packages/planned/` 的 7 条（6 planned + 1 unavailable）**始终注册**，所以没有配置文件时 `doctor` 仍能看到完整目录，不会误判成实现丢失。
- `packages/planned/tests/planned.test.mjs` 校验每个 id 都出现在本文件对应的 `docs/channel-matrix.md` 中。
- `doctor` 的「未实现」列表把 `unavailable` 排在 `planned` 前面，便于一眼看到永久不可用的渠道。

## 8. 微信客服（第 3 轮）

### 链路

```text
企业微信回调（GET 验签 / POST 加密 XML）
  → 验签 + AES 解密
  → 先回 200（5 秒窗口）
  → 异步 sync_msg 拉取
  → 只转 origin=5 的客户消息
  → Hub
  → kf/send_msg（带 open_kfid）
```

### 加解密

- key = `Base64(EncodingAESKey + '=')`
- IV = `key[:16]`
- AES-256-CBC，PKCS7 块长 32
- 明文 = `random16 + msg_len(4) + msg + corpid`
- 签名 = `sha1(sort(token, timestamp, nonce, encrypt))`
- URL 验证：`echostr` 用同一套解密后，原样返回明文

### 关键取舍

- 回调先 `res.end('success')`，再 `setImmediate` 拉取；不能先拉后回，否则 5 秒超时会触发平台重试。
- 只转 `origin === 5`（客户发的），过滤客服/系统消息，防止机器人自己的回复被当成新消息收回来。
- `sync_msg` 必须回传回调里的 `Token` 与 `OpenKfId`；`cursor` 在内存里按「账号 + openKfId」维护。
- access_token 缓存到过期前 60 秒；`sync_msg` 与 `send_msg` 共用同一份缓存。
- `45009`（频率限制）与 `-1`（系统繁忙）可重试；其它 errcode 不重试。

### 已知缺口（第 3 轮不做）

- cursor 只在内存，进程重启后从头拉；core 去重能挡住重复，但会多打一次接口。
- `sync_msg` 失败只记日志、不重试；没有持久化拉取任务。
- 不处理图片/语音/文件，只转文本或 `[消息类型]` 占位。
- 没有做 L4 真机；验证等级是 L2（假平台加解密回环）。

### 测试

- `tests/fake-wecom.mjs` 独立实现加密与 XML 构造，provider 只负责验签/解密，形成 L2 回环。
- 覆盖：URL 验证、错误签名、先 ACK 后拉取、origin 过滤、分页 cursor、缺 msgid 拒收、出站错误分类、重复 msgid 去重、端口释放。

## 9. 飞书（官方长连接 + 事件订阅）

### 链路

```text
入站 A（推荐，mode=ws）：POST https://open.feishu.cn/callback/ws/endpoint
  → 拿到 wss:// URL（含 device_id/service_id）
  → pbbp2.Frame（protobuf）长连接
  → 心跳 ping/pong、分片按 message_id/sum/seq 重组
  → 事件 3 秒内 ACK {"code":200}
  → im.message.receive_v1
  → 只收 sender_type=user

入站 B（mode=webhook）：飞书事件订阅 v2（加密 JSON）
  → 验签 sha256(timestamp + nonce + encryptKey + rawBody)
  → timestamp/nonce 取 X-Lark-Request-Timestamp / X-Lark-Request-Nonce
  → 解密：key = sha256(encryptKey)，IV = 密文前 16 字节
  → url_verification 返回 challenge

两条入站都汇入：Hub → 出站 POST im/v1/messages?receive_id_type=open_id|chat_id
               或 POST im/v1/messages/{message_id}/reply
```

### 关键取舍

- **长连接优先**：本机单用户不需要公网回调；官方只允许企业自建应用使用长连接。
- 长连接协议来自飞书官方 SDK 的 `pbbp2.proto`（Apache-2.0），只实现用到的字段，运行时零依赖；不复制 SDK 代码。
- `mode` 支持 `ws` / `webhook` / `auto`；`auto` 有 `port` 走 webhook，否则走 ws。示例显式写 `ws`。
- Webhook **只有配置了 `encryptKey` 才验签**；签名时间是请求头，不是 query。
- 回调解密用 `key = sha256(encryptKey)`，不是直接用 Encrypt Key；IV 取**密文前 16 字节**。
- `content` 是 **JSON 字符串**；文本消息结合 `mentions` 把 `@_user_1` 占位符转成 AMS `mention` 段。
- **只收 `sender_type=user`**，过滤机器人/应用消息，防自环。
- 出站先取 `tenant_access_token`（缓存到过期前 60 秒），私聊用 `receive_id_type=open_id`，群聊用 `chat_id`。
- 回复用 AMS `replyTo.messageId`（飞书入站 `message_id`）；`thread` 模式带 `reply_in_thread`。
- 单条消息把 outbox 的幂等键透传为飞书 `uuid`（最长 50 字符，1 小时幂等）；多段消息不复用，避免被平台去重。
- `230020` / `99991400`（频控）与 HTTP 429/5xx 可重试；网络异常标记 `outcomeKnown=false`，不自动重发。
- 文本 150 KB、卡片/富文本 30 KB、图片 10 MB、文件 30 MB；语音只收 OPUS，视频只收 MP4。

### 已知缺口与验证

- 不处理消息撤回/编辑/已读事件、群管理、审批、通讯录同步。
- 入站媒体是 `native` 引用，页面展示/二次发送需要先下载或重新上传。
- 2026-11-14 已用真实企业自建应用完成 **L4**：私聊入站 → `im/v1/messages` 出站成功，证据见 [L4 summary](../output/artifacts/20261114-100331-feishu-l4/summary.md)。
- 长连接端点根路径是 `https://open.feishu.cn/callback/ws/endpoint`，**不带 `/open-apis`**；真机首次验证时曾因此 404，已修正并加测试。
- 真机步骤与 21001 等错误码见 [l4-feishu-runbook.md](l4-feishu-runbook.md)。

### 测试

- `tests/fake-feishu.mjs` 独立实现加密与签名；`tests/fake-pbbp2.mjs` 独立实现 protobuf 编解码；`tests/fake-feishu-ws.mjs` 记录客户端发送帧并注入服务端帧。
- 覆盖：加密 challenge、请求头签名、sender_type 过滤、verificationToken、缺 message_id、mentions 映射、出站 open_id/chat_id、reply、文本上限、非 OPUS 拒绝、429/400 分类、长连接端点、ACK、心跳、分片、card 帧不 ACK、鉴权失败退出、端口释放。

## 10. 企业微信应用与共享加解密（第 5 轮）

### 链路

```text
企业微信应用被动回调（加密 XML）
  → 验签 + 解密
  → 只收 MsgType != event
  → Hub
  → POST cgi-bin/message/send（带 agentid）
```

### 共享加解密

- 第 3 轮的 `wecom_kf` 与第 5 轮的 `wecom` 使用同一套算法，已抽到 [`packages/shared/wecom-crypto.js`](../packages/shared/wecom-crypto.js)。
- 后续 `mp` 只需把 receiveid 校验从 `corpId` 换成 `appId`，AES 与签名算法不变。
- 导出：`signature` / `verifySignature` / `decryptMessage` / `encryptMessage`；`encryptMessage` 供测试回环和未来被动回复加密使用。

### 关键取舍

- 只收 `MsgType !== 'event'`；关注、菜单等事件不产生消息。
- 缺 `MsgId` 的草稿仍然交给 core 拒收，provider 不自己吞。
- 出站 `message/send` 带 `agentid`；`45009` / `-1` 可重试。
- 被动回调直接响应 `success`，不异步拉取（与微信客服不同）。

### 已知缺口（第 5 轮不做）

- 不处理图片/语音/文件，只转文本或 `[MsgType]` 占位。
- 不实现被动回复加密 XML，只走主动 `message/send`。
- 没有 L4 真机；验证等级是 L2（假平台加解密回环）。

### 测试

- `wecom` 10 条：URL 验证、文本回调、事件过滤、缺 MsgId、错误签名、出站 agentid、45009/40003、端口释放。
- `wecom_kf` 的 14 条在抽取 shared 之后仍然全绿，证明共享改动没有改变行为。

## 11. 微信公众号（第 6 轮）

### 链路

```text
公众号回调（明文或安全模式 XML）
  → 两条签名规则
  → 安全模式解密（receiveId = appId）
  → 只收 MsgType != event
  → Hub
  → POST cgi-bin/message/custom/send
```

### 两条签名规则（必须都实现）

- 明文模式：`sha1(sort(token, timestamp, nonce))`
- 安全模式：`sha1(sort(token, timestamp, nonce, echostr | Encrypt))`

只实现一条，另一个模式会直接 401——这是交接文档记录过的坑，本轮用两条测试分别锁住。

### 关键取舍

- 与企微共用同一套 AES；唯一差别是 receiveid 用 **appId** 而不是 corpId。`shared/wecom-crypto.js` 的 `decryptMessage` / `encryptMessage` 增加了 `receiveId` 覆盖参数。
- 只有 **服务号** 有客服消息能力；客服消息有 **48 小时窗口**，`45015` 不可重试。
- `45009` / `-1` 可重试。
- `MsgType=event` 忽略；缺 `MsgId` 的草稿交给 core 拒收。
- 安全模式用 `encrypt_type=aes` 区分；URL 验证的 echostr 也会被加密。

### 已知缺口（第 6 轮不做）

- 只做客服文本消息，不接模板消息、素材、图文。
- 不处理被动回复 XML，只走主动 `custom/send`。
- 没有 L4 真机；验证等级是 L2（假平台加解密回环）。

### 测试

- 明文/安全两种 URL 验证、两种回调、event 过滤、缺 MsgId、错误签名、出站、`45015`/`45009` 分类、端口释放。

## 12. CLI 真进程 E2E（第 7 轮）

### 测什么

```text
node packages/cli/index.js listen --jsonl
  → 真 HTTP 监听
  → 真 POST
  → Hub 规范化 + 去重
  → stdout JSONL
```

前 6 轮都只测 `assemble()` / `hub.*`，从没验证过 CLI 这个壳本身；这一轮补上。

### 两个 Windows 环境坑

- `child.kill()` 在 Windows 上是强制终止，进程来不及跑 handler，退出码是 `null` 而不是 `0` ⇒ 断言写 `code === 0 || code === null`。
- `listen` 必须同时接 `SIGINT` 与 `SIGTERM`，否则 Windows 下停不下来。两条 E2E 分别覆盖 `SIGTERM` 与 `SIGINT`。

### 命令

```text
npm run test:e2e        # 只跑 E2E，带 --test-timeout=20000
node --test --test-force-exit   # 全量 110 条，包含 E2E
```

### 已知缺口

- 只用 `http` 渠道（零凭据），不接真实平台；E2E 验证的是 CLI 壳与入站链路，不是 L4。
- E2E 不验证出站，只验证入站到 stdout。

## 13. 钉钉 Stream（第 8 轮）

### 链路

```text
POST /v1.0/gateway/connections/open（必须 Accept: application/json）
  → { endpoint, ticket }（90 秒、单次有效）
  → WebSocket endpoint?ticket
  → SYSTEM ping / disconnect、CALLBACK / EVENT 都要 ACK
  → CALLBACK 的 data 是 JSON 字符串
  → Hub
  → POST sessionWebhook（约 1.5h）→ 过期后 /v1.0/robot/... 主动发送
  → 连接关闭 / 半开 → 重新 open + 新 ticket 重连
```

### 关键点

- 不带 `Accept: application/json` 时钉钉会返回 XML，gateway open 直接失败。
- **ticket 90 秒有效且只能建一条连接**；断线后必须重新 `gateway open` 拿新 ticket，不能复用。
- **SYSTEM ping 要原样回显 `headers` 与 `data`**（`opaque`）；`disconnect` 先 ACK 再主动关闭，然后重连。
- CALLBACK 和 EVENT 的 ACK 格式不同：CALLBACK 的 `data` 是 `{"response":null}`，EVENT 要带 `{"status":"SUCCESS"}`。
- 服务端 ping 约 30 秒一次；客户端 90 秒收不到任何帧就关闭重连，避免半开连接。
- 回复不是固定 API，而是消息体里的 `sessionWebhook`；按「账号 + 会话」缓存运行态。`sessionWebhook` 约 1.5 小时过期，过期或报 `300001 session 不存在` 时改走 OpenAPI 主动发送。
- 主动发送：群聊用 `openConversationId`（即 `conversationId`）；单聊用 `senderStaffId`（应用发布上线后才稳定返回）。两者都需要 `robotCode`，优先取入站消息体，其次取配置。
- 凭据类 4xx 视为配置错误并停止重连，避免无限刷日志；429/5xx/网络错误才退避重试。
- `richText` 的图片在 `content.richText[]` 里（`{type:"picture",downloadCode}`），不是 `richTextContent`；`video.duration` 是字符串秒数。
- 出站图片只接受公网 URL；本地 `uploadId` 明确返回 `MEDIA_UNRESOLVED`，不静默降级。
- `conversationType='2'` 当群聊是社区约定，钉钉 SDK 只声明为 string，代码里标注为**未核实**。
- Stream 主动连出，不需要公网回调，是交接文档推荐的第一条 L4 真机路径。

### 已知缺口

- 入站图片/语音/视频/文件只保留 `downloadCode` 原生引用，尚未落盘；页面显示占位文本。
- 出站不支持 `video` / `audio` / `file`（需要先上传媒体换 `mediaId`），明确返回 `UNSUPPORTED_CAPABILITY`。
- 没有 L4 真机；验证等级是 L1（假 WS + 假 fetch），步骤见 [l4-dingtalk-runbook.md](l4-dingtalk-runbook.md)。

### 实现来源

- 按官方 Stream 协议自研，零运行时依赖；未复制任何第三方代码。
- 官方协议：<https://open-dingtalk.github.io/developerpedia/docs/learn/stream/protocol/>
- 官方 Node SDK 仅用于行为对照：<https://github.com/open-dingtalk/dingtalk-stream-sdk-nodejs>

### 测试

- 26 条：gateway 请求头、ticket 每次重连更新、SYSTEM ping 回显、disconnect 重连、CALLBACK/EVENT ACK、群聊约定、缺 msgId、richText/媒体段、sessionWebhook 出站、过期后 OpenAPI 单聊/群聊主动发送、`session 不存在` 兜底、token 缓存、限流/无效接收人分类、凭据错误停止重连、停止后不再重连。

## 14. conformance 与验证台账（第 9 轮）

### 为什么要 conformance

13 个 provider 各自写测试，但没有任何东西保证它们遵守同一套元数据规则。`packages/shared/conformance.js` 对**全量注册表**做机器校验：

- `id` / `label` / `platform` / `source` 非空
- `way` / `status` / `risk` / `login.kind` / `chatTypes` / `media` 合法
- 未实现渠道必须有 `note`
- `id` 唯一，且不能包含冒号（否则三元组会话键有歧义）

`checkChannels()` 返回问题列表，`assertConformant()` 在有问题时抛错；测试断言全量 21 渠道 0 问题。

### 验证台账

- [`docs/verification.md`](verification.md) 逐渠道标 L0~L4，是验证等级的唯一事实源。
- 当前 **L0 7 / L1 8 / L2 4 / L3 1 / L4 0**；真机 0 是最大缺口。
- 不要用测试数代替验证等级；`127 pass` 不等于 `13 个渠道都能接真实账号`。

### 测试

- 6 条 conformance：全量通过、缺 `source`、未实现缺 `note`、非法元数据、重复 `id`、`id` 含冒号。
- 全量门：`node --test --test-force-exit` → **127 pass**。

## 15. 持久化核心（store-sqlite，第一批）

### 为什么

前九轮的 core 是纯内存：重启丢去重表、游标和运行状态，出站没有持久化队列。`packages/store-sqlite` 用 Node 内置 `node:sqlite` 补上这一层，保持零运行时依赖。

### 表

| 表 | 用途 |
|---|---|
| `tenants` / `users` / `connections` | 租户、用户、平台账号连接；connection 自然键 `(tenant, provider, account)` |
| `conversations` | `(tenant, connection, kind, native_id, thread_id)` 唯一 |
| `messages` | `(tenant, conversation, native_id)` 唯一；文本/段链/媒体/原始引用 |
| `inbox_events` | `(tenant, source, event_id)` 唯一；持久化去重的事实源 |
| `event_log` | 本地单调 cursor，供 ABP Gateway/重放读取 |
| `commands` / `outbox` / `attempts` | 幂等命令、发送队列、每次平台尝试 |
| `sync_cursors` | 渠道拉取游标（如 `wecom_kf`） |

### Store API

- `openStore({ path, now })`
- `recordInbound(...)`：一个事务写会话、消息、Inbox、Event Log；唯一约束去重。
- `enqueueCommand(...)`：幂等键 + payload hash；同键同内容重放，同键异内容冲突。
- `claimOutbox(...)`：租约领取，支持租约过期回收；命令过期直接标 `expired`。
- `completeAttempt(...)`：`submitted / retry_wait / failed / unknown`；`outcomeKnown=false` 进入 `unknown`，不自动重发。
- `saveCursor/getCursor`、`listEvents`、`listMessages`、`listConversations`。

### 与 Hub 的集成

- `createHub({ store, tenantId, userId })`：传入 store 时，`ingest` 走持久化，唯一约束负责去重；不传 store 时保持原有内存行为，127 条基线不变。
- CLI `listen` 已默认写入 `./allbot.db`（`--db <path>` 可覆盖），并在启动时运行 Outbox worker；`send` 只写命令/Outbox，不再直接调用 provider。要有 `listen`/worker 在跑，命令才会真正发送。

### 已知边界

- `node:sqlite` 仍是实验 API，`DatabaseSync` 同步阻塞事件循环；单用户/单进程可接受，扩容前要评估 worker thread。
- WAL + `synchronous=FULL`，SQLite 仍只有一个 writer；多实例前需迁移或分库。
- 凭据加密、用户登录、ABP Gateway、用户侧 connector、配额/备份尚未实现。
- 本批测试：store 24 条 + Hub 集成 4 条 + Outbox worker 6 条 + CLI 持久化/入队 4 条；全量 **165 pass**。

