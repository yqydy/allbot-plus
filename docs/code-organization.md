# AllBot 代码组织与模块边界规范

> 状态：当前代码组织规范  
> 日期：2026-11-13  
> 适用范围：仓库根目录及 `packages/` 全部实现  
> 强制摘要：[AGENTS.md](../AGENTS.md)；系统设计：[architecture.md](architecture.md)；消息契约：[AMS v1](ams-v1-protocol.md)

本文规定源码放置、模块职责和依赖方向。`AGENTS.md` 的九条纪律优先适用，尤其是：不加运行时依赖；provider 只做翻译；每个 provider 有无凭据假平台测试；messageId 必填；验证等级写入台账。

当前产品是**一个部署、一个实例所有者**。首次初始化创建真实 `ownerUserId`，不使用 `default` 身份，不提供普通注册。未来出现多用户需求时另立架构与迁移，不在当前代码预埋开关。

## 1. 组织原则

1. 一个业务规则只有一个实现位置；Web、CLI 和未来入口复用同一用例。
2. 包按架构职责划分，包内按业务能力组织；不按“哪里方便”放文件。
3. 一个接入协议一个 provider 目录；多个账号只增加 connection/config，不复制源码。
4. 多个平台共用同一上游协议时可以共包，例如 catbus；真正的平台差异放 mapper 或配置表。
5. provider、数据库、HTTP 和页面之间通过明确接口转换，不互相读取内部文件。
6. 先在现有包内拆清职责；只有独立契约、依赖或运行生命周期确实不同，才新增包。
7. 不一次性移动全部代码。每次迁移保留兼容入口并通过相关回归。
8. 文件拆分不能破坏事务、幂等、去重、unknown 状态和渠道确认时序。
9. 不增加运行时依赖；如确实需要，先写理由、影响范围和替代方案并讨论。
10. **复用优先**：先搜索官方 API/SDK、维护中的开源项目和公开实现，再决定自研；采用项与许可证、URL、版本登记到 [reuse-registry.md](reuse-registry.md)。

## 2. 推荐目录

目录分为“现有必须维护”和“需要对应功能时才创建”。禁止为了看起来完整建立空包。

```text
news/
├── AGENTS.md
├── README.md
├── package.json
├── pnpm-workspace.yaml
├── allbot.config.example.json
├── allbot.config.json                 # 本机秘密配置，不入库
├── packages/
│   ├── core/                          # AMS、Hub、消息规则、调度规则
│   ├── shared/                        # 存量共用模块；禁止继续无边界扩张
│   ├── planned/                       # planned / unavailable 静态登记
│   ├── auth/                          # bootstrap、登录、密码、session
│   ├── store-sqlite/                  # SQLite、迁移、repository、事务
│   ├── server/                        # HTTP、SSE、认证中间件、静态页面
│   ├── cli/                           # 命令解析和终端输出
│   ├── provider-onebot/
│   ├── provider-qqbot/
│   ├── provider-feishu/
│   ├── provider-dingtalk/
│   ├── provider-wecom-aibot/
│   ├── provider-catbus/
│   ├── provider-douyin/
│   ├── provider-bilibili/
│   ├── provider-weibo/
│   └── provider-.../
├── docs/
├── scripts/
├── data/
├── assets/
├── output/
├── logs/
└── temp/
```

后续对应功能进入开发时，允许增加：

```text
packages/
├── contracts/                        # 内部值对象和窄端口；两个以上消费者时提取
├── application/                      # 收件箱、发送、账号连接等业务用例
├── media/                            # 媒体生命周期与字节存储协调
├── runtime/                          # 配置、依赖装配、启动与停止
├── web/                              # 独立前端源码；是否使用构建工具另行讨论
└── connector/                        # 仅跨机器接入确有需求时创建
```

维持 `packages/*` workspace，不并行建立 `apps/`、`services/`、`libs/` 等同义目录。新增顶层目录必须同步更新 `AGENTS.md`。

## 3. 依赖方向

静态导入方向建议为：

```text
cli ────────► runtime / application
server ─────► application / auth / AMS wire mapper
application ► core / auth / media ports
core ───────► AMS / contracts
store-sqlite ► contracts（实现持久化端口）
provider-* ─► AMS / provider contract
runtime ────► 具体 store / server / provider / worker
web ────────► HTTP JSON + SSE（不导入后端源码）
connector ──► connector wire contract / provider（不访问中心数据库）
```

