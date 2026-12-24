// 渠道绑定抽屉：打开时读取运行环境、缺失自动准备/给出原因，并按 AllBot 真实登录流渲染。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { CHANNEL_LINKS, catalogById } from '../adapter/src/channels/catalog.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONSOLE = path.join(ROOT, 'ui/app/javascript/dashboard/routes/console');
const DRAWER = readFileSync(
  path.join(CONSOLE, 'components/channels/ChannelBindDrawer.vue'),
  'utf8'
);
const HELPERS = readFileSync(
  path.join(CONSOLE, 'components/channels/channel-helpers.js'),
  'utf8'
);

test('抽屉打开时先读取运行环境，缺失且可自动准备时先准备再发起登录', () => {
  assert.match(DRAWER, /\/environment/);
  assert.match(DRAWER, /environmentPrepareEndpoint/);
  assert.match(DRAWER, /prepareEnvironment/);
  assert.match(DRAWER, /environmentPreparing/);
  assert.match(DRAWER, /envNotQrReason|notQrReason/);
  assert.match(DRAWER, /运行环境/);
  assert.match(DRAWER, /async function begin\(\)[\s\S]{0,1200}await loadEnvironment\(\)/);
  assert.match(DRAWER, /async function begin\(\)[\s\S]{0,1800}await startFlow\(\)/);
  assert.match(DRAWER, /api\.post\(\s*environmentPrepareEndpoint\.value,\s*\{[\s\S]{0,200}timeoutMs:\s*600000/);
});

test('登录 POST 使用 10 分钟超时，覆盖首次自动安装环境与重启 AllBot', () => {
  assert.match(DRAWER, /api\.post\(\s*loginEndpoint\.value,\s*\{[\s\S]{0,120}timeoutMs:\s*600000/);
});

test('已有唯一账号时登录请求带 accountId（重新登录，避免重复建号）', () => {
  assert.match(DRAWER, /loginStartBody/);
  assert.match(DRAWER, /accountsOf\(props\.channel\)/);
  assert.match(DRAWER, /accounts\.length === 1/);
  assert.match(DRAWER, /body:\s*loginStartBody\.value/);
});

test('顶部「登录方式」以当前实际 kind 为准，而不是目录写死的 loginKind', () => {
  assert.match(
    DRAWER,
    /const loginKindLabel = computed\(\s*\(\)\s*=>\s*LOGIN_KIND_LABELS\[kind\.value\]/
  );
  assert.match(
    DRAWER,
    /const loginKindHint = computed\(\s*\(\)\s*=>\s*LOGIN_KIND_HINTS\[kind\.value\]/
  );
});

test('响应里带二维码时优先走二维码分支（避免 AllBot poll 丢掉 kind 后隐藏二维码）', () => {
  assert.match(
    DRAWER,
    /const kind = computed\(\s*\(\)\s*=>\s*[\s\S]{0,260}\.qr\?\.image[\s\S]{0,120}'qr'/
  );
});

test('所有登录形态共用操作步骤与可点击的平台跳转链接', () => {
  assert.match(DRAWER, /guideLinks/);
  assert.match(DRAWER, /操作步骤/);
  assert.match(DRAWER, /props\.channel\?\.links/);
  assert.match(DRAWER, /v-for="link in guideLinks"/);
  const stepLoops = DRAWER.match(/v-for="\(step, index\) in steps"/g) || [];
  assert.equal(stepLoops.length, 1, '步骤列表只渲染一份，form 也要能看到');
});

test('环境卡片展示缺失项、原因、链接与不能扫码的原因', () => {
  assert.match(DRAWER, /environmentMissing/);
  assert.match(DRAWER, /item\.url/);
  assert.match(DRAWER, /item\.reason/);
  assert.match(DRAWER, /environmentNotQrReason/);
  assert.match(DRAWER, /已就绪/);
  assert.match(DRAWER, /未就绪/);
});

test('目录文案：OneBot 说明自动准备 NapCat 与 UAC，B 站说明自动安装 bili-cli', () => {
  const onebot = (catalogById.onebot.steps || []).join('\n');
  assert.match(onebot, /NapCat/);
  assert.match(onebot, /自动/);
  assert.match(onebot, /UAC|管理员/);
  assert.doesNotMatch(onebot, /在本机安装 NapCat/);
  const bilibili = (catalogById.bilibili.steps || []).join('\n');
  assert.match(bilibili, /自动/);
  assert.match(bilibili, /bili/i);
});

test('不能扫码的官方渠道在目录里配有平台跳转链接', () => {
  for (const [id, pattern] of [
    ['qqbot', /q\.qq\.com/],
    ['wecom_kf', /work\.weixin\.qq\.com/],
    ['wecom', /work\.weixin\.qq\.com/],
    ['feishu', /open\.feishu\.cn/],
    ['dingtalk', /open-dev\.dingtalk\.com/],
    ['weibo', /weibo\.com/],
    ['wecom_aibot', /work\.weixin\.qq\.com/],
    ['kook', /developer\.kookapp\.cn/],
    ['wechat_selkies', /docker\.com/],
  ]) {
    const list = CHANNEL_LINKS[id] || [];
    assert.ok(list.length > 0, `${id} 缺少跳转链接`);
    assert.ok(list.some(link => pattern.test(link.url)), `${id} 链接不匹配 ${pattern}`);
  }
});

test('channel-helpers 的二维码提示不再承诺缺环境也能出码', () => {
  assert.match(HELPERS, /二维码/);
  assert.match(HELPERS, /环境|清单/);
});
