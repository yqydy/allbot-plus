# AGENTS.md — AllBot 项目工作规范

> ## ⚠️ 统一控制台专用分支（`unified-console`）
>
> 本分支是**统一控制台整合分支**，不是 AllBot 上游主干。它把 AllBot、`unified-console/`（控制台/适配层/UI/脚本/测试）与内嵌的 `unified-console/langbot-kit/`（LangBot kit，Apache-2.0）放在同一个项目内。
>
> - **不要把这个分支合并回 AllBot 的 `main`**，也不要把 AllBot 的日常渠道提交直接放到这里。
> - **不要随意修改、移动或删除** `unified-console/` 和 `unified-console/langbot-kit/`；修改前先确认属于统一控制台项目。
> - `unified-console/` 子项目按自己的 `README.md`、`package.json` 与目录约定维护；AllBot 的包/测试/分类规则不强行套用到该子项目。
> - LangBot kit 是按用户明确要求直接纳入的三方源码，保留其 `LICENSE` / `NOTICE`；这是本分支对 §6.7 限制的明确例外，不得复制到 AllBot 其他目录或合回 `main`。
> - 详情见 [docs/unified-console-branch.md](docs/unified-console-branch.md)。

> 本文件对项目根目录及其所有子目录生效，面向所有参与本项目的 AI 编码代理（人类协作者同样适用）。
>
> **历史基线**：[docs/handoff-rebuild-from-zero.md](docs/handoff-rebuild-from-zero.md) 只规定从零复刻到第 9 轮的行为，不是当前产品架构规范。当前状态以 [docs/handoff-current-state.md](docs/handoff-current-state.md) 为准，统一消息以 [docs/ams-v1-protocol.md](docs/ams-v1-protocol.md) 为准。
>
> **当前产品决策**：[docs/web-deployment-decisions.md](docs/web-deployment-decisions.md)。一个部署只有一个实例所有者，不做多租户、SaaS、团队或普通用户注册。首次初始化必须创建真实唯一 `ownerUserId`，不得使用 `default` 用户/租户或无身份回退。现有 schema / 代码中的哨兵身份属于待迁移历史实现，新增代码不得继续依赖。未来若出现多用户需求，另立 ADR 与数据迁移，不在当前实现预埋开关。
>
> **完整代码规范**：[docs/code-organization.md](docs/code-organization.md)。本文件保留必须遵守的摘要；目录、依赖白名单、provider 结构、事务与渐进迁移以代码规范为准。
>
> 两条核心原则：
> 1. **按「文件是什么」决定放哪里，不按「哪里方便」决定。** 根目录不许出现散落文件。
> 2. **遇到问题先讨论，不静默绕过。** 见第 7 节。
>
> **执行前置（MUST）**：每个任务开始前必须完整读取本文件。`.claude/settings.json` 已配置 `UserPromptSubmit` hook，会在每次用户提交时自动把本文件注入上下文；hook 脚本是 `scripts/inject-agents.mjs`，不得删除或绕过。

---

## 1. 项目是什么