### 3.1 依赖白名单

| 模块 | 允许 | 禁止 |
|---|---|---|
| `core` | Node 内置模块、AMS、注入的窄端口 | `server`、具体 SQLite、具体 provider、浏览器代码 |
| `provider-*` | Node 内置模块、core/AMS 公共入口、具名平台算法 | SQL、用户认证、Web 路由、独立业务重试队列 |
| `auth` | Node 内置 crypto、注入的 auth store、clock、mailer | HTTP req/res、具体 SQLite 驱动、普通注册开关 |
| `application` | core/auth/media 公共接口、窄 repository | HTTP、具体 provider、具体 SQLite、页面状态 |
| `store-sqlite` | Node `node:sqlite`、契约和值转换 | HTTP 状态码、平台 API、页面规则 |
| `server` | auth/application 公共服务、HTTP/SSE 工具 | SQL、具体 provider、发送状态机和重试判断 |
| `runtime` | 所有具体模块的公共工厂 | 页面业务、重复实现领域规则 |
| `cli` | runtime/application、参数与格式化工具 | 拼业务 SQL、另写一套发送逻辑 |
| `web` | 浏览器 API client 与浏览器可用 schema | Node 模块、SQLite、provider、平台密钥 |
| `connector` | connector 协议、provider、本地持久化端口 | 中心数据库、中心 auth store、server 内部文件 |

当前包尚未全部提取时，可以继续通过 `../other/index.js` 使用稳定公共入口；禁止跨包导入 `../other/src/...`。

### 3.2 复用与第三方来源

开发新渠道或新集成前，按以下顺序评估：

1. 官方 API / 官方 SDK / 官方示例；
2. 维护中的开源项目或外部工具（优先通过依赖或进程外调用，不直接复制源码）；
3. 仅设计参考（AGPL/GPL/自定义/无许可项目只能走这条）；
4. 最后才自研。

采用任何外部项目时，在 [reuse-registry.md](reuse-registry.md) 登记：名称、URL、许可证、版本/提交、复用方式、使用位置和核对日期。决定自研时，在同一文件的「自研 / 待复用评估」表写明搜索范围和拒绝复用的原因。新增运行时依赖仍适用第 1 节第 9 条，不得因为「复用」跳过依赖审查。

## 4. 公共入口与包内结构

典型包：

```text
packages/<module>/
├── package.json                       # 需要独立包元数据时创建
├── index.js                           # 稳定公共导出
├── src/
│   ├── <业务模块>/
│   │   ├── service.js
│   │   ├── policy.js                 # 仅有独立纯规则时创建
│   │   └── mapper.js                 # 边界转换
│   └── errors.js
└── tests/
    ├── unit/
    ├── integration/
    ├── contract/
    ├── fixtures/
    └── fake-*.mjs
```

小包不强制创建所有目录。已有根级 `index.js` 保留兼容导出，业务增长后逐步移入 `src/`。`index.js` 以导出为主，不继续堆积所有实现。

构造函数不得在 import 时打开端口、连接真实平台、启动 timer 或读取真实配置。使用明确的 `start()`、`stop()`、`close()` / `dispose()` 生命周期；clock、logger、随机源、fetch/WebSocket 和 AbortSignal 按需注入。

## 5. 渠道 Provider 规范

### 5.1 一个目录如何划分

```text
provider-onebot/
├── index.js
├── src/
│   ├── client.js
│   ├── inbound-mapper.js
│   ├── outbound-mapper.js
│   ├── capabilities.js
│   ├── resources.js                # 确有媒体资源能力时创建
│   └── errors.js
└── tests/
    ├── provider-onebot.test.mjs
    ├── fake-websocket.mjs
    └── fixtures/
```

同一个平台的不同接入协议可以分包，例如 `provider-onebot` 与 `provider-qqbot`。共用同一 CLI/协议的多个平台可以共包，例如：

```text
provider-catbus/src/
├── client.js
├── provider.js
└── platforms/                       # 有实际行为差异才创建文件
    ├── xianyu.js
    ├── taobao.js
    └── ...
```

只有平台 ID、标签或能力表不同，优先使用配置表，不复制文件。不同账号通过 connection/config 实例化，不创建 `provider-qq-user-a` 之类目录。

### 5.2 Provider 职责

provider 负责：

