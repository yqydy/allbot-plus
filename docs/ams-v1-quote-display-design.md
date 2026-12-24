# AMS v1 引用与可展示字段：全渠道审计与展示设计

> **状态**：已实现（2026-11-26，提交 `71753e3..eabd2e7`）；Q1 / Q2 / Q3 / Q6 / Q11 已关闭，其余项仍按 §7 排期。
> **2026-12-11 渠道收缩**：`mp`、`pinduoduo`、`kuaishou` 已从产品移除；本文下方历史审计矩阵保留当时的 23 渠道记录，当前渠道与状态以 [channel-matrix.md](channel-matrix.md) 为准。
> **协议基线**：[ams-v1-protocol.md](ams-v1-protocol.md) §5.3（文本摘要）、§6（段）、§8（引用）、§9（扩展）、§16.6（页面渲染）。
> **映射基线**：[ams-v1-channel-mapping.md](ams-v1-channel-mapping.md) §2.1（回复能力）、§3（段矩阵）、§4（逐渠道字段）。
> **本文回答两个问题**：
> 1. 各渠道的**引用/回复**能不能按 AMS 规定的格式进入收件箱并正常展示？
> 2. 各渠道实际产出的**可展示字段**（段、媒体、发送者、扩展、回执）在页面是否都能按协议显示？

---

## 0. 结论摘要

### 0.1 引用

| 类型 | 渠道 | 结论 |
| --- | --- | --- |
| 双向原生引用（入站 `replyTo` + 出站引用） | `onebot`（QQ，OneBot 11/12）、`feishu`、`openim`、`http` / `x-*` | ✅ 协议链路完整 |
| 仅出站被动回复 | `qqbot` | ◐ `passive` 可实现；入站 103 引用没有建模：`content` 为空时拍平成正文，非空时引用内容被忽略，**引用关系丢失** |
| 入站有引用但无消息 ID | `wechat_ipad` | ✅ 已按 §8.1 用 `custom` 段承载（`wechat-ipad.quote.v1`），但 UI 未按引用块渲染 |
| 无原生引用 | 其余 15 个渠道（`dingtalk`、`wecom`、`wecom_kf`、`mp`、catbus 四平台、`douyin`、`bilibili`、`weibo`、`weibo_web`、`pinduoduo`、`kuaishou`、`wecom_aibot`） | 协议上应显式声明 `reply: false`，core 按 `fallbackPolicy` 拒绝/降级/省略 |

**2026-11-24（027cc6b）QQ 引用修复**已完成三件事：
1. OneBot 11 入站 `reply` 段补 `nativeMessageId`；新增 OneBot 12 `reply` 段（`data.message_id`）解析；
2. 出站按版本生成正确格式：OneBot 11 `{type:"reply",data:{id}}`，OneBot 12 `{type:"reply",data:{message_id}}`；
3. 收件箱按「内部 ID → 平台 ID → 已发送消息的平台回执 ID」三级解析引用目标并支持点击定位。

### 0.2 可展示字段

- 13 个 AMS 段类型在页面都有渲染分支（`app.js` `segmentNode`），**没有整段丢失**。
- 但协议 §16.6 明确要求的展示项有四项未落地：`extensions` 折叠区、「部分内容已降级」提示、`card.blocks` / `custom.payload` 展开、`link.thumbnail` 与 caption。
- `native` 媒体（无可访问 URL）只有 `dingtalk`、`feishu`、`onebot` 实现了按需取回；其余渠道只能显示「平台媒体」占位。
- `replyTo.fallbackText` 只有 `openim` 会填（`provider-openim/index.js:284`），而且填的是**本条回复正文** `content.text`，不是被引用原文——语义与协议 §8.1 相反。其余 provider 与页面都不填，导致 `fallbackPolicy=text` 下 `replyTo` 的降级路径基本不可用（core 逻辑正确，但缺少正确输入）。
- Web 收件箱**没有「引用回复」发送入口**：`sendReply` 只发 `text` / `segments`，从不带 `replyTo`（`app.js:2065-2086`）。

### 0.3 追加验收口径（2026-11-26，覆盖 §0.1 的「无原生引用」结论）

用户要求：**每个渠道都要能正常引用、返回对应字段格式，不允许以文本兜底。**

据此把引用契约收紧为：

1. 引用在 AMS / HTTP API / 页面**始终是结构化字段**：`replyTo`（平台给被引用消息 ID）或 `<provider>.quote.v1` custom 段（平台只给引用内容，或平台没有原生引用）。
2. 出站引用**不得降级为普通文本正文**：目标不支持原生 `replyTo` 时，服务端把 `replyTo` 转换为 `<provider>.quote.v1` custom 段，API 与页面保持结构化；provider 再把该段编码为平台可发送的引用块。
3. 平台只接受文本的渠道，线上载体仍是文本，但引用块由固定格式生成、在 AMS/API/页面仍是 `custom` 段，且 provider 不得把它混入普通正文而不留引用标记；这不属于「兜底返回文本」。
4. 每个渠道必须显式声明 `capabilities.reply`（三个布尔）与 `capabilities.custom` 中的引用 schema，并有契约测试。
5. 入站引用仍以平台是否提供引用数据为准：平台不提供的渠道标记「无入站引用」，不得伪造 `replyTo`；出站引用覆盖全部 23 个渠道（`kook` 使用原生 `quote` 字段）。

