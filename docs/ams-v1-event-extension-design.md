# AMS v1 事件扩展设计：非消息事件与卡片交互

> **状态**：设计稿（2026-12-10）；P1（事件通道 + 消息生命周期）已实现，P2–P4 待做。
> **协议基线**：[ams-v1-protocol.md](ams-v1-protocol.md) §11（能力声明）、§14（事件信封与 SSE）、§15（适配器契约）、§19（版本与兼容）。
> **映射基线**：[ams-v1-channel-mapping.md](ams-v1-channel-mapping.md) §4（逐渠道入站字段）。
> **本文回答三个问题**：
> 1. 给 QQ 官方、飞书、钉钉、企微补「消息之外的事件」和「卡片交互」，是否需要改 AMS？
> 2. 如果要改，具体加什么、改哪些层？
> 3. 怎么分阶段落地，哪些平台事实还需要取证？

---

## 0. 结论摘要

### 0.1 是否需要改 AMS

**需要，但只改事件层，不动消息模型；属于 v1 兼容的增量，不需要升 major。**

| 内容 | 是否改 AMS | 说明 |
| --- | --- | --- |
| 消息对象、段模型 | 否 | §5、§6 保持不变 |
| `card` 段与 `card.actions` | 否 | 协议 §6.2 / §6.3 已有 |
| `message.updated` / `message.deleted` / `message.read` | 否 | §14.2 已定义，只是多数 provider 还没发 |
| reaction / 成员变化 / 机器人进出 / 会话更新 | **是（新增事件类型）** | 追加到 §14.2，定义 `data` 形状 |
| 卡片按钮点击、菜单、评价 | **是（新增 `interaction.received`）** | 卡片出站已有，入站交互没有事件承载 |
| 企微客服会话状态等平台专属事件 | **是（新增 `platform.event`）** | 用自描述扩展事件承接，避免事件类型无限扩张 |
| 能力声明 | **是（新增 `capabilities.events`）** | 现有 capabilities 只描述段和回复 |
| 适配器契约 | **是（新增 `emit.event`）** | 现有 `emit(draft)` 只能发消息 |
| 存储与 SSE | 基本否 | `event_log` 已支持任意 `event_type`，SSE 已按事件类型透传 |

### 0.2 一句话方案

事件仍然走 AMS §14 的**事件信封**，但事件不是消息：

- 通用语义（reaction、member、bot、conversation、interaction）定义为一等事件类型；
- 平台专属、无法归一的（企微客服会话状态、进入会话、评价等）走 `platform.event`，用 `platform + schema + payload` 自描述；
- provider 通过 `emit.event(draft)` 上报，core 负责校验、去重、落 `event_log`、推 SSE；
- 事件**不写入收件箱消息表、不触发自动回复**，避免把事件当消息造成双回与污染。

---

## 1. 背景与目标

### 1.1 背景

LangBot 的国内渠道适配器在「消息」之外还暴露了大量事件：QQ 官方与飞书有 reaction、成员进出、机器人被拉入/移出、会话更新、卡片交互；钉钉有卡片回调与评价；企微智能机器人有进入会话、模板卡片事件；企微客服有会话与客服状态事件。

AllBot 当前只把「消息」映射进 AMS。四个平台的 provider 现状：

| 平台 | 当前只解析 | 代码位置 |
| --- | --- | --- |
| QQ 官方 | `C2C_MESSAGE_CREATE`、`GROUP_AT_MESSAGE_CREATE`、`AT_MESSAGE_CREATE` | [provider-qqbot/index.js:15](../packages/provider-qqbot/index.js:15) |
| 飞书 | 只处理 `im.message.receive_v1`，其余事件丢弃 | [provider-feishu/index.js:285](../packages/provider-feishu/index.js:285) |
| 钉钉 | Stream 的 chatbot 消息 | provider-dingtalk 消息回调路径 |
| 企微应用 | 只收 `MsgType≠event` 的消息 | provider-wecom 回调过滤 |
| 企微智能机器人 | `aibot_msg_callback` | provider-wecom-aibot WS 路径 |
| 企微客服 | `sync_msg` 中 `origin=3` 的客户消息 | provider-wecom-kf 游标拉取 |

因此用户看到的只是「聊天消息」，看不到「谁给消息点了表情」「谁进了群」「卡片按钮被点了」「客服会话结束了」。

### 1.2 目标

