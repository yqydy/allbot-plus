// 侧边栏渠道条目账号状态（T11 追加 #2）。
//
// 行为断言共享模块的 inbox 匹配、四态标签、侧边栏可见提示与 tooltip、
// 以及单例轮询（多次 ensure 只发一份请求、失败保留上一次快照）；
// 静态断言 ChannelLeaf 的状态标识与 Sidebar / 共享模块的 20s 轮询契约。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ACCOUNT_STATUS_POLL_INTERVAL_MS,
  accountStatusSnapshot,
  ensureAccountStatusStarted,
  refreshAccountStatus,
  releaseAccountStatus,
  setAccountStatusSnapshot,
  sidebarStatusHintOf,
  statusLabelOf,
  statusOf,
  statusTitleOf,
  statusToneOf,
} from '../ui/app/javascript/dashboard/composables/useAccountStatus.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SIDEBAR_DIR = path.join(
  ROOT,
  'ui/app/javascript/dashboard/components-next/sidebar',
);
const MODULE_PATH = path.join(
  ROOT,
  'ui/app/javascript/dashboard/composables/useAccountStatus.js',
);
const LEAF = readFileSync(path.join(SIDEBAR_DIR, 'ChannelLeaf.vue'), 'utf8');
const SIDEBAR = readFileSync(path.join(SIDEBAR_DIR, 'Sidebar.vue'), 'utf8');
const MODULE = readFileSync(MODULE_PATH, 'utf8');

const inboxOf = (channelId, accountId) => ({
  additional_attributes: { channelId, accountId },
});

const PAYLOAD = {
  ok: true,
  channels: [
    {
      id: 'x-local',
      accounts: [
        {
          id: 'local',
          state: 'unknown',
          detail: '该渠道暂未提供在线状态检测',
          statusSupported: false,
          sendable: null,
        },
      ],
    },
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
        {
          id: 'online-account',
          state: 'online',
          detail: '',
          statusSupported: true,
          sendable: true,
        },
        {
          id: 'offline-account',
          state: 'offline',
          detail: '网关返回离线',
          statusSupported: true,
          sendable: false,
        },
        {
          id: 'expired-account',
          state: 'expired',
          detail: '登录已过期，请重新扫码',
          statusSupported: true,
          sendable: false,
        },
      ],
    },
  ],
};

test('statusOf 按 inbox.additional_attributes.channelId/accountId 匹配账号', () => {
  setAccountStatusSnapshot(PAYLOAD);

  const unknown = statusOf(inboxOf('wechat_ipad', 'wechat-ipad-main'));
  assert.deepEqual(unknown, {
    state: 'unknown',
    detail: '网关不可达：fetch failed',
    statusSupported: true,
  });
  assert.deepEqual(statusOf(inboxOf('wechat_ipad', 'online-account')), {
    state: 'online',
    detail: '',
    statusSupported: true,
  });
  assert.equal(
    statusOf(inboxOf('wechat_ipad', 'offline-account')).state,
    'offline',
  );
  assert.equal(
    statusOf(inboxOf('wechat_ipad', 'expired-account')).state,
    'expired',
  );
  // 不支持检测的渠道仍返回账号快照（statusSupported=false），由组件隐藏标识。
  assert.equal(
    statusOf(inboxOf('x-local', 'local')).statusSupported,
    false,
  );

  // 缺 additional_attributes / channelId / accountId，或匹配不到 → null，不报错。
  assert.equal(statusOf(undefined), null);
  assert.equal(statusOf({}), null);
  assert.equal(statusOf({ additional_attributes: {} }), null);
  assert.equal(statusOf(inboxOf('wechat_ipad', '')), null);
  assert.equal(statusOf({ additional_attributes: { channelId: 'wechat_ipad' } }), null);
  assert.equal(statusOf({ additional_attributes: { accountId: 'local' } }), null);
  assert.equal(statusOf(inboxOf('missing', 'wechat-ipad-main')), null);
  assert.equal(statusOf(inboxOf('wechat_ipad', 'missing-account')), null);
  assert.equal(statusOf(inboxOf('x-local', 'wechat-ipad-main')), null);

  // 显式传入快照同样可用（组件默认读单例 ref）。
  assert.equal(
    statusOf(inboxOf('wechat_ipad', 'online-account'), PAYLOAD).state,
    'online',
  );
});

