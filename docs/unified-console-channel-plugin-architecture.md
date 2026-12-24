# 统一控制台渠道接入插件化与分层架构设计

> 日期：2026-12-16（Asia/Shanghai）
> 工作分支：`feat/channel-plugin-layers`（基于 `unified-console@ef10333`，AllBot 仓库 worktree：`project/unified-console-plugin-layers`）
> 配套文档：[日志层与存储适配设计](./unified-console-channel-plugin-log-storage.md)、[改动清单与并行迁移计划](./unified-console-channel-plugin-migration-plan.md)
> 事实来源：`project/unified-console-app` 交接文档、`packages/core`、`packages/provider-*`、`unified-console/` 的现状代码。

---

## 1. 背景与结论摘要

当前 AllBot 已有 provider 包（`packages/provider-*`），每个 provider 完成平台连接、草稿映射、出站发送；`packages/core` 的 `createHub().ingest()` 负责调用 `normalizeInbound()`（AMS 规范化，即现有消息类型适配层）然后持久化/分发。统一控制台通过 AllBot HTTP API/SSE 与适配层交互。

本次改造**不重写平台协议、不改出站协议、不改 AMS/消息类型映射逻辑**，在现有 provider 之上增加三层抽象，形成入站主链路：

```text
外部渠道
  → ① 渠道插件层（provider 即渠道插件，声明 access）
  → ② 接入类型适配层（packages/contracts 公共契约 + packages/access：
       HTTP / Webhook / WebSocket / CLI / SDK 等共享适配器；按插件声明选择）
  → ③ 日志层（packages/message-log：统一日志接口，SQLite / PostgreSQL 可切换）
  → ④ 现有消息类型适配层（packages/core.normalizeInbound + packages/core/ams.js，沿用）
  → 现有持久化（store-sqlite）与分发（Hub listeners → server / 控制台适配层）

RPA 路径：① 渠道插件 → （跳过 ②）→ ③ 日志层 → ④ → 现有处理与分发
```

核心约束：

1. 渠道插件只依赖 `packages/contracts` 的公共契约/声明，不 import `packages/access` 的具体适配器实现。
2. 适配器选择完全由插件声明的 `access.type` / `access.capabilities` / `access.resolve()` 决定，公共层**不按渠道名硬编码**。
3. 同一种接入类型的多个插件复用同一个适配器实例（registry 按 type 单例）。
4. 接入新插件只需声明 access；新增接入类型只需注册新适配器，不改已有插件与通用层。
5. RPA 是渠道插件的一种消息收发方式（`access.type = 'rpa'` 或 `resolve()` 按账号/消息返回 `rpa`），不是独立渠道、不是独立来源；`rpa` 不注册适配器，pipeline 直接跳过第②层进入第③层。
6. 入站消息（普通路径与 RPA 路径）必须经过第③层日志接口；默认 core 在未注入日志实现时使用内存日志，生产 CLI 注入 SQLite/PostgreSQL 日志。

---

## 2. 分层与模块职责

| 层 | 位置（新/旧） | 职责 | 不负责 |
| --- | --- | --- | --- |
| ① 渠道插件层 | 既有 `packages/provider-*`（迁移：每个 provider 声明 `access`） | 平台连接、平台报文→草稿映射、出站发送、账号/登录/能力元数据 | 不直接读写日志库、不 import 具体适配器、不做去重/重试/路由 |
| ② 接入类型适配层 | 新增 `packages/contracts`、`packages/access` | 公共插件/接入契约、适配器注册表、按声明选适配器、HTTP/Webhook 等共享适配器、RPA 跳过、入口信封与日志前处理 | 不按渠道名分支、不写平台协议映射（平台差异在插件内）、不调用 `normalizeInbound` |
| ③ 日志层 | 新增 `packages/message-log` | 统一日志接口 `record/flush/query/prune/close`，脱敏，SQLite 存储，PostgreSQL 存储，后端切换与失败可观测 | 不存业务消息主库/不参与去重、不修改消息对象 |
| ④ 消息类型适配层 | 既有 `packages/core/index.js` `normalizeInbound()` + `packages/core/ams.js` | 校验必填字段、AMS 规范化、生成统一消息模型 | 不改写（本次只在其前插入 pipeline） |
| 现有处理与分发 | 既有 `packages/core` Hub 持久化/emit、`store-sqlite`、`server`、`unified-console/` | 去重、库存、Outbox、SSE、控制台展示 | 不在本任务改造范围 |

