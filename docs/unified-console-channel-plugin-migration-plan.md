# 统一控制台渠道接入插件化改动清单与并行迁移计划

> 日期：2026-12-16（Asia/Shanghai）
> 工作分支：`feat/channel-plugin-layers`（AllBot 仓库 worktree：`F:\work\wechat\project\unified-console-plugin-layers`）
> 设计文档：[架构设计](./unified-console-channel-plugin-architecture.md)、[日志层与存储设计](./unified-console-channel-plugin-log-storage.md)
> 说明：本文件是 Lead 的任务拆分与并行执行依据；子智能体按任务卡写范围施工，互不越界。

---

## 1. 改动清单（按模块）

| 模块/文件 | 变更类型 | 内容 | 写范围所有者 |
| --- | --- | --- | --- |
| `packages/contracts/index.js`（新） | 新增 | `PLUGIN_API_VERSION`、`LOG_API_VERSION`、`ACCESS_TYPES`、`defineAccessDeclaration`、`normalizeAccessDeclaration`、`resolveAccessType` 等公共契约（零依赖） | WP-contracts-access |
| `packages/contracts/tests/*.test.mjs`（新） | 新增 | 契约校验、默认 custom、resolve 校验/异常 | WP-contracts-access |
| `packages/access/index.js`（新） | 新增 | 导出 registry / pipeline / 适配器 | WP-contracts-access |
| `packages/access/src/registry.js`（新） | 新增 | 按 type 单例注册、bindPlugin/detachPlugin、默认注册表 | WP-contracts-access |
| `packages/access/src/adapters/{http,webhook,generic}.js`（新） | 新增 | 共享适配器（pass-through + 共享实例/计数/attach） | WP-contracts-access |
| `packages/access/src/pipeline.js`（新） | 新增 | 同步 `runIngress`：resolve →（RPA 跳过）适配器 → 日志 → 返回 | WP-contracts-access |
| `packages/access/tests/*.test.mjs`（新） | 新增 | 共享适配器、插件只依赖 contracts、RPA 跳过、适配器扩展 | WP-contracts-access |
| `packages/message-log/index.js`（新） | 新增 | 统一日志工厂/接口、`buildMessageLogEntry`、`sanitizeLogEntry`、`createMessageLogFromConfig` | WP-message-log |
| `packages/message-log/src/{sqlite,postgres,memory,pg-wire,sanitize,entry,config}.js`（新） | 新增 | SQLite/PG/memory 后端、零依赖 PG 线协议、脱敏、字段提取、配置解析 | WP-message-log |
| `packages/message-log/tests/*.test.mjs`（新） | 新增 | 契约测试（memory/sqlite/PG 同一套）、脱敏、PG 真实实例 | WP-message-log |
| `packages/provider-*/index.js`（21 个 provider 包 + planned） | 修改 | `defineProvider` spec 增加 `access` 声明；模式可变者提供 `resolve`（feishu/qqbot/wechat_selkies/等）；不改传输与消息映射逻辑 | WP-provider-plugins |
| `packages/provider-*/tests/*`（必要时新增 access 声明测试） | 修改/新增 | 断言真实渠道 access 声明；不改原有断言迁就实现 | WP-provider-plugins |
| `packages/core/index.js` | 修改 | `defineProvider` 归一化 access；`createHub` 接收 messageLog/accessRegistry/strictLog，默认 memory + 默认适配器；register/unregister 绑定/解绑；ingest 先走 pipeline；stats/channels 增量字段；出站日志增强（hub.send） | WP-core-integration |
| `packages/core/outbox-worker.js` | 修改 | 可选 `messageLog`：成功/失败/unknown 均经同一接口记录出站日志（fail-open，不影响发送语义） | WP-fix-retention-outbox |
| `packages/core/tests/*`（新增/回归） | 新增/修改 | 主链路集成、RPA 跳过、日志双路径、协议兼容回归 | WP-core-integration / WP-acceptance-tests |
| `packages/cli/index.js` | 修改 | `assemble` 接受 messageLog；`serve`/`listen` 初始化/关闭日志；`createMessageLogFromConfig`；短命令使用默认 memory | WP-core-integration |
| `allbot.config.example.json` | 修改 | 新增 `messageLog` 示例（无密钥） | WP-core-integration |
| `packages/core/tests/channel-plugin-layers.test.mjs`（新） | 新增 | 验收 a/e/g 及 d 集成；使用真实 provider 工厂与 fake rpa 插件 | WP-acceptance-tests |
| `packages/access/tests/*` / `packages/message-log/tests/*` | 新增 | b/c/d/f 验收（与各自模块测试合并/补充） | WP-contracts-access / WP-message-log / WP-acceptance-tests |
| `docs/unified-console-channel-plugin-*.md`（项目内） | 新增/同步 | 由 Lead 文档同步进 worktree `docs/`，随提交 | WP-docs-sync-commit |
| 工作区证据：`F:\work\wechat\logs\...`、`output/test-reports/...`、`output/artifacts/...` | 新增 | 测试日志、报告、真机证据（不得含真实凭据/真实数据） | 各执行子智能体 + Lead 汇总 |

