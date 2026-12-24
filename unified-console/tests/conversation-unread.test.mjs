// 未读语义（控制台「未处理」= 未读会话）：
//   - 从未标记已读的会话：最后一条是入站消息即算未读；
//   - 打开会话（update_last_seen）清除未读，新入站再次置未读；
//   - 标记未读（unread）强制未读；列表/计数接口与未读状态同源。
//
// 用真实 adapter store + 路由 + 桩 AllBot（不起任何外部服务）。
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { pathToFileURL } from 'node:url';

import { WORKTREE_ROOT } from './support/allbot-stack.mjs';

const adapterSrc = path.join(WORKTREE_ROOT, 'adapter', 'src');
const routesUrl = pathToFileURL(path.join(adapterSrc, 'chatwoot', 'routes.mjs')).href;
const mapUrl = pathToFileURL(path.join(adapterSrc, 'chatwoot', 'map.mjs')).href;
const routerUrl = pathToFileURL(path.join(adapterSrc, 'router.mjs')).href;
const storeUrl = pathToFileURL(path.join(adapterSrc, 'store.mjs')).href;

const { register: registerChatwoot } = await import(routesUrl);
const { conversationToChatwoot } = await import(mapUrl);
const { createRouter } = await import(routerUrl);
const { openStore } = await import(storeUrl);

const silentLog = { info() {}, warn() {}, error() {} };
const CONV_UUID = '33333333-3333-4333-8333-333333333333';
const CHANNEL_ID = 'x-test';
const ACCOUNT_ID = 'local';
const BASELINE = Date.parse('2026-12-22T00:00:00.000Z');

let dir = null;
let store = null;

before(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'console-unread-'));
  store = openStore(dir);
  store.idMap('conversation', CONV_UUID);
});

after(() => {
  store?.close?.();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function summaryFixture({
  direction = 'inbound',
  lastMessageAt = new Date(BASELINE + 60_000).toISOString(),
} = {}) {
  return {
    id: CONV_UUID,
    providerId: CHANNEL_ID,
    accountId: ACCOUNT_ID,
    peerId: 'peer-1',
    peerName: '测试对端',
    createdAt: new Date(BASELINE - 3600_000).toISOString(),
    lastMessageAt,
    lastMessage: {
      messageId: 'msg-1',
      text: '你好',
      direction,
      occurredAt: lastMessageAt,
      segments: [{ type: 'text', text: '你好' }],
    },
  };
}

function mapWithReadState(summary, uuid = CONV_UUID) {
  return conversationToChatwoot(summary, {
    store,
    state: store.getConversationState(uuid),
    readState: store.getConversationReadState(uuid),
  });
}

test('从未标记已读：最后一条是入站算未读，最后一条是出站不算未读', () => {
  const inbound = mapWithReadState(summaryFixture({
    lastMessageAt: new Date(BASELINE - 60_000).toISOString(),
  }));
  assert.equal(inbound.unread_count, 1, '最后一条是入站且从未标记已读应算未读');

  const fresh = mapWithReadState(summaryFixture({
    lastMessageAt: new Date(BASELINE + 60_000).toISOString(),
  }));
  assert.equal(fresh.unread_count, 1);

  const outbound = mapWithReadState(summaryFixture({
    direction: 'outbound',
    lastMessageAt: new Date(BASELINE + 120_000).toISOString(),
  }));
  assert.equal(outbound.unread_count, 0, '最后一条是出站消息不算未读');
});

test('标记已读后未读清除，之后的新入站再次未读；手动标记未读可置位', () => {
  const uuid = CONV_UUID;
  store.markConversationRead(uuid, BASELINE + 180_000);
  const read = mapWithReadState(summaryFixture({
    lastMessageAt: new Date(BASELINE + 60_000).toISOString(),
  }));
  assert.equal(read.unread_count, 0);
  assert.equal(read.agent_last_seen_at, Math.floor((BASELINE + 180_000) / 1000));

  const again = mapWithReadState(summaryFixture({
    lastMessageAt: new Date(BASELINE + 240_000).toISOString(),
  }));
  assert.equal(again.unread_count, 1, '已读时间之后的新入站消息应重新算未读');

  store.markConversationUnread(uuid);
  const forced = mapWithReadState(summaryFixture({
    lastMessageAt: new Date(BASELINE + 60_000).toISOString(),
  }));
  assert.equal(forced.unread_count, 1, '手动标记未读应保持未读');
  assert.equal(forced.agent_last_seen_at, Math.floor((BASELINE + 180_000) / 1000));

  store.markConversationRead(uuid, BASELINE + 300_000);
  const cleared = mapWithReadState(summaryFixture({
    lastMessageAt: new Date(BASELINE + 60_000).toISOString(),
  }));
  assert.equal(cleared.unread_count, 0, '下次标记已读应清除手动未读');
});

function createStubAllBot(summary) {
  return {
    get: async () => ({ ok: true, channels: [] }),
    inbox: async () => ({ ok: true, conversations: [summary] }),
    accounts: async () => ({ ok: true, channels: [] }),
    conversation: async () => ({ ok: true, messages: [] }),
    channels: async () => ({ ok: true, channels: [] }),
  };
}

async function startRouteHarness({ allbot }) {
  const router = createRouter();
  registerChatwoot({ route: router.route, config: {}, store, allbot, log: silentLog });
  const server = http.createServer((req, res) => {
    router.handle(req, res, { config: {}, store, allbot, log: silentLog }).catch((error) => {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) }));
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        async stop() {
          await new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          });
        },
      });
    });
  });
}

