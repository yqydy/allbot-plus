# 统一控制台界面清理与渠道指南实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 让全局搜索可用，统一未处理/未读口径，移除新建会话入口，并提供基于真实渠道目录的帮助中心指南。

**Architecture:** 搜索与未读报表口径改动集中在适配层 `chatwoot/routes.mjs`、`map.mjs`、`reports.mjs`；新建会话入口清理与渠道指南是 UI 改动，指南复用 `/api/console/channels` 元数据，不新增后端。

**Tech Stack:** Node 24 ESM、node:test、Vue 3、Vue Router、Vuex、Vite、Tailwind。

**Spec:** `docs/superpowers/specs/2026-12-22-console-ui-cleanup-and-channel-help-design.md`

## Global Constraints

- 保持“我的收件箱 / 会话”的层级与位置不变。
- 不修改真实运行数据；不把真实凭据/会话写进测试、文档或截图。
- 分支 `unified-console` 不回合并 `main`；禁止 `git add -A`。
- 改 UI 后必须重建 `ui/dist-standalone`，改 adapter 后必须重启 adapter 再实机验证。

## File Map

- Modify: `unified-console/adapter/src/chatwoot/routes.mjs` — 搜索路由与页面加载。
- Modify: `unified-console/adapter/src/chatwoot/map.mjs` — 未读指标口径与可复用状态计算。
- Modify: `unified-console/adapter/src/chatwoot/reports.mjs` — 智能体分组未读统计。
- Create: `unified-console/tests/search-and-unread.test.mjs` — 搜索端点、未读口径回归。
- Modify: `unified-console/ui/.../components-next/sidebar/Sidebar.vue` — 移除铅笔入口，新增帮助中心指南入口。
- Modify: 联系人相关 4 个组件 — 移除新建会话按钮。
- Create: `unified-console/ui/.../routes/console/pages/ChannelHelpPage.vue` — 渠道绑定指南页。
- Modify: `unified-console/ui/.../routes/console/console.routes.js` — 新增 `console_help_channels` 路由。
- Create: `unified-console/tests/ui-inbox-cleanup-and-channel-help.test.mjs` — UI 静态契约测试。

---

### Task 1: 搜索接口（TDD）

**Files:**
- Modify: `adapter/src/chatwoot/routes.mjs`
- Test: `tests/search-and-unread.test.mjs`

- [ ] **Step 1: Write failing test** — 用假 `allbot` 与 `store` 创建 chatwoot layer，断言：
  - `/api/v1/accounts/1/search/conversations?q=alice` 返回一条含 `contact.name`、`inbox`、`id` 的会话；
  - `/api/v1/accounts/1/search/messages?q=hello` 返回含 `conversation_id`、`content` 的消息；
  - `/api/v1/accounts/1/search/contacts?q=alice` 返回联系人；
  - `/api/v1/accounts/1/search?q=alice` 返回组合结果；
  - 空查询返回空数据且不调用上游。
- [ ] **Step 2: Run test** — `node --test --test-isolation=none tests/search-and-unread.test.mjs`，确认失败原因是端点仍是空壳。
- [ ] **Step 3: Implement** — 在 `createChatwootLayer` 内新增搜索加载器与 `/search` 分发；复用 `conversationToChatwoot`、`contactFromSummary`、`messageToChatwoot`、`listInboxes`。会话摘要上限 200，消息正文读取最多最近 50 个会话，结果按最近活动倒序并按 page/pageSize 分页。
- [ ] **Step 4: Run test** — 同一命令，确认搜索断言全部通过。

### Task 2: 未处理 = 未读（TDD）

**Files:**
- Modify: `adapter/src/chatwoot/map.mjs`
- Modify: `adapter/src/chatwoot/reports.mjs`
- Test: `tests/search-and-unread.test.mjs`

- [ ] **Step 1: Add failing test** — `conversationMetrics` 在 resolved + unread 会话上 `unattended` 计数为 1；通过 stub store 调用 `createReportService(...).groupedMetrics()`，断言智能体分组表读取 console 已读状态而不是 `summary.unreadCount`。
- [ ] **Step 2: Run test** — 确认旧实现下断言失败。
- [ ] **Step 3: Implement** — `conversationMetrics` 去掉 open 前提；`groupedMetrics` 用 `conversationToChatwoot` 生成的未读状态，open 仍只统计 open。
- [ ] **Step 4: Run test** — 确认全部通过，并运行现有 `tests/conversation-query.test.mjs` 与 `tests/reports.test.mjs` 回归。

### Task 3: 移除新建会话入口

**Files:**
- Modify: `ui/app/javascript/dashboard/components-next/sidebar/Sidebar.vue`
- Modify: `ui/app/javascript/dashboard/components-next/Contacts/ContactsHeader/ContactHeader.vue`
- Modify: `ui/app/javascript/dashboard/components-next/Contacts/ContactsDetailsLayout.vue`
- Modify: `ui/app/javascript/dashboard/routes/dashboard/conversation/contact/ContactInfo.vue`
- Modify: `ui/app/javascript/dashboard/components-next/Contacts/ContactsHeader/ContactListHeaderWrapper.vue`
- Test: `tests/ui-inbox-cleanup-and-channel-help.test.mjs`

- [ ] **Step 1: Add failing UI test** — 断言现有 5 个组件不含 `ComposeConversation` 引用，且 `Sidebar.vue` 仍有会话/收件箱菜单。
- [ ] **Step 2: Run test** — 确认旧代码下失败。
- [ ] **Step 3: Implement** — 删除入口与不再使用的 import/prop；不删除回复框和 `NewConversation/` 组件源码。
- [ ] **Step 4: Run test** — 确认通过。

### Task 4: 帮助中心渠道绑定指南

**Files:**
- Create: `ui/app/javascript/dashboard/routes/console/pages/ChannelHelpPage.vue`
- Modify: `ui/app/javascript/dashboard/routes/console/console.routes.js`
- Modify: `ui/app/javascript/dashboard/components-next/sidebar/Sidebar.vue`
- Test: `tests/ui-inbox-cleanup-and-channel-help.test.mjs`

- [ ] **Step 1: Add failing UI test** — 断言帮助中心分组含“渠道绑定指南”、路由为 `console_help_channels`、页面从 `/api/console/channels` 取数并渲染 `steps/fields/callback`。
- [ ] **Step 2: Run test** — 确认旧代码下失败。
- [ ] **Step 3: Implement** — 新增页面：搜索框、分组筛选、渠道卡片/展开详情、字段与回调说明、去绑定链接；路由注册；侧栏帮助中心分组新增第一项。
- [ ] **Step 4: Run test** — 确认通过。

### Task 5: 构建与实机验收

- [ ] 运行相关 node 测试与 UI 测试。
- [ ] 运行 `node scripts/build-ui.mjs`，确认 exit 0。
- [ ] 重启 adapter，确认 `/api/console/channels` 与搜索端点。
- [ ] 用浏览器核对搜索、未处理报表、新建会话入口消失、帮助中心指南可操作。
- [ ] 记录证据到 `logs/`，不写入真实会话内容。
