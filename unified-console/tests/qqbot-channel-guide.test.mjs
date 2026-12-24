// QQ 官方机器人图文绑定指南的回归约束：目录数据、脱敏截图资源、API 透传与页面接入。
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

import { catalogById } from '../adapter/src/channels/catalog.mjs';
import { createChannelService } from '../adapter/src/channels/service.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'ui', 'public');
const DASHBOARD = 'ui/app/javascript/dashboard';
const GUIDE_IMAGES = [
  'step-1-bind.jpg',
  'step-2-login.jpg',
  'step-3-robots-entry.jpg',
  'step-4-robots-page.jpg',
  'step-5-create.jpg',
  'step-6-robot-list.jpg',
  'step-7-dev-settings.jpg',
  'step-8-credentials.jpg',
  'step-9-bind-form.jpg',
];

test('catalog: QQ 官方机器人提供 6 步图文指南，绑定抽屉与指南共用步骤文案', () => {
  const channel = catalogById.qqbot;
  const guide = channel.guide;
  assert.ok(guide && typeof guide === 'object', 'qqbot 缺少 guide 数据');
  assert.equal(guide.steps.length, 6);
  assert.deepEqual(
    channel.steps,
    guide.steps.map(step => step.text),
    '绑定抽屉步骤应来自图文指南，避免两套文案'
  );

  const images = guide.steps.flatMap(step => step.images || []);
  assert.deepEqual(
    images.map(image => path.basename(image.src)),
    GUIDE_IMAGES,
    '6 步流程共 9 张截图'
  );
  for (const image of images) {
    assert.match(image.src, /^\/channel-guides\/qqbot\/[a-z0-9-]+\.jpg$/);
    assert.ok(image.alt && image.alt.length > 0, `${image.src} 缺少 alt`);
    const file = path.join(PUBLIC_DIR, image.src.replace(/^\//, ''));
    assert.ok(existsSync(file), `缺少指南图片：${image.src}`);
    assert.ok(statSync(file).size > 5000, `指南图片过小：${image.src}`);
  }

  const text = guide.steps.map(step => `${step.title} ${step.text}`).join(' ');
  assert.match(text, /打开 QQ 开放平台/);
  assert.match(text, /扫码登录/);
  assert.match(text, /稍后接入/);
  assert.match(text, /开发设置/);
  assert.match(text, /AppSecret/);
  assert.match(guide.intro, /脱敏/);
});

test('service.listChannels: /api/console/channels 透传 QQ 图文指南', async () => {
  const fake = {
    async get(pathname) {
      if (pathname.startsWith('/api/channels')) {
        return { ok: true, channels: [{ id: 'qqbot', status: 'implemented' }] };
      }
      if (pathname.startsWith('/api/accounts')) return { ok: true, channels: [] };
      throw new Error(`unexpected GET ${pathname}`);
    },
    async post() {
      throw new Error('unexpected POST');
    },
  };
  const service = createChannelService({
    allbot: fake,
    log: { info() {}, warn() {}, error() {} },
  });
  const result = await service.listChannels();
  const qqbot = result.channels.find(channel => channel.id === 'qqbot');
  assert.equal(qqbot?.guide?.steps?.length, 6);
  assert.equal(qqbot.guide.steps[0].images[0].src, '/channel-guides/qqbot/step-1-bind.jpg');
});

test('渠道指南筛选收录图文步骤，guideOf 只放行安全图片地址', async () => {
  const helpers = await import(
    pathToFileURL(
      path.join(
        ROOT,
        `${DASHBOARD}/routes/console/components/channels/channel-guide.js`
      )
    ).href
  );
  const qqbot = catalogById.qqbot;
  assert.deepEqual(
    helpers.filterGuideChannels([qqbot], { query: '扫码登录' }).map(item => item.id),
    ['qqbot']
  );
  assert.deepEqual(
    helpers.filterGuideChannels([qqbot], { query: '稍后接入' }).map(item => item.id),
    ['qqbot']
  );
  assert.deepEqual(helpers.filterGuideChannels([qqbot], { query: '不存在的词' }), []);

  const normalized = helpers.guideOf({
    guide: {
      steps: [
        {
          title: '  ',
          text: '步骤说明',
          images: [
            { src: 'javascript:alert(1)', alt: '危险协议' },
            { src: '/safe.jpg', alt: '安全路径' },
            { src: 'https://example.com/a.jpg', alt: '外链' },
          ],
        },
      ],
    },
  });
  assert.equal(normalized.steps.length, 1);
  assert.deepEqual(
    normalized.steps[0].images.map(image => image.src),
    ['/safe.jpg', 'https://example.com/a.jpg']
  );
  assert.equal(helpers.guideOf({}), null);
});

test('帮助中心指南页渲染图文步骤，绑定抽屉提供图文指南入口', () => {
  const page = readFileSync(
    path.join(ROOT, `${DASHBOARD}/routes/console/pages/ChannelHelpPage.vue`),
    'utf8'
  );
  assert.match(page, /guideOf/);
  assert.match(page, /图文绑定指南/);
  assert.match(page, /step\.images/);
  assert.match(page, /route\.query\.channel/);
  assert.match(page, /route\.query\.read/);
  assert.match(page, /role="dialog"/);
  assert.match(page, /activeGuide/);
  assert.doesNotMatch(
    page,
    /aria-label="图文绑定指南"/,
    '图文指南不应在渠道卡片内直接展开，应点击后弹窗阅读'
  );

  const drawer = readFileSync(
    path.join(
      ROOT,
      `${DASHBOARD}/routes/console/components/channels/ChannelBindDrawer.vue`
    ),
    'utf8'
  );
  assert.match(drawer, /console_help_channels/);
  assert.match(drawer, /读取图文绑定指南/);
  assert.match(drawer, /props\.channel\?\.guide/);
  assert.match(drawer, /read: '1'/);
});

test('已有图文指南的渠道卡片不再重复展示文字步骤、字段与回调说明', () => {
  const page = readFileSync(
    path.join(ROOT, `${DASHBOARD}/routes/console/pages/ChannelHelpPage.vue`),
    'utf8'
  );
  assert.match(
    page,
    /v-if="!guideFor\(channel\)"\s+class="grid gap-5 pt-4 md:grid-cols-2"/
  );
  assert.match(
    page,
    /v-if="!guideFor\(channel\)"\s+class="grid gap-2 mt-4 text-xs text-n-slate-11"/
  );
  assert.doesNotMatch(page, /overviewStepsOf/);
});