1. 让上述事件能进入 AllBot 的统一事件日志与 SSE，页面/机器人可按需消费。
2. 卡片交互可闭环：AMS `card.actions[].id/value` 出站 → 平台卡片 → 用户点击 → `interaction.received` 回到 AllBot。
3. 保持 AMS v1 兼容：旧 provider、旧页面、旧机器人不受影响。
4. 事件与消息严格分离：事件不产生收件箱消息、不触发聊天/自动回复。

### 1.3 非目标

- 不做机器人推理、提示词、知识库。
- 不做跨平台事件转发（例如把飞书 reaction 转发成 QQ 消息）。
- 不承诺卡片布局的像素级还原（沿用协议 §6.3）。
- 不覆盖未实现渠道（`planned` / `unavailable`）。
- 不在本期做页面的事件可视化 UI；先把协议和 provider 打通。

---

## 2. 设计原则（ADR）

| # | 决定 | 理由 |
| --- | --- | --- |
| E1 | 事件不是消息，不能塞进 `message.created` | 协议 §14 已明确「编辑/撤回/已读不能用 message.created 模拟」；reaction/成员/交互同理 |
| E2 | 只做 v1 增量，不升 major | §19 允许「通过可选字段和新事件扩展此版本」；未知事件消费者跳过 |
| E3 | 通用事件一等公民，平台专属走 `platform.event` | 常见语义需要稳定字段；企微客服状态这类长尾不该无限扩事件表 |
| E4 | `eventId` 必填，拿不到就拒收并计数 | 与 `messageId` 纪律一致，不许编造 |
| E5 | 事件至少一次投递，靠 `eventId` 去重 | 平台回调会重试、WS 会重连 |
| E6 | 事件不触发自动回复 | 只有 `message.created` 进入聊天/机器人管线，防止 reaction/成员事件引发双回 |
| E7 | 自己产生的事件必须显式标记 | `sender.isSelf` / `member.isSelf` / `operator.isSelf`，便于过滤 |
| E8 | 能力优先：provider 必须声明能发哪些事件 | `capabilities.events.receive`，core/页面不猜平台能力 |
| E9 | 卡片动作靠 `id + value` 闭环 | 出站卡片与入站交互使用同一组动作标识 |
| E10 | 平台回调先验签再翻译 | QQ Ed25519、飞书签名、钉钉签名、企微 AES，未验签不得 emit |
| E11 | 事件有保留期 | reaction/成员事件量大，`event_log` 不能无限增长 |
| E12 | `platform.event.payload` 不得含凭据 | 与 `custom` 段规则一致；敏感内容只能进 `rawRef` |

---

## 3. 事件模型

### 3.1 信封（沿用 §14.1）

```json
{
  "protocolVersion": "1.0",
  "eventId": "evt_01J...",
  "eventType": "reaction.created",
  "source": { "channelId": "feishu", "connectionId": "conn_01J..." },
  "occurredAt": "2026-12-10T10:00:00.000Z",
  "receivedAt": "2026-12-10T10:00:00.120Z",
  "cursor": "1842",
  "conversationId": "conv_01J...",
  "messageId": "msg_01J...",
  "data": {}
}
```

- `source`、`connectionId`、`receivedAt`、`cursor` 由 core 填充。
- `conversationId` / `messageId` 可空；事件能关联到会话/消息时尽量填。
- 事件信封不新增顶层字段；平台专属信息放 `data`。

### 3.2 新增事件类型

| 事件 | `data` 形状 | 说明 |
| --- | --- | --- |
| `reaction.created` | `{ messageId, nativeId, reaction:{ key?, emoji?, text? }, sender:{ senderId, nativeId?, name? } }` | 给消息添加表情/回应 |
| `reaction.removed` | 同上 | 取消回应 |
| `member.joined` | `{ conversation:{ kind, nativeId }, member:{ senderId, nativeId?, name?, isSelf? }, operator? }` | 群成员加入 |
| `member.left` | 同上 | 群成员离开 |
| `bot.invited` | `{ conversation:{ kind, nativeId }, operator? }` | 机器人被拉入群/频道 |
| `bot.removed` | 同上 | 机器人被移出 |
| `conversation.updated` | `{ conversationId, changes:{ title? } }` | 会话信息变化 |
| `interaction.received` | 见 §3.3 | 卡片按钮、菜单、评价等用户交互 |
| `platform.event` | `{ platform, schema, description, payload, visibility }` | 平台专属事件逃生口 |

