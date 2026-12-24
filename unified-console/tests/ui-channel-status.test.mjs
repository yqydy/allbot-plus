// 渠道账号状态页：20 秒轮询、四态标识、可发送性提示、失败降级。
//
// 静态断言检查组件/页面源码里的关键契约（四态文案、轮询常量、清理逻辑），
// 纯函数（文案映射、相对时间、聚合摘要）直接 import channel-helpers 做行为断言。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ACCOUNT_STATE_TEXT,
  ACCOUNT_STATE_TONE,
  abnormalCountOf,
  accountHeaderAlertOf,
  accountStatusHintOf,
  accountStatusNoticeOf,
  accountSummaryOf,
  channelStatusOf,
  findAccountStatus,
  formatRelativeTime,
  mergeChannelsWithStatus,
  onlineCountOf,
  unknownCountOf,
} from '../ui/app/javascript/dashboard/routes/console/components/channels/channel-helpers.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONSOLE = path.join(
  ROOT,
  'ui/app/javascript/dashboard/routes/console',
);
const PAGE = readFileSync(path.join(CONSOLE, 'pages/ChannelsPage.vue'), 'utf8');
const CELL = readFileSync(
  path.join(CONSOLE, 'components/channels/ChannelAccountsCell.vue'),
  'utf8',
);
const HELPERS = readFileSync(
  path.join(CONSOLE, 'components/channels/channel-helpers.js'),
  'utf8',
);
const API = readFileSync(path.join(CONSOLE, 'console-api.js'), 'utf8');
const METRIC_CARD = readFileSync(
  path.join(CONSOLE, 'components/MetricCard.vue'),
  'utf8',
);

// 从页面源码里取出纯函数（指标卡文案）并在测试里真正执行分支。
function pageHelper(name, params) {
  const pattern = new RegExp(
    `const ${name} = \\(?${params}\\)? =>\\s*([\\s\\S]*?);\\r?\\n`,
  );
  const match = PAGE.match(pattern);
  assert.ok(match, `找不到页面函数 ${name}`);
  return new Function(
    ...params.split(',').map(param => param.trim()),
    `return (${match[1]});`,
  );
}

test('四种账号状态文案与 AllBot ACCOUNT_STATES 逐字一致', () => {
  assert.equal(ACCOUNT_STATE_TEXT.online, '在线');
  assert.equal(ACCOUNT_STATE_TEXT.offline, '离线');
  assert.equal(ACCOUNT_STATE_TEXT.expired, '登录失效');
  assert.equal(ACCOUNT_STATE_TEXT.unknown, '未检测');
});

test('四态颜色映射：在线绿 / 离线灰 / 登录失效红 / 未检测琥珀', () => {
  assert.equal(ACCOUNT_STATE_TONE.online, 'green');
  assert.equal(ACCOUNT_STATE_TONE.offline, 'gray');
  assert.equal(ACCOUNT_STATE_TONE.expired, 'red');
  assert.equal(ACCOUNT_STATE_TONE.unknown, 'amber');
});

