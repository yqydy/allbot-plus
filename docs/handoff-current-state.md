# AllBot 当前状态交接（2026-12-10）

> **2026-11-27 AMS 对外契约**：SQLite v5 分离命令与平台消息 ID，Web 和 CLI 原子保存待发送消息，SSE 提供发送状态及回显归并事件。显式 AMS 请求按降级策略执行，旧 Web 的结构化引用路径兼容。OneBot 和 HTTP 启用单条回显归并。入站未知文本格式按纯文本接收，自定义扩展和正文字面值可从时间线和 SSE 读取。微博好友私信与企微智能机器人入站引用已映射，QQ 与钉钉的在线状态会注明发送限制。99 个包内测试文件串行执行，1258 项通过，失败 0 项。见[实施与验收](plans/2026-11-27-ams-v1-contract-stabilization.md#实施与验收)。

> **最近一次会话快照**：[handoff-2026-11-20.md](handoff-2026-11-20.md)——2026-11-20 的渠道目录、登录一键化、OneBot/NapCat、并发锁、状态刷新、AMS 修复与平台阻塞。
>
> **给谁**：接手 AllBot 的人或 AI Agent。
> **与原交接文档的关系**：[handoff-rebuild-from-zero.md](handoff-rebuild-from-zero.md) 是「从零复刻到第 9 轮基线」的唯一规格，其中的历史结论不修改。本文记录**第 9 轮基线之后**的当前状态：持久化核心、Outbox worker、`send` 入队、产品形态与安全决策。两者冲突时，以本文和对应事实源为准；涉及历史结论的偏差另写勘误，不回头改原文档。
> **最后核对**：2026-11-20 新增 `wechat_ipad`（本机 iPad 协议网关，WS 收 + HTTP 发），已完成真实网关入站 + 出站 L4；2026-11-19，OneBot 增加页面「启动协议端」与入站断线自动重连；2026-11-17，14 个已接入渠道补齐页面内账号接入与在线状态（扫码/浏览器/表单/外部四种流程、重新登录、检测、解绑、配置写回与 provider 热加载）；2026-11-16 微博 `weibo` 用真实 Open IM 凭证完成所有者本人 ↔ @微博龙虾助手 的入站与出站 L4（仅此范围，不接收第三方私信），`weibo_web`（PC 网页版 Cookie 好友私信）完成真实好友入站与出站 L4；2026-11-24 补齐 OneBot 11 CQ 码字符串解析、`message_sent`、HTTP POST/反向 WS 入站与 OneBot 12 兼容模式，并新增 OpenIM Server provider（webhook 入站 + `send_msg` 出站 + seq 回补，真实 OpenIM Server v3.8.3 联调 L3）；2026-11-26 完成全渠道结构化引用：服务端解析 `replyTo` 目标并转换为 `<provider>.quote.v1` custom 引用段，21 个渠道显式声明引用能力，Web 收件箱支持引用发送与引用块渲染；2026-11-26 完成全渠道媒体段收发验证（图片/视频/语音/文件/表情/链接/位置逐项契约测试）并修复 4 处实现缺口；2026-12-10 `kook`（官方 Bot Token + WebSocket 网关）完成真实入站 + 出站 L4（`06814f08…` → `6c402c27…`，回显已合并），并按 AMS v1 修正 `platformMessageId`/`outcomeKnown`/自身消息方向；当前 **1565 pass / 0 fail**（串行全量）；渠道目录与登录一键化改造尚未提交。
> **2026-12-10 AMS 事件通道 P1**：core 增加 `emit.event` / `ingestEvent` / `onEvent` 与事件统计；store 增加 `recordEvent` / `pruneEvents`，事件去重复用 `inbox_events`；OneBot 11 的 `group_recall` / `friend_recall` 映射为 `message.deleted`，真实群撤回 L4 通过（群 `1132430264` 消息 `1630962182`，证据 [summary](../output/artifacts/20261210-144329-onebot-event-l4/summary.md)）。OneBot HTTP 动作按版本分流：11 走 `POST /{action}`，12 走 `{action,params,echo}` 请求体（可用 `httpActionStyle` 覆盖）；真实群 `1132430264` 已返回 3 名成员。串行全量 **1640 pass / 0 fail**。
>
> **2026-12-10 提及/目录/可靠性收口**：修复 Web 目录请求竞态；KOOK `@here` 保留 scope 并支持断线 resume；钉钉群聊 @ 走 sessionWebhook 的 `at.atUserIds`（主动发送返回 `MENTION_REQUIRES_WEBHOOK`），成员目录需 `qyapi_chat_manage`、无权限回退最近发言成员；飞书/KOOK/OpenIM 成员目录补分页；事件保留调度（`events.retentionDays`，schema v6 索引）；SSE 按事件类型刷新；目录 5 分钟缓存 + 8 秒超时；全量 **1640 pass / 0 fail**。
>
> **2026-12-10 群成员目录审计**：OneBot、KOOK 实测正常；QQ 官方 app 凭据失效（100016），钉钉缺 `qyapi_chat_manage`，飞书无群会话可测；`wecom_aibot` 无官方成员接口，`wechat_ipad` 已按网关 `GetChatroomMemberDetail` + `MsgItem.AtUserList` 实现目录与出站 @（假平台 L1，请求字段/真实 @ 待真机）。目录失败原因已透传到页面，不再静默只剩 @所有人。
>
> **2026-12-10 微信 iPad 图片与原生引用**：WS/Redis 帧里的 `img_buf` 只有 `len`，入站图片此前因此降级；现优先用图片 XML 的 `aeskey + cdn url` 调 `POST /message/SendCdnDownload` 直连下载（真实网关已验证：889KB 图片一次返回），失败再按 `msg_id` 走 `GetMsgBigImg`，最终落盘 `uploadId`。出站引用从文本降级改为 `POST /message/SendAppMessage` 的原生 `appmsg type 57 + refermsg`；关键点是 `ContentXML` 只能放内层 `<appmsg>`，带 `<msg>` 包裹会被微信拒绝（`ret=-2`）。`capabilities.reply.quote=true`；真实群引用已发送成功（平台消息 ID `760488490368052500`）；真实群入站图片也已落盘 `image:uploadId`。contract 测试 59 条。
>
> **2026-12-11 撤回展示与多渠道接入**：Web 收件箱读取 `message.deleted` 事件，在会话时间线给被撤回消息补 `deletedAt` 并显示“该消息已撤回”占位（不展示原文、不提供引用入口），会话列表预览同步；原消息仍保留在 `messages` 表。事件渠道已扩到 OneBot（L4）、飞书、企微客服、QQ 频道、微博网页版和通用 HTTP（假平台 L1，真机待验证）；其余渠道平台侧没有可关联原始消息的撤回信号，已在 [ams-v1-channel-mapping.md](ams-v1-channel-mapping.md) §4.18 逐渠道登记。串行全量 **1565 pass / 0 fail**。
>
> **2026-11-22 认证核对**：首次注册后即可使用密码和图形验证码登录，已注册但尚未验证邮箱的旧账号也可使用原密码。Node.js v24.22.3 串行全量测试 1062 项通过。
> **2026-11-23 AMS 核对**：出站已支持消息级和段级扩展，Core 按目标能力校验 `custom` 的平台与 schema。通过 `http.channels` 可配置独立的 `x-*` 渠道。Node.js v22.23.1 串行全量 1066 项通过。见[改动与验证](ams-v1-runtime-changes.md)和[动态架构图](ams-v1-runtime-architecture.html)。
> **身份决策更新**：目标是单用户实例，由受控 bootstrap 创建真实 `ownerUserId`，之后只有登录；不使用 `default` 身份、不提供普通注册。本文后续描述的“首个注册账号接管 default”是当前代码现状和待迁移债务，不是继续采用的产品规则。

---

## 0. 30 秒版

| 问题 | 答案 |
|---|---|
| 这是什么 | 自用的「多渠道消息聚合底座」：QQ / 微信 / 飞书 / 钉钉、闲鱼 / 淘宝 / 小红书 / 抖音 / 京东等平台的私信收进统一入口 |
| 现在做到哪 | 登记 21 个渠道：**真正已实现 18 个（`onebot`、`dingtalk`、`qqbot`、`wecom_kf`、`wecom`、`wecom_aibot`、`feishu`、`xhs`、`douyin`、`jd`、`xianyu`、`taobao`、`bilibili`、`weibo`、`weibo_web`、`wechat_ipad`、`kook`、`wechat_selkies`，L4 真机）**，代码就绪 3 个（`http` L3、`openim` L3、`taobao_merchant` L1）；认证、AMS v1、出站富媒体、三栏收件箱、附件上传与**渠道账号接入/在线状态**已进入代码；真实 owner bootstrap 尚未迁移完成 |
| 与原目标的关系 | 第 9 轮 127 条基线全部保留并通过；当前工作区共 1565 条（合并后以提交前全量门为准），新增测试覆盖以实际文件和行为为准，不再按九轮固定数量验收 |
| 技术栈 | Node ≥ 22.18；**零运行时依赖**（不用 `npm install`）；ESM；MIT；`node:sqlite` |
| 本地怎么开发 | 本地 **B**：Node 服务监听 `127.0.0.1`，浏览器访问收件箱 |
| 最终形态 | **个人单用户**：本机或单台服务器上一个用户绑定自己的平台账号；**不做多租户、不做 SaaS**，也不做桌面应用端 |
| 现在最该做什么 | 凭据加密、备份/导出与 owner bootstrap 迁移；SMTP 按用户要求暂缓，React UI 后续替换最小页面（见 §11） |
| 一句话铁律 | **不复制三方代码**；provider 只做翻译；去重 / 路由 / 重试归 core；`messageId` 必填 |

---

## 1. 仓库与工具链

| 项 | 值 |
|---|---|
| 仓库根目录 | 本仓库 |
| 远端 | `git@github.com:yqydy/news-platfrom.git` |
| 分支 | `main`，跟踪 `origin/main` |
| 当前 HEAD | 收件箱提交 `feat: add inbox API, SSE and minimal web UI`；AMS core 归一化在工作区，尚未提交 |
| Node | 本机 `v22.23.1`；`package.json` 要求 `>=22.18` |
| 依赖 | 无运行时依赖；`pnpm-workspace.yaml` 只声明 workspace，不需要 install |
| 配置 | `allbot.config.example.json`（入库、无密钥）；`allbot.config.json`（本机真实配置、已 gitignore） |
| 数据库 | 默认 `./allbot.db`；`allbot.db` / `-wal` / `-shm` 均已 gitignore |

常用命令：

```bash
node --test --test-force-exit
node packages/cli/index.js doctor
node packages/cli/index.js platforms --json
node packages/cli/index.js listen --jsonl
node packages/cli/index.js send http local dm peer-1 "你好"
node packages/cli/index.js serve --db ./allbot.db --port 8788
```

> `listen` 默认写 `./allbot.db`，可用 `--db <path>` 覆盖。**`send` 只入队**，真正发送由 `listen` 进程内的 Outbox worker 完成；没有 worker 在跑时命令会停在 `queued`。

---

## 2. 当前验收快照

| 判据 | 当前结果 | 证据 |
|---|---|---|
| 全量测试 | **1565 pass / 0 fail**（2026-12-11 加入撤回展示与多渠道事件后串行实测） | `node --test --test-force-exit --test-concurrency=1` |
| Web 收件箱 | 现有 legacy 注册/验证/登录/收件/回复/新会话通过；目标身份路径为 bootstrap + 登录；QQ 真机往返证据保留 | `output/artifacts/20261113-114159-onebot-web-l4/` |
| 九轮基线 | 127 条仍全部通过 | 同上 |
| 渠道装配 | **23（代码装配 23 / planned 0 / unavailable 0）**；其中真机已实现 **17（onebot、dingtalk、qqbot、wecom_kf、wecom、wecom_aibot、feishu、xhs、douyin、jd、xianyu、taobao、bilibili、weibo、weibo_web、wechat_ipad、kook）** | `doctor` + [channel-matrix.md](channel-matrix.md) |
| 按接入方式 | `official 9 · protocol 4 · cli 6 · automation 3 · webhook 1` | `doctor` |
| conformance | **23 渠道 0 问题** | `packages/shared/tests/conformance.test.mjs` |
| E2E | 3 条真进程测试绿 | `packages/cli/tests/e2e.test.mjs` |
| 真机 L4 | **18 个：`onebot`、`dingtalk`、`qqbot`、`wecom_kf`、`wecom`、`wecom_aibot`、`feishu`、`xhs`、`douyin`、`jd`、`xianyu`、`taobao`、`bilibili`、`weibo`、`weibo_web`、`wechat_ipad`、`kook`、`wechat_selkies`**（逐渠道等级见 `docs/verification.md`） | `docs/verification.md`；微信 iPad 本轮新增证据 `output/artifacts/20261210-181835-wechat-ipad-image-quote/summary.md`；KOOK 证据 `output/artifacts/20261210-111500-kook-l4/summary.md`；wechat_selkies 证据 `docs/handoff-2026-12-11-wechat-selkies.md#5-验证证据2026-12-11` |
| 工作区 | 有未提交修改，本地提交未推送 | `git status -sb` |

`doctor` 输出随本机配置与账号变化，不要写死。本 workspace 当前为：

```text
已装配渠道: 18（实现 18 / planned 0 / unavailable 0）
按方式: {"official":8,"protocol":4,"cli":5,"automation":1}
已实现里的高风险渠道: xianyu, taobao, xhs, jd, douyin, onebot, bilibili, weibo_web, wechat_ipad
```

> 没有 `allbot.config.json` 时装配数量会减少（不含需要配置的官方渠道），这是设计行为，不是实现丢失。`packages/planned` 登记表当前为空：milky、wechat_auto、douyin_im 已按要求移除。
> `doctor` 的 `implemented 21` 是**代码装配数**；真正已实现（接真实账号并收发验证）有 **18 个：`onebot`、`dingtalk`、`qqbot`、`wecom_kf`、`wecom`、`wecom_aibot`、`feishu`、`xhs`、`douyin`、`jd`、`xianyu`、`taobao`、`bilibili`、`weibo`、`weibo_web`、`wechat_ipad`、`kook`、`wechat_selkies`**。其余 3 个是「代码就绪、待真机」（`http` L3、`openim` L3、`taobao_merchant` L1；`openim` 已用真实 OpenIM Server v3.8.3 联调，未接真实用户 SDK 客户端）。`weibo` 的官方 Open IM 只覆盖所有者本人 ↔ @微博龙虾助手，不接收第三方私信；好友私信使用独立渠道 `weibo_web`（网页 Cookie，L4：真实好友入站 + 出站通过）。`wechat_ipad` 连接本机 iPad 协议网关（WS 收 + 纯 HTTP 发），2026-11-20 完成真实入站与出站 L4，2026-12-10 补齐入站图片 CDN 下载与出站原生引用（见 §9.1）。`wechat_selkies` 2026-12-11 完成文本/原生引用/群聊 @/图片真机联调，台账已升 L4。

---

## 3. 包职责

```text
packages/
├── core/            # Hub、统一消息模型、注册表、去重、总线；ams.js（AMS v1 归一化）；outbox-worker.js
├── shared/          # conformance 校验、企微加解密
├── planned/         # 2 个 planned + 1 个 unavailable 的代码登记（始终注册）
├── store-sqlite/    # SQLite：schema v1→v2 迁移；Inbox / Event Log / Command / Outbox / Attempt / Session / Token
├── auth/            # 注册、邮箱验证、登录、会话、限流、图形验证码、CSRF
├── server/          # 认证 + 收件箱/发送 API + SSE + 静态页面（Cookie + CSRF）
├── provider-catbus/ # 闲鱼 / 淘宝 / 小红书 / 京东（共用 1 个包；抖音已迁出）
├── provider-douyin/ # 抖音：spawn scripts/douyin-bridge（@alemonjs/douyin SDK，MIT）
├── provider-onebot/ # OneBot 11（NapCat / Lagrange 等协议端）
├── provider-http/   # 通用 webhook 兜底
├── provider-qqbot/  # QQ 官方机器人
├── provider-wecom-kf/ # 微信客服
├── provider-wecom/  # 企业微信应用
├── provider-feishu/ # 飞书
├── provider-dingtalk/ # 钉钉 Stream
└── cli/             # platforms / doctor / listen / send
```

约定：一个 provider 包可以注册多个渠道（catbus 5 个）；同类差异参数化，不复制代码。测试必须在各包 `tests/` 内，不建顶层 `test/`。

---

## 4. 运行架构与数据流

```text
入站：
平台报文 → provider 解析成 draft → core.Hub.normalizeInbound
        → store.recordInbound（一个事务：conversation + message + inbox + event_log）
        → 订阅者（CLI stdout / SSE）

出站：
CLI send / Web 发送 / 未来协议网关 → enqueueCommand（幂等键 + payload hash）
        → outbox: queued → worker.claimOutbox（租约）
        → provider.outbound.sendText
        → completeAttempt → submitted / retry_wait / failed / unknown
```

- Web 发送成功后还会写一条 outbound 消息与 `message.sent` 事件，时间线和 SSE 才能看到自己发出的内容。
- `serve` 在单进程内启动渠道、Hub、Outbox worker、HTTP 服务和 SSE；不要与 `listen` 同时运行。

- `createHub({ store, tenantId, userId })`：传 store 时 `ingest` 持久化，唯一约束负责去重；不传 store 保持原内存行为。
- **当前实现债务**：部分 store/Hub API 仍默认注入固定 tenant/user，认证仍由首位普通注册者接管哨兵身份。这只描述当前代码，不是目标架构。
- **目标身份路径**：受控 bootstrap 创建真实 ownerUserId；无普通注册；缺失身份拒绝；旧身份和引用通过版本化迁移重写并检查完整性。
- 账号控制渠道当前可在本机直接运行；只有将来确需跨机器时才实现 connection 级 connector。
- 当前统一消息模型仍是 legacy 形态：`sessionKey = channel:messageType:sessionId`，**不含 tenant/account**。上服务器前后需要决定是否升级会话键；这是未决项，不要默默改。
- 单进程：SQLite、Hub、Outbox worker 都在 `listen` 进程内。

---

## 5. SQLite 数据模型与不变量

文件：`packages/store-sqlite/index.js`，使用 Node 内置 `node:sqlite` 的 `DatabaseSync`。

| 表 | 关键约束 / 用途 |
|---|---|
| `tenants` / `users` | 当前 legacy schema 的作用域与用户表；哨兵身份待迁移，不作为产品模型 |
| `connections` | 平台账号连接；自然键 `(tenant_id, provider_id, account_id)` |
| `conversations` | `(tenant_id, connection_id, kind, native_id, thread_id)` 唯一 |
| `messages` | `(tenant_id, conversation_id, native_id)` 唯一；`native_id` 即平台 `messageId` |
| `inbox_events` | `(tenant_id, source, event_id)` 唯一，持久化去重的事实源 |
| `event_log` | 本地单调 cursor，供协议网关 / 重放读取 |
| `commands` | `(tenant_id, bot_app_id, idempotency_key)` 唯一 + payload hash |
| `outbox` | 发送队列；状态、尝试次数、下次尝试时间、租约 |
| `attempts` | 每次平台尝试的记录 `(command_id, attempt_no)` |
| `sync_cursors` | 渠道拉取游标，如 `wecom_kf` |
| `sessions` | 登录会话；`token_hash` 唯一，`csrf_hash` 绑定会话，`expires_at` / `revoked_at` |
| `email_tokens` | 邮箱验证 / 密码重置 token；单次消费、有 TTL |
| `login_attempts` | 登录尝试（成功与失败），供固定窗口限流统计 |

必须保持不变的行为：

1. **去重靠唯一约束**，不靠内存 Set；重复事件返回 `duplicate`，重复消息不重复写。
2. **默认事件 ID** 包含 connection + kind + conversation + thread + eventType + messageNativeId，避免「不同会话同一个消息 ID」被误判重复。
3. **命令幂等**：同键同 payload 返回 replay；同键不同 payload 冲突（409 语义）。
4. **Outbox 状态机**：`queued → sending → submitted / retry_wait / failed / unknown / expired`。
5. **`unknown` 不自动重发**：provider 抛错时无法判断平台是否已收到，宁可人工确认，不重复发送。
6. **租约**：worker 领取带 `leaseMs`（默认 60s），进程崩溃后过期可重新领取。
7. **当前查询仍带 legacy scope 参数**；目标业务授权只认真实 owner session，固定哨兵不得作为缺失身份回退。

Store API 入口：

- `openStore({ path, now })`
- `recordInbound(...)`、`ensureConnection(...)`、`ensureConversation(...)`
- `enqueueCommand(...)`、`claimOutbox(...)`、`completeAttempt(...)`
- `saveCursor(...)` / `getCursor(...)`
- `listConversations(...)`、`listConversationSummaries(...)`、`listMessages(...)`、`listEvents(...)`、`latestEventCursor(...)`、`listOutbox(...)`
- `recordOutbound(...)`：出站消息写入 `messages` 与 `event_log`
- `getConnection(...)`、`getConnectionByAccount(...)`、`getConversationById(...)`
- 认证：`createUser` / `getUserByEmail` / `getUserById` / `setUserPassword` / `markEmailVerified` / `setUserStatus`
- 会话：`createSession` / `getSessionByTokenHash` / `listSessions` / `touchSession` / `setSessionCsrf` / `revokeSession` / `revokeAllSessions`
- 邮件 token：`createEmailToken` / `getLatestEmailToken` / `consumeEmailToken`
- 限流：`recordLoginAttempt` / `countRecentFailures` / `clearLoginFailures`
- `stats()`、`close()`

已知边界：`node:sqlite` 仍是实验 API；`DatabaseSync` 同步阻塞事件循环；WAL + 单 writer。单进程可用，多实例前必须迁移或分库。

---

## 6. CLI 现状

```text
allbot platforms [--json]                          # 渠道注册表
allbot doctor [--json]                             # 渠道统计与风险
allbot listen [--jsonl] [--db <path>]              # 启动渠道 + Outbox worker，入站写库
allbot send <channel> <account> <dm|group> <peer> <text...> [--db <path>]
allbot serve [--port <n>] [--host <addr>] [--db <path>]   # 渠道 + worker + Web 收件箱
公共选项：--config <path>（默认 ./allbot.config.json）
```

- `listen` 启动时打印 `SQLite: <path>` 与 `已启动 N 个渠道，等待入站消息…`；SIGINT/SIGTERM 时停止渠道、停止 worker、关闭 store。
- `send` 校验渠道和账号存在后：查/建 connection、查/建 conversation、`enqueueCommand`，输出：

```json
{"ok":true,"replay":false,"commandId":"...","status":"accepted"}
```

- `send` 的幂等键目前是 `cli:<randomUUID>`，即每次调用都是新命令；协议网关接入后由调用方提供幂等键。
- `serve` 启动全部渠道、Outbox worker、认证/收发 API 与静态页面；与 `listen` 互斥。当前代码仍使用 legacy 首位注册流程；迁移目标是本地受控 bootstrap 后仅允许登录。
- 查看队列：

```bash
node --input-type=module -e "import { openStore } from './packages/store-sqlite/index.js'; const s=openStore({path:'./allbot.db'}); console.log(s.listOutbox({tenantId:'default'})); s.close();"  # legacy schema 调试命令，迁移后更新
```

---

## 7. 渠道与验证状态

事实源：渠道清单 [channel-matrix.md](channel-matrix.md)；验证等级 [verification.md](verification.md)。

| 类别 | 渠道 | 状态 |
|---|---|---|
| 官方 API | `qqbot` | ✅ **已实现（真机可用）**；L4（生产环境真实单聊 + 群 @「您好」→ 自动回复成功；证据见 [verification.md](../output/artifacts/20261113-182045-qqbot-l4/verification.md)） |
| 官方 API | `wecom_kf` | ✅ **已实现（真机可用）**；L4（真实微信客户发「弄好」→ AllBot 入库；AllBot 回复「收到，微信客服接入测试成功」→ 客户微信收到；证据见 [verification.md](../output/artifacts/20261113-190315-wecom-kf-l4/verification.md)） |
| 官方 API | `wecom` | ✅ **已实现（真机可用）**；L4（真实成员发「您好」→ 入库 → 回复 → 成员收到；证据见 [verification.md](../output/artifacts/20261114-092649-wecom-l4/verification.md)） |
| 官方 API | `feishu` | ✅ **已实现（真机可用）**；L4（真实私聊「聊天打招呼」→ 长连接入站 → `im/v1/messages` 出站，平台返回 `message_id`；证据见 [L4 summary](../output/artifacts/20261114-100331-feishu-l4/summary.md)） |
| 官方 API | `dingtalk` | ✅ **已实现（真机可用）**；L4（真实企业内部应用机器人：单聊「您好」→ 页面回复「你也好啊」；群聊 @ 入站 → 回复，Outbox 均 `submitted`；证据见 [verification.md](../output/artifacts/20261113-181100-dingtalk-l4/verification.md)） |
| 通用 webhook | `http` | **代码就绪（待真机）**；L3（真进程 E2E） |
| 协议端 | `onebot` | ✅ **已实现（真机可用）**；L4（真实 QQ 私聊收发，含 Web 收件箱往返） |
| CLI 逆向 | `xhs` | ✅ **已实现（真机可用）**；L4（真实小红书账号发「老慢了」→ AllBot 入库 → 回复「收到，小红书真机测试成功」，平台历史确认；证据见 [L4 summary](../output/artifacts/20261114-112223-xhs-l4/summary.md)） |
| 协议端 · SDK | `douyin` | ✅ **已实现（真机可用）**；L4（`@alemonjs/douyin` 桌面 IM：真实入站「变了」→ AllBot 回复「抖音SDK接入成功」，平台消息 ID `7707862766900839985`，对方确认收到；证据见 [L4 summary](../output/artifacts/20261114-112500-douyin-sdk-l4/summary.md)） |
| CLI 逆向 | `xianyu`、`taobao` | `xianyu` **L4**（catbus + 自研唤醒/历史兜底）；`taobao` **L4**（catbus + 自研 IMPaaS 唤醒/历史补拉，真实客服入站 + AllBot 出站，见 [summary](../output/artifacts/20261114-153350-taobao-l4/summary.md)） |
| CLI 逆向 | `jd` | ✅ **已实现（真机可用）**；L4（2026-11-14 真实商家客服入站 → AllBot provider 回复「收到，谢谢」，平台返回 `platformMessageId=3212ca2d772540b5be5f3f4cfa1812a0`，商家继续回复；证据见 [L4 summary](../output/artifacts/20261114-114253-jd-l4/summary.md)） |
| 官方 API | `weibo` | ✅ **微博个人机器人（L4，范围受限）**：所有者本人 ↔ @微博龙虾助手 真实入站「您好」→ 回复「收到，微博 L4 测试成功」，用户确认收到；**不接收第三方用户私信**；证据 [summary](../output/artifacts/20261116-071758-weibo-l4/summary.md) |
| 网页自动化 | `weibo_web` | ✅ **已实现（L4）**：PC 网页版 WebIM + Cookie，好友/互关单聊收发；契约 14 条 + 真 CLI E2E + 自动登录；2026-11-16 真实好友「测试好友」入站「消息」`5310000000000002` → AllBot 回复平台消息 `5310000000000001`；取证 [L4 summary](../output/artifacts/20261116-161612-weibo-web-l4/summary.md)，协议 [research/weibo-web-dm.md](research/weibo-web-dm.md)，配置 [channel-setup/weibo-web.md](channel-setup/weibo-web.md) |
| 外部 CLI · B站私信 | `bilibili` | ✅ **已实现（L4）**：真实账号「测试账号」UID 10000001 扫码登录；UID 350000001 入站 → AllBot 回复「收到，B站接入测试成功」，平台历史 `seqno=2666804636012566`；复用 [bili-cli / MIT](https://github.com/kukemc/bili-cli)，证据见 [L4 summary](../output/artifacts/20261114-175223-bilibili-l4/summary.md) |
| 本机协议网关 | `wechat_ipad` | ✅ **已实现（L4）**：连接本机 iPad 协议网关（`stay-windows-amd64.exe`），WS `/ws/GetSyncMsg` 收 + HTTP `SendTextMessage`/`SendImageMessage`/`SendAppMessage` 发，零依赖 WS 客户端；零配置也注册，渠道名「微信ipad」，账号页扫码绑定/重登（网关没跑自动拉起，失败退表单）；契约 59 条（假网关）；入站图片优先用 XML 的 `aeskey + cdn url` 调 `SendCdnDownload` 直连下载并落盘 `uploadId`，失败回退 `GetMsgBigImg`；出站图片按 `imageId` 判定；出站引用用内层 `<appmsg type=57 + refermsg>` 原生引用（完整 `<msg>` 会被拒）；联系人名从 `push_content` / `mod_contact_db` 回填；2026-11-20 真实入站「您好」`1740000000000000001`（WS + Redis 拉取双路径）→ 回复发送者 `ret=0` 平台 ID `2200000000000000001`；2026-12-10 真实群引用发送成功（`760488490368052500`、`2289111447670341400`）且入站图片落盘 `uploadId`；协议 [research/wechat-ipad-gateway.md](research/wechat-ipad-gateway.md)，配置 [channel-setup/wechat-ipad.md](channel-setup/wechat-ipad.md)，证据 [summary](../output/artifacts/20261210-181835-wechat-ipad-image-quote/summary.md) |
| 桌面自动化 | `wechat_selkies` | ✅ **已实现（L4）**：Docker 官方微信 Linux + Selkies 桌面 + Pelorus；入站轮询导出 API/纯 UI 大纲，出站文本/原生引用/群聊 @/图片；2026-12-11 真机通过并在 L4 台账；契约测试 `packages/provider-wechat-selkies/tests/`；证据 [handoff-2026-12-11-wechat-selkies.md](handoff-2026-12-11-wechat-selkies.md#5-验证证据2026-12-11) |

> **统一口径：真正已实现 18 个（`onebot`、`dingtalk`、`qqbot`、`wecom_kf`、`wecom`、`wecom_aibot`、`feishu`、`xhs`、`douyin`、`jd`、`xianyu`、`taobao`、`bilibili`、`weibo`、`weibo_web`、`wechat_ipad`、`kook`、`wechat_selkies`）；其余 2 个是代码就绪、待真机（`http`、`openim`）。`weibo` 仅所有者本人 ↔ @微博龙虾助手，`weibo_web` 已完成互关好友入站 + 出站 L4；`wechat_ipad` 已完成真实网关入站 + 出站 L4；`wechat_selkies` 已真机联调文本、原生引用、群聊 @、出站图片与入站图片，台账升 L4；`openim` 为 webhook + REST provider，真实 OpenIM Server v3.8.3 联调 L3。**
> `http` 与 `openim` 属于通用接入能力，保留代码与 CLI 能力，但**不在 Web 渠道列表展示**；需要时仍可通过 API/CLI 使用。
> `bilibili` 未采用官方 API（官方开放平台没有私信能力）：当前复用 MIT 项目 [bili-cli](https://github.com/kukemc/bili-cli)（PyPI `bili-agent`），只做子进程封装与 AMS 映射；已完成真实账号 L4，协议与合规风险见 [research/bilibili-web-im-contract.md](research/bilibili-web-im-contract.md)。
> `jd` 走 catbus 买家侧咚咚（会话 id 是商家 `venderId`）；官方完整收发需要咚咚 ISV 凭证，见 [research/jd-catbus-msg-contract.md](research/jd-catbus-msg-contract.md)。
> `wecom_kf` 的真机接入手册见 [l4-wecom-kf-runbook.md](l4-wecom-kf-runbook.md)；`qqbot` 的群/C2C 与 Webhook 接入手册见 [l4-qqbot-runbook.md](l4-qqbot-runbook.md)；`dingtalk` 的接入与验证步骤见 [l4-dingtalk-runbook.md](l4-dingtalk-runbook.md)；`feishu` 的长连接接入与 L4 步骤见 [l4-feishu-runbook.md](l4-feishu-runbook.md)。
> ⛔ **`wecom_kf` 运行阻塞**：已通过 L4，但长期运行缺固定公网 HTTPS（域名/服务器）；当前仅 localtunnel 临时隧道，重启后回调 URL 会变。

- 验证等级定义：L0 只有代码/登记；L1 假平台契约测试；L2 加解密回环；L3 真进程 E2E；L4 真机收发。
- **不要把「写了代码」或「测试数」当成「能用」**；新渠道至少补到 L1 才能进矩阵。
- 真机环境与坑见 [l4-onebot-runbook.md](l4-onebot-runbook.md)：NapCat 必须带完整 `NAPCAT_*` 环境变量启动，否则 QQ 报「文件已损坏」；token、登录态、真实配置不入库、不进日志。

---

## 8. 产品形态与安全决策

完整决策见 [web-deployment-decisions.md](web-deployment-decisions.md)。

- **不做桌面端**：Electron / Tauri / Wails 都不采用；已删除被取代的桌面方案文档，当前决策只看 `web-deployment-decisions.md`。
- **个人单用户**：本地 Node 服务 + 浏览器 UI，一个用户绑定自己的平台账号；不做多租户。后续如需在另一台机器运行账号控制渠道，再考虑轻量 connector，不把它当作产品目标。
- **安全组合 B（2026-11-13 确认，取代此前的组合 A）**：
  - 本地账号 + 可选邮箱验证；`crypto.scrypt` + 随机盐；session token 只存哈希，`HttpOnly + Secure + SameSite=Lax`；登录限流、可撤销。
  - 登录图形验证码：4 位数字、SVG 几何绘制、仅登录；注册与找回密码不加。
  - Web UI：React + TypeScript + Vite；构建产物由 Node 静态服务；CSRF token 与 Bot Bearer token 分离。
  - 凭据：AES-256-GCM 信封加密，主密钥用 OS 钥匙串 / systemd credentials / 云 KMS；`keyId` 支持轮换。
  - 运维：本机 SQLite 备份 + 媒体目录快照、按会话 JSON/zip 导出；个人单用户不需要配额、管理员和租户隔离。

> 提交 `419b2c0 docs: adopt security bundle A` 是历史记录；当前有效决策是组合 B，以 `web-deployment-decisions.md` 为准。

---

## 9. 演进记录

| 阶段 | 提交 | 结果 |
|---|---|---|
| 第 1–9 轮基线 | `276fd0c` 等 | 127 pass、doctor 20、conformance、E2E |
| OneBot 真机 | `4bd72fe`、`99e2bee` | `onebot` 升到 L4 |
| 产品形态文档 | `6ba43bc`、`f4084f0`、`f54fe25` | 不做桌面端；B → C1 |
| 安全方案 | `419b2c0` → 后续文档改为 B | 当前以组合 B 为准 |
| 持久化核心 | `8471616` | `store-sqlite` + Hub 可选持久化，155 pass |
| CLI 接 store | `050d51f` | `listen` 默认写 `./allbot.db`，158 pass |
| Outbox worker + send 入队 | `ad6d659` | `listen` 启动 worker；`send` 只入队；165 pass |
| 当前状态交接 | `9cfe9a0` | 新增 `handoff-current-state.md` 并登记到 AGENTS/README |
| 认证底座 | `ede80c0` | schema v2 迁移、`packages/auth`、`packages/server`、登录验证码、CLI `serve`；247 pass |
| 浏览器统一收发 | 本次提交 | 收件箱/发送 API、SSE、静态页面、`serve` 一体化；290 pass |
| AMS v1 core 归一化 | 工作区未提交 | `packages/core/ams.js`：消息/段/媒体/扩展校验、text 推导、出站命令与能力校验；319 pass |
| provider 迁移 | 工作区未提交 | 13 个渠道入站转 AMS 段与能力声明；修正 wecom_kf `origin=3`、catbus `RISK_CONTROL`/退出码 6；331 pass |
| 页面 AMS API | 工作区未提交 | `POST /api/messages` 接受 segments、时间线返回 AMS Message、SSE 完整信封、按渠道能力拒绝不支持的段；336 pass |
| 出站富媒体 | `c8f6a3e` | 13 个 provider 的 `outbound.send`、媒体上传、`applyFallbackSegments` 降级；348 pass |
| 单用户实例 legacy 实现 | 已有提交 | 首个账号接管哨兵身份并关闭注册；待迁移为 bootstrap + ownerUserId；350 pass |
| 三栏聊天收件箱 | 工作区未提交 | 渠道栏 / 会话列表 / 对话；富媒体渲染、搜索、新消息弹窗、移动端切换；352 pass |
| 附件上传 | 工作区未提交 | `POST /api/uploads`、`GET /api/media/:id`、`allbot.media/`、页面选择器与 uploadId 出站；360 pass |
| 微信客服加固 | 工作区未提交 | 官方 API 字段对齐、token 单飞/刷新、游标持久化、并发串行、2048 字节切分、`msgid` 幂等、link 缩略图；新增硬化测试 12 条；步骤见 [l4-wecom-kf-runbook.md](l4-wecom-kf-runbook.md) |
| 微信客服 L4 | 工作区未提交 | 真实微信客户发「弄好」→ AllBot 入库；AllBot 回复「收到，微信客服接入测试成功」→ 客户微信收到；证据见 [verification.md](../output/artifacts/20261113-190315-wecom-kf-l4/verification.md) |
| QQ 官方机器人 | 工作区未提交 | 群 @/C2C 入站、被动回复 `msg_id + msg_seq`、Webhook Ed25519 验签、`api.bot.qq.com`；provider 测试 24 条；2026-11-13 生产环境单聊 + 群 @ 真机往返通过，证据见 [verification.md](../output/artifacts/20261113-182045-qqbot-l4/verification.md)；步骤见 [l4-qqbot-runbook.md](l4-qqbot-runbook.md) |
| 企业微信应用加固 | 工作区未提交 | 内外层 `AgentID` 校验、token 失效刷新、2048 字节分片与部分失败标记、媒体格式/大小降级、`link→news` / `card→textcard`、视频缩略图；provider 测试 29 条；步骤见 [l4-wecom-runbook.md](l4-wecom-runbook.md) |
| 企业微信应用 L4 | 工作区未提交 | 真实成员发「您好」→ AllBot 入库；AllBot 回复 → 成员收到；出站首次 `60020`，加入企业可信 IP 后成功；证据见 [verification.md](../output/artifacts/20261114-092649-wecom-l4/verification.md) |
| CLI `send` 出站可见性 | 工作区未提交 | `send` 入队后同步 `store.recordOutbound`，网页时间线能看到 CLI 发出的消息；CLI 测试补断言 |
| 飞书长连接 | 工作区未提交 | 官方 `/callback/ws/endpoint` + pbbp2 帧、心跳/分片/3 秒 ACK；Webhook 验签改用官方请求头、`replyTo` / `chat_id` 修正；provider 测试 26 条 |
| 飞书 L4 | 工作区未提交 | 真实企业自建应用私聊「聊天打招呼」→ 长连接入站 → `im/v1/messages` 出站成功并返回平台 `message_id`；证据见 [L4 summary](../output/artifacts/20261114-100331-feishu-l4/summary.md)；步骤见 [l4-feishu-runbook.md](l4-feishu-runbook.md) |
| 钉钉 Stream 加固 | 工作区未提交 | SYSTEM ping/disconnect ACK、ticket 单次有效重连、半开连接看门狗、凭据错误停止重连、richText/文件字段修正、`sessionWebhook` 过期后 OpenAPI 主动发送；provider 测试 26 条；步骤见 [l4-dingtalk-runbook.md](l4-dingtalk-runbook.md) |
| 钉钉 L4 | 工作区未提交 | 真实企业内部应用机器人完成入站「您好」→ 页面回复「你也好啊」→ Outbox `submitted`；证据见 [verification.md](../output/artifacts/20261113-181100-dingtalk-l4/verification.md) |
| 小红书 catbus 契约修正 | 工作区未提交 | 按 catbus 现行 Message 契约读取 `conversation_id`/`from`/`created_at`；xhs 单聊自发消息识别为 outbound、群聊 `group:` 只读、图片/视频无 URL 时降级 `unsupported`；新增 12 条 xhs 契约测试；上游取证见 [xhs-catbus-msg-contract.md](research/xhs-catbus-msg-contract.md) |
| 小红书 L4 | 工作区未提交 | 真实小红书账号「测试账号」发「老慢了」→ AllBot 入库 → CLI 回复「收到，小红书真机测试成功」→ catbus `msg history` 确认平台侧出站、对方账号确认收到；证据见 [L4 summary](../output/artifacts/20261114-112223-xhs-l4/summary.md) |
| 抖音 catbus 契约对齐 | 工作区未提交 | `provider-catbus` 入站改按 catbus 现行 `Message` 契约读取 `conversation_id` / `from` / `created_at` / 类型化 `media[]`（`duration` 秒转 `durationMs`），抖音补齐图片/视频/文件能力声明与卡片/未知类型映射；新增 `fake-catbus-douyin.mjs` 与 11 条契约测试；官方路线取证见 [docs/research/douyin-catbus-msg-contract.md](research/douyin-catbus-msg-contract.md) |
| 抖音 SDK L4 | 工作区未提交 | 新增 `packages/provider-douyin` + `scripts/douyin-bridge`，改用 `@alemonjs/douyin`（MIT）桌面 IM；真实入站「变了」→ AllBot 回复「抖音SDK接入成功」，Outbox `submitted`，平台消息 ID `7707862766900839985`；catbus 网页端出站不投递的尝试保留为证据；`provider-catbus` 不再注册 douyin |
| 抖音出站网页版兜底 | 工作区未提交 | 2026-11-19 桌面 HTTP 发送被平台 `statusCode=3/checkCode=10509` 拒绝；新增 `scripts/douyin-rpa`（Playwright + 官方网页版 UI，Apache-2.0），provider 在 10509 时解析昵称并自动走网页版发送；真实 Outbox `submitted`，证据见 [RPA 兜底](../output/artifacts/20261119-145100-douyin-rpa-send/summary.md)；文本兜底，图片/文件仍走 SDK |
| 抖音 Frontier WS 试验（负结果） | 工作区未提交 | 2026-11-20 按 [douyin-im#7](https://github.com/zhinjs/douyin-im/issues/7) 的分析试桌面 Frontier WS（`Frame{service=1,method=1}` + `RequestEnvelope cmd=100`）：**本人会话**文本/图片 `statusCode=0`，但**真实对端** `body.sendMessage.status=3`、`checkCode=2`、`status_code=10509`，改客户端版本仍 10509，说明风控在业务层、与通道无关；试验代码已回退，bridge 保持 HTTP + 网页版 RPA 兜底；证据 [Frontier WS](../output/artifacts/20261120-103043-douyin-frontier-ws/summary.md) |
| 抖音桌面客户端 CDP 试验（负结果） | 工作区未提交 | 2026-11-20 安装官方「抖音聊天」1.1.35（Electron）尝试 CDP：`app.asar` 启动时主动 `removeSwitch("remote-debugging-port"/"remote-debugging-pipe")`，`--remote-debugging-port`、主进程 `--inspect`、`NODE_OPTIONS=--inspect` 均无监听；默认无 CDP 入口，未修改安装文件；证据 [desktop CDP](../output/artifacts/20261120-135444-douyin-desktop-cdp/summary.md) |
| Web 收件箱时间 | 工作区未提交 | 消息气泡、日期分隔与会话列表优先显示 `occurredAt`（平台消息时间），缺失时才回退 `receivedAt`；修复 backlog 消息显示“启动加载时间”的问题 |
| 闲鱼 catbus 契约对齐 | 工作区未提交 | 按 catbus-cli 0.3.0 真实 JSONL 契约验证 `conversation_id` / `from` / `created_at` / `media[]`；新增 `fake-catbus-xianyu.mjs` 与 9 条契约测试，覆盖文字、图片、交易卡片、缺 id 拒收、`--conversation`/`--image` 出站、多图逐张传参与风控不可重试；补 [xianyu-catbus-msg-contract.md](research/xianyu-catbus-msg-contract.md)；仍为 L1，待 catbus 登录后做 L4 |
| 闲鱼 L4 | 工作区未提交 | 扫码登录账号 `1000000002`；catbus 出站「收到，闲鱼接入测试成功」（会话 `68900000001`，平台 `4390000000001.PNM`）；入站由自研 IMPaaS 唤醒监听捕获 `contentType:8 sessionArouse`，再按 `sessionId` 调 `msg history` 拉回「能打折吗」进入 AMS。高频拉取触发滑块风控，代码已改为唤醒即拉一次 + 风控退避 5 分钟；实测闲鱼 App 在线时服务端会关闭唤醒长连接，已加 `watchConversations` 低频历史兜底（主库已入库 6 条真实消息，含 3 条 outbound 自身消息）；证据 [artifacts/20261114-141500-xianyu-l4](../output/artifacts/20261114-141500-xianyu-l4/notes.md) |
| 并发与状态刷新 | 工作区未提交 | `serve` 增加 `allbot.db.lock` 单实例锁，第二个进程直接拒绝；provider 热加载只重启变化渠道并等待旧监听退出；账号状态缓存/页面轮询改为 15s，窗口聚焦立即刷新；收件箱一次取 200 条，接入/关闭/解绑后同步刷新渠道栏与计数 |
| 换绑会话归并 | 工作区未提交 | 重新扫码生成新账号 id 后，provider 热加载会立即把旧连接会话并回当前唯一账号，并迁移未发送 outbox；修复旧会话发送报「未知账号」；首个 OneBot 账号使用固定 `qq-main` |
| 登录一键化 | 工作区未提交 | 所有已实现渠道即使零账号也注册 provider，新实例「渠道账号」直接列出 14 个渠道并可绑定第一个账号；逐渠道审计见 [channel-login-audit.md](channel-login-audit.md)；扫码/浏览器渠道本身一键，OneBot、QQ 官方机器人、钉钉、飞书、企微、微信客服、微博已支持留空沿用已保存凭据；首次绑定的平台密钥仍必须填写，按 [first-bind-guide.md](channel-setup/first-bind-guide.md) 操作 |
| 渠道账号接入 | 工作区未提交 | 页面「渠道账号」：绑定新账号、重新登录、检测在线状态、解绑；provider 只实现平台相关 `accounts.status/login`，配置原子写回 + provider 热替换由 server 统一负责；已接入渠道完成账号绑定/重登/检测/解绑；OneBot 另支持按账号 `accounts.launch` 从页面启动 NapCat（外部进程，Windows 可配 `elevate` 触发 UAC），入站断线 5s→60s 自动重连；`npm run setup:onebot` 可检测官方 QQ、下载校验固定 NapCat 到仓库外并写配置（`scripts/prepare-onebot-runtime.mjs`）；契约见 [account-connection.md](account-connection.md) |
| 会话名与媒体 | 工作区未提交 | 会话摘要新增持久 `peerName`，最后一条是出站回复时仍显示对方昵称；7 个渠道补入站昵称映射；按平台能力补图片/视频/语音/文件收发与能力声明，无上游字段的类型保持 `unsupported`；矩阵见 [ams-v1-channel-mapping.md](ams-v1-channel-mapping.md) §3/§5.2 |
| 历史会话补名 | 工作区未提交 | schema v3 新增 `conversations.peer_name`；`serve` 启动后台调用 provider `accounts.resolvePeerName`，真机补全抖音/小红书/企微/微信客服/京东/QQ 群；微博官方通道显示「微博龙虾助手」，B站系统号显示「B站官方通知」；飞书需 `im:chat:readonly` + `contact:contact.base:readonly`，钉钉群需 `open_app_api_base`；对话右上角支持手动重命名（`POST /api/conversations/:id/name`）；契约与权限见 [account-connection.md](account-connection.md) §5.1 |
| 微信ipad | 工作区未提交 | 新增 `packages/provider-wechat-ipad/`：本机 iPad 网关 WS 收（Origin/UA/Referer 三件套、`wsSingle`、自动重连、Redis 拉取兜底）+ 纯 HTTP 发（逐条 `ret=0` 判定）；零依赖 RFC6455 客户端；零配置也注册（渠道名「微信ipad」，左侧渠道栏与账号页均可见），账号页扫码优先（网关在线自动生成 key 出二维码，没跑自动拉起，失败退表单）；入站图片落盘 `uploadId`、出站图片按 `imageId` 判定；单聊用 `push_content`、历史会话读 `mod_contact_db` 回填名称；假网关契约测试 37 条；2026-11-20 真实网关 L4（入站「您好」`1740000000000000001`，回复发送者 `ret=0` 平台 ID `2200000000000000001`），并修复 19 位 `new_msg_id` 的 JSON 精度丢失；`replyTo` 与未声明的 `mention` 段显式拒绝（不静默降级）；协议取证 [research/wechat-ipad-gateway.md](research/wechat-ipad-gateway.md)，配置 [channel-setup/wechat-ipad.md](channel-setup/wechat-ipad.md)，证据 [summary](../output/artifacts/20261120-133254-wechat-ipad-l4/summary.md)；1013 pass |
| 微信 iPad 网关内置 | 工作区未提交 | 新增 `vendor/wxipad/`（exe + assets + static + redis，约 46 MB；`data/`、`log/`、可选 `ws/ipadWs.jar` 与调试符号不入库；许可边界见 `vendor/wxipad/README.md`，复用登记见 [reuse-registry](reuse-registry.md)）；`scripts/wxipad-gateway.mjs` 提供 `start/status/stop`，npm 脚本 `wxipad-gateway` / `wxipad-status` / `wxipad-stop`；AGENTS 目录表、README 与 channel-setup 已同步；内置 exe 与插件源文件 sha256 一致；隔离副本在 8098 + Redis db15 启动冒烟通过（自动建库、`/docs` 301、`stop` 正常），未影响线上 8099 |
| 监听与状态刷新加固 | 工作区未提交 | `listen` 与 `serve` 共用 `allbot.db.lock`，退出时先等 `hub.stopAll()` 再关库；热加载等待旧监听上限 8s；登录流程 TTL 改为 10 分钟，同渠道重复登录先取消旧流程，`start/poll/submit` 都有超时；状态探测按 `channel\|account` 单飞，绑定成功后只探测新账号；Hub 暴露 `isChannelRunning`，凭据有效但监听未启动时账号状态显示离线并说明原因；SSE 事件 150ms 合并，非当前会话只刷新列表；切换渠道筛选后右侧只显示该渠道会话，无会话时清空 |
| AMS 收尾与加载性能 | 工作区未提交 | schema v4 持久化 `replyTo`/`extensions`；入站 `text` 统一 `deriveText(segments)`；core 校验扩展形状；SSE `message.created` 的 `data` 改为完整 AMS Message，出站并入 `message.created`；Outbox worker 在 core 做能力检查与降级；onebot / qqbot / wecom 对未实现段显式返回 `UNSUPPORTED_SEGMENT`；会话摘要子查询补 `tenant_id`，消除消息量增长后的整索引扫描 |
| 微信 iPad 图片与原生引用 | 工作区未提交 | 入站图片优先 `SendCdnDownload` 直连 CDN（`aeskey + cdn url`），失败回退 `GetMsgBigImg`；出站引用改为 `SendAppMessage` 内层 `<appmsg type=57 + refermsg>` 原生引用；服务端 `replyTo` 补充发送者/原文/时间；iPad 契约 59 条，全量 1640 pass；真机证据见 [summary](../output/artifacts/20261210-181835-wechat-ipad-image-quote/summary.md) |

### 9.1 2026-12-10 微信 iPad：入站图片与出站原生引用

**状态：已完成并在真机验证通过。**

#### 改动

- `packages/provider-wechat-ipad/src/gateway.js`
  - `sendAppMessage`：`POST /message/SendAppMessage`，body `{AppList:[{ToUserName, ContentXML, ContentType}]}`；回执读每条 `retCode` / `resp.BaseResponse.ret`。
  - `downloadImageByCdn`：`POST /message/SendCdnDownload`，body `{AesKey, FileURL, FileType:2}`，返回 `Data.FileData` 图片 base64。
  - `getMsgBigImage`：`POST /message/GetMsgBigImg` 分段兜底，`TotalLen` 必须为 `0`。
- `packages/provider-wechat-ipad/src/outbound.js`
  - `buildQuoteXml` 只生成内层 `<appmsg appid="" sdkver="0">…</appmsg>`，含 `<refermsg>`。
- `packages/provider-wechat-ipad/src/inbound-mapper.js`
  - `imageCdnOf(frame)`：从图片 XML 取 `aeskey` + `cdnbigimgurl` / `cdnmidimgurl` / `cdnthumburl`。
  - `imageBase64Of` 兼容字符串 / Buffer / `{type:'Buffer',data}`。
- `packages/provider-wechat-ipad/index.js`
  - 图片优先 CDN 直连，失败回退 `GetMsgBigImg`；图片单独队列，不阻塞文字消息。
  - `capabilities.reply.quote = true`。
- `packages/server/src/inbox.js`
  - `prepareQuote` 在 `replyTo` 内部补充 `senderId`、`senderName`、`quotedText`、`quotedAt`，供构造平台原生引用。

#### 关键坑（务必保留）

1. `SendAppMessage` 的 `ContentXML` **只能放内层 `<appmsg>`**。带完整 `<msg>…</msg>` 包裹时微信侧 `ret=-2`；内层 XML 返回 `ret=0`（已用真实网关对 self / 群消息验证）。
2. 入站帧的 `img_buf` 只有 `{len:0}`，没有 base64；`GetMsgBigImg` 在帧到达时经常返回 `ret=-2 Args error`，因为网关缓存未就绪，且等待时间可达数十秒。**优先用 `SendCdnDownload` 直连 CDN**，不要依赖图库缓存。
3. 群聊 `refermsg`：`fromusr` 是群 ID，`chatusr` 是被引用者 wxid，`svrid` 取被引用消息 `new_msg_id`；`displayname` / `content` / `createtime` 用服务端补充字段，不要只靠 `fallbackText`。
4. 网关 `wsSingle`：同一设备 key 只允许一条 WS；重启 AllBot 后旧连接断开会导致几次重连，属正常现象，`GetRedisSyncMsg` 兜底会补消息。

#### 真机证据

- 出站引用：`760488490368052500`、`2289111447670341400`，`attempts.result_json` 为 `ok:true`、`outcomeKnown:true`。
- 入站图片：真实群消息落库为 `image:uploadId`。
- 证据文件：[summary](../output/artifacts/20261210-181835-wechat-ipad-image-quote/summary.md)。

#### 测试

- iPad 契约：59 条。
- 全量串行：1565 pass / 0 fail。

#### 接手操作

- 启动：`node packages/cli/index.js serve --config ./allbot.config.json --db temp/combined-test.db --port 8791 --host 127.0.0.1`
- 重启后先发一条文本确认渠道在线，再发图片和引用各一条；页面应显示图片、手机端应收到原生引用气泡。
- 旧消息不会回溯：此前落库的 `unsupported [图片]` 与文本引用保持原样。

#### 剩余事项

- 群聊引用气泡的「点击跳转原消息」是否依赖 `chatusr` 精确匹配，需再用真实群确认；目前发送已成功。
- 一次发送多张图片时，图片队列串行处理；若后续觉得慢，可改为有限并发。
- 网关 WS 偶发断开重连，已由拉取兜底覆盖；未做更细的在线状态上报。

每轮一个提交，提交信息格式：`feat|test: round N — <做了什么>（N 条测试）`。测试数只增不减。

---

## 10. 纪律与已知坑

必须保留的九条纪律（完整版见 [AGENTS.md](../AGENTS.md) §6）：

1. 不加运行时依赖；要加先讨论。
2. provider 只做翻译；去重 / 重试 / 会话键 / 串行 / 路由归 core。
3. 未实现渠道必须登记 planned / unavailable，并在矩阵和代码里写原因。
4. 每个 provider 必须有假平台测试；测试不碰网络、不需要凭据。
5. 新 provider 必须过 conformance。
6. `messageId` 必填；拿不到就拒收并计数，不许编造。
7. 非法消息交给 core 拒收，provider 不许自己吞掉。
8. 验证等级落到台账；写了代码不等于能用。
9. 中文注释和文档，英文标识符。

进程级坑：

- `startChannel` 必须同步返回；`inbound.start` 是长任务，`await` 会挂死。
- `stopChannel` 可能早于启动；provider 在 `await` 后要复查 `signal.aborted`。
- HTTP server 关闭必须 `closeAllConnections()`；测试固定带 `--test-force-exit`。
- 长任务 promise 必须挂 `.catch()`，否则 unhandled rejection 会杀进程。
- `node:sqlite` 会打印实验性警告，属正常现象；不要因此加依赖。
- 微信 iPad：`SendAppMessage.ContentXML` 只能放内层 `<appmsg>`，完整 `<msg>` 会被微信 `ret=-2`；入站图片优先 `SendCdnDownload` 直连 CDN，别等 `GetMsgBigImg` 缓存。
- 微信 iPad 网关 `wsSingle`：同一设备 key 只允许一条 WS；重启会触发断线重连，`GetRedisSyncMsg` 兜底会补消息，不要误判为丢消息。
- 8791 测试实例用 `temp/combined-test.db`；重启前确认没有其他会话进程占用同一数据库文件，否则会锁库。
- E2E 必须传临时 `--db`，否则会在仓库生成数据库文件。
- `allbot.config.json`、数据库、`logs/`、`output/`、`temp/` 的产物都不入库。

---

## 11. 下一步（按顺序）

0. **认证底座已完成**（2026-11-13）：本地账号、登录（4 位图形验证码）、会话、改密/重置、登录限流、CSRF、最小 HTTP API、CLI `serve`。验收：session 可撤销、验证邮件过期、错误密码限流。
1. **浏览器统一收发已完成**（2026-11-13）：收件箱/发送 API、SSE、最小静态页面、`serve` 一体化；浏览器登录/收件/回复/新会话已验证。
2. **SMTP 真发信**（用户已暂缓，可随时恢复）：实现 SMTP 驱动替换控制台邮件；先定服务商、发件域名与退信处理。
3. **凭据加密**（建议下一项）：AES-256-GCM 信封加密、主密钥来源、`keyId` 轮换、脱敏日志。
4. **AMS v1 协议落地**：规格、Schema、core 归一化、13 渠道入站/出站与页面 API 已完成；后续按渠道补真机 L4。
5. **React/Vite UI**：替换当前最小静态页面，补齐渠道状态、账号设置、图片/文件渲染与发送。
6. **本机备份 / 导出**：SQLite 备份、媒体目录快照、按会话导出；个人单用户不需要配额、管理员和租户隔离。
7. **部署 profile**：本机开机自启或单台服务器部署；官方渠道按需配置公网回调，账号控制渠道在本机直接运行。
8. **真机 L4**：`dingtalk`、`qqbot`、`wecom_kf` 已于 2026-11-13 完成，`wecom`、`feishu` 已于 2026-11-14 完成；后续补 catbus 五平台。
9. **微博好友私信 L4 已完成**（2026-11-16）：`npm run weibo-login` 自动登录写入 Cookie；互关好友「测试好友」入站「消息」`5310000000000002` → AllBot 回复平台消息 `5310000000000001`；证据 [summary](../output/artifacts/20261116-161612-weibo-web-l4/summary.md)。后续只需在 Cookie 失效时重新运行登录脚本。
10. **微信 iPad 图片与原生引用已完成**（2026-12-10）：入站图片优先 `SendCdnDownload` 直连 CDN，出站引用用内层 `<appmsg type=57 + refermsg>`；真机引用平台 ID `760488490368052500`、`2289111447670341400`，入站图片落盘 `uploadId`；详见 §9.1。后续只需在网关/账号变更后重启 `serve` 并复核。

仍待定的决策（不要自行拍板，按 AGENTS §7 讨论）：

- SMTP 服务商 / 发件域名 / 退信处理。
- React/Vite 构建与 CI、静态资源版本。
- 密钥保管选型（OS 钥匙串 / systemd credentials / 云 KMS）。
- 本机备份目标、保留周期、恢复演练频率。
- 是否需要在另一台机器运行账号控制渠道（轻量 connector，可选）。
- connector 心跳/重连参数与降级方案。
- 导出格式、保留期、删除后的审计保留。
- 进程管理（本地脚本、服务器 systemd / NSSM / Docker）。

另一条可选路线：继续补其他渠道的 L4 真机。产品阶段优先级低于上面 1–7，但若近期要用某个渠道，先升它的验证等级。

---

## 12. 接手第一天 checklist

1. `node --version` ≥ 22.18；`node --test --test-force-exit --test-concurrency=1` 当前工作区应为 **1565 pass / 0 fail**，提交变化后以实际全绿结果更新本节。
2. `node packages/cli/index.js doctor` 以当前工作区实际输出为准（本 workspace 为 18 个装配渠道，取决于本机配置与账号）。
3. 读三份文档：本文 → [handoff-rebuild-from-zero.md](handoff-rebuild-from-zero.md)（历史规格）→ [web-deployment-decisions.md](web-deployment-decisions.md)（当前方向）。
4. 没有真实配置时，`platforms` / `doctor` 仍可运行；不要为了跑测试创建真实配置。
5. 本地试跑：

```bash
node packages/cli/index.js listen --jsonl --db ./temp/day1.db
```

另开一个终端：

```bash
node packages/cli/index.js send http local dm peer-1 "day one" --db ./temp/day1.db
```

应看到 `status:"accepted"`；`listen` 进程内的 worker 会尝试发送（`http` 渠道回发到 `replyUrl`，未启动接收端时会按失败分类处理）。检查队列后关闭 `listen`，删除 `temp/day1.db*`。

Web 冒烟：

```bash
node packages/cli/index.js serve --db ./temp/auth.db --port 8788 --config ./temp/ui.config.json
```

浏览器打开 `http://127.0.0.1:8788/`：注册 → 从控制台复制验证链接 → 登录（图形验证码）→ 收件箱 → 回复/新消息。`GET /api/health` 应返回 `schemaVersion:5`。结束时清理 `temp/auth.db*` 与临时配置。

6. 动手前先看 [AGENTS.md](../AGENTS.md) 的文件归类规则；问题先讨论，不静默绕过。

---

## 12.5 wechat_selkies 真机联调问题（2026-12-11）

`wechat_selkies` 进入纯 UI 模式后的联调结论、已修问题与待办集中在
[handoff-2026-12-11-wechat-selkies.md](handoff-2026-12-11-wechat-selkies.md)，要点：

- 出站「结果未知」：确认读得太早 + 时间分隔行干扰 + 入站轮询与出站并发；已改为轮询确认、
  过滤时间行、每账号 UI 互斥锁。
- 同名会话：同名单聊/群聊按标题成员数消歧；入站状态按「单聊/群聊 + 显示名」隔离，
  同名项逐条比较预览，无锚点时只保留最后一条，修复 09:52 后整屏被标已读导致的丢消息。
- 输入框草稿：真实内容在 `="..."` 值注解里；已按真实值检查；发送前失败清理本次输入，
  用户原有草稿仍返回 `INPUT_NOT_EMPTY`。发送点击未触发、输入框仍是本次内容时，
  清理草稿并返回 `SEND_NOT_TRIGGERED`（可安全重试），避免连锁 `INPUT_NOT_EMPTY`。
- 群聊 @：页面按 `claude/quizzical-satoshi-a99caf` 分支的做法，用零宽 token
  `​@名字​` 写入正文（显示仍是连字），发送时还原成 mention 段。本容器微信的成员选择器
  渲染成空白弹层，provider 保留「@名字」纯文本发送；真机 `@氧气邮递员` 已 `submitted`。
- 原生引用已实现并真机通过（文本、引用消息、图片目标均可）；入站引用解析为
  `wechat-selkies.quote.v1` custom 段，页面显示引用块，不再是纯文本降级。
- 真机已验证（通过 AllBot 8794 服务进程）：DM/群聊文本、群聊 @、原生引用、图片引用均
  `submitted` 并出现在微信；群成员目录读到 2 名成员；真实群入站已入库。
- 出站图片已接入并真机通过（uploadId → docker cp/xclip → 容器内 ctrl+v 粘贴 → 发送按钮），
  输入框出现 U+FFFC 图片对象才发送；图片发送前单独登记回显，出站图片不会再被当成入站。
- 入站图片优先读微信 ImageTemp 解密副本（按 mtime 从旧到新逐张消费、按副本数补齐连续图片）；
  副本缺失时右键图片「复制」取 RWTemp 原图，再失败截取气泡区域。
  `media.inbound` 已放开为 `['image']`。
- UI 轮询状态只在内存：服务停机期间到达的消息不会自动补录；13:23–13:34、14:02–14:06
  漏收的文本/图片已用补录脚本写入。
- 合成 `messageId` 加入每次启动不同的轮询会话令牌（`ui:<kind>:<name>:<令牌>:<序号>`）；
  当前打开会话每轮直接读消息列表，新消息用「上次可见列表尾部重叠」识别；
  图片把旧消息顶出视窗时向上逐屏补扫并合并视图，之后滚回底部；
  整屏被新批次替换按新消息接收（单批上限 30 条），不再把历史/回显当新消息。
- 入站引用气泡解析为 `wechat-selkies.quote.v1` custom 段，AllBot 页面按引用块展示；
  引用发送的滚动步长提高到每次 8 格、最多 40 次；图片菜单 Down×7、文本菜单 Down×9。

---

## 13. 事实源索引

| 事实 | 唯一来源 |
|---|---|
| 渠道清单与进度 | [channel-matrix.md](channel-matrix.md) |
| 渠道任务阶段、阻塞与下一步 | [channel-task-progress.md](channel-task-progress.md) |
| planned / unavailable 登记 | `packages/planned/index.js` |
| 验证等级 L0~L4 | [verification.md](verification.md) |
| 设计原因与坑 | [architecture.md](architecture.md) |
| 配置字段契约 | `allbot.config.example.json` |
| 从零复刻步骤 | [handoff-rebuild-from-zero.md](handoff-rebuild-from-zero.md) |
| 当前状态与下一步 | 本文 |
| 产品形态与部署决策 | [web-deployment-decisions.md](web-deployment-decisions.md) |
| 统一消息协议 v1 | [ams-v1-protocol.md](ams-v1-protocol.md) |
| 渠道接入注意事项与渠道 id | [channel-onboarding-guide.md](channel-onboarding-guide.md) |
| 逐渠道创建机器人/账号与配置字段 | [channel-setup/README.md](channel-setup/README.md)（一渠道一页）、[channel-setup-guide.md](channel-setup-guide.md)（合并版） |
| OneBot L4 操作记录 | [l4-onebot-runbook.md](l4-onebot-runbook.md) |
| 微信客服真机接入 | [l4-wecom-kf-runbook.md](l4-wecom-kf-runbook.md) |

本文只做汇总与指路；渠道数量、验证等级、配置字段等细节以对应事实源为准，修改时先改事实源再回来同步本文。