**禁止改动**：`packages/core/ams.js`（现有消息类型规范化/AMS 校验）、`packages/store-sqlite` 现有表与业务语义、`unified-console/ui/**`、`unified-console/langbot-kit/**`、`unified-console/adapter/**`（除非真机测试发现兼容性问题，需先报告 Lead 决定）、`project/unified-console-app` 旧 worktree、`F:\work\news` 主工作区、真实 runtime/凭据/数据库。不新增 npm 运行时依赖。

---

## 2. 并行工作包与依赖

```text
Wave 1（可并行，写范围互斥）
  WP-contracts-access   新包 packages/contracts + packages/access + 自身测试
  WP-message-log        新包 packages/message-log + 自身测试（含真实 PG）
  WP-provider-plugins   仅修改 packages/provider-*/index.js（access 声明）+ 可选 provider 测试
  WP-baseline           只读基线测试 + 证据（不改源码）
Wave 2（依赖 Wave 1 的 contracts/access/message-log/provider 声明）
  WP-core-integration   packages/core/index.js + packages/cli/index.js + config example
  WP-acceptance-tests   packages/core/tests/channel-plugin-layers.test.mjs 等（依赖 core 集成；可与集成同一轮后半并行）
Wave 3（依赖 Wave 2）
  WP-real-e2e           真机/本地全栈验证（隔离 runtime、真实进程、HTTP 入站、SQLite+PG 日志）
  WP-review-verify      独立评审 + 全量测试复跑 + 验收矩阵
Wave 4
  WP-docs-sync-commit   文档同步进 worktree docs/ 并提交明确文件
  Lead final-report     汇总命令/结果/未决项
```

**依赖细节**：WP-provider-plugins 只需 access 字段数据形态（见架构设计 §3.1/§5），不 import `packages/access`；即使 contracts 尚未落地也可先写声明，测试在 Wave 1 末尾统一验证。WP-core-integration 必须等 contracts/access/message-log/provider 四个产物就绪后再改 core/cli。WP-acceptance-tests 在 core 集成完成后写并跑；若与 core 集成并行，先写测试但等待接口就绪后执行。

---

## 3. 任务卡（可直接分派）

### WP-contracts-access

- **目标**：实现 `packages/contracts` 与 `packages/access`（公共契约、适配器注册表、HTTP/Webhook/通用共享适配器、同步入站 pipeline、RPA 跳过），自带测试。
- **写范围**：仅 `packages/contracts/**`、`packages/access/**`。不得改其他包，不提交 git。
- **必须实现的接口**：见架构设计 §3、§4（常量/函数签名/返回结构/错误 problem 名必须一致）。
- **验收（DoD）**：
  1. `node --test --test-force-exit packages/contracts/tests/*.test.mjs packages/access/tests/*.test.mjs` 全绿（PowerShell 下先 `Set-Location` worktree）。
  2. 测试证明：两个声明 `http` 的插件共享同一个适配器实例（`registry.get('http') === registry.get('http')`、attach 记录两个插件、adaptInbound 调用计数递增）；两个 `webhook` 同理。
  3. 测试证明：声明 `rpa` 的插件 `runIngress` 不调用适配器（adapterCalls 不变）、仍调用 log.record（记录 accessType=rpa, viaAdapter=false），返回 draft 原样。
  4. 测试证明：通过公共契约接入的测试插件不 import 具体适配器（模块静态检查或源码扫描）。
  5. 未知 access 类型报错/返回 `NO_ACCESS_ADAPTER`；resolve 抛错返回 `ACCESS_ERROR`；日志失败默认不阻塞且 `logFailures` 增加，strictLog 返回 `LOG_ERROR`。
  6. 零第三方依赖；中文注释/文档、英文标识符。
