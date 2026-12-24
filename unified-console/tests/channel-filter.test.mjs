// 渠道 → 会话（C1）测试：inboxId 契约、inbox 过滤与非法参数。
//
// 全部用进程内 bare router + fake AllBot + 临时 runtime，不依赖 6180/8787 上
// 正在运行的实例，因此可以和其它 agent 的测试并行跑、也不会污染正式 console.db。
//
// 覆盖：
//   1. GET /api/console/channels 的 account.inboxId / channel.inboxId 与
//      GET /api/v1/accounts/1/inboxes 的 id 完全一致（复用 map.mjs 的 inboxUuid 规则）；
//   2. GET /api/v1/accounts/1/conversations?inbox_id=<id> 只返回该 inbox 的会话，
//      page / sort_by / sort_type 不改变过滤结果；
//   3. inbox_id 非整数返回 400，空值视为未传。

import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, rmSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';

import { toCid } from '../adapter/src/ids.mjs';
import { inboxUuid, resolveId } from '../adapter/src/chatwoot/map.mjs';
import { createRouter } from '../adapter/src/router.mjs';
import { openStore } from '../adapter/src/store.mjs';
import { register as registerChannels } from '../adapter/src/routes/channels.mjs';
import { register as registerChatwoot } from '../adapter/src/chatwoot/routes.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const LOGS_DIR = path.join(ROOT, 'logs');
const EVIDENCE_PATH = path.join(LOGS_DIR, 'channel-filter-test.log');
const TEST_ROOT = path.join(ROOT, 'runtime', 'test', `channel-filter-${Date.now()}-${process.pid}`);

const WECHAT_CHANNEL = 'wechat_ipad';
const WECHAT_ACCOUNT = 'wechat-ipad-main';
const QQBOT_CHANNEL = 'qqbot';
const QQBOT_ACCOUNT = 'qqbot-main';

const UPSTREAM_CHANNELS = [
  { id: WECHAT_CHANNEL, status: 'implemented' },
  { id: QQBOT_CHANNEL, status: 'implemented' },
  { id: 'feishu', status: 'implemented' },
];

const UPSTREAM_ACCOUNTS = [
  {
    id: WECHAT_CHANNEL,
    canAdd: true,
    canLogin: true,
    canLogout: true,
    canLaunch: false,
    statusSupported: true,
    accounts: [{
      id: WECHAT_ACCOUNT,
      label: '微信 iPad 主号',
      status: { state: 'online', detail: '网关已连接', checkedAt: '2026-12-12T03:00:00.000Z' },
    }],
  },
  {
    id: QQBOT_CHANNEL,
    canAdd: true,
    canLogin: true,
    canLogout: true,
    canLaunch: false,
    statusSupported: true,
    accounts: [{
      id: QQBOT_ACCOUNT,
      label: 'QQ 机器人',
      status: { state: 'offline', detail: '未连接', checkedAt: '2026-12-12T03:00:00.000Z' },
    }],
  },
  {
    id: 'feishu',
    canAdd: true,
    canLogin: true,
    canLogout: false,
    canLaunch: false,
    statusSupported: true,
    accounts: [],
  },
];

function conversationSummary({
  id,
  channel = WECHAT_CHANNEL,
  account = WECHAT_ACCOUNT,
  peerId = 'peer-a',
  peerName = '测试用户甲',
  createdAt = '2026-12-12T01:00:00.000Z',
  lastMessageAt = '2026-12-12T01:05:00.000Z',
  text = '你好，这是联调消息',
} = {}) {
  return {
    id,
    providerId: channel,
    accountId: account,
    kind: 'dm',
    peerId,
    peerName,
    createdAt,
    lastMessageAt,
    unreadCount: 0,
    lastMessage: {
      messageId: `${id}-last`,
      direction: 'inbound',
      text,
      occurredAt: lastMessageAt,
      sender: { senderId: peerId, name: peerName },
    },
  };
}

const SUMMARIES = [
  conversationSummary({ id: 'conv-a1', createdAt: '2026-12-12T01:00:00.000Z', lastMessageAt: '2026-12-12T01:05:00.000Z' }),
  conversationSummary({ id: 'conv-a2', peerId: 'peer-a2', peerName: '测试用户甲二', createdAt: '2026-12-12T02:00:00.000Z', lastMessageAt: '2026-12-12T02:10:00.000Z' }),
  conversationSummary({
    id: 'conv-b1',
    channel: QQBOT_CHANNEL,
    account: QQBOT_ACCOUNT,
    peerId: 'peer-b',
    peerName: '测试用户乙',
    createdAt: '2026-12-12T03:00:00.000Z',
    lastMessageAt: '2026-12-12T03:10:00.000Z',
    text: 'QQ 渠道的联调消息',
  }),
];

function ensureLogsDir() {
  mkdirSync(LOGS_DIR, { recursive: true });
}