---

## 3. 公共契约（`packages/contracts/index.js`）

零第三方依赖，ESM。导出：

```js
export const PLUGIN_API_VERSION = '1.0';
export const LOG_API_VERSION = '1.0';
export const ACCESS_TYPES = Object.freeze({
  HTTP: 'http', WEBHOOK: 'webhook', RPA: 'rpa',
  WEBSOCKET: 'websocket', CLI: 'cli', SDK: 'sdk', CUSTOM: 'custom',
});

export function defineAccessDeclaration(input); // 校验并冻结
export function normalizeAccessDeclaration(input); // undefined/null → custom；字符串 → {type}
export function resolveAccessType(plugin, context = {}); // 同步，返回 type 字符串
```

### 3.1 access 声明形态

```js
// 静态声明（单渠道默认一种接入类型）
access: { type: 'webhook', capabilities: ['webhook'] }

// 可扩展声明（同一插件可按账号/消息切换，包括 RPA 与普通方式混用）
access: {
  type: 'http',                       // 默认接入类型
  capabilities: ['http', 'rpa'],      // 允许的接入类型集合，必须包含 type
  resolve({ accountId, draft }) {     // 可选，同步返回 capabilities 中的一个
    return 'rpa';                     // 例如 UI 模式为 RPA
  },
  note: '说明（可选）',
}
```

- `type` 必须是 `[a-z][a-z0-9_-]*`；`capabilities` 省略时等于 `[type]`，每个值同规则且必须包含 `type`。
- `resolve` 必须是同步函数（主链路 `emit()` 返回语义必须保持同步，`provider-http` 依赖返回值作为 HTTP 响应）。返回值必须在 `capabilities` 内；抛错/非法返回值由 pipeline 转为 `ACCESS_ERROR`（消息拒收并计入 rejected，不抛出到渠道线程）。
- 插件不传 `access` 时，`normalizeAccessDeclaration(undefined)` 返回 `{ type: 'custom', capabilities: ['custom'] }`，保证既有 `defineProvider` 测试与 planned 登记的兼容；生产 provider 必须显式声明。
- `defineProvider()`（`packages/core/index.js`）负责把 `spec.access` 归一化为 `access` 字段冻结到 provider 对象上，并保留既有字段与行为。

### 3.2 插件接口与生命周期边界

既有 provider 接口保持不变（`inbound.start(accountId, emit, signal)`、`outbound.send/sendText`、`accounts`、`login`、`capabilities`）。`defineProvider` 产出的 provider 对象就是渠道插件；新增 `access` 声明。生命周期按项目现状映射：

| 生命周期 | 既有机制 | 本次约束 |
| --- | --- | --- |
| 注册 | `createProviders(config)` 实例化 → `hub.register(plugin)` | register 校验 id 唯一、access 声明合法、capabilities 中除 `rpa` 外每个类型均有可用适配器，并调用 `registry.bindPlugin(plugin)` 按默认 `access.type` 绑定到共享适配器 |
| 配置 | `createProviders(config)` 读取渠道配置；CLI `reloadProviders` 热替换 | 不新增配置存储；access.resolve 可读取 provider 工厂闭包内的账号配置 |
| 启用/启动 | `hub.startChannel(channelId, accountId)` / `hub.startAll()` | 保持同步返回 `{ok,promise}`；消息经 pipeline |
| 停用/停止 | `hub.stopChannel` / `stopProviderChannels` / `hub.stopAll` | 不变 |
| 卸载 | `hub.unregister(channelId)` | 调 `registry.detachPlugin(plugin)`（如适配器实现了 detach），并保持现有停止逻辑 |
| 热更新 | CLI `reloadProviders` → `hub.register(..., {replace:true})` | replace 时先解除旧插件绑定再绑定新插件 |

