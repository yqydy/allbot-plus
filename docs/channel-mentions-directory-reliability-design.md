# 渠道提及、成员目录与事件可靠性优化设计

> **状态**：已实现并全量测试通过（2026-12-10，1373 pass / 0 fail）；针对 8791 实例 WIP 的审查结论。
> **协议基线**：[ams-v1-protocol.md](ams-v1-protocol.md)；事件扩展设计见 WIP 工作区的 `docs/ams-v1-event-extension-design.md`。
> **来源**：2026-12-10 对当前 WIP 的代码审查，P0 4 项、P1 6 项、P2 6 项。
> **原则**：只做增量修复，不改 AMS 消息模型，不引入运行时依赖；平台未核实行为先取证或降级，不静默假定。

---

## 0. 摘要

本轮 WIP 已把「提及（mention）」「成员目录（directory）」「事件通道（event）」三块能力铺到多个 provider，但存在四类必须先修的问题：

1. **OneBot 12 动作格式回归**：`postAction` 统一改成 `POST /{action}`，只符合 OneBot 11；OneBot 12 规范要求 `{action, params, echo}` 请求体。
2. **前端目录竞态**：快速切换会话时，旧会话的成员目录响应会覆盖新会话，可能 @ 错人。
3. **KOOK `@here` 语义丢失**：入站和出站都把 `here` 当成 `all`。
4. **钉钉 @ 只是纯文本**：能力声明与目录选择器都显示「可 @」，实际不会触发平台通知。

其余为分页不完整、事件保留未调度、KOOK 断线无 resume、SSE 全事件刷新、目录无缓存/索引、@ 令牌用零宽字符、文档计数不一致等。

**方案选择**：采用「按问题分层修复 + 仅抽取必要共用工具」的路线（方案 B），不把各 provider 的目录/提及一次性重构成统一框架。理由见 §2。

---

## 1. 背景与目标

### 1.1 背景

当前 WIP 已完成：

- AMS 事件通道 P1：`recordEvent`、`inbox_events` 事件去重、`pruneEvents`、`emit.event`；OneBot 撤回映射 `message.deleted`。
- KOOK 渠道到 L4：Bot Token + WebSocket 网关、KMarkdown 提及、成员/角色目录、自身回显合并。
- Web 收件箱 @ 选择器：成员/角色/全体/在线、目录回退到最近发言者。
- 多个 provider 补齐 `mentions` 能力与 `directory.list`。

这些改动让「收件箱里能 @ 人」成为可能，但审查发现若干正确性与可靠性问题，需要在继续扩渠道前收口。

### 1.2 目标

1. 修复 P0 正确性问题，确保 OneBot 11/12、KOOK、钉钉、Web 收件箱的行为与声明一致。
2. 补齐成员目录分页、事件保留调度、KOOK 重连恢复、SSE 事件过滤等可靠性能力。
3. 为后续 P2（性能/体验）留下明确接口，不预埋需要推倒重来的设计。
4. 保持 AMS v1 兼容与零运行时依赖。

### 1.3 非目标

- 不新增渠道（Discord、Telegram、Slack、LINE、Matrix 等不在本期）。
- 不做事件可视化 UI、桌面通知、消息撤回的 UI 展示（只保证数据与刷新正确）。
- 不实现多用户/权限模型；成员目录仍只对实例所有者开放。
- 不引入第三方 SDK 或运行时依赖。

---

## 2. 方案取舍

| 方案 | 做法 | 代价 | 结论 |
| --- | --- | --- | --- |
| A. 统一重构 | 把所有 provider 的 mention/directory 抽成一个共享适配层 | 改动面大，与当前并发修改冲突；各平台差异大，抽象容易漏 | 不采用 |
| **B. 分层修复 + 小工具（选定）** | P0 先修；分页、缓存、超时只抽共享小函数；provider 保持独立 | 仍有少量重复代码 | **采用** |
| C. 只修 P0 | 其余只记录 | 交付快，但事件保留、断线恢复、目录分页仍是隐患 | 不采用 |

选择 B 的原因：当前工作区仍在并发修改，统一重构的冲突成本最高；而 P0 的四处问题彼此独立，适合小步提交、逐项验证。分页与超时是跨 provider 的同类问题，可以抽成 `shared/` 下的小工具，但不必改造 provider 结构。

---

## 3. 现状与问题清单

> 行号截至 2026-12-10 16:20，实施时以最新代码为准。

### 3.1 P0 · 正确性

