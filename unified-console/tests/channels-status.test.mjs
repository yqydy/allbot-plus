// T1 账号状态：与 AllBot 状态语义对齐、TTL 缓存、轮询接口与 sendable 契约。
//
// 全部用进程内桩件（fake AllBot + bare router），不依赖 8788 上的真实 AllBot，
// 也不写 runtime/ 与 logs/，可与其它 agent 的测试并行跑。
//
// 事实源：AllBot packages/server/src/accounts.js
//   STATUS_STATES = online | offline | expired | unknown；TTL 15s；
//   GET /api/accounts → { ok, channels: [{ id, label, statusSupported, accounts }] }。

import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import {
  ACCOUNT_STATES,
  createAccountStatusService,
  mapAccountState,
  sendableForState,
} from '../adapter/src/channels/status.mjs';
import { ChannelServiceError, createChannelService } from '../adapter/src/channels/service.mjs';
import { CHANNEL_CATALOG } from '../adapter/src/channels/catalog.mjs';
import { createRouter } from '../adapter/src/router.mjs';
import { register as registerChannels } from '../adapter/src/routes/channels.mjs';

const CHECKED_AT = '2026-12-14T08:00:00.000Z';
const CHECKED_AT_LATER = '2026-12-14T08:00:05.000Z';

function silentLog() {
  return { info() {}, warn() {}, error() {} };
}

/** fake AllBot：按路径返回上游形状；可注入 get/post 覆盖。 */
function createStub({ accounts = [], channels = [], get, post } = {}) {
  const stub = {
    calls: [],
    accountCalls() {
      return stub.calls.filter(
        (call) => call.method === 'GET' && call.path.startsWith('/api/accounts'),
      );
    },
    lastAccountPath() {
      const calls = stub.accountCalls();
      return calls.length ? calls[calls.length - 1].path : null;
    },
    async get(pathname, options = {}) {
      stub.calls.push({ method: 'GET', path: pathname, options });
      if (get) return get(pathname, options, stub);
      if (pathname.startsWith('/api/channels')) return { ok: true, channels };
      if (pathname.startsWith('/api/accounts')) return { ok: true, channels: accounts };
      throw new Error(`unexpected GET ${pathname}`);
    },
    async post(pathname, options) {
      stub.calls.push({ method: 'POST', path: pathname, options });
      if (post) return post(pathname, options, stub);
      throw new Error(`unexpected POST ${pathname}`);
    },
    async del(pathname) {
      stub.calls.push({ method: 'DELETE', path: pathname });
      return { ok: true };
    },
  };
  return stub;
}

function account(id, status = {}, extra = {}) {
  return {
    id,
    label: `账号${id}`,
    status: { state: 'online', detail: '正常', checkedAt: CHECKED_AT, ...status },
    ...extra,
  };
}

function channel(id, { statusSupported = true, label, accounts = [] } = {}) {
  return { id, label: label ?? `渠道${id}`, statusSupported, accounts };
}

/** 两账号渠道（一个 expired）+ 一个不支持状态检测的渠道。 */
const SNAPSHOT = [
  channel('wechat_ipad', {
    accounts: [
      account('wechat-ipad-main', { state: 'expired', detail: '登录已过期，请重新扫码' }),
      account('wechat-ipad-backup', { state: 'online', detail: '账号已登录', checkedAt: CHECKED_AT_LATER }),
    ],
  }),
  channel('http', {
    statusSupported: false,
    accounts: [account('local', { state: 'unknown', detail: '该渠道暂未提供在线状态检测' })],
  }),
];

function catalogChannels() {
  return CHANNEL_CATALOG.map((entry) => ({ id: entry.id, status: 'implemented' }));
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', resolve);
    server.listen(0, '127.0.0.1');
  });
  return server.address().port;
}

