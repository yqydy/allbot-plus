// 隐藏对当前控制台无用的入口：侧栏排序菜单、消息签名按钮/提示、录音按钮、
// 扩展页插件市场入口（已禁用并移除）。
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI = path.join(ROOT, 'ui/app/javascript/dashboard');
const read = relative => readFileSync(path.join(UI, relative), 'utf8');

test('侧栏排序菜单已移除，分组条目只保留固定排序', () => {
  const sidebar = read('components-next/sidebar/Sidebar.vue');
  assert.doesNotMatch(sidebar, /sortOptions|activeSort|onSortChange|buildSortConfig/);
  assert.doesNotMatch(sidebar, /sidebarSortPreferences/);
  assert.doesNotMatch(sidebar, /SIDEBAR_SORT_SECTIONS/);
  assert.match(sidebar, /sortSidebarItems/);

  const separator = read('components-next/sidebar/SidebarGroupSeparator.vue');
  assert.doesNotMatch(separator, /SidebarSortMenu|sortOptions|activeSort|update-sort/);
  const subgroup = read('components-next/sidebar/SidebarSubGroup.vue');
  assert.doesNotMatch(subgroup, /sortOptions|activeSort|update-sort/);
  const popover = read('components-next/sidebar/SidebarCollapsedPopover.vue');
  assert.doesNotMatch(popover, /SidebarSortMenu|sortToggle|sortOptions/);
  assert.equal(
    existsSync(path.join(UI, 'components-next/sidebar/SidebarSortMenu.vue')),
    false,
    'SidebarSortMenu.vue 应已删除'
  );
});

test('聊天输入区移除录音按钮、消息签名按钮与未设置签名提示', () => {
  const bottom = read('components/widgets/WootWriter/ReplyBottomPanel.vue');
  assert.doesNotMatch(bottom, /i-ph-microphone/);
  assert.doesNotMatch(bottom, /i-ph-signature/);
  assert.doesNotMatch(bottom, /showAudioRecorderButton|showMessageSignatureButton/);
  assert.doesNotMatch(bottom, /toggleMessageSignature|signatureToggleTooltip/);

  const replyBox = read('components/widgets/conversation/ReplyBox.vue');
  assert.doesNotMatch(replyBox, /MessageSignatureMissingAlert/);
  assert.doesNotMatch(replyBox, /allow-signature/);
  assert.doesNotMatch(replyBox, /:signature="messageSignature"/);
  assert.match(replyBox, /控制台不提供个人消息签名设置/);
  assert.doesNotMatch(replyBox, /:show-audio-recorder=|:toggle-audio-recorder=/);
});

test('扩展页已移除插件市场入口与市场组件', () => {
  const extensions = read('routes/console/pages/ExtensionsPage.vue');
  assert.doesNotMatch(extensions, /MARKET_INSTALL_ENTRY_ENABLED|MarketplaceDrawer|BootstrapPanel|from .*marketplace\//);
  assert.doesNotMatch(extensions, /插件市场|从市场安装/);
  assert.equal(
    existsSync(path.join(UI, 'routes/console/components/skybot/marketplace')),
    false,
    'marketplace 组件目录应已删除',
  );
});