| # | 问题 | 证据 | 影响 |
| --- | --- | --- | --- |
| P0-1 | OneBot 12 动作请求格式错误 | `packages/provider-onebot/index.js:869` 固定 `POST /{action}`；OneBot 12 规范要求 `{action, params, echo}` body | v12 账号发送、取自身信息、撤回等动作全部打到错误端点 |
| P0-2 | 目录响应竞态 | `packages/server/public/app.js:2297` 的 `loadDirectory` 无条件写 `state.directory` | 快速切换会话时显示旧群成员，@ 到错误平台 ID |
| P0-3 | KOOK `@here` 降级为 `@all` | 入站 `provider-kook/index.js:96` 丢弃 scope；出站 `:227` 固定 `(met)all(met)` | 选「在线成员」实际 @ 全体；入站 @在线 显示成 @所有人 |
| P0-4 | 钉钉 @ 仅纯文本 | `provider-dingtalk/index.js:143` 把 mention 拼成 `@昵称`；能力声明 `mentions` | 用户以为 @ 到人，实际无平台通知 |

### 3.2 P1 · 功能完整性

| # | 问题 | 证据 | 影响 |
| --- | --- | --- | --- |
| P1-1 | 成员目录分页不完整 | 飞书 `provider-feishu/src/client.js:123` 只取 50 人；KOOK `provider-kook/index.js:431` 只取 100 人；OpenIM `provider-openim/index.js:633` 只取第一页 100 人 | 大群成员缺失，@ 选择器不完整 |
| P1-2 | 事件保留没有调度 | `store-sqlite/index.js:923` 的 `pruneEvents` 无调用方 | `event_log` 随 reaction/成员事件无限增长 |
| P1-3 | KOOK 断线不 resume | 客户端保存了 `session_id`/`sn`，但重连始终重新取网关 | 断线窗口内的消息丢失 |
| P1-4 | SSE 对所有事件整体刷新 | `app.js:1959` 只取 `conversationId` 就触发收件箱/当前会话重载 | 事件量增大后页面抖动、无谓请求 |
| P1-5 | QQ 出站 @ 语法未真机验证 | `provider-qqbot/index.js:244` 输出 `<@openid>` | 可能只是文本，需真实群验证 |
| P1-6 | ~~撤回事件只记录不展示~~（2026-12-11 已补展示） | OneBot `message.deleted` 已入库；时间线按事件给消息补 `deletedAt` 并显示“该消息已撤回”占位，会话列表预览同步 | 已解决 |

### 3.3 P2 · 性能、体验与文档

| # | 问题 | 证据 | 影响 |
| --- | --- | --- | --- |
| P2-1 | 目录请求无缓存、无整体超时 | `app.js` 每次打开会话都请求；QQ/钉钉最多 20 页串行 | 平台限流、打开会话变慢、请求悬挂 |
| P2-2 | 查询缺少支撑索引 | `store-sqlite/index.js:1213` 的最近发言者查询；`pruneEvents` 按 `received_at` 删除 | 大群/大事件表退化扫描 |
| P2-3 | @ 令牌使用零宽字符 | `app.js` 的 `mentionToken` 用零宽空格包裹 | 编辑/粘贴后残留不可见字符进入正文 |
| P2-4 | 大群目录一次性渲染 | `app.js` 的 `renderMentionMenu` 无上限 | 数百成员时菜单卡顿 |
| P2-5 | KOOK 混合纯文本与提及拆成多条 | 纯文本先 flush，提及+正文走 KMarkdown | 「你好 @张三 在吗」被拆成两条消息 |
| P2-6 | 文档计数不一致 | 渠道矩阵写 KOOK 契约测试 33 条；验证台账/任务面板写 35 条；实际 39（含新增 here/分页/resume 用例） | 事实源漂移 |

---

## 4. 详细设计

### 4.1 OneBot 11/12 动作格式（P0-1）

**规范事实**

- OneBot 11：`POST /{action}`，请求体是动作参数。
- OneBot 12：`POST` 配置的端点，请求体是 `{action, params, echo}`；`self` 在多账号共享连接时必需。
- 少数实现（如 onebots）在 v12 上把 action 放在 URL；需要显式覆盖。

**设计**

`postAction` 按账号版本与可选覆盖选择格式：

```text
const style = account.httpActionStyle
  ?? (accountVersion(account) === 12 ? 'body' : 'path');
if (style === 'body') {
  POST base
  body = { action, params, echo: randomUUID() }
} else {
  POST `${base}/${action}`
  body = params
}
```