function record(step, data = {}) {
  ensureLogsDir();
  try {
    appendFileSync(EVIDENCE_PATH, `${new Date().toISOString()} ${step} ${JSON.stringify(data)}\n`, 'utf8');
  } catch {
    // 证据写不进去不影响测试结论。
  }
}

function silentLog() {
  return { info() {}, warn() {}, error() {} };
}

/** fake AllBot：同时满足渠道路由（get /api/channels、/api/accounts）与 Chatwoot 层。 */
function createFakeAllbot() {
  return {
    async get(pathname) {
      if (pathname.startsWith('/api/channels')) return { ok: true, channels: UPSTREAM_CHANNELS };
      if (pathname.startsWith('/api/accounts')) return { ok: true, channels: UPSTREAM_ACCOUNTS };
      throw new Error(`fake AllBot 未预期的 GET ${pathname}`);
    },
    async post(pathname) {
      throw new Error(`fake AllBot 未预期的 POST ${pathname}`);
    },
    async del(pathname) {
      throw new Error(`fake AllBot 未预期的 DELETE ${pathname}`);
    },
    async inbox() {
      return { conversations: SUMMARIES };
    },
    async accounts() {
      return { channels: UPSTREAM_ACCOUNTS };
    },
    async channels() {
      return { channels: UPSTREAM_CHANNELS };
    },
  };
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.once('listening', resolve);
    server.listen(0, '127.0.0.1');
  });
  return server.address().port;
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
  return { status: response.status, ok: response.ok, text, json };
}

let stack = null;

before(async () => {
  mkdirSync(TEST_ROOT, { recursive: true });
  const store = openStore(TEST_ROOT);
  const router = createRouter();
  const log = silentLog();
  const allbot = createFakeAllbot();
  const ctx = { route: router.route, config: {}, store, allbot, skybot: null, log };
  registerChannels(ctx);
  registerChatwoot(ctx);

  const server = http.createServer((req, res) => {
    router.handle(req, res, ctx).catch((error) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: error?.message ?? '测试服务内部错误' }));
        return;
      }
      if (!res.writableEnded) res.destroy();
    });
  });
  const port = await listen(server);
  stack = { url: `http://127.0.0.1:${port}`, server, store };
});

after(async () => {
  if (!stack) return;
  await new Promise((resolve) => {
    stack.server.closeAllConnections?.();
    stack.server.close(resolve);
  });
  try {
    stack.store.close();
  } catch {
    // 已关闭。
  }
  try {
    rmSync(TEST_ROOT, { recursive: true, force: true });
  } catch {
    // Windows 句柄释放有延迟；runtime/test 本身可丢。
  }
});

const get = (suffix) => requestJson(`${stack.url}${suffix}`);

test('1. 渠道 service 的 inboxId 与 /api/v1/accounts/1/inboxes 完全一致', async () => {
  const inboxesResult = await get('/api/v1/accounts/1/inboxes');
  assert.equal(inboxesResult.status, 200, inboxesResult.text);
  const inboxes = inboxesResult.json?.payload;
  assert.ok(Array.isArray(inboxes), 'inboxes payload 必须是数组');
  assert.equal(inboxes.length, 2, '本 fixture 应有 2 个 inbox（微信 iPad + QQ）');

  const channelsResult = await get('/api/console/channels');
  assert.equal(channelsResult.status, 200, channelsResult.text);
  const channels = channelsResult.json?.channels;
  assert.ok(Array.isArray(channels) && channels.length > 0);
  const channelById = new Map(channels.map((channel) => [channel.id, channel]));

  const seen = new Set();
  for (const inbox of inboxes) {
    const { channelId, accountId } = inbox.additional_attributes ?? {};
    const channel = channelById.get(channelId);
    assert.ok(channel, `inboxes 里的渠道 ${channelId} 必须出现在 /api/console/channels`);
    const account = channel.accounts.find((item) => item.id === accountId);
    assert.ok(account, `渠道 ${channelId} 缺少账号 ${accountId}`);

    // 直接对照 map.mjs 的 id 规则：渠道 service 必须复用同一规则，不能各算各的。
    const expected = resolveId('inbox', inboxUuid(channelId, accountId), stack.store);
    assert.equal(account.inboxId, expected, `账号 ${channelId}/${accountId} 的 inboxId 与 map.mjs 规则不一致`);
    assert.equal(account.inboxId, toCid(inboxUuid(channelId, accountId)), '临时 store 里的 inbox id 应为稳定哈希');
    assert.equal(account.inboxId, inbox.id, `账号 ${channelId}/${accountId} 的 inboxId 与 /inboxes 不一致`);
    assert.ok(Number.isInteger(account.inboxId) && account.inboxId > 0);
    seen.add(inbox.id);
  }
  assert.equal(seen.size, 2, '两个 inbox 的 id 都应被校验');

  // 单账号渠道：channel.inboxId 就是账号 inbox；无账号渠道为 null。
  const wechat = channelById.get(WECHAT_CHANNEL);
  assert.equal(wechat.inboxId, wechat.accounts[0].inboxId);
  const qqbot = channelById.get(QQBOT_CHANNEL);
  assert.equal(qqbot.inboxId, qqbot.accounts[0].inboxId);
  assert.notEqual(wechat.inboxId, qqbot.inboxId, '两个渠道账号必须映射到不同 inbox');
  const feishu = channelById.get('feishu');
  assert.equal(feishu.accounts.length, 0);
  assert.equal(feishu.inboxId, null, '没有账号的渠道不输出可跳转 inboxId');

  record('inboxes-match', {
    inboxes: inboxes.map((item) => ({ id: item.id, channelId: item.additional_attributes?.channelId, accountId: item.additional_attributes?.accountId })),
    channels: [WECHAT_CHANNEL, QQBOT_CHANNEL, 'feishu'].map((id) => {
      const channel = channelById.get(id);
      return { id, inboxId: channel.inboxId, accounts: channel.accounts.map((account) => ({ id: account.id, inboxId: account.inboxId })) };
    }),
  });
});