`emit(draft)` 仍是插件唯一入站出口；现在 `emit → pipeline.runIngress → ④ normalizeInbound → 现有 ingest`。插件无需知道 HTTP/Webhook 适配器存在。

### 3.3 公共协议与版本化策略

- v1 的公共接口/协议为**进程内 ESM 模块契约**（`packages/contracts`）+ JSON 友好的声明/信封结构；插件与 core 同进程运行，保持零依赖、同步主链路。
- 版本：`PLUGIN_API_VERSION = '1.0'`、`LOG_API_VERSION = '1.0'`；声明与日志记录可增字段（向后兼容的 minor 语义），破坏性修改必须提升 major 并保留旧字段解析/迁移期。插件不显式传版本时视为 1.0。
- 预留未来跨进程/HTTP 插件协议：以当前 `access` 声明、`IngressEnvelope`（见 §4.4）与日志记录 JSON 形态为载荷，后续可在不改变插件语义的前提下包一层 HTTP JSON；本次不实现 HTTP 插件协议（YAGNI）。
- `messages` 对外消息模型/AMS/控制台 API **不变**；本任务仅新增 provider 的 `access` 字段、Hub 可选构造参数与 `message_logs` 表，均为增量。

---

## 4. 接入类型适配层（`packages/access`）

文件建议：

```text
packages/access/index.js               // 导出 registry/pipeline/adapters
packages/access/src/registry.js        // createAccessAdapterRegistry
packages/access/src/adapters/http.js   // createHttpAdapter
packages/access/src/adapters/webhook.js// createWebhookAdapter
packages/access/src/adapters/generic.js// createGenericAccessAdapter(type)
packages/access/src/pipeline.js        // createIngressPipeline
packages/access/tests/*.test.mjs
```

### 4.1 适配器契约

```js
const adapter = {
  type: 'http',                 // 唯一类型 key
  apiVersion: '1.0',
  attach(plugin) {},            // 可选：注册/配置阶段调用；记录已绑定插件（共享适配器可为多个插件 attach）
  detach(plugin) {},            // 可选：卸载/替换时调用
  adaptInbound({ plugin, accountId, accessType, draft, now }) {
    // 同步；返回 { ok: true, draft } 或 { ok: false, problem }
    return { ok: true, draft };
  },
};
```

- `adaptInbound` 不得修改消息协议语义（不得增删 `normalizeInbound` 依赖的字段）；允许对入站信封做校验、补齐适配器元数据（如 `access` 旁路信息仅用于审计/日志，不写入消息模型）。
- 实现可保持 pass-through 语义以兼容现有 provider；共享性体现在：**同一 type 只有一个适配器实例**，所有声明该 type 的插件在 registry 里绑定到同一实例并共享其能力/状态；新增插件不需要修改适配器代码。
- 注册表：`createAccessAdapterRegistry({ adapters = [] })` 提供 `register(adapter)`（重复 type 报错）、`get(type)`、`has(type)`、`types()`、`entries()`、`bindPlugin(plugin)`（按 `resolveAccessType` 默认 type 绑定；rpa 不绑定、返回 null）、`detachPlugin(plugin)`。`createDefaultAccessRegistry()` 预注册 `http`、`webhook`、`websocket`、`cli`、`sdk`、`custom`。**`rpa` 永远不注册适配器**；如 plugin 的 capabilities 含 `rpa` 不需要适配器。
- 未知类型（非 rpa）在 `hub.register` 时拒绝，或在该消息 resolve 时返回 `NO_ACCESS_ADAPTER`（计入 rejected）；绝不静默降级到其他适配器。
- 新增接入类型：实现 adapter 并 `registry.register()` / 通过 `createHub({ accessRegistry })` 注入，不改 `packages/access` 现有适配器、不改任何插件。