- 平台认证、token 刷新、连接、心跳和源端重连；
- 平台报文与 AMS 的双向映射；
- 真实能力声明、回复窗口和平台限制；
- 平台错误解析、`retryable` / `outcomeKnown` / `retryAfterMs` 等事实；
- 平台原生媒体获取、上传和资源引用。

provider 不负责：

- 去重、业务重试调度、会话串行、路由和 Outbox；
- 所有者初始化、session、HTTP 产品 API；
- SQLite 业务表和收件箱投影；
- AI/规则回复、跨平台联系人合并。

所有 provider 遵守 `AGENTS.md` 九条纪律。新增 provider 先写假平台与 conformance，再写实现；无凭据、断网运行全量测试必须通过。

## 6. AMS、能力与媒体

AMS v1 是统一消息事实源。平台字段只能在 provider mapper 内出现；页面、CLI 和存储使用 AMS 或明确投影。

- 入站未知段转换为 `unsupported`，不使整条消息丢失。
- 出站未知段严格拒绝；降级必须由显式 fallback policy 控制并记录 transformation。
- `message.text` 是确定性摘要，不是富媒体事实源。
- 接收、资源可获取、浏览器可预览、发送分别声明；不能因“平台支持图片”一次性宣称四项均支持。
- 页面按能力展示控件；服务端提交和 worker 真正执行前都要重新校验。

媒体职责逐步归入独立 `media` 模块。provider 负责平台资源操作；media 负责受控引用、生命周期、缓存和字节存储端口；server 负责授权后的 HTTP 流；Web 负责浏览器渲染。

禁止：

- 浏览器直接请求带平台凭据的秘密 URL；
- 把任意 URL / 文件路径作为服务端下载目标；
- 在 SQLite 中保存大段 base64 字节；
- 默默丢弃媒体后仍报告完整发送成功；
- 用随机文件名替代访问授权。

## 7. Application 与 Server

业务用例逐步从 `server/src/inbox.js` 提取到 `application`：

```text
application/src/
├── connections/                    # 账号绑定、解绑、有效能力
├── inbox/                          # 会话列表、时间线、未读
├── commands/                       # 提交发送、状态、取消
├── media/                          # 上传/下载授权与用例组合
└── authorization/                  # owner principal 与资源规则
```

发送用例只实现一次：验证 owner session → 检查目标 connection/conversation → 检查媒体引用 → 能力预检 → 接受幂等发送意图。Web、CLI 和未来入口都调用它。

server 只做：解析请求、认证/CSRF、调用用例、序列化结果、SSE 和静态资源。路由中禁止拼业务 SQL、直接调用 provider 或决定重试。

建议内部结构：

```text
server/src/
├── create-server.js
├── middleware/
├── routes/
├── serializers/
└── transports/
    ├── http.js
    ├── sse.js
    └── static.js
```

当前 `server/public` 可以继续维护。只有确实需要独立前端源码/构建时才创建 `packages/web`，且新增依赖必须按 AGENTS 先说明理由。

## 8. Store 与事务

`store-sqlite/index.js` 逐步按 repository 拆分：

```text
store-sqlite/src/
├── open-store.js
├── database.js
├── transaction.js
├── migrate.js
├── migrations/
└── repositories/
    ├── identity.js
    ├── sessions.js
    ├── connections.js
    ├── messages.js
    ├── events.js
    ├── media.js
    └── commands-outbox.js
```

拆文件不能拆散事务。至少提供以下复合原子操作：

- `recordInbound`：消息、媒体引用、event 和处理状态；
- `acceptSendIntent`：Command、Outbox 和 pending 消息投影；
- `finishAttempt`：带执行代次条件的状态、平台消息引用和结果事件。

可靠性不变量：

1. 幂等比较覆盖 action、target 和 payload；不能只 hash 内容。
2. 同键同意图返回原命令，同键不同意图冲突。
3. `sending` 租约过期不能直接证明未发送；缺乏原生幂等或对账时进入 `unknown`。
4. 旧 worker 不能覆盖新执行者结果，使用租约 token / generation 条件更新。
5. 平台结果成功后补充 nativeMessageId；不能把 commandId 冒充平台消息 ID。

## 9. 单用户身份规范

- 一个部署只有一个实例所有者。
- bootstrap 通过受控本地命令或一次性秘密执行；原子生成真实 `ownerUserId` 与 initialized 状态。
- 初始化完成后没有普通注册 API/页面，只保留登录、验证、改密、找回和 session 管理。
- 不使用 `default` 用户/租户，不允许缺失身份自动回退。
- 所有受保护 API 使用经过验证的 owner session；connector token 只绑定具体 connection。
- 旧哨兵身份通过版本化数据库迁移一次性重写；迁移要有 fixture、幂等、失败恢复和完整性测试。
- 未来若需要多用户，重新设计并迁移；不通过隐藏开关启用。