async function startAdapter(stub) {
  const router = createRouter();
  const log = silentLog();
  const ctx = { route: router.route, allbot: stub, skybot: null, store: null, log };
  registerChannels(ctx);
  const server = http.createServer((req, res) => {
    void router.handle(req, res, ctx);
  });
  const port = await listen(server);
  return {
    url: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function requestJson(url, { method = 'GET', body, timeoutMs = 15_000 } = {}) {
  const init = {
    method,
    signal: AbortSignal.timeout(timeoutMs),
    headers: { accept: 'application/json' },
  };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const response = await fetch(url, init);
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return {
    status: response.status,
    ok: response.ok,
    headers: Object.fromEntries(response.headers),
    text,
    json,
  };
}

// ---------------------------------------------------------------------------
// 状态语义（纯函数）
// ---------------------------------------------------------------------------

test('status: ACCOUNT_STATES 与 AllBot STATUS_STATES 完全一致', () => {
  assert.deepEqual(ACCOUNT_STATES, ['online', 'offline', 'expired', 'unknown']);
});

test('status.mapAccountState: 原生四态保留，authorized→online，其余（含 error）→unknown', () => {
  for (const state of ACCOUNT_STATES) assert.equal(mapAccountState(state), state, state);
  assert.equal(mapAccountState('authorized'), 'online');
  assert.equal(mapAccountState('error'), 'unknown');
  assert.equal(mapAccountState('unbound'), 'unknown');
  assert.equal(mapAccountState(undefined), 'unknown');
  assert.equal(mapAccountState(''), 'unknown');
});

test('status.sendableForState: online→true；不支持检测→null；其余→false', () => {
  assert.equal(sendableForState('online', true), true);
  assert.equal(sendableForState('online', false), true);
  assert.equal(sendableForState('offline', true), false);
  assert.equal(sendableForState('expired', true), false);
  assert.equal(sendableForState('unknown', true), false);
  assert.equal(sendableForState('unknown', false), null);
  assert.equal(sendableForState('expired', false), null);
  // statusSupported 缺省（未知）按「支持检测但状态不好」处理，绝不能误判为可发。
  assert.equal(sendableForState('offline', undefined), false);
});

// ---------------------------------------------------------------------------
// get()：形状 / 语义 / TTL
// ---------------------------------------------------------------------------

test('status.get: expired 账号保留 expired 且 sendable=false，渠道 statusCheckedAt 取最大', async () => {
  const stub = createStub({ accounts: SNAPSHOT });
  const service = createAccountStatusService({ allbot: stub, log: silentLog() });
  const result = await service.get();

  assert.equal(result.ok, true);
  assert.equal(result.stale, false);
  assert.equal(result.ttlMs, 15_000);
  assert.equal(typeof result.checkedAt, 'string');
  assert.ok(!Number.isNaN(Date.parse(result.checkedAt)), result.checkedAt);

  const wechat = result.channels.find((item) => item.id === 'wechat_ipad');
  assert.ok(wechat, '应返回 wechat_ipad 渠道');
  assert.equal(wechat.label, '渠道wechat_ipad');
  assert.equal(wechat.statusSupported, true);
  assert.equal(wechat.statusCheckedAt, CHECKED_AT_LATER, '渠道 checkedAt 取各账号最大值');

  const expired = wechat.accounts.find((item) => item.id === 'wechat-ipad-main');
  assert.equal(expired.state, 'expired', 'expired 不能折成 error/unknown');
  assert.equal(expired.sendable, false);
  assert.equal(expired.detail, '登录已过期，请重新扫码');
  assert.equal(expired.checkedAt, CHECKED_AT);
  assert.equal(expired.statusSupported, true);
  assert.equal(expired.rawState, undefined, 'AllBot 原生四态不应写 rawState');

  const online = wechat.accounts.find((item) => item.id === 'wechat-ipad-backup');
  assert.equal(online.state, 'online');
  assert.equal(online.sendable, true);
  assert.equal(online.checkedAt, CHECKED_AT_LATER);
});

test('status.get: statusSupported=false 的渠道/账号 sendable=null', async () => {
  const stub = createStub({ accounts: SNAPSHOT });
  const service = createAccountStatusService({ allbot: stub, log: silentLog() });
  const result = await service.get();
  const httpChannel = result.channels.find((item) => item.id === 'http');

  assert.equal(httpChannel.statusSupported, false);
  assert.equal(httpChannel.statusCheckedAt, CHECKED_AT);
  assert.equal(httpChannel.accounts[0].state, 'unknown');
  assert.equal(httpChannel.accounts[0].statusSupported, false);
  assert.equal(httpChannel.accounts[0].sendable, null, '不支持检测时 sendable 必须是 null（不是 false）');
});

test('status.get: authorized→online；error→unknown 且原值放 rawState；detail 透传', async () => {
  const stub = createStub({
    accounts: [
      channel('mapped', {
        accounts: [
          account('a-authorized', { state: 'authorized', detail: '已授权' }),
          account('a-error', { state: 'error', detail: '连接失败' }),
          account('a-offline', { state: 'offline', detail: '未连接' }),
          account('a-weird', { state: 'unbound', detail: '未绑定' }),
        ],
      }),
    ],
  });
  const service = createAccountStatusService({ allbot: stub, log: silentLog() });
  const channelStatus = (await service.get()).channels[0];
  const byId = new Map(channelStatus.accounts.map((item) => [item.id, item]));

  assert.equal(byId.get('a-authorized').state, 'online');
  assert.equal(byId.get('a-authorized').rawState, 'authorized');
  assert.equal(byId.get('a-authorized').sendable, true);
  assert.equal(byId.get('a-authorized').detail, '已授权');

  assert.equal(byId.get('a-error').state, 'unknown');
  assert.equal(byId.get('a-error').rawState, 'error');
  assert.equal(byId.get('a-error').sendable, false);
  assert.equal(byId.get('a-error').detail, '连接失败');

  assert.equal(byId.get('a-offline').state, 'offline');
  assert.equal(byId.get('a-offline').rawState, undefined);
  assert.equal(byId.get('a-offline').sendable, false);

  assert.equal(byId.get('a-weird').state, 'unknown');
  assert.equal(byId.get('a-weird').rawState, 'unbound');
});

test('status.get: 15s TTL 内两次只打一次上游，refresh=true 才带 ?refresh=1 再打一次', async () => {
  const stub = createStub({ accounts: SNAPSHOT });
  const service = createAccountStatusService({ allbot: stub, log: silentLog() });

  const first = await service.get();
  const second = await service.get();
  assert.equal(stub.accountCalls().length, 1, 'TTL 内第二次读取必须命中缓存');
  assert.equal(stub.accountCalls()[0].path, '/api/accounts');
  assert.equal(second.checkedAt, first.checkedAt, '缓存命中的 checkedAt 不变');

  await service.get({ refresh: true });
  assert.equal(stub.accountCalls().length, 2, 'refresh=true 必须绕过缓存');
  assert.equal(stub.accountCalls()[1].path, '/api/accounts?refresh=1');
});

test('status.get: TTL 过期后重新读取上游', async () => {
  const stub = createStub({ accounts: SNAPSHOT });
  const service = createAccountStatusService({ allbot: stub, log: silentLog(), ttlMs: 20 });
  assert.equal((await service.get()).ttlMs, 20);
  await new Promise((resolve) => setTimeout(resolve, 40));
  await service.get();
  assert.equal(stub.accountCalls().length, 2);
  assert.equal(stub.accountCalls()[1].path, '/api/accounts');
});

test('status.get: 并发同键请求合并为一次上游调用', async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  let upstream = 0;
  const stub = createStub({
    get: async () => {
      upstream += 1;
      await gate;
      return { ok: true, channels: SNAPSHOT };
    },
  });
  const service = createAccountStatusService({ allbot: stub, log: silentLog() });
  const first = service.get();
  const second = service.get();
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(upstream, 1, '同键 in-flight 必须合并');
  assert.deepEqual(a.channels, b.channels);
});

test('status.get: 上游不可达统一映射 503 ALLBOT_UNREACHABLE，不返回任何伪造状态', async () => {
  const cases = [
    // AllBot 客户端真实会抛的形状。
    Object.assign(new Error('AllBot 不可达：fetch failed'), {
      code: 'ALLBOT_UNREACHABLE',
      status: 503,
    }),
    // fetch 网络错误（TypeError + cause ECONNREFUSED）。
    Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    }),
  ];
  for (const error of cases) {
    const stub = createStub({ get() { throw error; } });
    const service = createAccountStatusService({ allbot: stub, log: silentLog() });
    await assert.rejects(
      () => service.get(),
      (caught) => {
        assert.ok(caught instanceof ChannelServiceError, '必须是 ChannelServiceError');
        assert.equal(caught.status, 503);
        assert.equal(caught.code, 'ALLBOT_UNREACHABLE');
        return true;
      },
    );
  }
});