已存在、本期只需要 provider 开始发送的事件：

- `message.updated`（编辑）
- `message.deleted`（撤回）
- `message.read`（已读）

### 3.3 `interaction.received`

```json
{
  "kind": "card_action",
  "conversationId": "conv_01J...",
  "messageRef": { "messageId": "msg_01J...", "nativeId": "platform-msg-id" },
  "action": { "id": "ack", "label": "知道了", "value": "ack:123" },
  "sender": { "senderId": "contact_01J...", "nativeId": "u_123", "name": "张三" },
  "feedback": null
}
```

- `kind`：`card_action` / `button` / `menu` / `feedback`。
- `action.id` 对应出站 `card.actions[].id`；`action.value` 对应出站 `value`。
- 平台只返回原始回调数据时，provider 尽量解析出 `id/value`；确实无法归一的内容放 `action.value`（JSON 字符串）或退回 `platform.event`。
- `kind=feedback` 时 `action` 可省略，填 `feedback:{ score?, text? }`。

### 3.4 `platform.event`

```json
{
  "platform": "wecomcs",
  "schema": "wecomcs.session_status.v1",
  "description": "企业微信客服会话状态变化：会话 ID、状态、客服账号、发生时间",
  "payload": { "sessionId": "...", "status": "ended", "servicerId": "..." },
  "visibility": "private"
}
```

规则与 `custom` 段一致：

1. `platform`、`schema`、`description`、`payload`、`visibility` 必填。
2. `description` 必须中文写清字段含义，不能写「其他信息」。
3. `schema` 命名 `<platform>.<name>.v<major>`；同语义变更升 major。
4. `payload` ≤ 32 KiB；不得含凭据、Cookie、token、带签名的临时 URL。
5. `visibility=private` 的事件不参与跨平台转发（未来若做转发时生效）。

### 3.5 事件 draft 与适配器契约

现有契约：

```js
inbound: {
  async start(accountId, emit, signal) {},
}
```

新增（向后兼容）：

```js
// emit 仍是函数，调用 emit(draft) 发消息；新增 emit.event(eventDraft) 发事件。
emit(draft);        // message，现有 provider 不变
emit.event({
  eventId,          // 必填，平台事件 ID；拿不到就拒收并计数
  eventType,        // 必填，见 §3.2
  conversation: { kind, nativeId, threadId }, // 能关联时必须给
  messageRef: { nativeId },                   // 能关联消息时给
  occurredAt,       // 平台时间，RFC3339
  data,             // 见 §3.2
});
```

- 不改成 `start(accountId, { message, event }, signal)`，避免 21 个 provider 全量改签名。
- 未使用 `emit.event` 的 provider 行为不变。
- `eventId` 由 provider 提供平台事件 ID；平台只给回调序号/无 ID 时，可用 `provider|account|平台回调键` 的稳定派生值，但必须在 provider 内保证重投一致；完全无法稳定时拒收并计数，不许随机生成。

### 3.6 去重、顺序与投递语义

- 去重键：`eventId` 在 `(tenantId, connectionId)` 内唯一；内存 TTL + `inbox_events` 的 `(tenant_id, source, event_id)` 唯一约束双保险。
- 事件与消息去重空间分开，避免 `message.created` 与 `reaction.created` 互相影响。
- 投递语义：至少一次；平台重试/WS 重连可能重复，消费方按 `eventId` 幂等。
- 顺序：`cursor` 只表示 AllBot 接收顺序；平台 `occurredAt` 可能乱序；事件消费方不得依赖严格顺序。
- `message.updated` 仍按 §14.2 的 `revision` 单调规则处理；其他事件没有 revision 概念。

### 3.7 自发事件

- reaction 的 `sender.isSelf`、成员事件的 `member.isSelf`、被操作对象的 `operator.isSelf` 必须显式标记。
- core 默认不把事件投递到聊天管线；页面/机器人如需响应，自行订阅并判断 `isSelf`。

---

## 4. 能力声明

在 §11 的 capabilities 中新增：

```json
{
  "events": {
    "receive": [
      "message.created", "message.updated", "message.deleted", "message.read",
      "reaction.created", "reaction.removed",
      "member.joined", "member.left",
      "bot.invited", "bot.removed",
      "conversation.updated",
      "interaction.received",
      "platform.event"
    ],
    "interactions": ["card_action", "button", "menu", "feedback"]
  },
  "edit": true,
  "delete": true,
  "read": false
}
```

