# 统一控制台渠道接入日志层与 SQLite/PostgreSQL 存储设计

> 日期：2026-12-16（Asia/Shanghai）
> 配套：[架构设计](./unified-console-channel-plugin-architecture.md)、[改动清单与并行迁移计划](./unified-console-channel-plugin-migration-plan.md)
> 实现位置（新增包）：`packages/message-log/`（零第三方运行时依赖）

---

## 1. 目标与边界

- 第③层位于入站主链路：普通路径 `②接入适配 → ③日志 → ④normalizeInbound`；RPA 路径 `①插件 → ③日志 → ④`。**两条路径都必须调用日志接口，不能静默绕过**。
- 业务代码只依赖统一日志接口（`record/flush/query/prune/close` 等），不直接依赖 SQLite/PostgreSQL 的连接、SQL 或表结构。
- 当前 SQLite 为默认；同时实现 PostgreSQL 后端，两者通过同一接口切换（`backend` 配置 / 环境变量）。
- 不修改现有 `store-sqlite` 业务表；日志表为 additive 新表 `message_logs`。
- 日志不记录 token、API Key 等敏感信息；不记录 `raw` 原文/完整请求头；真实渠道数据遵循工作区隐私红线（真实 wxid/聊天内容/凭据不进入文档、截图、提交与测试 fixture）。

---

## 2. 统一日志接口（`packages/message-log/index.js`）

```js
// 工厂：由 { backend: 'sqlite'|'postgres'|'memory', ... } 创建
export function createMessageLog(options);     // 返回统一日志对象
export function createMessageLogFromConfig({ config, env = process.env, sqlitePath, logger } = {});
export function createMemoryLogStore(options); // 测试/CLI 短命令默认
export function createSqliteLogStore(options);
export function createPostgresLogStore(options);
export function buildMessageLogEntry(input);   // 从 draft 构建 canonical 入站记录（不含敏感 raw）
export function sanitizeLogEntry(entry);       // 脱敏/截断/白名单字段
```

统一日志对象（所有后端一致）：

```js
{
  apiVersion: '1.0',
  backend: 'sqlite' | 'postgres' | 'memory',
  async init(),                                 // 建表/连接/启动 flush 定时器（幂等）
  record(entry) -> { ok: boolean, id: string, queued?: boolean, error?: string },
                                                // 同步！不抛异常；SQLite 直写；PG 入队并调度 flush
  async flush(),                                // 等待缓冲全部落库（PG 真正网络写入；SQLite 空操作）
  async query(filter = {}) -> entries[],        // 见 §4；结果按 createdAt 升序（可 limit）
  async count(filter = {}) -> number,
  async prune({ before } = {}) -> { deleted: number },
  async close(),                                // flush + 关闭连接/定时器；幂等
  stats() -> { recorded, failed, dropped, pending, lastError? },
}
```

- 接口对象可额外带 `store`/内部字段，但调用方不得依赖；测试可依赖 `stats()` 与查询。
- `record()` 必须在任何情况下同步返回，不返回 Promise、不抛出（内部 catch 并计入 failed；写失败默认不阻塞业务，strict 模式由 pipeline/core 根据返回值决定拒收/继续）。`entry` 可以是规范记录或缺少 id/timestamps 的半成品（由 `record` 生成 id/createdAt 后脱敏）；无法处理的非对象返回 `{ok:false,error:'INVALID_ENTRY'}`。
- 幂等/去重：同 `id` 重复插入视为冲突（SQLite `INSERT OR IGNORE` 或 `ON CONFLICT DO NOTHING`，PG 同理），返回 `{ok:true, duplicate:true}`；不覆盖已有记录。
- `query(filter)` 过滤字段至少支持：`channelId`、`accountId`、`accessType`、`viaAdapter`（boolean）、`direction`、`stage`、`messageId`、`status`、`since`/`until`（ISO 时间，按 createdAt 或 occurredAt）、`limit`（默认 100，最大 1000）、`offset`。统一按 `createdAt ASC, id ASC` 或按时间升序返回（测试需稳定）。
- `prune({before})` 按 `createdAt < before` 删除（ISO 字符串比较在两端均有效，因为统一用 ISO UTC 文本）。默认保留策略由外层调用：`retentionDays` 默认 30（`createMessageLog` 支持 `retentionDays`，可在 `prune` 未显式传 before 时使用 now-retentionDays；CLI 启动/定时清理）。

