// 搜索端点与“未处理 = 未读”口径的回归测试。
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = relative => import(pathToFileURL(path.join(ROOT, relative)).href);

const { createChatwootLayer } = await load('adapter/src/chatwoot/routes.mjs');
const { conversationMetrics } = await load('adapter/src/chatwoot/map.mjs');
const { createReportService } = await load('adapter/src/chatwoot/reports.mjs');

const NOW = 1_765_000_000_000;

function createStore({ states = {}, readStates = {} } = {}) {
  const ids = new Map();
  let nextId = 100;
  return {
    getSetting: () => ({}),
    setSetting: () => {},
    idMap(kind, key) {
      const mapKey = `${kind}:${key}`;
      if (!ids.has(mapKey)) {
        ids.set(mapKey, nextId);
        nextId += 1;
      }
      return ids.get(mapKey);
    },
    getConversationState: uuid => states[uuid] ?? null,
    getConversationReadState: uuid => readStates[uuid] ?? null,
    getBinding: () => null,
    listBindings: () => [],
  };
}

function createSummary({
  id,
  peerId,
  peerName,
  lastDirection = 'outbound',
  lastText = '最近一条消息',
  createdAt = NOW - 60_000,
  lastMessageAt = NOW,
}) {
  return {
    id,
    providerId: 'x-local',
    accountId: 'local',
    peerId,
    peerName,
    createdAt,
    lastMessageAt,
    lastMessage: {
      messageId: `${id}-last`,
      direction: lastDirection,
      text: lastText,
      senderName: peerName,
      receivedAt: lastMessageAt,
      occurredAt: new Date(lastMessageAt).toISOString(),
    },
  };
}

function createAllbot(summaries, details = {}) {
  const calls = { inbox: 0, conversation: 0 };
  return {
    calls,
    inbox: async ({ limit = 50 } = {}) => {
      calls.inbox += 1;
      return { conversations: summaries.slice(0, limit) };
    },
    accounts: async () => ({
      channels: [{
        id: 'x-local',
        label: '本地 HTTP 测试',
        platform: 'http',
        accounts: [{ id: 'local', state: 'online' }],
      }],
    }),
    conversation: async (uuid, { limit = 50 } = {}) => {
      calls.conversation += 1;
      return {
        conversation: { id: uuid, nativeId: uuid, title: uuid },
        connection: { providerId: 'x-local', accountId: 'local' },
        messages: (details[uuid] ?? []).slice(0, limit),
      };
    },
  };
}

async function call(layer, url, method = 'GET') {
  let status = 0;
  let body = '';
  let headers = {};
  const req = { url, method, headers: {}, body: null };
  const res = {
    writableEnded: false,
    destroyed: false,
    writeHead(code, responseHeaders) {
      status = code;
      headers = responseHeaders;
    },
    end(buffer) {
      body = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer ?? '');
      this.writableEnded = true;
    },
  };
  await layer.dispatch(req, res);
  return {
    status,
    headers,
    text: body,
    json: body ? JSON.parse(body) : null,
  };
}

function createLayer({ summaries, details, states, readStates } = {}) {
  const store = createStore({ states, readStates });
  const allbot = createAllbot(summaries ?? [], details ?? {});
  const layer = createChatwootLayer({
    config: {},
    store,
    allbot,
    log: { warn: () => {}, info: () => {} },
  });
  return { layer, allbot, store };
}

test('搜索会话：按联系人姓名返回 Chatwoot 搜索页需要的会话结构', async () => {
  const summaries = [
    createSummary({ id: 'conv-alice', peerId: 'peer-alice', peerName: 'Alice Zhang' }),
    createSummary({ id: 'conv-bob', peerId: 'peer-bob', peerName: 'Bob Li' }),
  ];
  const { layer } = createLayer({ summaries });

  const result = await call(
    layer,
    '/api/v1/accounts/1/search/conversations?q=alice&page=1',
  );

  assert.equal(result.status, 200, result.text);
  const conversations = result.json?.payload?.conversations;
  assert.ok(Array.isArray(conversations), 'payload.conversations 必须是数组');
  assert.equal(conversations.length, 1);
  assert.equal(conversations[0].contact?.name, 'Alice Zhang');
  assert.match(conversations[0].inbox?.name ?? '', /本地 HTTP 测试/);
  assert.ok(Number.isInteger(conversations[0].id) && conversations[0].id > 0);
});