- 新增账号字段 `httpActionStyle`（`path` / `body`，可选），只给非规范实现使用；默认不配置。
- 错误信息保留 HTTP 状态与平台 `code/message`，便于排查。
- 不改 v11 现有行为。

**测试**

- v11：断言 URL 为 `/{action}`、body 为参数。
- v12：断言 URL 为根路径、body 含 `action/params/echo`。
- 覆盖：`httpActionStyle:'path'` 的 v12 账号仍走路径格式。

**风险**

- 若某个 v12 实现同时接受两种格式，默认 body 不影响。
- 若实现只接受路径，用户需显式配置 `httpActionStyle:'path'`；文档与配置样例注明。

### 4.2 目录请求竞态与缓存（P0-2、P2-1）

**竞态修复**

`loadDirectory(conversationId)` 捕获请求序号；响应返回时只在仍对应当前请求时落盘：

```text
state.directorySeq += 1;
const seq = state.directorySeq;
state.directoryFor = conversationId;
...
if (seq !== state.directorySeq) return;      // 已有更新的请求
state.directory = ...
```

同时保留 `state.currentId === conversationId` 判断用于渲染。

**服务端缓存与超时**

- 新增目录缓存：键 `${connectionId}|${conversationId}`，TTL 5 分钟；同一键并发请求合并为一次 provider 调用（single-flight）。
- provider 调用统一包一层 `AbortSignal.timeout(8000)`；超时返回 `{error:'DIRECTORY_TIMEOUT', message:'读取成员列表超时'}`，页面显示原因，不阻塞会话。
- 成员变更后最多 5 分钟可见滞后；页面刷新不强制绕过缓存，避免打爆平台接口。

**为什么不在 provider 内部缓存**

缓存需要跨请求共享，放在 server 层更简单；provider 只负责单次平台调用。

### 4.3 KOOK `@here` 语义（P0-3）

- 入站：`(met)here(met)` → `{ type:'mention_all', scope:'here' }`；`(met)all(met)` → `{ type:'mention_all', scope:'all' }`。
- 出站：`mention_all` 按 `scope` 输出 `(met)here(met)` 或 `(met)all(met)`；缺省按 `all`。
- 目录 `special` 保持 `['all','here']`。
- 补测试：入站 here/all、出站 here/all、Web 目录 here 选中后的 segment。

**待复核**：KOOK 官方 KMarkdown 是否确认 `(met)here(met)`；现有入站解析已按此实现，实施前再核对一次官方文档。

### 4.4 钉钉真实 @（P0-4）

**现状**：能力声明 `mentions.users/all`，目录能取成员，但出站只是文本。

**设计（分两步）**

1. **先取证**：核对钉钉企业内部机器人 `sampleMarkdown` / `sampleText` 的 @ 语法，以及是否需要 `userid` 而非昵称。
2. **再实现**：
   - 有 `nativeId`（成员 userid）时，在 markdown 中输出平台认可的 at 标记；
   - 只有昵称时保留文本 @，并在能力上不承诺「真实通知」；
   - 若官方不支持，或取证失败：把 `mentions.users` 置为 `false`，Web 选择器不展示成员，只保留 `@所有人`（若确认支持）。

**验收**

- 真实钉钉群：成员 A 被 @ 后收到通知；未授权权限时回退文本且页面提示。
- 未取证前不宣称能力，避免假提及。

**本期落地**：取证未完成，`mentions.users/all` 已置为 `false`；服务端按能力过滤成员目录并隐藏 Web 选择器，真实 @ 待下一轮取证后实现。

### 4.5 成员目录分页契约（P1-1）

**统一返回结构**

```text
directory.list(accountId, peer) -> {
  users: [{ id, name, avatar?, bot? }],
  roles: [{ id, name }],
  special: ['all'|'here'],
  truncated?: boolean,     // 达到上限仍有下一页
  message?: string         // 给页面的原因/提示
}
```

**各渠道**