- **AllBot**：自用的「多渠道消息聚合底座」，把 QQ / 微信 / 飞书 / 钉钉、闲鱼 / 淘宝 / 小红书 / 抖音 / 京东等平台的私信收进一个统一入口。
- **当前任务**：在九轮渠道基线之上完善个人单用户 Web 收件箱、AMS v1、可靠发送、媒体与真实渠道验证；不再以“从零复刻”为当前阶段目标。
- **技术基线**：Node ≥ 22.18，ESM，MIT，不复制三方代码。Core / Providers 保持零第三方运行时依赖；将来若建立独立 Web 构建包，可以声明 React/Vite 等包级依赖，不把“无需 install”扩展为全仓永久限制。
- **历史基线门**：九轮 127 条、doctor 20、conformance 与 E2E 必须继续通过。当前提交的实际门是 `npm test`（只扫描 `packages/**/tests/**/*.test.mjs`）全绿；最新数量与工作区状态记录到当前状态交接，不用旧测试数代替行为验收。
- **渠道口径**：真正已实现 **18 个（`onebot`、`dingtalk`、`qqbot`、`wecom_kf`、`wecom`、`wecom_aibot`、`feishu`、`xhs`、`douyin`、`jd`、`xianyu`、`taobao`、`bilibili`、`weibo`、`weibo_web`、`wechat_ipad`、`kook`、`wechat_selkies`，L4 真机）**；其余 3 个是「代码就绪、待真机」（`http`、`openim`、`taobao_merchant`）；`doctor` 的 `implemented 21` 只是代码装配数，其中 `http`/`openim` 不在 Web 渠道列表展示；`taobao_merchant` 走淘宝开放平台官方 API，仅同步店铺/订单经营事件，官方不开放买家私信。微博个人机器人 `weibo` 的官方 Open IM 仅覆盖所有者本人 ↔ @微博龙虾助手，不接收第三方私信；好友/互关私信使用独立渠道 `weibo_web`（PC 网页版 WebIM + Cookie，L4：真实好友入站 + 出站回复通过）。企业微信智能机器人 `wecom_aibot` 走官方 WebSocket 长连接，免公网回调，但官方无入站 ACK / 断线重放。
- **当前阶段进度**：持久化核心、认证底座、浏览器收件箱、AMS v1 与富媒体路径已进入代码；真正 L4 渠道以验证台账为准。2026-12-11 本工作区实测 **1565 pass / 0 fail**（串行全量；默认并行运行在并发会话下偶发临时库/端口争用）；提交前必须重新运行。现有“首个注册账号接管 `default`”属于待替换实现，目标为受控 bootstrap 创建真实 ownerUserId、随后仅允许登录。
- **仓库根目录**：本文件所在目录。

规范优先级：**用户的最新明确指示 > 本文件 > 交接文档 > 个人习惯**。本文件与交接文档冲突时，先按第 7 节讨论，不要自行选择。

---

## 2. 目录总览

```text
news/
├── AGENTS.md                      # 本规范（根目录固定文件）
├── README.md                      # 面向使用者（根目录允许的第二份文档）
├── package.json                   # type:module, engines>=22.18, scripts
├── pnpm-workspace.yaml            # 只声明，不 install
├── .gitignore                     # 必须包含 allbot.config.json
├── .claude/                       # Claude Code 工具配置
│   └── settings.json              # UserPromptSubmit hook：每次提交注入本文件
├── unified-console/               # 统一控制台子项目（适配层/UI/脚本/测试 + 内嵌 langbot-kit/）
├── allbot.config.example.json     # 配置样例（入库，不含真密钥）
├── allbot.config.json             # 真实配置（含密钥，绝不入库）
├── docs/                          # 所有项目文档
│   ├── handoff-rebuild-from-zero.md   # 历史规格（从零复刻到第 9 轮基线）
│   ├── handoff-current-state.md       # 当前状态交接（基线之后、下一步）
│   ├── architecture.md                # 设计原因 + 踩过的坑
│   ├── code-organization.md            # 代码目录、模块职责、依赖边界
│   ├── channel-task-progress.md       # 渠道任务阶段 / 阻塞 / 下一步看板
│   ├── channel-matrix.md              # 渠道进度唯一事实源
│   ├── account-connection.md          # 渠道账号接入 / 在线状态契约
│   ├── channel-setup/                 # 逐渠道接入配置（一渠道一页：创建/在哪/填什么）
│   └── verification.md                # 逐渠道验证台账 L0~L4
├── gpt/                           # Codex 分析文档（非事实源，用户指定存放）
├── packages/                      # 全部源码（第 1 轮起创建）
│   ├── core/                      # 统一消息模型 + 注册表 + 总线 + 去重
│   ├── shared/                    # conformance + 企微加解密
│   ├── planned/                   # planned/unavailable 登记表
│   ├── store-sqlite/              # SQLite Inbox / Event Log / Command / Outbox
│   ├── auth/                      # 首次初始化 / 邮箱验证 / 登录 / 会话 / 图形验证码
│   ├── server/                    # 认证 + 收件箱/发送 API + SSE + 静态页面
│   ├── provider-<name>/           # 每个接入方式一个包
│   └── cli/                       # 命令行入口（platforms / doctor / listen / send / serve）
├── output/                        # 测试结果与测试产物
│   ├── test-reports/              # 测试报告 / JSON / JUnit / 覆盖率
│   ├── screenshots/               # 测试过程截图、真机收发截图
│   └── artifacts/                 # 导出文件、失败现场、真机日志副本
├── logs/                          # 运行 / 调试 / 构建日志
├── temp/                          # 临时文件，可随时整体清理
├── assets/                        # 输入素材：参考截图、图标、设计图
├── data/                          # 跨包共享的样本数据、真实回调报文
├── scripts/                       # 非测试辅助脚本（初始化 / 打包 / 发布 / 渠道进度面板）
└── vendor/                        # 可再分发的第三方运行时 + 许可说明（如 wxipad 网关）
    └── wxipad/                    # 网关 exe / assets / static / redis；data、log 不入库
```