规则：

1. `events.receive` 只列 provider 实际可能发出的事件；没有的能力不能声明。
2. `events.interactions` 只列 `interaction.received.kind` 的取值。
3. `edit` / `delete` / `read` 对应 `message.updated` / `message.deleted` / `message.read`，必须显式声明；协议 §11 示例已有，但现有 provider 未填。
4. 能力是动态交集，发送/订阅前仍要结合账号权限与会话上下文。

---

## 5. core 与 store 设计

### 5.1 core

新增事件入口，与消息入口并列：

```js
ingestEvent(provider, accountId, draft) {
  // 1. 校验 eventId / eventType / data
  // 2. 按 (provider, accountId, eventId) 去重
  // 3. 规范化 conversation / messageRef
  // 4. store.recordEvent(...)
  // 5. emitEvent(event)
  // 6. 计数：eventsInbound / eventsDeduped / eventsRejected
}
```

约束：

- 事件校验失败计数并拒绝，不抛到 provider 的长任务里。
- 事件不进入 `normalizeInbound`，不生成 `messageId`、`sessionKey`、`text`。
- 事件不触发 `emit(message)`，因此不会进入聊天/自动回复。
- `emit.event` 的实现挂在 `emit` 函数上，core 侧不 await 长任务。

### 5.2 store

现有基础已经具备：

- `event_log` 表支持任意 `event_type`，`conversation_id` / `message_id` 可空（[store-sqlite/index.js:81](../packages/store-sqlite/index.js:81)）。
- `listEvents` 已按游标返回所有事件（[store-sqlite/index.js:1060](../packages/store-sqlite/index.js:1060)）。
- SSE 已按 `eventType` 透传，只有 `message.created` 做消息投影（[sse.js:40](../packages/server/src/sse.js:40)）。

需要新增：

1. `recordEvent({ eventId, eventType, connectionId, conversationId?, messageId?, payload, occurredAt })`，只写 `event_log`，不建会话/消息。
2. 事件去重：复用现有 `inbox_events(tenant_id, source, event_id)`，事件 source 固定为 `event|<connectionId>`；**不新增 `event_log` 唯一索引**，避免清理历史重复行的破坏性迁移。消息与事件的去重命名空间因此天然分开。
3. 保留策略：提供显式 `pruneEvents({ tenantId, before, keepEventTypes })`；默认保留消息生命周期事件与系统事件（`message.created/updated/deleted/read`、`command.status`、`message.merged`、`connection.status`），只清理 reaction/成员等扩展事件。已实现自动调度：`events.retentionDays`（默认 30，0 关闭），serve 启动执行一次并每 6 小时清理。
4. 可选索引：`(tenant_id, event_type, cursor)`，用于按类型过滤；没有实际查询需求前不建。

### 5.3 server / SSE

- 现有 SSE 已能推送新事件类型，无需改帧格式。
- 可选：给 SSE 增加 `eventType` 过滤参数；本期不做，避免扩大范围。
- `projectAmsMessage` 只对 `message.created` 生效，事件保持 `data` 原样。

---

## 6. 逐平台映射

> 下表「平台事件名」多数来自 LangBot 适配器的事件分类（Apache-2.0，仅作设计参考，未复制代码）；**具体事件名、订阅范围、回调配置必须以各平台官方文档取证后再实现**。无法取证的事件不实现，登记为待决。

### 6.1 QQ 官方（`qqbot`）

| 平台事件 | AMS 事件 | 备注 |
| --- | --- | --- |
| `MESSAGE_REACTION_ADD`（待取证） | `reaction.created` | 需要 reaction 事件订阅 |
| `MESSAGE_REACTION_REMOVE`（待取证） | `reaction.removed` | 同上 |
| `GROUP_ADD_ROBOT`（待取证） | `bot.invited` | 群机器人被添加 |
| `GROUP_DEL_ROBOT`（待取证） | `bot.removed` | 群机器人被移除 |
| `GROUP_MEMBER_ADD/DEL`（待取证） | `member.joined/left` | 是否对机器人开放需核实 |
| `INTERACTION_CREATE`（待取证） | `interaction.received` | 按钮/键盘回调 |
| 撤回事件（频道） | `message.deleted` | 现有映射文档提到频道有撤回事件 |
| 编辑事件 | `message.updated` | 是否有官方编辑事件需核实 |