## 10. Runtime、CLI 与 Connector

runtime 负责读取配置、创建 store/providers/Hub/worker/server，并定义启动和关闭顺序。CLI 只解析参数、选择 runtime 模式并展示结果，不再分别拼装另一套系统。

同机个人使用不强制 connector。账号控制渠道需要在另一台机器运行时再创建 connector，内部按 bootstrap、transport、session、spool、driver-registry、credential-store 组织；它不能访问中心 SQLite。

## 11. 文件与产物归属

| 内容 | 位置 | 入库 |
|---|---|---|
| 业务源码 | 对应 `packages/<module>/` | 是 |
| 包内测试、假平台、小 fixture | 对应包 `tests/` | 是，必须脱敏 |
| 跨包共享 fixture | `data/<主题>/` | 是，必须脱敏 |
| 项目规范、ADR、runbook | `docs/` | 是 |
| 构建/迁移/边界检查脚本 | `scripts/` | 是 |
| 可再分发的第三方运行时 | `vendor/<name>/`（含许可说明） | 是；运行态 `data/`、`log/` 不入库 |
| 根运行配置样例 | `allbot.config.example.json` | 是，无秘密 |
| 本机真实配置、凭据 | ignore 文件或受控凭据存储 | 否 |
| SQLite、媒体、spool、导出 | 配置的数据目录；当前文件名全部 ignore | 否 |
| 测试报告、截图、真机证据 | `output/<类别>/<批次>/` | 默认忽略；证据脱敏归档 |
| 日志 | `logs/` | 否 |
| 可丢弃中间文件 | `temp/` | 否，不得存唯一副本 |

## 12. 命名、检查与测试

- 普通目录/文件使用小写英文 kebab-case；代码标识符英文，注释和文档中文。
- 名称表达业务含义，避免 `common2.js`、`utils-new.js`、`manager-final.js`。
- 超过约 400 行的非生成业务文件检查职责是否混合；不机械按行数切碎。
- 生成文件记录来源和生成命令，不手工修改生成物。
- 后续增加依赖边界检查：循环依赖、跨包 `src` 深导入、server 直接依赖具体 store/provider、浏览器导入 Node、schema 重复定义和 import 启动副作用。

测试仍放在被测包内：

- unit：纯规则；
- contract：provider、AMS、repository 端口；
- integration：本地 SQLite / HTTP / SSE；
- E2E：入口包的真进程本地链路；
- L4：真实账号证据，更新验证台账。

提交前运行受影响测试与 `node --test --test-force-exit`。测试总数不是唯一目标；重点验证身份迁移、账号隔离、原账号回复、幂等、原子入队、unknown、附件权限、SSE 恢复、数据库升级和真实渠道行为。

## 13. 渐进迁移顺序

1. 固化当前工作区的代码和 449 条测试快照。
2. 完成真实 owner bootstrap 与旧哨兵身份迁移。
3. 修复幂等范围、发送投影原子性和租约过期重复发送风险。
4. 拆 `store-sqlite` 内部文件，保持公开 `openStore` 入口和 schema 行为。
5. 提取 application 发送/收件箱用例，Web 与 CLI 复用。
6. 提取 runtime，集中依赖装配和关闭顺序。
7. 整理 server 路由和媒体职责。
8. 按实际需要再建设独立 Web 包或远端 connector。

每批迁移与行为修复分开记录；保留公共兼容入口，避免同时移动全仓并修改协议语义。

## 14. 完成检查

- [ ] 渠道变化主要落在自身 provider；新增账号只新增 connection/config。
- [ ] Web、CLI 共用同一个发送用例。
- [ ] server 测试可注入假用例，不需要真实平台。
- [ ] core 使用假 store/sender 可测试，store 测试不调用平台网络。
- [ ] provider 测试无凭据、断网可跑，并通过 conformance。
- [ ] 没有跨包私有目录导入或循环依赖。
- [ ] 没有 `default` 身份和无身份回退。
- [ ] Command / Outbox / pending 投影原子提交。
- [ ] unknown 不被普通重试重新发送。
- [ ] 相关 README、矩阵、AMS 映射、验证台账与当前状态已同步。