- **证据**：把测试命令与完整输出写入 `F:\work\wechat\logs\channel-plugin-contracts-access-2026-12-16.log`，并在最终消息给出通过数/失败数、文件清单。

### WP-message-log

- **目标**：实现 `packages/message-log` 统一日志接口 + SQLite/PG/memory 后端 + 脱敏 + 配置解析 + 契约测试（含真实 PG）。
- **写范围**：仅 `packages/message-log/**`。不改其他包，不提交 git。
- **必须实现的接口与字段**：见日志设计文档 §2–§4（字段/表结构/返回语义/错误码/环境变量必须一致）。
- **PG 真实实例**：
  - 可通过 `project/unified-console-app/unified-console/langbot-kit/.venv/Lib/site-packages/pgserver/pginstall/bin` 使用 `initdb.exe`/`pg_ctl.exe`/`createdb.exe`（只读复用；不要改旧 worktree 文件），数据目录放 `F:\work\wechat\temp\pg-log-test`（可用 `pg_ctl -D ... -o "-p <port> -h 127.0.0.1" start`），trust 认证，避免占用 55433；测试结束只停自己起的实例。
  - 测试通过 `ALLBOT_TEST_PG_URL` 运行 PG 契约；未设置时明确 skip 并以可识别方式输出（但最终交付必须附真实 PG 通过证据）。
- **验收（DoD）**：
  1. `node --test --test-force-exit packages/message-log/tests/*.test.mjs`：memory + sqlite + 真实 PG 的同一套契约测试全部通过（记录 provider 契约条数；PG skip 不算通过，必须有真实 PG 运行输出）。
  2. 覆盖日志设计文档 §6 的 10 项契约及脱敏断言。
  3. PG 线协议至少支持 trust/trust 免密（嵌入 PG）以及 cleartext/md5/SCRAM-SHA-256 中至少密码认证路径；不得新增 npm 依赖；连接失败不泄密。
  4. 记录 PG 启动/停止命令、端口、退出码、最终查询证据到报告。
- **证据**：日志写 `F:\work\wechat\logs\channel-plugin-message-log-2026-12-16.log`，PG 证据写 `F:\work\wechat\output\artifacts\20261216-channel-plugin-log\pg-evidence.txt`（可放脱敏后的测试输出）。最终消息给出通过数、PG 版本/端口、文件清单。

### WP-provider-plugins

- **目标**：把现有渠道 provider 迁移为声明式插件（每个 defineProvider spec 增加 `access`），按架构设计 §5 映射表；模式可变的用 `resolve`；不改平台协议/消息映射/出站。
- **写范围**：仅 `packages/provider-*/index.js`（以及如需表达 access resolve 可在同包加的小文件/测试），不改 core/cli/contracts/access/message-log。不提交 git。
- **必须覆盖的 provider**：`provider-bilibili`, `provider-catbus`（4 个渠道 `xianyu`/`taobao`/`xhs`/`jd`，按各自入站实际；catbus 是外部 CLI → `cli`；`douyin` 已独立为 `provider-douyin`，不在 catbus 工厂内）, `provider-dingtalk`, `provider-douyin`, `provider-feishu`, `provider-http`, `provider-kook`, `provider-onebot`, `provider-openim`, `provider-qqbot`, `provider-taobao-merchant`, `provider-wechat-ipad`, `provider-wechat-selkies`, `provider-wecom`, `provider-wecom-aibot`, `provider-wecom-kf`, `provider-weibo`, `provider-weibo-web`, `packages/planned/index.js`（可选 custom 默认）。
- **映射要求**：
  - `wechat_selkies`：`type:'http'`, `capabilities:['http','rpa']`, `resolve({accountId})` 按账号配置与运行环境判断（`inboundMode==='ui'` 或 `enableExport===false` → `'rpa'`，否则 `'http'`）；无法读取时为 `'http'`。不能新建 RPA 渠道。
  - `feishu`：默认 ws/长连接 → `websocket`，`capabilities:['websocket','webhook']`，账号 `mode==='webhook'` 时 resolve 返回 `'webhook'`；按现有模式规则。
  - `qqbot`：`capabilities:['websocket','webhook']`，`account.transport==='webhook'` → `'webhook'`，否则 `'websocket'`。
  - `openim`：`webhook`（有可选发轮询，但主入口 webhook；capabilities 可仅 `['webhook']`）。
  - `http`（通用渠道）：`webhook`（本机 HTTP 回调入口）。
  - `wecom`、`wecom_kf`：`webhook`。
  - `onebot`：`websocket`；`dingtalk`、`kook`、`wecom_aibot`、`weibo`、`wechat_ipad`：`websocket`；`weibo_web`、`taobao_merchant`：`http`；`douyin`：`sdk`；`bilibili`：`cli`；`catbus` 注册的各渠道：`cli`。
  - 声明可直接写对象字面量或调用 `defineAccessDeclaration`（建议 import `../contracts/index.js`；只能依赖公共契约）。