### 4.2 预置适配器

| 文件 | type | 行为 |
| --- | --- | --- |
| `adapters/http.js` | `http` | 校验入站草稿为对象；返回 `{ok:true,draft}`；记录调用计数、绑定插件集合（用于共享性验证）；预留 HTTP 请求级元数据（如 `draft.http`）校验，但不改变草稿 |
| `adapters/webhook.js` | `webhook` | 同上，校验回调信封/对象；预留验签扩展位（不实现平台签名，平台验签仍在插件内） |
| `adapters/generic.js` | `websocket`/`cli`/`sdk`/`custom` 等 | 通用 pass-through 适配器，同一实例共享/计数 |

> 说明：现有各 provider 的平台传输与协议解析仍留在插件内部（本任务不改平台协议实现），第②层以共享适配器实例统一承担入口校验、绑定/审计与扩展点；后续新插件可直接在公共契约下复用适配器能力，按 type 扩展而不影响旧插件。

### 4.3 入站 pipeline

```js
export function createIngressPipeline({ registry, log, strictLog = false, logger, now = Date.now })
// 返回 { runIngress(provider, accountId, draft), stats() }
```

`runIngress` 是**同步**函数，步骤：

1. `accessType = resolveAccessType(provider, { accountId, draft, provider })`；异常/非法返回 `{ ok:false, problem:'ACCESS_ERROR' }`。
2. 若 `accessType === 'rpa'`：`viaAdapter=false`、`adapterType=null`、`adaptedDraft = draft`，**不访问 registry、不调用任何适配器**。
3. 否则：`adapter = registry.get(accessType)`；缺失返回 `{ ok:false, problem:'NO_ACCESS_ADAPTER' }`；调用 `adapter.adaptInbound(...)`，返回 `ok:false` 则透传 problem（默认 `ACCESS_ERROR`），否则 `adaptedDraft = result.draft`。`viaAdapter=true`、`adapterType=accessType`。
4. 构建入站日志记录并调用 `log.record(entry)`（必须传入 log；缺失视为配置错误，默认抛错或在 pipeline 构造时校验）。记录字段含 `direction:'inbound'`, `stage:'ingress'`, `channelId: provider.id`, `accountId`, `accessType`, `viaAdapter`, `adapterType`, `messageId/sessionId/sender/segmentTypes/text等`（从 adaptedDraft 安全提取；字段与脱敏见日志设计文档）。RPA 路径同样记录（`accessType:'rpa'`, `viaAdapter:false`）。
5. 日志 `record` 返回 `{ok:false,...}` 时：增加 `stats.logFailures` 并 `logger.error(...)`；`strictLog=false`（默认）**不阻塞**主链路，返回 `{ok:true, ..., logFailed:true}`；`strictLog=true` 返回 `{ok:false, problem:'LOG_ERROR'}`（主链路拒收可见，不静默跳过）。record 同步不抛出（实现方需捕获）。
6. 返回 `{ ok:true, accessType, viaAdapter, adapterType, draft: adaptedDraft, log: record, logFailed }`。

`stats()` 至少包含：`ingress`、`adapterCalls`、`rpaBypass`、`logCalls`、`logFailures`，以及按 accessType 计数，用于测试证明 RPA 未经过适配器、普通路径与 RPA 都调用了日志。

### 4.4 IngressEnvelope（未来协议预留）

日志/审计层按需从草稿提取以下信封（不改变现有消息字段）：