### 2.1 入站记录字段（canonical `MessageLogEntry`）

| 字段 | 类型 | 必填 | 来源/说明 |
| --- | --- | --- | --- |
| `id` | string | 生成 | UUID（`randomUUID()`）；调用方可传 |
| `apiVersion` | string | 默认 `'1.0'` | 日志协议版本 |
| `occurredAt` | ISO string | 否 | 消息时间（draft.timestamp 合法时；否则 now） |
| `createdAt` | ISO string | 生成 | 日志写入时间（now()） |
| `direction` | `'inbound'\|'outbound'` | inbound | 入站为 `'inbound'`；出站增强为 `'outbound'` |
| `stage` | `'ingress'\|'outbound'` | `'ingress'` | 主链路入站阶段固定 `'ingress'`；出站为 `'outbound'` |
| `status` | string | `'received'` | 入站 `'received'`；出站可为 `'sent'/'failed'` |
| `channelId` | string | 是 | provider.id |
| `accountId` | string | 是 | 账号 id |
| `accessType` | string | 是 | 由插件 access 声明解析：http/webhook/websocket/cli/sdk/rpa/... |
| `viaAdapter` | boolean | 是 | 普通路径 true；RPA 路径 false |
| `adapterType` | string\|null | 否 | 普通路径为 accessType；RPA 为 null |
| `messageId` | string\|null | 否 | draft.messageId ?? draft.id（不编造） |
| `sessionId` | string\|null | 否 | draft.sessionId ?? draft.conversationId |
| `messageType` | `'dm'\|'group'\|null` | 否 | draft.messageType |
| `senderId` | string\|null | 否 | draft.sender.id / senderId |
| `senderName` | string\|null | 否 | draft.sender.name（不记录真实昵称到文档/测试；库内原样脱敏后存储） |
| `segmentTypes` | string[] | 默认 `[]` | draft.segments[].type 去重或保序列表（只类型名，不含内容） |
| `content` | string | 否 | 文本摘要：contentMode 见下；先截断再脱敏 |
| `contentLength` | number | 否 | 原始文本长度（字符数） |
| `contentHash` | string | 否 | 文本 sha256（十六进制）可选；不泄露内容 |
| `metadata` | object | 默认 `{}` | 白名单/脱敏后的附加信息（如 adapter note）；不包含 raw/headers/凭据 |
| `errorCode` | string\|null | 否 | 拒收/失败原因（出站增强）；由 `sanitizeLogEntry` 经 `redactText` 脱敏并截断到 ≤256 字符（防止错误文本夹带 token/Bearer 片段） |

- **不记录的字段**：`draft.raw`、完整 `headers`、`authorization`、`cookie`、`token`、`apiKey`、`appSecret`、`encodingAesKey`、`deviceKey`、`password`、`secret`、`sessionKey`（认证会话键，不同于消息会话键时可敏感；保守全部按键名脱敏）。
- `contentMode`（全局/记录级）：
  - `'none'`：不写 `content`（只写 `contentLength`/`contentHash`/类型）。
  - `'summary'`（**默认**）：写文本前 512 个字符 + 省略号（超长时），并按键名/模式脱敏。
  - `'full'`：写完整文本，但最大 8192 字符，仍脱敏。
- 文本来源优先级：`draft.messageStr ?? draft.text ?? draft.content ?? ''`；非字符串转字符串；对象/数组不直接序列化进 content（跳过）。`segmentTypes` 只取 `Array.isArray(draft.segments)` 的 `type` 字段。
- 构建：`buildMessageLogEntry({ provider, accountId, accessType, viaAdapter, adapterType, draft, now, direction, stage, status, extra })` 从草稿安全提取；不修改 draft；`provider.id` 缺失时用 `channelId ?? ''`。

### 2.2 脱敏规则（`sanitizeLogEntry`）