- **回归**：运行所有受影响 provider 测试与 `npm test` 中相关部分，不能改旧断言迁就实现；如 provider 对象快照测试因新增 `access` 字段失败，只允许做**接受新增字段**的最小兼容更新，并在报告中说明。
- **证据**：日志 `F:\work\wechat\logs\channel-plugin-provider-access-2026-12-16.log`，最终消息给出各 provider access 映射表与测试结果。

### WP-core-integration

- **目标**：按架构设计 §6 修改 `packages/core/index.js`、`packages/cli/index.js`、`allbot.config.example.json`，接通 pipeline + 日志层 + RPA 跳过 + 默认 memory + 配置切换 + 启动/关闭初始化。
- **写范围**：`packages/core/index.js`、`packages/cli/index.js`、`allbot.config.example.json`（如需更新文档只在最终消息说明，不改 docs 与 unified-console）。不提交 git。依赖 Wave 1 产物就绪。
- **验收（DoD）**：
  1. `defineProvider` 保留旧行为并归一化 access；`createHub` 新参数生效；默认 memory 日志 + 默认适配器注册表；`hub.register` 绑定适配器、`unregister/replace` 解绑；RPA 跳过适配器；入站先日志后 normalizeInbound；`stats()`/`channels()` 增量字段正确。
  2. `cli serve/listen` 启动前 `await messageLog.init()`，退出/错误路径 `await messageLog.close()`；默认 SQLite 路径=dbPath；环境变量覆盖与 backend=postgres 生效；PG 启动失败明确报错不降级。
  3. `hub.ingest` 仍同步、`provider-http` 测试与既有 `npm test` 全量不回归（至少受影响包 + core/cli 全通过；全量由验收/评审复跑）。
  4. 不改 `packages/core/ams.js`；不改现有 store 业务表；不改 `unified-console/`。
- **证据**：日志 `F:\work\wechat\logs\channel-plugin-core-integration-2026-12-16.log`，最终消息给出修改点与命令结果。

### WP-acceptance-tests

- **目标**：补齐自动化验收 a–g 的集成/回归测试并执行，产出映射表与证据。
- **写范围**：新增/修改测试文件：`packages/core/tests/channel-plugin-layers.test.mjs`、必要时 `packages/access/tests/acceptance*.test.mjs`、`packages/message-log/tests/*`（若需补测试，避免与原 owner 未完成冲突时先等待/只加不改）。不提交 git。
- **要求**：
  - a：真实 provider 工厂（如 `createHttpProviders` + `createWecomProviders`/`createOnebotProviders` 等）注册为插件后，通过 ingress 发正常消息仍进入现有 core/store/emit；断言 access 已声明。
  - b：多个同类型插件共享同一适配器实例（HTTP/Webhook 各至少两个真实或 fake 插件）。
  - c：插件只依赖公共契约、不依赖具体适配器实现（源码静态扫描 + 用替换适配器实现的注入测试通过）。
  - d：RPA 插件（fake rpa + `wechat_selkies` UI 模式 resolve 测试）跳过②、日志层 1 条、进入④ normalizeInbound 与 Hub emit。
  - e：普通路径与 RPA 路径都写入日志（SQLite 或 memory 查询断言 viaAdapter/accessType；最好实际 SQLite）。
  - f：引用/驱动 message-log 的 SQLite + 真实 PG 契约测试（最终验收需真实 PG 输出）。
  - g：运行 `npm test` 全量 AllBot + 控制台离线核心测试/渠道测试（见 §4 命令），确认消息模型、AMS、对外协议字段无变化；断言 normalizeInbound 输出关键字段与既有 golden 例子不变。