```json
{
  "apiVersion": "1.0",
  "channelId": "wechat_selkies",
  "accountId": "account_a",
  "accessType": "rpa",
  "viaAdapter": false,
  "adapterType": null,
  "messageId": "msg_example_01",
  "sessionId": "session_example_01",
  "messageType": "dm",
  "segmentTypes": ["text"],
  "direction": "inbound",
  "status": "received"
}
```

---

## 5. 渠道接入类型映射（迁移依据）

> 规则：基于每个 provider 当前实际**入站方式**声明；模式可变的用 `resolve` 按账号配置返回；不在公共层写渠道名分支。

| 接入类型 | 现有渠道插件 | 说明 |
| --- | --- | --- |
| `http`（HTTP 适配器） | `taobao_merchant`、`weibo_web`、`wechat_selkies`（export 模式，默认） | 主动 HTTP 轮询/请求/本地导出 API |
| `webhook`（Webhook 适配器） | `http`（本机 HTTP 入站回调）、`wecom`、`wecom_kf`、`openim`（默认 webhook）、`feishu`（mode=webhook 时）、`qqbot`（transport=webhook 时） | 被动 HTTP 回调/事件入口 |
| `websocket` | `onebot`、`qqbot`（默认）、`feishu`（默认 ws/长连接）、`dingtalk`、`kook`、`wecom_aibot`、`weibo`、`wechat_ipad` | 长连接 |
| `cli` | `catbus` 的 4 个渠道（`xianyu`/`taobao`/`xhs`/`jd`，由 catbus 工厂注册）、`bilibili` | 外部 CLI 子进程 / 轮询；`douyin` 已独立为 `provider-douyin`（sdk） |
| `sdk` | `douyin` | bridge 子进程 SDK 入站；其出站 RPA 兜底属于插件内部出站策略，入站不是 RPA |
| `rpa` | `wechat_selkies` 的 UI 模式（通过 `access.resolve` 返回 `rpa`） | RPA 是插件的一种消息收发方式；不新增 RPA 渠道；跳过②直达③ |
| `custom`（兼容兜底） | `planned`/`unavailable` 及未声明 access 的旧测试插件 | 通用 pass-through 适配器，不用于生产已实现渠道 |

- 模式可变的插件必须在 `createXProviders` 工厂内用闭包读取账号配置，在 `access.resolve({ accountId, draft })` 返回实际类型；无法读取账号配置时以默认类型为准并在 `note` 说明。
- `wechat_selkies` 默认 export→`http`；`ui` 模式（`account.inboundMode === 'ui'` 或连接 spec `enableExport === false`）→ `rpa`。`douyin` 入站保持 `sdk`，不要为 RPA 新建渠道或走 HTTP/Webhook 适配器。
- `wecom`/`wecom_kf`/`http` 等已有回调端口的实现保持在本插件内；适配器层统一接入与日志审计，不改变外部回调 URL/端口。

---

## 6. 主链路集成（`packages/core` + `packages/cli`）

### 6.1 `createHub` 变更

- 新增可选参数：`messageLog`（统一日志对象）、`accessRegistry`（适配器注册表）、`strictLog`（默认 false）。缺省时：`messageLog = createMessageLog({ backend: 'memory' })`（来自 `packages/message-log`，保证未显式注入时消息仍经日志层，不被静默绕过），`accessRegistry = createDefaultAccessRegistry()`。`createHub` 内部创建 `createIngressPipeline(...)`。
- `register(plugin, {replace})`：先校验 access（`normalizeAccessDeclaration`）与默认/能力类型适配器存在（`rpa` 除外）；调用 `registry.bindPlugin(plugin)`；replace 时先 detach 旧插件。保持原行为与返回 unregister 函数。
- `unregister`：`registry.detachPlugin(old)` 后走原停止逻辑。
- `ingest(provider, accountId, draft)`：
  1. `const ingress = pipeline.runIngress(provider, accountId, draft);`
  2. 失败：`counters.rejected += 1; return { ok:false, problem: ingress.problem }`（与现有拒收语义一致；`provider-http` 对非 STORE_ERROR 回 422）。
  3. 用 `ingress.draft` 继续现有 `normalizeInbound` → store.recordInbound / 内存去重 → emit（第④层与后续逻辑**原样保留**）。
  4. 日志记录发生在第④层之前；即使第④层拒收/重复，该消息已经经过第③层并有日志（`stage:'ingress', status:'received'`）。是否要补记 rejected 结果不强求。
