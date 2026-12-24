// 会话头部账号状态标识（T11）。
//
// 静态断言检查 ConversationHeader.vue 的关键契约：复用渠道页轻接口
// `/api/console/channels/accounts/status`、从 inbox.additional_attributes 取
// channelId/accountId、20s 轮询（隐藏暂停/恢复可见立即刷新/卸载清理）、
// AllBot 四态文案与非 online 提示、点击跳转 `/console/channels`。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { accountHeaderAlertOf } from '../ui/app/javascript/dashboard/routes/console/components/channels/channel-helpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONSOLE = path.join(ROOT, 'ui/app/javascript/dashboard/routes/console');
const HEADER = readFileSync(
  path.join(
    ROOT,
    'ui/app/javascript/dashboard/components/widgets/conversation/ConversationHeader.vue',
  ),
  'utf8',
);
const API = readFileSync(path.join(CONSOLE, 'console-api.js'), 'utf8');
const HELPERS = readFileSync(
  path.join(CONSOLE, 'components/channels/channel-helpers.js'),
  'utf8',
);

test('会话头复用账号状态轻接口 GET /api/console/channels/accounts/status', () => {
  assert.match(HEADER, /getAccountStatus/);
  assert.match(HEADER, /\/api\/console\/channels\/accounts\/status/);
  assert.match(API, /\/api\/console\/channels\/accounts\/status/);
  assert.match(API, /export function getAccountStatus/);
});

test('会话头从当前会话所属 inbox 的 additional_attributes 取 channelId/accountId', () => {
  assert.match(HEADER, /inboxes\/getInbox/);
  assert.match(HEADER, /additional_attributes/);
  assert.match(HEADER, /attributes\.channelId/);
  assert.match(HEADER, /attributes\.accountId/);
  assert.match(HEADER, /findAccountStatus/);
  // 拿不到 channelId/accountId 时 targetKey 为空，状态标识安静隐藏。
  assert.match(HEADER, /showAccountStatus/);
  assert.match(HEADER, /v-if="showAccountStatus"/);
});

test('会话头每 20 秒轮询，隐藏暂停、恢复可见立即刷新、卸载清理', () => {
  assert.match(HEADER, /ACCOUNT_STATUS_POLL_INTERVAL_MS\s*=\s*20000/);
  assert.match(HEADER, /setInterval\(/);
  assert.match(HEADER, /clearInterval\(/);
  assert.match(HEADER, /document\.visibilityState === 'hidden'/);
  assert.match(HEADER, /visibilitychange/);
  assert.match(HEADER, /onMounted\(/);
  assert.match(HEADER, /onBeforeUnmount\(/);
  assert.match(HEADER, /removeEventListener\(\s*'visibilitychange'/);
  // 请求失败保留上一次成功状态，不能把快照清空。
  assert.match(HEADER, /catch \(error\)/);
  assert.doesNotMatch(HEADER, /accountStatus\.value\s*=\s*null/);
});

test('会话头展示 AllBot 四态标签/提示、title=detail 与跳转渠道页入口', () => {
  for (const text of ['在线', '离线', '登录失效', '未检测']) {
    assert.match(HEADER, new RegExp(text));
  }
  // 四态标签来自同一份 channel-helpers，避免两处自造文案。
  assert.match(HEADER, /accountStateTextOf/);
  assert.match(HEADER, /accountStateToneOf/);
  assert.match(HEADER, /accountHeaderAlertOf/);
  assert.match(HEADER, /登录失效，请重新登录/);
  assert.match(HELPERS, /online: '在线'/);
  assert.match(HELPERS, /offline: '离线'/);
  assert.match(HELPERS, /expired: '登录失效'/);
  assert.match(HELPERS, /unknown: '未检测'/);
  // 颜色：在线绿、离线灰、登录失效红、未检测琥珀（类名在 .vue 里）。
  assert.match(HEADER, /bg-n-green-9/);
  assert.match(HEADER, /bg-n-slate-8/);
  assert.match(HEADER, /bg-n-ruby-9/);
  assert.match(HEADER, /bg-n-amber-9/);
  // title = detail；点击跳转 /console/channels。
  assert.match(HEADER, /:title="accountStatusTitle"/);
  assert.match(HEADER, /accountStatus\.value\?\.detail/);
  assert.match(HEADER, /\/console\/channels/);
  assert.match(HEADER, /<router-link/);
  assert.match(HEADER, /:to="channelsPageUrl"/);
});

test('会话头 unknown 可见提示包含 detail（与渠道页行内提示同源）', () => {
  assert.equal(
    accountHeaderAlertOf({
      state: 'unknown',
      statusSupported: true,
      detail: '网关不可达：fetch failed',
    }),
    '未检测（网关不可达：fetch failed）',
  );
  assert.equal(accountHeaderAlertOf({ state: 'unknown' }), '未检测');
  assert.equal(accountHeaderAlertOf({ state: 'unknown', detail: '   ' }), '未检测');
  assert.equal(accountHeaderAlertOf({ state: 'expired' }), '登录失效，请重新登录');
  assert.equal(accountHeaderAlertOf({ state: 'offline' }), '离线');
  assert.equal(accountHeaderAlertOf({ state: 'online' }), '');

  // 会话头展示 alert（非 online 时）否则展示四态标签；unknown 拼 detail 的规则在 helper 中。
  assert.match(HEADER, /accountHeaderAlertOf\(accountStatus\.value\)/);
  assert.match(HEADER, /accountAlertText\.value \|\| accountLabelText\.value/);
  assert.match(HELPERS, /未检测（\$\{detail\}）/);
});
