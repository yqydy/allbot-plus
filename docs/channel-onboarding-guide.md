# 渠道接入指南：接之前先看这份

> 面向：准备把真实平台账号接进 AllBot 的人（单用户本机使用）。
> 事实源：[渠道矩阵](channel-matrix.md)、[AMS 逐渠道映射](ams-v1-channel-mapping.md)、[验证台账](verification.md)。
> 任务进度与阻塞见 [渠道任务进度面板](channel-task-progress.md)。
> **复用优先与来源登记见 [reuse-registry.md](reuse-registry.md)**：先用官方 SDK/维护中的开源实现，采用项必须写 URL 与许可证。
> **逐渠道「创建什么机器人/账号、在哪创建、字段填到哪」见 [逐渠道接入配置索引](channel-setup/README.md)（一渠道一页）。**
> 本文只讲「怎么接、注意什么」，不重复协议细节。
>
> **统一总览与逐渠道对接**：[channel-integration-guide.md](channel-integration-guide.md)（21 个渠道、配置段、创建步骤、页面绑定与验证命令）。

---

## 0. 先记住两套名字

渠道在代码/页面/CLI 里用的是 **channel id**，在 `allbot.config.json` 里用的是**配置段名**，两者不完全一样：

| channel id | 配置段 | 说明 |
|---|---|---|
| `qqbot` | `qqbot` | 一致 |
| `wecom_kf` | **`wecomKf`** | 下划线变驼峰 |
| `wecom` | `wecom` | 一致 |
| `mp` | `mp` | 一致 |
| `feishu` | `feishu` | 一致 |
| `dingtalk` | `dingtalk` | 一致 |
| `onebot` | `onebot` | 一致 |
| `xianyu` | **`catbus`** | 五个 catbus 平台共用一个配置段，用 `accounts[].platform` 区分 |
| `taobao` | **`catbus`** | 同上 |
| `xhs` | **`catbus`** | 同上 |
| `douyin` | **`catbus`** | 同上 |
| `jd` | **`catbus`** | 同上 |
| `weibo` | `weibo` | 一致；已改为 official Open IM，不再走 catbus |
| `weibo_web` | **`weibo.web`** | 独立渠道；网页版 Cookie 好友私信，与官方 Open IM 的 `weibo` 并存 |
| `wechat_ipad` | **`wechatIpad`** | 本机 iPad 协议网关；配置段为驼峰 |
| `http` | `http` | 一致 |
| `taobao_merchant` | **`taobaoMerchant`** | 淘宝商家（官方开放平台），与 `catbus` 的 `taobao` 买家私信渠道并存 |

写配置、看日志、在页面里认渠道时，先确认自己说的是哪一套名字。

---

## 1. 21 个渠道的准确名称与状态