- `stats()` 增加 `logFailures`、`logged`（来自 pipeline stats 的 logCalls 等摘要）；`channels()` 每项增加 `access` 字段。
- 保持 `ingest` 同步与返回 `{ok,message}` / `{ok:false,problem}` 兼容；不改变 `normalizeInbound` 的输入输出。

### 6.2 出站日志（边界默认决策）

- v1 不把出站改造成逆向分层（出站仍走现有 `provider.outbound` / outbox worker）。
- 统一日志接口支持 `direction: 'outbound'`。**已实现**：`hub.send()` 与 `createOutboxWorker({ messageLog })` 在发送结果确定后都通过同一 `messageLog.record` 尽力记录出站日志（`direction:'outbound'`、`stage:'outbound'`、`status:'sent'|'failed'|'unknown'`、`accessType` 按插件声明解析、`viaAdapter`/`adapterType` 同入站规则、`messageId` 优先平台消息 id 否则 commandId、含正文的脱敏摘要）；`record` 抛错/返回失败仅告警，不影响发送结果与 outbox 状态，也不计入入站 `logFailures`（出站为 fail-open 可观测增强）。CLI `serve`/`listen` 创建 worker 时传入日志对象；`send` 等无 worker 路径仍由 `hub.send` 记录。
- 若实现成本/风险高，至少保证 `hub.send` 的记录与接口能力；当前实现已在 `hub.send` 与 `createOutboxWorker` 都接入出站记录（fail-open、无独立开关；见 §6.2），设计文档与验收以入站为主。

### 6.3 CLI 接入

- `createMessageLogFromConfig({ config, env, sqlitePath, logger })`（`packages/message-log` 导出）：默认 `backend=sqlite`，SQLite 路径默认与 `allbot.db` 相同（同一库内新增 `message_logs` 表）；支持 `config.messageLog` 与以下环境变量覆盖：
  - `ALLBOT_LOG_BACKEND=sqlite|postgres|memory`
  - `ALLBOT_LOG_SQLITE_PATH`（或 `config.messageLog.sqlite.path`）
  - `ALLBOT_LOG_PG_URL`（优先）或 `ALLBOT_LOG_PG_HOST/PORT/USER/PASSWORD/DATABASE/SSL`
  - `ALLBOT_LOG_CONTENT_MODE=none|summary|full`
  - `ALLBOT_LOG_STRICT=1|0`
  - `ALLBOT_LOG_RETENTION_DAYS`；`ALLBOT_LOG_BUFFER_MAX`
- `cli` 的 `assemble` 接受 `messageLog` 并传给 `createHub`；`serve`/`listen` 在启动服务前 `await messageLog.init()`，关闭时 `await messageLog.close()`（flush + 关闭连接），关闭顺序在 `hub.stopAll()`/worker.stop 之后；启动失败信息清晰，不静默降级到 SQLite。
- `send`/`platforms`/`doctor` 等短命令使用默认内存日志即可，不改变输出。
- 配置字段写入 `allbot.config.example.json`（不含真实密钥）与 README/docs 说明。

---

## 7. 兼容性说明

### 7.1 保持不变的契约