test('2. 会话列表按 inbox_id 过滤，page/sort 不改变过滤结果', async () => {
  const all = await get('/api/v1/accounts/1/conversations?page=1&limit=50');
  assert.equal(all.status, 200, all.text);
  assert.equal(all.json.data.payload.length, 3, '不过滤时应返回全部 3 条会话');

  const wechatInbox = resolveId('inbox', inboxUuid(WECHAT_CHANNEL, WECHAT_ACCOUNT), stack.store);
  const qqbotInbox = resolveId('inbox', inboxUuid(QQBOT_CHANNEL, QQBOT_ACCOUNT), stack.store);

  const filtered = await get(
    `/api/v1/accounts/1/conversations?inbox_id=${wechatInbox}&page=1&limit=50&sort_by=created_at&sort_type=asc`,
  );
  assert.equal(filtered.status, 200, filtered.text);
  const filteredPayload = filtered.json.data.payload;
  assert.equal(filteredPayload.length, 2, '微信 inbox 应只有 2 条会话');
  assert.ok(filteredPayload.every((item) => item.inbox_id === wechatInbox), '返回的每条会话都必须属于该 inbox');
  assert.deepEqual(
    filteredPayload.map((item) => item.uuid),
    ['conv-a1', 'conv-a2'],
    'sort_by=created_at&sort_type=asc 应只影响顺序，不改变过滤集合',
  );

  const qqbotFiltered = await get(`/api/v1/accounts/1/conversations?inbox_id=${qqbotInbox}&page=1&limit=50`);
  assert.equal(qqbotFiltered.status, 200, qqbotFiltered.text);
  assert.equal(qqbotFiltered.json.data.payload.length, 1, 'QQ inbox 应只有 1 条会话');
  assert.equal(qqbotFiltered.json.data.payload[0].uuid, 'conv-b1');
  assert.equal(qqbotFiltered.json.data.payload[0].inbox_id, qqbotInbox);

  // status=all 组合 + 第 1 页：过滤仍然生效。
  const combo = await get(`/api/v1/accounts/1/conversations?inbox_id=${qqbotInbox}&status=all&page=1`);
  assert.equal(combo.status, 200, combo.text);
  assert.equal(combo.json.data.payload.length, 1);
  assert.equal(combo.json.data.payload[0].inbox_id, qqbotInbox);

  assert.notEqual(filteredPayload.length, all.json.data.payload.length, '过滤后的会话数必须与无过滤不同');
  record('inbox-filter', {
    unfiltered: all.json.data.payload.length,
    wechatInbox,
    wechatCount: filteredPayload.length,
    qqbotInbox,
    qqbotCount: qqbotFiltered.json.data.payload.length,
  });
});

test('3. 非法 inbox_id 返回 400，空值视为未传', async () => {
  for (const value of ['abc', '1.5', '-3', '1e3', 'NaN', 'abc%20def']) {
    const result = await get(`/api/v1/accounts/1/conversations?inbox_id=${value}`);
    assert.equal(result.status, 400, `inbox_id=${value} 应返回 400，实际 ${result.status} ${result.text}`);
    assert.match(String(result.json?.error ?? ''), /inbox_id/, `400 响应应说明 inbox_id 问题：${result.text}`);
  }

  const empty = await get('/api/v1/accounts/1/conversations?inbox_id=');
  assert.equal(empty.status, 200, '空字符串按未传处理');
  assert.equal(empty.json.data.payload.length, 3);

  record('invalid-inbox-id', { rejected: ['abc', '1.5', '-3', '1e3', 'NaN', '%203'], emptyStatus: empty.status });
});