| # | channel id | 中文名 | 方式 | 状态 | 风险 | 能接吗 |
|---|---|---|---|---|---|---|
| 1 | `qqbot` | QQ 官方机器人 | official | 🟡 代码就绪 | none | 可以，需 QQ 开放平台应用 |
| 2 | `wecom_kf` | 微信客服 | official | ✅ **已实现（L4）** | none | 可以，需企业微信客服账号 |
| 3 | `wecom` | 企业微信应用 | official | ✅ **已实现（L4）** | none | 已接真实成员，L4 往返通过 |
| 4 | `feishu` | 飞书 | official | ✅ **已实现（L4）** | none | 已接真实企业自建应用，长连接收发通过 |
| 5 | `dingtalk` | 钉钉 | official | 🟡 代码就绪 | none | 可以，Stream 模式 |
| 6 | `onebot` | QQ 真实号 | protocol | ✅ **已实现（L4）** | **high** | 可以，需自建 NapCat / Lagrange |
| 7 | `xianyu` | 闲鱼 | cli | 🟡 代码就绪 | **high** | 可以，需本机 catbus 登录态 |
| 8 | `taobao` | 淘宝千牛 | cli | 🟡 代码就绪 | **high** | 可以，仅私聊、不能按用户发起 |
| 9 | `xhs` | 小红书 | cli | ✅ 已实现（L4） | **high** | 可以，单聊可发、群聊只读 |
| 10 | `douyin` | 抖音 | protocol | ✅ 已实现（L4） | **high** | 可以，仅私聊 |
| 11 | `jd` | 京东咚咚 | cli | ✅ 已实现（L4） | **high** | 可以，买家侧商家客服私聊（需 catbus 登录态） |
| 12 | `http` | 通用 HTTP webhook | webhook | 🟡 代码就绪（L3） | none | 可以，任意系统 POST 进来 |
| 13 | `bilibili` | B站私信 | cli | ✅ **已实现（L4）** | high | 已接真实账号（复用 bili-cli 扫码登录）；非官方 Web IM，账号与合规风险高 |
| 14 | `weibo` | 微博个人机器人 | official | ✅ 已实现（L4，仅所有者 ↔ 龙虾助手） | none | 可以，需私信 @微博龙虾助手 获取 Open IM `appId`/`appSecret` |
| 15 | `weibo_web` | 微博好友私信 | automation | ✅ **已实现（L4）** | **high** | 自动登录 + 真实好友入站/出站通过；需已登录 `weibo.com` 的浏览器 Cookie，好友/互关单聊 |
| 16 | `wechat_ipad` | 微信ipad | protocol | ✅ **已实现（L4）** | **high** | 需要本机 iPad 网关（`stay-windows-amd64.exe`）+ Redis + 已扫码登录的 iPad；WS 收、HTTP 发，单消费者；2026-11-20 真实入站 + 出站通过 |
| 17 | `wecom_aibot` | 企业微信智能机器人 | official | ✅ **已实现（L4）** | none | 企业微信客户端 → 工作台 → 智能机器人 → 创建机器人 → API 模式 + 使用长连接，拿 Bot ID / Secret；2026-11-20 真实私聊入站 → 出站 `ok:true`；渠道账号页支持表单绑定/重登/解绑；当前仅文本收发，断线不重放 |
| 18 | `kook` | KOOK | official | ✅ **已实现（L4）** | none | 可以，Bot Token + WebSocket 网关 |
| 19 | `openim` | OpenIM Server | protocol | 🟡 代码就绪（L3） | low | 可以，需要 OpenIM Server；不在 Web 渠道列表展示 |
| 20 | `wechat_selkies` | 微信桌面版（Selkies） | automation | ✅ **已实现（L4）** | high | 需要 Docker 官方微信 Linux + Selkies/Pelorus；文本/引用/群聊 @/图片已真机通过 |
| 21 | `taobao_merchant` | 淘宝商家（官方开放平台） | official | 🟡 代码就绪（L1） | none | 需要企业主体 + 淘宝开放平台 AppKey/AppSecret/SessionKey；仅同步店铺信息与订单事件，不含买家私信 |

> **渠道状态以 [verification.md](../verification.md) 与 [channel-matrix.md](../channel-matrix.md) 为准；`bilibili`、`weibo` 已完成真实账号 L4（`weibo` 仅所有者本人 ↔ @微博龙虾助手，不接收第三方私信），`weibo_web` 已完成 L4（真实好友入站 + 出站），`wechat_ipad` 已完成真实网关 L4，`wechat_selkies` 已完成真机 L4；`http`、`openim` 为代码就绪（L3），保留代码与 CLI 能力但不在 Web 渠道列表展示。**

---

## 2. 接入前检查清单

0. **先做复用评估**：搜索官方 API/SDK、维护中的开源项目和其他公开实现；采用项（名称、URL、许可证、版本、复用方式）登记到 [reuse-registry.md](reuse-registry.md)；决定自研要在表里写明原因。没有评估结论不要开始写 provider。
1. **先复制配置**：`cp allbot.config.example.json allbot.config.json`。没有配置文件时只会注册 planned/unavailable 登记项，看起来像「实现全丢了」。
2. **确认渠道 id 和配置段名**：见 §0，尤其 `wecomKf` 和 `catbus`。
3. **准备凭据**：官方渠道需要开放平台应用；账号控制渠道需要本机协议端或 CLI 登录态。
4. **决定回调方式**：`qqbot` 默认走主动连出的 WS 网关，不需要公网回调；也可切到官方 Webhook（Ed25519 验签，需要平台访问到的 HTTPS 回调）。`wecom` / `wecom_kf` / `mp` 需要平台能访问到的 HTTP 回调；`feishu` 默认走官方长连接，不需要公网回调（只有 `mode: "webhook"` 才需要）；`dingtalk` 是主动连出的 Stream，不需要公网回调；`http` 是本地监听。
5. **单用户实例**：首个账号注册并接管 `default` 后，注册入口会关闭。换账号前先想清楚，必要时备份/删除 `allbot.db` 重新初始化。
6. **密钥只进 `allbot.config.json`**：该文件已被 gitignore；不要写进文档、截图、日志或提交。
7. **媒体目录**：附件默认落盘到 `./allbot.media/`，可用 `ALLBOT_MEDIA_DIR` 覆盖；备份数据库时一起备份它。
8. **端口不冲突**：示例配置里各 provider 的本地回调端口是 8787/8790/8791/8792/8793，Web 是 8788；按需改。

---

## 3. 逐渠道接入要点

### 3.1 `http`（通用 webhook）