> 说明：`packages/` 在第 1 轮创建；`docs/`、`output/`、`logs/`、`temp/`、`assets/`、`data/`、`scripts/` 已建好并用 `.gitkeep` 占位。空目录的 `.gitkeep` 禁止删除。`vendor/` 只放可再分发的第三方运行时与许可说明；其运行态目录必须被 `.gitignore` 排除。

| 目录 | 放什么 | 不放什么 |
| --- | --- | --- |
| `packages/` | 全部业务源码，一个包一个职责 | 文档（→ `docs/`）、测试产物（→ `output/`） |
| `docs/` | 所有项目文档：规格、架构、矩阵、台账、说明 | 源码、测试脚本、图片素材 |
| `output/` | 测试运行产生的结果，按类型分子目录 | 源码、文档、长期日志（→ `logs/`） |
| `logs/` | 运行 / 调试 / 构建日志 | 测试报告（→ `output/test-reports/`） |
| `temp/` | 中间文件、一次性导出，可随时删除 | 任何唯一副本 |
| `assets/` | 输入素材：参考截图、图标、设计图 | 测试运行生成的截图（→ `output/screenshots/`） |
| `data/` | 跨包复用的样本、真实回调报文、fixtures | 包内假平台（→ 该包 `tests/`） |
| `scripts/` | 非测试辅助脚本（含 `inject-agents.mjs`） | 测试脚本（→ 各包 `tests/`） |
| `vendor/` | 可再分发的第三方运行时与许可说明（如 `wxipad/` 网关）；运行态 `data/`、`log/` 不入库 | 源码、真实配置、凭据、运行日志 |
| `unified-console/` | 统一控制台子项目（含内嵌的 `langbot-kit/`）；仅在本专用分支存在，详见 [分支说明](docs/unified-console-branch.md) | AllBot 上游主干代码、真实运行数据与依赖目录 |
| `.claude/` | Claude Code 工具配置（hooks、settings） | 项目源码、文档、测试产物 |
| `gpt/` | Codex 生成的分析文档与提案（用户指定存放，非事实源，不参与测试） | 源码、测试、真实配置 |

---

## 3. 强制归类规则（MUST）

### R1 · 源码 → `packages/<包名>/`
- 所有业务源码放 `packages/`，一个包只承担一个职责。现有包包括 `core`、`shared`、`planned`、`store-sqlite`、`auth`、`server`、`provider-<渠道>`、`cli`；未来确有实现任务时允许增加 `contracts`、`application`、`media`、`runtime`、`web`、`connector`，不得只为占位创建空包。
- 一个 provider 包**可以**注册多个渠道（如 catbus 的 5 个平台共用 `provider-catbus`），同类差异优先参数化，不复制代码。
- 源码不得放在根目录、`docs/`、`scripts/`。

### R2 · 测试脚本 → 各包内 `tests/`（项目例外，务必注意）
- **本项目的测试不集中放顶层 `test/`**，而是放被测包内：`packages/<包>/tests/<name>.test.mjs`。
- 原因：交接文档 §5.6 明确规定该约定；`node --test` 按包运行；假平台文件需要与测试同包。
- 因此**禁止**新建顶层 `test/` 目录，也不要把测试放到 `scripts/`。
- 一个包测试较多时按能力分子目录：`tests/inbound/`、`tests/outbound/`、`tests/crypto/`。