- 所有 `packages/provider-*` 对外入站/出站行为、平台协议、回调端口/URL、账号结构与登录流程不变。
- `normalizeInbound`/AMS 校验与消息模型 `{platform, channel, way, accountId, messageType, sessionId, sessionKey, messageId, sender, messageStr, segments, media, direction, isSelf, threadId, replyTo, extensions, timestamp, raw}` 不变；`core/ams.js` 不改。
- 现有存储表（`store-sqlite` 除新增 additive 表外）、Hub 事件、server API、统一控制台 adapter API/UI、Socket 事件、Outbox 协议均不变。
- `defineProvider(旧 spec)` 仍可用；新增 `access` 字段默认 `{type:'custom', capabilities:['custom']}`，`custom` 适配器已内置，旧测试不因缺少 access 失败。
- `emit()` 返回值保持同步与原有 `{ok,...}` 语义（`provider-http` 的 HTTP 状态响应继续可用）。
- 出站消息协议/AMS 字段不改；不修改 `unified-console/ui` 与 `langbot-kit` 源码。

### 7.2 新增而不破坏的点

| 变化 | 影响范围 | 兼容措施 |
| --- | --- | --- |
| provider 对象新增 `access`（+ 可选 plugin 元数据） | `hub.channels()` 项新增 `access`；`doctor/platforms` 文本输出只读既有字段，不变 | 更新快照型测试时只接受新增字段；不删除旧字段 |
| `createHub` 新增可选参数 `messageLog/accessRegistry/strictLog` | 现有调用不传也可用（默认内存日志 + 默认注册表） | 默认行为保持；仅新增日志副作用（内存） |
| 新增失败 problem：`ACCESS_ERROR`/`NO_ACCESS_ADAPTER`/`LOG_ERROR` | ingest 调用方可能看到新 problem；仅新路径/错误路径产生 | 现有 provider 均声明有效 access；正常消息不产生新 problem |
| 新表 `message_logs` | 原 SQLite 库新增表；不修改旧表；PG 由日志层管理同名 schema | 幂等建表、事务插入、失败不破坏主链路（默认 fail-open，可 strict） |
| `allbot.config.example.json` 新增 `messageLog` 示例 | 配置文档 | 旧配置无该字段按默认 sqlite 处理 |
| CLI `serve`/`listen` 启动前初始化日志、退出 flush | 启停时间略增；关闭时新增 await | 失败时显式报错；测试若未初始化日志用内存默认 |

### 7.3 风险与缓解

- **同步性破坏**：任何 adapter/log `record` 不得返回 Promise；PG 写入用内部缓冲队列异步落库，`record` 同步入队。测试锁住 emit 同步返回与 provider-http 响应状态。
- **日志阻塞/丢数据**：默认 fail-open，有 `stats.failed/dropped/pending` 与 `logger.error`；`flush()`/`close()` 保证退出前落库；strict 模式可显式 fail-closed。PG 缓冲上限 `maxBuffer`，溢出计入 dropped 并告警（不静默）。
- **隐私**：日志脱敏拒绝 token/apiKey/secret/password/cookie/authorization/appSecret/encodingAesKey/deviceKey 等键，不记录 `raw` 原文，不记录完整请求头；内容默认 summary（截断），不写真实凭据；测试 fixture 一律使用 `wxid_example_01`/`user_a`/`redacted_a` 占位符。
- **平台差异破坏**：provider 传输与解析逻辑不动，只加声明与主链路 hook；全量 AllBot 测试 + 控制台渠道回归作为门。
- **类型扩展**：适配器按 type 注册；未知类型明确报错，不静默降级。

---

## 8. 待确认边界与本次默认决策