test('四态标签与色调对齐 AllBot：在线/离线/登录失效/未检测', () => {
  assert.equal(statusLabelOf({ state: 'online' }), '在线');
  assert.equal(statusLabelOf({ state: 'offline' }), '离线');
  assert.equal(statusLabelOf({ state: 'expired' }), '登录失效');
  assert.equal(statusLabelOf({ state: 'unknown' }), '未检测');
  assert.equal(statusLabelOf(null), '');

  assert.equal(statusToneOf({ state: 'online' }), 'green');
  assert.equal(statusToneOf({ state: 'offline' }), 'gray');
  assert.equal(statusToneOf({ state: 'expired' }), 'red');
  assert.equal(statusToneOf({ state: 'unknown' }), 'amber');

  // tooltip = AllBot 标签 + detail。
  setAccountStatusSnapshot(PAYLOAD);
  assert.equal(
    statusTitleOf(statusOf(inboxOf('wechat_ipad', 'wechat-ipad-main'))),
    '未检测 · 网关不可达：fetch failed',
  );
  assert.equal(
    statusTitleOf(statusOf(inboxOf('wechat_ipad', 'online-account'))),
    '在线',
  );
  assert.equal(
    statusTitleOf(statusOf(inboxOf('wechat_ipad', 'offline-account'))),
    '离线 · 网关返回离线',
  );
  assert.equal(
    statusTitleOf(statusOf(inboxOf('wechat_ipad', 'expired-account'))),
    '登录失效 · 登录已过期，请重新扫码',
  );
  assert.equal(statusTitleOf(null), '');
});

test('侧边栏可见文案：expired 需重新登录 / offline 离线 / unknown 未检测 / online 不显示', () => {
  assert.equal(sidebarStatusHintOf({ state: 'online' }), '');
  assert.equal(sidebarStatusHintOf({ state: 'expired' }), '需重新登录');
  assert.equal(sidebarStatusHintOf({ state: 'offline' }), '离线');
  assert.equal(sidebarStatusHintOf({ state: 'unknown' }), '未检测');
  // statusSupported=false 的渠道不显示标识；拿不到账号（null）也不显示。
  assert.equal(
    sidebarStatusHintOf({ state: 'unknown', statusSupported: false }),
    '',
  );
  assert.equal(sidebarStatusHintOf(null), '');

  // 与匹配结果串起来：真实快照里的四种状态各给对应可见文案。
  setAccountStatusSnapshot(PAYLOAD);
  assert.equal(
    sidebarStatusHintOf(statusOf(inboxOf('wechat_ipad', 'online-account'))),
    '',
  );
  assert.equal(
    sidebarStatusHintOf(statusOf(inboxOf('wechat_ipad', 'offline-account'))),
    '离线',
  );
  assert.equal(
    sidebarStatusHintOf(statusOf(inboxOf('wechat_ipad', 'expired-account'))),
    '需重新登录',
  );
  assert.equal(
    sidebarStatusHintOf(statusOf(inboxOf('wechat_ipad', 'wechat-ipad-main'))),
    '未检测',
  );
  assert.equal(
    sidebarStatusHintOf(statusOf(inboxOf('x-local', 'local'))),
    '',
  );
});