// ---------------------------------------------------------------------------
// getOne() / invalidate()
// ---------------------------------------------------------------------------

test('status.getOne: 命中快照不追加上游，refresh=true 才带 refresh=1 再读', async () => {
  const stub = createStub({ accounts: SNAPSHOT });
  const service = createAccountStatusService({ allbot: stub, log: silentLog() });
  await service.get();

  const one = await service.getOne('wechat_ipad', 'wechat-ipad-main');
  assert.equal(one.channelId, 'wechat_ipad');
  assert.equal(one.id, 'wechat-ipad-main');
  assert.equal(one.state, 'expired');
  assert.equal(one.sendable, false);
  assert.equal(one.detail, '登录已过期，请重新扫码');
  assert.equal(stub.accountCalls().length, 1, '缓存命中不应追加上游请求');

  const refreshed = await service.getOne('wechat_ipad', 'wechat-ipad-main', { refresh: true });
  assert.equal(refreshed.state, 'expired');
  assert.equal(stub.accountCalls().length, 2);
  assert.equal(stub.lastAccountPath(), '/api/accounts?refresh=1');
});

test('status.getOne: 未知渠道/账号抛 404 ACCOUNT_NOT_FOUND', async () => {
  const stub = createStub({ accounts: SNAPSHOT });
  const service = createAccountStatusService({ allbot: stub, log: silentLog() });
  await service.get();

  for (const [channelId, accountId] of [
    ['wechat_ipad', 'nope'],
    ['no-such-channel', 'nope'],
  ]) {
    await assert.rejects(
      () => service.getOne(channelId, accountId),
      (error) => {
        assert.equal(error.status, 404);
        assert.equal(error.code, 'ACCOUNT_NOT_FOUND');
        return true;
      },
    );
  }
  assert.equal(stub.accountCalls().length, 1, '命中快照但账号不存在时不应重试上游');
});