- 键名匹配（大小写不敏感）：`/token|secret|password|passwd|api[-_]?key|apikey|cookie|authorization|credential|encodingAesKey|deviceKey|private[-_]?key|session[-_]?key/i` → 值替换为 `'[REDACTED]'`。
- 键名匹配 `raw`/`headers`/`requestHeaders` 直接丢弃（不写入 metadata）。
- 递归深度 ≤ 6，字符串 ≤ 1024（metadata）或按 contentMode；数组 ≤ 100；对象键数 ≤ 50；循环引用安全处理。
- `content` 字符串中不得出现明显的凭据模式（如 `Bearer <长串>`、`sk-...` 等常见 token 形态）→ 用 `[REDACTED]` 替换；谨慎实现，不得误删普通数字/消息 id。
- `errorCode` 同样经 `redactText` 脱敏并截断到 ≤256 字符；普通错误码（如 `RPA_UNAVAILABLE`、`CONNECTION_NOT_FOUND`）原样保留。
- 测试必须包含：`token`/`apiKey`/`appSecret`/`encodingAesKey`/`cookie`/`authorization` 键被脱敏；`raw` 未落库；`contentMode:'none'` 不落正文；`summary` 截断。

---

## 3. 数据库结构与迁移

统一使用 `id TEXT PRIMARY KEY`、ISO 8601 文本时间（UTC），布尔统一在 SQLite 存 0/1、PG 存 BOOLEAN，查询结果转回 boolean；JSON 在 SQLite 存 TEXT、PG 存 JSONB，查询结果反序列化为对象/数组。表名 `message_logs`。

### 3.1 SQLite（默认，node:sqlite / `DatabaseSync`）

```sql
CREATE TABLE IF NOT EXISTS message_logs (
  id TEXT PRIMARY KEY,
  api_version TEXT NOT NULL DEFAULT '1.0',
  occurred_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  direction TEXT NOT NULL,
  stage TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  access_type TEXT NOT NULL,
  via_adapter INTEGER NOT NULL,
  adapter_type TEXT,
  message_id TEXT,
  session_id TEXT,
  message_type TEXT,
  sender_id TEXT,
  sender_name TEXT,
  segment_types TEXT NOT NULL DEFAULT '[]',
  content TEXT,
  content_length INTEGER,
  content_hash TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL,
  error_code TEXT
);
CREATE INDEX IF NOT EXISTS idx_message_logs_created_at ON message_logs (created_at);
CREATE INDEX IF NOT EXISTS idx_message_logs_channel_created ON message_logs (channel_id, created_at);
CREATE INDEX IF NOT EXISTS idx_message_logs_message_id ON message_logs (message_id);
```

- `createSqliteLogStore({ path = ':memory:', retentionDays = 30, now = Date.now, contentMode = 'summary' })`：打开数据库并执行幂等建表；`record` 同步 `INSERT ... ON CONFLICT(id) DO NOTHING`；`query` 动态 WHERE（参数化绑定），`LIMIT/OFFSET`；`prune` DELETE；`close` 关闭 sqlite；设置 `PRAGMA journal_mode = WAL`（文件库）与 `busy_timeout`（如 5000）尽量兼容同库并发。
- 允许与现有 `allbot.db` 同库；表名不冲突。

### 3.2 PostgreSQL（云端存储适配）

- 连接配置（两种任选其一）：
  - URL：`postgres://user:password@host:port/database?sslmode=disable|require|verify-full`（也接受 `postgresql://`；密码可省略=trust/无密码）；
  - 或对象：`{ host, port = 5432, user, password, database, ssl = 'disable' | 'require' | 'verify-full' | false | true, connectionTimeoutMs = 5000, schema = 'public' }`。
- **零第三方依赖**：实现最小 PostgreSQL 线协议客户端（`packages/message-log/src/pg-wire.js`，仅 `node:net`/`node:tls`/`node:crypto`）：
  - StartupMessage（protocol 3.0）携带 user/database；读取 AuthenticationRequest：支持 `AuthenticationOk (0)`、CleartextPassword (3)、MD5 (5)、SASL SCRAM-SHA-256 (10)（含 SCRAM-SHA-256-PLUS 可只做 SHA-256）；读取 ParameterStatus、BackendKeyData、ReadyForQuery。
  - 查询：实现简单查询 `Q` 足够（内部对字面量做安全转义：单引号 `''`、反斜杠不转义即标准字符串、null → NULL、boolean → TRUE/FALSE、number 校验有限数、JSON 序列化后再转义；所有 SQL 标识符固定白名单/校验）。也可实现 extended protocol（Parse/Bind/Execute），但必须对注入安全。错误响应（ErrorResponse `E`）抛出可读错误（含 code/message，不含密码）。
  - 可选 TLS：`sslmode=require` 支持 SSLRequest 协商后 `tls.connect`（`rejectUnauthorized` 对 `verify-full` 为 true，`require` 为 false）；`disable` 不协商。连接超时与 socket 错误可读。
  - 支持多语句查询或逐条执行；事务 `BEGIN`/`COMMIT`/`ROLLBACK` 用于批量插入（`INSERT ... ON CONFLICT (id) DO NOTHING`）。
  - `close()` 发送 `Terminate` 并销毁 socket。