test('页面按 20 秒轮询账号状态轻接口', () => {
  assert.match(PAGE, /STATUS_POLL_INTERVAL_MS\s*=\s*20000/);
  assert.match(PAGE, /setInterval\(/);
  assert.match(PAGE, /\/api\/console\/channels\/accounts\/status/);
  assert.match(API, /export function getAccountStatus/);
});

test('组件卸载清理定时器，隐藏标签页暂停轮询、恢复可见立即刷新', () => {
  assert.match(PAGE, /onUnmounted\(/);
  assert.match(PAGE, /clearInterval\(/);
  assert.match(PAGE, /visibilityState/);
  assert.match(PAGE, /visibilitychange/);
  assert.match(PAGE, /document\.visibilityState === 'hidden'/);
});

test('行内提示对齐 AllBot：expired 需重新登录、offline 离线、unknown 未检测（detail）', () => {
  const expired = accountStatusNoticeOf({ state: 'expired', sendable: false });
  assert.equal(expired.text, '登录失效，请重新登录');
  assert.equal(expired.tone, 'red');
  assert.equal(
    accountStatusHintOf({ state: 'expired', sendable: false }),
    '登录失效，请重新登录',
  );

  const offline = accountStatusNoticeOf({ state: 'offline', sendable: false });
  assert.equal(offline.text, '离线');
  assert.equal(offline.tone, 'gray');
  assert.equal(accountStatusHintOf({ state: 'offline' }), '离线');

  // unknown 且渠道支持检测：detail 有值才拼进「未检测（detail）」。
  const unknownNotice = accountStatusNoticeOf({
    state: 'unknown',
    sendable: false,
    statusSupported: true,
    detail: '网关不可达：fetch failed',
  });
  assert.equal(unknownNotice.text, '未检测（网关不可达：fetch failed）');
  assert.equal(unknownNotice.tone, 'amber');
  assert.doesNotMatch(unknownNotice.text, /无法发送/);
  assert.equal(
    accountStatusHintOf({
      state: 'unknown',
      sendable: false,
      detail: '网关不可达：fetch failed',
    }),
    '未检测（网关不可达：fetch failed）',
  );
  assert.equal(accountStatusHintOf({ state: 'unknown' }), '未检测');
  assert.equal(
    accountStatusNoticeOf({ state: 'unknown', detail: '   ' }).text,
    '未检测',
  );

  // statusSupported === false（sendable === null）保持「不支持检测」。
  const unsupported = accountStatusNoticeOf({
    state: 'unknown',
    sendable: null,
    statusSupported: false,
  });
  assert.equal(unsupported.text, '该渠道不支持状态检测');
  assert.equal(unsupported.tone, 'neutral');
  assert.equal(
    accountStatusHintOf({ state: 'unknown', statusSupported: false }),
    '该渠道不支持状态检测',
  );

  assert.equal(accountStatusHintOf({ state: 'online', sendable: true }), '');
  // 旧接口（T1 之前）没有 sendable 字段时不要误报「无法发送」。
  assert.equal(accountStatusHintOf({ state: 'online' }), '');

  // 会话头可见提示：expired 带「请重新登录」，offline 离线；
  // unknown 与渠道页行内提示同源，可见「未检测（detail）」，detail 为空时「未检测」。
  assert.equal(accountHeaderAlertOf({ state: 'expired' }), '登录失效，请重新登录');
  assert.equal(accountHeaderAlertOf({ state: 'offline' }), '离线');
  assert.equal(
    accountHeaderAlertOf({ state: 'unknown', detail: '网关不可达：fetch failed' }),
    '未检测（网关不可达：fetch failed）',
  );
  assert.equal(accountHeaderAlertOf({ state: 'unknown' }), '未检测');
  assert.equal(accountHeaderAlertOf({ state: 'unknown', detail: '   ' }), '未检测');
  assert.equal(accountHeaderAlertOf({ state: 'online' }), '');

  // 组件必须走统一的 notice helper（带色调），不能只按 sendable=false 写死红字。
  assert.match(CELL, /accountStatusNoticeOf/);
  assert.match(CELL, /TONE_HINT/);
  assert.match(HELPERS, /登录失效，请重新登录/);
  assert.match(HELPERS, /该渠道不支持状态检测/);
  assert.match(HELPERS, /未检测（/);
});

test('相对检测时间：12 秒前 / 分钟 / 未检测', () => {
  const now = Date.parse('2026-12-14T08:00:00.000Z');
  assert.equal(formatRelativeTime('2026-12-14T07:59:48.000Z', now), '12 秒前');
  assert.equal(formatRelativeTime('2026-12-14T07:55:00.000Z', now), '5 分钟前');
  assert.equal(formatRelativeTime(now - 1000, now), '刚刚');
  assert.equal(formatRelativeTime(null, now), '未检测');
  assert.equal(formatRelativeTime('not-a-date', now), '未知时间');
});

test('渠道汇总按 AllBot 口径：N 个需重新登录 / N/M 在线 / 未检测', () => {
  const channel = {
    accounts: [{ state: 'online' }, { state: 'expired' }],
  };
  assert.equal(onlineCountOf(channel), 1);
  assert.equal(abnormalCountOf(channel), 1);
  assert.equal(accountSummaryOf(channel), '1 个需重新登录');
  assert.equal(channelStatusOf(channel).hint, '1 个需重新登录');
  assert.equal(accountSummaryOf({ accounts: [] }), '未绑定账号');
  assert.equal(
    accountSummaryOf({ accounts: [{ state: 'unknown' }] }),
    '未检测',
  );

  // expired 优先于 online，N 是需重新登录的账号数（AllBot app.js:379）。
  assert.equal(
    accountSummaryOf({
      accounts: [
        { state: 'online' },
        { state: 'expired' },
        { state: 'expired' },
      ],
    }),
    '2 个需重新登录',
  );
  assert.equal(
    accountSummaryOf({
      accounts: [{ state: 'online' }, { state: 'offline' }],
    }),
    '1/2 在线',
  );
  assert.equal(
    accountSummaryOf({ accounts: [{ state: 'online' }] }),
    '1/1 在线',
  );
  // 没有 online / expired 时按 AllBot 汇总为「未检测」。
  assert.equal(
    accountSummaryOf({ accounts: [{ state: 'offline' }] }),
    '未检测',
  );
});

test('异常只算 offline/expired，unknown 单独计未检测数', () => {
  const mixed = {
    accounts: [
      { state: 'online' },
      { state: 'offline' },
      { state: 'expired' },
      { state: 'unknown' },
    ],
  };
  assert.equal(abnormalCountOf(mixed), 2);
  assert.equal(unknownCountOf(mixed), 1);
  assert.equal(abnormalCountOf({ accounts: [{ state: 'unknown' }] }), 0);
  assert.equal(unknownCountOf({ accounts: [{ state: 'unknown' }] }), 1);
  assert.equal(unknownCountOf({ accounts: [{}] }), 1);
});

test('渠道状态列对齐 AllBot 健康度：任一离线/失效 → 账号登录失效，全部在线 → 已接入，否则 已接入 · 未检测', () => {
  const online = channelStatusOf({ accounts: [{ state: 'online' }] });
  assert.equal(online.label, '已接入');
  assert.equal(online.pill, 'online');
  assert.equal(online.hint, '1/1 在线');

  const offline = channelStatusOf({
    accounts: [{ state: 'online' }, { state: 'offline' }],
  });
  assert.equal(offline.label, '账号登录失效');
  assert.equal(offline.pill, 'error');
  assert.equal(offline.hint, '1/2 在线');

  const expired = channelStatusOf({ accounts: [{ state: 'expired' }] });
  assert.equal(expired.label, '账号登录失效');
  assert.equal(expired.pill, 'error');
  assert.equal(expired.hint, '1 个需重新登录');

  const unknown = channelStatusOf({
    accounts: [{ state: 'online' }, { state: 'unknown' }],
  });
  assert.equal(unknown.label, '已接入 · 未检测');
  assert.equal(unknown.pill, 'pending');

  assert.equal(
    channelStatusOf({ accounts: [{ state: 'unknown' }] }).label,
    '已接入 · 未检测',
  );
  // 旧数据的 error 也按离线/失效处理。
  assert.equal(
    channelStatusOf({ accounts: [{ state: 'error' }] }).label,
    '账号登录失效',
  );
  // 没有账号时保持「已实现 / 未实现 / 未知」占位不变。
  assert.equal(
    channelStatusOf({ status: 'implemented', accounts: [] }).label,
    '已实现',
  );
  assert.equal(
    channelStatusOf({ status: 'planned', accounts: [] }).label,
    '未实现',
  );
  assert.equal(
    channelStatusOf({ status: 'other', accounts: [] }).label,
    '未知',
  );
});

test('会话头按 inbox 的 channelId/accountId 在状态快照里匹配账号', () => {
  const payload = {
    channels: [
      { id: 'x-local', accounts: [{ id: 'local', state: 'unknown' }] },
      {
        id: 'wechat_ipad',
        accounts: [
          {
            id: 'wechat-ipad-main',
            state: 'unknown',
            detail: '网关不可达：fetch failed',
            statusSupported: true,
            sendable: false,
          },
        ],
      },
    ],
  };
  const matched = findAccountStatus(payload, 'wechat_ipad', 'wechat-ipad-main');
  assert.ok(matched);
  assert.equal(matched.detail, '网关不可达：fetch failed');
  assert.equal(findAccountStatus(payload, 'wechat_ipad', 'missing'), null);
  assert.equal(findAccountStatus(payload, 'missing', 'wechat-ipad-main'), null);
  assert.equal(findAccountStatus(payload, '', ''), null);
  assert.equal(findAccountStatus(null, 'wechat_ipad', 'wechat-ipad-main'), null);
});

test('轮询失败保留旧数据并提示最后成功时间', () => {
  assert.match(PAGE, /状态刷新失败/);
  assert.match(PAGE, /最后成功时间/);
  // 失败时只记录 statusError，不能把上一份快照置空。
  assert.doesNotMatch(PAGE, /accountStatus\.value\s*=\s*null/);
  assert.match(PAGE, /statusError\.value = error/);
});

test('账号行显示状态、详情与最后检测时间', () => {
  assert.match(CELL, /accountStateTextOf|ACCOUNT_STATE_TEXT/);
  assert.match(CELL, /account\.detail/);
  assert.match(CELL, /checkedAt/);
  assert.match(CELL, /formatRelativeTime/);
  assert.match(CELL, /accountSummaryOf/);
  assert.match(HELPERS, /expired:\s*'登录失效'/);
  assert.match(HELPERS, /unknown:\s*'未检测'/);
});

test('页面顶部指标卡显示在线数与异常数', () => {
  assert.match(PAGE, /在线账号/);
  assert.match(PAGE, /异常账号/);
  assert.match(PAGE, /abnormalAccounts/);
});

test('账号状态快照只更新主列表已有账号，已解绑的旧账号不会重新出现', () => {
  const channels = [
    {
      id: 'qqbot',
      status: 'implemented',
      accounts: [],
      statusSupported: true,
    },
    {
      id: 'feishu',
      status: 'implemented',
      accounts: [{ id: 'feishu-a', label: '飞书', state: 'unknown' }],
      statusSupported: true,
    },
  ];
  const statusChannels = [
    {
      id: 'qqbot',
      accounts: [
        {
          id: 'qqbot-1906369841',
          label: 'QQ',
          state: 'online',
          detail: 'WebSocket 已连接',
        },
      ],
    },
    {
      id: 'feishu',
      accounts: [
        {
          id: 'feishu-a',
          state: 'online',
          detail: '长连接已连接',
          checkedAt: '2026-12-17T02:00:00.000Z',
        },
      ],
    },
    {
      id: 'not-in-main-list',
      accounts: [{ id: 'ghost', state: 'online' }],
    },
  ];

  const merged = mergeChannelsWithStatus(channels, statusChannels);
  assert.equal(merged.length, 2);
  assert.deepEqual(merged[0].accounts, []);
  assert.equal(merged[1].accounts.length, 1);
  assert.equal(merged[1].accounts[0].state, 'online');
  assert.equal(merged[1].accounts[0].detail, '长连接已连接');
  assert.equal(merged[1].accounts[0].checkedAt, '2026-12-17T02:00:00.000Z');
  // 页面必须通过该合并函数渲染，不能把轻接口里多出来的旧账号补回列表。
  assert.match(PAGE, /mergeChannelsWithStatus/);
  assert.doesNotMatch(PAGE, /liveAccounts\.forEach/);
});

test('指标卡：unknown>0 且 abnormal=0 时显示未检测数，不显示「全部账号状态正常」', () => {
  const abnormalHintOf = pageHelper('abnormalHintOf', 'abnormal, unknown');
  const onlineHintOf = pageHelper('onlineHintOf', 'online');

  assert.equal(abnormalHintOf(0, 0), '全部账号状态正常');
  assert.equal(abnormalHintOf(0, 1), '1 个账号未检测');
  assert.equal(abnormalHintOf(0, 3), '3 个账号未检测');
  assert.doesNotMatch(abnormalHintOf(0, 2), /全部账号状态正常/);
  // abnormal>0 仍优先显示离线/登录失效提示。
  assert.equal(abnormalHintOf(2, 0), '离线 / 登录失效需重新登录');
  assert.equal(abnormalHintOf(1, 5), '离线 / 登录失效需重新登录');

  // online=0 时不再说「状态正常，可以发送消息」。
  assert.equal(onlineHintOf(0), '暂无在线账号');
  assert.equal(onlineHintOf(2), '状态正常，可以发送消息');

  // 页面确实统计 unknown 账号数并接入指标卡；tone 支持 ruby/amber。
  assert.match(PAGE, /const unknownAccounts = computed/);
  assert.match(PAGE, /unknownCountOf/);
  assert.match(
    PAGE,
    /abnormalHintOf\(abnormalAccounts\.value, unknownAccounts\.value\)/,
  );
  assert.match(PAGE, /unknownAccounts\.value > 0\s*\?\s*'amber'/);
  assert.match(METRIC_CARD, /'amber'/);
});
