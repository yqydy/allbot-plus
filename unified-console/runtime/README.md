# runtime 目录说明

适配层与三服务的本地运行数据都落在这里。**整个 `runtime/` 不进入版本库（gitignore）**。

| 路径 | 用途 |
| --- | --- |
| `allbot.config.json` | AllBot 渠道配置，含真实凭据；首次 `scripts/start-all.mjs` 生成 http 渠道模板 |
| `allbot.db` | AllBot SQLite（会话、消息、Outbox、事件） |
| `console.db` | 适配层 SQLite（ID 映射、绑定规则、会话覆盖/状态、AI 审计、设置） |
| `console.json` | 适配层本地配置（端口、服务地址、模型与密钥），可选；不存在则用默认值 |
| `skybot/` | SkyBot kit 的 `--runtime-root`（data/、插件运行时数据） |
| `logs/` | 适配层访问日志 `adapter.log`（>10MB 滚动为 `adapter.log.1`） |
| `pids/` | `scripts/start-all.mjs` 写入的 `{name}.json`（pid / startedAt / cmd），`stop-all.mjs` 读取 |

## 隐私红线

1. 真实账号、Cookie、`appSecret`、`token`、`encodingAesKey`、`deviceKey`、真实聊天内容**只能**出现在 `runtime/` 内，不得复制到文档、提交信息、截图或 `output/`。
2. 不要把 `runtime/` 下的任何文件 `git add`；示例与测试一律使用 `wxid_example_01`、`user_a` 这类占位符。
3. 日志与诊断需要贴出时，先去掉凭据与真实会话内容；打码不等于脱敏。
4. 需要重置本地状态时，先 `node scripts/stop-all.mjs`，再整体删除 `runtime/`；下次启动会重建配置与空库。