- 配置：`port`、`path`、`token`、`replyUrl`。
- 入站：任意系统 `POST http://127.0.0.1:<port><path>`，字段可用 `id/messageId`、`conversationId/sessionId/chatId`、`from/sender`、`content/text`、`attachments`。
- 出站：POST 到 `replyUrl`，body 带 `conversationId/text/segments`。
- 注意：这是唯一零凭据可完整验证的渠道，建议第一个接。

### 3.2 `onebot`（QQ 真实号）

- 配置：`wsUrl`（正向 WS）、`httpUrl`（HTTP API）、`accessToken`。
- 前提：本机先跑 NapCat / Lagrange，并完成 QQ 登录。
- 注意：开启 `message_sent` 会收到自己发的消息，已按 `self_id` 标为 outbound，不要让它触发自动回复。
- 真机记录见 [l4-onebot-runbook.md](l4-onebot-runbook.md)。

### 3.3 catbus 五平台（`xianyu` / `taobao` / `xhs` / `douyin` / `jd`）

- 配置：`binPath` + `accounts[{ id, platform, account, binPath?, script?, selfId? }]`；`selfId` 用于识别群聊里自己发出的消息（单聊已能自动识别）。
- 前提：本机安装 catbus，并已完成对应平台登录（登录态在 catbus 自己的目录，不归 AllBot 管）。
- 注意：
  - 闲鱼/淘宝只能发文字+图片；小红书/京东只能发文字；抖音支持图片/视频/文件/卡片。
  - 小红书 `group:` 群聊会话只读，发送会在 provider 层直接返回 `UNSUPPORTED`；单聊自发消息按 `from.id`/`conversation_id` 识别为 outbound，不会触发自动回复；群聊自发消息需要配置 `selfId`。
  - 淘宝、京东不支持按用户 `--to` 发起会话：淘宝纯数字商品 ID / 淘宝·天猫·`tb.cn` 链接走 `--item`，已有会话走 `--conversation`；京东用商家 `venderId`/商品/订单。
  - 淘宝只支持 Cookie 登录（`unb`、`_m_h5_tk`、`cookie2`），步骤见 [channel-setup/taobao.md](channel-setup/taobao.md)。
  - 风控（退出码 5 / `RISK_CONTROL`）**不可连续重试**，会加重风控。
  - 这些都是高风险渠道；页面会标红。

### 3.4 `qqbot`（QQ 官方机器人）

- 配置：`appId`、`appSecret`、`sandbox`、`transport`（`websocket` 默认 / `webhook`）、`botSecret`（Webhook 验签用，缺省回退 `appSecret`）、`allowActive`、`intents`、`port`、`path`、`paths`。
- 前提：QQ 开放平台创建机器人并拿到凭据。WS 网关不需要公网回调；Webhook 需要平台能访问的 HTTPS 地址（端口只允许 80/443/8080/8443）并配置 `botSecret`。
- 注意：
  - 2026-08-10 起官方接口域名统一为 `https://api.bot.qq.com`；沙箱仍用 `https://sandbox.api.sgroup.qq.com`，可用 `apiBase` 覆盖。
  - 群 @ 消息是 `GROUP_AT_MESSAGE_CREATE`，单聊是 `C2C_MESSAGE_CREATE`，都需要 `intents=1<<25`（33554432）；全量群消息 `GROUP_MESSAGE_CREATE` 需要额外权限，已按同样结构处理。频道事件另配 `1<<30` / `1<<12`。
  - 被动回复必须带入站事件的 `msg_id`，并用递增的 `msg_seq` 做原生幂等：C2C 60 分钟/4 次、群 5 分钟/5 次；频道不用 `msg_seq`。
  - 群/C2C 没有可用被动上下文时 AllBot 默认直接拒绝发送，不会静默改成主动消息；只有账号确有主动消息额度时才设置 `allowActive: true`。
  - 富媒体先上传换 `file_info`；上传接口只接受公网 URL，本地附件（uploadId）目前发不出去。频道只支持图片 URL 出站。
  - 群/C2C/频道发送端点可用 `config.paths.group/c2c/guildChannel/guildDm` 覆盖。

### 3.5 `wecom_kf`（微信客服）