| 渠道 | 分页方式 | 单页 | 上限 | 说明 |
| --- | --- | --- | --- | --- |
| 飞书 | `page_token` / `has_more` | 50 | 1000 | 循环到无下一页或上限 |
| KOOK | `page` / `page_size` | 100 | 1000 | 读取 `meta.page_total` |
| OpenIM | `pageNumber` / `showNumber` | 100 | 1000 | 直到返回数小于页大小或上限 |
| QQ 官方 | `cursor` / `limit` | 30 | 600 | 保持现状，补 `truncated` |
| 钉钉 | `nextToken` / `maxResults` | 100 | 1000 | 保持循环，补 `truncated` |
| OneBot | 一次返回 | — | 由协议端决定 | 保持现状 |
| 微信 iPad | 一次返回 | — | 由网关决定 | 保持现状 |

达到上限时返回 `truncated:true`，页面提示「仅显示前 N 位成员」。

**测试**

每个渠道用假平台构造多页响应，断言：合并顺序、去重、`truncated`、错误回退。

### 4.6 事件保留调度（P1-2）

**配置**

```json
"events": {
  "retentionDays": 30
}
```

- `0` 表示关闭自动清理。
- 默认 30 天；与设计稿 Q8 一致。

**调度**

- `serve` 启动时异步执行一次清理，之后每 6 小时一次，定时器 `unref()`。
- 只清理非保留类型；保留列表沿用 `pruneEvents` 默认值（消息生命周期、命令、连接状态）。
- 日志记录 `{deleted, before, retentionDays}`；失败只记日志，不影响服务。
- 首次上线建议先 dry-run（`pruneEvents` 返回计数）再启用删除；实现时提供 `--dry-run` 或日志先观察一轮。

**索引**

- 新增 `idx_event_log_retention ON event_log (tenant_id, received_at, event_type)`，避免全表扫描。
- 迁移使用 `CREATE INDEX IF NOT EXISTS`，可幂等执行。

**测试**

- 假时钟：写入新旧事件，断言只删除超期且非保留类型。
- `retentionDays:0` 不删除。
- 启动调度只注册一次，重复调用不叠加定时器。

### 4.7 KOOK 断线 resume（P1-3）

**设计**

- 客户端保留 `sessionId` 与 `lastSn`。
- 重连时若两者可用，网关 URL 追加 `resume=1&sn=<lastSn>&session_id=<sessionId>`。
- 收到 `s=6`（resume ack）后继续；收到 `s=5` 或握手失败则清空 session/sn，按全新连接重试。
- 新 HELLO 时重置 `lastSn=0`（现有逻辑）。
- 事件去重仍按 `sn <= lastSn`。

**测试**

- 假 WS：第一次连接收到事件，断开；第二次带 resume 参数；断言 URL 与事件不重复。
- resume 被拒：清空后重新 HELLO。

### 4.8 SSE 按事件类型刷新（P1-4）

客户端解析 `data.eventType`：

| 事件类型 | 动作 |
| --- | --- |
| `message.created/updated/deleted/read`、`message.merged` | 刷新当前会话 + 收件箱 |
| `command.status` | 刷新当前会话 |
| `connection.status` | 刷新账号/渠道 |
| 其他（未来的 reaction/成员/交互） | 只更新 cursor，不刷新 |

同时始终更新 `state.cursor`，保证断线续传。

**测试**

- 静态 UI 测试断言事件类型分支存在；
- 或抽出纯函数 `shouldRefreshForEvent(eventType)`，单测覆盖。

### 4.9 索引与查询（P2-2）

新增：

```sql
CREATE INDEX IF NOT EXISTS idx_messages_sender_lookup
  ON messages (tenant_id, conversation_id, direction, sender_id, received_at);
CREATE INDEX IF NOT EXISTS idx_event_log_retention
  ON event_log (tenant_id, received_at, event_type);
```

- 作为 schema v6 迁移加入；旧库启动时自动创建。
- 迁移测试：旧库 fixture 打开后索引存在、查询使用索引（可用 `EXPLAIN QUERY PLAN` 断言）。

### 4.10 @ 令牌稳定性（P2-3）

当前零宽标记（`​@名字​`）在编辑/粘贴后可能残留。分两步：

1. **本期**：发送前清理未匹配的标记；会话切换时清空 `pendingMentions`（已有）；补字符串构造单测。
2. **后续**：改用输入区内的结构化 chip（contenteditable + range），不再依赖不可见字符。

不在本期做 contenteditable，避免与现有 textarea 交互大改。

### 4.11 QQ 出站 @ 真机验证（P1-5）

- 现有 `<@openid>` 保留，但列入下一轮 QQ 真机验证清单：真实群里 @ 成员，确认是否通知/显示。
- 若平台不支持，则降级为文本并同步能力声明。
- 文档 `docs/channel-setup/qqbot.md` 增加验证步骤，不改当前矩阵状态，直到真机通过。