### R3 · 假平台 → 与测试同包
- 假 CLI / 假 fetch / 假 WebSocket / 真本地 HTTP 桩，一律放 `packages/<包>/tests/fake-*.mjs`。
- 假平台数据（jsonl 样本、回调报文）小体量可放 `tests/fixtures/`；跨包复用的放 `data/`。

### R4 · 文档产出 → `docs/`
- 所有 `*.md`（规格、设计、架构、笔记、总结、评审、变更说明）一律写进 `docs/`，主题多时再分子目录。
- **不使用顶层 `markdown/`**，避免与 `docs/` 重复。
- 根目录只允许 `AGENTS.md` 与 `README.md` 两个 md 文件。
- `docs/handoff-rebuild-from-zero.md` 固定保存九轮历史结论，不回写成当前产品规范；发现漂移时更新当前状态或相应事实源，不篡改历史快照。

### R5 · 测试结果 → `output/`
- 测试报告 / 覆盖率 → `output/test-reports/`
- 截图 / 录屏（含真机收发证据） → `output/screenshots/`
- 导出文件 / 失败现场 / 真机日志副本 → `output/artifacts/`
- 必须按批次建子目录：`<YYYYMMDD-HHmmss>-<模块>`，同批报告与截图使用相同前缀，例如 `output/test-reports/20261112-140000-round1/`。
- 禁止把报告直接堆在 `output/` 根。

### R6 · 日志 → `logs/`
- 命名 `<YYYYMMDD>-<用途>.log`，如 `logs/20261112-e2e.log`。
- 测试报告不属于日志，仍放 `output/`。

### R7 · 临时文件 → `temp/`
- 中间产物、调试临时文件、一次性导出放 `temp/`，可随时整体清理。
- `temp/` 中不得存放唯一副本。

### R8 · 输入素材 → `assets/`
- 作为**输入**使用的图片、参考截图、图标、设计稿放 `assets/`，按用途分子目录：`assets/reference/`、`assets/icons/`。
- 判断标准：输入物 → `assets/`；运行结果 → `output/`。

### R9 · 共享数据 → `data/`
- 跨包复用的样本、真实平台回调报文、fixtures 放 `data/<主题>/`。
- **不得放入任何真实账号凭据、Cookie、登录态。** 脱敏后再入库。

### R10 · 运行配置与包级构建配置
- `allbot.config.example.json`：入库的字段契约，**永远不含真实密钥**。
- `allbot.config.json`：本机真实配置，必须写进 `.gitignore`，绝不提交、绝不复述其内容到文档或对话。
- AllBot 业务运行配置保持根目录一个入口，不为各包各建一套业务配置。
- 包自己的 `package.json`、前端的 `vite.config.*` / `tsconfig.json`、测试或构建配置属于包级工程配置，可以放在所属包；其中不得包含真实密钥。

### R11 · 辅助脚本 → `scripts/`
- 环境初始化、打包、发布、代码生成等**非测试**脚本放 `scripts/`。
- 测试脚本即使用于自动化，仍必须放各包 `tests/`（见 R2）。

### R12 · 新类别自动归类
- 若某产物不属于以上任何一类，先判断属性（输入素材 / 产出结果 / 过程文件 / 文档 / 脚本 / 数据），在根目录新建**语义化英文目录**（小写、连字符），并同步更新本文件第 2 节表格。
- 不得悄悄新建顶层目录后不登记；不得把不同类别混放在同一文件夹。

---

## 4. 快速归类表

| 产物 | 典型特征 | 目标位置 |
| --- | --- | --- |
| 业务源码 | `packages/*/index.js` | `packages/<包>/` |
| 测试脚本 | `*.test.mjs` | `packages/<包>/tests/` |
| 假平台 | `fake-*.mjs` | `packages/<包>/tests/` |
| 测试报告 | JUnit / JSON / 覆盖率 | `output/test-reports/<批次>/` |
| 测试截图 | 运行产生的 `png/jpg/webm` | `output/screenshots/<批次>/` |
| 真机证据 | 收发截图、日志副本 | `output/artifacts/<批次>/` + 更新 `docs/verification.md` |
| 项目文档 | 任意说明、设计、报告 `*.md` | `docs/` |
| 共享样本 | 回调报文、fixtures | `data/<主题>/` |
| 参考素材 | 图标、参考截图、设计图 | `assets/<用途>/` |
| 日志 | `*.log` | `logs/` |
| 辅助脚本 | 初始化 / 打包 / 发布 | `scripts/` |
| 临时文件 | 中间产物、调试文件 | `temp/` |
| 配置样例 | `allbot.config.example.json` | 根目录 |
| 真实配置 | `allbot.config.json` | 根目录（gitignore，绝不入库） |

