// 左上角内联搜索与外观页字体规范的回归测试。
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DASHBOARD = 'ui/app/javascript/dashboard';
const read = relative => readFileSync(path.join(ROOT, relative), 'utf8');

test('左上角搜索组件替换跳转链接，并调用现有三类搜索接口', () => {
  const sidebar = read(`${DASHBOARD}/components-next/sidebar/Sidebar.vue`);
  assert.match(sidebar, /import SidebarSearch from/);
  assert.match(sidebar, /<SidebarSearch/);
  assert.doesNotMatch(
    sidebar,
    /:to="\{ name: 'search' \}"|:to="\{ name: 'search'\}"/,
    '侧栏搜索不应再跳独立搜索页'
  );

  const componentPath = path.join(
    ROOT,
    `${DASHBOARD}/components-next/sidebar/SidebarSearch.vue`
  );
  assert.ok(existsSync(componentPath), 'SidebarSearch.vue 不存在');
  const component = readFileSync(componentPath, 'utf8');
  assert.match(component, /SearchAPI\.conversations/);
  assert.match(component, /SearchAPI\.contacts/);
  assert.match(component, /SearchAPI\.messages/);
  assert.match(component, /@keydown/);
  assert.match(component, /aria-label="搜索会话、消息、联系人或菜单"/);
  assert.match(
    component,
    /<input[\s\S]{0,500}reset-base[\s\S]{0,500}>/
  );
});

test('内联搜索结果按会话、联系人、消息、菜单分组并保留扁平索引', async () => {
  const helpers = await import(
    pathToFileURL(
      path.join(
        ROOT,
        `${DASHBOARD}/components-next/sidebar/sidebar-search.js`
      )
    ).href
  );
  const sections = helpers.buildSearchSections({
    conversations: [
      { id: 11, contact: { name: 'Alice' } },
      { id: 12, contact: { name: 'Bob' } },
    ],
    contacts: [{ id: 21, name: 'Carol' }],
    messages: [
      { id: 31, conversation_id: 11, content: '一' },
      { id: 32, conversation_id: 11, content: '二' },
      { id: 33, conversation_id: 11, content: '三' },
      { id: 34, conversation_id: 11, content: '四' },
      { id: 35, conversation_id: 11, content: '五' },
      { id: 36, conversation_id: 11, content: '六' },
    ],
    menus: [
      {
        id: 'menu-settings-appearance',
        label: '外观',
        pathLabel: '设置',
        to: { name: 'settings_appearance_index', params: { accountId: 1 } },
      },
      {
        id: 'menu-help-channels',
        label: '渠道绑定指南',
        pathLabel: '帮助中心',
        to: { name: 'console_help_channels', params: { accountId: 1 } },
      },
    ],
  });

  assert.deepEqual(
    sections.map(section => section.title),
    ['会话', '联系人', '消息', '菜单']
  );
  assert.deepEqual(
    sections.map(section => section.rows.length),
    [2, 1, 4, 2],
    '消息只展示前 4 条；菜单只展示前 5 条，避免下拉过长'
  );
  assert.equal(sections[1].rows[0].flatIndex, 2);
  assert.deepEqual(
    helpers.flattenSearchSections(sections).map(row => row.flatIndex),
    [0, 1, 2, 3, 4, 5, 6, 7, 8]
  );
});

test('空分组不渲染，结果路径直接指向会话或联系人', async () => {
  const helpers = await import(
    pathToFileURL(
      path.join(
        ROOT,
        `${DASHBOARD}/components-next/sidebar/sidebar-search.js`
      )
    ).href
  );
  const sections = helpers.buildSearchSections({
    conversations: [],
    contacts: [{ id: 21, name: 'Carol' }],
    messages: [],
  });
  assert.equal(sections.length, 1);
  assert.equal(sections[0].key, 'contacts');

  assert.deepEqual(
    helpers.searchResultPath('1', {
      type: 'conversation',
      item: { id: 10 },
    }),
    { path: '/app/accounts/1/conversations/10', query: {} }
  );
  assert.deepEqual(
    helpers.searchResultPath('1', { type: 'contact', item: { id: 20 } }),
    { path: '/app/accounts/1/contacts/20', query: {} }
  );
  assert.deepEqual(
    helpers.searchResultPath('1', {
      type: 'message',
      item: { id: 30, conversation_id: 10 },
    }),
    {
      path: '/app/accounts/1/conversations/10',
      query: { messageId: 30 },
    }
  );
});

test('菜单搜索只返回可跳转的叶子项，并匹配父级菜单名称', async () => {
  const helpers = await import(
    pathToFileURL(
      path.join(
        ROOT,
        `${DASHBOARD}/components-next/sidebar/sidebar-search.js`
      )
    ).href
  );
  const homeTo = { name: 'home', params: { accountId: 1 } };
  const menuItems = [
    { name: 'Inbox', label: '我的收件箱', to: homeTo },
    {
      name: 'Conversation',
      label: '会话',
      children: [
        { label: '所有会话', to: homeTo },
        { label: '未处理', to: { name: 'conversation_unattended' } },
      ],
    },
    {
      name: 'Console',
      label: '渠道配置',
      children: [
        {
          label: '渠道账号',
          icon: 'i-lucide-plug',
          to: { name: 'console_channels', params: { accountId: 1 } },
        },
      ],
    },
    {
      name: 'AiConfig',
      label: 'AI 配置',
      children: [
        {
          label: '智能体',
          icon: 'i-lucide-bot',
          to: { name: 'console_agents', params: { accountId: 1 } },
        },
      ],
    },
  ];

  const byChannel = helpers.searchMenuItems(menuItems, '渠道');
  assert.equal(byChannel.length, 1);
  assert.equal(byChannel[0].label, '渠道账号');
  assert.equal(byChannel[0].pathLabel, '渠道配置');
  assert.equal(byChannel[0].icon, 'i-lucide-plug');

  assert.deepEqual(
    helpers.searchMenuItems(menuItems, 'AI').map(item => item.label),
    ['智能体'],
    '输入父级菜单名也要能找到其下可跳转的菜单'
  );
  assert.deepEqual(helpers.searchMenuItems(menuItems, '不存在的菜单'), []);
  assert.deepEqual(helpers.searchMenuItems(menuItems, '  '), []);

  const menuTo = { name: 'settings_appearance_index', params: { accountId: 1 } };
  assert.deepEqual(
    helpers.searchResultPath('1', { type: 'menu', item: { to: menuTo } }),
    menuTo
  );
});

test('外观页字体层级与控制台页面统一', () => {
  const page = read(
    `${DASHBOARD}/routes/dashboard/settings/appearance/Index.vue`
  );
  assert.doesNotMatch(page, /BaseSettingsHeader/);
  assert.match(page, /text-2xl font-semibold/);
  assert.match(page, /text-base font-medium/);
  assert.match(page, /text-xs text-n-slate-11/);
});
