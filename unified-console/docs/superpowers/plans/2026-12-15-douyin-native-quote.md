# 抖音原生引用 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement task-by-task.

**Goal:** 抖音引用消息通过无头 Edge（优先）/Chrome 网页版 RPA 点击「回复」后发送，生成原生引用块。

**Architecture:** 适配层写入引用任务 → AllBot ESM 路径经 preload shim 分派到 RPA daemon → daemon 在兼容 AllBot 状态文件的 HTTP 服务中执行网页 UI 自动化；普通消息/媒体保持原流程。

**Tech Stack:** Node 24 ESM、playwright-core（复用 `F:/work/news/scripts/douyin-rpa/node_modules/playwright-core`）、AllBot `rpa-daemon.json` 兼容协议、`node:test`。

**Spec:** `docs/superpowers/specs/2026-12-15-douyin-native-quote-design.md`

## Global Constraints

- 不修改 `F:\work\news` 源码、不修改 AMS 协议。
- Edge 优先，Chrome 可工作；默认无头，不弹命令行窗口。
- 真实发送前先 dry-run；日志/文档不写真实聊天内容与账号。

## Tasks

- [x] **Task 1: 引用任务模块** — `adapter/src/chatwoot/douyin-quote-jobs.mjs`：任务写入、按 peerName/正文后缀查找、过期清理。测试：`tests/douyin-quote-jobs.test.mjs`。
- [x] **Task 2: 适配层任务登记** — `adapter/src/chatwoot/douyin-quote.mjs` 与 `routes.mjs`：Chatwoot 抖音纯文本引用发送前登记任务，失败时删除。测试：`tests/douyin-quote-prepare.test.mjs`。
- [x] **Task 3: AllBot 预加载分派** — `scripts/allbot-child-shim.cjs` + `douyin-bridge-quote-force-rpa.mjs` + `douyin-rpa-unavailable.mjs`。测试：`tests/allbot-child-shim.test.mjs`。
- [x] **Task 4: Edge/Chrome RPA daemon** — `scripts/douyin-edge-rpa.mjs`、`scripts/douyin-rpa-login.mjs`：兼容状态文件、无头浏览器自动选择、原生引用流程、`dryRun`。
- [x] **Task 5: 服务管理** — `start-all.mjs` / `stop-all.mjs` 注册 `douyin-rpa` 服务与查询目录环境变量。
- [x] **Task 6: 验证** — dry-run 经 Edge 与 Chrome 均通过（不发送，消息列表数量不变）；全量 `npm test` 323/323 通过；真实发送待用户确认后在控制台验证。
- [x] **Task 7: 交接文档** — 更新 `markdown/unified-console-handover.md`、`markdown/unified-console-project-handover.md`、`output/test-reports/unified-console-channel-env-2026-12-15.md`。