---

## 5. 命名约定

- **目录名**：小写英文，多词用连字符（`provider-wecom-kf/`、`test-reports/`）。
- **包名**：`packages/provider-<渠道>/`；共享能力用 `core` / `shared` / `planned`。
- **测试文件**：`packages/<包>/tests/<被测对象>.test.mjs`。
- **假平台文件**：`tests/fake-<平台>.mjs`。
- **结果目录**：`<YYYYMMDD-HHmmss>-<模块>`，如 `20261112-140000-round1`。
- **文档**：`<主题>-<标题>.md`，如 `architecture.md`、`channel-matrix.md`。
- **日志**：`<YYYYMMDD>-<用途>.log`。
- **代码标识符用英文，注释和文档用中文**（交接文档九条纪律之一）。
- 所有文件名避免空格，避免 `最终版`、`新建`、`copy` 之类无意义名称。

---

## 6. 项目工程纪律

### 6.1 九条纪律

1. **不加运行时依赖。** 要加先写理由并讨论。
2. **provider 只做翻译**：去重 / 重试 / 会话键 / 串行 / 路由归 `core`。
3. **未实现渠道必须登记** `planned` / `unavailable` 到矩阵，并在代码里写原因，不许静默缺省。
4. **每个 provider 必须有假平台测试**；`node --test` 不碰网络、不要凭据。
5. **新 provider 必须过 conformance**：`label/source/login/way/status/risk/note（未实现时）/capabilities`。
6. **`messageId` 必填**，拿不到就拒收并计数，不许编造。
7. **非法消息也交给 core 拒收**，provider 不许自己吞掉。
8. **验证等级落到台账**：新渠道至少 L1，别把「写了代码」写成「能用」。
9. **中文注释与文档，英文标识符。**

### 6.2 四条进程级约束（第 1 轮就要修掉）

1. `startChannel` 必须**同步返回**（`inbound.start` 是长任务，await 会挂起）。
2. `stopChannel` 可能早于启动：启动前判断 `signal.aborted`。
3. HTTP server 关闭必须 `closeAllConnections()`，测试加 `--test-force-exit`。
4. 长任务的 promise 必须挂 `.catch()`，否则 unhandled rejection 会杀掉进程。

### 6.3 当前提交与测试门

- 九轮的提交格式与 `46 → … → 127` 测试数仅用于历史基线复刻，现阶段不继续编号为“轮”。
- 每个提交聚焦一个可说明的行为变化；提交前运行受影响测试和 `npm test` 全量门。`unified-console/` 子项目的测试单独在其目录运行。
- 不以测试总数增长代替行为验收；删除、合并或调整测试必须解释原覆盖如何保留。
- provider 仍先写假平台/契约测试，再改实现；真机证据单独记入验证台账。
- 改渠道时同步 README、渠道矩阵、配置样例、AMS 映射和验证台账中实际受影响的事实源。
- 渠道状态（L0~L4、planned、unavailable）或任务阶段变化时，必须在**同一提交**更新 `docs/channel-task-progress.md`；`packages/planned/tests/channel-task-progress.test.mjs` 会校验台账、矩阵与面板一致，不一致直接红灯。
- 不覆盖或清理用户已有工作区修改；提交前确认 `git status` 中每项变更归属明确，真实配置仍被忽略。

### 6.4 事实源（不要各写各的）