卡片出站：

- 现有 `capabilities.segments.send` 不含 `card`；QQ 官方支持 Markdown/keyboard/ark（待取证）。
- 方案：新增 `custom` schema `qqbot.keyboard.v1`（按钮）或 `qqbot.ark.v1`，由 provider 把 AMS `card.actions` 转为平台结构；不支持时按 §6.3 发 `fallbackText`。

### 6.2 飞书（`feishu`）

| 平台事件 | AMS 事件 | 备注 |
| --- | --- | --- |
| `im.message.reaction.created_v1`（待取证） | `reaction.created` | 需要 reaction 权限 |
| `im.message.reaction.deleted_v1`（待取证） | `reaction.removed` | 同上 |
| `im.chat.member.user.added_v1`（待取证） | `member.joined` | 需要群成员权限 |
| `im.chat.member.user.deleted_v1`（待取证） | `member.left` | 同上 |
| `im.chat.updated_v1`（待取证） | `conversation.updated` | 群信息变化 |
| `im.message.recalled_v1`（待取证） | `message.deleted` | 撤回 |
| `card.action.trigger`（待取证） | `interaction.received` | 卡片按钮回调，需要配置回调地址 |

卡片出站：现有 `card` 段 + `feishu.card.v1` 已支持；补动作回传与验签。

### 6.3 钉钉（`dingtalk`）

| 平台事件 | AMS 事件 | 备注 |
| --- | --- | --- |
| 互动卡片回调（待取证） | `interaction.received` | `kind=card_action` |
| 机器人评价（待取证） | `interaction.received` | `kind=feedback` |
| 群成员加入/离开（待取证） | `member.joined/left` | Stream 是否提供需核实 |
| 群信息更新（待取证） | `conversation.updated` | 同上 |

卡片出站：现有 `card` 映射已存在；补回调验签与动作解析。

### 6.4 企微应用（`wecom`）

LangBot 该渠道只声明 `message.received`，因此优先级最低。

| 平台回调 | AMS 事件 | 备注 |
| --- | --- | --- |
| 菜单点击 / 进入应用（待取证） | `interaction.received`（`kind=menu`）或 `platform.event` | 取决于是否需要统一交互语义 |
| 模板卡片按钮（待取证） | `interaction.received` | 需确认应用侧是否支持 |
| 撤回（现有能力） | `message.deleted` | 24 小时内可撤回 |

卡片出站：现有 `textcard`（[provider-wecom/index.js:498](../packages/provider-wecom/index.js:498)）；如需模板卡片再扩展。

### 6.5 企微智能机器人（`wecom_aibot`）

| 平台事件 | AMS 事件 | 备注 |
| --- | --- | --- |
| `enter_chat`（待取证） | `platform.event`（`wecombot.enter_chat.v1`） | 进入会话 |
| `template_card_event`（待取证） | `interaction.received` | 模板卡片按钮 |
| 评价事件（待取证） | `interaction.received`（`kind=feedback`） | 如有 |
| 撤回 | `message.deleted` | 官方无入站 ACK/重放，事件同样不保证重放 |

### 6.6 企微客服（`wecom_kf`）

| 平台事件 | AMS 事件 | 备注 |
| --- | --- | --- |
| 消息撤回（待取证） | `message.deleted` | 现有映射文档提到有撤回事件 |
| `enter_session`（待取证） | `platform.event`（`wecomcs.enter_session.v1`） | 客户进入会话 |
| `session_status_change`（待取证） | `platform.event`（`wecomcs.session_status.v1`） | 会话状态 |
| `servicer_status_change`（待取证） | `platform.event`（`wecomcs.servicer_status.v1`） | 客服状态 |
| `msg_send_fail`（待取证） | `platform.event`（`wecomcs.msg_send_fail.v1`） | 发送失败通知 |
| `reject_customer_msg_switch_change`（待取证） | `platform.event`（`wecomcs.reject_switch.v1`） | 拒收开关变化 |

企微客服事件多为运营状态，不建议提升为一等事件；用 `platform.event` 承接。

---

## 7. 卡片交互闭环

### 7.1 出站

1. 调用方在 AMS 消息里给 `card` 段：
   ```json
   {
     "type": "card",
     "blocks": [...],
     "actions": [{ "id": "ack", "label": "知道了", "value": "ack:123", "style": "primary" }],
     "fallbackText": "..."
   }
   ```
