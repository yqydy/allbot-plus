# AMS v1 对外接入契约设计

**状态**　首阶段已实施  
**日期**　2026-11-27  
**范围**　AllBot 的消息身份、发送状态、引用降级以及 HTTP、SSE 和外部渠道验收。

## 目标

外部系统接入 AllBot 时，可以用同一套标识关联发送请求、时间线消息和 SSE 事件。调用方重复提交同一意图时能拿回原命令，平台确认或回显之后也能沿着原消息 ID 读取结果。引用降级由调用方授权，流程中产生的转换可以查到。

沿用现有 AMS `Message`、`Outgoing`、`EventEnvelope` 和 `http.channels` 接入方式。首个验收对象是本地 `x-acme-orders` 假平台，覆盖入站、回发、回显及重复请求。现有收件箱和 CLI 是兼容性验收对象。渠道接入范围以现有验证台账为准。[AMS v1 规范](../ams-v1-protocol.md) · [外部 HTTP 渠道配置](../channel-setup/http.md#7-用配置接入独立外部渠道) · [验证台账](../verification.md)

## 当前差异

| 边界 | 当前行为 | 对接入方的影响 |
| --- | --- | --- |
| 消息身份 | 待发送消息把 `commandId` 存成 `nativeId`，平台 ID 只进入发送尝试 | 原消息与平台回显可能成为两条时间线记录 |
| 状态更新 | 平台结果更新队列和尝试记录，完成时没有追加 `command.status` 事件 | 订阅者收到新消息后，可能需要主动重查才能看见最终结果 |
| 引用降级 | AMS 规定不支持原生引用时 `reject` 拒绝，Web 可在能力预检前转成 `*.quote.v1` | 同样的请求在 Web 和 Core 得到不同结果 |
| 实际输出 | 既有黄金样本符合 Schema，旧数据生成的 SSE 消息可能缺少有效 `senderId` 或产生空 `segments` | 客户端校验通过样本后，仍可能无法接收真实事件 |

依据见 [SQLite 出站与尝试记录](../../packages/store-sqlite/index.js) · [Web 收件箱](../../packages/server/src/inbox.js) · [AMS 回复规则](../ams-v1-protocol.md#81-replyto-是消息级对象) · [结构化引用实施口径](2026-11-26-quote-everywhere-implementation.md)。

## 消息与命令的标识

| 字段 | 建议语义 | 稳定范围 |
| --- | --- | --- |
| `messageId` | AllBot 为一条时间线消息分配的内部 ID | 从首次可见起稳定，HTTP 与 SSE 使用同一个值 |
| `commandId` | 一次已接受的发送意图。命令关联一条本地消息 | 同一幂等请求重放时保持不变 |
| `nativeId` | 平台为消息分配的原生 ID | 在连接、会话和线程限定的范围内识别平台消息。由 AllBot 发起的消息尚无原生 ID 时为 `null`，收到可信平台标识后补齐 |
| `eventId` 与 `cursor` | 事件标识与 SSE 恢复位置 | 事件重放保留原值，游标按事件日志递增 |

平台入站草稿仍须提供原生消息 ID。带本地 `commandId` 的出站消息可用 `nativeId: null` 表示平台尚未返回 ID，平台接受后仍可能保持为空。所有实际 ID 值使用非空字符串。外部 HTTP 渠道以字符串传输平台 ID，大整数必须在接入方转成字符串，避免 JSON 数字精度损失。

原生消息以会话和原生 ID 去重。本地发送消息以命令关联去重。平台回执可通过命令关联补齐原生 ID。平台回显须在同一连接和会话内，凭已绑定的原生 ID 或可信的命令关联匹配。仅有正文、发件人和时间相似时保留各自记录。

回显先到且暂时无法关联时，可以先作为平台消息展示。平台回执随后确认两条记录指向同一消息时，保留发送受理时的 `messageId`，为先到的回显 ID 建立别名。历史引用通过别名定位原消息，SSE 追加 `message.merged` 事件，`data.messageId` 指向保留的消息，`data.mergedMessageId` 指向应撤下的重复记录。出站正文以实际派发的段和转换结果为准。回显用于补齐可信平台标识与时间，平台编辑通过 `message.updated` 表达。合并和状态变更在一次事务中提交。

## 发送、重放与状态反馈

### 受理与幂等

Web 和 CLI 共用一个受理用例。它先验证身份与目标归属，再比较已存在的幂等请求。比较内容为规范化的 `action`、目标、调用方内容、引用、降级策略与到期时间。能力预检生成的内容和转换记录另存，新请求通过预检后才原子写入命令、Outbox、待发送消息和 `message.created` 事件。

同一调用方用同一个键重放同一意图时，返回原 `commandId`、`messageId` 和当前命令状态。重放沿用首次受理时记录的转换，账号能力后来改变也只影响后续实际执行。同键不同意图返回 HTTP 409 和 `IDEMPOTENCY_CONFLICT`。并发请求在同一事务和唯一约束下判定。浏览器每次确认发送生成一个键，传输重试复用该键。

### 状态写回

HTTP 202 首次返回 `accepted`，表示受理事务已提交。时间线在同一事务后可读到 `queued`，队列开始执行后更新为 `sending`。执行完成时，以本次尝试编号为条件，一起更新命令、队列、尝试记录和关联消息，再追加 `command.status`。迟到结果只能更新仍属于该尝试的记录。

| 状态 | 消费者可以据此判断 |
| --- | --- |
| `queued` / `sending` | 等待派发 / 正在调用平台 |
| `submitted` | 平台已接受请求。送达与已读由独立的平台证据确认 |
| `retry_wait` | 有证据表明可以安全重试，等待下一次尝试 |
| `failed` / `expired` | 确定发送失败或执行前验证失败 / 在开始执行前有效期已结束 |
| `unknown` | 平台可能已处理。后续由可信回执或回显对账 |

派发后丢失结果，或恢复时发现正在执行的租约已过期且无法判断结果，状态进入 `unknown`。可信回显可以将其推进为 `submitted`。平台返回的错误正文与原始 payload 留在诊断路径，对外事件使用稳定的错误码和脱敏摘要。此处覆盖出站状态的一致性，渠道级重连、频率与对账策略沿用各渠道契约。

首次发送的 HTTP 响应示例

```json
{
  "ok": true,
  "commandId": "cmd_order_41",
  "conversationId": "conv_orders",
  "messageId": "msg_reply_41",
  "status": "accepted",
  "replay": false
}
```

平台接受后的 SSE 事件示例

```json
{
  "protocolVersion": "1.0",
  "eventId": "evt_order_42",
  "eventType": "command.status",
  "source": { "channelId": "x-acme-orders", "connectionId": "conn_orders" },
  "receivedAt": "2026-11-27T05:00:00.000Z",
  "cursor": 1843,
  "conversationId": "conv_orders",
  "messageId": "msg_reply_41",
  "data": {
    "commandId": "cmd_order_41",
    "messageId": "msg_reply_41",
    "nativeId": "acme-reply-41",
    "status": "submitted",
    "attempt": 1
  }
}
```

## 引用的原生发送与降级

服务层在当前连接和目标会话中解析引用，优先用 AllBot 消息 ID 查找目标。引用同时提供内部 ID 和平台 ID 时，两者须指向同一条消息。跨会话、无效目标、被动回复窗口失效分别按现有错误语义处理。Core 在受理和实际派发前应用同一套能力规则。

| 目标能力和请求意图 | 标准 AMS 行为 |
| --- | --- |
| 支持请求的 `quote`、`thread` 或 `passive` 模式，且目标和上下文有效 | 保留 `replyTo`，将解析后的平台 ID 交给 provider |
| 无法原生执行所请求的引用，策略为 `reject` | HTTP 422 `UNSUPPORTED_CAPABILITY`，请求未受理 |
| 无法原生执行所请求的引用，策略为 `text` | 在正文前插入允许公开的引用摘要，记录转换。无法提供摘要时返回能力错误 |
| 无法原生执行所请求的引用，策略为 `drop` | 移除出站引用并记录转换，其余内容正常预检 |
| 调用方显式提交平台 `*.quote.v1` 段 | 按现有 `custom` 段能力校验，保持已有 provider 编码方式 |

缺少平台 ID 的本地待发送消息，可以使用已授权的文本降级。原生发送要求平台 ID 和有效上下文。被动回复窗口已关闭时返回 `REPLY_CONTEXT_EXPIRED`。生成对外引用摘要时先过滤私有内容，再从可公开的段派生摘要，避免引用摘要把私有段重新带入出站。

旧 Web 绑定通过兼容转换继续支持历史的结构化引用。兼容条件建议限定为未显式声明版本和降级策略的原有请求。HTTP 兼容层可为这类请求构造已获能力声明的 `*.quote.v1` 段并记录转换，Core 随后按正常 `custom` 规则校验。显式声明策略的请求遵守该策略。浏览器迁入标准请求时，引用动作应明确选择原生引用或允许文本降级。

## HTTP、SSE 与 Schema

- `POST /api/messages` 中显式声明 `protocolVersion: "1.0"` 的请求使用标准 `Outgoing` 校验。旧 `conversationId + text`、按渠道建会话和已有无版本请求由兼容层转成同一内部意图。标准请求携带调用方生成的幂等键。未支持的显式版本返回现有验证错误结构并携带支持版本列表。
- 时间线和 `message.created` 共用消息投影。两者都产生非空 `segments`，并从段推导 `text`。旧记录有文本时合成文本段，未知内容用 `unsupported` 保留可读摘要。缺少发送者时使用单消息范围的本地匿名引用和 `sender.type: "unknown"`。
- Schema 定义 `Message`、`Outgoing`、发送受理响应和已知 SSE 事件的数据结构。消息允许空平台 ID 的条件与出站命令关联绑定。入站未知段仍可转为 `unsupported`，标准出站拒绝未知段和非法格式。
- SSE 保留现有外层事件名、整数游标和兼容字段。消费端应用 `command.status` 更新同一条消息，按游标断线续接。历史事件从原始快照做形状转换，重放保留事件 ID、游标与顺序。查询时间线可获得当前状态。
- 线上版本值继续使用 `1.0`。允许同一版本增加可选字段和事件类型，客户端忽略未知字段与事件。新的显式版本号须在定义协商规则后启用。

消息输出允许空平台 ID 属于对现有消费者可见的契约变化。评审时先确认是否有依赖旧 Schema 的外部客户端。若已有此类客户端，采用独立的待发送对象或显式选择新输出形状，直到客户端完成切换。

## SQLite 迁移与回滚

建议用版本化迁移将真实平台 ID 和命令引用分列。消息表保留内部主键，为 `command_id` 建立唯一约束，为有原生 ID 的消息保留会话范围唯一约束。迁移期间以同一租户和会话内匹配的 `commands`、`outbox` 识别历史占位 ID，从可确认的成功尝试回填平台 ID。其余保留原始来源证据，待收齐证据再归并。

迁移在事务内处理重复回显、消息别名与事件引用。按迁移前后消息、命令和有效原生键校验一致性，并跑外键完整性检查。迁移失败时事务回滚。部署回退以升级前的 SQLite 一致性备份为恢复点，升级后新到的消息和发送结果需在回退前另行核对。用 v4 仿真库固定验证空平台 ID、已确认出站、重复回显及历史引用。[当前 SQLite 迁移](../../packages/store-sqlite/index.js)

## 实施与验收

| 顺序 | 实现内容 | 验收证据 |
| --- | --- | --- |
| 1 | 增加 v4 迁移样本，确定消息、命令和平台 ID 的存储关系 | 升级前后内部消息 ID 与原引用可解析，已知平台 ID 正确归并 |
| 2 | 统一发送受理和状态写回，接入时间线与 SSE | 重复提交只生成一条命令。覆盖回显先到与后到、失败、未知、迟到结果及断线重放 |
| 3 | 收口引用预检和执行时的降级规则 | 同一标准请求在 HTTP 与 Core 得到相同结果，覆盖 `reject`、`text`、`drop` 以及旧页面结构化引用 |
| 4 | 对齐规范、Schema、黄金样本和实际输出 | 使用 Draft 2020-12 校验真实 HTTP 响应和 SSE 数据，同时保留入站宽容与出站严格的负例 |

### 外部渠道验收脚本场景

启动现有 HTTP provider 和本地假回发端点。以 `x-acme-orders` 注入一条带自描述扩展的订单消息，两次提交相同入站事件。时间线只看到一条消息，SSE 回放中的消息 ID 与 GET 查询一致。用标准 AMS 请求发送一条回复，重放相同请求后得到原命令，再用同键换正文验证 HTTP 409。

假回发端验证只收到一次发送，且携带同一个 `commandId`，随后返回平台消息 ID 并发送自己的回显。客户端用 `Last-Event-ID` 续接，收到对应的 `submitted` 状态，最终只保留一个出站气泡。再用缺少原生引用能力的同一假渠道，逐项验证三种降级策略、转换记录和私有内容边界。

日常自动化沿用 `node:test` 与现有假平台。验收时可用隔离环境的 Draft 2020-12 校验器读取测试捕获的 HTTP 和 SSE 数据，保持应用运行时零第三方依赖。项目测试门以受影响测试和全量测试结果为准。

## 评审决策

| 决策 | 推荐方案 | 主要取舍 |
| --- | --- | --- |
| 待发送消息的公开形状 | 在现有 `Message` 中允许带命令关联的出站消息使用空平台 ID | 时间线和 SSE 消费方式统一。依赖 `nativeId` 始终为字符串的客户端需适配。另一方案是新增独立的待发送对象，保留现有必填契约，但会增加客户端分支 |
| 引用降级的兼容范围 | 标准请求严格遵守显式策略，原有无版本、无策略请求保留结构化引用兼容 | 可以延续旧页面行为，同时为外部接口建立可预测的结果。只有在完成兼容验证后，才能决定何时让旧入口默认行为收敛 |
| 回显归并的可见行为 | 保留本地发送消息 ID，向订阅者增加 `message.merged` 通知和别名解析 | 对已缓存回显的客户端提供收敛路径，新增一个可选事件类型。只在回执先到时归并的实现更小，但会保留一部分可复现的重复记录 |

实施时已同步更新 [AMS v1 规范](../ams-v1-protocol.md)、[JSON Schema](../ams-v1/schema.json)、[渠道映射](../ams-v1-channel-mapping.md#21-回复能力capabilitiesreply-与结构化引用段) 和 [外部渠道示例](../channel-setup/http.md#7-用配置接入独立外部渠道)。

## 首阶段实施记录

| 实施步骤 | 代码入口 | 验收方式 |
| --- | --- | --- |
| SQLite v5 迁移与回显别名 | [SQLite 持久化](../../packages/store-sqlite/index.js) | v4 用例覆盖命令占位、成功回执、重复回显和旧引用解析 |
| 消息受理与 Outbox 状态 | [Web 受理](../../packages/server/src/inbox.js) · [CLI](../../packages/cli/index.js) · [Worker](../../packages/core/outbox-worker.js) | 原子写入待发送消息，测试重复请求、结果丢失、过期租约和迟到结果 |
| HTTP、SSE 与引用兼容 | [AMS 投影](../../packages/server/src/ams-wire.js) · [SSE](../../packages/server/src/sse.js) | 标准引用按显式策略处理，旧 Web 请求仍可走结构化引用转换 |
| 外部接入与 Schema | [真实 HTTP 假平台测试](../../packages/server/tests/inbox-api.test.mjs) | 假平台通过本地 HTTP 收回发，捕获时间线和重连后的 SSE 数据供 Schema 校验 |

回显归并首批用于 OneBot 和 HTTP 的可确认单条发送。配置型 `x-*` 渠道还可凭同一认证账号、连接、会话及命令 ID 的自身回显确认结果。飞书和微信 iPad 等会拆为多条平台消息的发送，仍需要后续设计逐条回执与部分成功的表示。

当前公开版本仍为 `1.0`。新增的 `messageId`、`commandId` 和状态事件，以及本地出站允许 `nativeId: null`，都已反映到 Schema。已有直接消费 HTTP 或 SSE 的客户端应使用 `messageId` 作为主键。旧数据库在正常打开时迁移，部署回退以升级前的一致性备份为恢复点。

### 验证结果

- 串行全量 `node --test --test-force-exit --test-concurrency=1` 通过 1251 项，失败 0 项。
- Draft 2020-12 校验覆盖本地 `x-acme-orders` 实际返回的 5 条时间线消息、8 条 SSE 事件与 3 份发送受理响应。8 份合法黄金样本通过，3 份非法黄金样本被拒。
- 要捕获同一组协议输出，可将 `ALLBOT_AMS_WIRE_OUTPUT` 指到批次报告目录中的 JSON 文件，运行 `node --test --test-force-exit --test-name-pattern '外部渠道能独立' packages/server/tests/inbox-api.test.mjs`。捕获对象的 `messages`、`events`、`accepted` 分别使用 Schema 的 `message`、`eventEnvelope`、`sendAccepted` 定义校验。
