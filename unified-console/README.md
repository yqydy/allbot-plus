# unified-console（统一控制台）

把 **SkyBot kit 六功能**（仪表盘 / 定时任务 / 机器人 / 处理器 / 知识库 / 扩展）、**AllBot 20 渠道** 与 **Chatwoot 风格 UI** 融合成一个本地单用户控制台。

> **分支说明**：本目录位于 AllBot 仓库的 `unified-console` 专用分支下，是统一控制台的完整子项目；分支规则见 [`../docs/unified-console-branch.md`](../docs/unified-console-branch.md)。

- 适配层：`adapter/`（Node 24，无 npm 依赖）
- 前端：`ui/`（Chatwoot 独立 UI 的复制件 + 新增控制台页面）
- 脚本：`scripts/`（启动 / 停止 / 健康检查）
- SkyBot kit：`skybot-kit/`（内嵌源码，Apache-2.0；本地 `.venv/` 不提交）
- 运行数据：`runtime/`（gitignored，含 AllBot 配置与凭据、SQLite、SkyBot runtime）

## 端口

| 服务 | 地址 | 说明 |
|---|---|---|
| UI | http://127.0.0.1:6178 | Chatwoot dashboard；控制台入口 `/app/accounts/1/console/dashboard` |
| 适配层 | http://127.0.0.1:6180 | BFF：Chatwoot 兼容 API + `/api/console/*` |
| AllBot（隔离实例） | http://127.0.0.1:8787 | 20 渠道、收件箱、发送、SSE |
| SkyBot kit | http://127.0.0.1:8789 | 六功能 REST |
| http 渠道入站 | http://127.0.0.1:8790 | AllBot `http` provider（channel `x-local`，**强制 token**） |
| 测试对端 | 127.0.0.1:8791 | e2e 捕获 outbound |

> 本机 `8788` 常被用户已有的 AllBot 占用，本项目固定用 **8787**（`CONSOLE_ALLBOT_PORT` 可覆盖），互不影响。
> **硬约束：四个服务都只绑 `127.0.0.1`**（skybot 的 `--host 127.0.0.1`、AllBot 的 `http.channels[].accounts[].host`、适配层 `config.host`、Vite `--host 127.0.0.1`）。
> 复核：`Get-NetTCPConnection -State Listen -LocalPort 6178,6180,8787,8789,8790` 的 `LocalAddress` 必须全是 `127.0.0.1`。

## 首次准备

1. Node ≥ 22（开发机 v24）、Python 3.12。SkyBot kit 使用本目录内的 `skybot-kit/.venv/`（不提交）；新环境可先执行 `uv venv --python 3.12 skybot-kit/.venv`，再执行 `uv pip install --python skybot-kit/.venv/Scripts/python.exe -e skybot-kit` 安装依赖。
2. UI 依赖安装在 `ui/node_modules/`（不提交），不再指向外部 Chatwoot 仓库：

```powershell
cd ui
pnpm install --ignore-workspace --frozen-lockfile --ignore-scripts
```

`--ignore-workspace` 用于忽略 AllBot 根目录的 pnpm workspace，把 `ui/` 当作独立前端安装。

3. 首次启动会自动生成 `runtime/allbot.config.json`（新式 `http.channels`：channel `x-local`，`host=127.0.0.1`，端口 8790，随机 `token`）并让适配层自动注册/登录 AllBot 本地账号（验证码由适配层自动解码），凭据写入 `runtime/allbot-credentials.json`。已有配置**不会被覆盖**。
4. 仓库内附一份**已迁移的 SkyBot 空库** `seed/skybot/`（约 1.7MB，无用户/模型/知识库数据）；当 `runtime/skybot` 不存在时，`start-all` 会自动复制它，规避本机 kit 从零建库时 SQLite 迁移报 `unable to open database file` 的环境问题。

> 若 `runtime/allbot.config.json` 还是旧的 legacy `http.accounts`（token 为空、无 host）：
> AllBot 的 legacy 分支会绑 `::`（全网卡）且不做鉴权。备份旧文件后按新式形状重写即可
> （`scripts/start-all.mjs` 会在启动时打印告警，但不会替你改 token）：
>
> ```powershell
> Copy-Item runtime\allbot.config.json runtime\allbot.config.json.bak   # 备份（gitignored）
> Remove-Item runtime\allbot.config.json                               # 下次 start-all 重新生成含新 token 的配置
> ```

## http 渠道入站（联调 / e2e）

入站必须带 `x-allbot-token`（值见 `runtime/allbot.config.json` 的 `http.channels[0].accounts[0].token`），
`sender` 必须是对象：

```json
POST http://127.0.0.1:8790/inbound
x-allbot-token: <runtime/allbot.config.json 里的 token>
content-type: application/json

{
  "messageId": "msg_example_001",
  "conversationId": "conv_example_001",
  "sender": { "id": "user_a", "name": "测试用户 A" },
  "content": "你好，这是一条对接测试",
  "attachments": []
}
```