| 事实 | 唯一来源 |
| --- | --- |
| 渠道清单与进度 | `docs/channel-matrix.md` |
| 渠道任务执行阶段、阻塞与下一步 | `docs/channel-task-progress.md` |
| 逐渠道创建什么账号/机器人在哪创建、字段填到哪 | `docs/channel-setup/<channel>.md` |
| planned / unavailable 登记 | `packages/planned/` |
| 验证等级 L0~L4 | `docs/verification.md` |
| 设计原因与坑 | `docs/architecture.md` |
| 代码目录、模块职责与依赖边界 | `docs/code-organization.md` |
| 复用项目、许可证、自研评估 | `docs/reuse-registry.md` |
| 配置字段契约 | `allbot.config.example.json` |
| 九轮历史复刻步骤 | `docs/handoff-rebuild-from-zero.md` |
| 当前状态与下一步 | `docs/handoff-current-state.md` |
| 产品形态与部署决策 | `docs/web-deployment-decisions.md` |
| 统一消息协议（消息/段/媒体/扩展/适配器契约） | `docs/ams-v1-protocol.md` |
| 逐渠道收发映射与限制 | `docs/ams-v1-channel-mapping.md` |
| 渠道账号接入 / 在线状态 | `docs/account-connection.md` |
| 协议 JSON Schema 与黄金样本 | `docs/ams-v1/schema.json`、`docs/ams-v1/examples/` |
| 渠道协议取证 | `docs/research/`（证据，不是结论源） |

### 6.5 单用户身份规则

- 一个部署只有一个实例所有者；不实现普通注册、邀请、团队或多租户。
- 首次初始化走受控 bootstrap，由服务端生成真实唯一 `ownerUserId`；之后只提供登录、改密、找回和会话管理。
- 新增代码禁止使用 `default` 用户/租户、缺失身份自动回退或“第一位远程注册者抢占实例”。
- 现有 schema / 代码里的哨兵值是迁移债务。迁移必须带旧库 fixture、原子更新、完整性检查和回滚方案；迁移完成前，文档不得声称已消除。
- 未来若需要多用户，另立产品决策、授权模型和数据迁移；当前不预埋隐藏注册开关。

### 6.6 复用优先与来源登记

- **先搜索，再决定自研。** 开发任何渠道/集成前，先查官方 API/官方 SDK、维护中的开源项目和其他公开实现；优先顺序：**官方接口/SDK > 维护中的开源项目/外部工具 > 自研**。
- **采用必须登记。** 使用外部项目时，在 [docs/reuse-registry.md](docs/reuse-registry.md) 记录名称、URL、许可证、版本/提交、复用方式（依赖 / 外部进程 / 协议 / 仅设计参考）和使用位置；渠道矩阵与任务面板的「来源/许可」也要写 URL。
- **只借设计也要登记**，并明确「仅设计参考，未复制代码」。
- **自研必须写理由。** 没有找到可复用实现，或因许可证、失维护、能力不匹配、零依赖目标等原因决定自研时，在复用登记表 §3 与渠道任务面板写明原因；不能因为没搜索就默认自研。
- **新渠道 G0 先完成复用评估**，再进入协议取证和实现；复用评估结论必须能被复核。
- 复用不绕过依赖与许可审查：新增运行时依赖仍按 §6.1 讨论并记录；许可证底线见 §6.7。

### 6.7 许可红线

- **一律不复制任何三方代码。** catbus 只作为外部可执行文件（MIT），OneBot/Milky 只走协议，官方平台只走 HTTP/WS API。
- AGPL / GPL / 自定义许可 / 无许可项目（AstrBot、go-cqhttp、NapCat、Lagrange、LLOneBot 等）**只能进程外调用或只借设计**。
- 新增任何参考项目前，先核对 LICENSE；拿不准时按第 7 节讨论，不要先抄后问。

---

## 7. 协作方式：遇到问题及时讨论

**默认先讨论、后动手。** 不允许为了「让测试变绿」或「先把活干完」而静默绕过问题。以下情况必须停下来找用户一起分析：