- 配置段名是 **`wecomKf`**：`corpId`、`corpSecret`、`token`、`encodingAesKey`、`openKfId`、`port`、`path`。
- 前提：企业微信客服账号 + 公网 HTTPS 回调地址。
- 注意：
  - `corpSecret` 要填**微信客服 Secret**（企业微信后台 → 微信客服 → 开发配置），不是通讯录 Secret；2023-12-01 起系统应用 secret 已不可用。
  - 回调只给 `Token/OpenKfId`，真正的消息要再调 `sync_msg` 拉取；实现已按「先回 200 再异步拉」处理。
  - 只转 `origin=3`（客户发送）；`5` 是接待人员、`4` 是系统事件，不要再按旧文档写成 `5`。
  - 48 小时/5 条窗口；`openKfId` 发消息必填。
  - 回调 Token 10 分钟有效；`sync_msg` 可拉最近 3 天；`has_more=1` 时列表可能为空。
  - 游标会按 `wecom_kf|<accountId>|<openKfId>` 落 SQLite `sync_cursors`，重启后继续；出站带 `msgid` 幂等。
  - 发链接必须带缩略图（官方要求 `thumb_media_id`），提供 `segment.thumbnail` 即可；语音只支持 AMR。
  - 完整接入、真机验证与错误码见 [l4-wecom-kf-runbook.md](l4-wecom-kf-runbook.md)；2026-11-13 已完成真实微信客户入站与出站 L4 验证。

### 3.6 `wecom`（企业微信自建应用）

- 配置：`corpId`、`corpSecret`、`agentId`、`token`、`encodingAesKey`、`port`、`path`。
- 前提：企业微信自建应用 + 公网 HTTPS 回调；成员在应用可见范围内。
- 注意：
  - 回调 5 秒内响应；GET 验证 1 秒内返回纯明文（不带引号/BOM/换行）。
  - 只收 `MsgType≠event`，事件回调直接忽略，避免事件自环；内外层 `AgentID` 都会校验。
  - `text` 上限 2048 字节，实现自动按 UTF-8 字节分片；分片中途失败会标记结果未知。
  - `access_token` 失效自动刷新一次；`45009/45033` 可重试，`40003` 不可重试。
  - 媒体：图片 JPG/PNG ≤10 MB、语音 AMR ≤2 MB、视频 MP4 ≤10 MB、文件 ≤20 MB；其他格式按文件发送。
  - `link` 发图文消息（`news`），`card` 发 `textcard`；卡片没有 `http(s)` URL 时降级为文本。
  - 开启「企业可信 IP」后，接口会校验出口 IP，未配置会报 `60020`。
  - 入站语音/视频/文件目前只有 `MediaId`，页面暂不能直接播放/下载（系统级媒体代理缺口）。
- 真机步骤与错误码见 [l4-wecom-runbook.md](l4-wecom-runbook.md)。

### 3.7 `feishu`（飞书）

- 配置：`appId`、`appSecret`；`mode` 决定入站方式：
  - `mode: "ws"`（推荐，示例默认）：官方长连接，主动连出，**不需要公网回调**；`encryptKey` / `verificationToken` / `port` / `path` 都不参与。
  - `mode: "webhook"`：事件订阅 v2 回调，需要公网 HTTPS；配了 `encryptKey` 就必须验签/解密（`timestamp` / `nonce` 取自 `X-Lark-Request-Timestamp` / `X-Lark-Request-Nonce` 请求头）。
  - `mode: "auto"`（代码默认）：有 `port` 走 webhook，否则走 ws；示例显式写 `ws`。
- 前提：飞书企业自建应用（个人版不能建长连接应用），开启机器人能力并订阅「接收消息 v2.0」。
- 注意：
  - `content` 是 **JSON 字符串**，不是对象；`@_user_1` 占位符会结合 `mentions` 转成 AMS `mention` 段。
  - 只收 `sender_type=user`，机器人/应用消息会被过滤。
  - 长连接事件必须在 3 秒内处理并 ACK；每个应用最多 50 条连接，多连接时同一事件只投递给其中一个。
  - 文本 150 KB、卡片/富文本 30 KB；语音仅 OPUS、视频仅 MP4；`uuid` 1 小时幂等。
  - 真机步骤与常见问题见 [l4-feishu-runbook.md](l4-feishu-runbook.md)；2026-11-14 已完成真实企业自建应用私聊入站 → 出站 L4，证据见 [L4 summary](../output/artifacts/20261114-100331-feishu-l4/summary.md)。

### 3.8 `dingtalk`（钉钉）

- 配置：`clientId`、`clientSecret`。
- 前提：钉钉应用；Stream 主动连出，**不需要公网回调**，最容易在本地验证的官方渠道。
- 注意：
  - `POST /v1.0/gateway/connections/open` 必须带 `Accept: application/json`；SYSTEM 帧也要 ACK。
  - 回复是 POST 到消息体里的 `sessionWebhook`，每个会话会过期；实现只保存在运行态，不写进消息。
  - 出站图片需要公网 URL；本地附件（uploadId）发不出去。
  - 详细接入与 L4 验证步骤见 [l4-dingtalk-runbook.md](l4-dingtalk-runbook.md)。
