// KOOK 机器人图文绑定指南的回归约束：目录数据、脱敏截图资源与 API 透传。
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
  'step-2-apps.jpg',
  'step-3-create.jpg',
  'step-4-bot.jpg',
  'step-5-intents.jpg',
  'step-6-invite.jpg',
  'step-7-invite-perms.jpg',
  'step-8-bind-form.jpg',
];

test('catalog: KOOK 提供 6 步图文指南，绑定抽屉步骤与指南共用文案', () => {
  const channel = catalogById.kook;
  const guide = channel.guide;
  assert.ok(guide && typeof guide === 'object', 'KOOK 缺少 guide 数据');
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
    'KOOK 指南共 8 张截图'
  );
  for (const image of images) {
    assert.match(image.src, /^\/channel-guides\/kook\/[a-z0-9-]+\.jpg$/);
    assert.ok(image.alt && image.alt.length > 0, `${image.src} 缺少 alt`);
    const file = path.join(PUBLIC_DIR, image.src.replace(/^\//, ''));
    assert.ok(existsSync(file), `缺少指南图片：${image.src}`);
    assert.ok(statSync(file).size > 5000, `指南图片过小：${image.src}`);
  }

  const text = guide.steps.map(step => `${step.title} ${step.text}`).join(' ');
  assert.match(text, /KOOK 开发者中心/);
  assert.match(text, /新建应用/);
  assert.match(text, /websocket/);
  assert.match(text, /消息过滤/);
  assert.match(text, /邀请链接/);
  assert.match(text, /提交绑定/);
  assert.match(text, /Bot Token/);
  assert.match(guide.intro, /脱敏/);
  assert.ok(
    guide.steps.some(step =>
      step.text.includes('点击 Token 右侧的「复制」')
    ),
    '应说明在开发者中心复制 Bot Token'
  );
});

test('service.listChannels: /api/console/channels 透传 KOOK 图文指南', async () => {
  const fake = {
    async get(pathname) {
      if (pathname.startsWith('/api/channels')) {
        return { ok: true, channels: [{ id: 'kook', status: 'implemented' }] };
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
  const kook = result.channels.find(channel => channel.id === 'kook');
  assert.equal(kook?.guide?.steps?.length, 6);
  assert.equal(kook.guide.steps[0].images[0].src, '/channel-guides/kook/step-1-bind.jpg');
});

test('渠道指南筛选收录 KOOK 图文步骤，guideOf 可归一化 KOOK 指南', async () => {
  const helpers = await import(
    pathToFileURL(
      path.join(
        ROOT,
        `${DASHBOARD}/routes/console/components/channels/channel-guide.js`
      )
    ).href
  );
  const kook = catalogById.kook;
  assert.deepEqual(
    helpers.filterGuideChannels([kook], { query: 'Bot Token' }).map(item => item.id),
    ['kook']
  );
  assert.deepEqual(
    helpers.filterGuideChannels([kook], { query: '发布消息' }).map(item => item.id),
    ['kook']
  );
  const normalized = helpers.guideOf(kook);
  assert.equal(normalized.title, 'KOOK 机器人图文绑定指南');
  assert.equal(normalized.steps.length, 6);
  assert.equal(
    normalized.steps.flatMap(step => step.images).length,
    8
  );
});

test('帮助中心代码保留带指南渠道的跳转入口与指南归一化', () => {
  const page = readFileSync(
    path.join(ROOT, `${DASHBOARD}/routes/console/pages/ChannelHelpPage.vue`),
    'utf8'
  );
  assert.match(page, /route\.query\.read/);
  assert.match(page, /guideFor\(channel\)/);
  assert.match(page, /v-if="!guideFor\(channel\)"/);
});