test('status.getOne: 缺参数抛 400 INVALID_INPUT', async () => {
  const stub = createStub({ accounts: SNAPSHOT });
  const service = createAccountStatusService({ allbot: stub, log: silentLog() });
  await assert.rejects(
    () => service.getOne('', ''),
    (error) => {
      assert.equal(error.status, 400);
      assert.equal(error.code, 'INVALID_INPUT');
      return true;
    },
  );
});

test('status.invalidate: 失效后下次读取重新请求上游', async () => {
  const stub = createStub({ accounts: SNAPSHOT });
  const service = createAccountStatusService({ allbot: stub, log: silentLog() });
  await service.get();
  service.invalidate('wechat_ipad', 'wechat-ipad-main');
  await service.get();
  assert.equal(stub.accountCalls().length, 2);
});

// ---------------------------------------------------------------------------
// service.listChannels：既有接口补字段
// ---------------------------------------------------------------------------

test('service.listChannels: 账号补 statusSupported/sendable/checkedAt，渠道补 statusCheckedAt', async () => {
  const stub = createStub({
    channels: catalogChannels(),
    accounts: [
      channel('wechat_ipad', {
        accounts: [
          account('wechat-ipad-main', { state: 'expired', detail: '登录已过期' }),
          account('wechat-ipad-backup', { state: 'online', checkedAt: CHECKED_AT_LATER }),
        ],
      }),
      channel('bilibili', {
        statusSupported: false,
        accounts: [account('bili-main', { state: 'unknown', detail: '该渠道暂未提供在线状态检测' })],
      }),
    ],
  });
  const service = createChannelService({ allbot: stub, log: silentLog() });
  const result = await service.listChannels();

  assert.equal(result.channels.length, 18);
  const wechat = result.channels.find((item) => item.id === 'wechat_ipad');
  assert.equal(wechat.statusSupported, true);
  assert.equal(wechat.statusCheckedAt, CHECKED_AT_LATER);

  const expired = wechat.accounts.find((item) => item.id === 'wechat-ipad-main');
  assert.equal(expired.state, 'expired');
  assert.equal(expired.statusSupported, true);
  assert.equal(expired.sendable, false);
  assert.equal(expired.checkedAt, CHECKED_AT);
  assert.equal(expired.lastError, '登录已过期');

  const biliChannel = result.channels.find((item) => item.id === 'bilibili');
  assert.equal(biliChannel.statusSupported, false);
  assert.equal(biliChannel.accounts[0].sendable, null);
  assert.equal(biliChannel.accounts[0].statusSupported, false);
  assert.equal(result.channels.some((item) => item.id === 'http'), false);
  assert.equal(result.channels.some((item) => item.id === 'openim'), false);

  // 没有绑定账号的渠道：statusCheckedAt 为 null。
  const qqbot = result.channels.find((item) => item.id === 'qqbot');
  assert.equal(qqbot.accounts.length, 0);
  assert.equal(qqbot.statusCheckedAt, null);
});

// ---------------------------------------------------------------------------
// 路由：GET 轮询接口 / POST 检测写回缓存
// ---------------------------------------------------------------------------

