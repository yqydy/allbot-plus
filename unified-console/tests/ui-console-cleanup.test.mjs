// 本轮四项界面修改的静态契约：
//   1. 会话右键菜单不再提供分配标签/客服代表/团队入口；
//   2. 优先级标记带彩色颜色（紧急红/高橙/中蓝/低青）与中文标签；
//   3. 报表日期选择器与时长中文化；
//   4. 系统设置底部不再有诊断与危险区。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = relative => readFileSync(path.join(ROOT, relative), 'utf8');

const CONTEXT_MENU = read(
  'ui/app/javascript/dashboard/components/widgets/conversation/contextMenu/Index.vue',
);
const PRIORITY = read(
  'ui/app/javascript/dashboard/components-next/Conversation/ConversationCard/CardPriorityIcon.vue',
);
const DATE_HELPER = read(
  'ui/app/javascript/dashboard/components/ui/DatePicker/helpers/DatePickerHelper.js',
);
const DATE_BUTTON = read(
  'ui/app/javascript/dashboard/components/ui/DatePicker/components/DatePickerButton.vue',
);
const SUMMARY_REPORTS = read(
  'ui/app/javascript/dashboard/routes/dashboard/settings/reports/components/SummaryReports.vue',
);
const SETTINGS = read(
  'ui/app/javascript/dashboard/routes/console/pages/SettingsPage.vue',
);
const GENERAL_SETTINGS = read(
  'ui/app/javascript/dashboard/routes/dashboard/settings/appearance/Index.vue',
);
const EXTENSIONS = read(
  'ui/app/javascript/dashboard/routes/console/pages/ExtensionsPage.vue',
);

test('会话右键菜单已移除分配标签/客服代表/团队入口，保留优先级', () => {
  for (const token of [
    'ASSIGN_LABEL',
    'ASSIGN_AGENT',
    'ASSIGN_TEAM',
    'labelMenuConfig',
    'agentMenuConfig',
    'teamMenuConfig',
    'MENU.LABEL',
    'MENU.AGENT',
    'MENU.TEAM',
  ]) {
    assert.doesNotMatch(
      CONTEXT_MENU,
      new RegExp(token.replace('.', '\\.')),
      `右键菜单仍包含 ${token}`,
    );
  }
  assert.match(CONTEXT_MENU, /priorityConfig/);
  assert.match(CONTEXT_MENU, /assignPriority\(option\.key\)/);
});

test('优先级标记带颜色与中文标签：紧急红、高橙、中蓝、低青', () => {
  assert.match(PRIORITY, /URGENT\][\s\S]*?bg-n-ruby-3 text-n-ruby-11/);
  assert.match(PRIORITY, /HIGH\][\s\S]*?bg-n-amber-3 text-n-amber-11/);
  assert.match(PRIORITY, /MEDIUM\][\s\S]*?bg-n-blue-3 text-n-blue-11/);
  assert.match(PRIORITY, /LOW\][\s\S]*?bg-n-teal-3 text-n-teal-11/);
  assert.match(PRIORITY, /CONVERSATION\.PRIORITY\.OPTIONS\.URGENT/);
  assert.match(PRIORITY, /data-test-id="conversation-priority"/);
});

test('报表日期选择器使用中文月份/星期与中文日期区间', () => {
  assert.match(DATE_HELPER, /date-fns\/locale\/zh-CN/);
  for (const label of ['一', '二', '三', '四', '五', '六', '日']) {
    assert.match(DATE_HELPER, new RegExp(`label: '${label}'`));
  }
  assert.match(DATE_HELPER, /format\(currentDate, 'MMMM', \{ locale: zhCN \}\)/);
  assert.doesNotMatch(DATE_BUTTON, /Select a date range/);
  assert.match(DATE_BUTTON, /选择日期范围/);
  assert.match(DATE_BUTTON, /yyyy年M月d日/);
});

test('报表表格时长改用中文格式化，不再使用 @chatwoot/utils 的英文 formatTime', () => {
  assert.doesNotMatch(SUMMARY_REPORTS, /formatTime\s*\}?\s*from\s*'@chatwoot\/utils'/);
  assert.match(SUMMARY_REPORTS, /formatDurationCN/);
  assert.match(SUMMARY_REPORTS, /renderAvgTime/);
});

test('系统设置底部已删除诊断与危险区两块', () => {
  for (const token of [
    'title="诊断"',
    'title="危险区"',
    '下载诊断 JSON',
    '查看当前状态 JSON',
    'downloadDiagnostics',
    'JsonViewer',
    'runtime/logs/adapter.log',
    'runtime/console.db',
  ]) {
    assert.ok(!SETTINGS.includes(token), `系统设置仍包含 ${token}`);
  }
  assert.ok(!SETTINGS.includes('title="服务地址"'), '系统设置仍显示服务地址卡片');
  assert.ok(!SETTINGS.includes('title="本地 AllBot 账号"'), '系统设置仍显示本地 AllBot 账号卡片');
  assert.ok(!SETTINGS.includes('serviceRows'), '服务地址检测逻辑应已移除');
  assert.ok(SETTINGS.includes('词向量模型'));
});

test('通用设置页合并外观与对话发送方式，并复用现有 UI 设置持久化', () => {
  assert.match(GENERAL_SETTINGS, /<h1 class="text-2xl font-semibold text-n-slate-12">通用<\/h1>/);
  assert.match(GENERAL_SETTINGS, />\s*对话\s*</);
  assert.match(GENERAL_SETTINGS, />\s*发送方式\s*</);
  assert.match(GENERAL_SETTINGS, /Enter 发送时用 Shift\+Enter 换行；Ctrl\+Enter 发送时 Enter 仅换行。/);
  assert.match(GENERAL_SETTINGS, /key: 'enter', label: 'Enter'/);
  assert.match(GENERAL_SETTINGS, /key: 'cmd_enter', label: 'Ctrl\+Enter'/);
  assert.match(GENERAL_SETTINGS, /isEditorHotKeyEnabled\('cmd_enter'\)/);
  assert.match(GENERAL_SETTINGS, /updateUISettings\(\{ editor_message_key: key \}\)/);
  assert.match(GENERAL_SETTINGS, /:aria-checked="sendKey === option\.key"/);
  assert.ok(!SETTINGS.includes('输入框的发送方式'), '发送方式已迁出系统设置页');
});

test('扩展页已移除插件市场与一键推荐安装面板', () => {
  assert.doesNotMatch(EXTENSIONS, /BootstrapPanel|MarketplaceDrawer|recommendedReady|MARKET_INSTALL_ENTRY_ENABLED/);
});
