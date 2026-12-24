// 界面清理与帮助中心渠道指南的回归约束。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DASHBOARD = 'ui/app/javascript/dashboard';
const read = relative => readFileSync(path.join(ROOT, relative), 'utf8');

test('新建会话入口已从侧栏与联系人页面移除，会话/收件箱菜单不动', () => {
  const files = [
    `${DASHBOARD}/components-next/sidebar/Sidebar.vue`,
    `${DASHBOARD}/components-next/Contacts/ContactsHeader/ContactHeader.vue`,
    `${DASHBOARD}/components-next/Contacts/ContactsDetailsLayout.vue`,
    `${DASHBOARD}/routes/dashboard/conversation/contact/ContactInfo.vue`,
    `${DASHBOARD}/components-next/Contacts/ContactsHeader/ContactListHeaderWrapper.vue`,
  ];
  for (const file of files) {
    assert.doesNotMatch(
      read(file),
      /ComposeConversation/,
      `${file} 仍引用新建会话编辑器`,
    );
  }
  const sidebar = read(files[0]);
  assert.match(sidebar, /SIDEBAR\.INBOX/);
  assert.match(sidebar, /SIDEBAR\.CONVERSATIONS/);
});

test('帮助中心新增渠道绑定指南路由与菜单入口', () => {
  const sidebar = read(`${DASHBOARD}/components-next/sidebar/Sidebar.vue`);
  assert.match(sidebar, /渠道绑定指南/);
  assert.match(sidebar, /console_help_channels/);

  const routes = read(`${DASHBOARD}/routes/console/console.routes.js`);
  assert.match(routes, /console_help_channels/);
  assert.match(routes, /ChannelHelpPage\.vue/);

  const page = read(`${DASHBOARD}/routes/console/pages/ChannelHelpPage.vue`);
  assert.match(page, /\/api\/console\/channels/);
  assert.match(page, /渠道绑定指南/);
});

test('渠道指南筛选按关键词与分组工作，并排除不展示的 API 渠道', async () => {
  const helpers = await import(
    pathToFileURL(
      path.join(
        ROOT,
        `${DASHBOARD}/routes/console/components/channels/channel-guide.js`,
      )
    ).href
  );
  const channels = [
    {
      id: 'feishu',
      label: '飞书',
      group: 'official',
      webVisible: true,
      loginKind: 'form',
      loginHint: '到飞书开放平台拿凭证',
      steps: ['创建企业自建应用'],
      fields: [{ label: 'AppID' }],
      notes: '长连接',
    },
    {
      id: 'wechat_ipad',
      label: '微信 iPad 网关',
      group: 'protocol',
      webVisible: true,
      loginKind: 'qr',
      loginHint: '用微信扫码登录',
      steps: ['启动网关'],
      fields: [],
      notes: '本机常驻',
    },
    {
      id: 'xianyu',
      label: '闲鱼',
      group: 'catbus',
      webVisible: true,
      loginKind: 'qr',
      loginHint: '用闲鱼 App 扫码登录',
      steps: ['先安装 catbus'],
      fields: [],
      notes: '',
    },
    {
      id: 'http',
      label: 'HTTP',
      group: 'generic',
      webVisible: false,
      loginKind: 'form',
      loginHint: '',
      steps: [],
      fields: [],
      notes: '',
    },
  ];

  assert.deepEqual(
    helpers.filterGuideChannels(channels, { query: '飞书' }).map(item => item.id),
    ['feishu'],
  );
  assert.deepEqual(
    helpers.filterGuideChannels(channels, { query: '扫码' }).map(item => item.id),
    ['wechat_ipad', 'xianyu'],
  );
  assert.deepEqual(
    helpers.filterGuideChannels(channels, { group: 'protocol' }).map(item => item.id),
    ['wechat_ipad', 'xianyu'],
  );
  assert.deepEqual(
    helpers.filterGuideChannels(channels, {}).map(item => item.id),
    ['feishu', 'wechat_ipad', 'xianyu'],
    'webVisible=false 的 API 渠道不进用户指南',
  );
});

test('渠道指南的回调说明区分本地回调与公网 HTTPS 回调', async () => {
  const helpers = await import(
    pathToFileURL(
      path.join(
        ROOT,
        `${DASHBOARD}/routes/console/components/channels/channel-guide.js`,
      )
    ).href
  );

  assert.equal(
    helpers.callbackDescription({
      callback: { publicRequired: false, port: 8791, path: '/feishu' },
    }),
    '无需公网回调（本地 8791 端口 /feishu）',
  );
  assert.equal(
    helpers.callbackDescription({
      callback: { publicRequired: true, port: 8790, path: '/wecom' },
    }),
    '需要公网 HTTPS 回调（8790 端口 /wecom）',
  );
  assert.equal(helpers.callbackDescription({}), '回调要求未标注');
});

test('渠道指南搜索框图标居中且指南图片在当前页预览', () => {
  const page = read(
    `${DASHBOARD}/routes/console/pages/ChannelHelpPage.vue`
  );
  // 全局 input 规则带 1rem 下边距，会让绝对定位图标按 56px 容器居中而偏移。
  assert.match(page, /\[&>input\]:!mb-0/);
  assert.match(page, /@click="openImagePreview\(image\)"/);
  assert.match(page, /v-if="previewImage"/);
  assert.match(page, /previewImage\.src/);
  assert.match(page, /@click="closeImagePreview"/);
  assert.match(page, /@click\.stop/);
  assert.match(
    page,
    /if \(previewImage\.value\)[\s\S]{0,160}closeImagePreview\(\)/
  );
  assert.doesNotMatch(
    page,
    /:href="image\.src"[\s\S]{0,160}target="_blank"/,
    '指南图片应在当前页面预览，不再跳转新窗口'
  );
});