2. core 按目标能力检查：支持卡片 → 原样下发；只支持按钮 → `fallbackText + actions`；都不支持 → 只发 `fallbackText`。
3. provider 把 `actions[].id/value` 编码进平台卡片动作；平台只支持回调键时，把 `{id,value}` 序列化进回调键。

### 7.2 入站

1. 平台回调先验签。
2. provider 解析回调，尽量还原 `action.id` / `action.value` / 关联消息 ID / 操作者。
3. 还原成功 → `interaction.received`；只能拿到原始 blob → 放 `action.value`（JSON 字符串）；完全无法关联 → `platform.event`。
4. 关联消息：优先用平台回传的消息 ID；没有则用 `messageRef.nativeId`；仍没有则 `messageRef` 省略，消费方按 `conversationId + action.value` 关联。

### 7.3 平台卡片出站能力

| 平台 | 现状 | 本期 |
| --- | --- | --- |
| 飞书 | `card` + `feishu.card.v1` | 补动作回传、验签、L4 |
| 钉钉 | `card` | 补动作回传、验签、L4 |
| 企微应用 | `textcard` | 保持；模板卡片另行取证 |
| 企微智能机器人 | markdown + 模板卡片（待取证） | 补 `template_card_event` 入站 |
| QQ 官方 | 无卡片发送 | 新增 `custom` keyboard/ark（待取证） |

---

## 8. 兼容性与版本

- `protocolVersion` 保持 `"1.0"`；新增事件类型属于 §19 允许的扩展。
- 旧 SSE 客户端收到未知事件应跳过；页面现有逻辑不消费新事件，不受影响。
- 旧 provider 不调用 `emit.event`，行为不变。
- 新增 `capabilities.events` 是可选字段；缺失时视为「只发 `message.created`」。
- Schema 的 `eventType` 正则已允许点号命名，不需要放宽。
- 若未来要做破坏性变更（例如事件信封顶层字段变化），再发布新版本协商规则。

---

## 9. 安全与隐私

1. 所有平台回调必须先验签：QQ Ed25519、飞书签名、钉钉签名、企微 AES 解密；未通过不得 emit。
2. `platform.event.payload` 不得包含凭据、Cookie、token、带签名临时 URL；这些只能进 `rawRef`。
3. `visibility=private` 的事件不参与跨平台转发与公共页面展示。
4. 事件同样受租户/用户隔离：SSE 按 `userId` 过滤（现有 `listEvents` 已支持）。
5. 事件计数与日志不得打印原始 payload；诊断走 `rawRef`。

---

## 10. 失败、重试与保留

| 场景 | 行为 |
| --- | --- |
| 平台重投同一事件 | 按 `eventId` 去重，消费方幂等 |
| 事件缺 `eventId` | 拒收并计数；不生成随机 ID |
| 事件 payload 超限 | 拒绝并计数；`platform.event.payload` 上限 32 KiB |
| 未知 `eventType` | 记录并跳过，不中断 SSE |
| 事件落库失败 | 计数并记录日志；不影响同一连接的消息处理 |
| 事件量大 | 按 `eventRetentionDays` 清理非消息事件；消息事件跟随收件箱保留 |
| 平台不保证重放（企微智能机器人） | 明确写入能力/文档，不承诺补发 |

---

## 11. 测试与验收

### 11.1 协议与 Schema

- 每个新事件至少一个黄金样本（`docs/ams-v1/examples/`）。
- 非法样本：缺 `eventId`、未知 `eventType`、`platform.event` 缺 `description`、payload 超限。
- `capabilities.events` 的 schema 校验。

### 11.2 core / store

- `ingestEvent`：正常、重复、缺 ID、未知类型、落库失败。
- 事件不进入消息表、不触发聊天管线。
- 事件去重与消息去重互不影响。
- `recordEvent` 只写 `event_log`；唯一索引迁移测试带旧库 fixture。
- SSE 推送新事件类型，信封字段完整。

### 11.3 provider

- 每个平台用 `tests/fake-*.mjs` 构造真实回调报文 → 断言 `emit.event` 的 `eventType/data`。
- 验签失败不 emit。
- 自发事件 `isSelf` 正确。
- `interaction.received` 能还原 `action.id/value`。
- 每个平台至少一条真机事件验证后才记为 L4；只跑假平台记为 L1/L2。