test('搜索消息：在会话正文中匹配并返回可跳转的消息结果', async () => {
  const summaries = [
    createSummary({ id: 'conv-alice', peerId: 'peer-alice', peerName: 'Alice Zhang' }),
  ];
  const details = {
    'conv-alice': [
      {
        id: 'm-in-1',
        messageId: 'm-in-1',
        direction: 'inbound',
        sender: { senderId: 'peer-alice', name: 'Alice Zhang' },
        senderId: 'peer-alice',
        senderName: 'Alice Zhang',
        text: '这里有一个 needle 关键词',
        segments: [{ type: 'text', text: '这里有一个 needle 关键词' }],
        occurredAt: new Date(NOW - 10_000).toISOString(),
        receivedAt: NOW - 10_000,
      },
      {
        id: 'm-out-2',
        messageId: 'm-out-2',
        direction: 'outbound',
        sender: { senderId: 'local-owner', name: '本地管理员' },
        senderId: 'local-owner',
        senderName: '本地管理员',
        text: '已收到',
        segments: [{ type: 'text', text: '已收到' }],
        occurredAt: new Date(NOW).toISOString(),
        receivedAt: NOW,
      },
    ],
  };
  const { layer } = createLayer({ summaries, details });

  const result = await call(
    layer,
    '/api/v1/accounts/1/search/messages?q=needle&page=1',
  );

  assert.equal(result.status, 200, result.text);
  const messages = result.json?.payload?.messages;
  assert.ok(Array.isArray(messages), 'payload.messages 必须是数组');
  assert.equal(messages.length, 1);
  assert.match(messages[0].content, /needle/);
  assert.equal(messages[0].sender?.name, 'Alice Zhang');
  assert.ok(Number.isInteger(messages[0].conversation_id) && messages[0].conversation_id > 0);
});

test('搜索联系人：按联系人姓名返回 user 可跳转的 contact id', async () => {
  const summaries = [
    createSummary({ id: 'conv-alice', peerId: 'peer-alice', peerName: 'Alice Zhang' }),
  ];
  const { layer } = createLayer({ summaries });

  const result = await call(layer, '/api/v1/accounts/1/search/contacts?q=alice');

  assert.equal(result.status, 200, result.text);
  const contacts = result.json?.payload?.contacts;
  assert.ok(Array.isArray(contacts), 'payload.contacts 必须是数组');
  assert.equal(contacts.length, 1);
  assert.equal(contacts[0].name, 'Alice Zhang');
  assert.ok(Number.isInteger(contacts[0].id) && contacts[0].id > 0);
});

test('空搜索词返回空结果且不读取会话列表', async () => {
  const { layer, allbot } = createLayer({ summaries: [] });

  const result = await call(layer, '/api/v1/accounts/1/search/conversations?q=');

  assert.equal(result.status, 200, result.text);
  assert.deepEqual(result.json?.payload?.conversations, []);
  assert.equal(allbot.calls.inbox, 0);
});

test('未处理指标统计 resolved 的未读会话，不再要求 open', () => {
  const metrics = conversationMetrics([
    { id: 1, status: 'resolved', unread_count: 1, meta: { assignee: { id: 1 } } },
    { id: 2, status: 'open', unread_count: 0, meta: { assignee: { id: 1 } } },
  ]);

  assert.equal(metrics.open, 1);
  assert.equal(metrics.unattended, 1);
});

test('智能体分组的未处理数读取控制台已读状态，不依赖摘要原始字段', async () => {
  const summaries = [
    createSummary({ id: 'conv-open-unread', peerId: 'p1', peerName: 'Open Unread' }),
    createSummary({ id: 'conv-resolved-unread', peerId: 'p2', peerName: 'Resolved Unread' }),
    createSummary({
      id: 'conv-open-read',
      peerId: 'p3',
      peerName: 'Open Read',
      lastDirection: 'inbound',
    }),
  ];
  const store = createStore({
    states: {
      'conv-open-unread': { status: 'open' },
      'conv-resolved-unread': { status: 'resolved' },
      'conv-open-read': { status: 'open' },
    },
    readStates: {
      'conv-open-unread': { markedUnread: true, lastReadAt: 0 },
      'conv-resolved-unread': { markedUnread: true, lastReadAt: 0 },
      'conv-open-read': { markedUnread: false, lastReadAt: NOW + 1000 },
    },
  });
  const reports = createReportService({
    allbot: {},
    store,
    loadSummaries: async () => summaries,
    listInboxes: async () => [],
  });

  const rows = await reports.groupedMetrics({ groupBy: 'assignee_id' });

  assert.equal(rows.length, 1);
  assert.equal(rows[0].open, 2);
  assert.equal(rows[0].unattended, 2);
});
