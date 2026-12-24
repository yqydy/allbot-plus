// 定时发送渠道消息页面与外观设置入口的界面约定。
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = relative => readFileSync(path.join(ROOT, relative), 'utf8');
const exists = relative => existsSync(path.join(ROOT, relative));
const CONSOLE = 'ui/app/javascript/dashboard/routes/console';
const DASHBOARD = 'ui/app/javascript/dashboard';
const stripComments = source =>
  source
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

test('定时发送页面改用本地定时消息 API，旧 SkyBot 调度界面已移除', () => {
  const page = read(`${CONSOLE}/pages/SchedulesPage.vue`);
  assert.match(page, /\/api\/console\/scheduled-messages/);
  assert.match(page, /ScheduledMessageDrawer/);
  assert.match(page, /定时发送/);
  const visible = stripComments(page);
  assert.doesNotMatch(visible, /api\.skybot|ScheduleCreateDrawer|ScheduleRunsDrawer|box_script|立即执行/);

  assert.equal(
    exists(`${CONSOLE}/components/skybot/ScheduleCreateDrawer.vue`),
    false,
    '旧的新建调度任务抽屉应已删除'
  );
  assert.equal(
    exists(`${CONSOLE}/components/skybot/ScheduleRunsDrawer.vue`),
    false,
    '旧的运行历史抽屉应已删除'
  );

  const sidebar = read(`${DASHBOARD}/components-next/sidebar/Sidebar.vue`);
  const start = sidebar.indexOf("name: 'Console'");
  const block = sidebar.slice(start, start + 2600);
  assert.match(block, /label: '定时发送'/);
  assert.doesNotMatch(block, /label: '定时任务'/);
});

test('定时发送抽屉可修改渠道、会话、内容与时间（单次/每天/每周）', () => {
  const file = `${CONSOLE}/components/scheduled-messages/ScheduledMessageDrawer.vue`;
  assert.ok(exists(file), '缺少定时发送抽屉');
  const source = read(file);
  for (const text of [
    '渠道账号',
    '目标会话',
    '消息内容',
    '发送计划',
    '单次发送',
    '每天发送',
    '每周发送',
    '发送时间',
    '/api/console/scheduled-messages/targets',
  ]) {
    assert.ok(source.includes(text), `定时发送抽屉缺少「${text}」`);
  }
  assert.match(source, /api\.put\(/);
  assert.match(source, /api\.post\(/);
});

test('定时发送路由已注册并支持目标/CRUD/立即发送/暂停恢复', () => {
  const route = read('adapter/src/routes/scheduled-messages.mjs');
  for (const path of [
    '`${PREFIX}/targets`',
    '`${PREFIX}/:id`',
    '`${PREFIX}/:id/run`',
    '`${PREFIX}/:id/pause`',
    '`${PREFIX}/:id/resume`',
  ]) {
    assert.ok(route.includes(path), `scheduled-messages 路由缺少 ${path}`);
  }
  assert.match(route, /createScheduledMessageScheduler/);
});

test('设置组使用通用入口，合并页面包含外观与对话设置', () => {
  const sidebar = read(`${DASHBOARD}/components-next/sidebar/Sidebar.vue`);
  const settingsStart = sidebar.lastIndexOf("name: 'Settings'");
  assert.ok(settingsStart > -1, '找不到 Settings 分组');
  const settingsBlock = sidebar.slice(settingsStart, settingsStart + 2600);
  assert.match(settingsBlock, /label: '通用'/);
  assert.match(settingsBlock, /settings_appearance_index/);

  const routesIndex = read(`${DASHBOARD}/routes/index.js`);
  assert.match(routesIndex, /'settings_appearance_index'/);

  const settingsRoutes = read(`${DASHBOARD}/routes/dashboard/settings/settings.routes.js`);
  assert.match(settingsRoutes, /appearance\.routes/);
  assert.match(settingsRoutes, /\.\.\.appearance\.routes/);

  const routeFile = read(
    `${DASHBOARD}/routes/dashboard/settings/appearance/appearance.routes.js`
  );
  assert.match(routeFile, /settings_appearance_index/);
  assert.match(routeFile, /settings\/appearance/);

  const page = read(`${DASHBOARD}/routes/dashboard/settings/appearance/Index.vue`);
  for (const text of [
    '主题',
    '浅色',
    '深色',
    '跟随系统',
    '字号大小',
    '紧凑',
    '标准',
    '大',
    '展开导航栏',
    '对话',
    '发送方式',
    'Enter',
    'Ctrl+Enter',
  ]) {
    assert.ok(page.includes(text), `通用页缺少「${text}」`);
  }
  assert.match(page, /COLOR_SCHEME/);
  assert.match(page, /font_size/);
  assert.match(page, /sidebar_width/);
  assert.match(page, /setColorTheme/);
  assert.match(page, /editor_message_key/);
});

test('侧栏宽度与界面偏好可持久化并立即响应', () => {
  const provider = read(
    `${DASHBOARD}/components-next/sidebar/provider.js`
  );
  assert.match(provider, /watch\([\s\S]{0,120}sidebar_width/);
  assert.match(provider, /sidebarWidth\.value = clamped/);

  const adapterRoutes = read('adapter/src/chatwoot/routes.mjs');
  assert.match(adapterRoutes, /UI_SETTINGS_KEY/);
  assert.match(adapterRoutes, /writeUiSettings\(profile\.ui_settings\)/);
});