async function requestJson(baseUrl, suffix, { method = 'GET', body } = {}) {
  const response = await fetch(`${baseUrl}${suffix}`, {
    method,
    headers: { accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: response.status, json, text };
}

test('列表/未读计数/update_last_seen/unread 接口同源', async () => {
  // 先重置成未读：用基线之后的新入站消息。
  const summary = summaryFixture({ lastMessageAt: new Date(BASELINE + 600_000).toISOString() });
  store.markConversationRead(CONV_UUID, BASELINE + 300_000);
  const harness = await startRouteHarness({ allbot: createStubAllBot(summary) });
  try {
    const listUrl = '/api/v1/accounts/1/conversations?status=all';
    const countsUrl = '/api/v1/accounts/1/conversations/unread_counts';
    const actionBase = `/api/v1/accounts/1/conversations/${store.idMap('conversation', CONV_UUID)}`;

    const before = await requestJson(harness.baseUrl, listUrl);
    assert.equal(before.status, 200, before.text);
    const unreadItem = before.json.data.payload.find((item) => item.uuid === CONV_UUID);
    assert.ok(unreadItem, '列表应包含该会话');
    assert.equal(unreadItem.unread_count, 1, '新入站消息应显示未读');

    const countsBefore = await requestJson(harness.baseUrl, countsUrl);
    assert.equal(countsBefore.status, 200, countsBefore.text);
    assert.equal(countsBefore.json.payload.all_count, 1);
    assert.equal(countsBefore.json.payload.unattended_count, 1);
    assert.equal(countsBefore.json.payload.inboxes[String(unreadItem.inbox_id)], 1);

    const read = await requestJson(harness.baseUrl, `${actionBase}/update_last_seen`, {
      method: 'POST',
      body: {},
    });
    assert.equal(read.status, 200, read.text);
    assert.equal(read.json.id, store.idMap('conversation', CONV_UUID));
    assert.equal(read.json.unread_count, 0);
    assert.ok(read.json.agent_last_seen_at >= Math.floor(Date.now() / 1000) - 5);

    const afterRead = await requestJson(harness.baseUrl, listUrl);
    assert.equal(
      afterRead.json.data.payload.find((item) => item.uuid === CONV_UUID).unread_count,
      0,
      'update_last_seen 后列表应变为已读',
    );
    const countsAfter = await requestJson(harness.baseUrl, countsUrl);
    assert.equal(countsAfter.json.payload.all_count, 0);
    assert.equal(countsAfter.json.payload.unattended_count, 0);

    const markedUnread = await requestJson(harness.baseUrl, `${actionBase}/unread`, {
      method: 'POST',
      body: {},
    });
    assert.equal(markedUnread.status, 200, markedUnread.text);
    assert.equal(markedUnread.json.unread_count, 1);
    const countAfterUnread = await requestJson(harness.baseUrl, countsUrl);
    assert.equal(countAfterUnread.json.payload.all_count, 1);
  } finally {
    await harness.stop();
  }
});