| 边界问题 | 本次采用的默认方案（写入设计，可配置/可改） | 影响与回退 |
| --- | --- | --- |
| 出站是否按同一分层逆向处理？日志是否同时记录入站和出站？ | 出站**不改**逆向导流（保持现有 `provider.outbound`/outbox）；统一日志接口支持 `direction`；入站强制记录（含 RPA）；出站已接入 `hub.send` 与 `createOutboxWorker`（CLI serve/listen 传入日志对象），均通过同一 `messageLog.record` 尽力记录（fail-open）且字段与入站同构；暂无独立 `logOutbound` 开关 | 若用户要求出站逆向分层，后续在 `packages/access` 增出站 pipeline，不影响本次入站；协议不变 |
| 日志字段、同步/异步、失败策略、保留清理 | 字段见日志设计文档；SQLite 同步直写、PG 同步入队+异步批量；默认 fail-open（主链路不被日志失败阻塞）且可观测，`strict` 可改为拒收；默认保留 30 天，`prune()` 已接入 CLI：serve/listen 启动初始化后立即 prune 一次 + 每小时定时清理（unref，关闭时清除定时器），prune 失败仅告警不阻断启动 | 如需 fail-closed 设 `ALLBOT_LOG_STRICT=1`；保留期可配；不迁移旧数据 |
| 公共接口形态与版本化 | v1 为进程内 ESM 契约 + JSON 友好信封，`PLUGIN_API_VERSION='1.0'`；跨进程 HTTP 协议预留不实现；增字段兼容，破坏性变更升 major | 后续可加 HTTP 插件适配而不改插件声明语义 |
| RPA 粒度 | 支持插件级声明（`access.type='rpa'`）与按账号/消息动态解析（`access.resolve`）；RPA 不是渠道/来源；`wechat_selkies` UI 模式为真实 RPA 路径 | 若要求按消息粒度混用，`resolve` 已支持（当前以账号配置为主要输入） |
| PostgreSQL 配置/建表/部署 | 走 `ALLBOT_LOG_*` 环境变量或 `config.messageLog`；连接字段/URL/SSL；启动时幂等 `CREATE TABLE IF NOT EXISTS` + 版本表；不破坏旧表；外部 PG 或嵌入 PG 均可；PG 不可用启动失败不降级 | 云上部署只需改连接配置；数据迁移未做（旧 SQLite 日志不自动迁 PG，可按需加脚本） |

> 以上边界若用户后续给出不同确认，按“新增配置/增适配器/新增迁移脚本”方式调整，不回滚已实现兼容路径。

---

## 9. 验收测试映射（自动化 a–g）

| 编号 | 验收点 | 测试落点（计划） |
| --- | --- | --- |
| a | 现有渠道迁移为插件后可正常处理消息 | `packages/core/tests/channel-plugin-layers.test.mjs`（用真实 provider 如 `createHttpProviders`/`createOnebotProviders` 经 pipeline 发消息，断言 emit/store 与 access 声明）+ 受影响 provider 测试回归 |
| b | 多个同类型插件共享同一个适配器 | `packages/access/tests/*.test.mjs`（两个 fake http 插件 attach 同一 adapter 实例；两个 webhook 插件同一实例） |
| c | 插件通过公共接口接入，不依赖具体适配器 | `packages/access/tests/*.test.mjs`（插件模块只 import contracts；静态扫描 provider/插件源码无 `packages/access` 具体适配器 import；换一个适配器实现测试仍工作） |
| d | RPA 插件跳过②直接进③再进④ | `packages/core/tests/channel-plugin-layers.test.mjs` + `packages/access/tests`（fake rpa 插件与 wechat_selkies ui 模式 resolve；断言 adapter 调用 0、日志 1、normalizeInbound/emit 正常） |
| e | 普通路径与 RPA 路径消息都写入日志 | 同上（SQLite 或 memory 日志查询，分别断言 viaAdapter true/false 与 accessType） |
| f | SQLite 与 PostgreSQL 同一日志接口契约测试 | `packages/message-log/tests/log-contract.test.mjs`（同套契约对 SQLite 与真实本地 PG 运行；PG 不可用时给出明确环境跳过/失败策略，最终验收必须真实跑 PG） |
| g | 现有消息类型适配层回归 + 对外协议兼容 | 全量 `npm test`（AllBot 1622+ 基线）、`unified-console` 核心离线/渠道测试、协议断言（normalizeInbound 输出字段与 AMS 例子不变） |