- 建表迁移：`init()` 执行幂等 DDL（`CREATE TABLE IF NOT EXISTS` + 索引），并维护 `message_log_schema_migrations(version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)` 写入版本 `'001_message_logs'`（幂等）。不删除/修改旧表；不自动 drop。schema 校验为 `[a-zA-Z_][a-zA-Z0-9_]*` 后拼接到表名（默认 `message_logs`；若要支持 `schema.table` 需白名单校验）。
- 写入模型：统一接口 `record(entry)` 同步：校验/脱敏/生成 id → push 到内存缓冲区（`pending`）→ 返回 `{ok:true, id, queued:true}`；达到 `flushBatch`（默认 50）或定时 `flushIntervalMs`（默认 250ms，timer.unref）触发异步 `flush()`；`flush()` 串行化（防止并发重入）、取走缓冲、事务批量 INSERT；失败：计数 `failed`，`logger.error`（不含敏感数据），按 `maxRetries`（默认 1）重试后可选择丢弃并 `dropped += n` 并保留 `lastError`；不阻塞 `record`。`maxBuffer`（默认 1000）满时：`record` 计入 `dropped` 并返回 `{ok:false,error:'LOG_BUFFER_FULL'}`（不静默；pipeline 根据 strictLog 决定是否拒收主消息）。
- `query/count/prune` 走同一客户端（连接按需建立/重连；init 失败时后续 record 返回 failed/queued? `init()` 抛错让 CLI 启动失败；若延迟失败则 buffer/record 可观测失败）。
- `close()`：停止定时器 → `flush()` → 关闭连接；幂等。`await init()` 必须在 `record` 之前调用（`createMessageLogFromConfig`/CLI 负责；测试负责）。
- 可选：允许注入 `clientFactory`/`pgWire` 以便测试 mock；必须提供真实 embedded PG 契约测试。

### 3.3 内存后端（默认测试/短命令）

- `createMemoryLogStore()`：保存到数组，同一接口语义（`record` 同步、`query` Promise、prune、stats），用于 `createHub` 默认与不需要持久化的 CLI 短命令。不替代生产 SQLite/PG。

---

## 4. 配置与切换

`allbot.config.example.json` 新增示例（不含真实密钥）：

```json
"messageLog": {
  "backend": "sqlite",
  "sqlite": { "path": "./allbot.db" },
  "postgres": {
    "url": "postgres://user:password@127.0.0.1:5432/allbot?sslmode=disable"
  },
  "contentMode": "summary",
  "strict": false,
  "retentionDays": 30,
  "flushBatch": 50,
  "flushIntervalMs": 250,
  "maxBuffer": 1000
}
```

- 切换优先级：环境变量 > `config.messageLog` > 默认值。
  - `ALLBOT_LOG_BACKEND` = `sqlite`（默认）| `postgres` | `memory`
  - `ALLBOT_LOG_SQLITE_PATH` 默认 = CLI 的 `dbPath`（同一 `allbot.db`）
  - `ALLBOT_LOG_PG_URL` 或 `ALLBOT_LOG_PG_HOST` / `_PORT` / `_USER` / `_PASSWORD` / `_DATABASE` / `_SSL`；也接受 `config.messageLog.postgres.url` / `postgres.{...}`
  - `ALLBOT_LOG_CONTENT_MODE`、`ALLBOT_LOG_STRICT`（`1/true`）、`ALLBOT_LOG_RETENTION_DAYS`、`ALLBOT_LOG_BUFFER_MAX`、`ALLBOT_LOG_FLUSH_BATCH`、`ALLBOT_LOG_FLUSH_INTERVAL_MS`
- `createMessageLogFromConfig` 返回统一日志对象；若 backend=postgres 且配置缺失/连接失败，**init 抛错，由 CLI 明确报错退出，不静默降级到 SQLite**。`backend=memory` 仅用于显式测试/短命令。
- 日志写入严格性：默认 `strict=false`（日志失败不阻塞主链路，但 `stats.failed`/`lastError` 与 `logger.error` 可见，pipeline `stats.logFailures` 记录）；`strict=true` 时 pipeline 返回 `LOG_ERROR`，core 拒收并计数。二者通过同一接口，仅策略不同。