1. **规格冲突**：交接文档内部矛盾，或本文件与交接文档冲突。
2. **证据不足**：官方文档 / SDK 拿不到，只能靠记忆推断（例如钉钉 `conversationType` 的语义）。
3. **要加依赖、要复制三方代码、许可不清**。
4. **测试红灯且原因不在表面**：连续两次修复仍失败，或需要修改断言才能通过。
5. **要改动公共契约 / 目录结构 / 验收标准**：`core` API、消息模型、测试数门槛、完成判据。
6. **平台侧未核实行为**：签名规则、回调时序、频控窗口、发送端点。
7. **范围取舍**：多个渠道先做哪个、要不要做 L4 真机、是否进入下一阶段。
8. **阻塞超过约 30 分钟**，或发现交接文档所说的「已知漂移」与当前事实不符。

**讨论时按这个格式给信息**，一次只问一个关键问题：

```text
现象：<看到什么>
证据：<命令输出 / 文档原句 / 源码 文件:行号>
影响：<会阻塞哪一轮、影响哪些文件/渠道>
候选方案：A … / B …（各一句代价）
建议：<推荐哪个，为什么>
```

用户不在或暂时无法回答时，可以先做**不受该决定影响**的部分，并在 `docs/` 留一条待决记录（现象 + 证据 + 待定项），不要自己拍板。

**明确禁止的「绕过」行为**：改断言迁就实现、跳过 / 删除测试、硬编码未核实端点、私自加依赖、把失败渠道静默降级、把真实密钥写进代码或文档、未讨论就重构目录。

---

## 8. 典型工作流

1. **做一个渠道**：先做复用评估（搜索官方 API/SDK、维护中的开源项目；采用或拒绝都登记到 `docs/reuse-registry.md`）→ 读交接文档对应轮次 → 在 `packages/planned/`、`docs/channel-matrix.md` 与 `docs/channel-task-progress.md` 确认状态并在面板建任务行 → 写假平台（`tests/fake-*.mjs`）→ 写测试 → 写实现 → 跑全量测试 → 更新三处文档 → 提交。
2. **调试**：日志写 `logs/`，失败现场放 `output/artifacts/<批次>/`；定位到根因再改代码，不改测试迁就。
3. **真机验证**：截图 / 日志放 `output/screenshots/`、`output/artifacts/`，并把 `docs/verification.md` 对应渠道从 L1/L2/L3 改为 L4。
4. **写文档**：直接写进 `docs/`；引用图片用相对路径指向 `assets/`。
5. **临时试验**：产物丢 `temp/`，任务结束后清理或按类别归档。
6. **看实时渠道面板**：运行 `node scripts/channel-progress.mjs`（或 `npm run progress`），打开 `http://127.0.0.1:8795/`；它读取验证台账、渠道矩阵与任务面板，文档变化后页面自动刷新。面板只是视图，事实源仍是那三份文档。

---

## 9. 提交前自检

- [ ] 根目录没有新增散落文件（只允许 `AGENTS.md`、`README.md`、`package.json`、`pnpm-workspace.yaml`、`.gitignore`、两个 config 文件）
- [ ] 源码在 `packages/`，测试在各包 `tests/`，没有新建顶层 `test/`
- [ ] 文档在 `docs/`，没有新建 `markdown/`
- [ ] 测试报告在 `output/test-reports/<批次>/`，截图在 `output/screenshots/<批次>/`
- [ ] 日志在 `logs/`，临时文件在 `temp/`
- [ ] 没有把不同类别混放在同一文件夹
- [ ] `allbot.config.json` 未被提交，`allbot.config.example.json` 不含真实密钥
- [ ] 未复制任何三方代码（本分支按用户要求内嵌的 `unified-console/langbot-kit/` 是明确例外）；新增依赖已讨论并记录理由
- [ ] 新渠道/新集成已做复用评估；`docs/reuse-registry.md` 已记录采用项（URL/许可证/版本）或自研理由
- [ ] 受影响测试和全量测试通过；相关事实源已同步，不用固定测试数替代验收
- [ ] 新增/推进渠道时，`docs/channel-task-progress.md` 的阶段、问题、下一步与证据已更新，且 `packages/planned/tests/channel-task-progress.test.mjs` 通过
- [ ] `.claude/` 只放工具配置，hook 脚本在 `scripts/`，没有散落在根目录
- [ ] `.gitkeep` 未被删除；新增顶层目录已登记到本文件第 2 节