- **证据**：日志 `F:\work\wechat\logs\channel-plugin-acceptance-tests-2026-12-16.log`；报告 `F:\work\wechat\output\test-reports\20261216-channel-plugin\acceptance.json`（可附 md）；最终消息给出 a–g 逐项通过证据（测试名/命令/通过数/失败数）。

### WP-real-e2e

- **目标**：真机/本地全栈端到端验证（真实进程、真实端口、真实数据库，不使用模拟管道）：证明渠道入站消息经实际服务正常处理，并在 SQLite 与 PostgreSQL 日志中可查；尽量覆盖统一控制台 UI/适配层（若依赖允许）。
- **写范围**：仅在工作区 `F:\work\wechat\output\`、`logs\`、`temp\` 写证据；可临时写启动脚本到 `temp/` 或复用 worktree `scripts/`（不要提交新脚本到源码；若必须新增脚本先报告 Lead）。不修改业务源码（发现缺陷把复现、日志、修复建议报告给 Lead，由对应子智能体修）。不提交 git。
- **环境要求**：
  - 使用隔离 runtime（如 `F:\work\wechat\temp\e2e-runtime-<ts>` 或 worktree 下被 gitignore 的临时目录），**不要**使用旧真实 runtime/真实渠道凭据，不要连接真实外部渠道账号。
  - 配置一个隔离 `http` 渠道（127.0.0.1 随机/高位端口，固定 token 占位符如 `test-token-example`，账号 id 占位符 `account_a`），启动 AllBot `serve`（新 worktree代码）在隔离端口（如 18787，避免 8787/8788 冲突）与隔离 DB；用真实 HTTP POST 发入站消息到该渠道，验证：
    1. AllBot 健康 API 返回正常、消息进入 SQLite 业务表/API 可见（使用占位符消息数据）。
    2. 日志表 `message_logs` 有对应入站记录（viaAdapter=true, accessType=webhook, channelId=http），经过真实 pipeline（非 memory）。
    3. 切换 `ALLBOT_LOG_BACKEND=postgres` + 本地嵌入 PG（临时目录/端口）重启，同样消息流写入 PG `message_logs` 并可查询（证明同一接口切换、真实 PG）。
    4. RPA 路径：用真实进程内插件（测试用插件工厂通过一个临时 Node 脚本注册 `rpa` 插件并启动 AllBot Hub/或直接运行仓库内现有 `wechat_selkies` UI 模式无真实账号？优先用可运行的 fake HTTP 插件声明 rpa 通过真实 Hub/ingest 与生产日志/SQLite 验证；若无法不连真实账号，明确记录为“真实外部 RPA 账号受限未做，进程内 RPA 插件真机链路已跑”并附命令/证据）。
    5. 若可行：启动统一控制台 adapter（6180 等，使用隔离 console runtime/端口，必要时设置环境指向新 worktree 的 AllBot）验证 `/api/console/status` 与消息查询/UI 静态页面可访问；如 UI 构建依赖（node_modules）缺失，可复用旧 worktree 依赖或说明受限项与替代证据（API 层真实运行）。
  - 所有启动的测试进程测试后停止，核对端口释放；不得动外部 Redis 6379 或旧服务。
- **证据**：`F:\work\wechat\logs\channel-plugin-real-e2e-2026-12-16.log`、`F:\work\wechat\output\test-reports\20261216-channel-plugin\real-e2e.md`、必要 artifacts（截取真实响应片段，使用占位符数据）。报告必须含：命令、退出码、端口/健康状态、curl/HTTP 状态码、SQL 查询结果（脱敏）、进程停止确认、未覆盖/阻塞项。

### WP-review-verify

- **目标**：独立评审 + 最终验收复跑（Lead 之外的第二视角）。
- **写范围**：只读审查源码与文档；写报告到 `F:\work\wechat\output\test-reports\20261216-channel-plugin\review.md` 与日志 `F:\work\wechat\logs\channel-plugin-review-2026-12-16.log`；不改业务源码。发现问题给出文件:行号、复现命令、建议与责任工作包。
- **检查项**：
  - 对照原始需求逐条检查：渠道插件化、公共契约、共享适配器、不按渠道名硬编码、RPA 跳过②但进③④、双路径日志、SQLite/PG 同一接口与真实契约、现有消息类型适配不改、对外协议兼容、自动化测试 a–g 覆盖。
  - 实跑：`npm test`（AllBot 全量）、`node --test --test-force-exit packages/core/tests/channel-plugin-layers.test.mjs`、`node --test --test-force-exit packages/contracts/tests/*.test.mjs packages/access/tests/*.test.mjs packages/message-log/tests/*.test.mjs`（PowerShell 通配符需展开/用循环，或 `node --test --test-force-exit` 指定目录）、PostgreSQL 契约真实运行（可按 WP-message-log 的指引启动/停止临时 PG）、以及统一控制台核心离线/渠道回归（命令见 §4；若新 worktree 缺 UI/venv 依赖，复用旧 worktree 路径或注明环境限制，但不能跳过与后端相关的测试）。
  - 交叉核对至少 3 条关键结论的行号/运行输出；检查没有遗留真实凭据/真实聊天内容；检查 git diff 与写范围。
  - 若失败：输出明确的失败归属与阻塞项，Lead 再派修复任务；不得自行改断言。
- **证据**：报告写通过/失败命令清单与关键输出、未决项、验收矩阵 a–g 结论。

### WP-docs-sync-commit

- **目标**：把 Lead 的最终文档同步到 worktree `docs/`（`unified-console-channel-plugin-architecture.md`、`-log-storage.md`、`-migration-plan.md` 以及验收报告），并根据改动清单只 add 明确文件提交到 `feat/channel-plugin-layers`。
- **写范围**：worktree `docs/`（新增文档）、git 提交（仅显式文件）；不改业务代码。
- **验收**：`git status --short` 中改动归属明确；提交只包含代码/测试/配置/doc，无 runtime/DB/日志/密钥；`git log -1 --stat` 与最终消息提供 commit hash。不要推送远端（未要求）。

### WP-baseline（Wave 1 并行，只读）

- **目标**：记录改造前基线（不得修改源码）：在 worktree 运行 `npm test`（AllBot 全量，记录通过/失败数与日志路径）及控制台离线核心/渠道测试（命令见 §4；如果新 worktree 缺 UI 依赖，复用旧 worktree 的 node_modules 或注明不可运行原因，不要复制真实 runtime）。
- **证据**：`F:\work\wechat\logs\channel-plugin-baseline-2026-12-16.log`；给出基线 pass/fail 数与是否有既有红。

---

## 4. 实际命令与证据路径（验收参考）

```powershell
# AllBot 全量（worktree 根；>= 1622 项基线）
Set-Location 'F:\work\wechat\project\unified-console-plugin-layers'
npm test 2>&1 | Tee-Object -FilePath 'F:\work\wechat\logs\channel-plugin-allbot-full-2026-12-16.log'

# 新增/重点包
node --test --test-force-exit packages/contracts/tests/*.test.mjs
node --test --test-force-exit packages/access/tests/*.test.mjs
node --test --test-force-exit packages/message-log/tests/*.test.mjs
node --test --test-force-exit packages/core/tests/channel-plugin-layers.test.mjs
```

```powershell
# 控制台离线/核心与渠道回归（在新 worktree 中；注意新 worktree 默认没有 node_modules/.venv）
Set-Location 'F:\work\wechat\project\unified-console-plugin-layers\unified-console'
node --test --test-isolation=none tests/outbound-parity.test.mjs tests/events-realtime.test.mjs tests/quote-fallback.test.mjs tests/media-render.test.mjs tests/ai-quote-context.test.mjs
node --test --test-isolation=none tests/channels.test.mjs
node --test --test-isolation=none tests/langbot-proxy.test.mjs
```

- 若新 worktree 缺本地依赖：UI 依赖和 LangBot venv 可只读复用旧 worktree `F:\work\wechat\project\unified-console-app\unified-console\ui\node_modules` / `...\langbot-kit\.venv`（`CONSOLE_KIT_DIR` 等环境变量），或在报告中说明受依赖限制未跑项。
- 真实证据记录：`F:\work\wechat\logs\` 日志；测试报告 `F:\work\wechat\output\test-reports\20261216-channel-plugin\`；真机/数据库导出 `F:\work\wechat\output\artifacts\20261216-channel-plugin\`；临时数据 `F:\work\wechat\temp\`（结束后清理可丢项）。
- 隐私：证据中不得出现真实 wxid/微信号/手机号/邮箱/聊天内容/凭据/真实用户名路径；只用 `wxid_example_01`、`user_a`、`redacted_a`、`test-token-example` 等占位符。

---

## 5. 完成判据（全部满足才可向用户回复完成）

1. 工作包 WP-contracts-access、WP-message-log、WP-provider-plugins、WP-core-integration、WP-acceptance-tests、WP-real-e2e、WP-review-verify、WP-docs-sync-commit 全部有产物与证据，且验收测试 a–g 逐项有通过输出。
2. AllBot 全量测试无回归（基线 1622 项全部通过或解释并修复所有失败）；控制台核心/渠道回归通过（受本地依赖限制的项须说明并尽可能复用旧 worktree 依赖跑通）。
3. SQLite 与 PostgreSQL 日志契约测试均在真实实例上通过（PG 不能以 skip 交差）；真实全栈/本地真机验证报告包含可复现命令、退出码、HTTP 状态、查询结果与停止清理确认。
4. 独立评审确认没有按渠道名硬编码的分支、插件不依赖具体适配器、RPA 跳过②且仍进③④、双路径日志无静默绕过、对外消息协议/AMS 未改。
5. 提交到 `feat/channel-plugin-layers`（worktree）且无敏感/运行态文件；Lead 汇总实际命令、结果与未完成/未确认项。
6. 若任何一项失败/阻塞：继续拆任务派发修复与复验，不得提前回复“完成”。

---

## 6. 实施结果记录（2026-12-16）

### 6.1 已完成工作包与证据

| 工作包 | 结果 | 关键证据 |
| --- | --- | --- |
| WP-baseline | 改造前基线：AllBot 1622 项（全量并行出现 1/4 项既有启动超时，隔离通过）；控制台核心 56/56、渠道 14/14 | `logs/channel-plugin-baseline-2026-12-16.log` |
| WP-contracts-access | 新增 `packages/contracts` + `packages/access`；契约/注册表/HTTP/Webhook/通用适配器/同步 pipeline；60/60 通过 | `logs/channel-plugin-contracts-access-2026-12-16.log` |
| WP-message-log | 新增 `packages/message-log`（统一接口 + memory/SQLite/PG + 零依赖 PG 线协议 + 脱敏 + 配置）；真实 PG 16.2（端口 55439）84/84 通过，含 SCRAM/MD5/cleartext 认证及错误口令不泄密 | `logs/channel-plugin-message-log-2026-12-16.log`、`output/artifacts/20261216-channel-plugin-log/pg-evidence.txt` |
| WP-provider-plugins | 18 个 provider 声明 access（http/webhook/websocket/cli/sdk，feishu/qqbot/wechat_selkies 带同步 resolve）；未改平台协议 | `logs/channel-plugin-provider-access-2026-12-16.log` |
| WP-core-integration | core 先 pipeline（RPA 跳过适配器）→日志→既有 normalizeInbound/store/emit；CLI serve/listen 初始化/关闭日志、backend 切换、失败不降级；core/cli 141/141、provider 1219/1219，真实 serve/listen SQLite 日志与 PG 失败路径验证通过 | `logs/channel-plugin-core-integration-2026-12-16.log` |
| WP-acceptance-tests | 新增 `packages/core/tests/channel-plugin-layers.test.mjs`（12 项）覆盖验收 a–g；串行全量（真实 PG）1785/1785 pass、0 fail、0 skip；默认并行 4 个 5s 启动等待超时被隔离复跑与串行全量证明为环境时序问题 | `logs/channel-plugin-acceptance-tests-2026-12-16.log`、`output/test-reports/20261216-channel-plugin/acceptance.md`、`acceptance.json` |
| WP-real-e2e | 真实进程/端口/DB 4 条链路全通过：SQLite AllBot 入站 18/18、PG 切换 16/16、RPA 进程内 ①→③→④ 24/24、控制台 adapter+UI 静态页联合 14/14；隔离占位符数据、端口/进程已清理 | `logs/channel-plugin-real-e2e-2026-12-16.log`、`output/test-reports/20261216-channel-plugin/real-e2e.md`、`output/artifacts/20261216-channel-plugin/stream*.txt` |
| WP-fix-retention-outbox | 评审 R-01/R-02/R-03 修复：CLI `createMessageLogRetention`（启动即 prune + 每小时 unref 定时器，关闭清理）；outbox worker 通过同一日志接口记录出站（sent/failed/unknown，fail-open）；E2E 启动等待 5s→15s（不改断言）；串行全量（真实 PG 55443）1796/1796 pass、0 fail、0 skip、exit 0 | `logs/channel-plugin-fix-retention-outbox-2026-12-16.log` |
| WP-review-verify | 独立评审：核心需求与必查项 1–11、验收 a–g 全部满足，无阻塞级缺陷；`git diff --check=0`、47 文件 node --check 通过、重点验收 19/19、contracts+access+message-log（真实 PG）144/144、控制台核心 56/56 与渠道 14/14；记录 3 项 P2/P3 已由修复包关闭 | `output/test-reports/20261216-channel-plugin/review.md`、`logs/channel-plugin-review-2026-12-16.log` |
| WP-fix-privacy-timeout | 最终复核残余风险修复：`errorCode` 经 `redactText` 脱敏并截断 ≤256 字符（表结构不变）；CLI E2E 测试级超时 20s→30s（内部等待仍 15s，断言未改）。定向验证：message-log（真实 PG 16.2 端口 55445）85/85、outbox-log+channel-plugin-layers 19/19、cli e2e 3/3 全通过 | `logs/channel-plugin-fix-privacy-2026-12-16.log` |
| WP-browser-e2e | 隔离全栈（新 worktree AllBot 18787 + HTTP 入站 18790 + adapter 副本 16180 + UI 静态 dist）用真实 Edge headless 159.0.4402.55（CDP 19222）打开 `/app/accounts/1/inbox` 与详情页，真实入站占位消息在会话列表与详情页可见（15/15 检查通过，0 业务缺陷）；截图已留证，进程/端口已清理 | `logs/channel-plugin-browser-e2e-2026-12-16.log`、`output/test-reports/20261216-channel-plugin/browser-e2e.md`、`output/screenshots/20261216-channel-plugin/*.png` |

### 6.2 未覆盖/边界说明（不阻塞本次分层验收，已如实挂账）

- 真实外部 RPA 账号（抖音频度/微信真实容器/外部浏览器）未连接；RPA 分层路径用真实进程内 RPA 插件与真实 `wechat_selkies` resolve 验证。这是为避免接触真实账号/真实聊天数据。
- LangBot/`start-all` 全栈未在新 worktree 启动（新 worktree 无 `.venv`/UI `node_modules`，且旧项目进程由用户/其他会话持有未触碰）；控制台验证用隔离 adapter 副本 + 隔离 AllBot + 旧 worktree 已构建的静态 UI dist，真实 Edge headless 浏览器走查已通过（会话列表/详情页可见真实入站占位消息）；浏览器方式使用了旧 worktree 的 UI dist 内置 preview 会话 cookie，未走真实登录，未测出站/媒体/多会话，LangBot 未启动（`langbot.reachable=false` 预期）。
- 出站不做逆向分层（保持现状）；出站日志已通过统一接口接入 `hub.send` 与 outbox worker，属 fail-open 可观测增强，无独立开关；请求级 `logFailures` 仅统计入站。
- 用户原始“需先确认的边界”已采用可配置默认方案（见架构设计 §8）；若用户确认不同策略，可在此基础上调整而不破坏兼容路径。
- 测试并行负载下历史遗留的 5s 启动等待已放宽到 15s（只改等待超时，不改业务断言）；修复后串行全量（真实 PG 55444）1796/1796 通过，最终 errorCode 脱敏 + 测试级超时修复后串行全量（真实 PG 55446）1798/1798 pass、0 fail、0 skip、exit 0。默认并行全量仍可能受机器 SQLite 首开耗时影响，验收以串行全量和隔离复跑为准。