### 4.12 KOOK 混合文本（P2-5）

本期保持现状：提及必须走 KMarkdown，纯文本不强行合并，避免把 `*`/`_` 等 Markdown 语义带进原本的纯文本。后续若需要单条发送，先做 KMarkdown 特殊字符转义，再合并纯文本与提及。

### 4.13 撤回展示（P1-6）

2026-12-11 已实现：`listMessages` / `listConversationSummaries` 读取 `message.deleted` 事件并给消息补 `deletedAt`；Web 收件箱对被撤回气泡显示“该消息已撤回”占位，不展示原文、不提供引用入口，会话列表预览同步。原消息仍保留在 `messages` 表中，不删除。

---

## 5. 接口与配置变更

| 位置 | 变更 |
| --- | --- |
| `allbot.config.json` / example | 新增 `events.retentionDays`（默认 30，0 关闭） |
| OneBot 账号配置 | 新增可选 `httpActionStyle`（`path` / `body`），默认按版本 |
| `directory.list` 返回 | 新增可选 `truncated`、`message` |
| `store-sqlite` | 新增 schema v6（两个索引）；`pruneEvents` 增加调用方 |
| `server` | 目录接口增加缓存、single-flight、8 秒超时 |
| Web UI | 目录请求序号守卫；目录截断提示；SSE 按类型刷新 |
| KOOK client | resume 参数与失败回退 |

---

## 6. 分阶段实施

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| P0 | OneBot 格式分流、目录竞态、KOOK here、钉钉取证/降级 | 单测 + 真机（钉钉/QQ/KOOK 各一条） |
| P1 | 分页、事件保留、KOOK resume、SSE 过滤、QQ @ 真机 | 单测 + 假平台；事件保留 dry-run |
| P2 | 目录缓存/超时、索引、@ 令牌、渲染上限、文档同步 | 单测 + 大群手工验证 |

每个阶段独立提交；每阶段跑受影响测试与 `node --test --test-force-exit` 全量门。

---

## 7. 测试计划

- **OneBot**：v11 path、v12 body、`httpActionStyle` 覆盖；动作响应错误透传。
- **Web 目录**：竞态（两个响应乱序）、缓存命中、超时、`truncated`。
- **KOOK**：here/all 入站与出站、resume URL/ack/拒绝、事件 sn 去重。
- **钉钉**：有 nativeId / 只有昵称 / 无权限三种分支；取证前能力降级。
- **分页**：飞书、KOOK、OpenIM、QQ、钉钉各一组多页假平台。
- **事件保留**：保留类型不删、超期删除、`0` 关闭、调度幂等。
- **索引**：迁移后 `EXPLAIN QUERY PLAN` 使用新索引。
- **SSE**：各类事件刷新/不刷新分支。
- **文档**：`channel-task-progress.test.mjs` 与事实源一致；KOOK 测试数统一为 35。

---

## 8. 风险与回滚

| 风险 | 处理 |
| --- | --- |
| v12 实现只接受路径格式 | 配置 `httpActionStyle:'path'`；文档注明 |
| 钉钉 at 语法取证失败 | 能力降级为 `false`，保留文本 @，页面提示 |
| 事件清理误删排障数据 | 默认 30 天、保留列表、先 dry-run、日志计数 |
| 目录缓存过期 | TTL 5 分钟；成员变更可接受短时滞后 |
| KOOK resume 被拒 | 清空 session/sn，重新 HELLO，不阻塞重连 |
| 索引迁移失败 | `IF NOT EXISTS` 幂等；迁移失败不阻塞启动，记录日志 |

---

## 9. 未决问题（需取证或用户决定）

1. 钉钉企业内部机器人 `sampleMarkdown` / `sampleText` 的真实 @ 语法与权限要求。
2. QQ 官方群文本出站 `<@openid>` 是否触发真实 @ 通知。
3. KOOK `(met)here(met)` 官方语法确认（现有解析按此实现）。
4. 事件保留默认 30 天是否符合实际事件量；若不合适，调 `events.retentionDays`。
5. 大群目录上限 1000 是否足够；不足时提高上限或改为服务端搜索。

---

## 10. 非目标（重申）

- 不新增 Discord / Telegram / Slack / LINE / Matrix / Satori。
- 不做事件可视化 UI 与桌面通知。
- 不做多租户、团队或成员权限。
- 不引入第三方 SDK。