无 token / token 错误 → `401`。不要把 `from: { id, name }` 当 sender：provider-http 会把它
字符串化成 `[object Object]`，Chatwoot 里就会显示成 `[object Object]`。

## 启动 / 停止

```powershell
cd F:\work\wechat\project\unified-console-app\unified-console
node scripts/start-all.mjs          # 启动 4 个服务并等待就绪
node scripts/health.mjs             # 健康检查（JSON，任一失败退出 1）
node scripts/stop-all.mjs           # 停止由脚本启动的进程
```

默认 AllBot 根目录是本目录的上一级（`unified-console-app/`）；如沿用已有运行数据，可用 `CONSOLE_RUNTIME_DIR`、`ALLBOT_MEDIA_DIR`、`WXIPAD_GATEWAY_DIR` 指向现有数据目录。

UI：<http://127.0.0.1:6178/app/accounts/1/dashboard>；控制台：侧边栏「统一控制台」（8 项）。

## 清理联调会话（测试数据）

渠道账号页（`/app/accounts/1/console/channels`）右上角的「清理联调会话」打开的是说明弹窗，
不提供在线删除；实际清理用仓库脚本，先干跑再真删：

```powershell
node scripts/reset-conversations.mjs          # 干跑：只读列出将清理的表与行数
node scripts/reset-conversations.mjs --yes    # 真删：停服 → 备份 → 删数据 → VACUUM → 重启
```

`--yes` 不可逆，只清空「会话/消息/事件/出站」白名单表（保留表结构与渠道/账号配置），
删除前自动备份到 `runtime/backups/allbot-<时间戳>.db`。自定义 runtime 目录时，脚本与
`start-all` 一样读 `CONSOLE_RUNTIME_DIR`。

## 知识库向量库：本地 SQLite，云端 pgvector

- **本地/单机默认**：SkyBot Host 内置 `sqlite` 向量库后端（`vdb.use: sqlite`），数据在
  `runtime/skybot/data/sqlite/vectors.sqlite3`，同目录 `vectors.fts.sqlite3` 为 SQLite FTS5 全文索引。
  向量距离由 `sqlite-vec` 计算，全文/混合检索复用 SQLite FTS5（中文 bigram + BM25 + RRF）。
  **本地启动不再启动任何 PostgreSQL 进程**。
- **云端/共享 PostgreSQL**：`vdb.use: pgvector`（可配 `use_business_database: true` 复用业务库）。
  仅当后端为 pgvector 且未使用托管/共享 PostgreSQL 时，`start-all` 才会调用
  `scripts/ensure-pgvector.mjs` 启动嵌入式 PG；可用 `CONSOLE_VDB_BACKEND=pgvector` 显式选择。

本地配置（`runtime/skybot/data/config.yaml`）：

```yaml
vdb:
    use: sqlite
    sqlite:
        path: 'data/sqlite/vectors.sqlite3'
```

kit venv 需要 `sqlite-vec`（`skybot-kit/pyproject.toml` 已声明）：

```powershell
uv pip install --python "skybot-kit\.venv\Scripts\python.exe" "sqlite-vec>=0.1.9"
```

从旧 pgvector 迁移（一次性脚本，默认 dry-run；`--apply` 才写入 SQLite；目标集合已有数据时需 `--replace`）：

```powershell
$env:CONSOLE_RUNTIME_DIR = "F:\work\wechat\project\rt"
$py = "skybot-kit\.venv\Scripts\python.exe"
& $py scripts\migrate-kb-pgvector-to-sqlite.py --dry-run
& $py scripts\migrate-kb-pgvector-to-sqlite.py --apply `
    --backup-dir F:\work\wechat\output\artifacts --export-source F:\work\wechat\output\artifacts\kb-pgvector-export.json
# 然后把 config.yaml 的 vdb.use 改为 sqlite（先停/重启 SkyBot），再停掉嵌入式 PG：
#   node scripts/pg-embedded.mjs stop
```

迁移只迁移 SkyBot 数据库里仍存在的知识库；已删除知识库的孤儿向量会跳过。嵌入模型通过控制台
「系统设置 → 词向量模型」配置 OpenAI 兼容接口（内置本地 ONNX 嵌入模型已移除）。

pgvector（云端）配置示例：

```yaml
vdb:
    use: pgvector
    pgvector:
        host: 127.0.0.1
        port: 55433
        database: skybot
        user: postgres
        password: postgres        # 托管环境请使用真实连接配置
        use_business_database: false