> 2026-12-10：OneBot 11 `message.deleted` 已通过真实群撤回完成 L4：群 `1132430264` 的消息 `1630962182` → AMS `message.deleted`，内部 `messageId` 正确关联；证据见 [summary](../output/artifacts/20261210-144329-onebot-event-l4/summary.md)。
>
> 2026-12-11：`message.deleted` 已接入 OneBot、飞书 `im.message.recalled_v1`、企微客服 `user_recall_msg`/`servicer_recall_msg`、QQ 频道删除事件、微博网页版 `recall_status=1` 与通用 HTTP 事件透传；真假平台验证等级见 [ams-v1-channel-mapping.md](ams-v1-channel-mapping.md) §4.18。

### 11.4 验收口径

- `node --test --test-force-exit` 全绿。
- 不删除/弱化现有断言；新增事件测试独立。
- 文档同步：协议、schema、映射、配置样例、验证台账。

---

## 12. 分阶段实施

### P1：事件通道 + 消息生命周期（不改事件类型）

- core：`emit.event`、`ingestEvent`、事件计数与去重。
- store：`recordEvent`、`inbox_events` 事件去重、`pruneEvents` + serve 定时调度。
- capabilities：补 `edit/delete/read`。
- provider：先接已有语义的 `message.updated` / `message.deleted` / `message.read`（飞书撤回、企微撤回、QQ 频道撤回等）。
- 验收：事件能落库并出现在 SSE；不触发聊天。

### P2：通用事件

- 新增 `reaction.*`、`member.*`、`bot.*`、`conversation.updated`、`interaction.received`。
- 覆盖 QQ 官方、飞书、钉钉。
- 卡片动作闭环（飞书、钉钉优先）。
- 验收：每个平台至少一条真实 reaction/成员/卡片点击事件。

### P3：平台专属 + QQ 卡片

- `platform.event` 承接企微客服会话状态、企微智能机器人进入会话/评价。
- QQ 官方 keyboard/ark 出站。
- 验收：企微客服状态事件与 QQ 按钮回调真机通过。

### P4：消费侧（可选）

- 页面事件流/通知中心。
- 机器人订阅事件并触发自动化。
- 事件过滤、归档、导出。

---

## 13. 待决事项与取证清单

| # | 问题 | 影响 | 处理 |
| --- | --- | --- | --- |
| Q1 | QQ 官方 reaction / 群成员 / 机器人进出事件的确切名称与订阅范围 | QQ 官方映射 | 查官方文档并留证据到 `docs/research/` |
| Q2 | QQ 官方是否向机器人推送群成员加入/离开 | member 事件 | 同上；不推送就不实现 |
| Q3 | 飞书 reaction / 成员 / 撤回 / 卡片回调的事件名、权限与验签 | 飞书映射 | 查飞书开放平台文档 |
| Q4 | 钉钉 Stream 是否提供群成员/群信息事件；卡片回调如何配置 | 钉钉映射 | 查钉钉开放平台文档 |
| Q5 | 企微应用是否支持模板卡片按钮回调 | 企微应用交互 | 查企业微信文档 |
| Q6 | 企微智能机器人 `enter_chat` / `template_card_event` / 评价事件的实际字段 | 企微智能机器人映射 | 查官方文档；无 ACK/重放要写清 |
| Q7 | 企微客服各状态事件的确切字段与触发条件 | 企微客服 `platform.event` | 查企业微信客服文档 |
| Q8 | 事件保留期默认值（30 天是否合适） | store 清理 | 按实际事件量再定 |
| Q9 | 是否为 `conversation.entered` 单独建一等事件 | 事件表规模 | 先用 `platform.event`，有第二个平台需要时再提升 |
| Q10 | 事件是否需要在页面展示 | UI 范围 | P4 再定 |

---

## 14. 影响文件清单

### 协议与文档

- `docs/ams-v1-protocol.md`：§11 能力、§14 事件类型、§15 适配器契约、§19 兼容说明。
- `docs/ams-v1/schema.json`：事件 `$defs` 与条件分支。
- `docs/ams-v1/examples/`：新事件黄金样本。
- `docs/ams-v1-channel-mapping.md`：逐平台事件映射。
- `docs/verification.md`：事件验证等级。
- `allbot.config.example.json`：卡片回调地址、事件保留期（不含密钥）。

### 代码