---

## 5. 清理、保留与隐私

- `prune({ before })`；CLI 已接线：`serve`/`listen` 在日志 `init()` 成功后立即调用 `prune()` 一次，并由 `createMessageLogRetention` 起每小时定时器（`unref`；正常/异常/信号关闭均先停定时器再 `close()`）；`prune()` 抛错仅 `logger.error`，不阻断启动。默认保留 30 天；可通过 `messageLog.retentionDays` / `ALLBOT_LOG_RETENTION_DAYS` 调整；不自动清理业务主库。内存后端同样支持 `prune`（短命令不走调度）。
- 日志记录只写入脱敏后字段；不得把 `raw`、凭据、请求头、Cookie、真实完整聊天内容写入文档/截图/提交；测试与报告使用占位符。
- `stats()`/`lastError` 不包含任何敏感值或连接密码；错误仅包含错误码/消息类别。
- 日志表导出/查询仅本地运行态（runtime/temp），不得提交 `*.db` 或真实日志。

---

## 6. 契约测试要求（f）

同一套契约测试函数对三个后端执行（`packages/message-log/tests/log-contract.test.mjs`）：

1. `init()` 幂等（重复调用不报错）；空库查询返回 `[]`。
2. `record()` 同步返回 `{ok:true,id}`；随后 `flush()`、`query({})` 能按 `messageId`/`channelId` 查到，字段/类型一一对应（`viaAdapter` 为 boolean、`segmentTypes` 为数组、`metadata` 为对象）。
3. 入站普通路径记录：`accessType:'webhook', viaAdapter:true, adapterType:'webhook'`；RPA 记录：`accessType:'rpa', viaAdapter:false, adapterType:null`；两条都经 `record`。
4. `query` 过滤：`channelId/accountId/accessType/viaAdapter/direction/messageId/limit/offset/since/until`。
5. `count(filter)` 与 `query` 一致；`prune({before})` 只删除早于 before 的记录并返回数量。
6. 敏感字段脱敏：`token`/`apiKey`/`appSecret`/`encodingAesKey`/`cookie`/`authorization` → `[REDACTED]`；`raw`/`headers` 不落库；`contentMode=none/summary/full` 行为；超长截断。
7. 相同 `id` 二次 `record` 不覆盖且不报错（`duplicate:true` 或等价）。
8. `stats()` 计数与失败场景：模拟后端失败时可观测（memory/sqlite 注入或 PG 连接断开；至少 PG 缓冲满/失败路径单测）。
9. `close()` 幂等，close 后 record 返回失败但不抛。
10. 并发/批量：PG 连续 20+ 条记录在 `flush()` 后全部可查（验证批量事务与顺序）。

**PG 真实测试**：必须对真实 PostgreSQL 实例运行契约测试（不是只 mock）。本机可使用嵌入 PG：
- 二进制：`project/unified-console-app/unified-console/langbot-kit/.venv/Lib/site-packages/pgserver/pginstall/bin`（新 worktree 无 `.venv`，通过 `CONSOLE_PG_BIN` 指向旧 worktree 的 venv 二进制即可；只读复用，不改旧项目文件）。
- 数据目录放工作区 `temp/` 下短路径（如 `F:\work\wechat\temp\pg-log-test`），端口自定义（避免 55433 冲突），`initdb -U postgres --auth=trust`、`pg_ctl start`、`createdb`（或建测试库）。也可复用 `project/unified-console-app/unified-console/scripts/pg-embedded.mjs` 的环境变量（`CONSOLE_PG_BIN`、`CONSOLE_PG_EMBEDDED_DIR`、`CONSOLE_PG_EMBEDDED_PORT`、`CONSOLE_PG_EMBEDDED_DB`）但不要动旧 runtime/pgdata。
- 测试可通过环境变量 `ALLBOT_TEST_PG_URL=postgres://postgres@127.0.0.1:<port>/<db>?sslmode=disable` 运行 PG 契约；若未设置，测试应**明确输出 skip 原因并以非零退出或明确标记**，最终验收由子智能体启动 PG 并真实通过（不能以 skip 作为完成证据）。报告需附 PG 启动/停止命令、端口、退出码、查询结果。
- 停 PG 时只停测试自建实例；不得停旧项目/用户正在用的 PG。