```

嵌入式 pgvector 仅作显式回退（`CONSOLE_VDB_ENGINE=embedded|docker`，用
`node scripts/ensure-pgvector.mjs` 或 `CONSOLE_VDB_BACKEND=pgvector node scripts/start-all.mjs`）：
数据目录 `runtime/pgdata`、端口 55433。**默认本地启动不会调用它**。

验收：`node tests/kb-pgvector.test.mjs`（云端/pgvector 后端：建库 → 上传 → 入库 ready → retrieve 200）；
SQLite 后端单测：`skybot-kit/.venv/Scripts/python.exe -m pytest skybot-kit/tests/test_vector_sqlite.py -q`。

## 使用要点

- **渠道**：侧边栏「渠道账号」→ 20 渠道目录 → 「绑定账号」（form / qr / browser / external）。真实凭据只写入 `runtime/allbot.config.json`，不会提交。
- **会话**：Chatwoot 原生收件箱/会话；发消息走适配层 → AllBot Outbox → 渠道。
- **AI 托管 / 自动回复**：侧边栏「AI 托管」→ 新建规则 = 关键词自动回复规则（渠道 + 可选账号、匹配方式：包含触发词 / 完全一致、触发词列表、固定回复内容、启用）。用户消息命中后立即发送对应固定回复，不调用模型；同一渠道/账号可配置多条规则。页面只保留自动回复规则列表与调用审计；旧版「智能体自动回复规则」区块与「会话覆盖」面板已移除（旧渠道 → 智能体绑定仍可按后台兼容逻辑工作，可在「智能体」页查看）。
  - 自动回复规则 API：`GET/POST /api/console/auto-replies`、`PUT/DELETE /api/console/auto-replies/:id`。
  - 调用审计 API：`GET /api/console/ai/events?page=<页码>&limit=<每页条数>&conversationId=<会话 UUID>`，返回 `events/page/perPage/total/totalPages`；页面支持按对话筛选与分页（每页 10/20/50/100）。
  - 真实模型在「系统设置」填 OpenAI 兼容 `baseUrl/model/apiKey`（只写不回显）；`mock` 仅联调用。
- **智能体 / 知识库 / 定时任务 / 扩展**：分别对应 SkyBot 的 bots/pipelines、KB、schedules、extensions；插件运行时/引擎缺失时页面会明确提示，不会伪造成功。

## 测试

```powershell
node tests/e2e/run.mjs                 # 全栈 E2E（服务需已启动）
npm test                               # = node --test --test-isolation=none "tests/*.test.mjs"
node tests/e2e/run.mjs --skip-browser  # 无 Edge CDP 时跳过浏览器段
node tests/e2e/run.mjs --only=E        # 只跑浏览器段
```

证据：`output\test-reports\unified-console-verification-*.{json,md}`、`output\screenshots\`、`logs\`。

## 故障排查

| 现象 | 处理 |
|---|---|
| `plugin_runtime_connected=false`、扩展/知识库 503 | 多为上次异常退出残留的 5401/5410 端口占用：先 `node scripts/stop-all.mjs`，确认 5400/5401/5410 无监听后再启动 |
| SkyBot 启动报 `SkyBot instance UUID does not match` | `runtime/skybot` 与 seed 实例 ID 不一致：删掉 `runtime/skybot` 后重新 `start-all`（会从 seed 复制） |
| 8787 端口被占用 | 本机已有其他 AllBot 实例；改 `CONSOLE_ALLBOT_PORT` 并同步 `runtime/console.json` 的 `allbot.baseUrl` |
| 知识库建库/入库 503、检索为空 | 本地确认 `vdb.use: sqlite` 且 kit venv 已装 `sqlite-vec`；云端 pgvector 确认 PG 可用并核对 `vdb.use: pgvector` |
| 没有嵌入模型 / embedding bootstrap 返回 400 | 在「系统设置 → 词向量模型（Embedding）」配置 OpenAI 兼容 Base URL 与模型名（已移除内置本地 ONNX 模型） |

## 目录

```text
adapter/src/
  allbot/      AllBot 客户端（注册/验证码登录/CSRF/SSE）
  chatwoot/    Chatwoot 兼容 API 与结构映射
  channels/    20 渠道目录、登录流与账号代理
  skybot/     六功能代理
  ai/          AI 托管引擎、Provider、去重
  routes/      路由模块（server 自动发现）
ui/            Chatwoot 复制件 + routes/console（8 个控制台页面）
scripts/       start-all / stop-all / health
tests/         单元、集成、e2e
skybot-kit/   内嵌 SkyBot kit 源码（Apache-2.0）
runtime/       运行数据（gitignored）
```

## 许可与边界

- AllBot 源码位于本仓库根目录（AllBot，MIT），统一控制台位于本目录；本分支为统一控制台整合专用分支，不是 AllBot 上游主干。
- SkyBot kit 源码内嵌在 `skybot-kit/`（Apache-2.0），保留上游 `LICENSE` / `NOTICE`。
- Chatwoot UI 复制件位于 `ui/`（MIT，许可证见 `ui/LICENSE`）；未复制 `enterprise/`。
- 隐私：真实渠道凭据/聊天数据只在 `runtime/`；文档、日志、提交不包含真实账号。