- `packages/core/index.js`：`emit.event`、`ingestEvent`、计数。
- `packages/core/ams.js`：事件校验/规范化（如需要）。
- `packages/store-sqlite/index.js`：`recordEvent`、唯一索引迁移、清理。
- `packages/server/src/sse.js`：可选事件过滤（P4）。
- `packages/provider-qqbot/index.js`
- `packages/provider-feishu/index.js`
- `packages/provider-dingtalk/index.js`
- `packages/provider-wecom/index.js`
- `packages/provider-wecom-aibot/index.js`
- `packages/provider-wecom-kf/index.js`

### 测试

- `packages/core/tests/`：事件入口、去重、不触发聊天。
- `packages/store-sqlite/tests/`：`recordEvent`、迁移、保留。
- `packages/provider-*/tests/`：假平台事件、验签、`interaction` 还原。
- `packages/planned/tests/`：若渠道状态变化，同步台账。

---

## 附录 A：事件样例

### A.1 `reaction.created`

```json
{
  "protocolVersion": "1.0",
  "eventId": "feishu-reaction-123",
  "eventType": "reaction.created",
  "source": { "channelId": "feishu", "connectionId": "conn_01J..." },
  "occurredAt": "2026-12-10T10:00:00.000Z",
  "receivedAt": "2026-12-10T10:00:00.120Z",
  "cursor": "1842",
  "conversationId": "conv_01J...",
  "messageId": "msg_01J...",
  "data": {
    "messageId": "msg_01J...",
    "nativeId": "om_xxx",
    "reaction": { "key": "THUMBSUP", "emoji": "👍" },
    "sender": { "senderId": "contact_01J...", "nativeId": "ou_xxx", "name": "张三" }
  }
}
```

### A.2 `member.joined`

```json
{
  "protocolVersion": "1.0",
  "eventId": "qq-member-123",
  "eventType": "member.joined",
  "source": { "channelId": "qqbot", "connectionId": "conn_01J..." },
  "occurredAt": "2026-12-10T10:00:00.000Z",
  "receivedAt": "2026-12-10T10:00:00.120Z",
  "cursor": "1843",
  "conversationId": "conv_01J...",
  "data": {
    "conversation": { "kind": "group", "nativeId": "group_openid_xxx" },
    "member": { "senderId": "contact_01J...", "nativeId": "member_openid_xxx", "name": "李四", "isSelf": false },
    "operator": null
  }
}
```

### A.3 `interaction.received`

```json
{
  "protocolVersion": "1.0",
  "eventId": "feishu-card-action-123",
  "eventType": "interaction.received",
  "source": { "channelId": "feishu", "connectionId": "conn_01J..." },
  "occurredAt": "2026-12-10T10:00:00.000Z",
  "receivedAt": "2026-12-10T10:00:00.120Z",
  "cursor": "1844",
  "conversationId": "conv_01J...",
  "messageId": "msg_01J...",
  "data": {
    "kind": "card_action",
    "conversationId": "conv_01J...",
    "messageRef": { "messageId": "msg_01J...", "nativeId": "om_xxx" },
    "action": { "id": "ack", "label": "知道了", "value": "ack:123" },
    "sender": { "senderId": "contact_01J...", "nativeId": "ou_xxx", "name": "张三" },
    "feedback": null
  }
}
```

### A.4 `platform.event`

```json
{
  "protocolVersion": "1.0",
  "eventId": "wecomcs-session-123",
  "eventType": "platform.event",
  "source": { "channelId": "wecom_kf", "connectionId": "conn_01J..." },
  "occurredAt": "2026-12-10T10:00:00.000Z",
  "receivedAt": "2026-12-10T10:00:00.120Z",
  "cursor": "1845",
  "conversationId": "conv_01J...",
  "data": {
    "platform": "wecomcs",
    "schema": "wecomcs.session_status.v1",
    "description": "企业微信客服会话状态变化：会话 ID、状态、客服账号、发生时间",
    "payload": { "sessionId": "...", "status": "ended", "servicerId": "..." },
    "visibility": "private"
  }
}
```

---

## 附录 B：与 LangBot 的关系

- LangBot 的事件分类仅作为**设计参考**（Apache-2.0，未复制代码）。
- 事件命名、字段、订阅方式以各平台官方文档为准；不要直接照搬 LangBot 的内部事件名。
- 若后续需要复用 LangBot 的协议实现，只允许进程外调用或协议对接，不得复制代码。