test('共享轮询：两次 ensure 只发一份请求，失败保留上一次成功快照', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async url => {
    calls.push(String(url));
    return new Response(
      JSON.stringify({
        ok: true,
        channels: [
          {
            id: 'wechat_ipad',
            accounts: [
              {
                id: 'wechat-ipad-main',
                state: 'online',
                detail: '',
                statusSupported: true,
                sendable: true,
              },
            ],
          },
        ],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };
  try {
    setAccountStatusSnapshot(null);
    ensureAccountStatusStarted();
    ensureAccountStatusStarted();
    await new Promise(resolve => setTimeout(resolve, 0));
    // 两个消费者只触发一次请求（全局单例定时器/单份在途请求）。
    assert.equal(calls.length, 1);
    assert.match(calls[0], /\/api\/console\/channels\/accounts\/status/);
    assert.equal(
      statusOf(inboxOf('wechat_ipad', 'wechat-ipad-main')).state,
      'online',
    );

    const kept = accountStatusSnapshot.value;
    globalThis.fetch = async () => {
      throw new Error('fetch failed');
    };
    await refreshAccountStatus();
    // 请求失败保留上一次成功快照，不清空。
    assert.equal(accountStatusSnapshot.value, kept);
    assert.equal(
      statusOf(inboxOf('wechat_ipad', 'wechat-ipad-main')).state,
      'online',
    );
  } finally {
    releaseAccountStatus();
    releaseAccountStatus();
    globalThis.fetch = originalFetch;
    setAccountStatusSnapshot(null);
  }
});

test('共享模块：20s 轮询、隐藏暂停/恢复立即刷新、单定时器与单快照', () => {
  assert.equal(ACCOUNT_STATUS_POLL_INTERVAL_MS, 20000);
  assert.match(MODULE, /ACCOUNT_STATUS_POLL_INTERVAL_MS\s*=\s*20000/);
  assert.match(MODULE, /getAccountStatus/);
  assert.match(MODULE, /accountStatusSnapshot = ref\(null\)/);
  assert.match(MODULE, /setInterval\(/);
  assert.match(MODULE, /clearInterval\(/);
  assert.match(MODULE, /document\.visibilityState === 'hidden'/);
  assert.match(MODULE, /visibilitychange/);
  assert.match(MODULE, /addEventListener\(\s*'visibilitychange'/);
  assert.match(MODULE, /removeEventListener\(\s*'visibilitychange'/);
  // 只有一个定时器：consumers 引用计数，只有第一个消费者真正启动；
  // startTimer 里 timer 已存在时直接返回。
  assert.match(MODULE, /consumers \+= 1/);
  assert.match(MODULE, /if \(consumers > 1\) return;/);
  assert.match(MODULE, /if \(timer\) return;/);
  // 同一时刻最多一份请求。
  assert.match(MODULE, /if \(inFlight\) return;/);
  // 失败不清空快照。
  assert.doesNotMatch(MODULE, /accountStatusSnapshot\.value\s*=\s*null/);
});

test('ChannelLeaf 接入共享状态标识，保留原有重新授权图标与点击行为', () => {
  assert.match(LEAF, /useAccountStatus/);
  assert.match(LEAF, /statusOf/);
  assert.match(LEAF, /sidebarStatusHintOf/);
  assert.match(LEAF, /statusTitleOf/);
  assert.match(LEAF, /statusSupported/);
  assert.match(LEAF, /showAccountStatus/);
  assert.match(LEAF, /v-if="showAccountStatus"/);
  assert.match(LEAF, /:title="accountStatusTitle"/);
  assert.match(LEAF, /data-test-id="channel-account-status"/);
  // 四态文案 / 侧边栏可见提示都在组件里（或注释契约里）有据可查。
  for (const text of ['在线', '离线', '登录失效', '未检测', '需重新登录']) {
    assert.match(LEAF, new RegExp(text));
  }
  // 四态圆点颜色：在线绿、离线灰、登录失效红、未检测琥珀。
  for (const cls of [
    'bg-n-green-9',
    'bg-n-slate-8',
    'bg-n-ruby-9',
    'bg-n-amber-9',
  ]) {
    assert.match(LEAF, new RegExp(cls));
  }
  // leaf 自身不发请求（只读 Sidebar 启动的共享快照）。
  assert.doesNotMatch(LEAF, /getAccountStatus|fetch\(/);
  // 原有重新授权提示、未读角标与标识分隔保持不动。
  assert.match(LEAF, /reauthorizationRequired/);
  assert.match(LEAF, /i-woot-alert/);
  assert.match(LEAF, /SidebarUnreadBadge/);
  assert.match(LEAF, /channelIdentifier/);
  // 不新增点击/跳转，点击/筛选行为仍由 Sidebar 的条目负责。
  assert.doesNotMatch(LEAF, /@click|<router-link|<a\s/);
});

test('Sidebar 挂载启动共享轮询、卸载释放', () => {
  assert.match(SIDEBAR, /ensureAccountStatusStarted/);
  assert.match(SIDEBAR, /releaseAccountStatus/);
  assert.match(SIDEBAR, /onBeforeUnmount\(/);
  assert.match(SIDEBAR, /onMounted\(/);
  assert.match(
    SIDEBAR,
    /onMounted\(\(\) => \{[\s\S]*?ensureAccountStatusStarted\(\);[\s\S]*?\}\);/,
  );
  assert.match(
    SIDEBAR,
    /onBeforeUnmount\(\(\) => \{[\s\S]*?releaseAccountStatus\(\);[\s\S]*?\}\);/,
  );
});
