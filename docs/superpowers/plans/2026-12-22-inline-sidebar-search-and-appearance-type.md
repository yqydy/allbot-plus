# 左上角内联搜索与外观页字体统一实施计划

**Goal:** 让左上角搜索在当前页内完成，并统一外观页的字体层级。

**Spec:** `docs/superpowers/specs/2026-12-22-inline-sidebar-search-and-appearance-type-design.md`

### Task 1: 搜索组件与结果路径（TDD）

- [ ] 写失败测试：`tests/ui-sidebar-inline-search.test.mjs` 覆盖结果分组顺序、空分组省略、会话/联系人/消息跳转路径、侧栏引用 `SidebarSearch` 而非搜索页链接。
- [ ] 运行测试确认失败。
- [ ] 新建 `components-next/sidebar/sidebar-search.js` 与 `SidebarSearch.vue`，在 `Sidebar.vue` 替换旧搜索链接。
- [ ] 运行测试，确认通过。

### Task 2: 外观页字体对齐

- [ ] 写失败测试：外观页不再引用 `BaseSettingsHeader`，页头使用 `text-2xl font-semibold`，设置项标题使用 `text-base font-medium`，说明使用 `text-xs`。
- [ ] 修改 `routes/dashboard/settings/appearance/Index.vue`。
- [ ] 运行测试，确认通过。

### Task 3: 构建与实机验收

- [ ] 运行全部 UI node 测试。
- [ ] 重建 UI：`node scripts/build-ui.mjs`。
- [ ] 浏览器实测：内联搜索结果与跳转、外观页字体计算值。
- [ ] 保存验证日志。
