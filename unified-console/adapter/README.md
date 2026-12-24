# adapter（适配层）

- 单用户本地 BFF，Node 24 内置模块（`node:http` / `node:sqlite` / `fetch`），无第三方依赖，入口 `src/server.mjs`。
- 启动时扫描 `src/routes/*.mjs`，每个模块导出 `name` 与 `register({ route, config, store, allbot, skybot, log })`；模块名与 `METHOD + path` 重复会在启动时报错。
- 公共模块：`router.mjs`（`:param` 路由）、`http.mjs`（JSON/Cookie/proxy/静态文件）、`config.mjs`、`store.mjs`（`runtime/console.db`）、`ids.mjs`（UUID ↔ 数字 ID）。
- `allbot/client.mjs`、`skybot/client.mjs` 分别由 adapter-core / skybot-api 维护；foundation 约定二者的导出签名与 `health()` 契约。
- 访问日志 `runtime/logs/adapter.log`（单文件 >10MB 滚动为 `.1`），配置合并顺序：默认值 < `runtime/console.json` < 环境变量。

## 端口

| 服务 | 地址 |
| --- | --- |
| Adapter（本目录） | `http://127.0.0.1:6180` |
| UI dev（Vite 代理 `/api`、`/auth` 到此） | `http://127.0.0.1:6178` |
| AllBot | `http://127.0.0.1:8788` |
| SkyBot kit | `http://127.0.0.1:8789` |
| http 渠道入站 | `http://127.0.0.1:8790` |

## 启动

```bash
node scripts/start-all.mjs          # 启动全部（加 --no-ui 跳过 UI）
node adapter/src/server.mjs         # 只启适配层
node scripts/health.mjs             # 四服务健康检查（JSON）
node scripts/stop-all.mjs           # 按 runtime/pids/*.json 停止
```

环境变量：`CONSOLE_PORT`、`CONSOLE_ALLBOT_URL`、`CONSOLE_SKYBOT_URL`、`CONSOLE_UI_URL`。