test('routes: GET /api/console/channels/accounts/status 返回 no-store 状态快照并复用 TTL 缓存', async () => {
  const stub = createStub({ accounts: SNAPSHOT });
  const app = await startAdapter(stub);
  try {
    const first = await requestJson(`${app.url}/api/console/channels/accounts/status`);
    assert.equal(first.status, 200, first.text);
    assert.match(first.headers['cache-control'] ?? '', /no-store/);
    assert.equal(first.json.ok, true);
    assert.equal(first.json.stale, false);
    assert.equal(first.json.ttlMs, 15_000);
    assert.equal(first.json.channels.length, 2);
    const expired = first.json.channels
      .find((item) => item.id === 'wechat_ipad')
      .accounts.find((item) => item.id === 'wechat-ipad-main');
    assert.equal(expired.state, 'expired');
    assert.equal(expired.sendable, false);

    const second = await requestJson(`${app.url}/api/console/channels/accounts/status`);
    assert.equal(second.status, 200);
    assert.equal(stub.accountCalls().length, 1, '20s 轮询的 TTL 缓存必须生效');

    const refreshed = await requestJson(`${app.url}/api/console/channels/accounts/status?refresh=1`);
    assert.equal(refreshed.status, 200);
    assert.equal(stub.accountCalls().length, 2);
    assert.equal(stub.lastAccountPath(), '/api/accounts?refresh=1');
  } finally {
    await app.close();
  }
});

test('routes: GET 轮询接口上游不可达返回 503 ALLBOT_UNREACHABLE', async () => {
  const stub = createStub({
    get() {
      throw Object.assign(new Error('AllBot 不可达：fetch failed'), {
        code: 'ALLBOT_UNREACHABLE',
        status: 503,
      });
    },
  });
  const app = await startAdapter(stub);
  try {
    const response = await requestJson(`${app.url}/api/console/channels/accounts/status`);
    assert.equal(response.status, 503);
    assert.equal(response.json.ok, false);
    assert.equal(response.json.code, 'ALLBOT_UNREACHABLE');
    assert.equal(response.json.channels, undefined, '不可达时不能回落成任何状态快照');
  } finally {
    await app.close();
  }
});

test('routes: POST 检测命中后写回缓存（invalidate + 刷新），随后轮询立即看到新状态', async () => {
  let liveState = 'online';
  const stub = createStub({
    get(pathname) {
      if (pathname.startsWith('/api/accounts')) {
        return {
          ok: true,
          channels: [
            channel('http', {
              label: 'HTTP',
              accounts: [
                account('local', {
                  state: liveState,
                  detail: liveState === 'online' ? '监听中' : '已断开',
                }),
              ],
            }),
          ],
        };
      }
      return { ok: true, channels: [] };
    },
    post(pathname) {
      assert.equal(pathname, '/api/accounts/http/local/status');
      liveState = 'offline';
      return {
        ok: true,
        status: { state: 'offline', detail: '已断开', checkedAt: CHECKED_AT_LATER },
      };
    },
  });
  const app = await startAdapter(stub);
  try {
    // 1) 预热缓存：online。
    const warm = await requestJson(`${app.url}/api/console/channels/accounts/status`);
    assert.equal(warm.status, 200, warm.text);
    assert.equal(warm.json.channels[0].accounts[0].state, 'online');

    // 2) 手动检测：POST 命中后必须 invalidate + 回读一次（不带 refresh=1）。
    const detected = await requestJson(`${app.url}/api/console/accounts/http/local/status`, {
      method: 'POST',
    });
    assert.equal(detected.status, 200, detected.text);
    assert.equal(detected.json.ok, true);
    assert.equal(detected.json.account.state, 'offline');
    assert.equal(detected.json.account.sendable, false);
    assert.equal(detected.json.status.state, 'offline');
    assert.equal(stub.accountCalls().length, 2, 'POST 后应回读一次 /api/accounts');
    assert.equal(stub.lastAccountPath(), '/api/accounts', '回读不得强制 refresh=1');
    const callsAfterDetect = stub.accountCalls().length;

    // 3) 轮询直接命中写回后的缓存，不再打上游。
    const poll = await requestJson(`${app.url}/api/console/channels/accounts/status`);
    assert.equal(poll.status, 200, poll.text);
    assert.equal(poll.json.channels[0].accounts[0].state, 'offline');
    assert.equal(stub.accountCalls().length, callsAfterDetect, '写回缓存后轮询不应再打上游');
  } finally {
    await app.close();
  }
});
