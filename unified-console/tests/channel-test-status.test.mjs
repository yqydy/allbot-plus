// 渠道测试状态标记：目录核对结果、API 透传、前端徽标与口径说明。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

import {
  TESTED_CHANNEL_IDS,
  catalogById,
} from '../adapter/src/channels/catalog.mjs';
import { createChannelService } from '../adapter/src/channels/service.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DASHBOARD = 'ui/app/javascript/dashboard';
const read = relative => readFileSync(path.join(ROOT, relative), 'utf8');

const EXPECTED_TESTED = [
  'douyin',
  'feishu',
  'dingtalk',
  'kook',
  'onebot',
  'qqbot',
  'wechat_ipad',
  'wecom_aibot',
];

test('当前统一控制台运行库核对：8 个渠道有真实收发记录，其余标记未测试', () => {
  assert.deepEqual([...TESTED_CHANNEL_IDS].sort(), [...EXPECTED_TESTED].sort());
  for (const id of EXPECTED_TESTED) {
    assert.ok(catalogById[id], `已测试渠道缺少目录项：${id}`);
  }
  // 不应把仅代码就绪或未在运行库登录过的渠道误标为已测试。
  for (const id of ['wecom', 'wecom_kf', 'weibo', 'weibo_web', 'xianyu', 'taobao', 'xhs', 'jd', 'bilibili', 'wechat_selkies']) {
    assert.ok(catalogById[id], `未测试渠道缺少目录项：${id}`);
    assert.equal(TESTED_CHANNEL_IDS.has(id), false, `${id} 不应标记已测试`);
  }
});

test('service.listChannels 为每个渠道透传 tested 标记', async () => {
  const fake = {
    async get(pathname) {
      if (pathname.startsWith('/api/channels')) return { ok: true, channels: [] };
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
  const channels = result.channels;
  assert.equal(channels.length, 18);
  const tested = channels.filter(channel => channel.tested).map(channel => channel.id).sort();
  assert.deepEqual(tested, [...EXPECTED_TESTED].sort());
  for (const channel of channels) {
    assert.equal(typeof channel.tested, 'boolean', `${channel.id} 缺少 tested`);
  }
});

test('testStatusOf 输出已测试/未测试徽标与口径提示', async () => {
  const helpers = await import(
    pathToFileURL(
      path.join(
        ROOT,
        `${DASHBOARD}/routes/console/components/channels/channel-helpers.js`
      )
    ).href
  );
  const tested = helpers.testStatusOf({ tested: true });
  assert.equal(tested.label, '已测试');
  assert.equal(tested.pill, 'online');
  assert.match(tested.hint, /真实登录\/收发测试记录/);

  const untested = helpers.testStatusOf({ tested: false });
  assert.equal(untested.label, '未测试');
  assert.equal(untested.pill, 'unbound');
  assert.match(untested.hint, /尚未登录或没有真实收发记录/);

  assert.equal(helpers.testStatusOf({}).label, '未测试');
});

test('渠道账号表格、卡片与页面说明展示测试状态', () => {
  const table = read(
    `${DASHBOARD}/routes/console/components/channels/ChannelTable.vue`
  );
  assert.match(table, /testStatusOf\(row\)\.label/);
  assert.match(table, /testStatusOf\(row\)\.hint/);

  const cards = read(
    `${DASHBOARD}/routes/console/components/channels/ChannelCardList.vue`
  );
  assert.match(cards, /测试状态/);
  assert.match(cards, /testStatusOf\(channel\)\.label/);

  const page = read(`${DASHBOARD}/routes/console/pages/ChannelsPage.vue`);
  assert.match(page, /「已测试」表示当前统一控制台运行库已有该渠道的真实登录\/收发记录/);
  assert.match(page, /「未测试」表示尚未登录或没有真实收发记录/);

  const pill = read(`${DASHBOARD}/routes/console/components/StatusPill.vue`);
  assert.match(pill, /whitespace-nowrap/, '状态徽标文字不应被列宽挤成竖排');
});