§0.1 与 §4 中「其余渠道应显式声明不支持」的结论，由本节替代为「出站统一结构化引用」。

---

## 1. 审计范围与方法

### 1.1 范围

- 渠道：`docs/channel-matrix.md` 中的 21 个已实现渠道 + 通用 HTTP 自定义渠道 `x-*`。
- 代码：`packages/core/ams.js`、`packages/server/`（API + 页面）、`packages/store-sqlite/`、`packages/provider-*/`。
- 不覆盖：未实现渠道（`planned` / `unavailable`）、机器人侧消费、跨平台转发。

### 1.2 判定标准

一条消息「能按正常格式展示」需同时满足：

1. **内容**：`segments` 中每个段都能映射到协议类型，未知段转 `unsupported` 且显示 `summary`；
2. **引用**：有引用关系时，要么 `replyTo` 能定位到目标，要么用 `custom` 段自描述且页面可读；
3. **元数据**：`sender.name` / `conversation` 标题 / `occurredAt` 有可用值，缺值时有明确回退；
4. **媒体**：有可访问地址或可按需取回；没有时显示可理解的占位与尺寸/大小；
5. **诚实**：降级、不可预览、平台卡片都要有标记，不假装完整。

### 1.3 证据方式

全部结论给到 `文件:行号`，见[附录 A](#附录-a证据索引)。未经真机核实的平台行为单列在[§12](#12-未决与需核实)，不写进结论。

---

## 2. 协议基线

### 2.1 可展示字段清单（协议规定）

| 字段 | 协议条款 | 展示要求 | 现状 |
| --- | --- | --- | --- |
| `segments[].type` × 13 | §6.2 | 按类型渲染；未知段显示 `unsupported.summary` | ✅ 13 类均有分支 |
| `text` | §5.3 | 确定性摘要，搜索/通知/无富媒体时使用 | ✅ `deriveText` 全仓共用 |
| `text.format=markdown` | §6.2 | 只承诺平台子集，不得注入 HTML | ◐ 按纯文本显示（安全，未渲染 markdown） |
| `image.alt/caption` | §6.2 | `alt` 作替代文本；`caption` 是用户配文 | ◐ `alt` 仅作 `img.alt`，`caption` 不渲染 |
| `video.caption` / `file.caption` | §6.2 | 同上 | ✗ 不渲染 |
| `link.thumbnail` | §6.2、§7 | thumbnail 是 MediaRef | ✗ 不渲染 |
| `card.blocks[]` / `actions[]` | §6.3 | 卡片受控子集 | ◐ 只显示 `fallbackText` + 「卡片」chip |
| `custom.payload` | §6.4 | 可展开只读 payload | ◐ 只显示 `fallbackText` + 「平台内容」chip |
| `replyTo` | §8.1 | 引用块；无法定位时显示 `fallbackText` | ✅ 引用块 + 定位 + 服务端预览 |
| `sender.name` | §5.2 | 气泡发送者名 | ✅ 有回退（会话名 / nativeId） |
| `conversation.title` | §5.2 | 会话标题 | ✗ 全部 provider 未填；收件箱用 `peerName` 代替（既定设计） |
| `occurredAt` / `receivedAt` | §5.2 | 时间显示；缺失用接收时间 | ✅ |
| `editedAt` | §5.2 | 编辑标记 | ✗ 无 provider 产出，页面不显示 |
| `extensions` | §9、§16.6 | 折叠「更多信息」；`private` 不展示给其他用户 | ✗ 页面完全不渲染 |
| `delivery` | §10、§16.6 | 出站状态（失败/未知/重试中） | ✅ `app.js:1738-1748` |
| `transformations[]` | §12.2 | 页面必须能显示「有内容被降级」 | ✗ 只在发送响应与 attempts 里，消息与页面未使用 |
| 媒体元数据 | §7.3 | 入站缺失不臆造；有则显示尺寸/大小/时长 | ✅ `mediaMeta`（`app.js:1429-1437`） |

### 2.2 引用的协议模型

```text
平台给被引用消息 ID  → replyTo { messageId, nativeMessageId?, mode }
平台只给引用内容     → custom 段（自描述 schema），不伪造 replyTo   （§8.1）
平台什么都不给       → 不建模
```

- `mode`：`quote`（引用任意消息）/ `thread`（线程）/ `passive`（窗口内被动回复本条入站）。
- 出站前 core 查 `capabilities.reply[mode]`：支持则原样给 provider；否则按 `fallbackPolicy`：
  - `reject` → `UNSUPPORTED_CAPABILITY`；
  - `text` → 把 `replyTo.fallbackText` 作为 text 段前缀并记录 transformation；
  - `drop` → 省略并记录。
- provider 不得静默丢弃 `replyTo`，也不得把 `replyTo` 塞回段数组。

### 2.3 「正常格式展示」的分层

| 层 | 责任 | 现状 |
| --- | --- | --- |
| provider | 产出 `replyTo` 或引用 `custom` 段，字段真实 | 见 §4 |
| core | 校验 `replyTo`、按能力降级、`deriveText` | ✅ |
| server | 持久化 `replyTo`；返回 `quoted` 预览 | ✅ |
| 页面 | 引用块、段渲染、降级/扩展提示 | ◐ 见 §6 |

---

## 3. QQ 引用格式：2026-11-24 修复回顾

### 3.1 OneBot 11 与 12 的差异

| 方向 | OneBot 11 | OneBot 12 | 代码 |
| --- | --- | --- | --- |
| 入站 reply 段 | `{type:"reply", data:{id:"<msg_id>"}}` | `{type:"reply", data:{message_id:"<msg_id>"}}` | `provider-onebot/index.js:209-214`、`366-372` |
| 出站 reply 段 | `{type:"reply", data:{id}}` | `{type:"reply", data:{message_id}}` | `921-925`、`982-986` |
| 能力声明 | `reply.quote=true` | 同左 | `1096` |

修复前的问题：入站 `reply` 只填 `messageId`（内部 ID 尚不存在，实际是平台 ID），没有 `nativeMessageId`，出站只能拿 `messageId` 兜底，且 OneBot 12 的 reply 段完全未解析。修复后统一口径：**入站 `messageId` 与 `nativeMessageId` 都填平台 ID，出站以 `nativeMessageId` 为准**。

### 3.2 收件箱的引用解析（三级）

服务端为每条带 `replyTo` 的消息补 `quoted` 预览（`server/src/inbox.js:140-158`），`findQuotedMessage` 依次按（`store-sqlite/index.js:869-890`）：

1. `messages.id` = 标识；
2. `messages.native_id` = 标识；
3. `attempts.result_json.platformMessageId` = 标识 → 用于「对方引用我们发出的消息」：我们发出的消息 `native_id` 是 commandId，平台 ID 只在发送回执里。

页面 `quoteNode` 再按 `messageId → nativeMessageId → quoted.messageId` 在当前已加载消息中定位，点击回跳并高亮（`app.js:1633-1665`、`2164-2175`）。

### 3.3 仍然缺的

- 平台消息 ID 在 OneBot 11 是 int32、不保证全局唯一；解析已按 `conversationId` 限定，足够，但跨会话引用（如群临时会话）不保证能回查。
- `replyTo.fallbackText` 缺正确来源（`openim` 填的是回复正文，其余渠道为空，见 §7 Q3）。

---

## 4. 全渠道引用矩阵

图例：✅ 已实现；◐ 部分/有条件；✗ 不支持或未建模。

| 渠道 | 入站引用来源 | 当前映射 | 出站 `reply` 能力 | 页面展示 | 结论 |
| --- | --- | --- | --- | --- | --- |
| `onebot` | `reply` 段（11 `id` / 12 `message_id`） | `replyTo`（`quote`） | ✅ `quote` | 引用块 + 定位 | 完整 |
| `feishu` | `parent_id`；`root_id` 区分线程 | `replyTo`（`quote` / `thread`） | ✅ `quote` + `thread`（`/reply`、`reply_in_thread`） | 引用块 + 定位 | 完整 |
| `openim` | contentType 114 `quoteMessage.serverMsgID` | `replyTo`（`quote`） | ◐ `quote`，但**只支持纯文本正文**；带媒体段直接 `UNSUPPORTED_CAPABILITY` | 引用块 + 定位 | 基本完整 |
| `qqbot` | `message_type=103` 的 `msg_elements` | ✗ `content` 为空时把 `msg_elements` 拍平为正文；`content` 非空时 `msg_elements` 被整体忽略，**引用内容直接丢失**；无 `replyTo` | ◐ 只有 `passive`（`msg_id` + `msg_seq`） | 无引用块，被引用内容当正文或消失 | **Q1** |
| `wechat_ipad` | `49` 且 `<type>57</type>` 的 `<refermsg>` | ✅ `text` + `custom`（`wechat-ipad.quote.v1`，含被引用者/原文） | ✗ 显式 `UNSUPPORTED_REPLY` | 引用原文当普通文本 + 「平台内容」chip | **Q2** |
| `http` / `x-*` | 请求体 `replyTo` 原样 | `replyTo` 透传 | ✅ `quote` / `thread` / `passive` 原样转发 `replyUrl` | 引用块（取决于对端能否提供原消息） | 完整（接入方责任） |
| `dingtalk` | 入站 `text.repliedMsg`/`quoteMessage`；出站机器人接口不支持原生引用 | `dingtalk.quote.v1` | ✗ | 出站编码为文本引用块 | 引用内容可见，但非原生 |
| `wecom_kf` | 无原生引用 | — | ✗ | 无 | 同上 |
| `wecom` | 无原生引用 | — | ✗ | 无 | 同上 |
| `mp` | 仅 5 秒被动回复，报文无被引用消息 ID | — | ✗（未声明 `passive`） | 无 | 同上 |
| `xianyu` / `taobao` / `xhs` / `jd` | catbus CLI 契约只有 `text`/`image`/`video`/`card`/`other` | — | ✗ | 无 | 同上 |
| `douyin` | bridge 契约无引用字段 | — | ✗ | 无 | 同上 |
| `bilibili` | `bili dm watch` JSONL 无引用字段 | — | ✗ | 无 | 同上 |
| `weibo` | Open IM 帧无引用字段 | — | ✗ | 无 | 同上 |
| `weibo_web` | 未核实（`direct_messages` 未见引用字段） | — | ✗ | 无 | 待核实 |
| `pinduoduo` | 未发现引用字段（**未核实**） | — | ✗ | 无 | 待核实 |
| `kuaishou` | DOM 无引用结构 | — | ✗ | 无 | 同上 |
| `wecom_aibot` | 回调只解析 `msgtype`/内容，未见引用字段（**未核实**） | — | ✗ | 无 | 待核实 |

**一致性问题**：除上表前 6 行外，其它渠道都没有在 `capabilities.reply` 中显式声明 `{quote:false,thread:false,passive:false}`。core 的 `prepareAmsDelivery` 把「未声明」当作不支持（`ams.js:447-463`），行为正确，但能力矩阵缺少显式否定，属于文档/契约缺口，不是运行缺陷。

---

## 5. 全渠道可展示字段矩阵

### 5.1 入站段类型覆盖（provider 实际产出）

> 口径：✅ 产出对应 AMS 段；◐ 内容保留但降级（文本 / `unsupported` 摘要 / `custom`）；✗ 内容不可得或直接丢失。`卡片` 列指 `card` 段——当前没有任何 provider 产出 `card`，卡片类内容一律走 `custom`。

| 渠道 | 文本 | @ / @所有人 | 图片 | 视频 | 语音 | 文件 | 表情 | 位置 | 链接 | 卡片 | `custom` | `unsupported` |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `qqbot` | ✅ | ✅ / ✅ | ✅ | ✅ | ✅ | ◐（入站 attachments；出站未开放） | ◐（`emoji:id`，无图） | ✗ | ✗ | ◐（ark → `custom`） | ✅ `qqbot.ark.v1` | ✅ |
| `wecom_kf` | ✅ | ✗ | ✅ | ✅ | ✅ | ✅ | ✗ | ✅ | ✅ | ✗ | ✗ | ✅ |
| `wecom` | ✅ | ✗ | ✅ | ✅ | ✅ | ✅ | ✗ | ✅ | ✅ | ✗ | ✗ | ✅（event 等） |
| `mp` | ✅ | ✗ | ✅ | ✅ | ✅ | ✗ | ✗ | ✅ | ✅ | ✗ | ✗ | ✅ |
| `feishu` | ✅ | ✅ / ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✗ | ✅ | ◐（interactive → `custom`） | ✅ `feishu.card.v1` | ✅ |
| `dingtalk` | ✅（含 markdown/richText） | ✗ | ✅ | ✅ | ✅ | ✅ | ✗ | ✗ | ✗ | ✗ | ✗ | ✅ |
| `onebot` | ✅ | ✅ / ✅ | ✅ | ✅ | ✅ | ✅ | ✅（face，无图） | ✅ | ✅（share） | ◐（json/xml → `custom`） | ✅ `onebot.json/xml.v1` | ✅ |
| `xianyu` / `taobao` | ✅ | ✗ | ✅ | ✗ | ✗ | ✗ | ✗ | ✗ | ◐ | ◐ | ✅ | ✅ |
| `xhs` | ✅ | ✗ | ✅ | ✅ | ✗ | ✗ | ✗ | ✗ | ◐ | ◐ | ✅ | ✅ |
| `jd` | ✅ | ✗ | ✅ | ✗ | ✗ | ✗ | ✗ | ✗ | ◐ | ◐ | ✅ | ✅ |
| `douyin` | ✅ | ✗ | ✅ | ◐（无 URL） | ✗ | ✅ | ✗ | ✗ | ✅ | ◐ | ✅ | ✅ |
| `http` | ✅ | ◐ | ◐ | ◐ | ◐ | ◐ | ◐ | ◐ | ◐ | ◐ | ✅ | ✅ |
| `bilibili` | ✅ | ✗ | ✅ | ✗ | ✗ | ✗ | ◐（alt） | ✗ | ◐ | ◐ | ✅ | ✅ |
| `kuaishou` | ✅ | ✗ | ✅ | ✗ | ✗ | ✗ | ✗ | ✗ | ◐ | ◐ | ✅ | ✅ |
| `weibo` | ✅ | ✗ | ✅（≤256 KiB base64） | ✗ | ✗ | ✅（≤256 KiB base64） | ✗ | ✗ | ◐ | ✗ | ✗ | ✅ |
| `weibo_web` | ✅ | ✗ | ✅ | ◐（摘要） | ◐（摘要） | ✗ | ◐（摘要） | ✗ | ◐（摘要/文本 URL） | ◐（摘要） | ✗ | ✅ |
| `pinduoduo` | ✅ | ✗ | ✅ | ✅ | ✗ | ✗ | ◐（文本 `[表情]`） | ✗ | ✗ | ◐ | ✅ | ✅ |
| `wechat_ipad` | ✅ | ✗ | ✅（`uploadId`） | ✗ | ✗ | ✗ | ✗ | ✗ | ◐（appmsg 标题/摘要） | ◐ | ✅（引用） | ✅ |
| `wecom_aibot` | ✅（voice 也按文本） | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✗ | ✅ |
| `openim` | ✅ | ✅ / ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✗ | ◐ | ✅ | ✅ |

### 5.2 元数据与预览

| 渠道 | `sender.name` | 会话标题回退 | native 媒体可预览 | 入站 `extensions` |
| --- | --- | --- | --- | --- |
| `qqbot` | ◐ 频道有 `username`；C2C/群常缺失 | 会话名 / openid | —（入站是 URL） | ✅ `qqbot.event` |
| `wecom_kf` | ✅（异步补名） | 会话名 / external_userid | ◐ 失败时 native 无取回 | ✗ |
| `wecom` | ✅（异步补名） | 会话名 / FromUserName | ✅ 下载为 `uploadId` | ✗ |
| `mp` | ✗（只有 OpenID） | 会话名 / OpenID | ✅ `PicUrl` | ✗ |
| `feishu` | ✅ | 会话名 / chat_id | ✅ `media.fetch` | ✗ |
| `dingtalk` | ✅ `senderNick` | 会话名 / conversationId | ✅ 先换 URL，失败走 `media.fetch` | ✗ |
| `onebot` | ✅ nickname/card | 群名（`get_group_info`）/ user_id | ✅ `media.fetch`（get_image/get_file） | ✗ |
| catbus 四平台 | ✅（有昵称时） | 会话名 / conversation_id | ◐ `mediaId` 无 URL 时占位 | ✗ |
| `douyin` | ✅ | 会话名 / uid | ◐ `imageId`/`fileUri` 占位 | ✗ |
| `bilibili` | ✅ | 会话名 / uid | ✅ URL | ✗ |
| `kuaishou` | ✅ | 会话名 / 页面 id | ✅ URL | ✗ |
| `weibo` | ◐（帧里有昵称才有） | 会话名 / uid | ✅ base64 内联 | ✗ |
| `weibo_web` | ✅ `sender_screen_name` | 会话名 / uid | ✅ URL 或 `uploadId` | ✅ `weibo-web.attachments`（private） |
| `pinduoduo` | ✅ `nickname` | 会话名 / uid | ✅ URL | ✗ |
| `wechat_ipad` | ◐ `push_content` / 通讯录 | 通讯录备注 | ✅ `uploadId` | ✗ |
| `wecom_aibot` | ✗（只有 userid） | 会话名 / userid | — | ✗ |
| `openim` | ✅ `senderNickname` | 群名 / sendID | ◐ `uuid` 占位 | ✅ `openim.ex` |
| `http` | ✅ 接入方提供 | 会话名 / nativeId | 取决于接入方 | ✅ 透传 |

---

## 6. 渲染层现状（`packages/server/public/app.js`）

### 6.1 `segmentNode`（1439-1608）

| 段 | 渲染 | 缺口 |
| --- | --- | --- |
| `text` | 纯文本 | 忽略 `format=markdown`（安全取舍，需文档化） |
| `mention` / `mention_all` | `@名字` / `@所有人` | 无 `name` 时显示平台 ID |
| `image` | `<img>`，失败换占位 | 不显示 `caption`；`alt` 仅属性 |
| `video` / `audio` | `<video>` / `<audio>` | 不显示 `caption` |
| `file` | 链接或文件名+大小 | 不显示 `caption` |
| `sticker` | 有媒体则图，否则 `alt` | — |
| `location` | `[位置] 标题/坐标` | 无地图链接（可选增强） |
| `link` | 标题/URL 链接 | 不显示 `thumbnail`、`description` |
| `card` / `custom` | `fallbackText` + chip | 不渲染 `blocks` / `payload` |
| `unsupported` | `summary` | — |

### 6.2 `quoteNode`（1633-1665）

- 目标在当前加载范围 → 引用块显示发送者与摘要，可点击定位（`2164-2175`）。
- 目标不在当前范围但服务端给了 `quoted` → 显示预览，标注不可定位。
- 都没有 → 显示 `fallbackText` 或「引用的消息不在当前加载范围」。
- **不区分 `mode`**：`quote` / `thread` / `passive` 视觉一致；`thread` 没有「线程」提示。

### 6.3 协议 §16.6 对照

| 要求 | 状态 |
| --- | --- |
| 优先按 `segments` 渲染，无则回退 `text` | ✅ `1752-1765` |
| 未知段显示 `summary`，不隐藏整条消息 | ✅ |
| `custom` → `fallbackText` + 「平台卡片」标记 | ✅ |
| `custom.payload` 可展开（只读） | ✗ |
| `extensions` 折叠在「更多信息」 | ✗ |
| `visibility=private` 不展示给其他用户 | 单用户部署下不涉及；API 已原样返回 |
| 降级消息显示「部分内容已降级为文本」 | ✗ |

---

## 7. 缺陷清单

| # | 问题 | 证据 | 影响 | 严重度 |
| --- | --- | --- | --- | --- |
| Q1 | `qqbot` 入站 103 引用没有建模：`content` 非空时 `msg_elements` 被整体忽略（引用内容丢失），为空时拍平成正文；两种情况都没有引用者/引用关系 | `provider-qqbot/index.js:140-143`、`119-137`；测试 `provider-qqbot.test.mjs:229-257` | 收件箱看不出是引用；带正文的引用消息会直接丢被引用内容 | 高 |
| Q2 | `wechat_ipad` 的引用 `custom` 段没有按引用块渲染 | `provider-wechat-ipad/src/inbound-mapper.js:84-93`；`app.js:1565-1574` | 引用上下文显示成普通文本，难辨认 | 中 |
| Q3 | `replyTo.fallbackText` 缺正确来源：只有 `openim` 填，且填的是本条回复正文而非被引用原文；其余渠道与页面都不填 | `ams.js:451-462` 需要非空 `fallbackText`；`provider-openim/index.js:278-287` | `fallbackPolicy=text` 基本不可用；openim 若降级会把回复正文重复一遍 | 中 |
| Q4 | 页面不渲染 `extensions` | `app.js` 无 extension 分支；协议 §16.6 | 平台附加信息（`qqbot.event`、`openim.ex`、`weibo-web.attachments`）用户看不到 | 中 |
| Q5 | 页面不显示「部分内容已降级」 | `transformations` 只进发送响应（`server/src/inbox.js:323`）与 attempts（`store-sqlite/index.js:1223-1242`），消息与 UI 未使用 | 用户以为图片发出去了，其实被降级 | 中 |
| Q6 | Web 端没有「引用回复」入口 | `app.js:2065-2086` 只发 `text`/`segments` | 页面无法发起引用，只有入站能看引用 | 高（功能缺口） |
| Q7 | `card.blocks` / `custom.payload` 只显示 fallback | `app.js:1565-1574` | 卡片信息大量丢失（订单号、金额等） | 低 |
| Q8 | `link.thumbnail`、`image/video/file.caption` 不渲染 | `app.js:1550-1563`、`1476-1548` | 观感与信息量下降 | 低 |
| Q9 | `native` 媒体在 `douyin`/`openim`/catbus（以及 `wecom*` 下载失败兜底）无按需取回 | `server/index.js:556-620` 依赖 `provider.media.fetch`；仅 dingtalk/feishu/onebot 实现 | 只能显示「平台媒体」占位 | 中（取决于渠道） |
| Q10 | `conversation.title` 从未填充；页面用 `peerName` | 全 provider 未传 `conversation.title` | 协议字段空置，但展示有回退，暂不构成缺陷 | 低（文档化） |
| Q11 | 除前 6 个渠道外，`capabilities.reply` 没有显式 `false` | 各 provider capability 块 | core 行为正确，但能力契约不完整，难以做「是否显示引用按钮」 | 低 |

**2026-11-26 实现状态**：Q1（qqbot 103 → `qqbot.quote.v1`）、Q2（`*.quote.v1` 渲染为引用块）、Q3（服务端解析引用目标并转换 custom，不再依赖文本降级）、Q6（Web 引用入口）、Q11（能力显式声明 + 契约测试）已关闭。对应测试：`packages/cli/tests/quote-contract.test.mjs`、`quote-matrix.test.mjs`、`packages/shared/tests/quote.test.mjs`、各 provider 出站引用用例。Q4/Q5/Q7/Q8/Q9 仍待后续计划。

---

## 8. 设计

### 8.1 设计原则

1. **不扩协议**：引用只用 `replyTo` 与 `custom` 两个既有入口。
2. **有 ID 才 `replyTo`，没 ID 用 `custom`**：不伪造引用目标。
3. **展示诚实**：不能预览、不能引用、被降级，都要在页面看得见。
4. **能力驱动 UI**：页面按 `capabilities.reply` / `segments.send` 决定入口，不靠渠道白名单硬编码。

### 8.2 引用展示模型（D1–D5）

**D1 · 入站引用三分法落到代码**

| 平台情况 | 映射 | 例子 |
| --- | --- | --- |
| 给被引用消息 ID | `replyTo` | onebot、feishu、openim、http |
| 只给引用内容 | `custom` 段（`<platform>.quote.v1`），`fallbackText` 为可读原文 | wechat_ipad（已实现）、`qqbot`（新增） |
| 什么都不给 | 不建模 | 其余渠道 |

**D2 · 统一 custom 引用 schema**

```json
{
  "type": "custom",
  "platform": "qqbot",
  "schema": "qqbot.quote.v1",
  "description": "QQ 官方机器人引用消息：被引用的元素（文本/图片/卡片）",
  "payload": {
    "quotedMessageType": 0,
    "quoted": [{ "type": "text", "text": "被引用的内容" }]
  },
  "fallbackText": "[引用] 被引用的内容",
  "visibility": "public"
}
```

- `wechat-ipad.quote.v1` 保持现有形状（`quoteUser` / `quoteText`）。
- 页面维护一个 **引用 schema 白名单**，命中时用「引用块」组件渲染（与 `replyTo` 同一视觉），而不是普通文本 + 平台 chip。
- 其它 `custom` 继续按「平台内容」展示。

**D3 · `qqbot` 103 改造**

- 解析 `message_type === 103` 时：
  - `content` 非空 → 作为回复正文段；
  - `msg_elements` 不再混入正文，而是聚合为一个 `qqbot.quote.v1` 段（放在正文段之前），`fallbackText` 用元素文本/`[图片]`/`[QQ 卡片]` 拼接；
  - 不构造 `replyTo`（官方未给被引用消息 ID）。
- 这样页面会显示「引用块 + 正文」，且不会重复展示被引用内容。

**D4 · 引用目标预览（服务端，保持）**

- 保持现有三级解析与 `quoted` 预览（`inbox.js:140-158`），**不把预览写库**，避免历史消息被后续改名/删除影响。
- `replyTo` 已原样透传（含 `mode`），页面据此区分引用/线程/被动；这一层无需改动，只补 UI 使用。

**D5 · Web 端引用发送**

- 气泡悬浮操作新增「引用」，选中后输入框上方出现「正在引用：<发送者> <摘要>」，可取消。
- 发送请求带：

```json
{
  "segments": [{ "type": "text", "text": "好的" }],
  "replyTo": { "messageId": "<被引用消息的内部 ID>", "mode": "quote" },
  "fallbackPolicy": "text"
}
```

- 页面只传内部 `messageId`，**由服务端解析 `nativeMessageId`**：
  1. 目标是入站消息 → 取该消息的 `native_id`；
  2. 目标是我们发出的消息 → 用 `findQuotedMessage` 的第三级查询从 attempts 取 `platformMessageId`（`store-sqlite/index.js:869-890`）；
  3. 都取不到 → 若目标渠道需要平台 ID（`onebot` / `feishu` / `openim` / `qqbot` passive），返回 `INVALID_REQUEST`；`http` 可只透传内部 ID。
- 这一步不能省：我们发出的消息 `native_id` 存的是 commandId，直接当平台 ID 发给 provider 会引用到错误消息。
- `mode` 选择由页面按目标渠道能力推导：`quote` → `thread` → `passive`，都不支持则不显示入口。
- 服务端在 `send` 中若 `replyTo.fallbackText` 缺失，自动用被引用消息生成：

```text
> {senderName}: {text 截断 80 字}
```

  这是 Q3 的修复点，也让 `fallbackPolicy=text` 真正可用。
- `quoteNode` 对 `mode=thread` 增加「线程」小标；`mode=passive` 标注「回复」。

### 8.3 可展示字段渲染（D6–D10）

**D6 · extensions 折叠区**

- 每条消息气泡底部「更多信息」按钮；展开显示 `key`、`description`、`fallbackText`，`value` 用只读 JSON 展示（超过 8 KiB 截断）。
- `visibility=private`：单用户部署可显示并标注「仅本连接可见」；导出/跨平台转发时过滤（已有 core 规则）。

**D7 · 降级提示**

- 出站发送时把 `transformations` 随消息保存到 `delivery.transformations`（新字段，不影响旧数据）。
- 气泡显示 chip「部分内容已降级为文本」，点击展开每条降级记录。

**D8 · card / custom 展开**

- `card`：渲染受控 blocks（`text` / `fields` / `image` / `divider` / `link`），不执行 `actions`；无 blocks 时显示 `fallbackText`。
- `custom`：`fallbackText` + chip；「查看原始内容」展开只读 payload（截断），引用 schema 命中的走 D2 引用块。

**D9 · 媒体展示补齐**

- `image/video/file` 显示 `caption`。
- `link` 显示 `thumbnail`（64×64，加载失败隐藏）与 `description`。
- 占位统一格式：`[图片 · 1280×720 · 245 KB · 平台媒体]`，缺字段就略过；`mime` 只在无尺寸时显示。

**D10 · native 媒体取回覆盖**

- 已有：`dingtalk`、`feishu`、`onebot`。
- 需要补：`openim`（`uuid` → 官方下载接口）、`douyin`（`imageId`/`fileUri` → bridge）、catbus（`mediaId` → CLI 能力，需先核实）。
- 规则：没有 `media.fetch` 的渠道一律显示占位，不发请求、不显示坏图。

### 8.4 能力与契约（D11–D13）

**D11 · 显式否定**

- 所有不支持引用的渠道在 `capabilities.reply` 写 `{quote:false,thread:false,passive:false}`，页面据此隐藏引用入口。
- 出站段声明与实现的差异另记 §12 第 9 项，不在本文展开。

**D12 · 入站 quote 的 fallbackText（可选）**

- provider 若能从平台报文拿到**被引用原文**（qqbot 103 的 `msg_elements` 可以），填入 `replyTo.fallbackText`；`openim` 114 的 `content.text` 是本条回复正文，不能当被引用原文，需要改。
- 拿不到就不填，页面用「引用的消息不在当前加载范围」兜底。

**D13 · conversation.title（文档化）**

- 继续不填 `conversation.title`；收件箱以 `peerName` 为唯一显示名来源（映射表 §2 已定）。本文只登记该取舍，不新增实现。

### 8.5 目标态逐渠道

| 渠道 | 引用 | 目标展示 |
| --- | --- | --- |
| `onebot` | `replyTo` | 引用块 + 定位（不变） |
| `feishu` | `replyTo` | 引用块 + 线程标记 |
| `openim` | `replyTo` | 引用块；带媒体正文引用仍拒绝并提示 |
| `qqbot` | `custom` | `qqbot.quote.v1` → 引用块；出站 `passive` 入口 |
| `wechat_ipad` | `custom` | `wechat-ipad.quote.v1` → 引用块 |
| `http` | `replyTo` | 引用块 |
| 其余 | 无 | 不显示引用入口；入站无引用块 |

---

## 9. 测试设计

| 层 | 测试 | 位置 |
| --- | --- | --- |
| provider | `qqbot` 103 → `custom qqbot.quote.v1`，正文不重复 | `provider-qqbot/tests/` |
| provider | 每个渠道「不支持引用时不得产出 `replyTo`」的表驱动测试 | 各 `provider-*/tests/` 或 `shared` conformance |
| provider | `wechat_ipad` 引用 `custom` 字段不变（回归） | 已有 `provider-wechat-ipad.test.mjs:390-417` |
| core | `replyTo.fallbackText` 自动生成后 `fallbackPolicy=text` 前缀生效 | `core/tests/ams.test.mjs` |
| server | `send` 自动补 `fallbackText`；`delivery.transformations` 持久化 | `server/tests/inbox-api.test.mjs` |
| server | 三级引用解析回归（已有） | `inbox-api.test.mjs:761-825` |
| UI（静态断言） | `quoteNode`、custom 引用块、extensions 折叠、降级 chip 存在 | `server/tests/static-ui.test.mjs` |

验收口径：不按测试条数，按「每个渠道引用矩阵行都有对应用例」检查。

---

## 10. 实施顺序

| 阶段 | 内容 | 风险 |
| --- | --- | --- |
| P0 | 本文 + 能力矩阵显式否定（D11） | 低 |
| P1 | `qqbot` 103 → `custom`（D3）+ UI 引用块识别 `custom`（D2） | 中：103 语义需真机确认 |
| P2 | Web 引用入口 + 服务端 `fallbackText` 自动生成（D5、Q3/Q6） | 中：需按渠道能力选 mode |
| P3 | extensions 折叠 + 降级提示（D6、D7） | 低 |
| P4 | card blocks / custom payload / 缩略图 / caption（D8、D9） | 低 |
| P5 | native 媒体取回覆盖（D10） | 高：依赖平台接口与真机 |

---

## 11. 风险与取舍

1. **`qqbot` 103 语义**：`msg_elements` 是否总是「被引用内容」、是否嵌套、是否有自己的正文，需要真机报文佐证；P1 前先取证，拿不到就保留现状并标注未核实。
2. **`custom` 引用段是 `public`**：跨平台转发时会被当作平台内容；这是协议允许的，但要在文档中写明「不保证跨平台还原引用关系」。
3. **自动生成 `fallbackText`**：包含对方昵称与摘要，只在本会话内使用，不进入日志。
4. **`replyTo` 降级为文本**：前缀格式 `> 名字: 摘要` 与 Matrix/邮件引用惯例一致；不改变 `text` 的确定性摘要规则（它在发送前生成，属于 transformation）。

---

## 12. 未决与需核实

| # | 项 | 需要的证据 |
| --- | --- | --- |
| 1 | `qqbot` `message_type=103` 的真实结构（正文 vs 引用元素、是否含被引用消息 ID） | 真机回调报文 |
| 2 | `wecom_aibot` 回调是否有 `quote` 字段 | 官方文档/真机 |
| 3 | `weibo_web` `direct_messages` 是否有 `reply`/`in_reply_to` 字段 | 真机 JSON |
| 4 | `pinduoduo` 消息是否有引用字段 | 商家后台报文 |
| 5 | `dingtalk` 是否支持消息级引用 | 官方文档 | 已核实：入站 `text.repliedMsg`/`quoteMessage`；机器人发送接口接受 `referenceOpenMessageId` 但不渲染原生引用 | 出站用文本引用块 |
| 6 | `kuaishou` DOM 是否有引用结构 | 页面取证 |
| 7 | catbus 各平台 `mediaId` 是否能换取可下载 URL（D10） | CLI 能力/真机 |
| 8 | `openim` 114 的 `quoteMessage` 是否带被引用正文（D12） | 官方结构/真机 |
| 9 | 出站段声明与实现的一致性（如 `wecom` 声明 `mention`，实际拼成 `@名字` 文本） | 各 provider 出站实现与平台字段 |

---

## 13. 事实源同步（实现落地时）

- `docs/ams-v1-channel-mapping.md` §2.1 回复能力、§4 逐渠道引用字段。
- `docs/channel-task-progress.md`：引用与展示任务阶段。
- `docs/verification.md`：如新增真机取证（QQ 103、openim 114）。
- `docs/ams-v1/examples/`：已新增 `message-custom-quote.json` 黄金样本（出站引用段 + 正文）。
- 本文件：P1–P5 完成后回写「现状」列，避免文档停留在设计态。

---

## 附录 A：证据索引

| 主题 | 位置 |
| --- | --- |
| 段类型与文本摘要 | `packages/core/ams.js:8-22`、`85-119` |
| `replyTo` 校验 | `packages/core/ams.js:589-605` |
| `replyTo` 能力与降级 | `packages/core/ams.js:436-533` |
| 页面消息形状 | `packages/server/src/inbox.js:16-56` |
| 引用目标预览 | `packages/server/src/inbox.js:140-158` |
| 三级引用解析 | `packages/store-sqlite/index.js:869-890` |
| native 媒体代理 | `packages/server/index.js:556-620` |
| 段渲染 | `packages/server/public/app.js:1439-1608` |
| 引用块 | `packages/server/public/app.js:1633-1665` |
| 消息渲染 | `packages/server/public/app.js:1667-1773` |
| 发送（无 `replyTo`） | `packages/server/public/app.js:2065-2086` |
| OneBot 引用 | `packages/provider-onebot/index.js:209-214`、`366-372`、`921-925`、`982-986`、`1096` |
| 飞书引用 | `packages/provider-feishu/index.js:233-238`、`956`；`src/client.js:198-211` |
| OpenIM 引用 | `packages/provider-openim/index.js:278-286`、`398-412`、`869` |
| QQ 103 引用（现状） | `packages/provider-qqbot/index.js:119-137`、`140-143`；`tests/provider-qqbot.test.mjs:229-257` |
| 被动回复 | `packages/provider-qqbot/index.js:550-552`、`785` |
| 微信 iPad 引用段 | `packages/provider-wechat-ipad/src/inbound-mapper.js:84-93`；`src/outbound.js:65-74` |
| HTTP 透传 | `packages/provider-http/index.js:133`、`209`、`370-371`、`394` |
| 媒体按需取回 | `provider-dingtalk/index.js:536-542`、`provider-feishu/index.js:973-990`、`provider-onebot/index.js:1258+` |
| 降级记录 | `packages/core/outbox-worker.js:47-60`、`packages/store-sqlite/index.js:1223-1242` |
